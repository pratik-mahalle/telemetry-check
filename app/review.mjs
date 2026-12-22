import { identifier, isIdentifier, normalizeKey, normalizeMetric, streams } from "../index.mjs";

const instrument = /\b(?:(?:create_?|int64|float64|meter\.)(?:up_?down_?|observable_?)?(counter|gauge|histogram)|(?:counter|gauge|histogram)builder|opts::new)\s*\(\s*$/i;
const metricOptions = /\bnew\s+(?:[\w$]+\.)?(?:Counter|Gauge|Histogram|Summary)\s*\(\s*\{[^{};]*$/;
const positionalCount = /^\s*count\s*\(\s*(["'`])([\p{L}\p{N}_.:-]{1,512})\1\s*,\s*(["'`])([\p{L}\p{N}_.:-]{1,512})\3\s*\)\s*(?:;\s*)?$/u;
const pointWrite = /^([\w$]+)\.(\w+)\.dataPoints\s*(?:\.push\s*\(|=\s*(?:\[|[^;]*=>\s*\())\s*\{/;

function changes(base, head) {
  const found = [];
  for (const name of new Set([...base.keys(), ...head.keys()])) {
    const before = base.get(name);
    const after = head.get(name);
    const original = new Set(before?.keys);
    const current = new Set(after?.keys);
    const lost = after ? [...original.difference(current)].sort() : [];
    const ids = [...current.difference(original)].filter(isIdentifier).sort();
    const kind = before && after && new Set(before.kinds).symmetricDifference(new Set(after.kinds)).size > 0;
    const breaking = !after || kind || lost.length > 0;
    if (!breaking && !ids.length) continue;
    const growth = (after?.sets ?? 0) - (before?.sets ?? 0);
    const rank = ids.length && growth > 0 ? 0 : breaking ? 1 : 2;
    found.push({ name, before, after, lost, ids, kind, breaking, growth, rank });
  }
  return found.sort((a, b) => a.rank - b.rank || b.growth - a.growth || a.name.localeCompare(b.name, "en"));
}

function keys(names) {
  const visible = names.slice(0, 3).map(name => identifier(name));
  if (names.length > 3) visible.push(`${names.length - 3} more omitted`);
  return visible.join(", ");
}

function advice({ name, before, after, ids, lost, kind }) {
  const parts = [`- ${identifier(name)} —`];
  if (!after) parts.push("Removed from the capture. Restore the metric or migrate queries before removing it.");
  if (ids.length) {
    const ratio = before ? ` (${Number((after.sets / before.sets).toPrecision(3))}×)` : "";
    parts.push(`New ID-like ${ids.length === 1 ? "key" : "keys"} ${keys(ids)}. Observed sets ${before?.sets ?? 0} → ${after.sets}${ratio}.`,
      "If values are unbounded, keep individual IDs in traces and use a bounded tier where meaningful.");
  }
  if (lost.length) parts.push(`Lost ${keys(lost)}. Restore the labels or migrate filters and groupings first.`);
  if (kind) parts.push(`Kind changed from ${before.kinds.join(", ")} → ${after.kinds.join(", ")}. Check units and migrate aggregations first.`);
  return parts.join(" ");
}

function objects(heading, result) {
  const { dashboards, alerts, slos, pipelines, unparsed } = result;
  if (![dashboards, alerts, slos, pipelines].every(Array.isArray) || !Number.isSafeInteger(unparsed) || unparsed < 0) {
    throw new Error("Invalid usage detail");
  }
  const references = [];
  const order = (a, b) => a.text - b.text || a.line.localeCompare(b.line, "en");
  for (const [type, list, field] of [["Dashboard", dashboards, "title"], ["Alert", alerts, "name"]]) {
    for (const item of list) {
      const { id, folder_id, match } = item;
      const title = item[field];
      if (typeof id !== "string" || !/^[\w-]{1,80}$/.test(id) || typeof folder_id !== "string" ||
          typeof title !== "string" || (match !== undefined && match !== "text")) throw new Error("Invalid usage object");
      const safe = /^[\p{L}\p{N}][\p{L}\p{N} _()-]{0,79}$/u.test(title);
      const label = safe ? "`" + title + "`" : "(name withheld)";
      const evidence = match === "text" ? "text-only candidate" : "parsed reference";
      const reference = { text: Boolean(match), line: `  - ${type} ${label} · ${identifier(id)} · ${evidence}` };
      if (references.length === 3 && order(reference, references[2]) >= 0) continue;
      references.push(reference);
      references.sort(order);
      if (references.length > 3) references.pop();
    }
  }
  const notes = [];
  if (!references.length) notes.push("no visible dashboards or alerts");
  const omitted = dashboards.length + alerts.length - references.length;
  if (omitted) notes.push(`${omitted} more omitted`);
  if (unparsed) notes.push(`${unparsed} unparsed ${unparsed === 1 ? "query" : "queries"}`);
  const summary = notes.length ? " — " + notes.join(", ") : "";
  return [`- ${heading}${summary}`, ...references.map(r => r.line)];
}

// [strong] A failed scan discloses no fields from that response.
async function dependencies(items, { openobserve, remote }) {
  if (openobserve?.details !== true) return [];
  const allowed = new Set(openobserve.streams);
  const targets = new Map();
  let outside = false;
  for (const { name, before, after, breaking, kind } of items) {
    if (!breaking) continue;
    const reason = !after ? "metric removed" : kind ? "kind changed" : "labels lost";
    for (const suffix of before.kinds.flatMap(type => streams[type])) {
      const stream = name + suffix;
      if (!allowed.has(stream)) outside = true;
      else if (!targets.has(stream) || suffix) targets.set(stream, { name, suffix, reason });
    }
  }
  if (!targets.size && !outside) return [];
  const lines = ["", "### Possible impact on dashboards and alerts",
    "Inspect visible references before migrating. A stream match alone cannot establish label use or query failure.", ""];
  if (outside) lines.push("- Some affected streams are outside the allowlist.");
  if (targets.size > 5) lines.push(`- ${targets.size - 5} stream${targets.size === 6 ? "" : "s"} omitted by the lookup limit.`);
  for (const [stream, { name, suffix, reason }] of targets.entries().take(5)) {
    const label = identifier(name, suffix);
    try {
      lines.push(...objects(`${label} · ${reason}`, await remote.detail(stream)));
    } catch {
      lines.push(`- Details unavailable for ${label}. Remaining lookups skipped.`);
      break;
    }
  }
  return lines;
}

function sourcePath(path) {
  if (typeof path !== "string") throw new Error("Missing source path");
  if (!/\.(?:[cm]?[jt]sx?|go|rs|py|rb|java|kt|cs|cpp|cc|c|h|php|swift)$/i.test(path) ||
      /(?:^|\/)(?:__tests__|tests?|fixtures?|vendor|node_modules)\/|[._](?:test|spec)\./i.test(path)) return false;
  if (path.length > 200 || !path.split("/").every(part => /^[\w-][\w.-]*$/.test(part))) {
    throw new Error("Unsupported source path");
  }
  return true;
}

function* hunks(files) {
  if (!Array.isArray(files) || files.length > 300) throw new Error("Incomplete file list");
  let bytes = 1024 * 1024;
  let lines = 20_000;
  for (const { filename, status, previous_filename, patch, additions, deletions } of files) {
    const left = status === "renamed" ? previous_filename : filename;
    const oldSource = sourcePath(left);
    const newSource = sourcePath(filename);
    if (!oldSource && !newSource) continue;
    if (additions === 0 && deletions === 0 && !patch) continue;
    if (typeof patch !== "string" || !patch) throw new Error("Missing patch");
    bytes -= Buffer.byteLength(patch);
    if (bytes < 0) throw new Error("Large patch");
    const rows = patch.replace(/\n$/, "").split("\n", lines + 1);
    lines -= rows.length;
    if (lines < 0) throw new Error("Large patch");
    let added = 0;
    let removed = 0;
    let oldEnd = 0;
    let newEnd = 0;
    let i = 0;
    while (i < rows.length) {
      const header = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@/.exec(rows[i++]);
      if (!header) throw new Error("Invalid hunk");
      const [, from, oldCount, to, newCount] = header.map(n => Number(n ?? 1));
      const old = [];
      const current = [];
      while (i < rows.length && !rows[i].startsWith("@@")) {
        const row = rows[i++];
        if (row === "\\ No newline at end of file") continue;
        if (!/^[ +\-]/.test(row)) throw new Error("Invalid diff");
        const entry = { changed: row[0] !== " ", code: row.slice(1) };
        if (row[0] !== "+") old.push(entry);
        if (row[0] !== "-") current.push(entry);
        if (row[0] === "-") removed++;
        if (row[0] === "+") added++;
      }
      if (old.length !== oldCount || current.length !== newCount ||
          (old.length && (from <= oldEnd || status === "added")) ||
          (current.length && (to <= newEnd || status === "removed"))) throw new Error("Incomplete hunk");
      oldEnd = from + old.length - 1;
      newEnd = to + current.length - 1;
      if (oldSource) yield { side: "old", path: left, start: from, rows: old };
      if (newSource) yield { side: "new", path: filename, start: to, rows: current };
    }
    if ((additions !== undefined && additions !== added) || (deletions !== undefined && deletions !== removed)) {
      throw new Error("Incomplete patch");
    }
  }
}

function context(lead, rows, index) {
  return rows.slice(Math.max(0, index - 8), index).map(row => row.code.slice(-256)).concat(lead).join("\n");
}

function metricObject(lead, ending, rows, index) {
  const parent = context(lead, rows, index);
  if (metricOptions.test(parent) || /\bmetrics\.push\s*\(\s*\{[^{};]*$/.test(parent)) return true;
  const next = rows[index + 1]?.code.slice(0, 256) ?? "";
  const kind = /^\s*,\s*["']?(\w+)["']?\s*:\s*\{\s*["']?dataPoints["']?\s*:\s*\[/.exec(ending + "\n" + next);
  if (kind && Object.hasOwn(streams, kind[1])) return true;
  const assignment = /(?:^|\s)([\w$]+)\s*=\s*\{[^{};]*$/.exec(parent);
  const target = /^\s*([\w$]+)\.(\w+)\.dataPoints\s*=/.exec(next);
  return assignment && target && assignment[1] === target[1] && Object.hasOwn(streams, target[2]);
}

function metricLabels(lead, rows, index, path) {
  if (path.endsWith(".rs") && /^\s*&\[(?:[^\[\]()]*,)?\s*$/.test(lead)) return true;
  if (!/\blabelNames["']?\s*:\s*\[(?:[^\[\]()]*,)?\s*$/.test(lead)) return false;
  const options = metricOptions.exec(context(lead, rows, index))?.[0];
  return /[{,]\s*["']?name["']?\s*:\s*["'`]/.test(options);
}

// An unknown statement or scope boundary can rebind or shadow the receiver.
function receiverValue(rows, index, receiver, path, { start = Math.max(0, index - 8), point } = {}) {
  const python = /\.py$/i.test(path);
  const indent = python && /^\s*/.exec(rows[index].code)[0];
  for (let i = index - 1; i >= start; i--) {
    let line = rows[i].code.trim();
    if (!line) continue;
    if (python && /^\s*/.exec(rows[i].code)[0] !== indent) return;
    if (!python && !point && /^\}\)?;?$/.test(line)) {
      while (i > start && /^\s*[\w$]+\s*:[^;=]*$/.test(rows[i - 1].code)) i--;
      if (i === start || !/\{\s*$/.test(rows[i - 1].code)) return;
      line = rows[--i].code.trim() + line;
    }
    if (line.length > 512) return;
    const loop = /^for\s*\(\s*let\s+([\w$]+)\s*=\s*\d+\s*;\s*\1\s*<=?\s*[\w$.]+\s*;\s*\1\s*\+\+\s*\)\s*\{$/.exec(line);
    if (loop && loop[1] !== receiver) continue;
    if (/;.|=>\s*$/.test(line)) return;
    const assignment = /^(?:(const|let|var)\s+)?([\w$]+)\s*:?=(?!=|>)\s*(.+?)\s*;?$/.exec(line);
    if (assignment?.[2] === receiver) {
      if (!point || assignment[1] === "const") return assignment[3];
      return;
    }
    if (point) {
      if (pointWrite.test(line) || /^(?:attributes\s*:|\}\s*[\]),;]+$)/.test(line)) continue;
      if (assignment?.[1] !== "const" || /[{};]/.test(assignment[3])) return;
    } else {
      if (/^[\w$.]+\[[^\]=]+\]\s*=\s*[\w$.]+;?$/.test(line)) continue;
      if (/(?:^|[^=])=(?!=)|[{:]\s*$/.test(assignment?.[3] ?? line)) return;
      if (!assignment && !/^(?:new\s+)?[\w$.]+\s*\(.*\);?$/.test(line)) return;
    }
  }
}

function measurementOwner(rows, index, path) {
  const code = rows[index].code;
  const call = /^\s*([\w$]+)\.(add|record|observe)\s*\(/.exec(code);
  if (!call || /;./.test(code.trim())) return;
  const value = receiverValue(rows, index, call[1], path);
  const binding = /^([\w$.]+)\s*\(\s*(["'`])([\p{L}\p{N}_.:-]+)\2\s*(?:,[^;()]*)?\)$/u.exec(value);
  const kind = binding && instrument.exec(binding[1] + "(")?.[1]?.toLowerCase();
  if (!kind || (call[2] === "add") !== (kind === "counter")) return;
  return normalizeMetric(binding[3]);
}

function pointOwner(rows, index, offset, path) {
  if (offset > 256) return;
  const prefix = rows[index].code.slice(0, offset);
  const attribute = /["']?\battributes["']?\s*:\s*\[[^\]]*\bkey["']?\s*:\s*$/i.exec(prefix);
  if (!attribute) return;
  const start = Math.max(0, index - 8);
  let parent = prefix.slice(0, attribute.index).trim();
  while (!parent && index > start) {
    const line = rows[--index].code.trim();
    if (/[{};]/.test(line)) parent = line;
  }
  if (!parent.endsWith("{") || parent.length > 256) return;
  const write = pointWrite.exec(parent);
  if (!write) {
    const inline = /\bname["']?\s*:\s*(["'`])([\w.:-]+)\1\s*,\s*["']?(\w+)["']?\s*:\s*\{\s*["']?dataPoints["']?\s*:\s*\[\s*\{$/
      .exec((rows[index - 1]?.code.slice(-256) ?? "") + "\n" + parent);
    if (inline && Object.hasOwn(streams, inline[3])) return normalizeMetric(inline[2]);
    return;
  }
  if (write[0] !== parent || !Object.hasOwn(streams, write[2])) return;
  const expression = receiverValue(rows, index, write[1], path, { start, point: true });
  const found = /^(?:[\w$]+\.)*metrics\.find\(\s*metric\s*=>\s*metric\.name\s*={2,3}\s*(["'`])([\w.:-]+)\1\s*\)$/.exec(expression);
  const object = /^\{[^{};]*\bname["']?\s*:\s*(["'`])([\w.:-]+)\1\s*,?\s*\}$/.exec(expression);
  if (found || object) return normalizeMetric((found ?? object)[2]);
}

function literals(rows, index, path) {
  const { changed, code } = rows[index];
  const names = [];
  const labels = [];
  if (/^\s*\*|\\/.test(code)) return { changed, names, labels };
  const measurement = measurementOwner(rows, index, path);
  if (/\.[cm]?[jt]sx?$/i.test(path)) {
    const helper = positionalCount.exec(code);
    if (helper) return { changed, names, labels: [{ key: normalizeKey(helper[4]) }], helper: normalizeMetric(helper[2]) };
    const field = /^\s*[\w$]+\.(?:add|record|observe)\s*\(\s*[\w$.]+\s*,\s*\{\s*([\w$]+)\s*:/.exec(code);
    if (field && measurement) labels.push({ key: normalizeKey(field[1]), owner: measurement });
  }
  const prior = rows[index - 1]?.code.slice(-100) ?? "";
  let metricEnd;
  for (const match of code.matchAll(/\/\/|\/\*|#|"[^"]*"|'[^']*'|`[^`]*`/g)) {
    if (match[0].startsWith("/") || match[0] === "#") break;
    const literal = match[0].slice(1, -1);
    if (!/^[\p{L}\p{N}_.:-]{1,512}$/u.test(literal)) continue;
    const prefix = code.slice(Math.max(0, match.index - 100), match.index);
    const ending = code.slice(match.index + match[0].length, match.index + match[0].length + 100);
    const lead = prefix.trim() ? prefix : prior;
    const call = instrument.test(lead);
    if (call || /\bmetrics\.find\s*\([^;()]*\bmetric\.name\s*={2,3}\s*$/.test(lead)) {
      metricEnd = call ? match.index + match[0].length : undefined;
      names.push(normalizeMetric(literal));
    } else if (/(?:^|[{,])\s*["']?name["']?\s*:\s*$/.test(lead)) {
      if (metricObject(lead, ending, rows, index)) names.push(normalizeMetric(literal));
    } else {
      const field = /[{,]\s*$/.test(lead) && /^\s*:/.test(ending);
      const afterName = metricEnd && match.index - metricEnd <= 100 ? code.slice(metricEnd, match.index) : "";
      const argument = (field && /^\s*,\s*\{[^{};]*$/.test(afterName)) ||
        (/^\s*,\s*$/.test(afterName) && /^\s*[,)]/.test(ending));
      const array = /^\s*(?:,|\])/.test(ending) && metricLabels(lead, rows, index, path);
      const owner = measurement && (field || /\battribute\.String\(\s*$/.test(lead)) ?
        measurement : pointOwner(rows, index, match.index, path);
      if (argument || array || owner) labels.push({ key: normalizeKey(literal), owner });
    }
  }
  return { changed, names, labels, namespace: /\.namespace\(\s*\w+\s*\)/.test(code) };
}

function locations(files, items, known) {
  const targets = new Map(items.map(item => [item.name, item]));
  const suffixes = new Map();
  for (const item of items) {
    if (item.after || !item.name.includes("_")) continue;
    const suffix = item.name.slice(item.name.indexOf("_") + 1);
    if (!known.values().some(name => name !== item.name && name.endsWith("_" + suffix))) suffixes.set(suffix, item);
  }
  const best = new Map();
  for (const { side, path, start, rows } of hunks(files)) {
    const localCount = rows.some(row => /\b(?:function\s+count\s*\(|(?:const|let|var)\s+count\s*=)/.test(row.code));
    const tokens = rows.map((_, i) => literals(rows, i, path));
    for (const [i, row] of tokens.entries()) {
      if (!row.changed || (!row.names.length && !row.labels.length)) continue;
      if (row.helper && localCount) continue;
      const nearby = tokens.slice(Math.max(i - 8, 0), i + 9);
      const own = row.helper ? [row.helper] : row.names.concat(row.labels.map(l => l.owner).filter(Boolean));
      const names = new Set(own.length ? own : nearby.flatMap(t => t.names));
      if (names.size !== 1) continue;
      const [name] = names;
      let item = targets.get(name);
      if (!item && !known.has(name) && side === "old" && row.names.length) {
        const candidate = suffixes.get(name);
        if (candidate && nearby.some(t => t.changed && t.namespace) &&
            nearby.some(t => t.changed && t.labels.some(({ key }) => candidate.before.keys.includes(key)))) item = candidate;
      }
      if (!item) continue;
      const keys = side === "new" ? item.ids : item.lost;
      const label = row.labels.some(({ key }) => keys.includes(key));
      const declaration = row.names.length && (side === "old" ? !item.after : item.kind);
      if (!label && !declaration) continue;
      const score = (row.helper ? 0 : 3) + (label ? (side === "new" ? 2 : 1) : 0);
      const prev = best.get(item.name);
      if (!prev || score > prev.score) best.set(item.name, { side, path, line: start + i, score });
      if (prev?.score === score) prev.ambiguous = true;
    }
  }
  return best;
}

// The PR diff's old side starts at the merge base, which can differ from job.base. [strong]
async function sources({ remote, name }, job, items, known) {
  const links = new Map();
  try {
    const files = await remote.files(job.number);
    const repo = "https://github.com/" + name;
    for (const [metric, { side, path, line, ambiguous }] of locations(files, items, known)) {
      if (ambiguous) continue;
      const url = side === "new" ? `${repo}/blob/${job.head}/${path}#L${line}` : `${repo}/pull/${job.number}/files`;
      links.set(metric, `Likely source (${side} side) [\`${path}:${line}\`](${url}).`);
    }
    return links;
  } catch {
    return null;
  }
}

export async function review(base, head, repo, job) {
  const prior = new Map(base.metrics.map(m => [m.name, m]));
  const current = new Map(head.metrics.map(m => [m.name, m]));
  const all = changes(prior, current);
  if (!all.length) return "";
  const items = all.slice(0, 8);
  const links = await sources(repo, job, items, new Set([...prior.keys(), ...current.keys()]));
  const suggestions = items.map(item => {
    const source = links ? links.get(item.name) ?? "Source not identified." : "";
    return [advice(item), source].filter(Boolean).join(" ");
  });
  const impact = await dependencies(all, repo);
  if (!links) impact.unshift("- Source lookup incomplete or unavailable.");
  for (;;) {
    const lines = ["### Telemetry review", "", ...suggestions];
    const omitted = all.length - suggestions.length;
    if (omitted) lines.push(`- ${omitted} more metrics omitted.`);
    const text = [...lines, ...impact].join("\n");
    if (Buffer.byteLength(text) <= 10 * 1024) return text;
    if (suggestions.length) suggestions.pop();
    else impact.pop();
  }
}
