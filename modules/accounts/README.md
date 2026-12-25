# Ops Hub Accounts（用户管理与订阅收费模块）

独立前后端的可选模块，和 Ops Hub 核心通过 **签名能力凭证契约** 对接：
核心只保留能力执行和通用验签；本模块管理用户、套餐、订阅、订单、兑换码和展示。

- `backend/`：零外部依赖的 Node.js HTTP 服务（Node 20+），自带 JSON 原子存储与 Ed25519 签名。
- `frontend/`：静态 SPA（`index.html` / `app.js` / `styles.css`），由 backend 托管或由 nginx 单独托管，调用 `/api/*`。
- 默认不启用时核心完全不受影响；启用后核心配置 `accounts.enabled=true` + 本模块公钥即可。
- 老的全局 `adminToken` / `mcpToken` / `enrollmentToken` 继续有效；老安装包注册的客户端 `ownerId=null`（系统资产，普通用户看不到）。
- 文档：**[接口文档](docs/api.md)**、**[设计说明](docs/design.md)**（架构、签名凭证契约、支付/订阅、客户端安装、MCP 网关和隐藏真实上游、部署安全）。

## 运行

```bash
cd modules/accounts/backend
node index.js --config ../config.json
```

配置示例：

```json
{
  "host": "127.0.0.1",
  "port": 8788,
  "dataDir": "/opt/ops-accounts/data",
  "frontendDir": "/opt/ops-accounts/frontend",
  "cookieSecure": true,
  "auth": {
    "issuer": "ops-accounts",
    "audience": "ops-hub",
    "sessionTtlSec": 604800,
    "tokenTtlSec": 3600,
    "enrollmentTtlSec": 86400
  },
  "trial": { "days": 7, "planId": "basic" },
  "core": {
    "agentUrl": "wss://mcp.example.com/agent",
    "opsUiUrl": "https://mcp.example.com/ops/",
    "downloadsUrl": "https://mcp.example.com/downloads/",
    "publicBaseUrl": "https://accounts.example.com/accounts/"
  },
  "mcpGateway": {
    "enabled": true,
    "upstreamScheme": "https",
    "upstreamDomain": "mcp.example.com",
    "upstreamIp": "203.0.113.10",
    "upstreamPort": 443,
    "upstreamPath": "/ops/mcp",
    "publicUrl": "https://accounts.example.com/accounts/mcp",
    "keyTtlSec": 0
  },
  "registration": { "enabled": false, "codeTtlSec": 600, "resendCooldownSec": 60, "maxCodesPerHour": 5 },
  "email": {
    "host": "smtp.example.com", "port": 465, "secure": true, "requireTls": false,
    "user": "noreply@example.com", "password": "smtp-password",
    "from": "noreply@example.com", "fromName": ""
  },
  "wechatPay": {
    "appId": "wx-appid", "mchId": "1900000001",
    "apiV3Key": "32-byte-api-v3-key-from-wechat-pay",
    "merchantSerialNo": "merchant-cert-serial",
    "merchantPrivateKey": "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----",
    "platformSerialNo": "platform-cert-serial",
    "platformPublicKey": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----",
    "notifyUrl": "https://accounts.example.com/accounts/api/payments/wechat/notify",
    "apiBase": "https://api.mch.weixin.qq.com"
  },
  "bootstrapAdmin": { "username": "admin", "password": "change-me-strong-password" }
}
```

首次启动会生成：

- `data/keys/private.pem`（0600）、`data/keys/public.pem`
- `data/accounts.json`（用户/套餐/订单/兑换码/设置，0600）
- `data/audit.jsonl`
- 如果未配置 `bootstrapAdmin.password`，会生成随机初始密码写入 `data/bootstrap-admin-password.txt`

## 与核心对接

把 `data/keys/public.pem` 内容放到核心配置：

```json
{
  "accounts": {
    "enabled": true,
    "publicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n",
    "issuer": "ops-accounts",
    "audience": "ops-hub"
  }
}
```

核心获得：

- 新的普通用户能力凭证（`typ=capability`）：只返回 `ownerId=sub` 的客户端，按 capabilities/limits 执行。
- 安装注册凭证（`typ=enrollment`）：Agent 注册时写入 `ownerId`，并在核心侧一次性使用、检查 `maxClients`。
- 原有安装方式使用全局 `enrollmentToken` 时仍写 `ownerId=null`。

## 部署（独立服务）

`deploy/ops-accounts.service` + `deploy/nginx-accounts-location.conf` 是给 仲星/独立服务器用的示例。

- backend 只监听 `127.0.0.1:8788`，由 nginx 暴露 `/accounts/` 路径；
- 前端使用相对路径，经 nginx 去掉 `/accounts/` 前缀后访问 backend；
- 不影响现有站点其它路径。

## 完整功能（商业闭环）

- 用户：管理员创建/编辑/禁用/重置密码；登录支持用户名或邮箱；用户自助改密；邮箱验证码自助注册（默认关闭，可在系统设置开启并配置 SMTP）
- 套餐：基础版/专业版能力与限额；支持新增/修改/删除套餐；每个套餐只有一个时长（按小时填写，24 小时 = 1 天）与价格，可在线修改
- 收费：管理员手动确认订单；兑换码；微信打赏码收款（管理后台上传个人微信收款码；下单时按套餐金额生成带随机小数尾数的专属应付金额，弹窗展示收款码；`wechat_payment` 插件回调 `/accounts/api/payments/reward/notify` 按精确金额匹配订单，HMAC-SHA256 验签）；微信支付 Native 扫码（填入 AppID/商户号/APIv3Key/商户私钥/平台证书后自动启用，回调 `/accounts/api/payments/wechat/notify`）；重复点击订阅复用待支付订单
- 订阅：付费自动开通/顺延；到期自动降级；管理员手动开通/延期；所有开通/变更来源（试用/管理员/订单/微信/兑换码/免费）统一写入订阅记录
- 客户端：下载已写入绑定当前账号配置的专属安装包（Windows/Linux）；或使用一次性签名注册凭证，绑定 `ownerId`，受套餐 `maxClients` 限制；Agent WebSocket 走账号中心网关 `/accounts/agent`
- 独立客户端页面：账号中心自带「我的客户端」页面（客户端列表/详情、升级、远程命令、文件、任务记录），普通用户只看到自己名下的客户端；**不跳转到核心 Ops Hub 面板**
- 客户端安装包下载：配置 `core.adminToken` 后，下载时由核心原站临时生成（写入当前账号 server/token/name/tags）并返回原站 `https://mcp.example.com/downloads/private/...` 直链下载（规避第三方域名下载被 360 拦截）；包内 Agent 连接仍为账号中心 `wss://accounts.example.com/accounts/agent`。未配置时回退账号中心本地打包
- 隐藏真实上游：客户侧 Agent 连接、MCP 网关、客户端控制台默认走账号中心 `/accounts/...`；真实核心域名/IP 只在服务端配置和管理员设置中（安装包下载链接按需使用原站临时直链）
- MCP 接口：账号中心统一网关 `/accounts/mcp`，按用户生成可撤销 MCP Key，Key 跟随订阅到期并可设最长有效期；核心按用户能力过滤工具并只返回本人客户端/任务
- 审计：登录、注册、用户/订单/套餐/设置/MCP Key/安装包/订阅操作写 `audit.jsonl`

## API 概览

完整字段、请求/响应示例与错误码见 **[docs/api.md](docs/api.md)**；架构与流程设计见 **[docs/design.md](docs/design.md)**。

公开：`GET /health`、`GET /api/public-key`、`GET /api/catalog`、`GET /api/plans`、`GET /api/auth/config`、`POST /api/auth/login`、`POST /api/auth/send-register-code`、`POST /api/auth/register`、`GET /api/payments/reward/config`、`GET /api/payments/reward/qr`、`POST /api/payments/reward/notify`、`POST /api/payments/wechat/notify`、`GET /api/downloads/private/:token/:filename`

登录用户：`GET /api/me`、`POST /api/token`、`POST /api/agent-package`、`POST /api/enrollment-token`、`GET /api/subscription-records`、`GET/POST /api/orders`、`GET /api/orders/:id`、`POST /api/orders/:id/sync`、`POST /api/redeem`、`GET/POST /api/mcp-keys`、`POST /api/mcp-keys/:id/revoke`

登录用户客户端控制台：`GET/PATCH/DELETE /api/console/clients*`、`POST /api/console/clients/:id/exec`、`POST /api/console/clients/:id/upgrade`、`GET/POST/DELETE /api/console/clients/:id/files*`、`GET/POST /api/console/jobs*`（账号中心后端注入签名能力凭证转核心 API，核心按 `ownerId`/能力隔离）

网关/代理：`POST/GET/DELETE /accounts/mcp`（MCP Key）、`wss://<账号域名>/accounts/agent`（Agent WebSocket）、`GET /accounts/downloads/*`（安装包代理）、`/api/console/*`（客户端页面 API 代理）；旧 `/accounts/ops*` 入口不再代理核心面板，回落到账号中心

管理员：`/api/admin/users*`、`/api/admin/orders*`、`/api/admin/subscription-records`、`/api/admin/plans*`、`/api/admin/redemption-codes*`、`/api/admin/settings`、`/api/admin/test-email`、`/api/admin/audit`

## 测试

```bash
cd modules/accounts/backend && node --test test/*.test.js
```
