<template>
  <div class="page-panel settings-view">
    <div class="page-head">
      <div>
        <h2>设置</h2>
        <p class="muted">
          运行时限额。保存后立即生效并写入 <code>data/settings.json</code>，容器重启后保留。
        </p>
      </div>
      <div class="head-actions">
        <a-button :loading="loading" @click="loadSettings()">
          <template #icon><ReloadOutlined /></template>
          重新读取
        </a-button>
        <a-button type="primary" :loading="saving" @click="saveSettings">保存</a-button>
      </div>
    </div>

    <p v-if="saveMessage" class="settings-msg" :class="saveMessageKind">{{ saveMessage }}</p>

    <div class="settings-grid">
      <a-card v-for="key in visibleLimitKeys" :key="key" size="small" class="settings-item">
        <template #title>
          <span class="settings-label">{{ limitMeta[key].label }}</span>
        </template>
        <template #extra>
          <span class="muted small-text">当前 {{ formatLimit(key, limitMeta[key].value, limitMeta[key]) }}</span>
        </template>
        <div class="settings-input-row">
          <a-input-number
            v-model:value="limitValues[key]"
            :min="limitMeta[key].min"
            :max="limitMeta[key].max"
            :step="1"
            style="width: 200px"
          />
          <a-button
            v-if="limitMeta[key].allowUnlimited"
            :type="Number(limitValues[key]) === -1 ? 'primary' : 'default'"
            @click="toggleUnlimited(key)"
          >
            不限制
          </a-button>
        </div>
        <p class="settings-live small-text" :class="liveInfo(key).outOfRange ? 'error' : 'muted'">
          {{ liveInfo(key).text }}
        </p>
        <p class="settings-hint muted small-text">{{ limitMeta[key].hint }}</p>
      </a-card>
    </div>

    <a-card title="当前活跃任务" size="small" class="active-jobs-card">
      <p class="muted small-text">
        超过「每客户端并发任务上限」后，新任务会被直接拒绝（报「并发任务已达上限」）。agent 侧
        <code>maxConcurrentJobs</code> 需单独改客户端 <code>config.json</code> 并重启服务，两边要一致。
      </p>
      <a-table
        :columns="activeColumns"
        :data-source="activeRows"
        :pagination="false"
        row-key="clientId"
        size="small"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'client'">{{ record.name }}</template>
          <template v-else-if="column.key === 'count'">
            <span :class="record.cls">{{ record.countText }}</span>
          </template>
          <template v-else-if="column.key === 'usage'">
            <a-progress
              v-if="!record.unlimited"
              :percent="record.pct"
              :show-info="false"
              size="small"
              :status="record.cls === 'error' ? 'exception' : 'normal'"
              :stroke-color="record.cls === 'warn' ? '#ffd166' : record.cls === 'ok' ? '#3ddc97' : undefined"
            />
            <div v-else class="bar-placeholder" />
          </template>
        </template>
        <template #emptyText>
          <span class="muted">当前没有运行中的任务</span>
        </template>
      </a-table>
    </a-card>
  </div>
</template>

<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import { ReloadOutlined } from '@ant-design/icons-vue';
import { App } from 'ant-design-vue';
import { api } from '../api/http.js';
import { LIMIT_ORDER, formatLimit } from '../utils/format.js';

const { message } = App.useApp();

const loading = ref(false);
const saving = ref(false);
const limitMeta = ref({});
const limitValues = reactive({});
const activeJobs = ref({});
const clientsById = ref(new Map());
const limitDefaults = ref(null);
const saveMessage = ref('');
const saveMessageKind = ref('');

const visibleLimitKeys = computed(() =>
  LIMIT_ORDER.filter((key) => Boolean(limitMeta.value[key])),
);

const activeColumns = [
  { title: '客户端', key: 'client', dataIndex: 'name' },
  { title: '活跃任务', key: 'count', width: 140 },
  { title: '占用率', key: 'usage' },
];

const activeRows = computed(() => {
  const limits = limitMeta.value;
  const rawLimit = Number(limits.maxConcurrentJobsPerClient?.value);
  const unlimited = !Number.isFinite(rawLimit) || rawLimit === -1;
  const limit = unlimited ? null : rawLimit;
  return Object.entries(activeJobs.value).map(([clientId, count]) => {
    const client = clientsById.value.get(clientId);
    const name = client ? client.name || client.hostname || clientId : clientId;
    if (unlimited) {
      return {
        clientId,
        name,
        countText: `${count} / 不限`,
        cls: 'ok',
        unlimited: true,
        pct: 0,
      };
    }
    const pct = Math.min(100, Math.round((count / limit) * 100));
    const cls = count >= limit ? 'error' : count / limit >= 0.75 ? 'warn' : 'ok';
    return {
      clientId,
      name,
      countText: `${count} / ${limit}`,
      cls,
      unlimited: false,
      pct,
    };
  });
});

function liveInfo(key) {
  const meta = limitMeta.value[key];
  if (!meta) return { text: '', outOfRange: false };
  const value = Number(limitValues[key]);
  const unlimited = value === -1 && meta.allowUnlimited;
  const outOfRange =
    !unlimited && (!Number.isFinite(value) || value < meta.min || value > meta.max);
  let text;
  if (unlimited) text = '= 不限制';
  else if (outOfRange) {
    text = `超出范围 ${meta.allowUnlimited ? '-1 或 ' : ''}${meta.min} - ${meta.max}`;
  } else {
    text = `= ${formatLimit(key, value, meta)}`;
  }
  return { text, outOfRange };
}

function toggleUnlimited(key) {
  const meta = limitMeta.value[key];
  if (!meta) return;
  const nowUnlimited = Number(limitValues[key]) === -1;
  limitValues[key] = nowUnlimited ? limitDefaults.value?.[key] || meta.max : -1;
}

async function loadSettings({ clearMessage = true } = {}) {
  loading.value = true;
  try {
    const [data, clientData] = await Promise.all([
      api('/api/settings'),
      api('/api/clients').catch(() => ({ clients: [] })),
    ]);
    const clients = clientData.clients || [];
    clientsById.value = new Map(clients.map((client) => [client.id, client]));
    limitMeta.value = data.limits || {};
    activeJobs.value = data.activeJobs || {};
    for (const key of LIMIT_ORDER) {
      if (limitMeta.value[key]) {
        limitValues[key] = Number(limitMeta.value[key].value);
      }
    }
    if (!limitDefaults.value) {
      limitDefaults.value = {};
      for (const [key, meta] of Object.entries(limitMeta.value)) {
        if (Number(meta.value) !== -1) limitDefaults.value[key] = meta.value;
      }
    }
    if (clearMessage) {
      saveMessage.value = '';
      saveMessageKind.value = '';
    }
  } catch (error) {
    saveMessage.value = `加载失败: ${error.message}`;
    saveMessageKind.value = 'error';
  } finally {
    loading.value = false;
  }
}

async function saveSettings() {
  const payload = { limits: {} };
  for (const key of LIMIT_ORDER) {
    if (!limitMeta.value[key]) continue;
    const value = Number(limitValues[key]);
    if (!Number.isFinite(value)) {
      saveMessage.value = `${key} 不是有效数字`;
      saveMessageKind.value = 'error';
      return;
    }
    payload.limits[key] = value;
  }
  saving.value = true;
  try {
    const result = await api('/api/settings', {
      method: 'PUT',
      body: payload,
    });
    saveMessage.value = result.note || '已保存';
    saveMessageKind.value = 'ok';
    await loadSettings({ clearMessage: false });
    saveMessage.value = result.note || '已保存';
    saveMessageKind.value = 'ok';
    message.success('设置已保存');
  } catch (error) {
    saveMessage.value = `保存失败: ${error.message}`;
    saveMessageKind.value = 'error';
  } finally {
    saving.value = false;
  }
}

onMounted(() => loadSettings());
</script>

<style scoped>
.head-actions {
  display: flex;
  gap: 8px;
}
.settings-msg {
  margin: 0 0 12px;
  font-size: 13px;
}
.settings-msg.ok {
  color: var(--green);
}
.settings-msg.error {
  color: var(--red);
}
.settings-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 12px;
  margin-bottom: 16px;
}
.settings-input-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.settings-live {
  margin: 8px 0 0;
}
.settings-hint {
  margin: 4px 0 0;
}
.small-text {
  font-size: 12px;
}
.active-jobs-card code {
  background: #0b1117;
  border: 1px solid var(--border);
  padding: 1px 5px;
  border-radius: 4px;
}
.bar-placeholder {
  height: 6px;
  border-radius: 3px;
  background: var(--panel-2);
}
:deep(.ok) {
  color: var(--green);
}
:deep(.warn) {
  color: var(--yellow);
}
:deep(.error) {
  color: var(--red);
}
</style>
