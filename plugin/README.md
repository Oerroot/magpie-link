# magpie-link（Magpie 插件）

通过自建公网中继（`magpie-link-relay`），让多台电脑上的 Magpie 网关互相可达。

- **暴露本机网关**：插件作为 Bun 插件运行在 Magpie 插件宿主里，常驻一条到中继的 WebSocket 连接；收到转发给本机的请求后以 `Via: 1.1 magpie-link` 转发给本机 Magpie 网关（默认 `http://127.0.0.1:3425`）。
- **调用对端网关**：为 `peers` 中的每个设备在本机回环地址开一个 HTTP 端口（如 `127.0.0.1:3426`），把请求经中继转发到对端；然后在 Magpie 里用内置的 **Remote magpie** 供应商指向这个端口即可。

## 安装

```sh
# 在 magpie-link 仓库目录内
magpie plugin add "$PWD/plugin"
```

## 配置

用 `magpie plugin options` 写入 JSON。**本地目录安装时，插件名要写安装时用的目录路径**（`magpie plugin options magpie-link ...` 会提示找不到插件）；发布为 npm 包 / git 源后可用包名 `magpie-link`。

被调用方（比如公司电脑，只暴露本机网关）：

```sh
magpie lan tunnels on
magpie gateway-key add home-laptop          # 记下 sk-magpie-key-…

magpie plugin options "$PWD/plugin" '{
  "relayUrl": "wss://relay.example.com/ws",
  "deviceId": "company",
  "token": "<company 的 token>",
  "localGatewayUrl": "http://127.0.0.1:3425",
  "peers": []
}'
```

调用方（比如家里电脑，把 company 映射到本机 3426）：

```sh
magpie plugin options "$PWD/plugin" '{
  "relayUrl": "wss://relay.example.com/ws",
  "deviceId": "home",
  "token": "<home 的 token>",
  "localGatewayUrl": "http://127.0.0.1:3425",
  "peers": [
    { "name": "company", "deviceId": "company", "listenPort": 3426 }
  ]
}'

magpie provider add remote-magpie <company 的网关 key> url=http://127.0.0.1:3426 id=company
magpie models | grep company/
```

字段说明：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `relayUrl` | ✅ | 中继地址 `wss://…/ws`；`https://`/`http://` 自动转换为 `wss://`/`ws://`，主机名后无路径时补 `/ws` |
| `deviceId` | ✅ | 本机设备 ID，对应中继配置里的设备名 |
| `token` | ✅ | 本机设备 token |
| `localGatewayUrl` | ❌ | 本机 Magpie 网关；默认从 `MAGPIE_ADDR` 推导，否则 `http://127.0.0.1:3425` |
| `peers` | ❌ | `[{ name?, deviceId, listenPort, listenHost? }]`，为对端开的本地回环端口 |
| `listenHost` | ❌ | 全局默认监听地址，默认 `127.0.0.1`，仅允许回环地址 |
| `allowNonLoopbackListen` | ❌ | 设为 `true` 才允许非回环 `listenHost`（不建议） |

修改选项会重启 Magpie 插件宿主；旧连接被中继以 `4001 replaced` 关闭后不再重连。

## 说明

- 请求体上限 64 MiB，超过返回 `413`；响应流式分片返回（SSE 可用）。
- 对端离线时本地端口返回 `502`，JSON 里带 `error.code`（`peer_offline` / `relay_disconnected` / `forbidden` / `local_gateway_unreachable` 等）。
- 被调用方必须开启 `magpie lan tunnels on`（或 `magpie lan on`）：插件转发到本机网关时带有 `Via` / `X-Forwarded-For`，Magpie 会要求有效网关 key；未开启时 Magpie 返回 `403` 并说明原因。
- 完整架构、部署、安全说明见上一级目录的 `README.md`。
