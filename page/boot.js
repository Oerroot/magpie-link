(async () => {
  const DEFAULT_PORT = 3457;
  const TIMEOUT_MS = 1500;
  const timeout = (ms) =>
    new Promise((resolve) => setTimeout(() => resolve(null), ms));

  const msg = document.getElementById("msg");
  const say = (text) => {
    if (msg) msg.textContent = text;
  };
  const isZh = String(navigator.language || "zh")
    .toLowerCase()
    .startsWith("zh");
  document.title = "Magpie Link";
  say(isZh ? "正在打开设备互联面板…" : "Opening the device panel…");

  let lang = isZh ? "zh" : "en";
  let theme = "";
  let port = DEFAULT_PORT;
  let service = "";

  try {
    const current = await Promise.race([
      Promise.resolve(window.magpie?.ready),
      timeout(TIMEOUT_MS),
    ]);
    if (current) {
      if (typeof current.lang === "string" && current.lang) lang = current.lang;
      if (typeof current.dark === "boolean")
        theme = current.dark ? "dark" : "light";
    }
  } catch {}

  try {
    const options = await Promise.race([
      Promise.resolve(window.magpie?.options?.get?.()),
      timeout(TIMEOUT_MS),
    ]);
    const n = Number(options?.pagePort);
    if (Number.isInteger(n) && n > 0 && n < 65536) port = n;
  } catch {}

  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && s) {
      const abs = new URL(s, location.href);
      if (abs.protocol === "http:" || abs.protocol === "https:")
        service = abs.href;
    }
  } catch {}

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
  } catch {}
})();
