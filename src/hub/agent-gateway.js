import { EventEmitter } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import { MSG, PROTOCOL_VERSION, FEATURE_LIST, BINARY_KIND, decodeBinaryFrame } from '../protocol.js';
import { hashToken } from '../store.js';
import { nowIso, randomId, randomToken } from '../utils.js';

const CLIENT_ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;

export class AgentGateway extends EventEmitter {
  constructor({ httpServer, config, store, logger, capabilityAuth = null }) {
    super();
    this.config = config;
    this.store = store;
    this.logger = logger;
    this.capabilityAuth = capabilityAuth;
    this.connections = new Map(); // clientId -> connection
    this.pendingRpc = new Map(); // requestId -> { resolve, reject, timer, clientId }
    this.helloTimers = new Map(); // ws -> timer
    this.streamIds = new Set();
    this.nextStreamId = 1;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: Math.max(16 * 1024 * 1024, Number(config.limits.maxChunkBytes) * 8 || 0),
      perMessageDeflate: false,
    });

    httpServer.on('upgrade', (req, socket, head) => {
      let pathname;
      try {
        pathname = new URL(req.url, 'http://localhost').pathname;
      } catch {
        socket.destroy();
        return;
      }
      if (pathname !== '/agent') {
        // /agent/tunnel 由 TunnelGateway 处理，不能在这里销毁
        if (pathname !== '/agent/tunnel') socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit('connection', ws, req);
      });
    });

    this.wss.on('connection', (ws, req) => this._onConnection(ws, req));

    this.heartbeatTimer = setInterval(() => this._checkHeartbeats(), 10_000);
    this.heartbeatTimer.unref?.();
  }

  _onConnection(ws, req) {
    ws.isAlive = true;
    // nginx 会带上 X-Real-IP；没有时退回直连地址。
    const forwarded = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    ws.remoteAddress = forwarded || req.socket.remoteAddress;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        if (!ws.clientId) {
          ws.close(4003, 'hello required');
          return;
        }
        const frame = decodeBinaryFrame(raw);
        if (frame) {
          this._onBinaryFrame(ws.clientId, frame);
          return;
        }
        this.emit('stream', ws.clientId, raw);
        return;
      }
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        this.logger.warn('收到非法 JSON 消息，关闭连接');
        ws.close(4002, 'invalid json');
        return;
      }
      this._onMessage(ws, msg);
    });
    ws.on('close', () => this._onClose(ws));
    ws.on('error', (error) => {
      this.logger.warn('agent websocket error', error.message);
    });

    const timer = setTimeout(() => {
      if (!ws.clientId) ws.close(4003, 'hello timeout');
    }, 15_000);
    timer.unref?.();
    this.helloTimers.set(ws, timer);
  }

  _onBinaryFrame(clientId, frame) {
    const header = frame.header || {};
    switch (frame.kind) {
      case BINARY_KIND.EXEC_CHUNK:
        this.emit(MSG.EXEC_CHUNK, clientId, { ...header, dataBuffer: frame.payload });
        break;
      case BINARY_KIND.FILE_DOWNLOAD_CHUNK:
        this.emit(MSG.FILE_DOWNLOAD_CHUNK, clientId, { ...header, rawData: frame.payload });
        break;
      default:
        this.logger.debug(`未知二进制帧 kind=${frame.kind}`);
    }
  }

  _onMessage(ws, msg) {
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === MSG.HELLO) {
      this._handleHello(ws, msg);
      return;
    }

    if (!ws.clientId) {
      ws.close(4003, 'hello required');
      return;
    }

    const conn = this.connections.get(ws.clientId);
    if (conn) conn.lastSeen = Date.now();

    switch (msg.type) {
      case MSG.HEARTBEAT:
        this.store.updateAgent(ws.clientId, { lastSeen: nowIso(), status: 'online' });
        this._send(ws, {
          type: MSG.HEARTBEAT_ACK,
          ts: Date.now(),
          serverTime: nowIso(),
        });
        break;

      case 'agent.info':
        this.store.updateAgent(ws.clientId, { info: msg.info || {}, status: 'online' });
        break;

      case MSG.RPC_RESULT:
        this._resolveRpc(msg);
        break;

      case MSG.EXEC_STARTED:
      case MSG.EXEC_CHUNK:
      case MSG.EXEC_EXIT:
      case MSG.EXEC_ERROR:
      case MSG.EXEC_LOST:
        this.emit(msg.type, ws.clientId, msg);
        break;

      case MSG.FILE_UPLOAD_READY:
      case MSG.FILE_UPLOAD_ACK:
      case MSG.FILE_UPLOAD_DONE:
      case MSG.FILE_UPLOAD_ERROR:
      case MSG.FILE_DOWNLOAD_CHUNK:
      case MSG.FILE_DOWNLOAD_DONE:
      case MSG.FILE_DOWNLOAD_ERROR:
        this.emit(msg.type, ws.clientId, msg);
        break;

      default:
        this.logger.debug('未知 agent 消息', msg.type);
    }
  }

  _handleHello(ws, msg) {
    const fail = (reason) => {
      this._send(ws, { type: MSG.HELLO_ERROR, message: reason });
      ws.close(4003, reason);
    };

    if (Number(msg.protocolVersion) > PROTOCOL_VERSION) {
      fail(`protocol version not supported: ${msg.protocolVersion}`);
      return;
    }
    const clientId = String(msg.clientId || '').trim();
    if (!CLIENT_ID_RE.test(clientId)) {
      fail('invalid clientId');
      return;
    }
    const machineId = String(msg.machineId || '').slice(0, 200);
    const machineFingerprint = String(msg.machineFingerprint || '').slice(0, 200);
    if (this.store.isRevoked(clientId)) {
      this.store.audit('agent.auth.failed', {
        clientId,
        remoteAddress: ws.remoteAddress,
        reason: 'client revoked',
      });
      fail('client revoked');
      return;
    }

    let agent = this.store.getAgent(clientId);
    let issuedToken = null;

    // 同一个 clientId 只能属于同一台机器。整机克隆/拷贝 agent-state.json 后，
    // 第二台机器会带着同一个 clientId 连上来，此时拒绝并留下审计，避免两台互相顶掉。
    if (
      agent &&
      ((agent.machineId && machineId && agent.machineId !== machineId) ||
        (agent.machineFingerprint &&
          machineFingerprint &&
          agent.machineFingerprint !== machineFingerprint))
    ) {
      this.store.audit('agent.id.conflict', {
        clientId,
        remoteAddress: ws.remoteAddress,
        reason: 'machine fingerprint mismatch',
        hostname: String(msg.hostname || '').slice(0, 200),
        knownHostname: String(agent.hostname || '').slice(0, 200),
      });
      fail('client id already used by another machine');
      return;
    }

    const enrollmentToken = String(msg.enrollmentToken || '');
    const legacyEnrollmentOk = Boolean(
      this.config.auth.enrollmentToken && enrollmentToken === this.config.auth.enrollmentToken,
    );
    const fingerprintOk = Boolean(
      agent &&
      agent.machineFingerprint &&
      machineFingerprint &&
      agent.machineFingerprint === machineFingerprint,
    );
    let ownerId = agent?.ownerId ?? null;
    let enrollmentClaims = null;
    const checkSignedEnrollment = (forRecovery, existingAgent) => {
      if (!this.capabilityAuth?.enabled) return { error: 'invalid enrollment token' };
      const claims = this.capabilityAuth.verifyEnrollmentToken(enrollmentToken);
      if (!claims) return { error: 'invalid enrollment token' };
      if (!claims.jti) return { error: 'invalid enrollment token' };
      if (this.store.isEnrollmentJtiUsed(claims.jti)) return { error: 'invalid enrollment token' };
      if (existingAgent) {
        // 旧版/系统名下客户端（ownerId 为空）首次安装账号专属包时允许绑定到当前账号；
        // 已绑定其他账号的客户端不能被别的账号的 enrollment token 抢走。
        if (existingAgent.ownerId != null && existingAgent.ownerId !== claims.ownerId) {
          return { error: 'invalid enrollment token' };
        }
      }
      if (claims.maxClients !== null) {
        const owned = this.store
          .listAgents()
          .filter((item) => item.ownerId === claims.ownerId && (!existingAgent || item.id !== existingAgent.id)).length;
        if (owned >= Math.max(0, claims.maxClients)) return { error: 'client limit reached' };
      }
      return { claims };
    };

    if (agent && agent.tokenHash) {
      const tokenOk = Boolean(msg.agentToken) && hashToken(msg.agentToken) === agent.tokenHash;
      // 同一台机器丢了 agent-state.json（重装、还原、reset-id）时，允许用 enrollmentToken 换发新 token。
      let canRecover = false;
      if (!tokenOk && fingerprintOk) {
        if (legacyEnrollmentOk && agent.ownerId == null) {
          canRecover = true;
        } else if (!legacyEnrollmentOk) {
          const result = checkSignedEnrollment(true, agent);
          if (result.claims) {
            enrollmentClaims = result.claims;
            canRecover = true;
          } else if (result.error === 'client limit reached') {
            fail(result.error);
            return;
          }
        }
      }
      if (!tokenOk && !canRecover) {
        this.store.audit('agent.auth.failed', {
          clientId,
          remoteAddress: ws.remoteAddress,
          reason: 'bad agent token',
        });
        fail('invalid agent token');
        return;
      }
      if (canRecover) {
        if (enrollmentClaims) {
          if (!this.store.useEnrollmentJti(enrollmentClaims.jti, enrollmentClaims.exp)) {
            fail('invalid enrollment token');
            return;
          }
          ownerId = enrollmentClaims.ownerId;
          agent.ownerId = ownerId;
        }
        issuedToken = randomToken(32);
        agent.tokenHash = hashToken(issuedToken);
        this.store.upsertAgent(agent);
        this.store.audit('agent.token.reissued', { clientId, remoteAddress: ws.remoteAddress, ownerId });
      } else if (tokenOk && agent.ownerId == null && enrollmentToken && !legacyEnrollmentOk) {
        // 已有 agentToken 的旧版系统客户端（例如历史上用全局 enrollmentToken 接入的机器）：
        // 安装账号专属安装包后，用包内新的签名 enrollmentToken 把该客户端绑定到当前账号。
        const result = checkSignedEnrollment(true, agent);
        if (result.error === 'client limit reached') {
          fail(result.error);
          return;
        }
        if (result.claims) {
          if (!this.store.useEnrollmentJti(result.claims.jti, result.claims.exp)) {
            fail('invalid enrollment token');
            return;
          }
          enrollmentClaims = result.claims;
          ownerId = result.claims.ownerId;
          agent.ownerId = ownerId;
          this.store.upsertAgent(agent);
          this.store.audit('agent.owner.bound', { clientId, ownerId, remoteAddress: ws.remoteAddress });
        }
      }
    } else {
      if (legacyEnrollmentOk) {
        ownerId = null;
      } else {
        const result = checkSignedEnrollment(false, agent);
        if (!result.claims) {
          this.store.audit('agent.auth.failed', {
            clientId,
            remoteAddress: ws.remoteAddress,
            reason: 'bad enrollment token',
          });
          fail(result.error || 'invalid enrollment token');
          return;
        }
        enrollmentClaims = result.claims;
        ownerId = result.claims.ownerId;
      }
      if (!agent) {
        if (this.store.listAgents().length >= this.config.hub.maxClients) {
          fail('too many clients');
          return;
        }
        agent = {
          id: clientId,
          name: String(msg.name || msg.hostname || clientId).slice(0, 200),
          hostname: String(msg.hostname || '').slice(0, 200),
          os: String(msg.os || '').slice(0, 100),
          arch: String(msg.arch || '').slice(0, 50),
          version: String(msg.version || '').slice(0, 50),
          tags: Array.isArray(msg.tags) ? msg.tags.map(String).slice(0, 30) : [],
          status: 'online',
          info: {},
          machineId,
          machineFingerprint,
          features: Array.isArray(msg.features) ? msg.features.map(String).slice(0, 64) : [],
          caps: msg.caps && typeof msg.caps === 'object' ? msg.caps : null,
          ownerId,
          createdAt: nowIso(),
        };
      }
      issuedToken = randomToken(32);
      agent.tokenHash = hashToken(issuedToken);
      agent.ownerId = ownerId;
      if (enrollmentClaims) {
        if (!this.store.useEnrollmentJti(enrollmentClaims.jti, enrollmentClaims.exp)) {
          fail('invalid enrollment token');
          return;
        }
      }
      this.store.upsertAgent(agent);
      this.store.audit('agent.enrolled', { clientId, remoteAddress: ws.remoteAddress, ownerId });
    }

    // 同一个 clientId 只保留最新连接
    const old = this.connections.get(clientId);
    if (old && old.ws !== ws) {
      this.logger.warn(`client ${clientId} 被新连接替换 (${ws.remoteAddress})`);
      try {
        old.ws.close(4001, 'replaced by new connection');
      } catch {
        // ignore
      }
      this.connections.delete(clientId);
    }

    const oldTimer = this.helloTimers.get(ws);
    if (oldTimer) {
      clearTimeout(oldTimer);
      this.helloTimers.delete(ws);
    }

    ws.clientId = clientId;
    const conn = {
      clientId,
      ws,
      remoteAddress: ws.remoteAddress,
      connectedAt: Date.now(),
      lastSeen: Date.now(),
    };
    this.connections.set(clientId, conn);

    agent = this.store.updateAgent(clientId, {
      status: 'online',
      connected: true,
      lastSeen: nowIso(),
      remoteAddress: ws.remoteAddress,
      name: String(msg.name || agent.name || msg.hostname || clientId).slice(0, 200),
      hostname: String(msg.hostname || agent.hostname || '').slice(0, 200),
      os: String(msg.os || agent.os || '').slice(0, 100),
      arch: String(msg.arch || agent.arch || '').slice(0, 50),
      version: String(msg.version || agent.version || '').slice(0, 50),
      machineId: machineId || agent.machineId || '',
      machineFingerprint: machineFingerprint || agent.machineFingerprint || '',
      tags: Array.isArray(msg.tags) ? msg.tags.map(String).slice(0, 30) : agent.tags || [],
      ownerId: agent.ownerId ?? null,
      features: Array.isArray(msg.features) ? msg.features.map(String).slice(0, 64) : agent.features || [],
      caps: msg.caps && typeof msg.caps === 'object' ? msg.caps : agent.caps || null,
    });

    this._send(ws, {
      type: MSG.HELLO_ACK,
      protocolVersion: PROTOCOL_VERSION,
      clientId,
      agentToken: issuedToken || undefined,
      heartbeatIntervalSec: this.config.hub.heartbeatIntervalSec,
      features: FEATURE_LIST,
      serverTime: nowIso(),
    });

    this.store.audit('agent.online', {
      clientId,
      name: agent?.name,
      remoteAddress: ws.remoteAddress,
    });
    this.logger.info(`agent online: ${clientId} (${ws.remoteAddress})`);
    this.emit('agent:online', agent, msg);

    // 拉一次完整信息，不阻塞 hello
    this.rpc(clientId, 'client.info', { include: ['disks', 'network', 'cpu'] }, 15000)
      .then((info) => {
        this.store.updateAgent(clientId, { info: info || {} });
      })
      .catch((error) => this.logger.debug(`获取 ${clientId} 信息失败: ${error.message}`));
  }

  _resolveRpc(msg) {
    const pending = this.pendingRpc.get(msg.requestId);
    if (!pending) return;
    this.pendingRpc.delete(msg.requestId);
    clearTimeout(pending.timer);
    if (msg.ok) pending.resolve(msg.result);
    else pending.reject(new Error(msg.error || 'agent rpc failed'));
  }

  _onClose(ws) {
    const timer = this.helloTimers.get(ws);
    if (timer) {
      clearTimeout(timer);
      this.helloTimers.delete(ws);
    }
    const clientId = ws.clientId;
    if (!clientId) return;
    const conn = this.connections.get(clientId);
    if (!conn || conn.ws !== ws) return;
    this.connections.delete(clientId);

    this.store.updateAgent(clientId, {
      status: 'offline',
      connected: false,
      lastSeen: nowIso(),
    });
    for (const [requestId, pending] of this.pendingRpc.entries()) {
      if (pending.clientId === clientId) {
        clearTimeout(pending.timer);
        this.pendingRpc.delete(requestId);
        pending.reject(new Error('agent disconnected'));
      }
    }
    this.store.audit('agent.offline', { clientId });
    this.logger.info(`agent offline: ${clientId}`);
    this.emit('agent:offline', clientId);
  }

  _checkHeartbeats() {
    const timeout = this.config.hub.heartbeatTimeoutSec * 1000;
    const now = Date.now();
    for (const [clientId, conn] of this.connections.entries()) {
      if (now - conn.lastSeen > timeout) {
        this.logger.warn(`agent heartbeat timeout: ${clientId}`);
        try {
          conn.ws.terminate();
        } catch {
          // ignore
        }
        this.connections.delete(clientId);
        this.store.updateAgent(clientId, {
          status: 'offline',
          connected: false,
          lastSeen: nowIso(),
        });
        this.emit('agent:offline', clientId);
      }
    }
  }

  _send(ws, msg) {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch (error) {
      this.logger.warn('发送 agent 消息失败', error.message);
      return false;
    }
  }

  send(clientId, msg) {
    const conn = this.connections.get(clientId);
    if (!conn) return false;
    return this._send(conn.ws, msg);
  }

  supports(clientId, feature) {
    const agent = this.store.getAgent(clientId);
    return Boolean(agent && Array.isArray(agent.features) && agent.features.includes(feature));
  }

  sendBinary(clientId, data) {
    const conn = this.connections.get(clientId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
    try {
      conn.ws.send(Buffer.isBuffer(data) ? data : Buffer.from(data), { binary: true });
      return true;
    } catch (error) {
      this.logger.warn('发送二进制消息失败', error.message);
      return false;
    }
  }

  isOnline(clientId) {
    return this.connections.has(clientId);
  }

  getConnection(clientId) {
    return this.connections.get(clientId) || null;
  }

  // 测链路延时：直接用 WebSocket 协议层 ping/pong。
  // 这是纯网络往返，不含 agent 处理命令的时间，才是用户感知的「延迟」。
  // 连测多次取最小值，避开偶发排队抖动。
  async pingLatency(clientId, { rounds = 3, timeoutMs = 5000 } = {}) {
    const conn = this.connections.get(clientId);
    if (!conn) throw new Error('客户端不在线');
    const ws = conn.ws;
    if (!ws || ws.readyState !== 1) throw new Error('WebSocket 未就绪');

    const samples = [];
    // 串行 ping，每轮单独等待自己的 pong。
    // ws 库的 'pong' 事件不带序号，所以必须一轮一轮来，且每轮在发出 ping 前
    // 把上一轮残留的监听清掉，否则会拿到上一轮的 pong 得到 1ms 这种假值。
    for (let i = 0; i < rounds; i += 1) {
      const ms = await new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          ws.removeListener('pong', onPong);
        };
        const finish = (err, value) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (err) reject(err);
          else resolve(value);
        };
        const timer = setTimeout(() => finish(new Error('ping 超时')), timeoutMs);
        const onPong = () => finish(null, Number(process.hrtime.bigint() - startedAt) / 1e6);
        // 先挂监听再计时，减少建监听本身的耗时计入
        ws.once('pong', onPong);
        const startedAt = process.hrtime.bigint();
        try {
          ws.ping();
        } catch (error) {
          finish(error);
        }
      });
      samples.push(Number(ms.toFixed(1)));
      // 轮间留一点间隔，避免上一轮的 pong 还在路上
      if (i < rounds - 1) await new Promise((r) => setTimeout(r, 60));
    }

    // 丢弃明显异常的采样：低于 0.5ms（本地回环都没这么快收到真实网络 pong）
    // 或超过中位数 10 倍的抖动值，避免显示误导性的数字。
    const positive = samples.filter((v) => v >= 0.5);
    const pool = positive.length ? positive : samples;
    const sorted = [...pool].sort((a, b) => a - b);
    return {
      samples,
      min: sorted[0],
      median: sorted[Math.floor(sorted.length / 2)],
      max: sorted[sorted.length - 1],
      latencyMs: sorted[0],
    };
  }

  send(clientId, msg) {
    const conn = this.connections.get(clientId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
    try {
      conn.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  allocStreamId() {
    for (let i = 0; i < 10000; i += 1) {
      const id = this.nextStreamId;
      this.nextStreamId = this.nextStreamId >= 0xffffffff ? 1 : this.nextStreamId + 1;
      if (!this.streamIds.has(id)) {
        this.streamIds.add(id);
        return id;
      }
    }
    return 0;
  }

  releaseStreamId(id) {
    this.streamIds.delete(id);
  }

  sendStream(clientId, payload) {
    const conn = this.connections.get(clientId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
    try {
      conn.ws.send(payload, { binary: true });
      return true;
    } catch {
      return false;
    }
  }

  kick(clientId, reason = 'client revoked') {
    const conn = this.connections.get(clientId);
    if (!conn) return false;
    try {
      conn.ws.close(4004, reason);
    } catch {
      // ignore
    }
    this.connections.delete(clientId);
    return true;
  }

  listOnline() {
    return [...this.connections.keys()];
  }

  rpc(clientId, method, params = {}, timeoutMs = 30_000) {
    if (!this.isOnline(clientId)) {
      return Promise.reject(new Error(`客户端不在线: ${clientId}`));
    }
    const requestId = randomId('rpc');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(requestId);
        reject(new Error(`agent rpc 超时: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingRpc.set(requestId, { resolve, reject, timer, clientId });
      const sent = this.send(clientId, {
        type: MSG.RPC,
        requestId,
        method,
        params,
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingRpc.delete(requestId);
        reject(new Error(`客户端已断开: ${clientId}`));
      }
    });
  }

  close() {
    clearInterval(this.heartbeatTimer);
    for (const conn of this.connections.values()) {
      try {
        conn.ws.terminate();
      } catch {
        // ignore
      }
    }
    this.connections.clear();
    this.wss.close();
  }
}
