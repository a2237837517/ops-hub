import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function randomId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const N = 16384;
  const r = 8;
  const p = 1;
  const derived = crypto.scryptSync(String(password), salt, 32, { N, r, p }).toString('hex');
  return `scrypt$${N}$${r}$${p}$${salt}$${derived}`;
}

export function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = parts[4];
    const expected = Buffer.from(parts[5], 'hex');
    const actual = crypto.scryptSync(String(password), salt, expected.length, { N, r, p });
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

export function signCompactToken(payload, privateKey) {
  const header = { alg: 'EdDSA', typ: 'JWT' };
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const data = `${h}.${p}`;
  const sig = crypto.sign(null, Buffer.from(data, 'utf8'), privateKey).toString('base64url');
  return `${data}.${sig}`;
}

export function verifyCompactToken(token, publicKey) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (header?.alg !== 'EdDSA') return null;
    const ok = crypto.verify(
      null,
      Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
      publicKey,
      Buffer.from(parts[2], 'base64url'),
    );
    if (!ok) return null;
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function loadOrCreateKeys(keysDir) {
  fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  const privatePath = path.join(keysDir, 'private.pem');
  const publicPath = path.join(keysDir, 'public.pem');
  if (!fs.existsSync(privatePath) || !fs.existsSync(publicPath)) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
    fs.writeFileSync(privatePath, privPem, { mode: 0o600 });
    fs.writeFileSync(publicPath, pubPem, { mode: 0o644 });
  }
  const privateKey = crypto.createPrivateKey(fs.readFileSync(privatePath, 'utf8'));
  const publicKeyPem = fs.readFileSync(publicPath, 'utf8');
  return {
    privateKey,
    publicKey: crypto.createPublicKey(publicKeyPem),
    publicKeyPem,
    privatePath,
    publicPath,
  };
}

export function validateUsername(value) {
  const username = String(value || '').trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username) && username.length <= 200) {
    return username.toLowerCase();
  }
  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) {
    throw Object.assign(new Error('用户名需为 3-32 位字母、数字、点、下划线、连字符，或有效邮箱地址'), { status: 400 });
  }
  return username;
}

export function validatePassword(value) {
  const password = String(value || '');
  if (password.length < 8) {
    throw Object.assign(new Error('密码至少 8 位'), { status: 400 });
  }
  if (password.length > 128) {
    throw Object.assign(new Error('密码太长'), { status: 400 });
  }
  return password;
}

export function generateReadablePassword(length = 14) {
  const charset = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += charset[crypto.randomInt(0, charset.length)];
  }
  return out;
}
