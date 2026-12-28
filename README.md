# Magpie Link

用 **自己的公网云服务器** 充当极简中继，把多台电脑上的 Magpie 网关互相打通：

- 公司电脑（内网、无公网 IP）：把本机 Magpie 网关通过一条 **出站 WebSocket** 挂到中继上；
- 家里电脑：再开一条出站 WebSocket，把公司电脑的网关映射到本机回环端口 `127.0.0.1:3426`；
- 然后直接使用 Magpie **内置的「Remote magpie」供应商** 指向这个本地端口，就能在家的电脑上调用公司电脑的模型 / 路由组 / 额度 / 图片 / 向量等全部网关 API。

不依赖 Tailscale、ngrok、frp、Cloudflare Tunnel 等任何现成隧道/反代服务。

---

## 一、调研结论：有没有现成的可以复用？

### 1. Magpie 的插件能力（已核对源码与官方文档）

| 能力 | 运行位置 | 能做什么 | 对本需求是否够用 |
| --- | --- | --- | --- |
| 供应商插件（OpenCode v1 插件 / pi 包） | 插件宿主：独立 **Bun** 进程（`internal/plugin/host.js`），随 Magpie 常驻 | 注册供应商、签名、发请求；插件函数会被调用一次，**可以在里面常驻 Bun 服务 / WebSocket / 定时器**（社区插件 `page-chat`、`page-fleet` 都这么跑本地 HTTP 服务） | ✅ 可以用它做隧道客户端 + 本地回环监听 |
| 网关中间件（`*.middleware.js`） | Magpie 主进程内的 moejs 引擎 | 改请求/响应、限流、改写模型名等；**没有 fetch、没有定时器、没有 Node API** | ❌ 不能做隧道 |
| 网关异步钩子（`*.hooks.js/ts`） | Bun 插件宿主，逐请求调用 | 请求前补上下文、回复后通知、登录通知；有 1–30 秒超时预算 | ❌ 不适合做常驻隧道 |
| 页面插件（`magpie.page`） | 窗口内的沙盒 iframe（`connect-src 'none'`） | 只能通过 `postMessage` 和窗口通信；若要联网必须由插件宿主起本地服务 | 可选：以后可以做状态面板 |

关键结论：**Bun 插件宿主里的常驻插件是唯一合适的位置**，它能长期持有到 VPS 的出站连接、开本地服务，而且无需改 Magpie 源码。

### 2. Magpie 已经内置、可以直接复用的部分

- **Remote magpie 供应商**（`preset=remote-magpie`）：一台 Magpie 把另一台 Magpie 当成供应商，模型、路由组、图片/视频、embedding、rerank、TTS/STT、System One、额度与用量都会同步过来；支持 `http://127.0.0.1:<port>` 带端口的地址。
  - 所以 **不需要写供应商插件** 去转发模型请求，复用内置的 Remote magpie 即可。
  - 它只缺“两台内网机器如何互相可达”这一层网络，正是本项目补的。
- **Gateway keys**（`magpie gateway-key add <name>`）：给每台设备单独发 key，可限制模型、额度、并发、用量归属——端到端的真正鉴权靠它，中继不需要接触 key。
- **Answer tunnels on this computer**（`magpie lan tunnels on`）：Magpie 原生逻辑：带代理标记（`Via`/`X-Forwarded-For` 等）到达回环地址的请求，按“来自另一台机器”处理，**必须携带有效网关 key**；同时网关仍只监听 `127.0.0.1`，不用打开局域网共享。
- 反向代理/隧道检测（`internal/gateway/lan.go` 里的 `proxied()` / `tunnelKeyed()`）：插件转发时带上 `Via: 1.1 magpie-link` 即可触发上述校验，防止中继侧或同中继其他设备绕过 key 直接白嫖本机回环网关。
- 不采用：`magpie lan on`（会把网关监听到局域网）、`magpie mtls`（需要客户端证书且仍是直连）、内置的 Cloudflare Tunnel / Tailscale Funnel / ngrok 接入（用户明确排除）。

### 3. 社区里的类似插件（已检索 163 个插件市场条目 + GitHub `magpie-plugin` 主题 + 社区仓库源码）

| 插件 | 做法 | 为什么不直接复用 |
| --- | --- | --- |
| [`Rayree/magpie-plugin-remote-tunnel`](https://github.com/Rayree/magpie-plugin-remote-tunnel) | 页面插件在插件宿主里起回环鉴权代理，再拉起 `cloudflared` Quick Tunnel，把本机 Magpie 暴露成公网 HTTPS（单向） | 依赖 Cloudflare Quick Tunnel；只做单向 expose，没有设备间双向组网、没有自建 VPS 中继。**它的“插件宿主里起本地代理 + 独立透传 key”思路本项目有借鉴** |
| [`@magpie-community/page-fleet`](https://github.com/magpie-community/plugins/tree/main/packages/page-fleet) | 多设备配置同步看板 + Bun 本地服务（3431 端口），可给设备下发 MCP-only key | 要求设备间能直接访问（LAN/公网 HTTPS），解决不了 NAT 穿透；偏配置同步 |
| [`@magpie-community/page-chat`](https://github.com/magpie-community/plugins/tree/main/packages/chat) | 插件宿主启动本地 HTTP 服务供页面跳转访问 | 证明 Bun 宿主可以起常驻服务；与远程互通无关 |
| `@magpie-community/inferyard`、`opencode-colab-auth` 等 | 读取本机/局域端口做转发 | 仅本机或已有隧道场景，无中继 |

**结论：没有找到「自建 VPS 中继 + 两端 Magpie 插件双向互通」的现成插件。** 但 Magpie 的插件宿主 + 内置 Remote magpie + gateway key + 隧道识别机制已经提供了所有积木，只需要补：
1. 一个极简自建中继服务（VPS 上跑，管理 WebSocket 长连接、按设备转发）；
2. 一个 Magpie Bun 插件（两端各装一个，既暴露本机网关、又把对端映射到本机回环端口）。

于是有了下面的设计。

---

## 二、架构

```
        公司电脑 B（内网，无公网 IP）                         公网云服务器                           家里电脑 A
 ┌──────────────────────────────────┐          ┌───────────────────────────┐        ┌──────────────────────────────────┐
 │ Magpie 网关 127.0.0.1:3425        │          │  magpie-link-relay        │        │ Magpie                           │
 │   ↑ Via + 有效 gateway key 强制校验│          │  /ws（WSS）+ /healthz      │        │  Remote magpie 供应商             │
 │ magpie-link 插件                  │  出站     │  设备 token 鉴权           │  出站   │  地址 http://127.0.0.1:3426       │
 │  deviceId=company  ══WSS════════▶ │ ───────▶ │  可选 allow 白名单         │ ◀───── │ magpie-link 插件                  │
 │  （本机网关保持只监听回环）        │          │  不落盘、只转发            │        │  deviceId=home                    │
 │                                  │          │                           │        │  监听 127.0.0.1:3426 → company    │
 └──────────────────────────────────┘          └───────────────────────────┘        └──────────────────────────────────┘
```

请求链路（A 调 B）：

1. A 的 Magpie 把请求发给 `http://127.0.0.1:3426`（内置 Remote magpie，请求头带 B 的网关 key）。
2. A 的插件把请求分片、base64 后经 WebSocket（A 主动连 VPS）发给中继，标注 `to: "company"`。
3. VPS 中继根据 `deviceId → 连接` 找到 B 的 WebSocket，把请求转发过去（**双方都是出站连接，天然穿透 NAT**）。
4. B 的插件把请求转给 `http://127.0.0.1:3425`，并加上 `Via: 1.1 magpie-link`、`X-Forwarded-For: magpie-link`、`X-Magpie-Link-From: home`，保留 `Authorization` / `x-api-key` 等原始头。
5. B 的 Magpie 因 `magpie lan tunnels on` 把该回环请求视为“经隧道而来的外部请求”，**必须**携带有效网关 key；校验通过后正常回答，响应按 SSE/流式分块沿原路返回。
6. A 的 Magpie 收到的就是标准 OpenAI/Anthropic 等 API 响应，与直连 B 的网关完全一致。

双向：B 也可以配置 `peers: [{ deviceId: "home", listenPort: 3426 }]` 并把自己 Magpie 里的 Remote magpie 指向 `127.0.0.1:3426`，同样调用 A 的网关。

### 关键设计点

- **不加新供应商**：A 侧复用内置 `remote-magpie`，模型发现、API 翻译、额度/用量展示等全部继承官方实现。
- **原始 HTTP 透传**：路径、查询串、请求头、状态码、响应头、请求体/响应体都原样转发；SSE 逐块到达，不整体缓冲；支持任意网关路径（不只是模型 API，也可以访问 `/mcp/...` 等 HTTP 路径）。
- **一条 WebSocket 多路复用**：每个请求有独立 id；中继为每条路由生成 relay id 并映射回原 id，避免不同设备之间 id 冲突/伪造。
- **回环监听默认只绑 `127.0.0.1`**：本地映射端口不暴露到局域网；对端插件也不会改本机 Magpie 配置。
- **安全默认值**：
  - 中继强制设备 token 鉴权（常量时间比较），可配置 `allow` 设备对白名单；
  - 本机网关鉴权始终由 Magpie 的 gateway key 完成，中继看不到 key 明文的使用结果以外无需关心 key；
  - B 侧插件强制加代理标记，使 Magpie 对隧道请求启用 key 校验；没有有效 key 会被 Magpie 返回 401（已实测，见下文）。

---

## 三、目录结构

```
magpie-link/
├── README.md                     # 本文件（调研结论、部署与使用）
├── package.json                  # Magpie 插件清单（仓库根目录即插件包，main 指向 ./index.mjs）
├── index.mjs                     # 插件入口（Bun 宿主调用 server(input, options)）
├── lib/link.mjs                  # 隧道客户端核心（WS 多路复用、分片流式、回环监听、取消传播）
├── docs/PLUGIN.md                # 插件安装与配置说明
├── relay/
│   ├── server.mjs                # 公网中继（单文件 Bun，仅 WebSocket + /healthz）
│   ├── config.example.json       # 中继配置示例（设备 token + allow 白名单）
│   ├── Caddyfile.example         # Caddy HTTPS/WSS 反向代理示例（推荐）
│   └── magpie-link-relay.service # systemd 单元示例
└── test/
    └── link.test.mjs             # 端到端测试（假 Magpie 网关 + 真中继 + 真插件核心）
```

---

## 四、部署：公网 VPS 上的中继

要求：一台有公网 IP 的 Linux 云服务器；安装 [Bun](https://bun.sh) ≥ 1.3（`curl -fsSL https://bun.sh/install | bash`）。中继只有一个 `.mjs` 文件、零 npm 依赖。

### 1. 准备设备 token

每个设备一个独立 token，建议随机 32+ 字节：

```sh
openssl rand -hex 24   # 生成一个 token；home 和 company 各生成一个
```

### 2. 启动中继（两种方式二选一）

**方式 A（推荐）：中继只监听回环，由 Caddy 自动申请 HTTPS 证书并反代 WebSocket**

```sh
# /etc/magpie-link/config.json（权限 600）
{
  "host": "127.0.0.1",
  "port": 8787,
  "devices": {
    "home": "把 home 的随机 token 填这里",
    "company": "把 company 的随机 token 填这里"
  },
  "allow": [
    ["home", "company"],
    ["company", "home"]
  ]
}
```

`/etc/caddy/Caddyfile` 示例（完整文件见 `relay/Caddyfile.example`）：

```
relay.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

然后用 systemd 跑中继（见 `relay/magpie-link-relay.service`）：

```sh
sudo bun /opt/magpie-link/relay/server.mjs   # 先试跑；正式用 systemd
# 或：
sudo systemctl enable --now magpie-link-relay
```

最终插件里填的地址就是：`wss://relay.example.com/ws`。

**方式 B：中继自己直接监听 443/8443 并提供 TLS（不依赖 Caddy）**

```sh
RELAY_HOST=0.0.0.0 RELAY_PORT=8443 \
RELAY_TLS_CERT=/etc/letsencrypt/live/relay.example.com/fullchain.pem \
RELAY_TLS_KEY=/etc/letsencrypt/live/relay.example.com/privkey.pem \
RELAY_CONFIG=/etc/magpie-link/config.json \
bun /opt/magpie-link/relay/server.mjs
```

不提供证书时中继默认只监听 `127.0.0.1:8787`（明文 ws），适合本机测试或放在 Caddy/Nginx 后面；**公网切勿明文暴露 token**。

也可以不用 `RELAY_CONFIG`，直接环境变量：

```sh
RELAY_DEVICES="home:tokA,company:tokB" RELAY_ALLOW="home:company,company:home" \
RELAY_HOST=127.0.0.1 RELAY_PORT=8787 bun relay/server.mjs
```

### 3. 验证中继

```sh
curl https://relay.example.com/healthz
# {"ok":true,"service":"magpie-link-relay","online":0}
```

> 可选：`bun build --compile relay/server.mjs --outfile magpie-link-relay` 可以打单文件可执行文件部署（免装 Bun）；本机沙盒环境限制未能验证该编译产物运行，直接用 `bun` 运行已验证可用。

---

## 五、两台电脑上的配置

前提：两台电脑都要装 Magpie（版本支持 `magpie lan tunnels` 与 Remote magpie，本机验证版本 `v0.1.7909`），并且 **Magpie 本体要一直运行**（桌面端应用打开，或服务器上 `magpie serve` / `magpie daemon install`）。插件宿主是 Magpie 的子进程，Magpie 退出则隧道断开。

### 1. 安装插件（两台都做）

仓库根目录就是插件包（`package.json` 的 `main` 指向 `./index.mjs`），可以直接从 GitHub 安装：

```sh
# 当前仓库是私有的：用 git+ssh 安装（本机需有 blankPen 的 SSH key，已实测可用）
magpie plugin add git+ssh://git@github.com/blankPen/magpie-link.git
# 仓库设为 public 后，可以直接用 github: 短写（私有仓库走匿名 tarball 会 404）
# magpie plugin add github:blankPen/magpie-link
```

或者本地 clone 后在仓库根目录安装（原地加载）：

```sh
git clone git@github.com:blankPen/magpie-link.git
cd magpie-link
magpie plugin add "$PWD"
```

> 注意：
> - 通过 `github:` / `git+ssh://` / npm 安装时，下文命令里的插件名直接用 `magpie-link`（如 `magpie plugin options magpie-link '<JSON>'`）。
> - 以**本地目录**安装时，`magpie plugin options` 的 `<name>` 要写**同一个目录路径**（实测 `magpie plugin options magpie-link …` 会提示找不到插件，而 `magpie plugin options "$PWD" …` 生效）。

### 2. 公司电脑 B（被调用方：暴露自己的网关）

```sh
# 1) 允许本机回环上的代理/隧道请求。网关仍只监听 127.0.0.1，不暴露局域网
magpie lan tunnels on

# 2) 给家里的电脑发一个网关 key（记下输出的 sk-magpie-key-…；按需限制模型/额度/并发）
magpie gateway-key add home-laptop

# 3) 配置插件：deviceId=company，token 用 VPS 上为 company 生成的 token
#    如果 B 只需要被 A 调用，peers 留空数组即可
magpie plugin options magpie-link '{
  "relayUrl": "wss://relay.example.com/ws",
  "deviceId": "company",
  "token": "company 的 token",
  "localGatewayUrl": "http://127.0.0.1:3425",
  "peers": []
}'
```

设置选项后 Magpie 会自动重启插件宿主。确认插件日志（`magpie log -n 100`，或打开 Magpie 的 Settings → Plugins 看状态/日志）：

```
[magpie-link] 已连接中继 wss://relay.example.com/ws，设备 company；当前在线对端：无；本机映射：无
```

> `localGatewayUrl` 不填时也会按 `MAGPIE_ADDR` 或默认 `http://127.0.0.1:3425` 推导，一般可省略。若你的 Magpie 网关端口不是 3425，请显式填写。
>
> 为什么必须 `magpie lan tunnels on`：插件把中继来的请求转发到 `127.0.0.1:3425` 时会带上 `Via` / `X-Forwarded-For`，Magpie 会按"经代理/隧道而来"处理（即使共享关闭）。只有打开这个开关（或 `magpie lan on`），Magpie 才会接受这类请求，并且要求携带有效网关 key。没有开时会返回 403 和明确提示。如果你的 Magpie 本来就开了 `Share on local network`（`magpie lan on`），也可以不额外开 tunnels。

### 3. 家里电脑 A（调用方：访问 B 的网关）

```sh
# 配插件：deviceId=home，把 company 的网关映射到本机回环 3426 端口
magpie plugin options magpie-link '{
  "relayUrl": "wss://relay.example.com/ws",
  "deviceId": "home",
  "token": "home 的 token",
  "localGatewayUrl": "http://127.0.0.1:3425",
  "peers": [
    { "name": "company", "deviceId": "company", "listenPort": 3426 }
  ]
}'
```

日志应出现：

```
[magpie-link] 已连接中继 wss://relay.example.com/ws，设备 home；当前在线对端：company；本机映射：company(company)→127.0.0.1:3426
[magpie-link] 已监听 http://127.0.0.1:3426 → 经中继访问设备 "company"（company）
```

先手动验证链路（把 `<B 的网关 key>` 换成 B 上第 2 步输出的 key）：

```sh
curl -s http://127.0.0.1:3426/v1/models -H "Authorization: Bearer <B 的网关 key>" | head -c 300
```

然后像使用局域网里的另一台 Magpie 一样，把它加为 **Remote magpie** 供应商：

```sh
magpie provider add remote-magpie <B 的网关 key> url=http://127.0.0.1:3426 id=company
magpie models | grep company/    # 应能看到 company/... 的模型
```

或在 Magpie 应用里：**Providers → ＋ Add provider → Remote magpie**，地址填 `http://127.0.0.1:3426`，key 填 B 的网关 key。

之后在 Claude Code / Codex 等 agent 的模型列表里选择 `company/...` 即可。A 自己本机的供应商和 agent 配置完全不受影响；B 的网关负责实际调用模型。

### 4. 可选：反向调用（B 调 A）

如果希望 B 也能调用 A 的网关：

1. A 上执行 `magpie lan tunnels on` 和 `magpie gateway-key add home-to-company`，拿到 A 的网关 key；
2. A 的插件 `peers` 里加 `{ "name": "company", "deviceId": "company", "listenPort": 3427 }`（先到先得，选未占用端口）；
3. B 的插件 `peers` 里加 `{ "name": "home", "deviceId": "home", "listenPort": 3426 }`；
4. B 上 `magpie provider add remote-magpie <A 的网关 key> url=http://127.0.0.1:3426 id=home`。

### 5. 插件选项字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `relayUrl` | ✅ | 中继地址，如 `wss://relay.example.com/ws`；`https://` / `http://` 会自动转 `wss://` / `ws://`，裸域名默认补 `/ws` |
| `deviceId` | ✅ | 本机设备 ID（字母、数字、`.`、`_`、`-`，1–64 位），与 VPS 配置的 key 对应 |
| `token` | ✅ | 本机设备 token，与 VPS 配置对应（保存在 Magpie 的 `plugins.json`） |
| `localGatewayUrl` | ❌ | 本机 Magpie 网关地址；默认从 `MAGPIE_ADDR` 推导，否则 `http://127.0.0.1:3425` |
| `peers` | ❌ | 要映射到本机回环端口的对端设备列表，每项 `{name?, deviceId, listenPort, listenHost?}`；仅暴露本机时留空 `[]` |
| `listenHost` | ❌ | 所有 peer 的默认监听地址，默认 `127.0.0.1`（只允许回环地址；确需监听其它网卡要同时设 `allowNonLoopbackListen: true`，不建议） |
| `allowNonLoopbackListen` | ❌ | 解除 `listenHost` 的回环限制，默认 `false` |

修改选项后 Magpie 重启插件宿主，新连接接管旧的 `deviceId` 连接，旧连接收到关闭码 4001 后不再重连。

---

## 六、安全说明

1. **全程 TLS**：公网用 `wss://`（Caddy 自动证书或直接 TLS 证书）。明文 `ws://` 只用于本机测试。
2. **中继鉴权**：每个设备独立长随机 token（常量时间比较）；中继不保存请求内容、不使用数据库；可用 `allow` 只允许指定设备对互访。
3. **端到端网关 key**：真正决定"能否使用某个模型/路由组"的是 B 的 Magpie 网关 key；中继只负责转发。
4. **防止隧道绕过 key**：B 的插件转发时强制加上 `Via: 1.1 magpie-link` 和 `X-Forwarded-For: magpie-link`，让 Magpie 按“来自另一台机器”处理。**必须**在 B 上开启 `magpie lan tunnels on`（或 `magpie lan on`）。实测（本机 Magpie v0.1.7909）：
   - 直连 `127.0.0.1:3425/v1/models`（无 key）→ `200`（本机应用正常使用不受影响）；
   - 经隧道不带 key → `401`（被识别为代理请求，要求网关 key）；
   - 经隧道带错误 key → `401`（提示不是启用的 gateway key）。
5. **中继可信边界**：TLS 在中继终结，中继进程能看到请求/响应明文；它是你自己的 VPS。如后续不信任 VPS，可在插件和中继之间再加一层端到端加密（当前未实现）。模型 API key、订阅 token 仍在两台电脑的 Magpie 里，不会发给中继。
6. **本地端口只绑回环**：`peers[].listenPort` 默认仅 `127.0.0.1`，局域网其他机器直接访问不到；请勿改 `listenHost` 或设 `allowNonLoopbackListen`。
7. **最小权限**：给 B 的 gateway key 可在 Gateway → Gateway keys 里限制可用模型（如只给特定 `company/...`）、设置每日/每月 token 或金额上限、并发数；不再需要时 `magpie gateway-key remove <id>` 立即失效。
8. **插件信任**：Magpie 官方提醒 Bun 插件拥有宿主权限，只安装可信插件；本插件代码完全可见（核心约 950 行），无第三方依赖。

---

## 七、限制与已知问题

- **两端 Magpie 必须在线**；公司电脑休眠/断网/Magpie 退出后，A 侧会得到 `502`（`error.code` 为 `peer_offline` 或 `relay_disconnected`），恢复后自动重连。
- 支持普通 HTTP/SSE 流式响应（包括长时间推理的 SSE、大响应体分片）；**不支持 WebSocket 升级的端点**（Magpie 的 Remote magpie 自身也是走 HTTP/SSE，不是 WebSocket）。
- 请求体在插件内存中完整接收后再转发，单请求上限 **64 MiB**；响应流式转发，无全量缓冲；单 WebSocket 帧 96 KiB 原始数据（base64 后约 128 KiB）。
- 不是完整 HTTP 反向代理：不转发 Upgrader（WebSocket）、不处理 HTTP/2 专属特性；DELETE/PATCH/PUT 等任意方法、查询串、常见头部、多值 `Set-Cookie` 都支持（有测试覆盖）。
- 没有独立的页面状态面板；目前通过 `magpie log` / `magpie plugin` 查看日志，或 `curl <中继>/healthz` 看在线设备数量。
- 公司网络若限制出站连接，需要能出站访问 VPS 的 443（WSS）；如果必须经企业 HTTP 代理，当前 WebSocket 客户端未显式支持代理环境变量（Bun WebSocket 直连），可能需要用允许直连的网络或后续加代理支持。
- 不支持同一台电脑开多个不同 `deviceId` 的实例（插件宿主每个 Magpie 实例只启动一份）；同一 `deviceId` 重连采用“新连接接管旧连接”。
- 本机回环监听端口在宿主重启的极短时间内可能仍被旧宿主占用（旧宿主还在收尾请求时），插件会每秒重试绑定，无需手工干预。
- 本地目录安装时修改选项要传目录路径作为插件名（见上文说明）。

---

## 八、测试与验证

### 自动化测试

```sh
# Bun 1.3.5 和 Magpie 自带的 Bun 1.5.0 均已跑通：14 pass / 0 fail
bun test test/link.test.mjs
# 用 Magpie 自带的 Bun 运行时（路径换成你机器上 magpie-bun 的实际位置）
~/.config/magpie/runtimes/bun/1.5.0/magpie-bun test test/link.test.mjs
```

覆盖：
- 配置校验与 URL 规范化；
- 中继 `/healthz`、错误 token 4003、同 `deviceId` 新连接接管（旧连接 4001 不再重连）、畸形消息容错；
- A→中继→B 转发：方法、路径、查询串、鉴权头、自定义头、`Via`/`X-Forwarded-For`/`X-Magpie-Link-From`；
- 反向 B→A 转发；
- SSE 流式逐块送达（验证首块提前到达，不是整体缓冲）；
- POST 二进制请求体（~350 KiB，跨分片）完整往返、大响应体（~400 KiB）分片返回；
- 12 路并发请求多路复用互不串响应；
- 204 / 302 / 401 / 500 状态码与响应头、多 `Set-Cookie` 透传；
- 对端离线返回 502 `peer_offline`，对端同 `deviceId` 重启后自动恢复；
- 客户端中断请求后，取消信号经中继传到对端网关（对端观察到 abort）；
- 中继 `allow` 白名单拒绝未允许的设备对（`forbidden`）。

### 真实 Magpie 冒烟

- 在**隔离配置目录**（`XDG_CONFIG_HOME=/tmp/ml-sandbox HOME=/tmp/ml-sandbox-home`）里用 `magpie plugin add .` 安装，确认插件被真实插件宿主加载，日志输出已监听本地端口 / 已连接中继；未改动本机现有 Magpie 配置。
- 用真实本机 Magpie 网关（v0.1.7909，`127.0.0.1:3425`）做只读冒烟：
  - 直连 `/v1/models` → `200`（列出模型）；
  - 经插件隧道 `/v1/models` 无 key → `401 "no API key was sent…"`；
  - 经隧道带假 key → `401 "…is not an enabled magpie gateway key…"`。
- 在完全隔离的沙盒配置目录里另起一个 `magpie serve`（`127.0.0.1:3499`，`magpie lan tunnels on`，局域网共享保持关闭，网关只监听回环）：
  - 直连 `/v1/models`（无 key）→ `200`；
  - 带 `Via: 1.1 magpie-link` + `X-Forwarded-For: magpie-link`、无 key → `401`；
  - 带同样的代理头 + 在沙盒里 `magpie gateway-key add` 生成的有效 key → `200`。
  - 这说明「`magpie lan tunnels on` + 网关 key」的安全模型与插件加的代理标记完全匹配，且无需打开局域网共享。
- 说明：没有改动你本机现有 Magpie 配置与密钥；真实的两台电脑完整模型调用请部署 VPS 后按第五节命令验证。

---

## 九、后续可以做的增强

- 增加 Magpie 页面插件（`magpie.page`）做状态面板 / 配置表单 / 二维码配对；
- 中继增加端到端加密（插件间 E2E，中继只看密文）；
- 自动发现/多 peer 端口管理、连接状态上报到 Magpie 事件通知；
- 对 WebSocket 升级类端点提供隧道支持；
- 发布到 GitHub（打 `magpie-plugin` topic）或 npm，让两台电脑通过 `magpie plugin add magpie-link` 一条命令安装。

---

## 十、参考

- Magpie 源码（`yetone/magpie`）文档：`docs/subsystems/gateway-middleware.md`、`gateway-request-hooks.md`、`plugin-runtime.md`、`provider-plugins.md`
- 官方文档：<https://usemagpie.ai/docs/plugins>、<https://usemagpie.ai/docs/remote>
- 社区插件仓库：<https://github.com/magpie-community/plugins>
- 关键源码位置：`internal/plugin/host.js`（Bun 插件宿主加载逻辑）、`internal/plugin/host.go`（宿主启动/环境变量）、`internal/gateway/lan.go`（`proxied()` / `tunnelKeyed()` / gateway key 校验）、`internal/provider/remote_magpie.go`（Remote magpie 端点与请求头）
- 类似插件参考：<https://github.com/Rayree/magpie-plugin-remote-tunnel>
