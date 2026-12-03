'use strict';
// Driver USB (UVC) con un track finto: incrementi, limiti, STOP, richiamo, annullamento,
// camera senza pan/tilt/zoom, camera occupata o scollegata, centro operativo.
const assert = require('assert');
const { EventEmitter } = require('events');
const { UvcCamera } = require('../src/main/uvc');
const { analyzeCaps, quantize, classifyError } = require('../src/shared/uvc-caps');
const { Hub } = require('../src/main/hub');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
const ok = (name) => { pass += 1; console.log(`  ok  ${name}`); };

// Track finto con le regole di MediaStreamTrack: un insieme «advanced» che non si può
// soddisfare (valore fuori dai limiti, asse che non c'è) viene ignorato per intero.
class FakeTrack {
  constructor(caps, settings) {
    this.caps = caps;
    this.cur = { ...settings };
    this.readyState = 'live';
  }

  getCapabilities() { return JSON.parse(JSON.stringify(this.caps)); }

  getSettings() { return { ...this.cur }; }

  async applyConstraints(c) {
    for (const set of (c && c.advanced) || []) {
      const okSet = Object.entries(set).every(([k, v]) => {
        const cap = this.caps[k];
        if (!cap) return false;
        if (Array.isArray(cap)) return cap.includes(v);
        return typeof v === 'number' && v >= cap.min && v <= cap.max;
      });
      if (okSet) Object.assign(this.cur, set);
      else this.ignored = (this.ignored || 0) + 1;
    }
  }
}

// collegamento finto (come la finestra nascosta): apre il track e gli passa i valori
class FakeLink extends EventEmitter {
  constructor({ caps = PTZ_CAPS, settings = START, openError = null, applyDelay = 0 } = {}) {
    super();
    this.caps = caps;
    this.start = settings;
    this.openError = openError;
    this.applyDelay = applyDelay;
    this.applied = [];
    this.opens = 0;
    this.closes = 0;
    this.inflight = 0;
    this.maxInflight = 0;
    this.track = null;
  }

  async open() {
    this.opens += 1;
    if (this.openError) {
      const e = new Error(this.openError.message || this.openError.name);
      e.name = this.openError.name;
      throw e;
    }
    this.track = new FakeTrack(this.caps, this.start);
    return { deviceId: 'cam-1', label: 'Camera finta', caps: this.track.getCapabilities(), settings: this.track.getSettings() };
  }

  async apply(v) {
    // camera che di un comando con più assi prende solo il primo (link.firstOnly)
    if (this.firstOnly && this.track) {
      const keys = Object.keys(v).filter((k) => ['pan', 'tilt', 'zoom'].includes(k));
      if (keys.length > 1) {
        const keep = { [keys[0]]: v[keys[0]] };
        this.applied.push({ ...v, partial: true });
        await this.track.applyConstraints({ advanced: [keep] });
        return this.track.getSettings();
      }
    }
    // camera che scarta i comandi di posizione mentre la testa si muove (link.drop = quanti)
    if (this.drop > 0 && this.track && (v.pan !== undefined || v.tilt !== undefined || v.zoom !== undefined)) {
      this.drop -= 1;
      this.applied.push({ ...v, dropped: true });
      return this.track.getSettings();
    }
    // camera che si muove per busyMs dopo un comando di posizione e intanto scarta gli altri;
    // gioco meccanico (backlash): dove guarda davvero resta indietro nel verso dell'ultimo movimento
    const posKeys = Object.keys(v).filter((k) => ['pan', 'tilt', 'zoom'].includes(k));
    if (this.busyMs && this.track && posKeys.length) {
      if (Date.now() < (this.busyUntil || 0)) {
        this.applied.push({ ...v, dropped: true, at: Date.now() });
        return this.track.getSettings();
      }
      this.busyUntil = Date.now() + this.busyMs;
    }
    if (this.track) {
      this.dir = this.dir || { pan: 1, tilt: 1 };
      for (const k of ['pan', 'tilt']) if (typeof v[k] === 'number' && v[k] !== this.track.cur[k]) this.dir[k] = Math.sign(v[k] - this.track.cur[k]);
    }
    this.inflight += 1;
    this.maxInflight = Math.max(this.maxInflight, this.inflight);
    try {
      if (this.applyDelay) await sleep(this.applyDelay);
      if (!this.track) { const e = new Error('no track'); e.name = 'NotFoundError'; throw e; }
      this.applied.push({ ...v, at: Date.now() });
      await this.track.applyConstraints({ advanced: [v] });
      return this.track.getSettings();
    } finally {
      this.inflight -= 1;
    }
  }

  async settings() { return this.track.getSettings(); }

  async close() { this.closes += 1; this.track = null; }

  destroy() { this.destroyed = true; }

  get cur() { return this.track ? this.track.cur : null; }

  // dove guarda davvero la camera con il gioco meccanico
  view() {
    const b = this.backlash || 0;
    const d = this.dir || { pan: 1, tilt: 1 };
    return { pan: this.track.cur.pan - (b / 2) * d.pan, tilt: this.track.cur.tilt - (b / 2) * d.tilt };
  }
}

const PTZ_CAPS = {
  pan: { min: -170, max: 170, step: 1 },
  tilt: { min: -30, max: 90, step: 1 },
  zoom: { min: 100, max: 400, step: 1 },
  focusMode: ['manual', 'continuous', 'single-shot'],
  focusDistance: { min: 0, max: 100, step: 1 },
  width: { min: 1, max: 1920 },
};
const START = { pan: 0, tilt: 0, zoom: 100, focusMode: 'continuous', focusDistance: 50 };

// tempi accorciati: pan/tilt tutta la corsa (340) in 0,5 s alla velocità 1
const TIMING = { tickMs: 10, ptFullS: 0.5, zoomFullS: 0.5, focusFullS: 0.5, retryMs: 60, confirmEveryMs: 20, confirmMs: 1500, resendGapMs: 30, kickGapMs: 20, stepSettleMs: 20 };

async function makeCam(linkOpts, camOpts = {}) {
  const link = new FakeLink(linkOpts);
  // arrivo dallo stesso verso spento qui (conta i comandi); provato a parte nella prova 17
  const cam = new UvcCamera({ deviceId: 'cam-1', label: 'Camera finta', link, timing: TIMING, getApproach: () => ({ on: false }), ...camOpts });
  const statuses = [];
  const logs = [];
  cam.on('status', (s) => statuses.push(s));
  cam.on('log', (m) => logs.push(m));
  await cam.connect();
  return { cam, link, statuses, logs };
}

const onGrid = (v, min, step) => Math.abs(((v - min) / step) - Math.round((v - min) / step)) < 1e-9;

(async () => {
  // 0. capacità ed errori
  const a = analyzeCaps(PTZ_CAPS);
  assert.ok(a.pan && a.tilt && a.zoom && a.focusDistance && a.move && a.any);
  const z = analyzeCaps({ zoom: { min: 0, max: 10, step: 1 } });
  assert.ok(!z.move && z.any && !z.pan && z.zoom);
  const none = analyzeCaps({ width: { min: 1, max: 1920 }, focusMode: ['continuous'], focusDistance: { min: 0, max: 1 } });
  assert.ok(!none.any && !none.focusDistance, 'senza fuoco manuale la distanza non serve');
  assert.ok(!analyzeCaps({ pan: { min: 5, max: 5 } }).pan, 'intervallo vuoto = asse assente');
  assert.strictEqual(quantize({ min: 100, max: 400, step: 3 }, 401), 400);
  assert.strictEqual(quantize({ min: 100, max: 400, step: 7 }, 401), 394, 'mai oltre il massimo');
  assert.strictEqual(quantize({ min: 100, max: 400, step: 7 }, 105), 107);
  assert.strictEqual(quantize({ min: -648000, max: 648000, step: 3600 }, 5000), 3600);
  assert.strictEqual(classifyError({ name: 'NotReadableError' }), 'busy');
  assert.strictEqual(classifyError({ name: 'OverconstrainedError' }), 'notfound');
  assert.strictEqual(classifyError({ name: 'NotAllowedError' }), 'denied');
  ok('capacità, griglia della camera, cause degli errori');

  // 1. collegamento: camera con pan, tilt e zoom
  let { cam, link, statuses } = await makeCam();
  assert.strictEqual(cam.state, 'connected');
  assert.deepStrictEqual(statuses.map((s) => s.state), ['connecting', 'connected']);
  ok('camera con pan/tilt/zoom: connessa');

  // 2. movimento continuo: la posizione cresce con il tempo e con la velocità, sulla griglia
  cam.move(0.5, 0);
  await sleep(150);
  cam.move(0, 0);
  const p1 = link.cur.pan;
  assert.ok(p1 > 20 && p1 < 130, `pan dopo 150 ms a metà velocità: ${p1}`);
  assert.ok(link.applied.every((v) => v.pan === undefined || Number.isInteger(v.pan)), 'valori sulla griglia (passo 1)');
  assert.strictEqual(link.track.ignored || 0, 0, 'nessun valore fuori dai limiti');
  // STOP: gli incrementi si fermano subito
  await sleep(30);
  const n = link.applied.length;
  await sleep(120);
  assert.strictEqual(link.applied.length, n, 'dopo lo stop non parte più niente');
  ok(`pan continuo a velocità proporzionale (${p1}) e stop immediato`);

  // 3. limiti: il pan si ferma al massimo e al minimo, il tilt verso l'alto
  cam.move(1, 1);
  await sleep(700);
  assert.strictEqual(link.cur.pan, 170);
  assert.strictEqual(link.cur.tilt, 90);
  cam.move(-1, -1);
  await sleep(900);
  cam.stopAll();
  assert.strictEqual(link.cur.pan, -170);
  assert.strictEqual(link.cur.tilt, -30);
  assert.strictEqual(link.track.ignored || 0, 0);
  ok('limiti min/max rispettati (pan ±170, tilt −30…90)');

  // 4. zoom continuo e fuoco: zoom(0) ferma; il fuoco passa in manuale e si muove
  cam.zoom(1);
  await sleep(120);
  cam.zoom(0);
  const z1 = link.cur.zoom;
  assert.ok(z1 > 140 && z1 < 260, `zoom ${z1}`);
  await sleep(80);
  assert.strictEqual(link.cur.zoom, z1);
  cam.focus(-1);
  await sleep(100);
  cam.focus(0);
  assert.strictEqual(link.cur.focusMode, 'manual');
  assert.ok(link.cur.focusDistance < 50, `fuoco ${link.cur.focusDistance}`);
  cam.setFocusAuto(true);
  await sleep(20);
  assert.strictEqual(link.cur.focusMode, 'continuous');
  cam.focusOnePush();
  await sleep(20);
  assert.strictEqual(link.cur.focusMode, 'single-shot');
  ok('zoom continuo con stop; fuoco manuale, automatico e rapido');

  // 5. posizione letta e richiamo esatto (veloce = un solo comando; lento = a passi)
  cam.move(0.6, 0.4);
  cam.zoom(0.5);
  await sleep(120);
  cam.stopAll();
  await sleep(30);
  const pos = await cam.getPosition();
  assert.strictEqual(pos.kind, 'usb');
  assert.deepStrictEqual([pos.pan, pos.tilt, pos.zoom], [link.cur.pan, link.cur.tilt, link.cur.zoom]);
  cam.move(-1, -1);
  cam.zoom(-1);
  await sleep(150);
  cam.stopAll();
  await sleep(20);
  let before = link.applied.length;
  await cam.gotoPosition(pos, 1);
  assert.deepStrictEqual([link.cur.pan, link.cur.tilt, link.cur.zoom], [pos.pan, pos.tilt, pos.zoom]);
  const moves = (from) => link.applied.slice(from).filter((v) => v.pan !== undefined).length;
  assert.strictEqual(moves(before), 1, 'velocità 100%: un solo comando');
  // (tilt diverso da quello salvato: con un asse già al valore giusto partirebbe prima la «spinta»)
  await cam.gotoPosition({ kind: 'usb', pan: -100, tilt: pos.tilt + 7, zoom: 100, focusAuto: true }, 1);
  before = link.applied.length;
  await cam.gotoPosition(pos, 0.5);
  assert.deepStrictEqual([link.cur.pan, link.cur.tilt, link.cur.zoom], [pos.pan, pos.tilt, pos.zoom]);
  assert.strictEqual(moves(before), 1, 'anche a velocità ridotta: un solo comando assoluto, niente passi dalla posizione attuale');
  // la camera perde il comando mentre si muove: si rimanda (un asse alla volta) finché non è sul punto salvato
  link.drop = 2;
  before = link.applied.length;
  await cam.gotoPosition({ kind: 'usb', pan: 50, tilt: 20, zoom: 250 }, 1);
  assert.deepStrictEqual([link.cur.pan, link.cur.tilt, link.cur.zoom], [50, 20, 250], JSON.stringify(link.applied.slice(before)));
  const resends = link.applied.slice(before + 1);
  assert.ok(resends.every((v) => Object.keys(v).filter((k) => k !== 'dropped' && k !== 'at').length === 1), `rinvii di un asse alla volta: ${JSON.stringify(resends)}`);
  // camera che di un comando con più assi prende solo il primo (la Tenveo: va in orizzontale, non in altezza)
  link.firstOnly = true;
  before = link.applied.length;
  await cam.gotoPosition({ kind: 'usb', pan: -60, tilt: -25, zoom: 120 }, 1);
  link.firstOnly = false;
  assert.deepStrictEqual([link.cur.pan, link.cur.tilt, link.cur.zoom], [-60, -25, 120], `al primo clic arriva anche in altezza: ${JSON.stringify(link.applied.slice(before))}`);
  ok(`richiamo esatto pan ${pos.pan} tilt ${pos.tilt} zoom ${pos.zoom}: sempre la posizione salvata, rimandata se la camera la perde`);

  // 6. fuoco salvato in manuale: al richiamo torna la distanza
  cam.setFocusAuto(false);
  cam.focus(1);
  await sleep(60);
  cam.focus(0);
  await sleep(20);
  const pf = await cam.getPosition();
  assert.strictEqual(pf.focusAuto, false);
  assert.ok(typeof pf.focus === 'number');
  cam.setFocusAuto(true);
  await sleep(20);
  await cam.gotoPosition(pf, 1);
  assert.strictEqual(link.cur.focusMode, 'manual');
  assert.strictEqual(link.cur.focusDistance, pf.focus);
  await cam.gotoPosition({ ...pf, focusAuto: true, focus: null }, 1);
  assert.strictEqual(link.cur.focusMode, 'continuous');
  ok('fuoco manuale salvato e richiamato');

  // 7. annullamento: cancelled() mentre si aspetta che la camera arrivi ferma tutto
  await cam.gotoPosition({ kind: 'usb', pan: -170, tilt: -30, zoom: 100 }, 1);
  link.drop = 1000; // camera che non arriva mai: il richiamo resta in attesa
  let stopNow = false;
  const pr = cam.gotoPosition({ kind: 'usb', pan: 170, tilt: 90, zoom: 400 }, 0.2, () => stopNow);
  await sleep(60);
  stopNow = true;
  await assert.rejects(pr, (e) => e.code === 'CANCELLED');
  const sent = link.applied.length;
  await sleep(100);
  assert.strictEqual(link.applied.length, sent, 'dopo l\'annullamento la camera non riceve altro');
  ok('richiamo annullato: nessun altro comando alla camera');

  // 8. STOP del driver e comando manuale interrompono un richiamo; Home
  let pr2 = cam.gotoPosition({ kind: 'usb', pan: -170, tilt: 0, zoom: 100 }, 0.2); // drop ancora attivo
  await sleep(60);
  cam.stopAll();
  await assert.rejects(pr2, (e) => e.code === 'CANCELLED');
  pr2 = cam.gotoPosition({ kind: 'usb', pan: 170, tilt: 0, zoom: 100 }, 0.2);
  await sleep(60);
  cam.move(0.3, 0);
  await assert.rejects(pr2, (e) => e.code === 'CANCELLED');
  cam.move(0, 0);
  link.drop = 0;
  await cam.home();
  assert.deepStrictEqual([link.cur.pan, link.cur.tilt, link.cur.zoom], [0, 0, 100]);
  ok('STOP e joystick fermano il richiamo; Home = pan 0, tilt 0, zoom minimo');

  // 9. inquadrature di altri protocolli e memorie della camera: errori chiari
  await assert.rejects(cam.gotoPosition({ kind: 'visca', pan: { raw: 1, digits: 4 } }), /USB/);
  await assert.rejects(cam.saveSlot(10), /memorie/);
  await assert.rejects(cam.recallSlot(10), /memorie/);
  ok('inquadratura VISCA e memorie della camera rifiutate con un messaggio chiaro');

  // 10. camera lenta: un solo comando alla volta, conta solo l'ultimo valore
  await cam.disconnect();
  assert.ok(link.destroyed, 'la finestra nascosta si chiude con la camera');
  ({ cam, link } = await makeCam({ applyDelay: 45 }));
  cam.move(1, 0);
  await sleep(300);
  cam.move(0, 0);
  await sleep(120);
  assert.strictEqual(link.maxInflight, 1);
  assert.ok(link.applied.length < 12, `comandi uniti: ${link.applied.length}`);
  assert.ok(link.cur.pan > 100, `la camera è comunque arrivata avanti: ${link.cur.pan}`);
  await cam.disconnect();
  ok(`camera lenta: un comando alla volta (${link.applied.length} invece di ~30)`);

  // 11. camera senza pan/tilt/zoom via USB: messaggio chiaro, camera rilasciata, comandi innocui
  ({ cam, link, statuses } = await makeCam({ caps: { width: { min: 1, max: 1920 }, focusMode: ['continuous'] }, settings: {} }));
  assert.strictEqual(cam.state, 'error');
  assert.strictEqual(statuses[statuses.length - 1].code, 'noptz');
  assert.match(cam.detail, /non accetta movimenti via USB.*VISCA\/ONVIF/);
  assert.strictEqual(link.closes, 1, 'camera rilasciata subito');
  cam.move(1, 1); cam.zoom(1); cam.focus(1); cam.setFocusAuto(false); cam.focusOnePush(); cam.stopAll();
  await cam.home();
  await sleep(50);
  assert.strictEqual(link.applied.length, 0);
  await assert.rejects(cam.getPosition(), /non accetta movimenti/);
  await assert.rejects(cam.gotoPosition({ kind: 'usb', pan: 0 }), /non accetta movimenti/);
  await sleep(150);
  assert.strictEqual(link.opens, 1, 'nessun nuovo tentativo: la camera non cambia');
  await cam.disconnect();
  ok('camera senza PTZ: «non accetta movimenti via USB», niente errori dai comandi');

  // 12. solo zoom: si usa lo zoom e lo si dice
  let logs;
  ({ cam, link, statuses, logs } = await makeCam({ caps: { zoom: { min: 0, max: 100, step: 1 } }, settings: { zoom: 0 } }));
  assert.strictEqual(cam.state, 'connected');
  assert.strictEqual(statuses[statuses.length - 1].code, 'zoomonly');
  assert.match(logs.join(' '), /solo lo zoom/);
  cam.move(1, 1);
  await sleep(60);
  assert.strictEqual(link.applied.length, 0, 'pan/tilt ignorati');
  cam.zoom(1);
  await sleep(100);
  cam.zoom(0);
  assert.ok(link.cur.zoom > 0);
  assert.ok(link.applied.every((v) => Object.keys(v).filter((k) => k !== 'at').join() === 'zoom'), 'solo valori di zoom');
  const pz = await cam.getPosition();
  assert.deepStrictEqual(Object.keys(pz).filter((k) => ['pan', 'tilt', 'zoom'].includes(k)), ['zoom']);
  await cam.gotoPosition({ kind: 'usb', pan: 10, tilt: 10, zoom: 30 }, 1);
  assert.strictEqual(link.cur.zoom, 30);
  await cam.disconnect();
  ok('camera con solo zoom: connessa, «solo lo zoom», pan/tilt ignorati');

  // 13. camera occupata (NotReadableError): spiegazione con OBS e nuovi tentativi
  ({ cam, link, statuses } = await makeCam({ openError: { name: 'NotReadableError', message: 'Could not start video source' } }));
  assert.strictEqual(cam.state, 'error');
  assert.strictEqual(cam.code, 'busy');
  assert.match(cam.detail, /OBS/);
  await sleep(150);
  assert.ok(link.opens >= 2, 'riprova da sola');
  assert.ok(statuses.filter((s) => s.state === 'connecting').length === 1, 'nei tentativi niente lampeggi');
  link.openError = null; // OBS ha lasciato la camera
  await sleep(250);
  assert.strictEqual(cam.state, 'connected');
  await cam.disconnect();
  ok('camera occupata da un altro programma: messaggio con OBS, poi si collega da sola');

  // 14. camera scollegata durante l'uso: «non risponde», poi torna; richiamo in corso fermato
  ({ cam, link } = await makeCam());
  link.drop = 1000; // richiamo in attesa che la camera arrivi
  const pr3 = cam.gotoPosition({ kind: 'usb', pan: 170, tilt: 0, zoom: 100 }, 0.2);
  await sleep(40);
  link.openError = { name: 'NotFoundError', message: 'Requested device not found' };
  link.track = null;
  link.emit('ended');
  await assert.rejects(pr3, /USB scollegato/);
  assert.strictEqual(cam.state, 'error');
  assert.strictEqual(cam.code, 'notfound');
  cam.move(1, 0); // comandi durante l'interruzione: nessun errore
  await sleep(100);
  assert.strictEqual(cam.state, 'error');
  link.openError = null;
  link.drop = 0;
  link.emit('devicechange');
  await sleep(700);
  assert.strictEqual(cam.state, 'connected');
  await cam.disconnect();
  ok('camera scollegata: stato «non risponde», riconnessione automatica');

  // 15. centro operativo con la camera USB: richiamo, STOP durante il richiamo, joystick diretto
  ({ cam, link } = await makeCam());
  const store = {
    settings: { camera: { protocol: 'usb', usbDeviceId: 'cam-1', name: 'Camera finta' }, recallSpeed: 0.3, moveSpeed: 0.6 },
    presets: [
      { id: 'a', name: 'A', pos: { kind: 'usb', pan: 120, tilt: 40, zoom: 300, focusAuto: true } },
      { id: 'b', name: 'B', pos: { kind: 'usb', pan: -120, tilt: -10, zoom: 150, focusAuto: true } },
    ],
  };
  const hub = new Hub({ store, getCamera: () => cam, getCamStatus: () => ({ state: cam.state, detail: cam.detail }) });
  assert.strictEqual(hub.state().camera.host, 'USB');
  assert.strictEqual((await hub.recallId('a', 1)).id, 'a');
  assert.deepStrictEqual([link.cur.pan, link.cur.tilt, link.cur.zoom], [120, 40, 300]);
  assert.strictEqual(hub.activeId, 'a');
  link.drop = 1000; // la camera non arriva subito: il richiamo è ancora in corso quando arriva STOP
  let rp = hub.recallId('b');
  await sleep(80);
  hub.stop();
  assert.strictEqual(await rp, null);
  assert.strictEqual(hub.activeId, 'a', 'dopo STOP «B» non diventa attiva');
  rp = hub.recallId('b');
  await sleep(80);
  cam.move(0.5, 0); // joystick della Regia: arriva direttamente alla camera
  assert.strictEqual(await rp, null);
  assert.strictEqual(hub.targetId, null, 'niente più «in arrivo»');
  cam.move(0, 0);
  link.drop = 0;
  hub.nudge('left', 100);
  await sleep(200);
  hub.zoomPulse('in', 100);
  await sleep(200);
  hub.home();
  await sleep(500);
  assert.deepStrictEqual([link.cur.pan, link.cur.tilt, link.cur.zoom], [0, 0, 100]);
  await cam.disconnect();
  ok('centro operativo: richiamo, STOP, joystick, impulsi e Home con la camera USB');

  // 16. camera mossa col telecomando (o da OBS) senza passare da PTZ Hub: il passo e il
  //     movimento partono dalla posizione vera, non da quella ricordata; l'asse fermo parte
  //     insieme al suo valore vero (in UVC pan e tilt sono un solo controllo)
  {
    const { cam, link } = await makeCam({}, { timing: { ...TIMING, resyncAfterMs: 50 } });
    await sleep(80);
    link.track.cur.pan = 60; // telecomando: la testa è andata a destra e in basso
    link.track.cur.tilt = -20;
    link.applied = [];
    await cam.stepMove(1, 0);
    await cam._idle();
    assert.deepStrictEqual((({ at, ...x }) => x)(link.applied[0]), { pan: 61, tilt: -20 }, `passo dalla posizione vera, tilt fermo: ${JSON.stringify(link.applied)}`);
    assert.strictEqual(link.cur.tilt, -20, 'il tilt non si sposta');
    // un altro passo subito dopo: valgono i valori appena mandati, senza rileggere
    await cam.stepMove(1, 0);
    await cam._idle();
    assert.deepStrictEqual((({ at, ...x }) => x)(link.applied[1]), { pan: 62 }, 'secondo passo: solo il pan');
    // di nuovo il telecomando, poi movimento continuo verso sinistra
    await sleep(80);
    link.track.cur.pan = -40;
    link.track.cur.tilt = 10;
    link.applied = [];
    cam.move(-0.5, 0);
    await sleep(60);
    cam.move(0, 0);
    await cam._idle();
    const first = link.applied[0];
    assert.ok(first && first.pan <= -40 && first.pan > -60 && first.tilt === 10, `il movimento parte da -40 col tilt vero: ${JSON.stringify(link.applied)}`);
    assert.ok(link.applied.every((v) => v.tilt === undefined || v.tilt === 10), 'il tilt resta fermo');
    // STOP durante la rilettura: il passo non parte
    await sleep(80);
    link.applied = [];
    const pending = cam.stepMove(0, 1);
    cam.stopAll();
    await pending;
    await cam._idle();
    assert.strictEqual(link.applied.length, 0, 'STOP prima della rilettura: nessun passo');
    cam.close && cam.close();
    ok('camera mossa col telecomando: si riparte dalla posizione vera, l\'altro asse non salta');
  }

  // 17. Gioco meccanico e comandi scartati mentre la testa si muove: la stessa inquadratura richiamata
  //     da quattro partenze diverse inquadra lo stesso punto (pan, tilt, zoom entro la tolleranza);
  //     zoom e pan/tilt mai nello stesso comando; si allarga prima e si stringe dopo
  {
    const { cam, link } = await makeCam({}, { getApproach: () => ({ on: true }) });
    link.busyMs = 60;
    link.backlash = 4;
    // l'utente arriva sull'inquadratura muovendo verso sinistra e in basso, poi salva
    link.track.cur = { ...link.track.cur, pan: 80, tilt: 30, zoom: 260 };
    cam.move(-0.3, -0.3);
    await sleep(60);
    cam.move(0, 0);
    await sleep(120);
    const saved = await cam.getPosition();
    assert.deepStrictEqual(saved.approach, { pan: -1, tilt: -1 });
    const view0 = link.view();
    const starts = [{ pan: -150, tilt: -25, zoom: 100 }, { pan: 160, tilt: 85, zoom: 400 }, { pan: -100, tilt: 80, zoom: 380 }, { pan: 150, tilt: -20, zoom: 120 }];
    const views = [];
    for (const st of starts) {
      Object.assign(link.track.cur, st);
      link.dir = { pan: st.pan > saved.pan ? -1 : 1, tilt: st.tilt > saved.tilt ? -1 : 1 };
      const from = link.applied.length;
      // eslint-disable-next-line no-await-in-loop
      const r = await cam.gotoPosition(saved, 1);
      assert.ok(r.misses.length === 0, JSON.stringify(r));
      assert.deepStrictEqual([link.cur.pan, link.cur.tilt, link.cur.zoom], [saved.pan, saved.tilt, saved.zoom], `letto da ${JSON.stringify(st)}`);
      const v = link.view();
      views.push(`${v.pan}/${v.tilt}`);
      assert.ok(Math.abs(v.pan - view0.pan) <= 1 && Math.abs(v.tilt - view0.tilt) <= 1, `inquadra lo stesso punto da ${JSON.stringify(st)}: ${JSON.stringify(v)} invece di ${JSON.stringify(view0)}`);
      const sent = link.applied.slice(from).filter((x) => !x.dropped);
      assert.ok(sent.every((x) => !('zoom' in x) || (!('pan' in x) && !('tilt' in x))), `zoom mai insieme a pan/tilt: ${JSON.stringify(sent)}`);
      const iz = sent.findIndex((x) => 'zoom' in x);
      const ip = sent.findIndex((x) => 'pan' in x || 'tilt' in x);
      if (st.zoom > saved.zoom) assert.ok(iz >= 0 && iz < ip, 'allargare: prima lo zoom');
      else assert.ok(iz > ip, 'stringere: prima lo spostamento');
    }
    // inquadratura di cui manca un asse: richiamo del resto, niente errore
    const r2 = await cam.gotoPosition({ kind: 'usb', pan: 10, tilt: 5 }, 1);
    assert.ok(r2.verified && link.cur.pan === 10 && link.cur.tilt === 5);
    await cam.disconnect();
    ok(`gioco meccanico + comandi scartati: da quattro partenze stesso punto (${views.join(', ')})`);
  }

  // 18. Lento tenuto: passi minimi a ritmo regolare e stretto (non uno ogni 0,6 s), stop al rilascio
  {
    const T = { ...TIMING };
    delete T.slowStepMs;
    const { cam, link } = await makeCam({}, { timing: T });
    await sleep(50);
    link.applied = [];
    cam.move(0.03, 0);
    await sleep(1300);
    cam.move(0, 0);
    await cam._idle();
    const pans = link.applied.filter((x) => 'pan' in x);
    const gaps = pans.slice(1).map((x, i) => x.at - pans[i].at);
    assert.ok(pans.length >= 4, `passi: ${pans.length}`);
    assert.ok(gaps.every((g) => g < 400), `ritmo regolare e stretto: ${gaps.join(', ')} ms`);
    assert.ok(pans.every((x, i) => i === 0 || x.pan > pans[i - 1].pan), 'sempre nello stesso verso, un passo alla volta');
    const n = link.applied.length;
    await sleep(500);
    assert.strictEqual(link.applied.length, n, 'fermo al rilascio');
    await cam.disconnect();
    ok(`Lento tenuto: ${pans.length} passi in 1,3 s, distanza ${Math.min(...gaps)}–${Math.max(...gaps)} ms`);
  }

  console.log(`uvc: ${pass} prove superate`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
