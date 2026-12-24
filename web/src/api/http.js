import { auth, handleUnauthorized } from '../stores/auth.js';

export class ApiError extends Error {
  constructor(message, status = 0, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

// 相对 document.baseURI 生成地址，兼容 /ops/ 这类反代子路径。
export function apiUrl(path) {
  return new URL(String(path || '').replace(/^\/+/, ''), document.baseURI).toString();
}

function authHeaders(extra = {}) {
  return {
    ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
    ...extra,
  };
}

async function parseJsonSafe(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function requestJson(path, options = {}, explicitToken = null, handleAuth = true) {
  const headers = {
    ...(options.headers || {}),
    ...(explicitToken !== null
      ? explicitToken
        ? { Authorization: `Bearer ${explicitToken}` }
        : {}
      : auth.token
        ? { Authorization: `Bearer ${auth.token}` }
        : {}),
  };
  let body = options.body;
  if (
    body !== undefined &&
    body !== null &&
    typeof body === 'object' &&
    !(body instanceof Blob) &&
    !(body instanceof FormData) &&
    !(body instanceof ArrayBuffer)
  ) {
    headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    body = JSON.stringify(body);
  } else if (typeof body === 'string' && !headers['Content-Type'] && options.json !== false) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(apiUrl(path), { ...options, headers, body });
  const contentType = response.headers.get('content-type') || '';
  if (response.status === 401) {
    const data = contentType.includes('application/json') ? await parseJsonSafe(response) : null;
    if (handleAuth) handleUnauthorized();
    throw new ApiError(data?.message || 'unauthorized', 401, data);
  }
  if (!contentType.includes('application/json')) {
    if (!response.ok) throw new ApiError(`HTTP ${response.status}`, response.status);
    return response;
  }
  const data = await parseJsonSafe(response);
  if (!response.ok) {
    throw new ApiError(data?.message || `HTTP ${response.status}`, response.status, data);
  }
  return data;
}

export async function api(path, options = {}) {
  return requestJson(path, options, null, true);
}

// 用于登录前/临时凭证校验：不读写当前登录态，401 时不触发全局登出。
export async function apiWithToken(token, path, options = {}) {
  return requestJson(path, options, String(token || ''), false);
}

export async function apiBlob(path, options = {}) {
  const response = await fetch(apiUrl(path), {
    ...options,
    headers: authHeaders(options.headers || {}),
  });
  if (response.status === 401) {
    handleUnauthorized();
    throw new ApiError('unauthorized', 401);
  }
  if (!response.ok) {
    const data = await parseJsonSafe(response);
    throw new ApiError(data?.message || `HTTP ${response.status}`, response.status, data);
  }
  return response.blob();
}

export function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  if (filename) link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
