import { createHash, createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { validatePolicy } from "../policy.mjs";

function check(valid) {
  if (!valid) throw new Error("Invalid telemetry app configuration");
}

function fields(value, allowed) {
  check(value && typeof value === "object" && !Array.isArray(value));
  check(Object.keys(value).every(key => allowed.includes(key)));
}

function positive(n) {
  check(Number.isSafeInteger(n) && n > 0);
  return n;
}

function envNumber(text) {
  check(/^[1-9]\d*$/.test(text));
  return positive(Number(text));
}

function usageConfig(settings, env) {
  fields(settings, ["url", "org", "streams", "authorizationEnv", "details", "cost"]);
  const { url, org, streams, authorizationEnv, details = false, cost } = settings;
  check(typeof url === "string" && /^https:\/\/[^/?#\\@\s]+\/?$/.test(url));
  check(typeof org === "string" && /^[a-zA-Z0-9_-]+$/.test(org));
  check(Array.isArray(streams) && streams.length && streams.length === new Set(streams).size);
  check(streams.every(name => typeof name === "string" && /^[a-z0-9_:]{1,512}$/.test(name)));
  check(typeof authorizationEnv === "string" && /^[A-Z_][A-Z_0-9]*$/.test(authorizationEnv));
  check(!/^(GITHUB_|TELEMETRY_)/.test(authorizationEnv));
  const authorization = env[authorizationEnv];
  check(typeof authorization === "string" && /^[a-zA-Z][\w.-]* [!-~]+$/.test(authorization));
  check(typeof details === "boolean");
  if (cost !== undefined) {
    fields(cost, ["baselineFile", "usdPerGB"]);
    check(typeof cost.baselineFile === "string" && isAbsolute(cost.baselineFile) && !cost.baselineFile.includes("\0"));
    check(Number.isFinite(cost.usdPerGB) && cost.usdPerGB > 0);
  }
  return { url: new URL(url).origin, org, streams, authorization, details, cost };
}

function repository(item, appId, botId, env) {
  fields(item, ["id", "name", "installationId", "branch", "policy", "openobserve"]);
  const { id, name, installationId, branch, policy = {} } = item;
  positive(id);
  positive(installationId);
  check(typeof name === "string" && /^[\w-]+\/[\w.-]+$/.test(name) && !/\/\.{1,2}$/.test(name));
  check(typeof branch === "string" && /^[\w-][\w./-]*$/.test(branch) && !branch.includes(".."));
  check(branch.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock")));
  check(!branch.endsWith("."));
  validatePolicy(policy);
  check(!policy.blockReferencedRemovals || item.openobserve);
  const openobserve = item.openobserve === undefined ? undefined : usageConfig(item.openobserve, env);
  check(!openobserve?.cost || !policy.pricing);
  // Bind in-flight work to operator settings without persisting credentials.
  const binding = createHash("sha256").update(JSON.stringify([appId, botId, item])).digest("hex");
  return { id, name, installationId, branch, policy, botId, openobserve, binding };
}

export function loadConfig(env = process.env) {
  const appId = envNumber(env.GITHUB_APP_ID);
  const botId = envNumber(env.GITHUB_BOT_ID);
  const secret = env.GITHUB_WEBHOOK_SECRET;
  const path = env.TELEMETRY_DB;
  const host = env.HOST ?? "127.0.0.1";
  const port = envNumber(env.PORT ?? "8080");
  check(secret?.trim() && isAbsolute(path) && isIP(host) && port <= 65535);
  const privateKey = readFileSync(env.GITHUB_PRIVATE_KEY_FILE, "utf8");
  const key = createPrivateKey(privateKey);
  check(key.asymmetricKeyType === "rsa" && key.asymmetricKeyDetails.modulusLength >= 2048);
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(env.TELEMETRY_CONFIG)));
  fields(data, ["repositories"]);
  check(Array.isArray(data.repositories) && data.repositories.length);
  const repositories = data.repositories.map(item => repository(item, appId, botId, env));
  check(new Set(repositories.map(r => r.id)).size === repositories.length);
  check(new Set(repositories.map(r => r.name.toLowerCase())).size === repositories.length);
  return { appId, privateKey, secret, path, host, port, repositories };
}
