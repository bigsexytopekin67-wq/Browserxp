// Preload — safe bridge between toolbar UI and main process.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('photon', {
  tabs: {
    list: () => ipcRenderer.invoke('tabs:list'),
    create: (url) => ipcRenderer.invoke('tabs:new', url),
    show: (id) => ipcRenderer.invoke('tabs:show', id),
    close: (id) => ipcRenderer.invoke('tabs:close', id),
    move: (id, beforeId) => ipcRenderer.invoke('tabs:move', id, beforeId),
    detach: (id) => ipcRenderer.invoke('tabs:detach', id),
    menu: (id) => ipcRenderer.invoke('tabs:menu', id),
    search: () => ipcRenderer.invoke('tabs:search'),
    onUpdate: (cb) => ipcRenderer.on('tabs:update', (_e, data) => cb(data)),
  },
  onEffects: (cb) => ipcRenderer.on('chrome:effects', (_e, data) => cb(data)),
  nav: {
    go: (url) => ipcRenderer.invoke('nav:go', url),
    back: () => ipcRenderer.invoke('nav:back'),
    forward: () => ipcRenderer.invoke('nav:forward'),
    reload: () => ipcRenderer.invoke('nav:reload'),
    home: () => ipcRenderer.invoke('nav:home'),
    toggleExtensions: () => ipcRenderer.invoke('nav:toggle-extensions'),
    onState: (cb) => ipcRenderer.on('nav:state', (_e, s) => cb(s)),
  },
  ext: {
    list: () => ipcRenderer.invoke('ext:list'),
    loadUnpacked: () => ipcRenderer.invoke('ext:load-unpacked'),
    remove: (id) => ipcRenderer.invoke('ext:remove', id),
    // Toolbar 🔢: open a bundled extension's popup in the anchored window.
    togglePopup: (name, anchor) => ipcRenderer.invoke('ext:toggle-popup', name, anchor),
  },
  // Visited-page history + Google omnibox suggestions (Chrome-style dropdown).
  hist: {
    query: (q, limit) => ipcRenderer.invoke('history:query', q, limit),
  },
  omni: {
    suggest: (q) => ipcRenderer.invoke('omni:suggest', q),
    // Suggestion dropdown overlay (mirrors the toolbar's #omnisug DOM above
    // the page view; see the omni:sg-* handlers in main.js).
    sgShow: (p) => ipcRenderer.invoke('omni:sg-show', p),
    sgHide: () => { try { ipcRenderer.send('omni:sg-hide'); } catch { /* ignore */ } },
    onPicked: (cb) => ipcRenderer.on('omni:sg-picked', (_e, i) => cb(i)),
  },
  diag: {
    gpu: () => ipcRenderer.invoke('diag:gpu'),
    flags: () => ipcRenderer.invoke('diag:flags'),
  },
  layout: { reportHeight: (h) => ipcRenderer.send('layout:toolbar-height', h) },
  shell: { open: (url) => ipcRenderer.invoke('shell:open', url) },
  menu: {
    bookmarks: (items) => ipcRenderer.invoke('menu:bookmarks', items),
    main: () => ipcRenderer.invoke('menu:main'),
  },
  // about:import asks the toolbar (the one bookmark store) to merge an
  // import or hand over the current list for export.
  bookmarks: {
    onAsk: (cb) => ipcRenderer.on('bookmarks:ask', (_e, data) => cb(data)),
    answer: (id, res) => ipcRenderer.send('bookmarks:answer', id, res),
  },
  media: {
    togglePlayer: (anchor) => ipcRenderer.invoke('media:toggle-player', anchor),
  },
  tv: {
    panel: (anchor) => ipcRenderer.invoke('tv:panel', anchor),
  },
  lo: {
    panel: (anchor) => ipcRenderer.invoke('lo:panel', anchor),
  },
  imgconv: {
    panel: (anchor) => ipcRenderer.invoke('imgconv:panel', anchor),
  },
  ups: {
    panel: (anchor) => ipcRenderer.invoke('ups:panel', anchor),
  },
  transfer: {
    panel: (anchor) => ipcRenderer.invoke('transfer:panel', anchor),
  },
  qb: {
    // mode: 'open' | 'close' | undefined (toggle)
    togglePanel: (anchor, mode) => ipcRenderer.invoke('qb:panel', anchor, mode),
    onAdded: (cb) => ipcRenderer.on('qb:added', (_e, target) => cb(target)),
    list: () => ipcRenderer.invoke('qb:list'),
    start: () => ipcRenderer.invoke('qb:start'),
    add: (target) => ipcRenderer.invoke('qb:add', target),
    action: (action, hash) => ipcRenderer.invoke('qb:action', action, hash),
    openPath: (p) => ipcRenderer.invoke('qb:open-path', p),
  },
  dl: {
    // mode: 'open' | 'close' | undefined (toggle) — dropdown under the button
    panel: (anchor, mode) => ipcRenderer.invoke('dl:panel', anchor, mode),
    list: () => ipcRenderer.invoke('dl:list'),
    onUpdate: (cb) => ipcRenderer.on('dl:update', (_e, l) => cb(l)),
    reveal: (id) => ipcRenderer.invoke('dl:reveal', id),
    remove: (id) => ipcRenderer.invoke('dl:remove', id),
    clearDone: () => ipcRenderer.invoke('dl:clear'),
    cancel: (id) => ipcRenderer.invoke('dl:cancel', id),
  },
  perm: {
    panel: (anchor, origin) => ipcRenderer.invoke('perm:panel', anchor, origin),
    get: (origin) => ipcRenderer.invoke('perm:get', origin),
    set: (origin, feature, state) => ipcRenderer.invoke('perm:set', origin, feature, state),
    reset: (origin) => ipcRenderer.invoke('perm:reset', origin),
    onShow: (cb) => ipcRenderer.on('perm:show', (_e, d) => cb(d)),
  },
  // UI theme (chrome colors/textures). Settings sets it; every window applies it.
  uiTheme: {
    get: () => ipcRenderer.invoke('ui:get'),
    onChanged: (cb) => ipcRenderer.on('ui:changed', (_e, id) => cb(id)),
  },
});
