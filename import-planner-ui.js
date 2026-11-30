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

function readableValue(value) {
  if (value === null || value === undefined || value === "") return "Not recorded";
  if (Array.isArray(value)) return `${value.length} entries`;
  if (typeof value === "object") return `${Object.keys(value).length} fields`;
  return String(value);
}

function recordDetails(row) {
  const details = create("details");
  details.append(create("summary", `${row.classification} · ${row.type} · ${row.label}`));
  details.addEventListener("toggle", () => {
    if (!details.open || details.children.length !== 1) return;
    if (row.issues.length) {
      const issues = create("ul");
      for (const item of row.issues) issues.append(create("li", item.message));
      details.append(create("h4", "Review notes"), issues);
    }
    const changed = row.mappings.filter(item => item.disposition && item.disposition !== "preserve");
    if (changed.length) {
      const changes = create("ul");
      for (const item of changed) changes.append(create("li",
        `${item.to}: ${readableValue(item.original)} → ${readableValue(item.value)} (${item.disposition})`));
      details.append(create("h4", "Proposed changes"), changes);
    }
    const fields = create("dl", undefined, "tw-import-fields");
    for (const [key, value] of Object.entries(row.proposed)) {
      fields.append(create("dt", key), create("dd", readableValue(value)));
    }
    details.append(create("h4", "Proposed record"), fields);
    if (Object.keys(row.unmapped).length) {
      const unmapped = create("dl", undefined, "tw-import-fields");
      for (const [key, value] of Object.entries(row.unmapped)) {
        unmapped.append(create("dt", key), create("dd", readableValue(value)));
      }
      details.append(create("h4", "Unmapped source fields retained for review"), unmapped);
    }
    details.append(disclosure("Technical details", row));
  });
  return details;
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
  if (report.dates.affectedRecords.ambiguous && report.dates.format === "unambiguous") {
    notices.push(`${report.dates.affectedRecords.ambiguous} records contain ambiguous dates. Choose a slash-date format to review their proposed values.`);
  }
  const warnings = create("ul");
  for (const notice of notices) warnings.append(create("li", notice));
  summary.append(warnings, disclosure(`Excluded financial fields (${report.excluded.length +
    report.records.reduce((total, row) => total + row.excluded.length, 0)})`,
  [...report.excluded, ...report.records.flatMap(row => row.excluded)]),
  disclosure("Additional backup sections and validation issues", { unmapped: report.unmapped, issues: report.issues }));
  const list = create("section", undefined, "card");
  list.append(create("h3", "Record details"));
  if (report.validationReasons.length) {
    const reasons = create("details");
    const groups = create("ul");
    for (const { reason, count } of report.validationReasons) {
      groups.append(create("li", `${reason} · ${count} affected ${count === 1 ? "record" : "records"}`));
    }
    reasons.append(create("summary", "Validation reasons and affected record counts"), groups);
    list.append(reasons);
  }
  const filter = create("select");
  for (const value of ["All classifications", ...Object.keys(report.classifications)]) {
    filter.append(create("option", value));
  }
  const label = create("label", "Filter records");
  label.append(filter);
  const reason = create("select");
  reason.append(create("option", "All validation reasons"));
  for (const group of report.validationReasons) {
    const option = create("option", `${group.reason} (${group.count})`);
    option.value = group.reason;
    reason.append(option);
  }
  const reasonLabel = create("label", "Filter by validation reason");
  reasonLabel.append(reason);
  const records = create("div");
  list.append(label, reasonLabel, records);
  function displayPage() {
    records.replaceChildren();
    const matching = report.records.filter(row => (filter.selectedIndex === 0 || row.classification === filter.value) &&
      (reason.selectedIndex === 0 || row.issues.some(item => item.reason === reason.value && item.level !== "info")));
    let offset = 0;
    const more = button("Show more records", appendPage);
    function appendPage() {
      more.remove();
      for (const row of matching.slice(offset, offset + 50)) {
        records.append(recordDetails(row));
      }
      offset += 50;
      if (offset < matching.length) records.append(more);
    }
    if (!matching.length) records.append(create("p", "No records in this view.", "muted"));
    appendPage();
  }
  filter.onchange = reason.onchange = displayPage;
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
  const dateFormat = create("select");
  for (const [value, label] of [["unambiguous", "Leave ambiguous dates unresolved"], ["mdy", "Month/day/year"],
    ["dmy", "Day/month/year"]]) {
    const option = create("option", label);
    option.value = value;
    dateFormat.append(option);
  }
  const dateLabel = create("label", "Format for ambiguous slash dates");
  dateLabel.append(dateFormat);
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
      const result = await buildImportPreview(current, { checks, cloud, destination, dateFormat: dateFormat.value });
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
      const result = await buildImportPreview(parsed, { checks, destination, dateFormat: dateFormat.value });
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
  file.onchange = format.onchange = dateFormat.onchange = preview;
  picker.append(create("p", "Preview migration candidates without changing the source file, local records, or cloud records."),
    create("p", destination ? `Destination: ${destination.environment} · ${destination.rabbitryId}`
      : "Cloud comparison is available only on development Preview."),
    formatLabel, fileLabel, dateLabel, create("p", "Unambiguous slash dates are converted to ISO. Review mixed-format files before choosing how to interpret ambiguous dates.", "muted"),
    compare, status);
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
