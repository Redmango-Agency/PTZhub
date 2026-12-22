'use strict';
// Driver USB (UVC) per le telecamere collegate al PC con il cavo USB. In prova.
//
// Chromium comanda pan, tilt e zoom di una camera USB solo attraverso un MediaStreamTrack
// (getUserMedia con pan/tilt/zoom, poi applyConstraints). Il track vive in una finestra nascosta
// (uvc-link.js); questo driver ha la stessa interfaccia di quelli VISCA e ONVIF verso l'hub e gli
// manda soltanto valori assoluti.
//
// Le camere USB accettano posizioni assolute: il movimento continuo (joystick, frecce,
// Stream Deck, pannello OBS) si ottiene spostando la posizione a piccoli passi, 25 volte al secondo,
// in base alla velocità. STOP ferma subito gli incrementi. Un comando alla volta verso la camera:
// se è ancora occupata con il precedente si manda solo l'ultimo valore.
//
// Frecce (dalla 1.5.6): un clic = il passo assoluto più piccolo che sposta davvero la camera
// (verificato rileggendo la posizione: se non cambia il passo cresce e il valore buono si ricorda,
// anche nel profilo della camera); «Veloce» = comando a velocità continuo, se la camera lo accetta.
// Lento tenuto (1.5.7): passi minimi ravvicinati e regolari (circa 4 al secondo, dalla velocità di
// Lento), mandati senza aspettare una rilettura ogni volta, così il movimento sembra continuo e non
// a scatti di 0,6 s; se la taratura ha visto che la velocità minima della camera è abbastanza bassa,
// Lento usa quella (movimento del motore, fluido).
//
// Richiamo (1.5.7): un gruppo alla volta (zoom, poi pan/tilt o il contrario: si allarga prima di
// spostarsi e si stringe dopo), arrivo di pan/tilt sempre dallo stesso verso (contro il gioco
// meccanico), controllo finale di tutti gli assi e rinvio di quello fuori tolleranza.
//
// Camere «eco» (1.5.10, misurate sulla Tenveo con la modalità sviluppo): pan e tilt letti via USB sono
// l'ultimo valore ricevuto, non dove si trova la testa (lo zoom invece è vero); un valore uguale
// all'ultimo viene ignorato; un comando sullo stesso asse mentre la testa si muove viene SCARTATO;
// pan e tilt nello stesso istante: il secondo si perde. Un movimento partito non si ferma.
// Quindi (this.echo): un asse per comando, almeno echoGapMs tra due comandi, su ogni asse il comando
// dopo parte solo quando il precedente ha finito (tempo stimato dalla distanza e dalla velocità),
// niente valori ripetuti (spinta), niente «passa oltre e torna», niente comandi a velocità (vanno a
// scatti e non si sa dove lasciano la testa). Lento e Veloce = passi assoluti che non si perdono.
// Il controllo finale del richiamo vale solo per lo zoom. È il comportamento di default per le camere
// USB; la taratura lo spegne se vede che la camera dice davvero dove si trova (profile.usb.echo false).

const { EventEmitter } = require('events');
const { t } = require('../shared/i18n');
const { analyzeCaps, quantize, classifyError } = require('../shared/uvc-caps');
const MOTION = require('../shared/motion');

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TIMING = {
  tickMs: 40, // 25 aggiornamenti al secondo
  ptFullS: 20, // pan/tilt: la corsa più lunga in 20 s alla velocità massima (si centra senza scatti)
  zoomFullS: 5, // zoom: da largo a stretto in 5 s
  focusFullS: 4, // fuoco: tutta la corsa in 4 s
  confirmEveryMs: 300, // richiamo: ogni quanto si controlla che la camera sia arrivata
  confirmMs: 20000, // per quanto al massimo (le camere lente impiegano qualche secondo)
  maxResend: 8, // quante volte si rimanda un asse se la camera si è fermata altrove
  resendGapMs: 600, // tra un rinvio e l'altro (la testa deve avere il tempo di partire)
  relKeepMs: 400, // durante il movimento a velocità si conferma il comando (l'aiuto ferma dopo 1,5 s)
  retryMs: 3000, // camera scollegata o occupata: si riprova ogni 3 s
  resyncAfterMs: 1500, // comando manuale dopo 1,5 s senza comandi nostri: prima si rilegge la posizione vera
  kickGapMs: 250, // richiamo: pausa tra il valore «spinta» (un passo accanto) e quello giusto
  slowMaxV: 0.04, // sotto questa velocità (Lento, Maiusc) la tenuta va a passi minimi
  // slowStepMs: cadenza dei passi di Lento tenuto; se manca si calcola dalla velocità (MOTION.usbStepCadence)
  stillMs: 3000, // salvataggio: tempo massimo per vedere la testa ferma
  stillGapMs: 150, // salvataggio: pausa tra le due letture che devono coincidere
  stepSettleMs: 250, // clic: dopo il passo si aspetta prima di rileggere se la camera si è mossa
  stepGrowMax: 4, // clic: quante volte al massimo il passo raddoppia se la camera non si muove
  stepIncMaxFrac: 0.02, // ... fino al 2% della corsa
  // camere «eco» (1.5.10)
  echoGapMs: 120, // tra due comandi alla camera (pan e tilt nello stesso istante: il secondo si perde)
  // oltre al viaggio: tempo perché la testa parta e si fermi (profile.usb.latencyMs). Tenveo, 12/12/2026:
  // due passi da 1° a 150 ms = uno scartato, a 300 ms sul pan e 500 ms sul tilt entrambi eseguiti
  echoLatencyMs: 450,
  echoSafety: 1.25, // margine sul tempo di viaggio
  // frazione della corsa al secondo (Tenveo: pan 21–28°/s su 360°, tilt 9–18°/s su 180°: si prende il più lento)
  echoSpeed: { pan: 0.06, tilt: 0.05 },
  echoKickWaitMs: 600, // spinta: attesa in più prima del valore giusto (la testa può essere lontana)
  echoWaitMaxMs: 30000, // richiamo: attesa massima per un asse
  zoomOwnMs: 6000, // per tanto dopo un nostro comando lo zoom letto può ancora cambiare da solo
  echoZoomStartMs: 900, // zoom: tempo perché parta, prima di dire che è fermo
  echoZoomStillMs: 500, // zoom fermo: lettura uguale per questo tempo
  // conferma: dopo l'ultimo comando di un asse lo si rimanda qualche volta, per le camere che
  // confrontano il valore nuovo con l'ultimo ESEGUITO (uno scartato in movimento verrebbe preso dopo).
  // Spenta: la Tenveo lo confronta con l'ultimo MANDATO, anche se scartato (prova 23 del 12/12/2026),
  // quindi un valore mandato mentre la testa si muove è perso per sempre: l'unica difesa è non mandarlo.
  echoSettleMs: [],
};

const AXES = ['pan', 'tilt', 'zoom'];

function cancelledError() {
  const e = new Error('cancelled');
  e.code = 'CANCELLED';
  return e;
}

function errorText(code, e) {
  switch (code) {
    case 'busy': return t('uvc.busy');
    case 'notfound': return t('uvc.notFound');
    case 'denied': return t('uvc.denied');
    default: return t('uvc.error', { error: (e && e.message) || String(e) });
  }
}

class UvcCamera extends EventEmitter {
  // opts: { deviceId, label, invertPan, invertTilt, link, timing }
  // link: { open({deviceId,label}), apply(values), settings(), close(), destroy?() } + eventi
  //       'ended' (camera scollegata), 'gone' (finestra nascosta chiusa), 'devicechange'
  constructor(opts = {}) {
    super();
    this.opts = opts;
    this.kind = 'usb';
    this.link = opts.link;
    this.tm = { ...TIMING, ...(opts.timing || {}) };
    this.state = 'disconnected';
    this.detail = '';
    this.code = '';
    this.axes = analyzeCaps(null);
    this.ready = false; // track aperto e comandabile
    this.connecting = false;
    this.closed = false;
    this.pos = {}; // posizione richiesta (con i decimali, per gli incrementi piccoli)
    this.last = {}; // ultimi valori mandati alla camera (sulla sua griglia)
    this.vel = { x: 0, y: 0, z: 0, f: 0 };
    this.loopTimer = null;
    this.lastTick = 0;
    this.queue = null; // valori in attesa (uniti), partono appena la camera ha preso i precedenti
    this.busy = false;
    this.idleWaiters = [];
    this.gen = 0; // cambia con STOP, Home e i comandi manuali: un richiamo in corso si ferma
    this.focusAuto = true;
    this.absMoving = false; // richiamo o Home in corso (comando assoluto in attesa di conferma)
    this.lastSendAt = 0; // ultimo valore mandato alla camera
    this.syncedAt = 0; // ultima rilettura della posizione vera
    this.resyncing = null; // rilettura in corso (promessa)
    this.ptSync = false; // il prossimo pan o tilt parte insieme all'altro asse
    // movimento «a velocità» (pan e tilt relativi, solo Windows e se la camera li accetta):
    // fluido e fine anche quando la posizione assoluta della camera va a gradi interi
    this.rel = null; // gamme delle velocità { pan, tilt } o null
    this.relProbed = false; // si prova una volta per avvio
    this.relWant = { pan: 0, tilt: 0 };
    this.relCur = { pan: 0, tilt: 0 };
    this.relBusy = false;
    this.relDirty = false;
    this.relKeep = null;
    // passi minimi (clic e Lento tenuto): passo che ha davvero mosso la camera, per asse
    this.minInc = {};
    this.goodInc = {}; // passo che ha mosso davvero la camera (già comunicato al profilo)
    this.profile = opts.profile || null;
    this.lastDir = { pan: 0, tilt: 0 }; // verso dell'ultimo movimento, salvato con l'inquadratura
    this.slowV = 0;
    this.slowRel = false;
    this.slowTok = null; // tenuta in Lento in corso (gettone: cambia per fermarla)
    this.slowDir = null;
    this.lastStepAt = 0;
    this.stepQueue = null; // clic in fila
    this.stepGrewLogged = false;
    this.retryTimer = null;
    this.lastErrorLog = 0;
    // camere «eco» (1.5.10): un asse per comando, a tempo
    this.echo = false;
    this.ep = {
      pan: { busyUntil: 0, want: null, timer: null, inFlight: false, travel: 0, prevLast: null, settle: [], resend: false },
      tilt: { busyUntil: 0, want: null, timer: null, inFlight: false, travel: 0, prevLast: null, settle: [], resend: false },
    };
    this.echoNextAt = 0; // prossimo comando possibile (pausa tra due comandi)
    this.echoQueue = new Map(); // valori in attesa: un asse per comando, l'ultimo valore vince
    this.ehold = null; // frecce tenute premute: { sx, sy, units }
    this.eholdRunning = false;
    this.echoLogged = false;
    // telecomando: lo zoom letto è vero, quindi se cambia senza un nostro comando qualcuno l'ha usato
    // e anche la testa può non essere più dove dice l'eco (per asse, finché non parte un comando nuovo)
    this.headMoved = { pan: false, tilt: false };
    this.zoomSeen = null; // ultimo zoom letto
    this.zoomSentAt = 0; // ultimo comando di zoom nostro
    this.recallGen = -1; // richiamo «eco» in corso (gen)
    this._applyEcho();
    this._onEnded = () => this._lost(t('uvc.unplugged'));
    this._onGone = () => this._lost(t('uvc.hostGone'));
    this._onDeviceChange = () => {
      // camera ricollegata: si riprova subito invece di aspettare il prossimo tentativo
      if (!this.ready && !this.connecting && !this.closed && this.code !== 'noptz') this._scheduleRetry(500);
    };
    this.link.on('ended', this._onEnded);
    this.link.on('gone', this._onGone);
    this.link.on('devicechange', this._onDeviceChange);
  }

  setProfile(p) { this.profile = p || null; this.minInc = {}; this.goodInc = {}; this.seqOnly = false; this._applyEcho(); }

  // eco: dal profilo della taratura se c'è (usb.echo), altrimenti dall'opzione (main: sì per le USB)
  _applyEcho() {
    const u = this.profile && this.profile.usb;
    this.echo = u && typeof u.echo === 'boolean' ? u.echo : !!this.opts.echo;
    // la taratura ha visto che la camera dice dove si trova: i comandi a velocità tornano utilizzabili
    if (!this.echo && this.ready && !this.relProbed && this.axes.move) this._probeRel();
  }

  _setState(state, detail = '', code = '') {
    if (state === this.state && detail === this.detail && code === this.code) return;
    this.state = state;
    this.detail = detail;
    this.code = code;
    const st = { state, detail };
    if (code) st.code = code; // causa, per spiegarla nell'interfaccia (noptz, zoomonly, busy, notfound…)
    this.emit('status', st);
  }

  // ---- collegamento --------------------------------------------------------

  async connect() {
    this.closed = false;
    clearTimeout(this.retryTimer);
    if (this.connecting) return;
    this.connecting = true;
    // nei nuovi tentativi resta lo stato «non risponde» con la sua causa (niente lampeggi)
    if (this.state !== 'error') this._setState('connecting', this.opts.label || 'USB');
    let r;
    try {
      r = await this.link.open({ deviceId: this.opts.deviceId || '', label: this.opts.label || '' });
    } catch (e) {
      this.connecting = false;
      if (this.closed) return;
      const code = classifyError(e);
      this._setState('error', errorText(code, e), code);
      // la causa precisa (codice di Windows, aiuto USB chiuso…) una volta sola, non a ogni tentativo
      const detail = (e && e.message) || String(e);
      if (detail !== this.lastConnectError) {
        this.lastConnectError = detail;
        this.emit('log', t('uvc.detail', { detail }));
      }
      this._scheduleRetry();
      return;
    }
    this.lastConnectError = '';
    this.connecting = false;
    if (this.closed) { this.link.close().catch(() => {}); return; }
    this.axes = analyzeCaps(r && r.caps);
    if (!this.axes.any) {
      // niente pan, tilt né zoom via USB: la camera si rilascia subito (OBS potrebbe volerla)
      this.ready = false;
      await this.link.close().catch(() => {});
      if (this.closed) return;
      this._setState('error', t('uvc.noPtz'), 'noptz');
      return; // riprovare non serve: la camera non cambia idea
    }
    this.ready = true;
    this.last = {};
    this._syncFrom((r && r.settings) || {});
    this.headMoved = { pan: false, tilt: false };
    this.zoomSeen = r && r.settings && num(r.settings.zoom) ? r.settings.zoom : null;
    this.focusAuto = !(r && r.settings && r.settings.focusMode === 'manual');
    if (!this.axes.move) {
      this._setState('connected', t('uvc.zoomOnly'), 'zoomonly');
      if (!this.zoomOnlyLogged) { this.zoomOnlyLogged = true; this.emit('log', t('uvc.zoomOnly')); }
    } else {
      this._setState('connected', '');
      if (this.echo) {
        if (!this.echoLogged) { this.echoLogged = true; this.emit('log', t('uvc.echoOn')); }
      } else this._probeRel();
    }
  }

  _syncFrom(s) {
    for (const k of [...AXES, 'focusDistance']) {
      const a = this.axes[k];
      if (!a) continue;
      const v = num(s[k]) ? s[k] : (k === 'zoom' || k === 'focusDistance' ? a.min : (a.min <= 0 && a.max >= 0 ? 0 : a.min));
      this.pos[k] = clamp(v, a.min, a.max);
      this.last[k] = quantize(a, this.pos[k]);
    }
  }

  _scheduleRetry(ms = this.tm.retryMs) {
    clearTimeout(this.retryTimer);
    if (this.closed) return;
    this.retryTimer = setTimeout(() => {
      if (!this.closed && !this.ready && !this.connecting) this.connect();
    }, ms);
  }

  // camera scollegata (o finestra nascosta chiusa): stato «non risponde» e nuovi tentativi
  _lost(detail) {
    if (this.closed || !this.ready) return;
    this.ready = false;
    this.gen += 1; // un richiamo in corso si ferma
    this._stopMotion();
    this._relReset(); // la camera la ferma l'aiuto (nuova apertura o controllo di sicurezza)
    this.queue = null;
    this._echoReset();
    this._setState('error', detail, 'notfound');
    this.link.close().catch(() => {});
    this._scheduleRetry();
  }

  async disconnect() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.gen += 1;
    this._stopMotion();
    if (this.relCur.pan || this.relCur.tilt) await this._relHalt();
    this._relReset();
    this.queue = null;
    this._echoReset();
    this.ready = false;
    this.link.removeListener('ended', this._onEnded);
    this.link.removeListener('gone', this._onGone);
    this.link.removeListener('devicechange', this._onDeviceChange);
    try { await Promise.race([this.link.close(), sleep(1000)]); } catch (_) { /* finestra già chiusa */ }
    if (typeof this.link.destroy === 'function') this.link.destroy();
    this._setState('disconnected', '');
  }

  _ensureReady() {
    if (this.ready) return;
    if (this.code === 'noptz') throw new Error(t('uvc.noPtz'));
    throw new Error(this.state === 'error' && this.detail ? this.detail : t('uvc.notConnected'));
  }

  // ---- invio dei valori ----------------------------------------------------

  // quiet: incrementi del movimento continuo (25 al secondo) che non vanno nel registro comandi
  _send(values, quiet = false) {
    if (!this.ready) return;
    if (this.echo) {
      // camera «eco»: pan e tilt passano dal ritmo per asse (mai mentre l'asse si muove)
      const rest = {};
      for (const [k, v] of Object.entries(values)) {
        if ((k === 'pan' || k === 'tilt') && !this.echoPacing) this._echoWant(k, v, quiet);
        else rest[k] = v;
      }
      if (!Object.keys(rest).length) return;
      if (!quiet) this.emit('trace', '→', JSON.stringify(rest));
      for (const [k, v] of Object.entries(rest)) {
        this.echoQueue.delete(k);
        this.echoQueue.set(k, v);
        if (k !== 'focusMode') this.last[k] = v;
        if (k === 'zoom') this.zoomSentAt = Date.now();
      }
    } else {
      if (!quiet) this.emit('trace', '→', JSON.stringify(values));
      this.queue = { ...(this.queue || {}), ...values };
      for (const k of Object.keys(values)) if (k !== 'focusMode') this.last[k] = values[k];
    }
    this.lastSendAt = Date.now();
    if (!this.busy) this._pump();
  }

  async _pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.ready && (this.echo ? this.echoQueue.size : this.queue)) {
        let v;
        if (this.echo) {
          // un asse per comando e una pausa tra un comando e l'altro
          const wait = this.echoNextAt - Date.now();
          if (wait > 0) {
            // eslint-disable-next-line no-await-in-loop
            await sleep(wait);
            continue;
          }
          const [k, x] = this.echoQueue.entries().next().value;
          this.echoQueue.delete(k);
          v = { [k]: x };
        } else {
          v = this.queue;
          this.queue = null;
        }
        try {
          // eslint-disable-next-line no-await-in-loop
          await this.link.apply(v);
        } catch (e) {
          this._applyFailed(e);
        }
        if (this.echo) {
          this.echoNextAt = Date.now() + this.tm.echoGapMs;
          // la testa parte adesso: l'asse è occupato per il tempo del viaggio, poi le conferme
          for (const k of ['pan', 'tilt']) {
            if (!(k in v)) continue;
            const p = this.ep[k];
            p.inFlight = false;
            p.busyUntil = Date.now() + p.travel;
            if (p.resend) p.resend = false;
            else this._echoScheduleSettle(k);
          }
        }
      }
    } finally {
      this.busy = false;
      if (!this.ready) { this.queue = null; this.echoQueue.clear(); }
      const w = this.idleWaiters;
      this.idleWaiters = [];
      w.forEach((r) => r());
    }
  }

  // aspetta che la camera abbia preso tutti i valori già mandati
  _idle() {
    if (!this.busy && !this.queue && !this.echoQueue.size) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  // ---- camere «eco»: un comando per asse, solo quando l'asse ha finito ------------

  // tempo perché la testa vada da from a to (stima prudente: latenza + viaggio con margine)
  _echoTravel(k, from, to) {
    const a = this.axes[k];
    if (!a) return 0;
    const u = (this.profile && this.profile.usb) || {};
    const frac = u.speed && num(u.speed[k]) && u.speed[k] > 0 ? u.speed[k] : this.tm.echoSpeed[k];
    const lat = num(u.latencyMs) ? u.latencyMs : this.tm.echoLatencyMs;
    const span = Math.max(1e-9, a.max - a.min);
    const d = num(from) ? Math.abs(to - from) : span / 2; // posizione sconosciuta: mezza corsa
    return Math.round(lat + (d / (frac * span)) * 1000 * this.tm.echoSafety);
  }

  // l'asse non ha niente in viaggio, in coda o in attesa
  _echoFree(k) {
    const p = this.ep[k];
    return p.want == null && !p.inFlight && !this.echoQueue.has(k) && Date.now() >= p.busyUntil;
  }

  // vuole il valore v sull'asse k: parte appena l'asse ha finito il movimento precedente
  // (l'ultimo valore chiesto vince: quelli intermedi non partono)
  _echoWant(k, v, quiet = false) {
    if (!this.axes[k]) return;
    const p = this.ep[k];
    this._echoCancelSettle(k);
    p.want = v;
    p.wantGen = this.gen; // di chi è: un richiamo interrotto toglie solo i suoi
    p.quiet = quiet;
    this._echoFlush(k);
  }

  // richiamo interrotto (comando manuale, STOP, altro richiamo): i suoi valori non ancora partiti no
  _echoDropGen(g) {
    for (const k of ['pan', 'tilt']) {
      const p = this.ep[k];
      if (p.want != null && p.wantGen === g) {
        clearTimeout(p.timer);
        p.timer = null;
        p.want = null;
      }
      // in coda ma non ancora arrivato alla camera (aspetta la pausa tra due comandi)
      if (this.echoQueue.has(k) && !p.resend && p.queuedGen === g) {
        this.echoQueue.delete(k);
        p.inFlight = false;
        this.last[k] = p.prevLast;
        if (num(p.prevLast)) this.pos[k] = p.prevLast;
      }
    }
  }

  _echoFlush(k) {
    const p = this.ep[k];
    clearTimeout(p.timer);
    p.timer = null;
    if (p.want == null || !this.ready) return;
    const wait = p.busyUntil - Date.now();
    if (p.inFlight || this.echoQueue.has(k) || wait > 0) {
      p.timer = setTimeout(() => this._echoFlush(k), p.inFlight || this.echoQueue.has(k) ? 30 : wait);
      return;
    }
    const v = p.want;
    p.want = null;
    p.queuedGen = p.wantGen;
    if (v === this.last[k]) return; // la camera lo ignorerebbe (la spinta la decide chi chiama)
    p.travel = this._echoTravel(k, this.last[k], v);
    p.prevLast = this.last[k];
    p.inFlight = true;
    this.headMoved[k] = false; // valore assoluto nuovo: la testa torna dove sappiamo
    if (k === 'pan' || k === 'tilt') this.lastDir[k] = Math.sign(v - (num(this.last[k]) ? this.last[k] : v)) || this.lastDir[k];
    this.echoPacing = true;
    try {
      if (!p.quiet) this.emit('trace', '→', JSON.stringify({ [k]: v }));
      this.echoQueue.delete(k);
      this.echoQueue.set(k, v);
      this.last[k] = v;
      this.pos[k] = v;
      this.lastSendAt = Date.now();
      if (!this.busy) this._pump();
    } finally {
      this.echoPacing = false;
    }
  }

  // conferme dopo l'ultimo comando dell'asse (vedi TIMING.echoSettleMs)
  _echoScheduleSettle(k) {
    const p = this.ep[k];
    this._echoCancelSettle(k);
    const base = Math.max(0, p.busyUntil - Date.now());
    p.settle = (this.tm.echoSettleMs || []).map((d) => setTimeout(() => this._echoResend(k), base + d));
  }

  _echoCancelSettle(k) {
    const p = this.ep[k];
    (p.settle || []).forEach(clearTimeout);
    p.settle = [];
  }

  _echoResend(k) {
    const p = this.ep[k];
    if (!this.ready || !this.echo || !num(this.last[k])) return;
    if (p.want != null || p.inFlight || this.echoQueue.has(k) || this.ehold) return; // c'è altro in corso
    // se la camera lo prende la testa fa al massimo qualche passo
    p.travel = this._echoTravel(k, this.last[k], this.last[k] + 3 * this._minInc(k));
    p.inFlight = true;
    p.resend = true;
    this.echoQueue.set(k, this.last[k]);
    if (!this.busy) this._pump();
  }

  // STOP, richiamo nuovo: niente parte più (quello già in viaggio non si può fermare)
  _echoClear() {
    for (const k of ['pan', 'tilt']) {
      const p = this.ep[k];
      this._echoCancelSettle(k);
      clearTimeout(p.timer);
      p.timer = null;
      p.want = null;
      if (this.echoQueue.has(k)) {
        // non ancora mandato alla camera: si toglie e l'ultimo valore ricevuto resta quello di prima
        this.echoQueue.delete(k);
        p.inFlight = false;
        if (p.resend) p.resend = false;
        else {
          this.last[k] = p.prevLast;
          if (num(p.prevLast)) this.pos[k] = p.prevLast;
        }
      }
    }
  }

  _echoReset() {
    this.ehold = null;
    for (const k of ['pan', 'tilt']) {
      const p = this.ep[k];
      clearTimeout(p.timer);
      this._echoCancelSettle(k);
      Object.assign(p, { busyUntil: 0, want: null, timer: null, inFlight: false, travel: 0, resend: false });
    }
    this.echoQueue.clear();
  }

  // zoom letto adesso: cambiato senza un nostro comando = telecomando usato
  _noteZoom(v) {
    if (!num(v) || !this.axes.zoom) return;
    // lo zoom comandato da noi può essere ancora in viaggio: non si giudica
    const ours = Date.now() - this.zoomSentAt < this.tm.zoomOwnMs;
    if (!ours && num(this.zoomSeen) && Math.abs(v - this.zoomSeen) > this._tolOf('zoom')) this.headMoved = { pan: true, tilt: true };
    this.zoomSeen = v;
  }

  // aspetta che gli assi abbiano finito (tempo stimato); check() può interrompere (STOP)
  async _echoWait(check, keys = ['pan', 'tilt'], maxMs = this.tm.echoWaitMaxMs) {
    const end = Date.now() + maxMs;
    for (;;) {
      if (check) check();
      if (!this.ready) return;
      if (keys.every((k) => !this.axes[k] || this._echoFree(k))) return;
      if (Date.now() > end) return;
      // eslint-disable-next-line no-await-in-loop
      await sleep(40);
    }
  }

  // valore accanto (un passo minimo), verso il centro della corsa
  _echoKickOf(k, v) {
    const a = this.axes[k];
    const inc = this._minInc(k);
    const up = v + inc <= a.max && (v - inc < a.min || v <= (a.min + a.max) / 2);
    return quantize(a, v + (up ? inc : -inc));
  }

  // Frecce tenute: un passo per asse appena il precedente ha finito (Lento 1 passo minimo, Veloce di più)
  _echoHoldStart(sx, sy, units) {
    this.ehold = { sx, sy, units };
    if (this.eholdRunning) return;
    this.eholdRunning = true;
    (async () => {
      try {
        if (this.resyncing || this._needsResync()) await this._resync();
        while (this.ehold && this.ready) {
          const h = this.ehold;
          for (const [k, sgn] of [['pan', h.sx], ['tilt', h.sy]]) {
            if (!sgn || !this.axes[k] || !this._echoFree(k)) continue;
            const a = this.axes[k];
            const base = num(this.last[k]) ? this.last[k] : (a.min + a.max) / 2;
            const v = quantize(a, clamp(base + sgn * h.units * this._minInc(k), a.min, a.max));
            if (v !== base) this._echoWant(k, v, true);
          }
          // eslint-disable-next-line no-await-in-loop
          await sleep(25);
        }
      } finally {
        this.eholdRunning = false;
      }
    })();
  }

  // frecce rilasciate: il passo in viaggio finisce, quelli non ancora partiti no
  _echoHoldStop() {
    this.ehold = null;
    for (const k of ['pan', 'tilt']) {
      const p = this.ep[k];
      clearTimeout(p.timer);
      p.timer = null;
      p.want = null;
    }
  }

  // stato per la modalità sviluppo
  echoInfo() {
    if (!this.echo) return null;
    const now = Date.now();
    const o = { queue: [...this.echoQueue.keys()], hold: this.ehold ? { ...this.ehold } : null };
    for (const k of ['pan', 'tilt']) {
      const p = this.ep[k];
      o[k] = { last: this.last[k], want: p.want, inFlight: p.inFlight, busyMs: Math.max(0, p.busyUntil - now) };
    }
    return o;
  }

  // Richiamo per le camere «eco»: zoom (lettura vera, controllato) prima o dopo pan/tilt come nella
  // 1.5.7; pan e tilt partono insieme (comandi separati), ognuno solo quando il suo asse ha finito.
  // Un valore uguale all'ultimo ricevuto passa prima dal valore accanto (dopo il telecomando la
  // testa può essere altrove e la camera ignorerebbe il comando). Ritorna { verified, misses } (solo zoom).
  async _goEcho(target, check, opts = {}) {
    const g = this.gen;
    this.recallGen = g;
    try {
      return await this._goEchoRun(target, check, opts);
    } catch (e) {
      this._echoDropGen(g);
      throw e;
    } finally {
      if (this.recallGen === g) this.recallGen = -1;
    }
  }

  async _goEchoRun(target, check, { reRecall = false } = {}) {
    const t0 = Date.now();
    this._echoClear();
    check();
    const hasZoom = 'zoom' in target;
    let zoomNow = this.last.zoom;
    if (hasZoom) {
      try { const st = await this.link.settings(); if (st && num(st.zoom)) zoomNow = st.zoom; } catch (_) { /* resta l'ultimo */ }
      check();
    }
    // telecomando usato (vedi _noteZoom). Fino alla 1.5.11 si confrontava lo zoom letto con l'ultimo
    // mandato: dopo uno zoom fatto con PTZ Hub, di cui la camera scarta qualche passo, sembrava sempre
    // il telecomando e la testa faceva «su e giù» senza motivo
    if (hasZoom) this._noteZoom(zoomNow);
    const sec = (s0) => `${((Date.now() - s0) / 1000).toFixed(1)} s`;
    const steps = [];
    const goZoom = async () => {
      if (!hasZoom) return;
      if (num(zoomNow) && Math.abs(zoomNow - target.zoom) <= this._tolOf('zoom')) return; // già lì (lettura vera)
      const s0 = Date.now();
      await this._echoZoom(target.zoom, check);
      steps.push(`zoom ${sec(s0)}`);
    };
    const goPt = async () => {
      const keys = ['pan', 'tilt'].filter((k) => k in target && this.axes[k]);
      if (!keys.length) return;
      const s0 = Date.now();
      // Valore uguale all'ultimo mandato: la camera lo ignorerebbe. Di solito vuol dire che la testa è
      // già lì (inquadrature che cambiano solo lo zoom: niente si muove). Il passo accanto serve solo se
      // la testa può essere stata spostata col telecomando: si richiama l'inquadratura già attiva
      // (reRecall) o lo zoom è cambiato senza PTZ Hub (1.5.11: prima si faceva sempre, «su e giù»)
      const same = keys.filter((k) => target[k] === this.last[k]);
      const kick = same.filter((k) => reRecall || this.headMoved[k]);
      for (const k of same) if (!kick.includes(k)) keys.splice(keys.indexOf(k), 1);
      if (kick.length) {
        this.emit('trace', 'i', t('uvc.echoKick', { axes: kick.join(', ') }));
        for (const k of kick) this._echoWant(k, this._echoKickOf(k, target[k]));
        await this._echoWait(check, kick);
        await sleep(this.tm.echoKickWaitMs);
        check();
      }
      if (!keys.length) return;
      for (const k of keys) this._echoWant(k, target[k]);
      await this._echoWait(check, keys);
      steps.push(`pan/tilt ${sec(s0)}`);
    };
    const wider = hasZoom && num(zoomNow) && target.zoom < zoomNow;
    // Zoom insieme al movimento (1.6.0). Prima lo zoom aspettava la fine STIMATA del viaggio, che è
    // prudente: secondi di camera ferma in mezzo al richiamo. Misurato sulla Tenveo: un movimento partito
    // non lo ferma nessun comando, e lo zoom letto è vero. Quindi il rischio è solo che lo zoom venga
    // scartato, e si vede: a testa ferma si rimanda, e da lì in poi si torna a un gruppo alla volta
    if (hasZoom && this._echoTogether()) {
      const zoomToo = async () => {
        await sleep(2 * this.tm.echoGapMs + 60); // prima partono pan e tilt
        check();
        if (num(zoomNow) && Math.abs(zoomNow - target.zoom) <= this._tolOf('zoom')) return;
        const s0 = Date.now();
        await this._echoZoom(target.zoom, check, 1);
        steps.push(`zoom ${sec(s0)}`);
      };
      const both = await Promise.allSettled([goPt(), zoomToo()]);
      const bad = both.find((x) => x.status === 'rejected');
      if (bad) throw bad.reason;
      let now = null;
      try { now = (await this.link.settings()).zoom; } catch (_) { /* il controllo finale non si fa */ }
      check();
      if (num(now) && Math.abs(now - target.zoom) > this._tolOf('zoom')) {
        if (steps.some((x) => x.startsWith('pan/tilt')) && !this.seqOnly) {
          this.seqOnly = true;
          this.emit('trace', 'i', t('visca.seqLearned'));
          this.emit('learn', { recall: { order: 'seq' } });
        }
        await this._echoZoom(target.zoom, check);
      }
    } else if (wider) { await goZoom(); await goPt(); } else { await goPt(); await goZoom(); }
    const misses = [];
    let st = null;
    if (hasZoom) {
      try { st = await this.link.settings(); } catch (_) { st = null; }
      check();
      if (st && num(st.zoom) && Math.abs(st.zoom - target.zoom) > this._tolOf('zoom')) {
        misses.push({ axis: 'zoom', off: Math.round((st.zoom - target.zoom) * 100) / 100 });
      }
    }
    const detail = `${misses.length ? misses.map((m) => `${m.axis} ${m.off > 0 ? '+' : ''}${m.off}`).join(', ') : 'ok'} · ${t('uvc.echoNoVerify')}`;
    this.emit('trace', 'i', t('uvc.recallDone', { ms: ((Date.now() - t0) / 1000).toFixed(1), steps: steps.join(' → ') || '—', detail }));
    return { verified: true, misses };
  }

  _echoTogether() {
    const w = typeof this.opts.getTogether === 'function' ? this.opts.getTogether() : 'auto';
    if (w === 'on' || w === 'off') return w === 'on';
    return !this.seqOnly && !(this.profile && this.profile.recall && this.profile.recall.order === 'seq');
  }

  // Zoom per le camere «eco» (1.5.11): la lettura è vera. Un comando, poi si aspetta che la lettura resti
  // ferma; al massimo UNA correzione se è fuori di più della tolleranza. Niente rinvii a raffica con il
  // valore accanto: facevano andare lo zoom avanti e indietro e la camera rimetteva a fuoco ogni volta.
  async _echoZoom(z, check, tries = 2) {
    await this._idle();
    check();
    const a = this.axes.zoom;
    const tol = this._tolOf('zoom');
    const read = async () => { try { const st = await this.link.settings(); return st && num(st.zoom) ? st.zoom : null; } catch (_) { return null; } };
    // aspetta che lo zoom smetta di muoversi (lettura uguale per stillMs)
    const still = async (maxMs = 12000) => {
      const end = Date.now() + maxMs;
      const t0 = Date.now();
      let last = await read();
      let since = t0;
      let started = false;
      while (Date.now() < end) {
        check();
        // eslint-disable-next-line no-await-in-loop
        await sleep(100);
        // eslint-disable-next-line no-await-in-loop
        const v = await read();
        if (v !== last) { last = v; since = Date.now(); started = true; }
        // fermo: lettura uguale per un po', ma solo dopo che è partito (o se non parte proprio)
        else if (Date.now() - since >= this.tm.echoZoomStillMs && (started || (num(v) && Math.abs(v - this.last.zoom) <= tol) || Date.now() - t0 >= this.tm.echoZoomStartMs)) { this.zoomSeen = v; this.zoomSentAt = 0; return v; }
      }
      return last;
    };
    const go = async (v) => {
      this._send({ zoom: v });
      this.pos.zoom = v;
      await this._idle();
      check();
      return still();
    };
    let now = await read();
    check();
    if (num(now) && Math.abs(now - z) <= tol) return now;
    for (let attempt = 0; attempt < tries; attempt++) {
      // valore uguale all'ultimo mandato (telecomando sullo zoom): prima il valore accanto, dal lato dove
      // si trova lo zoom, così il viaggio lungo è il primo e il secondo è un passo solo
      if (this.last.zoom === z) {
        const inc = a.step > 0 ? a.step : 1;
        const side = num(now) && now < z ? -1 : 1;
        let k = quantize(a, clamp(z + side * inc, a.min, a.max));
        if (k === z) k = quantize(a, clamp(z - side * inc, a.min, a.max));
        // eslint-disable-next-line no-await-in-loop
        now = await go(k);
      }
      // eslint-disable-next-line no-await-in-loop
      now = await go(z);
      if (!num(now) || Math.abs(now - z) <= tol) return now;
      if (attempt === 0) this.emit('trace', 'i', t('uvc.zoomOff', { want: z, got: now }));
    }
    return now;
  }

  _applyFailed(e) {
    const name = (e && e.name) || '';
    if (name === 'NotFoundError' || name === 'InvalidStateError') {
      this._lost(t('uvc.unplugged'));
      return;
    }
    const now = Date.now();
    if (now - this.lastErrorLog > 10000) {
      this.lastErrorLog = now;
      this.emit('log', t('uvc.error', { error: (e && e.message) || String(e) }));
    }
  }

  // ---- movimento continuo --------------------------------------------------

  _stopMotion() {
    this._slowStop();
    this.ehold = null; // frecce tenute (camere «eco»): il passo in viaggio finisce
    this.vel = { x: 0, y: 0, z: 0, f: 0 };
    clearInterval(this.loopTimer);
    this.loopTimer = null;
  }

  _kick() {
    const moving = this.vel.x || this.vel.y || this.vel.z || this.vel.f;
    if (!moving || !this.ready) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
      return;
    }
    if (this.loopTimer || this.resyncing) return;
    if (this._needsResync()) { this._resync(); return; } // a rilettura finita si riparte da qui
    this.lastTick = Date.now();
    this.loopTimer = setInterval(() => this._tick(), this.tm.tickMs);
  }

  // unità al secondo alla velocità 1. Pan e tilt hanno la stessa unità (gradi o secondi d'arco):
  // stessa velocità angolare, calcolata sulla corsa più lunga
  _rate(k) {
    const a = this.axes[k];
    if (!a) return 0;
    if (k === 'pan' || k === 'tilt') {
      const span = Math.max(this.axes.pan ? this.axes.pan.max - this.axes.pan.min : 0,
        this.axes.tilt ? this.axes.tilt.max - this.axes.tilt.min : 0);
      return span / this.tm.ptFullS;
    }
    return (a.max - a.min) / (k === 'zoom' ? this.tm.zoomFullS : this.tm.focusFullS);
  }

  _tick() {
    const now = Date.now();
    const dt = Math.min(0.2, Math.max(0, (now - this.lastTick) / 1000)); // dopo un blocco niente salti
    this.lastTick = now;
    if (!this.ready) { this._stopMotion(); return; }
    const out = {};
    const step = (k, v) => {
      const a = this.axes[k];
      if (!a || !v) return;
      this.pos[k] = clamp(this.pos[k] + v * this._rate(k) * dt, a.min, a.max);
      const q = quantize(a, this.pos[k]);
      if (q !== this.last[k]) out[k] = q;
    };
    step('pan', this.vel.x);
    step('tilt', this.vel.y);
    step('zoom', this.vel.z);
    step('focusDistance', this.vel.f);
    if (this.vel.x) this.lastDir.pan = Math.sign(this.vel.x);
    if (this.vel.y) this.lastDir.tilt = Math.sign(this.vel.y);
    if (Object.keys(out).length) this._send(this._withPair(out), true);
  }

  // un comando manuale prende il posto di un richiamo o di Home in corso
  _interrupt() {
    const g = this.gen;
    this.gen += 1;
    // subito, non al prossimo controllo del richiamo: un clic dato adesso partirebbe dal punto d'arrivo
    // del richiamo interrotto invece che da dove si trova la testa
    if (this.echo && this.recallGen === g) { this._echoDropGen(g); this.recallGen = -1; }
  }

  // Prima di un comando manuale si rilegge dove si trova davvero la camera: col telecomando,
  // con OBS o con un altro programma può essersi mossa senza passare da qui, e partire dai
  // valori vecchi la farebbe saltare. Se gli ultimi comandi sono nostri e recenti valgono i
  // nostri valori (la testa può essere ancora in viaggio verso quelli).
  _needsResync() {
    if (!this.ready || this.absMoving) return false;
    return Date.now() - Math.max(this.lastSendAt, this.syncedAt) >= this.tm.resyncAfterMs;
  }

  _resync() {
    if (this.resyncing) return this.resyncing;
    const run = (async () => {
      await this._idle();
      let st = null;
      try { st = await this.link.settings(); } catch (_) { st = null; }
      this.syncedAt = Date.now();
      if (!st || !this.ready) return;
      if (this.echo) this._noteZoom(st.zoom); // prima di prendere per buoni i valori letti
      for (const k of [...AXES, 'focusDistance']) {
        const a = this.axes[k];
        if (!a || !num(st[k])) continue;
        this.pos[k] = clamp(st[k], a.min, a.max);
        this.last[k] = quantize(a, this.pos[k]);
      }
      // in UVC pan e tilt sono un solo controllo: col primo comando si manda anche l'asse
      // fermo al suo valore vero, così il driver non ne usa uno vecchio (la camera «salterebbe»)
      this.ptSync = true;
    })();
    this.resyncing = run.finally(() => {
      this.resyncing = null;
      this._kick();
    });
    return this.resyncing;
  }

  // aggiunge l'asse fermo (pan o tilt) al suo valore vero, solo subito dopo una rilettura
  _withPair(out) {
    if (this.echo) return out; // camere «eco»: mai pan e tilt nello stesso comando
    if (!this.ptSync || !('pan' in out || 'tilt' in out)) return out;
    this.ptSync = false;
    const other = 'pan' in out ? ('tilt' in out ? null : 'tilt') : 'pan';
    if (other && this.axes[other] && num(this.last[other])) return { ...out, [other]: this.last[other] };
    return out;
  }

  // x, y in [-1, 1]. x>0 = destra, y>0 = su (UVC: pan positivo = orario visto dall'alto, tilt positivo = su)
  move(x, y) {
    if (this.opts.invertPan) x = -x;
    if (this.opts.invertTilt) y = -y;
    x = this.axes.pan ? clamp(Number(x) || 0, -1, 1) : 0;
    y = this.axes.tilt ? clamp(Number(y) || 0, -1, 1) : 0;
    if (this.echo) {
      // camere «eco»: passi assoluti, il prossimo parte quando il precedente ha finito.
      // Lento = un passo minimo; Veloce (0,12) = 5 passi; pannello OBS al massimo = 10. Al rilascio il
      // passo in viaggio finisce (un movimento partito non si ferma)
      if (x || y) {
        this._interrupt();
        const v = Math.max(Math.abs(x), Math.abs(y));
        const units = v < this.tm.slowMaxV ? 1 : clamp(Math.round(3 + 20 * v), 3, 10);
        this._echoHoldStart(Math.sign(x), Math.sign(y), units);
      } else {
        this._echoHoldStop();
      }
      return;
    }
    if ((x || y) && Math.max(Math.abs(x), Math.abs(y)) < this.tm.slowMaxV) {
      // Lento: passi minimi a ritmo regolare. Non dipende dalla velocità minima della camera
      // (sulla Tenveo troppo alta) né dalla soglia sotto cui un comando a velocità non la muove
      if (this.relWant.pan || this.relWant.tilt || this.relCur.pan || this.relCur.tilt) this._relDrive(0, 0);
      this.vel.x = 0;
      this.vel.y = 0;
      if (!this.slowTok) this._interrupt();
      this.slowV = Math.max(Math.abs(x), Math.abs(y));
      this._slowStart(Math.sign(x), Math.sign(y));
      this._kick();
      return;
    }
    this._slowStop();
    if (this._relOn()) {
      // Veloce: la camera si muove da sola alla velocità data, niente passi assoluti
      this.vel.x = 0;
      this.vel.y = 0;
      if (x || y) this._interrupt();
      this._relDrive(this._relSpeed('pan', x), this._relSpeed('tilt', y));
      this._kick();
      return;
    }
    this.vel.x = x;
    this.vel.y = y;
    if (this.vel.x || this.vel.y) this._interrupt();
    this._kick();
  }

  // Passo piccolo (freccia premuta e rilasciata): il più piccolo spostamento assoluto che muove
  // davvero la camera, partendo dalla posizione vera. Niente impulso a velocità: sulla Tenveo un
  // impulso breve alla velocità minima non la faceva partire.
  async stepMove(dx, dy) {
    if (!this.ready) return;
    if (this.opts.invertPan) dx = -dx;
    if (this.opts.invertTilt) dy = -dy;
    this._stopMotion();
    if (this.echo) {
      // camere «eco»: un passo minimo dall'ultimo valore mandato (la lettura non dice altro);
      // clic rapidi: si sommano e partono quando l'asse ha finito
      this._interrupt();
      if (this.resyncing || this._needsResync()) await this._resync();
      for (const [k, d] of [['pan', dx], ['tilt', dy]]) {
        if (!d || !this.axes[k]) continue;
        const a = this.axes[k];
        const p = this.ep[k];
        const base = p.want != null ? p.want : this.last[k];
        if (!num(base)) continue;
        const v = quantize(a, clamp(base + Math.sign(d) * this._minInc(k), a.min, a.max));
        if (v !== base) this._echoWant(k, v);
      }
      return;
    }
    // clic rapidi: i passi vanno in fila (ognuno si fa), il primo prende il posto di un richiamo
    if (!this.stepQueue) this._interrupt();
    const g = this.gen;
    const alive = () => this.gen === g && this.ready;
    const run = (this.stepQueue || Promise.resolve()).then(() => {
      if (!alive()) return null;
      this.lastStepAt = Date.now();
      return this._stepOnce(dx, dy, alive);
    });
    const q = run.catch(() => {}).then(() => { if (this.stepQueue === q) this.stepQueue = null; });
    this.stepQueue = q;
    await run;
  }

  // passo minimo di un asse: quello che ha già mosso la camera, altrimenti un passo della sua
  // griglia (almeno 1/1000 della corsa)
  _minInc(k) {
    const a = this.axes[k];
    if (num(this.minInc[k])) return this.minInc[k];
    const p = this.profile && this.profile.step;
    if (p && num(p[k]) && p[k] > 0) return p[k];
    return Math.max(a.step || 0, (a.max - a.min) / 1000);
  }

  // il passo ha mosso la camera: si ricorda (anche nel profilo, una volta)
  _goodStep(k, inc) {
    this.minInc[k] = inc;
    if (this.goodInc[k] === inc) return;
    this.goodInc[k] = inc;
    this.emit('learn', { step: { [k]: inc } });
  }

  // Un passo minimo verso dx, dy (segni). Si legge la posizione prima e dopo: se la camera non
  // si è spostata il passo raddoppia (fino al 2% della corsa) e si riprova subito; il passo che
  // funziona resta per i clic successivi. alive(): falso se nel frattempo è arrivato altro.
  async _stepOnce(dx, dy, alive) {
    if (this.relCur.pan || this.relCur.tilt || this.relBusy) await this._relHalt();
    if (!alive()) return;
    if (this.resyncing || this._needsResync()) await this._resync();
    if (!alive()) return;
    await this._idle();
    if (!alive()) return;
    let pre = null;
    try { pre = await this.link.settings(); } catch (_) { pre = null; }
    if (!alive()) return;
    let dirs = [['pan', dx], ['tilt', dy]].filter(([k, v]) => this.axes[k] && v);
    if (pre) {
      // la camera è lontana dall'ultimo valore nostro (telecomando, OBS): si parte da dov'è
      for (const k of ['pan', 'tilt']) {
        if (!this.axes[k] || !num(pre[k]) || !num(this.last[k])) continue;
        if (Math.abs(pre[k] - this.last[k]) > 2 * this._minInc(k)) {
          this.pos[k] = pre[k];
          this.last[k] = quantize(this.axes[k], pre[k]);
          this.ptSync = true;
        }
      }
    }
    for (let tries = 0; dirs.length; tries += 1) {
      const out = {};
      const used = {};
      for (const [k, v] of dirs) {
        used[k] = this._minInc(k);
        this.lastDir[k] = Math.sign(v);
        const a = this.axes[k];
        const base = num(this.last[k]) ? this.last[k] : (num(this.pos[k]) ? this.pos[k] : (a.min + a.max) / 2);
        const q = quantize(a, base + Math.sign(v) * this._minInc(k));
        if (q !== base) { out[k] = q; this.pos[k] = q; }
      }
      if (!Object.keys(out).length) return; // a fine corsa
      this._send(this._withPair(out));
      // eslint-disable-next-line no-await-in-loop
      await this._idle();
      if (!pre || tries >= this.tm.stepGrowMax) return;
      // eslint-disable-next-line no-await-in-loop
      await sleep(this.tm.stepSettleMs);
      if (!alive()) return;
      let st = null;
      // eslint-disable-next-line no-await-in-loop
      try { st = await this.link.settings(); } catch (_) { st = null; }
      if (!alive() || !st) return;
      const stuck = Object.keys(out).filter((k) => num(st[k]) && num(pre[k]) && st[k] === pre[k]);
      // da qui si parte dalla posizione letta (la camera può arrotondare al suo passo vero)
      for (const k of Object.keys(out)) {
        if (num(st[k])) { this.pos[k] = st[k]; this.last[k] = quantize(this.axes[k], st[k]); }
      }
      for (const k of Object.keys(out)) if (!stuck.includes(k)) this._goodStep(k, used[k]);
      if (!stuck.length) return;
      for (const k of stuck) {
        const a = this.axes[k];
        const cap = Math.max(a.step || 0, (a.max - a.min) * this.tm.stepIncMaxFrac);
        this.minInc[k] = Math.min(cap, this._minInc(k) * 2);
      }
      if (!this.stepGrewLogged) {
        this.stepGrewLogged = true;
        this.emit('log', t('uvc.stepGrew'));
      }
      dirs = dirs.filter(([k]) => stuck.includes(k));
    }
  }

  // ---- Lento tenuto premuto: passi minimi a ritmo regolare ------------------

  // cadenza dei passi di Lento: dalla taratura, dai tempi del driver o dalla velocità di Lento
  _slowCadence() {
    const p = this.profile && this.profile.usb;
    if (p && num(p.stepMs)) return p.stepMs;
    if (num(this.tm.slowStepMs)) return this.tm.slowStepMs;
    return MOTION.usbStepCadence(this.slowV);
  }

  _slowStart(sx, sy) {
    this.slowDir = { x: sx, y: sy };
    // la taratura ha visto che la velocità minima della camera è abbastanza bassa: si usa quella
    if (this._relOn() && this.profile && this.profile.usb && this.profile.usb.slowMode === 'speed') {
      this.slowRel = true;
      this.slowTok = this.slowTok || {};
      if (sx) this.lastDir.pan = sx;
      if (sy) this.lastDir.tilt = sy;
      const lo = (axis) => { const c = this.rel[axis]; return Math.min(Math.max(Math.abs(c.min), Math.abs(c.max)), Math.max(1, num(c.step) && c.step > 1 ? c.step : 1)); };
      this._relDrive(sx * lo('pan'), sy * lo('tilt'));
      return;
    }
    if (this.slowTok) return;
    const tok = {};
    this.slowTok = tok;
    const alive = () => this.slowTok === tok && this.ready;
    (async () => {
      while (alive()) {
        const wait = this.lastStepAt + this._slowCadence() - Date.now();
        if (wait > 0) {
          // eslint-disable-next-line no-await-in-loop
          await sleep(Math.min(wait, 1000));
          continue;
        }
        this.lastStepAt = Date.now();
        const { x, y } = this.slowDir;
        const known = [['pan', x], ['tilt', y]].every(([k, v]) => !v || !this.axes[k] || num(this.goodInc[k]) || num(this.minInc[k]));
        try {
          // primo passo verificato (trova il passo buono), poi passi mandati a ritmo regolare
          // eslint-disable-next-line no-await-in-loop
          if (known) await this._stepFast(x, y, alive); else await this._stepOnce(x, y, alive);
        } catch (_) { /* camera persa: ci pensa _lost */ }
      }
    })();
  }

  // un passo minimo senza rileggere la posizione (Lento tenuto, passo già noto)
  async _stepFast(dx, dy, alive) {
    if (!alive()) return;
    const out = {};
    for (const [k, v] of [['pan', dx], ['tilt', dy]]) {
      const a = this.axes[k];
      if (!a || !v) continue;
      const base = num(this.last[k]) ? this.last[k] : (num(this.pos[k]) ? this.pos[k] : (a.min + a.max) / 2);
      const q = quantize(a, base + Math.sign(v) * this._minInc(k));
      this.lastDir[k] = Math.sign(v);
      if (q !== base) { out[k] = q; this.pos[k] = q; }
    }
    if (!Object.keys(out).length) return;
    this._send(this._withPair(out), true);
    await this._idle();
  }

  _slowStop() {
    if (this.slowRel) {
      this.slowRel = false;
      if (this.relWant.pan || this.relWant.tilt || this.relCur.pan || this.relCur.tilt) this._relDrive(0, 0);
    }
    this.slowTok = null;
    this.slowDir = null;
  }

  // z in [-1, 1]: >0 stretto (tele), <0 largo
  zoom(z) {
    this.vel.z = this.axes.zoom ? clamp(Number(z) || 0, -1, 1) : 0;
    if (this.vel.z) this._interrupt();
    this._kick();
  }

  // f in [-1, 1]: >0 lontano, <0 vicino. Senza fuoco manuale via USB non fa nulla.
  focus(f) {
    const v = this.axes.focusDistance ? clamp(Number(f) || 0, -1, 1) : 0;
    if (v && this.focusAuto) {
      this.focusAuto = false;
      this._send({ focusMode: 'manual' });
    }
    if (v) this._interrupt();
    this.vel.f = v;
    this._kick();
  }

  setFocusAuto(on) {
    const modes = this.axes.focusModes;
    const mode = on ? (modes.includes('continuous') ? 'continuous' : null) : (modes.includes('manual') ? 'manual' : null);
    if (!mode || !this.ready) return;
    this.focusAuto = !!on;
    this._send({ focusMode: mode });
  }

  focusOnePush() {
    const modes = this.axes.focusModes;
    const mode = modes.includes('single-shot') ? 'single-shot' : (modes.includes('continuous') ? 'continuous' : null);
    if (!mode || !this.ready) return;
    this.focusAuto = mode === 'continuous';
    this._send({ focusMode: mode });
  }

  stopAll() {
    this.gen += 1; // ferma anche un richiamo o Home in corso
    this._stopMotion();
    if (this.echo) {
      // camere «eco»: un movimento partito non si ferma (la camera scarta ogni comando sullo stesso
      // asse finché non arriva); STOP ferma frecce, zoom e quello che non è ancora partito
      this._echoClear();
      return;
    }
    if (this.relWant.pan || this.relWant.tilt || this.relCur.pan || this.relCur.tilt) this._relDrive(0, 0);
    if (this.absMoving) this._halt();
  }

  // ---- movimento a velocità (pan e tilt relativi) --------------------------

  _relOn() {
    if (this.echo) return false; // camere «eco»: a scatti e senza sapere dove lasciano la testa
    return !!(this.ready && this.rel && this.opts.smooth !== false && this.axes.pan && this.axes.tilt);
  }

  // si chiede all'aiuto (solo Windows) se la camera accetta i comandi a velocità; una volta per
  // avvio: se l'aiuto si blocca o rifiuta, si resta sui passi assoluti
  async _probeRel() {
    if (this.relProbed) { this.rel = this.relCaps || null; return; }
    if (typeof this.link.relCaps !== 'function' || this.opts.smooth === false) return;
    this.relProbed = true;
    let caps = null;
    try {
      caps = await this.link.relCaps();
    } catch (e) {
      if (e && e.name === 'AbortError' && typeof this.link.kill === 'function') this.link.kill(); // aiuto bloccato
      caps = null;
    }
    const ok = (c) => c && num(c.min) && num(c.max) && Math.max(Math.abs(c.min), Math.abs(c.max)) >= 1;
    this.relCaps = caps && ok(caps.pan) && ok(caps.tilt) ? { pan: caps.pan, tilt: caps.tilt } : null;
    this.rel = this.ready ? this.relCaps : null;
    this.emit('log', t(this.relCaps ? 'uvc.smoothOn' : 'uvc.smoothOff'));
  }

  // velocità per la camera: v da -1 a 1 (0 = ferma); la più bassa è 1 (o il passo della gamma)
  _relSpeed(axis, v) {
    if (!v) return 0;
    const c = this.rel && this.rel[axis];
    if (!c) return 0;
    const hi = Math.max(Math.abs(c.min), Math.abs(c.max));
    const lo = Math.min(hi, Math.max(1, num(c.step) && c.step > 1 ? c.step : 1));
    return Math.sign(v) * Math.round(lo + (hi - lo) * Math.min(1, Math.abs(v)));
  }

  _relDrive(pan, tilt) {
    this.relWant = { pan, tilt };
    if (pan) this.lastDir.pan = Math.sign(pan);
    if (tilt) this.lastDir.tilt = Math.sign(tilt);
    this.emit('trace', '→', `rel pan=${pan} tilt=${tilt}`);
    const moving = !!(pan || tilt);
    clearInterval(this.relKeep);
    this.relKeep = moving ? setInterval(() => this._relFlush(true), this.tm.relKeepMs) : null;
    if (!moving) {
      // la camera si è mossa da sola: al prossimo comando assoluto si rilegge dove si trova
      this.lastSendAt = 0;
      this.syncedAt = 0;
    }
    this._relFlush(false);
  }

  // un comando alla volta all'aiuto; vale sempre l'ultimo chiesto
  _relFlush(keepAlive) {
    if (!this.ready || !this.rel) return;
    if (this.relBusy) { this.relDirty = true; return; }
    const want = { ...this.relWant };
    if (!keepAlive && want.pan === this.relCur.pan && want.tilt === this.relCur.tilt) return;
    if (keepAlive && !want.pan && !want.tilt) return;
    this.relBusy = true;
    this.link.rel(want).then(() => {
      this.relCur = want;
    }, (e) => this._relFailed(e)).finally(() => {
      this.relBusy = false;
      if (this.relDirty) {
        this.relDirty = false;
        this._relFlush(false);
      }
    });
  }

  _relFailed(e) {
    const code = classifyError(e);
    if (code === 'notfound') { this._lost(errorText(code, e)); return; }
    // rifiutato dalla camera: da qui si va a passi assoluti (l'aiuto ha già fermato la camera)
    this._relReset();
    this.rel = null;
    this.relCaps = null;
    this.emit('log', t('uvc.smoothFailed'));
  }

  // ferma subito il movimento a velocità e aspetta la risposta (prima di un comando assoluto)
  async _relHalt() {
    clearInterval(this.relKeep);
    this.relKeep = null;
    this.relWant = { pan: 0, tilt: 0 };
    if (!this.relCur.pan && !this.relCur.tilt && !this.relBusy) return;
    try { await this.link.rel({ pan: 0, tilt: 0 }); } catch (_) { /* l'aiuto ferma comunque */ }
    this.relCur = { pan: 0, tilt: 0 };
    this.lastSendAt = 0;
    this.syncedAt = 0;
  }

  _relReset() {
    clearInterval(this.relKeep);
    this.relKeep = null;
    this.relWant = { pan: 0, tilt: 0 };
    this.relCur = { pan: 0, tilt: 0 };
    this.relDirty = false;
  }

  // ---- posizioni assolute: inquadrature e Home ----------------------------

  // Porta la camera su target ({ pan, tilt, zoom } già sulla sua griglia) con la posizione
  // assoluta salvata, sempre con TUTTI gli assi, qualunque sia la posizione di partenza (niente
  // passi calcolati dalla posizione attuale, che con il telecomando può essere sbagliata).
  //
  // Spinta: molte camere USB ignorano un valore assoluto uguale a quello che hanno già (l'ultimo
  // ricevuto via USB), anche se nel frattempo il telecomando le ha spostate, e spesso via USB
  // continuano a dichiarare quel valore. Per gli assi che la camera (o PTZ Hub) dà già sul punto
  // giusto si manda prima il valore accanto (un passo della griglia) e poco dopo quello giusto:
  // così la camera vede due comandi diversi e si muove davvero.
  //
  // Poi si controlla che la camera ci arrivi: alcune camere USB scartano un comando mentre la testa
  // si muove, quindi se la camera è ferma lontano dal punto giusto il valore si rimanda (con la spinta).
  // side: { pan: ±1, tilt: ±1 } = da che parte mandare la spinta (arrivo dallo stesso verso)
  async _goAbsolute(target, check, side = null) {
    const keys = Object.keys(target);
    if (!keys.length) return;
    check();
    if (this.relCur.pan || this.relCur.tilt || this.relBusy) await this._relHalt();
    await this._idle(); // prima finisce quello che era già partito
    check();
    const tol = (k) => this._tolOf(k);
    const near = (v, k) => num(v) && Math.abs(v - target[k]) <= tol(k);
    // valore accanto a quello giusto: un passo della griglia, verso il centro della corsa
    const kickOf = (k) => {
      const a = this.axes[k];
      const inc = a.step > 0 ? a.step : (a.max - a.min) / 1000;
      if (side && side[k]) {
        const v = target[k] + side[k] * inc;
        if (v >= a.min && v <= a.max) return quantize(a, v);
      }
      const up = target[k] + inc <= a.max && (target[k] - inc < a.min || target[k] <= (a.min + a.max) / 2);
      return quantize(a, target[k] + (up ? inc : -inc));
    };
    let pre = null;
    try { pre = await this.link.settings(); } catch (_) { pre = null; }
    check();
    const kick = keys.filter((k) => near(this.last[k], k) || (pre && near(pre[k], k)));
    const missing = (st) => keys.filter((k) => num(st[k]) && Math.abs(st[k] - target[k]) > tol(k));
    const sameAs = (a, b) => keys.every((k) => a[k] === b[k]);
    const deadline = Date.now() + this.tm.confirmMs;
    Object.assign(this.pos, target);
    this.absMoving = true;
    try {
      if (kick.length) {
        const first = { ...target };
        for (const k of kick) first[k] = kickOf(k);
        this._send(first);
        await this._idle();
        await sleep(this.tm.kickGapMs);
        check();
      }
      this._send({ ...target });
      await this._idle();
      let prev = null;
      let resent = 0;
      let resentAt = Date.now();
      for (;;) {
        check();
        let st = null;
        // eslint-disable-next-line no-await-in-loop
        try { st = await this.link.settings(); } catch (_) { st = null; }
        check();
        if (!st) return null; // la camera non comunica la posizione
        const miss = missing(st);
        if (!miss.length) return st; // arrivata (o così dice la camera)
        if (Date.now() >= deadline) {
          this.emit('trace', 'i', t('uvc.notArrived'));
          return st;
        }
        // camera ferma ma non sul punto giusto: alcune camere USB, mentre la testa si muove,
        // scartano i valori arrivati subito dopo il primo (va in orizzontale ma non in altezza),
        // altre ignorano il valore che hanno già. Si rimanda UN asse alla volta, a turno tra quelli
        // che mancano, passando dal valore accanto.
        if (prev && sameAs(st, prev) && resent < this.tm.maxResend && Date.now() - resentAt >= this.tm.resendGapMs) {
          const k = miss[resent % miss.length];
          // a turno con e senza spinta, con una pausa che cresce: se la camera scarta il valore giusto
          // perché è ancora in viaggio verso quello «accanto», il tentativo dopo lo manda da solo
          const withKick = Math.floor(resent / miss.length) % 2 === 0;
          const gap = this.tm.kickGapMs * (1 + resent);
          resent += 1;
          if (withKick) {
            this._send({ [k]: kickOf(k) });
            // eslint-disable-next-line no-await-in-loop
            await this._idle();
            // eslint-disable-next-line no-await-in-loop
            await sleep(gap);
            check();
          }
          this._send({ [k]: target[k] });
          // eslint-disable-next-line no-await-in-loop
          await this._idle();
          resentAt = Date.now();
          prev = null;
          // eslint-disable-next-line no-await-in-loop
          await sleep(this.tm.confirmEveryMs);
          continue;
        }
        prev = st;
        // eslint-disable-next-line no-await-in-loop
        await sleep(this.tm.confirmEveryMs);
      }
    } finally {
      this.absMoving = false;
      for (const k of keys) this.last[k] = target[k];
    }
  }

  _tolOf(k) {
    const a = this.axes[k];
    const p = this.profile && this.profile.tol;
    if (p && num(p[k])) return p[k];
    if (this.echo && k === 'zoom') return Math.max(a.step > 0 ? a.step : 1, (a.max - a.min) * 0.01) * 1.01; // arriva a ±1 passo
    // meno di un passo della griglia: un valore «accanto» (la spinta) non deve contare come arrivato.
    // Se la camera si muove davvero solo a passi più grossi (passo del clic cresciuto), metà di quello.
    const real = (k === 'pan' || k === 'tilt') && num(this.goodInc[k]) ? this.goodInc[k] * 0.5 : 0;
    return Math.max(a.step > 0 ? a.step * 0.5 : Math.max((a.max - a.min) * 0.002, 1e-6), real);
  }

  // Arrivo dallo stesso verso: null se spento nelle Impostazioni, altrimenti di quanto si passa oltre
  _approach() {
    const g = typeof this.opts.getApproach === 'function' ? this.opts.getApproach() : null;
    if (g && g.on === false) return null;
    const b = (this.profile && this.profile.backlash) || {};
    if (g && g.on === 'auto' && !b.pan && !b.tilt) return null; // nessun gioco misurato: arrivo diretto
    const out = {};
    for (const k of ['pan', 'tilt']) {
      const a = this.axes[k];
      if (!a) continue;
      out[k] = Math.max(2 * this._minInc(k), (a.max - a.min) * 0.006, 2 * (b[k] || 0));
    }
    return out;
  }

  // Richiamo in sequenza: un gruppo alla volta (zoom / pan-tilt), pan/tilt dallo stesso verso,
  // controllo finale di tutti gli assi. Ritorna { verified, misses: [{ axis, off }] }.
  async _goSeq(target, check, approach) {
    const t0 = Date.now();
    const pt = {};
    for (const k of ['pan', 'tilt']) if (k in target) pt[k] = target[k];
    const hasPt = Object.keys(pt).length > 0;
    const hasZoom = 'zoom' in target;
    let pre = null;
    try { pre = await this.link.settings(); } catch (_) { pre = null; }
    check();
    const order = (this.profile && this.profile.recall && this.profile.recall.order) || 'auto';
    const zoomNow = pre && num(pre.zoom) ? pre.zoom : this.last.zoom;
    let plan;
    if (order === 'parallel') plan = ['all'];
    else if (order === 'zoomFirst') plan = ['zoom', 'pt'];
    else if (order === 'moveFirst') plan = ['pt', 'zoom'];
    else plan = hasZoom && num(zoomNow) && target.zoom < zoomNow ? ['zoom', 'pt'] : ['pt', 'zoom'];
    const ap = approach === false ? null : this._approach();
    if (ap && plan[0] === 'all') plan = ['pt', 'zoom'];
    const goPt = async () => {
      if (!hasPt) return;
      if (ap) {
        // prima un po' oltre dalla parte opposta al verso d'arrivo, poi sul punto: l'ultimo tratto è
        // sempre nello stesso verso (quello del salvataggio), qualunque sia la partenza
        const first = {};
        for (const k of Object.keys(pt)) {
          const dir = (approach && approach[k]) || 1;
          first[k] = quantize(this.axes[k], pt[k] - dir * ap[k]);
          this.lastDir[k] = dir;
        }
        this.emit('trace', 'i', t('uvc.approach', { pan: first.pan, tilt: first.tilt }));
        await this._goAbsolute(first, check);
      }
      // la spinta (valore accanto) arriva dalla stessa parte del verso d'arrivo
      const side = {};
      for (const k of Object.keys(pt)) side[k] = -((approach && approach[k]) || 1);
      await this._goAbsolute(pt, check, ap ? side : null);
    };
    const steps = [];
    for (const g of plan) {
      const s0 = Date.now();
      if (g === 'all') await this._goAbsolute({ ...target }, check);
      else if (g === 'pt') await goPt();
      else if (hasZoom) await this._goAbsolute({ zoom: target.zoom }, check);
      steps.push(`${g} ${((Date.now() - s0) / 1000).toFixed(1)} s`);
    }
    // controllo finale: un comando successivo può aver spostato un asse già arrivato
    let misses = [];
    let st = null;
    for (let round = 0; round < 2; round += 1) {
      try { st = await this.link.settings(); } catch (_) { st = null; }
      check();
      if (!st) return { verified: false, misses: [] };
      misses = Object.keys(target).filter((k) => num(st[k]) && Math.abs(st[k] - target[k]) > this._tolOf(k))
        .map((k) => ({ axis: k, off: Math.round((st[k] - target[k]) * 100) / 100 }));
      if (!misses.length || round === 1) break;
      if (misses.some((m) => m.axis === 'zoom')) await this._goAbsolute({ zoom: target.zoom }, check);
      if (misses.some((m) => m.axis !== 'zoom')) await goPt();
    }
    const detail = misses.length ? misses.map((m) => `${m.axis} ${m.off > 0 ? '+' : ''}${m.off}`).join(', ') : 'ok';
    this.emit('trace', 'i', t('uvc.recallDone', { ms: ((Date.now() - t0) / 1000).toFixed(1), steps: steps.join(' → '), detail }));
    this.emit('trace', 'i', t('trace.savedRead', {
      saved: Object.entries(target).map(([k, v]) => `${k} ${v}`).join(' '),
      read: st ? Object.keys(target).map((k) => `${k} ${st[k]}`).join(' ') : '—',
    }));
    return { verified: true, misses };
  }

  // STOP durante un richiamo: la camera USB ha già ricevuto la posizione finale; se comunica dove
  // si trova davvero, le si rimanda quel punto così si ferma lì
  async _halt() {
    try {
      const st = await this.link.settings();
      const out = {};
      for (const k of AXES) {
        if (this.axes[k] && st && num(st[k])) out[k] = quantize(this.axes[k], st[k]);
      }
      if (Object.keys(out).length && this.ready) {
        Object.assign(this.pos, out);
        this._send(out);
      }
    } catch (_) { /* camera persa: ci pensa _lost */ }
  }

  // controllo per i richiami: annullato (STOP, Home, comando manuale) o camera persa
  _checker(gen, cancelled) {
    return () => {
      if (!this.ready) throw new Error(this.detail || t('uvc.notConnected'));
      if (this.gen !== gen || (cancelled && cancelled())) throw cancelledError();
    };
  }

  home() {
    if (!this.ready) return Promise.resolve();
    this._stopMotion();
    this.gen += 1;
    const target = {};
    for (const k of ['pan', 'tilt']) {
      const a = this.axes[k];
      // centro: 0 se la camera lo prevede (quasi sempre), altrimenti metà corsa
      if (a) target[k] = quantize(a, a.min <= 0 && a.max >= 0 ? 0 : (a.min + a.max) / 2);
    }
    if (this.axes.zoom) target.zoom = quantize(this.axes.zoom, this.axes.zoom.min);
    const check = this._checker(this.gen, null);
    const run = this.echo ? this._goEcho(target, check) : this._goSeq(target, check, null);
    return run.catch((e) => {
      if (!e || e.code !== 'CANCELLED') this.emit('log', e && e.message ? e.message : String(e));
    });
  }

  // Salvataggio: si rilegge SEMPRE la posizione dalla camera (mai i valori ricordati da PTZ Hub).
  // Se la camera non la comunica si dà errore, invece di salvare coordinate forse vecchie.
  // Modalità sviluppo: una lettura così com'è, senza fermare la camera né aspettarla ferma
  // (per guardare dalla rete cosa dichiara la camera anche mentre si muove o dopo il telecomando)
  async readRaw() {
    this._ensureReady();
    return { kind: 'usb', ...(await this.link.settings()) };
  }

  async getPosition() {
    this._ensureReady();
    if (this.relCur.pan || this.relCur.tilt || this.relBusy) await this._relHalt();
    if (this.echo) await this._echoWait(null, ['pan', 'tilt'], 15000); // i passi in viaggio finiscono
    await this._idle();
    // si aspetta che la testa sia ferma: due letture uguali di fila
    let s = null;
    const end = Date.now() + this.tm.stillMs;
    for (let prev = null; ;) {
      try { s = await this.link.settings(); } catch (_) { s = null; }
      if (!s) break;
      if (prev && AXES.every((k) => !this.axes[k] || s[k] === prev[k])) break;
      if (Date.now() > end) throw Object.assign(new Error(t('save.notStill')), { code: 'NOTSTILL' });
      prev = s;
      // eslint-disable-next-line no-await-in-loop
      await sleep(this.tm.stillGapMs);
    }
    if (this.echo && s) this._noteZoom(s.zoom);
    const out = { kind: 'usb' };
    // pan e tilt letti sono l'ultimo comando, ma la testa è stata mossa col telecomando: chi salva lo deve sapere
    if (this.echo && (this.headMoved.pan || this.headMoved.tilt)) out.unsure = true;
    for (const k of AXES) {
      const a = this.axes[k];
      if (!a) continue;
      if (!s || !num(s[k])) throw new Error(t('uvc.noRead'));
      out[k] = s[k];
      if (!this.loopTimer && !this.slowTok) { this.pos[k] = out[k]; this.last[k] = quantize(a, out[k]); }
    }
    const mode = typeof s.focusMode === 'string' ? s.focusMode : (this.focusAuto ? 'continuous' : 'manual');
    const dist = num(s.focusDistance) ? s.focusDistance : this.pos.focusDistance;
    // fuoco fisso (manuale o «rapido») salvato come distanza, se la camera la comunica
    const manual = mode === 'manual' || (mode === 'single-shot' && !!this.axes.focusDistance);
    out.focusAuto = !(manual && this.axes.focusDistance && num(dist));
    out.focus = out.focusAuto ? null : dist;
    this.focusAuto = !manual;
    if (this.axes.pan || this.axes.tilt) out.approach = { pan: this.lastDir.pan || 1, tilt: this.lastDir.tilt || 1 };
    return out;
  }

  async gotoPosition(pos, speed01 = 1, cancelled = null) {
    if (!pos || pos.kind !== 'usb') throw new Error(t('uvc.incompatible'));
    this._ensureReady();
    this._stopMotion();
    this.gen += 1;
    const check = this._checker(this.gen, cancelled);
    const target = {};
    for (const k of AXES) {
      if (this.axes[k] && num(pos[k])) target[k] = quantize(this.axes[k], pos[k]);
    }
    if (!Object.keys(target).length) throw new Error(t('uvc.noPtz'));
    // la camera USB va alla sua velocità: speed01 non serve
    const res = this.echo ? await this._goEcho(target, check, { reRecall: !!pos.reRecall }) : await this._goSeq(target, check, pos.noApproach ? false : (pos.approach || null));
    // fuoco alla fine, come la camera era al salvataggio. Si manda sempre: col tasto FOCUS del
    // telecomando la camera può essere passata in manuale (o in automatico) senza che PTZ Hub lo sappia
    const modes = this.axes.focusModes;
    if (pos.focusAuto === false && num(pos.focus) && this.axes.focusDistance) {
      const d = quantize(this.axes.focusDistance, pos.focus);
      check();
      this._send({ focusMode: 'manual', focusDistance: d });
      this.pos.focusDistance = d;
      this.last.focusDistance = d;
      this.focusAuto = false;
      await this._idle();
    } else if (pos.focusAuto === true && modes.includes('continuous')) {
      // (senza focusAuto, come per «Centra qui», il fuoco non si tocca)
      check();
      this._send({ focusMode: 'continuous' });
      this.focusAuto = true;
      await this._idle();
    }
    return res;
  }

  // le camere USB non hanno memorie interne
  async saveSlot() { throw new Error(t('uvc.noSlots')); }

  async recallSlot() { throw new Error(t('uvc.noSlots')); }
}

module.exports = { UvcCamera, TIMING, errorText };
