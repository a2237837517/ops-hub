# Ops Hub

一个自托管的远程客户端管理与 **MCP Server**：在 Windows / Linux 机器上安装 Agent，通过反向 WebSocket 接入 Hub，让网页或 AI（Claude、OpenCode 等支持 MCP 的客户端）远程执行命令、读写文件和管理任务。

Agent 只主动出站连接，不需要公网 IP、端口映射、VPN 或 SSH；适合个人电脑、服务器和内部设备的日常运维。

## 在线托管版

项目源码开放；不想自己部署可以直接使用在线托管版：

**👉 https://accounts.example.com/accounts/**

注册登录后可以下载绑定自己账号的专属客户端、选择套餐订阅，并生成 MCP Key 接入 AI。在线托管服务为付费订阅，用于支持项目持续维护。

如果这个项目对你有帮助，也欢迎扫码赞赏支持作者：

<img src="assets/sponsor.png" alt="赞赏码" width="220" />

## 主要功能

- **远程命令**：向客户端执行命令，支持 cmd / PowerShell / bash / sh，输出可分段读取、取消和断线重连恢复
- **文件操作**：列目录、读文件、写文件、删除、搜索、tail 日志，支持分块上传下载与 SHA-256 校验
- **MCP 接入 AI**：内置 Streamable HTTP MCP Server，AI 可直接调用客户端工具；支持 MCP Key 和按用户隔离
- **客户端管理**：查看在线状态、系统信息、IP、版本，支持专属安装包、重命名、远程升级和封禁管理
- **网络能力**：客户端代理、端口转发、SOCKS5 代理和 Clash 订阅
- **安全控制**：每个客户端独立 Token、机器指纹冲突保护、危险命令确认、审计日志；普通用户只能看到自己名下的客户端
- **账号与计费模块**（可选）：独立账号中心，支持邮箱注册、套餐订阅、微信打赏码/微信支付、兑换码、MCP Key 管理

## 快速开始

要求：Node.js >= 20。

```bash
git clone https://github.com/a2237837517/ops-hub.git
cd ops-hub
npm install
cp config.example.json config.local.json
# 修改 config.local.json 里的三个 token（enrollmentToken / mcpToken / adminToken）
node index.js serve
```

打开 `http://127.0.0.1:7100`，用 `adminToken` 登录，在顶部下载客户端安装包。

构建 Agent 安装包需要 Go（Windows 构建固定使用 Go 1.20.14，兼容 Windows 7 / Server 2008 R2）：

```bash
./scripts/build-agent.sh
./scripts/package-agent.sh
```

Agent 安装：

- **Windows**：解压 → 确认 `config.json` → 右键 `install.bat` 以管理员身份运行
- **Linux**：解压 → `cp config.example.json config.json` 并填写配置 → `sudo ./install-linux.sh`

## 文档

- [部署说明](docs/deploy.md)
- [MCPHub 接入](docs/deploy-mcphub.md)
- [独立部署](docs/deploy-standalone.md)
- [协议说明](docs/protocol.md)
- [安全说明](docs/security.md)
- [账号中心模块](modules/accounts/README.md)
- [账号中心 API](modules/accounts/docs/api.md)

## 合法使用声明

本项目用于管理**你拥有或已获得明确授权的机器**。严禁用于未授权的访问、监控、破坏或其他违法用途。使用本项目产生的一切后果由使用者自行承担；软件按“现状”提供，不附带任何担保。详见 [LICENSE](LICENSE)。

## 作者

**jijiawei**

- GitHub: [@a2237837517](https://github.com/a2237837517)
- Repository: [https://github.com/a2237837517/ops-hub](https://github.com/a2237837517/ops-hub)

## License

**Non-Commercial Source-Available License 1.0** — 详见 [LICENSE](LICENSE)。未经作者书面许可，禁止商业用途。
