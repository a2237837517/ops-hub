import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

export function isWechatPayConfigured(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  const required = [
    cfg.appId,
    cfg.mchId,
    cfg.apiV3Key,
    cfg.merchantSerialNo,
    cfg.merchantPrivateKey,
    cfg.notifyUrl,
    cfg.platformPublicKey,
  ];
  if (required.some((value) => !String(value || '').trim())) return false;
  return Buffer.byteLength(String(cfg.apiV3Key), 'utf8') === 32;
}

function apiBase(cfg) {
  return String(cfg.apiBase || 'https://api.mch.weixin.qq.com').replace(/\/+$/, '');
}

function signAuthorization(method, urlPath, body, cfg, timestamp, nonce) {
  const privateKey = crypto.createPrivateKey(String(cfg.merchantPrivateKey).replace(/\\n/g, '\n'));
  const message = `${method}\n${urlPath}\n${timestamp}\n${nonce}\n${body}\n`;
  const signature = crypto.createSign('RSA-SHA256').update(message, 'utf8').sign(privateKey, 'base64');
  return `WECHATPAY2-SHA256-RSA2048 mchid="${cfg.mchId}",nonce_str="${nonce}",signature="${signature}",timestamp="${timestamp}",serial_no="${cfg.merchantSerialNo}"`;
}

function requestJson(urlString, { method = 'GET', headers = {}, body = '', timeoutMs = 15000 } = {}) {
  const target = new URL(urlString);
  const lib = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          let json = {};
          try { json = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
          resolve({ status: res.statusCode || 0, json, raw });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('微信支付接口超时')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

export async function createWechatNativeOrder(cfg, { outTradeNo, description, amountCents }) {
  if (!isWechatPayConfigured(cfg)) {
    throw Object.assign(new Error('微信支付未配置完整'), { status: 503, code: 'WECHAT_NOT_CONFIGURED' });
  }
  const total = Math.round(Number(amountCents));
  if (!Number.isFinite(total) || total <= 0) throw new Error('微信支付金额必须大于 0');
  const urlPath = '/v3/pay/transactions/native';
  const bodyObj = {
    appid: String(cfg.appId).trim(),
    mchid: String(cfg.mchId).trim(),
    description: String(description || 'Ops Hub 订阅').slice(0, 120),
    out_trade_no: String(outTradeNo),
    notify_url: String(cfg.notifyUrl).trim(),
    amount: { total, currency: 'CNY' },
  };
  const body = JSON.stringify(bodyObj);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString('hex');
  const headers = {
    Authorization: signAuthorization('POST', urlPath, body, cfg, timestamp, nonce),
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'User-Agent': 'ops-accounts/0.1.0',
  };
  const response = await requestJson(`${apiBase(cfg)}${urlPath}`, { method: 'POST', headers, body });
  if (response.status < 200 || response.status >= 300 || !response.json.code_url) {
    const message = response.json?.message || response.json?.code || `HTTP ${response.status}`;
    throw Object.assign(new Error(`微信支付下单失败: ${message}`), {
      status: 502,
      code: 'WECHAT_CREATE_FAILED',
      detail: response.json || response.raw,
    });
  }
  return {
    codeUrl: String(response.json.code_url),
    prepayId: response.json.prepay_id || '',
  };
}

export async function queryWechatOrder(cfg, outTradeNo) {
  if (!isWechatPayConfigured(cfg)) {
    throw Object.assign(new Error('微信支付未配置完整'), { status: 503, code: 'WECHAT_NOT_CONFIGURED' });
  }
  const mchid = String(cfg.mchId).trim();
  const urlPath = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}?mchid=${encodeURIComponent(mchid)}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString('hex');
  const headers = {
    Authorization: signAuthorization('GET', urlPath, '', cfg, timestamp, nonce),
    Accept: 'application/json',
    'User-Agent': 'ops-accounts/0.1.0',
  };
  const response = await requestJson(`${apiBase(cfg)}${urlPath}`, { method: 'GET', headers });
  if (response.status < 200 || response.status >= 300) {
    const message = response.json?.message || response.json?.code || `HTTP ${response.status}`;
    throw Object.assign(new Error(`微信支付查询失败: ${message}`), { status: 502, code: 'WECHAT_QUERY_FAILED' });
  }
  return response.json || {};
}

export function verifyWechatNotify(cfg, headers, rawBody) {
  if (!isWechatPayConfigured(cfg)) throw new Error('微信支付未配置');
  const timestamp = String(headers['wechatpay-timestamp'] || '').trim();
  const nonce = String(headers['wechatpay-nonce'] || '').trim();
  const signature = String(headers['wechatpay-signature'] || '').trim();
  const serial = String(headers['wechatpay-serial'] || '').trim();
  if (!timestamp || !nonce || !signature) throw new Error('缺少微信支付签名头');
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) {
    throw new Error('微信支付回调时间戳过期');
  }
  if (cfg.platformSerialNo && serial && serial.toLowerCase() !== String(cfg.platformSerialNo).toLowerCase()) {
    throw new Error('微信支付平台证书序列号不匹配');
  }
  const pem = String(cfg.platformPublicKey).replace(/\\n/g, '\n');
  const publicKey = pem.includes('BEGIN CERTIFICATE')
    ? new crypto.X509Certificate(pem).publicKey
    : crypto.createPublicKey(pem);
  const message = `${timestamp}\n${nonce}\n${rawBody}\n`;
  const ok = crypto.createVerify('RSA-SHA256').update(message, 'utf8').verify(publicKey, signature, 'base64');
  if (!ok) throw new Error('微信支付回调签名无效');
  return true;
}

export function decryptWechatResource(resource, apiV3Key) {
  if (!resource || !resource.ciphertext || !resource.nonce) throw new Error('回调 resource 不完整');
  const key = Buffer.from(String(apiV3Key), 'utf8');
  if (key.length !== 32) throw new Error('apiV3Key 长度必须为 32 字节');
  const ciphertext = Buffer.from(String(resource.ciphertext), 'base64');
  if (ciphertext.length <= 16) throw new Error('回调密文长度异常');
  const authTag = ciphertext.subarray(ciphertext.length - 16);
  const data = ciphertext.subarray(0, ciphertext.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(String(resource.nonce), 'utf8'));
  decipher.setAuthTag(authTag);
  const aad = String(resource.associated_data || '');
  if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
  const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}
