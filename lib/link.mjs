// Magpie Link 隧道客户端核心。
//
// 一条 WebSocket 连接同时承担两个方向：
//   1. 出站：本机回环端口收到 HTTP 请求 → 经中继发往对端设备 → 收到对端网关响应；
//   2. 入站：中继把别的设备发给本机的请求送过来 → 转发给本机 Magpie 网关。
//
// 所有请求按 id 多路复用同一条连接；请求体与响应体按 96 KiB 分片、base64 传输，
// 保持良好的流式转发（SSE 逐块送达）。

import { randomUUID } from "node:crypto";

/** 请求/响应体的单帧原始字节数。base64 后约 128 KiB，远低于 WebSocket 帧上限。 */
const CHUNK_SIZE = 96 * 1024;
/** 单个请求体允许的最大字节数。 */
const MAX_BODY = 64 * 1024 * 1024;
const PING_EVERY_MS = 20_000;
const DEAD_AFTER_MS = 55_000;
const DEVICE_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** 不往上游转发的逐跳头部。 */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const REQUEST_STRIP = new Set([...HOP_BY_HOP, "host", "content-length", "accept-encoding"]);
const RESPONSE_STRIP = new Set([...HOP_BY_HOP, "content-length", "content-encoding"]);

function stripTrailingSlash(s) {
  return String(s).replace(/\/+$/, "");
}

function isLoopbackHost(host) {
  const h = String(host).trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "::1" || h === "localhost";
}

/** 把用户填的中继地址规范成 ws:// 或 wss://，裸域名默认补 /ws。 */
export function normalizeRelayUrl(input) {
  let u;
  try {
    u = new URL(String(input ?? "").trim());
  } catch {
    throw new Error("relayUrl 不是合法的 URL（示例：wss://relay.example.com/ws）");
  }
  if (u.protocol === "http:") u.protocol = "ws:";
  else if (u.protocol === "https:") u.protocol = "wss:";
  if (u.protocol !== "ws:" && u.protocol !== "wss:") {
    throw new Error("relayUrl 必须以 ws://、wss://、http:// 或 https:// 开头");
  }
  if (u.pathname === "/" || u.pathname === "") u.pathname = "/ws";
  return u.toString();
}

/** 从 MAGPIE_ADDR 推导本机网关地址，拿不到就用 127.0.0.1:3425。 */
function defaultGatewayUrl(env) {
  const raw = String(env?.MAGPIE_ADDR ?? "").trim();
  if (raw) {
    if (/^https?:\/\//i.test(raw)) return stripTrailingSlash(raw);
    const idx = raw.lastIndexOf(":");
    let host = idx > 0 ? raw.slice(0, idx) : raw;
    const port = idx > 0 ? raw.slice(idx + 1) : "3425";
    const bare = host.replace(/^\[|\]$/g, "");
    if (!host || bare === "::" || bare === "0.0.0.0") host = "127.0.0.1";
    else if (host.includes(":") && !host.startsWith("[")) host = `[${host}]`;
    return `http://${host}:${port || "3425"}`;
  }
  return "http://127.0.0.1:3425";
}

/**
 * 校验并规范化插件选项。必填项缺失时抛出带中文指引的错误。
 */
export function normalizeConfig(rawOptions, env = process.env) {
  let raw = rawOptions ?? {};
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new Error("插件 options 不是合法的 JSON 对象");
    }
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) raw = {};

  const relayUrl = raw.relayUrl ? normalizeRelayUrl(raw.relayUrl) : "";
  const deviceId = String(raw.deviceId ?? "").trim();
  const token = String(raw.token ?? "").trim();
  const missing = [];
  if (!relayUrl) missing.push("relayUrl");
  if (!deviceId) missing.push("deviceId");
  if (!token) missing.push("token");
  if (missing.length) {
    throw new Error(
      `尚未配置（缺少 ${missing.join("、")}）。请用 magpie plugin options <插件名或安装路径> '<配置 JSON>' 设置（本地目录安装时用目录路径，例如 magpie plugin options ./plugin '<JSON>'），示例见 README`,
    );
  }
  if (!DEVICE_RE.test(deviceId)) {
    throw new Error("deviceId 只能包含字母、数字、点、下划线和短横线，长度 1–64");
  }

  const localGatewayUrl = raw.localGatewayUrl ? stripTrailingSlash(String(raw.localGatewayUrl).trim()) : defaultGatewayUrl(env);
  let gatewayOrigin;
  try {
    const u = new URL(localGatewayUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("protocol");
    gatewayOrigin = u;
  } catch {
    throw new Error("localGatewayUrl 必须是 http:// 或 https:// 地址（例如 http://127.0.0.1:3425）");
  }
  const gatewayPort = Number(gatewayOrigin.port) || (gatewayOrigin.protocol === "https:" ? 443 : 80);

  let rawPeers = raw.peers ?? [];
  if (typeof rawPeers === "string") {
    try {
      rawPeers = JSON.parse(rawPeers);
    } catch {
      throw new Error("peers 不是合法的 JSON 数组");
    }
  }
  if (!Array.isArray(rawPeers)) throw new Error('peers 必须是数组，每一项形如 {"deviceId":"company","listenPort":3426}');

  const peers = [];
  const seenDevices = new Set();
  const seenPorts = new Set();
  for (const item of rawPeers) {
    if (!item || typeof item !== "object") throw new Error("peers 中存在不是对象的项");
    const peerDevice = String(item.deviceId ?? "").trim();
    if (!DEVICE_RE.test(peerDevice)) throw new Error("peers[].deviceId 不合法（字母、数字、点、下划线、短横线，1–64 位）");
    if (peerDevice === deviceId) throw new Error("peers 里不能包含自己的 deviceId");
    if (seenDevices.has(peerDevice)) throw new Error(`peers 里重复配置了设备 ${peerDevice}`);
    const listenPort = Number(item.listenPort);
    if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
      throw new Error(`设备 ${peerDevice} 的 listenPort 必须是 1–65535 的整数`);
    }
    if (listenPort === gatewayPort) throw new Error(`设备 ${peerDevice} 的 listenPort 不能与本机 Magpie 网关端口 ${gatewayPort} 相同`);
    const listenHost = String(item.listenHost ?? raw.listenHost ?? "127.0.0.1").trim() || "127.0.0.1";
    if (!isLoopbackHost(listenHost) && raw.allowNonLoopbackListen !== true) {
      throw new Error("listenHost 默认只允许回环地址（127.0.0.1 / ::1 / localhost）；确需监听其它网卡请显式设置 allowNonLoopbackListen: true");
    }
    if (seenPorts.has(listenPort)) throw new Error(`peers 里重复使用了端口 ${listenPort}`);
    seenDevices.add(peerDevice);
    seenPorts.add(listenPort);
    peers.push({
      name: String(item.name ?? peerDevice),
      deviceId: peerDevice,
      listenPort,
      listenHost,
    });
  }

  return { relayUrl, deviceId, token, localGatewayUrl, peers };
}

/** 隐藏 URL 里可能存在的查询参数或 userinfo，只用于日志。 */
function safeUrl(u) {
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.host}${x.pathname}`;
  } catch {
    return "(invalid url)";
  }
}

function errorResponse(status, code, message) {
  const body = JSON.stringify({
    error: { type: "magpie_link_error", code, message },
  });
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(body)),
      "cache-control": "no-store",
    },
  });
}

/**
 * 启动 Magpie Link 客户端。返回 { stop(), config, status() }。
 * 供插件入口调用，也便于测试直接驱动。
 */
export function startLink(rawOptions, deps = {}) {
  const log = deps.log ?? ((...a) => console.log("[magpie-link]", ...a));
  const warn = deps.warn ?? ((...a) => console.error("[magpie-link]", ...a));
  const env = deps.env ?? process.env;

  const config = normalizeConfig(rawOptions, env);

  let stopped = false;
  let ws = null;
  let connected = false;
  let reconnectDelay = 500;
  let reconnectTimer = null;
  let pingTimer = null;
  let lastSeenAt = 0;
  let seq = 0;
  const online = new Set();
  let gatewayOrigin = "";
  try {
    gatewayOrigin = new URL(config.localGatewayUrl).origin;
  } catch {}

  /** 本机发出、等待对端响应的请求：id -> pending */
  const outgoing = new Map();
  /** 中继送来、等待转发给本机网关的请求：relayId -> ctx */
  const incoming = new Map();
  /** 本插件开的回环监听服务 */
  const serverSet = new Set();
  const bindTimers = new Set();

  function send(obj) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch (e) {
      warn("向中继发送数据失败:", e?.message || e);
      return false;
    }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const delay = Math.min(reconnectDelay, 15_000);
    reconnectDelay = Math.min(Math.round(reconnectDelay * 1.8), 15_000);
    const wait = delay + Math.floor(Math.random() * 250);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, wait);
  }

  function startPing() {
    stopPing();
    pingTimer = setInterval(() => {
      if (stopped || !ws || ws.readyState !== 1) return;
      if (Date.now() - lastSeenAt > DEAD_AFTER_MS) {
        warn("中继心跳超时，重新连接");
        try {
          ws.close();
        } catch {}
        return;
      }
      send({ type: "ping", t: Date.now() });
    }, PING_EVERY_MS);
  }

  function stopPing() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function connect() {
    if (stopped || ws) return;
    let sock;
    try {
      sock = new WebSocket(config.relayUrl);
    } catch (e) {
      warn("无法创建到中继的 WebSocket:", e?.message || e);
      scheduleReconnect();
      return;
    }
    ws = sock;
    lastSeenAt = Date.now();

    sock.onopen = () => {
      if (ws !== sock) return;
      lastSeenAt = Date.now();
      startPing();
      send({
        type: "hello",
        device: config.deviceId,
        token: config.token,
        protocol: 1,
      });
    };

    sock.onmessage = (ev) => {
      if (ws !== sock) return;
      lastSeenAt = Date.now();
      let msg;
      try {
        const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8");
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      try {
        handleMessage(msg);
      } catch (e) {
        warn("处理中继消息出错:", e?.message || e);
      }
    };

    sock.onerror = () => {
      if (!connected) log(`连接中继失败：${safeUrl(config.relayUrl)}，稍后重试`);
    };

    sock.onclose = (ev) => {
      if (ws === sock) ws = null;
      stopPing();
      connected = false;
      online.clear();
      failAllOutgoing("与中继的连接已断开");
      abortAllIncoming();
      if (stopped) return;
      if (ev?.code === 4001) {
        log("本设备 ID 已被新的连接接管（通常是插件宿主重启后的新实例），当前实例不再重连");
        return;
      }
      const reason = ev?.reason ? `，原因：${ev.reason}` : "";
      log(`与中继的连接已断开（code=${ev?.code ?? "?"}${reason}），稍后自动重连`);
      scheduleReconnect();
    };
  }

  function handleMessage(msg) {
    switch (msg.type) {
      case "welcome": {
        connected = true;
        reconnectDelay = 500;
        online.clear();
        for (const id of Array.isArray(msg.online) ? msg.online : []) {
          if (typeof id === "string" && id !== config.deviceId) online.add(id);
        }
        const peersText = config.peers.map((p) => `${p.name}(${p.deviceId})→127.0.0.1:${p.listenPort}`).join(", ") || "无";
        log(
          `已连接中继 ${safeUrl(config.relayUrl)}，设备 ${config.deviceId}；当前在线对端：${
            [...online].join(", ") || "无"
          }；本机映射：${peersText}`,
        );
        return;
      }
      case "hello_error": {
        warn(`中继拒绝连接：${msg.message || msg.code || "未知原因"}`);
        return;
      }
      case "presence": {
        const next = new Set();
        for (const id of Array.isArray(msg.online) ? msg.online : []) {
          if (typeof id === "string" && id !== config.deviceId) next.add(id);
        }
        const added = [...next].filter((x) => !online.has(x));
        const removed = [...online].filter((x) => !next.has(x));
        online.clear();
        for (const x of next) online.add(x);
        if (added.length) log(`对端上线：${added.join(", ")}`);
        if (removed.length) log(`对端离线：${removed.join(", ")}`);
        return;
      }
      case "ping": {
        send({ type: "pong", t: msg.t });
        return;
      }
      case "pong":
        return;
      case "req": {
        onIncomingHead(msg);
        return;
      }
      case "req_chunk": {
        onIncomingChunk(msg);
        return;
      }
      case "cancel": {
        const ctx = incoming.get(msg.id);
        if (ctx) {
          ctx.canceled = true;
          incoming.delete(ctx.id);
          try {
            ctx.controller.abort();
          } catch {}
        }
        return;
      }
      case "res":
      case "res_chunk":
      case "res_error":
      case "req_error": {
        onOutgoingReply(msg);
        return;
      }
      default:
        return;
    }
  }

  // ---------- 出站：本机回环监听 → 对端网关 ----------

  async function handleLocalRequest(peer, req) {
    if (stopped) return errorResponse(503, "magpie_link_stopped", "Magpie Link 已停止");
    if (!connected) {
      return errorResponse(
        502,
        "relay_disconnected",
        `Magpie Link 尚未连上中继 ${safeUrl(config.relayUrl)}，请检查插件配置与网络`,
      );
    }
    if (!online.has(peer.deviceId)) {
      return errorResponse(
        502,
        "peer_offline",
        `对端设备 "${peer.deviceId}" 不在线：请确认对端电脑的 Magpie 与 Magpie Link 插件都在运行`,
      );
    }

    const method = (req.method || "GET").toUpperCase();
    const u = new URL(req.url);
    const path = u.pathname + u.search;
    const headers = [];
    for (const [k, v] of req.headers) {
      const lk = k.toLowerCase();
      if (REQUEST_STRIP.has(lk)) continue;
      headers.push([lk, v]);
    }

    let body = Buffer.alloc(0);
    if (method !== "GET" && method !== "HEAD") {
      try {
        const ab = await req.arrayBuffer();
        body = Buffer.from(ab);
      } catch (e) {
        if (req.signal?.aborted) return new Response(null, { status: 499 });
        return errorResponse(400, "bad_request_body", `读取请求体失败: ${e?.message || e}`);
      }
      if (body.length > MAX_BODY) {
        return errorResponse(413, "request_too_large", `请求体超过 ${MAX_BODY} 字节上限`);
      }
    }
    return forwardToPeer(peer, req, method, path, headers, body);
  }

  function forwardToPeer(peer, req, method, path, headers, body) {
    const id = `r${++seq}-${randomUUID().slice(0, 8)}`;
    const p = {
      id,
      peer,
      method,
      req,
      head: null,
      chunks: [],
      ended: false,
      error: null,
      finished: false,
      controller: null,
      resolveHead: null,
      rejectHead: null,
      onAbort: null,
    };
    outgoing.set(id, p);

    const headPromise = new Promise((resolve, reject) => {
      p.resolveHead = resolve;
      p.rejectHead = reject;
    });

    const abortLocal = () => {
      if (p.finished) return;
      p.finished = true;
      if (outgoing.delete(id)) send({ type: "cancel", id });
      const err = new Error("客户端已断开");
      err.code = "client_aborted";
      if (p.rejectHead) {
        const r = p.rejectHead;
        p.rejectHead = null;
        p.resolveHead = null;
        r(err);
      }
      if (p.controller) {
        try {
          p.controller.error(err);
        } catch {}
      }
      cleanupPending(p);
    };
    p.onAbort = abortLocal;
    if (req.signal) {
      if (req.signal.aborted) abortLocal();
      else req.signal.addEventListener("abort", abortLocal, { once: true });
    }

    const sent = send({
      type: "req",
      id,
      to: peer.deviceId,
      method,
      path,
      headers,
      hasBody: body.length > 0,
    });
    if (!sent) {
      p.finished = true;
      cleanupPending(p);
      return Promise.resolve(errorResponse(502, "relay_disconnected", "发送请求到中继失败：连接已断开"));
    }
    for (let off = 0; off < body.length; off += CHUNK_SIZE) {
      const end = Math.min(off + CHUNK_SIZE, body.length);
      const ok = send({
        type: "req_chunk",
        id,
        data: body.subarray(off, end).toString("base64"),
        last: end >= body.length,
      });
      if (!ok) break;
    }

    return headPromise.then(
      (head) => {
        if (p.finished) return new Response(null, { status: 499 });
        p.head = head;
        const respHeaders = new Headers();
        for (const pair of Array.isArray(head.headers) ? head.headers : []) {
          if (!Array.isArray(pair) || pair.length < 2) continue;
          try {
            respHeaders.append(String(pair[0]), String(pair[1]));
          } catch {}
        }
        const status = Number.isInteger(head.status) && head.status >= 200 && head.status <= 599 ? head.status : 502;
        if (method === "HEAD" || status === 204 || status === 205 || status === 304) {
          p.finished = true;
          outgoing.delete(id);
          cleanupPending(p);
          return new Response(null, { status, statusText: head.statusText || undefined, headers: respHeaders });
        }
        const stream = new ReadableStream({
          start(controller) {
            p.controller = controller;
            if (p.error) {
              try {
                controller.error(p.error);
              } catch {}
              p.finished = true;
              cleanupPending(p);
              return;
            }
            for (const buf of p.chunks) {
              if (buf.length) controller.enqueue(new Uint8Array(buf));
            }
            p.chunks = [];
            if (p.ended) {
              try {
                controller.close();
              } catch {}
              p.finished = true;
              outgoing.delete(id);
              cleanupPending(p);
            }
          },
          cancel() {
            abortLocal();
          },
        });
        return new Response(stream, { status, statusText: head.statusText || undefined, headers: respHeaders });
      },
      (err) => {
        cleanupPending(p);
        if (err?.code === "client_aborted") return new Response(null, { status: 499 });
        return errorResponse(502, err?.code || "peer_error", err?.message || "转发失败");
      },
    );
  }

  function cleanupPending(p) {
    if (!p) return;
    outgoing.delete(p.id);
    try {
      if (p.onAbort && p.req?.signal) p.req.signal.removeEventListener("abort", p.onAbort);
    } catch {}
  }

  function onOutgoingReply(msg) {
    const p = outgoing.get(msg.id);
    if (!p) return;
    switch (msg.type) {
      case "res": {
        if (p.head) return;
        p.head = {
          status: Number.isInteger(msg.status) ? msg.status : 502,
          statusText: typeof msg.statusText === "string" ? msg.statusText : "",
          headers: Array.isArray(msg.headers) ? msg.headers : [],
        };
        if (p.resolveHead) {
          const r = p.resolveHead;
          p.rejectHead = null;
          p.resolveHead = null;
          r(p.head);
        }
        return;
      }
      case "res_chunk": {
        let buf = Buffer.alloc(0);
        if (typeof msg.data === "string" && msg.data) {
          try {
            buf = Buffer.from(msg.data, "base64");
          } catch {
            buf = Buffer.alloc(0);
          }
        }
        const last = msg.last === true;
        if (p.finished) return;
        if (!p.controller) {
          if (buf.length) p.chunks.push(buf);
          if (last) p.ended = true;
          return;
        }
        try {
          if (buf.length) p.controller.enqueue(new Uint8Array(buf));
          if (last) {
            p.controller.close();
            p.finished = true;
            outgoing.delete(msg.id);
            cleanupPending(p);
          }
        } catch {
          // 客户端已取消
        }
        return;
      }
      case "res_error":
      case "req_error": {
        const err = new Error(typeof msg.message === "string" ? msg.message : "对端转发失败");
        err.code = typeof msg.code === "string" ? msg.code : msg.type === "req_error" ? "peer_error" : "upstream_error";
        if (!p.head) {
          outgoing.delete(msg.id);
          cleanupPending(p);
          if (p.rejectHead) {
            const r = p.rejectHead;
            p.rejectHead = null;
            p.resolveHead = null;
            r(err);
          }
          return;
        }
        if (p.finished) return;
        p.error = err;
        p.ended = true;
        if (p.controller) {
          try {
            p.controller.error(err);
          } catch {}
          p.finished = true;
          outgoing.delete(msg.id);
          cleanupPending(p);
        }
        return;
      }
      default:
        return;
    }
  }

  function failAllOutgoing(message) {
    for (const p of [...outgoing.values()]) {
      outgoing.delete(p.id);
      cleanupPending(p);
      const err = new Error(message);
      err.code = "relay_disconnected";
      if (!p.head && p.rejectHead) {
        const r = p.rejectHead;
        p.rejectHead = null;
        p.resolveHead = null;
        r(err);
      } else if (!p.finished) {
        p.finished = true;
        p.error = err;
        if (p.controller) {
          try {
            p.controller.error(err);
          } catch {}
        }
      }
    }
  }

  // ---------- 入站：中继送来的请求 → 本机 Magpie 网关 ----------

  function onIncomingHead(msg) {
    if (typeof msg.id !== "string" || !msg.id) return;
    const ctx = {
      id: msg.id,
      from: typeof msg.from === "string" ? msg.from : "",
      method: String(msg.method || "GET").toUpperCase(),
      path: typeof msg.path === "string" ? msg.path : "/",
      headers: Array.isArray(msg.headers) ? msg.headers : [],
      hasBody: msg.hasBody === true,
      chunks: [],
      size: 0,
      controller: new AbortController(),
      canceled: false,
      handled: false,
    };
    incoming.set(ctx.id, ctx);
    if (!ctx.hasBody) dispatchIncoming(ctx);
  }

  function onIncomingChunk(msg) {
    const ctx = incoming.get(msg.id);
    if (!ctx) return;
    let buf;
    try {
      buf = Buffer.from(typeof msg.data === "string" ? msg.data : "", "base64");
    } catch {
      buf = Buffer.alloc(0);
    }
    ctx.size += buf.length;
    if (ctx.size > MAX_BODY) {
      incoming.delete(ctx.id);
      try {
        ctx.controller.abort();
      } catch {}
      send({ type: "res_error", id: ctx.id, code: "request_too_large", message: `请求体超过 ${MAX_BODY} 字节上限` });
      return;
    }
    if (buf.length) ctx.chunks.push(buf);
    if (msg.last === true) dispatchIncoming(ctx);
  }

  async function dispatchIncoming(ctx) {
    if (ctx.handled) return;
    ctx.handled = true;
    if (ctx.canceled) return;

    let target;
    try {
      if (typeof ctx.path !== "string" || !ctx.path.startsWith("/") || ctx.path.startsWith("//")) {
        throw new Error("请求路径必须以单个 / 开头");
      }
      target = new URL(config.localGatewayUrl + ctx.path);
      if (gatewayOrigin && target.origin !== gatewayOrigin) throw new Error("请求路径试图跳到其它地址");
    } catch (e) {
      incoming.delete(ctx.id);
      send({ type: "res_error", id: ctx.id, code: "bad_path", message: `无效的请求地址 ${ctx.path}: ${e?.message || e}` });
      return;
    }

    const headers = new Headers();
    for (const pair of ctx.headers) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const k = String(pair[0]).toLowerCase();
      if (REQUEST_STRIP.has(k)) continue;
      try {
        headers.append(k, String(pair[1]));
      } catch {
        // 忽略非法头部
      }
    }
    headers.set("accept-encoding", "identity");
    // 让本机 Magpie 网关把这条回环请求识别为“经代理/隧道而来”，
    // 从而强制校验网关密钥（需在 Magpie 里打开「Answer tunnels on this computer」，
    // 即 `magpie lan tunnels on`）。
    headers.set("via", "1.1 magpie-link");
    headers.set("x-forwarded-for", "magpie-link");
    if (ctx.from) {
      try {
        headers.set("x-magpie-link-from", ctx.from);
      } catch {}
    }

    const init = {
      method: ctx.method,
      headers,
      redirect: "manual",
      signal: ctx.controller.signal,
    };
    if (ctx.chunks.length && ctx.method !== "GET" && ctx.method !== "HEAD") {
      init.body = Buffer.concat(ctx.chunks);
    }

    let upstream;
    try {
      upstream = await fetch(target.toString(), init);
    } catch (err) {
      incoming.delete(ctx.id);
      if (ctx.canceled) return;
      const cause = err?.cause?.message || err?.cause?.code || err?.message || String(err);
      send({
        type: "res_error",
        id: ctx.id,
        code: "local_gateway_unreachable",
        message: `无法连接本机 Magpie 网关 ${config.localGatewayUrl}（${cause}）。请确认 Magpie 正在运行、网关端口正确`,
      });
      return;
    }
    if (ctx.canceled) {
      try {
        upstream.body?.cancel?.();
      } catch {}
      return;
    }

    const resHeaders = [];
    for (const [k, v] of upstream.headers) {
      const lk = k.toLowerCase();
      if (RESPONSE_STRIP.has(lk)) continue;
      resHeaders.push([lk, v]);
    }
    send({
      type: "res",
      id: ctx.id,
      status: upstream.status,
      statusText: upstream.statusText || "",
      headers: resHeaders,
    });

    try {
      if (upstream.body) {
        const reader = upstream.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (ctx.canceled) {
            try {
              await reader.cancel();
            } catch {}
            break;
          }
          if (done) break;
          if (value && value.length) {
            for (let off = 0; off < value.length; off += CHUNK_SIZE) {
              const part = value.subarray(off, Math.min(off + CHUNK_SIZE, value.length));
              send({
                type: "res_chunk",
                id: ctx.id,
                data: Buffer.from(part).toString("base64"),
                last: false,
              });
            }
          }
        }
      }
      if (!ctx.canceled) send({ type: "res_chunk", id: ctx.id, data: "", last: true });
    } catch (err) {
      if (!ctx.canceled) {
        send({
          type: "res_error",
          id: ctx.id,
          code: "upstream_stream_error",
          message: `读取本机 Magpie 网关响应失败: ${err?.message || err}`,
        });
      }
    } finally {
      incoming.delete(ctx.id);
    }
  }

  function abortAllIncoming() {
    for (const ctx of [...incoming.values()]) {
      ctx.canceled = true;
      try {
        ctx.controller.abort();
      } catch {}
    }
    incoming.clear();
  }

  // ---------- 本机回环监听 ----------

  function listenPeer(peer) {
    if (stopped) return;
    let srv;
    try {
      srv = Bun.serve({
        hostname: peer.listenHost,
        port: peer.listenPort,
        idleTimeout: 0,
        maxRequestBodySize: MAX_BODY,
        fetch: (req) =>
          handleLocalRequest(peer, req).catch((e) => {
            warn("处理本地请求时出错:", e?.message || e);
            return errorResponse(500, "internal_error", "Magpie Link 内部错误");
          }),
      });
    } catch (err) {
      if (stopped) return;
      const busy = err?.code === "EADDRINUSE" || /in use/i.test(String(err?.message || err));
      log(
        busy
          ? `本地端口 ${peer.listenHost}:${peer.listenPort} 仍被占用（可能是旧的插件宿主尚未退出），稍后重试`
          : `监听 ${peer.listenHost}:${peer.listenPort} 失败：${err?.message || err}，稍后重试`,
      );
      const t = setTimeout(
        () => {
          bindTimers.delete(t);
          listenPeer(peer);
        },
        busy ? 1000 : 2000,
      );
      bindTimers.add(t);
      return;
    }
    serverSet.add(srv);
    const shown = peer.listenHost.includes(":") && !peer.listenHost.startsWith("[") ? `[${peer.listenHost}]` : peer.listenHost;
    log(`已监听 http://${shown}:${peer.listenPort} → 经中继访问设备 "${peer.deviceId}"（${peer.name}）`);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    stopPing();
    for (const t of bindTimers) clearTimeout(t);
    bindTimers.clear();
    for (const s of [...serverSet]) {
      try {
        s.stop(true);
      } catch {}
    }
    serverSet.clear();
    failAllOutgoing("Magpie Link 已停止");
    abortAllIncoming();
    if (ws) {
      const sock = ws;
      ws = null;
      try {
        sock.close();
      } catch {}
    }
    connected = false;
    online.clear();
  }

  // 启动：先开本地监听，再连接中继（连接失败会自动重试）
  for (const peer of config.peers) listenPeer(peer);
  connect();

  return {
    stop,
    config: { ...config, token: "***" },
    status() {
      return {
        connected,
        relayUrl: safeUrl(config.relayUrl),
        deviceId: config.deviceId,
        online: [...online],
        listening: config.peers.map((p) => ({ deviceId: p.deviceId, host: p.listenHost, port: p.listenPort })),
      };
    },
  };
}
