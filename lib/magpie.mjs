// 与 Magpie 本体打交道的辅助能力：
//   1. 调用 `$MAGPIE_EXE`（Magpie 插件宿主会通过 MAGPIE_EXE 告诉我们当前可执行文件）；
//   2. 为本机自动准备一把 Magpie Link 专用网关密钥（在 Magpie 的 Gateway keys 里注册）；
//   3. 一键绑定：为同组在线对端创建 / 更新 Remote magpie provider（`magpie provider add remote-magpie ...`）。
//
// 不直接改写 providers.json / 网关密钥存储，所有写操作都走 Magpie 官方 CLI，
// 这样 Magpie 运行中的进程也能感知配置变化。读取 providers.json 仅用于判断是否已绑定和选择不冲突的 id。

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { magpieConfigDir } from "./paths.mjs";

const GATEWAY_KEY_RE = /^[\x21-\x7e]{8,256}$/;
const DEVICE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const KEY_NAME = "magpie-link";
const PROVIDER_PRESET = "remote-magpie";

/** 带 HTTP 状态码与错误码的业务错误，页面服务直接据此回应 JSON。 */
export class LinkError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "LinkError";
    this.status = status;
    this.code = code;
  }
}

function stripAnsi(s) {
  return String(s ?? "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

function cleanCliOutput(res, max = 600) {
  const text = stripAnsi([res?.stderr, res?.stdout].filter(Boolean).join("\n"))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" · ");
  if (!text) return res?.code === -2 ? "执行超时" : `退出码 ${res?.code ?? "?"}`;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 定位当前 Magpie 可执行文件；插件宿主里优先用 MAGPIE_EXE。 */
export function magpieExe(env = process.env) {
  const fromEnv = String(env?.MAGPIE_EXE ?? "").trim();
  if (fromEnv) return fromEnv;
  const home = String(env?.HOME ?? "").trim() || homedir();
  const candidates = [];
  if (process.platform === "darwin") {
    candidates.push(
      "/Applications/magpie.app/Contents/MacOS/magpie",
      join(home, "Applications/magpie.app/Contents/MacOS/magpie"),
      "/opt/homebrew/bin/magpie",
      "/usr/local/bin/magpie",
    );
  } else if (process.platform === "win32") {
    const local = String(env?.LOCALAPPDATA ?? "").trim();
    if (local) candidates.push(join(local, "Programs", "magpie", "magpie.exe"));
  } else {
    candidates.push("/usr/local/bin/magpie", "/usr/bin/magpie", join(home, ".local", "bin", "magpie"));
  }
  for (const p of candidates) {
    try {
      if (existsSync(p)) return p;
    } catch {}
  }
  return "";
}

/**
 * 执行一次 Magpie CLI 子命令。不经过 shell，参数原样传给可执行文件。
 * 返回 { code, stdout, stderr }；找不到可执行文件时 code = -1，超时 code = -2。
 */
export async function runMagpie(args, { env = process.env, exe, timeoutMs = 30_000 } = {}) {
  const bin = exe || magpieExe(env);
  if (!bin) return { code: -1, stdout: "", stderr: "找不到 Magpie 可执行文件（MAGPIE_EXE 未设置）" };
  let proc;
  try {
    proc = Bun.spawn({
      cmd: [bin, ...args],
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e) {
    return { code: -1, stdout: "", stderr: String(e?.message || e) };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {}
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) return { code: -2, stdout, stderr: `${stderr}\n执行超时（${Math.round(timeoutMs / 1000)}s）`.trim() };
    return { code: typeof code === "number" ? code : 1, stdout, stderr };
  } catch (e) {
    return { code: -1, stdout: "", stderr: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

function writeFileAtomic(file, content, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, file);
}

/**
 * 专用网关密钥管理器。
 *
 * 每台设备在 `<config>/plugin-data/magpie-link/gateway-key` 里持久化一把随机密钥
 * （`mlk_...`，0600 权限），并通过 `magpie gateway-key add magpie-link --key <密钥>`
 * 注册到本机 Magpie。若该密钥已在 Magpie 里注册过（重复启动），视为成功。
 */
export function createGatewayKeyManager(opts = {}) {
  const env = opts.env ?? process.env;
  const configDir = opts.configDir ?? magpieConfigDir(env);
  const run = opts.runMagpie ?? runMagpie;
  const log = opts.log ?? (() => {});
  const warn = opts.warn ?? (() => {});
  const name = opts.name ?? KEY_NAME;
  const file = join(configDir, "plugin-data", "magpie-link", "gateway-key");
  const retryCooldownMs = opts.retryCooldownMs ?? 5000;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  let state = { ready: false, error: null, secret: "", name };
  let inflight = null;
  let lastAttemptAt = 0;

  function loadOrCreateSecret() {
    try {
      const cur = readFileSync(file, "utf8").trim();
      if (GATEWAY_KEY_RE.test(cur) && !cur.startsWith("sk-magpie-")) return cur;
    } catch {}
    const secret = `mlk_${randomBytes(24).toString("base64url")}`;
    writeFileAtomic(file, `${secret}\n`, 0o600);
    return secret;
  }

  async function attempt() {
    let secret;
    try {
      secret = loadOrCreateSecret();
    } catch (e) {
      state = { ...state, ready: false, error: `无法保存专用网关密钥（${file}）：${e?.message || e}` };
      return { ...state };
    }
    let res;
    try {
      res = await run(["gateway-key", "add", name, "--key", secret], { env, timeoutMs });
    } catch (e) {
      res = { code: -1, stdout: "", stderr: String(e?.message || e) };
    }
    const combined = stripAnsi(`${res.stderr || ""}\n${res.stdout || ""}`);
    if (res.code === 0 || /already has(?: this| the same)? key/i.test(combined)) {
      state = { ready: true, error: null, secret, name };
      log(`已在 Magpie 中准备好专用网关密钥 "${name}"，可被同组设备用于一键绑定`);
    } else {
      const why = cleanCliOutput(res) || `退出码 ${res.code}`;
      state = { ...state, ready: false, error: `在 Magpie 中注册专用网关密钥失败：${why}` };
      warn(state.error);
    }
    return { ...state };
  }

  /** 确保密钥存在并已注册；失败后再次调用会按冷却时间重试。 */
  function ensure({ force = false } = {}) {
    if (state.ready) return Promise.resolve({ ...state });
    if (inflight) return inflight;
    const now = Date.now();
    if (!force && lastAttemptAt && now - lastAttemptAt < retryCooldownMs) return Promise.resolve({ ...state });
    lastAttemptAt = now;
    inflight = attempt().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  /** 当前状态（不含密钥明文）。 */
  function snapshot() {
    return { ready: state.ready, error: state.error, name: state.name };
  }

  /** 仅进程内可用：读取已就绪的密钥明文。 */
  function secret() {
    return state.ready ? state.secret : "";
  }

  return { ensure, snapshot, secret, file, name };
}

/** 根据本机监听地址推导对端 provider 的根 URL。 */
export function loopbackBaseUrl(host, port) {
  const h = String(host ?? "127.0.0.1").trim().toLowerCase();
  if (h === "::1" || h === "[::1]") return `http://[::1]:${port}`;
  if (h === "127.0.0.1" || h === "localhost" || !h) return `http://127.0.0.1:${port}`;
  return `http://${h}:${port}`;
}

function trimSlash(s) {
  return String(s ?? "").trim().replace(/\/+$/, "");
}

function isRemoteMagpie(p) {
  return !!p && typeof p === "object" && String(p.preset ?? "") === PROVIDER_PRESET;
}

/** provider 是否指向给定的设备根 URL（允许尾部带 /v1 等 API 路径）。 */
export function providerMatchesUrl(p, url) {
  if (!isRemoteMagpie(p)) return false;
  const target = trimSlash(url);
  if (!target) return false;
  for (const field of ["chat", "responses", "anthropic", "decide"]) {
    const v = trimSlash(p[field]);
    if (v && (v === target || v.startsWith(`${target}/`))) return true;
  }
  return false;
}

/** 从 Remote magpie provider 的地址里解析出它指向的本机回环对端设备 ID。 */
function peerIdFromProvider(p, baseUrl) {
  if (!isRemoteMagpie(p)) return "";
  const prefix = `${trimSlash(baseUrl)}/`;
  for (const field of ["chat", "responses", "anthropic", "decide"]) {
    const v = trimSlash(p[field]);
    if (!v.startsWith(prefix)) continue;
    const first = v.slice(prefix.length).split(/[/?#]/)[0];
    if (first && first !== "v1" && DEVICE_RE.test(first)) return first;
  }
  return "";
}

function slugify(s) {
  let x = String(s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-+/g, "-");
  if (x.length > 48) x = x.slice(0, 48).replace(/-+$/g, "");
  return x;
}

const RESERVED_PROVIDER_IDS = new Set(["magpie", "group", "auto"]);

/** 为对端设备挑一个未被占用、符合 Magpie provider id 规则的 id。 */
export function pickProviderId(providers, peerId) {
  const taken = new Set((Array.isArray(providers) ? providers : []).map((p) => String(p?.id ?? "").toLowerCase()));
  let base = slugify(peerId) || "device";
  if (RESERVED_PROVIDER_IDS.has(base)) base = `link-${base}`;
  const candidates = [base];
  if (!base.startsWith("link-")) candidates.push(`link-${base}`);
  for (let i = 2; i < 1000; i++) candidates.push(`${base}-${i}`);
  for (const c of candidates) {
    const id = slugify(c);
    if (id && !RESERVED_PROVIDER_IDS.has(id) && !taken.has(id)) return id;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/**
 * 一键绑定 / 状态查询。
 * 依赖 link 实例（需要 status() 与 peers()），所有写操作走 runMagpie。
 */
export function createProviderBinder(opts = {}) {
  const link = opts.link;
  const env = opts.env ?? process.env;
  const configDir = opts.configDir ?? magpieConfigDir(env);
  const run = opts.runMagpie ?? runMagpie;
  const log = opts.log ?? (() => {});
  const warn = opts.warn ?? (() => {});
  const keyManager = opts.keyManager ?? null;
  const addTimeoutMs = opts.addTimeoutMs ?? 35_000;
  const shortTimeoutMs = opts.shortTimeoutMs ?? 15_000;

  if (!link || typeof link.status !== "function" || typeof link.peers !== "function") {
    throw new Error("createProviderBinder 需要 startLink 返回的实例");
  }

  const providersFile = join(configDir, "providers.json");
  const bindingsFile = join(configDir, "plugin-data", "magpie-link", "bindings.json");
  const baseUrl = loopbackBaseUrl(link.config.listenHost, link.config.listenPort);

  let chain = Promise.resolve();
  function withLock(fn) {
    const p = chain.then(fn, fn);
    chain = p.then(
      () => {},
      () => {},
    );
    return p;
  }

  function readProviders() {
    let text;
    try {
      text = readFileSync(providersFile, "utf8");
    } catch (e) {
      if (e?.code === "ENOENT") return [];
      throw new LinkError(500, "providers_unreadable", `读取 Magpie providers.json 失败：${e?.message || e}`);
    }
    try {
      const data = JSON.parse(text);
      const list = data && Array.isArray(data.providers) ? data.providers : [];
      return list.filter((p) => p && typeof p === "object");
    } catch (e) {
      throw new LinkError(500, "providers_unreadable", `解析 Magpie providers.json 失败：${e?.message || e}`);
    }
  }

  function loadBindings() {
    try {
      const data = JSON.parse(readFileSync(bindingsFile, "utf8"));
      if (data && typeof data.bindings === "object" && data.bindings && !Array.isArray(data.bindings)) return data.bindings;
    } catch {}
    return {};
  }

  function saveBindings(bindings) {
    try {
      writeFileAtomic(bindingsFile, `${JSON.stringify({ version: 1, bindings }, null, 2)}\n`, 0o600);
    } catch (e) {
      warn(`保存绑定记录失败（${bindingsFile}）：${e?.message || e}`);
    }
  }

  function peerUrl(peerId) {
    return `${baseUrl}/${peerId}`;
  }

  function findProviderForPeer(providers, peerId, bindings = {}) {
    const url = peerUrl(peerId);
    const rec = bindings[peerId];
    if (rec?.providerId) {
      const byId = providers.find((p) => p.id === rec.providerId);
      if (byId && isRemoteMagpie(byId)) return byId;
    }
    return providers.find((p) => providerMatchesUrl(p, url)) || null;
  }

  function isManaged(bindings, provider) {
    if (!provider) return false;
    for (const rec of Object.values(bindings)) {
      if (rec && rec.providerId === provider.id && rec.managed !== false) return true;
    }
    return false;
  }

  /** 页面轮询用的完整状态（不含任何密钥明文）。 */
  function snapshot() {
    const st = link.status();
    const pe = link.peers();
    let providers = [];
    let providerError = null;
    try {
      providers = readProviders();
    } catch (e) {
      providerError = e?.message || String(e);
    }
    const bindings = loadBindings();
    const ids = new Set();
    for (const id of st.online) ids.add(id);
    for (const id of st.known) ids.add(id);
    for (const id of Object.keys(bindings)) ids.add(id);
    for (const p of providers) {
      const id = peerIdFromProvider(p, baseUrl);
      if (id) ids.add(id);
    }
    ids.delete(st.deviceId);

    const peers = [...ids]
      .filter((id) => typeof id === "string" && DEVICE_RE.test(id))
      .map((id) => {
        const online = st.online.includes(id);
        const provider = findProviderForPeer(providers, id, bindings);
        return {
          deviceId: id,
          online,
          bound: !!provider,
          providerId: provider?.id ?? null,
          providerName: provider?.name ?? null,
          managed: isManaged(bindings, provider),
          keyAvailable: online && !!pe.keys[id],
          providerUrl: peerUrl(id),
          suggestedProviderId: provider?.id ?? pickProviderId(providers, id),
        };
      })
      .sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.deviceId.localeCompare(b.deviceId);
      });

    return {
      ok: true,
      self: {
        deviceId: st.deviceId,
        group: st.group,
        relayUrl: st.relayUrl,
        connected: st.connected,
        listenHost: link.config.listenHost,
        listenPort: link.config.listenPort,
        listenUrl: baseUrl,
        gatewayKey: keyManager ? keyManager.snapshot() : { ready: !!st.gatewayKeyShared, error: null, name: KEY_NAME },
      },
      peers,
      providerError,
    };
  }

  async function bind(peerIdRaw) {
    return withLock(async () => {
      const peerId = String(peerIdRaw ?? "").trim();
      if (!peerId) throw new LinkError(400, "bad_request", "缺少要绑定的设备 ID");
      if (!DEVICE_RE.test(peerId)) throw new LinkError(400, "bad_request", "设备 ID 格式不合法");
      const st = link.status();
      if (peerId === st.deviceId) throw new LinkError(400, "cannot_bind_self", "不能绑定本机自己，请选择同组的另一台设备");
      if (!st.connected) throw new LinkError(409, "relay_disconnected", "尚未连接中继，请检查插件配置与网络");
      if (!st.online.includes(peerId)) {
        throw new LinkError(409, "peer_offline", `设备 "${peerId}" 当前不在线，请确认对端电脑的 Magpie 与 Magpie Link 都在运行`);
      }
      const pe = link.peers();
      const key = pe.keys[peerId];
      if (!key) {
        throw new LinkError(
          409,
          "gateway_key_unavailable",
          `对端 "${peerId}" 尚未上报专用网关密钥。请确认对端已更新到支持一键绑定的最新版 Magpie Link，并且中继已更新到最新版 relay/server.mjs`,
        );
      }

      const url = peerUrl(peerId);
      const bindings = loadBindings();
      const providers = readProviders();
      const rec = bindings[peerId] || null;

      let existing = null;
      if (rec?.providerId) {
        const byId = providers.find((p) => p.id === rec.providerId);
        if (byId && isRemoteMagpie(byId)) existing = byId;
      }
      if (!existing) existing = providers.find((p) => providerMatchesUrl(p, url)) || null;

      if (existing) {
        const managed = rec && rec.providerId === existing.id && rec.managed !== false;
        if (managed) {
          const needUrl = !providerMatchesUrl(existing, url);
          const needKey = existing.key !== key;
          if (needUrl || needKey) {
            const args = ["provider", "set", existing.id];
            if (needUrl) args.push(`url=${url}`);
            if (needKey) args.push(`key=${key}`);
            const res = await run(args, { env, timeoutMs: shortTimeoutMs });
            if (res.code !== 0) {
              throw new LinkError(502, "provider_update_failed", `更新 provider "${existing.id}" 失败：${cleanCliOutput(res)}`);
            }
            bindings[peerId] = { ...rec, name: existing.name || rec.name, url, updatedAt: new Date().toISOString() };
            saveBindings(bindings);
            log(`已更新设备 "${peerId}" 的 Remote magpie provider "${existing.id}"`);
            return {
              ok: true,
              alreadyBound: true,
              updated: true,
              providerId: existing.id,
              name: existing.name || rec.name || existing.id,
              url,
              message: `已更新 provider "${existing.id}" 的地址与密钥`,
            };
          }
        }
        return {
          ok: true,
          alreadyBound: true,
          updated: false,
          providerId: existing.id,
          name: existing.name || existing.id,
          url,
          message: `已存在指向该设备的 Remote magpie provider "${existing.id}"`,
        };
      }

      // 新建 provider
      const providerId = pickProviderId(providers, peerId);
      const name = `Magpie Link · ${peerId}`;
      const res = await run(["provider", "add", "remote-magpie", key, `url=${url}`, `id=${providerId}`, `name=${name}`], {
        env,
        timeoutMs: addTimeoutMs,
      });
      if (res.code !== 0) {
        // 可能是并发或人工已添加：再读一次，若已存在同地址 provider 就当作已绑定
        let dup = null;
        try {
          dup = readProviders().find((p) => providerMatchesUrl(p, url)) || null;
        } catch {}
        if (dup) {
          return {
            ok: true,
            alreadyBound: true,
            updated: false,
            providerId: dup.id,
            name: dup.name || dup.id,
            url,
            message: `已存在指向该设备的 Remote magpie provider "${dup.id}"`,
          };
        }
        throw new LinkError(502, "provider_add_failed", `Magpie 添加 provider 失败：${cleanCliOutput(res)}`);
      }

      let actual = null;
      try {
        actual = readProviders().find((p) => providerMatchesUrl(p, url)) || null;
      } catch {}
      const actualId = actual?.id || providerId;
      bindings[peerId] = {
        providerId: actualId,
        name: actual?.name || name,
        url,
        createdAt: new Date().toISOString(),
        managed: true,
      };
      saveBindings(bindings);
      log(`已把设备 "${peerId}" 绑定为 Remote magpie provider "${actualId}"`);
      return {
        ok: true,
        alreadyBound: false,
        updated: false,
        providerId: actualId,
        name: actual?.name || name,
        url,
        message: `已绑定为 Remote magpie provider "${actualId}"`,
      };
    });
  }

  async function unbind(peerIdRaw) {
    return withLock(async () => {
      const peerId = String(peerIdRaw ?? "").trim();
      if (!peerId) throw new LinkError(400, "bad_request", "缺少要解除绑定的设备 ID");
      const bindings = loadBindings();
      const rec = bindings[peerId];
      if (!rec || !rec.providerId || rec.managed === false) {
        throw new LinkError(409, "not_managed", "这个 provider 不是由 Magpie Link 一键创建或绑定的，请在 Magpie 的 Providers 页面中手动移除");
      }
      let exists = false;
      try {
        exists = readProviders().some((p) => p.id === rec.providerId);
      } catch {}
      if (exists) {
        const res = await run(["provider", "rm", rec.providerId], { env, timeoutMs: shortTimeoutMs });
        if (res.code !== 0) {
          const out = cleanCliOutput(res);
          if (!/not found|no such|不存在|找不到/i.test(out)) {
            throw new LinkError(502, "provider_remove_failed", `移除 provider "${rec.providerId}" 失败：${out}`);
          }
        }
      }
      delete bindings[peerId];
      saveBindings(bindings);
      log(`已解除设备 "${peerId}" 的绑定（provider "${rec.providerId}"）`);
      return { ok: true, removed: rec.providerId, deviceId: peerId, message: `已移除 provider "${rec.providerId}"` };
    });
  }

  /** 手工配置参考：返回含网关密钥的 CLI 命令，仅在页面点击“复制配置参考”时按需生成。 */
  function reference(peerIdRaw) {
    const peerId = String(peerIdRaw ?? "").trim();
    if (!peerId || !DEVICE_RE.test(peerId)) throw new LinkError(400, "bad_request", "设备 ID 格式不合法");
    const st = link.status();
    if (peerId === st.deviceId) throw new LinkError(400, "cannot_bind_self", "不能复制本机的配置参考");
    if (!st.online.includes(peerId)) throw new LinkError(409, "peer_offline", `设备 "${peerId}" 当前不在线`);
    const key = link.peers().keys[peerId];
    if (!key) throw new LinkError(409, "gateway_key_unavailable", `对端 "${peerId}" 尚未上报专用网关密钥`);
    const url = peerUrl(peerId);
    let providerId = pickProviderId([], peerId);
    try {
      const providers = readProviders();
      const existing = providers.find((p) => providerMatchesUrl(p, url));
      providerId = existing?.id || pickProviderId(providers, peerId);
    } catch {}
    const command = `magpie provider add remote-magpie ${key} url=${url} id=${providerId}`;
    return { ok: true, deviceId: peerId, providerId, url, command };
  }

  return { snapshot, bind, unbind, reference, baseUrl };
}
