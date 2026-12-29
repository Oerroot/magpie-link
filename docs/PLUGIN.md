# 设备互联安装和运维

## 云服务器

Linux amd64 包包括 `link-relay`、systemd 服务示例和 Caddy 站点示例。新中继与旧版分组中继不兼容。部署前检查架构、服务名、现有反向代理和监听端口，选择独立入口。下列命令用于新建服务，已有同名文件时先检查原配置。

在解压的中继目录执行安装。systemd 使用动态服务账户。配置文件只由管理员读取，生成的接入凭据仅用于公司端注册。

```sh
sudo install -D -m 0755 link-relay /opt/magpie-link/link-relay
sudo install -m 0644 magpie-link-relay.service /etc/systemd/system/magpie-link-relay.service
sudo sh -ec 'umask 077; set -C; token=$(openssl rand -hex 32); printf "LINK_RELAY_TOKEN=%s\n" "$token" > /etc/magpie-link.env'
sudo systemctl daemon-reload
sudo systemctl enable --now magpie-link-relay
curl -i http://127.0.0.1:8787/healthz
```

本机健康检查应返回 HTTP 204。中继默认只监听 `127.0.0.1:8787`，可在环境文件中设置 `LINK_LISTEN`。在现有反向代理中增加独立域名的 `/ws` 入口，保留 WebSocket 升级支持及 Authorization、X-Link-Role 和 X-Link-Channel 请求头。只公开 WSS 入口，禁止记录请求头、消息正文和接入凭据。示例站点名须换成实际域名，验证配置后再重载。中继允许最多 64 个同时占用的连接，两个连接组成一对。

## 独立 TLS 端口

当 443 已由其他业务使用时，可让中继直接提供 WSS，省去反向代理。需要独立的 TCP 端口、匹配访问地址的服务器证书及对应私钥。端口由部署者选择，以下示例使用 8443。用 IP 地址连接时，证书的 SAN 必须包含对应 IP。

将证书和私钥保存在服务器的 `/etc/magpie-link/relay.pem` 和 `/etc/magpie-link/relay.key`，仅允许管理员读取。保留原接入凭据，在 `/etc/magpie-link.env` 加入 `LINK_TLS=1` 和 `LINK_LISTEN=0.0.0.0:8443`。在 `/etc/systemd/system/magpie-link-relay.service.d/tls.conf` 写入以下内容。

```ini
[Service]
LoadCredential=relay.pem:/etc/magpie-link/relay.pem
LoadCredential=relay.key:/etc/magpie-link/relay.key
CPUQuota=35%
CPUWeight=20
MemoryHigh=64M
MemoryMax=128M
MemorySwapMax=0
TasksMax=48
Nice=10
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
PrivateDevices=yes
UMask=0077
```

重新加载 systemd 配置后仅重启 `magpie-link-relay`。确认服务端监听和健康检查，再检查云端入站规则能否让两台电脑访问该端口。独立端口模式无须修改现有反向代理。停用时先关闭专用入口并停止该服务，保留凭据用于恢复。

使用自签名服务器证书时，通过可信管理连接取得公钥证书，核对指纹后运行 `./build.ps1 -RelayCertificate _local/relay/relay.pem`。两台电脑使用同一份带 `-private.zip` 后缀的包。包内只增加服务器公钥证书，客户端只对匹配的主机使用它。私钥和接入凭据不得打包。更换自签名证书后须同步更新两端的 `bin/relay.pem`。

## 连接要求

公网地址形如 `wss://link.example.com/ws` 或 `wss://服务器IP:8443/ws`。通用包使用 Windows 信任的服务器证书。明文 WebSocket 只支持本机 `ws://127.0.0.1:端口/ws` 联调。中继接入凭据变更时需重新创建邀请。中继可以观察连接时间、网络地址、随机通道标识和数据量。

## 两台电脑

解压 Windows 包并在两端添加插件目录。首次安装时 Magpie 会提示包内含 Windows 可执行文件。请核实来自自己的构建目录，确认后允许安装。命令行出现该提示时可在核实后按 Magpie 给出的命令添加。保持插件目录可用。插件从该目录启动配套通信进程。默认在本机使用 3457 作为控制页端口，3456 作为模型入口。端口冲突时在配对前调整插件选项 `pagePort` 和 `listenPort`。已有配对请先解除再调整模型入口端口。

**公司端** 在「设备互联」填写中继地址和环境文件中的接入凭据。模型留空即允许全部，包含未来新增模型。可通过模型选择器指定模型，或手填 `供应商ID/*` 和 `group/组名`。每日限额空白或 0 为不限量。默认关闭查看供应商额度和防止自动休眠。生成邀请时，插件调用本机 Magpie 创建独立网关密钥、禁用该密钥的 MCP 权限，并打开「响应本机隧道请求」。请保持 Magpie 对转发请求的鉴权设置。不要启用信任所有代理的环境选项。

**家庭端** 在 24 小时内导入邀请并连接。首次成功配对的设备会占用这份授权，邀请等同临时凭据。公司端在首次握手中核对邀请并保存家庭设备证书。后续按双方保存的证书验证身份。设备凭据通过 Windows DPAPI 保存到 Magpie 配置目录下的 `plugin-data/oerroot-magpie-link/device.bin`。家庭 Magpie 原生供应商里保存的是本地转发入口的独立密钥。

**日常操作** 从家庭端查看模型或刷新供应商目录。公司端保存新规则时会暂时断开，建议在没有进行中请求时调整。断线后自动重连，已中断的请求需要手动重新发起。防止自动休眠只在共享期间生效，合盖、手动休眠、关机仍会中断连接。

支持 OpenAI Chat Completions、Responses、Anthropic Messages 等列入转发范围的接口。实时 WebSocket、视频、任意自定义接口和远程管理不在本版范围内。额度展示受 Magpie 权限和供应商能力影响。

## 断开和卸载

临时停用时点击「暂停连接」。永久撤销时，先在公司端撤销授权，确认网关页对应的 Link 密钥已消失，再在家解除配对以移除插件创建的供应商。仅在家庭端解除时，公司侧仍需撤销旧授权才可创建新邀请。删除插件前先完成上述操作。全局隧道开关由 Magpie 管理，若其他服务也在使用，保持原设置。仅此插件使用时可在 Magpie 网络与共享中手动关闭。

服务器停用时移除该专用反代入口，检查配置再重载，然后执行 `sudo systemctl disable --now magpie-link-relay`。升级时保留旧版本安装包，先在隔离环境验证客户端与中继兼容性。

## 常见问题

| 现象 | 处理 |
|---|---|
| 中继不可达 | 检查域名、证书、代理 WebSocket 转发及本机健康检查 |
| 中继拒绝连接 | 确认公司电脑填写了当前中继凭据，旧邀请解除后再重建 |
| 设备验证失败 | 确认邀请未被其他设备使用，核对两台电脑的时间 |
| 已连接却没有模型 | 在公司端检查模型范围、密钥状态和供应商，再在家庭端点刷新模型 |
| 通信组件离线 | 检查安装包内的 bin/link-client.exe、端口冲突和 Windows 用户身份 |
| 需要紧急断开 | 在公司 Magpie 网关页禁用或撤销对应的 Link 密钥，退出插件 |
