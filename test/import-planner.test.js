import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { buildImportPreview, historicalDate, parseCsv, parseImportFile, readImportDestination, readSavedImportReview } from "../import-planner.js";
import { APPROVAL, IMPORT_READINESS, importSha, makeExecutionDraft, summarizeImportReadiness } from "../controlled-import-plan.js";
import { validateApprovedPlan } from "../functions/api/_shared/controlled-import-contract.js";

const context = { window: {}, structuredClone };
for (const file of ["cloud-rabbit-source", "versioned-rabbit-cloud-client", "versioned-breeding-cloud-client", "versioned-litter-cloud-client"]) {
  vm.runInNewContext(await readFile(new URL(`../${file}.js`, import.meta.url), "utf8"), context);
}
const checks = context.window.twCloudRabbitSource;
const file = (text, name) => new File([text], name);
const backup = (rabbits = [], extra = {}) => ({ rabbits, litters: [], ...extra });
const json = async value => parseImportFile(file(JSON.stringify(value), "synthetic.json"), "json");
const destination = { rabbitryId: "dev-auth-test", environment: "Development Preview" };
const empty = { rabbit: [], breeding: [], litter: [], claimedBreedingTypedIds: [] };
const plan = async (value, cloud = empty) => buildImportPreview(await json(value), { checks, cloud, destination });
const rabbit = (_id, Name, Sex = "Doe", rest = {}) => ({ _id, Name, Sex, ...rest });
const cloudRabbit = record => ({ metadata: { typedId: `s:${JSON.stringify(record._id)}`, revision: 2 }, record });
const byLabel = (report, label) => report.records.find(row => row.label === label);
const rabbitHeader = "Name,Father,Mother,Breed,Sex,Notes";
const litterHeader = "Name,Father,Mother,Total Kits,Born";

test("strict Everbreed CSV supports BOM, quoted delimiters, multiline cells, escaped quotes and stable row identities", async () => {
  const first = 'Clover,,,Rex,doe,"Hello, ""rabbit""\r\nnext line"';
  const second = "Ash,,,Rex,Buck,";
  const raw = `\uFEFF${rabbitHeader}\r\n${first}\r\n${second}\r\n`;
  const source = await parseImportFile(file(raw, "synthetic.csv"), "rabbit-csv");
  const reordered = await parseImportFile(file(`${rabbitHeader}\n${second}\n${first}`, "copy.csv"), "rabbit-csv");
  assert.equal(source.sha256, createHash("sha256").update(raw).digest("hex"));
  assert.notEqual(source.sha256, reordered.sha256);
  const firstPlan = await buildImportPreview(source, { checks, cloud: empty, destination });
  const secondPlan = await buildImportPreview(reordered, { checks, cloud: empty, destination });
  const row = byLabel(firstPlan, "Clover");
  assert.equal(row.sourceId, byLabel(secondPlan, "Clover").sourceId);
  assert.equal(row.proposed.Notes, 'Hello, "rabbit"\r\nnext line');
  assert.equal(row.proposed.Sex, "Doe");
  assert.ok(row.mappings.some(item => item.from === "Sex" && item.disposition === "transform"));
  assert.match(firstPlan.source.variant, /variants unverified/);
});

test("strict file, header and row checks reject malformed or unverified inputs", async () => {
  for (const input of [
    `${rabbitHeader}\nClover,,,Rex,Doe`,
    `${rabbitHeader}\nClover,,,Rex,Doe,,extra`,
    `${rabbitHeader}\nClover,,,Rex,Doe,"never closes`,
    `${rabbitHeader}\nClover,,,Rex,Doe,"closed"extra`,
    `${rabbitHeader}\nClo"ver,,,Rex,Doe,`,
    "Name,Father,Mother,Breed,Name\nA,,,B,A",
    "Name,Father,Mother,Breed,__proto__\nA,,,B,value",
    "Rabbit,Father,Mother,Breed\nA,,,Rex"
  ]) assert.throws(() => parseCsv(input, "rabbit"));
  await assert.rejects(parseImportFile(file("{}", "wrong.csv"), "json"), /nonempty/);
  await assert.rejects(parseImportFile(new File([Uint8Array.of(0xff)], "invalid.csv"), "rabbit-csv"));
  await assert.rejects(parseImportFile(file('{"rabbits":[],"litters":[],"litters":[]}', "duplicate.json"), "json"), /duplicate/);
  await assert.rejects(parseImportFile(file('{"rabbits":[{"Name":"a","Na\\u006de":"b"}],"litters":[]}', "duplicate.json"), "json"), /duplicate/);
  await assert.rejects(json({ rabbits: [], litters: [{}], photos: [] }), /objects/);
  await assert.rejects(json({ rabbits: [], litters: [], photoBackupVersion: -1 }), /version/);
});

test("historical Everbreed litters distinguish zero from blank and defer unlinked litters", async () => {
  const source = await parseImportFile(file(`${litterHeader}\nZero,Ash,Clover,0,2026-10-01\nBlank,Ash,Clover,,2026-10-02`, "litters.csv"), "litter-csv");
  const report = await buildImportPreview(source, { checks, cloud: empty, destination });
  assert.equal(byLabel(report, "Zero").proposed["Total Kits"], 0);
  assert.equal(Object.hasOwn(byLabel(report, "Blank").proposed, "Total Kits"), false);
  assert.ok(report.records.every(row => row.classification === "deferred" && row.dependencies.length === 0));
  assert.ok(report.records.every(row => row.issues.some(item => /No verified breeding/.test(item.message))));
});

test("compared planner results produce valid approval payloads for standalone rabbits and historical litters", async () => {
  const report = await plan(backup([rabbit("dam", "Test Dam", "Doe", { Weight: "3 lbs", HistoricalNote: "keep" })], {
    litters: [{ _id: "history", Name: "Test Historical Litter", Born: "03/04/2019", Dam: "Test Dam", "Total Kits": "0" }]
  }));
  const { items } = makeExecutionDraft(report);
  assert.deepEqual(items.map(item => item.kind), ["rabbit", "historical-litter"]);
  assert.equal(items[0].record.Weight, "3 lbs");
  assert.equal(items[0].historicalFields.unmapped.HistoricalNote, "keep");
  assert.equal(items[1].record.totals["Total Kits"], "0");
  assert.deepEqual(items[1].record.dates.born, { original: "03/04/2019" });
  const approved = { version: 1, sourceFingerprint: report.source.sha256, items };
  assert.deepEqual(await validateApprovedPlan(approved, APPROVAL, await importSha(approved)), approved);
});

test("the execution plan uses the same fallback identity the preview checks for rows without a source ID", async () => {
  const report = await plan(backup([{ Name: "Test ID-less rabbit", Sex: "Doe", oldFields: { USDPrice: 15, coat: "Rex" } }]));
  const [row] = report.records;
  const [item] = makeExecutionDraft(report).items;
  assert.equal(row.sourceRecordId, null);
  assert.match(row.proposed._id, /^import-rabbit-/);
  assert.equal(item.source.id, row.proposed._id);
  assert.deepEqual(item.historicalFields.unmapped.oldFields, { coat: "Rex" });
  assert.match(JSON.stringify(row.excluded), /USDPrice/);
});

test("cloud comparison distinguishes exact, suggested, ambiguous and conflicting records", async () => {
  const rabbits = [rabbit("same", "Same"), rabbit("different", "Different"), rabbit("new", "New"),
    rabbit("one", "Candidate"), rabbit("two", "Ambiguous"), rabbit("dup", "Duplicate"), rabbit("dup", "Duplicate 2")];
  const report = await plan(backup(rabbits), { ...empty, rabbit: [
    cloudRabbit(rabbit("same", "Same")), cloudRabbit(rabbit("different", "Other")),
    cloudRabbit(rabbit("other", "Candidate")), cloudRabbit(rabbit("x", "Ambiguous")), cloudRabbit(rabbit("y", "Ambiguous"))
  ] });
  assert.deepEqual(report.records.map(row => row.classification),
    ["already present", "conflict", "create", "suggested match", "conflict", "conflict", "conflict"]);
  assert.equal(byLabel(report, "Candidate").candidates[0].typedId, 's:"other"');
  const local = await buildImportPreview(await json(backup([rabbit("new", "New")])), { checks });
  assert.equal(local.compared, false);
  assert.equal(local.records[0].classification, "deferred");
});

test("the planner preserves typed identity, validates explicit pedigrees and blocks graph cycles", async () => {
  const report = await plan(backup([
    rabbit(7, "Number"), rabbit("7", "String"),
    rabbit("a", "Alpha", "Buck", { FatherID: "b" }),
    rabbit("b", "Beta", "Buck", { FatherID: "a" }),
    rabbit("c", "Clover", "Doe", { Father: "Historical ancestor" }),
    rabbit("d", "Doe child", "Doe", { FatherID: "c" })
  ], { parentLinks: { "7|Father": { kind: "record", id: "b" },
    "c|Father": { kind: "text", label: "Verified text" } } }));
  assert.notEqual(byLabel(report, "Number").sourceId, byLabel(report, "String").sourceId);
  assert.ok(report.issues.some(item => /ambiguous pedigree/.test(item.message)));
  assert.ok(byLabel(report, "Alpha").issues.some(item => /cycle/.test(item.message)));
  assert.equal(byLabel(report, "Beta").classification, "blocked");
  assert.equal(byLabel(report, "Doe child").classification, "blocked");
  assert.deepEqual(byLabel(report, "Clover").relationships, [{ role: "Father", text: "Verified text" }]);
});

test("breeding, litter and kit ordering respects parent dependencies, dates, claims and historical exceptions", async () => {
  const input = backup([rabbit("dam", "Dam"), rabbit("sire", "Sire", "Buck"),
    rabbit("kit", "Kit", "Unknown", { litterId: "litter" })], {
    breedings: [{ _id: "breeding", doeId: "dam", buckId: "sire", date: "2026-09-01", kindledDate: "2026-10-01", status: "Kindled" }],
    litters: [{ _id: "litter", Name: "Litter", breedingId: "breeding", Born: "2026-10-01", "Total Kits": "6" }]
  });
  const report = await plan(input);
  assert.deepEqual(report.dependencyOrder, ['rabbit:s:"dam"', 'rabbit:s:"sire"', 'breeding:s:"breeding"',
    'litter:s:"litter"', 'rabbit:s:"kit"']);
  assert.equal(report.counts.kit, 1);
  assert.equal(byLabel(report, "Litter").proposed["Total Kits"], 6);
  const conflict = await plan(input, { ...empty, claimedBreedingTypedIds: ['s:"breeding"'] });
  assert.equal(byLabel(conflict, "Litter").classification, "conflict");
  assert.equal(byLabel(conflict, "Kit").classification, "deferred");
  input.breedings[0].kindledDate = "";
  input.rabbits[0].Archived = true;
  const historical = await plan(input);
  assert.ok(historical.records.find(row => row.type === "breeding").issues.some(item => /Historical kindling/.test(item.message)));
  assert.ok(historical.records.find(row => row.type === "breeding").issues.some(item => /archived/.test(item.message)));
});

test("financial values are omitted recursively while unmapped fields and invalid histories stay visible", async () => {
  const input = backup([rabbit("r", "Clover", "Doe", {
    weightHistory: [{ date: "2026-11-01", ounces: 20, payment: "secret payment" }, { date: "2026-11-01", ounces: 21 }],
    kitMilestones: { weaned: "2026-02-31", readyForSale: "2026-11-11" },
    kitReservation: { notes: "secret reservation" }, extra: { custom: "keep", salePriceCents: "secret price" }
  })], { expenses: [{ amount: "secret expense" }], unsupported: { custom: "review", deposits: "secret deposit" } });
  const report = await plan(input);
  const row = byLabel(report, "Clover");
  assert.equal(row.classification, "blocked");
  assert.ok(row.issues.some(item => /duplicated/.test(item.message)));
  assert.ok(row.issues.some(item => /milestone/.test(item.message)));
  assert.equal(row.unmapped.extra.custom, "keep");
  assert.equal(report.unmapped.unsupported.custom, "review");
  assert.equal(row.proposed.kitMilestones.readyForSale, "2026-11-11");
  assert.doesNotMatch(JSON.stringify(report), /secret/);
  assert.equal(input.rabbits[0].kitReservation.notes, "secret reservation");
});

test("photo preview checks ownership, primary selection, duplicate bytes, formats and combined limits", async () => {
  const image = "data:image/jpeg;base64,/9j/2Q==";
  const input = backup([rabbit("r", "Clover"), rabbit("g", "Gallery"), rabbit("x", "Large")], { photoBackupVersion: 1,
    photos: { r: image, "gallery:r": JSON.stringify([image]), "gallery:g": JSON.stringify([image]),
      "gallery:x": JSON.stringify(Array(10).fill(image)), orphan: image, x: "data:image/png;base64,/9j/2Q==" } });
  const report = await plan(input, { ...empty, rabbit: [cloudRabbit(rabbit("r", "Clover", "Doe",
    { cloudPhotoGalleryV1: { photos: Array(9).fill({}) } }))] });
  const photos = report.records.filter(row => row.type === "photo");
  assert.equal(photos.find(row => row.label === "Photograph for Clover").proposed.primary, true);
  assert.ok(photos.some(row => row.issues.some(item => /Duplicate photo/.test(item.message))));
  assert.ok(photos.some(row => row.issues.some(item => /explicit primary/.test(item.message))));
  assert.ok(photos.some(row => row.issues.some(item => /photo limit/.test(item.message))));
  assert.ok(photos.some(row => row.issues.some(item => /No matching source rabbit/.test(item.message))));
  assert.ok(photos.some(row => row.issues.some(item => /declared image format/.test(item.message))));
  assert.doesNotMatch(JSON.stringify(report), /data:image/);
});

test("destination comparison uses the real clients and only fixed credentialed GETs with no file data", async () => {
  const { twVersionedRabbitClient: rabbit, twVersionedBreedingClient: breeding, twVersionedLitterClient: litter } = context.window;
  const requests = [];
  const result = await readImportDestination({ rabbit, breeding, litter, rabbitryId: "dev-auth-test",
    fetchImpl: async (url, init) => {
      requests.push([url, init]);
      return { ok: true, json: async () => ({ rabbitryId: "dev-auth-test", rabbits: [], breedings: [], litters: [], claimedBreedingTypedIds: [] }) };
    } });
  assert.equal(result.rabbit.length, 0);
  assert.equal(requests.length, 3);
  for (const [url, init] of requests) {
    assert.match(url, /^\/api\/test-versioned-(rabbits|breedings|litters)\?rabbitryId=dev-auth-test$/);
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
    assert.equal(init.body, undefined);
  }
  for (const [url, init] of [
    ["/api/test-versioned-rabbits?rabbitryId=dev-auth-test?file=bad", { method: "GET" }],
    ["/api/test-versioned-rabbits?rabbitryId=dev-auth-test", { method: "POST", body: "bad" }]
  ]) await assert.rejects(readImportDestination({ rabbit: { async listRabbits({ fetchImpl }) { await fetchImpl(url, init); } },
    breeding: { listBreedings: async () => [] }, litter: { listLitters: async () => ({ litters: [] }) },
    rabbitryId: "dev-auth-test", fetchImpl: () => assert.fail("Unexpected request") }), /Unexpected destination read/);
});

test("Import page previews locally, compares only on request, and downloads a read-only report", async () => {
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.isConnected = false; this.selectedIndex = 0; }
    append(...children) {
      for (const child of children) {
        child.parent = this;
        for (const descendant of child.all()) descendant.isConnected = this.isConnected;
        this.children.push(child);
      }
      if (this.tag === "select") this.value ??= children[0]?.value;
    }
    prepend(child) { child.parent = this; this.children.unshift(child); }
    replaceChildren(...children) {
      for (const child of this.children) child.isConnected = false;
      this.children = [];
      this.append(...children);
      for (const child of children) child.isConnected = this.isConnected;
    }
    setAttribute() {}
    addEventListener(name, listener) { this[name] = listener; }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
    click() { this.clicked = true; }
    all() { return [this, ...this.children.flatMap(child => child.all())]; }
  }
  const root = new Element("main");
  root.isConnected = true;
  let reportBlob, legacyCalls = 0;
  const calls = [];
  const mocks = {
    window: { ...context.window, render() { legacyCalls++; } },
    location: { hostname: "cloud-development.tangled-woods-rabbitry.pages.dev" },
    page: "Import",
    document: { body: new Element("body"), createElement: tag => new Element(tag), getElementById: () => root },
    fetch: async (url, init) => {
      calls.push([url, init]);
      if (init.method === "POST") {
        const approval = JSON.parse(init.body);
        return { ok: true, status: 201, json: async () => ({
          rabbitryId: "dev-auth-test", jobId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          planSha256: approval.planSha256, total: approval.plan.items.length,
          results: [], nextOrdinal: 0, completed: false
        }) };
      }
      return { ok: true, json: async () => ({ rabbitryId: "dev-auth-test", rabbits: [], breedings: [], litters: [], claimedBreedingTypedIds: [] }) };
    },
    URL: { createObjectURL(blob) { reportBlob = blob; return "blob:synthetic"; }, revokeObjectURL() {} },
    setTimeout: callback => callback()
  };
  const original = Object.fromEntries(Object.keys(mocks).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    for (const [key, value] of Object.entries(mocks)) Object.defineProperty(globalThis, key, { value, configurable: true });
    await import("../import-planner-ui.js");
    assert.equal(legacyCalls, 1);
    const get = label => root.all().find(element => element.textContent === label);
    const input = root.all().find(element => element.type === "file");
    input.files = [file(JSON.stringify(backup([rabbit("r", "Synthetic rabbit")])), "synthetic.json")];
    await input.onchange();
    assert.equal(calls.length, 0);
    assert.ok(get("Manual review required · rabbit · Synthetic rabbit"));
    await get("Compare with cloud records").onclick();
    assert.equal(calls.length, 3);
    assert.ok(calls.every(([url, init]) => init.method === "GET" && !url.includes("Synthetic")));
    assert.ok(get("Ready with historical warnings · rabbit · Synthetic rabbit"));
    get("Download preview report").onclick();
    const report = JSON.parse(await reportBlob.text());
    assert.equal(report.mode, "read-only preview");
    assert.equal(report.counts.rabbit, 1);
    assert.equal(report.readiness.counts.eligible, 1);
    assert.equal(report.records[0].classification, "create");
    assert.equal(report.destination.rabbitryId, "dev-auth-test");
    assert.ok(root.all().filter(element => element.tag === "button")
      .every(element => !/^(Import|Apply|Commit|Replace)/.test(element.textContent)));
    input.files = [file(JSON.stringify(backup([
      rabbit("a", "Ambiguous rabbit", "Doe", { DoB: "04/03/2019" }),
      rabbit("b", "Clear rabbit", "Buck", { DoB: "13/04/2019" })
    ])), "dates.json")];
    await input.onchange();
    assert.ok(get("Ambiguous slash date (1)"));
    const reason = get("Filter by validation reason").children[0];
    reason.selectedIndex = 1;
    reason.value = "Ambiguous slash date";
    reason.onchange();
    const detail = get("Manual review required · rabbit · Ambiguous rabbit").parent;
    assert.equal(get("Manual review required · rabbit · Clear rabbit"), undefined);
    detail.open = true;
    detail.toggle();
    assert.ok(get("Review notes"));
    assert.ok(get("Proposed record"));
    assert.ok(get("Technical details"));
    assert.equal(detail.all().some(element => element.tag === "pre"), false);
    const dateFormat = get("Format for ambiguous slash dates").children[0];
    dateFormat.value = "dmy";
    await dateFormat.onchange();
    assert.ok(get("Manual review required · rabbit · Ambiguous rabbit"));
    const reviewed = get("Manual review required · rabbit · Ambiguous rabbit").parent;
    reviewed.open = true;
    reviewed.toggle();
    const draftDate = reviewed.all().find(element => element.type === "date");
    draftDate.value = "2019-04-03";
    await get("Use this date in preview").onclick();
    get("Download preview report").onclick();
    const resolved = JSON.parse(await reportBlob.text());
    assert.equal(resolved.resolutions.sourceSha256, resolved.source.sha256);
    assert.equal(resolved.resolutions.dates[0].value, "2019-04-03");
    assert.equal(resolved.records[0].dateFields[0].original, "04/03/2019");
    assert.equal(calls.length, 3);
    await get("Compare with cloud records").onclick();
    await get("Review executable records").onclick();
    get("Select eligible standalone rabbits").onclick();
    assert.ok(get("Added 2 eligible rabbits to this selection. Review the plan before saving approval."));
    await get("Review selected plan").onclick();
    assert.ok(get("Confirm this create-only plan"));
    assert.equal(get("Save explicit approval").disabled, true);
    assert.ok(get("Check the confirmation box to enable Save explicit approval."));
    await get("Save explicit approval").onclick();
    assert.equal(calls.length, 6);
    assert.ok(calls.every(([, init]) => init.method === "GET"));
    const consent = get("I approve these selected records for create-only execution in this development rabbitry.").children[0];
    const staleApproval = get("Save explicit approval");
    consent.checked = true;
    consent.onchange();
    assert.equal(staleApproval.disabled, false);
    const sourceFile = input.files[0];
    get("Save review decisions").onclick();
    const saved = await reportBlob.text();
    assert.deepEqual(Object.keys(JSON.parse(saved)).sort(), [
      "dateFormat", "dates", "duplicates", "kind", "sourceFormat", "sourceSha256", "version"
    ]);
    await input.onchange();
    assert.equal(input.files[0], sourceFile);
    const reviewInput = get("Reopen review decisions").children[0];
    reviewInput.files = [file(saved, "preview-review.json")];
    await reviewInput.onchange();
    assert.equal(calls.length, 6);
    assert.equal(get("Review executable records").disabled, true);
    await staleApproval.onclick();
    assert.equal(calls.length, 6);
    assert.equal(get("Format for ambiguous slash dates").children[0].value, "dmy");
    get("Download preview report").onclick();
    const restored = JSON.parse(await reportBlob.text());
    assert.deepEqual(restored.resolutions.dates, resolved.resolutions.dates);

    input.files = [file(JSON.stringify(backup([
      ...Array.from({ length: 51 }, (_, index) => rabbit(`r-${index}`, `Synthetic ${index}`, "Doe", { DoB: "2020-02-01" })),
      rabbit("dup-1", "Same identity"), rabbit("dup-2", "Same identity"),
      rabbit("chronology", "Impossible timeline", "Doe", { DoB: "2020-02-01", Acquired: "2019-02-01" })
    ])), "fresh.json")];
    await input.onchange();
    assert.equal(get("Format for ambiguous slash dates").children[0].value, "unambiguous");
    await get("Compare with cloud records").onclick();
    assert.ok(get("Manual review queue"));
    assert.ok(get("Duplicate groups (1)"));
    const timeline = get("Chronology warnings (1)").parent;
    timeline.open = true;
    timeline.toggle();
    assert.ok(timeline.all().some(e => e.textContent === "Manual review required · rabbit · Impossible timeline"));
    await get("Review executable records").onclick();
    get("Select eligible standalone rabbits").onclick();
    assert.ok(get("Added 50 eligible rabbits to this selection. Review the plan before saving approval."));
    await get("Review selected plan").onclick();
    const checkbox = get("I approve these selected records for create-only execution in this development rabbitry.").children[0];
    const approve = get("Save explicit approval");
    checkbox.checked = true;
    checkbox.onchange();
    assert.equal(approve.disabled, false);
    checkbox.checked = false;
    checkbox.onchange();
    assert.equal(approve.disabled, true);
    await approve.onclick();
    assert.equal(calls.length, 9);
    checkbox.checked = true;
    checkbox.onchange();
    await approve.onclick();
    assert.equal(calls.length, 10);
    const [url, request] = calls.at(-1);
    assert.equal(url, "/api/test-controlled-import");
    assert.equal(request.method, "POST");
    assert.equal(request.credentials, "same-origin");
    const body = JSON.parse(request.body);
    assert.equal(body.action, "approve");
    assert.equal(body.approval, APPROVAL);
    assert.equal(body.plan.items.length, 50);
    assert.equal(body.planSha256, await importSha(body.plan));
    assert.ok(get("Run next approved batch"));
    assert.equal(calls.filter(([, request]) => request.method === "POST").length, 1);
  } finally {
    for (const [key, descriptor] of Object.entries(original)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("strict calendar handling distinguishes ISO, leap dates, unique slash dates and ambiguity", () => {
  const parse = (value, format = "unambiguous") => historicalDate(value, format, checks.isValidDate);
  assert.deepEqual(parse("2020-02-29"), { value: "2020-02-29", kind: "iso" });
  assert.deepEqual(parse("2/29/2020"), { value: "2020-02-29", kind: "mdy" });
  assert.deepEqual(parse("29/2/2020", "mdy"), { value: "2020-02-29", kind: "dmy" });
  assert.deepEqual(parse("4/4/2019"), { value: "2019-04-04", kind: "same" });
  assert.equal(parse("04/03/2019").value, undefined);
  assert.equal(parse("04/03/2019", "mdy").value, "2019-04-03");
  assert.equal(parse("04/03/2019", "dmy").value, "2019-03-04");
  for (const invalid of ["2019-02-29", "31/04/2020", "2/29/2019", "2019-4-3", "04/03/19", " 04/03/2019", "2020-01-01T00:00:00Z"]) {
    assert.equal(parse(invalid, "mdy").kind, "invalid");
  }
});

test("readiness uses the actual execution draft with historical warnings, unsupported types and confirmed prior imports", async () => {
  const record = rabbit("same", "Verified Equal", "Doe", { DoB: "2020-01-01" });
  const source = await json(backup([
    rabbit("ready", "Can create", "Doe", { DoB: "2018-02-02" }),
    rabbit("historic", "Historical", "Buck", { DoB: "04/03/2019", Status: "Sold", Genotype: "AA" }),
    record,
    rabbit("prior", "Controlled import already listed"),
    rabbit("duplicate", "Possible match"),
    rabbit("kit", "Unlinked kit in source", "Unknown", { litterId: "missing" }),
    rabbit("pedigree", "Linked profile", "Doe", { FatherID: "missing" })
  ], { litters: [{ _id: "litter", Name: "Old litter", Born: "04/03/2019" }] }));
  const prior = rabbit("generated-id", "Controlled import already listed", "Doe", {
    importProvenance: { jobId: "synthetic", source: { system: "application-json", id: "prior" } }
  });
  const cloud = { ...empty, rabbit: [cloudRabbit(record), cloudRabbit(prior), cloudRabbit(rabbit("other", "Possible match"))] };
  const report = await buildImportPreview(source, { checks, cloud, destination });
  const draft = makeExecutionDraft(report);
  const result = summarizeImportReadiness(report, draft);
  assert.deepEqual(draft.items.map(item => item.source.id), ["ready", "historic", "litter"]);
  assert.deepEqual(result.counts, { eligible: 3, archived: 1, active: 1, unresolvedDates: 2 });
  assert.deepEqual(Object.fromEntries(result.records.map(row => [row.label, row.readiness])), {
    "Can create": IMPORT_READINESS.ready, Historical: IMPORT_READINESS.historical, "Verified Equal": IMPORT_READINESS.imported,
    "Controlled import already listed": IMPORT_READINESS.imported, "Possible match": IMPORT_READINESS.manual,
    "Unlinked kit in source": IMPORT_READINESS.unsupported, "Linked profile": IMPORT_READINESS.unsupported,
    "Old litter": IMPORT_READINESS.historical
  });
  assert.equal(byLabel(result, "Old litter").classification, "blocked");
  assert.deepEqual(report.records.map(row => row.readiness), Array(8).fill(undefined));
  const unchecked = await buildImportPreview(source, { checks, destination });
  assert.equal(summarizeImportReadiness(unchecked).counts.eligible, 0);
  assert.equal(summarizeImportReadiness({ ...report, issues: [{ level: "blocked" }] }).counts.eligible, 0);
});

test("saved review files restore only fingerprint-bound dates and duplicate decisions", async () => {
  const source = await json(backup([rabbit("r", "Test historical", "Doe", { DoB: "04/03/2019" })]));
  const row = (await buildImportPreview(source, { checks, cloud: empty, destination })).records[0];
  const review = { version: 1, kind: "rabbitry-import-review", sourceSha256: source.sha256, sourceFormat: "json",
    dateFormat: "mdy", dates: [{ record: row.reviewId, field: "DoB", value: "2019-03-04" }],
    duplicates: [{ record: row.reviewId, action: "existing", target: 's:"not-current"' }] };
  const reopen = value => readSavedImportReview(file(JSON.stringify(value), "saved.json"), source, checks.isValidDate);
  const restored = await reopen(review);
  assert.equal(restored.dateFormat, "mdy");
  assert.deepEqual([...restored.dates.values()], review.dates);
  assert.deepEqual([...restored.duplicates.values()], review.duplicates);
  const compared = await buildImportPreview(source, { checks, cloud: empty, destination, dateFormat: restored.dateFormat,
    resolutions: { sourceSha256: source.sha256, dates: [...restored.dates.values()], duplicates: [...restored.duplicates.values()] } });
  assert.equal(compared.records[0].proposed.DoB, "2019-03-04");
  assert.deepEqual(compared.unappliedResolutions.duplicates, review.duplicates);
  for (const bad of [{ ...review, sourceSha256: "0".repeat(64) }, { ...review, sourceFormat: "rabbit-csv" },
    { ...review, approval: APPROVAL }, { ...review, dates: [{ ...review.dates[0], value: "2019-02-29" }] },
    { ...review, duplicates: [{ ...review.duplicates[0], target: null }] }]) await assert.rejects(reopen(bad));
});

test("mixed historical dates retain originals and sold rabbits are proposed as archived", async () => {
  const input = backup([rabbit("blue", "BlueBelle", "Doe", {
    DoB: "04/03/2019", Acquired: "07/18/2020", "Status Date": "15/10/2020",
    Weight: "3 lbs", Status: "sold", Archived: false, "Historical note": "Preserve this"
  })]);
  const source = await json(input);
  const unresolved = await buildImportPreview(source, { checks, cloud: empty });
  assert.equal(unresolved.dates.mixed, true);
  assert.equal(unresolved.dates.affectedRecords.ambiguous, 1);
  assert.equal(unresolved.records[0].classification, "deferred");
  assert.equal(unresolved.records[0].proposed.DoB, undefined);
  assert.equal(unresolved.records[0].dateFields[0].original, "04/03/2019");
  assert.ok(unresolved.records[0].issues.some(issue => issue.level === "warning" && issue.reason === "Ambiguous slash date"));
  assert.ok(unresolved.issues.some(item => /Mixed slash-date/.test(item.message)));
  for (const [dateFormat, birthday] of [["mdy", "2019-04-03"], ["dmy", "2019-03-04"]]) {
    const reviewed = await buildImportPreview(source, { checks, cloud: empty, dateFormat });
    const row = reviewed.records[0];
    assert.equal(row.classification, "deferred");
    assert.equal(row.proposed.DoB, birthday);
    assert.equal(row.proposed.Acquired, "2020-07-18");
    assert.equal(row.proposed["Status Date"], "2020-10-15");
    assert.equal(row.proposed.Status, "sold");
    assert.equal(row.proposed.Archived, true);
    assert.equal(row.proposed.Weight, "3 lbs");
    assert.equal(row.proposed.weightHistory, undefined);
    assert.equal(row.unmapped["Historical note"], "Preserve this");
    assert.ok(row.mappings.some(item => item.to === "DoB" && item.original === "04/03/2019" && item.value === birthday));
    assert.equal(row.sourceId, unresolved.records[0].sourceId);
  }
  assert.equal(source.collections.rabbit[0].Archived, false);
});

test("nested history normalizes before validation and reason totals count affected rows once", async () => {
  const report = await plan(backup([
    rabbit("valid", "Dated", "Doe", { weightHistory: [{ date: "29/02/2020", ounces: 48 }],
      kitMilestones: { weaned: "03/03/2020" }, WeanedDate: "2020-03-03" }),
    rabbit("bad", "Impossible", "Doe", { DoB: "31/04/2020", Acquired: "31/06/2020" }),
    rabbit("other", "Also impossible", "Doe", { DoB: "2021-02-29" })
  ]));
  const dated = byLabel(report, "Dated");
  assert.equal(dated.classification, "create");
  assert.equal(dated.proposed.weightHistory[0].date, "2020-02-29");
  assert.equal(dated.proposed.kitMilestones.weaned, "2020-03-03");
  assert.ok(dated.mappings.some(item => item.to === "weightHistory[0].date" && item.original === "29/02/2020"));
  assert.deepEqual(report.validationReasons.find(item => item.reason === "Invalid calendar date"),
    { reason: "Invalid calendar date", count: 2 });
});

test("historical JSON keeps originals, archived statuses, names and detailed nonfinancial fields in a bulk-ready draft", async () => {
  const source = await json(backup([
    rabbit("old", "Synthetic Blue Belle", "Doe", {
      DOB: "04/03/2019", Acquired: "07/18/2020", "Status Date": "15/10/2020",
      status: "Sold", Archived: false, Sire: "  Historic Buck  ", Dam: "Historic Doe", Weight: "3 lbs",
      Genotype: "Aa Bb", "Registration Number": "R-001", "Championship Number": "C-000",
      Legs: ["first", 0], Category: "", "Cage ID": "A-03", "Total Litters": 4, "Total Kits": 0,
      "Sold Kits": "2", History: { original: "  preserve  ", USDPrice: 42 }
    }),
    rabbit("missing", "Synthetic blank", "Buck", { DoB: null, Status: "Transferred out", WeanedDate: "" }),
    rabbit("unrecorded", "Synthetic no dates", "Doe", { Status: "Active" }),
    rabbit("bad-weight", "Synthetic malformed weight", "Buck", { weightHistory: [{ date: "04/03/2020", ounces: 17 }] }),
    rabbit("pedigree", "Synthetic link", "Doe", { SireID: "missing" }),
    rabbit("linked-kit", "Synthetic kit", "Doe", { "Litter ID": "unsupported" })
  ]));
  const report = await buildImportPreview(source, { checks, cloud: empty, destination });
  const { items, omitted } = makeExecutionDraft(report);
  assert.deepEqual(items.map(item => item.source.id), ["old", "missing", "unrecorded"]);
  assert.equal(omitted.length, 3);
  const [old, missing, unrecorded] = items;
  assert.equal(old.record.DoB, undefined);
  assert.equal(old.record.Acquired, "2020-07-18");
  assert.equal(old.record["Status Date"], "2020-10-15");
  assert.equal(old.record.Status, "Sold");
  assert.equal(old.record.Archived, true);
  assert.equal(old.record.Weight, "3 lbs");
  assert.equal(old.record.weightHistory, undefined);
  assert.equal(old.record.Father, "  Historic Buck  ");
  assert.equal(old.record.FatherTypedId, undefined);
  assert.deepEqual(old.historicalFields.parentNames, { Father: "  Historic Buck  ", Mother: "Historic Doe" });
  assert.deepEqual(old.historicalFields.unmapped, {
    Genotype: "Aa Bb", "Registration Number": "R-001", "Championship Number": "C-000",
    Legs: ["first", 0], Category: "", "Cage ID": "A-03", "Total Litters": 4, "Total Kits": 0,
    "Sold Kits": "2", History: { original: "  preserve  " }
  });
  assert.equal(old.historicalFields.originalStatus, "Sold");
  assert.equal(old.historicalFields.dateReview[0].original, "04/03/2019");
  assert.equal(old.historicalFields.dateReview[0].proposed, null);
  assert.equal(missing.historicalFields.dateReview[0].sourcePresent, true);
  assert.equal(missing.historicalFields.dateReview[1].original, "");
  assert.equal(missing.record.Archived, true);
  assert.equal(unrecorded.historicalFields.dateReview[0].sourcePresent, false);
  assert.equal(unrecorded.record.Archived, undefined);
  const approved = { version: 1, sourceFingerprint: source.sha256, items };
  assert.deepEqual(await validateApprovedPlan(approved, APPROVAL, await importSha(approved)), approved);
  const reviewed = await buildImportPreview(source, { checks, cloud: empty, destination, dateFormat: "dmy" });
  const reviewedOld = makeExecutionDraft(reviewed).items[0];
  assert.equal(reviewedOld.record.DoB, "2019-03-04");
  assert.equal(reviewedOld.historicalFields.dateReview[0].original, "04/03/2019");
  assert.deepEqual(reviewedOld.source, old.source);
  const duplicate = await buildImportPreview(source, { checks, destination,
    cloud: { ...empty, rabbit: [cloudRabbit(rabbit("old", "Existing exact ID"))] } });
  assert.ok(makeExecutionDraft(duplicate).omitted.some(item => item.label === "Synthetic Blue Belle"));
});

test("synthetic Everbreed historical columns remain lossless while ambiguous and missing births stay unset", async () => {
  const csv = "Name,Father,Mother,Breed,Sex,DoB,Status,Weight,Genotype,Registration Number,Champion Number,Legs,Category,Cage,Total Kits,Purchase Price\n" +
    "Synthetic CSV old,Historic Sire,Historic Dam,Rex,Doe,4/3/2019,Deceased,3 lbs,Aa,R-01,C-02,0,Show,4B,6,44\n" +
    ["Synthetic CSV blank", "", "", "Rex", "Buck", "", "Available", "", "", "", "", "", "", "", "0", ""].join(",");
  const source = await parseImportFile(file(csv, "synthetic-breeders.csv"), "rabbit-csv");
  const report = await buildImportPreview(source, { checks, cloud: empty, destination });
  const { items } = makeExecutionDraft(report);
  assert.equal(items.length, 2);
  const [old, blank] = items;
  assert.equal(old.source.system, "everbreed-rabbits");
  assert.equal(old.record.Archived, true);
  assert.equal(old.record.DoB, undefined);
  assert.equal(old.historicalFields.dateReview[0].original, "4/3/2019");
  assert.equal(old.historicalFields.unmapped["Total Kits"], "6");
  assert.equal(old.historicalFields.unmapped.Legs, "0");
  assert.equal(old.historicalFields.unmapped["Purchase Price"], undefined);
  assert.equal(blank.historicalFields.dateReview[0].original, "");
  assert.equal(blank.record.Archived, undefined);
  const approved = { version: 1, sourceFingerprint: source.sha256, items };
  await validateApprovedPlan(approved, APPROVAL, await importSha(approved));
});

test("historical sidecars preserve nested nonfinancial values and never synthesize a breeding", async () => {
  const input = backup([rabbit("dam", "Dam", "Doe", {
    historical: { tags: [null, false, "", 0, { original: "  spaced  ", salePrice: "excluded" }] }
  })], { archiveNotes: { notes: "  original  ", expenses: ["excluded"] }, litters: [{
    _id: "old", Name: "Historical litter", Born: "19/10/2020", Bred: "2020-09-20", Mother: "Recorded dam",
    Father: "Recorded sire", DamID: "dam", "Total Kits": 0
  }] });
  const report = await plan(input);
  assert.deepEqual(byLabel(report, "Dam").historical.fields, [
    { field: "historical", value: { tags: [null, false, "", 0, { original: "  spaced  " }] } }
  ]);
  assert.deepEqual(report.historical.sections, [{ field: "archiveNotes", value: { notes: "  original  " } }]);
  const litter = byLabel(report, "Historical litter");
  assert.equal(litter.classification, "deferred");
  assert.equal(litter.historicalLitter.breeding, null);
  assert.equal(litter.historicalLitter.born, "2020-10-19");
  assert.equal(litter.historicalLitter.recordedTotal, 0);
  assert.deepEqual(litter.historicalLitter.parentSnapshots, { dam: "Recorded dam", sire: "Recorded sire" });
  assert.equal(litter.historicalLitter.verifiedParents.dam, 's:"dam"');
  assert.equal(litter.proposed.breedingTypedId, undefined);
  assert.equal(report.counts.breeding, 0);
  assert.equal(report.progress.historicalLitters, 1);
  assert.doesNotMatch(JSON.stringify(report), /"excluded"\s*:\s*"excluded"|salePrice":"excluded"/);
});

test("field overrides win over the bulk convention and chronology flags dates without changing them", async () => {
  const source = await json(backup([rabbit("r", "Chronology", "Doe", {
    DoB: "04/03/2019", Acquired: "03/04/2019", weightHistory: [{ date: "1/1/2019", ounces: 12 }]
  })]));
  const initial = await buildImportPreview(source, { checks, cloud: empty, dateFormat: "mdy" });
  const row = initial.records[0];
  assert.equal(row.proposed.DoB, "2019-04-03");
  assert.ok(row.issues.some(item => item.reason === "Questionable chronology"));
  assert.deepEqual(initial.validationReasons.find(item => item.reason === "Questionable chronology"),
    { reason: "Questionable chronology", count: 1 });
  const resolutions = { sourceSha256: source.sha256,
    dates: [{ record: row.reviewId, field: "DoB", value: "2019-03-04" }] };
  const report = await buildImportPreview(source, { checks, cloud: empty, dateFormat: "mdy", resolutions });
  assert.equal(report.records[0].proposed.DoB, "2019-03-04");
  assert.equal(report.records[0].proposed.Acquired, "2019-03-04");
  assert.equal(report.records[0].proposed.weightHistory[0].date, "2019-01-01");
  assert.equal(report.progress.dateOverrides, 1);
  assert.deepEqual(report.resolutions.dates, resolutions.dates);
  await assert.rejects(buildImportPreview(source, { checks, resolutions: { ...resolutions, sourceSha256: "wrong" } }), /different source/);
  await assert.rejects(buildImportPreview(source, { checks, resolutions: {
    ...resolutions, dates: [{ ...resolutions.dates[0], value: "2019-02-29" }]
  } }), /valid ISO calendar date/);
});

test("duplicate groups expose comparable identities and explicit choices never merge or bypass exact collisions", async () => {
  const source = await json(backup([rabbit("first", "Clover", "Doe", { Tattoo: "C1" }),
    rabbit("second", "Clover", "Doe", { Tattoo: "C1" }), rabbit("hard", "Source exact")]));
  const cloud = { ...empty, rabbit: [cloudRabbit(rabbit("a", "Clover", "Doe", { Tattoo: "C1" })),
    cloudRabbit(rabbit("b", "Clover")), cloudRabbit(rabbit("hard", "Different exact"))] };
  const initial = await buildImportPreview(source, { checks, cloud });
  assert.ok(initial.duplicateGroups.some(group => group.sources.length === 2));
  const destinationGroup = initial.duplicateGroups.find(group => group.candidates.length === 2);
  assert.equal(destinationGroup.candidates[0].fields.Tattoo, "C1");
  const [first, second, hard] = initial.records;
  const resolutions = { sourceSha256: source.sha256, duplicates: [
    { record: first.reviewId, action: "distinct" },
    { record: second.reviewId, action: "existing", target: 's:"a"' },
    { record: hard.reviewId, action: "distinct" }
  ] };
  const reviewed = await buildImportPreview(source, { checks, cloud, resolutions });
  assert.equal(reviewed.records[0].classification, "create");
  assert.notEqual(reviewed.records[1].classification, "create");
  assert.equal(reviewed.records[1].proposed._id, "second");
  assert.equal(reviewed.records[1].duplicateResolution.target, 's:"a"');
  assert.equal(reviewed.records[2].classification, "conflict");
  assert.equal(reviewed.progress.reviewedDuplicates, 2);
  assert.deepEqual(reviewed.unappliedResolutions.duplicates, [{ record: hard.reviewId, action: "distinct" }]);
  assert.equal(reviewed.resolutions.sourceSha256, source.sha256);
});
