import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const webSrc = path.join(ROOT, 'web', 'src');

test('前端模块注册表覆盖现有全部功能页面，且每个模块都有对应视图', () => {
  const registry = fs.readFileSync(path.join(webSrc, 'modules', 'index.js'), 'utf8');
  for (const id of ['clients', 'proxy', 'downloads', 'revoked', 'settings']) {
    assert.match(registry, new RegExp(`id: '${id}'`), `模块注册表缺少 ${id}`);
  }
  const views = fs.readdirSync(path.join(webSrc, 'views'));
  for (const name of ['ClientsView', 'ProxyView', 'DownloadsView', 'RevokedView', 'SettingsView', 'LoginView']) {
    assert.ok(views.includes(`${name}.vue`), `缺少视图 ${name}.vue`);
  }
});

test('前端使用相对资源路径，兼容 /ops/ 反代子路径', () => {
  const viteConfig = fs.readFileSync(path.join(ROOT, 'web', 'vite.config.js'), 'utf8');
  assert.match(viteConfig, /base:\s*'\.\/'/, 'Vite base 必须是相对路径 ./，否则子路径部署会白屏');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
  assert.match(indexHtml, /<div id="app"><\/div>/);
});

test('Hub 静态托管 Vue 构建产物，并保留 /downloads 安装包地址', () => {
  const server = fs.readFileSync(path.join(ROOT, 'src', 'hub', 'server.js'), 'utf8');
  assert.match(server, /app\.use\('\/downloads',\s*express\.static\([^\)]*public['"],\s*'downloads'/);
  assert.match(server, /express\.static\(path\.join\(PROJECT_ROOT,\s*'web',\s*'dist'\)/);
  assert.match(server, /res\.sendFile\(path\.join\(PROJECT_ROOT,\s*'web',\s*'dist',\s*'index\.html'\)\)/);
});

test('页面布局具备顶栏、左侧菜单、右侧内容与内容区标签栏', () => {
  const layout = fs.readFileSync(path.join(webSrc, 'components', 'layout', 'AppLayout.vue'), 'utf8');
  assert.match(layout, /class="app-header"/);
  assert.match(layout, /<a-layout-sider/);
  assert.match(layout, /<a-menu/);
  assert.match(layout, /class="page-tabs-bar"/);
  assert.match(layout, /<router-view/);
});

test('登录失败不会触发页面切换/重绘跳动', () => {
  const login = fs.readFileSync(path.join(webSrc, 'views', 'LoginView.vue'), 'utf8');
  const submitStart = login.indexOf('async function submit()');
  const submitBody = login.slice(submitStart, login.indexOf('\n}', submitStart) + 2);
  assert.ok(submitBody.indexOf('apiWithToken(token') >= 0, '登录应先使用 apiWithToken 校验');
  assert.ok(
    submitBody.indexOf('apiWithToken(token') < submitBody.indexOf('setToken(token)'),
    '必须先校验 Token 成功后再 setToken，否则会闪一下主界面',
  );
  assert.match(submitBody, /catch[\s\S]*clearToken/);

  const app = fs.readFileSync(path.join(webSrc, 'App.vue'), 'utf8');
  const applyStart = app.indexOf('async function applyUrlToken');
  const applyBody = app.slice(applyStart, app.indexOf('\n}', applyStart) + 2);
  assert.ok(
    applyBody.indexOf('apiWithToken(token') < applyBody.indexOf('setToken(token)'),
    'URL Token 也要先校验再 setToken',
  );

  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  const postStart = accounts.indexOf('async function postLogin');
  const postBody = accounts.slice(postStart, accounts.indexOf('\n}', postStart) + 2);
  assert.match(postBody, /catch \(error\)[\s\S]*setLoginError\(/);
  assert.doesNotMatch(postBody, /catch \(error\)[\s\S]*\brender\(\)/);
  assert.match(accounts, /id="login-error"/);
});

test('登录页注册入口改为次级小按钮，并提供公开营销页入口', () => {
  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  const start = accounts.indexOf('function renderLogin()');
  const end = accounts.indexOf('function navButton(', start);
  assert.ok(start > 0 && end > start);
  const login = accounts.slice(start, end);
  assert.match(login, /login-extra-row/);
  assert.match(login, /btn small login-alt-btn/);
  assert.match(login, /href="\.\/marketing" target="_blank" rel="noopener"/);
  assert.match(login, /查看产品介绍/);
  assert.doesNotMatch(login, /style="flex:1;justify-content:center">注册/);
  assert.match(accounts, /get\('register'\) === '1'[\s\S]{0,80}state\.authMode = 'register'/);
  const css = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'styles.css'), 'utf8');
  assert.match(css, /\.login-extra-row \{/);
  assert.match(css, /\.login-alt-btn \{/);
  const marketing = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'marketing.html'), 'utf8');
  assert.match(marketing, /账号中心/);
  assert.match(marketing, /api\/plans/);
  assert.ok(!marketing.includes('Ops Hub'));
});

test('账号中心概览与订阅分为两个独立页面', () => {
  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  assert.match(accounts, /navButton\('overview', '概览'\)/);
  assert.match(accounts, /navButton\('subscription', '订阅'\)/);
  assert.doesNotMatch(accounts, /概览与订阅/);
  assert.match(accounts, /case 'subscription': return renderSubscription\(\)/);
  const overviewStart = accounts.indexOf('function renderOverview()');
  const subscriptionStart = accounts.indexOf('function renderSubscription()');
  const ordersStart = accounts.indexOf('function renderOrders()');
  assert.ok(overviewStart >= 0 && subscriptionStart > overviewStart && ordersStart > subscriptionStart);
  const overview = accounts.slice(overviewStart, subscriptionStart);
  const subscription = accounts.slice(subscriptionStart, ordersStart);
  assert.doesNotMatch(overview, /data-buy-plan|id="redeem-code"/, '概览页不应再包含套餐购买/兑换码');
  assert.doesNotMatch(overview, /当前订阅/, '概览页不应再包含订阅详情');
  assert.match(subscription, /当前订阅/);
  assert.match(subscription, /id="redeem-code"/);
  assert.match(subscription, /data-buy-plan/);
});

test('账号中心提供带当前账号配置的专属客户端安装包下载入口', () => {
  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  assert.match(accounts, /data-action="download-agent-package" data-os="windows" data-arch="amd64"/);
  assert.match(accounts, /data-action="download-agent-package" data-os="linux" data-arch="amd64"/);
  assert.match(accounts, /api\('agent-package',/);
  const server = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'backend', 'server.js'), 'utf8');
  assert.ok(server.includes('agent-package'));
  assert.ok(server.includes('downloads\\/private'));
});

test('账号中心提供独立的我的客户端页面，不跳转核心 Ops Hub 面板', () => {
  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  assert.match(accounts, /navButton\('clients', '我的客户端'\)/);
  assert.match(accounts, /case 'clients': return renderClients\(\)/);
  assert.match(accounts, /api\('console\/clients'\)/);
  assert.match(accounts, /data-action="upgrade-client"/);
  assert.ok(!accounts.includes('打开运维面板'));
  assert.ok(!accounts.includes('launchUrl'));
  const server = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'backend', 'server.js'), 'utf8');
  assert.ok(server.includes('proxyCoreConsole'));
  assert.ok(server.includes('/api/console'));
  assert.ok(!/proxyCoreHttp\(req, res, url, '\/ops'/.test(server));
});

test('账号中心邮箱注册直接使用邮箱作为用户名，只需验证码和密码确认', () => {
  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  const start = accounts.indexOf('const registerForm = `');
  const end = accounts.indexOf('const loginForm = `', start);
  assert.ok(start > 0 && end > start);
  const registerForm = accounts.slice(start, end);
  assert.match(registerForm, /name="email" id="register-email"/);
  assert.match(registerForm, /name="code"/);
  assert.match(registerForm, /name="password"/);
  assert.match(registerForm, /name="confirmPassword"/);
  assert.doesNotMatch(registerForm, /name="username"/);
  assert.doesNotMatch(registerForm, /name="displayName"/);
  assert.match(registerForm, /同时作为登录用户名/);
  assert.match(accounts, /两次输入的密码不一致/);
  assert.match(accounts, /body: \{\s*email: fd\.get\('email'\),\s*code: fd\.get\('code'\),\s*password,\s*confirmPassword,/);
  const service = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'backend', 'service.js'), 'utf8');
  assert.match(service, /PASSWORD_MISMATCH/);
  assert.match(service, /const username = validateUsername\(email\)/);
});

test('账号中心提供简明分步骤使用教程页面', () => {
  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  assert.match(accounts, /navButton\('guide', '使用教程'\)/);
  assert.match(accounts, /case 'guide': return renderGuide\(\)/);
  const start = accounts.indexOf('function renderGuide()');
  const end = accounts.indexOf('function hasCapability(', start);
  assert.ok(start > 0 && end > start);
  const guide = accounts.slice(start, end);
  assert.match(guide, /注册并登录/);
  assert.match(guide, /邮箱就是登录用户名/);
  assert.match(guide, /下载 Windows 专属安装包/);
  assert.match(guide, /install\.bat/);
  assert.match(guide, /install-linux\.sh/);
  assert.match(guide, /生成 MCP Key/);
  assert.match(guide, /accounts\/mcp/);
  assert.match(guide, /使用记录/);
  const css = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'styles.css'), 'utf8');
  assert.match(css, /\.guide-steps \{/);
  assert.match(css, /\.guide-step-num \{/);
});

test('订阅页套餐卡片展示每个套餐包含的能力', () => {
  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  const start = accounts.indexOf('function renderSubscription()');
  const end = accounts.indexOf('function renderOrders()', start);
  assert.ok(start > 0 && end > start);
  const subscription = accounts.slice(start, end);
  assert.match(subscription, /plan\.capabilities/);
  assert.match(subscription, /state\.catalog\.find/);
  assert.match(subscription, /class="plan-caps"/);
  assert.match(subscription, /class="plan-cap"/);
  const css = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'styles.css'), 'utf8');
  assert.match(css, /\.plan-caps \{/);
  assert.match(css, /\.plan-cap \{/);
});

test('套餐管理支持新增、修改、删除且每个套餐只配置一个小时时长', () => {
  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  const start = accounts.indexOf('function renderAdminPlans()');
  const end = accounts.indexOf('function renderAdminCodes()', start);
  assert.ok(start > 0 && end > start);
  const plans = accounts.slice(start, end);
  assert.match(plans, /data-action="create-plan"/);
  assert.match(plans, /data-action="delete-plan"/);
  assert.match(plans, /name="durationHours"/);
  assert.match(plans, /24 = 1 天/);
  assert.match(plans, /name="price"/);
  assert.doesNotMatch(plans, /durations|price_\$\{/);
  assert.match(accounts, /api\('admin\/plans', \{\s*method: 'POST'/);
  assert.match(accounts, /method: 'DELETE'/);
});

test('订单管理已支付订单支持退款撤销，用户管理支持改到期和清空订阅', () => {
  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  assert.match(accounts, /data-refund-order=/);
  assert.match(accounts, /admin\/orders\/\$\{encodeURIComponent\(order\.id\)\}\/refund/);
  assert.match(accounts, /data-adjust-user=/);
  assert.match(accounts, /data-clear-user=/);
  assert.match(accounts, /\/subscription\/adjust/);
  assert.match(accounts, /\/subscription\/clear/);
  assert.match(accounts, /f\.type === 'checkbox'/);
  assert.match(accounts, /type: 'datetime-local'/);
  const server = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'backend', 'server.js'), 'utf8');
  assert.ok(server.includes('refundOrder'));
  assert.ok(server.includes('adminAdjustSubscription'));
  assert.ok(server.includes('adminClearSubscription'));
  const service = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'backend', 'service.js'), 'utf8');
  assert.match(service, /refundOrder\(/);
  assert.match(service, /adminAdjustSubscription\(/);
  assert.match(service, /adminClearSubscription\(/);
});

test('账号中心我的客户端页面只展示在线与使用记录，文件和远程命令仅保留接口', () => {
  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  assert.match(accounts, /使用记录/);
  assert.match(accounts, /\$\{renderClientJobs\(\)\}/);
  assert.doesNotMatch(accounts, /远程命令|renderClientTerminal|renderClientFiles|client-exec-form|client-files-form|data-client-section|data-file-preview|上传到当前目录/);
  const server = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'backend', 'server.js'), 'utf8');
  assert.match(server, /\(latency\|jobs\|exec\|upgrade\|shell-session\)/);
  assert.ok(server.includes('files\\/upload'));
  const hub = fs.readFileSync(path.join(ROOT, 'src', 'hub', 'server.js'), 'utf8');
  assert.ok(hub.includes("'/api/clients/:id/exec'"));
  assert.ok(hub.includes("'/api/clients/:id/files'"));
  assert.ok(hub.includes("'/api/clients/:id/files/upload'"));
});

test('账号中心支持微信打赏码收款弹窗与 wechat_payment 回调', () => {
  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  assert.match(accounts, /openRewardModal/);
  assert.match(accounts, /data-show-reward-order/);
  assert.match(accounts, /微信打赏码收款/);
  assert.match(accounts, /rewardQrFile/);
  const server = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'backend', 'server.js'), 'utf8');
  const service = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'backend', 'service.js'), 'utf8');
  const reward = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'backend', 'reward-pay.js'), 'utf8');
  assert.ok(server.includes('payments\\/reward\\/notify'));
  assert.ok(server.includes('payments\\/reward\\/qr'));
  assert.ok(service.includes('handleRewardNotify'));
  assert.ok(service.includes('nextRewardAmount'));
  assert.ok(service.includes('x-helper-signature'));
  assert.ok(reward.includes('verifyRewardCallbackSignature'));
});

test('管理后台把收款设置拆成独立页面，不放在系统设置里', () => {
  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  assert.match(accounts, /navButton\('admin-payments', '收款设置'\)/);
  assert.match(accounts, /case 'admin-payments': return renderAdminPayments\(\)/);
  assert.match(accounts, /id="payments-form"/);
  const payStart = accounts.indexOf('function renderAdminPayments()');
  const settingsStart = accounts.indexOf('function renderAdminSettings()');
  const auditStart = accounts.indexOf('function renderAdminAudit()');
  assert.ok(payStart >= 0 && settingsStart > payStart && auditStart > settingsStart);
  const pay = accounts.slice(payStart, settingsStart);
  const settings = accounts.slice(settingsStart, auditStart);
  assert.match(pay, /微信打赏码收款/);
  assert.match(pay, /微信支付/);
  assert.match(pay, /reward-qr-file/);
  assert.doesNotMatch(settings, /微信打赏码收款|wxAppId|reward-qr-file/);
  assert.match(accounts, /if \(form\.id === 'payments-form'\)/);
});

test('账号中心顶栏和用户管理展示账号头像与用户名标识', () => {
  const accounts = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'modules', 'accounts', 'frontend', 'styles.css'), 'utf8');
  assert.match(accounts, /function userAvatar\(/);
  assert.match(accounts, /function accountHandle\(/);
  assert.match(accounts, /\$\{userAvatar\(state\.user\)\}/);
  assert.match(accounts, /\$\{userAvatar\(user, 'sm'\)\}/);
  assert.match(accounts, /user-chip-text/);
  assert.match(accounts, /user-handle/);
  assert.match(css, /\.user-avatar \{/);
  assert.match(css, /\.user-chip-text \{/);
});
