import test from 'node:test';
import assert from 'node:assert/strict';
import { headTailUtf8, truncateUtf8 } from '../src/utils.js';

test('未超限时原样返回，不标记截断', () => {
  const r = headTailUtf8('hello world', 1024);
  assert.equal(r.text, 'hello world');
  assert.equal(r.truncated, false);
  assert.equal(r.omittedBytes, 0);
});

test('超限时保留头尾，中间给出省略提示', () => {
  // 1000 行，每行 10 字节，总约 10KB
  const lines = Array.from({ length: 1000 }, (_, i) => `LINE-${String(i).padStart(4, '0')}`).join('\n');
  const r = headTailUtf8(lines, 1024, { headRatio: 0.25 });

  assert.equal(r.truncated, true);
  assert.ok(r.omittedBytes > 0);
  assert.match(r.text, /中间省略/);
  // 开头和结尾的关键内容都要能看到
  assert.ok(r.text.startsWith('LINE-0000'), '应保留开头');
  assert.ok(r.text.includes('LINE-0999'), '应保留结尾');
  // 中间的行应该被省略
  assert.ok(!r.text.includes('LINE-0500'), '中间内容应被省略');
  // 结果不应超过预算太多（加上省略提示本身）
  assert.ok(Buffer.byteLength(r.text, 'utf8') <= 1024 + 300);
});

test('多字节字符不被切断', () => {
  const text = '中文内容测试'.repeat(500);
  const r = headTailUtf8(text, 512);
  assert.equal(r.truncated, true);
  // 不允许出现替换字符
  assert.ok(!r.text.includes('\uFFFD'), '不应出现乱码替换字符');
  assert.ok(r.text.startsWith('中文内容测试'));
  assert.ok(r.text.endsWith('中文内容测试'));
});

test('truncateUtf8 保持原有行为', () => {
  const r = truncateUtf8('abcdef', 3);
  assert.equal(r.text, 'abc');
  assert.equal(r.truncated, true);
});
