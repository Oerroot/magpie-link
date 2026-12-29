import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LinkError } from "./link.mjs";

const UI_DIR = fileURLToPath(new URL("../ui/", import.meta.url));
const DEFAULT_PAGE_PORT = 3457;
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
    return jsonResponse(
      err.status,
      { ok: false, error: { code: err.code, message: err.message } },
      extra,
    );
  }
  return jsonResponse(
    500,
    {
      ok: false,
      error: { code: "internal_error", message: "Magpie Link 内部错误" },
    },
    extra,
  );
}

function constantTimeEqual(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readJsonBody(req) {
  const ct = String(req.headers.get("content-type") ?? "").toLowerCase();
  if (ct.split(";", 1)[0].trim() !== "application/json") {
    throw new LinkError(
      415,
      "unsupported_media_type",
      "请求必须使用 Content-Type: application/json",
    );
  }
  let buf;
  try {
    buf = Buffer.from(await req.arrayBuffer());
  } catch {
    throw new LinkError(400, "bad_request_body", "读取请求体失败");
  }
  if (buf.length > MAX_JSON_BODY)
    throw new LinkError(413, "request_too_large", "请求体过大");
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

export function startPageService(opts = {}) {
  const link = opts.link;
  const uiDir = opts.uiDir ?? UI_DIR;
  const host = "127.0.0.1";
  if (!link) throw new Error("startPageService 需要 link 实例");

  const requestedPort =
    opts.port === undefined || opts.port === null
      ? DEFAULT_PAGE_PORT
      : Number(opts.port);
  if (
    !Number.isInteger(requestedPort) ||
    requestedPort < 0 ||
    requestedPort > 65535
  ) {
    throw new Error("页面服务端口必须是 0–65535 的整数");
  }
  const log = opts.log ?? (() => {});
  const warn = opts.warn ?? (() => {});

  const token = randomBytes(24).toString("hex");
  let server = null;

  const actualPort = () =>
    server && typeof server.port === "number" && server.port > 0
      ? server.port
      : requestedPort;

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
    const own = new Set([
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      `http://[::1]:${port}`,
    ]);
    if (own.has(o)) return { allowed: true, acao: origin };
    return { allowed: false, acao: null };
  }

  function corsHeaders(info) {
    if (!info.acao) return {};
    return { "access-control-allow-origin": info.acao, vary: "Origin" };
  }

  function cspFor(port) {
    const loop = [`http://127.0.0.1:${port}`, `http://localhost:${port}`].join(
      " ",
    );
    return [
      "default-src 'none'",
      `script-src 'self' ${loop}`,
      `style-src 'self' 'unsafe-inline' ${loop}`,
      `img-src 'self' data: ${loop}`,
      `font-src 'self' ${loop}`,
      `connect-src 'self' ${loop}`,
      "base-uri 'none'",
      "form-action 'none'",

      "frame-ancestors 'self' http://127.0.0.1:* http://localhost:* wails: http://wails.localhost https://wails.localhost",
    ].join("; ");
  }

  function serveIndex(port, cors) {
    let html;
    try {
      html = readFileSync(join(uiDir, "index.html"), "utf8");
    } catch (e) {
      warn(`读取界面文件失败：${e?.message || e}`);
      return new Response("Magpie Link UI not found", {
        status: 500,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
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
        ...(cors["access-control-allow-origin"] === "null" ? {} : cors),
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
      return new Response("forbidden host", {
        status: 403,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    const origin = originInfo(req, port);
    if (!origin.allowed) {
      return new Response("forbidden origin", {
        status: 403,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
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

    if (method === "GET" || method === "HEAD") {
      if (path === "/" || path === "/index.html") {
        const res = serveIndex(port, cors);
        return method === "HEAD"
          ? new Response(null, { status: res.status, headers: res.headers })
          : res;
      }
      const st = STATIC_FILES[path];
      if (st) {
        const res = serveStatic(st.file, st.type, cors);
        return method === "HEAD"
          ? new Response(null, { status: res.status, headers: res.headers })
          : res;
      }
    }

    if (path.startsWith("/api/")) {
      const got = req.headers.get("x-magpie-link-token") ?? "";
      if (!constantTimeEqual(got, token)) {
        return errorResponse(
          new LinkError(
            401,
            "unauthorized",
            "缺少或无效的页面令牌，请刷新 Magpie Link 页面",
          ),
          cors,
        );
      }
      try {
        if (path === "/api/status" && method === "GET")
          return jsonResponse(200, await link.call({ action: "status" }), cors);
        if (path === "/api/device" && method === "POST") {
          const data = await readJsonBody(req);
          server.timeout(req, 0);
          return jsonResponse(200, await link.call(data), cors);
        }
        throw new LinkError(404, "not_found", "未知的接口");
      } catch (err) {
        if (!(err instanceof LinkError))
          warn(`处理页面请求 ${method} ${path} 出错：${err?.message || err}`);
        return errorResponse(err, cors);
      }
    }

    return new Response("not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  try {
    server = Bun.serve({
      hostname: host,
      port: requestedPort,
      maxRequestBodySize: MAX_JSON_BODY,
      idleTimeout: 120,
      fetch: handle,
    });
  } catch (err) {
    const code =
      err?.code === "EADDRINUSE" || /in use/i.test(String(err?.message || err))
        ? "page_port_in_use"
        : "page_listen_failed";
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
