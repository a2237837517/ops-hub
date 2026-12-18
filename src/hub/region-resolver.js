import ip2regionPkg from 'ip2region';

const IP2Region = ip2regionPkg?.default || ip2regionPkg;

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const UNKNOWN_TTL_MS = 5 * 60 * 1000;
const ONLINE_TIMEOUT_MS = 1200;

const TRADITIONAL_PROVINCES = {
  山東: '山东',
  廣東: '广东',
  廣西: '广西',
  內蒙古: '内蒙古',
  陝西: '陕西',
  遼寧: '辽宁',
  黑龍江: '黑龙江',
  江蘇: '江苏',
  貴州: '贵州',
  雲南: '云南',
  甘肅: '甘肃',
  寧夏: '宁夏',
  臺灣: '台湾',
  澳門: '澳门',
};

let regionDb = null;

function getRegionDb() {
  if (!regionDb) regionDb = new IP2Region();
  return regionDb;
}

export function normalizeIp(raw) {
  let ip = String(raw || '').trim();
  if (!ip) return '';
  if (ip.startsWith('[') && ip.includes(']')) ip = ip.slice(1, ip.indexOf(']'));
  if (/^::ffff:/i.test(ip)) ip = ip.slice(7);
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  return ip;
}

export function isPrivateIp(raw) {
  const ip = normalizeIp(raw);
  if (!ip) return true;
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    if (octets.some((value) => value < 0 || value > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ip === '::1' || ip === '::') return true;
  if (/^f[cd]/i.test(ip)) return true;
  if (/^fe[89ab]/i.test(ip)) return true;
  return false;
}

function normalizeProvince(value) {
  let text = String(value || '').trim();
  if (!text || text === '0') return '';
  for (const suffix of ['特别行政区', '维吾尔自治区', '壮族自治区', '回族自治区', '自治区', '省', '市']) {
    if (text.length > suffix.length && text.endsWith(suffix)) {
      text = text.slice(0, -suffix.length);
      break;
    }
  }
  return TRADITIONAL_PROVINCES[text] || text;
}

function normalizeCity(value) {
  let text = String(value || '').trim();
  if (!text || text === '0') return '';
  for (const suffix of ['市']) {
    if (text.length > suffix.length && text.endsWith(suffix)) {
      text = text.slice(0, -suffix.length);
      break;
    }
  }
  return text;
}

export function formatRegionLabel(region = {}) {
  const province = normalizeProvince(region.province ?? region.region ?? '');
  const city = normalizeCity(region.city ?? '');
  if (province && city && province !== city) return `${province} ${city}`;
  if (province) return province;
  if (city) return city;
  const country = String(region.country || '').trim();
  if (country && country !== '中国') return country;
  return '未知地区';
}

export function lookupIpRegion(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip || isPrivateIp(ip)) return null;
  try {
    const result = getRegionDb().search(ip);
    if (!result) return null;
    const province = normalizeProvince(result.province);
    const city = normalizeCity(result.city);
    if (!province && !city) return null;
    return {
      country: result.country || '',
      province,
      city,
      isp: result.isp || '',
    };
  } catch {
    return null;
  }
}

async function requestWithTimeout(fetchImpl, url, { timeoutMs = ONLINE_TIMEOUT_MS, headers } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetchImpl(url, { signal: controller.signal, headers });
  } finally {
    clearTimeout(timer);
  }
}

export async function lookupOnlineRegion(rawIp, { fetchImpl = fetch, timeoutMs = ONLINE_TIMEOUT_MS } = {}) {
  const ip = normalizeIp(rawIp);
  if (!ip || isPrivateIp(ip)) return null;

  // 中文 IP 库对国内城市更准确，但高并发会偶发 404；失败后换 ipwho.is。
  try {
    const res = await requestWithTimeout(
      fetchImpl,
      `https://whois.pconline.com.cn/ipJson.jsp?ip=${encodeURIComponent(ip)}&json=true`,
      { timeoutMs, headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://whois.pconline.com.cn/' } },
    );
    if (res.ok) {
      const buffer = await res.arrayBuffer();
      const text = new TextDecoder('gbk').decode(buffer);
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start >= 0 && end > start) {
        const data = JSON.parse(text.slice(start, end + 1));
        if (!data.err && (data.pro || data.city)) {
          return { country: '中国', province: data.pro || '', city: data.city || '' };
        }
      }
    }
  } catch {
    // 继续尝试下一个来源
  }

  try {
    const res = await requestWithTimeout(
      fetchImpl,
      `https://ipwho.is/${encodeURIComponent(ip)}?lang=zh-CN`,
      { timeoutMs, headers: { 'User-Agent': 'Mozilla/5.0' } },
    );
    if (res.ok) {
      const data = await res.json();
      if (data?.success) {
        return {
          country: data.country || '',
          province: data.region || '',
          city: data.city || '',
        };
      }
    }
  } catch {
    // 在线兜底失败时只用离线库结果
  }
  return null;
}

export function createRegionResolver({
  lookup = lookupIpRegion,
  onlineLookup = lookupOnlineRegion,
  ttlMs = DEFAULT_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const cache = new Map();
  const pending = new Map();

  async function resolveLabel(rawIp) {
    const ip = normalizeIp(rawIp);
    if (!ip || isPrivateIp(ip)) return '未知地区';
    const cached = cache.get(ip);
    if (cached && cached.expiresAt > now()) return cached.label;
    if (pending.has(ip)) return pending.get(ip);

    const promise = (async () => {
      let region = null;
      try {
        region = lookup(ip);
      } catch {
        region = null;
      }
      if (!region || !region.city) {
        try {
          const online = await onlineLookup(ip);
          if (online) {
            const province = normalizeProvince(online.province ?? online.region ?? '');
            const city = normalizeCity(online.city ?? '');
            if (province || city) {
              region = {
                country: region?.country || online.country || '',
                province: region?.province || province,
                city: region?.city || city,
              };
            }
          }
        } catch {
          // 在线兜底失败不影响订阅生成
        }
      }
      const label = formatRegionLabel(region || {});
      const expiresAt = now() + (label === '未知地区' ? Math.min(ttlMs, UNKNOWN_TTL_MS) : ttlMs);
      cache.set(ip, { label, expiresAt });
      return label;
    })();

    pending.set(ip, promise);
    try {
      return await promise;
    } finally {
      pending.delete(ip);
    }
  }

  async function resolveLabels(ips) {
    const list = Array.isArray(ips) ? ips : [];
    return Promise.all(list.map((ip) => resolveLabel(ip)));
  }

  return { resolveLabel, resolveLabels, cache };
}
