const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('notifier', {
  onEvent: (cb) => ipcRenderer.on('event:new', (_e, evt) => cb(evt)),
  onEventUpdate: (cb) => ipcRenderer.on('event:update', (_e, patch) => cb(patch)),
  onForegroundChange: (cb) => ipcRenderer.on('foreground:change', (_e, fg) => cb(fg)),
  onSessionActive: (cb) => ipcRenderer.on('session:active', (_e, sessionId) => cb(sessionId)),
  onHistoryInit: (cb) => ipcRenderer.on('history:init', (_e, list) => cb(list)),
  onHistoryAdd: (cb) => ipcRenderer.on('history:add', (_e, item) => cb(item)),
  onHistoryUpdate: (cb) => ipcRenderer.on('history:update', (_e, patch) => cb(patch)),
  requestHistory: () => ipcRenderer.send('history:request'),
  setHover: (hovering) => ipcRenderer.send('capsule:hover', hovering),
  setMouseRegion: (has) => ipcRenderer.send('capsule:mouse-region', has),
  clickCapsule: (evt) => ipcRenderer.send('capsule:click', evt),
  claudeStatus: () => ipcRenderer.invoke('claude:status'),
  claudeConnect: () => ipcRenderer.invoke('claude:connect'),
  claudeDisconnect: () => ipcRenderer.invoke('claude:disconnect'),
  claudeTest: () => ipcRenderer.send('claude:test'),
  relayStatus: () => ipcRenderer.invoke('relay:status'),
  appVersion: () => ipcRenderer.invoke('app:version'),
  relaySave: (cfg) => ipcRenderer.invoke('relay:save', cfg),
  relayTest: () => ipcRenderer.invoke('relay:test'),
});
