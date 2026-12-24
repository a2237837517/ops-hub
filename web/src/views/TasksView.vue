<template>
  <div class="page-panel tasks-view">
    <div class="page-head">
      <div>
        <h2>任务中心</h2>
        <p class="muted">查看所有客户端的最近任务、实时输出，并可终止正在运行的任务。</p>
      </div>
      <div class="head-actions">
        <a-checkbox v-model:checked="autoRefresh">自动刷新</a-checkbox>
        <a-button :loading="loading" @click="load">
          <template #icon><ReloadOutlined /></template>
          刷新
        </a-button>
      </div>
    </div>

    <div class="tasks-filter">
      <a-select v-model:value="statusFilter" style="width: 150px" @change="load">
        <a-select-option value="">全部状态</a-select-option>
        <a-select-option v-for="s in statuses" :key="s" :value="s">{{ s }}</a-select-option>
      </a-select>
      <a-input
        v-model:value="query"
        allow-clear
        placeholder="按客户端 / 命令 / 任务 ID 过滤"
        style="width: 320px"
      />
      <span class="muted small-text">共 {{ filteredJobs.length }} 条</span>
    </div>

    <a-table
      :columns="columns"
      :data-source="filteredJobs"
      :loading="loading"
      :pagination="{ pageSize: 20, showSizeChanger: false }"
      row-key="id"
      size="small"
      :scroll="{ x: 1100, y: 560 }"
    >
      <template #bodyCell="{ column, record }">
        <template v-if="column.key === 'client'">
          <span :title="record.clientId">{{ record.clientName || record.clientId }}</span>
        </template>
        <template v-else-if="column.key === 'command'">
          <span class="job-command" :title="record.command">{{ record.command }}</span>
        </template>
        <template v-else-if="column.key === 'status'">
          <span class="status-text" :class="`status-${record.status}`">{{ record.status }}</span>
          <a-tag v-if="record.detached" color="blue" class="mini-tag">脱离</a-tag>
          <a-tag v-if="record.sessionId" color="purple" class="mini-tag">会话</a-tag>
        </template>
        <template v-else-if="column.key === 'exitCode'">
          {{ record.exitCode ?? '-' }}
          <span v-if="record.signal" class="muted small-text">({{ record.signal }})</span>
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
          <a-space size="small">
            <a-button size="small" @click="openOutput(record)">输出</a-button>
            <a-popconfirm
              v-if="isActive(record.status)"
              title="终止任务会杀掉整个进程树，确定？"
              ok-text="终止"
              cancel-text="取消"
              @confirm="cancelJob(record.id)"
            >
              <a-button size="small" danger>终止</a-button>
            </a-popconfirm>
          </a-space>
        </template>
      </template>
      <template #emptyText>
        <span class="muted">暂无任务</span>
      </template>
    </a-table>

    <a-modal
      v-model:open="outputOpen"
      :title="outputTitle"
      width="920px"
      :footer="null"
      destroy-on-close
      @cancel="closeOutput"
    >
      <div class="output-meta">
        <a-tag :color="outputStatusColor">{{ outputStatus || '加载中' }}</a-tag>
        <span class="muted small-text">{{ outputHint }}</span>
      </div>
      <pre class="output-pre">{{ outputText || '（暂无输出）' }}</pre>
    </a-modal>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ReloadOutlined } from '@ant-design/icons-vue';
import { App } from 'ant-design-vue';
import { api, apiUrl } from '../api/http.js';
import { auth } from '../stores/auth.js';
import { formatBytes, formatTime } from '../utils/format.js';

const statuses = [
  'running',
  'disconnected',
  'queued',
  'exiting',
  'exited',
  'failed',
  'cancelled',
  'interrupted',
  'lost',
];
const { message } = App.useApp();

const jobs = ref([]);
const loading = ref(false);
const query = ref('');
const statusFilter = ref('');
const autoRefresh = ref(true);

let refreshTimer = null;
let outputStream = null;

const columns = [
  { title: '客户端', key: 'client', width: 150, ellipsis: true },
  { title: '任务', dataIndex: 'id', key: 'id', width: 180, ellipsis: true },
  { title: '命令', dataIndex: 'command', key: 'command', width: 260 },
  { title: '状态', key: 'status', width: 130 },
  { title: '退出码', key: 'exitCode', width: 90 },
  { title: '开始时间', key: 'startedAt', width: 150 },
  { title: '耗时', key: 'duration', width: 90 },
  { title: '输出', key: 'outputBytes', width: 90 },
  { title: '操作', key: 'action', width: 120 },
];

const filteredJobs = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return jobs.value;
  return jobs.value.filter((job) =>
    [job.clientName, job.clientId, job.command, job.id]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(q)),
  );
});

function isActive(status) {
  return ['running', 'queued', 'disconnected', 'exiting'].includes(status);
}

function durationText(job) {
  const start = new Date(job.startedAt || job.createdAt).getTime();
  const end = job.endedAt ? new Date(job.endedAt).getTime() : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '-';
  const ms = end - start;
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

async function load() {
  loading.value = true;
  try {
    const params = new URLSearchParams({ limit: '300' });
    if (statusFilter.value) params.set('status', statusFilter.value);
    const data = await api(`/api/jobs?${params.toString()}`);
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
    message.success('已发送终止请求');
    await load();
  } catch (error) {
    message.error(`终止失败: ${error.message}`);
  }
}

// ---- 输出弹窗 ----
const outputOpen = ref(false);
const outputJob = ref(null);
const outputText = ref('');
const outputStatus = ref('');
const outputHint = ref('');

const outputTitle = computed(() =>
  outputJob.value
    ? `任务输出 · ${outputJob.value.clientName || outputJob.value.clientId} · ${outputJob.value.id}`
    : '任务输出',
);
const outputStatusColor = computed(() => {
  if (outputStatus.value === 'exited') return 'success';
  if (['failed', 'lost', 'interrupted'].includes(outputStatus.value)) return 'error';
  if (['cancelled'].includes(outputStatus.value)) return 'warning';
  return 'processing';
});

function closeOutputStream() {
  if (outputStream) {
    outputStream.close();
    outputStream = null;
  }
}

function closeOutput() {
  closeOutputStream();
  outputOpen.value = false;
}

function openOutput(job) {
  closeOutputStream();
  outputJob.value = job;
  outputText.value = '';
  outputStatus.value = job.status || '';
  outputHint.value = '实时接收输出...';
  outputOpen.value = true;
  const startOffset = Math.max(0, Number(job.outputBytes || 0) - 96 * 1024);
  if (startOffset > 0) outputHint.value = `从末尾约 96KB 开始（完整内容在 Hub 上）`;
  const tokenQuery = auth.token ? `&token=${encodeURIComponent(auth.token)}` : '';
  const source = new EventSource(
    apiUrl(`api/jobs/${encodeURIComponent(job.id)}/stream?offset=${startOffset}${tokenQuery}`),
  );
  outputStream = source;
  let appended = 0;
  source.addEventListener('output', (event) => {
    try {
      const data = JSON.parse(event.data);
      if (data.text && appended < 160 * 1024) {
        const piece = data.text.slice(0, 160 * 1024 - appended);
        outputText.value += piece;
        appended += piece.length;
        if (appended >= 160 * 1024) outputHint.value = '输出较长，仅展示末尾部分';
      }
    } catch {
      // ignore
    }
  });
  source.addEventListener('status', (event) => {
    try {
      const data = JSON.parse(event.data);
      outputStatus.value = data.status || '';
      if (data.error) outputHint.value = `错误: ${data.error}`;
      outputJob.value = { ...outputJob.value, ...data };
      load();
    } catch {
      // ignore
    }
    closeOutputStream();
  });
  source.addEventListener('error', () => {
    if (!outputStream) return;
    closeOutputStream();
    outputHint.value = '输出流已断开';
  });
}

watch(autoRefresh, (enabled) => {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  if (enabled) {
    refreshTimer = setInterval(() => {
      if (!outputOpen.value) load();
    }, 5000);
  }
});

onMounted(() => {
  load();
  if (autoRefresh.value) {
    refreshTimer = setInterval(() => {
      if (!outputOpen.value) load();
    }, 5000);
  }
});

onBeforeUnmount(() => {
  if (refreshTimer) clearInterval(refreshTimer);
  closeOutputStream();
});
</script>

<style scoped>
.page-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.head-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.tasks-filter {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.job-command {
  display: inline-block;
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
}
.status-text {
  font-weight: 600;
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
.output-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.output-pre {
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #090d12;
  padding: 10px 12px;
  min-height: 240px;
  max-height: 60vh;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: 'JetBrains Mono', Consolas, 'Courier New', monospace;
  font-size: 12px;
  line-height: 1.5;
}
</style>
