import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

function functionBody(name) {
  const start = appJs.indexOf(`async function ${name}(`);
  assert.ok(start >= 0, `找不到 ${name}`);
  const end = appJs.indexOf('\n  }\n', start);
  assert.ok(end > start, `找不到 ${name} 的结束位置`);
  return appJs.slice(start, end);
}

test('切换客户端先用列表缓存点亮，不能同步等 refresh=1', () => {
  const body = functionBody('selectClient');
  assert.match(body, /state\.selected = cached/, '应先用列表缓存设置选中项');
  assert.match(body, /markActiveClient\(\)/, '应立即更新左侧高亮');
  assert.doesNotMatch(
    body,
    /\?refresh=1/,
    'selectClient 不能同步等待 refresh=1：agent 冷启动 PowerShell 时实测要 1~2 秒，点击会明显卡顿',
  );
});

test('快速切换客户端会丢弃过期响应', () => {
  assert.match(appJs, /selectSeq: 0/, 'state 里需要 selectSeq');
  assert.match(functionBody('selectClient'), /seq !== state\.selectSeq/);
  assert.match(functionBody('refreshClientInfo'), /seq !== state\.selectSeq/);
  assert.match(functionBody('loadJobs'), /state\.selected\?\.id !== clientId/);
  assert.match(functionBody('loadAudit'), /state\.selected\?\.id !== clientId/);
});
