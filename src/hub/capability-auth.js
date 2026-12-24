import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// 核心能力目录：accounts 模块可以读取/展示，但核心只认这里的 ID。
export const CORE_CAPABILITIES = [
  { id: 'client.list', name: '查看我的客户端', description: '列出自己名下的客户端' },
  { id: 'client.info', name: '查看客户端信息', description: '系统信息、延时、审计等只读信息' },
  { id: 'client.manage', name: '管理我的客户端', description: '重命名、删除、升级自己的客户端' },
  { id: 'agent.install', name: '安装新客户端', description: '生成安装注册凭证并绑定到本人' },
  { id: 'terminal.exec', name: '远程执行命令', description: '在客户端执行命令' },
  { id: 'terminal.session', name: '持久 shell 会话', description: '同一会话保留 cd 和环境变量' },
  { id: 'file.read', name: '读取文件', description: '列目录、读文件、tail、搜索' },
  { id: 'file.write', name: '写入/删除文件', description: '写文件、删除文件' },
  { id: 'file.transfer', name: '上传下载文件', description: '分块上传、下载文件' },
  { id: 'job.manage', name: '任务管理', description: '查看、读取输出、取消任务' },
  { id: 'mcp.invoke', name: 'MCP 接口调用', description: '通过 MCP 协议调用远程运维工具' },
  { id: 'orchestration.run', name: '编排与批量执行', description: '批量/多客户端编排能力（预留）' },
  { id: 'proxy.manage', name: '代理与隧道', description: '代理管理、端口转发、隧道（预留）' },
];

function b64urlDecode(value) {
  const pad = value.length % 4 === 0 ? '' : '='.repeat(4 - (value.length % 4));
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

function normalizeCapabilities(raw) {
  const out = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && item) out[item] = null;
    }
    return out;
  }
  if (raw && typeof raw === 'object') {
    for (const [cap, value] of Object.entries(raw)) {
      if (!cap) continue;
      if (value === true || value === null || value === undefined) {
        out[cap] = null;
      } else if (typeof value === 'number') {
        out[cap] = value;
      } else if (typeof value === 'object') {
        out[cap] = Number.isFinite(Number(value.exp)) ? Number(value.exp) : null;
      }
    }
  }
  return out;
}

export function createCapabilityAuth(config, logger) {
  const opts = config.accounts || {};
  const enabled = Boolean(opts.enabled);
  let publicKey = null;
  let loadError = null;
  if (enabled) {
    try {
      let pem = '';
      if (opts.publicKey) {
        pem = String(opts.publicKey).replace(/\\n/g, '\n');
      } else if (opts.publicKeyFile) {
        pem = fs.readFileSync(opts.publicKeyFile, 'utf8');
      }
      if (!pem.trim()) throw new Error('accounts.publicKey/publicKeyFile 未配置');
      publicKey = crypto.createPublicKey(pem);
    } catch (error) {
      loadError = error;
      logger?.warn?.(`accounts 能力凭证公钥加载失败，仅保留管理员 Token 登录: ${error.message}`);
    }
  }
  const issuer = String(opts.issuer || 'ops-accounts');
  const audience = String(opts.audience || 'ops-hub');
  const clockSkewSec = Math.max(0, Number(opts.clockSkewSec ?? 60));

  function verifyCompact(token, expectedType) {
    if (!enabled || !publicKey) return null;
    const raw = String(token || '').trim();
    const parts = raw.split('.');
    if (parts.length !== 3) return null;
    try {
      const header = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
      if (!header || header.alg !== 'EdDSA') return null;
      const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
      const signature = b64urlDecode(parts[2]);
      const ok = crypto.verify(null, signingInput, publicKey, signature);
      if (!ok) return null;
      const payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
      if (!payload || typeof payload !== 'object') return null;
      if (expectedType && payload.typ !== expectedType) return null;
      if (payload.iss !== issuer) return null;
      const aud = payload.aud;
      const audOk = Array.isArray(aud) ? aud.includes(audience) : aud === audience;
      if (!audOk) return null;
      const now = Math.floor(Date.now() / 1000);
      if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) < now - clockSkewSec) return null;
      if (payload.nbf !== undefined && Number(payload.nbf) > now + clockSkewSec) return null;
      if (payload.iat !== undefined && Number(payload.iat) > now + clockSkewSec + 5) return null;
      return payload;
    } catch {
      return null;
    }
  }

  function verifyCapabilityToken(token) {
    const claims = verifyCompact(token, 'capability');
    if (!claims) return null;
    const userId = String(claims.sub || claims.userId || '').trim();
    const ownerId = String(claims.ownerId ?? userId).trim();
    if (!userId || !ownerId) return null;
    return {
      ...claims,
      sub: userId,
      ownerId,
      capabilities: normalizeCapabilities(claims.capabilities),
      limits: claims.limits && typeof claims.limits === 'object' ? claims.limits : {},
    };
  }

  function verifyEnrollmentToken(token) {
    const claims = verifyCompact(token, 'enrollment');
    if (!claims) return null;
    const ownerId = String(claims.ownerId || '').trim();
    if (!ownerId) return null;
    return {
      ...claims,
      ownerId,
      jti: String(claims.jti || '').trim(),
      maxClients: Number.isFinite(Number(claims.maxClients)) ? Number(claims.maxClients) : null,
    };
  }

  function principalFromClaims(claims) {
    return {
      type: 'user',
      isAdmin: false,
      userId: claims.sub,
      ownerId: claims.ownerId,
      capabilities: claims.capabilities || {},
      limits: claims.limits || {},
      exp: Number(claims.exp) || null,
      plan: claims.plan || '',
      jti: claims.jti || '',
    };
  }

  function hasCapability(principal, capability, nowMs = Date.now()) {
    if (!principal) return false;
    if (principal.isAdmin) return true;
    const caps = principal.capabilities || {};
    if (!Object.prototype.hasOwnProperty.call(caps, capability)) return false;
    const exp = caps[capability];
    if (exp !== null && exp !== undefined) {
      if (!Number.isFinite(Number(exp)) || Number(exp) * 1000 <= nowMs) return false;
    }
    if (principal.exp && principal.exp * 1000 <= nowMs) return false;
    return true;
  }

  function publicPrincipal(principal) {
    if (!principal) return null;
    if (principal.isAdmin) {
      return {
        type: 'admin',
        isAdmin: true,
        userId: null,
        ownerId: null,
        capabilities: ['*'],
        limits: {},
        exp: null,
      };
    }
    return {
      type: principal.type,
      isAdmin: false,
      userId: principal.userId,
      ownerId: principal.ownerId,
      capabilities: Object.keys(principal.capabilities || {}).sort(),
      capabilityExpiries: principal.capabilities || {},
      limits: principal.limits || {},
      exp: principal.exp,
      plan: principal.plan || '',
    };
  }

  return {
    enabled: Boolean(enabled && publicKey),
    configured: enabled,
    loadError,
    verifyCapabilityToken,
    verifyEnrollmentToken,
    principalFromClaims,
    hasCapability,
    publicPrincipal,
    capabilities: CORE_CAPABILITIES,
  };
}
