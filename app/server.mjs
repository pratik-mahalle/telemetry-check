import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "./config.mjs";
import { openQueue, prune, receive } from "./queue.mjs";
import { createRemote } from "./remote.mjs";
import { createWorker } from "./worker.mjs";

export { loadConfig };

export function createApp(config, { fetchImpl, makeRemote = createRemote, now = Date.now } = {}) {
  const clock = () => now() * 1000;
  const { appId, privateKey } = config;
  const repositories = config.repositories.map(repo => ({
    ...repo, remote: makeRemote({ appId, privateKey, repo, fetchImpl }),
  }));
  const db = openQueue(config.path);
  const worker = createWorker(db, repositories, clock);
  const server = createServer({
    requestTimeout: 10_000, headersTimeout: 5000, connectionsCheckingInterval: 1000,
  }, async (request, response) => {
    let status = 404;
    try {
      if (request.method === "POST" && request.url === "/webhooks/github") {
        status = await receive(request, config, db, clock);
      } else if (request.method === "GET" && request.url === "/healthz") {
        db.prepare("SELECT 1 FROM jobs LIMIT 1").get();
        status = 200;
      }
    } catch {
      status = 503;
      console.error("Webhook or storage unavailable");
    }
    response.writeHead(status, { Connection: "close", "Cache-Control": "no-store" }).end();
  });
  server.maxConnections = 32;
  server.maxRequestsPerSocket = 1;
  let pending;
  let maintenance = 0;
  function tick() {
    if (clock() >= maintenance) {
      prune(db, clock());
      maintenance = clock() + 3600 * 1_000_000;
    }
    pending = worker();
    return pending;
  }
  async function close() {
    if (server.listening) {
      // Closing the listener disables Node's request timeout for unfinished bodies.
      await new Promise(resolve => {
        const drain = setTimeout(() => server.closeAllConnections(), 1000);
        server.close(() => {
          clearTimeout(drain);
          resolve();
        });
      });
    }
    try {
      await pending;
    } finally {
      db.close();
    }
  }
  return { server, tick, db, close };
}

function history(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT id, name, repo, installation, number, base, head, queued, updated,
      state, reason, check_id, base_run, head_run, violations, base_bytes, head_bytes, base_sets, head_sets
      FROM jobs ORDER BY id DESC`);
    for (const row of rows.iterate()) console.log(JSON.stringify(row));
  } finally {
    db.close();
  }
}

async function serve(config) {
  const app = createApp(config);
  let timer;
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    try {
      await app.close();
    } catch {
      console.error("Worker or storage unavailable");
      process.exitCode = 1;
    }
  }
  async function loop() {
    try {
      await app.tick();
      if (!stopping) timer = setTimeout(loop, 1000);
    } catch {
      process.exitCode = 1;
      await stop();
    }
  }
  app.server.listen(config.port, config.host);
  await once(app.server, "listening");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await loop();
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    if (process.argv.length === 2) await serve(loadConfig());
    else if (process.argv.length === 3 && process.argv[2] === "history") history(process.env.TELEMETRY_DB);
    else throw new Error("Unexpected arguments");
  } catch {
    console.error("Cannot run telemetry app. Check configuration, port, database and command.");
    process.exitCode = 1;
  }
}
