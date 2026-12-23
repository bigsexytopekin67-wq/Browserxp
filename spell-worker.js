// Spell worker: owns the Hunspell dictionary and the expensive suggest()
// pass (250-800ms per word — far too slow for the main thread). The browser
// caches results so it can evict this worker when the menu is idle.
'use strict';
const { parentPort } = require('worker_threads');
const { loadEngine, decide } = require('./spell-engine');

const eng = loadEngine();
try { parentPort.postMessage({ ready: true }); } catch { /* ignore */ }

parentPort.on('message', (w) => {
  try {
    const lw = String(w || '').toLowerCase();
    if (!lw) return;
    if (eng.spell.check(lw)) { parentPort.postMessage({ w: lw, r: { known: true } }); return; }
    let alts = [];
    try { alts = eng.spell.suggest(lw) || []; } catch { alts = []; }
    const r = decide(lw, alts, (x) => eng.spell.check(x));
    parentPort.postMessage({ w: lw, r: r });
  } catch (e) {
    try { parentPort.postMessage({ w: String(w || ''), r: { fix: null, alts: [] } }); } catch { /* ignore */ }
  }
});
