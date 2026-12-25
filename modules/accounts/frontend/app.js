const API_BASE = new URL('api/', document.baseURI).toString();

const state = {
  loading: true,
  user: null,
  entitlement: null,
  settings: null,
  core: null,
  plans: [],
  catalog: [],
  orders: [],
  adminUsers: [],
  adminOrders: [],
  adminPlans: [],
  adminCatalog: [],
  codes: [],
  adminSettings: null,
  audit: [],
  activeTab: 'overview',
  tokenData: null,
  enrollData: null,
  createdUser: null,
  generatedCode: null,
  authError: '',
  authConfig: { registrationEnabled: false, emailConfigured: false, wechatPayConfigured: false, rewardPayConfigured: false },
  authMode: 'login',
  codeCooldownUntil: 0,
  mcpKeys: [],
  mcpGateway: { url: '', enabled: false, capabilityGranted: false },
  mcpCreated: null,
  adminSettings: null,
  subscriptionRecords: [],
  adminSubscriptionRecords: [],
  clients: [],
  clientsLoading: false,
  clientsError: '',
  latestAgentVersion: '',
  selectedClientId: '',
  selectedClient: null,
  clientRefreshing: false,
  clientJobs: [],
};

let codeTimer = null;
let wechatPollTimer = null;
let wechatModal = null;
let rewardModal = null;
let rewardPollTimer = null;
let rewardChecking = false;
let clientRefreshTimer = null;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toast(text, kind = 'ok') {
  let box = $('#toast-box');
  if (!box) {
    box = document.createElement('div');
    box.id = 'toast-box';
    box.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:100;display:flex;flex-direction:column;gap:8px;max-width:min(420px,90vw);';
    document.body.appendChild(box);
  }
  const item = document.createElement('div');
  item.textContent = text;
  const color = kind === 'error' ? '#ff6b6b' : kind === 'warn' ? '#ffd166' : '#3ddc97';
  item.style.cssText = `background:#131b24;border:1px solid ${color};color:${color};padding:10px 13px;border-radius:9px;font-size:13px;box-shadow:0 10px 30px rgba(0,0,0,.35);word-break:break-word;`;
  box.appendChild(item);
  setTimeout(() => item.remove(), 4200);
}

async function api(path, options = {}) {
  const { method = 'GET', body, rawBody = false } = options;
  const headers = {};
  let payload;
  if (body !== undefined) {
    if (rawBody) {
      payload = body;
    } else {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
  }
  const res = await fetch(API_BASE + String(path).replace(/^\/+/, ''), {
    method,
    headers,
    body: payload,
    credentials: 'same-origin',
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // ignore
  }
  if (!res.ok || data?.success === false) {
    const err = new Error(data?.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data?.code || '';
    if (res.status === 401 && path !== 'auth/login') {
      state.user = null;
      state.entitlement = null;
    }
    throw err;
  }
  return data || {};
}

function fmtDate(value) {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function fmtMoney(cents) {
  const n = Number(cents) || 0;
  return `¥${(n / 100).toFixed(n % 100 === 0 ? 0 : 2)}`;
}

function itemDurationHours(item) {
  const hours = Number(item?.durationHours ?? item?.hours);
  if (Number.isFinite(hours) && hours > 0) return Math.round(hours);
  const days = Number(item?.days);
  if (Number.isFinite(days) && days > 0) return Math.max(1, Math.round(days * 24));
  return 0;
}

function formatHoursShort(hours) {
  const total = Math.max(0, Math.round(Number(hours) || 0));
  if (!total) return '0 小时';
  const days = Math.floor(total / 24);
  const rem = total % 24;
  if (!days) return `${rem} 小时`;
  if (!rem) return `${days} 天`;
  return `${days} 天 ${rem} 小时`;
}

function formatDurationHours(hours) {
  const total = Math.max(0, Math.round(Number(hours) || 0));
  if (!total) return '-';
  if (total % 24 === 0) return `${total} 小时（${total / 24} 天）`;
  return `${total} 小时`;
}

function itemDurationText(item) {
  const hours = itemDurationHours(item);
  if (hours > 0) return formatDurationHours(hours);
  return item?.durationLabel || '-';
}

function toLocalDatetimeValue(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function statusBadge(entitlement) {
  if (!entitlement) return '';
  if (entitlement.kind === 'admin') return '<span class="badge purple">管理员</span>';
  if (entitlement.kind === 'paid') return '<span class="badge green">已订阅</span>';
  if (entitlement.kind === 'trial') return '<span class="badge yellow">试用中</span>';
  return '<span class="badge red">已过期</span>';
}

function orderStatusBadge(status) {
  const map = {
    pending: ['yellow', '待支付'],
    paid: ['green', '已支付'],
    cancelled: ['red', '已取消'],
    failed: ['red', '下单失败'],
    refunded: ['purple', '已退款'],
  };
  const [cls, label] = map[status] || ['', status];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

function paymentMethodLabel(method) {
  const map = {
    reward: '微信打赏码',
    wechat: '微信支付',
    manual: '线下/管理员开通',
    free: '免费',
  };
  return map[method] || '线下/管理员开通';
}

function catalogName(id) {
  const all = [...state.catalog, ...state.adminCatalog];
  return all.find((item) => item.id === id)?.name || id;
}

function roleLabel(role) {
  return role === 'admin' ? '管理员' : '普通用户';
}

function avatarInitial(user) {
  const source = String(user?.displayName || user?.username || '?').trim() || '?';
  return Array.from(source)[0].toUpperCase();
}

function avatarHue(user) {
  const source = String(user?.username || user?.id || user?.displayName || '');
  let hash = 0;
  for (let i = 0; i < source.length; i += 1) hash = (hash * 33 + source.charCodeAt(i)) >>> 0;
  return hash % 360;
}

function accountHandle(user) {
  const username = String(user?.username || '').trim();
  if (!username) return '';
  return username.includes('@') ? username : `@${username}`;
}

function userAvatar(user, extraClass = '') {
  const account = [user?.username, user?.email, user?.id].filter(Boolean).join(' · ');
  const cls = extraClass ? ` ${esc(extraClass)}` : '';
  return `<span class="user-avatar${cls}" style="--avatar-hue:${avatarHue(user)}" title="${esc(account ? `当前账号：${account}` : '')}" aria-hidden="true">${esc(avatarInitial(user))}</span>`;
}

async function loadAuthConfig() {
  try {
    const cfg = await api('auth/config');
    state.authConfig = {
      registrationEnabled: Boolean(cfg.registrationEnabled),
      emailConfigured: Boolean(cfg.emailConfigured),
      wechatPayConfigured: Boolean(cfg.wechatPayConfigured),
      rewardPayConfigured: Boolean(cfg.rewardPayConfigured),
      trialDays: Number(cfg.trialDays) || 0,
    };
  } catch {
    // keep defaults
  }
}

async function loadBase() {
  const [catalog, plans] = await Promise.all([api('catalog'), api('plans')]);
  state.catalog = catalog.capabilities || [];
  state.plans = plans.plans || [];
  state.settings = plans.settings || null;
  state.core = plans.core || catalog.core || null;
  if (plans.payment) {
    state.authConfig.wechatPayConfigured = Boolean(plans.payment.wechatPayConfigured);
    state.authConfig.rewardPayConfigured = Boolean(plans.payment.rewardPayConfigured);
  }
}

async function refreshMcpKeys() {
  if (!state.user) return;
  try {
    const data = await api('mcp-keys');
    state.mcpKeys = data.keys || [];
    state.mcpGateway = {
      url: data.gatewayUrl || '',
      enabled: Boolean(data.mcpEnabled),
      capabilityGranted: Boolean(data.capabilityGranted),
    };
  } catch {
    state.mcpKeys = [];
  }
}

async function refreshMe() {
  const me = await api('me');
  state.user = me.user;
  state.entitlement = me.entitlement;
  state.settings = me.settings || state.settings;
  state.core = me.core || state.core;
}

async function refreshOrders() {
  const data = await api('orders');
  state.orders = data.orders || [];
}

async function refreshSubscriptionRecords() {
  if (!state.user) return;
  try {
    const data = await api('subscription-records');
    state.subscriptionRecords = data.records || [];
  } catch {
    state.subscriptionRecords = [];
  }
}

async function refreshAdminSubscriptionRecords() {
  if (!state.user || state.user.role !== 'admin') return;
  try {
    const data = await api('admin/subscription-records');
    state.adminSubscriptionRecords = data.records || [];
  } catch {
    state.adminSubscriptionRecords = [];
  }
}

async function refreshAdminData(tab) {
  if (!state.user || state.user.role !== 'admin') return;
  if (tab === 'admin-users') state.adminUsers = (await api('admin/users')).users || [];
  if (tab === 'admin-orders') state.adminOrders = (await api('admin/orders')).orders || [];
  if (tab === 'admin-plans') {
    const data = await api('admin/plans');
    state.adminPlans = data.plans || [];
    state.adminCatalog = data.capabilities || [];
  }
  if (tab === 'admin-codes') state.codes = (await api('admin/redemption-codes')).codes || [];
  if (tab === 'admin-settings' || tab === 'admin-payments') state.adminSettings = (await api('admin/settings')).settings || {};
  if (tab === 'admin-audit') state.audit = (await api('admin/audit?limit=200')).audit || [];
}

async function boot() {
  await loadAuthConfig();
  if (state.authConfig.registrationEnabled && new URLSearchParams(location.search).get('register') === '1') {
    state.authMode = 'register';
  }
  try {
    await refreshMe();
    await loadBase();
    await refreshMcpKeys();
  } catch {
    state.user = null;
  } finally {
    state.loading = false;
    render();
  }
}

function updateCodeButton() {
  const btn = document.querySelector('[data-action="send-code"]');
  if (!btn) return;
  const remain = Math.max(0, Math.ceil((state.codeCooldownUntil - Date.now()) / 1000));
  btn.disabled = remain > 0;
  btn.textContent = remain > 0 ? `${remain}s 后重发` : '发送验证码';
}

function renderLogin() {
  const regEnabled = state.authConfig.registrationEnabled;
  const mode = regEnabled ? state.authMode : 'login';
  const registerForm = `
    <form id="register-form">
      <div class="field">
        <label>邮箱（同时作为登录用户名）</label>
        <input type="email" name="email" id="register-email" autocomplete="email" placeholder="name@example.com" required />
      </div>
      ${!state.authConfig.emailConfigured ? '<div class="msg error" style="margin-bottom:12px">管理员尚未配置邮件 SMTP，验证码暂时无法发送。</div>' : ''}
      <div class="field">
        <label>邮箱验证码</label>
        <div class="form-row">
          <input type="text" name="code" inputmode="numeric" maxlength="6" placeholder="6 位验证码" required style="flex:1;min-width:160px" />
          <button type="button" class="btn" data-action="send-code">发送验证码</button>
        </div>
      </div>
      <div class="grid-2">
        <div class="field">
          <label>密码（至少 8 位）</label>
          <input type="password" name="password" autocomplete="new-password" minlength="8" required />
        </div>
        <div class="field">
          <label>重复密码</label>
          <input type="password" name="confirmPassword" autocomplete="new-password" minlength="8" required />
        </div>
      </div>
      <button class="btn primary" type="submit" style="width:100%;justify-content:center">注册并登录</button>
    </form>
  `;
  const loginForm = `
    <form id="login-form">
      <div class="field">
        <label>用户名或邮箱</label>
        <input type="text" name="username" autocomplete="username" required autofocus />
      </div>
      <div class="field">
        <label>密码</label>
        <input type="password" name="password" autocomplete="current-password" required />
      </div>
      <button class="btn primary" type="submit" style="width:100%;justify-content:center">登录</button>
      <div class="login-error-slot" style="min-height:42px;margin-top:10px;display:flex;align-items:center">
        <div id="login-error" class="msg error" style="width:100%;${state.authError ? '' : 'display:none'}">${esc(state.authError)}</div>
      </div>
    </form>
  `;
  return `
    <div class="login-wrap">
      <div class="login-card">
        <div class="brand">
          <div class="brand-logo">O</div>
          <div>
            <h1>账号中心</h1>
            <p>客户端查看、订阅与能力授权</p>
          </div>
        </div>
        ${mode === 'register' ? registerForm : loginForm}
        <div class="login-extra-row">
          ${regEnabled ? `<button type="button" class="btn small login-alt-btn" data-auth-mode="${mode === 'register' ? 'login' : 'register'}">${mode === 'register' ? '返回登录' : '注册账号'}</button>` : '<span></span>'}
          <a class="login-marketing-link" href="./marketing" target="_blank" rel="noopener">查看产品介绍 →</a>
        </div>
        <p class="muted small" style="margin:14px 0 0;line-height:1.6">
          账号由管理员创建${regEnabled ? '，也可以使用邮箱验证码自助注册（注册后邮箱即用户名）' : ''}。登录后可在「我的客户端」查看并管理自己的客户端。
        </p>
      </div>
    </div>
  `;
}

function navButton(id, label) {
  return `<button type="button" data-tab="${id}" class="${state.activeTab === id ? 'active' : ''}">${esc(label)}</button>`;
}

function renderNav() {
  const admin = state.user?.role === 'admin';
  return `
    <nav class="nav">
      ${navButton('overview', '概览')}
      ${navButton('clients', '我的客户端')}
      ${navButton('subscription', '订阅')}
      ${navButton('orders', '我的订单')}
      ${navButton('guide', '使用教程')}
      ${admin ? '<div class="nav-sep"></div>' : ''}
      ${admin ? navButton('admin-users', '用户管理') : ''}
      ${admin ? navButton('admin-orders', '订单管理') : ''}
      ${admin ? navButton('admin-plans', '套餐管理') : ''}
      ${admin ? navButton('admin-codes', '兑换码') : ''}
      ${admin ? navButton('admin-payments', '收款设置') : ''}
      ${admin ? navButton('admin-settings', '系统设置') : ''}
      ${admin ? navButton('admin-audit', '审计日志') : ''}
    </nav>
  `;
}

function renderOverview() {
  const ent = state.entitlement || {};
  const core = state.core || {};
  const caps = ent.capabilityDetails || [];
  const enabledCaps = caps.filter((c) => c.enabled);
  return `
    <div class="page-head">
      <div>
        <h2>欢迎，${esc(state.user.displayName || state.user.username)}</h2>
        <p>${esc(state.user.username)} · ${esc(roleLabel(state.user.role))} · 管理你的能力、客户端与 MCP 接口</p>
      </div>
      <button class="btn" data-action="reload">刷新</button>
    </div>

    <div class="card">
      <h3>客户端安装</h3>
      <p class="card-sub">下载已绑定当前账号的专属安装包，解压后直接运行安装脚本即可；安装后的客户端会出现在「我的客户端」页面，只属于当前账号。</p>
      <div class="actions-row" style="margin-bottom:10px">
        <button class="btn" data-tab="clients">查看我的客户端</button>
      </div>
      <div class="card-sub" style="margin:14px 0 8px">客户端安装包（已写入当前账号的注册配置，每台机器下载一次）：</div>
      <div class="actions-row">
        <button class="btn primary" data-action="download-agent-package" data-os="windows" data-arch="amd64">下载 Windows 专属安装包</button>
        <button class="btn primary" data-action="download-agent-package" data-os="linux" data-arch="amd64">下载 Linux 专属安装包</button>
        <button class="btn" data-action="get-enroll">手动生成注册配置 JSON</button>
      </div>
      ${state.enrollData ? `
        <div class="copy-box">
          <div class="row">
            <b>客户端配置（一次性）</b>
            <div class="actions-row">
              <button class="btn small" data-copy="#enroll-config">复制 config.json</button>
              <a class="btn small" href="${esc((core.downloadsUrl || '') + 'ops-agent-windows-amd64.zip')}" target="_blank" rel="noopener">Windows 安装包</a>
              <a class="btn small" href="${esc((core.downloadsUrl || '') + 'ops-agent-linux-amd64.tar.gz')}" target="_blank" rel="noopener">Linux 安装包</a>
            </div>
          </div>
          <pre id="enroll-config" class="token-box mono" style="margin:0">${esc(JSON.stringify(state.enrollData.agentConfig, null, 2))}</pre>
          <div class="muted small" style="margin-top:6px">
            凭证有效期至 ${esc(fmtDate(state.enrollData.expiresAt))}；最多绑定 ${state.enrollData.maxClients ?? '不限'} 个客户端；安装后只有当前账号和平台管理员能看到。
          </div>
        </div>
      ` : ''}
    </div>

    <div class="card">
      <h3>我的能力</h3>
      <p class="card-sub">订阅生效期间可用；未付费或已过期的能力会在服务端被拒绝。</p>
      <div class="caps-list">
        ${caps.map((cap) => `
          <div class="cap-item ${cap.enabled ? '' : 'disabled'}">
            <div>
              <div class="name">${esc(cap.name)} <span class="pill">${esc(cap.id)}</span></div>
              <div class="desc">${esc(cap.description || '')}</div>
            </div>
            <span class="badge ${cap.enabled ? 'green' : ''}">${cap.enabled ? '已开通' : '未开通'}</span>
          </div>
        `).join('')}
      </div>
    </div>

    <div class="card">
      <h3>MCP 接口</h3>
      <p class="card-sub">真实 MCP 域名保存在服务端；客户端只连接账号中心的 MCP 网关。Key 跟随账号订阅权限，可随时撤销/重新生成。</p>
      ${!state.mcpGateway.capabilityGranted ? '<div class="msg error" style="margin-bottom:10px">当前账号/订阅未开通 MCP 接口能力 (mcp.invoke)。</div>' : !state.mcpGateway.enabled ? '<div class="msg error" style="margin-bottom:10px">管理员尚未启用 MCP 网关或配置上游。</div>' : ''}
      <div class="stat-line"><span class="k">MCP 网关地址</span><span class="mono">${esc(state.mcpGateway.url || '-')}</span></div>
      <div class="actions-row" style="margin:10px 0 12px">
        <button class="btn primary" data-action="create-mcp-key" ${(!state.mcpGateway.capabilityGranted || !state.mcpGateway.enabled) ? 'disabled' : ''}>生成 MCP Key</button>
      </div>
      ${state.mcpCreated ? `
        <div class="copy-box">
          <div class="row">
            <b>MCP Key（只显示这一次）</b>
            <div class="actions-row">
              <button class="btn small" data-copy="#mcp-config-text">复制客户端配置</button>
              <button class="btn small" data-copy="#mcp-key-text">复制 Key</button>
            </div>
          </div>
          <pre id="mcp-config-text" class="token-box mono" style="margin:0 0 8px">${esc(JSON.stringify(state.mcpCreated.mcpConfig, null, 2))}</pre>
          <div id="mcp-key-text" class="token-box mono">${esc(state.mcpCreated.key)}</div>
          <div class="muted small" style="margin-top:6px">
            如果客户端不支持自定义 Header，也可以使用带 key 的地址（安全性较低，注意不要泄露）：
            <span class="mono">${esc(state.mcpCreated.urlWithKey)}</span>
          </div>
        </div>
      ` : ''}
      ${state.mcpKeys.length ? `
        <div class="table-wrap">
          <table>
            <thead><tr><th>Key 前缀</th><th>备注</th><th>创建时间</th><th>最后使用</th><th>到期时间</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>
              ${state.mcpKeys.map((key) => `
                <tr>
                  <td class="mono">${esc(key.keyPrefix)}…</td>
                  <td>${esc(key.label || '-')}</td>
                  <td>${esc(fmtDate(key.createdAt))}</td>
                  <td>${esc(key.lastUsedAt ? fmtDate(key.lastUsedAt) : '从未使用')}</td>
                  <td>${esc(key.expiresAt ? fmtDate(key.expiresAt) : '跟随订阅')}</td>
                  <td>${key.active ? '<span class="badge green">有效</span>' : '<span class="badge red">已失效</span>'}</td>
                  <td>${key.revokedAt ? '-' : `<button class="btn small danger" data-revoke-mcp-key="${esc(key.id)}">撤销</button>`}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      ` : '<div class="muted small">暂无 MCP Key。</div>'}
    </div>
  `;
}

function renderGuide() {
  const steps = [
    {
      title: '注册并登录',
      body: '<p>注册时填写邮箱，<b>邮箱就是登录用户名</b>；输入邮箱验证码、密码和重复密码即可注册并自动登录。</p>',
    },
    {
      title: '下载并安装客户端',
      body: `
        <p>在「概览」点 <b>下载 Windows 专属安装包</b> 或 <b>下载 Linux 专属安装包</b>。每台机器单独下载一次，安装包内含账号凭证，不要转发。</p>
        <ul>
          <li>Windows：解压后右键 <code>install.bat</code>，选择「以管理员身份运行」。</li>
          <li>Linux：解压后执行 <code>sudo ./install-linux.sh</code>。</li>
        </ul>
        <p>安装后打开「我的客户端」，对应机器显示 <span class="badge green">在线</span> 即成功。</p>
      `,
    },
    {
      title: '开通或续费订阅',
      body: '<p>在「订阅」选择套餐，用微信扫码并按弹窗金额付款即可自动开通；也可使用兑换码开通。到期前续费会从当前到期时间顺延。</p>',
    },
    {
      title: '连接 AI（MCP）',
      body: `
        <p>在「概览」→「MCP 接口」点 <b>生成 MCP Key</b>（只显示一次，先复制保存），把生成的配置 JSON 填到 Claude / OpenCode 等 MCP 客户端。</p>
        <ul>
          <li>MCP 地址：<code>${esc(state.mcpGateway?.url || 'https://accounts.example.com/accounts/mcp')}</code></li>
          <li>请求头：<code>Authorization: Bearer &lt;MCP Key&gt;</code></li>
        </ul>
      `,
    },
    {
      title: '查看在线状态与使用记录',
      body: '<p>AI 通过 MCP 操作当前账号名下的客户端后，在「我的客户端」可查看在线状态、最后在线时间和「使用记录」；版本落后时点「升级」即可。</p>',
    },
  ];
  return `
    <div class="page-head">
      <div><h2>使用教程</h2><p>按顺序完成以下步骤即可。</p></div>
    </div>
    <div class="card guide-card">
      <ol class="guide-steps">
        ${steps.map((step, index) => `
          <li class="guide-step">
            <span class="guide-step-num">${index + 1}</span>
            <div class="guide-step-body">
              <h3>${esc(step.title)}</h3>
              ${step.body}
            </div>
          </li>
        `).join('')}
      </ol>
      <div class="guide-note">
        <b>离线排查：</b>确认安装脚本以管理员/Root 运行，机器可出站访问 443 端口；仍不在线时重新下载当前账号的专属安装包覆盖安装。
      </div>
    </div>
  `;
}

function hasCapability(id) {
  if (!state.user) return false;
  if (state.user.role === 'admin') return true;
  return (state.entitlement?.capabilities || []).includes(id);
}

function clientDisplayName(client) {
  return client?.displayName || client?.name || client?.hostname || client?.id || '';
}

function clientVersionOutdated(client) {
  return Boolean(state.latestAgentVersion && client?.version && client.version !== state.latestAgentVersion);
}

function clientStatusBadge(client) {
  const online = client?.status === 'online';
  return `<span class="badge ${online ? 'green' : 'red'}">${online ? '在线' : '离线'}</span>`;
}

function isJobActive(job) {
  return Boolean(job && ['queued', 'running', 'disconnected', 'exiting'].includes(job.status));
}

function stopClientTimers() {
  if (clientRefreshTimer) {
    clearTimeout(clientRefreshTimer);
    clientRefreshTimer = null;
  }
}

async function loadClientsTab({ silent = false } = {}) {
  if (!hasCapability('client.list')) {
    state.clients = [];
    state.clientsError = '';
    state.clientsLoading = false;
    return;
  }
  state.clientsLoading = true;
  state.clientsError = '';
  try {
    const [clientsRes, versionsRes] = await Promise.all([
      api('console/clients'),
      api('console/agent-versions').catch(() => null),
    ]);
    state.clients = clientsRes.clients || [];
    if (versionsRes?.version) state.latestAgentVersion = versionsRes.version;
    if (state.selectedClientId && !state.clients.some((client) => client.id === state.selectedClientId)) {
      state.selectedClientId = '';
      state.selectedClient = null;
    }
    if (!state.selectedClientId && state.clients.length) {
      state.selectedClientId = state.clients[0].id;
    }
    if (state.selectedClientId) {
      const id = state.selectedClientId;
      const [detailRes, jobsRes] = await Promise.all([
        api(`console/clients/${encodeURIComponent(id)}`),
        api(`console/clients/${encodeURIComponent(id)}/jobs`).catch(() => ({ jobs: [] })),
      ]);
      if (state.selectedClientId === id) {
        state.selectedClient = detailRes.client || null;
        if (state.selectedClient) {
          const idx = state.clients.findIndex((client) => client.id === id);
          if (idx >= 0) state.clients[idx] = { ...state.clients[idx], ...state.selectedClient };
        }
        state.clientJobs = jobsRes.jobs || [];
      }
    } else {
      state.selectedClient = null;
      state.clientJobs = [];
    }
  } catch (error) {
    state.clientsError = error.message || '加载客户端失败';
    if (!silent) toast(state.clientsError, 'error');
  } finally {
    state.clientsLoading = false;
  }
}

async function refreshSelectedClient({ remote = false, silent = false, loadJobs = false } = {}) {
  const id = state.selectedClientId;
  if (!id) return;
  if (remote) state.clientRefreshing = true;
  try {
    const data = await api(`console/clients/${encodeURIComponent(id)}${remote ? '?refresh=1' : ''}`);
    if (state.selectedClientId !== id) return;
    state.selectedClient = data.client || null;
    if (state.selectedClient) {
      const idx = state.clients.findIndex((client) => client.id === id);
      if (idx >= 0) state.clients[idx] = { ...state.clients[idx], ...state.selectedClient };
    }
    if (loadJobs) {
      const jobsRes = await api(`console/clients/${encodeURIComponent(id)}/jobs`).catch(() => ({ jobs: [] }));
      if (state.selectedClientId === id) state.clientJobs = jobsRes.jobs || [];
    }
    if (remote && !silent) toast('已刷新客户端信息');
  } catch (error) {
    if (!silent) toast(error.message, 'error');
  } finally {
    if (remote) state.clientRefreshing = false;
  }
}

async function loadClientJobs() {
  const id = state.selectedClientId;
  if (!id) return;
  try {
    const data = await api(`console/clients/${encodeURIComponent(id)}/jobs`);
    if (state.selectedClientId === id) state.clientJobs = data.jobs || [];
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function selectClient(id) {
  if (!id) return;
  stopClientTimers();
  state.selectedClientId = id;
  state.selectedClient = state.clients.find((client) => client.id === id) || null;
  state.clientJobs = [];
  render();
  await refreshSelectedClient({ loadJobs: true });
  if (state.activeTab === 'clients') render();
}

function renderClientJobs() {
  return `
    <div class="card client-section-card">
      <div class="client-section-head">
        <h3 style="margin:0">使用记录</h3>
        <button type="button" class="btn small" data-action="client-jobs-refresh">刷新</button>
      </div>
      ${state.clientJobs.length ? `
        <div class="table-wrap" style="margin-top:10px">
          <table>
            <thead><tr><th>任务 ID</th><th>状态</th><th>退出码</th><th>命令</th><th>创建时间</th></tr></thead>
            <tbody>
              ${state.clientJobs.map((job) => `
                <tr>
                  <td class="mono">${esc(job.id)}</td>
                  <td><span class="badge ${isJobActive(job) ? 'blue' : job.status === 'exited' && job.exitCode === 0 ? 'green' : 'red'}">${esc(job.status || '-')}</span></td>
                  <td>${job.exitCode === undefined || job.exitCode === null ? '-' : esc(job.exitCode)}</td>
                  <td class="job-command">${esc(job.command || '-')}</td>
                  <td>${esc(fmtDate(job.createdAt))}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      ` : '<div class="empty">暂无使用记录</div>'}
    </div>
  `;
}

function renderClientDetail(client) {
  const canManage = hasCapability('client.manage');
  const latest = state.latestAgentVersion;
  const outdated = clientVersionOutdated(client);
  const online = client.status === 'online';
  const upgradeDisabled = !canManage || !outdated || !online;
  const upgradeLabel = outdated ? `升级到 v${latest}` : (latest ? '已是最新' : '升级');
  const tags = Array.isArray(client.tags) && client.tags.length ? client.tags.join(', ') : '-';
  return `
    <div class="card client-detail-card">
      <div class="client-detail-head">
        <div>
          <h3 style="margin:0 0 6px">${esc(clientDisplayName(client))} ${clientStatusBadge(client)}</h3>
          <div class="muted small mono">${esc(client.id)}</div>
        </div>
        <div class="actions-row">
          <button type="button" class="btn small" data-action="reload-client-info" ${state.clientRefreshing ? 'disabled' : ''}>${state.clientRefreshing ? '刷新中...' : '刷新信息'}</button>
          <button type="button" class="btn small primary" data-action="upgrade-client" ${upgradeDisabled ? 'disabled' : ''} title="${esc(upgradeDisabled ? (outdated ? '客户端不在线或无权升级' : '已是最新版本') : '向客户端下发升级')}">${esc(upgradeLabel)}</button>
        </div>
      </div>
      <div class="info-grid">
        <div><span class="k">主机名</span><span>${esc(client.hostname || '-')}</span></div>
        <div><span class="k">IP</span><span>${esc(client.primaryIp || client.remoteAddress || '-')}</span></div>
        <div><span class="k">系统</span><span>${esc(client.os || '-')}</span></div>
        <div><span class="k">架构</span><span>${esc(client.arch || '-')}</span></div>
        <div><span class="k">Agent 版本</span><span>v${esc(client.version || '?')}${latest ? ` / 最新 v${esc(latest)}` : ''}</span></div>
        <div><span class="k">最后在线</span><span>${esc(fmtDate(client.lastSeen))}</span></div>
        <div><span class="k">标签</span><span>${esc(tags)}</span></div>
        <div><span class="k">状态</span><span>${online ? '在线' : '离线'}</span></div>
      </div>
    </div>
    ${renderClientJobs()}
  `;
}

function renderClients() {
  const canList = hasCapability('client.list');
  if (!canList) {
    return `
      <div class="page-head"><div><h2>我的客户端</h2><p>查看当前账号名下的客户端。</p></div></div>
      <div class="card"><div class="empty">当前账号未开通「查看客户端」能力，请先开通/续费订阅。</div></div>
    `;
  }
  return `
    <div class="page-head">
      <div><h2>我的客户端</h2><p>只显示当前账号名下的客户端；查看在线状态与使用记录。</p></div>
      <button class="btn" data-action="refresh-clients" ${state.clientsLoading ? 'disabled' : ''}>${state.clientsLoading ? '加载中...' : '刷新'}</button>
    </div>
    ${state.clientsError ? `<div class="msg error">${esc(state.clientsError)}</div>` : ''}
    ${state.clientsLoading && !state.clients.length ? '<div class="card"><div class="empty">正在加载客户端...</div></div>' : ''}
    ${!state.clientsLoading && !state.clients.length ? `
      <div class="card">
        <div class="empty">
          <div style="margin-bottom:10px">还没有绑定到当前账号的客户端。</div>
          <button type="button" class="btn primary" data-tab="overview">去下载专属安装包</button>
        </div>
      </div>
    ` : ''}
    ${state.clients.length ? `
      <div class="client-layout">
        <div class="card client-list-card">
          <h3>客户端 <span class="muted small">${state.clients.length}</span></h3>
          <div class="client-list">
            ${state.clients.map((client) => `
              <button type="button" class="client-item ${client.id === state.selectedClientId ? 'active' : ''}" data-select-client="${esc(client.id)}">
                <div class="client-item-top">
                  <span class="client-item-name">${esc(clientDisplayName(client))}</span>
                  ${clientStatusBadge(client)}
                </div>
                <div class="client-item-meta">
                  ${client.version ? `v${esc(client.version)}` : '版本未知'}
                  ${clientVersionOutdated(client) ? '<span class="badge yellow">可升级</span>' : ''}
                </div>
                <div class="client-item-meta">${esc(client.primaryIp || client.remoteAddress || '-')} · ${esc(client.os || '未知系统')}</div>
              </button>
            `).join('')}
          </div>
        </div>
        <div class="client-detail">${state.selectedClient ? renderClientDetail(state.selectedClient) : '<div class="card"><div class="empty">选择左侧客户端查看详情</div></div>'}</div>
      </div>
    ` : ''}
  `;
}

function renderSubscription() {
  const ent = state.entitlement || {};
  const caps = ent.capabilityDetails || [];
  const enabledCaps = caps.filter((c) => c.enabled);
  const expiryLine = ent.kind === 'admin'
    ? '管理员拥有全部能力'
    : ent.active
      ? `到期时间：${fmtDate(ent.expiresAt)}（剩余 ${formatHoursShort(ent.hoursLeft ?? (Number(ent.daysLeft) || 0) * 24)}）`
      : '免费试用/订阅已过期，请购买订阅或使用兑换码开通。';
  return `
    <div class="page-head">
      <div><h2>订阅</h2><p>查看当前订阅、使用兑换码开通，或选择套餐购买。</p></div>
      <button class="btn" data-action="reload">刷新</button>
    </div>

    <div class="card">
      <h3>当前订阅 ${statusBadge(ent)}</h3>
      <div class="stat-line"><span class="k">套餐</span><b>${esc(ent.planName || '-')}</b></div>
      <div class="stat-line"><span class="k">状态</span><span>${esc(ent.kind === 'admin' ? '平台管理员' : ent.kind === 'trial' ? '免费试用' : ent.kind === 'paid' ? '付费订阅' : '已过期')}</span></div>
      <div class="stat-line"><span class="k">有效期</span><span>${esc(expiryLine)}</span></div>
      <div class="stat-line"><span class="k">客户端额度</span><span>${ent.limits?.maxClients ?? '-'}</span></div>
      <div class="stat-line"><span class="k">并发任务</span><span>${ent.limits?.maxConcurrentJobs ?? '-'}</span></div>
      <div class="stat-line"><span class="k">已开通能力</span><span>${enabledCaps.length} / ${caps.length}</span></div>
      ${ent.active ? '<div class="muted small" style="margin-top:10px">同套餐续费会从当前到期时间顺延。</div>' : ''}
    </div>

    <div class="card">
      <h3>套餐与订阅</h3>
      <p class="card-sub">${state.authConfig.rewardPayConfigured ? '已启用微信打赏码收款：选择套餐后会弹窗显示专属付款金额（带随机小数尾数，用于自动匹配订单）和收款码，请按弹窗金额付款，到账后自动开通/顺延。' : (state.authConfig.wechatPayConfigured ? '已接入微信官方支付：选择套餐后弹出支付二维码，扫码支付成功后自动开通/顺延。' : (state.user?.role === 'admin' ? '当前未配置收款方式：下单后进入「订单管理」点「标记已支付」即可开通；在「收款设置」上传收款码后会自动启用。' : '当前未配置在线收款：创建订单后请联系管理员确认收款并开通；也可以使用兑换码立即开通。'))}</p>
      ${(!state.authConfig.rewardPayConfigured && !state.authConfig.wechatPayConfigured && state.user?.role === 'admin') ? '<div class="actions-row" style="margin-bottom:12px"><button class="btn small" data-tab="admin-payments">去配置收款方式</button></div>' : ''}
      <div class="form-row" style="margin-bottom:12px">
        <div class="field" style="flex:1;min-width:240px">
          <label>兑换码</label>
          <input type="text" id="redeem-code" placeholder="OPS-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" />
        </div>
        <button class="btn primary" data-action="redeem">兑换</button>
      </div>
      <div class="grid-3">
        ${state.plans.map((plan) => `
          <div class="plan-card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
              <h4>${esc(plan.name)}</h4>
              <span class="badge blue">${plan.capabilities.length} 项能力</span>
            </div>
            <div class="desc">${esc(plan.description || '')}</div>
            <div class="muted small">客户端 ${plan.limits?.maxClients ?? '-'} 个 · 并发任务 ${plan.limits?.maxConcurrentJobs ?? '-'}</div>
            <div class="plan-caps">
              ${(plan.capabilities || []).map((capId) => {
                const cap = state.catalog.find((item) => item.id === capId);
                return `<span class="plan-cap" title="${esc(capId)}">${esc(cap?.name || capId)}</span>`;
              }).join('')}
            </div>
            <div class="duration-row">
              <span>${esc(plan.durationLabel || formatDurationHours(plan.durationHours))}</span>
              <span style="display:flex;align-items:center;gap:8px">
                <span class="price">${esc(fmtMoney(plan.priceCents))}</span>
                <button class="btn small primary" data-buy-plan="${esc(plan.id)}">订阅</button>
              </span>
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

function renderOrders() {
  const rewardReady = Boolean(state.authConfig.rewardPayConfigured);
  const wechatReady = Boolean(state.authConfig.wechatPayConfigured);
  return `
    <div class="page-head">
      <div><h2>我的订单</h2><p>${rewardReady ? '微信打赏码订单请点「打开付款码」，按弹窗中的精确金额（含随机小数尾数）付款；到账后自动匹配订单并开通/顺延。' : (wechatReady ? '微信支付订单可打开支付码继续支付，支付成功后自动开通/顺延。' : '当前未配置在线收款：下单后请联系平台管理员确认收款，管理员在「订单管理」标记已支付后自动开通。')}</p></div>
      <button class="btn" data-action="reload">刷新</button>
    </div>
    <div class="card table-wrap">
      ${state.orders.length ? `
        <table>
          <thead><tr><th>订单号</th><th>套餐</th><th>时长</th><th>金额</th><th>支付方式</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead>
          <tbody>
            ${state.orders.map((order) => `
              <tr>
                <td class="mono">${esc(order.id)}</td>
                <td>${esc(order.planName || order.planId)}</td>
                <td>${esc(itemDurationText(order))}</td>
                <td>${esc(fmtMoney(order.amountCents))}</td>
                <td>${esc(paymentMethodLabel(order.paymentMethod))}</td>
                <td>
                  ${orderStatusBadge(order.status)}
                  ${order.transactionId ? `<div class="muted small mono">${esc(order.transactionId)}</div>` : ''}
                  ${order.paymentError ? `<div class="muted small" style="color:var(--red)">${esc(order.paymentError)}</div>` : ''}
                  ${order.status === 'refunded' ? `<div class="muted small">${esc(order.refundedAt ? fmtDate(order.refundedAt) : '已退款')}${order.refundDeductedHours ? ` · 已扣回 ${esc(order.refundDeductedHours)} 小时` : ''}${order.refundNote ? ` · ${esc(order.refundNote)}` : ''}</div>` : ''}
                </td>
                <td>${esc(fmtDate(order.createdAt))}</td>
                <td>
                  ${order.status === 'pending' && order.paymentMethod === 'reward' ? `<button class="btn small primary" data-show-reward-order="${esc(order.id)}">打开付款码</button>` : ''}
                  ${order.status === 'pending' && order.wechatCodeUrl ? `<button class="btn small primary" data-show-wechat-order="${esc(order.id)}">打开支付码</button>` : ''}
                  ${order.status === 'pending' && order.paymentMethod === 'wechat' && !order.wechatCodeUrl ? `<button class="btn small" data-sync-order="${esc(order.id)}">刷新状态</button>` : ''}
                  ${order.status === 'pending' && order.paymentMethod === 'manual' && !order.wechatCodeUrl ? '<span class="muted small">等待管理员确认收款</span>' : ''}
                  ${order.status === 'failed' ? '<span class="muted small">下单失败</span>' : ''}
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      ` : '<div class="empty">还没有订单</div>'}
    </div>
    <div class="card table-wrap">
      <h3>订阅与开通记录</h3>
      <p class="card-sub">订单支付、兑换码、管理员手动开通和免费试用等订阅变更都会记录在这里。</p>
      ${state.subscriptionRecords.length ? `
        <table>
          <thead><tr><th>时间</th><th>套餐</th><th>时长</th><th>来源</th><th>说明</th><th>到期时间</th></tr></thead>
          <tbody>
            ${state.subscriptionRecords.map((record) => `
              <tr>
                <td>${esc(fmtDate(record.createdAt))}</td>
                <td>${esc(record.planName || record.planId)}</td>
                <td>${esc(itemDurationText(record))}</td>
                <td><span class="badge ${record.source === 'refund' ? 'red' : record.source === 'admin' || record.source === 'adjust' ? 'purple' : record.source === 'wechat' || record.source === 'order' ? 'green' : 'blue'}">${esc(record.sourceLabel || record.source)}</span></td>
                <td>${esc(record.note || '-')}${record.orderId ? `<div class="muted small mono">订单 ${esc(record.orderId)}</div>` : ''}</td>
                <td>${esc(record.afterExpiresAt ? fmtDate(record.afterExpiresAt) : '-')}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      ` : '<div class="empty">暂无开通记录</div>'}
    </div>
  `;
}

function renderAdminUsers() {
  return `
    <div class="page-head">
      <div><h2>用户管理</h2><p>创建账号、分配角色、开通/延期、修改到期、清空订阅、重置密码。新用户默认有试用期。</p></div>
      <button class="btn" data-action="reload">刷新</button>
    </div>
    <div class="card">
      <h3>创建用户</h3>
      <form id="create-user-form" class="form-row">
        <div class="field"><label>用户名（留空默认同邮箱）</label><input type="text" name="username" placeholder="留空默认同邮箱" /></div>
        <div class="field"><label>显示名</label><input type="text" name="displayName" placeholder="可选" /></div>
        <div class="field"><label>邮箱</label><input type="email" name="email" placeholder="可选" /></div>
        <div class="field"><label>角色</label><select name="role"><option value="user">普通用户</option><option value="admin">管理员</option></select></div>
        <div class="field"><label>初始密码（留空自动生成）</label><input type="text" name="password" placeholder="留空自动生成" /></div>
        <div class="field"><label>试用天数（留空按系统设置）</label><input type="number" name="trialDays" min="0" max="3650" placeholder="默认" /></div>
        <button class="btn primary" type="submit">创建用户</button>
      </form>
      ${state.createdUser ? `
        <div class="msg ok" style="margin-top:12px">
          已创建用户 ${esc(state.createdUser.username)}${state.createdUser.initialPassword ? `，初始密码：<span class="mono">${esc(state.createdUser.initialPassword)}</span>（请立即保存）` : ''}
        </div>
      ` : ''}
    </div>
    <div class="card table-wrap">
      <table>
        <thead><tr><th>用户名</th><th>邮箱</th><th>角色</th><th>状态</th><th>当前权益</th><th>到期时间</th><th>操作</th></tr></thead>
        <tbody>
          ${state.adminUsers.map((user) => `
            <tr>
              <td>
                <div class="user-cell">
                  ${userAvatar(user, 'sm')}
                  <div>
                    <b>${esc(user.username)}</b>
                    <div class="muted small">${esc(user.displayName || '')}</div>
                    <div class="muted small mono">${esc(user.id)}</div>
                  </div>
                </div>
              </td>
              <td>${esc(user.email || '-')}</td>
              <td>${esc(roleLabel(user.role))}</td>
              <td>${user.status === 'active' ? '<span class="badge green">正常</span>' : '<span class="badge red">已禁用</span>'}</td>
              <td>${statusBadge(user.entitlement)} ${esc(user.entitlement?.planName || '')}</td>
              <td>${esc(user.entitlement?.expiresAt ? fmtDate(user.entitlement.expiresAt) : '-')}</td>
              <td>
                <div class="actions-row">
                  <button class="btn small primary" data-grant-user="${esc(user.id)}">开通/延期</button>
                  ${user.role !== 'admin' ? `
                    <button class="btn small" data-adjust-user="${esc(user.id)}">改到期</button>
                    <button class="btn small danger" data-clear-user="${esc(user.id)}">清空订阅</button>
                  ` : ''}
                  <button class="btn small" data-edit-user="${esc(user.id)}">编辑</button>
                  <button class="btn small" data-reset-user="${esc(user.id)}">重置密码</button>
                  <button class="btn small ${user.status === 'active' ? 'danger' : ''}" data-toggle-user="${esc(user.id)}" data-status="${user.status === 'active' ? 'disabled' : 'active'}">${user.status === 'active' ? '禁用' : '启用'}</button>
                </div>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderAdminOrders() {
  return `
    <div class="page-head">
      <div><h2>订单管理</h2><p>微信支付订单会自动开通；未配置微信支付或线下收款时，可在这里确认收款后手动开通。</p></div>
      <button class="btn" data-action="reload">刷新</button>
    </div>
    <div class="card table-wrap">
      ${state.adminOrders.length ? `
        <table>
          <thead><tr><th>订单号</th><th>用户</th><th>套餐</th><th>时长</th><th>金额</th><th>方式</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead>
          <tbody>
            ${state.adminOrders.map((order) => `
              <tr>
                <td class="mono">${esc(order.id)}</td>
                <td>${esc(order.username || order.userId)}</td>
                <td>${esc(order.planName || order.planId)}</td>
                <td>${esc(itemDurationText(order))}</td>
                <td>${esc(fmtMoney(order.amountCents))}</td>
                <td>${esc(paymentMethodLabel(order.paymentMethod))}</td>
                <td>
                  ${orderStatusBadge(order.status)}
                  ${order.transactionId ? `<div class="muted small mono">${esc(order.transactionId)}</div>` : ''}
                  ${order.paymentError ? `<div class="muted small" style="color:var(--red)">${esc(order.paymentError)}</div>` : ''}
                </td>
                <td>${esc(fmtDate(order.createdAt))}</td>
                <td>
                  <div class="actions-row">
                    ${['pending', 'failed'].includes(order.status) ? `
                      <button class="btn small primary" data-pay-order="${esc(order.id)}">标记已支付</button>
                      <button class="btn small danger" data-cancel-order="${esc(order.id)}">取消</button>
                    ` : ''}
                    ${order.paymentMethod === 'wechat' && ['pending', 'failed'].includes(order.status) ? `<button class="btn small" data-admin-sync-order="${esc(order.id)}">同步微信状态</button>` : ''}
                    ${order.status === 'paid' ? `
                      <span class="muted small">${esc(order.paidAt ? fmtDate(order.paidAt) : '已支付')}</span>
                      <button class="btn small danger" data-refund-order="${esc(order.id)}">退款/撤销</button>
                    ` : ''}
                  </div>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      ` : '<div class="empty">暂无订单</div>'}
    </div>
    <div class="card table-wrap">
      <h3>订阅与开通记录</h3>
      <p class="card-sub">所有用户的订单、兑换码、管理员开通等订阅变更记录。</p>
      ${state.adminSubscriptionRecords.length ? `
        <table>
          <thead><tr><th>时间</th><th>用户</th><th>套餐</th><th>时长</th><th>来源</th><th>说明</th><th>到期时间</th></tr></thead>
          <tbody>
            ${state.adminSubscriptionRecords.map((record) => `
              <tr>
                <td>${esc(fmtDate(record.createdAt))}</td>
                <td>${esc(record.username || record.userId)}</td>
                <td>${esc(record.planName || record.planId)}</td>
                <td>${esc(itemDurationText(record))}</td>
                <td><span class="badge ${record.source === 'refund' ? 'red' : record.source === 'admin' || record.source === 'adjust' ? 'purple' : record.source === 'wechat' || record.source === 'order' ? 'green' : 'blue'}">${esc(record.sourceLabel || record.source)}</span></td>
                <td>${esc(record.note || '-')}${record.orderId ? `<div class="muted small mono">订单 ${esc(record.orderId)}</div>` : ''}</td>
                <td>${esc(record.afterExpiresAt ? fmtDate(record.afterExpiresAt) : '-')}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      ` : '<div class="empty">暂无开通记录</div>'}
    </div>
  `;
}

function renderAdminPlans() {
  return `
    <div class="page-head">
      <div><h2>套餐管理</h2><p>新增、修改或删除套餐；每个套餐只设置一个时长，按小时填写（24 小时 = 1 天），保存后立即生效。</p></div>
      <button class="btn primary" data-action="create-plan">新增套餐</button>
    </div>
    ${state.adminPlans.map((plan) => {
      const hours = Number(plan.durationHours) || 24;
      const durationText = plan.durationLabel || formatDurationHours(hours);
      return `
        <div class="card">
          <form data-plan-form="${esc(plan.id)}">
            <div class="form-row" style="margin-bottom:10px">
              <div class="field" style="flex:1;min-width:180px"><label>套餐名称</label><input type="text" name="name" value="${esc(plan.name)}" required /></div>
              <div class="field" style="flex:2;min-width:240px"><label>描述</label><input type="text" name="description" value="${esc(plan.description || '')}" /></div>
              <div class="field"><label>客户端上限</label><input type="number" name="maxClients" min="0" value="${esc(plan.limits?.maxClients ?? 0)}" /></div>
              <div class="field"><label>并发任务</label><input type="number" name="maxConcurrentJobs" min="0" value="${esc(plan.limits?.maxConcurrentJobs ?? 0)}" /></div>
              <div class="field"><label>时长（小时，24 = 1 天）</label><input type="number" name="durationHours" min="1" max="87600" step="1" value="${esc(hours)}" required /></div>
              <div class="field"><label>价格（元）</label><input class="price-input" type="number" name="price" min="0" step="0.01" value="${((Number(plan.priceCents) || 0) / 100).toFixed(2)}" required /></div>
              <label style="display:flex;align-items:center;gap:6px;font-size:13px;margin-bottom:9px"><input type="checkbox" name="enabled" ${plan.enabled !== false ? 'checked' : ''} /> 启用</label>
              <button class="btn primary" type="submit">保存</button>
              <button class="btn small danger" type="button" data-action="delete-plan" data-delete-plan="${esc(plan.id)}">删除</button>
            </div>
            <div class="muted small" style="margin-bottom:12px">当前时长：${esc(durationText)}</div>
            <div>
              <div class="muted small" style="margin-bottom:6px">包含能力</div>
              <div class="checkbox-grid">
                ${state.adminCatalog.map((cap) => `
                  <label><input type="checkbox" name="cap" value="${esc(cap.id)}" ${plan.capabilities.includes(cap.id) ? 'checked' : ''} /> ${esc(cap.name)} <span class="muted small">${esc(cap.id)}</span></label>
                `).join('')}
              </div>
            </div>
          </form>
        </div>
      `;
    }).join('')}
  `;
}

function renderAdminCodes() {
  return `
    <div class="page-head">
      <div><h2>兑换码</h2><p>生成一次性/多次兑换码，发给用户后可立即开通对应套餐时长。</p></div>
      <button class="btn" data-action="reload">刷新</button>
    </div>
    <div class="card">
      <h3>生成兑换码</h3>
      <form id="create-code-form" class="form-row">
        <div class="field"><label>套餐</label><select name="planId">${state.plans.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}（${esc(p.durationLabel || formatDurationHours(p.durationHours))}）</option>`).join('')}</select></div>
        <div class="field"><label>最多使用次数</label><input type="number" name="maxUses" min="1" value="1" /></div>
        <div class="field"><label>有效期天数（留空永不过期）</label><input type="number" name="expiresInDays" min="1" placeholder="例如 30" /></div>
        <div class="field"><label>备注</label><input type="text" name="note" placeholder="可选" /></div>
        <button class="btn primary" type="submit">生成</button>
      </form>
      ${state.generatedCode ? `
        <div class="copy-box">
          <div class="row"><b>新兑换码</b><button class="btn small" data-copy="#generated-code">复制</button></div>
          <div id="generated-code" class="token-box mono">${esc(state.generatedCode)}</div>
        </div>
      ` : ''}
    </div>
    <div class="card table-wrap">
      <table>
        <thead><tr><th>前缀</th><th>套餐</th><th>时长</th><th>使用情况</th><th>有效期</th><th>创建时间</th><th>备注</th></tr></thead>
        <tbody>
          ${state.codes.map((code) => `
            <tr>
              <td class="mono">${esc(code.codePrefix)}…</td>
              <td>${esc(code.planId)}</td>
              <td>${esc(itemDurationText(code))}</td>
              <td>${code.usedCount} / ${code.maxUses}</td>
              <td>${esc(code.expiresAt ? fmtDate(code.expiresAt) : '永不过期')}</td>
              <td>${esc(fmtDate(code.createdAt))}</td>
              <td>${esc(code.note || '-')}</td>
            </tr>
          `).join('') || '<tr><td colspan="7" class="empty">暂无兑换码</td></tr>'}
        </tbody>
      </table>
    </div>
  `;
}

function renderAdminPayments() {
  const s = state.adminSettings || {};
  const rp = s.rewardPay || {};
  const wx = s.wechatPay || {};
  const notifyDefault = new URL('api/payments/wechat/notify', document.baseURI).href;
  const rewardCallbackBase = `${API_BASE}payments/reward/notify`;
  const rewardCallbackUrl = rewardCallbackBase;
  const rewardQrPreview = `${API_BASE}payments/reward/qr?t=${Date.now()}`;
  return `
    <div class="page-head"><div><h2>收款设置</h2><p>配置微信打赏码收款和微信官方支付方式；保存后立即生效。</p></div><button class="btn" data-action="reload">刷新</button></div>
    <form id="payments-form">
      <div class="card">
        <h3>微信打赏码收款 <span class="badge ${s.rewardPayConfigured ? 'green' : 'yellow'}">${s.rewardPayConfigured ? '已启用' : (rp.hasQrImage ? '已上传收款码 / 未启用' : '未配置')}</span></h3>
        <p class="card-sub">上传你的微信收款码。用户点击「订阅」时，系统会按套餐价格加上随机小数尾数生成专属应付金额，并在弹窗显示收款码；用户按该精确金额付款后，回调系统按金额自动匹配订单并开通/顺延。</p>
        <div class="form-row" style="margin-bottom:12px">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px"><input type="checkbox" name="rewardEnabled" ${rp.enabled ? 'checked' : ''} /> 启用微信打赏码收款（优先于微信官方支付）</label>
        </div>
        ${rp.hasQrImage ? `
          <div style="margin-bottom:12px">
            <div class="muted small" style="margin-bottom:6px">当前收款码</div>
            <img src="${esc(rewardQrPreview)}" alt="当前微信收款码" style="width:170px;height:170px;object-fit:contain;background:#fff;padding:6px;border-radius:8px;border:1px solid var(--border)" />
          </div>
        ` : ''}
        <div class="field">
          <label>上传微信收款码图片（PNG/JPG/WebP，不超过 1MB）${rp.hasQrImage ? '（不选则保持不变）' : ''}</label>
          <input type="file" name="rewardQrFile" id="reward-qr-file" accept="image/png,image/jpeg,image/webp,image/gif" />
        </div>
        <div class="grid-2">
          <div class="field">
            <label>签名密钥（与 wechat_payment 插件「收款设置 → 签名密钥」保持一致）</label>
            <div style="display:flex;gap:8px;align-items:center">
              <input type="text" name="rewardCallbackSecret" id="reward-secret-input" value="${esc(rp.callbackSecret || '')}" placeholder="留空自动生成" autocomplete="off" style="flex:1" />
              <button type="button" class="btn small" data-action="copy-reward-secret">复制</button>
            </div>
          </div>
          <div class="field">
            <label>金额随机尾数区间（分，1-99）</label>
            <div style="display:flex;gap:8px">
              <input type="number" name="rewardMinOffsetCents" min="1" max="99" value="${esc(rp.minOffsetCents ?? 1)}" />
              <input type="number" name="rewardMaxOffsetCents" min="1" max="99" value="${esc(rp.maxOffsetCents ?? 99)}" />
            </div>
          </div>
        </div>
        <div class="field">
          <label>付款弹窗提示文案</label>
          <input type="text" name="rewardInstruction" value="${esc(rp.instruction || '请使用微信扫描下方收款码，并在微信付款页面手动输入下方金额。')}" />
        </div>
        <div class="field">
          <label>回调地址（填到 wechat_payment 插件「收款设置 → 回调地址」）</label>
          <div style="display:flex;gap:8px;align-items:center">
            <input type="text" id="reward-callback-url" value="${esc(rewardCallbackUrl)}" readonly style="flex:1" />
            <button type="button" class="btn small" data-copy="#reward-callback-url">复制</button>
          </div>
        </div>
        <div class="muted small" style="line-height:1.7">
          wechat_payment 插件会携带 <span class="mono">X-Helper-Event: payment.received</span> 和 <span class="mono">X-Helper-Signature: sha256=&lt;HMAC-SHA256(签名密钥, 原始请求体)&gt;</span>。本接口验签后读取 <span class="mono">amount_cents</span>（分，优先）或 <span class="mono">amount</span>（元），按精确金额匹配待支付订单，再用 <span class="mono">id</span> 做幂等；<span class="mono">payment.test</span> 只返回测试成功，不会开通订单。
        </div>
      </div>

      <div class="card">
        <h3>微信支付 <span class="badge ${s.wechatPayConfigured ? 'green' : 'yellow'}">${s.wechatPayConfigured ? '已配置可用' : '未配置 / 手动订单'}</span></h3>
        <p class="card-sub">填写全部字段后自动启用微信 Native 扫码支付；未配置时订单仍可由管理员手动确认收款。回调地址填 <span class="mono">${esc(wx.notifyUrl || notifyDefault)}</span>。</p>
        <div class="grid-2">
          <div class="field"><label>AppID</label><input type="text" name="wxAppId" value="${esc(wx.appId || '')}" placeholder="微信支付关联的 AppID" /></div>
          <div class="field"><label>商户号 mchId</label><input type="text" name="wxMchId" value="${esc(wx.mchId || '')}" placeholder="商户号" /></div>
          <div class="field"><label>APIv3 密钥 ${wx.hasApiV3Key ? '（已配置）' : ''}</label><input type="password" name="wxApiV3Key" value="" placeholder="${wx.hasApiV3Key ? '已配置，留空保持不变' : '32 位 APIv3 密钥'}" /></div>
          <div class="field"><label>商户证书序列号</label><input type="text" name="wxMerchantSerialNo" value="${esc(wx.merchantSerialNo || '')}" /></div>
          <div class="field"><label>平台证书序列号（可选）</label><input type="text" name="wxPlatformSerialNo" value="${esc(wx.platformSerialNo || '')}" /></div>
          <div class="field"><label>回调地址 notifyUrl</label><input type="text" name="wxNotifyUrl" value="${esc(wx.notifyUrl || '')}" placeholder="${esc(notifyDefault)}" /></div>
          <div class="field"><label>API 基地址</label><input type="text" name="wxApiBase" value="${esc(wx.apiBase || 'https://api.mch.weixin.qq.com')}" /></div>
        </div>
        <div class="field">
          <label>商户私钥 PEM（apiclient_key.pem） ${wx.hasMerchantPrivateKey ? '（已配置，留空保持不变）' : ''}</label>
          <textarea name="wxMerchantPrivateKey" rows="4" placeholder="${wx.hasMerchantPrivateKey ? '已配置，留空保持不变' : '-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----'}"></textarea>
        </div>
        <div class="field">
          <label>微信支付平台证书/公钥 PEM ${wx.hasPlatformPublicKey ? '（已配置，留空保持不变）' : ''}</label>
          <textarea name="wxPlatformPublicKey" rows="4" placeholder="${wx.hasPlatformPublicKey ? '已配置，留空保持不变' : '-----BEGIN CERTIFICATE-----\n...或 BEGIN PUBLIC KEY...'}"></textarea>
        </div>
      </div>

      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button class="btn primary" type="submit">保存收款设置</button>
      </div>
    </form>
  `;
}

function renderAdminSettings() {
  const s = state.adminSettings || {};
  const reg = s.registration || {};
  const email = s.email || {};
  const mg = s.mcpGateway || {};
  const mgDays = mg.keyTtlSec ? Number((Number(mg.keyTtlSec) / 86400).toFixed(2)) : 0;
  return `
    <div class="page-head"><div><h2>系统设置</h2><p>试用、注册邮件与 MCP 网关配置；收款方式请到「收款设置」页面配置。</p></div></div>
    <form id="settings-form">
      <div class="card">
        <h3>基础设置</h3>
        <div class="grid-2">
          <div class="field"><label>新用户默认试用天数</label><input type="number" name="trialDays" min="0" max="3650" value="${esc(s.trialDays ?? 7)}" /></div>
          <div class="field"><label>试用套餐</label><select name="trialPlanId">${state.plans.map((p) => `<option value="${esc(p.id)}" ${s.trialPlanId === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></div>
          <div class="field"><label>访问凭证有效期（秒）</label><input type="number" name="tokenTtlSec" min="30" value="${esc(s.tokenTtlSec ?? 3600)}" /></div>
          <div class="field"><label>登录会话有效期（秒）</label><input type="number" name="sessionTtlSec" min="30" value="${esc(s.sessionTtlSec ?? 604800)}" /></div>
          <div class="field"><label>安装注册凭证有效期（秒）</label><input type="number" name="enrollmentTtlSec" min="30" value="${esc(s.enrollmentTtlSec ?? 86400)}" /></div>
        </div>
      </div>

      <div class="card">
        <h3>注册与邮箱验证 <span class="badge ${reg.enabled ? 'green' : ''}">${reg.enabled ? '已开启' : '默认关闭'}</span> <span class="badge ${s.emailConfigured ? 'green' : 'yellow'}">${s.emailConfigured ? 'SMTP 已配置' : 'SMTP 未配置'}</span></h3>
        <p class="card-sub">默认关闭注册；开启后用户在登录页通过邮箱验证码注册。保存后立即生效。</p>
        <div class="form-row" style="margin-bottom:12px">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px"><input type="checkbox" name="regEnabled" ${reg.enabled ? 'checked' : ''} /> 允许新用户注册</label>
        </div>
        <div class="form-row" style="margin-bottom:14px">
          <div class="field"><label>验证码有效期（秒）</label><input type="number" name="codeTtlSec" min="60" max="3600" value="${esc(reg.codeTtlSec ?? 600)}" /></div>
          <div class="field"><label>重发冷却（秒）</label><input type="number" name="resendCooldownSec" min="10" max="3600" value="${esc(reg.resendCooldownSec ?? 60)}" /></div>
          <div class="field"><label>每邮箱每小时上限</label><input type="number" name="maxCodesPerHour" min="1" max="100" value="${esc(reg.maxCodesPerHour ?? 5)}" /></div>
        </div>
        <div class="grid-2">
          <div class="field"><label>SMTP 主机</label><input type="text" name="emailHost" value="${esc(email.host || '')}" placeholder="例如 smtp.qq.com" /></div>
          <div class="field"><label>SMTP 端口</label><input type="number" name="emailPort" min="1" max="65535" value="${esc(email.port ?? 465)}" /></div>
          <div class="field"><label>SMTP 用户名</label><input type="text" name="emailUser" value="${esc(email.user || '')}" placeholder="发件账号" /></div>
          <div class="field"><label>SMTP 密码/授权码 ${email.hasPassword ? '（已配置）' : ''}</label><input type="password" name="emailPassword" value="" placeholder="${email.hasPassword ? '已配置，留空保持不变' : 'SMTP 密码或授权码'}" /></div>
          <div class="field"><label>发件人邮箱</label><input type="email" name="emailFrom" value="${esc(email.from || '')}" placeholder="例如 noreply@example.com" /></div>
          <div class="field"><label>发件人名称（可选）</label><input type="text" name="emailFromName" value="${esc(email.fromName || '')}" placeholder="留空只显示发件邮箱" /></div>
        </div>
        <div class="actions-row" style="margin-top:8px">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px"><input type="checkbox" name="emailSecure" ${email.secure !== false ? 'checked' : ''} /> 直连 SSL（如 465）</label>
          <label style="display:flex;align-items:center;gap:6px;font-size:13px"><input type="checkbox" name="emailRequireTls" ${email.requireTls ? 'checked' : ''} /> 明文端口强制 STARTTLS（如 587）</label>
          <button type="button" class="btn small" data-action="test-email">发送测试邮件</button>
        </div>
      </div>

      <div class="card">
        <h3>MCP 网关（隐藏真实 MCP 域名）</h3>
        <p class="card-sub">用户只拿到账号中心的 MCP 地址和用户 Key；服务端按这里配置的真实域名/IP 转发，支持填 IP 直连 + 域名做 Host/SNI。</p>
        <div class="form-row" style="margin-bottom:10px">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px"><input type="checkbox" name="mgEnabled" ${mg.enabled !== false ? 'checked' : ''} /> 启用 MCP 网关</label>
        </div>
        <div class="grid-2">
          <div class="field"><label>真实 MCP 协议</label><select name="mgScheme"><option value="https" ${mg.upstreamScheme !== 'http' ? 'selected' : ''}>https</option><option value="http" ${mg.upstreamScheme === 'http' ? 'selected' : ''}>http</option></select></div>
          <div class="field"><label>真实 MCP 域名</label><input type="text" name="mgDomain" value="${esc(mg.upstreamDomain || '')}" placeholder="例如 mcp.example.com" /></div>
          <div class="field"><label>真实 MCP IP（可选，填了直连该 IP）</label><input type="text" name="mgIp" value="${esc(mg.upstreamIp || '')}" placeholder="例如 203.0.113.10" /></div>
          <div class="field"><label>真实 MCP 端口</label><input type="number" name="mgPort" min="1" max="65535" value="${esc(mg.upstreamPort ?? 443)}" /></div>
          <div class="field"><label>真实 MCP 路径</label><input type="text" name="mgPath" value="${esc(mg.upstreamPath || '/mcp')}" placeholder="/ops/mcp" /></div>
          <div class="field"><label>对外网关地址（展示给用户）</label><input type="text" name="mgPublicUrl" value="${esc(mg.publicUrl || '')}" placeholder="https://accounts.example.com/accounts/mcp" /></div>
          <div class="field"><label>MCP Key 最长有效期（天，0=跟随订阅）</label><input type="number" name="mgKeyTtlDays" min="0" step="1" value="${esc(mgDays)}" /></div>
        </div>
      </div>

      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button class="btn primary" type="submit">保存全部设置</button>
      </div>
    </form>
  `;
}

function renderAdminAudit() {
  return `
    <div class="page-head">
      <div><h2>审计日志</h2><p>最近 200 条账号、订单、套餐和令牌操作记录。</p></div>
      <button class="btn" data-action="reload">刷新</button>
    </div>
    <div class="card table-wrap">
      ${state.audit.length ? `
        <table>
          <thead><tr><th>时间</th><th>动作</th><th>摘要</th></tr></thead>
          <tbody>
            ${state.audit.map((row) => `
              <tr>
                <td>${esc(fmtDate(row.ts))}</td>
                <td class="mono">${esc(row.action)}</td>
                <td class="mono">${esc(JSON.stringify(Object.fromEntries(Object.entries(row).filter(([k]) => !['ts','action'].includes(k)))))}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      ` : '<div class="empty">暂无审计记录</div>'}
    </div>
  `;
}

function renderContent() {
  switch (state.activeTab) {
    case 'guide': return renderGuide();
    case 'clients': return renderClients();
    case 'subscription': return renderSubscription();
    case 'orders': return renderOrders();
    case 'admin-users': return renderAdminUsers();
    case 'admin-orders': return renderAdminOrders();
    case 'admin-plans': return renderAdminPlans();
    case 'admin-codes': return renderAdminCodes();
    case 'admin-payments': return renderAdminPayments();
    case 'admin-settings': return renderAdminSettings();
    case 'admin-audit': return renderAdminAudit();
    default: return renderOverview();
  }
}

function render() {
  const app = $('#app');
  if (state.loading) {
    app.innerHTML = '<div class="boot">正在加载...</div>';
    return;
  }
  if (!state.user) {
    app.innerHTML = renderLogin();
    updateCodeButton();
    return;
  }
  app.innerHTML = `
    <header class="header">
      <div class="brand">
        <div class="brand-logo">O</div>
        <div>
          <h1 style="font-size:17px">账号中心</h1>
          <p>客户端、订阅与账号管理</p>
        </div>
      </div>
      <div class="header-right">
        <div class="user-chip" title="当前登录账号">
          ${userAvatar(state.user)}
          <span class="user-chip-text">
            <span class="user-name">${esc(state.user.displayName || state.user.username)}</span>
            ${accountHandle(state.user) && accountHandle(state.user) !== (state.user.displayName || state.user.username) ? `<span class="user-handle">${esc(accountHandle(state.user))}</span>` : ''}
          </span>
          <span class="role">${esc(roleLabel(state.user.role))}</span>
        </div>
        <button class="btn small" data-action="change-password">改密</button>
        <button class="btn small" data-action="logout">退出</button>
      </div>
    </header>
    <div class="layout">
      ${renderNav()}
      <main class="content">${renderContent()}</main>
    </div>
  `;
}

async function switchTab(tab) {
  state.activeTab = tab;
  if (tab !== 'clients') stopClientTimers();
  if (tab === 'clients') {
    render();
    await loadClientsTab();
    if (state.activeTab === 'clients') render();
    return;
  }
  if (tab === 'orders') {
    try {
      await Promise.all([refreshOrders(), refreshSubscriptionRecords()]);
    } catch (error) { toast(error.message, 'error'); }
  } else if (tab.startsWith('admin-')) {
    try {
      await refreshAdminData(tab);
      if (tab === 'admin-orders') await refreshAdminSubscriptionRecords();
    } catch (error) { toast(error.message, 'error'); }
  }
  render();
}

async function reloadCurrent() {
  try {
    await refreshMe();
    await loadBase();
    await refreshMcpKeys();
    if (state.activeTab === 'clients') {
      await loadClientsTab();
    } else if (state.activeTab === 'orders') {
      await Promise.all([refreshOrders(), refreshSubscriptionRecords()]);
    } else if (state.activeTab.startsWith('admin-')) {
      await refreshAdminData(state.activeTab);
      if (state.activeTab === 'admin-orders') await refreshAdminSubscriptionRecords();
      if (state.activeTab === 'admin-codes') await loadBase();
    }
  } catch (error) {
    toast(error.message, 'error');
  }
  render();
}

function setLoginError(message = '') {
  state.authError = message;
  const el = document.querySelector('#login-error');
  if (!el) return;
  el.textContent = message;
  el.style.display = message ? '' : 'none';
}

async function postLogin(username, password) {
  setLoginError('');
  try {
    const data = await api('auth/login', { method: 'POST', body: { username, password } });
    state.authError = '';
    state.user = data.user;
    state.entitlement = data.entitlement;
    await loadBase();
    await refreshMcpKeys();
    state.activeTab = 'overview';
    render();
  } catch (error) {
    // 不重绘整个页面：保留输入框和焦点，仅在原位显示错误。
    setLoginError(error.message || '登录失败');
  }
}

function closeWechatModal() {
  if (wechatPollTimer) {
    clearInterval(wechatPollTimer);
    wechatPollTimer = null;
  }
  if (wechatModal) {
    wechatModal.remove();
    wechatModal = null;
  }
}

function updateWechatModalStatus(text, color = 'var(--muted)') {
  const el = document.querySelector('#wechat-pay-status');
  if (el) {
    el.textContent = text;
    el.style.color = color;
  }
}

async function syncWechatOrder(orderId, { admin = false } = {}) {
  try {
    const data = await api(admin ? `admin/orders/${encodeURIComponent(orderId)}/sync` : `orders/${encodeURIComponent(orderId)}/sync`, {
      method: 'POST',
      body: {},
    });
    if (data.paid) {
      updateWechatModalStatus('支付成功，正在开通订阅...', 'var(--green)');
      closeWechatModal();
      toast('支付成功，订阅已开通/顺延');
      await refreshMe();
      await loadBase();
      if (state.activeTab === 'admin-orders') await refreshAdminData('admin-orders');
      if (state.activeTab === 'orders') {
        await Promise.all([refreshOrders(), refreshSubscriptionRecords()]);
      }
      if (state.activeTab === 'admin-orders') await refreshAdminSubscriptionRecords();
      render();
      return true;
    }
    updateWechatModalStatus(`等待支付（${data.tradeState || '未支付'}）`, 'var(--yellow)');
    return false;
  } catch (error) {
    updateWechatModalStatus(`查询失败：${error.message}`, 'var(--red)');
    return false;
  }
}

function closeRewardModal() {
  if (rewardPollTimer) {
    clearInterval(rewardPollTimer);
    rewardPollTimer = null;
  }
  if (rewardModal) {
    rewardModal.remove();
    rewardModal = null;
  }
}

function updateRewardModalStatus(text, color = 'var(--muted)') {
  const el = document.querySelector('#reward-pay-status');
  if (el) {
    el.textContent = text;
    el.style.color = color;
  }
}

async function checkRewardOrder(orderId) {
  if (rewardChecking) return false;
  rewardChecking = true;
  try {
    const data = await api(`orders/${encodeURIComponent(orderId)}`);
    const order = data.order;
    if (!order) return false;
    if (order.status === 'paid') {
      closeRewardModal();
      toast('付款成功，订阅已开通/顺延');
      await refreshMe();
      await loadBase();
      await refreshOrders();
      if (state.activeTab === 'orders') await refreshSubscriptionRecords();
      if (state.activeTab === 'clients') await loadClientsTab({ silent: true });
      render();
      return true;
    }
    if (order.status === 'cancelled' || order.status === 'failed') {
      updateRewardModalStatus(`订单状态：${order.status}`, 'var(--red)');
      return false;
    }
    return false;
  } catch (error) {
    updateRewardModalStatus(`查询订单状态失败：${error.message}`, 'var(--red)');
    return false;
  } finally {
    rewardChecking = false;
  }
}

async function openRewardModal(order) {
  closeRewardModal();
  closeWechatModal();
  if (!order) return;
  let cfg;
  try {
    cfg = await api('payments/reward/config');
  } catch (error) {
    toast(error.message, 'error');
    return;
  }
  if (!cfg.enabled || !cfg.qrUrl) {
    toast('微信打赏码收款未配置收款码', 'warn');
    return;
  }
  const baseCents = Number(order.baseAmountCents ?? order.amountCents);
  const offsetCents = Math.max(0, Number(order.amountCents) - baseCents);
  const payableText = fmtMoney(order.amountCents);
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal" style="width:min(460px,100%)">
      <h3>微信扫码付款</h3>
      <div class="stat-line"><span class="k">订单</span><span class="mono">${esc(order.id)}</span></div>
      <div class="stat-line"><span class="k">套餐</span><span>${esc(order.planName)} · ${esc(order.durationLabel)}</span></div>
      ${offsetCents > 0 ? `
        <div class="stat-line"><span class="k">订阅原价</span><span>${esc(fmtMoney(baseCents))}</span></div>
        <div class="stat-line"><span class="k">随机匹配尾数</span><span>+${esc(fmtMoney(offsetCents))}</span></div>
      ` : ''}
      <div style="text-align:center;padding:12px 0 4px">
        <div class="muted small">请在微信付款页面手动输入以下精确金额</div>
        <div style="font-size:30px;font-weight:800;color:var(--yellow);letter-spacing:1px">${esc(payableText)}</div>
      </div>
      <div style="display:flex;justify-content:center;padding:10px;background:#fff;border-radius:10px;margin:8px 0">
        <img src="${esc(cfg.qrUrl)}" alt="微信收款码" style="width:240px;height:240px;object-fit:contain;display:block" />
      </div>
      <div style="font-size:13px;color:var(--text);line-height:1.6;margin-bottom:6px">${esc(cfg.instruction || '请使用微信扫描上方收款码，并在微信付款页面手动输入下方金额。')}</div>
      <div class="msg" style="margin-bottom:8px;line-height:1.7">
        请使用微信扫一扫扫描上方收款码，<b>手动输入 ${esc(payableText)}</b> 付款。金额含随机小数尾数，用于自动匹配当前订阅。<br />
        注意事项：① 请勿修改付款金额，必须精确到分；② 付款期间请保持本弹窗打开，到账后会自动开通/顺延；③ 如已付款但状态未更新，请点击「我已付款，刷新状态」或稍等几秒；④ 若长时间未开通，请联系管理员并提供订单号 <span class="mono">${esc(order.id)}</span>。
      </div>
      <div id="reward-pay-status" style="text-align:center;font-size:13px;color:var(--yellow);margin-bottom:8px">等待付款，到账后自动开通</div>
      <div class="modal-actions">
        <button type="button" class="btn" data-close-reward>关闭</button>
        <button type="button" class="btn primary" data-sync-reward>我已付款，刷新状态</button>
      </div>
    </div>
  `;
  document.body.appendChild(mask);
  rewardModal = mask;
  mask.querySelector('[data-close-reward]').addEventListener('click', closeRewardModal);
  mask.querySelector('[data-sync-reward]').addEventListener('click', async () => {
    updateRewardModalStatus('正在查询付款状态...', 'var(--muted)');
    const paid = await checkRewardOrder(order.id);
    if (!paid && rewardModal) {
      updateRewardModalStatus(`暂未收到 ${payableText} 的到账回调：请确认已按精确金额付款；如已付款仍未开通请联系管理员（订单 ${order.id}）`, 'var(--yellow)');
    }
  });
  mask.addEventListener('click', (event) => {
    if (event.target === mask) closeRewardModal();
  });
  rewardPollTimer = setInterval(() => {
    if (!rewardModal) return;
    checkRewardOrder(order.id);
  }, 3000);
}

function openWechatModal(order) {
  closeWechatModal();
  if (!order?.wechatCodeUrl) {
    toast('订单没有可用的微信支付码', 'warn');
    return;
  }
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal" style="width:min(440px,100%)">
      <h3>微信扫码支付</h3>
      <div class="stat-line"><span class="k">订单</span><span class="mono">${esc(order.id)}</span></div>
      <div class="stat-line"><span class="k">套餐</span><span>${esc(order.planName)} · ${esc(order.durationLabel)}</span></div>
      <div class="stat-line"><span class="k">金额</span><b>${esc(fmtMoney(order.amountCents))}</b></div>
      <div id="wechat-qr" style="display:flex;justify-content:center;padding:12px;background:#fff;border-radius:10px;margin:12px 0"></div>
      <div id="wechat-pay-status" style="text-align:center;font-size:13px;color:var(--yellow);margin-bottom:8px">请使用微信扫一扫完成支付，支付成功后自动开通</div>
      <div class="modal-actions">
        <button type="button" class="btn" data-close-wechat>关闭</button>
        <button type="button" class="btn primary" data-sync-wechat>我已支付，刷新状态</button>
      </div>
    </div>
  `;
  document.body.appendChild(mask);
  wechatModal = mask;
  const qrBox = mask.querySelector('#wechat-qr');
  try {
    if (typeof qrcode !== 'function') throw new Error('QR library missing');
    const qr = qrcode(0, 'M');
    qr.addData(order.wechatCodeUrl);
    qr.make();
    qrBox.innerHTML = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
  } catch {
    qrBox.innerHTML = `<div class="mono small" style="color:#111;padding:10px;word-break:break-all">${esc(order.wechatCodeUrl)}</div>`;
  }
  mask.querySelector('[data-close-wechat]').addEventListener('click', closeWechatModal);
  mask.querySelector('[data-sync-wechat]').addEventListener('click', () => syncWechatOrder(order.id));
  mask.addEventListener('click', (event) => {
    if (event.target === mask) closeWechatModal();
  });
  wechatPollTimer = setInterval(() => {
    if (!wechatModal) return;
    syncWechatOrder(order.id);
  }, 4000);
}

function openModal({ title, fields, submitText = '确定', danger = false, onSubmit }) {
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  const fieldsHtml = fields.map((f) => {
    if (f.type === 'select') {
      return `<div class="field"><label>${esc(f.label)}</label><select name="${esc(f.name)}">${(f.options || []).map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(f.value ?? '') ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select></div>`;
    }
    if (f.type === 'textarea') {
      return `<div class="field"><label>${esc(f.label)}</label><textarea name="${esc(f.name)}" rows="${f.rows || 4}">${esc(f.value ?? '')}</textarea></div>`;
    }
    if (f.type === 'checkbox') {
      return `<div class="field"><label style="display:flex;align-items:center;gap:7px;cursor:pointer;color:var(--text)"><input type="checkbox" name="${esc(f.name)}" ${f.value ? 'checked' : ''} style="width:auto" /> ${esc(f.label)}</label></div>`;
    }
    return `<div class="field"><label>${esc(f.label)}</label><input type="${esc(f.type || 'text')}" name="${esc(f.name)}" value="${esc(f.value ?? '')}" ${f.required ? 'required' : ''} ${f.min !== undefined ? `min="${f.min}"` : ''} ${f.max !== undefined ? `max="${f.max}"` : ''} ${f.step !== undefined ? `step="${f.step}"` : ''} placeholder="${esc(f.placeholder || '')}" /></div>`;
  }).join('');
  mask.innerHTML = `
    <div class="modal">
      <h3>${esc(title)}</h3>
      <form>
        ${fieldsHtml}
        <div class="modal-actions">
          <button type="button" class="btn" data-cancel>取消</button>
          <button type="submit" class="btn ${danger ? 'danger' : 'primary'}">${esc(submitText)}</button>
        </div>
      </form>
    </div>
  `;
  document.body.appendChild(mask);
  const close = () => mask.remove();
  mask.querySelector('[data-cancel]').addEventListener('click', close);
  mask.addEventListener('click', (event) => { if (event.target === mask) close(); });
  mask.querySelector('form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const fd = new FormData(event.target);
    const values = {};
    for (const f of fields) {
      if (f.type === 'checkbox') {
        const input = event.target.querySelector(`input[name="${f.name}"]`);
        values[f.name] = Boolean(input?.checked);
      } else {
        values[f.name] = fd.get(f.name);
      }
    }
    try {
      await onSubmit(values);
      close();
    } catch (error) {
      toast(error.message, 'error');
    }
  });
}

async function copyFromSelector(selector) {
  const el = document.querySelector(selector);
  if (!el) return;
  const text = el.textContent || '';
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('已复制');
  }
}

// 全局点击委托
$('#app').addEventListener('click', async (event) => {
  const tabBtn = event.target.closest('[data-tab]');
  if (tabBtn) {
    await switchTab(tabBtn.dataset.tab);
    return;
  }
  const authModeBtn = event.target.closest('[data-auth-mode]');
  if (authModeBtn) {
    state.authMode = authModeBtn.dataset.authMode === 'register' ? 'register' : 'login';
    state.authError = '';
    render();
    return;
  }
  const copyBtn = event.target.closest('[data-copy]');
  if (copyBtn) {
    await copyFromSelector(copyBtn.dataset.copy);
    return;
  }
  const buyBtn = event.target.closest('[data-buy-plan]');
  if (buyBtn) {
    buyBtn.disabled = true;
    try {
      const data = await api('orders', { method: 'POST', body: { planId: buyBtn.dataset.buyPlan } });
      const order = data.order;
      if (order?.status === 'paid') {
        toast(data.message || '订单已支付，订阅已开通');
        await refreshMe();
        await loadBase();
        await refreshOrders();
        if (state.activeTab === 'orders') await refreshSubscriptionRecords();
        buyBtn.disabled = false;
        render();
      } else if (order?.paymentMethod === 'reward') {
        await refreshOrders();
        buyBtn.disabled = false;
        await openRewardModal(order);
      } else if (order?.wechatCodeUrl) {
        await refreshOrders();
        openWechatModal(order);
        buyBtn.disabled = false;
      } else {
        toast(data.message || '订单已创建');
        state.activeTab = 'orders';
        await refreshOrders();
        render();
      }
    } catch (error) {
      toast(error.message, 'error');
      buyBtn.disabled = false;
    }
    return;
  }
  const action = event.target.closest('[data-action]')?.dataset.action;
  if (action === 'copy-reward-secret') {
    const input = document.querySelector('#reward-secret-input');
    const text = input?.value || '';
    if (!text) {
      toast('尚未生成签名密钥，请先保存设置', 'warn');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast('签名密钥已复制');
    } catch {
      input?.select?.();
      toast('复制失败，请手动复制输入框内容', 'warn');
    }
    return;
  }
  const selectClientBtn = event.target.closest('[data-select-client]');
  if (selectClientBtn) {
    await selectClient(selectClientBtn.dataset.selectClient);
    return;
  }
  if (action === 'refresh-clients') {
    state.clientsLoading = true;
    render();
    await loadClientsTab();
    if (state.activeTab === 'clients') render();
    return;
  }
  if (action === 'reload-client-info') {
    await refreshSelectedClient({ remote: true, loadJobs: true });
    if (state.activeTab === 'clients') render();
    return;
  }
  if (action === 'upgrade-client') {
    const client = state.selectedClient;
    if (!client) return;
    const targetVersion = state.latestAgentVersion || '最新版';
    if (!window.confirm(`确定向客户端「${clientDisplayName(client)}」下发升级吗？\n当前版本：${client.version || '未知'}\n目标版本：${targetVersion}\n升级过程中客户端会短暂离线并自动恢复。`)) return;
    const btn = event.target.closest('[data-action="upgrade-client"]');
    if (btn) btn.disabled = true;
    try {
      const data = await api(`console/clients/${encodeURIComponent(client.id)}/upgrade`, { method: 'POST', body: {} });
      toast(`已下发升级：${data.from || client.version || '?'} → ${data.to || targetVersion}`);
      if (clientRefreshTimer) {
        clearTimeout(clientRefreshTimer);
        clientRefreshTimer = null;
      }
      const id = client.id;
      clientRefreshTimer = setTimeout(async () => {
        clientRefreshTimer = null;
        if (state.activeTab === 'clients' && state.selectedClientId === id) {
          await loadClientsTab({ silent: true });
          if (state.activeTab === 'clients') render();
        }
      }, 8000);
    } catch (error) {
      toast(error.message, 'error');
      if (btn) btn.disabled = false;
    }
    return;
  }
  if (action === 'client-jobs-refresh') {
    await loadClientJobs();
    if (state.activeTab === 'clients') render();
    return;
  }
  if (action === 'change-password') {
    openModal({
      title: '修改密码',
      fields: [
        { name: 'currentPassword', label: '当前密码', type: 'password', value: '', required: true },
        { name: 'newPassword', label: '新密码（至少 8 位）', type: 'password', value: '', required: true },
      ],
      submitText: '保存',
      onSubmit: async (values) => {
        await api('auth/change-password', {
          method: 'POST',
          body: { currentPassword: values.currentPassword, newPassword: values.newPassword },
        });
        toast('密码已修改');
      },
    });
    return;
  }
  if (action === 'logout') {
    try { await api('auth/logout', { method: 'POST' }); } catch { /* ignore */ }
    closeWechatModal();
    closeRewardModal();
    stopClientTimers();
    state.user = null;
    state.entitlement = null;
    state.activeTab = 'overview';
    state.tokenData = null;
    state.enrollData = null;
    state.mcpKeys = [];
    state.mcpCreated = null;
    state.clients = [];
    state.selectedClientId = '';
    state.selectedClient = null;
    state.clientJobs = [];
    state.authError = '';
    state.authMode = 'login';
    await loadAuthConfig();
    render();
    return;
  }
  if (action === 'send-code') {
    const emailInput = $('#register-email');
    const email = emailInput?.value.trim();
    if (!email) return toast('请先填写邮箱', 'warn');
    const btn = event.target.closest('[data-action="send-code"]');
    if (btn) btn.disabled = true;
    try {
      const data = await api('auth/send-register-code', { method: 'POST', body: { email } });
      toast(data.message || '验证码已发送');
      state.codeCooldownUntil = Date.now() + (Number(data.cooldownSec) || 60) * 1000;
      clearInterval(codeTimer);
      codeTimer = setInterval(() => {
        updateCodeButton();
        if (Date.now() >= state.codeCooldownUntil) {
          clearInterval(codeTimer);
          codeTimer = null;
        }
      }, 1000);
      updateCodeButton();
    } catch (error) {
      toast(error.message, 'error');
      if (btn) btn.disabled = false;
    }
    return;
  }
  if (action === 'create-plan') {
    openModal({
      title: '新增套餐',
      fields: [
        { name: 'name', label: '套餐名称', type: 'text', value: '', required: true },
        { name: 'description', label: '描述', type: 'text', value: '' },
        { name: 'durationHours', label: '时长（小时，24 = 1 天）', type: 'number', value: '24', min: 1, max: 87600, step: 1, required: true },
        { name: 'price', label: '价格（元）', type: 'number', value: '0.00', min: 0, step: '0.01', required: true },
        { name: 'maxClients', label: '客户端上限', type: 'number', value: '1', min: 0, step: 1 },
        { name: 'maxConcurrentJobs', label: '并发任务', type: 'number', value: '1', min: 0, step: 1 },
      ],
      submitText: '创建',
      onSubmit: async (values) => {
        await api('admin/plans', {
          method: 'POST',
          body: {
            name: values.name,
            description: values.description || '',
            durationHours: Number(values.durationHours),
            priceCents: Math.round(Number(values.price) * 100),
            limits: {
              maxClients: Number(values.maxClients) || 0,
              maxConcurrentJobs: Number(values.maxConcurrentJobs) || 0,
            },
          },
        });
        toast('套餐已创建，可在下方卡片中调整包含能力');
        await refreshAdminData('admin-plans');
        await loadBase();
        render();
      },
    });
    return;
  }
  if (action === 'delete-plan') {
    const deleteBtn = event.target.closest('[data-action="delete-plan"]');
    const plan = state.adminPlans.find((item) => item.id === deleteBtn?.dataset.deletePlan);
    if (!plan) return;
    if (!window.confirm(`确定删除套餐「${plan.name}」吗？已产生的订单和开通记录不会删除。`)) return;
    try {
      await api(`admin/plans/${encodeURIComponent(plan.id)}`, { method: 'DELETE' });
      toast('套餐已删除');
      await refreshAdminData('admin-plans');
      await loadBase();
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }
  if (action === 'create-mcp-key') {
    openModal({
      title: '生成 MCP Key',
      fields: [{ name: 'label', label: '备注（例如：我的电脑 / Claude）', type: 'text', value: '' }],
      submitText: '生成',
      onSubmit: async (values) => {
        const data = await api('mcp-keys', { method: 'POST', body: { label: values.label || '' } });
        state.mcpCreated = data;
        await refreshMcpKeys();
        render();
        toast('MCP Key 已生成，请立即保存');
      },
    });
    return;
  }
  const revokeKeyBtn = event.target.closest('[data-revoke-mcp-key]');
  if (revokeKeyBtn) {
    if (!window.confirm('撤销后使用该 Key 的客户端会立即无法调用 MCP，确定撤销？')) return;
    try {
      await api(`mcp-keys/${encodeURIComponent(revokeKeyBtn.dataset.revokeMcpKey)}/revoke`, { method: 'POST', body: {} });
      toast('MCP Key 已撤销');
      await refreshMcpKeys();
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }
  const showRewardBtn = event.target.closest('[data-show-reward-order]');
  if (showRewardBtn) {
    const order = state.orders.find((item) => item.id === showRewardBtn.dataset.showRewardOrder);
    if (order) await openRewardModal(order);
    return;
  }
  const showWechatBtn = event.target.closest('[data-show-wechat-order]');
  if (showWechatBtn) {
    const order = state.orders.find((item) => item.id === showWechatBtn.dataset.showWechatOrder);
    if (order) openWechatModal(order);
    return;
  }
  const syncOrderBtn = event.target.closest('[data-sync-order]');
  if (syncOrderBtn) {
    try {
      await api(`orders/${encodeURIComponent(syncOrderBtn.dataset.syncOrder)}/sync`, { method: 'POST', body: {} });
      toast('已刷新订单状态');
      await refreshOrders();
      await refreshMe();
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }
  const adminSyncBtn = event.target.closest('[data-admin-sync-order]');
  if (adminSyncBtn) {
    try {
      const data = await api(`admin/orders/${encodeURIComponent(adminSyncBtn.dataset.adminSyncOrder)}/sync`, { method: 'POST', body: {} });
      toast(data.paid ? '订单已支付，订阅已开通' : `当前状态：${data.tradeState || '未支付'}`);
      await refreshAdminData('admin-orders');
      await refreshAdminSubscriptionRecords();
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }
  if (action === 'test-email') {
    openModal({
      title: '发送测试邮件',
      fields: [{ name: 'to', label: '收件邮箱', type: 'email', value: '', required: true }],
      submitText: '发送',
      onSubmit: async (values) => {
        await api('admin/test-email', { method: 'POST', body: { to: values.to } });
        toast('测试邮件已发送');
      },
    });
    return;
  }
  const editUserBtn = event.target.closest('[data-edit-user]');
  if (editUserBtn) {
    const user = state.adminUsers.find((u) => u.id === editUserBtn.dataset.editUser);
    if (!user) return;
    openModal({
      title: `编辑用户：${user.username}`,
      fields: [
        { name: 'username', label: '用户名（可填邮箱）', type: 'text', value: user.username || '', required: true },
        { name: 'displayName', label: '显示名', type: 'text', value: user.displayName || '' },
        { name: 'email', label: '邮箱', type: 'email', value: user.email || '' },
        { name: 'role', label: '角色', type: 'select', options: [{ value: 'user', label: '普通用户' }, { value: 'admin', label: '管理员' }], value: user.role },
      ],
      submitText: '保存',
      onSubmit: async (values) => {
        await api(`admin/users/${encodeURIComponent(user.id)}`, {
          method: 'PATCH',
          body: { username: values.username, displayName: values.displayName, email: values.email, role: values.role },
        });
        toast('用户信息已更新');
        await refreshAdminData('admin-users');
        render();
      },
    });
    return;
  }
  if (action === 'reload') {
    await reloadCurrent();
    return;
  }
  if (action === 'download-agent-package') {
    const btn = event.target.closest('[data-action="download-agent-package"]');
    if (!btn || btn.disabled) return;
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '正在生成安装包...';
    try {
      const data = await api('agent-package', {
        method: 'POST',
        body: { os: btn.dataset.os, arch: btn.dataset.arch },
      });
      const pkg = data.package;
      const downloadUrl = pkg.downloadUrl || new URL(pkg.downloadPath, location.href).href;
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = pkg.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast('已生成绑定当前账号的专属安装包，正在下载；解压后直接运行安装脚本即可');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
    return;
  }
  if (action === 'get-token') {
    try {
      state.tokenData = await api('token', { method: 'POST' });
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }
  if (action === 'get-enroll') {
    try {
      state.enrollData = await api('enrollment-token', { method: 'POST' });
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }
  if (action === 'redeem') {
    const input = $('#redeem-code');
    const code = input?.value.trim();
    if (!code) return toast('请输入兑换码', 'warn');
    try {
      const data = await api('redeem', { method: 'POST', body: { code } });
      toast('兑换成功，订阅已更新');
      await refreshMe();
      await loadBase();
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }
  const grantBtn = event.target.closest('[data-grant-user]');
  if (grantBtn) {
    const user = state.adminUsers.find((u) => u.id === grantBtn.dataset.grantUser);
    if (!user) return;
    openModal({
      title: `开通/延期：${user.username}`,
      fields: [
        { name: 'planId', label: '套餐', type: 'select', options: state.plans.map((p) => ({ value: p.id, label: p.name })), value: state.plans[0]?.id },
        { name: 'hours', label: '增加时长（小时，24 = 1 天）', type: 'number', value: 24, min: 1, max: 87600, required: true },
        { name: 'note', label: '备注', type: 'text', value: '' },
      ],
      submitText: '确认开通',
      onSubmit: async (values) => {
        await api(`admin/users/${encodeURIComponent(user.id)}/grant`, { method: 'POST', body: { planId: values.planId, hours: Number(values.hours), note: values.note } });
        toast('已更新订阅');
        await refreshAdminData('admin-users');
        render();
      },
    });
    return;
  }
  const adjustBtn = event.target.closest('[data-adjust-user]');
  if (adjustBtn) {
    const user = state.adminUsers.find((u) => u.id === adjustBtn.dataset.adjustUser);
    if (!user) return;
    const mode = user.entitlement?.kind === 'trial' ? 'trial' : 'paid';
    const currentPlanId = user.subscription?.planId || user.entitlement?.planId || state.plans[0]?.id || '';
    const defaultExpiry = mode === 'trial'
      ? (user.trialEndsAt || user.entitlement?.expiresAt)
      : (user.subscription?.expiresAt || user.entitlement?.expiresAt);
    const fields = [];
    if (mode === 'paid') {
      fields.push({
        name: 'planId',
        label: '套餐',
        type: 'select',
        options: state.plans.map((p) => ({ value: p.id, label: `${p.name}（${p.durationLabel || formatDurationHours(p.durationHours)}）` })),
        value: currentPlanId,
      });
    }
    fields.push({
      name: 'expiresAt',
      label: mode === 'trial' ? '试用到期时间' : '付费订阅到期时间',
      type: 'datetime-local',
      value: toLocalDatetimeValue(defaultExpiry || new Date(Date.now() + 24 * 3600 * 1000).toISOString()),
      required: true,
    });
    fields.push({ name: 'note', label: '备注', type: 'text', value: '' });
    openModal({
      title: `修改到期：${user.username}`,
      fields,
      submitText: '保存',
      onSubmit: async (values) => {
        const ms = Date.parse(values.expiresAt);
        if (!Number.isFinite(ms)) throw new Error('到期时间格式不正确');
        const body = { mode, expiresAt: new Date(ms).toISOString(), note: values.note || '' };
        if (mode === 'paid') body.planId = values.planId;
        await api(`admin/users/${encodeURIComponent(user.id)}/subscription/adjust`, { method: 'POST', body });
        toast('到期时间已更新');
        await refreshAdminData('admin-users');
        render();
      },
    });
    return;
  }
  const clearBtn = event.target.closest('[data-clear-user]');
  if (clearBtn) {
    const user = state.adminUsers.find((u) => u.id === clearBtn.dataset.clearUser);
    if (!user) return;
    openModal({
      title: `清空订阅：${user.username}`,
      fields: [{ name: 'note', label: '备注（可选）', type: 'text', value: '' }],
      submitText: '确认清空',
      danger: true,
      onSubmit: async (values) => {
        await api(`admin/users/${encodeURIComponent(user.id)}/subscription/clear`, { method: 'POST', body: { note: values.note || '' } });
        toast('订阅已清空，账号立即到期');
        await refreshAdminData('admin-users');
        render();
      },
    });
    return;
  }
  const resetBtn = event.target.closest('[data-reset-user]');
  if (resetBtn) {
    const user = state.adminUsers.find((u) => u.id === resetBtn.dataset.resetUser);
    if (!user) return;
    openModal({
      title: `重置密码：${user.username}`,
      fields: [{ name: 'password', label: '新密码（留空自动生成）', type: 'text', value: '' }],
      submitText: '重置',
      danger: true,
      onSubmit: async (values) => {
        const data = await api(`admin/users/${encodeURIComponent(user.id)}/reset-password`, { method: 'POST', body: { password: values.password } });
        toast(data.initialPassword ? `新密码：${data.initialPassword}` : '密码已重置');
        await refreshAdminData('admin-users');
        render();
      },
    });
    return;
  }
  const toggleBtn = event.target.closest('[data-toggle-user]');
  if (toggleBtn) {
    try {
      await api(`admin/users/${encodeURIComponent(toggleBtn.dataset.toggleUser)}`, { method: 'PATCH', body: { status: toggleBtn.dataset.status } });
      toast(toggleBtn.dataset.status === 'active' ? '已启用' : '已禁用');
      await refreshAdminData('admin-users');
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }
  const payBtn = event.target.closest('[data-pay-order]');
  if (payBtn) {
    openModal({
      title: '标记订单已支付',
      fields: [{ name: 'note', label: '备注（支付方式/流水号）', type: 'text', value: '' }],
      submitText: '确认已收款',
      onSubmit: async (values) => {
        await api(`admin/orders/${encodeURIComponent(payBtn.dataset.payOrder)}/pay`, { method: 'POST', body: { note: values.note } });
        toast('订单已支付，订阅已开通');
        await refreshAdminData('admin-orders');
        await refreshAdminSubscriptionRecords();
        render();
      },
    });
    return;
  }
  const refundBtn = event.target.closest('[data-refund-order]');
  if (refundBtn) {
    const order = state.adminOrders.find((o) => o.id === refundBtn.dataset.refundOrder);
    if (!order) return;
    const hours = Number(order.durationHours) || Math.round((Number(order.days) || 0) * 24) || 0;
    openModal({
      title: `退款/撤销订单：${order.id}`,
      fields: [
        { name: 'deductHours', type: 'checkbox', label: `同时扣回本订单开通的 ${hours} 小时（仅当前同套餐有效）`, value: true },
        { name: 'note', label: '备注（请先在微信/线下完成退款）', type: 'text', value: '' },
      ],
      submitText: '确认退款/撤销',
      danger: true,
      onSubmit: async (values) => {
        const data = await api(`admin/orders/${encodeURIComponent(order.id)}/refund`, {
          method: 'POST',
          body: { note: values.note || '', deductHours: Boolean(values.deductHours) },
        });
        if (data.alreadyRefunded) toast('该订单已退款/撤销');
        else if (data.deductSkipped) toast(`订单已标记退款；${data.deductSkipped}`, 'warn');
        else toast(data.deductedHours > 0 ? `订单已退款/撤销，已扣回 ${data.deductedHours} 小时` : '订单已退款/撤销');
        await refreshAdminData('admin-orders');
        await refreshAdminSubscriptionRecords();
        render();
      },
    });
    return;
  }
  const cancelBtn = event.target.closest('[data-cancel-order]');
  if (cancelBtn) {
    try {
      await api(`admin/orders/${encodeURIComponent(cancelBtn.dataset.cancelOrder)}/cancel`, { method: 'POST', body: {} });
      toast('订单已取消');
      await refreshAdminData('admin-orders');
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
  }
});

// 全局表单提交委托
$('#app').addEventListener('submit', async (event) => {
  const form = event.target;
  if (form.id === 'login-form') {
    event.preventDefault();
    const fd = new FormData(form);
    await postLogin(fd.get('username'), fd.get('password'));
    return;
  }
  if (form.id === 'register-form') {
    event.preventDefault();
    const fd = new FormData(form);
    const password = String(fd.get('password') || '');
    const confirmPassword = String(fd.get('confirmPassword') || '');
    if (password !== confirmPassword) {
      toast('两次输入的密码不一致', 'error');
      return;
    }
    try {
      const data = await api('auth/register', {
        method: 'POST',
        body: {
          email: fd.get('email'),
          code: fd.get('code'),
          password,
          confirmPassword,
        },
      });
      state.user = data.user;
      state.entitlement = data.entitlement;
      state.authError = '';
      state.authMode = 'login';
      await loadBase();
      await refreshMcpKeys();
      state.activeTab = 'overview';
      render();
      toast('注册成功，已自动登录');
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }
  if (form.id === 'create-user-form') {
    event.preventDefault();
    const fd = new FormData(form);
    try {
      const body = {
        username: fd.get('username'),
        displayName: fd.get('displayName'),
        email: fd.get('email') || undefined,
        role: fd.get('role'),
        password: fd.get('password') || undefined,
      };
      const trial = fd.get('trialDays');
      if (trial !== '' && trial !== null) body.trialDays = Number(trial);
      const data = await api('admin/users', { method: 'POST', body });
      state.createdUser = { username: data.user.username, initialPassword: data.initialPassword || '' };
      form.reset();
      await refreshAdminData('admin-users');
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }
  if (form.dataset.planForm) {
    event.preventDefault();
    const planId = form.dataset.planForm;
    const fd = new FormData(form);
    const patch = {
      name: fd.get('name'),
      description: fd.get('description'),
      enabled: form.querySelector('[name="enabled"]').checked,
      capabilities: [...form.querySelectorAll('[name="cap"]:checked')].map((el) => el.value),
      limits: {
        maxClients: Number(fd.get('maxClients')),
        maxConcurrentJobs: Number(fd.get('maxConcurrentJobs')),
      },
      durationHours: Number(fd.get('durationHours')),
      priceCents: Math.round(Number(fd.get('price')) * 100),
    };
    try {
      await api(`admin/plans/${encodeURIComponent(planId)}`, { method: 'PUT', body: patch });
      toast('套餐已保存');
      await refreshAdminData('admin-plans');
      await loadBase();
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }
  if (form.id === 'create-code-form') {
    event.preventDefault();
    const fd = new FormData(form);
    try {
      const data = await api('admin/redemption-codes', {
        method: 'POST',
        body: {
          planId: fd.get('planId'),
          maxUses: Number(fd.get('maxUses') || 1),
          expiresInDays: fd.get('expiresInDays') ? Number(fd.get('expiresInDays')) : undefined,
          note: fd.get('note') || '',
        },
      });
      state.generatedCode = data.code;
      await refreshAdminData('admin-codes');
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }
  if (form.id === 'payments-form') {
    event.preventDefault();
    const fd = new FormData(form);
    const checkbox = (name) => Boolean(form.querySelector(`[name="${name}"]`)?.checked);
    let rewardQrImage = '';
    const rewardFile = form.querySelector('#reward-qr-file')?.files?.[0];
    if (rewardFile) {
      if (rewardFile.size > 1024 * 1024) {
        toast('收款码图片不能超过 1MB', 'error');
        return;
      }
      try {
        rewardQrImage = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('读取收款码图片失败'));
          reader.readAsDataURL(rewardFile);
        });
      } catch (error) {
        toast(error.message, 'error');
        return;
      }
    }
    const body = {
      wechatPay: {
        appId: fd.get('wxAppId') || '',
        mchId: fd.get('wxMchId') || '',
        apiV3Key: fd.get('wxApiV3Key') || '',
        merchantSerialNo: fd.get('wxMerchantSerialNo') || '',
        merchantPrivateKey: fd.get('wxMerchantPrivateKey') || '',
        platformSerialNo: fd.get('wxPlatformSerialNo') || '',
        platformPublicKey: fd.get('wxPlatformPublicKey') || '',
        notifyUrl: fd.get('wxNotifyUrl') || '',
        apiBase: fd.get('wxApiBase') || '',
      },
      rewardPay: {
        enabled: checkbox('rewardEnabled'),
        qrImage: rewardQrImage || undefined,
        callbackSecret: fd.get('rewardCallbackSecret') || '',
        instruction: fd.get('rewardInstruction') || '',
        minOffsetCents: Number(fd.get('rewardMinOffsetCents') || 1),
        maxOffsetCents: Number(fd.get('rewardMaxOffsetCents') || 99),
      },
    };
    try {
      await api('admin/settings', { method: 'PUT', body });
      toast('收款设置已保存');
      await refreshAdminData('admin-payments');
      await loadAuthConfig();
      await loadBase();
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }
  if (form.id === 'settings-form') {
    event.preventDefault();
    const fd = new FormData(form);
    const checkbox = (name) => Boolean(form.querySelector(`[name="${name}"]`)?.checked);
    const body = {
      trialDays: Number(fd.get('trialDays')),
      trialPlanId: fd.get('trialPlanId'),
      tokenTtlSec: Number(fd.get('tokenTtlSec')),
      sessionTtlSec: Number(fd.get('sessionTtlSec')),
      enrollmentTtlSec: Number(fd.get('enrollmentTtlSec')),
      registration: {
        enabled: checkbox('regEnabled'),
        codeTtlSec: Number(fd.get('codeTtlSec')),
        resendCooldownSec: Number(fd.get('resendCooldownSec')),
        maxCodesPerHour: Number(fd.get('maxCodesPerHour')),
      },
      email: {
        host: fd.get('emailHost') || '',
        port: Number(fd.get('emailPort')),
        secure: checkbox('emailSecure'),
        requireTls: checkbox('emailRequireTls'),
        user: fd.get('emailUser') || '',
        password: fd.get('emailPassword') || '',
        from: fd.get('emailFrom') || '',
        fromName: fd.get('emailFromName') || '',
      },
      mcpGateway: {
        enabled: checkbox('mgEnabled'),
        upstreamScheme: fd.get('mgScheme') || 'https',
        upstreamDomain: fd.get('mgDomain') || '',
        upstreamIp: fd.get('mgIp') || '',
        upstreamPort: Number(fd.get('mgPort')),
        upstreamPath: fd.get('mgPath') || '/mcp',
        publicUrl: fd.get('mgPublicUrl') || '',
        keyTtlSec: Math.round(Number(fd.get('mgKeyTtlDays') || 0) * 86400),
      },
    };
    try {
      await api('admin/settings', { method: 'PUT', body });
      toast('设置已保存');
      await refreshAdminData('admin-settings');
      await loadAuthConfig();
      await loadBase();
      render();
    } catch (error) {
      toast(error.message, 'error');
    }
  }
});

boot();
