import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { capture, render, usage } from "./index.mjs";

const attr = (key, value) => ({ key, value: typeof value === "string" ? { stringValue: value } : value });
const metric = (name, kind = "gauge", ...dataPoints) => ({
  name,
  [kind]: { dataPoints: dataPoints.length ? dataPoints : [{ asInt: "1" }] },
});
const batch = (metrics, attributes = [], scope) => JSON.stringify({
  resourceMetrics: [{ resource: { attributes }, scopeMetrics: [{ scope, metrics }] }],
});
const counts = { dashboards: 2, alerts: 1, slos: 0, pipelines: 3 };
const snapshot = metrics => usage(JSON.stringify({ metrics }));

test("JSON Lines deduplicates reordered labels across repeated samples and includes resource and scope", () => {
  const labels = [attr("HTTP..Status", { intValue: "200" }), attr("ok", { boolValue: false })];
  const data = metric("HTTP..Requests:Total", "sum",
    { attributes: labels, asDouble: 1.2 },
    { attributes: labels.toReversed(), asDouble: 4, timeUnixNano: "120" },
    { attributes: [...labels, attr("ok", "true")], asDouble: 2 });
  const request = (host, name, version) => batch([data], [attr("Hôst", host)], { name, version });
  const lines = [request("a", "web", "1"), request("a", "web", "1"),
    request("b", "web", "1"), request("a", "api", "1"), request("a", "web", "2")];
  const result = capture(lines.join("\r\n") + "\n");
  assert.equal(result.bytes, Buffer.byteLength(lines.join("")));
  const observed = result.metrics.get("http_requests:total");
  assert.equal(observed.sets.size, 8);
  assert.equal(observed.points, 15);
  assert.deepEqual([...observed.keys].sort(), [
    "http__status", "hôst", "instrumentation_library_name", "instrumentation_library_version", "ok",
  ]);
});

test("sample counts follow normalized metric names independently of values, labels and batches", () => {
  const first = batch([metric("a.b", "sum"), metric("other"), metric("a_b", "sum", {}, {})]);
  const second = batch([metric("A-B", "sum", { asInt: "1000" })]);
  const { metrics } = capture(first + "\n" + second);
  assert.equal(metrics.get("a_b").points, 4);
  assert.equal(metrics.get("a_b").sets.size, 1);
  assert.equal(metrics.get("other").points, 1);
});

test("point labels override the resource independently for each sample", () => {
  const points = [{ attributes: [attr("Rate", { doubleValue: 0.25 })] }, { asInt: "1" }];
  const source = batch([metric("m", "gauge", ...points)], [attr("rate", "0.5")]);
  const pretty = JSON.stringify(JSON.parse(source), null, 2);
  const result = capture(pretty);
  assert.equal(result.bytes, Buffer.byteLength(source));
  assert.equal(result.metrics.get("m").sets.size, 2);
});

test("byte labels use decoded UTF-8 and invalid UTF-8 maps to empty text", () => {
  for (const [text, bytesValue, sets] of [
    ["YQ==", "YQ==", 2], ["a", "YQ==", 1], ["", "/w==", 1], ["", "_w", 1],
  ]) {
    const points = [text, { bytesValue }].map(value => ({ attributes: [attr("k", value)] }));
    const result = capture(batch([metric("m", "gauge", ...points)]));
    assert.equal(result.metrics.get("m").sets.size, sets);
  }
  assert.throws(() => capture(batch([metric("m")], [attr("k", { bytesValue: "?" })])));
});

test("double labels preserve signed zero and decimal notation against byte labels", () => {
  for (const [literal, text, sets] of [
    ["-0.0", "0", 2], ["-0.0", "-0", 1], ["1e-7", "1e-7", 2], ["1e-7", "0.0000001", 1],
    ["1e21", "1000000000000000000000", 1], ["5e-324", "0." + "0".repeat(323) + "5", 1],
  ]) {
    const points = [{ doubleValue: JSON.rawJSON(literal) }, { bytesValue: Buffer.from(text).toString("base64") }]
      .map(value => ({ attributes: [attr("k", value)] }));
    const result = capture(batch([metric("m", "gauge", ...points)]));
    assert.equal(result.metrics.get("m").sets.size, sets);
  }
});

test("Unicode numeric label characters retain their case", () => {
  const points = ["CounterⅠ", "Counterⅰ"].map(key => ({ attributes: [attr(key, "v")] }));
  const observed = capture(batch([metric("m", "gauge", ...points)])).metrics.get("m");
  assert.equal(observed.sets.size, 2);
  assert.deepEqual([...observed.keys], ["counterⅠ", "counterⅰ"]);
});

test("every batch, metric, point and scalar attribute must be usable", () => {
  const valid = batch([metric("ok")]);
  const bad = ["", "  ", "[]", "null", "{}", "not JSON", '{"resourceMetrics":[]}',
    valid + "\n{}", valid + "\nmalformed", batch([]), batch([metric(" ")]),
    batch([metric("ok"), { name: "missing" }]), batch([{ ...metric("m"), ...metric("m", "sum") }]),
    batch([{ name: "m", gauge: { dataPoints: [] } }]), batch([metric("m", "sum", null)]),
    batch([metric("m", "gauge", { attributes: {} })]), batch([metric("m")], [attr("", "a")]),
    batch([metric("m")], [attr("k", { boolValue: "false" })]),
    batch([metric("m")], [attr("k", { stringValue: "a", intValue: "1" })]),
    batch([metric("m")], [], { name: 42 })];
  for (const source of bad) assert.throws(() => capture(source));
});

test("the report identifies additions, removals, key changes, set growth and compact bytes", () => {
  const before = batch([metric("old"), metric("api", "sum", { attributes: [attr("region", "eu")] })]);
  const after = batch([metric("api", "sum", ...["x", "y"].map(id => ({ attributes: [attr("id", id)] }))),
    metric("new")]);
  const report = render(capture(before), capture(after));
  assert.match(report, /Added.*`new`/);
  assert.match(report, /Removed.*`old`/);
  assert.match(report, /Changed.*`api`.*1 → 2 \(\+1\)/);
  assert.match(report, /Added keys.*`id`/);
  assert.match(report, /Removed keys.*`region`/);
  assert.ok(report.includes(`${before.length} → ${after.length} (+${after.length - before.length})`));
  assert.match(report, /unknown.*no snapshot/i);
  assert.doesNotMatch(report, /unused/i);
});

test("unchanged names, keys and counts are explicit even when measurements change", () => {
  const before = capture(batch([metric("api"), metric("jobs")]));
  const after = capture(batch([metric("jobs"), metric("api", "gauge", { asInt: "10" })]));
  assert.match(render(before, after), /unchanged/i);
});

test("visible usage is joined by normalized name and individual stored streams", () => {
  const before = capture(batch([metric("keep")]));
  const after = capture(batch([metric("keep"), metric("Api.total", "sum"), metric("mem"),
    metric("latency", "histogram"), metric("size", "exponentialHistogram"), metric("wait", "summary")]));
  const visible = snapshot({
    api_total: counts, latency_bucket: counts, latency_count: counts, size_sum: counts,
    wait: counts, wait_count: counts, wait_sum: counts, latency: counts, wait_bucket: counts,
  });
  const report = render(before, after, visible);
  for (const name of ["api_total", "latency_bucket", "latency_count", "size_sum", "wait", "wait_count", "wait_sum"]) {
    assert.ok(report.includes("`" + name + "`"));
  }
  assert.equal(report.match(/dashboards 2, alerts 1, SLOs 0, pipelines 3/g)?.length, 7);
  assert.match(report, /unknown.*no match/i);
  assert.doesNotMatch(report, /wait_bucket|unused/i);
});

test("invalid usage is rejected even for names absent from the captures", () => {
  for (const bad of ["", "{}", "null", '{"metrics":[]}', '{"metrics":{"other":null}}',
    '{"metrics":{},"error":"unavailable"}']) {
    assert.throws(() => usage(bad));
  }
  for (const alerts of [null, undefined, "0", -1, 1.5, 2 ** 53]) {
    assert.throws(() => snapshot({ other: { ...counts, alerts } }));
  }
});

test("usage counts must be unsigned integer tokens before JSON rounding", () => {
  for (const literal of ["1.0000000000000001", "-1e-999", "1e0", "-0"]) {
    assert.throws(() => snapshot({ m: { ...counts, dashboards: JSON.rawJSON(literal) } }));
  }
});

test("unsafe text, attribute values and unrelated snapshot names stay private", () => {
  const before = capture(batch([metric("keep")]));
  const hostile = metric("::warning::[link](https://bad.example)\n<script>", "gauge", {
    attributes: [attr("host\n## `<img>", "PRIVATE_VALUE")], asInt: "9876543210",
  });
  const after = capture(batch([hostile, metric("__proto__"), metric("constructor")]));
  const report = render(before, after, snapshot({ PRIVATE_USAGE: counts }));
  assert.doesNotMatch(report, /PRIVATE|9876543210|::|https:\/\/|<|\]\(/);
  assert.match(report, /unknown/i);
});

test("summary length is bounded and omissions are explicit independent of input order", () => {
  const before = capture(batch([metric("keep")]));
  const many = Array.from({ length: 120 }, (_, i) => metric("a".repeat(200) + i));
  const report = render(before, capture(batch(many)));
  assert.equal(report, render(before, capture(batch(many.toReversed()))));
  assert.ok(Buffer.byteLength(report) < 1024 * 1024);
  assert.match(report, /truncated/i);
  assert.doesNotMatch(report, /a{150}/);
});

test("truncation preserves distinct histogram stream suffixes and flags omitted label keys", () => {
  const name = "http_".repeat(20);
  const attributes = Array.from({ length: 11 }, (_, i) => attr("k" + i, "value"));
  const before = capture(batch([metric(name, "gauge")]));
  const after = capture(batch([metric(name, "histogram", { attributes })]));
  const report = render(before, after, snapshot({ [name + "_sum"]: counts, [name + "_count"]: counts }));
  assert.match(report, /gauge → histogram/);
  assert.match(report, /_sum`.*dashboards/);
  assert.match(report, /_count`.*dashboards/);
  assert.match(report, /1 more \(truncated\)/);
});

test("Unicode identifier truncation keeps complete characters at both boundaries", () => {
  const left = "a".repeat(59) + "𐐀";
  const right = "𐐀" + "b".repeat(18);
  const before = capture(batch([metric("m")]));
  const after = capture(batch([metric("m")], [attr(left + "xxxxx" + right, "v"), attr(left + "x" + right, "v")]));
  const report = render(before, after);
  assert.ok(report.isWellFormed());
  assert.ok(report.includes((left + "…" + right).toLowerCase()));
  assert.ok(report.includes((left + "x" + right).toLowerCase()));
});

test("redacted histogram names keep matched stream suffixes and their separate counts", () => {
  const before = capture(batch([metric("db::duration", "histogram")]));
  const after = capture(batch([metric("other")]));
  const report = render(before, after, snapshot({
    "db::duration_bucket": counts, "db::duration_sum": { ...counts, dashboards: 4 },
  }));
  assert.match(report, /\[redacted\]_bucket.*dashboards 2/);
  assert.match(report, /\[redacted\]_sum.*dashboards 4/);
  assert.doesNotMatch(report, /::|duration|_count/);
});

function run(args, env = {}) {
  return spawnSync(process.execPath, ["index.mjs", ...args], {
    cwd: import.meta.dirname, encoding: "utf8", env, timeout: 5000,
  });
}

function workspace(t) {
  const directory = mkdtempSync(join(tmpdir(), "telemetry-check-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const paths = ["examples/base.json", "examples/head.json", "examples/usage.json"];

test("offline demo succeeds with growth and dependencies, and action appends the same report", t => {
  const cli = run(paths);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /1 → 2 \(\+1\)/);
  assert.match(cli.stdout, /dashboards 2/);
  const summary = join(workspace(t), "summary");
  writeFileSync(summary, "Earlier summary\n");
  const action = run([], {
    INPUT_BASE: paths[0], INPUT_HEAD: paths[1], INPUT_USAGE: paths[2], GITHUB_STEP_SUMMARY: summary,
  });
  assert.equal(action.status, 0, action.stderr);
  assert.equal(readFileSync(summary, "utf8"), "Earlier summary\n" + cli.stdout);
  const offline = run(paths.slice(0, 2));
  assert.equal(offline.status, 0);
  assert.match(offline.stdout, /unknown.*no snapshot/i);
});

test("invalid arguments, paths, captures, usage and summary writes fail without leaking data", t => {
  const dir = workspace(t);
  const file = join(dir, "PRIVATE_PATH");
  const large = join(dir, "large");
  const link = join(dir, "link");
  writeFileSync(file, '{"error":"PRIVATE_SERVER_MESSAGE"}');
  writeFileSync(large, batch([metric("ok")]).padEnd(4 * 1024 * 1024 + 1));
  symlinkSync(join(import.meta.dirname, paths[0]), link);
  for (const [args, env] of [
    [[], {}], [[paths[0]]], [[...paths, "extra"]], [["PRIVATE_MISSING", paths[1]]],
    [[dir, paths[1]]], [[link, paths[1]]], [[large, paths[1]]], [[paths[0], file]],
    [[paths[0], paths[1], file]],
    [[], { INPUT_BASE: paths[0], INPUT_HEAD: paths[1], GITHUB_STEP_SUMMARY: dir }],
  ]) {
    const result = run(args, env);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /base|head|usage|summary/i);
    assert.doesNotMatch(result.stderr, /PRIVATE|file:\/\/|\.mjs:\d+/);
  }
});

test("large shared attributes cannot amplify small captures past the expansion budget", () => {
  const points = Array.from({ length: 180 }, () => ({ asInt: "1" }));
  const input = batch([metric("large", "gauge", ...points)], [attr("large", "x".repeat(100000))]);
  assert.throws(() => capture(input));
});
