'use strict';

const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const crypto = require('crypto');

// 部分 Windows 版本的 Chromium sandbox 会在启动阶段触发异常，
// 关闭 sandbox 让桌面程序可以稳定进入主窗口。
if (typeof process !== 'undefined' && process.platform === 'win32'
  && app.commandLine && typeof app.commandLine.appendSwitch === 'function') {
  app.commandLine.appendSwitch('no-sandbox');
}

const VALID_TYPES = new Set(['tcp', 'udp', 'http', 'https']);
// 关闭窗口时的可选行为枚举（统一约束配置读写与分支判断，避免裸字符串散落）。
const CLOSE_BEHAVIOR = Object.freeze({
  ASK: 'ask',
  TRAY: 'tray',
  QUIT: 'quit',
});
const VALID_CLOSE_BEHAVIORS = new Set(Object.values(CLOSE_BEHAVIOR));
// 与 build/after-pack.cjs、build/launcher.cs 保持一致的内层主程序文件名后缀约定。
const LAUNCHER_CORE_SUFFIX = 'Core.exe';
const DEFAULT_PORT_OFFSET = 10000;
const HEALTH_POLL_INTERVAL_MS = 4000;
const LOCAL_PROBE_TIMEOUT_MS = 350;
const ADMIN_HTTP_TIMEOUT_MS = 2500;

let win = null;
let tray = null;
let isQuitting = false;
let closeDialogOpen = false;
let rendererReady = false;

// 运行时状态集中在这里，渲染进程只通过 IPC 读取快照，避免跨模块修改隐式状态。
let frpcProc = null;
let adminSession = null; // { port, user, password, serverKey }
let activeProxyMap = new Map(); // proxyName -> tunnelId
let tunnelStates = {}; // tunnelId -> { active, proxyStatus, proxyErr, remoteAddr, localListening, checkedAt }
let logBuf = [];
let logSeq = 0;
let startedAt = null;
let healthTimer = null;
let pollingHealth = false;
let opQueue = Promise.resolve();

let fallbackSeedCfgFile = '';

// 检测目标目录对当前进程是否真实可写，避免 Windows 受限环境或只读目录导致运行期 EPERM。
function canWriteDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.frpcbuddy-write-probe');
    fs.writeFileSync(probe, 'ok', 'utf8');
    if (typeof fs.unlinkSync === 'function') {
      try { fs.unlinkSync(probe); } catch { /* 忽略探针清理失败 */ }
    }
    return true;
  } catch {
    return false;
  }
}

// 数据目录隔离与可写目录自动降级：
// 不同版本（个人/分享）使用不同的 userData 目录；若默认 LocalAppData 因权限或完整性级别不可写，
// 自动降级到应用旁可写目录或临时目录，并保留读取原目录旧配置的能力。
(function isolateUserData() {
  try {
    let dirName = '';
    const flavorFile = path.join(__dirname, 'build-flavor.json');
    if (fs.existsSync(flavorFile)) {
      const flavor = JSON.parse(fs.readFileSync(flavorFile, 'utf8'));
      if (flavor && flavor.userDataDir) dirName = String(flavor.userDataDir).trim();
    }

    const candidates = [];
    let primaryDir = '';
    if (dirName) {
      const appDataRoot = process.env.LOCALAPPDATA || app.getPath('appData');
      primaryDir = path.join(appDataRoot, dirName);
      candidates.push(primaryDir);
    } else {
      primaryDir = app.getPath('userData');
      candidates.push(primaryDir);
    }

    const baseName = dirName || 'frpcbuddy';
    const appBase = String(__dirname).toLowerCase().includes('.asar') && process.execPath
      ? path.dirname(process.execPath)
      : __dirname;
    candidates.push(path.join(appBase, '.runtime-data', baseName));
    if (os && typeof os.tmpdir === 'function') {
      candidates.push(path.join(os.tmpdir(), baseName));
    }

    for (const dir of candidates) {
      if (!dir) continue;
      if (canWriteDir(dir)) {
        if (dirName || path.resolve(dir) !== path.resolve(primaryDir)) {
          app.setPath('userData', dir);
        }
        if (primaryDir && path.resolve(dir) !== path.resolve(primaryDir)) {
          fallbackSeedCfgFile = path.join(primaryDir, 'config.json');
        }
        return;
      }
    }
  } catch {
    // 探测异常时沿用 Electron 默认目录，保证应用仍然可以启动。
  }
})();

// 只允许一个主进程运行，重复打开应用时恢复已有窗口。
const hasSingleInstanceLock = typeof app.requestSingleInstanceLock !== 'function'
  || app.requestSingleInstanceLock();

const CFG_DIR = () => app.getPath('userData');
const BIN_DIR = () => path.join(__dirname, 'bin');
const BUILTIN_FRPC_SRC = () => path.join(BIN_DIR(), 'frpc.exe');
const BUILTIN_FRPC_RUNTIME = () => path.join(CFG_DIR(), 'bin', 'frpc.exe');
const CFG_FILE = () => path.join(CFG_DIR(), 'config.json');
const TOML_FILE = () => path.join(CFG_DIR(), 'frpc.toml');

const EMPTY_CFG = {
  frpcPath: '',
  serverAddr: '',
  serverPort: 7001,
  authToken: '',
  portOffset: DEFAULT_PORT_OFFSET,
  allowedPortRange: '',
  autoRestoreOnStart: false,
  launchAtLogin: false,
  closeBehavior: CLOSE_BEHAVIOR.ASK,
  paused: false,
  tunnels: [],
};

function loadDefaultCfg() {
  try {
    const p = path.join(__dirname, 'default-config.json');
    const raw = fs.readFileSync(p, 'utf8');
    return normalizeCfg({ ...EMPTY_CFG, ...JSON.parse(raw) }, EMPTY_CFG);
  } catch {
    return { ...EMPTY_CFG, tunnels: [] };
  }
}

const DEFAULT_CFG = loadDefaultCfg();

// 串行化启停与热重载等异步变更，避免连续点击开关引发竞态。
function runExclusive(task) {
  const next = opQueue.then(task, task);
  opQueue = next.catch(() => {});
  return next;
}

function normalizePortOffset(value, fallback = DEFAULT_PORT_OFFSET) {
  if (value === '' || value === null || value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : fallback;
}

// 解析可选的服务器允许公网端口段（例如 "10000-20000"）。
function parseAllowedPortRanges(raw) {
  const text = String(raw || '').trim();
  if (!text) return { ok: true, ranges: [], normalized: '' };
  const tokens = text.split(/[,，\s]+/).filter(Boolean);
  const ranges = [];
  for (const token of tokens) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(token);
    if (!match) {
      return { ok: false, ranges: [], error: `允许端口范围格式错误「${token}」，请使用如 10000-20000` };
    }
    const start = Number(match[1]);
    const end = match[2] !== undefined ? Number(match[2]) : start;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || start > end) {
      return { ok: false, ranges: [], error: `允许端口范围「${token}」无效，端口须在 1 到 65535 之间且起始不大于结束` };
    }
    ranges.push([start, end]);
  }
  const normalized = ranges.map(([s, e]) => (s === e ? String(s) : `${s}-${e}`)).join(', ');
  return { ok: true, ranges, normalized };
}

function isPortInAllowedRanges(port, ranges) {
  if (!ranges || ranges.length === 0) return true;
  return ranges.some(([start, end]) => port >= start && port <= end);
}

function normalizeTunnel(tunnel = {}, index = 0) {
  const type = VALID_TYPES.has(tunnel.type) ? tunnel.type : 'tcp';
  const localPort = Number(tunnel.localPort) || 0;
  const remotePort = Number(tunnel.remotePort) || 0;
  const fallbackName = (type === 'tcp' || type === 'udp') && localPort
    ? `${type}-${localPort}`
    : `tunnel-${index + 1}`;
  return {
    id: String(tunnel.id || `tunnel-${index + 1}`),
    name: String(tunnel.name || fallbackName).trim() || fallbackName,
    type,
    localIP: String(tunnel.localIP || '127.0.0.1').trim() || '127.0.0.1',
    localPort,
    remotePort,
    customDomains: Array.isArray(tunnel.customDomains)
      ? tunnel.customDomains.map(item => String(item).trim()).filter(Boolean)
      : [],
    // 兼容旧版 config.json：未携带 enabled 字段的老规则默认视为开启。
    enabled: typeof tunnel.enabled === 'boolean' ? tunnel.enabled : true,
  };
}

function normalizeCfg(input = {}, base = DEFAULT_CFG) {
  const fallback = base || EMPTY_CFG;
  const merged = { ...fallback, ...(input || {}) };
  const parsedRanges = parseAllowedPortRanges(merged.allowedPortRange);
  return {
    frpcPath: String(merged.frpcPath || '').trim(),
    serverAddr: String(merged.serverAddr || '').trim(),
    serverPort: Number(merged.serverPort) || 7001,
    authToken: String(merged.authToken || '').trim(),
    portOffset: normalizePortOffset(
      input && Object.hasOwn(input, 'portOffset') ? input.portOffset : merged.portOffset,
      normalizePortOffset(fallback.portOffset, DEFAULT_PORT_OFFSET),
    ),
    allowedPortRange: parsedRanges.ok ? parsedRanges.normalized : String(merged.allowedPortRange || '').trim(),
    autoRestoreOnStart: typeof merged.autoRestoreOnStart === 'boolean' ? merged.autoRestoreOnStart : false,
    launchAtLogin: typeof merged.launchAtLogin === 'boolean' ? merged.launchAtLogin : false,
    closeBehavior: VALID_CLOSE_BEHAVIORS.has(merged.closeBehavior) ? merged.closeBehavior : CLOSE_BEHAVIOR.ASK,
    paused: Boolean(merged.paused),
    tunnels: Array.isArray(merged.tunnels)
      ? merged.tunnels.map(normalizeTunnel)
      : [],
  };
}

function getEnabledTunnels(cfg) {
  return (cfg.tunnels || []).filter(tunnel => tunnel.enabled);
}

// 启动与保存前校验端口合法性、允许范围与同协议开启冲突。
// 已关闭的映射允许共用公网端口，只有同时开启时才拦截冲突。
function validateCfg(input, { requireServer = false } = {}) {
  const cfg = normalizeCfg(input);
  const errors = [];
  const conflicts = [];
  const activePorts = new Map();

  if (requireServer && !cfg.serverAddr) {
    errors.push('请先在“应用设置”中填写服务器地址');
  }
  if (!Number.isInteger(cfg.serverPort) || cfg.serverPort < 1 || cfg.serverPort > 65535) {
    errors.push('服务器连接端口必须在 1 到 65535 之间');
  }
  if (!Number.isInteger(cfg.portOffset) || cfg.portOffset < -65534 || cfg.portOffset > 65534) {
    errors.push('默认端口偏移量必须是 -65534 到 65534 之间的整数');
  }

  const rangeCheck = parseAllowedPortRanges(cfg.allowedPortRange);
  if (!rangeCheck.ok) {
    errors.push(rangeCheck.error);
  }

  cfg.tunnels.forEach((tunnel, index) => {
    const label = tunnel.name || `第 ${index + 1} 条映射`;
    if (!Number.isInteger(tunnel.localPort) || tunnel.localPort < 1 || tunnel.localPort > 65535) {
      errors.push(`${label} 的本地端口必须在 1 到 65535 之间`);
    }
    if (tunnel.type === 'tcp' || tunnel.type === 'udp') {
      if (!Number.isInteger(tunnel.remotePort) || tunnel.remotePort < 1 || tunnel.remotePort > 65535) {
        errors.push(`${label} 的公网端口必须在 1 到 65535 之间`);
      } else {
        if (rangeCheck.ok && !isPortInAllowedRanges(tunnel.remotePort, rangeCheck.ranges)) {
          errors.push(`${label} 的公网端口 ${tunnel.remotePort} 不在服务器允许范围（${rangeCheck.normalized}）内`);
        }
        if (tunnel.enabled) {
          const portKey = `${tunnel.type}:${tunnel.remotePort}`;
          if (activePorts.has(portKey)) {
            const owner = activePorts.get(portKey);
            const msg = `公网端口 ${tunnel.remotePort} (${tunnel.type.toUpperCase()}) 重复，正被「${owner.label}」占用，请先关闭该映射或更换端口`;
            errors.push(msg);
            conflicts.push({ tunnelId: tunnel.id, ownerId: owner.id, ownerLabel: owner.label, port: tunnel.remotePort, type: tunnel.type, msg });
          } else {
            activePorts.set(portKey, { id: tunnel.id, label });
          }
        }
      }
    } else if (tunnel.enabled && (!tunnel.customDomains || tunnel.customDomains.length === 0)) {
      errors.push(`${label} 为 ${tunnel.type.toUpperCase()} 映射，开启前请至少填写一个访问域名`);
    }
  });

  return { ok: errors.length === 0, cfg, errors, conflicts };
}

function loadCfg() {
  try {
    const raw = fs.readFileSync(CFG_FILE(), 'utf8');
    return normalizeCfg(JSON.parse(raw));
  } catch {
    // 若发生了可写目录降级，优先承接首选目录中可读的历史配置，避免原有映射丢失。
    if (fallbackSeedCfgFile) {
      try {
        const seedRaw = fs.readFileSync(fallbackSeedCfgFile, 'utf8');
        return normalizeCfg(JSON.parse(seedRaw));
      } catch {
        // 无旧配置或不可读时继续回落到默认配置。
      }
    }
    return normalizeCfg(DEFAULT_CFG);
  }
}

function saveCfg(input) {
  const validation = validateCfg(input);
  if (!validation.ok) {
    const error = new Error(validation.errors.join('；'));
    error.code = 'INVALID_CONFIG';
    error.errors = validation.errors;
    error.conflicts = validation.conflicts;
    throw error;
  }
  const cfg = validation.cfg;
  const payload = JSON.stringify(cfg, null, 2);
  const tmp = `${CFG_FILE()}.tmp`;

  try {
    fs.mkdirSync(CFG_DIR(), { recursive: true });
    // 先写临时文件，再尽力替换正式文件，避免异常退出时留下半份配置。
    fs.writeFileSync(tmp, payload, 'utf8');
    if (typeof fs.renameSync === 'function') {
      try {
        fs.renameSync(tmp, CFG_FILE());
        return cfg;
      } catch {
        // Windows 已存在目标文件时可能无法直接覆盖，降级为直接写入。
        if (typeof fs.unlinkSync === 'function') {
          try { fs.unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
        }
      }
    }
    fs.writeFileSync(CFG_FILE(), payload, 'utf8');
    return cfg;
  } catch (err) {
    const wrapped = new Error(`保存配置失败：${err.message}`);
    wrapped.code = err.code || 'SAVE_FAILED';
    throw wrapped;
  }
}

function ensureBuiltinFrpc() {
  const dst = BUILTIN_FRPC_RUNTIME();
  if (fs.existsSync(dst)) return dst;
  const src = BUILTIN_FRPC_SRC();
  if (!fs.existsSync(src)) return '';
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return dst;
}

function resolveFrpcPath(cfg) {
  if (cfg.frpcPath && fs.existsSync(cfg.frpcPath)) return cfg.frpcPath;
  return ensureBuiltinFrpc();
}

function escapeToml(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, '\\n');
}

// 为写入 frpc.toml 的每条启用映射分配唯一代理名，防止用户备注重名导致 frpc 解析失败。
function buildProxyEntries(tunnels) {
  const usedNames = new Set();
  const proxyMap = new Map();
  const entries = tunnels.map((tunnel, idx) => {
    const baseName = tunnel.name || `tunnel-${idx + 1}`;
    let proxyName = baseName;
    if (usedNames.has(proxyName)) {
      proxyName = `${baseName}-${tunnel.id}`;
    }
    let suffix = 2;
    while (usedNames.has(proxyName)) {
      proxyName = `${baseName}-${suffix++}`;
    }
    usedNames.add(proxyName);
    proxyMap.set(proxyName, tunnel.id);
    return { tunnel, proxyName };
  });
  return { entries, proxyMap };
}

function buildToml(input, options = {}) {
  const { includeWebServer = false, webServer = null, onlyEnabled = true } = options;
  const cfg = normalizeCfg(input);
  const targetTunnels = onlyEnabled ? getEnabledTunnels(cfg) : cfg.tunnels;
  const { entries, proxyMap } = buildProxyEntries(targetTunnels);

  let output = '';
  output += `serverAddr = "${escapeToml(cfg.serverAddr)}"\n`;
  output += `serverPort = ${cfg.serverPort}\n`;
  output += `auth.token = "${escapeToml(cfg.authToken)}"\n`;
  if (includeWebServer) {
    // 断网时保持进程存活并自动重连，同时确保本地管理接口始终可查状态。
    output += 'loginFailExit = false\n';
    if (webServer && webServer.port) {
      output += `webServer.addr = "127.0.0.1"\n`;
      output += `webServer.port = ${webServer.port}\n`;
      output += `webServer.user = "${escapeToml(webServer.user)}"\n`;
      output += `webServer.password = "${escapeToml(webServer.password)}"\n`;
    }
  }
  output += '\n';

  for (const { tunnel, proxyName } of entries) {
    output += '[[proxies]]\n';
    output += `name = "${escapeToml(proxyName)}"\n`;
    output += `type = "${escapeToml(tunnel.type)}"\n`;
    output += `localIP = "${escapeToml(tunnel.localIP || '127.0.0.1')}"\n`;
    output += `localPort = ${tunnel.localPort}\n`;
    if (tunnel.type === 'http' || tunnel.type === 'https') {
      const domains = tunnel.customDomains.map(domain => `"${escapeToml(domain)}"`).join(', ');
      output += `customDomains = [${domains}]\n`;
    } else {
      output += `remotePort = ${tunnel.remotePort}\n`;
    }
    output += '\n';
  }
  return { toml: output, proxyMap };
}

function createRandomToken() {
  if (crypto && typeof crypto.randomBytes === 'function') {
    return crypto.randomBytes(12).toString('hex');
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

// 为内置 frpc 管理接口动态分配本机空闲端口，避免与其他软件端口撞车。
function pickFreeLocalPort() {
  if (!net || typeof net.createServer !== 'function') {
    return Promise.resolve(37400 + Math.floor(Math.random() * 10000));
  }
  return new Promise(resolve => {
    const server = net.createServer();
    server.unref && server.unref();
    server.once('error', () => resolve(37400 + Math.floor(Math.random() * 10000)));
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : 37400;
      server.close(() => resolve(port));
    });
  });
}

function getServerKey(cfg) {
  return `${cfg.serverAddr}|${cfg.serverPort}|${cfg.authToken}|${resolveFrpcPath(cfg)}`;
}

function isRunning() {
  return !!frpcProc && frpcProc.exitCode === null;
}

function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function pushLog(line) {
  const text = String(line || '').trim();
  if (!text) return;
  const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const entry = { seq: ++logSeq, line: `[${ts}] ${text}` };
  logBuf.push(entry);
  if (logBuf.length > 2000) logBuf.splice(0, logBuf.length - 2000);
  // 日志采用增量推送，前端不再每次刷新都重建整块文本。
  sendToRenderer('frpc:log', entry);
}

function clearLogs() {
  logBuf = [];
  broadcastStatus();
}

function status(cfgOverride) {
  const cfg = cfgOverride || loadCfg();
  const running = isRunning();
  const enabledCount = getEnabledTunnels(cfg).length;
  return {
    running,
    paused: Boolean(cfg.paused) && enabledCount > 0 && !running,
    state: running ? 'running' : (cfg.paused && enabledCount > 0 ? 'paused' : 'stopped'),
    pid: running ? frpcProc.pid : null,
    startedAt: running ? startedAt : null,
    enabledCount,
    totalCount: cfg.tunnels.length,
    tunnelStates,
    log: logBuf.slice(-300).map(item => item.line),
    logSeq,
  };
}

function broadcastStatus(cfgOverride) {
  const snapshot = status(cfgOverride);
  sendToRenderer('frpc:status', snapshot);
  refreshTrayMenu(cfgOverride);
  return snapshot;
}

// 向 frpc 本地管理接口发起带 Basic 认证的 HTTP 请求。
function callFrpcAdmin(session, apiPath, timeoutMs = ADMIN_HTTP_TIMEOUT_MS) {
  if (!session || !session.port || !http || typeof http.request !== 'function') {
    return Promise.resolve({ ok: false, statusCode: 0, body: '', error: '管理接口不可用' });
  }
  return new Promise(resolve => {
    const auth = Buffer.from(`${session.user}:${session.password}`).toString('base64');
    let settled = false;
    const done = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const req = http.request({
        hostname: '127.0.0.1',
        port: session.port,
        path: apiPath,
        method: 'GET',
        headers: { Authorization: `Basic ${auth}` },
        timeout: timeoutMs,
      }, res => {
        let body = '';
        if (typeof res.setEncoding === 'function') res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          const code = res.statusCode || 0;
          done({ ok: code >= 200 && code < 300, statusCode: code, body });
        });
      });
      req.on('timeout', () => {
        req.destroy && req.destroy();
        done({ ok: false, statusCode: 0, body: '', error: '请求超时' });
      });
      req.on('error', err => {
        done({ ok: false, statusCode: 0, body: '', error: err.message });
      });
      req.end();
    } catch (err) {
      done({ ok: false, statusCode: 0, body: '', error: err.message });
    }
  });
}

// 轻量级本地 TCP 端口监听探测（UDP 不探测，仅判断本地端口是否已有服务响应）。
function probeLocalPort(host, port) {
  if (!net || typeof net.createConnection !== 'function') return Promise.resolve(null);
  return new Promise(resolve => {
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* 忽略 */ }
      resolve(ok);
    };
    let socket;
    try {
      socket = net.createConnection({ host: host || '127.0.0.1', port });
      socket.setTimeout && socket.setTimeout(LOCAL_PROBE_TIMEOUT_MS);
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
    } catch {
      resolve(false);
    }
  });
}

// 从 frpc /api/status 和本地端口监听探测汇总每条映射的真实健康度。
async function pollTunnelHealth(cfgOverride) {
  if (pollingHealth) return tunnelStates;
  pollingHealth = true;
  try {
    const cfg = cfgOverride || loadCfg();
    const running = isRunning();
    const nextStates = {};
    const now = Date.now();

    if (!running) {
      for (const tunnel of cfg.tunnels) {
        nextStates[tunnel.id] = {
          active: false,
          proxyStatus: cfg.paused && tunnel.enabled ? 'paused' : 'stopped',
          proxyErr: '',
          remoteAddr: '',
          localListening: null,
          checkedAt: now,
        };
      }
      tunnelStates = nextStates;
      broadcastStatus(cfg);
      return tunnelStates;
    }

    const proxyInfoById = new Map();
    if (adminSession) {
      const resp = await callFrpcAdmin(adminSession, '/api/status', 1500);
      if (resp.ok && resp.body) {
        try {
          const parsed = JSON.parse(resp.body);
          for (const proto of ['tcp', 'udp', 'http', 'https']) {
            const list = Array.isArray(parsed[proto]) ? parsed[proto] : [];
            for (const item of list) {
              const id = activeProxyMap.get(item.name);
              if (id) {
                proxyInfoById.set(id, {
                  status: String(item.status || 'unknown'),
                  err: String(item.err || ''),
                  remoteAddr: String(item.remote_addr || ''),
                });
              }
            }
          }
        } catch {
          // 管理接口返回非 JSON 时保留上一轮或回退为连接中状态。
        }
      }
    }

    const enabledTunnels = getEnabledTunnels(cfg);
    const localChecks = await Promise.all(enabledTunnels.map(async tunnel => {
      if (tunnel.type === 'udp') return [tunnel.id, null];
      const listening = await probeLocalPort(tunnel.localIP || '127.0.0.1', tunnel.localPort);
      return [tunnel.id, listening];
    }));
    const localById = new Map(localChecks);

    for (const tunnel of cfg.tunnels) {
      if (!tunnel.enabled) {
        nextStates[tunnel.id] = {
          active: false,
          proxyStatus: 'stopped',
          proxyErr: '',
          remoteAddr: '',
          localListening: null,
          checkedAt: now,
        };
        continue;
      }
      const proxyInfo = proxyInfoById.get(tunnel.id);
      nextStates[tunnel.id] = {
        active: true,
        proxyStatus: proxyInfo ? proxyInfo.status : 'connecting',
        proxyErr: proxyInfo ? proxyInfo.err : '',
        remoteAddr: proxyInfo ? proxyInfo.remoteAddr : '',
        localListening: localById.has(tunnel.id) ? localById.get(tunnel.id) : null,
        checkedAt: now,
      };
    }

    tunnelStates = nextStates;
    broadcastStatus(cfg);
    return tunnelStates;
  } finally {
    pollingHealth = false;
  }
}

function stopHealthPolling() {
  if (healthTimer) {
    clearInterval(healthTimer);
    healthTimer = null;
  }
}

function ensureHealthPolling() {
  stopHealthPolling();
  // 仅当 frpc 运行中且主窗口可见时才定时轮询，最小化到托盘后自动省电静默。
  if (!isRunning()) return;
  if (!win || win.isDestroyed() || (typeof win.isVisible === 'function' && !win.isVisible())) return;
  healthTimer = setInterval(() => {
    void pollTunnelHealth();
  }, HEALTH_POLL_INTERVAL_MS);
  if (healthTimer && typeof healthTimer.unref === 'function') healthTimer.unref();
}

function waitMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function stopFrpcProcSync() {
  stopHealthPolling();
  if (!isRunning()) {
    adminSession = null;
    activeProxyMap = new Map();
    return false;
  }
  const proc = frpcProc;
  frpcProc = null;
  startedAt = null;
  adminSession = null;
  activeProxyMap = new Map();
  try {
    proc.kill();
  } catch {
    // 进程已经自然退出时无需额外处理。
  }
  return true;
}

async function stopFrpcAndWait() {
  if (!isRunning()) {
    stopHealthPolling();
    adminSession = null;
    activeProxyMap = new Map();
    return { ok: false, msg: '未在运行' };
  }
  const proc = frpcProc;
  stopHealthPolling();
  frpcProc = null;
  startedAt = null;
  adminSession = null;
  activeProxyMap = new Map();

  await new Promise(resolve => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 1200);
    if (timer && typeof timer.unref === 'function') timer.unref();
    proc.once && proc.once('exit', done);
    try {
      proc.kill();
    } catch {
      done();
    }
  });
  return { ok: true };
}

async function spawnFrpcWithCfg(input, { clearOldLogs = false } = {}) {
  const validation = validateCfg(input);
  if (!validation.ok) {
    return { ok: false, msg: validation.errors.join('；'), errors: validation.errors, status: status() };
  }
  const cfg = validation.cfg;
  const frpcPath = resolveFrpcPath(cfg);
  if (!frpcPath) {
    return { ok: false, msg: '未找到 frpc.exe（内置或自定义路径均不可用）', status: status(cfg) };
  }

  const adminPort = await pickFreeLocalPort();
  const session = {
    port: adminPort,
    user: 'frpcbuddy',
    password: createRandomToken(),
    serverKey: getServerKey(cfg),
  };

  try {
    fs.mkdirSync(CFG_DIR(), { recursive: true });
    const built = buildToml(cfg, { includeWebServer: true, webServer: session, onlyEnabled: true });
    fs.writeFileSync(TOML_FILE(), built.toml, 'utf8');
    activeProxyMap = built.proxyMap;
    adminSession = session;

    if (clearOldLogs) logBuf = [];
    pushLog(`[runner] 已启动 frpc: ${frpcPath}（启用 ${getEnabledTunnels(cfg).length} 条映射）`);
    pushLog(`[runner] 配置文件: ${TOML_FILE()}`);
    const child = spawn(frpcPath, ['-c', TOML_FILE()], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    frpcProc = child;
    startedAt = new Date().toLocaleString('zh-CN', { hour12: false });

    if (child.stdout && typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8');
    if (child.stderr && typeof child.stderr.setEncoding === 'function') child.stderr.setEncoding('utf8');
    child.stdout && child.stdout.on('data', data => String(data).split(/\r?\n/).filter(Boolean).forEach(pushLog));
    child.stderr && child.stderr.on('data', data => String(data).split(/\r?\n/).filter(Boolean).forEach(pushLog));
    child.on('exit', code => {
      pushLog(`[runner] frpc 进程退出: code=${code}`);
      if (frpcProc === child) {
        frpcProc = null;
        startedAt = null;
        adminSession = null;
        activeProxyMap = new Map();
        stopHealthPolling();
        tunnelStates = {};
        broadcastStatus();
      }
    });
  } catch (error) {
    frpcProc = null;
    adminSession = null;
    activeProxyMap = new Map();
    pushLog(`[error] 启动 frpc 失败: ${error.message}`);
    return { ok: false, msg: error.message, status: status(cfg) };
  }

  ensureHealthPolling();
  const snap = broadcastStatus(cfg);
  // 启动后稍等管理接口就绪再刷新单条真实状态。
  const initTimer = setTimeout(() => { void pollTunnelHealth(); }, 600);
  if (initTimer && typeof initTimer.unref === 'function') initTimer.unref();
  return { ok: true, status: snap };
}

// 同步运行中的 frpc 与最新配置：
// 1) 无启用映射或处于全局暂停 -> 自动停止 frpc；
// 2) 服务器参数未变且正在运行 -> 通过本地管理接口无感热重载，其他隧道不断线；
// 3) 未运行或服务器参数变更 -> 启动 / 重启 frpc。
async function syncRuntime(cfg, { forceRestart = false } = {}) {
  const enabled = getEnabledTunnels(cfg);
  if (cfg.paused || enabled.length === 0) {
    if (isRunning()) {
      await stopFrpcAndWait();
      pushLog(cfg.paused ? '[runner] 已暂停全部映射，frpc 已停止' : '[runner] 所有映射均已关闭，frpc 已自动停止');
    }
    tunnelStates = {};
    await pollTunnelHealth(cfg);
    return { ok: true, action: 'stopped', status: status(cfg) };
  }

  if (!cfg.serverAddr) {
    return { ok: false, msg: '请先在“应用设置”中填写服务器地址', status: status(cfg) };
  }

  const nextServerKey = getServerKey(cfg);
  if (isRunning() && !forceRestart && adminSession && adminSession.serverKey === nextServerKey) {
    const built = buildToml(cfg, { includeWebServer: true, webServer: adminSession, onlyEnabled: true });
    fs.mkdirSync(CFG_DIR(), { recursive: true });
    fs.writeFileSync(TOML_FILE(), built.toml, 'utf8');
    activeProxyMap = built.proxyMap;

    // 刚启动瞬间管理接口可能尚未完成绑定，最多重试 3 次以提升热重载成功率。
    let reloaded = false;
    let lastError = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!isRunning()) break;
      const resp = await callFrpcAdmin(adminSession, '/api/reload');
      if (resp.ok) {
        reloaded = true;
        break;
      }
      lastError = resp.error || `HTTP ${resp.statusCode} ${resp.body || ''}`.trim();
      await waitMs(250);
    }

    if (reloaded) {
      pushLog(`[runner] 热重载成功，当前启用 ${enabled.length} 条映射（其余隧道保持不断线）`);
      ensureHealthPolling();
      await pollTunnelHealth(cfg);
      return { ok: true, action: 'reloaded', status: status(cfg) };
    }

    // 热重载失败时安全回退到重启，避免界面状态和实际进程脱节。
    pushLog(`[runner] 热重载未响应（${lastError || '未知原因'}），已自动回退为平滑重启`);
    await stopFrpcAndWait();
    const restarted = await spawnFrpcWithCfg(cfg, { clearOldLogs: false });
    return { ...restarted, action: 'restarted' };
  }

  if (isRunning()) {
    await stopFrpcAndWait();
  }
  const started = await spawnFrpcWithCfg(cfg, { clearOldLogs: false });
  return { ...started, action: 'started' };
}

// 兼容旧版同步调用的启动入口（单元测试及直接启停场景）。
function startFrpcSync(input) {
  if (isRunning()) {
    return { ok: false, msg: '已在运行', status: status() };
  }
  const validation = validateCfg(input);
  if (!validation.ok) {
    return { ok: false, msg: validation.errors.join('；'), errors: validation.errors, status: status() };
  }
  const cfg = validation.cfg;
  const frpcPath = resolveFrpcPath(cfg);
  if (!frpcPath) {
    return { ok: false, msg: '未找到 frpc.exe（内置或自定义路径均不可用）', status: status(cfg) };
  }

  const session = {
    port: 37400 + Math.floor(Math.random() * 10000),
    user: 'frpcbuddy',
    password: createRandomToken(),
    serverKey: getServerKey(cfg),
  };

  try {
    fs.mkdirSync(CFG_DIR(), { recursive: true });
    const built = buildToml(cfg, { includeWebServer: true, webServer: session, onlyEnabled: true });
    fs.writeFileSync(TOML_FILE(), built.toml, 'utf8');
    activeProxyMap = built.proxyMap;
    adminSession = session;
    logBuf = [];
    pushLog(`[runner] 已启动 frpc: ${frpcPath}`);
    pushLog(`[runner] 配置文件: ${TOML_FILE()}`);
    const child = spawn(frpcPath, ['-c', TOML_FILE()], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    frpcProc = child;
    startedAt = new Date().toLocaleString('zh-CN', { hour12: false });

    if (child.stdout && typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8');
    if (child.stderr && typeof child.stderr.setEncoding === 'function') child.stderr.setEncoding('utf8');
    child.stdout && child.stdout.on('data', data => String(data).split(/\r?\n/).filter(Boolean).forEach(pushLog));
    child.stderr && child.stderr.on('data', data => String(data).split(/\r?\n/).filter(Boolean).forEach(pushLog));
    child.on('exit', code => {
      pushLog(`[runner] exited: code=${code}`);
      if (frpcProc === child) {
        frpcProc = null;
        startedAt = null;
        adminSession = null;
        activeProxyMap = new Map();
        stopHealthPolling();
        broadcastStatus();
      }
    });
  } catch (error) {
    frpcProc = null;
    adminSession = null;
    activeProxyMap = new Map();
    pushLog(`[error] spawn failed: ${error.message}`);
    return { ok: false, msg: error.message, status: status(cfg) };
  }

  ensureHealthPolling();
  const snap = broadcastStatus(cfg);
  return { ok: true, status: snap };
}

function stopFrpc() {
  if (!isRunning()) return { ok: false, msg: '未在运行', status: status() };
  stopFrpcProcSync();
  tunnelStates = {};
  broadcastStatus();
  return { ok: true, status: status() };
}

// 同步 Windows 开机自启配置（静默最小化到托盘；若经过兼容启动器运行则指向外层启动器）。
function applyLaunchAtLogin(enabled) {
  if (typeof app.setLoginItemSettings !== 'function') return;
  try {
    const settings = {
      openAtLogin: Boolean(enabled),
      args: enabled ? ['--silent'] : [],
    };
    if (typeof process !== 'undefined' && process.execPath
      && process.execPath.toLowerCase().endsWith(LAUNCHER_CORE_SUFFIX.toLowerCase())) {
      const launcherExe = `${process.execPath.slice(0, -LAUNCHER_CORE_SUFFIX.length)}.exe`;
      if (fs.existsSync(launcherExe)) {
        settings.path = launcherExe;
      }
    }
    app.setLoginItemSettings(settings);
  } catch (error) {
    pushLog(`[warn] 更新开机自启失败: ${error.message}`);
  }
}

// 从托盘恢复时同时恢复任务栏入口，并重启窗口可见期间的健康度轮询。
function showMainWindow() {
  if (isQuitting) return;
  if (!win || win.isDestroyed()) createWin({ show: true });
  win.setSkipTaskbar(false);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  ensureHealthPolling();
  void pollTunnelHealth();
}

function buildTrayMenuTemplate(cfgOverride) {
  const cfg = cfgOverride || loadCfg();
  const running = isRunning();
  const enabledCount = getEnabledTunnels(cfg).length;
  const headerLabel = running
    ? `FrpcBuddy · 运行中（${enabledCount} 条映射）`
    : (cfg.paused && enabledCount > 0
      ? `FrpcBuddy · 已暂停（保留 ${enabledCount} 条）`
      : 'FrpcBuddy · 已停止');

  const items = [
    { label: headerLabel, enabled: false },
    { type: 'separator' },
    { label: '显示主窗口', click: showMainWindow },
  ];

  if (running) {
    items.push({
      label: '全部暂停',
      click: () => { void runExclusive(() => handlePauseAll()); },
    });
  } else if (enabledCount > 0) {
    items.push({
      label: `恢复运行（${enabledCount} 条）`,
      click: () => { void runExclusive(() => handleResumeAll()); },
    });
  }

  items.push(
    { type: 'separator' },
    { label: '退出 FrpcBuddy', click: () => app.quit() },
  );
  return items;
}

function refreshTrayMenu(cfgOverride) {
  if (!tray || tray.isDestroyed()) return;
  const cfg = cfgOverride || loadCfg();
  const running = isRunning();
  const enabledCount = getEnabledTunnels(cfg).length;
  tray.setToolTip(
    running
      ? `FrpcBuddy — 运行中（${enabledCount} 条映射）`
      : (cfg.paused && enabledCount > 0 ? `FrpcBuddy — 已暂停（保留 ${enabledCount} 条）` : 'FrpcBuddy — 点击显示主窗口'),
  );
  tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenuTemplate(cfg)));
}

// 托盘只创建一次并保留引用，确保隐藏主窗口后仍有恢复和退出入口。
function ensureTray() {
  if (tray && !tray.isDestroyed()) {
    refreshTrayMenu();
    return true;
  }
  try {
    tray = new Tray(path.join(__dirname, 'build', 'icon.png'));
  } catch (error) {
    tray = null;
    if (!isQuitting) dialog.showErrorBox('无法最小化到托盘', `系统托盘不可用，窗口将保持打开。\n${error.message}`);
    return false;
  }
  refreshTrayMenu();
  tray.on('click', showMainWindow);
  tray.on('double-click', showMainWindow);
  return true;
}

// 持久化记住用户的关闭方式偏好（仅在动作有效可执行时调用，避免托盘不可用时写死设置）。
function rememberCloseBehavior(action) {
  try {
    const cfg = loadCfg();
    cfg.closeBehavior = action;
    saveCfg(cfg);
  } catch (error) {
    pushLog(`[warn] 记住关闭方式失败: ${error.message}`);
  }
}

// 执行用户选择的关闭动作（最小化到托盘 / 直接退出 / 取消），支持按需记住选择。
function applyCloseChoice(action, { remember = false } = {}) {
  closeDialogOpen = false;
  if (isQuitting || !win || win.isDestroyed()) return { ok: true };

  if (action === CLOSE_BEHAVIOR.TRAY) {
    // 必须先确认系统托盘可用再持久化记住选择，防止托盘失败后永久锁死无法弹窗退出。
    if (!ensureTray()) {
      return { ok: false, msg: '系统托盘不可用，窗口将保持打开' };
    }
    if (remember) rememberCloseBehavior(CLOSE_BEHAVIOR.TRAY);
    win.setSkipTaskbar(true);
    win.hide();
    stopHealthPolling();
    return { ok: true };
  }
  if (action === CLOSE_BEHAVIOR.QUIT) {
    if (remember) rememberCloseBehavior(CLOSE_BEHAVIOR.QUIT);
    app.quit();
    return { ok: true };
  }
  return { ok: true };
}

// 所有窗口关闭操作统一走这里：
// 若已在设置或弹窗中记住了“最小化到托盘 / 直接退出”，则跳过弹窗直接执行；
// 否则优先弹出苹果极简风内嵌关闭弹窗（页面未就绪时自动回退系统弹窗）。
async function requestClose() {
  if (isQuitting || closeDialogOpen || !win || win.isDestroyed()) return;
  const cfg = loadCfg();
  if (cfg.closeBehavior === CLOSE_BEHAVIOR.TRAY || cfg.closeBehavior === CLOSE_BEHAVIOR.QUIT) {
    applyCloseChoice(cfg.closeBehavior);
    return;
  }

  closeDialogOpen = true;

  if (rendererReady) {
    // 窗口处于最小化或隐藏态时先还原并聚焦，确保内嵌关闭确认弹窗可见且不会锁死后续关闭操作。
    win.setSkipTaskbar(false);
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
    sendToRenderer('win:closePrompt', {
      running: isRunning(),
      enabledCount: getEnabledTunnels(cfg).length,
    });
    return;
  }

  try {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      title: '关闭 FrpcBuddy',
      message: '请选择关闭方式',
      detail: '最小化到托盘：隐藏到右下角系统托盘，映射继续在后台运行。\n直接退出：停止所有穿透映射并关闭程序。',
      buttons: ['最小化到托盘', '直接退出', '取消'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (response === 0) applyCloseChoice(CLOSE_BEHAVIOR.TRAY);
    else if (response === 1) applyCloseChoice(CLOSE_BEHAVIOR.QUIT);
    else applyCloseChoice('cancel');
  } catch (error) {
    closeDialogOpen = false;
    if (!isQuitting) {
      showMainWindow();
      pushLog(`[error] 关闭窗口失败: ${error.message}`);
      dialog.showErrorBox('无法关闭窗口', `操作未完成，请重试。\n${error.message}`);
    }
  }
}

function createWin({ show = true } = {}) {
  rendererReady = false;
  const iconFile = path.join(__dirname, 'build', 'icon.png');
  win = new BrowserWindow({
    width: 860,
    height: 660,
    minWidth: 720,
    minHeight: 540,
    show,
    frame: false,
    backgroundColor: '#f5f5f7',
    ...(fs.existsSync(iconFile) ? { icon: iconFile } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.on('close', event => {
    // 真正退出时放行关闭事件，避免 app.quit() 再次弹出选择框。
    if (isQuitting) return;
    event.preventDefault();
    void requestClose();
  });
  win.on('closed', () => {
    stopHealthPolling();
    rendererReady = false;
    closeDialogOpen = false;
    win = null;
  });
  // Windows 注销或关机时不弹窗阻塞，并清理正在运行的 frpc。
  win.on('session-end', () => {
    isQuitting = true;
    stopFrpcProcSync();
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  if (!show) {
    win.setSkipTaskbar(true);
    ensureTray();
  }
}

// ---------- 业务状态机处理器 ----------

async function handlePauseAll() {
  const cfg = loadCfg();
  const enabledCount = getEnabledTunnels(cfg).length;
  if (enabledCount === 0 && !isRunning()) {
    return { ok: false, msg: '当前没有已开启的映射', cfg, status: status(cfg) };
  }
  cfg.paused = enabledCount > 0;
  const saved = saveCfg(cfg);
  const synced = await syncRuntime(saved);
  return { ok: true, cfg: saved, status: synced.status };
}

async function handleResumeAll() {
  const cfg = loadCfg();
  const enabledCount = getEnabledTunnels(cfg).length;
  if (enabledCount === 0) {
    return { ok: false, msg: '请先开启至少一条映射后再启动', cfg, status: status(cfg) };
  }
  const check = validateCfg({ ...cfg, paused: false }, { requireServer: true });
  if (!check.ok) {
    return { ok: false, msg: check.errors.join('；'), errors: check.errors, cfg, status: status(cfg) };
  }
  const saved = saveCfg(check.cfg);
  const synced = await syncRuntime(saved);
  return { ok: synced.ok, msg: synced.msg, cfg: saved, status: synced.status };
}

async function handleToggleTunnel(id, nextEnabled) {
  const cfg = loadCfg();
  const target = cfg.tunnels.find(item => item.id === id);
  if (!target) {
    return { ok: false, msg: '未找到对应的映射规则', cfg, status: status(cfg) };
  }

  const desired = Boolean(nextEnabled);
  const notRunning = !isRunning();
  const hasOtherEnabled = cfg.tunnels.some(item => item.id !== id && item.enabled);
  const wasPausedOrStandby = notRunning && (Boolean(cfg.paused) || hasOtherEnabled);
  const nextCfg = {
    ...cfg,
    tunnels: cfg.tunnels.map(item => ({ ...item })),
  };

  if (wasPausedOrStandby && desired) {
    // 全局未运行（暂停或刚打开未自动启动）时直接点开某条映射：只启动刚点的这一条，不连带启动其余待机条。
    nextCfg.paused = false;
    nextCfg.tunnels.forEach(item => {
      item.enabled = item.id === id;
    });
  } else if (wasPausedOrStandby && !desired) {
    // 全局未运行时关闭某条待恢复映射：仅从待恢复清单移出。
    nextCfg.tunnels.forEach(item => {
      if (item.id === id) item.enabled = false;
    });
    if (getEnabledTunnels(nextCfg).length === 0) nextCfg.paused = false;
  } else {
    nextCfg.paused = false;
    nextCfg.tunnels.forEach(item => {
      if (item.id === id) item.enabled = desired;
    });
  }

  const validation = validateCfg(nextCfg, { requireServer: desired });
  if (!validation.ok) {
    return {
      ok: false,
      msg: validation.errors.join('；'),
      errors: validation.errors,
      conflicts: validation.conflicts,
      cfg,
      status: status(cfg),
    };
  }

  const saved = saveCfg(validation.cfg);
  const synced = await syncRuntime(saved);
  return {
    ok: synced.ok,
    msg: synced.msg,
    action: synced.action,
    cfg: saved,
    status: synced.status,
  };
}

async function handleUpsertTunnel(inputTunnel, options = {}) {
  const { isNew = false, autoEnable = false } = options || {};
  const cfg = loadCfg();
  const wasPaused = Boolean(cfg.paused) && !isRunning();
  const nextTunnels = cfg.tunnels.map(item => ({ ...item }));
  const normalized = normalizeTunnel(inputTunnel, nextTunnels.length);

  let downgraded = false;
  let notice = '';

  if (isNew) {
    // 确保新规则 ID 唯一。
    if (!inputTunnel.id || nextTunnels.some(item => item.id === normalized.id)) {
      normalized.id = `tunnel-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    }
    normalized.enabled = Boolean(autoEnable);
    nextTunnels.push(normalized);
  } else {
    const idx = nextTunnels.findIndex(item => item.id === normalized.id);
    if (idx < 0) return { ok: false, msg: '未找到要修改的映射规则', cfg, status: status(cfg) };
    nextTunnels[idx] = normalized;
  }

  let candidate = { ...cfg, tunnels: nextTunnels };
  if (isNew && autoEnable && wasPaused) {
    // 暂停态下快捷新增并开启：遵循只开新条原则，避免意外把暂停中的旧映射全部放出去。
    candidate.paused = false;
    candidate.tunnels = candidate.tunnels.map(item => ({ ...item, enabled: item.id === normalized.id }));
  }

  let validation = validateCfg(candidate, { requireServer: isNew && autoEnable });
  // 单条快捷新增遇端口冲突或未配服务器时，自动降级为关闭状态加入列表并给出明确提示。
  if (!validation.ok && isNew && autoEnable) {
    const downgradedCandidate = {
      ...cfg,
      tunnels: [...cfg.tunnels.map(item => ({ ...item })), { ...normalized, enabled: false }],
    };
    const fallbackValidation = validateCfg(downgradedCandidate, { requireServer: false });
    if (fallbackValidation.ok) {
      candidate = fallbackValidation.cfg;
      validation = fallbackValidation;
      downgraded = true;
      notice = `${validateCfg(
        { ...cfg, tunnels: nextTunnels },
        { requireServer: true },
      ).errors[0] || '当前无法直接开启'}，已先以关闭状态加入列表`;
    }
  }

  if (!validation.ok) {
    return {
      ok: false,
      msg: validation.errors.join('；'),
      errors: validation.errors,
      cfg,
      status: status(cfg),
    };
  }

  const saved = saveCfg(validation.cfg);
  const prevItem = !isNew ? cfg.tunnels.find(item => item.id === normalized.id) : null;
  const savedItem = saved.tunnels.find(item => item.id === normalized.id);
  const affectsActive = isNew
    ? Boolean(savedItem && savedItem.enabled)
    : Boolean((prevItem && prevItem.enabled) || (savedItem && savedItem.enabled));
  // 只有新建并显式开启，或 frpc 正在运行且改动波及活跃映射时才同步运行态；
  // 待机未运行时编辑规则仅保存配置，绝不自动拉起 frpc。
  const needsSync = !saved.paused && affectsActive && (isNew || isRunning());
  const synced = needsSync ? await syncRuntime(saved) : { ok: true, action: 'saved', status: broadcastStatus(saved) };
  return {
    ok: synced.ok,
    msg: synced.msg,
    downgraded,
    notice,
    tunnel: savedItem,
    cfg: saved,
    status: synced.status,
  };
}

async function handleBatchAddTunnels(items = []) {
  const cfg = loadCfg();
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, msg: '没有可添加的映射条目', cfg, status: status(cfg) };
  }
  const nextTunnels = cfg.tunnels.map(item => ({ ...item }));
  const added = [];
  items.forEach((raw, idx) => {
    const normalized = normalizeTunnel(raw, nextTunnels.length + idx);
    normalized.id = `tunnel-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`;
    // 批量导入统一默认关闭，防止一次把多条端口直接暴露到公网。
    normalized.enabled = false;
    nextTunnels.push(normalized);
    added.push(normalized);
  });

  const validation = validateCfg({ ...cfg, tunnels: nextTunnels }, { requireServer: false });
  if (!validation.ok) {
    return { ok: false, msg: validation.errors.join('；'), errors: validation.errors, cfg, status: status(cfg) };
  }
  const saved = saveCfg(validation.cfg);
  broadcastStatus(saved);
  return { ok: true, addedCount: added.length, cfg: saved, status: status(saved) };
}

async function handleDeleteTunnel(id) {
  const cfg = loadCfg();
  const target = cfg.tunnels.find(item => item.id === id);
  if (!target) return { ok: false, msg: '未找到要删除的映射', cfg, status: status(cfg) };

  const nextTunnels = cfg.tunnels.filter(item => item.id !== id);
  const nextCfg = { ...cfg, tunnels: nextTunnels };
  if (getEnabledTunnels(nextCfg).length === 0) nextCfg.paused = false;

  const saved = saveCfg(nextCfg);
  // 仅当 frpc 正在运行且删除了活跃规则时才同步运行态（热重载移除或关闭最后一条）；
  // 待机态删除或删除已关闭规则仅保存配置，不拉起也不打扰运行中隧道。
  const synced = (isRunning() && target.enabled)
    ? await syncRuntime(saved)
    : { ok: true, action: 'deleted', status: broadcastStatus(saved) };
  return { ok: synced.ok, msg: synced.msg, cfg: saved, status: synced.status };
}

async function handleSaveSettings(patch) {
  const prevCfg = loadCfg();
  const nextCfg = {
    ...prevCfg,
    ...(patch || {}),
    tunnels: prevCfg.tunnels,
  };
  const validation = validateCfg(nextCfg, { requireServer: false });
  if (!validation.ok) {
    return { ok: false, msg: validation.errors.join('；'), errors: validation.errors, cfg: prevCfg, status: status(prevCfg) };
  }
  const saved = saveCfg(validation.cfg);
  applyLaunchAtLogin(saved.launchAtLogin);

  const serverChanged = getServerKey(prevCfg) !== getServerKey(saved);
  let restarted = false;
  let snap = status(saved);
  if (isRunning() && serverChanged) {
    const synced = await syncRuntime(saved, { forceRestart: true });
    restarted = synced.ok;
    snap = synced.status;
  } else {
    snap = broadcastStatus(saved);
  }
  return { ok: true, restarted, cfg: saved, status: snap };
}

// ---------- IPC 通道注册 ----------

// 统一兜底包装 IPC 处理器，任何文件系统或运行时异常均转为规范失败响应，避免前端静默卡死。
function safeHandle(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return await handler(event, ...args);
    } catch (error) {
      const msg = error && error.message ? error.message : String(error || '操作失败');
      pushLog(`[error] ${channel} 失败: ${msg}`);
      return { ok: false, msg, cfg: loadCfg(), status: status() };
    }
  });
}

ipcMain.handle('cfg:get', () => loadCfg());
ipcMain.handle('cfg:set', (_event, cfg) => {
  try {
    const saved = saveCfg(cfg);
    broadcastStatus(saved);
    return { ok: true, cfg: saved };
  } catch (error) {
    return { ok: false, msg: error.message, errors: error.errors || [] };
  }
});
safeHandle('settings:save', (_event, patch) => runExclusive(() => handleSaveSettings(patch)));
safeHandle('tunnel:toggle', (_event, id, enabled) => runExclusive(() => handleToggleTunnel(id, enabled)));
safeHandle('tunnel:upsert', (_event, tunnel, options) => runExclusive(() => handleUpsertTunnel(tunnel, options)));
safeHandle('tunnel:batchAdd', (_event, items) => runExclusive(() => handleBatchAddTunnels(items)));
safeHandle('tunnel:delete', (_event, id) => runExclusive(() => handleDeleteTunnel(id)));
safeHandle('runner:pauseAll', () => runExclusive(() => handlePauseAll()));
safeHandle('runner:resumeAll', () => runExclusive(() => handleResumeAll()));
ipcMain.handle('runner:pollHealth', () => pollTunnelHealth());
ipcMain.handle('logs:clear', () => { clearLogs(); return { ok: true }; });

ipcMain.handle('frpc:pickExe', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: '选择 frpc.exe',
    filters: [{ name: 'frpc.exe', extensions: ['exe'] }],
    properties: ['openFile'],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});
ipcMain.handle('frpc:start', () => startFrpcSync(loadCfg()));
ipcMain.handle('frpc:stop', () => stopFrpc());
ipcMain.handle('frpc:status', () => status());
ipcMain.handle('toml:path', () => TOML_FILE());
ipcMain.handle('toml:export', async () => {
  const cfg = loadCfg();
  const hasEnabled = getEnabledTunnels(cfg).length > 0;
  const result = await dialog.showSaveDialog(win, {
    defaultPath: 'frpc.toml',
    filters: [{ name: 'TOML', extensions: ['toml'] }],
  });
  if (result.canceled) return null;
  // 导出的 TOML 不含本地临时管理端口密码，避免泄露运行态信息。
  const { toml } = buildToml(cfg, { includeWebServer: false, onlyEnabled: hasEnabled });
  fs.writeFileSync(result.filePath, toml, 'utf8');
  return result.filePath;
});
ipcMain.handle('clipboard:write', (_event, text) => {
  if (clipboard && typeof clipboard.writeText === 'function') {
    clipboard.writeText(String(text || ''));
    return true;
  }
  return false;
});

ipcMain.handle('win:closeAction', (_event, action, remember) => applyCloseChoice(action, { remember: Boolean(remember) }));
ipcMain.on('win:rendererReady', () => { rendererReady = true; });
ipcMain.on('win:min', () => win && win.minimize());
ipcMain.on('win:max', () => win && (win.isMaximized() ? win.unmaximize() : win.maximize()));
ipcMain.on('win:close', () => win && win.close());
ipcMain.on('shell:openExternal', (_event, url) => {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
});

// 单实例锁失败时仍然继续启动，避免系统拒绝创建锁文件导致双击无反应。
// 锁可用时保留重复启动恢复窗口的行为。
if (hasSingleInstanceLock) app.on('second-instance', showMainWindow);

app.whenReady().then(() => {
  const silentLaunch = Array.isArray(process.argv) && process.argv.includes('--silent');
  createWin({ show: !silentLaunch });

  // 如果用户开启了“启动自动恢复”，且上次并非暂停状态，则在有服务器与开启映射时自动拉起。
  const cfg = loadCfg();
  if (cfg.autoRestoreOnStart && !cfg.paused && cfg.serverAddr && getEnabledTunnels(cfg).length > 0) {
    void runExclusive(() => syncRuntime(cfg));
  }
});

app.on('activate', showMainWindow);
app.on('before-quit', () => {
  // 关闭对话框和托盘菜单共用退出清理，隐藏到托盘时不会触发这里。
  isQuitting = true;
  stopFrpcProcSync();
});
app.on('will-quit', () => {
  stopHealthPolling();
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
});
app.on('window-all-closed', () => app.quit());
