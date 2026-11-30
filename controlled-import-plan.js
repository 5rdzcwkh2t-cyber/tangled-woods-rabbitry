export const MAX_IMPORT_ITEMS = 50;
export const APPROVAL = "approve-create-only";
export function canonicalImportJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalImportJson).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map(key =>
    `${JSON.stringify(key)}:${canonicalImportJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export async function importSha(value) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(canonicalImportJson(value)))), byte => byte.toString(16).padStart(2, "0")).join("");
}

const systems = { json: "application-json", "rabbit-csv": "everbreed-rabbits", "litter-csv": "everbreed-litters" };
const totals = ["Total Kits", "Live Kits", "Stillborn Kits", "Died Kits", "Sold Kits"];
const historicalDateReasons = new Set(["Ambiguous slash date", "Invalid calendar date"]);
const dateMapping = (row, key, raw) => {
  const field = row.dateFields?.find(item => item.field === key);
  const original = typeof field?.original === "string" ? field.original : field?.overridden ? "" : raw;
  if (typeof original !== "string") return undefined;
  return { original, ...(field?.proposed ? { iso: field.proposed } : {}) };
};
const nonempty = value => typeof value === "string" && value !== "";

export function makeExecutionDraft(report) {
  if (!report.compared || !report.destination?.rabbitryId || !systems[report.source.format]) return null;
  // Global invalid references or unknown sections must be addressed before approval.
  if (report.issues.some(issue => issue.level === "blocked" || issue.level === "conflict" || issue.level === "deferred")) return null;
  const items = [], omitted = [];
  const system = systems[report.source.format];
  const ordered = [...report.records.filter(row => row.type === "rabbit"), ...report.records.filter(row => row.type !== "rabbit")];
  for (const row of ordered) {
    const id = row.sourceRecordId ?? row.proposed?._id;
    const source = { system, id, fingerprint: report.source.sha256 };
    const originals = new Map();
    for (const mapping of row.mappings) if (mapping.disposition !== "preserve") {
      if (!originals.has(mapping.from)) originals.set(mapping.from, []);
      originals.get(mapping.from).push(mapping);
    }
    const fields = { unmapped: row.unmapped, originalMappings: Object.fromEntries(originals),
      ...(row.dateFields?.length ? { dateReview: row.dateFields } : {}) };
    const ambiguousDependency = row.dependencies.length > 0 || row.relationships?.some(link => link.target);
    const snapshotDependencies = row.dependencies.every(key => items.some(item => item.key === key && item.kind === "rabbit")) &&
      row.relationships.every(link => !link.target || ["dam", "sire"].includes(link.role));
    const independentRabbit = row.type === "rabbit" && ["create", "deferred"].includes(row.classification) &&
      !ambiguousDependency && !row.candidates.length &&
      !row.issues.some(issue => issue.level !== "info" && issue.reason !== "Unmapped historical fields");
    const historicalLitter = row.type === "litter" && row.historicalLitter &&
      ["create", "deferred", "blocked"].includes(row.classification) &&
      !row.candidates.length && snapshotDependencies &&
      !row.issues.some(issue => issue.level !== "info" && !(issue.level === "blocked" && historicalDateReasons.has(issue.reason)) &&
        !(issue.level === "deferred" && (["No verified breeding reference.", "Unmapped historical fields"].includes(issue.reason) ||
          issue.reason === "Dependency requires review" && row.dependencies.length)));
    if (independentRabbit) {
      const { _id, ...record } = row.proposed;
      items.push({ key: row.sourceId, kind: "rabbit", source, record, historicalFields: fields, dependsOn: [] });
    } else if (historicalLitter) {
      const history = row.historicalLitter;
      const born = dateMapping(row, "Born", history.born), bred = dateMapping(row, "Bred", history.bred);
      items.push({ key: row.sourceId, kind: "historical-litter", source, dependsOn: row.dependencies, record: {
        name: row.label,
        dates: { ...(born ? { born } : {}), ...(bred ? { bred } : {}) },
        totals: Object.fromEntries(totals.filter(key => Object.hasOwn(row.proposed, key)).map(key => {
          const mapped = row.mappings.find(item => item.from === key && Object.hasOwn(item, "original"));
          return [key, mapped?.original ?? row.proposed[key]];
        })),
        parents: {
          ...(nonempty(history.parentSnapshots.dam) ? { dam: { name: history.parentSnapshots.dam } } : {}),
          ...(nonempty(history.parentSnapshots.sire) ? { sire: { name: history.parentSnapshots.sire } } : {})
        },
        historicalFields: { ...fields, sourceBreedingReferences: history.sourceBreedingReferences, sourceRecord: row.proposed,
          relationshipReview: row.relationships, reviewedParentSourceIds: history.verifiedParents }
      } });
    } else omitted.push({ sourceId: row.sourceId, label: row.label, classification: row.classification });
  }
  return { items, omitted };
}
