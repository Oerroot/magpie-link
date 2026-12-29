const el = (id) => document.getElementById(id);
const token = document.querySelector('meta[name="link-token"]').content;
const theme = new URLSearchParams(location.search).get("theme");
document.documentElement.classList.toggle(
  "dark",
  theme ? theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches,
);
for (const id of ["initialRules", "rules"])
  el(id).append(el("controls").content.cloneNode(true));

const phases = {
  idle: "尚未配置",
  connecting: "正在连接",
  waiting: "等待家庭设备",
  offline: "对端离线",
  online: "已加密连接",
  paused: "已暂停",
  relay: "中继不可达",
  denied: "中继拒绝连接",
  identity: "设备验证失败",
  expired: "邀请已过期",
  storage: "无法保存身份",
};
const hints = {
  relay: "检查中继地址与网络，恢复后将自动重连。",
  denied: "请核对中继接入凭据，解除后重新配置。",
  identity: "请检查邀请是否已使用、设备是否被撤销，以及两边的系统时间。",
  offline:
    "请确认另一台电脑开机且 Magpie 正在运行。连接恢复后，可重新发起未完成的请求。",
  expired: "请解除当前配置，在公司电脑重新生成邀请。",
  paused: "已停止转发，恢复连接后可继续使用。",
};
let state = {},
  busy = false,
  loading = false,
  timeout;
async function request(data) {
  const res = await fetch(data ? "./api/device" : "./api/status", {
    headers: {
      "x-magpie-link-token": token,
      "Content-Type": "application/json",
    },
    method: data ? "POST" : "GET",
    body: data ? JSON.stringify(data) : undefined,
    cache: "no-store",
  });
  const value = await res.json();
  if (!res.ok) throw Error(value.error?.message || "请求失败");
  return value;
}
function notice(message, ok = false) {
  const box = el("message");
  box.textContent = message;
  box.hidden = !message;
  box.classList.toggle("success", ok);
  clearTimeout(timeout);
  if (ok)
    timeout = setTimeout(() => {
      box.hidden = true;
    }, 4500);
}
function hideInvite() {
  el("invitation").hidden = true;
  el("code").value = "";
}
function render(s) {
  const local = s.role === "office",
    online = s.phase === "online",
    connected = online || s.phase === "waiting";
  el("setup").hidden = Boolean(s.role);
  el("configured").hidden = !s.role;
  el("phase").textContent = phases[s.phase] || "读取中";
  el("phase").classList.toggle("on", online);
  el("intro").textContent = !s.role
    ? "将公司电脑的模型接入家里的 Magpie"
    : local
      ? "本机提供模型 · 授权一台家庭设备"
      : "本机使用模型 · 由公司电脑统一管理账号";
  el("office").textContent = local ? "本机提供模型" : "提供模型";
  el("home").textContent = s.role === "home" ? "本机使用模型" : "使用模型";
  el("relay").textContent = s.relay ? new URL(s.relay).host : "转发密文";
  for (const id of ["office", "relay", "home"]) {
    el(id).parentElement.classList.toggle(
      "on",
      online || id === s.role || (id === "relay" && connected),
    );
  }
  el("first").classList.toggle("on", connected);
  el("second").classList.toggle("on", online);
  el("activity").textContent = online
    ? (local ? "" : s.latency + " ms 往返 · ") + s.active + " 个进行中"
    : "";
  el("session").textContent = local
    ? s.paired
      ? "家里电脑"
      : "等待配对"
    : s.bound
      ? "公司电脑"
      : "接入公司电脑";
  const expires = s.expires
    ? new Date(s.expires * 1000).toLocaleString("zh-CN")
    : "";
  el("detail").textContent =
    s.notice ||
    hints[s.phase] ||
    (local
      ? s.paired
        ? "仅授权模型请求。可在 Magpie 网关页查看专用密钥的用量。"
        : "邀请有效期至 " + expires + "，请在家里电脑导入。"
      : s.bound
        ? "请在 Magpie 的 Agent 页面选择「公司电脑」下的模型，额度见「用量」。"
        : online
          ? "正在创建远程供应商…"
          : "等待公司电脑确认邀请…");
  el("pause").textContent = s.paused ? "恢复连接" : "暂停连接";
  el("refresh").hidden = local || !online;
  el("available").hidden = local || !online;
  el("show").hidden = !local || s.paired || s.phase === "expired";
  if (el("show").hidden) hideInvite();
  el("permissions").hidden = !local;
  el("reset").textContent = local ? "撤销授权" : "解除配对";
  if (local && state.role !== s.role) {
    const fields = el("policy").elements;
    fields.models.value = (s.models || []).join(", ");
    fields.daily.value = s.daily || "";
    fields.quotas.checked = s.quotas;
    fields.awake.checked = s.awake;
  }
  state = s;
}
async function poll() {
  if (loading || busy) return;
  loading = true;
  try {
    const data = await request();
    if (!busy) render(data);
  } catch (e) {
    el("phase").textContent = "通信组件离线";
    notice(e.message);
  } finally {
    loading = false;
  }
}
async function run(data, message) {
  if (busy) return;
  busy = true;
  notice("正在处理…", true);
  document.querySelectorAll("button").forEach((b) => (b.disabled = true));
  try {
    const result = await request(data);
    if (result.invite) {
      el("code").value = result.invite;
      el("invitation").hidden = false;
    }
    if (data.action === "join" || data.action === "create") {
      el("create").reset();
      el("join").reset();
    }
    if (data.action === "reset") hideInvite();
    notice(message, true);
  } catch (e) {
    notice(e.message);
  } finally {
    busy = false;
    document.querySelectorAll("button").forEach((b) => (b.disabled = false));
    await poll();
  }
}
for (const action of ["create", "join", "policy"]) {
  el(action).onsubmit = (event) => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.target));
    const models = (values.models || "").split(/[,，\s]+/).filter(Boolean);
    run(
      {
        ...values,
        action,
        models,
        daily: Number(values.daily || 0),
        quotas: !!values.quotas,
        awake: !!values.awake,
      },
      {
        create: "邀请已生成",
        join: "邀请已导入，正在连接",
        policy: "已保存设置，正在重新连接",
      }[action],
    );
  };
}
el("pause").onclick = () =>
  run(
    { action: state.paused ? "resume" : "pause" },
    state.paused ? "正在恢复" : "已暂停",
  );
el("refresh").onclick = () => run({ action: "refresh" }, "已请求刷新模型");
el("show").onclick = () => run({ action: "invitation" }, "");
el("hide").onclick = hideInvite;
el("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(el("code").value);
    notice("邀请已复制", true);
  } catch {
    el("code").select();
    notice("已选中邀请，可按 Ctrl+C 复制");
  }
};
el("download").onclick = () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([el("code").value], { type: "text/plain" }),
  );
  a.download = "Magpie-Link.txt";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
el("import").onclick = () => el("file").click();
el("file").onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  if (f.size > 8192) return notice("请选择正确的邀请文件");
  el("join").elements.invite.value = (await f.text()).trim();
  e.target.value = "";
};
el("reset").onclick = () => {
  const local = state.role === "office";
  el("question").textContent = local
    ? "撤销家庭设备的授权？"
    : "解除与公司电脑的配对？";
  el("effect").textContent = local
    ? "当前连接会中断，专用密钥和邀请将失效。其他账号保持不变。"
    : "将移除此插件添加的供应商。重新配对前，请在公司电脑撤销旧授权。";
  el("confirm").returnValue = "";
  el("confirm").showModal();
};
el("confirm").onclose = () => {
  if (el("confirm").returnValue === "ok")
    run({ action: "reset" }, "已解除配对");
};
poll();
setInterval(poll, 2500);
let modelField;
async function catalog(target) {
  try {
    modelField = target;
    const ids = await request({ action: "catalog" });
    if (!ids.length) return notice("当前网关尚未提供模型");
    const selected = new Set(
      (target?.value || "").split(/[,，\s]+/).filter(Boolean),
    );
    el("search").value = "";
    el("list").replaceChildren();
    el("apply").hidden = !target;
    for (const id of new Set([...selected, ...ids])) {
      const row = document.createElement("label");
      row.className = "check";
      if (target) {
        const box = document.createElement("input");
        box.type = "checkbox";
        box.value = id;
        box.checked = selected.has(id);
        row.append(box);
      }
      row.append(document.createTextNode(id));
      el("list").append(row);
    }
    el("catalog").showModal();
  } catch (e) {
    notice(e.message);
  }
}
el("search").oninput = () => {
  const q = el("search").value.toLowerCase();
  for (const row of el("list").children)
    row.hidden = !row.textContent.toLowerCase().includes(q);
};
el("selection").onsubmit = (e) => {
  e.preventDefault();
  const ids = [...el("list").querySelectorAll(":checked")].map(
    (input) => input.value,
  );
  if (!ids.length || !modelField) return;
  modelField.value = ids.join(", ");
  el("catalog").close();
};
el("cancel").onclick = () => el("catalog").close();
el("available").onclick = () => catalog(null);
for (const button of document.querySelectorAll(".pick"))
  button.onclick = () => catalog(button.form.elements.models);
