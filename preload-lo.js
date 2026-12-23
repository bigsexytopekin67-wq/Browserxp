// Minimal bridge for the LibreOffice popup: state, launch and pick only, so
// the popup page gets no access to the rest of the Photon API surface.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('photon', {
  lo: {
    state: () => ipcRenderer.invoke('lo:state'),
    launch: (req) => ipcRenderer.invoke('lo:launch', req),
    pick: () => ipcRenderer.invoke('lo:pick'),
  },
});
