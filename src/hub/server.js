import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import { AgentGateway } from './agent-gateway.js';
import { createCapabilityAuth } from './capability-auth.js';
import { JobManager } from './job-manager.js';
import { FileManager } from './file-manager.js';
import { TunnelGateway } from './tunnel-gateway.js';
import { Socks5Server } from './socks5-server.js';
import { buildClashSubscriptionYaml, subscriptionPath } from './clash-subscription.js';
import { createRegionResolver } from './region-resolver.js';
import { applyRuntimeSettings, saveRuntimeSettings } from './runtime-settings.js';
import { publicLimitFields, LIMIT_SPEC, UNLIMITED } from './limit-spec.js';
import { loadManifest, requestUpgrade } from './upgrade.js';
import { appendChunk, cleanupStaleUploads, completeUpload, createUpload } from './resumable-upload.js';
import { Store } from '../store.js';
import { createMcpRouter } from '../mcp/server.js';
import { JOB_STATUS } from '../protocol.js';
import { cleanupAgentPackages, createAgentPackage, privatePackageFile } from './agent-package.js';
import { PROJECT_ROOT } from '../config/index.js';
import { Logger, randomId, nowIso, clamp, randomToken } from '../utils.js';

export async function startHub(config) {
  applyRuntimeSettings(config);
  if (config.socks5?.enabled && !config.socks5.subscriptionToken) {
    config.socks5.subscriptionToken = randomToken(32);
    saveRuntimeSettings(config);
  }
  const logger = new Logger({
    level: config.hub.logLevel,
    file: path.join(config.hub.dataDir, 'logs', 'hub.log'),
  });
  const store = new Store(config.hub.dataDir, logger);
  const capabilityAuth = createCapabilityAuth(config, logger);
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    next();
  });
  const jsonParser = express.json({ limit: '8mb' });
  app.use((req, res, next) => {
    // 文件上传走原始流，不能先被 JSON parser 消费（.json 文件会被浏览器标成 application/json）
    if (req.method === 'POST' && /\/files\/upload(\/chunk)?\/?$/.test(req.path)) return next();
    return jsonParser(req, res, next);
  });

  const server = http.createServer(app);
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const gateway = new AgentGateway({ httpServer: server, config, store, logger, capabilityAuth });
  const jobs = new JobManager({ gateway, store, config, logger });
  const files = new FileManager({ gateway, store, config, logger });
  const tunnels = new TunnelGateway({ httpServer: server, config, store, logger, agentGateway: gateway });
  const socks5 = new Socks5Server({ config, store, logger, agentGateway: gateway, tunnelGateway: tunnels });
  if (config.socks5?.enabled) {
    try {
      socks5.start();
    } catch (error) {
      logger.error(`SOCKS5 启动失败: ${error.message}`);
    }
  }

  const requestToken = (req) => {
    const header = String(req.get('authorization') || '');
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    return bearer || String(req.query.token || '').trim();
  };

  const resolvePrincipal = (req) => {
    const token = requestToken(req);
    if (!token) return null;
    if (token === config.auth.adminToken) {
      return { type: 'admin', isAdmin: true, ownerId: null, capabilities: '*', limits: {}, exp: null };
    }
    if (capabilityAuth.enabled) {
      const claims = capabilityAuth.verifyCapabilityToken(token);
      if (claims) return capabilityAuth.principalFromClaims(claims);
    }
    return null;
  };

  const adminAuth = (req, res, next) => {
    const principal = resolvePrincipal(req);
    if (!principal) {
      res.status(401).json({ success: false, message: 'invalid token' });
      return;
    }
    req.principal = principal;
    next();
  };

  const requireAdmin = (req, res, next) => {
    if (req.principal?.isAdmin) return next();
    return res.status(403).json({ success: false, message: '需要平台管理员权限', code: 'ADMIN_REQUIRED' });
  };

  const requireCapability = (capability) => (req, res, next) => {
    if (capabilityAuth.hasCapability(req.principal, capability)) return next();
    return res.status(403).json({
      success: false,
      message: `当前账号未开通能力: ${capability}`,
      code: 'CAPABILITY_REQUIRED',
      capability,
    });
  };

  const canSeeAgent = (principal, agent) => {
    if (!principal || !agent) return false;
    if (principal.isAdmin) return true;
    const owner = agent.ownerId ?? null;
    return Boolean(owner) && owner === principal.ownerId;
  };

  const jobOwnerId = (job) => job?.ownerId ?? store.getAgent(job?.clientId)?.ownerId ?? null;
  const canSeeJob = (principal, job) => {
    if (!principal || !job) return false;
    if (principal.isAdmin) return true;
    const owner = jobOwnerId(job);
    return Boolean(owner) && owner === principal.ownerId;
  };
  const visibleAgentIds = (principal) =>
    new Set(store.listAgents().filter((agent) => canSeeAgent(principal, agent)).map((agent) => agent.id));

  const apiPathOf = (req) => {
    try {
      return new URL(req.originalUrl, 'http://localhost').pathname;
    } catch {
      return req.path;
    }
  };

  const ADMIN_ONLY_PREFIXES = [
    '/api/config',
    '/api/settings',
    '/api/agent-config',
    '/api/agent-package',
    '/api/revoked',
    '/api/socks5',
    '/api/tunnels',
    '/api/forwards',
  ];

  const capabilityFor = (method, path) => {
    if (path === '/api/clients' && method === 'GET') return 'client.list';
    if (/^\/api\/clients\/[^/]+$/.test(path)) {
      if (method === 'GET') return 'client.info';
      if (method === 'PATCH' || method === 'DELETE') return 'client.manage';
    }
    if (/^\/api\/clients\/[^/]+\/latency$/.test(path) && method === 'GET') return 'client.info';
    if (/^\/api\/clients\/[^/]+\/jobs$/.test(path) && method === 'GET') return 'job.manage';
    if (/^\/api\/clients\/[^/]+\/exec$/.test(path) && method === 'POST') return 'terminal.exec';
    if (/^\/api\/clients\/[^/]+\/shell-session$/.test(path) && method === 'POST') return 'terminal.session';
    if (/^\/api\/clients\/[^/]+\/upgrade$/.test(path) && method === 'POST') return 'client.manage';
    if (/^\/api\/clients\/[^/]+\/files$/.test(path)) return method === 'DELETE' ? 'file.write' : 'file.read';
    if (/^\/api\/clients\/[^/]+\/files\/(read|tail)$/.test(path) && method === 'GET') return 'file.read';
    if (/^\/api\/clients\/[^/]+\/files\/write$/.test(path) && method === 'POST') return 'file.write';
    if (/^\/api\/clients\/[^/]+\/files\/upload(\/.*)?$/.test(path) && method === 'POST') return 'file.transfer';
    if (/^\/api\/clients\/[^/]+\/files\/download$/.test(path) && method === 'GET') return 'file.transfer';
    if (/^\/api\/jobs(\/|$)/.test(path)) return 'job.manage';
    if (path === '/api/transfers' && method === 'GET') return 'job.manage';
    if (path === '/api/audit' && method === 'GET') return 'client.info';
    return null;
  };

  const capabilityGate = (req, res, next) => {
    if (!req.principal) return res.status(401).json({ success: false, message: 'invalid token' });
    if (req.principal.isAdmin) return next();
    const path = apiPathOf(req);
    if (path === '/api/downloads' || path === '/api/agent-versions' || path === '/api/capabilities') return next();
    if (
      ADMIN_ONLY_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)) ||
      /^\/api\/clients\/[^/]+\/(unrevoke|tunnel-command)$/.test(path)
    ) {
      return requireAdmin(req, res, next);
    }
    const capability = capabilityFor(req.method.toUpperCase(), path);
    if (!capability) {
      return res.status(403).json({ success: false, message: '当前账号无权访问该接口', code: 'FORBIDDEN' });
    }
    return requireCapability(capability)(req, res, next);
  };

  const clientScope = (req, res, next) => {
    const path = apiPathOf(req);
    if (/^\/api\/clients\/[^/]+\/unrevoke$/.test(path)) return next();
    const agent = store.findAgent(req.params.id);
    if (!agent || !canSeeAgent(req.principal, agent)) {
      return res.status(404).json({ success: false, message: 'client not found' });
    }
    req.agent = agent;
    next();
  };

  const jobScope = (req, res, next) => {
    const job = store.getJob(req.params.id);
    if (!job || !canSeeJob(req.principal, job)) {
      return res.status(404).json({ success: false, message: 'job not found' });
    }
    req.job = job;
    next();
  };

  const downloadsDir = path.join(PROJECT_ROOT, 'public', 'downloads');

  const isPrivateIp = (ip) =>
    /^10\./.test(ip) ||
    /^192\.168\./.test(ip) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip);

  const extractPrimaryIp = (agent) => {
    const interfaces = agent?.info?.network;
    const candidates = [];
    if (Array.isArray(interfaces)) {
      for (const iface of interfaces) {
        for (const addr of iface.addrs || []) {
          const value = String(addr).split('/')[0];
          if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) continue;
          if (value.startsWith('127.') || value.startsWith('169.254.') || value === '0.0.0.0') continue;
          candidates.push(value);
        }
      }
    }
    // 优先展示真正的内网地址，避免把 169.254.x 这种自动地址当成主 IP。
    return candidates.find(isPrivateIp) || candidates[0] || String(agent?.remoteAddress || '').replace(/^::ffff:/, '');
  };

  const withDisplay = (agent, includeInfo = true) => {
    const { info, tokenHash, ...rest } = agent;
    return {
      ...rest,
      ...(includeInfo ? { info: info || {} } : {}),
      name: agent.displayName || agent.name,
      displayName: agent.displayName || '',
      // 客户名：安装包 config.json 里的 name，重命名后仍然保留，用于分组。
      group: agent.name || agent.hostname || agent.id,
      primaryIp: extractPrimaryIp(agent),
    };
  };

  const asyncHandler = (fn) => (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'ops-hub',
      version: '0.1.0',
      onlineClients: gateway.listOnline().length,
      totalClients: store.listAgents().length,
      time: nowIso(),
    });
  });

  const safeEqualText = (left, right) => {
    const a = Buffer.from(String(left || ''));
    const b = Buffer.from(String(right || ''));
    if (!a.length || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  };

  const regionResolver = createRegionResolver();

  // 公开订阅地址：token 在 URL 路径里，不依赖 admin/mcp token，方便 Clash Verge 直接拉取。
  // 仅当中央 SOCKS5 服务正在监听时返回配置，避免导入后全是不可用节点。
  const handleSubscription = asyncHandler(async (req, res) => {
    const expected = config.socks5.subscriptionToken || '';
    const token = String(req.params.token || '');
    if (!expected || !safeEqualText(token, expected)) {
      res.status(404).set('Content-Type', 'text/plain; charset=utf-8').send('not found');
      return;
    }
    if (!config.socks5.enabled || !socks5.status().enabled) {
      res.status(503).set('Content-Type', 'text/plain; charset=utf-8').send('socks5 service is disabled');
      return;
    }
    const centralAllowed = config.socks5.allowedClients;
    const onlineAgents = store
      .listAgents()
      .filter((agent) => gateway.getConnection(agent.id))
      .filter((agent) => !Array.isArray(centralAllowed) || centralAllowed.includes(agent.id));
    // 订阅节点名只按客户端实际公网出口 IP 反查地区，不使用面板备注名。
    const regionLabels = await regionResolver.resolveLabels(onlineAgents.map((agent) => agent.remoteAddress));
    const clients = onlineAgents.map((agent, index) => ({
      id: agent.id,
      name: regionLabels[index] || '未知地区',
      hostname: agent.hostname || '',
      // 备注为「仲星」的客户端是海外出口，订阅规则里单独放进 OPS-HUB-OVERSEAS 组。
      overseas:
        String(agent.displayName || '').trim() === '仲星' ||
        String(agent.name || '').trim() === '仲星',
    }));
    const yaml = buildClashSubscriptionYaml({ clients, socks5: config.socks5 });
    res.set('Content-Type', 'text/yaml; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    // Clash Verge 用 Content-Disposition 的 filename 作为配置名；中文必须按 RFC 5987 编码。
    res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent('校园安装')}`);
    res.send(yaml);
    const forwarded = String(req.get('x-real-ip') || req.get('x-forwarded-for') || '').split(',')[0].trim();
    store.audit('socks5.subscription.fetch', {
      remoteAddress: forwarded || req.socket.remoteAddress || '',
      clients: clients.length,
    });
  });
  app.get(['/sub/:token', '/sub/:token/clash.yaml'], handleSubscription);

  app.use('/api', adminAuth);

  app.get('/api/auth/check', (req, res) => {
    res.json({ ok: true, principal: capabilityAuth.publicPrincipal(req.principal) });
  });

  app.get('/api/me', (req, res) => {
    const principal = req.principal;
    let modules = ['clients', 'tasks', 'downloads', 'proxy', 'revoked', 'settings'];
    if (!principal.isAdmin) {
      const visible = ['downloads'];
      if (capabilityAuth.hasCapability(principal, 'client.list')) visible.unshift('clients');
      if (capabilityAuth.hasCapability(principal, 'job.manage')) visible.push('tasks');
      modules = [...new Set(visible)];
    }
    res.json({
      success: true,
      principal: capabilityAuth.publicPrincipal(principal),
      catalog: capabilityAuth.capabilities,
      accountsEnabled: capabilityAuth.enabled,
      modules,
    });
  });

  app.get('/api/capabilities', (_req, res) => {
    res.json({ success: true, capabilities: capabilityAuth.capabilities });
  });

  app.use('/api', capabilityGate);
  app.use('/api/clients/:id', clientScope);
  app.use('/api/jobs/:id', jobScope);

  app.get('/api/config', (_req, res) => {
    res.json({
      hub: {
        host: config.hub.host,
        port: config.hub.port,
        publicUrl: config.hub.publicUrl,
        dataDir: config.hub.dataDir,
      },
      limits: config.limits,
      // 面板可改的运行时限额，附当前占用情况，方便判断要不要调
      runtime: {
        limits: publicLimitFields(config.limits),
        activeJobs: jobs.activeCounts(),
      },
      tunnel: {
        enabled: Boolean(config.tunnel?.enabled),
        allowedCidrs: config.tunnel?.allowedCidrs || [],
        allowedPorts: config.tunnel?.allowedPorts || [],
      },
      security: {
        allowedUploadRoots: config.security.allowedUploadRoots,
        requireApprovalForDangerous: config.security.requireApprovalForDangerous,
      },
    });
  });

  // 面板「设置」页：只返回会卡住运维动作的几项
  app.get('/api/settings', (_req, res) => {
    res.json({
      success: true,
      limits: publicLimitFields(config.limits, { onlyExposed: true }),
      activeJobs: jobs.activeCounts(),
      // agent 侧默认值，提示用户两边要一致
      agentDefaults: { maxConcurrentJobs: -1 },
      settingsFile: path.join(config.hub.dataDir, 'settings.json'),
      configFile: config.__file,
    });
  });

  app.put('/api/settings', (req, res) => {
    const body = req.body || {};
    const incoming = body.limits || {};
    const applied = {};
    const rejected = [];
    for (const key of Object.keys(LIMIT_SPEC)) {
      if (incoming[key] === undefined) continue;
      const value = Number(incoming[key]);
      const spec = LIMIT_SPEC[key];
      // -1 = 不限制，只对允许不限的项放行
      const unlimited = value === UNLIMITED && spec.min === UNLIMITED;
      if (!unlimited && (!Number.isFinite(value) || value < spec.min || value > spec.max)) {
        const lower = spec.min === UNLIMITED ? `-1 或 ${spec.min + 1}` : spec.min;
        rejected.push(`${key} 必须在 ${lower} - ${spec.max} 之间（-1 = 不限制）`);
        continue;
      }
      config.limits[key] = unlimited ? UNLIMITED : Math.round(value);
      applied[key] = config.limits[key];
    }
    if (rejected.length) {
      // 有非法项就不落盘，避免存进半套配置
      return res.status(400).json({ success: false, message: rejected.join('；'), rejected });
    }
    if (!Object.keys(applied).length) {
      return res.status(400).json({ success: false, message: '没有需要更新的字段' });
    }
    saveRuntimeSettings(config);
    store.audit('settings.update', { applied, by: 'web' });
    logger.info(`运行时限额已更新: ${JSON.stringify(applied)}`);
    res.json({
      success: true,
      applied,
      limits: publicLimitFields(config.limits, { onlyExposed: true }),
      note: '已立即生效，容器重启后仍保留（写入 data/settings.json）。客户端默认不设限，这里改的是服务端侧的额度。',
    });
  });

  app.get('/api/agent-versions', (_req, res) => {
    const manifest = loadManifest();
    if (!manifest) {
      return res.status(404).json({ success: false, message: 'agent manifest not found' });
    }
    res.json({ success: true, ...manifest });
  });

  // 账号中心调用：用当前账号的服务器地址/签名注册令牌/标签在核心原站生成临时安装包，
  // 返回原站 downloads/private 下载地址（解决第三方域名下载被安全软件拦截的问题）。
  app.post('/api/accounts/agent-package', asyncHandler(async (req, res) => {
    const body = req.body || {};
    const os = String(body.os || '').trim().toLowerCase();
    const arch = String(body.arch || '').trim().toLowerCase();
    if (!os || !arch) {
      return res.status(400).json({ success: false, message: 'os and arch are required' });
    }
    if (body.server !== undefined && String(body.server).trim() && !/^wss?:\/\//i.test(String(body.server).trim())) {
      return res.status(400).json({ success: false, message: 'server must be a ws:// or wss:// URL' });
    }
    if (body.enrollmentToken !== undefined && !String(body.enrollmentToken).trim()) {
      return res.status(400).json({ success: false, message: 'enrollmentToken is empty' });
    }
    try {
      const pkg = await createAgentPackage(config, {
        os,
        arch,
        name: body.name || '',
        tags: Array.isArray(body.tags) ? body.tags : [],
        server: body.server || '',
        enrollmentToken: body.enrollmentToken || '',
        extraConfig: body.extraConfig && typeof body.extraConfig === 'object' && !Array.isArray(body.extraConfig) ? body.extraConfig : null,
      });
      store.audit('agent.package.accounts', {
        os: pkg.os,
        arch: pkg.arch,
        filename: pkg.filename,
        sha256: pkg.sha256,
        name: String(body.name || '').slice(0, 120),
        tags: Array.isArray(body.tags) ? body.tags.map(String).slice(0, 30) : [],
      });
      res.json({ success: true, package: pkg });
    } catch (error) {
      res.status(400).json({ success: false, message: error.message || '生成安装包失败' });
    }
  }));

  app.post('/api/clients/:id/upgrade', (req, res) => {
    const result = requestUpgrade({
      config,
      store,
      gateway,
      clientId: req.params.id,
      logger,
    });
    if (result.error) {
      const status = result.error === 'client not found' ? 404 : result.error === 'client is offline' ? 409 : 400;
      return res.status(status).json({ success: false, message: result.error });
    }
    res.json({ success: true, ...result });
  });

  const ensureSubscriptionToken = () => {
    if (!config.socks5.subscriptionToken) {
      config.socks5.subscriptionToken = randomToken(32);
      saveRuntimeSettings(config);
    }
    return config.socks5.subscriptionToken;
  };

  const socks5Info = () => {
    const st = socks5.status();
    const subscriptionToken = ensureSubscriptionToken();
    const counts = st.streamCounts || {};
    const tunnelList = tunnels.list();
    const tunnelStreams = new Map();
    for (const t of tunnelList) {
      const live = (t.streams || []).length;
      if (!live) continue;
      tunnelStreams.set(t.clientId, (tunnelStreams.get(t.clientId) || 0) + live);
    }

    const centralAllowed = config.socks5.allowedClients;
    const encAllowed = config.tunnel?.encryptedClients;
    const fwdAllowed = config.tunnel?.forwardClients;

    return {
      ...st,
      publicHost: config.socks5.publicHost || '',
      token: config.socks5.token || '',
      subscriptionToken,
      subscriptionPath: subscriptionPath(subscriptionToken),
      maxStreamsPerClient: Number(config.socks5.maxStreamsPerClient) > 0 ? Number(config.socks5.maxStreamsPerClient) : -1,
      idleTimeoutSec: Number(config.socks5.idleTimeoutSec) || 1800,
      tunnels: tunnelList.length,
      // 三种模式各自的白名单是否放开
      modeAllowAll: {
        central: !Array.isArray(centralAllowed),
        encrypted: !Array.isArray(encAllowed),
        forward: !Array.isArray(fwdAllowed),
      },
      clients: store
        .listAgents()
        .filter((agent) => gateway.getConnection(agent.id))
        .map((agent) => {
          const central = !Array.isArray(centralAllowed) || centralAllowed.includes(agent.id);
          const enc = !Array.isArray(encAllowed) || encAllowed.includes(agent.id);
          const fwd = !Array.isArray(fwdAllowed) || fwdAllowed.includes(agent.id);
          return {
            id: agent.id,
            name: agent.displayName || agent.name || agent.hostname || agent.id,
            hostname: agent.hostname || '',
            version: agent.version || '',
            remoteAddress: agent.remoteAddress || '',
            // 兼容旧字段
            proxyEnabled: central,
            // 三模式独立开关
            modes: { central, encrypted: enc, forward: fwd },
            activeStreams: (counts[agent.id] || 0) + (tunnelStreams.get(agent.id) || 0),
            centralStreams: counts[agent.id] || 0,
            tunnelStreams: tunnelStreams.get(agent.id) || 0,
          };
        }),
    };
  };

  // ===== 三种模式的独立开关 =====
  // mode: central  → socks5.allowedClients
  //       encrypted→ tunnel.encryptedClients
  //       forward  → tunnel.forwardClients
  const MODE_KEYS = {
    central: { obj: () => config.socks5, key: 'allowedClients' },
    encrypted: { obj: () => config.tunnel, key: 'encryptedClients' },
    forward: { obj: () => config.tunnel, key: 'forwardClients' },
  };

  function modeState(mode) {
    const m = MODE_KEYS[mode];
    if (!m) return null;
    const container = m.obj();
    const list = container[m.key];
    const allowAll = !Array.isArray(list);
    return { container, key: m.key, list, allowAll };
  }

  app.post('/api/socks5/modes/:mode/clients/:id', (req, res) => {
    const mode = String(req.params.mode || '');
    const st = modeState(mode);
    if (!st) return res.status(400).json({ success: false, message: 'invalid mode' });

    const clientId = String(req.params.id || '').trim();
    const agent = store.findAgent(clientId);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });

    const enabled = Boolean(req.body?.enabled);
    let list = Array.isArray(st.list) ? [...st.list] : store.listAgents().map((a) => a.id);
    if (enabled) {
      if (!list.includes(agent.id)) list.push(agent.id);
    } else {
      list = list.filter((id) => id !== agent.id);
    }
    st.container[st.key] = list;
    saveRuntimeSettings(config);
    store.audit('mode.client.toggle', { mode, clientId: agent.id, enabled });
    res.json({ success: true, socks5: socks5Info() });
  });

  app.post('/api/socks5/modes/:mode/clients', (req, res) => {
    const mode = String(req.params.mode || '');
    const st = modeState(mode);
    if (!st) return res.status(400).json({ success: false, message: 'invalid mode' });
    const enabled = Boolean(req.body?.enabled);
    st.container[st.key] = enabled ? undefined : [];
    saveRuntimeSettings(config);
    store.audit('mode.clients.bulk', { mode, enabled });
    res.json({ success: true, socks5: socks5Info() });
  });


  app.get('/api/socks5', (_req, res) => {
    res.json({ success: true, socks5: socks5Info() });
  });

  // 测客户端延时：在 agent 的 WebSocket 上做一次 RPC 往返。
  // 走的是和命令同一条链路，测出来就是「hub 到该客户端的实际往返延迟」。
  // 多测几次取最小值，避开偶发抖动（TCP 排队、GC 停顿）。
  app.get('/api/clients/:id/latency', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    if (!gateway.getConnection(agent.id)) {
      return res.status(409).json({ success: false, message: '客户端不在线' });
    }
    const rounds = Math.min(Math.max(Number(req.query.rounds) || 3, 1), 10);
    try {
      const result = await gateway.pingLatency(agent.id, { rounds });
      res.json({ success: true, clientId: agent.id, ...result });
    } catch (error) {
      res.status(502).json({ success: false, message: error.message });
    }
  }));

  app.post('/api/socks5/enable', (req, res) => {
    try {
      if (!config.socks5.token) config.socks5.token = randomToken(32);
      config.socks5.enabled = true;
      if (config.socks5.enabled && socks5.status().enabled) socks5.stop();
      socks5.start();
      saveRuntimeSettings(config);
      store.audit('socks5.enable', { host: config.socks5.host, port: config.socks5.port });
      res.json({ success: true, socks5: socks5Info() });
    } catch (error) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  app.post('/api/socks5/disable', (_req, res) => {
    config.socks5.enabled = false;
    socks5.stop();
    saveRuntimeSettings(config);
    res.json({ success: true, socks5: socks5Info() });
  });

  app.post('/api/socks5/token', (_req, res) => {
    config.socks5.token = randomToken(32);
    saveRuntimeSettings(config);
    store.audit('socks5.token.rotate', {});
    res.json({ success: true, socks5: socks5Info() });
  });

  app.post('/api/socks5/subscription-token', (_req, res) => {
    config.socks5.subscriptionToken = randomToken(32);
    saveRuntimeSettings(config);
    store.audit('socks5.subscription.rotate', {});
    res.json({ success: true, socks5: socks5Info() });
  });

  app.put('/api/socks5', (req, res) => {
    const body = req.body || {};
    const next = { ...config.socks5 };
    try {
      if (body.publicHost !== undefined) next.publicHost = String(body.publicHost || '').trim();
      if (body.host !== undefined) next.host = String(body.host || '0.0.0.0').trim();
      if (body.port !== undefined) {
        const port = Number(body.port);
        if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('端口无效');
        next.port = port;
      }
      if (body.token !== undefined) {
        const token = String(body.token || '').trim();
        if (token.length < 16) throw new Error('token 至少 16 个字符');
        next.token = token;
      }
      if (body.maxStreamsPerClient !== undefined) {
        const value = Number(body.maxStreamsPerClient);
        // -1 = 不限制，与 limits.maxConcurrentJobsPerClient 的约定一致
        if (!Number.isInteger(value) || (value !== -1 && (value < 1 || value > 128))) {
          throw new Error('最大流数 -1（不限制）或 1-128');
        }
        next.maxStreamsPerClient = value;
      }
      if (body.idleTimeoutSec !== undefined) {
        const value = Number(body.idleTimeoutSec);
        if (!Number.isInteger(value) || value < 60 || value > 86400) throw new Error('空闲超时 60-86400 秒');
        next.idleTimeoutSec = value;
      }
      if (typeof body.enabled === 'boolean') next.enabled = body.enabled;
      const changed = JSON.stringify(next) !== JSON.stringify(config.socks5);
      if (changed && socks5.status().enabled) socks5.stop();
      config.socks5 = next;
      if (config.socks5.enabled) socks5.start();
      saveRuntimeSettings(config);
      store.audit('socks5.settings.update', {
        host: next.host,
        port: next.port,
        publicHost: next.publicHost,
        enabled: next.enabled,
      });
      res.json({ success: true, socks5: socks5Info() });
    } catch (error) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  app.get('/api/tunnels', (req, res) => {
    const clientId = String(req.query.clientId || '').trim();
    const list = tunnels.list().filter((item) => !clientId || item.clientId === clientId);
    res.json({ success: true, count: list.length, tunnels: list });
  });

  // ===== 端口转发配置（模式③）=====
  // 转发本身跑在用户自己机器上，这里只记录配置，供面板展示与撤销
  app.get('/api/forwards', (_req, res) => {
    res.json({ success: true, forwards: config.forwards || [] });
  });

  app.post('/api/forwards', (req, res) => {
    const clientId = String(req.body?.clientId || '').trim();
    const targetPort = Number(req.body?.targetPort);
    const localPort = Number(req.body?.localPort);
    if (!clientId) return res.status(400).json({ success: false, message: 'clientId is required' });
    if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
      return res.status(400).json({ success: false, message: 'invalid targetPort' });
    }
    if (!Number.isInteger(localPort) || localPort <= 0 || localPort > 65535) {
      return res.status(400).json({ success: false, message: 'invalid localPort' });
    }
    const agent = store.findAgent(clientId);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });

    const list = Array.isArray(config.forwards) ? [...config.forwards] : [];
    const exists = list.find((f) => f.clientId === clientId && f.targetPort === targetPort);
    if (exists) {
      exists.localPort = localPort;
      exists.createdAt = exists.createdAt || new Date().toISOString();
    } else {
      list.push({
        id: `fw_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        clientId,
        clientName: agent.displayName || agent.name || agent.hostname || clientId,
        targetPort,
        localPort,
        createdAt: new Date().toISOString(),
      });
    }
    config.forwards = list;
    saveRuntimeSettings(config);
    store.audit('forward.add', { clientId, targetPort, localPort });
    res.json({ success: true, forwards: config.forwards });
  });

  app.delete('/api/forwards/:id', (req, res) => {
    const id = String(req.params.id || '');
    const list = Array.isArray(config.forwards) ? config.forwards : [];
    const next = list.filter((f) => f.id !== id);
    if (next.length === list.length) {
      return res.status(404).json({ success: false, message: 'forward not found' });
    }
    config.forwards = next;
    saveRuntimeSettings(config);
    store.audit('forward.remove', { id });
    res.json({ success: true, forwards: config.forwards });
  });

  app.post('/api/tunnels/:id/close', (req, res) => {
    const blockSec = Number(req.body?.blockSeconds) || 0;
    const ok = tunnels.close(String(req.params.id || ''), blockSec);
    if (!ok) return res.status(404).json({ success: false, message: 'tunnel not found' });
    res.json({ success: true, blockSeconds: blockSec });
  });

  app.post('/api/clients/:id/tunnel-command', (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });

    let serverUrl = String(config.hub.publicUrl || '').replace(/\/agent$/, '/agent/tunnel');
    if (!/\/agent\/tunnel$/.test(serverUrl)) serverUrl = `${serverUrl.replace(/\/+$/, '')}/agent/tunnel`;

    if (req.body?.socks5) {
      const port = Number(req.body.socks5.port || 1080);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return res.status(400).json({ success: false, message: `invalid local port: ${req.body.socks5.port}` });
      }
      const user = String(req.body.socks5.user || '').trim();
      const pass = String(req.body.socks5.pass || '');
      const parts = [
        'ops-agent.exe tunnel',
        `--server ${serverUrl}`,
        `--token ${config.tunnel.token}`,
        `--client ${agent.id}`,
        `--socks5 ${port}`,
      ];
      if (user) parts.push(`--socks5-user ${user}`);
      if (pass) parts.push(`--socks5-pass ${pass}`);
      if (req.body.socks5.userSelect) parts.push('--socks5-user-select');
      return res.json({
        success: true,
        mode: 'socks5',
        command: parts.join(' '),
        serverUrl,
        port,
      });
    }

    const forwards = Array.isArray(req.body?.forwards) ? req.body.forwards : [];
    if (!forwards.length) {
      return res.status(400).json({ success: false, message: 'forwards is required' });
    }
    const parts = [];
    for (const item of forwards.slice(0, 16)) {
      const local = Number(item.local);
      const port = Number(item.port);
      const host = String(item.host || '127.0.0.1').trim();
      if (!Number.isInteger(local) || local <= 0 || local > 65535) {
        return res.status(400).json({ success: false, message: `invalid local port: ${item.local}` });
      }
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return res.status(400).json({ success: false, message: `invalid target port: ${item.port}` });
      }
      if (!host) {
        return res.status(400).json({ success: false, message: 'target host is required' });
      }
      parts.push(`--forward ${local}=${host}:${port}`);
    }
    const command = [
      'ops-agent.exe tunnel',
      `--server ${serverUrl}`,
      `--token ${config.tunnel.token}`,
      `--client ${agent.id}`,
      ...parts,
    ].join(' ');
    res.json({ success: true, mode: 'forward', command, serverUrl, forwards: forwards.length });
  });

  app.get('/api/downloads', (_req, res) => {
    const files = [];
    try {
      for (const name of fs.readdirSync(downloadsDir)) {
        if (!/\.(zip|tar\.gz|exe|msi)$/i.test(name)) continue;
        const stat = fs.statSync(path.join(downloadsDir, name));
        files.push({ name, size: stat.size, url: `/downloads/${encodeURIComponent(name)}` });
      }
    } catch {
      // 目录不存在时返回空列表
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    res.json({ success: true, files });
  });

  app.get('/api/agent-config', (req, res) => {
    const os = req.query.os === 'linux' ? 'linux' : 'windows';
    const agentConfig = {
      server: config.hub.publicUrl,
      enrollmentToken: config.auth.enrollmentToken,
      agentToken: '',
      clientId: '',
      name: '',
      tags: [os],
      spoolDir: '',
      allowedRoots: os === 'windows' ? ['C:\\', 'D:\\'] : ['/var/log', '/opt', '/home'],
      maxSpoolMB: -1,
      maxConcurrentJobs: -1,
      maxTransferKBps: 0,
      insecureSkipVerify: false,
      caFile: '',
      proxy: '',
      heartbeatIntervalSec: 15,
      allowPublicTargets: true,
      disableRemoteUpgrade: false,
    };
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ops-agent-${os}-config.json"`);
    res.send(JSON.stringify(agentConfig, null, 2));
  });

  app.get('/api/clients', (req, res) => {
    const clients = store
      .listAgents({ tag: req.query.tag, status: req.query.status, query: req.query.query })
      .filter((agent) => canSeeAgent(req.principal, agent))
      .map((agent) => withDisplay(agent, false));
    res.json({ success: true, count: clients.length, clients });
  });

  app.get('/api/revoked', (_req, res) => {
    const revoked = Object.entries(store.state.revoked || {})
      .map(([id, value]) => ({
        id,
        revokedAt: typeof value === 'string' ? value : value?.revokedAt || null,
      }))
      .sort((a, b) => String(b.revokedAt || '').localeCompare(String(a.revokedAt || '')));
    res.json({ success: true, count: revoked.length, revoked });
  });

  app.get('/api/clients/:id', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    if (req.query.refresh === '1' && gateway.isOnline(agent.id)) {
      try {
        // 和 agent 上线时保持一致，只取页面用到的部分。
        // 不带 include 会让 agent 跑 PowerShell 探测 caps（冷启动 1~2 秒），点击切换会更卡。
        const info = await files.clientInfo(agent.id, { include: ['disks', 'network', 'cpu'] });
        store.updateAgent(agent.id, { info });
      } catch (error) {
        logger.warn(`刷新 ${agent.id} 信息失败: ${error.message}`);
      }
    }
    const fresh = store.getAgent(agent.id);
    res.json({ success: true, client: withDisplay(fresh) });
  }));

  app.patch('/api/clients/:id', (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    const name = String(req.body?.name || '').trim().slice(0, 120);
    if (!name) return res.status(400).json({ success: false, message: 'name is required' });
    store.updateAgent(agent.id, { displayName: name });
    store.audit('agent.rename', { clientId: agent.id, name, previous: agent.displayName || agent.name });
    res.json({ success: true, client: withDisplay(store.getAgent(agent.id)) });
  });

  app.delete('/api/clients/:id', (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    store.removeAgent(agent.id);
    store.revokeAgent(agent.id);
    gateway.kick(agent.id, 'client deleted');
    store.audit('agent.delete', { clientId: agent.id, name: agent.name });
    res.json({ success: true });
  });

  app.post('/api/clients/:id/unrevoke', (req, res) => {
    const id = String(req.params.id || '');
    if (!store.isRevoked(id)) return res.status(404).json({ success: false, message: 'client not revoked' });
    store.unrevokeAgent(id);
    store.audit('agent.unrevoke', { clientId: id });
    res.json({ success: true });
  });

  app.get('/api/clients/:id/jobs', (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    res.json({ success: true, jobs: jobs.listJobs({ clientId: agent.id, limit: 100 }) });
  });

  app.post('/api/clients/:id/shell-session', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    const action = String(req.body?.action || '').trim();
    if (!['open', 'list', 'close'].includes(action)) {
      return res.status(400).json({ success: false, message: 'action must be open/list/close' });
    }
    const params = action === 'open'
      ? { shell: req.body?.shell || '', cwd: req.body?.cwd || '' }
      : action === 'close'
        ? { sessionId: req.body?.sessionId || '' }
        : {};
    const result = await gateway.rpc(agent.id, `shell.session.${action}`, params, 20000);
    res.json({ success: true, ...(result && typeof result === 'object' ? result : { result }) });
  }));

  app.post('/api/clients/:id/exec', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    const job = await jobs.startJob(agent.id, {
      command: req.body.command,
      shell: req.body.shell,
      cwd: req.body.cwd,
      env: req.body.env,
      timeoutMs: req.body.timeoutMs,
      detached: Boolean(req.body.detached),
      sessionId: req.body.sessionId || '',
      scriptFile: req.body.scriptFile || '',
      approveDangerous: Boolean(req.body.approveDangerous),
      createdBy: 'web',
    });
    res.json({ success: true, job });
  }));

  app.get('/api/jobs', (req, res) => {
    const principal = req.principal;
    const requestedClient = req.query.clientId ? store.findAgent(req.query.clientId) : null;
    const clientId = requestedClient ? requestedClient.id : req.query.clientId;
    if (clientId && !principal.isAdmin) {
      const agent = store.getAgent(clientId) || store.findAgent(clientId);
      if (!agent || !canSeeAgent(principal, agent)) {
        return res.json({ success: true, jobs: [] });
      }
    }
    res.json({
      success: true,
      jobs: jobs.listJobs({
        clientId,
        status: req.query.status,
        limit: clamp(req.query.limit || 100, 1, 500),
        filterFn: principal.isAdmin ? null : (job) => canSeeJob(principal, job),
      }),
    });
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = store.getJob(req.params.id);
    if (!job) return res.status(404).json({ success: false, message: 'job not found' });
    res.json({ success: true, job });
  });

  app.get('/api/jobs/:id/output', (req, res) => {
    try {
      const result = jobs.getOutput(
        req.params.id,
        Number(req.query.offset || 0),
        clamp(req.query.maxBytes || 64 * 1024, 1024, config.limits.maxReadBytes),
      );
      res.json({ success: true, ...result });
    } catch (error) {
      res.status(404).json({ success: false, message: error.message });
    }
  });

  // 任务输出实时推送（SSE）。终端用它替代 600ms 轮询；不可用时前端会退回轮询。
  app.get('/api/jobs/:id/stream', (req, res) => {
    const job = store.getJob(req.params.id);
    if (!job) return res.status(404).json({ success: false, message: 'job not found' });
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    let offset = Math.max(0, Number(req.query.offset) || 0);
    let ended = false;
    let timer = null;
    let lastPing = Date.now();
    const terminal = new Set([
      JOB_STATUS.EXITED,
      JOB_STATUS.FAILED,
      JOB_STATUS.CANCELLED,
      JOB_STATUS.INTERRUPTED,
      JOB_STATUS.LOST,
    ]);
    const send = (event, data) => {
      if (ended || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const cleanup = () => {
      if (timer) clearInterval(timer);
      timer = null;
      if (res.writableEnded || ended) return;
      ended = true;
      try {
        res.end();
      } catch {
        // ignore
      }
    };
    const drain = () => {
      for (let i = 0; i < 64; i += 1) {
        const out = jobs.getOutput(req.params.id, offset, 64 * 1024);
        if (!out.text) break;
        offset = out.nextOffset;
        send('output', { text: out.text, nextOffset: offset, size: out.size });
        if (out.eof) break;
      }
    };
    const tick = () => {
      try {
        const current = store.getJob(req.params.id);
        if (!current) {
          send('error', { message: 'job removed' });
          cleanup();
          return;
        }
        drain();
        if (terminal.has(current.status)) {
          send('status', {
            status: current.status,
            exitCode: current.exitCode ?? null,
            signal: current.signal || null,
            endedAt: current.endedAt || null,
            error: current.error || null,
            outputBytes: current.outputBytes ?? null,
            truncated: Boolean(current.truncated),
          });
          cleanup();
          return;
        }
        if (Date.now() - lastPing > 15_000) {
          lastPing = Date.now();
          if (!res.writableEnded) res.write(': ping\n\n');
        }
      } catch (error) {
        send('error', { message: error.message });
        cleanup();
      }
    };
    timer = setInterval(tick, 100);
    timer.unref?.();
    req.on('close', cleanup);
    res.on('error', cleanup);
    tick();
  });

  app.post('/api/jobs/:id/cancel', (req, res) => {
    try {
      res.json({ success: true, ...jobs.cancelJob(req.params.id, 'web') });
    } catch (error) {
      res.status(404).json({ success: false, message: error.message });
    }
  });

  app.get('/api/transfers', (req, res) => {
    const principal = req.principal;
    const list = Object.values(store.state.transfers)
      .filter((transfer) => {
        if (principal.isAdmin) return true;
        const owner = transfer.ownerId ?? store.getAgent(transfer.clientId)?.ownerId ?? null;
        return Boolean(owner) && owner === principal.ownerId;
      })
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, clamp(req.query.limit || 100, 1, 500));
    res.json({ success: true, transfers: list });
  });

  app.get('/api/audit', (req, res) => {
    const limit = clamp(req.query.limit || 100, 1, 1000);
    const principal = req.principal;
    if (principal.isAdmin) {
      return res.json({ success: true, audit: store.listAudit(limit) });
    }
    const visible = visibleAgentIds(principal);
    const rows = store
      .listAudit(Math.max(limit * 5, 1000))
      .filter((row) => (row.clientId && visible.has(row.clientId)) || row.ownerId === principal.ownerId);
    return res.json({ success: true, audit: rows.slice(0, limit) });
  });

  // 文件浏览
  app.get('/api/clients/:id/files', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    const result = await files.listDir(agent.id, {
      path: req.query.path || (agent.os?.toLowerCase().includes('windows') ? 'C:\\' : '/'),
      pattern: req.query.pattern || '',
      recursive: req.query.recursive === '1',
      maxEntries: clamp(req.query.maxEntries || 500, 1, 5000),
    });
    res.json({ success: true, ...result });
  }));

  app.delete('/api/clients/:id/files', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    if (!req.query.path) return res.status(400).json({ success: false, message: 'path is required' });
    const result = await files.deletePath(agent.id, {
      path: req.query.path,
      recursive: req.query.recursive === '1',
    });
    res.json({ success: true, ...result });
  }));

  app.get('/api/clients/:id/files/read', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    const result = await files.readFile(agent.id, {
      path: req.query.path,
      offset: Number(req.query.offset || 0),
      maxBytes: clamp(req.query.maxBytes || 64 * 1024, 1024, config.limits.maxReadBytes),
      encoding: req.query.encoding || 'auto',
    });
    res.json({ success: true, ...result });
  }));

  app.get('/api/clients/:id/files/tail', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    const result = await files.tailFile(agent.id, {
      path: req.query.path,
      lines: clamp(req.query.lines || 200, 1, config.limits.maxTailLines),
      cursor: req.query.cursor || null,
      encoding: req.query.encoding || 'auto',
    });
    res.json({ success: true, ...result });
  }));

  app.post('/api/clients/:id/files/write', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    const result = await files.writeFile(agent.id, {
      path: req.body.path,
      content: req.body.content,
      encoding: req.body.encoding || 'utf-8',
      append: Boolean(req.body.append),
      createDirs: req.body.createDirs !== false,
    });
    res.json({ success: true, ...result });
  }));

  app.post('/api/clients/:id/files/upload', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    const remotePath = String(req.query.path || req.body?.path || '');
    if (!remotePath) return res.status(400).json({ success: false, message: 'path is required' });
    const tmp = path.join(config.hub.dataDir, 'staging', `${randomId('upload')}.bin`);
    try {
      await pipeline(req, fs.createWriteStream(tmp));
      const result = await files.upload(agent.id, {
        localPath: tmp,
        remotePath,
        overwrite: req.query.overwrite === '1',
        createDirs: req.query.createDirs !== '0',
        actor: 'web',
      });
      res.json({ success: true, ...result });
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
  }));

  app.post('/api/clients/:id/files/upload/init', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    try {
      const result = createUpload({
        config,
        clientId: agent.id,
        remotePath: String(req.body?.path || ''),
        size: req.body?.size,
      });
      res.json({ success: true, ...result });
    } catch (error) {
      res.status(error.status || 400).json({ success: false, message: error.message });
    }
  }));

  app.post('/api/clients/:id/files/upload/chunk', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    const uploadId = String(req.query.uploadId || '');
    const offset = Number(req.query.offset || 0);
    try {
      const result = await appendChunk({
        config,
        clientId: agent.id,
        uploadId,
        offset,
        stream: req,
      });
      res.json({ success: true, ...result });
    } catch (error) {
      if (req.destroyed || res.destroyed) return;
      const body = { success: false, message: error.message };
      if (error.received !== undefined) body.received = error.received;
      res.status(error.status || 500).json(body);
    }
  }));

  app.post('/api/clients/:id/files/upload/complete', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    try {
      const result = await completeUpload({
        config,
        files,
        clientId: agent.id,
        uploadId: String(req.body?.uploadId || ''),
        overwrite: req.body?.overwrite !== false,
      });
      res.json({ success: true, ...result });
    } catch (error) {
      const body = { success: false, message: error.message };
      if (error.received !== undefined) body.received = error.received;
      res.status(error.status || 500).json(body);
    }
  }));

  app.get('/api/clients/:id/files/download', asyncHandler(async (req, res) => {
    const agent = store.findAgent(req.params.id);
    if (!agent) return res.status(404).json({ success: false, message: 'client not found' });
    if (!req.query.path) return res.status(400).json({ success: false, message: 'path is required' });
    const result = await files.download(agent.id, {
      remotePath: req.query.path,
      actor: 'web',
    });
    res.download(result.localPath, path.basename(result.localPath));
  }));

  // Private time-limited Agent installer generated by the MCP tool
  app.get('/downloads/private/:token/:file', (req, res) => {
    const file = privatePackageFile(config, req.params.token, req.params.file);
    if (!file) return res.status(404).send('Not found');
    res.download(file);
  });

  // MCP endpoint
  app.use(createMcpRouter({ config, gateway, jobs, files, store, logger, tunnels, socks5, capabilityAuth }));

  // 静态管理界面（Vue + Ant Design Vue 构建产物，见 web/）
  // 下载目录单独挂载，保留 /downloads/<安装包> 的旧地址。
  app.use('/downloads', express.static(path.join(PROJECT_ROOT, 'public', 'downloads')));
  app.use(express.static(path.join(PROJECT_ROOT, 'web', 'dist'), { index: 'index.html' }));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/mcp') || req.path === '/agent') {
      return next();
    }
    res.sendFile(path.join(PROJECT_ROOT, 'web', 'dist', 'index.html'));
  });

  app.use((error, _req, res, _next) => {
    logger.error('HTTP error', error);
    if (!res.headersSent) res.status(500).json({ success: false, message: error.message });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.hub.port, config.hub.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  logger.info(`ops-hub listening on http://${config.hub.host}:${address.port}`);
  logger.info(`agent websocket: ${config.hub.publicUrl} (local path /agent)`);
  logger.info(`MCP endpoint: http://<hub>/mcp (Bearer auth)`);
  try { cleanupAgentPackages(config); } catch (error) { logger.warn('清理旧客户端安装包失败', error.message); }

  const pruneTimer = setInterval(() => {
    try {
      const removed = store.pruneJobs({ keep: 500, maxAgeDays: 30 });
      if (removed) logger.info(`清理旧任务 ${removed} 个`);
    } catch (error) {
      logger.warn('清理旧任务失败', error.message);
    }
  }, 6 * 60 * 60 * 1000);
  pruneTimer.unref?.();

  try {
    const removed = cleanupStaleUploads(config);
    if (removed) logger.info(`清理过期上传分片 ${removed} 个`);
  } catch (error) {
    logger.warn('清理过期上传分片失败', error.message);
  }

  const uploadCleanupTimer = setInterval(() => {
    try {
      const removed = cleanupStaleUploads(config);
      if (removed) logger.info(`清理过期上传分片 ${removed} 个`);
    } catch (error) {
      logger.warn('清理过期上传分片失败', error.message);
    }
  }, 60 * 60 * 1000);
  uploadCleanupTimer.unref?.();

  const packageCleanupTimer = setInterval(() => {
    try { cleanupAgentPackages(config); } catch (error) { logger.warn('清理旧客户端安装包失败', error.message); }
  }, 60 * 60 * 1000);
  packageCleanupTimer.unref?.();

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(pruneTimer);
    clearInterval(packageCleanupTimer);
    clearInterval(uploadCleanupTimer);
    logger.info('shutting down...');
    socks5.stop();
    tunnels.shutdown();
    jobs.close();
    gateway.close();
    store.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => server.close(resolve));
  };

  return {
    app,
    server,
    store,
    gateway,
    jobs,
    files,
    tunnels,
    socks5,
    logger,
    close,
    address,
  };
}
