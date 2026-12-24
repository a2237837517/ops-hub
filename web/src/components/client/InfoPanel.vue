<template>
  <div class="info-grid">
    <a-card v-for="card in cards" :key="card.title" size="small" :title="card.title" class="info-card">
      <div v-for="line in card.lines" :key="line.k + line.v" class="info-line">
        <span class="k">{{ line.k }}</span>
        <span class="v" :class="line.cls">{{ line.v }}</span>
      </div>
      <div v-if="card.tags?.length" class="info-tags">
        <a-tag v-for="tag in card.tags" :key="tag" color="blue">{{ tag }}</a-tag>
      </div>
    </a-card>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { collectClientIps, formatBytes, formatUptime } from '../../utils/format.js';

const props = defineProps({
  client: { type: Object, required: true },
});

const cards = computed(() => {
  const client = props.client;
  const info = client.info || {};
  const memory = info.memory || {};
  const cpu = info.cpu || {};
  const disks = Array.isArray(info.disks) ? info.disks : [];
  const ips = collectClientIps(client);
  const tags = Array.isArray(client.tags) ? client.tags : [];

  const systemLines = [
    { k: '主机名', v: info.hostname || client.hostname || '-' },
    { k: '系统', v: [info.os, info.platform, info.platformVersion].filter(Boolean).join(' ') || client.os || '-' },
    { k: '内核', v: [info.kernelVersion, info.kernelArch].filter(Boolean).join(' ') || client.arch || '-' },
    { k: '运行时间', v: info.uptimeSec ? formatUptime(info.uptimeSec) : '-' },
    { k: 'Agent', v: info.agentVersion || client.version || '-' },
    { k: '客户端 ID', v: client.id },
  ];
  const networkLines = [
    { k: '连接地址', v: client.remoteAddress || '-' },
    ...ips.slice(0, 8).map((item) => ({ k: item.label || 'IP', v: item.ip, cls: 'info-net-ip' })),
  ];
  if (!networkLines.length) networkLines.push({ k: 'IP', v: '未采集' });
  const cpuLines = [
    { k: 'CPU', v: cpu.model || '-' },
    { k: '核心', v: cpu.logical ? `${cpu.cores || '?'} 物理 / ${cpu.logical} 逻辑` : '-' },
    {
      k: '负载',
      v: info.load
        ? `${info.load.load1 ?? '-'} / ${info.load.load5 ?? '-'} / ${info.load.load15 ?? '-'}`
        : '-',
    },
    {
      k: '内存',
      v: memory.total
        ? `${formatBytes(memory.used || 0)} / ${formatBytes(memory.total)} (${Number(memory.percent || 0).toFixed(1)}%)`
        : '-',
    },
  ];
  const diskLines = disks.slice(0, 6).map((disk) => ({
    k: disk.mountpoint || disk.device || '磁盘',
    v: `${formatBytes(disk.free || 0)} 可用 / ${formatBytes(disk.total || 0)}`,
  }));
  if (!diskLines.length) diskLines.push({ k: '磁盘', v: '未采集' });

  const result = [
    { title: '系统信息', lines: systemLines },
    { title: '网络 / IP', lines: networkLines },
    { title: 'CPU / 内存', lines: cpuLines },
    { title: '磁盘', lines: diskLines },
  ];
  if (tags.length) result.push({ title: '标签', lines: [], tags });
  return result;
});
</script>

<style scoped>
.info-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 12px;
}
.info-card {
  background: var(--panel);
}
.info-line {
  display: flex;
  gap: 12px;
  padding: 3px 0;
  font-size: 13px;
  line-height: 1.5;
}
.info-line .k {
  flex: 0 0 88px;
  color: var(--muted);
  word-break: break-all;
}
.info-line .v {
  flex: 1;
  min-width: 0;
  word-break: break-all;
}
.info-line .info-net-ip {
  color: var(--accent);
  font-family: 'JetBrains Mono', Consolas, 'Courier New', monospace;
}
.info-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
</style>
