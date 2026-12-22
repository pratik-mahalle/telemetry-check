import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createApp } from "./server.mjs";

function request(server, method, url, body, secret) {
  const raw = Buffer.from(JSON.stringify(body ?? {}));
  const req = Readable.from([raw]);
  req.method = method;
  req.url = url;
  req.headers = {
    "x-github-event": "pull_request", "x-github-delivery": randomUUID(),
    "content-type": "application/json",
    "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(raw).digest("hex"),
  };
  return new Promise(resolve => {
    server.emit("request", req, { writeHead(status) { resolve(status); return this; }, end() {} });
  });
}

test("R4–6 signed webhook reaches the configured worker and publishes the policy decision", async t => {
  const dir = mkdtempSync(join(tmpdir(), "telemetry-http-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = { id: 5, name: "acme/a", installationId: 7, binding: "secret-binding", branch: "main",
    policy: { mode: "enforce", maxAddedSets: 0 } };
  const config = { repositories: [repo], path: join(dir, "jobs.sqlite"), secret: "private-key" };
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const repository = { id: repo.id, full_name: repo.name };
  const event = {
    action: "synchronize", number: 11, repository, installation: { id: 7 },
    pull_request: {
      number: 11, state: "open", draft: false,
      base: { repo: repository, ref: "main", sha: base }, head: { repo: repository, sha: head },
    },
  };
  const writes = [];
  const app = await createApp(config, {
    makeRemote: () => ({
      pull: () => ({ open: true, draft: false, sameRepo: true, branch: "main", base, head }),
      startCheck: () => 41,
      dispatch: sha => sha === base ? 1 : 2,
      result: id => async () => ({
        version: 1, sha: id === 1 ? base : head, bytes: 10,
        metrics: [{ name: "private_metric", keys: ["user"], sets: id, kinds: ["gauge"] }],
      }),
      async upsertComment(number, sha, report, beforeWrite) {
        await beforeWrite();
        writes.push([number, sha, report]);
      },
      finishCheck: (...args) => writes.push(args),
    }),
  });
  t.after(() => app.close());
  assert.equal(await request(app.server, "GET", "/healthz", {}, config.secret), 200);
  assert.equal(await request(app.server, "POST", "/other", event, config.secret), 404);
  assert.equal(await request(app.server, "POST", "/webhooks/github", event, config.secret), 202);
  assert.equal(writes.length, 0);
  await app.tick();
  assert.equal(writes.length, 2);
  const [[number, commit, comment], [check, result, report]] = writes;
  assert.deepEqual([number, commit, check, result], [11, head, 41, "failure"]);
  assert.match(comment, /private_metric/);
  assert.equal(comment, report);
  const history = spawnSync(process.execPath, ["server.mjs", "history"], {
    cwd: import.meta.dirname, env: { TELEMETRY_DB: config.path }, encoding: "utf8",
  });
  assert.equal(history.status, 0, history.stderr);
  assert.equal(JSON.parse(history.stdout).violations, 1);
  assert.doesNotMatch(history.stdout, /private|binding|user|report/);
});

test("R4 CLI fails closed without echoing credentials, paths or private bodies", () => {
  const result = spawnSync(process.execPath, ["server.mjs"], {
    cwd: import.meta.dirname, env: {
      GITHUB_APP_ID: "1", GITHUB_BOT_ID: "2", GITHUB_WEBHOOK_SECRET: "private-secret",
      GITHUB_PRIVATE_KEY_FILE: "/private-location/app.pem", TELEMETRY_DB: "/db.sqlite",
    }, encoding: "utf8", timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /configuration/);
  assert.doesNotMatch(result.stderr, /private|\.mjs:\d/);
});

test("R1-2 shutdown bounds the drain of an unfinished webhook", { timeout: 3000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "o2-"));
  const path = join(dir, "http.sock");
  const app = createApp({ path: ":memory:", repositories: [], secret: "test" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  app.server.listen(path);
  await once(app.server, "listening");
  const client = connect(path);
  t.after(() => client.destroy());
  const accepted = once(app.server, "request");
  client.write([
    "POST /webhooks/github HTTP/1.1", "Host: local", "Content-Length: 2",
    "Content-Type: application/json", "X-GitHub-Event: pull_request",
    "X-GitHub-Delivery: " + randomUUID(), "X-Hub-Signature-256: sha256=" + "0".repeat(64), "", "{",
  ].join("\r\n"));
  await accepted;
  await app.close();
  assert.equal(app.db.isOpen, false);
});
