import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { CATALOG } from './catalog.js';
import { AccountsStore } from './store.js';
import { AccountsService } from './service.js';
import { loadOrCreateKeys } from './security.js';
import { sendMail, isEmailConfigured } from './mailer.js';
import { isWechatPayConfigured } from './wechat-pay.js';
import { isRewardPayConfigured, parseDataUrlImage } from './reward-pay.js';
import { createUserAgentPackage, privateAgentPackageFile } from './agent-package.js';
import { resolvePublicUrls } from './public-urls.js';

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

function readRawBody(req, limit = 1024 * 1024) {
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
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function bearerToken(req) {
  const header = String(req.headers.authorization || '');
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  if (req.headers['x-api-key']) return String(req.headers['x-api-key']).trim();
  return '';
}

function makeIpLookup(ip) {
  const family = net.isIP(ip) || 4;
  return (hostname, options, callback) => {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    if (opts && opts.all) cb(null, [{ address: ip, family }]);
    else cb(null, ip, family);
  };
}

const upstreamHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const upstreamHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'set-cookie', 'server', 'x-powered-by',
]);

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
  service.ensureSubscriptionRecords();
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

  function publicUrls(req) {
    return resolvePublicUrls(config, service, req);
  }

  function coreUpstreamFor(configUrl) {
    let u;
    try {
      u = new URL(String(configUrl || ''));
    } catch {
      return null;
    }
    const rawProtocol = u.protocol;
    const scheme = rawProtocol === 'http:' || rawProtocol === 'ws:' ? 'http' : 'https';
    const hostname = u.hostname;
    const port = Number(u.port) || (scheme === 'http' ? 80 : 443);
    const mg = service.getMcpGatewaySettings();
    const lookupIp = mg.upstreamDomain && mg.upstreamIp && net.isIP(mg.upstreamIp) && mg.upstreamDomain === hostname
      ? mg.upstreamIp
      : '';
    return {
      scheme,
      hostname,
      port,
      hostHeader: u.host,
      basePath: u.pathname.replace(/\/+$/, ''),
      upstreamPath: `${u.pathname || '/'}${u.search || ''}`,
      lookupIp,
    };
  }

  async function proxyCoreHttp(req, res, url, prefix, configUrl) {
    const target = coreUpstreamFor(configUrl);
    if (!target) {
      sendJson(res, 502, { success: false, message: '核心服务代理未配置' });
      return;
    }
    let suffix = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
    if (!suffix.startsWith('/')) suffix = `/${suffix}`;
    const upstreamPath = `${target.basePath}${suffix}${url.search || ''}`;
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection'].includes(lower)) continue;
      if (value !== undefined) headers[key] = value;
    }
    const rawIp = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    headers.host = target.hostHeader;
    headers['x-real-ip'] = rawIp;
    headers['x-forwarded-for'] = rawIp;
    headers['x-forwarded-proto'] = String(req.headers['x-forwarded-proto'] || (config.cookieSecure ? 'https' : 'http')).split(',')[0].trim();
    const lib = target.scheme === 'http' ? http : https;
    const options = {
      protocol: `${target.scheme}:`,
      hostname: target.hostname,
      port: target.port,
      path: upstreamPath,
      method: req.method,
      headers,
      agent: target.scheme === 'http' ? upstreamHttpAgent : upstreamHttpsAgent,
    };
    if (target.lookupIp) options.lookup = makeIpLookup(target.lookupIp);
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      let upstreamReq;
      try {
        upstreamReq = lib.request(options, (upstreamRes) => {
          const outHeaders = {};
          for (const [key, value] of Object.entries(upstreamRes.headers || {})) {
            const lower = key.toLowerCase();
            if (['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer'].includes(lower)) continue;
            outHeaders[key] = value;
          }
          if (outHeaders.location) {
            try {
              const loc = new URL(outHeaders.location, `${target.scheme}://${target.hostHeader}`);
              if (loc.host === target.hostHeader && loc.pathname.startsWith(target.basePath || '/')) {
                const rel = loc.pathname.slice((target.basePath || '').length).replace(/^\/+/, '');
                const publicBase = publicUrls(req).base;
                if (publicBase) outHeaders.location = new URL(`${rel}${loc.search}${loc.hash}`, publicBase).toString();
              }
            } catch {
              // ignore rewrite errors
            }
          }
          res.statusCode = upstreamRes.statusCode || 502;
          for (const [key, value] of Object.entries(outHeaders)) {
            if (value !== undefined) res.setHeader(key, value);
          }
          upstreamRes.on('error', () => {
            if (!res.writableEnded) res.destroy();
            finish();
          });
          res.once('close', finish);
          res.once('finish', finish);
          upstreamRes.pipe(res);
        });
      } catch {
        if (!res.headersSent) sendJson(res, 502, { success: false, message: '核心服务暂不可用' });
        finish();
        return;
      }
      upstreamReq.setTimeout(120000, () => upstreamReq.destroy(new Error('upstream timeout')));
      upstreamReq.on('error', () => {
        if (!res.headersSent) sendJson(res, 502, { success: false, message: '核心服务暂不可用' });
        else if (!res.writableEnded) res.destroy();
        finish();
      });
      req.on('aborted', () => upstreamReq.destroy());
      res.once('close', () => {
        if (!res.writableEnded) upstreamReq.destroy();
      });
      req.pipe(upstreamReq);
    });
  }

  const CONSOLE_API_RULES = [
    /^\/api\/capabilities$/,
    /^\/api\/agent-versions$/,
    /^\/api\/clients$/,
    /^\/api\/clients\/[^/]+$/,
    /^\/api\/clients\/[^/]+\/(latency|jobs|exec|upgrade|shell-session)$/,
    /^\/api\/clients\/[^/]+\/files$/,
    /^\/api\/clients\/[^/]+\/files\/(read|tail|write|download)$/,
    /^\/api\/clients\/[^/]+\/files\/upload(\/(init|chunk|complete))?$/,
    /^\/api\/jobs$/,
    /^\/api\/jobs\/[^/]+$/,
    /^\/api\/jobs\/[^/]+\/(output|cancel)$/,
    /^\/api\/transfers$/,
    /^\/api\/audit$/,
  ];

  const consoleTokenCache = new Map();

  function consoleTokenFor(user) {
    const now = Math.floor(Date.now() / 1000);
    const ent = service.entitlementFor(user, now);
    const fingerprint = JSON.stringify({
      role: user.role,
      status: user.status,
      updatedAt: user.updatedAt || '',
      kind: ent.kind,
      planId: ent.planId || '',
      expiresAt: ent.expiresAt || null,
      limits: ent.limits || {},
      capabilities: ent.capabilities || {},
    });
    const cached = consoleTokenCache.get(user.id);
    if (cached && cached.fingerprint === fingerprint && cached.expiresAtSec - now > 10) {
      return cached.token;
    }
    const issued = service.issueCapabilityToken(user, { ttlSec: 120, silent: true });
    consoleTokenCache.set(user.id, {
      token: issued.token,
      expiresAtSec: issued.expiresAtSec,
      fingerprint,
    });
    return issued.token;
  }

  async function proxyCoreConsole(req, res, url, user) {
    const pathname = url.pathname;
    const rest = pathname.slice('/api/console'.length) || '';
    const apiPath = `/api${rest}`;
    if (!CONSOLE_API_RULES.some((pattern) => pattern.test(apiPath))) {
      sendJson(res, 404, { success: false, message: 'not found' });
      return;
    }
    const target = coreUpstreamFor(config.core?.opsUiUrl);
    if (!target) {
      sendJson(res, 502, { success: false, message: '核心服务暂不可用' });
      return;
    }
    let token;
    try {
      token = consoleTokenFor(user);
    } catch {
      sendJson(res, 403, { success: false, message: '当前账号无法访问客户端，请检查订阅状态' });
      return;
    }
    const upstreamPath = `${target.basePath}${apiPath}${url.search || ''}`;
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if ([
        'host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection',
        'cookie', 'authorization', 'x-real-ip', 'x-forwarded-for', 'x-forwarded-proto',
      ].includes(lower)) continue;
      if (value !== undefined) headers[key] = value;
    }
    const rawIp = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    headers.host = target.hostHeader;
    headers.authorization = `Bearer ${token}`;
    headers['x-real-ip'] = rawIp;
    headers['x-forwarded-for'] = rawIp;
    headers['x-forwarded-proto'] = String(req.headers['x-forwarded-proto'] || (config.cookieSecure ? 'https' : 'http')).split(',')[0].trim();
    const lib = target.scheme === 'http' ? http : https;
    const options = {
      protocol: `${target.scheme}:`,
      hostname: target.hostname,
      port: target.port,
      path: upstreamPath,
      method: req.method,
      headers,
      agent: target.scheme === 'http' ? upstreamHttpAgent : upstreamHttpsAgent,
    };
    if (target.lookupIp) options.lookup = makeIpLookup(target.lookupIp);
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      let upstreamReq;
      try {
        upstreamReq = lib.request(options, (upstreamRes) => {
          if (upstreamRes.statusCode === 401) {
            upstreamRes.resume();
            sendJson(res, 403, { success: false, message: '当前账号无权执行该操作或订阅已过期', code: 'CAPABILITY_REQUIRED' });
            finish();
            return;
          }
          const outHeaders = {};
          for (const [key, value] of Object.entries(upstreamRes.headers || {})) {
            const lower = key.toLowerCase();
            if (['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'set-cookie'].includes(lower)) continue;
            outHeaders[key] = value;
          }
          res.statusCode = upstreamRes.statusCode || 502;
          for (const [key, value] of Object.entries(outHeaders)) {
            if (value !== undefined) res.setHeader(key, value);
          }
          upstreamRes.on('error', () => {
            if (!res.writableEnded) res.destroy();
            finish();
          });
          res.once('close', finish);
          res.once('finish', finish);
          upstreamRes.pipe(res);
        });
      } catch {
        if (!res.headersSent) sendJson(res, 502, { success: false, message: '核心服务暂不可用' });
        finish();
        return;
      }
      upstreamReq.setTimeout(300000, () => upstreamReq.destroy(new Error('upstream timeout')));
      upstreamReq.on('error', () => {
        if (!res.headersSent) sendJson(res, 502, { success: false, message: '核心服务暂不可用' });
        else if (!res.writableEnded) res.destroy();
        finish();
      });
      req.on('aborted', () => upstreamReq.destroy());
      res.once('close', () => {
        if (!res.writableEnded) upstreamReq.destroy();
      });
      req.pipe(upstreamReq);
    });
  }

  function proxyAgentUpgrade(req, socket, head) {
    const target = coreUpstreamFor(config.core?.agentUrl);
    if (!target) {
      socket.destroy();
      return;
    }
    const isTls = target.scheme === 'https';
    const clientIp = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    const headerLines = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      const value = req.rawHeaders[i + 1];
      const lower = String(name).toLowerCase();
      if (['host', 'x-real-ip', 'x-forwarded-for', 'x-forwarded-proto'].includes(lower)) continue;
      headerLines.push(`${name}: ${value}`);
    }
    const requestText = [
      `GET ${target.upstreamPath} HTTP/1.1`,
      ...headerLines,
      `Host: ${target.hostHeader}`,
      `X-Real-IP: ${clientIp}`,
      `X-Forwarded-For: ${clientIp}`,
      'X-Forwarded-Proto: https',
      '',
      '',
    ].join('\r\n');

    let responded = false;
    let upstreamSocket;
    const fail = () => {
      if (!responded && socket.writable && !socket.destroyed) {
        try {
          socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        } catch {
          // ignore
        }
      }
      socket.destroy();
      upstreamSocket?.destroy();
    };
    const connectOptions = { host: target.hostname, port: target.port };
    if (target.lookupIp) connectOptions.lookup = makeIpLookup(target.lookupIp);
    if (isTls) {
      connectOptions.servername = target.hostname;
      connectOptions.rejectUnauthorized = true;
      upstreamSocket = tls.connect(connectOptions);
    } else {
      upstreamSocket = net.connect(connectOptions);
    }
    const connectTimer = setTimeout(fail, 15000);
    connectTimer.unref?.();
    upstreamSocket.once('connect', () => {
      clearTimeout(connectTimer);
      upstreamSocket.setNoDelay(true);
      socket.setNoDelay(true);
      upstreamSocket.once('data', () => {
        responded = true;
      });
      upstreamSocket.on('error', fail);
      socket.on('error', () => upstreamSocket.destroy());
      socket.on('close', () => upstreamSocket.destroy());
      upstreamSocket.on('close', () => {
        if (!responded) fail();
        else socket.destroy();
      });
      try {
        upstreamSocket.write(requestText);
        if (head && head.length) upstreamSocket.write(head);
        socket.pipe(upstreamSocket);
        upstreamSocket.pipe(socket);
      } catch {
        fail();
      }
    });
    upstreamSocket.once('error', fail);
  }

  async function createOriginalSiteAgentPackage({ user, issued, os, arch, agentUrl }) {
    const adminToken = String(config.core?.adminToken || '').trim();
    if (!adminToken) throw apiError(503, '核心代理未配置 adminToken', 'CORE_ADMIN_TOKEN_MISSING');
    let endpoint;
    try {
      const configured = String(config.core?.agentPackageUrl || '').trim();
      endpoint = new URL(configured || 'api/accounts/agent-package', config.core?.opsUiUrl || '');
    } catch {
      throw apiError(502, '核心安装包接口地址未配置', 'CORE_PACKAGE_ENDPOINT_INVALID');
    }
    const username = String(user.username || '').slice(0, 120);
    const tags = [`user:${user.username}`];
    const payload = JSON.stringify({
      os,
      arch,
      server: agentUrl,
      enrollmentToken: issued.token,
      name: username,
      tags,
    });
    const lib = endpoint.protocol === 'http:' ? http : https;
    const response = await new Promise((resolve, reject) => {
      const req = lib.request({
        protocol: endpoint.protocol,
        hostname: endpoint.hostname,
        port: endpoint.port || (endpoint.protocol === 'http:' ? 80 : 443),
        path: `${endpoint.pathname}${endpoint.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Authorization: `Bearer ${adminToken}`,
          Host: endpoint.host,
        },
        timeout: 90000,
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
          if (raw.length > 4 * 1024 * 1024) res.destroy(new Error('核心响应过大'));
        });
        res.on('end', () => {
          let data = {};
          try { data = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
          resolve({ status: res.statusCode || 0, data, raw });
        });
      });
      req.on('timeout', () => req.destroy(new Error('请求原站生成安装包超时')));
      req.on('error', reject);
      req.end(payload);
    });
    if (response.status < 200 || response.status >= 300 || !response.data?.success || !response.data?.package?.downloadUrl) {
      const message = response.data?.message || `原站安装包接口返回 HTTP ${response.status}`;
      throw apiError(502, `原站生成安装包失败: ${message}`, 'ORIGINAL_SITE_PACKAGE_FAILED');
    }
    const pkg = response.data.package;
    return {
      os: pkg.os || os,
      arch: pkg.arch || arch,
      filename: pkg.filename,
      size: pkg.size,
      sha256: pkg.sha256,
      downloadPath: pkg.downloadUrl,
      downloadUrl: pkg.downloadUrl,
      expiresAt: pkg.expiresAt,
      ownerId: user.id,
      name: username,
      tags,
      server: agentUrl,
      source: 'original-site',
      note: '安装包已由原站临时生成并从原站私有地址直接下载；包内 config.json 已绑定当前账号。下载链接等同于接入凭据，请勿公开转发。',
    };
  }

  function mePayload(user, req) {
    const pub = publicUrls(req);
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
        agentUrl: pub.agentUrl,
        downloadsUrl: pub.downloadsUrl,
      },
      authConfig: service.getPublicAuthConfig(),
      mcpGatewayUrl: service.getMcpGatewaySettings().publicUrl,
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

  const publicCorePayload = (req) => {
    const pub = publicUrls(req);
    return { agentUrl: pub.agentUrl, downloadsUrl: pub.downloadsUrl };
  };

  route('GET', /^\/api\/catalog$/, async (req) => ({
    success: true,
    capabilities: CATALOG,
    core: publicCorePayload(req),
    settings: { trialDays: Number(store.state.settings.trialDays), trialPlanId: store.state.settings.trialPlanId },
    payment: {
      wechatPayConfigured: isWechatPayConfigured(store.state.settings.wechatPay),
      rewardPayConfigured: isRewardPayConfigured(store.state.settings.rewardPay),
    },
  }));

  route('GET', /^\/api\/plans$/, async (req) => ({
    success: true,
    plans: service.publicPlans(),
    capabilities: CATALOG,
    core: publicCorePayload(req),
    settings: { trialDays: Number(store.state.settings.trialDays), trialPlanId: store.state.settings.trialPlanId },
    payment: {
      wechatPayConfigured: isWechatPayConfigured(store.state.settings.wechatPay),
      rewardPayConfigured: isRewardPayConfigured(store.state.settings.rewardPay),
    },
  }));

  route('GET', /^\/api\/auth\/config$/, async () => ({
    success: true,
    ...service.getPublicAuthConfig(),
  }));

  route('POST', /^\/api\/auth\/login$/, async (req, res) => {
    const body = await readJson(req);
    const ip = requestIp(req);
    if (!checkLoginRate(ip, body.username)) {
      return { status: 429, body: { success: false, message: '登录尝试过于频繁，请稍后再试', code: 'RATE_LIMITED' } };
    }
    let user;
    try {
      user = service.authenticate(body.username, body.password);
    } catch (error) {
      if (error.code === 'USER_DISABLED') {
        store.audit('auth.login.blocked', { username: String(body.username || '').slice(0, 80), reason: 'USER_DISABLED', ip });
      }
      throw error;
    }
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

  route('POST', /^\/api\/auth\/send-register-code$/, async (req, res) => {
    const body = await readJson(req);
    const ip = requestIp(req);
    const result = await service.requestRegisterCode(body.email, ip);
    return { success: true, ...result, message: '验证码已发送，请查收邮箱' };
  });

  route('POST', /^\/api\/auth\/register$/, async (req, res) => {
    const body = await readJson(req);
    const user = service.registerUser({
      email: body.email,
      password: body.password,
      confirmPassword: body.confirmPassword,
      code: body.code,
    });
    const ip = requestIp(req);
    const session = service.createSession(user, { ip, ua: req.headers['user-agent'] });
    const maxAge = Math.max(0, session.expiresAt - Math.floor(Date.now() / 1000));
    res.setHeader('Set-Cookie', cookieString(req, config, session.token, maxAge));
    store.audit('auth.register.login', { userId: user.id, username: user.username, ip });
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
    return mePayload(auth.user, req);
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
    return { success: true, ...issued };
  });

  route('POST', /^\/api\/agent-package$/, async (req, res) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const issued = service.issueEnrollmentToken(auth.user);
    const agentUrl = publicUrls(req).agentUrl;
    const pkg = String(config.core?.adminToken || '').trim()
      ? await createOriginalSiteAgentPackage({
        user: auth.user,
        issued,
        os: body.os,
        arch: body.arch,
        agentUrl,
      })
      : await createUserAgentPackage(config, {
        user: auth.user,
        issued,
        os: body.os,
        arch: body.arch,
        agentUrl,
        logger,
      });
    store.audit('agent_package.create', {
      userId: auth.user.id,
      os: pkg.os,
      arch: pkg.arch,
      filename: pkg.filename,
      sha256: pkg.sha256,
      source: pkg.source || 'accounts',
    });
    return { success: true, package: pkg };
  });

  route('GET', /^\/api\/downloads\/private\/([^/]+)\/([^/]+)$/, async (req, res, match) => {
    const token = decodeURIComponent(match[1]);
    const filename = decodeURIComponent(match[2]);
    const found = privateAgentPackageFile(config, token, filename);
    if (!found) {
      sendJson(res, 404, { success: false, message: '下载链接不存在或已过期' });
      return { handled: true };
    }
    const stat = fs.statSync(found.file);
    res.statusCode = 200;
    res.setHeader('Content-Type', found.ext === 'zip' ? 'application/zip' : 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="${found.meta.filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'HEAD') {
      res.end();
      return { handled: true };
    }
    fs.createReadStream(found.file).pipe(res);
    return { handled: true };
  });

  route('POST', /^\/api\/enrollment-token$/, async (req, res) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    const issued = service.issueEnrollmentToken(auth.user);
    const pub = publicUrls(req);
    return {
      success: true,
      ...issued,
      agentUrl: pub.agentUrl,
      downloadsUrl: pub.downloadsUrl,
      agentConfig: {
        server: pub.agentUrl,
        enrollmentToken: issued.token,
        name: auth.user.username,
        tags: [`user:${auth.user.username}`],
        allowedRoots: [],
      },
      note: '把这段 config.json 放到客户端安装目录后安装；该凭证一次性有效，绑定当前账号。',
    };
  });

  const resolveGatewayUrl = (req) => {
    const configured = service.getMcpGatewaySettings().publicUrl;
    if (configured) return configured;
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
    const host = req.headers.host || 'localhost';
    return `${proto}://${host}/accounts/mcp`;
  };

  route('GET', /^\/api\/mcp-keys$/, async (req, res) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    const ent = service.entitlementFor(auth.user);
    return {
      success: true,
      gatewayUrl: resolveGatewayUrl(req),
      mcpEnabled: Boolean(service.getMcpGatewaySettings().enabled),
      capabilityGranted: service.hasCapabilityInEntitlement(ent, 'mcp.invoke'),
      keys: service.listMcpKeys(auth.user),
    };
  });

  route('POST', /^\/api\/mcp-keys$/, async (req, res) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const created = service.createMcpKey(auth.user, body.label || '');
    const gatewayUrl = resolveGatewayUrl(req);
    const mcpConfig = {
      mcpServers: {
        'ops-hub': {
          type: 'http',
          url: gatewayUrl,
          headers: { Authorization: `Bearer ${created.key}` },
        },
      },
    };
    return {
      success: true,
      key: created.key,
      record: created.record,
      gatewayUrl,
      mcpConfig,
      urlWithKey: `${gatewayUrl}?key=${encodeURIComponent(created.key)}`,
      message: 'MCP Key 只显示这一次，请立即保存；不需要时可在列表中撤销。',
    };
  });

  route('POST', /^\/api\/mcp-keys\/([^/]+)\/revoke$/, async (req, res, match) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    const record = service.revokeMcpKey(auth.user, decodeURIComponent(match[1]));
    return { success: true, record };
  });

  route('GET', /^\/api\/subscription-records$/, async (req, res) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    return { success: true, records: service.listSubscriptionRecordsForUser(auth.user) };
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
    const { order, reused } = await service.createOrder(auth.user, body.planId, {
      paymentMethod: body.paymentMethod,
    });
    let message = reused
      ? '已有相同套餐的待支付订单，已继续使用该订单。'
      : '订单已创建，待管理员确认收款后开通；也可以使用兑换码立即开通。';
    if (reused && order.status === 'pending' && order.paymentMethod === 'wechat' && order.wechatCodeUrl) {
      message = '已有相同套餐的待支付订单，请继续扫码支付。';
    }
    if (!reused && order.status === 'paid') message = '免费套餐已自动开通。';
    else if (!reused && order.paymentMethod === 'wechat' && order.wechatCodeUrl) message = '请使用微信扫描二维码完成支付，支付成功后自动开通。';
    return { success: true, order: service.publicOrder(order), message, reused };
  });

  route('GET', /^\/api\/orders\/([^/]+)$/, async (req, res, match) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    const order = store.state.orders[decodeURIComponent(match[1])];
    if (!order || order.userId !== auth.user.id) return { status: 404, body: { success: false, message: '订单不存在' } };
    return { success: true, order: service.publicOrder(order) };
  });

  route('POST', /^\/api\/orders\/([^/]+)\/sync$/, async (req, res, match) => {
    const auth = requireAuth(req, res);
    if (!auth) return { handled: true };
    const order = store.state.orders[decodeURIComponent(match[1])];
    if (!order || order.userId !== auth.user.id) return { status: 404, body: { success: false, message: '订单不存在' } };
    const result = await service.syncWechatOrder(order.id, auth.user, false);
    return { success: true, ...result };
  });

  route('GET', /^\/api\/payments\/reward\/config$/, async (req) => {
    const cfg = store.state.settings.rewardPay || {};
    const configured = isRewardPayConfigured(cfg);
    const pub = publicUrls(req);
    let qrUrl = '';
    if (configured && pub.base) {
      try {
        qrUrl = new URL('api/payments/reward/qr', pub.base).toString();
      } catch {
        qrUrl = '';
      }
    }
    return {
      success: true,
      enabled: configured,
      configured,
      qrUrl,
      instruction: String(cfg.instruction || ''),
      minOffsetCents: Number(cfg.minOffsetCents) || 1,
      maxOffsetCents: Number(cfg.maxOffsetCents) || 99,
    };
  });

  route('GET', /^\/api\/payments\/reward\/qr$/, async (req, res) => {
    const cfg = store.state.settings.rewardPay || {};
    if (!cfg.qrImage) return { status: 404, body: { success: false, message: '收款码未配置' } };
    let image;
    try {
      image = parseDataUrlImage(cfg.qrImage);
    } catch {
      return { status: 404, body: { success: false, message: '收款码不可用' } };
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', image.mime);
    res.setHeader('Content-Length', image.buffer.length);
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'HEAD') {
      res.end();
      return { handled: true };
    }
    res.end(image.buffer);
    return { handled: true };
  });

  route('POST', /^\/api\/payments\/reward\/notify$/, async (req, res) => {
    const rawBody = await readRawBody(req, 1024 * 1024);
    const result = service.handleRewardNotify({ headers: req.headers, rawBody });
    return { ok: true, success: true, ...result };
  });

  route('POST', /^\/api\/payments\/wechat\/notify$/, async (req, res) => {
    const raw = await readRawBody(req, 1024 * 1024);
    try {
      const result = await service.handleWechatNotify(req.headers, raw.toString('utf8'));
      return { code: 'SUCCESS', message: '成功', ...(result.ignored ? { ignored: true } : {}) };
    } catch (error) {
      const status = Number(error.status) || 401;
      store.audit('wechat.notify.failed', { reason: error.message });
      return { status, body: { code: 'FAIL', message: error.message || '回调处理失败' } };
    }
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

  route('POST', /^\/api\/admin\/users\/([^/]+)\/subscription\/adjust$/, async (req, res, match) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const user = service.adminAdjustSubscription(decodeURIComponent(match[1]), auth.user, body);
    return { success: true, user: service.publicUser(user) };
  });

  route('POST', /^\/api\/admin\/users\/([^/]+)\/subscription\/clear$/, async (req, res, match) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const user = service.adminClearSubscription(decodeURIComponent(match[1]), auth.user, body);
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

  route('POST', /^\/api\/admin\/orders\/([^/]+)\/refund$/, async (req, res, match) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const result = service.refundOrder(decodeURIComponent(match[1]), auth.user, {
      note: body.note || '',
      deductHours: body.deductHours !== false,
    });
    return { success: true, ...result };
  });

  route('POST', /^\/api\/admin\/orders\/([^/]+)\/sync$/, async (req, res, match) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const result = await service.syncWechatOrder(decodeURIComponent(match[1]), null, true);
    return { success: true, ...result };
  });

  route('POST', /^\/api\/admin\/test-email$/, async (req, res) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const to = String(body.to || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return { status: 400, body: { success: false, message: '收件邮箱格式不正确' } };
    if (!isEmailConfigured(store.state.settings.email)) {
      return { status: 503, body: { success: false, message: '邮件服务未配置（需要 SMTP host 和发件人 from）', code: 'EMAIL_NOT_CONFIGURED' } };
    }
    await sendMail(store.state.settings.email, {
      to,
      subject: '测试邮件',
      text: '这是一封测试邮件，说明 SMTP 配置可用。',
      html: '<p>这是一封测试邮件，说明 SMTP 配置可用。</p>',
    });
    store.audit('admin.test_email', { actorId: auth.user.id, to });
    return { success: true, message: '测试邮件已发送' };
  });

  route('GET', /^\/api\/admin\/subscription-records$/, async (req, res, _match, url) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    return { success: true, records: service.listAllSubscriptionRecords({ userId: url.searchParams.get('userId') || '' }) };
  });

  route('GET', /^\/api\/admin\/plans$/, async (req, res) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    return {
      success: true,
      plans: Object.values(store.state.plans).map((plan) => service.publicPlan(plan)),
      capabilities: CATALOG,
    };
  });

  route('POST', /^\/api\/admin\/plans$/, async (req, res) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const plan = service.createPlan(body, auth.user);
    return { success: true, plan: service.publicPlan(plan) };
  });

  route('PUT', /^\/api\/admin\/plans\/([^/]+)$/, async (req, res, match) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const body = await readJson(req);
    const plan = service.updatePlan(decodeURIComponent(match[1]), body, auth.user);
    return { success: true, plan: service.publicPlan(plan) };
  });

  route('DELETE', /^\/api\/admin\/plans\/([^/]+)$/, async (req, res, match) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    const deleted = service.deletePlan(decodeURIComponent(match[1]), auth.user);
    return { success: true, ...deleted };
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
    const body = await readJson(req, 4 * 1024 * 1024);
    const settings = service.updateSettings(body, auth.user);
    return { success: true, settings };
  });

  route('GET', /^\/api\/admin\/audit$/, async (req, res, _match, url) => {
    const auth = requireAdmin(req, res);
    if (!auth) return { handled: true };
    return { success: true, audit: store.listAudit(Number(url.searchParams.get('limit') || 200)) };
  });

  function mcpKeyFromRequest(req, url) {
    return bearerToken(req) || String(url.searchParams.get('key') || '').trim();
  }

  async function handleMcpGateway(req, res, url) {
    const method = req.method.toUpperCase();
    if (!['POST', 'GET', 'DELETE'].includes(method)) {
      sendJson(res, 405, { success: false, message: 'method not allowed' });
      return;
    }
    const token = mcpKeyFromRequest(req, url);
    let auth;
    try {
      auth = service.authenticateMcpKey(token);
    } catch (error) {
      const status = Number(error.status) || 401;
      if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
      sendJson(res, status, {
        success: false,
        message: error.message || 'MCP Key 无效',
        code: error.code || 'UNAUTHORIZED',
      });
      return;
    }
    const mg = service.getMcpGatewaySettings();
    if (!mg.enabled || (!mg.upstreamDomain && !mg.upstreamIp)) {
      sendJson(res, 503, { success: false, message: 'MCP 网关未启用或未配置真实上游', code: 'MCP_GATEWAY_NOT_CONFIGURED' });
      return;
    }
    let bodyBuffer = Buffer.alloc(0);
    if (method === 'POST') {
      try {
        bodyBuffer = await readRawBody(req, 2 * 1024 * 1024);
      } catch (error) {
        sendJson(res, Number(error.status) || 400, { success: false, message: error.message || '请求体读取失败' });
        return;
      }
    }
    let issued;
    try {
      issued = service.issueCapabilityToken(auth.user, {
        ttlSec: Number(config.auth.mcpCapabilityTtlSec) || 300,
      });
    } catch (error) {
      sendJson(res, 403, { success: false, message: error.message || '无法签发上游凭证', code: error.code || 'FORBIDDEN' });
      return;
    }
    service.touchMcpKey(auth.record);
    const upstreamHost = mg.upstreamDomain || mg.upstreamIp;
    const scheme = mg.upstreamScheme === 'http' ? 'http' : 'https';
    const lib = scheme === 'http' ? http : https;
    const headers = {
      authorization: `Bearer ${issued.token}`,
      accept: req.headers.accept || 'application/json, text/event-stream',
      'accept-encoding': 'identity',
      'user-agent': 'ops-accounts-gateway/0.1.0',
    };
    if (method === 'POST') {
      headers['content-type'] = req.headers['content-type'] || 'application/json';
      headers['content-length'] = String(bodyBuffer.length);
    }
    for (const name of ['mcp-session-id', 'mcp-protocol-version', 'last-event-id']) {
      if (req.headers[name]) headers[name] = req.headers[name];
    }
    const options = {
      method,
      hostname: upstreamHost,
      port: mg.upstreamPort,
      path: mg.upstreamPath,
      headers,
      agent: scheme === 'http' ? upstreamHttpAgent : upstreamHttpsAgent,
    };
    if (mg.upstreamDomain && mg.upstreamIp && net.isIP(mg.upstreamIp)) {
      options.lookup = makeIpLookup(mg.upstreamIp);
    }
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };
      const upstreamReq = lib.request(options, (upstreamRes) => {
        const outHeaders = {};
        for (const [key, value] of Object.entries(upstreamRes.headers || {})) {
          if (HOP_HEADERS.has(String(key).toLowerCase())) continue;
          outHeaders[key] = value;
        }
        if (!res.headersSent) res.writeHead(upstreamRes.statusCode || 502, outHeaders);
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        upstreamRes.on('data', (chunk) => {
          if (!res.write(chunk)) upstreamRes.pause();
        });
        res.on('drain', () => upstreamRes.resume());
        upstreamRes.on('end', () => {
          if (!res.writableEnded) res.end();
          finish();
        });
        upstreamRes.on('error', (error) => {
          if (!res.headersSent) sendJson(res, 502, { success: false, message: '上游 MCP 响应错误' });
          else if (!res.writableEnded) res.destroy();
          finish(error);
        });
      });
      upstreamReq.on('error', (error) => {
        if (!res.headersSent) {
          sendJson(res, 502, { success: false, message: 'MCP 上游不可用', code: 'MCP_UPSTREAM_UNAVAILABLE' });
        } else if (!res.writableEnded) {
          res.destroy();
        }
        logger?.warn?.(`MCP 上游请求失败: ${error.message}`);
        finish(error);
      });
      res.on('close', () => {
        if (!res.writableEnded) upstreamReq.destroy();
      });
      if (bodyBuffer.length) upstreamReq.write(bodyBuffer);
      upstreamReq.end();
    }).catch(() => {
      // 错误已在回调中响应
    });
  }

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
    if (pathname === '/mcp' || pathname === '/mcp/') {
      await handleMcpGateway(req, res, url);
      return;
    }
    // 客户侧不再提供核心 Ops Hub 面板或任何跳转，旧的 /ops 入口回落到账号中心自己的界面。
    if (pathname === '/ops' || pathname.startsWith('/ops/')) {
      res.statusCode = 302;
      res.setHeader('Location', publicUrls(req).base || '/');
      res.end();
      return;
    }
    if (pathname === '/downloads') {
      res.statusCode = 302;
      res.setHeader('Location', publicUrls(req).downloadsUrl || './downloads/');
      res.end();
      return;
    }
    if (pathname.startsWith('/downloads/')) {
      await proxyCoreHttp(req, res, url, '/downloads', config.core.downloadsUrl);
      return;
    }
    if (pathname === '/api/console' || pathname.startsWith('/api/console/')) {
      const auth = requireAuth(req, res);
      if (!auth) return;
      await proxyCoreConsole(req, res, url, auth.user);
      return;
    }
    if (pathname === '/agent') {
      sendJson(res, 426, { success: false, message: '需要 WebSocket 升级连接' });
      return;
    }
    // 无授权营销页：无需登录即可访问，登录页的“查看产品介绍”会打开这里。
    if (pathname === '/marketing' || pathname === '/marketing/') {
      serveStatic(req, res, '/marketing.html');
      return;
    }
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
  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/agent') {
      socket.destroy();
      return;
    }
    proxyAgentUpgrade(req, socket, head);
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
