<template>
  <div class="files-panel">
    <div v-if="disks.length" class="file-disks">
      <span class="disks-label">磁盘</span>
      <button
        v-for="disk in disks"
        :key="disk.key"
        type="button"
        class="disk-chip"
        :class="{ warn: disk.percent >= 90 }"
        :title="disk.title"
        @click="openDisk(disk.path)"
      >
        <span class="disk-name">{{ disk.label }}</span>
        <span class="disk-meta">{{ disk.percent }}%{{ disk.freeText }}</span>
      </button>
    </div>

    <div class="file-controls">
      <a-input
        v-model:value="path"
        placeholder="客户端路径，如 C:\ 或 /var/log"
        @press-enter="listFiles"
        @keydown="onPathKeydown"
      />
      <a-input v-model:value="pattern" class="pattern-input" placeholder="*.log（可选）" @press-enter="listFiles" />
      <a-button type="primary" :loading="loading" @click="listFiles">列出</a-button>
      <a-button :disabled="!parentPath" @click="navigateUp">↑ 上一级</a-button>
    </div>

    <div class="file-layout">
      <div class="file-list-wrap">
        <div class="file-list-toolbar">
          <input ref="fileInput" type="file" multiple hidden @change="onFileInputChange" />
          <a-button type="primary" :loading="uploading" @click="fileInput?.click()">📤 上传文件</a-button>
          <a-button :disabled="!canActOnSelected" @click="downloadFile(selectedFile)">⬇ 下载</a-button>
          <a-button danger :disabled="!canActOnSelected" @click="deleteSelected">🗑 删除</a-button>
          <span class="file-status" :class="statusKind">{{ statusText }}</span>
        </div>

        <div v-show="uploadProgress.visible" class="upload-progress">
          <div class="upload-progress-bar" :style="{ width: `${uploadProgress.percent}%` }" />
          <span class="upload-progress-text">{{ uploadProgress.text }}</span>
        </div>

        <div class="file-list">
          <div v-if="parentPath" class="file-row up-row" @click="navigateUp">
            <span>⬆️ 上一级</span>
            <span class="size">..</span>
          </div>
          <div
            v-for="entry in entries"
            :key="entry.path"
            class="file-row"
            :class="{ dir: entry.dir }"
            @click="onEntryClick(entry)"
          >
            <span class="file-name" :title="entry.path">
              {{ fileIcon(entry) }} {{ entry.name }}
            </span>
            <span class="row-actions">
              <span class="size">
                {{ entry.dir ? '' : formatBytes(entry.size) }}
                {{ formatTime(entry.modTime) }}
              </span>
              <a-button
                v-if="!entry.dir"
                type="text"
                size="small"
                :title="`下载 ${entry.name}`"
                @click.stop="downloadFile(entry.path)"
              >
                ⬇
              </a-button>
              <a-button
                type="text"
                size="small"
                danger
                :title="`删除 ${entry.name}`"
                @click.stop="deleteFile(entry.path, entry.dir)"
              >
                🗑
              </a-button>
            </span>
          </div>
          <div v-if="!entries.length && !parentPath && !loading" class="muted empty-dir">空目录</div>
        </div>

        <div
          class="file-drop"
          :class="{ dragover: dragOver }"
          @dragenter.prevent="dragOver = true"
          @dragover.prevent="dragOver = true"
          @dragleave.prevent="dragOver = false"
          @drop.prevent="onDrop"
        >
          拖拽文件到此处上传到当前目录
        </div>
      </div>

      <div class="file-preview">
        <div class="file-preview-head">
          <span class="muted file-selected" :title="selectedFile">{{ selectedFile || '未选择文件' }}</span>
          <a-button :disabled="tailDisabled" @click="onTailClick">看最后 200 行</a-button>
        </div>
        <pre v-if="preview" ref="previewRef" class="terminal-output small">{{ preview }}</pre>
        <pre v-else class="terminal-output small muted">选择左侧文件预览</pre>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue';
import { App } from 'ant-design-vue';
import { api, apiBlob, triggerDownload } from '../../api/http.js';
import { uploadFileToClient } from '../../api/transfer.js';
import {
  fileIcon,
  formatBytes,
  formatTime,
  isPreviewableFile,
  isWindows,
  joinRemote,
  parentRemotePath,
} from '../../utils/format.js';
import { confirmDialog } from '../../utils/dialog.js';

const props = defineProps({
  client: { type: Object, required: true },
});
const { modal, message } = App.useApp();

const path = ref('');
const pattern = ref('');
const entries = ref([]);
const parentPath = ref(null);
const loading = ref(false);
const selectedFile = ref('');
const tailCursor = ref(null);
const preview = ref('');
const previewRef = ref(null);
const statusText = ref('上传/下载/删除都在左侧；点击文件行可预览文本');
const statusKind = ref('');
const uploading = ref(false);
const dragOver = ref(false);
const fileInput = ref(null);
const uploadProgress = reactive({ visible: false, percent: 0, text: '' });

let hideProgressTimer = null;

const windows = computed(() => isWindows(props.client));
const canActOnSelected = computed(() => Boolean(selectedFile.value));
const tailDisabled = computed(
  () => !selectedFile.value || !isPreviewableFile(selectedFile.value),
);

const disks = computed(() => {
  const list = props.client.info?.disks || [];
  const win = windows.value;
  const result = [];
  for (const disk of list) {
    const device = String(disk.device || '').trim();
    const mount = String(disk.mountpoint || '').trim();
    const label = win ? device || mount : mount || device;
    if (!label) continue;
    const diskPath = win ? (label.endsWith('\\') ? label : `${label}\\`) : label;
    const total = Number(disk.total) || 0;
    const free = Number(disk.free) || 0;
    const percent = Math.round(
      Number(disk.percent) || (total ? ((total - free) / total) * 100 : 0),
    );
    const freeText = total ? ` · ${formatBytes(free)}` : '';
    result.push({
      key: `${device}|${mount}`,
      label,
      path: diskPath,
      percent,
      freeText,
      title: `${label} 已用 ${percent}%，剩余 ${formatBytes(free)}`,
    });
  }
  return result;
});

function setStatus(text, kind = '') {
  statusText.value = text;
  statusKind.value = kind;
}

function currentPath() {
  return path.value.trim() || (windows.value ? 'C:\\' : '/');
}

function openDisk(diskPath) {
  path.value = diskPath;
  listFiles().catch((error) => message.error(error.message));
}

function navigateUp() {
  if (!parentPath.value) return;
  path.value = parentPath.value;
  listFiles().catch((error) => message.error(error.message));
}

async function listFiles() {
  const clientId = props.client.id;
  const target = currentPath();
  path.value = target;
  loading.value = true;
  try {
    const data = await api(
      `/api/clients/${encodeURIComponent(clientId)}/files?path=${encodeURIComponent(target)}&pattern=${encodeURIComponent(pattern.value.trim())}`,
    );
    if (props.client.id !== clientId) return;
    entries.value = data.entries || [];
    parentPath.value = parentRemotePath(target, windows.value);
  } catch (error) {
    setStatus(`列出目录失败: ${error.message}`, 'error');
    message.error(`列出目录失败: ${error.message}`);
  } finally {
    loading.value = false;
  }
}

async function onEntryClick(entry) {
  if (entry.dir) {
    path.value = entry.path;
    await listFiles();
    return;
  }
  await selectFile(entry.path);
}

async function selectFile(filePath) {
  selectedFile.value = filePath;
  tailCursor.value = null;
  preview.value = '';
  const previewable = isPreviewableFile(filePath);
  if (!previewable) {
    preview.value =
      '该文件是压缩包、二进制或媒体文件，不支持文本预览。\n请点击左侧「⬇ 下载」或文件行的 ⬇ 下载到本地。\n';
    setStatus(`压缩/二进制文件：${filePath}，请下载查看`, '');
    return;
  }
  try {
    await tailFile();
    setStatus(`已选择 ${filePath}`, 'ok');
  } catch (error) {
    preview.value = `读取失败: ${error.message}`;
  }
}

async function tailFile() {
  if (!props.client || !selectedFile.value) return;
  const data = await api(
    `/api/clients/${encodeURIComponent(props.client.id)}/files/tail?path=${encodeURIComponent(selectedFile.value)}&lines=300&cursor=${encodeURIComponent(tailCursor.value || '')}`,
  );
  tailCursor.value = data.cursor || null;
  const lines = data.lines || [];
  preview.value += lines.map((line) => line.text ?? line).join('\n') + (lines.length ? '\n' : '');
  if (data.rotated) preview.value += '\n[日志已轮转，cursor 已重置]\n';
  nextTick(() => {
    if (previewRef.value) previewRef.value.scrollTop = previewRef.value.scrollHeight;
  });
}

function onTailClick() {
  tailFile().catch((error) => message.error(error.message));
}

async function downloadFile(filePath) {
  if (!props.client || !filePath) return;
  setStatus(`下载中: ${filePath}`, '');
  try {
    const blob = await apiBlob(
      `api/clients/${encodeURIComponent(props.client.id)}/files/download?path=${encodeURIComponent(filePath)}`,
    );
    const name = String(filePath).split(/[\\/]/).pop() || 'download';
    triggerDownload(blob, name);
    setStatus(`已下载 ${filePath} (${formatBytes(blob.size)})`, 'ok');
  } catch (error) {
    setStatus(`下载失败: ${error.message}`, 'error');
    message.error(`下载失败: ${error.message}`);
  }
}

function clearSelectionIfDeleted(deletedPath, wasDir) {
  const selected = selectedFile.value;
  if (
    selected &&
    (selected === deletedPath ||
      (wasDir &&
        (selected.startsWith(`${deletedPath}/`) || selected.startsWith(`${deletedPath}\\`))))
  ) {
    selectedFile.value = '';
    tailCursor.value = null;
    preview.value = '';
  }
}

async function deleteFile(filePath, isDir) {
  if (!props.client || !filePath) return;
  const ok = await confirmDialog(modal, {
    title: isDir ? '删除目录' : '删除文件',
    message: `${isDir ? '目录（含目录下全部内容）' : '文件'}：\n${filePath}\n\n此操作不可恢复。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  setStatus(`删除中: ${filePath}`, '');
  try {
    await api(
      `/api/clients/${encodeURIComponent(props.client.id)}/files?path=${encodeURIComponent(filePath)}&recursive=${isDir ? '1' : '0'}`,
      { method: 'DELETE' },
    );
    setStatus(`已删除 ${filePath}`, 'ok');
    clearSelectionIfDeleted(filePath, isDir);
    await listFiles();
  } catch (error) {
    setStatus(`删除失败: ${error.message}`, 'error');
    message.error(`删除失败: ${error.message}`);
  }
}

function deleteSelected() {
  if (selectedFile.value) deleteFile(selectedFile.value, false);
}

function setUploadProgress(percent, text) {
  uploadProgress.visible = true;
  uploadProgress.percent = Math.max(0, Math.min(100, percent));
  uploadProgress.text = text;
}

function hideUploadProgress(delay = 0) {
  clearTimeout(hideProgressTimer);
  hideProgressTimer = setTimeout(() => {
    uploadProgress.visible = false;
    uploadProgress.percent = 0;
    uploadProgress.text = '';
  }, delay);
}

async function handleUploadFiles(fileList) {
  const files = Array.from(fileList || []).filter(Boolean);
  if (!files.length) return;
  const dir = currentPath();
  const previewText =
    files.length === 1
      ? joinRemote(dir, files[0].name, windows.value)
      : `${dir}（${files.length} 个文件）`;
  const ok = await confirmDialog(modal, {
    title: '上传文件',
    message: `上传到：\n${previewText}`,
    confirmText: '上传',
  });
  if (!ok) return;

  setStatus(`准备上传 ${files.length} 个文件...`, '');
  uploading.value = true;
  let index = 0;
  try {
    for (const file of files) {
      index += 1;
      setUploadProgress(0, `上传 ${index}/${files.length}: ${file.name} 0%`);
      await uploadFileToClient(
        props.client.id,
        file,
        joinRemote(dir, file.name, windows.value),
        (percent) => {
          setUploadProgress(percent, `上传 ${index}/${files.length}: ${file.name} ${percent}%`);
        },
      );
    }
    setStatus(`上传完成: ${files.length} 个文件`, 'ok');
    setUploadProgress(100, '上传完成');
    hideUploadProgress(1200);
    await listFiles();
  } catch (error) {
    setStatus(`上传失败: ${error.message}`, 'error');
    hideUploadProgress(2000);
    message.error(`上传失败: ${error.message}`);
  } finally {
    uploading.value = false;
  }
}

function onFileInputChange(event) {
  handleUploadFiles(event.target.files);
  event.target.value = '';
}

function onDrop(event) {
  dragOver.value = false;
  handleUploadFiles(event.dataTransfer?.files);
}

function onPathKeydown(event) {
  if (event.altKey && event.key === 'ArrowUp') {
    event.preventDefault();
    navigateUp();
  }
}

watch(
  () => props.client.id,
  () => {
    path.value = windows.value ? 'C:\\' : '/';
    pattern.value = '';
    entries.value = [];
    parentPath.value = null;
    selectedFile.value = '';
    tailCursor.value = null;
    preview.value = '';
    setStatus('上传/下载/删除都在左侧；点击文件行可预览文本');
    listFiles().catch(() => {});
  },
);

onMounted(() => {
  path.value = windows.value ? 'C:\\' : '/';
  listFiles().catch(() => {});
});
</script>

<style scoped>
.files-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.file-disks {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.disks-label {
  color: var(--muted);
  font-size: 12px;
  margin-right: 2px;
}
.disk-chip {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  padding: 7px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--panel-2);
  color: var(--text);
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}
.disk-chip:hover {
  border-color: var(--accent);
}
.disk-chip.warn {
  border-color: #6d3030;
}
.disk-chip.warn .disk-name,
.disk-chip.warn .disk-meta {
  color: #ffb3a0;
}
.disk-name {
  font-weight: 600;
}
.disk-meta {
  color: var(--muted);
  font-size: 11px;
}
.file-controls {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.file-controls .ant-input {
  flex: 1;
  min-width: 180px;
}
.pattern-input {
  width: 150px;
  flex: 0 0 150px !important;
}
.file-layout {
  display: grid;
  grid-template-columns: minmax(280px, 1fr) minmax(320px, 1.4fr);
  gap: 14px;
}
.file-list-wrap {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.file-list-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.file-status {
  color: var(--muted);
  font-size: 12px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-status.ok {
  color: var(--green);
}
.file-status.error {
  color: var(--red);
}
.upload-progress {
  position: relative;
  height: 24px;
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow: hidden;
  background: var(--panel-2);
  display: flex;
  align-items: center;
}
.upload-progress-bar {
  position: absolute;
  inset: 0 auto 0 0;
  background: rgba(63, 182, 255, 0.35);
  transition: width 0.15s ease;
}
.upload-progress-text {
  position: relative;
  padding: 0 8px;
  font-size: 12px;
}
.file-list {
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: auto;
  max-height: 52vh;
  background: var(--panel);
}
.file-row {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-bottom: 1px solid #202a35;
  cursor: pointer;
  font-size: 13px;
}
.file-row:hover {
  background: var(--panel-2);
}
.file-row.dir {
  color: var(--accent);
}
.file-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.row-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.row-actions .size {
  color: var(--muted);
  font-size: 12px;
  white-space: nowrap;
}
.file-drop {
  border: 1px dashed var(--border);
  border-radius: 8px;
  padding: 10px;
  text-align: center;
  color: var(--muted);
  font-size: 12px;
}
.file-drop.dragover {
  border-color: var(--accent);
  color: var(--accent);
  background: rgba(63, 182, 255, 0.08);
}
.empty-dir {
  padding: 12px;
}
.file-preview {
  min-width: 0;
}
.file-preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
}
.file-selected {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-preview .terminal-output {
  min-height: 240px;
  max-height: 52vh;
}
@media (max-width: 1100px) {
  .file-layout {
    grid-template-columns: 1fr;
  }
}
</style>
