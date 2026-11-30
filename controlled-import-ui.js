import { APPROVAL, MAX_IMPORT_ITEMS, canonicalImportJson, importSha, isPreservedRabbitDate, makeExecutionDraft } from "./controlled-import-plan.js";

const route = "/api/test-controlled-import";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const maxPlanBytes = 200 * 1024;
const planSize = plan => new TextEncoder().encode(canonicalImportJson(plan)).length;

function preservedDateCount(item) {
  return (item.historicalFields?.dateReview ?? []).filter(isPreservedRabbitDate).length;
}
export function createImportJobClient(rabbitryId, fetchImpl = (...args) => fetch(...args)) {
  async function call(body, id) {
    let response;
    try {
      response = await fetchImpl(body ? route : `${route}?${new URLSearchParams({ rabbitryId, jobId: id })}`, {
        method: body ? "POST" : "GET", credentials: "same-origin", cache: "no-store", redirect: "manual",
        headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify({ rabbitryId, ...body }) } : {})
      });
    } catch { throw new Error("Could not reach the import API. Check saved progress before retrying."); }
    if (response.type === "opaqueredirect" || [301, 302, 303, 307, 308, 401, 403].includes(response.status)) {
      throw new Error("Sign in to Cloudflare Access with development write access.");
    }
    if (!response.ok) throw new Error(response.status === 400 ? "The server rejected the approved plan or request."
      : response.status === 404 ? "No approved job was found for this account and rabbitry."
        : "The import API is unavailable. Check saved progress before retrying.");
    let data;
    try { data = await response.json(); } catch { throw new Error("The import response could not be verified."); }
    if (data?.rabbitryId !== rabbitryId || typeof data.jobId !== "string" || !uuid.test(data.jobId) ||
        id && data.jobId !== id || body?.planSha256 && data.planSha256 !== body.planSha256 ||
        !Number.isSafeInteger(data.total) || data.total < 1 || data.total > MAX_IMPORT_ITEMS ||
        !Array.isArray(data.results) || data.nextOrdinal !== data.results.length || data.nextOrdinal > data.total ||
        data.completed !== (data.nextOrdinal === data.total)) throw new Error("The import response could not be verified.");
    return data;
  }
  return {
    approve: (plan, planSha256) => call({ action: "approve", approval: APPROVAL, plan, planSha256 }),
    status: jobId => call(null, jobId),
    run: (jobId, nextOrdinal) => call({ action: "run", jobId, nextOrdinal }, jobId)
  };
}

export function mountControlledImport(panel, { destination, fetchImpl, download }) {
  const node = (tag, text) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const button = (label, action) => {
    const control = node("button", label);
    control.type = "button"; control.onclick = action;
    return control;
  };
  let preview = null, draft = null, selecting = null, reviewed = null, job = null, busy = false, needsStatus = false;
  const client = createImportJobClient(destination.rabbitryId, fetchImpl);
  const review = node("div"), progress = node("div");
  const status = node("p"); status.setAttribute("role", "status");
  const resume = node("input");
  const resumeLabel = node("label", "Approved job ID");
  resumeLabel.append(resume);
  const lookup = button("Check or resume approved job", async () => {
    const id = resume.value.trim();
    if (!uuid.test(id)) { status.textContent = "Enter the saved job ID."; return; }
    await perform(() => client.status(id));
  });
  const open = button("Review executable records", showSelection);
  open.disabled = true;
  panel.append(node("h3", "Controlled import"),
    node("p", "Create-only preview execution for selected standalone rabbits and unlinked historical litters. Linked litters, breedings, kits, pedigree links, and photographs stay deferred."),
    open, review, resumeLabel, lookup, status, progress);

  async function perform(action) {
    if (busy) return;
    busy = true;
    open.disabled = lookup.disabled = true;
    drawProgress();
    try {
      job = await action();
      needsStatus = false;
      resume.value = job.jobId;
      status.textContent = "Saved job status confirmed.";
    } catch (error) { status.textContent = error.message; }
    finally { busy = false; open.disabled = !draft?.items.length; lookup.disabled = false; drawProgress(); }
  }
  function drawProgress() {
    progress.replaceChildren();
    if (!job) return;
    const current = job;
    const run = button("Run next approved batch", async () => {
      needsStatus = true;
      await perform(() => client.run(current.jobId, current.nextOrdinal));
    });
    run.disabled = busy || needsStatus || current.completed;
    const results = node("ul");
    for (const result of current.results) {
      results.append(node("li", `${result.key} · ${result.outcome}${result.reason ? ` · ${result.reason}` : ""}`));
    }
    progress.append(node("h4", current.completed ? "Import finished" : "Import progress"),
      node("p", `Job ${current.jobId} · ${current.nextOrdinal} of ${current.total} processed`),
      node("p", "Keep the job ID or download results to resume after leaving this page."),
      run, button("Download import results", () => download(current)), results);
  }
  function showSelection() {
    if (busy || !preview) return;
    const report = preview;
    const selectionToken = Symbol();
    selecting = selectionToken;
    reviewed = null;
    review.replaceChildren();
    if (!draft?.items.length) {
      review.append(node("p", "No executable records. Compare with development cloud and resolve blocking issues first."));
      return;
    }
    const selection = node("div");
    const candidates = draft.items.map(item => {
      const box = node("input"); box.type = "checkbox";
      const pendingDates = preservedDateCount(item);
      const label = node("label", `${item.kind} · ${item.record.Name || item.record.name || item.key}` +
        (pendingDates ? ` · ${pendingDates} blank profile ${pendingDates === 1 ? "date" : "dates"}` : "") +
        (item.kind === "rabbit" && item.record.Archived ? " · archived" : ""));
      label.prepend(box);
      selection.append(label);
      return { item, box };
    });
    const selectedItems = () => candidates.filter(({ box }) => box.checked).map(({ item }) => item);
    const planFor = items => ({ version: 1, sourceFingerprint: report.source.sha256, items });
    const bulk = button("Select eligible standalone rabbits", () => {
      if (report !== preview || busy) return;
      const selected = selectedItems();
      let added = 0;
      for (const { item, box } of candidates) {
        if (box.checked || item.kind !== "rabbit") continue;
        if (selected.length >= MAX_IMPORT_ITEMS || planSize(planFor([...selected, item])) > maxPlanBytes) break;
        selected.push(item);
        box.checked = true;
        added++;
      }
      status.textContent = `Added ${added} eligible rabbits to this selection. Review the plan before saving approval.`;
    });
    bulk.disabled = !draft.items.some(item => item.kind === "rabbit");
    review.append(node("h4", "Select records for approval"),
      node("p", `Destination: development rabbitry ${destination.rabbitryId} · source SHA-256 ${report.source.sha256}`),
      node("p", `${draft.items.length} eligible · ${draft.omitted.length} outside this selection · choose up to ${MAX_IMPORT_ITEMS} per job.`),
      node("p", "Preserved historical fields travel with the selected rabbits. Blank dates remain unset and can be reviewed in the rabbit editor."),
      bulk, selection, button("Review selected plan", async () => {
        if (report !== preview || selecting !== selectionToken || busy) return;
        const items = selectedItems();
        const selectedKeys = new Set(items.map(item => item.key));
        if (items.some(item => item.dependsOn.some(key => !selectedKeys.has(key)))) {
          status.textContent = "Select the required parent records before reviewing the plan.";
          return;
        }
        const plan = planFor(items);
        if (!items.length || items.length > MAX_IMPORT_ITEMS || planSize(plan) > maxPlanBytes) {
          status.textContent = "Choose 1–50 records and keep the approved plan under 200 KiB.";
          return;
        }
        const digest = await importSha(plan);
        if (report !== preview || selecting !== selectionToken || !panel.isConnected || busy) return;
        selecting = null;
        const confirmation = { plan, digest };
        reviewed = confirmation;
        const consent = node("input"); consent.type = "checkbox";
        const label = node("label", "I approve these selected records for create-only execution in this development rabbitry.");
        label.prepend(consent);
        const details = node("details");
        details.append(node("summary", "Exact approved JSON plan"), node("pre", JSON.stringify(plan, null, 2)));
        const approve = button("Save explicit approval", async () => {
          if (reviewed !== confirmation || report !== preview || !consent.checked || busy) return;
          consent.disabled = approve.disabled = true;
          await perform(() => client.approve(plan, digest));
          if (job?.planSha256 === digest) { reviewed = null; review.replaceChildren(); }
          else if (reviewed === confirmation) {
            consent.disabled = false;
            approve.disabled = !consent.checked;
          }
        });
        approve.disabled = true;
        consent.onchange = () => { approve.disabled = !consent.checked; };
        const pending = items.filter(item => preservedDateCount(item) > 0).length;
        const archived = items.filter(item => item.kind === "rabbit" && item.record.Archived === true).length;
        review.replaceChildren(node("h4", "Confirm this create-only plan"),
          node("p", `${items.length} records · plan SHA-256 ${digest}. Saving approval stores the plan. A separate action runs each batch.`),
          ...(pending || archived ? [node("p", `${pending} rabbits with blank historical profile dates · ${archived} archived rabbits.`)] : []),
          details, node("p", "Check the confirmation box to enable Save explicit approval."),
          label, approve, button("Back to selection", showSelection));
      }));
  }
  return { setPreview(report, executionDraft = report ? makeExecutionDraft(report) : null) {
    preview = report?.compared ? report : null;
    draft = preview ? executionDraft : null;
    selecting = null;
    reviewed = null;
    review.replaceChildren();
    open.disabled = busy || !draft?.items.length;
  } };
}
