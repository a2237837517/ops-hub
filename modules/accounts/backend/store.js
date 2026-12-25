import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PLANS } from './catalog.js';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export class AccountsStore {
  constructor(config, logger = null) {
    this.config = config;
    this.logger = logger;
    this.dataDir = config.dataDir;
    this.file = config.__colors.accountsFile;
    this.auditFile = config.__colors.auditFile;
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.state = this._load();
    this._ensureShape();
    this.save();
  }

  _defaultPlans() {
    const plans = {};
    for (const plan of DEFAULT_PLANS) {
      plans[plan.id] = clone(plan);
    }
    return plans;
  }

  _load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data && typeof data === 'object') return data;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.logger?.warn?.(`读取 accounts 数据失败，将重新初始化: ${error.message}`);
        try {
          const backup = `${this.file}.corrupt-${Date.now()}`;
          fs.copyFileSync(this.file, backup);
        } catch {
          // ignore
        }
      }
    }
    return {};
  }

  _ensureShape() {
    const state = this.state;
    if (!state.version) state.version = 1;
    if (!state.users || typeof state.users !== 'object') state.users = {};
    if (!state.sessions || typeof state.sessions !== 'object') state.sessions = {};
    if (!state.plans || typeof state.plans !== 'object' || !Object.keys(state.plans).length) {
      state.plans = this._defaultPlans();
    }
    // 旧套餐有多个固定时长（1d/5d/7d/1m/1y）；迁移为单时长+单价格（按小时存）。
    for (const plan of Object.values(state.plans)) {
      if (!plan || typeof plan !== 'object') continue;
      let hours = Number(plan.durationHours);
      let priceCents = Number(plan.priceCents);
      if (!Number.isFinite(hours) || hours <= 0) {
        const legacy = Array.isArray(plan.durations) ? plan.durations : [];
        const picked = legacy.find((item) => item && item.id === '1d') || legacy[0];
        const days = Number(picked?.days);
        hours = Number.isFinite(days) && days > 0 ? Math.round(days * 24) : 24;
        const legacyPrice = Number(picked?.priceCents);
        priceCents = Number.isFinite(legacyPrice) && legacyPrice >= 0 ? Math.round(legacyPrice) : 0;
      }
      plan.durationHours = Math.max(1, Math.min(3650 * 24, Math.round(hours)));
      plan.priceCents = Number.isFinite(priceCents) && priceCents >= 0 ? Math.round(priceCents) : 0;
      delete plan.durations;
    }
    if (!state.orders || typeof state.orders !== 'object') state.orders = {};
    if (!state.redemptionCodes || typeof state.redemptionCodes !== 'object') state.redemptionCodes = {};
    if (!state.mcpKeys || typeof state.mcpKeys !== 'object') state.mcpKeys = {};
    if (!state.settings || typeof state.settings !== 'object') state.settings = {};
    if (!Number.isFinite(Number(state.settings.trialDays))) state.settings.trialDays = this.config.trial.days;
    if (!state.settings.trialPlanId) state.settings.trialPlanId = this.config.trial.planId;
    if (!Number.isFinite(Number(state.settings.tokenTtlSec))) state.settings.tokenTtlSec = this.config.auth.tokenTtlSec;
    if (!Number.isFinite(Number(state.settings.sessionTtlSec))) state.settings.sessionTtlSec = this.config.auth.sessionTtlSec;
    if (!Number.isFinite(Number(state.settings.enrollmentTtlSec))) state.settings.enrollmentTtlSec = this.config.auth.enrollmentTtlSec;
    if (!state.settings.mcpGateway || typeof state.settings.mcpGateway !== 'object') state.settings.mcpGateway = {};
    const mg = state.settings.mcpGateway;
    const mgDefaults = this.config.mcpGateway || {};
    if (mg.enabled === undefined) mg.enabled = mgDefaults.enabled !== false;
    if (!mg.upstreamScheme) mg.upstreamScheme = mgDefaults.upstreamScheme || 'https';
    if (mg.upstreamDomain === undefined) mg.upstreamDomain = mgDefaults.upstreamDomain || '';
    if (mg.upstreamIp === undefined) mg.upstreamIp = mgDefaults.upstreamIp || '';
    if (!Number.isFinite(Number(mg.upstreamPort))) mg.upstreamPort = Number(mgDefaults.upstreamPort) || 443;
    if (!mg.upstreamPath) mg.upstreamPath = mgDefaults.upstreamPath || '/mcp';
    if (mg.publicUrl === undefined) mg.publicUrl = mgDefaults.publicUrl || '';
    if (!Number.isFinite(Number(mg.keyTtlSec))) mg.keyTtlSec = Number(mgDefaults.keyTtlSec) || 0;
    const fillDefaults = (target, defaults) => {
      if (!target || typeof target !== 'object') target = {};
      for (const [key, value] of Object.entries(defaults || {})) {
        if (target[key] === undefined) target[key] = value;
      }
      return target;
    };
    state.settings.registration = fillDefaults(state.settings.registration, this.config.registration);
    state.settings.email = fillDefaults(state.settings.email, this.config.email);
    state.settings.wechatPay = fillDefaults(state.settings.wechatPay, this.config.wechatPay);
    state.settings.rewardPay = fillDefaults(state.settings.rewardPay, this.config.rewardPay);
    if (!Array.isArray(state.audit)) state.audit = [];
    state.meta = { ...(state.meta || {}), updatedAt: new Date().toISOString() };
  }

  save() {
    this.state.meta = { ...(this.state.meta || {}), updatedAt: new Date().toISOString() };
    const tmp = `${this.file}.tmp-${process.pid}`;
    const data = JSON.stringify(this.state, null, 2);
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      // ignore
    }
  }

  audit(action, data = {}) {
    const record = {
      ts: new Date().toISOString(),
      action,
      ...data,
    };
    try {
      fs.appendFileSync(this.auditFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch (error) {
      this.logger?.warn?.(`写 accounts 审计失败: ${error.message}`);
    }
    this.state.audit.push(record);
    if (this.state.audit.length > 2000) {
      this.state.audit = this.state.audit.slice(-1500);
    }
    return record;
  }

  listAudit(limit = 200) {
    return this.state.audit.slice(-Math.max(1, Math.min(1000, Number(limit) || 200))).reverse();
  }

  cleanupSessions(nowSec = Math.floor(Date.now() / 1000)) {
    let changed = false;
    for (const [hash, session] of Object.entries(this.state.sessions)) {
      if (!session || Number(session.expiresAt) <= nowSec) {
        delete this.state.sessions[hash];
        changed = true;
      }
    }
    if (changed) this.save();
  }
}
