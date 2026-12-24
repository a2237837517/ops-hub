export function shorten(value, max = 40) {
  const text = String(value || '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function shortOs(value) {
  let text = String(value || '').replace(/^(windows|linux)\s+/i, '');
  if (/windows/i.test(text)) text = text.replace(/\s+\d+(\.\d+)+.*$/, '');
  return shorten(text.trim(), 34);
}

export function formatUptime(seconds) {
  const s = Number(seconds) || 0;
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}天 ${h}小时`;
  if (h > 0) return `${h}小时 ${m}分`;
  return `${m}分`;
}

export function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatBytes(n) {
  const value = Number(n) || 0;
  if (value < 1024) return `${value}B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)}KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)}MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(1)}GB`;
}

export function collectClientIps(client) {
  const result = [];
  const seen = new Set();
  const push = (ip, label) => {
    const value = String(ip || '').split('/')[0].replace(/^::ffff:/, '');
    if (!value || seen.has(value)) return;
    seen.add(value);
    result.push({ ip: value, label: label || '' });
  };
  if (client?.primaryIp) push(client.primaryIp, '主 IP');
  if (client?.remoteAddress) push(client.remoteAddress, '连接 IP');
  const interfaces = client?.info?.network;
  if (Array.isArray(interfaces)) {
    for (const iface of interfaces) {
      for (const addr of iface.addrs || []) push(addr, iface.name || '网卡');
    }
  }
  return result;
}

export function isWindows(client) {
  return String(client?.os || '').toLowerCase().includes('windows');
}

export function joinRemote(dir, name, windows) {
  const sep = windows ? '\\' : '/';
  if (!dir) return name;
  return dir.endsWith('/') || dir.endsWith('\\') ? dir + name : dir + sep + name;
}

export function parentRemotePath(raw, windows) {
  if (!raw) return null;
  if (windows) {
    let p = String(raw).replace(/\//g, '\\').replace(/\\+$/, '');
    if (/^[A-Za-z]:$/.test(p)) return null;
    if (/^[A-Za-z]:\\/.test(p)) {
      const idx = p.lastIndexOf('\\');
      if (idx <= 2) return p.slice(0, 2) + '\\';
      return p.slice(0, idx);
    }
    if (p.startsWith('\\\\')) {
      const parts = p.replace(/^\\\\/, '').split('\\').filter(Boolean);
      if (parts.length <= 2) return null;
      parts.pop();
      return '\\\\' + parts.join('\\');
    }
    return null;
  }
  let p = String(raw).replace(/\/+$/, '');
  if (!p || p === '/') return null;
  const idx = p.lastIndexOf('/');
  if (idx <= 0) return '/';
  return p.slice(0, idx);
}

export function fileExtension(name) {
  const value = String(name || '').split(/[\\/]/).pop() || '';
  const idx = value.lastIndexOf('.');
  return idx >= 0 ? value.slice(idx + 1).toLowerCase() : '';
}

const PREVIEW_BLOCKED = new Set([
  'gz', 'tgz', 'zip', 'rar', '7z', 'bz2', 'xz', 'zst', 'tar',
  'exe', 'dll', 'so', 'bin', 'iso', 'img', 'jar', 'war', 'class',
  'db', 'sqlite', 'sqlite3', 'pdf', 'png', 'jpg', 'jpeg', 'gif',
  'webp', 'ico', 'bmp', 'mp3', 'mp4', 'avi', 'mov', 'wav', 'flac',
]);

export function isPreviewableFile(path) {
  return !PREVIEW_BLOCKED.has(fileExtension(path));
}

export function fileIcon(entry) {
  if (entry.dir) return '📁';
  const ext = fileExtension(entry.name);
  if (['gz', 'tgz', 'zip', 'rar', '7z', 'bz2', 'xz', 'zst', 'tar'].includes(ext)) return '📦';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp'].includes(ext)) return '🖼️';
  if (['exe', 'dll', 'so', 'bin', 'jar', 'war'].includes(ext)) return '⚙️';
  return '📄';
}

export function latencyClass(ms) {
  if (!Number.isFinite(ms)) return 'lat-bad';
  if (ms < 80) return 'lat-good';
  if (ms < 200) return 'lat-ok';
  if (ms < 500) return 'lat-warn';
  return 'lat-bad';
}

export const LIMIT_ORDER = ['maxConcurrentJobsPerClient', 'jobTimeoutMs', 'maxFileBytes'];

export function formatLimit(key, value, meta) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (n === -1 && meta.allowUnlimited) return '不限制';
  if (meta.unit === 'bytes') {
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(n % 1024 ** 3 ? 1 : 0)} GB`;
    if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
    return `${n} B`;
  }
  if (key === 'jobTimeoutMs') {
    const min = n / 60000;
    if (min >= 60) return `${(min / 60).toFixed(min % 60 ? 1 : 0)} 小时`;
    return `${min.toFixed(0)} 分钟`;
  }
  return `${n} ${meta.unit || ''}`.trim();
}
