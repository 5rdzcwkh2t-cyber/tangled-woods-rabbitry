import { authenticate, authorize, boundedRequestText, preparedVersion } from "./_shared/versioned-rabbit-write.js";
import { parseHistoricalRequest, validateHistoricalDocument, hexDigest, operationUuid } from "./_shared/historical-litter-contract.js";
import { validateApprovedPlan } from "./_shared/controlled-import-contract.js";
import { canonicalImportJson, importSha } from "../../controlled-import-plan.js";
import { encodeRabbitId } from "../../rabbit-typed-id.js";

const reply = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
const invalid = () => reply({ error: "Invalid controlled import request or approved plan" }, 400);
const missing = () => reply({ error: "Import approval not found" }, 404);
const unavailable = () => reply({ error: "Controlled import unavailable. Check saved progress before retrying." }, 503);
const tenant = value => typeof value === "string" && !!value.trim() && value.length <= 256;
const uuid = value => typeof value === "string" && operationUuid.test(value);
const BATCH_SIZE = 5;
const membership = `EXISTS (SELECT 1 FROM rabbitry_memberships m JOIN rabbitries r ON r.id = m.rabbitry_id
  WHERE m.rabbitry_id = ? AND m.access_subject = ? AND m.role IN ('owner','admin','editor')
    AND m.revoked_at IS NULL AND r.deleted_at IS NULL)`;

async function ownedJob(env, rabbitryId, id, subject) {
  return env.DB.prepare(`SELECT rabbitry_id,job_id,approved_at,plan_sha256,plan FROM controlled_import_jobs
    WHERE rabbitry_id=? AND job_id=? AND approved_by=?`).bind(rabbitryId, id, subject).first();
}
async function results(env, job) {
  const { results } = await env.DB.prepare(`SELECT ordinal,outcome,target_id,recorded_at FROM controlled_import_results
    WHERE rabbitry_id=? AND job_id=? ORDER BY ordinal`).bind(job.rabbitry_id, job.job_id).all();
  return results;
}
async function verifiedPlan(job) {
  const plan = JSON.parse(job.plan);
  if (await importSha(plan) !== job.plan_sha256) throw new Error("Stored import plan checksum mismatch");
  return plan;
}
function state(job, plan, rows) {
  return { rabbitryId: job.rabbitry_id, jobId: job.job_id, approvedAt: job.approved_at, planSha256: job.plan_sha256,
    sourceFingerprint: plan.sourceFingerprint, total: plan.items.length, nextOrdinal: rows.length,
    completed: rows.length === plan.items.length,
    results: rows.map(row => {
      const item = plan.items[row.ordinal];
      return { key: item.key, kind: item.kind, source: item.source, outcome: row.outcome, targetId: row.target_id,
        recordedAt: row.recorded_at,
        reason: row.outcome === "conflict" ? "An existing target or source identity prevents creation."
          : row.outcome === "blocked" ? "A required earlier item was not created." : null };
    }) };
}
function responseState(env, job, plan, status = 200) {
  return results(env, job).then(rows => reply(state(job, plan, rows), status));
}

// The same transaction inserts a new entity and its immutable per-item receipt.
// Every statement rechecks the owner, write membership and next receipt ordinal.
async function executeItem(env, job, subject, plan, ordinal, prior) {
  const item = plan.items[ordinal], { rabbitry_id: rabbitryId, job_id: jobId } = job;
  const typed = encodeRabbitId(item.source.id);
  const timestamp = new Date().toISOString(), attemptId = crypto.randomUUID();
  const depsReady = item.dependsOn.every(key => prior[plan.items.findIndex(candidate => candidate.key === key)]?.outcome === "created");
  const gate = `${membership} AND EXISTS (SELECT 1 FROM controlled_import_jobs j
    WHERE j.rabbitry_id=? AND j.job_id=? AND j.approved_by=?)
    AND ? = (SELECT count(*) FROM controlled_import_results WHERE rabbitry_id=? AND job_id=?)`;
  const gateArgs = [rabbitryId, subject, rabbitryId, jobId, subject, ordinal, rabbitryId, jobId];
  const evidence = { jobId, attemptId, planSha256: job.plan_sha256, source: item.source };
  let insert, proof, proofArgs, targetId;
  if (item.kind === "rabbit") {
    const id = `import-rabbit-${await importSha(["rabbit", item.source.system, typed])}`;
    const version = preparedVersion({ ...item.record, _id: id, importProvenance: evidence,
      importHistoricalFields: item.historicalFields }, 0, timestamp, timestamp);
    const { envelope, projections } = version;
    targetId = version.typedId;
    // Preserve unrelated identities, even tombstones. Obvious profile matches
    // are conflicts as well, including an existing source ID or same name/sex.
    insert = env.DB.prepare(`INSERT INTO rabbit_record_versions
      (rabbitry_id,typed_id,revision,schema_version,created_at,updated_at,name_normalized,sex_normalized,birth_date_normalized,envelope)
      SELECT ?,?,0,?,?,?,?,?,?,? WHERE ? = 1 AND ${gate} AND NOT EXISTS (
        SELECT 1 FROM rabbit_record_versions v WHERE v.rabbitry_id=? AND
          (v.typed_id IN (?,?) OR (lower(v.name_normalized)=lower(?) AND v.sex_normalized=? AND v.deleted_at IS NULL
            AND v.revision=(SELECT max(head.revision) FROM rabbit_record_versions head
              WHERE head.rabbitry_id=v.rabbitry_id AND head.typed_id=v.typed_id)))
      )`).bind(rabbitryId, targetId, envelope.schemaVersion, timestamp, timestamp, projections.name, projections.sex,
      projections.birthDate, JSON.stringify(envelope), Number(depsReady), ...gateArgs, rabbitryId, targetId, typed,
      projections.name, projections.sex);
    proof = `EXISTS (SELECT 1 FROM rabbit_record_versions WHERE rabbitry_id=? AND typed_id=? AND revision=0
      AND json_extract(envelope,'$.record.importProvenance.attemptId')=?)`;
    proofArgs = [rabbitryId, targetId, attemptId];
  } else {
    targetId = await importSha(["historical-litter", item.source.system, typed]);
    const { document } = validateHistoricalDocument({ source: item.source, record: {
      ...item.record, historicalFields: { ...item.record.historicalFields, importProvenance: evidence }
    } });
    insert = env.DB.prepare(`INSERT INTO historical_litter_versions
      (rabbitry_id,historical_id,revision,source_system,source_typed_id,source_fingerprint,operation_id,operation_subject,updated_at,document)
      SELECT ?,?,0,?,?,?,?,?,?,? WHERE ? = 1 AND ${gate} AND NOT EXISTS (
        SELECT 1 FROM historical_litter_versions v WHERE v.rabbitry_id=? AND
          (v.historical_id=? OR (lower(trim(json_extract(v.document,'$.record.name')))=lower(trim(?))
            AND CASE WHEN json_extract(v.document,'$.record.dates.born.iso') IS NOT NULL AND ? IS NOT NULL
                THEN json_extract(v.document,'$.record.dates.born.iso')=?
                ELSE COALESCE(json_extract(v.document,'$.record.dates.born.original'),'')=? END))
      ) AND NOT EXISTS (
        SELECT 1 FROM litter_record_versions v WHERE v.rabbitry_id=? AND
          (v.typed_id=? OR (lower(trim(json_extract(v.envelope,'$.record.Name')))=lower(trim(?)) AND v.birth_date=?))
      ) ON CONFLICT DO NOTHING`).bind(rabbitryId, targetId, item.source.system, typed, item.source.fingerprint,
      attemptId, subject, timestamp, canonicalImportJson(document), Number(depsReady), ...gateArgs, rabbitryId, targetId,
      document.record.name ?? "", document.record.dates?.born?.iso ?? null, document.record.dates?.born?.iso ?? null,
      document.record.dates?.born?.original ?? "",
      rabbitryId, typed, document.record.name ?? "", document.record.dates?.born?.iso ?? document.record.dates?.born?.original ?? "");
    proof = `EXISTS (SELECT 1 FROM historical_litter_versions WHERE rabbitry_id=? AND historical_id=? AND revision=0 AND operation_id=?)`;
    proofArgs = [rabbitryId, targetId, attemptId];
  }
  const result = env.DB.prepare(`INSERT INTO controlled_import_results (rabbitry_id,job_id,ordinal,outcome,target_id,recorded_at)
    SELECT ?,?,?,CASE WHEN ? = 0 THEN 'blocked' WHEN ${proof} THEN 'created' ELSE 'conflict' END,?,?
    WHERE ${gate}`).bind(rabbitryId, jobId, ordinal, Number(depsReady), ...proofArgs, targetId, timestamp, ...gateArgs);
  await env.DB.batch([insert, result]);
}

export async function onRequestGet({ request, env }) {
  const auth = await authenticate(request, env);
  if (auth.error) return auth.error;
  const query = new URL(request.url).searchParams;
  const rabbitryId = query.get("rabbitryId"), jobId = query.get("jobId");
  if (!tenant(rabbitryId) || !uuid(jobId) || [...query.keys()].length !== 2) return invalid();
  try {
    const access = await authorize(env, rabbitryId, auth.subject);
    if (access.error) return access.error;
    const job = await ownedJob(env, rabbitryId, jobId, auth.subject);
    return job ? await responseState(env, job, await verifiedPlan(job)) : missing();
  } catch { return unavailable(); }
}

export async function onRequestPost({ request, env }) {
  const auth = await authenticate(request, env);
  if (auth.error) return auth.error;
  if (request.headers.get("Origin") !== new URL(request.url).origin) return reply({ error: "Invalid request origin" }, 403);
  if (new URL(request.url).search || request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return invalid();
  let input, approved;
  try {
    const raw = await boundedRequestText(request);
    if (raw.tooLarge) return reply({ error: "Controlled import request exceeds size limit" }, 413);
    input = parseHistoricalRequest(raw.text);
    if (!input || !tenant(input.rabbitryId)) return invalid();
    const keys = Object.keys(input);
    if (input.action === "approve") {
      if (keys.some(key => !["action", "rabbitryId", "approval", "plan", "planSha256"].includes(key))) return invalid();
      approved = await validateApprovedPlan(input.plan, input.approval, input.planSha256);
    } else if (input.action !== "run" || !uuid(input.jobId) || !Number.isSafeInteger(input.nextOrdinal) ||
        input.nextOrdinal < 0 || Object.is(input.nextOrdinal, -0) ||
        keys.some(key => !["action", "rabbitryId", "jobId", "nextOrdinal"].includes(key))) return invalid();
  } catch { return invalid(); }
  const { rabbitryId } = input;
  try {
    const access = await authorize(env, rabbitryId, auth.subject);
    if (access.error) return access.error;
    if (approved) {
      const payload = canonicalImportJson(approved);
      const written = await env.DB.prepare(`INSERT INTO controlled_import_jobs
        (rabbitry_id,job_id,approved_by,plan_sha256,approved_at,plan) SELECT ?,?,?,?,?,?
        WHERE ${membership} ON CONFLICT DO NOTHING`).bind(rabbitryId, crypto.randomUUID(), auth.subject,
        input.planSha256, new Date().toISOString(), payload, rabbitryId, auth.subject).run();
      const currentAccess = await authorize(env, rabbitryId, auth.subject);
      if (currentAccess.error) return currentAccess.error;
      const job = await env.DB.prepare(`SELECT rabbitry_id,job_id,approved_at,plan_sha256,plan FROM controlled_import_jobs
        WHERE rabbitry_id=? AND approved_by=? AND plan_sha256=?`).bind(rabbitryId, auth.subject, input.planSha256).first();
      if (!job || job.plan !== payload) return unavailable();
      return await responseState(env, job, approved, written.meta?.changes === 1 ? 201 : 200);
    }
    const job = await ownedJob(env, rabbitryId, input.jobId, auth.subject);
    if (!job) return missing();
    const plan = await verifiedPlan(job);
    let prior = await results(env, job);
    if (prior.length === input.nextOrdinal) {
      const end = Math.min(prior.length + BATCH_SIZE, plan.items.length);
      for (let ordinal = prior.length; ordinal < end; ordinal++) {
        await executeItem(env, job, auth.subject, plan, ordinal, prior);
        prior = await results(env, job);
        if (prior.length <= ordinal) break;
      }
    }
    const currentAccess = await authorize(env, rabbitryId, auth.subject);
    if (currentAccess.error) return currentAccess.error;
    return reply(state(job, plan, prior));
  } catch { return unavailable(); }
}
