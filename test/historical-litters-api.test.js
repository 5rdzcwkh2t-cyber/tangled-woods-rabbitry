import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { onRequestGet, onRequestPost } from "../functions/api/test-historical-litters.js";
import { onRequestPost as createKit } from "../functions/api/test-create-versioned-kit.js";
import { onRequestPost as deleteLitter } from "../functions/api/test-delete-versioned-litter.js";
import { onRequestGet as listLinkedLitters } from "../functions/api/test-versioned-litters.js";
import { encodeRabbitId } from "../rabbit-typed-id.js";
import { createTestDatabase } from "./support/d1-test-database.js";
import { getTestAuth } from "./support/access-test-auth.js";

const origin = "https://local.test";
const endpoint = `${origin}/api/test-historical-litters`;
const time = "2026-11-29T00:00:00.000Z";
const fingerprint = "a".repeat(64);
const sample = () => ({
  rabbitryId: "woods", operationId: randomUUID(),
  source: { system: "application-json", id: "source-litter-1", fingerprint },
  record: {
    name: "Historical litter",
    dates: { born: { original: " 04/03/2019 ", iso: "2019-03-04" }, bred: { original: "Unknown" } },
    totals: { "Total Kits": "6", "Sold Kits": 0 },
    parents: { dam: { name: "Original Dam", sourceId: 7 }, sire: { name: "Original Sire", sourceId: "7" } },
    historicalFields: { "Original category": "  text  ", nested: [false, null, 0, "", { extra: "keep" }] }
  }
});
function addTenant(db, tenant, role = "editor", subject = "integration-test-user") {
  db.prepare(`INSERT INTO rabbitries (id,name,created_by_access_subject,created_at,updated_at)
    VALUES (?,?,'bootstrap',?,?)`).run(tenant, tenant, time, time);
  db.prepare(`INSERT INTO rabbitry_memberships (rabbitry_id,access_subject,role,created_at,updated_at)
    VALUES (?,?,?,?,?)`).run(tenant, subject, role, time, time);
}
async function fixture(t, options) {
  const f = await createTestDatabase(options);
  t.after(f.close);
  addTenant(f.database, "woods");
  function request(url, init, token) {
    const headers = new Headers(init.headers);
    if (token) headers.set("Cf-Access-Jwt-Assertion", token);
    return new Request(url, { ...init, headers });
  }
  return { ...f,
    post: (body, { token = f.accessToken, site = origin, url = endpoint, handler = onRequestPost, headers = {}, raw } = {}) =>
      handler({ env: f.env, request: request(url, { method: "POST", body: raw ?? JSON.stringify(body),
        headers: { Origin: site, "Content-Type": "application/json", ...headers } }, token) }),
    get: (params = { rabbitryId: "woods" }, token = f.accessToken, handler = onRequestGet) =>
      handler({ env: f.env, request: request(`${endpoint}?${new URLSearchParams(params)}`, {}, token) }),
    count: () => f.database.prepare("SELECT COUNT(*) AS n FROM historical_litter_versions").get().n
  };
}
async function expectJson(response, status) {
  const data = await response.json();
  assert.equal(response.status, status, JSON.stringify(data));
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  return data;
}

test("historical creation preserves original documents without fabricating breeding or kit links", async t => {
  const f = await fixture(t);
  const body = sample();
  const { litter, replayed, operationId } = await expectJson(await f.post(body), 201);
  assert.equal(replayed, false);
  assert.equal(operationId, body.operationId);
  assert.equal(litter.entityType, "historical-litter");
  assert.equal(litter.revision, 0);
  assert.match(litter.historicalId, /^[0-9a-f]{64}$/);
  assert.deepEqual(litter.source, body.source);
  assert.deepEqual(litter.record, body.record);
  assert.equal(litter.operation_subject, undefined);
  const { litters } = await expectJson(await f.get(), 200);
  assert.deepEqual(litters, [litter]);
  assert.deepEqual((await expectJson(await f.get({ rabbitryId: "woods" }, f.accessToken, listLinkedLitters), 200)).litters, []);
  for (const table of ["breeding_record_versions", "breeding_litter_links", "litter_record_versions", "rabbit_record_versions"]) {
    assert.equal(f.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
  }
  const kitResponse = await f.post({ rabbitryId: "woods", litterTypedId: encodeRabbitId(litter.historicalId),
    record: { _id: "kit", Name: "Kit" } }, { handler: createKit });
  assert.equal(kitResponse.status, 404);
  assert.equal((await f.post({ rabbitryId: "woods", typedId: encodeRabbitId(litter.historicalId), baseRevision: 0 },
    { handler: deleteLitter })).status, 409);
  assert.equal(f.count(), 1);
});

test("idempotent retries return the committed revision and reject source and operation collisions", async t => {
  const f = await fixture(t);
  const body = sample();
  const responses = await Promise.all([f.post(body), f.post(body)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 201]);
  const [first, second] = await Promise.all(responses.map(response => response.json()));
  assert.deepEqual(first.litter, second.litter);
  assert.equal([first, second].filter(result => result.replayed).length, 1);
  const reordered = { ...body, source: { id: body.source.id, fingerprint, system: body.source.system } };
  assert.equal((await expectJson(await f.post(reordered), 200)).replayed, true);
  await expectJson(await f.post({ ...body, record: { name: "Changed request" } }), 409);
  await expectJson(await f.post({ ...body, operationId: randomUUID(), source: { ...body.source, fingerprint: "b".repeat(64) } }), 409);
  await expectJson(await f.post({ ...body, source: { ...body.source, id: "different source" } }), 409);
  assert.equal(f.count(), 1);
});

test("competing edits are revision guarded and original revision and receipt survive later edits", async t => {
  const f = await fixture(t);
  const body = sample();
  const { litter } = await expectJson(await f.post(body), 201);
  const revision = (name, baseRevision = 0) => ({ ...body, baseRevision, operationId: randomUUID(),
    record: { ...body.record, name } });
  const changes = [revision("first"), revision("second")];
  const responses = await Promise.all(changes.map(change => f.post(change)));
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
  const winner = changes[responses.findIndex(response => response.status === 201)];
  await expectJson(await f.post(revision("stale")), 409);
  await expectJson(await f.post({ ...revision("fingerprint", 1), source: { ...body.source, fingerprint: "b".repeat(64) } }), 409);
  await expectJson(await f.post(revision("later", 1)), 201);
  const historicalId = litter.historicalId;
  const latest = await expectJson(await f.get({ rabbitryId: "woods", historicalId }), 200);
  assert.equal(latest.litter.revision, 2);
  const original = await expectJson(await f.get({ rabbitryId: "woods", historicalId, revision: "0" }), 200);
  assert.deepEqual(original.litter, litter);
  const replay = await expectJson(await f.post(winner), 200);
  assert.equal(replay.litter.revision, 1);
  assert.equal(replay.litter.record.name, winner.record.name);
  assert.equal(f.count(), 3);
  assert.throws(() => f.database.exec("UPDATE historical_litter_versions SET updated_at = 'future'"), /append_only/);
  assert.throws(() => f.database.exec("DELETE FROM historical_litter_versions"), /append_only/);
  assert.throws(() => f.database.exec(`INSERT INTO historical_litter_versions
    SELECT rabbitry_id,historical_id,revision+9,source_system,source_typed_id,source_fingerprint,
      '00000000-0000-4000-8000-000000000001',operation_subject,updated_at,document
    FROM historical_litter_versions WHERE revision=0`), /invalid_revision/);
  f.database.prepare(`INSERT OR REPLACE INTO historical_litter_versions
    SELECT rabbitry_id,?,0,source_system,source_typed_id,source_fingerprint,
      operation_id,operation_subject,updated_at,document FROM historical_litter_versions WHERE revision=0`).run("b".repeat(64));
  assert.equal(f.count(), 3);
  assert.deepEqual((await expectJson(await f.get({ rabbitryId: "woods", historicalId, revision: "0" }), 200)).litter, litter);
});

test("Access, origin, viewer, revoked membership and tenant isolation remain enforced", async t => {
  const f = await fixture(t);
  addTenant(f.database, "viewer", "viewer");
  addTenant(f.database, "other", "editor", "another-user");
  const { token } = await getTestAuth();
  const other = await token({ sub: "another-user" });
  const body = sample();
  assert.equal((await f.get({ rabbitryId: "woods" }, null)).status, 401);
  assert.equal((await f.post(body, { token: null })).status, 401);
  assert.equal((await f.post(body, { site: "https://outside.test" })).status, 403);
  assert.equal((await f.post({ ...body, rabbitryId: "viewer" })).status, 403);
  assert.equal((await f.get({ rabbitryId: "viewer" })).status, 200);
  assert.equal((await f.get({ rabbitryId: "other" })).status, 404);
  const { litter } = await expectJson(await f.post(body), 201);
  assert.equal((await f.get({ rabbitryId: "woods", historicalId: litter.historicalId }, other)).status, 404);
  assert.equal((await f.get({ rabbitryId: "other", historicalId: litter.historicalId }, other)).status, 404);
  await expectJson(await f.post({ ...body, rabbitryId: "other" }, { token: other }), 201);
  f.database.prepare("UPDATE rabbitry_memberships SET revoked_at = ? WHERE rabbitry_id = 'woods'").run(time);
  assert.equal((await f.get({ rabbitryId: "woods" })).status, 404);
  assert.equal((await f.post(body)).status, 404);
  assert.equal(f.count(), 2);
});

test("financial fields, injected links, invalid dates, duplicate keys and oversized requests fail closed", async t => {
  const f = await fixture(t);
  const body = sample();
  for (const record of [
    { ...body.record, breedingTypedId: 's:"fabricated"' },
    { ...body.record, dates: { born: { original: "bad", iso: "2019-02-29" } } },
    { ...body.record, totals: { "Total Kits": "6e0" } },
    { ...body.record, parents: { dam: { name: "Dam", typedId: 's:"fake"' } } },
    { ...body.record, historicalFields: { nested: [{ kitPayments: [{ amount: 10 }] }] } },
    { ...body.record, historicalFields: { nested: { amountPaid: 10 } } },
    { ...body.record, historicalFields: JSON.parse('{"__proto__":{"unsafe":true}}') }
  ]) await expectJson(await f.post({ ...body, record }), 400);
  await expectJson(await f.post(body, { raw: JSON.stringify(body).replace('"name":"Historical litter"', '"name":"One","name":"Two"') }), 400);
  await expectJson(await f.post(body, { raw: JSON.stringify(body) + " ".repeat(310 * 1024),
    headers: { "Content-Length": "5" } }), 413);
  assert.equal(f.count(), 0);
});

test("revocation between preflight and insert prevents both the historical record and receipt", async t => {
  const f = await fixture(t);
  const { DB } = f.env;
  f.env.DB = { prepare(sql) {
    if (!sql.startsWith("INSERT INTO historical_litter_versions")) return DB.prepare(sql);
    return { bind(...args) {
      const insert = DB.prepare(sql).bind(...args);
      return { async run() {
        f.database.prepare("UPDATE rabbitry_memberships SET revoked_at = ? WHERE rabbitry_id = 'woods'").run(time);
        return insert.run();
      } };
    } };
  } };
  assert.equal((await f.post(sample())).status, 404);
  assert.equal(f.count(), 0);
});

test("migration 010 is additive and historical current lists are bounded and paginated", async t => {
  const f = await fixture(t, { through: 9 });
  const body = sample();
  await expectJson(await f.post(body), 503);
  const sql = await readFile(new URL("../migrations/010_historical_litter_versions.sql", import.meta.url), "utf8");
  const existing = () => f.database.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE '%historical_litter%' ORDER BY name")
    .all().filter(row => !row.name.includes("sqlite_autoindex_historical_litter"));
  const previous = existing();
  f.database.exec(sql);
  f.database.exec(sql);
  assert.deepEqual(existing(), previous);
  for (let i = 0; i < 11; i++) {
    await expectJson(await f.post({ ...body, operationId: randomUUID(), source: { ...body.source, id: i } }), 201);
  }
  const first = await expectJson(await f.get(), 200);
  assert.equal(first.litters.length, 10);
  assert.equal(first.nextAfter, first.litters[9].historicalId);
  const second = await expectJson(await f.get({ rabbitryId: "woods", after: first.nextAfter }), 200);
  assert.equal(second.litters.length, 1);
  assert.equal(second.nextAfter, null);
  assert.ok(!first.litters.some(litter => litter.historicalId === second.litters[0].historicalId));
});
