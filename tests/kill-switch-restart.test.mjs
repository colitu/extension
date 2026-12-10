// A kill-switch block in force when the browser closed stays in force after a
// restart, even with "connect on start" off: only the user lets traffic out.
import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";

const jwt = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url")}.y`;
const servers = [{ id: "fi", name: "Helsinki", country: "fi", city: "Helsinki", host: "fi.example.test", port: 2083, load: "low" }];
// The disk after a drop with the kill switch on, then a browser restart.
const local = {
  auth: { access: jwt, refresh: "r", accessExp: Date.now() + 600e3, deviceId: "dev1", email: "a@b.test" },
  connection: { on: false, blocking: true, serverId: "auto" },
  session: { servers, expiresAt: Date.now() + 3600e3, refreshAt: Date.now() + 3600e3, plan: null, fetchedAt: 1 },
  settings: { autoConnect: false, killSwitch: true },
};
const area = (o) => ({
  get: async (k) => Object.fromEntries([].concat(k).filter((x) => x in o).map((x) => [x, structuredClone(o[x])])),
  set: async (v) => Object.assign(o, structuredClone(v)),
  remove: async (k) => [].concat(k).forEach((x) => delete o[x]),
});
const ev = () => ({ addListener() {} });
let onStartup;
let onMessage;
let proxyValue = null;
globalThis.chrome = {
  storage: { local: area(local), session: area({}) },
  runtime: {
    getManifest: () => ({ version: "1.5.0" }),
    getURL: (p) => `chrome-extension://x/${p}`,
    onMessage: { addListener: (f) => (onMessage = f) },
    onStartup: { addListener: (f) => (onStartup = f) },
    onInstalled: ev(),
  },
  webRequest: { onAuthRequired: ev() },
  proxy: {
    onProxyError: ev(),
    settings: {
      get: async () => ({ levelOfControl: "controllable_by_this_extension" }),
      set: async ({ value }) => (proxyValue = value),
      clear: async () => (proxyValue = null),
    },
  },
  alarms: { onAlarm: ev(), create() {}, clear() {}, get: async () => null },
  action: { setIcon: async () => {}, setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
  extension: { isAllowedIncognitoAccess: async () => false },
  privacy: { network: { webRTCIPHandlingPolicy: { set: async () => {}, clear: async () => {} } } },
  i18n: { getUILanguage: () => "en" },
  tabs: { create() {} },
};
globalThis.fetch = async () => {
  throw new Error("offline");
};

function pac(host) {
  if (!proxyValue) return "DIRECT (no proxy setting)";
  const ctx = vm.createContext({});
  vm.runInContext(proxyValue.pacScript.data, ctx);
  return vm.runInContext(`FindProxyForURL("https://x/", ${JSON.stringify(host)})`, ctx);
}
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const send = (msg) => new Promise((res) => onMessage(msg, {}, res));

await import("../src/background.js");

test("restart with the block in force and auto-connect off: the block stays", async () => {
  onStartup();
  await settle(150);
  assert.equal(local.connection.blocking, true, "still blocking");
  assert.equal(local.connection.on, false);
  assert.equal(pac("example.com"), "HTTPS 127.0.0.1:9", "nothing leaves around Colitu");
  assert.equal(pac("api.colitu.com"), "DIRECT", "the API stays reachable to reconnect");
});

test("after the restart the user can still let traffic out with a plain disconnect", async () => {
  const r = await send({ cmd: "disconnect" });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(proxyValue, null);
  assert.ok(!local.connection.blocking);
});

// Same background harness: colitu.com's map never connects to Russia.
test("site-connect: colitu.com cannot ask for a Russian server, other sites are refused", async () => {
  const site = (msg, url) => new Promise((res) => onMessage({ type: "site-connect", ...msg }, { tab: { id: 1 }, url }, res));
  const before = structuredClone(local.connection);
  const ru = await site({ country: "RU", city: "Moskva" }, "https://colitu.com/servers");
  assert.deepEqual([ru.ok, ru.reason], [false, "unavailable"]);
  assert.deepEqual(local.connection, before, "nothing was connected");
  const other = await site({ country: "fi" }, "https://evil.example/");
  assert.deepEqual([other.ok, other.reason], [false, "forbidden"]);
});
