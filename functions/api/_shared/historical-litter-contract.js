import { isFinancialImportField } from "../../../import-financial-fields.js";
import { validateRabbitRecord } from "../../../rabbit-record-contract.js";
import { encodeRabbitId } from "../../../rabbit-typed-id.js";

export const hexDigest = /^[a-f0-9]{64}$/;
export const operationUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sourceSystem = /^[a-z][a-z0-9-]{0,79}$/;
const totalFields = ["Total Kits", "Live Kits", "Stillborn Kits", "Died Kits", "Sold Kits"];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = () => { throw new TypeError("Invalid historical litter document"); };
const shape = (value, keys) => {
  if (!object(value) || Object.keys(value).some(key => !keys.includes(key))) fail();
};
const identifier = value => (typeof value === "string" && !!value.trim() && value.length <= 500)
  || (Number.isFinite(value) && !Object.is(value, -0) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value)));
const text = (value, maxLength) => typeof value === "string" && value.length <= maxLength;

function isoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value && !value.startsWith("0000-");
}

export function parseHistoricalRequest(raw) {
  // Reject duplicate JSON keys before the parsed document can hide an original value.
  const stack = [];
  const colon = /\s*:/y;
  for (const match of raw.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[\[\]{}]/g)) {
    const [token] = match;
    if (token === "{" || token === "[") {
      stack.push(token === "{" ? new Set() : null);
      if (stack.length > 32) fail();
    } else if (token === "}" || token === "]") stack.pop();
    else if (stack.at(-1)) {
      colon.lastIndex = match.index + token.length;
      if (colon.test(raw)) {
        const key = JSON.parse(token);
        if (stack.at(-1).has(key)) fail();
        stack.at(-1).add(key);
      }
    }
  }
  return JSON.parse(raw);
}

function nonfinancial(value) {
  if (typeof value === "number" && (Object.is(value, -0) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) fail();
  if (Array.isArray(value)) value.forEach(nonfinancial);
  else if (object(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (isFinancialImportField(key)) fail();
      nonfinancial(item);
    }
  }
}

export function validateHistoricalDocument(document) {
  const safe = validateRabbitRecord(document, { maxDepth: 28 });
  shape(safe, ["source", "record"]);
  const { source, record } = safe;
  shape(source, ["system", "id", "fingerprint"]);
  if (typeof source.system !== "string" || !sourceSystem.test(source.system)
      || !identifier(source.id) || typeof source.fingerprint !== "string" || !hexDigest.test(source.fingerprint)) fail();
  shape(record, ["name", "dates", "totals", "parents", "historicalFields"]);
  if (!Object.keys(record).length || (Object.hasOwn(record, "name") && !text(record.name, 1000))) fail();
  if (Object.hasOwn(record, "dates")) {
    shape(record.dates, ["born", "bred"]);
    for (const date of Object.values(record.dates)) {
      shape(date, ["original", "iso"]);
      if (!text(date.original, 200) || (Object.hasOwn(date, "iso") && !isoDate(date.iso))) fail();
    }
  }
  if (Object.hasOwn(record, "totals")) {
    shape(record.totals, totalFields);
    for (const total of Object.values(record.totals)) {
      if (!(Number.isSafeInteger(total) && total >= 0 ||
          typeof total === "string" && /^(0|[1-9]\d*)$/.test(total) && Number.isSafeInteger(Number(total)))) fail();
    }
  }
  if (Object.hasOwn(record, "parents")) {
    shape(record.parents, ["dam", "sire"]);
    for (const parent of Object.values(record.parents)) {
      shape(parent, ["name", "sourceId"]);
      if (!Object.keys(parent).length || (Object.hasOwn(parent, "name") && !text(parent.name, 1000))
          || (Object.hasOwn(parent, "sourceId") && !identifier(parent.sourceId))) fail();
    }
  }
  if (Object.hasOwn(record, "historicalFields") && !object(record.historicalFields)) fail();
  nonfinancial(safe);
  return { document: safe, sourceTypedId: encodeRabbitId(source.id) };
}

export function canonicalHistoricalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalHistoricalJson).join(",")}]`;
  if (object(value)) return `{${Object.keys(value).sort().map(key =>
    `${JSON.stringify(key)}:${canonicalHistoricalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
