'use strict';

const $ = id => document.getElementById(id);

const state = {
  cfg: null,
  status: {
    running: false,
    paused: false,
    state: 'stopped',
    pid: null,
    startedAt: null,
    enabledCount: 0,
    totalCount: 0,
    tunnelStates: {},
    log: [],
    logSeq: 0,
  },
  page: 'home',
  filter: 'all',
  logLines: [],
  logFilter: '',
  logReady: false,
  lastLogSeq: 0,
  busy: false,
  togglingIds: new Set(),
  qaManualRemote: false,
  editingId: null,
  confirmResolver: null,
};

const SVG = {
  copy: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  check: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  edit: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4.2L18.7 9.5a2.1 2.1 0 0 0-3-3L5.2 17 4 20Z" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round"/></svg>',
  trash: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7h15M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2M7 7l.8 11.5a1.8 1.8 0 0 0 1.8 1.7h4.8a1.8 1.8 0 0 0 1.8-1.7L17 7" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  empty: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h10M13 3l4 4-4 4M17 17H7M11 13l-4 4 4 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

// ---------- 通知与通用辅助 ----------
let toastTimer = null;
function toast(message) {
  if (!message) return;
  const node = $('toast');
  node.textContent = message;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 2800);
}

function getPortOffset() {
  const val = state.cfg ? Number(state.cfg.portOffset) : 10000;
  return Number.isInteger(val) ? val : 10000;
}

function calcAutoRemotePort(localPort) {
  const port = Number(localPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return '';
  const target = port + getPortOffset();
  if (target < 1 || target > 65535) return '';
  return String(target);
}

function formatOffsetLabel() {
  const offset = getPortOffset();
  const sign = offset >= 0 ? `+${offset}` : String(offset);
  const sample = 8080 + offset;
  if (sample >= 1 && sample <= 65535) {
    return `自动偏移：本地端口 ${sign}（例如 8080 → ${sample}）`;
  }
  return `自动偏移：本地端口 ${sign}`;
}

function getPublicAddress(tunnel) {
  const server = (state.cfg && state.cfg.serverAddr) || '未配置服务器';
  if (tunnel.type === 'http' || tunnel.type === 'https') {
    const first = (tunnel.customDomains || [])[0];
    return first ? `${tunnel.type}://${first}` : '未设置域名';
  }
  return `${server}:${tunnel.remotePort || 0}`;
}

function getCopyableAddress(tunnel) {
  if (tunnel.type === 'http' || tunnel.type === 'https') {
    const first = (tunnel.customDomains || [])[0];
    return first ? `${tunnel.type}://${first}` : '';
  }
  const server = state.cfg && state.cfg.serverAddr;
  return server ? `${server}:${tunnel.remotePort}` : String(tunnel.remotePort || '');
}

// ---------- 窗口控制与页面切换 ----------
$('wc-min').addEventListener('click', () => api.min());
$('wc-max').addEventListener('click', () => api.max());
$('wc-close').addEventListener('click', () => api.close());

const navItems = [...document.querySelectorAll('.nav-item')];
function activatePage(page) {
  state.page = page;
  navItems.forEach(btn => {
    const active = btn.dataset.page === page;
    btn.classList.toggle('active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  document.querySelectorAll('.page').forEach(section => {
    section.classList.toggle('active', section.id === `page-${page}`);
  });
  if (page === 'home') renderHome();
  if (page === 'logs') renderLogs();
  if (page === 'settings') {
    // 切入设置页时重新拉取最新配置，确保在关闭弹窗里勾选的“记住选择”即时回显。
    api.getCfg().then(cfg => {
      if (cfg) state.cfg = cfg;
      renderSettings();
    }).catch(() => renderSettings());
  }
}

navItems.forEach(btn => btn.addEventListener('click', () => activatePage(btn.dataset.page)));
$('topbar-server-btn').addEventListener('click', () => activatePage('settings'));

// 分段筛选器（仅作用于映射中心的筛选按钮，不干扰设置页分段控件）
document.querySelectorAll('.seg-btn[data-filter]').forEach(btn => {
  btn.addEventListener('click', () => {
    state.filter = btn.dataset.filter;
    document.querySelectorAll('.seg-btn[data-filter]').forEach(item => {
      const active = item.dataset.filter === state.filter;
      item.classList.toggle('active', active);
      item.setAttribute('aria-selected', String(active));
    });
    renderTunnelList();
  });
});

// ---------- 顶栏与全局状态渲染 ----------
function renderChrome() {
  if (!state.cfg) return;
  const st = state.status;
  const tunnels = state.cfg.tunnels || [];
  const enabledCount = tunnels.filter(item => item.enabled).length;
  const activeCount = st.running ? enabledCount : 0;

  $('nav-tunnel-badge').textContent = `${activeCount}/${tunnels.length}`;
  $('nav-log-dot').classList.toggle('running', Boolean(st.running));

  const dot = $('topbar-status-dot');
  dot.className = 'status-dot';
  if (st.running) {
    dot.classList.add('running');
    $('topbar-status-text').textContent = `运行中 · ${enabledCount} 条`;
  } else if (st.paused && enabledCount > 0) {
    dot.classList.add('paused');
    $('topbar-status-text').textContent = `已暂停 · ${enabledCount} 条`;
  } else {
    $('topbar-status-text').textContent = '已待命';
  }

  $('topbar-server-addr').textContent = state.cfg.serverAddr
    ? `${state.cfg.serverAddr}`
    : '未配置服务器';
}

function renderHomeHeader() {
  if (!state.cfg) return;
  const st = state.status;
  const enabledCount = (state.cfg.tunnels || []).filter(item => item.enabled).length;
  const missingServer = !state.cfg.serverAddr;

  const pauseBtn = $('btn-pause-all');
  const resumeBtn = $('btn-resume-all');
  const banner = $('home-banner');
  const subtitle = $('home-subtitle');

  if (st.running) {
    banner.hidden = true;
    pauseBtn.hidden = false;
    resumeBtn.hidden = true;
  } else if (st.paused && enabledCount > 0) {
    subtitle.textContent = `已暂停全部映射（保留 ${enabledCount} 条勾选，可点右侧一键恢复或单独拨开某条）`;
    banner.hidden = false;
    pauseBtn.hidden = true;
    resumeBtn.hidden = false;
    $('btn-resume-label').textContent = `恢复运行 (${enabledCount})`;
  } else {
    banner.hidden = !missingServer;
    if (missingServer) subtitle.textContent = '尚未填写服务器地址，请先前往顶部“设置”完成配置。';
    pauseBtn.hidden = true;
    resumeBtn.hidden = enabledCount === 0;
    if (enabledCount > 0) $('btn-resume-label').textContent = `启动运行 (${enabledCount})`;
  }

  $('qa-offset-hint').textContent = formatOffsetLabel();
}

// 计算单条映射的健康度胶囊文案与样式
function resolveTunnelHealth(tunnel) {
  const st = state.status;
  if (!tunnel.enabled) {
    return { cls: 'off', text: '已关闭', err: '' };
  }
  if (st.paused || !st.running) {
    return { cls: 'paused', text: st.paused ? '已暂停' : '待启动', err: '' };
  }
  const health = (st.tunnelStates && st.tunnelStates[tunnel.id]) || null;
  if (!health || health.proxyStatus === 'connecting') {
    return { cls: 'connecting', text: '连接中...', err: '' };
  }
  if (health.proxyStatus === 'running') {
    if (tunnel.type === 'udp' || health.localListening === null) {
      return { cls: 'ok', text: '通道在线', err: '' };
    }
    if (health.localListening === true) {
      return { cls: 'ok', text: '通道在线 · 本地已就绪', err: '' };
    }
    return { cls: 'warn', text: '通道在线 · 本地未监听', err: '' };
  }
  if (health.proxyStatus === 'start error' || health.proxyErr) {
    return { cls: 'err', text: '启动失败', err: health.proxyErr || '服务端拒绝或端口不可用' };
  }
  if (health.proxyStatus === 'closed') {
    return { cls: 'off', text: '已断开', err: health.proxyErr || '' };
  }
  return { cls: 'connecting', text: health.proxyStatus || '同步中...', err: health.proxyErr || '' };
}

function renderTunnelList() {
  if (!state.cfg) return;
  const list = $('tunnel-list');
  const all = state.cfg.tunnels || [];
  const activeCount = state.status.running ? all.filter(item => item.enabled).length : 0;
  $('list-summary').textContent = `${activeCount} / ${all.length} 运行中`;

  const visible = all.filter(item => {
    const isRunningItem = Boolean(item.enabled && state.status.running);
    if (state.filter === 'on') return isRunningItem;
    if (state.filter === 'off') return !isRunningItem;
    return true;
  });

  list.replaceChildren();
  if (!visible.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const msg = all.length === 0
      ? '还没有端口映射，在上方输入本地端口（例如 8080）添加后，按需拨动开关开启。'
      : '当前筛选条件下没有映射规则。';
    empty.innerHTML = `${SVG.empty}<p></p>`;
    empty.querySelector('p').textContent = msg;
    list.appendChild(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  const isStandby = !state.status.running;

  visible.forEach(tunnel => {
    const health = resolveTunnelHealth(tunnel);
    const row = document.createElement('div');
    row.className = `tunnel-row${tunnel.enabled ? '' : ' is-disabled'}`;

    const info = document.createElement('div');
    info.className = 'tunnel-info';

    const headline = document.createElement('div');
    headline.className = 'tunnel-headline';

    const title = document.createElement('span');
    title.className = 'tunnel-title';
    title.textContent = tunnel.name;
    title.title = tunnel.name;

    const proto = document.createElement('span');
    proto.className = 'proto-tag';
    proto.textContent = tunnel.type;

    const pill = document.createElement('span');
    pill.className = `health-pill ${health.cls}`;
    pill.innerHTML = '<span class="pill-dot" aria-hidden="true"></span>';
    pill.append(document.createTextNode(health.text));

    headline.append(title, proto, pill);

    const route = document.createElement('div');
    route.className = 'tunnel-route mono';
    const localSpan = document.createElement('span');
    localSpan.className = 'route-endpoint';
    localSpan.textContent = `${tunnel.localIP || '127.0.0.1'}:${tunnel.localPort}`;
    const arrowSpan = document.createElement('span');
    arrowSpan.className = 'route-arrow';
    arrowSpan.textContent = '→';
    const pubBtn = document.createElement('button');
    pubBtn.type = 'button';
    pubBtn.className = 'route-public-btn mono';
    pubBtn.title = '点击复制公网访问地址';
    pubBtn.textContent = getPublicAddress(tunnel);
    const triggerCopy = async copyIconBtn => {
      const text = getCopyableAddress(tunnel);
      if (!text) {
        toast('暂无可复制的公网地址');
        return;
      }
      await api.copyText(text);
      if (copyIconBtn) {
        copyIconBtn.classList.add('copied');
        copyIconBtn.innerHTML = SVG.check;
        setTimeout(() => {
          copyIconBtn.classList.remove('copied');
          copyIconBtn.innerHTML = SVG.copy;
        }, 1200);
      }
      toast(`已复制 ${text}`);
    };
    route.append(localSpan, arrowSpan, pubBtn);

    info.append(headline, route);

    if (health.err) {
      const errNode = document.createElement('div');
      errNode.className = 'tunnel-error-line';
      errNode.textContent = `错误：${health.err}`;
      info.appendChild(errNode);
    }

    const actions = document.createElement('div');
    actions.className = 'tunnel-actions';

    const iconGroup = document.createElement('div');
    iconGroup.className = 'row-icon-group';

    // 复制公网地址
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'row-icon-btn';
    copyBtn.title = '复制公网访问地址';
    copyBtn.setAttribute('aria-label', `复制 ${tunnel.name} 的公网访问地址`);
    copyBtn.innerHTML = SVG.copy;
    copyBtn.addEventListener('click', () => void triggerCopy(copyBtn));
    pubBtn.addEventListener('click', () => void triggerCopy(copyBtn));

    // 编辑映射
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'row-icon-btn';
    editBtn.title = '编辑映射';
    editBtn.setAttribute('aria-label', `编辑 ${tunnel.name}`);
    editBtn.innerHTML = SVG.edit;
    editBtn.addEventListener('click', () => openEditModal(tunnel));

    // 删除映射
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'row-icon-btn danger';
    delBtn.title = '删除映射';
    delBtn.setAttribute('aria-label', `删除 ${tunnel.name}`);
    delBtn.innerHTML = SVG.trash;
    delBtn.addEventListener('click', () => handleDeleteTunnel(tunnel));

    iconGroup.append(copyBtn, editBtn, delBtn);

    // 单条独立 Apple Switch 开关（未运行时滑块左置，点击仅开启此条）
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'apple-switch';
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', String(Boolean(tunnel.enabled && state.status.running)));
    sw.setAttribute('aria-label', `${tunnel.enabled && state.status.running ? '关闭' : '开启'}映射 ${tunnel.name}`);
    sw.title = isStandby && tunnel.enabled
      ? '当前未启动，点击仅开启此条或点顶部按钮恢复全部'
      : (tunnel.enabled && state.status.running ? '点击关闭此条映射' : '点击开启此条映射');
    sw.disabled = state.togglingIds.has(tunnel.id);
    sw.innerHTML = '<span class="switch-knob"></span>';
    sw.addEventListener('click', () => handleToggleTunnel(tunnel));

    actions.append(iconGroup, sw);
    row.append(info, actions);
    fragment.appendChild(row);
  });

  list.appendChild(fragment);
}

function renderHome() {
  renderChrome();
  renderHomeHeader();
  renderTunnelList();
}

// ---------- 快捷添加栏逻辑 ----------
function syncQuickAddTypeUI() {
  const type = $('qa-type').value;
  const isHttp = type === 'http' || type === 'https';
  $('qa-remote-port-wrap').hidden = isHttp;
  $('qa-domain-wrap').hidden = !isHttp;
}

$('qa-type').addEventListener('change', syncQuickAddTypeUI);

$('qa-local-port').addEventListener('input', () => {
  if (state.qaManualRemote) return;
  $('qa-remote-port').value = calcAutoRemotePort($('qa-local-port').value);
});

$('qa-remote-port').addEventListener('input', () => {
  state.qaManualRemote = $('qa-remote-port').value.trim() !== '';
});

$('btn-toggle-local-ip').addEventListener('click', () => {
  const box = $('qa-local-ip-box');
  box.hidden = !box.hidden;
  if (!box.hidden) $('qa-local-ip').focus();
});

$('qa-local-ip').addEventListener('input', () => {
  $('qa-local-ip-display').textContent = $('qa-local-ip').value.trim() || '127.0.0.1';
});

$('quick-add-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (state.busy) return;
  const type = $('qa-type').value;
  const localIP = $('qa-local-ip').value.trim() || '127.0.0.1';
  const localPort = Number($('qa-local-port').value);
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    toast('请输入有效的本地端口（1 ~ 65535）');
    $('qa-local-port').focus();
    return;
  }

  let remotePort = 0;
  let customDomains = [];
  if (type === 'http' || type === 'https') {
    customDomains = $('qa-domains').value.split(/[,，\s]+/).map(item => item.trim()).filter(Boolean);
    if (!customDomains.length) {
      toast('请填写访问域名');
      $('qa-domains').focus();
      return;
    }
  } else {
    const rawRemote = $('qa-remote-port').value.trim();
    remotePort = rawRemote ? Number(rawRemote) : Number(calcAutoRemotePort(localPort));
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      toast('请输入有效的服务器公网端口（1 ~ 65535）');
      $('qa-remote-port').focus();
      return;
    }
  }

  const name = $('qa-name').value.trim()
    || (type === 'http' || type === 'https' ? `${type}-${localPort}` : `${type}-${localPort}→${remotePort}`);

  state.busy = true;
  $('btn-quick-add').disabled = true;
  try {
    const res = await api.upsertTunnel(
      { name, type, localIP, localPort, remotePort, customDomains },
      { isNew: true, autoEnable: false },
    );
    if (!res || !res.ok) {
      toast((res && res.msg) || '新增映射失败');
      return;
    }
    state.cfg = res.cfg;
    if (res.status) applyStatus(res.status);
    $('qa-local-port').value = '';
    $('qa-remote-port').value = '';
    $('qa-domains').value = '';
    $('qa-name').value = '';
    state.qaManualRemote = false;
    renderHome();

    toast(`已添加「${name}」，拨动开关即可手动开启`);
  } catch (error) {
    toast(`新增映射失败：${error.message}`);
  } finally {
    state.busy = false;
    $('btn-quick-add').disabled = false;
  }
});

// ---------- 单条开关、删除、暂停/恢复 ----------
async function handleToggleTunnel(tunnel) {
  if (state.togglingIds.has(tunnel.id)) return;
  const isStandby = !state.status.running;
  // 全局未运行时点击任意开关，均视为手动仅开启此条；运行中则正常切换开/关。
  const nextEnabled = isStandby ? true : !tunnel.enabled;

  state.togglingIds.add(tunnel.id);
  renderTunnelList();
  try {
    const res = await api.toggleTunnel(tunnel.id, nextEnabled);
    if (!res || !res.ok) {
      toast((res && res.msg) || '切换状态失败');
      if (res && res.cfg) state.cfg = res.cfg;
      if (res && res.status) applyStatus(res.status);
      renderHome();
      return;
    }
    state.cfg = res.cfg;
    if (res.status) applyStatus(res.status);
    renderHome();

    if (isStandby) {
      toast(`已开启「${tunnel.name}」`);
    } else if (nextEnabled) {
      toast(res.action === 'reloaded' ? `已热开启「${tunnel.name}」（其他映射不断线）` : `已开启「${tunnel.name}」`);
    } else {
      toast(res.action === 'stopped' ? `已关闭「${tunnel.name}」，frpc 已自动停止` : `已关闭「${tunnel.name}」`);
    }
  } catch (error) {
    toast(`切换状态失败：${error.message}`);
  } finally {
    state.togglingIds.delete(tunnel.id);
    renderTunnelList();
  }
}

// 苹果极简确认框（替代浏览器原生 window.confirm）
function askConfirm({ title, desc, okText = '删除' }) {
  return new Promise(resolve => {
    state.confirmResolver = resolve;
    $('confirm-alert-title').textContent = title;
    $('confirm-alert-desc').textContent = desc;
    $('btn-confirm-ok').textContent = okText;
    $('modal-confirm').hidden = false;
    $('btn-confirm-cancel').focus();
  });
}

function finishConfirm(confirmed) {
  $('modal-confirm').hidden = true;
  const resolve = state.confirmResolver;
  state.confirmResolver = null;
  if (resolve) resolve(Boolean(confirmed));
}

$('btn-confirm-cancel').addEventListener('click', () => finishConfirm(false));
$('btn-confirm-ok').addEventListener('click', () => finishConfirm(true));
$('modal-confirm').addEventListener('click', event => {
  if (event.target === $('modal-confirm')) finishConfirm(false);
});

// 苹果极简关闭确认框（替代 Windows 原生消息框）
function openClosePrompt(info = {}) {
  const running = Boolean(info.running);
  const count = Number(info.enabledCount) || 0;
  $('close-alert-desc').textContent = running && count > 0
    ? `当前有 ${count} 条映射正在运行。最小化到托盘可在后台继续穿透，直接退出将停止所有映射。`
    : '最小化到托盘后可从右下角系统托盘随时恢复，或直接退出程序。';
  $('chk-close-remember').checked = false;
  $('modal-close').hidden = false;
  $('btn-close-tray').focus();
}

async function resolveClosePrompt(action) {
  const remember = action !== 'cancel' && $('chk-close-remember').checked;
  $('modal-close').hidden = true;
  try {
    const res = await api.submitCloseAction(action, remember);
    if (res && res.ok && remember && state.cfg && (action === 'tray' || action === 'quit')) {
      state.cfg.closeBehavior = action;
      // 同步更新设置页中的关闭行为分段控件，避免停留在设置页时后续点击保存用旧值覆盖。
      setCloseBehaviorUI(action);
    }
    if (res && !res.ok && res.msg) toast(res.msg);
  } catch (error) {
    toast(`操作失败：${error.message}`);
  }
}

$('btn-close-tray').addEventListener('click', () => void resolveClosePrompt('tray'));
$('btn-close-quit').addEventListener('click', () => void resolveClosePrompt('quit'));
$('btn-close-cancel').addEventListener('click', () => void resolveClosePrompt('cancel'));
$('modal-close').addEventListener('click', event => {
  if (event.target === $('modal-close')) void resolveClosePrompt('cancel');
});

async function handleDeleteTunnel(tunnel) {
  if (state.busy) return;
  const confirmed = await askConfirm({
    title: `删除映射「${tunnel.name}」？`,
    desc: `${tunnel.localIP || '127.0.0.1'}:${tunnel.localPort} → ${getPublicAddress(tunnel)}，删除后不可恢复。`,
    okText: '删除',
  });
  if (!confirmed) return;
  state.busy = true;
  try {
    const res = await api.deleteTunnel(tunnel.id);
    if (!res || !res.ok) {
      toast((res && res.msg) || '删除失败');
      return;
    }
    state.cfg = res.cfg;
    if (res.status) applyStatus(res.status);
    renderHome();
    toast(`已删除「${tunnel.name}」`);
  } catch (error) {
    toast(`删除失败：${error.message}`);
  } finally {
    state.busy = false;
  }
}

$('btn-pause-all').addEventListener('click', async () => {
  if (state.busy) return;
  state.busy = true;
  try {
    const res = await api.pauseAll();
    if (!res || !res.ok) {
      toast((res && res.msg) || '暂停失败');
      return;
    }
    state.cfg = res.cfg;
    if (res.status) applyStatus(res.status);
    renderHome();
    toast('已暂停全部映射（已保留开启清单）');
  } catch (error) {
    toast(`暂停失败：${error.message}`);
  } finally {
    state.busy = false;
  }
});

$('btn-resume-all').addEventListener('click', async () => {
  if (state.busy) return;
  state.busy = true;
  try {
    const res = await api.resumeAll();
    if (!res || !res.ok) {
      toast((res && res.msg) || '启动失败');
      return;
    }
    state.cfg = res.cfg;
    if (res.status) applyStatus(res.status);
    renderHome();
    toast('已恢复运行全部勾选映射');
  } catch (error) {
    toast(`启动失败：${error.message}`);
  } finally {
    state.busy = false;
  }
});

$('btn-refresh').addEventListener('click', async () => {
  if (state.busy) return;
  state.busy = true;
  try {
    await api.pollHealth();
    const st = await api.status();
    applyStatus(st);
    toast('通道与本地端口状态已刷新');
  } catch (error) {
    toast(`刷新状态失败：${error.message}`);
  } finally {
    state.busy = false;
  }
});

// ---------- 编辑弹窗 ----------
function closeModal(id) {
  const node = $(id);
  if (node) node.hidden = true;
}

document.querySelectorAll('[data-close-modal]').forEach(btn => {
  btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
});

['modal-edit', 'modal-batch'].forEach(id => {
  $(id).addEventListener('click', event => {
    if (event.target === $(id)) closeModal(id);
  });
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (!$('modal-close').hidden) {
      void resolveClosePrompt('cancel');
      return;
    }
    if (!$('modal-confirm').hidden) {
      finishConfirm(false);
      return;
    }
    closeModal('modal-edit');
    closeModal('modal-batch');
  }
});

function syncEditTypeUI() {
  const type = $('ed-type').value;
  const isHttp = type === 'http' || type === 'https';
  $('ed-remote-port-wrap').hidden = isHttp;
  $('ed-domain-wrap').hidden = !isHttp;
}

$('ed-type').addEventListener('change', syncEditTypeUI);
$('btn-ed-apply-offset').addEventListener('click', () => {
  const calc = calcAutoRemotePort($('ed-local-port').value);
  if (calc) $('ed-remote-port').value = calc;
  else toast('请先输入有效的本地端口');
});

function openEditModal(tunnel) {
  state.editingId = tunnel.id;
  $('ed-name').value = tunnel.name || '';
  $('ed-type').value = tunnel.type || 'tcp';
  $('ed-local-ip').value = tunnel.localIP || '127.0.0.1';
  $('ed-local-port').value = tunnel.localPort || '';
  $('ed-remote-port').value = tunnel.remotePort || '';
  $('ed-domains').value = (tunnel.customDomains || []).join(', ');
  $('edit-error').hidden = true;
  syncEditTypeUI();
  $('modal-edit').hidden = false;
  $('ed-name').focus();
}

$('edit-form').addEventListener('submit', async event => {
  event.preventDefault();
  const origin = (state.cfg.tunnels || []).find(item => item.id === state.editingId);
  if (!origin) return;

  const type = $('ed-type').value;
  const payload = {
    id: origin.id,
    enabled: origin.enabled,
    name: $('ed-name').value.trim() || origin.name,
    type,
    localIP: $('ed-local-ip').value.trim() || '127.0.0.1',
    localPort: Number($('ed-local-port').value) || 0,
    remotePort: type === 'http' || type === 'https' ? 0 : (Number($('ed-remote-port').value) || 0),
    customDomains: type === 'http' || type === 'https'
      ? $('ed-domains').value.split(/[,，\s]+/).map(item => item.trim()).filter(Boolean)
      : [],
  };

  $('btn-edit-save').disabled = true;
  try {
    const res = await api.upsertTunnel(payload, { isNew: false });
    if (!res || !res.ok) {
      $('edit-error').textContent = (res && res.msg) || '保存失败';
      $('edit-error').hidden = false;
      return;
    }
    state.cfg = res.cfg;
    if (res.status) applyStatus(res.status);
    closeModal('modal-edit');
    renderHome();
    const reloaded = Boolean(state.status.running && res.tunnel && res.tunnel.enabled);
    toast(reloaded ? '修改已保存并热重载生效' : '映射已更新');
  } catch (error) {
    $('edit-error').textContent = `保存失败：${error.message}`;
    $('edit-error').hidden = false;
  } finally {
    $('btn-edit-save').disabled = false;
  }
});

// ---------- 批量导入弹窗（带实时解析预览） ----------
function parseBatchInput(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return { ok: true, items: [] };
  const tokens = text.split(/[,，\s\r\n]+/).filter(Boolean);
  const localIP = $('ba-local-ip').value.trim() || '127.0.0.1';
  const type = $('ba-type').value === 'udp' ? 'udp' : 'tcp';
  const items = [];

  for (const token of tokens) {
    let localPort = 0;
    let remotePort = 0;
    if (/^\d+$/.test(token)) {
      localPort = Number(token);
      remotePort = localPort + getPortOffset();
    } else {
      const match = /^(\d+)\s*(?:->|:)\s*(\d+)$/.exec(token);
      if (!match) {
        return { ok: false, error: `无法解析「${token}」，请填写本地端口（如 8080）或 本地端口->公网端口（如 8080->18080）` };
      }
      localPort = Number(match[1]);
      remotePort = Number(match[2]);
    }
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
      return { ok: false, error: `本地端口无效：${token}` };
    }
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      return { ok: false, error: `推算或指定的公网端口超出 1~65535 范围：${token} → ${remotePort}` };
    }
    items.push({
      name: `${type}-${localPort}→${remotePort}`,
      type,
      localIP,
      localPort,
      remotePort,
      customDomains: [],
      enabled: false,
    });
  }
  return { ok: true, items };
}

function updateBatchPreview() {
  const parsed = parseBatchInput($('ba-input').value);
  const preview = $('batch-preview');
  const errBox = $('batch-error');

  if (!parsed.ok) {
    preview.hidden = true;
    errBox.textContent = parsed.error;
    errBox.hidden = false;
    return;
  }
  errBox.hidden = true;
  if (!parsed.items.length) {
    preview.hidden = true;
    return;
  }
  const server = (state.cfg && state.cfg.serverAddr) || '服务器';
  preview.replaceChildren();
  parsed.items.forEach(item => {
    const line = document.createElement('div');
    line.className = 'preview-item mono';
    const left = document.createElement('span');
    left.textContent = `${item.type.toUpperCase()}  ${item.localIP}:${item.localPort}`;
    const right = document.createElement('span');
    right.textContent = `→ ${server}:${item.remotePort}`;
    line.append(left, right);
    preview.appendChild(line);
  });
  preview.hidden = false;
}

$('btn-open-batch').addEventListener('click', () => {
  $('ba-input').value = '';
  $('batch-preview').hidden = true;
  $('batch-error').hidden = true;
  $('ba-help').textContent = `单写本地端口将按当前偏移（${getPortOffset() >= 0 ? `+${getPortOffset()}` : getPortOffset()}）自动计算公网端口；批量导入后默认处于关闭状态，可按需逐条开启。`;
  $('modal-batch').hidden = false;
  $('ba-input').focus();
});

$('ba-input').addEventListener('input', updateBatchPreview);
$('ba-local-ip').addEventListener('input', updateBatchPreview);
$('ba-type').addEventListener('change', updateBatchPreview);

$('batch-form').addEventListener('submit', async event => {
  event.preventDefault();
  const parsed = parseBatchInput($('ba-input').value);
  if (!parsed.ok) {
    $('batch-error').textContent = parsed.error;
    $('batch-error').hidden = false;
    return;
  }
  if (!parsed.items.length) {
    $('batch-error').textContent = '请先输入至少一个端口，例如 8080, 3000';
    $('batch-error').hidden = false;
    return;
  }

  $('btn-batch-submit').disabled = true;
  try {
    const res = await api.batchAddTunnels(parsed.items);
    if (!res || !res.ok) {
      $('batch-error').textContent = (res && res.msg) || '批量导入失败';
      $('batch-error').hidden = false;
      return;
    }
    state.cfg = res.cfg;
    if (res.status) applyStatus(res.status);
    closeModal('modal-batch');
    renderHome();
    toast(`已导入 ${res.addedCount} 条映射（默认关闭，可按需开启）`);
  } catch (error) {
    $('batch-error').textContent = `批量导入失败：${error.message}`;
    $('batch-error').hidden = false;
  } finally {
    $('btn-batch-submit').disabled = false;
  }
});

// ---------- 运行日志页面 ----------
function createLogNode(line) {
  const node = document.createElement('div');
  node.className = 'log-line';
  if (/\[error\]|error|failed|启动失败/i.test(line)) node.classList.add('is-error');
  else if (/^\[[^\]]+\]\s*\[runner\]/.test(line)) node.classList.add('is-runner');
  node.textContent = line;
  return node;
}

function renderLogs() {
  const box = $('log-box');
  const kw = state.logFilter.trim().toLowerCase();
  const matched = kw
    ? state.logLines.filter(line => line.toLowerCase().includes(kw))
    : state.logLines;

  const fragment = document.createDocumentFragment();
  matched.forEach(line => fragment.appendChild(createLogNode(line)));
  box.replaceChildren(fragment);
  box.scrollTop = box.scrollHeight;

  $('log-count-label').textContent = kw
    ? `匹配 ${matched.length} / ${state.logLines.length} 条`
    : `${state.logLines.length} 条日志`;

  const badge = $('log-stream-badge');
  badge.innerHTML = `<span class="status-dot${state.status.running ? ' running' : (state.status.paused ? ' paused' : '')}"></span>`;
  badge.append(document.createTextNode(state.status.running ? '实时接收中' : (state.status.paused ? '已暂停' : '等待事件')));
}

function appendLogLine(line) {
  if (!line) return;
  state.logLines.push(line);
  if (state.logLines.length > 1500) state.logLines.splice(0, state.logLines.length - 1500);
  if (state.page !== 'logs') return;

  const kw = state.logFilter.trim().toLowerCase();
  if (kw && !line.toLowerCase().includes(kw)) {
    $('log-count-label').textContent = `筛选中 · 共 ${state.logLines.length} 条`;
    return;
  }

  const box = $('log-box');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.appendChild(createLogNode(line));
  while (box.childElementCount > 1500) box.removeChild(box.firstElementChild);
  if (nearBottom) box.scrollTop = box.scrollHeight;
  $('log-count-label').textContent = kw
    ? `匹配 ${box.childElementCount} / ${state.logLines.length} 条`
    : `${state.logLines.length} 条日志`;
}

$('log-filter').addEventListener('input', event => {
  state.logFilter = event.target.value;
  renderLogs();
});

$('btn-copy-logs').addEventListener('click', async () => {
  if (!state.logLines.length) {
    toast('当前没有可复制的日志');
    return;
  }
  await api.copyText(state.logLines.join('\n'));
  toast(`已复制 ${state.logLines.length} 条日志`);
});

$('btn-clear-logs').addEventListener('click', async () => {
  await api.clearLogs();
  state.logLines = [];
  renderLogs();
  toast('日志已清空');
});

// ---------- 应用设置页面 ----------
function setSwitchValue(id, checked) {
  const node = $(id);
  if (node) node.setAttribute('aria-checked', String(Boolean(checked)));
}

function getSwitchValue(id) {
  const node = $(id);
  return node ? node.getAttribute('aria-checked') === 'true' : false;
}

['s-auto-restore', 's-launch-login'].forEach(id => {
  $(id).addEventListener('click', () => {
    setSwitchValue(id, !getSwitchValue(id));
  });
});

function setCloseBehaviorUI(mode) {
  const value = ['ask', 'tray', 'quit'].includes(mode) ? mode : 'ask';
  document.querySelectorAll('#s-close-behavior .seg-btn').forEach(btn => {
    const active = btn.dataset.closeMode === value;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', String(active));
  });
}

function getCloseBehaviorUI() {
  const active = document.querySelector('#s-close-behavior .seg-btn.active');
  return (active && active.dataset.closeMode) || 'ask';
}

document.querySelectorAll('#s-close-behavior .seg-btn').forEach(btn => {
  btn.addEventListener('click', () => setCloseBehaviorUI(btn.dataset.closeMode));
});

function renderSettings() {
  if (!state.cfg) return;
  $('s-server').value = state.cfg.serverAddr || '';
  $('s-serverport').value = state.cfg.serverPort || 7001;
  $('s-token').value = state.cfg.authToken || '';
  $('s-offset').value = getPortOffset();
  $('s-allowed-range').value = state.cfg.allowedPortRange || '';
  setCloseBehaviorUI(state.cfg.closeBehavior || 'ask');
  setSwitchValue('s-auto-restore', Boolean(state.cfg.autoRestoreOnStart));
  setSwitchValue('s-launch-login', Boolean(state.cfg.launchAtLogin));

  api.tomlPath().then(file => {
    $('toml-path').textContent = file || '尚未生成';
    $('toml-path').title = file || '';
  });
}

$('btn-eye').addEventListener('click', () => {
  const input = $('s-token');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  $('btn-eye').setAttribute('aria-pressed', String(show));
});

function collectSettingsPatch() {
  const serverAddr = $('s-server').value.trim();
  const serverPort = Number($('s-serverport').value);
  const offsetRaw = $('s-offset').value.trim();
  const portOffset = offsetRaw === '' ? 10000 : Number(offsetRaw);

  if (!Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535) {
    toast('连接端口必须是 1 到 65535 之间的整数');
    $('s-serverport').focus();
    return null;
  }
  if (!Number.isInteger(portOffset) || portOffset < -65534 || portOffset > 65534) {
    toast('默认端口偏移量必须是 -65534 到 65534 之间的整数');
    $('s-offset').focus();
    return null;
  }
  return {
    serverAddr,
    serverPort,
    authToken: $('s-token').value.trim(),
    portOffset,
    allowedPortRange: $('s-allowed-range').value.trim(),
    closeBehavior: getCloseBehaviorUI(),
    autoRestoreOnStart: getSwitchValue('s-auto-restore'),
    launchAtLogin: getSwitchValue('s-launch-login'),
  };
}

$('btn-save-settings').addEventListener('click', async () => {
  if (state.busy) return;
  const patch = collectSettingsPatch();
  if (!patch) return;

  state.busy = true;
  $('btn-save-settings').disabled = true;
  try {
    const res = await api.saveSettings(patch);
    if (!res || !res.ok) {
      toast((res && res.msg) || '保存设置失败');
      return;
    }
    state.cfg = res.cfg;
    if (res.status) applyStatus(res.status);
    renderHome();
    toast(res.restarted ? '设置已保存，已自动重连新服务器' : '应用设置已保存');
  } catch (error) {
    toast(`保存设置失败：${error.message}`);
  } finally {
    state.busy = false;
    $('btn-save-settings').disabled = false;
  }
});

$('btn-export').addEventListener('click', async () => {
  if (state.busy) return;
  const patch = collectSettingsPatch();
  if (!patch) return;

  state.busy = true;
  try {
    const res = await api.saveSettings(patch);
    if (!res || !res.ok) {
      toast((res && res.msg) || '配置校验失败，无法导出');
      return;
    }
    state.cfg = res.cfg;
    const file = await api.exportToml();
    if (file) toast(`已导出到 ${file}`);
  } catch (error) {
    toast(`导出失败：${error.message}`);
  } finally {
    state.busy = false;
  }
});

// ---------- 主进程推送同步 ----------
function applyStatus(next, { initial = false } = {}) {
  if (!next) return;
  state.status = next;
  const seq = Number(next.logSeq) || 0;
  if (initial || !state.logReady || seq < state.lastLogSeq || seq > state.lastLogSeq + 1) {
    state.logLines = Array.isArray(next.log) ? [...next.log] : [];
    state.logReady = true;
    if (state.page === 'logs') renderLogs();
  }
  state.lastLogSeq = Math.max(state.lastLogSeq, seq);
  renderChrome();
  if (state.page === 'home') {
    renderHomeHeader();
    renderTunnelList();
  } else if (state.page === 'logs') {
    const badge = $('log-stream-badge');
    badge.innerHTML = `<span class="status-dot${next.running ? ' running' : (next.paused ? ' paused' : '')}"></span>`;
    badge.append(document.createTextNode(next.running ? '实时接收中' : (next.paused ? '已暂停' : '等待事件')));
  }
}

api.onLog((line, entry) => {
  const seq = entry && Number(entry.seq);
  if (seq && seq <= state.lastLogSeq) return;
  if (seq) state.lastLogSeq = seq;
  appendLogLine(line);
});

api.onStatus(next => applyStatus(next));
api.onClosePrompt(info => openClosePrompt(info));

// ---------- 初始化 ----------
(async () => {
  try {
    state.cfg = await api.getCfg();
    const current = await api.status();
    applyStatus(current, { initial: true });
    syncQuickAddTypeUI();
    renderHome();
    api.notifyRendererReady();
  } catch (error) {
    toast(`初始化失败：${error.message}`);
  }
})();
