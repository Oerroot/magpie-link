// Magpie Link 端到端测试：
//   bun test test/link.test.mjs
//
// 不接触真实 Magpie 配置：用本地假网关模拟两端 Magpie 网关，插件、中继都走真实代码路径。

import { test, expect, afterAll } from "bun:test";
import net from "node:net";
import { startRelay } from "../relay/server.mjs";
import { startLink, normalizeRelayUrl, normalizeConfig } from "../plugin/lib/link.mjs";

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

/** 简化版假 Magpie 网关：记录收到的最后一个请求及所有路径。 */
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
          object: "list",
          data: [{ id: "demo-model", object: "model" }],
          echo: { via: headers.via ?? null, xff: headers["x-forwarded-for"] ?? null, from: headers["x-magpie-link-from"] ?? null },
        });
      }
      if (path === "/v1/echo") {
        return Response.json({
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
      if (path === "/v1/slow") {
        const controller = new AbortController();
        req.signal.addEventListener("abort", () => {
          aborts.push(Date.now());
          controller.abort();
        });
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("start\n"));
          },
          cancel() {
            aborts.push(Date.now());
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (path === "/v1/slow-json") {
        req.signal.addEventListener("abort", () => aborts.push(Date.now()));
        await new Promise((resolve) => setTimeout(resolve, Number(url.searchParams.get("ms") || 200)));
        if (req.signal.aborted) {
          return new Response("aborted", { status: 499 });
        }
        return Response.json({ delayed: true, n: Number(url.searchParams.get("n") || 0) });
      }
      if (path === "/v1/boom") {
        return new Response("upstream exploded", { status: 500, headers: { "x-boom": "1", "content-type": "text/plain" } });
      }
      return Response.json({ error: "not found", path }, { status: 404 });
    },
  });
  return { server, port: server.port, seen, aborts, url: `http://127.0.0.1:${server.port}` };
}

async function makeWorld({ allow = [] } = {}) {
  const tokHome = "tok-home-" + Math.random().toString(36).slice(2);
  const tokB = "tok-company-" + Math.random().toString(36).slice(2);
  const tokEve = "tok-eve-" + Math.random().toString(36).slice(2);
  const relay = startRelay({
    host: "127.0.0.1",
    port: 0,
    devices: { home: tokHome, company: tokB, eve: tokEve },
    allow,
    tls: null,
  });
  cleanups.push(() => relay.stop());
  const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
  const gwB = startFakeGateway("company");
  const gwA = startFakeGateway("home");
  cleanups.push(() => gwB.server.stop(true));
  cleanups.push(() => gwA.server.stop(true));
  const portToB = await freePort();
  const portToA = await freePort();
  const portToEve = await freePort();
  const linkA = startLink(
    {
      relayUrl,
      deviceId: "home",
      token: tokHome,
      localGatewayUrl: gwA.url,
      peers: [
        { name: "company", deviceId: "company", listenPort: portToB },
        { name: "eve", deviceId: "eve", listenPort: portToEve },
      ],
    },
    { log, warn },
  );
  const linkB = startLink(
    {
      relayUrl,
      deviceId: "company",
      token: tokB,
      localGatewayUrl: gwB.url,
      peers: [{ name: "home", deviceId: "home", listenPort: portToA }],
    },
    { log, warn },
  );
  cleanups.push(() => linkA.stop());
  cleanups.push(() => linkB.stop());
  await waitFor(() => linkA.status().connected && linkB.status().connected && linkA.status().online.includes("company") && linkB.status().online.includes("home"), {
    label: "tunnel connected",
  });
  return { relay, relayUrl, gwA, gwB, linkA, linkB, portToA, portToB, portToEve, tokHome, tokB, tokEve };
}

// ---------- 单元测试 ----------

test("normalizeRelayUrl: http(s) 自动转 ws(s)，裸路径补 /ws", () => {
  expect(normalizeRelayUrl("https://relay.example.com")).toBe("wss://relay.example.com/ws");
  expect(normalizeRelayUrl("http://1.2.3.4:8787/")).toBe("ws://1.2.3.4:8787/ws");
  expect(normalizeRelayUrl("wss://relay.example.com/custom")).toBe("wss://relay.example.com/custom");
  expect(() => normalizeRelayUrl("ftp://x")).toThrow();
  expect(() => normalizeRelayUrl("not a url")).toThrow();
});

test("normalizeConfig: 校验必填项、端口、回环监听限制", () => {
  expect(() => normalizeConfig({}, {})).toThrow(/relayUrl/);
  expect(() => normalizeConfig({ relayUrl: "wss://x/ws", deviceId: "home" }, {})).toThrow(/token/);
  expect(() =>
    normalizeConfig({ relayUrl: "wss://x/ws", deviceId: "home", token: "t", peers: [{ deviceId: "company", listenPort: 70000 }] }, {}),
  ).toThrow(/listenPort/);
  expect(() =>
    normalizeConfig({ relayUrl: "wss://x/ws", deviceId: "home", token: "t", peers: [{ deviceId: "company", listenPort: 3426, listenHost: "0.0.0.0" }] }, {}),
  ).toThrow(/回环/);
  expect(() =>
    normalizeConfig({ relayUrl: "wss://x/ws", deviceId: "home", token: "t", peers: [{ deviceId: "home", listenPort: 3426 }] }, {}),
  ).toThrow(/自己的/);
  const ok = normalizeConfig(
    { relayUrl: "wss://x/ws", deviceId: "home", token: "t", peers: [{ deviceId: "company", listenPort: 3426 }] },
    { MAGPIE_ADDR: "0.0.0.0:3999" },
  );
  expect(ok.localGatewayUrl).toBe("http://127.0.0.1:3999");
  const fallback = normalizeConfig({ relayUrl: "wss://x/ws", deviceId: "home", token: "t" }, {});
  expect(fallback.localGatewayUrl).toBe("http://127.0.0.1:3425");
});

// ---------- 中继鉴权 ----------

test("中继：健康检查、错误 token 被拒绝（4003）", async () => {
  const relay = startRelay({
    host: "127.0.0.1",
    port: 0,
    devices: { home: "right-token" },
    allow: [],
    tls: null,
  });
  cleanups.push(() => relay.stop());
  const health = await fetch(`http://127.0.0.1:${relay.port}/healthz`).then((r) => r.json());
  expect(health.ok).toBe(true);
  expect(health.online).toBe(0);

  const events = [];
  await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`);
    ws.onopen = () => ws.send(JSON.stringify({ type: "hello", device: "home", token: "wrong-token" }));
    ws.onmessage = (ev) => events.push(JSON.parse(ev.data));
    ws.onclose = (ev) => {
      events.push({ close: ev.code });
      resolve();
    };
    setTimeout(() => resolve(), 1500);
  });
  expect(events.some((e) => e.type === "hello_error" && e.code === "unauthorized")).toBe(true);
  expect(events.some((e) => e.close === 4003)).toBe(true);

  const terminal = await fetch(`http://127.0.0.1:${relay.port}/ws`);
  expect(terminal.status).toBe(426);
});

test("中继：同一 deviceId 新连接接管旧连接（旧连接收到 4001 且不再重连）", async () => {
  const relay = startRelay({ host: "127.0.0.1", port: 0, devices: { d1: "t1" }, allow: [], tls: null });
  cleanups.push(() => relay.stop());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const open = () =>
    new Promise((resolve) => {
      const ev = [];
      const ws = new WebSocket(url);
      ws.onopen = () => ws.send(JSON.stringify({ type: "hello", device: "d1", token: "t1" }));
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

// ---------- 端到端 ----------

test("端到端：A 调 B 的网关，请求头/密钥保留，B 网关收到代理标记", async () => {
  const { gwB, portToB, portToA, gwA } = await makeWorld();
  const res = await fetch(`http://127.0.0.1:${portToB}/v1/models?x=1`, {
    headers: { authorization: "Bearer good-key", "x-custom-header": "magpie-test" },
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  expect(data.data[0].id).toBe("demo-model");
  expect(data.echo.from).toBe("home");
  // 让本机 Magpie 网关把请求当作“经代理/隧道而来”的标记（触发网关密钥校验）
  expect(data.echo.via).toContain("magpie-link");
  expect(data.echo.xff).toBe("magpie-link");
  const rec = gwB.seen.find((r) => r.path === "/v1/models");
  expect(rec.method).toBe("GET");
  expect(rec.search).toBe("?x=1");
  expect(rec.headers.authorization).toBe("Bearer good-key");
  expect(rec.headers["x-custom-header"]).toBe("magpie-test");
  expect(rec.headers.host).toBe(new URL(gwB.url).host);

  // 反向也能通：B 调 A
  const back = await fetch(`http://127.0.0.1:${portToA}/v1/models`, { headers: { authorization: "Bearer good-key" } });
  expect(back.status).toBe(200);
  const backData = await back.json();
  expect(backData.echo.from).toBe("company");
  expect(gwA.seen.some((r) => r.path === "/v1/models")).toBe(true);
});

test("流式响应（SSE）逐块转发，不整体缓冲", async () => {
  const { portToB } = await makeWorld();
  const t0 = Date.now();
  const res = await fetch(`http://127.0.0.1:${portToB}/v1/sse`);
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
  // 第一块应明显早于最后一块到达（网关在 120ms / 260ms 才发后续块）
  expect(stamps.length).toBeGreaterThanOrEqual(2);
  expect(stamps[0]).toBeLessThan(220);
  expect(stamps[stamps.length - 1] - stamps[0]).toBeGreaterThan(120);
});

test("POST 二进制请求体与响应体完整往返（含大请求体分片）", async () => {
  const { portToB, gwB } = await makeWorld();
  const big = new Uint8Array(350 * 1024 + 13);
  for (let i = 0; i < big.length; i++) big[i] = (i * 17 + 3) % 256;
  const res = await fetch(`http://127.0.0.1:${portToB}/v1/echo?k=v`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-api-key": "good-key", "x-hello": "world" },
    body: big,
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  expect(data.method).toBe("POST");
  expect(data.search).toBe("?k=v");
  expect(data.bodyLength).toBe(big.length);
  expect(Buffer.from(data.bodyBase64, "base64").equals(Buffer.from(big))).toBe(true);
  expect(data.headers["x-api-key"]).toBe("good-key");
  expect(data.headers["x-hello"]).toBe("world");
  expect(data.headers["content-type"]).toBe("application/octet-stream");
  expect(gwB.seen.length).toBeGreaterThan(0);

  // 响应体较大时按分片流式返回
  const bigRes = await fetch(`http://127.0.0.1:${portToB}/v1/big?size=${400 * 1024 + 7}`);
  expect(bigRes.status).toBe(200);
  const arr = new Uint8Array(await bigRes.arrayBuffer());
  expect(arr.length).toBe(400 * 1024 + 7);
  for (const i of [0, 1, 137, 100000, arr.length - 1]) {
    expect(arr[i]).toBe((i * 31 + 7) % 251);
  }
});

test("并发多路复用：同时发出的请求各自拿到正确响应", async () => {
  const { portToB } = await makeWorld();
  const N = 12;
  const results = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      fetch(`http://127.0.0.1:${portToB}/v1/echo?id=${i}`, {
        method: "POST",
        headers: { "content-type": "text/plain", "x-req": String(i) },
        body: `payload-${i}-`.repeat(100 + i),
      }).then(async (r) => ({ status: r.status, data: await r.json() })),
    ),
  );
  results.forEach((r, i) => {
    expect(r.status).toBe(200);
    expect(r.data.search).toBe(`?id=${i}`);
    expect(r.data.headers["x-req"]).toBe(String(i));
    expect(Buffer.from(r.data.bodyBase64, "base64").toString()).toBe(`payload-${i}-`.repeat(100 + i));
  });
});

test("状态码与响应头：204、302、401、500 与多个 Set-Cookie 均原样透传", async () => {
  const { portToB } = await makeWorld();
  const r204 = await fetch(`http://127.0.0.1:${portToB}/v1/no-content`);
  expect(r204.status).toBe(204);
  expect(r204.headers.get("x-demo")).toBe("yes");
  expect(await r204.text()).toBe("");

  const r302 = await fetch(`http://127.0.0.1:${portToB}/v1/redirect`, { redirect: "manual" });
  expect(r302.status).toBe(302);
  expect(r302.headers.get("location")).toBe("https://example.com/next");

  const r401 = await fetch(`http://127.0.0.1:${portToB}/v1/auth`);
  expect(r401.status).toBe(401);
  expect(r401.headers.get("www-authenticate")).toBe("Bearer");
  expect((await r401.json()).error).toBe("invalid gateway key");

  const r500 = await fetch(`http://127.0.0.1:${portToB}/v1/boom`);
  expect(r500.status).toBe(500);
  expect(r500.headers.get("x-boom")).toBe("1");
  expect(await r500.text()).toBe("upstream exploded");

  const rCookie = await fetch(`http://127.0.0.1:${portToB}/v1/cookies`);
  expect(rCookie.status).toBe(200);
  const cookies = rCookie.headers.getSetCookie ? rCookie.headers.getSetCookie() : [rCookie.headers.get("set-cookie")];
  expect(cookies.join(";")).toContain("a=1");
  expect(cookies.join(";")).toContain("b=2");
});

test("对端离线：返回 502 peer_offline；对端重新上线后自动恢复", async () => {
  const { portToB, portToEve, linkA, linkB, gwB, tokB, relayUrl } = await makeWorld({ allow: [] });
  // eve 从未上线：本地即返回 502
  const off = await fetch(`http://127.0.0.1:${portToEve}/v1/models`);
  expect(off.status).toBe(502);
  const offBody = await off.json();
  expect(offBody.error.code).toBe("peer_offline");
  expect(offBody.error.message).toContain("eve");

  // 停掉 B，A 应感知 company 离线
  linkB.stop();
  await waitFor(() => !linkA.status().online.includes("company"), { label: "A 感知 company 离线" });
  const down = await fetch(`http://127.0.0.1:${portToB}/v1/models`);
  expect(down.status).toBe(502);
  expect((await down.json()).error.code).toBe("peer_offline");

  // 用同一 deviceId 重新启动 B：应重新上线并恢复转发
  const linkB2 = startLink(
    {
      relayUrl,
      deviceId: "company",
      token: tokB,
      localGatewayUrl: gwB.url,
      peers: [],
    },
    { log, warn },
  );
  cleanups.push(() => linkB2.stop());
  await waitFor(() => linkA.status().online.includes("company"), { label: "company 重新上线" });
  const up = await fetch(`http://127.0.0.1:${portToB}/v1/models`);
  expect(up.status).toBe(200);
});

test("客户端中断请求会通知对端取消，对端网关观察到 abort", async () => {
  const { portToB, gwB } = await makeWorld();
  const before = gwB.aborts.length;
  const ac = new AbortController();
  const p = fetch(`http://127.0.0.1:${portToB}/v1/slow-json?ms=2000`, { signal: ac.signal });
  await Bun.sleep(180);
  ac.abort();
  let aborted = false;
  try {
    await p;
  } catch {
    aborted = true;
  }
  expect(aborted).toBe(true);
  await waitFor(() => gwB.aborts.length > before, { label: "假网关观察到客户端取消" });
});

test("中继白名单：未允许的设备对被拒绝（forbidden）", async () => {
  const relay = startRelay({
    host: "127.0.0.1",
    port: 0,
    devices: { home: "th", eve: "te" },
    allow: [["home", "eve"]], // 故意只允许 home→eve，测试 eve→home 被拒
    tls: null,
  });
  cleanups.push(() => relay.stop());
  const gwH = startFakeGateway("h");
  const gwE = startFakeGateway("e");
  cleanups.push(() => gwH.server.stop(true));
  cleanups.push(() => gwE.server.stop(true));
  const pH = await freePort();
  const pE = await freePort();
  const lH = startLink(
    { relayUrl: `ws://127.0.0.1:${relay.port}/ws`, deviceId: "home", token: "th", localGatewayUrl: gwH.url, peers: [{ deviceId: "eve", listenPort: pH }] },
    { log, warn },
  );
  const lE = startLink(
    { relayUrl: `ws://127.0.0.1:${relay.port}/ws`, deviceId: "eve", token: "te", localGatewayUrl: gwE.url, peers: [{ deviceId: "home", listenPort: pE }] },
    { log, warn },
  );
  cleanups.push(() => lH.stop());
  cleanups.push(() => lE.stop());
  await waitFor(() => lH.status().connected && lE.status().connected && lH.status().online.includes("eve"), { label: "白名单环境上线" });
  // home→eve 允许
  expect((await fetch(`http://127.0.0.1:${pH}/v1/models`)).status).toBe(200);
  // eve→home 被拒绝
  const denied = await fetch(`http://127.0.0.1:${pE}/v1/models`);
  expect(denied.status).toBe(502);
  const d = await denied.json();
  expect(d.error.code).toBe("forbidden");
});

test("总线上出现异常客户端消息不会拖垮中继（畸形 JSON / 未知类型被忽略）", async () => {
  const relay = startRelay({ host: "127.0.0.1", port: 0, devices: { x: "tx" }, allow: [], tls: null });
  cleanups.push(() => relay.stop());
  const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`);
  const events = [];
  await new Promise((resolve) => {
    ws.onopen = () => {
      ws.send("{not json");
      ws.send(JSON.stringify({ type: "unknown_type" }));
      ws.send(JSON.stringify({ type: "hello", device: "x", token: "tx" }));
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

test("插件级：同一 deviceId 新实例接管后，旧实例不再重连，请求走新实例", async () => {
  const relay = startRelay({
    host: "127.0.0.1",
    port: 0,
    devices: { home: "th-takeover", company: "tc-takeover" },
    allow: [],
    tls: null,
  });
  cleanups.push(() => relay.stop());
  const relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
  const oldGw = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ which: "old" }) });
  const newGw = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ which: "new" }) });
  cleanups.push(() => oldGw.stop(true));
  cleanups.push(() => newGw.stop(true));
  const port = await freePort();
  const home = startLink(
    {
      relayUrl,
      deviceId: "home",
      token: "th-takeover",
      localGatewayUrl: "http://127.0.0.1:1",
      peers: [{ deviceId: "company", listenPort: port }],
    },
    { log, warn },
  );
  cleanups.push(() => home.stop());
  const oldC = startLink(
    { relayUrl, deviceId: "company", token: "tc-takeover", localGatewayUrl: `http://127.0.0.1:${oldGw.port}`, peers: [] },
    { log, warn },
  );
  cleanups.push(() => oldC.stop());
  await waitFor(() => home.status().connected && oldC.status().connected && home.status().online.includes("company"), {
    label: "旧 company 实例上线",
  });
  const first = await fetch(`http://127.0.0.1:${port}/which`);
  expect((await first.json()).which).toBe("old");

  const newC = startLink(
    { relayUrl, deviceId: "company", token: "tc-takeover", localGatewayUrl: `http://127.0.0.1:${newGw.port}`, peers: [] },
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
  const second = await fetch(`http://127.0.0.1:${port}/which`);
  expect((await second.json()).which).toBe("new");
});
