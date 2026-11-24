// Reads a file's metadata inside the browser with ExifTool compiled to WebAssembly.
// The file never leaves the device. The result has the same shape as POST /api/metadata,
// and the rules below mirror app/extract.py and app/main.py: change both together.

import { parseMetadata } from "./vendor/exiftool.js";

const WASM_URL = new URL("./vendor/zeroperl.wasm", import.meta.url);
const HASH_LIMIT_BYTES = 512 * 1024 * 1024;

// Facts about ExifTool's in-memory copy, not the user's file.
const TEMP_COPY_TAGS = new Set([
  "Directory", "FileModifyDate", "FileAccessDate", "FileCreateDate",
  "FileInodeChangeDate", "FilePermissions", "FileAttributes",
]);

// Tag names that can identify a person, a device or a place (same list as extract.py).
const PERSONAL_TAG = new RegExp(
  "^(GPS(Latitude|Longitude|Position|Altitude|DestLatitude|DestLongitude)" +
  "|Author|Authors|AuthorName|Creator|Artist|By-line|XPAuthor|LastModifiedBy|LastAuthor" +
  "|Company|Manager|OwnerName|CameraOwnerName|.*SerialNumber|HostComputer" +
  "|Contact.*|.*Email.*|UserName)$",
);
const COPY_GROUP = /^Copy(\d+)$/;
const SAFE_EXTENSION = /^\.[a-z0-9]{1,10}$/;
const EXTENSION_ALIASES = { jpeg: "jpg", jpe: "jpg", jfif: "jpg", htm: "html", tiff: "tif", aif: "aiff", mpeg: "mpg" };
const GENERIC_CONTENT = new Set(["txt", "xml"]);

function hasValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === "string" || Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function isPersonal(group, name, value) {
  if (group === "Composite" || !hasValue(value) || !PERSONAL_TAG.test(name)) return false;
  return !(group === "PDF" && name === "Creator"); // in a PDF, Creator is the application
}

export function splitKey(key) {
  const parts = key.split(":");
  const name = parts[parts.length - 1];
  const group = parts.length > 1 ? parts[0] : "Other";
  let subgroup = group;
  let copy = 0;
  for (const part of parts.slice(1, -1)) {
    const match = part.match(COPY_GROUP);
    if (match) copy = Number(match[1]);
    else subgroup = part;
  }
  return { group, subgroup, copy, name };
}

export function shape(record, originalName) {
  const tags = [];
  const notices = [];
  const detected = {};
  let lat = null;
  let lon = null;
  let version = null;

  for (const [key, rawEntry] of Object.entries(record)) {
    if (key === "SourceFile") continue;
    const { group, subgroup, copy, name } = splitKey(key);
    const entry = rawEntry !== null && typeof rawEntry === "object" && !Array.isArray(rawEntry) ? rawEntry : { val: rawEntry };
    let value = entry.val;
    const raw = entry.num;

    if (group === "ExifTool") {
      if (name === "Error" || name === "Warning") notices.push({ level: name.toLowerCase(), text: String(value) });
      if (name === "ExifToolVersion") version = String(value);
      continue;
    }
    if (subgroup === "System" && TEMP_COPY_TAGS.has(name)) continue;
    if (subgroup === "System" && name === "FileName") value = originalName;

    if (group === "File" && ["FileType", "MIMEType", "FileTypeExtension"].includes(name)) detected[name] = String(value);
    if (group === "Composite" && name === "GPSLatitude") lat = raw ?? value;
    if (group === "Composite" && name === "GPSLongitude") lon = raw ?? value;

    const tag = { group, subgroup, copy, name, label: entry.desc || name, value, personal: isPersonal(group, name, value) };
    if (raw !== undefined && JSON.stringify(raw) !== JSON.stringify(value)) tag.raw = raw;
    tags.push(tag);
  }

  let location = null;
  if (lat !== null && lon !== null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lon))) {
    location = { latitude: Number(lat), longitude: Number(lon) };
  }
  return {
    version,
    detected: {
      file_type: detected.FileType ?? null,
      mime_type: detected.MIMEType ?? null,
      extension: detected.FileTypeExtension ?? null,
    },
    location,
    notices,
    tags,
  };
}

export function extensionMatches(nameExt, contentExt) {
  if (!nameExt || !contentExt) return null;
  const a = EXTENSION_ALIASES[nameExt.toLowerCase()] ?? nameExt.toLowerCase();
  const b = EXTENSION_ALIASES[contentExt.toLowerCase()] ?? contentExt.toLowerCase();
  if (GENERIC_CONTENT.has(b)) return null;
  return a === b;
}

function safeExtension(name) {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : "";
  return SAFE_EXTENSION.test(ext) ? ext.slice(1) : null;
}

// ExifTool exits with an error for unknown or empty files; the package then returns only the message.
function errorNotice(message) {
  const text = String(message || "ExifTool could not read the file.");
  if (/unknown file type/i.test(text)) return "Unknown file type";
  if (/file is empty/i.test(text)) return "File is empty";
  return text.replace(/^Error:\s*/i, "").trim();
}

// ---------- checksums ----------

const toHex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);
const MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];

// MD5 (RFC 1321). Browsers' Web Crypto has no MD5, so it is computed here.
export function md5(bytes) {
  let a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
  const words = new Uint32Array(16);

  const block = (view, offset) => {
    for (let j = 0; j < 16; j += 1) words[j] = view.getUint32(offset + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i += 1) {
      let F;
      let g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
      else { F = C ^ (B | ~D); g = (7 * i) & 15; }
      F = (F + A + MD5_K[i] + words[g]) | 0;
      A = D; D = C; C = B;
      const s = MD5_S[(i >> 4) * 4 + (i & 3)];
      B = (B + ((F << s) | (F >>> (32 - s)))) | 0;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  };

  const length = bytes.length;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const full = length - (length % 64);
  for (let offset = 0; offset < full; offset += 64) block(view, offset);

  // Last bytes, the 0x80 marker and the bit length, in one or two blocks.
  const tail = new Uint8Array(length % 64 < 56 ? 64 : 128);
  tail.set(bytes.subarray(full));
  tail[length - full] = 0x80;
  const tailView = new DataView(tail.buffer);
  const bits = length * 8;
  tailView.setUint32(tail.length - 8, bits >>> 0, true);
  tailView.setUint32(tail.length - 4, Math.floor(bits / 2 ** 32), true);
  for (let offset = 0; offset < tail.length; offset += 64) block(tailView, offset);

  const out = new DataView(new ArrayBuffer(16));
  [a0, b0, c0, d0].forEach((word, i) => out.setUint32(i * 4, word, true));
  return toHex(out.buffer);
}

async function checksums(file) {
  if (file.size > HASH_LIMIT_BYTES) return null;
  const buffer = await file.arrayBuffer();
  const [sha1, sha256] = await Promise.all([
    crypto.subtle.digest("SHA-1", buffer),
    crypto.subtle.digest("SHA-256", buffer),
  ]);
  return { md5: md5(new Uint8Array(buffer)), sha1: toHex(sha1), sha256: toHex(sha256) };
}

// ---------- entry point ----------

let loaded = false;

export async function readInBrowser(file, onStatus = () => {}) {
  onStatus(loaded ? `Reading ${file.name}…` : "Loading ExifTool (25 MB download on first use)…");
  const result = await parseMetadata(file, {
    args: ["-json", "-l", "-a", "-u", "-G0:1:4"],
    fetch: () => fetch(WASM_URL),
    transform: (data) => JSON.parse(data),
  });
  loaded = true;

  // On an ExifTool error, vendor.py's patch keeps ExifTool's JSON in `output`.
  let record = result.success ? result.data[0] : null;
  if (!record && result.output) {
    try { record = JSON.parse(result.output)[0]; } catch { record = null; }
  }
  const shaped = record
    ? shape(record, file.name)
    : { version: null, detected: { file_type: null, mime_type: null, extension: null }, location: null,
        notices: [{ level: "error", text: errorNotice(result.error) }], tags: [] };
  const extension = safeExtension(file.name);
  const { version, ...rest } = shaped;

  return {
    file: {
      name: file.name,
      size_bytes: file.size,
      extension,
      extension_matches_content: extensionMatches(extension, shaped.detected.extension),
      browser_type: file.type || null,
      last_modified: file.lastModified ? new Date(file.lastModified).toISOString() : null,
    },
    hashes: await checksums(file),
    exiftool_version: version,
    read_in: "browser",
    ...rest,
  };
}
