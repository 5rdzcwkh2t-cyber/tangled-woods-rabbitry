import { parseImportFile, buildImportPreview, readImportDestination } from "./import-planner.js";

const priorRender = window.render;
const rabbit = window.twVersionedRabbitClient;
const breeding = window.twVersionedBreedingClient;
const litter = window.twVersionedLitterClient;
const checks = window.twCloudRabbitSource;
const development = checks.isDevelopmentPreviewHost(location.hostname);
const destination = development ? { environment: "Development Preview", rabbitryId: rabbit.DEFAULT_RABBITRY_ID } : null;
let root, abort;

const create = (tag, text, className) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
};
const button = (label, action) => {
  const element = create("button", label);
  element.type = "button";
  element.onclick = action;
  return element;
};
function disclosure(label, value) {
  const details = create("details");
  details.append(create("summary", label));
  details.addEventListener("toggle", () => {
    if (details.open && details.children.length === 1) details.append(create("pre", JSON.stringify(value, null, 2)));
  });
  return details;
}
function download(report) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
  const link = create("a");
  link.href = url;
  link.download = `rabbitry-migration-preview-${report.source.sha256.slice(0, 12)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function showReport(container, report) {
  const counts = create("dl", undefined, "tw-import-counts");
  for (const [label, count] of Object.entries({ ...report.counts, ...report.classifications })) {
    const cell = create("div");
    cell.append(create("dt", label), create("dd", String(count)));
    counts.append(cell);
  }
  const summary = create("section", undefined, "card");
  summary.append(create("h3", "Migration preview"),
    create("p", `Source: ${report.source.name} · ${report.source.variant}`),
    create("p", `SHA-256: ${report.source.sha256}`),
    create("p", report.compared ? `Compared with development rabbitry ${report.destination.rabbitryId}.`
      : "Destination has not been compared. Potential creates are deferred."),
    counts, button("Download preview report", () => download(report)));
  const notices = [...report.limitations, ...report.issues.map(({ message }) => message)];
  const warnings = create("ul");
  for (const notice of notices) warnings.append(create("li", notice));
  summary.append(warnings, disclosure(`Excluded financial fields (${report.excluded.length +
    report.records.reduce((total, row) => total + row.excluded.length, 0)})`,
  [...report.excluded, ...report.records.flatMap(row => row.excluded)]),
  disclosure("Additional backup sections and validation issues", { unmapped: report.unmapped, issues: report.issues }));
  const list = create("section", undefined, "card");
  list.append(create("h3", "Record details"));
  const filter = create("select");
  for (const value of ["All classifications", ...Object.keys(report.classifications)]) {
    filter.append(create("option", value));
  }
  const label = create("label", "Filter records");
  label.append(filter);
  const records = create("div");
  list.append(label, records);
  function displayPage() {
    records.replaceChildren();
    const matching = report.records.filter(row => filter.selectedIndex === 0 || row.classification === filter.value);
    let offset = 0;
    const more = button("Show more records", appendPage);
    function appendPage() {
      more.remove();
      for (const row of matching.slice(offset, offset + 50)) {
        records.append(disclosure(`${row.classification} · ${row.type} · ${row.label}`, row));
      }
      offset += 50;
      if (offset < matching.length) records.append(more);
    }
    if (!matching.length) records.append(create("p", "No records in this view.", "muted"));
    appendPage();
  }
  filter.onchange = displayPage;
  displayPage();
  container.replaceChildren(summary, list);
}

function mount(view) {
  const panel = create("div", undefined, "tw-import-planner");
  const picker = create("section", undefined, "card");
  const format = create("select");
  for (const [value, label] of [["json", "Application JSON backup"], ["rabbit-csv", "Everbreed Rabbits / Breeders CSV"],
    ["litter-csv", "Everbreed Litters CSV"]]) {
    const option = create("option", label);
    option.value = value;
    format.append(option);
  }
  const file = create("input");
  file.type = "file";
  file.accept = ".json,.csv";
  const formatLabel = create("label", "Source format");
  const fileLabel = create("label", "Source file");
  formatLabel.append(format);
  fileLabel.append(file);
  const status = create("p");
  status.setAttribute("role", "status");
  const report = create("div");
  let source, localReport, generation = 0;
  const compare = button("Compare with cloud records", async () => {
    if (!source || !destination) return;
    const version = ++generation;
    const controller = new AbortController();
    abort?.abort();
    abort = controller;
    compare.disabled = true;
    status.textContent = "Reading authenticated development records…";
    const current = source;
    try {
      const cloud = await readImportDestination({ rabbit, breeding, litter, rabbitryId: destination.rabbitryId,
        fetchImpl: (...args) => fetch(...args), signal: controller.signal });
      const result = await buildImportPreview(current, { checks, cloud, destination });
      if (version !== generation || !panel.isConnected) return;
      showReport(report, result);
      status.textContent = "Cloud comparison complete.";
    } catch {
      if (version !== generation || !panel.isConnected) return;
      showReport(report, localReport);
      status.textContent = "Cloud comparison could not be completed. Check your connection and Cloudflare Access session.";
    } finally {
      if (version === generation && panel.isConnected) compare.disabled = false;
    }
  });
  compare.disabled = true;
  compare.hidden = !destination;

  async function preview() {
    const version = ++generation;
    abort?.abort();
    source = null;
    localReport = null;
    compare.disabled = true;
    report.replaceChildren();
    const selected = file.files[0];
    if (!selected) { status.textContent = ""; return; }
    status.textContent = "Validating source file…";
    try {
      const parsed = await parseImportFile(selected, format.value);
      const result = await buildImportPreview(parsed, { checks, destination });
      if (version !== generation || !panel.isConnected) return;
      source = parsed;
      localReport = result;
      compare.disabled = !destination;
      showReport(report, result);
      status.textContent = "Local preview ready.";
    } catch (error) {
      if (version === generation && panel.isConnected) status.textContent = error instanceof SyntaxError
        ? "The file is not valid JSON." : error.message;
    }
  }
  file.onchange = format.onchange = preview;
  picker.append(create("p", "Preview migration candidates without changing the source file, local records, or cloud records."),
    create("p", destination ? `Destination: ${destination.environment} · ${destination.rabbitryId}`
      : "Cloud comparison is available only on development Preview."),
    formatLabel, fileLabel, compare, status);
  panel.append(create("h2", "Import planner"), picker, report);
  view.replaceChildren(panel);
  return panel;
}

window.render = function (...args) {
  if (page !== "Import") {
    abort?.abort();
    abort = null;
    root = null;
    return priorRender.apply(this, args);
  }
  const view = document.getElementById("view");
  if (!view || root?.isConnected) return;
  // Let existing page wrappers invalidate outstanding work before replacing
  // the legacy local Import interface in the same render turn.
  priorRender.apply(this, args);
  root = mount(view);
};
if (page === "Import") window.render();
