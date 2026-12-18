import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { loadConfig } from '../src/config/index.js';
import { startHub } from '../src/hub/server.js';
import { buildClashSubscriptionYaml, subscriptionPath } from '../src/hub/clash-subscription.js';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function waitForMessage(ws, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('timeout waiting for ws message'));
    }, timeoutMs);
    function onMessage(raw) {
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
      jobs: [],
      tags: [],
      enrollmentToken: 'enroll',
      ...hello,
    }),
  );
  await waitForMessage(ws, (msg) => msg.type === 'hello_ack');
  return ws;
}

test('订阅 YAML 包含 Clash Verge 需要的 proxies / proxy-groups / rules，且节点名去重并安全转义', () => {
  const yaml = buildClashSubscriptionYaml({
    socks5: { publicHost: '203.0.113.10', port: 10010, token: 'pass"word' },
    clients: [
      { id: 'client-a', name: '机房 "A": 1' },
      { id: 'client-b', name: '机房 "A": 1' },
      { id: 'client-c', name: 'normal', overseas: true },
    ],
    now: new Date('2026-12-18T00:00:00Z'),
  });

  assert.match(yaml, /^mixed-port: 7890$/m);
  assert.match(yaml, /^proxies:$/m);
  assert.match(yaml, /^proxy-groups:$/m);
  assert.match(yaml, /^rules:$/m);
  assert.match(yaml, /name: "机房 \\"A\\": 1"/);
  assert.match(yaml, /name: "机房 \\"A\\": 1 2"/);
  assert.match(yaml, /server: "203\.0\.113\.10"/);
  assert.match(yaml, /port: 10010/);
  assert.match(yaml, /username: "client-a"/);
  assert.match(yaml, /password: "pass\\"word"/);
  assert.match(yaml, /udp: false/);
  assert.match(yaml, /type: url-test/);
  const overseasStart = yaml.indexOf('  - name: "OPS-HUB-OVERSEAS"');
  assert.ok(overseasStart > 0);
  const rulesStart = yaml.indexOf('\nrules:');
  const overseasGroup = yaml.slice(overseasStart, rulesStart);
  assert.match(overseasGroup, /proxies:\n      - "normal"\n      - "OPS-HUB"\n      - "DIRECT"/);
  assert.match(yaml, /  - "DOMAIN-SUFFIX,google\.com,OPS-HUB-OVERSEAS"/);
  assert.match(yaml, /  - "DOMAIN-SUFFIX,x\.com,OPS-HUB-OVERSEAS"/);
  assert.match(yaml, /  - "DOMAIN-SUFFIX,telegram\.org,OPS-HUB-OVERSEAS"/);
  assert.match(yaml, /  - "GEOIP,CN,OPS-HUB"/);
  assert.match(yaml, /  - "MATCH,OPS-HUB-OVERSEAS"/);
  // 3 个节点 + 1 个 url-test 组引用，每个节点名只出现在 proxies 和组里
  assert.equal((yaml.match(/type: socks5/g) || []).length, 3);
});

test('订阅 YAML 没有可用客户端时仍然合法，仅保留 DIRECT/OPS-HUB 兜底', () => {
  const yaml = buildClashSubscriptionYaml({
    socks5: { publicHost: '203.0.113.10', port: 10010, token: 'pass' },
    clients: [],
  });
  assert.match(yaml, /^proxies: \[\]$/m);
  assert.match(yaml, /- "DIRECT"/);
  assert.match(yaml, /  - name: "OPS-HUB-OVERSEAS"\n    type: select\n    proxies:\n      - "OPS-HUB"\n      - "DIRECT"\n/);
  assert.match(yaml, /  - "MATCH,OPS-HUB-OVERSEAS"/);
  assert.doesNotMatch(yaml, /type: socks5/);
});

test('中央 SOCKS5 订阅地址需要 token，支持重置，只包含在线且开启中央模式的客户端', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-hub-sub-'));
  const configFile = path.join(dir, 'config.json');
  const socksPort = await freePort();
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      hub: { host: '127.0.0.1', port: 0, dataDir: path.join(dir, 'data') },
      auth: { enrollmentToken: 'enroll', mcpToken: 'mcp', adminToken: 'admin' },
      socks5: {
        enabled: false,
        host: '127.0.0.1',
        port: socksPort,
        token: 'socks-password',
        publicHost: '203.0.113.10',
      },
    }),
  );
  const hub = await startHub(loadConfig(configFile));
  t.after(() => hub.close());
  const base = `http://127.0.0.1:${hub.address.port}`;

  const agentA = await connectAgent(hub.address.port, {
    clientId: 'agent-a',
    name: '客户 A',
    hostname: 'host-a',
    os: 'windows test',
    arch: 'amd64',
    version: 'test',
  });
  const agentB = await connectAgent(hub.address.port, {
    clientId: 'agent-b',
    name: '客户 B',
    hostname: 'host-b',
    os: 'windows test',
    arch: 'amd64',
    version: 'test',
  });
  t.after(() => {
    agentA.close();
    agentB.close();
  });

  const api = (pathname, init = {}) =>
    fetch(`${base}${pathname}`, {
      ...init,
      headers: {
        Authorization: 'Bearer admin',
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
    });

  // 未带 admin token 不能拿订阅 token
  const noAdmin = await fetch(`${base}/api/socks5`);
  assert.equal(noAdmin.status, 401);

  const infoRes = await api('/api/socks5');
  assert.equal(infoRes.status, 200);
  const info = (await infoRes.json()).socks5;
  assert.ok(info.subscriptionToken && info.subscriptionToken.length >= 32);
  assert.equal(info.subscriptionPath, subscriptionPath(info.subscriptionToken));
  assert.equal(info.subscriptionPath, `/sub/${info.subscriptionToken}/clash.yaml`);

  // 启动中央 SOCKS5 服务
  const enableRes = await api('/api/socks5/enable', { method: 'POST' });
  assert.equal(enableRes.status, 200);

  const fetchSub = (pathname) => fetch(`${base}${pathname}`);

  const subRes = await fetchSub(info.subscriptionPath);
  assert.equal(subRes.status, 200);
  assert.match(subRes.headers.get('content-type') || '', /text\/yaml/);
  assert.equal(subRes.headers.get('cache-control'), 'no-store');
  assert.equal(
    subRes.headers.get('content-disposition'),
    "attachment; filename*=UTF-8''%E6%A0%A1%E5%9B%AD%E5%AE%89%E8%A3%85",
  );
  const yaml = await subRes.text();
  // 订阅节点名不使用面板备注名，而是按出口 IP 反查地区；测试连接来自 127.0.0.1，回落为未知地区。
  assert.doesNotMatch(yaml, /客户 A/);
  assert.doesNotMatch(yaml, /客户 B/);
  assert.match(yaml, /name: "未知地区"/);
  assert.match(yaml, /name: "未知地区 2"/);
  assert.match(yaml, /username: "agent-a"/);
  assert.match(yaml, /username: "agent-b"/);
  assert.match(yaml, /password: "socks-password"/);
  assert.match(yaml, /server: "203\.0\.113\.10"/);
  assert.match(yaml, new RegExp(`port: ${socksPort}`));
  assert.match(yaml, /udp: false/);
  assert.match(yaml, /proxy-groups:/);
  assert.match(yaml, /rules:/);

  // 错误 token 一律 404，不暴露订阅是否存在
  assert.equal((await fetchSub('/sub/wrong-token/clash.yaml')).status, 404);
  assert.equal((await fetchSub(`/sub/${info.subscriptionToken}`)).status, 200);

  // 关掉 agent-b 的中央模式后，订阅里不再出现它
  const toggleRes = await api('/api/socks5/modes/central/clients/agent-b', {
    method: 'POST',
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(toggleRes.status, 200);
  const filtered = await (await fetchSub(info.subscriptionPath)).text();
  assert.match(filtered, /username: "agent-a"/);
  assert.doesNotMatch(filtered, /username: "agent-b"/);

  // 重置订阅地址后旧地址立即失效，新地址可用
  const rotateRes = await api('/api/socks5/subscription-token', { method: 'POST' });
  assert.equal(rotateRes.status, 200);
  const rotated = (await rotateRes.json()).socks5;
  assert.notEqual(rotated.subscriptionToken, info.subscriptionToken);
  assert.equal((await fetchSub(info.subscriptionPath)).status, 404);
  assert.equal((await fetchSub(rotated.subscriptionPath)).status, 200);

  // 停止服务后订阅返回 503，避免 Clash 拉到不可用配置
  await api('/api/socks5/disable', { method: 'POST' });
  assert.equal((await fetchSub(rotated.subscriptionPath)).status, 503);
});
