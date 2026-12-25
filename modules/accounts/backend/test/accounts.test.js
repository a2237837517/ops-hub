import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAccountsServer } from '../server.js';
import { verifyCompactToken } from '../security.js';

async function startApp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-accounts-test-'));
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
  };
  const app = createAccountsServer({ config, logger: { info() {}, warn() {}, error() {} } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { app, base: `http://127.0.0.1:${port}` };
}

async function call(base, pathname, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // ignore
  }
  return { status: res.status, data, headers: res.headers };
}

test('accounts module: admin bootstrap, login and static frontend', async (t) => {
  const { base, app } = await startApp(t);
  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  const indexHtml = await index.text();
  assert.match(indexHtml, /账号中心/);
  assert.ok(!indexHtml.includes('Ops Hub'));

  const bad = await call(base, '/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'wrong' } });
  assert.equal(bad.status, 401);

  const login = await call(base, '/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'AdminPass123!' } });
  assert.equal(login.status, 200);
  assert.ok(login.data.token);
  assert.equal(login.data.user.role, 'admin');
  assert.match(login.headers.get('set-cookie') || '', /HttpOnly/);

  const me = await call(base, '/api/me', { token: login.data.token });
  assert.equal(me.status, 200);
  assert.equal(me.data.entitlement.kind, 'admin');
  assert.ok(me.data.entitlement.capabilities.includes('terminal.exec'));

  const keyRes = await call(base, '/api/public-key');
  assert.equal(keyRes.status, 200);
  assert.match(keyRes.data.publicKey, /BEGIN PUBLIC KEY/);
  assert.equal(keyRes.data.issuer, 'ops-accounts');
  assert.ok(app.keys.privatePath);
});

test('accounts module: user trial, token contract, order payment and redemption', async (t) => {
  const { base, app } = await startApp(t);
  const adminLogin = await call(base, '/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'AdminPass123!' } });
  const adminToken = adminLogin.data.token;

  const created = await call(base, '/api/admin/users', {
    method: 'POST',
    token: adminToken,
    body: { username: 'alice', displayName: 'Alice' },
  });
  assert.equal(created.status, 200);
  assert.ok(created.data.initialPassword);
  assert.equal(created.data.user.role, 'user');

  const aliceLogin = await call(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'alice', password: created.data.initialPassword },
  });
  assert.equal(aliceLogin.status, 200);
  const aliceToken = aliceLogin.data.token;
  const userId = aliceLogin.data.user.id;
  assert.equal(aliceLogin.data.entitlement.kind, 'trial');

  // trial capability token
  const tokenRes = await call(base, '/api/token', { method: 'POST', token: aliceToken });
  assert.equal(tokenRes.status, 200);
  const claims = verifyCompactToken(tokenRes.data.token, app.keys.publicKey);
  assert.equal(claims.typ, 'capability');
  assert.equal(claims.sub, userId);
  assert.equal(claims.ownerId, userId);
  assert.ok(claims.capabilities['client.list']);
  assert.ok(claims.capabilities['terminal.exec']);
  assert.equal(claims.capabilities['file.transfer'], undefined);
  assert.ok(claims.exp <= Math.ceil(new Date(aliceLogin.data.entitlement.expiresAt).getTime() / 1000));

  // enrollment token
  const enroll = await call(base, '/api/enrollment-token', { method: 'POST', token: aliceToken });
  assert.equal(enroll.status, 200);
  const enrollClaims = verifyCompactToken(enroll.data.token, app.keys.publicKey);
  assert.equal(enrollClaims.typ, 'enrollment');
  assert.equal(enrollClaims.ownerId, userId);
  assert.equal(enrollClaims.maxClients, 1);
  assert.equal(enroll.data.agentConfig.enrollmentToken, enroll.data.token);

  // non-admin cannot access admin API
  const forbidden = await call(base, '/api/admin/users', { token: aliceToken });
  assert.equal(forbidden.status, 403);

  // create order and pay as admin
  const orderRes = await call(base, '/api/orders', {
    method: 'POST',
    token: aliceToken,
    body: { planId: 'pro' },
  });
  assert.equal(orderRes.status, 200);
  const order = orderRes.data.order;
  assert.equal(order.status, 'pending');
  assert.equal(order.amountCents, 500);
  assert.equal(order.durationHours, 24);
  assert.equal(order.durationLabel, '24 小时（1 天）');

  const pay = await call(base, `/api/admin/orders/${order.id}/pay`, {
    method: 'POST',
    token: adminToken,
    body: { note: 'cash' },
  });
  assert.equal(pay.status, 200);
  assert.equal(pay.data.order.status, 'paid');
  // idempotent pay
  const payAgain = await call(base, `/api/admin/orders/${order.id}/pay`, {
    method: 'POST',
    token: adminToken,
    body: {},
  });
  assert.equal(payAgain.status, 200);
  assert.equal(payAgain.data.alreadyPaid, true);

  const mePaid = await call(base, '/api/me', { token: aliceToken });
  assert.equal(mePaid.data.entitlement.kind, 'paid');
  assert.equal(mePaid.data.entitlement.planId, 'pro');
  assert.ok(mePaid.data.entitlement.capabilities.includes('file.transfer'));
  assert.ok(mePaid.data.entitlement.hoursLeft >= 23);
  const paidUntil = mePaid.data.entitlement.expiresAtSec;

  const tokenPaid = await call(base, '/api/token', { method: 'POST', token: aliceToken });
  const paidClaims = verifyCompactToken(tokenPaid.data.token, app.keys.publicKey);
  assert.ok(paidClaims.capabilities['file.transfer']);
  assert.equal(paidClaims.limits.maxClients, 5);

  // redemption code extends same plan
  const codeRes = await call(base, '/api/admin/redemption-codes', {
    method: 'POST',
    token: adminToken,
    body: { planId: 'pro', maxUses: 1, expiresInDays: 30 },
  });
  assert.equal(codeRes.status, 200);
  assert.match(codeRes.data.code, /^OPS-/);
  const redeem = await call(base, '/api/redeem', {
    method: 'POST',
    token: aliceToken,
    body: { code: codeRes.data.code },
  });
  assert.equal(redeem.status, 200);
  const meAfter = await call(base, '/api/me', { token: aliceToken });
  assert.ok(meAfter.data.entitlement.expiresAtSec >= paidUntil + 24 * 3600 - 5);
  const reuse = await call(base, '/api/redeem', {
    method: 'POST',
    token: aliceToken,
    body: { code: codeRes.data.code },
  });
  assert.equal(reuse.status, 400);
});

test('accounts module: disabled user, password reset and plan editing', async (t) => {
  const { base } = await startApp(t);
  const admin = await call(base, '/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'AdminPass123!' } });
  const adminToken = admin.data.token;
  const created = await call(base, '/api/admin/users', {
    method: 'POST',
    token: adminToken,
    body: { username: 'bob', password: 'BobPass123!' },
  });
  const bobId = created.data.user.id;

  const patch = await call(base, `/api/admin/users/${bobId}`, {
    method: 'PATCH',
    token: adminToken,
    body: { status: 'disabled' },
  });
  assert.equal(patch.status, 200);
  const blocked = await call(base, '/api/auth/login', { method: 'POST', body: { username: 'bob', password: 'BobPass123!' } });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, 'USER_DISABLED');
  assert.match(blocked.data.message, /封禁/);
  const blockedWrongPassword = await call(base, '/api/auth/login', { method: 'POST', body: { username: 'bob', password: 'WrongPass123!' } });
  assert.equal(blockedWrongPassword.status, 401);
  assert.equal(blockedWrongPassword.data.code, 'INVALID_CREDENTIALS');

  await call(base, `/api/admin/users/${bobId}`, { method: 'PATCH', token: adminToken, body: { status: 'active' } });
  const reset = await call(base, `/api/admin/users/${bobId}/reset-password`, {
    method: 'POST',
    token: adminToken,
    body: {},
  });
  assert.ok(reset.data.initialPassword);
  const login = await call(base, '/api/auth/login', { method: 'POST', body: { username: 'bob', password: reset.data.initialPassword } });
  assert.equal(login.status, 200);

  const planUpdate = await call(base, '/api/admin/plans/basic', {
    method: 'PUT',
    token: adminToken,
    body: {
      name: '基础版+',
      capabilities: ['client.list', 'terminal.exec'],
      limits: { maxClients: 2, maxConcurrentJobs: 2 },
      durationHours: 48,
      priceCents: 123,
    },
  });
  assert.equal(planUpdate.status, 200);
  assert.equal(planUpdate.data.plan.name, '基础版+');
  assert.equal(planUpdate.data.plan.durationHours, 48);
  assert.equal(planUpdate.data.plan.durationLabel, '48 小时（2 天）');
  assert.equal(planUpdate.data.plan.priceCents, 123);
  const plans = await call(base, '/api/plans');
  assert.equal(plans.data.plans.find((p) => p.id === 'basic').name, '基础版+');

  const settings = await call(base, '/api/admin/settings', {
    method: 'PUT',
    token: adminToken,
    body: { trialDays: 3, tokenTtlSec: 120 },
  });
  assert.equal(settings.status, 200);
  assert.equal(settings.data.settings.trialDays, 3);
  assert.equal(settings.data.settings.tokenTtlSec, 120);
});

test('accounts module: public marketing page is served without login and linked from login page', async (t) => {
  const { base } = await startApp(t);
  const res = await fetch(`${base}/marketing`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  const html = await res.text();
  assert.match(html, /账号中心/);
  assert.match(html, /套餐价格/);
  assert.match(html, /api\/plans/);
  assert.match(html, /Windows/);
  assert.ok(!html.includes('Ops Hub'));
  const direct = await fetch(`${base}/marketing.html`);
  assert.equal(direct.status, 200);
  const appJs = await (await fetch(`${base}/app.js`)).text();
  assert.match(appJs, /href="\.\/marketing"/);
});
