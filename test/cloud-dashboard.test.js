import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const scripts = await Promise.all(["cloud-rabbit-source", "cloud-breeding-source", "cloud-dashboard", "versioned-litter-cloud-client"].map(name =>
  readFile(new URL(`../${name}.js`, import.meta.url), "utf8")));
function load() {
  const context = vm.createContext({ window: {}, AbortController });
  for (const source of scripts) vm.runInContext(source, context);
  return { ...context.window.twCloudDashboard, litterClient: context.window.twVersionedLitterClient };
}
const entry = (typedId, record, revision = 0, deletedAt = null) => ({ record, metadata: { typedId, revision, deletedAt } });
const empty = { rabbits: [], breedings: [], litters: [] };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

test("dashboard counts latest active rabbits and distinguishes recorded litter totals from individual kits", () => {
  const data = load().summarize({
    rabbits: [
      entry("doe", { Sex: " Doe " }), entry("buck", { Sex: "Buck" }),
      entry("kit", { Sex: "Doe", litterTypedId: "litter" }),
      entry("kit", { Name: "Clover", Sex: "Unknown", litterTypedId: "litter",
        kitMilestones: { separated: "2026-11-20", weaned: "2026-02-30" }, WeanedDate: "2026-11-19" }, 1),
      entry("archive", { Sex: "Buck", Archived: true, litterTypedId: "litter" }),
      entry("deleted", { Sex: "Doe" }),
      entry("deleted", { Sex: "Doe", litterTypedId: "litter" }, 1, "2026-11-20")
    ],
    breedings: [],
    litters: [
      entry("litter", { Name: "First", Born: "2026-10-01", "Total Kits": 6 }),
      entry("zero", { "Total Kits": 0 }), entry("missing", {}), entry("archived", { Archived: true })
    ]
  });
  assert.equal(data.inventory, 3);
  assert.deepEqual({ ...data.sex }, { doe: 1, buck: 1, unknown: 1 });
  assert.deepEqual(Array.from(data.litters, row => [row.id, row.recorded, row.individuals]),
    [["litter", 6, 1], ["zero", 0, 0], ["missing", null, 0]]);
  const [kit] = data.litters[0].milestones;
  assert.equal(kit.id, "kit");
  assert.deepEqual(Array.from(kit.dates, item => [item.label, item.date]), [
    ["Weaned", "2026-11-19"], ["Separated from Doe", "2026-11-20"]
  ]);
});

test("canonical cloud litter envelopes preserve a string total of six, explicit zero and missing totals", async () => {
  const { litterClient, summarize } = load();
  const payload = (id, fields, totalKits) => ({
    typedId: `s:${JSON.stringify(id)}`,
    envelope: { schemaVersion: 1, entityType: "litter", id, revision: 1,
      createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-21T00:00:00.000Z",
      record: { _id: id, Name: id, Born: "2026-11-20", Dam: "Doe", Sire: "Buck",
        breedingTypedId: 's:"breeding"', damTypedId: 's:"dam"', sireTypedId: 's:"sire"', ...fields } },
    projections: { totalKits }
  });
  const { litters } = await litterClient.listLitters({ fetchImpl: async () => ({
    ok: true, json: async () => ({ rabbitryId: "dev-auth-test", claimedBreedingTypedIds: [],
      litters: [payload("TEST Cloud Litter 001", { "Total Kits": "6" }, 6),
        payload("Zero", { "Total Kits": "0" }, 0), payload("Missing", {}, null)] })
  }) });
  assert.equal(litters[0].metadata.revision, 1);
  assert.equal(litters[0].record["Total Kits"], "6");
  const rows = summarize({ ...empty, litters, rabbits: [
    entry("kit", { litterTypedId: 's:"Missing"' })
  ] }).litters;
  assert.deepEqual(Array.from(rows, row => [row.recorded, row.individuals]), [[6, 0], [0, 0], [null, 1]]);
});

test("dashboard categorizes estimated dates and excludes closed, archived and deleted breedings", () => {
  const data = load().summarize({
    rabbits: [entry("does", { Name: "Clover" }), entry("bucks", { Name: "Ash" })],
    litters: [],
    breedings: [
      entry("due", { status: "Confirmed pregnant", date: "2026-10-29", doeTypedId: "does", buckTypedId: "bucks" }),
      entry("late", { status: "Bred", date: "2026-10-28" }),
      entry("closed", { status: "Kindled", date: "2026-10-28" }),
      entry("actual", { status: "Bred", date: "2026-10-28", kindledDate: "2026-11-27" }),
      entry("archive", { status: "Bred", date: "2026-10-28", Archived: true }),
      entry("deleted", { status: "Bred", date: "2026-10-28" }, 1, "2026-11-28")
    ]
  }, new Date(2026, 10, 29));
  assert.equal(data.activeBreedings, 2);
  assert.equal(data.confirmed, 1);
  assert.deepEqual(Array.from(data.upcoming, item => [item.id, item.date, item.label]), [["due", "2026-11-29", "Clover × Ash"]]);
  assert.deepEqual(Array.from(data.overdue, item => item.id), ["late"]);
});

function setup({ cloudFirst = true, rabbits, litters } = {}) {
  let online = true;
  const calls = [], states = [];
  const controller = load().createController({
    cloudFirst, online: () => online, onChange: state => states.push(state),
    fetchImpl: (url, init) => { calls.push([url, init]); },
    rabbit: { DEFAULT_RABBITRY_ID: "woods", listRabbits: options => {
      assert.equal(options.rabbitryId, "woods");
      options.fetchImpl("/rabbits", { credentials: "same-origin" });
      return rabbits?.() ?? [];
    } },
    breeding: { listBreedings: options => {
      assert.equal(options.rabbitryId, "woods");
      options.fetchImpl("/breedings", { credentials: "same-origin" });
      return [];
    } },
    litter: { listLitters: options => {
      assert.equal(options.rabbitryId, "woods");
      options.fetchImpl("/litters", { credentials: "same-origin" });
      return litters?.() ?? { litters: [] };
    } }
  });
  return { controller, calls, states, setOnline: value => { online = value; } };
}

test("refreshes share one request batch and manual refresh reads all sources again", async () => {
  const gate = deferred();
  const { controller, calls } = setup({ rabbits: () => gate.promise });
  const initial = controller.enter();
  assert.equal(controller.refresh(), initial);
  assert.equal(controller.state().status, "loading");
  await Promise.resolve();
  assert.deepEqual(calls.map(([url]) => url), ["/rabbits", "/breedings", "/litters"]);
  assert.ok(calls.every(([, init]) => init.credentials === "same-origin" && init.signal === calls[0][1].signal));
  gate.resolve(empty.rabbits);
  await initial;
  assert.equal(controller.state().status, "ready");
  assert.equal(controller.state().data.inventory, 0);
  await controller.refresh();
  assert.equal(calls.length, 6);
});

test("leaving and re-entering aborts stale results and waits for the previous batch to settle", async () => {
  const gate = deferred();
  let reads = 0;
  const { controller, calls, states } = setup({ rabbits: () => ++reads === 1 ? gate.promise : [] });
  const previous = controller.enter();
  await Promise.resolve();
  controller.leave();
  assert.equal(calls[0][1].signal.aborted, true);
  const next = controller.enter();
  assert.equal(calls.length, 3);
  gate.resolve([entry("stale", { Sex: "Doe" })]);
  await Promise.all([previous, next]);
  assert.equal(calls.length, 6);
  assert.equal(controller.state().data.inventory, 0);
  assert.ok(!states.some(state => state.data?.inventory === 1));
});

test("explicit Local mode makes no reads and ignores late cloud results", async () => {
  const gate = deferred();
  const { controller, calls } = setup({ cloudFirst: false, rabbits: () => gate.promise });
  await controller.enter();
  await controller.refresh();
  assert.equal(calls.length, 0);
  const cloud = controller.select("cloud");
  await Promise.resolve();
  await controller.select("local");
  gate.resolve([entry("stale", { Sex: "Doe" })]);
  await cloud;
  assert.equal(controller.state().source, "local");
  assert.equal(controller.state().data, null);
  assert.equal(calls[0][1].signal.aborted, true);
});

test("offline, reconnect, and partial failures never substitute local or partial data", async () => {
  let denied = false;
  const { controller, calls, setOnline } = setup({ litters: () => {
    if (denied) throw Object.assign(new Error("Private response"), { status: 401 });
  } });
  setOnline(false);
  await controller.enter();
  assert.equal(controller.state().status, "offline");
  assert.equal(calls.length, 0);
  setOnline(true);
  await controller.refresh();
  assert.equal(controller.state().status, "ready");
  denied = true;
  await controller.refresh();
  assert.equal(controller.state().source, "cloud");
  assert.equal(controller.state().status, "error");
  assert.equal(controller.state().data, null);
  assert.match(controller.state().message, /Cloudflare Access/);
  assert.doesNotMatch(controller.state().message, /Private response/);
});

test("Preview dashboard wires entry, manual refresh, foreground, reconnect and cloud record navigation", async () => {
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.isConnected = true; }
    append(...items) { this.children.push(...items); }
    prepend(...items) { this.children.unshift(...items); }
    replaceChildren(...items) { this.children = items; }
    setAttribute() {}
    focus() {}
    find(text) {
      return this.textContent === text ? this : this.children.map(child => child.find(text)).find(Boolean);
    }
  }
  const root = new Element("main");
  const listeners = {}, document = {
    visibilityState: "visible",
    getElementById: id => id === "view" ? root : null,
    createElement: tag => new Element(tag),
    addEventListener: (name, handler) => { listeners[name] = handler; }
  };
  const navigator = { onLine: true };
  const navigated = [];
  let reads = 0, legacyRenders = 0, tabRenders = 0;
  const context = vm.createContext({ window: {}, document, navigator, AbortController, page: "Home",
    renderTabs: () => { tabRenders++; } });
  for (const script of scripts.slice(0, 2)) vm.runInContext(script, context);
  const { window } = context;
  Object.assign(window, {
    document, location: { hostname: "cloud-development.tangled-woods-rabbitry.pages.dev" },
    addEventListener: (name, handler) => { listeners[name] = handler; },
    render: () => { legacyRenders++; root.replaceChildren(Object.assign(new Element("p"), { textContent: "Local only" })); },
    twVersionedRabbitClient: { listRabbits: async () => { reads++; return [entry("buck", { Sex: "Buck" })]; } },
    twVersionedBreedingClient: { listBreedings: async () => [] },
    twVersionedLitterClient: { listLitters: async () => ({ litters: [entry("litter", { Name: "Clover litter" })] }) },
    twCloudLitterSource: { openRecord: id => navigated.push(id) }
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  vm.runInContext(scripts[2], context);
  await settle();
  assert.equal(reads, 1);
  assert.equal(tabRenders, 1);
  assert.equal(legacyRenders, 0);
  assert.ok(root.find("1 rabbit · 0 does · 1 buck · 0 unknown sex"));
  root.find("Clover litter").onclick();
  assert.deepEqual(navigated, ["litter"]);
  root.find("Refresh cloud records").onclick();
  await settle();
  document.visibilityState = "hidden";
  listeners.visibilitychange();
  await settle();
  assert.equal(reads, 2);
  document.visibilityState = "visible";
  listeners.visibilitychange();
  await settle();
  navigator.onLine = false;
  listeners.offline();
  assert.ok(root.find("You’re offline. Reconnect to load cloud records."));
  navigator.onLine = true;
  listeners.online();
  await settle();
  assert.equal(reads, 4);
  context.page = "Rabbits";
  window.render();
  listeners.online();
  await settle();
  assert.equal(reads, 4);
  context.page = "Home";
  window.render();
  await settle();
  assert.equal(reads, 5);
  root.find("Local dashboard").onclick();
  assert.ok(root.find("Local only"));
  listeners.online();
  await settle();
  assert.equal(reads, 5);
});
