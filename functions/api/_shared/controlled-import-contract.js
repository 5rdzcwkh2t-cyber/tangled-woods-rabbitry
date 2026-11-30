import { APPROVAL, HISTORICAL_RABBIT_DATE_FIELDS, MAX_IMPORT_ITEMS, archivesHistoricalRabbit, importSha,
  isHistoricalRabbitIsoDate as isDate } from "../../../controlled-import-plan.js";
import { isFinancialImportField } from "../../../import-financial-fields.js";
import { deriveRabbitProjections, validateRabbitRecord } from "../../../rabbit-record-contract.js";
import { encodeRabbitId } from "../../../rabbit-typed-id.js";
import { hexDigest, validateHistoricalDocument } from "./historical-litter-contract.js";

const fail = () => { throw new TypeError("Invalid controlled import plan"); };
const object = value => !!value && typeof value === "object" && !Array.isArray(value);
const shape = (value, keys) => {
  if (!object(value) || Object.keys(value).some(key => !keys.includes(key))) fail();
};
const sourceSystems = new Set(["application-json", "everbreed-rabbits", "everbreed-litters"]);
const rabbitFields = ["Name", "Sex", "DoB", "Prefix", "Tattoo", "Breed", "Color", "Father", "Mother",
  "Status", "Notes", "Weight", "Bio", "WeanedDate", "weightHistory", "kitMilestones", "kitStatus",
  "Acquired", "Status Date", "Archived"];
function nonfinancial(value) {
  if (typeof value === "number" && (Object.is(value, -0) || Number.isInteger(value) && !Number.isSafeInteger(value))) fail();
  if (Array.isArray(value)) value.forEach(nonfinancial);
  else if (object(value)) for (const [key, child] of Object.entries(value)) {
    if (isFinancialImportField(key)) fail();
    nonfinancial(child);
  }
}
function rabbitRecord(input, historicalFields) {
  shape(input, rabbitFields);
  const record = validateRabbitRecord(input);
  const p = deriveRabbitProjections(record);
  if (!p.name || !["doe", "buck"].includes(p.sex)) fail();
  if (Object.hasOwn(record, "Archived") && typeof record.Archived !== "boolean") fail();
  if (archivesHistoricalRabbit(record.Status) && record.Archived !== true) fail();
  if (Object.hasOwn(historicalFields, "originalStatus") &&
      (typeof historicalFields.originalStatus !== "string" || historicalFields.originalStatus !== record.Status)) fail();
  if (Object.hasOwn(historicalFields, "parentNames")) {
    shape(historicalFields.parentNames, ["Father", "Mother"]);
    if (Object.entries(historicalFields.parentNames).some(([key, name]) => typeof name !== "string" || record[key] !== name)) fail();
  }
  for (const field of HISTORICAL_RABBIT_DATE_FIELDS) {
    if (Object.hasOwn(record, field) && record[field] !== "" && !isDate(record[field])) fail();
  }
  if (Object.hasOwn(historicalFields, "dateReview")) {
    if (!Array.isArray(historicalFields.dateReview)) fail();
    const seen = new Set();
    for (const date of historicalFields.dateReview) {
      if (!object(date) || typeof date.field !== "string" || seen.has(date.field)) fail();
      seen.add(date.field);
      if (!HISTORICAL_RABBIT_DATE_FIELDS.includes(date.field)) continue;
      if (date.original !== null && typeof date.original !== "string") fail();
      if (date.proposed === null ? Object.hasOwn(record, date.field) && record[date.field] !== "" :
          !isDate(date.proposed) || record[date.field] !== date.proposed) fail();
    }
  }
  if (Object.hasOwn(record, "weightHistory")) {
    if (!Array.isArray(record.weightHistory) || record.weightHistory.length > 500) fail();
    const found = new Set();
    for (const entry of record.weightHistory) {
      if (!object(entry) || !isDate(entry.date) || typeof entry.ounces !== "number" ||
          !Number.isFinite(entry.ounces) || entry.ounces <= 0 || found.has(entry.date)) fail();
      found.add(entry.date);
    }
  }
  if (Object.hasOwn(record, "kitMilestones")) {
    if (!object(record.kitMilestones)) fail();
    for (const key of ["weaned", "separated", "readyForSale"]) {
      if (Object.hasOwn(record.kitMilestones, key) && !isDate(record.kitMilestones[key])) fail();
    }
    if (record.WeanedDate && record.kitMilestones.weaned && record.WeanedDate !== record.kitMilestones.weaned) fail();
  }
}

export async function validateApprovedPlan(input, approval, digest) {
  if (approval !== APPROVAL || typeof digest !== "string" || !hexDigest.test(digest)) fail();
  const plan = validateRabbitRecord(input, { maxDepth: 26, maxBytes: 200 * 1024 });
  shape(plan, ["version", "sourceFingerprint", "items"]);
  if (plan.version !== 1 || typeof plan.sourceFingerprint !== "string" || !hexDigest.test(plan.sourceFingerprint) ||
      !Array.isArray(plan.items) || !plan.items.length || plan.items.length > MAX_IMPORT_ITEMS) fail();
  nonfinancial(plan);
  const keys = new Map(), identities = new Set();
  for (const [ordinal, item] of plan.items.entries()) {
    shape(item, ["key", "kind", "source", "record", "historicalFields", "dependsOn"]);
    if (typeof item.key !== "string" || !item.key.trim() || item.key.length > 4096 || keys.has(item.key) ||
        !["rabbit", "historical-litter"].includes(item.kind) || !Array.isArray(item.dependsOn) ||
        new Set(item.dependsOn).size !== item.dependsOn.length ||
        item.dependsOn.some(key => typeof key !== "string" || !keys.has(key))) fail();
    shape(item.source, ["system", "id", "fingerprint"]);
    const { id, system, fingerprint } = item.source;
    if (!sourceSystems.has(system) || fingerprint !== plan.sourceFingerprint ||
        (item.kind === "rabbit" && system === "everbreed-litters") ||
        (item.kind === "historical-litter" && system === "everbreed-rabbits") ||
        !(typeof id === "string" && id.length <= 500 && !!id.trim() ||
          Number.isFinite(id) && !Object.is(id, -0) && (!Number.isInteger(id) || Number.isSafeInteger(id)))) fail();
    const typed = encodeRabbitId(id);
    const identity = JSON.stringify([item.kind, system, typed]);
    if (identities.has(identity)) fail();
    identities.add(identity);
    keys.set(item.key, ordinal);
    if (item.kind === "rabbit") {
      if (!object(item.historicalFields)) fail();
      rabbitRecord(item.record, item.historicalFields);
    } else {
      if (Object.hasOwn(item, "historicalFields")) fail();
      validateHistoricalDocument({ source: item.source, record: item.record });
      if (item.record.historicalFields?.importProvenance !== undefined) fail();
    }
  }
  if (await importSha(plan) !== digest) fail();
  return plan;
}
