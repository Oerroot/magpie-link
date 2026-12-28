// Magpie Link 插件入口。
//
// Magpie 的 Bun 插件宿主在加载插件时调用这里导出的 server 函数。
// 宿主进程常驻期间，插件会：
//   1. 保持一条到自建中继的 WebSocket 连接（lib/link.mjs，默认本机回环 127.0.0.1:3426）；
//   2. 在 Magpie 里注册一把 Magpie Link 专用网关密钥（`magpie-link`）并随分组共享，
//      同组设备因此可以互相一键绑定 Remote magpie provider；
//   3. 在 127.0.0.1:3427 启动插件页面服务（lib/page-service.mjs），
//      提供 “Magpie Link” 页签里的连接状态、在线设备列表与一键绑定按钮。

import { startLink } from "./lib/link.mjs";
import { createGatewayKeyManager, createProviderBinder } from "./lib/magpie.mjs";
import { startPageService } from "./lib/page-service.mjs";

const DEFAULT_PAGE_PORT = 3427;

let started = null;

/**
 * 启动插件的全部部件。抽成独立函数便于测试，也便于手动启动。
 * deps 可注入 env / log / warn / runMagpie / configDir / uiDir / link / keyManager / binder。
 */
export async function startApp(options = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((...a) => console.log("[magpie-link]", ...a));
  const warn = deps.warn ?? ((...a) => console.error("[magpie-link]", ...a));

  const link = deps.link ?? startLink(options, { env, log, warn });
  const configDir = deps.configDir;
  const keyManager =
    deps.keyManager ??
    createGatewayKeyManager({ env, configDir, runMagpie: deps.runMagpie, log, warn });
  const binder =
    deps.binder ??
    createProviderBinder({ link, env, configDir, runMagpie: deps.runMagpie, keyManager, log, warn });

  // 异步在 Magpie 里注册专用网关密钥；就绪后同步给中继房间（已连接时发 key 更新）
  const keyPromise = keyManager
    .ensure()
    .then((s) => {
      if (s.ready && s.secret) {
        try {
          link.setGatewayKey(s.secret);
        } catch (e) {
          warn(`同步专用网关密钥到中继失败：${e?.message || e}`);
        }
      }
      return s;
    })
    .catch((e) => {
      warn(`准备专用网关密钥失败：${e?.message || e}`);
      return keyManager.snapshot();
    });

  let pagePort = DEFAULT_PAGE_PORT;
  const rawPagePort = options?.pagePort;
  if (rawPagePort !== undefined && rawPagePort !== null && rawPagePort !== "") {
    const n = Number(rawPagePort);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) pagePort = n;
    else warn(`pagePort 无效（${rawPagePort}），使用默认端口 ${DEFAULT_PAGE_PORT}`);
  }

  let page = null;
  try {
    page = startPageService({ port: pagePort, link, keyManager, binder, log, warn, uiDir: deps.uiDir });
  } catch (e) {
    warn(`页面服务未启动：${e?.message || e}`);
  }

  return {
    link,
    keyManager,
    binder,
    page,
    keyPromise,
    stop() {
      try {
        page?.stop();
      } catch {}
      try {
        link.stop();
      } catch {}
    },
  };
}

export default {
  id: "magpie-link",
  server: async (_input, options) => {
    if (!started) {
      try {
        started = await startApp(options ?? {});
      } catch (err) {
        console.error("[magpie-link] 启动失败:", err?.message || err);
        started = null;
      }
    }
    return {};
  },
};
