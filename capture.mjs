import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { Collector } from "./index.mjs";
import { maxBytes, maxMetrics, maxPoints, validateSummary } from "./policy.mjs";

function check(valid) {
  if (!valid) throw new Error("Incomplete telemetry capture");
}

function summary(sha, { bytes, metrics }) {
  const entries = Array.from(metrics, ([name, { keys, kinds, sets, points }]) => ({
    name, keys: [...keys].sort(), kinds: [...kinds].sort(), sets: sets.size, points,
  }));
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return validateSummary({ version: 2, sha, bytes, metrics: entries });
}

async function receive(request, budget) {
  check(request.method === "POST" && request.url === "/v1/metrics");
  check(/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers["content-type"]));
  budget.requests++;
  check(!request.headers["content-encoding"] && budget.requests <= 4096);
  const limit = 4 * 1024 ** 2;
  const length = Number(request.headers["content-length"] ?? limit);
  check(length <= limit);
  const body = Buffer.alloc(length);
  let size = 0;
  for await (const chunk of request) {
    budget.bytes += chunk.length;
    check(size + chunk.length <= length && budget.bytes <= maxBytes);
    body.set(chunk, size);
    size += chunk.length;
  }
  check(request.complete);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(0, size)));
}

// [weak: the workload can leave local effects, only a complete run returns a summary]
export async function runCapture(sha, [command, ...args], deadlineMs = 120_000) {
  check(typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha) && command);
  const capture = new Collector();
  const budget = { requests: 0, bytes: 0 };
  const { promise, reject } = Promise.withResolvers();
  const abort = () => reject(new Error("Capture interrupted"));
  let pending = 0;
  async function handle(request, response) {
    if (request.httpVersion === "1.1" && !request.headers.host) {
      response.writeHead(400).end();
      return abort();
    }
    if (request.headers.expect !== undefined) {
      if (!/^100-continue$/i.test(request.headers.expect)) {
        response.writeHead(417).end();
        return abort();
      }
      response.writeContinue();
    }
    pending++;
    try {
      capture.add(await receive(request, budget), maxBytes);
      check(capture.metrics.size <= maxMetrics && capture.points <= maxPoints && capture.bytes <= maxBytes);
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    } catch {
      response.writeHead(400).end();
      abort();
    } finally {
      pending--;
    }
  }
  // Node's automatic missing-Host rejection bypasses the handler and would leave a partial capture.
  const server = createServer({ requireHostHeader: false }, handle);
  server.maxConnections = 8;
  server.on("drop", abort).on("clientError", abort);
  server.on("checkExpectation", handle).on("checkContinue", handle);
  server.on("connect", (_, socket) => {
    socket.destroy();
    abort();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.on("error", abort);
  process.once("SIGINT", abort).once("SIGTERM", abort);
  const timeout = setTimeout(() => reject(new Error("Capture deadline exceeded")), deadlineMs);
  let child;
  try {
    child = spawn(command, args, {
      detached: true, stdio: "ignore",
      env: {
        PATH: process.env.PATH,
        OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: "http/json",
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `http://127.0.0.1:${server.address().port}/v1/metrics`,
      },
    });
    const [code] = await Promise.race([once(child, "exit"), promise]);
    check(code === 0 && pending === 0);
    return summary(sha, capture);
  } finally {
    clearTimeout(timeout);
    process.off("SIGINT", abort).off("SIGTERM", abort);
    server.close();
    server.closeAllConnections();
    if (child?.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  }
}

if (import.meta.main) {
  const [sha, separator, ...command] = process.argv.slice(2);
  try {
    check(separator === "--");
    process.stdout.write(JSON.stringify(await runCapture(sha, command)));
  } catch {
    console.error("Capture failed. Check the commit SHA, workload exit, OTLP/HTTP JSON exports and limits.");
    process.exitCode = 1;
  }
}
