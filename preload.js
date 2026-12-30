'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // 配置与设置
  getCfg: () => ipcRenderer.invoke('cfg:get'),
  setCfg: (cfg) => ipcRenderer.invoke('cfg:set', cfg),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),

  // 单条映射与批量管理（均在主进程内原子校验并触发无感热重载）
  toggleTunnel: (id, enabled) => ipcRenderer.invoke('tunnel:toggle', id, enabled),
  upsertTunnel: (tunnel, options) => ipcRenderer.invoke('tunnel:upsert', tunnel, options),
  batchAddTunnels: (items) => ipcRenderer.invoke('tunnel:batchAdd', items),
  deleteTunnel: (id) => ipcRenderer.invoke('tunnel:delete', id),

  // 全局运行控制与健康探测
  pauseAll: () => ipcRenderer.invoke('runner:pauseAll'),
  resumeAll: () => ipcRenderer.invoke('runner:resumeAll'),
  pollHealth: () => ipcRenderer.invoke('runner:pollHealth'),
  clearLogs: () => ipcRenderer.invoke('logs:clear'),

  // 兼容接口与系统能力
  pickExe: () => ipcRenderer.invoke('frpc:pickExe'),
  start: () => ipcRenderer.invoke('frpc:start'),
  stop: () => ipcRenderer.invoke('frpc:stop'),
  status: () => ipcRenderer.invoke('frpc:status'),
  tomlPath: () => ipcRenderer.invoke('toml:path'),
  exportToml: () => ipcRenderer.invoke('toml:export'),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),

  // 返回取消订阅函数，页面重载或切换时不会积累监听器。
  onLog: (cb) => {
    const listener = (_event, data) => cb(typeof data === 'string' ? data : data.line, data);
    ipcRenderer.on('frpc:log', listener);
    return () => ipcRenderer.removeListener('frpc:log', listener);
  },
  onStatus: (cb) => {
    const listener = (_event, status) => cb(status);
    ipcRenderer.on('frpc:status', listener);
    return () => ipcRenderer.removeListener('frpc:status', listener);
  },
  onClosePrompt: (cb) => {
    const listener = (_event, info) => cb(info);
    ipcRenderer.on('win:closePrompt', listener);
    return () => ipcRenderer.removeListener('win:closePrompt', listener);
  },

  // 窗口与外部链接
  notifyRendererReady: () => ipcRenderer.send('win:rendererReady'),
  submitCloseAction: (action, remember = false) => ipcRenderer.invoke('win:closeAction', action, remember),
  min: () => ipcRenderer.send('win:min'),
  max: () => ipcRenderer.send('win:max'),
  close: () => ipcRenderer.send('win:close'),
  openExternal: (url) => ipcRenderer.send('shell:openExternal', url),
});
