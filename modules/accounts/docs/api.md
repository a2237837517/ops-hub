# Ops Hub 账号中心接口文档

适用代码：`modules/accounts/backend`（零外部依赖 Node 20+ 服务）、`modules/accounts/frontend`。
线上默认通过 `https://<账号中心域名>/accounts/` 暴露（nginx 去掉 `/accounts/` 前缀后转发到 `127.0.0.1:8788/`）。

- [1. 通用约定](#1-通用约定)
- [2. 公开接口](#2-公开接口)
- [3. 登录用户接口](#3-登录用户接口)
- [4. 管理员接口](#4-管理员接口)
- [5. 客户端网关与静态路径](#5-客户端网关与静态路径)
- [6. 与核心的签名凭证契约](#6-与核心的签名凭证契约)
- [7. 数据模型](#7-数据模型)
- [8. 错误码与状态码](#8-错误码与状态码)

## 1. 通用约定

### 1.1 前缀与格式

- 后端接口路径：`/api/...`
- 线上对外地址：`https://<域名>/accounts/api/...`（或 `https://accounts.example.com/accounts/api/...`）
- 请求和响应默认 `Content-Type: application/json; charset=utf-8`
- 金额单位统一为 **分**（`priceCents`、`amountCents`），前端显示时换算成元
- 时间统一为 ISO 8601 字符串（UTC，例如 `2027-01-23T13:03:47.000Z`）或 JWT 中的秒级时间戳
- 成功响应通常包含 `success: true`；错误响应格式：

```json
{
  "success": false,
  "message": "人类可读错误信息",
  "code": "可选机器码"
}
```

### 1.2 认证方式

| 方式 | 使用位置 | 说明 |
|---|---|---|
| 登录会话 | `Authorization: Bearer <token>` 或 Cookie `ops_accounts_session` | 登录/注册/改密后返回的会话 `token`；默认有效期 7 天 |
| 管理员会话 | 同上，且 `user.role === "admin"` | `/api/admin/*` 要求管理员；管理员也自动拥有全部能力 |
| MCP Key | `Authorization: Bearer opsmcp_...` 或 `?key=opsmcp_...` | 仅用于 `/accounts/mcp` 网关；按前缀 `opsmcp_` 校验，可撤销/有有效期 |
| 签名能力凭证（capability） | 核心 Ops Hub API / MCP | Ed25519 compact JWT，由账号中心签发，核心验签后按 `ownerId` 与能力执行 |
| 签名安装凭证（enrollment） | Agent WebSocket `hello.enrollmentToken` | Ed25519 compact JWT，一次性 `jti`，绑定 `ownerId` 和 `maxClients` |

登录态获取优先级：`Authorization: Bearer` 优先于 Cookie。登录失败连续超过限制（同一 IP+用户名 5 分钟内 12 次）返回 `429 RATE_LIMITED`。

### 1.3 CORS 与 Cookie

- 前端与接口同源部署（`/accounts/` 下），不依赖跨域 CORS；
- `cookieSecure=true` 时 Cookie 带 `Secure`；反向代理 `X-Forwarded-Proto: https` 也会让 Cookie 带 `Secure`。

## 2. 公开接口

以下接口不需要登录态（除特别标注外）。

### 2.1 `GET /health`

健康检查。

```json
{
  "ok": true,
  "service": "ops-accounts",
  "version": "0.1.0",
  "time": "2026-12-24T13:17:40.401Z"
}
```

### 2.2 `GET /api/public-key`

返回账号中心 Ed25519 公钥和签发者信息，供核心配置验签。

```json
{
  "success": true,
  "publicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n",
  "issuer": "ops-accounts",
  "audience": "ops-hub"
}
```

### 2.3 `GET /api/catalog`

返回能力目录、对外核心地址、试用设置和微信支付是否可用。

```json
{
  "success": true,
  "capabilities": [
    { "id": "mcp.invoke", "name": "MCP 接口调用", "description": "通过 MCP 协议调用远程运维工具", "group": "基础" }
  ],
  "core": {
    "agentUrl": "wss://accounts.example.com/accounts/agent",
    "downloadsUrl": "https://accounts.example.com/accounts/downloads/"
  },
  "settings": { "trialDays": 7, "trialPlanId": "basic" },
  "payment": { "wechatPayConfigured": false }
}
```

> 客户侧响应中的 `core.*` 永远是账号中心公开地址，不会出现真实核心域名/IP。

### 2.4 `GET /api/plans`

返回已启用套餐列表（含时长价格）、能力目录、对外核心地址和支付可用状态。

```json
{
  "success": true,
  "plans": [
    {
      "id": "pro",
      "name": "专业版",
      "description": "多客户端、文件传输、持久会话与高级能力",
      "capabilities": ["client.list", "client.info", "client.manage", "agent.install", "terminal.exec", "file.read", "file.write", "job.manage", "mcp.invoke", "terminal.session", "file.transfer", "orchestration.run"],
      "limits": { "maxClients": 5, "maxConcurrentJobs": 5 },
      "durationHours": 24,
      "durationLabel": "24 小时（1 天）",
      "priceCents": 500,
      "enabled": true
    }
  ],
  "capabilities": [],
  "core": { "agentUrl": "wss://accounts.example.com/accounts/agent", "downloadsUrl": "https://accounts.example.com/accounts/downloads/" },
  "settings": { "trialDays": 7, "trialPlanId": "basic" },
  "payment": { "wechatPayConfigured": false }
}
```

### 2.5 `GET /api/auth/config`

登录页用的公开开关。

```json
{
  "success": true,
  "registrationEnabled": false,
  "emailConfigured": false,
  "wechatPayConfigured": false,
  "trialDays": 7
}
```

- `registrationEnabled` 默认 `false`；
- `emailConfigured` 要求 SMTP `host` 和 `from` 非空；
- `wechatPayConfigured` 要求 `appId`、`mchId`、32 字节 `apiV3Key`、`merchantSerialNo`、`merchantPrivateKey`、`notifyUrl`、`platformPublicKey` 全部非空。

### 2.6 `POST /api/auth/login`

支持 **用户名或邮箱** 登录。

请求：

```json
{ "username": "demo 或 demo@example.com", "password": "Demo-Password" }
```

响应（同时设置 HttpOnly Cookie）：

```json
{
  "success": true,
  "token": "会话 token",
  "expiresAt": "2027-01-01T00:00:00.000Z",
  "user": {
    "id": "usr_xxx",
    "username": "demo",
    "email": "demo@example.com",
    "displayName": "体验用户",
    "role": "user",
    "status": "active",
    "createdAt": "...",
    "updatedAt": "...",
    "trialPlanId": "basic",
    "trialEndsAt": "...",
    "subscription": null,
    "entitlement": { "kind": "trial", "active": true, "planId": "basic", "planName": "基础版（试用）", "expiresAt": "...", "expiresAtSec": 1234567890, "daysLeft": 7, "limits": {}, "capabilities": [], "capabilityDetails": [], "isTrial": true }
  },
  "entitlement": { "kind": "trial", "active": true, "planId": "basic", "planName": "基础版（试用）", "expiresAt": "...", "expiresAtSec": 1234567890, "daysLeft": 7, "limits": {}, "capabilities": [], "capabilityDetails": [], "isTrial": true }
}
```

错误：`401 INVALID_CREDENTIALS`、`403 USER_DISABLED`（密码正确但账号已被封禁/禁用）、`429 RATE_LIMITED`；密码错误时仍统一返回 `401 INVALID_CREDENTIALS`。

### 2.7 `POST /api/auth/send-register-code`

请求：

```json
{ "email": "new@example.com" }
```

响应：

```json
{ "success": true, "cooldownSec": 60, "expiresInSec": 600, "message": "验证码已发送，请查收邮箱" }
```

约束：

- 注册未开启 → `403 REGISTRATION_DISABLED`；
- 邮箱已注册 → `409`；
- SMTP 未配置 → `503 EMAIL_NOT_CONFIGURED`；
- 同一邮箱重发冷却（默认 60 秒）和每小时上限（默认 5 次）→ `429 RATE_LIMITED`；
- 验证码 6 位数字，默认 10 分钟有效；错误尝试达到 6 次后需重新获取。

### 2.8 `POST /api/auth/register`

请求：

```json
{
  "email": "new@example.com",
  "code": "123456",
  "password": "NewPass123!",
  "confirmPassword": "NewPass123!"
}
```

响应与登录一致（含 `token`、`user`、`entitlement`），并自动创建试用订阅记录。用户名自动等于邮箱（小写），显示名默认同邮箱；不再单独接收用户名或显示名。

错误：注册关闭 `403`、验证码错误/过期 `400`、两次密码不一致 `400 PASSWORD_MISMATCH`、邮箱重复 `409`、密码少于 8 位 `400`。

### 2.9 `POST /api/auth/logout`

删除当前会话并清除 Cookie，返回 `{ "success": true }`。

### 2.10 `POST /api/payments/wechat/notify`

微信支付 APIv3 回调地址（默认 `https://accounts.example.com/accounts/api/payments/wechat/notify`）。

- 由微信服务器调用，无需登录；
- 必须带 `Wechatpay-Timestamp`、`Wechatpay-Nonce`、`Wechatpay-Signature`、`Wechatpay-Serial` 请求头；
- 请求体为微信支付回调 JSON；服务端使用平台公钥/证书验签，AES-256-GCM 解密 `resource`，校验 `mchid`、`appid`、`amount.total` 与订单金额一致；
- 成功返回 `{ "code": "SUCCESS", "message": "成功" }`；失败返回状态码 401/400/404 等和 `{ "code": "FAIL", "message": "..." }`；
- 同一订单重复回调幂等，不会重复延长订阅；
- 非 `TRANSACTION.SUCCESS` 或非 `SUCCESS` 交易状态会忽略。

### 2.11 `GET /api/downloads/private/:token/:filename`

下载用户专属安装包（无需登录，凭链接内随机 token 访问）。

- `token` 为 16–100 位 `[A-Za-z0-9_-]`；
- 响应 `200`，`Content-Type` 为 `application/zip` 或 `application/gzip`，带 `Content-Disposition: attachment`；
- 链接不存在、文件名不匹配、安装包过期 → `404 { "success": false, "message": "下载链接不存在或已过期" }`；
- 默认 24 小时有效（受 `enrollmentTtlSec` 和订阅到期时间约束）；
- 支持 `HEAD`。

## 3. 登录用户接口

在 `/api/...` 路径下，需带登录会话 `Authorization: Bearer <token>` 或 Cookie（特殊标注除外）。

### 3.1 `GET /api/me`

返回当前用户、权益、试用设置、对外核心地址、公开认证开关和 MCP 网关地址。

```json
{
  "success": true,
  "user": { "id": "usr_xxx", "username": "demo", "role": "user", "status": "active", "entitlement": {} },
  "entitlement": { "kind": "paid", "active": true, "planId": "pro", "planName": "专业版", "expiresAt": "...", "expiresAtSec": 1800000000, "daysLeft": 30, "limits": { "maxClients": 5, "maxConcurrentJobs": 5 }, "capabilities": ["mcp.invoke"], "capabilityDetails": [], "isTrial": false },
  "settings": { "trialDays": 7, "trialPlanId": "basic", "tokenTtlSec": 3600, "enrollmentTtlSec": 86400 },
  "core": { "agentUrl": "wss://accounts.example.com/accounts/agent", "downloadsUrl": "https://accounts.example.com/accounts/downloads/" },
  "authConfig": { "registrationEnabled": false, "emailConfigured": false, "wechatPayConfigured": false, "trialDays": 7 },
  "mcpGatewayUrl": "https://accounts.example.com/accounts/mcp"
}
```

### 3.2 `POST /api/auth/change-password`

请求：

```json
{ "currentPassword": "OldPass123!", "newPassword": "NewPass123!" }
```

响应：

```json
{ "success": true, "token": "新会话 token（旧会话已失效）", "expiresAt": "...", "user": { ... } }
```

新密码至少 8 位、最多 128 位；当前密码错误返回 `400`。

### 3.3 `POST /api/token`

签发短期能力凭证（capability token），供高级 API 调用或客户端控制台后端使用；不返回/不跳转任何核心 Ops Hub 面板地址。

请求体可为空 `{}`。

响应：

```json
{
  "success": true,
  "token": "eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9...",
  "expiresAt": "2026-12-24T14:00:00.000Z",
  "expiresAtSec": 1800000000,
  "entitlement": { "kind": "paid", "active": true, "planId": "pro", "planName": "专业版", "capabilities": ["..."], "limits": { "maxClients": 5, "maxConcurrentJobs": 5 } }
}
```

说明：

- 有效期默认 `tokenTtlSec`（默认 3600 秒），且会被订阅到期时间截断；
- 已过期用户仍会拿到一个短时（60 秒）空能力 token，但核心会拒绝所有能力调用；
- 管理员 token 拥有目录内全部能力，`limits` 为空；
- 客户侧不再提供 Ops Hub 面板登录链接；用户操作客户端统一使用账号中心自带的「我的客户端」页面。

### 3.4 `POST /api/agent-package`

生成 **已写入当前账号 config.json** 的专属客户端安装包，返回一次性下载链接。

请求：

```json
{ "os": "windows", "arch": "amd64" }
```

支持组合：

| os | arch | 源文件 | 输出文件名 |
|---|---|---|---|
| `windows` | `amd64` | `ops-agent-windows-amd64.zip` | `ops-agent-windows-amd64-configured.zip` |
| `windows` | `386` | `ops-agent-windows-386.zip` | `ops-agent-windows-386-configured.zip` |
| `linux` | `amd64` | `ops-agent-linux-amd64.tar.gz` | `ops-agent-linux-amd64-configured.tar.gz` |
| `linux` | `arm64` | `ops-agent-linux-arm64.tar.gz` | `ops-agent-linux-arm64-configured.tar.gz` |
| `linux` | `386` | `ops-agent-linux-386.tar.gz` | `ops-agent-linux-386-configured.tar.gz` |

响应：

```json
{
  "success": true,
  "package": {
    "os": "linux",
    "arch": "amd64",
    "filename": "ops-agent-linux-amd64-configured.tar.gz",
    "size": 3066912,
    "sha256": "……64位十六进制……",
    "downloadPath": "api/downloads/private/<随机token>/ops-agent-linux-amd64-configured.tar.gz",
    "downloadUrl": "https://mcp.example.com/downloads/private/<随机token>/ops-agent-linux-amd64-configured.tar.gz",
    "source": "original-site",
    "expiresAt": "2026-12-26T01:13:33.000Z",
    "ownerId": "usr_xxx",
    "name": "demo",
    "tags": ["user:demo"],
    "note": "安装包已由原站临时生成并从原站私有地址直接下载；包内 config.json 已绑定当前账号。下载链接等同于接入凭据，请勿公开转发。"
  }
}
```

包内 `config.json` 关键字段：

```json
{
  "server": "wss://accounts.example.com/accounts/agent",
  "enrollmentToken": "<Ed25519 签名的一次性安装凭证>",
  "agentToken": "",
  "clientId": "",
  "name": "demo",
  "tags": ["user:demo"],
  "allowedRoots": [],
  "heartbeatIntervalSec": 15,
  "allowPublicTargets": true,
  "disableRemoteUpgrade": false
}
```

说明：

- 每次调用会生成一个 **新的** 一次性 `enrollment` token，因此每装一台机器需要重新下载一次；
- 受当前权益 `agent.install` 和 `maxClients` 限制；
- 配置 `core.adminToken` 后，账号中心调用核心原站 `POST /api/accounts/agent-package`（线上经 `/ops/api/accounts/agent-package`），由原站在临时目录写入当前账号配置并打包，返回原站 `downloadUrl`（`https://mcp.example.com/downloads/private/...`）供浏览器直接下载；不会把用户真实注册令牌/上游地址泄露到账号中心临时目录，其他接口仍统一走账号域名。未配置 `core.adminToken` 时回退本地缓存打包，`downloadPath` 为账号中心相对地址。
- 安装包内 `server` 仍为账号中心 `wss://accounts.example.com/accounts/agent`，`enrollmentToken` 为绑定当前用户 `sub`/`ownerId` 的一次性 Ed25519 token；`name`/`tags` 为当前用户名与 `user:<用户名>`。源文件拉取失败返回 `502 PACKAGE_SOURCE_FETCH_FAILED`，原站打包失败 `502 ORIGINAL_SITE_PACKAGE_FAILED`，打包失败 `500 PACKAGE_BUILD_FAILED`，平台不支持 `400 UNSUPPORTED_PACKAGE_TARGET`。

### 3.5 `POST /api/enrollment-token`

仅返回手动配置用的 `config.json` 片段和安装凭证（不生成完整安装包）。

响应：

```json
{
  "success": true,
  "token": "eyJ...",
  "expiresAt": "2026-12-26T01:13:33.000Z",
  "expiresAtSec": 1800000000,
  "maxClients": 5,
  "ownerId": "usr_xxx",
  "agentUrl": "wss://accounts.example.com/accounts/agent",
  "downloadsUrl": "https://accounts.example.com/accounts/downloads/",
  "agentConfig": {
    "server": "wss://accounts.example.com/accounts/agent",
    "enrollmentToken": "eyJ...",
    "name": "demo",
    "tags": ["user:demo"],
    "allowedRoots": []
  },
  "note": "把这段 config.json 放到客户端安装目录后安装；该凭证一次性有效，绑定当前账号。"
}
```

### 3.6 `GET /api/mcp-keys`

列出当前用户 MCP Key（不返回明文 Key）。

```json
{
  "success": true,
  "gatewayUrl": "https://accounts.example.com/accounts/mcp",
  "mcpEnabled": true,
  "capabilityGranted": true,
  "keys": [
    {
      "id": "mcpkey_xxx",
      "keyPrefix": "opsmcp_AbCdEfGh",
      "label": "我的电脑",
      "createdAt": "2026-12-24T13:00:00.000Z",
      "lastUsedAt": "2026-12-24T13:30:00.000Z",
      "expiresAt": null,
      "revokedAt": null,
      "active": true
    }
  ]
}
```

- `mcpEnabled`：管理员是否启用 MCP 网关；
- `capabilityGranted`：当前权益是否包含 `mcp.invoke`；
- `expiresAt=null` 表示跟随订阅到期；`active` 同时检查撤销、Key 自身有效期与当前权益/订阅。

### 3.7 `POST /api/mcp-keys`

请求：

```json
{ "label": "办公室电脑" }
```

响应（**明文 `key` 只返回这一次**）：

```json
{
  "success": true,
  "key": "opsmcp_...",
  "record": { "id": "mcpkey_xxx", "keyPrefix": "opsmcp_AbCdEfGh", "label": "办公室电脑", "createdAt": "...", "lastUsedAt": null, "expiresAt": null, "revokedAt": null, "active": true },
  "gatewayUrl": "https://accounts.example.com/accounts/mcp",
  "mcpConfig": {
    "mcpServers": {
      "ops-hub": {
        "type": "http",
        "url": "https://accounts.example.com/accounts/mcp",
        "headers": { "Authorization": "Bearer opsmcp_..." }
      }
    }
  },
  "urlWithKey": "https://accounts.example.com/accounts/mcp?key=opsmcp_...",
  "message": "MCP Key 只显示这一次，请立即保存；不需要时可在列表中撤销。"
}
```

需要当前权益包含 `mcp.invoke`，否则 `403 CAPABILITY_REQUIRED`。Key 最长有效期由系统设置 `mcpGateway.keyTtlSec` 控制（0 = 跟随订阅）。

### 3.8 `POST /api/mcp-keys/:id/revoke`

撤销当前用户自己的 MCP Key，幂等。响应 `{ "success": true, "record": { ... } }`；他人 Key 返回 `404`。

### 3.9 `GET /api/subscription-records`

返回当前用户的全部订阅/开通变更记录，按时间倒序。字段见 [数据模型 / SubscriptionRecord](#72-subscriptionrecord)。

响应：`{ "success": true, "records": [ ... ] }`。

### 3.10 `GET /api/orders`

返回当前用户订单列表，按创建时间倒序。响应：`{ "success": true, "orders": [ ... ] }`。

### 3.11 `POST /api/orders`

创建订阅订单；套餐只有一个时长（按小时存储），**相同用户 + 同套餐 + 同金额的待支付订单会复用，不重复创建**。

请求：

```json
{ "planId": "pro", "paymentMethod": "auto" }
```

- `paymentMethod` 可选：`auto`（默认）或 `manual`；
- 微信支付已配置且金额 > 0 且未强制 `manual` 时，自动创建微信 Native 预支付并返回 `wechatCodeUrl`；
- 未配置微信支付或金额为 0 时走手动订单（金额 0 会自动标记已支付并开通）。

响应：

```json
{
  "success": true,
  "reused": false,
  "order": {
    "id": "ord_xxx",
    "userId": "usr_xxx",
    "username": "demo",
    "planId": "pro",
    "planName": "专业版",
    "durationId": "24h",
    "durationLabel": "24 小时（1 天）",
    "durationHours": 24,
    "days": 1,
    "amountCents": 500,
    "currency": "CNY",
    "status": "pending",
    "createdAt": "2026-12-24T13:00:00.000Z",
    "paidAt": null,
    "paidBy": null,
    "cancelledAt": null,
    "paymentMethod": "wechat",
    "wechatCodeUrl": "weixin://wxpay/bizpayurl?pr=...",
    "wechatPrepayAt": "2026-12-24T13:00:01.000Z",
    "transactionId": null,
    "paymentError": null,
    "note": ""
  },
  "message": "请使用微信扫描二维码完成支付，支付成功后自动开通。"
}
```

订单去重/复用规则：

- 同一用户、同一套餐、同一金额、同一支付方式已有 `pending` 订单时，返回已有订单并设置 `reused: true`；
- 微信支付订单预支付码在 110 分钟内复用；预支付正在并发创建时等待同一 promise，共享同一个支付码；
- 微信支付码过期/失效，或支付方式变更（例如刚启用/停用微信支付）时，自动关闭旧待支付单（`status=cancelled`，记录 `order.auto_cancel` 审计）后创建新单；
- 历史遗留的重复待支付单在下次点击时只保留最新可用一笔，其余自动关闭。

错误：套餐不存在或已停用 `400`，微信预支付失败 `502 WECHAT_CREATE_FAILED`（订单被标记为 `failed` 并写入 `paymentError`）。

### 3.12 `GET /api/orders/:id`

查询自己的订单详情，响应 `{ "success": true, "order": { ... } }`；他人订单返回 `404`。

### 3.13 `POST /api/orders/:id/sync`

主动向微信支付查询当前订单状态（兜底回调丢失）。

请求体 `{}`。

响应：

```json
{
  "success": true,
  "order": { "id": "ord_xxx", "status": "paid", "paymentMethod": "wechat", "transactionId": "4200..." },
  "paid": true,
  "alreadyPaid": false,
  "tradeState": "SUCCESS"
}
```

未支付时返回 `{ "success": true, "order": {...}, "paid": false, "tradeState": "NOTPAY" }`；未配置微信支付 `503 WECHAT_NOT_CONFIGURED`；非微信订单 `400`；金额不一致 `400`。

### 3.14 `POST /api/redeem`

请求：

```json
{ "code": "OPS-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" }
```

响应：

```json
{
  "success": true,
  "record": { "id": "code_xxx", "codePrefix": "OPS-XXXXXXXX", "planId": "pro", "hours": 24, "days": 1, "durationLabel": "24 小时（1 天）", "usedCount": 1, "maxUses": 10, "usedBy": ["usr_xxx"], "expiresAt": null, "note": "" },
  "entitlement": { "kind": "paid", "active": true, "planId": "pro", "planName": "专业版" },
  "user": { ... }
}
```

兑换码校验：不存在 `404`；已作废/过期/用完/本人已使用过 `400`；兑换成功写入来源为 `redeem` 的订阅记录。

## 4. 管理员接口

以下都需要管理员登录态；非管理员返回 `403 { "success": false, "message": "需要管理员权限", "code": "ADMIN_REQUIRED" }`。

### 4.1 用户管理

| 方法 | 路径 | 请求体 | 响应/说明 |
|---|---|---|---|
| GET | `/api/admin/users` | - | `{ success, users: [PublicUser] }` |
| POST | `/api/admin/users` | `{ username?, password?, displayName?, email?, role?: "admin"\|"user", trialDays? }` | `{ success, user, initialPassword }`；`username` 留空时默认等于 `email`；`password` 为空时自动生成 14 位初始密码并返回 `initialPassword`；新用户默认带套餐试用 |
| PATCH | `/api/admin/users/:id` | `{ displayName?, email?, role?, status? }` | `{ success, user }`；`status` 为 `active`/`disabled`；禁用会清空会话；不能取消/禁用自己 |
| POST | `/api/admin/users/:id/reset-password` | `{ password? }` | `{ success, user, initialPassword }`；留空自动生成；会清空该用户会话；密码至少 8 位 |
| POST | `/api/admin/users/:id/grant` | `{ planId, hours, note? }` | `{ success, user }`；管理员手动开通/延期，写来源 `admin` 的订阅记录与审计日志；`hours` 为 1–87600 的整数小时（24 = 1 天；旧参数 `days` 仍兼容） |
| POST | `/api/admin/users/:id/subscription/adjust` | `{ mode: "paid"\|"trial", planId?, expiresAt, note? }` | `{ success, user }`；按 ISO 时间精确修改付费订阅或试用到期时间；`paid` 模式可同时指定/切换套餐；写 `adjust` 订阅记录与 `admin.subscription.adjust` 审计；管理员账号拒绝 |
| POST | `/api/admin/users/:id/subscription/clear` | `{ note? }` | `{ success, user }`；清空付费订阅并同时把试用置为过期（立即无权益）；写 `adjust` 订阅记录与 `admin.subscription.clear` 审计；管理员账号拒绝 |

### 4.2 订单与订阅记录

| 方法 | 路径 | 请求体/查询 | 响应/说明 |
|---|---|---|---|
| GET | `/api/admin/orders` | `?status=&userId=` | `{ success, orders: [Order] }`，可按状态和用户过滤 |
| POST | `/api/admin/orders/:id/pay` | `{ note? }` | `{ success, order, alreadyPaid }`；标记已支付并开通/顺延订阅；重复调用幂等返回 `alreadyPaid: true`；已取消/退款订单拒绝 |
| POST | `/api/admin/orders/:id/cancel` | `{ note? }` | `{ success, order }`；仅 `pending`/`failed` 可取消 |
| POST | `/api/admin/orders/:id/refund` | `{ note?, deductHours? }` | `{ success, order, alreadyRefunded, deductedHours, deductSkipped? }`；仅 `paid` 可退款/撤销，状态改 `refunded`；`deductHours` 默认 `true`，从当前同套餐有效订阅中扣回订单对应小时数（不足则直接到期），并写 `refund` 订阅记录与 `order.refunded` 审计；打赏码/线下订单需管理员先人工退款；重复调用幂等 |
| POST | `/api/admin/orders/:id/sync` | `{}` | `{ success, order, paid, alreadyPaid, tradeState }`；管理员替任意微信订单主动查单 |
| GET | `/api/admin/subscription-records` | `?userId=` | `{ success, records: [SubscriptionRecord] }`，最多返回最近 500 条 |
| POST | `/api/admin/test-email` | `{ to }` | `{ success, message }`；SMTP 未配置返回 `503 EMAIL_NOT_CONFIGURED`；邮箱格式错误 `400` |

### 4.3 套餐与兑换码

| 方法 | 路径 | 请求体/查询 | 说明 |
|---|---|---|---|
| GET | `/api/admin/plans` | - | 返回所有套餐（含停用）、`capabilities` 目录 |
| POST | `/api/admin/plans` | 见下 | 新增套餐并返回 `{ success, plan }` |
| PUT | `/api/admin/plans/:id` | 见下 | 更新套餐并返回 `{ success, plan }` |
| DELETE | `/api/admin/plans/:id` | - | 删除未被使用/待支付订单/未使用兑换码/试用套餐占用的套餐，返回 `{ success, id }` |
| GET | `/api/admin/redemption-codes` | - | `{ success, codes: [PublicCode] }` |
| POST | `/api/admin/redemption-codes` | 见下 | `{ success, code, record }`；`code` 仅创建设置返回，存储只保存 hash |

`POST /api/admin/plans` 新增套餐；`PUT /api/admin/plans/:id` 可更新任意字段。每个套餐只有一个时长：

```json
{
  "name": "小时版",
  "description": "...",
  "enabled": true,
  "capabilities": ["client.list", "mcp.invoke"],
  "limits": { "maxClients": 5, "maxConcurrentJobs": 5 },
  "durationHours": 24,
  "priceCents": 500
}
```

- `durationHours` 为 1–87600 的整数小时（24 = 1 天），返回会附带 `durationLabel`（如 `24 小时（1 天）`）；
- `priceCents` 为非负整数（分）；
- `capabilities` 必须是能力目录中的 ID；
- `limits` 仅接受 `maxClients`、`maxConcurrentJobs`，非负整数；
- 不再支持旧的 `durations` 数组，传入返回 `400`。

`POST /api/admin/redemption-codes` 请求：

```json
{
  "planId": "pro",
  "maxUses": 10,
  "expiresInDays": 30,
  "note": "活动赠送"
}
```

兑换码直接使用所选套餐的唯一时长（`durationHours`）；`maxUses` 1–10000（默认 1）；`expiresInDays` 可选（不填永不过期）。兑换码格式 `OPS-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`，大小写不敏感。

### 4.4 系统设置

#### `GET /api/admin/settings`

返回完整设置（密钥字段脱敏为空字符串，并给出 `has*` 标记）：

```json
{
  "success": true,
  "settings": {
    "trialDays": 7,
    "trialPlanId": "basic",
    "tokenTtlSec": 3600,
    "sessionTtlSec": 604800,
    "enrollmentTtlSec": 86400,
    "registration": { "enabled": false, "codeTtlSec": 600, "resendCooldownSec": 60, "maxCodesPerHour": 5 },
    "email": { "host": "", "port": 465, "secure": true, "requireTls": false, "user": "", "password": "", "from": "", "fromName": "", "hasPassword": false },
    "wechatPay": { "appId": "", "mchId": "", "apiV3Key": "", "merchantSerialNo": "", "merchantPrivateKey": "", "platformSerialNo": "", "platformPublicKey": "", "notifyUrl": "https://accounts.example.com/accounts/api/payments/wechat/notify", "apiBase": "https://api.mch.weixin.qq.com", "hasApiV3Key": false, "hasMerchantPrivateKey": false, "hasPlatformPublicKey": false },
    "mcpGateway": { "enabled": true, "upstreamScheme": "https", "upstreamDomain": "…", "upstreamIp": "…", "upstreamPort": 443, "upstreamPath": "/ops/mcp", "publicUrl": "https://accounts.example.com/accounts/mcp", "keyTtlSec": 0 },
    "emailConfigured": false,
    "wechatPayConfigured": false
  }
}
```

#### `PUT /api/admin/settings`

支持部分字段更新；字段传空对象/未传不会改动其他设置。常用字段：

- 试用/会话：`trialDays`（0–3650）、`trialPlanId`、`tokenTtlSec`、`sessionTtlSec`、`enrollmentTtlSec`（均 30–365*24*3600）
- 注册：`registration: { enabled, codeTtlSec (60-3600), resendCooldownSec (10-3600), maxCodesPerHour (1-100) }`
- SMTP：`email: { host, port, secure, requireTls, rejectUnauthorized, user, password, from, fromName }`
  - 密码传空字符串表示保持原值；`from` 必须是合法邮箱格式
- 微信支付：`wechatPay: { appId, mchId, apiV3Key, merchantSerialNo, merchantPrivateKey, platformSerialNo, platformPublicKey, notifyUrl, apiBase }`
  - `apiV3Key` 非空时必须正好 32 字节；`merchantPrivateKey` / `platformPublicKey` 传空表示保持原值；`platformSerialNo` 可选
  - 填齐 `appId/mchId/apiV3Key/merchantSerialNo/merchantPrivateKey/notifyUrl/platformPublicKey` 后 `wechatPayConfigured=true`，自动启用微信支付
- MCP 网关：`mcpGateway: { enabled, upstreamScheme ("http"|"https"), upstreamDomain, upstreamIp, upstreamPort, upstreamPath, publicUrl, keyTtlSec }`
  - `enabled=true` 时必须至少配置 `upstreamDomain` 或 `upstreamIp`；
  - `publicUrl` 必须是 http/https 地址；客户侧公开入口由它派生（去掉 `/mcp` 后追加 `agent`、`downloads/`），也可用 `core.publicBaseUrl` 或 `core.publicAgentUrl`/`publicDownloadsUrl` 覆盖。

响应：与 `GET /api/admin/settings` 相同的最新设置。

### 4.5 审计日志

`GET /api/admin/audit?limit=200`（默认 200）：返回 `{ "success": true, "audit": [ { "ts": "...", "action": "...", ... } ] }`。记录登录、注册、订阅、订单、支付回调、MCP Key、安装包生成、设置修改、管理员操作等。

## 5. 客户端网关与静态路径

这些路径不是 `/api/` 前缀，但由同一个账号中心服务提供，对外都在 `/accounts/` 下。

### 5.1 MCP 网关 `POST|GET|DELETE /accounts/mcp`

- 认证：`Authorization: Bearer opsmcp_...` 或 `?key=opsmcp_...`；
- 请求/响应兼容 MCP Streamable HTTP（支持 JSON 和 SSE 透传）；
- 服务端校验 MCP Key → 检查用户状态、订阅有效期、`mcp.invoke` → 为每次请求签发短期（默认 300 秒）用户能力 token → 转发到真实 MCP 上游；
- 转发到上游时：
  - 连接配置的真实域名和真实 IP（支持 IP 直连 + 域名 Host/SNI 和证书校验）；
  - 使用真实上游 Host/SNI，签发用户能力凭证，不透传管理员 `mcpToken`；
  - 普通用户的 MCP 工具列表在核心侧按能力过滤，管理工具隐藏，客户端/任务按 `ownerId` 隔离；
- 不向客户端返回真实 MCP 域名/IP；
- 无效/撤销/过期 Key 返回 `401`，无权限返回 `403`，未配置/未启用返回 `503`，方法不支持 `405`。
- 账号被封禁/禁用后，已有 MCP Key 每次请求都会返回 `403 USER_DISABLED`（`账号已被封禁，无法使用 MCP，请联系管理员`），不会转发到核心。

### 5.2 Agent WebSocket 网关 `/accounts/agent`

- 外部地址：`wss://<账号中心域名>/accounts/agent`（线上 `wss://accounts.example.com/accounts/agent`）；
- nginx 需要为 `/accounts/agent` 配置 WebSocket 升级头（`Upgrade` / `Connection: upgrade`）；
- 账号中心接收 WebSocket upgrade 后，作为反向代理转发到 `config.core.agentUrl`（真实域名 + SNI + 可选真实 IP 直连）；
- Agent 的 `hello` 消息携带 `enrollmentToken`；核心验签、检查一次性 `jti`、`ownerId` 与 `maxClients` 后把客户端绑定到账号；
- 客户端侧只看到 `accounts.example.com`，不出现真实核心域名/IP。

### 5.3 客户端控制台 API 与公开下载

账号中心前端自带「我的客户端」页面，所有操作调用同域 `/accounts/api/console/*`，由账号中心后端校验登录会话后注入签名 capability token 转发到核心 API；不透传账号 Cookie，不向浏览器暴露真实核心地址，也不代理/加载核心 Ops Hub 前端页面。

| 路径 | 说明 |
|---|---|
| `/accounts/api/console/*` | 映射到核心 `/api/*`（白名单：客户端列表/详情/重命名/删除/升级、exec、jobs/output/cancel、files、agent-versions 等）；`/admin/*` 等管理接口不开放 |
| `/accounts/downloads/*` | 反代到真实核心的下载目录（通用安装包等）；`/accounts/downloads` 会重定向到带斜杠地址 |
| `/accounts/ops`、`/accounts/ops/*` | 不再代理核心 Ops Hub 面板；302 回落到账号中心首页 `/accounts/` |
| `/accounts/api/downloads/private/:token/:filename` | 专属安装包私有下载（见 2.11） |

### 5.4 客户侧公开 URL 生成规则

客户侧接口（`/api/catalog`、`/api/plans`、`/api/me`、`/api/token`、`/api/enrollment-token`、`/api/agent-package`、`/api/mcp-keys`）返回/嵌入的地址按以下优先级生成：

1. `core.publicBaseUrl`（如 `https://accounts.example.com/accounts/`）；
2. 从 `mcpGateway.publicUrl` 去掉末尾 `/mcp` 得到账号中心基地址；
3. 请求的 `X-Forwarded-Proto` + `Host`。

然后拼接：
- `agentUrl`：`wss://.../accounts/agent`（http 时为 `ws://`）
- `downloadsUrl`：`https://.../accounts/downloads/`
- `mcpGatewayUrl`：`mcpGateway.publicUrl`（默认 `/accounts/mcp`）

可用 `core.publicAgentUrl`、`core.publicDownloadsUrl` 单独覆盖。核心 API 基地址 `core.opsUiUrl` 仅服务端内部用于代理客户端控制台 API，不会出现在客户侧响应中。

### 5.3.1 微信打赏码收款接口

账号中心支持管理员上传个人微信收款码，用户订阅时生成带随机小数尾数的专属应付金额，并弹窗展示收款码；`wechat_payment` 插件到账回调按金额匹配订单。

**公开配置 `GET /api/payments/reward/config`**

```json
{
  "success": true,
  "enabled": true,
  "configured": true,
  "qrUrl": "https://accounts.example.com/accounts/api/payments/reward/qr",
  "instruction": "请使用微信扫描下方收款码，并在微信付款页面手动输入下方金额。",
  "minOffsetCents": 1,
  "maxOffsetCents": 99
}
```

**收款码图片 `GET /api/payments/reward/qr`**：返回管理员上传的图片字节（`image/png` 等），未上传返回 404。

**随机尾数订单**

- 管理后台「收款设置 → 微信打赏码收款」上传收款码并启用后，`POST /api/orders` 创建订单的 `paymentMethod` 为 `reward`；
- 订单 `baseAmountCents` 为套餐原价，`amountCents` 为实际应付金额（原价 + `minOffsetCents` ~ `maxOffsetCents` 的随机分尾数），并在当前待支付/近 24 小时订单中保持唯一；
- 同一用户重复点击相同套餐会复用同一个待支付订单及金额（`reused=true`）；
- 订单列表页可点击「打开付款码」重新打开弹窗；页面轮询订单状态，到账后自动提示成功并刷新订阅。

**到账回调 `POST /api/payments/reward/notify`**

对接 `wechat_payment` 插件（管理台「收款设置」）：

- 回调地址：`https://accounts.example.com/accounts/api/payments/reward/notify`
- 签名密钥：管理后台「微信打赏码收款 → 签名密钥」与插件「签名密钥」保持一致
- 请求头：
  - `Content-Type: application/json`
  - `X-Helper-Event: payment.received` / `payment.test`
  - `X-Helper-Signature: sha256=<HMAC-SHA256(签名密钥, 原始请求体字节) 小写十六进制>`
- 请求体示例：

```json
{
  "event": "payment.received",
  "id": "trans_id",
  "time": "2026-11-07 18:22:55",
  "timestamp": 1794046975,
  "amount": "0.01",
  "amount_cents": 1,
  "remark": "收款成功，已存入零钱。点击可查看详情",
  "title": "个人收款码到账¥0.01",
  "summary": "今日第1笔收款，共计￥0.01",
  "today_count": 1,
  "today_total": "0.01",
  "source": "微信支付",
  "account": "wxid_...",
  "message_id": "msg_123456789"
}
```

- 验签使用收到的原始请求体字节；验签失败返回 `401`（`INVALID_CALLBACK_SIGNATURE`）；
- 优先使用 `amount_cents`（分）匹配，缺失时兼容 `amount`（元字符串）；金额未匹配到待支付 `reward` 订单返回 `404`（`REWARD_ORDER_NOT_FOUND`），插件会重试 3 次后记为失败；
- 匹配成功调用订单开通逻辑，记录订阅来源 `reward`（显示为「微信打赏码」），写入订单 `transactionId = id`、`paidAt` 和收款备注；
- `id` 幂等：重复回调返回 `200 { paid: true, alreadyPaid: true }`，不会重复延长订阅；
- `X-Helper-Event: payment.test` 验签后返回 `200 { ok: true, test: true }`，不开通订单；
- 成功统一返回 2xx JSON（`{ ok: true, paid: true, order: {...} }`），插件读取响应但只判断状态码。

**管理设置字段 `rewardPay`**

- `enabled`：是否启用（启用时必须有 `qrImage`）
- `qrImage`：`data:image/(png|jpeg|webp|gif);base64,...`，≤1MB；`GET/PUT /api/admin/settings` 返回 `hasQrImage` 而不回传图片内容
- `callbackSecret`：签名密钥（≥8 位、无空白字符；留空自动生成），需填入 `wechat_payment` 插件「签名密钥」
- `instruction`：付款弹窗说明文案
- `minOffsetCents` / `maxOffsetCents`：金额随机尾数区间（1–99 分，默认 1–99）

## 6. 与核心的签名凭证契约

账号中心使用 Ed25519 私钥签发 compact JWT（`header.alg = EdDSA`、`typ = JWT`），核心用 `accounts.publicKey` 验签并校验 `iss`、`aud`、`exp`。核心配置：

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

### 6.1 capability token（核心 API / MCP）

Payload 示例：

```json
{
  "typ": "capability",
  "iss": "ops-accounts",
  "aud": "ops-hub",
  "sub": "usr_xxx",
  "ownerId": "usr_xxx",
  "plan": "pro",
  "capabilities": {
    "client.list": 1800000000,
    "mcp.invoke": 1800000000,
    "file.transfer": 1800000000
  },
  "limits": { "maxClients": 5, "maxConcurrentJobs": 5 },
  "iat": 1799996400,
  "exp": 1800000000,
  "jti": "cap_xxx"
}
```

- `capabilities` 的值为能力到期秒级时间戳（`null` 表示随 token 到期/不单独限制）；
- `exp` 不超过订阅到期时间；
- 核心按 `ownerId` 过滤客户端/任务；`mcp.invoke` 决定能否访问 MCP；能力不满足返回 403；
- 管理员 `plan="admin"`，目录内全部能力且 `limits={}`；
- 订阅过期时返回空能力 token（短时 60 秒），所有受控调用被拒绝。

### 6.2 enrollment token（Agent 注册）

Payload 示例：

```json
{
  "typ": "enrollment",
  "iss": "ops-accounts",
  "aud": "ops-hub",
  "sub": "usr_xxx",
  "ownerId": "usr_xxx",
  "maxClients": 5,
  "iat": 1799996400,
  "exp": 1800082800,
  "jti": "enr_xxx"
}
```

- 非管理员必须拥有 `agent.install` 能力且套餐 `maxClients > 0`；管理员可省略 `maxClients`；
- `exp` 受 `enrollmentTtlSec` 和订阅到期时间约束；
- `jti` 在核心侧一次性消费：同一 enrollment token 重复用于新机器注册会被拒绝；
- 核心在 `hello` 时统计该 `ownerId` 名下客户端数，达到 `maxClients` 返回 `client limit reached`；
- 使用旧全局 `config.auth.enrollmentToken` 注册的客户端 `ownerId=null`，属于系统资产，普通用户不可见，仅平台管理员可见。

## 7. 数据模型

### 7.1 Plan

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | `basic` / `pro` |
| `name` | string | 套餐名 |
| `description` | string | 描述 |
| `capabilities` | string[] | 能力 ID 列表 |
| `limits` | object | `maxClients`、`maxConcurrentJobs` |
| `durationHours` | number | 唯一时长（小时，24 = 1 天） |
| `durationLabel` | string | 展示文本，如 `24 小时（1 天）` |
| `priceCents` | number | 价格（分） |
| `enabled` | boolean | 是否启用 |

### 7.2 Order

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | `ord_...` |
| `userId` / `username` | string | 下单用户 |
| `planId` / `planName` | string | 套餐 |
| `durationId` / `durationLabel` / `durationHours` / `days` | string/number | 时长（`durationHours` 为小时，`days` 兼容保留） |
| `amountCents` / `currency` | number/string | 金额（分），默认 `CNY` |
| `status` | string | `pending` / `paid` / `cancelled` / `failed` |
| `paymentMethod` | string | `manual` / `wechat` / `free` |
| `wechatCodeUrl` | string | 微信 Native 支付 `code_url` |
| `wechatPrepayAt` | string\|null | 预支付创建时间 |
| `transactionId` | string\|null | 微信交易号 |
| `paymentError` | string\|null | 预支付失败原因 |
| `createdAt` / `paidAt` / `cancelledAt` | string\|null | 时间 |
| `note` | string | 备注 |

### 7.3 SubscriptionRecord

来源 `source`：`trial`（新用户试用）、`admin`（管理员开通/延期）、`adjust`（管理员修改到期/清空）、`refund`（退款撤销扣回）、`order`（订单支付/管理员确认收款）、`wechat`（微信支付）、`redeem`（兑换码）、`free`（免费套餐）。

| 字段 | 说明 |
|---|---|
| `id`, `userId`, `username` | 记录标识和用户 |
| `planId`, `planName`, `hours`, `days`, `durationLabel` | 套餐和时长 |
| `source`, `sourceLabel` | 来源和中文标签 |
| `orderId`, `codeId`, `actorId`, `actorType` | 关联订单/兑换码/操作者 |
| `note` | 备注/说明 |
| `beforeExpiresAt`, `afterExpiresAt`, `startsAt` | 变更前后到期与开始时间 |
| `createdAt` | 记录创建时间 |

### 7.4 User / Entitlement

- `User` 字段：`id`、`username`、`email`、`displayName`、`role`（`admin`/`user`）、`status`（`active`/`disabled`）、`createdAt`、`updatedAt`、`trialPlanId`、`trialEndsAt`、`subscription`（套餐/开始/到期/来源/更新时间）、`entitlement`；
- `Entitlement` 字段：`kind`（`admin` / `paid` / `trial` / `expired`）、`active`、`isTrial`、`planId`、`planName`、`expiresAt`、`expiresAtSec`、`daysLeft`、`hoursLeft`、`limits`、`capabilities`（已启用能力 ID）、`capabilityDetails`（目录项含 `enabled`、`exp`）。

### 7.5 McpKey / RedemptionCode / Settings

- `McpKey` 公开字段：`id`、`keyPrefix`、`label`、`createdAt`、`lastUsedAt`、`expiresAt`、`revokedAt`、`active`；明文 Key 仅创建时返回，服务端只存 SHA-256。
- `RedemptionCode` 公开字段：`id`、`codePrefix`、`planId`、`hours`、`days`、`durationLabel`、`maxUses`、`usedCount`、`usedBy`、`expiresAt`、`createdAt`、`createdBy`、`note`、`revoked`；兑换码明文仅创建时返回，服务端只存哈希。
- `Settings` 字段见 4.4；敏感字段（SMTP 密码、微信 APIv3Key/私钥/平台公钥）读取时脱敏为 `""`，并返回 `hasPassword`/`hasApiV3Key`/`hasMerchantPrivateKey`/`hasPlatformPublicKey`。

## 8. 错误码与状态码

| HTTP | `code` 示例 | 说明 |
|---|---|---|
| 400 | （通用）、`CODE_REQUIRED`、`CODE_EXPIRED`、`CODE_INVALID`、`CODE_TOO_MANY_ATTEMPTS` | 参数校验失败/状态不允许/金额或时长非法；注册验证码缺失/过期/错误/尝试次数过多（次数过多同时返回 429） |
| 401 | `UNAUTHORIZED`、`INVALID_CREDENTIALS`、`INVALID_MCP_KEY`、`MCP_KEY_REVOKED`、`MCP_KEY_EXPIRED` | 未登录、会话失效、密码错误、MCP Key 无效/撤销/过期、回调验签失败 |
| 403 | `ADMIN_REQUIRED`、`REGISTRATION_DISABLED`、`CAPABILITY_REQUIRED`、`SUBSCRIPTION_EXPIRED`、`CLIENT_LIMIT`、`USER_DISABLED`、`SUBSCRIPTION_REQUIRED` | 权限/能力/订阅限制 |
| 404 | （通用） | 用户/订单/兑换码/MCP Key/下载链接不存在或无权访问 |
| 409 | （通用） | 用户名/邮箱重复 |
| 413 | （通用） | 请求体过大 |
| 429 | `RATE_LIMITED` | 登录/验证码发送频率超限 |
| 502 | `WECHAT_CREATE_FAILED`、`PACKAGE_SOURCE_FETCH_FAILED`、`EMAIL_SEND_FAILED` | 微信下单失败/安装包源下载失败/验证码或测试邮件发送失败 |
| 503 | `EMAIL_NOT_CONFIGURED`、`WECHAT_NOT_CONFIGURED` | 未配置对应服务；MCP 网关未启用/未配置时为 503 |
| 500 | `PACKAGE_BUILD_FAILED` 等 | 服务端内部错误 |
