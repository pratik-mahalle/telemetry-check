import assert from "node:assert/strict";
import test from "node:test";
import { review } from "./review.mjs";

const job = { number: 17, base: "a".repeat(40), head: "b".repeat(40) };
const metric = (name, keys = [], sets = 1, kind = "sum") => ({ name, keys, sets, kinds: [kind] });
const prior = metric("checkout_requests", ["region"]);
const current = metric("checkout_requests", ["customer_id"], 4);
const empty = { dashboards: [], alerts: [], slos: [], pipelines: [], unparsed: 0 };
const dashboard = { id: "d-1", folder_id: "private", title: "Checkout health" };
const file = (patch, filename = "src/metrics.ts") => ({ filename, status: "modified", patch });

function check(before, after, { files = () => [], detail, openobserve } = {}) {
  const repo = { name: "demo/shop", remote: { files, detail }, openobserve };
  const base = { version: 1, sha: job.base, bytes: 10, metrics: before };
  const head = { version: 2, sha: job.head, bytes: 20, metrics: after.map(m => ({ ...m, points: m.sets })) };
  return review(base, head, repo, job);
}

test("R3 only disruptive changes to approved old streams can disclose dashboard and alert details", async () => {
  const calls = [];
  const detail = async stream => {
    calls.push(stream);
    return {
      ...empty, dashboards: [dashboard], alerts: [{ id: "a_2", folder_id: "private", name: "Slow checkout", match: "text" }],
      slos: [{ name: "private" }], pipelines: [{ name: "private" }], unparsed: 2,
    };
  };
  const old = [metric("latency", [], 1, "histogram"), prior, metric("gone", [], 1, "summary")];
  const next = [metric("latency"), current, metric("new", ["user_id"])];
  const streams = ["latency", "latency_bucket", "checkout_requests", "new", "gone_sum"];
  for (const details of [undefined, false, 1]) {
    const report = await check(old, next, { detail, openobserve: { streams, details } });
    assert.doesNotMatch(report, /Checkout health|Slow checkout/);
  }
  assert.deepEqual(calls, []);
  const report = await check(old, next, { detail, openobserve: { streams, details: true } });
  assert.deepEqual(calls.sort(), ["checkout_requests", "gone_sum", "latency_bucket"]);
  assert.match(report, /dashboard.*Checkout health.*d-1.*parsed/i);
  assert.match(report, /alert.*Slow checkout.*a_2.*text.only/i);
  assert.match(report, /2 unparsed/i);
  assert.match(report, /latency_bucket/);
  assert.match(report, /gone_sum/);
  assert.match(report, /visible|possible/i);
  assert.match(report, /outside|allowlist/i);
  assert.doesNotMatch(report, /private|will break/i);
});

test("R3 requests each stream once, sequentially, up to five, with visible omissions", async () => {
  const streams = ["a_bucket", "a_count", "a_sum", "b_bucket", "b_count", "b_sum"];
  const changes = [metric("a", [], 1, "exponentialHistogram"), metric("a_sum"), metric("b", [], 1, "histogram")];
  const calls = [];
  let active = 0;
  let concurrent = false;
  const report = await check(changes, [metric("other")], {
    openobserve: { streams, details: true },
    async detail(name) {
      calls.push(name);
      if (++active > 1) concurrent = true;
      await Promise.resolve();
      active--;
      return { ...empty, dashboards: ["e", "d", "c", "b", "a"].map(id => ({ ...dashboard, id })) };
    },
  });
  assert.equal(concurrent, false);
  assert.equal(calls.length, 5);
  assert.equal(new Set(calls).size, 5);
  assert.equal(report.match(/Checkout health/g).length, 15);
  assert.match(report, /2 more|2 omitted/);
  assert.match(report, /1 stream.*(omitted|limit)/);
});

test("R3 incomplete detail responses and read errors stop further requests without disclosing raw data", async () => {
  for (const value of [null, { dashboards: [dashboard] }, { ...empty, unparsed: -1 },
    { ...empty, dashboards: [{ ...dashboard, id: "@private" }] },
    { ...empty, dashboards: [{ ...dashboard, match: "unverified" }] }, new Error("private")]) {
    let calls = 0;
    const report = await check([prior, metric("other")], [current], {
      openobserve: { streams: ["checkout_requests", "other"], details: true },
      detail() {
        calls++;
        if (value instanceof Error) throw value;
        return value;
      },
    });
    assert.equal(calls, 1);
    assert.match(report, /unavailable|incomplete/i);
    assert.match(report, /migrate/i);
    assert.doesNotMatch(report, /private|Checkout health/);
  }
});

test("R3 unsafe approved titles are withheld while stable IDs remain actionable", async () => {
  for (const title of ["@private", "private\n::warning::", "[private](https://example.com)", "private\u202e"]) {
    const report = await check([prior], [current], {
      openobserve: { streams: ["checkout_requests"], details: true },
      detail: () => ({ ...empty, dashboards: [{ ...dashboard, title }] }),
    });
    assert.match(report, /d-1/);
    assert.doesNotMatch(report, /@|private|example|::|\u202e/);
  }
});

test("R3 parsed references survive the display cap and an invalid tail prevents partial disclosure", async () => {
  const dashboards = Array.from({ length: 100 }, (_, i) => ({ ...dashboard, id: "dash" + i, match: "text" }));
  const read = () => check([prior], [current], {
    openobserve: { streams: ["checkout_requests"], details: true },
    detail: () => ({ ...empty, dashboards, alerts: [{ id: "a", folder_id: "root", name: "Latency" }], unparsed: 100 }),
  });
  const report = await read();
  assert.match(report, /Latency.*parsed reference/);
  assert.match(report, /98 more omitted/);
  dashboards.reverse();
  assert.equal(await read(), report);
  dashboards.push({ ...dashboard, id: "bad id" });
  assert.doesNotMatch(await read(), /Checkout health|Latency/);
});

test("R1-3 dependency reads and evidence survive the independent source count and byte limits", async () => {
  const keys = ["a", "b", "c"].map(s => "ü".repeat(76) + s);
  const ids = keys.map(key => key + "_id");
  const older = Array.from({ length: 8 }, (_, i) => metric("a" + i, keys));
  const growing = older.map(({ name }) => metric(name, ids, 10));
  for (const [before, after] of [
    [[prior], growing],
    [[...older, prior], [metric("other")]],
    [[...older, prior], growing],
  ]) {
    const calls = [];
    const report = await check(before, after, {
      openobserve: { streams: [prior.name], details: true },
      detail(name) {
        calls.push(name);
        return { ...empty, dashboards: [dashboard] };
      },
    });
    assert.deepEqual(calls, [prior.name]);
    assert.match(report, /checkout_requests.*removed/i);
    assert.match(report, /Checkout health/);
    assert.match(report, /omitted|truncated/i);
    assert.ok(Buffer.byteLength(report) <= 10 * 1024);
  }
});

test("R1-4 redact histogram names but preserve the stream suffix for both references and errors", async () => {
  const name = "db::duration";
  const streams = ["_bucket", "_count", "_sum"].map(suffix => name + suffix);
  const calls = [];
  const report = await check([metric(name, [], 1, "histogram")], [metric("other")], {
    openobserve: { streams, details: true },
    detail(stream) {
      calls.push(stream);
      if (stream.endsWith("_sum")) throw new Error(name);
      return { ...empty, dashboards: [dashboard] };
    },
  });
  assert.deepEqual(calls, streams);
  assert.match(report, /\[redacted\]_bucket/);
  assert.match(report, /\[redacted\]_count/);
  assert.match(report, /unavailable.*\[redacted\]_sum/i);
  assert.doesNotMatch(report, /db::duration/);
});

test("R4 no advisory or file request for ordinary growth, unchanged metrics or bounded additions", async () => {
  const calls = [];
  const before = [metric("a"), metric("b"), metric("c", ["user_id"])];
  const after = [metric("a", ["reason"], 2), metric("b", [], 3), metric("c", ["user_id"]), metric("d", ["region"])];
  assert.equal(await check(before, after, { files: n => calls.push(n) }), "");
  assert.deepEqual(calls, []);
});

test("R4 link a new ID to a normalized changed literal on the exact head line and give both fixes", async () => {
  const calls = [];
  const report = await check([prior], [current], { files(number) {
    calls.push(number);
    return [file([
      "@@ -1 +1,2 @@", " run()", "+prepare()", "@@ -70,3 +71,3 @@ irrelevant",
      ' const counter = meter.createCounter("Checkout..Requests")',
      '-counter.add(1, {"region": "private"})',
      '+counter.add(1, {"Customer.Id": secret})',
      " done()",
    ].join("\n"))];
  } });
  assert.deepEqual(calls, [17]);
  assert.match(report, /customer_id/);
  assert.match(report, /1 → 4.*4×/);
  assert.match(report, /bounded.*tier/i);
  assert.match(report, /traces/i);
  assert.match(report, /region.*migrate/i);
  assert.ok(report.includes(`https://github.com/demo/shop/blob/${job.head}/src/metrics.ts#L72`));
  assert.doesNotMatch(report, /private|secret|meter|counter.add/);
});

test("R4 removed metric points to its old PR line and pre-rename path, never the current base SHA", async () => {
  const report = await check([prior], [metric("other")], { files: () => [{
    ...file('@@ -40,2 +40 @@\n context\n-meter.createCounter("checkout.requests")'),
    status: "renamed", previous_filename: "src/old.ts",
  }] });
  assert.match(report, /removed.*migrate/i);
  assert.match(report, /old side/i);
  assert.match(report, /src\/old.ts:41/);
  assert.match(report, /github.com\/demo\/shop\/pull\/17\/files/);
  assert.ok(!report.includes(job.base));
});

test("R4 changed kind and lost key point to the matching side only", async () => {
  const report = await check([prior, metric("latency")], [metric("checkout_requests"), metric("latency", [], 1, "histogram")], {
    files: () => [file([
      "@@ -8,3 +8,2 @@", ' const counter = meter.createCounter("checkout.requests")',
      '-counter.add(1, {"region": value})', " ", "@@ -27 +26 @@",
      '-meter.createCounter("latency")', '+meter.createHistogram("latency")',
    ].join("\n"))],
  });
  assert.match(report, /src\/metrics.ts:9/);
  assert.match(report, /#L26/);
  assert.match(report, /sum → histogram/);
  assert.match(report, /aggregat/i);
});

test("R4 missing, ambiguous, malformed and unrelated source cannot produce links or expose errors", async () => {
  const patch = '@@ -0,0 +1 @@\n+counter("checkout.requests", {"customer_id": "private"})';
  for (const result of [
    null, new Error("private"), [file(undefined)], [file(patch, "../private.ts")],
    [file(patch, "bad](private).ts")], [file(patch, "example.md")], [file(patch, "fixtures/private.ts")],
    [file(patch), file(patch, "other.rs")], [file(patch), file(undefined, "other.rs")],
    [file(patch.replace("+1", "+1,3"))], [file(patch.replace("checkout.requests", "other"))],
    [file(patch.replace("customer_id", "customer_id_backup"))], [file(patch.replace("+counter", "+//counter"))],
    [file('@@ -0,0 +1,2 @@\n+counter("checkout.requests")\n+counter("other", {"customer_id": "private"})')],
    [file('@@ -0,0 +1 @@\n+counter("checkout.requests")\n@@ -30,0 +32 @@\n+labels["customer_id"] = "private"')],
  ]) {
    const report = await check([prior, metric("other")], [current, metric("other")], {
      files() {
        if (result instanceof Error) throw result;
        return result;
      },
    });
    assert.doesNotMatch(report, /github\.com|private|https?:/);
    assert.match(report, /source.*(unavailable|uncertain|incomplete|identified)/i);
    assert.match(report, /traces/i);
  }
});

test("R4 distinguish instrumentation from quoted examples, generic fields and mismatched sides", async () => {
  const counter = 'count("checkout.requests", "customer_id")';
  const patch = code => '@@ -0,0 +1,' + code.split("\n").length + ' @@\n+' + code.replaceAll("\n", "\n+");
  for (const code of [
    "run() // " + counter, "log('" + counter + "')", "ac" + counter,
    'const person = {name:"checkout_requests", "customer_id": value}',
    'counter("checkout_requests")\nlogger.info("failed", "customer_id")',
    'counter("checkout_requests")\nuser.attributes = {"customer_id": value}',
    'counter("checkout_requests", {"status":"customer_id"})',
  ]) {
    const report = await check([prior], [current], { files: () => [file(patch(code))] });
    assert.doesNotMatch(report, /github\.com/, code);
  }
  for (const bad of [
    { ...file(patch(counter)), status: "removed" },
    { ...file(patch(counter)), additions: 2 },
    file(patch(counter) + "\n@@ -1 +1 @@\n-old()\n+new()"),
  ]) {
    const report = await check([prior], [current], { files: () => [bad] });
    assert.doesNotMatch(report, /github\.com/);
  }
  for (const code of [
    counter, 'new Counter({name:"checkout.requests", labelNames:["customer_id"]})',
    'name: "checkout.requests",\nsum: { dataPoints: [{\nattributes: [{ key: "customer_id", value }] }] }',
    'const m = metrics.find(metric => metric.name === "checkout.requests")\nm.sum.dataPoints.push({attributes:[{key:"customer_id",value}]})',
  ]) {
    const report = await check([prior], [current], { files: () => [file(patch(code))] });
    assert.match(report, /github\.com/, code);
  }
});

test("R1-2 only link label literals associated with the affected instrument", async () => {
  const inspect = (...lines) => check([prior], [current], { files: () => [file([
    `@@ -1 +1,${lines.length + 1} @@`,
    ' const requests = meter.createCounter("checkout.requests");',
    ...lines.map(line => "+" + line),
  ].join("\n"))] });
  for (const code of [
    'logger.info(customer["customer_id"])',
    'const id = headers["customer_id"]',
    'const payload = {key: "customer_id"}',
    'logger.info({attributes: [{key: "customer_id"}]})',
    'logger.info({labels: ["customer_id"]})',
    'const payload = {name:"checkout.requests", "customer_id": id}',
    'other.add(1, {"customer_id": id})',
    'other.add(1, {customer_id:id})',
    'requests.add(1, {[customer_id]: id})',
    'requests.add(1, {other: customer_id})',
    'other.record(1, {"customer_id": id})',
    'other.observe(1, {"customer_id": id})',
    'other.add(1, {key: "customer_id"})',
    'other.attributes["customer_id"] = id',
    'log("user", attribute.String("customer_id", id))',
  ]) {
    assert.doesNotMatch(await inspect(code), /github\.com/, code);
    const report = await inspect(code, 'requests.add(1, {"customer_id": id})');
    assert.match(report, /src\/metrics.ts:3/);
  }
});

test("R1-2 unquoted JavaScript object keys are literal when passed to the declared instrument", async () => {
  const patch = '@@ -1 +1,3 @@\n requests = meter.createCounter("checkout.requests")\n+id = headers["customer_id"]\n+requests.add(1,{customer_id:id})';
  const read = path => check([prior], [current], { files: () => [file(patch, path)] });
  assert.match(await read("meter.js"), /meter.js:3/);
  assert.match(await read("meter.ts"), /meter.ts:3/);
  assert.doesNotMatch(await read("meter.py"), /github\.com/);
  const unbound = patch.replace("requests = ", "").replace("requests.add", "counter.add");
  assert.doesNotMatch(await check([prior], [current], { files: () => [file(unbound)] }), /github\.com/);
});

test("R2-2 unrelated attribute arrays and conditional values cannot displace a changed label", async () => {
  const inspect = lines => check([prior], [current], { files: () => [file([
    `@@ -1 +1,${lines.length + 1} @@`,
    ' const requests = meter.createCounter("checkout.requests");',
    ...lines.map(line => "+" + line),
  ].join("\n"))] });
  for (const noise of [
    ['logger.info({', '  attributes: [{key: "customer_id", value: id}]', '})'],
    ['const points = sample.sum.dataPoints;', 'save({', '  attributes: [{key: "customer_id", value: id}]', '})'],
    ['requests.add(1, {"reason": condition ? "customer_id" : "region"})'],
    ['count("checkout.requests", {"reason": condition ? "customer_id" : "region"})'],
    ['count("checkout.requests", "customer_id" === value ? "reason" : "region")'],
    ['count("checkout.requests", pick(reason, "customer_id"))'],
    ['new Counter({name: "checkout.requests", labelNames: [condition ? "customer_id" : "region"]})'],
  ]) {
    assert.doesNotMatch(await inspect(noise), /github\.com/);
    const report = await inspect([...noise, 'requests.add(1, {"reason": key, "customer_id": id})']);
    assert.ok(report.includes("#L" + (noise.length + 2)), report);
  }
});

test("R3-1 generic names and label arrays cannot borrow a nearby metric declaration", async () => {
  for (const noise of [
    'logger.info({name:"checkout.requests"})',
    'const item = {name:"checkout.requests", labelNames:["customer_id"]}',
    'const name = "checkout.requests"',
    'emit(metric.name === "checkout.requests")',
  ]) {
    const inspect = extra => check([prior], [metric("other")], { files: () => [file([
      `@@ -1,${extra.length + 2} +1 @@`, ' const counter = meter.createCounter("other")',
      "-" + noise, ...extra,
    ].join("\n"))] });
    assert.doesNotMatch(await inspect([]), /github\.com/);
    assert.match(await inspect(['-meter.createCounter("checkout.requests")']), /src\/metrics.ts:3/);
  }
  for (const noise of [
    ['logger.info({labelNames:["customer_id"]})'],
    ['new Counter({labelNames:["customer_id"]})'],
    ['const options = {', '  labelNames:["customer_id"]', '}'],
    ['log({name:"some.other.metric", labelNames:["customer_id"]})'],
  ]) {
    const inspect = extra => check([prior], [current], { files: () => [file([
      `@@ -1 +1,${noise.length + extra.length + 1} @@`,
      ' const requests = meter.createCounter("checkout.requests")',
      ...noise.map(line => "+" + line), ...extra,
    ].join("\n"))] });
    assert.doesNotMatch(await inspect([]), /github\.com/);
    const report = await inspect(['+requests.add(1, {"customer_id": id})']);
    assert.ok(report.includes("#L" + (noise.length + 2)), report);
  }
  const metadata = '@@ -1 +1,2 @@\n meter.counter("checkout.requests")\n+let info = json!({"labelNames":["customer_id"]});';
  assert.doesNotMatch(await check([prior], [current], { files: () => [file(metadata, "metrics.rs")] }), /github\.com/);
  const options = '@@ -1,3 +1,4 @@\n const requests = new Counter({\n   name:"checkout.requests",\n+  labelNames:["customer_id"]\n })';
  assert.match(await check([prior], [current], { files: () => [file(options)] }), /src\/metrics.ts:3/);
});

test("R4-1 generic functions and collection methods cannot identify a removed metric", async () => {
  const removed = (name, code) => file("@@ -5 +4,0 @@\n-" + code, name);
  for (const call of [
    "console.count", "items.count", "collections.Counter", "Counter", "func.count", "count",
    "record", "audit.record", "counter", "summary", "histogram", "gauge", "metric",
  ]) {
    const noise = removed("src/debug.py", `${call}("checkout.requests")`);
    for (const literal of [false, true]) {
      const instrument = removed("src/reporting.ts", `meter.createCounter(${literal ? '"checkout.requests"' : "metricName"})`);
      const report = await check([prior], [metric("other")], { files: () => [instrument, noise] });
      if (literal) assert.match(report, /src\/reporting.ts:5/, call);
      else assert.doesNotMatch(report, /github\.com/, call);
    }
  }
});

test("R4-1 local helpers cannot claim a changed key or compete with its actual measurement", async () => {
  for (const [declaration, change] of [
    ['function record(event, fields) { log(event, fields) }', 'record("checkout.requests", {"customer_id": id})'],
    ['const count = (event, fields) => render(event, fields)', 'count("checkout.requests", "customer_id")'],
    ['init()', 'audit.record("checkout.requests", {"customer_id": id})'],
    ['init()', 'counter("checkout.requests", {"customer_id": id})'],
  ]) {
    const noise = file(`@@ -1 +1,2 @@\n ${declaration}\n+${change}`, "src/debug.ts");
    for (const labels of ["getLabels(req)", '{"customer_id": id}']) {
      const source = file(`@@ -1 +1,2 @@\n const requests = meter.createCounter("checkout.requests")\n+requests.add(1, ${labels})`);
      const report = await check([prior], [current], { files: () => [noise, source] });
      if (labels.startsWith("{")) assert.match(report, /src\/metrics.ts:2/, change);
      else assert.doesNotMatch(report, /github\.com/, change);
    }
  }
});

test("R4-1 a positional count helper needs a matching key and yields to explicit evidence", async () => {
  const helper = file('@@ -1 +1 @@\n-count("checkout.requests", "region")\n+count("checkout.requests", "customer_id")', "src/helper.ts");
  const explicit = file('@@ -1 +1,2 @@\n const requests = meter.createCounter("checkout.requests")\n+requests.add(1, {"customer_id": id})');
  assert.match(await check([prior], [current], { files: () => [helper] }), /src\/helper.ts:1/);
  assert.doesNotMatch(await check([prior], [metric("other")], { files: () => [helper] }), /github\.com/);
  assert.match(await check([prior], [current], { files: () => [helper, explicit] }), /src\/metrics.ts:2/);
});

test("R5-1 OTLP key changes follow their own dataPoints receiver on either side", async () => {
  const names = ["orders", "gifts"];
  const before = names.map(name => metric(name));
  const after = names.map(name => metric(name, ["customer_id"], 5));
  for (const known of [[true, false], [false, true], [true, true]]) {
    const declarations = names.map((name, i) =>
      ` const m${i} = metrics.find(metric => metric.name === ${known[i] ? JSON.stringify(name) : "DYNAMIC"});`);
    for (const literal of [[true, false], [false, true], [true, true]]) {
      for (const side of ["+", "-"]) {
        const rows = names.map((_, i) => {
          const values = literal[i] ? '[{key:"customer.id",value:id}]' : 'labels(id)';
          return `${side}m${i}.sum.dataPoints.push({attributes:${values}});`;
        });
        const add = side === "+";
        const patch = [add ? "@@ -1,2 +1,4 @@" : "@@ -1,4 +1,2 @@", ...declarations, ...rows].join("\n");
        const report = await check(add ? before : after, add ? after : before, { files: () => [file(patch)] });
        names.forEach((name, i) => {
          const line = report.split("\n").find(row => row.startsWith("- `" + name + "`"));
          assert.ok(line, report);
          const expected = known[i] && literal[i] ? i + 3 : 0;
          assert.equal(Number(line.match(/metrics\.ts:(\d+)/)?.[1] ?? 0), expected, patch + "\n" + report);
        });
      }
    }
  }
});

test("R5-1 multiline OTLP writes cannot borrow a name across assignments or scopes", async () => {
  const inspect = lines => check([prior], [current], { files: () => [file([
    `@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => "+" + line),
  ].join("\n"))] });
  const known = 'const first = metrics.find(metric => metric.name === "checkout.requests");';
  const dynamic = 'const second = metrics.find(metric => metric.name === NAME);';
  const attributes = '  attributes: [{key:"customer.id", value:id}]';
  const write = ['first.sum.dataPoints.push({', attributes, '});'];
  for (const lines of [
    [known, dynamic, 'second.sum.dataPoints.push({', attributes, '});'],
    [known, 'unknown.sum.dataPoints = [{', attributes, '}];'],
    [known, 'other.first.sum.dataPoints.push({', attributes, '});'],
    [known.replace("const", "let"), 'first = loadMetric();', ...write],
    [known, 'first.name = NAME;', ...write],
    [known, 'first.sum.dataPoints.push({}); first.name = NAME;', ...write],
    [known, 'const run = first =>', ...write],
    [known, 'for (const first of inputs) {', ...write, '}'],
    [known, dynamic, 'first.sum.dataPoints.push({}); second.sum.dataPoints.push({', attributes, '});'],
    [known, 'function make(first) {', ...write, '}'],
    ['function old() {', known, '}', 'function next() {', ...write, '}'],
    [known, 'const other = {name: NAME, sum: {dataPoints: [{', attributes, '}]}};'],
    [...write, known],
  ]) assert.doesNotMatch(await inspect(lines), /github\.com/, lines.join("\n"));
  const report = await inspect([dynamic, known, 'second.sum.dataPoints.push({', attributes, '});', ...write]);
  assert.match(report, /src\/metrics.ts:7/);
  const loop = await inspect([known, dynamic, 'for(let i = 0; i < 5; i++){', 'const id = i;', ...write, '}']);
  assert.match(loop, /src\/metrics.ts:6/);
});

test("R6-1 SDK measurements use the local binding in adjacent functions and after reassignment", async () => {
  const names = ["orders", "gifts"];
  const before = names.map(name => metric(name));
  const after = names.map(name => metric(name, ["customer_id"], 5));
  for (const scoped of [true, false]) {
    for (const known of [[true, false], [false, true], [true, true], [false, false]]) {
      for (const literal of [[true, false], [false, true], [true, true]]) {
        const rows = names.flatMap((name, i) => {
          const arg = known[i] ? JSON.stringify(name) : "DYNAMIC";
          const binding = `counter = meter.createCounter(${arg});`;
          const label = literal[i] ? '{"customer.id":id}' : 'labels(id)';
          const add = `counter.add(1, ${label});`;
          return scoped ? [`function ${name}(id) {`, "const " + binding, add, "}"] :
            [(i ? "" : "let ") + binding, add];
        });
        for (const old of [false, true]) {
          const patch = [`@@ -1,${rows.length} +1,${rows.length} @@`, ...rows.flatMap(row => {
            if (!row.startsWith("counter.add")) return " " + row;
            const empty = "counter.add(1, {});";
            return ["-" + (old ? row : empty), "+" + (old ? empty : row)];
          })].join("\n");
          const report = await check(old ? after : before, old ? before : after, { files: () => [file(patch)] });
          names.forEach((name, i) => {
            const line = report.split("\n").find(row => row.startsWith("- `" + name + "`"));
            assert.ok(line, report);
            const expected = known[i] && literal[i] ? (scoped ? i * 4 + 3 : i * 2 + 2) : 0;
            assert.equal(Number(line.match(/metrics\.ts:(\d+)/)?.[1] ?? 0), expected, patch + "\n" + report);
          });
        }
      }
    }
  }
});

test("R6-1 SDK calls need an earlier unambiguous receiver and a compatible method", async () => {
  const inspect = lines => check([prior], [current], { files: () => [file([
    `@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => "+" + line),
  ].join("\n"))] });
  const known = 'let counter = meter.createCounter("checkout.requests");';
  const dynamic = 'counter = meter.createCounter(NAME);';
  const unbound = 'meter.createCounter("checkout.requests")';
  const patch = '@@ -8,3 +8,2 @@\n ' + unbound + '\n-counter.add(1, {"region": value})\n ';
  assert.doesNotMatch(await check([prior], [metric("checkout_requests")], { files: () => [file(patch)] }), /github\.com/);
  for (const key of ['"customer.id"', 'customer_id']) {
    const add = `counter.add(1, {${key}:id});`;
    for (const lines of [
      [unbound, add], [known, dynamic, unbound, add], [dynamic, add, known],
      [known, 'counter = other;', add], [known, 'counter = resolve();', add],
      [known, 'const alias = counter = resolve();', add],
      [known, 'choose(counter = other);', add],
      ['const counter = meter.createCounter("checkout.requests", opts) || fallback();', add],
      [known, 'for (let counter = 0; counter < 1; counter++) {', add, '}'],
      [known, 'function collect(counter) {', add, '}'],
      [known, 'const run = counter =>', add],
      [known, 'const run = counter => ' + add],
      [known, 'if (ok) {', 'const counter = load();', add, '}'],
      ['function first() {', known, '}', 'function next() {', add, '}'],
      ['function first() {', add, '}', 'function next() {', known, '}'],
      [known, add.replace(".add", ".record")],
      [known.replace("Counter", "Gauge"), add],
    ]) assert.doesNotMatch(await inspect(lines), /github\.com/, lines.join("\n"));
    for (const [type, method] of [["Counter", "add"], ["Gauge", "record"], ["Histogram", "record"], ["Histogram", "observe"]]) {
      const declaration = known.replace("Counter", type);
      const measurement = add.replace(".add", "." + method);
      assert.match(await inspect([declaration, measurement]), /src\/metrics.ts:2/);
      assert.doesNotMatch(await inspect([declaration, dynamic.replace("Counter", type), measurement]), /github\.com/);
    }
  }
});

test("R7-1 Python dedents cannot carry a nested SDK binding into an outer measurement", async () => {
  const before = [metric("orders"), metric("gifts")];
  const after = before.map(({ name }) => metric(name, ["customer_id"], 5));
  const labels = '{"customer.id": customer_id}';
  for (const [outer, indent, constructor, method] of [
    ["    ", "    ", "create_counter", "add"],
    ["", "    ", "create_histogram", "record"],
    ["\t", "\t", "create_up_down_counter", "add"],
  ]) {
    for (const [innerKey, outerKey] of [[true, false], [false, true], [true, true]]) {
      for (const old of [true, false]) {
        const measurement = (depth, key) => {
          const call = attrs => `${depth}counter.${method}(1, ${attrs})`;
          const changed = call(key ? labels : "labels(customer_id)");
          return ["-" + (old ? changed : call("{}")), "+" + (old ? call("{}") : changed)];
        };
        const patch = [
          "@@ -1,7 +1,7 @@", outer ? " def emit(customer_id):" : " customer_id = get_id()",
          ` ${outer}counter = meter.${constructor}("gifts")`,
          ` ${outer}def record_order():`,
          ` ${outer}${indent}counter = meter.${constructor}("orders")`,
          ...measurement(outer + indent, innerKey), ` ${outer}record_order()`, ...measurement(outer, outerKey),
        ].join("\n");
        const report = await check(old ? after : before, old ? before : after, {
          files: () => [file(patch, "src/metrics.py")],
        });
        const links = report.split("\n").filter(line => line.includes("github.com"));
        assert.equal(links.length, innerKey ? 1 : 0, patch + "\n" + report);
        if (innerKey) assert.match(links[0], /orders.*metrics\.py:5/, patch);
      }
    }
  }
});

test("R7-1 Python measurements need a local binding at the same indentation", async () => {
  const binding = 'requests = meter.create_counter("checkout.requests")';
  const add = 'requests.add(1, {"customer.id": id})';
  const inspect = lines => check([prior], [current], { files: () => [file([
    `@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => "+" + line),
  ].join("\n"), "src/metrics.py")] });
  assert.match(await inspect([binding, "", "id = get_id()", add]), /metrics\.py:4/);
  assert.match(await inspect(["def run():", "\t" + binding, "", "\t" + add]), /metrics\.py:4/);
  for (const lines of [
    ["def local():", "    " + binding, add],
    [binding, "def emit(requests):", "    " + add],
    [binding, "def local():", "    requests = other", "local()", add],
    [binding, "if enabled:", "    " + add],
    ["def local():", "\t" + binding, "        " + add],
  ]) assert.doesNotMatch(await inspect(lines), /github\.com/, lines.join("\n"));
});

test("R4 cap output, prioritize ID growth and keep stable order across large captures", async () => {
  const dropped = Array.from({ length: 9999 }, (_, i) => metric("metric_" + i));
  const report = await check([...dropped, prior], [current]);
  assert.ok(report.indexOf("checkout_requests") < report.indexOf("metric_"));
  assert.equal(report, await check([prior, ...dropped.reverse()], [current]));
  assert.match(report, /omitted|truncated/i);
  assert.ok(Buffer.byteLength(report) <= 10 * 1024);
  assert.doesNotMatch(report, /\uFFFD/);
});

test("R4 a namespaced metric needs the namespace, a unique suffix and corroborating deleted label", async () => {
  const old = metric("service_failed_total", ["origin_cluster"]);
  const patch = [
    "@@ -40,6 +39,0 @@", "- IntCounterVec::new(", "-   Opts::new(",
    '-     "failed_total",', '-     "request failures"', "-   ).namespace(NAMESPACE),", '-   &["origin_cluster"])',
  ].join("\n");
  const read = (text, metrics) => check(metrics, [metric("other")], { files: () => [file(text, "src/metrics.rs")] });
  assert.match(await read(patch, [old]), /src\/metrics.rs:42/);
  for (const report of [
    await read(patch.replace("namespace", "unknown"), [old]),
    await read(patch.replace("origin_cluster", "unknown"), [old]),
    await read(patch, [old, metric("second_failed_total", old.keys)]),
    await read(patch, [old, metric("second_region_failed_total", old.keys)]),
  ]) assert.doesNotMatch(report, /github\.com/);
});

test("R4 oversized source or output is visibly limited without partial links or split UTF-8", async () => {
  const patch = '@@ -0,0 +1 @@\n+counter("checkout.requests", {"customer_id": value})';
  for (const excess of ["x".repeat(1024 * 1024), " \n".repeat(20_001)]) {
    const report = await check([prior], [current], { files: () => [file(patch), file(excess, "src/main.ts")] });
    assert.match(report, /incomplete|unavailable/i);
    assert.doesNotMatch(report, /github\.com/);
  }
  const keys = Array.from({ length: 5 }, (_, i) => "ü".repeat(79) + i);
  const old = Array.from({ length: 8 }, (_, i) => metric("metric_" + i, keys));
  const report = await check(old, old.map(m => metric(m.name, ["user_id"], 6)), {
    openobserve: { details: true, streams: old.map(m => m.name) },
    detail: () => ({ ...empty, dashboards: ["a", "b", "c"].map(id => ({ ...dashboard, title: "界".repeat(80), id })) }),
  });
  assert.ok(Buffer.byteLength(report) <= 10 * 1024);
  assert.match(report, /omitted|truncated/i);
  assert.doesNotMatch(report, /\uFFFD/);
});

test("R4 a long line in a patch cannot stall source lookup", async () => {
  const code = 'count("checkout_requests", "customer_id")' + " ".repeat(100_000) + "x";
  const start = performance.now();
  await check([prior], [current], { files: () => [file("@@ -0,0 +1 @@\n+" + code)] });
  assert.ok(performance.now() - start < 1000);
});
