// Magpie Link 公网中继服务（单文件，Bun）。
//
// 职责只有一件事：让装在同一台中继上的多台 Magpie 互通，而不需要它们有公网 IP。
//   - 每台电脑上的 Magpie Link 插件主动向本服务发起一条长连接 WebSocket（出站，天然穿透 NAT）；
//   - 请求从一台设备发往另一台设备时，经本服务按 request id 多路复用转发，响应原路流式返回；
//   - 设备用 deviceId + token 认证；可选 allow 列表限制哪些设备可以访问哪些设备。
//
// 本服务不监听公网 HTTP API 转发端口，只暴露 WebSocket 入口（/ws）和健康检查（/healthz）。
// 生产环境请务必通过 TLS 提供服务（直接配置证书，或放在 Caddy / Nginx 之后）。

import { readFileSync } from "node:fs";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

const DEVICE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const HELLO_TIMEOUT_MS = 5_000;
const IDLE_TIMEOUT_MS = 75_000;
const SWEEP_EVERY_MS = 15_000;
/** 单条 WebSocket 消息的硬上限，防止异常客户端撑爆内存（请求体本身按 96 KiB 分片）。 */
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;

export function loadConfig(env = process.env) {
  const cfg = {
    host: "127.0.0.1",
    port: 8787,
    devices: {},
    allow: [],
    tls: null,
  };

  if (env.RELAY_CONFIG) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(env.RELAY_CONFIG, "utf8"));
    } catch (e) {
      throw new Error(`读取 RELAY_CONFIG 失败: ${e?.message || e}`);
    }
    if (raw && typeof raw === "object") {
      if (typeof raw.host === "string" && raw.host.trim()) cfg.host = raw.host.trim();
      if (raw.port !== undefined) cfg.port = Number(raw.port);
      if (raw.devices && typeof raw.devices === "object") {
        for (const [id, token] of Object.entries(raw.devices)) {
          if (typeof token !== "string") throw new Error(`设备 ${id} 的 token 必须是字符串`);
          cfg.devices[id] = token;
        }
      }
      if (Array.isArray(raw.allow)) {
        cfg.allow = raw.allow
          .filter((p) => Array.isArray(p) && p.length === 2)
          .map(([a, b]) => [String(a), String(b)]);
      }
      if (raw.tlsCertFile || raw.tlsKeyFile) {
        cfg.tls = { certFile: raw.tlsCertFile, keyFile: raw.tlsKeyFile };
      }
    }
  }

  // 环境变量覆盖：RELAY_DEVICES="home:tokenA,company:tokenB"
  if (env.RELAY_DEVICES) {
    for (const part of env.RELAY_DEVICES.split(",")) {
      const item = part.trim();
      if (!item) continue;
      const idx = item.indexOf(":");
      if (idx <= 0 || idx === item.length - 1) {
        throw new Error("RELAY_DEVICES 格式应为 deviceId:token,deviceId:token");
      }
      cfg.devices[item.slice(0, idx).trim()] = item.slice(idx + 1).trim();
    }
  }
  if (env.RELAY_HOST) cfg.host = env.RELAY_HOST.trim();
  if (env.RELAY_PORT) cfg.port = Number(env.RELAY_PORT);
  if (env.RELAY_ALLOW) {
    cfg.allow = env.RELAY_ALLOW.split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((pair) => {
        const [a, b] = pair.split(":").map((x) => x.trim());
        return [a, b];
      });
  }
  if (env.RELAY_TLS_CERT || env.RELAY_TLS_KEY) {
    cfg.tls = { certFile: env.RELAY_TLS_CERT, keyFile: env.RELAY_TLS_KEY };
  }

  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    throw new Error("RELAY_PORT 必须是 1–65535 的整数");
  }
  for (const id of Object.keys(cfg.devices)) {
    if (!DEVICE_RE.test(id)) throw new Error(`设备 ID "${id}" 不合法（仅字母、数字、点、下划线、短横线，1–64 位）`);
    if (!cfg.devices[id]) throw new Error(`设备 "${id}" 的 token 不能为空`);
  }
  if (Object.keys(cfg.devices).length === 0) {
    throw new Error("还没有配置任何设备。请设置 RELAY_DEVICES=\"home:tokenA,company:tokenB\" 或 RELAY_CONFIG 指向 JSON 配置文件");
  }
  for (const [a, b] of cfg.allow) {
    if (!DEVICE_RE.test(String(a)) || !DEVICE_RE.test(String(b))) throw new Error(`allow 项不合法: ${a}→${b}`);
  }
  if (cfg.tls) {
    if (!cfg.tls.certFile || !cfg.tls.keyFile) throw new Error("TLS 需要同时提供证书和私钥文件");
    try {
      cfg.tlsCert = readFileSync(cfg.tls.certFile);
      cfg.tlsKey = readFileSync(cfg.tls.keyFile);
    } catch (e) {
      throw new Error(`读取 TLS 证书/私钥失败: ${e?.message || e}`);
    }
  }
  return cfg;
}

function tokenMatches(expected, got) {
  const ha = createHash("sha256").update(String(expected)).digest();
  const hb = createHash("sha256").update(String(got)).digest();
  return timingSafeEqual(ha, hb);
}

function send(ws, obj) {
  try {
    return ws.send(JSON.stringify(obj));
  } catch {
    return -1;
  }
}

/**
 * 启动中继。返回 { server, stop(), port, host, pendingCount() }，便于测试和嵌入。
 */
export function startRelay(config) {
  /** deviceId -> ws */
  const conns = new Map();
  /** relay 请求 id -> { rid, from, to, fromId, fromWs, toWs } */
  const pending = new Map();
  /** `${from}\0${fromId}` -> rid */
  const requesterIndex = new Map();

  function pairAllowed(from, to) {
    if (from === to) return false;
    if (config.allow.length === 0) return true;
    return config.allow.some(([a, b]) => a === from && b === to);
  }

  function onlineList(exclude) {
    const ids = [...conns.keys()].filter((id) => id !== exclude);
    return ids;
  }

  function broadcastPresence() {
    for (const [id, sock] of conns) {
      if (!sock.data.authed || sock.data.cleaned) continue;
      send(sock, { type: "presence", online: onlineList(id) });
    }
  }

  function removeRoute(rid) {
    const route = pending.get(rid);
    if (!route) return null;
    pending.delete(rid);
    requesterIndex.delete(`${route.from}\u0000${route.fromId}`);
    return route;
  }

  function cleanupConn(ws) {
    const data = ws.data;
    if (data.cleaned) return;
    data.cleaned = true;
    if (data.helloTimer) {
      clearTimeout(data.helloTimer);
      data.helloTimer = null;
    }
    if (!data.authed) return;
    const device = data.device;
    data.authed = false;
    if (conns.get(device) === ws) {
      conns.delete(device);
      broadcastPresence();
    }
    // 该设备发出的、还没收到响应的请求：通知对端取消
    for (const route of [...pending.values()]) {
      if (route.fromWs === ws) {
        if (!route.toWs.data.cleaned) send(route.toWs, { type: "cancel", id: route.rid });
        removeRoute(route.rid);
      } else if (route.toWs === ws) {
        if (!route.fromWs.data.cleaned) {
          send(route.fromWs, {
            type: "res_error",
            id: route.fromId,
            code: "peer_offline",
            message: `设备 "${device}" 的连接已断开`,
          });
        }
        removeRoute(route.rid);
      }
    }
  }

  function handleHello(ws, msg) {
    const device = typeof msg.device === "string" ? msg.device : "";
    const token = typeof msg.token === "string" ? msg.token : "";
    if (!DEVICE_RE.test(device) || !token || !(device in config.devices) || !tokenMatches(config.devices[device], token)) {
      send(ws, { type: "hello_error", code: "unauthorized", message: "deviceId 或 token 不正确" });
      try {
        ws.close(4003, "unauthorized");
      } catch {}
      return;
    }
    const old = conns.get(device);
    if (old && old !== ws) {
      // 同一设备重连（或宿主重启）：新连接接管，旧连接退出且不再重连
      if (old.data.helloTimer) {
        clearTimeout(old.data.helloTimer);
        old.data.helloTimer = null;
      }
      try {
        send(old, { type: "hello_error", code: "replaced", message: "本设备已被新的连接接管" });
        old.close(4001, "replaced");
      } catch {}
      cleanupConn(old);
    }
    ws.data.authed = true;
    ws.data.device = device;
    ws.data.lastSeen = Date.now();
    conns.set(device, ws);
    send(ws, { type: "welcome", device, online: onlineList(device) });
    broadcastPresence();
    console.log(`[relay] 设备上线: ${device}（当前在线 ${conns.size} 台）`);
  }

  function handleAuthed(ws, msg) {
    const device = ws.data.device;
    switch (msg.type) {
      case "ping": {
        send(ws, { type: "pong", t: msg.t });
        return;
      }
      case "pong":
        return;
      case "req": {
        if (typeof msg.id !== "string" || !msg.id || msg.id.length > 200) return;
        const to = typeof msg.to === "string" ? msg.to : "";
        const replyErr = (code, message) => send(ws, { type: "req_error", id: msg.id, code, message });
        if (!DEVICE_RE.test(to)) {
          replyErr("bad_target", "目标设备 ID 不合法");
          return;
        }
        if (!pairAllowed(device, to)) {
          replyErr("forbidden", `中继不允许设备 ${device} 访问设备 ${to}`);
          return;
        }
        const target = conns.get(to);
        if (!target || !target.data.authed || target.data.cleaned) {
          replyErr("peer_offline", `设备 "${to}" 不在线`);
          return;
        }
        const rkey = `${device}\u0000${msg.id}`;
        if (requesterIndex.has(rkey)) {
          replyErr("duplicate_id", "重复的请求 id");
          return;
        }
        const rid = randomUUID();
        const route = { rid, from: device, to, fromId: msg.id, fromWs: ws, toWs: target };
        pending.set(rid, route);
        requesterIndex.set(rkey, rid);
        const r = send(target, {
          type: "req",
          id: rid,
          from: device,
          method: msg.method,
          path: msg.path,
          headers: msg.headers,
          hasBody: msg.hasBody === true,
        });
        if (r === -1) {
          removeRoute(rid);
          replyErr("send_failed", "转发到对端失败");
        }
        return;
      }
      case "req_chunk": {
        if (typeof msg.id !== "string") return;
        const rid = requesterIndex.get(`${device}\u0000${msg.id}`);
        if (!rid) return;
        const route = pending.get(rid);
        if (!route || route.toWs.data.cleaned) return;
        const r = send(route.toWs, {
          type: "req_chunk",
          id: rid,
          data: typeof msg.data === "string" ? msg.data : "",
          last: msg.last === true,
        });
        if (r === -1) {
          removeRoute(rid);
          send(ws, {
            type: "res_error",
            id: route.fromId,
            code: "send_failed",
            message: "转发请求体到对端失败",
          });
        }
        return;
      }
      case "cancel": {
        if (typeof msg.id !== "string") return;
        const rid = requesterIndex.get(`${device}\u0000${msg.id}`);
        if (!rid) return;
        const route = removeRoute(rid);
        if (route && !route.toWs.data.cleaned) send(route.toWs, { type: "cancel", id: route.rid });
        return;
      }
      case "res": {
        const route = pending.get(msg.id);
        if (!route || route.to !== device || route.toWs !== ws) return;
        send(route.fromWs, {
          type: "res",
          id: route.fromId,
          status: msg.status,
          statusText: msg.statusText,
          headers: msg.headers,
        });
        return;
      }
      case "res_chunk": {
        const route = pending.get(msg.id);
        if (!route || route.to !== device || route.toWs !== ws) return;
        const last = msg.last === true;
        send(route.fromWs, {
          type: "res_chunk",
          id: route.fromId,
          data: typeof msg.data === "string" ? msg.data : "",
          last,
        });
        if (last) removeRoute(route.rid);
        return;
      }
      case "res_error": {
        const route = pending.get(msg.id);
        if (!route || route.to !== device || route.toWs !== ws) return;
        send(route.fromWs, {
          type: "res_error",
          id: route.fromId,
          code: typeof msg.code === "string" ? msg.code : "upstream_error",
          message: typeof msg.message === "string" ? msg.message : "对端转发失败",
        });
        removeRoute(route.rid);
        return;
      }
      default:
        return;
    }
  }

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    ...(config.tlsCert && config.tlsKey ? { tls: { cert: config.tlsCert, key: config.tlsKey } } : {}),
    development: false,
    websocket: {
      maxPayloadLength: MAX_MESSAGE_BYTES,
      backpressureLimit: 32 * 1024 * 1024,
      closeOnBackpressureLimit: false,
      idleTimeout: 120,
      open(ws) {
        ws.data = {
          authed: false,
          device: "",
          cleaned: false,
          lastSeen: Date.now(),
          helloTimer: setTimeout(() => {
            if (!ws.data.authed) {
              try {
                ws.close(4008, "hello timeout");
              } catch {}
            }
          }, HELLO_TIMEOUT_MS),
        };
      },
      message(ws, raw) {
        ws.data.lastSeen = Date.now();
        let text;
        if (typeof raw === "string") text = raw;
        else {
          try {
            text = Buffer.from(raw).toString("utf8");
          } catch {
            return;
          }
        }
        if (text.length > MAX_MESSAGE_BYTES) {
          try {
            ws.close(1009, "message too big");
          } catch {}
          return;
        }
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;
        if (!ws.data.authed) {
          if (msg.type === "hello") handleHello(ws, msg);
          return;
        }
        handleAuthed(ws, msg);
      },
      close(ws) {
        const device = ws.data?.device;
        const wasAuthed = ws.data?.authed;
        cleanupConn(ws);
        if (wasAuthed) console.log(`[relay] 设备下线: ${device}（当前在线 ${conns.size} 台）`);
      },
    },
    fetch(req, srv) {
      let url;
      try {
        url = new URL(req.url);
      } catch {
        return new Response("bad request", { status: 400 });
      }
      if (url.pathname === "/healthz") {
        return Response.json({
          ok: true,
          service: "magpie-link-relay",
          online: conns.size,
        });
      }
      if (url.pathname === "/ws") {
        const upgrade = (req.headers.get("upgrade") || "").toLowerCase();
        if (upgrade !== "websocket") {
          return Response.json({ error: "WebSocket upgrade required at /ws" }, { status: 426 });
        }
        if (srv.upgrade(req)) return undefined;
        return new Response("upgrade failed", { status: 400 });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });

  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const ws of conns.values()) {
      if (now - ws.data.lastSeen > IDLE_TIMEOUT_MS) {
        try {
          ws.close(4008, "idle timeout");
        } catch {}
      }
    }
  }, SWEEP_EVERY_MS);

  function stop() {
    clearInterval(sweeper);
    for (const ws of [...conns.values()]) {
      try {
        ws.close(1001, "relay stopping");
      } catch {}
    }
    conns.clear();
    pending.clear();
    requesterIndex.clear();
    try {
      server.stop(true);
    } catch {}
  }

  return {
    server,
    stop,
    host: config.host,
    port: server.port,
    pendingCount: () => pending.size,
  };
}

// 直接运行：bun run relay/server.mjs
if (import.meta.main) {
  let cfg;
  try {
    cfg = loadConfig(process.env);
  } catch (e) {
    console.error("[relay] 配置错误:", e?.message || e);
    process.exit(1);
  }
  const relay = startRelay(cfg);
  const scheme = cfg.tlsCert && cfg.tlsKey ? "wss" : "ws";
  console.log(`[relay] Magpie Link 中继已启动：${scheme}://${cfg.host}:${relay.port}/ws`);
  console.log(`[relay] 已登记设备：${Object.keys(cfg.devices).join(", ")}${cfg.allow.length ? "；访问白名单：" + cfg.allow.map(([a, b]) => `${a}→${b}`).join(", ") : "；未设白名单（任何已认证设备可互访）"}`);
  if (scheme === "ws") {
    console.log("[relay] 注意：当前未启用 TLS。公网部署请配置 RELAY_TLS_CERT/RELAY_TLS_KEY，或放在 Caddy/Nginx 的 HTTPS 反向代理之后");
  }
  const shutdown = () => {
    console.log("[relay] 正在停止…");
    relay.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
