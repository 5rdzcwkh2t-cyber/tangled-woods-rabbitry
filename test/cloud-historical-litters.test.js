import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createHistoricalClient, createHistorySession, filterAndSort, mountHistoricalLitters } from "../cloud-historical-litters.js";

const id = number => number.toString(16).padStart(64, "0");
const tenant = "dev-auth-test";
const entry = (number, name, extra = {}) => ({
  historicalId: id(number), entityType: "historical-litter", schemaVersion: 1, revision: 0, record: { name, ...extra }
});
const response = data => new Response(JSON.stringify(data));
const list = (litters, nextAfter = null, rabbitryId = tenant) => ({ rabbitryId, litters, nextAfter });
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

test("historical client only issues scoped credentialed no-store GETs for lists and details", async () => {
  const calls = [];
  const row = entry(1, "Clover");
  const client = createHistoricalClient({ rabbitryId: tenant, fetchImpl: async (url, options) => {
    calls.push([url, options]);
    return response(calls.length === 1 ? list([row], row.historicalId) :
      calls.length === 2 ? list([]) : { rabbitryId: tenant, litter: row });
  } });
  assert.equal((await client.list(null)).nextAfter, row.historicalId);
  assert.deepEqual((await client.list(row.historicalId)).litters, []);
  assert.deepEqual(await client.detail(row.historicalId), row);
  assert.deepEqual(calls.map(([url]) => url), [
    "/api/test-historical-litters?rabbitryId=dev-auth-test",
    `/api/test-historical-litters?rabbitryId=dev-auth-test&after=${id(1)}`,
    `/api/test-historical-litters?rabbitryId=dev-auth-test&historicalId=${id(1)}`
  ]);
  assert.ok(calls.every(([, options]) => options.method === "GET" && options.credentials === "same-origin" &&
    options.cache === "no-store" && options.redirect === "manual" && options.body === undefined));
});

test("historical client rejects tenant mismatches, wrong detail IDs, invalid cursors and Access redirects", async () => {
  const client = result => createHistoricalClient({ rabbitryId: tenant, fetchImpl: async () => result });
  for (const invalid of [
    list([entry(1, "Other")], null, "other"),
    list([entry(1, "One"), entry(1, "Duplicate")]),
    list([], id(1)),
    list([entry(1, "One")], id(2))
  ]) await assert.rejects(client(response(invalid)).list(null), { kind: "malformed" });
  await assert.rejects(client(response({ rabbitryId: tenant, litter: entry(2, "Wrong") })).detail(id(1)), { kind: "malformed" });
  await assert.rejects(client({ type: "opaqueredirect", status: 0 }).list(null), { kind: "auth" });
  await assert.rejects(client(new Response("error", { status: 503 })).list(null), { kind: "http" });
});

test("historical search includes recorded parents and both date forms without guessing raw dates", () => {
  const rows = [entry(3, "Zebra", { dates: { born: { original: "04/03/2019" } } }),
    entry(1, "Clover", { parents: { dam: { name: "Zara" } }, dates: { born: { original: "2019-08-03" } } }),
    entry(2, "Ash", { parents: { dam: { name: "Ada" } }, dates: { born: { original: "02/02/2020", iso: "2020-02-02" } } })];
  const labels = (query, sort) => filterAndSort(rows, query, sort).map(row => row.record.name);
  assert.deepEqual(labels("ADA 2020-02-02"), ["Ash"]);
  assert.deepEqual(labels("04/03/2019"), ["Zebra"]);
  assert.deepEqual(labels("", "name"), ["Ash", "Clover", "Zebra"]);
  assert.deepEqual(labels("", "parents"), ["Ash", "Clover", "Zebra"]);
  assert.deepEqual(labels("", "newest"), ["Ash", "Clover", "Zebra"]);
  assert.deepEqual(labels("", "oldest"), ["Clover", "Ash", "Zebra"]);
});

test("historical pagination deduplicates pending requests, loads all pages for search and recovers after offline", async () => {
  const pages = [];
  let online = false;
  const gate = deferred();
  const session = createHistorySession({ online: () => online, onChange() {}, client: {
    list(after) {
      pages.push(after);
      return after === null ? gate.promise : Promise.resolve({ litters: [entry(2, "Page two")], nextAfter: null });
    }
  } });
  await session.loadMore();
  assert.equal(session.state.listError, "offline");
  assert.equal(pages.length, 0);
  online = true;
  const first = session.loadMore();
  assert.equal(session.loadMore(), first);
  const scan = session.loadAll();
  assert.equal(session.loadAll(), scan);
  gate.resolve({ litters: [entry(1, "Page one")], nextAfter: id(1) });
  await scan;
  assert.deepEqual(pages, [null, id(1)]);
  assert.deepEqual(session.state.entries.map(row => row.record.name), ["Page one", "Page two"]);
  assert.equal(session.state.scanning, false);
  assert.equal(session.state.cursor, null);
});

test("historical detail and list results cannot cross selection, close, or disposal", async () => {
  const a = deferred(), b = deferred(), pendingList = deferred();
  const signals = [];
  let redraws = 0;
  const session = createHistorySession({ online: () => true, onChange: () => redraws++, client: {
    list(_after, signal) { signals.push(signal); return pendingList.promise; },
    detail(key, signal) { signals.push(signal); return key === id(1) ? a.promise : b.promise; }
  } });
  const first = session.openDetail(id(1));
  await Promise.resolve();
  const second = session.openDetail(id(2));
  await Promise.resolve();
  assert.equal(signals[0].aborted, true);
  b.resolve(entry(2, "Second"));
  await second;
  a.resolve(entry(1, "Late"));
  await first;
  assert.equal(session.state.detail.record.name, "Second");
  session.closeDetail();
  assert.equal(session.state.selected, null);
  const pending = session.loadMore();
  await Promise.resolve();
  const oldRedraws = redraws;
  session.dispose();
  assert.equal(signals.at(-1).aborted, true);
  pendingList.resolve({ litters: [entry(3, "Late list")], nextAfter: null });
  await pending;
  assert.equal(redraws, oldRedraws);
  assert.deepEqual(session.state.entries, []);
});

test("mounted historical view shows dates, zero totals, snapshots and sanitized history with no mutation controls", async () => {
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.isConnected = true; }
    append(...children) {
      this.children.push(...children);
      if (this.tag === "select") this.value ??= children[0]?.value;
    }
    replaceChildren(...children) { this.children = []; this.append(...children); }
    setAttribute() {}
    focus() { this.focused = true; }
    all() { return [this, ...this.children.flatMap(child => child.all())]; }
  }
  const originalDocument = globalThis.document;
  globalThis.document = { createElement: tag => new Element(tag) };
  const panel = new Element("div");
  const record = entry(1, "Historical Clover", {
    dates: { born: { original: "04/03/2019", iso: "2019-03-04" }, bred: { original: "Unknown" } },
    parents: { dam: { name: "Recorded dam", sourceId: 0 }, sire: { name: "Recorded sire" } },
    totals: { "Total Kits": "0" }, historicalFields: { nested: { note: "retained", amountPaid: "secret" } }
  });
  const calls = [];
  let back = false;
  try {
    const session = mountHistoricalLitters(panel, { rabbitryId: tenant, online: () => true, onBack: () => { back = true; },
      fetchImpl: async (url, options) => {
        calls.push([url, options.method]);
        return response(url.includes("historicalId=") ? { rabbitryId: tenant, litter: record } : list([record]));
      } });
    await session.loadMore();
    const find = value => panel.all().find(element => element.textContent === value);
    assert.ok(find("Historical Litters"));
    find("Historical Clover").onclick();
    await new Promise(resolve => setImmediate(resolve));
    for (const detail of ["04/03/2019", "2019-03-04", "Unknown", "Recorded dam", "Recorded sire", "0", "Historical fields"]) {
      assert.ok(find(detail), detail);
    }
    assert.ok(panel.all().some(element => element.textContent?.includes("retained")));
    assert.ok(!panel.all().some(element => /secret|amountPaid/.test(element.textContent || "")));
    assert.deepEqual(calls.map(([, method]) => method), ["GET", "GET"]);
    assert.ok(panel.all().filter(element => element.tag === "button")
      .every(element => !/^(Edit|Delete|Save|Add kit|Import)/i.test(element.textContent)));
    find("Back to Historical Litters").onclick();
    assert.equal(find("Historical Clover").focused, true);
    find("Back to operational litters").onclick();
    assert.equal(back, true);
    session.dispose();
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
});

test("operational Litters loads historical UI only inside the cloud Preview view", async () => {
  const source = await readFile(new URL("../cloud-litter-source.js", import.meta.url), "utf8");
  assert.match(source, /if \(viewMode === "historical" && cloudFirst\) return renderHistory/);
  assert.match(source, /if \(state.source === "cloud"\) renderCloud\(state\); else \{ clearHistory\(\)/);
  assert.match(source, /import\("\.\/cloud-historical-litters\.js"\)/);
  assert.match(source, /if \(target !== "Litters"\) \{ openVersion\+\+; clearHistory\(\)/);
});
