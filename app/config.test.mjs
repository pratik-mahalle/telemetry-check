import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "./config.mjs";

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
  type: "pkcs8", format: "pem",
});
const repo = { id: 2, installationId: 7, name: "acme/project", branch: "release/1.0" };
const live = {
  url: "https://o2.invalid/", org: "default", authorizationEnv: "OBSERVE_AUTH", streams: ["http_requests"],
};

function loader(t) {
  const dir = mkdtempSync(join(tmpdir(), "telemetry-app-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    GITHUB_APP_ID: "3", GITHUB_BOT_ID: "4", GITHUB_WEBHOOK_SECRET: "synthetic-signature-only",
    GITHUB_PRIVATE_KEY_FILE: join(dir, "app.pem"), OBSERVE_AUTH: "Basic synthetic",
    TELEMETRY_CONFIG: join(dir, "config.json"), TELEMETRY_DB: join(dir, "jobs.sqlite"),
  };
  writeFileSync(env.GITHUB_PRIVATE_KEY_FILE, key);
  return (repositories = [repo], overrides = {}) => {
    writeFileSync(env.TELEMETRY_CONFIG, JSON.stringify({ repositories }));
    return loadConfig({ ...env, ...overrides });
  };
}

test("R4 normalizes multiple installations, binds policy and identity, keeps live access opt-in", t => {
  const load = loader(t);
  const other = {
    ...repo, id: 12, name: "Other/repo", installationId: 13, policy: { blockReferencedRemovals: true },
    openobserve: live,
  };
  const config = load([repo, other]);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.appId, 3);
  const [a, b] = config.repositories;
  assert.deepEqual(a.policy, {});
  assert.equal(a.openobserve, undefined);
  assert.equal(b.botId, 4);
  assert.equal(b.openobserve.url, "https://o2.invalid");
  assert.equal(b.openobserve.authorization, "Basic synthetic");
  for (const change of [{ installationId: 8 }, { name: "other/repo" }, { policy: { mode: "enforce" } }]) {
    assert.notEqual(a.binding, load([{ ...repo, ...change }]).repositories[0].binding);
  }
  assert.equal(b.binding, load([other], { OBSERVE_AUTH: "Basic rotated" }).repositories[0].binding);
});

test("R4 rejects bad secrets, ambiguous mappings, unsupported policy and unsafe live settings", t => {
  const load = loader(t);
  for (const overrides of [
    { GITHUB_BOT_ID: "3.5" }, { GITHUB_APP_ID: "0" }, { GITHUB_WEBHOOK_SECRET: "" },
    { TELEMETRY_DB: ":memory:" }, { GITHUB_PRIVATE_KEY_FILE: "missing" }, { PORT: "65536" },
    { OBSERVE_AUTH: "" }, { OBSERVE_AUTH: "Basic x\ny" },
  ]) assert.throws(() => load([{ ...repo, openobserve: live }], overrides));
  for (const repositories of [[], [repo, repo], [repo, { ...repo, id: 4, name: "ACME/project" }]]) {
    assert.throws(() => load(repositories));
  }
  for (const fields of [
    { id: "2" }, { installationId: -2 }, { name: "../test" }, { name: "owner/a/b" },
    { branch: "test..branch" }, { branch: "main\n" }, { policy: { maxAddedSets: -1 } },
    { policy: { blockReferencedRemovals: true } }, { cmd: "arbitrary" },
  ]) assert.throws(() => load([{ ...repo, ...fields }]));
  for (const change of [
    ...["http://o2.invalid", "https://user@o2.invalid", "https://o2.invalid/prefix",
      "https://o2.invalid/?", "https://o2.invalid/#fragment"].map(url => ({ url })),
    { org: "../" }, { streams: [] }, { streams: ["*"] }, { streams: ["foo", "foo"] },
    { authorization: "Basic inline" }, { authorizationEnv: "GITHUB_WEBHOOK_SECRET" },
  ]) assert.throws(() => load([{ ...repo, openobserve: { ...live, ...change } }]));
});

test("R5 binds optional publication and cost settings per repository and rejects ambiguous pricing", t => {
  const load = loader(t);
  const cost = { baselineFile: "/private/checkout.json", usdPerGB: 0.5 };
  const configured = (settings, policy) => load([{ ...repo, openobserve: { ...live, ...settings }, policy }]).repositories[0];
  const counts = configured({});
  assert.equal(counts.openobserve.details, false);
  assert.equal(counts.openobserve.cost, undefined);
  const detailed = configured({ details: true });
  assert.equal(detailed.openobserve.details, true);
  assert.notEqual(counts.binding, detailed.binding);
  const priced = configured({ details: true, cost });
  assert.deepEqual(priced.openobserve.cost, cost);
  assert.notEqual(detailed.binding, priced.binding);
  const pricing = { monthlyCaptures: 20, usdPerGB: 0.2 };
  assert.deepEqual(configured({ details: false }, { pricing }).policy.pricing, pricing);
  assert.throws(() => configured({ cost }, { pricing }));
  for (const details of ["true", 1, null]) assert.throws(() => configured({ details }));
  for (const value of [null, [], {}, { ...cost, org: "other" },
    ...["", "relative.json", "/bad\0name", null].map(baselineFile => ({ ...cost, baselineFile })),
    ...[0, -1, null, "1"].map(usdPerGB => ({ ...cost, usdPerGB })),
  ]) assert.throws(() => configured({ cost: value }));
});
