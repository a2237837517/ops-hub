import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';

class SmtpReader {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.queue = [];
    this.waiters = [];
    this.lines = [];
    this.error = null;
    this.onData = (chunk) => {
      this.buffer += chunk.toString('utf8');
      this._try();
    };
    this.onError = (error) => {
      this.error = error;
      this._flush();
    };
    this.onClose = () => {
      if (!this.error) this.error = new Error('SMTP 连接已关闭');
      this._flush();
    };
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }
  detach() {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
  }
  _try() {
    for (;;) {
      const idx = this.buffer.indexOf('\r\n');
      if (idx < 0) return;
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      const match = /^(\d{3})([ -]?)(.*)$/.exec(line);
      if (!match) continue;
      this.lines.push(line);
      if (match[2] === ' ') {
        const reply = { code: Number(match[1]), lines: this.lines.slice(), text: this.lines.join('\n') };
        this.lines = [];
        if (this.waiters.length) this.waiters.shift().resolve(reply);
        else this.queue.push(reply);
      }
    }
  }
  _flush() {
    while (this.waiters.length) this.waiters.shift().reject(this.error);
  }
  read() {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
}

function onceEvent(emitter, event, timeoutMs, errorEvent = 'error') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('SMTP 连接超时'));
    }, timeoutMs);
    const onOk = (...args) => { cleanup(); resolve(args); };
    const onErr = (error) => { cleanup(); reject(error); };
    const cleanup = () => {
      clearTimeout(timer);
      emitter.off(event, onOk);
      emitter.off(errorEvent, onErr);
    };
    emitter.once(event, onOk);
    emitter.once(errorEvent, onErr);
  });
}

async function smtpCommand(reader, line, expected = [250]) {
  reader.socket.write(`${line}\r\n`);
  const reply = await reader.read();
  if (!expected.includes(reply.code)) {
    throw new Error(`SMTP 命令失败 (${reply.code}): ${reply.text.split('\n').pop()}`);
  }
  return reply;
}

function encodeHeader(value) {
  const text = String(value || '');
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

function wrapBase64(text) {
  const encoded = Buffer.from(String(text), 'utf8').toString('base64');
  return encoded.replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

function extractAddress(value) {
  const text = String(value || '').trim();
  const match = /<([^>]+)>/.exec(text);
  return (match ? match[1] : text).trim();
}

function buildMessage({ from, fromName, to, subject, text, html }) {
  const boundary = `ops-${crypto.randomBytes(8).toString('hex')}`;
  const fromHeader = fromName ? `${encodeHeader(fromName)} <${from}>` : from;
  const headers = [
    `From: ${fromHeader}`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomBytes(12).toString('hex')}@${from.split('@')[1] || 'localhost'}>`,
    'MIME-Version: 1.0',
  ];
  let body;
  if (html) {
    body = [
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(text || ''),
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(html),
      '',
      `--${boundary}--`,
      '',
    ].join('\r\n');
  } else {
    body = [
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(text || ''),
      '',
    ].join('\r\n');
  }
  return `${headers.join('\r\n')}\r\n${body}`;
}

export function isEmailConfigured(cfg) {
  return Boolean(cfg && String(cfg.host || '').trim() && String(cfg.from || '').trim());
}

export async function sendMail(cfg, { to, subject, text, html }) {
  if (!isEmailConfigured(cfg)) {
    throw Object.assign(new Error('邮件服务未配置（需要 SMTP host 和发件人 from）'), { status: 503, code: 'EMAIL_NOT_CONFIGURED' });
  }
  const host = String(cfg.host).trim();
  const port = Number(cfg.port) || 465;
  const timeoutMs = 15000;
  const rejectUnauthorized = cfg.rejectUnauthorized !== false;
  let socket;
  if (cfg.secure !== false) {
    socket = tls.connect({ host, port, servername: host, rejectUnauthorized });
    await onceEvent(socket, 'secureConnect', timeoutMs);
  } else {
    socket = net.connect({ host, port });
    await onceEvent(socket, 'connect', timeoutMs);
  }
  socket.setTimeout(30000, () => socket.destroy(new Error('SMTP 会话超时')));
  let reader = new SmtpReader(socket);
  try {
    const greeting = await reader.read();
    if (greeting.code !== 220) throw new Error(`SMTP 拒绝连接 (${greeting.code})`);
    const heloName = (cfg.from || 'localhost').split('@')[1] || 'localhost';
    let ehlo = await smtpCommand(reader, `EHLO ${heloName}`);
    if (cfg.secure === false && /STARTTLS/i.test(ehlo.text)) {
      await smtpCommand(reader, 'STARTTLS', [220]);
      reader.detach();
      socket = tls.connect({ socket, servername: host, rejectUnauthorized });
      await onceEvent(socket, 'secureConnect', timeoutMs);
      reader = new SmtpReader(socket);
      ehlo = await smtpCommand(reader, `EHLO ${heloName}`);
    } else if (cfg.secure === false && cfg.requireTls) {
      throw new Error('SMTP 服务器不支持 STARTTLS');
    }
    if (cfg.user || cfg.password) {
      const authLine = ehlo.lines.find((line) => /AUTH/i.test(line)) || '';
      if (/PLAIN/i.test(authLine) && !/LOGIN/i.test(authLine)) {
        const token = Buffer.from(`\0${cfg.user || ''}\0${cfg.password || ''}`, 'utf8').toString('base64');
        await smtpCommand(reader, `AUTH PLAIN ${token}`, [235]);
      } else {
        await smtpCommand(reader, 'AUTH LOGIN', [334]);
        await smtpCommand(reader, Buffer.from(String(cfg.user || ''), 'utf8').toString('base64'), [334]);
        await smtpCommand(reader, Buffer.from(String(cfg.password || ''), 'utf8').toString('base64'), [235]);
      }
    }
    const fromAddr = extractAddress(cfg.from);
    await smtpCommand(reader, `MAIL FROM:<${fromAddr}>`, [250]);
    await smtpCommand(reader, `RCPT TO:<${to}>`, [250, 251]);
    await smtpCommand(reader, 'DATA', [354]);
    const message = buildMessage({
      from: fromAddr,
      fromName: cfg.fromName || '',
      to,
      subject,
      text,
      html,
    });
    const dotStuffed = message.replace(/^\./gm, '..');
    socket.write(`${dotStuffed}\r\n.\r\n`);
    const dataReply = await reader.read();
    if (dataReply.code !== 250) throw new Error(`SMTP 发送失败 (${dataReply.code}): ${dataReply.text.split('\n').pop()}`);
    try {
      socket.write('QUIT\r\n');
    } catch {
      // ignore
    }
    return { ok: true, code: dataReply.code };
  } finally {
    try { reader.detach(); } catch { /* ignore */ }
    try { socket.end(); } catch { /* ignore */ }
    setTimeout(() => { try { socket.destroy(); } catch { /* ignore */ } }, 200).unref?.();
  }
}
