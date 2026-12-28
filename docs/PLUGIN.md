# magpie-link（Magpie 插件）

零配置公网中继 + **分组名自动配对**：两端 Magpie 插件写相同的 `group` 即可互相发现并打通网关，不需要 token、密码或其他设备配置。

- **暴露本机网关**：插件作为 Bun 插件运行在 Magpie 插件宿主里，常驻一条到中继的 WebSocket 连接；收到转发给本机的请求后以 `Via: 1.1 magpie-link` 转发给本机 Magpie 网关（默认 `http://127.0.0.1:3425`）。
- **调用对端网关**：插件在本机回环开一个端口（默认 `127.0.0.1:3426`）：
  - 组内只有一台其他在线设备：直接访问 `/...` 自动路由给它；
  - 多台设备：用 `/<设备ID>/...` 指定对端；
  - 然后在 Magpie 里用内置的 **Remote magpie** 供应商指向这个地址即可。
- **Magpie Link 页面 + 一键绑定**：在 Magpie 侧边栏打开 **Magpie Link** 页签，能看到中继连接、分组、本机设备 ID、专用网关密钥状态和同组设备在线/离线/已绑定状态；对每台在线设备点击 **「一键绑定 Provider」** 即自动创建指向该设备的 Remote magpie 供应商（也可按需「复制配置参考」）。页面由插件本机服务提供（默认 `127.0.0.1:3427`，可配 `pagePort`）。

## 安装

仓库根目录就是插件包（`package.json` 的 `main` 指向 `./index.mjs`），三种方式都可以：

```sh
# 1) 直接从 GitHub 仓库安装（仓库已公开）
magpie plugin add github:blankPen/magpie-link
#    旧版本 private 时期也可用 git+ssh：magpie plugin add git+ssh://git@github.com/blankPen/magpie-link.git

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
# 可选：手工给调用方发 key（用页面一键绑定时不需要，插件会自动注册专用 key）
magpie gateway-key add home-laptop          # 记下 sk-magpie-key-…
```

调用方（比如家里电脑）推荐直接用页面一键绑定：

1. 两端都升级到 v0.2.0 并更新重启 VPS 中继（协议 3 才会转发专用网关密钥）；
2. 在 Magpie 里打开 **Magpie Link** 页面，确认顶部「已连接中继」和专用网关密钥「已就绪」；
3. 在「同组设备」里找到对端（例如公司电脑），点击 **「一键绑定 Provider」**；
4. 提示绑定成功即可在模型列表里看到 `对端设备ID/...`（旧版或想手工配置时可用卡片上的「复制配置参考」）：

```sh
# 手工绑定（组内只有一台其他在线设备时可用根地址；多设备用 /<对方设备ID> 前缀）
magpie provider add remote-magpie <对方的网关 key> url=http://127.0.0.1:3426/<对方设备ID> id=company
magpie models | grep company/
```

> 升级提示：旧版 `relay/server.mjs` 不会转发专用网关密钥；页面对端卡片会显示“对端尚未上报专用网关密钥”，把 VPS 上的中继更新到最新版并重启、两端插件更新到 v0.2.0 即可。
> 解除绑定：页面「解除绑定」两步确认后调用 `magpie provider rm <id>`；手工在 Magpie Providers 里添加的 provider 请到 Magpie 里直接删除。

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
| `pagePort` | ❌ | Magpie Link 页面本机服务端口，默认 `3427`（仅回环）；端口冲突时 Magpie 会自动注入新端口，也可手动指定 |

修改选项会重启 Magpie 插件宿主；同组内同一 `deviceId` 的新连接接管旧连接（旧连接收到 `4001` 后不再重连）。

## 说明

- 请求体上限 64 MiB，超过返回 `413`；响应流式分片返回（SSE 可用）。
- 对端离线时本地端口返回 `502`，JSON 里带 `error.code`（`peer_offline` / `relay_disconnected` / `ambiguous_peer` / `local_gateway_unreachable` 等）；多设备在线时根路径返回 `400 ambiguous_peer` 并列出在线设备。
- 被调用方必须开启 `magpie lan tunnels on`（或 `magpie lan on`）：插件转发到本机网关时带有 `Via` / `X-Forwarded-For`，Magpie 会要求有效网关 key；未开启时 Magpie 返回 `403` 并说明原因。
- 分组名是唯一的加入凭据（无密码），请使用不容易被猜到的名称。
- **专用网关密钥**：插件启动时自动在 Magpie 的 Gateway keys 里注册名为 `magpie-link` 的专用密钥（`mlk_…`，存于 `<Magpie 配置目录>/plugin-data/magpie-link/gateway-key`，权限 `0600`），只共享给同组在线设备用于一键绑定，不写入日志与状态接口；`/api/status` 和页面 HTML 不含密钥明文，仅点击「复制配置参考」时由本机页面令牌保护的 `/api/reference` 按需返回含密钥的手工命令。因为同组设备都能拿到这把 key，**分组名等同于访问凭据**，务必保密；不使用一键绑定/复制参考时可在 Magpie 的 Gateway → Gateway keys 里停用或删除它。
- 页面服务：只监听 `127.0.0.1:3427`，校验 Host 为本机回环地址、拒绝其它网站 Origin、所有 `/api/*` 需要每次启动随机生成并注入页面的 `x-magpie-link-token` 请求头；`/api/retry-key` 可在密钥注册失败时手动重试。
- 完整架构、零配置中继部署、安全说明见上一级目录的 `README.md`。
