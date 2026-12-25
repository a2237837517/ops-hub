import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8788,
  dataDir: './data',
  frontendDir: path.resolve(__dirname, '../frontend'),
  publicBasePath: '',
  cookieSecure: false,
  auth: {
    issuer: 'ops-accounts',
    audience: 'ops-hub',
    sessionTtlSec: 7 * 24 * 60 * 60,
    tokenTtlSec: 60 * 60,
    enrollmentTtlSec: 24 * 60 * 60,
    mcpCapabilityTtlSec: 300,
  },
  mcpGateway: {
    enabled: true,
    upstreamScheme: 'https',
    upstreamDomain: '',
    upstreamIp: '',
    upstreamPort: 443,
    upstreamPath: '/mcp',
    publicUrl: '',
    keyTtlSec: 0,
  },
  registration: {
    enabled: false,
    codeTtlSec: 600,
    resendCooldownSec: 60,
    maxCodesPerHour: 5,
  },
  email: {
    enabled: false,
    host: '',
    port: 465,
    secure: true,
    requireTls: false,
    user: '',
    password: '',
    from: '',
    fromName: 'Ops Hub',
  },
  wechatPay: {
    enabled: false,
    appId: '',
    mchId: '',
    apiV3Key: '',
    merchantSerialNo: '',
    merchantPrivateKey: '',
    platformSerialNo: '',
    platformPublicKey: '',
    notifyUrl: '',
    apiBase: 'https://api.mch.weixin.qq.com',
  },
  rewardPay: {
    enabled: false,
    qrImage: '',
    callbackSecret: '',
    instruction: '请使用微信扫描下方收款码，并在微信付款页面手动输入下方金额。',
    minOffsetCents: 1,
    maxOffsetCents: 99,
  },
  trial: {
    days: 7,
    planId: 'basic',
  },
  core: {
    // 真实上游地址仅服务端使用；客户侧统一通过 publicBaseUrl 派生的 /accounts 入口访问
    agentUrl: 'wss://mcp.example.com/agent',
    opsUiUrl: 'https://mcp.example.com/ops/',
    downloadsUrl: 'https://mcp.example.com/downloads/',
    adminToken: '',
    agentPackageUrl: '',
    packageSourceDir: '',
    publicBaseUrl: '',
    publicAgentUrl: '',
    publicDownloadsUrl: '',
  },
  bootstrapAdmin: {
    username: 'admin',
    password: '',
    displayName: '平台管理员',
  },
};

function deepMerge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return override === undefined ? base : override;
  }
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      out[key] = deepMerge(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function loadConfig(explicitPath) {
  const configPath = explicitPath || process.env.ACCOUNTS_CONFIG || path.resolve(__dirname, '../config.json');
  const abs = path.resolve(configPath);
  let raw = {};
  if (fs.existsSync(abs)) {
    raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
  }
  const config = deepMerge(DEFAULTS, raw);
  config.__file = abs;
  config.__baseDir = path.dirname(abs);
  const resolvePath = (value) => (path.isAbsolute(value) ? value : path.resolve(config.__baseDir, value));
  config.dataDir = resolvePath(config.dataDir);
  config.frontendDir = resolvePath(config.frontendDir);
  config.host = String(config.host || '127.0.0.1');
  config.port = Number(config.port);
  if (!Number.isInteger(config.port) || config.port <= 0 || config.port > 65535) {
    throw new Error(`accounts.port 非法: ${config.port}`);
  }
  for (const key of ['sessionTtlSec', 'tokenTtlSec', 'enrollmentTtlSec', 'mcpCapabilityTtlSec']) {
    config.auth[key] = Number(config.auth[key]);
    if (!Number.isFinite(config.auth[key]) || config.auth[key] < 30) {
      throw new Error(`auth.${key} 非法`);
    }
  }
  config.trial.days = Math.max(0, Number(config.trial.days) || 0);
  config.__colors = {
    keysDir: path.join(config.dataDir, 'keys'),
    accountsFile: path.join(config.dataDir, 'accounts.json'),
    auditFile: path.join(config.dataDir, 'audit.jsonl'),
  };
  return config;
}
