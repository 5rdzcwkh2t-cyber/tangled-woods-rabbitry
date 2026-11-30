import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { APPROVAL, importSha, makeExecutionDraft } from "../controlled-import-plan.js";
import { onRequestGet, onRequestPost } from "../functions/api/test-controlled-import.js";
import { onRequestGet as listHistorical, onRequestPost as writeHistorical } from "../functions/api/test-historical-litters.js";
import { onRequestPost as createRabbit } from "../functions/api/test-create-versioned-rabbit.js";
import { onRequestPost as deleteRabbit } from "../functions/api/test-delete-versioned-rabbit.js";
import { onRequestPost as updateRabbit } from "../functions/api/test-update-versioned-rabbit.js";
import { onRequestPost as createBreeding } from "../functions/api/test-create-versioned-breeding.js";
import { onRequestPost as createLitter } from "../functions/api/test-create-versioned-litter.js";
import { onRequestPost as deleteLitter } from "../functions/api/test-delete-versioned-litter.js";
import { onRequestPost as createKit } from "../functions/api/test-create-versioned-kit.js";
import { encodeRabbitId } from "../rabbit-typed-id.js";
import { getTestAuth } from "./support/access-test-auth.js";
import { createTestDatabase } from "./support/d1-test-database.js";

const origin = "https://local.test";
const endpoint = origin + "/api/test-controlled-import";
const fingerprint = "a".repeat(64);
const date = "2026-11-30T00:00:00.000Z";
const source = id => ({ system: "application-json", id, fingerprint });
const rabbit = id => ({ key: id, kind: "rabbit", source: source(id), dependsOn: [],
  record: { Name: "Synthetic " + id, Sex: "Doe", Status: "Sold", Archived: true },
  historicalFields: { originalDate: "03/04/2019", details: [false, null, 0] } });
const historical = (id, dependsOn = []) => ({ key: id, kind: "historical-litter", source: source(id), dependsOn,
  record: { name: "Synthetic " + id, dates: { born: { original: "03/04/2019" } },
    totals: { "Total Kits": 0 }, parents: { dam: { name: "Original Dam" } },
    historicalFields: { notes: { value: " keep " } } } });
const plan = (...items) => ({ version: 1, sourceFingerprint: fingerprint, items });

async function fixture(t, options) {
  const f = await createTestDatabase(options);
  t.after(f.close);
  for (const [id, role] of [["woods", "editor"], ["other", "editor"], ["readonly", "viewer"]]) {
    f.database.prepare(`INSERT INTO rabbitries (id,name,created_by_access_subject,created_at,updated_at)
      VALUES (?,?,'setup',?,?)`).run(id, id, date, date);
    f.database.prepare(`INSERT INTO rabbitry_memberships (rabbitry_id,access_subject,role,created_at,updated_at)
      VALUES (?,'integration-test-user',?,?,?)`).run(id, role, date, date);
  }
  function request(path, init, token) {
    const headers = new Headers(init.headers);
    if (token) headers.set("Cf-Access-Jwt-Assertion", token);
    return new Request(endpoint + path, { ...init, headers });
  }
  const post = (body, { site = origin, token = f.accessToken } = {}) => onRequestPost({ env: f.env,
    request: request("", { method: "POST", headers: { Origin: site, "Content-Type": "application/json" },
      body: JSON.stringify(body) }, token) });
  return { ...f, post,
    existing: (handler, path, body) => handler({ env: f.env, request: new Request(origin + "/api/" + path, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": f.accessToken },
      body: JSON.stringify({ rabbitryId: "woods", ...body })
    }) }),
    approve: async (value, overrides = {}, settings) => post({ action: "approve", rabbitryId: "woods",
      approval: APPROVAL, plan: value, planSha256: await importSha(value), ...overrides }, settings),
    run: (jobId, nextOrdinal) => post({ action: "run", rabbitryId: "woods", jobId, nextOrdinal }),
    get: (jobId, rabbitryId = "woods", token = f.accessToken) => onRequestGet({ env: f.env,
      request: request("?" + new URLSearchParams({ rabbitryId, jobId }), {}, token) }),
    count: table => f.database.prepare("SELECT count(*) AS n FROM " + table).get().n };
}

async function json(response, status) {
  const data = await response.json();
  assert.equal(response.status, status, JSON.stringify(data));
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  return data;
}

test("controlled import requires valid explicit approval and development write access", async t => {
  const f = await fixture(t);
  const value = plan(rabbit("rabbit-1"));
  await json(await f.approve(value, { approval: "" }), 400);
  await json(await f.approve(value, { planSha256: "b".repeat(64) }), 400);
  await json(await f.approve(value, { rabbitryId: "readonly" }), 403);
  await json(await f.approve(value, {}, { site: "https://other.test" }), 403);
  await json(await f.approve(value, {}, { token: null }), 401);
  await json(await f.approve(value, { rabbitryId: "missing" }), 404);
  f.env.TEST_DATABASE = "synthetic-non-development";
  await json(await f.approve(value), 403);
  f.env.TEST_DATABASE = "tangled-woods-dev-v2";
  assert.equal(f.count("controlled_import_jobs"), 0);
  assert.equal(f.count("rabbit_record_versions"), 0);
  const job = await json(await f.approve(value), 201);
  assert.deepEqual(await json(await f.approve(value), 200), job);
  await json(await f.get(job.jobId, "other"), 404);
  f.database.prepare(`INSERT INTO rabbitry_memberships (rabbitry_id,access_subject,role,created_at,updated_at)
    VALUES ('woods','second-editor','editor',?,?)`).run(date, date);
  const second = await (await getTestAuth()).token({ sub: "second-editor" });
  await json(await f.get(job.jobId, "woods", second), 404);
  await json(await f.post({ action: "run", rabbitryId: "woods", jobId: job.jobId, nextOrdinal: 0 }, { token: second }), 404);
  assert.equal(f.count("rabbit_record_versions"), 0);
  assert.equal(f.count("controlled_import_results"), 0);
});

test("controlled import batches resume, preserve originals, and create no breeding or kit relationships", async t => {
  const f = await fixture(t);
  const entries = Array.from({ length: 5 }, (_, i) => rabbit("rabbit-" + i));
  const value = plan(...entries, historical("litter-1", ["rabbit-0"]));
  const { jobId } = await json(await f.approve(value), 201);
  const first = await json(await f.run(jobId, 0), 200);
  assert.equal(first.nextOrdinal, 5);
  assert.equal(first.completed, false);
  assert.deepEqual(await json(await f.run(jobId, 0), 200), first);
  assert.deepEqual(await json(await f.get(jobId), 200), first);
  const final = await json(await f.run(jobId, 5), 200);
  assert.equal(final.completed, true);
  assert.deepEqual(final.results.map(row => row.outcome), Array(6).fill("created"));
  assert.equal(f.count("rabbit_record_versions"), 5);
  assert.equal(f.count("historical_litter_versions"), 1);
  for (const table of ["breeding_record_versions", "breeding_litter_links", "litter_record_versions"]) {
    assert.equal(f.count(table), 0);
  }
  const saved = JSON.parse(f.database.prepare("SELECT document FROM historical_litter_versions").get().document);
  assert.deepEqual(saved.record.dates, { born: { original: "03/04/2019" } });
  assert.deepEqual(saved.record.totals, { "Total Kits": 0 });
  assert.deepEqual(saved.record.parents, { dam: { name: "Original Dam" } });
  assert.deepEqual(saved.record.historicalFields.notes, { value: " keep " });
  assert.deepEqual(saved.source, value.items.at(-1).source);
  const listing = await json(await listHistorical({ env: f.env, request: new Request(
    origin + "/api/test-historical-litters?rabbitryId=woods", { headers: { "Cf-Access-Jwt-Assertion": f.accessToken } }
  ) }), 200);
  assert.equal(listing.litters[0].historicalId, final.results.at(-1).targetId);
  const savedRabbit = JSON.parse(f.database.prepare("SELECT envelope FROM rabbit_record_versions LIMIT 1").get().envelope).record;
  assert.equal(savedRabbit.Archived, true);
  assert.deepEqual(savedRabbit.importHistoricalFields, entries[0].historicalFields);
  assert.equal(savedRabbit.importProvenance.jobId, jobId);
});

test("controlled import rejects unsafe plans and blocks a dependent after a duplicate conflict", async t => {
  const f = await fixture(t);
  for (const value of [
    plan(historical("litter", ["later"]), rabbit("later")),
    plan(rabbit("same"), rabbit("same")),
    plan({ ...rabbit("expense"), historicalFields: { nested: [{ Expense: 3 }] } }),
    plan({ ...rabbit("price"), historicalFields: { nested: [{ USDPrice: 3 }] } }),
    plan({ ...rabbit("slash"), record: { Name: "Synthetic slash", Sex: "Doe", DoB: "03/04/2019" } }),
    plan({ ...rabbit("link"), record: { Name: "Synthetic link", Sex: "Doe", damTypedId: "string:old" } })
  ]) await json(await f.approve(value), 400);
  const initial = await json(await f.approve(plan(rabbit("rabbit-1"))), 201);
  await json(await f.run(initial.jobId, 0), 200);
  const changed = "b".repeat(64);
  const secondPlan = plan(rabbit("rabbit-1"), historical("dependent", ["rabbit-1"]));
  secondPlan.sourceFingerprint = changed;
  secondPlan.items.forEach(item => { item.source.fingerprint = changed; });
  const next = await json(await f.approve(secondPlan), 201);
  const result = await json(await f.run(next.jobId, 0), 200);
  assert.deepEqual(result.results.map(row => row.outcome), ["conflict", "blocked"]);
  assert.equal(f.count("rabbit_record_versions"), 1);
  assert.equal(f.count("historical_litter_versions"), 0);
});

test("controlled import atomically rolls back a failed receipt and overlapping retries create once", async t => {
  const f = await fixture(t);
  const { jobId } = await json(await f.approve(plan(rabbit("atomic"))), 201);
  f.database.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON controlled_import_results
    BEGIN SELECT RAISE(ABORT, 'synthetic receipt failure'); END`);
  await json(await f.run(jobId, 0), 503);
  assert.equal(f.count("rabbit_record_versions"), 0);
  assert.equal((await json(await f.get(jobId), 200)).nextOrdinal, 0);
  f.database.exec("DROP TRIGGER fail_receipt");
  const jobs = await Promise.all([f.run(jobId, 0), f.run(jobId, 0)]);
  for (const result of jobs) assert.equal((await json(result, 200)).nextOrdinal, 1);
  assert.equal(f.count("rabbit_record_versions"), 1);
  assert.equal(f.count("controlled_import_results"), 1);
  assert.throws(() => f.database.exec("DELETE FROM controlled_import_results"), /import_receipt_immutable/);
  assert.throws(() => f.database.exec("DELETE FROM controlled_import_jobs"), /import_approval_immutable/);
  assert.deepEqual(f.database.prepare("PRAGMA foreign_key_check").all(), []);
});

test("controlled import fails closed before migration 011", async t => {
  const f = await fixture(t, { through: 10 });
  await json(await f.approve(plan(rabbit("unavailable"))), 503);
  assert.equal(f.count("rabbit_record_versions"), 0);
});

test("fresh migration 011 rejects mutation and SQL replacement of an approval or receipt", async t => {
  const f = await fixture(t);
  const { jobId } = await json(await f.approve(plan(rabbit("immutable"))), 201);
  await json(await f.run(jobId, 0), 200);
  const tables = ["controlled_import_jobs", "controlled_import_results"];
  const snapshot = () => tables.map(table => f.database.prepare("SELECT * FROM " + table).all());
  const before = snapshot();
  f.database.exec(`INSERT OR REPLACE INTO controlled_import_jobs
    SELECT rabbitry_id,job_id,approved_by,plan_sha256,approved_at,'{}' FROM controlled_import_jobs`);
  assert.throws(() => f.database.exec(`INSERT OR REPLACE INTO controlled_import_results
    SELECT rabbitry_id,job_id,ordinal,'conflict',target_id,recorded_at FROM controlled_import_results`),
  /import_receipt_out_of_order/);
  assert.throws(() => f.database.exec("UPDATE controlled_import_jobs SET plan='{}'"), /import_approval_immutable/);
  assert.throws(() => f.database.exec("UPDATE controlled_import_results SET outcome='conflict'"), /import_receipt_immutable/);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(f.database.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(f.database.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});

test("stored checksum mismatch and revoked membership fail closed before execution", async t => {
  const f = await fixture(t);
  const { jobId } = await json(await f.approve(plan(rabbit("guard"))), 201);
  f.database.exec("UPDATE rabbitry_memberships SET revoked_at='revoked' WHERE rabbitry_id='woods'");
  await json(await f.get(jobId), 404);
  await json(await f.run(jobId, 0), 404);
  f.database.exec(`UPDATE rabbitry_memberships SET revoked_at=NULL WHERE rabbitry_id='woods';
    DROP TRIGGER trg_import_job_no_update;
    UPDATE controlled_import_jobs SET plan=json_set(plan,'$.items[0].record.Name','Modified');`);
  await json(await f.get(jobId), 503);
  await json(await f.run(jobId, 0), 503);
  assert.equal(f.count("rabbit_record_versions"), 0);
  assert.equal(f.count("controlled_import_results"), 0);
});

test("historical duplicate detection handles an unresolved and reviewed copy with the same original date", async t => {
  const f = await fixture(t);
  const first = historical("first");
  const second = historical("second");
  second.record.name = first.record.name;
  second.record.dates.born.iso = "2019-04-03";
  const a = await json(await f.approve(plan(first)), 201);
  const b = await json(await f.approve(plan(second)), 201);
  const runs = await Promise.all([f.run(a.jobId, 0), f.run(b.jobId, 0)]);
  const states = await Promise.all(runs.map(response => json(response, 200)));
  assert.deepEqual(states.map(state => state.results[0].outcome).sort(), ["conflict", "created"]);
  assert.equal(f.count("historical_litter_versions"), 1);
});

test("a mid-batch failure leaves the committed prefix resumable without duplicating records", async t => {
  const f = await fixture(t);
  const { jobId } = await json(await f.approve(plan(rabbit("prefix"), rabbit("resume"), historical("following", ["resume"]))), 201);
  f.database.exec(`CREATE TRIGGER fail_second_receipt BEFORE INSERT ON controlled_import_results
    WHEN NEW.ordinal = 1 BEGIN SELECT RAISE(ABORT, 'synthetic interrupted batch'); END`);
  await json(await f.run(jobId, 0), 503);
  const saved = await json(await f.get(jobId), 200);
  assert.equal(saved.nextOrdinal, 1);
  assert.equal(f.count("rabbit_record_versions"), 1);
  f.database.exec("DROP TRIGGER fail_second_receipt");
  assert.deepEqual(await json(await f.run(jobId, 0), 200), saved);
  const final = await json(await f.run(jobId, 1), 200);
  assert.deepEqual(final.results.map(row => row.outcome), ["created", "created", "created"]);
  assert.equal(f.count("rabbit_record_versions"), 2);
});

test("migration 011 upgrades populated 001–010 databases without changing rows or weakening operational guards", async t => {
  const f = await fixture(t, { through: 10 });
  const db = f.database;
  db.exec(`INSERT INTO cloud_backups (device_id,backup_data) VALUES ('synthetic','{}');
    INSERT INTO rabbits VALUES ('legacy-rabbit','Legacy rabbit','Doe','{}');
    INSERT INTO litters VALUES ('legacy-litter','{}');
    INSERT INTO breedings VALUES ('legacy-breeding','{}');`);
  for (const [_id, Sex] of [["dam", "Doe"], ["sire", "Buck"], ["tombstone", "Doe"]]) {
    await json(await f.existing(createRabbit, "test-create-versioned-rabbit", { record: { _id, Name: _id, Sex } }), 201);
  }
  const tombstone = encodeRabbitId("tombstone");
  await json(await f.existing(deleteRabbit, "test-delete-versioned-rabbit", { typedId: tombstone, baseRevision: 0 }), 200);
  const breedingTypedId = encodeRabbitId("breeding");
  await json(await f.existing(createBreeding, "test-create-versioned-breeding", { record: {
    _id: "breeding", doeTypedId: encodeRabbitId("dam"), buckTypedId: encodeRabbitId("sire"),
    date: "2026-10-01", expectedKindlingDate: "2026-11-01", kindledDate: "2026-11-01", status: "Kindled"
  } }), 201);
  const { litter } = await json(await f.existing(createLitter, "test-create-versioned-litter", { breedingTypedId,
    record: { _id: "linked", Name: "Linked litter", Born: "2026-11-01", "Total Kits": 2 } }), 201);
  await json(await f.existing(createKit, "test-create-versioned-kit", { litterTypedId: litter.typedId,
    record: { _id: "kit", Name: "Synthetic kit" } }), 201);
  db.prepare(`INSERT INTO rabbit_photo_uploads (rabbitry_id,rabbit_typed_id,photo_id,subject,base_revision,sha256,expires_at)
    VALUES ('woods',?,'synthetic-photo','integration-test-user',0,?,?)`).run(encodeRabbitId("dam"), fingerprint, date);
  const history = historical("preexisting");
  await json(await f.existing(writeHistorical, "test-historical-litters", { operationId: randomUUID(),
    source: history.source, record: history.record }), 201);

  const oldSchema = db.prepare("SELECT name,type,tbl_name,sql FROM sqlite_schema ORDER BY name").all();
  const tables = oldSchema.filter(row => row.type === "table").map(row => row.name);
  const snapshots = () => tables.map(table => db.prepare('SELECT * FROM "' + table + '" ORDER BY rowid').all());
  const before = snapshots();
  const upgrade = await readFile(new URL("../migrations/011_controlled_import_jobs.sql", import.meta.url), "utf8");
  db.exec(upgrade);
  assert.deepEqual(snapshots(), before);
  assert.deepEqual(db.prepare("SELECT name,type,tbl_name,sql FROM sqlite_schema ORDER BY name").all()
    .filter(row => oldSchema.some(old => old.name === row.name)), oldSchema);
  assert.equal(f.count("controlled_import_jobs"), 0);
  assert.equal(f.count("controlled_import_results"), 0);
  const blocked = plan(rabbit("tombstone"), historical("linked"), history);
  const { jobId } = await json(await f.approve(blocked), 201);
  assert.deepEqual((await json(await f.run(jobId, 0), 200)).results.map(row => row.outcome), Array(3).fill("conflict"));
  await json(await f.existing(deleteLitter, "test-delete-versioned-litter", { typedId: litter.typedId, baseRevision: 0 }), 409);
  assert.deepEqual(snapshots(), before);
  const approved = await json(await f.approve(plan(rabbit("new-rabbit"), historical("new-history"))), 201);
  assert.deepEqual((await json(await f.run(approved.jobId, 0), 200)).results.map(row => row.outcome), ["created", "created"]);
  assert.deepEqual(snapshots().map((rows, index) => rows.slice(0, before[index].length)), before);
  assert.equal(f.count("breeding_litter_links"), 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});

test("execution draft orders source parents before historical snapshots and preserves unresolved dates", () => {
  const base = { mappings: [], unmapped: { Notes: " original " }, candidates: [], issues: [],
    dependencies: [], relationships: [], classification: "create" };
  const report = { compared: true, destination: { rabbitryId: "woods" }, issues: [],
    source: { format: "json", sha256: fingerprint }, records: [
      { ...base, sourceId: "litter", type: "litter", label: "Synthetic litter", dependencies: ["rabbit"],
        issues: [{ level: "blocked", reason: "Ambiguous slash date" }], classification: "blocked",
        relationships: [{ role: "dam", target: "rabbit" }], proposed: { "Total Kits": 0 },
        dateFields: [{ field: "Born", original: "03/04/2019" }],
        historicalLitter: { born: null, parentSnapshots: { dam: "Original Dam" },
          sourceBreedingReferences: [], verifiedParents: { dam: "original-source-id" } } },
      { ...base, sourceId: "rabbit", type: "rabbit", proposed: { _id: 7, Name: "Original Dam", Sex: "Doe" } },
      { ...base, sourceId: "linked", type: "breeding" }
    ] };
  const draft = makeExecutionDraft(report);
  assert.deepEqual(draft.items.map(item => item.key), ["rabbit", "litter"]);
  assert.deepEqual(draft.items[1].dependsOn, ["rabbit"]);
  assert.deepEqual(draft.items[1].record.dates, { born: { original: "03/04/2019" } });
  assert.equal(draft.items[1].record.totals["Total Kits"], 0);
  assert.equal(draft.omitted[0].sourceId, "linked");
  assert.equal(makeExecutionDraft({ ...report, compared: false }), null);
});

test("historical rabbit creation and correction preserve immutable originals and null birth projection until reviewed", async t => {
  const f = await fixture(t);
  const item = rabbit("old-rabbit");
  item.record = { Name: "Synthetic old rabbit", Sex: "Doe", Archived: true, Status: "Retired",
    Father: "Historic Buck", Mother: "Historic Doe", Weight: "3 lbs", Acquired: "2020-07-18" };
  item.historicalFields = {
    originalStatus: "Retired", parentNames: { Father: "Historic Buck", Mother: "Historic Doe" },
    dateReview: [
      { field: "DoB", original: "04/03/2019", proposed: null },
      { field: "Acquired", original: "07/18/2020", proposed: "2020-07-18" }
    ],
    unmapped: { Genotype: "Aa", "Total Litters": 3, "Total Kits": 0, Legs: [0, null] }
  };
  const { jobId } = await json(await f.approve(plan(item)), 201);
  const result = await json(await f.run(jobId, 0), 200);
  const typedId = result.results[0].targetId;
  assert.equal(result.results[0].outcome, "created");
  const get = revision => f.database.prepare("SELECT envelope,birth_date_normalized FROM rabbit_record_versions WHERE typed_id=? AND revision=?")
    .get(typedId, revision);
  const initial = get(0);
  const first = JSON.parse(initial.envelope).record;
  assert.equal(initial.birth_date_normalized, null);
  assert.equal(first.DoB, undefined);
  assert.equal(first.FatherTypedId, undefined);
  assert.equal(first.MotherTypedId, undefined);
  assert.equal(first.litterTypedId, undefined);
  assert.equal(first.weightHistory, undefined);
  assert.equal(first.Archived, true);
  assert.deepEqual(first.importHistoricalFields, item.historicalFields);
  const correction = { ...first, DoB: "2019-04-03", importHistoricalFields: { replaced: true } };
  delete correction.importProvenance;
  const update = (record, baseRevision = 0) => f.existing(updateRabbit, "test-update-versioned-rabbit", { baseRevision, record });
  await json(await update({ ...correction, DoB: "04/03/2019" }), 400);
  await json(await update({ ...correction, DoB: "2019-02-29" }), 400);
  await json(await update(correction), 200);
  await json(await update(correction), 409);
  assert.deepEqual(get(0), initial);
  const second = get(1);
  const corrected = JSON.parse(second.envelope).record;
  assert.equal(second.birth_date_normalized, "2019-04-03");
  assert.equal(corrected.DoB, "2019-04-03");
  assert.deepEqual(corrected.importHistoricalFields, first.importHistoricalFields);
  assert.deepEqual(corrected.importProvenance, first.importProvenance);
  assert.equal(corrected.Archived, true);
});

test("historical approval rejects active unrecognized status, conflicting date evidence and live links", async t => {
  const f = await fixture(t);
  const base = rabbit("strict-rabbit");
  for (const item of [
    { ...base, record: { ...base.record, Status: "Transferred", Archived: false } },
    { ...base, record: { ...base.record, DoB: "2019-04-03" },
      historicalFields: { dateReview: [{ field: "DoB", original: "04/03/2019", proposed: null }] } },
    { ...base, historicalFields: { dateReview: [{ field: "DoB", original: "04/03/2019", proposed: "2019-04-03" }] } },
    { ...base, record: { ...base.record, FatherTypedId: encodeRabbitId("blocked-link") } },
    { ...base, record: { ...base.record, litterTypedId: encodeRabbitId("blocked-litter") } },
    { ...base, historicalFields: { unmapped: { source: { SalePrice: 4 } } } }
  ]) await json(await f.approve(plan(item)), 400);
  await json(await f.existing(createRabbit, "test-create-versioned-rabbit", {
    record: { _id: "forged", Name: "Synthetic forged import evidence", Sex: "Buck", importProvenance: { jobId: "forged" } }
  }), 400);
  assert.equal(f.count("controlled_import_jobs"), 0);
  assert.equal(f.count("rabbit_record_versions"), 0);
});
