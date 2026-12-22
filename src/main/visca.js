'use strict';
// Driver VISCA per telecamere PTZ.
// Trasporti supportati:
//   - 'udp'  : VISCA "raw" su UDP (tipicamente porta 1259)
//   - 'tcp'  : VISCA "raw" su TCP (tipicamente porta 5678)
//   - 'sony' : Sony VISCA over IP, UDP con header di 8 byte (porta 52381)
//   - 'serial' : VISCA su RS232 (adattatore USB–RS232), stessi byte della versione TCP

const dgram = require('dgram');
const net = require('net');
const { EventEmitter } = require('events');
const { t } = require('../shared/i18n');
const MOTION = require('../shared/motion');
const serial = require('./serial');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function toNibbles(value, count) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) out.push((value >>> (4 * i)) & 0x0f);
  return out;
}

function fromNibbles(bytes) {
  let v = 0;
  for (const b of bytes) v = (v * 16) + (b & 0x0f);
  return v;
}

function hex(buf) {
  return Array.from(buf).map((b) => b.toString(16).padStart(2, '0')).join(' ');
}

// Divide un buffer in messaggi VISCA terminati da 0xFF.
function splitMessages(buf) {
  const out = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0xff) {
      out.push(buf.subarray(start, i + 1));
      start = i + 1;
    }
  }
  return { messages: out, rest: buf.subarray(start) };
}

const ERROR_KEYS = {
  0x01: 'visca.e01', 0x02: 'visca.e02', 0x03: 'visca.e03', 0x04: 'visca.e04', 0x05: 'visca.e05', 0x41: 'visca.e41',
};

// errore "annullato": il richiamo è stato superato da STOP o da un altro comando
function cancelledError() {
  const e = new Error('cancelled');
  e.code = 'CANCELLED';
  return e;
}

class ViscaTransport extends EventEmitter {
  constructor({ host, port, mode, address = 1, path = '', baud = 9600, openSerial = serial.openPort }) {
    super();
    this.host = host;
    this.port = port;
    this.mode = mode; // 'udp' | 'tcp' | 'sony' | 'serial'
    this.stream = mode === 'tcp' || mode === 'serial'; // byte di seguito, con una connessione vera
    this.path = path;
    this.baud = baud;
    this.openSerial = openSerial;
    this.openFail = ''; // seriale: perché la porta non si apre (occupata, adattatore staccato…)
    this.address = clamp(address | 0, 1, 7);
    this.seq = 0;
    this.socket = null;
    this.tcpBuffer = Buffer.alloc(0);
    this.connected = false;
    this.closed = false;
    this.pending = null; // inquiry in attesa
    this.inquiryChain = Promise.resolve();
    this.pendingAck = null; // comando in attesa di ACK
    this.ackChain = Promise.resolve();
    this.reconnectTimer = null;
    this.late = null; // domanda scaduta da poco: la sua risposta può ancora arrivare
  }

  get header() { return 0x80 | this.address; }
  get replyHeader() { return (this.address + 8) << 4; }

  open() {
    this.closed = false;
    if (this.mode === 'tcp') return this._openTcp();
    if (this.mode === 'serial') return this._openSerial();
    return this._openUdp();
  }

  _openUdp() {
    const sock = dgram.createSocket('udp4');
    this.socket = sock;
    sock.on('message', (msg) => this._onData(msg));
    sock.on('error', (err) => {
      this.emit('error', err);
    });
    return new Promise((resolve) => {
      sock.bind(0, () => {
        this.connected = true; // UDP: "connesso" = socket pronto; la salute si verifica con le inquiry
        if (this.mode === 'sony') this._sonyReset();
        resolve();
      });
    });
  }

  _openTcp() {
    return new Promise((resolve) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      this.socket = sock;
      sock.setNoDelay(true);
      sock.setKeepAlive(true, 5000);
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      const timer = setTimeout(() => {
        if (!this.connected) {
          sock.destroy(new Error(t('net.tcpTimeout')));
        }
      }, 3000);
      sock.on('connect', () => {
        clearTimeout(timer);
        this.connected = true;
        this.tcpBuffer = Buffer.alloc(0);
        this.emit('connected');
        done();
      });
      sock.on('data', (d) => {
        this.tcpBuffer = Buffer.concat([this.tcpBuffer, d]);
        const { messages, rest } = splitMessages(this.tcpBuffer);
        this.tcpBuffer = Buffer.from(rest);
        for (const m of messages) this._onMessage(m);
      });
      sock.on('error', (err) => this.emit('error', err));
      sock.on('close', () => {
        clearTimeout(timer);
        const was = this.connected;
        this.connected = false;
        if (was) this.emit('disconnected');
        done();
        if (!this.closed) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => { if (!this.closed) this._openTcp(); }, 2000);
        }
      });
    });
  }

  async _openSerial() {
    const retry = () => {
      clearTimeout(this.reconnectTimer);
      if (!this.closed) this.reconnectTimer = setTimeout(() => { if (!this.closed) this._openSerial(); }, 2000);
    };
    let port;
    try {
      port = await this.openSerial(this.path, this.baud);
    } catch (e) {
      this.openFail = e.message; // si vede nello stato della camera: niente avviso a ogni tentativo
      retry();
      return;
    }
    if (this.closed) { port.close(() => {}); return; }
    this.openFail = '';
    this.socket = port;
    this.tcpBuffer = Buffer.alloc(0);
    port.on('data', (d) => {
      this.tcpBuffer = Buffer.concat([this.tcpBuffer, d]);
      const { messages, rest } = splitMessages(this.tcpBuffer);
      this.tcpBuffer = Buffer.from(rest.subarray(-32)); // disturbi senza fine messaggio: non si accumulano
      for (const m of messages) {
        // byte spuri prima della risposta (accensione, cavo appena inserito)
        const i = m.findIndex((b) => b === this.replyHeader);
        if (i >= 0) this._onMessage(m.subarray(i));
      }
    });
    port.on('error', (e) => this.emit('error', e));
    port.on('close', () => {
      const was = this.connected;
      this.connected = false;
      if (this.socket === port) this.socket = null;
      if (was && !this.closed) { this.openFail = t('serial.lost', { port: this.path }); this.emit('disconnected'); }
      retry();
    });
    this.connected = true;
    // la camera butta un comando rimasto a metà e svuota la coda (IF_Clear)
    port.write(Buffer.from([0xff, this.header, 0x01, 0x00, 0x01, 0xff]));
    this.emit('connected');
  }

  close() {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    if (this.pending) {
      this.pending.reject(new Error(t('net.closed')));
      this.pending = null;
    }
    if (this.pendingAck) {
      this.pendingAck.reject(new Error(t('net.closed')));
      this.pendingAck = null;
    }
    if (this.socket) {
      try {
        if (this.mode === 'tcp') this.socket.destroy();
        else if (this.mode === 'serial') this.socket.close(() => {});
        else this.socket.close();
      } catch (_) { /* ignora */ }
    }
    this.socket = null;
    this.connected = false;
  }

  _sonyReset() {
    // Control command RESET: azzera il numero di sequenza lato camera
    const pkt = Buffer.from([0x02, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0x01]);
    this.seq = 0;
    this._rawSend(pkt);
  }

  _wrap(payload, type) {
    if (this.mode !== 'sony') return payload;
    const h = Buffer.alloc(8);
    h.writeUInt16BE(type, 0);
    h.writeUInt16BE(payload.length, 2);
    h.writeUInt32BE(this.seq >>> 0, 4);
    this.seq = (this.seq + 1) >>> 0;
    return Buffer.concat([h, payload]);
  }

  _rawSend(buf) {
    if (!this.socket) return;
    if (this.stream) {
      if (this.connected) this.socket.write(buf);
    } else {
      this.socket.send(buf, this.port, this.host, (err) => { if (err) this.emit('error', err); });
    }
  }

  // body: array di byte SENZA header (0x8x) e SENZA terminatore 0xFF
  send(body) {
    const payload = Buffer.from([this.header, ...body, 0xff]);
    this.emit('tx', payload, false);
    this._rawSend(this._wrap(payload, 0x0100));
  }

  // Invia un comando e resta in ascolto per un breve intervallo: se la camera risponde con
  // un errore (es. 0x03 "buffer pieno", perché ha solo 2 socket di esecuzione occupati)
  // la promessa viene rifiutata e il chiamante può ritentare. Non si abbinano gli ACK ai
  // comandi (un ACK in ritardo di un comando precedente li confonderebbe): conta solo
  // l'assenza di errori nella finestra.
  sendChecked(body, windowMs = 100) {
    const run = () => new Promise((resolve, reject) => {
      if (this.stream && !this.connected) {
        reject(new Error(this.openFail || t('net.notConnected')));
        return;
      }
      const timer = setTimeout(() => {
        if (this.pendingAck && this.pendingAck.timer === timer) this.pendingAck = null;
        resolve(true);
      }, windowMs);
      this.pendingAck = {
        timer,
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      this.send(body);
    });
    const p = this.ackChain.then(run, run);
    this.ackChain = p.catch(() => {});
    return p;
  }

  // quiet: domanda di servizio (controllo del collegamento, letture durante un richiamo) che non va
  // nel registro comandi, per non riempirlo
  // accept(m): riconosce la forma della risposta. Le risposte VISCA non dicono a quale domanda si
  // riferiscono: senza controllo una risposta in ritardo viene presa per quella della domanda dopo e
  // da lì in poi slittano tutte di una (salvataggi e controlli del richiamo che falliscono a caso).
  inquire(body, timeoutMs = 900, quiet = false, accept = null) {
    const ask = () => new Promise((resolve, reject) => {
      if (this.stream && !this.connected) {
        reject(new Error(this.openFail || t('net.notConnected')));
        return;
      }
      const timer = setTimeout(() => {
        if (this.pending && this.pending.timer === timer) this.pending = null;
        this._expectLate();
        reject(new Error(t('net.noReply')));
      }, timeoutMs);
      this.pending = {
        timer,
        quiet,
        accept,
        resolve: (m) => { clearTimeout(timer); resolve(m); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      const payload = Buffer.from([this.header, ...body, 0xff]);
      this.emit('tx', payload, quiet);
      this._rawSend(this._wrap(payload, 0x0110));
    });
    // dopo una domanda scaduta si aspetta un attimo la risposta in ritardo, che così va persa
    const run = async () => { if (this.late) await this.late.promise; return ask(); };
    // le inquiry vengono serializzate per abbinare con certezza le risposte
    const p = this.inquiryChain.then(run, run);
    this.inquiryChain = p.catch(() => {});
    return p;
  }

  _expectLate(ms = 250) {
    if (this.late) return;
    const late = {};
    late.promise = new Promise((r) => {
      late.done = () => { clearTimeout(late.timer); if (this.late === late) this.late = null; r(); };
    });
    late.timer = setTimeout(late.done, ms);
    this.late = late;
  }

  _onData(msg) {
    let data = msg;
    if (this.mode === 'sony') {
      if (msg.length < 8) return;
      const type = msg.readUInt16BE(0);
      if (type === 0x0201) return; // risposta a control command (reset)
      data = msg.subarray(8);
    }
    const { messages } = splitMessages(data);
    for (const m of messages) this._onMessage(m);
  }

  _onMessage(m) {
    const kind0 = m.length >= 3 ? m[1] & 0xf0 : 0;
    // risposta a una domanda di servizio: fuori dal registro
    const quiet = !!(this.pending && this.pending.quiet && ((kind0 === 0x50 && m.length > 3) || kind0 === 0x60));
    this.emit('rx', m, quiet);
    if (m.length < 3) return;
    const kind = m[1] & 0xf0;
    if (kind === 0x40) return; // ACK
    if (kind === 0x50) {
      // Completion. Le risposte alle inquiry hanno dati (len > 3).
      if (m.length > 3 && !this.pending && this.late) { this.late.done(); return; }
      if (m.length > 3 && this.pending) {
        const p = this.pending;
        if (p.accept && !p.accept(m)) return; // risposta a un'altra domanda: si continua ad aspettare
        this.pending = null;
        p.resolve(m);
      }
      return;
    }
    if (kind === 0x60) {
      const code = m[2];
      const socketNo = m[1] & 0x0f;
      const err = new Error(t('visca.error', { detail: ERROR_KEYS[code] ? t(ERROR_KEYS[code]) : t('visca.code', { code: code.toString(16) }) }));
      err.code = code;
      // "buffer pieno" e "non eseguibile" riguardano i comandi; gli altri errori sul
      // socket 0 sono delle inquiry
      if (this.pendingAck && (code === 0x03 || code === 0x41 || !this.pending)) {
        const a = this.pendingAck;
        this.pendingAck = null;
        a.reject(err);
      } else if (this.pending && socketNo === 0 && code !== 0x03) {
        const p = this.pending;
        this.pending = null;
        p.reject(err);
      } else {
        this.emit('visca-error', err);
      }
    }
  }
}

// ---------------------------------------------------------------------------

const PAN_MAX = 0x18;
const TILT_MAX = 0x14;

// Comando ad anello chiuso (1.5.7): richiamo, passo fine e taratura leggono la posizione e
// controllano che la camera ci sia arrivata davvero. Tempi e tolleranze predefiniti (senza taratura):
const DEF = {
  pollMs: 120, // ogni quanto si rilegge la posizione mentre la testa va
  readTimeoutMs: 700, // risposta a una domanda di posizione durante l'attesa
  startGraceMs: 700, // dopo un comando la testa può metterci un po' a partire: prima non si rimanda
  stableReads: 3, // tre letture uguali di fila = la testa è ferma
  groupTimeoutMs: 25000, // tempo massimo per un gruppo (zoom oppure pan/tilt)
  maxResend: 3, // quante volte si rimanda un gruppo se la camera si ferma altrove (o non parte)
  rounds: 2, // controlli finali: se un asse si è spostato dopo, si rimanda solo quello
  tol: { pan: 4, tilt: 4, zoom: 32 }, // unità VISCA (pan/tilt ~0,3°; zoom 0,2% della corsa)
  stepStart: 2, // passo fine: si parte da 2 unità…
  stepMax: 256, // …e si raddoppia fino a 256 se la camera non si muove
  stepWaitMs: 900, // passo fine: quanto si aspetta che la camera si sposti
  pulseMs: 150, // passo fine senza lettura della posizione: impulso a velocità Lento
  approachOver: 24, // arrivo dallo stesso verso: di quanto si passa oltre (~1,5°) se serve
  stillMs: 3000, // salvataggio: tempo massimo per vedere la testa ferma
};

// forma delle risposte: 90 50 … FF
const isPT = (m) => m.length >= 10;
const isWord = (m) => m.length === 7; // zoom, fuoco (4 nibble)
const isFlag = (m) => m.length === 4; // accensione, modo del fuoco

const sgn = (raw, digits) => { const full = 16 ** digits; return raw >= full / 2 ? raw - full : raw; };
const rawOf = (v, digits) => { const full = 16 ** digits; return ((Math.round(v) % full) + full) % full; };

class ViscaCamera extends EventEmitter {
  // opts: { host, port, mode, address, invertPan, invertTilt, profile, getSpeeds, timing }
  constructor(opts) {
    super();
    this.opts = opts;
    this.kind = 'visca';
    this.tm = { ...DEF, ...(opts.timing || {}) };
    this.profile = opts.profile || null;
    this.t = new ViscaTransport({
      host: opts.host,
      port: opts.port,
      mode: opts.mode,
      address: opts.address || 1,
      path: opts.path,
      baud: opts.baud,
      ...(opts.openSerial ? { openSerial: opts.openSerial } : {}),
    });
    this.lastDrive = null;
    this.lastZoom = null;
    this.lastFocus = null;
    this.state = 'disconnected';
    this.healthTimer = null;
    this.failCount = 0;
    this.gen = 0; // cambia con STOP, Home, comandi manuali e richiami: un passo o un richiamo in corso si ferma
    this.minInc = {}; // passo fine da usare, per asse
    this.goodInc = {}; // passo che ha mosso davvero la camera (già comunicato al profilo)
    this.stepQueue = null;
    this.stepGrewLogged = false;
    this.lastDir = { pan: 0, tilt: 0 }; // verso dell'ultimo movimento (+1/−1), salvato con l'inquadratura
    this.t.on('error', (e) => this.emit('log', t('net.error', { error: e.message })));
    this.t.on('visca-error', (e) => this.emit('log', e.message));
    this.t.on('disconnected', () => this._setState('disconnected', this.t.openFail || t('net.lostRetry')));
    this.t.on('connected', () => {
      // dopo una (ri)connessione TCP: i comandi inviati durante l'interruzione sono
      // andati persi, quindi si manda uno stop per non lasciare la testa in movimento
      this.stopAll();
      this._health();
    });
    // registro comandi: tutto quello che parte e arriva, tranne le domande di servizio
    this.t.on('tx', (p, quiet) => { if (!quiet) this.emit('trace', '→', hex(p)); });
    this.t.on('rx', (m, quiet) => { if (!quiet) this.emit('trace', '←', hex(m)); });
  }

  setProfile(p) { this.profile = p || null; this.minInc = {}; this.goodInc = {}; this.seqOnly = false; }

  // la camera risponde? (per distinguere «non dice la posizione» da «non è raggiungibile»)
  async alive() {
    try { await this.t.inquire([0x09, 0x04, 0x00], 1200, true, isFlag); return true; } catch (_) { return false; }
  }

  _setState(state, detail = '') {
    if (state === this.state && detail === this.detail) return;
    this.state = state;
    this.detail = detail;
    this.emit('status', { state, detail });
  }

  async connect() {
    this._setState('connecting', this.opts.mode === 'serial' ? this.opts.path : `${this.opts.host}:${this.opts.port}`);
    await this.t.open();
    this._health();
    this.healthTimer = setInterval(() => this._health(), 3000);
  }

  async _health() {
    try {
      await this.t.inquire([0x09, 0x04, 0x00], 1200, true, isFlag); // power inquiry
      this.failCount = 0;
      this._setState('connected', '');
    } catch (e) {
      this.failCount++;
      // Sony: camera riavviata o numerazione dei pacchetti persa, i comandi verrebbero tutti rifiutati
      if (this.opts.mode === 'sony' && this.failCount % 2 === 0 && this.t.socket) this.t._sonyReset();
      if (this.failCount >= 2 || this.state !== 'connected') {
        this._setState('error', e.message);
      }
    }
  }

  // Restituisce una promessa: il socket si chiude solo dopo che gli stop sono partiti
  disconnect() {
    clearInterval(this.healthTimer);
    this.t.removeAllListeners('connected');
    try { this.stopAll(); } catch (_) { /* ignora */ }
    this._setState('disconnected', '');
    return new Promise((resolve) => {
      setTimeout(() => { this.t.close(); resolve(); }, 250);
    });
  }

  _ensureLink() {
    if (this.t.stream && !this.t.connected) throw new Error(this.t.openFail || t('net.notConnected'));
  }

  // comando controllato; se la camera è occupata (buffer pieno) si ritenta per ~3 s
  // (max41: «non eseguibile» può voler dire «funzione che non ho», come il fuoco su molte camere)
  async _cmd(body, { retries = 25, delay = 120, cancelled = null, max41 = retries } = {}) {
    for (let i = 0; ; i++) {
      if (cancelled && cancelled()) throw cancelledError();
      try {
        await this.t.sendChecked(body);
        return true;
      } catch (e) {
        if ((e.code === 0x03 && i < retries) || (e.code === 0x41 && i < max41)) {
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        throw e;
      }
    }
  }

  // velocità di Lento e Veloce in uso (regolazione a mano, taratura o valori prudenti)
  _speeds() {
    const s = typeof this.opts.getSpeeds === 'function' ? this.opts.getSpeeds() : null;
    return s || { move: { slow: MOTION.DEFAULTS.visca.moveSlow, fast: MOTION.DEFAULTS.visca.moveFast } };
  }

  // x, y in [-1, 1]. x>0 = destra, y>0 = su.
  move(x, y) {
    if (x || y) this.gen += 1; // un comando manuale ferma un passo o un richiamo in corso
    const inv = this.opts;
    if (inv.invertPan) x = -x;
    if (inv.invertTilt) y = -y;
    // anche una deviazione minima del joystick deve muovere la testa alla velocità 1
    const ps = Math.abs(x) < 0.001 ? 0 : clamp(Math.round(Math.abs(x) * PAN_MAX), 1, PAN_MAX);
    const ts = Math.abs(y) < 0.001 ? 0 : clamp(Math.round(Math.abs(y) * TILT_MAX), 1, TILT_MAX);
    const panDir = ps === 0 ? 0x03 : (x < 0 ? 0x01 : 0x02);
    const tiltDir = ts === 0 ? 0x03 : (y > 0 ? 0x01 : 0x02);
    const body = [0x01, 0x06, 0x01, Math.max(ps, 1), Math.max(ts, 1), panDir, tiltDir];
    if (ps) this.lastDir.pan = x > 0 ? 1 : -1;
    if (ts) this.lastDir.tilt = y > 0 ? 1 : -1;
    const key = body.join(',');
    if (key === this.lastDrive) return;
    this.lastDrive = key;
    this.t.send(body);
    this._resendStop(body);
  }

  // Su UDP un pacchetto perso farebbe continuare il movimento (stop) o lascerebbe ferma la testa con
  // la freccia premuta (partenza): si ripete una volta.
  _resendStop(body) {
    if (this.t.stream) return; // TCP e seriale non perdono pacchetti
    setTimeout(() => {
      if (this.lastDrive === body.join(',')) this.t.send(body);
    }, 90);
  }

  // z in [-1, 1]: >0 tele (zoom in), <0 wide. Velocità VISCA dello zoom 0–7 = |z| × 7.
  zoom(z) {
    if (z) this.gen += 1;
    const p = clamp(Math.round(Math.abs(z) * 7), 0, 7);
    let body;
    if (Math.abs(z) < 0.01) body = [0x01, 0x04, 0x07, 0x00];
    else body = [0x01, 0x04, 0x07, (z > 0 ? 0x20 : 0x30) | p];
    const key = body.join(',');
    if (key === this.lastZoom) return;
    this.lastZoom = key;
    this.t.send(body);
    this._resend(body, () => this.lastZoom === key);
  }

  // f in [-1, 1]: >0 lontano (far), <0 vicino (near)
  focus(f) {
    const p = clamp(Math.round(Math.abs(f) * 7), 0, 7);
    let body;
    if (Math.abs(f) < 0.01) body = [0x01, 0x04, 0x08, 0x00];
    else body = [0x01, 0x04, 0x08, (f > 0 ? 0x20 : 0x30) | p];
    const key = body.join(',');
    if (key === this.lastFocus) return;
    this.lastFocus = key;
    this.t.send(body);
    if (body[3] === 0x00) this._resend(body, () => this.lastFocus === key);
  }

  _resend(body, stillValid) {
    if (this.t.stream) return; // TCP e seriale non perdono pacchetti
    setTimeout(() => { if (stillValid()) this.t.send(body); }, 90);
  }

  setFocusAuto(on) {
    this.t.send([0x01, 0x04, 0x38, on ? 0x02 : 0x03]);
  }

  focusOnePush() {
    this.t.send([0x01, 0x04, 0x18, 0x01]);
  }

  home() {
    this.gen += 1;
    this.lastDrive = null;
    this.t.send([0x01, 0x06, 0x04]);
  }

  stopAll() {
    this.gen += 1; // ferma anche un passo fine o un richiamo in corso
    clearTimeout(this.pulseTimer);
    this.lastDrive = null;
    this.lastZoom = null;
    this.lastFocus = null;
    this.move(0, 0);
    this.zoom(0);
    this.focus(0);
  }

  // ---- letture della posizione ---------------------------------------------

  // pan e tilt con il segno (complemento a due), nelle unità della camera
  async readPT(quiet = true) {
    const pt = await this.t.inquire([0x09, 0x06, 0x12], quiet ? this.tm.readTimeoutMs : 900, quiet, isPT);
    const data = pt.subarray(2, pt.length - 1);
    if (data.length !== 8 && data.length !== 9) throw new Error(t('visca.badPosition', { reply: hex(pt) }));
    const digits = data.length - 4;
    return { pan: sgn(fromNibbles(data.subarray(0, digits)), digits), tilt: sgn(fromNibbles(data.subarray(digits)), 4), digits };
  }

  async readZoom(quiet = true) {
    const zr = await this.t.inquire([0x09, 0x04, 0x47], quiet ? this.tm.readTimeoutMs : 900, quiet, isWord);
    if (zr.length !== 7) throw new Error(t('visca.badZoom', { reply: hex(zr) }));
    return fromNibbles(zr.subarray(2, 6));
  }

  // Salvataggio: si aspetta che la testa sia ferma (due letture uguali di fila) e si leggono TUTTI
  // gli assi; se manca qualcosa si dà errore invece di salvare un'inquadratura a metà.
  async getPosition() {
    let prev = null;
    const end = Date.now() + this.tm.stillMs;
    let p;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      p = await this._getPositionOnce();
      if (prev && p.pan.raw === prev.pan.raw && p.tilt.raw === prev.tilt.raw && p.zoom === prev.zoom) break;
      if (Date.now() > end) throw Object.assign(new Error(t('save.notStill')), { code: 'NOTSTILL' });
      prev = p;
      // eslint-disable-next-line no-await-in-loop
      await sleep(this.tm.pollMs);
    }
    // verso dell'ultimo movimento: al richiamo si arriva da lì (stesso gioco meccanico del salvataggio)
    p.approach = { pan: this.lastDir.pan || 1, tilt: this.lastDir.tilt || 1 };
    return p;
  }

  // Modalità sviluppo: una lettura così com'è, senza aspettare la testa ferma e senza scriverla
  // nel registro comandi (una lettura continua lo riempirebbe). pan e tilt con il segno.
  async readRaw() {
    const pt = await this.readPT(true);
    const zoom = await this.readZoom(true);
    return { kind: 'visca', pan: pt.pan, tilt: pt.tilt, zoom, digits: pt.digits };
  }

  async _getPositionOnce() {
    const pt = await this.t.inquire([0x09, 0x06, 0x12], 900, false, isPT);
    // risposta: y0 50 [pan: 4 o 5 nibble] [tilt: 4 nibble] FF
    const data = pt.subarray(2, pt.length - 1);
    if (data.length !== 8 && data.length !== 9) {
      throw new Error(t('visca.badPosition', { reply: hex(pt) }));
    }
    const panDigits = data.length - 4;
    const pan = { raw: fromNibbles(data.subarray(0, panDigits)), digits: panDigits };
    const tilt = { raw: fromNibbles(data.subarray(panDigits)), digits: 4 };

    const zr = await this.t.inquire([0x09, 0x04, 0x47], 900, false, isWord);
    if (zr.length !== 7) throw new Error(t('visca.badZoom', { reply: hex(zr) }));
    const zoom = fromNibbles(zr.subarray(2, 6));

    let focusAuto = true;
    let focus = null;
    try {
      const fm = await this.t.inquire([0x09, 0x04, 0x38], 900, false, isFlag);
      focusAuto = fm[2] !== 0x03;
      if (!focusAuto) {
        const fp = await this.t.inquire([0x09, 0x04, 0x48], 900, false, isWord);
        if (fp.length === 7) focus = fromNibbles(fp.subarray(2, 6));
      }
    } catch (_) {
      // alcune camere non rispondono alle inquiry di fuoco: si tiene l'autofocus
    }
    return { kind: 'visca', pan, tilt, zoom, focusAuto, focus };
  }

  // ---- comandi grezzi (taratura) --------------------------------------------

  driveRaw(ps, ts, panDir, tiltDir) {
    this.lastDrive = null;
    this.t.send([0x01, 0x06, 0x01, clamp(ps | 0, 1, PAN_MAX), clamp(ts | 0, 1, TILT_MAX), panDir, tiltDir]);
  }

  zoomRaw(dir, p) {
    this.lastZoom = null;
    this.t.send([0x01, 0x04, 0x07, dir === 0 ? 0x00 : ((dir > 0 ? 0x20 : 0x30) | clamp(p | 0, 0, 7))]);
  }

  _ptBody(pan, tilt, digits, ps, ts) {
    // Sony (BRC/SRG): nei movimenti assoluti una sola velocità e il secondo byte a 00, dal loro elenco comandi
    return [0x01, 0x06, 0x02, clamp(ps | 0, 1, PAN_MAX), this.oneSpeed ? 0 : clamp(ts | 0, 1, TILT_MAX),
      ...toNibbles(rawOf(pan, digits), digits), ...toNibbles(rawOf(tilt, 4), 4)];
  }

  _zoomBody(z) { return [0x01, 0x04, 0x47, ...toNibbles(clamp(Math.round(z), 0, 0xffff), 4)]; }

  // Pan/tilt con arrivo dallo stesso verso: se l'ultimo tratto andrebbe nel verso opposto a quello
  // del salvataggio (o è troppo corto per riprendere il gioco), prima si va un po' oltre dall'altra
  // parte e poi sul punto. Così il punto d'arrivo non dipende da dove parte la camera.
  // withZoom: lo zoom parte insieme (l'ultimo tratto lo controlla, e lo rimanda se manca).
  async _goPT(tgt, cur, check, withZoom = false) {
    const groups = withZoom ? ['pt', 'zoom'] : ['pt'];
    const ap = tgt.noApproach ? null : this._approach();
    if (ap && cur) {
      const pre = { ...tgt };
      let need = false;
      for (const k of ['pan', 'tilt']) {
        const dir = (tgt.approach && tgt.approach[k]) || 1;
        if (!ap[k] || Math.abs(tgt[k] - cur[k]) <= this._tol(k)) continue; // asse già lì: non si tocca
        if ((tgt[k] - cur[k]) * dir < ap[k]) { pre[k] = tgt[k] - dir * ap[k]; need = true; }
      }
      if (need) {
        this.emit('trace', 'i', t('visca.approach', { pan: pre.pan, tilt: pre.tilt }));
        await this._goGroup(groups, pre, check, { loose: true });
      }
    }
    const r = await this._goGroup(groups, tgt, check);
    for (const k of ['pan', 'tilt']) {
      if (ap) this.lastDir[k] = (tgt.approach && tgt.approach[k]) || 1;
      else if (cur && tgt[k] !== cur[k]) this.lastDir[k] = Math.sign(tgt[k] - cur[k]);
    }
    return r;
  }

  absPT(pan, tilt, digits, ps, ts, cancelled) { return this._cmd(this._ptBody(pan, tilt, digits, ps, ts), { cancelled }); }

  absZoom(z, cancelled) { return this._cmd(this._zoomBody(z), { cancelled }); }

  // Arrivo dallo stesso verso (contro il gioco meccanico della testa): attivo salvo che sia spento
  // nelle Impostazioni. «auto» (1.6.0): solo sugli assi dove la taratura ha misurato gioco, perché il
  // passaggio oltre il punto si vede in onda. over = di quanto si passa oltre quando serve.
  _approach() {
    const a = typeof this.opts.getApproach === 'function' ? this.opts.getApproach() : null;
    if (a && a.on === false) return null;
    const b = (this.profile && this.profile.backlash) || {};
    if (a && a.on === 'auto') {
      const out = {};
      for (const k of ['pan', 'tilt']) if (b[k]) out[k] = Math.max(this.tm.approachOver, 2 * b[k]);
      return Object.keys(out).length ? out : null;
    }
    const over = (k) => Math.max(this.tm.approachOver, 2 * (b[k] || 0));
    return { pan: over('pan'), tilt: over('tilt') };
  }

  _tol(k) {
    const p = this.profile && this.profile.tol;
    return (p && p[k]) || this.tm.tol[k];
  }

  // ---- arrivo verificato ------------------------------------------------------

  async _read(axes) {
    const out = {};
    if (axes.includes('pan') || axes.includes('tilt')) Object.assign(out, await this.readPT(true));
    if (axes.includes('zoom')) out.zoom = await this.readZoom(true);
    return out;
  }

  // Porta un gruppo di assi (['pt'], ['zoom'] o tutti e due) sul bersaglio e aspetta che la testa
  // sia FERMA. Se si ferma altrove (comando scartato mentre si muoveva, o non partito) lo rimanda.
  // tgt: { pan, tilt, zoom, digits, ps, ts }. Ritorna { ok, ms, resent, at }.
  async _goGroup(groups, tgt, check, { loose = false } = {}) {
    const axes = groups.flatMap((g) => (g === 'pt' ? ['pan', 'tilt'] : ['zoom']));
    const off = (r, k) => r[k] - tgt[k];
    const within = (r, k) => Math.abs(off(r, k)) <= this._tol(k) * (loose ? 4 : 1);
    const body = (g) => (g === 'pt' ? this._ptBody(tgt.pan, tgt.tilt, tgt.digits, tgt.ps, tgt.ts) : this._zoomBody(tgt.zoom));
    const t0 = Date.now();
    let r0 = null;
    try { r0 = await this._read(axes); } catch (_) { r0 = null; }
    check();
    // già sul punto (per esempio lo zoom non cambia): niente comando
    if (r0 && axes.every((k) => within(r0, k))) return { ok: true, ms: 0, resent: 0, at: r0, skipped: true };
    const send = async (gs) => {
      for (const g of gs) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await this._cmd(body(g), { cancelled: check.cancelled });
        } catch (e) {
          // errore di sintassi: camera che vuole una velocità sola (Sony). Si riprova così e si ricorda
          if (e.code !== 0x02 || g !== 'pt' || this.oneSpeed) throw e;
          this.oneSpeed = true;
          // eslint-disable-next-line no-await-in-loop
          await this._cmd(body(g), { cancelled: check.cancelled });
        }
      }
    };
    // solo i gruppi che mancano: uno zoom rimandato uguale farebbe rimettere a fuoco la camera
    await send(r0 ? groups.filter((g) => (g === 'pt' ? !within(r0, 'pan') || !within(r0, 'tilt') : !within(r0, 'zoom'))) : groups);
    let sentAt = Date.now();
    const deadline = t0 + this.tm.groupTimeoutMs;
    let resent = 0;
    let prev = null;
    let same = 0;
    let fails = 0;
    let last = r0;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(this.tm.pollMs);
      check();
      let r;
      try {
        // eslint-disable-next-line no-await-in-loop
        r = await this._read(axes);
      } catch (_) {
        fails += 1;
        // alcune camere non rispondono mentre si muovono: si continua ad aspettare
        if (Date.now() > deadline) return { ok: false, ms: Date.now() - t0, resent, at: last, unknown: true };
        continue;
      }
      check();
      last = r;
      fails = 0;
      if (prev && axes.every((k) => r[k] === prev[k])) same += 1; else same = 0;
      prev = r;
      const inside = axes.every((k) => within(r, k));
      if (inside && same >= 1) return { ok: true, ms: Date.now() - t0, resent, at: r };
      if (Date.now() > deadline) return { ok: false, ms: Date.now() - t0, resent, at: r, timeout: true };
      // ferma lontano dal punto: si rimanda solo il gruppo che manca
      if (!inside && same >= this.tm.stableReads - 1 && Date.now() - sentAt >= this.tm.startGraceMs) {
        if (resent >= this.tm.maxResend) return { ok: false, ms: Date.now() - t0, resent, at: r };
        resent += 1;
        const miss = groups.filter((g) => (g === 'pt' ? !within(r, 'pan') || !within(r, 'tilt') : !within(r, 'zoom')));
        // due gruppi insieme e uno solo è arrivato: la camera scarta (o interrompe) i comandi mentre si
        // muove. Da qui in poi un gruppo alla volta, e lo si ricorda nel profilo
        if (groups.length > 1 && miss.length === 1 && !this.seqOnly) {
          this.seqOnly = true;
          this.emit('trace', 'i', t('visca.seqLearned'));
          this.emit('learn', { recall: { order: 'seq' } });
        }
        this.emit('trace', 'i', t('visca.resend', { what: miss.map((g) => t(`visca.what.${g === 'pt' ? 'move' : 'zoom'}`)).join(' + ') }));
        // eslint-disable-next-line no-await-in-loop
        await send(miss);
        sentAt = Date.now();
        same = 0;
        prev = null;
      }
    }
  }

  // Zoom e movimento insieme (1.6.0): un solo movimento fluido invece di due tratti. Si prova con ogni
  // camera; se una scarta il secondo comando ci se ne accorge dalla posizione, si rimanda e da lì si va
  // un gruppo alla volta. L'impostazione recallTogether ('on' | 'off') forza l'una o l'altra cosa.
  _together() {
    const w = typeof this.opts.getTogether === 'function' ? this.opts.getTogether() : 'auto';
    if (w === 'on') return true;
    if (w === 'off') return false;
    const p = this.profile;
    const order = (p && p.recall && p.recall.order) || 'auto';
    if (order === 'parallel') return true;
    if (order !== 'auto' || this.seqOnly) return false;
    return !(p && p.summary); // tarata con le versioni prima della 1.6: «auto» voleva dire «non le accetta»
  }

  // Pan e tilt arrivano più o meno insieme (movimento in diagonale, non a L): si rallenta l'asse che ha
  // meno strada. Con prudenza (mai sotto metà): la scala delle velocità cambia da camera a camera.
  static syncSpeeds(ps, ts, dPan, dTilt) {
    const a = Math.abs(dPan) / ps;
    const b = Math.abs(dTilt) / ts;
    if (!a || !b) return { ps, ts };
    const f = Math.max(0.5, Math.sqrt(Math.min(a, b) / Math.max(a, b)));
    return a < b ? { ps: Math.max(1, Math.round(ps * f)), ts } : { ps, ts: Math.max(1, Math.round(ts * f)) };
  }

  // Ordine quando si va un gruppo alla volta: se l'inquadratura è più larga prima si allarga e poi
  // ci si sposta, se è più stretta prima ci si sposta e poi si stringe, come farebbe un operatore.
  // Un gruppo alla volta perché molte camere economiche scartano un comando mentre la testa si muove
  // (o interrompono il movimento in corso).
  _recallOrder(cur, tgt) {
    const order = (this.profile && this.profile.recall && this.profile.recall.order) || 'auto';
    if (this._together()) return [['pt', 'zoom']];
    if (order === 'zoomFirst') return [['zoom'], ['pt']];
    if (order === 'moveFirst') return [['pt'], ['zoom']];
    return cur && tgt.zoom < cur.zoom ? [['zoom'], ['pt']] : [['pt'], ['zoom']];
  }

  // speed01 in (0, 1]. Ritorna { verified, misses: [{ axis, off }] }: misses non vuoto = la camera
  // non è arrivata esatta (lo dice il centro operativo con un avviso).
  async gotoPosition(pos, speed01 = 1, cancelled = null) {
    if (!pos || pos.kind !== 'visca') throw new Error(t('visca.incompatible'));
    this._ensureLink();
    this.gen += 1;
    const gen = this.gen;
    clearTimeout(this.pulseTimer);
    this.lastDrive = null;
    this.lastZoom = null;
    this.lastFocus = null;
    const isCancelled = () => this.gen !== gen || !!(cancelled && cancelled());
    const check = () => { if (isCancelled()) throw cancelledError(); };
    check.cancelled = isCancelled;
    const ps = clamp(Math.round(speed01 * PAN_MAX), 1, PAN_MAX);
    const ts = clamp(Math.round(speed01 * TILT_MAX), 1, TILT_MAX);
    const manual = pos.focusAuto === false && pos.focus != null;
    const soft = async (what, body) => {
      try {
        await this._cmd(body, { cancelled: isCancelled, max41: 4 });
      } catch (e) {
        if (e.code === 'CANCELLED') throw e;
        this.emit('log', t('visca.recall', { what: t(`visca.what.${what}`), error: e.message }));
      }
    };
    if (!pos.pan || !pos.tilt || typeof pos.pan.raw !== 'number' || typeof pos.tilt.raw !== 'number') throw new Error(t('save.partialRecall', { axes: 'pan/tilt' }));
    const hasZoom = typeof pos.zoom === 'number';
    const tgt = {
      pan: sgn(pos.pan.raw, pos.pan.digits), tilt: sgn(pos.tilt.raw, pos.tilt.digits || 4), zoom: hasZoom ? pos.zoom : null, digits: pos.pan.digits, ps, ts,
      approach: pos.approach || null,
      noApproach: !!pos.noApproach, // «Centra con un clic»: spostamenti piccoli, diretti
    };
    let cur = null;
    try { cur = await this._read(['pan', 'tilt', 'zoom']); } catch (_) { cur = null; }
    check();
    if (!cur || cur.digits !== tgt.digits) {
      // la camera non dice dove si trova: comandi in sequenza senza verifica (come fino alla 1.5.6)
      this.emit('trace', 'i', t('visca.blind'));
      await this._cmd(this._ptBody(tgt.pan, tgt.tilt, tgt.digits, ps, ts), { cancelled: isCancelled });
      await soft('focusMode', [0x01, 0x04, 0x38, manual ? 0x03 : 0x02]);
      if (hasZoom) await soft('zoom', this._zoomBody(tgt.zoom));
      if (manual) await soft('focus', [0x01, 0x04, 0x48, ...toNibbles(pos.focus, 4)]);
      return { verified: false, misses: [] };
    }
    const t0 = Date.now();
    if (!hasZoom) tgt.zoom = cur.zoom; // inquadratura senza zoom (vecchia o incompleta): lo zoom resta com'è
    Object.assign(tgt, ViscaCamera.syncSpeeds(ps, ts, tgt.pan - cur.pan, tgt.tilt - cur.tilt));
    const plan = this._recallOrder(cur, tgt);
    const steps = [];
    for (const groups of plan) {
      let r;
      if (groups[0] === 'pt') {
        // eslint-disable-next-line no-await-in-loop
        r = await this._goPT(tgt, cur, check, groups.length > 1);
      } else {
        // eslint-disable-next-line no-await-in-loop
        r = await this._goGroup(groups, tgt, check);
      }
      steps.push(`${groups.join('+')} ${r.skipped ? '=' : `${(r.ms / 1000).toFixed(1)} s`}${r.resent ? ` ×${r.resent + 1}` : ''}`);
    }
    // fuoco alla fine, a testa ferma; il modo si manda solo se è diverso (altrimenti la camera
    // ricomincia a cercare il fuoco a ogni richiamo)
    let mode = null;
    try { mode = (await this.t.inquire([0x09, 0x04, 0x38], this.tm.readTimeoutMs, true, isFlag))[2]; } catch (_) { mode = null; }
    check();
    if (mode !== (manual ? 0x03 : 0x02)) await soft('focusMode', [0x01, 0x04, 0x38, manual ? 0x03 : 0x02]);
    if (manual) await soft('focus', [0x01, 0x04, 0x48, ...toNibbles(pos.focus, 4)]);
    // controllo finale: un comando successivo può aver spostato un asse già arrivato
    let misses = [];
    let last = null;
    for (let round = 0; round <= this.tm.rounds; round += 1) {
      let r;
      try {
        // eslint-disable-next-line no-await-in-loop
        r = await this._read(['pan', 'tilt', 'zoom']);
      } catch (_) { r = null; }
      check();
      if (!r) break;
      last = r;
      misses = ['pan', 'tilt', 'zoom'].filter((k) => Math.abs(r[k] - tgt[k]) > this._tol(k)).map((k) => ({ axis: k, off: r[k] - tgt[k] }));
      if (!misses.length || round === this.tm.rounds) break;
      const again = [];
      if (misses.some((m) => m.axis === 'zoom')) again.push(['zoom']);
      if (misses.some((m) => m.axis !== 'zoom')) again.push(['pt']);
      for (const g of again) {
        if (g[0] === 'pt') {
          // eslint-disable-next-line no-await-in-loop
          await this._goPT(tgt, r, check);
        } else {
          // eslint-disable-next-line no-await-in-loop
          await this._goGroup(g, tgt, check);
        }
      }
    }
    const detail = misses.length ? misses.map((m) => `${m.axis} ${m.off > 0 ? '+' : ''}${m.off}`).join(', ') : 'ok';
    this.emit('trace', 'i', t('visca.recallDone', { ms: ((Date.now() - t0) / 1000).toFixed(1), steps: steps.join(' → '), detail }));
    this.emit('trace', 'i', t('trace.savedRead', {
      saved: `pan ${tgt.pan} tilt ${tgt.tilt} zoom ${hasZoom ? tgt.zoom : '—'}`,
      read: last ? `pan ${last.pan} tilt ${last.tilt} zoom ${last.zoom}` : '—',
    }));
    return { verified: true, misses };
  }

  // ---- passo fine (clic sulle frecce) ----------------------------------------

  _stepInc(k) {
    if (this.minInc[k]) return this.minInc[k];
    const p = this.profile && this.profile.step;
    return (p && p[k]) || this.tm.stepStart;
  }

  // Un clic: il più piccolo spostamento che muove davvero la testa, verificato rileggendo la posizione.
  // Se la camera non si muove il passo raddoppia (fino a 256 unità) e quello buono si ricorda (anche
  // nel profilo della camera, evento 'learn'). Senza lettura della posizione: impulso a velocità Lento.
  // I clic rapidi vanno in fila; STOP o un altro comando fermano quelli che mancano.
  stepMove(dx, dy) {
    this._ensureLink();
    const g = this.gen;
    const alive = () => this.gen === g;
    const run = (this.stepQueue || Promise.resolve()).then(() => (alive() ? this._stepOnce(dx, dy, alive) : null));
    const q = run.catch(() => {}).then(() => { if (this.stepQueue === q) this.stepQueue = null; });
    this.stepQueue = q;
    return run;
  }

  _pulse(dx, dy) {
    const f = this._speeds().move.slow;
    const ms = (this.profile && this.profile.pulseMs) || this.tm.pulseMs;
    this.move(dx * f, dy * f);
    clearTimeout(this.pulseTimer);
    this.pulseTimer = setTimeout(() => { this.lastDrive = null; this.move(0, 0); }, ms);
  }

  async _stepOnce(dx0, dy0, alive) {
    let cur = null;
    try { cur = await this.readPT(true); } catch (_) { cur = null; }
    if (!alive()) return;
    if (!cur) { this._pulse(dx0, dy0); return; }
    const dx = this.opts.invertPan ? -dx0 : dx0;
    const dy = this.opts.invertTilt ? -dy0 : dy0;
    let axes = [['pan', dx], ['tilt', dy]].filter(([, v]) => v);
    const sp = MOTION.viscaSpeeds(this._speeds().move.slow);
    for (let tries = 0; axes.length; tries += 1) {
      const inc = { pan: this._stepInc('pan'), tilt: this._stepInc('tilt') };
      const to = { pan: cur.pan, tilt: cur.tilt };
      for (const [k, v] of axes) { to[k] = cur[k] + Math.sign(v) * inc[k]; this.lastDir[k] = Math.sign(v); }
      try {
        // eslint-disable-next-line no-await-in-loop
        await this._cmd(this._ptBody(to.pan, to.tilt, cur.digits, sp.pan, sp.tilt), { cancelled: () => !alive() });
      } catch (e) {
        if (e.code === 0x02 && !this.oneSpeed) { this.oneSpeed = true; continue; } // Sony, vedi _ptBody
        if (e.code !== 'CANCELLED') this.emit('log', e.message);
        return;
      }
      // attesa: posizione cambiata e ferma, oppure il tempo massimo
      const start = Date.now();
      let last = null;
      let now = null;
      while (Date.now() - start < this.tm.stepWaitMs) {
        // eslint-disable-next-line no-await-in-loop
        await sleep(this.tm.pollMs);
        if (!alive()) return;
        try {
          // eslint-disable-next-line no-await-in-loop
          now = await this.readPT(true);
        } catch (_) { continue; }
        if (!alive()) return;
        const movedAll = axes.every(([k]) => now[k] !== cur[k]);
        if (last && movedAll && now.pan === last.pan && now.tilt === last.tilt) break;
        last = now;
      }
      if (!now) return;
      const stuck = axes.filter(([k]) => now[k] === cur[k]);
      for (const [k] of axes) {
        if (now[k] !== cur[k] && this.goodInc[k] !== inc[k]) {
          this.minInc[k] = inc[k];
          this.goodInc[k] = inc[k];
          this.emit('learn', { step: { [k]: inc[k] } }); // passo buono: si ricorda nel profilo
        }
      }
      if (!stuck.length) return;
      if (tries >= 7) { this.emit('log', t('visca.stepStuck')); return; }
      for (const [k] of stuck) this.minInc[k] = Math.min(this.tm.stepMax, inc[k] * 2);
      if (!this.stepGrewLogged) {
        this.stepGrewLogged = true;
        this.emit('log', t('visca.stepGrew'));
      }
      axes = stuck;
      cur = now;
    }
  }

  async saveSlot(n) {
    this._ensureLink();
    await this._cmd([0x01, 0x04, 0x3f, 0x01, clamp(n | 0, 0, 254)]);
  }

  async recallSlot(n, cancelled = null) {
    this._ensureLink();
    this.gen += 1;
    this.lastDrive = null;
    this.lastZoom = null;
    this.lastFocus = null;
    await this._cmd([0x01, 0x04, 0x3f, 0x02, clamp(n | 0, 0, 254)], { cancelled });
  }
}

module.exports = {
  ViscaCamera, ViscaTransport, toNibbles, fromNibbles, splitMessages, hex, sgn, rawOf, DEF, cancelledError,
};
