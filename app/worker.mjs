import { evaluate, validateSummary } from "../policy.mjs";
import { productionCost } from "./cost.mjs";
import { deadline } from "./queue.mjs";
import { pollAndPublishMs, reviewRemote } from "./remote.mjs";
import { review } from "./review.mjs";

const second = 1_000_000;
const stale = new Error("Superseded pull request");
const expired = new Error("Analysis expired");
const invalid = new Error("Unexpected capture");

function save(db, job, now, values) {
  const update = { ...values, updated: now() };
  if (values.next === null) update.redelivery = null;
  const columns = Object.keys(update).map(key => key + "=?").join(",");
  db.prepare("UPDATE jobs SET " + columns + " WHERE id=?").run(...Object.values(update), job.id);
  Object.assign(job, update);
}

async function refresh({ db, job, repo, now }) {
  const pr = await repo.remote.pull(job.number);
  if (!pr.open || pr.draft || !pr.sameRepo || pr.branch !== repo.branch ||
      pr.head !== job.head || pr.base !== job.base) throw stale;
  if (now() - job.queued >= deadline) throw expired;
  if (job.redelivery) {
    // A newer webhook can arrive while this PR read is in flight.
    db.prepare("UPDATE jobs SET redelivery=NULL WHERE id=? AND redelivery=?").run(job.id, job.redelivery);
    job.redelivery = null;
  }
}

async function dispatch(work) {
  const { job, repo: { remote }, persist } = work;
  if (job.state === "queued") persist({ state: "starting" });
  if (!job.check_id) persist({ check_id: await remote.startCheck(job), state: "dispatch" });
  if (!job.base_run) {
    await refresh(work);
    persist({ base_run: await remote.dispatch(job.base) });
  }
  if (!job.head_run) {
    await refresh(work);
    const head_run = await remote.dispatch(job.head);
    if (head_run === job.base_run) throw invalid;
    persist({ head_run, state: "capture" });
  }
}

function sets(summary) {
  return summary.metrics.reduce((total, metric) => total + metric.sets, 0);
}

async function measure(work) {
  const { job, repo, now, persist } = work;
  const getBase = await repo.remote.result(job.base_run, job.base);
  const getHead = getBase && await repo.remote.result(job.head_run, job.base);
  if (getBase === null || getHead === null) {
    const time = now();
    const age = (time - job.queued) / second;
    const interval = age < 30 ? 5 : age < 150 ? 15 : 30;
    persist({ next: Math.min(time + interval * second, job.queued + deadline) });
    return;
  }
  const base = await getBase();
  const head = await getHead();
  if (base.sha !== job.base || head.sha !== job.head) throw invalid;
  validateSummary(base);
  validateSummary(head);
  let snapshot;
  if (repo.openobserve) {
    // After a crash here we cannot know whether the aggregate GET was sent.
    persist({ state: "usage" });
    snapshot = await repo.remote.usage();
    if (!(snapshot instanceof Map)) throw invalid;
  }
  // The next poll starts one second after the entire batch settles.
  const { oldest } = work.db.prepare(`
    SELECT min(queued) AS oldest FROM jobs
    WHERE id!=? AND next IS NOT NULL AND state!='stopping' AND queued>?
  `).get(job.id, now() - deadline);
  let cutoff = job.queued + deadline;
  if (oldest !== null) cutoff = Math.min(cutoff, oldest + deadline - second - pollAndPublishMs * 1000);
  const remote = reviewRemote(repo.remote, () => (cutoff - now()) / 1000);
  const guidance = await review(base, head, { ...repo, remote }, job);
  const cost = productionCost(base, head, repo.openobserve, Math.floor(now() / 1000));
  const report = evaluate(base, head, snapshot, repo.policy, [guidance, cost].filter(Boolean).join("\n\n"));
  persist({
    state: "publish", report: report.markdown, conclusion: report.conclusion, violations: report.violations,
    base_bytes: base.bytes, head_bytes: head.bytes, base_sets: sets(base), head_sets: sets(head),
  });
}

async function publish(work) {
  const { job, repo: { remote }, persist } = work;
  if (!job.commented) {
    await refresh(work);
    await remote.upsertComment(job.number, job.head, job.report, () => refresh(work));
    persist({ commented: 1 });
  }
  await refresh(work);
  await remote.finishCheck(job.check_id, job.conclusion, job.report);
  persist({ state: job.conclusion, report: null, next: null, reason: null });
}

function retry({ job, persist, now }, error) {
  if (job.attempts >= 2) return false;
  const delay = Math.max(10_000 * 2 ** job.attempts, error?.retryAfterMs ?? 0);
  if (delay > 300_000) return false;
  const next = now() + delay * 1000;
  const closing = job.state === "stopping";
  persist({ attempts: job.attempts + 1, reason: closing ? job.reason : job.state,
    next: closing ? next : Math.min(next, job.queued + deadline) });
  return true;
}

function recheck({ db, job, now, persist }, reason) {
  const latest = db.prepare(`
    SELECT d.id, d.received FROM jobs j JOIN deliveries d ON d.id=j.redelivery
    WHERE j.id=? AND NOT EXISTS (
      SELECT 1 FROM jobs newer WHERE newer.repo=j.repo AND newer.number=j.number AND newer.id>j.id
        AND newer.binding=j.binding AND newer.base=j.base AND newer.head=j.head AND newer.next IS NOT NULL)
  `).get(job.id);
  const time = now();
  if (!latest || time - latest.received >= deadline) return false;
  if (reason === "stale" && latest.id === job.redelivery) return false;
  persist({ queued: latest.received, next: time, redelivery: null });
  return true;
}

async function stop(work, reason) {
  const { job, repo, persist } = work;
  if ((reason === "stale" || reason === "timeout") && recheck(work, reason)) return;
  if (job.state === "queued") {
    return persist({ state: reason === "stale" ? "stale" : "error", reason, next: null });
  }
  if (job.state !== "stopping") {
    persist({ state: "stopping", reason, attempts: 0, report: null,
      conclusion: reason === "stale" ? "cancelled" : "failure" });
  }
  try {
    if (!job.check_id) {
      const existing = await repo.remote.findActiveCheck(job);
      if (existing) persist({ check_id: existing });
    }
    if (job.check_id) {
      const text = job.conclusion === "cancelled" ? "Pull request changed." :
        "Telemetry analysis incomplete. Check the App history and capture workflow runs.";
      await repo.remote.finishCheck(job.check_id, job.conclusion, text);
    }
  } catch (error) {
    if (error?.code?.startsWith("ERR_SQLITE")) throw error;
    if (retry(work, error)) return;
    persist({ reason: "check-update" });
  }
  persist({ state: job.conclusion === "cancelled" ? "stale" : "error", next: null });
}

// [weak: a remote write may precede its checkpoint, retries use the same check and comment]
async function run(work) {
  const { job, repo, persist, now } = work;
  if (!repo) return persist({ state: "stale", reason: "configuration", report: null, next: null });
  if (job.state === "stopping") return stop(work);
  if (job.state === "usage") return stop(work, "usage");
  if (now() - job.queued >= deadline) return stop(work, "timeout");
  try {
    await refresh(work);
    await dispatch(work);
    if (!job.report) await measure(work);
    if (job.report) await publish(work);
  } catch (error) {
    if (error?.code?.startsWith("ERR_SQLITE")) throw error;
    if (error === stale) return stop(work, "stale");
    if (error === expired) return stop(work, "timeout");
    if (error !== invalid && job.state !== "usage" && retry(work, error)) return;
    return stop(work, job.state);
  }
}

export function createWorker(db, repositories, now) {
  const due = db.prepare(`
    SELECT * FROM jobs j WHERE next <= ? AND NOT EXISTS (
      SELECT 1 FROM jobs earlier WHERE earlier.repo = j.repo AND earlier.number = j.number
        AND earlier.id < j.id AND earlier.next IS NOT NULL
    ) ORDER BY next, id LIMIT 4
  `);
  let active;
  async function batch() {
    const results = await Promise.allSettled(due.all(now()).map(job => {
      const repo = repositories.find(r => r.id === job.repo && r.binding === job.binding);
      return run({ db, job, repo, now, persist: values => save(db, job, now, values) });
    }));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
  return () => active ??= batch().finally(() => { active = undefined; });
}
