import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { loadConfig } from '../src/config/index.js';
import { startHub } from '../src/hub/server.js';
import {
  FEATURES,
  BINARY_KIND,
  encodeBinaryFrame,
  decodeBinaryFrame,
} from '../src/protocol.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

async function startTestHub() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-hub-prod-'));
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      hub: { host: '127.0.0.1', port: 0, dataDir: path.join(dir, 'data') },
      auth: { enrollmentToken: 'enroll', mcpToken: 'mcp', adminToken: 'admin' },
      security: { allowedUploadRoots: [path.join(dir, 'data', 'staging')] },
      limits: { maxChunkBytes: 256 * 1024 },
    }),
  );
  const hub = await startHub(loadConfig(configFile));
  return { hub, port: hub.address.port, dir };
}

async function connectFakeAgent(port, hello = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/agent`);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(
    JSON.stringify({
      type: 'hello',
      protocolVersion: 1,
      clientId: 'prod-agent',
      hostname: 'prod-host',
      os: 'windows test',
      arch: 'amd64',
      version: '0.1.32',
      tags: [],
      enrollmentToken: 'enroll',
      features: [FEATURES.BINARY_CHUNKS, FEATURES.DETACHED_JOBS, FEATURES.SYS_WAIT],
      jobs: [],
      ...hello,
    }),
  );
  const ack = await waitForMessage(ws, (msg) => msg.type === 'hello_ack');
  return { ws, ack };
}

test('binary frame encode/decode roundtrip', () => {
  const payload = crypto.randomBytes(4096);
  const frame = encodeBinaryFrame(BINARY_KIND.EXEC_CHUNK, { jobId: 'j1', offset: 0 }, payload);
  const decoded = decodeBinaryFrame(frame);
  assert.equal(decoded.kind, BINARY_KIND.EXEC_CHUNK);
  assert.equal(decoded.header.jobId, 'j1');
  assert.deepEqual(decoded.payload, payload);
  assert.equal(decodeBinaryFrame(Buffer.from([1, 2, 3, 4, 5, 6])), null);
});

test('hub hello_ack advertises features and stores agent features', async (t) => {
  const { hub, port } = await startTestHub();
  t.after(() => hub.close());
  const { ws, ack } = await connectFakeAgent(port);
  t.after(() => ws.close());
  assert.ok(Array.isArray(ack.features));
  assert.ok(ack.features.includes(FEATURES.BINARY_CHUNKS));
  assert.ok(ack.features.includes(FEATURES.SYS_WAIT));
  const agent = hub.store.getAgent('prod-agent');
  assert.ok(agent.features.includes(FEATURES.BINARY_CHUNKS));
});

test('binary exec chunks preserve UTF-8 across frames, detached flag and SSE stream work', async (t) => {
  const { hub, port } = await startTestHub();
  t.after(() => hub.close());
  const { ws } = await connectFakeAgent(port);
  t.after(() => ws.close());
  const base = `http://127.0.0.1:${port}`;
  let startMsg = null;
  let outOffset = 0;
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'exec.start') {
      startMsg = msg;
      const text = Buffer.from('中文输出\n', 'utf8');
      const first = text.subarray(0, 2);
      const second = text.subarray(2);
      ws.send(JSON.stringify({ type: 'exec.started', jobId: msg.jobId, pid: 4242 }));
      ws.send(
        encodeBinaryFrame(
          BINARY_KIND.EXEC_CHUNK,
          { jobId: msg.jobId, offset: 0, endOffset: 13 + first.length, seq: 0, stream: 'stdout' },
          first,
        ),
        { binary: true },
      );
      outOffset = 13 + first.length;
      ws.send(
        encodeBinaryFrame(
          BINARY_KIND.EXEC_CHUNK,
          {
            jobId: msg.jobId,
            offset: outOffset,
            endOffset: outOffset + 13 + second.length,
            seq: 1,
            stream: 'stdout',
          },
          second,
        ),
        { binary: true },
      );
      ws.send(
        JSON.stringify({
          type: 'exec.exit',
          jobId: msg.jobId,
          exitCode: 0,
          signal: '',
          endedAt: new Date().toISOString(),
        }),
      );
    }
  });

  const response = await fetch(`${base}/api/clients/prod-agent/exec`, {
    method: 'POST',
    headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: 'echo hi', shell: 'cmd', detached: true }),
  });
  assert.equal(response.status, 200);
  const created = await response.json();
  assert.equal(startMsg.detached, true);
  const jobId = created.job.id;

  let output;
  for (let i = 0; i < 40; i += 1) {
    const res = await fetch(`${base}/api/jobs/${jobId}/output?offset=0`, {
      headers: { Authorization: 'Bearer admin' },
    });
    output = await res.json();
    if (['exited', 'failed'].includes(output.job.status)) break;
    await sleep(50);
  }
  assert.equal(output.job.status, 'exited');
  assert.equal(output.text, '中文输出\n');
  assert.equal(output.job.detached, true);
  assert.ok(output.job.firstOutputAt);
  assert.equal(output.job.pid, 4242);

  const sse = await fetch(`${base}/api/jobs/${jobId}/stream?offset=0`, {
    headers: { Authorization: 'Bearer admin' },
  });
  const body = await sse.text();
  assert.match(body, /event: output/);
  assert.match(body, /中文输出/);
  assert.match(body, /event: status/);
  assert.match(body, /"status":"exited"/);
});

test('binary upload path handles windowed chunks end-to-end', async (t) => {
  const { hub, port } = await startTestHub();
  t.after(() => hub.close());
  const { ws } = await connectFakeAgent(port);
  t.after(() => ws.close());
  const base = `http://127.0.0.1:${port}`;
  let uploaded = null;
  const chunks = [];
  ws.on('message', (raw, isBinary) => {
    if (!isBinary) {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'file.upload.start') {
        ws.send(JSON.stringify({ type: 'file.upload.ready', transferId: msg.transferId, offset: 0 }));
      }
      return;
    }
    const frame = decodeBinaryFrame(raw);
    if (!frame || frame.kind !== BINARY_KIND.FILE_UPLOAD_CHUNK) return;
    const { transferId, offset } = frame.header;
    chunks.push({ offset, length: frame.payload.length });
    if (!uploaded) {
      uploaded = { transferId, size: 0, hash: crypto.createHash('sha256') };
    }
    uploaded.size += frame.payload.length;
    uploaded.hash.update(frame.payload);
    ws.send(JSON.stringify({ type: 'file.upload.ack', transferId, received: offset + frame.payload.length }));
    if (uploaded.size >= totalSize) {
      ws.send(
        JSON.stringify({
          type: 'file.upload.done',
          transferId,
          size: uploaded.size,
          sha256: uploaded.hash.digest('hex'),
        }),
      );
    }
  });
  const data = crypto.randomBytes(2 * 1024 * 1024 + 123);
  const totalSize = data.length;
  const res = await fetch(`${base}/api/clients/prod-agent/files/upload?path=/tmp/remote.bin&overwrite=1`, {
    method: 'POST',
    headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/octet-stream' },
    body: data,
  });
  assert.equal(res.status, 200);
  const result = await res.json();
  assert.equal(result.size, data.length);
  assert.ok(chunks.length >= 8, `expected multi-chunk upload, got ${chunks.length}`);
  assert.equal(uploaded.size, data.length);
});

test('MCP exposes new native/system/session/multi-client tools', async (t) => {
  const { hub, port } = await startTestHub();
  t.after(() => hub.close());
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer mcp',
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  for (const tool of [
    'ops_list_processes',
    'ops_list_ports',
    'ops_services',
    'ops_shell_session',
    'ops_exec_multi',
  ]) {
    assert.match(text, new RegExp(tool));
  }
});

test('frontend adds task center module/view and terminal streaming', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const registry = fs.readFileSync(path.join(root, 'web/src/modules/index.js'), 'utf8');
  assert.match(registry, /id: 'tasks'/);
  assert.ok(fs.existsSync(path.join(root, 'web/src/views/TasksView.vue')));
  const terminal = fs.readFileSync(
    path.join(root, 'web/src/components/client/TerminalPanel.vue'),
    'utf8',
  );
  assert.match(terminal, /EventSource/);
  assert.match(terminal, /sessionMode/);
  assert.match(terminal, /detached/);
});

function mcpTextFromResponse(text) {
  const chunks = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    try {
      const payload = JSON.parse(line.slice(6));
      const content = payload?.result?.content;
      if (Array.isArray(content)) {
        for (const item of content) {
          if (item?.type === 'text') chunks.push(item.text);
        }
      }
    } catch {
      // ignore non-json line
    }
  }
  return chunks.join('\n');
}

async function mcpCall(base, name, args) {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer mcp',
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  return { status: response.status, body: await response.text() };
}

test('ops_wait uses native sys.wait RPC without spawning a shell job', async (t) => {
  const { hub, port } = await startTestHub();
  t.after(() => hub.close());
  const { ws } = await connectFakeAgent(port, {
    features: [FEATURES.BINARY_CHUNKS, FEATURES.SYS_WAIT],
  });
  t.after(() => ws.close());
  let sawSysWait = false;
  let sawExecStart = false;
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'exec.start') sawExecStart = true;
    if (msg.type === 'rpc' && msg.method === 'sys.wait') {
      sawSysWait = true;
      ws.send(
        JSON.stringify({
          type: 'rpc_result',
          requestId: msg.requestId,
          ok: true,
          result: { ready: true, type: msg.params.type, target: msg.params.target, elapsedMs: 55, polls: 1 },
        }),
      );
    }
  });
  const result = await mcpCall(`http://127.0.0.1:${port}`, 'ops_wait', {
    clientId: 'prod-agent',
    type: 'file',
    target: '/tmp/ready.flag',
    timeoutMs: 3000,
    intervalMs: 100,
  });
  assert.equal(result.status, 200);
  const text = mcpTextFromResponse(result.body);
  assert.match(text, /"ready": true/);
  assert.equal(sawSysWait, true);
  assert.equal(sawExecStart, false);
});

test('ops_exec_multi runs command in parallel across clients', async (t) => {
  const { hub, port } = await startTestHub();
  t.after(() => hub.close());
  const { ws } = await connectFakeAgent(port, { clientId: 'multi-a' });
  const ws2 = new WebSocket(`ws://127.0.0.1:${port}/agent`);
  await new Promise((resolve, reject) => {
    ws2.once('open', resolve);
    ws2.once('error', reject);
  });
  ws2.send(
    JSON.stringify({
      type: 'hello',
      protocolVersion: 1,
      clientId: 'multi-b',
      hostname: 'host-b',
      os: 'linux test',
      arch: 'amd64',
      version: '0.1.32',
      tags: [],
      enrollmentToken: 'enroll',
      jobs: [],
    }),
  );
  t.after(() => {
    ws.close();
    ws2.close();
  });
  const handle = (socket, label) => {
    socket.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const msg = JSON.parse(raw.toString());
      if (msg.type !== 'exec.start') return;
      const text = Buffer.from(`${label}:${msg.command}\n`);
      socket.send(JSON.stringify({ type: 'exec.started', jobId: msg.jobId, pid: 1 }));
      socket.send(
        JSON.stringify({
          type: 'exec.chunk',
          jobId: msg.jobId,
          offset: 0,
          endOffset: 13 + text.length,
          seq: 0,
          stream: 'stdout',
          data: text.toString('base64'),
        }),
      );
      socket.send(JSON.stringify({ type: 'exec.exit', jobId: msg.jobId, exitCode: 0 }));
    });
  };
  handle(ws, 'A');
  handle(ws2, 'B');
  const result = await mcpCall(`http://127.0.0.1:${port}`, 'ops_exec_multi', {
    clientIds: ['multi-a', 'multi-b'],
    command: 'echo hi',
    waitMs: 3000,
  });
  assert.equal(result.status, 200);
  const text = mcpTextFromResponse(result.body);
  assert.match(text, /"total": 2/);
  assert.match(text, /A:echo hi/);
  assert.match(text, /B:echo hi/);
});
