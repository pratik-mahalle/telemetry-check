import { isUtf8 } from "node:buffer";
import { appendFileSync, closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from "node:fs";

export const streams = {
  gauge: [""],
  sum: [""],
  histogram: ["_bucket", "_count", "_sum"],
  exponentialHistogram: ["_bucket", "_count", "_sum"],
  summary: ["", "_count", "_sum"],
};
const decimal = new Intl.NumberFormat("en-US", { useGrouping: false, maximumSignificantDigits: 21 });

function check(valid) {
  if (!valid) throw new Error("Invalid telemetry input");
}

function object(value) {
  check(value !== null && typeof value === "object" && !Array.isArray(value));
  return value;
}

function nonempty(values) {
  check(Array.isArray(values) && values.length);
  return values;
}

function scalar(value) {
  const fields = Object.keys(object(value));
  check(fields.length === 1);
  const raw = value[fields[0]];
  switch (fields[0]) {
    case "bytesValue": {
      check(typeof raw === "string");
      const encoded = raw.replaceAll("-", "+").replaceAll("_", "/");
      const bytes = Buffer.from(encoded, "base64");
      const padded = bytes.toString("base64");
      check(encoded === padded || encoded === padded.replace(/=+$/, ""));
      return isUtf8(bytes) ? bytes.toString("utf8") : "";
    }
    case "stringValue":
      check(typeof raw === "string");
      break;
    case "boolValue":
      check(typeof raw === "boolean");
      break;
    case "intValue":
      check(Number.isSafeInteger(raw) || (typeof raw === "string" && /^-?\d+$/.test(raw)));
      break;
    case "doubleValue":
      check(Number.isFinite(raw));
      return decimal.format(raw);
    default:
      throw new Error("Unsupported attribute");
  }
  return String(raw);
}

export function normalizeMetric(name) {
  return name.replace(/[^a-zA-Z0-9_:]+/g, "_").toLowerCase();
}

export function isIdentifier(key) {
  return /(?:^|_)(?:id|uuid|guid|(?:user|customer|request|session|trace|span|order)id)$/.test(key);
}

export function normalizeKey(key) {
  return key.replace(/[^\p{Lowercase}\p{Uppercase}\p{Number}]/gu, "_")
    .replace(/[\p{Uppercase}--\p{Number}]/gv, ch => [...ch.toLowerCase()][0]);
}

function labels(record, base) {
  const result = new Map(base);
  const { attributes = [] } = object(record);
  check(Array.isArray(attributes));
  for (const { key, value } of attributes) {
    check(typeof key === "string" && key.trim());
    result.set(normalizeKey(key), scalar(value));
  }
  return result;
}

function* batchMetrics(batch) {
  for (const { resource = {}, scopeMetrics } of nonempty(batch.resourceMetrics)) {
    const common = labels(resource);
    for (const { scope = {}, metrics } of nonempty(scopeMetrics)) {
      const base = new Map(common);
      for (const field of ["name", "version"]) {
        const value = object(scope)[field];
        if (value === undefined) continue;
        check(typeof value === "string");
        base.set("instrumentation_library_" + field, value);
      }
      for (const metric of nonempty(metrics)) yield { base, metric };
    }
  }
}

function requests(text) {
  try {
    return [JSON.parse(text)];
  } catch {
    return text.trim().split("\n").map(line => JSON.parse(line));
  }
}

export class Collector {
  metrics = new Map();
  bytes = 0;
  expanded = 0;
  points = 0;

  add(batch, maxExpanded = 16 * 1024 ** 2) {
    this.bytes += Buffer.byteLength(JSON.stringify(batch));
    for (const { base, metric } of batchMetrics(batch)) {
      check(typeof metric.name === "string" && metric.name.trim());
      const name = normalizeMetric(metric.name);
      const kinds = Object.keys(streams).filter(kind => Object.hasOwn(metric, kind));
      check(kinds.length === 1);
      const [kind] = kinds;
      const observed = this.metrics.get(name) ?? { kinds: new Set(), keys: new Set(), sets: new Set(), points: 0 };
      observed.kinds.add(kind);
      for (const point of nonempty(metric[kind].dataPoints)) {
        const values = labels(point, base);
        const keys = [...values.keys()].sort();
        const identity = JSON.stringify(keys.map(key => [key, values.get(key)]));
        // A single resource can be repeated across every point in a small file.
        this.expanded += Buffer.byteLength(identity);
        check(this.expanded <= maxExpanded);
        this.points++;
        observed.points++;
        observed.sets.add(identity);
        for (const key of keys) observed.keys.add(key);
      }
      this.metrics.set(name, observed);
    }
  }
}

export function capture(text) {
  const result = new Collector();
  for (const batch of requests(text)) result.add(batch);
  return { metrics: result.metrics, bytes: result.bytes };
}

export function usage(text) {
  const response = object(JSON.parse(text, (_, value, context) => {
    if (typeof value === "number") check(/^\d+$/.test(context.source));
    return value;
  }));
  check(Object.keys(response).length === 1);
  const entries = Object.entries(object(response.metrics));
  for (const [name, counts] of entries) {
    check(name.trim() && Object.keys(object(counts)).length === 4);
    for (const key of ["dashboards", "alerts", "slos", "pipelines"]) {
      check(Number.isSafeInteger(counts[key]));
    }
  }
  return new Map(entries);
}

function delta(before, after) {
  const change = after - before;
  return `${before} → ${after} (${change > 0 ? "+" : ""}${change})`;
}

export function identifier(name, suffix = "") {
  const label = (name.includes("::") ? "[redacted]" : name) + suffix;
  const chars = [...label];
  if (chars.length <= 80) return "`" + label + "`";
  return "`" + chars.slice(0, 60).join("") + "…" + chars.slice(-19).join("") + "` (truncated)";
}

function keyList(keys) {
  const names = [...keys].sort().slice(0, 10).map(key => identifier(key));
  if (keys.size > names.length) names.push(`${keys.size - names.length} more (truncated)`);
  return names.join(", ");
}

export function* matchedStreams(name, kinds, snapshot) {
  const suffixes = new Set([...kinds].flatMap(kind => streams[kind]));
  for (const suffix of [...suffixes].sort()) {
    const counts = snapshot.get(name + suffix);
    if (counts) yield [suffix, counts];
  }
}

function dependencies(name, kinds, snapshot) {
  if (!snapshot) return ["  - Usage unknown (no snapshot)."];
  const lines = [];
  for (const [suffix, counts] of matchedStreams(name, kinds, snapshot)) {
    const { dashboards, alerts, slos, pipelines } = counts;
    lines.push(`  - ${identifier(name, suffix)} — dashboards ${dashboards}, alerts ${alerts}, SLOs ${slos}, pipelines ${pipelines}`);
  }
  return lines.length ? lines : ["  - Usage unknown (no match)."];
}

function setCount({ sets }) {
  return typeof sets === "number" ? sets : sets.size;
}

function totalSets({ metrics }) {
  let count = 0;
  for (const metric of metrics.values()) count += setCount(metric);
  return count;
}

export function render(base, head, snapshot) {
  const names = new Set([...base.metrics.keys(), ...head.metrics.keys()]);
  const empty = { keys: new Set(), sets: new Set(), kinds: new Set() };
  const lines = [
    "## OpenObserve telemetry check", "",
    `- Metric names: ${delta(base.metrics.size, head.metrics.size)}`,
    `- Observed distinct label sets: ${delta(totalSets(base), totalSets(head))}`,
    `- Compact JSON bytes (UTF-8): ${delta(base.bytes, head.bytes)}`, "",
  ];
  let changed = 0;
  for (const name of [...names].sort()) {
    const a = base.metrics.get(name) ?? empty;
    const b = head.metrics.get(name) ?? empty;
    const added = b.keys.difference(a.keys);
    const removed = a.keys.difference(b.keys);
    const typeChange = a.kinds.symmetricDifference(b.kinds).size > 0;
    if (!added.size && !removed.size && !typeChange && setCount(a) === setCount(b)) continue;
    if (++changed > 50) continue;
    const status = a === empty ? "Added" : b === empty ? "Removed" : "Changed";
    lines.push(`- **${status}** ${identifier(name)} — sets ${delta(setCount(a), setCount(b))}`);
    if (status === "Changed" && typeChange) {
      lines.push(`  - Kind: ${[...a.kinds].sort().join(", ")} → ${[...b.kinds].sort().join(", ")}`);
    }
    if (added.size) lines.push("  - Added keys: " + keyList(added));
    if (removed.size) lines.push("  - Removed keys: " + keyList(removed));
    lines.push(...dependencies(name, a.kinds.union(b.kinds), snapshot));
  }
  if (!changed) lines.push("Metric names, kinds, label keys and observed set counts are unchanged.");
  if (changed > 50) lines.push(`\nReport truncated: ${changed - 50} more changed metrics.`);
  lines.push("",
    "Usage counts show possible dependencies visible to the snapshot caller. Missing streams have unknown usage. " +
      "Check queries before removing metrics or keys. A metric reference does not prove a label is queried.",
    "",
    "These observations describe the captures only.", "");
  return lines.join("\n");
}

export function read(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size > 0 && stat.size <= 4 * 1024 * 1024);
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const bytes = readSync(fd, data, offset, data.length - offset);
      if (!bytes) break;
      offset += bytes;
    }
    check(offset === stat.size);
    return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, offset));
  } finally {
    closeSync(fd);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const { INPUT_BASE, INPUT_HEAD, INPUT_USAGE, GITHUB_STEP_SUMMARY } = process.env;
  const inputs = args.length ? args : [INPUT_BASE, INPUT_HEAD, INPUT_USAGE || undefined];
  let problem = "Expected node index.mjs BASE HEAD [USAGE] or action inputs base and head.";
  try {
    const [base, head, snapshot] = inputs;
    check(base && head && inputs.length <= 3);
    problem = "Cannot read base. Check the file, size and OTLP metrics format.";
    const before = capture(read(base));
    problem = "Cannot read head. Check the file, size and OTLP metrics format.";
    const after = capture(read(head));
    problem = "Cannot read usage. Check the file, size and OpenObserve metrics usage counts.";
    const visible = snapshot === undefined ? undefined : usage(read(snapshot));
    problem = "Cannot create the telemetry summary.";
    const report = render(before, after, visible);
    problem = "Cannot write the telemetry summary. Check output permissions.";
    if (args.length) writeFileSync(1, report);
    if (!args.length || GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, report);
  } catch {
    console.error(problem);
    process.exitCode = 1;
  }
}
