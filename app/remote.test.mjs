import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import { createRemote } from "./remote.mjs";
import { zip } from "./test-support/zip.mjs";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const key = privateKey.export({ type: "pkcs8", format: "pem" });
const repo = { id: 7, name: "Org/Project", branch: "main", installationId: 42, botId: 11 };
const api = "https://api.github.com/repos/" + repo.name;
const base = "a".repeat(40);
const head = "b".repeat(40);
const repository = { id: 7, full_name: "org/project" };
const pull = {
  state: "open", draft: false, number: 9,
  base: { sha: base, ref: "main", repo: repository },
  head: { sha: head, repo: repository },
};
const access = { token: "secret", expires_at: "2099-01-01T00:00:00Z" };

function fixture(responses, config = repo) {
  const calls = [];
  const remote = createRemote({
    repo: config, appId: 3, privateKey: key,
    async fetchImpl(url, init) {
      const req = new Request(url, init);
      calls.push({ url: req.url, method: req.method, headers: req.headers, redirect: req.redirect,
        body: req.body && await req.json(), signal: init.signal });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response instanceof Response ? response : Response.json(response);
    },
  });
  return { remote, calls };
}

test("a short-lived signed App JWT gets a repository-scoped token for PR lookup and trusted dispatch", async () => {
  const { remote, calls } = fixture([access, pull, { workflow_run_id: 56 }]);
  assert.deepEqual(await remote.pull(9), { open: true, draft: false, base, head, branch: "main", sameRepo: true });
  assert.equal(await remote.dispatch(head), 56);
  assert.deepEqual(calls.map(c => [c.method, c.url]), [
    ["POST", "https://api.github.com/app/installations/42/access_tokens"],
    ["GET", api + "/pulls/9"],
    ["POST", api + "/actions/workflows/telemetry-capture.yml/dispatches"],
  ]);
  for (const call of calls) {
    assert.equal(call.redirect, "manual");
    assert.ok(call.signal instanceof AbortSignal);
    assert.equal(call.headers.get("x-github-api-version"), "2026-03-10");
  }
  const [auth, get, dispatch] = calls;
  const [header, payload, signature] = auth.headers.get("authorization").replace(/^Bearer /, "").split(".");
  assert.equal(JSON.parse(Buffer.from(header, "base64url")).alg, "RS256");
  const { iat, exp, iss } = JSON.parse(Buffer.from(payload, "base64url"));
  const now = Date.now() / 1000;
  assert.equal(String(iss), "3");
  assert.ok(iat < now && exp > now && exp <= now + 600);
  assert.ok(verify("RSA-SHA256", Buffer.from(header + "." + payload), publicKey, Buffer.from(signature, "base64url")));
  assert.deepEqual(auth.body, { repository_ids: [7] });
  assert.equal(get.headers.get("authorization"), "Bearer secret");
  assert.equal(dispatch.headers.get("authorization"), "Bearer secret");
  assert.deepEqual(dispatch.body, { ref: "main", inputs: { commit_sha: head } });
});

test("PR identity and state fail closed while changed branches, drafts, closed PRs and forks remain visible", async () => {
  const fork = { ...pull.head, repo: { id: 8, full_name: "Another/Project" } };
  const stale = { ...pull, draft: true, state: "closed", base: { ...pull.base, ref: "other" }, head: fork };
  assert.deepEqual(await fixture([access, stale]).remote.pull(9),
    { open: false, draft: true, base, head, branch: "other", sameRepo: false });
  for (const change of [
    { number: 10 }, { draft: null }, { state: "unknown" }, { head: { ...pull.head, sha: "short" } },
    { base: { ...pull.base, repo: { ...repository, id: 8 } } },
    { base: { ...pull.base, repo: { ...repository, full_name: "Another/Repo" } } },
  ]) {
    await assert.rejects(fixture([access, { ...pull, ...change }]).remote.pull(9));
  }
});

test("dispatch rejects malformed IDs and SHA before an unsafe path can be constructed", async () => {
  for (const id of [0, -1, "55", 1.2, Number.MAX_SAFE_INTEGER + 1, null]) {
    await assert.rejects(fixture([access, { workflow_run_id: id }]).remote.dispatch(base));
  }
  const { remote, calls } = fixture([]);
  await assert.rejects(remote.pull("../pulls/5"));
  await assert.rejects(remote.dispatch("main"));
  assert.equal(calls.length, 0);
});

test("GitHub errors never disclose keys, response bodies or locations, even on an ambiguous write", async () => {
  const location = "https://other.example/?token=secret";
  for (const response of [
    new Error(location), new Response("secret"), new Response("secret", { status: 500 }),
    new Response("secret", { status: 302, headers: { location } }),
  ]) {
    const { remote, calls } = fixture([access, response]);
    await assert.rejects(remote.dispatch(head), error => {
      assert.doesNotMatch(error.stack, /secret|other\.example|PRIVATE KEY/);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(calls.length, 2);
  }
  const limited = new Response("secret", { status: 429, headers: { "retry-after": "31" } });
  await assert.rejects(fixture([limited]).remote.pull(9), { retryAfterMs: 31000 });
});

test("a malformed renewal cannot extend a stale token and a revoked token is discarded", async () => {
  const stale = { token: "stale", expires_at: new Date(Date.now() + 30_000).toISOString() };
  const { remote, calls } = fixture([stale, pull, { ...access, token: "" }, access, pull,
    new Response(null, { status: 401 }), { ...access, token: "fresh" }, pull]);
  await remote.pull(9);
  await assert.rejects(remote.pull(9));
  await remote.pull(9);
  await assert.rejects(remote.pull(9));
  await remote.pull(9);
  assert.deepEqual(calls.filter(c => c.method === "GET").map(c => c.headers.get("authorization")),
    ["Bearer stale", "Bearer secret", "Bearer secret", "Bearer fresh"]);
});

const service = { ...repo, openobserve: {
  url: "https://o2.example", org: "ops", authorization: "Basic secret", streams: ["jobs"],
} };

test("live usage is opt-in and returns exact allowed stream counts from one organization GET", async () => {
  const disabled = fixture([]);
  assert.equal(await disabled.remote.usage(), undefined);
  assert.equal(disabled.calls.length, 0);
  const counts = { dashboards: 1, alerts: 0, slos: 3, pipelines: 0 };
  const { remote, calls } = fixture([{ metrics: { jobs: counts, jobs_sum: counts, private: counts } }], service);
  assert.deepEqual(await remote.usage(), new Map([["jobs", counts]]));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://o2.example/api/ops/metrics/usage");
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].headers.get("authorization"), "Basic secret");
  assert.equal(calls[0].redirect, "manual");
});

test("usage rejects redirects, invalid counts, invalid UTF-8 and oversized declared or streamed bodies", async () => {
  const valid = '{"metrics":{}}';
  for (const response of [
    new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" } }),
    new Response(valid, { headers: { "content-length": 8e6 } }),
    new Response(" ".repeat(4 * 1024 * 1024) + valid),
    new Response(Buffer.concat([Buffer.from('{"metrics":{"'), Buffer.from([255]),
      Buffer.from('":{"alerts":0,"slos":0,"dashboards":0,"pipelines":0}}}')])),
    { metrics: { jobs: { dashboards: 1.5, alerts: 0, slos: 3, pipelines: 0 } } },
  ]) {
    const { remote, calls } = fixture([response], service);
    await assert.rejects(remote.usage());
    assert.equal(calls.length, 1);
  }
});

test("R3 detail requests require explicit consent and one exact allowed stream", async () => {
  const live = { ...service.openobserve, streams: ["jobs:started"] };
  for (const openobserve of [undefined, live, { ...live, details: false }, { ...live, details: "true" }]) {
    const { remote, calls } = fixture([], { ...repo, openobserve });
    assert.equal(await remote.detail("jobs:started"), undefined);
    assert.equal(calls.length, 0);
  }
  const allowed = { ...repo, openobserve: { ...live, details: true } };
  const response = { dashboards: [], alerts: [], slos: [], pipelines: [], unparsed: 0 };
  const { remote, calls } = fixture([response, new Response("private", { status: 403 })], allowed);
  for (const name of ["jobs", "jobs:started_count", "../private"]) assert.equal(await remote.detail(name), undefined);
  assert.deepEqual(await remote.detail("jobs:started"), response);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://o2.example/api/ops/metrics/jobs%3Astarted/usage");
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].headers.get("authorization"), "Basic secret");
  assert.equal(calls[0].redirect, "manual");
  await assert.rejects(remote.detail("jobs:started"), { message: "Remote HTTP 403" });
});

test("R4 changed files use the installation token and discard incomplete or invalid listings", async () => {
  const marker = "SYNTHETIC_DIFF_PAYLOAD_74C8";
  const page = Array.from({ length: 100 }, (_, i) => ({ filename: "src/file" + i + ".js" }));
  const last = { filename: "src/jobs.js", status: "modified", patch: marker };
  const { remote, calls } = fixture([access, page, [last]]);
  await assert.rejects(remote.files("../other"));
  assert.equal(calls.length, 0);
  assert.deepEqual(await remote.files(9), [...page, last]);
  assert.deepEqual(calls.slice(1).map(c => [c.method, c.url, c.headers.get("authorization")]), [
    ["GET", api + "/pulls/9/files?per_page=100&page=1", "Bearer secret"],
    ["GET", api + "/pulls/9/files?per_page=100&page=2", "Bearer secret"],
  ]);
  const capped = fixture([access, page, page, page]);
  assert.equal(await capped.remote.files(9), null);
  assert.equal(capped.calls.length, 4);
  for (const response of [{ [marker]: true }, [...page, last], new Error(marker), new Response(marker)]) {
    await assert.rejects(fixture([access, page, response]).remote.files(9),
      error => !error.stack.includes(marker));
  }
});

test("R5 a denied optional OpenObserve lookup preserves the GitHub installation token", async () => {
  const openobserve = { ...service.openobserve, details: true };
  const { remote, calls } = fixture([access, pull, new Response(null, { status: 401 }), pull],
    { ...repo, openobserve });
  await remote.pull(9);
  await assert.rejects(remote.detail("jobs"), { message: "Remote HTTP 401" });
  await remote.pull(9);
  assert.equal(calls.filter(c => c.method === "POST").length, 1);
});

test("check creation recovers a lost response by App, commit and analysis and completes only that check", async () => {
  const analysis = { number: 9, base, head };
  const responses = [access, { check_runs: [], total_count: 0 }, new Error("lost")];
  const { remote, calls } = fixture(responses);
  await assert.rejects(remote.startCheck(analysis));
  const query = new URL(calls[1].url);
  assert.equal(query.pathname, "/repos/Org/Project/commits/" + head + "/check-runs");
  assert.equal(query.searchParams.get("app_id"), "3");
  assert.equal(query.searchParams.get("filter"), "all");
  const create = calls[2];
  assert.equal(create.method, "POST");
  assert.equal(create.url, api + "/check-runs");
  assert.equal(create.body.name, "OpenObserve telemetry");
  assert.equal(create.body.status, "in_progress");
  assert.equal(create.body.head_sha, head);
  assert.ok(create.body.external_id);
  const run = { ...create.body, id: 81, app: { id: 3 } };
  const foreign = { ...run, id: 82, app: { id: 4 } };
  responses.push(
    { check_runs: Array(100).fill(foreign), total_count: 102 },
    { check_runs: [{ ...run, id: 83, external_id: "another" }, run], total_count: 102 },
    { id: 81 },
  );
  assert.equal(await remote.startCheck(analysis), 81);
  await remote.finishCheck(81, "failure", "Fix cardinality");
  assert.deepEqual(calls.slice(3).map(c => c.method), ["GET", "GET", "PATCH"]);
  assert.equal(calls[5].url, api + "/check-runs/81");
  assert.equal(calls[5].body.status, "completed");
  assert.equal(calls[5].body.conclusion, "failure");
  assert.equal(calls[5].body.output.summary, "Fix cardinality");
});

test("reanalyzing the same commits starts a new check after success and retries reuse only the active one", async () => {
  const analysis = { number: 9, base, head };
  const responses = [access, { check_runs: [], total_count: 0 }, { id: 81 }];
  const { remote, calls } = fixture(responses);
  assert.equal(await remote.startCheck(analysis), 81);
  const prior = { ...calls[2].body, app: { id: 3 }, id: 81, status: "completed", conclusion: "success" };
  responses.push({ check_runs: [prior], total_count: 1 }, { id: 82 });
  assert.equal(await remote.startCheck(analysis), 82);
  assert.equal(calls[4].body.status, "in_progress");
  const active = { ...calls[4].body, app: { id: 3 }, id: 82 };
  responses.push({ check_runs: [prior, active], total_count: 2 });
  assert.equal(await remote.startCheck(analysis), 82);
  assert.equal(calls.length, 6);
});

test("another PR or base gets its own analysis and ambiguous completion fails", async () => {
  const empty = { check_runs: [], total_count: 0 };
  const { remote, calls } = fixture([access, empty, { id: 1 }, empty, { id: 2 }, empty, { id: 3 }, new Error("lost")]);
  for (const [number, sha, expected] of [[1, base, 1], [1, head, 2], [2, base, 3]]) {
    assert.equal(await remote.startCheck({ number, base: sha, head }), expected);
  }
  assert.equal(new Set(calls.filter(c => c.url === api + "/check-runs").map(c => c.body.external_id)).size, 3);
  await assert.rejects(remote.finishCheck(1, "success", "OK"));
  await assert.rejects(remote.finishCheck(1, "neutral", "Unexpected"));
  assert.equal(calls.length, 8);
});

test("stale-work recovery can find an active check after a lost reply without creating a missing one", async () => {
  const job = { number: 9, base, head };
  const responses = [access, { check_runs: [], total_count: 0 }, new Error("lost")];
  const { remote, calls } = fixture(responses);
  await assert.rejects(remote.startCheck(job));
  const active = { ...calls[2].body, id: 81, app: { id: 3 } };
  const done = { ...active, status: "completed" };
  responses.push({ check_runs: [active], total_count: 1 }, { check_runs: [done], total_count: 1 });
  assert.equal(await remote.findActiveCheck(job), 81);
  assert.equal(await remote.findActiveCheck(job), undefined);
  assert.deepEqual(calls.slice(3).map(call => call.method), ["GET", "GET"]);
});

test("only an exact bot-owned marker is updated after a lost comment response", async () => {
  const responses = [access, [], new Error("lost")];
  const { remote, calls } = fixture(responses);
  const guards = [];
  const beforeWrite = async () => guards.push(calls.length);
  await assert.rejects(remote.upsertComment(9, base, "Before", beforeWrite));
  const first = calls[2];
  assert.equal(first.url, api + "/issues/9/comments");
  assert.equal(first.method, "POST");
  assert.ok(first.body.body.includes(base));
  const owned = { ...first.body, id: 77, user: { id: 11 } };
  const foreign = { ...owned, id: 78, user: { id: 10 } };
  responses.push(Array(100).fill(foreign), [{ ...owned, id: 79, body: "Quote\n" + owned.body }, owned], { id: 77 });
  await remote.upsertComment(9, head, "After", beforeWrite);
  assert.deepEqual(guards, [2, 5]);
  assert.equal(new URL(calls[4].url).searchParams.get("page"), "2");
  assert.equal(calls[5].method, "PATCH");
  assert.equal(calls[5].url, api + "/issues/comments/77");
  assert.ok(calls[5].body.body.includes(head));
  assert.ok(calls[5].body.body.includes("After"));
});

test("comment creation and edits await a required freshness check after pagination and preserve cancellation", async () => {
  const page = Array(100).fill({ user: { id: 10 }, body: "skip" });
  const owned = { id: 77, user: { id: 11 }, body: "<!-- openobserve-telemetry -->\nBefore" };
  const stale = new Error("stale");
  for (const last of [[], [owned]]) {
    const { remote, calls } = fixture([access, page, last, { id: 77 }]);
    await assert.rejects(remote.upsertComment(9, head, "Test", async () => {
      await Promise.resolve();
      throw stale;
    }), error => error === stale);
    assert.deepEqual(calls.slice(1).map(c => c.method), ["GET", "GET"]);
  }
  const { remote, calls } = fixture([access, [], { id: 77 }]);
  await assert.rejects(remote.upsertComment(9, head, "Test"));
  assert.ok(calls.every(c => !c.url.endsWith("/comments")));
});

test("an incomplete or unbounded listing never creates a duplicate comment", async () => {
  const page = Array(100).fill({ user: { id: 10 }, body: "skip" });
  const { remote, calls } = fixture([access, ...Array(50).fill(page)]);
  await assert.rejects(remote.upsertComment(9, head, "Test", async () => {}));
  assert.ok(calls.length < 50);
  assert.ok(calls.slice(1).every(call => call.method === "GET"));
});

const run = {
  id: 56, event: "workflow_dispatch", run_attempt: 1, repository, head_branch: "main", head_sha: base,
  path: ".github/workflows/telemetry-capture.yml", status: "completed", conclusion: "success",
};
const summary = { version: 1, sha: head, bytes: 10, metrics: [{ name: "jobs", keys: [], kinds: ["gauge"], sets: 1 }] };
const raw = JSON.stringify(summary);
const archive = zip(raw);
const signed = "https://results01.blob.core.windows.net/artifact.zip?sig=secret";
const redirect = location => new Response(null, { status: 302, headers: { location } });
const metadata = data => ({
  id: 88, name: "telemetry", expired: false, size_in_bytes: data.length,
  digest: "sha256:" + createHash("sha256").update(data).digest("hex"),
  workflow_run: { id: 56, repository_id: 7, head_sha: base },
});
const listing = (...artifacts) => ({ total_count: artifacts.length, artifacts });

test("polling a completed run defers all artifact requests until the worker is ready", async () => {
  const pending = { ...run, status: "queued", conclusion: null };
  const { remote, calls } = fixture([access, pending, run, listing(metadata(archive)), redirect(signed), new Response(archive)]);
  assert.equal(await remote.result(56, base), null);
  const download = await remote.result(56, base);
  assert.equal(calls.length, 3);
  assert.deepEqual(await download(), summary);
  assert.deepEqual(calls.slice(1).map(c => c.url), [
    api + "/actions/runs/56", api + "/actions/runs/56", api + "/actions/runs/56/artifacts",
    api + "/actions/artifacts/88/zip", signed,
  ]);
  assert.equal(calls[4].headers.get("authorization"), "Bearer secret");
  assert.equal(calls[5].headers.has("authorization"), false);
  assert.equal(calls[5].redirect, "manual");
});

test("wrong run, repository, branch, attempt, base, workflow, event or failure stops before listing artifacts", async () => {
  for (const diff of [
    { id: 55 }, { repository: { ...repository, id: 8 } }, { head_branch: "pr" }, { run_attempt: 2 },
    { head_repository: { ...repository, id: 8 } },
    { head_sha: head }, { path: ".github/workflows/other.yml" }, { event: "pull_request" },
    { conclusion: "cancelled" }, { status: "unknown" },
  ]) {
    const { remote, calls } = fixture([access, { ...run, ...diff }]);
    await assert.rejects(remote.result(56, base));
    assert.equal(calls.length, 2);
  }
});

test("only one matching non-expired bounded artifact can reach the download step", async () => {
  const artifact = metadata(archive);
  const identity = artifact.workflow_run;
  const changes = [
    { name: "other" }, { expired: true }, { size_in_bytes: 6 * 1024 ** 2 }, { id: "../bad" },
    { workflow_run: { ...identity, id: 5 } }, { workflow_run: { ...identity, repository_id: 6 } },
    { workflow_run: { ...identity, head_repository_id: 8 } }, { workflow_run: { ...identity, head_branch: "other" } },
    { workflow_run: { ...identity, head_sha: head } }, { digest: null },
  ];
  for (const response of [listing(), listing(artifact, artifact), { ...listing(artifact), total_count: 2 },
    ...changes.map(diff => listing({ ...artifact, ...diff }))]) {
    const { remote, calls } = fixture([access, run, response]);
    const download = await remote.result(56, base);
    await assert.rejects(download);
    assert.equal(calls.length, 3);
  }
});

test("artifact downloads never follow unsafe URLs, a second redirect or a direct API body", async () => {
  for (const url of [
    "http://results01.blob.core.windows.net/x?sig=secret", "https://localhost/a?sig=secret",
    "https://results01.blob.core.windows.net.evil.example/z?sig=secret", signed.replace("https://", "https://user@"),
    signed.replace(".net/", ".net:444/"), "broken?sig=secret",
    signed.replace("sig=secret", "v=1"), signed.replace("secret", ""), signed.replace("secret", "%20"),
    signed + "&sig=second", "https://results-receiver.actions.githubusercontent.com/archive?sig=secret",
  ]) {
    const { remote, calls } = fixture([access, run, listing(metadata(archive)), redirect(url), new Response(archive)]);
    const download = await remote.result(56, base);
    await assert.rejects(download, error => !error.stack.includes("secret"));
    assert.equal(calls.length, 4);
  }
  for (const replies of [[new Response(archive)], [redirect(signed), redirect(signed)]]) {
    const { remote, calls } = fixture([access, run, listing(metadata(archive)), ...replies]);
    const download = await remote.result(56, base);
    await assert.rejects(download);
    assert.equal(calls.length, 3 + replies.length);
    if (replies[0].body) assert.equal(replies[0].bodyUsed, true);
  }
});

test("size, digest, ZIP entries, actual inflation, CRC and summary schema are verified in memory", async () => {
  const artifact = metadata(archive);
  const badCrc = Buffer.from(archive);
  const central = archive.readUInt32LE(archive.length - 6);
  badCrc.writeUInt32LE(0, central + 16);
  const extra = Buffer.from(archive);
  extra.writeUInt16LE(2, extra.length - 12);
  const wrongLength = zip(" ".repeat(4 * 1024 ** 2) + raw);
  const forged = Buffer.from(wrongLength);
  forged.writeUInt32LE(raw.length, forged.readUInt32LE(forged.length - 6) + 24);
  for (const [data, meta = metadata(data)] of [
    [archive, { ...artifact, size_in_bytes: archive.length - 1 }], [archive, { ...artifact, digest: "sha256:" + base + "0".repeat(24) }],
    [Buffer.from("secret")], [zip(raw, "../telemetry.json")], [zip(raw, "other.json")], [badCrc], [extra],
    [wrongLength], [forged], [zip("secret")], [zip(JSON.stringify({ ...summary, labels: "secret" }))],
  ]) {
    const { remote } = fixture([access, run, listing(meta), redirect(signed), new Response(data)]);
    const download = await remote.result(56, base);
    await assert.rejects(download, error => !error.stack.includes("secret"));
  }
});
