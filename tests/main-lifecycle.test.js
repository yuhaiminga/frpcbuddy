'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.join(__dirname, '..', 'main.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

// 使用隔离的 Electron、文件系统、网络和子进程替身，测试期间不接触真实配置或真实 frpc。
async function launch({
  trayFails = false,
  singleInstanceLock,
  initialConfig = null,
  reloadStatusCode = 200,
  adminStatusPayload = null,
  listeningPorts = new Set(),
  argv = ['electron', '.'],
  readOnlyDirPrefixes = [],
  failSaveWithEperm = false,
  flavorJson = null,
  execPath = path.join(__dirname, 'electron.exe'),
  existingFiles = [],
} = {}) {
  const windows = [];
  const trays = [];
  const dialogs = [];
  const errors = [];
  const children = [];
  const writes = [];
  const adminRequests = [];
  const loginItemCalls = [];
  let clipboardText = '';
  let savedConfig = initialConfig ? JSON.stringify(initialConfig) : null;
  const handlers = new Map();
  const app = new EventEmitter();
  const ipcMain = new EventEmitter();
  ipcMain.handle = (name, fn) => handlers.set(name, fn);
  let userDataPath = path.join(__dirname, 'fake-user-data');
  app.whenReady = () => Promise.resolve();
  app.getPath = name => (name === 'appData' ? path.join(__dirname, 'fake-appdata') : userDataPath);
  app.setPath = (name, dir) => { if (name === 'userData') userDataPath = dir; };
  app.setLoginItemSettings = opts => loginItemCalls.push(opts);
  if (typeof singleInstanceLock === 'boolean') {
    app.requestSingleInstanceLock = () => singleInstanceLock;
  }
  app.quitCalls = 0;
  app.quitting = false;
  app.quit = () => {
    app.quitCalls++;
    app.quitting = true;
    app.emit('before-quit', {});
    for (const window of windows) {
      if (!window.destroyed) window.close();
    }
    if (windows.every(window => window.destroyed)) app.emit('will-quit', {});
  };

  class BrowserWindow extends EventEmitter {
    constructor(opts = {}) {
      super();
      this.visible = opts.show !== false;
      this.destroyed = false;
      this.minimized = false;
      this.skipTaskbar = false;
      this.focusCalls = 0;
      this.closeEvents = [];
      this.sent = [];
      this.webContents = { send: (channel, payload) => this.sent.push({ channel, payload }) };
      windows.push(this);
    }
    loadFile() {}
    isDestroyed() { return this.destroyed; }
    isMinimized() { return this.minimized; }
    isVisible() { return this.visible; }
    minimize() { this.minimized = true; }
    restore() { this.minimized = false; }
    setSkipTaskbar(value) { this.skipTaskbar = value; }
    hide() { this.visible = false; }
    show() { this.visible = true; }
    focus() { this.focusCalls++; }
    close() {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      this.closeEvents.push(event);
      this.emit('close', event);
      if (event.defaultPrevented) return;
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
      // Electron 的 app.quit() 路径不触发 window-all-closed，避免测试掩盖清理遗漏。
      if (!app.quitting && windows.every(window => window.destroyed)) app.emit('window-all-closed');
    }
  }

  class Tray extends EventEmitter {
    constructor(iconPath) {
      super();
      if (trayFails) throw new Error('tray unavailable');
      this.iconPath = iconPath;
      this.destroyed = false;
      trays.push(this);
    }
    isDestroyed() { return this.destroyed; }
    setToolTip(value) { this.tooltip = value; }
    setContextMenu(menu) { this.menu = menu; }
    destroy() { this.destroyed = true; }
  }

  const electron = {
    app, BrowserWindow, Tray, ipcMain,
    Menu: { buildFromTemplate: items => items },
    shell: { openExternal() {} },
    clipboard: { writeText(text) { clipboardText = text; } },
    dialog: {
      showMessageBox(window, options) {
        return new Promise(resolve => dialogs.push({ window, options, resolve }));
      },
      showErrorBox(title, message) { errors.push({ title, message }); },
    },
  };

  const isReadOnlyPath = file => readOnlyDirPrefixes.some(prefix =>
    path.resolve(file).toLowerCase().startsWith(path.resolve(prefix).toLowerCase()),
  );
  const existingSet = new Set(existingFiles.map(item => path.resolve(item).toLowerCase()));
  const fakeFs = {
    existsSync: file => {
      if (existingSet.has(path.resolve(file).toLowerCase())) return true;
      if (flavorJson && path.basename(file) === 'build-flavor.json') return true;
      return ['icon.png', 'frpc.exe'].includes(path.basename(file));
    },
    readFileSync(file) {
      if (flavorJson && path.basename(file) === 'build-flavor.json') return JSON.stringify(flavorJson);
      if (path.basename(file) === 'config.json' && savedConfig) return savedConfig;
      if (['default-config.json', 'config.json'].includes(path.basename(file))) return '{}';
      throw new Error('测试禁止读取其他文件: ' + file);
    },
    mkdirSync() {},
    copyFileSync() {},
    writeFileSync(file, data) {
      if (isReadOnlyPath(file) || (failSaveWithEperm && path.basename(file).startsWith('config.json'))) {
        const err = new Error(`EPERM: operation not permitted, open '${file}'`);
        err.code = 'EPERM';
        throw err;
      }
      const text = String(data);
      writes.push({ file, data: text });
      if (path.basename(file) === 'config.json' || path.basename(file) === 'config.json.tmp') {
        savedConfig = text;
      }
    },
    renameSync() {},
    unlinkSync() {},
  };

  const childProcess = {
    spawn() {
      const child = new EventEmitter();
      Object.assign(child, {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        exitCode: null,
        pid: 1000 + children.length,
        killCalls: 0,
        kill() {
          this.killCalls++;
          this.exitCode = 0;
          setImmediate(() => this.emit('exit', 0));
          return true;
        },
      });
      children.push(child);
      return child;
    },
  };

  const fakeHttp = {
    request(options, callback) {
      adminRequests.push({ path: options.path, port: options.port, headers: options.headers });
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {
        setImmediate(() => {
          const res = new EventEmitter();
          res.setEncoding = () => {};
          if (options.path === '/api/reload') {
            res.statusCode = reloadStatusCode;
            callback(res);
            res.emit('data', reloadStatusCode === 200 ? '' : 'reload failed');
            res.emit('end');
          } else if (options.path === '/api/status') {
            res.statusCode = 200;
            callback(res);
            const payload = typeof adminStatusPayload === 'function'
              ? adminStatusPayload()
              : (adminStatusPayload || { tcp: [], udp: [], http: [], https: [] });
            res.emit('data', JSON.stringify(payload));
            res.emit('end');
          } else {
            res.statusCode = 404;
            callback(res);
            res.emit('end');
          }
        });
      };
      return req;
    },
  };

  const fakeNet = {
    createServer() {
      const srv = new EventEmitter();
      srv.unref = () => {};
      srv.listen = (_port, _host, cb) => setImmediate(cb);
      srv.address = () => ({ port: 45123 });
      srv.close = cb => setImmediate(cb);
      return srv;
    },
    createConnection({ port }) {
      const sock = new EventEmitter();
      sock.setTimeout = () => {};
      sock.destroy = () => {};
      setImmediate(() => {
        if (listeningPorts.has(port)) sock.emit('connect');
        else sock.emit('error', new Error('ECONNREFUSED'));
      });
      return sock;
    },
  };

  const fakeCrypto = {
    randomBytes: () => Buffer.from('0123456789abcdef01234567', 'hex'),
  };

  const fakeOs = {
    tmpdir: () => path.join(__dirname, 'fake-tmp'),
  };

  const modules = {
    electron,
    path,
    fs: fakeFs,
    os: fakeOs,
    child_process: childProcess,
    http: fakeHttp,
    net: fakeNet,
    crypto: fakeCrypto,
  };

  vm.runInNewContext(source, {
    __dirname: path.dirname(sourcePath),
    Buffer,
    process: { platform: 'win32', env: { LOCALAPPDATA: path.join(__dirname, 'fake-localappdata') }, argv, execPath },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    require(name) {
      if (!Object.hasOwn(modules, name)) throw new Error('测试禁止加载模块: ' + name);
      return modules[name];
    },
  }, { filename: sourcePath });
  await flush();

  return {
    app, ipcMain, windows, trays, dialogs, errors, children, writes, adminRequests, loginItemCalls,
    getUserDataPath: () => userDataPath,
    getClipboard: () => clipboardText,
    getLastToml: () => [...writes].reverse().find(item => path.basename(item.file) === 'frpc.toml')?.data || '',
    window: windows[0],
    invoke: (name, ...args) => handlers.get(name)(null, ...args),
    async choose(response, index = dialogs.length - 1) {
      dialogs[index].resolve({ response });
      await flush();
    },
  };
}

// ---------- 原有生命周期与托盘回归测试 ----------

test('窗口按钮与原生关闭均询问关闭方式，Esc 对应取消', async () => {
  const h = await launch();
  h.ipcMain.emit('win:close');
  assert.equal(h.dialogs.length, 1);
  assert.deepEqual(Array.from(h.dialogs[0].options.buttons), ['最小化到托盘', '直接退出', '取消']);
  assert.equal(h.dialogs[0].window, h.window);
  assert.equal(h.dialogs[0].options.defaultId, 0);
  assert.equal(h.dialogs[0].options.cancelId, 2);
  assert.equal(h.window.closeEvents[0].defaultPrevented, true);
  await h.choose(2);
  assert.equal(h.window.visible, true);
  assert.equal(h.window.destroyed, false);
  assert.equal(h.app.quitCalls, 0);
  assert.equal(h.trays.length, 0);
  h.window.close();
  assert.equal(h.dialogs.length, 2);
  await h.choose(2);
});

test('对话框等待期间重复关闭只显示一个选择框', async () => {
  const h = await launch();
  h.window.close();
  h.window.close();
  h.ipcMain.emit('win:close');
  assert.equal(h.dialogs.length, 1);
  assert.ok(h.window.closeEvents.every(event => event.defaultPrevented));
  await h.choose(2);
  assert.equal(h.window.visible, true);
});

test('取消关闭保留正在运行的 frpc', async () => {
  const h = await launch();
  assert.equal(h.invoke('frpc:start').ok, true);
  h.window.close();
  await h.choose(h.dialogs[0].options.cancelId);
  assert.equal(h.children[0].killCalls, 0);
  assert.equal(h.invoke('frpc:status').running, true);
});

test('最小化到托盘保留 frpc 和窗口，托盘点击恢复最小化与任务栏状态', async () => {
  const h = await launch();
  assert.equal(h.invoke('frpc:start').ok, true);
  const originalPid = h.invoke('frpc:status').pid;
  h.window.minimize();
  h.window.close();
  await h.choose(0);
  assert.equal(h.window.visible, false);
  assert.equal(h.window.skipTaskbar, true);
  assert.equal(h.window.destroyed, false);
  assert.equal(h.children[0].killCalls, 0);
  assert.equal(h.invoke('frpc:status').running, true);
  assert.equal(h.invoke('frpc:status').pid, originalPid);
  assert.equal(h.app.quitCalls, 0);
  assert.equal(h.trays.length, 1);
  assert.equal(path.basename(h.trays[0].iconPath), 'icon.png');
  assert.ok(h.trays[0].menu.some(item => item.label === '全部暂停'));

  h.trays[0].emit('click');
  assert.equal(h.window.visible, true);
  assert.equal(h.window.minimized, false);
  assert.equal(h.window.skipTaskbar, false);
  assert.equal(h.window.focusCalls, 1);
  h.window.close();
  await h.choose(0);
  assert.equal(h.trays.length, 1);
  h.trays[0].menu.find(item => item.label === '显示主窗口').click();
  assert.equal(h.window.visible, true);
  assert.equal(h.window.skipTaskbar, false);
});

test('直接退出清理子进程与既有托盘，关闭窗口时不再次询问', async () => {
  const h = await launch();
  h.invoke('frpc:start');
  h.window.close();
  await h.choose(0);
  h.trays[0].emit('click');
  h.window.close();
  await h.choose(1);
  assert.equal(h.app.quitCalls, 1);
  assert.equal(h.children[0].killCalls, 1);
  assert.equal(h.window.destroyed, true);
  assert.equal(h.trays[0].destroyed, true);
  assert.equal(h.dialogs.length, 2);
  assert.equal(h.window.closeEvents.at(-1).defaultPrevented, false);
});

test('托盘菜单退出清理子进程与图标且不弹关闭选择框', async () => {
  const h = await launch();
  h.invoke('frpc:start');
  h.window.close();
  await h.choose(0);
  h.trays[0].menu.find(item => item.label === '退出 FrpcBuddy').click();
  assert.equal(h.children[0].killCalls, 1);
  assert.equal(h.trays[0].destroyed, true);
  assert.equal(h.window.destroyed, true);
  assert.equal(h.app.quitCalls, 1);
  assert.equal(h.dialogs.length, 1);
});

test('托盘创建失败保留可操作窗口及 frpc，并允许重新关闭', async () => {
  const h = await launch({ trayFails: true });
  h.invoke('frpc:start');
  h.window.close();
  await h.choose(0);
  assert.equal(h.window.visible, true);
  assert.equal(h.window.skipTaskbar, false);
  assert.equal(h.window.destroyed, false);
  assert.equal(h.children[0].killCalls, 0);
  assert.equal(h.errors.length, 1);
  assert.equal(h.app.quitCalls, 0);
  h.window.close();
  assert.equal(h.dialogs.length, 2);
  await h.choose(2);
});

test('等待关闭选择时应用退出，迟到的托盘选择不重建窗口或图标', async () => {
  const h = await launch();
  h.invoke('frpc:start');
  h.window.close();
  h.app.quit();
  await h.choose(0);
  assert.equal(h.children[0].killCalls, 1);
  assert.equal(h.window.destroyed, true);
  assert.equal(h.trays.length, 0);
  assert.equal(h.windows.length, 1);
  assert.equal(h.dialogs.length, 1);
  assert.equal(h.errors.length, 0);
});

test('应用激活恢复托盘窗口，正在退出时不创建新窗口', async () => {
  const h = await launch();
  h.window.close();
  await h.choose(0);
  h.app.emit('activate');
  assert.equal(h.window.visible, true);
  assert.equal(h.window.skipTaskbar, false);
  h.app.quit();
  h.app.emit('activate');
  assert.equal(h.windows.length, 1);
  assert.equal(h.window.destroyed, true);
});

test('系统拒绝单实例锁时仍然创建主窗口', async () => {
  const h = await launch({ singleInstanceLock: false });
  assert.equal(h.app.quitCalls, 0);
  assert.equal(h.windows.length, 1);
  assert.equal(h.window.destroyed, false);
});

test('Windows 会话结束停止 frpc，后续关闭不弹选择框', async () => {
  const h = await launch();
  h.invoke('frpc:start');
  h.window.emit('session-end');
  assert.equal(h.children[0].killCalls, 1);
  h.window.close();
  assert.equal(h.dialogs.length, 0);
  assert.equal(h.window.destroyed, true);
  assert.equal(h.window.closeEvents[0].defaultPrevented, false);
});

test('多条 TCP 映射可以保存并生成多个公网入口', async () => {
  const h = await launch();
  const saved = h.invoke('cfg:set', {
    serverAddr: '203.0.113.10',
    serverPort: 7001,
    authToken: 'test-token',
    tunnels: [
      { name: 'web', type: 'tcp', localIP: '192.168.1.20', localPort: 3000, remotePort: 6300 },
      { name: 'admin', type: 'tcp', localIP: '192.168.1.21', localPort: 8080, remotePort: 6800 },
    ],
  });
  assert.equal(saved.ok, true);

  const started = h.invoke('frpc:start');
  assert.equal(started.ok, true);
  const toml = h.getLastToml();
  assert.equal((toml.match(/\[\[proxies\]\]/g) || []).length, 2);
  assert.match(toml, /localIP = "192\.168\.1\.20"[\s\S]*localPort = 3000[\s\S]*remotePort = 6300/);
  assert.match(toml, /localIP = "192\.168\.1\.21"[\s\S]*localPort = 8080[\s\S]*remotePort = 6800/);
});

test('同时开启的重复公网端口会被拒绝，避免多个隧道争用同一个入口', async () => {
  const h = await launch();
  const result = h.invoke('cfg:set', {
    tunnels: [
      { name: 'first', type: 'tcp', localPort: 3000, remotePort: 6300, enabled: true },
      { name: 'second', type: 'tcp', localPort: 8080, remotePort: 6300, enabled: true },
    ],
  });
  assert.equal(result.ok, false);
  assert.match(result.msg, /公网端口 6300 \(TCP\) 重复/);
  assert.equal(h.invoke('frpc:status').running, false);
});

// ---------- 新增单条独立开关、热重载、状态机与健康探测测试 ----------

test('单条开关触发自动拉起、无感热重载（不重启进程）与最后一条关闭自动停止', async () => {
  const h = await launch({
    initialConfig: {
      serverAddr: '203.0.113.10',
      serverPort: 7001,
      authToken: 'secret',
      autoRestoreOnStart: false,
      tunnels: [
        { id: 't1', name: 'api', type: 'tcp', localIP: '127.0.0.1', localPort: 8080, remotePort: 18080, enabled: false },
        { id: 't2', name: 'web', type: 'tcp', localIP: '127.0.0.1', localPort: 3000, remotePort: 13000, enabled: false },
      ],
    },
  });

  // 1) 未运行时打开 t1 -> 自动拉起 frpc
  const r1 = await h.invoke('tunnel:toggle', 't1', true);
  assert.equal(r1.ok, true);
  assert.equal(r1.action, 'started');
  assert.equal(h.children.length, 1);
  assert.equal(h.children[0].killCalls, 0);
  assert.equal((h.getLastToml().match(/\[\[proxies\]\]/g) || []).length, 1);
  assert.match(h.getLastToml(), /remotePort = 18080/);

  // 2) 运行中打开 t2 -> 走本地 /api/reload 热重载，不杀进程、不新建进程
  const r2 = await h.invoke('tunnel:toggle', 't2', true);
  assert.equal(r2.ok, true);
  assert.equal(r2.action, 'reloaded');
  assert.equal(h.children.length, 1);
  assert.equal(h.children[0].killCalls, 0);
  assert.ok(h.adminRequests.some(req => req.path === '/api/reload'));
  assert.equal((h.getLastToml().match(/\[\[proxies\]\]/g) || []).length, 2);

  // 3) 关闭 t1 -> 热重载保留 t2
  const r3 = await h.invoke('tunnel:toggle', 't1', false);
  assert.equal(r3.ok, true);
  assert.equal(r3.action, 'reloaded');
  assert.equal(h.children.length, 1);
  assert.equal(h.children[0].killCalls, 0);
  assert.equal((h.getLastToml().match(/\[\[proxies\]\]/g) || []).length, 1);
  assert.match(h.getLastToml(), /remotePort = 13000/);

  // 4) 关闭最后一条 t2 -> 自动停止 frpc
  const r4 = await h.invoke('tunnel:toggle', 't2', false);
  assert.equal(r4.ok, true);
  assert.equal(r4.action, 'stopped');
  assert.equal(h.children[0].killCalls, 1);
  assert.equal(h.invoke('frpc:status').running, false);
});

test('全部暂停保留勾选清单，支持一键恢复；暂停态单点某条仅拉起刚点的那一条', async () => {
  const h = await launch({
    initialConfig: {
      serverAddr: '203.0.113.10',
      serverPort: 7001,
      authToken: 'secret',
      autoRestoreOnStart: false,
      tunnels: [
        { id: 'a', name: 'svc-a', type: 'tcp', localPort: 8080, remotePort: 18080, enabled: true },
        { id: 'b', name: 'svc-b', type: 'tcp', localPort: 3000, remotePort: 13000, enabled: true },
        { id: 'c', name: 'svc-c', type: 'tcp', localPort: 5173, remotePort: 15173, enabled: false },
      ],
    },
  });

  // 启动运行
  const resumed = await h.invoke('runner:resumeAll');
  assert.equal(resumed.ok, true);
  assert.equal(h.children.length, 1);

  // 全部暂停：停止 frpc，但仍记住 a、b 为 enabled=true
  const paused = await h.invoke('runner:pauseAll');
  assert.equal(paused.ok, true);
  assert.equal(paused.cfg.paused, true);
  assert.equal(paused.status.paused, true);
  assert.equal(paused.status.running, false);
  assert.equal(h.children[0].killCalls, 1);
  assert.deepEqual(Array.from(paused.cfg.tunnels.filter(t => t.enabled).map(t => t.id)), ['a', 'b']);

  // 一键恢复运行：a、b 完整恢复
  const restored = await h.invoke('runner:resumeAll');
  assert.equal(restored.ok, true);
  assert.equal(restored.cfg.paused, false);
  assert.equal((h.getLastToml().match(/\[\[proxies\]\]/g) || []).length, 2);

  // 再次全部暂停，然后直接单点 c 的开关 -> 解除暂停、a/b 置关、只拉起 c
  await h.invoke('runner:pauseAll');
  const single = await h.invoke('tunnel:toggle', 'c', true);
  assert.equal(single.ok, true);
  assert.equal(single.cfg.paused, false);
  assert.deepEqual(Array.from(single.cfg.tunnels.filter(t => t.enabled).map(t => t.id)), ['c']);
  assert.equal((h.getLastToml().match(/\[\[proxies\]\]/g) || []).length, 1);
  assert.match(h.getLastToml(), /remotePort = 15173/);
});

test('关闭状态允许共用公网端口，开启冲突时直接拦截；TCP 与 UDP 同公网端口可共存', async () => {
  const h = await launch({
    initialConfig: {
      serverAddr: '203.0.113.10',
      serverPort: 7001,
      authToken: 'secret',
      autoRestoreOnStart: false,
      tunnels: [
        { id: 't1', name: '项目A', type: 'tcp', localPort: 8080, remotePort: 18080, enabled: true },
        { id: 't2', name: '项目B', type: 'tcp', localPort: 3000, remotePort: 18080, enabled: false },
        { id: 'u1', name: '游戏UDP', type: 'udp', localPort: 8080, remotePort: 18080, enabled: false },
      ],
    },
  });

  // 先正常拉起 t1
  const started = await h.invoke('runner:resumeAll');
  assert.equal(started.ok, true);

  // 开启同协议冲突的 t2 -> 被拦截并明确提示「项目A」占用，且不改变配置
  const blocked = await h.invoke('tunnel:toggle', 't2', true);
  assert.equal(blocked.ok, false);
  assert.match(blocked.msg, /18080 \(TCP\) 重复.*项目A/);
  assert.equal(h.invoke('cfg:get').tunnels.find(t => t.id === 't2').enabled, false);

  // 开启不同协议（UDP）同端口 18080 -> 放行并热重载
  const udpRes = await h.invoke('tunnel:toggle', 'u1', true);
  assert.equal(udpRes.ok, true);
  assert.equal(udpRes.action, 'reloaded');
  assert.match(h.getLastToml(), /type = "udp"[\s\S]*remotePort = 18080/);
});

test('单条快捷新增默认开启且遇端口冲突自动降级关闭；批量导入默认全部关闭', async () => {
  const h = await launch({
    initialConfig: {
      serverAddr: '203.0.113.10',
      serverPort: 7001,
      authToken: 'secret',
      autoRestoreOnStart: false,
      tunnels: [
        { id: 't1', name: '已有服务', type: 'tcp', localPort: 8080, remotePort: 18080, enabled: true },
      ],
    },
  });
  await h.invoke('runner:resumeAll');

  // 快捷新增无冲突端口 -> 立即开启并热重载
  const okAdd = await h.invoke('tunnel:upsert', {
    name: '前端开发', type: 'tcp', localIP: '127.0.0.1', localPort: 5173, remotePort: 15173,
  }, { isNew: true, autoEnable: true });
  assert.equal(okAdd.ok, true);
  assert.equal(okAdd.downgraded, false);
  assert.equal(okAdd.tunnel.enabled, true);

  // 快捷新增冲突端口 18080 -> 自动降级为关闭并给出提示
  const conflictAdd = await h.invoke('tunnel:upsert', {
    name: '备用后端', type: 'tcp', localIP: '127.0.0.1', localPort: 9090, remotePort: 18080,
  }, { isNew: true, autoEnable: true });
  assert.equal(conflictAdd.ok, true);
  assert.equal(conflictAdd.downgraded, true);
  assert.equal(conflictAdd.tunnel.enabled, false);
  assert.match(conflictAdd.notice, /已有服务/);

  // 批量导入 -> 全部强制默认关闭，不触发多余进程启动
  const batchRes = await h.invoke('tunnel:batchAdd', [
    { name: 'tcp-3000', type: 'tcp', localPort: 3000, remotePort: 13000, enabled: true },
    { name: 'tcp-4000', type: 'tcp', localPort: 4000, remotePort: 14000, enabled: true },
  ]);
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.addedCount, 2);
  const imported = batchRes.cfg.tunnels.filter(t => t.remotePort === 13000 || t.remotePort === 14000);
  assert.equal(imported.length, 2);
  assert.ok(imported.every(t => t.enabled === false));
});

test('允许端口范围校验生效；仅改偏移量不重启进程，改服务器地址自动平滑重启', async () => {
  const h = await launch({
    initialConfig: {
      serverAddr: '203.0.113.10',
      serverPort: 7001,
      authToken: 'secret',
      allowedPortRange: '10000-20000',
      autoRestoreOnStart: false,
      tunnels: [
        { id: 't1', name: 'api', type: 'tcp', localPort: 8080, remotePort: 18080, enabled: true },
      ],
    },
  });
  await h.invoke('runner:resumeAll');
  assert.equal(h.children.length, 1);

  // 超出允许端口范围被拦截
  const outOfRange = await h.invoke('tunnel:upsert', {
    name: 'out', type: 'tcp', localPort: 3000, remotePort: 8080,
  }, { isNew: true, autoEnable: false });
  assert.equal(outOfRange.ok, false);
  assert.match(outOfRange.msg, /不在服务器允许范围（10000-20000）内/);

  // 只改偏移量和开机自启 -> 不重启 frpc，但更新开机自启设置
  const s1 = await h.invoke('settings:save', { portOffset: 20000, launchAtLogin: true });
  assert.equal(s1.ok, true);
  assert.equal(s1.restarted, false);
  assert.equal(h.children.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.loginItemCalls.at(-1))), { openAtLogin: true, args: ['--silent'] });

  // 改服务器地址 -> 自动重启连接新服务器
  const s2 = await h.invoke('settings:save', { serverAddr: '198.51.100.8' });
  assert.equal(s2.ok, true);
  assert.equal(s2.restarted, true);
  assert.equal(h.children.length, 2);
  assert.equal(h.children[0].killCalls, 1);
  assert.match(h.getLastToml(), /serverAddr = "198\.51\.100\.8"/);
});

test('双维度健康探测返回 frpc 通道状态、错误信息与本地端口监听状态（UDP 不探本地）', async () => {
  const h = await launch({
    initialConfig: {
      serverAddr: '203.0.113.10',
      serverPort: 7001,
      authToken: 'secret',
      autoRestoreOnStart: false,
      tunnels: [
        { id: 't-ok', name: 'ready-svc', type: 'tcp', localPort: 8080, remotePort: 18080, enabled: true },
        { id: 't-nolisten', name: 'idle-svc', type: 'tcp', localPort: 8081, remotePort: 18081, enabled: true },
        { id: 't-err', name: 'bad-svc', type: 'tcp', localPort: 8082, remotePort: 18082, enabled: true },
        { id: 'u-ok', name: 'udp-svc', type: 'udp', localPort: 5353, remotePort: 15353, enabled: true },
      ],
    },
    listeningPorts: new Set([8080]),
    adminStatusPayload: {
      tcp: [
        { name: 'ready-svc', type: 'tcp', status: 'running', err: '', remote_addr: '203.0.113.10:18080' },
        { name: 'idle-svc', type: 'tcp', status: 'running', err: '', remote_addr: '203.0.113.10:18081' },
        { name: 'bad-svc', type: 'tcp', status: 'start error', err: 'port already used', remote_addr: '' },
      ],
      udp: [
        { name: 'udp-svc', type: 'udp', status: 'running', err: '', remote_addr: '203.0.113.10:15353' },
      ],
    },
  });

  await h.invoke('runner:resumeAll');
  const states = await h.invoke('runner:pollHealth');
  assert.equal(states['t-ok'].proxyStatus, 'running');
  assert.equal(states['t-ok'].localListening, true);
  assert.equal(states['t-nolisten'].proxyStatus, 'running');
  assert.equal(states['t-nolisten'].localListening, false);
  assert.equal(states['t-err'].proxyStatus, 'start error');
  assert.equal(states['t-err'].proxyErr, 'port already used');
  assert.equal(states['u-ok'].proxyStatus, 'running');
  assert.equal(states['u-ok'].localListening, null);
});

test('默认打开软件不自动启动 frpc；仅当用户主动开启 autoRestoreOnStart 时才自动恢复', async () => {
  // 默认行为：不自动启动，需手动开启
  const hDefault = await launch({
    initialConfig: {
      serverAddr: '203.0.113.10',
      serverPort: 7001,
      authToken: 'secret',
      tunnels: [
        { id: 'legacy1', name: 'old-tcp', type: 'tcp', localPort: 3000, remotePort: 6081 },
      ],
    },
  });
  await flush();
  await flush();
  const defaultCfg = hDefault.invoke('cfg:get');
  assert.equal(defaultCfg.portOffset, 10000);
  assert.equal(defaultCfg.autoRestoreOnStart, false);
  assert.equal(defaultCfg.tunnels[0].enabled, true);
  assert.equal(hDefault.children.length, 0);

  // 开启 autoRestoreOnStart + 静默启动参数 -> 自动恢复并隐藏到托盘
  const hAuto = await launch({
    argv: ['electron', '.', '--silent'],
    initialConfig: {
      serverAddr: '203.0.113.10',
      serverPort: 7001,
      authToken: 'secret',
      autoRestoreOnStart: true,
      tunnels: [
        { id: 'legacy1', name: 'old-tcp', type: 'tcp', localPort: 3000, remotePort: 6081 },
      ],
    },
  });
  await flush();
  await flush();
  assert.equal(hAuto.window.visible, false);
  assert.equal(hAuto.trays.length, 1);
  assert.equal(hAuto.children.length, 1);
});

test('前端页面 DOM 元素 ID、Preload API 契约与苹果风图标资源完整一致', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const renderer = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');

  // 校验 renderer.js 引用的所有 $('id') 均存在于 index.html
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  const domRefs = [...new Set([...renderer.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]))];
  const missingIds = domRefs.filter(id => !htmlIds.has(id));
  assert.deepEqual(missingIds, []);

  // 校验 renderer.js 调用的所有 api.xxx() 均已在 preload.js 暴露
  const exposedApis = new Set([...preload.matchAll(/^\s+([a-zA-Z0-9_]+):\s*\(/gm)].map(m => m[1]));
  const usedApis = [...new Set([...renderer.matchAll(/\bapi\.([a-zA-Z0-9_]+)\s*\(/g)].map(m => m[1]))];
  const missingApis = usedApis.filter(name => !exposedApis.has(name));
  assert.deepEqual(missingApis, []);

  // 校验多尺寸苹果图标与 Windows ICO 存在且非空
  assert.ok(fs.statSync(path.join(root, 'build', 'icon.png')).size > 10000);
  assert.ok(fs.statSync(path.join(root, 'build', 'icon.ico')).size > 10000);

  // 校验受追踪前端文件未泄露私有公网 IP，且已清理旧版侧边栏 ID
  assert.doesNotMatch(html, /47\.104\./);
  assert.ok(![...htmlIds].some(id => id.startsWith('sidebar-')));

  // 校验 package.json 构建配置未被临时脚本污染
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.doesNotMatch(pkg.build.portable.artifactName, /Setup/i);
  assert.match(pkg.build.nsis.artifactName, /Setup/i);
});

test('首选数据目录遭遇 EPERM 不可写时自动降级到可写目录，确保开关与新增正常生效', async () => {
  const lockedRoot = path.join(__dirname, 'fake-localappdata', 'frpcbuddy');
  const h = await launch({
    flavorJson: { mode: 'personal', userDataDir: 'frpcbuddy' },
    readOnlyDirPrefixes: [lockedRoot],
    initialConfig: {
      serverAddr: '203.0.113.10',
      serverPort: 7001,
      authToken: 'secret',
      autoRestoreOnStart: false,
      tunnels: [
        { id: 't1', name: 'old-svc', type: 'tcp', localPort: 3000, remotePort: 13000, enabled: true },
      ],
    },
  });

  // userData 应已自动切离受限目录
  assert.notEqual(path.resolve(h.getUserDataPath()), path.resolve(lockedRoot));

  // 单条关闭与新增新端口均可正常保存生效
  const toggled = await h.invoke('tunnel:toggle', 't1', false);
  assert.equal(toggled.ok, true);
  assert.equal(toggled.cfg.tunnels[0].enabled, false);

  const added = await h.invoke('tunnel:upsert', {
    name: 'new-8080', type: 'tcp', localIP: '127.0.0.1', localPort: 8080, remotePort: 18080,
  }, { isNew: true, autoEnable: true });
  assert.equal(added.ok, true);
  assert.equal(added.tunnel.remotePort, 18080);
});

test('运行时磁盘保存抛出 EPERM 时 IPC 优雅返回失败对象而非未捕获异常', async () => {
  const h = await launch({
    failSaveWithEperm: true,
    initialConfig: {
      serverAddr: '203.0.113.10',
      serverPort: 7001,
      authToken: 'secret',
      autoRestoreOnStart: false,
      tunnels: [
        { id: 't1', name: 'svc', type: 'tcp', localPort: 8080, remotePort: 18080, enabled: true },
      ],
    },
  });

  const toggleRes = await h.invoke('tunnel:toggle', 't1', false);
  assert.equal(toggleRes.ok, false);
  assert.match(toggleRes.msg, /保存配置失败|EPERM/);

  const addRes = await h.invoke('tunnel:upsert', {
    name: 'api', type: 'tcp', localPort: 3000, remotePort: 13000,
  }, { isNew: true, autoEnable: true });
  assert.equal(addRes.ok, false);
  assert.match(addRes.msg, /保存配置失败|EPERM/);
});

test('页面就绪后优先弹出苹果风内嵌关闭弹窗（不弹原生框），支持取消、托盘与退出', async () => {
  const h = await launch();
  h.ipcMain.emit('win:rendererReady');
  h.invoke('frpc:start');

  // 重复点击关闭只推送一次 win:closePrompt，且不触发原生 dialog
  h.ipcMain.emit('win:close');
  h.window.close();
  assert.equal(h.dialogs.length, 0);
  const prompts = () => h.window.sent.filter(item => item.channel === 'win:closePrompt');
  assert.equal(prompts().length, 1);
  assert.equal(prompts()[0].payload.running, true);

  // 取消后可再次弹出
  await h.invoke('win:closeAction', 'cancel');
  assert.equal(h.window.visible, true);
  h.window.close();
  assert.equal(prompts().length, 2);

  // 选择最小化到托盘
  const trayRes = await h.invoke('win:closeAction', 'tray');
  assert.equal(trayRes.ok, true);
  assert.equal(h.window.visible, false);
  assert.equal(h.trays.length, 1);
  assert.equal(h.children[0].killCalls, 0);

  // 恢复窗口后选择直接退出
  h.trays[0].emit('click');
  h.window.close();
  await h.invoke('win:closeAction', 'quit');
  assert.equal(h.app.quitCalls, 1);
  assert.equal(h.children[0].killCalls, 1);
  assert.equal(h.window.destroyed, true);
});

test('内嵌关闭弹窗选择托盘失败时返回提示并保持窗口可再次关闭', async () => {
  const h = await launch({ trayFails: true });
  h.ipcMain.emit('win:rendererReady');
  h.window.close();
  const res = await h.invoke('win:closeAction', 'tray');
  assert.equal(res.ok, false);
  assert.match(res.msg, /托盘不可用/);
  assert.equal(h.window.visible, true);
  h.window.close();
  assert.equal(h.window.sent.filter(item => item.channel === 'win:closePrompt').length, 2);
});

test('关闭弹窗勾选记住选择后下次直接执行，且可在应用设置中随时改回询问或直接退出', async () => {
  const h = await launch();
  h.ipcMain.emit('win:rendererReady');
  h.invoke('frpc:start');

  // 1) 勾选记住但点击取消 -> 不修改 closeBehavior
  h.window.close();
  await h.invoke('win:closeAction', 'cancel', true);
  assert.equal(h.invoke('cfg:get').closeBehavior, 'ask');

  // 2) 勾选记住并选最小化到托盘 -> 持久化 closeBehavior='tray'
  h.window.close();
  await h.invoke('win:closeAction', 'tray', true);
  assert.equal(h.invoke('cfg:get').closeBehavior, 'tray');
  assert.equal(h.window.visible, false);
  assert.equal(h.trays.length, 1);

  // 3) 恢复窗口后再次点击关闭 -> 不再弹任何询问，直接进托盘
  h.trays[0].emit('click');
  const promptCountBefore = h.window.sent.filter(item => item.channel === 'win:closePrompt').length;
  h.window.close();
  assert.equal(h.window.sent.filter(item => item.channel === 'win:closePrompt').length, promptCountBefore);
  assert.equal(h.dialogs.length, 0);
  assert.equal(h.window.visible, false);

  // 4) 在应用设置中改为直接退出 -> 下次关闭不再弹窗直接退出并停止 frpc
  h.trays[0].emit('click');
  const saved = await h.invoke('settings:save', { closeBehavior: 'quit' });
  assert.equal(saved.ok, true);
  assert.equal(saved.cfg.closeBehavior, 'quit');
  h.window.close();
  assert.equal(h.app.quitCalls, 1);
  assert.equal(h.children[0].killCalls, 1);
  assert.equal(h.window.destroyed, true);
});

test('开机自启通过兼容启动器 Core.exe 运行时，自动将自启目标指向外层启动器 exe', async () => {
  const launcherExe = path.join(__dirname, 'fake-app', 'FrpcBuddy.exe');
  const coreExe = path.join(__dirname, 'fake-app', 'FrpcBuddyCore.exe');
  const h = await launch({
    execPath: coreExe,
    existingFiles: [launcherExe],
  });

  const saved = await h.invoke('settings:save', { launchAtLogin: true });
  assert.equal(saved.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(h.loginItemCalls.at(-1))), {
    openAtLogin: true,
    args: ['--silent'],
    path: launcherExe,
  });
});

test('默认手动新增（autoEnable=false）及待机态编辑/删除历史规则均不自动拉起 frpc', async () => {
  const h = await launch({
    initialConfig: {
      serverAddr: '203.0.113.10',
      serverPort: 7001,
      authToken: 'secret',
      autoRestoreOnStart: false,
      tunnels: [
        // 模拟旧版未携带 enabled 字段的规则（兼容迁移为 enabled=true，但软件处于待机态）
        { id: 'legacy-1', name: 'old-a', type: 'tcp', localPort: 8080, remotePort: 18080 },
        { id: 'legacy-2', name: 'old-b', type: 'tcp', localPort: 3000, remotePort: 13000 },
      ],
    },
  });

  // 1) 默认手动新增（autoEnable=false）-> 以关闭态加入且不启动 frpc
  const added = await h.invoke('tunnel:upsert', {
    name: 'manual-add', type: 'tcp', localIP: '127.0.0.1', localPort: 5173, remotePort: 15173,
  }, { isNew: true, autoEnable: false });
  assert.equal(added.ok, true);
  assert.equal(added.tunnel.enabled, false);
  assert.equal(h.children.length, 0);

  // 2) 待机未运行时编辑历史规则 -> 仅保存不启动 frpc
  const edited = await h.invoke('tunnel:upsert', {
    id: 'legacy-1', name: 'old-a-renamed', type: 'tcp', localIP: '127.0.0.1', localPort: 8080, remotePort: 18081, enabled: true,
  }, { isNew: false });
  assert.equal(edited.ok, true);
  assert.equal(h.children.length, 0);
  assert.equal(edited.cfg.tunnels.find(t => t.id === 'legacy-1').remotePort, 18081);

  // 3) 待机未运行时删除历史规则 -> 仅保存不启动 frpc
  const deleted = await h.invoke('tunnel:delete', 'legacy-2');
  assert.equal(deleted.ok, true);
  assert.equal(h.children.length, 0);
  assert.equal(deleted.cfg.tunnels.some(t => t.id === 'legacy-2'), false);

  // 4) 手动开启后，删除已关闭规则不触发多余热重载，编辑活跃规则触发热重载
  await h.invoke('runner:resumeAll');
  assert.equal(h.children.length, 1);
  const reloadsBefore = h.adminRequests.filter(req => req.path === '/api/reload').length;
  const delOff = await h.invoke('tunnel:delete', added.tunnel.id);
  assert.equal(delOff.ok, true);
  assert.equal(h.adminRequests.filter(req => req.path === '/api/reload').length, reloadsBefore);

  const editActive = await h.invoke('tunnel:upsert', {
    id: 'legacy-1', name: 'old-a-live', type: 'tcp', localIP: '127.0.0.1', localPort: 8080, remotePort: 18082, enabled: true,
  }, { isNew: false });
  assert.equal(editActive.ok, true);
  assert.equal(h.adminRequests.filter(req => req.path === '/api/reload').length, reloadsBefore + 1);
});

test('窗口最小化时触发关闭会自动还原并聚焦，确保内嵌关闭弹窗可见不锁死', async () => {
  const h = await launch();
  h.ipcMain.emit('win:rendererReady');
  h.window.minimize();
  h.window.hide();
  assert.equal(h.window.minimized, true);
  assert.equal(h.window.visible, false);

  h.window.close();
  assert.equal(h.window.minimized, false);
  assert.equal(h.window.visible, true);
  assert.equal(h.window.skipTaskbar, false);
  assert.ok(h.window.focusCalls >= 1);
  assert.equal(h.window.sent.filter(item => item.channel === 'win:closePrompt').length, 1);

  await h.invoke('win:closeAction', 'cancel');
  h.window.close();
  assert.equal(h.window.sent.filter(item => item.channel === 'win:closePrompt').length, 2);
});

test('托盘不可用时勾选记住最小化到托盘不持久化写死 closeBehavior，仍可重新弹窗退出', async () => {
  const h = await launch({ trayFails: true });
  h.ipcMain.emit('win:rendererReady');
  h.window.close();

  const res = await h.invoke('win:closeAction', 'tray', true);
  assert.equal(res.ok, false);
  assert.match(res.msg, /托盘不可用/);
  assert.equal(h.invoke('cfg:get').closeBehavior, 'ask');

  // 再次关闭依然会弹出内嵌确认框，不会陷入无法退出的死循环
  h.window.close();
  assert.equal(h.window.sent.filter(item => item.channel === 'win:closePrompt').length, 2);
  await h.invoke('win:closeAction', 'quit');
  assert.equal(h.app.quitCalls, 1);
});
