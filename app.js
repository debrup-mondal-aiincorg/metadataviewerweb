"use strict";

// Every value from the file is untrusted: it is only ever set with textContent.

const GROUP_HINTS = {
  File: "Format details read from the file",
  Composite: "Worked out by ExifTool from other tags",
  MakerNotes: "Extra tags the camera maker stores",
  XML: "Data read from XML inside the file",
  ZIP: "Archive entries",
  ICC_Profile: "Colour profile",
};

const $ = (id) => document.getElementById(id);
// mode: "server" uploads to /api/metadata; "browser" reads the file locally (static hosting, no API).
const state = { data: null, maxBytes: Infinity, mode: null, ready: null };

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) {
    if (child == null) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} bytes`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]} (${bytes.toLocaleString()} bytes)`;
}

function formatValue(value) {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(formatValue).join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

const BINARY = /^\(Binary data (\d+) bytes, use -b option to extract\)$/;

function valueNode(tag) {
  const text = formatValue(tag.value);
  const binary = text.match(BINARY);
  const cell = binary
    ? el("span", { class: "binary", text: `Binary data, ${Number(binary[1]).toLocaleString()} bytes` })
    : el("span", { class: "value-text", text: text === "" ? "(empty)" : text });
  // ExifTool's unconverted value: on hover here, and in both downloads.
  if (tag.raw !== undefined && formatValue(tag.raw) !== text) cell.title = `Raw value: ${formatValue(tag.raw)}`;
  return cell;
}

function tagKey(tag) {
  const parts = [tag.group];
  if (tag.subgroup !== tag.group) parts.push(tag.subgroup);
  if (tag.copy) parts.push(`Copy${tag.copy}`);
  parts.push(tag.name);
  return parts.join(":");
}

function setStatus(text, isError = false) {
  const status = $("status");
  status.textContent = text;
  status.classList.toggle("error", isError);
}

function setBusy(busy) {
  $("drop").classList.toggle("busy", busy);
  $("choose").disabled = busy;
}

async function loadHealth() {
  try {
    const response = await fetch("/api/health");
    if (!response.ok) throw new Error(`health ${response.status}`);
    const health = await response.json();
    state.mode = "server";
    state.maxBytes = health.max_upload_mb * 1024 * 1024;
    $("limit-note").textContent =
      `Up to ${health.max_upload_mb} MB. The server reads the file once and deletes it when the request ends.`;
    $("engine").textContent = health.exiftool
      ? `Metadata is read with ExifTool ${health.exiftool}.`
      : "ExifTool is not installed on this server, so only the size and checksums are shown.";
  } catch {
    state.mode = "browser";
    $("limit-note").textContent = "The file is read in this browser and never uploaded.";
    $("engine").textContent = "Metadata is read by ExifTool compiled to WebAssembly.";
  }
}

async function readOnServer(file) {
  const form = new FormData();
  form.append("file", file, file.name);
  if (file.lastModified) form.append("last_modified", String(file.lastModified));
  let response;
  try {
    response = await fetch("/api/metadata", { method: "POST", body: form });
  } catch {
    throw new Error("The upload failed. Check that the server is running and try again.");
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof body.detail === "string" ? body.detail : `The server answered ${response.status}.`);
  }
  return body;
}

async function readLocally(file) {
  try {
    const { readInBrowser } = await import("./browser.js");
    return await readInBrowser(file, (text) => setStatus(text));
  } catch (error) {
    console.error(error);
    throw new Error("ExifTool could not read this file in the browser. Try a smaller file or a current version of Edge, Chrome, Firefox or Safari.");
  }
}

async function upload(file, note = "") {
  await state.ready;
  if (file.size > state.maxBytes) {
    setStatus(`${file.name} is larger than the ${Math.round(state.maxBytes / 1048576)} MB limit.`, true);
    return;
  }
  setBusy(true);
  setStatus(`Reading ${file.name}…`);
  try {
    const body = state.mode === "browser" ? await readLocally(file) : await readOnServer(file);
    setStatus(note);
    render(body);
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    setBusy(false);
    $("picker").value = "";
  }
}

function render(data) {
  state.data = data;
  $("result").hidden = false;
  $("result-name").textContent = data.file.name;

  // Summary
  const summary = $("summary");
  summary.replaceChildren();
  const detected = data.detected || {};
  const items = [
    ["File type", detected.file_type || "Not recognised"],
    ["MIME type", detected.mime_type || data.file.browser_type || "Unknown"],
    ["Size", formatBytes(data.file.size_bytes)],
    ["Last modified (your device)", data.file.last_modified ? new Date(data.file.last_modified).toLocaleString() : "Not shared by the browser"],
    ["Tags found", String(data.tags.length)],
  ];
  if (data.file.extension_matches_content === false) {
    items.splice(1, 0, ["Extension", `.${data.file.extension} does not match the content, which is ${detected.file_type}`]);
  }
  for (const [label, value] of items) {
    summary.append(el("div", {}, el("dt", { text: label }), el("dd", { text: value })));
  }

  // Notices
  const notices = $("notices");
  notices.replaceChildren();
  for (const notice of data.notices) {
    let text = notice.text;
    if (text === "Unknown file type") text = "ExifTool does not recognise this format, so only the file's size and checksums are shown.";
    if (text === "File is empty") text = "The file is empty.";
    notices.append(el("p", { class: `notice ${notice.level === "error" ? "error" : ""}`, text }));
  }

  // Personal details
  const personal = data.tags.filter((t) => t.personal);
  const personalList = $("personal-list");
  personalList.replaceChildren();
  for (const tag of personal) {
    personalList.append(el("dt", { text: tag.label, title: tagKey(tag) }), el("dd", { text: formatValue(tag.value) }));
  }
  const map = $("map");
  map.replaceChildren();
  if (data.location) {
    const { latitude: lat, longitude: lon } = data.location;
    const url = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=15/${lat}/${lon}`;
    map.append(
      `Location: ${lat.toFixed(6)}, ${lon.toFixed(6)}. `,
      el("a", { href: url, target: "_blank", rel: "noopener noreferrer", text: "Open in OpenStreetMap" }),
    );
  }
  $("personal").hidden = personal.length === 0 && !data.location;

  // Checksums (the browser skips them for very large files)
  const hashes = $("hashes");
  hashes.replaceChildren();
  if (data.hashes) {
    for (const [label, key] of [["MD5", "md5"], ["SHA-1", "sha1"], ["SHA-256", "sha256"]]) {
      hashes.append(el("dt", { text: label }), el("dd", { text: data.hashes[key] }));
    }
  } else {
    hashes.append(el("dt", { text: "Not calculated" }), el("dd", { text: "The browser does not hash files over 512 MB." }));
  }
  if (data.read_in === "browser" && data.exiftool_version) {
    $("engine").textContent =
      `Metadata is read in this browser by ExifTool ${data.exiftool_version} (WebAssembly).`;
  }

  renderGroups(data.tags);
  $("filter").value = "";
  applyFilter();
  $("result").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderGroups(tags) {
  const order = [];
  const byGroup = new Map();
  for (const tag of tags) {
    if (!byGroup.has(tag.group)) { byGroup.set(tag.group, []); order.push(tag.group); }
    byGroup.get(tag.group).push(tag);
  }
  // File first, Composite last, the rest in the order ExifTool found them.
  order.sort((a, b) => rank(a) - rank(b));

  const container = $("groups");
  container.replaceChildren();
  for (const group of order) {
    const groupTags = byGroup.get(group);
    const showSub = groupTags.some((t) => t.subgroup !== t.group || t.copy);
    const body = el("tbody");
    for (const tag of groupTags) {
      const label = el("td", { class: "label", title: tagKey(tag) }, tag.label);
      if (tag.personal) label.append(el("span", { class: "badge", text: "personal" }));
      const row = el("tr", {}, label);
      if (showSub) {
        const sub = tag.subgroup + (tag.copy ? ` #${tag.copy + 1}` : "");
        row.append(el("td", { class: "sub", text: sub }));
      }
      row.append(el("td", {}, valueNode(tag)));
      row.dataset.search = `${tag.label} ${tag.name} ${tag.subgroup} ${formatValue(tag.value)}`.toLowerCase();
      body.append(row);
    }
    const cols = el("colgroup", {}, el("col", { class: "label-col" }));
    if (showSub) cols.append(el("col", { class: "sub-col" }));
    cols.append(el("col"));
    const head = el("tr", {}, el("th", { text: "Tag" }));
    if (showSub) head.append(el("th", { text: "Section" }));
    head.append(el("th", { text: "Value" }));

    const summary = el("summary", {}, el("span", { text: group }));
    if (GROUP_HINTS[group]) summary.append(el("span", { class: "hint", text: GROUP_HINTS[group] }));
    summary.append(el("span", { class: "tally" }));
    const details = el("details", { class: "group", open: "" }, summary, el("table", {}, cols, el("thead", {}, head), body));
    details.dataset.total = String(groupTags.length);
    container.append(details);
  }
}

function rank(group) {
  if (group === "File") return 0;
  if (group === "Composite") return 2;
  return 1;
}

function applyFilter() {
  const query = $("filter").value.trim().toLowerCase();
  let shown = 0;
  let total = 0;
  for (const details of document.querySelectorAll("#groups details")) {
    let groupShown = 0;
    for (const row of details.querySelectorAll("tbody tr")) {
      const match = !query || row.dataset.search.includes(query);
      row.hidden = !match;
      if (match) groupShown += 1;
    }
    const groupTotal = Number(details.dataset.total);
    total += groupTotal;
    shown += groupShown;
    details.hidden = groupShown === 0;
    details.querySelector(".tally").textContent =
      query ? `${groupShown} of ${groupTotal} tags` : `${groupTotal} ${groupTotal === 1 ? "tag" : "tags"}`;
  }
  $("count").textContent = query ? `${shown} of ${total} tags match` : "";
}

function download(name, type, content) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = el("a", { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function csvCell(value) {
  let text = formatValue(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`; // stop spreadsheets running it as a formula
  return `"${text.replace(/"/g, '""')}"`;
}

function toCsv(data) {
  const rows = [["Group", "Section", "Copy", "Tag", "Label", "Value", "Raw value"]];
  for (const t of data.tags) rows.push([t.group, t.subgroup, t.copy, t.name, t.label, t.value, t.raw ?? ""]);
  return rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
}

function baseName() {
  return state.data.file.name.replace(/[\\/:*?"<>|]/g, " ").trim() || "file";
}

function reset() {
  $("result").hidden = true;
  state.data = null;
  setStatus("");
  window.scrollTo({ top: 0, behavior: "smooth" });
  $("choose").focus();
}

function init() {
  const drop = $("drop");
  const picker = $("picker");

  drop.addEventListener("click", (event) => {
    if (event.target !== picker) picker.click();
  });
  $("choose").addEventListener("click", (event) => { event.stopPropagation(); picker.click(); });
  picker.addEventListener("change", () => { if (picker.files[0]) upload(picker.files[0]); });

  for (const name of ["dragenter", "dragover"]) {
    drop.addEventListener(name, (event) => { event.preventDefault(); drop.classList.add("active"); });
  }
  drop.addEventListener("dragleave", (event) => {
    if (!drop.contains(event.relatedTarget)) drop.classList.remove("active");
  });
  drop.addEventListener("drop", (event) => {
    event.preventDefault();
    drop.classList.remove("active");
    const files = event.dataTransfer.files;
    if (!files.length) return;
    upload(files[0], files.length > 1 ? `Only ${files[0].name} was read. Drop one file at a time.` : "");
  });
  // A file dropped outside the box should not make the browser navigate away.
  window.addEventListener("dragover", (event) => event.preventDefault());
  window.addEventListener("drop", (event) => event.preventDefault());

  $("filter").addEventListener("input", applyFilter);
  $("another").addEventListener("click", reset);
  $("download-json").addEventListener("click", () =>
    download(`${baseName()} metadata.json`, "application/json", JSON.stringify(state.data, null, 2)));
  $("download-csv").addEventListener("click", () =>
    download(`${baseName()} metadata.csv`, "text/csv", "﻿" + toCsv(state.data)));

  state.ready = loadHealth();
}

init();
