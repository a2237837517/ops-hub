<template>
  <div class="page-panel revoked-view">
    <div class="page-head">
      <div>
        <h2>封禁管理</h2>
        <p class="muted">
          删除客户端时会把 clientId 加入封禁列表。解除后，Agent 下一次重连会自动重新注册。
        </p>
      </div>
      <a-button :loading="loading" @click="loadRevoked">
        <template #icon><ReloadOutlined /></template>
        刷新
      </a-button>
    </div>

    <a-alert v-if="errorText" type="error" :message="errorText" show-icon class="revoked-error" />

    <a-table
      :columns="columns"
      :data-source="revoked"
      :loading="loading"
      :pagination="false"
      row-key="id"
      size="small"
    >
      <template #bodyCell="{ column, record }">
        <template v-if="column.key === 'id'">
          <span class="revoked-id">{{ record.id }}</span>
        </template>
        <template v-else-if="column.key === 'revokedAt'">
          {{ record.revokedAt || '-' }}
        </template>
        <template v-else-if="column.key === 'action'">
          <a-button size="small" @click="unrevoke(record.id)">解除封禁</a-button>
        </template>
      </template>
      <template #emptyText>
        <span class="muted">没有封禁的客户端</span>
      </template>
    </a-table>
  </div>
</template>

<script setup>
import { onMounted, ref } from 'vue';
import { ReloadOutlined } from '@ant-design/icons-vue';
import { App } from 'ant-design-vue';
import { api } from '../api/http.js';
import { confirmDialog } from '../utils/dialog.js';

const { modal, message } = App.useApp();

const revoked = ref([]);
const loading = ref(false);
const errorText = ref('');

const columns = [
  { title: '客户端 ID', key: 'id', dataIndex: 'id' },
  { title: '封禁时间', key: 'revokedAt', dataIndex: 'revokedAt', width: 220 },
  { title: '操作', key: 'action', width: 140 },
];

async function loadRevoked() {
  loading.value = true;
  errorText.value = '';
  try {
    const data = await api('/api/revoked');
    revoked.value = data.revoked || [];
  } catch (error) {
    errorText.value = `加载失败: ${error.message}`;
  } finally {
    loading.value = false;
  }
}

async function unrevoke(id) {
  const ok = await confirmDialog(modal, {
    title: '解除封禁',
    message: `客户端 ID：\n${id}\n\n解除后 Agent 下一次重连会自动重新注册。`,
    confirmText: '解除',
  });
  if (!ok) return;
  try {
    await api(`/api/clients/${encodeURIComponent(id)}/unrevoke`, { method: 'POST' });
    message.success('已解除封禁');
    await loadRevoked();
  } catch (error) {
    message.error(`解除失败: ${error.message}`);
  }
}

onMounted(loadRevoked);
</script>

<style scoped>
.revoked-error {
  margin-bottom: 12px;
}
.revoked-id {
  font-family: 'JetBrains Mono', Consolas, 'Courier New', monospace;
  color: var(--accent);
}
</style>
