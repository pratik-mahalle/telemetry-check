import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runCapture } from "./capture.mjs";
import { capture } from "./index.mjs";

const sha = "a".repeat(40);
const base = readFileSync(new URL("examples/base.json", import.meta.url), "utf8");
const head = readFileSync(new URL("examples/head.json", import.meta.url), "utf8");

function cli(...args) {
  return spawnSync(process.execPath, ["capture.mjs", ...args], {
    cwd: import.meta.dirname, env: { PRIVATE_TOKEN: "PRIVATE" }, encoding: "utf8", timeout: 15_000,
  });
}

function workload(source) {
  return cli(sha, "--", process.execPath, "--input-type=module", "-e", `
    const url = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
    if (process.env.PRIVATE_TOKEN || process.env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL !== "http/json"
        || !/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/v1\\/metrics$/.test(url)) process.exit(42);
    const base = ${JSON.stringify(base)};
    const head = ${JSON.stringify(head)};
    function send(body, options) {
      return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, ...options });
    }
    ${source}
  `);
}

function failed(result) {
  assert.equal(result.status, 1, result.error?.message);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /capture/i);
  assert.doesNotMatch(result.stderr, /PRIVATE|alpha|file:\/\/|\.mjs:\d+/);
}

test("loopback OTLP merges batches without disclosing values, credentials or workload output", () => {
  const result = workload(`
    console.log("PRIVATE"); console.error("PRIVATE");
    for (const body of [base, head, head]) {
      const res = await send(body);
      if (!res.ok || JSON.stringify(await res.json()) !== "{}") process.exit(2);
    }
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), {
    version: 2, sha, bytes: capture(base).bytes + 2 * capture(head).bytes,
    metrics: [{ name: "checkout_requests", keys: ["customer_id", "region"], kinds: ["sum"], sets: 3, points: 5 }],
  });
});

test("runnable synthetic workload provides repeatable metrics", () => {
  const run = () => cli(sha, "--", process.execPath, "examples/workload.mjs");
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).metrics[0].sets, 2);
  assert.equal(run().stdout, first.stdout);
});

test("malformed, unsupported, missing or oversized exports and failed children invalidate the whole run", () => {
  for (const source of [
    "", "await send(head); process.exit(2);", "await send(head); await send('PRIVATE').catch(() => {});",
    "await send(head); await send('{}').catch(() => {});", "await send(base + '\\n' + base);",
    "await send(base, {method:'PUT'});", "await send(base, {headers:{'content-type':'text/plain'}});",
    "await send(head); await fetch(url + '/wrong').catch(() => {});",
    "await send(base, {headers:{'content-type':'application/json', 'content-encoding':'gzip'}});",
    "await send(base.padEnd(4 * 1024 ** 2 + 1));",
    "await send(Buffer.from(base).fill(255, base.indexOf('local'), base.indexOf('local') + 1));",
  ]) failed(workload(source));
  for (const args of [[], ["bad", "--", process.execPath], [sha, "--"], [sha, "--", "/PRIVATE_MISSING"]]) {
    failed(cli(...args));
  }
});

test("100-continue includes both exports and unsupported expectations invalidate the run", () => {
  function run(expect) {
    return workload(`
      await send(base);
      const { request } = await import("node:http");
      const req = request(url, { method: "POST", headers: {
        "content-type": "application/json", "content-length": head.length, expect: ${JSON.stringify(expect)},
      } }, () => process.exit(0));
      req.once("continue", () => req.end(head));
      req.flushHeaders();
    `);
  }
  const result = run("100-continue");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).bytes, capture(base).bytes + capture(head).bytes);
  failed(run("unsupported"));
  failed(run("100-continue, unsupported"));
});

test("missing HTTP/1.1 Host invalidates prior exports with or without an expectation", () => {
  for (const headers of [{}, { expect: "100-continue" }, { expect: "unsupported" }, { host: "" }]) {
    failed(workload(`
      await send(base);
      const { request } = await import("node:http");
      request(url, { method: "POST", setHost: false, headers: {
        "content-type": "application/json", ...${JSON.stringify(headers)},
      } }, () => process.exit(0)).end(head);
    `));
  }
});

test("a refused protocol request invalidates prior exports", () => {
  for (const line of ["CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\n\r\n", "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"]) {
    failed(workload(`
      await send(base);
      const { connect } = await import("node:net");
      const socket = connect(new URL(url).port, "127.0.0.1");
      socket.on("error", () => process.exit(0)).on("close", () => process.exit(0));
      socket.resume().end(${JSON.stringify(line)});
    `));
  }
});

test("an interrupted final export or repeated large resource labels invalidate earlier data", () => {
  failed(workload(`
    await send(base);
    const { request } = await import("node:http");
    const req = request(url, { method: "POST", headers: {
      "content-type": "application/json", "content-length": head.length + 1,
    } });
    req.end(head, () => process.exit(0));
  `));
  failed(workload(`
    const batch = JSON.parse(base);
    batch.resourceMetrics[0].resource = { attributes: [{key: "host", value: {stringValue: "x".repeat(36000)}}] };
    batch.resourceMetrics[0].scopeMetrics[0].metrics[0].sum.dataPoints = Array(1000).fill({ asInt: "1" });
    for (let i = 0; i < 2; i++) await send(JSON.stringify(batch)).catch(() => {});
  `));
});

test("a non-terminating workload is killed at the deadline", { timeout: 5000 }, async () => {
  await assert.rejects(runCapture(sha, [process.execPath, "-e", "setInterval(() => {}, 1000)"], 250), /deadline/i);
});

test("64 MiB in bounded exports succeeds and the next request fails even if the child ignores it", () => {
  const requests = `
    const batch = JSON.parse(head);
    const entry = batch.resourceMetrics[0].scopeMetrics[0].metrics[0];
    entry.description = "";
    entry.description = "x".repeat(4 * 1024 ** 2 - JSON.stringify(batch).length);
    const body = JSON.stringify(batch);
    for (let i = 0; i < 16; i++) await send(body);
  `;
  const result = workload(requests);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).bytes, 64 * 1024 ** 2);
  failed(workload(requests + "await send(base).catch(() => {});"));
});
