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
