// Support case 2026-12-18: after a browser restart the sign-in was gone
// (tokens live in session memory), the extension signed out, and requests
// still in flight to a Colitu proxy got a 407 afterwards. The answer was an
// empty one, so Chrome opened its own "proxy requires a user name and
// password" window. A 407 from a Colitu proxy must always be refused here;
// a proxy that is not Colitu's stays the browser's business.
import assert from "node:assert/strict";
import { test } from "node:test";

const servers = [{ id: "de1", name: "Berlin", country: "de", city: "Berlin", host: "de1.example.test", port: 2083, load: "low" }];
const rules = { servers: ["de1.example.test"], bypass: [], bypassNets: [], only: [], onlyNets: [], mode: "all", ruDirect: false, api: ["api.colitu.com"] };

// The disk as a restart leaves it with "stay signed in" off: connected, a
// session without a ticket, the e-mail and device id but no tokens (those
// lived in session memory). No proxyHosts yet (written from 1.5.2 on).
const local = {
  auth: { deviceId: "dev1", email: "a@b.test" },
  connection: { on: true, serverId: "de1", current: { id: "de1", name: "Berlin", country: "de", city: "Berlin" }, chain: [{ host: "de1.example.test", port: 2083 }], rules, since: 1 },
  session: { servers, expiresAt: Date.now() + 3600e3, refreshAt: Date.now() + 3600e3, plan: null, fetchedAt: 1 },
  settings: { autoConnect: true, killSwitch: false },
};
const memory = {};
const area = (o) => ({
  get: async (k) => Object.fromEntries([].concat(k).filter((x) => x in o).map((x) => [x, structuredClone(o[x])])),
  set: async (v) => Object.assign(o, structuredClone(v)),
  remove: async (k) => [].concat(k).forEach((x) => delete o[x]),
});
const ev = () => ({ addListener() {} });
let onStartup;
let onAuthRequired;
let proxyValue = null;
let control = "controllable_by_this_extension";
globalThis.chrome = {
  storage: { local: area(local), session: area(memory) },
  runtime: {
    getManifest: () => ({ version: "1.5.2" }),
    getURL: (p) => `chrome-extension://x/${p}`,
    onMessage: ev(),
    onStartup: { addListener: (f) => (onStartup = f) },
    onInstalled: ev(),
  },
  webRequest: { onAuthRequired: { addListener: (f) => (onAuthRequired = f) } },
  proxy: {
    onProxyError: ev(),
    settings: {
      get: async () => ({ levelOfControl: control }),
      set: async ({ value }) => {
        proxyValue = value;
        control = "controlled_by_this_extension";
      },
      clear: async () => {
        proxyValue = null;
        control = "controllable_by_this_extension";
      },
    },
  },
  alarms: { onAlarm: ev(), create() {}, clear() {}, get: async () => null },
  action: { setIcon: async () => {}, setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
  extension: { isAllowedIncognitoAccess: async () => false },
  privacy: { network: { webRTCIPHandlingPolicy: { set: async () => {}, clear: async () => {} } } },
  i18n: { getUILanguage: () => "en" },
  tabs: { create() {} },
  notifications: { create() {}, onClicked: ev() },
};

// No sign-in to refresh: every API call is refused.
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  if (u.hostname !== "api.colitu.com") throw new Error("offline");
  return new Response(JSON.stringify({ error: { code: "AUTH_REQUIRED" } }), { status: 401 });
};

const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const ask = (host, requestId) =>
  Promise.race([
    new Promise((resolve) => onAuthRequired({ isProxy: true, challenger: { host, port: 2083 }, requestId }, resolve)),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 1000)),
  ]);

await import("../src/background.js");
await settle();

test("the proxy host in use is remembered from the stored chain", () => {
  assert.deepEqual(local.proxyHosts, ["de1.example.test"]);
});

test("after the restart signs the browser out, a late 407 from a Colitu proxy is refused, never left to the browser", async () => {
  onStartup();
  await settle(150);
  assert.equal(local.session, undefined, "signed out: the session is gone");
  assert.equal(Boolean(local.connection && local.connection.on), false, "and the connection is off");
  assert.equal(proxyValue, null, "the proxy setting is cleared (kill switch off)");
  assert.deepEqual(local.proxyHosts, ["de1.example.test"], "the host list survives the sign-out");
  assert.deepEqual(await ask("de1.example.test", "late1"), { cancel: true });
});

test("a proxy that is not Colitu's is left to the browser", async () => {
  assert.deepEqual(await ask("proxy.company.test", "corp1"), {});
});

test("connected, the session gone: a 407 from the chain is refused", async () => {
  local.connection = { on: true, serverId: "de1", chain: [{ host: "de1.example.test", port: 2083 }], rules, since: 1 };
  delete local.session;
  assert.deepEqual(await ask("de1.example.test", "late2"), { cancel: true });
});

test("a host only in the browser's current PAC (this extension's) is refused too", async () => {
  local.proxyHosts = [];
  local.connection = { on: false, serverId: "auto" };
  control = "controlled_by_this_extension";
  assert.deepEqual(await ask("other.example.test", "late3"), { cancel: true });
  control = "controllable_by_this_extension";
  assert.deepEqual(await ask("other.example.test", "late4"), {});
});
