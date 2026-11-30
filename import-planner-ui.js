import { parseImportFile, buildImportPreview, readImportDestination } from "./import-planner.js";
import { mountControlledImport } from "./controlled-import-ui.js";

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
function downloadJson(report, filename) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
  const link = create("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
const download = report => downloadJson(report, `rabbitry-migration-preview-${report.source.sha256.slice(0, 12)}.json`);

function readableValue(value) {
  if (value === null || value === undefined || value === "") return "Not recorded";
  if (Array.isArray(value)) return `${value.length} entries`;
  if (typeof value === "object") return `${Object.keys(value).length} fields`;
  return String(value);
}

function recordDetails(row, actions) {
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
    if (row.historicalLitter) {
      details.append(create("h4", "Historical litter"),
        create("p", "Preserve this litter and its recorded parent snapshots without creating a breeding. Cloud creation requires future historical-litter support."));
    }
    if (row.dateFields?.length) {
      const dates = create("details");
      dates.append(create("summary", "Review or override individual dates"));
      for (const field of row.dateFields) {
        const controls = create("div", undefined, "tw-import-date-row");
        const label = create("label", `${field.field} · original ${readableValue(field.original)} · proposed ${readableValue(field.proposed)}`);
        const input = create("input");
        input.type = "date";
        input.value = field.proposed || "";
        label.append(input);
        controls.append(label, button("Use this date in preview", () => actions.date(row.reviewId, field.field, input.value)));
        if (field.overridden) controls.append(button("Clear date override", () => actions.date(row.reviewId, field.field, null)));
        dates.append(controls);
      }
      details.append(dates);
    }
    details.append(disclosure("Technical details", row));
  });
  return details;
}

function duplicateReview(report, actions) {
  const review = create("section", undefined, "card");
  review.append(create("h3", "Duplicate identity review"),
    create("p", "Choices record your intent in this preview. Selecting an existing record does not merge fields or redirect relationships."));
  const hard = new Set(report.duplicateGroups.filter(group => group.hard).flatMap(group => group.sources.map(row => row.reviewId)));
  const choices = new Map(report.resolutions.duplicates.map(choice => [choice.record, choice]));
  for (const group of report.duplicateGroups) {
    const box = create("details");
    box.append(create("summary", `${group.reason} · ${group.sources.map(row => row.label).join(", ")}`));
    box.addEventListener("toggle", () => {
      if (!box.open || box.children.length > 1) return;
      const columns = create("div", undefined, "tw-import-compare");
      for (const item of [...group.sources, ...group.candidates]) {
        const card = create("div", undefined, "card");
        const identity = item.reviewId ? `Source row ${item.sourceRow}` : `Cloud revision ${item.revision}`;
        card.append(create("h4", item.label), create("p", identity));
        const fields = create("dl", undefined, "tw-import-fields");
        for (const [key, value] of Object.entries(item.fields)) fields.append(create("dt", key), create("dd", readableValue(value)));
        card.append(fields);
        if (item.reviewId) {
          const options = create("select");
          const current = choices.get(item.reviewId);
          for (const [value, label] of [["", "Unreviewed"], ["defer", "Defer this record"],
            ...(!hard.has(item.reviewId) ? [["distinct", "Treat as a distinct record"]] : []),
            ...group.candidates.map((candidate, index) => [`existing:${index}`, `Choose existing: ${candidate.label} (${candidate.typedId})`])]) {
            const option = create("option", label);
            option.value = value;
            options.append(option);
          }
          const existingIndex = group.candidates.findIndex(candidate => candidate.typedId === current?.target);
          options.value = current?.action === "existing" ? (existingIndex < 0 ? "" : `existing:${existingIndex}`) : current?.action || "";
          const label = create("label", "Duplicate decision");
          label.append(options);
          card.append(label, button("Save preview decision", () => {
            const value = options.value;
            const candidate = value.startsWith("existing:") ? group.candidates[Number(value.slice(9))] : null;
            return actions.duplicate(item.reviewId, candidate ? "existing" : value, candidate?.typedId);
          }));
          if (current) card.append(create("p", `Current decision: ${current.action}${current.target ? ` · ${current.target}` : ""}`));
        }
        columns.append(card);
      }
      box.append(columns);
    });
    review.append(box);
  }
  return review;
}

function showReport(container, report, actions) {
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
  const progress = report.progress;
  summary.append(create("h4", "Resolution progress"), create("p",
    `${progress.dateOverrides} date overrides · ${progress.pendingDateFields} unresolved date fields · ` +
    `${progress.reviewedDuplicates} of ${progress.duplicateRecords} duplicate records reviewed · ${progress.historicalLitters} historical litters deferred`));
  const notices = [...report.limitations, ...report.issues.map(({ message }) => message)];
  if (progress.pendingDateFields) {
    notices.push("Review unresolved dates in record details. You can choose a bulk slash convention or override individual fields.");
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
        records.append(recordDetails(row, actions));
      }
      offset += 50;
      if (offset < matching.length) records.append(more);
    }
    if (!matching.length) records.append(create("p", "No records in this view.", "muted"));
    appendPage();
  }
  filter.onchange = reason.onchange = displayPage;
  displayPage();
  container.replaceChildren(summary, ...(report.duplicateGroups.length ? [duplicateReview(report, actions)] : []), list);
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
  const execution = destination ? create("section", undefined, "card tw-controlled-import") : null;
  const controlled = execution ? mountControlledImport(execution, {
    destination, download: job => downloadJson(job, `rabbitry-import-results-${job.jobId}.json`)
  }) : null;
  function displayReport(result) {
    showReport(report, result, actions);
    controlled?.setPreview(result);
  }
  let source, cloudSnapshot, generation = 0;
  const dateChoices = new Map(), duplicateChoices = new Map();
  const options = () => ({
    checks, destination, cloud: cloudSnapshot, dateFormat: dateFormat.value,
    resolutions: { sourceSha256: source.sha256, dates: [...dateChoices.values()], duplicates: [...duplicateChoices.values()] }
  });
  const actions = {
    date(record, field, value) {
      const key = JSON.stringify([record, field]);
      if (value === null) dateChoices.delete(key);
      else if (!checks.isValidDate(value)) {
        status.textContent = "Enter a valid calendar date before saving an override.";
        return;
      } else dateChoices.set(key, { record, field, value });
      return rebuild();
    },
    duplicate(record, action, target) {
      if (action) duplicateChoices.set(record, { record, action, target });
      else duplicateChoices.delete(record);
      return rebuild();
    }
  };
  async function rebuild() {
    if (!source) return;
    const version = ++generation;
    abort?.abort();
    controlled?.setPreview(null);
    compare.disabled = true;
    status.textContent = "Updating preview…";
    try {
      const result = await buildImportPreview(source, options());
      if (version !== generation || !panel.isConnected) return;
      displayReport(result);
      status.textContent = "Preview updated. No records were changed.";
    } catch (error) {
      if (version === generation && panel.isConnected) status.textContent = error.message;
    } finally {
      if (version === generation && panel.isConnected) compare.disabled = !destination;
    }
  }
  const compare = button("Compare with cloud records", async () => {
    if (!source || !destination) return;
    const version = ++generation;
    const controller = new AbortController();
    abort?.abort();
    abort = controller;
    controlled?.setPreview(null);
    compare.disabled = true;
    status.textContent = "Reading authenticated development records…";
    const current = source;
    try {
      const cloud = await readImportDestination({ rabbit, breeding, litter, rabbitryId: destination.rabbitryId,
        fetchImpl: (...args) => fetch(...args), signal: controller.signal });
      if (version !== generation || !panel.isConnected) return;
      const result = await buildImportPreview(current, { ...options(), cloud });
      if (version !== generation || !panel.isConnected) return;
      cloudSnapshot = cloud;
      displayReport(result);
      status.textContent = "Cloud comparison complete.";
    } catch {
      if (version !== generation || !panel.isConnected) return;
      cloudSnapshot = undefined;
      const result = await buildImportPreview(current, options());
      if (version !== generation || !panel.isConnected) return;
      displayReport(result);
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
    cloudSnapshot = undefined;
    dateChoices.clear();
    duplicateChoices.clear();
    compare.disabled = true;
    report.replaceChildren();
    controlled?.setPreview(null);
    const selected = file.files[0];
    if (!selected) { status.textContent = ""; return; }
    status.textContent = "Validating source file…";
    try {
      const parsed = await parseImportFile(selected, format.value);
      const result = await buildImportPreview(parsed, { checks, destination, dateFormat: dateFormat.value });
      if (version !== generation || !panel.isConnected) return;
      source = parsed;
      compare.disabled = !destination;
      displayReport(result);
      status.textContent = "Local preview ready.";
    } catch (error) {
      if (version === generation && panel.isConnected) status.textContent = error instanceof SyntaxError
        ? "The file is not valid JSON." : error.message;
    }
  }
  file.onchange = format.onchange = preview;
  dateFormat.onchange = rebuild;
  picker.append(create("p", "Preview migration candidates without changing the source file, local records, or cloud records."),
    create("p", destination ? `Destination: ${destination.environment} · ${destination.rabbitryId}`
      : "Cloud comparison is available only on development Preview."),
    formatLabel, fileLabel, dateLabel, create("p", "Unambiguous slash dates are converted to ISO. Review mixed-format files before choosing how to interpret ambiguous dates.", "muted"),
    compare, status);
  panel.append(create("h2", "Import planner"), picker, report);
  if (execution) panel.append(execution);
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
