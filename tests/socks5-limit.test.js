import test from 'node:test';
import assert from 'node:assert/strict';
import { exceedsStreamLimit } from '../src/hub/socks5-server.js';

test('maxStreamsPerClient 为 -1 / 0 / 未配置时不限制', () => {
  assert.equal(exceedsStreamLimit(0, -1), false);
  assert.equal(exceedsStreamLimit(1000, -1), false);
  assert.equal(exceedsStreamLimit(1000, 0), false);
  assert.equal(exceedsStreamLimit(1000, undefined), false);
  assert.equal(exceedsStreamLimit(1000, null), false);
});

test('正数上限仍然生效', () => {
  assert.equal(exceedsStreamLimit(15, 16), false);
  assert.equal(exceedsStreamLimit(16, 16), true);
  assert.equal(exceedsStreamLimit(17, 16), true);
  assert.equal(exceedsStreamLimit(1, 1), true);
});
