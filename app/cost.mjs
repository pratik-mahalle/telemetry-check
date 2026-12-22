import { identifier, read, streams } from "../index.mjs";

const dayMs = 86_400_000;
const streamName = /^[a-z0-9_:]{1,512}$/;

function volumes(response, org, nowMs) {
  const { hits, total, from, size, is_partial, function_error = [] } = response;
  // The query requests one extra row so a full page can never pass as a complete export.
  if (is_partial !== false || !Array.isArray(hits) || total !== hits.length || from !== 0
      || !Number.isSafeInteger(size) || size <= total
      || !Array.isArray(function_error) || function_error.length
      || ["error", "errors", "code", "new_start_time", "new_end_time"].some(k => k in response)) return;

  const byStream = new Map();
  let start = Infinity;
  let end = -Infinity;
  for (const row of hits) {
    const { target_org, stream_name, year, month, day, usage_mb } = row;
    if (Object.keys(row).length !== 6 || target_org !== org
        || typeof stream_name !== "string" || !streamName.test(stream_name)
        || !Number.isFinite(usage_mb) || usage_mb <= 0) return;
    const date = new Date(Date.UTC(year, month - 1, day));
    if (year !== date.getUTCFullYear() || month !== date.getUTCMonth() + 1 || day !== date.getUTCDate()) return;
    const time = date.getTime();
    const daily = byStream.get(stream_name) ?? new Map();
    if (daily.has(time)) return;
    daily.set(time, usage_mb);
    byStream.set(stream_name, daily);
    start = Math.min(start, time);
    end = Math.max(end, time);
  }
  const today = Math.floor(nowMs / dayMs) * dayMs;
  if (end - start !== 6 * dayMs || ![dayMs, 2 * dayMs].includes(today - end)) return;
  const gb = new Map();
  for (const [name, daily] of byStream) {
    if (daily.size !== 7) continue;
    const bytes = [...daily.values()].reduce((sum, mb) => sum + mb, 0) * 2 ** 20;
    if (bytes <= Number.MAX_SAFE_INTEGER) gb.set(name, bytes / 1e9);
  }
  const iso = time => new Date(time).toISOString().slice(0, 10);
  return { gb, period: `${iso(start)} to ${iso(end)} UTC` };
}

// [strong] A failed or incomplete read never supplies a partial baseline.
export function readBaseline(path, org, nowMs) {
  try {
    return volumes(JSON.parse(read(path)), org, nowMs);
  } catch {
    return undefined;
  }
}

function changes(base, head, allowed) {
  const generated = new Set();
  function index({ metrics }) {
    const result = new Map();
    for (const metric of metrics) {
      result.set(metric.name, metric);
      for (const kind of metric.kinds) {
        for (const suffix of streams[kind]) if (suffix) generated.add(metric.name + suffix);
      }
    }
    return result;
  }
  const before = index(base);
  const after = index(head);
  const eligible = [];
  let unsupported = 0;
  let ambiguous = 0;
  const names = new Set([...before.keys(), ...after.keys()]);
  const byLabel = Map.groupBy(names, name => identifier(name));
  for (const name of [...names].sort()) {
    const a = before.get(name);
    const b = after.get(name);
    const same = a && b && a.kinds.length === b.kinds.length && a.kinds.every(k => b.kinds.includes(k));
    if (same && a.points === b.points) continue;
    if (!same || a.kinds.length !== 1 || !["sum", "gauge"].includes(a.kinds[0])
        || !allowed.has(name) || generated.has(name)) {
      unsupported++;
      continue;
    }
    const label = identifier(name);
    if (byLabel.get(label).length > 1) {
      ambiguous++;
      continue;
    }
    eligible.push({ name, label, from: a.points, to: b.points });
  }
  return { eligible, unsupported, ambiguous };
}

export function productionCost(base, head, live, nowMs) {
  if (!live?.cost) return "";
  if (base.version !== 2 || head.version !== 2) {
    return "Ingestion estimate unavailable. Both captures need v2 point counts.";
  }
  const { eligible, unsupported, ambiguous } = changes(base, head, new Set(live.streams));
  const changed = eligible.length + unsupported + ambiguous;
  if (!changed) return "";
  const { baselineFile, usdPerGB } = live.cost;
  const week = eligible.length ? readBaseline(baselineFile, live.org, nowMs) : undefined;
  const lines = [];
  let estimated = 0;
  for (const { name, label, from, to } of eligible) {
    const gb = week?.gb.get(name);
    if (!gb || !Number.isFinite(usdPerGB) || usdPerGB <= 0) continue;
    const delta = gb * (30 / 7) * ((to - from) / from) * usdPerGB;
    const amount = Math.abs(delta);
    if (!amount || amount > Number.MAX_SAFE_INTEGER / 100) continue;
    if (++estimated > 5) continue;
    const price = amount < 0.01 ? amount.toPrecision(3) : amount.toFixed(2);
    lines.push(`- ${label} **${delta > 0 ? "+" : "-"}$${price}** — ${from} → ${to} points, ${Number(gb.toPrecision(4))} GB ingested.`);
  }
  const coverage = [];
  if (estimated) {
    lines.unshift("**Estimated ingestion change (USD per 30 days)**");
    lines.push("", `Estimated ${estimated} of ${changed} volume or kind changes. ` +
      `Production week ${week.period} at $${usdPerGB}/GB. Assumes comparable workloads and constant bytes per point.`);
  }
  if (estimated > 5) coverage.push(`${estimated - 5} more estimates omitted.`);
  if (ambiguous) coverage.push(`${ambiguous} unavailable because redaction or truncation makes the stream names ambiguous.`);
  if (unsupported) coverage.push(`${unsupported} unavailable without a unique approved sum or gauge on both commits.`);
  const missing = eligible.length - estimated;
  if (missing) coverage.push(`${missing} unavailable. Check the rate and seven complete UTC days of usage.`);
  if (coverage.length) lines.push("Ingestion estimates — " + coverage.join(" "));
  return lines.join("\n");
}

function request([flag, org, ...names], nowMs) {
  const dedicated = names[0] === "--single-org-oss";
  if (dedicated) names.shift();
  if (flag !== "--org" || !org || !/^[a-zA-Z0-9_-]{1,512}$/.test(org)
      || !names.length || names.length > 500 || new Set(names).size !== names.length
      || !names.every(name => streamName.test(name))) return;
  const sql = `SELECT '${org}' AS target_org, stream_name, year, month, day, SUM(size) AS usage_mb ` +
    `FROM "usage" WHERE org_id = '${dedicated ? "" : org}' AND stream_type = 'metrics' AND event = 'Ingestion' AND unit = 'MB' ` +
    `AND stream_name IN ('${names.join("', '")}') GROUP BY stream_name, year, month, day`;
  const end_time = Math.floor(nowMs / dayMs) * dayMs * 1000;
  return { query: { sql, start_time: end_time - 7 * dayMs * 1000, end_time, from: 0, size: names.length * 7 + 1 } };
}

if (import.meta.main) {
  const body = request(process.argv.slice(2), Date.now());
  if (body) process.stdout.write(JSON.stringify(body) + "\n");
  else {
    console.error("Expected node cost.mjs --org ORG [--single-org-oss] STREAM [STREAM ...]");
    process.exitCode = 1;
  }
}
