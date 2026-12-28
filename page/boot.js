// 把 Magpie 框架导航到 Magpie Link 的页面服务。
//
// - 页面服务端口来自插件选项 pagePort（Magpie 在端口冲突时会把被移动的端口注入 options），
//   默认 3427；
// - magpie web 下 bridge 会给出 magpie.service（由 magpie 服务器反代到本机服务），
//   用它页面就留在 magpie 的 origin 内；桌面窗口没有 service，直接访问 127.0.0.1。
// 落地页自身的 CSP 是 connect-src 'none'，这里不做探测，只靠 bridge 握手结果跳转。
(async () => {
  const DEFAULT_PORT = 3427;
  const TIMEOUT_MS = 1500;
  const timeout = (ms) => new Promise((resolve) => setTimeout(() => resolve(null), ms));

  const msg = document.getElementById("msg");
  const say = (text) => {
    if (msg) msg.textContent = text;
  };
  const isZh = String(navigator.language || "zh").toLowerCase().startsWith("zh");
  document.title = "Magpie Link";
  say(isZh ? "正在打开设备互连面板…" : "Opening the device panel…");

  let lang = isZh ? "zh" : "en";
  let theme = "";
  let port = DEFAULT_PORT;
  let service = "";

  try {
    const current = await Promise.race([Promise.resolve(window.magpie?.ready), timeout(TIMEOUT_MS)]);
    if (current) {
      if (typeof current.lang === "string" && current.lang) lang = current.lang;
      if (typeof current.dark === "boolean") theme = current.dark ? "dark" : "light";
    }
  } catch {
    // bridge 不可用或握手失败：仍按默认端口跳转
  }

  try {
    const options = await Promise.race([Promise.resolve(window.magpie?.options?.get?.()), timeout(TIMEOUT_MS)]);
    const n = Number(options?.pagePort);
    if (Number.isInteger(n) && n > 0 && n < 65536) port = n;
  } catch {
    // 用 manifest 声明的默认端口
  }

  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && s) {
      const abs = new URL(s, location.href);
      if (abs.protocol === "http:" || abs.protocol === "https:") service = abs.href;
    }
  } catch {
    // 桌面窗口没有 service
  }

  let target;
  try {
    const u = new URL(service || `http://127.0.0.1:${port}/`, location.href);
    u.searchParams.set("lang", lang);
    if (theme) u.searchParams.set("theme", theme);
    target = u.href;
  } catch {
    target = `http://127.0.0.1:${port}/`;
  }

  const go = document.getElementById("go");
  if (go) go.setAttribute("content", `0;url=${target}`);
  say(isZh ? "面板已就绪，正在打开…" : "Panel is ready, opening…");
  try {
    location.replace(target);
  } catch {
    // meta refresh 兜底
  }
})();
