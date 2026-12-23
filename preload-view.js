// Preload for tab contents (WebContentsView).
// Privileged bridges stay scoped: extension manager ONLY on our bundled
// about:extensions page, password manager ONLY on about:passwords, and the
// login detector (save-only, no read API) on http(s) pages.
const { contextBridge, ipcRenderer } = require('electron');

// Themed page CSS at document_start: scrollbar rules plus the Live Start
// Page widget color variables (--pw-*). Beats the first paint so the
// native grey Chromium bar never flashes for a frame before main's
// dom-ready insertCSS lands and the start-page pills have their colors
// before first paint. One tiny sync IPC per navigation.
try {
  const __sbCss = ipcRenderer.sendSync('photon:page-sb-css');
  if (__sbCss && typeof document !== 'undefined') {
    const __sbEl = document.createElement('style');
    __sbEl.textContent = __sbCss;
    (document.head || document.documentElement).appendChild(__sbEl);
  }
} catch { /* ignore */ }

function ownPageName() {
  try {
    // Bundled pages load over file:// or the loopback server — match by
    // path either way (the server only ever serves our own files).
    const href = (window.location.href || '').replace(/\\/g, '/');
    if (location.protocol !== 'file:') {
      return location.hostname === '127.0.0.1' && location.pathname === '/pages/newtab.html' ? 'home' : null;
    }
    if (href.includes('/pages/extensions.html')) return 'extensions';
    if (href.includes('/pages/passwords.html')) return 'passwords';
    if (href.includes('/pages/payments.html')) return 'payments';
    if (href.includes('/pages/import.html') || href.includes('/pages/transfer.html')) return 'import';
    if (href.includes('/pages/bookmarks.html')) return 'bookmarks';
    if (href.includes('/pages/downloads.html')) return 'downloads';
    if (href.includes('/pages/newtab.html')) return 'home';
    if (href.includes('/pages/settings.html')) return 'settings';
  } catch { /* ignore */ }
  return null;
}

if (ownPageName() === 'extensions') {
  contextBridge.exposeInMainWorld('photonExt', {
    list: () => ipcRenderer.invoke('ext:list'),
    menu: () => ipcRenderer.invoke('ext:menu'),
    open: (id, page) => ipcRenderer.invoke('ext:open', id, page),
    loadUnpacked: () => ipcRenderer.invoke('ext:load-unpacked'),
    remove: (id) => ipcRenderer.invoke('ext:remove', id),
    setEnabled: (id, on) => ipcRenderer.invoke('ext:set-enabled', id, !!on),
    bake: (id) => ipcRenderer.invoke('ext:bake', id),
    packaged: () => ipcRenderer.invoke('app:packaged'),
  });
}

if (ownPageName() === 'payments') {
  contextBridge.exposeInMainWorld('photonPay', {
    list: () => ipcRenderer.invoke('paym:list'),
    add: (data) => ipcRenderer.invoke('paym:add', data),
    remove: (id) => ipcRenderer.invoke('paym:remove', id),
    reveal: (id) => ipcRenderer.invoke('paym:reveal', id),
    settings: () => ipcRenderer.invoke('paym:settings'),
    setSettings: (saveFill) => ipcRenderer.invoke('paym:settings', { saveFill: !!saveFill }),
  });
}

if (ownPageName() === 'passwords') {
  contextBridge.exposeInMainWorld('photonPass', {
    list: () => ipcRenderer.invoke('pass:list'),
    add: (data) => ipcRenderer.invoke('pass:add', data),
    remove: (host, username) => ipcRenderer.invoke('pass:remove', host, username),
    reveal: (host, username) => ipcRenderer.invoke('pass:reveal', host, username),
    update: (data) => ipcRenderer.invoke('pass:update', data),
    settings: () => ipcRenderer.invoke('pass:settings'),
    setSettings: (ask) => ipcRenderer.invoke('pass:settings', { ask: !!ask }),
  });
}

if (ownPageName() === 'import') {
  contextBridge.exposeInMainWorld('photonImp', {
    sources: () => ipcRenderer.invoke('imp:sources'),
    importBookmarks: (src) => ipcRenderer.invoke('imp:import-bookmarks', src || {}),
    applyBookmarks: (items) => ipcRenderer.invoke('imp:apply-bookmarks', items),
    exportBookmarks: (fmt, p) => ipcRenderer.invoke('imp:export-bookmarks', fmt, p || ''),
    importPasswords: (p) => ipcRenderer.invoke('imp:import-passwords', p || ''),
    exportPasswords: (p) => ipcRenderer.invoke('imp:export-passwords', p || ''),
    listPasswords: () => ipcRenderer.invoke('pass:list'),
    bmCount: () => ipcRenderer.invoke('imp:bm-count'),
    transferImport: (opts) => ipcRenderer.invoke('imp:transfer-import', opts || {}),
    transferExport: (opts) => ipcRenderer.invoke('imp:transfer-export', opts || {}),
  });
}

if (ownPageName() === 'bookmarks') {
  contextBridge.exposeInMainWorld('photonBm', {
    list: () => ipcRenderer.invoke('bm:list'),
    remove: (url) => ipcRenderer.invoke('bm:remove', url),
    open: (url) => ipcRenderer.invoke('bm:open', url),
  });
}

if (ownPageName() === 'downloads') {
  contextBridge.exposeInMainWorld('photonDl', {
    list: () => ipcRenderer.invoke('dl:list'),
    onUpdate: (cb) => ipcRenderer.on('dl:update', (_e, l) => cb(l)),
    // The popup keeps backgroundThrottling off, so visibilitychange never
    // fires on hide/show; main pushes an explicit signal when the panel opens.
    onShown: (cb) => ipcRenderer.on('dl:panel-shown', () => cb()),
    reveal: (id) => ipcRenderer.invoke('dl:reveal', id),
    remove: (id) => ipcRenderer.invoke('dl:remove', id),
    clearDone: () => ipcRenderer.invoke('dl:clear'),
    cancel: (id) => ipcRenderer.invoke('dl:cancel', id),
    // Converter: active-tab qualities, local file picker, page download,
    // local ffmpeg conversion.
    ctx: (retry = false) => ipcRenderer.invoke('dl:ctx', retry === true),
    tools: (check = false) => ipcRenderer.invoke('dl:tools', check === true),
    pick: () => ipcRenderer.invoke('dl:pick'),
    start: (url, sel) => ipcRenderer.invoke('dl:start', url, sel),
    convert: (file, target) => ipcRenderer.invoke('dl:conv', file, target),
  });
}

if (ownPageName() === 'settings') {
  contextBridge.exposeInMainWorld('photonSettings', {
    performance: () => ipcRenderer.invoke('performance:get'),
    update: (patch) => ipcRenderer.invoke('performance:set', patch),
    onChange: (cb) => ipcRenderer.on('performance:changed', (_e, state) => cb(state)),
    onTheme: (cb) => ipcRenderer.on('ui:changed', (_e, id) => cb(id)),
    sweepNow: () => ipcRenderer.invoke('td:sweep'),
    nfxQuality: () => ipcRenderer.invoke('nfx:get'),
    setNfxQuality: (q) => ipcRenderer.invoke('nfx:set', q),
    uiThemes: () => ipcRenderer.invoke('ui:themes'),
    uiTheme: () => ipcRenderer.invoke('ui:get'),
    setUiTheme: (id) => ipcRenderer.invoke('ui:set', id),
    defaultBrowser: () => ipcRenderer.invoke('defaultBrowser:get'),
    locationAccess: () => ipcRenderer.invoke('set:location-access'),
    geo: (action, key, value) => ipcRenderer.invoke('set:geo', action, key, value),
    setDefaultBrowser: () => ipcRenderer.invoke('defaultBrowser:set'),
    // Tools section rows: former overflow-menu entries (set:tool in main).
    tool: (key) => ipcRenderer.invoke('set:tool', key),
  });
}

// Voice search for the home page only: google() sends page-captured mic PCM
// to the main-side Google Web Speech client ("Google's mic"); prime/result/
// cancel drive the offline PC engines kept as fallback. Audio leaves the box
// only on the Google path.
if (ownPageName() === 'home') {
  ipcRenderer.on('home:power', (_e, on) => {
    document.documentElement.toggleAttribute('data-wallpaper-paused', !on);
    window.dispatchEvent(new Event('photon-power'));
  });
  contextBridge.exposeInMainWorld('photonVoice', {
    prime: () => ipcRenderer.invoke('voice:prime'),
    result: () => ipcRenderer.invoke('voice:result'),
    cancel: () => ipcRenderer.invoke('voice:cancel'),
    google: (b64, rate) => ipcRenderer.invoke('voice:google', b64, rate),
  });
  // Shuffled offline scenery pack (photos + clips) for the home tab.
  contextBridge.exposeInMainWorld('photonScene', {
    list: () => ipcRenderer.invoke('scene:list'),
  });
}

// Same Google voice bridge for unpacked-extension pages (Live Start Page
// mic). chrome-extension:// is our own bundle, not a website — google() only,
// no offline engines. photon-shim's SpeechRecognition polyfill calls this.
try {
  if ((window.location.protocol || '') === 'chrome-extension:') {
    contextBridge.exposeInMainWorld('photonVoice', {
      google: (b64, rate) => ipcRenderer.invoke('voice:google', b64, rate),
    });
  }
} catch { /* ignore */ }

// Home search results over the live wallpaper: the Live Start Page new tab
// keeps its own search box, but Enter routes here (photonHome.search in
// search.js) and main runs the Google results inline in a transparent
// WebContentsView layered over this page instead of opening a tab. The mode
// class slides #search-container up to the Google bar's position; the strip
// meter reports the box's (and its suggestion list's) bottom edge so main can
// lay the results view out exactly below it.
try {
  const __hsHref = (window.location.href || '').replace(/\\/g, '/');
  if (__hsHref.startsWith('chrome-extension://') && __hsHref.includes('/pages/newtab/newtab.html')) {
    contextBridge.exposeInMainWorld('photonHome', {
      search: (q) => ipcRenderer.invoke('home:search', String(q || '')),
      lens: () => ipcRenderer.invoke('home:lens'),
      openUrl: (u) => ipcRenderer.invoke('home:open-url', String(u || '')),
      exit: () => ipcRenderer.invoke('home:exit'),
      // Per-process CPU/memory snapshot from main (perf:snapshot) - the
      // low-spec measurement harness drives it from here; regular pages get
      // no such bridge.
      perf: () => ipcRenderer.invoke('perf:snapshot'),
    });
    const hsStyle = document.createElement('style');
    hsStyle.id = 'photon-home-hs';
    hsStyle.textContent = `
      #search-container {
        transition: top .38s cubic-bezier(.4, 0, .2, 1), transform .38s cubic-bezier(.4, 0, .2, 1),
                    opacity .15s ease;
      }
      html.photon-hs-results #search-container {
        top: 14px !important;
        transform: translate(-50%, 0) !important;
      }
      /* Lens takeover (home:lensmode): while the overlay shows Google's Lens
         landing the home bar is Google-search UI that would otherwise sit
         above (and, before the card blooms, beside) the loading overlay -
         the "search showing through" pop. Fade it out for the whole Lens
         session. Opacity only: layout stays put so the strip meter still
         measures the box's edge for the overlay's bounds, and the box slides
         back to center and fades in again on close with no reflow. */
      html.photon-hs-lensmode #search-container {
        opacity: 0 !important;
        pointer-events: none !important;
      }
    `;
    const hsMount = () => (document.head || document.documentElement).appendChild(hsStyle);
    if (document.head) hsMount();
    else document.addEventListener('DOMContentLoaded', hsMount, { once: true });

    // Low-Spec mode (main.js lowSpec block): main pushes the state and each
    // renderer also pulls it once on load, so a fresh page never waits for a
    // broadcast. While on, this page drops its two backdrop-filter blurs —
    // the blur was doing most of the pills' legibility work, so an inset
    // scrim keeps them readable over a bright wallpaper — and the wallpaper
    // videos obey home:power. Measured: the looping wallpaper video was 84%
    // of idle CPU, and blurs are the most expensive thing a GPU-less machine
    // can be asked to composite.
    const lsCss = document.createElement('style');
    lsCss.id = 'photon-lowspec-css';
    lsCss.textContent = `
      html.photon-lowspec #search-input-box,
      html.photon-lowspec .header-weather:not(.header-weather-active) {
        backdrop-filter: none !important;
        -webkit-backdrop-filter: none !important;
        box-shadow: inset 0 0 0 9999px rgba(10, 12, 16, 0.3);
      }
    `;
    const lsMount = () => (document.head || document.documentElement).appendChild(lsCss);
    if (document.head) lsMount();
    else document.addEventListener('DOMContentLoaded', lsMount, { once: true });
    try {
      ipcRenderer.invoke('lowspec:get').then((r) => {
        document.documentElement.classList.toggle('photon-lowspec', !!(r && r.on));
      }).catch(() => {});
      ipcRenderer.on('lowspec:state', (_e, on) => {
        document.documentElement.classList.toggle('photon-lowspec', !!on);
      });
    } catch { /* ignore */ }

    // Wallpaper power: pause only the videos this handler paused (marked in
    // the dataset), so any user-started video elsewhere in the page is never
    // touched, and re-pause whatever the theme engine swaps in while power
    // is off. home:power is sent on tab switches and window minimize/restore.
    let phPower = true;
    function phPowerApply() {
      try {
        document.querySelectorAll('video').forEach((v) => {
          try {
            if (phPower) {
              if (v.dataset.photonPowerPaused) {
                delete v.dataset.photonPowerPaused;
                const p = v.play();
                if (p && typeof p.catch === 'function') p.catch(() => {});
              }
            } else if (!v.paused) {
              v.dataset.photonPowerPaused = '1';
              v.pause();
            }
          } catch { /* ignore */ }
        });
      } catch { /* ignore */ }
    }
    ipcRenderer.on('home:power', (_e, on) => {
      phPower = on !== false;
      phPowerApply();
    });
    // Catch theme swaps without scanning on each clock or widget mutation.
    document.addEventListener('play', (e) => {
      if (!phPower && e.target.tagName === 'VIDEO') phPowerApply();
    }, true);

    let hsLastStrip = -1;
    function hsStrip() {
      if (!document.documentElement.classList.contains('photon-hs-results')) return;
      const c = document.getElementById('search-container');
      if (!c) return;
      let bottom = 96;
      try {
        const r = c.getBoundingClientRect();
        bottom = Math.ceil(r.bottom) + 10;
        const sug = document.getElementById('search-suggestion');
        if (sug && getComputedStyle(sug).display !== 'none') {
          const sr = sug.getBoundingClientRect();
          if (sr.bottom + 10 > bottom) bottom = Math.ceil(sr.bottom) + 10;
        }
      } catch { /* keep the fallback */ }
      if (bottom === hsLastStrip) return;
      hsLastStrip = bottom;
      try { ipcRenderer.send('home:strip', bottom); } catch { /* ignore */ }
    }
    const stripObserver = new ResizeObserver(hsStrip);
    ipcRenderer.on('home:mode', (_e, on) => {
      stripObserver.disconnect();
      document.documentElement.classList.toggle('photon-hs-results', !!on);
      if (on) {
        for (const id of ['search-container', 'search-suggestion']) {
          const el = document.getElementById(id);
          if (el) stripObserver.observe(el);
        }
        hsLastStrip = -1;
        // Re-measure through the bar's slide transition and once more after
        // any late suggestion open/close settles, so the strip always snaps
        // back under the box instead of sticking inflated.
        setTimeout(hsStrip, 450);
        setTimeout(hsStrip, 1200);
      }
    });
    // Main says the overlay is on Google's Lens landing: hide the home bar
    // for the whole Lens session (cleared on exit and whenever the overlay
    // navigates to a regular results page, which wants the bar back).
    ipcRenderer.on('home:lensmode', (_e, on) => {
      document.documentElement.classList.toggle('photon-hs-lensmode', !!on);
    });
    // Main bounced a focus steal back to this page: restore the box so the
    // user's keystrokes keep landing where they expect. Never while the box
    // is hidden under Lens - focusing an invisible input would swallow
    // keystrokes with nothing on screen to show where they went.
    ipcRenderer.on('home:focus', () => {
      try {
        const de = document.documentElement;
        const i = document.getElementById('search-input');
        if (i && de.classList.contains('photon-hs-results') && !de.classList.contains('photon-hs-lensmode')) i.focus();
      } catch { /* ignore */ }
    });
    window.addEventListener('resize', hsStrip);
    document.addEventListener('transitionend', hsStrip, true);
    document.addEventListener('focusout', () => setTimeout(hsStrip, 220), true);
    // The suggestion list opening/closing changes what the strip must cover;
    // meter on edits and on its style/class churn (jQuery show/hide).
    document.addEventListener('input', () => setTimeout(hsStrip, 60), true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && document.documentElement.classList.contains('photon-hs-results')) {
        try { ipcRenderer.send('hs:exit'); } catch { /* ignore */ }
      }
    }, true);
  }
} catch { /* ignore */ }

if (/^https?:$/.test(location.protocol)) {
  // Track only the fact that the user edited a field, never its contents.
  const edited = (e) => {
    if (!e.isTrusted || !(e.target.isContentEditable || e.target.matches?.('input,textarea,select'))) return;
    ipcRenderer.send('tab:activity', 'edited');
    document.removeEventListener('input', edited, true);
    document.removeEventListener('change', edited, true);
  };
  document.addEventListener('input', edited, true);
  document.addEventListener('change', edited, true);
  document.addEventListener('enterpictureinpicture', () => ipcRenderer.send('tab:activity', 'pip', true), true);
  document.addEventListener('leavepictureinpicture', () => ipcRenderer.send('tab:activity', 'pip', false), true);
}

// Only run checkout and login detection on web pages. The local payment
// manager's Add card form must not trigger a checkout picker or save offer.
try {
  const proto = window.location.protocol || '';
  if (proto === 'http:' || proto === 'https:') {
    // Payment card detector (http/https pages only): mirrors the login
    // detector for checkout forms. Save-only offer plus a card picker — pages
    // can never read the vault back through this bridge; fills arrive via
    // the paym:fill message below.
    let cardOffered = false;
    let cardDropOpen = false;
    const cardField = (root) => {
      try {
        const scope = root || document;
        const byAc = scope.querySelector('input[autocomplete="cc-number"]');
        if (byAc) return byAc;
        const cands = scope.querySelectorAll('input[type="text"], input[type="tel"], input:not([type])');
        for (const el of cands) {
          try {
            const hay = [(el.name || ''), (el.id || ''), (el.getAttribute('placeholder') || ''), (el.getAttribute('aria-label') || '')].join(' ');
            if (/card.?num|cc-num|cardnumber|\bpan\b/i.test(hay)) return el;
          } catch { /* next */ }
        }
      } catch { /* ignore */ }
      return null;
    };
    const cardDigits = (el) => {
      try { return String((el && el.value) || '').replace(/\D/g, ''); } catch { return ''; }
    };
    const cardSiblings = () => {
      const out = { name: '', expMonth: '', expYear: '', cvc: '' };
      try {
        const pick = (sels) => {
          for (const s of sels) {
            const el = document.querySelector(s);
            if (el && el.value !== undefined) return el;
          }
          return null;
        };
        const nameEl = pick(['input[autocomplete="cc-name"]', 'input[name*="cardholder" i]', 'input[name*="card-name" i]', 'input[name*="name-on-card" i]']);
        if (nameEl) out.name = String(nameEl.value || '');
        let mm = '', yy = '';
        const mEl = pick(['select[autocomplete="cc-exp-month"]', 'input[autocomplete="cc-exp-month"]', 'select[name*="exp-month" i]', 'select[name*="expiry-month" i]', 'input[name*="exp-month" i]', 'select[name="month" i]', 'select[name="months" i]']);
        const yEl = pick(['select[autocomplete="cc-exp-year"]', 'input[autocomplete="cc-exp-year"]', 'select[name*="exp-year" i]', 'select[name*="expiry-year" i]', 'input[name*="exp-year" i]', 'select[name="year" i]', 'select[name="years" i]']);
        if (mEl) mm = String(mEl.value || '');
        if (yEl) yy = String(yEl.value || '');
        if (!mm || !yy) {
          const eEl = pick(['input[autocomplete="cc-exp"]', 'input[name*="expir" i]', 'input[name*="exp-date" i]', 'input[placeholder*="/" i]']);
          if (eEl) {
            const m2 = String(eEl.value || '').match(/(\d{1,2})\D+(\d{2,4})/);
            if (m2) { mm = m2[1]; yy = m2[2]; }
          }
        }
        if (yy && yy.length === 2) yy = '20' + yy;
        out.expMonth = mm.replace(/\D/g, '').slice(0, 2);
        out.expYear = yy.replace(/\D/g, '').slice(-4);
      } catch { /* ignore */ }
      return out;
    };
    const cardOffer = () => {
      if (cardOffered || cardDropOpen) return;
      try {
        const numEl = cardField();
        const digits = cardDigits(numEl);
        if (digits.length < 12 || digits.length > 19) return;
        cardOffered = true;
        const sib = cardSiblings();
        ipcRenderer.invoke('paym:offer', {
          host: window.location.hostname,
          number: digits, name: sib.name,
          expMonth: sib.expMonth, expYear: sib.expYear,
        }).then((res) => {
          if (!res || !res.ok) cardOffered = false;
        }).catch(() => { cardOffered = false; });
      } catch { /* ignore */ }
    };
    const cardRect = (el) => {
      try {
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 8) return null;
        let fav = '';
        try {
          const link = document.querySelector('link[rel*="icon"]');
          if (link) fav = link.href || '';
        } catch { /* ignore */ }
        return { x: r.left, y: r.top, w: r.width, h: r.height, fav };
      } catch { return null; }
    };
    document.addEventListener('submit', () => { cardOffer(); setTimeout(cardOffer, 400); }, true);
    document.addEventListener('keydown', (e) => {
      try {
        if (e.key === 'Enter' && e.target && cardField(e.target.form || document) === e.target) {
          cardOffer();
          setTimeout(cardOffer, 400);
        }
      } catch { /* ignore */ }
    }, true);
    document.addEventListener('click', (e) => {
      try {
        const el = e.target && e.target.closest
          ? e.target.closest('button, input[type="submit"], input[type="button"], [role="button"], [type="submit"]')
          : null;
        if (el) { cardOffer(); setTimeout(cardOffer, 700); }
      } catch { /* ignore */ }
    }, true);
    document.addEventListener('focusin', (e) => {
      try {
        const t = e.target;
        if (!t || t.tagName !== 'INPUT') return;
        const numEl = cardField(t.form || document);
        if (!numEl) return;
        // Already filled with a full card number — don't re-offer the picker.
        // It returns once the field is cleared.
        if (cardDigits(numEl).length >= 12) return;
        const r = cardRect(numEl);
        if (!r) return;
        cardDropOpen = true;
        ipcRenderer.invoke('paym:drop-open', { rect: { x: r.x, y: r.y, w: r.w, h: r.h }, fav: r.fav }).then((res) => {
          if (!res || !res.ok) cardDropOpen = false;
        }).catch(() => { cardDropOpen = false; });
      } catch { /* ignore */ }
    }, true);
    document.addEventListener('mousedown', (e) => {
      try {
        if (saveOpen) {
          saveOpen = false;
          ipcRenderer.send('pass:save-dismiss');
        }
      } catch { /* ignore */ }
      if (!cardDropOpen) return;
      cardDropOpen = false;
      ipcRenderer.send('paym:drop-close');
    }, true);
    // Poll fallback: focus events can be missed (already-focused fields,
    // background windows, framework-driven focus), so re-check the focused
    // element periodically. Cheap and idempotent via cardDropOpen.
    let cardPollAt = 0;
    let cardPoll;
    function checkCardFocus() {
      try {
        if (cardDropOpen || !document.hasFocus() || document.hidden) return;
        const now = Date.now();
        if (now - cardPollAt < 5000) return;
        const ae = document.activeElement;
        if (!ae || ae.tagName !== 'INPUT') return;
        const numEl = cardField(ae.form || document);
        if (!numEl) return;
        // Already filled — poll stays quiet until the field is cleared.
        if (cardDigits(numEl).length >= 12) return;
        const r = cardRect(numEl);
        if (!r) return;
        cardPollAt = now;
        cardDropOpen = true;
        ipcRenderer.invoke('paym:drop-open', { rect: { x: r.x, y: r.y, w: r.w, h: r.h }, fav: r.fav }).then((res) => {
          if (!res || !res.ok) cardDropOpen = false;
        }).catch(() => { cardDropOpen = false; });
      } catch { /* ignore */ }
    }
    function scheduleCardCheck() {
      clearInterval(cardPoll);
      if (document.hasFocus() && !document.hidden && document.activeElement?.tagName === 'INPUT') {
        cardPoll = setInterval(checkCardFocus, 2000);
      }
    }
    document.addEventListener('focusin', scheduleCardCheck, true);
    document.addEventListener('focusout', () => clearInterval(cardPoll), true);
    document.addEventListener('visibilitychange', scheduleCardCheck);
    window.addEventListener('focus', scheduleCardCheck);
    window.addEventListener('blur', () => clearInterval(cardPoll));
    ipcRenderer.on('paym:drop-state', (_ev, open) => { cardDropOpen = !!open; });
    ipcRenderer.on('paym:save-state', (_ev, open) => { cardSaveOpen = !!open; });
    let cardSaveOpen = false;
    // Fill from main only. Handles number / name / single expiry / split
    // month+year (inputs and selects) / CVC, with framework-safe setters.
    ipcRenderer.on('paym:fill', (_ev, card) => {
      try {
        if (!card) return;
        const setv = (el, v) => {
          if (v === undefined || v === null || v === '') return false;
          const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
          const tag = (el.tagName || '').toLowerCase();
          if (tag === 'select') {
            const want = String(v);
            let hit = false;
            for (const o of el.options) {
              if (o.value === want || o.text.trim() === want) { hit = true; break; }
            }
            if (!hit) {
              for (const o of el.options) {
                const digits = String(o.value || '').replace(/\D/g, '');
                if (digits && (digits === want || digits.replace(/^0/, '') === String(want).replace(/^0/, ''))) { hit = true; el.value = o.value; break; }
              }
            } else { el.value = want; }
            if (!hit && el.options.length) {
              const idx = Math.max(0, [...el.options].findIndex((o) => String(o.text || '').includes(String(want).slice(-2))));
              if (idx >= 0) el.value = el.options[idx].value;
            }
          } else if (d && d.set) d.set.call(el, v);
          else el.value = v;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        };
        const first = (sels) => {
          for (const s of sels) {
            try {
              const el = document.querySelector(s);
              if (el) return el;
            } catch { /* next */ }
          }
          return null;
        };
        const numEl = first(['input[autocomplete="cc-number"]'])
          || cardField(document);
        if (numEl && !numEl.value) setv(numEl, String(card.number || '').replace(/(\d{4})(?=\d)/g, '$1 '));
        const nameEl = first(['input[autocomplete="cc-name"]', 'input[name*="cardholder" i]', 'input[name*="card-name" i]', 'input[name*="name-on-card" i]']);
        if (nameEl && !nameEl.value) setv(nameEl, card.name);
        const mm = String(card.expMonth || '').replace(/\D/g, '').padStart(2, '0');
        let yy = String(card.expYear || '').replace(/\D/g, '');
        if (yy.length === 4) yy = yy;
        const numScope = (numEl && numEl.form) || document;
        const scoped = (sel) => {
          try {
            const el = numScope.querySelector(sel);
            if (el) return el;
          } catch { /* fall through */ }
          return null;
        };
        const mEl = first(['select[autocomplete="cc-exp-month"]', 'input[autocomplete="cc-exp-month"]', 'select[name*="exp-month" i]', 'input[name*="exp-month" i]'])
          || scoped('select[name="month" i], select[name="months" i], select[name*="expmonth" i]');
        const yEl = first(['select[autocomplete="cc-exp-year"]', 'input[autocomplete="cc-exp-year"]', 'select[name*="exp-year" i]', 'input[name*="exp-year" i]'])
          || scoped('select[name="year" i], select[name="years" i], select[name*="expyear" i]');
        if (mEl && yEl) {
          if (!mEl.value) setv(mEl, mm);
          if (!yEl.value) setv(yEl, yy.length === 2 ? '20' + yy : yy);
        } else {
          const eEl = first(['input[autocomplete="cc-exp"]', 'input[name*="expir" i]', 'input[name*="exp-date" i]']);
          if (eEl && !eEl.value && mm) {
            const short = (yy || '').slice(-2);
            setv(eEl, mm + '/' + short);
          }
        }
        const cvcEl = first(['input[autocomplete="cc-csc"]', 'input[name*="cvc" i]', 'input[name*="cvv" i]', 'input[name*="security-code" i]', 'input[name*="securitycode" i]']);
        if (cvcEl && !cvcEl.value) setv(cvcEl, card.cvc);
      } catch { /* ignore */ }
    });

    // Login detector (http/https pages only): on likely login submits, send the
    // entered credentials to main for a save offer. Save-only — pages can never
    // read anything back through this bridge.
    let offered = false;
    let dropOpen = false;   // main owns an account dropdown for this page
    let saveOpen = false;   // main shows the save-password bubble for this page
    let lastField = null;   // field the user focused (fill target after a pick)
    let pwEl = null;        // password input, remembered after a site un-masks it (type flips to text)
    const offer = () => {
      if (offered || dropOpen) return;
      try {
        let pw = document.querySelector('input[type="password"]');
        if (!pw && pwEl && pwEl.isConnected && pwEl.tagName === 'INPUT' && pwEl.value) pw = pwEl;
        if (!pw || !pw.value) return;
        pwEl = pw;
        const scope = pw.form || document;
        const userEl = scope.querySelector('input[type="email"]')
          || scope.querySelector('input[autocomplete="username"]')
          || scope.querySelector('input[name*="user" i]')
          || scope.querySelector('input[name*="login" i]')
          || scope.querySelector('input[name*="email" i]')
          || scope.querySelector('input[type="text"]')
          || scope.querySelector('input:not([type])')
          || document.querySelector('input[type="email"]');
        offered = true;
        ipcRenderer.invoke('pass:offer', {
          host: window.location.hostname,
          username: userEl && userEl.value ? userEl.value : '',
          password: pw.value,
        }).then((res) => {
          // If main couldn't show the dialog (or suppressed it), allow a
          // later attempt on this page to try again.
          if (res && res.ok === false) offered = false;
        }).catch(() => { offered = false; });
      } catch { /* ignore */ }
    };
    // Offer SYNCHRONOUSLY on submit/Enter/click: classic logins navigate
    // away within a few hundred ms, destroying the page (and any pending
    // timer) before a delayed offer would fire. The invoke reaches main
    // immediately, so the dialog survives the navigation. The short retry
    // still catches SPAs that fill values a beat later.
    document.addEventListener('submit', () => { offer(); setTimeout(offer, 400); }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      try {
        const t = e.target;
        if (t && (t.type === 'password' || t === pwEl || (t.form && (t.form.querySelector('input[type="password"]') || (pwEl && pwEl.isConnected && t.form.contains(pwEl)))))) {
          offer();
          setTimeout(offer, 400);
        }
      } catch { /* ignore */ }
    }, true);
    document.addEventListener('click', (e) => {
      try {
        const el = e.target && e.target.closest
          ? e.target.closest('button, input[type="submit"], input[type="button"], [role="button"], [type="submit"]')
          : null;
        if (el) { offer(); setTimeout(offer, 700); }
      } catch { /* ignore */ }
    }, true);
    // Blur fallback: SPAs like Facebook submit through framework handlers
    // (div[role=button], synthetic events) that match neither form submit
    // nor a native button click. The password field blurs the instant the
    // user reaches for the login control — offer then, so every submission
    // style is covered.
    document.addEventListener('focusout', (e) => {
      try {
        const t = e.target;
        if (t && t.value && (t.type === 'password' || t === pwEl)) { offer(); setTimeout(offer, 600); }
      } catch { /* ignore */ }
    }, true);
    // Account dropdown (Chrome-style): the moment a username/password field
    // gains focus, ask main for saved accounts for this host; main anchors a
    // browser-chrome overlay under the field and tells us it is open.
    // Only genuine login fields qualify — a bare text input (the new-tab
    // search box, a site's search field) must not pop saved passwords just
    // because the host happens to have credentials.
    const looksLikeLoginField = (t) => {
      try {
        const ty = (t.type || '').toLowerCase();
        const ac = (t.getAttribute('autocomplete') || '').toLowerCase();
        if (ty === 'email' || ac === 'username' || ac === 'email') return true;
        const scope = t.form || document;
        if (scope.querySelector('input[type="password"]')) return true;
        const hay = [t.id || '', t.name || '', t.getAttribute('placeholder') || '', t.getAttribute('aria-label') || ''].join(' ');
        if (/user|login|logon|e-?mail|account|sign[- ]?in/i.test(hay)) return true;
        return false;
      } catch { return false; }
    };
    document.addEventListener('focusin', (e) => {
      try {
        const t = e.target;
        if (!t || t.tagName !== 'INPUT') return;
        const ty = (t.type || '').toLowerCase();
        const ac = (t.getAttribute('autocomplete') || '').toLowerCase();
        const isPw = ty === 'password';
        const isUser = ty === 'email' || ty === 'text' || !t.type || ac === 'username';
        if (!isPw && !isUser) return;
        if (ac === 'one-time-code') return;
        lastField = t;
        if (isPw) pwEl = t;
        const r = t.getBoundingClientRect();
        if (r.width < 20 || r.height < 8) return;
        if (!isPw && !looksLikeLoginField(t)) return;
        const fav = document.querySelector('link[rel*="icon"]');
        dropOpen = true; // optimistic: page clicks during the open animation dismiss
        ipcRenderer.invoke('pass:drop-open', {
          host: window.location.hostname,
          rect: { x: r.left, y: r.top, w: r.width, h: r.height },
          fav: fav ? fav.href : '',
        }).then((res) => {
          if (!res || !res.ok) dropOpen = false;
        }).catch(() => { dropOpen = false; });
      } catch { /* ignore */ }
    }, true);
    // Chrome-style: clicking anywhere in the page dismisses the dropdown.
    // (Electron does not blur an overlay's webContents on page clicks, so we
    // close it from the page side. Clicks on another login field skip this —
    // focusin reopens the dropdown there right after.)
    document.addEventListener('mousedown', (e) => {
      try {
        if (saveOpen) {
          saveOpen = false;
          ipcRenderer.send('pass:save-dismiss');
        }
      } catch { /* ignore */ }
      if (!dropOpen) return;
      try {
        const t = e.target;
        if (t && t.tagName === 'INPUT') {
          const ty = (t.type || '').toLowerCase();
          const ac = (t.getAttribute('autocomplete') || '').toLowerCase();
          if (ty === 'password' || ty === 'email' || ty === 'text' || !t.type || ac === 'username') return;
        }
        dropOpen = false;
        ipcRenderer.send('pass:drop-close');
      } catch { /* ignore */ }
    }, true);
    ipcRenderer.on('pass:drop-state', (_ev, open) => { dropOpen = !!open; });
    ipcRenderer.on('pass:save-state', (_ev, open) => { saveOpen = !!open; });
    // Follow the field while the dropdown is open (page scroll/resize).
    let moveTimer = null;
    const sendDropMove = () => {
      if (!dropOpen || moveTimer) return;
      moveTimer = setTimeout(() => {
        moveTimer = null;
        if (!dropOpen) return;
        if (!lastField || !lastField.isConnected) {
          dropOpen = false;
          ipcRenderer.send('pass:drop-close');
          return;
        }
        const r = lastField.getBoundingClientRect();
        ipcRenderer.send('pass:drop-move', { x: r.left, y: r.top, w: r.width, h: r.height });
      }, 80);
    };
    window.addEventListener('scroll', sendDropMove, true);
    window.addEventListener('resize', sendDropMove);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && dropOpen) {
        dropOpen = false;
        ipcRenderer.send('pass:drop-close');
      }
    }, true);
    // Account picked from the dropdown: fill the focused form (page world
    // never sees this message — it arrives straight into this preload).
    ipcRenderer.on('pass:fill', (_ev, cred) => {
      try {
        if (!cred || !cred.password) return;
        const scope = (lastField && lastField.isConnected && (lastField.form || document)) || document;
        const pws = 'input[type="password"]:not([autocomplete="one-time-code"])';
        const pw = scope.querySelector(pws) || document.querySelector(pws);
        if (!pw) return;
        const setv = (el, v) => {
          const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
          if (d && d.set) d.set.call(el, v); else el.value = v;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const user = scope.querySelector('input[type="email"]') || scope.querySelector('input[autocomplete="username"]') || scope.querySelector('input[name*="user" i]') || scope.querySelector('input[name*="login" i]') || scope.querySelector('input[name*="email" i]') || scope.querySelector('input[type="text"]') || document.querySelector('input[type="email"]');
        if (user) setv(user, cred.username || '');
        setv(pw, cred.password);
      } catch { /* ignore */ }
    });
    // Autofill watcher: password fields can mount long after load (Facebook's
    // Meta login dialog opens when you click "Continue"), so watch for them
    // instead of giving up at load time. Credentials arrive in this preload
    // only — the page world never sees them.
    try {
      let credMissAt = 0;
      const fillOnce = () => {
        const sel = 'input[type="password"]:not([autocomplete="one-time-code"])';
        const pw = document.querySelector(sel);
        if (!pw) return false;
        if (pw.value) return true; // never clobber what's already there
        if (Date.now() - credMissAt < 5000) return true; // no creds for host (yet)
        ipcRenderer.invoke('pass:autofill', window.location.hostname).then((cred) => {
          if (!cred || !cred.password) { credMissAt = Date.now(); return; }
          try {
            const now = document.querySelector(sel);
            if (!now || now.value) return;
            const setv = (el, v) => {
              const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
              if (d && d.set) d.set.call(el, v); else el.value = v;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            };
            const scope = now.form || document;
            const user = scope.querySelector('input[type="email"]') || scope.querySelector('input[autocomplete="username"]') || scope.querySelector('input[name*="user" i]') || scope.querySelector('input[name*="login" i]') || scope.querySelector('input[name*="email" i]') || scope.querySelector('input[type="text"]') || document.querySelector('input[type="email"]');
            if (user && !user.value && cred.username) setv(user, cred.username);
            setv(now, cred.password);
          } catch { /* ignore */ }
        }).catch(() => {});
        return true;
      };
      if (!fillOnce()) {
        // No time cap: the login UI can appear whenever the site decides
        // (Facebook's Meta dialog opens on "Continue", minutes in). Cost is
        // a debounced querySelector per mutation batch.
        let t = null;
        const mo = new MutationObserver((records) => {
          if (t || !records.some(r => r.addedNodes.length)) return;
          t = setTimeout(() => { t = null; fillOnce(); }, 200);
        });
        mo.observe(document.documentElement || document, { childList: true, subtree: true });
      }
    } catch { /* ignore */ }
  }
} catch { /* never break page load */ }

// Trusted click bridge for the page-context ad skipper: YouTube's skip
// button ignores synthetic .click() (isTrusted check), so the injected
// skipper asks main (via this) to dispatch a real mouse sequence. Send-only;
// pages can never read anything back through it.
try {
  const proto2 = window.location.protocol || '';
  if (proto2 === 'http:' || proto2 === 'https:') {
    contextBridge.exposeInMainWorld('photonAdClick', {
      click: (x, y) => ipcRenderer.send('ad:skip-click', x, y),
    });
  }
} catch { /* never break page load */ }

// NOTE: the homebrew DOM skipper is injected as page code by main
// (dom-ready executeJavaScript), not from here — isolated-world quirks
// made the preload route unreliable. Nothing to do here.
