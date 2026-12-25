import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { loadConfig } from '../src/config/index.js';
import { startHub } from '../src/hub/server.js';
import { loadOrCreateKeys, signCompactToken } from '../modules/accounts/backend/security.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function waitForMessage(ws, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('timeout waiting for ws message'));
    }, timeoutMs);
    function onMessage(raw, isBinary) {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!predicate(msg)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(msg);
    }
    ws.on('message', onMessage);
  });
}

async function startContractHub(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-hub-accounts-'));
  const keys = loadOrCreateKeys(path.join(dir, 'keys'));
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      hub: { host: '127.0.0.1', port: 0, dataDir: path.join(dir, 'data') },
      auth: { enrollmentToken: 'legacy-enroll', mcpToken: 'mcp', adminToken: 'admin' },
      accounts: {
        enabled: true,
        publicKey: keys.publicKeyPem,
        issuer: 'ops-accounts',
        audience: 'ops-hub',
      },
    }),
  );
  const hub = await startHub(loadConfig(configFile));
  t.after(async () => {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { hub, keys, base: `http://127.0.0.1:${hub.address.port}` };
}

function makeEnrollmentToken(keys, { ownerId, maxClients, jti, exp = Math.floor(Date.now() / 1000) + 3600 }) {
  return signCompactToken(
    {
      typ: 'enrollment',
      iss: 'ops-accounts',
      aud: 'ops-hub',
      sub: ownerId,
      ownerId,
      ...(maxClients !== undefined ? { maxClients } : {}),
      iat: Math.floor(Date.now() / 1000),
      exp,
      jti,
    },
    keys.privateKey,
  );
}

function makeCapabilityToken(keys, { userId, capabilities, limits = {}, exp = Math.floor(Date.now() / 1000) + 3600 }) {
  return signCompactToken(
    {
      typ: 'capability',
      iss: 'ops-accounts',
      aud: 'ops-hub',
      sub: userId,
      ownerId: userId,
      plan: 'test',
      capabilities,
      limits,
      iat: Math.floor(Date.now() / 1000),
      exp,
      jti: `cap-${userId}-${Date.now()}`,
    },
    keys.privateKey,
  );
}

async function connectAgent(port, hello) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/agent`);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(
    JSON.stringify({
      type: 'hello',
      protocolVersion: 1,
      hostname: 'test-host',
      os: 'linux test',
      arch: 'amd64',
      version: '0.1.32',
      tags: [],
      jobs: [],
      ...hello,
    }),
  );
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timeout: true }), 3000);
    function onMessage(raw, isBinary) {
      if (isBinary) return;
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'hello_ack' || msg.type === 'hello_error') {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(msg);
      }
    }
    ws.on('message', onMessage);
  });
  return { ws, result };
}

test('accounts contract: signed enrollment binds ownerId, legacy install stays system-owned', async (t) => {
  const { hub, keys, base } = await startContractHub(t);
  const port = hub.address.port;

  const enrollA = makeEnrollmentToken(keys, { ownerId: 'user-a', maxClients: 1, jti: 'enr-a-1' });
  const a = await connectAgent(port, { clientId: 'client-a', enrollmentToken: enrollA });
  assert.equal(a.result.type, 'hello_ack');
  t.after(() => a.ws.close());
  assert.equal(hub.store.getAgent('client-a').ownerId, 'user-a');

  // Same signed enrollment token cannot be replayed
  const replay = await connectAgent(port, { clientId: 'client-a-replay', enrollmentToken: enrollA });
  assert.equal(replay.result.type, 'hello_error');
  assert.match(replay.result.message, /invalid enrollment token/);
  replay.ws.close();

  // A second token for user-a is rejected by maxClients=1
  const enrollA2 = makeEnrollmentToken(keys, { ownerId: 'user-a', maxClients: 1, jti: 'enr-a-2' });
  const a2 = await connectAgent(port, { clientId: 'client-a-2', enrollmentToken: enrollA2 });
  assert.equal(a2.result.type, 'hello_error');
  assert.match(a2.result.message, /client limit/);
  a2.ws.close();
  assert.equal(hub.store.isEnrollmentJtiUsed('enr-a-2'), false);

  const enrollB = makeEnrollmentToken(keys, { ownerId: 'user-b', maxClients: 5, jti: 'enr-b-1' });
  const b = await connectAgent(port, { clientId: 'client-b', enrollmentToken: enrollB });
  assert.equal(b.result.type, 'hello_ack');
  t.after(() => b.ws.close());
  assert.equal(hub.store.getAgent('client-b').ownerId, 'user-b');

  // Legacy global token still works and creates system-owned client (ownerId null)
  const legacy = await connectAgent(port, { clientId: 'client-system', enrollmentToken: 'legacy-enroll' });
  assert.equal(legacy.result.type, 'hello_ack');
  t.after(() => legacy.ws.close());
  assert.equal(hub.store.getAgent('client-system').ownerId, null);

  const adminHeaders = { Authorization: 'Bearer admin' };
  const adminList = await (await fetch(`${base}/api/clients`, { headers: adminHeaders })).json();
  assert.equal(adminList.count, 3);

  const tokenA = makeCapabilityToken(keys, {
    userId: 'user-a',
    capabilities: { 'client.list': null, 'client.info': null, 'terminal.exec': null, 'job.manage': null },
    limits: { maxClients: 1, maxConcurrentJobs: 1 },
  });
  const tokenB = makeCapabilityToken(keys, {
    userId: 'user-b',
    capabilities: { 'client.list': null, 'client.info': null, 'terminal.exec': null, 'job.manage': null },
  });

  const listA = await (await fetch(`${base}/api/clients`, { headers: { Authorization: `Bearer ${tokenA}` } })).json();
  assert.equal(listA.count, 1);
  assert.equal(listA.clients[0].id, 'client-a');

  const listB = await (await fetch(`${base}/api/clients`, { headers: { Authorization: `Bearer ${tokenB}` } })).json();
  assert.equal(listB.count, 1);
  assert.equal(listB.clients[0].id, 'client-b');

  // Direct access to another user's / system client is hidden as 404
  const cross = await fetch(`${base}/api/clients/client-b`, { headers: { Authorization: `Bearer ${tokenA}` } });
  assert.equal(cross.status, 404);
  const systemHidden = await fetch(`${base}/api/clients/client-system`, { headers: { Authorization: `Bearer ${tokenA}` } });
  assert.equal(systemHidden.status, 404);
  const own = await fetch(`${base}/api/clients/client-a`, { headers: { Authorization: `Bearer ${tokenA}` } });
  assert.equal(own.status, 200);

  // Missing capability is rejected
  const shellSession = await fetch(`${base}/api/clients/client-a/shell-session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'list' }),
  });
  assert.equal(shellSession.status, 403);
  assert.equal((await shellSession.json()).code, 'CAPABILITY_REQUIRED');

  // Admin-only endpoints rejected for user token
  const settings = await fetch(`${base}/api/settings`, { headers: { Authorization: `Bearer ${tokenA}` } });
  assert.equal(settings.status, 403);
  assert.equal((await settings.json()).code, 'ADMIN_REQUIRED');

  // Job created by user A is visible to A/admin, hidden from B
  a.ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'exec.start') {
      const text = Buffer.from('hello\n');
      a.ws.send(JSON.stringify({ type: 'exec.started', jobId: msg.jobId, pid: 1 }));
      a.ws.send(JSON.stringify({
        type: 'exec.chunk', jobId: msg.jobId, offset: 0, endOffset: 13 + text.length, seq: 0, stream: 'stdout', data: text.toString('base64'),
      }));
      a.ws.send(JSON.stringify({ type: 'exec.exit', jobId: msg.jobId, exitCode: 0 }));
    }
  });
  const execRes = await fetch(`${base}/api/clients/client-a/exec`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: 'echo hello', shell: 'bash' }),
  });
  assert.equal(execRes.status, 200);
  const jobId = (await execRes.json()).job.id;
  const jobB = await fetch(`${base}/api/jobs/${jobId}`, { headers: { Authorization: `Bearer ${tokenB}` } });
  assert.equal(jobB.status, 404);
  const jobsA = await (await fetch(`${base}/api/jobs`, { headers: { Authorization: `Bearer ${tokenA}` } })).json();
  assert.equal(jobsA.jobs.length, 1);
  assert.equal(jobsA.jobs[0].id, jobId);
  const jobsB = await (await fetch(`${base}/api/jobs`, { headers: { Authorization: `Bearer ${tokenB}` } })).json();
  assert.equal(jobsB.jobs.length, 0);

  // Malformed / expired capability tokens rejected
  const bad = await fetch(`${base}/api/clients`, { headers: { Authorization: 'Bearer not-a-token' } });
  assert.equal(bad.status, 401);
  const expired = makeCapabilityToken(keys, {
    userId: 'user-a',
    capabilities: { 'client.list': null },
    exp: Math.floor(Date.now() / 1000) - 120,
  });
  const expiredRes = await fetch(`${base}/api/clients`, { headers: { Authorization: `Bearer ${expired}` } });
  assert.equal(expiredRes.status, 401);
  await sleep(20);
});

test('accounts contract: legacy system client binds owner from signed package token', async (t) => {
  const { hub, keys, base } = await startContractHub(t);
  const port = hub.address.port;

  // 历史客户端：用全局 legacy token 接入，ownerId 为空（系统名下）
  const legacy = await connectAgent(port, { clientId: 'client-legacy', enrollmentToken: 'legacy-enroll' });
  assert.equal(legacy.result.type, 'hello_ack');
  assert.ok(legacy.result.agentToken);
  assert.equal(hub.store.getAgent('client-legacy').ownerId, null);
  legacy.ws.close();
  await sleep(30);

  // 安装账号专属包后，客户端带持久 agentToken + 包内签名 enrollmentToken 重连
  const enroll = makeEnrollmentToken(keys, { ownerId: 'user-new', maxClients: 1, jti: 'enr-legacy-bind' });
  const bound = await connectAgent(port, {
    clientId: 'client-legacy',
    enrollmentToken: enroll,
    agentToken: legacy.result.agentToken,
  });
  assert.equal(bound.result.type, 'hello_ack', JSON.stringify(bound.result));
  assert.equal(hub.store.getAgent('client-legacy').ownerId, 'user-new');
  assert.equal(hub.store.isEnrollmentJtiUsed('enr-legacy-bind'), true);
  t.after(() => bound.ws.close());
  bound.ws.close();
  await sleep(30);

  // 后续只用持久 agentToken 重连，仍归属当前账号
  const reconnected = await connectAgent(port, {
    clientId: 'client-legacy',
    enrollmentToken: 'legacy-enroll',
    agentToken: legacy.result.agentToken,
  });
  assert.equal(reconnected.result.type, 'hello_ack');
  assert.equal(hub.store.getAgent('client-legacy').ownerId, 'user-new');
  t.after(() => reconnected.ws.close());

  // 已绑定账号的客户端不会被其他账号的 enrollmentToken 顶替
  const otherEnroll = makeEnrollmentToken(keys, { ownerId: 'user-other', maxClients: 5, jti: 'enr-steal' });
  reconnected.ws.close();
  await sleep(30);
  const steal = await connectAgent(port, {
    clientId: 'client-legacy',
    enrollmentToken: otherEnroll,
    agentToken: legacy.result.agentToken,
  });
  assert.equal(steal.result.type, 'hello_ack');
  assert.equal(hub.store.getAgent('client-legacy').ownerId, 'user-new');
  assert.equal(hub.store.isEnrollmentJtiUsed('enr-steal'), false);
  t.after(() => steal.ws.close());

  // 当前账号通过能力 token 能看到并访问该客户端
  const token = makeCapabilityToken(keys, {
    userId: 'user-new',
    capabilities: { 'client.list': null, 'client.info': null },
    limits: { maxClients: 1 },
  });
  const list = await (await fetch(`${base}/api/clients`, { headers: { Authorization: `Bearer ${token}` } })).json();
  assert.equal(list.count, 1);
  assert.equal(list.clients[0].id, 'client-legacy');

  // 超过 maxClients 时绑定失败
  const legacy2 = await connectAgent(port, { clientId: 'client-legacy-2', enrollmentToken: 'legacy-enroll' });
  assert.equal(legacy2.result.type, 'hello_ack');
  t.after(() => legacy2.ws.close());
  const enroll2 = makeEnrollmentToken(keys, { ownerId: 'user-new', maxClients: 1, jti: 'enr-legacy-bind-2' });
  const second = await connectAgent(port, {
    clientId: 'client-legacy-2',
    enrollmentToken: enroll2,
    agentToken: legacy2.result.agentToken,
  });
  assert.equal(second.result.type, 'hello_error');
  assert.match(second.result.message, /client limit/);
  assert.equal(hub.store.getAgent('client-legacy-2').ownerId, null);
  second.ws.close();
});

async function mcpRequest(base, token, method, params = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  let payload = null;
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    try {
      payload = JSON.parse(line.slice(6));
    } catch {
      // ignore
    }
  }
  if (!payload) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  return { status: res.status, payload, text };
}

test('core MCP scopes tools, clients and admin-only tools by capability token', async (t) => {
  const { hub, keys, base } = await startContractHub(t);
  const port = hub.address.port;

  const enrollA = makeEnrollmentToken(keys, { ownerId: 'mcp-user-a', maxClients: 2, jti: 'mcp-enr-a' });
  const a = await connectAgent(port, { clientId: 'mcp-client-a', enrollmentToken: enrollA });
  assert.equal(a.result.type, 'hello_ack');
  t.after(() => a.ws.close());
  const enrollB = makeEnrollmentToken(keys, { ownerId: 'mcp-user-b', maxClients: 2, jti: 'mcp-enr-b' });
  const b = await connectAgent(port, { clientId: 'mcp-client-b', enrollmentToken: enrollB });
  assert.equal(b.result.type, 'hello_ack');
  t.after(() => b.ws.close());
  const legacy = await connectAgent(port, { clientId: 'mcp-client-system', enrollmentToken: 'legacy-enroll' });
  assert.equal(legacy.result.type, 'hello_ack');
  t.after(() => legacy.ws.close());

  const userToken = makeCapabilityToken(keys, {
    userId: 'mcp-user-a',
    capabilities: {
      'mcp.invoke': null,
      'client.list': null,
      'client.info': null,
      'terminal.exec': null,
      'job.manage': null,
    },
    limits: { maxClients: 2, maxConcurrentJobs: 2 },
  });

  const listRes = await mcpRequest(base, userToken, 'tools/list');
  assert.equal(listRes.status, 200);
  const toolNames = (listRes.payload?.result?.tools || []).map((tool) => tool.name);
  assert.ok(toolNames.includes('ops_list_clients'));
  assert.ok(toolNames.includes('ops_exec'));
  assert.ok(toolNames.includes('ops_list_jobs'));
  assert.ok(!toolNames.includes('ops_upload'), 'missing file.transfer capability must hide upload');
  assert.ok(!toolNames.includes('ops_shell_session'), 'missing terminal.session capability must hide shell session');
  for (const adminTool of ['ops_access_info', 'ops_agent_package', 'ops_socks_enable', 'ops_tunnel_command']) {
    assert.ok(!toolNames.includes(adminTool), `admin tool ${adminTool} must not be listed for normal user`);
  }

  const clientsRes = await mcpRequest(base, userToken, 'tools/call', { name: 'ops_list_clients', arguments: {} });
  assert.equal(clientsRes.status, 200);
  const clientsText = clientsRes.payload?.result?.content?.map((item) => item.text).join('\n') || '';
  const clientsJson = JSON.parse(clientsText);
  assert.equal(clientsJson.count, 1);
  assert.equal(clientsJson.clients[0].id, 'mcp-client-a');

  const crossRes = await mcpRequest(base, userToken, 'tools/call', {
    name: 'ops_client_info',
    arguments: { clientId: 'mcp-client-b' },
  });
  const crossText = crossRes.payload?.result?.content?.map((item) => item.text).join('\n') || '';
  assert.match(crossText, /ERROR|不存在/);

  const adminToolRes = await mcpRequest(base, userToken, 'tools/call', { name: 'ops_access_info', arguments: {} });
  const adminToolText = adminToolRes.payload?.result?.content?.map((item) => item.text).join('\n') || '';
  assert.equal(adminToolRes.payload?.result?.isError, true);
  assert.ok(!adminToolText.includes('adminToken'));

  // Admin mcpToken still sees all 35 tools and all clients
  const adminList = await mcpRequest(base, 'mcp', 'tools/list');
  assert.equal(adminList.status, 200);
  const adminTools = (adminList.payload?.result?.tools || []).map((tool) => tool.name);
  assert.equal(adminTools.length, 35);
  assert.ok(adminTools.includes('ops_access_info'));
  const adminClients = await mcpRequest(base, 'mcp', 'tools/call', { name: 'ops_list_clients', arguments: {} });
  const adminClientsJson = JSON.parse(adminClients.payload?.result?.content?.map((item) => item.text).join('\n'));
  assert.equal(adminClientsJson.count, 3);

  // Capability token without mcp.invoke is rejected at MCP auth
  const noMcp = makeCapabilityToken(keys, {
    userId: 'mcp-user-a',
    capabilities: { 'client.list': null },
  });
  const rejected = await mcpRequest(base, noMcp, 'tools/list');
  assert.equal(rejected.status, 403);
});
