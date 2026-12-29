const el = (id) => document.getElementById(id);
const token = document.querySelector('meta[name="link-token"]').content;
const theme = new URLSearchParams(location.search).get("theme");
document.documentElement.classList.toggle(
  "dark",
  theme ? theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches,
);
for (const id of ["initialRules", "rules"])
  el(id).append(el("controls").content.cloneNode(true));

const hints = {
  unconfirmed: "等待共享端确认中继身份。请保持共享端在线并更新插件，确认后会自动重连。",
  certificate: "无法确认中继身份，请核对服务器配置和系统时间。",
  relay: "检查中继地址与网络，恢复后将自动重连。",
  denied: "请核对中继接入凭据，解除后重新配置。",
  identity: "请检查邀请是否已使用、设备是否被撤销，以及两边的系统时间。",
  offline:
    "请确认另一台电脑开机且 Magpie 正在运行。连接恢复后，可重新发起未完成的请求。",
  expired: "请解除当前配置，在共享端重新生成邀请。",
  paused: "已停止转发，恢复连接后可继续使用。",
};
let state = {},
  busy = false,
  polling,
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
  if (res.status === 401) {
    el("reconnect").hidden = false;
    for (const dialog of document.querySelectorAll("dialog[open]"))
      dialog.close();
    throw Error("插件已重启，请重新加载页面");
  }
  const value = await res.json();
  if (!res.ok) throw Error(value.error?.message || "请求失败");
  return value;
}

el("reconnect").onclick = () => location.reload();
const policy = el("policy");
const invite = el("invitation");
const parse = (value) => [...new Set(value.split(/[,，\s]+/).filter(Boolean))];
let directory = new Map(),
  editing,
  catalogRequest;

function notice(message, ok = false) {
  clearTimeout(timeout);
  const box = el("message");
  box.textContent = message;
  box.hidden = !message;
  box.dataset.tone = ok ? "good" : "error";
  timeout = setTimeout(() => (box.hidden = true), ok ? 3500 : 8000);
}
function options(form) {
  const f = form.elements;
  const shareAll = f.models.value === "all";
  return {
    shareAll,
    models: shareAll ? [] : parse(f.models.value),
    daily: Number(f.daily.value || 0),
    quotas: f.quotas.checked,
    awake: f.awake.checked,
  };
}
function trackChange() {
  const current = options(policy);
  el("changes").hidden =
    current.daily === state.daily &&
    current.quotas === state.quotas &&
    current.awake === state.awake &&
    current.models.sort().join() === (state.models || []).toSorted().join();
}
function restore() {
  const f = policy.elements;
  f.models.value = state.models?.length ? state.models.join(", ") : "all";
  f.daily.value = state.daily || "";
  f.quotas.checked = state.quotas;
  f.awake.checked = state.awake;
  renderRules(policy);
  trackChange();
}

const isGroup = (id) => /^(group|auto)\//.test(id);
function modelRow(id, chosen) {
  const pick = chosen !== undefined;
  const row = document.createElement(pick ? "label" : "div");
  row.className = "model";
  const group = isGroup(id);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", group ? "#group" : "#box");
  svg.append(use);
  const label = document.createElement("div");
  label.className = "label";
  const name = directory.get(id);
  if (name && name !== id && (group || !id.endsWith("/" + name))) {
    const title = document.createElement("span");
    title.className = "name";
    title.textContent = name;
    label.append(title);
  }
  const code = document.createElement("code");
  code.textContent = id;
  label.append(code);
  row.append(svg, label);
  if (pick) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = id;
    box.checked = chosen;
    row.append(box);
  }
  return row;
}

function empty(message) {
  const note = document.createElement("p");
  note.className = "empty";
  note.textContent = message;
  return note;
}
function modelSections(ids, selected) {
  const groups = [],
    providers = [],
    previous = [];
  for (const id of ids) {
    const rows =
      selected && !directory.has(id)
        ? previous
        : isGroup(id)
          ? groups
          : providers;
    rows.push(modelRow(id, selected?.has(id)));
  }
  const sections = [];
  for (const [name, rows] of [
    ["路由组", groups],
    ["供应商模型", providers],
    ["已保存的规则或暂不可用的模型", previous],
  ]) {
    if (!rows.length) continue;
    const section = document.createElement("section");
    const heading = document.createElement("h3");
    heading.textContent = name;
    section.append(heading, ...rows);
    sections.push(section);
  }
  return sections;
}
function renderRules(form) {
  const { models: ids, shareAll } = options(form);
  form.querySelector(".count").textContent = ids.length || "";
  form
    .querySelector(".models")
    .replaceChildren(
      ...(ids.length
        ? modelSections(ids)
        : [
            empty(
              shareAll
                ? "全部模型，包括以后新增的模型"
                : "请选择要共享的路由组或供应商模型",
            ),
          ]),
    );
}
function filterRows(list, filter) {
  const q = filter.value.trim().toLowerCase();
  let count = 0;
  for (const item of list.querySelectorAll(".model")) {
    item.hidden = !item.textContent.toLowerCase().includes(q);
    if (!item.hidden) count++;
  }
  for (const section of list.querySelectorAll("section"))
    section.hidden = !section.querySelector(".model:not([hidden])");
  const note = list.querySelector(".empty");
  if (note) note.hidden = count > 0;
}
function renderRemote() {
  el("remoteCount").textContent = directory.size || "";
  el("remoteModels").replaceChildren(
    ...modelSections(directory.keys()),
    empty(directory.size ? "没有匹配的模型" : "暂无可用的共享模型"),
  );
  filterRows(el("remoteModels"), el("filter"));
}
async function loadCatalog() {
  const role = state.role;
  const revision = state.catalogRevision;
  if (
    catalogRequest &&
    catalogRequest.role === role &&
    catalogRequest.revision === revision
  )
    return catalogRequest.promise;
  const job = { role, revision };
  catalogRequest = job;
  job.promise = request({ action: "catalog", details: true })
    .then((entries) => {
      if (catalogRequest !== job || state.role !== role) return;
      directory = new Map(
        entries.map((m) =>
          typeof m === "string"
            ? [m, m]
            : [m.id, m.display_name || m.name || m.id],
        ),
      );
      if (role === "home") renderRemote();
      else renderRules(role === "office" ? policy : el("create"));
      return true;
    })
    .catch((e) => {
      if (catalogRequest !== job || role !== state.role) return;
      if (role === "home") el("remoteModels").replaceChildren(empty(e.message));
      else if (el("catalog").open) el("list").replaceChildren(empty(e.message));
      else notice(e.message);
    })
    .finally(() => {
      if (catalogRequest === job) catalogRequest = null;
    });
  return job.promise;
}

function render(s, force = false) {
  const previous = state;
  const local = s.role === "office",
    online = s.phase === "online",
    ready = online || s.phase === "waiting";
  const switched = previous.role !== s.role;
  const canInvite = local && !s.paired && s.expires > Date.now() / 1000;
  state = s;
  el("loading").hidden = true;
  el("setup").hidden = !!s.role;
  el("configured").hidden = !s.role;
  if (switched) {
    catalogRequest = null;
    directory.clear();
    el("filter").value = "";
    el("catalog").close();
    el("confirm").close();
    closeMove();
  }
  if (!canInvite) invite.close();
  if (!s.role) {
    if (switched) renderRules(el("create"));
    return;
  }
  el("local").textContent = local ? "本机（共享端）" : "本机（使用端）";
  el("localIcon").setAttribute("href", local ? "#desktop" : "#laptop");
  el("peerIcon").setAttribute("href", local ? "#laptop" : "#desktop");
  el("relay").textContent = new URL(s.relay).host;
  const phase = el("phase");
  phase.dataset.tone = ready
    ? "good"
    : s.paused || s.phase === "connecting"
      ? ""
      : "error";
  phase.textContent = ready
    ? "中继已连接"
    : {
        paused: "已暂停",
        connecting: "正在连接",
        relay: "中继不可达",
        certificate: "中继证书验证失败",
        unconfirmed: "等待身份确认",
        denied: "中继拒绝连接",
        expired: "邀请已过期",
        identity: "设备验证失败",
        offline: "对端离线",
        storage: "无法保存身份",
      }[s.phase] || "未连接";
  const connection = el("connection");
  connection.dataset.tone = online ? "good" : canInvite ? "pending" : "";
  connection.textContent = online
    ? "已加密连接"
    : canInvite
      ? "等待配对"
      : s.paired
        ? "未连接"
        : "尚未配对";
  const activity = [
    !local && s.latency + " ms 往返",
    s.active ? s.active + " 个请求进行中" : "当前无请求",
  ]
    .filter(Boolean)
    .join(" · ");
  el("detail").textContent =
    s.notice ||
    hints[s.phase] ||
    (canInvite
      ? "请在 " +
        new Date(s.expires * 1000).toLocaleString("zh-CN", { hour12: false }) +
        " 前在另一台设备上导入邀请。"
      : online
        ? !local && !s.bound
          ? "正在添加「Magpie Link」供应商…"
          : activity
        : local
          ? "等待远程设备连接。"
          : "正在连接远程设备…");
  el("pause").textContent = s.paused ? "恢复连接" : "暂停连接";
  el("refresh").hidden = local || !online || (!s.bound && !s.notice);
  el("move").hidden = !local || !online || !s.paired;
  if (el("move").hidden && !busy) closeMove();
  el("repair").hidden = !local ||
    !s.relay.startsWith("wss://") || !["certificate", "relay"].includes(s.phase);
  el("show").hidden = !canInvite;
  el("reset").textContent = local ? "撤销授权" : "解除配对";
  policy.hidden = !local;
  el("remote").hidden = local || !online;
  if (
    local &&
    (switched ||
      force ||
      (el("changes").hidden &&
        (s.daily !== previous.daily ||
          s.quotas !== previous.quotas ||
          s.awake !== previous.awake ||
          s.models?.join() !== previous.models?.join())))
  )
    restore();
  if (
    (local && switched) ||
    (!local &&
      online &&
      (switched ||
        previous.phase !== "online" ||
        s.catalogRevision !== previous.catalogRevision ||
        force))
  ) {
    if (!local) el("remoteModels").replaceChildren(empty("正在读取模型…"));
    loadCatalog();
  }
}

function poll(force = false) {
  if (busy || polling || !el("reconnect").hidden) return polling;
  polling = request()
    .then((data) => {
      if (!busy) render(data, force);
    })
    .catch(() => {
      if (!el("reconnect").hidden) return;
      el("phase").textContent = "通信组件离线";
      el("phase").dataset.tone = "error";
      el("connection").textContent = "";
      el("connection").dataset.tone = "";
      el("detail").textContent = "正在重新连接本机服务…";
      el("loading").textContent = "通信组件离线，正在重试…";
      if (invite.open) invite.close();
    })
    .finally(() => {
      polling = null;
    });
  return polling;
}
async function run(data, message) {
  if (busy) return;
  busy = true;
  const active = [
    ...document.querySelectorAll("main :is(button,input,textarea):enabled"),
  ];
  active.forEach((b) => (b.disabled = true));
  let result;
  try {
    await polling;
    result = await request(data);
    if (data.action === "create" || data.action === "join") {
      el("create").reset();
      setManual(false);
      clearCertificate();
      el("create").elements.models.value = "";
      el("join").reset();
    }
    if (data.action === "move") closeMove();
    if (message) notice(message, true);
  } catch (e) {
    notice(e.message);
  } finally {
    busy = false;
    active.forEach((b) => (b.disabled = false));
    if (el("manualRelay").hidden) setManual(false);
    await poll(!!result && ["policy", "refresh"].includes(data.action));
  }
  if (
    result?.invite &&
    state.role === "office" &&
    !state.paired &&
    !el("show").hidden
  ) {
    el("code").value = result.invite;
    invite.showModal();
  }
}

function setup(share) {
  el("use").setAttribute("aria-pressed", String(!share));
  el("share").setAttribute("aria-pressed", String(share));
  el("join").hidden = share;
  el("create").hidden = !share;
  if (share) loadCatalog();
}
el("use").onclick = () => setup(false);
el("share").onclick = () => setup(true);
function bindAction(id, action) {
  const button = el(id);
  const form = button.form;
  button.onclick = () => {
    if (!busy && form.reportValidity()) action(form);
  };
  form.onkeydown = (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    if (
      !(event.target instanceof HTMLInputElement) ||
      !["text", "search", "number", "url", "password"].includes(
        event.target.type,
      )
    )
      return;
    event.preventDefault();
    if (!event.repeat) button.click();
  };
}
bindAction("connect", () => {
  run(
    { action: "join", invite: el("invite").value.trim() },
    "已导入邀请，正在连接",
  );
});
function closeMove() {
  el("newCode").value = "";
  el("moveRow").hidden = true;
  el("move").textContent = "更换中继";
}
el("move").onclick = () => {
  if (!el("moveRow").hidden) return closeMove();
  el("moveRow").hidden = false;
  el("move").textContent = "取消更换";
  el("newCode").focus();
};
el("applyMove").onclick = async () => {
  const code = el("newCode").value.trim();
  if (!code) return notice("请填写新中继连接码");
  el("applyMove").textContent = "等待使用端确认…";
  try {
    await run({ action: "move", code }, "已切换中继，正在重连");
  } finally {
    el("applyMove").textContent = "验证并切换";
  }
};
function setManual(manual) {
  const f = el("create").elements;
  el("codeRow").hidden = manual;
  el("manualRelay").hidden = !manual;
  f.connectionCode.required = !manual;
  f.relay.required = f.token.required = manual;
  f.relay.disabled = f.token.disabled = !manual;
  el("manual").textContent = manual ? "使用中继连接码" : "手动填写地址和凭据";
}
el("manual").onclick = () => setManual(el("manualRelay").hidden);
let relayPEM = "";
const certHint = el("certName").textContent;
function clearCertificate() {
  relayPEM = "";
  el("certName").textContent = certHint;
  el("pickCert").textContent = "选择证书";
}
async function readCertificate(input) {
  const file = input.files[0];
  input.value = "";
  if (!file) return;
  try {
    if (file.size > 8192) throw Error();
    const pem = (await file.text()).trim();
    if (!/^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----$/.test(pem))
      throw Error();
    if (input.id === "repairFile") {
      await run({ action: "certificate", relayPEM: pem }, "已导入证书，正在重连");
    } else {
      relayPEM = pem;
      el("certName").textContent = file.name;
      el("pickCert").textContent = "移除证书";
    }
  } catch {
    notice("请选择只含一张公钥证书的 PEM 文件");
  }
}
el("pickCert").onclick = () =>
  relayPEM ? clearCertificate() : el("certFile").click();
el("repairCert").onclick = () => el("repairFile").click();
for (const id of ["certFile", "repairFile"])
  el(id).onchange = () => readCertificate(el(id));
bindAction("generate", (form) => {
  const f = form.elements;
  if (!f.models.value) return chooseModels(form);
  run(
    {
      action: "create",
      ...(el("manualRelay").hidden
        ? { code: f.connectionCode.value.trim() }
        : { relay: f.relay.value.trim(), token: f.token.value.trim(), relayPEM }),
      ...options(form),
    },
    "邀请已生成",
  );
});
policy.oninput = trackChange;
bindAction("savePolicy", async () => {
  if (el("changes").hidden) return;
  const save = el("savePolicy");
  save.textContent = "正在保存…";
  try {
    await run({ action: "policy", ...options(policy) }, "已保存共享设置");
  } finally {
    save.textContent = "保存共享设置";
  }
});
el("undo").onclick = restore;
el("pause").onclick = () =>
  run(
    { action: state.paused ? "resume" : "pause" },
    state.paused ? "正在恢复连接" : "已暂停连接",
  );
el("refresh").onclick = () => run({ action: "refresh" }, "已刷新模型");
el("show").onclick = () => run({ action: "invitation" });
el("hide").onclick = () => invite.close();
invite.onclose = () => {
  el("code").value = "";
  el("copyState").textContent = "";
};
el("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(el("code").value);
    el("copyState").textContent = "邀请已复制";
  } catch {
    el("code").select();
    el("copyState").textContent = "按 Ctrl+C 复制邀请";
  }
};
el("download").onclick = async () => {
  el("download").disabled = true;
  try {
    const result = await request({ action: "export" });
    el("copyState").textContent = "已保存到 " + result.path;
  } catch (e) {
    el("copyState").textContent = e.message;
  } finally {
    el("download").disabled = false;
  }
};
el("import").onclick = () => el("file").click();
el("file").onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  e.target.value = "";
  if (f.size > 24576) return notice("请选择正确的邀请文件");
  try {
    el("join").elements.invite.value = (await f.text()).trim();
  } catch {
    notice("无法读取邀请文件，请重新选择。");
  }
};
el("reset").onclick = () => {
  const local = state.role === "office";
  el("question").textContent = local
    ? "撤销远程设备的授权？"
    : "解除与远程设备的配对？";
  el("effect").textContent = local
    ? "当前连接会中断，专用密钥和邀请将失效。其他账号保持不变。"
    : "将移除此插件添加的供应商。重新配对前，请在共享端撤销旧授权。";
  el("confirmReset").textContent = local ? "撤销授权" : "解除配对";
  el("confirm").showModal();
};
el("cancelReset").onclick = () => el("confirm").close();
el("confirmReset").onclick = () => {
  el("confirm").close();
  run({ action: "reset" }, "已解除配对");
};

function chosenIds() {
  return Array.from(
    el("list").querySelectorAll(":checked"),
    (box) => box.value,
  );
}
function selectionState() {
  const all = el("all").checked;
  const count = chosenIds().length;
  el("apply").disabled = !all && !count;
  el("summary").textContent = all
    ? "全部模型"
    : count
      ? "已选择 " + count + " 项"
      : "请至少选择一项";
}
async function chooseModels(form) {
  editing = form;
  const { models, shareAll } = options(form);
  const selected = new Set(models);
  el("search").value = "";
  el("list").replaceChildren(empty("正在读取模型…"));
  el("apply").disabled = true;
  el("limited").disabled = true;
  el("all").disabled = true;
  el("summary").textContent = "";
  el("all").checked = shareAll;
  el("catalog").showModal();
  const loaded = await loadCatalog();
  if (!el("catalog").open || !loaded) return;
  el("all").disabled = false;
  el("limited").disabled = false;
  const ids = new Set([...directory.keys(), ...selected]);
  el("list").replaceChildren(
    ...modelSections(ids, shareAll ? ids : selected),
    empty(ids.size ? "没有匹配的模型" : "本机暂无可用模型"),
  );
  el("list").scrollTop = 0;
  filterRows(el("list"), el("search"));
  selectionState();
  if (el("all").checked) el("all").focus();
  else el("search").focus();
}
el("filter").oninput = () => filterRows(el("remoteModels"), el("filter"));
el("search").oninput = () => filterRows(el("list"), el("search"));
el("all").oninput = () => {
  for (const box of el("list").querySelectorAll("input"))
    box.checked = el("all").checked && directory.has(box.value);
  selectionState();
};
el("list").oninput = () => {
  el("all").checked = false;
  selectionState();
};
bindAction("apply", () => {
  editing.elements.models.value = el("all").checked
    ? "all"
    : chosenIds().join(", ");
  renderRules(editing);
  if (editing === policy) trackChange();
  el("catalog").close();
});
el("cancel").onclick = () => el("catalog").close();
for (const button of document.querySelectorAll(".pick"))
  button.onclick = () => chooseModels(button.form);
poll();
setInterval(() => {
  if (!document.hidden) poll();
}, 2500);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) poll();
});
