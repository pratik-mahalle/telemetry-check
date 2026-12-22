import { identifier, isIdentifier, matchedStreams, normalizeKey, render, streams } from "./index.mjs";

export const maxBytes = 64 * 1024 ** 2;
export const maxSummary = 4 * 1024 ** 2;
export const maxMetrics = 10_000;
export const maxPoints = 1_000_000;
const maxKeys = 256;

function check(valid) {
  if (!valid) throw new Error("Invalid telemetry summary or policy");
}

function fields(value, allowed) {
  check(value && typeof value === "object" && !Array.isArray(value));
  check(Object.keys(value).every(key => allowed.includes(key)));
}

function positive(n) {
  return Number.isSafeInteger(n) && n > 0;
}

function bounded(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 && [...value].length <= 512;
}

function unique(values, limit) {
  check(Array.isArray(values) && values.length <= limit && new Set(values).size === values.length);
}

export function validateSummary(data) {
  fields(data, ["version", "sha", "bytes", "metrics"]);
  check([1, 2].includes(data.version) && typeof data.sha === "string" && /^[a-f0-9]{40}$/.test(data.sha));
  check(positive(data.bytes) && data.bytes <= maxBytes);
  check(Array.isArray(data.metrics) && positive(data.metrics.length) && data.metrics.length <= maxMetrics);
  const names = new Set();
  const allowed = ["name", "keys", "kinds", "sets"];
  if (data.version === 2) allowed.push("points");
  let total = 0;
  for (const entry of data.metrics) {
    fields(entry, allowed);
    const { name, keys, kinds, sets, points } = entry;
    check(bounded(name) && /^[a-z0-9_:]+$/.test(name) && !names.has(name));
    names.add(name);
    unique(keys, maxKeys);
    check(keys.every(key => bounded(key) && normalizeKey(key) === key));
    unique(kinds, Object.keys(streams).length);
    check(kinds.length && kinds.every(kind => typeof kind === "string" && Object.hasOwn(streams, kind)));
    check(positive(sets));
    if (data.version === 2) check(positive(points) && sets <= points);
    total += data.version === 2 ? points : sets;
    check(total <= maxPoints);
  }
  check(Buffer.byteLength(JSON.stringify(data)) <= maxSummary);
  return data;
}

export function parseSummary(text) {
  check(Buffer.byteLength(text) <= maxSummary);
  return validateSummary(JSON.parse(text, (_, value, context) => {
    if (typeof value === "number") check(/^\d+$/.test(context.source));
    return value;
  }));
}

export function validatePolicy(policy) {
  fields(policy, ["mode", "maxAddedSets", "maxByteGrowthPercent", "blockRemovals", "blockReferencedRemovals", "pricing"]);
  if ("mode" in policy) check(["advisory", "enforce"].includes(policy.mode));
  if ("maxAddedSets" in policy) check(Number.isSafeInteger(policy.maxAddedSets) && policy.maxAddedSets >= 0);
  if ("maxByteGrowthPercent" in policy) {
    check(Number.isFinite(policy.maxByteGrowthPercent) && policy.maxByteGrowthPercent >= 0);
  }
  for (const key of ["blockRemovals", "blockReferencedRemovals"]) {
    if (key in policy) check(typeof policy[key] === "boolean");
  }
  if ("pricing" in policy) {
    fields(policy.pricing, ["monthlyCaptures", "usdPerGB"]);
    const { monthlyCaptures, usdPerGB } = policy.pricing;
    check(positive(monthlyCaptures) && Number.isFinite(usdPerGB) && usdPerGB >= 0);
  }
  return policy;
}

function inventory(data) {
  const { bytes, metrics } = validateSummary(data);
  return { bytes, metrics: new Map(metrics.map(({ name, keys, kinds, sets }) =>
    [name, { keys: new Set(keys), kinds: new Set(kinds), sets }])) };
}

function referenced(name, kinds, snapshot) {
  for (const [, counts] of matchedStreams(name, kinds, snapshot)) {
    if (Object.values(counts).some(n => n > 0)) return true;
  }
  return false;
}

function quantity(n, unit) {
  return `${n.toLocaleString("en-US")} ${unit}${n === 1 ? "" : "s"}`;
}

function monthly(before, after, { monthlyCaptures, usdPerGB }) {
  function estimate(bytes) {
    const cost = bytes / 1e9 * monthlyCaptures * usdPerGB;
    check(Number.isFinite(cost));
    return cost && cost < 0.01 ? cost.toPrecision(3) : cost.toFixed(2);
  }
  return `Monthly scenario (USD) ${estimate(before)} → ${estimate(after)} at ${quantity(monthlyCaptures, "capture")} × $${usdPerGB}/GB of compact JSON.`;
}

function limited(text) {
  const max = 48 * 1024;
  const suffix = "\n\nReport truncated. Policy covers all metrics.\n";
  if (Buffer.byteLength(text) <= max) return text;
  const bytes = Buffer.from(text);
  return bytes.toString("utf8", 0, bytes.lastIndexOf("\n", max - Buffer.byteLength(suffix))) + suffix;
}

export function evaluate(baseSummary, headSummary, snapshot, policy = {}, review = "") {
  validatePolicy(policy);
  if (policy.blockReferencedRemovals) check(snapshot instanceof Map);
  const base = inventory(baseSummary);
  const head = inventory(headSummary);
  const details = [];
  let violations = 0;
  function violation(message) {
    violations++;
    if (details.length < 20) details.push("- " + message);
  }
  const growth = 100 * (head.bytes - base.bytes) / base.bytes;
  if (policy.maxByteGrowthPercent !== undefined && growth > policy.maxByteGrowthPercent) {
    const rounded = Number(growth.toFixed(2));
    const shown = rounded > policy.maxByteGrowthPercent ? rounded : growth;
    violation(`Bytes grew ${shown}% (limit ${policy.maxByteGrowthPercent}%). Reduce export size or frequency.`);
  }
  for (const [name, current] of head.metrics) {
    const previous = base.metrics.get(name);
    const added = current.sets - (previous?.sets ?? 0);
    if (policy.maxAddedSets !== undefined && added > policy.maxAddedSets) {
      const key = [...current.keys].sort().find(k => isIdentifier(k) && !previous?.keys.has(k));
      const advice = key
        ? `Check ID-like key ${identifier(key)}. If unbounded, move it to traces.`
        : "Check whether the extra combinations are expected for this workload.";
      violation(`${identifier(name)} added ${quantity(added, "label set")} (limit ${policy.maxAddedSets}). ${advice}`);
    }
  }
  for (const [name, previous] of base.metrics) {
    const current = head.metrics.get(name);
    let reason;
    if (!current) reason = "removed";
    else if (!previous.keys.isSubsetOf(current.keys)) reason = "lost keys";
    else if (previous.kinds.symmetricDifference(current.kinds).size) reason = "changed kind";
    else continue;
    if (policy.blockRemovals || (policy.blockReferencedRemovals && referenced(name, previous.kinds, snapshot))) {
      violation(`${identifier(name)} ${reason}. Restore the instrumentation or migrate dependent queries first.`);
    }
  }
  if (violations > details.length) details.push(`- ${quantity(violations - details.length, "more violation")} (truncated).`);
  const mode = policy.mode ?? "advisory";
  const lines = [`**Telemetry policy (${mode})** — ${quantity(violations, "violation")}.`, ...details];
  if (review) lines.push("", review);
  if (policy.pricing) lines.push("", monthly(base.bytes, head.bytes, policy.pricing));
  lines.push("", render(base, head, snapshot));
  const conclusion = mode === "enforce" && violations ? "failure" : "success";
  return { markdown: limited(lines.join("\n")), conclusion, violations };
}

if (import.meta.main) {
  try {
    const body = Buffer.alloc(maxSummary);
    let size = 0;
    for await (const chunk of process.stdin) {
      check(size + chunk.length <= maxSummary);
      body.set(chunk, size);
      size += chunk.length;
    }
    const data = parseSummary(new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(0, size)));
    check(data.sha === process.argv[2]);
    process.stdout.write(JSON.stringify(data));
  } catch {
    console.error("Cannot verify capture output for this commit.");
    process.exitCode = 1;
  }
}
