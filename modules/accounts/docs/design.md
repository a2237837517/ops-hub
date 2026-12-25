# Ops Hub 账号中心与商业闭环设计说明

本文说明 `modules/accounts` 的定位、架构、核心契约、订阅计费、客户端接入、MCP 网关、隐藏真实上游以及部署/安全设计。接口字段与请求示例见 [api.md](api.md)。

## 1. 背景与目标

Ops Hub 原本是单管理员工具的模型：核心使用 `adminToken` / `mcpToken` / `enrollmentToken`，客户端都归属系统。账号中心作为 **独立可选模块** 增加：

1. 用户体系：管理员创建/编辑/禁用/重置用户，登录支持用户名或邮箱，用户可自助改密；
2. 邮箱验证码自助注册（**默认关闭**，配置 SMTP 并显式开启后可用）；
3. 套餐、价格、能力、配额在线配置；
4. 订单、微信支付 Native 扫码、手动确认收款、兑换码、管理员手动开通、续费顺延与到期降级；
5. 所有订阅/能力变更统一记录，可追溯来源；
6. 客户专属客户端安装包（内嵌绑定当前账号的注册配置）和手动注册配置；
7. 用户级 MCP Key 与统一 MCP 网关，普通用户只看到自己的客户端，管理员专属工具对普通用户隐藏；
8. **客户侧不暴露真实核心域名/IP**：Agent WebSocket、MCP 网关、客户端控制台、安装包下载全部走账号中心域名；账号中心自带「我的客户端」页面，不跳转/不代理核心 Ops Hub 面板。

### 非目标与约束

- 核心原有接口、Token、安装方式、已有客户端不能受影响；
- 模块关闭时核心行为与之前完全一致；
- 现有域名 `accounts.example.com` 根站点/API 内容保持不变，账号中心只占用 `/accounts/` 子路径；
- 不在代码/仓库中存真实密钥或密码；配置在服务器本地 `config.json`（0600）；
- 真实 SMTP 和真实微信商户凭据由管理员在系统设置中填写，未配置时降级到手动收款/不发验证码，不阻塞其它功能；
- `mcp.accounts.example.com` 方案已放弃（DNSPod 无记录、证书 SAN 不覆盖），统一使用 `/accounts/...` 子路径。

## 2. 总体架构

```text
                          ┌──────────────────────────────────────────┐
                          │          nginx (accounts.example.com :443)        │
                          │  /accounts/          → 127.0.0.1:8788    │
                          │  /accounts/agent     → 127.0.0.1:8788    │
                          │     (WebSocket upgrade, long timeout)    │
                          │  /、/api/            → 原站点（不变）      │
                          └───────────────┬──────────────────────────┘
                                          │
                ┌─────────────────────────▼─────────────────────────┐
                │      Ops Accounts 独立服务 (127.0.0.1:8788)        │
                │  backend: server.js / service.js / store.js ...   │
                │  frontend: 静态 SPA（概览/订阅/订单/管理后台）       │
                └───────┬───────────────────────────┬───────────────┘
                        │ 验签/转发                  │ 反向代理（真实域名+可选真实IP）
                        │                           │
        ┌───────────────▼─────────┐     ┌───────────▼──────────────────────────┐
        │ Ed25519 密钥对           │     │ 真实 Ops Hub 核心 (mcp.example.com 等) │
        │ data/keys/private.pem   │     │  /ops/mcp   MCP                      │
        │ data/keys/public.pem    │     │  /agent     Agent WebSocket          │
        └─────────────────────────┘     │  /ops/      运维面板静态与 API         │
                                        │  /downloads/ 安装包                    │
                                        └──────────────────────────────────────┘
```

### 目录职责

| 路径 | 职责 |
|---|---|
| `modules/accounts/backend/server.js` | HTTP 路由、会话/管理员鉴权、MCP 网关反代、Agent WebSocket 反代、`/api/console` 客户端控制台 API 代理、`/downloads` 反向代理、静态前端托管；旧 `/ops` 入口回落到账号中心 |
| `modules/accounts/backend/service.js` | 用户/注册/套餐/订单/订阅/权益/兑换码/MCP Key/系统设置等业务逻辑 |
| `modules/accounts/backend/store.js` | JSON 原子存储（`accounts.json`）与审计日志（`audit.jsonl`） |
| `modules/accounts/backend/security.js` | scrypt 密码哈希、Ed25519 密钥加载与 compact token 签发/验签 |
| `modules/accounts/backend/mailer.js` | 零依赖 SMTP 客户端（SSL/STARTTLS），发送验证码和测试邮件 |
| `modules/accounts/backend/wechat-pay.js` | 微信支付 APIv3：请求签名、Native 下单、查单、回调验签、AES-256-GCM 解密 |
| `modules/accounts/backend/agent-package.js` | 用户专属安装包：拉取/缓存源包、注入 `config.json`、私有链接与过期清理 |
| `modules/accounts/backend/public-urls.js` | 生成客户侧公开 URL（agent/downloads），隐藏真实上游地址 |
| `modules/accounts/backend/catalog.js` | 能力目录、默认套餐定义与小时时长格式化 |
| `modules/accounts/backend/config.js` | 默认配置、配置加载 |
| `modules/accounts/frontend/` | SPA：登录/注册、概览、订阅、我的订单、用户/订单/套餐/兑换码/系统设置/审计管理 |
| `modules/accounts/docs/` | 本设计说明与接口文档 |
| `modules/accounts/deploy/` | systemd 服务与 nginx 位置示例 |

## 3. 身份与认证设计

### 3.1 账号、角色、会话

- 用户数据：用户名（3–32 位字母数字 `_.-`）、邮箱（可选，唯一）、显示名、角色（`admin`/`user`）、状态（`active`/`disabled`）、密码哈希（`scrypt` + 随机盐）、创建/更新时间；
- 管理员通过 `bootstrapAdmin` 配置首次启动创建，或已有管理员在后台创建；
- 登录 `POST /api/auth/login` 支持 **用户名或邮箱**；禁用的用户不能登录；登录/注册成功后签发随机会话 token，服务端存 SHA-256；
- 会话传递：`Authorization: Bearer <session>` 优先，其次 `ops_accounts_session` HttpOnly Cookie；
- 改密/重置密码后删除该用户全部会话；禁用用户同时删除会话；
- 登录失败按 IP+用户名 5 分钟窗口限流（>12 次返回 429）。

### 3.2 与核心的两种签名凭证

账号中心持有 Ed25519 私钥（`data/keys/private.pem`），核心配置公钥（`accounts.publicKey`）后即可独立验签，不需要每次回查账号服务。

**Capability Token**（核心 API / MCP）
- 由 `POST /api/token`（及 MCP 网关每次请求内部签发）生成；
- `typ=capability`，绑定 `sub`/`ownerId`/`plan`/`capabilities`/`limits`；
- 有效期取 `tokenTtlSec` 与订阅到期时间的较小值；订阅过期时产生 60 秒空能力 token；
- 核心对所有 `/api/*` 请求和 MCP 工具调用检查 `ownerId` 与所需能力，客户端/任务只返回本人数据；
- 管理员 token 拥有能力目录全集；旧 `adminToken` 仍保留为平台管理员。

**Enrollment Token**（Agent 注册）
- 由 `POST /api/agent-package`、`POST /api/enrollment-token` 生成；
- 要求有效权益包含 `agent.install`；非管理员要求 `maxClients > 0`；
- `typ=enrollment`，包含 `sub`/`ownerId`/`maxClients`/`jti`；
- 有效期取 `enrollmentTtlSec`（默认 24 小时）与订阅到期时间的较小值；
- 核心在 Agent `hello` 时验签：`jti` 只能消费一次、同 `ownerId` 客户端数不能超过 `maxClients`；通过后把客户端 `ownerId` 绑定到该用户；
- 使用旧全局 `enrollmentToken` 的客户端继续注册为 `ownerId=null`（系统资产，普通用户不可见，仅平台管理员可见）。

能力目录（`catalog.js`）与核心保持 ID 一致：基础 `client.list/client.info/client.manage/agent.install/terminal.exec/file.read/file.write/job.manage/mcp.invoke`，高级 `terminal.session/file.transfer/orchestration.run/proxy.manage`（`proxy.manage` 预留，当前仅管理员）。

## 4. 权益、套餐与订阅来源

### 4.1 权益判定

`entitlementFor(user)` 按以下顺序计算（不依赖订单表，订单只是收款凭据）：

1. 角色为 `admin` → `kind=admin`，全部能力，无到期时间，无额度限制；
2. 存在 `subscription.expiresAt > now` 且套餐启用 → `kind=paid`，能力为套餐能力映射，额度为套餐 limits；
3. `trialEndsAt > now` 且试用套餐存在 → `kind=trial`，能力为试用套餐映射；
4. 否则 `kind=expired`，能力与额度为空。

`capabilityMapForPlan` 把能力映射为到期秒级时间戳；调用时同时检查能力到期和权益到期。

### 4.2 开通、续费与降级

`applyPlanGrant(userId, planId, durationHours, source, meta)` 统一处理所有权益变更（按小时计算到期时间）：

- 当前订阅有效且 **同套餐**：新到期时间 = 原到期时间 + 小时数（续费顺延）；
- 当前订阅有效但换套餐：从当前时间开始计算新套餐期限，开始时间当前时间；
- 当前订阅已过期/无订阅：从当前时间开始计算；
- 写入用户 `subscription`（planId/startsAt/expiresAt/source/orderId/updatedAt）并生成一条 `subscriptionRecords` 订阅记录。

### 4.3 统一订阅记录

每条记录字段：用户、套餐、天数、来源（`trial`/`admin`/`order`/`wechat`/`redeem`/`free`）、中文标签、关联 `orderId`/`codeId`、操作者 `actorId`/`actorType`、备注、变更前/后到期时间、开始时间、创建时间。

覆盖路径：

| 场景 | 来源 |
|---|---|
| 新用户默认试用（注册/管理员创建且 trialDays>0） | `trial` |
| 管理员手动开通/延期 | `admin` |
| 用户下单 + 管理员确认收款/标记已支付 | `order` |
| 微信支付成功（回调或主动查单/同步） | `wechat` |
| 兑换码兑换 | `redeem` |
| 0 元套餐自动开通 | `free` |

启动迁移 `ensureSubscriptionRecords()`（版本 2）会为历史已有订阅/试用补生成迁移记录，保证老数据可见；用户端 `GET /api/subscription-records`、管理端 `GET /api/admin/subscription-records` 和对应页面表格展示。

## 5. 注册与邮件验证码

- 默认 `registration.enabled=false`，未配置 SMTP 时 `emailConfigured=false`，登录页不显示注册页签；
- 管理员配置 SMTP（`host` + `from` 即视为已配置）并开启注册后，登录页出现注册/登录切换；
- 流程：`POST /api/auth/send-register-code` 生成 6 位数字验证码 → SMTP 发送（有效期默认 600 秒）→ `POST /api/auth/register` 校验邮箱唯一、两次密码一致、密码强度、验证码 → 用户名自动取邮箱（小写），调用 `createUser` 创建普通用户并自动进入试用，随后签发会话并写入 `trial` 订阅记录；
- 防刷：同邮箱重发冷却（默认 60 秒）、每小时上限（默认 5 次）、验证码错误尝试达到 6 次后需要重新获取；验证码只存哈希；
- 发信失败返回 `502 EMAIL_SEND_FAILED` 并清除本次验证码；
- 邮箱登录与注册用户邮箱唯一约束一致。

## 6. 套餐、订单与支付设计

### 6.1 套餐与能力

默认两档：基础版（`basic`，基础能力，1 客户端/1 并发任务）和专业版（`pro`，额外 `terminal.session`、`file.transfer`、`orchestration.run`，5 客户端/5 并发任务）；两档都包含 `mcp.invoke`。每个套餐只有一个时长（按小时存储，24 小时 = 1 天），后台可新增/修改/删除套餐并在线改名称/描述/能力/limits/时长/价格/启停。当前线上价格、能力与后台配置以 `accounts.json` 为准。

### 6.2 订单状态机

```text
POST /api/orders
   │
   ├── 0 元 ───────────────► paid（free 来源立即开通，写订阅记录）
   ├── 未配置微信/强制手动 ─► pending(manual) ──管理员标记已支付──► paid
   └── 微信已配置 ─────────► pending(wechat) ──回调/查单成功──► paid
                                  │
                                  ├── 管理员取消 ──► cancelled
                                  └── 预支付失败 ──► failed
```

- 管理员确认收款/微信回调/查单最终都调用 `_applyOrderPaid`：检查订单不存在/已支付幂等/已取消拒绝 → `applyPlanGrant` 对应来源并写订阅记录 → 更新订单状态、paidAt、交易号、备注、审计；
- 微信回调额外做：平台验签、AES-256-GCM 解密、`out_trade_no` 查单、商户号/AppID/金额校验；重复回调直接幂等；
- 未配置微信支付时，下单创建 `manual` 订单并提示管理员确认收款；后台订单管理可「标记已支付」或「取消」；
- 后台也可管理兑换码（按套餐的唯一时长、次数/过期天数生成，服务端只存哈希，同一用户不可重复兑换同一码）。

### 6.3 重复点击与订单复用（防重复下单）

`createOrder` 对同一用户、同套餐、同金额的待支付订单做幂等复用：

- 手动订单：直接返回最新待支付订单（`reused=true`），并关闭历史遗留的同键重复待支付单；
- 微信订单：若预支付码在 110 分钟内则复用；若正在并发调用微信预支付，第二个请求等待同一个 in-flight promise，共享同一订单与二维码，不会重复发起微信下单；
- 预支付码过期/预支付中断或支付方式变更时，自动将旧待支付单置为 `cancelled`（备注原因并写 `order.auto_cancel` 审计）后创建新单；
- 支付完成后再次购买同一套餐可正常创建新订单。

### 6.3.1 微信打赏码收款设计

- 管理员在「收款设置 → 微信打赏码收款」上传收款码图片（≤1MB data URL 存 `accounts.json` 的 `settings.rewardPay.qrImage`，公开取图走 `GET /api/payments/reward/qr`）并启用；
- 启用后优先于微信官方支付：`createOrder` 以套餐原价 `baseAmountCents` 为基准，从 `minOffsetCents..maxOffsetCents` 随机挑选未与待支付/近 24 小时 reward 订单重复的分值，生成带独特小数尾数的 `amountCents`；同一用户重复点击相同套餐复用同一待支付订单及金额；
- 前端弹窗展示收款码、应付精确金额、原价/随机尾数拆解和注意事项，并轮询 `/api/orders/:id`；到账后自动提示成功并刷新订阅，超时/失败提示核对金额和订单号；
- `wechat_payment` 插件回调到 `POST /api/payments/reward/notify`：用 `X-Helper-Signature` 对**原始请求体**做 HMAC-SHA256 验签（密钥为 `rewardPay.callbackSecret`），`payment.test` 仅返回测试成功；`payment.received` 用 `amount_cents`/`amount` 精确匹配 `amountCents` 唯一的待支付 reward 订单，按 `id` 幂等开通，来源记录为 `reward`；未匹配返回 404 让插件重试/记失败。

### 6.4 微信支付实现

`wechat-pay.js` 使用商户私钥对 `METHOD\nURL\ntimestamp\nnonce\nbody\n` 做 RSA-SHA256 签名生成 `Authorization: WECHATPAY2-SHA256-RSA2048 ...`：

- 下单：`POST <apiBase>/v3/pay/transactions/native`，请求体含 appid/mchid/description/out_trade_no/notify_url/amount；返回 `code_url` 由前端本地 vendored 二维码库渲染（不依赖外网 CDN）；
- 查单：`GET <apiBase>/v3/pay/transactions/out-trade-no/<id>?mchid=...`，用于前端「我已支付，刷新状态」、订单页刷新和管理员同步；
- 回调：校验请求头和平台签名，用 `apiV3Key` 对 `resource.ciphertext` 做 AES-256-GCM 解密，校验交易状态/商户/AppID/金额后幂等开通；
- 填齐必填字段自动启用，不要求改代码；私钥/APIv3Key/平台证书读取接口脱敏，空值保存表示保持原值。

### 6.5 邮件模块

`mailer.js` 零依赖实现 SMTP：支持 465 SSL 直连和 587 STARTTLS（`secure/requireTls`），AUTH LOGIN/PLAIN；主题/正文支持 UTF-8 base64 编码；后台提供 `POST /api/admin/test-email` 发送测试邮件验证配置。

## 7. 客户端安装与隐藏真实核心地址

### 7.1 安装入口

- **专属安装包（推荐）**：客户在账号中心「概览」点击 Windows/Linux 专属安装包 → 后端 `createUserAgentPackage` 签发新的 enrollment token → 拉取缓存的源安装包（来源为服务端 `core.downloadsUrl`，客户不接触该地址）→ 解包写入绑定当前账号的 `config.json`（含 `server=wss://<账号域名>/accounts/agent`、`enrollmentToken`、`name`、`tags=["user:<username>"]` 等）→ 重新打包 → 返回私有下载链接（默认 24 小时有效，随机 token，文件过期清理）；
- **手动配置**：`POST /api/enrollment-token` 返回同样绑定账号的 `config.json` 片段，客户自行放进安装包目录；
- 每下载一次专属包消耗一个新 enrollment token；一台机器装一个客户端，`maxClients` 由核心在注册时按 `ownerId` 计数校验；
- 解压后无需改 `server/enrollmentToken`：Windows 运行 `install.bat`（管理员），Linux 运行 `sudo ./install-linux.sh`。

> 注意：旧版专属安装包中的 `server` 曾指向真实核心域名；修复后服务端会清理旧包目录，客户需要重新下载新包（或手动改 `config.json` 的 `server` 为账号中心地址）。

### 7.2 客户侧地址隐藏与反代

`public-urls.js` 统一计算客户侧公开地址：

1. 优先 `core.publicBaseUrl`；
2. 否则从 `mcpGateway.publicUrl`（如 `https://accounts.example.com/accounts/mcp`）去掉 `/mcp` 得到 `https://accounts.example.com/accounts/`；
3. 否则回退请求的 `X-Forwarded-Proto` + `Host`（仅作为开发/测试兜底）。

由此生成：`agentUrl=wss://<base>/agent`、`downloadsUrl=<base>/downloads/`；可用 `core.publicAgentUrl`/`publicDownloadsUrl` 覆盖。所有这些 URL 只出现在客户可见接口中；真实上游地址只保存在 `config.core.*`、`mcpGateway.upstream*` 和服务端配置/管理员系统设置里。

| 客户入口 | 后端处理 | 上游转发 |
|---|---|---|
| `wss://<账号域名>/accounts/agent` | `server.on('upgrade')` → `proxyAgentUpgrade` | TLS 连接真实核心 `core.agentUrl` 域名，可指定真实 IP（`mcpGateway.upstreamDomain/upstreamIp` 匹配时用 IP lookup），Host/SNI 使用真实域名；透传 WebSocket 帧 |
| `https://<账号域名>/accounts/mcp` | `handleMcpGateway` | 每次请求签发短期 capability token，转发 JSON-RPC/SSE 到真实 MCP 路径，支持 IP 直连 |
| `https://<账号域名>/accounts/downloads/*` | `proxyCoreHttp` | 转发到真实核心下载目录，保留上游 Host，重写重定向到账号路径 |
| `https://<账号域名>/accounts/api/console/*` | `proxyCoreConsole`（白名单） | 校验账号中心登录会话 → 签发用户 capability token → 转发核心 `/api/*`；不透传账号 Cookie，管理接口不开放 |
| `https://<账号域名>/accounts/ops*` | 302 回落 | 不再代理核心面板静态资源或登录凭证，统一回账号中心自己的「我的客户端」页面 |
| `https://<账号域名>/accounts/api/downloads/private/...` | 本地静态流式返回 | 不经过上游，文件存于 `data/agent-packages/<token>/` |

nginx 关键配置（`/etc/nginx/sites-enabled/accounts.example.com.conf` 的 `server` 块中，位于现有 `/accounts/` 之前）：

```nginx
location = /accounts/agent {
    proxy_pass http://127.0.0.1:8788/agent;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_connect_timeout 10s;
    proxy_read_timeout 86400s;
    proxy_send_timeout 86400s;
}
```

现有 `location ^~ /accounts/` 仍负责普通 HTTP 请求（含 `/accounts/api/console/`、`/accounts/downloads/`、`/accounts/mcp`）；长连接只走上面的 WebSocket location。

### 7.3 Agent 注册流程

```text
客户点击下载专属安装包
  → accounts 签发 enrollment token（绑定 ownerId、maxClients、jti、exp）
  → 打包注入 config.json；下载链接 token 随机、24h 过期
  → Agent 安装启动，连接 wss://<账号域名>/accounts/agent
  → accounts WS 反代到真实核心 /agent
  → Agent 发送 hello { clientId, enrollmentToken, ... }
  → 核心验签 Ed25519(jti/exp/iss/aud)、检查 jti 未用过、同 ownerId 客户端数 < maxClients
  → 绑定客户端 ownerId，返回 agentToken；之后 Agent 用 agentToken 心跳/上报
```

若同一台机器重装/丢失 `agent-state.json`，核心允许用新 enrollment token（或旧 token 未消费时）换发新 agentToken；`jti` 消费是一次性的。

## 8. MCP 网关设计

### 8.1 用户侧流程

1. 用户在「概览」生成 MCP Key（`POST /api/mcp-keys`），服务端只保存 SHA-256，前缀 `opsmcp_`；可设置备注；最长有效期由 `mcpGateway.keyTtlSec` 控制（0 表示跟随订阅到期，否则取两者较早）；
2. 前端给出 `mcpConfig`（URL + `Authorization: Bearer <key>`）和 `?key=` 兼容地址；用户可撤销 Key；
3. Claude/OpenCode 等 MCP 客户端连接 `https://accounts.example.com/accounts/mcp`，携带 MCP Key；
4. 网关按 Key 查用户、校验未撤销/未过期/用户 active/订阅有效/`mcp.invoke` 能力，然后签发 **短期 capability token**（默认 300 秒）转给核心 MCP 上游；
5. 核心按 capability token 对 MCP 工具过滤：普通用户只看到 `mcp.invoke` 允许的工具，管理工具（如 `ops_access_info`、`ops_agent_package`、SOCKS5/隧道管理等）隐藏并拒绝；`ops_list_clients` 等只返回/操作 `ownerId` 名下客户端；
6. 撤销 Key 后下一次请求立即 401；订阅到期后 Key 随之不可用。

### 8.2 上游隐藏与转发细节

- 管理员在「系统设置 → MCP 网关」配置真实上游：`upstreamScheme`、`upstreamDomain`、`upstreamIp`、`upstreamPort`、`upstreamPath`（默认 `/mcp` 或 `/ops/mcp`）、公开地址 `publicUrl`、`keyTtlSec`；
- 网关请求上游时：
  - Host/SNI 使用真实域名（证书按域名校验）；
  - 若配置了 `upstreamIp` 且域名匹配 `upstreamDomain`，用自定义 `lookup` 直接连 IP，避免 DNS；
  - 不透传管理员 `mcpToken`，只带用户 capability token；
  - 支持 JSON 与 SSE 流式响应、`mcp-session-id`/`mcp-protocol-version` 等头透传；
  - 错误只返回通用信息，不暴露上游域名/IP；
- 客户侧任何 API/配置/页面/DOM 中不出现真实域名或 IP；管理员系统设置页面仍显示真实上游字段（仅管理员可见、用于运维配置）。

## 9. 存储、审计与运维

### 9.1 数据文件

| 路径 | 内容 | 权限/清理 |
|---|---|---|
| `data/accounts.json` | 用户、会话、套餐、订单、兑换码、MCP Key、订阅记录、设置 | 原子写临时文件 + rename，0600 |
| `data/keys/private.pem` / `public.pem` | Ed25519 签名密钥 | 私钥 0600；公钥需配置到核心 |
| `data/audit.jsonl` | 追加审计日志，覆盖登录/注册/订单/支付/MCP Key/安装包/设置/管理员操作 | 追加写；内存保留最近 2000 条，接口可按 limit 查询 |
| `data/agent-package-sources/` | 从核心下载并缓存的通用安装包源文件 | 首次生成时拉取缓存 |
| `data/agent-packages/<token>/` | 用户专属安装包 + meta | 24 小时过期清理；删除旧包目录后旧链接失效 |
| `data/bootstrap-admin-password.txt` | 未配置初始管理员密码时自动生成 | 仅首次生成，0600 |

审计事件示例：`auth.login`、`auth.login.failed`、`auth.register`、`auth.register_code_sent`、`user.change_password`、`admin.user.create/update/reset_password`、`admin.subscription.grant`、`order.create`、`order.paid`、`order.cancelled`、`order.auto_cancel`、`order.wechat.prepay/failed`、`wechat.notify.failed`、`redemption_code.create/redeem`、`mcp_key.create/revoke`、`agent_package.create`、`enrollment_token.issue`、`token.issue`、`admin.plan.update`、`admin.settings.update`、`admin.test_email`。

### 9.2 部署拓扑（当前线上示例）

- 账号服务：`systemd` 服务 `ops-accounts`，运行用户 `ubuntu`，工作目录 `/opt/ops-accounts`，监听 `127.0.0.1:8788`；
- 代码：`/opt/ops-accounts/backend`、`/opt/ops-accounts/frontend`；配置 `/opt/ops-accounts/config.json`（0600）；数据 `/opt/ops-accounts/data`；
- nginx：现有 `accounts.example.com` 443 站点增加 `/accounts/` 反向代理（普通路径）和 `/accounts/agent` WebSocket 精确匹配；`https://accounts.example.com/` 根路径和 `/api/` 原内容不变；
- 核心：独立容器（`ops-hub:<version>`），挂载 `/opt/ops-hub/config.local.json`（含 `accounts.enabled=true` + 公钥）与数据目录；旧容器保留用于回滚；
- 备份：部署前备份 `/opt/ops-accounts/backend`、`frontend`、`config.json`、nginx 配置到 `/opt/ops-accounts/backup/`；nginx 修改前先 `diff` 到一致、备份、`nginx -t` 通过再 reload；
- 验证：`systemctl is-active ops-accounts` + `/health` + HTTPS 接口/页面；修改 nginx 后同时校验原有站点根内容哈希未变化。

### 9.3 配置要点

`config.json` 主要字段：

- `auth`：`issuer` / `audience` / `sessionTtlSec` / `tokenTtlSec` / `enrollmentTtlSec`；需与核心 `accounts` 配置一致；
- `core`：真实上游 `agentUrl` / `downloadsUrl`（仅服务端使用），以及内部核心 API 基地址 `opsUiUrl`（仅服务端用于 `/api/console/*` 代理，不对外返回）；可选 `publicBaseUrl`、`publicAgentUrl`、`publicDownloadsUrl` 覆盖公开地址；`packageSourceDir` 可用于离线源包目录（测试/本地）；
- `mcpGateway`：上游真实地址与公开 MCP 地址、Key 最长有效期；
- `registration` / `email` / `wechatPay`：注册开关、SMTP、微信支付参数；
- `bootstrapAdmin`：首个管理员（密码为空时生成随机初始密码写入文件）；
- `trial`：默认试用天数与套餐；
- `cookieSecure`：HTTPS 下 Cookie 是否加 Secure。

## 10. 前端设计

- 静态 SPA，零构建依赖（`index.html` + `app.js` + `styles.css` + vendored `qrcode.js`），所有接口走相对 `./api/...`，适配任意反代子路径；
- 导航（普通用户）：**概览**（客户端安装、我的能力、MCP 接口）、**我的客户端**（独立的客户端列表/详情、升级下发、远程命令、文件、任务记录；不跳转核心 Ops Hub 面板）、**订阅**（当前订阅、兑换码、套餐购买）、**我的订单**（订单列表 + 订阅与开通记录）；
- 导航（管理员）：概览、客户端、订阅、我的订单、用户管理、订单管理、套餐管理、兑换码、收款设置、系统设置、审计日志；
- 登录失败不整页重绘，保留输入框和焦点并原位显示错误（`#login-error` 预留高度，避免跳动）；
- 订阅页/订单页根据 `wechatPayConfigured` 显示不同提示：已配置显示扫码支付说明；未配置显示线下收款/等待管理员确认，管理员额外提供「去配置微信支付」快捷按钮；
- MCP Key 创建后仅展示一次，提供复制客户端配置 JSON/复制 Key/撤销；订单页可「打开支付码」/「刷新状态」，微信二维码弹窗自动轮询查单；
- 概览页的 Windows/Linux 专属安装包按钮调用 `POST /api/agent-package` 后触发浏览器下载；
- 概览与订阅拆分为两个独立页面，避免购买/兑换码与状态信息混在一起；「我的客户端」为账号中心独立页面，客户端控制台 API 走 `/api/console/*`，不再从 `/accounts/ops/` 加载/跳转核心 Ops Hub UI。

## 11. 安全与可靠性考虑

- 密码使用 `scrypt`（N=16384, r=8, p=1）加盐；登录失败限流；管理员不能取消/禁用自己；
- 会话 token 只存哈希；改密/重置密码/禁用清理会话；
- Ed25519 私钥 0600；核心只配置公钥验证账号中心签发凭证；旧 token 兼容但生命周期独立；
- MCP Key 明文只返回一次，服务端存 SHA-256；每次网关请求重新校验用户/订阅/能力；
- 专属安装包随机 token（18 字节 base64url）作为不可猜测下载地址，链接 24 小时过期，文件名/ token 严格正则校验，下载流式输出；每次下载新 token 绑定一个客户端注册机会；
- 上游转发只使用服务端配置的真实域名/IP，不透传真实上游错误；客户端响应/配置中不出现真实域名/IP；
- 微信支付回调验签 + AES-GCM 解密 + 商户/AppID/金额校验 + 幂等开通；回调失败写审计；
- SMTP 配置读取时密码脱敏；测试邮件需管理员权限；
- 静态前端只提供本地文件，`serveStatic` 防目录穿越；`X-Content-Type-Options: nosniff`、`Referrer-Policy: same-origin`；
- 所有状态落盘使用临时文件 + rename，进程异常不会产生半写 JSON；部署前备份代码/配置/nginx。

## 12. 测试策略与当前覆盖

- `modules/accounts/backend/test/accounts.test.js`：模块基础（管理员 bootstrap、登录、公开目录/套餐、会话、核心签名能力/安装凭证、旧 token 兼容、管理员接口权限）；
- `modules/accounts/backend/test/features.test.js`：
  - 注册默认关闭、开启后 SMTP 验证码注册/邮箱登录/重复邮箱拒绝；
  - 订阅记录：管理员开通、订单支付、兑换码统一生成并可查询（含管理端）；
  - 重复点击订阅复用待支付订单、历史重复待支付单自动关闭；
  - 微信支付 Mock：Native 下单签名、回调验签/解密/金额校验、重复回调幂等、主动查单/同步、预支付过期自动替换；
  - MCP 网关：隐藏上游域名/IP、IP 直连 + 域名 Host/SNI、每次请求转发用户能力凭证、Key 撤销/过期、网关禁用 503；
  - 专属安装包：Linux tar / Windows zip 内嵌绑定用户 `ownerId` 的 `config.json`、私有下载、源包缓存、非法链接 404；
  - 公开 URL 隐藏与客户端控制台：`/api/me`、`/api/plans`、`/api/token`、`/api/enrollment-token`、`/api/agent-package` 不泄露真实域名/IP；旧 `/ops` 仅回落账号中心且不加载核心 UI；`/api/console/*` 注入签名能力凭证、过滤管理接口、不透传 Cookie；`/downloads` 与 `/agent` WebSocket 仍经账号网关转发且上游 Host 正确；
- 核心侧 `tests/accounts-contract.test.js`：签名能力/安装 token 验签、ownerId 隔离、maxClients、一次性 jti、MCP 工具按能力过滤、客户端/任务隔离、旧 token 兼容；
- 浏览器级手工验证：登录失败不跳动；概览/我的客户端/订阅/订单/管理页无 JS 报错；本地 Mock 微信完整走通「点击订阅→弹出 240×240 二维码→刷新状态→支付成功自动开通→生成微信支付记录」；线上实测专属安装包 config、Agent WebSocket 网关握手、MCP 工具列表隐藏管理工具/撤销 Key 401、客户端控制台所有请求只到账号域名；
- 运行：根目录 `npm test`（覆盖 shared/server-ops/accounts 等），账号模块 `cd modules/accounts/backend && node --test test/*.test.js`，语法检查 `npm run check`。

## 13. 已知限制与后续扩展

- 真实微信支付必须由管理员填入真实商户凭据后才能线上真实收款；当前代码/测试使用 Mock 微信 API 验证协议与幂等；
- 真实 SMTP 需管理员配置；默认关闭注册，未配 SMTP 无法发码；
- 尚未提供用户自助删除、售后退款、邮件找回密码；管理员目前可禁用/重置密码/改密；
- 第三方真实微信平台证书轮换需管理员更新 `platformPublicKey`（当前未实现自动下载平台证书）；
- 专属安装包生成依赖服务端 python3 进行 zip/tar 重打包（线上已安装），源安装包首次拉取依赖核心可访问；
- `mcp.accounts.example.com` 未启用；如未来需要独立域名，可以配置 `core.publicBaseUrl`/`publicAgentUrl` 等指向新域名并由 nginx 托管 `/accounts/` 与 `/accounts/agent`。
