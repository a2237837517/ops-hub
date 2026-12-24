<template>
  <div class="client-detail">
    <div class="client-head">
      <div class="client-title-block">
        <div class="client-title-row">
          <h2 :title="clientName">{{ clientName }}</h2>
          <a-tooltip title="重命名客户端">
            <a-button type="text" size="small" shape="circle" @click="openRename">
              <template #icon><EditOutlined /></template>
            </a-button>
          </a-tooltip>
          <a-tooltip title="刷新系统信息">
            <a-button type="text" size="small" shape="circle" :loading="refreshing" @click="refreshClientInfo">
              <template #icon><SyncOutlined /></template>
            </a-button>
          </a-tooltip>
          <a-tooltip title="复制客户端 ID">
            <a-button type="text" size="small" shape="circle" @click="copyClientId">
              <template #icon><CopyOutlined /></template>
            </a-button>
          </a-tooltip>
        </div>
        <div class="client-meta">
          <span v-if="client.primaryIp" class="meta-item">IP {{ client.primaryIp }}</span>
          <span v-if="platformLabel" class="meta-item" :title="fullPlatform">{{ platformLabel }}</span>
          <span v-if="client.info?.uptimeSec" class="meta-item">
            运行 {{ formatUptime(client.info.uptimeSec) }}
          </span>
          <span v-if="client.info?.hostname" class="meta-item">{{ client.info.hostname }}</span>
        </div>
      </div>

      <div class="client-head-actions">
        <a-tag :color="client.status === 'online' ? 'success' : 'error'">{{ client.status || 'offline' }}</a-tag>
        <a-tooltip :title="versionOutdated ? `可升级到 v${latestVersion}，点击升级` : '已是最新版本'">
          <a-tag
            :color="versionOutdated ? 'warning' : 'default'"
            :class="{ 'clickable-tag': versionOutdated }"
            @click="versionOutdated && upgradeClient()"
          >
            {{ client.version ? `v${client.version}` : 'v?' }}
          </a-tag>
        </a-tooltip>
        <a-button
          :disabled="upgradeDisabled"
          :title="upgradeDisabled ? '已是最新版本' : `升级到 v${latestVersion || ''}`.trim()"
          @click="upgradeClient"
        >
          {{ upgradeLabel }}
        </a-button>
        <a-button danger @click="deleteClient">删除</a-button>
      </div>
    </div>

    <a-tabs v-model:activeKey="activeTab" class="client-tabs">
      <a-tab-pane key="terminal" tab="终端">
        <TerminalPanel :client="client" @job-finished="jobsRefreshKey += 1" />
      </a-tab-pane>
      <a-tab-pane key="files" tab="文件">
        <FilesPanel :client="client" />
      </a-tab-pane>
      <a-tab-pane key="jobs" tab="任务">
        <JobsPanel :client-id="client.id" :refresh-key="jobsRefreshKey" />
      </a-tab-pane>
      <a-tab-pane key="info" tab="系统信息">
        <InfoPanel :client="client" />
      </a-tab-pane>
      <a-tab-pane key="audit" tab="审计">
        <AuditPanel :client-id="client.id" />
      </a-tab-pane>
    </a-tabs>

    <PromptModal
      v-model:open="renameOpen"
      title="重命名客户端"
      message="只修改 Hub 显示名，不会修改 Agent 上报的主机名。"
      :initial="renameInitial"
      confirm-text="保存"
      :loading="renaming"
      @confirm="confirmRename"
    />
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue';
import {
  CopyOutlined,
  EditOutlined,
  SyncOutlined,
} from '@ant-design/icons-vue';
import { App } from 'ant-design-vue';
import { api } from '../../api/http.js';
import { shortOs, shorten, formatUptime } from '../../utils/format.js';
import { confirmDialog } from '../../utils/dialog.js';
import PromptModal from '../common/PromptModal.vue';
import TerminalPanel from './TerminalPanel.vue';
import FilesPanel from './FilesPanel.vue';
import JobsPanel from './JobsPanel.vue';
import InfoPanel from './InfoPanel.vue';
import AuditPanel from './AuditPanel.vue';

const props = defineProps({
  client: { type: Object, required: true },
  latestVersion: { type: String, default: '' },
});
const emit = defineEmits(['updated', 'deleted', 'reload-clients']);

const { modal, message } = App.useApp();
const activeTab = ref('terminal');
const refreshing = ref(false);
const jobsRefreshKey = ref(0);
const renameOpen = ref(false);
const renameInitial = ref('');
const renaming = ref(false);
let alive = true;
let upgradeTimers = [];

const clientName = computed(
  () => props.client.displayName || props.client.name || props.client.hostname || props.client.id,
);
const fullPlatform = computed(() => props.client.info?.platform || props.client.os || '');
const platformLabel = computed(() => shorten(shortOs(fullPlatform.value), 44));
const versionOutdated = computed(
  () =>
    Boolean(
      props.latestVersion && props.client.version && props.client.version !== props.latestVersion,
    ),
);
const upgradeDisabled = computed(() =>
  Boolean(props.client.version && props.latestVersion && !versionOutdated.value),
);
const upgradeLabel = computed(() => (upgradeDisabled.value ? '已最新' : '升级'));

async function refreshClientInfo() {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    const data = await api(`/api/clients/${encodeURIComponent(props.client.id)}?refresh=1`);
    if (alive && data.client?.id === props.client.id) emit('updated', data.client);
  } catch (error) {
    message.error(`刷新失败: ${error.message}`);
  } finally {
    refreshing.value = false;
  }
}

function openRename() {
  renameInitial.value = clientName.value;
  renameOpen.value = true;
}

async function confirmRename(name) {
  const current = clientName.value;
  if (!name.trim()) {
    message.warning('不能为空');
    return;
  }
  if (name.trim() === current) {
    renameOpen.value = false;
    return;
  }
  renaming.value = true;
  try {
    const data = await api(`/api/clients/${encodeURIComponent(props.client.id)}`, {
      method: 'PATCH',
      body: { name: name.trim() },
    });
    emit('updated', data.client);
    renameOpen.value = false;
    message.success('已重命名');
  } catch (error) {
    message.error(`重命名失败: ${error.message}`);
  } finally {
    renaming.value = false;
  }
}

async function copyClientId() {
  try {
    await navigator.clipboard.writeText(props.client.id);
    message.success('已复制客户端 ID');
  } catch {
    message.info(`客户端 ID：${props.client.id}`);
  }
}

async function deleteClient() {
  const name = props.client.name || props.client.id;
  const ok = await confirmDialog(modal, {
    title: '删除并封禁客户端',
    message: `客户端：${name}\n\n这会吊销 token，Agent 将无法重连。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/clients/${encodeURIComponent(props.client.id)}`, { method: 'DELETE' });
    message.success('已删除并封禁');
    emit('deleted', props.client.id);
  } catch (error) {
    message.error(error.message);
  }
}

async function upgradeClient() {
  const client = props.client;
  try {
    const versions = await api('/api/agent-versions');
    const latest = versions.version || '';
    const current = client.version || '';
    if (!latest || latest === current) {
      message.info(`已经是最新版本 ${latest || current}`);
      return;
    }
    const ok = await confirmDialog(modal, {
      title: '升级客户端',
      message: `客户端：${client.displayName || client.hostname || client.id}\n当前版本：${current || '未知'}\n最新版本：${latest}\n\n升级会下载新版本并自动重启服务，客户端会短暂离线。`,
      confirmText: '升级',
    });
    if (!ok) return;
    const result = await api(`/api/clients/${encodeURIComponent(client.id)}/upgrade`, {
      method: 'POST',
    });
    modal.success({
      title: '已下发升级',
      content: `${result.from || '?'} → ${result.to}\n约 10-30 秒后客户端会自动上线。`,
    });
    const clientId = client.id;
    upgradeTimers.push(
      setTimeout(() => {
        if (alive) emit('reload-clients');
      }, 5000),
      setTimeout(() => {
        if (alive) emit('reload-clients');
      }, 15000),
      setTimeout(() => {
        if (alive && props.client.id === clientId) refreshClientInfo().catch(() => {});
      }, 15000),
    );
  } catch (error) {
    message.error(`升级失败: ${error.message}`);
  }
}

onBeforeUnmount(() => {
  alive = false;
  upgradeTimers.forEach(clearTimeout);
  upgradeTimers = [];
});
</script>

<style scoped>
.client-detail {
  min-width: 0;
}
.client-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.client-title-row {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-wrap: wrap;
}
.client-title-row h2 {
  margin: 0 6px 0 0;
  font-size: 22px;
  color: var(--text);
}
.client-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  margin-top: 6px;
  font-size: 12px;
  color: var(--muted);
}
.client-meta .meta-item {
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
}
.client-meta .meta-item + .meta-item::before {
  content: '·';
  color: #39485a;
  margin-right: 6px;
}
.client-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: nowrap;
}
.clickable-tag {
  cursor: pointer;
}
.client-tabs {
  margin-top: 8px;
}
.client-tabs :deep(.ant-tabs-nav) {
  margin-bottom: 14px;
}
</style>
