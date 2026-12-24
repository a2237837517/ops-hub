import crypto from 'node:crypto';
import fs from 'node:fs';
import { CATALOG, CAPABILITY_IDS, DURATIONS } from './catalog.js';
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

export class AccountsService {
  constructor({ config, store, keys, logger }) {
    this.config = config;
    this.store = store;
    this.keys = keys;
    this.logger = logger;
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
    return {
      id: plan.id,
      name: plan.name,
      description: plan.description || '',
      capabilities: [...(plan.capabilities || [])],
      limits: { ...(plan.limits || {}) },
      durations: (plan.durations || []).map((item) => ({ ...item })),
      enabled: plan.enabled !== false,
    };
  }

  publicPlans() {
    return Object.values(this.state.plans)
      .filter((plan) => plan.enabled !== false)
      .map((plan) => this.publicPlan(plan));
  }

  publicOrder(order) {
    return {
      id: order.id,
      userId: order.userId,
      username: order.username || '',
      planId: order.planId,
      planName: order.planName,
      durationId: order.durationId,
      durationLabel: order.durationLabel,
      days: order.days,
      amountCents: order.amountCents,
      currency: order.currency || 'CNY',
      status: order.status,
      createdAt: order.createdAt,
      paidAt: order.paidAt || null,
      paidBy: order.paidBy || null,
      cancelledAt: order.cancelledAt || null,
      note: order.note || '',
    };
  }

  publicCode(record) {
    return {
      id: record.id,
      codePrefix: record.codePrefix,
      planId: record.planId,
      days: record.days,
      durationLabel: record.durationLabel || '',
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

  getUser(id) {
    return this.state.users[id] || null;
  }

  createUser(admin, input = {}) {
    const username = validateUsername(input.username);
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
    this.store.save();
    if (admin) this.store.audit('admin.user.create', { actorId: admin.id, userId: user.id, username, role });
    else this.store.audit('user.bootstrap', { userId: user.id, username, role });
    return { user, initialPassword: input.password ? '' : password };
  }

  authenticate(username, password) {
    const user = this.findUserByUsername(username);
    if (!user) return null;
    if (user.status !== 'active') return null;
    if (!verifyPassword(password, user.passwordHash)) return null;
    return user;
  }

  updateUser(admin, userId, patch = {}) {
    const user = this.getUser(userId);
    if (!user) throw apiError(404, '用户不存在');
    if (patch.displayName !== undefined) {
      user.displayName = String(patch.displayName || user.username).trim().slice(0, 80);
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
  issueCapabilityToken(user) {
    const now = nowSec();
    const ent = this.entitlementFor(user, now);
    const ttl = Number(this.state.settings.tokenTtlSec) || this.config.auth.tokenTtlSec;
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
    this.store.audit('token.issue', { userId: user.id, kind, exp });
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

  // ---------- plans / orders / subscriptions ----------
  applyPlanGrant(userId, planId, days, source, meta = {}) {
    const user = this.getUser(userId);
    if (!user) throw apiError(404, '用户不存在');
    const plan = this.state.plans[planId];
    if (!plan) throw apiError(400, '套餐不存在');
    const addDays = Number(days);
    if (!Number.isFinite(addDays) || addDays <= 0) throw apiError(400, '时长必须大于 0');
    const now = nowSec();
    const current = user.subscription;
    let base = now;
    let startsAt = now;
    if (current && Number(current.expiresAt) > now && current.planId === planId) {
      base = Number(current.expiresAt);
      startsAt = Number(current.startsAt) || now;
    }
    user.subscription = {
      planId,
      startsAt,
      expiresAt: base + Math.round(addDays * DAY),
      source,
      updatedAt: nowIso(),
      ...(meta.orderId ? { orderId: meta.orderId } : {}),
    };
    user.updatedAt = nowIso();
    this.store.save();
    return user;
  }

  createOrder(user, planId, durationId) {
    const plan = this.state.plans[planId];
    if (!plan || plan.enabled === false) throw apiError(400, '套餐不存在或已停用');
    const duration = (plan.durations || []).find((item) => item.id === durationId);
    if (!duration) throw apiError(400, '订阅时长不存在');
    const amountCents = Math.max(0, Math.round(Number(duration.priceCents) || 0));
    const order = {
      id: randomId('ord'),
      userId: user.id,
      username: user.username,
      planId: plan.id,
      planName: plan.name,
      durationId: duration.id,
      durationLabel: duration.label,
      days: Number(duration.days),
      amountCents,
      currency: 'CNY',
      status: 'pending',
      createdAt: nowIso(),
      paidAt: null,
      paidBy: null,
      cancelledAt: null,
      note: '',
    };
    this.state.orders[order.id] = order;
    this.store.save();
    this.store.audit('order.create', { orderId: order.id, userId: user.id, planId, durationId, amountCents });
    return order;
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

  payOrder(orderId, admin, note = '') {
    const order = this.state.orders[orderId];
    if (!order) throw apiError(404, '订单不存在');
    if (order.status === 'paid') return { order: this.publicOrder(order), alreadyPaid: true };
    if (order.status !== 'pending') throw apiError(400, `订单状态为 ${order.status}，无法标记已支付`);
    this.applyPlanGrant(order.userId, order.planId, order.days, 'order', { orderId: order.id });
    order.status = 'paid';
    order.paidAt = nowIso();
    order.paidBy = admin.id;
    if (note) order.note = String(note).slice(0, 500);
    this.store.save();
    this.store.audit('order.paid', {
      actorId: admin.id,
      orderId: order.id,
      userId: order.userId,
      planId: order.planId,
      days: order.days,
      amountCents: order.amountCents,
    });
    return { order: this.publicOrder(order), alreadyPaid: false };
  }

  cancelOrder(orderId, admin, note = '') {
    const order = this.state.orders[orderId];
    if (!order) throw apiError(404, '订单不存在');
    if (order.status !== 'pending') throw apiError(400, `订单状态为 ${order.status}，无法取消`);
    order.status = 'cancelled';
    order.cancelledAt = nowIso();
    order.cancelledBy = admin.id;
    if (note) order.note = String(note).slice(0, 500);
    this.store.save();
    this.store.audit('order.cancelled', { actorId: admin.id, orderId: order.id, userId: order.userId });
    return this.publicOrder(order);
  }

  adminGrant(userId, admin, { planId, days, note = '' }) {
    const user = this.getUser(userId);
    if (!user) throw apiError(404, '用户不存在');
    const plan = this.state.plans[planId];
    if (!plan) throw apiError(400, '套餐不存在');
    const numDays = Number(days);
    if (!Number.isFinite(numDays) || numDays <= 0 || numDays > 3650) throw apiError(400, '天数必须在 1-3650 之间');
    this.applyPlanGrant(userId, planId, numDays, 'admin');
    this.store.audit('admin.subscription.grant', {
      actorId: admin.id,
      userId,
      planId,
      days: numDays,
      note: String(note || '').slice(0, 300),
    });
    return user;
  }

  // ---------- redemption codes ----------
  createRedemptionCode(admin, input = {}) {
    const plan = this.state.plans[input.planId];
    if (!plan) throw apiError(400, '套餐不存在');
    let days = Number(input.days);
    let durationLabel = `${days}天`;
    if (input.durationId) {
      const duration = (plan.durations || []).find((item) => item.id === input.durationId);
      if (!duration) throw apiError(400, '套餐时长不存在');
      days = Number(duration.days);
      durationLabel = duration.label;
    }
    if (!Number.isFinite(days) || days <= 0 || days > 3650) throw apiError(400, '时长非法');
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
      days: Math.round(days),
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
    this.store.audit('redemption_code.create', { actorId: admin.id, codeId: record.id, planId: plan.id, days: record.days, maxUses });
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
    this.applyPlanGrant(user.id, record.planId, record.days, 'redeem', { codeId: record.id });
    record.usedCount += 1;
    record.usedBy = [...(record.usedBy || []), user.id];
    this.store.save();
    this.store.audit('redemption_code.redeem', { userId: user.id, codeId: record.id, planId: record.planId, days: record.days });
    return { record: this.publicCode(record), entitlement: this.entitlementPublic(user, now) };
  }

  // ---------- plans / settings ----------
  updatePlan(planId, patch = {}, admin) {
    const plan = this.state.plans[planId];
    if (!plan) throw apiError(404, '套餐不存在');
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
    if (patch.durations !== undefined) {
      if (!Array.isArray(patch.durations)) throw apiError(400, 'durations 必须是数组');
      const byId = new Map((plan.durations || []).map((item) => [item.id, item]));
      for (const item of patch.durations) {
        const def = DURATIONS.find((d) => d.id === item.id);
        if (!def) throw apiError(400, `未知时长: ${item.id}`);
        const priceCents = Number(item.priceCents);
        if (!Number.isFinite(priceCents) || priceCents < 0) throw apiError(400, '价格非法');
        byId.set(def.id, { ...def, priceCents: Math.round(priceCents) });
      }
      plan.durations = DURATIONS.map((def) => byId.get(def.id) || { ...def, priceCents: 0 });
    }
    this.store.save();
    this.store.audit('admin.plan.update', { actorId: admin.id, planId, fields: Object.keys(patch) });
    return plan;
  }

  getSettings() {
    return {
      trialDays: Number(this.state.settings.trialDays),
      trialPlanId: this.state.settings.trialPlanId,
      tokenTtlSec: Number(this.state.settings.tokenTtlSec),
      sessionTtlSec: Number(this.state.settings.sessionTtlSec),
      enrollmentTtlSec: Number(this.state.settings.enrollmentTtlSec),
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
    this.store.save();
    this.store.audit('admin.settings.update', { actorId: admin.id, keys: Object.keys(patch) });
    return this.getSettings();
  }
}
