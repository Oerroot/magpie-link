# Magpie 设备互联

让家里的 Magpie 使用公司电脑已经配置的模型。供应商账号和专用网关密钥留在公司电脑，家里通过原生 Remote Magpie 选模型。两台电脑主动连接自建中继。

本项目在 [blankPen/magpie-link](https://github.com/blankPen/magpie-link/tree/d3a54256afefe90b6285d8174d8d454cad89ded1) 的基础上开发，沿用 MIT 许可。插件 ID 为 `oerroot-magpie-link`。此版使用独立的配对协议、端口和设备存储，需同时使用本版插件和中继。请停用旧版共享，检查并撤销不再使用的旧密钥。

## 使用

支持两台 Windows x64 电脑一对一连接。公司电脑需保持在线并运行 Magpie。两端使用同一版 Windows 压缩包。直接从 GitHub 安装源码缺少通信程序，使用自签名中继时还缺少配套证书。

1. 在服务器上部署中继，准备 WSS 地址和中继接入凭据。见 [安装和运维](docs/PLUGIN.md)。
2. 在两台电脑分别解压 Windows 包，在 Magpie 插件页添加解压后的 `oerroot-magpie-link` 文件夹。Magpie 会提示包内含 Windows 通信组件，请核对来源后确认安装。若使用命令行，在解压位置运行 `magpie plugin add ./oerroot-magpie-link`。
3. 公司电脑打开「设备互联」，填写地址和中继接入凭据，勾选需要的路由组或供应商模型，设置每日上限，生成邀请。用私密方式将邀请带回家。
4. 在家粘贴邀请或导入文件，点击「连接公司电脑」。配对后在 Magpie 的 Agent 页选择「公司电脑」下的模型，公司端允许查看额度时，可在「用量」中查看供应商支持的额度信息。邀请用完后清除剪贴板和配对文件。

只希望由公司电脑统一分配模型时，仅勾选路由组。单独勾选供应商模型后，家庭端可以直接指定这个模型。勾选当前全部项目与打开「共享全部模型」有区别，后者还会授权未来新增的模型。详见[共享设置和更新](docs/PLUGIN.md#两台电脑)。

共享请求会经过公司电脑和实际模型供应商。请仅使用允许远程访问的账号与数据。公司端可以暂停连接或撤销授权。插件不开放 MCP、资源库、远程管理或账号登录。

## 本地开发

在 Windows 的 PowerShell 7 上使用 Go 1.26 或更新版本。运行 `./build.ps1` 构建 Windows 插件和 Linux amd64 中继，压缩包生成在 `dist/`。请分发构建出的安装包，直接克隆的源码不含客户端程序。需要独立 TLS 端口和自签名证书时，参见[专用包构建及部署](docs/PLUGIN.md#独立-tls-端口)。

使用 Bun 和已安装的 Magpie 执行完整测试及打包。以下命令假定 Bun 在 PATH 中，也可传入本机 Bun 可执行文件路径。

```powershell
./build.ps1 -Test -BunExe bun -MagpieExe "$env:LOCALAPPDATA\Programs\magpie\magpie.exe"
```

测试在本机回环网络上运行临时中继和两个独立配置的 Magpie，使用模拟模型进行对话。省略 `-MagpieExe` 时跳过该集成测试。双端测试验证路由组和单个模型的授权、家庭端原生目录更新、模拟对话和撤销。Go 测试覆盖邀请文件、设置回滚、通道占用、流式输出、取消和断线恢复。测试不会访问生产中继。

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
