import crypto from 'node:crypto';

export const REWARD_DEFAULT_INSTRUCTION = '请使用微信扫描下方收款码，并在微信付款页面手动输入下方金额。';

export function parseDataUrlImage(value, { maxBytes = 1024 * 1024 } = {}) {
  const raw = String(value || '').trim();
  const matched = /^data:image\/(png|jpe?g|webp|gif);base64,([\s\S]+)$/i.exec(raw);
  if (!matched) {
    throw Object.assign(new Error('收款码图片必须是 PNG/JPG/WebP/GIF 图片'), { status: 400, code: 'INVALID_QR_IMAGE' });
  }
  const subtype = matched[1].toLowerCase().replace(/^jpg$/, 'jpeg');
  const mime = `image/${subtype}`;
  const base64 = matched[2].replace(/\s+/g, '');
  if (!base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw Object.assign(new Error('收款码图片编码非法'), { status: 400, code: 'INVALID_QR_IMAGE' });
  }
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length) {
    throw Object.assign(new Error('收款码图片为空'), { status: 400, code: 'INVALID_QR_IMAGE' });
  }
  if (buffer.length > maxBytes) {
    throw Object.assign(new Error(`收款码图片不能超过 ${Math.round(maxBytes / 1024 / 1024)} MB`), { status: 400, code: 'QR_IMAGE_TOO_LARGE' });
  }
  return { mime, buffer };
}

export function isRewardPayConfigured(cfg) {
  if (!cfg || typeof cfg !== 'object' || !cfg.enabled) return false;
  if (!String(cfg.callbackSecret || '').trim()) return false;
  try {
    parseDataUrlImage(cfg.qrImage);
    return true;
  } catch {
    return false;
  }
}

export function parseRewardCallbackAmount(payload = {}) {
  const centsRaw = payload.amount_cents ?? payload.amountCents ?? payload.total_fee ?? payload.totalFee;
  if (centsRaw !== undefined && centsRaw !== null && centsRaw !== '') {
    const cents = Number(centsRaw);
    if (Number.isFinite(cents) && Number.isInteger(cents) && cents > 0) return cents;
    throw Object.assign(new Error('amount_cents 金额非法'), { status: 400, code: 'INVALID_AMOUNT' });
  }
  const raw = payload.amount ?? payload.total_amount ?? payload.totalAmount;
  if (raw === undefined || raw === null || raw === '') {
    throw Object.assign(new Error('缺少回调金额（amount 或 amount_cents）'), { status: 400, code: 'AMOUNT_REQUIRED' });
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      throw Object.assign(new Error('回调金额非法'), { status: 400, code: 'INVALID_AMOUNT' });
    }
    return Math.round(raw * 100);
  }
  const text = String(raw).replace(/^[¥￥]/, '').replace(/,/g, '').trim();
  const matched = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!matched) {
    throw Object.assign(new Error('回调金额格式非法'), { status: 400, code: 'INVALID_AMOUNT' });
  }
  const cents = Number(matched[1]) * 100 + Number((matched[2] || '').padEnd(2, '0'));
  if (!Number.isFinite(cents) || cents <= 0) {
    throw Object.assign(new Error('回调金额必须大于 0'), { status: 400, code: 'INVALID_AMOUNT' });
  }
  return cents;
}

export function verifyRewardCallbackSignature(secret, rawBody, signatureHeader) {
  const key = String(secret || '').trim();
  if (!key) {
    throw Object.assign(new Error('微信打赏码收款未配置签名密钥'), { status: 503, code: 'REWARD_NOT_CONFIGURED' });
  }
  const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  const expected = `sha256=${crypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(raw).digest('hex')}`;
  const provided = String(signatureHeader || '').trim();
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(provided, 'utf8');
  if (!provided || left.length !== right.length || !crypto.timingSafeEqual(left, right)) {
    throw Object.assign(new Error('回调签名校验失败'), { status: 401, code: 'INVALID_CALLBACK_SIGNATURE' });
  }
  return true;
}

export function formatCents(cents) {
  const n = Math.max(0, Math.round(Number(cents) || 0));
  return `¥${(n / 100).toFixed(2)}`;
}
