<template>
  <aside class="client-sidebar">
    <div class="client-sidebar-head">
      <a-input
        ref="searchRef"
        v-model:value="query"
        placeholder="搜索名称 / IP / 系统 / 标签"
        allow-clear
        autocomplete="off"
        @keydown="onSearchKeydown"
      >
        <template #prefix><SearchOutlined /></template>
      </a-input>
      <a-select v-model:value="status" class="status-filter">
        <a-select-option value="">全部</a-select-option>
        <a-select-option value="online">在线</a-select-option>
        <a-select-option value="offline">离线</a-select-option>
      </a-select>
    </div>

    <div v-if="filtering" class="search-hint">
      匹配 <b>{{ visibleClients.length }}</b> / {{ clients.length }} 台
    </div>

    <div class="client-list">
      <div v-if="!visibleClients.length" class="empty-hint">
        <div v-if="query.trim()">没有匹配「{{ query.trim() }}」的客户端</div>
        <div v-else>没有符合条件的客户端</div>
        <div class="muted small-text">试试名称、IP、系统或标签的一部分</div>
      </div>

      <template v-else>
        <div v-for="group in groups" :key="group.name" class="client-group">
          <button class="client-group-head" type="button" @click="toggleGroup(group.name)">
            <span class="group-arrow">{{ isCollapsed(group.name) ? '▸' : '▾' }}</span>
            <span class="group-name" :title="group.name">{{ group.name }}</span>
            <span class="group-count">{{ group.online }}/{{ group.clients.length }}</span>
          </button>
          <div v-show="!isCollapsed(group.name)" class="client-group-body">
            <div
              v-for="client in group.clients"
              :key="client.id"
              class="client-item"
              :class="{ active: selectedId === client.id }"
              @click="$emit('select', client.id)"
            >
              <div class="name">
                <span class="dot" :class="client.status" />
                <span class="client-label" :title="clientLabel(client, group.name)">
                  {{ clientLabel(client, group.name) }}
                </span>
              </div>
              <div v-if="clientMetaLine(client)" class="meta">
                <span v-if="client.primaryIp">IP {{ client.primaryIp }}</span>
                <template v-if="client.primaryIp && client.version"> · </template>
                <span
                  v-if="client.version"
                  class="version-tag"
                  :class="{ outdated: isOutdated(client) }"
                >
                  v{{ client.version }}{{ isOutdated(client) ? ' ↑' : '' }}
                </span>
              </div>
              <div
                v-if="platformLabel(client)"
                class="meta"
                :title="client.info?.platform || client.os || ''"
              >
                {{ platformLabel(client) }}
              </div>
            </div>
          </div>
        </div>
      </template>
    </div>
  </aside>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { SearchOutlined } from '@ant-design/icons-vue';
import { shortOs, shorten } from '../../utils/format.js';

const props = defineProps({
  clients: { type: Array, default: () => [] },
  selectedId: { type: String, default: '' },
  latestVersion: { type: String, default: '' },
});
const emit = defineEmits(['select']);

const query = ref('');
const status = ref('');
const collapsedGroups = reactive(new Set());
const searchRef = ref(null);

const terms = computed(() =>
  query.value
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean),
);
const filtering = computed(() => Boolean(query.value.trim() || status.value));

const visibleClients = computed(() =>
  props.clients.filter((client) => {
    if (status.value && client.status !== status.value) return false;
    if (!terms.value.length) return true;
    const haystack = [
      client.id,
      client.name,
      client.displayName,
      client.group,
      client.hostname,
      client.os,
      client.info?.platform,
      client.primaryIp,
      client.remoteAddress,
      client.version,
      ...(client.tags || []),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return terms.value.every((term) => haystack.includes(term));
  }),
);

const groups = computed(() => {
  const map = new Map();
  for (const client of visibleClients.value) {
    const key = client.group || client.name || client.hostname || client.id;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(client);
  }
  return [...map.entries()]
    .sort(([a], [b]) => String(a).localeCompare(String(b), 'zh-CN'))
    .map(([name, clients]) => ({
      name,
      clients,
      online: clients.filter((client) => client.status === 'online').length,
    }));
});

function isCollapsed(groupName) {
  if (terms.value.length) return false;
  return collapsedGroups.has(groupName);
}

function toggleGroup(groupName) {
  if (collapsedGroups.has(groupName)) collapsedGroups.delete(groupName);
  else collapsedGroups.add(groupName);
}

function clientLabel(client, groupName) {
  return client.displayName && client.displayName !== groupName
    ? client.displayName
    : client.hostname || client.id;
}

function clientMetaLine(client) {
  return Boolean(client.primaryIp || client.version);
}

function isOutdated(client) {
  return Boolean(props.latestVersion && client.version && client.version !== props.latestVersion);
}

function platformLabel(client) {
  const fullOs = client.info?.platform || client.os || '';
  return shorten(shortOs(fullOs), 34);
}

function clearSearch() {
  query.value = '';
  searchRef.value?.focus?.();
}

function onSearchKeydown(event) {
  if (event.key === 'Escape') {
    event.preventDefault();
    clearSearch();
    return;
  }
  if (event.key === 'Enter') {
    const first = visibleClients.value[0];
    if (first) emit('select', first.id);
  }
}

function onGlobalKeydown(event) {
  const tag = (event.target?.tagName || '').toLowerCase();
  const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
  if (event.key === '/' && !typing && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    searchRef.value?.focus?.();
    searchRef.value?.select?.();
  }
}

onMounted(() => document.addEventListener('keydown', onGlobalKeydown));
onBeforeUnmount(() => document.removeEventListener('keydown', onGlobalKeydown));
</script>

<style scoped>
.client-sidebar {
  width: 300px;
  flex: 0 0 300px;
  border-right: 1px solid var(--border);
  background: var(--panel);
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.client-sidebar-head {
  padding: 12px;
  display: flex;
  gap: 8px;
  border-bottom: 1px solid var(--border);
  flex-wrap: wrap;
}
.client-sidebar-head :deep(.ant-input-affix-wrapper) {
  flex: 1 1 100%;
}
.status-filter {
  width: 100%;
}
.search-hint {
  padding: 6px 14px 2px;
  font-size: 11.5px;
  color: var(--muted);
}
.search-hint b {
  color: var(--accent);
  font-weight: 600;
}
.client-list {
  overflow: auto;
  padding: 8px;
  flex: 1;
  min-height: 0;
}
.empty-hint {
  padding: 22px 14px;
  text-align: center;
  font-size: 13px;
  line-height: 1.7;
}
.empty-hint .small-text {
  font-size: 11.5px;
  margin-top: 4px;
}
.client-group {
  margin-bottom: 6px;
}
.client-group-head {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--panel-2);
  background: var(--panel-2);
  color: var(--text);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  text-align: left;
}
.client-group-head:hover {
  border-color: var(--border);
}
.client-group-head .group-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.client-group-head .group-count {
  color: var(--muted);
  font-weight: 500;
}
.client-group-head .group-arrow {
  color: var(--muted);
  width: 10px;
}
.client-group-body {
  padding-left: 6px;
}
.client-item {
  padding: 8px 10px;
  border-radius: 8px;
  cursor: pointer;
  border: 1px solid transparent;
  margin-bottom: 4px;
}
.client-item:hover {
  background: var(--panel-2);
}
.client-item.active {
  background: #12293a;
  border-color: #24506c;
}
.client-item .name {
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}
.client-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.client-item .meta {
  color: var(--muted);
  font-size: 11.5px;
  margin-top: 2px;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
  background: var(--red);
  flex: 0 0 8px;
}
.dot.online {
  background: var(--green);
  box-shadow: 0 0 6px rgba(61, 220, 151, 0.7);
}
.version-tag {
  color: var(--muted);
}
.version-tag.outdated {
  color: var(--yellow);
}
</style>
