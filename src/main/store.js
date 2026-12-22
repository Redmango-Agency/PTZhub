'use strict';
// Impostazioni e preset salvati nella cartella dati dell'account Windows corrente
// (%APPDATA%\PTZ Hub): ogni account ha i suoi preset.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_SETTINGS = {
  camera: {
    host: '',
    name: '', // nome letto dalla rete (ONVIF), solo per mostrarlo: vuoto = si usa il protocollo
    protocol: 'visca-udp', // visca-udp | visca-tcp | visca-sony | visca-serial (RS232) | onvif | usb (UVC, in prova)
    port: 1259,
    address: 1,
    user: 'admin',
    pass: '',
    invertPan: false,
    invertTilt: false,
    usbSmooth: true, // camera USB: movimento a velocità (fluido e fine), se la camera lo accetta
    // camera comandata via USB: dispositivo scelto e nome, per ritrovarlo se cambia presa
    usbDeviceId: '',
    usbLabel: '',
    // VISCA via RS232: porta (COM3, /dev/cu.usbserial-…) e velocità
    serialPath: '',
    serialBaud: 9600,
  },
  preview: {
    source: 'rtsp', // rtsp | usb | none
    rtspUrl: '',
    usbDeviceId: '',
    width: 960,
    rotate180: false,
    grid: false,
  },
  presetMode: 'app', // app = posizioni salvate nel programma; slot = memorie interne della camera
  slotBase: 10,
  moveSpeed: 0.6,
  moveFast: false, // frecce: Lento (per centrare) o Veloce
  zoomFast: false, // zoom: Lento o Veloce
  recallSpeed: 0.7,
  language: 'auto', // auto = come Windows; oppure 'it' / 'en'
  // collegamento esterno: pannello OBS, Stream Deck, Companion, tastiere macro
  api: {
    enabled: true,
    port: 8765,
    lan: false,
    token: '',
    dev: false, // modalità sviluppo: letture per l'assistenza da un altro computer (src/main/devmode.js)
  },
  updates: {
    check: true, // controlla su GitHub se è uscita una nuova versione (avvisa soltanto)
  },
  shortcuts: {}, // funzione -> combinazioni (shared/keys.js), es. { "stop": ["F13"], "preset:<id>": ["Q", "Control+Alt+A"] }
  globalPlainKeys: false, // F1–F12 e tastierino numerico assegnati: anche con altri programmi in primo piano
  alwaysOnTop: false,
  globalHotkeys: false,
  // vista della finestra: completa, compatta (colonna sul bordo) o laterale (linguetta sul bordo)
  view: {
    mode: 'full', // full | compact | side
    side: 'right', // left | right: bordo dello schermo per le viste ridotte
  },
  // Lento/Veloce regolati a mano per camera (frazioni 0–1, null = automatica), vedi shared/motion.js
  motion: {},
  // profilo misurato dalla taratura per camera (velocità, passo minimo, ordine del richiamo, precisione)
  camProfiles: {},
  // richiamo: pan/tilt arrivano sempre dallo stesso verso (contro il gioco meccanico): 'on' | 'off'
  // 'auto' (1.6.0) = solo dove la taratura ha misurato gioco: il passaggio oltre il punto si vede in onda
  recallApproach: 'auto',
  // richiamo: zoom e movimento insieme: 'auto' (si prova e ci si adatta alla camera) | 'on' | 'off'
  recallTogether: 'auto',
  settingsRev: 2,
  // «Centra qui»: taratura misurata per camera (fattori per asse e fascia di zoom, vedi shared/center.js)
  centerCal: {},
  bounds: null, // posizione e dimensioni della vista completa
  // finestra «Novità» (shared/whatsnew.js): ultima versione di cui si sono viste le novità e
  // versione da cui si partiva quella volta (per riaprire le stesse voci). Vuota = mai vista
  seenVersion: '',
  seenFrom: '',
};

const VIEW_MODES = ['full', 'compact', 'side'];

const DEFAULT_PORTS = { 'visca-udp': 1259, 'visca-tcp': 5678, 'visca-sony': 52381, onvif: 80 };

function merge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over)) {
    out[k] = (base && typeof base[k] === 'object' && base[k] !== null && !Array.isArray(base[k]))
      ? merge(base[k], over[k])
      : over[k];
  }
  return out;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // su Windows antivirus/indicizzazione possono bloccare la rinomina: si copia direttamente
    fs.copyFileSync(tmp, file);
    try { fs.unlinkSync(tmp); } catch (_) { /* ignora */ }
  }
}

// Memoria di partenza diversa per ogni account (modalità "memorie della camera"),
// così due account non si sovrascrivono a vicenda
function slotBaseFor(username) {
  let h = 0;
  for (const ch of String(username || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  // sotto 64: Sony accetta solo le memorie 0–63, PTZOptics 0–127
  return [10, 16, 22, 28, 34, 40, 46, 52][h % 8];
}

class Store {
  constructor(dir, sharedDefaultsFile, username) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.settingsFile = path.join(dir, 'impostazioni.json');
    this.presetsFile = path.join(dir, 'preset.json');
    let s = readJson(this.settingsFile);
    if (!s) {
      // primo avvio di questo account: si parte dalla configurazione condivisa, se presente,
      // ma senza ereditare finestra, preferenze personali e memorie di un altro account
      s = (sharedDefaultsFile && readJson(sharedDefaultsFile)) || {};
      delete s.bounds;
      delete s.compact;
      delete s.view;
      delete s.shortcuts; // i tasti fanno riferimento alle inquadrature di un altro account
      if (s.api) delete s.api.token;
      s.slotBase = slotBaseFor(username);
    }
    // versioni fino alla 1.3: "compact" (vista compatta orizzontale) diventa la nuova vista compatta
    const legacyCompact = s.compact === true && !(s.view && s.view.mode);
    delete s.compact;
    this.settings = merge(DEFAULT_SETTINGS, s);
    // fino alla 1.5 'on' era il valore di partenza di tutti, non una scelta: diventa 'auto'
    if (!s.settingsRev && s.recallApproach === 'on') this.settings.recallApproach = 'auto';
    // oggetto nuovo: merge() può restituire lo stesso oggetto dei valori predefiniti
    const v = this.settings.view || {};
    const mode = legacyCompact ? 'compact' : v.mode;
    this.settings.view = {
      mode: VIEW_MODES.includes(mode) ? mode : 'full',
      side: v.side === 'left' ? 'left' : 'right',
    };
    if (!this.settings.api.token) {
      // chiave dell'account per gli indirizzi esterni: impedisce a pagine web estranee di comandare la camera
      this.settings.api.token = Store.newToken();
      try { writeJsonAtomic(this.settingsFile, this.settings); } catch (_) { /* si riprova al prossimo salvataggio */ }
    }
    const p = readJson(this.presetsFile) || readJson(`${this.presetsFile}.bak`);
    this.presets = Array.isArray(p?.presets) ? p.presets : [];
  }

  static newToken() {
    return crypto.randomBytes(9).toString('base64url');
  }

  saveSettings(partial) {
    this.settings = merge(this.settings, partial);
    // l'elenco dei tasti si sostituisce per intero (così un tasto rimosso sparisce davvero)
    if (partial && partial.shortcuts) this.settings.shortcuts = { ...partial.shortcuts };
    writeJsonAtomic(this.settingsFile, this.settings);
    return this.settings;
  }

  savePresets(list) {
    if (!Array.isArray(list)) throw new Error('elenco preset non valido');
    if (fs.existsSync(this.presetsFile)) {
      try { fs.copyFileSync(this.presetsFile, `${this.presetsFile}.bak`); } catch (_) { /* ignora */ }
    }
    this.presets = list;
    writeJsonAtomic(this.presetsFile, { version: 1, savedAt: new Date().toISOString(), presets: list });
    return list;
  }
}

module.exports = {
  Store, DEFAULT_SETTINGS, DEFAULT_PORTS, VIEW_MODES, merge, slotBaseFor,
};
