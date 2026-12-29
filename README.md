# Magpie 设备互联

在两台 Magpie 之间共享模型和路由组。提供模型的设备称为共享端，调用模型的设备称为使用端。两端主动连接自建中继，供应商账号和专用网关密钥留在共享端。

本项目在 [blankPen/magpie-link](https://github.com/blankPen/magpie-link/tree/d3a54256afefe90b6285d8174d8d454cad89ded1) 的基础上开发，沿用 MIT 许可。插件 ID 为 `oerroot-magpie-link`。原项目与本插件的配对协议不同。已使用本仓库本地版的设备可以保留原配对。

## 在 Magpie 中安装和更新

支持 Windows x64。在 Magpie「插件 → 发现」清空顶部搜索框，滚动到页面底部的手动安装栏，输入 `github:Oerroot/magpie-link`，点击「安装」。核对仓库和 Windows 通信组件提示后确认。安装后侧栏显示「设备互联」。以后在「插件 → 已安装」检查更新，更新 GitHub 来源的这一项。

**已经配对的本地版**请先停用旧插件并保留原目录，安装 GitHub 版后等它重连。不要撤销授权或解除配对。旧插件目录丢失时，已配对的使用端可向新版共享端自动核实中继身份。请先升级中继和共享端。详见[升级插件](docs/PLUGIN.md#升级插件)。

## 首次配对

共享端需保持在线并运行 Magpie。

1. 在 Linux 服务器运行 `sudo sh install.sh 公网IPv4`，保存中继连接码。使用独立端口，无需域名。见 [安装和运维](docs/PLUGIN.md)。
2. 在两台电脑分别按上述方法安装插件。使用命令行也可以运行 `magpie plugin add github:Oerroot/magpie-link`。
3. 在共享端打开「设备互联」，选择「共享模型」，粘贴中继连接码。连接码含管理中继注册所需的凭据，只在共享端使用。勾选需要的路由组或供应商模型，设置每日上限，生成邀请。通过私密渠道将邀请传给使用端。
4. 在使用端打开「设备互联」，选择「使用模型」，粘贴邀请或导入文件，点击「连接设备」。配对后在 Agent 页选择「Magpie Link」下的模型。共享端允许查看额度时，可在「用量」中查看供应商支持的额度信息。邀请用完后清除剪贴板和配对文件。

只希望由共享端统一分配模型时，仅勾选路由组。单独勾选供应商模型后，使用端可以直接指定这个模型。勾选当前全部项目与打开「共享全部模型」有区别，后者还会授权未来新增的模型。详见[共享设置和更新](docs/PLUGIN.md#两台电脑)。

共享请求会经过共享端和实际模型供应商。请仅使用允许远程访问的账号与数据。共享端可以暂停连接或撤销授权。插件不开放 MCP、资源库、远程管理或账号登录。

## 本地开发

在 Windows 的 PowerShell 7 上使用 Go 1.26 或更新版本。运行 `./build.ps1` 构建 Windows 插件和 Linux amd64 中继，压缩包生成在 `dist/`。GitHub 安装直接使用仓库内的 `bin/link-client.exe`。发布客户端改动时，用 `./build.ps1 -ClientOnly` 重新构建并随源码提交。仓库仅分发通用程序，禁止提交中继证书、私钥、凭据、邀请和设备配置。独立 TLS 端口见[部署说明](docs/PLUGIN.md#独立-tls-端口)。

使用 Bun 和已安装的 Magpie 执行完整测试及打包。以下命令假定 Bun 在 PATH 中，也可传入本机 Bun 可执行文件路径。

```powershell
./build.ps1 -Test -BunExe bun -MagpieExe "$env:LOCALAPPDATA\Programs\magpie\magpie.exe"
```

测试在本机回环网络上运行临时中继和两个独立配置的 Magpie，使用模拟模型进行对话。省略 `-MagpieExe` 时跳过该集成测试。双端测试验证路由组和单个模型的授权、使用端原生目录更新、模拟对话和撤销。Go 测试覆盖旧版配对自动恢复、证书续期、更换中继、邀请文件、设置回滚、通道占用、流式输出、取消和断线恢复。测试不会访问生产中继。

在配置好 Go 环境的终端运行以下检查。竞态检测需要启用 CGO 和可用的本机 C 编译器。中继基准在本机回环网络上传送 16 KiB 二进制消息，目录基准用 500 条规则匹配 500 个模型。

```powershell
go test -race -count=1 -timeout=130s ./...
go test -run '^$' -bench 'Benchmark(SharedCatalog|Relay)' -benchmem -count=3 ./client ./internal/broker
```

## 代码入口

| 路径 | 职责 |
|---|---|
| `index.mjs`、`lib/` | 插件启动、子进程通信和页面服务 |
| `page/`、`ui/` | Magpie 页面入口和中文管理界面 |
| `client/` | 设备身份、配对、授权、模型请求转发和 Windows 凭据保护 |
| `relay/`、`internal/broker/` | 云端中继及服务配置示例 |
| `test/` | 页面服务和双网关联调 |
