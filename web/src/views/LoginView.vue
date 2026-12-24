<template>
  <div class="login-page">
    <a-card class="login-card" :bordered="false">
      <div class="login-brand">
        <CloudServerOutlined class="login-logo" />
        <div>
          <h1>Ops Hub</h1>
          <p>输入管理 Token 登录</p>
        </div>
      </div>
      <a-form layout="vertical" @submit.prevent="submit">
        <a-form-item label="管理 Token">
          <a-input-password
            v-model:value="tokenInput"
            size="large"
            placeholder="admin token"
            autocomplete="current-password"
            allow-clear
            @press-enter="submit"
          />
        </a-form-item>
        <div class="login-error-slot">
          <a-alert v-if="auth.error" type="error" :message="auth.error" show-icon class="login-error" />
        </div>
        <a-button type="primary" html-type="submit" size="large" block :loading="loading">
          登录
        </a-button>
      </a-form>
    </a-card>
  </div>
</template>

<script setup>
import { ref } from 'vue';
import { CloudServerOutlined } from '@ant-design/icons-vue';
import { auth, clearToken, setToken } from '../stores/auth.js';
import { apiWithToken } from '../api/http.js';
import { setEnabledModuleIds } from '../modules/index.js';

const tokenInput = ref('');
const loading = ref(false);

async function submit() {
  const token = tokenInput.value.trim();
  if (!token || loading.value) return;
  loading.value = true;
  auth.error = '';
  try {
    // 先验证再写入登录态，避免错误 Token 触发 LoginView → AppLayout → LoginView 的页面闪烁/跳动。
    await apiWithToken(token, '/api/auth/check');
    let modules = null;
    try {
      const me = await apiWithToken(token, '/api/me');
      modules = me.modules;
    } catch {
      modules = null;
    }
    setEnabledModuleIds(Array.isArray(modules) ? modules : null);
    setToken(token);
  } catch (error) {
    setEnabledModuleIds(null);
    clearToken(error?.status === 401 ? 'Token 无效' : error.message || '登录失败');
  } finally {
    loading.value = false;
  }
}
</script>

<style scoped>
.login-error-slot {
  min-height: 44px;
  margin-bottom: 8px;
  display: flex;
  align-items: flex-start;
}
</style>
