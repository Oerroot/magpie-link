# 设备互联安装和运维

## 云服务器

Linux amd64 包包括 `link-relay`、systemd 服务示例和 Caddy 站点示例。新中继与旧版分组中继不兼容。部署前检查架构、服务名、现有反向代理和监听端口，选择独立入口。下列命令用于新建服务，已有同名文件时先检查原配置。

在解压的中继目录执行安装。systemd 使用动态服务账户。配置文件只由管理员读取，生成的接入凭据仅用于共享端注册。

```sh
sudo install -D -m 0755 link-relay /opt/magpie-link/link-relay
sudo install -m 0644 magpie-link-relay.service /etc/systemd/system/magpie-link-relay.service
sudo sh -ec 'umask 077; set -C; token=$(openssl rand -hex 32); printf "LINK_RELAY_TOKEN=%s\n" "$token" > /etc/magpie-link.env'
sudo systemctl daemon-reload
sudo systemctl enable --now magpie-link-relay
curl -i http://127.0.0.1:8787/healthz
```

本机健康检查应返回 HTTP 204。中继默认只监听 `127.0.0.1:8787`，可在环境文件中设置 `LINK_LISTEN`。在现有反向代理中增加独立域名的 `/ws` 入口，保留 WebSocket 升级支持及 Authorization、X-Link-Role 和 X-Link-Channel 请求头。只公开 WSS 入口，禁止记录请求头、消息正文和接入凭据。示例站点名须换成实际域名，验证配置后再重载。新版中继最多容纳 32 对设备。共享端等待配对时也会为使用端保留一个连接名额。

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

重新加载 systemd 配置后仅重启 `magpie-link-relay`。用匹配证书的地址验证健康检查返回 HTTP 204，再检查云端入站规则能否让两台电脑访问该端口。例如使用自签名证书时，在存放公钥证书的目录执行 `curl --cacert relay.pem -i https://服务器IP:8443/healthz`。独立端口模式无须修改现有反向代理。停用时先关闭专用入口并停止该服务，保留凭据用于恢复。

使用自签名服务器证书时，通过可信管理连接取得 `relay.pem` 并核对指纹，在共享端生成邀请前点「选择证书」。只选单张 PEM 格式的服务器公钥证书，私钥留在服务器。邀请会携带公钥证书和一次性配对凭据。两端将证书保存在各自的设备配置中，仅用于匹配的中继。证书更换后，如提示验证失败，在两端分别点「导入证书」选择核对过的新证书。

## 连接要求

公网地址形如 `wss://link.example.com/ws` 或 `wss://服务器IP:8443/ws`。使用 Windows 已信任的证书时无须导入。明文 WebSocket 只支持本机 `ws://127.0.0.1:端口/ws` 联调。中继接入凭据变更时需重新创建邀请。中继可以观察连接时间、网络地址、随机通道标识和数据量。

## 两台电脑

在两端分别打开「插件 → 发现」，清空搜索框，在页面底部手动安装栏输入 `github:Oerroot/magpie-link`，点击「安装」。核对来源和 Windows 通信程序提示。也可执行 `magpie plugin add github:Oerroot/magpie-link`。首次运行会把通用程序复制到插件数据目录，避免 Windows 占用待更新的程序文件。默认在本机使用 3457 作为控制页端口，3456 作为模型入口。端口冲突时在配对前调整插件选项 `pagePort` 和 `listenPort`。已有配对请先解除再调整模型入口端口。

### 共享端授权

打开「设备互联」，切到「共享模型」，填写中继地址和环境文件中的接入凭据。首次创建时需要明确选择共享范围。点「选择模型」，在「路由组」和「供应商模型」中勾选要共享的项目。勾选路由组时，共享端按组内规则分配请求。要在使用端直接选用某个模型，请单独勾选它，即使共享端平时只显示路由组也可以。同名模型可根据斜杠前的供应商标识区分。开启「共享全部模型」会包含以后新增的模型。

每日限额空白或 0 为不限量。默认关闭查看供应商额度和防止自动休眠。生成邀请时，插件调用本机 Magpie 创建独立网关密钥、禁用该密钥的 MCP 权限，并打开「响应本机隧道请求」。请保持 Magpie 对转发请求的鉴权设置。不要启用信任所有代理的环境选项。

点击「生成一次性邀请」。选择「保存到下载目录」后按提示找到 `Magpie-Link-*.txt`，也可复制邀请。通过私密渠道将这份邀请传给使用端。文件保存的是明文邀请，使用后删除副本。

### 使用端连接

在 24 小时内打开「使用模型」，点击「导入文件」或粘贴邀请，点击「连接设备」。首次成功配对的设备会占用这份授权，邀请等同临时凭据。共享端在首次握手中核对邀请并保存使用端的设备证书。后续按双方保存的证书验证身份。设备凭据通过 Windows DPAPI 保存到 Magpie 配置目录下的 `plugin-data/oerroot-magpie-link/device.bin`。使用端的 Magpie 供应商配置保存的是本地转发入口的独立密钥。

### 修改共享范围

共享端点「确定」后再点「保存共享设置」。保存时会暂时断开，建议在没有进行中请求时调整。使用端重连后自动同步，在 Magpie 的 Agent 页选择「Magpie Link」下的路由组或模型。相同的模型列表重连时会跳过重复写入。共享端改了供应商配置或新增模型，使用端可在「设备互联」点「刷新模型」。插件管理它创建的「Magpie Link」供应商，手工修改其中的模型选择可能在同步时被覆盖。已中断的请求需要手动重新发起。防止自动休眠只在共享期间生效，合盖、手动休眠、关机仍会中断连接。

如果保存失败，插件尝试恢复原共享设置和连接状态。恢复失败时会保持暂停，点「恢复连接」会先重新应用原设置。

支持 OpenAI Chat Completions、Responses、Anthropic Messages 等列入转发范围的接口。实时 WebSocket、视频、任意自定义接口和远程管理不在本版范围内。额度展示受 Magpie 权限和供应商能力影响。

## 升级插件

### 从本仓库的本地版迁移

1. 确认没有正在生成的回复。使用原 Windows 用户和 Magpie 配置，保留旧插件目录、原端口和 `plugin-data/oerroot-magpie-link/device.bin`。如改过端口，先记下插件选项。
2. 在「插件 → 已安装」停用本地目录版，先保留这条记录。不要点击「撤销授权」或「解除配对」。
3. 在「插件 → 发现」按上文安装 GitHub 版。两条记录可能暂时并存，只启用 GitHub 版。若使用自定义端口，将新插件选项设为原值。
4. 打开「设备互联」。新版首次启动会从已停用的同名本地插件读取匹配的 `bin/relay.pem`。如果证书验证失败，点击「导入证书」选择旧目录里的这份公钥证书。原有配对无需导入邀请。
5. 确认「已加密连接」且原模型可用后，可以移除已停用的本地插件记录。另一台设备可以稍后单独升级。若迁移失败，先停用 GitHub 版，再启用原本地版。若出现首次配对页面，先核对 Windows 用户和 Magpie 配置目录，不要覆盖原设备身份。

### 后续更新

在「插件 → 已安装」检查更新，选择来源为 `github:Oerroot/magpie-link` 的「设备互联」更新。Magpie 比较仓库提交，版本号相同也可能有更新。更新时连接会短暂中断，重连后保留配对、共享权限和原有供应商 ID。若页面提示插件已重启，点击「重新加载页面」。

## 断开和卸载

临时停用时点击「暂停连接」。永久撤销时，先在共享端撤销授权，确认网关页对应的 Link 密钥已消失，再在使用端解除配对以移除插件创建的供应商。仅在使用端解除时，共享端仍需撤销旧授权才可创建新邀请。删除插件前先完成上述操作。全局隧道开关由 Magpie 管理，若其他服务也在使用，保持原设置。仅此插件使用时可在 Magpie 网络与共享中手动关闭。

服务器停用时移除该专用反代入口，检查配置再重载，然后执行 `sudo systemctl disable --now magpie-link-relay`。升级时保留旧版本安装包，先在隔离环境验证客户端与中继兼容性。

## 常见问题

| 现象 | 处理 |
|---|---|
| 中继不可达 | 检查域名、证书、代理 WebSocket 转发及本机健康检查 |
| 中继拒绝连接 | 确认共享端填写了当前中继凭据，旧邀请解除后再重建 |
| 设备验证失败 | 确认邀请未被其他设备使用，核对两台电脑的时间 |
| 已连接却没有模型 | 在共享端检查模型范围、密钥状态和供应商，再在使用端点刷新模型 |
| 提示插件已重启 | 点击「重新加载页面」，重新检查未保存的更改 |
| 通信组件离线 | 检查安装包内的 bin/link-client.exe、端口冲突和 Windows 用户身份 |
| 需要紧急断开 | 在共享端的 Magpie 网关页禁用或撤销对应的 Link 密钥，退出插件 |
