# magpie-link（Magpie 插件）

零配置公网中继 + **分组名自动配对**：两端 Magpie 插件写相同的 `group` 即可互相发现并打通网关，不需要 token、密码或其他设备配置。

- **暴露本机网关**：插件作为 Bun 插件运行在 Magpie 插件宿主里，常驻一条到中继的 WebSocket 连接；收到转发给本机的请求后以 `Via: 1.1 magpie-link` 转发给本机 Magpie 网关（默认 `http://127.0.0.1:3425`）。
- **调用对端网关**：插件在本机回环开一个端口（默认 `127.0.0.1:3426`）：
  - 组内只有一台其他在线设备：直接访问 `/...` 自动路由给它；
  - 多台设备：用 `/<设备ID>/...` 指定对端；
  - 然后在 Magpie 里用内置的 **Remote magpie** 供应商指向这个地址即可。

## 安装

仓库根目录就是插件包（`package.json` 的 `main` 指向 `./index.mjs`），三种方式都可以：

```sh
# 1) 直接从 GitHub 仓库安装
#    当前仓库是私有的：用 git+ssh（本机需有 blankPen 的 SSH key，已实测可用）
magpie plugin add git+ssh://git@github.com/blankPen/magpie-link.git
#    仓库设为 public 后可直接用 github: 短写（Magpie/GitHub 的 github: 安装走匿名 GitHub tarball，私有仓库会 404）
# magpie plugin add github:blankPen/magpie-link

# 2) 本地 clone 后在仓库根目录安装（原地加载）
git clone git@github.com:blankPen/magpie-link.git
cd magpie-link
magpie plugin add "$PWD"

# 3) 发布到 npm 后
magpie plugin add magpie-link
```

## 配置

用 `magpie plugin options` 写入 JSON：

- 通过 `github:` / `git+ssh://` / npm 安装时，用包名 `magpie-link`；
- 以本地目录安装时，插件名要写**安装时用的目录路径**（`magpie plugin options magpie-link ...` 会提示找不到插件）。

**配对最简只需要两项**（两端写相同的 `group`）：

```sh
magpie plugin options magpie-link '{
  "relayUrl": "wss://relay.example.com/ws",
  "group": "my-private-group"
}'
```

- `deviceId` 不填会自动生成并持久化（形如 `dw-tx93dqr95l-7561`）；
- `listenPort` 不填默认 `3426`；
- `localGatewayUrl` 不填默认按 `MAGPIE_ADDR` 推导，否则 `http://127.0.0.1:3425`。

只有公网 IP、没有域名时：中继用 `RELAY_HOST=0.0.0.0 RELAY_PORT=8787 bun relay/server.mjs` 启动，云安全组/防火墙放行 TCP 8787，两端 `relayUrl` 填 `"你的公网IP:8787"` 即可（明文 `ws://`，正式使用建议配 IP 证书改用 `wss://`，详见 README）。

被调用方（比如公司电脑）还需要：

```sh
magpie lan tunnels on
magpie gateway-key add home-laptop          # 记下 sk-magpie-key-…
```

调用方（比如家里电脑）：

```sh
# 组内只有一台其他在线设备时（默认本地端口 3426）
magpie provider add remote-magpie <对方的网关 key> url=http://127.0.0.1:3426 id=company
magpie models | grep company/

# 组内有多台其他在线设备时，用设备 ID 前缀
magpie provider add remote-magpie <对方的网关 key> url=http://127.0.0.1:3426/<对方设备ID> id=company
```

查看配对状态：

```sh
curl -s http://127.0.0.1:3426/__magpie_link/status
```

字段说明：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `relayUrl` | ✅ | 中继地址 `wss://…/ws`；纯 IP 端口可直接写 `1.2.3.4:8787`（按 `ws://1.2.3.4:8787/ws` 处理）；`https://`/`http://` 自动转换为 `wss://`/`ws://`，主机名后无路径时补 `/ws` |
| `group` | ✅ | 配对分组名（1–64 个字符）；两端相同即同组，相当于房间口令，请勿使用易猜名称 |
| `deviceId` | ❌ | 本机设备 ID（字母、数字、`.`、`_`、`-`，1–64 位，不能是 `v1`/`v1beta`/`api`/`mcp`/`healthz`/`responses`/`codex`/`oauth`）；不填自动生成并持久化 |
| `listenPort` | ❌ | 本地回环监听端口，默认 `3426`；不能与本机 Magpie 网关端口相同 |
| `localGatewayUrl` | ❌ | 本机 Magpie 网关；默认从 `MAGPIE_ADDR` 推导，否则 `http://127.0.0.1:3425` |
| `listenHost` | ❌ | 本地监听地址，默认 `127.0.0.1`（仅允许回环地址） |
| `allowNonLoopbackListen` | ❌ | 设为 `true` 才允许非回环 `listenHost`（不建议） |

修改选项会重启 Magpie 插件宿主；同组内同一 `deviceId` 的新连接接管旧连接（旧连接收到 `4001` 后不再重连）。

## 说明

- 请求体上限 64 MiB，超过返回 `413`；响应流式分片返回（SSE 可用）。
- 对端离线时本地端口返回 `502`，JSON 里带 `error.code`（`peer_offline` / `relay_disconnected` / `ambiguous_peer` / `local_gateway_unreachable` 等）；多设备在线时根路径返回 `400 ambiguous_peer` 并列出在线设备。
- 被调用方必须开启 `magpie lan tunnels on`（或 `magpie lan on`）：插件转发到本机网关时带有 `Via` / `X-Forwarded-For`，Magpie 会要求有效网关 key；未开启时 Magpie 返回 `403` 并说明原因。
- 分组名是唯一的加入凭据（无密码），请使用不容易被猜到的名称；真正的 API 鉴权仍由 Magpie 网关 key 负责。
- 完整架构、零配置中继部署、安全说明见上一级目录的 `README.md`。
