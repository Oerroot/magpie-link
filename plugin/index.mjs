// Magpie Link 插件入口。
//
// Magpie 的 Bun 插件宿主在加载插件时调用这里导出的 server 函数。
// 宿主进程常驻期间，插件会保持一条到自建中继的 WebSocket 连接：
//   - 接收中继转发来的请求，转给本机 Magpie 网关（回环地址）；
//   - 为每个对端设备在本机回环地址开一个端口，把收到的请求经中继送到对端。
//
// 插件不注册任何供应商，也不改动模型目录；在 Magpie 里照常使用内置的
// “Remote magpie” 供应商，把地址指向本插件开出的回环端口即可。

import { startLink } from "./lib/link.mjs";

let started = null;

export default {
  id: "magpie-link",
  server: async (_input, options) => {
    if (!started) {
      try {
        started = startLink(options ?? {});
      } catch (err) {
        console.error("[magpie-link] 启动失败:", err?.message || err);
        started = null;
      }
    }
    return {};
  },
};
