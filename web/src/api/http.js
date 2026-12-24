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

export async function api(path, options = {}) {
  const headers = authHeaders(options.headers || {});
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
  if (response.status === 401) {
    handleUnauthorized();
    throw new ApiError('unauthorized', 401);
  }
  const contentType = response.headers.get('content-type') || '';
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
