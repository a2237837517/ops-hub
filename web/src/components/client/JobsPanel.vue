<template>
  <div class="jobs-panel">
    <div class="panel-toolbar">
      <span class="muted small-text">最近 100 条任务记录</span>
      <a-button size="small" :loading="loading" @click="load">
        <template #icon><ReloadOutlined /></template>
        刷新
      </a-button>
    </div>
    <a-table
      :columns="columns"
      :data-source="jobs"
      :loading="loading"
      :pagination="false"
      row-key="id"
      size="small"
      :scroll="{ x: 760, y: 460 }"
    >
      <template #bodyCell="{ column, record }">
        <template v-if="column.key === 'command'">
          <span class="job-command" :title="record.command">{{ record.command }}</span>
        </template>
        <template v-else-if="column.key === 'status'">
          <span :class="`status-${record.status}`">{{ record.status }}</span>
        </template>
        <template v-else-if="column.key === 'exitCode'">
          {{ record.exitCode ?? '-' }}
        </template>
        <template v-else-if="column.key === 'startedAt'">
          {{ record.startedAt || record.createdAt }}
        </template>
        <template v-else-if="column.key === 'action'">
          <a-button
            v-if="['running', 'disconnected', 'queued'].includes(record.status)"
            size="small"
            danger
            @click="cancelJob(record.id)"
          >
            终止
          </a-button>
        </template>
      </template>
      <template #emptyText>
        <span class="muted">暂无任务</span>
      </template>
    </a-table>
  </div>
</template>

<script setup>
import { ref, watch } from 'vue';
import { ReloadOutlined } from '@ant-design/icons-vue';
import { App } from 'ant-design-vue';
import { api } from '../../api/http.js';

const props = defineProps({
  clientId: { type: String, required: true },
  refreshKey: { type: Number, default: 0 },
});
const { message } = App.useApp();

const jobs = ref([]);
const loading = ref(false);

const columns = [
  { title: '任务', dataIndex: 'id', key: 'id', width: 190, ellipsis: true },
  { title: '命令', dataIndex: 'command', key: 'command', width: 280 },
  { title: '状态', dataIndex: 'status', key: 'status', width: 110 },
  { title: '退出码', dataIndex: 'exitCode', key: 'exitCode', width: 80 },
  { title: '开始', dataIndex: 'startedAt', key: 'startedAt', width: 170 },
  { title: '操作', key: 'action', width: 90 },
];

async function load() {
  const clientId = props.clientId;
  loading.value = true;
  try {
    const data = await api(`/api/clients/${encodeURIComponent(clientId)}/jobs`);
    if (props.clientId !== clientId) return;
    jobs.value = data.jobs || [];
  } catch (error) {
    message.error(`加载任务失败: ${error.message}`);
  } finally {
    loading.value = false;
  }
}

async function cancelJob(jobId) {
  try {
    await api(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
    await load();
  } catch (error) {
    message.error(error.message);
  }
}

watch(() => [props.clientId, props.refreshKey], load, { immediate: true });
</script>

<style scoped>
.jobs-panel {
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
.job-command {
  display: inline-block;
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
}
.status-exited {
  color: var(--green);
}
.status-failed,
.status-lost,
.status-interrupted {
  color: var(--red);
}
.status-running,
.status-disconnected,
.status-queued {
  color: var(--yellow);
}
</style>
