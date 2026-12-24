import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const view = fs.readFileSync(path.join(ROOT, 'web', 'src', 'views', 'ClientsView.vue'), 'utf8');

function functionBody(name) {
  const start = view.indexOf(`async function ${name}(`);
  assert.ok(start >= 0, `找不到 ${name}`);
  const next = view.indexOf('\nasync function ', start + 1);
  const nextSync = view.indexOf('\nfunction ', start + 1);
  const candidates = [next, nextSync].filter((index) => index > start);
  const end = candidates.length ? Math.min(...candidates) : view.length;
  return view.slice(start, end);
}

test('切换客户端先用列表缓存点亮，不能同步等 refresh=1', () => {
  const body = functionBody('selectClient');
  assert.match(body, /selectedId\.value = id/);
  assert.match(body, /selected\.value = cached/);
  assert.doesNotMatch(body, /await api\([^)]*refresh=1/, 'selectClient 不能同步等待 refresh=1');
  assert.match(body, /setTimeout\([\s\S]*refreshSelectedInfo/, 'refresh=1 应放在后台延迟刷新');
});

test('快速切换客户端会丢弃过期响应', () => {
  assert.match(view, /let selectSeq = 0/);
  assert.match(functionBody('selectClient'), /seq !== selectSeq/);
  assert.match(functionBody('refreshSelectedInfo'), /seq !== selectSeq/);
  assert.match(functionBody('refreshSelectedInfo'), /selectedId\.value !== clientId/);
});

test('客户端详情用独立的子面板组件，职责拆分清晰', () => {
  for (const name of ['TerminalPanel', 'FilesPanel', 'JobsPanel', 'InfoPanel', 'AuditPanel']) {
    const file = path.join(ROOT, 'web', 'src', 'components', 'client', `${name}.vue`);
    assert.ok(fs.existsSync(file), `缺少 ${name}.vue`);
  }
  const detail = fs.readFileSync(
    path.join(ROOT, 'web', 'src', 'components', 'client', 'ClientDetail.vue'),
    'utf8',
  );
  for (const name of ['TerminalPanel', 'FilesPanel', 'JobsPanel', 'InfoPanel', 'AuditPanel']) {
    assert.match(detail, new RegExp(`<${name}`), `ClientDetail 未挂载 ${name}`);
  }
});
