(() => {
  const state = {
    token: localStorage.getItem('ops-hub-token') || '',
    clients: [],
    latestVersion: '',
    socks5: null,
    socks5User: '',
    tunnelMode: 'forward',
    selected: null,
    // 每次切换客户端 +1，异步响应回来时对不上就丢弃，避免快速点击时旧请求覆盖新选择
    selectSeq: 0,
    view: 'clients',
    currentJob: null,
    jobOffset: 0,
    jobPollTimer: null,
    cmdHistory: [],
    historyIndex: -1,
    historyDraft: '',
    terminalBusy: false,
    settings: null,
    limitDefaults: null,
    filePath: '',
    selectedFile: null,
    tailCursor: null,
    collapsedGroups: new Set(),
    // 测延时结果缓存：clientId -> { ms, error, at }
    // 表格每 5 秒会自动重绘，结果必须留在 state 里才不会一闪就没
    latency: new Map(),
    latencyTesting: new Set(),
  };

  const $ = (id) => document.getElementById(id);
  const login = $('login');
  const app = $('app');
  const clientList = $('client-list');
  const terminalOutput = $('terminal-output');
  const fileList = $('file-list');
  const fileOutput = $('file-output');
  const jobsBody = $('jobs-body');

  function escapeHtml(value) {
    return String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;');
  }
  function shorten(value, max = 40) {
    const text = String(value || '');
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  }

  function shortOs(value) {
    let text = String(value || '').replace(/^(windows|linux)\s+/i, '');
    if (/windows/i.test(text)) text = text.replace(/\s+\d+(\.\d+)+.*$/, '');
    return shorten(text.trim(), 34);
  }


  function showLogin(message = '') {
    login.classList.remove('hidden');
    app.classList.add('hidden');
    $('login-error').textContent = message;
    $('login-token').focus();
  }

  function showApp() {
    login.classList.add('hidden');
    app.classList.remove('hidden');
  }

  let dialogResolver = null;

  function openDialog({
    title,
    message = '',
    input = null,
    confirmText = '确定',
    danger = false,
    icon = '✎',
  }) {
    return new Promise((resolve) => {
      dialogResolver = resolve;
      $('dialog-title').textContent = title;
      $('dialog-message').textContent = message;
      $('dialog-message').classList.toggle('hidden', !message);
      $('dialog-icon').textContent = icon;
      const inputEl = $('dialog-input');
      const hasInput = input !== null;
      inputEl.classList.toggle('hidden', !hasInput);
      inputEl.value = hasInput ? String(input) : '';
      $('dialog-error').textContent = '';
      const confirm = $('dialog-confirm');
      confirm.textContent = confirmText;
      confirm.className = `dialog-btn ${danger ? 'danger' : 'primary'}`;
      $('dialog-backdrop').classList.remove('hidden');
      setTimeout(() => {
        if (hasInput) {
          inputEl.focus();
          inputEl.select();
        } else {
          confirm.focus();
        }
      }, 30);
    });
  }

  function closeDialog(value) {
    $('dialog-backdrop').classList.add('hidden');
    const resolve = dialogResolver;
    dialogResolver = null;
    if (resolve) resolve(value);
  }

  function submitDialog() {
    const inputEl = $('dialog-input');
    if (!inputEl.classList.contains('hidden')) {
      const value = inputEl.value.trim();
      if (!value) {
        $('dialog-error').textContent = '不能为空';
        inputEl.focus();
        return;
      }
      closeDialog(value);
      return;
    }
    closeDialog(true);
  }

  $('dialog-cancel').addEventListener('click', () => closeDialog(null));
  $('dialog-confirm').addEventListener('click', submitDialog);
  $('dialog-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submitDialog();
    }
  });
  $('dialog-backdrop').addEventListener('click', (event) => {
    if (event.target === $('dialog-backdrop')) closeDialog(null);
  });
  // 全局快捷键：/ 聚焦搜索，Esc 清空搜索
  document.addEventListener('keydown', (event) => {
    const tag = (event.target.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
    if (event.key === '/' && !typing && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      $('client-search').focus();
      $('client-search').select();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if ($('dialog-backdrop').classList.contains('hidden')) return;
    event.preventDefault();
    closeDialog(null);
  });

  async function upgradeClient() {
    if (!state.selected) return;
    try {
      const versions = await api('/api/agent-versions');
      const latest = versions.version || '';
      const current = state.selected.version || '';
      if (!latest || latest === current) {
        alert(`已经是最新版本 ${latest || current}`);
        return;
      }
      const ok = await openDialog({
        title: '升级客户端',
        message: `客户端：${state.selected.displayName || state.selected.hostname || state.selected.id}\n当前版本：${current || '未知'}\n最新版本：${latest}\n\n升级会下载新版本并自动重启服务，客户端会短暂离线。`,
        confirmText: '升级',
        icon: '⬆',
      });
      if (!ok) return;
      const result = await api(`/api/clients/${encodeURIComponent(state.selected.id)}/upgrade`, {
        method: 'POST',
      });
      alert(`已下发升级：${result.from || '?'} → ${result.to}\n约 10-30 秒后客户端会自动上线。`);
      setTimeout(() => loadClients().catch(() => {}), 5000);
      setTimeout(() => loadClients().catch(() => {}), 15000);
      setTimeout(() => {
        if (state.selected?.id === result.clientId) refreshClientInfo().catch(() => {});
      }, 15000);
    } catch (error) {
      alert(`升级失败: ${error.message}`);
    }
  }

  function setActiveNav(view) {
    for (const tab of document.querySelectorAll('.nav-tab')) {
      tab.classList.toggle('active', tab.dataset.view === view);
    }
  }

  // 统一视图切换：任何时刻只允许一个主视图可见。
  // 新增视图只需往 VIEWS 里加 id，不要在任何地方手工 add('hidden')——
  // 手工隐藏漏一个就会出现两个视图叠在一起（proxy-view、settings-view 都这么踩过）。
  function switchView(target) {
    const VIEWS = ['empty', 'client-view', 'downloads-view', 'revoked-view', 'proxy-view', 'settings-view'];
    for (const id of VIEWS) {
      const el = $(id);
      if (!el) continue;
      if (id === target) el.classList.remove('hidden');
      else el.classList.add('hidden');
    }
    // 兜底：DOM 里可能还有没登记到 VIEWS 的旧视图残留，一并隐藏
    for (const el of document.querySelectorAll('.main > [id$="-view"], .main > #empty')) {
      if (!VIEWS.includes(el.id)) el.classList.add('hidden');
    }
  }

  function hideAllViews() {
    switchView(null);
  }

  function showDownloads() {
    state.view = 'downloads';
    setActiveNav('downloads');
    switchView('downloads-view');
    loadDownloads().catch((error) => {
      $('download-list').textContent = `加载失败: ${error.message}`;
    });
  }

  function showClientOrEmpty() {
    state.view = state.selected ? 'client' : 'clients';
    setActiveNav('clients');
    switchView(state.selected ? 'client-view' : 'empty');
  }

  async function loadRevoked() {
    const data = await api('/api/revoked');
    const list = data.revoked || [];
    const body = $('revoked-body');
    if (!list.length) {
      body.innerHTML = '<tr><td colspan="3" class="muted">没有封禁的客户端</td></tr>';
      return;
    }
    body.innerHTML = list
      .map(
        (item) => `
        <tr>
          <td><span class="info-net-ip">${escapeHtml(item.id)}</span></td>
          <td>${escapeHtml(item.revokedAt || '-')}</td>
          <td><button class="ghost" data-unrevoke="${escapeHtml(item.id)}">解除封禁</button></td>
        </tr>`,
      )
      .join('');
    for (const button of body.querySelectorAll('[data-unrevoke]')) {
      button.addEventListener('click', () => unrevokeClient(button.dataset.unrevoke));
    }
  }

  async function showRevoked() {
    state.view = 'revoked';
    setActiveNav('revoked');
    switchView('revoked-view');
    try {
      await loadRevoked();
    } catch (error) {
      $('revoked-body').innerHTML = `<tr><td colspan="3" class="error">加载失败: ${escapeHtml(error.message)}</td></tr>`;
    }
  }

  // ===== 设置页：运行时限额 =====

  const LIMIT_ORDER = ['maxConcurrentJobsPerClient', 'jobTimeoutMs', 'maxFileBytes'];

  function formatLimit(key, value, meta) {
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value);
    if (n === -1 && meta.allowUnlimited) return '不限制';
    if (meta.unit === 'bytes') {
      if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(n % 1024 ** 3 ? 1 : 0)} GB`;
      if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} MB`;
      if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
      return `${n} B`;
    }
    if (key === 'jobTimeoutMs') {
      const min = n / 60000;
      if (min >= 60) return `${(min / 60).toFixed(min % 60 ? 1 : 0)} 小时`;
      return `${min.toFixed(0)} 分钟`;
    }
    return `${n} ${meta.unit || ''}`.trim();
  }

  function renderSettings(data) {
    state.settings = data;
    const limits = data.limits || {};
    const box = $('settings-limits');
    box.innerHTML = LIMIT_ORDER.filter((key) => limits[key])
      .map((key) => {
        const meta = limits[key];
        const unlimited = Number(meta.value) === -1;
        return `
          <div class="settings-item${unlimited ? ' is-unlimited' : ''}">
            <label for="limit-${key}">
              <span class="settings-label">${escapeHtml(meta.label)}</span>
              <span class="settings-current">当前 ${escapeHtml(formatLimit(key, meta.value, meta))}</span>
            </label>
            <div class="settings-input-row">
              <input id="limit-${key}" data-limit="${key}" data-unit="${meta.unit}" type="number"
                min="${meta.min}" max="${meta.max}" step="1" value="${meta.value}" />
              ${meta.allowUnlimited
                ? `<button type="button" class="ghost settings-unlimited-btn${unlimited ? ' active' : ''}"
                     data-unlimited="${key}">不限制</button>`
                : ''}
            </div>
            <p class="settings-live muted small-text" data-live="${key}">= ${escapeHtml(formatLimit(key, meta.value, meta))}</p>
            <p class="settings-hint muted small-text">${escapeHtml(meta.hint)}</p>
          </div>`;
      })
      .join('');

    // 输入时实时显示换算值，避免只看到 86400000 这种裸数字
    for (const input of box.querySelectorAll('[data-limit]')) {
      input.addEventListener('input', () => {
        const key = input.dataset.limit;
        const meta = limits[key];
        const live = box.querySelector(`[data-live="${key}"]`);
        if (!live || !meta) return;
        const value = Number(input.value);
        const unlimited = value === -1 && meta.allowUnlimited;
        const outOfRange = !unlimited && (!Number.isFinite(value) || value < meta.min || value > meta.max);
        live.textContent = unlimited
          ? '= 不限制'
          : outOfRange
            ? `超出范围 ${meta.allowUnlimited ? '-1 或 ' : ''}${meta.min} - ${meta.max}`
            : `= ${formatLimit(key, value, meta)}`;
        live.className = `settings-live small-text ${outOfRange ? 'error' : 'muted'}`;
        // 同步按钮高亮
        const btn = box.querySelector(`[data-unlimited="${key}"]`);
        if (btn) btn.classList.toggle('active', unlimited);
      });
    }

    // 「不限制」按钮：一键 -1，再点一下恢复默认
    for (const btn of box.querySelectorAll('[data-unlimited]')) {
      btn.addEventListener('click', () => {
        const key = btn.dataset.unlimited;
        const input = box.querySelector(`[data-limit="${key}"]`);
        const meta = limits[key];
        if (!input || !meta) return;
        const nowUnlimited = Number(input.value) === -1;
        input.value = nowUnlimited ? (state.limitDefaults[key] || meta.max) : -1;
        input.dispatchEvent(new Event('input'));
      });
    }

    const active = data.activeJobs || {};
    const clientById = new Map(state.clients.map((c) => [c.id, c]));
    // -1 = 不限制，此时不显示百分比（没有分母）
    const rawLimit = Number(limits.maxConcurrentJobsPerClient?.value);
    const unlimited = !Number.isFinite(rawLimit) || rawLimit === -1;
    const limit = unlimited ? null : rawLimit;
    const rows = Object.entries(active).map(([clientId, count]) => {
      const client = clientById.get(clientId);
      const name = client ? client.name || client.hostname || clientId : clientId;
      if (unlimited) {
        return `<tr>
        <td>${escapeHtml(name)}</td>
        <td class="ok">${count} / 不限</td>
        <td><div class="bar"><span style="width:0%"></span></div></td>
      </tr>`;
      }
      const pct = Math.min(100, Math.round((count / limit) * 100));
      const cls = count >= limit ? 'error' : count / limit >= 0.75 ? 'warn' : 'ok';
      return `<tr>
        <td>${escapeHtml(name)}</td>
        <td class="${cls}">${count} / ${limit}</td>
        <td><div class="bar"><span style="width:${pct}%"></span></div></td>
      </tr>`;
    });
    $('settings-active-body').innerHTML = rows.length
      ? rows.join('')
      : '<tr><td colspan="3" class="muted">当前没有运行中的任务</td></tr>';
  }

  async function loadSettings() {
    const data = await api('/api/settings');
    // 记下服务端默认值，供「不限制」按钮切回来用
    if (!state.limitDefaults) {
      state.limitDefaults = {};
      for (const [key, meta] of Object.entries(data.limits || {})) {
        if (Number(meta.value) !== -1) state.limitDefaults[key] = meta.value;
      }
    }
    renderSettings(data);
    $('settings-msg').textContent = '';
    $('settings-msg').className = 'settings-msg';
  }

  async function saveSettings() {
    const msg = $('settings-msg');
    const payload = { limits: {} };
    for (const input of document.querySelectorAll('[data-limit]')) {
      const value = Number(input.value);
      if (!Number.isFinite(value)) {
        msg.textContent = `${input.dataset.limit} 不是有效数字`;
        msg.className = 'settings-msg error';
        return;
      }
      payload.limits[input.dataset.limit] = value;
    }
    $('settings-save-btn').disabled = true;
    try {
      const result = await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      msg.textContent = result.note || '已保存';
      msg.className = 'settings-msg ok';
      await loadSettings();
      msg.textContent = result.note || '已保存';
      msg.className = 'settings-msg ok';
    } catch (error) {
      msg.textContent = `保存失败: ${error.message}`;
      msg.className = 'settings-msg error';
    } finally {
      $('settings-save-btn').disabled = false;
    }
  }

  async function showSettings() {
    state.view = 'settings';
    setActiveNav('settings');
    switchView('settings-view');
    try {
      await loadSettings();
    } catch (error) {
      $('settings-msg').textContent = `加载失败: ${error.message}`;
      $('settings-msg').className = 'settings-msg error';
    }
  }

  // ===== 代理管理：三种模式各一张表 =====

  function buildClashYaml(client, info, mode) {
    const host = info.publicHost || info.host || '118.31.73.50';
    const port = info.port || 10010;
    const pass = info.token || '';
    const name = client.name || client.id;

    if (mode === 'central') {
      // 模式①：连公网端口
      return `  - { name: '${name}', type: socks5, server: ${host}, port: ${port}, skip-cert-verify: true, password: ${pass}, username: ${client.id} }`;
    }
    // 模式②：连本地加密端口
    return `  - { name: '${name}(加密)', type: socks5, server: 127.0.0.1, port: 1080, skip-cert-verify: true, username: ${client.id} }`;
  }

  function renderProxyRows(tbodyId, clients, info, mode) {
    const body = $(tbodyId);
    if (!body) return;
    if (!clients.length) {
      body.innerHTML = '<tr><td colspan="6" class="muted">没有在线客户端</td></tr>';
      return;
    }
    // 模式③需要显示已保存的转发规则
    const forwards = mode === 'forward' ? (state.forwards || []) : [];

    body.innerHTML = clients
      .slice()
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN'))
      .map((c) => {
        const streams = Number(c.activeStreams || 0);
        const enabled = Boolean(c.modes && c.modes[mode]);

        // 模式③：这一行显示该客户端的转发规则
        if (mode === 'forward') {
          const mine = forwards.filter((f) => f.clientId === c.id);
          const rules = mine.length
            ? mine
                .map(
                  (f) => `<span class="fwd-chip">
                    <code>${f.localPort}</code> → <code>${f.targetPort}</code>
                    <button class="fwd-remove" data-fwd-remove="${escapeHtml(f.id)}" title="删除这条规则">×</button>
                  </span>`,
                )
                .join('')
            : '<span class="muted small-text">未配置</span>';
          return `
        <tr>
          <td>
            <div class="proxy-name">${escapeHtml(c.name || c.id)}</div>
            <div class="muted small-text">${escapeHtml(c.id)}</div>
          </td>
          <td class="muted">${escapeHtml(c.remoteAddress || '-')}</td>
          <td>
            <button class="proxy-switch ${enabled ? 'on' : 'off'}"
                    data-toggle="${escapeHtml(c.id)}" data-mode="${mode}"
                    data-enabled="${enabled ? '1' : '0'}">
              <span class="knob"></span>${enabled ? '已开启' : '已关闭'}
            </button>
          </td>
          <td>${streams > 0 ? `<span class="proxy-stream-badge active">${streams}</span>` : '<span class="proxy-stream-badge">0</span>'}</td>
          <td class="lat-cell" data-lat-cell="${escapeHtml(c.id)}">${latencyCellHtml(c.id)}</td>
          <td class="fwd-cell">
            <div class="fwd-inner">
              ${rules}
              <button class="ghost" data-copy="${escapeHtml(c.id)}" data-mode="${mode}"
                      ${enabled ? '' : 'disabled title="先打开代理"'}>+ 添加</button>
              <button class="ghost" data-goto="${escapeHtml(c.id)}" title="打开该客户端管理页">管理</button>
            </div>
          </td>
        </tr>`;
        }

        return `
        <tr>
          <td>
            <div class="proxy-name">${escapeHtml(c.name || c.id)}</div>
            <div class="muted small-text">${escapeHtml(c.id)}</div>
          </td>
          <td class="muted">${escapeHtml(c.remoteAddress || '-')}</td>
          <td>
            <button class="proxy-switch ${enabled ? 'on' : 'off'}"
                    data-toggle="${escapeHtml(c.id)}" data-mode="${mode}"
                    data-enabled="${enabled ? '1' : '0'}"
                    title="${enabled ? '点击关闭' : '点击开启'}">
              <span class="knob"></span>${enabled ? '已开启' : '已关闭'}
            </button>
          </td>
          <td>${streams > 0 ? `<span class="proxy-stream-badge active">${streams}</span>` : '<span class="proxy-stream-badge">0</span>'}</td>
          <td class="lat-cell" data-lat-cell="${escapeHtml(c.id)}">${latencyCellHtml(c.id)}</td>
          <td class="fwd-cell">
            <div class="fwd-inner">
              <button class="ghost" data-copy="${escapeHtml(c.id)}" data-mode="${mode}"
                      ${enabled ? '' : 'disabled title="先打开代理"'}>复制配置</button>
              <button class="ghost" data-goto="${escapeHtml(c.id)}" title="打开该客户端管理页">管理</button>
            </div>
          </td>
        </tr>`;
      })
      .join('');

    // 测延时：单个客户端（结果 span 也可点，重复测）
    for (const cell of body.querySelectorAll('[data-lat-cell]')) {
      bindLatencyCell(cell);
    }

    // 跳转到该客户端管理页
    for (const btn of body.querySelectorAll('[data-goto]')) {
      btn.addEventListener('click', () => {
        const client = state.clients.find((item) => item.id === btn.dataset.goto);
        if (!client) {
          alert('客户端不在当前列表，请刷新后重试');
          return;
        }
        state.selected = client;
        renderClients();
        showClientOrEmpty();
      });
    }

    // 删除转发规则
    for (const btn of body.querySelectorAll('[data-fwd-remove]')) {
      btn.addEventListener('click', async (event) => {
        event.stopPropagation();
        btn.disabled = true;
        try {
          await api(`/api/forwards/${encodeURIComponent(btn.dataset.fwdRemove)}`, { method: 'DELETE' });
          await loadProxyOverview();
        } catch (error) {
          btn.disabled = false;
          alert(`删除失败: ${error.message}`);
        }
      });
    }

    for (const btn of body.querySelectorAll('[data-toggle]')) {
      btn.addEventListener('click', async () => {
        const clientId = btn.dataset.toggle;
        const m = btn.dataset.mode;
        const next = btn.dataset.enabled !== '1';
        btn.disabled = true;
        try {
          await api(`/api/socks5/modes/${m}/clients/${encodeURIComponent(clientId)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: next }),
          });
          await loadProxyOverview();
        } catch (error) {
          btn.disabled = false;
          alert(`切换失败: ${error.message}`);
        }
      });
    }

    for (const btn of body.querySelectorAll('[data-copy]')) {
      btn.addEventListener('click', async () => {
        const cid = btn.dataset.copy;
        const m = btn.dataset.mode;
        const client = clients.find((c) => c.id === cid);
        if (!client) return;

        if (m === 'forward') {
          // 模式3：填目标端口 -> 保存到配置 -> 表格显示 -> 可删除
          const answer = await openDialog({
            title: '添加端口转发',
            message: `客户端：${client.name || client.id}\n\n填写要访问的目标端口（MySQL 3306 / Web 7002 等）。\n本地会自动分配一个端口。`,
            input: '3306',
            confirmText: '添加',
            icon: '🔀',
          });
          if (!answer) return;
          const targetPort = Number(String(answer).trim());
          if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
            alert('端口无效，请输入 1-65535 的数字');
            return;
          }
          const localPort = targetPort > 10000 ? targetPort + 1 : 10000 + targetPort;
          try {
            // 保存配置，让表格能显示出来
            await api('/api/forwards', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ clientId: cid, targetPort, localPort, clientName: client.name }),
            });
            const data = await api(`/api/clients/${encodeURIComponent(cid)}/tunnel-command`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ forwards: [{ local: localPort, host: '127.0.0.1', port: targetPort }] }),
            });
            const text = [
              `# 客户端：${client.name || client.id}`,
              `# 目标端口：${targetPort}  →  本地端口：${localPort}`,
              `# 运行后在你自己电脑访问 127.0.0.1:${localPort}`,
              '',
              data.command,
            ].join('\n');
            await copyText(text);
            await loadProxyOverview();
            btn.textContent = '已复制命令行';
            setTimeout(() => { btn.textContent = '填端口生成'; }, 2500);
          } catch (error) {
            alert(`失败: ${error.message}`);
          }
          return;
        }

        if (m === 'encrypted') {
          try {
            const data = await api(`/api/clients/${encodeURIComponent(cid)}/tunnel-command`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ socks5: { port: 1080, userSelect: false } }),
            });
            const yaml = buildClashYaml(client, info, 'encrypted');
            const full = `# 1) 先在你的电脑运行这条命令：\n# ${data.command}\n#\n# 2) 然后 Clash 加这个节点：\n${yaml}`;
            await copyText(full);
            btn.textContent = '已复制(含命令)';
          } catch (error) {
            alert(`生成失败: ${error.message}`);
            return;
          }
          setTimeout(() => { btn.textContent = '复制配置'; }, 2000);
          return;
        }

        // 模式1
        await copyText(buildClashYaml(client, info, 'central'));
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = '复制配置'; }, 1500);
      });
    }
  }

  // ===== 测延时 =====
  // 按延迟分级：<80ms 绿、<200ms 黄、<500ms 橙、其余红。
  function latencyClass(ms) {
    if (!Number.isFinite(ms)) return 'lat-bad';
    if (ms < 80) return 'lat-good';
    if (ms < 200) return 'lat-ok';
    if (ms < 500) return 'lat-warn';
    return 'lat-bad';
  }

  // 延时单元格内容完全由 state.latency 决定，重绘时自然带回来
  function latencyCellHtml(clientId) {
    if (state.latencyTesting.has(clientId)) {
      return '<span class="lat-value lat-testing">测…</span>';
    }
    const rec = state.latency.get(clientId);
    if (!rec) {
      return `<button class="ghost lat-btn" data-latency="${escapeHtml(clientId)}" title="点击测延时">测</button>`;
    }
    if (rec.error) {
      return `<span class="lat-value lat-bad" title="${escapeHtml(rec.error)}">失败</span>`;
    }
    const cls = latencyClass(rec.ms);
    const text = rec.ms < 10 ? rec.ms.toFixed(1) : String(Math.round(rec.ms));
    return `<span class="lat-value ${cls}" title="点击重新测">${text}<small>ms</small></span>`;
  }

  // 只更新页面上的单元格，不整表重绘
  function paintLatency(clientId) {
    const cells = document.querySelectorAll(`[data-lat-cell="${CSS.escape(clientId)}"]`);
    for (const cell of cells) {
      cell.innerHTML = latencyCellHtml(clientId);
      bindLatencyCell(cell);
    }
  }

  // 单元格里的「测」按钮和结果 span（重复测）都要能点
  function bindLatencyCell(cell) {
    const target = cell.querySelector('[data-latency]') || cell.querySelector('.lat-value');
    if (!target) return;
    const clientId = cell.dataset.latCell;
    target.style.cursor = 'pointer';
    target.addEventListener('click', () => measureLatency(clientId));
  }

  async function measureLatency(clientId) {
    if (state.latencyTesting.has(clientId)) return null;
    state.latencyTesting.add(clientId);
    paintLatency(clientId);
    try {
      const data = await api(`/api/clients/${encodeURIComponent(clientId)}/latency?rounds=3`);
      state.latency.set(clientId, { ms: data.latencyMs, at: Date.now() });
      return data.latencyMs;
    } catch (error) {
      state.latency.set(clientId, { error: error.message, at: Date.now() });
      return null;
    } finally {
      state.latencyTesting.delete(clientId);
      paintLatency(clientId);
    }
  }

  // 一键测全部在线客户端的延时（并发 6，避免一次性打爆）
  async function measureAllLatency(triggerBtn) {
    const clients = (state.socks5?.clients || []).map((c) => c.id);
    if (!clients.length) {
      alert('没有在线客户端');
      return;
    }
    const prev = triggerBtn ? triggerBtn.textContent : '';
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = `测速中 0/${clients.length}`;
    }
    let done = 0;
    const results = [];
    const queue = [...clients];
    const worker = async () => {
      while (queue.length) {
        const id = queue.shift();
        const ms = await measureLatency(id);
        results.push(ms);
        done += 1;
        if (triggerBtn) triggerBtn.textContent = `测速中 ${done}/${clients.length}`;
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, clients.length) }, worker));
    const ok = results.filter((v) => Number.isFinite(v));
    if (triggerBtn) {
      triggerBtn.textContent = ok.length
        ? `完成 平均${Math.round(ok.reduce((a, b) => a + b, 0) / ok.length)}ms`
        : '测速失败';
      setTimeout(() => {
        triggerBtn.textContent = prev || '一键测延时';
        triggerBtn.disabled = false;
      }, 3000);
    }
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      alert('复制失败，请手动复制：\n\n' + text);
      return false;
    }
  }

  // 一次复制该模式下所有已开启客户端的配置
  async function copyAllYaml(mode) {
    const info = state.socks5 || {};
    const clients = (info.clients || []).filter((c) => c.modes && c.modes[mode]);
    if (!clients.length) {
      alert('该模式下没有已开启的客户端');
      return;
    }
    const lines = clients
      .slice()
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN'))
      .map((c) => buildClashYaml(c, info, mode));
    const header = mode === 'encrypted'
      ? '# 模式②：需先在每台客户端对应的电脑上运行 tunnel 命令，再使用下列节点\n'
      : '# 模式①：公网直连，直接用\n';
    const ok = await copyText(header + lines.join('\n'));
    if (ok) {
      const btn = document.querySelector(`[data-copy-all="${mode}"]`);
      if (btn) {
        const prev = btn.textContent;
        btn.textContent = `已复制 ${clients.length} 条`;
        setTimeout(() => { btn.textContent = prev; }, 2000);
      }
    }
  }

  async function loadProxyOverview() {
    const data = await api('/api/socks5');
    const info = data.socks5 || {};
    state.socks5 = info;

    // 端口转发规则（模式③）
    try {
      const fw = await api('/api/forwards');
      state.forwards = fw.forwards || [];
    } catch {
      state.forwards = [];
    }

    const enabled = Boolean(info.enabled);
    const host = info.publicHost || info.host || '-';
    const port = info.port || '-';

    $('proxy-endpoint').textContent = enabled ? `${host}:${port}` : '未监听';
    const stateEl = $('proxy-state');
    stateEl.textContent = enabled ? '运行中' : '已停止';
    stateEl.className = `badge ${enabled ? 'online' : ''}`;
    $('mode1-endpoint').textContent = enabled ? `${host}:${port}` : `${host}:${port}（未启动）`;

    // Clash Verge 订阅地址：相对当前面板路径拼接，兼容 /ops/ 反代前缀
    const subPath = info.subscriptionPath || (info.subscriptionToken ? `sub/${info.subscriptionToken}/clash.yaml` : '');
    const subInput = $('proxy-sub-url');
    if (subInput) {
      subInput.value = subPath ? apiUrl(subPath) : '';
      subInput.title = subInput.value;
    }
    const subHint = $('proxy-sub-hint');
    if (subHint) {
      subHint.textContent = enabled
        ? 'Clash Verge：配置 → 新建 → 从 URL 导入，粘贴此地址；仅包含本表已开启的在线客户端。地址含随机 token，请勿外传。'
        : '服务未启动，Clash 拉取会失败；先点上方「启动服务」。';
    }

    const svcBtn = $('proxy-svc-toggle');
    svcBtn.textContent = enabled ? '停止服务' : '启动服务';
    svcBtn.className = enabled ? 'ghost danger' : 'primary-btn';
    $('proxy-service-hint').textContent = enabled ? '' : '（点右侧启动）';

    const clients = info.clients || [];
    const proxyOn = clients.filter((c) => c.proxyEnabled).length;
    const totalStreams = clients.reduce((s, c) => s + (c.activeStreams || 0), 0);
    $('proxy-stat-line').textContent = `在线 ${clients.length} · 代理开 ${proxyOn} · 连接 ${totalStreams}`;

    renderProxyRows('tbl-central', clients, info, 'central');
    renderProxyRows('tbl-encrypted', clients, info, 'encrypted');
    renderProxyRows('tbl-forward', clients, info, 'forward');
    await loadProxyConnections();
  }

  async function loadProxyConnections() {
    const box = $('proxy-conn-list');
    if (!box) return;
    try {
      const data = await api('/api/tunnels');
      const list = data.tunnels || [];
      if (!list.length) {
        box.textContent = '暂无活跃连接';
        return;
      }
      box.innerHTML = list
        .map((t) => {
          const nameMap = {};
          (state.socks5?.clients || []).forEach((c) => { nameMap[c.id] = c.name || c.id; });
          const streams = t.streams || [];
          const detail = streams.length
            ? streams.map((s) => `${s.target}${s.localPort ? '（本地 ' + s.localPort + '）' : ''}`).join('，')
            : '已连接，暂无转发目标';
          return `
        <div class="tunnel-item">
          <span>
            <b>${escapeHtml(nameMap[t.clientId] || t.clientId)}</b>
            <span class="muted small-text"> · ${escapeHtml(t.remoteAddress || '')}</span>
            <br /><span class="muted small-text">${escapeHtml(detail)}</span>
          </span>
          <button class="ghost danger" data-close-conn="${escapeHtml(t.id)}">断开</button>
        </div>`;
        })
        .join('');
      for (const btn of box.querySelectorAll('[data-close-conn]')) {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            // 默认拉黑 60 秒，避免 agent 立刻重连
            await api(`/api/tunnels/${encodeURIComponent(btn.dataset.closeConn)}/close`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ blockSeconds: 60 }),
            });
            await loadProxyConnections();
            await loadProxyOverview();
          } catch (error) {
            btn.disabled = false;
            alert(`断开失败: ${error.message}`);
          }
        });
      }
    } catch (error) {
      box.textContent = `加载失败: ${error.message}`;
    }
  }

  async function showProxyOverview() {
    state.view = 'proxy';
    setActiveNav('proxy');
    switchView('proxy-view');
    for (const id of ['tbl-central', 'tbl-encrypted', 'tbl-forward']) {
      $(id).innerHTML = '<tr><td colspan="6" class="muted">加载中...</td></tr>';
    }
    try {
      await loadProxyOverview();
    } catch (error) {
      for (const id of ['tbl-central', 'tbl-encrypted', 'tbl-forward']) {
        $(id).innerHTML = `<tr><td colspan="6" class="error">加载失败: ${escapeHtml(error.message)}</td></tr>`;
      }
    }
  }

  async function toggleSocks5Service() {
    const enabled = Boolean(state.socks5?.enabled);
    const ok = await openDialog({
      title: enabled ? '停止代理服务' : '启动代理服务',
      message: enabled
        ? '停止后所有客户端都无法作为出口，正在使用的连接会断开。确认？'
        : '启动后客户端可被用作代理出口。确认？',
      confirmText: enabled ? '停止' : '启动',
      danger: enabled,
      icon: enabled ? '⏹' : '▶',
    });
    if (!ok) return;
    try {
      await api(`/api/socks5/${enabled ? 'disable' : 'enable'}`, { method: 'POST' });
      await loadProxyOverview();
    } catch (error) {
      alert(`操作失败: ${error.message}`);
    }
  }

  async function rotateSocks5Token() {
    const ok = await openDialog({
      title: '重置密码',
      message: '重置后所有已复制到 Clash 的配置都要重新复制。确认？',
      confirmText: '重置',
      danger: true,
      icon: '🔑',
    });
    if (!ok) return;
    try {
      await api('/api/socks5/token', { method: 'POST' });
      await loadProxyOverview();
    } catch (error) {
      alert(`重置失败: ${error.message}`);
    }
  }

  async function rotateSubscriptionToken() {
    const ok = await openDialog({
      title: '重置订阅地址',
      message: '重置后旧订阅地址立即失效，Clash Verge 里需要重新导入新地址。代理密码不受影响。确认？',
      confirmText: '重置',
      danger: true,
      icon: '🔗',
    });
    if (!ok) return;
    try {
      await api('/api/socks5/subscription-token', { method: 'POST' });
      await loadProxyOverview();
    } catch (error) {
      alert(`重置失败: ${error.message}`);
    }
  }

  async function bulkToggleProxy(mode, enabled) {
    const modeName = { central: '① 中央 SOCKS5', encrypted: '② 本地加密', forward: '③ 端口转发' }[mode] || mode;
    const label = enabled ? '全部开启' : '全部关闭';
    const ok = await openDialog({
      title: `${modeName} · ${label}`,
      message: enabled
        ? `允许所有在线客户端使用「${modeName}」。不影响其他两种模式。确认？`
        : `禁止所有客户端使用「${modeName}」，正在使用的连接会断开。不影响其他两种模式。确认？`,
      confirmText: label,
      danger: !enabled,
      icon: enabled ? '✅' : '⛔',
    });
    if (!ok) return;
    try {
      await api(`/api/socks5/modes/${mode}/clients`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      await loadProxyOverview();
    } catch (error) {
      alert(`操作失败: ${error.message}`);
    }
  }


  async function unrevokeClient(id) {
    const ok = await openDialog({
      title: '解除封禁',
      message: `客户端 ID：\n${id}\n\n解除后 Agent 下一次重连会自动重新注册。`,
      confirmText: '解除',
      icon: '🔓',
    });
    if (!ok) return;
    try {
      await api(`/api/clients/${encodeURIComponent(id)}/unrevoke`, { method: 'POST' });
      await loadRevoked();
      await loadClients();
    } catch (error) {
      alert(`解除失败: ${error.message}`);
    }
  }

  function triggerDownload(url, filename) {
    const link = document.createElement('a');
    link.href = url;
    if (filename) link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  async function loadDownloads() {
    const data = await api('/api/downloads');
    const files = new Map((data.files || []).map((file) => [file.name, file]));
    for (const link of document.querySelectorAll('[data-download]')) {
      const file = files.get(link.dataset.download);
      if (file) {
        link.href = file.url;
        link.download = file.name;
        link.classList.remove('disabled');
        link.removeAttribute('aria-disabled');
      } else {
        link.href = '#';
        link.classList.add('disabled');
        link.setAttribute('aria-disabled', 'true');
        link.title = '本机还没有生成这个安装包，请运行 scripts/package-agent.sh';
      }
    }
    const list = $('download-list');
    if (!data.files?.length) {
      list.innerHTML = '<div class="muted" style="padding:10px 0">本机还没有安装包。在项目目录运行 <code>./scripts/package-agent.sh</code> 生成后刷新。</div>';
      return;
    }
    list.innerHTML = data.files
      .map(
        (file) => `
        <div class="file-row">
          <span><a href="${file.url}" download="${escapeHtml(file.name)}">${escapeHtml(file.name)}</a></span>
          <span class="size">${formatBytes(file.size)}</span>
        </div>`,
      )
      .join('');
  }

  async function downloadAgentConfig(os) {
    try {
      const response = await fetch(apiUrl(`api/agent-config?os=${encodeURIComponent(os)}`), {
        headers: { Authorization: `Bearer ${state.token}` },
      });
      if (response.status === 401) {
        showLogin('Token 无效或已过期');
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      triggerDownload(url, `ops-agent-${os}-config.json`);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      alert(`下载配置失败: ${error.message}`);
    }
  }

  function apiUrl(path) {
    return new URL(String(path).replace(/^\/+/, ''), document.baseURI).toString();
  }

  async function api(path, options = {}) {
    const headers = {
      Authorization: `Bearer ${state.token}`,
      ...(options.headers || {}),
    };
    if (options.body && typeof Blob !== 'undefined' && !(options.body instanceof Blob) && !(options.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(apiUrl(path), { ...options, headers });
    if (response.status === 401) {
      showLogin('Token 无效或已过期');
      throw new Error('unauthorized');
    }
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response;
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || `HTTP ${response.status}`);
    return data;
  }

  async function loginWithToken(token) {
    state.token = token;
    localStorage.setItem('ops-hub-token', token);
    try {
      await api('/api/auth/check');
      showApp();
      await loadClients();
      loadAgentVersions().catch(() => {});
    } catch (error) {
      localStorage.removeItem('ops-hub-token');
      state.token = '';
      showLogin(error.message === 'unauthorized' ? 'Token 无效' : error.message);
    }
  }

  $('login-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const token = $('login-token').value.trim();
    if (token) loginWithToken(token);
  });

  $('logout-btn').addEventListener('click', () => {
    localStorage.removeItem('ops-hub-token');
    state.token = '';
    showLogin();
  });

  async function loadClients() {
    const data = await api('/api/clients');
    // 列表接口不带 info；按 id 合并旧数据，保留点开时拉到的系统信息，
    // 下次点同一台可以直接显示，不用再等详情接口。
    const previous = new Map(state.clients.map((client) => [client.id, client]));
    state.clients = (data.clients || []).map((client) => {
      const old = previous.get(client.id);
      return old?.info ? { ...old, ...client } : client;
    });
    renderClients();
    $('hub-status').textContent = `在线 ${state.clients.filter((c) => c.status === 'online').length} / 共 ${state.clients.length}`;
    if (!state.selected && state.clients.length && !['downloads', 'revoked'].includes(state.view)) {
      const first = state.clients.find((c) => c.status === 'online') || state.clients[0];
      await selectClient(first.id);
    } else if (!state.clients.length && !['downloads', 'revoked'].includes(state.view)) {
      showDownloads();
    }
  }

  // 搜索状态提示：有筛选条件时才显示 x / y
  function renderSearchState(shown, total, filtering) {
    const clearBtn = $('client-search-clear');
    if (clearBtn) clearBtn.classList.toggle('hidden', !$('client-search').value);
    const hint = $('client-search-hint');
    if (!hint) return;
    if (!filtering) {
      hint.classList.add('hidden');
      hint.textContent = '';
      return;
    }
    hint.classList.remove('hidden');
    hint.innerHTML = `匹配 <b>${shown}</b> / ${total} 台`;
  }

  function clearSearch() {
    $('client-search').value = '';
    renderClients();
    $('client-search').focus();
  }

  function renderClients() {
    const query = $('client-search').value.trim().toLowerCase();
    const status = $('client-status').value;

    // 搜索支持多关键词（空格分隔，全部命中才算匹配），
    // 例如「win 在线」「192.168 2022」「皖西 server」。
    const terms = query ? query.split(/\s+/).filter(Boolean) : [];
    const list = state.clients.filter((client) => {
      if (status && client.status !== status) return false;
      if (!terms.length) return true;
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
      return terms.every((term) => haystack.includes(term));
    });

    renderSearchState(list.length, state.clients.length, Boolean(query || status));

    if (!list.length) {
      const tip = query
        ? `没有匹配「${escapeHtml($('client-search').value.trim())}」的客户端`
        : '没有符合条件的客户端';
      clientList.innerHTML = `<div class="empty-hint"><div>${tip}</div><div class="muted small-text">试试名称、IP、系统或标签的一部分</div></div>`;
      return;
    }

    // 按客户名分组：同一个安装包复制到多台机器时，name 相同，自然归到一组。
    const groups = new Map();
    for (const client of list) {
      const key = client.group || client.name || client.hostname || client.id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(client);
    }

    // 搜索时强制展开所有分组，否则命中的机器可能藏在折叠组里看不到
    const searching = terms.length > 0;
    clientList.innerHTML = [...groups.entries()]
      .sort(([a], [b]) => String(a).localeCompare(String(b), 'zh-CN'))
      .map(([group, clients]) => {
        const online = clients.filter((client) => client.status === 'online').length;
        const collapsed = searching ? false : state.collapsedGroups.has(group);
        const items = clients
          .map((client) => {
            const label =
              client.displayName && client.displayName !== group
                ? client.displayName
                : client.hostname || client.id;
            const outdated = Boolean(
              state.latestVersion && client.version && client.version !== state.latestVersion,
            );
            const version = client.version
              ? `<span class="version-tag ${outdated ? 'outdated' : ''}">v${escapeHtml(client.version)}${outdated ? ' ↑' : ''}</span>`
              : '';
            const ip = client.primaryIp ? `IP ${escapeHtml(client.primaryIp)}` : '';
            const line = [ip, version].filter(Boolean).join(' · ');
            const fullOs = client.info?.platform || client.os || '';
            const platform = shortOs(fullOs);
            return `
        <div class="client-item ${state.selected?.id === client.id ? 'active' : ''}" data-id="${escapeHtml(client.id)}">
          <div class="name"><span class="dot ${client.status}"></span>${escapeHtml(label)}</div>
          ${line ? `<div class="meta">${line}</div>` : ''}
          ${platform ? `<div class="meta" title="${escapeHtml(fullOs)}">${escapeHtml(platform)}</div>` : ''}
        </div>`;
          })
          .join('');
        return `
        <div class="client-group ${collapsed ? 'collapsed' : ''}">
          <button class="client-group-head" data-group="${escapeHtml(group)}">
            <span class="group-arrow">${collapsed ? '▸' : '▾'}</span>
            <span class="group-name">${escapeHtml(group)}</span>
            <span class="group-count">${online}/${clients.length}</span>
          </button>
          <div class="client-group-body">${items}</div>
        </div>`;
      })
      .join('');

    for (const head of clientList.querySelectorAll('.client-group-head')) {
      head.addEventListener('click', () => {
        const group = head.dataset.group;
        if (state.collapsedGroups.has(group)) state.collapsedGroups.delete(group);
        else state.collapsedGroups.add(group);
        renderClients();
      });
    }
    for (const item of clientList.querySelectorAll('.client-item')) {
      item.addEventListener('click', () => selectClient(item.dataset.id));
    }
  }

  function formatUptime(seconds) {
    const s = Number(seconds) || 0;
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}天 ${h}小时`;
    if (h > 0) return `${h}小时 ${m}分`;
    return `${m}分`;
  }

  function collectClientIps(client) {
    const result = [];
    const seen = new Set();
    const push = (ip, label) => {
      const value = String(ip || '').split('/')[0].replace(/^::ffff:/, '');
      if (!value || seen.has(value)) return;
      seen.add(value);
      result.push({ ip: value, label: label || '' });
    };
    if (client.primaryIp) push(client.primaryIp, '主 IP');
    if (client.remoteAddress) push(client.remoteAddress, '连接 IP');
    const interfaces = client.info?.network;
    if (Array.isArray(interfaces)) {
      for (const iface of interfaces) {
        for (const addr of iface.addrs || []) push(addr, iface.name || '网卡');
      }
    }
    return result;
  }

  function renderClientInfo() {
    const client = state.selected;
    if (!client) {
      $('client-info').innerHTML = '';
      return;
    }
    const info = client.info || {};
    const memory = info.memory || {};
    const cpu = info.cpu || {};
    const disks = Array.isArray(info.disks) ? info.disks : [];
    const ips = collectClientIps(client);
    const tags = Array.isArray(client.tags) ? client.tags : [];

    const card = (title, lines) => `
      <div class="info-card">
        <h4>${escapeHtml(title)}</h4>
        ${lines.map((line) => `<div class="info-line"><span class="k">${escapeHtml(line.k)}</span><span class="v ${line.cls || ''}">${escapeHtml(line.v)}</span></div>`).join('')}
      </div>`;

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
      { k: '负载', v: info.load ? `${info.load.load1 ?? '-'} / ${info.load.load5 ?? '-'} / ${info.load.load15 ?? '-'}` : '-' },
      { k: '内存', v: memory.total ? `${formatBytes(memory.used || 0)} / ${formatBytes(memory.total)} (${Number(memory.percent || 0).toFixed(1)}%)` : '-' },
    ];
    const diskLines = disks.slice(0, 6).map((disk) => ({
      k: disk.mountpoint || disk.device || '磁盘',
      v: `${formatBytes(disk.free || 0)} 可用 / ${formatBytes(disk.total || 0)}`,
    }));
    if (!diskLines.length) diskLines.push({ k: '磁盘', v: '未采集' });

    $('client-info').innerHTML = [
      card('系统信息', systemLines),
      card('网络 / IP', networkLines),
      card('CPU / 内存', cpuLines),
      card('磁盘', diskLines),
    ].join('') + (tags.length
      ? `<div class="info-card"><h4>标签</h4><div class="info-tags">${tags.map((tag) => `<span class="info-tag">${escapeHtml(tag)}</span>`).join('')}</div></div>`
      : '');
  }

  // 把详情合并回列表缓存：列表接口不返回 info，保留已拉到的详情，
  // 下次点击同一台可以直接点亮，不用再等接口。
  function mergeClient(client) {
    if (!client?.id) return;
    const index = state.clients.findIndex((item) => item.id === client.id);
    if (index >= 0) state.clients[index] = { ...state.clients[index], ...client };
    if (state.selected?.id === client.id) state.selected = { ...state.selected, ...client };
  }

  // 只重画客户端头和系统信息卡，不动左侧列表
  function paintSelectedClient() {
    const client = state.selected;
    if (!client) return;
    $('client-name').textContent = client.displayName || client.name || client.hostname || client.id;
    renderClientMeta();
    const badge = $('client-badge');
    badge.textContent = client.status || '';
    badge.className = `badge ${client.status || ''}`;
    renderClientInfo();
    renderVersionBadge();
    renderDiskChips();
  }

  // 切换选中项只改 class，不重建整个列表：
  // 重建会让点击目标瞬间消失，快速连点时后面的点击会落空。
  function markActiveClient() {
    for (const item of clientList.querySelectorAll('.client-item')) {
      item.classList.toggle('active', item.dataset.id === state.selected?.id);
    }
  }

  // 向 agent 拉一次最新系统信息（refresh=1 通常要 1~2 秒）。
  // options.silent 用于后台刷新；options.seq 用于丢弃切换客户端之后才回来的响应。
  async function refreshClientInfo(options = {}) {
    const client = state.selected;
    if (!client) return;
    const clientId = client.id;
    const seq = options.seq ?? state.selectSeq;
    try {
      const data = await api(`/api/clients/${encodeURIComponent(clientId)}?refresh=1`);
      if (seq !== state.selectSeq || state.selected?.id !== clientId) return;
      mergeClient(data.client);
      paintSelectedClient();
    } catch (error) {
      if (options.silent) return;
      throw error;
    }
  }

  async function renameClient() {
    if (!state.selected) return;
    const current = state.selected.displayName || state.selected.name || state.selected.hostname || state.selected.id;
    const name = await openDialog({
      title: '重命名客户端',
      message: '只修改 Hub 显示名，不会修改 Agent 上报的主机名。',
      input: current,
      confirmText: '保存',
      icon: '✎',
    });
    if (!name || name.trim() === current) return;
    try {
      const data = await api(`/api/clients/${encodeURIComponent(state.selected.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: name.trim() }),
      });
      state.selected = data.client;
      mergeClient(data.client);
      paintSelectedClient();
      await loadClients();
      paintSelectedClient();
      markActiveClient();
    } catch (error) {
      alert(`重命名失败: ${error.message}`);
    }
  }

  async function loadAgentVersions() {
    try {
      const data = await api('/api/agent-versions');
      state.latestVersion = data.version || '';
    } catch {
      state.latestVersion = '';
    }
    renderVersionBadge();
    renderClients();
  }

  function renderVersionBadge() {
    const el = $('client-version');
    if (!el) return;
    if (!state.selected) {
      el.className = 'badge version hidden';
      el.textContent = 'v-';
      return;
    }
    const version = String(state.selected.version || '');
    const latest = state.latestVersion;
    const outdated = Boolean(latest && version && version !== latest);
    el.className = `badge version ${outdated ? 'outdated' : 'latest'}`;
    el.textContent = version ? `v${version}` : 'v?';
    el.title = outdated ? `可升级到 v${latest}，点击升级` : '已是最新版本';
    el.onclick = outdated ? () => upgradeClient() : null;

    const button = $('upgrade-client-btn');
    if (button) {
      if (outdated) {
        button.disabled = false;
        button.textContent = '升级';
        button.title = `升级到 v${latest}`;
      } else if (version && latest) {
        button.disabled = true;
        button.textContent = '已最新';
        button.title = '已是最新版本';
      } else {
        button.disabled = false;
        button.textContent = '升级';
        button.title = '升级客户端';
      }
    }
  }

  function renderDiskChips() {
    const wrap = $('file-disks');
    if (!wrap) return;
    const disks = state.selected?.info?.disks || [];
    if (!disks.length) {
      wrap.classList.add('hidden');
      wrap.innerHTML = '';
      return;
    }
    const win = isWindows(state.selected);
    wrap.classList.remove('hidden');
    wrap.innerHTML = disks
      .map((disk) => {
        const device = String(disk.device || '').trim();
        const mount = String(disk.mountpoint || '').trim();
        const label = win ? device || mount : mount || device;
        if (!label) return '';
        const diskPath = win ? (label.endsWith('\\') ? label : `${label}\\`) : label;
        const total = Number(disk.total) || 0;
        const free = Number(disk.free) || 0;
        const percent = Math.round(Number(disk.percent) || (total ? ((total - free) / total) * 100 : 0));
        const freeText = total ? ` · ${formatBytes(free)}` : '';
        return `<button class="disk-chip ${percent >= 90 ? 'warn' : ''}" data-disk-path="${escapeHtml(diskPath)}" title="${escapeHtml(label)} 已用 ${percent}%，剩余 ${formatBytes(free)}">
          <span class="disk-name">${escapeHtml(label)}</span>
          <span class="disk-meta">${percent}%${freeText}</span>
        </button>`;
      })
      .join('');
    for (const button of wrap.querySelectorAll('[data-disk-path]')) {
      button.addEventListener('click', () => {
        $('file-path').value = button.dataset.diskPath;
        listFiles().catch((error) => alert(error.message));
      });
    }
  }

  function renderClientMeta() {
    if (!state.selected) return;
    const info = state.selected.info || {};
    const platform = shortOs(info.platform || state.selected.os || '');
    const parts = [];
    if (state.selected.primaryIp) {
      parts.push(`<span class="meta-item">IP ${escapeHtml(state.selected.primaryIp)}</span>`);
    }
    if (platform) {
      parts.push(`<span class="meta-item" title="${escapeHtml(platform)}">${escapeHtml(shorten(platform, 44))}</span>`);
    }
    if (info.uptimeSec) {
      parts.push(`<span class="meta-item">运行 ${escapeHtml(formatUptime(info.uptimeSec))}</span>`);
    }
    if (info.hostname) {
      parts.push(`<span class="meta-item">${escapeHtml(info.hostname)}</span>`);
    }
    $('client-meta').innerHTML = parts.join('');
  }

  async function selectClient(id) {
    const cached = state.clients.find((item) => item.id === id);
    if (!cached) return;
    const seq = ++state.selectSeq;

    // 1) 先用列表缓存立即点亮，点击反馈不等接口。
    //    原来的写法先 await refresh=1（实测 1.9s），点完整界面才动，所以显得卡。
    state.selected = cached;
    state.view = 'client';
    state.currentJob = null;
    state.jobOffset = 0;
    state.terminalBusy = false;
    clearTimeout(state.jobPollTimer);
    terminalOutput.textContent = '';
    $('job-info').textContent = '';
    $('cancel-btn').disabled = true;
    $('cwd-input').value = '';
    loadCommandHistory();
    updateTerminalPrompt();
    setTerminalStatus('就绪');
    // 走统一的 switchView，不要再手工逐个 add('hidden')：
    // 以前就是这里漏了新加的 proxy-view / settings-view，导致两个视图叠在一起。
    switchView('client-view');
    setActiveNav('clients');
    paintSelectedClient();
    markActiveClient();
    $('file-path').value = isWindows(cached) ? 'C:\\' : '/';
    state.filePath = $('file-path').value;
    state.selectedFile = null;
    $('file-selected').textContent = '未选择文件';
    fileOutput.textContent = '';
    $('file-tail-btn').disabled = true;
    $('file-download-btn').disabled = true;
    $('file-delete-btn').disabled = true;
    setFileStatus('上传/下载/删除都在左侧；点击文件行可预览文本');

    // 2) 详情、任务、审计并行拉；详情不带 refresh，读 hub 内存，通常 ~100ms。
    const tasks = Promise.all([
      api(`/api/clients/${encodeURIComponent(id)}`)
        .then((data) => {
          if (seq !== state.selectSeq) return;
          mergeClient(data.client);
          paintSelectedClient();
        })
        .catch((error) => {
          if (seq === state.selectSeq) setTerminalStatus(`读取客户端信息失败: ${error.message}`);
        }),
      loadJobs(),
      loadAudit(),
    ]);

    // 3) 后台再向 agent 补一次最新系统信息，不阻塞交互；
    //    快速连点只刷新最后停留的那台。
    setTimeout(() => {
      if (seq === state.selectSeq) refreshClientInfo({ seq, silent: true }).catch(() => {});
    }, 250);

    await tasks;
    if (seq === state.selectSeq) setTimeout(focusTerminal, 50);
  }

  function isWindows(client) {
    return String(client?.os || '').toLowerCase().includes('windows');
  }

  $('client-search').addEventListener('input', renderClients);
  $('client-search').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      clearSearch();
      return;
    }
    // 上下键在搜索结果间移动，Enter 打开
    if (event.key === 'Enter') {
      const first = clientList.querySelector('.client-item');
      if (first) first.click();
    }
  });
  $('client-search-clear').addEventListener('click', clearSearch);
  $('client-status').addEventListener('change', renderClients);
  $('refresh-btn').addEventListener('click', () => loadClients().catch((e) => alert(e.message)));
  // 顶部导航
  for (const tab of document.querySelectorAll('.nav-tab')) {
    tab.addEventListener('click', () => {
      const v = tab.dataset.view;
      if (v === 'clients') showClientOrEmpty();
      else if (v === 'proxy') showProxyOverview();
      else if (v === 'downloads') showDownloads();
      else if (v === 'revoked') showRevoked();
      else if (v === 'settings') showSettings();
    });
  }
  $('proxy-refresh-btn').addEventListener('click', () => loadProxyOverview().catch((e) => alert(e.message)));
  $('settings-reload-btn').addEventListener('click', () => loadSettings().catch((e) => alert(e.message)));
  $('settings-save-btn').addEventListener('click', () => saveSettings());
  $('empty-downloads-btn').addEventListener('click', showDownloads);
  $('reload-downloads-btn').addEventListener('click', () => loadDownloads().catch((e) => alert(e.message)));
  for (const button of document.querySelectorAll('[data-config]')) {
    button.addEventListener('click', () => downloadAgentConfig(button.dataset.config));
  }
  for (const link of document.querySelectorAll('[data-download]')) {
    link.addEventListener('click', (event) => {
      if (link.classList.contains('disabled')) {
        event.preventDefault();
        alert('本机还没有生成这个安装包，请先运行 ./scripts/package-agent.sh');
      }
    });
  }
  $('copy-client-id').addEventListener('click', async () => {
    if (!state.selected) return;
    try {
      await navigator.clipboard.writeText(state.selected.id);
    } catch {
      alert(state.selected.id);
    }
  });
  $('upgrade-client-btn').addEventListener('click', upgradeClient);
  // 代理管理：服务启停 / 密码 / 批量
  $('proxy-svc-toggle').addEventListener('click', toggleSocks5Service);
  $('proxy-rotate-token').addEventListener('click', rotateSocks5Token);
  $('proxy-sub-rotate').addEventListener('click', rotateSubscriptionToken);
  $('proxy-sub-url').addEventListener('focus', (event) => event.target.select());
  $('proxy-sub-url').addEventListener('click', (event) => event.target.select());
  $('proxy-sub-copy').addEventListener('click', async () => {
    const url = $('proxy-sub-url').value;
    if (!url) return;
    const btn = $('proxy-sub-copy');
    const ok = await copyText(url);
    if (!ok) return;
    const prev = btn.textContent;
    btn.textContent = '已复制订阅地址';
    setTimeout(() => { btn.textContent = prev; }, 1800);
  });
  $('proxy-conn-refresh').addEventListener('click', () => loadProxyConnections());
  for (const btn of document.querySelectorAll('[data-bulk-mode]')) {
    btn.addEventListener('click', () => {
      bulkToggleProxy(btn.dataset.bulkMode, btn.dataset.bulkOn === '1');
    });
  }
  for (const btn of document.querySelectorAll('[data-copy-all]')) {
    btn.addEventListener('click', () => copyAllYaml(btn.dataset.copyAll));
  }
  for (const btn of document.querySelectorAll('[data-test-latency]')) {
    btn.addEventListener('click', () => measureAllLatency(btn));
  }
  $('refresh-client-btn').addEventListener('click', () => {
    const button = $('refresh-client-btn');
    if (button.disabled) return;
    // 手动刷新要等 agent 往返（1~2s），给个转圈反馈，期间禁止重复点
    button.disabled = true;
    button.classList.add('spinning');
    refreshClientInfo()
      .catch((error) => alert(error.message))
      .finally(() => {
        button.disabled = false;
        button.classList.remove('spinning');
      });
  });
  $('rename-client-btn').addEventListener('click', () => renameClient());
  $('delete-client-btn').addEventListener('click', async () => {
    if (!state.selected) return;
    const name = state.selected.name || state.selected.id;
    const ok = await openDialog({
      title: '删除并封禁客户端',
      message: `客户端：${name}\n\n这会吊销 token，Agent 将无法重连。`,
      confirmText: '删除',
      danger: true,
      icon: '🗑',
    });
    if (!ok) return;
    try {
      await api(`/api/clients/${encodeURIComponent(state.selected.id)}`, { method: 'DELETE' });
      state.selected = null;
      switchView('empty');
      setActiveNav('clients');
      await loadClients();
    } catch (error) {
      alert(error.message);
    }
  });

  // tabs
  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => {
      for (const item of document.querySelectorAll('.tab')) item.classList.toggle('active', item === tab);
      for (const panel of document.querySelectorAll('.tab-panel')) panel.classList.add('hidden');
      $(`tab-${tab.dataset.tab}`).classList.remove('hidden');
      if (tab.dataset.tab === 'jobs') loadJobs().catch(console.error);
      if (tab.dataset.tab === 'audit') loadAudit().catch(console.error);
      if (tab.dataset.tab === 'files') listFiles().catch(console.error);
    });
  }

  // terminal
  function historyKey() {
    return `ops-hub-history:${state.selected?.id || 'default'}`;
  }

  function loadCommandHistory() {
    try {
      const raw = localStorage.getItem(historyKey());
      state.cmdHistory = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(state.cmdHistory)) state.cmdHistory = [];
    } catch {
      state.cmdHistory = [];
    }
    state.historyIndex = -1;
    state.historyDraft = '';
  }

  function saveCommandHistory() {
    try {
      localStorage.setItem(historyKey(), JSON.stringify(state.cmdHistory.slice(-200)));
    } catch {
      // ignore quota errors
    }
  }

  function terminalPromptText() {
    if (!state.selected) return '$';
    const name = state.selected.displayName || state.selected.name || state.selected.hostname || state.selected.id;
    const cwd = $('cwd-input').value.trim() || (isWindows(state.selected) ? 'C:\\' : '~');
    if (isWindows(state.selected)) {
      return $('shell-select').value === 'powershell' ? `PS ${cwd}>` : `${cwd}>`;
    }
    return `${name}:${cwd}$`;
  }

  function updateTerminalPrompt() {
    $('terminal-prompt').textContent = terminalPromptText();
  }

  function appendTerminal(text) {
    if (!text) return;
    terminalOutput.textContent += text;
    terminalOutput.scrollTop = terminalOutput.scrollHeight;
  }

  function setTerminalStatus(text, kind = '') {
    const el = $('terminal-status');
    el.textContent = text;
    el.className = `terminal-status ${kind}`.trim();
  }

  function focusTerminal() {
    if (state.selected) $('command-input').focus();
  }

  function clearTerminal() {
    terminalOutput.textContent = '';
    if (!state.terminalBusy) {
      $('job-info').textContent = '';
      setTerminalStatus('就绪');
      $('cancel-btn').disabled = true;
    }
    focusTerminal();
  }

  function navigateHistory(direction) {
    if (!state.cmdHistory.length) return;
    if (state.historyIndex === -1 && direction < 0) {
      state.historyDraft = $('command-input').value;
    }
    if (direction < 0) {
      state.historyIndex = Math.min(state.historyIndex + 1, state.cmdHistory.length - 1);
    } else {
      state.historyIndex = Math.max(state.historyIndex - 1, -1);
    }
    const input = $('command-input');
    if (state.historyIndex === -1) {
      input.value = state.historyDraft;
    } else {
      input.value = state.cmdHistory[state.cmdHistory.length - 1 - state.historyIndex] || '';
    }
    input.setSelectionRange(input.value.length, input.value.length);
  }

  async function cancelCurrentJob() {
    if (!state.currentJob) return;
    try {
      await api(`/api/jobs/${encodeURIComponent(state.currentJob.id)}/cancel`, { method: 'POST' });
      appendTerminal('\n^C\n');
      setTerminalStatus('cancelled', 'error');
      $('job-info').textContent = `job=${state.currentJob.id} status=cancelled`;
    } catch (error) {
      appendTerminal(`\nERROR: ${error.message}\n`);
    }
  }

  function rememberCommand(command) {
    state.historyIndex = -1;
    state.historyDraft = '';
    if (state.cmdHistory[state.cmdHistory.length - 1] !== command) {
      state.cmdHistory.push(command);
      saveCommandHistory();
    }
  }

  function isCdCommand(command) {
    return /^(cd|chdir)(\s|$)/i.test(command);
  }

  function currentCwd() {
    return $('cwd-input').value.trim();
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

  function extractPathFromOutput(text) {
    const lines = String(text || '')
      .split('\n')
      .map((line) => line.replace(/^\[(stdout|stderr)\]\s?/, '').trim())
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
    if (!state.selected) return;
    const input = $('command-input');
    const raw = command.replace(/^(cd|chdir)\b/i, '').trim();
    const target = raw || '~';
    const prompt = terminalPromptText();
    appendTerminal(`\n${prompt} ${command}\n`);
    input.value = '';
    rememberCommand(command);

    state.terminalBusy = true;
    $('cancel-btn').disabled = false;
    setTerminalStatus('cd', 'running');

    const windows = isWindows(state.selected);
    const shell = $('shell-select').value;
    let probe;
    if (windows) {
      if (shell === 'powershell') {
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
      const data = await api(`/api/clients/${encodeURIComponent(state.selected.id)}/exec`, {
        method: 'POST',
        body: JSON.stringify({
          command: probe,
          shell: $('shell-select').value || undefined,
          cwd: currentCwd() || undefined,
        }),
      });
      const result = await waitJobOutput(data.job.id);
      const path = extractPathFromOutput(result.text);
      if (result.job.status === 'exited' && path) {
        $('cwd-input').value = path;
        updateTerminalPrompt();
        setTerminalStatus('done', 'done');
        $('job-info').textContent = `cwd=${path}`;
      } else {
        appendTerminal(`${cleanJobText(result.text) || 'cd: 切换目录失败'}\n`);
        setTerminalStatus('error', 'error');
        $('job-info').textContent = `cwd=${currentCwd() || '~'}（未改变）`;
      }
    } catch (error) {
      appendTerminal(`cd: ${error.message}\n`);
      setTerminalStatus('error', 'error');
    } finally {
      state.terminalBusy = false;
      $('cancel-btn').disabled = true;
      focusTerminal();
    }
  }

  async function runCommand() {
    if (!state.selected) return;
    const input = $('command-input');
    const command = input.value.trim();
    if (!command) return;

    if (command === 'clear' || command === 'cls') {
      clearTerminal();
      input.value = '';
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
      input.value = '';
      return;
    }
    if (state.terminalBusy) {
      appendTerminal('\n[busy] 当前任务还没结束，Ctrl+C 可终止，或等它完成。\n');
      return;
    }

    if (isCdCommand(command)) {
      input.value = '';
      await changeDirectory(command);
      return;
    }

    const prompt = terminalPromptText();
    appendTerminal(`\n${prompt} ${command}\n`);
    input.value = '';
    rememberCommand(command);

    state.jobOffset = 0;
    state.terminalBusy = true;
    setTerminalStatus('running', 'running');
    $('job-info').textContent = 'starting...';
    $('cancel-btn').disabled = false;

    try {
      const data = await api(`/api/clients/${encodeURIComponent(state.selected.id)}/exec`, {
        method: 'POST',
        body: JSON.stringify({
          command,
          shell: $('shell-select').value || undefined,
          cwd: $('cwd-input').value.trim() || undefined,
          approveDangerous: $('approve-dangerous').checked,
        }),
      });
      state.currentJob = data.job;
      pollJob();
    } catch (error) {
      appendTerminal(`ERROR: ${error.message}\n`);
      if (!input.value) input.value = command;
      state.terminalBusy = false;
      setTerminalStatus('error', 'error');
      $('job-info').textContent = '';
      $('cancel-btn').disabled = true;
      focusTerminal();
    }
  }

  async function pollJob() {
    const job = state.currentJob;
    if (!job) return;
    clearTimeout(state.jobPollTimer);
    try {
      const data = await api(
        `/api/jobs/${encodeURIComponent(job.id)}/output?offset=${state.jobOffset}&maxBytes=65536`,
      );
      if (data.text) appendTerminal(data.text);
      state.jobOffset = data.nextOffset;
      state.currentJob = data.job;
      $('job-info').textContent = `job=${job.id} status=${data.job.status} exit=${data.job.exitCode ?? '-'} bytes=${data.size}`;
      if (['exited', 'failed', 'cancelled', 'interrupted', 'lost'].includes(data.job.status)) {
        state.terminalBusy = false;
        $('cancel-btn').disabled = true;
        setTerminalStatus(
          data.job.status === 'exited' ? 'done' : data.job.status,
          data.job.status === 'exited' ? 'done' : 'error',
        );
        await loadJobs();
        focusTerminal();
        return;
      }
      setTerminalStatus('running', 'running');
      state.jobPollTimer = setTimeout(pollJob, 600);
    } catch (error) {
      $('job-info').textContent = `poll error: ${error.message}`;
      setTerminalStatus('poll error', 'error');
      state.jobPollTimer = setTimeout(pollJob, 2000);
    }
  }

  $('run-btn').addEventListener('click', runCommand);
  $('clear-terminal-btn').addEventListener('click', clearTerminal);
  $('cancel-btn').addEventListener('click', cancelCurrentJob);
  $('terminal-shell').addEventListener('click', (event) => {
    if (event.target.closest('button, select, input')) return;
    focusTerminal();
  });

  $('command-input').addEventListener('keydown', (event) => {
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
      // 有选中文本时保留浏览器复制行为
      if (input.selectionStart !== input.selectionEnd) return;
      if (state.currentJob && state.terminalBusy) {
        event.preventDefault();
        cancelCurrentJob();
      }
    }
  });

  $('shell-select').addEventListener('change', updateTerminalPrompt);
  $('cwd-input').addEventListener('input', updateTerminalPrompt);

  // files
  function joinRemote(dir, name) {
    const sep = isWindows(state.selected) ? '\\' : '/';
    if (!dir) return name;
    return dir.endsWith('/') || dir.endsWith('\\') ? dir + name : dir + sep + name;
  }

  function parentRemotePath(raw, windows) {
    if (!raw) return null;
    if (windows) {
      let p = String(raw).replace(/\//g, '\\').replace(/\\+$/, '');
      if (/^[A-Za-z]:$/.test(p)) return null;
      if (/^[A-Za-z]:\\/.test(p)) {
        const idx = p.lastIndexOf('\\');
        if (idx <= 2) return p.slice(0, 2) + '\\';
        return p.slice(0, idx);
      }
      if (p.startsWith('\\\\')) {
        const parts = p.replace(/^\\\\/, '').split('\\').filter(Boolean);
        if (parts.length <= 2) return null;
        parts.pop();
        return '\\\\' + parts.join('\\');
      }
      return null;
    }
    let p = String(raw).replace(/\/+$/, '');
    if (!p || p === '/') return null;
    const idx = p.lastIndexOf('/');
    if (idx <= 0) return '/';
    return p.slice(0, idx);
  }

  function currentRemotePath() {
    return $('file-path').value.trim() || (isWindows(state.selected) ? 'C:\\' : '/');
  }

  function fileExtension(name) {
    const value = String(name || '').split(/[\\/]/).pop() || '';
    const idx = value.lastIndexOf('.');
    return idx >= 0 ? value.slice(idx + 1).toLowerCase() : '';
  }

  function isPreviewableFile(path) {
    const ext = fileExtension(path);
    const blocked = new Set([
      'gz', 'tgz', 'zip', 'rar', '7z', 'bz2', 'xz', 'zst', 'tar',
      'exe', 'dll', 'so', 'bin', 'iso', 'img', 'jar', 'war', 'class',
      'db', 'sqlite', 'sqlite3', 'pdf', 'png', 'jpg', 'jpeg', 'gif',
      'webp', 'ico', 'bmp', 'mp3', 'mp4', 'avi', 'mov', 'wav', 'flac',
    ]);
    return !blocked.has(ext);
  }

  function fileIcon(entry) {
    if (entry.dir) return '📁';
    const ext = fileExtension(entry.name);
    if (['gz', 'tgz', 'zip', 'rar', '7z', 'bz2', 'xz', 'zst', 'tar'].includes(ext)) return '📦';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp'].includes(ext)) return '🖼️';
    if (['exe', 'dll', 'so', 'bin', 'jar', 'war'].includes(ext)) return '⚙️';
    return '📄';
  }

  function setFileStatus(text, kind = '') {
    const el = $('file-status');
    if (!el) return;
    el.textContent = text;
    el.className = `muted ${kind}`.trim();
  }

  function navigateUp() {
    if (!state.selected) return;
    const parent = parentRemotePath(currentRemotePath(), isWindows(state.selected));
    if (!parent) return;
    $('file-path').value = parent;
    listFiles().catch((e) => alert(e.message));
  }

  async function listFiles() {
    if (!state.selected) return;
    const path = currentRemotePath();
    state.filePath = path;
    const data = await api(
      `/api/clients/${encodeURIComponent(state.selected.id)}/files?path=${encodeURIComponent(path)}&pattern=${encodeURIComponent($('file-pattern').value.trim())}`,
    );
    const entries = data.entries || [];
    const parent = parentRemotePath(path, isWindows(state.selected));
    $('file-up-btn').disabled = !parent;
    const rows = [];
    if (parent) {
      rows.push(
        '<div class="file-row dir file-up-row" data-up="1"><span>⬆️ 上一级</span><span class="size">..</span></div>',
      );
    }
    for (const entry of entries) {
      rows.push(`
        <div class="file-row ${entry.dir ? 'dir' : ''}" data-path="${escapeHtml(entry.path)}" data-dir="${entry.dir ? '1' : '0'}">
          <span>${fileIcon(entry)} ${escapeHtml(entry.name)}</span>
          <span class="row-actions">
            <span class="size">${entry.dir ? '' : formatBytes(entry.size)} ${escapeHtml(formatTime(entry.modTime))}</span>
            ${entry.dir ? '' : `<button class="row-download" data-download-path="${escapeHtml(entry.path)}" title="下载 ${escapeHtml(entry.name)}">⬇</button>`}
            <button class="row-delete" data-delete-path="${escapeHtml(entry.path)}" data-delete-dir="${entry.dir ? '1' : '0'}" title="删除 ${escapeHtml(entry.name)}">🗑</button>
          </span>
        </div>`);
    }
    if (!entries.length && !parent) {
      rows.push('<div class="muted" style="padding:12px">空目录</div>');
    }
    fileList.innerHTML = rows.join('');
    for (const row of fileList.querySelectorAll('.file-row')) {
      const downloadButton = row.querySelector('[data-download-path]');
      if (downloadButton) {
        downloadButton.addEventListener('click', (event) => {
          event.stopPropagation();
          downloadFile(downloadButton.dataset.downloadPath);
        });
      }
      const deleteButton = row.querySelector('[data-delete-path]');
      if (deleteButton) {
        deleteButton.addEventListener('click', (event) => {
          event.stopPropagation();
          deleteFile(deleteButton.dataset.deletePath, deleteButton.dataset.deleteDir === '1');
        });
      }
      row.addEventListener('click', () => {
        if (row.dataset.up === '1') {
          navigateUp();
        } else if (row.dataset.dir === '1') {
          $('file-path').value = row.dataset.path;
          listFiles().catch((e) => alert(e.message));
        } else {
          selectFile(row.dataset.path);
        }
      });
    }
  }

  function selectFile(path) {
    state.selectedFile = path;
    state.tailCursor = null;
    $('file-selected').textContent = path;
    const previewable = isPreviewableFile(path);
    $('file-tail-btn').disabled = !previewable;
    $('file-download-btn').disabled = false;
    $('file-delete-btn').disabled = false;
    fileOutput.textContent = previewable
      ? ''
      : '该文件是压缩包、二进制或媒体文件，不支持文本预览。\n请点击左侧「⬇ 下载」或文件行的 ⬇ 下载到本地。\n';
    if (previewable) {
      tailFile().catch((e) => {
        fileOutput.textContent = `读取失败: ${e.message}`;
      });
      setFileStatus(`已选择 ${path}`, 'ok');
    } else {
      setFileStatus(`压缩/二进制文件：${path}，请下载查看`, '');
    }
  }

  async function tailFile() {
    if (!state.selected || !state.selectedFile) return;
    const data = await api(
      `/api/clients/${encodeURIComponent(state.selected.id)}/files/tail?path=${encodeURIComponent(state.selectedFile)}&lines=300&cursor=${encodeURIComponent(state.tailCursor || '')}`,
    );
    state.tailCursor = data.cursor || null;
    const lines = data.lines || [];
    fileOutput.textContent += lines.map((line) => line.text ?? line).join('\n') + (lines.length ? '\n' : '');
    fileOutput.scrollTop = fileOutput.scrollHeight;
    if (data.rotated) fileOutput.textContent += '\n[日志已轮转，cursor 已重置]\n';
  }

  $('file-list-btn').addEventListener('click', () => listFiles().catch((e) => alert(e.message)));
  $('file-up-btn').addEventListener('click', navigateUp);
  $('file-path').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      listFiles().catch((e) => alert(e.message));
    } else if (event.altKey && event.key === 'ArrowUp') {
      event.preventDefault();
      navigateUp();
    }
  });
  async function downloadFile(path) {
    if (!state.selected || !path) return;
    setFileStatus(`下载中: ${path}`, '');
    try {
      const response = await fetch(
        apiUrl(`api/clients/${encodeURIComponent(state.selected.id)}/files/download?path=${encodeURIComponent(path)}`),
        { headers: { Authorization: `Bearer ${state.token}` } },
      );
      if (response.status === 401) {
        showLogin('Token 无效或已过期');
        return;
      }
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const data = await response.json();
          message = data.message || message;
        } catch {
          // ignore
        }
        throw new Error(message);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      triggerDownload(url, String(path).split(/[\\/]/).pop() || 'download');
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setFileStatus(`已下载 ${path} (${formatBytes(blob.size)})`, 'ok');
    } catch (error) {
      setFileStatus(`下载失败: ${error.message}`, 'error');
      alert(`下载失败: ${error.message}`);
    }
  }

  async function deleteFile(path, isDir) {
    if (!state.selected || !path) return;
    const label = isDir ? '目录（含目录下全部内容）' : '文件';
    const ok = await openDialog({
      title: isDir ? '删除目录' : '删除文件',
      message: `${label}：\n${path}\n\n此操作不可恢复。`,
      confirmText: '删除',
      danger: true,
      icon: '🗑',
    });
    if (!ok) return;
    setFileStatus(`删除中: ${path}`, '');
    try {
      await api(
        `/api/clients/${encodeURIComponent(state.selected.id)}/files?path=${encodeURIComponent(path)}&recursive=${isDir ? '1' : '0'}`,
        { method: 'DELETE' },
      );
      setFileStatus(`已删除 ${path}`, 'ok');
      const selected = state.selectedFile;
      if (
        selected &&
        (selected === path ||
          (isDir && (selected.startsWith(`${path}/`) || selected.startsWith(`${path}\\`))))
      ) {
        state.selectedFile = null;
        state.tailCursor = null;
        $('file-selected').textContent = '未选择文件';
        $('file-tail-btn').disabled = true;
        $('file-download-btn').disabled = true;
        $('file-delete-btn').disabled = true;
        fileOutput.textContent = '';
      }
      await listFiles();
    } catch (error) {
      setFileStatus(`删除失败: ${error.message}`, 'error');
      alert(`删除失败: ${error.message}`);
    }
  }

  function setUploadProgress(percent, text) {
    $('upload-progress-wrap').classList.remove('hidden');
    $('upload-progress-bar').style.width = `${Math.max(0, Math.min(100, percent))}%`;
    $('upload-progress-text').textContent = text;
  }

  function hideUploadProgress(delay = 0) {
    setTimeout(() => {
      $('upload-progress-wrap').classList.add('hidden');
      $('upload-progress-bar').style.width = '0%';
      $('upload-progress-text').textContent = '';
    }, delay);
  }

  const CHUNK_UPLOAD_THRESHOLD = 8 * 1024 * 1024;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function uploadSingleFile(file, targetPath, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(
        'POST',
        apiUrl(`api/clients/${encodeURIComponent(state.selected.id)}/files/upload?path=${encodeURIComponent(targetPath)}&overwrite=1`),
      );
      xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);
      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable) return;
        onProgress?.(Math.round((event.loaded / event.total) * 100));
      };
      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {
          // ignore
        }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new Error(data.message || `HTTP ${xhr.status}`));
      };
      xhr.onerror = () => reject(new Error('网络错误'));
      xhr.onabort = () => reject(new Error('上传已取消'));
      xhr.send(file);
    });
  }

  function uploadChunk(blob, uploadId, offset, clientId, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(
        'POST',
        apiUrl(
          `api/clients/${encodeURIComponent(clientId)}/files/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&offset=${offset}`,
        ),
      );
      xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress?.(event.loaded);
      };
      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {
          // ignore
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(data);
          return;
        }
        const error = new Error(data.message || `HTTP ${xhr.status}`);
        if (xhr.status === 409 && typeof data.received === 'number') error.received = data.received;
        reject(error);
      };
      xhr.onerror = () => reject(new Error('网络错误'));
      xhr.onabort = () => reject(new Error('上传已取消'));
      xhr.send(blob);
    });
  }

  async function uploadChunkedFile(file, targetPath, onProgress) {
    const clientId = state.selected.id;
    const init = await api(`api/clients/${encodeURIComponent(clientId)}/files/upload/init`, {
      method: 'POST',
      body: JSON.stringify({ path: targetPath, size: file.size, overwrite: true }),
    });
    const uploadId = init.uploadId;
    const chunkSize = init.chunkSize || CHUNK_UPLOAD_THRESHOLD;
    let offset = 0;

    while (offset < file.size) {
      const end = Math.min(offset + chunkSize, file.size);
      const blob = file.slice(offset, end);
      let attempt = 0;
      let progressed = false;
      let lastError = null;

      while (!progressed) {
        try {
          const result = await uploadChunk(blob, uploadId, offset, clientId, (loaded) => {
            onProgress?.(Math.round(((offset + loaded) / file.size) * 100));
          });
          offset = Number.isFinite(result.received) ? result.received : end;
          progressed = true;
        } catch (error) {
          // 服务端已经确认收到另一段位置（例如上一个分片响应丢了），直接从那里续传。
          if (typeof error.received === 'number' && error.received !== offset) {
            offset = error.received;
            progressed = true;
            break;
          }
          attempt += 1;
          if (attempt >= 4) {
            lastError = error;
            break;
          }
          await sleep(1000 * attempt);
        }
      }
      if (lastError) throw lastError;
      onProgress?.(Math.round((offset / file.size) * 100));
    }

    onProgress?.(99);
    const result = await api(`api/clients/${encodeURIComponent(clientId)}/files/upload/complete`, {
      method: 'POST',
      body: JSON.stringify({ uploadId, overwrite: true }),
    });
    onProgress?.(100);
    return result;
  }

  function uploadFileToClient(file, targetPath, onProgress) {
    if (file.size > CHUNK_UPLOAD_THRESHOLD) {
      return uploadChunkedFile(file, targetPath, onProgress);
    }
    return uploadSingleFile(file, targetPath, onProgress);
  }

  async function handleUploadFiles(fileList) {
    if (!state.selected) return;
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    const dir = currentRemotePath();
    const preview = files.length === 1 ? joinRemote(dir, files[0].name) : `${dir}（${files.length} 个文件）`;
    const ok = await openDialog({
      title: '上传文件',
      message: `上传到：\n${preview}`,
      confirmText: '上传',
      icon: '📤',
    });
    if (!ok) return;
    setFileStatus(`准备上传 ${files.length} 个文件...`, '');
    let index = 0;
    try {
      for (const file of files) {
        index += 1;
        setUploadProgress(0, `上传 ${index}/${files.length}: ${file.name} 0%`);
        await uploadFileToClient(file, joinRemote(dir, file.name), (percent) => {
          setUploadProgress(percent, `上传 ${index}/${files.length}: ${file.name} ${percent}%`);
        });
      }
      setFileStatus(`上传完成: ${files.length} 个文件`, 'ok');
      setUploadProgress(100, '上传完成');
      hideUploadProgress(1200);
      await listFiles();
    } catch (error) {
      setFileStatus(`上传失败: ${error.message}`, 'error');
      hideUploadProgress(2000);
      alert(`上传失败: ${error.message}`);
    }
  }

  $('file-tail-btn').addEventListener('click', () => tailFile().catch((e) => alert(e.message)));
  $('file-download-btn').addEventListener('click', () => downloadFile(state.selectedFile));
  $('file-delete-btn').addEventListener('click', () => deleteFile(state.selectedFile, false));

  $('file-upload').addEventListener('change', async (event) => {
    await handleUploadFiles(event.target.files);
    event.target.value = '';
  });

  const dropZone = $('file-drop');
  for (const type of ['dragenter', 'dragover']) {
    dropZone.addEventListener(type, (event) => {
      event.preventDefault();
      dropZone.classList.add('dragover');
    });
  }
  for (const type of ['dragleave', 'drop']) {
    dropZone.addEventListener(type, (event) => {
      event.preventDefault();
      dropZone.classList.remove('dragover');
    });
  }
  dropZone.addEventListener('drop', (event) => {
    handleUploadFiles(event.dataTransfer?.files);
  });

  async function loadJobs() {
    const clientId = state.selected?.id;
    if (!clientId) return;
    const data = await api(`/api/clients/${encodeURIComponent(clientId)}/jobs`);
    // 请求期间切了客户端就丢弃，避免把上一台的任务画到当前这台
    if (state.selected?.id !== clientId) return;
    const jobs = data.jobs || [];
    jobsBody.innerHTML = jobs.length
      ? jobs
          .map(
            (job) => `
        <tr>
          <td>${escapeHtml(job.id)}</td>
          <td class="command" title="${escapeHtml(job.command)}">${escapeHtml(job.command)}</td>
          <td class="status-${escapeHtml(job.status)}">${escapeHtml(job.status)}</td>
          <td>${escapeHtml(job.exitCode ?? '-')}</td>
          <td>${escapeHtml(job.startedAt || job.createdAt)}</td>
          <td>${['running', 'disconnected', 'queued'].includes(job.status) ? `<button data-cancel="${escapeHtml(job.id)}" class="ghost">终止</button>` : ''}</td>
        </tr>`,
          )
          .join('')
      : '<tr><td colspan="6" class="muted">暂无任务</td></tr>';
    for (const button of jobsBody.querySelectorAll('[data-cancel]')) {
      button.addEventListener('click', async () => {
        try {
          await api(`/api/jobs/${encodeURIComponent(button.dataset.cancel)}/cancel`, { method: 'POST' });
          await loadJobs();
        } catch (error) {
          alert(error.message);
        }
      });
    }
  }

  async function loadAudit() {
    const clientId = state.selected?.id;
    if (!clientId) return;
    const data = await api('/api/audit?limit=200');
    if (state.selected?.id !== clientId) return;
    const lines = (data.audit || []).filter((item) => !item.clientId || item.clientId === clientId);
    $('audit-output').textContent = lines.map((item) => JSON.stringify(item)).join('\n');
  }

  function formatTime(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function formatBytes(n) {
    const value = Number(n) || 0;
    if (value < 1024) return `${value}B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)}KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)}MB`;
    return `${(value / 1024 / 1024 / 1024).toFixed(1)}GB`;
  }

  async function init() {
    const urlToken = new URLSearchParams(location.search).get('token');
    if (urlToken) {
      history.replaceState(null, '', location.pathname + location.hash);
      await loginWithToken(urlToken);
      return;
    }
    if (!state.token) {
      showLogin();
      return;
    }
    try {
      await api('/api/auth/check');
      showApp();
      await loadClients();
      loadAgentVersions().catch(() => {});
      setInterval(() => loadClients().catch(() => {}), 15000);
      // 代理总览页打开时，连接数每 5 秒刷新一次
      // 代理总览页 5 秒刷新一次；正在测延时的时候跳过，
      // 否则重绘会把「测…」和刚出的结果冲掉（用户看到结果一闪就没）。
      setInterval(() => {
        if (state.view !== 'proxy') return;
        if (state.latencyTesting.size > 0) return;
        loadProxyOverview().catch(() => {});
      }, 5000);
    } catch {
      showLogin();
    }
  }

  init();
})();
