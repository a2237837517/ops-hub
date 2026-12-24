<template>
  <div class="clients-view">
    <ClientList
      :clients="clients"
      :selected-id="selectedId"
      :latest-version="latestVersion"
      @select="selectClient"
    />
    <main class="client-main">
      <a-spin :spinning="initialLoading">
        <ClientDetail
          v-if="selected"
          :key="selected.id"
          :client="selected"
          :latest-version="latestVersion"
          @updated="mergeClient"
          @deleted="onDeleted"
          @reload-clients="loadClients"
        />
        <div v-else-if="!initialLoading" class="client-empty">
          <a-empty description="还没有客户端">
            <a-button type="primary" @click="router.push('/downloads')">下载客户端</a-button>
          </a-empty>
        </div>
      </a-spin>
    </main>
  </div>
</template>

<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { App } from 'ant-design-vue';
import { api } from '../api/http.js';
import { setHubClients, hubState } from '../stores/hub.js';
import ClientList from '../components/client/ClientList.vue';
import ClientDetail from '../components/client/ClientDetail.vue';

const route = useRoute();
const router = useRouter();
const { message } = App.useApp();

const clients = ref([]);
const selected = ref(null);
const selectedId = ref('');
const latestVersion = ref('');
const initialLoading = ref(true);

let selectSeq = 0;
let pollTimer = null;
let refreshTimer = null;

function findClient(id) {
  return clients.value.find((client) => client.id === id) || null;
}

// 把详情合并回列表缓存：列表接口不返回 info，保留已拉到的详情。
function mergeClient(client) {
  if (!client?.id) return;
  const index = clients.value.findIndex((item) => item.id === client.id);
  if (index >= 0) {
    clients.value[index] = { ...clients.value[index], ...client };
  }
  if (selectedId.value === client.id) {
    selected.value = { ...(selected.value || {}), ...client };
  }
}

async function loadAgentVersions() {
  try {
    const data = await api('/api/agent-versions');
    latestVersion.value = data.version || '';
  } catch {
    latestVersion.value = '';
  }
}

async function loadClients({ silent = false } = {}) {
  try {
    const data = await api('/api/clients');
    const previous = new Map(clients.value.map((client) => [client.id, client]));
    const next = (data.clients || []).map((client) => {
      const old = previous.get(client.id);
      return old?.info ? { ...old, ...client } : client;
    });
    clients.value = next;
    setHubClients(next);

    if (selectedId.value) {
      const fresh = findClient(selectedId.value);
      if (fresh) {
        selected.value = { ...(selected.value || {}), ...fresh };
      } else {
        selectedId.value = '';
        selected.value = null;
      }
    }

    if (!selectedId.value && next.length) {
      const wanted = route.query.client || hubState.lastSelectedClientId;
      const target =
        (wanted && next.find((client) => client.id === wanted)) ||
        next.find((client) => client.status === 'online') ||
        next[0];
      await selectClient(target.id);
    } else if (!next.length) {
      selectedId.value = '';
      selected.value = null;
      hubState.lastSelectedClientId = '';
    }
  } catch (error) {
    if (!silent) message.error(`加载客户端失败: ${error.message}`);
  } finally {
    initialLoading.value = false;
  }
}

async function refreshSelectedInfo(seq, silent = true) {
  const clientId = selectedId.value;
  if (!clientId) return;
  try {
    const data = await api(`/api/clients/${encodeURIComponent(clientId)}?refresh=1`);
    if (seq !== selectSeq || selectedId.value !== clientId) return;
    mergeClient(data.client);
  } catch (error) {
    if (!silent) message.error(`刷新失败: ${error.message}`);
  }
}

// 先用列表缓存立即点亮，详情和 refresh=1 异步合并；快速切换用 seq 丢弃过期响应。
async function selectClient(id) {
  const cached = findClient(id);
  if (!cached) return;
  const seq = ++selectSeq;
  clearTimeout(refreshTimer);
  selectedId.value = id;
  selected.value = cached;
  hubState.lastSelectedClientId = id;

  api(`/api/clients/${encodeURIComponent(id)}`)
    .then((data) => {
      if (seq !== selectSeq) return;
      mergeClient(data.client);
    })
    .catch(() => {});

  refreshTimer = setTimeout(() => {
    if (seq === selectSeq) refreshSelectedInfo(seq, true);
  }, 250);

  if (route.query.client && route.query.client !== id) {
    router.replace({ path: '/clients' }).catch(() => {});
  }
}

async function onDeleted(id) {
  if (selectedId.value === id) {
    selectedId.value = '';
    selected.value = null;
    selectSeq += 1;
  }
  await loadClients();
  if (!clients.value.length) router.replace('/downloads').catch(() => {});
}

watch(
  () => hubState.refreshTick,
  () => loadClients(),
);

watch(
  () => route.query.client,
  (clientId) => {
    if (clientId && findClient(String(clientId))) {
      selectClient(String(clientId));
    }
  },
);

onMounted(async () => {
  await Promise.all([loadAgentVersions(), loadClients()]);
  if (!clients.value.length) {
    router.replace('/downloads').catch(() => {});
    return;
  }
  pollTimer = setInterval(() => loadClients({ silent: true }), 15000);
});

onBeforeUnmount(() => {
  clearInterval(pollTimer);
  clearTimeout(refreshTimer);
});
</script>

<style scoped>
.clients-view {
  display: flex;
  height: 100%;
  min-height: 0;
  background: var(--bg);
}
.client-main {
  flex: 1;
  min-width: 0;
  overflow: auto;
  padding: 18px;
}
.client-main :deep(.ant-spin-nested-loading),
.client-main :deep(.ant-spin-container) {
  height: 100%;
}
.client-empty {
  height: 100%;
  min-height: 360px;
  display: flex;
  align-items: center;
  justify-content: center;
}
@media (max-width: 900px) {
  .clients-view {
    flex-direction: column;
  }
  .client-main > .ant-spin-nested-loading {
    flex: 1;
  }
  :deep(.client-sidebar) {
    width: 100% !important;
    flex: 0 0 auto !important;
    max-height: 35vh;
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }
}
</style>
