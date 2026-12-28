// Magpie Link 公网中继服务（单文件，Bun，零设备配置）。
//
// 职责只有一件事：让连到同一个中继、且使用相同「分组名」的 Magpie 设备互相可达，
// 而不需要它们有公网 IP。
//   - 每台电脑上的 Magpie Link 插件主动向本服务发起一条长连接 WebSocket（出站，天然穿透 NAT）；
//   - 客户端在 hello 里带上自定义分组名 group 和本机 deviceId，中继按 group 分房间；
//   - 同组设备之间按 request id 多路复用转发请求与流式响应；
//   - 中继不需要配置任何设备、token、白名单或数据库。
//
// 安全提示：分组名等价于「房间口令」，知道中继地址和分组名的人都能加入同一组；
// 真正的 API 鉴权仍由被访问设备的 Magpie 网关密钥负责（插件转发时会强制走 tunnels 校验）。
// 协议 3（可选扩展）：客户端在 hello / key 消息里可携带本机专用的网关密钥 gatewayKey，
// 中继只把它转发给同组其他在线设备，用于「一键绑定 Remote magpie provider」；
// 旧版中继会忽略该字段，旧版客户端也会忽略 presence/welcome 里的 keys 字段。
// 生产环境请务必通过 TLS（wss://）提供服务（直接配置证书，或放在 Caddy / Nginx 之后）。

import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const DEVICE_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** 客户端上报的专用网关密钥：8–256 个可见 ASCII 字符。 */
const GATEWAY_KEY_RE = /^[\x21-\x7e]{8,256}$/;
const GROUP_MAX = 64;
const HELLO_TIMEOUT_MS = 5_000;
const IDLE_TIMEOUT_MS = 75_000;
const SWEEP_EVERY_MS = 15_000;
/** 单个分组最多同时在线的设备数，防止异常客户端刷爆内存。 */
const MAX_GROUP_DEVICES = 64;
/** 单条 WebSocket 消息的硬上限，防止异常客户端撑爆内存（请求体本身按 96 KiB 分片）。 */
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;

/** 分组名：1–64 个字符，不能包含控制字符；两端写一样的就进入同一组。 */
export function validGroup(group) {
  if (typeof group !== "string") return false;
  const g = group.trim();
  if (!g || g.length > GROUP_MAX) return false;
  return !/[\u0000-\u001f\u007f]/.test(g);
}

export function loadConfig(env = process.env) {
  const cfg = {
    host: env.RELAY_HOST ? env.RELAY_HOST.trim() : "127.0.0.1",
    port: env.RELAY_PORT ? Number(env.RELAY_PORT) : 8787,
    tls: null,
  };
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    throw new Error("RELAY_PORT 必须是 1–65535 的整数");
  }
  if (env.RELAY_TLS_CERT || env.RELAY_TLS_KEY) {
    if (!env.RELAY_TLS_CERT || !env.RELAY_TLS_KEY) throw new Error("TLS 需要同时提供 RELAY_TLS_CERT 和 RELAY_TLS_KEY");
    try {
      cfg.tlsCert = readFileSync(env.RELAY_TLS_CERT);
      cfg.tlsKey = readFileSync(env.RELAY_TLS_KEY);
    } catch (e) {
      throw new Error(`读取 TLS 证书/私钥失败: ${e?.message || e}`);
    }
  }
  return cfg;
}

function send(ws, obj) {
  try {
    return ws.send(JSON.stringify(obj));
  } catch {
    return -1;
  }
}

/**
 * 启动中继。返回 { server, stop(), port, host, pendingCount(), groupCount() }，便于测试和嵌入。
 */
export function startRelay(config) {
  /** group -> Map(deviceId -> ws) */
  const groups = new Map();
  /** relay 请求 id -> { rid, group, from, to, fromId, fromWs, toWs } */
  const pending = new Map();
  /** `${group}\0${from}\0${fromId}` -> rid */
  const requesterIndex = new Map();

  function onlineList(group, exclude) {
    const room = groups.get(group);
    if (!room) return [];
    return [...room.keys()].filter((id) => id !== exclude);
  }

  function onlineCount() {
    let n = 0;
    for (const room of groups.values()) n += room.size;
    return n;
  }

  /** 同组在线对端（不含 exclude）已上报的专用网关密钥映射。 */
  function onlineKeys(group, exclude) {
    const room = groups.get(group);
    const keys = {};
    if (!room) return keys;
    for (const [id, sock] of room) {
      if (id === exclude || !sock.data.authed || sock.data.cleaned) continue;
      if (sock.data.gatewayKey) keys[id] = sock.data.gatewayKey;
    }
    return keys;
  }

  function cleanGatewayKey(value) {
    return typeof value === "string" && GATEWAY_KEY_RE.test(value) ? value : "";
  }

  function broadcastPresence(group) {
    const room = groups.get(group);
    if (!room) return;
    for (const [id, sock] of room) {
      if (!sock.data.authed || sock.data.cleaned) continue;
      send(sock, { type: "presence", online: onlineList(group, id), keys: onlineKeys(group, id) });
    }
  }

  function removeRoute(rid) {
    const route = pending.get(rid);
    if (!route) return null;
    pending.delete(rid);
    requesterIndex.delete(`${route.group}\u0000${route.from}\u0000${route.fromId}`);
    return route;
  }

  function cleanupConn(ws) {
    const data = ws.data;
    if (!data || data.cleaned) return;
    data.cleaned = true;
    if (data.helloTimer) {
      clearTimeout(data.helloTimer);
      data.helloTimer = null;
    }
    if (!data.authed) return;
    const { group, device } = data;
    data.authed = false;
    const room = groups.get(group);
    if (room && room.get(device) === ws) {
      room.delete(device);
      if (room.size === 0) groups.delete(group);
      broadcastPresence(group);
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
            message: `分组 "${group}" 中的设备 "${device}" 连接已断开`,
          });
        }
        removeRoute(route.rid);
      }
    }
  }

  function handleHello(ws, msg) {
    const group = typeof msg.group === "string" ? msg.group.trim() : "";
    const device = typeof msg.device === "string" ? msg.device : "";
    if (!validGroup(group) || !DEVICE_RE.test(device)) {
      send(ws, {
        type: "hello_error",
        code: "bad_request",
        message: "group（1–64 个字符的分组名）和 device（字母、数字、点、下划线、短横线，1–64 位）必填",
      });
      try {
        ws.close(4002, "bad request");
      } catch {}
      return;
    }
    let room = groups.get(group);
    if (!room) {
      room = new Map();
      groups.set(group, room);
    }
    const old = room.get(device);
    if (old && old !== ws) {
      // 同组内同一设备重连（或宿主重启）：新连接接管，旧连接退出且不再重连
      if (old.data.helloTimer) {
        clearTimeout(old.data.helloTimer);
        old.data.helloTimer = null;
      }
      try {
        send(old, { type: "hello_error", code: "replaced", message: "本设备已被同一分组内的新连接接管" });
        old.close(4001, "replaced");
      } catch {}
      cleanupConn(old);
      if (!groups.has(group)) {
        room = new Map();
        groups.set(group, room);
      }
    }
    if (!room.has(device) && room.size >= MAX_GROUP_DEVICES) {
      send(ws, { type: "hello_error", code: "group_full", message: `分组 "${group}" 在线设备已达上限 ${MAX_GROUP_DEVICES}` });
      try {
        ws.close(4004, "group full");
      } catch {}
      return;
    }
    ws.data.authed = true;
    ws.data.group = group;
    ws.data.device = device;
    ws.data.gatewayKey = cleanGatewayKey(msg.gatewayKey);
    ws.data.lastSeen = Date.now();
    room.set(device, ws);
    send(ws, { type: "welcome", group, device, online: onlineList(group, device), keys: onlineKeys(group, device) });
    broadcastPresence(group);
    console.log(`[relay] 设备加入分组 "${group}": ${device}（该组在线 ${room.size} 台）`);
  }

  function handleAuthed(ws, msg) {
    const { group, device } = ws.data;
    const room = groups.get(group);
    switch (msg.type) {
      case "ping": {
        send(ws, { type: "pong", t: msg.t });
        return;
      }
      case "pong":
        return;
      case "key": {
        // 设备上报/更新自己的专用网关密钥（例如插件启动后才在 Magpie 里注册好）
        const next = cleanGatewayKey(msg.gatewayKey);
        if (next !== ws.data.gatewayKey) {
          ws.data.gatewayKey = next;
          broadcastPresence(group);
        }
        return;
      }
      case "req": {
        if (typeof msg.id !== "string" || !msg.id || msg.id.length > 200) return;
        const to = typeof msg.to === "string" ? msg.to : "";
        const replyErr = (code, message) => send(ws, { type: "req_error", id: msg.id, code, message });
        if (!DEVICE_RE.test(to) || to === device) {
          replyErr("bad_target", "目标设备 ID 不合法（不能是自己）");
          return;
        }
        const target = room?.get(to);
        if (!target || !target.data.authed || target.data.cleaned) {
          replyErr("peer_offline", `分组 "${group}" 内没有在线设备 "${to}"`);
          return;
        }
        const rkey = `${group}\u0000${device}\u0000${msg.id}`;
        if (requesterIndex.has(rkey)) {
          replyErr("duplicate_id", "重复的请求 id");
          return;
        }
        const rid = randomUUID();
        const route = { rid, group, from: device, to, fromId: msg.id, fromWs: ws, toWs: target };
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
        const rid = requesterIndex.get(`${group}\u0000${device}\u0000${msg.id}`);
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
        const rid = requesterIndex.get(`${group}\u0000${device}\u0000${msg.id}`);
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
          group: "",
          device: "",
          gatewayKey: "",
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
        const group = ws.data?.group;
        const device = ws.data?.device;
        const wasAuthed = ws.data?.authed;
        cleanupConn(ws);
        if (wasAuthed) {
          const room = groups.get(group);
          console.log(`[relay] 设备离开分组 "${group}": ${device}（该组在线 ${room ? room.size : 0} 台）`);
        }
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
          groups: groups.size,
          online: onlineCount(),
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
    for (const room of groups.values()) {
      for (const ws of room.values()) {
        if (now - ws.data.lastSeen > IDLE_TIMEOUT_MS) {
          try {
            ws.close(4008, "idle timeout");
          } catch {}
        }
      }
    }
  }, SWEEP_EVERY_MS);

  function stop() {
    clearInterval(sweeper);
    for (const room of groups.values()) {
      for (const ws of room.values()) {
        try {
          ws.close(1001, "relay stopping");
        } catch {}
      }
    }
    groups.clear();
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
    groupCount: () => groups.size,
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
  console.log("[relay] 无需任何设备配置：客户端填相同分组名（group）即自动组网");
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
