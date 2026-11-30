import { isFinancialImportField } from "./import-financial-fields.js";

const route = "/api/test-historical-litters";
const digest = /^[a-f0-9]{64}$/;
const object = value => !!value && typeof value === "object" && !Array.isArray(value);
const text = value => typeof value === "string" ? value : "";
const name = litter => text(litter.record.name).trim() || "Unnamed historical litter";
const parents = litter => [litter.record.parents?.dam?.name, litter.record.parents?.sire?.name].map(text);
const dates = litter => ["born", "bred"].flatMap(key =>
  [litter.record.dates?.[key]?.original, litter.record.dates?.[key]?.iso].map(text));
const compareText = new Intl.Collator(undefined, { sensitivity: "base", numeric: true }).compare;
function iso(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return "";
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : "";
}
const birth = litter => iso(litter.record.dates?.born?.iso) || iso(litter.record.dates?.born?.original);

export function filterAndSort(entries, query = "", sort = "name") {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter(entry => {
    const haystack = [name(entry), ...parents(entry), ...dates(entry)].join(" ").toLocaleLowerCase();
    return words.every(word => haystack.includes(word));
  }).sort((a, b) => {
    let result = 0;
    if (sort === "parents") {
      const ap = parents(a).filter(Boolean).join(" / "), bp = parents(b).filter(Boolean).join(" / ");
      result = ap && bp ? compareText(ap, bp) : Number(!ap) - Number(!bp);
    } else if (sort === "newest" || sort === "oldest") {
      const ad = birth(a), bd = birth(b);
      result = ad && bd ? compareText(ad, bd) * (sort === "newest" ? -1 : 1) : Number(!ad) - Number(!bd);
    }
    return result || compareText(name(a), name(b)) || a.historicalId.localeCompare(b.historicalId);
  });
}

function historyError(kind) { return Object.assign(new Error("Historical litter request failed"), { kind }); }
function validateEntry(litter) {
  if (!object(litter) || typeof litter.historicalId !== "string" || !digest.test(litter.historicalId) ||
      litter.entityType !== "historical-litter" || litter.schemaVersion !== 1 ||
      !Number.isSafeInteger(litter.revision) || litter.revision < 0 || !object(litter.record)) {
    throw historyError("malformed");
  }
  return litter;
}
export function createHistoricalClient({ rabbitryId, fetchImpl = (...args) => fetch(...args) }) {
  if (typeof rabbitryId !== "string" || !rabbitryId.trim()) throw new TypeError("Historical litter scope is required");
  async function read(extra, signal) {
    const query = new URLSearchParams({ rabbitryId, ...extra });
    let response;
    try { response = await fetchImpl(`${route}?${query}`, {
      method: "GET", credentials: "same-origin", cache: "no-store", redirect: "manual",
      headers: { Accept: "application/json" }, signal
    }); } catch { throw historyError("network"); }
    if (response.type === "opaqueredirect" || [301, 302, 303, 307, 308, 401, 403].includes(response.status)) {
      throw historyError("auth");
    }
    if (!response.ok) throw historyError(response.status === 404 ? "not-found" : "http");
    let body;
    try { body = await response.json(); } catch { throw historyError("malformed"); }
    if (!object(body) || body.rabbitryId !== rabbitryId) throw historyError("malformed");
    return body;
  }
  return {
    async list(after, signal) {
      if (after !== null && (typeof after !== "string" || !digest.test(after))) throw historyError("malformed");
      const data = await read(after ? { after } : {}, signal);
      if (!Array.isArray(data.litters) || (data.nextAfter !== null &&
          (typeof data.nextAfter !== "string" || !digest.test(data.nextAfter)))) throw historyError("malformed");
      const litters = data.litters.map(validateEntry);
      let cursor = after ?? "";
      for (const entry of litters) {
        if (entry.historicalId <= cursor) throw historyError("malformed");
        cursor = entry.historicalId;
      }
      if (data.nextAfter !== null && (!litters.length || data.nextAfter !== cursor)) throw historyError("malformed");
      return { litters, nextAfter: data.nextAfter };
    },
    async detail(historicalId, signal) {
      if (typeof historicalId !== "string" || !digest.test(historicalId)) throw historyError("malformed");
      const data = await read({ historicalId }, signal);
      const entry = validateEntry(data.litter);
      if (entry.historicalId !== historicalId) throw historyError("malformed");
      return entry;
    }
  };
}

export function createHistorySession({ client, online, onChange }) {
  let disposed = false, listRequest, detailRequest, scan;
  const state = { entries: [], cursor: null, loaded: false, listStatus: "idle", listError: null,
    selected: null, detail: null, detailStatus: "idle", detailError: null, scanning: false };
  const emit = () => { if (!disposed) onChange(state); };
  const failure = error => !online() ? "offline" : error?.kind || "http";
  function loadMore() {
    if (disposed || (state.loaded && state.cursor === null)) return Promise.resolve(false);
    if (listRequest) return listRequest.promise;
    if (!online()) {
      state.listStatus = "error"; state.listError = "offline"; emit(); return Promise.resolve(false);
    }
    const request = { abort: new AbortController() };
    listRequest = request;
    state.listStatus = "loading"; state.listError = null;
    request.promise = Promise.resolve().then(() => client.list(state.cursor, request.abort.signal)).then(page => {
      if (disposed) return false;
      state.entries = [...state.entries, ...page.litters];
      state.cursor = page.nextAfter; state.loaded = true; state.listStatus = "ready";
      return true;
    }).catch(error => {
      if (!disposed) { state.listStatus = "error"; state.listError = failure(error); }
      return false;
    }).finally(() => { listRequest = null; emit(); });
    emit();
    return request.promise;
  }
  function loadAll() {
    if (disposed || (state.loaded && state.cursor === null)) return Promise.resolve();
    if (scan) return scan;
    state.scanning = true;
    scan = Promise.resolve().then(async () => {
      while (!disposed && (!state.loaded || state.cursor !== null)) {
        if (!await loadMore()) break;
      }
    }).finally(() => { scan = null; state.scanning = false; emit(); });
    emit();
    return scan;
  }
  function closeDetail() {
    detailRequest?.abort.abort();
    detailRequest = null;
    state.selected = state.detail = state.detailError = null; state.detailStatus = "idle";
    emit();
  }
  function openDetail(id) {
    if (disposed) return Promise.resolve();
    detailRequest?.abort.abort();
    const request = { abort: new AbortController() };
    detailRequest = request;
    state.selected = id; state.detail = null; state.detailError = null; state.detailStatus = "loading";
    if (!online()) {
      state.detailStatus = "error"; state.detailError = "offline"; emit(); return Promise.resolve();
    }
    emit();
    return Promise.resolve().then(() => client.detail(id, request.abort.signal)).then(litter => {
      if (!disposed && detailRequest === request) { state.detail = litter; state.detailStatus = "ready"; emit(); }
    }).catch(error => {
      if (!disposed && detailRequest === request) { state.detailStatus = "error"; state.detailError = failure(error); emit(); }
    });
  }
  return { state, loadMore, loadAll, openDetail, closeDetail, dispose() {
    disposed = true; listRequest?.abort.abort(); detailRequest?.abort.abort();
  } };
}

function publicFields(value) {
  if (Array.isArray(value)) return value.map(publicFields);
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) =>
    !isFinancialImportField(key) && !["__proto__", "constructor", "prototype"].includes(key))
    .map(([key, item]) => [key, publicFields(item)]));
}
const display = value => value === null || value === undefined || value === "" ? "Not recorded" : String(value);
function message(kind) {
  if (kind === "offline") return "You’re offline. Reconnect to view historical litters.";
  if (kind === "auth") return "Sign in to Cloudflare Access and confirm you have rabbitry access.";
  if (kind === "not-found") return "Historical litter data is unavailable for this cloud rabbitry or record.";
  return "Historical litter data could not be loaded. Try again.";
}

export function mountHistoricalLitters(panel, { rabbitryId, onBack, fetchImpl, online = () => navigator.onLine !== false }) {
  const node = (tag, value, className) => {
    const element = document.createElement(tag);
    if (value !== undefined) element.textContent = value;
    if (className) element.className = className;
    return element;
  };
  const button = (label, click) => {
    const control = node("button", label);
    control.type = "button"; control.onclick = click; return control;
  };
  const heading = node("h3", "Historical Litters");
  heading.tabIndex = -1;
  const list = node("div");
  const detail = node("div");
  const inputs = node("div", undefined, "tw-historical-actions");
  const search = node("input");
  search.type = "search";
  const searchLabel = node("label", "Search name, parents, or date");
  searchLabel.append(search);
  const sort = node("select");
  for (const [value, label] of [["name", "Name"], ["parents", "Parent names"], ["newest", "Birth date, newest first"], ["oldest", "Birth date, oldest first"]]) {
    sort.append(Object.assign(node("option", label), { value }));
  }
  const sortLabel = node("label", "Sort by"); sortLabel.append(sort);
  inputs.append(searchLabel, sortLabel);
  const status = node("p");
  status.setAttribute("role", "status");
  const results = node("div", undefined, "tw-historical-grid");
  const paging = node("div", undefined, "tw-historical-actions");
  const more = button("Load more historical litters", () => session.loadMore());
  const retry = button("Retry loading historical litters", () =>
    search.value?.trim() || sortChanged ? session.loadAll() : session.loadMore());
  paging.append(more, retry);
  list.append(inputs, status, results, paging);
  const detailStatus = node("p");
  detailStatus.setAttribute("role", "status");
  const detailBody = node("div", undefined, "tw-historical-grid");
  const detailBack = button("Back to Historical Litters", () => {
    focusRow = session.state.selected;
    session.closeDetail();
  });
  detail.append(detailBack, detailStatus, detailBody);
  panel.append(heading, node("p", "Read-only cloud snapshots. These litters are separate from operational litters, breedings, and individual kits."),
    button("Back to operational litters", onBack), list, detail);
  let focusRow, lastDetail, sortChanged = false;
  const session = createHistorySession({ client: createHistoricalClient({ rabbitryId, fetchImpl }), online, onChange: draw });
  function fieldsCard(title, values) {
    const card = node("section", undefined, "card");
    const fields = node("dl", undefined, "tw-historical-fields");
    for (const [label, value] of values) fields.append(node("dt", label), node("dd", display(value)));
    card.append(node("h4", title), fields);
    return card;
  }
  function draw(state) {
    if (!panel.isConnected) return;
    list.hidden = !!state.selected;
    detail.hidden = !state.selected;
    if (state.selected) {
      detailStatus.textContent = state.detailStatus === "loading" ? "Loading historical litter…" :
        state.detailError ? message(state.detailError) : "";
      const key = `${state.selected}:${state.detailStatus}:${state.detail?.revision ?? ""}`;
      if (key === lastDetail) return;
      lastDetail = key;
      detailBody.replaceChildren();
      if (state.detailError) detailBody.append(button("Retry historical detail", () => session.openDetail(state.selected)));
      if (!state.detail) return;
      const entry = state.detail, record = entry.record;
      detailBody.append(fieldsCard(name(entry), [["Revision", entry.revision],
        ["Original birth date", record.dates?.born?.original], ["Reviewed birth date", record.dates?.born?.iso],
        ["Original breeding date", record.dates?.bred?.original], ["Reviewed breeding date", record.dates?.bred?.iso]]),
      fieldsCard("Recorded totals", ["Total Kits", "Live Kits", "Stillborn Kits", "Died Kits", "Sold Kits"].map(label => [label, record.totals?.[label]])),
      fieldsCard("Recorded parent snapshots", [["Dam", record.parents?.dam?.name], ["Dam source ID", record.parents?.dam?.sourceId],
        ["Sire", record.parents?.sire?.name], ["Sire source ID", record.parents?.sire?.sourceId]]));
      const historical = node("section", undefined, "card");
      const extras = publicFields(record.historicalFields || {});
      historical.append(node("h4", "Historical fields"));
      if (!Object.keys(extras).length) historical.append(node("p", "No additional historical fields."));
      else for (const [label, value] of Object.entries(extras)) {
        const field = node("div", undefined, "tw-historical-extra");
        field.append(node("strong", label), node(typeof value === "object" && value !== null ? "pre" : "p",
          typeof value === "object" && value !== null ? JSON.stringify(value, null, 2) : display(value)));
        historical.append(field);
      }
      detailBody.append(historical);
      return;
    }
    lastDetail = null;
    const visible = filterAndSort(state.entries, search.value || "", sort.value);
    status.textContent = state.listError ? message(state.listError)
      : state.scanning ? "Checking remaining historical pages. Results are partial."
      : state.listStatus === "loading" ? "Loading historical litters…"
      : state.loaded && !state.entries.length ? "No historical litters in this cloud rabbitry."
      : !visible.length ? "No matching historical litters."
      : `${visible.length} shown · ${state.entries.length} loaded${state.cursor ? " · more pages available" : ""}`;
    more.hidden = !state.cursor || !!state.listError;
    more.disabled = state.listStatus === "loading" || state.scanning;
    retry.hidden = !state.listError;
    results.replaceChildren();
    let returnFocus;
    for (const entry of visible) {
      const control = button(name(entry), () => { session.openDetail(entry.historicalId); detailBack.focus(); });
      control.className = "card tw-historical-result";
      control.append(node("span", [parents(entry).filter(Boolean).join(" × ") || "Parents not recorded",
        birth(entry) || text(entry.record.dates?.born?.original) || "Birth date not recorded"].join(" · ")));
      results.append(control);
      if (entry.historicalId === focusRow) returnFocus = control;
    }
    if (focusRow) { (returnFocus || search).focus(); focusRow = null; }
  }
  search.oninput = () => {
    draw(session.state);
    if (search.value.trim()) session.loadAll();
  };
  sort.onchange = () => { sortChanged = true; draw(session.state); session.loadAll(); };
  heading.focus();
  session.loadMore();
  return session;
}
