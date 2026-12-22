import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { productionCost, readBaseline } from "./cost.mjs";

const dayMs = 86_400_000;
const now = Date.UTC(2028, 2, 4, 11);
const metric = (points, name = "jobs", ...kinds) =>
  ({ name, kinds: kinds.length ? kinds : ["sum"], keys: [], sets: 1, points });
const summary = (...metrics) => ({ version: 2, sha: "a".repeat(40), bytes: 100, metrics });
const base = summary(metric(10));
const head = summary(metric(15));
const rows = (stream_name = "jobs", mb = 1024) => Array.from({ length: 7 }, (_, i) => {
  const date = new Date(now - (7 - i) * dayMs);
  return { target_org: "default", stream_name, year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1, day: date.getUTCDate(), usage_mb: mb };
});
const response = hits => ({ hits, total: hits.length, from: 0, size: hits.length + 1, is_partial: false });

function baseline(t, streams = ["jobs"]) {
  const dir = mkdtempSync(join(tmpdir(), "telemetry-cost-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baselineFile = join(dir, "PRIVATE");
  const write = data => writeFileSync(baselineFile, typeof data === "string" ? data : JSON.stringify(data));
  write(response(streams.flatMap(name => rows(name))));
  return { live: { org: "default", streams, cost: { baselineFile, usdPerGB: 1 } }, write };
}

function unavailable(report) {
  assert.match(report, /unavailable|unknown|insufficient|unable/i);
  assert.doesNotMatch(report, /\$|PRIVATE|https?:|file:\/\//);
}

test("operator preflight reads complete streams only, using the same clock and org as the App", t => {
  const { live, write } = baseline(t);
  const { baselineFile } = live.cost;
  write(response([...rows("jobs"), ...rows("partial").slice(1)]));
  const week = readBaseline(baselineFile, "default", now);
  assert.deepEqual([...week.gb.keys()], ["jobs"]);
  assert.equal(readBaseline(baselineFile, "other", now), undefined);
  assert.equal(readBaseline(baselineFile, "default", now + dayMs * 2), undefined);
});

test("production change uses a full UTC week, decimal GB and point ratio, including decreases", t => {
  const { live, write } = baseline(t, ["jobs", "queue"]);
  const report = productionCost(summary(metric(10), metric(8, "queue", "gauge")),
    summary(metric(15), metric(2, "queue", "gauge")), live, now);
  assert.match(report, /USD per 30 days/);
  assert.match(report, /`jobs`.*\+\$16\.11/);
  assert.match(report, /10 → 15 points/);
  assert.match(report, /`queue`.*-\$24\.16/);
  assert.match(report, /7\.516.*GB/);
  assert.match(report, /2 of 2/);
  assert.match(report, /2028-02-26.*2028-03-03.*UTC/);
  assert.match(report, /\$1\/GB/);
  assert.match(report, /comparable workload.*bytes per point/i);
  write(response(rows("jobs", 0.5).reverse()));
  assert.match(productionCost(base, head, live, now + dayMs), /\+\$0\.00786/);
  unavailable(productionCost(base, head, live, now + 2 * dayMs));
  unavailable(productionCost(base, head, live, now - dayMs));
});

test("only changed point volume of the same approved single-kind stream supports projection", t => {
  const { live } = baseline(t);
  assert.equal(productionCost(base, head, undefined, now), "");
  assert.equal(productionCost(base, head, { streams: [] }, now), "");
  assert.equal(productionCost(base, base, live, now), "");
  const growth = { ...summary({ ...metric(10), keys: ["id"], sets: 8 }), bytes: 9999 };
  assert.equal(productionCost(base, growth, live, now), "");
  const old = { ...base, version: 1, metrics: [{ name: "jobs", keys: [], kinds: ["sum"], sets: 1 }] };
  unavailable(productionCost(old, head, live, now));
  unavailable(productionCost(base, old, live, now));
  unavailable(productionCost(base, head, { ...live, streams: ["jobs_total"] }, now));
  for (const change of [metric(15, "new"), metric(15, "jobs", "gauge"), metric(15, "jobs", "sum", "gauge")]) {
    unavailable(productionCost(base, summary(change), live, now));
    unavailable(productionCost(summary(change), base, live, now));
  }
  for (const kind of ["histogram", "exponentialHistogram", "summary"]) {
    unavailable(productionCost(summary(metric(10, "jobs", kind)), summary(metric(15, "jobs", kind)), live, now));
  }
});

test("generated streams can collide on either side even when the other metric is unchanged in volume", t => {
  const { live } = baseline(t, ["latency_sum", "latency_count", "latency_bucket"]);
  for (const kind of ["histogram", "exponentialHistogram", "summary"]) {
    const name = kind === "summary" ? "latency_count" : "latency_bucket";
    const a = summary(metric(5, name), metric(1, "latency", kind));
    const b = summary(metric(10, name));
    unavailable(productionCost(a, b, live, now));
    unavailable(productionCost(b, a, live, now));
  }
});

test("redacted and truncated names must stay distinct before baseline matching", t => {
  const long = middle => "a".repeat(60) + middle + "z".repeat(20);
  for (const pair of [["db::count", "app::count"], [long("one"), long("two")]]) {
    const names = [...pair, "jobs"];
    const { live, write } = baseline(t, names);
    const before = summary(...names.map(name => metric(10, name)));
    const after = summary(...names.map(name => metric(15, name)));
    for (const available of [names, [pair[0], "jobs"]]) {
      write(response(available.flatMap(name => rows(name))));
      const report = productionCost(before, after, live, now);
      assert.equal(report.match(/\+\$/g)?.length, 1);
      assert.match(report, /`jobs`.*\+\$16\.11/);
      assert.match(report, /1 of 3/);
      assert.match(report, /2 unavailable.*ambiguous/i);
      assert.doesNotMatch(report, /::|\[redacted\]|…|a{60}/);
    }
  }
});

test("a second captured name can make an approved display label ambiguous even when unchanged", t => {
  const { live } = baseline(t, ["db::count"]);
  const before = summary(metric(10, "db::count"), metric(1, "app::count"));
  const after = summary(metric(15, "db::count"), metric(1, "app::count"));
  unavailable(productionCost(before, after, live, now));
  assert.equal(productionCost(before, before, live, now), "");
});

test("invalid, partial, stale or cross-org responses and unsafe numbers cannot produce dollars", t => {
  const { live, write } = baseline(t);
  const hits = rows();
  for (const invalid of [{ is_partial: true }, { is_partial: undefined }, { total: 8 }, { from: 1 },
    { size: 5 }, { size: hits.length }, { size: undefined }, { function_error: ["PRIVATE"] },
    { error: "PRIVATE" }, { new_start_time: 1 }]) {
    write({ ...response(hits), ...invalid });
    unavailable(productionCost(base, head, live, now));
  }
  for (const bad of [[], rows("other"), hits.slice(1), [...hits, hits[0]], [hits[1], ...hits.slice(1)]]) {
    write(response(bad));
    unavailable(productionCost(base, head, live, now));
  }
  for (const bad of [{ target_org: "another" }, { target_org: "" }, { day: 30 }, { month: "2" },
    { usage_mb: -2 }, { usage_mb: 0 }, { usage_mb: "123" }, { usage_mb: 1e300 }, { user_email: "PRIVATE" }]) {
    write(response([{ ...hits[0], ...bad }, ...hits.slice(1)]));
    unavailable(productionCost(base, head, live, now));
  }
  write(response(hits));
  for (const usdPerGB of [Number.MAX_VALUE, Number.MAX_SAFE_INTEGER, 0, NaN]) {
    unavailable(productionCost(base, head, { ...live, cost: { ...live.cost, usdPerGB } }, now));
  }
});

test("bounded file failures withhold estimates and never leak paths or server errors", t => {
  const { live, write } = baseline(t);
  const { baselineFile } = live.cost;
  symlinkSync(baselineFile, baselineFile + ".link");
  for (const path of [baselineFile + ".missing", baselineFile + ".link", tmpdir()]) {
    unavailable(productionCost(base, head, { ...live, cost: { ...live.cost, baselineFile: path } }, now));
  }
  for (const content of ["PRIVATE", "null", "", JSON.stringify(response(rows())).padEnd(4 * 1024 ** 2 + 1)]) {
    write(content);
    unavailable(productionCost(base, head, live, now));
  }
});

test("five estimates are stable and incomplete streams get no share of another stream's baseline", t => {
  const names = Array.from({ length: 8 }, (_, i) => "stream_" + i + "_".repeat(500));
  const { live, write } = baseline(t, names);
  const before = summary(...names.map(name => metric(1, name)));
  const after = summary(...names.map(name => metric(2, name)));
  write(response(names.flatMap(name => rows(name)).slice(1)));
  const report = productionCost(before, after, live, now);
  assert.equal(report.match(/\+\$/g)?.length, 5);
  assert.doesNotMatch(report, /stream_0/);
  assert.match(report, /stream_1/);
  assert.match(report, /2 more|2 omitted/);
  assert.match(report, /1 .*unavailable|unavailable.*1 /i);
  assert.ok(Buffer.byteLength(report) <= 4096);
  assert.equal(productionCost(summary(...before.metrics.toReversed()), summary(...after.metrics.toReversed()), live, now), report);
});

function query(...args) {
  return spawnSync(process.execPath, ["cost.mjs", ...args], { cwd: import.meta.dirname, encoding: "utf8" });
}

test("operator export limits exact usage aggregates to explicit streams and prior complete UTC days", () => {
  const before = Math.floor(Date.now() / dayMs);
  const result = query("--org", "demo-01", "api:requests", "jobs");
  assert.equal(result.status, 0, result.stderr);
  const { query: { sql, start_time, end_time, from, size } } = JSON.parse(result.stdout);
  assert.ok([before, Math.floor(Date.now() / dayMs)].includes(end_time / (dayMs * 1000)));
  assert.equal(end_time - start_time, 7 * dayMs * 1000);
  assert.equal(from, 0);
  assert.equal(size, 15);
  assert.equal(sql, "SELECT 'demo-01' AS target_org, stream_name, year, month, day, SUM(size) AS usage_mb " +
    "FROM \"usage\" WHERE org_id = 'demo-01' AND stream_type = 'metrics' AND event = 'Ingestion' AND unit = 'MB' " +
    "AND stream_name IN ('api:requests', 'jobs') GROUP BY stream_name, year, month, day");
  const dedicated = query("--org", "demo-01", "--single-org-oss", "jobs");
  assert.match(JSON.parse(dedicated.stdout).query.sql, /'demo-01' AS target_org.*org_id = '' AND/);
});

test("operator cannot request unscoped usage or supply SQL", () => {
  for (const args of [[], ["--org", "demo"], ["--org", "demo", "--single-org-oss"],
    ["--org", "", "jobs"], ["--org", "PRIVATE'", "jobs"], ["--org", "demo", "jobs' OR PRIVATE"],
    ["--org", "demo", "jobs", "jobs"], ["--org", "demo", "jobs", "--all"],
    ["--org", "demo", ...Array.from({ length: 501 }, (_, i) => "m" + i)]]) {
    const result = query(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /PRIVATE|file:\/\//);
  }
});
