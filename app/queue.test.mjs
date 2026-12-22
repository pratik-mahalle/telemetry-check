import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import test from "node:test";
import { openQueue, receive, prune } from "./queue.mjs";
import { createWorker } from "./worker.mjs";

const repo = { id: 17, name: "owner/repo", installationId: 3, branch: "main", binding: "first" };
const config = { secret: "fake-signing-key", repositories: [repo] };
const repository = { id: 17, full_name: "Owner/repo" };
const pr = {
  number: 2, state: "open", draft: false,
  base: { sha: "a".repeat(40), repo: repository, ref: "main" },
  head: { sha: "b".repeat(40), repo: repository },
};
const event = {
  action: "opened", number: 2, installation: { id: 3 }, repository, pull_request: pr,
};
const now = 1700000000000000;

function queue(t) {
  const db = openQueue(":memory:");
  t.after(() => db.close());
  return db;
}

function send(db, data = event, headers = {}, time = now) {
  const raw = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data, null, 2));
  const request = Readable.from([raw.subarray(0, 30), raw.subarray(30)]);
  request.headers = {
    "x-github-event": "pull_request",
    "x-github-delivery": randomUUID(),
    "x-hub-signature-256": "sha256=" + createHmac("sha256", config.secret).update(raw).digest("hex"),
    "content-type": "application/json; charset=utf-8",
    ...headers,
  };
  return receive(request, config, db, () => time);
}

test("R4 authenticates exact raw bytes, bounds input and rejects malformed requests", async t => {
  const db = queue(t);
  for (const signature of ["", "sha256=zz", "sha256=" + "0".repeat(64),
    "sha256=" + createHmac("sha256", config.secret).update(JSON.stringify(event)).digest("hex")]) {
    assert.equal(await send(db, event, { "x-hub-signature-256": signature }), 401);
  }
  assert.equal(await send(db, event, { "x-github-delivery": "x" }), 400);
  assert.equal(await send(db, event, { "content-type": "application/xml" }), 415);
  assert.equal(await send(db, Buffer.from("{")), 400);
  assert.equal(await send(db, Buffer.from([0xff])), 400);
  assert.equal(await send(db, Buffer.alloc(1024 * 1024 + 1)), 413);
  assert.equal(await send(db, event, { "content-length": "999999999" }), 413);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get().n, 0);
});

test("R4 ignores unsupported events, unconfigured identities, forks and unready PRs", async t => {
  const db = queue(t);
  assert.equal(await send(db, event, { "x-github-event": "workflow_run" }), 204);
  for (const changes of [
    { action: "closed" }, { number: 99 }, { number: "2" }, { installation: { id: 4 } },
    { repository: { ...repository, id: 11 } }, { repository: { ...repository, full_name: "X/Y" } },
  ]) assert.equal(await send(db, { ...event, ...changes }), 204);
  for (const changes of [
    { state: "closed" }, { draft: true }, { draft: undefined },
    { base: { ...pr.base, ref: "other" } }, { base: { ...pr.base, sha: "a".repeat(39) } },
    { base: { ...pr.base, repo: { ...repository, id: 21 } } },
    { head: { ...pr.head, repo: null } }, { head: { ...pr.head, sha: "NotASha" } },
    { head: { ...pr.head, repo: { ...repository, full_name: "fork/repo" } } },
    { head: { ...pr.head, repo: { ...repository, id: 23 } } },
  ]) assert.equal(await send(db, { ...event, pull_request: { ...pr, ...changes } }), 204);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get().n, 0);
});

test("R4 atomically queues a pair once, including on replay and after a failed write", async t => {
  const db = queue(t);
  const headers = { "x-github-delivery": randomUUID() };
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'disk'); END");
  await assert.rejects(send(db, event, headers), /disk/);
  db.exec("DROP TRIGGER broken");
  assert.equal(await send(db, { ...event, title: "private" }, headers), 202);
  assert.equal(await send(db, event, headers), 200);
  assert.equal(await send(db, event), 200);
  const jobs = db.prepare("SELECT * FROM jobs").all();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].head, pr.head.sha);
  assert.equal(jobs[0].binding, repo.binding);
  assert.equal(jobs[0].queued, now);
  assert.doesNotMatch(JSON.stringify(jobs), /private|fake-signing-key/);
});

test("R4/R5 bound the queue, preserve active work, expire history and allow redelivery after overload", async t => {
  const db = queue(t);
  const actions = ["opened", "reopened", "ready_for_review", "synchronize"];
  for (let number = 1; number <= 100; number++) {
    assert.equal(await send(db, {
      ...event, action: actions[number % 4], number, pull_request: { ...pr, number },
    }), 202);
  }
  const next = { ...event, number: 101, pull_request: { ...pr, number: 101 } };
  const headers = { "x-github-delivery": randomUUID() };
  assert.equal(await send(db, next, headers), 503);
  assert.equal(await send(db, event), 200);
  db.exec("UPDATE jobs SET next=NULL, state='success' WHERE number=1");
  assert.equal(await send(db, next, headers), 202);
  prune(db, now + 31 * 86400 * 1000000);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get().n, 100);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM deliveries").get().n, 0);
});

test("R4 a delayed event cannot duplicate the same revision already waiting behind another delivery", async t => {
  const db = queue(t);
  assert.equal(await send(db), 202);
  const head = { ...pr.head, sha: "c".repeat(40) };
  assert.equal(await send(db, { ...event, pull_request: { ...pr, head } }), 202);
  assert.equal(await send(db), 200);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get().n, 2);
});

test("R4/R5 reading operator history cannot block durable acceptance", async t => {
  const dir = mkdtempSync(join(tmpdir(), "telemetry-history-"));
  const path = join(dir, "jobs.sqlite");
  const db = openQueue(path);
  const history = new DatabaseSync(path, { readOnly: true });
  t.after(() => {
    history.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  history.exec("BEGIN");
  history.prepare("SELECT * FROM jobs").all();
  assert.equal(await send(db), 202);
  history.exec("COMMIT");
  assert.equal(history.prepare("SELECT COUNT(*) n FROM jobs").get().n, 1);
});

test("R1-1 ready_for_review queues once while the same revision is cancelling", async t => {
  const db = queue(t);
  let time = now;
  let draft = false;
  let starts = 0;
  const remote = {
    pull: () => ({ open: true, draft, sameRepo: true, branch: repo.branch, base: pr.base.sha, head: pr.head.sha }),
    startCheck() {
      draft = ++starts === 1;
      return starts;
    },
    finishCheck() { if (draft) throw new Error("Retry cancellation"); },
    dispatch: sha => sha === pr.base.sha ? 1 : 2,
    result: () => null,
  };
  const tick = createWorker(db, [{ ...repo, remote }], () => time);
  assert.equal(await send(db), 202);
  await tick();
  assert.equal(db.prepare("SELECT state FROM jobs").get().state, "stopping");
  draft = false;
  const ready = { ...event, action: "ready_for_review" };
  assert.equal(await send(db, ready), 202);
  assert.equal(await send(db, ready), 200);
  await tick();
  assert.equal(starts, 1);
  time += 10_000_000;
  await tick();
  await tick();
  assert.equal(starts, 2);
  assert.deepEqual(db.prepare("SELECT state FROM jobs ORDER BY id").all().map(row => row.state), ["stale", "capture"]);
});

function analysis(db) {
  const fresh = { open: true, draft: false, sameRepo: true, branch: repo.branch, base: pr.base.sha, head: pr.head.sha };
  const f = { time: now, fresh, starts: 0, runs: [], conclusions: [] };
  const remote = {
    pull: () => fresh,
    startCheck: () => ++f.starts,
    dispatch: sha => f.runs.push(sha),
    result: () => null,
    finishCheck: (id, conclusion) => f.conclusions.push(conclusion),
  };
  f.remote = remote;
  f.tick = createWorker(db, [{ ...repo, remote }], () => f.time);
  f.deliver = action => send(db, { ...event, action }, {}, f.time);
  return f;
}

for (const timing of ["same timestamp", "before deadline", "across deadline"]) {
  test("R2-1 rechecks a delayed PR response with a newer delivery " + timing, async t => {
    const db = queue(t);
    const f = analysis(db);
    const reading = Promise.withResolvers();
    const reply = Promise.withResolvers();
    f.remote.pull = () => {
      if (!f.starts) return f.fresh;
      reading.resolve();
      return reply.promise;
    };
    assert.equal(await f.deliver("opened"), 202);
    if (timing !== "same timestamp") f.time += 1799_000_000;
    const tick = f.tick();
    await reading.promise;
    assert.equal(await f.deliver("ready_for_review"), 200);
    f.remote.pull = () => f.fresh;
    if (timing === "across deadline") f.time += 2_000_000;
    reply.resolve({ ...f.fresh, draft: timing !== "across deadline" });
    await tick;
    await f.tick();
    assert.deepEqual(f.conclusions, []);
    assert.equal(f.starts, 1);
    assert.deepEqual(f.runs, [pr.base.sha, pr.head.sha]);
    assert.equal(db.prepare("SELECT count(*) n FROM jobs").get().n, 1);
    f.time += 1800_000_000;
    await f.tick();
    assert.deepEqual(f.conclusions, ["failure"]);
  });
}

test("R2-1 expired queued work cannot absorb a reopened delivery or block its successor", async t => {
  const db = queue(t);
  const f = analysis(db);
  assert.equal(await f.deliver("opened"), 202);
  f.time += 1801_000_000;
  assert.equal(await f.deliver("reopened"), 202);
  assert.equal(await f.deliver("reopened"), 200);
  await f.tick();
  assert.equal(f.starts, 0);
  await f.tick();
  assert.equal(f.starts, 1);
  assert.deepEqual(f.runs, [pr.base.sha, pr.head.sha]);
  assert.deepEqual(db.prepare("SELECT state FROM jobs ORDER BY id").all().map(row => row.state), ["error", "capture"]);
});

test("R2-1 an ordinary duplicate already covered by a fresh read cannot extend the deadline", async t => {
  const db = queue(t);
  const f = analysis(db);
  assert.equal(await f.deliver("opened"), 202);
  f.time += 100_000_000;
  assert.equal(await f.deliver("synchronize"), 200);
  await f.tick();
  f.time += 1700_000_000;
  await f.tick();
  assert.deepEqual(f.conclusions, ["failure"]);
  assert.equal(db.prepare("SELECT redelivery FROM jobs").get().redelivery, null);
});

test("R2-1 a separately queued successor takes priority over earlier coalesced requests", async t => {
  const db = queue(t);
  const f = analysis(db);
  assert.equal(await f.deliver("opened"), 202);
  f.time += 1799_000_000;
  assert.equal(await f.deliver("ready_for_review"), 200);
  f.time += 2_000_000;
  assert.equal(await f.deliver("reopened"), 202);
  await f.tick();
  await f.tick();
  assert.equal(f.starts, 1);
  assert.deepEqual(f.runs, [pr.base.sha, pr.head.sha]);
  assert.deepEqual(db.prepare("SELECT state FROM jobs ORDER BY id").all().map(row => row.state), ["error", "capture"]);
  assert.equal(db.prepare("SELECT redelivery FROM jobs WHERE next IS NULL").get().redelivery, null);
});
