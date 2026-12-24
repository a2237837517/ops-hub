import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const proxyView = fs.readFileSync(path.join(ROOT, 'web', 'src', 'views', 'ProxyView.vue'), 'utf8');
const proxyTable = fs.readFileSync(
  path.join(ROOT, 'web', 'src', 'components', 'proxy', 'ProxyModeTable.vue'),
  'utf8',
);
const format = fs.readFileSync(path.join(ROOT, 'web', 'src', 'utils', 'format.js'), 'utf8');

test('代理管理渲染三张模式表，并有延时列和单测/一键测', () => {
  assert.equal((proxyView.match(/<ProxyModeTable/g) || []).length, 3);
  for (const mode of ['central', 'encrypted', 'forward']) {
    assert.match(proxyView, new RegExp(`mode="${mode}"`));
  }
  assert.match(proxyTable, /title:\s*'延时'/);
  assert.match(proxyTable, /@click="\$emit\('test-latency', record\.id\)"/);
  assert.match(proxyView, /measureAllLatency/);
});

test('测延时逻辑与分级函数存在', () => {
  assert.match(proxyView, /async function measureLatency/);
  assert.match(proxyView, /async function measureAllLatency/);
  assert.match(proxyView, /\/latency\?rounds=3/);
  assert.match(format, /export function latencyClass/);
});

test('pingLatency 有防残留 pong 的串行处理', () => {
  const gw = fs.readFileSync(path.join(ROOT, 'src/hub/agent-gateway.js'), 'utf8');
  assert.match(gw, /async pingLatency/);
  assert.match(gw, /ws\.once\('pong'/);
  assert.match(gw, /removeListener\('pong'/);
  assert.match(gw, /await new Promise\(\(r\) => setTimeout\(r, \d+\)\)/);
  assert.match(gw, /v >= /);
});
