// Magpie Link 隧道客户端核心（分组配对版）。
//
// 一条 WebSocket 连接同时承担两个方向：
//   1. 出站：本机回环端口收到 HTTP 请求 → 按分组内在线设备选路，经中继发往对端 → 流式返回响应；
//   2. 入站：中继把同组其他设备发给本机的请求送过来 → 转发给本机 Magpie 网关。
//
// 配对只需要一个自定义分组名 group：两端写一样的 group，中继就会把它们放进同一个房间。
// 本地只开一个回环端口（默认 127.0.0.1:3426）：
//   - 组内只有一台其他在线设备时，直接访问 /... 会路由给它；
//   - 多台设备时，用 /<设备ID>/... 指定对端（Remote magpie 地址填 http://127.0.0.1:3426/<设备ID>）。

import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { dirname, join } from "node:path";
import { magpieConfigDir } from "./paths.mjs";

/** 请求/响应体的单帧原始字节数。base64 后约 128 KiB，远低于 WebSocket 帧上限。 */
const CHUNK_SIZE = 96 * 1024;
/** 单个请求体允许的最大字节数。 */
const MAX_BODY = 64 * 1024 * 1024;
const PING_EVERY_MS = 20_000;
const DEAD_AFTER_MS = 55_000;
const DEVICE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const GROUP_MAX = 64;
const DEFAULT_LISTEN_PORT = 3426;
/** 专用网关密钥格式：8–256 个可见 ASCII 字符（不设 sk-magpie- 前缀限制，由 Magpie 侧校验）。 */
const GATEWAY_KEY_RE = /^[\x21-\x7e]{8,256}$/;
/** 这些是 Magpie 网关常见的路径前缀，不能拿来当设备 ID（否则 /<设备ID>/... 会有歧义）。 */
const RESERVED_DEVICE_IDS = new Set(["v1", "v1beta", "api", "mcp", "healthz", "responses", "codex", "oauth"]);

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

/** 分组名：1–64 个字符，不能包含控制字符；两端写一样的就进入同一组。 */
export function normalizeGroup(input) {
  const g = String(input ?? "").trim();
  if (!g) throw new Error("group 必填：自定义一个分组名，两端 Magpie Link 填一样的值即可配对");
  if (g.length > GROUP_MAX) throw new Error(`group 不能超过 ${GROUP_MAX} 个字符`);
  if (/[\u0000-\u001f\u007f]/.test(g)) throw new Error("group 不能包含控制字符");
  return g;
}

/** 把用户填的中继地址规范成 ws:// 或 wss://，裸域名默认补 /ws。 */
export function normalizeRelayUrl(input) {
  let raw = String(input ?? "").trim();
  // 允许只写公网 IP:端口（如 1.2.3.4:8787），省略协议时按明文 ws:// 处理
  if (raw && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) raw = `ws://${raw}`;
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("relayUrl 不是合法的地址（示例：ws://1.2.3.4:8787/ws 或 wss://relay.example.com/ws）");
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

function baseDeviceId(hostname) {
  let h = String(hostname ?? osHostname())
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 48);
  if (!h) h = "magpie";
  if (RESERVED_DEVICE_IDS.has(h)) h = `${h}-device`;
  return h;
}

/**
 * 自动生成一个在本机持久化的设备 ID（主机名 + 4 位随机后缀），
 * 存在 <magpie 配置目录>/plugin-data/magpie-link/device-id。
 * 这样两端都不配 deviceId 也能稳定区分，重启插件宿主后保持不变。
 */
export function autoDeviceId(env = process.env, warn = () => {}) {
  const base = baseDeviceId();
  const file = join(magpieConfigDir(env), "plugin-data", "magpie-link", "device-id");
  try {
    const cur = readFileSync(file, "utf8").trim();
    if (DEVICE_RE.test(cur) && !RESERVED_DEVICE_IDS.has(cur)) return cur;
  } catch {}
  const id = `${base}-${randomUUID().replace(/-/g, "").slice(0, 4)}`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${id}\n`, { mode: 0o600 });
  } catch (e) {
    warn(`无法保存自动生成的设备 ID 到 ${file}（本次使用 ${id}）: ${e?.message || e}`);
  }
  return id;
}

/**
 * 校验并规范化插件选项。配对最简只需要 relayUrl + group。
 * 其余都可省略：deviceId 自动生成；listenPort 默认 3426；localGatewayUrl 默认本机 3425。
 */
export function normalizeConfig(rawOptions, env = process.env, opts = {}) {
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
  const missing = [];
  if (!relayUrl) missing.push("relayUrl");
  if (!raw.group || !String(raw.group).trim()) missing.push("group");
  if (missing.length) {
    throw new Error(
      `尚未配置（缺少 ${missing.join("、")}）。最少只需要 relayUrl 和 group：magpie plugin options magpie-link '{"relayUrl":"wss://你的中继/ws","group":"自定义分组名"}'，说明见 README`,
    );
  }
  const group = normalizeGroup(raw.group);

  let deviceId;
  if (raw.deviceId !== undefined && raw.deviceId !== null && String(raw.deviceId).trim() !== "") {
    deviceId = String(raw.deviceId).trim();
    if (!DEVICE_RE.test(deviceId)) throw new Error("deviceId 只能包含字母、数字、点、下划线和短横线，长度 1–64");
    if (RESERVED_DEVICE_IDS.has(deviceId)) throw new Error(`deviceId 不能使用保留名称 "${deviceId}"（会与网关 API 路径冲突），请换一个`);
  } else {
    deviceId = opts.deviceId ?? autoDeviceId(env, opts.warn);
    if (!DEVICE_RE.test(deviceId) || RESERVED_DEVICE_IDS.has(deviceId)) throw new Error("自动生成的 deviceId 不合法，请显式设置 deviceId");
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

  const rawPort = raw.listenPort;
  const listenPort = rawPort === undefined || rawPort === null || rawPort === "" ? DEFAULT_LISTEN_PORT : Number(rawPort);
  if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
    throw new Error("listenPort 必须是 1–65535 的整数（默认 3426）");
  }
  if (listenPort === gatewayPort) {
    throw new Error(`listenPort ${listenPort} 不能与本机 Magpie 网关端口 ${gatewayPort} 相同，请换一个端口（或省略使用默认 3426）`);
  }
  const listenHost = String(raw.listenHost ?? "127.0.0.1").trim() || "127.0.0.1";
  if (!isLoopbackHost(listenHost) && raw.allowNonLoopbackListen !== true) {
    throw new Error("listenHost 默认只允许回环地址（127.0.0.1 / ::1 / localhost）；确需监听其它网卡请显式设置 allowNonLoopbackListen: true");
  }

  return { relayUrl, group, deviceId, localGatewayUrl, listenPort, listenHost };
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

  const config = normalizeConfig(rawOptions, env, { warn });
  const listenShown = config.listenHost.includes(":") && !config.listenHost.startsWith("[") ? `[${config.listenHost}]` : config.listenHost;

  let stopped = false;
  let ws = null;
  let connected = false;
  let reconnectDelay = 500;
  let reconnectTimer = null;
  let pingTimer = null;
  let lastSeenAt = 0;
  let seq = 0;
  /** 当前同组在线对端设备 ID（不含自己） */
  const online = new Set();
  /** 本次运行期间见过的同组设备 ID（含已离线，用于区分"离线对端"与网关 API 路径） */
  const known = new Set();
  /**
   * 本机用于 Remote magpie 绑定的专用网关密钥（由插件在 Magpie 里注册）。
   * 会随 hello / key 消息在中继的同组房间内共享，让同组设备可以一键绑定；
   * 只在内存里，不写入日志，也不暴露在 /__magpie_link/status 上。
   */
  let gatewayKey = "";
  /** 同组在线对端上报的专用网关密钥：deviceId -> secret */
  const peerKeys = new Map();
  let gatewayOrigin = "";
  try {
    gatewayOrigin = new URL(config.localGatewayUrl).origin;
  } catch {}

  /** 本机发出、等待对端响应的请求：id -> pending */
  const outgoing = new Map();
  /** 中继送来、等待转发给本机网关的请求：relayId -> ctx */
  const incoming = new Map();
  let listener = null;
  let bindTimer = null;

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

  function applyOnline(list) {
    const next = new Set();
    for (const id of Array.isArray(list) ? list : []) {
      if (typeof id === "string" && id !== config.deviceId) next.add(id);
    }
    const added = [...next].filter((x) => !online.has(x));
    const removed = [...online].filter((x) => !next.has(x));
    online.clear();
    for (const x of next) {
      online.add(x);
      known.add(x);
    }
    return { added, removed };
  }

  /** 应用同组在线对端上报的网关密钥映射（只保留在线对端的合法值）。 */
  function applyPeerKeys(map) {
    peerKeys.clear();
    if (!map || typeof map !== "object") return;
    for (const id of online) {
      const k = map[id];
      if (typeof k === "string" && GATEWAY_KEY_RE.test(k)) peerKeys.set(id, k);
    }
  }

  function keyFields() {
    return gatewayKey ? { gatewayKey } : {};
  }

  function peerHint() {
    const base = `http://127.0.0.1:${config.listenPort}`;
    if (online.size === 1) {
      return `组内当前只有一台其他在线设备，Remote magpie 地址可直接填 ${base}（自动指向 "${[...online][0]}"）；多台设备时用 ${base}/<设备ID>`;
    }
    return `组内有多台设备时，Remote magpie 地址用 ${base}/<设备ID> 指定对端`;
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
      // 配对只需分组名：中继按 group 分房间，不再需要 token
      // gatewayKey 是可选扩展：同组设备可据此一键绑定 Remote magpie provider
      send({ type: "hello", group: config.group, device: config.deviceId, protocol: 3, ...keyFields() });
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
      peerKeys.clear();
      failAllOutgoing("与中继的连接已断开");
      abortAllIncoming();
      if (stopped) return;
      if (ev?.code === 4001) {
        log("本设备 ID 已被同一分组内的新连接接管（通常是插件宿主重启后的新实例），当前实例不再重连");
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
        const { added } = applyOnline(msg.online);
        applyPeerKeys(msg.keys);
        log(
          `已连接中继 ${safeUrl(config.relayUrl)}，分组 "${config.group}"，本机设备 "${config.deviceId}"；组内在线对端：${
            [...online].join(", ") || "无"
          }${added.length ? "" : ""}`,
        );
        log(`本机映射已就绪：${listenShown}:${config.listenPort}；${peerHint()}`);
        return;
      }
      case "hello_error": {
        warn(`中继拒绝连接：${msg.message || msg.code || "未知原因"}`);
        return;
      }
      case "presence": {
        const { added, removed } = applyOnline(msg.online);
        applyPeerKeys(msg.keys);
        if (added.length) log(`对端上线（分组 "${config.group}"）：${added.join(", ")}${online.size === 1 ? `；${peerHint()}` : ""}`);
        if (removed.length) log(`对端离线（分组 "${config.group}"）：${removed.join(", ")}`);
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

  function buildStatus() {
    return {
      ok: true,
      service: "magpie-link",
      connected,
      relayUrl: safeUrl(config.relayUrl),
      group: config.group,
      deviceId: config.deviceId,
      online: [...online],
      known: [...known],
      gatewayKeyShared: !!gatewayKey,
      listening: { host: config.listenHost, port: config.listenPort },
    };
  }

  /**
   * 设置本机用于 Remote magpie 的专用网关密钥，并在已连接时立即同步给中继房间。
   * 传空字符串可撤销共享。密钥只留在内存与中继房间内，不写入日志。
   */
  function setGatewayKey(key) {
    const next = String(key ?? "").trim();
    if (next && !GATEWAY_KEY_RE.test(next)) throw new Error("网关密钥格式不合法（需 8–256 个可见 ASCII 字符）");
    if (next === gatewayKey) return;
    gatewayKey = next;
    if (connected) send({ type: "key", ...keyFields() });
  }

  /** 供插件自己的页面服务使用：返回同组对端在线状态及其共享的专用网关密钥。 */
  function peers() {
    const keys = {};
    for (const [id, k] of peerKeys) keys[id] = k;
    return {
      online: [...online],
      known: [...known],
      keys,
    };
  }

  // ---------- 出站：本机回环监听 → 分组内对端网关 ----------

  async function handleLocalRequest(req) {
    if (stopped) return errorResponse(503, "magpie_link_stopped", "Magpie Link 已停止");
    const u = new URL(req.url);
    if (req.method === "GET" && u.pathname === "/__magpie_link/status") {
      return Response.json(buildStatus(), { headers: { "cache-control": "no-store" } });
    }
    if (!connected) {
      return errorResponse(
        502,
        "relay_disconnected",
        `Magpie Link 尚未连上中继 ${safeUrl(config.relayUrl)}，请检查插件配置与网络`,
      );
    }

    const segs = u.pathname.split("/");
    const first = segs.length > 1 ? segs[1] : "";
    let peer = null;
    let path = u.pathname + u.search;
    if (first && online.has(first)) {
      // 显式指定对端：/<设备ID>/...
      peer = first;
      path = `/${segs.slice(2).join("/")}${u.search}`;
    } else if (first && known.has(first) && !online.has(first)) {
      return errorResponse(
        502,
        "peer_offline",
        `分组 "${config.group}" 内的设备 "${first}" 不在线：请确认对端电脑的 Magpie 与 Magpie Link 插件都在运行`,
      );
    } else {
      // 未带设备 ID 前缀：组内只有一台其他在线设备时自动指向它
      if (online.size === 0) {
        return errorResponse(
          502,
          "peer_offline",
          `分组 "${config.group}" 内没有其他在线设备：请确认另一台电脑的 Magpie Link 已安装并配置了相同的分组名 "${config.group}"`,
        );
      }
      if (online.size > 1) {
        return errorResponse(
          400,
          "ambiguous_peer",
          `分组 "${config.group}" 内有多个在线设备（${[...online].join(", ")}）。请把地址写成 http://127.0.0.1:${config.listenPort}/<设备ID>/...，例如 http://127.0.0.1:${config.listenPort}/${[...online][0]}`,
        );
      }
      peer = [...online][0];
      path = u.pathname + u.search;
    }

    const method = (req.method || "GET").toUpperCase();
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
      to: peer,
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

  // ---------- 入站：中继送来的同组请求 → 本机 Magpie 网关 ----------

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

  function listen() {
    if (stopped) return;
    let srv;
    try {
      srv = Bun.serve({
        hostname: config.listenHost,
        port: config.listenPort,
        idleTimeout: 0,
        maxRequestBodySize: MAX_BODY,
        fetch: (req) =>
          handleLocalRequest(req).catch((e) => {
            warn("处理本地请求时出错:", e?.message || e);
            return errorResponse(500, "internal_error", "Magpie Link 内部错误");
          }),
      });
    } catch (err) {
      if (stopped) return;
      const busy = err?.code === "EADDRINUSE" || /in use/i.test(String(err?.message || err));
      log(
        busy
          ? `本地端口 ${config.listenHost}:${config.listenPort} 仍被占用（可能是旧的插件宿主尚未退出），稍后重试`
          : `监听 ${config.listenHost}:${config.listenPort} 失败：${err?.message || err}，稍后重试`,
      );
      bindTimer = setTimeout(
        () => {
          bindTimer = null;
          listen();
        },
        busy ? 1000 : 2000,
      );
      return;
    }
    listener = srv;
    log(`已监听 http://${listenShown}:${config.listenPort}（分组 "${config.group}"，本机设备 "${config.deviceId}"）`);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (bindTimer) clearTimeout(bindTimer);
    bindTimer = null;
    stopPing();
    if (listener) {
      try {
        listener.stop(true);
      } catch {}
      listener = null;
    }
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
    peerKeys.clear();
  }

  // 启动：先开本地回环监听，再连接中继（连接失败会自动重试）
  listen();
  connect();

  return {
    stop,
    config: { ...config },
    status: buildStatus,
    setGatewayKey,
    peers,
  };
}
