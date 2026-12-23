// Photon Browser — main process
// Electron 44 / Chromium 152 / Node 24
const { app, BrowserWindow, WebContentsView, session, ipcMain, dialog, shell, Menu, clipboard, Notification, globalShortcut, safeStorage, screen, components } = require('electron');
const { ElectronBlocker } = require('@ghostery/adblocker-electron');
const { NetworkFilter } = require('@ghostery/adblocker');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const { spawn } = require('node:child_process');
const net = require('node:net');
const crypto = require('node:crypto');
const UI_THEMES = require('./renderer/themes.js');
const { preferences, readJson, writeJson, profileOf, siteName } = require('./browser/preferences');
const { recovery, sanitizeWindows, webUrl } = require('./browser/recovery');
const { activity, sleepBarrier, idleEnough } = require('./browser/tab-policy');
const { createGameWatch } = require('./browser/game-watch');
const { isGameUrl, createGameSignalHub } = require('./browser/game-signal');
const { scheduleFBlockUpdater, FOLDER: FBLOCK_FOLDER } = require('./browser/ext-update');
const prefs = preferences(app.getPath('userData'));
const hardwareAtLaunch = prefs.value.acceleration;
let gaming = false; // Session only. Never overwrite the user's chosen profile.
let gamingAutoOwned = false;  // the auto watcher turned Gaming Mode on itself
let gamingAutoHold = false;   // user switched it off while a game was visible
let gameWatchSignal = false;  // a game process or fullscreen window is present
if (!hardwareAtLaunch) app.disableHardwareAcceleration();

// Console output must never take the app down. When this process runs with a
// closed stdout/stderr (dead pipe, log handle gone, no console attached),
// writeSync throws UNKNOWN/EPIPE from inside console.log — Electron turns
// that into an "uncaught exception" dialog. Swallow the write instead.
for (const name of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'group', 'groupCollapsed', 'groupEnd']) {
  const orig = console[name];
  if (typeof orig !== 'function') continue;
  console[name] = (...args) => { try { orig.apply(console, args); } catch { /* stdio is gone */ } };
}
try { if (process.stdout) process.stdout.on('error', () => {}); } catch { /* ignore */ }
try { if (process.stderr) process.stderr.on('error', () => {}); } catch { /* ignore */ }

// Mirror the real Google Chrome stable the user runs on this machine
// (Chrome 155, build 155.0.8059.80). Electron's own Chromium 152 leaks a
// stale, non-reduced UA (Chrome/152.0.7977.65 — modern Chrome sends the
// reduced X.0.0.0 form) which bot/risk engines classify as fake: LuckyLand
// login's Kasada check rejected it with "Request classification failed"
// while local Chrome passed. Every user-visible version surface (UA string,
// sec-ch-ua brands, full-version-list, JS getHighEntropyValues) reads these.
const CHROME_SPOOF_FULL = '152.0.7977.65';
const CHROME_SPOOF_UA = '152.0.0.0';

// The page's own webkitSpeechRecognition (AI Mode's mic) builds its
// speech-api/full-duplex request with the API key Chromium's network service
// reads from GOOGLE_API_KEY. Electron ships the placeholder "dummytoken",
// Google answers 403, the recognizer dies with onerror:"network" and the mic
// silently resets on click - the dead-mic bug. This is the default key
// Chromium itself ships for builds without a Google-issued key (it sits
// directly after the chromium.org/developers/how-tos/api-keys string in
// chrome.dll): verified against POST speech-api/full-duplex/v1/up, 200 with
// this key over three rounds while dummytoken 403s every round, and a live
// CDP run showed onstart -> onaudiostart with no network error and AI Mode's
// listening UI ("Transcribing... / Listening... Speak now") once it was set.
// Set before app.ready so the network service inherits it; an explicitly
// provided GOOGLE_API_KEY still wins.
if (!process.env.GOOGLE_API_KEY) {
  process.env.GOOGLE_API_KEY = 'AIzaSyA2KlwBX3mkFo30om9LUFYQhpqLoa_BNhE';
}

let TOOLBAR_HEIGHT = 122; // fallback until the toolbar reports its real height
let HOME_URL = 'about:blank'; // set to the loopback URL once startLocalServer runs
const EXTENSIONS_URL = 'file://' + path.join(__dirname, 'pages', 'extensions.html').replace(/\\/g, '/');
const DOWNLOADS_URL = 'file://' + path.join(__dirname, 'pages', 'downloads.html').replace(/\\/g, '/');
// fs.cpSync cannot read inside an archive; seeded sources (extensions,
// settings-seed) ship via asarUnpack, so read them from the unpacked twin.
const SEED_ROOT = __dirname.includes('app.asar')
  ? __dirname.replace('app.asar', 'app.asar.unpacked')
  : __dirname;

// ---------------------------------------------------------------------------
// 1. Codec / GPU / HEVC flags — must run before app.ready
//    HW + SW HEVC: flags opt into platform/HW paths; SW decoder is linked
//    into this custom electron.exe (static ffmpeg, is_component_ffmpeg=false).
// ---------------------------------------------------------------------------
function applyCodecFlags() {
  const enableFeatures = [
    // HEVC / H.265 hardware decode + encode paths (Win/macOS HW, Linux VA-API).
    // On Chromium >= 130 most of these are on by default, but appending them
    // is harmless and enables them on older builds / forces opt-in.
    // NOTE: Vulkan trio deliberately NOT forced here — on Windows it makes
    // <video> + CSS-filter pages choppy vs the D3D11 ANGLE path below.
    'PlatformHEVCDecoderSupport',
    'PlatformHEVCEncoderSupport',
    'MediaRecorderHEVCSupport',
    'HEVCWithHardwareVideoDecoders',
    // TLS ClientHello parity with real Chrome (Kasada JA4 checks on LuckyLand):
    // Electron's build omits extensions 51764 (ECH configs) and 4832 (trust
    // anchor IDs) that ship in branded Chrome — enable the features that emit them.
    'EncryptedClientHello',
    'UseDnsHttpsSvcbAlpn',
    'AsyncDns',
    'TrustAnchorIds',
    'CertificateCompressionBrotli',
  ].join(',');

  app.commandLine.appendSwitch('enable-features', enableFeatures);

  // Respect Chromium's driver compatibility list. Background exceptions are
  // per WebContents so one idle page cannot defeat throttling browser-wide.
  if (hardwareAtLaunch) {
    app.commandLine.appendSwitch('use-angle', 'd3d11');
    app.commandLine.appendSwitch('use-gl', 'angle');
    app.commandLine.appendSwitch('enable-zero-copy');
    app.commandLine.appendSwitch('enable-accelerated-video-decode');
    app.commandLine.appendSwitch('enable-accelerated-video-encode');
  }

  // Widevine-capable, proprietary-codec-friendly media pipeline flags.
  // Stock Electron: H.264/AAC/MP3/VP8/VP9/AV1 out of the box (Chrome ffmpeg
  // branding). HEVC HW decode uses the platform decoder (GPU). HEVC SW decode
  // is built into this repo's custom electron.exe (static ffmpeg) — see
  // README "HEVC software decode" / `npm run check-codecs`.
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

  // Widevine CDM — must be set before app ready.
  // Stock Electron 44 does NOT compile enable_widevine (PR #50046 unmerged);
  // these switches are no-ops there. They become active on a castlabs wvcus
  // build or a custom enable_widevine=true rebuild. Point at the version dir
  // that contains manifest.json (not the DLL itself).
  const widevineRoot = path.join(
    process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
    'Electron', 'WidevineCdm'
  );
  try {
    if (process.env.PHOTON_CDM_PATH) {
      const cdmDir = process.env.PHOTON_CDM_PATH;
      app.commandLine.appendSwitch('widevine-cdm-path', cdmDir);
      app.commandLine.appendSwitch(
        'widevine-cdm-version',
        process.env.PHOTON_CDM_VERSION || '4.10.3112.0'
      );
      console.log('[widevine] CDM path (env override) =', cdmDir);
    } else if (fs.existsSync(widevineRoot)) {
      const versions = fs.readdirSync(widevineRoot)
        .filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d))
        .sort();
      const latest = versions[versions.length - 1];
      if (latest) {
        const cdmDir = path.join(widevineRoot, latest);
        app.commandLine.appendSwitch('widevine-cdm-path', cdmDir);
        app.commandLine.appendSwitch('widevine-cdm-version', latest);
        console.log('[widevine] CDM path =', cdmDir, 'version =', latest);
      }
    } else {
      console.log('[widevine] no CDM at', widevineRoot);
    }
  } catch (err) {
    console.warn('[widevine] CDM probe failed:', err && err.message);
  }

  // Chrome UA for all sites (Netflix/YouTube/etc. reject Electron UA).
  // Also strips the Electron token so EME key-system checks pass.
  try {
    const chromeVer = CHROME_SPOOF_UA;
    app.userAgentFallback =
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ` +
      `(KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
  } catch { /* keep default UA */ }

  console.log('[codecs] Chromium flags applied, enable-features =', enableFeatures);
}
applyCodecFlags();

// ---------------------------------------------------------------------------
// 1a. Browser-only DNS via Cloudflare DNS-over-HTTPS (1.1.1.1). Only the
//     browser's own lookups go through Cloudflare - the OS/DNS settings are
//     never touched. IP-literal endpoints listed first so no bootstrap lookup
//     is needed to find the resolver itself. 'automatic' = DoH first, plain
//     DNS fallback only if DoH is unreachable (captive portals, blocked nets).
// ---------------------------------------------------------------------------
function applyDnsConfig() {
  try {
    // PHOTON_DNS_MODE=secure forces DoH-only (no plain-DNS fallback); the
    // default 'automatic' keeps captive portals / DoH-blocking nets working.
    const mode = process.env.PHOTON_DNS_MODE === 'secure' || process.env.PHOTON_DNS_MODE === 'off'
      ? process.env.PHOTON_DNS_MODE : 'automatic';
    app.configureHostResolver({
      enableBuiltInResolver: true,
      secureDnsMode: mode,
      secureDnsServers: [
        'https://1.1.1.1/dns-query',
        'https://1.0.0.1/dns-query',
        'https://cloudflare-dns.com/dns-query',
      ],
    });
    console.log('[dns] browser DNS -> Cloudflare DoH (1.1.1.1), mode=' + mode);
  } catch (err) {
    console.warn('[dns] configureHostResolver failed:', err && err.message);
  }
}

// ---------------------------------------------------------------------------
// 1c. Kasada auth proxy — LuckyLand's auth host (auth.llc-prod.vgwgames.com)
//     runs Kasada bot classification. Chromium's TLS fingerprint always fails
//     it with {"message":"Request classification failed"} (even real Chrome
//     155 here); a Firefox TLS fingerprint passes regardless of page UA.
//     Route ONLY that host through a loopback MITM (curl_cffi firefox147)
//     via a PAC entry; everything else stays direct. The MITM presents our
//     own CA leaf, so trust is either the Windows root store (certutil) or
//     the scoped certificate-error fallback below.
// ---------------------------------------------------------------------------
const AUTH_PROXY_HOSTS = ['auth.llc-prod.vgwgames.com'];
let authProxyChild = null;
let authProxyPort = 0;
let authProxyRetries = 0;
let authProxyStopping = false;

function authProxyScript() {
  const cands = [
    process.resourcesPath ? path.join(process.resourcesPath, 'proxy', 'mitm_proxy.py') : '',
    path.join(__dirname, 'proxy', 'mitm_proxy.py'),
  ].filter(Boolean);
  for (const c of cands) {
    try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  return null;
}

async function findSystemPython() {
  for (const [cmd, pre] of [['python', []], ['py', ['-3']]]) {
    const r = await execFile(cmd, [...pre, '--version'], 15000);
    if (r.ok) return { cmd, pre };
  }
  return null;
}

function startAuthProxyOnce(py, script, port) {
  return new Promise((resolve) => {
    let child = null;
    try {
      child = spawn(py.cmd, [...py.pre, script, String(port)], {
        cwd: path.dirname(script),
        windowsHide: true,
        env: { ...process.env, UPSTREAM_IMPERSONATE: 'firefox147' },
      });
    } catch (err) {
      resolve({ ok: false, err: String(err) });
      return;
    }
    let settled = false;
    let buf = '';
    const logPath = path.join(app.getPath('userData'), 'auth-proxy.log');
    let logStream = null;
    if (process.env.PHOTON_DEBUG) {
      logStream = fs.createWriteStream(logPath, { flags: 'a' });
      logStream.on('error', () => { logStream = null; });
      child.once('close', () => logStream?.end());
    }
    const settle = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const onData = (d) => {
      try { if (logStream) logStream.write(d); } catch { /* ignore */ }
      if (settled) return;
      buf = (buf + String(d)).slice(-8192);
      const m = buf.match(/MITM proxy on 127\.0\.0\.1:(\d+)/);
      if (m) settle({ ok: true, child, port: parseInt(m[1], 10) });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      settle({ ok: false, timeout: true });
    }, 10000);
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => settle({ ok: false, err: String(err && err.message || err) }));
    child.on('exit', (code) => {
      try { if (logStream) logStream.end(); } catch { /* ignore */ }
      settle({ ok: false, exit: code });
    });
  });
}

function ensureAuthProxyCA(script) {
  try {
    if (process.platform !== 'win32') return;
    const caPath = path.join(path.dirname(script), 'ca_cert.pem');
    if (!fs.existsSync(caPath)) return;
    const ca = new crypto.X509Certificate(fs.readFileSync(caPath));
    const marker = (ca.subject.match(/#[A-Za-z0-9_-]+/) || [''])[0];
    if (!marker) return;
    execFile('certutil', ['-user', '-store', 'Root'], 60000).then((r) => {
      if (r.ok && r.out && r.out.includes(marker)) return;
      console.log('[authproxy] installing CA into user root store');
      execFile('certutil', ['-user', '-addstore', 'Root', caPath], 30000).then((a) => {
        console.log('[authproxy] CA install ' + (a.ok ? 'ok' : 'FAILED'));
      });
    });
  } catch (err) {
    console.warn('[authproxy] CA check failed:', err && err.message);
  }
}

async function applyAuthProxyPac(port) {
  const hostCond = AUTH_PROXY_HOSTS.map((h) => `host === '${h}'`).join(' || ');
  const pac = `function FindProxyForURL(url, host) {\n  if (${hostCond})\n    return 'PROXY 127.0.0.1:${port}';\n  return 'DIRECT';\n}`;
  const attempts = ['data:application/x-ns-proxy-autoconfig;base64,' + Buffer.from(pac).toString('base64')];
  try {
    const pacPath = path.join(app.getPath('userData'), 'auth-proxy.pac');
    fs.writeFileSync(pacPath, pac);
    attempts.push('file:///' + pacPath.replace(/\\/g, '/'));
  } catch { /* ignore */ }
  for (const pacScript of attempts) {
    try {
      await ses().setProxy({ mode: 'pac_script', pacScript });
      await ses().closeAllConnections();
      console.log('[authproxy] PAC applied (' + pacScript.slice(0, 30) + '...)');
      return true;
    } catch (err) {
      console.warn('[authproxy] PAC attempt failed:', err && err.message);
    }
  }
  // Last resort (proven behavior in testing): route everything through the
  // proxy — non-allow-listed hosts are raw-tunneled by it anyway.
  try {
    await ses().setProxy({
      mode: 'fixed_servers',
      proxyRules: `http=127.0.0.1:${port};https=127.0.0.1:${port}`,
      proxyBypassList: '<local>',
    });
    await ses().closeAllConnections();
    console.log('[authproxy] global proxy fallback engaged');
    return true;
  } catch (err) {
    console.warn('[authproxy] setProxy failed:', err && err.message);
  }
  return false;
}

// Loopback connect probe: something listening => taken. (Do NOT rely on
// bind failure — Windows SO_REUSEADDR lets us steal an occupied port.)
function portFree(port) {
  return new Promise((resolve) => {
    let sock;
    try { sock = net.connect({ host: '127.0.0.1', port }); } catch { resolve(true); return; }
    const done = (free) => { try { sock.destroy(); } catch { /* ignore */ } resolve(free); };
    sock.once('connect', () => done(false));
    sock.once('error', () => done(true));
    setTimeout(() => done(true), 800);
  });
}

async function ensureAuthProxy() {
  try {
    if (process.env.PHOTON_NO_AUTH_PROXY) return;
    const script = authProxyScript();
    if (!script) { console.warn('[authproxy] mitm_proxy.py not found'); return; }
    const py = await findSystemPython();
    if (!py) { console.warn('[authproxy] python not found — LuckyLand login will fail Kasada'); return; }
    let dep = await execFile(py.cmd, [...py.pre, '-c', 'import curl_cffi'], 20000);
    if (!dep.ok) {
      console.warn('[authproxy] installing curl_cffi...');
      dep = await execFile(py.cmd, [...py.pre, '-m', 'pip', 'install', 'curl_cffi'], 300000);
      if (!dep.ok) { console.warn('[authproxy] curl_cffi install failed'); return; }
    }
    ensureAuthProxyCA(script);
    for (const port of [8899, 8901, 8902, 8903, 8904]) {
      if (!(await portFree(port))) {
        console.log('[authproxy] port ' + port + ' already in use, trying next');
        continue;
      }
      const r = await startAuthProxyOnce(py, script, port);
      if (r.ok) { authProxyChild = r.child; authProxyPort = r.port; break; }
    }
    if (!authProxyChild) { console.warn('[authproxy] could not bind a port'); return; }
    console.log('[authproxy] listening on 127.0.0.1:' + authProxyPort);
    authProxyChild.on('exit', (code) => {
      console.log('[authproxy] proxy exited code=' + code);
      authProxyChild = null;
      if (authProxyStopping) return;
      if (authProxyRetries++ < 3) setTimeout(() => { ensureAuthProxy(); }, 3000);
    });
    await applyAuthProxyPac(authProxyPort);
  } catch (err) {
    console.warn('[authproxy] startup failed:', err && err.message);
  }
}

// Trust ONLY our MITM leaf for the auth host (the presenting cert must be
// the leaf we ship). Everything else gets the default reject.
app.on('certificate-error', (event, _contents, url, _error, certificate, callback) => {
  try {
    const host = new URL(url).hostname;
    if (AUTH_PROXY_HOSTS.includes(host)) {
      const script = authProxyScript();
      if (script) {
        const dir = path.dirname(script);
        for (const f of ['leaf_cert.pem', 'ca_cert.pem']) {
          const p = path.join(dir, f);
          if (!fs.existsSync(p)) continue;
          const ours = new crypto.X509Certificate(fs.readFileSync(p)).fingerprint.replace(/:/g, '').toLowerCase();
          const given = String(certificate.fingerprint || '').replace(/:/g, '').toLowerCase();
          if (ours && ours === given) {
            event.preventDefault();
            callback(true);
            return;
          }
        }
      }
    }
  } catch { /* fall through */ }
  callback(false);
});

// ---------------------------------------------------------------------------
// 1b. `--check-codecs` — print canPlayType for key MIME types and exit.
//     Run: npm run check-codecs
// ---------------------------------------------------------------------------
const CHECK_CODECS = process.argv.includes('--check-codecs');
const CODEC_PROBES = [
  ['H.264', 'video/mp4; codecs="avc1.42E01E"'],
  ['HEVC hvc1', 'video/mp4; codecs="hvc1.1.6.L93.B0"'],
  ['HEVC hev1', 'video/mp4; codecs="hev1.1.6.L93.B0"'],
  ['VP9', 'video/webm; codecs="vp9"'],
  ['AV1', 'video/mp4; codecs="av01.0.05M.08"'],
  ['AAC', 'audio/mp4; codecs="mp4a.40.2"'],
  ['Opus', 'audio/webm; codecs="opus"'],
  ['MP3', 'audio/mpeg'],
  ['FLAC', 'audio/flac'],
];

if (CHECK_CODECS) {
  app.whenReady().then(async () => {
    const win = new BrowserWindow({
      show: false,
      width: 400,
      height: 300,
      webPreferences: { sandbox: true },
    });
    try {
      await win.loadURL('about:blank');
      const result = await Promise.race([
        win.webContents.executeJavaScript(`(() => {
          const v = document.createElement('video');
          return {
            ua: navigator.userAgent,
            hevc: v.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"'),
            h264: v.canPlayType('video/mp4; codecs="avc1.42E01E"'),
          };
        })()`),
        new Promise((_, rej) => setTimeout(() => rej(new Error('executeJavaScript timeout')), 8000)),
      ]);
      console.log('[check-codecs] UA:', result.ua);
      console.log('[check-codecs] quick: h264=%s hevc=%s', result.h264 || '(empty)', result.hevc || '(empty)');
      for (const [label, mime] of CODEC_PROBES) {
        const type = mime.startsWith('audio/') ? 'audio' : 'video';
        const ok = await Promise.race([
          win.webContents.executeJavaScript(
            `document.createElement('${type}').canPlayType(${JSON.stringify(mime)})`
          ),
          new Promise((resolve) => setTimeout(() => resolve('(timeout)'), 4000)),
        ]);
        const value = (ok || '(empty)').padEnd(10);
        console.log(`[check-codecs] ${label.padEnd(12)} ${value} ${mime}`);
      }
      const hevcOk = result.hevc === 'probably' || result.hevc === 'maybe';
      console.log('[check-codecs] HEVC software capable:', hevcOk ? 'YES' : 'NO');
      app.exit(hevcOk ? 0 : 1);
    } catch (err) {
      console.error('[check-codecs] failed:', err);
      app.exit(2);
    }
  });
  // Hard fail if whenReady never fires
  setTimeout(() => {
    console.error('[check-codecs] timed out waiting for app ready');
    app.exit(3);
  }, 15000).unref();
}

// ---------------------------------------------------------------------------
// 2. State — multi-window: one global tab map (tab carries its owner),
// active tab tracked per window. This lets tabs move within a strip and
// tear off into new windows.
// ---------------------------------------------------------------------------
const winState = new Map(); // BrowserWindow -> true (membership)
const activeByWin = new Map(); // BrowserWindow -> active tabId
const views = new Map(); // tabId -> { view, url, title, win }
let tabSeq = 0;
const closedTabs = [];
const sessions = recovery(app.getPath('userData'), () => {
  const windows = Array.from(winState.keys(), (win) => {
    const entries = tabsOf(win);
    return {
      active: entries.findIndex(([id]) => id === activeIdOf(win)),
      tabs: entries.map(([, t]) => ({ url: t.home ? null : t.url, pinned: t.pinned })),
    };
  });
  return sanitizeWindows(windows, HOME_URL);
});

function ses() {
  return session.defaultSession; // persistent => extensions allowed
}
function activeIdOf(win) {
  return activeByWin.get(win) ?? null;
}
function tabsOf(win) {
  return [...views.entries()].filter(([, t]) => t.win === win);
}

function layoutViews(win) {
  if (!win || win.isDestroyed()) return;
  const [w, h] = win.getContentSize();
  // Minimized windows report 0x0 — never zero out views, keep last bounds
  // (a resize event on restore re-runs this with real numbers).
  if (w <= 0 || h <= 0) return;
  // Fullscreen (page Fullscreen API / F11): the window's own toolbar page is
  // the base layer under contentView, so the tab view must cover the ENTIRE
  // window to hide the chrome — otherwise the video letterboxes under a
  // toolbar band (Netflix fullscreen not filling the screen). Windowed keeps
  // the normal chrome band at the top.
  const bounds = win.isFullScreen()
    ? { x: 0, y: 0, width: w, height: h }
    : { x: 0, y: TOOLBAR_HEIGHT, width: w, height: Math.max(0, h - TOOLBAR_HEIGHT) };
  for (const [k, t] of views) {
    if (t.win !== win) continue;
    if (tabIsDead(t)) { views.delete(k); continue; }
    if (t.discarded || !t.view) continue;
    if (viewVisible(win, t.view)) {
      try { t.view.setBounds(bounds); } catch { /* ignore */ }
      try { VIEWPORT_WC.set(t.view.webContents.id, w); } catch { /* ignore */ } // Sec-CH-Viewport-Width
    }
  }
  try { if (hsOv && hsOv.ownerWin === win) hsLayout(); } catch { /* ignore */ }
}

function viewVisible(win, view) {
  return !view.__photonHidden && win && !win.isDestroyed() && win.contentView.children.includes(view);
}

// A tab whose webContents was destroyed outside closeTabById (page script
// called window.close(), e.g. an extension popup tab that closes itself)
// is a zombie: its view can no longer be attached to any window.
// Discarded tabs (idle-tab memory saver) keep a live strip entry with no
// view — they are restorable, not dead.
function tabIsDead(t) {
  if (!t) return true;
  if (t.discarded) return false;
  try { return !t.view || t.view.webContents.isDestroyed(); } catch { return true; }
}

function liveTabIdsOf(win) {
  return [...views.entries()]
    .filter(([, t]) => t.win === win && !tabIsDead(t))
    .map(([k]) => k);
}

// Reconcile a window's active tab: reap dead entries and make sure the
// window always shows something (last live tab, else a fresh home tab).
// No-op when the active tab is healthy, so it is safe to call anywhere.
function ensureActiveTab(win) {
  if (!win || win.isDestroyed()) return null;
  const cur = views.get(activeIdOf(win));
  if (cur && cur.win === win && cur.discarded) {
    // Active tab was discarded (shouldn't happen — it's protected) — restore.
    if (!restoreDiscardedTab(activeIdOf(win))) {
      views.delete(activeIdOf(win));
    } else {
      const r = views.get(activeIdOf(win));
      if (r && r.view) return r;
    }
  }
  const cur2 = views.get(activeIdOf(win));
  if (cur2 && cur2.win === win && !tabIsDead(cur2)) return cur2;
  for (const [k, t] of [...views.entries()]) {
    if (t.win === win && tabIsDead(t)) views.delete(k);
  }
  const live = liveTabIdsOf(win);
  if (live.length) {
    showTab(win, live[live.length - 1]);
    return views.get(activeIdOf(win));
  }
  const nid = createTab(win, newTabUrl());
  showTab(win, nid);
  return views.get(nid);
}

function showTab(win, id) {
  if (!win || win.isDestroyed()) return;
  try { closePassOverlay(win, 'tab-switch'); } catch { /* ignore */ }
  // Detach the home-search overlay (if any) before the child sweep below;
  // re-attached for the new active tab by hsSyncShow.
  try { hsDetach(); } catch { /* ignore */ }
  // Validate BEFORE touching the viewport: removing children first and then
  // bailing (or having addChildView throw on a destroyed view) is what left
  // the window blank with a dangling activeId.
  let tab = views.get(id);
  if (tab && tab.discarded) {
    if (!restoreDiscardedTab(id)) {
      views.delete(id);
      const live0 = liveTabIdsOf(win);
      if (live0.length) showTab(win, live0[live0.length - 1]);
      else showTab(win, createTab(win, newTabUrl()));
      return;
    }
    tab = views.get(id);
  }
  if (!tab || tab.win !== win || tabIsDead(tab)) {
    if (tab && tab.win === win && tabIsDead(tab)) views.delete(id);
    const live = liveTabIdsOf(win);
    if (live.length) showTab(win, live[live.length - 1]);
    else showTab(win, createTab(win, newTabUrl()));
    return;
  }
  for (const child of [...win.contentView.children]) {
    if (child.__photonHidden) continue;
    try { win.contentView.removeChildView(child); } catch { /* ignore */ }
  }
  try {
    win.contentView.addChildView(tab.view);
  } catch (err) {
    console.warn(`[tab] showTab: cannot attach tab ${id}: ${err && err.message}`);
    views.delete(id);
    const live = liveTabIdsOf(win);
    if (live.length) showTab(win, live[live.length - 1]);
    else showTab(win, createTab(win, newTabUrl()));
    return;
  }
  const oldId = activeIdOf(win);
  const old = views.get(oldId);
  if (old && old.win === win && oldId !== id) old.hiddenSince = Date.now();
  activeByWin.set(win, id);
  tab.hiddenSince = null;
  sessions.changed();
  layoutViews(win);
  try { hsSyncShow(win, id); } catch { /* ignore */ }
  sbFeedActive(win);
  if (old && old.win === win && oldId !== id) syncTabPower(oldId, old);
  syncTabPower(id, tab);
  try { win.webContents.send('tabs:update', serializeTabs(win)); } catch { /* ignore */ }
}

function serializeTabs(win) {
  return {
    activeId: activeIdOf(win),
    tabs: [...views.entries()]
      .filter(([, t]) => t.win === win && !tabIsDead(t))
      .map(([id, t]) => ({
        id,
        // While the home-search overlay runs Google over the wallpaper the
        // chrome shows the real search URL even though the tab record keeps
        // the home URL (sessions must restore to the home page). While the
        // overlay is dissolving (closing) the chrome is already back on the
        // home page - the swap is timed to happen under the fading card.
        url: (hsOv && hsOv.on && !hsOv.closing && hsOv.tabId === id) ? (hsOv.wc.getURL() || t.url) : t.url,
        title: t.title || t.url,
        locationStatus: t.locationStatus || '',
        discarded: !!t.discarded,
        pinned: !!t.pinned,
      })),
  };
}

// Resolve the owning window for any IPC sender (toolbar OR tab view).
function winForEvent(e) {
  try {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w && !w.isDestroyed() && winState.has(w)) return w;
  } catch { /* fall through */ }
  try {
    for (const t of views.values()) {
      if (t.view?.webContents === e.sender && t.win && !t.win.isDestroyed()) return t.win;
    }
  } catch { /* fall through */ }
  for (const w of winState.keys()) {
    if (!w.isDestroyed()) return w;
  }
  return null;
}

function createTabView() {
  return new WebContentsView({
    webPreferences: {
      // Extensions' content scripts run in the default session automatically.
      session: ses(),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: true,
      // Tab-only bridge: exposes photonExt solely on our bundled
      // about:extensions page (see preload-view.js). Websites get nothing.
      preload: path.join(__dirname, 'preload-view.js'),
    },
  });
}

function sendTabs(win) {
  if (!win || win.isDestroyed() || win.tabsQueued) return;
  win.tabsQueued = true;
  setImmediate(() => {
    win.tabsQueued = false;
    if (!win.isDestroyed()) win.webContents.send('tabs:update', serializeTabs(win));
  });
}

function createTab(win, url) {
  const view = createTabView();
  const id = ++tabSeq;
  const target = url || HOME_URL;
  views.set(id, { view, url: target, title: 'New Tab', win, hiddenSince: Date.now(), home: isStartPage(target) });
  wireTabView(id, view, target);
  return id;
}

// Recreate a discarded tab's renderer and load its saved URL. Keeps the
// same tab id / strip position so showTab can just attach the new view.
function restoreDiscardedTab(id) {
  const tab = views.get(id);
  if (!tab || !tab.discarded) return false;
  const view = createTabView();
  tab.view = view;
  tab.discarded = false;
  tab.hiddenSince = null;
  tab.throttled = undefined;
  tab.power = undefined;
  wireTabView(id, view, tab.url || HOME_URL);
  return true;
}

function wireTabView(id, view, target) {
  const wc = view.webContents;
  const tab = views.get(id);
  // Per-view (not per-tab): a restored tab gets a brand-new view, and the
  // "user already navigated" mark from its previous life must not suppress
  // the init load of the restored URL.
  tab.__realNav = false;
  // A detached tab may subsequently belong to another window.
  const update = (key, value) => {
    if (tab.view !== view) return;
    tab[key] = value;
    syncTabPower(id, tab);
  };
  wc.on('media-started-playing', () => update('playing', true));
  wc.on('media-paused', () => update('playing', false));
  wc.on('audio-state-changed', () => syncTabPower(id, tab));
  wc.on('enter-html-full-screen', () => update('fullscreen', true));
  wc.on('leave-html-full-screen', () => update('fullscreen', false));
  wc.on('will-prevent-unload', () => {
    if (tab.__discarding) {
      tab.__discarding = false;
      tab.dirty = true;
      delete tab.scroll;
    }
  });
  wc.on('dom-ready', () => {
    tab.power = undefined;
    syncTabPower(id, tab);
  });
  wc.on('did-finish-load', () => {
    if (wc.getURL() === 'about:blank') return; // temporary warm-up document
    const pos = tab.scroll;
    delete tab.scroll;
    if (prefs.value.scroll && pos && pos.url === wc.getURL()) {
      // Apply synchronously first: window.scrollTo updates the layout scroll
      // offset even on a hidden page (Chromium's occlusion tracker reports
      // covered windows as hidden, and rAF never fires there), so the
      // position sticks regardless of whether a frame is produced. The rAF
      // pass re-asserts it on the first painted frame in case the page
      // scrolled itself during load. 'instant' bypasses CSS smooth-scroll,
      // which would otherwise need frames to complete.
      wc.executeJavaScriptInIsolatedWorld(998, [{ code:
        `(() => { const apply = () => { try {
          window.scrollTo({ left: ${pos.x}, top: ${pos.y}, behavior: 'instant' });
        } catch {} };
        apply(); requestAnimationFrame(apply); })(); void 0;`
      }]).catch(() => {});
    }
  });
  view.webContents.on('page-title-updated', (_e, title) => {
    const t = views.get(id);
    if (t && t.title !== title) { t.title = title; sendTabs(t.win); }
    try { histVisit(view.webContents.getURL(), title); } catch { /* ignore */ }
    sbFeedTab(id);
  });
  // A real main-frame navigation (the about:blank warm-up excluded) marks
  // the tab: the UA-patch init continuation and the post-startup first-tab
  // creation must never supersede a navigation that already happened —
  // their reload would surface as a suppressed -3 and silently destroy the
  // user's page (probe-verified: launch, type a URL during startup, watch
  // it vanish to about:blank while a fresh New Tab steals focus).
  view.webContents.on('did-start-navigation', (_e, navUrl, _inPlace, isMainFrame) => {
    if (isMainFrame && navUrl && navUrl !== 'about:blank') tab.__realNav = true;
  });
  view.webContents.on('did-navigate', (_e, navUrl) => {
    locationControls?.forget(view.webContents);
    const current = tabForWc(view.webContents);
    if (current) current.locationStatus = '';
    if (navUrl === 'about:blank' && tab.initializing) return;
    // The tab itself navigating leaves the home-search overlay behind.
    try { if (hsOv && hsOv.on && hsOv.tabId === id) hsExit(); } catch { /* ignore */ }
    const t = views.get(id);
    if (!t || t.view !== view) return;
    Object.assign(t, { url: navUrl, home: isStartPage(navUrl), dirty: false, capture: false,
      playing: false, fullscreen: false, pip: false });
    syncTabPower(id, t);
    sendTabs(t.win);
    sessions.changed();
    try { histVisit(navUrl); } catch { /* ignore */ }
    try { t.win.webContents.send('nav:state', readNavState(t.win)); } catch {}
    sbFeedTab(id);
    applyZoom(view);
  });
  // Ctrl+= / Ctrl+- / Ctrl+0 zoom (also numpad).
  view.webContents.on('before-input-event', (e, input) => {
    const win = tab.win;
    try {
      // Windows eats Ctrl+Shift+Alt combos at the OS level (Alt keydown
      // activates the window/menu) so the page never sees them. When the
      // full Netflix stats combo arrives, swallow the native event and
      // re-inject via sendInputEvent, which goes through Chromium's real
      // input pipeline and produces trusted KeyboardEvents the player
      // will honour. Standalone Alt and Alt+Tab are unaffected.
      if (input.type === 'keyDown' && input.control && input.shift && input.alt
        && String(input.key || '').toLowerCase() === 's') {
        e.preventDefault();
        const mods = ['control', 'shift', 'alt'];
        const inj = (type) => {
          try { view.webContents.sendInputEvent({ type, keyCode: 's', modifiers: mods }); } catch {}
        };
        inj('keyDown');
        inj('keyUp');
        return;
      }
      // Swallow the Alt keydown when Ctrl+Shift are already held so
      // Windows doesn't steal focus mid-combo before S arrives.
      if (input.type === 'keyDown' && input.key === 'Alt' && input.control && input.shift) {
        e.preventDefault();
        return;
      }
      if (!input.control || input.type !== 'keyDown') return;
      const k = String(input.key || '').toLowerCase();
      if (k === '=' || k === '+' || k === 'add' || k === 'numadd') { e.preventDefault(); bumpZoom(win, 0.5); }
      else if (k === '-' || k === '_' || k === 'subtract' || k === 'numsub') { e.preventDefault(); bumpZoom(win, -0.5); }
      else if (k === '0' || k === 'num0') { e.preventDefault(); resetZoom(win); }
    } catch { /* ignore */ }
  });
  view.webContents.on('did-finish-load', () => {
    // The temporary renderer used while wiring the debugger has no client hints.
    if (view.webContents.getURL() === 'about:blank') return;
    autofillLogin(view);
    primeClientHintValues(view.webContents);
  });
  view.webContents.on('did-navigate-in-page', (_e, navUrl, isMainFrame) => {
    if (isMainFrame === false) return;
    const t = views.get(id);
    if (!t || t.view !== view) return;
    t.url = navUrl;
    t.home = isStartPage(navUrl);
    sendTabs(t.win);
    sessions.changed();
    try { histVisit(navUrl); } catch { /* ignore */ }
    sbFeedTab(id);
  });
  // No more silent white screens: surface load failures and dead renderers.
  view.webContents.on('did-fail-load', (_e, code, desc, validatedURL, isMainFrame) => {
    if (code === -3) return; // aborted (e.g. superseded by a new navigation)
    // Sub-frame failures (e.g. an ad iframe killed by the blocker) must NOT
    // nuke the whole tab — only main-frame failures get the error page.
    if (isMainFrame === false) return;
    console.warn(`[tab ${id}] did-fail-load ${code} ${desc} :: ${validatedURL}`);
    const tab = views.get(id);
    if (tab) tab.url = validatedURL;
    const errPage = 'file://' + path.join(__dirname, 'pages', 'error.html').replace(/\\/g, '/')
      + `?url=${encodeURIComponent(validatedURL)}&code=${encodeURIComponent(code)}&desc=${encodeURIComponent(desc)}`;
    if (!validatedURL.includes('pages/error.html')) view.webContents.loadURL(errPage);
  });
  view.webContents.on('render-process-gone', (_e, details) => {
    console.warn(`[tab ${id}] render-process-gone: ${details.reason}`);
    const tab = views.get(id);
    const cur = tab ? tab.url : HOME_URL;
    if (!cur.includes('pages/error.html')) {
      const errPage = 'file://' + path.join(__dirname, 'pages', 'error.html').replace(/\\/g, '/')
        + `?url=${encodeURIComponent(cur)}&code=crashed&desc=${encodeURIComponent('renderer ' + details.reason)}`;
      view.webContents.loadURL(errPage);
    }
  });
  view.webContents.on('unresponsive', () => { try { console.warn(`[tab ${id}] unresponsive: ${views.get(id)?.url}`); } catch {} });
  // window.close() from page script (e.g. an extension popup tab that does
  // `await openPlayerPage(); window.close();`) destroys this webContents
  // without ever going through closeTabById — the old code kept a zombie
  // view in `views`, and the next showTab/closeTabById on it threw
  // "Can't add a destroyed child view", leaving a blank window with a
  // dangling activeId (and no home tab after the last close). Reap it here.
  {
    let viewWcId = -1;
    try { viewWcId = view.webContents.id; } catch { /* ignore */ }
    view.webContents.on('destroyed', () => {
      const t = views.get(id);
      if (!t || t.view !== view) return; // closeTabById / window teardown already reaped it
      VIEWPORT_WC.delete(viewWcId);
      // Intentional idle-tab discard: keep the strip entry, drop the view.
      if (t.__discarding) {
        t.__discarding = false;
        t.discarded = true;
        t.view = null;
        sbFeed({ kind: 'removed', tabId: viewWcId });
        try { console.log(`[td] discarded tab ${id} (renderer freed)`); } catch { /* ignore */ }
        const dw = t.win;
        if (dw && !dw.isDestroyed()) {
          if (activeIdOf(dw) === id) showTab(dw, id);
          else sendTabs(dw);
        }
        return;
      }
      views.delete(id);
      sessions.changed();
      const tw = t.win;
      if (tw && !tw.isDestroyed()) {
        if (t.view && tw.contentView.children.includes(t.view)) { try { tw.contentView.removeChildView(t.view); } catch { /* ignore */ } }
        ensureActiveTab(tw);
        try { tw.webContents.send('tabs:update', serializeTabs(tw)); } catch { /* ignore */ }
      }
      try { sbFeed({ kind: 'removed', tabId: viewWcId }); } catch { /* ignore */ }
      console.log(`[tab ${id}] webContents destroyed (self-close) — reaped`);
    });
  }
  // Homebrew DOM ad-skipper: runs as PAGE code (main world) on YouTube so it
  // shares YouTube's own event/DOM context. Loaded once from disk.
  view.webContents.on('dom-ready', () => {
    // Themed scrollbar for page content: glass track + thumb in the active
    // theme's accent colors (mockup photon-scrollbar.css design). Rebuilt
    // from the current theme at every dom-ready; ui:set re-inserts across
    // live tabs so a theme flip updates open pages too (newest sheet wins).
    try { view.webContents.insertCSS(pageThemeCss(readUiThemeId())).catch(() => {}); } catch { /* ignore */ }
    try {
      const u = view.webContents.getURL();
      if (/^https?:\/\//.test(u)) {
        // Media Capabilities honesty patch (page main world — contextIsolation
        // means preload patches never reach site scripts). Netflix reads
        // navigator.mediaCapabilities.decodingInfo() and caps stream quality
        // to the highest config reported smooth+powerEfficient; Electron
        // under-reports H.264 hardware decode at 1080p+ (GPU detection
        // quirks), so Netflix serves 720p instead of Full HD. Upgrade
        // avc1/avc3 results — every GPU since ~2010 does 1080p H.264 in
        // hardware. Idempotent via __photonMcaps flag.
        view.webContents.executeJavaScript(`(() => { try {
          if (window.__photonMcaps) return 'already';
          window.__photonMcaps = 1;
          const mc = navigator.mediaCapabilities;
          if (mc && typeof mc.decodingInfo === 'function') {
            const orig = mc.decodingInfo.bind(mc);
            mc.decodingInfo = (config) => Promise.resolve(orig(config)).then((r) => {
              try {
                const ct = (config && config.video && config.video.contentType) || '';
                if (r && r.supported && /avc1|avc3/i.test(ct)) { r.smooth = true; r.powerEfficient = true; }
              } catch { /* keep original */ }
              return r;
            });
          }
          return 'patched';
        } catch (e) { return 'err:' + String(e); } })();`)
          .catch(() => {});
      }
      // Facebook promoted units (sponsored posts / in-game ad cards): the
      // creative and slot data are first-party, so removal happens in the
      // page — one script, also re-injected into facebook.com subframes by
      // armFrameInject (top-level insertCSS/executeJavaScript never reaches
      // child frames).
      if (/^https?:\/\/([^/]+\.)?facebook\.com\//.test(u)) {
        if (FB_AD_SRC) view.webContents.executeJavaScript(FB_AD_SRC).catch(() => {});
        return;
      }
      if (!/^https?:\/\/(www\.|m\.)?youtube\.com\//.test(u)) return;
      view.webContents.insertCSS(YT_AD_CSS).catch(() => {});
      if (SKIPPER_SRC) view.webContents.executeJavaScript(SKIPPER_SRC).catch(() => {});
    } catch { /* ignore */ }
  });
  // Native right-click menu for page content.
  let ctxMenuSeq = 0;
  view.webContents.on('context-menu', async (_e, p) => {
    const win = tab.win;
    const mySeq = ++ctxMenuSeq;
    const wc = view.webContents;
    const ef = p.editFlags || {};
    const t = [];
    const pageUrl = wc.getURL();
    // Spell lookup runs early (async) but the items are pushed AFTER the
    // Check spelling while typing line below — the suggestion list belongs
    // grouped under the spellcheck section, not at the top of the menu.
    // Candidates come from OUR engine (spell-engine.js via the worker) so
    // the menu lists matches even when Chromium never flagged the token.
    let spellBlock = null;
    let spellScOn = true;
    if (p.isEditable) {
      try {
        try { spellScOn = wc.session.isSpellCheckerEnabled(); } catch { /* keep */ }
        if (spellScOn) {
          const q = await spellMenuQuery(wc, p);
          if (q.word) {
            const res = await spellMenuCandidates(q.word, q.chromiumAlts, !!q.flagged);
            if (res.misspelled) spellBlock = { word: q.word, cands: res.cands.slice(0, 7) };
          }
        }
      } catch { /* ignore */ }
    }
    if (p.linkURL) {
      t.push(
        { label: 'Open link in new tab', click: () => { const nid = createTab(win, p.linkURL); showTab(win, nid); } },
        { label: 'Copy link address', click: () => clipboard.writeText(p.linkURL) },
        { type: 'separator' }
      );
    }
    if (p.hasImageContents && p.srcURL) {
      t.push(
        { label: 'Open image in new tab', click: () => { const nid = createTab(win, p.srcURL); showTab(win, nid); } },
        { label: 'Save image as…', click: () => saveImageAs(p.srcURL, win) },
        { label: 'Set as desktop background', click: () => setImageAsBackground(p.srcURL, pageUrl) },
        { label: 'Copy image address', click: () => clipboard.writeText(p.srcURL) },
        { type: 'separator' }
      );
    }
    if (p.selectionText) {
      const q = p.selectionText.trim().slice(0, 40);
      t.push(
        { label: `Search Google for "${q}"`, click: () => { const nid = createTab(win, 'https://www.google.com/search?q=' + encodeURIComponent(p.selectionText.trim())); showTab(win, nid); } },
        // Always offer Copy for a selection; canCopy is flaky on AI-answer
        // and shadow-DOM pages, so fall back to writing the plain text.
        {
          label: 'Copy',
          click: () => {
            try { wc.copy(); } catch { /* ignore */ }
            if (p.selectionText) clipboard.writeText(p.selectionText);
          }
        },
        // Paste next to Copy when text is highlighted, not only when the
        // field reports editable (user asked for Copy/Paste on selection).
        { label: 'Paste', enabled: true, click: () => { try { wc.paste(); } catch { /* ignore */ } } },
        { type: 'separator' }
      );
    }
    if (p.isEditable) {
      t.push(
        { label: 'Undo', enabled: !!ef.canUndo, click: () => wc.undo() },
        { label: 'Redo', enabled: !!ef.canRedo, click: () => wc.redo() },
        { type: 'separator' },
        { label: 'Cut', enabled: !!ef.canCut, click: () => wc.cut() },
        { label: 'Copy', enabled: !!ef.canCopy, click: () => wc.copy() },
        // canPaste is unreliable in Electron; always enable and let paste no-op if empty.
        { label: 'Paste', enabled: true, click: () => { try { wc.paste(); } catch { /* ignore */ } } },
        { label: 'Select all', enabled: !!ef.canSelectAll, click: () => wc.selectAll() },
        {
          label: 'Check spelling while typing',
          type: 'checkbox',
          checked: spellScOn,
          click: (mi) => { try { wc.session.setSpellCheckerEnabled(!!mi.checked); } catch { /* ignore */ } }
        }
      );
      // Engine suggestions + dictionary adds, grouped right under the
      // spellcheck line (user-requested layout).
      if (spellBlock) {
        if (spellBlock.cands.length) {
          t.push({ type: 'separator' });
          for (const c of spellBlock.cands) {
            t.push({ label: casedWord(spellBlock.word, c), click: () => spellMenuReplace(wc, spellBlock.word, c, p) });
          }
        } else {
          t.push({ type: 'separator' }, { label: 'No spelling suggestions', enabled: false });
        }
        t.push(
          { type: 'separator' },
          {
            label: 'Add to dictionary',
            submenu: [
              { label: spellBlock.word, click: () => spellAddToDict(wc, spellBlock.word, p) },
              { type: 'separator' },
              { label: 'Add more words…', click: () => spellAddMoreWordsDialog(win, wc) }
            ]
          }
        );
      }
      t.push({ type: 'separator' });
    }
    t.push(
      { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
      { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
      { label: 'Reload', click: () => wc.reload() },
      { type: 'separator' },
      { label: 'Select all', click: () => wc.selectAll() }
    );
    if (mySeq !== ctxMenuSeq) return; // a newer right-click superseded this build
    Menu.buildFromTemplate(t).popup({ window: win });
  });
  view.webContents.setWindowOpenHandler(({ url: popupUrl }) => {
    const win = tab.win;
    // Open popups as new tabs instead of new windows. Magnet links go
    // straight to qBittorrent — no point creating a tab for them.
    if (isMagnetUrl(popupUrl) && qbittorrentPath()) { openInQBittorrent(popupUrl); return { action: 'deny' }; }
    // OAuth consent popups stay popups so window.opener survives (the
    // consent-complete page posts the login result back to the opener).
    if (isAuthPopupUrl(popupUrl)) return { action: 'allow', overridePopupWindow: true };
    const nid = createTab(win, popupUrl);
    showTab(win, nid);
    return { action: 'deny' };
  });
  view.webContents.on('did-create-window', (child, details) => {
    // Only auth flows are ever allowed as popups here, so size them all
    // as dialogs (about:blank-first popups are resized the same way).
    try {
      child.setBounds({ width: 540, height: 720 });
      child.center();
    } catch { /* ignore */ }
  });
  armFrameInject(view.webContents);
  view.webContents.on('will-navigate', (_e, navUrl) => {
    if (isMagnetUrl(navUrl) && qbittorrentPath()) {
      // Magnet link clicked on a page: hand off to qBittorrent, no navigation.
      _e.preventDefault();
      openInQBittorrent(navUrl);
      return;
    }
    if (isPdfUrl(navUrl) && String(navUrl).startsWith('file:') && sumatraPdfPath()) {
      // Local PDF clicked from a page: send it to Sumatra via the download
      // pipeline instead of letting the built-in viewer render it.
      _e.preventDefault();
      try { view.webContents.downloadURL(navUrl); } catch { /* ignore */ }
      return;
    }
    if (navUrl.startsWith('file://') && !navUrl.includes(path.join(__dirname, 'pages').replace(/\\/g, '/'))) {
      // allow only our bundled pages for file:// to reduce local-file exposure
    }
  });

  // UA-CH JS patch: run in the MAIN world at document-start (before any
  // page script) so navigator.userAgentData reports a Google Chrome brand
  // list matching the sec-ch-ua headers rewritten in applyHeaderShims().
  // Debugger attach is per-WebContents and does not conflict with the
  // --remote-debugging-port CDP endpoint.
  let uaPatchReady = null;
  try {
    // Warm the renderer first: debugger.sendCommand on a webContents that has
    // never navigated stalls ~5.1 s (Page.enable only completes once an
    // about:blank-class renderer exists), which made every wait-then-load race
    // lose by ~300 ms and let the first document commit unpatched — exactly
    // what Google sign-in fingerprints.
    tab.initializing = true;
    try { view.webContents.loadURL('about:blank').catch(() => {}); } catch {}
    view.webContents.debugger.attach('1.3');
    uaPatchReady = view.webContents.debugger.sendCommand('Page.enable')
      .then(() => view.webContents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: buildDocStartSource() }))
      .then(
        (res) => {
          try { const to = views.get(id); if (to && res && res.identifier) to.__uaScriptId = res.identifier; } catch { /* ignore */ }
          return null;
        },
        (e) => { console.warn(`[ua] addScriptToEvaluateOnNewDocument rejected (tab ${id}) at ${Date.now()}:`, e && e.message); return null; }
      );
  } catch (err) {
    console.warn('[ua] UA-CH patch failed:', err && err.message);
  }
  // Load only after the document-start script is registered — a cold start
  // can take >1.5 s and let the first document commit unpatched (Google
  // sign-in sees the unpatched first paint). 5 s covers debugger attach +
  // addScript on a cold boot.
  let warmupTimeout;
  Promise.race([
    Promise.resolve(uaPatchReady).catch(() => {}),
    new Promise((r) => { warmupTimeout = setTimeout(r, 5000); }),
  ]).then(() => {
    clearTimeout(warmupTimeout);
    if (tab.view !== view || wc.isDestroyed()) return;
    tab.initializing = false;
    // If a real navigation landed while the UA patch was being armed
    // (nav:go during startup, fast omnibox entry, link click), loading
    // target now would supersede the user's page — the supersede shows up
    // as a suppressed -3, so their page would just silently vanish.
    if (tab.__realNav) return;
    try { loadUrlOrHandoff(view.webContents, target); } catch (err) {
      console.warn('[tab] initial load failed:', err && err.message);
    }
  });
}

function closeTabById(win, tabId) {
  const tab = views.get(tabId);
  if (!tab || tab.win !== win) return;
  if (!tab.home && webUrl(tab.url)) {
    closedTabs.unshift({ id: tabId, url: tab.url, title: tab.title, pinned: !!tab.pinned });
    closedTabs.length = Math.min(closedTabs.length, 25);
  }
  if (hsOv?.tabId === tabId) hsExit();
  let wcId = -1;
  try { if (tab.view) wcId = tab.view.webContents.id; } catch { /* ignore */ }
  if (wcId >= 0) VIEWPORT_WC.delete(wcId);
  if (tab.view && viewVisible(win, tab.view)) { try { win.contentView.removeChildView(tab.view); } catch { /* ignore */ } }
  // Drop the entry BEFORE closing so the webContents 'destroyed' handler
  // (see createTab) finds nothing to reap and stays a no-op for this path.
  views.delete(tabId);
  sessions.changed();
  try { if (tab.view) tab.view.webContents.close(); } catch { /* ignore */ }
  if (wcId >= 0) sbFeed({ kind: 'removed', tabId: wcId });
  // Always reconcile the active tab — covers closing the active tab AND a
  // dangling activeId left by a webContents that died outside this path.
  ensureActiveTab(win);
  try { win.webContents.send('tabs:update', serializeTabs(win)); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Idle-tab discard (Memory Saver style). Background tabs idle past the
// configured timeout free their renderer process; the strip keeps url/title
// and showTab restores by recreating the view. Active, audio, fullscreen,
// capturing, downloading, and local about:/file: pages are never discarded.
// ---------------------------------------------------------------------------
ipcMain.on('tab:activity', (e, key, value) => {
  const id = tabIdForSender(e.sender);
  const tab = views.get(id);
  if (!tab || e.senderFrame !== e.sender.mainFrame) return;
  if (key === 'edited') tab.dirty = true;
  if (key === 'pip') {
    tab.pip = !!value;
    syncTabPower(id, tab);
  }
});

// ---------------------------------------------------------------------------
// UI theme (chrome colors + textures). Stored as { id } in userData; the
// renderer registry (renderer/themes.js) supplies the actual colors.
// ---------------------------------------------------------------------------
function uiThemeFile() { return path.join(app.getPath('userData'), 'ui-theme.json'); }
let themeId = readJson(uiThemeFile()).id || UI_THEMES.defaultId;
function readUiThemeId() { return themeId; }
function writeUiThemeId(id) {
  writeJson(uiThemeFile(), { id: String(id) });
  themeId = String(id);
}
// Page-content scrollbar CSS for a theme (mockup photon-scrollbar.css
// design: 14px, glass track, padded accent thumb). Inlined colors — CSS
// custom properties don't cross from the chrome document into page content.
function pageScrollbarCss(id) {
  const t = UI_THEMES.byId(id) || UI_THEMES.byId(UI_THEMES.defaultId) || {};
  const track = t.sbTrack || 'rgba(18,22,24,0.55)';
  const edge = t.sbTrackEdge || 'rgba(255,255,255,0.12)';
  const thumb = t.sbThumb || t.accent || '#4c8dff';
  return '::-webkit-scrollbar{width:14px;height:14px;}' +
    '::-webkit-scrollbar-track{background:' + track + ';border:1px solid ' + edge + ';border-radius:7px;}' +
    '::-webkit-scrollbar-thumb{background:' + thumb + ';border:3px solid transparent;background-clip:padding-box;border-radius:7px;min-height:40px;}' +
    '::-webkit-scrollbar-thumb:hover{filter:brightness(1.12);}' +
    '::-webkit-scrollbar-corner{background:transparent;}';
}
// Live Start Page widget colors for the active theme (mockup design: the
// weather pill and search pill use the widget/widgetBorder/widgetText/
// widgetMuted slots every theme defines but nothing consumed until now).
// Published as :root custom properties with pw- prefixed names so they can
// never collide with a website's own variables; the LSP CSS reads them via
// var(--pw-widget, <current hardcoded value>) fallbacks, so pages that never
// get this sheet (or a stale one) keep the exact old look.
function pageWidgetVarsCss(id) {
  const t = UI_THEMES.byId(id) || UI_THEMES.byId(UI_THEMES.defaultId) || {};
  const bg = t.widget || 'rgba(16,20,22,0.5)';
  const border = t.widgetBorder || 'rgba(255,255,255,0.14)';
  const text = t.widgetText || '#f2f5f6';
  const muted = t.widgetMuted || 'rgba(242,245,246,0.7)';
  const accent = t.sbThumb || t.accent || '#4c8dff';
  return ':root{--pw-widget:' + bg + ';--pw-widget-border:' + border +
    ';--pw-widget-text:' + text + ';--pw-widget-muted:' + muted +
    ';--pw-widget-accent:' + accent + ';}';
}
// Page-content theme CSS for a theme: scrollbar rules plus the LSP widget
// color variables, as one sheet.
let cachedSheet;
function pageThemeCss(id) {
  if (cachedSheet?.id !== id) cachedSheet = { id, css: pageScrollbarCss(id) + pageWidgetVarsCss(id) };
  return cachedSheet.css;
}
// Sync fetch of the active theme's page CSS (scrollbar + LSP widget vars)
// for preload-view.js. The tab preload injects this at document_start so
// the native grey Chromium scrollbar never paints before the themed sheet
// lands on dom-ready (insertCSS alone left a grey bar flashing on every
// load) and so the start-page widgets have their colors before first paint.
ipcMain.on('photon:page-sb-css', e => {
  try { e.returnValue = pageThemeCss(readUiThemeId()); } catch { e.returnValue = ''; }
});

// ---------------------------------------------------------------------------
// Netflix video quality (settings GUI: 1080p Full HD vs 720p HD).
//   hd — document-start reports max(native, 8) hardwareConcurrency so the HD
//        ladder (h264-hpl40, AV1 L4.0 rungs — minCores 5) unlocks on <=4-core
//        CPUs, and software-decoded AV1 is rejected from decodingInfo so
//        playback falls back to hardware H.264 at Full HD. GPUs that decode
//        AV1 in hardware (powerEfficient true) keep AV1 untouched.
//   sd — stock core count: Netflix stays on the 720p H.264 rungs.
// The av01 gate ships in every mode; the core spoof is what the setting toggles.
// ---------------------------------------------------------------------------
function nfxQualityFile() { return path.join(app.getPath('userData'), 'nfx-quality.json'); }
let nfxQuality = readJson(nfxQualityFile()).quality;
function readNfxQuality() { return ['sd', '480'].includes(nfxQuality) ? nfxQuality : 'hd'; }
function writeNfxQuality(q) {
  const c = { quality: (q === 'sd' || q === '480') ? q : 'hd' };
  writeJson(nfxQualityFile(), c);
  nfxQuality = c.quality;
  return c;
}

// ---------------------------------------------------------------------------
// The old low-spec signal now controls glass only. Wallpaper, timers and
// renderer retention can be tuned individually without changing the theme.
// ---------------------------------------------------------------------------
function panelTimeout() { return 1000 * (gaming ? 30 : prefs.value.panelSeconds); }
// Dismissed search results and address suggestions are rebuilt on demand.
// Keep a short grace period for focus changes while entering a game.
function overlayTimeout() { return gaming ? 5000 : panelTimeout(); }
const panelWatchers = new Map();
function watchPanel(panel, kind) {
  require('./browser/panels').watchPanel(panel, kind, panelTimeout, panelWatchers);
}
function isStartPage(url) {
  return url === HOME_URL || /^chrome-extension:\/\/[^/]+\/pages\/newtab\/newtab\.html(?:[?#]|$)/.test(url);
}
// Push state to every renderer that can act on it; each preload also pulls it
// once on load, so late-created views self-sync without a hook here.
function lowSpecSend(wc) {
  try { if (wc && !wc.isDestroyed()) wc.send('lowspec:state', !prefs.value.glass); } catch { /* ignore */ }
}
function lowSpecBroadcast() {
  try {
    for (const win of BrowserWindow.getAllWindows()) lowSpecSend(win.webContents);
    for (const [, t] of views) lowSpecSend(t && t.view ? t.view.webContents : null);
  } catch { /* ignore */ }
  lowSpecSend(hsOv && hsOv.wc);
  lowSpecSend(sgOv && sgOv.wc);
}
// Wallpaper power: the videos live in the home tab's renderer and may only
// burn CPU while that tab is actually on screen. Every tab view gets the
// message; only the new tab page listens, everything else ignores it.
function syncTabPower(id, tab) {
  const win = tab.win;
  if (!tab.view || tabIsDead(tab) || !win || win.isDestroyed()) return;
  const wc = tab.view.webContents;
  const selected = activeIdOf(win) === id;
  const minimized = win.isMinimized() || !win.isVisible();
  const settings = prefs.value;
  const reduce = gaming || (selected ? settings.throttleMinimized : settings.throttleTabs);
  const protectedMedia = !tab.home && !!activity(tab);
  const throttle = reduce && !protectedMedia && (!selected || minimized);
  if (tab.throttled !== throttle) {
    wc.setBackgroundThrottling(throttle);
    tab.throttled = throttle;
  }
  // A detached WebContentsView doesn't reliably get a visibility transition
  // on every platform. Explicitly hide only ordinary background views.
  tab.view.setVisible(selected || !throttle);
  if (tab.home) {
    const power = !(gaming || settings.pauseWallpaper) || (selected && !minimized);
    if (tab.power !== power) wc.send('home:power', power);
    tab.power = power;
  }
}
function syncWindowPower(win) {
  for (const [id, t] of views) if (t.win === win) syncTabPower(id, t);
  if (hsOv?.ownerWin === win && !hsOv.wc.isDestroyed()) {
    hsOv.wc.setBackgroundThrottling(!hsOv.attached || win.isMinimized() || !win.isVisible());
  }
}
// Idle expiry for the keep-alive overlays (lever 3). hsOpenQuery rebuilds a
// destroyed search overlay and omni:sg-show rebuilds a destroyed dropdown, so
// collection is invisible beyond the first re-open cost.
let hsIdleTimer = null;
let sgIdleTimer = null;
function hsIdleCancel() {
  try { if (hsIdleTimer) { clearTimeout(hsIdleTimer); hsIdleTimer = null; } } catch { /* ignore */ }
}
function sgIdleCancel() {
  try { if (sgIdleTimer) { clearTimeout(sgIdleTimer); sgIdleTimer = null; } } catch { /* ignore */ }
}
function hsIdleArm() {
  try {
    hsIdleCancel();
    if (!overlayTimeout() || !hsOv || hsOv.on || hsOv.attached) return;
    hsIdleTimer = setTimeout(() => {
      hsIdleTimer = null;
      try {
        const o = hsOv;
        if (!o || o.on || o.attached) return; // reopened or re-shown meanwhile
        if (!o.wc || o.wc.isDestroyed()) return;
        if (o.wc.isCurrentlyAudible() || o.wc.isBeingCaptured()) {
          hsIdleArm();
          return;
        }
        o.wc.close();
      } catch { /* ignore */ }
    }, overlayTimeout());
  } catch { /* ignore */ }
}
function sgIdleArm() {
  try {
    sgIdleCancel();
    if (!overlayTimeout() || !sgOv || sgOv.attached) return;
    sgIdleTimer = setTimeout(() => {
      sgIdleTimer = null;
      try {
        const o = sgOv;
        if (!o || o.attached) return;
        if (o.wc && !o.wc.isDestroyed()) o.wc.close();
      } catch { /* ignore */ }
    }, overlayTimeout());
  } catch { /* ignore */ }
}
function performanceState() {
  return { ...prefs.value, profile: profileOf(prefs.value), gaming, hardwareAtLaunch };
}
// Auto Gaming Mode. Every source reports into one hub: installed game
// processes and a fullscreen window in front (game-watch.js), plus the
// focused Photon window being fullscreen or the active tab sitting on a game
// site — Facebook games like UNO run inside a tab, so no process ever shows
// up. The hub switches on the moment any source fires and off exactly 30 s
// after the last one goes quiet. Turning Gaming Mode off by hand while a
// signal is live holds the auto switch off until that signal clears, and a
// manual ON is never revoked by the hub.
const gameSignal = createGameSignalHub({
  onChange(active) {
    gameWatchSignal = active;
    if (active) {
      if (gamingAutoHold || gaming) return;
      applyPerformance({ gaming: true }, 'auto');
      gamingAutoOwned = true;
    } else {
      gamingAutoHold = false;
      if (gamingAutoOwned) {
        gamingAutoOwned = false;
        applyPerformance({ gaming: false }, 'auto');
      }
    }
  },
});
const gameWatch = createGameWatch({ onSignal: (active) => gameSignal.set('process', active) });

// Browser-side source. Cheap: a few window queries every five seconds.
let gameSiteTimer = null;
function pollBrowserGameSignal() {
  let on = false;
  for (const win of winState.keys()) {
    try {
      if (win.isDestroyed() || !win.isFocused()) continue;
      if (win.isFullScreen && win.isFullScreen()) { on = true; break; }
      const tab = views.get(activeIdOf(win));
      const wc = tab && tab.view && tab.view.webContents;
      if (wc && !wc.isDestroyed() && isGameUrl(wc.getURL())) { on = true; break; }
    } catch { /* window went away mid-loop */ }
  }
  gameSignal.set('browser', on);
}
function startBrowserGamePoll() {
  if (gameSiteTimer) return;
  pollBrowserGameSignal();
  gameSiteTimer = setInterval(pollBrowserGameSignal, 5000);
  if (gameSiteTimer.unref) gameSiteTimer.unref();
}
function stopBrowserGamePoll() {
  if (gameSiteTimer) { clearInterval(gameSiteTimer); gameSiteTimer = null; }
  gameSignal.set('browser', false);
}
function applyPerformance(patch, source) {
  const previous = prefs.value;
  const wasGaming = gaming;
  const { gaming: game, ...changes } = patch;
  if (Object.keys(changes).length) prefs.update(changes);
  if (typeof game === 'boolean') {
    if (source !== 'auto') {
      gamingAutoOwned = false;
      gamingAutoHold = !game && gameWatchSignal;
    }
    gaming = game;
  }
  const next = prefs.value;
  if (previous.gamingAuto !== next.gamingAuto) {
    if (next.gamingAuto) {
      gameWatch.start();
      startBrowserGamePoll();
    } else {
      gameWatch.stop();
      stopBrowserGamePoll();
    }
  }
  if (previous.recover !== next.recover) next.recover ? sessions.start() : sessions.clear();
  if (previous.glass !== next.glass) lowSpecBroadcast();
  if (previous.panelSeconds !== next.panelSeconds || wasGaming !== gaming) {
    hsIdleArm();
    sgIdleArm();
    for (const refresh of panelWatchers.values()) refresh();
  }
  if (previous.voiceOnDemand !== next.voiceOnDemand || wasGaming !== gaming) syncVoicePolicy();
  const state = performanceState();
  for (const win of winState.keys()) {
    syncWindowPower(win);
    win.webContents.send('chrome:effects', { animations: next.animations, gaming });
  }
  for (const t of views.values()) {
    if (t.view && !tabIsDead(t) && isSettingsUrl(t.url)) t.view.webContents.send('performance:changed', state);
  }
  return state;
}

// ---------------------------------------------------------------------------
// One dictionary, owned by the on-demand worker. Neither dictionary parsing
// nor suggestions block the browser thread.
// ---------------------------------------------------------------------------
let spellWorker = null;
let spellIdle;
const spellWait = new Map();   // word -> [resolve,...]
const spellDecCache = new Map(); // word -> { fix, alts }
function spellWorkerEnsure() {
  if (spellWorker) return spellWorker;
  try {
    const { Worker } = require('worker_threads');
    // Packaged builds read the worker from app.asar.unpacked (see package.json
    // asarUnpack) so the script is a real file regardless of asar support in
    // Worker thread loading.
    let wp = path.join(__dirname, 'spell-worker.js');
    if (app.isPackaged) wp = wp.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    const worker = new Worker(wp);
    spellWorker = worker;
    spellWorker.on('message', (m) => {
      if (!m || m.ready) { if (m && m.ready) console.log('[spell] worker ready'); return; }
      if (!m.w) return;
      if (spellDecCache.size >= 2000) spellDecCache.clear();
      if (m.r) spellDecCache.set(m.w, m.r);
      const waiters = spellWait.get(m.w);
      spellWait.delete(m.w);
      if (waiters) for (const res of waiters) res(Object.assign({ on: true }, m.r));
      clearTimeout(spellIdle);
      spellIdle = setTimeout(() => {
        if (worker === spellWorker && !spellWait.size) {
          spellWorker = null;
          worker.terminate();
        }
      }, 300000);
      spellIdle.unref();
    });
    worker.on('error', e => console.warn('[spell] worker error:', e.message));
    worker.on('exit', () => {
      if (worker !== spellWorker) return;
      spellWorker = null;
      for (const waiters of spellWait.values()) for (const resolve of waiters) resolve(null);
      spellWait.clear();
    });
  } catch (e) {
    console.warn('[spell] worker unavailable: ' + (e && e.message));
    spellWorker = null;
  }
  return spellWorker;
}
function spellWorkerAsk(word) {
  return new Promise((resolve, reject) => {
    const lw = String(word).toLowerCase();
    const known = spellDecCache.get(lw);
    if (known) { resolve(Object.assign({ on: true }, known)); return; }
    const wkr = spellWorkerEnsure();
    if (!wkr) { reject(new Error('no worker')); return; }
    const to = setTimeout(() => {
      const arr = spellWait.get(lw) || [];
      const i = arr.indexOf(resolver);
      if (i >= 0) arr.splice(i, 1);
      if (!arr.length) spellWait.delete(lw);
      resolve({ on: true, fix: null, alts: [] });
    }, 15000);
    const resolver = (r) => { clearTimeout(to); resolve(r); };
    if (!spellWait.has(lw)) {
      spellWait.set(lw, [resolver]);
      try { wkr.postMessage(lw); } catch (e) { clearTimeout(to); spellWait.delete(lw); reject(e); }
    } else {
      spellWait.get(lw).push(resolver);
    }
  });
}

// User dictionary: right-click "Add to dictionary" must also reach OUR
// engine (session.addWordToSpellCheckerDictionary only feeds Chromium —
// without this, the autocorrect would keep rewriting words the user
// explicitly whitelisted). Stored in userData/spell-words.json.
const spellUserWords = new Set();
let spellUserWordsLoaded = false;
function spellUserWordsFile() { return path.join(app.getPath('userData'), 'spell-words.json'); }
function ensureSpellUserWords() {
  if (spellUserWordsLoaded) return;
  spellUserWordsLoaded = true;
  try {
    const j = JSON.parse(fs.readFileSync(spellUserWordsFile(), 'utf8'));
    if (Array.isArray(j.words)) for (const w of j.words) spellUserWords.add(String(w).toLowerCase());
  } catch { /* ignore */ }
}
function addSpellUserWord(word) {
  ensureSpellUserWords();
  const lw = String(word || '').toLowerCase().trim();
  if (!lw || spellUserWords.has(lw)) return;
  spellUserWords.add(lw);
  try { writeJson(spellUserWordsFile(), { words: Array.from(spellUserWords).slice(0, 5000) }); } catch { /* ignore */ }
}

// Caret-word probe for the context menu (runs in the page MAIN world): the
// word sitting immediately before the caret, '' when there is none. params
// only carries misspelledWord when Chromium flagged it, which is exactly the
// case our engine needs to cover itself.
const CARET_WORD_SRC = `(() => { try {
  const el = document.activeElement;
  if (!el) return '';
  let text = '';
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
    const ty = String((el.type || 'text')).toLowerCase();
    if (ty === 'password' || ty === 'email' || ty === 'url' || ty === 'tel' || ty === 'number' || ty === 'hidden' || ty === 'file') return '';
    if (el.selectionStart == null || el.selectionStart !== el.selectionEnd) return '';
    text = el.value.slice(0, el.selectionStart);
  } else if (el.isContentEditable) {
    const s = window.getSelection();
    if (!s || !s.isCollapsed || !s.anchorNode || s.anchorNode.nodeType !== 3) return '';
    text = s.anchorNode.data.slice(0, s.anchorOffset);
  } else { return ''; }
  const m = /([A-Za-z][A-Za-z'-]*)$/.exec(text);
  return m ? m[1] : '';
} catch (e) { return ''; } })()`;

function casedWord(orig, rep) {
  return (/^[A-Z]/.test(String(orig || '')) && /^[a-z]/.test(String(rep || '')))
    ? String(rep).charAt(0).toUpperCase() + String(rep).slice(1)
    : String(rep || '');
}

async function spellMenuQuery(wc, p) {
  const chromiumAlts = Array.isArray(p.dictionarySuggestions) ? p.dictionarySuggestions.slice(0, 8) : [];
  const flagged = !!String(p.misspelledWord || '').trim();
  let word = String(p.misspelledWord || '').trim();
  if (!word) {
    const sel = String(p.selectionText || '').trim();
    if (sel) word = sel;
  }
  if (!word || word.indexOf(' ') >= 0 || !/^[A-Za-z][A-Za-z'-]*$/.test(word)) {
    word = '';
    try {
      word = await Promise.race([
        wc.executeJavaScript(CARET_WORD_SRC, true),
        new Promise((r) => setTimeout(() => r(''), 250)),
      ]);
    } catch { word = ''; }
    word = String(word || '').trim();
    if (!/^[A-Za-z][A-Za-z'-]*$/.test(word)) word = '';
  }
  return { word, chromiumAlts, flagged };
}

async function spellMenuCandidates(word, chromiumAlts, flagged) {
  const lw = String(word || '').toLowerCase();
  if (!lw) return { misspelled: false, cands: [] };
  if (word !== lw && !/^[A-Z][a-z'-]+$/.test(word)) return { misspelled: false, cands: [] };
  ensureSpellUserWords();
  const fallback = { misspelled: !!flagged, cands: flagged ? (chromiumAlts || []) : [] };
  if (spellUserWords.has(lw)) return fallback;
  let alts = [];
  let fix = null;
  try {
    const r = await Promise.race([
      spellWorkerAsk(lw),
      new Promise((res) => setTimeout(() => res(null), 1800)),
    ]);
    if (!r || r.known) return fallback;
    alts = r.alts || [];
    fix = r.fix || null;
  } catch { return fallback; }
  const out = [];
  const seen = new Set();
  const push = (x) => {
    const l = String(x || '').toLowerCase();
    if (!l || l === lw || seen.has(l)) return;
    seen.add(l);
    out.push(l);
  };
  if (fix) push(fix);
  for (const c of (chromiumAlts || [])) push(c);
  for (const a of alts) push(a);
  return { misspelled: true, cands: out.slice(0, 7) };
}

function spellMenuReplace(wc, expect, rep, p) {
  const raw = String(rep || '').toLowerCase();
  if (!raw) return;
  try {
    // Preferred path: our document-start helper re-validates the word span
    // and rewrites it even when Chromium never flagged it (replaceMisspelling
    // is a no-op for unflagged words like 'luke').
    wc.executeJavaScript(
      'window.__photonSpellReplace?window.__photonSpellReplace(' + JSON.stringify(expect) + ',' + JSON.stringify(raw) + '):false',
      true
    ).then((ok) => {
      if (ok) return;
      try { wc.replaceMisspelling(raw); } catch { /* ignore */ }
    }).catch(() => { try { wc.replaceMisspelling(raw); } catch { /* ignore */ } });
  } catch { try { wc.replaceMisspelling(raw); } catch { /* ignore */ } }
}

function spellAddToDict(wc, word, p) {
  try {
    const w = String(word || '').trim();
    if (!w) return;
    addSpellUserWord(w);
    (p.session || wc.session).addWordToSpellCheckerDictionary(w);
  } catch { /* ignore */ }
}

// "Add more words…" dialog: right-click looked a word up and the user wants
// to whitelist several of their own in one go. Tiny always-on-top window
// with a text field; words are split on commas/whitespace/newlines and each
// valid one is written to our spell-words.json plus Chromium's session
// custom dictionary.
let spellAddWin = null;
let spellAddTargetSession = null;
function spellAddMoreWordsDialog(win, wc) {
  try {
    spellAddTargetSession = wc.session;
    if (spellAddWin && !spellAddWin.isDestroyed()) { spellAddWin.focus(); return; }
    const htmlPath = path.join(app.getPath('userData'), 'spell-add-words.html');
    const html = [
      '<!doctype html><html><head><meta charset="utf-8"><style>',
      'body{font:13px system-ui,sans-serif;background:#1b1e22;color:#e8eaed;margin:0;padding:14px;}',
      'label{display:block;margin-bottom:8px;color:#c9cdd2;}',
      'input{width:100%;box-sizing:border-box;padding:7px 9px;border-radius:6px;border:1px solid #3c4043;background:#111418;color:#e8eaed;font:13px system-ui,sans-serif;outline:none;}',
      'input:focus{border-color:#8ab4f8;}',
      '.row{display:flex;gap:8px;justify-content:flex-end;margin-top:12px;}',
      'button{padding:6px 14px;border-radius:6px;border:1px solid #3c4043;background:#2a2e33;color:#e8eaed;font:12px system-ui,sans-serif;cursor:pointer;}',
      'button.primary{background:#8ab4f8;border-color:#8ab4f8;color:#0b0c0e;font-weight:600;}',
      'button:hover{filter:brightness(1.15);}',
      '.hint{color:#9aa0a6;font-size:11px;margin-top:6px;}',
      '</style></head><body>',
      '<label>Add one or more words to your dictionary</label>',
      '<input id="w" placeholder="pickel, photon, ..." autofocus>',
      '<div class="hint">Separate words with commas or spaces. They will never be flagged again.</div>',
      '<div class="row"><button id="c" type="button">Cancel</button><button id="a" class="primary" type="button">Add</button></div>',
      '<script>',
      "const { ipcRenderer } = require('electron');",
      "function done(words){ try { ipcRenderer.send('photon:spell-add-words', words); } catch (e) { try { window.close(); } catch (e2) {} } }",
      'function submit(){',
      "  const raw = String((document.getElementById('w') || {}).value || '');",
      "  done(raw.split(/[\\s,;]+/).map(function (s) { return s.trim(); }).filter(Boolean));",
      '}',
      "document.getElementById('a').addEventListener('click', submit);",
      "document.getElementById('c').addEventListener('click', function () { done([]); });",
      "document.getElementById('w').addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); else if (e.key === 'Escape') done([]); });",
      '</script></body></html>',
    ].join('');
    fs.writeFileSync(htmlPath, html);
    spellAddWin = new BrowserWindow({
      width: 430, height: 190, parent: win, modal: false, resizable: false,
      minimizable: false, maximizable: false, fullscreenable: false,
      alwaysOnTop: true, title: 'Add words to dictionary', autoHideMenuBar: true,
      webPreferences: { nodeIntegration: true, contextIsolation: false },
    });
    const wref = spellAddWin;
    wref.on('closed', () => { if (spellAddWin === wref) spellAddWin = null; });
    wref.loadFile(htmlPath);
  } catch { /* ignore */ }
}
ipcMain.on('photon:spell-add-words', (_e, words) => {
  try {
    const sess = spellAddTargetSession;
    spellAddTargetSession = null;
    for (const raw0 of (Array.isArray(words) ? words : [])) {
      const w = String(raw0 || '').trim();
      if (!/^[A-Za-z][A-Za-z'-]*$/.test(w)) continue;
      addSpellUserWord(w);
      try { if (sess) sess.addWordToSpellCheckerDictionary(w); } catch { /* ignore */ }
    }
    if (spellAddWin && !spellAddWin.isDestroyed()) spellAddWin.close();
  } catch { /* ignore */ }
});

const UA_CHROME_V = CHROME_SPOOF_FULL;
const UA_CHROME_MAJOR = UA_CHROME_V.split('.')[0];

// After a quality change, rebuild the per-tab document-start source and swap
// it onto every live tab, dropping the previously registered script so the
// next navigation runs only the new one (current pages keep their mode until
// they reload — stated in the settings hint).
function rewireDocStartScripts() {
  for (const [, tab] of views.entries()) {
    try {
      if (!tab || !tab.view || tab.discarded) continue;
      const wc = tab.view.webContents;
      if (!wc || wc.isDestroyed() || !wc.debugger.isAttached()) continue;
      const oldId = tab.__uaScriptId;
      if (oldId) { try { wc.debugger.sendCommand('Page.removeScriptToEvaluateOnNewDocument', { identifier: oldId }); } catch { /* ignore */ } }
      wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: buildDocStartSource() })
        .then((res) => { tab.__uaScriptId = res && res.identifier; }, () => { /* ignore */ });
    } catch { /* ignore */ }
  }
  // The results overlay is a keep-alive WebContentsView outside `views`, so
  // without this it would keep serving the previous quality's script (and the
  // Google-surface snippets in it) while every tab moved on.
  try {
    const o = hsOv;
    if (o && o.wc && !o.wc.isDestroyed() && o.wc.debugger.isAttached()) {
      if (o.__uaScriptId) { try { o.wc.debugger.sendCommand('Page.removeScriptToEvaluateOnNewDocument', { identifier: o.__uaScriptId }); } catch { /* ignore */ } }
      o.wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: buildDocStartSource() })
        .then((res) => { o.__uaScriptId = res && res.identifier; }, () => { /* ignore */ });
    }
  } catch { /* ignore */ }
}

// Document-start source for the spellcheck context menu. Runs in the page's
// MAIN world on every new document (via buildDocStartSource). All it does is
// expose window.__photonSpellReplace, which main calls via executeJavaScript
// when a right-click suggestion is clicked: re-derives the word at the caret,
// verifies it still reads exactly 'expect', then applies 'rep' with matching
// case through the React-safe native value setter (or execCommand inside
// contenteditable). The type-as-you-go auto-correct popup was removed at the
// user's request — the context menu is the only spell UI now.
// NOTE: no backticks / ${ } — this string is embedded in a template literal.
const SPELL_SRC = `
;(() => {
  try {
    if (window.__photonSpell) return; window.__photonSpell = 1;
    function editable(el) {
      if (!el || !el.tagName) return null;
      if (el.tagName === 'TEXTAREA') return el;
      if (el.tagName === 'INPUT') {
        const t = String(el.type || 'text').toLowerCase();
        if (t === 'password' || t === 'email' || t === 'url' || t === 'tel' || t === 'number' || t === 'hidden' || t === 'file' || t === 'checkbox' || t === 'radio' || t === 'submit' || t === 'button' || t === 'range' || t === 'color' || t === 'date' || t === 'time') return null;
        return el;
      }
      if (el.isContentEditable) return el;
      return null;
    }
    function wordInfo(el) {
      try {
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
          if (el.selectionStart !== el.selectionEnd || el.selectionStart == null) return null;
          const e = el.selectionStart;
          const m = /([A-Za-z][A-Za-z'-]*)$/.exec(el.value.slice(0, e));
          if (!m) return null;
          return { kind: 'f', el: el, start: e - m[1].length, end: e, word: m[1] };
        }
        const sel = window.getSelection();
        if (!sel || !sel.isCollapsed || !sel.anchorNode || sel.anchorNode.nodeType !== 3) return null;
        const node = sel.anchorNode;
        const m = /([A-Za-z][A-Za-z'-]*)$/.exec(node.data.slice(0, sel.anchorOffset));
        if (!m) return null;
        return { kind: 'c', node: node, start: sel.anchorOffset - m[1].length, end: sel.anchorOffset, word: m[1] };
      } catch (e) { return null; }
    }
    function applyFix(info, word) {
      if (info.kind === 'f') {
        const el = info.el;
        const v = el.value;
        if (info.end > v.length || v.slice(info.start, info.end) !== info.word) return false;
        const caret = el.selectionStart;
        const nv = v.slice(0, info.start) + word + v.slice(info.end);
        const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (!desc || !desc.set) return false;
        desc.set.call(el, nv);
        const shift = word.length - (info.end - info.start);
        const nc = (caret == null) ? nv.length : (caret >= info.end ? caret + shift : caret);
        try { el.setSelectionRange(nc, nc); } catch (e) {}
        try { el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: word })); }
        catch (e) { try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e2) {} }
        info.end = info.start + word.length;
        info.word = word;
        return true;
      }
      const node = info.node;
      if (!node || !node.data || info.end > node.data.length || node.data.slice(info.start, info.end) !== info.word) return false;
      const r = document.createRange();
      r.setStart(node, info.start); r.setEnd(node, info.end);
      const sel = window.getSelection();
      sel.removeAllRanges(); sel.addRange(r);
      let ok = false;
      try { ok = document.execCommand('insertText', false, word); } catch (e) { ok = false; }
      if (!ok) return false;
      info.end = info.start + word.length;
      info.word = word;
      return true;
    }
    function matchCase(orig, rep) {
      if (/^[A-Z]/.test(orig) && /^[a-z]/.test(rep)) return rep.charAt(0).toUpperCase() + rep.slice(1);
      return rep;
    }
    // Context-menu replacement entry point (main calls this via
    // executeJavaScript when a suggestion is clicked): re-derives the
    // word at the caret, verifies it is still exactly 'expect', then applies
    // 'rep' with casing matched — works for words Chromium never flagged,
    // which wc.replaceMisspelling silently ignores.
    window.__photonSpellReplace = function (expect, rep) {
      try {
        const el = editable(document.activeElement);
        if (!el) return false;
        const info = wordInfo(el);
        if (!info || info.word !== expect) return false;
        return applyFix(info, matchCase(expect, String(rep || '')));
      } catch (e) { return false; }
    };
  } catch (e) {}
})();
`;

function buildDocStartSource() {
  const q = readNfxQuality();
  const hcSrc = q === 'hd' ? `
  ;(() => { try {
    if (window.__photonHc) return; window.__photonHc = 1;
    const h = location.hostname;
    if (h === 'netflix.com' || h.endsWith('.netflix.com')) {
      const d = Object.getOwnPropertyDescriptor(Navigator.prototype, 'hardwareConcurrency');
      const read = function () { let n = 4; try { if (d && typeof d.get === 'function') n = Number(d.get.call(this)) || 4; } catch (e) {} return n < 8 ? 8 : n; };
      try {
        Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', { configurable: true, get: function () { return read.call(this); } });
      } catch (e) {
        try { Object.defineProperty(navigator, 'hardwareConcurrency', { configurable: true, get: function () { return read.call(this); } }); } catch (e2) {}
      }
    }
  } catch (e) {} })();` : '';
  // AV1 -> H.264 auto-fallback: the playercore profile filter consults
  // navigator.mediaCapabilities.decodingInfo via mediaCapabilitiesDetector
  // (isSupported checks only `supported` — powerEfficientForVideo stays off on
  // Windows), so returning supported:false for software-decoded av01 removes
  // every AV1 rung and Netflix serves the hardware-decodable H.264 ladder
  // instead. Native av01 results pass through untouched when powerEfficient
  // (hardware AV1 decode).
  const gateSrc = `
  ;(() => { try {
    if (window.__photonAv1) return; window.__photonAv1 = 1;
    const h = location.hostname;
    if (!(h === 'netflix.com' || h.endsWith('.netflix.com'))) return;
    const mc = navigator.mediaCapabilities;
    if (!mc) return;
    const proto = Object.getPrototypeOf(mc);
    const orig = proto && proto.decodingInfo;
    if (typeof orig !== 'function' || orig.__photonAv1) return;
    const wrapped = function (cfg) {
      let ct = '';
      try { ct = (cfg && cfg.video && cfg.video.contentType) || ''; } catch (e) {}
      const p = orig.call(this, cfg);
      if (!p || typeof p.then !== 'function' || !/av01/i.test(ct)) return p;
      return p.then((r) => {
        try { if (r && r.supported && !r.powerEfficient) return { supported: false, smooth: false, powerEfficient: false }; } catch (e) {}
        return r;
      }, (e) => { throw e; });
    };
    wrapped.__photonAv1 = 1;
    Object.defineProperty(proto, 'decodingInfo', { configurable: true, writable: true, value: wrapped });
  } catch (e) {} })();`;
  // 480p cap: Netflix picks the rendition ladder from a fast-path profile list
  // (no capability probe ever runs for the H.264 rungs), so capability gates
  // cannot see it — the cap works at two proven chokepoints instead:
  // 1. request side — the playback payload passes through JSON.stringify in
  //    plaintext before MSL encryption; strip every profile above H.264 L3.0
  //    (hpl31=720p, hpl40=1080p, AV1/HEVC/VP9) from params.profiles so the
  //    server only returns the ≤540p hpl30 ladder;
  // 2. manifest side — hpl30 still tops out at 960x540, so drop every video
  //    stream with resH/cropH > 480 from the decrypted manifest
  //    ($.result.videoTracks[].streams[]) before the player parses it; the
  //    remaining ladder tops out at the best rung ≤480p (768x432 on current
  //    titles). Video streams carry no content hashes (only text tracks do),
  //    so the edit cannot fail an integrity check.
  const capSrc = q === '480' ? `
  ;(() => { try {
    if (window.__photon480) return; window.__photon480 = 1;
    const h = location.hostname;
    if (!(h === 'netflix.com' || h.endsWith('.netflix.com'))) return;
    const BAD_PROFILE = /hpl3[1-9]|hpl[4-9][0-9]|av01|hvc1|hev1|vp09|dvh1/i;
    const BAD_CODEC = /av01|hvc1|hev1|vp09|dvh1/i;
    try {
      const oStr = JSON.stringify;
      JSON.stringify = function (value) {
        let out;
        try { out = oStr.apply(this, arguments); } catch (e) { throw e; }
        try {
          if (typeof out === 'string' && out.length > 500 && out.length < 300000 &&
              out.indexOf('"profiles"') !== -1 && out.indexOf('"viewableId"') !== -1 &&
              out.indexOf('"manifestVersion"') !== -1) {
            const o = JSON.parse(out);
            let changed = false;
            (function walk(node) {
              if (!node || typeof node !== 'object') return;
              if (Array.isArray(node)) { for (let i = 0; i < node.length; i++) walk(node[i]); return; }
              for (const k of Object.keys(node)) {
                if (k === 'profiles' && Array.isArray(node[k])) {
                  const kept = [];
                  for (const p of node[k]) {
                    if (typeof p === 'string' && BAD_PROFILE.test(p)) { changed = true; continue; }
                    kept.push(p);
                  }
                  if (kept.length !== node[k].length) node[k] = kept;
                } else walk(node[k]);
              }
            })(o);
            if (changed) out = oStr.call(this, o, arguments[1], arguments[2]);
          }
        } catch (e) {}
        return out;
      };
      JSON.stringify.__photon480 = 1;
    } catch (e) {}
    try {
      const oParse = JSON.parse;
      JSON.parse = function (text) {
        let obj;
        try { obj = oParse.apply(this, arguments); } catch (e) { throw e; }
        try {
          const s = typeof text === 'string' ? text : '';
          if (s.length > 1000 && s.indexOf('videoTracks') !== -1 && s.indexOf('contentProfile') !== -1 &&
              obj && obj.result && Array.isArray(obj.result.videoTracks)) {
            const vts = obj.result.videoTracks;
            const keptT = [];
            let stripped = 0;
            for (const vt of vts) {
              if (!vt || !Array.isArray(vt.streams)) { keptT.push(vt); continue; }
              const ks = [];
              for (const st of vt.streams) {
                const hh = Number((st && (st.resH || st.cropH)) || 0);
                const cp = (st && typeof st.contentProfile === 'string') ? st.contentProfile : '';
                if (hh > 480 || BAD_CODEC.test(cp)) { stripped++; continue; }
                ks.push(st);
              }
              if (ks.length === vt.streams.length) keptT.push(vt);
              else if (ks.length > 0) { vt.streams = ks; keptT.push(vt); }
            }
            if (stripped > 0 && keptT.length) obj.result.videoTracks = keptT;
          }
        } catch (e) {}
        return obj;
      };
      JSON.parse.__photon480 = 1;
    } catch (e) {}
  } catch (e) {} })();` : '';
  // Google renders its "Chrome, the browser built by Google / Download Chrome
  // / Don't use Chrome" promo dialog from script whenever its browser sniff
  // concludes the page isn't being viewed in Chrome - an unpatched brand list
  // said exactly that about the results overlay, and the dialog landed on top
  // of the Lens upload card. Strip it wherever Google injects it. Detection is
  // text based on purpose: the dialog's obfuscated classes and ids get renamed
  // per experiment, but the two buttons and the pitch don't. The observer's
  // cheap test reads textContent (no layout work); innerText is only touched
  // for nodes that already carry the marker, so busy pages pay nothing. The
  // box removed is the outermost small ancestor holding both the pitch and the
  // Download button - never the page itself.
  const promoSrc = `
(function () {
  try {
    if (window.__photonNoChromePromo) return; window.__photonNoChromePromo = 1;
    const DL = 'Download Chrome';
    const ALT = ['Don\\'t use Chrome', 'Don’t use Chrome', 'browser built by Google'];
    const shortLabel = (s) => { s = String(s || '').trim(); return s === DL || (s.length <= 40 && s.indexOf(DL) === 0); };
    const marked = (n) => {
      if (!n) return false;
      try {
        if (n.nodeType === 1 && (n.tagName === 'SCRIPT' || n.tagName === 'STYLE' || n.tagName === 'NOSCRIPT')) return false;
        const s = n.nodeType === 3 ? String(n.nodeValue || '') : String(n.textContent || '');
        if (s.indexOf(DL) >= 0) return true;
        if (n.nodeType === 1 && (n.type === 'button' || n.type === 'submit')) return String(n.value || '').indexOf(DL) >= 0;
        return false;
      } catch (e) { return false; }
    };
    // A control whose own label IS the call to action - the way a real promo
    // button reads. Prose that merely mentions the phrase (a search snippet,
    // an article) never has one, which is what keeps results pages intact.
    const hasCta = (box) => {
      try {
        if (box.tagName === 'BUTTON' && shortLabel(box.textContent)) return true;
        if (box.tagName === 'INPUT' && (box.type === 'button' || box.type === 'submit') && shortLabel(box.value)) return true;
        const els = box.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"], span, div, label');
        for (let i = 0; i < els.length; i++) {
          const e = els[i];
          const own = e.tagName === 'INPUT' ? String(e.value || '') : String(e.textContent || '');
          if (shortLabel(own)) return true;
        }
      } catch (e) {}
      return false;
    };
    const hasAlt = (t) => { for (const m of ALT) if (t.indexOf(m) >= 0) return true; return false; };
    const dialogish = (e) => {
      if (e.getAttribute('role') === 'dialog' || e.getAttribute('aria-modal') === 'true') return true;
      let st = null;
      try { st = getComputedStyle(e); } catch (err) { return false; }
      return !!st && (st.position === 'fixed' || st.position === 'absolute' || st.zIndex !== 'auto');
    };
    function promoBox(start) {
      // Innermost box that holds the pitch AND a real Download button: that is
      // the dialog itself, so the Lens card (which shares its container) can
      // never be swept out with it.
      let e = start;
      for (let d = 0; e && e !== document.body && e !== document.documentElement && d < 14; d++, e = e.parentElement) {
        let t = '';
        try { t = String(e.innerText || ''); } catch (err) { break; }
        if (t.indexOf(DL) < 0 || t.length > 6000) continue;
        if (hasAlt(t) && hasCta(e)) return e;
      }
      // Copy varied so no pitch text is present: accept only something that is
      // dialog-shaped - a positioned/modal box, never content in the flow.
      e = start;
      for (let d = 0; e && e !== document.body && e !== document.documentElement && d < 8; d++, e = e.parentElement) {
        let t = '';
        try { t = String(e.innerText || ''); } catch (err) { break; }
        if (t.indexOf(DL) < 0 || t.length > 4000) continue;
        if (hasCta(e) && dialogish(e)) return e;
      }
      return null;
    }
    // Remove the box, then keep removing while the parent it leaves behind is
    // an empty shell (the dialog's frame/background wrappers) - and stop the
    // moment anything with content of its own is in the way.
    function removeBox(box) {
      let cur = box;
      while (cur && cur !== document.body && cur !== document.documentElement && cur.parentNode) {
        const parent = cur.parentNode;
        try { parent.removeChild(cur); } catch (e) { return; }
        let shell = false;
        try {
          shell = String(parent.textContent || '').trim() === '' &&
            !parent.querySelector('img,video,canvas,svg,iframe,input,textarea,select,object,embed');
        } catch (e) { shell = false; }
        if (!shell) return;
        cur = parent;
      }
    }
    function kill() {
      try {
        if (!document.body) return 0;
        const starts = [];
        const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
        let n;
        while ((n = w.nextNode())) {
          if (String(n.nodeValue || '').indexOf(DL) < 0) continue;
          const p = n.parentElement;
          if (p && p.tagName !== 'SCRIPT' && p.tagName !== 'STYLE' && p.tagName !== 'NOSCRIPT') starts.push(p);
        }
        // buttons and inputs carry their label in textContent/value, both
        // covered above for value; textContent only needs the text-node walk
        // except when the control is empty of text nodes (input) - handled:
        const ctrls = document.querySelectorAll('input[type="button"], input[type="submit"]');
        for (let i = 0; i < ctrls.length; i++) {
          if (String(ctrls[i].value || '').indexOf(DL) >= 0) starts.push(ctrls[i]);
        }
        const boxes = [];
        for (const s of starts) {
          const box = promoBox(s);
          if (box && boxes.indexOf(box) < 0) boxes.push(box);
        }
        for (const b of boxes) removeBox(b);
        return boxes.length;
      } catch (e) { return 0; }
    }
    kill();
    let scheduled = false;
    const schedule = () => { if (scheduled) return; scheduled = true; setTimeout(() => { scheduled = false; try { kill(); } catch (e) {} }, 0); };
    try {
      new MutationObserver((muts) => {
        for (const m of muts) {
          const adds = m.addedNodes;
          for (let i = 0; i < adds.length; i++) if (marked(adds[i])) { schedule(); return; }
        }
      }).observe(document.documentElement || document, { childList: true, subtree: true });
    } catch (e) {}
    try { document.addEventListener('DOMContentLoaded', () => { try { kill(); } catch (e) {} }, { once: true }); } catch (e) {}
  } catch (e) {}
})();
  `;
  return `(() => { try { window.__uaPatchRan = (window.__uaPatchRan || 0) + 1; } catch (e) {}
  try {
  const v = ${JSON.stringify(UA_CHROME_V)};
  const major = ${JSON.stringify(UA_CHROME_MAJOR)};
  const brands = ${JSON.stringify(chromeBrandList(false))};
  const full = ${JSON.stringify(chromeBrandList(true))};
  const ud = navigator.userAgentData;
  if (ud) {
    const proto = Object.getPrototypeOf(ud);
    const mk = (arr) => arr.map(b => ({brand: b.brand, version: b.version}));
    // navigator.userAgentData returns a FRESH wrapper per access, so the
    // patch must live on NavigatorUAData.prototype, not on the instance.
    try {
      Object.defineProperty(proto, 'brands', { configurable: true, get: () => mk(brands) });
    } catch (e) {}
    try {
      const orig = proto.getHighEntropyValues;
      if (typeof orig === 'function' && !orig.__uaPatched) {
        const patched = function (hints) {
          return orig.call(this, hints).then(res => {
            try {
              res.brands = mk(brands);
              res.fullVersionList = mk(full);
              res.uaFullVersion = v;
              return res;
            } catch (e) {
              return Object.assign({}, res, { brands: mk(brands), fullVersionList: mk(full), uaFullVersion: v });
            }
          });
        };
        patched.__uaPatched = true;
        proto.getHighEntropyValues = patched;
      }
    } catch (e) {}
    try {
      const origToJSON = proto.toJSON;
      if (typeof origToJSON === 'function' && !origToJSON.__uaPatched) {
        const patchedToJSON = function () { return { brands: mk(brands), mobile: false, platform: 'Windows' }; };
        patchedToJSON.__uaPatched = true;
        proto.toJSON = patchedToJSON;
      }
    } catch (e) {}
  }
  } catch (e) {} })();
  ;(() => { try {
    // Electron reports navigator.languages as just ['en-US']; real Chrome
    // always appends the base language (['en-US','en']) — a classic bot
    // tell Kasada-class checks read. Mirror Chrome, derived from the native
    // value so other locales stay consistent.
    const lp = Navigator.prototype;
    const origLangs = Object.getOwnPropertyDescriptor(lp, 'languages');
    if (origLangs && typeof origLangs.get === 'function' && !origLangs.get.__photonLang) {
      const nativeGet = origLangs.get;
      const patchedLangs = function () {
        let arr;
        try { arr = nativeGet.call(this) || []; } catch (e) { arr = []; }
        try {
          const lang = String((this && this.language) || 'en-US');
          const base = lang.split('-')[0];
          const out = Array.from(arr);
          if (base && out.indexOf(base) === -1) out.push(base);
          return Object.freeze(out);
        } catch (e) { return arr; }
      };
      patchedLangs.__photonLang = true;
      Object.defineProperty(lp, 'languages', { configurable: true, get: patchedLangs });
    }
  } catch (e) {} })();
  ;(() => { try {
    if (window.__photonChrome) return; window.__photonChrome = 1;
    const c = window.chrome;
    if (!c) return;
    if (typeof c.loadTimes !== 'function') {
      c.loadTimes = function () {
        const perf = window.performance;
        let nav = null;
        try { nav = perf && perf.getEntriesByType ? perf.getEntriesByType('navigation')[0] : null; } catch (e) {}
        const t0 = (typeof perf.timeOrigin === 'number') ? perf.timeOrigin : Date.now();
        const rel = nav ? nav.startTime : 0;
        return {
          requestTime: t0 / 1000,
          startLoadTime: (t0 + rel) / 1000,
          commitLoadTime: (t0 + rel) / 1000,
          finishDocumentLoadTime: (t0 + rel) / 1000,
          finishLoadTime: (t0 + rel) / 1000,
          firstPaintTime: null,
          firstPaintAfterLoadTime: null,
          navigationType: 'Other',
          wasFetchedViaSpdy: false,
          wasNpnNegotiated: false,
          npnNegotiatedProtocol: 'unknown',
          wasAlternateProtocolAvailable: false,
          connectionInfo: 'http/1.1'
        };
      };
    }
    if (typeof c.csi !== 'function') {
      c.csi = function () {
        const perf = window.performance;
        let nav = null;
        try { nav = perf && perf.getEntriesByType ? perf.getEntriesByType('navigation')[0] : null; } catch (e) {}
        return {
          startE: Math.round((perf && typeof perf.timeOrigin === 'number') ? perf.timeOrigin : Date.now()),
          onloadT: Math.round(perf && perf.now ? perf.now() : 0),
          pageT: nav ? Math.round(nav.duration) : 0,
          tran: 'PageLoader'
        };
      };
    }
    if (typeof c.app !== 'object' || !c.app) {
      c.app = {
        isInstalled: false,
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
        getDetails: function () { return null; },
        getIsInstalled: function () { return false; },
        installState: function (cb) { try { cb && cb('not_installed'); } catch (e) {} },
        runningState: function () { return 'cannot_run'; }
      };
    }
  } catch (e) {} })();
  ${hcSrc}${capSrc}${gateSrc}${promoSrc}` + SPELL_SRC;
}

function protectedReason(id, tab) {
  if (!tab || tab.win.isDestroyed() || tabIsDead(tab) || tab.discarded) return 'Unavailable';
  return sleepBarrier(tab, activeIdOf(tab.win) === id, prefs.value);
}

async function sleepTab(id, manual = false) {
  const tab = views.get(id);
  if (protectedReason(id, tab)) return false;
  const { view, url, hiddenSince } = tab;
  const wc = view.webContents;
  let timeout;
  tab.checking = true;
  try {
    // An unresponsive renderer is not evidence it is safe to discard. Only
    // coordinates and a boolean cross the bridge, never field contents.
    const state = await Promise.race([
      wc.executeJavaScriptInIsolatedWorld(998, [{ code: `({
        x: window.scrollX, y: window.scrollY,
        busy: !!document.pictureInPictureElement || !!document.fullscreenElement ||
          Array.from(document.querySelectorAll('video,audio')).some(m => !m.paused && !m.ended) ||
          Array.from(document.querySelectorAll('textarea,input:not([type=hidden]),select')).some(el =>
            el.tagName === 'SELECT' ? Array.from(el.options).some(o => o.selected !== o.defaultSelected && o.defaultSelected) :
            /^(checkbox|radio)$/.test(el.type) ? el.checked !== el.defaultChecked : el.value !== el.defaultValue)
      })` }]),
      new Promise(resolve => { timeout = setTimeout(() => resolve(null), 1500); }),
    ]);
    tab.checking = false;
    if (!state || state.busy || views.get(id) !== tab || tab.view !== view || tab.url !== url ||
        tab.hiddenSince !== hiddenSince || protectedReason(id, tab)) return false;
    if (!manual && (!prefs.value.enabled || !idleEnough(tab, prefs.value.minutes))) return false;
    if (prefs.value.scroll && Number.isFinite(state.x) && Number.isFinite(state.y)) {
      tab.scroll = { url, x: state.x, y: state.y };
    }
    tab.__discarding = true;
    return await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        wc.off('destroyed', done);
        wc.off('will-prevent-unload', done);
        resolve(!!tab.discarded);
      };
      const timer = setTimeout(done, 3000);
      wc.once('destroyed', done);
      wc.once('will-prevent-unload', done);
      wc.close({ waitForBeforeUnload: true });
    });
  } catch {
    tab.__discarding = false;
    return false;
  } finally {
    tab.checking = false;
    clearTimeout(timeout);
  }
}

async function discardIdleTabs() {
  const cfg = prefs.value;
  if (!cfg.enabled) return 0;
  const eligible = [];
  for (const [id, tab] of views) {
    if (!tab.discarded && idleEnough(tab, cfg.minutes)) eligible.push(id);
  }
  let count = 0;
  // Bound simultaneous renderer work even after resuming a large session.
  for (let i = 0; i < eligible.length; i += 4) {
    const results = await Promise.all(eligible.slice(i, i + 4).map(id => sleepTab(id)));
    count += results.filter(Boolean).length;
  }
  return count;
}

// Sweep every 60s; unref so it never keeps the process alive on quit.
let tabDiscardTimer = null;
function startTabDiscardSweep() {
  if (tabDiscardTimer) clearInterval(tabDiscardTimer);
  tabDiscardTimer = setInterval(() => {
    discardIdleTabs().catch(err => console.warn('[tabs] Sweep failed:', err.message));
  }, 60 * 1000);
  if (tabDiscardTimer.unref) tabDiscardTimer.unref();
}
function stopTabDiscardSweep() {
  if (tabDiscardTimer) { clearInterval(tabDiscardTimer); tabDiscardTimer = null; }
}

// Reorder a tab within its window's strip (insert before beforeId, or end).
function moveTab(win, id, beforeId) {
  const tab = views.get(id);
  if (!tab || tab.win !== win) return;
  const order = [...views.entries()].filter(([, t]) => t.win === win).map(([k]) => k);
  const without = order.filter((k) => k !== id);
  let idx = beforeId != null ? without.indexOf(beforeId) : -1;
  if (idx < 0) idx = without.length;
  const pinnedCount = without.filter(k => views.get(k).pinned).length;
  idx = tab.pinned ? Math.min(idx, pinnedCount) : Math.max(idx, pinnedCount);
  without.splice(idx, 0, id);
  const reordered = new Map();
  for (const [k, v] of views) {
    if (v.win !== win) reordered.set(k, v);
  }
  for (const k of without) reordered.set(k, views.get(k));
  views.clear();
  for (const [k, v] of reordered) views.set(k, v);
  sessions.changed();
  try { win.webContents.send('tabs:update', serializeTabs(win)); } catch { /* ignore */ }
}

function readNavState(win) {
  const id = activeIdOf(win);
  const tab = views.get(id);
  if (!tab || tab.win !== win || tab.discarded || tabIsDead(tab) || !tab.view) return { canGoBack: false, canGoForward: false, url: tab ? (tab.url || '') : '' };
  const wc = tab.view.webContents;
  // While the home-search overlay runs Google over the wallpaper, the
  // omnibox shows the overlay's URL (the real search); the tab record keeps
  // its home URL so sessions restore correctly.
  let url = tab.url;
  if (hsOv && hsOv.on && !hsOv.closing && hsOv.tabId === id) {
    try { url = hsOv.wc.getURL() || url; } catch { /* keep the tab url */ }
  }
  return { canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward(), url };
}

// ---------------------------------------------------------------------------
// 3. Extensions — unpacked only, per-session, reloaded every boot
// ---------------------------------------------------------------------------
function extensionDirs() {
  // 1) bundled ./extensions/*  2) persisted userData/Extensions/*
  const bundled = path.join(__dirname, 'extensions');
  const persisted = path.join(app.getPath('userData'), 'Extensions');
  for (const d of [bundled, persisted]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  }
  return [bundled, persisted];
}

function seedExtensionSettings(ext, dir) {
  try {
    if (!ext || !ext.id) return;
    const src = path.join(SEED_ROOT, 'settings-seed', path.basename(dir));
    if (!fs.existsSync(src)) return;
    const dest = path.join(app.getPath('userData'), 'Local Extension Settings', ext.id);
    if (fs.existsSync(dest)) return;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true });
    console.log(`[extensions] seeded settings for ${ext.name} -> ${ext.id}`);
  } catch (err) {
    console.warn(`[extensions] settings seed FAILED: ${err && err.message}`);
  }
}

// Disabled extensions live here (folder name -> extension id). Disabling
// unloads live without deleting files; enabling reloads. Both take effect
// immediately, no restart.
function disabledExtFile() { return path.join(app.getPath('userData'), 'disabled-extensions.json'); }
function readDisabledExt() {
  try {
    const j = JSON.parse(fs.readFileSync(disabledExtFile(), 'utf8'));
    return (j && j.ids && typeof j.ids === 'object') ? j.ids : {};
  } catch { return {}; }
}
function writeDisabledExt(ids) {
  try { writeJson(disabledExtFile(), { ids: ids || {} }); } catch {}
}
const extensionFailures = new Set();
async function loadAllExtensions() {
  // Isolation switch: PHOTON_CLEAN=1 loads no extensions (used to bisect
  // extension interference during Netflix session debugging).
  if (process.env.PHOTON_CLEAN) { console.log('[extensions] skipped (PHOTON_CLEAN=1)'); return []; }
  // Single source of truth: userData. Bundled ./extensions/ only seeds it
  // on first run (see seedBundledExtensions), so Delete always works and
  // nothing ever loads twice.
  const base = path.join(app.getPath('userData'), 'Extensions');
  fs.mkdirSync(base, { recursive: true });
  const skipped = readDisabledExt();
  let entries = [];
  try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { return []; }
  // Submit independent extension loads together. Still wait for every host
  // before opening the first page, and preserve directory order in the result.
  const results = await Promise.all(entries.map(async ent => {
    if (!ent.isDirectory()) return;
    if (skipped[ent.name]) { console.log(`[extensions] skipped (disabled) ${ent.name}`); return; }
    const dir = path.join(base, ent.name);
    if (!fs.existsSync(path.join(dir, 'manifest.json'))) return;
    try {
      const ext = await ses().extensions.loadExtension(dir, { allowFileAccess: false });
      console.log(`[extensions] loaded ${ext.name} (${ext.id}) from ${dir}`);
      seedExtensionSettings(ext, dir);
      hostOffscreenDoc(ext, dir);
      hostPhotonBg(ext, dir);
      return { id: ext.id, name: ext.name, version: ext.version, path: dir };
    } catch (err) {
      extensionFailures.add(ent.name);
      console.warn(`[extensions] FAILED ${dir}: ${err.message}`);
    }
  }));
  return results.filter(Boolean);
}
// MV3 extensions whose backend lives in an offscreen document: Electron has
// no service worker / chrome.offscreen, so host offscreen.htm in a hidden
// view. Its runtime.onMessage bridge then talks to popups directly.
const hiddenViews = new Map(); // extId -> WebContentsView
function attachHiddenView(view) {
  const host = firstWindow();
  if (!host || !view) return false;
  try {
    let already = false;
    for (const w of winState.keys()) {
      try { if (w.contentView.children.includes(view)) { already = true; break; } } catch { /* ignore */ }
    }
    if (already) return true;
    host.contentView.addChildView(view);
    const [cw, ch] = host.getContentSize();
    view.setBounds({ x: cw - 2, y: ch - 2, width: 1, height: 1 });
    return true;
  } catch { return false; }
}
function attachAllHiddenViews() {
  for (const view of hiddenViews.values()) attachHiddenView(view);
}
function hostOffscreenDoc(ext, dir) {
  try {
    if (!ext || !ext.id || !fs.existsSync(path.join(dir, 'offscreen.htm'))) return;
    if (hiddenViews.has(ext.id)) return;
    const base = (ext.url || `chrome-extension://${ext.id}`).replace(/\/$/, '');
    const view = new WebContentsView({
      webPreferences: {
        session: ses(),
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: true,
      },
    });
    view.__photonHidden = true;
    hiddenViews.set(ext.id, view);
    view.webContents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
      const line_out = `[offscreen ${ext.id}] [${level}] ${(sourceId || '').slice(-60)}:${lineNumber} ${String(message).slice(0, 220)}`;
      console.log(line_out);
    });
    view.webContents.on('did-fail-load', (_e, code, desc, url) => {
      console.warn(`[offscreen ${ext.id}] did-fail-load ${code} ${desc} :: ${url}`);
    });
    view.webContents.on('render-process-gone', (_e, d) => {
      extensionFailures.add(ext.name);
      console.warn(`[offscreen ${ext.id}] process-gone: ${d.reason}`);
    });
    view.webContents.on('did-finish-load', () => {
      console.log(`[offscreen ${ext.id}] loaded ${view.webContents.getURL()}`);
    });
    view.webContents.loadURL(base + '/offscreen.htm').catch(() => extensionFailures.add(ext.name));
    // Extensions load before the first BrowserWindow exists — attach now if
    // possible, otherwise createBrowserWindow() will call attachAllHiddenViews().
    if (attachHiddenView(view)) {
      console.log(`[extensions] offscreen host ready for ${ext.name}`);
    } else {
      console.log(`[extensions] offscreen host queued for ${ext.name} (no window yet)`);
    }
  } catch (err) {
    console.warn(`[extensions] offscreen host FAILED: ${err && err.message}`);
  }
}
function dropOffscreenHost(id) {
  const hv = hiddenViews.get(id);
  if (!hv) return;
  hiddenViews.delete(id);
  try {
    for (const w of winState.keys()) {
      try { if (!w.isDestroyed() && w.contentView.children.includes(hv)) w.contentView.removeChildView(hv); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  try { hv.webContents.close(); } catch { /* ignore */ }
}
// First live window — background hosts attach here.
function firstWindow() {
  for (const w of winState.keys()) {
    if (!w.isDestroyed()) return w;
  }
  return null;
}
// Generic background host: extensions shipping photon-bg.html get it loaded
// in an attached 1x1 view (preloads only run reliably in attached views).
// Used to run background bundles Electron can't (MV3 service workers).
function hostPhotonBg(ext, dir) {
  try {
    if (!ext || !ext.id || !fs.existsSync(path.join(dir, 'photon-bg.html'))) return;
    if (hiddenViews.has(ext.id)) return;
    const base = (ext.url || `chrome-extension://${ext.id}`).replace(/\/$/, '');
    const view = new WebContentsView({
      webPreferences: {
        session: ses(),
        contextIsolation: false,
        sandbox: false,
        backgroundThrottling: true,
        preload: path.join(__dirname, 'preload-sb-compat.js'),
      },
    });
    view.__photonHidden = true;
    hiddenViews.set(ext.id, view);
    attachHiddenView(view);
    view.webContents.on('preload-error', () => extensionFailures.add(ext.name));
    view.webContents.on('render-process-gone', (_e, d) => {
      extensionFailures.add(ext.name);
      console.warn(`[sb-host ${ext.id}] process-gone: ${d.reason}`);
    });
    view.webContents.loadURL(base + '/photon-bg.html').catch(() => extensionFailures.add(ext.name));
    console.log(`[extensions] background host ready for ${ext.name}`);
  } catch (err) {
    console.warn(`[extensions] background host FAILED: ${err && err.message}`);
  }
}
// Live tab feed for background hosts (drives tabs.onUpdated/windows/etc.).
function sbFeed(msg) {
  for (const v of hiddenViews.values()) {
    try { v.webContents.send('photon-tabs-feed', msg); } catch { /* ignore */ }
  }
}
function sbFeedTab(tabId) {
  const t = views.get(tabId);
  if (!t) return;
  let wcId = -1;
  try { wcId = t.view.webContents.id; } catch { /* ignore */ }
  sbFeed({ kind: 'tab', tab: { id: wcId, url: t.url, title: t.title || t.url } });
}
function sbFeedActive(win) {
  let wcId = -1;
  try {
    const t = views.get(activeIdOf(win || focusedWin()));
    if (t) wcId = t.view.webContents.id;
  } catch { /* ignore */ }
  sbFeed({ kind: 'active', tabId: wcId });
}
// Focused window (for global shortcuts / background hosts).
function focusedWin() {
  try {
    const w = BrowserWindow.getFocusedWindow();
    if (w && !w.isDestroyed() && winState.has(w)) return w;
  } catch { /* ignore */ }
  return firstWindow();
}
// First-run seed: copy extensions baked into the installer (./extensions,
// unpacked from asar) into userData. Existing copies win ONLY while they are
// current: each seed records a fingerprint of the bundled tree (path+size+
// mtime), and a newer installer tree (our extension code changed) re-copies
// over userData so bugfixes actually reach existing profiles. Exceptions:
// a stamped extension whose folder is gone was deleted by the user and stays
// deleted, and a userData copy whose manifest version is newer than the
// bundled one (user-supplied update) is never downgraded.
function bundledFingerprint(dir) {
  const h = crypto.createHash('sha256');
  const walk = (d, rel) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile()) {
        let st;
        try { st = fs.statSync(p); } catch { continue; }
        h.update(r + '\0' + st.size + '\0' + Math.floor(st.mtimeMs) + '\n');
      }
    }
  };
  walk(dir, '');
  return h.digest('hex');
}
function manifestVersion(dir) {
  try { return String(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).version || ''); }
  catch { return ''; }
}
function isVersionNewer(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0;
  }
  return false;
}
async function seedBundledExtensions() {
  if (process.env.PHOTON_CLEAN) return;
  const bundled = path.join(SEED_ROOT, 'extensions');
  const index = app.isPackaged ? readJson(path.join(process.resourcesPath, 'extension-index.json')) : {};
  const persisted = path.join(app.getPath('userData'), 'Extensions');
  fs.mkdirSync(persisted, { recursive: true });
  const stampFile = path.join(persisted, '.bundled-stamps.json');
  let stamps = {};
  try { stamps = JSON.parse(fs.readFileSync(stampFile, 'utf8')) || {}; } catch { /* no stamps yet */ }
  let stampsDirty = false;
  let entries = [];
  try { entries = fs.readdirSync(bundled, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const src = path.join(bundled, ent.name);
    if (!fs.existsSync(path.join(src, 'manifest.json'))) continue;
    const dest = path.join(persisted, ent.name);
    const fp = index[ent.name] || bundledFingerprint(src);
    const destExists = fs.existsSync(dest);
    const stamp = stamps[ent.name];
    if (destExists && stamp === fp) continue;   // bundled tree unchanged
    if (!destExists && stamp) continue;         // user deleted it: stay deleted
    if (destExists) {
      const dv = manifestVersion(dest);
      const bv = manifestVersion(src);
      if (dv && bv && isVersionNewer(dv, bv)) { // user-supplied newer copy: never downgrade
        stamps[ent.name] = fp;
        stampsDirty = true;
        continue;
      }
    }
    let stage;
    try {
      // Keep the UI responsive on first install. Never remove a working copy
      // until its replacement has finished copying and can be swapped in.
      stage = await fs.promises.mkdtemp(path.join(app.getPath('userData'), 'seed-'));
      const next = path.join(stage, 'next');
      const old = path.join(stage, 'previous');
      await fs.promises.cp(src, next, { recursive: true });
      if (destExists) fs.renameSync(dest, old);
      try { fs.renameSync(next, dest); }
      catch (err) {
        if (destExists) {
          try { fs.renameSync(old, dest); }
          catch { stage = null; } // retain the backup if Windows locked the directory
        }
        throw err;
      }
      stamps[ent.name] = fp;
      stampsDirty = true;
      console.log(`[extensions] seeded ${ent.name} -> userData`);
    } catch (err) {
      extensionFailures.add(ent.name);
      console.warn(`[extensions] seed FAILED ${ent.name}: ${err.message}`);
    } finally {
      if (stage) await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (stampsDirty) {
    try { writeJson(stampFile, stamps); } catch { /* ignore */ }
  }
}

async function listExtensions() {
  try {
    const all = ses().extensions.getAllExtensions
      ? ses().extensions.getAllExtensions()
      : [];
    return all.map((e) => ({ id: e.id, name: e.name, version: e.version }));
  } catch { return []; }
}

// Full menu data: popup + options pages pulled from each manifest.
// The API's manifest copy can be incomplete, so the on-disk manifest
// (authoritative, via e.path) takes precedence when readable.
// (Electron loads the code but provides no Chrome-style puzzle menu,
//  so this app renders its own on about:extensions.)
function readDiskManifest(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch { return null; }
}
// New-tab overrides: extensions like Live Start Page (living wallpapers)
// declare chrome_url_overrides.newtab in their manifest. Chrome honors that
// automatically; Electron never does, and this app routes new tabs itself,
// so honor it here - a bare new tab opens the first installed extension's
// override page instead of the built-in home page. Removing the extension
// (about:extensions) restores the built-in page immediately. nav:home and
// the Home menu item resolve the same override (newTabUrl), so the Home
// button lands on the living-wallpaper start page too, and fall back to
// HOME_URL whenever no override exists.
function newTabOverrideUrl() {
  try {
    const all = (ses().extensions.getAllExtensions) ? ses().extensions.getAllExtensions() : [];
    for (const e of all) {
      const m = e.manifest || readDiskManifest(e.path);
      const rel = m && m.chrome_url_overrides && m.chrome_url_overrides.newtab;
      if (rel && e.id) {
        const base = (e.url || ('chrome-extension://' + e.id)).replace(/\/$/, '');
        return base + '/' + String(rel).replace(/^\/+/, '');
      }
    }
  } catch { /* ignore */ }
  return null;
}
function newTabUrl() { return newTabOverrideUrl() || HOME_URL; }
// Unpacked extension IDs depend on the profile path. Only open the wallpaper
// settings from the loaded Live Start Page; it may have been removed/disabled.
function openStartPageSettings(win, page) {
  const lsp = ses().extensions.getAllExtensions().find(e =>
    e.path && path.basename(e.path).toLowerCase() === 'live-start-page');
  openUrlInActiveTab(win, lsp ? `chrome-extension://${lsp.id}/pages/options/${page}` : EXTENSIONS_URL);
}
function extIconFileUrl(dir, m) {
  try {
    const icons = (m && m.icons) || {};
    const pick = icons['128'] || icons['96'] || icons['64'] || icons['48'] || icons['32'] || icons['24'] || icons['19'] || icons['16'] || null;
    if (!pick) return null;
    const p = path.join(dir, String(pick).replace(/^\/+/, ''));
    if (!fs.existsSync(p)) return null;
    const segs = p.replace(/\\/g, '/').split('/');
    return 'file:///' + segs.map((s, i) => (/^[A-Za-z]:$/.test(s) && i === 0) ? s : encodeURIComponent(s)).join('/');
  } catch { return null; }
}
function extDescription(dir, m) {
  try {
    let d = (m && m.description) || '';
    const mt = String(d).match(/^__MSG_(.+)__$/);
    if (mt) {
      const lm = JSON.parse(fs.readFileSync(path.join(dir, '_locales', 'en', 'messages.json'), 'utf8'));
      d = (lm[mt[1]] && lm[mt[1]].message) || '';
    }
    return String(d || '');
  } catch { return ''; }
}
function extensionMenu() {
  let all = [];
  try {
    all = ses().extensions.getAllExtensions
      ? ses().extensions.getAllExtensions()
      : [];
  } catch { return []; }
  const out = all.map((e) => {
    const disk = (e.path && readDiskManifest(e.path)) || {};
    const m = { ...(e.manifest || {}), ...disk };
    const popup = (m.action && m.action.default_popup)
      || (m.browser_action && m.browser_action.default_popup)
      || null;
    const options = m.options_page
      || (m.options_ui && m.options_ui.page)
      || null;
    return {
      id: e.id, name: e.name, version: e.version, url: e.url, popup, options,
      description: extDescription(e.path, m), icon: extIconFileUrl(e.path, m), enabled: true,
    };
  });
  // Disabled ones are not loaded, so read them straight off disk.
  try {
    const base = path.join(app.getPath('userData'), 'Extensions');
    const dis = readDisabledExt();
    for (const folder of Object.keys(dis)) {
      const dir = path.join(base, folder);
      const m = readDiskManifest(dir);
      if (!m) continue;
      const popup = (m.action && m.action.default_popup)
        || (m.browser_action && m.browser_action.default_popup)
        || null;
      const options = m.options_page
        || (m.options_ui && m.options_ui.page)
        || null;
      out.push({
        id: dis[folder], name: m.name, version: m.version, url: null, popup, options,
        description: extDescription(dir, m), icon: extIconFileUrl(dir, m), enabled: false, folder,
      });
    }
  } catch { /* ignore */ }
  return out;
}

// ---------------------------------------------------------------------------
// 3b. Network-level ad/tracking blocker (Ghostery) — this is what gives the
// browser REAL ad blocking: uBlock-style extensions can't filter in Electron
// (no webRequestBlocking), but this intercepts at the session level.
// ---------------------------------------------------------------------------
let adblocker = null;

// Per-site gate for the padlock panel. Electron allows only ONE
// onBeforeRequest listener per session, so this replaces Ghostery's with a
// wrapper that consults site-permissions.json first and delegates every
// other request to whatever engine is currently bound to `adblocker`.
function installAdblockGate() {
  try {
    ses().webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      try { if (siteAdblockDisabled(details)) { callback({}); return; } } catch { /* fall through */ }
      adblocker.onBeforeRequest(details, callback);
    });
    console.log('[adblock] per-site gate installed (padlock toggle)');
  } catch (err) {
    console.warn('[adblock] per-site gate failed:', err && err.message);
  }
}

// Homebrew addition (user-supplied list) merged into the SAME engine, plus
// the Netflix allowlist. Applied to every engine — including one swapped in
// by a hot refresh — so behavior never depends on which snapshot is live.
function decorateAdblock(engine) {
  let complete = true;
  try {
    engine.update({ newNetworkFilters: [
      '*://*.doubleclick.net/*',
      '*://*.googlesyndication.com/*',
      '*://*.googleadservices.com/*',
      '*://*.google-analytics.com/*',
      '*://*.googletagservices.com/*',
      '*://*.googletagmanager.com/*',
      '*://static.googleadsserving.cn/*',
      // Facebook Audience Network — delivers the promoted/in-game ads on
      // facebook.com; measured ALLOWED by the shipped lists in every
      // context (same-site and cross-site from the game iframe).
      '*://an.facebook.com/*',
      '*://*.youtube.com/api/stats/ads*',
      '*://*.youtube.com/pagead/*',
      '*://*.youtube.com/ptracking*',
      '*://*.youtube.com/get_midroll_info*',
      '*://*.youtube.com/csi_204*',
      '*://*.ytimg.com/ad*',
    ].map((f) => NetworkFilter.parse(f)) });
    console.log('[adblock] homebrew URL patterns merged');
  } catch (err) {
    console.warn('[adblock] homebrew patterns skipped:', err && err.message);
    complete = false;
  }
  // Netflix allowlist: Ghostery's tracking lists block every POST to
  // netflix.com/log/* and logs.netflix.com (ERR_BLOCKED_BY_CLIENT),
  // which breaks Netflix's session/bot attestation beacons and gets
  // sessions revoked within minutes (M7111/M7121 playback errors).
  try {
    engine.update({ newNetworkFilters: [
      '@@||netflix.com^',
      '@@||netflix.net^',
      '@@||nflx.com^',
      '@@||nflxext.com^',
      '@@||nflxso.net^',
      '@@||nflxvideo.net^',
      '@@||nflximg.net^',
      '@@||nflximg.com^',
    ].map((f) => NetworkFilter.parse(f)) });
    console.log('[adblock] netflix allowlist merged');
  } catch (err) {
    console.warn('[adblock] netflix allowlist skipped:', err && err.message);
    complete = false;
  }
  return complete;
}

// The daily list refresh finished. Ghostery binds its session listeners to
// the engine that registered them, so a swap has to disable the old context,
// enable the new one, then put the per-site gate back on top (it must stay
// the only onBeforeRequest listener). Rules apply immediately — no restart.
function onFiltersRefreshed(fresh) {
  try {
    if (adblocker && adblocker.isBlockingEnabled(ses())) adblocker.disableBlockingInSession(ses());
  } catch (err) {
    console.warn('[adblock] disable old engine failed:', err && err.message);
  }
  adblocker = fresh;
  fresh.enableBlockingInSession(ses());
  installAdblockGate();
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'adblock-status.json'), JSON.stringify({
      ok: true,
      time: new Date().toISOString(),
      refreshed: new Date().toISOString(),
      network: fresh.config.loadNetworkFilters,
      cosmetics: fresh.config.loadCosmeticFilters,
    }));
  } catch { /* ignore */ }
  console.log('[adblock] filter lists hot-applied — new rules are active now');
}

async function enableAdblock() {
  if (process.env.PHOTON_CLEAN) { console.log('[adblock] skipped (PHOTON_CLEAN=1)'); return; }
  // asar is read-only when packaged - status lives in userData there
  const statusFile = path.join(app.getPath('userData'), 'adblock-status.json');
  try {
  // Cosmetic script injection stays OFF permanently: Ghostery's cosmetic
  // preload double-injects into YouTube's app and crashes its player JS
  // (JSONPath redeclare + stack overflow = black screen on first load).
  // Network request blocking stays fully on.
    adblocker = await require('./browser/filter-cache').filterEngine(
      app.getPath('userData'), ElectronBlocker, onFiltersRefreshed, decorateAdblock);
    adblocker.enableBlockingInSession(ses());
    console.log('[adblock] Ghostery blocker enabled (ads + tracking, no cosmetics)');
    // Electron allows only ONE onBeforeRequest listener, so the gate below
    // replaces Ghostery's (delegating every other request straight to it).
    installAdblockGate();
    // NOTE: no YouTube network exemption. Proven: with cosmetics off, full
    // network blocking does not stall playback — and it kills pre-roll ads.
    fs.writeFileSync(statusFile, JSON.stringify({
      ok: true,
      time: new Date().toISOString(),
      network: adblocker.config.loadNetworkFilters,
      cosmetics: adblocker.config.loadCosmeticFilters,
    }));
  } catch (err) {
    console.warn('[adblock] failed to start:', err && err.message);
    try {
      fs.writeFileSync(statusFile, JSON.stringify({ ok: false, error: String((err && err.message) || err) }));
    } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 3d. The Downloads converter uses standalone tools, separate from playback.
// ---------------------------------------------------------------------------
let converterManager;
function converterTools() {
  return converterManager ||= require('./browser/converter-updates').converterUpdates({
    userData: app.getPath('userData'), fallback: resolveTool, changed: () => ytFormatCache.clear(),
  });
}
function scheduleConverterCheck(delay = 120000) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !app.isPackaged || process.env.PHOTON_CLEAN) return;
  setTimeout(async () => {
    if (stopping) return;
    if (gaming || dlProcs.size || dlItems.size) return scheduleConverterCheck(5 * 60000);
    try { await converterTools().refresh(); }
    catch (err) { console.warn('[converter] check failed:', err.message); }
    if (!stopping) scheduleConverterCheck(3600000);
  }, delay).unref();
}
// Offline bundle: tools ship in the installer (resources/bin) and live in
// third-party/ during dev. userData copies win (self-heal + manual updates),
// network download is the last resort so fresh installs work fully offline.
function bundledBinDir() {
  try {
    if (app.isPackaged) return path.join(process.resourcesPath, 'bin');
  } catch { /* ignore */ }
  return path.join(__dirname, 'third-party');
}
function resolveTool(name) {
  const userCopy = path.join(app.getPath('userData'), 'bin', name);
  if (fs.existsSync(userCopy)) return userCopy;
  const bundled = path.join(bundledBinDir(), name);
  if (fs.existsSync(bundled)) return bundled;
  return null;
}
function downloadFile(url, dest, headers) {
  return new Promise((resolve, reject) => {
    const go = (u) => {
      https.get(u, { headers: { 'User-Agent': 'PhotonBrowser', ...(headers || {}) } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) return go(res.headers.location);
        if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on('finish', () => out.close(resolve));
        out.on('error', reject);
      }).on('error', reject);
    };
    go(url);
  });
}
async function ensureYtdlp() {
  return converterTools().ensure('yt-dlp');
}
// ---------------------------------------------------------------------------
// 3h. Offline scenery pack for the home tab: real Commons photos + clips,
// downloaded once into userData and shuffled per new tab (see scene:list).
// All files verified on Wikimedia Commons; PD/CC0 need no attribution,
// CC items credit the author in the on-screen caption.
// ---------------------------------------------------------------------------
// Custom-only mode: the bundled pack is retired — new tabs shuffle solely
// what the user drops into scenery/custom/. (Procedural canvas in the page
// remains as a last-resort fallback for an empty folder.)
const SCENERY_ENABLED = false;
const SCENERY = [
  { file: 'forest-spruce.jpg', kind: 'image', title: 'Black Spruce Forest', credit: 'US Fish & Wildlife Service', fx: ['rain', 'mist'], url: 'https://upload.wikimedia.org/wikipedia/commons/0/07/Misty_Black_Spruce_Forest_%285079093414%29.jpg' },
  { file: 'forest-ferns.jpg', kind: 'image', title: 'Fern Hollow', credit: 'US National Park Service', fx: ['rain', 'mist'], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b4/Misty_Forest_Ferns_%2851862697700%29.jpg/1920px-Misty_Forest_Ferns_%2851862697700%29.jpg' },
  { file: 'forest-willows.jpg', kind: 'image', title: 'Willow Dusk', credit: null, fx: ['rain', 'mist'], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/3/37/Sun_lantern_in_misty_willows.jpg/1920px-Sun_lantern_in_misty_willows.jpg' },
  { file: 'forest-amurum.jpg', kind: 'image', title: 'Amurum Reserve', credit: '© BarryTheOctopus', fx: ['rain', 'mist'], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/8/8e/Landscape_of_Amurum_Forest_Reserve%2C_Plateau_State.jpg/1920px-Landscape_of_Amurum_Forest_Reserve%2C_Plateau_State.jpg' },
  { file: 'ocean-mangrove.jpg', kind: 'image', title: 'Mangrove Beach', credit: '© Vyacheslav Argenberg', fx: ['birds', 'clouds'], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/5/51/Havelock_Island%2C_Mangrove_tree_on_the_beach%2C_Andaman_Islands.jpg/1920px-Havelock_Island%2C_Mangrove_tree_on_the_beach%2C_Andaman_Islands.jpg' },
  { file: 'ocean-padang.jpg', kind: 'image', title: 'Padang Surf', credit: '© Undeka 11', fx: ['birds', 'clouds'], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e1/Tropical_Ocean_Waves_Crashing_On_Sandy_Beach_Coastline_Indonesia_Travel_Background.jpg/1920px-Tropical_Ocean_Waves_Crashing_On_Sandy_Beach_Coastline_Indonesia_Travel_Background.jpg' },
  { file: 'ocean-parasols.jpg', kind: 'image', title: 'Evening Parasols', credit: null, fx: ['birds', 'clouds'], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/9/98/Parasols%2C_Evening%2C_Beach%2C_Rincon_de_la_Victoria%2C_Andalusia%2C_Spain.jpg/1920px-Parasols%2C_Evening%2C_Beach%2C_Rincon_de_la_Victoria%2C_Andalusia%2C_Spain.jpg' },
  { file: 'space-blackeye.jpg', kind: 'image', title: 'Black Eye Galaxy', credit: 'NASA', fx: [], url: 'https://upload.wikimedia.org/wikipedia/commons/c/c4/Blackeyegalaxy.jpg' },
  { file: 'space-hudf.jpg', kind: 'image', title: 'Ultra Deep Field', credit: 'NASA / ESA', fx: [], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/2/2f/Hubble_ultra_deep_field.jpg/1920px-Hubble_ultra_deep_field.jpg' },
  { file: 'space-ngc2207.jpg', kind: 'image', title: 'Galaxies NGC 2207', credit: 'NASA / ESA', fx: [], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/3/33/NGC2207%2BIC2163.jpg/1920px-NGC2207%2BIC2163.jpg' },
  { file: 'space-ngc2683.jpg', kind: 'image', title: 'Spiral NGC 2683', credit: 'NASA', fx: [], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/0/02/NGC_2683_Spiral_galaxy.jpg/1920px-NGC_2683_Spiral_galaxy.jpg' },
  { file: 'space-ngc4414.jpg', kind: 'image', title: 'Spiral NGC 4414', credit: 'NASA', fx: [], url: 'https://upload.wikimedia.org/wikipedia/commons/c/c3/NGC_4414_%28NASA-med%29.jpg' },
  { file: 'storm-lighthouse.jpg', kind: 'image', title: 'Lightning Bay', credit: '© Maxime Raynal', fx: ['storm', 'lightning', 'rain', 'clouds'], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/c/c2/Port_and_lighthouse_overnight_storm_with_lightning_in_Port-la-Nouvelle.jpg/1920px-Port_and_lighthouse_overnight_storm_with_lightning_in_Port-la-Nouvelle.jpg' },
  { file: 'underwater-reef.jpg', kind: 'image', title: 'Coral Reef', credit: 'US Fish & Wildlife Service', fx: ['fish', 'rays'], url: 'https://upload.wikimedia.org/wikipedia/commons/1/19/Chromis_reef_fish_and_staghorn_coral_underwater_scenic.jpg' },
  { file: 'snow-vihren.jpg', kind: 'image', title: 'Vihren Peaks', credit: '© kallerna', fx: ['snow', 'clouds'], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/8/82/Vihren_%26_Kutelo_Pirin_Mountains_Bulgaria_2025.jpg/1920px-Vihren_%26_Kutelo_Pirin_Mountains_Bulgaria_2025.jpg' },
  { file: 'autumn-fall.jpg', kind: 'image', title: 'Fall Colors', credit: 'USDA Forest Service', fx: ['leaves', 'mist'], url: 'https://upload.wikimedia.org/wikipedia/commons/8/8f/Fall_colors_%2852715481157%29.jpg' },
  { file: 'lake-radoniqi.jpg', kind: 'image', title: 'Radoniqi Lake', credit: '© Bleron Çaka', fx: ['mist', 'birds', 'clouds'], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/7/74/Albanian_Alps_reflection_at_Radoniqi_lake.jpg/1920px-Albanian_Alps_reflection_at_Radoniqi_lake.jpg' },
  { file: 'eiffel-sunset.jpg', kind: 'image', title: 'Eiffel Sunset', credit: null, fx: ['clouds', 'birds'], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/9/90/Eiffel_Tower_sunset_skyline_%28Unsplash%29.jpg/1920px-Eiffel_Tower_sunset_skyline_%28Unsplash%29.jpg' },
  { file: 'safari-mara.jpg', kind: 'image', title: 'Maasai Mara', credit: '© Ray in Manila', fx: ['birds', 'clouds'], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b8/Safari_in_The_Maasai_Mara_%2843837384641%29.jpg/1920px-Safari_in_The_Maasai_Mara_%2843837384641%29.jpg' },
  { file: 'ocean-waves-06.ogv', kind: 'video', title: 'Ocean Swell', credit: null, fx: [], url: 'https://upload.wikimedia.org/wikipedia/commons/0/08/Ocean_surface_waves_06.ogv' },
  { file: 'ocean-waves-09.ogv', kind: 'video', title: 'Rolling Surf', credit: null, fx: [], url: 'https://upload.wikimedia.org/wikipedia/commons/e/ee/Ocean_surface_waves_09.ogv' },
  { file: 'aurora-iss.ogv', kind: 'video', title: 'Aurora from ISS', credit: 'NASA', fx: [], url: 'https://upload.wikimedia.org/wikipedia/commons/8/87/Aurora_Borealis_and_the_United_States_at_Night.ogv' },
  { file: 'school-myanmar.webm', kind: 'video', title: 'Schooling Fish', credit: '© William Ruzek', fx: [], url: 'https://upload.wikimedia.org/wikipedia/commons/3/35/School_of_fish_in_Myanmar.webm' },
  { file: 'school-open.jpg', kind: 'image', title: 'Open Water School', credit: '© Anna Valentí', fx: ['fish', 'rays'], url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/8/84/School_Of_Fish_%2830498231%29.jpeg/1920px-School_Of_Fish_%2830498231%29.jpeg' },
];
function sceneryDir() {
  return path.join(app.getPath('userData'), 'scenery');
}
// One-time fetch (same on-demand pattern as yt-dlp/ffmpeg/voice models).
// Missing files download in the background; present ones are skipped.
// Failed files cool down between attempts so a throttle/offline doesn't
// spam the log (or extend Wikimedia's ban) on every new tab or restart.
// Cooldowns persist in userData across boots; 429s back off longer.
const SCENERY_RETRY_MS = 60 * 60 * 1000;
const SCENERY_429_MS = 2 * 60 * 60 * 1000;
const sceneryCooldown = new Map(); // file -> next eligible timestamp
let sceneryStateLoaded = false;
function sceneryCooldownLoad() {
  if (sceneryStateLoaded) return;
  sceneryStateLoaded = true;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'scenery-state.json'), 'utf8'));
    if (j && typeof j === 'object') {
      for (const [f, ts] of Object.entries(j)) {
        if (typeof ts === 'number') sceneryCooldown.set(f, ts);
      }
    }
  } catch { /* start fresh */ }
}
function sceneryCooldownSave() {
  try {
    fs.writeFileSync(
      path.join(app.getPath('userData'), 'scenery-state.json'),
      JSON.stringify(Object.fromEntries(sceneryCooldown))
    );
  } catch { /* ignore */ }
}
let sceneryRunning = null;
async function ensureScenery() {
  if (sceneryRunning) return sceneryRunning;
  sceneryRunning = (async () => {
    sceneryCooldownLoad();
    const dir = sceneryDir();
    fs.mkdirSync(dir, { recursive: true });
    for (const s of (SCENERY_ENABLED ? SCENERY : [])) {
      const dest = path.join(dir, s.file);
      if (fs.existsSync(dest)) continue;
      if (Date.now() < (sceneryCooldown.get(s.file) || 0)) continue;
      const tmp = dest + '.download';
      try {
        await downloadFile(s.url, tmp);
        fs.renameSync(tmp, dest);
        sceneryCooldown.delete(s.file);
        console.log(`[scenery] fetched ${s.file}`);
      } catch (err) {
        const msg = String((err && err.message) || err);
        const wait = /429/.test(msg) ? SCENERY_429_MS : SCENERY_RETRY_MS;
        sceneryCooldown.set(s.file, Date.now() + wait);
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
        console.warn(`[scenery] FAILED ${s.file}: ${msg} (retry in ~${Math.round(wait / 60000)}m)`);
      }
      sceneryCooldownSave();
      await new Promise((r) => setTimeout(r, 3000));
    }
    return dir;
  })();
  try { return await sceneryRunning; }
  finally { sceneryRunning = null; }
}
async function ensureFfmpeg() {
  return converterTools().ensure('ffmpeg');
}
const { converterError, formatCache } = require('./browser/converter-errors');
// Keep warnings on stderr: YouTube may report HTTP 429 before a sign-in error.
const converterArgs = ['--no-playlist', '--encoding', 'utf-8'];
// List mergeable heights for a page via yt-dlp -J (default client shows DASH).
async function ytQualityOptions(pageUrl) {
  const exe = await ensureYtdlp(); // bundled third-party/resources copy, not just userData
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [...converterArgs, '-J', pageUrl], { windowsHide: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let out = '';
    let err = '';
    // Some YouTube -J payloads exceed 10 MB (caption/format URL lists) — the
    // old 8 MB guard killed yt-dlp mid-stream and surfaced as "exit null".
    const OUT_CAP = 64e6;
    let capped = false;
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } reject(new Error('format list timed out')); }, 90000);
    child.stdout.on('data', (d) => { out += String(d); if (out.length > OUT_CAP) { capped = true; try { child.kill(); } catch { /* ignore */ } } });
    child.stderr.on('data', (d) => { err = (err + d).slice(-32768); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (capped) return reject(new Error('format list too large'));
      if (code !== 0) {
        const failure = converterError(pageUrl, err, code == null ? 'Converter exited unexpectedly' : `Converter exited with code ${code}`);
        return reject(Object.assign(new Error(failure.message), { converterReason: failure.reason }));
      }
      try {
        const info = JSON.parse(out);
        const heights = new Map();
        let audio = false;
        for (const f of info.formats || []) {
          if (f.vcodec && f.vcodec !== 'none' && f.height && (f.ext === 'mp4' || f.ext === 'webm')) {
            if (!heights.has(f.height)) {
              const bytes = f.filesize || f.filesize_approx;
              heights.set(f.height, bytes ? `~${(bytes / 1048576).toFixed(0)} MB` : '');
            }
          }
          if (f.vcodec === 'none' && f.acodec && f.acodec !== 'none') audio = true;
        }
        const list = [...heights.entries()].sort((a, b) => b[0] - a[0])
          .map(([h, size]) => ({ height: h, label: `${h}p${h >= 720 ? ' HD' : ''}${size ? ' (' + size + ', approx)' : ''}` }));
        resolve({ heights: list, audio, duration: info.duration || 0, title: String(info.title || '') });
      } catch (e) {
        reject(new Error('could not read formats'));
      }
    });
  });
}
// Only probe when the user opens Downloads. Bound this cache even on long
// browsing sessions, and share an in-flight request between repeat clicks.
const ytFormatCache = formatCache(ytQualityOptions);
// Video pages supported by the converter.
const VIDEO_PAGE_RULES = [
  { host: 'youtu.be', paths: [/^\/[^/]+/] },
  { host: 'youtube.com', paths: [/^\/watch/, /^\/shorts\//, /^\/live\//] },
  { host: 'vimeo.com', paths: [/^\/\d+/] },
  { host: 'dailymotion.com', paths: [/^\/video\//] },
  { host: 'twitter.com', paths: [/\/status\/\d+/] },
  { host: 'x.com', paths: [/\/status\/\d+/] },
  { host: 'facebook.com', paths: [/^\/(watch|reel|reels)\//, /\/videos?\//] },
  { host: 'tiktok.com', paths: [/\/video\//] },
  { host: 'instagram.com', paths: [/^\/(p|reel|reels|tv)\//] },
  { host: 'rumble.com', paths: [/./] },
  { host: 'bitchute.com', paths: [/\/video\//] },
];
function isDownloadablePage(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^(www|m|mobile)\./, '');
    const entry = VIDEO_PAGE_RULES.find((e) => host === e.host || host.endsWith('.' + e.host));
    if (!entry) return false;
    const hay = u.pathname + u.search;
    return entry.paths.some((re) => re.test(hay));
  } catch { return false; }
}
function ytStatus(stage, extra) {
  try {
    fs.writeFileSync(
      // asar is read-only when packaged — status lives in userData there
      path.join(app.isPackaged ? app.getPath('userData') : __dirname, 'yt-status.json'),
      JSON.stringify({ stage, time: new Date().toISOString(), ...(extra || {}) })
    );
  } catch { /* ignore */ }
}
// Tracked so downloads die with the app instead of lingering (and locking .part files).
const dlChildren = new Set();
function trackDlChild(child) {
  dlChildren.add(child);
  const drop = () => dlChildren.delete(child);
  child.on('close', drop);
  child.on('error', drop);
}
// Partial fragments live here (not Downloads) and are wiped after each job.
function ytdlTmpDir() {
  const d = path.join(app.getPath('userData'), 'dl-tmp');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
// Conversion output-in-progress lives in its own dir: a finishing yt-dlp job
// wipes dl-tmp wholesale, which must never delete a running conversion's file.
// Stale leftovers (crashed runs) age out on each use; live ones are minutes old.
function convTmpDir() {
  const d = path.join(app.getPath('userData'), 'dl-tmp-conv');
  fs.mkdirSync(d, { recursive: true });
  try {
    for (const ent of fs.readdirSync(d)) {
      const p = path.join(d, ent);
      try {
        if (Date.now() - fs.statSync(p).mtimeMs > 6 * 3600 * 1000) fs.rmSync(p, { force: true, recursive: true });
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return d;
}
function wipeDirContents(d) {
  try {
    for (const ent of fs.readdirSync(d)) {
      fs.rmSync(path.join(d, ent), { recursive: true, force: true });
    }
  } catch { /* ignore */ }
}
// Audio-only conversion targets, worst → best. kbps = measured output rate
// from yt-dlp --audio-quality 0 runs (menu sizes = duration × rate, approx).
const AUDIO_CHOICES = [
  { fmt: 'mp3',  name: 'MP3',       kbps: 223,  desc: 'most compatible, lossy' },
  { fmt: 'aac',  name: 'M4A (AAC)', kbps: 356,  desc: 'better quality per MB, lossy' },
  { fmt: 'opus', name: 'Opus',      kbps: 132,  desc: 'best lossy quality' },
  { fmt: 'flac', name: 'FLAC',      kbps: 1301, desc: 'lossless, compressed' },
  { fmt: 'wav',  name: 'WAV',       kbps: 1536, desc: 'lossless, uncompressed (biggest)' },
];
const AUDIO_FMTS = new Set(AUDIO_CHOICES.map((a) => a.fmt));
async function downloadYouTube(pageUrl, sel) {
  // sel: { height, title? } for merged HD, { audio: fmt, title? } for an
  // audio codec, null = best HD. Progress rides a synthetic download record
  // (the downloads menu row), not the old toolbar pill.
  ytStatus('invoked', { url: pageUrl, sel: sel || null });
  let rec = null;
  try {
    const isAudio = !!(sel && sel.audio);
    const guessExt = isAudio ? (sel.audio === 'aac' ? 'm4a' : sel.audio) : 'mp4';
    rec = dlStartSynthetic({
      name: (((sel && sel.title) || 'video').slice(0, 100)) + '.' + guessExt,
      url: pageUrl,
      note: 'Preparing',
    });
    const exe = await ensureYtdlp();
    const ffDir = path.dirname(await ensureFfmpeg());
    ytStatus('exe-ready', { url: pageUrl, exe });
    const outTpl = path.join(os.homedir(), 'Downloads', '%(title).100s [%(id)s].%(ext)s');
    const tmpDir = ytdlTmpDir();
    const h = sel && sel.height ? sel.height : null;
    const args = [...converterArgs, '--newline', '--progress', '--ffmpeg-location', ffDir,
      '-P', `temp:${tmpDir}`];
    if (isAudio) {
      const af = AUDIO_FMTS.has(sel.audio) ? sel.audio : 'mp3';
      args.push('-f', 'ba/b', '-x', '--audio-format', af);
      if (af === 'mp3' || af === 'aac' || af === 'opus') args.push('--audio-quality', '0');
    } else if (h) {
      args.push('-f', `bv*[height<=${h}]+ba/b[height<=${h}]/b`, '--merge-output-format', 'mp4');
    } else {
      args.push('-f', 'bv*+ba/b', '--merge-output-format', 'mp4');
    }
    args.push('-o', outTpl, '--print', 'after_move:filepath', pageUrl);
    const child = spawn(exe, args, { windowsHide: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    trackDlChild(child);
    dlProcs.set(rec.id, child);
    ytStatus('spawned', { url: pageUrl });
    rec.note = isAudio ? 'Downloading audio' : 'Downloading video';
    let errText = '';
    let savedFile = '';
    let progressBuf = '';
    // Progress can arrive on either stream and be \r- or \n-separated.
    const feedProgress = (chunk) => {
      progressBuf += String(chunk);
      const parts = progressBuf.split(/[\r\n]+/);
      progressBuf = parts.pop();
      for (const line of parts) {
        // "45.3% of 15.23MiB at 2.54MiB/s ETA 00:12" — size/speed may carry
        // an approx "~" prefix and are absent for some formats.
        const m = line.match(/\[download\]\s+([\d.]+)%\s+of\s+(?:~\s*)?(\S+)(?:\s+at\s+(\S+))?(?:\s+ETA\s+(\S+))?/);
        if (!m) continue;
        const pct = parseFloat(m[1]);
        if (Number.isFinite(pct)) rec.pct = pct;
        const total = parseYtSize(m[2]);
        if (total) {
          rec.total = total;
          rec.received = Math.round(total * Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0)) / 100);
        }
        const speed = parseYtSize(m[3]);
        if (speed) rec.speed = speed;
        dlBroadcast();
      }
    };
    child.stdout.on('data', (d) => { savedFile += String(d); feedProgress(d); });
    child.stderr.on('data', (d) => { errText = (errText + d).slice(-32768); feedProgress(d); });
    child.on('error', (err) => {
      dlProcs.delete(rec.id);
      ytStatus('spawn-error', { error: err.message });
      dlFinishSynthetic(rec, { error: 'Failed to start: ' + err.message });
    });
    child.on('close', (code) => {
      dlProcs.delete(rec.id);
      wipeDirContents(tmpDir); // no .part debris, success or fail
      if (dlCancelIds.delete(rec.id)) { dlFinishSynthetic(rec, { cancelled: true }); return; }
      if (code === 0) {
        const file = savedFile.split(/[\r\n]+/).map((s) => s.trim()).filter((s) => s && !s.startsWith('[')).pop() || '';
        ytStatus('done', { url: pageUrl, file });
        // Completion UX is the record itself (row + toast) — same as native
        // downloads, no Explorer pop.
        if (file && fs.existsSync(file)) dlFinishSynthetic(rec, { savePath: file });
        else dlFinishSynthetic(rec, { error: 'Output file not found' });
      } else {
        const hint = converterError(pageUrl, errText, 'exit code ' + code).message;
        ytStatus('failed', { url: pageUrl, code, hint: hint.slice(0, 200) });
        dlFinishSynthetic(rec, { error: hint.slice(0, 180) });
      }
    });
  } catch (err) {
    const msg = String((err && err.message) || err);
    ytStatus('error', { error: msg });
    dlFinishSynthetic(rec, { error: msg.slice(0, 180) });
  }
}

// ---------------------------------------------------------------------------
// Local conversion: same converter targets as the page download menu, run on
// a file already on disk. Audio targets drop the video stream; MP4 (video
// inputs only) stream-copies first and falls back to one libx264 re-encode
// when the codecs won't sit in an mp4. Output goes to ~/Downloads like every
// other download and tracks as a synthetic record with a progress bar.
// ---------------------------------------------------------------------------
const VIDEO_EXTS = ['mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v', 'wmv', 'flv', 'ts', 'm2ts', 'mpg', 'mpeg', '3gp', 'ogv', 'vob', 'divx'];
const AUDIO_EXTS = ['mp3', 'm4a', 'aac', 'wav', 'flac', 'opus', 'ogg', 'oga', 'wma', 'aiff', 'aif', 'alac', 'mka', 'amr'];
const LOCAL_TARGETS = {
  mp3:  { label: 'MP3',  ext: 'mp3',  args: ['-vn', '-c:a', 'libmp3lame', '-q:a', '0'] },
  aac:  { label: 'M4A',  ext: 'm4a',  args: ['-vn', '-c:a', 'aac', '-b:a', '256k'] },
  opus: { label: 'Opus', ext: 'opus', args: ['-vn', '-c:a', 'libopus', '-b:a', '160k'] },
  flac: { label: 'FLAC', ext: 'flac', args: ['-vn', '-c:a', 'flac'] },
  wav:  { label: 'WAV',  ext: 'wav',  args: ['-vn', '-c:a', 'pcm_s16le'] },
  mp4:  {
    label: 'MP4', ext: 'mp4', video: true, args: ['-c', 'copy'],
    fallback: ['-c:v', 'libx264', '-preset', 'fast', '-crf', '19', '-c:a', 'aac', '-b:a', '192k'],
  },
};
// Never overwrite: "song.mp3" already in Downloads -> "song (2).mp3".
function uniqueDownloadPath(base, ext) {
  let p = path.join(os.homedir(), 'Downloads', base + '.' + ext);
  for (let i = 2; fs.existsSync(p) && i < 1000; i++) {
    p = path.join(os.homedir(), 'Downloads', base + ' (' + i + ').' + ext);
  }
  return p;
}
// Spawns ffmpeg with -progress on stdout: out_time=/speed= lines update the
// record's pct/eta (ETA = media time left ÷ ffmpeg's speed multiplier), the
// stderr Duration header gives the denominator. Output lands in dl-tmp and is
// renamed into ~/Downloads only on success — a failed or killed run leaves
// no partial file where finished files live. mp4 stream-copy failures retry
// once as a re-encode through mkArgs(true).
function runFfmpegConversion(rec, exe, mkArgs, tmpOut, outBase, target) {
  let child = null;
  let retried = false;
  let dur = 0;
  let outSec = 0;
  let speedX = 0;
  let errText = '';
  const cleanupTmp = () => { try { fs.rmSync(tmpOut, { force: true }); } catch { /* ignore */ } };
  const feedOut = (chunk) => {
    for (const line of String(chunk).split(/[\r\n]+/)) {
      let m = /^out_time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
      if (m) {
        outSec = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
        if (dur > 0) {
          rec.pct = Math.min(99, (outSec / dur) * 100);
          if (speedX > 0) rec.eta = Math.max(0, (dur - outSec) / speedX);
          dlBroadcast();
        }
        continue;
      }
      m = /^speed=\s*([\d.]+)x/.exec(line);
      if (m) {
        speedX = parseFloat(m[1]) || 0;
        if (dur > 0 && outSec > 0 && speedX > 0) rec.eta = Math.max(0, (dur - outSec) / speedX);
      }
    }
  };
  const feedErr = (chunk) => {
    errText += String(chunk);
    if (errText.length > 8000) errText = errText.slice(-8000);
    if (!dur) {
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(errText);
      if (m) dur = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
    }
  };
  const finalize = () => {
    // Re-uniqued at the last instant in case a concurrent job took the name.
    let dest;
    try {
      dest = uniqueDownloadPath(path.basename(outBase), target.ext);
      try {
        fs.renameSync(tmpOut, dest);
      } catch {
        fs.copyFileSync(tmpOut, dest); // rename refuses across drives
        fs.rmSync(tmpOut, { force: true });
      }
    } catch (err) {
      cleanupTmp();
      dlFinishSynthetic(rec, { error: 'Could not save output: ' + String((err && err.message) || err).slice(0, 140) });
      return;
    }
    dlFinishSynthetic(rec, { savePath: dest, notifyTitle: 'Conversion finished' });
  };
  const onClose = (code) => {
    dlProcs.delete(rec.id);
    if (rec.state !== 'in_progress') return; // spawn error already finished it
    if (dlCancelIds.delete(rec.id)) { cleanupTmp(); dlFinishSynthetic(rec, { cancelled: true }); return; }
    if (code === 0) { finalize(); return; }
    if (target.fallback && !retried) {
      retried = true;
      outSec = 0; speedX = 0;
      rec.note = 'Converting (re-encode)';
      child = spawn(exe, mkArgs(true), { windowsHide: true });
      dlProcs.set(rec.id, child);
      trackDlChild(child);
      wire(child);
      return;
    }
    cleanupTmp();
    const hint = (errText.match(/(?:ERROR:|Error|Invalid|Unable|Failed)[^\r\n]*/) || [])[0] || ('ffmpeg exit ' + code);
    dlFinishSynthetic(rec, { error: hint.slice(0, 180), failTitle: 'Conversion failed' });
  };
  const onErr = (err) => {
    dlProcs.delete(rec.id);
    cleanupTmp();
    dlFinishSynthetic(rec, { error: String((err && err.message) || err).slice(0, 180), failTitle: 'Conversion failed' });
  };
  const wire = (c) => {
    c.stdout.on('data', feedOut);
    c.stderr.on('data', feedErr);
    c.on('error', onErr);
    c.on('close', onClose);
  };
  child = spawn(exe, mkArgs(false), { windowsHide: true });
  dlProcs.set(rec.id, child);
  trackDlChild(child);
  wire(child);
}
async function convertLocalFile(file, target) {
  try {
    const t = LOCAL_TARGETS[target];
    if (!t) return { ok: false, reason: 'Unknown target format' };
    file = String(file || '');
    if (!file || !fs.existsSync(file)) return { ok: false, reason: 'File not found' };
    const inExt = (path.extname(file) || '').slice(1).toLowerCase();
    if (t.video && !VIDEO_EXTS.includes(inExt)) return { ok: false, reason: 'Not a video file' };
    const exe = await ensureFfmpeg();
    const base = path.basename(file, path.extname(file)) || 'converted';
    const outPath = uniqueDownloadPath(base, t.ext);
    const rec = dlStartSynthetic({
      name: path.basename(outPath),
      url: 'file://' + file.replace(/\\/g, '/'),
      note: 'Converting',
      startMsg: 'Conversion started',
    });
    const tmpOut = path.join(convTmpDir(), 'conv-' + rec.id + '-' + path.basename(outPath));
    const mkArgs = (retry) => [
      '-hide_banner', '-nostdin', '-nostats', '-progress', 'pipe:1', '-y',
      '-i', file, ...((t.video && retry) ? t.fallback : t.args),
      tmpOut,
    ];
    runFfmpegConversion(rec, exe, mkArgs, tmpOut, base, t);
    return { ok: true, id: rec.id };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err).slice(0, 180) };
  }
}

// ---------------------------------------------------------------------------
// 3e. Image actions: save-as (with dialog) + set as desktop background.
// ---------------------------------------------------------------------------
let pendingSavePath = null;
let savePathHooked = false;
// PDFs open in the bundled SumatraPDF (resources/bin packaged, third-party/
// during dev) instead of ending up as a dead-end download + Explorer popup:
// save under temp/photon-pdfs and hand the file to the reader.
function isPdfDownload(item) {
  try {
    if (wasPdfUrl(item.getURL())) return true;
    if ((item.getMimeType() || '').toLowerCase().includes('pdf')) return true;
    if (/\.pdf$/i.test(String(item.getFilename() || ''))) return true;
    if (/\.pdf([?#]|$)/i.test(String(item.getURL() || ''))) return true;
  } catch { /* fall through */ }
  return false;
}
// onHeadersReceived rewrites main-frame application/pdf responses to
// application/octet-stream (the Chromium viewer can only render PDF mime, so
// the navigation converts into a download). The rewrite hides the original
// mime from will-download, so remember the URL here as the pdf marker.
const pdfUrlHints = new Map();
function notePdfUrl(u) {
  try {
    pdfUrlHints.set(String(u || '').split('#')[0], Date.now());
    if (pdfUrlHints.size > 64) for (const [k, t] of pdfUrlHints) if (Date.now() - t > 120000) pdfUrlHints.delete(k);
  } catch { /* ignore */ }
}
function wasPdfUrl(u) {
  try { return pdfUrlHints.delete(String(u || '').split('#')[0]); } catch { return false; }
}
function handoffTempPath(subdir, filename, ext) {
  const dir = path.join(app.getPath('temp'), subdir);
  fs.mkdirSync(dir, { recursive: true });
  let name = path.basename(String(filename || 'document')).replace(/[\\/:*?"<>|]/g, '_') || 'document';
  if (!new RegExp('\\' + ext + '$', 'i').test(name)) name += ext;
  let dest = path.join(dir, name);
  for (let i = 1; fs.existsSync(dest) && i < 1000; i++) dest = path.join(dir, name.replace(new RegExp('\\' + ext + '$', 'i'), '-' + i + ext));
  return dest;
}
function pdfTempPath(filename) { return handoffTempPath('photon-pdfs', filename, '.pdf'); }
function torrentTempPath(filename) { return handoffTempPath('photon-torrents', filename, '.torrent'); }
function openInSumatra(dest) {
  try {
    const exe = sumatraPdfPath();
    if (!exe) return false;
    spawn(exe, [dest], { detached: true, stdio: 'ignore' }).unref();
    console.log('[pdf] open', dest);
    return true;
  } catch (err) { console.log('[pdf] open failed:', err && err.message); return false; }
}
function sumatraPdfPath() { return resolveTool('SumatraPDF.exe'); }
function isPdfUrl(u) { return /\.pdf([?#]|$)/i.test(String(u || '')); }
// Ensure a key exists in an INI string. force=false only inserts when absent
// (never clobbers a value qBittorrent itself wrote, e.g. a bumped migration
// version); force=true rewrites the value on every launch (update check).
function iniEnsure(txt, section, key, value, force) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const eol = String(txt).includes('\r\n') ? '\r\n' : '\n';
  const lines = String(txt || '').split(/\r?\n/);
  const secRe = new RegExp('^\\[' + esc(section) + '\\]\\s*$', 'i');
  const keyRe = new RegExp('^' + esc(key) + '\\s*=', 'i');
  let secStart = -1, secEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\[.*\]\s*$/.test(lines[i])) continue;
    if (secStart < 0) { if (secRe.test(lines[i])) secStart = i; }
    else { secEnd = i; break; }
  }
  if (secStart >= 0) {
    for (let i = secStart + 1; i < secEnd; i++) {
      if (!keyRe.test(lines[i])) continue;
      const cur = lines[i].replace(/^[^=]*=/, '').trim();
      if (cur !== String(value) && force) lines[i] = key + '=' + value;
      return lines.join(eol);
    }
    lines.splice(secStart + 1, 0, key + '=' + value);
    return lines.join(eol);
  }
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (lines.length) lines.push('');
  lines.push('[' + section + ']', key + '=' + value);
  return lines.join(eol) + eol;
}
// qBittorrent defaults to phoning home for program updates on startup and
// every 24h (fosshub/qbittorrent.org versions.json) and shows a legal-notice
// modal on first run. Seed the portable profile before spawning it: updates
// off, notice pre-accepted, migrations marked current so none re-run.
// Also bake in the control plane Photon drives it with: the WebUI bound to
// loopback on a fixed port with localhost auth bypassed (isAuthNeeded() is
// false when LocalHostAuth=0 and the client is a loopback address), no tray
// icon, no splash, no visible window on start — the panel owns all of this,
// so qBittorrent itself never appears; the dropdown panel is its UI.
const QB_WEB_PORT = 17891; // fixed loopback WebUI port (never clobbered)
function seedQBittorrentProfile(exe) {
  try {
    const dir = path.join(path.dirname(exe), 'profile', 'qBittorrent', 'config');
    fs.mkdirSync(dir, { recursive: true });
    const ini = path.join(dir, 'qBittorrent.ini');
    let txt = '';
    try { txt = fs.readFileSync(ini, 'utf8'); } catch { /* first run */ }
    const orig = txt;
    txt = iniEnsure(txt, 'Preferences', 'Advanced\\updateCheck', 'false', true);
    txt = iniEnsure(txt, 'LegalNotice', 'Accepted', 'true', true);
    txt = iniEnsure(txt, 'Meta', 'MigrationVersion', '8', false);
    // WebUI: loopback-only, fixed port, no login from 127.0.0.1.
    txt = iniEnsure(txt, 'Preferences', 'WebUI\\Enabled', 'true', true);
    txt = iniEnsure(txt, 'Preferences', 'WebUI\\Address', '127.0.0.1', true);
    txt = iniEnsure(txt, 'Preferences', 'WebUI\\Port', String(QB_WEB_PORT), false);
    txt = iniEnsure(txt, 'Preferences', 'WebUI\\LocalHostAuth', 'false', true);
    // qBittorrent refuses to listen without stored credentials (webui.cpp:
    // "Credentials are not set" aborts the bind), even though localhost
    // requests bypass auth. Seed a throwaway PBKDF2-SHA512 hash purely to
    // satisfy that check — Photon never authenticates with it.
    if (!/^\s*WebUI\\Password_PBKDF2\s*=/im.test(txt)) {
      const salt = crypto.randomBytes(16);
      const digest = crypto.pbkdf2Sync('photon', salt, 100000, 64, 'sha512');
      txt = iniEnsure(txt, 'Preferences', 'WebUI\\Password_PBKDF2',
        salt.toString('base64') + ':' + digest.toString('base64'), false);
    }
    // Never visible unless asked: no tray icon (user directive), no splash,
    // start hidden (GUI/StartUpWindowState is the 5.x key; the legacy
    // General/StartMinimized bool it migrates from is left alone on purpose).
    // Closing the raised window hides it again instead of quitting, so the
    // engine (and its downloads) keep running behind the panel.
    txt = iniEnsure(txt, 'Preferences', 'General\\SystrayEnabled', 'false', true);
    txt = iniEnsure(txt, 'Preferences', 'General\\NoSplashScreen', 'true', true);
    txt = iniEnsure(txt, 'Preferences', 'General\\ExitConfirm', 'false', true);
    txt = iniEnsure(txt, 'Preferences', 'General\\CloseToTray', 'true', true);
    txt = iniEnsure(txt, 'Preferences', 'General\\CloseToTrayNotified', 'true', true);
    txt = iniEnsure(txt, 'GUI', 'StartUpWindowState', 'Hidden', true);
    if (txt !== orig) {
      fs.writeFileSync(ini, txt, 'utf8');
      console.log('[qb] profile seeded', ini);
    }
    return ini;
  } catch (err) { console.log('[qb] seed failed:', err && err.message); return null; }
}
// --- qBittorrent hand-off (baked in under resources/bin/qbittorrent, run in
// portable mode so its profile lives beside the exe) --------------------
function qbittorrentPath() { return resolveTool(path.join('qbittorrent', 'qbittorrent.exe')); }
function isMagnetUrl(u) { return /^magnet:/i.test(String(u || '').trim()); }
// Slim lime-on-black scrollbar that fades in while scrolling and out when
// idle, for GOG's sign-in dialog. The dialog lives in a cross-origin
// login.gog.com iframe whose native scrollbar is a fat white one with arrow
// buttons (our tab-level insertCSS never reaches subframes), so this runs
// inside the frame itself: native scrollbar hidden, an overlay thumb drawn
// on a black track with a real CSS opacity transition.
const LOGIN_FRAME_SB = `(() => {
  if (location.hostname !== 'login.gog.com') return 'skip';
  if (window.__photonFsb) return 'already';
  // The walk can fire before <html> exists; boot defers instead of dying
  // with a sticky flag, so did-frame-finish-load (or the retry interval)
  // gets a second chance once the document is parseable.
  const boot = () => {
    if (!document.documentElement) return false;
    if (!window.__photonFsbStyle) {
      try {
        const style = document.createElement('style');
        style.textContent = '.login-v2-content{scrollbar-width:none!important}.login-v2-content::-webkit-scrollbar{width:0!important;height:0!important}';
        (document.head || document.documentElement).appendChild(style);
        window.__photonFsbStyle = 1;
      } catch (e) { return false; }
    }
    const setup = () => {
      // The dialog markup ships multiple .login-v2-content instances (hidden
      // templates plus the live one, which is the LAST in DOM order), so
      // every host gets its own thumb - never just querySelector's first.
      for (const host of document.querySelectorAll('.login-v2-content')) {
        if (host.__photonFsb) continue;
        host.__photonFsb = 1;
        if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
        const wrap = document.createElement('div');
        wrap.style.cssText = 'position:absolute;top:0;right:0;bottom:auto;width:8px;background:#000;opacity:0;transition:opacity .35s ease;pointer-events:none;z-index:2147483647';
        const th = document.createElement('div');
        th.style.cssText = 'position:absolute;left:1px;width:6px;border-radius:3px;background:#32cd32';
        wrap.appendChild(th);
        host.appendChild(wrap);
        let timer = 0;
        const update = () => {
          const H = host.clientHeight, S = host.scrollHeight;
          if (S <= H + 2) { wrap.style.display = 'none'; return false; }
          wrap.style.display = '';
          // abs children of a scroller scroll away with the content, so the
          // strip is re-pinned to the viewport on every update
          wrap.style.top = host.scrollTop + 'px';
          wrap.style.height = H + 'px';
          const h = Math.max(26, Math.round(H * (H / S)));
          th.style.height = h + 'px';
          th.style.top = Math.round((host.scrollTop / (S - H)) * (H - h)) + 'px';
          return true;
        };
        const show = () => { if (!update()) return; wrap.style.opacity = '1'; clearTimeout(timer); timer = setTimeout(() => { wrap.style.opacity = '0'; }, 900); };
        host.addEventListener('scroll', show, { passive: true });
        window.addEventListener('resize', () => update(), { passive: true });
        show();
      }
      return true;
    };
    if (!window.__photonFsbObs) {
      try {
        const mo = new MutationObserver(() => setup());
        mo.observe(document.documentElement, { childList: true, subtree: true });
        window.__photonFsbObs = 1;
      } catch (e) { return false; }
    }
    setup();
    window.__photonFsb = 1;
    return true;
  };
  if (boot()) return 'ok';
  let n = 0;
  const iv = setInterval(() => { if (boot() || ++n > 50) clearInterval(iv); }, 100);
  return 'deferred';
})()`;
// When the GOG window is shorter than the sign-in content (724px content vs
// a 670px window), the GalaxyAccounts lib flips its root to class l-flexible,
// which routes through `.l-flexible .GalaxyAccountsFrameContainer__container`
// and turns the container from position:fixed/fullscreen into a shrink-to-fit
// inline-block. The lib never sizes the container in that mode
// (disableDynamicSizing), so the iframe collapses to its intrinsic 300x150
// box - the whole "dialog turned into a tiny broken box" bug. Healthy runs
// (window tall enough) keep class l-loaded only and the container fullscreen,
// so force that same fullscreen rendering whenever l-flexible appears:
// fixed at all four insets, block display, no padding/inline-block centering,
// iframe stretched to fill. Also yanks the root's nowrap/text-align centering
// hack so the card doesn't get positioned by white-space tricks.
const GOG_DIALOG_FIX = `(() => {
  if (window.__photonGdf) return 'already';
  const boot = () => {
    if (!document.documentElement) return false;
    try {
      const s = document.createElement('style');
      s.textContent =
        '#GalaxyAccountsFrameContainer.l-flexible{white-space:normal!important;text-align:left!important}' +
        '#GalaxyAccountsFrameContainer.l-flexible .GalaxyAccountsFrameContainer__container{position:fixed!important;top:0!important;left:0!important;right:0!important;bottom:0!important;width:auto!important;height:auto!important;display:block!important;vertical-align:initial!important;text-align:initial!important;padding:0!important;margin:0!important;opacity:1!important}' +
        '#GalaxyAccountsFrameContainer.l-flexible .GalaxyAccountsFrameContainer__container iframe{width:100%!important;height:100%!important}';
      (document.head || document.documentElement).appendChild(s);
      window.__photonGdf = 1;
      return true;
    } catch (e) { return false; }
  };
  if (boot()) return 'ok';
  let n = 0;
  const iv = setInterval(() => { if (boot() || ++n > 50) clearInterval(iv); }, 100);
  return 'deferred';
})()`;
// Subframe documents get no Electron preload and no insertCSS reach, so page
// CSS has to go in through WebFrameMain.executeJavaScript. Frames are
// (re)injected on every frame navigation; the scrollbar script only runs in
// the GOG login host and the sizing fix only in gog.com frames, so the walk
// is cheap for every other site.
function armFrameInject(wc) {
  if (wc.__fsbArmed) return;
  wc.__fsbArmed = 1;
  const walk = () => {
    let frames = [];
    try { frames = (wc.mainFrame && wc.mainFrame.framesInSubtree) || []; } catch { return; }
    for (const f of frames) {
      try {
        const u = String(f.url || '');
        if (u.includes('login.gog.com')) f.executeJavaScript(LOGIN_FRAME_SB).catch(() => { /* frame gone */ });
        else if (/(^|\.)gog\.com$/i.test(new URL(u).hostname)) f.executeJavaScript(GOG_DIALOG_FIX).catch(() => { /* frame gone */ });
        // Promoted units can live in facebook.com subframes; adblock-fb.js
        // is idempotent (re-injection just re-scans), so both navigation
        // events can safely re-arm it.
        else if (FB_AD_SRC && /(^|\.)facebook\.com$/i.test(new URL(u).hostname)) f.executeJavaScript(FB_AD_SRC).catch(() => { /* frame gone */ });
      } catch { /* ignore */ }
    }
  };
  wc.on('did-frame-navigate', walk);
  wc.on('did-frame-finish-load', walk);
}
// OAuth/consent popups must open as REAL popups (window.open semantics):
// their final page (e.g. facebook.com/dialog/consent/complete) posts the
// login result back to window.opener — converting them to tabs destroys the
// opener relationship and the sign-in never lands in the original page.
function isAuthPopupUrl(u) {
  try {
    const p = new URL(String(u || ''));
    if (p.protocol !== 'https:') return false;
    const h = p.hostname.toLowerCase();
    if (h === 'accounts.google.com' || h === 'consent.google.com' ||
        h === 'appleid.apple.com' || h === 'login.live.com' ||
        h === 'login.microsoftonline.com') return true;
    const social = (h === 'facebook.com' || h === 'www.facebook.com' ||
      h === 'm.facebook.com' || h === 'web.facebook.com' ||
      h === 'www.instagram.com' || h === 'messenger.com' || h === 'www.messenger.com');
    if (social && (/^\/dialog\//.test(p.pathname) || /\/oauth/i.test(p.pathname) ||
      /\/consent\//.test(p.pathname) || /^\/login\/dialog\//.test(p.pathname))) return true;
    // GOG hands every social provider button to window.open on its own auth
    // hop (external-accounts.gog.com/.../init, which then redirects into the
    // provider) - denied, that becomes a tab and window.opener dies, so the
    // provider can never post the login result back to the GOG dialog. The
    // same goes for direct OpenID/OAuth variants (Steam, Discord, GOG auth).
    if (h === 'external-accounts.gog.com' || h === 'login.gog.com') return true;
    if ((h === 'steamcommunity.com' || h === 'www.steamcommunity.com') && /^\/openid\//.test(p.pathname)) return true;
    if ((h === 'discord.com' || h === 'discordapp.com' || h === 'www.discord.com') && /oauth2/i.test(p.pathname)) return true;
    return false;
  } catch { return false; }
}
function isTorrentDownload(item) {
  try {
    if ((item.getMimeType() || '').toLowerCase().includes('bittorrent')) return true;
    if (/\.torrent$/i.test(String(item.getFilename() || ''))) return true;
    if (/\.torrent([?#]|$)/i.test(String(item.getURL() || ''))) return true;
  } catch { /* fall through */ }
  return false;
}
// --- torrent engine control ------------------------------------------------
// The GUI stays hidden; Photon talks to the WebUI on loopback instead. All
// requests are made from the main process (Node fetch sends neither Origin
// nor Sec-Fetch-Site, so qBittorrent's CSRF check treats them as same-site).
function qbIniPath() {
  const exe = qbittorrentPath();
  return exe ? path.join(path.dirname(exe), 'profile', 'qBittorrent', 'config', 'qBittorrent.ini') : null;
}
// Port is read back from the profile (force=false seed, user may change it).
function qbWebPort() {
  try {
    const ini = qbIniPath();
    if (ini) {
      const txt = fs.readFileSync(ini, 'utf8');
      const m = txt.match(/^\s*WebUI\\Port\s*=\s*(\d+)\s*$/im);
      if (m) {
        const p = parseInt(m[1], 10);
        if (p > 0 && p < 65536) return p;
      }
    }
  } catch { /* fall through */ }
  return QB_WEB_PORT;
}
function qbApiBase() { return `http://127.0.0.1:${qbWebPort()}/api/v2`; }
// opts: { method, form: 'k=v&...' } for x-www-form-urlencoded, or
// { multipart: { name, filename, type, data: Buffer } } for .torrent uploads.
function qbApi(endpoint, opts) {
  const o = opts || {};
  const ctl = new AbortController();
  const timer = setTimeout(() => { try { ctl.abort(); } catch { /* ignore */ } }, 4000);
  const init = { method: o.method || 'GET', signal: ctl.signal };
  if (o.form) {
    init.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    init.body = o.form;
  } else if (o.multipart) {
    const b = '----photonqb' + Date.now().toString(16) + Math.random().toString(16).slice(2, 8);
    const head = Buffer.from(
      `--${b}\r\nContent-Disposition: form-data; name="${o.multipart.name}"` +
      `; filename="${o.multipart.filename}"\r\nContent-Type: ${o.multipart.type}\r\n\r\n`, 'utf8');
    init.headers = { 'Content-Type': `multipart/form-data; boundary=${b}` };
    init.body = Buffer.concat([head, o.multipart.data, Buffer.from(`\r\n--${b}--\r\n`, 'utf8')]);
  }
  return fetch(qbApiBase() + endpoint, init).then((res) => {
    clearTimeout(timer);
    if (!res.ok) throw new Error(`${endpoint} -> HTTP ${res.status}`);
    const ct = String(res.headers.get('content-type') || '');
    if (ct.includes('json')) return res.json();
    return res.text();
  }, (err) => { clearTimeout(timer); throw err; });
}
async function qbIsUp() {
  try { return String(await qbApi('/app/version')).length > 0; } catch { return false; }
}
// Finished torrents belong in the user's Downloads folder, not in the
// portable profile: the default is pushed through qBittorrent's own
// /app/setPreferences (so it persists in the ini exactly the way the engine
// writes it). Applied once per engine run, before any hand-off can add.
function qbDownloadDir() { return path.join(os.homedir(), 'Downloads'); }
function qbSamePath(a, b) {
  const n = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return n(a) === n(b);
}
async function qbApplyDefaults() {
  try {
    const dir = qbDownloadDir();
    fs.mkdirSync(dir, { recursive: true });
    const pref = await qbApi('/app/preferences');
    const json = { save_path: dir };
    // Incomplete files follow the same destination when that mode is on.
    if (pref && pref.temp_path_enabled) json.temp_path = dir;
    if (!pref || !qbSamePath(pref.save_path, dir) ||
        (pref.temp_path_enabled && !qbSamePath(pref.temp_path, dir))) {
      await qbApi('/app/setPreferences', {
        method: 'POST',
        form: 'json=' + encodeURIComponent(JSON.stringify(json)),
      });
      console.log('[qb] save path ->', dir);
    }
    return true;
  } catch (err) { console.log('[qb] save path config failed:', err && err.message); return false; }
}
let qbDefaultsOk = false;
async function qbApplyDefaultsOnce() {
  if (qbDefaultsOk) return;
  if (await qbApplyDefaults()) qbDefaultsOk = true;
}
// Single in-flight start: two hand-offs landing together spawn one process.
// The GUI always starts hidden — the dropdown panel is the only UI.
let qbStartPromise = null;
async function qbEnsureRunning() {
  if (await qbIsUp()) {
    await qbApplyDefaultsOnce();
    return true;
  }
  if (qbStartPromise) return qbStartPromise;
  qbStartPromise = (async () => {
    try {
      const exe = qbittorrentPath();
      if (!exe) return false;
      // Portable mode: a profile/ folder beside the exe keeps qBittorrent's
      // config out of %APPDATA% (and out of the way of any installed copy).
      fs.mkdirSync(path.join(path.dirname(exe), 'profile'), { recursive: true });
      seedQBittorrentProfile(exe);
      qbDefaultsOk = false;
      spawn(exe, [], { detached: true, stdio: 'ignore', cwd: path.dirname(exe) }).unref();
      console.log('[qb] engine start');
      qbHideWindowSoon();
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 400));
        if (await qbIsUp()) {
          await qbApplyDefaultsOnce();
          return true;
        }
      }
      console.log('[qb] engine did not answer on :' + qbWebPort());
      return false;
    } catch (err) {
      console.log('[qb] engine start failed:', err && err.message);
      return false;
    } finally { qbStartPromise = null; }
  })();
  return qbStartPromise;
}
// Keep the GUI out of sight: the startup window state hides the first paint,
// this user32 loop catches whatever still shows up (and any later re-show).
// Photon never raises the window again — the dropdown panel is the only UI.
function qbHideWindowSoon() {
  try {
    // qBittorrent 5 keeps its GUI in several top-level windows (the real
    // window plus a frameless `_q_titlebar`), and Get-Process only reports
    // whichever one it likes — so hide every visible window of the process.
    const cs = [
      'using System;',
      'using System.Runtime.InteropServices;',
      'public class Qh {',
      '  public delegate bool EnumProc(IntPtr h, IntPtr l);',
      '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);',
      '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
      '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);',
      '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
      '  public static uint Want; public static bool Any;',
      '  public static bool Cb(IntPtr h, IntPtr l) {',
      '    uint pid; GetWindowThreadProcessId(h, out pid);',
      '    if (pid == Want && IsWindowVisible(h)) { ShowWindow(h, 0); Any = true; }',
      '    return true;',
      '  }',
      '}',
    ].join('\n');
    const loop = [
      '$cs = @\'',
      cs,
      '\'@',
      'Add-Type -TypeDefinition $cs',
      '$hidden = $false',
      '$quiet = 0',
      'for ($i = 0; $i -lt 240; $i++) {',
      '  [Qh]::Any = $false',
      '  foreach ($p in (Get-Process qbittorrent -ErrorAction SilentlyContinue)) {',
      '    [Qh]::Want = [uint32]$p.Id',
      '    [Qh]::EnumWindows([Qh+EnumProc]{ param($h,$l) [Qh]::Cb($h,$l) }, [IntPtr]::Zero) | Out-Null',
      '  }',
      '  if ([Qh]::Any) { $hidden = $true; $quiet = 0 }',
      '  elseif ($hidden) { $quiet++ }',
      '  if ($hidden -and $quiet -ge 60) { break }',
      '  Start-Sleep -Milliseconds 150',
      '}',
      'exit 0',
    ].join('\n');
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', loop], { windowsHide: true, stdio: 'ignore' }).unref();
    console.log('[qb] hide poller armed');
  } catch (err) { console.log('[qb] hide failed:', err && err.message); }
}
// Magnet/URL: x-www-form-urlencoded `urls=`; local file: multipart upload.
async function qbAddTarget(target) {
  const s = String(target || '');
  if (!s) throw new Error('empty target');
  if (/^(magnet|https?):/i.test(s)) {
    await qbApi('/torrents/add', { method: 'POST', form: 'urls=' + encodeURIComponent(s) });
    return;
  }
  const data = fs.readFileSync(s);
  await qbApi('/torrents/add', {
    method: 'POST',
    multipart: { name: 'torrents', filename: path.basename(s), type: 'application/x-bittorrent', data },
  });
}
// Only the focused toolbar hears about it: it re-opens the panel.
function qbBroadcastAdded(target) {
  try {
    const w = focusedWin();
    if (w && !w.isDestroyed()) w.webContents.send('qb:added', String(target || ''));
  } catch { /* ignore */ }
}
function openInQBittorrent(target) {
  try {
    const exe = qbittorrentPath();
    const s = String(target || '');
    if (!exe || !s) return false;
    (async () => {
      try {
        if (await qbEnsureRunning()) {
          await qbAddTarget(s);
          console.log('[qb] added via webui', s.slice(0, 140));
          qbBroadcastAdded(s);
          return;
        }
        throw new Error('engine unavailable');
      } catch (err) {
        // WebUI path unavailable: fall back to the CLI hand-off (the add
        // dialog stays usable because no hide poller runs on this path).
        console.log('[qb] webui add failed, cli fallback:', err && err.message);
        try { spawn(exe, [s], { detached: true, stdio: 'ignore', cwd: path.dirname(exe) }).unref(); } catch { /* ignore */ }
      }
    })();
    return true;
  } catch (err) { console.log('[qb] open failed:', err && err.message); return false; }
}
// file:// PDFs never get response headers (webRequest skips file:), so the
// Content-Type sniff can't see them — kick them into the download pipeline
// instead, where will-download routes PDFs to Sumatra. Magnet links hand
// straight to qBittorrent. Any other URL loads normally.
function loadUrlOrHandoff(wc, url) {
  try {
    const s = String(url || '');
    if (isMagnetUrl(s) && openInQBittorrent(s)) return;
    if (wc && s.startsWith('file:') && isPdfUrl(s) && sumatraPdfPath()) {
      console.log('[pdf] file: download', s.slice(0, 120));
      wc.downloadURL(s);
      return;
    }
  } catch { /* fall through */ }
  wc.loadURL(url).catch(() => {}); // did-fail-load renders the error page
}
// ---------------------------------------------------------------------------
// Native downloads: tracking list behind about:downloads, the toolbar
// in-flight badge and start/finish/fail toasts. History persists to
// userData/downloads.json (capped); an in-flight record at boot becomes a
// failed row ("Interrupted by restart").
// ---------------------------------------------------------------------------
const downloads = [];                 // newest first (unshift on start)
let dlSeq = 0;
let dlLoaded = false;
let dlItems = new Map();               // record id -> live DownloadItem
let dlPersistTimer = null;
let dlBcTimer = null;
const dlFile = () => path.join(app.getPath('userData'), 'downloads.json');

function dlLoad() {
  if (dlLoaded) return;
  dlLoaded = true;
  try {
    const p = dlFile();
    if (!fs.existsSync(p)) return;
    const arr = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!Array.isArray(arr)) return;
    for (const r of arr) {
      if (!r || typeof r !== 'object' || !r.id) continue;
      if (r.state === 'in_progress') { r.state = 'failed'; r.error = 'Interrupted by restart'; }
      r.speed = 0; r.lastRecv = 0; r.lastTick = 0;
      r.endedAt = Number(r.endedAt) || 0;
      try { r.exists = !!(r.savePath && fs.existsSync(r.savePath)); } catch { r.exists = false; }
      downloads.push(r);
      if (Number(r.id) > dlSeq) dlSeq = Number(r.id);
      if (r.state === 'completed') dlScheduleAutoRemove(r);
    }
    downloads.sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0));
  } catch (err) { console.log('[dl] load failed:', err && err.message); }
}

function dlPersist() {
  if (dlPersistTimer) return;
  dlPersistTimer = setTimeout(() => {
    dlPersistTimer = null;
    try {
      const slim = downloads.slice(0, 500).map((r) => {
        const { lastRecv, lastTick, ...rest } = r;
        return rest;
      });
      writeJson(dlFile(), slim);
    } catch (err) { console.log('[dl] persist failed:', err && err.message); }
  }, 400);
}

function dlSnapshot() {
  dlLoad();
  return downloads.slice(0, 500).map((r) => {
    const out = {
      id: r.id, name: r.name, url: r.url, savePath: r.savePath || '',
      state: r.state, received: Number(r.received) || 0, total: Number(r.total) || 0,
      speed: r.state === 'in_progress' ? Math.round(Number(r.speed) || 0) : 0,
      error: r.error || '', exists: !!r.exists,
      startedAt: Number(r.startedAt) || 0, endedAt: Number(r.endedAt) || 0,
    };
    // Synthetic progress (yt-dlp %, ffmpeg media-time): only when actually set.
    if (Number.isFinite(r.pct)) out.pct = Math.max(0, Math.round(r.pct));
    if (r.note) out.note = r.note;
    if (r.state === 'in_progress' && Number.isFinite(r.eta) && r.eta >= 0) out.eta = Math.round(r.eta);
    return out;
  });
}

function dlSend() {
  const count = downloads.filter(d => d.state === 'in_progress').length;
  for (const win of winState.keys()) {
    if (win.isDestroyed() || win.downloadCount === count) continue;
    win.downloadCount = count;
    win.webContents.send('dl:update', count);
  }
  let snap;
  if (dlPopup && !dlPopup.isDestroyed() && dlPopup.isVisible()) {
    dlPopup.webContents.send('dl:update', snap = dlSnapshot());
  }
  for (const [, t] of views) {
    try {
      const wc = t && t.view && t.view.webContents;
      if (wc && !wc.isDestroyed() && wc.getURL().split(/[?#]/)[0] === new URL(DOWNLOADS_URL).href) {
        wc.send('dl:update', snap ||= dlSnapshot());
      }
    } catch { /* ignore */ }
  }
}

function dlBroadcast(force) {
  if (force) { if (dlBcTimer) { clearTimeout(dlBcTimer); dlBcTimer = null; } dlSend(); return; }
  if (dlBcTimer) return;
  dlBcTimer = setTimeout(() => { dlBcTimer = null; dlSend(); }, 250);
}

// Completed rows leave the list automatically 30s after they finish unless
// the user removes them sooner — keeps the popup tidy without manual
// clearing. Only the row goes; the file stays wherever it landed. Rows
// loaded from disk get the same grace so stale completions never pile up
// across sessions, and every removal path clears its own timer first.
const DL_AUTO_REMOVE_MS = 30 * 1000;
const dlAutoTimers = new Map();   // record id -> pending auto-remove timeout
function dlAutoClearTimer(id) {
  const t = dlAutoTimers.get(id);
  if (t !== undefined) { clearTimeout(t); dlAutoTimers.delete(id); }
}
function dlScheduleAutoRemove(rec) {
  try {
    if (!rec || rec.state !== 'completed') return;
    dlAutoClearTimer(rec.id);
    dlAutoTimers.set(rec.id, setTimeout(() => {
      dlAutoTimers.delete(rec.id);
      const i = downloads.findIndex((d) => d.id === rec.id);
      if (i < 0 || downloads[i].state !== 'completed') return;
      downloads.splice(i, 1);
      dlPersist();
      dlBroadcast(true);
    }, DL_AUTO_REMOVE_MS));
  } catch { /* ignore */ }
}
function dlAutoClearAll() {
  for (const id of Array.from(dlAutoTimers.keys())) dlAutoClearTimer(id);
}

function dlNotify(title, body) {
  try {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body: String(body || '').slice(0, 160) });
    n.on('click', () => {
      try {
        const w = focusedWin() || BrowserWindow.getAllWindows()[0];
        if (!w || w.isDestroyed()) return;
        if (w.isMinimized()) w.restore();
        w.focus();
        openUrlInActiveTab(w, DOWNLOADS_URL);
      } catch { /* ignore */ }
    });
    n.show();
  } catch { /* ignore */ }
}
// ---- synthetic records: yt-dlp downloads and local ffmpeg conversions ----
// Neither rides will-download, so they open their own record and update it
// in place. Same row shape as native downloads; pct/note/eta carry progress
// when byte totals aren't knowable up front (yt-dlp reports %, ffmpeg
// reports media time), and dlSnapshot forwards them only when set.
const dlProcs = new Map();       // record id -> live child process (cancel)
const dlCancelIds = new Set();   // records the user cancelled this run
function dlStartSynthetic(opts) {
  // opts: { name, url, note, startMsg }
  dlLoad();
  const rec = {
    id: ++dlSeq,
    name: (opts && opts.name) || 'download',
    url: (opts && opts.url) || '',
    savePath: '',
    state: 'in_progress',
    received: 0, total: 0, speed: 0,
    error: '', exists: false,
    startedAt: Date.now(), endedAt: 0,
    lastRecv: 0, lastTick: 0,
    pct: 0, note: (opts && opts.note) || '', eta: -1,
  };
  downloads.unshift(rec);
  if (downloads.length > 500) downloads.length = 500;
  dlPersist();
  dlBroadcast(true);
  dlNotify((opts && opts.startMsg) || 'Download started', rec.name);
  return rec;
}
function dlFinishSynthetic(rec, opts) {
  // opts: { savePath, error, cancelled, notifyTitle, failTitle }
  try {
    if (!rec || rec.state !== 'in_progress') return;
    const cancelled = dlCancelIds.delete(rec.id) || !!(opts && opts.cancelled);
    rec.speed = 0;
    rec.endedAt = Date.now();
    rec.note = ''; rec.eta = -1;
    if (cancelled) {
      rec.state = 'cancelled'; rec.error = 'Cancelled';
    } else if (opts && opts.error) {
      rec.state = 'failed'; rec.error = String(opts.error).slice(0, 200);
    } else {
      rec.state = 'completed'; rec.error = ''; rec.pct = 100;
      rec.savePath = (opts && opts.savePath) || rec.savePath;
      try {
        if (rec.savePath) { rec.exists = fs.existsSync(rec.savePath); }
        if (rec.exists) {
          const st = fs.statSync(rec.savePath);
          rec.received = rec.total = st.size;
          rec.name = path.basename(rec.savePath);
        }
      } catch { rec.exists = false; }
      dlNotify((opts && opts.notifyTitle) || 'Download finished', rec.name);
      dlScheduleAutoRemove(rec);
    }
    if (rec.state === 'failed') dlNotify((opts && opts.failTitle) || 'Download failed', rec.name);
    dlPersist();
    dlBroadcast(true);
  } catch { /* ignore */ }
}
// "15.23MiB" / "~2.54MiB/s" / "1024" -> bytes (0 when unparseable).
function parseYtSize(s) {
  const m = String(s || '').replace(/^~/, '').match(/^([\d.]+)\s*([KMGTP]?i?B)?(?:\/s)?$/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return 0;
  const unit = (m[2] || 'B').toUpperCase();
  const mult = { B: 1, KB: 1000, KIB: 1024, MB: 1048576, MIB: 1048576, GB: 1073741824, GIB: 1073741824, TB: 1099511627776, TIB: 1099511627776 }[unit] || 1;
  return Math.round(n * mult);
}
function hookSavePath() {
  if (savePathHooked) return;
  savePathHooked = true;
  ses().on('will-download', (_e, item, wc) => {
    const source = tabForWc(wc);
    if (source) {
      source.downloads = (source.downloads || 0) + 1;
      const id = tabIdForSender(wc);
      syncTabPower(id, source);
      item.once('done', () => {
        source.downloads--;
        if (views.get(id) === source) syncTabPower(id, source);
      });
    }
    try {
      // ---- native download record: badge, about:downloads, start toast ----
      dlLoad();
      const rec = {
        id: ++dlSeq,
        name: item.getFilename() || 'download',
        url: item.getURL() || '',
        savePath: '',
        state: 'in_progress',
        received: 0, total: 0, speed: 0,
        error: '', exists: false,
        startedAt: Date.now(), endedAt: 0,
        lastRecv: 0, lastTick: 0,
      };
      downloads.unshift(rec);
      if (downloads.length > 500) downloads.length = 500;
      dlItems.set(rec.id, item);
      dlPersist();
      dlNotify('Download started', rec.name);
      item.on('updated', (_ev, st) => {
        try {
          const p = item.getSavePath();
          if (p) rec.savePath = p;
          const base = rec.savePath ? path.basename(rec.savePath) : '';
          if (base) rec.name = base;
          rec.received = item.getReceivedBytes();
          rec.total = item.getTotalBytes();
          if (st === 'progressing' && !item.isPaused()) {
            const now = Date.now();
            if (!rec.lastTick) { rec.lastTick = now; rec.lastRecv = rec.received; }
            else if (now - rec.lastTick > 300) {
              const inst = Math.max(0, rec.received - rec.lastRecv) * 1000 / (now - rec.lastTick);
              rec.speed = rec.speed ? rec.speed * 0.6 + inst * 0.4 : inst;
              rec.lastTick = now; rec.lastRecv = rec.received;
            }
            rec.state = 'in_progress';
          }
          dlBroadcast();
        } catch { /* ignore */ }
      });
      item.once('done', (_ev, st) => {
        try {
          dlItems.delete(rec.id);
          const p = item.getSavePath();
          if (p) rec.savePath = p;
          const base = rec.savePath ? path.basename(rec.savePath) : '';
          if (base) rec.name = base;
          rec.received = item.getReceivedBytes() || rec.received;
          rec.total = item.getTotalBytes() || rec.received || rec.total;
          rec.speed = 0;
          rec.endedAt = Date.now();
          if (st === 'cancelled' && !rec.savePath) {
            // Save dialog dismissed before a path existed — nothing happened.
            const i = downloads.indexOf(rec);
            if (i >= 0) downloads.splice(i, 1);
            dlPersist();
            dlBroadcast(true);
            return;
          }
          rec.state = st === 'completed' ? 'completed' : st === 'cancelled' ? 'cancelled' : 'failed';
          rec.error = st === 'interrupted' ? 'Interrupted' : st === 'cancelled' ? 'Cancelled' : '';
          try { rec.exists = rec.state === 'completed' && !!rec.savePath && fs.existsSync(rec.savePath); } catch { rec.exists = false; }
          if (rec.state === 'completed') { dlNotify('Download finished', rec.name); dlScheduleAutoRemove(rec); }
          else if (rec.state === 'failed') dlNotify('Download failed', rec.name);
          dlPersist();
          dlBroadcast(true);
        } catch { /* ignore */ }
      });
      // PDF branch: takes the download over entirely (own save path, opens
      // Sumatra, no Explorer reveal) when the reader is available.
      if (sumatraPdfPath() && isPdfDownload(item)) {
        let dest = null;
        if (pendingSavePath && item.getURL().split('#')[0] === pendingSavePath.url) {
          dest = pendingSavePath.path;
          pendingSavePath = null;
        } else dest = pdfTempPath(item.getFilename());
        item.setSavePath(dest);
        item.once('done', (_ev, state) => {
          if (state === 'completed') openInSumatra(dest);
        });
        return;
      }
      // Torrent branch: save to temp and hand the .torrent to qBittorrent
      // (no Explorer reveal — the client is the destination).
      if (qbittorrentPath() && isTorrentDownload(item)) {
        let dest = null;
        if (pendingSavePath && item.getURL().split('#')[0] === pendingSavePath.url) {
          dest = pendingSavePath.path;
          pendingSavePath = null;
        } else dest = torrentTempPath(item.getFilename());
        item.setSavePath(dest);
        item.once('done', (_ev, state) => {
          if (state === 'completed') openInQBittorrent(dest);
        });
        return;
      }
      if (pendingSavePath && item.getURL().split('#')[0] === pendingSavePath.url) {
        item.setSavePath(pendingSavePath.path);
        pendingSavePath = null;
      }
      // Completion UX lives in the tracking record above: about:downloads
      // lists the file and a toast announces it — no Explorer pop.
    } catch { /* ignore */ }
  });
}
function imageExtFromUrl(srcURL) {
  try {
    if (srcURL.startsWith('data:')) {
      const m = srcURL.match(/^data:(image\/[a-z0-9.+-]+)?;base64,/i);
      const sub = m && m[1] ? m[1].split('/')[1].toLowerCase() : 'png';
      return '.' + ({ jpeg: 'jpg', 'svg+xml': 'svg' }[sub] || sub.replace(/[^a-z0-9]/g, '') || 'png');
    }
    const base = path.basename(new URL(srcURL).pathname);
    const m = base.match(/\.(jpe?g|png|webp|gif|bmp|avif|svg|ico)$/i);
    if (m) return m[1].toLowerCase() === 'jpeg' ? '.jpg' : '.' + m[1].toLowerCase();
  } catch { /* fall through */ }
  return '.jpg';
}
async function saveImageAs(srcURL, win) {
  try {
    if (!/^https?:/.test(srcURL) && !srcURL.startsWith('data:')) {
      new Notification({ title: 'Photon Browser', body: 'That image type cannot be saved.' }).show();
      return;
    }
    let name = 'image' + imageExtFromUrl(srcURL);
    if (/^https?:/.test(srcURL)) {
      try {
        const base = path.basename(new URL(srcURL).pathname).split('?')[0];
        if (base && base.includes('.')) name = base;
      } catch { /* keep default */ }
    }
    const res = await dialog.showSaveDialog(win || focusedWin(), {
      title: 'Save image as',
      defaultPath: path.join(os.homedir(), 'Pictures', name),
    });
    if (res.canceled || !res.filePath) return;
    if (srcURL.startsWith('data:')) {
      const b64 = srcURL.split(',').slice(1).join(',');
      fs.writeFileSync(res.filePath, Buffer.from(b64, 'base64'));
      shell.showItemInFolder(res.filePath);
      return;
    }
    pendingSavePath = { url: srcURL.split('#')[0], path: res.filePath };
    ses().downloadURL(srcURL);
  } catch (err) {
    new Notification({ title: 'Photon Browser', body: 'Save failed: ' + String((err && err.message) || err).slice(0, 160) }).show();
  }
}
async function setImageAsBackground(srcURL, pageUrl) {
  try {
    if (!/^https?:/.test(srcURL)) {
      new Notification({ title: 'Photon Browser', body: 'Only web images can be set as background.' }).show();
      return;
    }
    new Notification({ title: 'Photon Browser', body: 'Downloading wallpaper…' }).show();
    const tmp = path.join(app.getPath('temp'), 'photon-wallpaper' + imageExtFromUrl(srcURL));
    await downloadFile(srcURL, tmp, {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0 Safari/537.36',
      ...(pageUrl && /^https?:/.test(pageUrl) ? { Referer: pageUrl } : {}),
    });
    await new Promise((resolve, reject) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-Command',
        `Set-ItemProperty -Path 'HKCU:\\Control Panel\\Desktop' -Name Wallpaper -Value '${tmp}';` +
        ` Set-ItemProperty -Path 'HKCU:\\Control Panel\\Desktop' -Name WallpaperStyle -Value '10';` +
        ` rundll32.exe user32.dll,UpdatePerUserSystemParameters`,
      ], { windowsHide: true });
      p.on('close', (c) => (c === 0 ? resolve() : reject(new Error('wallpaper exit ' + c))));
      p.on('error', reject);
    });
    new Notification({ title: 'Photon Browser', body: 'Desktop background updated.' }).show();
  } catch (err) {
    new Notification({ title: 'Photon Browser', body: 'Background failed: ' + String((err && err.message) || err).slice(0, 160) }).show();
  }
}

// ---------------------------------------------------------------------------
// 3c. Pandora header shim (Anesidora MV3 rule parity): tuner.pandora.com
// requests go out with libcurl UA and NO Origin/Referer — Electron has no
// declarativeNetRequest, and Pandora rejects extension-Origin API calls.
// Different webRequest event than Ghostery's: no conflict.
// ---------------------------------------------------------------------------
function applyPandoraHeaderShim() {
  try {
    ses().webRequest.onBeforeSendHeaders(
      { urls: ['*://tuner.pandora.com/*'] },
      (details, callback) => {
        const headers = details.requestHeaders || {};
        headers['User-Agent'] = 'libcurl';
        for (const k of Object.keys(headers)) {
          const lk = k.toLowerCase();
          if (lk === 'origin' || lk === 'referer') delete headers[k];
        }
        callback({ requestHeaders: headers });
      }
    );
    console.log('[compat] Pandora header shim armed (libcurl UA, stripped Origin/Referer)');
  } catch (err) {
    console.warn('[compat] Pandora shim failed:', err && err.message);
  }
}

// ---------------------------------------------------------------------------
// 3c. Outgoing header shims, SINGLE onBeforeSendHeaders listener (multiple
// listeners chain unreliably, so all rules live here), applied to every URL:
//  - tuner.pandora.com: libcurl UA, no Origin/Referer (Anesidora parity).
//  - YouTube/Netflix hosts: desktop Chrome UA (embeds fail with Error 153
//    under the stock Electron UA; Netflix blocks Electron tokens).
//  - ALL other https requests: branded Chrome UA-CH (sec-ch-ua*). Electron
//    omits sec-ch-ua entirely on main-frame navigations and ships an
//    unbranded Chromium list on fetches; both diverge from real Chrome and
//    trip risk engines (Pandora login). Values match the JS-side
//    navigator.userAgentData patch in createTab().
// ---------------------------------------------------------------------------
function chromeUA() {
  const v = CHROME_SPOOF_UA;
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`;
}
// Chrome derives the GREASE brand from the major version (user_agent_utils.cc):
// punctuation from chars[major % 11] / chars[(major + 1) % 11], version from
// [8, 99, 24][major % 3], and the entry order from a 6-entry permutation
// table[major % 6]. Chrome 152 therefore sends
//   "Chromium";v="152", "Not?A_Brand";v="24", "Google Chrome";v="152"
// while our earlier hardcoded "Not A(Brand";v="99" last is Chrome 154's
// choice — a grease mismatch Google's sign-in risk engine can see.
const CH_GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const CH_GREASE_VERSIONS = ['8', '99', '24'];
const CH_BRAND_ORDER = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [2, 0, 1], [1, 2, 0], [2, 1, 0]];
function chromeBrandList(full) {
  const v = CHROME_SPOOF_FULL;
  const major = parseInt(v.split('.')[0], 10) || 155;
  const grease = 'Not' + CH_GREASE_CHARS[major % 11] + 'A' + CH_GREASE_CHARS[(major + 1) % 11] + 'Brand';
  const bv = full ? v : String(major);
  const base = [
    { brand: grease, version: CH_GREASE_VERSIONS[major % 3] + (full ? '.0.0.0' : '') },
    { brand: 'Chromium', version: bv },
    { brand: 'Google Chrome', version: bv },
  ];
  const p = CH_BRAND_ORDER[major % 6];
  return [base[p[0]], base[p[1]], base[p[2]]];
}
function chromeBrandHeader(full) {
  return chromeBrandList(full).map((b) => '"' + b.brand + '";v="' + b.version + '"').join(', ');
}
const CHROME_UA_HOST_RE = /(^|\.)(youtube\.com|youtu\.be|ytimg\.com|googlevideo\.com|netflix\.com|nflxvideo\.net|nflxso\.net|nflxso\.com|nflxext\.com|nflximg\.net|nflximg\.com|netflix\.net)$/;
// ---------------------------------------------------------------------------
// High-entropy client hints (UA-CH). Electron's network stack only ever emits
// the low-entropy trio (sec-ch-ua / -mobile / -platform), even after a site
// opts in with Accept-CH — so Google sees a browser that can never deliver
// arch/bitness/platform-version/full-version-list and refuses sign-in with
// "This browser or app may not be secure". Real Chrome answers those hints,
// so we do too: only for hosts that asked, and with values read from a real
// renderer so the headers always agree with navigator.userAgentData (which
// Google cross-checks from script).
// ---------------------------------------------------------------------------
let CH_VALUES = null;          // getHighEntropyValues() snapshot from a renderer
const CH_ACCEPTED = new Map(); // host -> Set(hint css names) learned from Accept-CH
const VIEWPORT_WC = new Map(); // webContentsId -> content width (for Sec-CH-Viewport-Width)
function primeClientHintValues(wc) {
  if (CH_VALUES || !wc || typeof wc.executeJavaScript !== 'function') return;
  try {
    wc.executeJavaScript(
      `navigator.userAgentData.getHighEntropyValues(
        ['architecture','bitness','formFactors','fullVersionList','model','platform','platformVersion','uaFullVersion','wow64']
      ).then(v => ({ architecture: v.architecture, bitness: v.bitness, formFactors: v.formFactors,
        fullVersionList: v.fullVersionList, model: v.model, platform: v.platform,
        platformVersion: v.platformVersion, uaFullVersion: v.uaFullVersion, wow64: v.wow64,
        deviceMemory: navigator.deviceMemory || null, devicePixelRatio: devicePixelRatio || null }))`,
      true
    ).then((v) => {
      if (!v || !v.platformVersion) {
        console.warn('[ch] UA-CH prime incomplete — will retry on next tab load');
        return;
      }
      if (!(Array.isArray(v.fullVersionList) && v.fullVersionList.some((b) => b.brand === 'Google Chrome'))) {
        // Unpatched renderer (toolbar / first paint before the UA-CH script
        // landed): platform/arch values are OS-derived and real, only the
        // brand fields must be mirrored to match the createTab UA-CH patch
        // that every page actually sees.
        const cv = CHROME_SPOOF_FULL;
        v.fullVersionList = chromeBrandList(true);
        v.uaFullVersion = cv;
      }
      CH_VALUES = v;
      console.log('[ch] UA-CH high-entropy values primed (platformVersion ' + v.platformVersion + ', arch ' + v.architecture + ')');
    }).catch((e) => console.warn('[ch] UA-CH prime failed:', e && e.message));
  } catch (err) { console.warn('[ch] UA-CH prime threw:', err && err.message); }
}
function noteAcceptCh(host, value) {
  try {
    const wanted = new Set();
    for (const part of String(value || '').split(',')) {
      const n = part.trim().toLowerCase();
      if (n) wanted.add(n);
    }
    if (!wanted.size) return;
    const prev = CH_ACCEPTED.get(host);
    if (prev) { for (const w of wanted) prev.add(w); } else { CH_ACCEPTED.set(host, wanted); }
  } catch { /* ignore */ }
}
function applyHeaderShims() {
  try {
    // Remember which high-entropy hints each host asked for (Accept-CH).
    ses().webRequest.onHeadersReceived(
      { urls: ['<all_urls>'] },
      (details, callback) => {
        try {
          // Main-frame PDF: swap the mime so Chromium downloads the response
          // instead of handing it to the built-in viewer; will-download then
          // gives the file to SumatraPDF (see hookSavePath).
          if (details.resourceType === 'mainFrame' && sumatraPdfPath()) {
            const rh = details.responseHeaders || {};
            for (const k of Object.keys(rh)) {
              if (k.toLowerCase() === 'content-type') {
                const vals = Array.isArray(rh[k]) ? rh[k] : [rh[k]];
                if (vals.some((v) => String(v).toLowerCase().includes('pdf'))) {
                  rh[k] = ['application/octet-stream'];
                  notePdfUrl(details.url);
                  console.log('[pdf] forcing download:', String(details.url).slice(0, 120));
                }
              }
            }
          }
        } catch { /* ignore */ }
        try {
          const u = new URL(details.url);
          if (/^https?:$/.test(u.protocol)) {
            const rh = details.responseHeaders || {};
            for (const k of Object.keys(rh)) {
              if (k.toLowerCase() === 'accept-ch') {
                const vals = Array.isArray(rh[k]) ? rh[k] : [rh[k]];
                for (const v of vals) noteAcceptCh(u.hostname.toLowerCase(), v);
              }
            }
          }
        } catch { /* ignore */ }
        callback({ responseHeaders: details.responseHeaders });
      }
    );
    console.log('[compat] Accept-CH listener armed');
    ses().webRequest.onBeforeSendHeaders(
      { urls: ['<all_urls>'] },
      (details, callback) => {
        const headers = details.requestHeaders || {};
        try {
          const u = new URL(details.url);
          if (!/^https?:$/.test(u.protocol)) return callback({ requestHeaders: headers });
          const host = u.hostname;
          if (host === 'tuner.pandora.com') {
            headers['User-Agent'] = 'libcurl';
            for (const k of Object.keys(headers)) {
              const lk = k.toLowerCase();
              if (lk === 'origin' || lk === 'referer') delete headers[k];
            }
          } else {
            if (CHROME_UA_HOST_RE.test(host)) headers['User-Agent'] = chromeUA();
            const findKey = (name) => Object.keys(headers).find((k) => k.toLowerCase() === name);
            const setH = (name, val) => {
              const k = findKey(name);
              if (k) headers[k] = val; else headers[name] = val;
            };
            const ensureH = (name, val) => {
              const k = findKey(name);
              if (k) headers[k] = val;
            };
            // Exact Chrome GREASE brand + entry order for this Chromium major.
            setH('sec-ch-ua', chromeBrandHeader(false));
            setH('sec-ch-ua-mobile', '?0');
            setH('sec-ch-ua-platform', '"Windows"');
            ensureH('sec-ch-ua-full-version-list', chromeBrandHeader(true));
            // Real Chrome sends "en-US,en;q=0.9"; Electron's default "en-US"
            // alone is a fingerprint mismatch on sites that compare.
            ensureH('accept-language', 'en-US,en;q=0.9');
            // High-entropy UA-CH answers — only for hosts that opted in via
            // Accept-CH, and only with values taken from a real renderer so
            // the headers match what navigator.userAgentData reports.
            const accepted = CH_ACCEPTED.get(host);
            if (accepted && CH_VALUES) {
              const cv = CH_VALUES;
              const put = (name, val) => { if (accepted.has(name)) setH(name, val); };
              put('sec-ch-ua-arch', '"' + (cv.architecture || 'x86') + '"');
              put('sec-ch-ua-bitness', '"' + (cv.bitness || '64') + '"');
              put('sec-ch-ua-model', '"' + (cv.model || '') + '"');
              put('sec-ch-ua-platform-version', '"' + (cv.platformVersion || '10.0.0') + '"');
              put('sec-ch-ua-form-factors', '"' + ((Array.isArray(cv.formFactors) && cv.formFactors.join('","')) || 'Desktop') + '"');
              put('sec-ch-ua-full-version-list', chromeBrandHeader(true));
              put('sec-ch-ua-full-version', '"' + (cv.uaFullVersion || '') + '"');
              put('sec-ch-ua-wow64', cv.wow64 ? '?1' : '?0');
              // Page-level hints Google also asks for: viewport from this
              // view's layout, dpr/memory from the same renderer snapshot.
              if (accepted.has('sec-ch-viewport-width')) {
                const vw = VIEWPORT_WC.get(details.webContentsId);
                if (vw) setH('sec-ch-viewport-width', String(vw));
              }
              if (accepted.has('sec-ch-dpr') && cv.devicePixelRatio) setH('sec-ch-dpr', String(cv.devicePixelRatio));
              if (accepted.has('device-memory') && cv.deviceMemory) setH('device-memory', String(cv.deviceMemory));
            }
            // Chrome leads with the sec-ch-ua trio; Electron appends our
            // injected hints just before `priority` instead. Header order is
            // preserved over h2 and is itself a fingerprint.
            const lead = ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'];
            const ordered = {};
            for (const n of lead) {
              const k = findKey(n);
              if (k) ordered[k] = headers[k];
            }
            for (const k of Object.keys(headers)) {
              if (lead.indexOf(k.toLowerCase()) === -1) ordered[k] = headers[k];
            }
            for (const k of Object.keys(headers)) delete headers[k];
            for (const k of Object.keys(ordered)) headers[k] = ordered[k];
          }
        } catch { /* malformed URL — send headers untouched */ }
        callback({ requestHeaders: headers });
      }
    );
    console.log('[compat] header shims armed (pandora libcurl + Chrome-UA/UA-CH everywhere)');
  } catch (err) {
    console.warn('[compat] header shims failed:', err && err.message);
  }
}

// Static CSS hiding for YouTube's ad CARDS (feed, search, masthead,
// sidebar companion). Pure CSS — no scripts, no observers, no crash risk.
// Feed/search/masthead ad slots. In-stream (pre-roll/mid-roll) video ads are
// hidden by the ad-state rules appended below, while renderer/adblock-dom.js
// clicks Skip / fast-forwards the ad itself. SponsorBlock skips in-video
// segments separately.
const YT_AD_CSS = [
  'ytd-ad-slot-renderer',
  'ytd-promoted-video-renderer',
  'ytd-display-ad-renderer',
  'ytd-promoted-sparkles-web-renderer',
  'ytd-banner-promo-renderer',
  'ytd-statement-banner-renderer',
  'ytd-companion-slot-renderer',
  'ytd-video-masthead-ad-v3-renderer',
  'ytd-video-masthead-ad-primary-video-renderer',
  '#masthead-ad',
  '.ytd-mealbar-promo-renderer',
  '#player-ads',
  'ytd-player-legacy-desktop-watch-ads-renderer',
  // Empty wrappers that would otherwise leave a dark hole in the layout.
  // (Descendant :has — YouTube nests ad slots at varying depths.)
  'ytd-rich-item-renderer:has(ytd-ad-slot-renderer)',
  'ytd-rich-item-renderer:has(ytd-display-ad-renderer)',
  'ytd-rich-item-renderer:has(ytd-promoted-video-renderer)',
  'ytd-rich-section-renderer:has(ytd-ad-slot-renderer)',
  'ytd-rich-section-renderer:has(ytd-statement-banner-renderer)',
  'ytd-video-renderer:has(ytd-promoted-video-renderer)',
  'ytd-compact-video-renderer:has(ytd-promoted-video-renderer)',
  'ytd-item-section-renderer:has(> ytd-ad-slot-renderer)',
  'ytd-reel-shelf-renderer:has(ytd-ad-slot-renderer)',
].join(',') + '{display:none !important;}' +
  // In-stream ad state: adblock-dom.js marks the player with [data-ph-ad]
  // only while it is actively handling an ad (time-bounded fail-safe), so
  // the ad video/chrome is hidden during the ad and can never stay hidden
  // if YouTube's own ad state misbehaves.
  '.html5-video-player[data-ph-ad] video{opacity:0 !important;}' +
  '.html5-video-player[data-ph-ad] .ytp-ad-player-overlay,.html5-video-player[data-ph-ad] .ytp-ad-preview-container,.html5-video-player[data-ph-ad] .ytp-ad-preview-text,.html5-video-player[data-ph-ad] .ytp-ad-text,.html5-video-player[data-ph-ad] .ytp-ad-text-overlay{display:none !important;}';

// Homebrew DOM ad-skipper source (page-context injection, see dom-ready).
let SKIPPER_SRC = '';
try {
  SKIPPER_SRC = fs.readFileSync(path.join(__dirname, 'renderer', 'adblock-dom.js'), 'utf8');
} catch { /* pages simply get no skipper */ }

// Facebook promoted-content hider source (page-context injection in the
// dom-ready facebook.com branch; also armed for facebook.com subframes in
// armFrameInject, which runs on frame navigation events).
let FB_AD_SRC = '';
try {
  FB_AD_SRC = fs.readFileSync(path.join(__dirname, 'renderer', 'adblock-fb.js'), 'utf8');
} catch { /* pages simply get no hider */ }

// Per-site permissions: everything stays allowed by default (previous
// blanket behavior, so no site breaks), but each origin's grants are
// recorded and the panel (pages/site-perm.html, opened from the address-bar
// pin button) can block a capability — both the request and the check
// handler honor that, and re-allowing flips it back. Grants update the
// per-origin "last access" stamp the panel displays.
const SITE_PERM_FEATURES = ['geolocation', 'media', 'notifications', 'adblock'];
const { createLocationManager, webOrigin } = require('./browser/location-manager');
let locationControls;
function locationChanged(origin) {
  for (const t of views.values()) {
    const wc = t.view?.webContents;
    if (!wc || wc.isDestroyed() || (origin && webOrigin(wc.getURL()) !== origin)) continue;
    if (origin) locationControls.forget(wc);
    if (t.locationStatus) {
      t.locationStatus = locationControls.check(wc, webOrigin(wc.getURL())) ? 'granted' : 'blocked';
      sendTabs(t.win);
    }
  }
}
async function askLocation(wc, origin, remember) {
  const choices = remember ? ['once', 'allow', 'block'] : ['once', 'block'];
  const labels = { once: 'Allow once', allow: 'Always allow', block: 'Block' };
  const { response } = await dialog.showMessageBox(tabForWc(wc).win, {
    type: 'question', title: 'Photon · Location', message: `Share your current location with ${origin}?`,
    detail: 'This site may receive your precise device location. Allow once lasts until you reload or leave this page.' +
      (remember ? ' Always allow and Block are saved for this site.' : ' Remembering permissions is off.'),
    buttons: choices.map(c => labels[c]), defaultId: choices.length - 1, cancelId: choices.length - 1,
  });
  return choices[response] || 'block';
}
function isGeoPermission(permission) {
  return permission === 'geolocation' || permission === 'geolocation-approximate';
}
// These two local UI actions use Chromium's device provider. Keep them out of
// website permissions: no remembered grant, background request or subframe.
const toolLocationPrompts = new WeakSet();
async function requestToolLocation(wc, details) {
  if (!locationControls.enabled() || !details.isMainFrame || toolLocationPrompts.has(wc)) return false;
  const url = new URL(wc.getURL());
  if (details.requestingUrl !== url.href) return false;
  const ext = ses().extensions.getExtension(url.hostname);
  if (!ext?.path) return false;
  const base = path.join(app.getPath('userData'), 'Extensions');
  const dir = path.normalize(ext.path);
  const weather = dir === path.join(base, 'live-start-page') &&
    ['/pages/newtab/newtab.html', '/pages/options/settings.html'].includes(url.pathname);
  const calculator = dir === path.join(base, 'universal-calculator') && url.pathname === '/popup.html';
  if (!weather && !calculator) return false;
  const tab = tabForWc(wc);
  const parent = weather ? tab?.win : musicPopup;
  const frame = wc.mainFrame;
  const active = () => locationControls.enabled() && !wc.isDestroyed() && wc.mainFrame === frame &&
    wc.getURL() === url.href && parent && !parent.isDestroyed() && parent.isVisible() &&
    (weather ? views.get(activeIdOf(parent)) === tab : parent === musicPopup && parent.webContents === wc);
  if (!active()) return false;
  toolLocationPrompts.add(wc);
  try {
    const clicked = await wc.executeJavaScriptInIsolatedWorld(990, [{code: 'navigator.userActivation.isActive'}]);
    if (!clicked || !active()) return false;
    const {response} = await dialog.showMessageBox(parent, {
      type: 'question', title: 'Photon · Location',
      message: `Share your current location with ${weather ? 'Weather' : 'Universal Calculator'}?`,
      detail: weather
        ? 'Open-Meteo receives your location. Weather saves the forecast area for updates. A new device reading requires another click.'
        : 'The calculator sends your coordinates to OpenStreetMap to find your local sales tax rate.',
      buttons: ['Allow once', 'Block'], defaultId: 1, cancelId: 1,
    });
    return response === 0 && active();
  } finally {
    toolLocationPrompts.delete(wc);
  }
}
async function requestLocation(wc, details) {
  if (!wc || wc.isDestroyed()) return false;
  if (wc.getURL().startsWith('chrome-extension://')) return requestToolLocation(wc, details);
  if (isSettingsUrl(wc.getURL())) return locationControls.enabled() && details.isMainFrame &&
    isSettingsUrl(details.requestingUrl);
  const origin = webOrigin(details.requestingUrl);
  const tab = tabForWc(wc);
  if (!tab || !origin || origin !== webOrigin(wc.getURL())) return false;
  const frame = wc.mainFrame;
  const finish = locationAttempt(origin, 'windows');
  const active = () => views.get(activeIdOf(tab.win)) === tab && !tab.win.isDestroyed() &&
    !wc.isDestroyed() && wc.mainFrame === frame;
  tab.locationStatus = 'pending';
  sendTabs(tab.win);
  const granted = await locationControls.request(wc, origin, active).catch(() => false);
  if (wc.isDestroyed() || wc.mainFrame !== frame || webOrigin(wc.getURL()) !== origin) {
    finish('cancelled');
    return false;
  }
  tab.locationStatus = granted ? 'granted' : 'blocked';
  finish(tab.locationStatus);
  sendTabs(tab.win);
  return granted;
}
// Session-only diagnostics. A Chromium permission grant doesn't confirm a fix.
const geoActivity = new Map();
function locationAttempt(origin, provider) {
  if (!origin || !/^https?:\/\//.test(origin)) return () => {};
  const entries = geoActivity.get(origin) || {};
  const event = { time: Date.now(), result: 'pending' };
  entries[provider] = event;
  geoActivity.delete(origin);
  geoActivity.set(origin, entries);
  if (geoActivity.size > 200) geoActivity.delete(geoActivity.keys().next().value);
  return result => { event.result = result; };
}
function panelPermissions(origin, win) {
  const perms = sitePermsLoad()[origin] || {};
  const activity = geoActivity.get(origin);
  const wc = views.get(activeIdOf(win))?.view?.webContents;
  return { ...perms, geolocation: { state: locationControls.state(wc, origin), activity,
    remember: locationControls.remember() } };
}
function permissionWindow(event) {
  return event.sender === permPopup?.webContents ? permPopup.__anchor?.win : BrowserWindow.fromWebContents(event.sender);
}
let sitePermsCache = null;
let sitePermsSaveTimer = null;
function sitePermsFile() {
  return path.join(app.getPath('userData'), 'site-permissions.json');
}
function sitePermsLoad() {
  if (sitePermsCache) return sitePermsCache;
  try { sitePermsCache = JSON.parse(fs.readFileSync(sitePermsFile(), 'utf8')); } catch { sitePermsCache = null; }
  if (!sitePermsCache || typeof sitePermsCache !== 'object') sitePermsCache = {};
  return sitePermsCache;
}
function sitePermsPersist() {
  try {
    if (sitePermsSaveTimer) return;
    sitePermsSaveTimer = setTimeout(() => {
      sitePermsSaveTimer = null;
      try { writeJson(sitePermsFile(), sitePermsCache || {}); } catch { /* ignore */ }
    }, 250);
  } catch { /* ignore */ }
}
// Handler signatures drifted across Electron versions (details.requestingUrl
// vs requestingOrigin vs plain args), so scan for a URL-shaped value instead
// of unpacking fixed positions; wc.getURL() is the fallback.
function permOriginOf(args) {
  const fromUrl = (u) => {
    if (typeof u !== 'string' || !/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) return '';
    try { return new URL(u).origin; } catch { return ''; }
  };
  for (const a of args) {
    if (typeof a === 'string') { const o = fromUrl(a); if (o) return o; continue; }
    if (a && typeof a === 'object') {
      const o = fromUrl(a.requestingUrl) || fromUrl(a.url) || fromUrl(a.origin);
      if (o) return o;
    }
  }
  try {
    const wc = args[0];
    const u = wc && typeof wc.getURL === 'function' ? wc.getURL() : '';
    return u ? fromUrl(u) : '';
  } catch { return ''; }
}
function permFeatureOf(permission) {
  if (SITE_PERM_FEATURES.includes(permission)) return permission;
  return null; // fullscreen, clipboard, keyboard-lock… keep the blanket allow
}
function permStateOf(origin, feature) {
  const o = sitePermsLoad()[origin];
  const e = o && o[feature];
  return (e && e.state === 'block') ? 'block' : 'allow';
}
function permTouch(origin, feature) {
  if (!origin || !feature) return;
  try {
    const all = sitePermsLoad();
    const o = (all[origin] = all[origin] || {});
    const e = (o[feature] = o[feature] || { state: 'allow' });
    if (e.state !== 'block') e.state = 'allow'; // a grant is a grant
    e.last = Date.now();
    sitePermsPersist();
  } catch { /* ignore */ }
}
function setupSitePermissions() {
  locationControls = createLocationManager({
    dir: path.join(app.getPath('userData'), 'location'), storage: safeStorage,
    legacy: sitePermsLoad(), prompt: askLocation, changed: locationChanged,
  });
  try {
    ses().setPermissionRequestHandler((wc, permission, callback, details) => {
      if (isGeoPermission(permission)) {
        requestLocation(wc, details).then(callback, () => callback(false));
        return;
      }
      const feature = permFeatureOf(permission);
      if (!feature && permission !== 'display-capture') { callback(true); return; }
      const origin = permOriginOf([wc, details]);
      const blocked = permStateOf(origin, feature) === 'block';
      if (blocked) { callback(false); return; }
      if (permission === 'media' || permission === 'display-capture') {
        const tab = tabForWc(wc);
        if (tab) {
          tab.capture = true;
          syncTabPower(tabIdForSender(wc), tab);
        }
      }
      if (feature) permTouch(origin, feature); // actual use → refresh "last access"
      callback(true);
    });
    if (ses().setPermissionCheckHandler) {
      ses().setPermissionCheckHandler((wc, permission, ...rest) => {
        if (isGeoPermission(permission)) {
          if (!wc || wc.isDestroyed()) return false;
          const [origin, details] = rest;
          if (isSettingsUrl(wc.getURL())) return locationControls.enabled() && details?.isMainFrame === true;
          return !!tabForWc(wc) && locationControls.check(wc, webOrigin(origin || details?.requestingUrl));
        }
        const feature = permFeatureOf(permission);
        if (!feature) return true;
        return permStateOf(permOriginOf([wc, ...rest]), feature) !== 'block';
      });
    }
    console.log('[compat] site permissions installed; location requires consent');
  } catch (err) {
    console.warn('[compat] permission handler setup failed:', err && err.message);
  }
}
// Visited-page history behind the omnibox dropdown: recent rows on focus,
// substring/prefix matches while typing, deduped by URL with the newest
// visit first, capped and flushed on a short debounce.
const HIST_FILE = path.join(app.getPath('userData'), 'history.json');
let histRows = null;
let histSaveTimer = null;
function histLoad() {
  if (histRows === null) {
    try { histRows = JSON.parse(fs.readFileSync(HIST_FILE, 'utf8')); } catch { histRows = []; }
    if (!Array.isArray(histRows)) histRows = [];
  }
  return histRows;
}
function histPersist() {
  if (histSaveTimer) return;
  histSaveTimer = setTimeout(() => {
    histSaveTimer = null;
    try { writeJson(HIST_FILE, histRows.slice(0, 5000)); } catch { /* ignore */ }
  }, 400);
}
function histVisit(url, title) {
  try {
    const u = String(url || '');
    if (!/^https?:\/\//i.test(u)) return; // file:/about:/chrome: stay out of history
    const rows = histLoad();
    const prev = rows.findIndex((r) => r.u === u);
    const row = prev >= 0 ? rows.splice(prev, 1)[0] : { u, t: '', ts: 0 };
    row.ts = Date.now();
    if (title) row.t = String(title).slice(0, 300);
    rows.unshift(row);
    if (rows.length > 5000) rows.length = 5000;
    histPersist();
  } catch { /* ignore */ }
}
const { searchHistory } = require('./browser/history');
function histQuery(q, limit) { return searchHistory(histLoad(), q, limit); }
ipcMain.handle('history:query', (_e, q, limit) => ({ ok: true, items: histQuery(q, limit) }));
// Google omnibox suggestions fetched from main (no CORS, page never sees
// the request); any failure just means fewer dropdown rows.
const suggestionRequests = new WeakMap();
ipcMain.handle('omni:suggest', async (e, q) => {
  const s = String(q || '').trim();
  suggestionRequests.get(e.sender)?.abort();
  if (!s || !prefs.value.suggestions) return [];
  const request = new AbortController();
  suggestionRequests.set(e.sender, request);
  const timeout = setTimeout(() => request.abort(), 2500);
  try {
    const r = await fetch('https://suggestqueries.google.com/complete/search?client=firefox&hl=en&q=' + encodeURIComponent(s), {
      headers: { 'Accept-Language': 'en-US,en' },
      signal: request.signal,
    });
    const j = await r.json();
    if (Array.isArray(j) && Array.isArray(j[1])) return j[1].filter((x) => typeof x === 'string' && x).slice(0, 6);
  } catch { /* offline/blocked/slow → no search suggestions */ }
  finally {
    clearTimeout(timeout);
    if (suggestionRequests.get(e.sender) === request) suggestionRequests.delete(e.sender);
  }
  return [];
});
// Padlock "Block ads & trackers" toggle: true when Ghostery blocking is
// turned OFF for the site this request belongs to. A stored entry matches
// its own host and every subdomain (luckylandcasino.com covers
// play.luckylandcasino.com). The site is identified by the initiator first
// (correct for cross-origin subresources), then by the tab's URL, then by
// the request URL itself (top-level navigations).
function adblockOffForHost(host) {
  if (!host) return false;
  try {
    const all = sitePermsLoad();
    for (const origin of Object.keys(all)) {
      const entry = all[origin] && all[origin].adblock;
      if (!entry || entry.state !== 'block') continue;
      let eh = '';
      try { eh = new URL(origin).hostname; } catch { continue; }
      if (!eh) continue;
      if (host === eh || host.endsWith('.' + eh)) return true;
    }
  } catch { /* ignore */ }
  return false;
}
function siteAdblockDisabled(details) {
  let host = '';
  try {
    const init = details.initiator || details.originUrl || details.documentUrl;
    if (typeof init === 'string' && init && init !== 'null' && /^[a-z][a-z0-9+.-]*:/i.test(init)) {
      host = new URL(init).hostname;
    }
    if (!host && details.webContentsId) {
      for (const t of views.values()) {
        try {
          const wc = t.view && t.view.webContents;
          if (wc && !wc.isDestroyed() && wc.id === details.webContentsId) { host = new URL(wc.getURL()).hostname; break; }
        } catch { /* next tab */ }
      }
    }
    if (!host && details.url) host = new URL(details.url).hostname;
  } catch { return false; }
  return adblockOffForHost(host);
}
// Voice search: Windows offline transcription (no cloud, no API key).
// Primary engine is Vosk (accurate); System.Speech/SAPI is the fallback
// when python/vosk/model is missing. Audio never leaves the box.
let voiceChild = null;
// The listener script in dev (__dirname/scripts) or packaged resources
// (extraResources voice-script/ — python can't read inside app.asar).
function voiceScript(name) {
  const dev = path.join(__dirname, 'scripts', name);
  if (fs.existsSync(dev)) return dev;
  const prod = path.join(process.resourcesPath, 'voice-script', name);
  if (fs.existsSync(prod)) return prod;
  return dev;
}
function voiceModelDir() {
  return path.join(app.getPath('userData'), 'voice-model', 'vosk-model-small-en-us-0.15');
}
function voiceModelReady() {
  return fs.existsSync(path.join(voiceModelDir(), 'conf', 'model.conf'));
}
// Run a helper process, capturing stdout. Never throws.
function execFile(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    let child = null;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch { resolve({ ok: false }); return; }
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      resolve({ ok: false, timeout: true });
    }, timeoutMs || 30000);
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', () => {});
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, out }); });
  });
}
// Locate python, install vosk on demand, fetch the small English model
// on first use (~40MB, same on-demand pattern as yt-dlp/ffmpeg).
async function ensureVosk() {
  const cands = [['python', []], ['py', ['-3']]];
  let py = null;
  for (const [cmd, pre] of cands) {
    const r = await execFile(cmd, [...pre, '--version'], 15000);
    if (r.ok) { py = { cmd, pre }; break; }
  }
  if (!py) throw new Error('no python');
  let r = await execFile(py.cmd, [...py.pre, '-c', 'import vosk, sounddevice, numpy'], 30000);
  if (!r.ok) {
    r = await execFile(py.cmd, [...py.pre, '-m', 'pip', 'install', 'vosk', 'numpy'], 300000);
    if (!r.ok) throw new Error('pip install failed');
  }
  if (!voiceModelReady()) {
    const dest = path.join(app.getPath('userData'), 'voice-model');
    fs.mkdirSync(dest, { recursive: true });
    const zip = path.join(dest, 'model.zip');
    await downloadFile('https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip', zip);
    await new Promise((resolve, reject) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-Command',
        `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`,
      ], { windowsHide: true });
      p.on('close', (c) => (c === 0 ? resolve() : reject(new Error('extract exit ' + c))));
      p.on('error', reject);
    });
    try { fs.rmSync(zip, { force: true }); } catch { /* ignore */ }
    if (!voiceModelReady()) throw new Error('model download failed');
  }
  return { ...py, model: voiceModelDir() };
}
function voiceDebugWav() {
  return path.join(app.getPath('temp'), 'photon-voice-last.wav');
}
function whisperModelsDir() {
  return path.join(app.getPath('userData'), 'voice-model');
}
function whisperModelReady() {
  try {
    return fs.readdirSync(whisperModelsDir()).some((f) => /base.*en.*\.bin$/i.test(f));
  } catch { return false; }
}
// Whisper base.en via pywhispercpp (strongest practical single-word
// accuracy while staying fully offline). Model auto-downloads on first
// use (~145MB, one time).
// Voice session state for the two-step mic (prime → result). "Listening"
// is only shown after the recorder prints READY (mic genuinely open).
let voiceSession = null;
function voiceSessionKill() {
  voiceGeneration++;
  try {
    const s = voiceSession;
    voiceSession = null;
    if (s) {
      if (s.worker && voiceWorker && !voiceWorker.dead) {
        try { voiceWorker.child.stdin.write('STOP\n'); } catch { /* ignore */ }
        if (voiceWorker.session === s) voiceWorker.session = null;
      }
      if (s.primeResolve) { const f = s.primeResolve; s.primeResolve = null; try { f(false); } catch { /* ignore */ } }
      for (const w of s.waiters.splice(0)) { try { w({ ok: false, reason: 'cancelled' }); } catch { /* ignore */ } }
    }
  } catch { /* ignore */ }
  try { if (voiceChild && voiceChild.kill) voiceChild.kill(); } catch { /* ignore */ }
  armVoiceIdle();
}
function parseVoiceOut(out) {
  const text = out || '';
  const m = text.match(/TEXT:(.*)/);
  let r;
  if (m && m[1].trim()) r = { ok: true, text: m[1].trim() };
  else {
    const s = text.match(/SILENT:(.*)/);
    if (s) r = { ok: false, reason: 'silent', detail: (s[1] || '').trim() };
    else if (/CANCELLED/.test(text)) r = { ok: false, reason: 'cancelled' };
    else if (/FLAT/.test(text)) r = { ok: false, reason: 'flat' };
    else if (/NOISY/.test(text)) r = { ok: false, reason: 'noisy' };
    else if (/NO_ENGINE/.test(text)) r = { ok: false, reason: 'unavailable' };
    else r = { ok: false, reason: 'no-speech' };
  }
  // Debug trail for diagnosing misses (see voice-debug.log + debug WAVs).
  return r;
}
// Persistent warm worker: whisper loads once and stays resident, so
// repeat clicks pay record + inference only (no interpreter/model reload).
let voiceWorker = null;
let voiceStarting = null;
let voiceGeneration = 0;
let voiceIdle;
let stopping = false;
function stopVoiceWorker() {
  clearTimeout(voiceIdle);
  const worker = voiceWorker;
  if (!worker) return;
  voiceWorker = null;
  try { worker.child.stdin.end('QUIT\n'); } catch {}
  const fallback = setTimeout(() => {
    if (!worker.dead) worker.child.kill();
  }, 2000);
  fallback.unref();
  worker.child.once('close', () => clearTimeout(fallback));
}
function armVoiceIdle() {
  clearTimeout(voiceIdle);
  if (stopping || !voiceWorker?.ready || voiceWorker.session || (!gaming && !prefs.value.voiceOnDemand)) return;
  voiceIdle = setTimeout(() => {
    if (!voiceWorker?.session) stopVoiceWorker();
  }, gaming ? 30000 : 300000);
  voiceIdle.unref();
}
function syncVoicePolicy() {
  if (prefs.value.voiceOnDemand || gaming) armVoiceIdle();
  else {
    clearTimeout(voiceIdle);
    ensureWorker().catch(() => {});
  }
}
function ensureWorker() {
  if (voiceStarting) return voiceStarting;
  if (voiceWorker?.ready && !voiceWorker.dead) return Promise.resolve(voiceWorker);
  voiceStarting = startVoiceWorker().finally(() => { voiceStarting = null; });
  return voiceStarting;
}
async function startVoiceWorker() {
  const py = await ensureWhisper();
  if (stopping) throw new Error('Browser closing');
  let child;
  try {
    child = spawn(py.cmd, [...py.pre, voiceScript('voice-worker.py'), whisperModelsDir(), 'base.en', voiceDebugWav()], { windowsHide: true });
  } catch (e) { throw new Error('worker spawn failed'); }
  const w = { child, dead: false, ready: false, readyWait: [], lineBuf: '', session: null };
  voiceWorker = w;
  child.stdin.on('error', () => workerDead(w));
  child.stdout.on('data', (d) => onWorkerData(w, String(d)));
  child.stderr.on('data', () => {});
  child.on('error', () => workerDead(w));
  child.on('close', () => workerDead(w));
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('worker READY timeout')), 240000);
    w.readyWait.push({
      resolve: () => { clearTimeout(t); resolve(); },
      reject: (e) => { clearTimeout(t); reject(e); },
    });
  }).catch((e) => { child.kill(); workerDead(w); throw e; });
  armVoiceIdle();
  return w;
}
function workerDead(w) {
  w.dead = true;
  if (voiceWorker === w) voiceWorker = null;
  for (const h of (w.readyWait || []).splice(0)) { try { h.reject(new Error('worker died')); } catch { /* ignore */ } }
  const s = w.session;
  w.session = null;
  if (s && !s.finished) {
    s.finished = true;
    s.result = { ok: false, reason: 'unavailable' };
    if (voiceSession === s) voiceSession = null;
    if (s.primeResolve) { const f = s.primeResolve; s.primeResolve = null; try { f(false); } catch { /* ignore */ } }
    for (const f of s.waiters.splice(0)) { try { f(s.result); } catch { /* ignore */ } }
  }
}
function onWorkerData(w, chunk) {
  w.lineBuf = (w.lineBuf || '') + chunk;
  const parts = w.lineBuf.split('\n');
  w.lineBuf = parts.pop();
  for (let ln of parts) {
    const line = ln.replace(/\r$/, '');
    if (!line) continue;
    if (!w.ready && line === 'READY') {
      w.ready = true;
      for (const h of (w.readyWait || []).splice(0)) { try { h.resolve(); } catch { /* ignore */ } }
      continue;
    }
    const s = w.session;
    if (!s || s.finished) continue;
    s.out += line + '\n';
    if (line === 'LISTENING') {
      s.listening = true;
      if (s.primeResolve) { const f = s.primeResolve; s.primeResolve = null; f(true); }
    } else if (s.listening && /^(TEXT:|NO_SPEECH|FLAT|SILENT:|NOISY|NO_ENGINE|CANCELLED)/.test(line)) {
      s.finished = true;
      s.result = parseVoiceOut(s.out);
      w.session = null;
      armVoiceIdle();
      for (const f of s.waiters.splice(0)) { try { f(s.result); } catch { /* ignore */ } }
    }
  }
}
// Probes are cached per boot: python discovery + imports don't change,
// so repeat mic clicks skip straight to recording.
let whisperCache = null;
async function ensureWhisper() {
  if (whisperCache) return whisperCache;
  const cands = [['python', []], ['py', ['-3']]];
  let py = null;
  for (const [cmd, pre] of cands) {
    const r = await execFile(cmd, [...pre, '--version'], 15000);
    if (r.ok) { py = { cmd, pre }; break; }
  }
  if (!py) throw new Error('no python');
  let r = await execFile(py.cmd, [...py.pre, '-c', 'import pywhispercpp, sounddevice, numpy'], 30000);
  if (!r.ok) {
    r = await execFile(py.cmd, [...py.pre, '-m', 'pip', 'install', 'pywhispercpp'], 300000);
    if (!r.ok) throw new Error('pip install failed');
  }
  if (!whisperModelReady()) {
    r = await execFile(py.cmd, [...py.pre, '-c',
      `from pywhispercpp.model import Model; Model('base.en', models_dir=r'${whisperModelsDir()}', redirect_whispercpp_logs_to=False)`,
    ], 600000);
    if (!r.ok || !whisperModelReady()) throw new Error('model download failed');
  }
  whisperCache = py;
  return py;
}
function listenWhisper(py) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let child = null;
    try {
      child = spawn(py.cmd, [...py.pre, voiceScript('voice-whisper.py'), whisperModelsDir(), 'base.en', voiceDebugWav()], { windowsHide: true });
    } catch { done({ ok: false, reason: 'spawn-failed' }); return; }
    voiceChild = child;
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      if (voiceChild === child) voiceChild = null;
      done({ ok: false, reason: 'timeout' });
    }, 150000);
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', () => {});
    child.on('error', () => {
      clearTimeout(timer);
      if (voiceChild === child) voiceChild = null;
      done({ ok: false, reason: 'spawn-failed' });
    });
    child.on('close', () => {
      clearTimeout(timer);
      if (voiceChild === child) voiceChild = null;
      const m = out.match(/TEXT:(.*)/);
      const s = out.match(/SILENT:(.*)/);
      const n = out.match(/NOISY:(\d+)/);
      if (m && m[1].trim()) done({ ok: true, text: m[1].trim() });
      else if (s) done({ ok: false, reason: 'silent', detail: (s[1] || '').trim() });
      else if (n) done({ ok: false, reason: 'noisy' });
      else if (/NO_ENGINE/.test(out)) done({ ok: false, reason: 'unavailable' });
      else done({ ok: false, reason: 'no-speech' });
    });
  });
}
function listenVosk(py, model) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let child = null;
    try {
      child = spawn(py.cmd, [...py.pre, voiceScript('voice-listen.py'), model], { windowsHide: true });
    } catch { done({ ok: false, reason: 'spawn-failed' }); return; }
    voiceChild = child;
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      if (voiceChild === child) voiceChild = null;
      done({ ok: false, reason: 'timeout' });
    }, 30000);
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', () => {});
    child.on('error', () => {
      clearTimeout(timer);
      if (voiceChild === child) voiceChild = null;
      done({ ok: false, reason: 'spawn-failed' });
    });
    child.on('close', () => {
      clearTimeout(timer);
      if (voiceChild === child) voiceChild = null;
      const m = out.match(/TEXT:(.*)/);
      const s = out.match(/SILENT:(.*)/);
      const n = out.match(/NOISY:(\d+)/);
      if (m && m[1].trim()) done({ ok: true, text: m[1].trim() });
      else if (s) done({ ok: false, reason: 'silent', detail: (s[1] || '').trim() });
      else if (n) done({ ok: false, reason: 'noisy' });
      else if (/NO_ENGINE/.test(out)) done({ ok: false, reason: 'unavailable' });
      else done({ ok: false, reason: 'no-speech' });
    });
  });
}
function listenSapi() {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "try { Add-Type -AssemblyName System.Speech } catch { Write-Output 'NO_ENGINE'; exit }",
      "try {",
      "  $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine",
      "  $rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))",
      "  $rec.SetInputToDefaultAudioDevice()",
      "  $rec.InitialSilenceTimeout = [TimeSpan]::FromSeconds(6)",
      "  $rec.BabbleTimeout = [TimeSpan]::FromSeconds(6)",
      "  $rec.EndSilenceTimeout = [TimeSpan]::FromSeconds(1.4)",
      "  $res = $rec.Recognize()",
      "  if ($res -and $res.Text -and $res.Text.Trim().Length -gt 0) { Write-Output ('TEXT:' + $res.Text.Trim()) }",
      "  else { Write-Output 'NO_SPEECH' }",
      "} catch { Write-Output 'NO_ENGINE' }",
    ].join("\n");
    let child = null;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    } catch { done({ ok: false, reason: 'spawn-failed' }); return; }
    voiceChild = child;
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      if (voiceChild === child) voiceChild = null;
      done({ ok: false, reason: 'timeout' });
    }, 25000);
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', () => {});
    child.on('error', () => {
      clearTimeout(timer);
      if (voiceChild === child) voiceChild = null;
      done({ ok: false, reason: 'spawn-failed' });
    });
    child.on('close', () => {
      clearTimeout(timer);
      if (voiceChild === child) voiceChild = null;
      const m = out.match(/TEXT:(.*)/);
      if (m && m[1].trim()) done({ ok: true, text: m[1].trim() });
      else if (/NO_ENGINE/.test(out)) done({ ok: false, reason: 'unavailable' });
      else done({ ok: false, reason: 'no-speech' });
    });
  });
}
// (YouTube Chrome-UA now lives in applyHeaderShims above — one listener.)
// ---------------------------------------------------------------------------
// Local loopback server: bundled pages are served over http://127.0.0.1 so
// embedded players (YouTube) get a sane origin — from file:// they fail
// with Error 153. Loopback-only (no firewall prompt), ephemeral port.
// ---------------------------------------------------------------------------
let localPort = 0;
function mimeFor(f) {
  const e = path.extname(f).toLowerCase();
  if (e === '.html') return 'text/html; charset=utf-8';
  if (e === '.js') return 'text/javascript; charset=utf-8';
  if (e === '.css') return 'text/css; charset=utf-8';
  if (e === '.json') return 'application/json; charset=utf-8';
  if (e === '.png') return 'image/png';
  if (e === '.jpg' || e === '.jpeg') return 'image/jpeg';
  if (e === '.svg') return 'image/svg+xml';
  if (e === '.woff2') return 'font/woff2';
  return 'application/octet-stream';
}
function startLocalServer() {
  return new Promise((resolve) => {
    try {
      const server = http.createServer((req, res) => {
        try {
          if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
          const u = new URL(req.url, 'http://127.0.0.1');
          const p = path.normalize(path.join(__dirname, decodeURIComponent(u.pathname)));
          if (!p.startsWith(__dirname)) { res.writeHead(403); res.end(); return; }
          fs.stat(p, (err, st) => {
            if (err || !st.isFile()) { res.writeHead(404); res.end(); return; }
            res.writeHead(200, { 'Content-Type': mimeFor(p), 'Cache-Control': 'no-store' });
            if (req.method === 'HEAD') { res.end(); return; }
            fs.createReadStream(p).pipe(res);
          });
        } catch { try { res.writeHead(500); res.end(); } catch { /* ignore */ } }
      });
      server.on('error', () => resolve(0));
      server.listen(0, '127.0.0.1', () => {
        try { localPort = server.address().port; } catch { localPort = 0; }
        console.log(`[local] bundled pages at http://127.0.0.1:${localPort}/`);
        resolve(localPort);
      });
    } catch { resolve(0); }
  });
}
function localURL(rel) {
  return `http://127.0.0.1:${localPort}/${String(rel).replace(/\\/g, '/').replace(/^\//, '')}`;
}
// Global media keys: work even when Photon is in the background.
// (When focused, Chromium already handles them via Media Session.)
function registerMediaKeys() {
  const tap = (code) => {
    const tab = views.get(activeIdOf(focusedWin()));
    if (!tab) return;
    try {
      tab.view.webContents.sendInputEvent({ type: 'keyDown', keyCode: code });
      tab.view.webContents.sendInputEvent({ type: 'keyUp', keyCode: code });
    } catch { /* ignore */ }
  };
  try {
    globalShortcut.register('MediaPlayPause', () => tap('\u0020'));
    globalShortcut.register('MediaNextTrack', () => tap('right'));
    globalShortcut.register('MediaPreviousTrack', () => tap('left'));
    globalShortcut.register('MediaStop', () => tap('\u0020'));
    console.log('[keys] global media shortcuts registered');
  } catch (err) {
    console.warn('[keys] media shortcut registration failed:', err && err.message);
  }
}

// ---------------------------------------------------------------------------
// 3f. Password manager: OS-encrypted store (safeStorage/DPAPI), save prompt
// on login forms, main-side-only autofill (pages never get a read API).
// ---------------------------------------------------------------------------
function passFile() {
  return path.join(app.getPath('userData'), 'logins.json');
}
function passReady() {
  try { return safeStorage.isEncryptionAvailable(); } catch { return false; }
}
function loadPassStore() {
  try {
    const raw = fs.readFileSync(passFile(), 'utf8');
    const j = JSON.parse(raw);
    if (j && Array.isArray(j.logins) && Array.isArray(j.never)) return j;
  } catch { /* start fresh */ }
  return { logins: [], never: [] };
}
function savePassStore(store) {
  writeJson(passFile(), store);
}
// www.x / x / m.x all count as the same site for autofill.
function passHostMatches(a, b) {
  return a === b || a.endsWith('.' + b) || b.endsWith('.' + a);
}
function newestLoginFor(host) {
  const store = loadPassStore();
  let mine = store.logins.filter((l) => l.host === host);
  if (!mine.length) mine = store.logins.filter((l) => passHostMatches(l.host, host));
  mine.sort((a, b) => (b.updated || 0) - (a.updated || 0));
  return mine[0] || null;
}
function markLoginUsed(host, username) {
  try {
    const store = loadPassStore();
    const entry = store.logins.find((l) => l.host === host && l.username === username);
    if (!entry) return;
    entry.used = Date.now();
    savePassStore(store);
  } catch { /* ignore */ }
}
// Fill login forms from the main side only. Polls briefly for late SPAs.
function autofillLogin(view) {
  try {
    if (!passReady()) return;
    const u = new URL(view.webContents.getURL());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    const login = newestLoginFor(u.hostname);
    if (!login) return;
    let password = '';
    try { password = safeStorage.decryptString(Buffer.from(login.password, 'base64')); } catch { return; }
    if (!password) return;
    markLoginUsed(login.host, login.username);
    // Native value setter + input/change events: framework-controlled inputs
    // (React and friends override the instance setter) then see the fill.
    const js = `(function(){var U=${JSON.stringify(login.username)},P=${JSON.stringify(password)},n=0;` +
      `function setv(el,v){var d=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value");if(d&&d.set)d.set.call(el,v);else el.value=v;el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}));}` +
      `function attempt(){try{` +
      `var pw=document.querySelector('input[type="password"]:not([autocomplete="one-time-code"])');` +
      `if(!pw)return false;` +
      `if(pw.value)return true;` +
      `var scope=pw.form||document;` +
      `var user=scope.querySelector('input[type="email"]')||scope.querySelector('input[autocomplete="username"]')||scope.querySelector('input[name*="user" i]')||scope.querySelector('input[name*="login" i]')||scope.querySelector('input[name*="email" i]')||scope.querySelector('input[type="text"]')||document.querySelector('input[type="email"]');` +
      `if(user&&!user.value)setv(user,U);` +
      `setv(pw,P);` +
      `return true;}catch(e){return false;}}` +
      `if(attempt())return;var iv=setInterval(function(){if(++n>30||attempt())clearInterval(iv);},500);})();`;
    view.webContents.executeJavaScript(js).catch(() => {});
  } catch { /* never break page load */ }
}

// ---------------------------------------------------------------------------
// 4. Window
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 3g. Per-site zoom (Ctrl+= / Ctrl+- / Ctrl+0 + ⋮ menu), remembered per host.
// ---------------------------------------------------------------------------
function zoomFile() {
  return path.join(app.getPath('userData'), 'zoom.json');
}
let zoomLevels;
function loadZoom() { return zoomLevels ||= readJson(zoomFile()); }
function saveZoom(m) {
  try { writeJson(zoomFile(), m); } catch { /* ignore */ }
}
function hostOfUrl(u) {
  try {
    const x = new URL(u);
    if (x.protocol === 'http:' || x.protocol === 'https:') return x.hostname;
  } catch { /* ignore */ }
  return null;
}
function applyZoom(view) {
  try {
    const h = hostOfUrl(view.webContents.getURL());
    if (!h) return;
    const level = loadZoom()[h];
    if (typeof level === 'number') view.webContents.setZoomLevel(level);
  } catch { /* ignore */ }
}
function bumpZoom(win, delta) {
  const tab = views.get(activeIdOf(win));
  if (!tab) return;
  try {
    const wc = tab.view.webContents;
    const nl = Math.max(-8, Math.min(9, (wc.getZoomLevel() || 0) + delta));
    wc.setZoomLevel(nl);
    const h = hostOfUrl(wc.getURL());
    if (h) {
      const m = loadZoom();
      if (nl === 0) delete m[h]; else m[h] = nl;
      saveZoom(m);
    }
  } catch { /* ignore */ }
}
function resetZoom(win) {
  const tab = views.get(activeIdOf(win));
  if (!tab) return;
  try {
    tab.view.webContents.setZoomLevel(0);
    const h = hostOfUrl(tab.view.webContents.getURL());
    if (h) {
      const m = loadZoom();
      delete m[h];
      saveZoom(m);
    }
  } catch { /* ignore */ }
}
// Tear a tab out of its window into a brand-new window. The WebContentsView
// itself moves over (no reload, no lost state); the old window falls back
// to its last tab or a fresh home tab so it never sits empty.
function detachTabToNewWindow(tabId) {
  const tab = views.get(tabId);
  const src = tab && tab.win;
  if (!tab || !src || src.isDestroyed()) return null;
  if (tab.view && viewVisible(src, tab.view)) src.contentView.removeChildView(tab.view);
  // Cascade the new window so it doesn't land exactly on top of the old one.
  let pos;
  try { const b = src.getBounds(); pos = { x: b.x + 36, y: b.y + 36 }; } catch { pos = undefined; }
  return createBrowserWindow([tabId], pos);
}

async function createBrowserWindow(tabIds, opts) {
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    title: 'Photon Browser',
    autoHideMenuBar: true,
    // Neutral base under the (often translucent) chrome band — matches theme light/dark.
    backgroundColor: UI_THEMES.windowBackground(readUiThemeId()),
    ...(opts && typeof opts.x === 'number' && typeof opts.y === 'number'
      ? { x: opts.x, y: opts.y }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: true,
    },
  });
  winState.set(win, true);
  for (const event of ['minimize', 'restore', 'hide', 'show']) {
    win.on(event, () => { if (!win.isDestroyed()) syncWindowPower(win); });
  }
  win.on('closed', () => {
    winState.delete(win);
    activeByWin.delete(win);
    closePassOverlay(win, 'window-close');
    for (const [tid, t] of views) {
      if (t.win !== win) continue;
      views.delete(tid);
      try { t.view?.webContents.close(); } catch {}
    }
    if (hsOv?.ownerWin === win) hsOv.wc.close();
    if (sgOv?.ownerWin === win) sgOv.wc.close();
    if (winState.size) {
      sessions.changed();
      attachAllHiddenViews();
    } else if (!stopping && process.platform !== 'darwin') {
      // Hidden palettes and the task monitor must not keep Photon alive.
      app.quit();
    }
  });

  await win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  if (win.isDestroyed()) return null;
  let groups = [];
  if (opts?.startup) {
    await opts.startup;
    if (win.isDestroyed()) return null;
    const previous = prefs.value.recover ? sessions.previous() : [];
    if (previous.length) {
      const count = previous.reduce((n, g) => n + g.tabs.length, 0);
      const result = await dialog.showMessageBox(win, {
        type: 'question', title: 'Restore tabs?', message: 'Photon closed unexpectedly.',
        detail: `Reopen ${count} web tab${count === 1 ? '' : 's'}? Background tabs will load when selected.`,
        buttons: ['Restore tabs', 'Start fresh'], defaultId: 0, cancelId: 1,
      });
      if (win.isDestroyed()) return null;
      if (result.response === 0) groups = previous;
    }
  }

  const group = opts?.restore || groups.shift();
  if (group) {
    const ids = group.tabs.map(({ url, pinned }) => {
      const id = ++tabSeq;
      views.set(id, { url, pinned, win, title: siteName(url), discarded: true, view: null });
      return id;
    });
    showTab(win, ids[group.active]);
  } else if (Array.isArray(tabIds) && tabIds.length) {
    // Adopted tabs (tear-off): re-home their views onto this window.
    for (const tid of tabIds) {
      const t = views.get(tid);
      if (t) t.win = win;
    }
    showTab(win, tabIds[tabIds.length - 1]);
  } else {
    // A tab can already exist here: nav:go / Ctrl+T during `await
    // opts.startup` create one through ensureActiveTab, and its target was
    // the stale about:blank HOME_URL (HOME_URL only becomes the real start
    // URL at the end of startServices). Reuse it instead of stacking a
    // fresh New Tab on top — a second tab would steal focus from whatever
    // the user already started. A pristine blank tab gets the real start
    // URL now that HOME_URL and the newtab override are live; a tab the
    // user already navigated (__realNav) is left exactly as it is.
    const mine = [...views.entries()].filter(([, t]) => t.win === win);
    if (!mine.length) {
      const first = createTab(win, newTabUrl());
      showTab(win, first);
    } else {
      for (const [, t] of mine) {
        if (t.view && !t.__realNav && t.url === 'about:blank') {
          try { loadUrlOrHandoff(t.view.webContents, newTabUrl()); } catch { /* ignore */ }
        }
      }
    }
  }

  win.on('resize', () => layoutViews(win));
  // Fullscreen transitions: 'resize' can fire while isFullScreen() still
  // reports the old state, so re-layout on the committed state as well —
  // covers the chrome when entering, drops the tab view back below the
  // toolbar when leaving (Esc / leave-html-full-screen).
  win.on('enter-full-screen', () => layoutViews(win));
  win.on('leave-full-screen', () => layoutViews(win));
  layoutViews(win);
  // Extension offscreen/background hosts created before any window existed.
  attachAllHiddenViews();
  win.webContents.send('chrome:effects', { animations: prefs.value.animations, gaming });

  // Update nav state on focus/navigation
  win.webContents.on('did-finish-load', () => {
    try {
      win.webContents.send('tabs:update', serializeTabs(win));
      win.webContents.send('nav:state', readNavState(win));
    } catch { /* ignore */ }
  });
  // Right-click menu for the toolbar itself (address bar etc.). Tab pages
  // have their own menu; roles here act on the focused toolbar element.
  win.webContents.on('context-menu', (_e, p) => {
    const t = [];
    if (p.isEditable) {
      const ef = p.editFlags || {};
      t.push(
        { label: 'Undo', enabled: !!ef.canUndo, role: 'undo' },
        { label: 'Redo', enabled: !!ef.canRedo, role: 'redo' },
        { type: 'separator' },
        { label: 'Cut', enabled: !!ef.canCut, role: 'cut' },
        { label: 'Copy', enabled: !!ef.canCopy, role: 'copy' },
        { label: 'Paste', enabled: !!ef.canPaste, role: 'paste' },
        { label: 'Select all', enabled: !!ef.canSelectAll, role: 'selectAll' }
      );
    } else if (p.selectionText) {
      t.push({ label: 'Copy', role: 'copy' });
    }
    if (t.length) Menu.buildFromTemplate(t).popup({ window: win });
  });
  for (const restore of groups) await createBrowserWindow(null, { restore });
  return win;
}

let startup;
async function startServices() {
  setupSitePermissions();
  hookSavePath();
  const extensions = async () => {
    await seedBundledExtensions();
    await loadAllExtensions();
  };
  // Start independent services together. Navigation waits for protections
  // and proxy setup; component updates need not delay the local start page.
  ensureWidevineCdm().catch(() => {});
  await Promise.all([ensureAuthProxy(), enableAdblock(), startLocalServer(), extensions()]);
  if (stopping) return;
  if (!process.env.PHOTON_CLEAN) {
    if (prefs.value.gamingAuto) {
      gameWatch.start();
      startBrowserGamePoll();
    }
    scheduleFBlockUpdater({
      userData: app.getPath('userData'),
      isDisabled: () => !!readDisabledExt()[FBLOCK_FOLDER],
      unload: async () => {
        let id = null;
        try {
          const base = path.normalize(path.join(app.getPath('userData'), 'Extensions', FBLOCK_FOLDER));
          const hit = (ses().extensions.getAllExtensions() || []).find((e) => e.path && path.normalize(e.path) === base);
          if (hit) {
            id = hit.id;
            await ses().extensions.removeExtension(id);
            dropOffscreenHost(id);
          }
        } catch (err) {
          console.warn('[ext-update] unload failed:', err.message);
        }
        return id;
      },
      load: async (dir) => {
        const ext = await ses().extensions.loadExtension(dir, { allowFileAccess: false });
        seedExtensionSettings(ext, dir);
        hostOffscreenDoc(ext, dir);
        hostPhotonBg(ext, dir);
        return ext.id;
      },
    });
  }
  applyHeaderShims();
  registerMediaKeys();
  HOME_URL = localPort ? localURL('pages/newtab.html') : pageURL('newtab.html');
}

async function createWindow() {
  if (startup) {
    await startup;
    return createBrowserWindow(null);
  }
  startup = new Promise(resolve => setImmediate(resolve)).then(startServices);
  const win = await createBrowserWindow(null, { startup });
  if (!win || stopping) return;
  scheduleConverterCheck();
  if (app.isPackaged && !process.env.PHOTON_CLEAN) scheduleLocationUpdate();
  if (prefs.value.recover) sessions.start();
  else sessions.clear();
  startTabDiscardSweep();
  syncVoicePolicy();
  if (SCENERY_ENABLED) ensureScenery().catch(() => {});
  return win;
}

// ---------------------------------------------------------------------------
// 5. IPC — tabs / navigation / extensions / diagnostics
// ---------------------------------------------------------------------------
ipcMain.handle('tabs:list', (e) => {
  const w = winForEvent(e);
  // Self-heal ONLY a dangling activeId (points at a tab that is gone/dead).
  // An unset activeId is legitimate: createBrowserWindow / tear-off read the
  // list before the first tab is shown, and must not gain an extra home tab.
  const a = w ? activeIdOf(w) : null;
  if (w && a != null) {
    const t = views.get(a);
    if (!t || t.win !== w || tabIsDead(t)) ensureActiveTab(w);
  }
  return serializeTabs(w);
});
ipcMain.handle('tabs:new', (e, url) => {
  const win = winForEvent(e);
  if (!win) return null;
  const id = createTab(win, url || newTabUrl());
  showTab(win, id);
  return id;
});
ipcMain.handle('tabs:show', (e, id) => {
  const win = winForEvent(e);
  const tab = views.get(id);
  if (win && tab && tab.win === win) showTab(win, id);
});
function changeSitePolicy(host, keep) {
  const sites = new Set(prefs.value.neverSleep);
  if (keep) sites.add(host);
  else sites.delete(host);
  return applyPerformance({ neverSleep: [...sites] });
}
function pinTab(win, id, pinned) {
  const tab = views.get(id);
  if (!tab || tab.win !== win) return;
  tab.pinned = pinned;
  const next = tabsOf(win).find(([other, t]) => other !== id && !t.pinned);
  moveTab(win, id, next?.[0]);
}
function reopenTab(win, id = closedTabs[0]?.id) {
  const index = closedTabs.findIndex(t => t.id === id);
  if (index < 0 || !win || win.isDestroyed()) return false;
  const [saved] = closedTabs.splice(index, 1);
  const newId = createTab(win, saved.url);
  if (saved.pinned) pinTab(win, newId, true);
  showTab(win, newId);
  win.focus();
  return true;
}
ipcMain.handle('tabs:menu', (e, id) => {
  const win = winForEvent(e);
  const tab = views.get(id);
  if (!win || win.webContents !== e.sender || tab?.win !== win) return;
  const host = webUrl(tab.url) && !tab.home && siteName(tab.url);
  const keep = prefs.value.neverSleep.includes(host);
  const menu = [
    { label: tab.pinned ? 'Unpin tab' : 'Pin tab', click: () => pinTab(win, id, !tab.pinned) },
    { label: tab.discarded ? 'Sleeping' : 'Sleep tab', enabled: !protectedReason(id, tab), click: () => sleepTab(id, true) },
  ];
  if (host) menu.push({ label: `Never sleep ${host}`, type: 'checkbox', checked: keep, click: () => changeSitePolicy(host, !keep) });
  menu.push({ type: 'separator' },
    { label: 'Reopen closed tab   Ctrl+Shift+T', enabled: !!closedTabs.length, click: () => reopenTab(win) },
    { label: 'Close tab', click: () => closeTabById(win, id) });
  Menu.buildFromTemplate(menu).popup({ window: win });
});
ipcMain.handle('tabs:search', e => {
  if (winForEvent(e)?.webContents === e.sender) openTasks('tabs');
});
ipcMain.handle('tabs:close', (e, id) => {
  try { if (hsOv && hsOv.tabId === id) hsExit(); } catch { /* ignore */ }
  const win = winForEvent(e);
  if (!win) return { tabs: [], activeId: null };
  closeTabById(win, id);
  return serializeTabs(win);
});
// Drag-reorder within this window's strip.
ipcMain.handle('tabs:move', (e, id, beforeId) => {
  const win = winForEvent(e);
  if (!win) return null;
  moveTab(win, id, beforeId);
  return serializeTabs(win);
});
// Tear-off: move this tab into a brand-new window.
ipcMain.handle('tabs:detach', async (e, id) => {
  const win = winForEvent(e);
  const tab = views.get(id);
  if (!win || !tab || tab.win !== win) return { ok: false };
  const rest = [...views.entries()].filter(([, t]) => t.win === win && t !== tab).map(([k]) => k);
  const nwin = await detachTabToNewWindow(id);
  if (!nwin) return { ok: false };
  // Old window falls back so it never sits empty.
  if (rest.length) showTab(win, rest[rest.length - 1]);
  else { const nid = createTab(win, newTabUrl()); showTab(win, nid); }
  try { win.webContents.send('tabs:update', serializeTabs(win)); } catch { /* ignore */ }
  return { ok: true };
});

ipcMain.handle('nav:go', (e, raw) => {
  let url = (raw || '').trim();
  if (!url) return;
  if (url === 'about:tasks') return openTasks('processes');
  if (url === 'about:extensions') url = EXTENSIONS_URL;
  else if (url === 'about:passwords') url = 'file://' + path.join(__dirname, 'pages', 'passwords.html').replace(/\\/g, '/');
  else if (url === 'about:payments') url = 'file://' + path.join(__dirname, 'pages', 'payments.html').replace(/\\/g, '/');
  else if (url === 'about:import') url = 'file://' + path.join(__dirname, 'pages', 'import.html').replace(/\\/g, '/');
  else if (url === 'about:bookmarks') url = BOOKMARKS_URL;
  else if (url === 'about:downloads') url = DOWNLOADS_URL;
  else if (/^about:settings(?:#[a-z-]+)?$/.test(url)) url = pageURL('settings.html') + url.slice(14);
  else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) {
    // bare host or search query
    url = url.includes(' ') || !url.includes('.')
      ? 'https://www.google.com/search?q=' + encodeURIComponent(url)
      : 'https://' + url;
  }
  const tab = ensureActiveTab(winForEvent(e));
  if (!tab) return;
  loadUrlOrHandoff(tab.view.webContents, url);
  // Hand keyboard focus to the page: the omnibox blurs itself on submit and
  // the next keystroke must land in the content, not the shell.
  try { tab.view.webContents.focus(); } catch { /* ignore */ }
});
ipcMain.handle('performance:get', e => settingsPageSender(e) ? { ...performanceState(), version: app.getVersion() } : null);
ipcMain.handle('performance:set', (e, patch) => {
  if (!settingsPageSender(e)) throw new Error('Only available in Settings');
  if (patch.addSite || patch.removeSite) {
    const host = siteName(patch.addSite || patch.removeSite);
    if (!host) throw new Error('Enter a valid website.');
    return changeSitePolicy(host, !!patch.addSite);
  }
  return applyPerformance(patch);
});
ipcMain.handle('td:sweep', e => settingsPageSender(e) ? discardIdleTabs() : 0);
// UI theme: persisted id + broadcast to every chrome window on change.
ipcMain.handle('ui:get', () => readUiThemeId());
ipcMain.handle('ui:themes', () => UI_THEMES.list.map((t) => ({
  id: t.id, name: t.name, light: UI_THEMES.isLightTheme(t), texture: t.texture || null,
})));
ipcMain.handle('ui:set', (_e, id) => {
  const valid = UI_THEMES.byId(id) ? String(id) : UI_THEMES.defaultId;
  writeUiThemeId(valid);
  if (taskWindow && !taskWindow.isDestroyed()) taskWindow.webContents.send('ui:changed', valid);
  for (const w of winState.keys()) { try { w.webContents.send('ui:changed', valid); } catch { /* ignore */ } }
  // Re-theme page scrollbars and start-page widget vars in every live tab
  // (newest insertCSS wins).
  try {
    const sbCss = pageThemeCss(valid);
    for (const [, tab] of views) {
      try {
        const tw = tab && tab.view && tab.view.webContents;
        if (tw && !tw.isDestroyed()) {
          if (isSettingsUrl(tab.url)) tw.send('ui:changed', valid);
          tw.insertCSS(sbCss).catch(() => {});
        }
      } catch { /* ignore */ }
    }
    // The results/Lens overlay is not a tab, but its preload mounts the same
    // themed sheet at document_start - re-insert for its live document too,
    // so a theme flip reaches an open results page like it reaches open tabs.
    try { if (hsOv && hsOv.wc && !hsOv.wc.isDestroyed()) hsOv.wc.insertCSS(sbCss).catch(() => {}); } catch { /* ignore */ }
  } catch { /* ignore */ }
  return valid;
});
// Netflix video quality setting (settings GUI); applied to live tabs via
// document-start script re-registration, next navigation picks it up.
ipcMain.handle('nfx:get', () => ({ quality: readNfxQuality() }));
ipcMain.handle('nfx:set', (_e, q) => { const saved = writeNfxQuality(q); rewireDocStartScripts(); return saved; });
ipcMain.handle('lowspec:get', () => ({ on: !prefs.value.glass }));
// ---- Default browser (settings card): status + per-user registration ----
// Mirrors how Waterfox/Chrome appear in Windows Default apps: a per-user URL
// ProgId, a StartMenuInternet client with URLAssociations capabilities, and a
// RegisteredApplications entry. Default-ness itself is whatever the http
// UserChoice says, resolved back to our exe, so Electron's own protocol
// helpers can never fake a positive.
const DEFAULTBROWSER_PROGID = 'PhotonBrowserURL';
function friendlyDefaultBrowserName(progId) {
  if (!progId) return null;
  if (/^Firefox/i.test(progId)) return 'Firefox';
  if (/^Chrome/i.test(progId)) return 'Google Chrome';
  if (/^(MSEdge|Edge)/i.test(progId)) return 'Microsoft Edge';
  if (/^Waterfox/i.test(progId)) return 'Waterfox';
  if (/^Brave/i.test(progId)) return 'Brave';
  if (/^Opera/i.test(progId)) return 'Opera';
  if (/^Vivaldi/i.test(progId)) return 'Vivaldi';
  const m = progId.match(/^(.+?)(?:URL|HTM|HTML)?-[0-9A-F]{16}$/i);
  return (m && m[1]) || progId;
}
async function regRead(key, valueName) {
  const args = ['query', key, valueName ? '/v' : '/ve'].concat(valueName ? [valueName] : []);
  const r = await execFile('reg', args, 8000);
  if (!r.ok) return null;
  const m = String(r.out || '').match(/REG_\w+\s+(.*)$/m);
  return m ? m[1].replace(/\s+$/, '') : '';
}
async function regWrite(key, valueName, data) {
  const args = ['add', key];
  if (valueName) args.push('/v', valueName); else args.push('/ve');
  args.push('/d', String(data == null ? '' : data), '/f');
  const r = await execFile('reg', args, 8000);
  return r.ok;
}
async function readDefaultBrowser() {
  const progId = await regRead('HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice', 'ProgId');
  let ours = false;
  if (progId) {
    const cmd = await regRead('HKCR\\' + progId + '\\shell\\open\\command', null);
    ours = !!cmd && (cmd.indexOf(process.execPath) !== -1 || /Photon Browser\.exe/i.test(cmd));
  }
  const registered = !!(await regRead('HKCU\\Software\\RegisteredApplications', 'Photon Browser'));
  return { isDefault: ours, current: ours ? 'Photon Browser' : friendlyDefaultBrowserName(progId), registered };
}
async function registerPhotonUrlClients() {
  const exe = process.execPath;
  const P = DEFAULTBROWSER_PROGID;
  await regWrite('HKCU\\Software\\Classes\\' + P, null, 'Photon Browser URL');
  await regWrite('HKCU\\Software\\Classes\\' + P, 'URL Protocol', '');
  await regWrite('HKCU\\Software\\Classes\\' + P + '\\DefaultIcon', null, exe + ',0');
  await regWrite('HKCU\\Software\\Classes\\' + P + '\\shell\\open\\command', null, '"' + exe + '" "%1"');
  await regWrite('HKCU\\Software\\Clients\\StartMenuInternet\\PhotonBrowser', null, 'Photon Browser');
  await regWrite('HKCU\\Software\\Clients\\StartMenuInternet\\PhotonBrowser\\Capabilities', 'ApplicationName', 'Photon Browser');
  await regWrite('HKCU\\Software\\Clients\\StartMenuInternet\\PhotonBrowser\\Capabilities', 'ApplicationDescription', 'Photon Browser - fast private browsing with a themed start page.');
  await regWrite('HKCU\\Software\\Clients\\StartMenuInternet\\PhotonBrowser\\Capabilities', 'ApplicationIcon', exe + ',0');
  await regWrite('HKCU\\Software\\Clients\\StartMenuInternet\\PhotonBrowser\\Capabilities\\URLAssociations', 'http', P);
  await regWrite('HKCU\\Software\\Clients\\StartMenuInternet\\PhotonBrowser\\Capabilities\\URLAssociations', 'https', P);
  await regWrite('HKCU\\Software\\RegisteredApplications', 'Photon Browser', 'Software\\Clients\\StartMenuInternet\\PhotonBrowser\\Capabilities');
}
ipcMain.handle('defaultBrowser:get', () => readDefaultBrowser());
ipcMain.handle('defaultBrowser:set', async () => {
  await registerPhotonUrlClients();
  try {
    app.setAsDefaultProtocolClient('http', process.execPath, ['"%1"']);
    app.setAsDefaultProtocolClient('https', process.execPath, ['"%1"']);
  } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 800));
  const info = await readDefaultBrowser();
  if (!info.isDefault) {
    info.openedSettings = true;
    try { shell.openExternal('ms-settings:defaultapps'); } catch { /* ignore */ }
  }
  return info;
});
ipcMain.handle('nav:back', (e) => {
  const win = winForEvent(e);
  // Home-search overlay owns Back while it runs: page history first, then
  // out to the wallpaper home.
  if (hsOv && hsOv.on && hsOv.ownerWin === win) {
    try {
      if (hsOv.wc.navigationHistory.canGoBack()) return hsOv.wc.navigationHistory.goBack();
    } catch { /* fall through to exit */ }
    hsExit();
    return;
  }
  return ensureActiveTab(win)?.view.webContents.navigationHistory.goBack();
});
ipcMain.handle('nav:forward', (e) => {
  const win = winForEvent(e);
  if (hsOv && hsOv.on && hsOv.ownerWin === win) {
    try { return hsOv.wc.navigationHistory.goForward(); } catch { return; }
  }
  return ensureActiveTab(win)?.view.webContents.navigationHistory.goForward();
});
ipcMain.handle('nav:reload', (e) => {
  const win = winForEvent(e);
  if (hsOv && hsOv.on && hsOv.ownerWin === win) {
    try { return hsOv.wc.reload(); } catch { return; }
  }
  return ensureActiveTab(win)?.view.webContents.reload();
});
ipcMain.handle('nav:home', (e) => {
  const win = winForEvent(e);
  // Home is already there under the overlay - exiting the results IS going home.
  if (hsOv && hsOv.on && hsOv.ownerWin === win) { hsExit(); return; }
  const t = ensureActiveTab(win);
  if (t) t.view.webContents.loadURL(newTabUrl());
});
// ---- native downloads: page, toolbar badge, reveal/cancel/remove ----
ipcMain.handle('dl:list', () => dlSnapshot());
ipcMain.handle('dl:reveal', (_e, id) => {
  const r = downloads.find((d) => d.id === id);
  if (!r || !r.savePath) return { ok: false, reason: 'No file path' };
  if (!fs.existsSync(r.savePath)) {
    r.exists = false;
    dlBroadcast(true);
    return { ok: false, reason: 'File no longer exists', missing: true };
  }
  r.exists = true;
  try { shell.showItemInFolder(r.savePath); return { ok: true }; }
  catch (err) { return { ok: false, reason: err && err.message }; }
});
ipcMain.handle('dl:remove', (_e, id) => {
  const i = downloads.findIndex((d) => d.id === id);
  if (i < 0) return { ok: false };
  downloads.splice(i, 1);
  dlAutoClearTimer(id);
  dlPersist();
  dlBroadcast(true);
  return { ok: true };
});
ipcMain.handle('dl:clear', () => {
  let removed = 0;
  for (let i = downloads.length - 1; i >= 0; i--) {
    if (downloads[i].state !== 'in_progress') { downloads.splice(i, 1); removed++; }
  }
  dlAutoClearAll();
  dlPersist();
  dlBroadcast(true);
  return { ok: true, removed };
});
ipcMain.handle('dl:cancel', (_e, id) => {
  const it = dlItems.get(id);
  if (it) {
    try { it.cancel(); return { ok: true }; }
    catch (err) { return { ok: false, reason: err && err.message }; }
  }
  const child = dlProcs.get(id);
  if (child) {
    dlCancelIds.add(id);
    try { child.kill(); } catch { /* ignore */ }
    return { ok: true };
  }
  return { ok: false, reason: 'Not downloading' };
});
// ---- converter IPC: ctx / pick / start / convert — downloads page only ----
// The downloads menu (toolbar popup or about:downloads in a tab) drives the
// converter: ctx describes the anchor window's active tab so the section can
// offer page qualities, pick opens the native file dialog, start kicks a page
// download, convert runs ffmpeg on a local file. All four are sender-gated to
// pages/downloads.html — no other page can invoke them.
function dlPageSender(e) {
  try {
    return e.senderFrame === e.sender.mainFrame &&
      e.senderFrame.url.split(/[?#]/)[0] === new URL(DOWNLOADS_URL).href;
  } catch { return false; }
}
ipcMain.handle('dl:tools', async (e, check) => {
  if (!dlPageSender(e)) return null;
  const manager = converterTools();
  if (check === true) await manager.refresh(true);
  return manager.status();
});
ipcMain.handle('dl:ctx', async (e, retry) => {
  if (!dlPageSender(e)) return { ok: false };
  // Popup: source = anchor window's active tab. Loaded as about:downloads in
  // a tab: the page itself is active, so only the local converter shows.
  let url = '';
  try {
    if (dlPopup && !dlPopup.isDestroyed() && e.sender === dlPopup.webContents && dlPopup.__anchor) {
      const t = views.get(activeIdOf(dlPopup.__anchor.win));
      url = (t && t.url) || '';
    }
  } catch { /* ignore */ }
  const out = { ok: true, url, downloadable: isDownloadablePage(url) };
  if (!out.downloadable) return out;
  // First open probes available formats; repeat opens reuse the cached result.
  try {
    const opts = await ytFormatCache.get(url, retry === true);
    out.heights = (opts.heights || []).map((h) => ({ height: h.height, label: h.label }));
    out.duration = opts.duration || 0;
    out.title = opts.title || '';
    const dur = out.duration || 0;
    out.audio = opts.audio
      ? AUDIO_CHOICES.map((a) => ({
          fmt: a.fmt, name: a.name, desc: a.desc,
          mb: dur ? `~${Math.round(a.kbps * 125 * dur / 1048576)} MB, approx` : '',
        }))
      : [];
  } catch (err) {
    out.error = String((err && err.message) || err).slice(0, 160);
  }
  return out;
});
ipcMain.handle('dl:pick', async (e) => {
  if (!dlPageSender(e)) return { ok: false };
  const win = BrowserWindow.fromWebContents(e.sender);
  const res = await dialog.showOpenDialog(win || focusedWin(), {
    title: 'Choose a video or audio file',
    properties: ['openFile'],
    filters: [
      { name: 'Video & audio', extensions: [...VIDEO_EXTS, ...AUDIO_EXTS] },
      { name: 'Video', extensions: VIDEO_EXTS },
      { name: 'Audio', extensions: AUDIO_EXTS },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  const file = res && !res.canceled && res.filePaths && res.filePaths[0];
  if (!file) return { ok: false, cancelled: true };
  const ext = (path.extname(file) || '').slice(1).toLowerCase();
  return { ok: true, file, video: VIDEO_EXTS.includes(ext), base: path.basename(file) };
});
ipcMain.handle('dl:start', (e, url, sel) => {
  if (!dlPageSender(e)) return { ok: false };
  if (typeof url !== 'string' || !isDownloadablePage(url)) return { ok: false, reason: 'Not a downloadable page' };
  downloadYouTube(url, sel && typeof sel === 'object' ? sel : null);
  return { ok: true };
});
ipcMain.handle('dl:conv', async (e, file, target) => {
  if (!dlPageSender(e)) return { ok: false };
  return convertLocalFile(file, target);
});
// Trusted click for the page-context ad skipper: YouTube's skip button
// ignores synthetic .click() (isTrusted), so the page asks main to dispatch
// a real mouse sequence on its own webContents. Throttled per tab.
const _adSkipLast = new Map();
ipcMain.on('ad:skip-click', (e, x, y) => {
  try {
    const wc = e.sender;
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const now = Date.now();
    if (now - (_adSkipLast.get(wc.id) || 0) < 250) return;
    _adSkipLast.set(wc.id, now);
    x = Math.max(0, Math.round(x));
    y = Math.max(0, Math.round(y));
    console.log('[adskip]', x, y);
    wc.sendInputEvent({ type: 'mouseMove', x, y });
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  } catch { /* ignore */ }
});
// Toolbar 🧩 toggle: first click opens the extensions page, second closes it.
ipcMain.handle('nav:toggle-extensions', (e) => {
  const win = winForEvent(e);
  if (!win) return { ok: false };
  for (const [tabId, t] of views.entries()) {
    if (t.win !== win) continue;
    if (t.url === EXTENSIONS_URL || (t.url && t.url.includes('/pages/extensions.html'))) {
      closeTabById(win, tabId);
      return { ok: true, toggled: 'closed' };
    }
  }
  const nid = createTab(win, EXTENSIONS_URL);
  showTab(win, nid);
  return { ok: true, toggled: 'opened' };
});
// Toolbar ♪ / 🔢 buttons share ONE frameless popup window anchored under the
// last clicked button — a real extension action-popup feel, not a tab.
// media:toggle-player picks Anesidora (by name) with a fallback to the first
// extension that has a popup; ext:toggle-popup picks by name (Universal
// Calculator). The window persists (reopening is instant), swaps content
// when a different button asks for a different popup URL, and hides itself
// on blur like the real thing.
let musicPopup = null;
let musicClosedAt = 0;
let musicHideTimer = null;
let musicOpenedAt = 0;
// Hide (never destroy: the window is persistent, reopening is instant).
function hideMusicPopupNow(reason) {
  try { if (musicHideTimer) { clearTimeout(musicHideTimer); musicHideTimer = null; } } catch {}
  try { if (musicPopup && musicPopup.__fitTimer) { clearInterval(musicPopup.__fitTimer); musicPopup.__fitTimer = null; } } catch {}
  try { if (musicPopup && musicPopup.__animTimer) { clearInterval(musicPopup.__animTimer); musicPopup.__animTimer = null; musicPopup.__animTarget = null; } } catch {}
  try { if (musicPopup && !musicPopup.isDestroyed() && musicPopup.isVisible()) musicPopup.hide(); } catch {}
}
// Smooth fade-in on show.
function fadeMusicPopup() {
  try {
    if (!musicPopup || musicPopup.isDestroyed()) return;
    musicOpenedAt = Date.now();
    // A hide scheduled by an earlier blur must not kill this fresh show.
    try { if (musicHideTimer) { clearTimeout(musicHideTimer); musicHideTimer = null; } } catch {}
    let op = 0;
    try { musicPopup.setOpacity(op); } catch {}
    try { musicPopup.show(); } catch {}
    // Bundled calculator: fresh open always means 0 with no numbers entered.
    try {
      musicPopup.webContents.executeJavaScript(
        'try{typeof window.__calcReset==="function"&&window.__calcReset()}catch{}'
      ).catch(() => {});
    } catch {}
    const t = setInterval(() => {
      try {
        if (!musicPopup || musicPopup.isDestroyed() || !musicPopup.isVisible()) { clearInterval(t); return; }
        op += 0.14;
        if (op >= 1) { op = 1; clearInterval(t); }
        musicPopup.setOpacity(op);
      } catch { try { clearInterval(t); } catch {} }
    }, 16);
  } catch {}
}
function extPopupTarget(item) {
  const base = (item.url || `chrome-extension://${item.id}`).replace(/\/$/, '');
  return `${base}/${String(item.popup).replace(/^\//, '')}`;
}
function sameExtPage(u, target) {
  try {
    const clean = (x) => String(x || '').split('#')[0].split('?')[0].replace(/\/$/, '');
    return clean(u) === clean(target);
  } catch { return false; }
}
// Fit the window to the rendered popup (their presets vary in size) — no
// gray bands around the content. Re-anchor under the button after resizing.
// #anesidora measures Anesidora's compact player; .app measures our bundled
// popups (Universal Calculator); last resort is the document itself.
function popupEase(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
// Tween resize + move (~260ms) so tab switches glide instead of snapping.
// Hidden windows snap: the first fit lands before the fade-in. Retargeting
// an in-flight tween starts a fresh one from the current size, so rapid tab
// clicks still converge smoothly.
function animPopupTo(mp, w, h, tx, ty) {
  try {
    if (!mp || mp.isDestroyed()) return;
    const [cw, ch] = mp.getContentSize();
    const [cx, cy] = mp.getPosition();
    const px = (typeof tx === 'number') ? Math.round(tx) : cx;
    const py = (typeof ty === 'number') ? Math.round(ty) : cy;
    const near = (a, b) => Math.abs(a - b) <= 4;
    if (near(cw, w) && near(ch, h) && near(cx, px) && near(cy, py)) return;
    if (mp.__animTimer) {
      const at = mp.__animTarget;
      if (at && near(at.w, w) && near(at.h, h) && near(at.x, px) && near(at.y, py)) return;
      try { clearInterval(mp.__animTimer); } catch {}
      mp.__animTimer = null;
      mp.__animTarget = null;
    }
    // Same size, new spot (anchor drifted): snap — a tween would read as lag.
    if (near(cw, w) && near(ch, h)) { try { mp.setPosition(px, py); } catch {} return; }
    if (!mp.isVisible()) {
      mp.setContentSize(Math.round(w), Math.round(h));
      mp.setPosition(px, py);
      return;
    }
    const dur = 260, step = 16;
    const t0 = Date.now();
    mp.__animTarget = { w, h, x: px, y: py };
    mp.__animTimer = setInterval(() => {
      try {
        if (!mp || mp.isDestroyed()) { clearInterval(mp.__animTimer); mp.__animTimer = null; mp.__animTarget = null; return; }
        let t = (Date.now() - t0) / dur;
        const e = (t >= 1) ? 1 : popupEase(t);
        if (t > 1) t = 1;
        mp.setContentSize(Math.round(cw + (w - cw) * e), Math.round(ch + (h - ch) * e));
        mp.setPosition(Math.round(cx + (px - cx) * e), Math.round(cy + (py - cy) * e));
        if (t >= 1) { clearInterval(mp.__animTimer); mp.__animTimer = null; mp.__animTarget = null; }
      } catch {
        try { clearInterval(mp.__animTimer); } catch {}
        try { mp.__animTimer = null; mp.__animTarget = null; } catch {}
      }
    }, step);
  } catch {}
}
function fitMusicPopup() {
  try {
    const mp = musicPopup;
    if (!mp || mp.isDestroyed()) return;
    mp.webContents.executeJavaScript(
      `(() => { const ane = document.getElementById('anesidora'); const el = ane || document.querySelector('.app'); const r = el ? el.getBoundingClientRect() : null; const bh = document.body ? document.body.scrollHeight : 0; return { w: Math.ceil(Math.max(r ? r.width : 0, document.body ? document.body.scrollWidth : 0)), h: Math.ceil(Math.max(r ? r.height : 0, bh)), kind: ane ? 'anesidora' : (el ? 'app' : 'doc') }; })();`
    ).then((s) => {
      try {
        if (!musicPopup || musicPopup.isDestroyed() || !s) return;
        const w = Math.max(220, Math.min(620, s.w || 0));
        // Calculator grows to its full content — no scrollbar on any tab,
        // Room included — but never past the display's work area. Anesidora
        // keeps its roomier cap.
        const cbNow = musicPopup.getContentBounds();
        const dispNow = screen.getDisplayMatching({ x: cbNow.x, y: cbNow.y, width: cbNow.width || 460, height: cbNow.height || 600 });
        const capH = s.kind === 'app'
          ? Math.max(300, ((dispNow.workArea && dispNow.workArea.height) || 820) - 8)
          : 820;
        const h = Math.max(220, Math.min(capH, s.h || 0));
        let tx = null, ty = null;
        const ref = musicPopup.__anchor;
        if (ref && ref.win && !ref.win.isDestroyed()) {
          const cb2 = ref.win.getContentBounds();
          const disp2 = screen.getDisplayMatching({ x: cb2.x, y: cb2.y, width: w, height: h });
          const wa2 = disp2.workArea;
          tx = Math.max(wa2.x, Math.min(cb2.x + ref.a.x + ref.a.width - w, wa2.x + wa2.width - w));
          ty = Math.max(wa2.y, Math.min(cb2.y + ref.a.y + 4, wa2.y + wa2.height - h));
        }
        animPopupTo(musicPopup, w, h, tx, ty);
      } catch {}
    }).catch(() => {});
  } catch {}
}
// Post-load sequence: fit first, then fade in — never flash an empty/gray
// window. Re-armed on every (re)load so a content swap re-fits too.
function armExtPopupLoad() {
  if (!musicPopup || musicPopup.isDestroyed()) return;
  let shown = false;
  const show = () => { if (shown) return; shown = true; fadeMusicPopup(); };
  musicPopup.webContents.once('did-finish-load', () => {
    // No scrollbar, ever: the calculator is sized to its content, and a
    // flashing gutter was the whole complaint. Anesidora additionally pins
    // overflow+bg so its login screens never show a light band.
    const anesidora = /anesidora/i.test(musicPopup.webContents.getURL());
    try {
      const hideGutter = anesidora
        ? 'html,body{overflow:hidden !important;background:#0e0e14 !important;} ::-webkit-scrollbar{display:none !important;}'
        : 'html,body{overflow:hidden !important;} ::-webkit-scrollbar{display:none !important;}';
      musicPopup.webContents.insertCSS(hideGutter).catch(() => {});
    } catch {}
    // Chrome shows its action popups as soon as they are fitted — the
    // calculator does the same; Anesidora's heavier popup keeps the longer
    // gray-flash delays it was tuned with.
    setTimeout(() => { try { fitMusicPopup(); } catch {} }, anesidora ? 350 : 150);
    setTimeout(show, anesidora ? 750 : 350);
    setTimeout(show, 2500);
    // Re-fit continuously while open: login/player screens differ in size.
    // 200ms catches content growth (a result box appearing) promptly; tab
    // switches additionally fire __CALC_FIT__ for an instant re-fit.
    try {
      if (musicPopup.__fitTimer) clearInterval(musicPopup.__fitTimer);
      musicPopup.__fitTimer = setInterval(() => {
        try { if (!musicPopup || musicPopup.isDestroyed() || !musicPopup.isVisible()) return; fitMusicPopup(); } catch {}
      }, 200);
    } catch {}
  });
}
function toggleAnchoredPopup(win, anchor, item) {
  if (!item || !item.popup) {
    // Extension gone while its popup is open: the button still closes it.
    if (musicPopup && !musicPopup.isDestroyed() && musicPopup.isVisible()) {
      if (Date.now() - musicOpenedAt < 350) return { ok: true, toggled: 'opened' };
      hideMusicPopupNow('toggle-btn');
      return { ok: true, toggled: 'closed' };
    }
    return { ok: false, reason: 'no player extension' };
  }
  const target = extPopupTarget(item);
  const a = (anchor && typeof anchor.x === 'number') ? anchor : { x: 100, y: 100, width: 30 };
  if (musicPopup && !musicPopup.isDestroyed() && musicPopup.isVisible()) {
    // Switch-bounce guard: a second click landing just after an open is
    // almost always one physical press, not a close request.
    if (Date.now() - musicOpenedAt < 350) return { ok: true, toggled: 'opened' };
    if (sameExtPage(musicPopup.webContents.getURL(), target)) {
      hideMusicPopupNow('toggle-btn');
      return { ok: true, toggled: 'closed' };
    }
    // Different popup while one is open (♪ up, click 🔢): swap the content
    // in place instead of closing — the load handler re-fits and re-fades.
    try { if (musicPopup.__fitTimer) { clearInterval(musicPopup.__fitTimer); musicPopup.__fitTimer = null; } } catch {}
    musicPopup.__anchor = { win, a };
    musicOpenedAt = Date.now();
    armExtPopupLoad();
    try { musicPopup.loadURL(target); } catch { /* ignore */ }
    return { ok: true, toggled: 'opened' };
  }
  if (musicPopup && !musicPopup.isDestroyed()) {
    // Persistent instance asleep: re-anchor under the button and wake it
    // instantly — reloading only when it is showing a different popup.
    try {
      musicPopup.__anchor = { win, a };
      const [w0, h0] = musicPopup.getContentSize();
      const cb0 = win.getContentBounds();
      const disp0 = screen.getDisplayMatching({ x: cb0.x, y: cb0.y, width: w0, height: h0 });
      const wa0 = disp0.workArea;
      musicPopup.setPosition(
        Math.round(Math.max(wa0.x, Math.min(cb0.x + a.x + a.width - w0, wa0.x + wa0.width - w0))),
        Math.round(Math.max(wa0.y, Math.min(cb0.y + a.y + 4, wa0.y + wa0.height - h0)))
      );
    } catch {}
    try {
      if (musicPopup.__fitTimer) clearInterval(musicPopup.__fitTimer);
      musicPopup.__fitTimer = setInterval(() => {
        try { if (!musicPopup || musicPopup.isDestroyed() || !musicPopup.isVisible()) return; fitMusicPopup(); } catch {}
      }, 200);
    } catch {}
    if (sameExtPage(musicPopup.webContents.getURL(), target)) {
      musicOpenedAt = Date.now();
      fadeMusicPopup();
      setTimeout(() => { try { fitMusicPopup(); } catch {} }, 250);
    } else {
      armExtPopupLoad();
      try { musicPopup.loadURL(target); } catch { /* ignore */ }
    }
    return { ok: true, toggled: 'opened' };
  }
  // Fresh window, anchored under the button.
  const cb = win.getContentBounds();
  const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: 350, height: 450 });
  const wa = disp.workArea;
  const px = Math.max(wa.x, Math.min(cb.x + a.x + a.width - 350, wa.x + wa.width - 350));
  const py = Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - 450));
  try {
    musicPopup = new BrowserWindow({
      width: 350, height: 450, x: Math.round(px), y: Math.round(py),
      frame: false, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false,
      show: false, parent: win, autoHideMenuBar: true,
      backgroundColor: '#131318',
      webPreferences: {
        session: ses(),
        contextIsolation: true,
        // Extension pages need full chrome.* (runtime messaging). Sandbox
        // breaks that and freezes the popup on hydrate.
        sandbox: false,
        backgroundThrottling: false,
      },
    });
  } catch {
    musicPopup = null;
    return { ok: false, reason: 'popup failed' };
  }
  musicPopup.webContents.setWindowOpenHandler(({ url: popupUrl }) => {
    try {
      const tab = views.get(activeIdOf(win));
      if (tab && tab.win === win) loadUrlOrHandoff(tab.view.webContents, popupUrl);
    } catch {}
    try { hideMusicPopupNow('ext-link'); } catch {}
    return { action: 'deny' };
  });
  // The popup page logs __CALC_FIT__ the instant a tab switches, so the
  // resize animates together with the content instead of waiting for the
  // size poll.
  try {
    musicPopup.webContents.on('console-message', ({ message }) => {
      try {
        if (message.includes('__CALC_FIT__')) fitMusicPopup();
      } catch {}
    });
  } catch {}
  musicPopup.on('blur', () => {
    if (musicPopup && !musicPopup.isDestroyed() && toolLocationPrompts.has(musicPopup.webContents)) return;
    // Blurs on an already-hidden window are meaningless (focus bookkeeping
    // noise) — never schedule hides from them.
    try { if (musicPopup && !musicPopup.isDestroyed() && !musicPopup.isVisible()) return; } catch {}
    // Delayed hide: a button click in flight toggles (and cancels) this
    // first, so the button never flickers — clicks elsewhere just hide.
    try {
      if (musicHideTimer) clearTimeout(musicHideTimer);
      musicHideTimer = setTimeout(() => { musicHideTimer = null; hideMusicPopupNow('blur-250'); }, 250);
    } catch {}
  });
  watchPanel(musicPopup, 'extension');
  musicPopup.on('closed', () => { try { if (musicPopup.__fitTimer) clearInterval(musicPopup.__fitTimer); } catch {} try { if (musicPopup.__animTimer) clearInterval(musicPopup.__animTimer); } catch {} musicPopup = null; musicClosedAt = Date.now(); clearToolbarActive(win); });
  musicPopup.__anchor = { win, a };
  armExtPopupLoad();
  try { musicPopup.loadURL(target); } catch { /* ignore */ }
  return { ok: true, toggled: 'opened' };
}
// Toolbar ♪ button: Anesidora's popup, else the first extension with one.
ipcMain.handle('media:toggle-player', (e, anchor) => {
  const win = winForEvent(e);
  if (!win) return { ok: false };
  const menu = extensionMenu();
  const item = menu.find((x) => /anesidora/i.test(x.name || '')) || menu.find((x) => x.popup);
  return toggleAnchoredPopup(win, anchor, item);
});
// Toolbar 🔢 button: open a named bundled extension's popup the same way.
ipcMain.handle('ext:toggle-popup', (e, name, anchor) => {
  const win = winForEvent(e);
  if (!win) return { ok: false };
  const q = String(name || '').toLowerCase();
  const item = q ? extensionMenu().find((x) => x.popup && String(x.name || '').toLowerCase().includes(q)) : null;
  return toggleAnchoredPopup(win, anchor, item);
});
// ---------------------------------------------------------------------------
// Toolbar 📺 button: Xumo Play TV popup. Same persistent-window idea as the
// music popup, but it is a real site window (Xumo sends X-Frame-Options:
// sameorigin, so it cannot live inside an extension page) sized for video,
// resizable, and it deliberately never hides on blur: TV keeps playing while
// you browse. The toolbar button toggles it; hiding never stops playback
// (pause in the player first if you want silence).
// ---------------------------------------------------------------------------
const TV_XUMO_BASE = 'https://play.xumo.com';
const TV_GUIDE_URL = 'file://' + path.join(__dirname, 'pages', 'tv.html').replace(/\\/g, '/');
const TV_W = 960;
const TV_H = 600;
let tvPopup = null;
let tvOpenedAt = 0;
function hideTvPopupNow() {
  try { if (tvPopup && !tvPopup.isDestroyed() && tvPopup.isVisible()) tvPopup.hide(); } catch {}
}
function fadeTvPopup() {
  try {
    if (!tvPopup || tvPopup.isDestroyed()) return;
    tvOpenedAt = Date.now();
    let op = 0;
    try { tvPopup.setOpacity(op); } catch {}
    try { tvPopup.show(); } catch {}
    const t = setInterval(() => {
      try {
        if (!tvPopup || tvPopup.isDestroyed() || !tvPopup.isVisible()) { clearInterval(t); return; }
        op += 0.14;
        if (op >= 1) { op = 1; clearInterval(t); }
        tvPopup.setOpacity(op);
      } catch { try { clearInterval(t); } catch {} }
    }, 16);
  } catch {}
}
function anchorTvPopup(win, a) {
  try {
    if (!tvPopup || tvPopup.isDestroyed()) return;
    const [w, h] = tvPopup.getContentSize();
    const cb = win.getContentBounds();
    const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: w, height: h });
    const wa = disp.workArea;
    tvPopup.setPosition(
      Math.round(Math.max(wa.x, Math.min(cb.x + a.x + a.width - w, wa.x + wa.width - w))),
      Math.round(Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - h)))
    );
  } catch {}
}
ipcMain.handle('tv:panel', (e, anchor) => {
  const win = winForEvent(e);
  if (!win) return { ok: false };
  const a = (anchor && typeof anchor.x === 'number') ? anchor : { x: 100, y: 100, width: 30 };
  if (tvPopup && !tvPopup.isDestroyed() && tvPopup.isVisible()) {
    // Switch-bounce guard: a second click landing just after an open is
    // almost always one physical press, not a close request.
    if (Date.now() - tvOpenedAt < 350) return { ok: true, toggled: 'opened' };
    hideTvPopupNow();
    return { ok: true, toggled: 'closed' };
  }
  if (tvPopup && !tvPopup.isDestroyed()) {
    // Persistent instance asleep: re-anchor and wake without reloading,
    // so the channel keeps playing straight through.
    tvPopup.__anchor = { win, a };
    anchorTvPopup(win, a);
    fadeTvPopup();
    return { ok: true, toggled: 'opened' };
  }
  const cb = win.getContentBounds();
  const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: TV_W, height: TV_H });
  const wa = disp.workArea;
  const px = Math.max(wa.x, Math.min(cb.x + a.x + a.width - TV_W, wa.x + wa.width - TV_W));
  const py = Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - TV_H));
  try {
    tvPopup = new BrowserWindow({
      width: TV_W, height: TV_H, x: Math.round(px), y: Math.round(py),
      frame: false, resizable: true, movable: true,
      minimizable: true, maximizable: true, fullscreenable: true,
      show: false, parent: win, autoHideMenuBar: true,
      backgroundColor: '#111111',
      webPreferences: {
        preload: path.join(__dirname, 'preload-tv.js'),
        session: ses(),
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
  } catch {
    tvPopup = null;
    return { ok: false, reason: 'popup failed' };
  }
  // Links that escape the player (login, help, external) open in a real tab;
  // the TV window itself stays put and keeps playing.
  tvPopup.webContents.setWindowOpenHandler(({ url: popupUrl }) => {
    try {
      const tab = views.get(activeIdOf(win));
      if (tab && tab.win === win) loadUrlOrHandoff(tab.view.webContents, popupUrl);
    } catch {}
    return { action: 'deny' };
  });
  watchPanel(tvPopup, 'tv');
  tvPopup.on('closed', () => { tvPopup = null; clearToolbarActive(win); });
  tvPopup.__anchor = { win, a };
  tvPopup.webContents.once('did-finish-load', () => { fadeTvPopup(); armTvBackButton(); });
  try {
    tvPopup.webContents.on('did-navigate', () => { try { armTvBackButton(); } catch {} });
    tvPopup.webContents.on('did-navigate-in-page', () => { try { armTvBackButton(); } catch {} });
  } catch {}
  try { tvPopup.loadURL(TV_GUIDE_URL); } catch { /* ignore */ }
  return { ok: true, toggled: 'opened' };
});
// Watch-page mode for the TV popup: the video fills the whole frameless
// window edge to edge with no scrollbars, plus a floating back button (the
// window has no address bar of its own). Xumo plays through JW Player, so the
// player node is pinned fixed over the viewport with an opaque backdrop that
// covers the surrounding page chrome. On the guide itself the CSS is removed
// again so the card grid keeps scrolling normally.
let tvWatchCssKey = null;
function armTvBackButton() {
  try {
    if (!tvPopup || tvPopup.isDestroyed()) return;
    const u = tvPopup.webContents.getURL() || '';
    if (!/^https:\/\/play\.xumo\.com\//i.test(u)) {
      try {
        if (tvWatchCssKey) tvPopup.webContents.removeInsertedCSS(tvWatchCssKey).catch(() => {});
      } catch {}
      tvWatchCssKey = null;
      return;
    }
    try {
      tvPopup.webContents.insertCSS(
        // The TV popup has its own guide + back button, so Xumo's site
        // header (logo + section nav) is redundant on every popup page.
        'header{display:none!important;}'
        + 'html,body{overflow:hidden!important;background:#000!important;}'
        + 'div#jw-player{position:fixed!important;inset:0!important;'
        + 'width:100vw!important;height:100vh!important;'
        + 'z-index:2147483646!important;background:#000!important;}'
        + 'div#jw-player.photon-hide-controls .jw-controls,'
        + 'div#jw-player.photon-hide-controls .jw-display{opacity:0!important;'
        + 'visibility:hidden!important;pointer-events:none!important;'
        + 'transition:opacity .4s ease,visibility .4s;}'
        // Live streams get the same full-player PiP toggle the movies and
        // episodes have: the button is already in the DOM, Xumo just hides
        // it on live, so un-hide it. It still follows the bar's own show
        // and hide behavior like every other control.
        + 'div#jw-player .jw-icon-pip{display:flex!important;visibility:visible!important;}'
      ).then((k) => { tvWatchCssKey = k; }).catch(() => {});
    } catch {}
    tvPopup.webContents.executeJavaScript(`(() => {
      const oldPip = document.getElementById('photon-tv-pip');
      if (oldPip) oldPip.remove();
      if (document.getElementById('photon-tv-back')) return 'exists';
      const b = document.createElement('button');
      b.id = 'photon-tv-back';
      b.textContent = '\\u2039 TV Guide';
      b.style.cssText = 'position:fixed;top:10px;left:10px;z-index:2147483647;'
        + 'background:rgba(17,17,20,.92);color:#fff;border:1px solid #05b2b6;border-radius:8px;'
        + 'font:600 13px Inter,"Segoe UI",sans-serif;padding:8px 14px;cursor:pointer;'
        + 'transition:opacity .45s ease;';
      document.documentElement.appendChild(b);
      b.addEventListener('click', () => { try { window.photon.tv.guide(); } catch (e) {} });
      // Live rendition readout so the forced top quality is visible: shows
      // the current level label (1080p, 720p, … or Auto) and refreshes on a
      // short poll. Display only, never clickable, fades with the rest.
      const q = document.createElement('span');
      q.id = 'photon-tv-q';
      q.style.cssText = 'position:fixed;top:10px;right:12px;z-index:2147483646;'
        + 'background:rgba(17,17,20,.92);color:#05b2b6;border:1px solid #05b2b6;border-radius:8px;'
        + 'font:600 12px Inter,"Segoe UI",sans-serif;padding:8px 12px;'
        + 'transition:opacity .45s ease;pointer-events:none;';
      document.documentElement.appendChild(q);
      const qUpd = () => {
        try {
          const jp = window.jwplayer && window.jwplayer();
          if (!jp || typeof jp.getQualityLevels !== 'function') { q.textContent = ''; return; }
          const lv = jp.getQualityLevels() || [];
          const c = jp.getCurrentQuality();
          const L = lv[c];
          q.textContent = (c === 0 || !L) ? 'Auto' : (L.label || '');
        } catch (e) {}
      };
      setInterval(qUpd, 2000);
      qUpd();
      // Fade out while video plays; any mouse movement brings it back.
      // Stays visible while paused so it is always reachable when needed.
      // The same idle timer also tucks away the player's own control bar,
      // in case its built-in auto-hide ever fails to kick in.
      let idleT = null;
      const player = () => document.getElementById('jw-player');
      const hide = () => {
        try {
          const v = document.querySelector('video');
          if (v && !v.paused) {
            b.style.opacity = '0'; b.style.pointerEvents = 'none';
            q.style.opacity = '0';
            const pl = player();
            if (pl) pl.classList.add('photon-hide-controls');
          }
        } catch (e) {}
      };
      const poke = () => {
        b.style.opacity = '1'; b.style.pointerEvents = 'auto';
        q.style.opacity = '1';
        try { const p = player(); if (p) p.classList.remove('photon-hide-controls'); } catch (e) {}
        if (idleT) clearTimeout(idleT);
        idleT = setTimeout(hide, 3000);
      };
      document.addEventListener('mousemove', poke, { passive: true });
      poke();
      // Always play the top quality level: Xumo defaults to Auto, which may
      // sit below the best rendition. Index 0 is Auto, so index 1 is the
      // highest rendition (resolution and frame rate alike). Re-applied
      // whenever the level list changes or playback (re)starts, on every
      // tab: live, movies and shows all use this same player.
      if (!window.__photonMaxQ) {
        window.__photonMaxQ = true;
        const jw = () => {
          try {
            const p = window.jwplayer && window.jwplayer();
            return (p && typeof p.getQualityLevels === 'function') ? p : null;
          } catch (e) { return null; }
        };
        const forceTop = () => {
          const p = jw();
          if (!p) return;
          try {
            const lv = p.getQualityLevels() || [];
            if (lv.length > 1 && p.getCurrentQuality() !== 1) {
              try { p.setCurrentQuality(1); } catch (e) {}
            }
          } catch (e) {}
        };
        // Captions off by default: applied on start/resume only, so turning
        // them on deliberately mid-play is respected.
        const noCaps = () => {
          const p = jw();
          if (!p || typeof p.setCurrentCaptions !== 'function') return;
          try { if (p.getCurrentCaptions() !== 0) p.setCurrentCaptions(0); } catch (e) {}
        };
        const applyPrefs = () => { forceTop(); noCaps(); };
        const armQ = () => {
          const p = jw();
          if (p && typeof p.on === 'function') {
            try { p.on('levels', applyPrefs); } catch (e) {}
            try { p.on('play', applyPrefs); } catch (e) {}
            try { p.on('captionsList', noCaps); } catch (e) {}
          }
        };
        const qt = setInterval(() => {
          try {
            if (window.jwplayer) { clearInterval(qt); applyPrefs(); armQ(); }
          } catch (e) {}
        }, 500);
        // Steady guard: the player may step quality down mid-stream; pull it
        // back to the top every 10s while playing. Captions are deliberately
        // left out here so a manual captions choice sticks.
        setInterval(() => {
          try {
            const v = document.querySelector('video');
            if (v && !v.paused) forceTop();
          } catch (e) {}
        }, 10000);
      }
      // Picture-in-picture follows the popup: entering PiP hides the window
      // behind it, leaving PiP (close box or "return to tab") brings the
      // window back exactly as it was. Only auto-shows when we auto-hid.
      if (!window.__photonPipSync) {
        window.__photonPipSync = true;
        const pipSync = () => {
          try { window.photon.tv.pipChanged(!!document.pictureInPictureElement); } catch (e) {}
        };
        const watchPip = () => {
          try {
            document.querySelectorAll('video').forEach((v) => {
              if (v.__photonPipWatched) return;
              v.__photonPipWatched = true;
              v.addEventListener('enterpictureinpicture', pipSync);
              v.addEventListener('leavepictureinpicture', pipSync);
            });
          } catch (e) {}
        };
        watchPip();
        try { new MutationObserver(watchPip).observe(document.documentElement, { childList: true, subtree: true }); } catch (e) {}
      }
      return 'added';
    })();`).catch(() => {});
  } catch {}
}
// Guide data comes from Xumo's own server-rendered pages (same JSON their
// web app boots from), fetched in the main process so page CORS rules never
// apply. Cached briefly; playback itself always happens in Xumo's player,
// which is also where DRM licenses are handled.
const TV_CACHE_MS = 15 * 60 * 1000;
let tvCache = { at: 0, data: null, years: {} };
function tvFetchHtml(urlPath) {
  return new Promise((resolve, reject) => {
    https.get(TV_XUMO_BASE + urlPath, { headers: { 'User-Agent': 'PhotonBrowser/1.0' } }, (res) => {
      if (res.statusCode !== 200) { try { res.resume(); } catch {} return reject(new Error('HTTP ' + res.statusCode)); }
      let body = '';
      res.on('data', (c) => {
        body += c;
        if (body.length > 8 * 1024 * 1024) { try { res.destroy(); } catch {} reject(new Error('response too large')); }
      });
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });
}
function tvNextData(html) {
  const i = html.indexOf('__NEXT_DATA__');
  if (i < 0) throw new Error('no guide data');
  const s = html.indexOf('>', i) + 1;
  const e = html.indexOf('</script>', s);
  if (s <= 0 || e < 0) throw new Error('no guide data');
  return JSON.parse(html.slice(s, e));
}
ipcMain.handle('tv:list', async () => {
  try {
    if (tvCache.data && Date.now() - tvCache.at < TV_CACHE_MS) {
      return { ok: true, cached: true, channels: tvCache.data.channels, movies: tvCache.data.movies, shows: tvCache.data.shows || [], yearCache: tvCache.years };
    }
    const [guideHtml, moviesHtml, showsHtml] = await Promise.all([tvFetchHtml('/live-guide'), tvFetchHtml('/free-movies'), tvFetchHtml('/tv-shows')]);
    const guide = tvNextData(guideHtml).props.pageProps.page;
    const genreName = {};
    ((guide && guide.genres) || []).forEach((g) => { genreName[g.id] = g.name; });
    const nowS = Date.now() / 1000;
    const channels = ((guide && guide.channels) || []).map((c) => {
      const progs = ((c.program || []).slice(0, 4)).map((p) => ({ title: p.title, starts: p.starts, ends: p.ends }));
      let nowP = '', nextP = '';
      for (const p of (c.program || [])) {
        if (p.starts <= nowS && nowS < p.ends) nowP = p.title;
        else if (p.starts > nowS && !nextP) nextP = p.title;
      }
      return {
        id: c.id, name: c.name, desc: c.description, genre: genreName[c.genre] || '',
        slug: c.slug, url: TV_XUMO_BASE + '/live-guide/' + c.slug,
        img: 'https://image.xumo.com/v1/channels/channel/' + c.id + '/400x225.webp?type=channelTile',
        now: nowP, next: nextP, programs: progs,
      };
    });
    const seenMovies = new Set();
    const movies = [];
    const seenShows = new Set();
    const shows = [];
    const rails = (tvNextData(moviesHtml).props.pageProps.page.rails) || [];
    for (const rail of rails) {
      for (const card of (rail.cards || [])) {
        if (!card || seenMovies.has(card.id)) continue;
        if (card.contentType !== 'MOVIE' && card.type !== 'free-movies') continue;
        seenMovies.add(card.id);
        const portrait = card.displayType === 'portrait';
        movies.push({
          id: card.id, title: card.title, slug: card.slug,
          url: TV_XUMO_BASE + '/' + (card.type || 'free-movies') + '/' + card.slug + '/' + card.id,
          img: card.image + (portrait ? '/250x375.webp' : '/400x225.webp'),
          portrait, runtime: card.runtime || 0,
        });
      }
    }
    const showRails = (tvNextData(showsHtml).props.pageProps.page.rails) || [];
    for (const rail of showRails) {
      for (const card of (rail.cards || [])) {
        if (!card || seenShows.has(card.id)) continue;
        if (card.contentType === 'MOVIE') continue;
        seenShows.add(card.id);
        const portrait = card.displayType !== 'landscape';
        shows.push({
          id: card.id, title: card.title, slug: card.slug,
          url: TV_XUMO_BASE + '/' + (card.type || 'tv-shows') + '/' + card.slug + '/' + card.id,
          img: card.image + (portrait ? '/250x375.webp' : '/400x225.webp'),
          portrait,
        });
      }
    }
    tvCache = { at: Date.now(), data: { channels, movies, shows }, years: tvCache.years };
    return { ok: true, cached: false, channels, movies, shows, yearCache: tvCache.years };
  } catch (err) { return { ok: false, reason: err && err.message }; }
});
ipcMain.handle('tv:year', async (_e, type, slug, id) => {
  try {
    // Called as year(slug, id) from older callers: default to movies.
    if (id === undefined) { id = slug; slug = type; type = 'free-movies'; }
    const key = String(id || '');
    if (key && tvCache.years[key]) return { ok: true, year: tvCache.years[key], cached: true };
    const kind = String(type || 'free-movies').replace(/[^a-z-]/g, '') || 'free-movies';
    const html = await tvFetchHtml('/' + kind + '/' + encodeURIComponent(String(slug || '')) + '/' + encodeURIComponent(key));
    const entity = tvNextData(html).props.pageProps.page.entity;
    const year = (entity && entity.year) || null;
    if (key && year) tvCache.years[key] = year;
    return { ok: true, year };
  } catch (err) { return { ok: false, reason: err && err.message }; }
});
let tvSeasonsCache = {};
ipcMain.handle('tv:seasons', async (_e, slug, id) => {
  try {
    const key = String(id || '');
    if (key && tvSeasonsCache[key] && Date.now() - tvSeasonsCache[key].at < TV_CACHE_MS) {
      return { ok: true, cached: true, seasons: tvSeasonsCache[key].seasons };
    }
    const html = await tvFetchHtml('/tv-shows/' + encodeURIComponent(String(slug || '')) + '/' + encodeURIComponent(key));
    const entity = tvNextData(html).props.pageProps.page.entity;
    const seasons = ((entity && entity.seasons) || []).map((s) => ({
      name: (s.category && s.category.name) || ('Season ' + ((s.season && s.season.number) || '')),
      episodes: ((s.cards) || []).map((c) => ({
        id: c.id, title: c.title, desc: c.description,
        season: (c.season && c.season.number) || (s.season && s.season.number) || '',
        number: (c.episode && c.episode.number) || '',
        duration: c.duration || 0,
        img: c.image ? c.image + '/400x225.webp' : '',
        url: TV_XUMO_BASE + '/tv-shows/' + encodeURIComponent(String(slug || '')) + '/' + c.id,
      })),
    })).filter((s) => s.episodes.length);
    if (key) tvSeasonsCache[key] = { at: Date.now(), seasons };
    return { ok: true, seasons };
  } catch (err) { return { ok: false, reason: err && err.message }; }
});
// Series episodes have no playable URL of their own: the episode cards on
// the Xumo series page play inline when clicked. So playing an episode means
// opening the series page and clicking its card, then letting Xumo's player
// take over exactly as if the user had clicked it themselves.
function tvClickEpisode(epTitle) {
  try {
    if (!tvPopup || tvPopup.isDestroyed()) return;
    tvPopup.webContents.executeJavaScript(`(() => {
      const want = ${JSON.stringify(String(epTitle || ''))}.toLowerCase();
      const cards = [...document.querySelectorAll('.entity-episodes a[role=button]')];
      const hit = cards.find((a) => (a.getAttribute('aria-label') || '').toLowerCase().startsWith(want))
        || cards.find((a) => (a.getAttribute('aria-label') || '').toLowerCase().includes(want));
      if (!hit) return 'no-card';
      try { hit.scrollIntoView({ block: 'center' }); } catch (e) {}
      hit.click();
      return 'clicked:' + (hit.getAttribute('aria-label') || '').slice(0, 40);
    })();`).then((r) => {
      console.log('[tv] episode click ->', r);
    }).catch(() => {});
  } catch {}
}
// Click as soon as the episode cards exist instead of after a fixed delay:
// polls the page so fast loads start instantly while slow ones keep retrying.
function tvPollClickEpisode(epTitle) {
  try {
    if (!tvPopup || tvPopup.isDestroyed()) return;
    const t0 = Date.now();
    const timer = setInterval(() => {
      try {
        if (!tvPopup || tvPopup.isDestroyed()) { clearInterval(timer); return; }
        if (Date.now() - t0 > 15000) { clearInterval(timer); console.log('[tv] episode cards never appeared'); return; }
        tvPopup.webContents.executeJavaScript(
          `(() => document.querySelectorAll('.entity-episodes a[role=button]').length)();`
        ).then((n) => {
          if (n > 0) { clearInterval(timer); tvClickEpisode(epTitle); }
        }).catch(() => {});
      } catch { try { clearInterval(timer); } catch {} }
    }, 500);
  } catch {}
}
ipcMain.handle('tv:play-episode', (e, showSlug, showId, epTitle) => {
  try {
    const seriesUrl = TV_XUMO_BASE + '/tv-shows/' + encodeURIComponent(String(showSlug || '')) + '/' + encodeURIComponent(String(showId || ''));
    if (!tvPopup || tvPopup.isDestroyed()) return { ok: false, reason: 'TV closed' };
    const cur = tvPopup.webContents.getURL() || '';
    const go = () => {
      try {
        tvPopup.webContents.once('did-finish-load', () => {
          tvPollClickEpisode(epTitle);
        });
        tvPopup.loadURL(seriesUrl);
      } catch (err) { return { ok: false, reason: err && err.message }; }
    };
    if (cur.split('#')[0].split('?')[0].replace(/\/$/, '') === seriesUrl) {
      tvPollClickEpisode(epTitle);
      return { ok: true, alreadyThere: true };
    }
    go();
    return { ok: true };
  } catch (err) { return { ok: false, reason: err && err.message }; }
});
ipcMain.handle('tv:watch', (e, url) => {
  try {
    const s = String(url || '');
    if (!/^https:\/\/play\.xumo\.com\//i.test(s)) return { ok: false, reason: 'not a Xumo URL' };
    if (tvPopup && !tvPopup.isDestroyed()) { try { tvPopup.loadURL(s); return { ok: true }; } catch (err) { return { ok: false, reason: err && err.message }; } }
    return { ok: false, reason: 'TV closed' };
  } catch (err) { return { ok: false, reason: err && err.message }; }
});
ipcMain.handle('tv:guide', () => {
  try {
    if (tvPopup && !tvPopup.isDestroyed()) { try { tvPopup.loadURL(TV_GUIDE_URL); return { ok: true }; } catch (err) { return { ok: false, reason: err && err.message }; } }
    return { ok: false, reason: 'TV closed' };
  } catch (err) { return { ok: false, reason: err && err.message }; }
});
// PiP follow mode: entering PiP hides the popup behind the floating window;
// leaving PiP brings it back only when we were the ones who hid it, so a
// manually closed popup stays closed.
ipcMain.handle('tv:pip-changed', (e, inPip) => {
  try {
    if (!tvPopup || tvPopup.isDestroyed()) return { ok: false };
    if (inPip) {
      if (tvPopup.isVisible()) {
        tvPopup.__pipAutoHidden = true;
        hideTvPopupNow();
      }
      return { ok: true, toggled: 'closed' };
    }
    if (tvPopup.__pipAutoHidden) {
      tvPopup.__pipAutoHidden = false;
      try {
        const ref = tvPopup.__anchor;
        const pw = ref && ref.win;
        if (pw && !pw.isDestroyed()) {
          // The browser may sit minimized behind the PiP window: a child
          // popup shown over a minimized parent comes back stuck, so recall
          // the parent first and re-anchor under the button to stay in sync.
          if (pw.isMinimized()) pw.restore();
          anchorTvPopup(pw, ref.a);
        }
      } catch {}
      fadeTvPopup();
      return { ok: true, toggled: 'opened' };
    }
    return { ok: true, toggled: tvPopup.isVisible() ? 'opened' : 'closed' };
  } catch (err) { return { ok: false }; }
});
// Visibility + URL query so callers can act without blind-toggling.
ipcMain.handle('tv:state', () => {
  try {
    if (tvPopup && !tvPopup.isDestroyed()) {
      return { ok: true, visible: tvPopup.isVisible(), url: tvPopup.webContents.getURL() };
    }
    return { ok: true, visible: false, url: null };
  } catch (err) { return { ok: false }; }
});

// ---------------------------------------------------------------------------
// Toolbar 📄 button: LibreOffice popup — the bundled LibreOffice Portable
// (the whole App\libreoffice tree, shipped as resources/libreoffice) shown as
// a TV-style persistent anchored popup: six module tiles plus Open file…,
// every click spawning soffice.exe detached in its own OS window with an
// isolated -env:UserInstallation profile beside the install, so nothing is
// ever installed into Windows and the normal LibreOffice profile stays
// untouched. Like TV, the popup only hides on its own toggle.
// ---------------------------------------------------------------------------
const LO_MODULES = {
  writer: '--writer',
  calc: '--calc',
  impress: '--impress',
  draw: '--draw',
  math: '--math',
  base: '--base',
};
function loRootDir() {
  const cands = [
    path.join(process.resourcesPath || '', 'libreoffice'),
    path.join(__dirname, 'third-party', 'libreoffice'),
    path.join(__dirname, 'libreoffice'),
    'C:\\Users\\Admin\\Downloads\\LibreOfficePortable\\App\\libreoffice',
  ].filter(Boolean);
  for (const c of cands) {
    try { if (fs.existsSync(path.join(c, 'program', 'soffice.exe'))) return c; } catch { /* keep looking */ }
  }
  return null;
}
function loProfileUrl() {
  const root = loRootDir();
  const prof = root
    ? path.join(path.dirname(root), 'lo-profile')
    : path.join(app.getPath('userData'), 'lo-profile');
  return 'file:///' + path.resolve(prof).replace(/\\/g, '/');
}
// LibreOffice 26.2 aborts at startup on this machine's Vulkan path (the
// known Skia/Vulkan fallback bug — exit 0xC0000409 with "Failed vulkan
// call ... QueueSubmit" on stderr). The profile flag below is one layer of
// defense; the primary one is VK_ICD_FILENAMES in spawnSoffice(). A
// one-shot seed is not enough anyway: after a successful run LO rewrites
// registrymodifications.xcu and flips ForceSkiaRaster back to false, so the
// next launch would abort again. Upsert the flag on every spawn instead —
// rewrite false→true in place (keeping every other user setting) and inject
// the item if the prop is missing entirely.
function ensureLoProfileSeeded() {
  const root = loRootDir();
  if (!root) return;
  const xcu = path.join(path.dirname(root), 'lo-profile', 'user', 'registrymodifications.xcu');
  const ITEM = '<item oor:path="/org.openoffice.OfficeCommon/VCL"><prop oor:name="ForceSkiaRaster" oor:op="fuse"><value>true</value></prop></item>';
  try {
    fs.mkdirSync(path.dirname(xcu), { recursive: true });
    let cur = '';
    try { cur = fs.readFileSync(xcu, 'utf8'); } catch { /* first run */ }
    if (!cur) {
      fs.writeFileSync(xcu,
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
        ITEM +
        '<item oor:path="/org.openoffice.OfficeCommon/VCL"><prop oor:name="ForceSkia" oor:op="fuse"><value>false</value></prop></item>' +
        '<item oor:path="/org.openoffice.OfficeCommon/Misc"><prop oor:name="UseOpenCL" oor:op="fuse"><value>false</value></prop></item>' +
        '</oor:items>\n', 'utf8');
      return;
    }
    let next = cur.replace(
      /(<prop oor:name="ForceSkiaRaster" oor:op="fuse"><value>)false(<\/value>)/g,
      '$1true$2'
    );
    if (!/oor:name="ForceSkiaRaster"/.test(next)) {
      next = next.replace('</oor:items>', ITEM + '</oor:items>');
    }
    if (next !== cur) fs.writeFileSync(xcu, next, 'utf8');
  } catch { /* ignore */ }
}
function spawnSoffice(args) {
  const root = loRootDir();
  if (!root) return { ok: false, reason: 'LibreOffice files are missing from this build.' };
  try {
    ensureLoProfileSeeded();
    // LibreOffice 26.2's Skia/Vulkan init on this machine (Radeon Pro 580)
    // crashes nondeterministically: QueueSubmit returns device-lost and
    // soffice.bin aborts 0xC0000409 — ~1 launch in 3 died even with
    // ForceSkiaRaster, SAL_DISABLE_VULKAN, SAL_FORCEGL and
    // SAL_USE_VCLPLUGIN=skia all set (SAL_USE_VCLPLUGIN=gen died 4/4 —
    // the plugin choice is not the lever). The reliable lever is the
    // Vulkan loader's ICD manifest list: pointing VK_ICD_FILENAMES at a
    // nonexistent json makes the loader fail Vulkan at init (clean, before
    // any device is created) so Skia falls back to GL/raster and the
    // device-lost path never runs — 5/5 launches survived packaged, and
    // the UI renders (verified by screenshot). Scoped to the child only;
    // the browser and every other app keep their own GPU settings.
    const noIcd = path.join(app.getPath('userData'), 'no-vulkan-icd.json');
    const child = spawn(
      path.join(root, 'program', 'soffice.exe'),
      ['-env:UserInstallation=' + loProfileUrl()].concat(args),
      {
        cwd: path.join(root, 'program'),
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        env: Object.assign({}, process.env, { VK_ICD_FILENAMES: noIcd }),
      }
    );
    child.on('error', () => { /* surfaced as no-window; LO itself reports real errors */ });
    child.unref();
    return { ok: true };
  } catch (e) { return { ok: false, reason: (e && e.message) || 'could not start soffice' }; }
}
ipcMain.handle('lo:state', () => {
  const root = loRootDir();
  return { ok: !!root, root: root || null };
});
ipcMain.handle('lo:launch', (_e, req) => {
  const r = (req && typeof req === 'object') ? req : {};
  if (r.file) {
    const f = String(r.file);
    if (!fs.existsSync(f)) return { ok: false, reason: 'File not found.' };
    return spawnSoffice([f]);
  }
  const flag = LO_MODULES[String(r.module || '').toLowerCase()];
  if (!flag) return { ok: false, reason: 'Unknown LibreOffice module.' };
  return spawnSoffice([flag]);
});
ipcMain.handle('lo:pick', async (e) => {
  const opts = {
    title: 'Open a document in LibreOffice',
    properties: ['openFile'],
    filters: [
      {
        name: 'Documents & spreadsheets',
        extensions: ['odt', 'doc', 'docx', 'rtf', 'txt', 'pdf', 'ods', 'xlsx', 'xls', 'csv',
          'odp', 'ppt', 'pptx', 'odg', 'odf', 'odm', 'odb', 'sxw', 'sxc', 'sxi'],
      },
      { name: 'All files', extensions: ['*'] },
    ],
  };
  try {
    const win = winForEvent(e);
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    return spawnSoffice([r.filePaths[0]]);
  } catch (e2) { return { ok: false, reason: (e2 && e2.message) || 'picker failed' }; }
});
const LO_POPUP_URL = 'file://' + path.join(__dirname, 'pages', 'libreoffice.html').replace(/\\/g, '/');
const LO_W = 420;
const LO_H = 540;
let loPopup = null;
let loOpenedAt = 0;
function hideLoPopupNow() {
  try { if (loPopup && !loPopup.isDestroyed() && loPopup.isVisible()) loPopup.hide(); } catch { /* ignore */ }
}
function fadeLoPopup() {
  try {
    if (!loPopup || loPopup.isDestroyed()) return;
    loOpenedAt = Date.now();
    let op = 0;
    try { loPopup.setOpacity(op); } catch { /* ignore */ }
    try { loPopup.show(); } catch { /* ignore */ }
    const t = setInterval(() => {
      try {
        if (!loPopup || loPopup.isDestroyed() || !loPopup.isVisible()) { clearInterval(t); return; }
        op += 0.14;
        if (op >= 1) { op = 1; clearInterval(t); }
        loPopup.setOpacity(op);
      } catch { try { clearInterval(t); } catch { /* ignore */ } }
    }, 16);
  } catch { /* ignore */ }
}
function anchorLoPopup(win, a) {
  try {
    if (!loPopup || loPopup.isDestroyed()) return;
    const [w, h] = loPopup.getContentSize();
    const cb = win.getContentBounds();
    const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: w, height: h });
    const wa = disp.workArea;
    loPopup.setPosition(
      Math.round(Math.max(wa.x, Math.min(cb.x + a.x + a.width - w, wa.x + wa.width - w))),
      Math.round(Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - h)))
    );
  } catch { /* ignore */ }
}
ipcMain.handle('lo:panel', (e, anchor) => {
  const win = winForEvent(e);
  if (!win) return { ok: false };
  const a = (anchor && typeof anchor.x === 'number') ? anchor : { x: 100, y: 100, width: 30 };
  if (loPopup && !loPopup.isDestroyed() && loPopup.isVisible()) {
    // Switch-bounce guard, same as TV: a quick double render is one press.
    if (Date.now() - loOpenedAt < 350) return { ok: true, toggled: 'opened' };
    hideLoPopupNow();
    return { ok: true, toggled: 'closed' };
  }
  if (loPopup && !loPopup.isDestroyed()) {
    // Persistent instance asleep: re-anchor and wake without reloading.
    loPopup.__anchor = { win, a };
    anchorLoPopup(win, a);
    fadeLoPopup();
    return { ok: true, toggled: 'opened' };
  }
  const cb = win.getContentBounds();
  const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: LO_W, height: LO_H });
  const wa = disp.workArea;
  const px = Math.max(wa.x, Math.min(cb.x + a.x + a.width - LO_W, wa.x + wa.width - LO_W));
  const py = Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - LO_H));
  try {
    loPopup = new BrowserWindow({
      width: LO_W, height: LO_H, x: Math.round(px), y: Math.round(py),
      frame: false, resizable: false, movable: true,
      minimizable: false, maximizable: false, fullscreenable: false,
      show: false, parent: win, autoHideMenuBar: true,
      backgroundColor: '#111114',
      webPreferences: {
        preload: path.join(__dirname, 'preload-lo.js'),
        session: ses(),
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
  } catch {
    loPopup = null;
    return { ok: false, reason: 'popup failed' };
  }
  watchPanel(loPopup, 'office');
  loPopup.on('closed', () => { loPopup = null; clearToolbarActive(win); });
  loPopup.__anchor = { win, a };
  loPopup.webContents.once('did-finish-load', () => { fadeLoPopup(); });
  try { loPopup.loadURL(LO_POPUP_URL); } catch { /* ignore */ }
  return { ok: true, toggled: 'opened' };
});

// ---------------------------------------------------------------------------
// Image & text converter popup: same persistent frameless panel shape as the
// TV/LibreOffice popups, content is the bundled Quick Image Converter page
// (extensions/quick-image-converter — also seeded as a WebExtension so the
// Extensions page manages it like any other). The page loads from the
// extension's own origin so chrome.runtime.getURL resolves the tesseract
// worker/lang paths, the AVIF wasm import runs under the manifest's
// wasm-unsafe-eval CSP and the OCR traineddata fetch is same-origin — the
// three things a file:// load cannot do. Falls back to the unpacked file://
// copy when the extension is disabled or removed: every canvas format still
// converts there, only AVIF and OCR degrade.
// ---------------------------------------------------------------------------
function imgConvFile() {
  // extensions/**/* is asarUnpack'd: prefer the real on-disk copy (cleaner
  // worker + dynamic-import resolution), fall back to the asar path.
  try {
    const unpackedRoot = app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked');
    const p = path.join(unpackedRoot, 'extensions', 'quick-image-converter', 'converter.html');
    if (fs.existsSync(p)) return p;
  } catch { /* ignore */ }
  return path.join(__dirname, 'extensions', 'quick-image-converter', 'converter.html');
}
function imgConvUrl() {
  try {
    const exts = ses().extensions.getAllExtensions();
    const ext = (Array.isArray(exts) ? exts : []).find((x) =>
      x && x.id && /quick image converter/i.test(String((x && x.manifest && x.manifest.name) || '')));
    if (ext) return 'chrome-extension://' + ext.id + '/converter.html';
  } catch { /* ignore */ }
  return 'file://' + imgConvFile().replace(/\\/g, '/');
}
// ---------------------------------------------------------------------------
// Local AI Upscaler (extensions/local-ai-upscaler): a persistent frameless
// popup panel exactly like the Quick Image Converter (fade in, right-aligned
// clamp under the toolbar button, re-anchor-and-wake without reload so a
// half-finished upscale comes straight back, closed-resets-state, painted-in
// close X). The extension's own action can never be its entry point here -
// Electron fires no action.onClicked and has no chrome.tabs.* - and the app
// page fetches its network weights through chrome.runtime.getURL, so it loads
// from the extension's own origin or not at all.
// ---------------------------------------------------------------------------
function upsUrl() {
  try {
    const exts = ses().extensions.getAllExtensions();
    const ext = (Array.isArray(exts) ? exts : []).find((x) =>
      x && x.id && /local ai upscaler/i.test(String((x && x.manifest && x.manifest.name) || '')));
    if (ext) return 'chrome-extension://' + ext.id + '/app.html';
  } catch { /* ignore */ }
  return null;
}
const UPS_W = 860;
const UPS_H = 740;
let upsPopup = null;
let upsOpenedAt = 0;
function hideUpsPopupNow() {
  try { if (upsPopup && !upsPopup.isDestroyed() && upsPopup.isVisible()) upsPopup.hide(); } catch { /* ignore */ }
}
function fadeUpsPopup() {
  try {
    if (!upsPopup || upsPopup.isDestroyed()) return;
    upsOpenedAt = Date.now();
    let op = 0;
    try { upsPopup.setOpacity(op); } catch { /* ignore */ }
    try { upsPopup.show(); } catch { /* ignore */ }
    const t = setInterval(() => {
      try {
        if (!upsPopup || upsPopup.isDestroyed() || !upsPopup.isVisible()) { clearInterval(t); return; }
        op += 0.14;
        if (op >= 1) { op = 1; clearInterval(t); }
        upsPopup.setOpacity(op);
      } catch { try { clearInterval(t); } catch { /* ignore */ } }
    }, 16);
  } catch { /* ignore */ }
}
function anchorUpsPopup(win, a) {
  try {
    if (!upsPopup || upsPopup.isDestroyed()) return;
    const [w, h] = upsPopup.getContentSize();
    const cb = win.getContentBounds();
    const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: w, height: h });
    const wa = disp.workArea;
    upsPopup.setPosition(
      Math.round(Math.max(wa.x, Math.min(cb.x + a.x + a.width - w, wa.x + wa.width - w))),
      Math.round(Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - h)))
    );
  } catch { /* ignore */ }
}
ipcMain.handle('ups:panel', (e, anchor) => {
  const win = winForEvent(e);
  if (!win) return { ok: false };
  const url = upsUrl();
  if (!url) return { ok: false, reason: 'not-loaded' };
  const a = (anchor && typeof anchor.x === 'number') ? anchor : { x: 100, y: 100, width: 30 };
  if (upsPopup && !upsPopup.isDestroyed() && upsPopup.isVisible()) {
    // Switch-bounce guard, same as the converter: a quick double click is one press.
    if (Date.now() - upsOpenedAt < 350) return { ok: true, toggled: 'opened' };
    hideUpsPopupNow();
    return { ok: true, toggled: 'closed' };
  }
  if (upsPopup && !upsPopup.isDestroyed()) {
    // Persistent instance asleep: re-anchor and wake without reloading, so a
    // half-finished upscale comes straight back.
    upsPopup.__anchor = { win, a };
    anchorUpsPopup(win, a);
    fadeUpsPopup();
    return { ok: true, toggled: 'opened' };
  }
  const cb = win.getContentBounds();
  const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: UPS_W, height: UPS_H });
  const wa = disp.workArea;
  const px = Math.max(wa.x, Math.min(cb.x + a.x + a.width - UPS_W, wa.x + wa.width - UPS_W));
  const py = Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - UPS_H));
  try {
    upsPopup = new BrowserWindow({
      width: UPS_W, height: UPS_H, x: Math.round(px), y: Math.round(py),
      frame: false, resizable: true, movable: true,
      minimizable: true, maximizable: true, fullscreenable: true,
      show: false, parent: win, autoHideMenuBar: true,
      backgroundColor: '#0e0e14',
      webPreferences: {
        session: ses(),
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
  } catch {
    upsPopup = null;
    return { ok: false, reason: 'popup failed' };
  }
  watchPanel(upsPopup, 'upscaler');
  upsPopup.on('closed', () => {
    upsPopup = null;
    clearToolbarActive(win);
  });
  upsPopup.__anchor = { win, a };
  upsPopup.webContents.once('did-finish-load', () => {
    fadeUpsPopup();
    injectPopupCloseX(upsPopup.webContents, 0);
  });
  try { upsPopup.loadURL(url); } catch { /* ignore */ }
  // Start the X immediately too (the retry loop waits for document.body):
  // the page is a 650KB app bundle and did-finish-load lands late enough to
  // read as a delayed X.
  injectPopupCloseX(upsPopup.webContents, 0);
  return { ok: true, toggled: 'opened' };
});
const IMGCONV_W = 860;
const IMGCONV_H = 740;
let imgconvPopup = null;
let imgconvOpenedAt = 0;
function hideImgConvPopupNow() {
  try { if (imgconvPopup && !imgconvPopup.isDestroyed() && imgconvPopup.isVisible()) imgconvPopup.hide(); } catch { /* ignore */ }
}
function fadeImgConvPopup() {
  try {
    if (!imgconvPopup || imgconvPopup.isDestroyed()) return;
    imgconvOpenedAt = Date.now();
    let op = 0;
    try { imgconvPopup.setOpacity(op); } catch { /* ignore */ }
    try { imgconvPopup.show(); } catch { /* ignore */ }
    const t = setInterval(() => {
      try {
        if (!imgconvPopup || imgconvPopup.isDestroyed() || !imgconvPopup.isVisible()) { clearInterval(t); return; }
        op += 0.14;
        if (op >= 1) { op = 1; clearInterval(t); }
        imgconvPopup.setOpacity(op);
      } catch { try { clearInterval(t); } catch { /* ignore */ } }
    }, 16);
  } catch { /* ignore */ }
}
function anchorImgConvPopup(win, a) {
  try {
    if (!imgconvPopup || imgconvPopup.isDestroyed()) return;
    const [w, h] = imgconvPopup.getContentSize();
    const cb = win.getContentBounds();
    const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: w, height: h });
    const wa = disp.workArea;
    imgconvPopup.setPosition(
      Math.round(Math.max(wa.x, Math.min(cb.x + a.x + a.width - w, wa.x + wa.width - w))),
      Math.round(Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - h)))
    );
  } catch { /* ignore */ }
}
// The X button in a frameless popup's top-right corner: the window has no OS
// close control, and maximized it sits on top of the toolbar toggle, so every
// popup gets the same painted-in chip. The first one was built for the image
// converter (converter.html stays verbatim; styled from the page's own theme
// vars so light/dark track automatically, hover red like an error color) and
// is reused everywhere else: the click runs window.close(), which on these
// standalone BrowserWindows fires the closed handler and resets the popup's
// state. The page styles may fight a raw button (converter.html gives every
// button padding:9px 16px, which inside a 34px box pins the glyph off to the
// right), so the injection resets padding and flex-centers instead; the 1px
// bottom pad shifts flush-baseline ink (font ascent 16 / descent 4) up to the
// true middle.
const PHOTON_CLOSE_X_SCRIPT = `(() => {
  if (document.getElementById('photon-close-x')) return true;
  if (!document.body) return false;
  const b = document.createElement('button');
  b.id = 'photon-close-x';
  b.type = 'button';
  b.title = 'Close';
  b.setAttribute('aria-label', 'Close');
  b.textContent = '\u2715';
  b.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647;'
    + 'width:34px;height:34px;border-radius:9px;cursor:pointer;'
    + 'padding:0 0 1px 0;display:flex;align-items:center;justify-content:center;'
    + 'font:15px/1 system-ui,sans-serif;'
    + 'background:var(--card,#fff);color:var(--text,#1c1f26);'
    + 'border:1px solid var(--border,#d9dde5);';
  const bg0 = b.style.background, fg0 = b.style.color, bd0 = b.style.borderColor;
  b.addEventListener('mouseenter', () => { b.style.background = '#d33'; b.style.color = '#fff'; b.style.borderColor = '#d33'; });
  b.addEventListener('mouseleave', () => { b.style.background = bg0; b.style.color = fg0; b.style.borderColor = bd0; });
  b.addEventListener('click', () => { try { window.close(); } catch {} });
  document.body.appendChild(b);
  return true;
})()`;
// Paint the close X over the frame's own Chromium DevTools channel instead of
// Electron's frame glue: a preload on a chrome-extension:// frame dies before
// it runs (the sandboxed renderer bootstrap throws "binding.startupData is
// null") and webContents.executeJavaScript never settles on the first boot
// after a fresh install, while this channel evaluates fine on every boot.
// Attach briefly per attempt, retry while the page settles, and leave any
// externally attached client (an open debug session) alone.
function injectPopupCloseX(wc, tries) {
  if (!wc || wc.isDestroyed()) return;
  const retry = () => { if (tries < 10) setTimeout(() => injectPopupCloseX(wc, tries + 1), 300); };
  let attachedHere = false;
  try {
    if (wc.debugger.isAttached()) { retry(); return; }
    wc.debugger.attach('1.3');
    attachedHere = true;
    wc.debugger.sendCommand('Runtime.evaluate', { expression: PHOTON_CLOSE_X_SCRIPT, returnByValue: true })
      .then((r) => {
        try { if (attachedHere) wc.debugger.detach(); } catch { /* ignore */ }
        if (!(r && r.result && r.result.value === true)) retry();
      })
      .catch(() => {
        try { if (attachedHere) wc.debugger.detach(); } catch { /* ignore */ }
        retry();
      });
  } catch {
    try { if (attachedHere) wc.debugger.detach(); } catch { /* ignore */ }
    retry();
  }
}
// A popup's X click (or any scripted close) never moves OS focus, so the
// window-focus listener that normally drops the toolbar buttons' .active
// classes never runs - drop them explicitly here instead. The window renderer
// is a file:// page where Electron's executeJavaScript works fine.
function clearToolbarActive(win) {
  try {
    if (!win || win.isDestroyed()) return;
    win.webContents.executeJavaScript(`(() => { for (const id of ['musicbtn','tvbtn','lobtn','imgconvbtn','upsbtn','transferbtn','calcbtn','torrentbtn','dlbtn','lockbtn']) { const b = document.getElementById(id); if (b) b.classList.remove('active'); } return true; })()`, true)
      .catch(() => { /* ignore */ });
  } catch { /* ignore */ }
}
ipcMain.handle('imgconv:panel', (e, anchor) => {
  const win = winForEvent(e);
  if (!win) return { ok: false };
  const a = (anchor && typeof anchor.x === 'number') ? anchor : { x: 100, y: 100, width: 30 };
  if (imgconvPopup && !imgconvPopup.isDestroyed() && imgconvPopup.isVisible()) {
    // Switch-bounce guard, same as TV/LO: a quick double click is one press.
    if (Date.now() - imgconvOpenedAt < 350) return { ok: true, toggled: 'opened' };
    hideImgConvPopupNow();
    return { ok: true, toggled: 'closed' };
  }
  if (imgconvPopup && !imgconvPopup.isDestroyed()) {
    // Persistent instance asleep: re-anchor and wake without reloading, so a
    // half-converted list comes straight back.
    imgconvPopup.__anchor = { win, a };
    anchorImgConvPopup(win, a);
    fadeImgConvPopup();
    return { ok: true, toggled: 'opened' };
  }
  const cb = win.getContentBounds();
  const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: IMGCONV_W, height: IMGCONV_H });
  const wa = disp.workArea;
  const px = Math.max(wa.x, Math.min(cb.x + a.x + a.width - IMGCONV_W, wa.x + wa.width - IMGCONV_W));
  const py = Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - IMGCONV_H));
  try {
    imgconvPopup = new BrowserWindow({
      width: IMGCONV_W, height: IMGCONV_H, x: Math.round(px), y: Math.round(py),
      frame: false, resizable: true, movable: true,
      minimizable: true, maximizable: true, fullscreenable: true,
      show: false, parent: win, autoHideMenuBar: true,
      backgroundColor: '#14161a',
      webPreferences: {
        session: ses(),
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
  } catch {
    imgconvPopup = null;
    return { ok: false, reason: 'popup failed' };
  }
  watchPanel(imgconvPopup, 'converter');
  imgconvPopup.on('closed', () => {
    imgconvPopup = null;
    clearToolbarActive(win);
  });
  imgconvPopup.__anchor = { win, a };
  imgconvPopup.webContents.once('did-finish-load', () => {
    fadeImgConvPopup();
    injectPopupCloseX(imgconvPopup.webContents, 0);
  });
  try { imgconvPopup.loadURL(imgConvUrl()); } catch { /* ignore */ }
  return { ok: true, toggled: 'opened' };
});

// ---------------------------------------------------------------------------
// Photon Transfer toolbar popup (pages/transfer.html): the Chrome-side
// one-click transfer panel, but living in Photon where it can actually reach
// the other browsers' profiles. Same persistent, fade-in, blur-to-hide shape
// as the music/TV panels (no painted close X - the toolbar button toggles it
// and blur dismisses it). It shares the imp:transfer-* bridge with the import
// page, so no extra IPC surface is needed here.
// ---------------------------------------------------------------------------
const TRANSFER_W = 380;
const TRANSFER_H = 660;
let transferPopup = null;
let transferOpenedAt = 0;
function hideTransferPopupNow() {
  try { if (transferPopup && !transferPopup.isDestroyed() && transferPopup.isVisible()) transferPopup.hide(); } catch { /* ignore */ }
}
function fadeTransferPopup() {
  try {
    if (!transferPopup || transferPopup.isDestroyed()) return;
    transferOpenedAt = Date.now();
    let op = 0;
    try { transferPopup.setOpacity(op); } catch { /* ignore */ }
    try { transferPopup.show(); } catch { /* ignore */ }
    const t = setInterval(() => {
      try {
        if (!transferPopup || transferPopup.isDestroyed() || !transferPopup.isVisible()) { clearInterval(t); return; }
        op += 0.14;
        if (op >= 1) { op = 1; clearInterval(t); }
        transferPopup.setOpacity(op);
      } catch { try { clearInterval(t); } catch { /* ignore */ } }
    }, 16);
  } catch { /* ignore */ }
}
function anchorTransferPopup(win, a) {
  try {
    if (!transferPopup || transferPopup.isDestroyed()) return;
    const [w, h] = transferPopup.getContentSize();
    const cb = win.getContentBounds();
    const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: w, height: h });
    const wa = disp.workArea;
    transferPopup.setPosition(
      Math.round(Math.max(wa.x, Math.min(cb.x + a.x + a.width - w, wa.x + wa.width - w))),
      Math.round(Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - h)))
    );
  } catch { /* ignore */ }
}
ipcMain.handle('transfer:panel', (e, anchor) => {
  const win = winForEvent(e);
  if (!win) return { ok: false };
  const a = (anchor && typeof anchor.x === 'number') ? anchor : { x: 100, y: 100, width: 30 };
  if (transferPopup && !transferPopup.isDestroyed() && transferPopup.isVisible()) {
    if (Date.now() - transferOpenedAt < 350) return { ok: true, toggled: 'opened' };
    hideTransferPopupNow();
    return { ok: true, toggled: 'closed' };
  }
  if (transferPopup && !transferPopup.isDestroyed()) {
    transferPopup.__anchor = { win, a };
    anchorTransferPopup(win, a);
    fadeTransferPopup();
    return { ok: true, toggled: 'opened' };
  }
  const cb = win.getContentBounds();
  const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: TRANSFER_W, height: TRANSFER_H });
  const wa = disp.workArea;
  const px = Math.max(wa.x, Math.min(cb.x + a.x + a.width - TRANSFER_W, wa.x + wa.width - TRANSFER_W));
  const py = Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - TRANSFER_H));
  try {
    transferPopup = new BrowserWindow({
      width: TRANSFER_W, height: TRANSFER_H, x: Math.round(px), y: Math.round(py),
      frame: false, resizable: true, movable: true,
      minimizable: true, maximizable: false, fullscreenable: false,
      show: false, parent: win, autoHideMenuBar: true, skipTaskbar: true,
      backgroundColor: '#14161a',
      webPreferences: {
        session: ses(),
        preload: path.join(__dirname, 'preload-view.js'),
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
  } catch {
    transferPopup = null;
    return { ok: false, reason: 'popup failed' };
  }
  watchPanel(transferPopup, 'transfer');
  transferPopup.on('closed', () => {
    transferPopup = null;
    clearToolbarActive(win);
  });
  transferPopup.__anchor = { win, a };
  transferPopup.webContents.once('did-finish-load', () => { fadeTransferPopup(); });
  try { transferPopup.loadURL('file://' + path.join(__dirname, 'pages', 'transfer.html').replace(/\\/g, '/')); } catch { /* ignore */ }
  return { ok: true, toggled: 'opened' };
});

// ---------------------------------------------------------------------------
// Torrent engine panel: dropdown under the toolbar tray button, same shape
// as the music popup (persistent, fade in, blur-to-hide) but skipTaskbar so
// the engine never shows up as an app of its own — everything is driven
// through qb:* IPC → loopback WebUI while the qBittorrent GUI stays hidden.
// ---------------------------------------------------------------------------
const QB_PANEL_W = 360;
const QB_PANEL_H = 480;
let qbPopup = null;
let qbPopupHideTimer = null;
let qbPopupOpenedAt = 0;
function hideQbPopupNow() {
  try { if (qbPopupHideTimer) { clearTimeout(qbPopupHideTimer); qbPopupHideTimer = null; } } catch {}
  try { if (qbPopup && !qbPopup.isDestroyed() && qbPopup.isVisible()) qbPopup.hide(); } catch {}
}
function fadeQbPopup() {
  try {
    if (!qbPopup || qbPopup.isDestroyed()) return;
    qbPopupOpenedAt = Date.now();
    try { if (qbPopupHideTimer) { clearTimeout(qbPopupHideTimer); qbPopupHideTimer = null; } } catch {}
    let op = 0;
    try { qbPopup.setOpacity(op); } catch {}
    try { qbPopup.show(); } catch {}
    const t = setInterval(() => {
      try {
        if (!qbPopup || qbPopup.isDestroyed() || !qbPopup.isVisible()) { clearInterval(t); return; }
        op += 0.14;
        if (op >= 1) { op = 1; clearInterval(t); }
        qbPopup.setOpacity(op);
      } catch { try { clearInterval(t); } catch {} }
    }, 16);
  } catch {}
}
function anchorQbPopup(win, a) {
  try {
    const cb = win.getContentBounds();
    const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: QB_PANEL_W, height: QB_PANEL_H });
    const wa = disp.workArea;
    const px = Math.max(wa.x, Math.min(cb.x + a.x + a.width - QB_PANEL_W, wa.x + wa.width - QB_PANEL_W));
    const py = Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - QB_PANEL_H));
    qbPopup.setPosition(Math.round(px), Math.round(py));
  } catch { /* ignore */ }
}
// mode: 'open' forces it visible (torrent hand-off), 'close' hides it,
// anything else (toolbar button) toggles.
ipcMain.handle('qb:panel', (e, anchor, mode) => {
  const win = winForEvent(e);
  if (!win) return { ok: false };
  const force = mode === 'open';
  const forceClose = mode === 'close';
  if (qbPopup && !qbPopup.isDestroyed() && qbPopup.isVisible()) {
    if (force) return { ok: true, toggled: 'opened' };
    // Switch-bounce guard: a second click landing just after an open is
    // almost always one physical press, not a close request.
    if (!forceClose && Date.now() - qbPopupOpenedAt < 350) return { ok: true, toggled: 'opened' };
    hideQbPopupNow();
    return { ok: true, toggled: 'closed' };
  }
  const a = (anchor && typeof anchor.x === 'number') ? anchor : { x: 100, y: 100, width: 30 };
  if (qbPopup && !qbPopup.isDestroyed()) {
    qbPopup.__anchor = { win, a };
    anchorQbPopup(win, a);
    fadeQbPopup();
    return { ok: true, toggled: 'opened' };
  }
  try {
    qbPopup = new BrowserWindow({
      width: QB_PANEL_W, height: QB_PANEL_H,
      frame: false, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false,
      show: false, parent: win, autoHideMenuBar: true,
      skipTaskbar: true,
      backgroundColor: '#131318',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        session: ses(),
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
  } catch { qbPopup = null; return { ok: false, reason: 'popup failed' }; }
  qbPopup.__anchor = { win, a };
  anchorQbPopup(win, a);
  qbPopup.on('blur', () => {
    // Blurs on an already-hidden window are meaningless focus noise.
    try { if (qbPopup && !qbPopup.isDestroyed() && !qbPopup.isVisible()) return; } catch {}
    try {
      if (qbPopupHideTimer) clearTimeout(qbPopupHideTimer);
      qbPopupHideTimer = setTimeout(() => { qbPopupHideTimer = null; hideQbPopupNow(); }, 250);
    } catch {}
  });
  watchPanel(qbPopup, 'torrents');
  qbPopup.on('closed', () => { qbPopup = null; clearToolbarActive(win); });
  qbPopup.loadFile(path.join(__dirname, 'pages', 'torrents.html'));
  qbPopup.webContents.once('did-finish-load', () => {
    try { qbPopup.webContents.insertCSS('html,body{overflow:hidden !important;background:#131318 !important;} ::-webkit-scrollbar{width:8px;} ::-webkit-scrollbar-thumb{background:#2b2b38;border-radius:4px;} ::-webkit-scrollbar-track{background:transparent;}'); } catch {}
    fadeQbPopup();
  });
  return { ok: true, toggled: 'opened' };
});
// ---------------------------------------------------------------------------
// Downloads dropdown: the toolbar downloads button opens downloads.html in a
// child popup anchored under the button (same machinery as the torrent
// panel), so the list never has to take over a browsing tab. Clicking the
// button again toggles it closed; blur hides it.
// ---------------------------------------------------------------------------
const DL_PANEL_W = 360;
const DL_PANEL_H = 560; // 480 + converter section (quality chips / local file)
let dlPopup = null;
let dlPopupHideTimer = null;
let dlPopupOpenedAt = 0;
function hideDlPopupNow() {
  try { if (dlPopupHideTimer) { clearTimeout(dlPopupHideTimer); dlPopupHideTimer = null; } } catch {}
  try { if (dlPopup && !dlPopup.isDestroyed() && dlPopup.isVisible()) dlPopup.hide(); } catch {}
}
function fadeDlPopup() {
  try {
    if (!dlPopup || dlPopup.isDestroyed()) return;
    dlPopupOpenedAt = Date.now();
    try { if (dlPopupHideTimer) { clearTimeout(dlPopupHideTimer); dlPopupHideTimer = null; } } catch {}
  let op = 0;
  try { dlPopup.setOpacity(op); } catch {}
  try { dlPopup.show(); } catch {}
  // Reopened panels keep their old state; tell the page to re-read context.
  try { dlPopup.webContents.send('dl:panel-shown'); } catch {}
    const t = setInterval(() => {
      try {
        if (!dlPopup || dlPopup.isDestroyed() || !dlPopup.isVisible()) { clearInterval(t); return; }
        op += 0.14;
        if (op >= 1) { op = 1; clearInterval(t); }
        dlPopup.setOpacity(op);
      } catch { try { clearInterval(t); } catch {} }
    }, 16);
  } catch {}
}
function anchorDlPopup(win, a) {
  try {
    const cb = win.getContentBounds();
    const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: DL_PANEL_W, height: DL_PANEL_H });
    const wa = disp.workArea;
    const px = Math.max(wa.x, Math.min(cb.x + a.x + a.width - DL_PANEL_W, wa.x + wa.width - DL_PANEL_W));
    const py = Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - DL_PANEL_H));
    dlPopup.setPosition(Math.round(px), Math.round(py));
  } catch { /* ignore */ }
}
// mode: 'open' forces it visible, 'close' hides it, anything else toggles.
ipcMain.handle('dl:panel', (e, anchor, mode) => {
  const win = winForEvent(e);
  if (!win) return { ok: false };
  const force = mode === 'open';
  const forceClose = mode === 'close';
  if (dlPopup && !dlPopup.isDestroyed() && dlPopup.isVisible()) {
    if (force) return { ok: true, toggled: 'opened' };
    // Switch-bounce guard (same as qb:panel): double-click = one press.
    if (!forceClose && Date.now() - dlPopupOpenedAt < 350) return { ok: true, toggled: 'opened' };
    hideDlPopupNow();
    return { ok: true, toggled: 'closed' };
  }
  const a = (anchor && typeof anchor.x === 'number') ? anchor : { x: 100, y: 100, width: 30 };
  if (dlPopup && !dlPopup.isDestroyed()) {
    dlPopup.__anchor = { win, a };
    anchorDlPopup(win, a);
    fadeDlPopup();
    return { ok: true, toggled: 'opened' };
  }
  try {
    dlPopup = new BrowserWindow({
      width: DL_PANEL_W, height: DL_PANEL_H,
      frame: false, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false,
      show: false, parent: win, autoHideMenuBar: true,
      skipTaskbar: true,
      backgroundColor: '#131318',
      webPreferences: {
        // The page expects the photonDl bridge (tab-page preload).
        preload: path.join(__dirname, 'preload-view.js'),
        session: ses(),
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
  } catch { dlPopup = null; return { ok: false, reason: 'popup failed' }; }
  dlPopup.__anchor = { win, a };
  anchorDlPopup(win, a);
  dlPopup.on('blur', () => {
    // Blurs on an already-hidden window are meaningless focus noise.
    try { if (dlPopup && !dlPopup.isDestroyed() && !dlPopup.isVisible()) return; } catch {}
    try {
      if (dlPopupHideTimer) clearTimeout(dlPopupHideTimer);
      dlPopupHideTimer = setTimeout(() => { dlPopupHideTimer = null; hideDlPopupNow(); }, 250);
    } catch {}
  });
  watchPanel(dlPopup, 'downloads');
  dlPopup.on('closed', () => { dlPopup = null; clearToolbarActive(win); });
  dlPopup.loadFile(path.join(__dirname, 'pages', 'downloads.html'));
  dlPopup.webContents.once('did-finish-load', () => {
    try { dlPopup.webContents.insertCSS('html,body{overflow:hidden !important;background:#131318 !important;} ::-webkit-scrollbar{width:8px;} ::-webkit-scrollbar-thumb{background:#2b2b38;border-radius:4px;} ::-webkit-scrollbar-track{background:transparent;}'); } catch {}
    fadeDlPopup();
  });
  return { ok: true, toggled: 'opened' };
});
// ---------------------------------------------------------------------------
// Omnibox suggestion dropdown overlay. The toolbar is the window's own
// document, so its #omnisug DOM can never paint above the tab
// WebContentsView: rows below the chrome band were hidden behind the page
// and the glass panel showed the bookmarks bar through it. Mirror the DOM
// dropdown (still the row/rect source of truth, kept as fallback) into a
// transparent WebContentsView with the pass-overlay machinery: bounds = the
// DOM rect plus a shadow pad (clamped into the window), __photonHidden so
// showTab's cleanup loop leaves it alone, and no focus taken on show so
// keystrokes keep flowing to the omnibox. The toolbar renderer is the
// single brain: it pushes state with omni:sg-show and tears down with
// omni:sg-hide; clicks in the pad ring only ask it to close.
// ---------------------------------------------------------------------------
const SG_PAD = 32;
let sgOv = null; // { view, wc, ownerWin, loaded, pending, attached }
// Hide = detach the view but KEEP the webContents loaded: the dropdown
// closes/opens on every omnibox focus cycle and recreating the page each
// time meant a reload flash on every open (and a new renderer just to show
// the same rows again). The wc is destroyed with the window/app.
function sgOverlayDetach() {
  try {
    if (!sgOv) return;
    const o = sgOv;
    // Only when the overlay itself holds focus (ring/row press): give it back
    // to the toolbar. If the page owns focus (blur-close path), don't steal.
    try { if (o.wc.isFocused() && o.ownerWin && !o.ownerWin.isDestroyed()) o.ownerWin.webContents.focus(); } catch { /* ignore */ }
    if (o.attached && o.ownerWin && !o.ownerWin.isDestroyed()) {
      try { o.ownerWin.contentView.removeChildView(o.view); } catch { /* ignore */ }
      o.attached = false;
      o.wc.setBackgroundThrottling(true);
    }
    // Low-Spec mode: the detached dropdown mirror starts its idle clock here;
    // omni:sg-show rebuilds it if it gets collected before the next focus.
    sgIdleArm();
  } catch { /* ignore */ }
}
ipcMain.handle('omni:sg-show', (e, p) => {
  try {
    sgIdleCancel(); // dropdown in use again — cancel any pending idle collection
    const win = winForEvent(e);
    if (!win || win.isDestroyed() || !p || !p.rect || !(p.rect.width > 0)) return { ok: false };
    let cw = 0, ch = 0;
    try { [cw, ch] = win.getContentSize(); } catch { return { ok: false }; }
    if (cw <= 0 || ch <= 0) return { ok: false };
    const r = p.rect;
    let x = Math.round(r.x - SG_PAD), y = Math.round(r.y - SG_PAD);
    let w = Math.round(r.width + SG_PAD * 2), h = Math.round(r.height + SG_PAD * 2);
    if (x < 0) { w += x; x = 0; }
    if (y < 0) { h += y; y = 0; }
    if (x + w > cw) w = cw - x;
    if (y + h > ch) h = ch - y;
    if (w < 80 || h < 40) return { ok: false };
    if (!sgOv || sgOv.view.webContents.isDestroyed()) {
      const view = new WebContentsView({
        webPreferences: {
          session: ses(),
          // Bundled page (file:// via pageURL), same trust level as the
          // password overlays: it reads only what the toolbar sends it.
          contextIsolation: false,
          nodeIntegration: true,
          sandbox: false,
          backgroundThrottling: false,
        },
      });
      view.__photonHidden = true;
      // White default view background would box the transparent page in; drop
      // it so only the rounded panel and its shadow composite over the page.
      try { view.setBackgroundColor('#00000000'); } catch { /* ignore */ }
      const wc = view.webContents;
      sgOv = { view, wc, ownerWin: win, loaded: false, pending: null, attached: false };
      wc.on('destroyed', () => { if (sgOv && sgOv.view === view) sgOv = null; });
      // Adding the view (or its page loading) can hand it OS focus; typing
      // belongs to the omnibox. Bounce straight back — mouse clicks route by
      // cursor position, not focus, so row presses still land. This also
      // keeps the toolbar's 150ms blur-close race cancelled while open.
      wc.on('focus', () => {
        try {
          const o = sgOv;
          if (o && o.view === view && o.ownerWin && !o.ownerWin.isDestroyed()) o.ownerWin.webContents.focus();
        } catch { /* ignore */ }
      });
      wc.loadURL(pageURL('omnisug.html'));
      wc.once('did-finish-load', () => {
        if (!sgOv || sgOv.view !== view) return;
        sgOv.loaded = true;
        if (sgOv.pending) { try { wc.send('sg-state', sgOv.pending); } catch { /* ignore */ } sgOv.pending = null; }
      });
    }
    const o = sgOv;
    if (o.ownerWin !== win || !o.attached) {
      try {
        if (o.attached && o.ownerWin && o.ownerWin !== win && !o.ownerWin.isDestroyed()) o.ownerWin.contentView.removeChildView(o.view);
      } catch { /* ignore */ }
      try { win.contentView.addChildView(o.view); } catch (err) { return { ok: false, reason: String(err && err.message) }; }
      o.ownerWin = win;
      o.attached = true;
      o.wc.setBackgroundThrottling(false);
      // Belt with the focus listener above for the async first-focus case.
      try { win.webContents.focus(); } catch { /* ignore */ }
    }
    try { o.view.setBounds({ x, y, width: w, height: h }); } catch { /* ignore */ }
    const payload = {
      html: String(p.html || ''),
      css: p.css || {},
      // Panel insets inside the padded view = exactly the DOM dropdown rect
      // (shrunk on the sides where the window clamped the pad).
      m: {
        l: Math.round(r.x - x),
        t: Math.round(r.y - y),
        r: Math.round(x + w - (r.x + r.width)),
        b: Math.round(y + h - (r.y + r.height)),
      },
      st: Number(p.st) || 0,
    };
    if (o.loaded) { try { o.wc.send('sg-state', payload); } catch { /* ignore */ } }
    else o.pending = payload;
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: String(err && err.message) };
  }
});
ipcMain.on('omni:sg-hide', (e) => {
  try { if (sgOv && e && e.sender === sgOv.ownerWin.webContents) sgOverlayDetach(); } catch { /* ignore */ }
});
function sgOverlayToToolbar(i) {
  try {
    if (!sgOv) return;
    const w = sgOv.ownerWin;
    if (w && !w.isDestroyed()) w.webContents.send('omni:sg-picked', i);
  } catch { /* ignore */ }
}
ipcMain.on('omni:sg-activate', (e, i) => {
  try {
    if (!sgOv || e.sender !== sgOv.wc) return;
    const n = Number(i);
    sgOverlayToToolbar(Number.isFinite(n) && n >= 0 ? n : null);
  } catch { /* ignore */ }
});
ipcMain.on('omni:sg-dismiss', (e) => {
  // Click in the pad ring: tell the toolbar to close (it answers sg-hide).
  try { if (sgOv && e.sender === sgOv.wc) sgOverlayToToolbar(null); } catch { /* ignore */ }
});
// ---------------------------------------------------------------------------
// Home search results over the live wallpaper. Enter on the Live Start Page
// new tab routes here through the tab preload's photonHome bridge (search.js
// no longer opens a tab), and the Google results run inline in a transparent
// WebContentsView layered over the still-live home page: wallpaper, weather
// and the search box - which slides up to the Google bar's position - stay
// visible above/behind it. preload-hsearch.js strips Google's own header and
// page backgrounds and turns outside links into real tab navigations, so
// clicking a result leaves the wallpaper home exactly like a normal browser.
// The view is keep-alive (detached, not destroyed, on close) like the omnisug
// mirror so re-searching doesn't reload-flash.
// ---------------------------------------------------------------------------
const HS_STRIP_DEFAULT = 96;
// The overlay page that means "Lens is up": Google serves the upload card on
// lens.google.com and on google.com/?olud (its own homepage wearing the card).
// While the overlay shows one of these, main tells the home tab to hide its
// search box (home:lensmode) - it would otherwise sit above the loading
// overlay as the search bar showing through the Lens entrance.
const HS_LENS_LANDING = /lens\.google\.com|google\.com\/\?olud/;
function hsLensLanding(u) {
  try { return HS_LENS_LANDING.test(String(u || '')); } catch { return false; }
}
let hsOv = null; // { view, wc, ownerWin, tabId, homeWc, attached, on, strip, userTap, savedTitle }
// Bumped on every open and every close: the close path's 800ms hard-exit
// fallback only fires if its generation is still current, so re-opening Lens
// within that window (a stall stretches the frame-locked close fade, up to
// ~700ms -> reopen) is not stomped by the previous close's leftover timer.
let hsExitGen = 0;
function tabIdForSender(sender) {
  for (const [k, t] of views) if (t.view && t.view.webContents === sender) return k;
  return null;
}
function hsBoundsOf(win, strip) {
  const [w, h] = win.getContentSize();
  const s = Math.max(64, Math.min(Number(strip) || HS_STRIP_DEFAULT, Math.round(h * 0.45)));
  // Fullscreen has no chrome band: anchor the strip to the window top.
  const top = win.isFullScreen() ? 0 : TOOLBAR_HEIGHT;
  return { x: 0, y: top + s, width: w, height: Math.max(0, h - top - s) };
}
function hsDetach() {
  try {
    if (!hsOv || !hsOv.attached) return;
    const o = hsOv;
    if (o.ownerWin && !o.ownerWin.isDestroyed()) {
      try { o.ownerWin.contentView.removeChildView(o.view); } catch { /* ignore */ }
    }
    o.attached = false;
    o.wc.setBackgroundThrottling(true);
  } catch { /* ignore */ }
}
function hsLayout() {
  try {
    if (!hsOv || !hsOv.attached || !hsOv.ownerWin || hsOv.ownerWin.isDestroyed()) return;
    hsOv.view.setBounds(hsBoundsOf(hsOv.ownerWin, hsOv.strip));
  } catch { /* ignore */ }
}
// Chrome half of the exit: give the tab strip its title back and point the
// omnibox at the home URL. It runs twice by design - once at the start of
// the dissolve (hs:fadebegin, while the card still covers the screen so the
// swap is hidden by the fade rather than landing on the bare wallpaper) and
// again from hsExit for the hard-exit paths, where the second run is a no-op
// because savedTitle has already been spent.
function hsRestoreChrome(o) {
  try {
    const t = views.get(o.tabId);
    if (t && o.savedTitle != null) {
      t.title = o.savedTitle;
      o.savedTitle = null;
      try { o.ownerWin.webContents.send('tabs:update', serializeTabs(o.ownerWin)); } catch { /* ignore */ }
    }
    if (o.ownerWin && !o.ownerWin.isDestroyed()) {
      try { o.ownerWin.webContents.send('nav:state', readNavState(o.ownerWin)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}
function hsExit() {
  try {
    if (!hsOv) return;
    const o = hsOv;
    o.on = false;
    o.closing = false;
    // Seal the document being left behind before the view detaches: the
    // dissolve path already carries photon-hs-fadeout, but a hard exit does
    // not, and a rest-state stale page's root scrollbar is painted outside
    // the document's opacity - it would flash a gray strip over the
    // wallpaper during the frames before the next open's fresh page commits.
    try { if (o.wc && !o.wc.isDestroyed()) o.wc.send('hs:stalehide'); } catch { /* ignore */ }
    hsDetach();
    // Low-Spec mode: the detached keep-alive view now starts its idle clock;
    // until then it would hold a whole renderer for an invisible page.
    hsIdleArm();
    try {
      if (o.homeWc && !o.homeWc.isDestroyed()) {
        o.homeWc.send('home:mode', false);
        // Undo the Lens-only bar hide with the same exit that restores the
        // bar itself; a results-only session sends this as a no-op.
        o.homeWc.send('home:lensmode', false);
      }
    } catch { /* ignore */ }
    hsRestoreChrome(o);
  } catch { /* ignore */ }
}
// The results overlay is its own WebContentsView, so it never received the
// document-start UA-CH patch createTab installs on tabs: its renderer told
// every Google page navigator.userAgentData.brands = Chromium-only (no
// "Google Chrome" entry) while the request headers claim Google Chrome. That
// mismatch is what Google's client-side sniff reads as "not Chrome", and it
// served its Download-Chrome promo dialog over the Lens upload card. Attach
// the identical script before the overlay's first navigation; the promise is
// kept on the overlay so rewireDocStartScripts() can refresh it with the tabs.
//
// Registered alongside it: a MAIN-world WebGPU hide for the overlay only.
// Every Lens entrance was freezing the whole window for ~2.2 s: the overlay's
// Google document created a WebGPU context while the Lens card was ramping in,
// and that context's first
// flush ran QueryDeviceObjectFromANGLE inside the GPU process for 2232 ms,
// blocking the GPU main thread — every renderer in the app then stalled
// behind it (the overlay's own LayerTreeHost teardown queued 2074 ms on the
// same command buffer), which read as a multi-second judder on entrance.
// Feature-detecting WebGPU away before any page script runs makes the page
// take the same no-WebGPU path Firefox gets, so the context is never created
// (measured worst frame gap: 2200 ms -> 175 ms, ramp smooth). Scoped to the
// overlay — it only ever loads Google URLs — so regular tabs keep WebGPU for
// the bundled extensions that need it (local-ai-upscaler and YouTube
// Enhancer's monaco renderer). NOTE: no backticks or ${ } inside
// the string — it is a template literal.
const HS_GPU_HIDE_SRC = `
;(() => {
  try {
    Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined, configurable: true });
  } catch (e) { try { delete Navigator.prototype.gpu; } catch (e2) {} }
  try {
    const protos = [HTMLCanvasElement.prototype];
    if (typeof OffscreenCanvas !== 'undefined') protos.push(OffscreenCanvas.prototype);
    for (const proto of protos) {
      if (!proto || !proto.getContext) continue;
      const orig = proto.getContext;
      proto.getContext = function (type, ...rest) {
        if (String(type).toLowerCase() === 'webgpu') return null;
        return orig.call(this, type, ...rest);
      };
    }
  } catch (e) { /* ignore */ }
})();
`;
function hsInstallUaPatch(o) {
  let ready = null;
  try {
    if (o && o.wc && !o.wc.isDestroyed() && !o.wc.debugger.isAttached()) {
      // Warm the renderer first, same as createTab: attaching and adding the
      // script on a never-navigated WebContents can stall seconds, which
      // would let the first document commit unpatched.
      try { o.wc.loadURL('about:blank').catch(() => {}); } catch { /* ignore */ }
      o.wc.debugger.attach('1.3');
      ready = o.wc.debugger.sendCommand('Page.enable')
        .then(() => o.wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: buildDocStartSource() }))
        .then((res) => { o.__uaScriptId = (res && res.identifier) || null; return true; },
              (e) => { console.warn('[ua] overlay addScript failed:', e && e.message); return false; })
        // The WebGPU hide rides the same registration (and the same 5 s
        // goLoad race) as the UA-CH script: it has to be on the overlay's
        // very first Google document or the context gets created before the
        // patch lands. Its own id so a rewireDocStartScripts quality swap —
        // which only replaces __uaScriptId — leaves it in place.
        .then((ok) => o.wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: HS_GPU_HIDE_SRC })
          .then((res) => { o.__gpuScriptId = (res && res.identifier) || null; return ok; },
                (e) => { console.warn('[gpu] overlay WebGPU-hide addScript failed:', e && e.message); return ok; }));
    }
  } catch (err) {
    console.warn('[ua] overlay UA-CH patch failed:', err && err.message);
  }
  o.__uaPatch = ready || Promise.resolve(false);
  return o.__uaPatch;
}
function hsOpenQuery(win, tabId, homeWc, url) {
  try {
    hsIdleCancel(); // in use again — cancel any pending idle collection
    hsExitGen++; // a fresh open invalidates any close-fallback still pending
    if (!hsOv || hsOv.view.webContents.isDestroyed()) {
      const view = new WebContentsView({
        webPreferences: {
          session: ses(),
          contextIsolation: true,
          sandbox: true,
          backgroundThrottling: false,
          preload: path.join(__dirname, 'preload-hsearch.js'),
        },
      });
      // White default background would box the transparent Google page in.
      try { view.setBackgroundColor('#00000000'); } catch { /* ignore */ }
      const wc = view.webContents;
      hsOv = { view, wc, ownerWin: win, tabId, homeWc, attached: false, on: false, closing: false, strip: HS_STRIP_DEFAULT, userTap: false, savedTitle: null };
      hsInstallUaPatch(hsOv);
      wc.on('destroyed', () => { if (hsOv && hsOv.view === view) hsOv = null; });
      // Focus lands here on attach/page-load; typing belongs to the home box
      // (results need no focus - mouse routes by position). Only a real press
      // inside the view (hs:tap) lets it keep focus.
      wc.on('focus', () => {
        try {
          const o = hsOv;
          if (!o || o.wc !== wc || o.userTap) return;
          if (o.tabId != null) {
            const t = views.get(o.tabId);
            if (t && t.view && !t.view.webContents.isDestroyed()) {
              t.view.webContents.focus();
              if (o.homeWc && !o.homeWc.isDestroyed()) o.homeWc.send('home:focus');
            }
          }
        } catch { /* ignore */ }
      });
      wc.on('page-title-updated', (_e, title) => {
        try {
          const o = hsOv;
          if (!o || o.wc !== wc || !o.on || o.closing) return;
          const t = views.get(o.tabId);
          if (!t) return;
          if (o.savedTitle == null) o.savedTitle = t.title;
          t.title = title;
          try { o.ownerWin.webContents.send('tabs:update', serializeTabs(o.ownerWin)); } catch { /* ignore */ }
        } catch { /* ignore */ }
      });
      const onOverlayNav = (_e, u) => {
        try {
          const o = hsOv;
          if (!o || o.wc !== wc || !o.on) return;
          try { histVisit(u); } catch { /* ignore */ }
          // The card's text field hands a query to regular results: the home
          // bar belongs back at the top for those (results mode), so drop the
          // Lens hide the moment the overlay leaves a Lens landing - and
          // re-apply it if a navigation lands on one. Only http(s) counts:
          // the fresh view's initial about:blank commit (first open of the
          // app) would otherwise read as "not Lens" and flap the bar back up
          // mid-load - the exact show-through this hide exists to prevent.
          if (/^https?:/i.test(String(u || ''))) {
            try {
              if (o.homeWc && !o.homeWc.isDestroyed()) o.homeWc.send('home:lensmode', hsLensLanding(u));
            } catch { /* ignore */ }
          }
          try { o.ownerWin.webContents.send('nav:state', readNavState(o.ownerWin)); } catch { /* ignore */ }
        } catch { /* ignore */ }
      };
      wc.on('did-navigate', onOverlayNav);
      wc.on('did-navigate-in-page', onOverlayNav);
    }
    const o = hsOv;
    o.ownerWin = win;
    o.tabId = tabId;
    o.homeWc = homeWc;
    o.strip = HS_STRIP_DEFAULT;
    o.userTap = false;
    // A fresh open cancels any dissolve that was still putting the chrome
    // back (hs:fadebegin set closing); from here the strip shows the
    // overlay's URL/title again.
    o.closing = false;
    if (!o.on) {
      o.on = true;
      const t = views.get(tabId);
      o.savedTitle = t ? t.title : null;
    }
    // The overlay's first navigation waits for its UA-CH document script
    // (same 5 s race createTab uses) so Google never gets a first paint of
    // the unpatched Chromium-only brand list; once the script is registered
    // on new documents the wait resolves on the next microtask, so re-searches
    // and re-opens Lens keep loading exactly as fast as before.
    const goLoad = () => { try { o.wc.loadURL(url); } catch { /* ignore */ } };
    if (o.__uaPatch) Promise.race([o.__uaPatch, new Promise((r) => setTimeout(r, 5000))]).then(goLoad);
    else goLoad();
    // Attach above the home tab view only when its tab is the active one.
    const active = activeIdOf(win) === tabId;
    if (active && !o.attached) {
      try { win.contentView.addChildView(o.view); o.attached = true; o.wc.setBackgroundThrottling(false); } catch { /* ignore */ }
    }
    hsLayout();
    try {
      if (o.homeWc && !o.homeWc.isDestroyed()) {
        // Sent before home:mode so the bar starts fading out the same tick
        // the slide-to-top begins: for a Lens open the bar must be gone
        // before the overlay's first paint, not after.
        o.homeWc.send('home:lensmode', hsLensLanding(url));
        o.homeWc.send('home:mode', true);
      }
    } catch { /* ignore */ }
    if (o.ownerWin && !o.ownerWin.isDestroyed()) {
      try { o.ownerWin.webContents.send('nav:state', readNavState(o.ownerWin)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}
function hsSyncShow(win, id) {
  try {
    if (!hsOv || !hsOv.on || hsOv.ownerWin !== win) return;
    if (id !== hsOv.tabId) { hsDetach(); return; }
    if (!hsOv.attached) {
      try { win.contentView.addChildView(hsOv.view); hsOv.attached = true; hsOv.wc.setBackgroundThrottling(false); } catch { /* ignore */ }
    }
    hsLayout();
  } catch { /* ignore */ }
}
ipcMain.handle('home:search', (e, q) => {
  const query = String(q || '').trim();
  if (!query) return { ok: false };
  const win = winForEvent(e);
  const tabId = tabIdForSender(e.sender);
  if (!win || !tabId) return { ok: false };
  hsOpenQuery(win, tabId, e.sender, 'https://www.google.com/search?q=' + encodeURIComponent(query));
  return { ok: true };
});
// Google Lens ("Search by image") in the same results view over the
// wallpaper - same home-bar/overlay flow as a text search, just a different
// page inside the view (lens.google.com lands on Google's upload dialog).
// Pressing the camera button while that Lens landing is showing closes the
// view instead of reloading the overlay with the same page (which read as
// "the button does nothing while open"): ask the overlay to dissolve (its own
// hs:fadeexit -> 170ms fade -> hs:exit), with a main-side hard exit as the
// fallback in case the renderer never answers.
ipcMain.handle('home:lens', (e) => {
  const win = winForEvent(e);
  const tabId = tabIdForSender(e.sender);
  if (!win || !tabId) return { ok: false };
  try {
    if (hsOv && hsOv.on && hsOv.wc && !hsOv.wc.isDestroyed()) {
      const u = hsOv.wc.getURL() || '';
      if (hsLensLanding(u)) {
        try { hsOv.wc.send('hs:fadeexit'); } catch { /* ignore */ }
        const gen = ++hsExitGen;
        // The renderer's dissolve is frame-locked: a wedged compositor
        // freezes it mid-fade and stretches the 170ms fade itself, so the
        // hard-exit net has to wait past the renderer's own 700ms ceiling
        // instead of cutting the fade short (a cut at 500ms is the very pop
        // this path exists to avoid).
        setTimeout(() => { try { if (hsOv && hsOv.on && hsExitGen === gen) hsExit(); } catch { /* ignore */ } }, 800);
        return { ok: true };
      }
    }
  } catch { /* ignore */ }
  hsOpenQuery(win, tabId, e.sender, 'https://lens.google.com/');
  return { ok: true };
});
ipcMain.handle('home:open-url', (e, u) => {
  const url = String(u || '').trim();
  if (!url) return { ok: false };
  const tabId = tabIdForSender(e.sender);
  const t = tabId != null ? views.get(tabId) : null;
  if (!t) return { ok: false };
  hsExit();
  try { loadUrlOrHandoff(t.view.webContents, url); } catch { /* ignore */ }
  return { ok: true };
});
// The home page leaves the results view from its own chrome now - the clear
// (X) beside the query does it while the overlay is open - and leaving has to
// read as the overlay dissolving onto the wallpaper, not as a cut, so this
// mirrors the camera button (home:lens): ask the overlay renderer to run its
// dissolve (hs:fadeexit -> hs:exit) and keep a main-side hard exit as the net
// for a renderer that never answers. Without an overlay open it is the same
// plain hard exit it always was.
ipcMain.handle('home:exit', (e) => {
  try {
    if (hsOv && hsOv.on && hsOv.wc && !hsOv.wc.isDestroyed()
      && (e.sender === hsOv.wc || e.sender === hsOv.homeWc)) {
      try { hsOv.wc.send('hs:fadeexit'); } catch { /* ignore */ }
      const gen = ++hsExitGen;
      // Same ceiling as the camera button: the dissolve is frame-locked and
      // may take its full 700ms, so the fallback waits past it rather than
      // cutting the fade it exists to protect.
      setTimeout(() => { try { if (hsOv && hsOv.on && hsExitGen === gen) hsExit(); } catch { /* ignore */ } }, 800);
      return { ok: true };
    }
  } catch { /* ignore */ }
  try { if (hsOv && (e.sender === hsOv.wc || e.sender === hsOv.homeWc)) hsExit(); } catch { /* ignore */ }
  return { ok: true };
});
ipcMain.on('home:strip', (e, n) => {
  try {
    if (!hsOv || e.sender !== hsOv.homeWc) return;
    const v = Math.round(Number(n));
    if (Number.isFinite(v) && v > 0) { hsOv.strip = v; hsLayout(); }
  } catch { /* ignore */ }
});
// A real press inside the results view lets it keep focus (selection,
// keyboard scrolling); programmatic focus steals bounce back to the home box.
ipcMain.on('hs:tap', (e) => {
  try { if (hsOv && e.sender === hsOv.wc) hsOv.userTap = true; } catch { /* ignore */ }
});
ipcMain.on('hs:open', (e, u, newTab) => {
  try {
    const url = String(u || '').trim();
    if (!hsOv || e.sender !== hsOv.wc || !url) return;
    const win = hsOv.ownerWin;
    if (newTab) {
      // Keep the results in place; just hand the link to a fresh tab.
      const nid = createTab(win, url);
      showTab(win, nid);
      return;
    }
    const tabId = hsOv.tabId;
    const t = views.get(tabId);
    hsExit();
    if (t) {
      try { loadUrlOrHandoff(t.view.webContents, url); } catch { /* ignore */ }
      try { t.view.webContents.focus(); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
});
// The overlay's renderer starts its dissolve (hsFadeExit): flip the chrome
// over to the home page right now, while the card is still on screen, so the
// omnibox/title swap happens under the fade instead of a beat later on bare
// wallpaper. The view itself stays attached - hsExit does that once the
// renderer's hs:exit (or the main-side fallback) lands.
ipcMain.on('hs:fadebegin', (e) => {
  try {
    const o = hsOv;
    if (!o || e.sender !== o.wc || !o.on || o.closing) return;
    o.closing = true;
    hsRestoreChrome(o);
  } catch { /* ignore */ }
});
ipcMain.on('hs:exit', (e) => {
  try { if (hsOv && (e.sender === hsOv.wc || e.sender === hsOv.homeWc)) hsExit(); } catch { /* ignore */ }
});
// ---------------------------------------------------------------------------
// Site-permissions panel: dropdown under the address-bar pin button, same
// machinery as the torrent panel (persistent child window, fade in,
// blur-to-hide) → perm:* IPC → site-permissions.json.
// ---------------------------------------------------------------------------
const PERM_PANEL_W = 360;
const PERM_PANEL_H = 340;
let permPopup = null;
let permPopupHideTimer = null;
let permPopupOpenedAt = 0;
let permPopupPendingOrigin = '';
function hidePermPopupNow() {
  try { if (permPopupHideTimer) { clearTimeout(permPopupHideTimer); permPopupHideTimer = null; } } catch {}
  try { if (permPopup && !permPopup.isDestroyed() && permPopup.isVisible()) permPopup.hide(); } catch {}
}
function fadePermPopup() {
  try {
    if (!permPopup || permPopup.isDestroyed()) return;
    permPopupOpenedAt = Date.now();
    try { if (permPopupHideTimer) { clearTimeout(permPopupHideTimer); permPopupHideTimer = null; } } catch {}
    let op = 0;
    try { permPopup.setOpacity(op); } catch {}
    try { permPopup.show(); } catch {}
    const t = setInterval(() => {
      try {
        if (!permPopup || permPopup.isDestroyed() || !permPopup.isVisible()) { clearInterval(t); return; }
        op += 0.16;
        if (op >= 1) { op = 1; clearInterval(t); }
        permPopup.setOpacity(op);
      } catch { try { clearInterval(t); } catch {} }
    }, 16);
  } catch {}
}
function anchorPermPopup(win, a) {
  try {
    const cb = win.getContentBounds();
    const disp = screen.getDisplayMatching({ x: cb.x, y: cb.y, width: PERM_PANEL_W, height: PERM_PANEL_H });
    const wa = disp.workArea;
    // Center under the button, nudged right so it never covers the pin itself.
    const px = Math.max(wa.x, Math.min(cb.x + a.x + a.width / 2 - PERM_PANEL_W / 2, wa.x + wa.width - PERM_PANEL_W));
    const py = Math.max(wa.y, Math.min(cb.y + a.y + 4, wa.y + wa.height - PERM_PANEL_H));
    permPopup.setPosition(Math.round(px), Math.round(py));
  } catch { /* ignore */ }
}
function permShowOrigin(origin) {
  try {
    if (!permPopup || permPopup.isDestroyed()) return;
    permPopup.webContents.send('perm:show', { origin: String(origin || '') });
  } catch { /* ignore */ }
}
// origin = the caller's active-tab origin; the panel renders for it.
ipcMain.handle('perm:panel', (e, anchor, origin) => {
  const win = winForEvent(e);
  if (!win) return { ok: false };
  const a = (anchor && typeof anchor.x === 'number') ? anchor : { x: 100, y: 100, width: 30 };
  const o = String(origin || '');
  if (permPopup && !permPopup.isDestroyed() && permPopup.isVisible()) {
    // Switch-bounce guard (same as qb:panel): double-click = one press.
    if (Date.now() - permPopupOpenedAt < 350) return { ok: true, toggled: 'opened' };
    hidePermPopupNow();
    return { ok: true, toggled: 'closed' };
  }
  if (permPopup && !permPopup.isDestroyed()) {
    permPopup.__anchor = { win, a };
    anchorPermPopup(win, a);
    permShowOrigin(o);
    fadePermPopup();
    return { ok: true, toggled: 'opened' };
  }
  try {
    permPopup = new BrowserWindow({
      width: PERM_PANEL_W, height: PERM_PANEL_H,
      frame: false, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false,
      show: false, parent: win, autoHideMenuBar: true,
      skipTaskbar: true,
      backgroundColor: '#16161c',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        session: ses(),
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
  } catch { permPopup = null; return { ok: false, reason: 'popup failed' }; }
  permPopup.__anchor = { win, a };
  permPopupPendingOrigin = o;
  anchorPermPopup(win, a);
  permPopup.on('blur', () => {
    try { if (permPopup && !permPopup.isDestroyed() && !permPopup.isVisible()) return; } catch {}
    try {
      if (permPopupHideTimer) clearTimeout(permPopupHideTimer);
      permPopupHideTimer = setTimeout(() => { permPopupHideTimer = null; hidePermPopupNow(); }, 250);
    } catch {}
  });
  watchPanel(permPopup, 'permissions');
  permPopup.on('closed', () => { permPopup = null; clearToolbarActive(win); });
  permPopup.loadFile(path.join(__dirname, 'pages', 'site-perm.html'));
  permPopup.webContents.once('did-finish-load', () => {
    permShowOrigin(permPopupPendingOrigin);
    permPopupPendingOrigin = '';
    fadePermPopup();
  });
  return { ok: true, toggled: 'opened' };
});
ipcMain.handle('perm:get', (_e, origin) => {
  try {
    const o = String(origin || '');
    const win = permissionWindow(_e);
    if (!winState.has(win) || _e.senderFrame !== _e.sender.mainFrame) return { ok: false };
    return { ok: true, origin: o, perms: panelPermissions(o, win) };
  } catch (err) { return { ok: false, reason: err && err.message }; }
});
ipcMain.handle('perm:set', (_e, origin, feature, state) => {
  try {
    const o = String(origin || '');
    if (!o || !SITE_PERM_FEATURES.includes(feature)) return { ok: false, reason: 'bad args' };
    if (feature === 'geolocation') {
      const win = permissionWindow(_e);
      if (!winState.has(win) || _e.senderFrame !== _e.sender.mainFrame) return { ok: false };
      locationControls.setRule(o, state);
      return { ok: true, perms: panelPermissions(o, win) };
    }
    const next = (state === 'block') ? 'block' : 'allow';
    const all = sitePermsLoad();
    const byOrigin = (all[o] = all[o] || {});
    const e = (byOrigin[feature] = byOrigin[feature] || {});
    e.state = next; // keep existing last: the grant history is still true
    sitePermsPersist();
    // Adblock toggles only take effect on fresh requests — reload every
    // open tab of that site so the (possibly anti-adblock) page re-runs
    // with the new policy immediately.
    if (feature === 'adblock') {
      try {
        let eh = '';
        try { eh = new URL(o).hostname; } catch { /* ignore */ }
        if (eh) {
          for (const t of views.values()) {
            try {
              const wc = t.view && t.view.webContents;
              if (!wc || wc.isDestroyed()) continue;
              const hu = new URL(wc.getURL()).hostname;
              if (hu === eh || hu.endsWith('.' + eh)) wc.reload();
            } catch { /* next tab */ }
          }
        }
      } catch { /* ignore */ }
    }
    return { ok: true, perms: panelPermissions(o, winForEvent(_e)) };
  } catch (err) { return { ok: false, reason: err && err.message }; }
});
ipcMain.handle('perm:reset', (_e, origin) => {
  try {
    if (!winState.has(permissionWindow(_e)) || _e.senderFrame !== _e.sender.mainFrame) return { ok: false };
    const o = String(origin || '');
    const all = sitePermsLoad();
    if (o) delete all[o];
    if (webOrigin(o)) locationControls.setRule(o, 'ask');
    geoActivity.delete(o);
    sitePermsPersist();
    return { ok: true };
  } catch (err) { return { ok: false, reason: err && err.message }; }
});
// Snapshot for the panel: engine state, torrents, global rates.
ipcMain.handle('qb:list', async () => {
  try {
    if (!(await qbIsUp())) return { ok: true, running: false, torrents: [], transfer: {} };
    const [torrents, transfer] = await Promise.all([qbApi('/torrents/info'), qbApi('/transfer/info')]);
    return {
      ok: true,
      running: true,
      torrents: Array.isArray(torrents) ? torrents : [],
      transfer: (transfer && typeof transfer === 'object') ? transfer : {},
    };
  } catch (err) { return { ok: false, running: false, torrents: [], reason: err && err.message }; }
});
// First panel open (or the engine died): bring the engine back up.
ipcMain.handle('qb:start', async () => {
  try { return { ok: await qbEnsureRunning() }; } catch (err) { return { ok: false, reason: err && err.message }; }
});
// Manual magnet/URL add from the panel's input box.
ipcMain.handle('qb:add', async (_e, target) => {
  try {
    const s = String(target || '').trim();
    if (!/^(magnet|https?):/i.test(s)) return { ok: false, reason: 'Needs a magnet: or http(s) link' };
    if (!(await qbEnsureRunning())) return { ok: false, reason: 'Torrent engine unavailable' };
    await qbAddTarget(s);
    console.log('[qb] panel add', s.slice(0, 140));
    qbBroadcastAdded(s);
    return { ok: true };
  } catch (err) { return { ok: false, reason: err && err.message }; }
});
// pause→stop / resume→start (qBittorrent 5.x renamed the endpoints).
ipcMain.handle('qb:action', async (_e, action, hash) => {
  try {
    const h = String(hash || '');
    if (!/^[0-9a-f]{40}$/i.test(h)) return { ok: false, reason: 'bad hash' };
    if (!(await qbIsUp())) return { ok: false, reason: 'Torrent engine not running' };
    if (action === 'pause') await qbApi('/torrents/stop', { method: 'POST', form: 'hashes=' + h });
    else if (action === 'resume') await qbApi('/torrents/start', { method: 'POST', form: 'hashes=' + h });
    else if (action === 'remove') await qbApi('/torrents/delete', { method: 'POST', form: 'hashes=' + h + '&deleteFiles=false' });
    else return { ok: false, reason: 'unknown action' };
    return { ok: true };
  } catch (err) { return { ok: false, reason: err && err.message }; }
});
// Reveal the download folder (path comes back from qBittorrent itself).
ipcMain.handle('qb:open-path', (_e, p) => {
  try {
    const s = String(p || '');
    if (!s || !fs.existsSync(s)) return { ok: false, reason: 'path missing' };
    shell.showItemInFolder(s);
    return { ok: true };
  } catch (err) { return { ok: false, reason: err && err.message }; }
});
ipcMain.handle('ext:list', () => listExtensions());
ipcMain.handle('ext:menu', () => extensionMenu());
// One-click bake-in: copies a userData extension into ./extensions/ so it
// ships with the next installer build. Dev only (packaged app dir is
// read-only and baking there would be pointless anyway).
ipcMain.handle('ext:bake', (_e, id) => {
  if (app.isPackaged) return { ok: false, reason: 'Bake-in is only available in development builds' };
  try {
    const matches = ((ses().extensions.getAllExtensions) ? ses().extensions.getAllExtensions() : [])
      .filter((e) => e.id === id && e.path);
    if (!matches.length) return { ok: false, reason: 'unknown extension' };
    const bundledRoot = path.normalize(path.join(__dirname, 'extensions') + path.sep);
    const src = path.normalize(matches[0].path);
    if (src.startsWith(bundledRoot)) return { ok: true, already: true };
    const roots = extensionDirs().map((d) => path.normalize(d + path.sep));
    if (!roots.some((r) => src.startsWith(r))) return { ok: false, reason: 'outside managed folders' };
    const dest = path.join(__dirname, 'extensions', path.basename(src));
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(src, dest, { recursive: true });
    console.log(`[extensions] baked in ${dest}`);
    return { ok: true, name: path.basename(src) };
  } catch (err) {
    return { ok: false, reason: String(err.message || err) };
  }
});
// Does this tab show this extension's page? Compares by extension id +
// page path (not exact URL) so redirects, hashes and query strings
// added by the page itself don't break toggle matching.
function extPageMatch(tabUrl, id, relPath) {
  if (!tabUrl) return false;
  try {
    const u = new URL(tabUrl);
    if (u.protocol !== 'chrome-extension:') return false;
    if (u.hostname !== id && u.host !== id) return false;
    const norm = (s) => String(s).replace(/^\//, '').replace(/\/$/, '');
    const p = norm(u.pathname);
    const r = norm(relPath);
    return p === r || p.endsWith('/' + r);
  } catch {
    return false;
  }
}

ipcMain.handle('ext:open', (e, id, relPath) => {
  const win = winForEvent(e);
  if (!win) return { ok: false, reason: 'no window' };
  const item = extensionMenu().find((x) => x.id === id);
  if (!item || !relPath) return { ok: false, reason: 'unknown extension or page' };
  const base = (item.url || `chrome-extension://${id}`).replace(/\/$/, '');
  const target = `${base}/${String(relPath).replace(/^\//, '')}`;
  // Toggle: if this page is already open in a tab, close it instead.
  for (const [tabId, t] of views.entries()) {
    if (t.win !== win) continue;
    if (t.url === target || extPageMatch(t.url, id, relPath)) {
      closeTabById(win, tabId);
      return { ok: true, toggled: 'closed' };
    }
  }
  const newId = createTab(win, target);
  showTab(win, newId);
  return { ok: true, toggled: 'opened' };
});
ipcMain.handle('ext:load-unpacked', async (e) => {
  const res = await dialog.showOpenDialog(winForEvent(e), {
    title: 'Select unpacked extension folder (contains manifest.json)',
    properties: ['openDirectory'],
  });
  if (res.canceled || !res.filePaths[0]) return { ok: false, reason: 'cancelled' };
  const src = res.filePaths[0];
  if (!fs.existsSync(path.join(src, 'manifest.json'))) {
    return { ok: false, reason: 'No manifest.json in selected folder' };
  }
  try {
    // Persist by copying into userData/Extensions/<foldername>
    const dest = path.join(app.getPath('userData'), 'Extensions', path.basename(src));
    fs.cpSync(src, dest, { recursive: true });
    const ext = await ses().extensions.loadExtension(dest);
    return { ok: true, id: ext.id, name: ext.name };
  } catch (err) {
    return { ok: false, reason: String(err.message || err) };
  }
});
ipcMain.handle('ext:remove', async (_e, id) => {
  try {
    // Remember on-disk folders BEFORE unloading, then delete them so the
    // extension stays gone after restart (boot auto-loads these folders).
    // Safety: only delete inside our two managed extension roots.
    const roots = extensionDirs().map((d) => path.normalize(d + path.sep));
    let matches = [];
    try {
      matches = (ses().extensions.getAllExtensions() || []).filter((e) => e.id === id && e.path);
    } catch { /* ignore */ }
    try { await ses().extensions.removeExtension(id); } catch { /* may already be unloaded */ }
    // Deleting a disabled extension: it is not loaded, so resolve it
    // through the disabled record instead.
    try {
      const dis = readDisabledExt();
      for (const folder of Object.keys(dis)) {
        if (dis[folder] === id) {
          matches.push({ path: path.join(app.getPath('userData'), 'Extensions', folder) });
          delete dis[folder];
          writeDisabledExt(dis);
          break;
        }
      }
    } catch { /* ignore */ }
    dropOffscreenHost(id);
    for (const m of matches) {
      const p = path.normalize(m.path);
      if (roots.some((r) => p.startsWith(r))) {
        fs.rmSync(p, { recursive: true, force: true });
        console.log(`[extensions] deleted ${p}`);
      } else {
        console.warn(`[extensions] NOT deleting outside managed roots: ${p}`);
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: String(err.message || err) };
  }
});
ipcMain.handle('ext:set-enabled', async (_e, id, on) => {
  try {
    const base = path.join(app.getPath('userData'), 'Extensions');
    const dis = readDisabledExt();
    if (on) {
      const folder = Object.keys(dis).find((f) => dis[f] === id);
      if (!folder) return { ok: false, reason: 'unknown extension' };
      const dir = path.join(base, folder);
      if (!fs.existsSync(path.join(dir, 'manifest.json'))) return { ok: false, reason: 'folder gone' };
      const ext = await ses().extensions.loadExtension(dir, { allowFileAccess: false });
      seedExtensionSettings(ext, dir);
      hostOffscreenDoc(ext, dir);
      hostPhotonBg(ext, dir);
      delete dis[folder];
      writeDisabledExt(dis);
      console.log(`[extensions] enabled ${ext.name} (${id})`);
      return { ok: true };
    }
    let dir = null;
    try {
      const hit = ((ses().extensions.getAllExtensions) ? ses().extensions.getAllExtensions() : []).find((e) => e.id === id);
      if (hit && hit.path) dir = hit.path;
    } catch { /* ignore */ }
    await ses().extensions.removeExtension(id);
    try { dropOffscreenHost(id); } catch { /* ignore */ }
    if (dir) {
      const norm = path.normalize(dir);
      const roots = extensionDirs().map((d) => path.normalize(d + path.sep));
      if (roots.some((r) => norm.startsWith(r))) {
        dis[path.basename(norm)] = id;
        writeDisabledExt(dis);
        console.log(`[extensions] disabled ${id}`);
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
});
ipcMain.handle('diag:gpu', () => app.getGPUFeatureStatus());
ipcMain.handle('diag:flags', () => ({
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
  argv: process.argv,
}));
// ---------------------------------------------------------------------------
// Perf snapshot for the low-spec work: per-process CPU%, wakeups and working
// set from app.getAppMetrics(), each attributed to the Photon role that owns
// its pid - the browser main process, the GPU process, every tab in the views
// map, and the two keep-alive WebContentsViews that outlive their visible
// moment (the search/Lens overlay and the omnibox dropdown mirror). Without
// that map a snapshot is just a pile of anonymous renderer pids; with it a
// before/after run can say "the wallpaper's renderer burned X% and the idle
// overlay still holds Y MB" instead of guessing. Read from the home page as
// photonHome.perf() (preload-view.js) - the measurement harness and the
// future Low-Spec mode read the same numbers, and nothing here is exposed to
// regular web pages.
// ---------------------------------------------------------------------------
function processSnapshot() {
  try {
    const roleByPid = new Map();
    const put = (pid, role) => { if (pid > 0 && !roleByPid.has(pid)) roleByPid.set(pid, role); };
    try {
      for (const win of BrowserWindow.getAllWindows()) {
        try {
          const role = winState.has(win) ? 'window' : win === taskWindow ? 'Task Manager' : win.getTitle() || 'Tool';
          put(win.webContents.getOSProcessId(), role);
        } catch { /* ignore */ }
      }
      for (const [id, t] of views) {
        try { if (t && t.view && !t.view.webContents.isDestroyed()) put(t.view.webContents.getOSProcessId(), 'tab:' + id); } catch { /* ignore */ }
      }
      // A cross-site game frame can own a separate renderer. Give top-level
      // tabs priority when Chromium shares a process across several frames.
      for (const [id, t] of views) {
        try {
          const wc = t.view?.webContents;
          if (!wc || wc.isDestroyed()) continue;
          for (const frame of wc.mainFrame.framesInSubtree) {
            if (frame.parent) put(frame.osProcessId, 'frame:' + id);
          }
        } catch { /* frame detached during navigation */ }
      }
      try { if (hsOv && hsOv.wc && !hsOv.wc.isDestroyed()) put(hsOv.wc.getOSProcessId(), 'overlay:search'); } catch { /* ignore */ }
      try { if (sgOv && sgOv.wc && !sgOv.wc.isDestroyed()) put(sgOv.wc.getOSProcessId(), 'overlay:omnisug'); } catch { /* ignore */ }
      for (const [id, view] of hiddenViews) {
        if (!view.webContents.isDestroyed()) put(view.webContents.getOSProcessId(), 'Extension · ' + (ses().extensions.getExtension(id)?.name || id));
      }
    } catch { /* ignore */ }
    const procs = app.getAppMetrics().map((m) => ({
      pid: m.pid,
      type: m.type,
      svc: m.serviceName || undefined,
      role: roleByPid.get(m.pid) || m.type,
      cpuPct: (m.cpu && Number.isFinite(m.cpu.percentCPUUsage)) ? Math.round(m.cpu.percentCPUUsage * 10) / 10 : 0,
      wakeups: (m.cpu && Number.isFinite(m.cpu.idleWakeupsPerSecond)) ? Math.round(m.cpu.idleWakeupsPerSecond) : 0,
      memMB: (m.memory && Number.isFinite(m.memory.workingSetSize)) ? Math.round(m.memory.workingSetSize / 1024) : 0,
      privateMB: Number.isFinite(m.memory?.privateBytes) ? m.memory.privateBytes / 1024 : null,
    }));
    const totalCPU = Math.round(procs.reduce((a, p) => a + p.cpuPct, 0) * 10) / 10;
    const totalMemMB = procs.reduce((a, p) => a + p.memMB, 0);
    const totalPrivateMB = procs.length && procs.every(p => p.privateMB !== null)
      ? Math.round(procs.reduce((sum, p) => sum + p.privateMB, 0)) : null;
    return { ok: true, ts: Date.now(), uptimeMs: Math.round(process.uptime() * 1000), totalCPU, totalMemMB, totalPrivateMB, procs };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
}
ipcMain.handle('perf:snapshot', processSnapshot);

let taskWindow = null;
function openTasks(mode) {
  if (taskWindow && !taskWindow.isDestroyed()) {
    if (taskWindow.isMinimized()) taskWindow.restore();
    taskWindow.show();
    taskWindow.focus();
    taskWindow.webContents.send('tasks:mode', mode);
    return;
  }
  const win = new BrowserWindow({
    title: 'Photon Task Manager', width: 920, height: 680, minWidth: 660, minHeight: 460,
    autoHideMenuBar: true, show: false, backgroundColor: UI_THEMES.windowBackground(themeId),
    webPreferences: { preload: path.join(__dirname, 'preload-tasks.js'), sandbox: true, contextIsolation: true },
  });
  taskWindow = win;
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.once('closed', () => { taskWindow = null; });
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, 'pages', 'tasks.html'), { hash: mode }).catch(() => win.close());
}
function taskSender(e) {
  return taskWindow && !taskWindow.isDestroyed() && e.sender === taskWindow.webContents &&
    e.senderFrame === e.sender.mainFrame;
}
ipcMain.handle('tasks:read', (e, mode) => {
  if (!taskSender(e)) return null;
  const tabs = [];
  const windows = [...winState.keys()];
  for (const [id, t] of views) {
    if (tabIsDead(t)) continue;
    const pid = t.view?.webContents.getOSProcessId() || 0;
    tabs.push({
      id, title: t.title || siteName(t.url), url: t.url, pid, window: windows.indexOf(t.win) + 1,
      pinned: !!t.pinned, sleeping: !!t.discarded, active: activeIdOf(t.win) === id,
      reason: t.discarded ? 'Sleeping' : protectedReason(id, t),
    });
  }
  const data = { tabs, theme: themeId, closed: closedTabs, gaming };
  if (mode === 'processes' && taskWindow.isVisible() && !taskWindow.isMinimized()) {
    data.metrics = processSnapshot();
    data.voice = voiceWorker?.session ? 'Listening' : voiceWorker?.ready ? 'Ready' : voiceStarting ? 'Loading' : 'Not loaded';
    data.gpu = app.getGPUFeatureStatus().gpu_compositing;
    data.extensionFailures = [...extensionFailures];
    data.blocking = !!adblocker;
  }
  return data;
});
ipcMain.handle('tasks:action', async (e, action, id) => {
  if (!taskSender(e)) return false;
  if (action === 'reopen') return reopenTab(firstWindow(), id);
  const tab = views.get(id);
  if (!tab || tabIsDead(tab) || tab.win.isDestroyed()) return false;
  const win = tab.win;
  if (action === 'show') {
    if (win.isMinimized()) win.restore();
    win.show();
    showTab(win, id);
    win.focus();
    return true;
  }
  if (action !== 'sleep' && action !== 'end') return false;
  // End only the selected tab, never a shared renderer or browser process.
  if (!await sleepTab(id, true)) return false;
  if (action === 'end' && tab.discarded && activeIdOf(win) !== id) closeTabById(win, id);
  return true;
});
ipcMain.handle('shell:open', (_e, url) => shell.openExternal(url));
// Password manager IPC: offer comes from the page detector (save-only);
// list/remove/reveal/update serve about:passwords. No read API is ever
// exposed to regular pages (their bridge simply doesn't exist there).
ipcMain.handle('pass:offer', async (e, data) => {
  try {
    if (!passReady()) return { ok: false };
    const host = data && String(data.host || '');
    const username = data ? String(data.username || '') : '';
    const password = data ? String(data.password || '') : '';
    if (!host || !password) return { ok: false };
    const store = loadPassStore();
    // "Offer to save passwords" off: never prompt and never silently update.
    if (store.ask === false) {
      console.log('[pass] save offer suppressed (ask to save is off)');
      return { ok: false, reason: 'off' };
    }
    if (store.never.includes(host)) return { ok: false, reason: 'never' };
    const existing = store.logins.find((l) => l.host === host && l.username === username);
    let encrypted = '';
    try { encrypted = safeStorage.encryptString(password).toString('base64'); } catch { return { ok: false }; }
    if (existing) {
      existing.password = encrypted; // silent password-change update
      existing.updated = Date.now();
      if (!existing.created) existing.created = existing.updated;
      savePassStore(store);
      return { ok: true, updated: true };
    }
    console.log(`[pass] offering save for ${host}`);
    let choice = null;
    try { choice = showSaveBubble(e, { host, username, password }); } catch { choice = null; }
    if (choice) {
      try { choice = await choice; } catch { choice = null; }
    }
    if (!choice) {
      // No window to host the bubble: native dialog fallback.
      const res = await dialog.showMessageBox(winForEvent(e), {
        type: 'question', buttons: ['Save password', 'Not now', 'Never for this site'],
        defaultId: 0, cancelId: 1, title: 'Photon Browser',
        message: `Save the password for ${username || 'this login'} on ${host}?`,
      });
      choice = { action: res.response === 0 ? 'save' : res.response === 2 ? 'never' : 'dismiss', username };
    }
    if (choice.action === 'save') {
      const u = String(choice.username !== undefined && choice.username !== null ? choice.username : username) || username;
      const entry = { host, username: u, password: encrypted, created: Date.now(), updated: Date.now() };
      const i = store.logins.findIndex((l) => l.host === host && l.username === u);
      if (i >= 0) store.logins[i] = entry; else store.logins.push(entry);
      savePassStore(store);
      console.log(`[pass] saved ${host}`);
      return { ok: true };
    }
    if (choice.action === 'never') {
      store.never.push(host);
      savePassStore(store);
    }
    return { ok: false };
  } catch { return { ok: false }; }
});
ipcMain.handle('pass:list', () => {
  const store = loadPassStore();
  return store.logins.map((l) => ({
    host: l.host,
    username: l.username,
    updated: l.updated || 0,
    created: l.created || l.updated || 0,
    used: l.used || 0,
  }));
});
ipcMain.handle('pass:remove', (_e, host, username) => {
  try {
    const store = loadPassStore();
    store.logins = store.logins.filter((l) => !(l.host === host && l.username === username));
    savePassStore(store);
    return { ok: true };
  } catch { return { ok: false }; }
});
// Reveal & edit from about:passwords. The bridge is scoped to that bundled
// page, and main double-checks the sender URL so no other webContents can
// pull decrypted credentials or rewrite the store.
function passwordsPageSender(e) {
  try {
    const u = String(e.sender.getURL() || '').replace(/\\/g, '/');
    return u.includes('pages/passwords.html');
  } catch { return false; }
}
ipcMain.handle('pass:reveal', (e, host, username) => {
  try {
    if (!passReady() || !passwordsPageSender(e)) return { ok: false, reason: 'denied' };
    const store = loadPassStore();
    const entry = store.logins.find((l) => l.host === host && l.username === username);
    if (!entry) return { ok: false, reason: 'missing' };
    const password = safeStorage.decryptString(Buffer.from(entry.password, 'base64'));
    return { ok: true, password };
  } catch (err) { return { ok: false, reason: String((err && err.message) || err) }; }
});
ipcMain.handle('pass:update', (e, data) => {
  try {
    if (!passReady() || !passwordsPageSender(e)) return { ok: false, reason: 'denied' };
    const host = String((data && data.host) || '');
    const username = String((data && data.username) || '');
    const newHost = String((data && data.newHost) || '').trim() || host;
    const newUsername = data && data.newUsername !== undefined && data.newUsername !== null
      ? String(data.newUsername) : username;
    const newPassword = data && data.newPassword !== undefined && data.newPassword !== null
      ? String(data.newPassword) : '';
    if (!host || !newHost) return { ok: false, reason: 'no-host' };
    const store = loadPassStore();
    const entry = store.logins.find((l) => l.host === host && l.username === username);
    if (!entry) return { ok: false, reason: 'missing' };
    // Editing onto a key that already exists merges into it (the old duplicate
    // is dropped) so the list never shows two rows for the same login.
    store.logins = store.logins.filter((l) => l === entry
      || !(l.host === newHost && l.username === newUsername));
    entry.host = newHost;
    entry.username = newUsername;
    if (newPassword) {
      // Blank keeps the stored password: clearing the field must not wipe it.
      entry.password = safeStorage.encryptString(newPassword).toString('base64');
    }
    entry.updated = Date.now();
    if (!entry.created) entry.created = entry.updated;
    savePassStore(store);
    console.log(`[pass] edited ${host} -> ${newHost}`);
    return { ok: true };
  } catch (err) { return { ok: false, reason: String((err && err.message) || err) }; }
});
ipcMain.handle('pass:add', (e, data) => {
  try {
    if (!passReady() || !passwordsPageSender(e)) return { ok: false, reason: 'denied' };
    const host = String((data && data.host) || '').trim();
    const username = data && data.username !== undefined && data.username !== null ? String(data.username) : '';
    const password = data && data.password !== undefined && data.password !== null ? String(data.password) : '';
    if (!host || !password) return { ok: false, reason: 'no-host' };
    const store = loadPassStore();
    const enc = safeStorage.encryptString(password).toString('base64');
    const now = Date.now();
    const i = store.logins.findIndex((l) => l.host === host && l.username === username);
    if (i >= 0) {
      store.logins[i].password = enc;
      store.logins[i].updated = now;
      if (!store.logins[i].created) store.logins[i].created = now;
    } else {
      store.logins.push({ host, username, password: enc, created: now, updated: now });
    }
    savePassStore(store);
    console.log(`[pass] added ${host}`);
    return { ok: true };
  } catch (err) { return { ok: false, reason: String((err && err.message) || err) }; }
});
// "Offer to save passwords" setting, read/written from about:passwords.
ipcMain.handle('pass:settings', (_e, patch) => {
  try {
    const store = loadPassStore();
    if (patch && typeof patch.ask === 'boolean') {
      store.ask = patch.ask;
      savePassStore(store);
      console.log(`[pass] ask to save = ${store.ask}`);
    }
    return { ok: true, ask: store.ask !== false };
  } catch { return { ok: false, ask: true }; }
});
// Credentials for the preload-side autofill watcher. Only our preload can
// invoke this (pages have no ipcRenderer), and the result never crosses into
// the page world — the preload fills the input itself.
ipcMain.handle('pass:autofill', (_e, host) => {
  try {
    if (!passReady()) return null;
    const login = newestLoginFor(String(host || ''));
    if (!login) return null;
    let password = '';
    try { password = safeStorage.decryptString(Buffer.from(login.password, 'base64')); } catch { return null; }
    if (!password) return null;
    markLoginUsed(login.host, login.username);
    return { username: login.username || '', password };
  } catch { return null; }
});
// ---------------------------------------------------------------------------
// Chrome-style password overlays: an account dropdown anchored to the focused
// login field, and a save bubble anchored under the toolbar. Both are child
// WebContentsViews of the window (browser chrome — pages can never read them),
// and only the owning tab ever receives decrypted credentials (via pass:fill).
// ---------------------------------------------------------------------------
const passOverlays = new Map(); // BrowserWindow -> { view, wc, kind, ... }
function tabForWc(wc) {
  if (!wc) return null;
  for (const t of views.values()) if (t.view?.webContents === wc) return t;
  return null;
}
function overlayForWc(wc) {
  for (const ov of passOverlays.values()) if (ov.wc === wc) return ov;
  return null;
}
async function zoomOf(wc) {
  try { const z = await Promise.resolve(wc.getZoomFactor()); return z > 0 ? z : 1; } catch { return 1; }
}
function loginsForHost(host) {
  const store = loadPassStore();
  let mine = store.logins.filter((l) => l.host === host);
  if (!mine.length) mine = store.logins.filter((l) => passHostMatches(l.host, host));
  mine.sort((a, b) => (b.updated || 0) - (a.updated || 0));
  return mine;
}
function pageURL(page) {
  return 'file://' + path.join(__dirname, 'pages', page).replace(/\\/g, '/');
}
function createPassOverlay(win, kind) {;
  closePassOverlay(win, 'recreate');
  const view = new WebContentsView({
    webPreferences: {
      session: ses(),
      contextIsolation: false,
      nodeIntegration: true,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  // Flagged like hidden tab views so showTab's cleanup loop keeps it; bounds
  // are managed by us, not layoutViews.
  view.__photonHidden = true;
  view.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width: 380, height: 48 });
  // White default view background would box the (transparent) page in; drop it
  // so only the card's own rounded surface composites over the page below.
  try { view.setBackgroundColor('#00000000'); } catch { /* ignore */ }
  win.contentView.addChildView(view);
  const ov = { view, wc: view.webContents, kind, win, tabWc: null, resolve: null, onNav: null, createdAt: Date.now() };
  passOverlays.set(win, ov);
  ov.wc.on('blur', () => { if (passOverlays.get(win) === ov) handleOverlayBlur(ov); });
  ov.wc.on('destroyed', () => {
    if (passOverlays.get(win) !== ov) return;
    passOverlays.delete(win);
    try { if (ov.resolve) ov.resolve({ action: 'dismiss' }); } catch { /* ignore */ }
  });
  const overlayFile = kind === 'drop' ? 'password-drop.html'
    : kind === 'save' ? 'password-save.html'
    : kind === 'card-drop' ? 'card-drop.html'
    : kind === 'card-save' ? 'card-save.html'
    : 'password-drop.html';
  ov.wc.loadURL(pageURL(overlayFile));
  ov.wc.once('did-fail-load', (_ev, code, desc) => console.log('[pass] overlay load failed:', kind, code, desc));
  return ov;
}
function closePassOverlay(win, why) {
  try {
    const ov = win && passOverlays.get(win);
    if (!ov) return;
    console.log('[drop] close', ov.kind, why);;
    passOverlays.delete(win);
    try {
      if (ov.tabWc && !ov.tabWc.isDestroyed()) {
        if (ov.onNav) {
          ov.tabWc.removeListener('did-navigate', ov.onNav);
          ov.tabWc.removeListener('did-finish-load', ov.onNav);
        }
        if (ov.onTabBlur) ov.tabWc.removeListener('blur', ov.onTabBlur);
      }
    } catch { /* ignore */ }
    if ((ov.kind === 'drop' || ov.kind === 'save') && ov.tabWc) {
      try {
        if (!ov.tabWc.isDestroyed()) ov.tabWc.send(ov.kind === 'drop' ? 'pass:drop-state' : 'pass:save-state', false);
      } catch { /* ignore */ }
    }
    if ((ov.kind === 'card-drop' || ov.kind === 'card-save') && ov.tabWc) {
      try {
        if (!ov.tabWc.isDestroyed()) ov.tabWc.send(ov.kind === 'card-drop' ? 'paym:drop-state' : 'paym:save-state', false);
      } catch { /* ignore */ }
    }
    try { if (ov.resolve) ov.resolve({ action: 'dismiss' }); } catch { /* ignore */ }
    try { win.contentView.removeChildView(ov.view); } catch { /* ignore */ }
    try { ov.wc.close(); } catch { /* ignore */ }
  } catch { /* ignore */ }
}
function handleOverlayBlur(ov) {
  // Clicking anywhere else (the page, another app) dismisses — inside clicks
  // never blur the overlay's own webContents. Defer: closing a webContents
  // from inside its own native blur dispatch re-enters destruction and crashes.
  setImmediate(() => {
    try {
      if (passOverlays.get(ov.win) !== ov) return;
      // Focus bounce right after creation: a pending page navigation (login
      // submit) steals focus back and would instantly dismiss the popup.
      // Re-assert instead; real outside clicks land well after this window.
      if (Date.now() - (ov.createdAt || 0) < 700) {
        try { ov.wc.focus(); } catch { /* ignore */ }
        return;
      }
      closePassOverlay(ov.win, 'blur');
    } catch { /* ignore */ }
  });
}
// Focused-field dropdown: preload reports the field rect, we anchor to it.
const dropPending = new Map(); // win -> token for the latest in-flight drop-open
let dropSeq = 0;
ipcMain.handle('pass:drop-open', async (e, data) => {
  try {
    if (!passReady()) return { ok: false, reason: 'not-ready' };
    const host = data && String(data.host || '');
    if (!host) return { ok: false, reason: 'no-host' };
    const items = loginsForHost(host);
    if (!items.length) return { ok: false, reason: 'no-items' };
    const tab = tabForWc(e.sender);
    if (!tab || !tab.win || tab.win.isDestroyed()) return { ok: false, reason: 'no-tab' };
    const win = tab.win;
    // Never stomp a save bubble that is up for this window.
    if ((passOverlays.get(win) || {}).kind === 'save') return { ok: false, reason: 'save-open' };
    const myToken = ++dropSeq;
    dropPending.set(win, myToken);
    const zf = await zoomOf(tab.view.webContents);
    if (dropPending.get(win) !== myToken) return { ok: false, reason: 'cancelled' };
    // Measure BEFORE creating the overlay: a 0-size window (minimized or
    // mid-transition) must not leave an orphan drop overlay behind.
    let [cw, ch] = win.getContentSize();
    if (cw <= 0 || ch <= 0) {
      try { if (win.isMinimized()) win.restore(); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 150));
      [cw, ch] = win.getContentSize();
      if (cw <= 0 || ch <= 0) {
        dropPending.delete(win);
        return { ok: false, reason: 'no-space' };
      }
    }
    if (dropPending.get(win) !== myToken) return { ok: false, reason: 'cancelled' };
    dropPending.delete(win);
    const rect = (data && data.rect) || {};
    const payload = { items: items.map((l) => ({ username: l.username || '' })), fav: (data && data.fav) || '' };
    const ov = createPassOverlay(win, 'drop');
    ov.host = host;
    ov.tabWc = tab.view.webContents;
    ov.onNav = () => closePassOverlay(win, 'navigate');
    try { ov.tabWc.on('did-navigate', ov.onNav); } catch { /* ignore */ }
    // The tab losing focus without the overlay gaining it means the user
    // clicked browser chrome or another window — Electron never blurs the
    // overlay in that case, so close from this side or the dropdown sticks
    // on screen (page clicks already dismiss it from the preload).
    try {
      ov.onTabBlur = () => {
        setImmediate(() => {
          try {
            if (passOverlays.get(win) !== ov || ov.kind !== 'drop') return;
            if (ov.wc && !ov.wc.isDestroyed() && ov.wc.isFocused()) return;
            closePassOverlay(win, 'tab-blur');
          } catch { /* ignore */ }
        });
      };
      ov.tabWc.on('blur', ov.onTabBlur);
    } catch { /* ignore */ }
    const vb = tab.view.getBounds();
    const w = Math.max(240, Math.min(360, Math.round((rect.w || 240) * zf)));
    let x = Math.round(vb.x + (rect.x || 0) * zf);
    x = Math.max(6, Math.min(x, Math.max(6, cw - w - 6)));
    const yBelow = Math.round(vb.y + ((rect.y || 0) + (rect.h || 0)) * zf + 4);
    ov.view.setBounds({ x, y: yBelow, width: w, height: 48 });
    ov.wc.once('did-finish-load', () => {;
      if (passOverlays.get(win) !== ov) return;
      try { ov.wc.send('drop-data', payload); } catch { return; }
      // Measure only after drop-data has rendered (box has children): measuring
      // too early returned an empty height, left the view at 48px and made the
      // taller list grow a scrollbar beside the dropdown.
      const measured = Promise.race([
        Promise.resolve(ov.wc.executeJavaScript(
          'new Promise(r=>{const t0=Date.now();const f=()=>{const b=document.getElementById("box");if((b&&b.children.length)||Date.now()-t0>600){requestAnimationFrame(()=>setTimeout(()=>r(document.body.scrollHeight||0),20));}else{setTimeout(f,16);}};f();})'
        )),
        new Promise((res) => setTimeout(() => res(0), 800)),
      ]).catch(() => 0);
      measured.then((hgt) => {
        if (passOverlays.get(win) !== ov) return;
        const h = Math.max(48, Math.min(Number(hgt) || 48, ch - 12));
        let y = yBelow;
        if (y + h > ch - 6) y = Math.round(vb.y + (rect.y || 0) * zf - h - 4);
        if (y < 4) y = 4;
        ov.view.setBounds({ x, y, width: w, height: h });;
        try { ov.wc.focus(); } catch { /* ignore */ }
        try { tab.view.webContents.send('pass:drop-state', true); } catch { /* ignore */ }
      });
      });
    return { ok: true, reason: 'created' };
  } catch (err) { return { ok: false, reason: 'throw:' + (err && err.message) }; }
});
// The page scrolls/resizes while the dropdown is open — follow the field.
ipcMain.on('pass:drop-move', async (e, rect) => {
  try {
    const tab = tabForWc(e.sender);
    if (!tab || !tab.win) return;
    const ov = passOverlays.get(tab.win);
    if (!ov || ov.kind !== 'drop' || ov.tabWc !== e.sender) return;
    const zf = await zoomOf(e.sender);
    const vb = tab.view.getBounds();
    const [cw, ch] = tab.win.getContentSize();
    const b = ov.view.getBounds();
    let x = Math.round(vb.x + (rect.x || 0) * zf);
    x = Math.max(6, Math.min(x, Math.max(6, cw - b.width - 6)));
    let y = Math.round(vb.y + ((rect.y || 0) + (rect.h || 0)) * zf + 4);
    if (y + b.height > ch - 6) y = Math.round(vb.y + (rect.y || 0) * zf - b.height - 4);
    if (y < 4) y = 4;
    ov.view.setBounds({ x, y, width: b.width, height: b.height });
  } catch { /* ignore */ }
});
ipcMain.on('pass:drop-close', (e) => {
  // Sender may be the overlay itself (Escape inside it) or the page (mousedown
  // away / Escape while page has focus / disconnected field).
  const ov = overlayForWc(e.sender);
  if (ov && ov.kind === 'drop') { closePassOverlay(ov.win, 'close'); return; }
  const tab = tabForWc(e.sender);
  if (tab && tab.win) {
    const o = passOverlays.get(tab.win);
    if (o && o.kind === 'drop') { closePassOverlay(tab.win, 'close'); return; }
    dropPending.delete(tab.win);
  }
});
ipcMain.on('pass:drop-pick', (e, username) => {
  const ov = overlayForWc(e.sender);
  if (!ov || ov.kind !== 'drop') return;
  try {
    const name = String(username || '');
    const mine = ov.host ? loginsForHost(ov.host) : [];
    const entry = mine.find((l) => String(l.username || '') === name) || mine[0];
    let plain = '';
    try { plain = safeStorage.decryptString(Buffer.from(entry.password, 'base64')); } catch { plain = ''; }
    if (plain && ov.tabWc && !ov.tabWc.isDestroyed()) {
      markLoginUsed(entry.host, entry.username);
      ov.tabWc.send('pass:fill', { username: String(entry.username || ''), password: plain });
    }
  } catch { /* ignore */ }
  closePassOverlay(ov.win, 'pick');
});
ipcMain.on('pass:drop-manage', (e) => {
  const ov = overlayForWc(e.sender);
  if (!ov) return;
  const win = ov.win;
  closePassOverlay(win, 'manage');
  try {
    openUrlInActiveTab(win, 'file://' + path.join(__dirname, 'pages', 'passwords.html').replace(/\\/g, '/'));
  } catch { /* ignore */ }
});
ipcMain.on('pass:save-resolve', (e, result) => {
  const ov = overlayForWc(e.sender);
  if (!ov || ov.kind !== 'save') return;
  const r = ov.resolve;
  ov.resolve = null;
  closePassOverlay(ov.win, 'resolved');
  try { r && r(result && result.action ? result : { action: 'dismiss' }); } catch { /* ignore */ }
});
// Page-side dismissal: clicking anywhere on the page dismisses the save
// bubble (Chrome parity — the overlay never sees the page's mousedown).
ipcMain.on('pass:save-dismiss', (e) => {
  try {
    const tab = tabForWc(e.sender);
    if (!tab || !tab.win) return;
    const ov = passOverlays.get(tab.win);
    if (ov && ov.kind === 'save') closePassOverlay(tab.win, 'page-click');
  } catch { /* ignore */ }
});
// ---------------------------------------------------------------------------
// 3g. Saved payment methods: DPAPI-encrypted vault (payments.json) mirroring
// the password manager. Cards are listed masked everywhere; full numbers and
// CVCs only ever leave main decrypted straight into a form fill or the
// bundled management page. Never synced, never sent anywhere.
// ---------------------------------------------------------------------------
function payFile() {
  return path.join(app.getPath('userData'), 'payments.json');
}
function loadPayStore() {
  try {
    const raw = fs.readFileSync(payFile(), 'utf8');
    const j = JSON.parse(raw);
    if (j && Array.isArray(j.cards) && Array.isArray(j.never)) {
      if (typeof j.saveFill !== 'boolean') j.saveFill = true;
      return j;
    }
  } catch { /* start fresh */ }
  return { cards: [], never: [], saveFill: true };
}
function savePayStore(store) {
  writeJson(payFile(), store);
}
function payNewId() {
  try {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  } catch { return String(Date.now()); }
}
function payBrand(number) {
  const d = String(number || '').replace(/\D/g, '');
  if (/^4/.test(d)) return 'Visa';
  if (/^5[1-5]/.test(d)) return 'Mastercard';
  if (/^3[47]/.test(d)) return 'Amex';
  if (/^6/.test(d)) return 'Discover';
  if (/^35/.test(d)) return 'JCB';
  return 'Card';
}
function payMasked(card) {
  return {
    id: card.id, label: card.label || '', brand: card.brand || payBrand(''),
    last4: card.last4 || '', expMonth: card.expMonth || '', expYear: card.expYear || '',
    name: card.name || '', hasCvc: !!card.cvc,
    created: card.created || 0, updated: card.updated || 0, used: card.used || 0,
  };
}
function payLuhnOk(number) {
  const d = String(number || '').replace(/\D/g, '');
  if (d.length < 12 || d.length > 19) return false;
  let sum = 0, dbl = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48;
    if (dbl) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}
function payEncrypt(text) {
  return safeStorage.encryptString(String(text || '')).toString('base64');
}
function payDecrypt(b64) {
  return safeStorage.decryptString(Buffer.from(String(b64 || ''), 'base64'));
}
ipcMain.handle('paym:settings', (_e, data) => {
  try {
    const store = loadPayStore();
    if (data && typeof data.saveFill === 'boolean') {
      store.saveFill = data.saveFill;
      savePayStore(store);
    }
    return { saveFill: store.saveFill !== false };
  } catch { return { saveFill: true }; }
});
ipcMain.handle('paym:list', () => {
  try {
    return loadPayStore().cards.map(payMasked);
  } catch { return []; }
});
ipcMain.handle('paym:add', (_e, data) => {
  try {
    if (!passReady()) return { ok: false, reason: 'not-ready' };
    const digits = String((data && data.number) || '').replace(/\D/g, '');
    if (!payLuhnOk(digits)) return { ok: false, reason: 'bad-number' };
    const store = loadPayStore();
    const dup = store.cards.find((c) => {
      try {
        return payDecrypt(c.number) === digits
          && String(c.expMonth || '') === String((data && data.expMonth) || '')
          && String(c.expYear || '') === String((data && data.expYear) || '');
      } catch { return false; }
    });
    if (dup) return { ok: false, reason: 'duplicate', id: dup.id };
    const entry = {
      id: payNewId(),
      label: String((data && data.label) || '').slice(0, 60),
      brand: String((data && data.brand) || payBrand(digits)),
      last4: digits.slice(-4),
      expMonth: String((data && data.expMonth) || '').replace(/\D/g, '').slice(0, 2),
      expYear: String((data && data.expYear) || '').replace(/\D/g, '').slice(-4),
      name: String((data && data.name) || '').slice(0, 80),
      number: payEncrypt(digits),
      cvc: (data && data.cvc) ? payEncrypt(String(data.cvc).replace(/\D/g, '').slice(0, 4)) : '',
      created: Date.now(), updated: Date.now(), used: 0,
    };
    store.cards.push(entry);
    savePayStore(store);
    return { ok: true, id: entry.id };
  } catch (err) { return { ok: false, reason: String((err && err.message) || err) }; }
});
ipcMain.handle('paym:remove', (_e, id) => {
  try {
    const store = loadPayStore();
    store.cards = store.cards.filter((c) => c.id !== String(id || ''));
    savePayStore(store);
    return { ok: true };
  } catch { return { ok: false }; }
});
// Reveal full number/CVC from about:payments only. Sender URL is checked like
// the password page so no other webContents can pull decrypted card data.
function paymentsPageSender(e) {
  try {
    const u = String(e.sender.getURL() || '').replace(/\\/g, '/');
    return u.includes('pages/payments.html');
  } catch { return false; }
}
ipcMain.handle('paym:reveal', (e, id) => {
  try {
    if (!passReady() || !paymentsPageSender(e)) return { ok: false, reason: 'denied' };
    const store = loadPayStore();
    const entry = store.cards.find((c) => c.id === String(id || ''));
    if (!entry) return { ok: false, reason: 'missing' };
    return {
      ok: true, number: payDecrypt(entry.number),
      cvc: entry.cvc ? payDecrypt(entry.cvc) : '',
    };
  } catch (err) { return { ok: false, reason: String((err && err.message) || err) }; }
});
// Offer to save a card seen in a checkout form. The CVC is never scooped
// from the page — it can only be added later from about:payments.
ipcMain.handle('paym:offer', async (e, data) => {
  try {
    if (!passReady()) return { ok: false };
    const store = loadPayStore();
    if (store.saveFill === false) return { ok: false, reason: 'off' };
    const host = data ? String(data.host || '') : '';
    const digits = String((data && data.number) || '').replace(/\D/g, '');
    if (!host || !payLuhnOk(digits)) return { ok: false };
    if (store.never.includes(host)) return { ok: false, reason: 'never' };
    if (store.cards.some((c) => { try { return payDecrypt(c.number) === digits; } catch { return false; } })) {
      return { ok: true, updated: true };
    }
    const brand = payBrand(digits);
    const last4 = digits.slice(-4);
    const expMonth = String((data && data.expMonth) || '').replace(/\D/g, '').slice(0, 2);
    const expYear = String((data && data.expYear) || '').replace(/\D/g, '').slice(-4);
    const name = String((data && data.name) || '').slice(0, 80);
    let choice = null;
    try { choice = showCardSaveBubble(e, { host, brand, last4, expMonth, expYear, name }); } catch { choice = null; }
    if (choice) {
      try { choice = await choice; } catch { choice = null; }
    }
    if (!choice) {
      const res = await dialog.showMessageBox(winForEvent(e), {
        type: 'question', buttons: ['Save card', 'Not now', 'Never for this site'],
        defaultId: 0, cancelId: 1, title: 'Photon Browser',
        message: `Save ${brand} ending in ${last4} for checkout on ${host}?`,
      });
      choice = { action: res.response === 0 ? 'save' : res.response === 2 ? 'never' : 'dismiss' };
    }
    if (choice.action === 'save') {
      const entry = {
        id: payNewId(), label: '', brand, last4, expMonth, expYear, name,
        number: payEncrypt(digits), cvc: '',
        created: Date.now(), updated: Date.now(), used: 0,
      };
      store.cards.push(entry);
      savePayStore(store);
      return { ok: true, id: entry.id };
    }
    if (choice.action === 'never') {
      store.never.push(host);
      savePayStore(store);
    }
    return { ok: false };
  } catch { return { ok: false }; }
});
// Checkout picker dropdown anchored under the card field. Cards are global
// (not per-site), so it always lists the whole vault.
ipcMain.handle('paym:drop-open', async (e, data) => {
  try {
    if (!passReady()) return { ok: false, reason: 'not-ready' };
    const store = loadPayStore();
    if (store.saveFill === false) return { ok: false, reason: 'off' };
    if (!store.cards.length) return { ok: false, reason: 'no-items' };
    const tab = tabForWc(e.sender);
    if (!tab || !tab.win || tab.win.isDestroyed()) return { ok: false, reason: 'no-tab' };
    const win = tab.win;
    if ((passOverlays.get(win) || {}).kind === 'save') return { ok: false, reason: 'save-open' };
    const zf = await zoomOf(tab.view.webContents);
    let [cw, ch] = win.getContentSize();
    if (cw <= 0 || ch <= 0) {
      try { if (win.isMinimized()) win.restore(); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 150));
      [cw, ch] = win.getContentSize();
      if (cw <= 0 || ch <= 0) return { ok: false, reason: 'no-space' };
    }
    const rect = (data && data.rect) || {};
    const payload = {
      items: store.cards.map((c) => ({
        id: c.id, label: c.label || '', brand: c.brand || '', last4: c.last4 || '',
        expMonth: c.expMonth || '', expYear: c.expYear || '', hasCvc: !!c.cvc,
      })),
      fav: (data && data.fav) || '',
    };
    const ov = createPassOverlay(win, 'card-drop');
    ov.host = '';
    ov.tabWc = tab.view.webContents;
    ov.onNav = () => closePassOverlay(win, 'navigate');
    try { ov.tabWc.on('did-navigate', ov.onNav); } catch { /* ignore */ }
    try {
      ov.onTabBlur = () => {
        setImmediate(() => {
          try {
            if (passOverlays.get(win) !== ov || ov.kind !== 'card-drop') return;
            if (ov.wc && !ov.wc.isDestroyed() && ov.wc.isFocused()) return;
            closePassOverlay(win, 'tab-blur');
          } catch { /* ignore */ }
        });
      };
      ov.tabWc.on('blur', ov.onTabBlur);
    } catch { /* ignore */ }
    const vb = tab.view.getBounds();
    const w = Math.max(260, Math.min(380, Math.round((rect.w || 260) * zf)));
    let x = Math.round(vb.x + (rect.x || 0) * zf);
    x = Math.max(6, Math.min(x, Math.max(6, cw - w - 6)));
    const yBelow = Math.round(vb.y + ((rect.y || 0) + (rect.h || 0)) * zf + 4);
    ov.view.setBounds({ x, y: yBelow, width: w, height: 48 });
    ov.wc.once('did-finish-load', () => {
      if (passOverlays.get(win) !== ov) return;
      try { ov.wc.send('card-drop-data', payload); } catch { return; }
      const measured = Promise.race([
        Promise.resolve(ov.wc.executeJavaScript(
          'new Promise(r=>{const t0=Date.now();const f=()=>{const b=document.getElementById("box");if((b&&b.children.length)||Date.now()-t0>600){requestAnimationFrame(()=>setTimeout(()=>r(document.body.scrollHeight||0),20));}else{setTimeout(f,16);}};f();})'
        )),
        new Promise((res) => setTimeout(() => res(0), 800)),
      ]).catch(() => 0);
      measured.then((hgt) => {
        if (passOverlays.get(win) !== ov) return;
        const h = Math.max(48, Math.min(Number(hgt) || 48, ch - 12));
        let y = yBelow;
        if (y + h > ch - 6) y = Math.round(vb.y + (rect.y || 0) * zf - h - 4);
        if (y < 4) y = 4;
        ov.view.setBounds({ x, y, width: w, height: h });
        try { ov.wc.focus(); } catch { /* ignore */ }
        try { if (ov.tabWc && !ov.tabWc.isDestroyed()) ov.tabWc.send('paym:drop-state', true); } catch { /* ignore */ }
      });
    });
    return { ok: true, reason: 'created' };
  } catch (err) { return { ok: false, reason: 'throw:' + (err && err.message) }; }
});
ipcMain.on('paym:drop-close', (e) => {
  const ov = overlayForWc(e.sender);
  if (ov && (ov.kind === 'card-drop' || ov.kind === 'card-save')) { closePassOverlay(ov.win, 'close'); return; }
  const tab = tabForWc(e.sender);
  if (tab && tab.win) {
    const o = passOverlays.get(tab.win);
    if (o && (o.kind === 'card-drop' || o.kind === 'card-save')) { closePassOverlay(tab.win, 'close'); return; }
  }
});
ipcMain.on('paym:drop-move', async (e, rect) => {
  try {
    const tab = tabForWc(e.sender);
    if (!tab || !tab.win) return;
    const ov = passOverlays.get(tab.win);
    if (!ov || ov.kind !== 'card-drop' || ov.tabWc !== e.sender) return;
    const zf = await zoomOf(e.sender);
    const vb = tab.view.getBounds();
    const [cw, ch] = tab.win.getContentSize();
    const b = ov.view.getBounds();
    let x = Math.round(vb.x + (rect.x || 0) * zf);
    x = Math.max(6, Math.min(x, Math.max(6, cw - b.width - 6)));
    let y = Math.round(vb.y + ((rect.y || 0) + (rect.h || 0)) * zf + 4);
    if (y + b.height > ch - 6) y = Math.round(vb.y + (rect.y || 0) * zf - b.height - 4);
    if (y < 4) y = 4;
    ov.view.setBounds({ x, y, width: b.width, height: b.height });
  } catch { /* ignore */ }
});
ipcMain.on('paym:drop-pick', (e, id) => {
  const ov = overlayForWc(e.sender);
  if (!ov || ov.kind !== 'card-drop') return;
  try {
    const store = loadPayStore();
    const entry = store.cards.find((c) => c.id === String(id || ''));
    if (!entry) return;
    let number = '', cvc = '';
    try { number = payDecrypt(entry.number); } catch { return; }
    try { cvc = entry.cvc ? payDecrypt(entry.cvc) : ''; } catch { cvc = ''; }
    if (number && ov.tabWc && !ov.tabWc.isDestroyed()) {
      entry.used = Date.now();
      savePayStore(store);
      ov.tabWc.send('paym:fill', {
        number, name: String(entry.name || ''),
        expMonth: String(entry.expMonth || ''), expYear: String(entry.expYear || ''),
        cvc,
      });
    }
  } catch { /* ignore */ }
  closePassOverlay(ov.win, 'pick');
});
ipcMain.on('paym:drop-manage', (e) => {
  const ov = overlayForWc(e.sender);
  if (!ov) return;
  const win = ov.win;
  closePassOverlay(win, 'manage');
  try {
    openUrlInActiveTab(win, 'file://' + path.join(__dirname, 'pages', 'payments.html').replace(/\\/g, '/'));
  } catch { /* ignore */ }
});
ipcMain.on('paym:save-resolve', (e, result) => {
  const ov = overlayForWc(e.sender);
  if (!ov || ov.kind !== 'card-save') return;
  const r = ov.resolve;
  ov.resolve = null;
  closePassOverlay(ov.win, 'resolved');
  try { r && r(result && result.action ? result : { action: 'dismiss' }); } catch { /* ignore */ }
});
ipcMain.on('paym:save-dismiss', (e) => {
  try {
    const tab = tabForWc(e.sender);
    if (!tab || !tab.win) return;
    const ov = passOverlays.get(tab.win);
    if (ov && ov.kind === 'card-save') closePassOverlay(tab.win, 'page-click');
  } catch { /* ignore */ }
});
// Card save bubble anchored top-right under the toolbar. Resolves
// { action: 'save'|'never'|'dismiss' } or null with no hosting window.
function showCardSaveBubble(e, data) {
  const tab = tabForWc(e.sender);
  if (!tab || !tab.win || tab.win.isDestroyed()) return null;
  const win = tab.win;
  const [cw, ch] = win.getContentSize();
  if (cw <= 0 || ch <= 0) return null;
  const w = Math.max(300, Math.min(400, cw - 46));
  const x = Math.max(4, cw - w - 14);
  const y = TOOLBAR_HEIGHT + 12;
  const ov = createPassOverlay(win, 'card-save');
  ov.tabWc = tab.view.webContents;
  ov.onNav = () => {
    try {
      if (passOverlays.get(win) === ov && ov.tabWc && !ov.tabWc.isDestroyed()) ov.tabWc.send('paym:save-state', true);
    } catch { /* ignore */ }
  };
  try { ov.tabWc.on('did-finish-load', ov.onNav); } catch { /* ignore */ }
  ov.view.setBounds({ x, y, width: w, height: 264 });
  return new Promise((resolve) => {
    ov.resolve = resolve;
    ov.wc.once('did-finish-load', () => {
      if (passOverlays.get(win) !== ov) return;
      try { ov.wc.send('card-save-data', data); ov.wc.focus(); } catch { /* ignore */ }
      try { if (ov.tabWc && !ov.tabWc.isDestroyed()) ov.tabWc.send('paym:save-state', true); } catch { /* ignore */ }
      Promise.race([
        ov.wc.executeJavaScript('new Promise(r=>requestAnimationFrame(()=>setTimeout(()=>r(document.body.scrollHeight||0),20)))'),
        new Promise((res) => setTimeout(() => res(0), 300)),
      ]).then((hgt) => {
        if (passOverlays.get(win) !== ov) return;
        const h = Math.max(120, Math.min(Number(hgt) || 264, ch - y - 6));
        try { ov.view.setBounds({ x, y, width: w, height: h }); } catch { /* ignore */ }
      }).catch(() => {});
    });
  });
}
// Save bubble anchored top-right under the toolbar (Chrome's omnibox anchor).
// Resolves { action: 'save'|'never'|'dismiss', username } or null when there
// is no window to host it (caller falls back to the native dialog).
function showSaveBubble(e, data) {
  const tab = tabForWc(e.sender);
  if (!tab || !tab.win || tab.win.isDestroyed()) return null;
  const win = tab.win;
  const [cw, ch] = win.getContentSize();
  if (cw <= 0 || ch <= 0) return null;
  // Card anchors 12px under the toolbar, 14px from the right edge. The view
  // matches the card exactly (shadow was removed, so there is no margin to
  // fill) and the height is re-fit to the measured card after load so no
  // transparent strip can swallow clicks meant for the page underneath.
  const w = Math.max(300, Math.min(400, cw - 46));
  const x = Math.max(4, cw - w - 14);
  const y = TOOLBAR_HEIGHT + 12;
  const ov = createPassOverlay(win, 'save');
  ov.tabWc = tab.view.webContents;
  // A login submit navigates right after the offer: the new document's
  // preload starts with saveOpen=false, so re-assert once it has loaded —
  // otherwise page clicks can no longer dismiss the (persisted) bubble.
  ov.onNav = () => {
    try {
      if (passOverlays.get(win) === ov && ov.tabWc && !ov.tabWc.isDestroyed()) ov.tabWc.send('pass:save-state', true);
    } catch { /* ignore */ }
  };
  try { ov.tabWc.on('did-finish-load', ov.onNav); } catch { /* ignore */ }
  ov.view.setBounds({ x, y, width: w, height: 264 });
  return new Promise((resolve) => {
    ov.resolve = resolve;
    ov.wc.once('did-finish-load', () => {
      if (passOverlays.get(win) !== ov) return;
      try { ov.wc.send('save-data', data); ov.wc.focus(); } catch { /* ignore */ }
      try { if (ov.tabWc && !ov.tabWc.isDestroyed()) ov.tabWc.send('pass:save-state', true); } catch { /* ignore */ }
      Promise.race([
        ov.wc.executeJavaScript('new Promise(r=>requestAnimationFrame(()=>setTimeout(()=>r(document.body.scrollHeight||0),20)))'),
        new Promise((res) => setTimeout(() => res(0), 300)),
      ]).then((hgt) => {
        if (passOverlays.get(win) !== ov) return;
        const h = Math.max(120, Math.min(Number(hgt) || 264, ch - y - 6));
        try { ov.view.setBounds({ x, y, width: w, height: h }); } catch { /* ignore */ }
      }).catch(() => {});
    });
  });
}
// Background-host support: live tab snapshot + tab creation for shims.
ipcMain.handle('sb:tabs-snapshot', (e) => {
  const win = winForEvent(e) || focusedWin();
  let activeWc = -1;
  try {
    const t = views.get(activeIdOf(win));
    if (t?.view) activeWc = t.view.webContents.id;
  } catch { /* ignore */ }
  const tabs = [];
  for (const t of views.values()) {
    try {
      if (t.view) tabs.push({ id: t.view.webContents.id, url: t.url, title: t.title || t.url, active: t.view.webContents.id === activeWc });
    } catch { /* ignore */ }
  }
  return { tabs, activeId: activeWc };
});
ipcMain.handle('sb:tabs-create', (e, props) => {
  const win = winForEvent(e) || focusedWin();
  if (!win) return { ok: false };
  const url = props && typeof props.url === 'string' ? props.url : HOME_URL;
  const nid = createTab(win, url);
  if (!props || props.active !== false) showTab(win, nid);
  return { ok: true };
});
// Lets bundled pages adapt (e.g. hide dev-only buttons in the final build).
ipcMain.handle('app:packaged', () => app.isPackaged);
// Home-tab scenery: shuffled pack items already on disk (file:// URLs the
// bundled new-tab page can show). Kicks off the background fetch so the
// pack fills in on first run; canvas fallback covers the gap.
ipcMain.handle('scene:list', async () => {
  ensureScenery().catch(() => {});
  const dir = sceneryDir();
  const items = [];
  for (const s of (SCENERY_ENABLED ? SCENERY : [])) {
    const full = path.join(dir, s.file);
    if (!fs.existsSync(full)) continue;
    items.push({
      kind: s.kind,
      url: 'file://' + full.replace(/\\/g, '/'),
      label: s.credit ? `${s.title} — ${s.credit}` : s.title,
      fx: s.fx || [],
    });
  }
  // Custom drop-in folder: any photo/video the user adds joins the shuffle
  // automatically (e.g. clips they download themselves). No fx — content unknown.
  const customDir = path.join(dir, 'custom');
  try {
    fs.mkdirSync(customDir, { recursive: true });
    for (const ent of fs.readdirSync(customDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      const kind = ['.mp4', '.webm', '.ogv'].includes(ext) ? 'video'
        : ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext) ? 'image' : null;
      if (!kind) continue;
      const title = path.basename(ent.name, ext).replace(/[_-]+/g, ' ').slice(0, 60) || 'Custom';
      items.push({
        kind,
        url: 'file://' + encodeURI(path.join(customDir, ent.name).replace(/\\/g, '/')),
        label: title,
        fx: [],
      });
    }
  } catch { /* ignore */ }
  return items;
});
// User-curated live feeds (scenery/custom/live.txt, one per line):
// YouTube watch URLs / bare IDs play through the embed chain (blocked
// ones auto-skip in-page); direct .mp4/.webm/.ogv URLs play natively.
ipcMain.handle('scene:live', () => {
  const out = [];
  try {
    const file = path.join(sceneryDir(), 'custom', 'live.txt');
    if (!fs.existsSync(file)) return out;
    for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = line.match(/(?:youtube\.com\/(?:watch\?[^#]*v=|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
      if (m) { out.push({ type: 'youtube', id: m[1] }); continue; }
      if (/^[A-Za-z0-9_-]{11}$/.test(line)) { out.push({ type: 'youtube', id: line }); continue; }
      if (/^https?:\/\//i.test(line) && /\.(mp4|webm|ogv)(\?|#|$)/i.test(line)) {
        out.push({ type: 'file', url: line });
      }
    }
  } catch { /* ignore */ }
  return out;
});
// New-tab mic: Whisper first (strongest on single words); Vosk, then SAPI
// fallbacks. Engine-level failures cascade; heard-but-unintelligible
// results return as-is.
// One-shot fallback chain (whisper, then Vosk, then SAPI) used when
// whisper priming isn't available (e.g. result called with no session).
async function voiceListenChain() {
  const engineFail = (r) => !r || r.reason === 'unavailable' || r.reason === 'spawn-failed';
  try {
    const w = await ensureWhisper();
    const r = await listenWhisper(w);
    if (r.ok || !engineFail(r)) return r;
  } catch { /* cascade */ }
  try {
    const v = await ensureVosk();
    const r = await listenVosk(v, v.model);
    if (r.ok || !engineFail(r)) return r;
  } catch { /* fall through to SAPI */ }
  return listenSapi();
}
ipcMain.handle('voice:prime', async () => {
  voiceSessionKill();
  const generation = voiceGeneration;
  let w;
  try {
    w = await ensureWorker();
  } catch { return { ok: false }; }
  if (generation !== voiceGeneration || stopping || w.dead) return { ok: false };
  clearTimeout(voiceIdle);
  const session = { worker: true, listening: false, out: '', finished: false, result: null, waiters: [], primeResolve: null };
  voiceSession = session;
  w.session = session;
  try { w.child.stdin.write('GO\n'); } catch { voiceSessionKill(); return { ok: false }; }
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (voiceSession === session) voiceSessionKill();
      resolve({ ok: false });
    }, 25000);
    session.primeResolve = (ok) => {
      clearTimeout(timer);
      if (!ok && voiceSession === session) voiceSessionKill();
      resolve({ ok: !!ok });
    };
  });
});
ipcMain.handle('voice:result', async () => {
  const session = voiceSession;
  if (!session) return voiceListenChain();
  if (session.finished) {
    voiceSession = null;
    return session.result;
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve({ ok: false, reason: 'timeout' });
      if (voiceSession === session) voiceSessionKill();
    }, 150000);
    session.waiters.push((r) => { clearTimeout(timer); voiceSession = null; resolve(r); });
  });
});
ipcMain.handle('voice:cancel', () => { voiceSessionKill(); return { ok: true }; });

// Google Web Speech (same endpoint Chrome's own voice search uses) - the
// page captures mic PCM via getUserMedia and hands it over here, so this is
// "Google's mic" rather than the offline engines above. PHOTON_VOICE=local
// forces the PC engines instead (privacy / no-cloud), PHOTON_VOICE=google
// disables the offline fallback so a network failure surfaces as an error.
const VOICE_KEY = process.env.PHOTON_GOOGLE_SPEECH_KEY || 'AIzaSyBOti4mM-6x9WDnZIjIeyEU21OpBXqWBgw';
function googleSpeechPost(pcm, rate) {
  return new Promise((resolve) => {
    const url = 'https://www.google.com/speech-api/v2/recognize'
      + '?client=chromium&lang=en-US&maxResults=3&key=' + VOICE_KEY;
    const req = https.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/l16; rate=' + (rate || 16000),
        'Content-Length': pcm.length,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
          + '(KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve({ ok: false, reason: 'network' });
        // Newline-delimited JSON; the payload line carries result[0].alternative.
        let text = '';
        for (const line of data.split('\n')) {
          if (!line.trim()) continue;
          try {
            const j = JSON.parse(line);
            const alt = j && j.result && j.result[0] && j.result[0].alternative
              && j.result[0].alternative[0];
            if (alt && alt.transcript) text = String(alt.transcript).trim();
          } catch { /* partial line - ignore */ }
        }
        if (text) resolve({ ok: true, text });
        else resolve({ ok: false, reason: 'no-speech' });
      });
    });
    req.on('error', () => resolve({ ok: false, reason: 'network' }));
    req.setTimeout(20000, () => { req.destroy(); resolve({ ok: false, reason: 'timeout' }); });
    req.end(pcm);
  });
}
ipcMain.handle('voice:google', async (_e, b64, rate) => {
  try {
    if (process.env.PHOTON_VOICE === 'local') return { ok: false, reason: 'disabled' };
    const pcm = Buffer.from(String(b64 || ''), 'base64');
    if (pcm.length < 3200) return { ok: false, reason: 'no-speech' };
    return await googleSpeechPost(pcm, Number(rate) || 16000);
  } catch (err) {
    return { ok: false, reason: 'network', detail: String((err && err.message) || err) };
  }
});
// (old one-shot voice:cancel removed — the session-aware handler above covers it)
// (showQualityMenu/yt:menu removed — the converter now lives in the downloads
// menu, which starts page downloads through dl:start and shows them as records)
// ---------------------------------------------------------------------------
// Import & export (about:import only): bookmarks from Chrome/Edge/Firefox
// profiles or an HTML/JSON file, passwords from a CSV exported by any
// browser. Passwords are deliberately NOT scraped out of other browsers'
// stores: Chrome 127+ app-bounds its key to SYSTEM and Firefox wraps
// everything in an NSS key4.db - both only offer a user-visible CSV export,
// which is exactly what we consume here.
// ---------------------------------------------------------------------------
function impSender(e) {
  try {
    const u = String(e.sender.getURL() || '').replace(/\\/g, '/');
    // The import page and the Photon Transfer popup share this bridge.
    return u.includes('pages/import.html') || u.includes('pages/transfer.html');
  } catch { return false; }
}
function sanitizeBookmarkUrl(u) {
  const s = String(u || '').trim().slice(0, 4096);
  if (!s) return '';
  if (/^(javascript|data|vbscript):/i.test(s)) return '';
  return s;
}
function openSqlite(file) {
  let DatabaseSync = null;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { return null; }
  if (!DatabaseSync) return null;
  try { return new DatabaseSync(file, { readOnly: true }); } catch { /* option mismatch */ }
  try { return new DatabaseSync(file); } catch { return null; }
}
function countChromeBookmarks(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    let n = 0;
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'url' && node.url) n++;
      else if (Array.isArray(node.children)) node.children.forEach(walk);
    };
    if (j && j.roots) Object.values(j.roots).forEach(walk);
    return n;
  } catch { return -1; }
}
function chromeImportSources(brand, root) {
  const out = [];
  try {
    let names = {};
    try {
      const ls = JSON.parse(fs.readFileSync(path.join(root, 'Local State'), 'utf8'));
      names = (ls && ls.profile && ls.profile.info_cache) || {};
    } catch { /* no display names */ }
    for (const d of fs.readdirSync(root)) {
      if (d === 'System Profile' || d === 'Guest Profile') continue;
      const bm = path.join(root, d, 'Bookmarks');
      if (!fs.existsSync(bm)) continue;
      const meta = names[d] || {};
      out.push({
        id: brand + ':' + d,
        browser: brand,
        label: (brand === 'chrome' ? 'Chrome' : 'Edge') + '  ' + (meta.name || d),
        count: countChromeBookmarks(bm),
      });
    }
  } catch { /* browser not installed */ }
  return out;
}
function firefoxImportSources() {
  const out = [];
  const root = path.join(app.getPath('appData'), 'Mozilla', 'Firefox', 'Profiles');
  try {
    for (const d of fs.readdirSync(root)) {
      const db = path.join(root, d, 'places.sqlite');
      if (!fs.existsSync(db)) continue;
      let count = -1;
      const con = openSqlite(db);
      if (con) {
        try {
          const row = con.prepare(`SELECT COUNT(*) AS c FROM moz_bookmarks b JOIN moz_places p ON b.fk = p.id WHERE b.type = 1 AND p.url NOT LIKE 'place:%'`).get();
          count = Number(row && row.c) || 0;
        } catch { /* live db may reject the query */ }
        try { con.close(); } catch { /* ignore */ }
      }
      out.push({ id: 'firefox:' + d, browser: 'firefox', label: 'Firefox  ' + d.replace(/\.default.*$/, ''), count });
    }
  } catch { /* not installed */ }
  return out;
}
function chromeBookmarkFile(id) {
  const s = String(id || '');
  const sep = s.indexOf(':');
  if (sep < 1) return null;
  const brand = s.slice(0, sep);
  const dir = s.slice(sep + 1);
  if (!/^[A-Za-z0-9 _.-]+$/.test(dir) || dir.includes('..')) return null;
  const base = process.env.LOCALAPPDATA || '';
  const root = brand === 'chrome'
    ? path.join(base, 'Google', 'Chrome', 'User Data')
    : brand === 'edge' ? path.join(base, 'Microsoft', 'Edge', 'User Data') : null;
  if (!root) return null;
  const f = path.join(root, dir, 'Bookmarks');
  return fs.existsSync(f) ? f : null;
}
function firefoxPlacesFile(id) {
  const dir = String(id || '').replace(/^firefox:/, '');
  if (!/^[A-Za-z0-9._ -]+$/.test(dir) || dir.includes('..')) return null;
  const f = path.join(app.getPath('appData'), 'Mozilla', 'Firefox', 'Profiles', dir, 'places.sqlite');
  return fs.existsSync(f) ? f : null;
}
function walkChromeBookmarks(roots, out) {
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'url' && node.url) out.push({ name: String(node.name || ''), url: String(node.url) });
    else if (Array.isArray(node.children)) node.children.forEach(walk);
  };
  if (roots) Object.values(roots).forEach(walk);
}
function parseNetscapeHtml(html, out) {
  // Netscape bookmark file (what Chrome/Firefox/Edge export and import).
  // Double- and single-quoted hrefs handled separately so URLs containing
  // an apostrophe aren't truncated at it. Entities decode once, left to
  // right (&amp; first), matching how a browser unescapes the attribute.
  const decode = (s) => String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
  const re = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const name = decode(m[3].replace(/<[^>]*>/g, '')).trim();
    const url = decode(m[1] != null ? m[1] : m[2]);
    out.push({ name, url });
    if (out.length >= 20000) break;
  }
}
// RFC4180 CSV reader: quotes, doubled quotes, CR/LF endings.
function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let q = false;
  const s = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x !== '')) rows.push(row);
  return rows;
}
function csvPasswordRows(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const head = rows[0].map((h) => String(h).trim().toLowerCase());
  const looksHeader = head.some((h) => ['url', 'login_uri', 'uri', 'username', 'login_username', 'password', 'login_password', 'name', 'title'].includes(h));
  let idx;
  if (looksHeader) {
    const find = (...names) => head.findIndex((h) => names.includes(h));
    idx = {
      name: find('name', 'title'),
      url: find('url', 'login_uri', 'uri', 'website', 'origin'),
      user: find('username', 'login_username', 'user', 'email', 'login'),
      pass: find('password', 'login_password', 'pass', 'pwd'),
    };
    rows.shift();
  } else if (rows[0].length >= 4) {
    idx = { name: 0, url: 1, user: 2, pass: 3 }; // Chrome positional export
    rows.shift();
  } else {
    idx = { name: -1, url: 0, user: 1, pass: 2 }; // url,username,password
    rows.shift();
  }
  const out = [];
  for (const r of rows) {
    const get = (i) => (i >= 0 && i < r.length ? String(r[i]).trim() : '');
    out.push({ name: get(idx.name), url: get(idx.url), username: get(idx.user), password: get(idx.pass) });
  }
  return out;
}
function hostFromUrlish(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : 'https://' + s).hostname;
  } catch { return s.replace(/^www\./, ''); }
}
function netscapeHtml(items) {
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<Title>Bookmarks</Title>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
  ];
  for (const b of items) lines.push(`    <DT><A HREF="${esc(b.url)}">${esc(b.name || b.url)}</A>`);
  lines.push('</DL><p>');
  return lines.join('\n');
}
// Request/response bridge to the toolbar renderer (the only place bookmark
// state lives): main sends a task, renderer answers on bookmarks:answer.
let impSeq = 0;
const impPending = new Map();
function askToolbar(win, payload, timeoutMs) {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) return resolve(null);
    const id = ++impSeq;
    const t = setTimeout(() => { impPending.delete(id); resolve(null); }, timeoutMs || 8000);
    impPending.set(id, (res) => { clearTimeout(t); impPending.delete(id); resolve(res); });
    try { win.webContents.send('bookmarks:ask', Object.assign({ id }, payload)); }
    catch { clearTimeout(t); impPending.delete(id); resolve(null); }
  });
}
ipcMain.on('bookmarks:answer', (_e, id, res) => {
  const cb = impPending.get(Number(id));
  if (cb) cb(res || { ok: false });
});
ipcMain.handle('imp:sources', (e) => {
  if (!impSender(e)) return { ok: false, reason: 'denied', sources: [] };
  const sources = [
    ...chromeImportSources('chrome', path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data')),
    ...chromeImportSources('edge', path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'User Data')),
    ...firefoxImportSources(),
  ];
  return { ok: true, sources };
});
ipcMain.handle('imp:import-bookmarks', async (e, src) => {
  if (!impSender(e)) return { ok: false, reason: 'denied' };
  try {
    const kind = String((src && src.kind) || 'auto');
    const items = [];
    if (kind === 'auto') {
      const cf = chromeBookmarkFile((src && src.id) || '');
      if (cf) {
        const j = JSON.parse(fs.readFileSync(cf, 'utf8'));
        walkChromeBookmarks(j && j.roots, items);
      } else {
        const pf = firefoxPlacesFile((src && src.id) || '');
        if (!pf) return { ok: false, reason: 'unknown-source' };
        const con = openSqlite(pf);
        if (!con) return { ok: false, reason: 'no-sqlite' };
        try {
          const rows = con.prepare(`SELECT b.title AS t, p.url AS u FROM moz_bookmarks b JOIN moz_places p ON b.fk = p.id WHERE b.type = 1 AND p.url NOT LIKE 'place:%' ORDER BY b.id`).all();
          for (const r of rows) items.push({ name: String((r && r.t) || ''), url: String((r && r.u) || '') });
        } finally { try { con.close(); } catch { /* ignore */ } }
      }
    } else if (kind === 'html' || kind === 'json' || kind === 'file') {
      const fmt = kind === 'json' ? 'json' : 'html';
      let f = String((src && src.path) || '');
      if (!f) {
        const res = await dialog.showOpenDialog(winForEvent(e) || focusedWin(), {
          title: 'Import bookmarks',
          filters: fmt === 'json'
            ? [{ name: 'JSON', extensions: ['json'] }, { name: 'All files', extensions: ['*'] }]
            : [{ name: 'Bookmark HTML', extensions: ['html', 'htm'] }, { name: 'All files', extensions: ['*'] }],
          properties: ['openFile'],
        });
        if (res.canceled || !res.filePaths[0]) return { ok: false, reason: 'canceled' };
        f = res.filePaths[0];
      }
      if (!fs.existsSync(f)) return { ok: false, reason: 'no-file' };
      if (fmt === 'json') {
        const j = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (Array.isArray(j)) {
          for (const it of j) if (it && typeof it === 'object') items.push({ name: String(it.name || ''), url: String(it.url || '') });
        } else if (j && Array.isArray(j.bookmarks)) {
          for (const it of j.bookmarks) if (it && typeof it === 'object') items.push({ name: String(it.name || ''), url: String(it.url || '') });
        } else return { ok: false, reason: 'bad-json' };
      } else {
        parseNetscapeHtml(fs.readFileSync(f, 'utf8'), items);
      }
    } else {
      return { ok: false, reason: 'bad-kind' };
    }
    const clean = [];
    const seen = new Set();
    for (const it of items) {
      const u = sanitizeBookmarkUrl(it.url);
      if (!u || seen.has(u)) continue;
      seen.add(u);
      clean.push({ name: String(it.name || '').trim().slice(0, 200), url: u });
      if (clean.length >= 20000) break;
    }
    return { ok: true, items: clean };
  } catch (err) { return { ok: false, reason: String((err && err.message) || err) }; }
});
ipcMain.handle('imp:apply-bookmarks', async (e, items) => {
  if (!impSender(e)) return { ok: false, reason: 'denied' };
  const win = winForEvent(e) || focusedWin();
  const list = (Array.isArray(items) ? items : []).slice(0, 20000)
    .map((it) => ({ name: String((it && it.name) || '').slice(0, 200), url: sanitizeBookmarkUrl(it && it.url) }))
    .filter((it) => it.url);
  const res = await askToolbar(win, { type: 'import', items: list });
  if (!res) return { ok: false, reason: 'no-toolbar' };
  if (res.ok) console.log(`[imp] bookmarks +${res.added} (skipped ${res.skipped})`);
  return res;
});
ipcMain.handle('imp:export-bookmarks', async (e, fmt, explicitPath) => {
  if (!impSender(e)) return { ok: false, reason: 'denied' };
  const win = winForEvent(e) || focusedWin();
  const got = await askToolbar(win, { type: 'export' });
  if (!got || !got.ok) return { ok: false, reason: 'no-toolbar' };
  const items = (Array.isArray(got.items) ? got.items : [])
    .map((b) => ({ name: String((b && b.name) || ''), url: sanitizeBookmarkUrl(b && b.url) }))
    .filter((b) => b.url);
  if (!items.length) return { ok: false, reason: 'empty' };
  const f = String(fmt || 'html').toLowerCase() === 'json' ? 'json' : 'html';
  let file = explicitPath ? String(explicitPath) : '';
  if (!file) {
    const res = await dialog.showSaveDialog(win, {
      title: 'Export bookmarks',
      defaultPath: f === 'json' ? 'bookmarks.json' : 'bookmarks.html',
      filters: f === 'json' ? [{ name: 'JSON', extensions: ['json'] }] : [{ name: 'HTML', extensions: ['html', 'htm'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, reason: 'canceled' };
    file = res.filePath;
  }
  fs.writeFileSync(file, f === 'json' ? JSON.stringify(items, null, 1) : netscapeHtml(items), 'utf8');
  console.log(`[imp] exported ${items.length} bookmarks (${f}) to ${file}`);
  return { ok: true, path: file, count: items.length };
});
ipcMain.handle('imp:import-passwords', async (e, explicitPath) => {
  if (!impSender(e)) return { ok: false, reason: 'denied' };
  if (!passReady()) return { ok: false, reason: 'no-safeStorage' };
  let file = explicitPath ? String(explicitPath) : '';
  if (!file) {
    const res = await dialog.showOpenDialog(winForEvent(e) || focusedWin(), {
      title: 'Import passwords from CSV',
      filters: [{ name: 'CSV', extensions: ['csv'] }, { name: 'All files', extensions: ['*'] }],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths[0]) return { ok: false, reason: 'canceled' };
    file = res.filePaths[0];
  }
  if (!fs.existsSync(file)) return { ok: false, reason: 'no-file' };
  const rows = csvPasswordRows(fs.readFileSync(file, 'utf8'));
  const store = loadPassStore();
  let added = 0, updated = 0, skipped = 0;
  for (const r of rows) {
    const host = hostFromUrlish(r.url);
    if (!host || !r.password) { skipped++; continue; }
    let enc = '';
    try { enc = safeStorage.encryptString(r.password).toString('base64'); } catch { skipped++; continue; }
    const ex = store.logins.find((l) => l.host === host && l.username === r.username);
    if (ex) {
      // Compare plaintext: re-encrypting identical input yields a different
      // base64 every time (random IV), which would mark every row "updated".
      let same = false;
      try { same = safeStorage.decryptString(Buffer.from(ex.password, 'base64')) === r.password; } catch { /* treat as different */ }
      if (!same) { ex.password = enc; ex.updated = Date.now(); updated++; }
    } else {
      store.logins.push({ host, username: r.username, password: enc, created: Date.now(), updated: Date.now() });
      added++;
    }
  }
  savePassStore(store);
  console.log(`[imp] passwords +${added} ~${updated} skip ${skipped} from ${path.basename(file)}`);
  return { ok: true, added, updated, skipped, total: store.logins.length };
});
ipcMain.handle('imp:export-passwords', async (e, explicitPath) => {
  if (!impSender(e)) return { ok: false, reason: 'denied' };
  if (!passReady()) return { ok: false, reason: 'no-safeStorage' };
  const store = loadPassStore();
  if (!store.logins.length) return { ok: false, reason: 'empty' };
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const lines = ['name,url,username,password'];
  let failed = 0;
  for (const l of store.logins) {
    let pw = '';
    try { pw = safeStorage.decryptString(Buffer.from(l.password, 'base64')); } catch { failed++; continue; }
    lines.push([esc(l.host), esc('https://' + l.host), esc(l.username), esc(pw)].join(','));
  }
  if (!lines.length) return { ok: false, reason: 'empty' };
  let file = explicitPath ? String(explicitPath) : '';
  if (!file) {
    const res = await dialog.showSaveDialog(winForEvent(e) || focusedWin(), {
      title: 'Export passwords',
      defaultPath: 'passwords.csv',
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, reason: 'canceled' };
    file = res.filePath;
  }
  fs.writeFileSync(file, lines.join('\r\n'), 'utf8');
  console.log(`[imp] exported ${store.logins.length - failed} passwords (${failed} failed) to ${file}`);
  return { ok: true, path: file, count: store.logins.length - failed };
});
// ---------------------------------------------------------------------------
// One-click transfer (the redesigned about:import and the Photon Transfer
// toolbar popup). A direction (import/export) and a browser brand (chrome,
// edge or firefox) is all the user picks; everything else is derived:
//   import  - bookmarks from EVERY profile of that brand are merged in one
//             pass, then passwords are pulled from a CSV the user exports
//             from the other browser (its store is locked to us - see the
//             note on the page). The CSV is copied into our temp dir first
//             so the copy - never the user's original - is what we delete.
//   export  - a folder is picked and Photon writes a bookmark HTML (import-
//             able by Chrome/Edge/Firefox) plus a passwords CSV alongside.
// Both handlers are reachable from the import page and the transfer popup.
// ---------------------------------------------------------------------------
function impBrandSources(browser) {
  const b = String(browser || '').toLowerCase();
  if (b === 'firefox') return firefoxImportSources();
  if (b === 'chrome' || b === 'edge') {
    return chromeImportSources(b, path.join(process.env.LOCALAPPDATA || '',
      b === 'chrome' ? 'Google' : 'Microsoft', b === 'chrome' ? 'Chrome' : 'Edge', 'User Data'));
  }
  return [];
}
// Merge the bookmarks of every profile belonging to one brand, sanitized and
// de-duplicated (the toolbar merge also de-dupes, but doing it here keeps the
// "N transferred" count honest across multi-profile browsers).
function collectBrandBookmarks(browser) {
  const items = [];
  for (const s of impBrandSources(browser)) {
    try {
      if (s.browser === 'firefox') {
        const pf = firefoxPlacesFile(s.id);
        const con = pf ? openSqlite(pf) : null;
        if (!con) continue;
        try {
          const rows = con.prepare(`SELECT b.title AS t, p.url AS u FROM moz_bookmarks b JOIN moz_places p ON b.fk = p.id WHERE b.type = 1 AND p.url NOT LIKE 'place:%' ORDER BY b.id`).all();
          for (const r of rows) items.push({ name: String((r && r.t) || ''), url: String((r && r.u) || '') });
        } finally { try { con.close(); } catch { /* ignore */ } }
      } else {
        const cf = chromeBookmarkFile(s.id);
        if (cf) walkChromeBookmarks(JSON.parse(fs.readFileSync(cf, 'utf8')).roots, items);
      }
    } catch { /* unreadable profile - skip */ }
  }
  const clean = [];
  const seen = new Set();
  for (const it of items) {
    const u = sanitizeBookmarkUrl(it.url);
    if (!u || seen.has(u)) continue;
    seen.add(u);
    clean.push({ name: String(it.name || '').trim().slice(0, 200), url: u });
    if (clean.length >= 20000) break;
  }
  return clean;
}
// Import a passwords CSV via a temp copy so the user's original file is never
// touched or deleted; returns whether the copy was removed afterwards.
async function importPasswordsViaTempCopy(srcFile) {
  const tmp = path.join(app.getPath('temp'), 'photon-imp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) + '.csv');
  let copyMade = false;
  try {
    fs.copyFileSync(srcFile, tmp);
    copyMade = true;
  } catch { tmp = srcFile; } // fall back to reading in place (no delete)
  try {
    if (!passReady()) return { ok: false, reason: 'no-safeStorage', deleted: false };
    const rows = csvPasswordRows(fs.readFileSync(tmp, 'utf8'));
    const store = loadPassStore();
    let added = 0, updated = 0, skipped = 0;
    for (const r of rows) {
      const host = hostFromUrlish(r.url);
      if (!host || !r.password) { skipped++; continue; }
      let enc = '';
      try { enc = safeStorage.encryptString(r.password).toString('base64'); } catch { skipped++; continue; }
      const ex = store.logins.find((l) => l.host === host && l.username === r.username);
      if (ex) {
        let same = false;
        try { same = safeStorage.decryptString(Buffer.from(ex.password, 'base64')) === r.password; } catch { /* treat as different */ }
        if (!same) { ex.password = enc; ex.updated = Date.now(); updated++; }
      } else {
        store.logins.push({ host, username: r.username, password: enc, created: Date.now(), updated: Date.now() });
        added++;
      }
    }
    savePassStore(store);
    let deleted = false;
    if (copyMade) { try { fs.unlinkSync(tmp); deleted = true; } catch { /* leave copy */ } }
    console.log(`[imp] transfer passwords +${added} ~${updated} skip ${skipped} (temp copy ${deleted ? 'deleted' : 'left'})`);
    return { ok: true, added, updated, skipped, total: store.logins.length, deleted };
  } catch (err) {
    if (copyMade) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
    return { ok: false, reason: String((err && err.message) || err), deleted: copyMade };
  }
}
// Import direction: bookmarks first (automatic), then offer the password CSV.
// skipPasswords lets the page/popup run the bookmark half alone.
ipcMain.handle('imp:transfer-import', async (e, opts) => {
  if (!impSender(e)) return { ok: false, reason: 'denied' };
  const win = winForEvent(e) || focusedWin();
  const browser = String((opts && opts.browser) || '').toLowerCase();
  if (!['chrome', 'edge', 'firefox'].includes(browser)) return { ok: false, reason: 'bad-browser' };
  const wantBm = !opts || opts.includeBookmarks !== false;
  const wantPw = !opts || opts.includePasswords !== false;
  const items = wantBm ? collectBrandBookmarks(browser) : [];
  let applied = null;
  if (items.length) applied = await askToolbar(win, { type: 'import', items });
  if (items.length && (!applied || !applied.ok)) return { ok: false, reason: 'no-toolbar' };
  const res = {
    ok: true,
    browser,
    bookmarks: wantBm
      ? (items.length
        ? { found: items.length, added: (applied && applied.added) || 0, skipped: (applied && applied.skipped) || 0, total: (applied && applied.total) || 0 }
        : { found: 0, added: 0, skipped: 0, total: (applied && applied.total) || 0 })
      : { skipped: true },
    passwords: null,
  };
  // Password half: the other browser's store is locked to us, so the user
  // exports a CSV and hands it over (unless they opted out).
  if (!wantPw || (opts && opts.skipPasswords)) { res.passwords = { skipped: true }; return res; }
  const dlg = await dialog.showOpenDialog(win, {
    title: 'Choose the passwords CSV you exported from ' + browser[0].toUpperCase() + browser.slice(1),
    message: 'Export your saved passwords from the other browser first, then pick that file here. Photon re-encrypts every login and deletes its temporary copy.',
    buttonLabel: 'Import passwords',
    filters: [{ name: 'CSV', extensions: ['csv'] }, { name: 'All files', extensions: ['*'] }],
    properties: ['openFile'],
  });
  if (dlg.canceled || !dlg.filePaths[0]) { res.passwords = { skipped: true, canceled: true }; return res; }
  const pr = await importPasswordsViaTempCopy(dlg.filePaths[0]);
  if (!pr.ok) { res.passwords = { error: pr.reason }; return res; }
  res.passwords = { added: pr.added, updated: pr.updated, skipped: pr.skipped, total: pr.total, deleted: pr.deleted };
  return res;
});
// Export direction: pick a folder, drop a bookmark HTML + passwords CSV in it.
ipcMain.handle('imp:transfer-export', async (e, opts) => {
  if (!impSender(e)) return { ok: false, reason: 'denied' };
  const win = winForEvent(e) || focusedWin();
  const browser = String((opts && opts.browser) || 'chrome').toLowerCase();
  const label = browser[0].toUpperCase() + browser.slice(1);
  const dlg = await dialog.showOpenDialog(win, {
    title: 'Choose a folder to export your Photon data into',
    message: 'Photon writes a bookmark file and a passwords CSV you can import into ' + label + '.',
    buttonLabel: 'Export here',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (dlg.canceled || !dlg.filePaths[0]) return { ok: false, reason: 'canceled' };
  const dir = dlg.filePaths[0];
  const wantBm = !opts || opts.includeBookmarks !== false;
  const wantPw = !opts || opts.includePasswords !== false;
  const got = wantBm ? await askToolbar(win, { type: 'export' }) : { ok: true, items: [] };
  if (wantBm && (!got || !got.ok)) return { ok: false, reason: 'no-toolbar' };
  const bmItems = (wantBm && Array.isArray(got.items) ? got.items : [])
    .map((b) => ({ name: String((b && b.name) || ''), url: sanitizeBookmarkUrl(b && b.url) }))
    .filter((b) => b.url);
  if (!bmItems.length && !(wantPw && passReady() && loadPassStore().logins.length)) return { ok: false, reason: 'empty' };
  const written = [];
  let pwCount = 0;
  if (bmItems.length) {
    const bf = path.join(dir, 'photon-bookmarks.html');
    fs.writeFileSync(bf, netscapeHtml(bmItems), 'utf8');
    written.push(bf);
  }
  if (wantPw && passReady()) {
    const store = loadPassStore();
    if (store.logins.length) {
      const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
      const lines = ['name,url,username,password'];
      for (const l of store.logins) {
        let pw = '';
        try { pw = safeStorage.decryptString(Buffer.from(l.password, 'base64')); } catch { continue; }
        lines.push([esc(l.host), esc('https://' + l.host), esc(l.username), esc(pw)].join(','));
        pwCount++;
      }
      if (pwCount) {
        const pf = path.join(dir, 'photon-passwords.csv');
        fs.writeFileSync(pf, lines.join('\r\n'), 'utf8');
        written.push(pf);
      }
    }
  }
  console.log(`[imp] transfer export ${bmItems.length} bookmarks, ${pwCount} passwords to ${dir}`);
  return { ok: true, dir, bookmarks: bmItems.length, passwords: pwCount, files: written };
});
// about:bookmarks manager: full scrollable list past the toolbar's width and
// the overflow menu's 40-row cap. Data round-trips through the toolbar store
// exactly like import/export does.
function bookmarksPageSender(e) {
  try {
    return String(e.sender.getURL() || '').replace(/\\/g, '/').includes('pages/bookmarks.html');
  } catch { return false; }
}
const BOOKMARKS_URL = 'file://' + path.join(__dirname, 'pages', 'bookmarks.html').replace(/\\/g, '/');
ipcMain.handle('bm:list', async (e) => {
  if (!bookmarksPageSender(e)) return { ok: false, reason: 'denied' };
  const got = await askToolbar(winForEvent(e) || focusedWin(), { type: 'export' });
  if (!got || !got.ok) return { ok: false, reason: 'no-toolbar' };
  return { ok: true, items: Array.isArray(got.items) ? got.items : [] };
});
ipcMain.handle('bm:remove', async (e, url) => {
  if (!bookmarksPageSender(e)) return { ok: false, reason: 'denied' };
  const res = await askToolbar(winForEvent(e) || focusedWin(), { type: 'delete', url: String(url || '') });
  if (res && res.ok) console.log(`[bm] removed ${res.removed} bookmark, ${res.total} left`);
  return res || { ok: false, reason: 'no-toolbar' };
});
ipcMain.handle('bm:open', (e, url) => {
  if (!bookmarksPageSender(e)) return { ok: false, reason: 'denied' };
  const u = sanitizeBookmarkUrl(url);
  if (!u) return { ok: false, reason: 'bad-url' };
  const win = winForEvent(e) || focusedWin();
  const nid = createTab(win, u);
  showTab(win, nid);
  return { ok: true };
});
ipcMain.handle('imp:bm-count', async (e) => {
  if (!impSender(e)) return { ok: false, reason: 'denied' };
  const got = await askToolbar(winForEvent(e) || focusedWin(), { type: 'export' });
  if (!got || !got.ok) return { ok: false, reason: 'no-toolbar' };
  return { ok: true, count: (got.items || []).length };
});
// Native menus (toolbar HTML popups would render UNDER the page view,
// which is a separate native child view stacked on top - so menus must
// be native to be visible at all).
function openUrlInActiveTab(win, url) {
  const tab = ensureActiveTab(win);
  if (tab && url) loadUrlOrHandoff(tab.view.webContents, url);
}
ipcMain.handle('menu:bookmarks', (e, items) => {
  const win = winForEvent(e) || focusedWin();
  const list = items || [];
  // Native menus scroll automatically (▲▼ arrows) past screen height;
  // cap keeps it sane, footer says what's left out.
  const template = list.slice(0, 40).map((b) => ({
    label: String(b.name || b.url || 'Untitled').slice(0, 60),
    toolTip: b.url,
    click: () => openUrlInActiveTab(win, b.url),
  }));
  if (list.length > 40) template.push({ label: `… and ${list.length - 40} more - show all bookmarks`, click: () => openUrlInActiveTab(win, BOOKMARKS_URL) });
  if (!template.length) template.push({ label: '(no hidden bookmarks)', enabled: false });
  Menu.buildFromTemplate(template).popup({ window: win });
});
// The overflow menu keeps the zoom trio plus Settings (its only click-path —
// no toolbar gear or shortcut); everything else lives on the Settings page's
// Tools section (set:tool below), same destinations.
ipcMain.handle('menu:main', (e) => {
  const win = winForEvent(e) || focusedWin();
  Menu.buildFromTemplate([
    { label: 'Zoom in (Ctrl+=)', click: () => bumpZoom(win, 0.5) },
    { label: 'Zoom out (Ctrl+-)', click: () => bumpZoom(win, -0.5) },
    { label: 'Reset zoom (Ctrl+0)', click: () => resetZoom(win) },
    { type: 'separator' },
    { label: 'Search tabs   Ctrl+Shift+A', click: () => openTasks('tabs') },
    { label: 'Reopen closed tab   Ctrl+Shift+T', enabled: !!closedTabs.length, click: () => reopenTab(win) },
    { label: 'Task Manager   Shift+Esc', click: () => openTasks('processes') },
    { type: 'separator' },
    { label: 'Settings', click: () => openUrlInActiveTab(win, 'file://' + path.join(__dirname, 'pages', 'settings.html').replace(/\\/g, '/')) },
  ]).popup({ window: win });
});
// Settings > Tools rows: the former overflow-menu entries, invoked from
// pages/settings.html only (sender-checked like the other page bridges).
function isSettingsUrl(url) {
  return String(url).split(/[?#]/)[0] === new URL(pageURL('settings.html')).href;
}
function settingsPageSender(e) {
  return e.senderFrame === e.sender.mainFrame && isSettingsUrl(e.sender.getURL());
}
let locationEngine;
function geoProvider() {
  return locationEngine ||= require('./browser/location-provider').locationProvider(path.join(app.getPath('userData'), 'location'));
}
function scheduleLocationUpdate(delay = 180000) {
  setTimeout(async () => {
    if (stopping) return;
    if (gaming || dlProcs.size || dlItems.size) return scheduleLocationUpdate(300000);
    if (locationControls.enabled()) try { await geoProvider().refresh(); } catch { /* retain previous month */ }
    if (!stopping) scheduleLocationUpdate(3600000);
  }, delay).unref();
}
ipcMain.handle('set:geo', async (e, action, key, value) => {
  if (!settingsPageSender(e)) return null;
  const provider = geoProvider();
  if (action === 'configure') locationControls.configure(key, value);
  if (action === 'rule') locationControls.setRule(key, value);
  if (action === 'clear') locationControls.clear();
  if (action === 'save') return locationControls.save(key, value);
  if (action === 'ip') provider.select(key === true ? 'independent' : 'windows');
  if (action === 'refresh' && locationControls.enabled()) await provider.refresh(true);
  if (action === 'test') {
    if (!locationControls.enabled()) return false;
    await provider.locate();
    return true; // Never send coordinates to Settings.
  }
  return { ...locationControls.status(), db: provider.status() };
});
// Windows access diagnostics read consent only, without modifying OS settings.
ipcMain.handle('set:location-access', e => settingsPageSender(e) ? windowsLocationAccess() : null);
async function windowsLocationAccess() {
  if (process.platform !== 'win32') return null;
  const reg = path.join(process.env.SystemRoot, 'System32', 'reg.exe');
  const key = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\location';
  const read = async name => {
    const result = await execFile(reg, ['query', name, '/v', 'Value'], 4000);
    return result.ok ? result.out.match(/REG_SZ\s+(Allow|Deny)\s*$/i)?.[1].toLowerCase() || 'unknown' : 'unknown';
  };
  const [device, user, desktop] = await Promise.all([
    read('HKLM\\' + key), read('HKCU\\' + key), read('HKCU\\' + key + '\\NonPackaged'),
  ]);
  return { device, user, desktop };
}
const SET_TOOLS = {
  'location-settings': () => {
    if (process.platform === 'win32') shell.openExternal('ms-settings:privacy-location').catch(() => {});
  },
  tasks: () => openTasks('processes'),
  tabs: () => openTasks('tabs'),
  'new-tab': (win) => { if (!win) return; const nid = createTab(win, newTabUrl()); showTab(win, nid); },
  'new-window': () => createBrowserWindow(null),
  'home': (win) => openUrlInActiveTab(win, newTabUrl()),
  'live-backgrounds': (win) => openStartPageSettings(win, 'options.html#navi-bg-live-backgrounds'),
  'static-pictures': (win) => openStartPageSettings(win, 'options.html#navi-bg-wallpapers'),
  'configure-settings': (win) => openStartPageSettings(win, 'settings.html'),
  'extensions': (win) => openUrlInActiveTab(win, EXTENSIONS_URL),
  'bookmarks': (win) => openUrlInActiveTab(win, BOOKMARKS_URL),
  'downloads': (win) => openUrlInActiveTab(win, DOWNLOADS_URL),
  'passwords': (win) => openUrlInActiveTab(win, 'file://' + path.join(__dirname, 'pages', 'passwords.html').replace(/\\/g, '/')),
  'payments': (win) => openUrlInActiveTab(win, 'file://' + path.join(__dirname, 'pages', 'payments.html').replace(/\\/g, '/')),
  'import-export': (win) => openUrlInActiveTab(win, 'file://' + path.join(__dirname, 'pages', 'import.html').replace(/\\/g, '/')),
};
ipcMain.handle('set:tool', (e, key) => {
  if (!settingsPageSender(e)) return { ok: false, reason: 'denied' };
  const act = SET_TOOLS[key];
  if (!act) return { ok: false, reason: 'unknown-tool' };
  act(winForEvent(e) || focusedWin());
  return { ok: true };
});
// Toolbar reports its measured pixel height so the tab view never
// overlaps the statusbar (hardcoding breaks across DPI/fonts).
ipcMain.on('layout:toolbar-height', (_e, h) => {
  const n = Math.round(Number(h));
  if (Number.isFinite(n) && n > 40 && n < 400 && n !== TOOLBAR_HEIGHT) {
    TOOLBAR_HEIGHT = n;
    for (const w of winState.keys()) layoutViews(w);
  }
});

async function ensureWidevineCdm() {
  if (!components || typeof components.whenReady !== 'function') return;
  try {
    const result = await Promise.race([
      components.whenReady(),
      new Promise((_res, rej) =>
        setTimeout(() => rej(new Error('timeout')), 60000).unref()
      ),
    ]);
    let status = null;
    try { status = components.status(); } catch { /* ignore */ }
    console.log(
      '[widevine] components ready:',
      JSON.stringify(result),
      'status:',
      JSON.stringify(status)
    );
  } catch (err) {
    console.warn('[widevine] components.whenReady failed:', err && err.message);
  }
}

if (!CHECK_CODECS && !app.requestSingleInstanceLock()) {
  app.quit();
} else if (!CHECK_CODECS) {
  app.on('web-contents-created', (_event, wc) => {
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !input.shift || input.alt || input.isAutoRepeat) return;
      const key = String(input.key).toLowerCase();
      const mode = !input.control && key === 'escape' ? 'processes' :
        input.control && key === 'a' ? 'tabs' : input.control && key === 't' ? 'reopen' : null;
      if (!mode) return;
      const win = tabForWc(wc)?.win || (hsOv?.wc === wc ? hsOv.ownerWin : BrowserWindow.fromWebContents(wc));
      if (!winState.has(win) || !activeIdOf(win)) return;
      event.preventDefault();
      if (mode === 'reopen') reopenTab(win);
      else openTasks(mode);
    });
  });
  app.whenReady().then(async () => {
    // Kill the default Electron menu bar — on Windows Alt focuses it and
    // swallows multi-key combos like Ctrl+Shift+Alt+S before they reach the
    // page (Netflix's stats overlay shortcut). Context menus still work via
    // Menu.buildFromTemplate(...).popup().
    try { Menu.setApplicationMenu(null); } catch { /* ignore */ }
    applyDnsConfig();
    await createWindow();
  }).catch(err => {
    console.error('[startup]', err);
    if (!stopping) dialog.showErrorBox('Unable to start Photon', err.message);
    app.quit();
  });
  app.on('second-instance', () => {
    const win = firstWindow();
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.on('window-all-closed', () => { console.log('[quit] window-all-closed'); if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', () => { stopping = true; });
  app.on('quit', (_e, code) => console.log('[quit] quit code=' + code));
  // Never leave yt-dlp/ffmpeg orphans locking files after quit.
  app.on('will-quit', () => {
    sessions.clear();
    stopTabDiscardSweep();
    gameWatch.stop();
    stopBrowserGamePoll();
    voiceSessionKill();
    stopVoiceWorker();
    if (histSaveTimer && histRows) {
      clearTimeout(histSaveTimer);
      try { writeJson(HIST_FILE, histRows.slice(0, 5000)); } catch {}
    }
    authProxyStopping = true;
    try { if (authProxyChild) authProxyChild.kill(); } catch { /* ignore */ }
    try { globalShortcut.unregisterAll(); } catch { /* ignore */ }
    for (const child of dlChildren) {
      try { child.kill(); } catch { /* ignore */ }
    }
  });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}
