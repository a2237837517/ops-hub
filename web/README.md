# Ops Hub Web

管理界面：**Vue 3 + Ant Design Vue 4 + Vite**。构建产物输出到 `web/dist/`，由 Hub 的 `src/hub/server.js` 静态托管（`/downloads` 仍由 `public/downloads/` 提供）。

## 常用命令

```bash
npm install        # 首次安装
npm run dev        # Vite 开发服务器（/api、/downloads、/mcp 代理到 http://127.0.0.1:7100）
npm run build      # 生产构建 -> web/dist
```

Hub 仓库根目录也可用 `npm run web:build` / `npm run web:dev`。

## 目录结构

```text
web/src/
├── main.js                  # 应用入口（Ant Design Vue 全量注册）
├── App.vue                  # ConfigProvider 暗色主题、登录态切换、?token= 登录
├── router/index.js          # 由模块注册表生成 hash 路由
├── modules/index.js         # ★ 模块注册表：菜单 + 路由 + 页面组件
├── views/                   # 页面视图
│   ├── LoginView.vue
│   ├── ClientsView.vue      # 客户端主从布局（列表 + 详情）
│   ├── TasksView.vue        # 任务中心（跨客户端任务/实时输出/终止）
│   ├── ProxyView.vue        # 代理管理
│   ├── DownloadsView.vue    # 安装包下载
│   ├── RevokedView.vue      # 封禁管理
│   └── SettingsView.vue     # 运行时限额
├── components/
│   ├── layout/AppLayout.vue # 顶栏 + 左侧菜单 + 内容区 + 页面标签栏
│   ├── common/PromptModal.vue
│   ├── client/              # ClientList / ClientDetail / 终端 / 文件 / 任务 / 信息 / 审计
│   └── proxy/ProxyModeTable.vue
├── api/
│   ├── http.js              # api()/apiBlob()/apiUrl()、401 统一处理
│   └── transfer.js          # 文件分片上传
├── stores/
│   ├── auth.js              # adminToken 登录态
│   └── hub.js               # 顶栏在线状态、跨页面选中的客户端
├── utils/                   # format / clash / dialog
└── styles/main.css          # 主题变量与布局样式
```

## 模块化约定（后续模块 / VIP 扩展）

- `modules/index.js` 的 `modules` 数组就是功能清单，每个模块包含 `id/title/path/icon/order/component`。
- 左侧菜单、路由、顶部页面标签全部由 `activeModules` 生成；**不要**在布局里硬编码页面入口。
- `setEnabledModuleIds([...])` 可动态只启用部分模块（例如以后根据授权/付费状态关闭 `proxy` 或新增模块）。
- 新模块自带视图和组件，核心模块（`clients/downloads/revoked/settings`）不依赖额外模块即可运行。
- 需要从后端配置或接口下发启用列表时，在拿到结果后调用 `setEnabledModuleIds()` 即可；路由守卫会把已关闭模块的访问回落到第一个可用模块。

## 关键约定

- **子路径部署**：`vite.config.js` 使用 `base: './'`，接口地址基于 `document.baseURI` 生成，兼容 `/ops/` 反代前缀；路由使用 hash 模式，刷新不依赖服务端重写。
- **客户端切换**：先用列表缓存立即设置 `selectedId/selected`，详情与 `refresh=1` 后台合并；用 `selectSeq` 丢弃过期响应，避免快速连点串台。
- **弹性布局**：`ClientsView` 内部为「客户端列表 + 客户端详情」，详情页签为终端/文件/任务/系统信息/审计。
- **确认框与输入框**：纯确认用 `utils/dialog.js` 的 `confirmDialog(modal, ...)`；带输入的弹窗使用 `PromptModal.vue`，不要在 `Modal.confirm` 里用 `Promise.reject` 做校验（Ant Design Vue 会抛未处理 rejection）。
- **任务输出**：终端用 `EventSource` 订阅 `/api/jobs/:id/stream`（SSE）实时拿增量；断线/旧环境自动回退 `/api/jobs/:id/output` 轮询。
- **终端选项**：`会话复用` 打开持久 shell 会话（保留 cd/环境变量，走 `/api/clients/:id/shell-session`）；`后台/脱离` 对应 `exec.start.detached`。
- **Ant 输入事件**：render 函数里给 `a-input` 绑定值更新必须写 `onUpdate:value`（不是 `onUpdate`）。

## 与后端接口

- 登录：`GET /api/auth/check`（Bearer adminToken）
- 客户端：`/api/clients*`、`/api/jobs*`、`/api/audit`、`/api/agent-versions`
- 代理：`/api/socks5*`、`/api/forwards`、`/api/tunnels*`、`/api/clients/:id/latency`
- 下载：`/api/downloads`、`/api/agent-config`
- 封禁：`/api/revoked`、`/api/clients/:id/unrevoke`
- 设置：`/api/settings`
