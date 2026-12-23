// Compat shims for extension background hosts (hidden views).
// Runs FIRST (preload, shared window: contextIsolation is OFF on host views).
// Fills ONLY gaps in Electron's extension APIs; never overrides working ones.
// Tab state is fed live from main via 'photon-tabs-feed' IPC.
const { ipcRenderer } = require('electron');

(function () {
  const C = window.chrome;
  if (!C) return;

  // ---- live tab table (real webContents ids, matching message senders) ----
  const tabsById = new Map(); // id -> { id, url, title, active }
  let activeId = -1;

  function snapshot() {
    return [...tabsById.values()].map((t) => ({ ...t }));
  }
  function matchQuery(q, list) {
    q = q || {};
    return list.filter((t) => {
      if (q.active !== undefined && !!t.active !== !!q.active) return false;
      if (q.url !== undefined) {
        const patterns = Array.isArray(q.url) ? q.url : [q.url];
        if (!patterns.some((p) => urlMatch(p, t.url || ''))) return false;
      }
      if (q.title !== undefined && t.title !== q.title) return false;
      return true;
    });
  }
  function urlMatch(pattern, url) {
    // minimal match-pattern support: exact, prefix*, *suffix, *contains*
    try {
      if (pattern === '<all_urls>') return /^https?:/.test(url);
      const re = new RegExp('^' + pattern.split('*').map(escapeRe).join('.*') + '$');
      return re.test(url);
    } catch { return false; }
  }
  function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  ipcRenderer.on('photon-tabs-feed', (_e, msg) => {
    if (!msg) return;
    if (msg.kind === 'tab') {
      tabsById.set(msg.tab.id, { id: msg.tab.id, url: msg.tab.url || '', title: msg.tab.title || '', active: msg.tab.id === activeId });
    } else if (msg.kind === 'active') {
      activeId = msg.tabId;
      for (const t of tabsById.values()) t.active = (t.id === activeId);
    } else if (msg.kind === 'removed') {
      tabsById.delete(msg.tabId);
    }
  });

  // Seed the table immediately so query/getAll work before any event arrives.
  try {
    ipcRenderer.invoke('sb:tabs-snapshot').then((snap) => {
      if (!snap) return;
      activeId = snap.activeId;
      for (const t of snap.tabs || []) {
        tabsById.set(t.id, { id: t.id, url: t.url || '', title: t.title || '', active: t.id === activeId });
      }
    }).catch(() => {});
  } catch {}

  // ---- tiny event helper ----
  function makeEvent() {
    const ls = new Set();
    return {
      addListener: (cb) => { if (typeof cb === 'function') ls.add(cb); },
      removeListener: (cb) => { ls.delete(cb); },
      hasListener: (cb) => ls.has(cb),
      _emit: (...a) => { for (const cb of [...ls]) { try { cb(...a); } catch (e) { console.error(e); } } },
    };
  }

  // ---- chrome.tabs gaps ----
  try {
    C.tabs = C.tabs || {};
    if (typeof C.tabs.create !== 'function') {
      C.tabs.create = (props) => ipcRenderer.invoke('sb:tabs-create', props || {});
    }
    // Override query: ours understands active/currentWindow/url with REAL ids.
    const nativeQuery = C.tabs.query && C.tabs.query.bind(C.tabs);
    C.tabs.query = (queryInfo, cb) => {
      const run = () => {
        let list = snapshot();
        if (queryInfo && queryInfo.currentWindow) {
          // single-window app: everything is current-window
        }
        list = matchQuery(queryInfo, list);
        return list;
      };
      if (typeof cb === 'function') {
        try { cb(run()); } catch (e) { console.error(e); }
        return undefined;
      }
      // try native as fallback only if ours is empty? No — ours is authoritative.
      if (nativeQuery) {
        try {
          const r = nativeQuery(queryInfo || {});
          if (r && r.then) return r.then((nl) => (nl && nl.length ? nl : run())).catch(() => run());
        } catch { /* fall through */ }
      }
      return Promise.resolve(run());
    };
    if (!C.tabs.onUpdated || !C.tabs.onUpdated.addListener) {
      C.tabs.onUpdated = makeEvent();
    } else {
      // Wrap native: also emit ours (native rarely fires in Electron).
      const ev = makeEvent();
      const origAdd = C.tabs.onUpdated.addListener.bind(C.tabs.onUpdated);
      C.tabs.onUpdated = { ...C.tabs.onUpdated, addListener: (cb) => { origAdd(cb); ev.addListener(cb); }, removeListener: (cb) => ev.removeListener(cb), hasListener: (cb) => ev.hasListener(cb), _emit: (...a) => ev._emit(...a) };
    }
    C.tabs._photonEmit = (changeInfo, tab) => {
      try { C.tabs.onUpdated._emit && C.tabs.onUpdated._emit(tab.id, changeInfo, tab); } catch {}
    };
  } catch {}

  // ---- chrome.windows ----
  try {
    if (!C.windows) {
      C.windows = {
        getAll: (opts, cb) => {
          const w = [{ id: 1, focused: true, incognito: false, tabs: snapshot() }];
          if (typeof cb === 'function') { cb(w); return undefined; }
          if (opts && typeof opts.then === 'undefined' && typeof opts === 'function') { opts(w); return undefined; }
          return Promise.resolve(w);
        },
      };
    }
  } catch {}

  // ---- chrome.webNavigation ----
  try {
    if (!C.webNavigation) {
      C.webNavigation = { onCommitted: makeEvent(), onCompleted: makeEvent(), onHistoryStateUpdated: makeEvent() };
    }
  } catch {}

  // ---- chrome.contentScripts ----
  try {
    if (!C.contentScripts) {
      C.contentScripts = {
        register: () => Promise.resolve({ unregister: () => Promise.resolve(), update: () => Promise.resolve() }),
      };
    }
  } catch {}

  // ---- chrome.permissions (we grant everything; app has full host access) ----
  try {
    if (!C.permissions) {
      C.permissions = {
        contains: () => Promise.resolve(true),
        request: () => Promise.resolve(true),
        remove: () => Promise.resolve(false),
      };
    }
  } catch {}

  // ---- chrome.storage.sync (exists as a stub that throws; alias to local) ----
  try {
    if (C.storage && C.storage.local && C.storage.sync) {
      const local = C.storage.local;
      for (const m of ['get', 'set', 'remove', 'clear', 'getBytesInUse']) {
        if (typeof local[m] === 'function') {
          C.storage.sync[m] = local[m].bind(local);
        }
      }
      if (local.onChanged) {
        try { C.storage.sync.onChanged = local.onChanged; } catch {}
      }
    }
  } catch {}

  // ---- chrome.runtime.onMessageExternal (exists per probe, keep + ensure shape) ----
  try {
    if (C.runtime && !C.runtime.onMessageExternal) {
      C.runtime.onMessageExternal = makeEvent();
    }
  } catch {}

  // ---- forward main tab feed into local dispatchers ----
  ipcRenderer.on('photon-tabs-feed', (_e, msg) => {
    try {
      if (msg && msg.kind === 'tab' && C.tabs && C.tabs._photonEmit) {
        const t = tabsById.get(msg.tab.id);
        if (t) {
          C.tabs._photonEmit({ status: 'complete', url: t.url }, { ...t });
          if (C.webNavigation && C.webNavigation.onCommitted && C.webNavigation.onCommitted._emit) {
            C.webNavigation.onCommitted._emit({ tabId: t.id, url: t.url, frameId: 0 });
          }
        }
      }
    } catch {}
  });
})();
