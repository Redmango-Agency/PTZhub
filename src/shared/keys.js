/* Tasti rapidi: combinazioni assegnate alle inquadrature e alle funzioni.
 * Usato dal processo principale e dai test (require) e dall'interfaccia (window.KEYS), così la
 * finestra principale, la vista Laterale e i tasti globali seguono le stesse regole.
 *
 * settings.shortcuts: funzione -> elenco di combinazioni (fino a MAX), nel formato di Electron
 *   («Control+Alt+A», «F13», «num5», «Shift+Q», «Q»). Fino alla 1.5 era una sola stringa: si legge ancora.
 *
 * Dove valgono:
 *   - con Ctrl, Alt o ⌘ e F13–F24: ovunque, anche con OBS o Zoom in primo piano (tasti globali);
 *   - tasto singolo (o con Maiusc): solo con PTZ Hub in primo piano, altrimenti non si potrebbe più
 *     scrivere negli altri programmi. F1–F12 e tastierino numerico possono diventare globali con
 *     settings.globalPlainKeys (tastierini USB, tastiere macro semplici). */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.KEYS = api;
}(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  const MAX = 3; // combinazioni per funzione
  const MODS = ['Control', 'Alt', 'Shift', 'Super'];

  const SPECIAL = {
    Space: 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    PageUp: 'PageUp', PageDown: 'PageDown', Home: 'Home', End: 'End', Insert: 'Insert', Delete: 'Delete',
    NumpadAdd: 'numadd', NumpadSubtract: 'numsub', NumpadMultiply: 'nummult', NumpadDivide: 'numdiv', NumpadDecimal: 'numdec',
  };

  // tasti che nella Regia fanno già qualcosa e che da soli (o con Maiusc) non si possono assegnare:
  // STOP deve restare sempre raggiungibile, frecce e zoom muovono la camera
  const FIXED = new Set(['Space', 'Up', 'Down', 'Left', 'Right', 'PageUp', 'PageDown', 'numadd', 'numsub']);

  // combinazioni che Windows, macOS e quasi tutti i programmi usano già: un tasto globale le ruberebbe
  const RESERVED = new Set([
    ...'ACVXZYSFPWNTOR'.split('').flatMap((k) => [`Control+${k}`, `Super+${k}`]),
    'Super+Q', 'Super+H', 'Super+M', 'Super+L', 'Super+D', 'Super+E', 'Super+Space',
    'Alt+F4', 'Alt+Tab', 'Alt+Space', 'Control+Alt+Delete', 'Control+Shift+Escape', 'Control+Escape',
    'Control+Shift+Z', 'Control+Shift+S', 'Control+Shift+N', 'Control+Shift+T',
  ]);

  function keyFromCode(c) {
    if (/^Key[A-Z]$/.test(c)) return c.slice(3);
    if (/^Digit\d$/.test(c)) return c.slice(5);
    if (/^F(\d{1,2})$/.test(c) && Number(c.slice(1)) >= 1 && Number(c.slice(1)) <= 24) return c;
    if (/^Numpad\d$/.test(c)) return `num${c.slice(6)}`;
    return SPECIAL[c] || null;
  }

  // evento della tastiera -> combinazione, null se sono premuti solo i modificatori (o un tasto non usabile)
  function fromEvent(e) {
    const key = keyFromCode(String(e.code || ''));
    if (!key) return null;
    const mods = [];
    if (e.ctrlKey) mods.push('Control');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Super');
    return [...mods, key].join('+');
  }

  const split = (accel) => {
    const parts = String(accel || '').split('+');
    const key = parts.pop();
    return { mods: parts, key };
  };

  // combinazione scritta bene (le impostazioni si possono modificare a mano o arrivare da un'altra versione)
  function valid(accel) {
    if (typeof accel !== 'string' || accel.length > 40) return false;
    const { mods, key } = split(accel);
    if (!mods.every((m, i) => MODS.includes(m) && mods.indexOf(m) === i)) return false;
    return /^([A-Z0-9]|F([1-9]|1\d|2[0-4])|num\d)$/.test(key) || Object.values(SPECIAL).includes(key);
  }

  const strong = (mods) => mods.some((m) => m !== 'Shift');
  const isExtraF = (key) => /^F(1[3-9]|2[0-4])$/.test(key);
  const isPlainable = (key) => /^F([1-9]|1[0-2])$/.test(key) || /^num/.test(key);

  // vale anche con altri programmi in primo piano?
  function isGlobal(accel, plain = false) {
    const { mods, key } = split(accel);
    return strong(mods) || isExtraF(key) || (!!plain && isPlainable(key));
  }

  // perché non si può assegnare: 'fixed' | 'reserved' | null
  function refuse(accel) {
    const { mods, key } = split(accel);
    if (RESERVED.has(accel)) return 'reserved';
    if (!strong(mods) && FIXED.has(key)) return 'fixed';
    return null;
  }

  // elenco delle combinazioni di una funzione (accetta il formato vecchio: una sola stringa)
  function list(shortcuts, action) {
    const v = (shortcuts || {})[action];
    const arr = Array.isArray(v) ? v : (v ? [v] : []);
    return [...new Set(arr.filter(valid))].slice(0, MAX);
  }

  // funzione a cui è assegnata la combinazione, tra quelle che esistono (validActions)
  function find(shortcuts, accel, validActions) {
    if (!accel) return null;
    for (const a of validActions) if (list(shortcuts, a).includes(accel)) return a;
    return null;
  }

  // copia con le combinazioni della funzione sostituite (vuoto = funzione senza tasti)
  function withKeys(shortcuts, action, accels, validActions) {
    const out = {};
    for (const a of validActions) {
      const l = a === action ? list({ x: accels }, 'x') : list(shortcuts, a);
      if (l.length) out[a] = l;
    }
    return out;
  }

  const NAMES = {
    it: { Shift: 'Maiusc', Space: 'Spazio', PageUp: 'PagSu', PageDown: 'PagGiù', End: 'Fine', Insert: 'Ins', Delete: 'Canc', num: 'Tast. ' },
    en: { Shift: 'Shift', Space: 'Space', PageUp: 'PgUp', PageDown: 'PgDn', End: 'End', Insert: 'Ins', Delete: 'Del', num: 'Num ' },
  };
  const ARROW = { Up: '↑', Down: '↓', Left: '←', Right: '→' };
  const NUM = { numadd: '+', numsub: '−', nummult: '×', numdiv: '÷', numdec: ',' };

  // come si legge a schermo: «Ctrl + Alt + A», sul Mac «⌃⌥A»
  function label(accel, { mac = false, lang = 'it' } = {}) {
    const n = NAMES[lang] || NAMES.en;
    const { mods, key } = split(accel);
    const m = mods.map((x) => {
      if (mac) return { Control: '⌃', Alt: '⌥', Shift: '⇧', Super: '⌘' }[x];
      return { Control: 'Ctrl', Alt: 'Alt', Shift: n.Shift, Super: 'Win' }[x];
    });
    let k = ARROW[key] || n[key] || key;
    if (/^num/.test(key)) k = n.num + (NUM[key] || key.slice(3));
    return mac ? m.join('') + k : [...m, k].join(' + ');
  }

  return {
    MAX, fromEvent, valid, isGlobal, refuse, list, find, withKeys, label,
  };
}));
