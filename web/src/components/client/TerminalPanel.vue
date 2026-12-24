<template>
  <div class="terminal-panel">
    <div class="terminal-toolbar">
      <div class="terminal-toolbar-left">
        <a-select v-model:value="shell" size="small" style="width: 108px" title="Shell">
          <a-select-option value="">默认</a-select-option>
          <a-select-option value="auto">自动</a-select-option>
          <a-select-option value="cmd">cmd</a-select-option>
          <a-select-option value="powershell">powershell</a-select-option>
          <a-select-option value="pwsh">pwsh</a-select-option>
          <a-select-option value="bash">bash</a-select-option>
          <a-select-option value="sh">sh</a-select-option>
          <a-select-option value="zsh">zsh</a-select-option>
        </a-select>
        <a-input
          v-model:value="cwd"
          size="small"
          class="cwd-input"
          placeholder="当前目录（cd 可切换）"
        />
        <a-checkbox v-model:checked="approveDangerous">允许高危</a-checkbox>
        <a-checkbox v-model:checked="detached" title="主进程退出后立即结束任务，不等待后台子进程">后台/脱离</a-checkbox>
        <a-checkbox v-model:checked="sessionMode" title="复用同一个 shell 进程，保留 cd / 环境变量 / 变量">会话复用</a-checkbox>
      </div>
      <div class="terminal-toolbar-right">
        <span class="terminal-status" :class="statusKind">{{ statusText }}</span>
        <a-button size="small" @click="clearTerminal">清屏</a-button>
        <a-button size="small" danger :disabled="!busy" @click="cancelCurrentJob">终止</a-button>
      </div>
    </div>

    <div class="terminal-shell" @click="onShellClick">
      <pre ref="outputRef" class="terminal-output">{{ output }}</pre>
      <div class="terminal-prompt-row">
        <span class="terminal-prompt">{{ promptText }}</span>
        <input
          ref="inputRef"
          v-model="commandInput"
          class="terminal-input"
          placeholder="输入命令，回车执行；↑↓ 历史；Ctrl+L 清屏；Ctrl+C 终止"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          @keydown="onInputKeydown"
        />
        <button type="button" class="terminal-run" title="执行（Enter）" @click="runCommand">↵</button>
      </div>
      <div class="terminal-job-info">{{ jobInfo }}</div>
    </div>
    <div class="terminal-hint muted">
      Enter 执行 · cd &lt;路径&gt; 切换目录 · ↑/↓ 命令历史 · Ctrl+L 清屏 · Ctrl+C 终止当前任务
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { api, apiUrl } from '../../api/http.js';
import { auth } from '../../stores/auth.js';
import { isWindows } from '../../utils/format.js';

const props = defineProps({
  client: { type: Object, required: true },
});
const emit = defineEmits(['job-finished']);

const shell = ref('');
const cwd = ref('');
const approveDangerous = ref(false);
const detached = ref(false);
const sessionMode = ref(false);
let sessionId = '';
let streamSource = null;
const output = ref('');
const statusText = ref('就绪');
const statusKind = ref('');
const commandInput = ref('');
const jobInfo = ref('');
const busy = ref(false);
const currentJob = ref(null);
const outputRef = ref(null);
const inputRef = ref(null);

let jobOffset = 0;
let pollTimer = null;
let history = [];
let historyIndex = -1;
let historyDraft = '';

const windows = computed(() => isWindows(props.client));

const promptText = computed(() => {
  const client = props.client;
  const name = client.displayName || client.name || client.hostname || client.id;
  const cwdText = cwd.value.trim() || (windows.value ? 'C:\\' : '~');
  if (windows.value) {
    return shell.value === 'powershell' ? `PS ${cwdText}>` : `${cwdText}>`;
  }
  return `${name}:${cwdText}$`;
});

function appendTerminal(text) {
  if (!text) return;
  output.value += text;
  nextTick(() => {
    if (outputRef.value) outputRef.value.scrollTop = outputRef.value.scrollHeight;
  });
}

function setStatus(text, kind = '') {
  statusText.value = text;
  statusKind.value = kind;
}

function focusInput() {
  nextTick(() => inputRef.value?.focus?.());
}

function historyKey() {
  return `ops-hub-history:${props.client.id}`;
}

function loadCommandHistory() {
  try {
    const raw = localStorage.getItem(historyKey());
    history = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(history)) history = [];
  } catch {
    history = [];
  }
  historyIndex = -1;
  historyDraft = '';
}

function saveCommandHistory() {
  try {
    localStorage.setItem(historyKey(), JSON.stringify(history.slice(-200)));
  } catch {
    // ignore quota errors
  }
}

function clearTerminal() {
  output.value = '';
  if (!busy.value) {
    jobInfo.value = '';
    setStatus('就绪');
  }
  focusInput();
}

function navigateHistory(direction) {
  if (!history.length) return;
  if (historyIndex === -1 && direction < 0) {
    historyDraft = commandInput.value;
  }
  if (direction < 0) {
    historyIndex = Math.min(historyIndex + 1, history.length - 1);
  } else {
    historyIndex = Math.max(historyIndex - 1, -1);
  }
  if (historyIndex === -1) {
    commandInput.value = historyDraft;
  } else {
    commandInput.value = history[history.length - 1 - historyIndex] || '';
  }
  nextTick(() => {
    const el = inputRef.value;
    const length = commandInput.value.length;
    if (el?.setSelectionRange) el.setSelectionRange(length, length);
  });
}

function rememberCommand(command) {
  historyIndex = -1;
  historyDraft = '';
  if (history[history.length - 1] !== command) {
    history.push(command);
    saveCommandHistory();
  }
}

async function cancelCurrentJob() {
  if (!currentJob.value) return;
  try {
    await api(`/api/jobs/${encodeURIComponent(currentJob.value.id)}/cancel`, { method: 'POST' });
    appendTerminal('\n^C\n');
    setStatus('cancelled', 'error');
    jobInfo.value = `job=${currentJob.value.id} status=cancelled`;
  } catch (error) {
    appendTerminal(`\nERROR: ${error.message}\n`);
  }
}

function isCdCommand(command) {
  return /^(cd|chdir)(\s|$)/i.test(command);
}

function currentCwd() {
  return cwd.value.trim();
}

async function waitJobOutput(jobId, timeoutMs = 20000) {
  let offset = 0;
  let text = '';
  const started = Date.now();
  for (;;) {
    const data = await api(
      `/api/jobs/${encodeURIComponent(jobId)}/output?offset=${offset}&maxBytes=65536`,
    );
    text += data.text || '';
    offset = data.nextOffset;
    if (['exited', 'failed', 'cancelled', 'interrupted', 'lost'].includes(data.job.status)) {
      return { job: data.job, text };
    }
    if (Date.now() - started > timeoutMs) {
      return { job: data.job, text };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function ensureSessionId() {
  if (!sessionMode.value) return '';
  if (sessionId) return sessionId;
  const data = await api(`/api/clients/${encodeURIComponent(props.client.id)}/shell-session`, {
    method: 'POST',
    body: { action: 'open', shell: shell.value || '', cwd: cwd.value.trim() || undefined },
  });
  sessionId = data.sessionId || '';
  return sessionId;
}

async function closeShellSession() {
  const id = sessionId;
  sessionId = '';
  if (!id) return;
  try {
    await api(`/api/clients/${encodeURIComponent(props.client.id)}/shell-session`, {
      method: 'POST',
      body: { action: 'close', sessionId: id },
    });
  } catch {
    // 客户端离线/旧版本时忽略
  }
}

function stopStream() {
  if (streamSource) {
    streamSource.close();
    streamSource = null;
  }
}

function extractPathFromOutput(text) {
  const lines = String(text || '')
    .split('\n')
    .map((line) =>
      line
        .replace(/^\[(stdout|stderr)\]\s?/, '')
        .trim(),
    )
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!/^(\/|[A-Za-z]:[\\/])/.test(line)) continue;
    if (line === '/' || /^[A-Za-z]:\\?$/.test(line)) return line;
    return line.replace(/[\\/]+$/, '');
  }
  return '';
}

function cleanJobText(text) {
  return String(text || '')
    .split('\n')
    .map((line) => line.replace(/^\[(stdout|stderr)\]\s?/, ''))
    .join('\n')
    .trim();
}

async function changeDirectory(command) {
  const clientId = props.client.id;
  const raw = command.replace(/^(cd|chdir)\b/i, '').trim();
  const target = raw || '~';
  const prompt = promptText.value;
  appendTerminal(`\n${prompt} ${command}\n`);
  commandInput.value = '';
  rememberCommand(command);

  busy.value = true;
  setStatus('cd', 'running');

  let probe;
  if (windows.value) {
    if (shell.value === 'powershell') {
      const value = target === '~' ? '$HOME' : target.replace(/"/g, '`"');
      probe = `Set-Location -LiteralPath "${value}"; (Get-Location).Path`;
    } else {
      const value = target === '~' ? '%USERPROFILE%' : target.replace(/"/g, '""');
      probe = `cd /d "${value}" && cd`;
    }
  } else {
    const value = target === '~' ? '$HOME' : `'${target.replace(/'/g, "'\\''")}'`;
    probe = `cd -- ${value} && pwd`;
  }

  try {
    let activeSessionId = '';
    try {
      activeSessionId = await ensureSessionId();
    } catch {
      activeSessionId = '';
    }
    const data = await api(`/api/clients/${encodeURIComponent(clientId)}/exec`, {
      method: 'POST',
      body: {
        command: probe,
        shell: shell.value || undefined,
        cwd: currentCwd() || undefined,
        sessionId: activeSessionId || undefined,
      },
    });
    const result = await waitJobOutput(data.job.id);
    const path = extractPathFromOutput(result.text);
    if (result.job.status === 'exited' && path) {
      cwd.value = path;
      setStatus('done', 'done');
      jobInfo.value = `cwd=${path}`;
    } else {
      appendTerminal(`${cleanJobText(result.text) || 'cd: 切换目录失败'}\n`);
      setStatus('error', 'error');
      jobInfo.value = `cwd=${currentCwd() || '~'}（未改变）`;
    }
  } catch (error) {
    appendTerminal(`cd: ${error.message}\n`);
    setStatus('error', 'error');
  } finally {
    busy.value = false;
    focusInput();
  }
}

function finishJobView(jobId, status, exitCode, signal, error) {
  currentJob.value = { ...(currentJob.value || {}), id: jobId, status, exitCode, signal, error };
  busy.value = false;
  const ok = status === 'exited';
  setStatus(status === 'exited' ? 'done' : status, ok ? 'done' : 'error');
  jobInfo.value = `job=${jobId} status=${status} exit=${exitCode ?? '-'}${signal ? ` signal=${signal}` : ''}${error ? ` error=${error}` : ''}`;
  emit('job-finished');
  focusInput();
}

function streamJob(jobId, startOffset = 0) {
  stopStream();
  clearTimeout(pollTimer);
  pollTimer = null;
  jobOffset = startOffset;
  const tokenQuery = auth.token ? `&token=${encodeURIComponent(auth.token)}` : '';
  const source = new EventSource(
    apiUrl(`api/jobs/${encodeURIComponent(jobId)}/stream?offset=${startOffset}${tokenQuery}`),
  );
  streamSource = source;
  let gotTerminal = false;
  source.addEventListener('output', (event) => {
    try {
      const data = JSON.parse(event.data);
      if (data.text) appendTerminal(data.text);
      if (typeof data.nextOffset === 'number') {
        jobOffset = data.nextOffset;
      }
      if (currentJob.value) {
        jobInfo.value = `job=${jobId} status=${currentJob.value.status} exit=${currentJob.value.exitCode ?? '-'} bytes=${data.size ?? '-'}`;
      }
    } catch {
      // ignore malformed event
    }
  });
  source.addEventListener('status', (event) => {
    gotTerminal = true;
    stopStream();
    let data = {};
    try {
      data = JSON.parse(event.data);
    } catch {
      // ignore
    }
    finishJobView(jobId, data.status, data.exitCode, data.signal, data.error);
  });
  source.addEventListener('error', () => {
    if (gotTerminal) return;
    stopStream();
    if (busy.value && currentJob.value) pollJob(jobId, jobOffset);
  });
}

async function pollJob(jobId = currentJob.value?.id, startOffset = jobOffset) {
  if (!jobId) return;
  stopStream();
  clearTimeout(pollTimer);
  try {
    const data = await api(
      `/api/jobs/${encodeURIComponent(jobId)}/output?offset=${startOffset}&maxBytes=65536`,
    );
    if (data.text) appendTerminal(data.text);
    jobOffset = data.nextOffset;
    currentJob.value = data.job;
    jobInfo.value = `job=${jobId} status=${data.job.status} exit=${data.job.exitCode ?? '-'} bytes=${data.size}${data.job.signal ? ` signal=${data.job.signal}` : ''}`;
    if (['exited', 'failed', 'cancelled', 'interrupted', 'lost'].includes(data.job.status)) {
      finishJobView(jobId, data.job.status, data.job.exitCode, data.job.signal, data.job.error);
      return;
    }
    setStatus('running', 'running');
    pollTimer = setTimeout(() => pollJob(jobId, jobOffset), 400);
  } catch (error) {
    jobInfo.value = `poll error: ${error.message}`;
    pollTimer = setTimeout(() => pollJob(jobId, jobOffset), 2000);
  }
}

async function runCommand() {
  const command = commandInput.value.trim();
  if (!command) return;

  if (command === 'clear' || command === 'cls') {
    clearTerminal();
    commandInput.value = '';
    return;
  }
  if (command === 'help') {
    appendTerminal(
      '\n可用快捷操作：\n' +
        '  clear / cls   清屏\n' +
        '  cd <路径>     切换当前目录（后续命令沿用）\n' +
        '  help          显示帮助\n' +
        '  ↑ / ↓         翻阅命令历史\n' +
        '  Ctrl+L        清屏\n' +
        '  Ctrl+C        终止当前任务\n',
    );
    commandInput.value = '';
    return;
  }
  if (busy.value) {
    appendTerminal('\n[busy] 当前任务还没结束，Ctrl+C 可终止，或等它完成。\n');
    return;
  }

  if (isCdCommand(command)) {
    commandInput.value = '';
    await changeDirectory(command);
    return;
  }

  const prompt = promptText.value;
  appendTerminal(`\n${prompt} ${command}\n`);
  commandInput.value = '';
  rememberCommand(command);

  jobOffset = 0;
  busy.value = true;
  setStatus('running', 'running');
  jobInfo.value = 'starting...';

  try {
    let activeSessionId = '';
    try {
      activeSessionId = await ensureSessionId();
    } catch (error) {
      appendTerminal(`\n[会话创建失败，改用单次执行] ${error.message}\n`);
      sessionId = '';
      activeSessionId = '';
    }
    const data = await api(`/api/clients/${encodeURIComponent(props.client.id)}/exec`, {
      method: 'POST',
      body: {
        command,
        shell: shell.value || undefined,
        cwd: cwd.value.trim() || undefined,
        approveDangerous: approveDangerous.value,
        detached: activeSessionId ? false : detached.value,
        sessionId: activeSessionId || undefined,
      },
    });
    currentJob.value = data.job;
    streamJob(data.job.id, 0);
  } catch (error) {
    appendTerminal(`ERROR: ${error.message}\n`);
    if (!commandInput.value) commandInput.value = command;
    busy.value = false;
    setStatus('error', 'error');
    jobInfo.value = '';
    focusInput();
  }
}

function onInputKeydown(event) {
  const input = event.currentTarget;
  if (event.key === 'Enter') {
    event.preventDefault();
    runCommand();
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    navigateHistory(-1);
    return;
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    navigateHistory(1);
    return;
  }
  if (event.ctrlKey && event.key.toLowerCase() === 'l') {
    event.preventDefault();
    clearTerminal();
    return;
  }
  if (event.ctrlKey && event.key.toLowerCase() === 'c') {
    if (input.selectionStart !== input.selectionEnd) return;
    if (currentJob.value && busy.value) {
      event.preventDefault();
      cancelCurrentJob();
    }
  }
}

function onShellClick(event) {
  const tag = (event.target?.tagName || '').toLowerCase();
  if (['button', 'input', 'textarea', 'select'].includes(tag)) return;
  if (event.target?.closest?.('.ant-select, .terminal-run')) return;
  focusInput();
}

watch(
  () => props.client.id,
  () => {
    stopStream();
    closeShellSession();
    clearTimeout(pollTimer);
    pollTimer = null;
    currentJob.value = null;
    jobOffset = 0;
    busy.value = false;
    output.value = '';
    jobInfo.value = '';
    cwd.value = '';
    commandInput.value = '';
    setStatus('就绪');
    loadCommandHistory();
    setTimeout(focusInput, 50);
  },
  { immediate: true },
);

watch(sessionMode, (enabled) => {
  if (!enabled) closeShellSession();
});

watch(shell, () => {
  // shell 类型变化后旧会话继续沿用旧 shell 会让人困惑，直接关掉下次重建。
  closeShellSession();
});

onMounted(() => {
  setTimeout(focusInput, 50);
});

onBeforeUnmount(() => {
  stopStream();
  closeShellSession();
  clearTimeout(pollTimer);
  pollTimer = null;
});
</script>

<style scoped>
.terminal-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.terminal-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.terminal-toolbar-left,
.terminal-toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.terminal-toolbar-right {
  margin-left: auto;
}
.cwd-input {
  width: 240px;
}
.terminal-status {
  font-family: 'JetBrains Mono', Consolas, 'Courier New', monospace;
  font-size: 12px;
  color: var(--muted);
  min-width: 70px;
  text-align: right;
}
.terminal-status.running {
  color: var(--yellow);
}
.terminal-status.error {
  color: var(--red);
}
.terminal-status.done {
  color: var(--green);
}
.terminal-shell {
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #090d12;
  padding: 10px 12px 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.terminal-shell .terminal-output {
  border: 0;
  padding: 0;
  min-height: 300px;
  max-height: 55vh;
  background: transparent;
}
.terminal-prompt-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: 'JetBrains Mono', Consolas, 'Courier New', monospace;
}
.terminal-prompt {
  color: var(--green);
  font-size: 13px;
  white-space: nowrap;
  max-width: 42%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.terminal-input {
  flex: 1;
  min-width: 0;
  background: transparent;
  border: none;
  outline: none;
  color: var(--text);
  font: 13px/1.4 'JetBrains Mono', Consolas, 'Courier New', monospace;
  padding: 4px 0;
}
.terminal-run {
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--panel-2);
  color: var(--text);
  padding: 4px 10px;
  cursor: pointer;
}
.terminal-run:hover {
  border-color: var(--accent);
}
.terminal-job-info {
  min-height: 16px;
  font-family: 'JetBrains Mono', Consolas, 'Courier New', monospace;
  font-size: 11px;
  color: var(--muted);
}
.terminal-hint {
  font-size: 12px;
}
</style>
