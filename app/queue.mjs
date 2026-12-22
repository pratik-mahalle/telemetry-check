import { createHmac, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const bodyLimit = 1024 * 1024;
const actions = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);
const day = 86400 * 1_000_000;
export const deadline = 30 * 60 * 1_000_000;

export function openQueue(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY, received INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY, repo INTEGER NOT NULL, installation INTEGER NOT NULL, redelivery TEXT,
        name TEXT NOT NULL, binding TEXT NOT NULL, number INTEGER NOT NULL,
        base TEXT NOT NULL, head TEXT NOT NULL, queued INTEGER NOT NULL,
        updated INTEGER NOT NULL, next INTEGER, state TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0, reason TEXT, check_id INTEGER,
        base_run INTEGER, head_run INTEGER, report TEXT, conclusion TEXT,
        commented INTEGER NOT NULL DEFAULT 0, violations INTEGER,
        base_bytes INTEGER, head_bytes INTEGER, base_sets INTEGER, head_sets INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS by_pr ON jobs(repo, number, id);
      CREATE INDEX IF NOT EXISTS due ON jobs(next) WHERE next IS NOT NULL;
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function prune(db, now) {
  db.prepare("DELETE FROM deliveries WHERE received < ?").run(now - 7 * day);
  db.prepare("DELETE FROM jobs WHERE next IS NULL AND updated < ?").run(now - 30 * day);
}

function target(event, repositories) {
  const pr = event?.pull_request;
  if (!actions.has(event?.action) || pr?.state !== "open" || pr.draft !== false ||
      !Number.isSafeInteger(pr.number) || pr.number <= 0 || pr.number !== event.number) return;
  const repo = repositories.find(r => r.id === event.repository?.id);
  if (!repo || repo.installationId !== event.installation?.id || repo.branch !== pr.base?.ref) return;
  for (const source of [event.repository, pr.base.repo, pr.head?.repo]) {
    if (source?.id !== repo.id || typeof source.full_name !== "string" ||
        source.full_name.toLowerCase() !== repo.name.toLowerCase()) return;
  }
  for (const sha of [pr.base.sha, pr.head.sha]) {
    if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) return;
  }
  return repo;
}

// A rejected write must leave its delivery eligible for redelivery. [strong]
function enqueue(db, delivery, repo, { number, base, head }, now) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const accepted = db.prepare("INSERT OR IGNORE INTO deliveries VALUES (?, ?)").run(delivery, now);
    const duplicate = db.prepare(`
      SELECT id, next FROM jobs j WHERE repo=? AND number=? AND binding=? AND head=? AND base=?
        AND ((next IS NOT NULL AND state!='stopping' AND queued>?) OR
          (state IN ('success', 'failure') AND id=(SELECT max(id) FROM jobs WHERE repo=j.repo AND number=j.number)))
    `).get(repo.id, number, repo.binding, head.sha, base.sha, now - deadline);
    if (accepted.changes && (db.prepare("SELECT count(*) n FROM deliveries").get().n > 50000 ||
        (!duplicate && db.prepare("SELECT count(*) n FROM jobs WHERE next IS NOT NULL").get().n >= 100))) {
      db.exec("ROLLBACK");
      return 503;
    }
    if (accepted.changes && duplicate?.next != null) {
      db.prepare("UPDATE jobs SET redelivery=? WHERE id=?").run(delivery, duplicate.id);
    }
    if (accepted.changes && !duplicate) {
      db.prepare(`INSERT INTO jobs (repo, installation, name, binding, number, base, head, queued, updated, next)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(repo.id, repo.installationId, repo.name, repo.binding, number, base.sha, head.sha, now, now, now);
    }
    db.exec("COMMIT");
    return accepted.changes && !duplicate ? 202 : 200;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export async function receive(request, { repositories, secret }, db, now) {
  const headers = request.headers;
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(headers["content-type"])) return 415;
  const length = Number(headers["content-length"] ?? bodyLimit);
  if (!Number.isSafeInteger(length) || length < 0 || length > bodyLimit) return 413;
  const delivery = headers["x-github-delivery"];
  if (!/^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(delivery)) return 400;
  const signature = headers["x-hub-signature-256"];
  if (!/^sha256=[a-f\d]{64}$/.test(signature)) return 401;
  const data = Buffer.allocUnsafe(length);
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (bytes + chunk.length > data.length) return 413;
    bytes += chunk.copy(data, bytes);
  }
  const raw = data.subarray(0, bytes);
  const expected = createHmac("sha256", secret).update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) return 401;
  if (headers["x-github-event"] !== "pull_request") return 204;
  let event;
  try {
    event = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return 400;
  }
  const repo = target(event, repositories);
  if (!repo) return 204;
  return enqueue(db, delivery.toLowerCase(), repo, event.pull_request, now());
}
