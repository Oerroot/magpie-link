// Magpie Link 页面、一键绑定与密钥共享测试：
//   bun test test/app.test.mjs
//
// 不接触真实 Magpie 配置：CLI 用假的 runMagpie，配置目录全部用临时目录。

import { test, expect, afterAll } from "bun:test";
import net from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay } from "../relay/server.mjs";
import { startLink } from "../lib/link.mjs";
import {
  LinkError,
  createGatewayKeyManager,
  createProviderBinder,
  loopbackBaseUrl,
  pickProviderId,
  providerMatchesUrl,
} from "../lib/magpie.mjs";
import { startPageService } from "../lib/page-service.mjs";
import { startApp } from "../index.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const logs = [];
const log = (...a) => logs.push(a.join(" "));
const warn = (...a) => logs.push("WARN " + a.join(" "));

const cleanups = [];
afterAll(async () => {
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch {}
  }
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "magpie-link-app-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, { timeout = 4000, interval = 20, label = "condition" } = {}) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await Bun.sleep(interval);
  }
  throw new Error(`等待超时：${label}${lastErr ? `（${lastErr.message}）` : ""}`);
}

function parseProviders(configDir) {
  try {
    return JSON.parse(readFileSync(join(configDir, "providers.json"), "utf8")).providers ?? [];
  } catch {
    return [];
  }
}

function writeProviders(configDir, providers) {
  writeFileSync(join(configDir, "providers.json"), JSON.stringify({ providers }, null, 2));
}

function parseKv(args) {
  const out = {};
  for (const a of args) {
    const i = a.indexOf("=");
    if (i > 0) out[a.slice(0, i)] = a.slice(i + 1);
  }
  return out;
}

/**
 * 假 Magpie CLI：模拟 gateway-key add / provider add|set|rm 对 providers.json 的效果。
 */
function makeFakeMagpie(configDir, opts = {}) {
  const calls = [];
  const state = {
    gatewayKeyAdds: 0,
    failGatewayKey: opts.failGatewayKey ?? null,
    gatewayKeyReply: opts.gatewayKeyReply ?? null,
    failAdd: opts.failAdd ?? null,
    addDelayMs: opts.addDelayMs ?? 0,
    onAddBeforeReturn: opts.onAddBeforeReturn ?? null,
  };

  async function run(args, runOpts = {}) {
    calls.push({ args: [...args], opts: runOpts });
    const cmd = args[0];
    if (cmd === "gateway-key" && args[1] === "add") {
      state.gatewayKeyAdds++;
      if (state.gatewayKeyReply) return state.gatewayKeyReply(args, runOpts);
      if (state.failGatewayKey) return { code: 1, stdout: "", stderr: state.failGatewayKey };
      return { code: 0, stdout: `已添加网关密钥 "${args[2]}"\n`, stderr: "" };
    }
    if (cmd === "provider" && args[1] === "add") {
      if (state.addDelayMs) await Bun.sleep(state.addDelayMs);
      const preset = args[2];
      const key = args[3];
      const kv = parseKv(args.slice(4));
      if (state.onAddBeforeReturn) await state.onAddBeforeReturn({ preset, key, kv });
      if (state.failAdd) return { code: 1, stdout: "", stderr: state.failAdd };
      const list = parseProviders(configDir);
      if (list.some((p) => p.id === kv.id)) {
        return { code: 1, stdout: "", stderr: `provider "${kv.id}" already exists` };
      }
      list.push({
        id: kv.id,
        name: kv.name,
        preset,
        key,
        chat: `${kv.url}/v1`,
        responses: `${kv.url}/v1`,
        anthropic: kv.url,
      });
      writeProviders(configDir, list);
      return { code: 0, stdout: `已添加 provider "${kv.id}"\n`, stderr: "" };
    }
    if (cmd === "provider" && args[1] === "set") {
      const id = args[2];
      const kv = parseKv(args.slice(3));
      const list = parseProviders(configDir);
      const p = list.find((x) => x.id === id);
      if (!p) return { code: 1, stdout: "", stderr: `provider "${id}" not found` };
      if (kv.url) {
        p.chat = `${kv.url}/v1`;
        p.responses = `${kv.url}/v1`;
        p.anthropic = kv.url;
      }
      if (kv.key) p.key = kv.key;
      writeProviders(configDir, list);
      return { code: 0, stdout: `已更新 provider "${id}"\n`, stderr: "" };
    }
    if (cmd === "provider" && args[1] === "rm") {
      const id = args[2];
      const list = parseProviders(configDir);
      const next = list.filter((x) => x.id !== id);
      if (next.length === list.length) return { code: 1, stdout: "", stderr: `provider "${id}" not found` };
      writeProviders(configDir, next);
      return { code: 0, stdout: `已移除 provider "${id}"\n`, stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected command: ${args.join(" ")}` };
  }

  return { run, calls, state };
}

/** 假 link 实例：提供 status()/peers()/setGatewayKey()/stop()。 */
function makeFakeLink({ deviceId = "home-dev", listenPort = 3426 } = {}) {
  const online = new Set(["peer-a", "peer-b"]);
  const known = new Set(["peer-a", "peer-b", "peer-old"]);
  const keys = { "peer-a": "peer-key-aaaa", "peer-b": "peer-key-bbbb" };
  let connected = true;
  let sharedKey = "";
  let stopped = false;
  const link = {
    config: { listenHost: "127.0.0.1", listenPort, deviceId },
    setGatewayKey(key) {
      const next = String(key ?? "").trim();
      if (next && !/^[\x21-\x7e]{8,256}$/.test(next)) throw new Error("bad key");
      sharedKey = next;
    },
    get sharedKey() {
      return sharedKey;
    },
    status() {
      return {
        ok: true,
        service: "magpie-link",
        connected,
        relayUrl: "ws://127.0.0.1:1/ws",
        group: "demo-group",
        deviceId,
        online: [...online],
        known: [...known],
        gatewayKeyShared: !!sharedKey,
        listening: { host: "127.0.0.1", port: listenPort },
      };
    },
    peers() {
      return { online: [...online], known: [...known], keys: { ...keys } };
    },
    stop() {
      stopped = true;
    },
    get stopped() {
      return stopped;
    },
    // 测试辅助
    setConnected(v) {
      connected = v;
    },
    setOnline(list) {
      online.clear();
      for (const id of list) online.add(id);
    },
    setKeyFor(id, key) {
      if (key) keys[id] = key;
      else delete keys[id];
    },
  };
  return link;
}

async function callPage(page, path, opts = {}) {
  const { method = "GET", token = page.token, body, headers = {}, origin, contentType } = opts;
  const h = { ...headers };
  if (origin !== undefined) h.origin = origin;
  if (token !== null) h["x-magpie-link-token"] = token;
  let payload;
  if (body !== undefined) {
    if (typeof body === "string") payload = body;
    else {
      payload = JSON.stringify(body);
      if (contentType === undefined) h["content-type"] = "application/json";
    }
  }
  if (contentType) h["content-type"] = contentType;
  return fetch(`http://127.0.0.1:${page.port}${path}`, { method, headers: h, body: payload });
}

function rawHttp(port, requestText) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => sock.write(requestText));
    let data = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("raw http timeout"));
    }, 3000);
    sock.on("data", (d) => (data += d.toString("utf8")));
    sock.on("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

// ---------- 网关密钥管理器 ----------

test("GatewayKeyManager: 生成 mlk_ 密钥并持久化 0600，注册成功后不再重复调用 CLI", async () => {
  const configDir = tempDir();
  const magpie = makeFakeMagpie(configDir);
  const km = createGatewayKeyManager({ env: {}, configDir, runMagpie: magpie.run, log, warn, retryCooldownMs: 0 });

  expect(km.snapshot()).toEqual({ ready: false, error: null, name: "magpie-link" });
  expect(km.secret()).toBe("");

  const s1 = await km.ensure();
  expect(s1.ready).toBe(true);
  expect(s1.error).toBeNull();
  expect(s1.secret).toMatch(/^mlk_[A-Za-z0-9_-]{32}$/);
  expect(magpie.calls.length).toBe(1);
  expect(magpie.calls[0].args).toEqual(["gateway-key", "add", "magpie-link", "--key", s1.secret]);

  const file = join(configDir, "plugin-data", "magpie-link", "gateway-key");
  expect(km.file).toBe(file);
  expect(readFileSync(file, "utf8").trim()).toBe(s1.secret);
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

  // snapshot 不含明文；secret() 只在就绪后返回
  expect(JSON.stringify(km.snapshot())).not.toContain(s1.secret);
  expect(km.secret()).toBe(s1.secret);

  // 已就绪时 ensure 不再调 CLI
  await km.ensure();
  await km.ensure({ force: true });
  expect(magpie.calls.length).toBe(1);
});

test("GatewayKeyManager: 重复注册（already has key）视为成功；失败带错误且遵守冷却；force 立即重试", async () => {
  const dir1 = tempDir();
  const magpieDup = makeFakeMagpie(dir1, {
    gatewayKeyReply: () => ({ code: 1, stdout: "", stderr: "Another gateway key already has this key" }),
  });
  const kmDup = createGatewayKeyManager({ configDir: dir1, runMagpie: magpieDup.run, log, warn });
  const s = await kmDup.ensure();
  expect(s.ready).toBe(true);
  expect(s.error).toBeNull();
  // 第一次生成并保存的密钥仍然可用
  expect(s.secret).toMatch(/^mlk_/);
  expect(readFileSync(kmDup.file, "utf8").trim()).toBe(s.secret);

  const dir2 = tempDir();
  const magpieFail = makeFakeMagpie(dir2, { failGatewayKey: "\x1b[31mpermission denied\x1b[0m" });
  const kmFail = createGatewayKeyManager({
    configDir: dir2,
    runMagpie: magpieFail.run,
    log,
    warn,
    retryCooldownMs: 60_000,
  });
  const f1 = await kmFail.ensure();
  expect(f1.ready).toBe(false);
  expect(f1.error).toContain("permission denied");
  expect(f1.secret).toBe("");
  expect(kmFail.secret()).toBe("");
  expect(kmFail.snapshot().error).toContain("permission denied");
  expect(magpieFail.calls.length).toBe(1);
  // 冷却期内普通 ensure 不再调 CLI
  await kmFail.ensure();
  expect(magpieFail.calls.length).toBe(1);
  // force 立即重试
  magpieFail.state.failGatewayKey = null;
  const f2 = await kmFail.ensure({ force: true });
  expect(f2.ready).toBe(true);
  expect(f2.error).toBeNull();
  expect(magpieFail.calls.length).toBe(2);
  // 失败时已经生成的密钥落盘，重试沿用同一把
  const saved = readFileSync(kmFail.file, "utf8").trim();
  expect(saved).toBe(f2.secret);
});

test("GatewayKeyManager: 落盘的非法密钥会被重新生成", async () => {
  const configDir = tempDir();
  const dir = join(configDir, "plugin-data", "magpie-link");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "gateway-key"), "short\n");
  const magpie = makeFakeMagpie(configDir);
  const km = createGatewayKeyManager({ configDir, runMagpie: magpie.run, log, warn });
  const s = await km.ensure();
  expect(s.ready).toBe(true);
  expect(s.secret).toMatch(/^mlk_/);
  expect(s.secret).not.toBe("short");
  expect(readFileSync(km.file, "utf8").trim()).toBe(s.secret);
});

// ---------- 中继协议 3：同组密钥共享 ----------

async function openWs(url) {
  const ws = new WebSocket(url);
  const messages = [];
  const waiters = [];
  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    messages.push(msg);
    for (const w of [...waiters]) {
      if (w.pred(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
    }
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("ws connect failed"));
  });
  return {
    ws,
    messages,
    send(obj) {
      ws.send(JSON.stringify(obj));
    },
    wait(pred, timeout = 2500, label = "ws message") {
      const found = messages.find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve: (m) => { clearTimeout(timer); resolve(m); } };
        const timer = setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`等待超时：${label}；已收到 ${messages.map((m) => m.type).join(",")}`));
        }, timeout);
        waiters.push(w);
      });
    },
    /** 只等待调用之后新到达的消息（忽略历史消息）。 */
    waitNew(pred, timeout = 2500, label = "ws message") {
      return new Promise((resolve, reject) => {
        const w = { pred, resolve: (m) => { clearTimeout(timer); resolve(m); } };
        const timer = setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`等待超时：${label}`));
        }, timeout);
        waiters.push(w);
      });
    },
    close() {
      try {
        ws.close();
      } catch {}
    },
  };
}

test("relay 协议 3：只在同组在线设备间转发网关密钥，支持 key 更新/清空与离线清理", async () => {
  const relay = startRelay({ host: "127.0.0.1", port: 0, tls: null });
  cleanups.push(() => relay.stop());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const clients = [];
  cleanups.push(() => clients.forEach((c) => c.close()));

  const a = await openWs(url);
  clients.push(a);
  a.send({ type: "hello", group: "g1", device: "a", protocol: 3, gatewayKey: "key-aaaa-1111" });
  const welcomeA = await a.wait((m) => m.type === "welcome");
  expect(welcomeA.online).toEqual([]);
  expect(welcomeA.keys).toEqual({});

  const b = await openWs(url);
  clients.push(b);
  b.send({ type: "hello", group: "g1", device: "b", protocol: 3, gatewayKey: "key-bbbb-2222" });
  const welcomeB = await b.wait((m) => m.type === "welcome");
  expect(welcomeB.online).toEqual(["a"]);
  expect(welcomeB.keys).toEqual({ a: "key-aaaa-1111" });
  // a 收到 presence：b 上线并带来 b 的密钥
  await a.wait((m) => m.type === "presence" && m.online.includes("b"));
  const presA = a.messages.filter((m) => m.type === "presence").at(-1);
  expect(presA.keys).toEqual({ b: "key-bbbb-2222" });

  // 别的分组拿不到任何密钥
  const c = await openWs(url);
  clients.push(c);
  c.send({ type: "hello", group: "g2", device: "c", protocol: 3, gatewayKey: "key-cccc-3333" });
  const welcomeC = await c.wait((m) => m.type === "welcome");
  expect(welcomeC.online).toEqual([]);
  expect(welcomeC.keys).toEqual({});
  const aCount = a.messages.length;
  await Bun.sleep(80);
  expect(a.messages.length).toBe(aCount);

  // 非法密钥不入房间、不广播
  const d = await openWs(url);
  clients.push(d);
  const dJoin = a.waitNew((m) => m.type === "presence" && m.online.includes("d"));
  d.send({ type: "hello", group: "g1", device: "d", protocol: 3, gatewayKey: "bad key with spaces" });
  const welcomeD = await d.wait((m) => m.type === "welcome");
  expect(welcomeD.keys).toEqual({ a: "key-aaaa-1111", b: "key-bbbb-2222" });
  await dJoin;
  expect(a.messages.filter((m) => m.type === "presence").at(-1).keys).toEqual({ b: "key-bbbb-2222" });

  // d 通过 key 消息补报合法密钥 → a 收到更新
  const dKey = a.waitNew((m) => m.type === "presence" && m.keys?.d === "key-dddd-4444");
  d.send({ type: "key", gatewayKey: "key-dddd-4444" });
  await dKey;
  expect(a.messages.filter((m) => m.type === "presence").at(-1).keys).toEqual({
    b: "key-bbbb-2222",
    d: "key-dddd-4444",
  });

  // b 更新密钥 → a 收到新值
  const bKey = a.waitNew((m) => m.type === "presence" && m.keys?.b === "key-bbbb-9999");
  b.send({ type: "key", gatewayKey: "key-bbbb-9999" });
  await bKey;
  expect(b.messages.filter((m) => m.type === "presence").at(-1).keys.d).toBe("key-dddd-4444");

  // d 发送非法 key 消息会清空 d 的共享密钥（但设备仍在线）
  const dClear = a.waitNew((m) => m.type === "presence" && m.online.includes("d") && !("d" in (m.keys || {})));
  d.send({ type: "key", gatewayKey: "x" });
  await dClear;
  expect(a.messages.filter((m) => m.type === "presence").at(-1).keys).toEqual({ b: "key-bbbb-9999" });

  // d 断开 → 在线列表与密钥映射里都不再有 d
  const dLeft = a.waitNew((m) => m.type === "presence" && !m.online.includes("d"));
  d.close();
  await dLeft;
  const last = a.messages.filter((m) => m.type === "presence").at(-1);
  expect(last.keys).toEqual({ b: "key-bbbb-9999" });
});

test("relay 协议 3：旧客户端（不带 protocol/gatewayKey）仍能加入，保持兼容", async () => {
  const relay = startRelay({ host: "127.0.0.1", port: 0, tls: null });
  cleanups.push(() => relay.stop());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const a = await openWs(url);
  const b = await openWs(url);
  cleanups.push(() => {
    a.close();
    b.close();
  });
  a.send({ type: "hello", group: "g-old", device: "new", protocol: 3, gatewayKey: "key-new-12345678" });
  await a.wait((m) => m.type === "welcome");
  const legacyJoin = a.waitNew((m) => m.type === "presence" && m.online.includes("legacy"));
  b.send({ type: "hello", group: "g-old", device: "legacy" });
  const welcomeB = await b.wait((m) => m.type === "welcome");
  expect(welcomeB.online).toEqual(["new"]);
  expect(welcomeB.keys).toEqual({ new: "key-new-12345678" });
  // legacy 没带 key，presence 中 new 看不到 legacy 的密钥
  await legacyJoin;
  expect(a.messages.filter((m) => m.type === "presence").at(-1).keys).toEqual({});
});

// ---------- link 实例：setGatewayKey / peers ----------

test("startLink: setGatewayKey 同步给中继同组对端，status 不泄露密钥明文", async () => {
  const relay = startRelay({ host: "127.0.0.1", port: 0, tls: null });
  cleanups.push(() => relay.stop());
  const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
  const gw1 = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("1") });
  const gw2 = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("2") });
  cleanups.push(() => gw1.stop(true));
  cleanups.push(() => gw2.stop(true));
  const p1 = await freePort();
  const p2 = await freePort();
  const link1 = startLink(
    { relayUrl, group: "g-link", deviceId: "dev-one", localGatewayUrl: `http://127.0.0.1:${gw1.port}`, listenPort: p1 },
    { log, warn, env: { HOME: tempDir() } },
  );
  const link2 = startLink(
    { relayUrl, group: "g-link", deviceId: "dev-two", localGatewayUrl: `http://127.0.0.1:${gw2.port}`, listenPort: p2 },
    { log, warn, env: { HOME: tempDir() } },
  );
  cleanups.push(() => link1.stop());
  cleanups.push(() => link2.stop());

  await waitFor(() => link1.status().connected && link2.status().connected, { label: "两端连接中继" });

  expect(link1.peers().keys).toEqual({});
  expect(link1.status().gatewayKeyShared).toBe(false);
  expect(typeof link1.setGatewayKey).toBe("function");
  expect(typeof link1.peers).toBe("function");

  const secret1 = "mlk_from_dev_one_123456";
  const secret2 = "mlk_from_dev_two_abcdef";
  link1.setGatewayKey(secret1);
  expect(link1.status().gatewayKeyShared).toBe(true);
  // status() 中不出现密钥明文
  expect(JSON.stringify(link1.status())).not.toContain(secret1);
  expect(JSON.stringify(link2.status())).not.toContain(secret1);

  await waitFor(() => link2.peers().keys["dev-one"] === secret1, { label: "dev-two 收到 dev-one 的密钥" });
  expect(link2.peers().keys["dev-two"]).toBeUndefined();

  link2.setGatewayKey(secret2);
  await waitFor(() => link1.peers().keys["dev-two"] === secret2, { label: "dev-one 收到 dev-two 的密钥" });
  expect(link1.peers().keys["dev-one"]).toBeUndefined();

  // 更新密钥
  const secret1b = "mlk_from_dev_one_updated";
  link1.setGatewayKey(secret1b);
  await waitFor(() => link2.peers().keys["dev-one"] === secret1b, { label: "dev-two 收到更新后的密钥" });

  // 撤销共享
  link1.setGatewayKey("");
  expect(link1.status().gatewayKeyShared).toBe(false);
  await waitFor(() => !("dev-one" in link2.peers().keys), { label: "撤销后密钥从对端清理" });

  // 非法密钥抛错且不改变状态
  expect(() => link1.setGatewayKey("short")).toThrow();
  expect(link1.status().gatewayKeyShared).toBe(false);
});

// ---------- provider 辅助函数与 binder ----------

test("providerMatchesUrl / pickProviderId / loopbackBaseUrl", () => {
  const p = {
    id: "x",
    preset: "remote-magpie",
    chat: "http://127.0.0.1:3426/peer-a/v1",
    anthropic: "http://127.0.0.1:3426/peer-a",
  };
  expect(providerMatchesUrl(p, "http://127.0.0.1:3426/peer-a")).toBe(true);
  expect(providerMatchesUrl(p, "http://127.0.0.1:3426/peer-b")).toBe(false);
  expect(providerMatchesUrl({ ...p, preset: "openai" }, "http://127.0.0.1:3426/peer-a")).toBe(false);
  expect(providerMatchesUrl(p, "")).toBe(false);

  expect(pickProviderId([], "peer-a")).toBe("peer-a");
  expect(pickProviderId([{ id: "peer-a" }], "peer-a")).toBe("link-peer-a");
  expect(pickProviderId([{ id: "peer-a" }, { id: "link-peer-a" }], "peer-a")).toBe("peer-a-2");
  expect(pickProviderId([], "magpie")).toBe("link-magpie");
  expect(pickProviderId([], "Peer_A")).toBe("peer-a");
  expect(loopbackBaseUrl("127.0.0.1", 3426)).toBe("http://127.0.0.1:3426");
  expect(loopbackBaseUrl("::1", 3426)).toBe("http://[::1]:3426");
  expect(loopbackBaseUrl("localhost", 3426)).toBe("http://127.0.0.1:3426");
});

function makeBinderSetup(linkOpts = {}, magpieOpts = {}) {
  const configDir = tempDir();
  const link = makeFakeLink(linkOpts);
  const magpie = makeFakeMagpie(configDir, magpieOpts);
  const keyManager = createGatewayKeyManager({ configDir, runMagpie: magpie.run, log, warn });
  const binder = createProviderBinder({
    link,
    env: {},
    configDir,
    runMagpie: magpie.run,
    keyManager,
    log,
    warn,
    shortTimeoutMs: 1000,
    addTimeoutMs: 2000,
  });
  return { configDir, link, magpie, keyManager, binder };
}

test("binder.snapshot: 汇总在线/离线/已绑定设备，绝不返回密钥明文", async () => {
  const { configDir, link, keyManager, binder } = makeBinderSetup();
  await keyManager.ensure();
  writeProviders(configDir, [
    {
      id: "peer-b",
      name: "My peer B",
      preset: "remote-magpie",
      key: "peer-key-bbbb",
      chat: "http://127.0.0.1:3426/peer-b/v1",
      responses: "http://127.0.0.1:3426/peer-b/v1",
      anthropic: "http://127.0.0.1:3426/peer-b",
    },
    {
      id: "unrelated",
      name: "Other remote",
      preset: "remote-magpie",
      key: "zzz",
      chat: "http://10.0.0.2:3426/other/v1",
    },
    { id: "local", name: "OpenAI", preset: "openai", key: "sk-x", chat: "https://api.openai.com/v1" },
  ]);
  const text = JSON.stringify(binder.snapshot());
  expect(text).not.toContain("peer-key-aaaa");
  expect(text).not.toContain("peer-key-bbbb");
  expect(text).not.toContain("mlk_");

  const snap = binder.snapshot();
  expect(snap.ok).toBe(true);
  expect(snap.self.deviceId).toBe("home-dev");
  expect(snap.self.group).toBe("demo-group");
  expect(snap.self.listenUrl).toBe("http://127.0.0.1:3426");
  expect(snap.self.gatewayKey).toEqual({ ready: true, error: null, name: "magpie-link" });
  expect(snap.self.gatewayKey.secret).toBeUndefined();
  expect(snap.providerError).toBeNull();

  // 排序：在线优先，再按 deviceId
  expect(snap.peers.map((p) => p.deviceId)).toEqual(["peer-a", "peer-b", "peer-old"]);
  const a = snap.peers.find((p) => p.deviceId === "peer-a");
  expect(a).toMatchObject({
    online: true,
    bound: false,
    providerId: null,
    managed: false,
    keyAvailable: true,
    providerUrl: "http://127.0.0.1:3426/peer-a",
    suggestedProviderId: "peer-a",
  });
  const b = snap.peers.find((p) => p.deviceId === "peer-b");
  expect(b).toMatchObject({ online: true, bound: true, providerId: "peer-b", providerName: "My peer B", managed: false });
  // 外部手工添加的 provider 不算 managed
  expect(b.suggestedProviderId).toBe("peer-b");
  const old = snap.peers.find((p) => p.deviceId === "peer-old");
  expect(old).toMatchObject({
    online: false,
    bound: false,
    keyAvailable: false,
    providerUrl: "http://127.0.0.1:3426/peer-old",
  });

  // 只剩离线设备时排到后面；自己不会出现在列表里
  link.setOnline(["peer-old"]);
  link.setKeyFor("peer-old", "peer-old-key-999");
  const snap2 = binder.snapshot();
  expect(snap2.peers.map((p) => p.deviceId)).toEqual(["peer-old", "peer-a", "peer-b"]);
  expect(snap2.peers[0].keyAvailable).toBe(true);
  expect(snap2.peers.find((p) => p.deviceId === "peer-a").keyAvailable).toBe(false);

  // providers.json 损坏 → providerError 明确报出，状态仍可返回
  writeFileSync(join(configDir, "providers.json"), "{ broken");
  const snapBad = binder.snapshot();
  expect(snapBad.providerError).toContain("providers.json");
  // 仍然能从 link 得到在线设备
  expect(snapBad.peers.map((p) => p.deviceId)).toContain("peer-a");
});

test("binder.bind: 一键添加 Remote magpie provider，重复点击幂等，provider id 冲突自动避让", async () => {
  const { configDir, magpie, binder } = makeBinderSetup();
  const providers = parseProviders(configDir);
  expect(providers).toEqual([]);

  const r1 = await binder.bind("peer-a");
  expect(r1.ok).toBe(true);
  expect(r1.alreadyBound).toBe(false);
  expect(r1.providerId).toBe("peer-a");
  expect(r1.name).toBe("Magpie Link · peer-a");
  expect(r1.url).toBe("http://127.0.0.1:3426/peer-a");
  expect(magpie.calls.length).toBe(1);
  expect(magpie.calls[0].args).toEqual([
    "provider",
    "add",
    "remote-magpie",
    "peer-key-aaaa",
    "url=http://127.0.0.1:3426/peer-a",
    "id=peer-a",
    "name=Magpie Link · peer-a",
  ]);
  expect(magpie.calls[0].opts.timeoutMs).toBe(2000);

  const stored = parseProviders(configDir);
  expect(stored.length).toBe(1);
  expect(stored[0]).toMatchObject({ id: "peer-a", preset: "remote-magpie", key: "peer-key-aaaa" });

  // 绑定记录落盘 0600
  const bindingsFile = join(configDir, "plugin-data", "magpie-link", "bindings.json");
  const bindings = JSON.parse(readFileSync(bindingsFile, "utf8"));
  expect(bindings.version).toBe(1);
  expect(bindings.bindings["peer-a"]).toMatchObject({ providerId: "peer-a", managed: true, url: "http://127.0.0.1:3426/peer-a" });
  if (process.platform !== "win32") expect(statSync(bindingsFile).mode & 0o777).toBe(0o600);

  // 快照显示已绑定且 managed
  const p = binder.snapshot().peers.find((x) => x.deviceId === "peer-a");
  expect(p).toMatchObject({ bound: true, providerId: "peer-a", managed: true });

  // 再次点击：幂等，不重复调用 CLI
  const r2 = await binder.bind("peer-a");
  expect(r2.ok).toBe(true);
  expect(r2.alreadyBound).toBe(true);
  expect(r2.updated).toBe(false);
  expect(r2.providerId).toBe("peer-a");
  expect(magpie.calls.length).toBe(1);
  expect(parseProviders(configDir).length).toBe(1);

  // 已有同 id 的其他 provider → 自动改用 link- 前缀，不覆盖已有项
  writeProviders(configDir, [
    ...parseProviders(configDir),
    { id: "peer-b", name: "existing b", preset: "openai", key: "sk-keep", chat: "https://example.com/v1" },
  ]);
  const r3 = await binder.bind("peer-b");
  expect(r3.ok).toBe(true);
  expect(r3.providerId).toBe("link-peer-b");
  const list = parseProviders(configDir);
  expect(list.find((x) => x.id === "peer-b").preset).toBe("openai");
  expect(list.find((x) => x.id === "link-peer-b")).toMatchObject({ preset: "remote-magpie", key: "peer-key-bbbb" });
  expect(JSON.stringify(binder.snapshot())).not.toContain("peer-key-bbbb");
});

test("binder.bind: 校验参数与对端状态（缺密钥/离线/自己/未连接/非法 ID），错误码明确", async () => {
  const { link, magpie, binder } = makeBinderSetup();

  const expectErr = async (fn, status, code) => {
    try {
      await fn();
      throw new Error(`应当抛出 ${code}`);
    } catch (e) {
      expect(e).toBeInstanceOf(LinkError);
      expect(e.status).toBe(status);
      expect(e.code).toBe(code);
      expect(typeof e.message).toBe("string");
    }
  };

  await expectErr(() => binder.bind(""), 400, "bad_request");
  await expectErr(() => binder.bind("bad id!"), 400, "bad_request");
  await expectErr(() => binder.bind("home-dev"), 400, "cannot_bind_self");
  await expectErr(() => binder.bind("peer-old"), 409, "peer_offline");
  await expectErr(() => binder.bind("unknown-peer"), 409, "peer_offline");
  link.setKeyFor("peer-b", "");
  await expectErr(() => binder.bind("peer-b"), 409, "gateway_key_unavailable");
  expect(magpie.calls.length).toBe(0);

  link.setConnected(false);
  try {
    await binder.bind("peer-a");
    throw new Error("应当失败");
  } catch (e) {
    expect(e).toBeInstanceOf(LinkError);
    // 未连接中继时可能先报离线或先报未连接；都明确说明原因
    expect(e.status).toBe(409);
    expect(["relay_disconnected", "peer_offline"]).toContain(e.code);
  }
  expect(magpie.calls.length).toBe(0);
});

test("binder.bind: 托管绑定会同步更新 drift 的地址/密钥（provider set）", async () => {
  const { configDir, link, magpie, binder } = makeBinderSetup();
  await binder.bind("peer-a");
  expect(magpie.calls.length).toBe(1);

  // 对端换了新密钥，且本地 provider 密钥被改旧 → 再次 bind 触发 provider set
  link.setKeyFor("peer-a", "peer-key-aaaa-new");
  const list = parseProviders(configDir);
  list[0].key = "stale-key";
  list[0].chat = "http://127.0.0.1:3426/peer-a-old/v1";
  list[0].responses = "http://127.0.0.1:3426/peer-a-old/v1";
  list[0].anthropic = "http://127.0.0.1:3426/peer-a-old";
  writeProviders(configDir, list);

  const r = await binder.bind("peer-a");
  expect(r.ok).toBe(true);
  expect(r.alreadyBound).toBe(true);
  expect(r.updated).toBe(true);
  expect(r.providerId).toBe("peer-a");
  expect(magpie.calls.length).toBe(2);
  const setArgs = magpie.calls[1].args;
  expect(setArgs[0]).toBe("provider");
  expect(setArgs[1]).toBe("set");
  expect(setArgs[2]).toBe("peer-a");
  expect(setArgs).toContain("key=peer-key-aaaa-new");
  expect(setArgs).toContain("url=http://127.0.0.1:3426/peer-a");
  const updated = parseProviders(configDir)[0];
  expect(updated.key).toBe("peer-key-aaaa-new");
  expect(updated.chat).toBe("http://127.0.0.1:3426/peer-a/v1");

  // 已同步时不再调用 CLI
  const r2 = await binder.bind("peer-a");
  expect(r2.alreadyBound).toBe(true);
  expect(r2.updated).toBe(false);
  expect(magpie.calls.length).toBe(2);
});

test("binder.bind: CLI 失败返回 502 且保留错误输出；并发点击只添加一次；失败后若已存在则按已绑定处理", async () => {
  const { configDir, magpie, binder } = makeBinderSetup({}, { failAdd: "上游校验失败\n请检查 key" });
  try {
    await binder.bind("peer-a");
    throw new Error("应当失败");
  } catch (e) {
    expect(e).toBeInstanceOf(LinkError);
    expect(e.status).toBe(502);
    expect(e.code).toBe("provider_add_failed");
    expect(e.message).toContain("上游校验失败");
    expect(e.message).toContain("请检查 key");
  }
  expect(existsSync(join(configDir, "plugin-data", "magpie-link", "bindings.json"))).toBe(false);

  // 失败但 providers.json 里其实已经出现了同地址项（例如另一个进程刚加完）→ 当已绑定
  const dir2 = tempDir();
  const link2 = makeFakeLink();
  const magpie2 = makeFakeMagpie(dir2, {
    failAdd: "already added with that key",
    onAddBeforeReturn: async ({ key, kv }) => {
      writeProviders(dir2, [
        {
          id: kv.id,
          name: kv.name,
          preset: "remote-magpie",
          key,
          chat: `${kv.url}/v1`,
          responses: `${kv.url}/v1`,
          anthropic: kv.url,
        },
      ]);
    },
  });
  const binder2 = createProviderBinder({ link: link2, env: {}, configDir: dir2, runMagpie: magpie2.run, log, warn });
  const r = await binder2.bind("peer-a");
  expect(r.ok).toBe(true);
  expect(r.alreadyBound).toBe(true);
  expect(r.providerId).toBe("peer-a");

  // 并发点击：binder 串行执行，第二次看到已绑定，不重复 add
  const dir3 = tempDir();
  const link3 = makeFakeLink();
  const magpie3 = makeFakeMagpie(dir3, { addDelayMs: 60 });
  const binder3 = createProviderBinder({ link: link3, env: {}, configDir: dir3, runMagpie: magpie3.run, log, warn });
  const [a, b] = await Promise.all([binder3.bind("peer-a"), binder3.bind("peer-a")]);
  expect(a.providerId).toBe("peer-a");
  expect(b.providerId).toBe("peer-a");
  expect([a.alreadyBound, b.alreadyBound].sort()).toEqual([false, true]);
  expect(magpie3.calls.filter((c) => c.args[1] === "add").length).toBe(1);
  expect(parseProviders(dir3).length).toBe(1);
});

test("binder.reference: 按需返回含密钥的命令；不暴露在 snapshot 中", async () => {
  const { binder, link } = makeBinderSetup();
  const ref = binder.reference("peer-a");
  expect(ref).toEqual({
    ok: true,
    deviceId: "peer-a",
    providerId: "peer-a",
    url: "http://127.0.0.1:3426/peer-a",
    command: "magpie provider add remote-magpie peer-key-aaaa url=http://127.0.0.1:3426/peer-a id=peer-a",
  });
  expect(() => binder.reference("home-dev")).toThrow(LinkError);
  expect(() => binder.reference("bad id!")).toThrow(LinkError);
  expect(() => binder.reference("peer-old")).toThrow(LinkError);
  link.setKeyFor("peer-b", "");
  try {
    binder.reference("peer-b");
    throw new Error("应当失败");
  } catch (e) {
    expect(e.code).toBe("gateway_key_unavailable");
  }
});

test("binder.unbind: 仅能移除托管的 provider，幂等清理绑定记录", async () => {
  const { configDir, magpie, binder } = makeBinderSetup();
  // 不是托管绑定 → 拒绝
  writeProviders(configDir, [
    {
      id: "peer-b",
      name: "manual",
      preset: "remote-magpie",
      key: "peer-key-bbbb",
      chat: "http://127.0.0.1:3426/peer-b/v1",
      anthropic: "http://127.0.0.1:3426/peer-b",
    },
  ]);
  try {
    await binder.unbind("peer-b");
    throw new Error("应当失败");
  } catch (e) {
    expect(e).toBeInstanceOf(LinkError);
    expect(e.status).toBe(409);
    expect(e.code).toBe("not_managed");
  }
  expect(parseProviders(configDir).length).toBe(1);

  await binder.bind("peer-a");
  const before = magpie.calls.length;
  const r = await binder.unbind("peer-a");
  expect(r.ok).toBe(true);
  expect(r.removed).toBe("peer-a");
  expect(magpie.calls.length).toBe(before + 1);
  expect(magpie.calls.at(-1).args).toEqual(["provider", "rm", "peer-a"]);
  expect(parseProviders(configDir).some((p) => p.id === "peer-a")).toBe(false);
  expect(binder.snapshot().peers.find((p) => p.deviceId === "peer-a")).toMatchObject({ bound: false, managed: false });

  // 绑定记录已删除，再次解除按未托管处理
  try {
    await binder.unbind("peer-a");
    throw new Error("应当失败");
  } catch (e) {
    expect(e.code).toBe("not_managed");
  }
});

test("binder: providers.json 损坏时 snapshot 报 providerError，bind 返回 500", async () => {
  const { configDir, binder } = makeBinderSetup();
  writeFileSync(join(configDir, "providers.json"), "{ nope");
  expect(binder.snapshot().providerError).toContain("解析");
  try {
    await binder.bind("peer-a");
    throw new Error("应当失败");
  } catch (e) {
    expect(e).toBeInstanceOf(LinkError);
    expect(e.status).toBe(500);
    expect(e.code).toBe("providers_unreadable");
  }
});

// ---------- 页面服务 ----------

async function makePageSetup(linkOpts = {}, magpieOpts = {}) {
  const setup = makeBinderSetup(linkOpts, magpieOpts);
  await setup.keyManager.ensure();
  const page = startPageService({
    port: 0,
    link: setup.link,
    keyManager: setup.keyManager,
    binder: setup.binder,
    log,
    warn,
  });
  cleanups.push(() => page.stop());
  return { ...setup, page };
}

test("page service: 静态页面注入令牌、CSP、安全头与 Host/Origin/CORS 校验", async () => {
  const { page } = await makePageSetup();
  expect(page.host).toBe("127.0.0.1");
  expect(page.port).toBeGreaterThan(0);
  expect(page.token).toMatch(/^[0-9a-f]{48}$/);

  const htmlRes = await callPage(page, "/", { token: null });
  expect(htmlRes.status).toBe(200);
  const html = await htmlRes.text();
  expect(html).toContain(page.token);
  expect(html).not.toContain("__MAGPIE_LINK_TOKEN__");
  expect(htmlRes.headers.get("cache-control")).toBe("no-store");
  expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
  expect(htmlRes.headers.get("referrer-policy")).toBe("no-referrer");
  const csp = htmlRes.headers.get("content-security-policy");
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain(`http://127.0.0.1:${page.port}`);
  expect(csp).toContain("connect-src");
  expect(csp).toContain("frame-ancestors * wails:");
  expect(csp).toContain("base-uri 'none'");

  const jsRes = await callPage(page, "/app.js", { token: null });
  expect(jsRes.status).toBe(200);
  expect(jsRes.headers.get("content-type")).toContain("text/javascript");
  expect(await jsRes.text()).toContain("x-magpie-link-token");
  const cssRes = await callPage(page, "/style.css", { token: null });
  expect(cssRes.status).toBe(200);
  expect(cssRes.headers.get("content-type")).toContain("text/css");
  expect((await callPage(page, "/nope", { token: null })).status).toBe(404);
  expect((await callPage(page, "/../package.json", { token: null })).status).toBe(404);

  // Host 头必须是本服务回环地址，防 DNS rebinding
  const evilHost = await rawHttp(
    page.port,
    "GET / HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n",
  );
  expect(evilHost).toStartWith("HTTP/1.1 403");
  const wrongPortHost = await rawHttp(
    page.port,
    `GET / HTTP/1.1\r\nHost: 127.0.0.1:${page.port + 1}\r\nConnection: close\r\n\r\n`,
  );
  expect(wrongPortHost).toStartWith("HTTP/1.1 403");
  const okHost = await rawHttp(
    page.port,
    `GET /_does_not_exist HTTP/1.1\r\nHost: 127.0.0.1:${page.port}\r\nConnection: close\r\n\r\n`,
  );
  expect(okHost).toStartWith("HTTP/1.1 404");
  const okLocalhost = await rawHttp(
    page.port,
    `GET /_does_not_exist HTTP/1.1\r\nHost: localhost:${page.port}\r\nConnection: close\r\n\r\n`,
  );
  expect(okLocalhost).toStartWith("HTTP/1.1 404");

  // 其它网站 Origin 一律拒绝（即使带令牌）
  const evilOrigin = await callPage(page, "/api/status", { origin: "https://evil.example" });
  expect(evilOrigin.status).toBe(403);
  const evilOriginHtml = await callPage(page, "/", { token: null, origin: "https://evil.example" });
  expect(evilOriginHtml.status).toBe(403);

  // 沙盒 frame（Origin: null）：预检通过并带 CORS 头
  const preflight = await callPage(page, "/api/bind", {
    method: "OPTIONS",
    token: null,
    origin: "null",
    headers: { "access-control-request-method": "POST", "access-control-request-headers": "content-type, x-magpie-link-token" },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe("null");
  expect(preflight.headers.get("vary")).toBe("Origin");
  expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
  expect(preflight.headers.get("access-control-allow-headers")).toContain("x-magpie-link-token");
  expect(preflight.headers.get("access-control-allow-headers")).toContain("content-type");

  const evilPreflight = await callPage(page, "/api/bind", {
    method: "OPTIONS",
    token: null,
    origin: "https://evil.example",
  });
  expect(evilPreflight.status).toBe(403);

  // 自身 loopback origin 允许（桌面直开页面同源 fetch 时）
  const ownOrigin = await callPage(page, "/api/status", { origin: `http://127.0.0.1:${page.port}` });
  expect(ownOrigin.status).toBe(200);
  expect(ownOrigin.headers.get("access-control-allow-origin")).toBe(`http://127.0.0.1:${page.port}`);

  // API 令牌校验
  const noToken = await callPage(page, "/api/status", { token: null, origin: "null" });
  expect(noToken.status).toBe(401);
  expect(noToken.headers.get("access-control-allow-origin")).toBe("null");
  const noTokenBody = await noToken.json();
  expect(noTokenBody.ok).toBe(false);
  expect(noTokenBody.error.code).toBe("unauthorized");
  const badToken = await callPage(page, "/api/status", { token: "0".repeat(48) });
  expect(badToken.status).toBe(401);
  expect((await callPage(page, "/api/status")).status).toBe(200);
});

test("page service: /api/status 返回面板状态且不含密钥；bind/reference/unbind 全流程", async () => {
  const { configDir, magpie, page } = await makePageSetup();

  const stRes = await callPage(page, "/api/status", { origin: "null" });
  expect(stRes.status).toBe(200);
  expect(stRes.headers.get("access-control-allow-origin")).toBe("null");
  expect(stRes.headers.get("cache-control")).toBe("no-store");
  const stText = await stRes.text();
  expect(stText).not.toContain("peer-key-aaaa");
  expect(stText).not.toContain("peer-key-bbbb");
  expect(stText).not.toContain("mlk_");
  const st = JSON.parse(stText);
  expect(st.ok).toBe(true);
  expect(st.self.deviceId).toBe("home-dev");
  expect(st.self.gatewayKey).toEqual({ ready: true, error: null, name: "magpie-link" });
  expect(st.peers.map((p) => p.deviceId)).toEqual(["peer-a", "peer-b", "peer-old"]);

  // 方法限制
  expect((await callPage(page, "/api/bind")).status).toBe(405);
  expect((await callPage(page, "/api/status", { method: "POST", body: {} })).status).toBe(405);
  expect((await callPage(page, "/api/nope")).status).toBe(404);

  // POST 必须是 application/json
  const notJson = await callPage(page, "/api/bind", { method: "POST", body: '{"deviceId":"peer-a"}', contentType: "text/plain" });
  expect(notJson.status).toBe(415);
  const badJson = await callPage(page, "/api/bind", { method: "POST", body: "{oops", contentType: "application/json" });
  expect(badJson.status).toBe(400);
  expect((await badJson.json()).error.code).toBe("bad_json");
  const arrJson = await callPage(page, "/api/bind", { method: "POST", body: "[]", contentType: "application/json" });
  expect(arrJson.status).toBe(400);

  // 业务错误以 JSON 返回，带 CORS 头
  const offline = await callPage(page, "/api/bind", { method: "POST", body: { deviceId: "peer-old" }, origin: "null" });
  expect(offline.status).toBe(409);
  expect(offline.headers.get("access-control-allow-origin")).toBe("null");
  const offBody = await offline.json();
  expect(offBody.ok).toBe(false);
  expect(offBody.error.code).toBe("peer_offline");
  expect(offBody.error.message).toContain("peer-old");

  // 一键绑定
  const bindRes = await callPage(page, "/api/bind", { method: "POST", body: { deviceId: "peer-a" }, origin: "null" });
  expect(bindRes.status).toBe(200);
  expect(bindRes.headers.get("access-control-allow-origin")).toBe("null");
  const bound = await bindRes.json();
  expect(bound.ok).toBe(true);
  expect(bound.providerId).toBe("peer-a");
  expect(bound.alreadyBound).toBe(false);
  expect(magpie.calls.some((c) => c.args[0] === "provider" && c.args[1] === "add")).toBe(true);
  expect(parseProviders(configDir).some((p) => p.id === "peer-a")).toBe(true);

  const st2 = await (await callPage(page, "/api/status")).json();
  expect(st2.peers.find((p) => p.deviceId === "peer-a")).toMatchObject({ bound: true, managed: true, providerId: "peer-a" });

  // 重复绑定幂等
  const bindAgain = await (await callPage(page, "/api/bind", { method: "POST", body: { deviceId: "peer-a" } })).json();
  expect(bindAgain.ok).toBe(true);
  expect(bindAgain.alreadyBound).toBe(true);

  // 配置参考包含密钥（仅按需返回）
  const refRes = await callPage(page, "/api/reference", { method: "POST", body: { deviceId: "peer-b" } });
  expect(refRes.status).toBe(200);
  const ref = await refRes.json();
  expect(ref.ok).toBe(true);
  expect(ref.command).toBe("magpie provider add remote-magpie peer-key-bbbb url=http://127.0.0.1:3426/peer-b id=peer-b");
  expect(refRes.headers.get("cache-control")).toBe("no-store");

  // 解除绑定
  const un = await callPage(page, "/api/unbind", { method: "POST", body: { deviceId: "peer-a" } });
  expect(un.status).toBe(200);
  expect((await un.json()).removed).toBe("peer-a");
  expect(parseProviders(configDir).some((p) => p.id === "peer-a")).toBe(false);
  const st3 = await (await callPage(page, "/api/status")).json();
  expect(st3.peers.find((p) => p.deviceId === "peer-a")).toMatchObject({ bound: false, managed: false });
});

test("page service: 面板静态资源包含全部必要交互元素（一键绑定按钮/状态/复制参考）", async () => {
  const { page } = await makePageSetup();
  const html = await (await callPage(page, "/")).text();
  for (const id of [
    'id="relay-pill"',
    'id="group-chip"',
    'id="self-id"',
    'id="relay-url"',
    'id="listen-url"',
    'id="key-state"',
    'id="retry-key"',
    'id="devices"',
    'id="empty"',
    'id="banner"',
    'id="toast"',
  ]) {
    expect(html).toContain(id);
  }
  expect(html).toContain('<meta name="magpie-link-token"');
  const js = await (await callPage(page, "/app.js")).text();
  expect(js).toContain("一键绑定 Provider");
  expect(js).toContain("api/bind");
  expect(js).toContain("api/reference");
  expect(js).toContain("api/unbind");
  expect(js).toContain("api/retry-key");
  expect(js).toContain("x-magpie-link-token");
});

test("page service: /api/retry-key 强制重试注册并同步密钥到 link", async () => {
  const configDir = tempDir();
  const link = makeFakeLink();
  let ready = false;
  const ensureCalls = [];
  const keyManager = {
    snapshot: () => ({ ready, error: ready ? null : "上次注册失败", name: "magpie-link" }),
    secret: () => (ready ? "mlk_retry_secret_123456" : ""),
    ensure: async (opts = {}) => {
      ensureCalls.push(opts);
      ready = true;
      return { ready: true, error: null, secret: "mlk_retry_secret_123456", name: "magpie-link" };
    },
  };
  const binder = {
    snapshot: () => ({
      ok: true,
      self: { deviceId: "home-dev", gatewayKey: keyManager.snapshot() },
      peers: [],
      providerError: null,
    }),
  };
  const page = startPageService({ port: 0, link, keyManager, binder, log, warn });
  cleanups.push(() => page.stop());

  const res = await callPage(page, "/api/retry-key", { method: "POST", body: {} });
  expect(res.status).toBe(200);
  expect(ensureCalls.length).toBe(1);
  expect(ensureCalls[0].force).toBe(true);
  expect(link.sharedKey).toBe("mlk_retry_secret_123456");
  const data = await res.json();
  expect(data.self.gatewayKey.ready).toBe(true);
});

test("page service: 端口被占用时报错包含 pagePort 提示", async () => {
  const setup = makeBinderSetup();
  const blocker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
  cleanups.push(() => blocker.stop(true));
  let err;
  try {
    startPageService({ port: blocker.port, link: setup.link, binder: setup.binder, log, warn });
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(Error);
  expect(err.message).toContain("pagePort");
});

// ---------- 插件入口与 manifest ----------

test("startApp: 启动密钥准备、绑定器与页面服务，页面 API 可驱动一键绑定", async () => {
  const configDir = tempDir();
  const env = { HOME: tempDir(), XDG_CONFIG_HOME: tempDir() };
  const link = makeFakeLink({ deviceId: "app-home" });
  const magpie = makeFakeMagpie(configDir);
  const pagePort = await freePort();

  const app = await startApp(
    { pagePort },
    { env, configDir, runMagpie: magpie.run, link, log, warn },
  );
  cleanups.push(() => app.stop());

  expect(app.page).toBeTruthy();
  expect(app.page.port).toBe(pagePort);
  const keyState = await app.keyPromise;
  expect(keyState.ready).toBe(true);
  expect(link.sharedKey).toBe(app.keyManager.secret());
  expect(app.keyManager.secret()).toMatch(/^mlk_/);
  expect(magpie.calls[0].args.slice(0, 3)).toEqual(["gateway-key", "add", "magpie-link"]);

  const status = await callPage(app.page, "/api/status");
  expect(status.status).toBe(200);
  const body = await status.json();
  expect(body.self.deviceId).toBe("app-home");
  expect(body.self.gatewayKey.ready).toBe(true);
  expect(body.peers.map((p) => p.deviceId)).toContain("peer-a");

  const bind = await callPage(app.page, "/api/bind", { method: "POST", body: { deviceId: "peer-a" } });
  expect(bind.status).toBe(200);
  const bindBody = await bind.json();
  expect(bindBody.ok).toBe(true);
  expect(parseProviders(configDir)[0].id).toBe("peer-a");

  app.stop();
  expect(link.stopped).toBe(true);
  let refused = false;
  try {
    await fetch(`http://127.0.0.1:${pagePort}/`);
  } catch {
    refused = true;
  }
  expect(refused).toBe(true);
});

test("startApp: 非法 pagePort 回退默认并告警；页面端口被占用时不阻塞隧道启动", async () => {
  const configDir = tempDir();
  const link = makeFakeLink();
  const magpie = makeFakeMagpie(configDir);
  let warned = "";
  const blocker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
  cleanups.push(() => blocker.stop(true));

  const app = await startApp(
    { pagePort: blocker.port },
    { env: {}, configDir, runMagpie: magpie.run, link, warn: (m) => (warned += String(m) + "\n"), log },
  );
  cleanups.push(() => app.stop());
  await app.keyPromise;
  expect(app.page).toBeNull();
  expect(warned).toContain("pagePort");
  expect(link.sharedKey).toMatch(/^mlk_/);
});

test("package.json manifest 声明了 Magpie 页面与文件，且 landing 页可通过 bridge 跳转", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  expect(pkg.main).toBe("./index.mjs");
  expect(pkg.files).toContain("page");
  expect(pkg.files).toContain("ui");
  expect(pkg.keywords).toContain("magpie-page");
  expect(pkg.magpie.page).toEqual({
    title: "Magpie Link",
    titles: { en: "Magpie Link", zh: "Magpie Link" },
    file: "page/index.html",
    icon: "page/icon.svg",
    service: { port: 3427, option: "pagePort" },
  });
  expect(pkg.magpie.options.pagePort).toBe(3427);
  expect(pkg.magpie.icon).toStartWith("data:image/svg+xml;base64,");

  for (const f of ["page/index.html", "page/boot.js", "page/icon.svg", "ui/index.html", "ui/app.js", "ui/style.css", "index.mjs", "lib/magpie.mjs", "lib/page-service.mjs", "lib/paths.mjs"]) {
    expect(existsSync(join(ROOT, f))).toBe(true);
  }
  const landing = readFileSync(join(ROOT, "page/index.html"), "utf8");
  expect(landing).toContain('<script src="_magpie/bridge.js"></script>');
  expect(landing).toContain('<script src="boot.js"></script>');
  expect(landing).toContain("http://127.0.0.1:3427/");
  const boot = readFileSync(join(ROOT, "page/boot.js"), "utf8");
  expect(boot).toContain("magpie?.options?.get");
  expect(boot).toContain("pagePort");
  expect(boot).toContain("magpie?.service");
  expect(boot).toContain("abs.protocol");
  expect(boot).toContain("https:");
  expect(existsSync(join(ROOT, "page/icon.svg"))).toBe(true);
});
