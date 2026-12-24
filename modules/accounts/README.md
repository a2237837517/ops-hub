# Ops Hub Accounts（用户管理与订阅收费模块）

独立前后端的可选模块，和 Ops Hub 核心通过 **签名能力凭证契约** 对接：
核心只保留能力执行和通用验签；本模块管理用户、套餐、订阅、订单、兑换码和展示。

- `backend/`：零外部依赖的 Node.js HTTP 服务（Node 20+），自带 JSON 原子存储与 Ed25519 签名。
- `frontend/`：静态 SPA（`index.html` / `app.js` / `styles.css`），由 backend 托管或由 nginx 单独托管，调用 `/api/*`。
- 默认不启用时核心完全不受影响；启用后核心配置 `accounts.enabled=true` + 本模块公钥即可。
- 老的全局 `adminToken` / `mcpToken` / `enrollmentToken` 继续有效；老安装包注册的客户端 `ownerId=null`（系统资产，普通用户看不到）。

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
    "downloadsUrl": "https://mcp.example.com/downloads/"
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

## API 概览

公开：`GET /health`、`GET /api/public-key`、`GET /api/catalog`、`GET /api/plans`、`POST /api/auth/login`

登录用户：`GET /api/me`、`POST /api/token`（换核心访问凭证）、`POST /api/enrollment-token`（生成客户端注册配置）、`GET/POST /api/orders`、`POST /api/redeem`

管理员：`/api/admin/users*`、`/api/admin/orders*`、`/api/admin/plans*`、`/api/admin/redemption-codes*`、`/api/admin/settings`、`/api/admin/audit`

## 测试

```bash
cd modules/accounts/backend && node --test test/*.test.js
```
