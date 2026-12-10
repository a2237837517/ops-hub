import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const js = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');

test('代理管理三张表都有延时列', () => {
  assert.equal((html.match(/<th>延时<\/th>/g) || []).length, 3);
});

test('一键测延时按钮存在且只挂在中央模式', () => {
  assert.match(html, /data-test-latency="central"/);
});

test('行模板带单个测延时按钮，列数匹配表头', () => {
  // 每行 6 个 td：客户端/出口IP/代理/连接/延时/配置
  const rows = (js.match(/<td/g) || []).length;
  assert.ok(rows > 0);
  // 延时单元格由 latencyCellHtml 统一渲染，行里只保留 data-lat-cell
  assert.equal((js.match(/<td class="lat-cell" data-lat-cell="\$\{escapeHtml\(c\.id\)\}">/g) || []).length, 2);
  assert.match(js, /function latencyCellHtml/);
});

test('空状态 colspan 与列数一致（6）', () => {
  const cols = [...js.matchAll(/colspan="(\d+)" class="muted">(?=没有在线客户端|加载中|暂无任务)/g)];
  assert.ok(cols.length > 0);
  for (const m of cols) assert.equal(m[1], '6');
});

test('测延时逻辑与分级函数存在', () => {
  assert.match(js, /async function measureLatency/);
  assert.match(js, /async function measureAllLatency/);
  assert.match(js, /function latencyClass/);
  assert.match(js, /\/latency\?rounds=3/);
});

test('代理表列宽规则列数与表头一致（防止插列后配置列被挤没）', () => {
  const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');
  const widths = [...css.matchAll(/\.proxy-table td:nth-child\((\d+)\)/g)].map((m) => Number(m[1]));
  const maxCols = Math.max(...widths);
  const headers = (html.match(/<th>([^<]+)<\/th>/g) || [])
    .filter((h) => !/操作|大小|版本|状态/.test(h));
  // 每张代理表的表头数量都是 6（含延时）
  assert.equal(maxCols, 6, `CSS 列宽最大只覆盖到第 ${maxCols} 列，但表格有 6 列`);
  assert.ok(headers.length >= 6);
});

test('pingLatency 有防残留 pong 的串行处理', () => {
  const gw = fs.readFileSync(path.join(root, 'src/hub/agent-gateway.js'), 'utf8');
  assert.match(gw, /async pingLatency/);
  // 必须是 once + 显式 removeListener，且轮间有间隔
  assert.match(gw, /ws\.once\('pong'/);
  assert.match(gw, /removeListener\('pong'/);
  assert.match(gw, /await new Promise\(\(r\) => setTimeout\(r, \d+\)\)/);
  // 过滤异常采样
  assert.match(gw, /v >= /);
});
