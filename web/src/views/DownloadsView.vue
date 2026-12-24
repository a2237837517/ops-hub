<template>
  <div class="page-panel downloads-view">
    <div class="page-head">
      <div>
        <h2>下载客户端</h2>
        <p class="muted">选择目标系统下载安装包，然后按下面的步骤安装。安装包由本机 Hub 直接提供。</p>
      </div>
      <a-button :loading="loading" @click="loadDownloads">
        <template #icon><ReloadOutlined /></template>
        刷新列表
      </a-button>
    </div>

    <a-alert v-if="errorText" type="error" :message="errorText" show-icon class="download-error" />

    <div class="download-grid">
      <a-card title="🪟 Windows" class="download-card">
        <p class="muted">Windows Server 2008 R2 / 2012 / 2016 / 2019 / 2022，Windows 10/11</p>
        <div class="download-actions">
          <a-button
            v-if="fileByName('ops-agent-windows-amd64.zip')"
            type="primary"
            :href="fileUrl('ops-agent-windows-amd64.zip')"
            download="ops-agent-windows-amd64.zip"
          >
            Windows x64
          </a-button>
          <a-tooltip v-else title="本机还没有生成这个安装包，请先运行 ./scripts/package-agent.sh">
            <a-button type="primary" disabled>Windows x64</a-button>
          </a-tooltip>

          <a-button
            v-if="fileByName('ops-agent-windows-386.zip')"
            :href="fileUrl('ops-agent-windows-386.zip')"
            download="ops-agent-windows-386.zip"
          >
            Windows x86
          </a-button>
          <a-tooltip v-else title="本机还没有生成这个安装包，请先运行 ./scripts/package-agent.sh">
            <a-button disabled>Windows x86</a-button>
          </a-tooltip>
        </div>
        <a-button type="link" class="config-link" :loading="configLoading.windows" @click="downloadAgentConfig('windows')">
          下载 config.json（Windows）
        </a-button>
      </a-card>

      <a-card title="🐧 Linux" class="download-card">
        <p class="muted">主流 x86_64 / arm64 发行版（CentOS、Ubuntu、Debian、Rocky 等）</p>
        <div class="download-actions">
          <a-button
            v-if="fileByName('ops-agent-linux-amd64.tar.gz')"
            type="primary"
            :href="fileUrl('ops-agent-linux-amd64.tar.gz')"
            download="ops-agent-linux-amd64.tar.gz"
          >
            Linux x64
          </a-button>
          <a-tooltip v-else title="本机还没有生成这个安装包，请先运行 ./scripts/package-agent.sh">
            <a-button type="primary" disabled>Linux x64</a-button>
          </a-tooltip>

          <a-button
            v-if="fileByName('ops-agent-linux-arm64.tar.gz')"
            :href="fileUrl('ops-agent-linux-arm64.tar.gz')"
            download="ops-agent-linux-arm64.tar.gz"
          >
            Linux arm64
          </a-button>
          <a-tooltip v-else title="本机还没有生成这个安装包，请先运行 ./scripts/package-agent.sh">
            <a-button disabled>Linux arm64</a-button>
          </a-tooltip>

          <a-button
            v-if="fileByName('ops-agent-linux-386.tar.gz')"
            :href="fileUrl('ops-agent-linux-386.tar.gz')"
            download="ops-agent-linux-386.tar.gz"
          >
            Linux x86
          </a-button>
          <a-tooltip v-else title="本机还没有生成这个安装包，请先运行 ./scripts/package-agent.sh">
            <a-button disabled>Linux x86</a-button>
          </a-tooltip>
        </div>
        <a-button type="link" class="config-link" :loading="configLoading.linux" @click="downloadAgentConfig('linux')">
          下载 config.json（Linux）
        </a-button>
      </a-card>
    </div>

    <a-card title="安装步骤" class="download-steps">
      <ol>
        <li>下载对应系统的安装包，解压到目标机器。</li>
        <li>
          点击「下载 config.json」，把 <code>server</code>、<code>enrollmentToken</code>
          填好后放到安装包目录；或直接使用下载到的配置。
        </li>
        <li>
          Windows：右键 <code>install.bat</code> → 以管理员身份运行；Linux：<code>sudo ./install-linux.sh</code>。
        </li>
        <li>回到本页面刷新，客户端会出现在左侧列表。</li>
      </ol>
      <p class="muted small-text">
        注意：安装包里的 <code>config.json</code> 含注册令牌，等同于把该机器接入本 Hub 的凭据，请只发给授权设备。
      </p>
    </a-card>

    <a-card class="download-list-card">
      <template #title>本机可下载文件</template>
      <div v-if="loading && !files.length" class="muted">加载中...</div>
      <div v-else-if="!files.length" class="muted empty-downloads">
        本机还没有安装包。在项目目录运行 <code>./scripts/package-agent.sh</code> 生成后刷新。
      </div>
      <div v-else class="download-list">
        <div v-for="file in files" :key="file.name" class="download-file-row">
          <a :href="fileUrl(file.name)" :download="file.name">{{ file.name }}</a>
          <span class="size muted">{{ formatBytes(file.size) }}</span>
        </div>
      </div>
    </a-card>
  </div>
</template>

<script setup>
import { onMounted, reactive, ref } from 'vue';
import { ReloadOutlined } from '@ant-design/icons-vue';
import { App } from 'ant-design-vue';
import { api, apiBlob, apiUrl, triggerDownload } from '../api/http.js';
import { formatBytes } from '../utils/format.js';

const { message } = App.useApp();

const files = ref([]);
const loading = ref(false);
const errorText = ref('');
const configLoading = reactive({ windows: false, linux: false });

function fileByName(name) {
  return files.value.find((file) => file.name === name) || null;
}

function fileUrl(name) {
  return apiUrl(`downloads/${encodeURIComponent(name)}`);
}

async function loadDownloads() {
  loading.value = true;
  errorText.value = '';
  try {
    const data = await api('/api/downloads');
    files.value = data.files || [];
  } catch (error) {
    errorText.value = `加载失败: ${error.message}`;
  } finally {
    loading.value = false;
  }
}

async function downloadAgentConfig(os) {
  if (configLoading[os]) return;
  configLoading[os] = true;
  try {
    const blob = await apiBlob(`api/agent-config?os=${encodeURIComponent(os)}`);
    triggerDownload(blob, `ops-agent-${os}-config.json`);
  } catch (error) {
    message.error(`下载配置失败: ${error.message}`);
  } finally {
    configLoading[os] = false;
  }
}

onMounted(loadDownloads);
</script>

<style scoped>
.download-error {
  margin-bottom: 12px;
}
.download-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
  gap: 16px;
  margin-bottom: 16px;
}
.download-card :deep(.ant-card-head-title) {
  font-size: 18px;
  font-weight: 700;
}
.download-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 12px 0 4px;
}
.config-link {
  padding-left: 0;
}
.download-steps {
  margin-bottom: 16px;
}
.download-steps ol {
  margin: 0 0 10px 20px;
  padding: 0;
}
.download-steps li {
  margin-bottom: 7px;
}
.download-steps code,
.download-list-card code,
.empty-downloads code {
  background: #0b1117;
  border: 1px solid var(--border);
  padding: 1px 5px;
  border-radius: 4px;
}
.download-file-row {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 0;
  border-bottom: 1px solid #202a35;
}
.download-file-row:last-child {
  border-bottom: 0;
}
.download-file-row a {
  color: var(--accent);
  text-decoration: none;
}
.download-file-row a:hover {
  text-decoration: underline;
}
.empty-downloads {
  padding: 6px 0;
}
</style>
