import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { createAccountsServer } from '../server.js';
import { verifyCompactToken } from '../security.js';

async function startApp(t, configOverride = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-accounts-feat-'));
  const config = {
    host: '127.0.0.1',
    port: 0,
    dataDir: path.join(dir, 'data'),
    frontendDir: path.resolve(import.meta.dirname, '..', '..', 'frontend'),
    cookieSecure: false,
    auth: {
      issuer: 'ops-accounts',
      audience: 'ops-hub',
      sessionTtlSec: 3600,
      tokenTtlSec: 3600,
      enrollmentTtlSec: 3600,
      mcpCapabilityTtlSec: 300,
    },
    trial: { days: 7, planId: 'basic' },
    core: {
      agentUrl: 'wss://example.test/agent',
      opsUiUrl: 'https://example.test/ops/',
      downloadsUrl: 'https://example.test/downloads/',
    },
    bootstrapAdmin: { username: 'admin', password: 'AdminPass123!', displayName: 'Admin' },
    __file: path.join(dir, 'config.json'),
    __baseDir: dir,
    __colors: {
      keysDir: path.join(dir, 'data', 'keys'),
      accountsFile: path.join(dir, 'data', 'accounts.json'),
      auditFile: path.join(dir, 'data', 'audit.jsonl'),
    },
    ...configOverride,
  };
  const app = createAccountsServer({ config, logger: { info() {}, warn() {}, error() {} } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { app, base: `http://127.0.0.1:${port}`, config };
}

async function call(base, pathname, { method = 'GET', body, token, headers: extraHeaders } = {}) {
  const headers = { ...(extraHeaders || {}) };
  if (body !== undefined && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: body !== undefined ? (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

async function loginAdmin(base) {
  const res = await call(base, '/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'AdminPass123!' } });
  assert.equal(res.status, 200);
  return res.data.token;
}

async function createAndLoginUser(base, adminToken, username) {
  const created = await call(base, '/api/admin/users', {
    method: 'POST',
    token: adminToken,
    body: { username, password: 'UserPass123!', email: `${username}@test.local` },
  });
  assert.equal(created.status, 200);
  const login = await call(base, '/api/auth/login', { method: 'POST', body: { username, password: 'UserPass123!' } });
  assert.equal(login.status, 200);
  return { user: login.data.user, token: login.data.token };
}

// ---------- Mock SMTP server ----------
function startMockSmtp() {
  const messages = [];
  let resolveNext = null;
  const server = net.createServer((socket) => {
    socket.write('220 mock-smtp ready\r\n');
    let buffer = '';
    let inData = false;
    let dataLines = [];
    let authStep = 0;
    const onLine = (line) => {
      if (inData) {
        if (line === '.') {
          inData = false;
          const raw = dataLines.join('\r\n');
          dataLines = [];
          messages.push(raw);
          if (resolveNext) {
            const fn = resolveNext;
            resolveNext = null;
            fn(raw);
          }
          socket.write('250 queued\r\n');
        } else {
          dataLines.push(line.startsWith('..') ? line.slice(1) : line);
        }
        return;
      }
      if (authStep === 1) {
        authStep = 2;
        socket.write('334 UGFzc3dvcmQ6\r\n');
        return;
      }
      if (authStep === 2) {
        authStep = 0;
        socket.write('235 auth ok\r\n');
        return;
      }
      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
        socket.write('250-mock-smtp\r\n250 AUTH LOGIN PLAIN\r\n');
      } else if (upper.startsWith('AUTH LOGIN')) {
        authStep = 1;
        socket.write('334 VXNlcm5hbWU6\r\n');
      } else if (upper.startsWith('AUTH PLAIN')) {
        socket.write('235 auth ok\r\n');
      } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) {
        socket.write('250 ok\r\n');
      } else if (upper === 'DATA') {
        inData = true;
        socket.write('354 end with .\r\n');
      } else if (upper === 'QUIT') {
        socket.write('221 bye\r\n');
        socket.end();
      } else {
        socket.write('250 ok\r\n');
      }
    };
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const idx = buffer.indexOf('\r\n');
        if (idx < 0) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        onLine(line);
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        messages,
        nextMessage() {
          if (messages.length) return Promise.resolve(messages.shift());
          return new Promise((res) => { resolveNext = res; });
        },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function extractCodeFromMail(raw) {
  const match = /Content-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)(?:\r\n--|\r\n?$)/.exec(raw);
  assert.ok(match, 'mail body not found');
  const decoded = Buffer.from(match[1].replace(/\s+/g, ''), 'base64').toString('utf8');
  const code = /验证码是：(\d{6})/.exec(decoded);
  assert.ok(code, `code not found in ${decoded}`);
  return code[1];
}

test('registration defaults off; enable + email code registration works', async (t) => {
  const smtp = await startMockSmtp();
  t.after(() => smtp.close());
  const { base } = await startApp(t);
  const adminToken = await loginAdmin(base);

  let authCfg = await call(base, '/api/auth/config');
  assert.equal(authCfg.data.registrationEnabled, false);
  let res = await call(base, '/api/auth/send-register-code', { method: 'POST', body: { email: 'new@test.local' } });
  assert.equal(res.status, 403);
  res = await call(base, '/api/auth/register', { method: 'POST', body: { email: 'new@test.local', code: '123456', password: 'NewPass123!', confirmPassword: 'NewPass123!' } });
  assert.equal(res.status, 403);

  const saved = await call(base, '/api/admin/settings', {
    method: 'PUT',
    token: adminToken,
    body: {
      registration: { enabled: true, codeTtlSec: 600, resendCooldownSec: 10, maxCodesPerHour: 5 },
      email: {
        host: '127.0.0.1',
        port: smtp.port,
        secure: false,
        requireTls: false,
        user: 'smtp-user',
        password: 'smtp-pass',
        from: 'noreply@test.local',
        fromName: '',
      },
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.settings.registration.enabled, true);
  assert.equal(saved.data.settings.email.hasPassword, true);
  assert.equal(saved.data.settings.emailConfigured, true);
  assert.equal(saved.data.settings.email.password, '');
  authCfg = await call(base, '/api/auth/config');
  assert.equal(authCfg.data.registrationEnabled, true);
  assert.equal(authCfg.data.emailConfigured, true);

  res = await call(base, '/api/auth/send-register-code', { method: 'POST', body: { email: 'New@Test.Local' } });
  assert.equal(res.status, 200);
  const mail = await smtp.nextMessage();
  const code = extractCodeFromMail(mail);
  assert.match(mail, /Subject: =\?UTF-8\?B\?/);
  const subjectMatch = /Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(mail);
  assert.ok(subjectMatch);
  const decodedSubject = Buffer.from(subjectMatch[1], 'base64').toString('utf8');
  assert.match(decodedSubject, /^注册验证码：\d{6}$/);
  assert.ok(!decodedSubject.includes('Ops Hub'));
  const bodyMatch = /Content-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)(?:\r\n--|\r\n?$)/.exec(mail);
  assert.ok(bodyMatch);
  const decodedBody = Buffer.from(bodyMatch[1].replace(/\s+/g, ''), 'base64').toString('utf8');
  assert.match(decodedBody, /你的注册验证码是：\d{6}/);
  assert.ok(!decodedBody.includes('Ops Hub'));
  assert.match(mail, /From: noreply@test\.local/);

  // wrong code rejected
  res = await call(base, '/api/auth/register', {
    method: 'POST',
    body: { email: 'new@test.local', code: code === '000000' ? '111111' : '000000', password: 'NewPass123!', confirmPassword: 'NewPass123!' },
  });
  assert.equal(res.status, 400);

  // password confirmation mismatch rejected before consuming the code
  res = await call(base, '/api/auth/register', {
    method: 'POST',
    body: { email: 'new@test.local', code, password: 'NewPass123!', confirmPassword: 'OtherPass123!' },
  });
  assert.equal(res.status, 400);
  assert.match(res.data.message, /两次输入的密码不一致/);

  res = await call(base, '/api/auth/register', {
    method: 'POST',
    body: { email: 'new@test.local', code, password: 'NewPass123!', confirmPassword: 'NewPass123!' },
  });
  assert.equal(res.status, 200);
  assert.ok(res.data.token);
  assert.equal(res.data.user.username, 'new@test.local');
  assert.equal(res.data.user.email, 'new@test.local');
  assert.equal(res.data.user.displayName, 'new@test.local');
  assert.equal(res.data.entitlement.kind, 'trial');
  assert.ok(res.data.entitlement.capabilities.includes('mcp.invoke'));

  // login with email works
  const login = await call(base, '/api/auth/login', { method: 'POST', body: { username: 'new@test.local', password: 'NewPass123!' } });
  assert.equal(login.status, 200);
  assert.equal(login.data.user.username, 'new@test.local');

  // duplicate email cannot request code again
  res = await call(base, '/api/auth/send-register-code', { method: 'POST', body: { email: 'new@test.local' } });
  assert.equal(res.status, 409);
});

function signWechatRequestForTest(method, urlPath, body, { mchId, serialNo, privateKey, timestamp, nonce }) {
  const message = `${method}\n${urlPath}\n${timestamp}\n${nonce}\n${body}\n`;
  const signature = crypto.createSign('RSA-SHA256').update(message, 'utf8').sign(privateKey, 'base64');
  return `WECHATPAY2-SHA256-RSA2048 mchid="${mchId}",nonce_str="${nonce}",signature="${signature}",timestamp="${timestamp}",serial_no="${serialNo}"`;
}

test('WeChat Pay native order creation, signed callback activation, sync and idempotency', async (t) => {
  const merchantKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const platformKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const merchantPrivateKey = merchantKeys.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const merchantPublicKey = merchantKeys.publicKey.export({ type: 'spki', format: 'pem' });
  const platformPrivateKey = platformKeys.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const platformPublicKey = platformKeys.publicKey.export({ type: 'spki', format: 'pem' });
  const apiV3Key = '0123456789abcdef0123456789abcdef';
  const mchId = '1900000001';
  const appId = 'wx-test-app';
  const requests = [];
  const orderTotals = new Map();
  const mockWechat = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, raw });
      if (req.method === 'POST' && req.url === '/v3/pay/transactions/native') {
        const body = JSON.parse(raw);
        const auth = String(req.headers.authorization || '');
        const params = Object.fromEntries([...auth.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
        const message = `POST\n/v3/pay/transactions/native\n${params.timestamp}\n${params.nonce_str}\n${raw}\n`;
        const valid = crypto.createVerify('RSA-SHA256').update(message, 'utf8').verify(merchantPublicKey, params.signature, 'base64');
        assert.equal(valid, true, 'WeChat request signature should verify with merchant public key');
        assert.equal(params.mchid, mchId);
        assert.equal(params.serial_no, 'MERCHANT-SERIAL');
        orderTotals.set(body.out_trade_no, body.amount.total);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code_url: `weixin://wxpay/bizpayurl?pr=${body.out_trade_no}` }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/v3/pay/transactions/out-trade-no/')) {
        const outTradeNo = decodeURIComponent(req.url.split('/').pop().split('?')[0]);
        const total = orderTotals.get(outTradeNo);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          appid: appId,
          mchid: mchId,
          out_trade_no: outTradeNo,
          transaction_id: `TX-${outTradeNo}`,
          trade_state: 'SUCCESS',
          success_time: '2026-12-24T12:00:00+08:00',
          amount: { total, currency: 'CNY' },
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'NOT_FOUND', message: 'not found' }));
    });
  });
  await new Promise((resolve) => mockWechat.listen(0, '127.0.0.1', resolve));
  const wechatPort = mockWechat.address().port;
  t.after(() => new Promise((r) => mockWechat.close(() => r())));

  const started = await startApp(t);
  const { base } = started;
  const adminToken = await loginAdmin(base);
  const saved = await call(base, '/api/admin/settings', {
    method: 'PUT',
    token: adminToken,
    body: {
      wechatPay: {
        appId,
        mchId,
        apiV3Key,
        merchantSerialNo: 'MERCHANT-SERIAL',
        merchantPrivateKey,
        platformSerialNo: 'PLATFORM-SERIAL',
        platformPublicKey,
        notifyUrl: 'https://accounts.test/accounts/api/payments/wechat/notify',
        apiBase: `http://127.0.0.1:${wechatPort}`,
      },
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.settings.wechatPayConfigured, true);
  assert.equal(saved.data.settings.wechatPay.hasApiV3Key, true);
  assert.equal(saved.data.settings.wechatPay.apiV3Key, '');

  const user = await createAndLoginUser(base, adminToken, 'buyer');
  const orderRes = await call(base, '/api/orders', {
    method: 'POST',
    token: user.token,
    body: { planId: 'pro' },
  });
  assert.equal(orderRes.status, 200);
  const order = orderRes.data.order;
  assert.equal(order.status, 'pending');
  assert.equal(order.paymentMethod, 'wechat');
  assert.match(order.wechatCodeUrl, /^weixin:\/\/wxpay/);
  assert.equal(requests.length, 1);
  assert.equal(orderTotals.get(order.id), 500);

  // Repeated click on the same subscription reuses pending order and does not create another WeChat prepay
  const repeatRes = await call(base, '/api/orders', {
    method: 'POST',
    token: user.token,
    body: { planId: 'pro' },
  });
  assert.equal(repeatRes.status, 200);
  assert.equal(repeatRes.data.reused, true);
  assert.equal(repeatRes.data.order.id, order.id);
  assert.equal(repeatRes.data.order.wechatCodeUrl, order.wechatCodeUrl);
  assert.equal(requests.length, 1);

  // Concurrent clicks share the same in-flight prepay and return the same order
  const buyerUser = started.app.service.findUserByUsername('buyer');
  const requestsBeforeConcurrent = requests.length;
  const [c1, c2] = await Promise.all([
    started.app.service.createOrder(buyerUser, 'basic'),
    started.app.service.createOrder(buyerUser, 'basic'),
  ]);
  assert.equal(c1.order.id, c2.order.id);
  assert.equal(c2.reused, true);
  assert.ok(c1.order.wechatCodeUrl);
  assert.equal(requests.length, requestsBeforeConcurrent + 1);

  // Callback: encrypt resource and sign with platform key
  const resourcePlain = JSON.stringify({
    appid: appId,
    mchid: mchId,
    out_trade_no: order.id,
    transaction_id: `TX-${order.id}`,
    trade_state: 'SUCCESS',
    success_time: '2026-12-24T12:00:00+08:00',
    amount: { total: order.amountCents, currency: 'CNY' },
  });
  const nonce = '123456789012';
  const aad = 'transaction';
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(apiV3Key, 'utf8'), Buffer.from(nonce, 'utf8'));
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(resourcePlain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  const notifyBody = JSON.stringify({
    id: 'evt-1',
    event_type: 'TRANSACTION.SUCCESS',
    resource: {
      algorithm: 'AEAD_AES_256_GCM',
      ciphertext: encrypted.toString('base64'),
      nonce,
      associated_data: aad,
    },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const notifyNonce = 'notify-nonce-123';
  const notifySignature = crypto.createSign('RSA-SHA256')
    .update(`${ts}\n${notifyNonce}\n${notifyBody}\n`, 'utf8')
    .sign(platformPrivateKey, 'base64');
  const notifyHeaders = {
    'Content-Type': 'application/json',
    'Wechatpay-Timestamp': ts,
    'Wechatpay-Nonce': notifyNonce,
    'Wechatpay-Signature': notifySignature,
    'Wechatpay-Serial': 'PLATFORM-SERIAL',
  };
  const notify = await call(base, '/api/payments/wechat/notify', { method: 'POST', body: notifyBody, headers: notifyHeaders });
  assert.equal(notify.status, 200);
  assert.equal(notify.data.code, 'SUCCESS');

  const me = await call(base, '/api/me', { token: user.token });
  assert.equal(me.data.entitlement.kind, 'paid');
  assert.equal(me.data.entitlement.planId, 'pro');
  assert.ok(me.data.entitlement.capabilities.includes('mcp.invoke'));
  const firstExpiry = me.data.entitlement.expiresAtSec;

  // Duplicate callback is idempotent and must not extend twice
  const notifyAgain = await call(base, '/api/payments/wechat/notify', { method: 'POST', body: notifyBody, headers: notifyHeaders });
  assert.equal(notifyAgain.status, 200);
  const meAgain = await call(base, '/api/me', { token: user.token });
  assert.equal(meAgain.data.entitlement.expiresAtSec, firstExpiry);

  // Tampered signature rejected
  const badNotify = await call(base, '/api/payments/wechat/notify', {
    method: 'POST',
    body: notifyBody,
    headers: { ...notifyHeaders, 'Wechatpay-Signature': 'AAAA' + notifySignature.slice(4) },
  });
  assert.equal(badNotify.status, 401);
  assert.equal(badNotify.data.code, 'FAIL');

  // Sync endpoint queries WeChat and activates a second order
  const order2Res = await call(base, '/api/orders', {
    method: 'POST',
    token: user.token,
    body: { planId: 'basic' },
  });
  assert.equal(order2Res.status, 200);
  const order2 = order2Res.data.order;
  assert.equal(order2.status, 'pending');
  const sync = await call(base, `/api/orders/${order2.id}/sync`, { method: 'POST', token: user.token, body: {} });
  assert.equal(sync.status, 200);
  assert.equal(sync.data.paid, true);
  assert.equal(sync.data.order.status, 'paid');

  // Expired QR order is auto-cancelled and replaced, never left as a duplicate pending order
  const order3Res = await call(base, '/api/orders', {
    method: 'POST',
    token: user.token,
    body: { planId: 'pro' },
  });
  assert.equal(order3Res.status, 200);
  const order3 = order3Res.data.order;
  started.app.store.state.orders[order3.id].wechatPrepayAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const order4Res = await call(base, '/api/orders', {
    method: 'POST',
    token: user.token,
    body: { planId: 'pro' },
  });
  assert.equal(order4Res.status, 200);
  assert.equal(order4Res.data.reused, false);
  assert.notEqual(order4Res.data.order.id, order3.id);
  const oldOrderRes = await call(base, `/api/orders/${order3.id}`, { token: user.token });
  assert.equal(oldOrderRes.data.order.status, 'cancelled');
});

test('repeated paid subscription clicks reuse pending order instead of creating duplicates', async (t) => {
  const { app, base } = await startApp(t);
  const adminToken = await loginAdmin(base);
  const user = await createAndLoginUser(base, adminToken, 'clicker');
  const body = { planId: 'pro' };

  const first = await call(base, '/api/orders', { method: 'POST', token: user.token, body });
  assert.equal(first.status, 200);
  assert.equal(first.data.reused, false);
  const firstId = first.data.order.id;

  // Simulate a legacy duplicate pending order created before the dedupe fix
  const legacyDup = {
    ...app.store.state.orders[firstId],
    id: 'ord_legacy_dup',
    createdAt: new Date(Date.parse(first.data.order.createdAt) - 60000).toISOString(),
  };
  app.store.state.orders[legacyDup.id] = legacyDup;

  const again = await call(base, '/api/orders', { method: 'POST', token: user.token, body });
  assert.equal(again.status, 200);
  assert.equal(again.data.reused, true);
  assert.equal(again.data.order.id, firstId);
  assert.match(again.data.message, /已有/);
  const legacyAfter = await call(base, `/api/orders/${legacyDup.id}`, { token: user.token });
  assert.equal(legacyAfter.data.order.status, 'cancelled');

  let list = await call(base, '/api/orders', { token: user.token });
  assert.equal(list.data.orders.filter((item) => item.status === 'pending').length, 1);

  const other = await call(base, '/api/orders', {
    method: 'POST',
    token: user.token,
    body: { planId: 'basic' },
  });
  assert.equal(other.status, 200);
  assert.equal(other.data.reused, false);
  assert.notEqual(other.data.order.id, firstId);

  const pay = await call(base, `/api/admin/orders/${firstId}/pay`, { method: 'POST', token: adminToken, body: {} });
  assert.equal(pay.status, 200);
  const afterPay = await call(base, '/api/orders', { method: 'POST', token: user.token, body });
  assert.equal(afterPay.status, 200);
  assert.equal(afterPay.data.reused, false);
  assert.notEqual(afterPay.data.order.id, firstId);
});

test('plan management supports add/edit/delete with single hourly duration', async (t) => {
  const { base, app } = await startApp(t);
  const adminToken = await loginAdmin(base);

  let plans = await call(base, '/api/plans');
  const basic = plans.data.plans.find((p) => p.id === 'basic');
  assert.equal(basic.durationHours, 24);
  assert.equal(basic.durationLabel, '24 小时（1 天）');
  assert.equal(basic.priceCents, 200);
  assert.equal('durations' in basic, false);

  const created = await call(base, '/api/admin/plans', {
    method: 'POST',
    token: adminToken,
    body: { name: '小时版', description: '按小时计费', durationHours: 6, priceCents: 123, limits: { maxClients: 2, maxConcurrentJobs: 3 } },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const id = created.data.plan.id;
  assert.match(id, /^plan_/);
  assert.equal(created.data.plan.durationHours, 6);
  assert.equal(created.data.plan.durationLabel, '6 小时');
  assert.equal(created.data.plan.priceCents, 123);
  assert.ok(created.data.plan.capabilities.includes('mcp.invoke'));

  const updated = await call(base, `/api/admin/plans/${id}`, {
    method: 'PUT',
    token: adminToken,
    body: { name: '小时版+', durationHours: 36, priceCents: 456, capabilities: ['client.list', 'mcp.invoke'] },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.plan.name, '小时版+');
  assert.equal(updated.data.plan.durationHours, 36);
  assert.equal(updated.data.plan.durationLabel, '36 小时');
  assert.equal(updated.data.plan.priceCents, 456);

  const legacy = await call(base, `/api/admin/plans/${id}`, {
    method: 'PUT',
    token: adminToken,
    body: { durations: [{ id: '1d', priceCents: 100 }] },
  });
  assert.equal(legacy.status, 400);

  const user = await createAndLoginUser(base, adminToken, 'hourlybuyer');
  const orderRes = await call(base, '/api/orders', { method: 'POST', token: user.token, body: { planId: id } });
  assert.equal(orderRes.status, 200, JSON.stringify(orderRes.data));
  assert.equal(orderRes.data.order.amountCents, 456);
  assert.equal(orderRes.data.order.durationHours, 36);
  assert.equal(orderRes.data.order.durationLabel, '36 小时');
  const paid = await call(base, `/api/admin/orders/${orderRes.data.order.id}/pay`, { method: 'POST', token: adminToken, body: {} });
  assert.equal(paid.status, 200);
  const me = await call(base, '/api/me', { token: user.token });
  assert.equal(me.data.entitlement.kind, 'paid');
  assert.equal(me.data.entitlement.planId, id);
  assert.ok(me.data.entitlement.hoursLeft >= 35 && me.data.entitlement.hoursLeft <= 36);

  const blocked = await call(base, `/api/admin/plans/${id}`, { method: 'DELETE', token: adminToken });
  assert.equal(blocked.status, 400);
  const storedUser = app.store.state.users[user.user.id];
  storedUser.subscription.expiresAt = Math.floor(Date.now() / 1000) - 10;
  app.store.save();
  const deleted = await call(base, `/api/admin/plans/${id}`, { method: 'DELETE', token: adminToken });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  plans = await call(base, '/api/plans');
  assert.equal(plans.data.plans.some((p) => p.id === id), false);

  const deleteTrial = await call(base, '/api/admin/plans/basic', { method: 'DELETE', token: adminToken });
  assert.equal(deleteTrial.status, 400);
});

test('paid order refund revokes order and can deduct granted subscription hours', async (t) => {
  const { base, app } = await startApp(t);
  const adminToken = await loginAdmin(base);
  const user = await createAndLoginUser(base, adminToken, 'refundbuyer');

  const orderRes = await call(base, '/api/orders', { method: 'POST', token: user.token, body: { planId: 'pro' } });
  assert.equal(orderRes.status, 200);
  const order = orderRes.data.order;
  const paid = await call(base, `/api/admin/orders/${order.id}/pay`, { method: 'POST', token: adminToken, body: {} });
  assert.equal(paid.status, 200);
  const grant = await call(base, `/api/admin/users/${user.user.id}/grant`, {
    method: 'POST',
    token: adminToken,
    body: { planId: 'pro', hours: 24 },
  });
  assert.equal(grant.status, 200);

  const meBefore = await call(base, '/api/me', { token: user.token });
  const beforeExpiresAt = meBefore.data.entitlement.expiresAtSec;
  assert.ok(meBefore.data.entitlement.hoursLeft >= 47);

  const refund = await call(base, `/api/admin/orders/${order.id}/refund`, {
    method: 'POST',
    token: adminToken,
    body: { note: '测试退款', deductHours: true },
  });
  assert.equal(refund.status, 200, JSON.stringify(refund.data));
  assert.equal(refund.data.order.status, 'refunded');
  assert.equal(refund.data.order.refundNote, '测试退款');
  assert.equal(refund.data.order.refundDeductedHours, 24);
  assert.equal(refund.data.deductedHours, 24);
  assert.ok(refund.data.order.refundedAt);

  const meAfter = await call(base, '/api/me', { token: user.token });
  assert.equal(meAfter.data.entitlement.kind, 'paid');
  assert.ok(Math.abs(meAfter.data.entitlement.expiresAtSec - (beforeExpiresAt - 24 * 3600)) <= 2);

  const records = await call(base, '/api/subscription-records', { token: user.token });
  const refundRecord = records.data.records.find((item) => item.source === 'refund' && item.orderId === order.id);
  assert.ok(refundRecord);
  assert.equal(refundRecord.sourceLabel, '退款撤销');

  // 重复退款幂等，不重复扣减
  const again = await call(base, `/api/admin/orders/${order.id}/refund`, { method: 'POST', token: adminToken, body: {} });
  assert.equal(again.status, 200);
  assert.equal(again.data.alreadyRefunded, true);
  assert.equal(again.data.deductedHours, 0);

  // 不勾选扣回时长：订单退款但订阅保持不动
  const order2Res = await call(base, '/api/orders', { method: 'POST', token: user.token, body: { planId: 'pro' } });
  const order2 = order2Res.data.order;
  await call(base, `/api/admin/orders/${order2.id}/pay`, { method: 'POST', token: adminToken, body: {} });
  const meBeforeNoDeduct = await call(base, '/api/me', { token: user.token });
  const refundNoDeduct = await call(base, `/api/admin/orders/${order2.id}/refund`, {
    method: 'POST',
    token: adminToken,
    body: { note: '补偿，不扣时长', deductHours: false },
  });
  assert.equal(refundNoDeduct.status, 200);
  assert.equal(refundNoDeduct.data.order.status, 'refunded');
  assert.equal(refundNoDeduct.data.deductedHours, 0);
  const meAfterNoDeduct = await call(base, '/api/me', { token: user.token });
  assert.equal(meAfterNoDeduct.data.entitlement.expiresAtSec, meBeforeNoDeduct.data.entitlement.expiresAtSec);
  const stored = app.store.state.orders[order2.id];
  assert.equal(stored.refundDeductHours, false);
});

test('admin can adjust exact expiry and clear user subscription', async (t) => {
  const { base, app } = await startApp(t);
  const adminToken = await loginAdmin(base);
  const user = await createAndLoginUser(base, adminToken, 'expiryuser');

  const targetTrial = new Date(Date.now() + 3 * 3600 * 1000);
  let res = await call(base, `/api/admin/users/${user.user.id}/subscription/adjust`, {
    method: 'POST',
    token: adminToken,
    body: { mode: 'trial', expiresAt: targetTrial.toISOString(), note: '试用改期' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.ok(Math.abs(Date.parse(res.data.user.trialEndsAt) - targetTrial.getTime()) <= 1000);
  let me = await call(base, '/api/me', { token: user.token });
  assert.equal(me.data.entitlement.kind, 'trial');
  assert.ok(me.data.entitlement.hoursLeft >= 2 && me.data.entitlement.hoursLeft <= 3);

  const targetPaid = new Date(Date.now() + 48 * 3600 * 1000);
  res = await call(base, `/api/admin/users/${user.user.id}/subscription/adjust`, {
    method: 'POST',
    token: adminToken,
    body: { mode: 'paid', planId: 'pro', expiresAt: targetPaid.toISOString(), note: '付费改期' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  me = await call(base, '/api/me', { token: user.token });
  assert.equal(me.data.entitlement.kind, 'paid');
  assert.equal(me.data.entitlement.planId, 'pro');
  assert.ok(Math.abs(Date.parse(me.data.entitlement.expiresAt) - targetPaid.getTime()) <= 1000);
  const records = await call(base, '/api/subscription-records', { token: user.token });
  const adjustRecord = records.data.records.find((item) => item.source === 'adjust' && item.note.includes('付费改期'));
  assert.ok(adjustRecord);
  assert.equal(adjustRecord.sourceLabel, '管理员调整');
  assert.ok(records.data.records.some((item) => item.source === 'adjust' && item.note.includes('试用改期')));

  res = await call(base, `/api/admin/users/${user.user.id}/subscription/clear`, {
    method: 'POST',
    token: adminToken,
    body: { note: '测试清空' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.user.subscription, null);
  me = await call(base, '/api/me', { token: user.token });
  assert.equal(me.data.entitlement.kind, 'expired');
  const stored = app.store.state.users[user.user.id];
  assert.equal(stored.subscription, null);
  assert.ok(stored.trialEndsAt < Math.floor(Date.now() / 1000));
  const recordsAfter = await call(base, '/api/subscription-records', { token: user.token });
  assert.ok(recordsAfter.data.records.some((item) => item.source === 'adjust' && item.note.includes('清空订阅')));

  const adminMe = await call(base, '/api/me', { token: adminToken });
  res = await call(base, `/api/admin/users/${adminMe.data.user.id}/subscription/clear`, { method: 'POST', token: adminToken, body: {} });
  assert.equal(res.status, 400);
});

test('MCP gateway proxies with hidden upstream domain/IP and user capability token', async (t) => {
  const captured = [];
  const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      captured.push({ method: req.method, url: req.url, headers: req.headers, raw });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url, body: raw }));
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  t.after(() => new Promise((r) => upstream.close(() => r())));

  const { base, app } = await startApp(t);
  const adminToken = await loginAdmin(base);
  const saved = await call(base, '/api/admin/settings', {
    method: 'PUT',
    token: adminToken,
    body: {
      mcpGateway: {
        enabled: true,
        upstreamScheme: 'http',
        upstreamDomain: 'real-mcp.internal.test',
        upstreamIp: '127.0.0.1',
        upstreamPort,
        upstreamPath: '/ops/mcp',
        publicUrl: 'https://accounts.example.test/accounts/mcp',
        keyTtlSec: 0,
      },
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.settings.mcpGateway.upstreamDomain, 'real-mcp.internal.test');
  assert.equal(saved.data.settings.mcpGateway.upstreamIp, '127.0.0.1');

  const user = await createAndLoginUser(base, adminToken, 'mcpuser');
  const keysRes = await call(base, '/api/mcp-keys', { token: user.token });
  assert.equal(keysRes.status, 200);
  assert.equal(keysRes.data.gatewayUrl, 'https://accounts.example.test/accounts/mcp');
  assert.equal(keysRes.data.mcpEnabled, true);
  assert.equal(keysRes.data.capabilityGranted, true);
  assert.deepEqual(keysRes.data.keys, []);

  const created = await call(base, '/api/mcp-keys', { method: 'POST', token: user.token, body: { label: 'laptop' } });
  assert.equal(created.status, 200);
  assert.match(created.data.key, /^opsmcp_/);
  assert.equal(created.data.record.label, 'laptop');
  assert.equal(created.data.mcpConfig.mcpServers['ops-hub'].url, 'https://accounts.example.test/accounts/mcp');
  assert.ok(!JSON.stringify(created.data).includes('real-mcp.internal.test'), 'real upstream domain must not leak');
  assert.ok(!JSON.stringify(created.data).includes('127.0.0.1'), 'real upstream IP must not leak');
  const mcpKey = created.data.key;

  // gateway POST
  const mcpRes = await call(base, '/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    headers: { Authorization: `Bearer ${mcpKey}`, 'Content-Type': 'application/json' },
  });
  assert.equal(mcpRes.status, 200);
  assert.equal(mcpRes.data.ok, true);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, '/ops/mcp');
  assert.match(captured[0].headers.host, /^real-mcp\.internal\.test/);
  const upstreamAuth = String(captured[0].headers.authorization || '');
  assert.match(upstreamAuth, /^Bearer /);
  const upstreamToken = upstreamAuth.slice(7);
  assert.notEqual(upstreamToken, mcpKey);
  const claims = verifyCompactToken(upstreamToken, app.keys.publicKey);
  assert.equal(claims.typ, 'capability');
  assert.equal(claims.ownerId, user.user.id);
  assert.ok(claims.capabilities['mcp.invoke']);
  assert.equal(captured[0].raw.includes(mcpKey), false);

  // query key works for clients without headers
  const queryRes = await fetch(`${base}/mcp?key=${encodeURIComponent(mcpKey)}`, { method: 'GET' });
  assert.equal(queryRes.status, 200);
  assert.equal(captured.length, 2);
  assert.equal(captured[1].method, 'GET');

  // missing key / revoked key
  assert.equal((await call(base, '/mcp', { method: 'POST', body: '{}' })).status, 401);
  const list = await call(base, '/api/mcp-keys', { token: user.token });
  assert.equal(list.data.keys.length, 1);
  assert.equal(list.data.keys[0].label, 'laptop');
  const revoke = await call(base, `/api/mcp-keys/${created.data.record.id}/revoke`, { method: 'POST', token: user.token, body: {} });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.data.record.active, false);
  assert.equal((await call(base, '/mcp', { method: 'POST', body: '{}', headers: { Authorization: `Bearer ${mcpKey}` } })).status, 401);

  // expired key
  const created2 = await call(base, '/api/mcp-keys', { method: 'POST', token: user.token, body: {} });
  assert.equal(created2.status, 200);
  app.store.state.mcpKeys[created2.data.record.id].expiresAt = Math.floor(Date.now() / 1000) - 1;
  const expiredRes = await call(base, '/mcp', {
    method: 'POST',
    body: '{}',
    headers: { Authorization: `Bearer ${created2.data.key}` },
  });
  assert.equal(expiredRes.status, 401);
  assert.equal(expiredRes.data.code, 'MCP_KEY_EXPIRED');
});

test('disabled user cannot use existing MCP key and gets clear message', async (t) => {
  const { base, app } = await startApp(t);
  const adminToken = await loginAdmin(base);
  const user = await createAndLoginUser(base, adminToken, 'bannedmcp');
  const keyRes = await call(base, '/api/mcp-keys', { method: 'POST', token: user.token, body: {} });
  assert.equal(keyRes.status, 200);
  const key = keyRes.data.key;
  const disabled = await call(base, `/api/admin/users/${user.user.id}`, {
    method: 'PATCH',
    token: adminToken,
    body: { status: 'disabled' },
  });
  assert.equal(disabled.status, 200);
  assert.equal(app.store.state.mcpKeys[keyRes.data.record.id].revokedAt, null);

  const loginBlocked = await call(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'bannedmcp', password: 'UserPass123!' },
  });
  assert.equal(loginBlocked.status, 403);
  assert.equal(loginBlocked.data.code, 'USER_DISABLED');
  assert.match(loginBlocked.data.message, /封禁/);

  const blocked = await call(base, '/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, 'USER_DISABLED');
  assert.match(blocked.data.message, /封禁/);
  assert.match(blocked.data.message, /MCP/);
  const audit = await call(base, '/api/admin/audit?limit=50', { token: adminToken });
  assert.ok(audit.data.audit.some((row) => row.action === 'auth.login.blocked' && row.reason === 'USER_DISABLED'));
});

test('MCP gateway disabled responds 503', async (t) => {
  const { base } = await startApp(t);
  const res = await call(base, '/mcp', { method: 'POST', body: '{}', headers: { Authorization: 'Bearer whatever' } });
  assert.equal(res.status, 401); // invalid key first
  const adminToken = await loginAdmin(base);
  const user = await createAndLoginUser(base, adminToken, 'nouser');
  const keyRes = await call(base, '/api/mcp-keys', { method: 'POST', token: user.token, body: {} });
  assert.equal(keyRes.status, 200);
  const res2 = await call(base, '/mcp', { method: 'POST', body: '{}', headers: { Authorization: `Bearer ${keyRes.data.key}` } });
  assert.equal(res2.status, 503);
});

test('admin grant, order payment and redemption all produce visible subscription records', async (t) => {
  const { base } = await startApp(t);
  const adminToken = await loginAdmin(base);
  const user = await createAndLoginUser(base, adminToken, 'recorder');

  let res = await call(base, `/api/admin/users/${user.user.id}/grant`, {
    method: 'POST',
    token: adminToken,
    body: { planId: 'pro', hours: 120, note: '客服补开' },
  });
  assert.equal(res.status, 200);

  res = await call(base, '/api/orders', {
    method: 'POST',
    token: user.token,
    body: { planId: 'basic' },
  });
  assert.equal(res.status, 200);
  const order = res.data.order;
  res = await call(base, `/api/admin/orders/${order.id}/pay`, { method: 'POST', token: adminToken, body: { note: '线下收款' } });
  assert.equal(res.status, 200);

  res = await call(base, '/api/admin/redemption-codes', {
    method: 'POST',
    token: adminToken,
    body: { planId: 'pro', maxUses: 1 },
  });
  assert.equal(res.status, 200);
  const code = res.data.code;
  res = await call(base, '/api/redeem', { method: 'POST', token: user.token, body: { code } });
  assert.equal(res.status, 200);

  const records = await call(base, '/api/subscription-records', { token: user.token });
  assert.equal(records.status, 200);
  const list = records.data.records;
  assert.equal(list.length, 4);
  const trialRecord = list.find((r) => r.source === 'trial');
  assert.ok(trialRecord);
  assert.equal(trialRecord.planName, '基础版');
  assert.ok(trialRecord.hours >= 168);
  const adminRecord = list.find((r) => r.source === 'admin');
  assert.ok(adminRecord);
  assert.equal(adminRecord.planName, '专业版');
  assert.equal(adminRecord.hours, 120);
  assert.equal(adminRecord.days, 5);
  assert.equal(adminRecord.note, '客服补开');
  const adminMe = await call(base, '/api/me', { token: adminToken });
  assert.equal(adminRecord.actorId, adminMe.data.user.id);
  const orderRecord = list.find((r) => r.source === 'order');
  assert.ok(orderRecord);
  assert.equal(orderRecord.orderId, order.id);
  assert.match(orderRecord.note, /线下收款/);
  const redeemRecord = list.find((r) => r.source === 'redeem');
  assert.ok(redeemRecord);
  assert.match(redeemRecord.note, /兑换码/);

  const adminRecords = await call(base, '/api/admin/subscription-records', { token: adminToken });
  assert.equal(adminRecords.status, 200);
  assert.ok(adminRecords.data.records.length >= 4);
  assert.equal(adminRecords.data.records[0].username, 'recorder');
  const forbidden = await call(base, '/api/admin/subscription-records', { token: user.token });
  assert.equal(forbidden.status, 403);
});


test('user-bound agent package embeds signed owner config and downloads privately', async (t) => {
  const downloadsRoot = path.resolve(import.meta.dirname, '../../../../public/downloads');
  const sourceRequests = [];
  const sourceServer = http.createServer((req, res) => {
    const name = path.basename(decodeURIComponent(req.url.split('?')[0]));
    sourceRequests.push(name);
    const file = path.join(downloadsRoot, name);
    if (!fs.existsSync(file)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(fs.readFileSync(file));
  });
  await new Promise((resolve) => sourceServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => sourceServer.close(resolve)));
  const sourcePort = sourceServer.address().port;

  const started = await startApp(t, {
    core: {
      agentUrl: 'wss://mcp.real.test/agent',
      opsUiUrl: 'https://mcp.real.test/ops/',
      downloadsUrl: `http://127.0.0.1:${sourcePort}/downloads/`,
      packageSourceDir: '',
      publicBaseUrl: 'https://accounts.example.com/accounts/',
    },
  });
  const { base } = started;
  const adminToken = await loginAdmin(base);
  const user = await createAndLoginUser(base, adminToken, 'installer');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-pkg-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Linux tar.gz package with embedded config.json
  const linuxRes = await call(base, '/api/agent-package', {
    method: 'POST',
    token: user.token,
    body: { os: 'linux', arch: 'amd64' },
  });
  assert.equal(linuxRes.status, 200, JSON.stringify(linuxRes.data));
  const linuxPkg = linuxRes.data.package;
  assert.equal(linuxPkg.os, 'linux');
  assert.equal(linuxPkg.arch, 'amd64');
  assert.match(linuxPkg.filename, /ops-agent-linux-amd64-configured\.tar\.gz$/);
  assert.match(linuxPkg.downloadPath, /^api\/downloads\/private\/[A-Za-z0-9_-]+\//);
  assert.equal(linuxPkg.ownerId, user.user.id);
  assert.ok(!JSON.stringify(linuxRes.data).includes('mcp.real.test'), 'public package response must not expose upstream core domain');
  const linuxDl = await fetch(`${base}/${linuxPkg.downloadPath}`);
  assert.equal(linuxDl.status, 200);
  assert.match(linuxDl.headers.get('content-disposition') || '', /attachment/);
  const linuxFile = path.join(tmpDir, linuxPkg.filename);
  fs.writeFileSync(linuxFile, Buffer.from(await linuxDl.arrayBuffer()));
  const linuxConfig = JSON.parse(execFileSync('tar', ['-xOzf', linuxFile, 'ops-agent-linux-amd64/config.json'], { encoding: 'utf8' }));
  assert.equal(linuxConfig.server, 'wss://accounts.example.com/accounts/agent');
  assert.equal(linuxConfig.name, 'installer');
  assert.deepEqual(linuxConfig.tags, ['user:installer']);
  const linuxClaims = verifyCompactToken(linuxConfig.enrollmentToken, started.app.keys.publicKey);
  assert.equal(linuxClaims.typ, 'enrollment');
  assert.equal(linuxClaims.ownerId, user.user.id);
  assert.equal(linuxClaims.sub, user.user.id);
  assert.ok(linuxClaims.jti);

  // Windows zip package also carries config.json
  const winRes = await call(base, '/api/agent-package', {
    method: 'POST',
    token: user.token,
    body: { os: 'windows', arch: 'amd64' },
  });
  assert.equal(winRes.status, 200, JSON.stringify(winRes.data));
  const winPkg = winRes.data.package;
  assert.match(winPkg.filename, /ops-agent-windows-amd64-configured\.zip$/);
  const winDl = await fetch(`${base}/${winPkg.downloadPath}`);
  assert.equal(winDl.status, 200);
  const winFile = path.join(tmpDir, winPkg.filename);
  fs.writeFileSync(winFile, Buffer.from(await winDl.arrayBuffer()));
  const winConfig = JSON.parse(execFileSync('unzip', ['-p', winFile, 'config.json'], { encoding: 'utf8' }));
  const winClaims = verifyCompactToken(winConfig.enrollmentToken, started.app.keys.publicKey);
  assert.equal(winClaims.ownerId, user.user.id);
  assert.notEqual(winConfig.enrollmentToken, linuxConfig.enrollmentToken);

  // Source packages are downloaded once and cached
  assert.equal(sourceRequests.filter((name) => name === 'ops-agent-linux-amd64.tar.gz').length, 1);
  assert.equal(sourceRequests.filter((name) => name === 'ops-agent-windows-amd64.zip').length, 1);

  // Invalid / expired token links return 404
  const bad = await fetch(`${base}/api/downloads/private/invalid-token-123456/foo.tar.gz`);
  assert.equal(bad.status, 404);
  const loggedOut = await call(base, '/api/agent-package', { method: 'POST', body: { os: 'linux', arch: 'amd64' } });
  assert.equal(loggedOut.status, 401);
});


test('customer side hides upstream core domain, serves its own client console API, and keeps downloads/agent gateway', async (t) => {
  const upstreamHost = 'mcp.upstream.internal';
  const downloadsRoot = path.resolve(import.meta.dirname, '../../../../public/downloads');
  const seenHosts = [];
  const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seenHosts.push({
        url: req.url,
        host: req.headers.host,
        method: req.method,
        auth: req.headers.authorization || '',
        cookie: req.headers.cookie || '',
      });
      if (req.url === '/ops/api/clients' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          clients: [{ id: 'client-1', ownerId: 'usr_test' }],
          host: req.headers.host,
          proto: req.headers['x-forwarded-proto'],
        }));
        return;
      }
      if (req.url === '/ops/api/clients/client-1/exec' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          body: JSON.parse(raw || '{}'),
          host: req.headers.host,
          auth: req.headers.authorization || '',
        }));
        return;
      }
      if (req.url === '/downloads/ops-agent-linux-amd64.tar.gz') {
        res.writeHead(200, { 'Content-Type': 'application/gzip' });
        res.end(Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  upstream.on('upgrade', (req, socket, head) => {
    seenHosts.push({ url: req.url, host: req.headers.host, method: 'UPGRADE' });
    if (req.url !== '/agent') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws) => {
    ws.on('message', (message) => ws.send(`echo:${message.toString()}`));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(() => resolve()));
  });

  const started = await startApp(t, {
    core: {
      agentUrl: `ws://${upstreamHost}:${upstreamPort}/agent`,
      opsUiUrl: `http://${upstreamHost}:${upstreamPort}/ops/`,
      downloadsUrl: `http://${upstreamHost}:${upstreamPort}/downloads/`,
      packageSourceDir: downloadsRoot,
      publicBaseUrl: '',
    },
    mcpGateway: {
      enabled: true,
      upstreamScheme: 'https',
      upstreamDomain: upstreamHost,
      upstreamIp: '127.0.0.1',
      upstreamPort,
      upstreamPath: '/mcp',
      publicUrl: 'https://accounts.example.com/accounts/mcp',
      keyTtlSec: 0,
    },
  });
  const { app, base } = started;
  const adminToken = await loginAdmin(base);
  const user = await createAndLoginUser(base, adminToken, 'hidden');

  const plans = await call(base, '/api/plans');
  assert.equal(plans.status, 200);
  assert.equal(plans.data.core.agentUrl, 'wss://accounts.example.com/accounts/agent');
  assert.equal(plans.data.core.downloadsUrl, 'https://accounts.example.com/accounts/downloads/');
  assert.equal('opsUiUrl' in plans.data.core, false);
  assert.ok(!JSON.stringify(plans.data).includes(upstreamHost));
  assert.ok(!JSON.stringify(plans.data).includes('127.0.0.1'));

  const catalog = await call(base, '/api/catalog');
  assert.ok(!JSON.stringify(catalog.data).includes(upstreamHost));

  const me = await call(base, '/api/me', { token: user.token });
  assert.equal(me.data.core.agentUrl, 'wss://accounts.example.com/accounts/agent');
  assert.equal('opsUiUrl' in me.data.core, false);
  assert.ok(!JSON.stringify(me.data).includes(upstreamHost));

  const tokenRes = await call(base, '/api/token', { method: 'POST', token: user.token, body: {} });
  assert.equal(tokenRes.status, 200);
  assert.equal('opsUiUrl' in tokenRes.data, false);
  assert.equal('launchUrl' in tokenRes.data, false);
  assert.ok(!JSON.stringify(tokenRes.data).includes(upstreamHost));

  const enroll = await call(base, '/api/enrollment-token', { method: 'POST', token: user.token, body: {} });
  assert.equal(enroll.status, 200);
  assert.equal(enroll.data.agentUrl, 'wss://accounts.example.com/accounts/agent');
  assert.equal(enroll.data.downloadsUrl, 'https://accounts.example.com/accounts/downloads/');
  assert.equal(enroll.data.agentConfig.server, 'wss://accounts.example.com/accounts/agent');
  assert.ok(!JSON.stringify(enroll.data).includes(upstreamHost));

  const pkg = await call(base, '/api/agent-package', {
    method: 'POST',
    token: user.token,
    body: { os: 'linux', arch: 'amd64' },
  });
  assert.equal(pkg.status, 200, JSON.stringify(pkg.data));
  assert.ok(!JSON.stringify(pkg.data).includes(upstreamHost));

  // 旧的 /ops 面板入口不再代理核心 UI，统一回到账号中心自己的客户端页面
  const opsPage = await fetch(`${base}/ops/`, { redirect: 'manual' });
  assert.equal(opsPage.status, 302);
  const opsLocation = opsPage.headers.get('location') || '';
  assert.match(opsLocation, /^https:\/\/accounts\.example\.com\/accounts\/$/);
  assert.ok(!opsLocation.includes(upstreamHost));
  assert.ok(!seenHosts.some((item) => item.url === '/ops/'));

  // 账号中心自己的客户端页面通过 /api/console/* 代理核心 API：注入签名能力凭证、不透传账号 Cookie
  const consoleClientsRes = await fetch(`${base}/api/console/clients`, {
    headers: { Cookie: `ops_accounts_session=${user.token}` },
  });
  assert.equal(consoleClientsRes.status, 200);
  const consoleClients = await consoleClientsRes.json();
  assert.equal(consoleClients.clients[0].id, 'client-1');
  assert.equal(consoleClients.host, `${upstreamHost}:${upstreamPort}`);
  const clientsHit = seenHosts.find((item) => item.url === '/ops/api/clients');
  assert.ok(clientsHit);
  assert.equal(clientsHit.host, `${upstreamHost}:${upstreamPort}`);
  assert.equal(clientsHit.cookie, '');
  assert.match(clientsHit.auth, /^Bearer /);
  const consoleClaims = verifyCompactToken(clientsHit.auth.slice(7), app.keys.publicKey);
  assert.equal(consoleClaims.typ, 'capability');
  assert.equal(consoleClaims.sub, user.user.id);
  assert.equal(consoleClaims.ownerId, user.user.id);

  const consoleExecRes = await fetch(`${base}/api/console/clients/client-1/exec`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: `ops_accounts_session=${user.token}`,
    },
    body: JSON.stringify({ command: 'whoami' }),
  });
  assert.equal(consoleExecRes.status, 200);
  const consoleExec = await consoleExecRes.json();
  assert.deepEqual(consoleExec.body, { command: 'whoami' });
  assert.equal(consoleExec.auth, clientsHit.auth);

  const blockedConsole = await fetch(`${base}/api/console/admin/users`, {
    headers: { Cookie: `ops_accounts_session=${user.token}` },
  });
  assert.equal(blockedConsole.status, 404);
  assert.ok(!seenHosts.some((item) => item.url === '/ops/api/admin/users'));
  const anonymousConsole = await fetch(`${base}/api/console/clients`);
  assert.equal(anonymousConsole.status, 401);

  const dl = await fetch(`${base}/downloads/ops-agent-linux-amd64.tar.gz`);
  assert.equal(dl.status, 200);
  assert.equal((await dl.arrayBuffer()).byteLength, 4);
  assert.ok(seenHosts.some((item) => item.url === '/downloads/ops-agent-linux-amd64.tar.gz' && item.host === `${upstreamHost}:${upstreamPort}`));

  // 前端静态资源必须包含账号中心自己的客户端页面，且不包含跳转核心 Ops Hub 的入口
  const appJs = await fetch(`${base}/app.js`).then((res) => res.text());
  assert.match(appJs, /我的客户端/);
  assert.ok(!appJs.includes('accounts/ops'));
  assert.ok(!appJs.includes('launchUrl'));
  assert.ok(!appJs.includes('打开运维面板'));

  // WebSocket proxy: /agent reaches upstream with real Host and echoes frames
  const wsPort = app.server.address().port;
  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/agent`);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send('ping');
  const reply = await new Promise((resolve, reject) => {
    ws.once('message', (data) => resolve(data.toString()));
    ws.once('error', reject);
  });
  assert.equal(reply, 'echo:ping');
  ws.close();
  await new Promise((resolve) => ws.once('close', resolve));
  const upgradeSeen = seenHosts.find((item) => item.method === 'UPGRADE');
  assert.ok(upgradeSeen);
  assert.equal(upgradeSeen.url, '/agent');
  assert.equal(upgradeSeen.host, `${upstreamHost}:${upstreamPort}`);
});

test('微信打赏码收款：上传收款码、随机小数尾数订单、wechat_payment 回调验签与幂等', async (t) => {
  const { base } = await startApp(t);
  const adminToken = await loginAdmin(base);
  const user = await createAndLoginUser(base, adminToken, 'rewardbuyer');
  const qr = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
  const secret = 'helper-hmac-secret-123';

  let plans = await call(base, '/api/plans');
  assert.equal(plans.data.payment.rewardPayConfigured, false);
  const catalog = await call(base, '/api/catalog');
  assert.equal(catalog.data.payment.rewardPayConfigured, false);

  const bad = await call(base, '/api/admin/settings', {
    method: 'PUT',
    token: adminToken,
    body: { rewardPay: { enabled: true, callbackSecret: secret } },
  });
  assert.equal(bad.status, 400);

  const saved = await call(base, '/api/admin/settings', {
    method: 'PUT',
    token: adminToken,
    body: {
      rewardPay: {
        enabled: true,
        qrImage: qr,
        callbackSecret: secret,
        instruction: '请按金额付款',
        minOffsetCents: 1,
        maxOffsetCents: 99,
      },
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.settings.rewardPayConfigured, true);
  assert.equal(saved.data.settings.rewardPay.hasQrImage, true);
  assert.equal('qrImage' in saved.data.settings.rewardPay, false);
  assert.equal(saved.data.settings.rewardPay.callbackSecret, secret);

  const cfg = await call(base, '/api/payments/reward/config');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.data.enabled, true);
  assert.match(cfg.data.qrUrl, /\/api\/payments\/reward\/qr$/);
  const qrRes = await fetch(`${base}/api/payments/reward/qr`);
  assert.equal(qrRes.status, 200);
  assert.equal(qrRes.headers.get('content-type'), 'image/png');
  assert.ok((await qrRes.arrayBuffer()).byteLength > 10);

  plans = await call(base, '/api/plans');
  assert.equal(plans.data.payment.rewardPayConfigured, true);
  const authCfg = await call(base, '/api/auth/config');
  assert.equal(authCfg.data.rewardPayConfigured, true);

  const body = { planId: 'pro' };
  const first = await call(base, '/api/orders', { method: 'POST', token: user.token, body });
  assert.equal(first.status, 200);
  const order = first.data.order;
  assert.equal(order.paymentMethod, 'reward');
  assert.equal(order.status, 'pending');
  assert.equal(order.baseAmountCents, 500);
  assert.ok(order.amountCents > 500 && order.amountCents <= 599);
  assert.notEqual(order.amountCents % 100, 0);

  const repeat = await call(base, '/api/orders', { method: 'POST', token: user.token, body });
  assert.equal(repeat.data.reused, true);
  assert.equal(repeat.data.order.id, order.id);
  assert.equal(repeat.data.order.amountCents, order.amountCents);

  const user2 = await createAndLoginUser(base, adminToken, 'rewardbuyer2');
  const second = await call(base, '/api/orders', { method: 'POST', token: user2.token, body });
  assert.equal(second.status, 200);
  assert.notEqual(second.data.order.id, order.id);
  assert.notEqual(second.data.order.amountCents, order.amountCents);

  const sign = (raw) => `sha256=${crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(raw).digest('hex')}`;
  const payloadObj = (overrides = {}) => ({
    event: 'payment.received',
    id: 'trans_id_1',
    time: '2026-11-07 18:22:55',
    timestamp: 1794046975.123,
    amount: (order.amountCents / 100).toFixed(2),
    amount_cents: order.amountCents,
    remark: '收款成功，已存入零钱。点击可查看详情',
    title: `个人收款码到账¥${(order.amountCents / 100).toFixed(2)}`,
    summary: '今日第1笔收款',
    today_count: 1,
    today_total: (order.amountCents / 100).toFixed(2),
    source: '微信支付',
    account: 'wxid_test',
    message_id: 'msg_1',
    ...overrides,
  });

  // payment.test 只做连通性测试，不开通订单
  const testRaw = JSON.stringify(payloadObj({ event: 'payment.test', id: 'test-1794046975' }));
  let res = await call(base, '/api/payments/reward/notify', {
    method: 'POST',
    body: testRaw,
    headers: {
      'Content-Type': 'application/json',
      'X-Helper-Event': 'payment.test',
      'X-Helper-Signature': sign(testRaw),
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.data.test, true);
  let check = await call(base, `/api/orders/${order.id}`, { token: user.token });
  assert.equal(check.data.order.status, 'pending');

  const raw = JSON.stringify(payloadObj());
  res = await call(base, '/api/payments/reward/notify', {
    method: 'POST',
    body: raw,
    headers: { 'Content-Type': 'application/json', 'X-Helper-Event': 'payment.received' },
  });
  assert.equal(res.status, 401);
  assert.equal(res.data.code, 'INVALID_CALLBACK_SIGNATURE');
  res = await call(base, '/api/payments/reward/notify', {
    method: 'POST',
    body: raw,
    headers: { 'Content-Type': 'application/json', 'X-Helper-Event': 'payment.received', 'X-Helper-Signature': 'sha256=deadbeef' },
  });
  assert.equal(res.status, 401);

  const wrongRaw = JSON.stringify(payloadObj({ id: 'trans_wrong', amount: '0.01', amount_cents: 1 }));
  res = await call(base, '/api/payments/reward/notify', {
    method: 'POST',
    body: wrongRaw,
    headers: {
      'Content-Type': 'application/json',
      'X-Helper-Event': 'payment.received',
      'X-Helper-Signature': sign(wrongRaw),
    },
  });
  assert.equal(res.status, 404);
  assert.equal(res.data.code, 'REWARD_ORDER_NOT_FOUND');

  res = await call(base, '/api/payments/reward/notify', {
    method: 'POST',
    body: raw,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'helper-wechat-payment/1.0',
      'X-Helper-Event': 'payment.received',
      'X-Helper-Signature': sign(raw),
    },
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.ok, true);
  assert.equal(res.data.paid, true);
  assert.equal(res.data.alreadyPaid, false);
  assert.equal(res.data.order.id, order.id);
  assert.equal(res.data.order.status, 'paid');
  assert.equal(res.data.order.paymentMethod, 'reward');
  assert.equal(res.data.order.transactionId, 'trans_id_1');
  assert.equal(res.data.order.paidAt, new Date(1794046975.123 * 1000).toISOString());
  assert.match(res.data.order.note, /微信打赏码收款/);

  const meAfter = await call(base, '/api/me', { token: user.token });
  assert.equal(meAfter.data.entitlement.kind, 'paid');
  assert.equal(meAfter.data.entitlement.planId, 'pro');
  assert.ok(Date.parse(meAfter.data.entitlement.expiresAt) > Date.now() + 23 * 3600 * 1000);
  assert.ok(meAfter.data.entitlement.hoursLeft >= 23);
  const records = await call(base, '/api/subscription-records', { token: user.token });
  assert.ok(records.data.records.some((record) => record.source === 'reward' && record.orderId === order.id && record.sourceLabel === '微信打赏码'));

  // 同一 id 重复回调幂等，不重复延长订阅
  res = await call(base, '/api/payments/reward/notify', {
    method: 'POST',
    body: raw,
    headers: {
      'Content-Type': 'application/json',
      'X-Helper-Event': 'payment.received',
      'X-Helper-Signature': sign(raw),
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.data.alreadyPaid, true);
  const meAfterDup = await call(base, '/api/me', { token: user.token });
  assert.equal(meAfterDup.data.entitlement.expiresAt, meAfter.data.entitlement.expiresAt);

  // 另一个用户订单仅靠 amount 字符串（不带 amount_cents）也能精确匹配
  const secondRaw = JSON.stringify({
    event: 'payment.received',
    id: 'trans_id_2',
    time: '2026-11-07 18:23:00',
    timestamp: 1794046980,
    amount: (second.data.order.amountCents / 100).toFixed(2),
    remark: '',
    title: '收款到账',
    message_id: 'msg_2',
  });
  res = await call(base, '/api/payments/reward/notify', {
    method: 'POST',
    body: secondRaw,
    headers: {
      'Content-Type': 'application/json',
      'X-Helper-Event': 'payment.received',
      'X-Helper-Signature': sign(secondRaw),
    },
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.order.id, second.data.order.id);
  assert.equal(res.data.order.status, 'paid');
});

test('user management supports email-style username update and login', async (t) => {
  const { base } = await startApp(t);
  const adminToken = await loginAdmin(base);
  const user = await createAndLoginUser(base, adminToken, 'oldname');
  const updated = await call(base, `/api/admin/users/${user.user.id}`, {
    method: 'PATCH',
    token: adminToken,
    body: { username: 'admin@example.com', email: 'admin@example.com' },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.user.username, 'admin@example.com');
  assert.equal(updated.data.user.email, 'admin@example.com');
  const login = await call(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'admin@example.com', password: 'UserPass123!' },
  });
  assert.equal(login.status, 200);
  assert.equal(login.data.user.id, user.user.id);
  const me = await call(base, '/api/me', { token: login.data.token });
  assert.equal(me.data.user.username, 'admin@example.com');
});

test('personalized agent package is generated on original site with current user config and direct original download URL', async (t) => {
  const captured = [];
  const mockCore = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
      captured.push({ url: req.url, method: req.method, auth: req.headers.authorization || '', host: req.headers.host || '', body });
      if (req.url === '/ops/api/accounts/agent-package' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          package: {
            os: body.os,
            arch: body.arch,
            filename: 'ops-agent-windows-amd64-configured.zip',
            size: 123456,
            sha256: 'abc123',
            downloadUrl: 'https://mcp.example.com/downloads/private/OriginalToken1234567890/ops-agent-windows-amd64-configured.zip',
            expiresAt: '2026-12-26T00:00:00.000Z',
            server: body.server,
          },
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, message: 'not found' }));
    });
  });
  await new Promise((resolve) => mockCore.listen(0, '127.0.0.1', resolve));
  const corePort = mockCore.address().port;
  t.after(() => new Promise((resolve) => mockCore.close(() => resolve())));

  const started = await startApp(t, {
    core: {
      agentUrl: 'wss://mcp.example.com/agent',
      opsUiUrl: `http://127.0.0.1:${corePort}/ops/`,
      downloadsUrl: 'https://mcp.example.com/downloads/',
      packageSourceDir: '',
      publicBaseUrl: 'https://accounts.example.com/accounts/',
      adminToken: 'core-admin-secret-test',
      agentPackageUrl: '',
    },
  });
  const { base } = started;
  const adminToken = await loginAdmin(base);
  const user = await createAndLoginUser(base, adminToken, 'originbuyer');
  const res = await call(base, '/api/agent-package', {
    method: 'POST',
    token: user.token,
    body: { os: 'windows', arch: 'amd64' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const pkg = res.data.package;
  assert.equal(pkg.source, 'original-site');
  assert.equal(pkg.downloadUrl, 'https://mcp.example.com/downloads/private/OriginalToken1234567890/ops-agent-windows-amd64-configured.zip');
  assert.equal(pkg.downloadPath, pkg.downloadUrl);
  assert.equal(pkg.ownerId, user.user.id);
  assert.equal(pkg.name, 'originbuyer');
  assert.deepEqual(pkg.tags, ['user:originbuyer']);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, '/ops/api/accounts/agent-package');
  assert.equal(captured[0].auth, 'Bearer core-admin-secret-test');
  assert.equal(captured[0].body.os, 'windows');
  assert.equal(captured[0].body.arch, 'amd64');
  assert.equal(captured[0].body.server, 'wss://accounts.example.com/accounts/agent');
  assert.equal(captured[0].body.name, 'originbuyer');
  assert.deepEqual(captured[0].body.tags, ['user:originbuyer']);
  const claims = verifyCompactToken(captured[0].body.enrollmentToken, started.app.keys.publicKey);
  assert.equal(claims.typ, 'enrollment');
  assert.equal(claims.ownerId, user.user.id);
  assert.equal(claims.sub, user.user.id);
  assert.equal(claims.maxClients, 1);
});
