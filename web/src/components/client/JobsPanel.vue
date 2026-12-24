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
      :scroll="{ x: 980, y: 460 }"
    >
      <template #bodyCell="{ column, record }">
        <template v-if="column.key === 'command'">
          <span class="job-command" :title="record.command">{{ record.command }}</span>
        </template>
        <template v-else-if="column.key === 'status'">
          <span :class="`status-${record.status}`">{{ record.status }}</span>
          <a-tag v-if="record.detached" color="blue" class="mini-tag">脱离</a-tag>
        </template>
        <template v-else-if="column.key === 'exitCode'">
          {{ record.exitCode ?? '-' }}
        </template>
        <template v-else-if="column.key === 'startedAt'">
          {{ formatTime(record.startedAt || record.createdAt) }}
        </template>
        <template v-else-if="column.key === 'duration'">
          {{ durationText(record) }}
        </template>
        <template v-else-if="column.key === 'outputBytes'">
          {{ formatBytes(record.outputBytes || 0) }}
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
import { formatBytes, formatTime } from '../../utils/format.js';

const props = defineProps({
  clientId: { type: String, required: true },
  refreshKey: { type: Number, default: 0 },
});
const { message } = App.useApp();

const jobs = ref([]);
const loading = ref(false);

const columns = [
  { title: '任务', dataIndex: 'id', key: 'id', width: 190, ellipsis: true },
  { title: '命令', dataIndex: 'command', key: 'command', width: 260 },
  { title: '状态', dataIndex: 'status', key: 'status', width: 130 },
  { title: '退出码', dataIndex: 'exitCode', key: 'exitCode', width: 90 },
  { title: '开始', key: 'startedAt', width: 150 },
  { title: '耗时', key: 'duration', width: 80 },
  { title: '输出', key: 'outputBytes', width: 80 },
  { title: '操作', key: 'action', width: 80 },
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

function durationText(job) {
  const start = new Date(job.startedAt || job.createdAt).getTime();
  const end = job.endedAt ? new Date(job.endedAt).getTime() : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '-';
  const ms = end - start;
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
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
.mini-tag {
  margin-left: 4px;
  font-size: 11px;
  line-height: 16px;
  padding: 0 4px;
}
</style>
