import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { evaluate, parseSummary, validatePolicy } from "./policy.mjs";

const metric = { name: "duration", kinds: ["histogram"], keys: ["route"], sets: 2 };
const summary = (metrics, bytes = 100) => ({ version: 1, sha: "a".repeat(40), bytes, metrics });
const base = summary([metric]);
const usage = count => new Map([["duration_bucket", {
  dashboards: count, alerts: 0, slos: 0, pipelines: 0,
}]]);

test("accepts only bounded normalized summaries and unsigned integer tokens", () => {
  const parse = data => parseSummary(JSON.stringify(data));
  assert.deepEqual(parse(base), base);
  const unicode = summary([{ ...metric, keys: ["hôst", "counterⅠ"] }]);
  assert.deepEqual(parse(unicode), unicode);
  for (const bad of [
    null, {}, [], { ...base, secret: "PRIVATE" }, { ...base, version: 2 }, { ...base, sha: "F".repeat(40) },
    { ...base, sha: ["a".repeat(40)] }, { ...base, bytes: 0 }, { ...base, bytes: 64 * 1024 ** 2 + 1 },
    { ...base, bytes: JSON.rawJSON("1.0000000000000001") }, summary([]), summary([metric, metric]),
    summary([metric, { ...metric, name: "other", sets: 1_000_000 }]),
  ]) assert.throws(() => parse(bad));
  for (const bad of [
    { name: null }, { name: "UPPER" }, { name: "bad.name" }, { name: "a".repeat(513) },
    { name: "X\n## @team" }, { keys: [3] }, { keys: ["a", "a"] }, { keys: ["<script>"] },
    { keys: ["A"] }, { keys: [""] }, { kinds: [] }, { kinds: ["__proto__"] },
    { kinds: ["gauge", "gauge"] }, { kinds: [["sum"]] }, { sets: 0 }, { sets: 2.5 },
    { sets: 1_000_001 }, { values: ["PRIVATE"] },
  ]) assert.throws(() => evaluate(base, summary([{ ...metric, ...bad }])));
  assert.throws(() => parseSummary(JSON.stringify(base).padEnd(4 * 1024 ** 2 + 1)));
});

test("v2 requires a positive point count covering the sets and caps points across metrics", () => {
  const v2 = (...metrics) => ({ ...summary(metrics), version: 2 });
  const sample = { ...metric, points: 2 };
  const full = v2(sample, { ...metric, name: "other", points: 999_998 });
  const parse = data => parseSummary(JSON.stringify(data));
  assert.deepEqual(parse(full), full);
  assert.equal(evaluate(base, full).conclusion, "success");
  for (const points of [undefined, 0, -1, 1, 2.5, "2", JSON.rawJSON("2.0000000000000001")]) {
    assert.throws(() => parse(v2({ ...metric, points })));
  }
  for (const bad of [v2(sample, { ...metric, name: "other", points: 999_999 }),
    v2({ ...sample, value: "PRIVATE" }), summary([sample]), { ...full, version: 3 }]) {
    assert.throws(() => parse(bad));
  }
});

test("trusted upload filter reconstructs only a validated summary for the requested commit", () => {
  function filter(input) {
    return spawnSync(process.execPath, ["policy.mjs", base.sha], { input, cwd: import.meta.dirname, encoding: "utf8" });
  }
  const result = filter(JSON.stringify(base, null, 2));
  assert.equal(result.status, 0);
  assert.equal(result.stdout, JSON.stringify(base));
  for (const bad of ["PRIVATE", JSON.stringify({ ...base, sha: "b".repeat(40) }),
    JSON.stringify({ ...base, labels: ["PRIVATE"] }), JSON.stringify(base).padEnd(4 * 1024 ** 2 + 1)]) {
    const invalid = filter(bad);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.doesNotMatch(invalid.stderr, /PRIVATE|file:\/\//);
  }
});

test("policy rejects unknown fields, unsupported values and missing required usage", () => {
  validatePolicy({});
  for (const bad of [
    null, [], { unknown: 1 }, { mode: "strict" }, { maxAddedSets: -1 }, { maxAddedSets: 1.5 },
    { maxByteGrowthPercent: "0" }, { maxByteGrowthPercent: Infinity }, { blockRemovals: "false" },
    { blockReferencedRemovals: null }, { pricing: {} }, { pricing: { monthlyCaptures: 1, usdPerGB: -1 } },
    { pricing: { monthlyCaptures: 0, usdPerGB: 1 } }, { pricing: { monthlyCaptures: 1, usdPerGB: 1, add: 1 } },
  ]) assert.throws(() => validatePolicy(bad));
  assert.throws(() => evaluate(base, base, undefined, { blockReferencedRemovals: true }));
});

test("advisory reports growth with next steps, enforcement uses per-metric deltas and strict thresholds", () => {
  const head = summary([{ ...metric, sets: 4 }, { ...metric, name: "new", sets: 2 }], 110);
  const limits = { maxAddedSets: 2, maxByteGrowthPercent: 10 };
  const pass = evaluate(base, head, undefined, { ...limits, mode: "enforce" });
  assert.equal(pass.violations, 0);
  assert.equal(pass.conclusion, "success");
  const exceeded = { maxAddedSets: 1, maxByteGrowthPercent: 9.99 };
  const warn = evaluate(base, head, undefined, exceeded);
  assert.equal(warn.violations, 3);
  assert.equal(warn.conclusion, "success");
  assert.match(warn.markdown, /advisory/i);
  assert.match(warn.markdown, /3 violations\./);
  assert.match(warn.markdown, /limit|reduce/i);
  assert.doesNotMatch(warn.markdown, /USD|\$|unused/i);
  assert.equal(evaluate(base, head, undefined, { ...exceeded, mode: "enforce" }).conclusion, "failure");
});

test("singular counts and very small byte increases remain explicit", () => {
  const one = evaluate(base, summary([{ ...metric, sets: 3 }]), undefined, { maxAddedSets: 0 });
  assert.match(one.markdown, /1 violation\./);
  assert.match(one.markdown, /added 1 label set /);
  const tiny = evaluate(summary([metric], 10_000_000), summary([metric], 10_000_001), undefined, {
    maxByteGrowthPercent: 0,
  });
  assert.match(tiny.markdown, /0\.00001%/);
});

test("growth guidance distinguishes observed ID-like keys from bounded additions", () => {
  function growth(key) {
    const head = summary([{ ...metric, keys: ["route", key], sets: 4 }]);
    return evaluate(base, head, undefined, { maxAddedSets: 1 }).markdown;
  }
  for (const key of ["customer_id", "id", "order_uuid", "guid", "userid"]) {
    const report = growth(key);
    assert.match(report, /added 2 label sets .*ID-like/);
    assert.match(report, /traces|bounded/);
  }
  for (const key of ["reason", "valid", "grid"]) {
    const report = growth(key);
    assert.match(report, /added 2 label sets .*expected/);
    assert.doesNotMatch(report, /ID-like|replace IDs|unbounded IDs/i);
  }
});

test("review follows violations before compact JSON pricing and inventory without affecting enforcement", () => {
  const head = summary([{ ...metric, sets: 3 }]);
  const policy = { mode: "enforce", maxAddedSets: 0, pricing: { monthlyCaptures: 1000, usdPerGB: 2 } };
  const result = evaluate(base, head, undefined, policy, "Review findings");
  assert.equal(result.conclusion, "failure");
  assert.equal(result.violations, 1);
  assert.match(result.markdown, /added 1 label set.*Review findings.*scenario.*compact JSON.*## OpenObserve/is);
});

test("removing a key or metric, or changing kind, can block on visible existing-stream references", () => {
  for (const next of [{ keys: [] }, { name: "other" }, { kinds: ["gauge"] }]) {
    const head = summary([{ ...metric, ...next }]);
    assert.equal(evaluate(base, head).violations, 0);
    assert.equal(evaluate(base, head, undefined, { blockRemovals: true }).violations, 1);
    const policy = { blockReferencedRemovals: true };
    for (const counts of [new Map(), usage(0)]) {
      assert.equal(evaluate(base, head, counts, policy).violations, 0);
    }
    const blocked = evaluate(base, head, usage(2), policy);
    assert.equal(blocked.violations, 1);
    assert.match(blocked.markdown, /duration_bucket.*dashboards 2/);
    assert.match(blocked.markdown, /migrat|restore/i);
  }
  const added = summary([{ ...metric, keys: ["route", "extra"] }]);
  assert.equal(evaluate(base, added, usage(1), { blockRemovals: true }).violations, 0);
});

test("monthly scenario uses explicit decimal GB rates and capture frequency", () => {
  const report = evaluate(summary([metric], 1_000_000), summary([metric], 2_000_000), undefined, {
    pricing: { monthlyCaptures: 1_000, usdPerGB: 2.5 },
  });
  assert.match(report.markdown, /monthly.*2\.50.*5\.00/i);
  assert.match(report.markdown, /1,000 captures/);
});

test("checks every metric before bounding Markdown and never cuts a Unicode character", () => {
  const keys = Array.from({ length: 10 }, (_, i) => "𐐨".repeat(79) + i);
  const many = Array.from({ length: 300 }, (_, i) => ({ ...metric, name: "m" + i, keys }));
  const head = summary([...many, { ...metric, name: "z", sets: 3 }]);
  const result = evaluate(base, head, undefined, { maxAddedSets: 2, mode: "enforce" });
  assert.equal(result.violations, 1);
  assert.equal(result.conclusion, "failure");
  assert.match(result.markdown, /`z`/);
  assert.match(result.markdown, /truncated/i);
  assert.ok(Buffer.byteLength(result.markdown) <= 48 * 1024);
  assert.ok(result.markdown.isWellFormed());
  assert.doesNotMatch(result.markdown, /�/);
  assert.equal(evaluate(base, head, undefined, { maxAddedSets: 0 }).violations, 301);
  const some = evaluate(base, summary(many.slice(0, 21)), undefined, { maxAddedSets: 0 });
  assert.match(some.markdown, /1 more violation /);
});
