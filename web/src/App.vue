<template>
  <div v-if="!ready" class="boot-loading">
    <a-spin size="large" />
  </div>
  <a-config-provider v-else :locale="zhCN" :theme="themeConfig">
    <a-app>
      <LoginView v-if="!auth.token" />
      <AppLayout v-else />
    </a-app>
  </a-config-provider>
</template>

<script setup>
import { onMounted, ref } from 'vue';
import zhCN from 'ant-design-vue/es/locale/zh_CN';
import { theme } from 'ant-design-vue';
import { auth, clearToken, setToken } from './stores/auth.js';
import { api } from './api/http.js';
import LoginView from './views/LoginView.vue';
import AppLayout from './components/layout/AppLayout.vue';

const ready = ref(!auth.token);

const themeConfig = {
  algorithm: theme.darkAlgorithm,
  token: {
    colorPrimary: '#3fb6ff',
    colorInfo: '#3fb6ff',
    colorSuccess: '#3ddc97',
    colorWarning: '#ffd166',
    colorError: '#ff6b6b',
    colorBgLayout: '#0f1419',
    colorBgContainer: '#171e26',
    colorBgElevated: '#1d2630',
    colorBorder: '#2a3542',
    colorBorderSecondary: '#26313d',
    colorText: '#d7e0ea',
    colorTextSecondary: '#8494a7',
    borderRadius: 8,
    fontFamily:
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif',
  },
};

function stripTokenFromUrl() {
  history.replaceState(null, '', location.pathname + location.hash);
}

async function applyUrlToken(token) {
  stripTokenFromUrl();
  setToken(token);
  try {
    await api('/api/auth/check');
  } catch (error) {
    clearToken(error?.status === 401 ? 'Token 无效' : error.message || '登录失败');
  } finally {
    ready.value = true;
  }
}

onMounted(async () => {
  const urlToken = new URLSearchParams(location.search).get('token');
  if (urlToken) {
    await applyUrlToken(urlToken);
    return;
  }
  if (!auth.token) {
    ready.value = true;
    return;
  }
  try {
    await api('/api/auth/check');
  } catch {
    // 401 已由 api 层清掉 token 并写入错误信息。
  } finally {
    ready.value = true;
  }
});
</script>

<style scoped>
.boot-loading {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #0f1419;
}
</style>
