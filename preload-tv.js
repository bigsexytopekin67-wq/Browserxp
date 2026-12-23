// Minimal Photon bridge for the TV popup. Only TV actions are exposed, so
// the third-party Xumo pages that share this window never see the full
// Photon API surface (tabs, torrents, downloads, ...).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('photon', {
  tv: {
    list: () => ipcRenderer.invoke('tv:list'),
    watch: (url) => ipcRenderer.invoke('tv:watch', url),
    guide: () => ipcRenderer.invoke('tv:guide'),
    state: () => ipcRenderer.invoke('tv:state'),
    pipChanged: (inPip) => ipcRenderer.invoke('tv:pip-changed', inPip),
    year: (type, slug, id) => ipcRenderer.invoke('tv:year', type, slug, id),
    seasons: (slug, id) => ipcRenderer.invoke('tv:seasons', slug, id),
    playEpisode: (showSlug, showId, epTitle) => ipcRenderer.invoke('tv:play-episode', showSlug, showId, epTitle),
  },
});
