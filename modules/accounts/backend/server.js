import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { CATALOG, DURATIONS } from './catalog.js';
import { AccountsStore } from './store.js';
import { AccountsService } from './service.js';
import { loadOrCreateKeys } from './security.js';

const COOKIE_NAME = 'ops_accounts_session';
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

function readJson(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('请求 JSON 格式错误'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

function requestIp(req) {
  const forwarded = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || '';
}

function cookieString(req, config, token, maxAge) {
  const secure = config.cookieSecure || String(req.headers['x-forwarded-proto'] || '').split(',')[0] === 'https';
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, maxAge)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function clearCookieString(req, config) {
  return cookieString(req, config, '', 0);
}

export function createAccountsServer({ config, logger = console }) {
  const store = new AccountsStore(config, logger);
  const keys = loadOrCreateKeys(config.__colors.keysDir);
  const service = new AccountsService({ config, store, keys, logger });
  service.ensureBootstrapAdmin();
  store.cleanupSessions();

  const loginFailures = new Map();

  function checkLoginRate(ip, username) {
    const key = `${ip}|${String(username || '').toLowerCase()}`;
    const now = Date.now();
    const rec = loginFailures.get(key);
    if (!rec || rec.resetAt <= now) {
      loginFailures.set(key, { count: 1, resetAt: now + 5 * 60 * 1000 });
      return true;
    }
    rec.count += 1;
    if (rec.count > 12) return false;
    return true;
  }

  function clearLoginRate(ip, username) {
    loginFailures.delete(`${ip}|${String(username || '').toLowerCase()}`);
  }

  function getAuth(req) {
    const header = String(req.headers.authorization || '');
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const cookies = parseCookies(req.headers.cookie);
    const token = bearer || cookies[COOKIE_NAME] || '';
    if (!token) return null;
    const resolved = service.resolveSession(token);
    if (!resolved) return null;
    return { ...resolved, token };
  }

  function requireAuth(req, res) {
    const auth = getAuth(req);
    if (!auth) {
      sendJson(res, 401, { success: false, message: '未登录或会话已过期', code: 'UNAUTHORIZED' });
      return null;
    }
    return auth;
  }

  function requireAdmin(req, res) {
    const auth = requireAuth(req, res);
    if (!auth) return null;
    if (auth.user.role !== 'admin') {
      sendJson(res, 403, { success: false, message: '需要管理员权限', code: 'ADMIN_REQUIRED' });
      return null;
    }
    return auth;
  }

  function mePayload(user) {
    return {
      success: true,
      user: service.publicUser(user),
      entitlement: service.entitlementPublic(user),
      settings: {
        trialDays: Number(store.state.settings.trialDays),
        trialPlanId: store.state.settings.trialPlanId,
        tokenTtlSec: Number(store.state.settings.tokenTtlSec),
        enrollmentTtlSec: Number(store.state.settings.enrollmentTtlSec),
      },
      core: {
        agentUrl: config.core.agentUrl,
        opsUiUrl: config.core.opsUiUrl,
        downloadsUrl: config.core.downloadsUrl,
      },
    };
  }

  const routes = [];
  const route = (method, pattern, handler, options = {}) => {
    routes.push({ method, pattern, handler, options });
  };

  route('GET', /^\/health$/, async () => ({
    ok: true,
    service: 'ops-accounts',
    version: '0.1.0',
    time: new Date().toISOString(),
  }));

  route('GET', /^\/api\/public-key$/, async () => ({
    success: true,
    publicKey: keys.publicKeyPem,
    issuer: config.auth.issuer,
    audience: config.auth.audience,
  }));

  route('GET', /^\/api\/catalog$/, async () => ({
    success: true,
    capabilities: CATALOG,
    durations: DURATIONS,
    core: config.core,
    settings: { trialDays: Number(store.state.settings.trialDays), trialPlanId: store.state.settings.trialPlanId },
  }));

  route('GET', /^\/api\/plans$/, async () => ({
    success: true,
    plans: service.publicPlans(),
    capabilities: CATALOG,
    durations: DURATIONS,
    core: config.core,
    settings: { trialDays: Number(store.state.settings.trialDays), trialPlanId: store.state.settings.trialPlanId },
  }));

  route('POST', /^\/api\/auth\/login$/, async (req, res) => {
    const body = await readJson(req);
    const ip = requestIp(req);
    if (!checkLoginRate(ip, body.username)) {
      return { status: 429, body: { success: false, message: '登录尝试过于频繁，请稍后再试', code: 'RATE_LIMITED' } };
    }
    const user = service.authenticate(body.username, body.password);
    if (!user) {
      store.audit('auth.login.failed', { username: String(body.username || '').slice(0, 80), ip });
      return { status: 401, body: { success: false, message: '用户名或密码错误', code: 'INVALID_CREDENTIALS' } };
    }
    clearLoginRate(ip, body.username);
    const session = service.createSession(user, { ip, ua: req.headers['user-agent'] });
    const maxAge = Math.max(0, session.expiresAt - Math.floor(Date.now() / 1000));
    res.setHeader('Set-Cookie', cookieString(req, config, session.token, maxAge));
    store.audit('auth.login', { userId: user.id, username: user.username, ip });
    return {
      success: true,
      token: session.token,
      expiresAt: session.expiresAtIso,
      user: service.publicUser(user),
      entitlement: service.entitlementPublic(user),
    };
  });

  route('POST', /^\/api\/auth\/logout$/, async (req, res) => {
    const auth = getAuth(req);
    if (auth) {
      service.deleteSession(auth.token);
      store.audit('auth.logout', { userId: auth.user.id });
    }
    res.setHeader('Set-Cookie', clearCookieString(req, config));
    return { success: true };
  });

  route('GET', /^\/api\/me$/, async (req, res) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    return mePayload(auth.user);
  });

  route('POST', /^\/api\/auth\/change-password$/, async (req, res) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    service.changeOwnPassword(auth.user, body.currentPassword, body.newPassword);
    const session = service.createSession(auth.user, { ip: requestIp(req), ua: req.headers['user-agent'] });
    const maxAge = Math.max(0, session.expiresAt - Math.floor(Date.now() / 1000));
    res.setHeader('Set-Cookie', cookieString(req, config, session.token, maxAge));
    return { success: true, token: session.token, expiresAt: session.expiresAtIso, user: service.publicUser(auth.user) };
  });

  route('POST', /^\/api\/token$/, async (req, res) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    const issued = service.issueCapabilityToken(auth.user);
    let launchUrl = '';
    try {
      const u = new URL(config.core.opsUiUrl);
      u.searchParams.set('token', issued.token);
      launchUrl = u.toString();
    } catch {
      launchUrl = `${config.core.opsUiUrl}?token=${encodeURIComponent(issued.token)}`;
    }
    return { success: true, ...issued, opsUiUrl: config.core.opsUiUrl, launchUrl };
  });

  route('POST', /^\/api\/enrollment-token$/, async (req, res) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    const issued = service.issueEnrollmentToken(auth.user);
    return {
      success: true,
      ...issued,
      agentUrl: config.core.agentUrl,
      downloadsUrl: config.core.downloadsUrl,
      agentConfig: {
        server: config.core.agentUrl,
        enrollmentToken: issued.token,
        name: auth.user.username,
        tags: [`user:${auth.user.username}`],
        allowedRoots: [],
      },
      note: '把这段 config.json 放到客户端安装目录后安装；该凭证一次性有效，绑定当前账号。',
    };
  });

  route('GET', /^\/api\/orders$/, async (req, res) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    return { success: true, orders: service.listOrdersForUser(auth.user) };
  });

  route('POST', /^\/api\/orders$/, async (req, res) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const order = service.createOrder(auth.user, body.planId, body.durationId);
    return {
      success: true,
      order: service.publicOrder(order),
      message: '订单已创建，待管理员确认收款后开通；也可以使用兑换码立即开通。',
    };
  });

  route('POST', /^\/api\/redeem$/, async (req, res) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const result = service.redeemCode(auth.user, body.code);
    return { success: true, ...result, user: service.publicUser(auth.user) };
  });

  // ---- admin ----
  route('GET', /^\/api\/admin\/users$/, async (req, res) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    return { success: true, users: service.listUsers() };
  });

  route('POST', /^\/api\/admin\/users$/, async (req, res) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const created = service.createUser(auth.user, {
      ...body,
      autoGenerate: !body.password,
    });
    return {
      success: true,
      user: service.publicUser(created.user),
      initialPassword: created.initialPassword || '',
    };
  });

  route('PATCH', /^\/api\/admin\/users\/([^/]+)$/, async (req, res, match) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const user = service.updateUser(auth.user, decodeURIComponent(match[1]), body);
    return { success: true, user: service.publicUser(user) };
  });

  route('POST', /^\/api\/admin\/users\/([^/]+)\/reset-password$/, async (req, res, match) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    let password = String(body.password || '');
    let generated = false;
    if (!password) {
      password = `Temp-${Math.random().toString(36).slice(2, 10)}A1!`;
      generated = true;
    }
    const user = service.setPassword(auth.user, decodeURIComponent(match[1]), password);
    return { success: true, user: service.publicUser(user), initialPassword: generated ? password : '' };
  });

  route('POST', /^\/api\/admin\/users\/([^/]+)\/grant$/, async (req, res, match) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const user = service.adminGrant(decodeURIComponent(match[1]), auth.user, body);
    return { success: true, user: service.publicUser(user) };
  });

  route('GET', /^\/api\/admin\/orders$/, async (req, res, _match, url) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    return {
      success: true,
      orders: service.listAllOrders({
        status: url.searchParams.get('status') || '',
        userId: url.searchParams.get('userId') || '',
      }),
    };
  });

  route('POST', /^\/api\/admin\/orders\/([^/]+)\/pay$/, async (req, res, match) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const result = service.payOrder(decodeURIComponent(match[1]), auth.user, body.note || '');
    return { success: true, ...result };
  });

  route('POST', /^\/api\/admin\/orders\/([^/]+)\/cancel$/, async (req, res, match) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const order = service.cancelOrder(decodeURIComponent(match[1]), auth.user, body.note || '');
    return { success: true, order };
  });

  route('GET', /^\/api\/admin\/plans$/, async (req, res) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    return {
      success: true,
      plans: Object.values(store.state.plans).map((plan) => service.publicPlan(plan)),
      capabilities: CATALOG,
      durations: DURATIONS,
    };
  });

  route('PUT', /^\/api\/admin\/plans\/([^/]+)$/, async (req, res, match) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const plan = service.updatePlan(decodeURIComponent(match[1]), body, auth.user);
    return { success: true, plan: service.publicPlan(plan) };
  });

  route('GET', /^\/api\/admin\/redemption-codes$/, async (req, res) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    return { success: true, codes: service.listRedemptionCodes() };
  });

  route('POST', /^\/api\/admin\/redemption-codes$/, async (req, res) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const created = service.createRedemptionCode(auth.user, body);
    return { success: true, ...created };
  });

  route('GET', /^\/api\/admin\/settings$/, async (req, res) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    return { success: true, settings: service.getSettings() };
  });

  route('PUT', /^\/api\/admin\/settings$/, async (req, res) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const settings = service.updateSettings(body, auth.user);
    return { success: true, settings };
  });

  route('GET', /^\/api\/admin\/audit$/, async (req, res, _match, url) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    return { success: true, audit: store.listAudit(Number(url.searchParams.get('limit') || 200)) };
  });

  function serveStatic(req, res, pathname) {
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.statusCode = 405;
      res.end('Method Not Allowed');
      return;
    }
    let rel = pathname === '/' ? '/index.html' : pathname;
    try {
      rel = decodeURIComponent(rel);
    } catch {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }
    if (rel.includes('..')) {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }
    const root = path.resolve(config.frontendDir);
    let file = path.resolve(root, `.${rel}`);
    if (!file.startsWith(root + path.sep) && file !== root) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      if (!path.extname(rel)) {
        file = path.join(root, 'index.html');
      } else {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
    }
    const ext = path.extname(file).toLowerCase();
    const stat = fs.statSync(file);
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', ext === '.html' ? 'no-cache' : 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(file).pipe(res);
  }

  async function handleRequest(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      sendJson(res, 400, { success: false, message: 'bad request' });
      return;
    }
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) {
      serveStatic(req, res, pathname);
      return;
    }
    for (const item of routes) {
      if (item.method !== req.method && !(item.method === 'GET' && req.method === 'HEAD')) continue;
      const match = pathname.match(item.pattern);
      if (!match) continue;
      try {
        const result = await item.handler(req, res, match, url);
        if (result === undefined) {
          if (!res.headersSent) sendJson(res, 200, { success: true });
          return;
        }
        if (result && result.handled) return;
        if (result && typeof result === 'object' && result.__raw) {
          sendJson(res, result.status || 200, result.body);
          return;
        }
        if (result && typeof result === 'object' && result.status && result.body) {
          sendJson(res, result.status, result.body);
          return;
        }
        sendJson(res, 200, result);
        return;
      } catch (error) {
        const status = Number(error.status) || 500;
        if (status >= 500) logger?.error?.(`accounts request error ${req.method} ${pathname}: ${error.stack || error.message}`);
        sendJson(res, status, {
          success: false,
          message: error.message || '服务器错误',
          ...(error.code ? { code: error.code } : {}),
          ...(error.extra || {}),
        });
        return;
      }
    }
    sendJson(res, 404, { success: false, message: 'not found' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      logger?.error?.('accounts unhandled', error);
      sendJson(res, 500, { success: false, message: '服务器错误' });
    });
  });

  return {
    server,
    store,
    service,
    keys,
    config,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}
