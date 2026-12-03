'use strict';
// Taratura automatica contro le camere finte: testa VISCA economica (velocità basse che non partono
// o vanno a scatti, comandi scartati in movimento, zona morta) e camera USB (aiuto finto di Windows).
// Profilo ricavato, camera riportata al punto di partenza, STOP che interrompe, profilo usato dai
// comandi (velocità di Lento risolte, passo del clic, ordine del richiamo).
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { createFakeCamera } = require('./fake-visca');
const { ViscaCamera } = require('../src/main/visca');
const { UvcCamera } = require('../src/main/uvc');
const { UvcNativeLink } = require('../src/main/uvc-native');
const { Hub } = require('../src/main/hub');
const { Store } = require('../src/main/store');
const MOTION = require('../src/shared/motion');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
const ok = (name) => { pass += 1; console.log(`  ok  ${name}`); };
const CAL_TIMING = { sampleMs: 60, driveMs: 480, zoomMs: 300, settleGapMs: 60 };
const VT = { pollMs: 50, startGraceMs: 300, readTimeoutMs: 400, stepWaitMs: 500 };

function tmpStore(camera) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptzhub-cal-'));
  const st = new Store(dir, null, 'prova');
  st.saveSettings({ camera });
  return st;
}

(async () => {
  // --- profilo e velocità: regolazione a mano > taratura > valori prudenti
  {
    const s = { camera: { protocol: 'visca-udp', host: '10.0.0.5', port: 1259 } };
    let r = MOTION.resolveSpeeds(s);
    assert.strictEqual(MOTION.viscaSpeeds(r.move.slow).pan, 3);
    assert.strictEqual(MOTION.viscaSpeeds(r.move.fast).pan, 12);
    assert.strictEqual(r.from.moveSlow, 'default');
    const key = MOTION.camKey(s.camera);
    s.camProfiles = { [key]: { speeds: { moveSlow: 5 / 24 } } };
    r = MOTION.resolveSpeeds(s);
    assert.strictEqual(MOTION.viscaSpeeds(r.move.slow).pan, 5);
    assert.strictEqual(r.from.moveSlow, 'profile');
    s.motion = { [key]: { moveSlow: 7 / 24, moveFast: null } };
    r = MOTION.resolveSpeeds(s);
    assert.strictEqual(MOTION.viscaSpeeds(r.move.slow).pan, 7);
    assert.strictEqual(r.from.moveSlow, 'manual');
    assert.strictEqual(r.from.moveFast, 'default');
    const sc = MOTION.scale('visca', 'move');
    assert.strictEqual(sc.fromFrac(sc.toFrac(4)), 4);
    assert.strictEqual(MOTION.usbStepCadence(0.03), 267);
    assert.strictEqual(MOTION.resolveSpeeds({ camera: { protocol: 'usb' } }).move.slow < MOTION.USB_STEP_BELOW, true);
    ok('velocità: regolazione a mano, poi taratura, poi valori prudenti (VISCA Lento 3, Veloce 12)');
  }

  // --- taratura VISCA su una testa economica
  {
    const fake = createFakeCamera({
      udpPort: 13401, tcpPort: 13402, sonyPort: 13403,
      cheap: { minSpeed: 2, smoothSpeed: 4, deadband: 3, unitsPerSpeed: 40, tiltUnitsPerSpeed: 30, zoomMinSpeed: 1 },
    });
    await sleep(80);
    const camera = { protocol: 'visca-udp', host: '127.0.0.1', port: 13401 };
    const store = tmpStore(camera);
    const cam = new ViscaCamera({ host: '127.0.0.1', port: 13401, mode: 'udp', timing: VT, getSpeeds: () => MOTION.resolveSpeeds(store.settings) });
    await cam.connect();
    await sleep(200);
    fake.place({ pan: 100, tilt: -40, zoom: 0x1200 });
    const start = fake.motor();
    const hub = new Hub({ store, getCamera: () => cam });
    const steps = [];
    // tempi della taratura accorciati
    const cal = require('../src/main/calibrate');
    Object.assign(cal.TIMING, CAL_TIMING);
    const t0 = Date.now();
    const r = await hub.calibrate((f, text) => steps.push([f, text]));
    const secs = (Date.now() - t0) / 1000;
    assert.ok(r.profile, JSON.stringify(r).slice(0, 300));
    const sm = r.profile.summary;
    assert.strictEqual(sm.panSlow, 4, `Lento = la più bassa regolare (sotto 2 non parte, 2–3 a scatti): ${JSON.stringify(r.report.pan.map((x) => [x.v, x.delta, x.regular]))}`);
    assert.strictEqual(sm.tiltSlow, 4, JSON.stringify(r.report.tilt.map((x) => [x.v, x.delta, x.regular, x.samples.join(" ")])));
    assert.ok(sm.panFast > sm.panSlow + 1, `Veloce ${sm.panFast}`);
    assert.ok(sm.zoomSlow >= 1, `zoom Lento ${sm.zoomSlow} (0 non parte)`);
    assert.strictEqual(r.profile.recall.order, 'auto', 'zoom durante il movimento scartato: un gruppo alla volta');
    assert.strictEqual(r.profile.step.pan, 4, `passo minimo oltre la zona morta: ${JSON.stringify(r.report.step)}`);
    assert.strictEqual(r.profile.completions, 'none');
    assert.ok(r.profile.tol.pan >= 2 && r.profile.tol.pan <= 4, `precisione ${JSON.stringify(r.profile.tol)}`);
    const end = fake.motor();
    assert.ok(Math.abs(end.pan - start.pan) <= 4 && Math.abs(end.tilt - start.tilt) <= 4 && Math.abs(end.zoom - start.zoom) <= 32, `torna dov'era: ${JSON.stringify(start)} -> ${JSON.stringify(end)}`);
    assert.ok(steps.length > 10 && steps[steps.length - 1][0] === 1, 'avanzamento');
    // profilo salvato e usato
    const key = MOTION.camKey(store.settings.camera);
    assert.strictEqual(store.settings.camProfiles[key].summary.panSlow, 4);
    const sp = MOTION.resolveSpeeds(store.settings);
    // un solo valore per pan e tilt: 5/24 dà pan 5 e tilt 4, così anche il tilt è sopra la soglia
    assert.deepStrictEqual([MOTION.viscaSpeeds(sp.move.slow).pan, MOTION.viscaSpeeds(sp.move.slow).tilt], [5, 4]);
    assert.strictEqual(sp.from.moveSlow, 'profile');
    assert.strictEqual(cam.profile.step.pan, 4, 'il driver usa il profilo nuovo');
    // STOP interrompe la taratura subito
    fake.place({ pan: 0, tilt: 0, zoom: 0x1000 });
    const pr = hub.calibrate();
    await sleep(700);
    hub.stop();
    const rc = await pr;
    assert.ok(rc.cancelled, 'interrotta');
    const m1 = fake.motor();
    await sleep(500);
    const m2 = fake.motor();
    assert.ok(Math.abs(m1.pan - m2.pan) < 1 && Math.abs(m1.tilt - m2.tilt) < 1, 'dopo STOP la camera resta ferma');
    assert.strictEqual(store.settings.camProfiles[key].summary.panSlow, 4, 'il profilo di prima resta');
    await cam.disconnect();
    fake.close();
    ok(`taratura VISCA in ${secs.toFixed(0)} s: Lento ${sm.panSlow}, Veloce ${sm.panFast}, zoom ${sm.zoomSlow}/${sm.zoomFast}, passo ${r.profile.step.pan}, richiamo «${r.profile.recall.order}», precisione ±${sm.tol}; STOP la ferma`);
  }

  // --- taratura USB con l'aiuto finto di Windows (velocità minima troppo alta, passo vero 3)
  {
    for (const k of Object.keys(process.env)) if (k.startsWith('FAKE_UVC')) delete process.env[k];
    Object.assign(process.env, { FAKE_UVC: 'ptz', FAKE_UVC_REL: '1', FAKE_UVC_REL_FLOOR: '10', FAKE_UVC_QUANTUM: '3', FAKE_UVC_READS: 'phys' });
    const link = new UvcNativeLink({ exe: process.execPath, args: [path.join(__dirname, 'fake-uvc-helper.js')] });
    const camera = { protocol: 'usb', usbLabel: 'USB Camera (1bcf:2c99)' };
    const store = tmpStore(camera);
    const cam = new UvcCamera({
      label: 'USB Camera (1bcf:2c99)', link, timing: { tickMs: 10, stepSettleMs: 40, kickGapMs: 30, confirmEveryMs: 30, resendGapMs: 60, confirmMs: 3000 },
    });
    await cam.connect();
    await sleep(300);
    const start = await link.settings();
    const hub = new Hub({ store, getCamera: () => cam });
    const r = await hub.calibrate((f, x) => { if (process.env.CAL_LOG) console.log(f, x); });
    assert.ok(r.profile, JSON.stringify(r).slice(0, 300));
    assert.strictEqual(r.profile.step.pan, 2, `passo minimo (passo vero 3, griglia 1: 1 non muove, 2 sì): ${JSON.stringify(r.report.step)}`);
    assert.strictEqual(r.profile.usb.slowMode, 'steps', `velocità minima troppo alta: Lento a passi (${r.report.notes})`);
    const end = await link.settings();
    assert.ok(Math.abs(end.pan - start.pan) <= 3 && Math.abs(end.tilt - start.tilt) <= 3, `torna dov'era: ${JSON.stringify(start)} -> ${JSON.stringify(end)}`);
    await cam.disconnect();
    ok(`taratura USB: passo ${r.profile.step.pan}, Lento «${r.profile.usb.slowMode}», richiamo «${r.profile.recall.order}»`);
  }

  // --- ONVIF: la taratura non serve, messaggio chiaro
  {
    const store = tmpStore({ protocol: 'onvif', host: 'x' });
    const hub = new Hub({ store, getCamera: () => ({ kind: 'onvif', state: 'connected', stopAll() {}, move() {}, zoom() {} }) });
    await assert.rejects(hub.calibrate(), /ONVIF/);
    ok('ONVIF: taratura non disponibile, spiegato');
  }

  console.log(`calibrate: ${pass} prove superate`);
  process.exit(0);
})().catch((e) => { console.error('FALLITO:', e); process.exit(1); });
