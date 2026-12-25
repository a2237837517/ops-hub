import crypto from 'node:crypto';
import fs from 'node:fs';
import { sendMail, isEmailConfigured } from './mailer.js';
import {
  isWechatPayConfigured,
  createWechatNativeOrder,
  queryWechatOrder,
  verifyWechatNotify,
  decryptWechatResource,
} from './wechat-pay.js';
import {
  isRewardPayConfigured,
  parseDataUrlImage,
  parseRewardCallbackAmount,
  verifyRewardCallbackSignature,
  REWARD_DEFAULT_INSTRUCTION,
  formatCents,
} from './reward-pay.js';
import { CATALOG, CAPABILITY_IDS, BASIC_CAPS, formatDurationLabel } from './catalog.js';
import {
  hashPassword,
  verifyPassword,
  randomToken,
  randomId,
  sha256Hex,
  signCompactToken,
  validateUsername,
  validatePassword,
  generateReadablePassword,
} from './security.js';

const DAY = 24 * 60 * 60;
const HOUR = 60 * 60;
const MAX_DURATION_HOURS = 3650 * 24;
const WECHAT_PREPAY_REUSE_MS = 110 * 60 * 1000;
const REWARD_AMOUNT_HOLD_MS = 24 * 60 * 60 * 1000;
const CATALOG_IDS = CATALOG.map((item) => item.id);

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function nowIso() {
  return new Date().toISOString();
}

function apiError(status, message, code = '', extra = {}) {
  return Object.assign(new Error(message), { status, code, ...extra });
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

const SUBSCRIPTION_SOURCE_LABELS = {
  order: '订单支付',
  wechat: '微信支付',
  reward: '微信打赏码',
  redeem: '兑换码',
  admin: '管理员开通',
  adjust: '管理员调整',
  refund: '退款撤销',
  free: '免费套餐',
  trial: '免费试用',
};

function sourceLabel(source) {
  return SUBSCRIPTION_SOURCE_LABELS[source] || source || '其他';
}

function validateEmail(value) {
  const email = normalizeEmail(value);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
    throw apiError(400, '邮箱格式不正确');
  }
  return email;
}

function validateDurationHours(value, label = '时长') {
  const hours = Number(value);
  if (!Number.isFinite(hours) || !Number.isInteger(hours) || hours <= 0 || hours > MAX_DURATION_HOURS) {
    throw apiError(400, `${label}必须是 1-${MAX_DURATION_HOURS} 之间的整数小时`);
  }
  return hours;
}

function validatePriceCents(value) {
  const cents = Number(value);
  if (!Number.isFinite(cents) || cents < 0 || cents > 1_000_000_000) throw apiError(400, '价格非法');
  return Math.round(cents);
}

function planDurationHours(plan) {
  const hours = Number(plan?.durationHours);
  return Number.isFinite(hours) && hours > 0 ? Math.round(hours) : 24;
}

function orderDurationHours(order) {
  const hours = Number(order?.durationHours);
  if (Number.isFinite(hours) && hours > 0) return Math.round(hours);
  const days = Number(order?.days);
  return Number.isFinite(days) && days > 0 ? Math.max(1, Math.round(days * 24)) : 24;
}

function recordDurationHours(record) {
  const hours = Number(record?.hours ?? record?.durationHours);
  if (Number.isFinite(hours) && hours > 0) return Math.round(hours);
  const days = Number(record?.days);
  return Number.isFinite(days) && days > 0 ? Math.max(1, Math.round(days * 24)) : 24;
}

export class AccountsService {
  constructor({ config, store, keys, logger }) {
    this.config = config;
    this.store = store;
    this.keys = keys;
    this.logger = logger;
    this.emailCodes = new Map();
    this.emailRate = new Map();
  }

  get state() {
    return this.store.state;
  }

  // ---------- bootstrap ----------
  ensureBootstrapAdmin() {
    const hasUsers = Object.keys(this.state.users).length > 0;
    if (hasUsers) return;
    const boot = this.config.bootstrapAdmin || {};
    const username = String(boot.username || 'admin').trim() || 'admin';
    let password = String(boot.password || '');
    let generated = false;
    if (!password) {
      password = generateReadablePassword(18);
      generated = true;
    }
    const created = this.createUser(null, {
      username,
      password,
      role: 'admin',
      displayName: String(boot.displayName || '平台管理员'),
    });
    const user = created.user;
    if (generated) {
      const file = `${this.config.dataDir}/bootstrap-admin-password.txt`;
      try {
        fs.writeFileSync(file, `username=${user.username}\npassword=${password}\n`, { mode: 0o600 });
      } catch {
        // ignore
      }
      this.logger?.warn?.(`未配置 bootstrapAdmin.password，已生成初始管理员密码并写入 ${file}`);
    }
    return user;
  }

  // ---------- entitlement ----------
  capabilityMapForPlan(plan, expSec) {
    const caps = {};
    for (const cap of plan.capabilities || []) {
      if (CAPABILITY_IDS.has(cap)) caps[cap] = expSec ?? null;
    }
    return caps;
  }

  entitlementFor(user, now = nowSec()) {
    if (!user) return this.expiredEntitlement();
    if (user.role === 'admin') {
      const caps = {};
      for (const id of CATALOG_IDS) caps[id] = null;
      return {
        kind: 'admin',
        planId: 'admin',
        planName: '平台管理员',
        expiresAt: null,
        capabilities: caps,
        limits: {},
        isTrial: false,
      };
    }
    const sub = user.subscription;
    if (sub && Number(sub.expiresAt) > now) {
      const plan = this.state.plans[sub.planId];
      if (plan && plan.enabled !== false) {
        return {
          kind: 'paid',
          planId: plan.id,
          planName: plan.name,
          expiresAt: Number(sub.expiresAt),
          startsAt: Number(sub.startsAt) || now,
          capabilities: this.capabilityMapForPlan(plan, Number(sub.expiresAt)),
          limits: { ...(plan.limits || {}) },
          isTrial: false,
        };
      }
    }
    if (Number(user.trialEndsAt) > now) {
      const planId = user.trialPlanId || this.state.settings.trialPlanId || 'basic';
      const plan = this.state.plans[planId] || this.state.plans.basic;
      if (plan) {
        return {
          kind: 'trial',
          planId: plan.id,
          planName: `${plan.name}（试用）`,
          expiresAt: Number(user.trialEndsAt),
          startsAt: Number(user.trialStartedAt) || null,
          capabilities: this.capabilityMapForPlan(plan, Number(user.trialEndsAt)),
          limits: { ...(plan.limits || {}) },
          isTrial: true,
        };
      }
    }
    return this.expiredEntitlement();
  }

  expiredEntitlement() {
    return {
      kind: 'expired',
      planId: null,
      planName: '已过期',
      expiresAt: null,
      capabilities: {},
      limits: { maxClients: 0, maxConcurrentJobs: 0 },
      isTrial: false,
    };
  }

  hasCapabilityInEntitlement(entitlement, capability, now = nowSec()) {
    if (!entitlement || !entitlement.capabilities) return false;
    if (!Object.prototype.hasOwnProperty.call(entitlement.capabilities, capability)) return false;
    const exp = entitlement.capabilities[capability];
    if (exp !== null && exp !== undefined && Number(exp) <= now) return false;
    if (entitlement.expiresAt !== null && entitlement.expiresAt !== undefined && Number(entitlement.expiresAt) <= now) return false;
    return true;
  }

  entitlementPublic(user, now = nowSec()) {
    const ent = this.entitlementFor(user, now);
    const capabilityDetails = CATALOG.map((item) => ({
      ...item,
      enabled: this.hasCapabilityInEntitlement(ent, item.id, now),
      exp: ent.capabilities?.[item.id] ?? null,
    }));
    return {
      kind: ent.kind,
      active: ent.kind !== 'expired',
      isTrial: ent.isTrial,
      planId: ent.planId,
      planName: ent.planName,
      expiresAt: ent.expiresAt ? new Date(ent.expiresAt * 1000).toISOString() : null,
      expiresAtSec: ent.expiresAt,
      daysLeft: ent.expiresAt ? Math.max(0, Math.ceil((ent.expiresAt - now) / DAY)) : null,
      hoursLeft: ent.expiresAt ? Math.max(0, Math.ceil((ent.expiresAt - now) / HOUR)) : null,
      limits: ent.limits || {},
      capabilities: Object.keys(ent.capabilities || {}),
      capabilityDetails,
    };
  }

  // ---------- serialization ----------
  publicUser(user, { includeEntitlement = true } = {}) {
    if (!user) return null;
    const out = {
      id: user.id,
      username: user.username,
      email: user.email || '',
      displayName: user.displayName || user.username,
      role: user.role,
      status: user.status,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt || user.createdAt,
      trialPlanId: user.trialPlanId || null,
      trialEndsAt: user.trialEndsAt ? new Date(user.trialEndsAt * 1000).toISOString() : null,
      subscription: user.subscription
        ? {
            planId: user.subscription.planId,
            startsAt: new Date(user.subscription.startsAt * 1000).toISOString(),
            expiresAt: new Date(user.subscription.expiresAt * 1000).toISOString(),
            source: user.subscription.source || '',
            updatedAt: user.subscription.updatedAt || null,
          }
        : null,
    };
    if (includeEntitlement) out.entitlement = this.entitlementPublic(user);
    return out;
  }

  publicPlan(plan) {
    const durationHours = planDurationHours(plan);
    return {
      id: plan.id,
      name: plan.name,
      description: plan.description || '',
      capabilities: [...(plan.capabilities || [])],
      limits: { ...(plan.limits || {}) },
      durationHours,
      durationLabel: formatDurationLabel(durationHours),
      priceCents: Math.max(0, Math.round(Number(plan.priceCents) || 0)),
      enabled: plan.enabled !== false,
    };
  }

  publicPlans() {
    return Object.values(this.state.plans)
      .filter((plan) => plan.enabled !== false)
      .map((plan) => this.publicPlan(plan));
  }

  publicOrder(order) {
    const durationHours = orderDurationHours(order);
    return {
      id: order.id,
      userId: order.userId,
      username: order.username || '',
      planId: order.planId,
      planName: order.planName,
      durationId: order.durationId || `${durationHours}h`,
      durationLabel: formatDurationLabel(durationHours),
      durationHours,
      days: Math.round((durationHours / 24) * 100) / 100,
      amountCents: order.amountCents,
      baseAmountCents: order.baseAmountCents ?? order.amountCents,
      currency: order.currency || 'CNY',
      status: order.status,
      createdAt: order.createdAt,
      paidAt: order.paidAt || null,
      paidBy: order.paidBy || null,
      cancelledAt: order.cancelledAt || null,
      paymentMethod: order.paymentMethod || 'manual',
      wechatCodeUrl: order.wechatCodeUrl || '',
      wechatPrepayAt: order.wechatPrepayAt || null,
      transactionId: order.transactionId || null,
      paymentError: order.paymentError || null,
      note: order.note || '',
      refundedAt: order.refundedAt || null,
      refundedBy: order.refundedBy || null,
      refundNote: order.refundNote || '',
      refundAmountCents: order.refundAmountCents ?? null,
      refundDeductHours: order.refundDeductHours ?? null,
      refundDeductedHours: order.refundDeductedHours ?? null,
    };
  }

  publicCode(record) {
    const durationHours = recordDurationHours(record);
    return {
      id: record.id,
      codePrefix: record.codePrefix,
      planId: record.planId,
      hours: durationHours,
      days: Math.round((durationHours / 24) * 100) / 100,
      durationLabel: formatDurationLabel(durationHours),
      maxUses: record.maxUses,
      usedCount: record.usedCount,
      usedBy: record.usedBy || [],
      expiresAt: record.expiresAt ? new Date(record.expiresAt * 1000).toISOString() : null,
      createdAt: record.createdAt,
      createdBy: record.createdBy,
      note: record.note || '',
    };
  }

  // ---------- users ----------
  findUserByUsername(username) {
    const lower = String(username || '').trim().toLowerCase();
    if (!lower) return null;
    return Object.values(this.state.users).find((user) => String(user.username).toLowerCase() === lower) || null;
  }

  findUserByEmail(email) {
    const lower = normalizeEmail(email);
    if (!lower) return null;
    return Object.values(this.state.users).find((user) => normalizeEmail(user.email) === lower) || null;
  }

  getUser(id) {
    return this.state.users[id] || null;
  }

  createUser(admin, input = {}) {
    const email = input.email ? validateEmail(input.email) : '';
    if (email && this.findUserByEmail(email)) throw apiError(409, '邮箱已被使用');
    const username = validateUsername(String(input.username || '').trim() || email);
    if (this.findUserByUsername(username)) throw apiError(409, '用户名已存在');
    const role = input.role === 'admin' ? 'admin' : 'user';
    let password = String(input.password || '');
    if (!password) {
      if (input.autoGenerate) password = generateReadablePassword(14);
      else throw apiError(400, '密码不能为空');
    }
    validatePassword(password);
    const now = nowSec();
    const trialDays = input.trialDays !== undefined
      ? Math.max(0, Math.min(3650, Number(input.trialDays) || 0))
      : Math.max(0, Number(this.state.settings.trialDays) || 0);
    const trialPlanId = this.state.plans[this.state.settings.trialPlanId]
      ? this.state.settings.trialPlanId
      : 'basic';
    const user = {
      id: randomId('usr'),
      username,
      email,
      displayName: String(input.displayName || username).trim().slice(0, 80),
      passwordHash: hashPassword(password),
      role,
      status: 'active',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      trialPlanId,
      trialStartedAt: now,
      trialEndsAt: trialDays > 0 ? now + trialDays * DAY : now - 1,
      subscription: null,
    };
    this.state.users[user.id] = user;
    if (role !== 'admin' && trialDays > 0) {
      if (!this.state.subscriptionRecords) this.state.subscriptionRecords = {};
      const trialPlan = this.state.plans[trialPlanId] || this.state.plans.basic;
      const trialRecord = {
        id: randomId('sub'),
        userId: user.id,
        username: user.username,
        planId: trialPlan?.id || trialPlanId,
        planName: trialPlan?.name || trialPlanId,
        hours: Math.round(trialDays * 24),
        days: Math.round(trialDays * 100) / 100,
        durationLabel: formatDurationLabel(Math.round(trialDays * 24)),
        source: 'trial',
        sourceLabel: sourceLabel('trial'),
        orderId: null,
        codeId: null,
        actorId: admin?.id || null,
        actorType: admin ? 'admin' : 'system',
        note: '新用户免费试用',
        beforeExpiresAt: null,
        afterExpiresAt: user.trialEndsAt,
        startsAt: user.trialStartedAt,
        createdAt: new Date(now * 1000).toISOString(),
      };
      this.state.subscriptionRecords[trialRecord.id] = trialRecord;
    }
    this.store.save();
    if (admin) this.store.audit('admin.user.create', { actorId: admin.id, userId: user.id, username, role });
    else this.store.audit('user.bootstrap', { userId: user.id, username, role });
    return { user, initialPassword: input.password ? '' : password };
  }

  authenticate(identifier, password) {
    const text = String(identifier || '').trim();
    const user = this.findUserByUsername(text) || this.findUserByEmail(text);
    if (!user) return null;
    if (!verifyPassword(password, user.passwordHash)) return null;
    if (user.status !== 'active') {
      throw apiError(403, '账号已被封禁，请联系管理员', 'USER_DISABLED');
    }
    return user;
  }

  // ---------- registration with email code ----------
  getPublicAuthConfig() {
    return {
      registrationEnabled: Boolean(this.state.settings.registration?.enabled),
      emailConfigured: isEmailConfigured(this.state.settings.email),
      wechatPayConfigured: isWechatPayConfigured(this.state.settings.wechatPay),
      rewardPayConfigured: isRewardPayConfigured(this.state.settings.rewardPay),
      trialDays: Number(this.state.settings.trialDays) || 0,
    };
  }

  async requestRegisterCode(emailInput, ip = '') {
    const reg = this.state.settings.registration || {};
    if (!reg.enabled) throw apiError(403, '注册功能未开启', 'REGISTRATION_DISABLED');
    const email = validateEmail(emailInput);
    if (this.findUserByEmail(email)) throw apiError(409, '该邮箱已注册');
    if (!isEmailConfigured(this.state.settings.email)) {
      throw apiError(503, '管理员尚未配置邮件服务', 'EMAIL_NOT_CONFIGURED');
    }
    const now = Date.now();
    const cooldown = Math.max(10, Number(reg.resendCooldownSec) || 60);
    const maxPerHour = Math.max(1, Number(reg.maxCodesPerHour) || 5);
    const history = (this.emailRate.get(email) || []).filter((ts) => now - ts < 3600_000);
    const last = history[history.length - 1] || 0;
    if (last && now - last < cooldown * 1000) {
      const wait = Math.ceil((cooldown * 1000 - (now - last)) / 1000);
      throw apiError(429, `请 ${wait} 秒后再发送`, 'RATE_LIMITED');
    }
    if (history.length >= maxPerHour) {
      throw apiError(429, '该邮箱发送验证码次数过多，请稍后再试', 'RATE_LIMITED');
    }
    const ttl = Math.max(60, Math.min(3600, Number(reg.codeTtlSec) || 600));
    const code = String(crypto.randomInt(100000, 1000000));
    const key = `register:${email}`;
    this.emailCodes.set(key, {
      codeHash: sha256Hex(`${code}:${email}`),
      expiresAt: nowSec() + ttl,
      attempts: 0,
      sentAt: now,
      ip,
    });
    history.push(now);
    this.emailRate.set(email, history);
    const minutes = Math.max(1, Math.ceil(ttl / 60));
    try {
      await sendMail(this.state.settings.email, {
        to: email,
        subject: `注册验证码：${code}`,
        text: `你的注册验证码是：${code}\n${minutes} 分钟内有效，请不要转发给他人。`,
        html: `<p>你的注册验证码是：</p><p style="font-size:26px;font-weight:700;letter-spacing:4px">${code}</p><p>${minutes} 分钟内有效，请不要转发给他人。</p>`,
      });
    } catch (error) {
      this.emailCodes.delete(key);
      throw apiError(502, `发送验证码失败: ${error.message}`, 'EMAIL_SEND_FAILED');
    }
    this.store.audit('auth.register_code_sent', { email, ip });
    return { expiresInSec: ttl, cooldownSec: cooldown };
  }

  verifyRegisterCode(emailInput, codeInput) {
    const email = validateEmail(emailInput);
    const key = `register:${email}`;
    const record = this.emailCodes.get(key);
    if (!record) throw apiError(400, '请先获取邮箱验证码', 'CODE_REQUIRED');
    if (Number(record.expiresAt) <= nowSec()) {
      this.emailCodes.delete(key);
      throw apiError(400, '验证码已过期，请重新获取', 'CODE_EXPIRED');
    }
    if (record.attempts >= 6) {
      this.emailCodes.delete(key);
      throw apiError(429, '验证码尝试次数过多，请重新获取', 'CODE_TOO_MANY_ATTEMPTS');
    }
    record.attempts += 1;
    const code = String(codeInput || '').trim();
    if (!/^\d{6}$/.test(code) || sha256Hex(`${code}:${email}`) !== record.codeHash) {
      throw apiError(400, '邮箱验证码错误', 'CODE_INVALID');
    }
    this.emailCodes.delete(key);
    return email;
  }

  registerUser(input = {}) {
    const reg = this.state.settings.registration || {};
    if (!reg.enabled) throw apiError(403, '注册功能未开启', 'REGISTRATION_DISABLED');
    const email = validateEmail(input.email);
    if (this.findUserByEmail(email)) throw apiError(409, '该邮箱已注册');
    // 自助注册统一使用邮箱作为用户名，不再单独设置用户名。
    const username = validateUsername(email);
    if (this.findUserByUsername(username)) throw apiError(409, '该邮箱已注册');
    validatePassword(input.password);
    if (input.confirmPassword !== undefined && String(input.confirmPassword) !== String(input.password || '')) {
      throw apiError(400, '两次输入的密码不一致', 'PASSWORD_MISMATCH');
    }
    this.verifyRegisterCode(email, input.code);
    const created = this.createUser(null, {
      username,
      email,
      password: input.password,
      displayName: input.displayName || username,
      role: 'user',
    });
    this.store.audit('auth.register', { userId: created.user.id, username, email });
    return created.user;
  }

  updateUser(admin, userId, patch = {}) {
    const user = this.getUser(userId);
    if (!user) throw apiError(404, '用户不存在');
    if (patch.username !== undefined) {
      const username = validateUsername(patch.username);
      const existing = this.findUserByUsername(username);
      if (existing && existing.id !== userId) throw apiError(409, '用户名已存在');
      user.username = username;
    }
    if (patch.displayName !== undefined) {
      user.displayName = String(patch.displayName || user.username).trim().slice(0, 80);
    }
    if (patch.email !== undefined) {
      const email = patch.email ? validateEmail(patch.email) : '';
      const existing = email ? this.findUserByEmail(email) : null;
      if (existing && existing.id !== user.id) throw apiError(409, '邮箱已被使用');
      user.email = email;
    }
    if (patch.role !== undefined) {
      if (!['admin', 'user'].includes(patch.role)) throw apiError(400, '角色非法');
      if (user.id === admin.id && patch.role !== 'admin') throw apiError(400, '不能取消自己的管理员角色');
      user.role = patch.role;
    }
    if (patch.status !== undefined) {
      if (!['active', 'disabled'].includes(patch.status)) throw apiError(400, '状态非法');
      if (user.id === admin.id && patch.status !== 'active') throw apiError(400, '不能禁用自己');
      user.status = patch.status;
      if (patch.status === 'disabled') this.deleteUserSessions(user.id);
    }
    user.updatedAt = nowIso();
    this.store.save();
    this.store.audit('admin.user.update', { actorId: admin.id, userId, patch: Object.keys(patch) });
    return user;
  }

  setPassword(admin, userId, password) {
    const user = this.getUser(userId);
    if (!user) throw apiError(404, '用户不存在');
    validatePassword(password);
    user.passwordHash = hashPassword(password);
    user.updatedAt = nowIso();
    this.deleteUserSessions(user.id);
    this.store.save();
    this.store.audit('admin.user.reset_password', { actorId: admin?.id || null, userId });
    return user;
  }

  changeOwnPassword(user, currentPassword, nextPassword) {
    if (!verifyPassword(currentPassword, user.passwordHash)) throw apiError(400, '当前密码错误');
    validatePassword(nextPassword);
    user.passwordHash = hashPassword(nextPassword);
    user.updatedAt = nowIso();
    this.deleteUserSessions(user.id);
    this.store.save();
    this.store.audit('user.change_password', { userId: user.id });
    return user;
  }

  listUsers() {
    return Object.values(this.state.users)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((user) => this.publicUser(user));
  }

  // ---------- sessions ----------
  createSession(user, meta = {}) {
    const now = nowSec();
    const ttl = Number(this.state.settings.sessionTtlSec) || this.config.auth.sessionTtlSec;
    const token = randomToken(32);
    const expiresAt = now + ttl;
    this.state.sessions[sha256Hex(token)] = {
      userId: user.id,
      createdAt: now,
      expiresAt,
      ip: String(meta.ip || '').slice(0, 100),
      ua: String(meta.ua || '').slice(0, 300),
    };
    this.store.cleanupSessions(now);
    this.store.save();
    return { token, expiresAt, expiresAtIso: new Date(expiresAt * 1000).toISOString() };
  }

  resolveSession(token) {
    if (!token) return null;
    const hash = sha256Hex(token);
    const session = this.state.sessions[hash];
    if (!session) return null;
    const now = nowSec();
    if (Number(session.expiresAt) <= now) {
      delete this.state.sessions[hash];
      this.store.save();
      return null;
    }
    const user = this.getUser(session.userId);
    if (!user || user.status !== 'active') return null;
    return { user, session, tokenHash: hash };
  }

  deleteSession(token) {
    if (!token) return;
    const hash = sha256Hex(token);
    if (this.state.sessions[hash]) {
      delete this.state.sessions[hash];
      this.store.save();
    }
  }

  deleteUserSessions(userId) {
    let changed = false;
    for (const [hash, session] of Object.entries(this.state.sessions)) {
      if (session.userId === userId) {
        delete this.state.sessions[hash];
        changed = true;
      }
    }
    if (changed) this.store.save();
  }

  // ---------- token contracts ----------
  issueCapabilityToken(user, options = {}) {
    const now = nowSec();
    const ent = this.entitlementFor(user, now);
    const overrideTtl = Number(options.ttlSec);
    const ttl = overrideTtl > 0
      ? overrideTtl
      : (Number(this.state.settings.tokenTtlSec) || this.config.auth.tokenTtlSec);
    let exp = now + ttl;
    if (ent.expiresAt !== null && ent.expiresAt !== undefined) exp = Math.min(exp, Number(ent.expiresAt));
    let capabilities = ent.capabilities;
    let limits = ent.limits;
    let kind = ent.kind;
    if (exp <= now) {
      exp = now + 60;
      capabilities = {};
      limits = {};
      kind = 'expired';
    } else if (kind === 'admin') {
      limits = {};
    }
    const payload = {
      typ: 'capability',
      iss: this.config.auth.issuer,
      aud: this.config.auth.audience,
      sub: user.id,
      ownerId: user.id,
      plan: ent.planId || '',
      capabilities,
      limits,
      iat: now,
      exp,
      jti: randomId('cap'),
    };
    const token = signCompactToken(payload, this.keys.privateKey);
    if (!options.silent) this.store.audit('token.issue', { userId: user.id, kind, exp });
    return {
      token,
      expiresAt: new Date(exp * 1000).toISOString(),
      expiresAtSec: exp,
      entitlement: this.entitlementPublic(user, now),
    };
  }

  issueEnrollmentToken(user) {
    const now = nowSec();
    const ent = this.entitlementFor(user, now);
    if (!this.hasCapabilityInEntitlement(ent, 'agent.install', now)) {
      throw apiError(403, '当前账号未开通安装客户端能力', 'CAPABILITY_REQUIRED');
    }
    const ttl = Number(this.state.settings.enrollmentTtlSec) || this.config.auth.enrollmentTtlSec;
    let exp = now + ttl;
    if (ent.expiresAt !== null && ent.expiresAt !== undefined) exp = Math.min(exp, Number(ent.expiresAt));
    if (exp <= now) throw apiError(403, '当前订阅已过期', 'SUBSCRIPTION_EXPIRED');
    let maxClients = null;
    if (user.role !== 'admin') {
      const limit = Number(ent.limits?.maxClients);
      maxClients = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 1;
      if (maxClients <= 0) throw apiError(403, '当前套餐客户端数量为 0', 'CLIENT_LIMIT');
    }
    const payload = {
      typ: 'enrollment',
      iss: this.config.auth.issuer,
      aud: this.config.auth.audience,
      sub: user.id,
      ownerId: user.id,
      ...(maxClients !== null ? { maxClients } : {}),
      iat: now,
      exp,
      jti: randomId('enr'),
    };
    const token = signCompactToken(payload, this.keys.privateKey);
    this.store.audit('enrollment_token.issue', { userId: user.id, exp, maxClients });
    return {
      token,
      expiresAt: new Date(exp * 1000).toISOString(),
      expiresAtSec: exp,
      maxClients,
      ownerId: user.id,
    };
  }

  // ---------- MCP keys / gateway ----------
  getMcpGatewaySettings() {
    const mg = this.state.settings.mcpGateway || {};
    return {
      enabled: mg.enabled !== false,
      upstreamScheme: mg.upstreamScheme === 'http' ? 'http' : 'https',
      upstreamDomain: String(mg.upstreamDomain || ''),
      upstreamIp: String(mg.upstreamIp || ''),
      upstreamPort: Number(mg.upstreamPort) || 443,
      upstreamPath: String(mg.upstreamPath || '/mcp'),
      publicUrl: String(mg.publicUrl || ''),
      keyTtlSec: Number(mg.keyTtlSec) || 0,
    };
  }

  publicMcpKey(record, now = nowSec()) {
    return {
      id: record.id,
      keyPrefix: record.keyPrefix,
      label: record.label || '',
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt || null,
      expiresAt: record.expiresAt ? new Date(record.expiresAt * 1000).toISOString() : null,
      revokedAt: record.revokedAt || null,
      active: !record.revokedAt && (!record.expiresAt || Number(record.expiresAt) > now),
    };
  }

  listMcpKeys(user) {
    return Object.values(this.state.mcpKeys || {})
      .filter((item) => item.userId === user.id)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((item) => this.publicMcpKey(item));
  }

  createMcpKey(user, label = '') {
    const now = nowSec();
    const ent = this.entitlementFor(user, now);
    if (!this.hasCapabilityInEntitlement(ent, 'mcp.invoke', now)) {
      throw apiError(403, '当前账号未开通 MCP 接口调用能力', 'CAPABILITY_REQUIRED');
    }
    const cfg = this.getMcpGatewaySettings();
    const raw = `opsmcp_${randomToken(32)}`;
    const record = {
      id: randomId('mcpkey'),
      userId: user.id,
      keyHash: sha256Hex(raw),
      keyPrefix: raw.slice(0, 14),
      label: String(label || '').slice(0, 60),
      createdAt: nowIso(),
      lastUsedAt: null,
      expiresAt: cfg.keyTtlSec > 0 ? now + cfg.keyTtlSec : null,
      revokedAt: null,
    };
    if (!this.state.mcpKeys) this.state.mcpKeys = {};
    this.state.mcpKeys[record.id] = record;
    this.store.save();
    this.store.audit('mcp_key.create', { userId: user.id, keyId: record.id, expiresAt: record.expiresAt });
    return { key: raw, record: this.publicMcpKey(record, now) };
  }

  revokeMcpKey(user, keyId) {
    const record = this.state.mcpKeys?.[keyId];
    if (!record || record.userId !== user.id) throw apiError(404, 'MCP Key 不存在');
    if (!record.revokedAt) {
      record.revokedAt = nowIso();
      this.store.save();
      this.store.audit('mcp_key.revoke', { userId: user.id, keyId: record.id });
    }
    return this.publicMcpKey(record);
  }

  authenticateMcpKey(rawKey) {
    const raw = String(rawKey || '').trim();
    if (!raw) throw apiError(401, '缺少 MCP Key', 'UNAUTHORIZED');
    const hash = sha256Hex(raw);
    const record = Object.values(this.state.mcpKeys || {}).find((item) => item.keyHash === hash);
    if (!record) throw apiError(401, 'MCP Key 无效', 'INVALID_MCP_KEY');
    if (record.revokedAt) throw apiError(401, 'MCP Key 已撤销', 'MCP_KEY_REVOKED');
    const now = nowSec();
    if (record.expiresAt && Number(record.expiresAt) <= now) {
      throw apiError(401, 'MCP Key 已过期', 'MCP_KEY_EXPIRED');
    }
    const user = this.getUser(record.userId);
    if (!user || user.status !== 'active') {
      throw apiError(403, '账号已被封禁，无法使用 MCP，请联系管理员', 'USER_DISABLED');
    }
    const ent = this.entitlementFor(user, now);
    if (ent.kind === 'expired' || !this.hasCapabilityInEntitlement(ent, 'mcp.invoke', now)) {
      throw apiError(403, '当前订阅未开通 MCP 接口或已过期', 'SUBSCRIPTION_REQUIRED');
    }
    return { record, user, entitlement: ent };
  }

  touchMcpKey(record) {
    const now = Date.now();
    const last = record.lastUsedAt ? Date.parse(record.lastUsedAt) : 0;
    if (!last || now - last > 60_000) {
      record.lastUsedAt = nowIso();
      this.store.save();
    }
  }

  // ---------- plans / orders / subscriptions ----------
  applyPlanGrant(userId, planId, durationHours, source, meta = {}) {
    const user = this.getUser(userId);
    if (!user) throw apiError(404, '用户不存在');
    const plan = this.state.plans[planId];
    if (!plan) throw apiError(400, '套餐不存在');
    const hours = validateDurationHours(durationHours, '订阅时长');
    const now = nowSec();
    const current = user.subscription;
    const beforeExpiresAt = current && Number(current.expiresAt) > now ? Number(current.expiresAt) : null;
    let base = now;
    let startsAt = now;
    if (current && Number(current.expiresAt) > now && current.planId === planId) {
      base = Number(current.expiresAt);
      startsAt = Number(current.startsAt) || now;
    }
    user.subscription = {
      planId,
      startsAt,
      expiresAt: base + Math.round(hours * HOUR),
      source,
      updatedAt: nowIso(),
      ...(meta.orderId ? { orderId: meta.orderId } : {}),
    };
    user.updatedAt = nowIso();
    if (!this.state.subscriptionRecords) this.state.subscriptionRecords = {};
    const record = {
      id: randomId('sub'),
      userId: user.id,
      username: user.username,
      planId: plan.id,
      planName: plan.name,
      hours,
      days: Math.round((hours / 24) * 100) / 100,
      durationLabel: formatDurationLabel(hours),
      source,
      sourceLabel: sourceLabel(source),
      orderId: meta.orderId || null,
      codeId: meta.codeId || null,
      actorId: meta.actorId || null,
      actorType: meta.actorType || null,
      note: String(meta.note || '').slice(0, 300),
      beforeExpiresAt,
      afterExpiresAt: user.subscription.expiresAt,
      startsAt,
      createdAt: nowIso(),
    };
    this.state.subscriptionRecords[record.id] = record;
    this.store.save();
    return user;
  }

  ensureSubscriptionRecords() {
    if (this.state.meta?.subscriptionRecordsVersion >= 2) return;
    if (!this.state.subscriptionRecords) this.state.subscriptionRecords = {};
    const records = () => Object.values(this.state.subscriptionRecords);
    const hasSubscriptionRecord = (user) => records().some((item) =>
      item.userId === user.id &&
      item.source !== 'trial' &&
      item.planId === user.subscription?.planId &&
      Math.abs(Number(item.afterExpiresAt || 0) - Number(user.subscription?.expiresAt || 0)) <= 1
    );
    const hasTrialRecord = (user) => records().some((item) => item.userId === user.id && item.source === 'trial');
    const now = nowSec();
    for (const user of Object.values(this.state.users)) {
      if (user.subscription && !hasSubscriptionRecord(user)) {
        const sub = user.subscription;
        const plan = this.state.plans[sub.planId];
        if (plan) {
          const start = Number(sub.startsAt) || now;
          const hours = Math.max(1, Math.round((Number(sub.expiresAt) - start) / HOUR));
          const record = {
            id: randomId('sub'),
            userId: user.id,
            username: user.username,
            planId: plan.id,
            planName: plan.name,
            hours,
            days: Math.round((hours / 24) * 100) / 100,
            durationLabel: formatDurationLabel(hours),
            source,
            sourceLabel: sourceLabel(source),
            orderId: sub.orderId || null,
            codeId: null,
            actorId: null,
            actorType: null,
            note: '历史订阅记录迁移',
            beforeExpiresAt: null,
            afterExpiresAt: Number(sub.expiresAt),
            startsAt: start,
            createdAt: sub.updatedAt || nowIso(),
          };
          this.state.subscriptionRecords[record.id] = record;
        }
      }
      if (user.role !== 'admin' && Number(user.trialEndsAt) > Number(user.trialStartedAt || 0) && !hasTrialRecord(user)) {
        const trialPlanId = user.trialPlanId || this.state.settings.trialPlanId || 'basic';
        const plan = this.state.plans[trialPlanId] || this.state.plans.basic;
        if (plan) {
          const start = Number(user.trialStartedAt) || Number(user.trialEndsAt) - DAY;
          const hours = Math.max(1, Math.round((Number(user.trialEndsAt) - start) / HOUR));
          const record = {
            id: randomId('sub'),
            userId: user.id,
            username: user.username,
            planId: plan.id,
            planName: plan.name,
            hours,
            days: Math.round((hours / 24) * 100) / 100,
            durationLabel: formatDurationLabel(hours),
            source: 'trial',
            sourceLabel: sourceLabel('trial'),
            orderId: null,
            codeId: null,
            actorId: null,
            actorType: null,
            note: '历史试用记录迁移',
            beforeExpiresAt: null,
            afterExpiresAt: Number(user.trialEndsAt),
            startsAt: start,
            createdAt: new Date(start * 1000).toISOString(),
          };
          this.state.subscriptionRecords[record.id] = record;
        }
      }
    }
    this.state.meta = { ...(this.state.meta || {}), subscriptionRecordsVersion: 2 };
    this.store.save();
  }

  publicSubscriptionRecord(record) {
    const hasExplicitHours = record.hours !== undefined && record.hours !== null && Number.isFinite(Number(record.hours));
    const hours = hasExplicitHours ? Number(record.hours) : recordDurationHours(record);
    const labelHours = hours > 0 ? hours : recordDurationHours(record);
    return {
      id: record.id,
      userId: record.userId,
      username: record.username || '',
      planId: record.planId,
      planName: record.planName,
      hours,
      days: record.days,
      durationLabel: record.durationLabel || formatDurationLabel(labelHours),
      source: record.source,
      sourceLabel: record.sourceLabel || sourceLabel(record.source),
      orderId: record.orderId || null,
      codeId: record.codeId || null,
      actorId: record.actorId || null,
      actorType: record.actorType || null,
      note: record.note || '',
      beforeExpiresAt: record.beforeExpiresAt ? new Date(record.beforeExpiresAt * 1000).toISOString() : null,
      afterExpiresAt: record.afterExpiresAt ? new Date(record.afterExpiresAt * 1000).toISOString() : null,
      createdAt: record.createdAt,
    };
  }

  listSubscriptionRecordsForUser(user) {
    return Object.values(this.state.subscriptionRecords || {})
      .filter((record) => record.userId === user.id)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((record) => this.publicSubscriptionRecord(record));
  }

  listAllSubscriptionRecords({ userId = '' } = {}) {
    return Object.values(this.state.subscriptionRecords || {})
      .filter((record) => !userId || record.userId === userId)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 500)
      .map((record) => this.publicSubscriptionRecord(record));
  }

  async createOrder(user, planId, options = {}) {
    if (typeof options === 'string') options = {};
    const plan = this.state.plans[planId];
    if (!plan || plan.enabled === false) throw apiError(400, '套餐不存在或已停用');
    const hours = planDurationHours(plan);
    const durationId = `${hours}h`;
    const durationLabel = formatDurationLabel(hours);
    const priceCents = validatePriceCents(plan.priceCents ?? 0);
    const wechatCfg = this.state.settings.wechatPay || {};
    const rewardCfg = this.state.settings.rewardPay || {};
    const requested = String(options.paymentMethod || 'auto');
    const useReward = isRewardPayConfigured(rewardCfg) && requested !== 'manual' && priceCents > 0;
    const useWechat = !useReward && isWechatPayConfigured(wechatCfg) && requested !== 'manual' && priceCents > 0;
    const targetMethod = useReward ? 'reward' : (useWechat ? 'wechat' : 'manual');
    const nowMs = Date.now();

    // 同一用户、同一套餐/时长/金额仅保留一个待支付订单：重复点击“订阅”复用已有订单，
    // 避免产生多笔待支付订单和重复拉起微信预支付。
    const samePending = Object.values(this.state.orders)
      .filter((item) =>
        item.userId === user.id &&
        item.status === 'pending' &&
        item.planId === plan.id &&
        orderDurationHours(item) === hours &&
        Number(item.baseAmountCents ?? item.amountCents) === priceCents
      )
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const cancelPending = (existing, reason, note) => {
      existing.status = 'cancelled';
      existing.cancelledAt = nowIso();
      existing.cancelledBy = null;
      existing.cancelReason = reason;
      if (!existing.note) existing.note = note;
      this.store.save();
      this.store.audit('order.auto_cancel', { orderId: existing.id, userId: user.id, reason });
    };
    let chosen = null;
    for (const existing of samePending) {
      const isWechatOrder = existing.paymentMethod === 'wechat' || Boolean(existing.wechatCodeUrl);
      const isRewardOrder = existing.paymentMethod === 'reward';
      const methodMatches = targetMethod === 'manual'
        ? !isWechatOrder && !isRewardOrder
        : targetMethod === 'reward'
          ? isRewardOrder
          : isWechatOrder;
      if (!methodMatches) {
        // 支付方式已变化（例如刚启用/停用微信支付）：关闭旧的待支付单，避免重复支付。
        cancelPending(existing, '支付方式变更，系统自动关闭', '支付方式变更，系统自动关闭并重新下单');
        continue;
      }
      if (chosen) {
        // 历史遗留的重复待支付订单：只保留最新一笔可用订单，其余自动关闭。
        cancelPending(existing, '重复待支付订单，系统自动关闭', '重复待支付订单，系统自动关闭');
        continue;
      }
      if (targetMethod === 'manual' || targetMethod === 'reward') {
        chosen = existing;
        continue;
      }
      const prepayAt = existing.wechatPrepayAt ? new Date(existing.wechatPrepayAt).getTime() : 0;
      if (existing.wechatCodeUrl && prepayAt && nowMs - prepayAt < WECHAT_PREPAY_REUSE_MS) {
        chosen = existing;
        continue;
      }
      // 微信预支付正在创建中：等待同一笔预支付完成，复用同一个支付码。
      if (!existing.wechatCodeUrl && this._wechatPrepayPromises?.has(existing.id)) {
        try {
          await this._wechatPrepayPromises.get(existing.id);
        } catch {
          // 预支付失败时原请求已把订单标记为 failed，继续按无待支付订单处理。
        }
        const latest = this.state.orders[existing.id];
        if (latest && latest.status === 'pending' && latest.wechatCodeUrl) chosen = latest;
        continue;
      }
      // 支付码已过期或预支付中断：先关闭旧单，再创建新订单。
      cancelPending(existing, '支付码过期或失效，系统自动关闭', '支付码过期或失效，系统自动关闭并重新下单');
    }
    if (chosen) return { order: chosen, reused: true };

    const payableCents = useReward ? this.nextRewardAmount(priceCents, rewardCfg) : priceCents;
    const order = {
      id: randomId('ord'),
      userId: user.id,
      username: user.username,
      planId: plan.id,
      planName: plan.name,
      durationId,
      durationLabel,
      durationHours: hours,
      days: Math.round((hours / 24) * 100) / 100,
      baseAmountCents: priceCents,
      amountCents: payableCents,
      currency: 'CNY',
      status: 'pending',
      createdAt: nowIso(),
      paidAt: null,
      paidBy: null,
      cancelledAt: null,
      paymentMethod: targetMethod,
      wechatCodeUrl: '',
      wechatPrepayAt: null,
      transactionId: null,
      paymentError: null,
      note: '',
    };
    this.state.orders[order.id] = order;
    this.store.save();
    this.store.audit('order.create', {
      orderId: order.id,
      userId: user.id,
      planId,
      durationId,
      durationHours: hours,
      amountCents: payableCents,
      baseAmountCents: priceCents,
      paymentMethod: order.paymentMethod,
    });
    if (useWechat) {
      if (!this._wechatPrepayPromises) this._wechatPrepayPromises = new Map();
      const prepayPromise = (async () => {
        try {
          const prepay = await createWechatNativeOrder(wechatCfg, {
            outTradeNo: order.id,
            description: `${plan.name} ${durationLabel}`,
            amountCents: payableCents,
          });
          order.wechatCodeUrl = prepay.codeUrl;
          order.wechatPrepayAt = nowIso();
          order.paymentMethod = 'wechat';
          order.paymentError = null;
          this.store.save();
          this.store.audit('order.wechat.prepay', { orderId: order.id, userId: user.id, amountCents: payableCents });
        } catch (error) {
          order.status = 'failed';
          order.paymentError = error.message;
          this.store.save();
          this.store.audit('order.wechat.failed', { orderId: order.id, userId: user.id, error: error.message });
          throw apiError(502, error.message || '微信支付下单失败', 'WECHAT_CREATE_FAILED', { orderId: order.id });
        }
      })();
      this._wechatPrepayPromises.set(order.id, prepayPromise);
      try {
        await prepayPromise;
      } finally {
        this._wechatPrepayPromises.delete(order.id);
      }
    } else if (priceCents === 0) {
      this._applyOrderPaid(order, { actorId: null, actorType: 'system', paymentMethod: 'free', note: '免费套餐自动开通' });
    }
    return { order: this.state.orders[order.id], reused: false };
  }

  nextRewardAmount(baseCents, cfg = {}) {
    const price = Math.max(0, Math.round(Number(baseCents) || 0));
    const min = Math.max(1, Math.min(99, Math.round(Number(cfg.minOffsetCents) || 1)));
    const max = Math.max(min, Math.min(99, Math.round(Number(cfg.maxOffsetCents) || 99)));
    const now = Date.now();
    const taken = new Set();
    for (const item of Object.values(this.state.orders || {})) {
      if (item.paymentMethod !== 'reward') continue;
      const createdMs = Date.parse(item.createdAt || '') || 0;
      if (item.status === 'pending' || now - createdMs < REWARD_AMOUNT_HOLD_MS) {
        taken.add(Number(item.amountCents));
      }
    }
    const available = [];
    for (let offset = min; offset <= max; offset += 1) {
      const candidate = price + offset;
      if (!taken.has(candidate)) available.push(candidate);
    }
    if (!available.length) {
      throw apiError(409, '当前套餐待支付订单较多，请稍后再试', 'REWARD_AMOUNT_EXHAUSTED');
    }
    return available[crypto.randomInt(0, available.length)];
  }

  listOrdersForUser(user) {
    return Object.values(this.state.orders)
      .filter((order) => order.userId === user.id)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((order) => this.publicOrder(order));
  }

  listAllOrders({ status = '', userId = '' } = {}) {
    return Object.values(this.state.orders)
      .filter((order) => (!status || order.status === status) && (!userId || order.userId === userId))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((order) => this.publicOrder(order));
  }

  _applyOrderPaid(order, { actorId = null, actorType = 'admin', note = '', paymentMethod = null, transactionId = null, paidAt = null } = {}) {
    if (!order) throw apiError(404, '订单不存在');
    if (order.status === 'paid') return { order, alreadyPaid: true };
    if (order.status === 'cancelled' || order.status === 'refunded') {
      throw apiError(400, `订单状态为 ${order.status}，无法标记已支付`);
    }
    const method = paymentMethod || order.paymentMethod || 'manual';
    const grantSource = method === 'wechat' ? 'wechat' : method === 'reward' ? 'reward' : (method === 'free' ? 'free' : 'order');
    const hours = orderDurationHours(order);
    this.applyPlanGrant(order.userId, order.planId, hours, grantSource, {
      orderId: order.id,
      actorId,
      actorType,
      note: note || '',
    });
    order.status = 'paid';
    order.paidAt = paidAt || nowIso();
    order.paidBy = actorId || null;
    order.paidByType = actorType;
    order.paymentMethod = method;
    if (transactionId) order.transactionId = transactionId;
    if (note) order.note = String(note).slice(0, 500);
    this.store.save();
    this.store.audit('order.paid', {
      actorId,
      actorType,
      orderId: order.id,
      userId: order.userId,
      planId: order.planId,
      durationHours: hours,
      amountCents: order.amountCents,
      paymentMethod: method,
      transactionId,
    });
    return { order, alreadyPaid: false };
  }

  payOrder(orderId, admin, note = '') {
    const order = this.state.orders[orderId];
    if (!order) throw apiError(404, '订单不存在');
    const result = this._applyOrderPaid(order, {
      actorId: admin.id,
      actorType: 'admin',
      note,
      paymentMethod: order.paymentMethod && order.paymentMethod !== 'wechat' ? order.paymentMethod : 'manual',
    });
    return { order: this.publicOrder(result.order), alreadyPaid: result.alreadyPaid };
  }

  cancelOrder(orderId, admin, note = '') {
    const order = this.state.orders[orderId];
    if (!order) throw apiError(404, '订单不存在');
    if (!['pending', 'failed'].includes(order.status)) throw apiError(400, `订单状态为 ${order.status}，无法取消`);
    order.status = 'cancelled';
    order.cancelledAt = nowIso();
    order.cancelledBy = admin.id;
    if (note) order.note = String(note).slice(0, 500);
    this.store.save();
    this.store.audit('order.cancelled', { actorId: admin.id, orderId: order.id, userId: order.userId });
    return this.publicOrder(order);
  }

  refundOrder(orderId, admin, { note = '', deductHours = true } = {}) {
    const order = this.state.orders[orderId];
    if (!order) throw apiError(404, '订单不存在');
    if (order.status === 'refunded') {
      return { order: this.publicOrder(order), alreadyRefunded: true, deductedHours: 0 };
    }
    if (order.status !== 'paid') throw apiError(400, `订单状态为 ${order.status}，只有已支付订单可以退款/撤销`);
    const now = nowSec();
    const orderHours = orderDurationHours(order);
    const user = this.getUser(order.userId);
    const shouldDeduct = deductHours !== false;
    let deductedHours = 0;
    let remainingExpiresAt = null;
    let deductSkipped = '';
    let beforeExpiresAt = null;
    if (shouldDeduct && user) {
      const sub = user.subscription;
      if (sub && Number(sub.expiresAt) > now && sub.planId === order.planId) {
        beforeExpiresAt = Number(sub.expiresAt);
        const subStartsAt = Number(sub.startsAt) || now;
        const nextExpiresAt = beforeExpiresAt - Math.round(orderHours * HOUR);
        if (nextExpiresAt > now) {
          user.subscription = { ...sub, expiresAt: nextExpiresAt, updatedAt: nowIso() };
          remainingExpiresAt = nextExpiresAt;
          deductedHours = orderHours;
        } else {
          const remainSec = Math.max(0, beforeExpiresAt - now);
          deductedHours = Math.round(Math.min(remainSec, orderHours * HOUR) / HOUR * 100) / 100;
          user.subscription = null;
          remainingExpiresAt = null;
        }
        user.updatedAt = nowIso();
        if (!this.state.subscriptionRecords) this.state.subscriptionRecords = {};
        const record = {
          id: randomId('sub'),
          userId: user.id,
          username: user.username,
          planId: order.planId,
          planName: order.planName,
          hours: 0,
          days: 0,
          durationLabel: remainingExpiresAt ? `扣回 ${orderHours} 小时` : '已到期',
          source: 'refund',
          sourceLabel: sourceLabel('refund'),
          orderId: order.id,
          codeId: null,
          actorId: admin.id,
          actorType: 'admin',
          note: `退款撤销订单 ${order.id}${String(note || '').trim() ? `：${String(note).trim()}` : ''}`.slice(0, 300),
          beforeExpiresAt,
          afterExpiresAt: remainingExpiresAt,
          startsAt: subStartsAt,
          createdAt: nowIso(),
        };
        this.state.subscriptionRecords[record.id] = record;
      } else if (sub && Number(sub.expiresAt) > now) {
        deductSkipped = '当前订阅为其他套餐，未自动扣减时长';
      } else {
        deductSkipped = '当前没有生效中的付费订阅，未扣减时长';
      }
    } else if (shouldDeduct && !user) {
      deductSkipped = '用户不存在，未扣减时长';
    }
    order.status = 'refunded';
    order.refundedAt = nowIso();
    order.refundedBy = admin.id;
    order.refundNote = String(note || '').slice(0, 500);
    order.refundAmountCents = Number(order.amountCents) || 0;
    order.refundDeductHours = shouldDeduct;
    order.refundDeductedHours = deductedHours;
    this.store.save();
    this.store.audit('order.refunded', {
      actorId: admin.id,
      orderId: order.id,
      userId: order.userId,
      planId: order.planId,
      durationHours: orderHours,
      amountCents: order.amountCents,
      deductHours: shouldDeduct,
      deductedHours,
      remainingExpiresAt,
      deductSkipped: deductSkipped || undefined,
      note: String(note || '').slice(0, 300),
    });
    return { order: this.publicOrder(order), alreadyRefunded: false, deductedHours, deductSkipped };
  }

  handleWechatNotify(headers, rawBody) {
    const cfg = this.state.settings.wechatPay || {};
    verifyWechatNotify(cfg, headers, rawBody);
    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      throw apiError(400, '回调 JSON 非法');
    }
    if (payload.event_type && payload.event_type !== 'TRANSACTION.SUCCESS') {
      return { ignored: true, eventType: payload.event_type };
    }
    const resource = decryptWechatResource(payload.resource, cfg.apiV3Key);
    if (resource.trade_state && resource.trade_state !== 'SUCCESS') {
      return { ignored: true, tradeState: resource.trade_state };
    }
    const order = this.state.orders[resource.out_trade_no];
    if (!order) throw apiError(404, '订单不存在');
    if (Number(resource.amount?.total) !== Number(order.amountCents)) {
      throw apiError(400, '微信支付金额与订单金额不一致');
    }
    if (resource.mchid && String(resource.mchid) !== String(cfg.mchId)) {
      throw apiError(400, '微信支付商户号不一致');
    }
    if (resource.appid && String(resource.appid) !== String(cfg.appId)) {
      throw apiError(400, '微信支付 AppID 不一致');
    }
    let paidAt = null;
    if (resource.success_time) {
      const date = new Date(resource.success_time);
      if (!Number.isNaN(date.getTime())) paidAt = date.toISOString();
    }
    const result = this._applyOrderPaid(order, {
      actorId: null,
      actorType: 'wechat',
      paymentMethod: 'wechat',
      transactionId: resource.transaction_id || null,
      paidAt,
      note: `微信支付 ${resource.transaction_id || ''}`.trim(),
    });
    return { ...result, order: this.publicOrder(result.order), tradeState: 'SUCCESS' };
  }

  async syncWechatOrder(orderId, user, isAdmin = false) {
    const order = this.state.orders[orderId];
    if (!order || (!isAdmin && order.userId !== user?.id)) throw apiError(404, '订单不存在');
    if (order.status === 'paid') return { order: this.publicOrder(order), paid: true, alreadyPaid: true, tradeState: 'SUCCESS' };
    const cfg = this.state.settings.wechatPay || {};
    if (!isWechatPayConfigured(cfg)) throw apiError(503, '微信支付未配置', 'WECHAT_NOT_CONFIGURED');
    if (order.paymentMethod !== 'wechat' && !order.wechatCodeUrl) throw apiError(400, '该订单不是微信支付订单');
    const result = await queryWechatOrder(cfg, order.id);
    if (result.trade_state === 'SUCCESS') {
      if (Number(result.amount?.total) !== Number(order.amountCents)) throw apiError(400, '微信支付金额与订单金额不一致');
      let paidAt = null;
      if (result.success_time) {
        const date = new Date(result.success_time);
        if (!Number.isNaN(date.getTime())) paidAt = date.toISOString();
      }
      const paid = this._applyOrderPaid(order, {
        actorId: null,
        actorType: 'wechat',
        paymentMethod: 'wechat',
        transactionId: result.transaction_id || null,
        paidAt,
        note: `微信支付 ${result.transaction_id || ''}`.trim(),
      });
      return { order: this.publicOrder(paid.order), paid: true, alreadyPaid: paid.alreadyPaid, tradeState: 'SUCCESS' };
    }
    return { order: this.publicOrder(order), paid: false, tradeState: result.trade_state || 'NOTPAY' };
  }

  handleRewardNotify({ headers = {}, rawBody = Buffer.alloc(0), body = null } = {}) {
    const cfg = this.state.settings.rewardPay || {};
    if (!isRewardPayConfigured(cfg)) {
      throw apiError(503, '微信打赏码收款未配置', 'REWARD_NOT_CONFIGURED');
    }
    const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
    verifyRewardCallbackSignature(cfg.callbackSecret, raw, headers['x-helper-signature']);
    let payload = body;
    if (!payload || typeof payload !== 'object') {
      try {
        payload = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      } catch {
        throw apiError(400, '回调 JSON 非法');
      }
    }
    const eventHeader = String(headers['x-helper-event'] || '').trim();
    const eventName = String(eventHeader || payload.event || payload.type || '').trim();
    if (eventName === 'payment.test') {
      this.store.audit('order.reward.test', { transactionId: payload.id || null });
      return { ignored: true, test: true, event: 'payment.test' };
    }
    if (eventName && eventName !== 'payment.received') {
      this.store.audit('order.reward.ignored', { event: eventName, transactionId: payload.id || payload.message_id || null });
      return { ignored: true, event: eventName };
    }
    const amountCents = parseRewardCallbackAmount(payload);
    const transactionId = String(payload.id || payload.transactionId || payload.transaction_id || payload.message_id || '').trim().slice(0, 200) || null;
    const orderId = String(payload.orderId || payload.order_id || payload.outTradeNo || payload.out_trade_no || '').trim();

    if (transactionId) {
      const duplicate = Object.values(this.state.orders).find((item) => item.paymentMethod === 'reward' && item.transactionId === transactionId);
      if (duplicate?.status === 'paid') {
        return { order: this.publicOrder(duplicate), paid: true, alreadyPaid: true, matchedBy: 'transactionId', amountCents, transactionId };
      }
    }

    let order = null;
    let matchedBy = '';
    if (orderId) {
      order = this.state.orders[orderId];
      if (!order) throw apiError(404, '订单不存在', 'ORDER_NOT_FOUND');
      if (order.paymentMethod !== 'reward') throw apiError(400, '该订单不是微信打赏码订单', 'ORDER_NOT_REWARD');
      if (Number(order.amountCents) !== amountCents) {
        throw apiError(400, `付款金额与订单金额不一致：应付 ${formatCents(order.amountCents)}，回调 ${formatCents(amountCents)}`, 'AMOUNT_MISMATCH');
      }
      matchedBy = 'orderId';
    } else {
      const pending = Object.values(this.state.orders)
        .filter((item) => item.paymentMethod === 'reward' && item.status === 'pending' && Number(item.amountCents) === amountCents)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      if (pending.length) {
        order = pending[0];
        matchedBy = 'amount';
      }
    }

    if (!order) {
      const paid = Object.values(this.state.orders)
        .filter((item) => item.paymentMethod === 'reward' && item.status === 'paid' && Number(item.amountCents) === amountCents)
        .sort((a, b) => String(b.paidAt || '').localeCompare(String(a.paidAt || '')))[0];
      if (paid && transactionId && paid.transactionId === transactionId) {
        return { order: this.publicOrder(paid), paid: true, alreadyPaid: true, matchedBy: 'amount', amountCents, transactionId };
      }
      this.store.audit('order.reward.unmatched', {
        amountCents,
        transactionId,
        event: eventName || null,
        title: payload.title ? String(payload.title).slice(0, 120) : '',
        messageId: payload.message_id ? String(payload.message_id).slice(0, 120) : '',
      });
      throw apiError(404, `未找到金额 ${formatCents(amountCents)} 对应的待支付订单`, 'REWARD_ORDER_NOT_FOUND');
    }
    if (order.status === 'paid') {
      if (transactionId && !order.transactionId) {
        order.transactionId = transactionId;
        this.store.save();
      }
      return { order: this.publicOrder(order), paid: true, alreadyPaid: true, matchedBy, amountCents, transactionId };
    }
    if (order.status !== 'pending') {
      throw apiError(400, `订单状态为 ${order.status}，无法标记支付`, 'ORDER_NOT_PAYABLE');
    }

    let paidAt = null;
    const ts = Number(payload.timestamp);
    if (Number.isFinite(ts) && ts > 0) {
      const date = new Date(ts > 1e12 ? ts : ts * 1000);
      if (!Number.isNaN(date.getTime())) paidAt = date.toISOString();
    } else if (payload.time) {
      const text = String(payload.time).trim().replace(' ', 'T');
      const date = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}+08:00`);
      if (!Number.isNaN(date.getTime())) paidAt = date.toISOString();
    }
    const noteBits = ['微信打赏码收款', formatCents(amountCents)];
    if (payload.title) noteBits.push(String(payload.title).slice(0, 80));
    if (payload.remark) noteBits.push(String(payload.remark).slice(0, 80));
    const result = this._applyOrderPaid(order, {
      actorId: null,
      actorType: 'reward',
      paymentMethod: 'reward',
      transactionId,
      paidAt,
      note: noteBits.join(' · '),
    });
    this.store.audit('order.reward.paid', {
      orderId: order.id,
      userId: order.userId,
      amountCents,
      baseAmountCents: order.baseAmountCents ?? order.amountCents,
      transactionId,
      matchedBy,
      event: eventName || null,
      source: payload.source || '',
      account: payload.account || '',
      messageId: payload.message_id || '',
    });
    return { order: this.publicOrder(result.order), paid: true, alreadyPaid: result.alreadyPaid, matchedBy, amountCents, transactionId };
  }

  adminGrant(userId, admin, { planId, hours, days, note = '' } = {}) {
    const user = this.getUser(userId);
    if (!user) throw apiError(404, '用户不存在');
    const plan = this.state.plans[planId];
    if (!plan) throw apiError(400, '套餐不存在');
    const rawHours = hours !== undefined ? hours : (days !== undefined ? Number(days) * 24 : NaN);
    const numHours = validateDurationHours(Math.round(Number(rawHours)), '时长');
    this.applyPlanGrant(userId, planId, numHours, 'admin', { actorId: admin.id, actorType: 'admin', note });
    this.store.audit('admin.subscription.grant', {
      actorId: admin.id,
      userId,
      planId,
      hours: numHours,
      days: Math.round((numHours / 24) * 100) / 100,
      note: String(note || '').slice(0, 300),
    });
    return user;
  }

  adminAdjustSubscription(userId, admin, { mode = 'paid', planId, expiresAt, note = '' } = {}) {
    const user = this.getUser(userId);
    if (!user) throw apiError(404, '用户不存在');
    if (user.role === 'admin') throw apiError(400, '管理员账号不受订阅限制，无需调整');
    const parsedMs = Date.parse(String(expiresAt || ''));
    if (!Number.isFinite(parsedMs)) throw apiError(400, '到期时间格式不正确');
    const now = nowSec();
    const expSec = Math.floor(parsedMs / 1000);
    if (expSec <= 0) throw apiError(400, '到期时间非法');
    if (expSec > now + MAX_DURATION_HOURS * HOUR) throw apiError(400, '到期时间不能超过 3650 天');
    const beforeEnt = this.entitlementFor(user, now);
    const beforeExpiresAt = beforeEnt.expiresAt || null;
    let recordPlanId = '';
    let recordPlanName = '';
    let durationLabel = '';
    if (mode === 'trial') {
      const trialPlanId = user.trialPlanId || this.state.settings.trialPlanId || 'basic';
      const plan = this.state.plans[trialPlanId] || this.state.plans.basic;
      if (!plan) throw apiError(400, '试用套餐不存在');
      user.trialPlanId = plan.id;
      if (!user.trialStartedAt) user.trialStartedAt = now;
      user.trialEndsAt = expSec;
      recordPlanId = plan.id;
      recordPlanName = `${plan.name}（试用）`;
      durationLabel = expSec > now ? formatDurationLabel(Math.max(1, Math.round((expSec - now) / HOUR))) : '已到期';
    } else {
      const targetPlanId = String(planId || user.subscription?.planId || beforeEnt.planId || '').trim();
      const plan = this.state.plans[targetPlanId];
      if (!plan) throw apiError(400, '请选择套餐');
      const currentSub = user.subscription;
      const sameActive = currentSub && Number(currentSub.expiresAt) > now && currentSub.planId === plan.id;
      user.subscription = {
        planId: plan.id,
        startsAt: sameActive ? (Number(currentSub.startsAt) || now) : now,
        expiresAt: expSec,
        source: 'admin',
        updatedAt: nowIso(),
      };
      recordPlanId = plan.id;
      recordPlanName = plan.name;
      durationLabel = expSec > now ? formatDurationLabel(Math.max(1, Math.round((expSec - now) / HOUR))) : '已到期';
    }
    user.updatedAt = nowIso();
    if (!this.state.subscriptionRecords) this.state.subscriptionRecords = {};
    const record = {
      id: randomId('sub'),
      userId: user.id,
      username: user.username,
      planId: recordPlanId,
      planName: recordPlanName,
      hours: 0,
      days: 0,
      durationLabel,
      source: 'adjust',
      sourceLabel: sourceLabel('adjust'),
      orderId: null,
      codeId: null,
      actorId: admin.id,
      actorType: 'admin',
      note: `管理员修改${mode === 'trial' ? '试用' : '付费'}到期时间${String(note || '').trim() ? `：${String(note).trim()}` : ''}`.slice(0, 300),
      beforeExpiresAt,
      afterExpiresAt: expSec,
      startsAt: now,
      createdAt: nowIso(),
    };
    this.state.subscriptionRecords[record.id] = record;
    this.store.save();
    this.store.audit('admin.subscription.adjust', {
      actorId: admin.id,
      userId,
      mode: mode === 'trial' ? 'trial' : 'paid',
      planId: recordPlanId,
      expiresAt: expSec,
      beforeExpiresAt,
      note: String(note || '').slice(0, 300),
    });
    return user;
  }

  adminClearSubscription(userId, admin, { note = '' } = {}) {
    const user = this.getUser(userId);
    if (!user) throw apiError(404, '用户不存在');
    if (user.role === 'admin') throw apiError(400, '管理员账号不受订阅限制，无需清空');
    const now = nowSec();
    const beforeEnt = this.entitlementFor(user, now);
    const beforeExpiresAt = beforeEnt.expiresAt || null;
    const recordPlanId = beforeEnt.planId || user.subscription?.planId || user.trialPlanId || '';
    const recordPlanName = beforeEnt.planName || this.state.plans[recordPlanId]?.name || '订阅';
    user.subscription = null;
    user.trialEndsAt = now - 1;
    user.updatedAt = nowIso();
    if (!this.state.subscriptionRecords) this.state.subscriptionRecords = {};
    const record = {
      id: randomId('sub'),
      userId: user.id,
      username: user.username,
      planId: recordPlanId,
      planName: recordPlanName,
      hours: 0,
      days: 0,
      durationLabel: '已清空',
      source: 'adjust',
      sourceLabel: sourceLabel('adjust'),
      orderId: null,
      codeId: null,
      actorId: admin.id,
      actorType: 'admin',
      note: `管理员清空订阅/立即到期${String(note || '').trim() ? `：${String(note).trim()}` : ''}`.slice(0, 300),
      beforeExpiresAt,
      afterExpiresAt: null,
      startsAt: now,
      createdAt: nowIso(),
    };
    this.state.subscriptionRecords[record.id] = record;
    this.store.save();
    this.store.audit('admin.subscription.clear', {
      actorId: admin.id,
      userId,
      planId: recordPlanId,
      beforeExpiresAt,
      note: String(note || '').slice(0, 300),
    });
    return user;
  }

  // ---------- redemption codes ----------
  createRedemptionCode(admin, input = {}) {
    const plan = this.state.plans[input.planId];
    if (!plan) throw apiError(400, '套餐不存在');
    const hours = validateDurationHours(planDurationHours(plan), '套餐时长');
    const durationLabel = formatDurationLabel(hours);
    const maxUses = Math.max(1, Math.min(10000, Number(input.maxUses) || 1));
    let expiresAt = null;
    if (input.expiresInDays !== undefined && input.expiresInDays !== null && input.expiresInDays !== '') {
      const expDays = Number(input.expiresInDays);
      if (!Number.isFinite(expDays) || expDays <= 0) throw apiError(400, '过期天数非法');
      expiresAt = nowSec() + Math.round(expDays * DAY);
    }
    const raw = crypto.randomBytes(12).toString('hex').toUpperCase();
    const code = `OPS-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20, 24)}`;
    const record = {
      id: randomId('code'),
      codeHash: sha256Hex(code),
      codePrefix: code.slice(0, 12),
      planId: plan.id,
      hours,
      days: Math.round((hours / 24) * 100) / 100,
      durationLabel,
      maxUses,
      usedCount: 0,
      usedBy: [],
      expiresAt,
      createdAt: nowIso(),
      createdBy: admin.id,
      note: String(input.note || '').slice(0, 300),
      revoked: false,
    };
    this.state.redemptionCodes[record.id] = record;
    this.store.save();
    this.store.audit('redemption_code.create', { actorId: admin.id, codeId: record.id, planId: plan.id, hours: record.hours, maxUses });
    return { code, record: this.publicCode(record) };
  }

  listRedemptionCodes() {
    return Object.values(this.state.redemptionCodes)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((record) => this.publicCode(record));
  }

  redeemCode(user, codeInput) {
    const code = String(codeInput || '').trim().toUpperCase();
    if (!code) throw apiError(400, '请输入兑换码');
    const hash = sha256Hex(code);
    const record = Object.values(this.state.redemptionCodes).find((item) => item.codeHash === hash);
    if (!record) throw apiError(404, '兑换码无效');
    if (record.revoked) throw apiError(400, '兑换码已作废');
    const now = nowSec();
    if (record.expiresAt && Number(record.expiresAt) <= now) throw apiError(400, '兑换码已过期');
    if (record.usedCount >= record.maxUses) throw apiError(400, '兑换码已用完');
    if ((record.usedBy || []).includes(user.id)) throw apiError(400, '你已使用过该兑换码');
    const plan = this.state.plans[record.planId];
    if (!plan) throw apiError(400, '兑换码对应套餐不存在');
    const hours = recordDurationHours(record);
    this.applyPlanGrant(user.id, record.planId, hours, 'redeem', {
      codeId: record.id,
      actorId: user.id,
      actorType: 'user',
      note: `兑换码 ${record.codePrefix}…`,
    });
    record.usedCount += 1;
    record.usedBy = [...(record.usedBy || []), user.id];
    this.store.save();
    this.store.audit('redemption_code.redeem', { userId: user.id, codeId: record.id, planId: record.planId, hours });
    return { record: this.publicCode(record), entitlement: this.entitlementPublic(user, now) };
  }

  // ---------- plans / settings ----------
  updatePlan(planId, patch = {}, admin) {
    const plan = this.state.plans[planId];
    if (!plan) throw apiError(404, '套餐不存在');
    if (patch.durations !== undefined) {
      throw apiError(400, '套餐只支持一个时长，请使用 durationHours 和 priceCents');
    }
    if (patch.name !== undefined) {
      const name = String(patch.name || '').trim();
      if (!name) throw apiError(400, '套餐名不能为空');
      plan.name = name.slice(0, 60);
    }
    if (patch.description !== undefined) plan.description = String(patch.description || '').slice(0, 300);
    if (patch.enabled !== undefined) plan.enabled = Boolean(patch.enabled);
    if (patch.capabilities !== undefined) {
      if (!Array.isArray(patch.capabilities)) throw apiError(400, 'capabilities 必须是数组');
      const caps = [];
      for (const cap of patch.capabilities) {
        if (!CAPABILITY_IDS.has(cap)) throw apiError(400, `未知能力 ID: ${cap}`);
        if (!caps.includes(cap)) caps.push(cap);
      }
      plan.capabilities = caps;
    }
    if (patch.limits !== undefined) {
      if (!patch.limits || typeof patch.limits !== 'object') throw apiError(400, 'limits 非法');
      const limits = { ...(plan.limits || {}) };
      for (const [key, value] of Object.entries(patch.limits)) {
        if (!['maxClients', 'maxConcurrentJobs'].includes(key)) continue;
        const num = Number(value);
        if (!Number.isFinite(num) || num < 0) throw apiError(400, `${key} 必须是非负数字`);
        limits[key] = Math.floor(num);
      }
      plan.limits = limits;
    }
    if (patch.durationHours !== undefined || patch.hours !== undefined) {
      const value = patch.durationHours !== undefined ? patch.durationHours : patch.hours;
      plan.durationHours = validateDurationHours(value, '套餐时长');
    }
    if (patch.priceCents !== undefined) {
      plan.priceCents = validatePriceCents(patch.priceCents);
    }
    this.store.save();
    this.store.audit('admin.plan.update', { actorId: admin.id, planId, fields: Object.keys(patch) });
    return plan;
  }

  createPlan(input = {}, admin) {
    const name = String(input.name || '').trim();
    if (!name) throw apiError(400, '套餐名称不能为空');
    const requestedId = String(input.id || '').trim().toLowerCase();
    const id = requestedId || randomId('plan');
    if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(id)) throw apiError(400, '套餐 ID 需为 2-40 位小写字母、数字、下划线或连字符');
    if (this.state.plans[id]) throw apiError(409, '套餐 ID 已存在');
    const capabilities = [];
    if (input.capabilities !== undefined) {
      if (!Array.isArray(input.capabilities)) throw apiError(400, 'capabilities 必须是数组');
      for (const cap of input.capabilities) {
        if (!CAPABILITY_IDS.has(cap)) throw apiError(400, `未知能力 ID: ${cap}`);
        if (!capabilities.includes(cap)) capabilities.push(cap);
      }
    } else {
      capabilities.push(...BASIC_CAPS);
    }
    const limits = { maxClients: 1, maxConcurrentJobs: 1 };
    if (input.limits !== undefined) {
      if (!input.limits || typeof input.limits !== 'object') throw apiError(400, 'limits 非法');
      for (const [key, value] of Object.entries(input.limits)) {
        if (!['maxClients', 'maxConcurrentJobs'].includes(key)) continue;
        const num = Number(value);
        if (!Number.isFinite(num) || num < 0) throw apiError(400, `${key} 必须是非负数字`);
        limits[key] = Math.floor(num);
      }
    }
    const durationHours = validateDurationHours(input.durationHours !== undefined ? input.durationHours : input.hours, '套餐时长');
    const priceCents = validatePriceCents(input.priceCents ?? 0);
    const plan = {
      id,
      name: name.slice(0, 60),
      description: String(input.description || '').slice(0, 300),
      capabilities,
      limits,
      durationHours,
      priceCents,
      enabled: input.enabled !== false,
      createdAt: nowIso(),
    };
    this.state.plans[id] = plan;
    this.store.save();
    this.store.audit('admin.plan.create', { actorId: admin.id, planId: id, durationHours, priceCents });
    return plan;
  }

  deletePlan(planId, admin) {
    const plan = this.state.plans[planId];
    if (!plan) throw apiError(404, '套餐不存在');
    if (Object.keys(this.state.plans).length <= 1) throw apiError(400, '至少保留一个套餐');
    if (this.state.settings.trialPlanId === planId) {
      throw apiError(400, '该套餐正在作为试用套餐使用，请先在系统设置中修改试用套餐');
    }
    const now = nowSec();
    const activeUsers = Object.values(this.state.users).filter((user) => {
      if (user.subscription?.planId === planId && Number(user.subscription.expiresAt) > now) return true;
      if (user.role !== 'admin' && user.trialPlanId === planId && Number(user.trialEndsAt) > now) return true;
      return false;
    });
    if (activeUsers.length) throw apiError(400, `仍有 ${activeUsers.length} 个用户正在使用该套餐，不能删除`);
    const pendingOrders = Object.values(this.state.orders || {}).filter((order) => order.planId === planId && order.status === 'pending');
    if (pendingOrders.length) throw apiError(400, '该套餐存在待支付订单，不能删除');
    const unusedCodes = Object.values(this.state.redemptionCodes || {}).filter((record) =>
      record.planId === planId &&
      !record.revoked &&
      Number(record.usedCount || 0) < Number(record.maxUses || 1) &&
      (!record.expiresAt || Number(record.expiresAt) > now)
    );
    if (unusedCodes.length) throw apiError(400, '该套餐存在未使用的兑换码，不能删除');
    delete this.state.plans[planId];
    this.store.save();
    this.store.audit('admin.plan.delete', { actorId: admin.id, planId });
    return { id: planId };
  }

  getSettings() {
    const email = { ...(this.state.settings.email || {}) };
    const hasEmailPassword = Boolean(email.password);
    email.password = '';
    const wechatPay = { ...(this.state.settings.wechatPay || {}) };
    const hasApiV3Key = Boolean(wechatPay.apiV3Key);
    const hasMerchantPrivateKey = Boolean(wechatPay.merchantPrivateKey);
    const hasPlatformPublicKey = Boolean(wechatPay.platformPublicKey);
    wechatPay.apiV3Key = '';
    wechatPay.merchantPrivateKey = '';
    wechatPay.platformPublicKey = '';
    const rewardPay = { ...(this.state.settings.rewardPay || {}) };
    const hasRewardQr = Boolean(rewardPay.qrImage);
    delete rewardPay.qrImage;
    return {
      trialDays: Number(this.state.settings.trialDays),
      trialPlanId: this.state.settings.trialPlanId,
      tokenTtlSec: Number(this.state.settings.tokenTtlSec),
      sessionTtlSec: Number(this.state.settings.sessionTtlSec),
      enrollmentTtlSec: Number(this.state.settings.enrollmentTtlSec),
      registration: { ...(this.state.settings.registration || {}) },
      email: { ...email, hasPassword: hasEmailPassword },
      rewardPay: {
        ...rewardPay,
        hasQrImage: hasRewardQr,
        configured: isRewardPayConfigured(this.state.settings.rewardPay),
      },
      wechatPay: {
        ...wechatPay,
        hasApiV3Key,
        hasMerchantPrivateKey,
        hasPlatformPublicKey,
      },
      mcpGateway: this.getMcpGatewaySettings(),
      emailConfigured: isEmailConfigured(this.state.settings.email),
      rewardPayConfigured: isRewardPayConfigured(this.state.settings.rewardPay),
      wechatPayConfigured: isWechatPayConfigured(this.state.settings.wechatPay),
    };
  }

  updateSettings(patch = {}, admin) {
    const settings = this.state.settings;
    if (patch.trialDays !== undefined) {
      const days = Number(patch.trialDays);
      if (!Number.isFinite(days) || days < 0 || days > 3650) throw apiError(400, 'trialDays 非法');
      settings.trialDays = Math.floor(days);
    }
    if (patch.trialPlanId !== undefined) {
      if (!this.state.plans[patch.trialPlanId]) throw apiError(400, '试用套餐不存在');
      settings.trialPlanId = patch.trialPlanId;
    }
    for (const key of ['tokenTtlSec', 'sessionTtlSec', 'enrollmentTtlSec']) {
      if (patch[key] === undefined) continue;
      const value = Number(patch[key]);
      if (!Number.isFinite(value) || value < 30 || value > 365 * 24 * 3600) throw apiError(400, `${key} 非法`);
      settings[key] = Math.floor(value);
    }
    if (patch.mcpGateway !== undefined) {
      if (!patch.mcpGateway || typeof patch.mcpGateway !== 'object') throw apiError(400, 'mcpGateway 非法');
      const cur = this.getMcpGatewaySettings();
      const p = patch.mcpGateway;
      if (p.enabled !== undefined) cur.enabled = Boolean(p.enabled);
      if (p.upstreamScheme !== undefined) {
        if (!['http', 'https'].includes(p.upstreamScheme)) throw apiError(400, 'upstreamScheme 仅支持 http/https');
        cur.upstreamScheme = p.upstreamScheme;
      }
      if (p.upstreamDomain !== undefined) {
        const domain = String(p.upstreamDomain || '').trim();
        if (domain && !/^[A-Za-z0-9._:-]+$/.test(domain)) throw apiError(400, 'upstreamDomain 非法');
        cur.upstreamDomain = domain;
      }
      if (p.upstreamIp !== undefined) {
        const ip = String(p.upstreamIp || '').trim();
        if (ip && !/^[A-Za-z0-9.:_-]+$/.test(ip)) throw apiError(400, 'upstreamIp 非法');
        cur.upstreamIp = ip;
      }
      if (p.upstreamPort !== undefined) {
        const port = Number(p.upstreamPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw apiError(400, 'upstreamPort 非法');
        cur.upstreamPort = port;
      }
      if (p.upstreamPath !== undefined) {
        let upstreamPath = String(p.upstreamPath || '').trim() || '/mcp';
        if (!upstreamPath.startsWith('/')) upstreamPath = `/${upstreamPath}`;
        if (/\s/.test(upstreamPath)) throw apiError(400, 'upstreamPath 非法');
        cur.upstreamPath = upstreamPath;
      }
      if (p.publicUrl !== undefined) {
        const publicUrl = String(p.publicUrl || '').trim();
        if (publicUrl && !/^https?:\/\//i.test(publicUrl)) throw apiError(400, 'publicUrl 必须是 http/https 地址');
        cur.publicUrl = publicUrl;
      }
      if (p.keyTtlSec !== undefined) {
        const ttl = Number(p.keyTtlSec);
        if (!Number.isFinite(ttl) || ttl < 0 || ttl > 365 * 24 * 3600) throw apiError(400, 'keyTtlSec 非法');
        cur.keyTtlSec = Math.round(ttl);
      }
      if (cur.enabled && !cur.upstreamDomain && !cur.upstreamIp) {
        throw apiError(400, '启用 MCP 网关时必须配置真实域名或 IP');
      }
      settings.mcpGateway = cur;
    }
    if (patch.registration !== undefined) {
      if (!patch.registration || typeof patch.registration !== 'object') throw apiError(400, 'registration 非法');
      const p = patch.registration;
      const reg = { ...(settings.registration || {}) };
      if (p.enabled !== undefined) reg.enabled = Boolean(p.enabled);
      if (p.codeTtlSec !== undefined) {
        const value = Number(p.codeTtlSec);
        if (!Number.isFinite(value) || value < 60 || value > 3600) throw apiError(400, 'codeTtlSec 必须在 60-3600 之间');
        reg.codeTtlSec = Math.round(value);
      }
      if (p.resendCooldownSec !== undefined) {
        const value = Number(p.resendCooldownSec);
        if (!Number.isFinite(value) || value < 10 || value > 3600) throw apiError(400, 'resendCooldownSec 必须在 10-3600 之间');
        reg.resendCooldownSec = Math.round(value);
      }
      if (p.maxCodesPerHour !== undefined) {
        const value = Number(p.maxCodesPerHour);
        if (!Number.isFinite(value) || value < 1 || value > 100) throw apiError(400, 'maxCodesPerHour 必须在 1-100 之间');
        reg.maxCodesPerHour = Math.round(value);
      }
      settings.registration = reg;
    }
    if (patch.email !== undefined) {
      if (!patch.email || typeof patch.email !== 'object') throw apiError(400, 'email 非法');
      const p = patch.email;
      const cur = { ...(settings.email || {}) };
      if (p.host !== undefined) cur.host = String(p.host || '').trim().slice(0, 200);
      if (p.port !== undefined) {
        const port = Number(p.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw apiError(400, '邮件端口非法');
        cur.port = port;
      }
      if (p.secure !== undefined) cur.secure = Boolean(p.secure);
      if (p.requireTls !== undefined) cur.requireTls = Boolean(p.requireTls);
      if (p.rejectUnauthorized !== undefined) cur.rejectUnauthorized = Boolean(p.rejectUnauthorized);
      if (p.user !== undefined) cur.user = String(p.user || '').trim().slice(0, 200);
      if (p.password !== undefined && String(p.password) !== '') cur.password = String(p.password).slice(0, 500);
      if (p.from !== undefined) cur.from = String(p.from || '').trim().slice(0, 200);
      if (p.fromName !== undefined) cur.fromName = String(p.fromName || '').trim().slice(0, 100);
      if (cur.from && !/^[^\s@<]+@[^\s@<]+\.[^\s@<]+$/.test(cur.from)) throw apiError(400, '发件人邮箱格式不正确');
      settings.email = cur;
    }
    if (patch.wechatPay !== undefined) {
      if (!patch.wechatPay || typeof patch.wechatPay !== 'object') throw apiError(400, 'wechatPay 非法');
      const p = patch.wechatPay;
      const cur = { ...(settings.wechatPay || {}) };
      for (const key of ['appId', 'mchId', 'merchantSerialNo', 'platformSerialNo']) {
        if (p[key] !== undefined) cur[key] = String(p[key] || '').trim().slice(0, 200);
      }
      if (p.notifyUrl !== undefined) {
        const url = String(p.notifyUrl || '').trim();
        if (url && !/^https?:\/\//i.test(url)) throw apiError(400, 'notifyUrl 必须是 http/https 地址');
        cur.notifyUrl = url;
      }
      if (p.apiBase !== undefined) {
        const url = String(p.apiBase || '').trim() || 'https://api.mch.weixin.qq.com';
        if (!/^https?:\/\//i.test(url)) throw apiError(400, 'apiBase 必须是 http/https 地址');
        cur.apiBase = url.replace(/\/+$/, '');
      }
      if (p.apiV3Key !== undefined && String(p.apiV3Key) !== '') {
        const key = String(p.apiV3Key);
        if (Buffer.byteLength(key, 'utf8') !== 32) throw apiError(400, 'apiV3Key 必须正好 32 个字符');
        cur.apiV3Key = key;
      }
      if (p.merchantPrivateKey !== undefined && String(p.merchantPrivateKey).trim() !== '') {
        cur.merchantPrivateKey = String(p.merchantPrivateKey);
      }
      if (p.platformPublicKey !== undefined && String(p.platformPublicKey).trim() !== '') {
        cur.platformPublicKey = String(p.platformPublicKey);
      }
      settings.wechatPay = cur;
    }
    if (patch.rewardPay !== undefined) {
      if (!patch.rewardPay || typeof patch.rewardPay !== 'object') throw apiError(400, 'rewardPay 非法');
      const p = patch.rewardPay;
      const cur = { ...(settings.rewardPay || {}) };
      if (p.enabled !== undefined) cur.enabled = Boolean(p.enabled);
      if (p.qrImage !== undefined && String(p.qrImage).trim() !== '') {
        const raw = String(p.qrImage).trim();
        parseDataUrlImage(raw);
        cur.qrImage = raw;
      }
      if (p.callbackSecret !== undefined) {
        const secret = String(p.callbackSecret || '').trim();
        if (secret) {
          if (secret.length < 8 || secret.length > 200 || /\s/.test(secret)) {
            throw apiError(400, '回调密钥至少 8 位且不能包含空白字符');
          }
          cur.callbackSecret = secret;
        }
      }
      if (p.instruction !== undefined) {
        cur.instruction = String(p.instruction || '').trim().slice(0, 300) || REWARD_DEFAULT_INSTRUCTION;
      }
      for (const key of ['minOffsetCents', 'maxOffsetCents']) {
        if (p[key] === undefined) continue;
        const value = Number(p[key]);
        if (!Number.isInteger(value) || value < 1 || value > 99) throw apiError(400, `${key} 必须在 1-99 之间`);
        cur[key] = value;
      }
      const minOffset = Math.max(1, Math.min(99, Number(cur.minOffsetCents) || 1));
      const maxOffset = Math.max(1, Math.min(99, Number(cur.maxOffsetCents) || 99));
      if (minOffset > maxOffset) throw apiError(400, '金额尾数最小分值不能大于最大分值');
      cur.minOffsetCents = minOffset;
      cur.maxOffsetCents = maxOffset;
      if (!cur.callbackSecret) cur.callbackSecret = crypto.randomBytes(16).toString('hex');
      if (!cur.instruction) cur.instruction = REWARD_DEFAULT_INSTRUCTION;
      if (cur.enabled && !cur.qrImage) throw apiError(400, '启用微信打赏码收款前请先上传收款码图片');
      settings.rewardPay = cur;
    }
    this.store.save();
    this.store.audit('admin.settings.update', { actorId: admin.id, keys: Object.keys(patch) });
    return this.getSettings();
  }
}
