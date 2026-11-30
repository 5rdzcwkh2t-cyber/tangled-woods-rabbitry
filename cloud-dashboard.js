(function () {
  "use strict";

  function recordedKitTotal(record) {
    const raw = record["Total Kits"];
    // The versioned litter contract preserves both integers and decimal strings.
    const count = typeof raw === "string" && /^(0|[1-9]\d*)$/.test(raw) ? Number(raw) : raw;
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
  }

  const quantity = (count, singular) => `${count} ${singular}${count === 1 ? "" : "s"}`;
  function activeEntries(entries) {
    const latest = new Map();
    for (const entry of entries) {
      const { typedId, revision } = entry.metadata;
      if (!latest.has(typedId) || revision >= latest.get(typedId).metadata.revision) latest.set(typedId, entry);
    }
    return [...latest.values()].filter(({ record, metadata }) =>
      metadata.deletedAt == null && record.Archived !== true);
  }

  function summarize({ rabbits, breedings, litters }, today = new Date()) {
    const breeding = window.twCloudBreedingSource;
    const { MILESTONE_FIELDS, isValidDate } = window.twCloudRabbitSource;
    const inventory = activeEntries(rabbits);
    const sex = { doe: 0, buck: 0, unknown: 0 };
    const linked = new Map();
    const names = new Map();
    const name = (record, fallback) => [record.Prefix, record.Name].filter(Boolean).join(" ") || fallback;
    for (const entry of inventory) {
      const record = entry.record;
      const value = String(record.Sex ?? record.sex ?? "").trim().toLowerCase();
      sex[value === "doe" || value === "buck" ? value : "unknown"]++;
      names.set(entry.metadata.typedId, name(record, "Unnamed rabbit"));
      if (record.litterTypedId) {
        if (!linked.has(record.litterTypedId)) linked.set(record.litterTypedId, []);
        linked.get(record.litterTypedId).push(entry);
      }
    }
    const { upcoming, overdue } = breeding.groupBreedings(activeEntries(breedings).filter(({ record }) =>
      record.status === "Bred" || record.status === "Confirmed pregnant"), today);
    const describeBreeding = ({ record, metadata }) => ({
      id: metadata.typedId,
      label: `${names.get(record.doeTypedId) || "Doe"} × ${names.get(record.buckTypedId) || "Buck"}`,
      date: breeding.estimateKindling(record.date).expected,
      status: record.status
    });
    const currentLitters = activeEntries(litters).map(({ record, metadata }) => {
      const kits = linked.get(metadata.typedId) || [];
      const milestones = kits.flatMap(({ record: kit, metadata: identity }) => {
        const dates = MILESTONE_FIELDS.flatMap(([key, label]) => {
          const recorded = kit.kitMilestones?.[key];
          const date = isValidDate(recorded) ? recorded : key === "weaned" ? kit.WeanedDate : null;
          return isValidDate(date) ? [{ label, date }] : [];
        });
        return dates.length ? [{ id: identity.typedId, label: name(kit, "Unnamed kit"), dates }] : [];
      });
      return {
        id: metadata.typedId, label: name(record, "Unnamed litter"),
        born: isValidDate(record.Born) ? record.Born : null,
        recorded: recordedKitTotal(record),
        individuals: kits.length, milestones
      };
    }).sort((a, b) => (b.born || "").localeCompare(a.born || ""));
    return {
      inventory: inventory.length, sex,
      activeBreedings: upcoming.length + overdue.length,
      confirmed: [...upcoming, ...overdue].filter(({ record }) => record.status === "Confirmed pregnant").length,
      upcoming: upcoming.map(describeBreeding), overdue: overdue.map(describeBreeding), litters: currentLitters
    };
  }

  function createController({ fetchImpl, online, onChange, cloudFirst,
    rabbit = window.twVersionedRabbitClient, breeding = window.twVersionedBreedingClient,
    litter = window.twVersionedLitterClient }) {
    let source = cloudFirst ? "cloud" : "local";
    let active = false, generation = 0, pending = null;
    let status = "idle", data = null, message = "";
    const state = () => ({ source, status, data, message });
    const draw = () => { if (active) onChange(state()); };

    function invalidate() {
      generation++;
      pending?.abort.abort();
      status = "idle";
      data = null;
      message = "";
    }
    function refresh() {
      if (!active || source !== "cloud") return Promise.resolve();
      if (!online()) {
        if (status !== "offline") invalidate();
        status = "offline";
        message = "You’re offline. Reconnect to load cloud records.";
        draw();
        return Promise.resolve();
      }
      if (pending) {
        if (pending.generation === generation) return pending.promise;
        return pending.promise.then(refresh);
      }
      const request = { generation, abort: new AbortController() };
      pending = request;
      status = "loading";
      data = null;
      message = "Loading cloud dashboard…";
      const options = {
        rabbitryId: rabbit.DEFAULT_RABBITRY_ID,
        fetchImpl: (url, init) => fetchImpl(url, { ...init, signal: request.abort.signal })
      };
      request.promise = (async () => {
        try {
          const results = await Promise.allSettled([
            () => rabbit.listRabbits(options), () => breeding.listBreedings(options), () => litter.listLitters(options)
          ].map(read => Promise.resolve().then(read)));
          if (generation !== request.generation) return;
          const failure = results.find(result => result.status === "rejected");
          if (failure) throw failure.reason;
          const [rabbits, breedings, { litters }] = results.map(result => result.value);
          data = summarize({ rabbits, breedings, litters });
          status = "ready";
          message = "";
        } catch (error) {
          if (generation !== request.generation) return;
          status = online() ? "error" : "offline";
          message = status === "offline" ? "You’re offline. Reconnect to load cloud records."
            : [401, 403].includes(error?.status) ? "Sign in to Cloudflare Access and refresh."
            : "Cloud records could not be loaded. Refresh to try again.";
        } finally {
          pending = null;
          if (generation === request.generation) draw();
        }
      })();
      draw();
      return request.promise;
    }
    return {
      state, refresh,
      enter() {
        if (active) return;
        active = true;
        return refresh();
      },
      leave() { if (active) { active = false; invalidate(); } },
      select(next) {
        if (!["local", "cloud"].includes(next) || next === source) return;
        invalidate();
        source = next;
        draw();
        return refresh();
      }
    };
  }

  window.twCloudDashboard = { summarize, createController };
  if (!window.document || typeof window.render !== "function") return;

  const priorRender = window.render;
  const cloudFirst = window.twCloudRabbitSource.isDevelopmentPreviewHost(window.location.hostname);
  if (!cloudFirst) return;
  let body, feedback, refreshButton;
  const controller = createController({
    fetchImpl: (...args) => fetch(...args), online: () => navigator.onLine !== false,
    onChange: draw, cloudFirst
  });
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  function button(text, action, className) {
    const element = node("button", text, className);
    element.type = "button";
    element.onclick = action;
    return element;
  }
  function sourceControls(source) {
    const controls = node("div", null, "tw-dashboard-actions");
    for (const [value, label] of [["cloud", "Cloud dashboard"], ["local", "Local dashboard"]]) {
      const choice = button(label, () => {
        controller.select(value);
        window.render();
        document.getElementById(`tw-dashboard-${value}`)?.focus();
      });
      choice.id = `tw-dashboard-${value}`;
      choice.setAttribute("aria-pressed", String(source === value));
      controls.append(choice);
    }
    return controls;
  }
  function section(title) {
    const card = node("section", null, "card");
    card.append(node("h3", title));
    return card;
  }
  function draw({ source, status, data, message }) {
    if (page !== "Home" || source !== "cloud" || !body?.isConnected) return;
    body.replaceChildren();
    feedback.textContent = message;
    refreshButton.setAttribute("aria-disabled", String(status === "loading"));
    if (!data) return;
    const totals = node("div", null, "tw-dashboard-grid");
    const rabbits = section("Active rabbit inventory");
    rabbits.append(node("p", [
      quantity(data.inventory, "rabbit"), quantity(data.sex.doe, "doe"), quantity(data.sex.buck, "buck"),
      `${data.sex.unknown} unknown sex`
    ].join(" · ")),
      node("p", "Includes active individual kit records.", "muted"), button("Browse cloud rabbits", () => window.twCloudRabbitSource.openProfile()));
    const breeding = section("Active breedings");
    breeding.append(node("p", `${data.activeBreedings} active · ${data.confirmed} confirmed pregnant`),
      button("Open cloud breeding planner", () => window.twCloudBreedingSource.openRecord()));
    totals.append(rabbits, breeding);
    body.append(totals);
    if (!data.inventory && !data.activeBreedings && !data.litters.length) {
      feedback.textContent = "No active cloud records to display.";
    }
    const kindlings = node("div", null, "tw-dashboard-grid");
    for (const [title, records] of [["Upcoming kindlings", data.upcoming], ["Overdue kindlings", data.overdue]]) {
      const card = section(title);
      if (!records.length) card.append(node("p", "None recorded.", "muted"));
      for (const record of records) card.append(button(`${record.label} · Est. ${record.date} · ${record.status}`,
        () => window.twCloudBreedingSource.openRecord(record.id), "listitem"));
      kindlings.append(card);
    }
    body.append(kindlings);
    const litters = section(`Current litters (${data.litters.length})`);
    litters.append(button("Browse cloud litters", () => window.twCloudLitterSource.openRecord()));
    if (!data.litters.length) litters.append(node("p", "No current cloud litters.", "muted"));
    for (const litter of data.litters) {
      const row = node("article", null, "tw-dashboard-litter");
      row.append(button(litter.label, () => window.twCloudLitterSource.openRecord(litter.id), "listitem"),
        node("p", `Born ${litter.born || "not recorded"} · Recorded litter total: ${litter.recorded ?? "not recorded"} · Active individual kit records: ${litter.individuals}`));
      if (litter.milestones.length) {
        const group = node("details");
        group.append(node("summary", "Recorded development milestones"));
        for (const kit of litter.milestones) group.append(button(
          `${kit.label} · ${kit.dates.map(({ label, date }) => `${label} ${date}`).join(" · ")}`,
          () => window.twCloudRabbitSource.openProfile(kit.id), "listitem"));
        row.append(group);
      }
      litters.append(row);
    }
    body.append(litters);
  }

  window.render = function (...args) {
    if (page !== "Home") {
      controller.leave();
      body = null;
      return priorRender.apply(this, args);
    }
    const root = document.getElementById("view");
    if (!root) return priorRender.apply(this, args);
    const { source } = controller.state();
    if (source === "local") {
      const result = priorRender.apply(this, args);
      body = null;
      root.prepend(sourceControls(source));
      controller.enter();
      return result;
    }
    renderTabs();
    body = node("div");
    feedback = node("p");
    feedback.setAttribute("role", "status");
    const actions = node("div", null, "tw-dashboard-actions");
    refreshButton = button("Refresh cloud records", () => {
      if (controller.state().status !== "loading") controller.refresh();
    });
    actions.append(refreshButton);
    root.replaceChildren(node("h2", "Cloud dashboard"), sourceControls(source), actions, feedback, body);
    draw(controller.state());
    controller.enter();
  };
  window.addEventListener("online", () => controller.refresh());
  window.addEventListener("offline", () => controller.refresh());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") controller.refresh();
  });
  if (page === "Home") window.render();
})();
