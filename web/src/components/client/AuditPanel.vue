<template>
  <div class="audit-panel">
    <div class="panel-toolbar">
      <span class="muted small-text">最近 200 条与该客户端相关的审计记录</span>
      <a-button size="small" :loading="loading" @click="load">
        <template #icon><ReloadOutlined /></template>
        刷新
      </a-button>
    </div>
    <pre class="terminal-output small">{{ text || '暂无审计记录' }}</pre>
  </div>
</template>

<script setup>
import { ref, watch } from 'vue';
import { ReloadOutlined } from '@ant-design/icons-vue';
import { api } from '../../api/http.js';

const props = defineProps({
  clientId: { type: String, required: true },
});

const text = ref('');
const loading = ref(false);

async function load() {
  const clientId = props.clientId;
  loading.value = true;
  try {
    const data = await api('/api/audit?limit=200');
    if (props.clientId !== clientId) return;
    const lines = (data.audit || []).filter((item) => !item.clientId || item.clientId === clientId);
    text.value = lines.map((item) => JSON.stringify(item)).join('\n');
  } catch (error) {
    text.value = `加载失败: ${error.message}`;
  } finally {
    loading.value = false;
  }
}

watch(() => props.clientId, load, { immediate: true });
</script>

<style scoped>
.audit-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.panel-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
</style>
