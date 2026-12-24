<template>
  <a-table
    :columns="columns"
    :data-source="sortedClients"
    :pagination="false"
    row-key="id"
    size="small"
    :scroll="{ x: 860 }"
    class="proxy-table"
  >
    <template #bodyCell="{ column, record }">
      <template v-if="column.key === 'client'">
        <div class="proxy-name">{{ record.name || record.id }}</div>
        <div class="muted small-text">{{ record.id }}</div>
      </template>

      <template v-else-if="column.key === 'remoteAddress'">
        <span class="muted">{{ record.remoteAddress || '-' }}</span>
      </template>

      <template v-else-if="column.key === 'proxy'">
        <span class="proxy-switch-wrap" :title="enabled(record) ? '点击关闭' : '点击开启'">
          <a-switch
            size="small"
            :checked="enabled(record)"
            :loading="pendingKey.has(`${mode}:${record.id}`)"
            @change="(checked) => $emit('toggle', record, mode, checked)"
          />
          <span class="proxy-switch-text" :class="{ on: enabled(record) }">
            {{ enabled(record) ? '已开启' : '已关闭' }}
          </span>
        </span>
      </template>

      <template v-else-if="column.key === 'streams'">
        <span class="proxy-stream-badge" :class="{ active: Number(record.activeStreams || 0) > 0 }">
          {{ Number(record.activeStreams || 0) }}
        </span>
      </template>

      <template v-else-if="column.key === 'latency'">
        <span v-if="testing.has(record.id)" class="lat-value lat-testing">测…</span>
        <span
          v-else-if="latency.has(record.id)"
          class="lat-value"
          :class="latencyClass(latency.get(record.id).ms)"
          :title="latency.get(record.id).error || '点击重新测'"
          @click="$emit('test-latency', record.id)"
        >
          <template v-if="latency.get(record.id).error">失败</template>
          <template v-else>
            {{
              latency.get(record.id).ms < 10
                ? latency.get(record.id).ms.toFixed(1)
                : Math.round(latency.get(record.id).ms)
            }}<small>ms</small>
          </template>
        </span>
        <a-button
          v-else
          size="small"
          type="text"
          class="lat-btn"
          title="点击测延时"
          @click="$emit('test-latency', record.id)"
        >
          测
        </a-button>
      </template>

      <template v-else-if="column.key === 'config'">
        <div v-if="mode === 'forward'" class="fwd-inner">
          <template v-if="forwardsOf(record.id).length">
            <span v-for="item in forwardsOf(record.id)" :key="item.id" class="fwd-chip">
              <code>{{ item.localPort }}</code> → <code>{{ item.targetPort }}</code>
              <a-button
                type="text"
                size="small"
                danger
                class="fwd-remove"
                title="删除这条规则"
                @click.stop="$emit('remove-forward', item.id)"
              >
                ×
              </a-button>
            </span>
          </template>
          <span v-else class="muted small-text">未配置</span>
          <a-button
            size="small"
            :disabled="!enabled(record)"
            :title="enabled(record) ? '' : '先打开代理'"
            @click="$emit('add-forward', record)"
          >
            + 添加
          </a-button>
          <a-button size="small" title="打开该客户端管理页" @click="$emit('goto', record.id)">
            管理
          </a-button>
        </div>
        <div v-else class="fwd-inner">
          <a-button
            size="small"
            :disabled="!enabled(record)"
            :title="enabled(record) ? '' : '先打开代理'"
            @click="$emit('copy', record, mode)"
          >
            复制配置
          </a-button>
          <a-button size="small" title="打开该客户端管理页" @click="$emit('goto', record.id)">
            管理
          </a-button>
        </div>
      </template>
    </template>

    <template #emptyText>
      <span class="muted">没有在线客户端</span>
    </template>
  </a-table>
</template>

<script setup>
import { computed } from 'vue';
import { latencyClass } from '../../utils/format.js';

const props = defineProps({
  mode: { type: String, required: true },
  clients: { type: Array, default: () => [] },
  forwards: { type: Array, default: () => [] },
  latency: { type: Map, required: true },
  testing: { type: Set, required: true },
  pendingKey: { type: Set, required: true },
});
defineEmits(['toggle', 'test-latency', 'copy', 'add-forward', 'remove-forward', 'goto']);

const sortedClients = computed(() =>
  props.clients
    .slice()
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN')),
);

const columns = computed(() => [
  { title: '客户端', key: 'client', width: 200 },
  { title: '出口 IP', key: 'remoteAddress', width: 130 },
  { title: '代理', key: 'proxy', width: 120 },
  { title: '连接', key: 'streams', width: 70 },
  { title: '延时', key: 'latency', width: 90 },
  { title: props.mode === 'forward' ? '转发规则' : '配置', key: 'config', width: 250 },
]);

function enabled(client) {
  return Boolean(client.modes && client.modes[props.mode]);
}

function forwardsOf(clientId) {
  return props.forwards.filter((item) => item.clientId === clientId);
}
</script>

<style scoped>
.proxy-name {
  font-weight: 600;
}
.small-text {
  font-size: 11.5px;
}
.proxy-switch-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.proxy-switch-text {
  color: var(--muted);
  font-size: 12px;
}
.proxy-switch-text.on {
  color: var(--green);
}
.proxy-stream-badge {
  display: inline-block;
  min-width: 24px;
  text-align: center;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--panel-2);
  color: var(--muted);
  font-size: 12px;
}
.proxy-stream-badge.active {
  background: rgba(63, 182, 255, 0.18);
  color: var(--accent);
}
.lat-value {
  cursor: pointer;
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
}
.lat-value small {
  font-weight: 400;
  font-size: 11px;
  margin-left: 1px;
}
.lat-value.lat-testing {
  color: var(--muted);
  font-weight: 400;
}
.lat-good {
  color: var(--green);
}
.lat-ok {
  color: #8fd3ff;
}
.lat-warn {
  color: var(--yellow);
}
.lat-bad {
  color: var(--red);
}
.lat-btn {
  padding: 0 6px;
}
.fwd-inner {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.fwd-chip {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px 4px 2px 7px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--panel-2);
  font-size: 11.5px;
  white-space: nowrap;
}
.fwd-chip code {
  color: var(--accent);
  font-family: 'JetBrains Mono', Consolas, 'Courier New', monospace;
}
.fwd-remove {
  padding: 0 2px !important;
  min-width: 18px;
  height: 18px;
  line-height: 18px;
}
</style>
