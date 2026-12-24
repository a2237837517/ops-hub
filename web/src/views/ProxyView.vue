<template>
  <div class="page-panel proxy-view">
    <div class="page-head">
      <div>
        <h2>代理管理</h2>
        <p class="muted">三种访问方式各一张表，打开开关后可一键复制对应配置。</p>
      </div>
      <a-button :loading="loading" @click="loadProxyOverview()">
        <template #icon><ReloadOutlined /></template>
        刷新
      </a-button>
    </div>

    <a-alert
      v-if="errorText"
      type="error"
      :message="errorText"
      show-icon
      class="proxy-error"
      closable
      @close="errorText = ''"
    />

    <div class="proxy-service-bar">
      <div class="proxy-service-info">
        <a-tag :color="enabled ? 'success' : 'default'">{{ enabled ? '运行中' : '已停止' }}</a-tag>
        <b>{{ endpoint }}</b>
        <span v-if="!enabled" class="muted small-text">（点右侧启动）</span>
        <span class="muted small-text">{{ statLine }}</span>
      </div>
      <div class="proxy-service-actions">
        <a-button
          :type="enabled ? 'default' : 'primary'"
          :danger="enabled"
          @click="toggleSocks5Service"
        >
          {{ enabled ? '停止服务' : '启动服务' }}
        </a-button>
        <a-tooltip title="重置后所有已配置的客户端都要重新复制">
          <a-button @click="rotateSocks5Token">重置密码</a-button>
        </a-tooltip>
      </div>
    </div>

    <!-- 模式 1：中央 SOCKS5 -->
    <div class="proxy-mode-block">
      <div class="proxy-mode-head">
        <h3>① 中央 SOCKS5（公网直连）</h3>
        <div class="proxy-mode-bulk">
          <a-button size="small" @click="bulkToggleProxy('central', true)">全部开</a-button>
          <a-button size="small" danger @click="bulkToggleProxy('central', false)">全部关</a-button>
          <a-button size="small" @click="copyAllYaml('central')">复制全部</a-button>
          <a-button
            size="small"
            :loading="testAll.running"
            @click="measureAllLatency"
          >
            {{ testAllButtonText }}
          </a-button>
        </div>
        <span class="muted small-text mode-note">
          连 <code>{{ mode1Endpoint }}</code>。需要阿里云安全组放行端口。适合任意设备临时用，明文传输，靠密码保护。
        </span>
      </div>

      <div class="proxy-sub-bar">
        <div class="proxy-sub-main">
          <div class="proxy-sub-title">Clash Verge 订阅地址</div>
          <a-input
            :value="subscriptionUrl"
            readonly
            placeholder="加载中..."
            class="proxy-sub-url"
            @focus="selectSubUrl"
            @click="selectSubUrl"
          />
          <div class="muted small-text">{{ subscriptionHint }}</div>
        </div>
        <div class="proxy-sub-actions">
          <a-button type="primary" :disabled="!subscriptionUrl" @click="copySubscriptionUrl">
            复制订阅地址
          </a-button>
          <a-tooltip title="重置后旧订阅地址立即失效">
            <a-button @click="rotateSubscriptionToken">重置订阅</a-button>
          </a-tooltip>
        </div>
      </div>

      <ProxyModeTable
        mode="central"
        :clients="clients"
        :forwards="forwards"
        :latency="latency"
        :testing="testing"
        :pending-key="pendingKey"
        @toggle="toggleModeClient"
        @test-latency="measureLatency"
        @copy="copyClientConfig"
        @goto="gotoClient"
      />
    </div>

    <!-- 模式 2：本地加密 SOCKS5 -->
    <div class="proxy-mode-block">
      <div class="proxy-mode-head">
        <h3>② 本地加密 SOCKS5（不开放公网端口）</h3>
        <div class="proxy-mode-bulk">
          <a-button size="small" @click="bulkToggleProxy('encrypted', true)">全部开</a-button>
          <a-button size="small" danger @click="bulkToggleProxy('encrypted', false)">全部关</a-button>
          <a-button size="small" @click="copyAllYaml('encrypted')">复制全部</a-button>
        </div>
        <span class="muted small-text mode-note">
          走 <code>wss://</code> 443，全程 TLS 加密。需要在你自己的电脑运行一次命令，之后 Clash 填
          <code>127.0.0.1:1080</code>。
        </span>
      </div>
      <ProxyModeTable
        mode="encrypted"
        :clients="clients"
        :forwards="forwards"
        :latency="latency"
        :testing="testing"
        :pending-key="pendingKey"
        @toggle="toggleModeClient"
        @test-latency="measureLatency"
        @copy="copyClientConfig"
        @goto="gotoClient"
      />
    </div>

    <!-- 模式 3：端口转发 -->
    <div class="proxy-mode-block">
      <div class="proxy-mode-head">
        <h3>③ 端口转发（访问客户端上的某个端口）</h3>
        <div class="proxy-mode-bulk">
          <a-button size="small" @click="bulkToggleProxy('forward', true)">全部开</a-button>
          <a-button size="small" danger @click="bulkToggleProxy('forward', false)">全部关</a-button>
          <a-button size="small" @click="copyAllYaml('forward')">复制全部</a-button>
        </div>
        <span class="muted small-text mode-note">
          点「生成命令」后填写<b>目标端口</b>（如 3306 数据库、7002 Web），本地会自动分配一个端口给你。走
          wss/443，不开放公网端口。
        </span>
      </div>
      <ProxyModeTable
        mode="forward"
        :clients="clients"
        :forwards="forwards"
        :latency="latency"
        :testing="testing"
        :pending-key="pendingKey"
        @toggle="toggleModeClient"
        @test-latency="measureLatency"
        @copy="copyClientConfig"
        @add-forward="addForward"
        @remove-forward="removeForward"
        @goto="gotoClient"
      />
    </div>

    <div class="proxy-legend muted small-text">
      「代理」开关是总开关：关掉后该客户端在三种模式下都不可用。「连接」= 中央直连 + 隧道的活跃流数量，鼠标悬停可看分类。
    </div>

    <div class="proxy-conn-block">
      <div class="proxy-mode-head">
        <h3>活跃连接明细</h3>
        <span class="muted small-text">
          当前正在经过本机的隧道连接，断开后会拒绝该客户端 60 秒内重连
        </span>
        <a-button size="small" @click="loadConnections">
          <template #icon><ReloadOutlined /></template>
          刷新
        </a-button>
      </div>
      <div class="tunnel-list">
        <span v-if="connectionsError" class="error">{{ connectionsError }}</span>
        <span v-else-if="!tunnels.length" class="muted">暂无活跃连接</span>
        <div v-for="tunnel in tunnels" :key="tunnel.id" class="tunnel-item">
          <span>
            <b>{{ clientName(tunnel.clientId) }}</b>
            <span class="muted small-text"> · {{ tunnel.remoteAddress || '' }}</span>
            <br />
            <span class="muted small-text">{{ tunnelDetail(tunnel) }}</span>
          </span>
          <a-button size="small" danger @click="closeTunnel(tunnel.id)">断开</a-button>
        </div>
      </div>
    </div>

    <PromptModal
      v-model:open="forwardPrompt.open"
      title="添加端口转发"
      :message="forwardPromptMessage"
      initial="3306"
      confirm-text="添加"
      :loading="forwardPrompt.loading"
      @confirm="confirmAddForward"
    />
  </div>
</template>

<script setup>
import { computed, h, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ReloadOutlined } from '@ant-design/icons-vue';
import { App } from 'ant-design-vue';
import { api, apiUrl } from '../api/http.js';
import { buildClashYaml, copyText } from '../utils/clash.js';
import { confirmDialog } from '../utils/dialog.js';
import PromptModal from '../components/common/PromptModal.vue';
import ProxyModeTable from '../components/proxy/ProxyModeTable.vue';

const router = useRouter();
const { modal, message } = App.useApp();

const loading = ref(false);
const errorText = ref('');
const info = ref({});
const forwards = ref([]);
const tunnels = ref([]);
const connectionsError = ref('');
const latency = reactive(new Map());
const testing = reactive(new Set());
const pendingKey = reactive(new Set());
const testAll = reactive({ running: false, done: 0, total: 0, result: '' });
const forwardPrompt = reactive({ open: false, client: null, loading: false });

let alive = true;
let pollTimer = null;
let testAllResetTimer = null;

const enabled = computed(() => Boolean(info.value.enabled));
const host = computed(() => info.value.publicHost || info.value.host || '-');
const port = computed(() => info.value.port || '-');
const endpoint = computed(() => (enabled.value ? `${host.value}:${port.value}` : '未监听'));
const mode1Endpoint = computed(
  () => `${host.value}:${port.value}${enabled.value ? '' : '（未启动）'}`,
);
const clients = computed(() => info.value.clients || []);
const statLine = computed(() => {
  const list = clients.value;
  const proxyOn = list.filter((client) => client.proxyEnabled).length;
  const totalStreams = list.reduce((sum, client) => sum + (client.activeStreams || 0), 0);
  return `在线 ${list.length} · 代理开 ${proxyOn} · 连接 ${totalStreams}`;
});
const subscriptionUrl = computed(() => {
  const subPath =
    info.value.subscriptionPath ||
    (info.value.subscriptionToken ? `sub/${info.value.subscriptionToken}/clash.yaml` : '');
  return subPath ? apiUrl(subPath) : '';
});
const subscriptionHint = computed(() =>
  enabled.value
    ? 'Clash Verge：配置 → 新建 → 从 URL 导入，粘贴此地址；仅包含本表已开启的在线客户端。地址含随机 token，请勿外传。'
    : '服务未启动，Clash 拉取会失败；先点上方「启动服务」。',
);
const testAllButtonText = computed(() => {
  if (testAll.running) return `测速中 ${testAll.done}/${testAll.total}`;
  if (testAll.result) return testAll.result;
  return '一键测延时';
});
const forwardPromptMessage = computed(() => {
  const client = forwardPrompt.client;
  if (!client) return '';
  return `客户端：${client.name || client.id}\n\n填写要访问的目标端口（MySQL 3306 / Web 7002 等）。\n本地会自动分配一个端口。`;
});

async function loadProxyOverview({ silent = false } = {}) {
  if (!silent) loading.value = true;
  try {
    const data = await api('/api/socks5');
    info.value = data.socks5 || {};
    try {
      const fw = await api('/api/forwards');
      forwards.value = fw.forwards || [];
    } catch {
      forwards.value = [];
    }
    errorText.value = '';
    await loadConnections();
  } catch (error) {
    errorText.value = `加载失败: ${error.message}`;
    if (!silent) message.error(error.message);
  } finally {
    loading.value = false;
  }
}

async function loadConnections() {
  try {
    const data = await api('/api/tunnels');
    tunnels.value = data.tunnels || [];
    connectionsError.value = '';
  } catch (error) {
    connectionsError.value = `加载失败: ${error.message}`;
  }
}

function clientName(clientId) {
  const found = clients.value.find((client) => client.id === clientId);
  return found ? found.name || clientId : clientId;
}

function tunnelDetail(tunnel) {
  const streams = tunnel.streams || [];
  if (!streams.length) return '已连接，暂无转发目标';
  return streams
    .map((stream) => `${stream.target}${stream.localPort ? `（本地 ${stream.localPort}）` : ''}`)
    .join('，');
}

async function toggleModeClient(client, mode, next) {
  const key = `${mode}:${client.id}`;
  if (pendingKey.has(key)) return;
  pendingKey.add(key);
  try {
    const data = await api(`/api/socks5/modes/${mode}/clients/${encodeURIComponent(client.id)}`, {
      method: 'POST',
      body: { enabled: next },
    });
    if (data.socks5) info.value = data.socks5;
    await loadProxyOverview({ silent: true });
  } catch (error) {
    message.error(`切换失败: ${error.message}`);
  } finally {
    pendingKey.delete(key);
  }
}

async function bulkToggleProxy(mode, nextEnabled) {
  const modeName =
    { central: '① 中央 SOCKS5', encrypted: '② 本地加密', forward: '③ 端口转发' }[mode] || mode;
  const label = nextEnabled ? '全部开启' : '全部关闭';
  const ok = await confirmDialog(modal, {
    title: `${modeName} · ${label}`,
    message: nextEnabled
      ? `允许所有在线客户端使用「${modeName}」。不影响其他两种模式。确认？`
      : `禁止所有客户端使用「${modeName}」，正在使用的连接会断开。不影响其他两种模式。确认？`,
    confirmText: label,
    danger: !nextEnabled,
  });
  if (!ok) return;
  try {
    const data = await api(`/api/socks5/modes/${mode}/clients`, {
      method: 'POST',
      body: { enabled: nextEnabled },
    });
    if (data.socks5) info.value = data.socks5;
    await loadProxyOverview({ silent: true });
  } catch (error) {
    message.error(`操作失败: ${error.message}`);
  }
}

async function toggleSocks5Service() {
  const isEnabled = enabled.value;
  const ok = await confirmDialog(modal, {
    title: isEnabled ? '停止代理服务' : '启动代理服务',
    message: isEnabled
      ? '停止后所有客户端都无法作为出口，正在使用的连接会断开。确认？'
      : '启动后客户端可被用作代理出口。确认？',
    confirmText: isEnabled ? '停止' : '启动',
    danger: isEnabled,
  });
  if (!ok) return;
  try {
    await api(`/api/socks5/${isEnabled ? 'disable' : 'enable'}`, { method: 'POST' });
    await loadProxyOverview();
  } catch (error) {
    message.error(`操作失败: ${error.message}`);
  }
}

async function rotateSocks5Token() {
  const ok = await confirmDialog(modal, {
    title: '重置密码',
    message: '重置后所有已复制到 Clash 的配置都要重新复制。确认？',
    confirmText: '重置',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('/api/socks5/token', { method: 'POST' });
    await loadProxyOverview();
  } catch (error) {
    message.error(`重置失败: ${error.message}`);
  }
}

async function rotateSubscriptionToken() {
  const ok = await confirmDialog(modal, {
    title: '重置订阅地址',
    message: '重置后旧订阅地址立即失效，Clash Verge 里需要重新导入新地址。代理密码不受影响。确认？',
    confirmText: '重置',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('/api/socks5/subscription-token', { method: 'POST' });
    await loadProxyOverview();
  } catch (error) {
    message.error(`重置失败: ${error.message}`);
  }
}

function selectSubUrl(event) {
  event.target?.select?.();
}

async function copySubscriptionUrl() {
  if (!subscriptionUrl.value) return;
  try {
    await copyText(subscriptionUrl.value);
    message.success('已复制订阅地址');
  } catch (error) {
    showCopyError(error);
  }
}

function showCopyError(error) {
  const text = String(error?.message || error || '');
  const detail = text.startsWith('复制失败，请手动复制：')
    ? text.replace(/^复制失败，请手动复制：\n*/, '')
    : text;
  modal.warning({
    title: '复制失败，请手动复制',
    width: 720,
    content: h(
      'pre',
      {
        style:
          'white-space:pre-wrap;word-break:break-all;user-select:all;max-height:50vh;overflow:auto;margin:0;',
      },
      detail,
    ),
  });
}

async function copyAllYaml(mode) {
  const list = clients.value.filter((client) => client.modes && client.modes[mode]);
  if (!list.length) {
    message.warning('该模式下没有已开启的客户端');
    return;
  }
  const lines = list
    .slice()
    .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN'))
    .map((client) => buildClashYaml(client, info.value, mode));
  const header =
    mode === 'encrypted'
      ? '# 模式②：需先在每台客户端对应的电脑上运行 tunnel 命令，再使用下列节点\n'
      : '# 模式①：公网直连，直接用\n';
  try {
    await copyText(header + lines.join('\n'));
    message.success(`已复制 ${list.length} 条`);
  } catch (error) {
    showCopyError(error);
  }
}

async function copyClientConfig(client, mode) {
  if (mode === 'central') {
    try {
      await copyText(buildClashYaml(client, info.value, 'central'));
      message.success('已复制配置');
    } catch (error) {
      showCopyError(error);
    }
    return;
  }
  if (mode === 'encrypted') {
    try {
      const data = await api(`/api/clients/${encodeURIComponent(client.id)}/tunnel-command`, {
        method: 'POST',
        body: { socks5: { port: 1080, userSelect: false } },
      });
      const yaml = buildClashYaml(client, info.value, 'encrypted');
      const full = `# 1) 先在你的电脑运行这条命令：\n# ${data.command}\n#\n# 2) 然后 Clash 加这个节点：\n${yaml}`;
      await copyText(full);
      message.success('已复制（含命令）');
    } catch (error) {
      if (String(error.message).startsWith('复制失败')) showCopyError(error);
      else message.error(`生成失败: ${error.message}`);
    }
  }
}

function addForward(client) {
  forwardPrompt.client = client;
  forwardPrompt.open = true;
}

async function confirmAddForward(answer) {
  const client = forwardPrompt.client;
  if (!client) return;
  if (!answer.trim()) {
    message.warning('不能为空');
    return;
  }
  const targetPort = Number(String(answer).trim());
  if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
    message.warning('端口无效，请输入 1-65535 的数字');
    return;
  }
  const localPort = targetPort > 10000 ? targetPort + 1 : 10000 + targetPort;
  forwardPrompt.loading = true;
  try {
    let tunnelData;
    try {
      await api('/api/forwards', {
        method: 'POST',
        body: {
          clientId: client.id,
          targetPort,
          localPort,
          clientName: client.name,
        },
      });
      tunnelData = await api(`/api/clients/${encodeURIComponent(client.id)}/tunnel-command`, {
        method: 'POST',
        body: { forwards: [{ local: localPort, host: '127.0.0.1', port: targetPort }] },
      });
    } catch (error) {
      message.error(`失败: ${error.message}`);
      return;
    }
    const text = [
      `# 客户端：${client.name || client.id}`,
      `# 目标端口：${targetPort}  →  本地端口：${localPort}`,
      `# 运行后在你自己电脑访问 127.0.0.1:${localPort}`,
      '',
      tunnelData.command,
    ].join('\n');
    forwardPrompt.open = false;
    await loadProxyOverview({ silent: true });
    try {
      await copyText(text);
      message.success('已添加转发规则并复制命令');
    } catch (error) {
      showCopyError(error);
    }
  } finally {
    forwardPrompt.loading = false;
  }
}

async function removeForward(id) {
  try {
    await api(`/api/forwards/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadProxyOverview({ silent: true });
    message.success('已删除转发规则');
  } catch (error) {
    message.error(`删除失败: ${error.message}`);
  }
}

async function measureLatency(clientId) {
  if (testing.has(clientId)) return null;
  testing.add(clientId);
  try {
    const data = await api(`/api/clients/${encodeURIComponent(clientId)}/latency?rounds=3`);
    latency.set(clientId, { ms: data.latencyMs, at: Date.now() });
    return data.latencyMs;
  } catch (error) {
    latency.set(clientId, { error: error.message, at: Date.now() });
    return null;
  } finally {
    testing.delete(clientId);
  }
}

async function measureAllLatency() {
  if (testAll.running) return;
  const ids = clients.value.map((client) => client.id);
  if (!ids.length) {
    message.warning('没有在线客户端');
    return;
  }
  clearTimeout(testAllResetTimer);
  testAll.running = true;
  testAll.done = 0;
  testAll.total = ids.length;
  testAll.result = '';

  const queue = [...ids];
  const results = [];
  const worker = async () => {
    while (queue.length) {
      const id = queue.shift();
      const ms = await measureLatency(id);
      results.push(ms);
      testAll.done += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, ids.length) }, worker));

  const ok = results.filter((value) => Number.isFinite(value));
  testAll.running = false;
  testAll.result = ok.length
    ? `完成 平均${Math.round(ok.reduce((sum, value) => sum + value, 0) / ok.length)}ms`
    : '测速失败';
  testAllResetTimer = setTimeout(() => {
    testAll.result = '';
  }, 3000);
}

async function closeTunnel(id) {
  try {
    await api(`/api/tunnels/${encodeURIComponent(id)}/close`, {
      method: 'POST',
      body: { blockSeconds: 60 },
    });
    await loadConnections();
    await loadProxyOverview({ silent: true });
  } catch (error) {
    message.error(`断开失败: ${error.message}`);
  }
}

function gotoClient(clientId) {
  router.push({ path: '/clients', query: { client: clientId } });
}

onMounted(async () => {
  await loadProxyOverview();
  pollTimer = setInterval(() => {
    if (!alive) return;
    if (testing.size > 0 || testAll.running) return;
    loadProxyOverview({ silent: true }).catch(() => {});
  }, 5000);
});

onBeforeUnmount(() => {
  alive = false;
  clearInterval(pollTimer);
  clearTimeout(testAllResetTimer);
});
</script>

<style scoped>
.proxy-error {
  margin-bottom: 12px;
}
.proxy-service-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--panel);
  margin-bottom: 16px;
}
.proxy-service-info {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.proxy-service-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.proxy-mode-block {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--panel);
  padding: 14px;
  margin-bottom: 16px;
}
.proxy-mode-head {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.proxy-mode-head h3 {
  margin: 0;
  font-size: 16px;
  color: var(--text);
}
.proxy-mode-bulk {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.mode-note {
  flex: 1 1 260px;
}
.mode-note code {
  background: #0b1117;
  border: 1px solid var(--border);
  padding: 1px 5px;
  border-radius: 4px;
  color: var(--text);
}
.proxy-sub-bar {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel-2);
  margin-bottom: 12px;
}
.proxy-sub-main {
  flex: 1;
  min-width: 260px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.proxy-sub-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
}
.proxy-sub-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.proxy-legend {
  margin: 4px 0 16px;
}
.proxy-conn-block {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--panel);
  padding: 14px;
}
.tunnel-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tunnel-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel-2);
}
.small-text {
  font-size: 12px;
}
</style>
