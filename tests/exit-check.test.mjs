// The exit check after connecting: GET /public/whoami answers { data: { ip,
// country, colitu } }. Up to 1.5.2 the extension read `colitu` beside `data`,
// so it never saw a success: every connect was reported as failed ("other"),
// any proxy error as a drop, and "Automatic" learned that no server works.
import assert from "node:assert/strict";
import { test } from "node:test";

const FI = "11111111-2222-3333-4444-555555555555";
const servers = [{ id: FI, name: "Helsinki", country: "fi", city: "Helsinki", host: "fi.example.test", port: 2083, load: "low" }];
const jwt = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url")}.y`;
const falseConnect = { kind: "connect", node_id: FI, protocol: "webproxy", outcome: "fail", reason: "other", first_try: true, mode: "auto" };
const falseDrop = { kind: "drop", node_id: FI, protocol: "webproxy", reason: "refused", minutes: 540 };
const probe = { kind: "probe", node_id: FI, protocol: "webproxy", outcome: "ok", ms: 40 };

// The disk as 1.5.2 leaves it: only failures.
const local = {
  auth: { access: jwt, refresh: "r", accessExp: Date.now() + 600e3, deviceId: "dev1", email: "a@b.test" },
  settings: { stats: true },
  ac4Meta: { enabled: true, country: "FI", network: "net1", countryAt: Date.now(), at: Date.now(), token: "good-token", tokenAt: Date.now() },
  acHistory: { old: [[Math.floor(Date.now() / 1000), 0]] },
  acFailRun: 41,
  lastConnectFail: Date.now(),
  dropFor: 5,
  acQueue: [falseConnect, falseDrop, probe],
  networkToken: { token: "", at: Date.now() },
};
const area = (o) => ({
  get: async (k) => Object.fromEntries([].concat(k).filter((x) => x in o).map((x) => [x, structuredClone(o[x])])),
  set: async (v) => Object.assign(o, structuredClone(v)),
  remove: async (k) => [].concat(k).forEach((x) => delete o[x]),
});
const ev = () => ({ addListener() {} });
let onMessage;
let onAlarm;
let onProxyError;
globalThis.chrome = {
  storage: { local: area(local), session: area({}) },
  runtime: { getManifest: () => ({ version: "1.5.3" }), getURL: (p) => `chrome-extension://x/${p}`, onMessage: { addListener: (f) => (onMessage = f) }, onStartup: ev(), onInstalled: ev() },
  webRequest: { onAuthRequired: ev() },
  proxy: {
    onProxyError: { addListener: (f) => (onProxyError = f) },
    settings: { get: async () => ({ levelOfControl: "controllable_by_this_extension" }), set: async () => {}, clear: async () => {} },
  },
  alarms: { onAlarm: { addListener: (f) => (onAlarm = f) }, create() {}, clear() {}, get: async () => null },
  action: { setIcon: async () => {}, setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
  extension: { isAllowedIncognitoAccess: async () => false },
  privacy: { network: { webRTCIPHandlingPolicy: { set: async () => {}, clear: async () => {} } } },
  i18n: { getUILanguage: () => "en" },
  tabs: { create() {} },
};

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const throughColitu = () => json({ data: { ip: "203.0.113.5", version: 4, country: "FI", colitu: true, server: "fi-helsinki-1" } });
let whoami = throughColitu;
const reports = [];
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== "api.colitu.com") throw new Error("offline"); // pings
  const path = u.pathname.replace("/api/v1", "");
  if (path === "/webproxy/session") return json({ ticket: "v1.t.s", expires_at: new Date(Date.now() + 6 * 3600e3).toISOString(), refresh_after: 3600, servers, plan: null });
  if (path === "/public/whoami") return whoami();
  if (path === "/servers") return json({ features: { ac_engine_4: true } }); // through a Colitu server: no network token
  if (path === "/client/ac-events") {
    reports.push(JSON.parse(init.body));
    return new Response(null, { status: 202 });
  }
  return json({});
};

await import("../src/background.js");
const api = await import("../src/lib/api.js");
const send = (msg) => new Promise((res) => onMessage(msg, {}, res));
const settle = () => new Promise((r) => setTimeout(r, 60));
const queue = (kind) => (local.acQueue || []).filter((e) => e.kind === kind);

async function reconnect() {
  await send({ cmd: "disconnect" });
  local.acQueue = [];
  const r = await send({ cmd: "connect", serverId: FI });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  await settle();
}

test("the update deletes the false failures of 1.5.2 once and keeps the rest", async () => {
  await send({ cmd: "state" });
  await settle();
  assert.equal(local.acHistory, undefined);
  assert.equal(local.acFailRun, undefined);
  assert.equal(local.lastConnectFail, undefined);
  assert.equal(local.dropFor, undefined);
  assert.deepEqual(local.acQueue, [probe]);
  assert.equal(local.exitCheckFixed, true);
});

test("a connection that works is a success everywhere", async () => {
  local.acQueue = [];
  const r = await send({ cmd: "connect", serverId: "auto" });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  await settle();
  const connects = queue("connect");
  assert.equal(connects.length, 1);
  assert.equal(connects[0].outcome, "ok");
  assert.equal(connects[0].first_try, true);
  assert.equal(local.lastGood, FI, "Automatic remembers the server");
  assert.equal(local.lastConnectFail, undefined);
  assert.deepEqual(Object.values(local.acHistory).flat().map((x) => x[1]), [1], "Adaptive Connect learns a success");
  const s = (await send({ cmd: "state" })).value;
  assert.equal(s.status.exit.ip, "203.0.113.5");
  assert.equal(s.status.exit.colitu, true);
});

test("one failing site is no drop while the check still goes through Colitu", async () => {
  local.connection.since = Date.now() - 60e3;
  onProxyError({ error: "net::ERR_PROXY_CONNECTION_FAILED" });
  await settle();
  assert.equal(queue("drop").length, 0);
});

test("an answer around the proxy is still a failure, and a drop", async () => {
  whoami = () => json({ data: { ip: "198.51.100.7", version: 4, country: "RU", colitu: false } });
  await reconnect();
  assert.deepEqual(queue("connect").map((e) => [e.outcome, e.reason]), [["fail", "other"]]);
  local.connection.since = Date.now() - 60e3;
  onProxyError({ error: "net::ERR_PROXY_CONNECTION_FAILED" });
  await settle();
  assert.deepEqual(queue("drop").map((e) => e.reason), ["refused"]);
  whoami = throughColitu;
});

test("a check that could not be made reports nothing", async () => {
  for (const answer of [() => json({ error: { code: "RATE_LIMITED" } }, 429), () => json({}, 503), () => json({ data: {} })]) {
    whoami = answer;
    await reconnect();
    assert.equal(queue("connect").length, 0);
  }
  whoami = throughColitu;
});

test("an answer without the { data } wrapper is read as well", async () => {
  whoami = () => json({ ip: "203.0.113.5", country: "FI", colitu: true });
  assert.equal((await api.whoami()).colitu, true);
  whoami = throughColitu;
});

test("a report keeps the last good network token when the API gives none", async () => {
  await reconnect();
  delete local.acSentAt;
  reports.length = 0;
  onAlarm({ name: "colitu-latency" });
  for (let i = 0; i < 60 && !reports.length; i++) await settle();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].network_token, "good-token");
});
