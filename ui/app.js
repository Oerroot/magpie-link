// Magpie Link 设备互连面板（由插件本机页面服务提供，运行在 Magpie 的沙盒 frame 中）。
(() => {
  "use strict";

  const TOKEN = document.querySelector('meta[name="magpie-link-token"]')?.getAttribute("content") || "";
  const POLL_MS = 2000;

  const params = new URLSearchParams(location.search);
  const rawLang = String(params.get("lang") || navigator.language || "zh").toLowerCase();
  const LANG = rawLang.startsWith("zh") ? "zh" : "en";
  const themeParam = params.get("theme");
  if (themeParam === "dark" || themeParam === "light") document.documentElement.dataset.theme = themeParam;

  const DICT = {
    zh: {
      subtitle: "跨设备 Magpie 网关互连",
      live: "实时刷新",
      refresh: "刷新",
      statusTitle: "连接状态",
      devicesTitle: "同组设备",
      hint: "在另一台电脑的 Magpie Link 里填写相同的中继地址和分组名，它就会出现在这里。点击「一键绑定 Provider」即可把它添加为 Remote magpie 供应商。",
      footNote: "一键绑定会在本机 Magpie 的 Providers 中创建 Remote magpie 供应商。专用网关密钥由插件自动在 Magpie 中注册，并只与本分组内的在线设备共享，请勿把分组名告诉不信任的人。",
      lblSelfId: "本机设备 ID",
      lblRelay: "中继地址",
      lblListen: "本机映射地址",
      lblKey: "专用网关密钥",
      copy: "复制",
      checking: "检测中…",
      connected: "已连接中继",
      disconnected: "未连接中继",
      keyReady: "已就绪，已在 Magpie 网关上注册，可被同组设备一键绑定",
      keyPending: "准备中… 正在 Magpie 中注册专用网关密钥",
      keyFailed: "未就绪",
      retry: "重试",
      retrying: "重试中…",
      keyRetryOk: "专用网关密钥已就绪",
      online: "在线",
      offline: "离线",
      bound: "已绑定",
      boundAs: "已绑定为 provider",
      waitingKey: "对端尚未上报专用网关密钥：请确认对端已更新到最新版 Magpie Link，且中继已更新并重启。",
      bindBtn: "一键绑定 Provider",
      binding: "绑定中…",
      copyRef: "复制配置参考",
      copying: "生成中…",
      unbindBtn: "解除绑定",
      confirmUnbind: "再点一次确认解除",
      onlineCount: (n) => `${n} 台在线`,
      emptyTitle: "还没有其他在线设备",
      emptyDesc: "在另一台电脑安装 Magpie Link，并填写与本机相同的 relayUrl 和 group，配对成功后会自动显示在这里。",
      bannerDisconnected: (relay, group) => `尚未连接中继（${relay || "未配置"}，分组 ${group || "—"}）。请检查网络和插件配置，插件会自动重连。`,
      bannerConn: "无法连接 Magpie Link 页面服务，插件宿主可能正在重启，稍后会自动重试。",
      bannerProviders: "读取本机 Magpie providers.json 失败：",
      bannerPage: "连接状态刷新失败：",
      copiedId: "已复制本机设备 ID",
      copiedRef: "已复制手工配置命令（含专用网关密钥，请勿外传）",
      copyManual: "自动复制失败，请在设备卡片下方手动复制命令",
      copyFailed: "复制失败，请手动选择文本复制",
      bindOk: "绑定成功",
      unbindOk: "已解除绑定",
      manualRef: "手工配置参考（含专用网关密钥）",
    },
    en: {
      subtitle: "Cross-device Magpie gateway link",
      live: "Live",
      refresh: "Refresh",
      statusTitle: "Connection",
      devicesTitle: "Devices in this group",
      hint: "Any computer using the same relay URL and group name shows up here. Click “Bind provider” to add it as a Remote magpie provider in one step.",
      footNote: "Binding creates a Remote magpie provider in this computer's Magpie. A dedicated gateway key is registered automatically and shared only with online devices in this group — keep your group name private.",
      lblSelfId: "This device ID",
      lblRelay: "Relay URL",
      lblListen: "Local tunnel address",
      lblKey: "Dedicated gateway key",
      copy: "Copy",
      checking: "Checking…",
      connected: "Relay connected",
      disconnected: "Relay disconnected",
      keyReady: "Ready — registered in Magpie, peers can bind this device",
      keyPending: "Preparing… registering a dedicated gateway key in Magpie",
      keyFailed: "Not ready",
      retry: "Retry",
      retrying: "Retrying…",
      keyRetryOk: "Dedicated gateway key is ready",
      online: "Online",
      offline: "Offline",
      bound: "Bound",
      boundAs: "Bound as provider",
      waitingKey: "This peer has not shared its gateway key yet. Make sure it runs the latest Magpie Link and the relay was updated and restarted.",
      bindBtn: "Bind provider",
      binding: "Binding…",
      copyRef: "Copy config reference",
      copying: "Preparing…",
      unbindBtn: "Unbind",
      confirmUnbind: "Click again to confirm",
      onlineCount: (n) => `${n} online`,
      emptyTitle: "No other device online yet",
      emptyDesc: "Install Magpie Link on another computer with the same relayUrl and group; it will appear here once paired.",
      bannerDisconnected: (relay, group) => `Not connected to the relay (${relay || "not configured"}, group ${group || "—"}). Check the network and plugin options; reconnecting automatically.`,
      bannerConn: "Cannot reach the Magpie Link page service. The plugin host may be restarting; retrying automatically.",
      bannerProviders: "Could not read this computer's Magpie providers.json: ",
      bannerPage: "Status refresh failed: ",
      copiedId: "Device ID copied",
      copiedRef: "Copied the manual command (contains the dedicated gateway key — keep it private)",
      copyManual: "Auto-copy failed; copy the command below the device card manually",
      copyFailed: "Copy failed; select and copy the text manually",
      bindOk: "Provider bound",
      unbindOk: "Unbound",
      manualRef: "Manual configuration reference (includes gateway key)",
    },
  };

  const t = (key, ...args) => {
    const v = DICT[LANG][key] ?? DICT.zh[key] ?? key;
    return typeof v === "function" ? v(...args) : v;
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  const ICON_DEVICE =
    '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M2 19h20"/></svg>';
  const ICON_CHECK =
    '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3L13 4.5"/></svg>';

  const state = {
    status: null,
    statusSig: "",
    connectionError: "",
    pending: new Set(),
    errors: {},
    references: {},
    confirmingUnbind: null,
    confirmTimer: null,
  };

  // ---------- API ----------

  async function api(path, { method = "GET", body } = {}) {
    const headers = { "x-magpie-link-token": TOKEN };
    const init = { method, headers, cache: "no-store" };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(`./${path}`, init);
    } catch {
      throw new Error(t("bannerConn"));
    }
    let data = null;
    try {
      data = await res.json();
    } catch {}
    if (!res.ok || (data && data.ok === false)) {
      const err = new Error(data?.error?.message || `HTTP ${res.status}`);
      err.code = data?.error?.code || `http_${res.status}`;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // ---------- toast ----------

  let toastTimer = null;
  let toastHideTimer = null;
  function showToast(message, kind = "info") {
    const el = $("toast");
    if (!el) return;
    clearTimeout(toastTimer);
    clearTimeout(toastHideTimer);
    el.textContent = message;
    el.className = `toast show${kind === "success" ? " is-success" : kind === "error" ? " is-error" : ""}`;
    el.hidden = false;
    toastTimer = setTimeout(() => {
      el.classList.remove("show");
      toastHideTimer = setTimeout(() => {
        if (!el.classList.contains("show")) el.hidden = true;
      }, 220);
    }, 3600);
  }

  // ---------- clipboard ----------

  async function copyText(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch {}
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  // ---------- actions ----------

  async function refresh({ force = false } = {}) {
    const hadError = !!state.connectionError;
    try {
      const data = await api("api/status");
      state.connectionError = "";
      const sig = JSON.stringify(data);
      if (sig !== state.statusSig || hadError || force) {
        state.statusSig = sig;
        state.status = data;
        render();
      }
      setPollStale(false);
    } catch (e) {
      const msg = e?.message || String(e);
      setPollStale(true);
      if (msg !== state.connectionError || hadError === false) {
        state.connectionError = msg;
        render();
      }
    }
  }

  function setPollStale(stale) {
    const el = $("poll-state");
    if (el) el.classList.toggle("is-stale", !!stale);
  }

  async function onBind(id) {
    const key = `bind:${id}`;
    if (state.pending.has(key)) return;
    delete state.errors[id];
    state.pending.add(key);
    render();
    try {
      const r = await api("api/bind", { method: "POST", body: { deviceId: id } });
      showToast(r?.message || t("bindOk"), "success");
      state.pending.delete(key);
      await refresh({ force: true });
    } catch (e) {
      state.pending.delete(key);
      state.errors[id] = e?.message || String(e);
      showToast(state.errors[id], "error");
      render();
    }
  }

  async function onCopyRef(id) {
    const key = `ref:${id}`;
    if (state.pending.has(key)) return;
    delete state.errors[id];
    state.pending.add(key);
    render();
    try {
      const r = await api("api/reference", { method: "POST", body: { deviceId: id } });
      state.pending.delete(key);
      state.references[id] = r.command;
      const ok = await copyText(r.command);
      showToast(ok ? t("copiedRef") : t("copyManual"), ok ? "success" : "error");
      render();
    } catch (e) {
      state.pending.delete(key);
      state.errors[id] = e?.message || String(e);
      showToast(state.errors[id], "error");
      render();
    }
  }

  async function onUnbind(id) {
    // 两步确认，避免沙盒 frame 里 confirm() 被拦
    if (state.confirmingUnbind !== id) {
      state.confirmingUnbind = id;
      clearTimeout(state.confirmTimer);
      state.confirmTimer = setTimeout(() => {
        if (state.confirmingUnbind === id) {
          state.confirmingUnbind = null;
          render();
        }
      }, 4000);
      render();
      return;
    }
    clearTimeout(state.confirmTimer);
    state.confirmingUnbind = null;
    const key = `unbind:${id}`;
    if (state.pending.has(key)) return;
    delete state.errors[id];
    state.pending.add(key);
    render();
    try {
      const r = await api("api/unbind", { method: "POST", body: { deviceId: id } });
      showToast(r?.message || t("unbindOk"), "success");
      state.pending.delete(key);
      await refresh({ force: true });
    } catch (e) {
      state.pending.delete(key);
      state.errors[id] = e?.message || String(e);
      showToast(state.errors[id], "error");
      render();
    }
  }

  async function onRetryKey() {
    if (state.pending.has("retry-key")) return;
    state.pending.add("retry-key");
    render();
    try {
      const data = await api("api/retry-key", { method: "POST", body: {} });
      state.statusSig = JSON.stringify(data);
      state.status = data;
      const err = data?.self?.gatewayKey?.error;
      showToast(err || t("keyRetryOk"), err ? "error" : "success");
    } catch (e) {
      showToast(e?.message || String(e), "error");
    } finally {
      state.pending.delete("retry-key");
      render();
    }
  }

  async function onCopySelfId() {
    const id = state.status?.self?.deviceId;
    if (!id) return;
    const ok = await copyText(id);
    showToast(ok ? t("copiedId") : t("copyFailed"), ok ? "success" : "error");
  }

  // ---------- rendering ----------

  function applyStaticTexts() {
    document.documentElement.lang = LANG === "zh" ? "zh-CN" : "en";
    const map = {
      subtitle: "subtitle",
      "poll-label": "live",
      refresh: "refresh",
      "status-title": "statusTitle",
      "devices-title": "devicesTitle",
      "devices-hint": "hint",
      "foot-note": "footNote",
      "lbl-self-id": "lblSelfId",
      "lbl-relay": "lblRelay",
      "lbl-listen": "lblListen",
      "lbl-key": "lblKey",
      "empty-title": "emptyTitle",
      "empty-desc": "emptyDesc",
    };
    for (const [id, key] of Object.entries(map)) {
      const el = $(id);
      if (el) el.textContent = t(key);
    }
    for (const btn of document.querySelectorAll(".mini-copy")) btn.textContent = t("copy");
    document.title = "Magpie Link";
  }

  function renderBanner(self) {
    const el = $("banner");
    if (!el) return;
    let text = "";
    let kind = "";
    if (state.connectionError) {
      text = state.connectionError.startsWith("HTTP") ? `${t("bannerPage")}${state.connectionError}` : state.connectionError;
      kind = "error";
    } else if (self && !self.connected) {
      text = t("bannerDisconnected", self.relayUrl, self.group);
      kind = "warn";
    } else if (state.status?.providerError) {
      text = `${t("bannerProviders")}${state.status.providerError}`;
      kind = "error";
    }
    if (!text) {
      el.hidden = true;
      el.textContent = "";
      el.className = "banner";
      return;
    }
    el.hidden = false;
    el.className = `banner ${kind}`;
    el.textContent = text;
  }

  function renderSelf(self) {
    const relayPill = $("relay-pill");
    const relayText = $("relay-text");
    const groupChip = $("group-chip");
    const selfId = $("self-id");
    const relayUrl = $("relay-url");
    const listenUrl = $("listen-url");
    if (relayPill && relayText) {
      relayPill.className = `pill ${self.connected ? "is-ok" : "is-bad"}`;
      relayText.textContent = self.connected ? t("connected") : t("disconnected");
    }
    if (groupChip) groupChip.textContent = self.group || "—";
    if (selfId) selfId.textContent = self.deviceId || "—";
    if (relayUrl) relayUrl.textContent = self.relayUrl || "—";
    if (listenUrl) listenUrl.textContent = self.listenUrl || "—";

    const keyEl = $("key-state");
    const errBox = $("key-error");
    const errText = $("key-error-text");
    const retryBtn = $("retry-key");
    const gk = self.gatewayKey || {};
    if (keyEl) {
      if (gk.ready) {
        keyEl.innerHTML = `<div class="key-line is-ok">${ICON_CHECK}<span>${esc(t("keyReady"))} <code>${esc(gk.name || "magpie-link")}</code></span></div>`;
      } else if (gk.error) {
        keyEl.innerHTML = `<div class="key-line is-bad"><span class="dot bad"></span><span>${esc(t("keyFailed"))}</span></div>`;
      } else {
        keyEl.innerHTML = `<div class="key-line is-pending"><span class="spinner"></span><span>${esc(t("keyPending"))}</span></div>`;
      }
    }
    if (errBox && errText) {
      if (!gk.ready && gk.error) {
        errBox.hidden = false;
        errText.textContent = gk.error;
      } else {
        errBox.hidden = true;
        errText.textContent = "";
      }
    }
    if (retryBtn) {
      const busy = state.pending.has("retry-key");
      retryBtn.disabled = busy;
      retryBtn.innerHTML = busy ? `<span class="spinner"></span>${esc(t("retrying"))}` : esc(t("retry"));
    }
  }

  function renderDevice(p) {
    const id = String(p.deviceId || "");
    const online = !!p.online;
    const bound = !!p.bound;
    const keyOk = online && !!p.keyAvailable;
    const busyBind = state.pending.has(`bind:${id}`);
    const busyRef = state.pending.has(`ref:${id}`);
    const busyUnbind = state.pending.has(`unbind:${id}`);
    const confirming = state.confirmingUnbind === id;
    const err = state.errors[id] || "";
    const ref = state.references[id] || "";

    const sub = bound
      ? `${esc(t("boundAs"))} <code>${esc(p.providerId)}</code> · <span class="device-url">${esc(p.providerUrl)}</span>`
      : `<span class="device-url"><code>${esc(p.providerUrl)}</code></span>`;

    const notes = [];
    if (online && !bound && !p.keyAvailable) notes.push(`<div class="note warn">${esc(t("waitingKey"))}</div>`);
    if (err) notes.push(`<div class="note error">${esc(err)}</div>`);
    if (ref) {
      notes.push(
        `<details class="ref-box" open><summary>${esc(t("manualRef"))}</summary><pre>${esc(ref)}</pre></details>`,
      );
    }

    const actions = [];
    if (bound) {
      actions.push(`<span class="bound-pill">${ICON_CHECK}${esc(t("bound"))}</span>`);
    } else if (online) {
      const disabled = busyBind || !keyOk;
      const title = !keyOk ? ` title="${esc(t("waitingKey"))}"` : "";
      actions.push(
        `<button class="btn primary" type="button" data-action="bind" data-id="${esc(id)}"${disabled ? " disabled" : ""}${title}>${
          busyBind ? `<span class="spinner"></span>${esc(t("binding"))}` : esc(t("bindBtn"))
        }</button>`,
      );
    }
    if (online) {
      actions.push(
        `<button class="btn ghost small" type="button" data-action="copy-ref" data-id="${esc(id)}"${busyRef || !keyOk ? " disabled" : ""}>${
          busyRef ? `<span class="spinner"></span>${esc(t("copying"))}` : esc(t("copyRef"))
        }</button>`,
      );
    }
    if (bound && p.managed) {
      actions.push(
        `<button class="btn subtle-danger small" type="button" data-action="unbind" data-id="${esc(id)}"${
          busyUnbind ? " disabled" : ""
        }>${busyUnbind ? `<span class="spinner"></span>` : ""}${esc(confirming ? t("confirmUnbind") : t("unbindBtn"))}</button>`,
      );
    }

    return `<article class="device card${online ? "" : " offline"}${bound ? " bound" : ""}" data-device="${esc(id)}">
  <div class="device-main">
    <div class="device-avatar" aria-hidden="true">${ICON_DEVICE}</div>
    <div class="device-info">
      <div class="device-name-row">
        <span class="dot ${online ? "ok" : "off"}"></span>
        <span class="device-name">${esc(id)}</span>
        <span class="tag ${online ? "ok" : ""}">${esc(online ? t("online") : t("offline"))}</span>
        ${bound ? `<span class="tag bound">${esc(t("bound"))}</span>` : ""}
      </div>
      <div class="device-sub">${sub}</div>
      ${notes.join("")}
    </div>
  </div>
  <div class="device-actions">${actions.join("")}</div>
</article>`;
  }

  function render() {
    applyStaticTexts();
    const status = state.status;
    const self = status?.self || {
      connected: false,
      deviceId: "",
      group: "",
      relayUrl: "",
      listenUrl: "",
      gatewayKey: { ready: false, error: null, name: "magpie-link" },
    };
    renderBanner(status ? self : null);
    renderSelf(self);

    const peers = Array.isArray(status?.peers) ? status.peers : [];
    const online = peers.filter((p) => p.online).length;
    const countEl = $("online-count");
    if (countEl) {
      countEl.textContent = t("onlineCount", online);
      countEl.classList.toggle("has-online", online > 0);
    }
    const listEl = $("devices");
    const emptyEl = $("empty");
    if (listEl) listEl.innerHTML = peers.map(renderDevice).join("");
    if (emptyEl) emptyEl.hidden = peers.length > 0;
  }

  // ---------- wiring ----------

  function init() {
    render();
    document.addEventListener("click", (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      const copyBtn = target.closest('[data-copy="self"]');
      if (copyBtn) {
        onCopySelfId();
        return;
      }
      const btn = target.closest("button[data-action]");
      if (!btn || btn.disabled) return;
      const action = btn.getAttribute("data-action");
      const id = btn.getAttribute("data-id") || "";
      if (action === "bind") onBind(id);
      else if (action === "copy-ref") onCopyRef(id);
      else if (action === "unbind") onUnbind(id);
    });
    $("refresh")?.addEventListener("click", () => refresh({ force: true }));
    $("retry-key")?.addEventListener("click", onRetryKey);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refresh();
    });
    refresh({ force: true });
    setInterval(() => {
      if (!document.hidden) refresh();
    }, POLL_MS);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
