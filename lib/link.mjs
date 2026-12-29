import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { magpieConfigDir } from "./paths.mjs";

export class LinkError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function runtime(bundle, data) {
  if (process.platform !== "win32") return join(bundle, "bin", "link-client");
  const bytes = readFileSync(join(bundle, "bin", "link-client.exe"));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const dir = join(data, "runtime");
  const name = "link-client-" + digest + ".exe";
  const target = join(dir, name);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(target) || !readFileSync(target).equals(bytes)) {
    const temp = join(dir, randomUUID() + ".tmp");
    writeFileSync(temp, bytes, { flag: "wx" });
    try {
      renameSync(temp, target);
    } catch (error) {
      unlinkSync(temp);
      if (!existsSync(target) || !readFileSync(target).equals(bytes)) throw error;
    }
  }
  for (const file of readdirSync(dir)) {
    if (file === name || !/^link-client-[a-f0-9]{64}\.exe$/.test(file)) continue;
    try {
      unlinkSync(join(dir, file));
    } catch (error) {
      if (!["EBUSY", "EPERM", "EACCES", "ENOENT"].includes(error.code)) throw error;
    }
  }
  return target;
}

export function startLink(options, env) {
  const bundle = fileURLToPath(new URL("../", import.meta.url));
  const data = join(magpieConfigDir(env), "plugin-data", "oerroot-magpie-link");
  const bin = runtime(bundle, data);
  const port = Number(options.listenPort ?? 3456);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("转发端口无效");
  const vars = {
    ...env,
    LINK_GATEWAY: (env.MAGPIE_ADDR || "127.0.0.1:3425").replace(
      /^(localhost|0\.0\.0\.0|\[::\]):/,
      "127.0.0.1:",
    ),
    LINK_LISTEN: "127.0.0.1:" + port,
    LINK_BUNDLE: bundle,
    LINK_STATE: join(data, "device.bin"),
  };
  let processRef,
    stopped = false,
    reason = "",
    timer;
  const pending = [];
  let deadline;
  function dispatch() {
    const child = processRef;
    const next = pending[0];
    if (!next || !child || stopped) return;
    deadline = setTimeout(() => child.kill(), next.timeout);
    child.stdin.write(next.line);
  }
  function rejectAll(message) {
    clearTimeout(deadline);
    for (const item of pending.splice(0))
      item.reject(new LinkError(503, "helper", message));
  }
  function launch() {
    const child = spawn(bin, [], {
      env: vars,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    reason = "";
    processRef = child;
    const failure = () => {
      if (child !== processRef) return;
      processRef = null;
      rejectAll(reason || "通信组件已退出");
      if (!stopped) timer = setTimeout(launch, 4000);
    };
    child.stdout.setEncoding("utf8");
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (child !== processRef) return;
      clearTimeout(deadline);
      const item = pending.shift();
      if (!item) return;
      let data;
      try {
        data = JSON.parse(line);
      } catch {
        item.reject(new LinkError(502, "protocol", "通信组件返回异常"));
        child.kill();
        return;
      }
      if (data.error) item.reject(new LinkError(400, "operation", data.error));
      else item.resolve(data.result ?? {});
      dispatch();
    });
    child.stderr.on("data", (chunk) => {
      reason = chunk.toString().trim().split("\n")[0].slice(0, 100);
    });
    child.on("error", () => {
      reason = "请检查通信组件是否已安装";
      failure();
    });
    child.on("close", failure);
    child.stdin.on("error", () => child.kill());
  }
  launch();
  return {
    call(data) {
      return new Promise((resolve, reject) => {
        if (stopped || !processRef || pending.length >= 12)
          return reject(
            new LinkError(503, "busy", reason || "通信组件暂不可用"),
          );
        const timeout = ["status", "catalog", "invitation", "export"].includes(
          data.action,
        )
          ? 20000
          : 310000;
        pending.push({
          line: JSON.stringify(data) + "\n",
          resolve,
          reject,
          timeout,
        });
        if (pending.length === 1) dispatch();
      });
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      rejectAll("插件服务已停止");
      processRef?.stdin.end();
    },
  };
}
