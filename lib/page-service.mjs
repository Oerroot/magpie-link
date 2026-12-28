// Magpie Link 页面服务：插件在 127.0.0.1 上起的本机 HTTP 服务（默认端口 3427）。
//
// Magpie 插件页面（page/index.html）只负责把窗口里的框架导航到本服务，真正的界面与 API 都在这里：
//   - GET  /                   带令牌注入的控制面板（ui/index.html）
//   - GET  /app.js /style.css  面板静态资源
//   - GET  /api/status         连接状态 + 同组设备列表（不含密钥明文）
//   - POST /api/bind           为一台在线对端一键绑定 Remote magpie provider
//   - POST /api/unbind         解除由 Magpie Link 创建的一键绑定
//   - POST /api/reference      返回含专用网关密钥的手工配置命令（仅按需）
//   - POST /api/retry-key      重新尝试在 Magpie 里注册专用网关密钥
//
// 安全模型（与社区页面插件的本地服务一致）：
//   - 只监听 127.0.0.1，校验 Host 必须是本机回环名 + 本端口，防 DNS rebinding；
//   - 页面在 Magpie 的 sandbox iframe 里是 opaque origin，fetch 会带 Origin: null，
//     因此仅对 Origin 缺失 / null / 本服务自身 origin 回应 CORS，其它网站一律拒绝；
//   - 所有 /api/* 都要求 HTML 里注入的随机令牌（x-magpie-link-token 请求头），
//     其它网站即使能向 127.0.0.1 发请求也拿不到令牌；
//   - POST 必须是 application/json，写操作在 binder 内串行执行。

import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LinkError } from "./magpie.mjs";

const UI_DIR = fileURLToPath(new URL("../ui/", import.meta.url));
const DEFAULT_PAGE_PORT = 3427;
const MAX_JSON_BODY = 64 * 1024;
const STATIC_FILES = {
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
};

function jsonResponse(status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    },
  });
}

function errorResponse(err, extra = {}) {
  if (err instanceof LinkError) {
    return jsonResponse(err.status, { ok: false, error: { code: err.code, message: err.message } }, extra);
  }
  return jsonResponse(500, { ok: false, error: { code: "internal_error", message: "Magpie Link 内部错误" } }, extra);
}

function constantTimeEqual(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readJsonBody(req) {
  const ct = String(req.headers.get("content-type") ?? "").toLowerCase();
  if (!ct.startsWith("application/json")) {
    throw new LinkError(415, "unsupported_media_type", "请求必须使用 Content-Type: application/json");
  }
  let buf;
  try {
    buf = Buffer.from(await req.arrayBuffer());
  } catch {
    throw new LinkError(400, "bad_request_body", "读取请求体失败");
  }
  if (buf.length > MAX_JSON_BODY) throw new LinkError(413, "request_too_large", "请求体过大");
  let data;
  try {
    data = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new LinkError(400, "bad_json", "请求体不是合法的 JSON");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new LinkError(400, "bad_json", "请求体必须是 JSON 对象");
  }
  return data;
}

/**
 * 启动页面服务。
 * @param {object} opts
 * @param {number} [opts.port] 监听端口；manifest 默认 3427，Magpie 可能通过 options.pagePort 注入新端口
 * @param {object} opts.link startLink 返回的实例
 * @param {object} opts.keyManager createGatewayKeyManager 返回的实例（可空）
 * @param {object} opts.binder createProviderBinder 返回的实例
 * @param {string} [opts.uiDir] 自定义界面目录（测试用）
 */
export function startPageService(opts = {}) {
  const link = opts.link;
  const keyManager = opts.keyManager ?? null;
  const binder = opts.binder;
  const uiDir = opts.uiDir ?? UI_DIR;
  const host = "127.0.0.1";
  if (!link) throw new Error("startPageService 需要 link 实例");
  if (!binder) throw new Error("startPageService 需要 binder 实例");
  const requestedPort = opts.port === undefined || opts.port === null ? DEFAULT_PAGE_PORT : Number(opts.port);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error("页面服务端口必须是 0–65535 的整数");
  }
  const log = opts.log ?? (() => {});
  const warn = opts.warn ?? (() => {});

  const token = randomBytes(24).toString("hex");
  let server = null;

  const actualPort = () => (server && typeof server.port === "number" && server.port > 0 ? server.port : requestedPort);

  function loopbackHosts(port) {
    return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  }

  function hostAllowed(req, port) {
    const h = String(req.headers.get("host") ?? "").toLowerCase();
    return loopbackHosts(port).has(h);
  }

  function originInfo(req, port) {
    const origin = req.headers.get("origin");
    if (origin === null) return { allowed: true, acao: null };
    if (origin === "null") return { allowed: true, acao: "null" };
    const o = origin.toLowerCase();
    const own = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`]);
    if (own.has(o)) return { allowed: true, acao: origin };
    return { allowed: false, acao: null };
  }

  function corsHeaders(info) {
    if (!info.acao) return {};
    return { "access-control-allow-origin": info.acao, vary: "Origin" };
  }

  function cspFor(port) {
    // 与社区页面插件一致：显式列出回环地址给 WebKit 的 opaque origin 用；
    // 不带 [::1]（CSP 源列表里带端口的 IPv6 字面量会被 Chromium 判为无效源）。
    const loop = [`http://127.0.0.1:${port}`, `http://localhost:${port}`].join(" ");
    return [
      "default-src 'none'",
      `script-src 'self' ${loop}`,
      `style-src 'self' 'unsafe-inline' ${loop}`,
      `img-src 'self' data: ${loop}`,
      `font-src 'self' ${loop}`,
      `connect-src 'self' ${loop}`,
      "base-uri 'none'",
      "form-action 'none'",
      // Magpie 桌面窗口是 wails://localhost（macOS/Linux）或 http(s)://wails.localhost（Windows），
      // magpie web 是 http(s) 的 magpie 服务地址；被宿主嵌入是设计意图。
      "frame-ancestors * wails:",
    ].join("; ");
  }

  function serveIndex(port, cors) {
    let html;
    try {
      html = readFileSync(join(uiDir, "index.html"), "utf8");
    } catch (e) {
      warn(`读取界面文件失败：${e?.message || e}`);
      return new Response("Magpie Link UI not found", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    html = html.replaceAll("__MAGPIE_LINK_TOKEN__", token);
    return new Response(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "content-security-policy": cspFor(port),
        ...cors,
      },
    });
  }

  function serveStatic(file, type, cors) {
    let buf;
    try {
      buf = readFileSync(join(uiDir, file));
    } catch {
      return new Response("Not found", { status: 404 });
    }
    return new Response(buf, {
      status: 200,
      headers: {
        "content-type": type,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...cors,
      },
    });
  }

  async function handle(req) {
    const port = actualPort();
    let url;
    try {
      url = new URL(req.url);
    } catch {
      return new Response("bad request", { status: 400 });
    }
    if (!hostAllowed(req, port)) {
      return new Response("forbidden host", { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    const origin = originInfo(req, port);
    if (!origin.allowed) {
      return new Response("forbidden origin", { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    const cors = corsHeaders(origin);
    const method = (req.method || "GET").toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type, x-magpie-link-token",
          "access-control-max-age": "600",
          "cache-control": "no-store",
        },
      });
    }

    const path = url.pathname;

    // ---- 静态资源 / 界面 ----
    if (method === "GET" || method === "HEAD") {
      if (path === "/" || path === "/index.html") {
        const res = serveIndex(port, cors);
        return method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
      }
      const st = STATIC_FILES[path];
      if (st) {
        const res = serveStatic(st.file, st.type, cors);
        return method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
      }
    }

    // ---- API ----
    if (path.startsWith("/api/")) {
      // 所有 API 都要带页面令牌；浏览器跨源时还需先通过预检拿到 CORS 头
      const got = req.headers.get("x-magpie-link-token") ?? "";
      if (!constantTimeEqual(got, token)) {
        return errorResponse(new LinkError(401, "unauthorized", "缺少或无效的页面令牌，请刷新 Magpie Link 页面"), cors);
      }
      try {
        if (path === "/api/status") {
          if (method !== "GET") throw new LinkError(405, "method_not_allowed", "仅支持 GET");
          // 状态查询时顺带在后台重试一次注册密钥（有冷却时间，不会刷 CLI）
          if (keyManager && !keyManager.snapshot().ready) {
            keyManager
              .ensure()
              .then((s) => {
                if (s.ready && s.secret) {
                  try {
                    link.setGatewayKey(s.secret);
                  } catch (e) {
                    warn(`同步专用网关密钥到中继失败：${e?.message || e}`);
                  }
                }
              })
              .catch(() => {});
          }
          return jsonResponse(200, binder.snapshot(), cors);
        }

        if (path === "/api/bind") {
          if (method !== "POST") throw new LinkError(405, "method_not_allowed", "仅支持 POST");
          const body = await readJsonBody(req);
          const result = await binder.bind(body.deviceId);
          return jsonResponse(200, result, cors);
        }

        if (path === "/api/unbind") {
          if (method !== "POST") throw new LinkError(405, "method_not_allowed", "仅支持 POST");
          const body = await readJsonBody(req);
          const result = await binder.unbind(body.deviceId);
          return jsonResponse(200, result, cors);
        }

        if (path === "/api/reference") {
          if (method !== "POST") throw new LinkError(405, "method_not_allowed", "仅支持 POST");
          const body = await readJsonBody(req);
          const result = binder.reference(body.deviceId);
          return jsonResponse(200, result, cors);
        }

        if (path === "/api/retry-key") {
          if (method !== "POST") throw new LinkError(405, "method_not_allowed", "仅支持 POST");
          if (!keyManager) throw new LinkError(404, "not_supported", "当前实例没有密钥管理器");
          await readJsonBody(req);
          const s = await keyManager.ensure({ force: true });
          if (s.ready && s.secret) {
            try {
              link.setGatewayKey(s.secret);
            } catch (e) {
              return errorResponse(new LinkError(500, "gateway_key_invalid", `同步专用网关密钥失败：${e?.message || e}`), cors);
            }
          }
          return jsonResponse(200, binder.snapshot(), cors);
        }

        throw new LinkError(404, "not_found", "未知的接口");
      } catch (err) {
        if (!(err instanceof LinkError)) warn(`处理页面请求 ${method} ${path} 出错：${err?.message || err}`);
        return errorResponse(err, cors);
      }
    }

    return new Response("not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  }

  try {
    server = Bun.serve({
      hostname: host,
      port: requestedPort,
      idleTimeout: 30,
      fetch: handle,
    });
  } catch (err) {
    const code = err?.code === "EADDRINUSE" || /in use/i.test(String(err?.message || err)) ? "page_port_in_use" : "page_listen_failed";
    throw new Error(
      `${code}: 无法监听页面服务 ${host}:${requestedPort}（${err?.message || err}）。可在插件选项里设置 pagePort 换一个端口`,
    );
  }

  log(`页面服务已启动：http://${host}:${server.port}/`);

  return {
    host,
    port: server.port,
    token,
    stop() {
      try {
        server?.stop(true);
      } catch {}
    },
  };
}
