import { encodeRabbitId, decodeRabbitId } from "./rabbit-typed-id.js";
import { validateRabbitRecord } from "./rabbit-record-contract.js";
import { BREEDING_STATUSES, BREEDING_OUTCOMES, validateBreedingRecord, validateLitterRecord } from "./breeding-litter-contracts.js";
import { isFinancialImportField as finance } from "./import-financial-fields.js";
import { archivesHistoricalRabbit, HISTORICAL_RABBIT_DATE_FIELDS, HISTORICAL_RABBIT_STATUS_WARNING,
  MISSING_HISTORICAL_RABBIT_DATE } from "./controlled-import-plan.js";

const TYPES = ["rabbit", "breeding", "litter", "kit", "photo"];
const STATES = ["create", "already present", "suggested match", "conflict", "blocked", "deferred"];
const MAX_ROWS = 10_000;
const UNSAFE = new Set(["__proto__", "prototype", "constructor"]);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const has = (value, key) => Object.hasOwn(value, key);
const present = value => value !== undefined && value !== null && value !== "";
const idValid = id => typeof id === "string" ? !!id.trim() && id.length <= 500
  : Number.isFinite(id) && !Object.is(id, -0);
const counts = ["Total Kits", "Live Kits", "Stillborn Kits", "Died Kits", "Sold Kits"];
const common = ["_id", "Archived", "Name", "Prefix", "Breed", "Notes", "Status"];
const fields = {
  rabbit: [...common, "Sex", "Tattoo", "Color", "DoB", "Father", "Mother", "Weight", "Bio", "WeanedDate",
    "weightHistory", "kitMilestones", "kitStatus", "Acquired", "Status Date"],
  breeding: ["_id", "date", "expectedKindlingDate", "kindledDate", "status", "outcome", "notes"],
  litter: [...common, "Born", "Bred", "Dam", "Sire", ...counts]
};
const litterLinks = ["litterId", "litterID", "LitterId", "LitterID", "Litter ID", "litterTypedId"];
const parentLinks = {
  Father: ["FatherID", "FatherId", "fatherId", "FatherTypedId", "fatherTypedId", "SireID", "SireId", "sireId", "Sire ID", "sireTypedId"],
  Mother: ["MotherID", "MotherId", "motherId", "MotherTypedId", "motherTypedId", "DamID", "DamId", "damId", "Dam ID", "damTypedId"]
};
const links = {
  rabbit: [...parentLinks.Father, ...parentLinks.Mother, ...litterLinks],
  breeding: ["doeId", "doeTypedId", "buckId", "buckTypedId"],
  litter: ["breedingId", "breedingTypedId", "DamID", "MotherID", "damTypedId", "SireID", "FatherID", "sireTypedId", "Father", "Mother"]
};
const rootKeys = new Set(["rabbits", "litters", "breedings", "parentLinks", "photos", "photoBackupVersion", "exportedAt"]);

function canon(value) {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (object(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canon(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
const bytes = text => new TextEncoder().encode(text);
async function digest(data) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), byte =>
    byte.toString(16).padStart(2, "0")).join("");
}

export function parseCsv(text, type) {
  if (!["rabbit", "litter"].includes(type)) throw new Error("Select a supported CSV export type.");
  const rows = [];
  let row = [], field = "", state = "start";
  function cell() {
    row.push(field);
    if (row.length > 200) throw new Error("CSV exceeds 200 columns.");
    field = "";
    state = "start";
  }
  function line() {
    cell();
    if (row.length !== 1 || row[0].trim()) rows.push(row);
    if (rows.length > MAX_ROWS + 1) throw new Error("CSV exceeds the record limit.");
    row = [];
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (state === "quoted") {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else state = "closed";
    } else if (c === ",") cell();
    else if (c === "\r" || c === "\n") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      line();
    } else if (state === "closed") throw new Error("Unexpected text after a quoted CSV field.");
    else if (c === '"') {
      if (state !== "start") throw new Error("Unexpected quote in a CSV field.");
      state = "quoted";
    } else { field += c; state = "plain"; }
  }
  if (state === "quoted") throw new Error("Unclosed quoted CSV field.");
  if (state !== "start" || row.length) line();
  const headers = rows.shift()?.map(header => header.trim());
  if (!headers?.length || headers.some(header => !header || UNSAFE.has(header)) || new Set(headers).size !== headers.length) {
    throw new Error("CSV headers are empty, unsafe, or duplicated.");
  }
  const required = type === "rabbit" ? ["Name", "Father", "Mother", "Breed"] : ["Name", "Father", "Mother", "Total Kits"];
  const missing = required.filter(header => !headers.includes(header));
  if (missing.length) throw new Error(`Unverified Everbreed format. Missing expected headers: ${missing.join(", ")}.`);
  if (!rows.length) throw new Error("CSV has no records.");
  return rows.map((values, index) => {
    if (values.length !== headers.length) throw new Error(`CSV record ${index + 1} has ${values.length} fields. Expected ${headers.length}.`);
    return Object.fromEntries(headers.map((header, column) => [header, values[column]]));
  });
}

function parseBackup(text) {
  const parsed = JSON.parse(text, (_key, value) => {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Backup contains a number outside the supported range.");
    return value;
  });
  // JSON.parse accepts repeated keys. Check the validated token stream before
  // using the resulting object so a duplicate cannot silently overwrite data.
  const stack = [];
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[\[\]{}]/g;
  const colon = /\s*:/y;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (token === "{" || token === "[") {
      stack.push(token === "{" ? new Set() : null);
      if (stack.length > 35) throw new Error("Backup exceeds the supported nesting depth.");
    } else if (token === "}" || token === "]") stack.pop();
    else if (stack.at(-1)) {
      colon.lastIndex = match.index + token.length;
      if (colon.test(text)) {
        const key = JSON.parse(token);
        if (UNSAFE.has(key) || stack.at(-1).has(key)) throw new Error("Backup contains an unsafe or duplicate JSON key.");
        stack.at(-1).add(key);
      }
    }
  }
  if (!object(parsed)) throw new Error("Expected an application JSON backup object.");
  for (const key of ["rabbits", "litters", "breedings"]) {
    if (key === "breedings" && !has(parsed, key)) continue;
    if (!Array.isArray(parsed[key]) || parsed[key].some(item => !object(item))) throw new Error(`${key} must be an array of records.`);
  }
  if (has(parsed, "expenses") && (!Array.isArray(parsed.expenses) || parsed.expenses.some(item => !object(item)))) {
    throw new Error("Expenses must be an array in an application backup.");
  }
  if (["parentLinks", "photos"].some(key => has(parsed, key) && !object(parsed[key]))) {
    throw new Error("Parent links and photos must be objects.");
  }
  if (has(parsed, "photoBackupVersion") && (!Number.isInteger(parsed.photoBackupVersion) || parsed.photoBackupVersion < 1)) {
    throw new Error("Invalid photo backup version.");
  }
  if (has(parsed, "exportedAt") && (typeof parsed.exportedAt !== "string" || Number.isNaN(Date.parse(parsed.exportedAt)))) {
    throw new Error("Invalid backup export date.");
  }
  return parsed;
}

export async function parseImportFile(file, format) {
  if (!["json", "rabbit-csv", "litter-csv"].includes(format)) throw new Error("Select an input format.");
  const json = format === "json";
  if (!file || !file.name.toLowerCase().endsWith(json ? ".json" : ".csv") ||
      file.size < 1 || file.size > (json ? 100 : 15) * 1024 * 1024) {
    throw new Error(`Choose a nonempty ${json ? ".json backup up to 100 MiB" : ".csv export up to 15 MiB"}.`);
  }
  const raw = await file.arrayBuffer();
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  if (text.includes("\0")) throw new Error("Unexpected NUL character in the file.");
  const backup = json ? parseBackup(text) : null;
  const collections = json ? { rabbit: backup.rabbits, litter: backup.litters, breeding: backup.breedings || [] }
    : { [format.split("-")[0]]: parseCsv(text, format.split("-")[0]) };
  if (Object.values(collections).reduce((total, items) => total + items.length, 0) > MAX_ROWS) {
    throw new Error("The file exceeds 10,000 operational records.");
  }
  return { name: file.name, format, sha256: await digest(raw), collections, backup };
}

function sanitize(value, path, excluded) {
  if (Array.isArray(value)) return value.map((item, i) => sanitize(item, `${path}[${i}]`, excluded));
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    const field = `${path}[${JSON.stringify(key)}]`;
    if (finance(key)) { excluded.push(field); return []; }
    if (UNSAFE.has(key)) throw new Error("Unsafe import field.");
    return [[key, sanitize(item, field, excluded)]];
  }));
}

const orderedText = value => String(value ?? "").normalize("NFKC").trim().toLowerCase();
const sex = record => orderedText(record.Sex ?? record.sex);
const issue = (row, level, message, reason = message) => row.issues.push({ level, reason, message });
const status = row => row.issues.some(item => item.level === "blocked") ? "blocked"
  : row.issues.some(item => item.level === "conflict") ? "conflict"
  : row.issues.some(item => item.level === "deferred") ? "deferred" : row.match;

async function makeRow(type, raw, index, source) {
  const excluded = [];
  const safe = sanitize(raw, `${type} ${index + 1}`, excluded);
  const csv = source.format !== "json";
  const idFields = ["_id", "id", ...(csv ? ["ID", type === "rabbit" ? "Rabbit ID" : "Litter ID"] : [])];
  const found = idFields.filter(key => present(safe[key]));
  const provided = safe[found[0]];
  const hasId = idValid(provided);
  const stable = hasId ? encodeRabbitId(provided) : `sha256:${await digest(bytes(canon(safe)))}`;
  const row = { type: type === "rabbit" && litterLinks.some(key => present(safe[key])) ? "kit" : type,
    collection: type, sourceId: `${type}:${stable}`, sourceRecordId: hasId ? provided : null,
    sourceRow: index + 1, label: String(safe.Name || safe.date || `${type} ${index + 1}`), proposed: {},
    mappings: [], unmapped: {}, excluded, issues: [], relationships: [], dependencies: [], match: "create", candidates: [] };
  if (found.some(key => !idValid(safe[key]) || !Object.is(safe[key], provided))) issue(row, "blocked", "Invalid or conflicting source ID fields.");
  if (!hasId) issue(row, "info", "No explicit ID. Identity is a hash of the nonfinancial row and changes if the row is edited.");
  const aliases = type === "rabbit" ? { name: "Name", sex: "Sex", status: "Status", DOB: "DoB", dob: "DoB",
    "Date of Birth": "DoB", "Birth Date": "DoB", "Date Acquired": "Acquired", StatusDate: "Status Date",
    "Weaned Date": "WeanedDate", Sire: "Father", Dam: "Mother", "Sire Name": "Father", "Dam Name": "Mother" } : {};
  for (const [key, value] of Object.entries(safe)) {
    if (idFields.includes(key)) {
      row.mappings.push({ from: key, to: "source identity", value });
      continue;
    }
    if (links[type].includes(key)) {
      row.mappings.push({ from: key, to: "relationship review", value });
      continue;
    }
    const target = aliases[key] || key;
    if (!fields[type].includes(target)) {
      row.unmapped[key] = value;
      if (present(value)) issue(row, "deferred", `No approved mapping for ${key}.`, "Unmapped historical fields");
      continue;
    }
    let next = value;
    if (target === "Sex" && ["doe", "buck", "unknown"].includes(orderedText(value))) {
      const normalized = orderedText(value);
      next = normalized[0].toUpperCase() + normalized.slice(1);
    }
    if (counts.includes(target) && (value === "" || (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)))) {
      next = value === "" ? undefined : Number(value);
    }
    if (has(row.proposed, target) && canon(row.proposed[target]) !== canon(next)) {
      issue(row, "conflict", `Conflicting mappings for ${target}.`);
    } else if (next !== undefined) row.proposed[target] = next;
    row.mappings.push({ from: key, to: target, original: value, value: next ?? null,
      disposition: next === undefined ? "blank → absent" : key === target && Object.is(value, next) ? "preserve" : "transform" });
  }
  if (row.type === "rabbit") for (const field of ["Father", "Mother", "Status"]) {
    if (row.proposed[field] !== null) continue;
    delete row.proposed[field];
    const mapped = row.mappings.find(mapping => mapping.to === field);
    mapped.disposition = "null → absent in profile";
  }
  row.proposed._id = hasId ? provided : `import-${type}-${stable.slice(7)}`;
  return { row, safe };
}

const cloudKey = (type, typedId) => `${type}:${typedId}`;
const display = record => [record.Prefix, record.Name ?? record.name].filter(Boolean).join(" ");
export function historicalDate(value, format, isValidDate) {
  if (isValidDate(value)) return { value, kind: "iso" };
  const slash = typeof value === "string" && /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  if (!slash) return { kind: "invalid" };
  const [, left, right, year] = slash;
  const iso = (month, day) => `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  const mdy = iso(left, right), dmy = iso(right, left);
  const monthFirst = isValidDate(mdy), dayFirst = isValidDate(dmy);
  if (!monthFirst && !dayFirst) return { kind: "invalid" };
  if (!dayFirst) return { value: mdy, kind: "mdy" };
  if (!monthFirst) return { value: dmy, kind: "dmy" };
  if (mdy === dmy) return { value: mdy, kind: "same" };
  return { value: format === "mdy" ? mdy : format === "dmy" ? dmy : undefined, kind: "ambiguous", mdy, dmy };
}

function normalizeHistory(row, format, checks, evidence, overrides, applied) {
  const record = row.proposed;
  const seen = new Set();
  row.dateFields = [];
  function date(value, field, required = false) {
    const override = overrides.get(JSON.stringify([row.reviewId, field]));
    const historicalProfileDate = row.type === "rabbit" && HISTORICAL_RABBIT_DATE_FIELDS.includes(field);
    const missing = !present(value);
    if (missing && !required && !override && !(historicalProfileDate && (field === "DoB" || has(record, field)))) return value;
    const result = historicalProfileDate && missing ? { kind: "missing" } : historicalDate(value, format, checks.isValidDate);
    if (result.kind !== "missing") seen.add(result.kind);
    const proposed = override?.value ?? result.value;
    row.dateFields.push({ field, original: value ?? null, proposed: proposed ?? null, kind: result.kind,
      ...(historicalProfileDate && missing ? { sourcePresent: has(record, field) } : {}),
      ...(result.kind === "ambiguous" ? { monthFirst: result.mdy, dayFirst: result.dmy } : {}),
      overridden: !!override });
    if (historicalProfileDate && !missing && typeof value !== "string") {
      issue(row, "blocked", `Invalid ${field} date type. A source date must be text or blank.`, "Invalid calendar date");
      return value;
    }
    if (override) {
      applied.push(override);
      row.mappings.push({ from: field, to: field, original: value ?? null, value: override.value,
        disposition: "explicit field override" });
      return override.value;
    }
    if (historicalProfileDate && !result.value && (missing || typeof value === "string")) {
      const note = missing ? `${field} was missing or blank.` :
        result.kind === "ambiguous" ? `${field} (${value}) is ambiguous: month/day/year gives ${result.mdy}, day/month/year gives ${result.dmy}.` :
          `Invalid ${field} date.`;
      // Retain the original in dateReview and leave the live profile field unset.
      const reason = missing ? MISSING_HISTORICAL_RABBIT_DATE :
        result.kind === "ambiguous" ? "Ambiguous slash date" : "Invalid calendar date";
      issue(row, "warning", `${note} The cloud profile date will stay blank until reviewed.`, reason);
      delete record[field];
      return undefined;
    }
    if (result.kind === "invalid") issue(row, "blocked", `Invalid ${field} date.`, "Invalid calendar date");
    else if (!result.value) issue(row, "blocked",
      `${field} (${value}) is ambiguous: month/day/year gives ${result.mdy}, day/month/year gives ${result.dmy}.`, "Ambiguous slash date");
    else if (result.value !== value) {
      row.mappings.push({ from: field, to: field, original: value, value: result.value,
        disposition: result.kind === "ambiguous" ? `slash date interpreted as ${format.toUpperCase()}` : "unambiguous slash date → ISO" });
      return result.value;
    }
    return value;
  }
  function field(key, required = false) {
    if (has(record, key) || required) {
      const next = date(record[key], key, required);
      if (next !== undefined) record[key] = next;
    }
  }
  if (row.collection === "rabbit") {
    for (const key of HISTORICAL_RABBIT_DATE_FIELDS) field(key, row.type === "rabbit" && key === "DoB");
    if (Array.isArray(record.weightHistory)) {
      record.weightHistory = record.weightHistory.map((item, index) => object(item) && has(item, "date")
        ? { ...item, date: date(item.date, `weightHistory[${index}].date`, true) } : item);
    }
    if (object(record.kitMilestones)) {
      record.kitMilestones = { ...record.kitMilestones };
      for (const key of ["weaned", "separated", "readyForSale"]) if (has(record.kitMilestones, key)) {
        record.kitMilestones[key] = date(record.kitMilestones[key], `kitMilestones.${key}`, true);
      }
    }
    if (row.type === "rabbit" ? archivesHistoricalRabbit(record.Status) :
        ["sold", "deceased", "dead", "died", "culled"].includes(orderedText(record.Status))) {
      if (!has(record, "Archived") || typeof record.Archived === "boolean") {
        if (record.Archived !== true) {
          row.mappings.push({ from: "Archived", to: "Archived", original: record.Archived ?? null,
            value: true, disposition: "historical status → archived; original status preserved" });
          record.Archived = true;
        }
      }
      if (row.type === "rabbit") issue(row, "warning",
        "This historical status is preserved verbatim. The rabbit stays out of active inventory until explicitly unarchived.",
        HISTORICAL_RABBIT_STATUS_WARNING);
    }
    if (present(record.Weight)) issue(row, "info",
      "Original Weight is preserved as an undated profile value. It does not create a dated observation.",
      "Undated profile weight preserved");
  } else if (row.collection === "breeding") {
    field("date", true);
    field("expectedKindlingDate");
    field("kindledDate");
  } else {
    field("Born", true);
    field("Bred");
  }
  for (const kind of seen) evidence[kind]++;
}

function reviewChronology(row, isValidDate) {
  const record = row.proposed;
  function order(earlier, earlierLabel, later, laterLabel) {
    if (isValidDate(earlier) && isValidDate(later) && earlier > later) {
      issue(row, "warning", `${laterLabel} (${later}) is earlier than ${earlierLabel} (${earlier}). Review the source dates.`,
        "Questionable chronology");
    }
  }
  if (row.collection === "rabbit") {
    for (const [label, date] of [["Acquired", record.Acquired], ["Status date", record["Status Date"]],
      ["Weaned date", record.WeanedDate], ...Object.entries(record.kitMilestones || {}).filter(([key]) =>
        ["weaned", "separated", "readyForSale"].includes(key))]) order(record.DoB, "Birth date", date, label);
    order(record.Acquired, "Acquired", record["Status Date"], "Status date");
    if (Array.isArray(record.weightHistory)) for (const [i, weight] of record.weightHistory.entries()) {
      order(record.DoB, "Birth date", weight?.date, `Weight entry ${i + 1}`);
    }
  } else if (row.collection === "breeding") {
    order(record.date, "Breeding date", record.expectedKindlingDate, "Expected kindling date");
    order(record.date, "Breeding date", record.kindledDate, "Recorded kindling date");
  } else order(record.Bred, "Breeding date", record.Born, "Litter birth date");
}

function reviewChoices(source, resolutions, isValidDate) {
  if (resolutions && resolutions.sourceSha256 !== source.sha256) throw new Error("Review choices belong to a different source file.");
  const dates = new Map(), duplicates = new Map();
  for (const choice of resolutions?.dates || []) {
    if (typeof choice?.record !== "string" || typeof choice.field !== "string" || !isValidDate(choice.value)) {
      throw new Error("A date override must name a source field and use a valid ISO calendar date.");
    }
    dates.set(JSON.stringify([choice.record, choice.field]), { record: choice.record, field: choice.field, value: choice.value });
  }
  for (const choice of resolutions?.duplicates || []) {
    if (typeof choice?.record !== "string" || !["distinct", "defer", "existing"].includes(choice.action) ||
        (choice.action === "existing" && typeof choice.target !== "string")) throw new Error("Invalid duplicate review choice.");
    duplicates.set(choice.record, { record: choice.record, action: choice.action,
      ...(choice.action === "existing" ? { target: choice.target } : {}) });
  }
  return { dates, duplicates };
}

export const MAX_IMPORT_REVIEW_BYTES = 2 * 1024 * 1024;
export async function readSavedImportReview(file, source, isValidDate) {
  if (file.size > MAX_IMPORT_REVIEW_BYTES) throw new Error("Review decisions exceed the 2 MiB file limit.");
  const review = JSON.parse(await file.text());
  if (!object(review) || review.version !== 1 || review.kind !== "rabbitry-import-review" ||
      Object.keys(review).some(key => !["version", "kind", "sourceSha256", "sourceFormat", "dateFormat", "dates", "duplicates"].includes(key)) ||
      !["unambiguous", "mdy", "dmy"].includes(review.dateFormat) ||
      !Array.isArray(review.dates) || !Array.isArray(review.duplicates)) {
    throw new Error("Choose a valid import review decisions file.");
  }
  if (review.sourceSha256 !== source.sha256 || review.sourceFormat !== source.format) {
    throw new Error("These review decisions belong to a different source file or format.");
  }
  return { dateFormat: review.dateFormat, ...reviewChoices(source, review, isValidDate) };
}

function groupReasons(rows) {
  const groups = new Map();
  for (const row of rows) {
    for (const reason of new Set(row.issues.filter(item => item.level !== "info").map(item => item.reason))) {
      groups.set(reason, (groups.get(reason) || 0) + 1);
    }
  }
  return [...groups].map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}
function indexBy(values, keyFor) {
  const index = new Map();
  for (const value of values) {
    const key = keyFor(value);
    if (key === null) continue;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(value);
  }
  return index;
}
function naturalKey(type, record) {
  if (type === "breeding") return [record.date, record.doeTypedId, record.buckTypedId].every(present)
    ? canon([record.date, record.doeTypedId, record.buckTypedId]) : null;
  if (type === "litter") return record.Name && record.Born ? canon([orderedText(display(record)), record.Born]) : null;
  const tattoo = orderedText(record.Tattoo);
  return tattoo ? `tattoo:${tattoo}` : orderedText(display(record)) ? `name:${orderedText(display(record))}` : null;
}

export async function buildImportPreview(source, { cloud, checks, destination = null, dateFormat = "unambiguous", resolutions } = {}) {
  if (!["unambiguous", "mdy", "dmy"].includes(dateFormat)) throw new Error("Choose a supported historical date format.");
  const items = (await Promise.all(Object.entries(source.collections).flatMap(([type, rows]) =>
    rows.map((raw, index) => makeRow(type, raw, index, source)))));
  const issues = [];
  const excluded = [];
  const unmapped = {};
  const backup = source.backup || {};
  for (const [key, value] of Object.entries(backup)) {
    if (finance(key)) excluded.push(`backup[${JSON.stringify(key)}]`);
    else if (!rootKeys.has(key)) {
      unmapped[key] = sanitize(value, `backup[${JSON.stringify(key)}]`, excluded);
      issues.push({ level: "deferred", message: `Unsupported backup section: ${key}.` });
    }
  }
  if (backup.photoBackupVersion > 1) issues.push({ level: "deferred", message: "This photo backup version is unverified." });
  const rows = items.map(item => item.row);
  const choices = reviewChoices(source, resolutions, checks.isValidDate);
  const appliedDates = [], appliedDuplicates = [];
  const dateEvidence = { iso: 0, mdy: 0, dmy: 0, same: 0, ambiguous: 0, invalid: 0 };
  for (const row of rows) {
    row.reviewId = JSON.stringify([row.sourceId, row.sourceRow]);
    row.historical = { version: 1, fields: Object.entries(row.unmapped).map(([field, value]) => ({ field, value })) };
    normalizeHistory(row, dateFormat, checks, dateEvidence, choices.dates, appliedDates);
    reviewChronology(row, checks.isValidDate);
  }
  const mixedDates = dateEvidence.mdy > 0 && dateEvidence.dmy > 0;
  if (mixedDates) issues.push({ level: "info", message:
    "Mixed slash-date conventions detected. Unambiguous dates keep their own convention. The selected format applies only to ambiguous dates." });
  const bySource = indexBy(items, item => item.row.sourceId);
  const rabbitsByLegacyKey = indexBy(items.filter(item => item.row.collection === "rabbit"),
    ({ row }) => row.sourceRecordId === null ? null : String(row.sourceRecordId));
  const cloudItems = Object.entries(cloud || {}).filter(([type]) => ["rabbit", "breeding", "litter"].includes(type))
    .flatMap(([type, entries]) => entries.map(entry => ({ type, ...entry })));
  const cloudIds = indexBy(cloudItems, entry => cloudKey(entry.type, entry.metadata.typedId));
  const naturalCloud = indexBy(cloudItems, entry => {
    const key = naturalKey(entry.type, entry.record);
    return key === null ? null : cloudKey(entry.type, key);
  });
  const cloudRabbitNames = indexBy(cloudItems.filter(item => item.type === "rabbit"),
    item => orderedText(display(item.record)) || null);
  const sourceRabbitNames = indexBy(items.filter(item => item.row.collection === "rabbit"),
    ({ row }) => orderedText(display(row.proposed)) || null);
  for (const group of bySource.values()) if (group.length > 1) {
    for (const { row } of group) issue(row, "conflict", "Duplicate source identity.");
  }

  const corrections = new Map();
  for (const [key, correction] of Object.entries(backup.parentLinks || {})) {
    const match = /^(.*)\|(Father|Mother)$/.exec(key);
    const owners = match && rabbitsByLegacyKey.get(match[1]);
    if (owners?.length !== 1 || !object(correction) ||
        !(correction.kind === "record" && idValid(correction.id) ||
          correction.kind === "text" && typeof correction.label === "string" && correction.label.trim())) {
      issues.push({ level: "blocked", message: `Invalid, orphaned or ambiguous pedigree correction: ${key}.`,
        value: sanitize(correction, `parentLinks[${JSON.stringify(key)}]`, excluded) });
      continue;
    }
    const safeCorrection = sanitize(correction, `parentLinks[${JSON.stringify(key)}]`, excluded);
    corrections.set(`${owners[0].row.sourceId}|${match[2]}`, safeCorrection);
    if (Object.keys(safeCorrection).some(field => !["kind", "id", "label"].includes(field))) {
      issue(owners[0].row, "deferred", "Pedigree correction contains unmapped fields.");
    }
  }

  function associate(row, role, type, references, required, expectedSex) {
    if (!references.length) {
      if (required) issue(row, "deferred", `No verified ${role} reference.`);
      return null;
    }
    const targets = new Set();
    for (const { value, typed, legacyString } of references) {
      let typedId;
      try {
        if (typed) {
          const id = decodeRabbitId(value);
          if (!idValid(id)) throw new Error();
          typedId = encodeRabbitId(id);
        } else if (idValid(value)) typedId = encodeRabbitId(value);
      } catch { /* The invalid reference is reported below. */ }
      if (!typedId) {
        issue(row, "blocked", `Invalid ${role} identity.`);
        continue;
      }
      const sourceMatches = legacyString ? rabbitsByLegacyKey.get(String(value)) : bySource.get(cloudKey(type, typedId));
      const external = cloudIds.get(cloudKey(type, typedId));
      if (sourceMatches?.length === 1) targets.add(sourceMatches[0]);
      else if (!sourceMatches?.length && external?.length === 1) targets.add(external[0]);
      else issue(row, sourceMatches?.length || external?.length ? "conflict" : "deferred",
        `The ${role} reference is ${sourceMatches?.length || external?.length ? "ambiguous" : "unresolved"}.`);
    }
    if (targets.size !== 1) {
      if (targets.size > 1) issue(row, "conflict", `The ${role} references disagree.`);
      return null;
    }
    const target = [...targets][0];
    const record = target.row?.proposed ?? target.record;
    const typedId = target.row ? encodeRabbitId(record._id) : target.metadata.typedId;
    if (target.row === row || (expectedSex && sex(record) !== expectedSex)) {
      issue(row, "blocked", `The ${role} reference is self-linked or has the wrong sex.`);
    }
    if (record.Archived === true || target.metadata?.deletedAt != null) {
      issue(row, "deferred", `The ${role} target is archived or deleted; current cloud writes may reject it.`);
    }
    if (target.row) row.dependencies.push(target.row.sourceId);
    row.relationships.push({ role, target: target.row?.sourceId ?? typedId });
    return { typedId, record };
  }
  const refs = (raw, ...keys) => keys.filter(key => present(raw[key])).map(key =>
    ({ value: raw[key], typed: key.endsWith("TypedId") }));

  const relationshipOrder = [...items.filter(item => item.row.collection !== "litter"),
    ...items.filter(item => item.row.collection === "litter")];
  for (const { row, safe } of relationshipOrder) {
    const record = row.proposed;
    if (row.collection === "rabbit") {
      if (typeof record.Name !== "string" || !record.Name.trim()) issue(row, "blocked", "Rabbit name is required.");
      if (!(row.type === "kit" ? ["doe", "buck", "unknown", ""] : ["doe", "buck"]).includes(sex(record))) {
        issue(row, "blocked", "Unsupported rabbit sex for this cloud creation path.");
      }
      if (has(record, "Archived") && typeof record.Archived !== "boolean") issue(row, "blocked", "Archive flag must be Boolean.");
      for (const [validate, value, reason] of [
        [checks.validateWeightHistory, record.weightHistory, "Invalid weight history"],
        [checks.validateMilestones, record.kitMilestones, "Invalid developmental milestones"]
      ]) {
        try { validate(value); } catch (error) { issue(row, "blocked", error.message, reason); }
      }
      if (record.WeanedDate && record.kitMilestones?.weaned && record.WeanedDate !== record.kitMilestones.weaned) {
        issue(row, "conflict", "WeanedDate and the dated weaning milestone disagree.");
      }
      try { validateRabbitRecord(record); } catch (error) { issue(row, "blocked", error.message, "Invalid rabbit record fields"); }
      if (row.type === "kit") {
        const litter = associate(row, "litter", "litter", refs(safe, ...litterLinks), true);
        if (litter) {
          record.litterTypedId = litter.typedId;
          for (const [field, inherited] of [["DoB", "Born"], ["Breed", "Breed"], ["Father", "Sire"], ["Mother", "Dam"]]) {
            if (present(record[field]) && present(litter.record[inherited]) && record[field] !== litter.record[inherited]) {
              issue(row, "deferred", `Kit ${field} differs from the current litter inheritance rules.`);
            }
          }
        }
      }
      for (const [role, expected] of [["Father", "buck"], ["Mother", "doe"]]) {
        const correction = corrections.get(`${row.sourceId}|${role}`);
        const original = refs(safe, ...parentLinks[role]);
        if (correction) row.mappings.push({ from: `parentLinks.${role}`, to: "reviewed pedigree correction", value: correction });
        if (correction?.kind === "text") {
          row.relationships.push({ role, text: correction.label });
          if (row.type === "kit") issue(row, "deferred", "Manual kit pedigree correction cannot override inherited links.");
          if (original.length) issue(row, "deferred", "Explicit source pedigree links remain preview-only.");
          continue;
        }
        const references = correction?.kind === "record"
          ? [{ value: correction.id, legacyString: typeof correction.id === "string" }] : original;
        if (correction && row.type === "kit") issue(row, "deferred", "Manual kit pedigree correction cannot override inherited links.");
        if (references.length) associate(row, role, "rabbit", references, false, expected);
        else if (present(record[role])) {
          const key = orderedText(record[role]);
          const suggestions = [...(sourceRabbitNames.get(key) || []).filter(item => item.row !== row).map(item => item.row.sourceId),
            ...(cloudRabbitNames.get(key) || []).map(item => item.metadata.typedId)];
          row.relationships.push({ role, text: record[role], suggestions });
          if (suggestions.length > 1) issue(row, "info", `Ambiguous ${role} name. Preserve as text unless verified.`);
        }
      }
    } else if (row.collection === "breeding") {
      const doe = associate(row, "doe", "rabbit", refs(safe, "doeId", "doeTypedId"), true, "doe");
      const buck = associate(row, "buck", "rabbit", refs(safe, "buckId", "buckTypedId"), true, "buck");
      if (doe) record.doeTypedId = doe.typedId;
      if (buck) record.buckTypedId = buck.typedId;
      if (!BREEDING_STATUSES.includes(record.status) || (record.outcome !== undefined && !BREEDING_OUTCOMES.includes(record.outcome))) {
        issue(row, "blocked", "Invalid breeding status or outcome.");
      }
      if (record.status === "Kindled" && !present(record.kindledDate)) issue(row, "deferred", "Historical kindling date is missing.");
      if (doe && buck) {
        try { validateBreedingRecord(record); } catch (error) { issue(row, "blocked", error.message, "Invalid breeding record fields"); }
      }
    } else {
      for (const key of counts) if (has(record, key) && (!Number.isSafeInteger(record[key]) || record[key] < 0)) {
        issue(row, "blocked", `Invalid ${key}.`);
      }
      const breeding = associate(row, "breeding", "breeding", refs(safe, "breedingId", "breedingTypedId"), true);
      const dam = associate(row, "dam", "rabbit", refs(safe, "DamID", "MotherID", "damTypedId"), false, "doe");
      const sire = associate(row, "sire", "rabbit", refs(safe, "SireID", "FatherID", "sireTypedId"), false, "buck");
      if (dam && sire && dam.typedId === sire.typedId) issue(row, "blocked", "Litter dam and sire cannot be the same rabbit.");
      if (breeding) {
        record.breedingTypedId = breeding.typedId;
        const linked = breeding.record;
        if (linked.status !== "Kindled" || !checks.isValidDate(linked.kindledDate)) {
          issue(row, "deferred", "Linked breeding is not eligible for litter creation.");
        } else if (record.Born !== linked.kindledDate ||
            present(record.Bred) && record.Bred !== linked.date ||
            dam && present(linked.doeTypedId) && dam.typedId !== linked.doeTypedId ||
            sire && present(linked.buckTypedId) && sire.typedId !== linked.buckTypedId) {
          issue(row, "conflict", "Litter dates or parents disagree with the linked breeding.");
        }
        if (dam) record.damTypedId = dam.typedId;
        if (sire) record.sireTypedId = sire.typedId;
        if (!dam && present(linked.doeTypedId)) record.damTypedId = linked.doeTypedId;
        if (!sire && present(linked.buckTypedId)) record.sireTypedId = linked.buckTypedId;
      } else {
        row.historicalLitter = {
          mode: "unlinked historical litter",
          breeding: null,
          born: record.Born ?? null,
          bred: record.Bred ?? null,
          recordedTotal: record["Total Kits"] ?? null,
          parentSnapshots: { dam: record.Dam ?? safe.Mother ?? null, sire: record.Sire ?? safe.Father ?? null },
          verifiedParents: { dam: dam?.typedId ?? null, sire: sire?.typedId ?? null },
          sourceBreedingReferences: refs(safe, "breedingId", "breedingTypedId"),
          requirement: "Future historical-litter API and schema support required. No breeding record is proposed."
        };
      }
      if (record.damTypedId && record.sireTypedId && record.Dam && record.Sire) {
        try { validateLitterRecord(record); } catch (error) { issue(row, "blocked", error.message, "Invalid litter record fields"); }
      }
      if (present(safe.Father) || present(safe.Mother)) {
        row.relationships.push({ role: "historical parent names", father: safe.Father ?? null, mother: safe.Mother ?? null });
        if (breeding) issue(row, "info", "Current litter creation derives the parent name snapshots from the linked breeding.");
      }
    }
  }

  const claims = new Set(cloud?.claimedBreedingTypedIds || []);
  const litterClaims = indexBy(rows.filter(row => row.type === "litter"), row => row.proposed.breedingTypedId ?? null);
  for (const group of litterClaims.values()) if (group.length > 1) {
    for (const row of group) issue(row, "conflict", "Multiple source litters claim the same breeding.");
  }
  const sourceMatches = indexBy(rows, row => {
    const key = naturalKey(row.collection, row.proposed);
    return key === null ? null : cloudKey(row.collection, key);
  });
  const duplicateGroups = [];
  const reviewable = new Set(), hardDuplicates = new Set();
  const summary = record => Object.fromEntries(["Name", "Prefix", "Tattoo", "Sex", "DoB", "Born", "date", "Status", "status", "Archived"]
    .filter(key => has(record, key) && (record[key] === null || ["boolean", "number", "string"].includes(typeof record[key])))
    .map(key => [key, record[key]]));
  const describeSource = row => ({ reviewId: row.reviewId, label: row.label, sourceRow: row.sourceRow, fields: summary(row.proposed) });
  function groupSource(group, reason, hard = false) {
    duplicateGroups.push({ reason, hard, sources: group.map(describeSource), candidates: [] });
    for (const row of group) {
      reviewable.add(row.reviewId);
      if (hard) hardDuplicates.add(row.reviewId);
    }
  }
  for (const group of bySource.values()) if (group.length > 1) {
    groupSource(group.map(({ row }) => row), "Identical source identity", true);
  }
  for (const group of sourceMatches.values()) if (group.length > 1) {
    groupSource(group, "Possible duplicate source records");
    for (const row of group) if (choices.duplicates.get(row.reviewId)?.action !== "distinct") {
      issue(row, "conflict", "Multiple source records share a possible identity. Review each individually.");
    }
  }
  for (const row of rows) {
    if (!cloud) {
      issue(row, "deferred", "Authenticated destination comparison has not completed.");
      continue;
    }
    const targetId = encodeRabbitId(row.proposed._id);
    const exact = cloudIds.get(cloudKey(row.collection, targetId)) || [];
    const key = naturalKey(row.collection, row.proposed);
    const candidates = new Set(key === null ? [] : naturalCloud.get(cloudKey(row.collection, key)) || []);
    if (row.collection === "rabbit" && display(row.proposed)) {
      for (const entry of cloudRabbitNames.get(orderedText(display(row.proposed))) || []) candidates.add(entry);
    }
    const matches = exact.length ? exact : [...candidates];
    if (row.type === "rabbit") {
      const system = source.format === "json" ? "application-json" : "everbreed-rabbits";
      row.previouslyImported = matches.some(({ record, metadata }) => {
        const evidence = record.importProvenance?.source;
        return metadata.deletedAt == null && record.importProvenance?.jobId && evidence?.system === system &&
          Object.is(evidence.id, row.sourceRecordId ?? row.proposed._id);
      });
    }
    row.candidates = matches.map(match => ({ typedId: match.metadata.typedId, revision: match.metadata.revision,
      label: display(match.record) || match.record.date || "Unnamed cloud record", fields: summary(match.record) }));
    if (exact.length === 1) {
      const actual = exact[0].record;
      const comparable = Object.fromEntries(Object.keys(row.proposed).filter(field => has(actual, field)).map(field => [
        field, counts.includes(field) && typeof actual[field] === "string" ? Number(actual[field]) : actual[field]
      ]));
      const pendingRelationship = row.relationships.some(rel => ["Father", "Mother"].includes(rel.role));
      if (!pendingRelationship && canon(comparable) === canon(row.proposed)) row.match = "already present";
      else issue(row, "conflict", "Cloud record with this typed ID differs or requires relationship review.");
    } else if (choices.duplicates.get(row.reviewId)?.action !== "distinct") {
      if (matches.length > 1) issue(row, "conflict", "Multiple possible cloud matches.");
      else if (matches.length === 1) row.match = "suggested match";
    }
    if (matches.length && row.match !== "already present") {
      reviewable.add(row.reviewId);
      if (exact.length) hardDuplicates.add(row.reviewId);
      duplicateGroups.push({ reason: exact.length ? "Destination typed ID collision" : "Possible destination matches",
        hard: !!exact.length, sources: [describeSource(row)], candidates: row.candidates });
    }
    if (row.type === "litter" && claims.has(row.proposed.breedingTypedId) && row.match !== "already present") {
      issue(row, "conflict", "The destination breeding already has a current or historical litter claim.");
    }
  }

  for (const row of rows) {
    if (!reviewable.has(row.reviewId)) continue;
    const choice = choices.duplicates.get(row.reviewId);
    if (!choice) continue;
    if (choice.action === "distinct" && hardDuplicates.has(row.reviewId)) {
      issue(row, "conflict", "A distinct-record decision cannot override an exact identity collision.");
      continue;
    }
    if (choice.action === "existing") {
      const selected = row.candidates.filter(item => item.typedId === choice.target);
      if (selected.length !== 1) {
        issue(row, "deferred", "Selected destination candidate is no longer uniquely available.");
        continue;
      }
      row.issues = row.issues.filter(item => item.reason !== "Multiple possible cloud matches.");
      issue(row, "deferred", "Destination identity selected for review. Relationships and fields have not been merged or remapped.");
    } else if (choice.action === "defer") {
      row.issues = row.issues.filter(item => !["Multiple possible cloud matches.",
        "Multiple source records share a possible identity. Review each individually."].includes(item.reason));
      issue(row, "deferred", "Duplicate review explicitly deferred.");
    }
    row.duplicateResolution = choice;
    appliedDuplicates.push(choice);
  }

  await appendPhotos(rows, backup, rabbitsByLegacyKey, cloudIds);
  const dependencyOrder = orderDependencies(rows);
  for (const row of rows) {
    row.classification = status(row);
    delete row.match;
  }
  return {
    version: 1, mode: "read-only preview",
    source: { name: source.name, format: source.format, sha256: source.sha256,
      exportedAt: backup.exportedAt ?? null,
      variant: source.format === "json" ? "Application JSON backup" : "Repository-known Everbreed headers; external variants unverified" },
    destination, compared: !!cloud, excluded, unmapped, issues,
    dates: { format: dateFormat, mixed: mixedDates, affectedRecords: dateEvidence },
    validationReasons: groupReasons(rows),
    historical: { version: 1, sections: Object.entries(unmapped).map(([field, value]) => ({ field, value })) },
    duplicateGroups,
    resolutions: { sourceSha256: source.sha256, dates: appliedDates, duplicates: appliedDuplicates },
    unappliedResolutions: {
      dates: [...choices.dates.values()].filter(choice => !appliedDates.includes(choice)),
      duplicates: [...choices.duplicates.values()].filter(choice => !appliedDuplicates.includes(choice))
    },
    progress: {
      dateOverrides: appliedDates.length,
      pendingDateFields: rows.reduce((total, row) => total + (row.dateFields || []).filter(field => field.proposed === null).length, 0),
      duplicateRecords: reviewable.size,
      reviewedDuplicates: appliedDuplicates.length,
      historicalLitters: rows.filter(row => row.historicalLitter).length
    },
    limitations: [
      "Previewing and saving review decisions do not change records. Execution requires a separate explicit approval.",
      "Authenticated lists include live records only. Hidden tombstone collisions cannot be ruled out.",
      "Eligible standalone rabbits can carry nonfinancial historical fields and original dates. Unresolved profile dates stay unset."
    ],
    counts: Object.fromEntries(TYPES.map(type => [type, rows.filter(row => row.type === type).length])),
    classifications: Object.fromEntries(STATES.map(state => [state, rows.filter(row => row.classification === state).length])),
    dependencyOrder, records: rows
  };
}

async function appendPhotos(rows, backup, owners, cloudIds) {
  const groups = new Map();
  for (const [key, value] of Object.entries(backup.photos || {})) {
    const gallery = key.startsWith("gallery:");
    const ownerKey = gallery ? key.slice(8) : key;
    let images = [value];
    if (gallery) {
      try { images = typeof value === "string" ? JSON.parse(value) : null; } catch { images = null; }
    }
    const invalid = !Array.isArray(images) || !ownerKey;
    if (!groups.has(ownerKey)) groups.set(ownerKey, { photos: [], primary: false });
    const group = groups.get(ownerKey);
    if (!gallery) group.primary = true;
    if (invalid) group.photos.push({ invalid: true, key });
    else for (const [index, image] of images.entries()) group.photos.push({ image, key, gallery, index, extra: gallery && images.length > 9 });
  }
  for (const [key, group] of groups) {
    const matches = owners.get(key) || [];
    const owner = matches.length === 1 ? matches[0].row : null;
    const cloudOwner = owner && cloudIds.get(cloudKey("rabbit", encodeRabbitId(owner.proposed._id)))?.[0];
    const existing = cloudOwner?.record.cloudPhotoGalleryV1?.photos?.length || 0;
    const seen = new Set();
    for (const photo of group.photos) {
      const row = {
        type: "photo", sourceId: `photo:${canon([key, photo.key, photo.index ?? 0])}`,
        label: `Photograph for ${owner?.label || key || "unknown owner"}`, sourceRecordId: null,
        proposed: { owner: owner?.sourceId ?? null, primary: photo.gallery === false },
        mappings: [], excluded: [], unmapped: {}, issues: [], relationships: [], candidates: [],
        dependencies: owner ? [owner.sourceId] : [], match: "create"
      };
      if (!owner) issue(row, "blocked", matches.length ? "Ambiguous photo owner." : "No matching source rabbit for this photo.");
      if (!group.primary) issue(row, "deferred", "No explicit primary photograph. Confirm which gallery photo should be primary.");
      if (group.photos.length + existing > 10 || photo.extra) issue(row, "blocked", "Gallery would exceed the source or destination photo limit.");
      if (existing && row.proposed.primary) issue(row, "deferred", "Review the existing cloud primary before planning photo writes.");
      const image = typeof photo.image === "string" && /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(photo.image);
      if (photo.invalid || !image) issue(row, "blocked", "Invalid or unsupported photo backup entry.");
      else {
        try {
          const decoded = atob(image[2]);
          const format = image[1].toLowerCase();
          const valid = format === "jpeg" ? decoded.startsWith("\xFF\xD8\xFF")
            : format === "png" ? decoded.startsWith("\x89PNG\r\n\x1A\n")
            : decoded.startsWith("RIFF") && decoded.slice(8, 12) === "WEBP";
          if (!valid) throw new Error();
          row.proposed.format = format;
          row.proposed.sourceBytes = decoded.length;
          row.proposed.sourceSha256 = await digest(Uint8Array.from(decoded, char => char.charCodeAt(0)));
          if (decoded.length > 20 * 1024 * 1024) issue(row, "blocked", "Source photo exceeds the 20 MiB preparation limit.");
          if (seen.has(row.proposed.sourceSha256)) issue(row, "conflict", "Duplicate photo bytes for this owner.");
          seen.add(row.proposed.sourceSha256);
          issue(row, "deferred", "Photo needs pixel decoding, dimension checks and JPEG normalization in a future approved stage.");
        } catch { issue(row, "blocked", "Photo data does not match its declared image format."); }
      }
      if (backup.photoBackupVersion > 1) issue(row, "deferred", "Unverified photo backup version.");
      rows.push(row);
    }
  }
}

function orderDependencies(rows) {
  const groups = indexBy(rows, row => row.sourceId);
  const unique = rows.filter(row => groups.get(row.sourceId).length === 1);
  const waiting = new Map(), dependents = new Map();
  for (const row of unique) {
    row.dependencies = [...new Set(row.dependencies)];
    const valid = row.dependencies.filter(id => groups.get(id)?.length === 1);
    if (valid.length !== row.dependencies.length) issue(row, "blocked", "A dependency has no unique source identity.");
    waiting.set(row.sourceId, valid.length);
    for (const id of valid) {
      if (!dependents.has(id)) dependents.set(id, []);
      dependents.get(id).push(row);
    }
  }
  const ready = unique.filter(row => waiting.get(row.sourceId) === 0);
  for (let i = 0; i < ready.length; i++) {
    const row = ready[i];
    for (const child of dependents.get(row.sourceId) || []) {
      if (["blocked", "conflict", "deferred", "suggested match"].includes(status(row))) {
        issue(child, "deferred", `Dependency requires review: ${row.label}.`, "Dependency requires review");
      }
      const remaining = waiting.get(child.sourceId) - 1;
      waiting.set(child.sourceId, remaining);
      if (!remaining) ready.push(child);
    }
  }
  for (const row of unique) if (waiting.get(row.sourceId)) issue(row, "blocked", "Dependency cycle or dependency on a cycle.");
  return ready.filter(row => ["create", "already present"].includes(status(row))).map(row => row.sourceId);
}

export async function readImportDestination({ rabbit, breeding, litter, fetchImpl, rabbitryId, signal }) {
  const paths = new Set(["/api/test-versioned-rabbits", "/api/test-versioned-breedings", "/api/test-versioned-litters"]);
  const options = { rabbitryId, fetchImpl(path, init) {
    const endpoint = path.split("?")[0];
    if (!paths.has(endpoint) || init.method !== "GET" || init.body !== undefined ||
        path !== `${endpoint}?rabbitryId=${encodeURIComponent(rabbitryId)}`) throw new Error("Unexpected destination read.");
    return fetchImpl(path, { ...init, credentials: "same-origin", cache: "no-store", signal });
  } };
  const [rabbits, breedings, litters] = await Promise.all([
    rabbit.listRabbits(options), breeding.listBreedings(options), litter.listLitters(options)
  ]);
  return { rabbit: rabbits, breeding: breedings, litter: litters.litters,
    claimedBreedingTypedIds: litters.claimedBreedingTypedIds };
}
