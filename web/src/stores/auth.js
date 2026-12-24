import { reactive } from 'vue';

const STORAGE_KEY = 'ops-hub-token';

export const auth = reactive({
  token: localStorage.getItem(STORAGE_KEY) || '',
  // 401 等全局错误信息，展示在登录页上。
  error: '',
});

export function setToken(token) {
  auth.token = String(token || '');
  auth.error = '';
  if (auth.token) localStorage.setItem(STORAGE_KEY, auth.token);
  else localStorage.removeItem(STORAGE_KEY);
}

export function clearToken(message = '') {
  auth.token = '';
  auth.error = message;
  localStorage.removeItem(STORAGE_KEY);
}

export function handleUnauthorized() {
  clearToken('Token 无效或已过期');
}
