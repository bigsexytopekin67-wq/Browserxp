const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('photonTasks', {
  read: mode => ipcRenderer.invoke('tasks:read', mode),
  act: (action, id) => ipcRenderer.invoke('tasks:action', action, id),
  onMode: fn => ipcRenderer.on('tasks:mode', (_e, mode) => fn(mode)),
  onTheme: fn => ipcRenderer.on('ui:changed', (_e, theme) => fn(theme)),
});
