'use strict';

/**
 * Daen的ED 前端逻辑。
 *
 * 设计原则：
 * - 不引入框架和 CDN，断网/内网环境也能正常打开；
 * - 所有用户输入都用 textContent 渲染，避免 XSS；
 * - 页面每 3 秒轮询一次状态，页面隐藏时暂停，减少 NAS 负担。
 */

const APP_BASE = '/app/fn-daen-edgeone-dnspod';

const RESULT_TEXT = {
  never: '从未运行',
  success: '成功',
  partial: '部分失败',
  failed: '失败',
};

const SVC_META = {
  edgeone: {
    label: 'EdgeOne',
    listTitle: '源站组列表',
    empty: '还没有源站组，点击“添加”开始。',
    addTitle: '添加源站组',
    editTitle: '修改源站组',
    columns: ['站点 ID', '源站组', '当前 IPv6', '状态', '操作'],
  },
  dnspod: {
    label: 'DNSPod',
    listTitle: '域名列表',
    empty: '还没有域名，点击“添加”开始。',
    addTitle: '添加域名',
    editTitle: '修改域名',
    columns: ['域名', '当前 IPv6', '状态', '操作'],
  },
};

const state = {
  active: 'edgeone',
  info: null,
  config: { edgeone: null, dnspod: null },
  status: { edgeone: null, dnspod: null },
  editingId: null,
  polling: false,
  pollTimer: null,
  lastHash: '',
  confirmResolver: null,
  openModals: [],
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(APP_BASE + path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });

  let payload = null;
  try {
    payload = await res.json();
  } catch (err) {
    payload = null;
  }

  if (!res.ok || !payload || payload.ok === false) {
    const message = (payload && payload.error && payload.error.message)
      || `请求失败（HTTP ${res.status}）`;
    const error = new Error(message);
    error.status = res.status;
    error.field = payload && payload.error ? payload.error.field : undefined;
    throw error;
  }

  return payload.data;
}

async function apiText(path) {
  const res = await fetch(APP_BASE + path, { cache: 'no-store' });
  if (!res.ok) throw new Error(`请求失败（HTTP ${res.status}）`);
  return res.text();
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function toast(message, type = '', timeout = 3200) {
  const wrap = $('#toastWrap');
  const el = document.createElement('div');
  el.className = `toast ${type}`.trim();
  el.textContent = message;
  wrap.appendChild(el);

  // 最多保留 4 条，避免连续操作时堆满屏幕
  while (wrap.children.length > 4) wrap.removeChild(wrap.firstChild);

  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 180);
  }, timeout);
}

function setBusy(button, busy, busyText) {
  if (!button) return;
  if (busy) {
    button.dataset.label = button.textContent;
    button.disabled = true;
    if (busyText) button.textContent = busyText;
  } else {
    button.disabled = false;
    if (button.dataset.label) {
      button.textContent = button.dataset.label;
      delete button.dataset.label;
    }
  }
}

async function copyText(text) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制', 'success', 1600);
  } catch (err) {
    // 部分旧 WebView 不支持 Clipboard API，退回到 textarea 方案
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand('copy');
      toast('已复制', 'success', 1600);
    } catch (copyErr) {
      toast('复制失败，请手动选择', 'error');
    }
    area.remove();
  }
}

// ---------------------------------------------------------------------------
// 弹窗
// ---------------------------------------------------------------------------

function openModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.hidden = false;
  if (!state.openModals.includes(id)) state.openModals.push(id);
  document.body.classList.add('modal-open');
}

function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.hidden = true;
  state.openModals = state.openModals.filter((item) => item !== id);
  if (state.openModals.length === 0) document.body.classList.remove('modal-open');
}

function closeTopModal() {
  const id = state.openModals[state.openModals.length - 1];
  if (!id) return;
  if (id === 'confirmModal') {
    finishConfirm(false);
    return;
  }
  closeModal(id);
}

function finishConfirm(value) {
  const resolver = state.confirmResolver;
  state.confirmResolver = null;
  closeModal('confirmModal');
  if (resolver) resolver(value);
}

function confirmDialog({ title = '确认', message, confirmText = '确定', danger = true }) {
  return new Promise((resolve) => {
    state.confirmResolver = resolve;
    $('#confirmTitle').textContent = title;
    $('#confirmMessage').textContent = message;
    const ok = $('#confirmOk');
    ok.textContent = confirmText;
    ok.className = `btn ${danger ? 'danger' : 'primary'}`;
    $('#confirmCancel').hidden = false;
    openModal('confirmModal');
    setTimeout(() => ok.focus(), 30);
  });
}

function messageDialog(title, message) {
  return new Promise((resolve) => {
    state.confirmResolver = resolve;
    $('#confirmTitle').textContent = title;
    $('#confirmMessage').textContent = message;
    const ok = $('#confirmOk');
    ok.textContent = '知道了';
    ok.className = 'btn primary';
    $('#confirmCancel').hidden = true;
    openModal('confirmModal');
    setTimeout(() => ok.focus(), 30);
  });
}

// ---------------------------------------------------------------------------
// 数据加载
// ---------------------------------------------------------------------------

async function refreshConfig(svc) {
  state.config[svc] = await api(`/api/${svc}/config`);
  return state.config[svc];
}

async function refreshStatus(svc) {
  state.status[svc] = await api(`/api/${svc}/status`);
  return state.status[svc];
}

async function refreshAll() {
  await Promise.all([
    refreshConfig('edgeone'),
    refreshConfig('dnspod'),
    refreshStatus('edgeone'),
    refreshStatus('dnspod'),
  ]);
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

function render(force = false) {
  const hash = JSON.stringify({
    active: state.active,
    config: state.config,
    status: state.status,
  });
  if (!force && hash === state.lastHash) return;
  state.lastHash = hash;

  const svc = state.active;
  const meta = SVC_META[svc];
  const cfg = state.config[svc];
  const st = state.status[svc];
  const running = Boolean(st && st.running);

  $$('.tab').forEach((tab) => {
    const on = tab.dataset.svc === svc;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', String(on));
  });

  $('#listTitle').textContent = meta.listTitle;
  $('#emptyText').textContent = meta.empty;
  $('#listHint').textContent = running
    ? '任务运行中，列表已锁定；关闭任务后可编辑。'
    : '任务关闭时可以添加、修改、删除。';

  // 表头
  const head = $('#tableHead');
  head.replaceChildren();
  for (const name of meta.columns) {
    const th = document.createElement('th');
    th.textContent = name;
    head.appendChild(th);
  }

  // 表格内容
  const tbody = $('#rowsBody');
  tbody.replaceChildren();
  const targets = cfg ? cfg.targets : [];
  for (const target of targets) {
    tbody.appendChild(buildRow(svc, target, running));
  }
  $('#emptyState').hidden = targets.length > 0;

  // 工具栏
  const addBtn = $('#addBtn');
  addBtn.disabled = running;
  addBtn.title = running ? '请先关闭任务再编辑列表' : '';

  const toggleBtn = $('#toggleBtn');
  toggleBtn.textContent = running ? '关闭' : '启动';
  toggleBtn.className = `btn ${running ? 'stop' : 'primary'}`;

  $('#syncBtn').disabled = Boolean(st && st.inFlight);
  $('#syncBtn').title = st && st.inFlight ? '正在同步中' : '立即执行一轮同步';

  renderStatusBadge(st);
  renderCurrentIp(st);
}

function renderStatusBadge(st) {
  const badge = $('#statusBadge');

  if (!st) {
    badge.className = 'status-badge never';
    badge.textContent = '加载中…';
    badge.title = '';
    return;
  }

  const result = st.lastResult || 'never';
  let text;
  if (st.running) {
    text = result === 'never'
      ? '运行中 · 等待首次执行'
      : `运行中 · ${RESULT_TEXT[result] || result}`;
  } else if (result === 'never') {
    text = '未运行';
  } else {
    text = `上次：${RESULT_TEXT[result] || result}`;
  }

  const time = formatTime(st.lastRunAt);
  if (time) text += ` · ${time}`;

  badge.className = `status-badge ${result}${st.running ? ' running' : ''}`;
  badge.textContent = text;
  badge.title = st.lastMessage || '';
}

function renderCurrentIp(st) {
  const el = $('#currentIp');
  el.textContent = (st && st.lastIpv6) || '—';
  el.dataset.ip = (st && st.lastIpv6) || '';
  el.title = st && st.lastIpv6Source
    ? `来源：${st.lastIpv6Source}，点击复制`
    : '尚未获取 IPv6';
}

function buildRow(svc, target, running) {
  const tr = document.createElement('tr');

  const addCell = (text, className = '', label = '') => {
    const td = document.createElement('td');
    td.textContent = text;
    if (className) td.className = className;
    // 手机窄屏会把表格变成卡片，用 data-label 显示字段名
    if (label) td.dataset.label = label;
    tr.appendChild(td);
    return td;
  };

  if (svc === 'edgeone') {
    addCell(target.zoneId, 'mono', '站点 ID');
    addCell(target.groupNames.join(', '), 'mono', '源站组');
  } else {
    addCell(target.domain, 'mono', '域名');
  }

  // 当前 IPv6：显示该行最近一次成功写入的值，失败时不会假装已更新
  const ipCell = addCell(target.lastIpv6 || '—', 'cell-ip', '当前 IPv6');
  ipCell.dataset.ip = target.lastIpv6 || '';
  ipCell.title = target.lastIpv6 ? '点击复制' : '尚未成功同步';

  // 状态 + 时间
  const statusTd = document.createElement('td');
  statusTd.dataset.label = '状态';
  const wrap = document.createElement('div');

  const badge = document.createElement('span');
  const status = target.lastStatus || 'never';
  badge.className = `row-status ${status}`;
  badge.textContent = RESULT_TEXT[status] || status;
  wrap.appendChild(badge);

  const time = formatTime(target.lastSyncAt);
  if (time) {
    const timeEl = document.createElement('span');
    timeEl.className = 'status-time';
    timeEl.textContent = time;
    wrap.appendChild(timeEl);
  }

  if (target.lastError) wrap.title = target.lastError;
  statusTd.appendChild(wrap);
  tr.appendChild(statusTd);

  // 操作
  const actions = document.createElement('td');
  actions.className = 'cell-actions';
  actions.dataset.label = '操作';

  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'btn small';
  edit.textContent = '修改';
  edit.dataset.action = 'edit';
  edit.dataset.id = target.id;
  edit.disabled = running;
  edit.title = running ? '请先关闭任务' : '';

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'btn small';
  del.textContent = '删除';
  del.dataset.action = 'delete';
  del.dataset.id = target.id;
  del.disabled = running;
  del.title = running ? '请先关闭任务' : '';

  actions.append(edit, del);
  tr.appendChild(actions);

  return tr;
}

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------

function fillServiceOptions() {
  const select = $('#onlineService');
  select.replaceChildren();

  const services = state.info ? state.info.onlineServices : [];
  for (const service of services) {
    const option = document.createElement('option');
    option.value = service.id;
    option.textContent = service.label;
    option.title = service.url;
    select.appendChild(option);
  }
}

function buildNicOptions(selected) {
  const select = $('#nicName');
  select.replaceChildren();

  const nics = state.info ? state.info.nics : [];
  const known = new Set(nics.map((nic) => nic.name));

  // 配置里保存的网卡可能已经不存在（换机器/改名），仍保留一项让用户能看到
  if (selected && !known.has(selected)) {
    const option = document.createElement('option');
    option.value = selected;
    option.textContent = `${selected}（当前配置，可能已不存在）`;
    select.appendChild(option);
  }

  if (nics.length === 0) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = '未检测到可用网卡';
    select.appendChild(option);
  }

  for (const nic of nics) {
    const option = document.createElement('option');
    option.value = nic.name;
    option.textContent = nic.addresses.length > 0
      ? `${nic.name}（${nic.addresses.length} 个 IPv6）`
      : `${nic.name}（无全局 IPv6）`;
    select.appendChild(option);
  }

  select.value = selected || '';
}

function toggleIpv6Blocks() {
  const source = $('#ipv6Source').value;
  $('#onlineBlock').hidden = source !== 'online';
  $('#nicBlock').hidden = source !== 'nic';

  const selected = $('#onlineService').selectedOptions[0];
  $('#onlineServiceHint').textContent = selected
    ? `请求地址：${selected.title || ''}`
    : '';
}

function clearTestResults() {
  for (const id of ['testConnResult', 'testIpv6Result']) {
    const el = document.getElementById(id);
    el.textContent = '';
    el.className = 'test-result';
  }
}

function openSettings() {
  const svc = state.active;
  const cfg = state.config[svc];
  if (!cfg) return;

  const settings = cfg.settings;
  $('#settingsTitle').textContent = `${SVC_META[svc].label} 设置`;

  $$('.cred-block').forEach((block) => {
    block.hidden = block.dataset.cred !== svc;
  });

  if (svc === 'edgeone') {
    $('#secretId').value = settings.secretId || '';
    $('#secretKey').value = settings.secretKey || '';
  } else {
    $('#apiId').value = settings.apiId || '';
    $('#apiToken').value = settings.apiToken || '';
  }

  $('#intervalValue').value = settings.intervalValue;
  $('#intervalUnit').value = settings.intervalUnit;
  $('#ipv6Source').value = settings.ipv6Source;
  $('#onlineService').value = settings.onlineService;
  buildNicOptions(settings.nicName);
  toggleIpv6Blocks();
  clearTestResults();
  $('#settingsError').hidden = true;

  openModal('settingsModal');
  setTimeout(() => {
    const first = svc === 'edgeone' ? $('#secretId') : $('#apiId');
    if (first) first.focus();
  }, 40);
}

async function testConnection() {
  const svc = state.active;
  const btn = $('#testConnBtn');
  const out = $('#testConnResult');

  const payload = svc === 'edgeone'
    ? { secretId: $('#secretId').value.trim(), secretKey: $('#secretKey').value.trim() }
    : { apiId: $('#apiId').value.trim(), apiToken: $('#apiToken').value.trim() };

  setBusy(btn, true, '测试中…');
  out.textContent = '';
  out.className = 'test-result';

  try {
    const data = await api(`/api/${svc}/test-connection`, { method: 'POST', body: payload });
    out.textContent = data.message;
    out.className = `test-result ${data.success ? 'ok' : 'bad'}`;
  } catch (err) {
    out.textContent = err.message;
    out.className = 'test-result bad';
  } finally {
    setBusy(btn, false);
  }
}

async function testIpv6() {
  const svc = state.active;
  const btn = $('#testIpv6Btn');
  const out = $('#testIpv6Result');

  const payload = {
    ipv6Source: $('#ipv6Source').value,
    onlineService: $('#onlineService').value,
    nicName: $('#nicName').value,
  };

  setBusy(btn, true, '获取中…');
  out.textContent = '';
  out.className = 'test-result';

  try {
    const data = await api(`/api/${svc}/test-ipv6`, { method: 'POST', body: payload });
    if (data.success) {
      const bySelection = data.selection && data.selection !== 'sorted';
      const extra = data.candidates && data.candidates.length > 1
        ? `（该网卡共 ${data.candidates.length} 个候选，${bySelection ? '已按可用性与系统实际出口选择' : '默认使用第一个'}）`
        : '';
      const sourceNote = data.source && data.source.startsWith('online') && data.localAddress
        ? `，本机源地址：${data.localAddress}`
        : '';
      out.textContent = `${data.ip} · 来源：${data.source}${sourceNote} ${extra}`;
      out.className = 'test-result ok';
    } else {
      out.textContent = data.message;
      out.className = 'test-result bad';
    }
  } catch (err) {
    out.textContent = err.message;
    out.className = 'test-result bad';
  } finally {
    setBusy(btn, false);
  }
}

async function saveSettings(event) {
  event.preventDefault();

  const svc = state.active;
  const errorEl = $('#settingsError');
  const btn = $('#saveSettingsBtn');

  errorEl.hidden = true;

  const settings = {
    intervalValue: Number($('#intervalValue').value),
    intervalUnit: $('#intervalUnit').value,
    ipv6Source: $('#ipv6Source').value,
    onlineService: $('#onlineService').value,
    nicName: $('#nicName').value,
  };

  if (svc === 'edgeone') {
    settings.secretId = $('#secretId').value.trim();
    settings.secretKey = $('#secretKey').value.trim();
  } else {
    settings.apiId = $('#apiId').value.trim();
    settings.apiToken = $('#apiToken').value.trim();
  }

  // 前端先做一轮基础校验，减少无意义的请求
  const problems = [];
  if (!Number.isInteger(settings.intervalValue) || settings.intervalValue < 1) {
    problems.push('同步周期必须是大于 0 的整数');
  }
  if (settings.intervalUnit === 'hour' && settings.intervalValue > 24) {
    problems.push('按小时计时最多 24 小时');
  }
  if (settings.ipv6Source === 'nic' && !settings.nicName) {
    problems.push('选择“网卡”时必须指定网卡');
  }
  if (svc === 'edgeone') {
    if (!settings.secretId) problems.push('请填写 SecretId');
    if (!settings.secretKey) problems.push('请填写 SecretKey');
  } else {
    if (!settings.apiId) problems.push('请填写 API ID');
    if (!settings.apiToken) problems.push('请填写 API Token');
  }

  if (problems.length > 0) {
    errorEl.textContent = problems.join('\n');
    errorEl.hidden = false;
    return;
  }

  setBusy(btn, true, '保存中…');

  try {
    const data = await api(`/api/${svc}/settings`, { method: 'PUT', body: { settings } });
    state.config[svc].settings = data.settings;
    await refreshStatus(svc);
    closeModal('settingsModal');
    render(true);
    toast('设置已保存', 'success');
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
  } finally {
    setBusy(btn, false);
  }
}

// ---------------------------------------------------------------------------
// 列表增删改
// ---------------------------------------------------------------------------

function openTargetModal(target) {
  const svc = state.active;
  const meta = SVC_META[svc];

  state.editingId = target ? target.id : null;
  $('#targetTitle').textContent = target ? meta.editTitle : meta.addTitle;

  $$('#targetForm [data-target]').forEach((block) => {
    block.hidden = block.dataset.target !== svc;
  });

  if (svc === 'edgeone') {
    $('#zoneId').value = target ? target.zoneId : '';
    $('#groupNames').value = target ? target.groupNames.join(',') : '';
  } else {
    $('#domain').value = target ? target.domain : '';
  }

  $('#targetError').hidden = true;
  openModal('targetModal');

  setTimeout(() => {
    const first = svc === 'edgeone' ? $('#zoneId') : $('#domain');
    if (first) first.focus();
  }, 40);
}

async function saveTarget(event) {
  event.preventDefault();

  const svc = state.active;
  const errorEl = $('#targetError');
  const btn = $('#saveTargetBtn');
  const editingId = state.editingId;

  errorEl.hidden = true;

  const payload = svc === 'edgeone'
    ? { zoneId: $('#zoneId').value.trim(), groupNames: $('#groupNames').value.trim() }
    : { domain: $('#domain').value.trim().toLowerCase() };

  const problems = [];
  if (svc === 'edgeone') {
    if (!/^zone-[a-z0-9]+$/.test(payload.zoneId)) {
      problems.push('站点 ID 格式应为 zone-xxxxxxxx');
    }
    const names = payload.groupNames.split(/[,，]/).map((n) => n.trim()).filter(Boolean);
    if (names.length === 0) problems.push('请至少填写一个源站组名称');
    if (names.some((n) => !/^[A-Za-z0-9_-]{1,200}$/.test(n))) {
      problems.push('源站组名称只允许字母、数字、下划线、短横线');
    }
  } else {
    if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(payload.domain)) {
      problems.push('域名格式不正确，例如 test.daeny.cn');
    }
  }

  if (problems.length > 0) {
    errorEl.textContent = problems.join('\n');
    errorEl.hidden = false;
    return;
  }

  setBusy(btn, true, '保存中…');

  try {
    if (editingId) {
      await api(`/api/${svc}/targets/${encodeURIComponent(editingId)}`, {
        method: 'PUT',
        body: payload,
      });
    } else {
      await api(`/api/${svc}/targets`, { method: 'POST', body: payload });
    }

    await refreshConfig(svc);
    closeModal('targetModal');
    render(true);
    toast(editingId ? '已修改' : '已添加', 'success');
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
  } finally {
    setBusy(btn, false);
  }
}

async function deleteTarget(target) {
  const svc = state.active;
  const label = svc === 'edgeone'
    ? `${target.zoneId} / ${target.groupNames.join(',')}`
    : target.domain;

  const ok = await confirmDialog({
    title: '删除确认',
    message: `确定删除「${label}」吗？\n删除后不会影响云端已经写入的记录。`,
    confirmText: '删除',
  });
  if (!ok) return;

  try {
    await api(`/api/${svc}/targets/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
    await refreshConfig(svc);
    render(true);
    toast('已删除', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------------------------------------------------------------------------
// 启停 / 同步 / 日志
// ---------------------------------------------------------------------------

async function toggleTask() {
  const svc = state.active;
  const st = state.status[svc];
  const running = Boolean(st && st.running);
  const btn = $('#toggleBtn');

  if (running) {
    const ok = await confirmDialog({
      title: '关闭任务',
      message: '关闭后将停止自动同步，确定继续吗？',
      confirmText: '关闭',
      danger: false,
    });
    if (!ok) return;
  }

  // 这里不用 setBusy：render() 会按最新 running 状态重设按钮文案，
  // 用 setBusy 保存的旧文案反而会把“关闭”还原成“启动”。
  btn.disabled = true;
  btn.textContent = running ? '关闭中…' : '启动中…';

  try {
    await api(`/api/${svc}/${running ? 'stop' : 'start'}`, { method: 'POST' });
    await refreshStatus(svc);
    render(true);
    toast(running ? '任务已关闭' : '任务已启动', 'success');
  } catch (err) {
    // 启动前校验失败通常包含多条原因，用弹窗完整展示
    if (!running && err.status === 400) {
      await messageDialog('无法启动', err.message);
    } else {
      toast(err.message, 'error');
    }
  } finally {
    btn.disabled = false;
    // 按钮文案由 render 根据最新 running 状态重设
    render(true);
  }
}

async function syncNow() {
  const svc = state.active;
  const btn = $('#syncBtn');

  setBusy(btn, true, '同步中…');

  try {
    const data = await api(`/api/${svc}/sync-now`, { method: 'POST' });
    const summary = data.summary || {};
    await Promise.all([refreshConfig(svc), refreshStatus(svc)]);
    render(true);
    toast(
      `同步完成：${summary.message || RESULT_TEXT[summary.result] || ''}`,
      summary.result === 'success' ? 'success' : 'error',
      4200,
    );
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    setBusy(btn, false);
    render(true);
  }
}

async function openLogs() {
  const svc = state.active;
  $('#logsTitle').textContent = `${SVC_META[svc].label} 日志`;
  $('#logContent').textContent = '加载中…';
  openModal('logsModal');
  await refreshLogs();
}

async function refreshLogs() {
  const svc = state.active;
  try {
    const text = await apiText(`/api/${svc}/logs?lines=500`);
    const pre = $('#logContent');
    pre.textContent = text || '（暂无日志）';
    pre.scrollTop = pre.scrollHeight;
  } catch (err) {
    $('#logContent').textContent = `读取日志失败：${err.message}`;
  }
}

async function clearLogs() {
  const svc = state.active;
  const ok = await confirmDialog({
    title: '清空日志',
    message: '确定清空当前功能的全部日志吗？此操作不可恢复。',
    confirmText: '清空',
  });
  if (!ok) return;

  try {
    await api(`/api/${svc}/logs/clear`, { method: 'POST' });
    toast('日志已清空', 'success');
    await refreshLogs();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------------------------------------------------------------------------
// 轮询
// ---------------------------------------------------------------------------

async function pollStatuses() {
  if (state.polling || document.hidden) return;
  state.polling = true;

  try {
    const previous = {
      edgeone: state.status.edgeone,
      dnspod: state.status.dnspod,
    };

    const [edgeoneStatus, dnspodStatus] = await Promise.all([
      refreshStatus('edgeone'),
      refreshStatus('dnspod'),
    ]);
    state.status.edgeone = edgeoneStatus;
    state.status.dnspod = dnspodStatus;

    // 后台定时任务执行完后 lastRunAt 会变化，此时再把列表里的行级状态刷新出来。
    // 平时只拉 status，避免每 3 秒都传输配置和密钥。
    const runChanged = (svc) => previous[svc]
      && previous[svc].lastRunAt !== state.status[svc].lastRunAt;

    const reloads = [];
    if (runChanged('edgeone')) reloads.push(refreshConfig('edgeone'));
    if (runChanged('dnspod')) reloads.push(refreshConfig('dnspod'));
    if (reloads.length > 0) await Promise.all(reloads);

    render();
  } catch (err) {
    // 轮询失败保持安静，避免网络抖动时不断弹提示
  } finally {
    state.polling = false;
  }
}

function startPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(pollStatuses, 3000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) pollStatuses();
  });
}

// ---------------------------------------------------------------------------
// 事件绑定
// ---------------------------------------------------------------------------

function bindEvents() {
  // 选项卡
  $$('.tab').forEach((tab) => {
    tab.addEventListener('click', async () => {
      const svc = tab.dataset.svc;
      if (svc === state.active) return;
      state.active = svc;

      if (!state.config[svc]) {
        try {
          await Promise.all([refreshConfig(svc), refreshStatus(svc)]);
        } catch (err) {
          toast(err.message, 'error');
        }
      }
      render(true);
    });
  });

  // 工具栏
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#toggleBtn').addEventListener('click', toggleTask);
  $('#syncBtn').addEventListener('click', syncNow);
  $('#logsBtn').addEventListener('click', openLogs);
  $('#addBtn').addEventListener('click', () => openTargetModal(null));

  // 表格操作（事件委托，列表重绘后不需要重新绑定）
  $('#rowsBody').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (button) {
      const cfg = state.config[state.active];
      const target = cfg ? cfg.targets.find((item) => item.id === button.dataset.id) : null;
      if (!target) return;

      if (button.dataset.action === 'edit') openTargetModal(target);
      if (button.dataset.action === 'delete') deleteTarget(target);
      return;
    }

    const ipCell = event.target.closest('[data-ip]');
    if (ipCell && ipCell.dataset.ip) copyText(ipCell.dataset.ip);
  });

  // 弹窗关闭 / 背景点击 / ESC
  document.addEventListener('click', (event) => {
    const closer = event.target.closest('[data-close]');
    if (closer) closeModal(closer.dataset.close);
  });

  $$('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (event) => {
      if (event.target !== backdrop) return;
      if (backdrop.id === 'confirmModal') finishConfirm(false);
      else closeModal(backdrop.id);
    });
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeTopModal();
  });

  // 确认弹窗
  $('#confirmOk').addEventListener('click', () => finishConfirm(true));
  $('#confirmCancel').addEventListener('click', () => finishConfirm(false));

  // 设置弹窗
  $('#settingsForm').addEventListener('submit', saveSettings);
  $('#testConnBtn').addEventListener('click', testConnection);
  $('#testIpv6Btn').addEventListener('click', testIpv6);
  $('#ipv6Source').addEventListener('change', toggleIpv6Blocks);
  $('#onlineService').addEventListener('change', toggleIpv6Blocks);

  // 列表弹窗
  $('#targetForm').addEventListener('submit', saveTarget);

  // 日志弹窗
  $('#refreshLogBtn').addEventListener('click', refreshLogs);
  $('#clearLogBtn').addEventListener('click', clearLogs);
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

async function init() {
  bindEvents();

  try {
    state.info = await api('/api/system/info');
    $('#appVersion').textContent = `v${state.info.version}`;
    $('#nodeInfo').textContent = `Node ${state.info.node}`;

    fillServiceOptions();
    await refreshAll();
    render(true);
    startPolling();
  } catch (err) {
    toast(`初始化失败：${err.message}`, 'error', 6000);
  }
}

init();
