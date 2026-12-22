'use strict';
// Modalità sviluppo (1.5.9): dalla stessa rete si legge quello che serve per capire come si
// comporta una camera — posizione dichiarata, registro comandi, taratura, impostazioni senza
// password — senza toccare il PC su cui gira PTZ Hub (che altri stanno usando).
// Spenta di default; si accende in Impostazioni › Comandi esterni › Modalità sviluppo.
// Gli indirizzi stanno sotto /api/dev/ del collegamento esterno e vogliono la stessa chiave
// (ControlServer). Da un altro computer: tools/ptzdev.js.

const fs = require('fs');
const os = require('os');

const SECRET_KEY = /pass|password|token|secret/i;

// rtsp://utente:password@host → rtsp://utente:***@host
function maskUrl(s) {
  return String(s).replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^/:@\s]*):([^@/\s]*)@/gi, (m, a, b) => (b ? `${a}:***@` : m));
}

// Copia senza password, chiavi e miniature (le immagini sono pesanti e non servono qui)
function sanitize(v, depth = 0) {
  if (depth > 12) return null;
  if (typeof v === 'string') {
    if (/^data:image\//.test(v)) return `[immagine ${Math.round(v.length / 1024)} kB]`;
    return maskUrl(v);
  }
  if (Array.isArray(v)) return v.map((x) => sanitize(x, depth + 1));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_KEY.test(k) && x != null && x !== '' && typeof x !== 'boolean') out[k] = '***';
      else out[k] = sanitize(x, depth + 1);
    }
    return out;
  }
  return v;
}

// indirizzi IPv4 di questo computer sulla rete (per scrivere il comando da usare dall'altro computer)
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces() || {})) {
    for (const a of list || []) {
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (!v4 || a.internal || /^169\.254\./.test(a.address)) continue;
      out.push({ name, address: a.address });
    }
  }
  return out;
}

// Campi del driver utili per capire la camera (quelli che non esistono si saltano)
const DRIVER_FIELDS = [
  'kind', 'mode', 'state', 'detail', 'code', 'ready', 'echo', 'axes', 'caps', 'rel', 'relProbed',
  'minInc', 'goodInc', 'focusAuto', 'absMoving', 'lastDir', 'pos', 'last',
];

function driverInfo(cam) {
  if (!cam) return null;
  const out = {};
  for (const k of DRIVER_FIELDS) {
    if (cam[k] !== undefined && typeof cam[k] !== 'function') out[k] = cam[k];
  }
  out.hasProfile = !!cam.profile;
  if (typeof cam.echoInfo === 'function') out.echoInfo = cam.echoInfo();
  out.rawRead = typeof cam.readRaw === 'function';
  return sanitize(out);
}

class DevMode {
  // calibrate(onProgress): la stessa taratura del tasto in Impostazioni, con salvataggio del rapporto
  // extraInfo(): dati che conosce solo main.js (versione, aiuto USB, programmi che usano la camera)
  constructor({ hub, store, cmdlog, reportFile, calibrate, extraInfo = () => ({}) }) {
    this.hub = hub;
    this.store = store;
    this.cmdlog = cmdlog;
    this.reportFile = reportFile;
    this.calibrateFn = calibrate;
    this.extraInfo = extraInfo;
    this.cal = { running: false };
  }

  enabled() { return !!(this.store.settings.api && this.store.settings.api.dev); }

  info() {
    const s = this.store.settings;
    const cam = this.hub.getCamera();
    let speeds = null;
    try { speeds = this.hub.speeds(); } catch (_) { speeds = null; }
    return {
      at: new Date().toISOString(),
      ...sanitize(this.extraInfo()),
      host: os.hostname(),
      osRelease: os.release(),
      uptimeMin: Math.round(process.uptime() / 60),
      lan: lanAddresses(),
      camera: sanitize(s.camera || {}),
      status: this.hub.getCamStatus(),
      driver: driverInfo(cam),
      hub: {
        activeId: this.hub.activeId, targetId: this.hub.targetId, editing: this.hub.editing, calibrating: this.hub.calibrating,
      },
      speeds,
      motion: sanitize(s.motion || {}),
      profiles: sanitize(s.camProfiles || {}),
      recallApproach: s.recallApproach,
      recallTogether: s.recallTogether,
      calibration: this.cal,
    };
  }

  // still: lettura per il salvataggio (aspetta la testa ferma; con la USB ferma il movimento
  // «a velocità»). Senza: lettura così com'è, non ferma niente.
  async position({ still = false } = {}) {
    const cam = this.hub.camera();
    const t0 = Date.now();
    const raw = !still && typeof cam.readRaw === 'function';
    const pos = raw ? await cam.readRaw() : await cam.getPosition();
    return {
      at: new Date().toISOString(), ms: Date.now() - t0, mode: raw ? 'raw' : 'still', pos,
    };
  }

  log(since) { return this.cmdlog.since(since); }

  settings() {
    const presets = (this.store.presets || []).map((p) => sanitize({ ...p, thumb: undefined, hasThumb: !!p.thumb }));
    return { settings: sanitize(this.store.settings), presets };
  }

  report() {
    try { return JSON.parse(fs.readFileSync(this.reportFile(), 'utf8')); } catch (_) { return null; }
  }

  // La camera si muove: parte solo con una richiesta esplicita (POST). Qualsiasi comando la ferma.
  startCalibration() {
    if (this.cal.running || this.hub.calibrating) throw new Error('taratura già in corso');
    this.cal = { running: true, f: 0, text: '', startedAt: new Date().toISOString() };
    const cal = this.cal;
    this.cmdlog.add('i', 'modalità sviluppo: taratura chiesta dalla rete');
    Promise.resolve()
      .then(() => this.calibrateFn((f, text) => { cal.f = f; if (text) cal.text = text; }))
      .then((r) => {
        cal.result = r && r.cancelled ? { cancelled: true } : { summary: r && r.profile ? r.profile.summary : null };
      })
      .catch((e) => { cal.error = e && e.message ? e.message : String(e); })
      .finally(() => { cal.running = false; cal.endedAt = new Date().toISOString(); });
    return cal;
  }

  // Valori assoluti mandati così come sono (solo camera USB): per provare come risponde la camera
  // a un valore preciso, senza la logica di PTZ Hub (passi verificati, spinta, arrivo dallo stesso verso).
  async raw(values) {
    const cam = this.hub.camera();
    if (cam.kind !== 'usb' || !cam.link || typeof cam.link.apply !== 'function') throw new Error('valori diretti: solo con la camera USB');
    const v = {};
    for (const k of ['pan', 'tilt', 'zoom', 'focusDistance']) {
      if (values[k] != null && values[k] !== '' && Number.isFinite(Number(values[k]))) v[k] = Math.round(Number(values[k]));
    }
    if (values.focusMode === 'manual' || values.focusMode === 'continuous') v.focusMode = values.focusMode;
    if (!Object.keys(v).length) throw new Error('nessun valore: pan, tilt, zoom, focusDistance o focusMode');
    if (typeof cam._ensureReady === 'function') cam._ensureReady();
    this.hub.stop(); // ferma richiami e movimenti in corso
    if (typeof cam._idle === 'function') await cam._idle();
    this.cmdlog.add('→', `modalità sviluppo, valori diretti: ${JSON.stringify(v)}`);
    const after = await cam.link.apply(v);
    // la posizione che il driver ricordava non vale più: il prossimo comando rilegge quella vera
    cam.lastSendAt = 0;
    cam.syncedAt = 0;
    // camere «eco»: l'ultimo valore ricevuto è quello appena mandato, e l'asse resta occupato per il viaggio
    if (cam.echo && cam.ep) {
      for (const k of ['pan', 'tilt']) {
        if (!(k in v) || !after || typeof after[k] !== 'number') continue;
        const travel = typeof cam._echoTravel === 'function' ? cam._echoTravel(k, cam.last[k], after[k]) : 0;
        cam.last[k] = after[k];
        cam.pos[k] = after[k];
        cam.ep[k].busyUntil = Date.now() + travel;
      }
    }
    this.cmdlog.add('←', `modalità sviluppo, risposta: ${JSON.stringify(after)}`);
    return { sent: v, reply: after };
  }
}

module.exports = { DevMode, sanitize, maskUrl, lanAddresses };
