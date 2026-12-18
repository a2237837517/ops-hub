import test from 'node:test';
import assert from 'node:assert/strict';
import { createRegionResolver, formatRegionLabel, lookupIpRegion } from '../src/hub/region-resolver.js';

test('formatRegionLabel 规范化省/市后缀并拼接地区名', () => {
  assert.equal(formatRegionLabel({ province: '江苏省', city: '徐州市' }), '江苏 徐州');
  assert.equal(formatRegionLabel({ province: '广西壮族自治区', city: '南宁市' }), '广西 南宁');
  assert.equal(formatRegionLabel({ province: '内蒙古自治区', city: '' }), '内蒙古');
  assert.equal(formatRegionLabel({ province: '青海省', city: '海西' }), '青海 海西');
  assert.equal(formatRegionLabel({ province: '山東省', city: '威海' }), '山东 威海');
  assert.equal(formatRegionLabel({}), '未知地区');
});

test('lookupIpRegion 用离线库解析公网出口 IP，内网地址不查', () => {
  const region = lookupIpRegion('218.87.97.39');
  assert.equal(region?.province, '江西');
  assert.equal(region?.city, '新余');
  assert.equal(lookupIpRegion('127.0.0.1'), null);
  assert.equal(lookupIpRegion('192.168.1.10'), null);
  assert.equal(lookupIpRegion('::ffff:192.168.1.10'), null);
});

test('createRegionResolver 按 IP 缓存，缺城市时才走在线兜底', async () => {
  let lookupCalls = 0;
  let onlineCalls = 0;
  const resolver = createRegionResolver({
    lookup: () => {
      lookupCalls += 1;
      return { province: '江苏省', city: '' };
    },
    onlineLookup: async () => {
      onlineCalls += 1;
      return { province: '江苏省', city: '徐州市' };
    },
  });
  assert.equal(await resolver.resolveLabel('36.156.69.38'), '江苏 徐州');
  assert.equal(await resolver.resolveLabel('36.156.69.38'), '江苏 徐州');
  assert.equal(lookupCalls, 1);
  assert.equal(onlineCalls, 1);
  assert.equal(await resolver.resolveLabel('127.0.0.1'), '未知地区');
  assert.equal(lookupCalls, 1);
});
