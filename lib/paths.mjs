// Magpie 配置目录推导，与 autoDeviceId / provider 绑定共用。

import { homedir } from "node:os";
import { join } from "node:path";

/** Magpie 配置目录：优先 XDG_CONFIG_HOME/magpie，否则 ~/.config/magpie。 */
export function magpieConfigDir(env = process.env) {
  const xdg = String(env?.XDG_CONFIG_HOME ?? "").trim();
  const home = String(env?.HOME ?? "").trim() || homedir();
  return xdg ? join(xdg, "magpie") : join(home, ".config", "magpie");
}
