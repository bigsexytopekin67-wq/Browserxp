// Spell engine shared by main.js (fast-path check) and spell-worker.js
// (suggestions + auto-fix gate). Dictionary: dictionary-en (Hunspell en_US)
// run through hunspell-spellchecker — the same style of engine Chromium's
// own spellchecker uses, evaluated off the main thread because suggest()
// costs 250-800ms per word.
//
// Auto-fix policy (user asked for "only clear typos"):
//   1. TYPO map — curated common-English-typo -> correction entries, all
//      validated at build time (key must be a misspelling, value a real word).
//   2. Unambiguous edit-distance-1 — exactly one dictionary word one
//      Damerau edit (insert/delete/substitute/transpose) away AND the word
//      is long enough (>=4) AND not blocklisted → confident fix.
//   3. Anything else: never auto-replaced (right-click menu has suggestions).
'use strict';

const fs = require('fs');
const path = require('path');

// Common typos where Hunspell's own ranking is unreliable (its #1 pick for
// 'teh' is 'tech', not 'the') or the edit distance is ambiguous.
const TYPO = {
  'teh': 'the', 'hte': 'the', 'adn': 'and', 'taht': 'that', 'thsi': 'this',
  'tihs': 'this', 'waht': 'what', 'wich': 'which', 'hwich': 'which',
  'becuase': 'because', 'becasue': 'because', 'becuse': 'because',
  'definately': 'definitely', 'definatly': 'definitely',
  'seperate': 'separate', 'wierd': 'weird', 'freind': 'friend',
  'freinds': 'friends',   'recieve': 'receive', 'reciev': 'receive', 'recieved': 'received',
  'recieves': 'receives', 'recieving': 'receiving', 'percieve': 'perceive',
  'beleive': 'believe', 'beleived': 'believed', 'beleif': 'belief',
  'acheive': 'achieve', 'acheived': 'achieved', 'acheiving': 'achieving',
  'acheivement': 'achievement',   'occured': 'occurred', 'ocurred': 'occurred', 'ocured': 'occurred',
  'occurence': 'occurrence', 'occurance': 'occurrence',
  'goverment': 'government', 'enviroment': 'environment',
  'arguement': 'argument', 'neccessary': 'necessary', 'necesary': 'necessary',
  'neccesary': 'necessary', 'accomodate': 'accommodate',
  'acommodate': 'accommodate', 'tommorow': 'tomorrow',
  'tommorrow': 'tomorrow', 'mispelled': 'misspelled', 'mispell': 'misspell',
  'mispelling': 'misspelling', 'imediately': 'immediately',
  'immediatly': 'immediately', 'independant': 'independent',
  'existance': 'existence', 'refered': 'referred', 'refering': 'referring',
  'writting': 'writing', 'writen': 'written', 'truely': 'truly',
  'suprise': 'surprise', 'suprised': 'surprised', 'succes': 'success',
  'sucess': 'success', 'successfull': 'successful', 'concious': 'conscious',
  'calender': 'calendar', 'collegue': 'colleague', 'comitted': 'committed',
  'commited': 'committed', 'completly': 'completely', 'embarass': 'embarrass',
  'embaras': 'embarrass',
  'equiptment': 'equipment', 'excelent': 'excellent', 'exellent': 'excellent',
  'experiance': 'experience', 'familar': 'familiar', 'finaly': 'finally',
  'foriegn': 'foreign', 'gaurd': 'guard', 'gurantee': 'guarantee',
  'gaurentee': 'guarantee', 'harrass': 'harass', 'knowlege': 'knowledge',
  'liason': 'liaison', 'libary': 'library', 'maintainance': 'maintenance',
  'mutiple': 'multiple', 'multipule': 'multiple', 'noticable': 'noticeable',
  'offical': 'official', 'paralell': 'parallel', 'parliment': 'parliament',
  'peice': 'piece', 'performence': 'performance', 'profesional': 'professional',
  'pronounciation': 'pronunciation', 'questionair': 'questionnaire',
  'realy': 'really', 'recomend': 'recommend', 'restaraunt': 'restaurant',
  'rythm': 'rhythm', 'saftey': 'safety', 'sieze': 'seize',
  'similiar': 'similar', 'speach': 'speech', 'succesful': 'successful',
  'sucessful': 'successful', 'tounge': 'tongue', 'untill': 'until',
  'usualy': 'usually', 'vaccuum': 'vacuum', 'yeild': 'yield',
  'alot': 'a lot', 'probaly': 'probably', 'probly': 'probably',
  'dont': "don't", 'isnt': "isn't", 'thats': "that's", 'im': "I'm",
  'ive': "I've", 'wouldnt': "wouldn't", 'couldnt': "couldn't",
  'shouldnt': "shouldn't", 'didnt': "didn't", 'doesnt': "doesn't",
  'havent': "haven't", 'hasnt': "hasn't", 'arent': "aren't",
  'wasnt': "wasn't", 'werent': "weren't",
};

// Never auto-fix these even when edit distance is unambiguous — they are
// real user intent (keyboard mashes, layout names, abbreviations).
const BLOCK = new Set([
  'personel', 'qwertz', 'asdfgh', 'zxcvbn', 'qwer', 'asdf', 'zxcv', 'weras',
]);

function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 3;
  const d = [];
  for (let i = 0; i <= m; i++) { d.push([i]); }
  for (let j = 0; j <= n; j++) { d[0][j] = j; }
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      let v = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a.charCodeAt(i - 1) === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === b.charCodeAt(j - 1)) {
        const t = d[i - 2][j - 2] + 1;
        if (t < v) v = t;
      }
      d[i][j] = v;
    }
  }
  return d[m][n];
}

let engine = null;
function loadEngine() {
  if (engine) return engine;
  const Spellchecker = require('hunspell-spellchecker');
  // dictionary-en blocks './package.json' via exports; resolve its entry and
  // read the sibling .aff/.dic files directly (same directory).
  const dir = path.dirname(require.resolve('dictionary-en'));
  const sp = new Spellchecker();
  const dict = sp.parse({
    aff: fs.readFileSync(path.join(dir, 'index.aff'), 'utf8'),
    dic: fs.readFileSync(path.join(dir, 'index.dic'), 'utf8'),
  });
  sp.use(dict);
  engine = { spell: sp };
  return engine;
}

// Decide the auto-fix for a confirmed-misspelled word. Returns
// { fix: string|null, alts: string[] } (all lowercase).
function decide(word, alts, checkFn) {
  const lw = String(word || '').toLowerCase();
  const list = Array.isArray(alts) ? alts : [];
  let fix = Object.prototype.hasOwnProperty.call(TYPO, lw) ? TYPO[lw] : null;
  if (!fix && lw.length >= 4 && !BLOCK.has(lw)) {
    // Rule B: trust ONLY Hunspell's top-ranked suggestion, and only when it
    // is a single edit away. A unique-d1 candidate on its own was wrong in
    // practice ('embaras'->'embarks', 'ocured'->'cured' — top pick was the
    // right word but sat at distance 2); requiring dist(top, word) === 1
    // keeps the confident typos ('runing'->'running', 'geting'->'getting')
    // and drops the ambiguous ones.
    const top = String(list[0] || '').toLowerCase();
    if (top && top !== lw && editDistance(lw, top) === 1) fix = top;
  }
  if (fix && checkFn) {
    // Final safety: never "correct" into a word the dictionary rejects
    // (multiword map values like 'a lot' skip this — spaces aren't words).
    if (fix.indexOf(' ') < 0) {
      try { if (!checkFn(fix)) fix = null; } catch { fix = null; }
    }
  }
  const out = [];
  const seen = new Set();
  const fx = fix || '';
  for (let i = 0; i < list.length && out.length < 6; i++) {
    const l = String(list[i] || '').toLowerCase();
    if (!l || l === lw || l === fx || seen.has(l)) continue;
    seen.add(l);
    out.push(l);
  }
  return { fix: fix, alts: out };
}

module.exports = { loadEngine, decide, editDistance, TYPO, BLOCK };
