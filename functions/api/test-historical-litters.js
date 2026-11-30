import { authenticate, authorize, boundedRequestText } from "./_shared/versioned-rabbit-write.js";
import {
  canonicalHistoricalJson, hexDigest, operationUuid, parseHistoricalRequest, validateHistoricalDocument
} from "./_shared/historical-litter-contract.js";

const reply = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
const invalid = () => reply({ error: "Invalid historical litter request" }, 400);
const conflict = () => reply({ error: "Historical source, operation or revision conflicts with an existing record" }, 409);
const unavailable = () => reply({ error: "Historical litter storage unavailable" }, 503);
const columns = "historical_id, revision, source_system, source_typed_id, source_fingerprint, operation_subject, updated_at, document";
const validTenant = value => typeof value === "string" && !!value.trim() && value.length <= 256;
const validRevision = value => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const PAGE_SIZE = 10;

async function historicalId(system, typedId) {
  const input = new TextEncoder().encode(JSON.stringify(["historical-litter", system, typedId]));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", input)),
    value => value.toString(16).padStart(2, "0")).join("");
}

async function stored(row) {
  const { document, sourceTypedId } = validateHistoricalDocument(JSON.parse(row.document));
  if (sourceTypedId !== row.source_typed_id || document.source.system !== row.source_system ||
      document.source.fingerprint !== row.source_fingerprint ||
      await historicalId(row.source_system, sourceTypedId) !== row.historical_id ||
      !validRevision(row.revision) || !Number.isFinite(Date.parse(row.updated_at))) throw new Error("Invalid historical litter storage");
  return { historicalId: row.historical_id, entityType: "historical-litter", schemaVersion: 1,
    revision: row.revision, updatedAt: row.updated_at, ...document };
}

function query(request) {
  const params = new URL(request.url).searchParams;
  for (const key of params.keys()) {
    if (!["rabbitryId", "historicalId", "revision", "after"].includes(key) || params.getAll(key).length !== 1) return null;
  }
  const rabbitryId = params.get("rabbitryId"), id = params.get("historicalId"), after = params.get("after");
  const raw = params.get("revision");
  const revision = raw === null ? null : /^(0|[1-9]\d*)$/.test(raw) ? Number(raw) : NaN;
  if (!validTenant(rabbitryId) || id !== null && !hexDigest.test(id) ||
      after !== null && (!hexDigest.test(after) || id !== null) ||
      revision !== null && (!validRevision(revision) || id === null)) return null;
  return { rabbitryId, id, revision, after };
}

export async function onRequestGet({ request, env }) {
  const auth = await authenticate(request, env);
  if (auth.error) return auth.error;
  const input = query(request);
  if (!input) return invalid();
  try {
    const { rabbitryId, id, revision, after } = input;
    const access = await authorize(env, rabbitryId, auth.subject, false);
    if (access.error) return access.error;
    if (id !== null) {
      const row = await env.DB.prepare(`SELECT ${columns} FROM historical_litter_versions
        WHERE rabbitry_id = ? AND historical_id = ?${revision === null ? "" : " AND revision = ?"}
        ORDER BY revision DESC LIMIT 1`).bind(rabbitryId, id, ...(revision === null ? [] : [revision])).first();
      return row ? reply({ rabbitryId, litter: await stored(row) }) : reply({ error: "Historical litter not found" }, 404);
    }
    const { results } = await env.DB.prepare(`
      WITH heads AS (
        SELECT historical_id, MAX(revision) AS revision FROM historical_litter_versions
        WHERE rabbitry_id = ? AND historical_id > ? GROUP BY historical_id ORDER BY historical_id LIMIT ?
      )
      SELECT v.* FROM heads h JOIN historical_litter_versions v
      ON v.rabbitry_id = ? AND v.historical_id = h.historical_id AND v.revision = h.revision
      ORDER BY v.historical_id`).bind(rabbitryId, after ?? "", PAGE_SIZE + 1, rabbitryId).all();
    const litters = await Promise.all(results.slice(0, PAGE_SIZE).map(stored));
    return reply({ rabbitryId, litters, nextAfter: results.length > PAGE_SIZE ? litters.at(-1).historicalId : null });
  } catch { return unavailable(); }
}

async function writeInput(request) {
  if (new URL(request.url).search || request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return { error: invalid() };
  }
  try {
    const raw = await boundedRequestText(request);
    if (raw.tooLarge) return { error: reply({ error: "Historical litter request exceeds size limit" }, 413) };
    const body = parseHistoricalRequest(raw.text);
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some(key => !["rabbitryId", "operationId", "baseRevision", "source", "record"].includes(key)) ||
        !validTenant(body.rabbitryId) || typeof body.operationId !== "string" || !operationUuid.test(body.operationId)) {
      return { error: invalid() };
    }
    const baseRevision = Object.hasOwn(body, "baseRevision") ? body.baseRevision : null;
    if (Object.hasOwn(body, "baseRevision") && (!validRevision(baseRevision) || baseRevision >= Number.MAX_SAFE_INTEGER)) return { error: invalid() };
    const { document, sourceTypedId } = validateHistoricalDocument({ source: body.source, record: body.record });
    return { rabbitryId: body.rabbitryId, operationId: body.operationId, baseRevision, document, sourceTypedId };
  } catch { return { error: invalid() }; }
}

export async function onRequestPost({ request, env }) {
  const auth = await authenticate(request, env);
  if (auth.error) return auth.error;
  if (request.headers.get("Origin") !== new URL(request.url).origin) return reply({ error: "Invalid request origin" }, 403);
  const input = await writeInput(request);
  if (input.error) return input.error;
  try {
    const { rabbitryId, operationId, baseRevision, document, sourceTypedId } = input;
    const access = await authorize(env, rabbitryId, auth.subject);
    if (access.error) return access.error;
    const { system, fingerprint } = document.source;
    const id = await historicalId(system, sourceTypedId);
    const revision = baseRevision === null ? 0 : baseRevision + 1;
    const payload = canonicalHistoricalJson(document);
    const receipt = () => env.DB.prepare(`SELECT ${columns} FROM historical_litter_versions
      WHERE rabbitry_id = ? AND operation_id = ?`).bind(rabbitryId, operationId).first();
    const replay = async row => {
      if (row.historical_id !== id || row.revision !== revision || row.document !== payload ||
          row.operation_subject !== auth.subject) return conflict();
      return reply({ rabbitryId, operationId, replayed: true, litter: await stored(row) });
    };
    const previous = await receipt();
    if (previous) return await replay(previous);

    // Guard the head and recheck membership in the same statement that inserts
    // both the new revision and its durable operation receipt.
    const head = baseRevision === null
      ? `NOT EXISTS (SELECT 1 FROM historical_litter_versions
        WHERE rabbitry_id = ? AND historical_id = ?)`
      : `? = (SELECT MAX(revision) FROM historical_litter_versions WHERE rabbitry_id = ? AND historical_id = ?)
        AND EXISTS (SELECT 1 FROM historical_litter_versions
          WHERE rabbitry_id = ? AND historical_id = ? AND revision = 0 AND source_system = ?
          AND source_typed_id = ? AND source_fingerprint = ?)`;
    const bindings = baseRevision === null ? [rabbitryId, id]
      : [baseRevision, rabbitryId, id, rabbitryId, id, system, sourceTypedId, fingerprint];
    const result = await env.DB.prepare(`INSERT INTO historical_litter_versions
      (rabbitry_id, historical_id, revision, source_system, source_typed_id, source_fingerprint,
        operation_id, operation_subject, updated_at, document)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM rabbitry_memberships m JOIN rabbitries r ON r.id = m.rabbitry_id
        WHERE m.rabbitry_id = ? AND m.access_subject = ? AND m.role IN ('owner','admin','editor')
          AND m.revoked_at IS NULL AND r.deleted_at IS NULL) AND ${head}
      ON CONFLICT DO NOTHING`).bind(rabbitryId, id, revision, system, sourceTypedId, fingerprint,
      operationId, auth.subject, new Date().toISOString(), payload, rabbitryId, auth.subject, ...bindings).run();
    if (result.meta?.changes !== 1) {
      const currentAccess = await authorize(env, rabbitryId, auth.subject);
      if (currentAccess.error) return currentAccess.error;
      const winner = await receipt();
      return winner ? await replay(winner) : conflict();
    }
    const committed = await receipt();
    return reply({ rabbitryId, operationId, replayed: false, litter: await stored(committed) }, 201);
  } catch { return unavailable(); }
}
