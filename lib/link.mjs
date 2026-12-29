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

export function startLink(options, env) {
  const bin = fileURLToPath(
    new URL(
      "../bin/" +
        (process.platform === "win32" ? "link-client.exe" : "link-client"),
      import.meta.url,
    ),
  );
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
    LINK_STATE: join(
      magpieConfigDir(env),
      "plugin-data",
      "oerroot-magpie-link",
      "device.bin",
    ),
  };
  let processRef,
    stopped = false,
    reason = "",
    timer;
  const pending = [];
  function launch() {
    const child = spawn(bin, [], {
      env: vars,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    processRef = child;
    const failure = () => {
      if (child !== processRef) return;
      processRef = null;
      for (const item of pending.splice(0))
        item.reject(new LinkError(503, "helper", reason || "通信组件已退出"));
      if (!stopped) timer = setTimeout(launch, 4000);
    };
    child.stdout.setEncoding("utf8");
    createInterface({ input: child.stdout }).on("line", (line) => {
      const item = pending.shift();
      if (!item) return;
      let data;
      try {
        data = JSON.parse(line);
      } catch {
        item.reject(new LinkError(502, "protocol", "通信组件返回异常"));
        return;
      }
      if (data.error) item.reject(new LinkError(400, "operation", data.error));
      else item.resolve(data.result ?? {});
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
        if (!processRef || pending.length >= 12)
          return reject(
            new LinkError(503, "busy", reason || "通信组件暂不可用"),
          );
        const timer = setTimeout(() => {
          processRef?.kill();
        }, 125000);
        pending.push({
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        processRef.stdin.write(JSON.stringify(data) + "\n");
      });
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      processRef?.stdin.end();
    },
  };
}
