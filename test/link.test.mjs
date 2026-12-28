// Magpie Link 端到端测试（分组配对版）：
//   bun test test/link.test.mjs
//
// 不接触真实 Magpie 配置：用本地假网关模拟两端 Magpie 网关，插件、中继都走真实代码路径。

import { test, expect, afterAll } from "bun:test";
import net from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay, loadConfig, validGroup } from "../relay/server.mjs";
import { startLink, normalizeRelayUrl, normalizeConfig, normalizeGroup, autoDeviceId } from "../lib/link.mjs";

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

async function waitFor(fn, { timeout = 5000, interval = 25, label = "condition" } = {}) {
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

/** 简化版假 Magpie 网关：模拟两端真实的 Magpie 网关。 */
function startFakeGateway(name) {
  const seen = [];
  const aborts = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const headers = Object.fromEntries(req.headers.entries());
      const method = req.method;
      const body = method === "GET" || method === "HEAD" ? null : Buffer.from(await req.arrayBuffer());
      const rec = { name, method, path, search: url.search, headers, body, at: Date.now() };
      seen.push(rec);

      if (path === "/v1/models") {
        return Response.json({
          who: name,
          object: "list",
          data: [{ id: "demo-model", object: "model" }],
          echo: {
            via: headers.via ?? null,
            xff: headers["x-forwarded-for"] ?? null,
            from: headers["x-magpie-link-from"] ?? null,
          },
        });
      }
      if (path === "/v1/echo") {
        return Response.json({
          who: name,
          method,
          path,
          search: url.search,
          headers,
          bodyBase64: body ? body.toString("base64") : null,
          bodyLength: body ? body.length : 0,
        });
      }
      if (path === "/v1/sse") {
        const enc = new TextEncoder();
        let timer;
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(enc.encode("data: one\n\n"));
            const t1 = setTimeout(() => controller.enqueue(enc.encode("data: two\n\n")), 120);
            const t2 = setTimeout(() => {
              controller.enqueue(enc.encode("data: [DONE]\n\n"));
              controller.close();
            }, 260);
            timer = () => {
              clearTimeout(t1);
              clearTimeout(t2);
            };
          },
          cancel() {
            timer?.();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        });
      }
      if (path === "/v1/auth") {
        if (headers.authorization !== "Bearer good-key" && headers["x-api-key"] !== "good-key") {
          return Response.json({ error: "invalid gateway key" }, { status: 401, headers: { "www-authenticate": "Bearer" } });
        }
        return Response.json({ ok: true, via: headers.via ?? null });
      }
      if (path === "/v1/no-content") {
        return new Response(null, { status: 204, headers: { "x-demo": "yes" } });
      }
      if (path === "/v1/redirect") {
        return new Response(null, { status: 302, headers: { location: "https://example.com/next" } });
      }
      if (path === "/v1/cookies") {
        const h = new Headers({ "content-type": "text/plain" });
        h.append("set-cookie", "a=1; Path=/");
        h.append("set-cookie", "b=2; Path=/");
        return new Response("ok", { status: 200, headers: h });
      }
      if (path === "/v1/big") {
        const size = Number(url.searchParams.get("size") || 0) || 1024;
        const buf = new Uint8Array(size);
        for (let i = 0; i < size; i++) buf[i] = (i * 31 + 7) % 251;
        return new Response(buf, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
      if (path === "/v1/slow-json") {
        req.signal.addEventListener("abort", () => aborts.push(Date.now()));
        await new Promise((resolve) => setTimeout(resolve, Number(url.searchParams.get("ms") || 200)));
        if (req.signal.aborted) return new Response("aborted", { status: 499 });
        return Response.json({ who: name, delayed: true, n: Number(url.searchParams.get("n") || 0) });
      }
      if (path === "/v1/boom") {
        return new Response("upstream exploded", { status: 500, headers: { "x-boom": "1", "content-type": "text/plain" } });
      }
      return Response.json({ error: "not found", path, who: name }, { status: 404 });
    },
  });
  return { server, port: server.port, seen, aborts, url: `http://127.0.0.1:${server.port}` };
}

/**
 * 构建一个最小配对世界：一台零配置中继 + 两个同组设备（home、company）。
 * 插件只传 relayUrl / group / localGatewayUrl / listenPort（deviceId 显式给便于断言）。
 */
async function makeWorld({ group = "team-" + Math.random().toString(36).slice(2, 8) } = {}) {
  const relay = startRelay({ host: "127.0.0.1", port: 0, tls: null });
  cleanups.push(() => relay.stop());
  const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
  const gwHome = startFakeGateway("home");
  const gwCompany = startFakeGateway("company");
  cleanups.push(() => gwHome.server.stop(true));
  cleanups.push(() => gwCompany.server.stop(true));
  const portHome = await freePort();
  const portCompany = await freePort();
  const linkHome = startLink(
    { relayUrl, group, deviceId: "home", localGatewayUrl: gwHome.url, listenPort: portHome },
    { log, warn },
  );
  const linkCompany = startLink(
    { relayUrl, group, deviceId: "company", localGatewayUrl: gwCompany.url, listenPort: portCompany },
    { log, warn },
  );
  cleanups.push(() => linkHome.stop());
  cleanups.push(() => linkCompany.stop());
  await waitFor(
    () =>
      linkHome.status().connected &&
      linkCompany.status().connected &&
      linkHome.status().online.includes("company") &&
      linkCompany.status().online.includes("home"),
    { label: "同组隧道已连接" },
  );
  return { relay, relayUrl, group, gwHome, gwCompany, linkHome, linkCompany, portHome, portCompany };
}

// ---------- 单元测试 ----------

test("normalizeRelayUrl: http(s) 自动转 ws(s)，裸路径补 /ws", () => {
  expect(normalizeRelayUrl("https://relay.example.com")).toBe("wss://relay.example.com/ws");
  expect(normalizeRelayUrl("http://1.2.3.4:8787/")).toBe("ws://1.2.3.4:8787/ws");
  expect(normalizeRelayUrl("wss://relay.example.com/custom")).toBe("wss://relay.example.com/custom");
  // 只有公网 IP + 端口时可以直接写 IP:端口（省略协议按 ws:// 处理）
  expect(normalizeRelayUrl("1.2.3.4:8787")).toBe("ws://1.2.3.4:8787/ws");
  expect(normalizeRelayUrl("1.2.3.4:8787/ws")).toBe("ws://1.2.3.4:8787/ws");
  expect(normalizeRelayUrl("http://1.2.3.4:8787")).toBe("ws://1.2.3.4:8787/ws");
  expect(() => normalizeRelayUrl("ftp://x")).toThrow();
  expect(() => normalizeRelayUrl("not a url")).toThrow();
});

test("normalizeGroup: 自定义分组名校验", () => {
  expect(normalizeGroup("  my-team  ")).toBe("my-team");
  expect(normalizeGroup("家庭组-1")).toBe("家庭组-1");
  expect(() => normalizeGroup("")).toThrow(/group/);
  expect(() => normalizeGroup("   ")).toThrow(/group/);
  expect(() => normalizeGroup("a".repeat(65))).toThrow(/64/);
  expect(() => normalizeGroup("a\nb")).toThrow(/控制字符/);
  expect(validGroup("ok-group")).toBe(true);
  expect(validGroup("")).toBe(false);
});

test("normalizeConfig: 最少只要 relayUrl + group，其余自动填默认值", () => {
  // 必填校验
  expect(() => normalizeConfig({}, {}, { warn })).toThrow(/relayUrl、group/);
  expect(() => normalizeConfig({ relayUrl: "wss://x/ws" }, {}, { warn })).toThrow(/group/);
  expect(() => normalizeConfig({ group: "g" }, {}, { warn })).toThrow(/relayUrl/);

  // 自动生成并持久化 deviceId（不污染真实配置目录）
  const tmp = mkdtempSync(join(tmpdir(), "magpie-link-test-"));
  cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: tmp };
  const cfg = normalizeConfig({ relayUrl: "https://relay.example.com", group: " my-team " }, env, { warn });
  expect(cfg.relayUrl).toBe("wss://relay.example.com/ws");
  expect(cfg.group).toBe("my-team");
  expect(cfg.listenPort).toBe(3426);
  expect(cfg.listenHost).toBe("127.0.0.1");
  expect(cfg.localGatewayUrl).toBe("http://127.0.0.1:3425");
  expect(cfg.deviceId).toMatch(/^[a-z0-9._-]+-[0-9a-f]{4}$/);
  expect(autoDeviceId(env)).toBe(cfg.deviceId); // 再次读取保持稳定
  const saved = readFileSync(join(tmp, "magpie", "plugin-data", "magpie-link", "device-id"), "utf8").trim();
  expect(saved).toBe(cfg.deviceId);

  // 自定义端口、显式 deviceId
  const full = normalizeConfig(
    { relayUrl: "wss://x/ws", group: "g", deviceId: "office-mac", listenPort: 39001, localGatewayUrl: "http://127.0.0.1:3425/" },
    env,
    { warn },
  );
  expect(full.deviceId).toBe("office-mac");
  expect(full.listenPort).toBe(39001);
  expect(full.localGatewayUrl).toBe("http://127.0.0.1:3425");

  // 校验非法值
  expect(() => normalizeConfig({ relayUrl: "wss://x/ws", group: "g", deviceId: "v1" }, env, { warn })).toThrow(/保留名称/);
  expect(() => normalizeConfig({ relayUrl: "wss://x/ws", group: "g", deviceId: "bad id" }, env, { warn })).toThrow(/deviceId/);
  expect(() => normalizeConfig({ relayUrl: "wss://x/ws", group: "g", listenPort: 70000 }, env, { warn })).toThrow(/listenPort/);
  expect(() => normalizeConfig({ relayUrl: "wss://x/ws", group: "g", listenPort: 3425 }, env, { warn })).toThrow(/不能与本机 Magpie 网关端口/);
  // 网关端口与默认监听端口冲突时给出明确提示
  expect(() => normalizeConfig({ relayUrl: "wss://x/ws", group: "g" }, { ...env, MAGPIE_ADDR: "127.0.0.1:3426" }, { warn })).toThrow(
    /listenPort 3426/,
  );
  expect(
    normalizeConfig({ relayUrl: "wss://x/ws", group: "g", listenPort: 3512 }, { ...env, MAGPIE_ADDR: "127.0.0.1:3426" }, { warn }).listenPort,
  ).toBe(3512);
  // 默认只允许监听回环
  expect(() => normalizeConfig({ relayUrl: "wss://x/ws", group: "g", listenHost: "0.0.0.0" }, env, { warn })).toThrow(/回环/);
  expect(
    normalizeConfig({ relayUrl: "wss://x/ws", group: "g", listenHost: "0.0.0.0", allowNonLoopbackListen: true }, env, { warn }).listenHost,
  ).toBe("0.0.0.0");
});

// ---------- 中继：零配置 + 分组房间 ----------

test("中继零配置：loadConfig 不需要任何设备/密钥配置", () => {
  const cfg = loadConfig({});
  expect(cfg.host).toBe("127.0.0.1");
  expect(cfg.port).toBe(8787);
  expect(cfg.tlsCert).toBeUndefined();
  expect(loadConfig({ RELAY_HOST: "0.0.0.0", RELAY_PORT: "9443" })).toMatchObject({ host: "0.0.0.0", port: 9443 });
  expect(() => loadConfig({ RELAY_PORT: "abc" })).toThrow(/RELAY_PORT/);
  expect(() => loadConfig({ RELAY_TLS_CERT: "/nope.pem" })).toThrow(/TLS/);
});

test("中继：/healthz、非法 hello 被拒绝、不同分组互相隔离", async () => {
  const relay = startRelay({ host: "127.0.0.1", port: 0, tls: null });
  cleanups.push(() => relay.stop());
  const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;
  const health = await fetch(`http://127.0.0.1:${relay.port}/healthz`).then((r) => r.json());
  expect(health).toMatchObject({ ok: true, service: "magpie-link-relay", groups: 0, online: 0 });

  // 非 WebSocket 访问 /ws → 426
  expect((await fetch(`http://127.0.0.1:${relay.port}/ws`)).status).toBe(426);

  // 缺少 group 的 hello → bad_request + close 4002
  const badEvents = [];
  await new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => ws.send(JSON.stringify({ type: "hello", device: "only-device" }));
    ws.onmessage = (e) => badEvents.push(JSON.parse(e.data));
    ws.onclose = (e) => {
      badEvents.push({ close: e.code });
      resolve();
    };
    setTimeout(resolve, 1500);
  });
  expect(badEvents.some((e) => e.type === "hello_error" && e.code === "bad_request")).toBe(true);
  expect(badEvents.some((e) => e.close === 4002)).toBe(true);

  // 同组互见，不同组不可见
  const open = (group, device) =>
    new Promise((resolve) => {
      const ev = [];
      const ws = new WebSocket(wsUrl);
      ws.onopen = () => ws.send(JSON.stringify({ type: "hello", group, device }));
      ws.onmessage = (e) => ev.push(JSON.parse(e.data));
      setTimeout(() => resolve({ ws, ev }), 150);
    });
  const a = await open("group-A", "home");
  const b = await open("group-A", "company");
  const c = await open("group-B", "eve");
  await waitFor(
    () =>
      b.ev.some((m) => m.type === "welcome" && m.online.includes("home")) &&
      a.ev.some((m) => (m.type === "presence" || m.type === "welcome") && m.online.includes("company")),
    { label: "同组互相可见" },
  );
  const cWelcome = c.ev.find((m) => m.type === "welcome");
  expect(cWelcome.online).toEqual([]);
  expect(a.ev.some((m) => m.type === "welcome" && m.online.includes("eve"))).toBe(false);

  const health2 = await fetch(`http://127.0.0.1:${relay.port}/healthz`).then((r) => r.json());
  expect(health2).toMatchObject({ groups: 2, online: 3 });

  a.ws.close();
  b.ws.close();
  c.ws.close();
});

test("中继：同组同一 deviceId 新连接接管旧连接（旧连接收到 4001）", async () => {
  const relay = startRelay({ host: "127.0.0.1", port: 0, tls: null });
  cleanups.push(() => relay.stop());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const open = () =>
    new Promise((resolve) => {
      const ev = [];
      const ws = new WebSocket(url);
      ws.onopen = () => ws.send(JSON.stringify({ type: "hello", group: "g-takeover", device: "d1" }));
      ws.onmessage = (e) => ev.push(JSON.parse(e.data));
      ws.onclose = (e) => ev.push({ close: e.code, reason: e.reason });
      setTimeout(() => resolve({ ws, ev }), 150);
    });
  const a = await open();
  expect(a.ev.some((e) => e.type === "welcome")).toBe(true);
  const b = await open();
  expect(b.ev.some((e) => e.type === "welcome")).toBe(true);
  await waitFor(() => a.ev.some((e) => e.close === 4001), { label: "旧连接收到 4001" });
  a.ws.close();
  b.ws.close();
});

// ---------- 端到端：分组配对 ----------

test("端到端：两端只写相同 group 自动配对；根路径自动路由、显式设备前缀、状态接口", async () => {
  const { gwHome, gwCompany, linkHome, linkCompany, portHome, portCompany, group } = await makeWorld();

  // 状态接口（本机回环诊断）
  const st = await fetch(`http://127.0.0.1:${portHome}/__magpie_link/status`).then((r) => r.json());
  expect(st).toMatchObject({ ok: true, connected: true, group, deviceId: "home", online: ["company"] });
  expect(st.listening).toEqual({ host: "127.0.0.1", port: portHome });
  expect(linkCompany.status().online).toEqual(["home"]);

  // 组内只有一台其他设备：根路径 /v1/models 自动路由到 company
  const res = await fetch(`http://127.0.0.1:${portHome}/v1/models?x=1`, {
    headers: { authorization: "Bearer good-key", "x-custom-header": "magpie-test" },
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  expect(data.who).toBe("company");
  expect(data.echo.from).toBe("home");
  // 让本机 Magpie 网关把请求当作“经代理/隧道而来”的标记（触发网关密钥校验）
  expect(data.echo.via).toContain("magpie-link");
  expect(data.echo.xff).toBe("magpie-link");
  const rec = gwCompany.seen.find((r) => r.path === "/v1/models");
  expect(rec.method).toBe("GET");
  expect(rec.search).toBe("?x=1");
  expect(rec.headers.authorization).toBe("Bearer good-key");
  expect(rec.headers["x-custom-header"]).toBe("magpie-test");
  expect(rec.headers.host).toBe(new URL(gwCompany.url).host);

  // 显式设备前缀 /<deviceId>/v1/models 也路由到 company，且前缀被剥掉
  const explicit = await fetch(`http://127.0.0.1:${portHome}/company/v1/models`);
  expect(explicit.status).toBe(200);
  expect((await explicit.json()).who).toBe("company");
  expect(gwCompany.seen.at(-1).path).toBe("/v1/models");

  // 反向：company 根路径自动路由到 home
  const back = await fetch(`http://127.0.0.1:${portCompany}/v1/models`, { headers: { authorization: "Bearer good-key" } });
  expect(back.status).toBe(200);
  const backData = await back.json();
  expect(backData.who).toBe("home");
  expect(backData.echo.from).toBe("company");
  expect(gwHome.seen.some((r) => r.path === "/v1/models")).toBe(true);

  // 不存在的设备前缀且组内只有一台其他设备时，按“网关 API 路径”处理并自动路由（这里是 404 透传）
  const notApi = await fetch(`http://127.0.0.1:${portHome}/unknown-api-path`);
  expect(notApi.status).toBe(404);
  expect((await notApi.json()).who).toBe("company");
  expect(linkHome.status().online).toEqual(["company"]);
});

test("多设备分组：根路径歧义提示、显式设备前缀选路、离线对端识别", async () => {
  const { relayUrl, group, gwCompany, gwHome, linkHome, linkCompany, portHome } = await makeWorld();
  const gwOffice = startFakeGateway("office");
  cleanups.push(() => gwOffice.server.stop(true));
  const portOffice = await freePort();
  const linkOffice = startLink(
    { relayUrl, group, deviceId: "office", localGatewayUrl: gwOffice.url, listenPort: portOffice },
    { log, warn },
  );
  cleanups.push(() => linkOffice.stop());
  await waitFor(
    () =>
      linkHome.status().online.includes("office") &&
      linkOffice.status().online.includes("home") &&
      linkCompany.status().online.includes("office"),
    { label: "office 加入分组" },
  );

  // 两台其他设备在线：根路径返回 400 ambiguous_peer，并列出在线设备
  const amb = await fetch(`http://127.0.0.1:${portHome}/v1/models`);
  expect(amb.status).toBe(400);
  const ambBody = await amb.json();
  expect(ambBody.error.code).toBe("ambiguous_peer");
  expect(ambBody.error.message).toContain("company");
  expect(ambBody.error.message).toContain("office");

  // 显式前缀选路
  const toOffice = await fetch(`http://127.0.0.1:${portHome}/office/v1/models`);
  expect(toOffice.status).toBe(200);
  expect((await toOffice.json()).who).toBe("office");
  const toCompany = await fetch(`http://127.0.0.1:${portHome}/company/v1/models`);
  expect(toCompany.status).toBe(200);
  expect((await toCompany.json()).who).toBe("company");

  // office 离线后：显式前缀仍识别为离线对端 → 502 peer_offline；根路径只剩一台 → 自动路由到 company
  linkOffice.stop();
  await waitFor(() => !linkHome.status().online.includes("office"), { label: "office 离线" });
  const off = await fetch(`http://127.0.0.1:${portHome}/office/v1/models`);
  expect(off.status).toBe(502);
  const offBody = await off.json();
  expect(offBody.error.code).toBe("peer_offline");
  expect(offBody.error.message).toContain("office");

  const auto = await fetch(`http://127.0.0.1:${portHome}/v1/models`);
  expect(auto.status).toBe(200);
  expect((await auto.json()).who).toBe("company");

  // 基础卫生：office 离线后，company 看到的在线对端只剩 home
  await waitFor(() => !linkCompany.status().online.includes("office"), { label: "company 感知 office 离线" });
  expect(linkCompany.status().online).toEqual(["home"]);
  expect(gwHome.seen.length).toBe(0);
  expect(gwCompany.seen.some((r) => r.path === "/v1/models")).toBe(true);
});

test("不同分组完全隔离：另一分组里的同名设备不会被路由到", async () => {
  const w1 = await makeWorld({ group: "alpha-" + Math.random().toString(36).slice(2, 6) });
  const w2 = await makeWorld({ group: "beta-" + Math.random().toString(36).slice(2, 6) });
  const r1 = await fetch(`http://127.0.0.1:${w1.portHome}/v1/models`);
  const d1 = await r1.json();
  expect(d1.who).toBe("company");
  const r2 = await fetch(`http://127.0.0.1:${w2.portHome}/v1/models`);
  const d2 = await r2.json();
  expect(d2.who).toBe("company");
  // 两个分组各用各的假网关
  expect(w1.gwCompany.seen.length).toBeGreaterThan(0);
  expect(w2.gwCompany.seen.length).toBeGreaterThan(0);
  expect(w1.linkHome.status().group).not.toBe(w2.linkHome.status().group);
});

test("流式响应（SSE）逐块转发，不整体缓冲", async () => {
  const { portHome } = await makeWorld();
  const t0 = Date.now();
  const res = await fetch(`http://127.0.0.1:${portHome}/v1/sse`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  expect(res.headers.get("content-encoding")).toBeNull();
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const stamps = [];
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    stamps.push(Date.now() - t0);
    text += dec.decode(value, { stream: true });
  }
  expect(text).toBe("data: one\n\ndata: two\n\ndata: [DONE]\n\n");
  expect(stamps.length).toBeGreaterThanOrEqual(2);
  expect(stamps[0]).toBeLessThan(220);
  expect(stamps[stamps.length - 1] - stamps[0]).toBeGreaterThan(120);
});

test("POST 二进制请求体与响应体完整往返（含大请求体分片）", async () => {
  const { portHome } = await makeWorld();
  const big = new Uint8Array(350 * 1024 + 13);
  for (let i = 0; i < big.length; i++) big[i] = (i * 17 + 3) % 256;
  const res = await fetch(`http://127.0.0.1:${portHome}/v1/echo?k=v`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-api-key": "good-key", "x-hello": "world" },
    body: big,
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  expect(data.who).toBe("company");
  expect(data.method).toBe("POST");
  expect(data.search).toBe("?k=v");
  expect(data.bodyLength).toBe(big.length);
  expect(Buffer.from(data.bodyBase64, "base64").equals(Buffer.from(big))).toBe(true);
  expect(data.headers["x-api-key"]).toBe("good-key");
  expect(data.headers["x-hello"]).toBe("world");
  expect(data.headers["content-type"]).toBe("application/octet-stream");

  const bigRes = await fetch(`http://127.0.0.1:${portHome}/v1/big?size=${400 * 1024 + 7}`);
  expect(bigRes.status).toBe(200);
  const arr = new Uint8Array(await bigRes.arrayBuffer());
  expect(arr.length).toBe(400 * 1024 + 7);
  for (const i of [0, 1, 137, 100000, arr.length - 1]) {
    expect(arr[i]).toBe((i * 31 + 7) % 251);
  }
});

test("并发多路复用：同时发出的请求各自拿到正确响应", async () => {
  const { portHome } = await makeWorld();
  const N = 12;
  const results = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      fetch(`http://127.0.0.1:${portHome}/v1/echo?id=${i}`, {
        method: "POST",
        headers: { "content-type": "text/plain", "x-req": String(i) },
        body: `payload-${i}-`.repeat(100 + i),
      }).then(async (r) => ({ status: r.status, data: await r.json() })),
    ),
  );
  results.forEach((r, i) => {
    expect(r.status).toBe(200);
    expect(r.data.who).toBe("company");
    expect(r.data.search).toBe(`?id=${i}`);
    expect(r.data.headers["x-req"]).toBe(String(i));
    expect(Buffer.from(r.data.bodyBase64, "base64").toString()).toBe(`payload-${i}-`.repeat(100 + i));
  });
});

test("状态码与响应头：204、302、401、500 与多个 Set-Cookie 均原样透传", async () => {
  const { portHome } = await makeWorld();
  const r204 = await fetch(`http://127.0.0.1:${portHome}/v1/no-content`);
  expect(r204.status).toBe(204);
  expect(r204.headers.get("x-demo")).toBe("yes");
  expect(await r204.text()).toBe("");

  const r302 = await fetch(`http://127.0.0.1:${portHome}/v1/redirect`, { redirect: "manual" });
  expect(r302.status).toBe(302);
  expect(r302.headers.get("location")).toBe("https://example.com/next");

  const r401 = await fetch(`http://127.0.0.1:${portHome}/v1/auth`);
  expect(r401.status).toBe(401);
  expect(r401.headers.get("www-authenticate")).toBe("Bearer");
  expect((await r401.json()).error).toBe("invalid gateway key");

  const r500 = await fetch(`http://127.0.0.1:${portHome}/v1/boom`);
  expect(r500.status).toBe(500);
  expect(r500.headers.get("x-boom")).toBe("1");
  expect(await r500.text()).toBe("upstream exploded");

  const rCookie = await fetch(`http://127.0.0.1:${portHome}/v1/cookies`);
  expect(rCookie.status).toBe(200);
  const cookies = rCookie.headers.getSetCookie ? rCookie.headers.getSetCookie() : [rCookie.headers.get("set-cookie")];
  expect(cookies.join(";")).toContain("a=1");
  expect(cookies.join(";")).toContain("b=2");
});

test("对端离线：返回 502 peer_offline；同组同设备重新上线后自动恢复", async () => {
  const { portHome, linkHome, linkCompany, gwCompany, relayUrl, group } = await makeWorld();
  linkCompany.stop();
  await waitFor(() => linkHome.status().online.length === 0, { label: "home 感知 company 离线" });

  const down = await fetch(`http://127.0.0.1:${portHome}/v1/models`);
  expect(down.status).toBe(502);
  const downBody = await down.json();
  expect(downBody.error.code).toBe("peer_offline");
  expect(downBody.error.message).toContain("分组");

  // 显式设备前缀同样返回 peer_offline
  const downExplicit = await fetch(`http://127.0.0.1:${portHome}/company/v1/models`);
  expect(downExplicit.status).toBe(502);
  expect((await downExplicit.json()).error.code).toBe("peer_offline");

  // 同组、同 deviceId 重新上线：自动恢复
  const portCompany2 = await freePort();
  const linkCompany2 = startLink(
    { relayUrl, group, deviceId: "company", localGatewayUrl: gwCompany.url, listenPort: portCompany2 },
    { log, warn },
  );
  cleanups.push(() => linkCompany2.stop());
  await waitFor(() => linkHome.status().online.includes("company"), { label: "company 重新上线" });
  const up = await fetch(`http://127.0.0.1:${portHome}/v1/models`);
  expect(up.status).toBe(200);
  expect((await up.json()).who).toBe("company");
});

test("客户端中断请求会通知对端取消，对端网关观察到 abort", async () => {
  const { portHome, gwCompany } = await makeWorld();
  const before = gwCompany.aborts.length;
  const ac = new AbortController();
  const p = fetch(`http://127.0.0.1:${portHome}/v1/slow-json?ms=2000`, { signal: ac.signal });
  await Bun.sleep(180);
  ac.abort();
  let aborted = false;
  try {
    await p;
  } catch {
    aborted = true;
  }
  expect(aborted).toBe(true);
  await waitFor(() => gwCompany.aborts.length > before, { label: "假网关观察到客户端取消" });
});

test("插件级：同组同 deviceId 新实例接管后，旧实例不再重连，请求走新实例", async () => {
  const relay = startRelay({ host: "127.0.0.1", port: 0, tls: null });
  cleanups.push(() => relay.stop());
  const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
  const group = "takeover-" + Math.random().toString(36).slice(2, 6);
  const oldGw = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ which: "old" }) });
  const newGw = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ which: "new" }) });
  cleanups.push(() => oldGw.stop(true));
  cleanups.push(() => newGw.stop(true));
  const portHome = await freePort();
  const portCompany = await freePort();
  const home = startLink(
    { relayUrl, group, deviceId: "home", localGatewayUrl: "http://127.0.0.1:1", listenPort: portHome },
    { log, warn },
  );
  cleanups.push(() => home.stop());
  const oldC = startLink(
    { relayUrl, group, deviceId: "company", localGatewayUrl: `http://127.0.0.1:${oldGw.port}`, listenPort: portCompany },
    { log, warn },
  );
  cleanups.push(() => oldC.stop());
  await waitFor(() => home.status().connected && oldC.status().connected && home.status().online.includes("company"), {
    label: "旧 company 实例上线",
  });
  const first = await fetch(`http://127.0.0.1:${portHome}/which`);
  expect((await first.json()).which).toBe("old");

  const newC = startLink(
    { relayUrl, group, deviceId: "company", localGatewayUrl: `http://127.0.0.1:${newGw.port}`, listenPort: portCompany },
    { log, warn },
  );
  cleanups.push(() => newC.stop());
  await waitFor(() => !oldC.status().connected && newC.status().connected && home.status().online.includes("company"), {
    label: "新 company 实例接管",
  });
  expect(oldC.status().connected).toBe(false);
  // 旧实例收到 4001 后不应自动重连（否则会和新实例来回抢占）
  await Bun.sleep(1300);
  expect(oldC.status().connected).toBe(false);
  expect(newC.status().connected).toBe(true);
  expect(home.status().online.includes("company")).toBe(true);
  const second = await fetch(`http://127.0.0.1:${portHome}/which`);
  expect((await second.json()).which).toBe("new");
});

test("异常客户端消息不会拖垮中继（畸形 JSON / 未知类型被忽略）", async () => {
  const relay = startRelay({ host: "127.0.0.1", port: 0, tls: null });
  cleanups.push(() => relay.stop());
  const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`);
  const events = [];
  await new Promise((resolve) => {
    ws.onopen = () => {
      ws.send("{not json");
      ws.send(JSON.stringify({ type: "unknown_type" }));
      ws.send(JSON.stringify({ type: "hello", group: "g-robust", device: "x" }));
    };
    ws.onmessage = (e) => {
      events.push(JSON.parse(e.data));
      if (events.some((x) => x.type === "welcome")) resolve();
    };
    setTimeout(resolve, 1000);
  });
  expect(events.some((e) => e.type === "welcome")).toBe(true);
  const health = await fetch(`http://127.0.0.1:${relay.port}/healthz`).then((r) => r.json());
  expect(health.online).toBe(1);
  ws.close();
});
