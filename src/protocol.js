export const PROTOCOL_VERSION = 1;

// Agent 能力标记（hello / hello_ack 里交换）。旧 agent 不带 features 时走兼容路径。
export const FEATURES = {
  BINARY_CHUNKS: 'binaryChunks',
  DETACHED_JOBS: 'detachedJobs',
  SCRIPT_FILE: 'scriptFile',
  SHELL_AUTO: 'shell.auto',
  SHELL_PWSH: 'shell.pwsh',
  SHELL_SESSION: 'shell.session',
  SYS_WAIT: 'sys.wait',
  SYS_PROCESSES: 'sys.processes',
  SYS_PORTS: 'sys.ports',
  SYS_SERVICES: 'sys.services',
  SYS_SERVICE_ACTION: 'sys.service.action',
  JOB_TIMELINE: 'job.timeline',
};

export const FEATURE_LIST = Object.values(FEATURES);

// 二进制数据帧： [0x4f][kind 1B][headerLen 4B 大端][header JSON][原始数据]
// 与隧道流帧首字节 1~5 区分，避免冲突。
export const BINARY_FRAME_MAGIC = 0x4f;
export const BINARY_KIND = {
  EXEC_CHUNK: 1,
  FILE_UPLOAD_CHUNK: 2,
  FILE_DOWNLOAD_CHUNK: 3,
};

export function encodeBinaryFrame(kind, header, payload = Buffer.alloc(0)) {
  const headerBuf = Buffer.from(JSON.stringify(header || {}), 'utf8');
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const frame = Buffer.allocUnsafe(6 + headerBuf.length + data.length);
  frame[0] = BINARY_FRAME_MAGIC;
  frame[1] = kind;
  frame.writeUInt32BE(headerBuf.length, 2);
  headerBuf.copy(frame, 6);
  data.copy(frame, 6 + headerBuf.length);
  return frame;
}

export function decodeBinaryFrame(buffer) {
  if (!buffer || buffer.length < 6 || buffer[0] !== BINARY_FRAME_MAGIC) return null;
  const kind = buffer[1];
  const headerLen = buffer.readUInt32BE(2);
  if (4 + 2 + headerLen > buffer.length) return null;
  let header = {};
  try {
    header = JSON.parse(buffer.subarray(6, 6 + headerLen).toString('utf8'));
  } catch {
    return null;
  }
  return { kind, header, payload: buffer.subarray(6 + headerLen) };
}

export const MSG = {
  HELLO: 'hello',
  HELLO_ACK: 'hello_ack',
  HELLO_ERROR: 'hello_error',
  HEARTBEAT: 'heartbeat',
  HEARTBEAT_ACK: 'heartbeat_ack',
  RPC: 'rpc',
  RPC_RESULT: 'rpc_result',
  EXEC_START: 'exec.start',
  EXEC_STARTED: 'exec.started',
  EXEC_CHUNK: 'exec.chunk',
  EXEC_CHUNK_ACK: 'exec.chunk.ack',
  EXEC_EXIT: 'exec.exit',
  EXEC_ERROR: 'exec.error',
  EXEC_CANCEL: 'exec.cancel',
  EXEC_RESUME: 'exec.resume',
  EXEC_LOST: 'exec.lost',
  FILE_UPLOAD_START: 'file.upload.start',
  FILE_UPLOAD_READY: 'file.upload.ready',
  FILE_UPLOAD_CHUNK: 'file.upload.chunk',
  FILE_UPLOAD_ACK: 'file.upload.ack',
  FILE_UPLOAD_DONE: 'file.upload.done',
  FILE_UPLOAD_ERROR: 'file.upload.error',
  FILE_DOWNLOAD_START: 'file.download.start',
  FILE_DOWNLOAD_CHUNK: 'file.download.chunk',
  FILE_DOWNLOAD_ACK: 'file.download.ack',
  FILE_DOWNLOAD_DONE: 'file.download.done',
  FILE_DOWNLOAD_ERROR: 'file.download.error',
  FILE_DOWNLOAD_CANCEL: 'file.download.cancel',
};

export const JOB_STATUS = {
  QUEUED: 'queued',
  RUNNING: 'running',
  DISCONNECTED: 'disconnected',
  EXITING: 'exiting',
  EXITED: 'exited',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  INTERRUPTED: 'interrupted',
  LOST: 'lost',
};

export const TRANSFER_STATUS = {
  PENDING: 'pending',
  RUNNING: 'running',
  DONE: 'done',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
};

export function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function decodeCursor(value) {
  if (!value) return null;
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function isDangerousCommand(command, patterns) {
  const text = String(command || '').toLowerCase();
  return (patterns || []).some((pattern) => text.includes(String(pattern).toLowerCase()));
}

// 隧道流帧： [1 字节类型][4 字节 streamId 大端][payload]
export const STREAM = {
  OPEN: 1,
  OPEN_OK: 2,
  OPEN_FAIL: 3,
  DATA: 4,
  CLOSE: 5,
};

export function encodeStreamFrame(type, streamId, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(5);
  header[0] = type;
  header.writeUInt32BE(streamId >>> 0, 1);
  return Buffer.concat([header, payload]);
}

export function decodeStreamFrame(buffer) {
  if (!buffer || buffer.length < 5) return null;
  return {
    type: buffer[0],
    streamId: buffer.readUInt32BE(1),
    payload: buffer.subarray(5),
  };
}
