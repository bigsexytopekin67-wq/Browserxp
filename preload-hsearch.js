// Search-results overlay page preload: runs inside the transparent
// WebContentsView that shows Google results over the home tab's live
// wallpaper (the home page stays alive underneath; see the hs block in
// main.js). Three jobs:
//   1. strip Google's page chrome (its own header/search bar on results, its
//      top bar, footer and logo on the Lens homepage) and make the document
//      transparent so the wallpaper shows through, with a glass scrim behind
//      the results column so they stay readable (AI Mode is the exception:
//      it needs a solid black page instead, see photon-hs-aimode below);
//   2. route links: Google-internal navigations (pagination, search tabs)
//      stay in this view, everything else becomes a real tab navigation so
//      clicking a result leaves the wallpaper home exactly like a normal
//      browser;
//   3. Escape leaves the results view and hands the user their home back;
//   4. make the view *arrive* smoothly - the Lens landing fades up out of the
//      wallpaper and its upload card fades in when it lands, instead of both
//      popping in the way they used to (see the open-Lens block at the end).
const { ipcRenderer } = require('electron');

// Never let Google's "Chrome, the browser built by Google / Download Chrome /
// Don't use Chrome" promo dialog reach the user in this view. The overlay's
// document-start UA-CH patch in main.js stops Google's sniff from deciding
// this isn't Chrome in the first place; this is the second line of defence
// for the case where that attach fails or Google's experiment ignores the
// brand list anyway - a copy of the snippet buildDocStartSource() ships to
// every tab. Detection is text based because the dialog's obfuscated classes
// get renamed per experiment while the two buttons and the pitch don't: the
// observer's cheap test reads textContent (no layout), innerText is only
// touched for nodes already carrying the marker, and the box removed is the
// outermost small ancestor holding both the pitch and the button - never the
// page itself. document_start runs before documentElement exists, so the
// initial pass is deferred to DOMContentLoaded as well as run now.
(function () {
  try {
    if (window.__photonNoChromePromo) return; window.__photonNoChromePromo = 1;
    const DL = 'Download Chrome';
    const ALT = ['Don\'t use Chrome', 'Don’t use Chrome', 'browser built by Google'];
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

const HS_CSS = `
html, body { background: transparent !important; }
/* The results view clips its scrolling content at its top edge, which shows
   as a hard line under the search bar while scrolling - feather it away. */
html::before {
  content: '';
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: 56px;
  pointer-events: none;
  z-index: 2147483000;
  background: linear-gradient(to bottom, rgba(12, 14, 18, 0.5), rgba(12, 14, 18, 0));
}
/* Google's own bar/header hides on search-results pages so the home page's
   box is the only bar (the Lens dialog page keeps Google's full UI) */
html.photon-hs-serp #logo, html.photon-hs-serp #searchform,
html.photon-hs-serp form[role="search"], html.photon-hs-serp #hdtb,
html.photon-hs-serp #hdtb-tls, html.photon-hs-serp #appbar,
html.photon-hs-serp header, html.photon-hs-serp #gb, html.photon-hs-serp .fbar {
  display: none !important;
}
html.photon-hs-serp #cnt { padding-top: 0 !important; margin-top: 0 !important; }
/* The filter tabs row (All/Images/Videos/...) sits outside the glass column
   and can land over bright wallpaper - keep it readable. */
#cnt a, #cnt span, #cnt .YmvwI, #cnt .tsc {
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.85), 0 0 12px rgba(0, 0, 0, 0.55) !important;
}
/* Glass results column over the wallpaper */
#rcnt {
  background: rgba(18, 20, 24, 0.55) !important;
  backdrop-filter: blur(16px) saturate(1.15) !important;
  -webkit-backdrop-filter: blur(16px) saturate(1.15) !important;
  border: 1px solid rgba(255, 255, 255, 0.08) !important;
  border-radius: 14px !important;
  margin: 8px 12px !important;
  padding: 6px 12px 14px 12px !important;
}
/* Low-Spec mode: backdrop blur is the most expensive thing a GPU-less machine
   can be asked to composite (measured: it doubled the overlay's GPU cost).
   The column keeps its translucent background and just stops sampling what
   sits behind it; this also catches any blur Google's own chrome adds. The
   #rcnt arms are spelled out because the rule above is an id selector with
   !important — a bare * override would lose the specificity fight. */
html.photon-lowspec #rcnt, html.photon-lowspec #rcnt *,
html.photon-lowspec *, html.photon-lowspec::before {
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}
#rcnt #main, #rcnt #search, #rcnt .GyAeWb, #rcnt .v7W49e, #rcnt .s6JM6d,
#rcnt .TQc1id, #rcnt .KxvlVf {
  background: transparent !important;
  background-image: none !important;
}
@media (prefers-color-scheme: light) {
  #rcnt { background: rgba(255, 255, 255, 0.72) !important; }
}
/* AI Mode (udm=50) is solid black, not a window onto the wallpaper: the
   conversation text sits straight on the page, so the sheet's html/body
   clear at the top of this file (which exists so ordinary results float
   over the live wallpaper) leaves it unreadable - the user's screen
   recording shows the snowy forest running through every paragraph. Both
   rules here are gated on photon-hs-aimode (set in injectCss for udm=50
   URLs) so a regular results page keeps its glass column and its wallpaper,
   and a non-AI-Mode document can never match Google's obfuscated classes:
     - html/body paint opaque black, which propagates to the canvas and so
       covers the whole view - the one thing the wallpaper must not do in
       this mode. Backgrounds only: no display/visibility/opacity anywhere,
       so every hit test and every layout box keeps its exact geometry.
     - #rcnt drops the glass (translucent background + backdrop blur +
       hairline border) for flat black, because a rounded translucent card
       over a black page shows only its border - a visible seam where the
       user asked for solid black. The margin stays, so the column's
       geometry is untouched; it just reads as page. This arm also outranks
       the light-scheme #rcnt tint below, so the column can never flash
       white over the black page.
   The three chrome boxes the page used to paint over the wallpaper (the
   top header strip #cnt's DZ13He row, the aria-labelled history rail and
   the composer's div.Zze5V scrim) keep their background-only transparency
   below: over the black page they resolve to black anyway, so the
   geometry-preserving rule stays correct and the page reads as one solid
   surface. */
html.photon-hs-aimode, html.photon-hs-aimode body {
  background: #000 !important;
  background-image: none !important;
}
html.photon-hs-aimode #rcnt {
  background: #000 !important;
  border-color: transparent !important;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}
html.photon-hs-aimode #cnt > div.DZ13He,
html.photon-hs-aimode #cnt > div[jsname="oEQ3x"],
html.photon-hs-aimode div[role="navigation"][aria-label],
html.photon-hs-aimode div.Zze5V {
  background: transparent !important;
  background-image: none !important;
}
`;

function injectCss() {
  // Results-page chrome-stripping (the photon-hs-serp class + HS_CSS) applies
  // to Google search-results pages only - the Lens homepage keeps Google's own
  // search form and card (they ARE the product there), it just floats over the
  // wallpaper like everything else in this view; only its page chrome (top
  // bar, footer, logo) goes, via the early mount further down. Runs here (not
  // at preload top) because document.documentElement can be null at
  // document_start on a fresh navigation.
  try {
    if (/(^|\.)google\./.test(location.hostname) && !/^lens\./.test(location.hostname) && /\/search$/.test(location.pathname)) {
      document.documentElement.classList.add('photon-hs-serp');
      // AI Mode (udm=50): the page paints solid black in HS_CSS (and its
      // three chrome boxes go wallpaper-transparent), gated on this class so
      // a regular results page can never match (and a stale class on a
      // non-AI-Mode document is harmless, since the rules only match AI
      // Mode's own structure). Checked from the URL at document_start so
      // black is there on first paint - no wallpaper flash while Google's
      // scripts settle.
      if (new URLSearchParams(location.search).get('udm') === '50') {
        document.documentElement.classList.add('photon-hs-aimode');
      }
    }
  } catch { /* ignore */ }
  if (document.getElementById('photon-hs-style')) return;
  const st = document.createElement('style');
  st.id = 'photon-hs-style';
  st.textContent = HS_CSS;
  (document.head || document.documentElement).appendChild(st);
}
if (document.head) injectCss();
else document.addEventListener('DOMContentLoaded', injectCss, { once: true });

// Low-Spec mode: main pushes the state (and each renderer pulls it once on
// load), the class lands on <html> as soon as it exists, and the CSS above
// swaps this view's glass blur for a plain translucent scrim while it is on.
function hsApplyLowSpec(on) {
  try {
    const de = document.documentElement;
    if (!de) return false;
    de.classList.toggle('photon-lowspec', !!on);
    return true;
  } catch { return true; }
}
try {
  const hsLowSpecOnce = (on) => {
    if (hsApplyLowSpec(on)) return;
    const mo = new MutationObserver(() => { if (hsApplyLowSpec(on)) mo.disconnect(); });
    try { mo.observe(document, { childList: true }); } catch { /* ignore */ }
  };
  ipcRenderer.invoke('lowspec:get').then((r) => hsLowSpecOnce(!!(r && r.on))).catch(() => {});
  ipcRenderer.on('lowspec:state', (_e, on) => hsLowSpecOnce(!!on));
} catch { /* ignore */ }

// Google serves /url?q=... redirects for some result links - unwrap them so
// we open the real destination instead of loading the redirect in-place.
function realUrl(a) {
  try {
    const u = new URL(a.href, location.href);
    if (/(^|\.)google\./.test(u.hostname) && /^\/url$/.test(u.pathname)) {
      const q = u.searchParams.get('q') || u.searchParams.get('url');
      if (q) return q;
    }
    return u.href;
  } catch { return null; }
}
function isInternal(u) {
  try {
    const x = new URL(u, location.href);
    // Any Google host stays in this view (search pages, Lens flows, sign-in);
    // everything else is a result worth leaving the wallpaper home for.
    return /(^|\.)google\./.test(x.hostname);
  } catch { return false; }
}
function onLink(e) {
  try {
    const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    const url = realUrl(a);
    if (!url || isInternal(url)) return;
    e.preventDefault();
    e.stopPropagation();
    const newTab = e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1 || a.target === '_blank';
    ipcRenderer.send('hs:open', url, !!newTab);
  } catch { /* let the browser do whatever it was going to do */ }
}
document.addEventListener('click', onLink, true);
document.addEventListener('auxclick', onLink, true);

// A real press in the results view lets it keep OS focus (selection, keyboard
// scrolling); without this main bounces any focus steal back to the home box.
const tap = () => { try { ipcRenderer.send('hs:tap'); } catch { /* ignore */ } };
document.addEventListener('mousedown', tap, true);
document.addEventListener('keydown', tap, true);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    // Dissolve out (hsFadeExit) instead of hard-cutting; it hands hs:exit
    // the detach after the 170ms fade (or immediately under reduced motion).
    // Capture first: while our card covers Google's dialog, stop the key from
    // reaching Google's own handlers so it cannot yank the dialog out from
    // under the dissolve (its removal is an instant cut, the pop the user
    // recorded). If the card is already gone, let Escape through untouched.
    if (document.querySelector('.photon-hs-lenscard')) {
      e.stopImmediatePropagation();
    }
    hsFadeExit();
  }
}, true);

// Google's dialog has its own close affordances - the card's X button and a
// click on the wallpaper scrim beside it. Handled natively those remove the
// dialog in one frame (a hard cut: dialog gone, bare Google page beneath,
// then our exit cleans up). Intercept them in the capture phase instead: stop
// the event before Google's listeners see it and run our dissolve, so dialog
// and page leave together over the fade. Only the dismissal controls are
// taken - real interactions inside the card (the search field, chips, links)
// pass through untouched, and once the card is gone every click is Google's
// again.
document.addEventListener('click', (e) => {
  try {
    const de = document.documentElement;
    if (!de || !de.classList.contains('photon-hs-lens')) return;
    const card = document.querySelector('.photon-hs-lenscard');
    if (!card) return; // no card: nothing to mask, Google owns the page
    const t = e.target;
    if (!t || !t.closest) return;
    // The X: a button (or close-named control) either on the card or on the
    // dialog behind it.
    const xBtn = t.closest('[role="button"], [aria-label], [title]');
    let isDismiss = false;
    if (xBtn) {
      const name = ((xBtn.getAttribute('aria-label') || '') + ' ' +
        (xBtn.getAttribute('title') || '')).toLowerCase();
      isDismiss = /close|dismiss|×|✕|닫기|schließen|fermer|cerrar/.test(name);
    }
    // The scrim: a press on the dialog's backdrop that is not on the card and
    // not on a real control (a link, input, button inside the page body).
    if (!isDismiss && !card.contains(t)) {
      const ctl = t.closest('a, input, textarea, select, button, [role="button"], [contenteditable="true"]');
      isDismiss = !ctl;
    }
    if (!isDismiss) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    hsFadeExit();
  } catch { /* ignore */ }
}, true);

// ---------------------------------------------------------------------------
// Leaving Google Lens hands the home tab (and its own search box) back.
//
// lens.google.com bounces straight to www.google.com/?olud=, which is Google's
// own homepage with a Lens upload card laid over the top of its search box.
// While that card is up only Lens shows and everything is fine - but the
// moment it is dismissed (its X, or a click on the wallpaper beside it) the
// card vanishes and Google's *own* search box is left sitting underneath the
// home tab's box: two search bars, neither of which the user asked for.
// Closing this view is the fix, because our box is the one that belongs there.
//
// Detecting the dismissal with a class name would pin us to Google's obfuscated
// markup (and to its locale), so ask a question that stays true however Google
// renames things: what is actually painted over the middle of Google's own
// textarea? The card -> covered, Lens is still the product, stay. The textarea
// itself -> the card is gone, go home.
// ---------------------------------------------------------------------------
// The bare Google homepage is the only page where the two rules below apply:
// results pages, Lens results and sign-in all keep their own flow and must
// never auto-exit (nor get the open animation).
function hsBareGoogleHome() {
  try {
    if (!/(^|\.)google\./.test(location.hostname)) return false;
    return location.pathname === '/' || location.pathname === '/webhp';
  } catch { return false; }
}
function hsLensLanding() {
  try {
    if (!hsBareGoogleHome()) return false;
    return /^lens\./.test(location.hostname) || /(^|[?&])olud/.test(location.search);
  } catch { return false; }
}
// true = Google's own box is the topmost thing at its centre (Lens is over),
// false = something is standing on it (the Lens card), null = no box to test.
function hsOwnBoxExposed() {
  try {
    const box = document.querySelector('textarea[name="q"], input[name="q"]');
    if (!box) return null;
    const r = box.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit) return null;
    return hit === box || box.contains(hit) || hit.contains(box);
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// The Google homepage as this overlay shows it is Photon's surface, not
// Google's: the About/Store row, the Gmail/Images/apps-dots/account bar (both
// live inside the one div[role=navigation]), the whole footer row down to
// Settings (div[role=contentinfo], including the centre "Build, create..."
// line) and - while the Lens card is up - the big logo behind it are Google's
// page chrome floating over our wallpaper while our own box and widgets show
// through underneath. Hide them here on the bare homepage; results pages are
// stripped separately by the photon-hs-serp rules in HS_CSS.
//
// Two invariants this must not break, both tested by lensverify:
//   - never the search form/textarea: the auto-exit above points
//     elementFromPoint at its centre, and the Lens card is laid over it;
//   - mounted at document_start through the same early path as the open
//     bloom, before Google's scripts run, so Google lays the card out against
//     the already-stripped geometry and the box-cover hit test stays true by
//     construction (the nav strip collapsing moves the box, and the card must
//     follow the box, not the pre-strip position).
// ---------------------------------------------------------------------------
const HS_HOME_CSS = `
html.photon-hs-home div[role="navigation"],
html.photon-hs-home div[role="contentinfo"],
html.photon-hs-home #gb {
  display: none !important;
}
html.photon-hs-lens svg[aria-label="Google"] {
  display: none !important;
}
`;
function hsMountHomeStyle() {
  try {
    const de = document.documentElement;
    if (!de) return false;
    if (!document.getElementById('photon-hs-home-style')) {
      const st = document.createElement('style');
      st.id = 'photon-hs-home-style';
      st.textContent = HS_HOME_CSS;
      de.appendChild(st);
    }
    const home = hsBareGoogleHome();
    de.classList.toggle('photon-hs-home', home);
    de.classList.toggle('photon-hs-lens', home && hsLensLanding());
    return true;
  } catch { return true; /* never spin on a throwing mount */ }
}
if (document.documentElement) hsMountHomeStyle();
else {
  // documentElement can be null at document_start on a fresh navigation; the
  // parser creates it momentarily and this callback runs as a microtask -
  // before any paint (or Google script) can see the unstripped page.
  const homeMo = new MutationObserver(() => { if (hsMountHomeStyle()) homeMo.disconnect(); });
  try { homeMo.observe(document, { childList: true }); } catch { /* ignore */ }
}

if (hsLensLanding()) {
  // Armed only after the card has been seen covering the box: on the way in
  // Google briefly serves this page with the box still bare, and exiting then
  // would slam Lens shut before it ever opened. Once armed, poll fast (100ms)
  // so a card X-click or wallpaper dismissal dissolves almost instantly; the
  // pre-arm poll only needs to catch the card's arrival.
  let lensArmed = false;
  let lensTimer = 0;
  const lensTick = () => {
    lensTimer = 0;
    try {
      if (!hsLensLanding()) return;
      const exposed = hsOwnBoxExposed();
      if (exposed === false) { lensArmed = true; }
      else if (lensArmed && exposed === true) {
        hsFadeExit();
        return; // one-shot: the exit path takes it from here
      }
    } catch { /* ignore */ }
    lensTimer = setTimeout(lensTick, lensArmed ? 100 : 300);
  };
  lensTimer = setTimeout(lensTick, lensArmed ? 100 : 300);
}

// ---------------------------------------------------------------------------
// Opening Lens should breathe in, not pop - and the card must never be
// translucent while it does.
//
// Frame-stepping a real recording showed three problems on the way in: the
// bare Google homepage (box, buttons, logo) flashes fully opaque a beat after
// the click before the card arrives, then the card fades up over those same
// buttons so they ghost through it - and under load that fade stretched from
// its intended 0.3s to 2.5-4.5s (the recording's animation clock stalls,
// byte-identical frames and all), leaving sharp UI bleeding through the card
// for seconds. A card-level fade can never be trusted, so the entrance is
// restructured:
//
//   1. the page is held invisible from document_start (photon-hs-wait) so
//      the bare homepage cannot paint before the card exists; the same early
//      style pins html/body transparent before Google's stylesheet gets to
//      paint its dark frame;
//   2. the card watcher releases the hold the moment the card is found (or a
//      fallback timer does at 1.3s), which starts the bloom in two phases:
//      the document fades up first with the card held invisible - and with
//      the ancestor hairline's border held invisible too, so the first phase
//      paints nothing at all - then the card blooms over the wallpaper with
//      its glass already frosted and the hairline fades back in behind the
//      finished glass (hsRevealOpen has the why: the document has to reach
//      exactly 1 before the card may show, or its frost snaps on at the ramp
//      end in a single frame; hsHairlines has why the border sits out both
//      phases - it would otherwise read as a lone outline around the
//      transition);
//   3. the card is pinned by class (.photon-hs-lenscard): its surface is
//      glass - Google's own color at reduced alpha, frosted with a backdrop
//      blur - and every ancestor that paints a background is neutralized, so
//      the only thing showing through the card is the wallpaper. No Google
//      reveal animation, inline style or stray fade can swap an opaque
//      panel back in, whatever the animation clock does;
//   4. on the way out a short fade (photon-hs-fadeout, hsFadeExit) dissolves
//      the view into the wallpaper instead of hard-cutting: the ancestor
//      hairline's border goes first, fading under the still-opaque glass, so
//      the card can dissolve without uncovering an outline, then the card,
//      with the document still at 1 so the frost never snaps off, then the
//      document - which by then paints nothing but the fade itself.
//
// All of it is opacity and border-color only: no transforms, no layout,
// nothing that could disturb the hit test the Lens-exit logic above depends
// on.
// ---------------------------------------------------------------------------
const HS_OPEN_CSS = `
html, body { background: transparent !important; }
/* Scrollbars: the overlay re-attaches at open while its stale document is
   still the loaded one, and for the frame(s) until the fresh page settles
   that document's ROOT scrollbar paints a gray strip (with arrows) down the
   right edge - a pop over the wallpaper. Measured on this build, the viewport
   scrollbar is painted OUTSIDE the document's opacity - with html held at
   inline opacity 0 the strip is still fully painted and only removing the
   scroll removes it - so neither the entrance hold nor the close fade hides
   it by itself. Transparent instead of display:none, so the page keeps its
   exact geometry - the Lens card and its exit hit test are found
   geometrically, and a width change would move them - while wheel/keyboard
   scrolling and the drag target stay exactly where they were. Scoped, not
   permanent: the old unconditional sheet lived for the whole life of every
   document in the view, so every settled results page carried an invisible
   scrollbar (reported missing by the user). The transparency now applies
   only to the states whose pages are not meant to be seen: the entrance
   hold (photon-hs-wait), either bloom phase (photon-hs-bloom), and the
   fade (photon-hs-fadeout) - whose class is never removed, so the stale
   document a close leaves behind re-attaches invisibly at the next open,
   and main's hs:stalehide puts it on the hard-exit paths that skip the
   fade. At rest no scope matches, and the themed sheet (photon:page-sb-css,
   mounted alongside this one) paints the real glass scrollbar every tab
   gets. The descendant form is deliberate and was probed live:
   html.<class>::-webkit-scrollbar does NOT style the viewport scrollbar on
   this build while html.<class> *::-webkit-scrollbar does (root gutter
   15 -> 0), so each rule is written both ways. The themed track's 1px
   edge color is cleared too (border-color, not border: none) - a fully
   transparent border leaves the 14px border-box geometry bit-identical
   while removing the last thing that could paint over the wallpaper. */
html.photon-hs-wait::-webkit-scrollbar, html.photon-hs-wait *::-webkit-scrollbar,
html.photon-hs-bloom::-webkit-scrollbar, html.photon-hs-bloom *::-webkit-scrollbar,
html.photon-hs-fadeout::-webkit-scrollbar, html.photon-hs-fadeout *::-webkit-scrollbar { background: transparent !important; }
html.photon-hs-wait::-webkit-scrollbar-track, html.photon-hs-wait *::-webkit-scrollbar-track,
html.photon-hs-bloom::-webkit-scrollbar-track, html.photon-hs-bloom *::-webkit-scrollbar-track,
html.photon-hs-fadeout::-webkit-scrollbar-track, html.photon-hs-fadeout *::-webkit-scrollbar-track { background: transparent !important; }
html.photon-hs-wait::-webkit-scrollbar-thumb, html.photon-hs-wait *::-webkit-scrollbar-thumb,
html.photon-hs-bloom::-webkit-scrollbar-thumb, html.photon-hs-bloom *::-webkit-scrollbar-thumb,
html.photon-hs-fadeout::-webkit-scrollbar-thumb, html.photon-hs-fadeout *::-webkit-scrollbar-thumb { background: transparent !important; border: none !important; }
html.photon-hs-wait::-webkit-scrollbar, html.photon-hs-wait *::-webkit-scrollbar,
html.photon-hs-wait::-webkit-scrollbar-track, html.photon-hs-wait *::-webkit-scrollbar-track,
html.photon-hs-bloom::-webkit-scrollbar, html.photon-hs-bloom *::-webkit-scrollbar,
html.photon-hs-bloom::-webkit-scrollbar-track, html.photon-hs-bloom *::-webkit-scrollbar-track,
html.photon-hs-fadeout::-webkit-scrollbar, html.photon-hs-fadeout *::-webkit-scrollbar,
html.photon-hs-fadeout::-webkit-scrollbar-track, html.photon-hs-fadeout *::-webkit-scrollbar-track { border-color: transparent !important; }
html.photon-hs-wait::-webkit-scrollbar-button, html.photon-hs-wait *::-webkit-scrollbar-button,
html.photon-hs-bloom::-webkit-scrollbar-button, html.photon-hs-bloom *::-webkit-scrollbar-button,
html.photon-hs-fadeout::-webkit-scrollbar-button, html.photon-hs-fadeout *::-webkit-scrollbar-button { display: none !important; }
html.photon-hs-wait::-webkit-scrollbar-corner, html.photon-hs-wait *::-webkit-scrollbar-corner,
html.photon-hs-bloom::-webkit-scrollbar-corner, html.photon-hs-bloom *::-webkit-scrollbar-corner,
html.photon-hs-fadeout::-webkit-scrollbar-corner, html.photon-hs-fadeout *::-webkit-scrollbar-corner { background: transparent !important; }
html.photon-hs-wait { opacity: 0 !important; }
/* The bloom's ramp no longer lives in CSS: a wall-clock CSS animation accrues
   elapsed time while nothing is being presented (first glass raster,
   extension content script, recorder load) and then jumps to its wall-clock
   position the moment frames resume - that jump is the mid-open pop. The
   value is written frame by frame from rAF by hsRamp instead, so a stall
   freezes the visible ramp in place and it continues from there. The class
   keeps only the compositor hint the per-frame writes need, and it rides
   whichever element is being written: the document through the bloom's short
   first phase, the card through its own bloom (see hsRevealOpen). */
.photon-hs-bloom { will-change: opacity; }
/* Ancestors of the card: their backgrounds are what would otherwise show
   through the glass as a solid block (DIV.RNNXgb behind the top strip,
   Google's own inputs, the conic-gradient glow). Backgrounds only - never
   display/visibility - so the box-cover hit test the auto-exit depends on
   is untouched. This rule has to precede the card rules below: the card
   lives inside the tagged ancestors, so .photon-hs-lensbg * matches it
   too, and at equal specificity the later rule wins. */
.photon-hs-lensbg,
.photon-hs-lensbg * {
  background: transparent !important;
}
/* Glass card: the card keeps a reduced-alpha tint of Google's own surface
   color (written inline as --photon-hs-glass by tagCard, so it tracks the
   theme instead of a hard-coded dark glass) and frosts what sits behind it
   with a backdrop blur. The blur only samples the wallpaper: every painted
   ancestor is neutralized above (.photon-hs-lensbg), so there is no Google
   surface left to ghost through the glass. All rules here are class-level
   !important so html.photon-lowspec * still outranks them and strips every
   backdrop-filter when Low-Spec is on; backdrop-filter is never written
   inline anywhere, so the stripper keeps its rank. The opacity pin is the
   one value the ramps overwrite: hsRamp writes it inline-important, which is
   what beats a stylesheet !important - the pin exists to hold the card at 1
   against Google's own animations, not to defeat the bloom and the close
   fade that have to move it. */
.photon-hs-lenscard {
  opacity: 1 !important;
  background-color: var(--photon-hs-glass, rgba(54, 56, 64, 0.52)) !important;
  backdrop-filter: blur(24px) saturate(1.35) !important;
  -webkit-backdrop-filter: blur(24px) saturate(1.35) !important;
  border-color: var(--photon-hs-edge, rgba(255, 255, 255, 0.14)) !important;
}
/* Painted descendants of the card (panel, chips) carry their own inline
   --photon-hs-glass (tagCard computes it per element: big surfaces get a
   lighter alpha than small chips), so content zones read as frosted glass
   rather than one flat sheet. Specificity (0,2,0) beats the (0,1,0)
   neutralization above even for the card's own subtree. */
.photon-hs-lenscard .photon-hs-glass {
  background-color: var(--photon-hs-glass, rgba(44, 46, 53, 0.38)) !important;
}
/* While the document sits below 1 - the bloom's first phase, or a fade's
   last - Chromium forms a backdrop root at it, and while Lens is up no
   homepage may paint at all: the DOM never hides those branches, only the
   paint does, so it cannot be caught by timing. Every branch off the card's
   ancestor chain drops to opacity 0 - the card's own subtree and the
   ancestors holding it are kept by the :not() arms. That also keeps the
   glass honest at every ramp value: with no branch behind it, the card's
   blur has only the wallpaper to sample. Opacity only, never
   display/visibility: rects and elementFromPoint are untouched, so
   hsLensCard's geometric finder, the box-cover auto-exit and Google's own
   layout behave exactly as before, and the selector itself catches any node
   Google inserts later. Hidden for the whole Lens session (the close fade
   rides the same state), so no homepage can bleed through at any ramp value. */
html.photon-hs-lens *:has(.photon-hs-lenscard) > *:not(.photon-hs-lenscard):not(:has(.photon-hs-lenscard)) {
  opacity: 0 !important;
}
/* Fallback only: if the frame-locked fade cannot start, the class hides the
   page outright. Normal priority and NO transition - a !important declaration
   or a running CSS transition would outrank the per-frame inline writes and
   put a wall-clock clock back in charge of the dissolve. */
html.photon-hs-fadeout { opacity: 0; }
`;
// Hold the Lens landing invisible until its card is ready to show with it,
// then bloom the whole page in as one unit (idempotent; the 1.3s fallback
// timer covers a landing whose card never arrives).
let hsRevealed = false;
let hsRevealTimer = 0;
// The running bloom driver, so a close during the entrance can stop its
// writes before the fade takes the value over (see hsFadeExit).
let hsBloomRamp = null;
// The hairline border ramps (entrance restore, close hide), so a close can
// stop an in-flight restore before starting its own fade - a ramp that kept
// writing would put the outline back in the middle of the dissolve.
let hsHairRamps = [];
// A ramp whose clock keeps running while nothing is being presented - the
// compositor can stall for a frame or three on the card's first frosted
// raster, on an extension content script, or under recorder load - jumps to
// its wall-clock position the moment frames resume, which is the mid-open
// pop: the last painted frame sat at opacity 0.2 and the next one lands at
// 0.7 because 300ms went by unseen. hsRamp writes the value itself, from
// rAF only, and lets each frame advance the ramp by at most `cap` ms of its
// duration: rAF fires exactly when frames are being produced, so a stall
// (compositor not presenting, or the main thread stuck inside an extension
// script) freezes the value where the last painted frame left it, and the
// next frame continues from there. No clock can run ahead of the frames -
// which also means no rewind can ever pull the ramp backwards, the failure
// mode of compensating a live animation after the fact. Under a steady
// cadence the cap never bites (it is two frames wide) and the ramp runs in
// real time; a gap costs the ramp that time instead of showing it in one
// jump, so a long blackout slows the entrance rather than popping it.
function hsRamp(el, from, to, ms, ease, cap, onDone, prop, fmt) {
  let acc = 0, last = 0, stopped = false;
  const set = (v) => {
    // Inline-important: the card's stylesheet pin (opacity: 1 !important)
    // must not hold it at 1 through the bloom, and the close fade has to be
    // able to take it back down afterwards. On the document nothing else
    // competes - the hold class is removed before the first write, and the
    // fadeout class is meant to be outranked. prop/fmt default to opacity as
    // a plain number; the ancestor hairline rides the same frame-locked
    // driver with prop 'border-color' and a formatter that keeps its rgb
    // while the alpha moves (see hsHairlines) - same inline-important, same
    // rAF-only clock, same stall behavior.
    try {
      const r = Math.round(v * 10000) / 10000;
      el.style.setProperty(prop || 'opacity', fmt ? fmt(r) : String(r), 'important');
    }
    catch { /* document gone */ }
  };
  set(from); // the first frame painted after the hold lifts is already here
  const tick = (now) => {
    if (stopped) return;
    try {
      if (!last) last = now - 16; // first frame counts as one nominal frame
      acc += Math.min(now - last, cap);
      last = now;
      if (acc >= ms) {
        stopped = true;
        set(to);
        try { onDone && onDone(); } catch { /* ignore */ }
        return;
      }
      set(from + (to - from) * ease(acc / ms));
      requestAnimationFrame(tick);
    } catch { stopped = true; /* document or rAF gone; ceilings still land */ }
  };
  requestAnimationFrame(tick);
  return { stop() { stopped = true; } };
}
// CSS timing functions as JS: cubic-bezier(x1,y1,x2,y2), solved per frame by
// Newton-Raphson on the x polynomial (six iterations - well under a
// thousandth of an opacity step, far below one frame's visible difference).
function hsBezier(x1, y1, x2, y2) {
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const fx = (t) => ((ax * t + bx) * t + cx) * t;
  const dx = (t) => (3 * ax * t + 2 * bx) * t + cx;
  const fy = (t) => ((ay * t + by) * t + cy) * t;
  return (x) => {
    if (!(x > 0)) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 6; i++) {
      const e = fx(t) - x;
      if (e > -1e-4 && e < 1e-4) break;
      const d = dx(t);
      if (d > -1e-6 && d < 1e-6) break;
      t -= e / d;
    }
    return fy(t < 0 ? 0 : t > 1 ? 1 : t);
  };
}
const hsEaseStd = hsBezier(0.4, 0, 0.2, 1);      // the bloom's old CSS easing
const hsEaseCss = hsBezier(0.25, 0.1, 0.25, 1);  // CSS `ease`, the fade's
// The reduced-motion media query that used to disable the CSS bloom now lives
// here so both ramps consult one place. Low-Spec deliberately does NOT: it
// strips backdrop blur and has never disabled animations - skipping the ramps
// under it would trade a blur cost for the very hard cuts this change removes.
function hsMotionOff() {
  try {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return true;
  } catch { /* ignore */ }
  return false;
}
// The ancestors the card lives in paint one thing the card does not cover
// while it is not fully opaque: their borders - today only DIV.RNNXgb, the
// homepage search box the Lens card was injected into (0.89px rgb(77, 81, 86),
// radius 26: the rounded hairline box that rings the card's top strip). That
// hairline belongs to the rest look - the frost samples it, and the page
// without it measures differently - so it must be back at full strength
// whenever the card rests. During the transitions, though, it is the only
// thing on screen while the card is invisible (the entrance's first phase)
// or the last thing left as the card dissolves (the close): a lone outline
// of "the box" flashing around the open and the close. The ramps therefore
// sit it out both ways: hide it with the card on the way in, bring it back
// only from behind the finished glass, and take it down under the card on
// the way out. Border-color, never opacity: the hairline is an ANCESTOR of
// the card, so dimming the element would dim the card inside it and - while
// below 1 - cut the card's backdrop off from the wallpaper; a transparent
// border forms no backdrop root and changes no layout or hit test. Each
// entry carries its current rgb/alpha so a ramp can restore the exact
// original (and drop the inline value afterwards, leaving Google's own
// computed border); anything that paints no uniform border is skipped
// untouched.
function hsHairlines(card) {
  const out = [];
  try {
    for (let a = card.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      let s;
      try { s = getComputedStyle(a); } catch { continue; }
      if (s.display === 'none' || s.visibility === 'hidden') continue;
      const sides = ['Top', 'Right', 'Bottom', 'Left'];
      let w = 0;
      for (const d of sides) w = Math.max(w, parseFloat(s['border' + d + 'Width']) || 0);
      if (w < 0.5) continue;
      const cols = sides.map((d) => s['border' + d + 'Color']);
      if (cols.some((c) => c !== cols[0])) continue;
      const m = /^rgba?\(([^)]+)\)$/.exec(String(cols[0] || '').trim());
      if (!m) continue;
      const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
      if (p.length < 3 || p.some((n) => !Number.isFinite(n))) continue;
      const alpha = p.length > 3 ? p[3] : 1;
      if (!(alpha > 0.02)) continue;
      out.push({ el: a, r: Math.round(p[0]), g: Math.round(p[1]), b: Math.round(p[2]), a: alpha });
    }
  } catch { /* ignore */ }
  return out;
}
// The border-color formatter the hairline ramps pass to hsRamp: same rgb,
// the ramped value used as the alpha.
function hsHairColor(h) {
  return (v) => `rgba(${h.r}, ${h.g}, ${h.b}, ${v})`;
}
function hsRevealOpen() {
  try {
    if (hsRevealed) return;
    hsRevealed = true;
    if (hsRevealTimer) { clearTimeout(hsRevealTimer); hsRevealTimer = 0; }
    const de = document.documentElement;
    if (!de) return;
    de.classList.remove('photon-hs-wait');
    if (hsLensLanding()) {
      // Reduced motion: nothing animates - removing the hold above was the
      // whole reveal, card included (its stylesheet pin holds it at 1).
      if (hsMotionOff()) return;
      const card = document.querySelector('.photon-hs-lenscard');
      if (!card) {
        // No card to protect (the 1.3s fallback can land before one exists):
        // the page blooms as one unit - nothing in it is frosted, so there
        // is no backdrop root to get wrong.
        de.classList.add('photon-hs-bloom');
        const drop = () => { try { de.classList.remove('photon-hs-bloom'); } catch { /* ignore */ } };
        try { hsBloomRamp = hsRamp(de, 0, 1, 600, hsEaseStd, 33, drop); }
        catch { drop(); }
        setTimeout(drop, 5000); // a document that never gets another frame
        return;
      }
      // Two-phase bloom. Chromium forms a backdrop root at any ancestor whose
      // opacity is below 1, and the card's frost only samples what is behind
      // it while no such root sits above it - so the card must not become
      // visible until the document is at exactly 1, or its glass would show
      // the page through it sharp and snap to frosted on the single frame
      // the ramp lands (the in-card pop). The card is therefore held at 0
      // while the document fades up first, and the ancestor hairline's
      // border - the only other thing that phase would paint, since the
      // branch rule hides everything else - is held with it, so the first
      // phase shows nothing at all and the frame the hold lifts on paints
      // exactly what the hold painted: nothing. The document landing on 1
      // while the card is still invisible costs nothing visible (an element
      // at opacity 0 does not paint, whatever its backdrop state is), and
      // from there the card blooms with the frost already on - every frame
      // of the fade, including the last - with the hairline still hidden, so
      // no outline ever rings the thin glass; it fades back in only after
      // the card has landed, from behind the finished frost (invisible
      // except as the blurred tint it already contributes to the rest look),
      // and the inline border-color is dropped when the restore completes so
      // the settled page is Google's exact original. Frame-locked as before
      // (see hsRamp): a stall freezes the visible ramp in place instead of
      // jumping it. A close during the entrance stops whichever phase is
      // running (hsFadeExit), including a restore still in flight;
      // stopping the document phase also cancels the card phase, because it
      // is chained from that ramp's completion callback and a stopped ramp
      // never calls it.
      card.style.setProperty('opacity', '0', 'important');
      const hairs = hsHairlines(card);
      for (const h of hairs) h.el.style.setProperty('border-color', `rgba(${h.r}, ${h.g}, ${h.b}, 0)`, 'important');
      const showHair = () => {
        for (const h of hairs) {
          const done = () => { try { h.el.style.removeProperty('border-color'); } catch { /* ignore */ } };
          try {
            hsHairRamps.push(hsRamp(h.el, 0, h.a, 160, hsEaseCss, 25, done, 'border-color', hsHairColor(h)));
          } catch { done(); }
        }
      };
      const showCard = () => { try { card.style.removeProperty('opacity'); } catch { /* ignore */ } };
      let cardUp = false;
      de.classList.add('photon-hs-bloom');
      const dropPage = () => { try { de.classList.remove('photon-hs-bloom'); } catch { /* ignore */ } };
      const dropCard = () => { try { card.classList.remove('photon-hs-bloom'); } catch { /* ignore */ } };
      // A ramp that never finished (a document that stopped producing frames)
      // must not leave the card invisible for good: the layer hints drop, the
      // pin takes the card back to 1 and the hairline border comes back with
      // it - a hard appearance beats a page that never arrives. The border
      // restores instantly here (no ramp to hang it on), which is fine: this
      // path trades polish for certainty anyway.
      const backstop = setTimeout(() => {
        dropPage(); dropCard();
        if (!cardUp) showCard();
        for (const h of hairs) { try { h.el.style.removeProperty('border-color'); } catch { /* ignore */ } }
      }, 5000);
      try {
        hsBloomRamp = hsRamp(de, 0, 1, 100, hsEaseStd, 33, () => {
          dropPage();
          card.classList.add('photon-hs-bloom');
          try {
            hsBloomRamp = hsRamp(card, 0, 1, 600, hsEaseStd, 33, () => {
              cardUp = true;
              dropCard();
              clearTimeout(backstop);
              showHair();
            });
          } catch { showCard(); dropCard(); clearTimeout(backstop); showHair(); }
        });
      } catch { showCard(); dropPage(); clearTimeout(backstop); showHair(); }
    }
  } catch { /* ignore */ }
}
// Leaving dissolves rather than cuts: fade the view out, then hand the
// existing exit path (hs:exit) the detach. Used by Escape, the card-close /
// wallpaper-dismissal watcher, and main's camera-button toggle via the
// hs:fadeexit message. One shot - later calls ride the first timer.
let hsFading = false;
function hsFadeExit() {
  try {
    if (hsFading) return;
    hsFading = true;
    // Hand the chrome (omnibox URL + tab title) back to the home page before
    // the first frame of the dissolve: main restores it while the card is
    // still on screen, so the swap is masked by the fade instead of landing
    // on the bare wallpaper a beat later.
    try { ipcRenderer.send('hs:fadebegin'); } catch { /* ignore */ }
    const de = document.documentElement;
    if (!de || hsMotionOff()) {
      setTimeout(() => { try { ipcRenderer.send('hs:exit'); } catch { /* ignore */ } }, 0);
      return;
    }
    // A bloom still mid-entrance yields: from here the fade owns the view's
    // opacity. Stopping it only halts its writes - no style or class is
    // reverted - so each phase starts from the value last painted. The same
    // goes for a hairline restore still ramping from the entrance: stop it,
    // or it would keep writing the outline back while the close takes it
    // down (the hide below starts from whatever alpha it reached).
    try { if (hsBloomRamp) hsBloomRamp.stop(); } catch { /* ignore */ }
    try { for (const r of hsHairRamps.splice(0)) r.stop(); } catch { /* ignore */ }
    de.classList.add('photon-hs-fadeout');
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { ipcRenderer.send('hs:exit'); } catch { /* ignore */ }
    };
    // Same frame-locked driver as the bloom (hsRamp): a wall-clock transition
    // accrues the dead time of a presentation stall and lands on opacity 0 in
    // a single resumed frame - a hard cut instead of a fade. Start from the
    // element's CURRENT opacity (it may still be mid-bloom if the user closes
    // within the entrance; keying from '1' would snap it back up before
    // fading), and the final inline 0 holds it invisible from the last fade
    // frame until the detach removes the view.
    const readOp = (el) => {
      let v = 1;
      try {
        const n = Number(getComputedStyle(el).opacity);
        if (Number.isFinite(n)) v = Math.min(1, Math.max(0, n));
      } catch { /* keep 1 */ }
      return v;
    };
    // Two phases, mirroring the entrance. The glass dissolves first with the
    // document held at exactly 1: dropping it below 1 mid-dissolve forms the
    // backdrop root and snaps the interior sharp on the next frame - the
    // close-side version of the pop. Underneath it the ancestor hairline's
    // border goes down first, over frames while the glass is still opaque,
    // so the card never uncovers it - the dissolve would otherwise leave a
    // lone outline of "the box" ringing the last thin frames and fading out
    // with the document after. A border already transparent (a close inside
    // the entrance, before the restore) has nothing to do. A ramp that
    // cannot start hands over to the next phase instead of stranding the
    // view.
    const fadePage = () => {
      let r = null;
      try { r = hsRamp(de, readOp(de), 0, 100, hsEaseCss, 25, finish); } catch { r = null; }
      if (!r) setTimeout(finish, 190);
    };
    const card = document.querySelector('.photon-hs-lenscard');
    const cardOp = card ? readOp(card) : 0;
    const hairs = card ? hsHairlines(card) : [];
    for (const h of hairs) {
      if (!(h.a > 0.02)) continue;
      try {
        hsHairRamps.push(hsRamp(h.el, h.a, 0, 70, hsEaseCss, 25, null, 'border-color', hsHairColor(h)));
      } catch {
        try { h.el.style.setProperty('border-color', `rgba(${h.r}, ${h.g}, ${h.b}, 0)`, 'important'); } catch { /* ignore */ }
      }
    }
    if (card && cardOp > 0) {
      let r = null;
      try { r = hsRamp(card, cardOp, 0, 170, hsEaseCss, 25, fadePage); } catch { r = null; }
      if (!r) fadePage();
    } else {
      // No visible glass (no card, or a close inside the bloom's document
      // phase, before the card was ever shown): the document fade is the
      // whole dissolve.
      fadePage();
    }
    // One ceiling over both phases: normally each ramp hands over on its own
    // and the exit lands right after the last one; the 700ms (under main's
    // 800ms hard-exit fallback) covers a compositor so wedged neither
    // completes while timers still run.
    setTimeout(finish, 700);
  } catch { try { ipcRenderer.send('hs:exit'); } catch { /* ignore */ } }
}
try { ipcRenderer.on('hs:fadeexit', () => hsFadeExit()); } catch { /* ignore */ }
// A hard exit (main's hsExit without asking for the dissolve) would leave
// this document at rest, and a rest-state page's root scrollbar - painted
// outside the document's opacity - would flash over the wallpaper when the
// view re-attaches at the next open. Put the fade class on anyway: the
// scoped transparency hides that scrollbar, and the fallback rule takes the
// stale content down with it. The fade path already carries the class (this
// becomes a no-op there); the document never comes back without a
// navigation, so hiding it costs nothing. Only on a finished document: the
// message is sent strictly before a re-open's loadURL, but if delivery were
// ever deferred past the next navigation's commit, applying it to the fresh
// document would seal a live page - a loading document is that new page, a
// complete one is the stale being left behind.
try {
  ipcRenderer.on('hs:stalehide', () => {
    try {
      const d = document.documentElement;
      if (d && document.readyState === 'complete') d.classList.add('photon-hs-fadeout');
    } catch { /* ignore */ }
  });
} catch { /* ignore */ }
function hsMountOpenStyle() {
  try {
    const de = document.documentElement;
    if (!de) return false;
    // The themed glass scrollbar every tab receives (the same sync IPC
    // preload-view runs for tabs at document_start, via the same null-
    // documentElement observer path as the open style, so it beats Google's
    // first paint too). Without it this view had no themed sheet at all -
    // its only scrollbar CSS was the transparent one - so now that the
    // transparency is scoped to the transitional states, a settled results
    // page paints the real 14px track/thumb instead of falling back to
    // Chromium's native gray bar.
    if (!document.getElementById('photon-hs-sbtheme')) {
      try {
        const sb = ipcRenderer.sendSync('photon:page-sb-css');
        if (sb && typeof sb === 'string') {
          const tel = document.createElement('style');
          tel.id = 'photon-hs-sbtheme';
          tel.textContent = sb;
          de.appendChild(tel);
        }
      } catch { /* ignore */ }
    }
    if (!document.getElementById('photon-hs-open-style')) {
      const st = document.createElement('style');
      st.id = 'photon-hs-open-style';
      st.textContent = HS_OPEN_CSS;
      de.appendChild(st);
    }
    // The hold-and-reveal belongs to the Lens landing only - a search-results
    // page has to stay snappy while the user is typing queries into the home
    // box. The card watcher (or the fallback timer) releases the hold.
    if (hsLensLanding() && !hsRevealed && !de.classList.contains('photon-hs-wait')) {
      de.classList.add('photon-hs-wait');
      if (!hsRevealTimer) hsRevealTimer = setTimeout(hsRevealOpen, 1300);
    }
    return true;
  } catch { return true; /* never spin on a throwing mount */ }
}
if (document.documentElement) hsMountOpenStyle();
else {
  // documentElement can still be null at document_start on a fresh
  // navigation; the parser creates it momentarily and MutationObserver
  // callbacks run as microtasks - before any paint of it can happen.
  const openMo = new MutationObserver(() => { if (hsMountOpenStyle()) openMo.disconnect(); });
  try { openMo.observe(document, { childList: true }); } catch { /* ignore */ }
}

// The Lens card, found geometrically rather than by class name: start at
// whatever is painted over the middle of Google's own box and walk up to the
// outermost element still inside the search form that covers the whole box
// without being the box or containing it. That is the card's surface today
// (a div with a background and z-index 989); whatever Google calls it
// tomorrow, if it stands over the box it gets faded.
function hsLensCard() {
  try {
    const form = document.querySelector('form[role="search"]');
    const box = document.querySelector('textarea[name="q"], input[name="q"]');
    if (!form || !box) return null;
    const br = box.getBoundingClientRect();
    if (br.width <= 0 || br.height <= 0) return null;
    const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
    if (!hit || hit === box || box.contains(hit) || hit.contains(box)) return null;
    let pick = null;
    for (let el = hit; el && el !== document.body; el = el.parentElement) {
      if (el === form || !form.contains(el)) break;
      if (el === box || el.contains(box) || box.contains(el)) break;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.left <= br.left && r.top <= br.top && r.right >= br.right && r.bottom >= br.bottom) pick = el;
    }
    return pick;
  } catch { return null; }
}
// Glass tinting helpers: read a computed rgb()/rgba() color and return the
// same color at the given alpha, or null when the color cannot be parsed
// (transparent, gradient keyword) - the stylesheet fallback then stays in
// force. The edge helper derives a light/dark hairline from the surface's
// luminance so the card keeps its rim on any theme. Everything the glass
// shows is derived from what Google actually computed, never hard-coded.
function hsGlassTint(css, alpha) {
  const m = /^rgba?\(([^)]+)\)$/.exec(String(css || '').trim());
  if (!m) return null;
  const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  if (p.length < 3 || p.some(n => !Number.isFinite(n))) return null;
  return `rgba(${Math.round(p[0])}, ${Math.round(p[1])}, ${Math.round(p[2])}, ${alpha})`;
}
function hsGlassEdge(css) {
  const m = /^rgba?\(([^)]+)\)$/.exec(String(css || '').trim());
  if (!m) return null;
  const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  if (p.length < 3 || p.some(n => !Number.isFinite(n))) return null;
  const lum = (0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]) / 255;
  return lum < 0.5 ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.16)';
}
if (hsLensLanding()) {
  let cardDone = false;
  let cardRaf = 0;
  let cardFrames = 0;
  // The observer catches the card's arrival however Google stages it - nodes
  // inserted, or a class/style flip on the hidden card - and its callback is
  // a microtask, so the card is tagged (and the invisible hold released)
  // before the frame that would paint it. The short rAF ladder below covers
  // the remaining case of the card being revealed purely by late-arriving
  // CSS; those callbacks also run before paint, and while the hold is still
  // down nothing at all is painted - so the first visible frame is always the
  // tagged card blooming in with the page, never a bare homepage.
  const cardMo = new MutationObserver(() => { try { tagCard(); } catch { /* ignore */ } });
  function tagCard() {
    try {
      if (cardDone) return;
      const card = hsLensCard();
      if (!card) return;
      // Sample Google's colors BEFORE pinning anything (the mounted open
      // style replaces them the moment the classes land), then pin the
      // glass: the card itself, its painted descendants (big surfaces at a
      // lighter alpha than small chips, so content zones read as frosted
      // glass instead of one flat sheet), and every ancestor up to body -
      // tagged regardless of what they paint today, so late-arriving
      // surfaces behind the card are covered too. All theme-derived from
      // Google's own computed colors; never display/visibility, so the
      // box-cover hit test the auto-exit depends on is untouched.
      const cr = card.getBoundingClientRect();
      const cardArea = (cr.width * cr.height) || 1;
      const cardCs = getComputedStyle(card);
      const cardTint = hsGlassTint(cardCs.backgroundColor, 0.52);
      const cardEdge = hsGlassEdge(cardCs.backgroundColor);
      const glass = [];
      for (const el of card.querySelectorAll('*')) {
        const s = getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden') continue;
        if (s.backgroundColor === 'rgba(0, 0, 0, 0)') continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const alpha = ((r.width * r.height) / cardArea) >= 0.5 ? 0.38 : 0.5;
        glass.push([el, hsGlassTint(s.backgroundColor, alpha)]);
      }
      const anc = [];
      for (let a = card.parentElement; a && a !== document.documentElement; a = a.parentElement) anc.push(a);
      cardDone = true;
      for (const [el, tint] of glass) {
        if (tint) el.style.setProperty('--photon-hs-glass', tint);
        el.classList.add('photon-hs-glass');
      }
      for (const a of anc) a.classList.add('photon-hs-lensbg');
      if (cardTint) card.style.setProperty('--photon-hs-glass', cardTint);
      if (cardEdge) card.style.setProperty('--photon-hs-edge', cardEdge);
      card.classList.add('photon-hs-lenscard');
      cardMo.disconnect();
      if (cardRaf) { cancelAnimationFrame(cardRaf); cardRaf = 0; }
      // The card exists and is already in its glass state: release the
      // invisible hold so the page + card bloom in together (no bare
      // homepage flash, no opaque card ever landing first). Not in this
      // microtask, though: the first frame of the bloom has to paint the
      // tagged card (layout + the frosted blur rastered into the layer)
      // while the hold still has the page at zero opacity. A nested rAF is
      // the guarantee - the inner callback runs in the NEXT frame's rAF
      // phase, so one full paint of the tagged card has already completed by
      // then, and if the main thread is busy (Google's own scripts, an
      // extension content script) neither callback runs until it is free.
      // Releasing only after that means the ramp starts from an already
      // painted layer: a stall during the 0.6 s animation can then only
      // delay content updates, never make the card jump mid-fade. The 300 ms
      // backstop covers a view that is not producing frames at all (detached
      // tab); the 1.3 s fallback in hsMountOpenStyle still applies.
      requestAnimationFrame(() => requestAnimationFrame(() => hsRevealOpen()));
      setTimeout(() => { try { hsRevealOpen(); } catch { /* ignore */ } }, 300);
    } catch { /* ignore */ }
  }
  const cardTick = () => {
    cardRaf = 0;
    tagCard();
    if (!cardDone && ++cardFrames < 240) cardRaf = requestAnimationFrame(cardTick);
  };
  try { cardMo.observe(document, { childList: true, subtree: true, attributes: true }); } catch { /* ignore */ }
  cardRaf = requestAnimationFrame(cardTick);
}
