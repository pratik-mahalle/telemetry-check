import { createHash, sign } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { crc32 } from "node:zlib";
import { fromBufferPromise } from "yauzl";
import { usage } from "../index.mjs";
import { maxSummary, parseSummary } from "../policy.mjs";

const workflow = "telemetry-capture.yml";
const checkName = "OpenObserve telemetry";
const marker = "<!-- openobserve-telemetry -->\n";
const requestTimeoutMs = 15_000;
const filePages = 3;
// Publication normally needs three PR reads, one comment page and two writes.
const publicationRequests = 6;
// A ready poll checks the PR and both runs, fetches each artifact in three requests and reads usage.
export const pollAndPublishMs = (1 + 2 + 2 * 3 + 1 + publicationRequests) * requestTimeoutMs;
const jsonLimit = 4 * 1024 * 1024;
const archiveLimit = 5 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function check(valid) {
  if (!valid) throw new Error("Invalid remote response");
}

function id(value) {
  check(Number.isSafeInteger(value) && value > 0);
  return value;
}

function sha(value) {
  check(typeof value === "string" && /^[a-f0-9]{40}$/.test(value));
  return value;
}

function jwt(appId, privateKey, now) {
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT" });
  const payload = encode({ iat: now - 60, exp: now + 540, iss: appId });
  const data = header + "." + payload;
  return data + "." + sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url");
}

async function read(response, limit) {
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error("Remote body too large");
  }
  const bytes = Buffer.alloc(limit);
  let length = 0;
  for await (const chunk of response.body) {
    check(length + chunk.length <= limit);
    bytes.set(chunk, length);
    length += chunk.length;
  }
  return bytes.subarray(0, length);
}

function downloadURL(location) {
  const url = new URL(location);
  check(url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash);
  check(/^[a-z0-9]+\.blob\.core\.windows\.net$/.test(url.hostname));
  const signatures = url.searchParams.getAll("sig");
  check(signatures.length === 1 && signatures[0].trim());
  return url;
}

function artifactFor(list, run) {
  check(list.total_count === 1 && Array.isArray(list.artifacts) && list.artifacts.length === 1);
  const [artifact] = list.artifacts;
  const origin = artifact.workflow_run;
  check(origin.id === run.id && origin.repository_id === run.repository.id && origin.head_sha === run.head_sha);
  check(origin.head_repository_id === undefined || origin.head_repository_id === run.repository.id);
  check(origin.head_branch === undefined || origin.head_branch === run.head_branch);
  check(artifact.name === "telemetry" && artifact.expired === false);
  check(Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= archiveLimit);
  check(/^sha256:[a-f0-9]{64}$/.test(artifact.digest));
  return artifact;
}

async function unpack(data, artifact) {
  check(data.length === artifact.size_in_bytes);
  check("sha256:" + createHash("sha256").update(data).digest("hex") === artifact.digest);
  try {
    const zip = await fromBufferPromise(data, { strictFileNames: true });
    check(zip.entryCount === 1);
    const [entry] = await Array.fromAsync(zip.eachEntry());
    check(entry.fileName === "telemetry.json" && entry.uncompressedSize <= maxSummary);
    const type = entry.externalFileAttributes >>> 28;
    check((type === 0 || type === 8) && !(entry.externalFileAttributes & 0x10));
    const local = await zip.readLocalFileHeaderPromise(entry);
    check(local.fileName.equals(entry.fileNameRaw) && local.compressionMethod === entry.compressionMethod);
    // yauzl checks actual decompressed length against the bounded central directory size.
    const bytes = await buffer(await zip.openReadStreamPromise(entry));
    check(crc32(bytes) === entry.crc32);
    return parseSummary(utf8.decode(bytes));
  } catch {
    throw new Error("Invalid telemetry artifact");
  }
}

export function reviewRemote(remote, remainingMs) {
  function reserve(requests) {
    if (remainingMs() <= (requests + publicationRequests) * requestTimeoutMs) throw new Error("Review time exhausted");
  }
  return {
    files(number) {
      // Each page can require a fresh installation token.
      reserve(2 * filePages);
      return remote.files(number);
    },
    detail(stream) {
      reserve(1);
      return remote.detail(stream);
    },
  };
}

export function createRemote({ appId, privateKey, repo, fetchImpl = globalThis.fetch }) {
  let credential;
  const matches = r => r?.id === repo.id && r.full_name?.toLowerCase() === repo.name.toLowerCase();

  async function request(url, init, format = "json") {
    const error = new Error("Remote request failed");
    try {
      const response = await fetchImpl(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(requestTimeoutMs) });
      const { status, headers } = response;
      if (format === "location" || (status !== 200 && status !== 201)) {
        await response.body?.cancel();
        if (format === "location" && status === 302) return downloadURL(headers.get("location"));
        error.message = "Remote HTTP " + status;
        const retry = headers.get("retry-after");
        if ([403, 429].includes(status) && /^\d{1,6}$/.test(retry)) error.retryAfterMs = Number(retry) * 1000;
        if (status === 401 && credential && init.headers?.Authorization === "Bearer " + credential.token) {
          credential = undefined;
        }
        throw error;
      }
      if (format === "archive") return await read(response, archiveLimit);
      const text = utf8.decode(await read(response, jsonLimit));
      return format === "usage" ? usage(text) : JSON.parse(text);
    } catch {
      // Upstream exceptions can include signed URLs or snippets of confidential response bodies.
      throw error;
    }
  }

  function github(path, bearer, method = "GET", body, format) {
    return request("https://api.github.com" + path, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + bearer,
        "Content-Type": "application/json",
        "User-Agent": "openobserve-telemetry-app",
        "X-GitHub-Api-Version": "2026-03-10",
      },
      body: JSON.stringify(body),
    }, format);
  }

  async function api(path, method, body, format) {
    const now = Date.now();
    if (!credential || now + 60_000 >= credential.expires) {
      const auth = jwt(appId, privateKey, Math.floor(now / 1000));
      const access = await github(`/app/installations/${repo.installationId}/access_tokens`,
        auth, "POST", { repository_ids: [repo.id] });
      const expires = Date.parse(access.expires_at);
      check(expires > now && typeof access.token === "string" && access.token.length);
      credential = { token: access.token, expires };
    }
    return github("/repos/" + repo.name + path, credential.token, method, body, format);
  }

  async function findOwned(path, params, owns) {
    const query = new URLSearchParams({ ...params, per_page: 100 });
    for (let page = 1; page <= 20; page++) {
      const response = await api(`${path}?${query}&page=${page}`);
      const items = params.app_id ? response.check_runs : response;
      check(Array.isArray(items) && items.length <= 100);
      const match = items.find(owns);
      if (match) return id(match.id);
      if (items.length < 100) {
        check(!params.app_id || response.total_count <= (page - 1) * 100 + items.length);
        return undefined;
      }
    }
    throw new Error("Pagination limit reached");
  }

  function externalId({ number, base, head }) {
    return `telemetry:${repo.id}:${id(number)}:${sha(base)}:${sha(head)}`;
  }

  async function findActiveCheck(job) {
    const external = externalId(job);
    return findOwned(`/commits/${job.head}/check-runs`,
      { check_name: checkName, app_id: appId, filter: "all" },
      run => run.status === "in_progress" && run.app?.id === appId && run.name === checkName &&
        run.head_sha === job.head && run.external_id === external);
  }

  return {
    async pull(number) {
      const pr = await api("/pulls/" + id(number));
      check(pr.number === number && matches(pr.base.repo) && typeof pr.base.ref === "string");
      check(["open", "closed"].includes(pr.state) && typeof pr.draft === "boolean");
      return { open: pr.state === "open", draft: pr.draft, branch: pr.base.ref,
        base: sha(pr.base.sha), head: sha(pr.head.sha), sameRepo: matches(pr.head.repo) };
    },

    // A partial list can make an ambiguous source look unique. [strong]
    async files(number) {
      const path = `/pulls/${id(number)}/files?per_page=100`;
      const files = [];
      for (let page = 1; page <= filePages; page++) {
        const items = await api(`${path}&page=${page}`);
        check(Array.isArray(items) && items.length <= 100);
        files.push(...items);
        if (items.length < 100) return files;
      }
      return null;
    },

    findActiveCheck,

    // [weak: if the reply is lost, a retry finds this analysis by external ID]
    async startCheck(job) {
      const existing = await findActiveCheck(job);
      if (existing) return existing;
      const created = await api("/check-runs", "POST", {
        name: checkName, head_sha: job.head, external_id: externalId(job), status: "in_progress",
      });
      return id(created.id);
    },

    // [weak: a lost response can leave an untracked run, only returned IDs are consumed]
    async dispatch(commit) {
      const run = await api(`/actions/workflows/${workflow}/dispatches`, "POST", {
        ref: repo.branch, inputs: { commit_sha: sha(commit) },
      });
      return id(run.workflow_run_id);
    },

    async result(runId, base) {
      const path = "/actions/runs/" + id(runId);
      const run = await api(path);
      check(run.id === runId && run.event === "workflow_dispatch" && run.run_attempt === 1);
      check(matches(run.repository) && run.head_sha === sha(base) && run.head_branch === repo.branch);
      check(run.head_repository === undefined || matches(run.head_repository));
      check(run.path === ".github/workflows/" + workflow);
      if (run.status !== "completed") {
        check(["queued", "requested", "waiting", "pending", "in_progress"].includes(run.status) && run.conclusion === null);
        return null;
      }
      check(run.conclusion === "success");
      return async () => {
        const artifact = artifactFor(await api(path + "/artifacts"), run);
        const url = await api(`/actions/artifacts/${id(artifact.id)}/zip`, "GET", undefined, "location");
        return unpack(await request(url, {}, "archive"), artifact);
      };
    },

    async usage() {
      const live = repo.openobserve;
      if (!live) return undefined;
      const snapshot = await request(`${live.url}/api/${encodeURIComponent(live.org)}/metrics/usage`,
        { headers: { Authorization: live.authorization } }, "usage");
      const allowed = new Set(live.streams);
      for (const name of snapshot.keys()) if (!allowed.has(name)) snapshot.delete(name);
      return snapshot;
    },

    // Consent applies only to the exact stored stream, including its suffix. [strong]
    async detail(stream) {
      const live = repo.openobserve;
      if (live?.details !== true || !live.streams.includes(stream)) return undefined;
      return request(`${live.url}/api/${encodeURIComponent(live.org)}/metrics/${encodeURIComponent(stream)}/usage`,
        { headers: { Authorization: live.authorization } });
    },

    // [weak: the same completion can be applied again to the persisted check ID]
    async finishCheck(checkId, conclusion, markdown) {
      check(["success", "failure", "cancelled"].includes(conclusion));
      const updated = await api("/check-runs/" + id(checkId), "PATCH", {
        status: "completed", conclusion, output: { title: checkName, summary: markdown },
      });
      check(updated.id === checkId);
    },

    // [weak: a lost write response is reconciled by the owned marker on retry]
    async upsertComment(number, head, markdown, beforeWrite) {
      const path = `/issues/${id(number)}/comments`;
      const comment = await findOwned(path, {},
        item => item.user?.id === repo.botId && item.body?.startsWith(marker));
      const body = marker + "Commit `" + sha(head) + "`\n\n" + markdown;
      await beforeWrite();
      if (comment) {
        const updated = await api("/issues/comments/" + comment, "PATCH", { body });
        check(updated.id === comment);
      } else {
        id((await api(path, "POST", { body })).id);
      }
    },
  };
}
