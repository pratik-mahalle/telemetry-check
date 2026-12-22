import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openQueue } from "./queue.mjs";
import { createWorker } from "./worker.mjs";

const base = "a".repeat(40);
const head = "b".repeat(40);
const current = { open: true, draft: false, branch: "main", sameRepo: true, base, head };
const repo = { id: 1, installationId: 2, name: "a/b", branch: "main", binding: "config", policy: {} };
const summary = sha => ({
  version: 1, sha, bytes: sha === base ? 11 : 12,
  metrics: [{ name: "metric", keys: [], kinds: ["sum"], sets: sha === base ? 2 : 3 }],
});
const failure = () => { throw new Error("PRIVATE"); };

function fixture(t, changes = {}) {
  const dir = mkdtempSync(join(tmpdir(), "telemetry-worker-"));
  const path = join(dir, "jobs.sqlite");
  let time = 1700000000000000;
  let db;
  const calls = [];
  const remote = {
    async pull() { return current; },
    async startCheck() { return 42; },
    async findActiveCheck() {},
    async dispatch(sha) { return sha === base ? 51 : 52; },
    async result(id) { return async () => summary(id === 51 ? base : head); },
    async usage() { return new Map(); },
    async detail() { return { dashboards: [], alerts: [], slos: [], pipelines: [], unparsed: 0 }; },
    async files() { return []; },
    async upsertComment(number, sha, report, beforeWrite) { await beforeWrite(); },
    async finishCheck() {},
  };
  const client = Object.fromEntries(Object.keys(remote).map(key => [key, (...args) => {
    calls.push([key, ...args]);
    return remote[key](...args);
  }]));
  const config = { ...repo, ...changes, remote: client };
  const f = {
    remote, config, calls, dir,
    count: name => calls.filter(([method]) => method === name).length,
    conclusions: () => calls.filter(([method]) => method === "finishCheck").map(c => c[2]),
    job: () => db.prepare("SELECT * FROM jobs ORDER BY id LIMIT 1").get(),
    advance(seconds) { time += seconds * 1_000_000; },
    enqueue(number = 9, sha = head) {
      db.prepare(`INSERT INTO jobs (repo, installation, name, binding, number, base, head, queued, updated, next)
        VALUES (1, 2, 'a/b', 'config', ?, ?, ?, ?, ?, ?)`).run(number, base, sha, time, time, time);
    },
    restart() {
      db?.close();
      db = openQueue(path);
      f.db = db;
      f.tick = createWorker(db, [config], () => time);
    },
  };
  f.restart();
  f.enqueue();
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return f;
}

test("R5 persists separate dispatch IDs, polls, resumes after restart and records only aggregates", async t => {
  const f = fixture(t);
  const result = f.remote.result;
  f.remote.result = () => null;
  await f.tick();
  assert.equal(f.job().check_id, 42);
  assert.equal(f.job().base_run, 51);
  assert.equal(f.job().head_run, 52);
  assert.equal(f.count("upsertComment"), 0);
  f.restart();
  await f.tick();
  assert.equal(f.count("dispatch"), 2);
  f.advance(20);
  f.remote.result = result;
  await f.tick();
  assert.equal(f.count("startCheck"), 1);
  assert.equal(f.count("dispatch"), 2);
  assert.equal(f.count("usage"), 0);
  assert.equal(f.count("upsertComment"), 1);
  assert.deepEqual(f.conclusions(), ["success"]);
  const row = f.job();
  assert.equal(row.state, "success");
  assert.equal(row.next, null);
  assert.equal(row.report, null);
  assert.deepEqual([row.base_bytes, row.head_bytes, row.base_sets, row.head_sets], [11, 12, 2, 3]);
});

test("R5 enforces policy and resumes incomplete publication without a second GET or comment", async t => {
  const f = fixture(t, { openobserve: {}, policy: { mode: "enforce", maxAddedSets: 0 } });
  f.remote.finishCheck = failure;
  await f.tick();
  assert.equal(f.job().commented, 1);
  assert.equal(f.job().violations, 1);
  assert.match(f.job().report, /metric/);
  f.restart();
  f.remote.finishCheck = () => {};
  f.advance(20);
  await f.tick();
  assert.equal(f.count("usage"), 1);
  assert.equal(f.count("upsertComment"), 1);
  assert.deepEqual(f.conclusions(), ["failure", "failure"]);
  assert.equal(f.job().state, "failure");
  assert.equal(f.job().report, null);
});

function checkout(t, settings) {
  const name = "checkout_requests";
  const f = fixture(t, {
    openobserve: { org: "default", streams: [name], ...settings },
    policy: { mode: "enforce", blockReferencedRemovals: true },
  });
  f.remote.result = id => async () => ({
    version: 2, sha: id === 51 ? base : head, bytes: 100,
    metrics: [{ name, kinds: ["sum"], keys: [id === 51 ? "region" : "customer_id"],
      sets: id === 51 ? 1 : 2, points: id === 51 ? 1 : 2 }],
  });
  f.remote.usage = () => new Map([[name, { dashboards: 1, alerts: 0, slos: 0, pipelines: 0 }]]);
  return f;
}

test("R5 one checkpointed review reaches the comment and check across a publication retry", async t => {
  const f = checkout(t, { details: true });
  const baselineFile = join(f.dir, "usage.json");
  const hits = Array.from({ length: 7 }, (_, i) => ({
    target_org: "default", stream_name: "checkout_requests", year: 2023, month: 11, day: 7 + i, usage_mb: 1024,
  }));
  writeFileSync(baselineFile, JSON.stringify({ hits, total: hits.length, size: 8, is_partial: false, from: 0 }));
  f.config.openobserve.cost = { baselineFile, usdPerGB: 0.5 };
  f.remote.detail = () => ({
    dashboards: [{ id: "db01", title: "Checkout health", folder_id: "root" }],
    alerts: [], slos: [], pipelines: [], unparsed: 0,
  });
  f.remote.files = () => [{
    filename: "src/checkout.js", status: "modified",
    patch: '@@ -4 +4 @@\n-count("checkout_requests", "region");\n+count("checkout_requests", "customer_id");',
  }];
  f.remote.finishCheck = failure;
  await f.tick();
  const { report, violations } = f.job();
  assert.equal(violations, 1);
  for (const text of ["Checkout health", "db01", "src/checkout.js", "+$16.11"]) {
    assert.ok(report.includes(text) && report.indexOf(text) < report.indexOf("## OpenObserve telemetry check"), report);
  }
  assert.equal(f.calls.find(([key]) => key === "upsertComment")[3], report);
  f.restart();
  f.remote.finishCheck = () => {};
  f.advance(20);
  await f.tick();
  assert.equal(f.count("usage"), 1);
  for (const [method, arg] of [["detail", "checkout_requests"], ["files", 9]]) {
    assert.deepEqual(f.calls.filter(([key]) => key === method), [[method, arg]]);
    assert.ok(f.calls.findIndex(([key]) => key === method) > f.calls.findIndex(([key]) => key === "usage"));
  }
  assert.deepEqual(f.calls.filter(([key]) => key === "finishCheck").map(c => c[3]), [report, report]);
  assert.equal(f.job().state, "failure");
  assert.equal(f.job().report, null);
});

test("R5 optional gaps preserve the policy decision and keep errors out of both publications", async t => {
  for (const mode of ["advisory", "enforce"]) {
    const f = checkout(t, { details: true });
    f.config.policy.mode = mode;
    f.config.openobserve.cost = { baselineFile: join(f.dir, "PRIVATE"), usdPerGB: 1 };
    f.remote.files = f.remote.detail = failure;
    await f.tick();
    assert.deepEqual(f.conclusions(), [mode === "enforce" ? "failure" : "success"]);
    assert.equal(f.job().violations, 1);
    assert.equal(f.count("files"), 1);
    assert.equal(f.count("detail"), 1);
    const comment = f.calls.find(([key]) => key === "upsertComment")[3];
    assert.equal(f.calls.find(([key]) => key === "finishCheck")[3], comment);
    assert.match(comment, /unavailable|incomplete/i);
    assert.doesNotMatch(comment, /PRIVATE|\$/);
  }
});

test("R5 invalid captures and failed counts prevent optional reads, stale reviews cannot publish", async t => {
  for (const stage of ["artifact", "usage", "files"]) {
    const f = checkout(t);
    if (stage === "artifact") f.remote.result = id => async () => ({ sha: id === 51 ? base : head });
    if (stage === "usage") f.remote.usage = failure;
    f.remote.pull = () => f.count("files") ? { ...current, draft: true } : current;
    await f.tick();
    assert.equal(f.count("usage"), stage === "artifact" ? 0 : 1);
    assert.equal(f.count("files"), stage === "files" ? 1 : 0);
    assert.equal(f.count("detail"), 0);
    assert.equal(f.count("upsertComment"), 0);
    if (stage === "files") assert.deepEqual(f.conclusions(), ["cancelled"]);
  }
});

test("R1-1 late captures retain advice and publish without optional lookups", async t => {
  const f = checkout(t, { details: true });
  f.config.policy.mode = "advisory";
  f.advance(1790);
  f.remote.files = f.remote.detail = () => { f.advance(11); failure(); };
  await f.tick();
  assert.equal(f.job().state, "success");
  assert.equal(f.job().violations, 1);
  assert.equal(f.count("usage"), 1);
  assert.equal(f.count("files") + f.count("detail"), 0);
  const report = f.calls.find(([key]) => key === "upsertComment")[3];
  assert.match(report, /Source lookup incomplete/);
  assert.match(report, /Details unavailable/);
  assert.match(report, /traces/);
  assert.equal(f.calls.find(([key]) => key === "finishCheck")[3], report);
});

test("R1-1 file pagination and sequential detail reads leave time for publication", async t => {
  for (const [remaining, listings] of [[125, 0], [206, 1]]) {
    const f = fixture(t, { openobserve: { details: true, streams: ["jobs_bucket", "jobs_count", "jobs_sum"] } });
    f.remote.result = id => async () => id === 51
      ? { ...summary(base), metrics: [{ name: "jobs", keys: [], kinds: ["histogram"], sets: 1 }] }
      : summary(head);
    f.advance(1800 - remaining);
    f.remote.files = () => { f.advance(84); return null; };
    const detail = f.remote.detail;
    f.remote.detail = () => { f.advance(14); return detail(); };
    f.remote.upsertComment = async (number, sha, report, beforeWrite) => {
      f.advance(90);
      await beforeWrite();
    };
    await f.tick();
    assert.equal(f.job().state, "success");
    assert.equal(f.count("files"), listings);
    assert.equal(f.count("detail"), 2);
    assert.match(f.calls.find(([key]) => key === "finishCheck")[3], /Details unavailable/);
  }
});

test("R2-1 optional reads leave time for another repository's next poll", async t => {
  const f = checkout(t, { details: true });
  f.config.policy.mode = "advisory";
  let now = f.job().queued;
  f.enqueue(10);
  f.db.exec(`UPDATE jobs SET repo=2, name='c/d', binding='other', queued=queued-1790000000,
    next=next+1000000, state='capture', check_id=71, base_run=51, head_run=52 WHERE number=10`);
  const checks = [];
  const other = { ...repo, id: 2, name: "c/d", binding: "other", policy: { mode: "enforce", blockRemovals: true },
    remote: { ...f.config.remote, finishCheck: (id, conclusion) => checks.push([id, conclusion]) } };
  const tick = createWorker(f.db, [f.config, other], () => now);
  f.remote.files = f.remote.detail = () => { now += 11_000_000; failure(); };
  await tick();
  now += 1_000_000;
  await tick();
  assert.equal(f.count("files") + f.count("detail"), 0);
  assert.deepEqual(f.conclusions(), ["success"]);
  assert.deepEqual(checks, [[71, "failure"]]);
  assert.equal(f.db.prepare("SELECT state FROM jobs WHERE repo=2").get().state, "failure");
});

test("R2-1 reserve both publications and the next ready poll before allowing an optional read", async t => {
  const poll = 15 * (1 + 2 + 6 + 1);
  const publish = 15 * 6;
  for (const [extra, details] of [[0, 0], [1, 1]]) {
    const f = checkout(t, { details: true });
    f.config.policy.mode = "advisory";
    f.enqueue(10);
    const remaining = 15 + publish + 1 + poll + publish + extra;
    f.db.prepare(`UPDATE jobs SET queued=queued-?, next=next+1000000,
      state='capture', check_id=71, base_run=51, head_run=52 WHERE number=10`).run((1800 - remaining) * 1_000_000);
    const detail = f.remote.detail;
    f.remote.detail = () => { f.advance(14); return detail(); };
    await f.tick();
    assert.equal(f.count("files"), 0);
    assert.equal(f.count("detail"), details);
    f.advance(publish + 1 + poll);
    f.remote.upsertComment = async (number, sha, report, beforeWrite) => {
      f.advance(publish);
      await beforeWrite();
    };
    await f.tick();
    assert.deepEqual(f.conclusions(), ["success", "success"]);
  }
});

test("R2-1 completed analyses and stopping retries leave optional reads available", async t => {
  const f = checkout(t, { details: true });
  f.enqueue(10);
  f.enqueue(11);
  f.db.exec(`UPDATE jobs SET queued=queued-1790000000 WHERE number>9;
    UPDATE jobs SET state='success', next=NULL WHERE number=10;
    UPDATE jobs SET state='stopping', next=next+1000000 WHERE number=11`);
  await f.tick();
  assert.equal(f.count("files"), 1);
  assert.equal(f.count("detail"), 1);
});

test("R5 discards stale, cross-installation and superseded work before dispatch or publication", async t => {
  for (const invalid of [
    { open: false }, { draft: true }, { sameRepo: false }, { branch: "other" },
    { base: head }, { head: base },
  ]) {
    const f = fixture(t);
    f.remote.pull = () => ({ ...current, ...invalid });
    await f.tick();
    assert.equal(f.job().state, "stale");
    assert.equal(f.count("startCheck"), 0);
  }
  const moved = fixture(t);
  moved.config.binding = "other-installation";
  moved.restart();
  await moved.tick();
  assert.equal(moved.job().state, "stale");
  assert.equal(moved.calls.length, 0);
  for (const step of ["startCheck", "dispatch", "result", "upsertComment"]) {
    const f = fixture(t);
    f.remote.pull = () => f.count(step) ? { ...current, head: base } : current;
    await f.tick();
    assert.equal(f.job().state, "stale");
    assert.deepEqual(f.conclusions(), ["cancelled"]);
    if (step === "startCheck") assert.equal(f.count("dispatch"), 0);
    if (step === "dispatch") assert.equal(f.count("dispatch"), 1);
    if (step !== "upsertComment") assert.equal(f.count("upsertComment"), 0);
  }
});

test("R5 mismatched, incomplete and failed inputs cannot pass or leak raw errors", async t => {
  for (const change of [
    { dispatch: () => 51 }, { result: () => async () => summary(base) }, { result: () => async () => ({ sha: head }) },
    { usage: failure }, { usage: () => undefined }, { upsertComment: failure }, { result: failure },
  ]) {
    const f = fixture(t, { openobserve: {} });
    Object.assign(f.remote, change);
    for (let i = 0; i < 5; i++) {
      await f.tick();
      f.advance(60);
    }
    assert.equal(f.job().state, "error");
    assert.equal(f.job().next, null);
    assert.doesNotMatch(JSON.stringify(f.job()), /PRIVATE/);
    assert.ok(f.count("usage") <= 1);
    assert.deepEqual(f.conclusions(), ["failure"]);
    if (!change.upsertComment) assert.equal(f.count("upsertComment"), 0);
  }
});

test("R5 a live GET interrupted by restart fails closed without repeating the request", async t => {
  const f = fixture(t, { openobserve: {} });
  f.db.exec("UPDATE jobs SET state='usage', check_id=42, base_run=51, head_run=52");
  f.restart();
  await f.tick();
  assert.equal(f.job().state, "error");
  assert.equal(f.count("usage"), 0);
  assert.deepEqual(f.conclusions(), ["failure"]);
});

test("R5 observes retry-after, bounds failed completion retries and expires stalled captures", async t => {
  const f = fixture(t);
  f.remote.result = () => { throw Object.assign(new Error("PRIVATE"), { retryAfterMs: 40_000 }); };
  f.remote.finishCheck = failure;
  await f.tick();
  const first = f.count("result");
  f.advance(39);
  await f.tick();
  assert.equal(f.count("result"), first);
  for (let i = 0; i < 8; i++) {
    f.advance(60);
    await f.tick();
  }
  assert.equal(f.job().state, "error");
  assert.equal(f.count("dispatch"), 2);
  assert.equal(f.count("finishCheck"), 3);
  assert.equal(f.job().next, null);
  const slow = fixture(t);
  slow.remote.result = () => null;
  await slow.tick();
  slow.advance(3600);
  await slow.tick();
  assert.equal(slow.job().state, "error");
  assert.deepEqual(slow.conclusions(), ["failure"]);
});

test("R5 overlapping ticks process at most four PRs and serialize each PR", async t => {
  const f = fixture(t);
  f.enqueue(9, "c".repeat(40));
  for (let n = 10; n <= 14; n++) f.enqueue(n);
  await Promise.all([f.tick(), f.tick()]);
  const starts = f.calls.filter(([name]) => name === "startCheck").map(([, job]) => job.number);
  assert.equal(starts.length, 4);
  assert.equal(new Set(starts).size, 4);
  await f.tick();
  assert.equal(f.db.prepare("SELECT count(*) n FROM jobs WHERE next IS NOT NULL").get().n, 0);
});

test("R5 backs off polling and downloads neither artifact until both runs succeed", async t => {
  const f = fixture(t);
  const downloads = [];
  let ready = false;
  f.remote.result = id => {
    if (id === 52 && !ready) return null;
    return async () => {
      downloads.push(id);
      return summary(id === 51 ? base : head);
    };
  };
  for (const [elapsed, delay] of [[0, 5], [30, 15], [120, 30]]) {
    f.advance(elapsed);
    await f.tick();
    const { next, updated } = f.job();
    assert.equal(next - updated, delay * 1_000_000);
    assert.deepEqual(downloads, []);
  }
  f.advance(30);
  ready = true;
  await f.tick();
  assert.deepEqual(downloads, [51, 52]);
  assert.deepEqual(f.conclusions(), ["success"]);
});

test("R1-3 a PR going stale or timing out during comment pagination prevents the write", async t => {
  for (const reason of ["stale", "timeout"]) {
    const f = fixture(t);
    let draft = false;
    let comments = 0;
    f.remote.pull = () => ({ ...current, draft });
    f.remote.upsertComment = async (number, sha, report, beforeWrite) => {
      draft = reason === "stale";
      f.advance(12);
      await beforeWrite?.();
      comments++;
    };
    f.advance(1790);
    await f.tick();
    assert.equal(comments, 0);
    assert.equal(f.job().commented, 0);
    assert.equal(f.job().reason, reason);
    assert.deepEqual(f.conclusions(), [draft ? "cancelled" : "failure"]);
  }
});

test("S1-3 recovers a lost check response on stale restart without creating a new check", async t => {
  const f = fixture(t);
  f.remote.startCheck = failure;
  f.remote.findActiveCheck = () => 89;
  await f.tick();
  f.restart();
  f.remote.pull = () => ({ ...current, open: false });
  f.remote.finishCheck = failure;
  f.advance(10);
  await f.tick();
  assert.equal(f.job().check_id, 89);
  f.restart();
  f.remote.finishCheck = () => {};
  f.advance(10);
  await f.tick();
  assert.equal(f.job().state, "stale");
  assert.equal(f.count("startCheck"), 1);
  assert.equal(f.count("findActiveCheck"), 1);
  assert.equal(f.count("dispatch"), 0);
  assert.deepEqual(f.conclusions(), ["cancelled", "cancelled"]);
});

test("S1-3 bounds active check recovery attempts and skips lookup for untouched jobs", async t => {
  for (const outcome of ["untouched", "missing", "unavailable"]) {
    const f = fixture(t);
    if (outcome !== "untouched") {
      f.remote.startCheck = failure;
      await f.tick();
    }
    f.remote.pull = () => ({ ...current, draft: true });
    if (outcome === "unavailable") f.remote.findActiveCheck = failure;
    for (let i = 0; i < 5; i++) {
      f.advance(30);
      await f.tick();
    }
    assert.equal(f.job().state, "stale");
    assert.equal(f.job().next, null);
    assert.equal(f.count("findActiveCheck"), { untouched: 0, missing: 1, unavailable: 3 }[outcome]);
    assert.equal(f.count("finishCheck"), 0);
    assert.equal(f.count("startCheck"), outcome === "untouched" ? 0 : 1);
  }
});
