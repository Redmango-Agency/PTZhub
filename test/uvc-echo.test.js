'use strict';
// Camere USB «eco» (1.5.10) con la Tenveo finta (FAKE_UVC_TENVEO): letture di pan/tilt = ultimo
// comando, valore uguale ignorato, comando sullo stesso asse scartato mentre la testa si muove,
// pan e tilt insieme = il secondo si perde. Si controlla dove finisce DAVVERO la testa (comando debug).
const assert = require('assert');
const path = require('path');
const { UvcNativeLink } = require('../src/main/uvc-native');
const { UvcCamera } = require('../src/main/uvc');
const { Hub } = require('../src/main/hub');
const { calibrateUsb } = require('../src/main/calibrate');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
const ok = (name) => { pass += 1; console.log(`  ok  ${name}`); };

const FAKE = path.join(__dirname, 'fake-uvc-helper.js');
// testa finta: 400 unità/s, partenza dopo 40 ms. Le stime del driver devono stare sopra (pan 340 unità
// di corsa → 0,9 della corsa al secondo = 306 unità/s; tilt 120 → 2,5 = 300 unità/s)
const TIMING = {
  tickMs: 10, ptFullS: 0.5, zoomFullS: 0.5, focusFullS: 0.5, retryMs: 80, stepSettleMs: 20, kickGapMs: 30,
  echoGapMs: 60, echoLatencyMs: 90, echoSafety: 1.25, echoSpeed: { pan: 0.9, tilt: 2.5 }, echoKickWaitMs: 60,
  confirmEveryMs: 60, resendGapMs: 100,
};

function linkWith(env = {}) {
  for (const k of Object.keys(process.env)) if (k.startsWith('FAKE_UVC')) delete process.env[k];
  Object.assign(process.env, { FAKE_UVC: 'ptz', FAKE_UVC_REL: '1', FAKE_UVC_TENVEO: '1', FAKE_UVC_PT_SPEED: '400', FAKE_UVC_PT_LAT_MS: '40', FAKE_UVC_DEDUPE: process.env.DEDUPE || 'register', ...env });
  return new UvcNativeLink({ exe: process.execPath, args: [FAKE] });
}

async function camWith(opts = {}, env = {}) {
  const link = linkWith(env);
  const cam = new UvcCamera({ deviceId: 'x', label: 'USB Camera (1bcf:2c99)', link, timing: TIMING, echo: true, ...opts });
  const logs = [];
  const traces = [];
  cam.on('log', (m) => logs.push(m));
  cam.on('trace', (d, m) => traces.push(`${d} ${m}`));
  await cam.connect();
  return { cam, link, logs, traces };
}

const debug = (link) => link.request('debug', [], 2000);
// aspetta che la testa vera sia ferma e le conferme finite
async function settle(link, ms = 1300) {
  await sleep(ms);
  return debug(link);
}

async function main() {
  // --- 1. collegamento: modalità eco, niente comandi a velocità
  let { cam, link, logs } = await camWith();
  assert.strictEqual(cam.state, 'connected');
  assert.strictEqual(cam.echo, true);
  assert.strictEqual(cam._relOn(), false, 'niente comandi a velocità');
  assert.ok(logs.some((m) => /a tempo|by timing/.test(m)), logs.join(' | '));
  ok('camera eco: collegata, comandi a tempo, niente comandi a velocità');

  // --- 2. richiamo: pan, tilt e zoom arrivano davvero, nessun comando scartato o perso
  let r = await cam.gotoPosition({ kind: 'usb', pan: 120, tilt: 40, zoom: 300 });
  let d = await settle(link);
  assert.deepStrictEqual([d.phys.pan, d.phys.tilt, d.cur.zoom], [120, 40, 300], JSON.stringify(d));
  assert.deepStrictEqual([d.stats.discarded, d.stats.pairLost], [0, 0], JSON.stringify(d.stats));
  assert.ok(r && r.verified && Array.isArray(r.misses) && !r.misses.length, JSON.stringify(r));
  ok('richiamo: la testa arriva davvero su pan, tilt e zoom, niente comandi persi');

  // --- 3. dopo il telecomando, la stessa inquadratura (valore uguale all'ultimo: la camera lo ignorerebbe)
  // telecomando di poco: richiamando l'inquadratura già attiva la spinta la riporta esatta
  await link.request('ir', ['pan=112', 'tilt=36']);
  await cam.gotoPosition({ kind: 'usb', pan: 120, tilt: 40, zoom: 300, reRecall: true });
  d = await settle(link);
  assert.deepStrictEqual([d.phys.pan, d.phys.tilt], [120, 40], `telecomando di poco: torna esatta ${JSON.stringify(d.phys)}`);
  // telecomando lontano: PTZ Hub non sa quanto deve viaggiare la testa, il valore giusto dopo la spinta
  // può arrivare mentre si muove ancora → al massimo un passo di scarto, e il richiamo dopo la rimette esatta
  await link.request('ir', ['pan=-90', 'tilt=-20']);
  await cam.gotoPosition({ kind: 'usb', pan: 120, tilt: 40, zoom: 300, reRecall: true });
  d = await settle(link);
  assert.ok(Math.abs(d.phys.pan - 120) <= 1 && Math.abs(d.phys.tilt - 40) <= 1, `telecomando lontano: al massimo un passo ${JSON.stringify(d.phys)}`);
  await cam.gotoPosition({ kind: 'usb', pan: 120, tilt: 40, zoom: 300, reRecall: true });
  d = await settle(link);
  assert.deepStrictEqual([d.phys.pan, d.phys.tilt], [120, 40], `secondo richiamo esatto ${JSON.stringify(d.phys)}`);
  ok('dopo il telecomando la stessa inquadratura torna (esatta, o entro un passo e esatta al richiamo dopo)');

  // --- 3b. inquadrature che cambiano solo lo zoom: pan e tilt non si muovono (1.5.10 faceva «su e giù»)
  {
    const traces = [];
    const onTrace = (dir, m) => { if (dir === '→') traces.push(m); };
    cam.on('trace', onTrace);
    const accBefore = (await debug(link)).stats.accepted;
    await cam.gotoPosition({ kind: 'usb', pan: 120, tilt: 40, zoom: 150 });
    await cam.gotoPosition({ kind: 'usb', pan: 120, tilt: 40, zoom: 350 });
    d = await settle(link, 400);
    cam.removeListener('trace', onTrace);
    assert.deepStrictEqual(traces.filter((m) => /pan|tilt/.test(m)), [], `nessun comando di pan/tilt: ${traces.join(' | ')}`);
    assert.strictEqual(d.stats.accepted, accBefore, 'la testa non si è mossa');
    assert.strictEqual(traces.filter((m) => /zoom/.test(m)).length, 2, `un comando di zoom per richiamo: ${traces.join(' | ')}`);
    assert.strictEqual(d.cur.zoom, 350);
    ok('inquadrature che cambiano solo lo zoom: pan e tilt fermi, un solo comando di zoom per richiamo');
  }

  // --- 3c. zoom cambiato col telecomando: la testa può essere stata spostata, il richiamo la rimette
  await link.request('ir', ['pan=60', 'tilt=10', 'zoom=200']);
  await cam.gotoPosition({ kind: 'usb', pan: 120, tilt: 40, zoom: 300 });
  d = await settle(link, 1600);
  assert.deepStrictEqual([d.phys.pan, d.phys.tilt, d.cur.zoom], [120, 40, 300], `telecomando riconosciuto dallo zoom ${JSON.stringify(d.phys)}`);
  ok('zoom cambiato col telecomando: riconosciuto, il richiamo rimette anche pan e tilt');

  // --- 4. clic: ogni clic un passo vero, anche cliccando veloce
  const before = (await debug(link)).phys.pan;
  for (let i = 0; i < 5; i++) { cam.stepMove(1, 0); await sleep(15); } // eslint-disable-line no-await-in-loop
  d = await settle(link);
  assert.strictEqual(d.phys.pan, before + 5, `5 clic = 5 passi: ${before} → ${d.phys.pan}`);
  assert.strictEqual(cam.last.pan, d.phys.pan, 'PTZ Hub sa dove è la testa');
  ok('clic rapidi: 5 clic = 5 passi veri, PTZ Hub sa dove è la testa');

  // --- 5. Lento e Veloce tenuti: nessun passo perso, alla fine PTZ Hub sa dove è la testa
  for (const [v, ms] of [[0.03, 700], [0.12, 500], [-1, 400]]) {
    cam.move(v, v > 0 ? 0 : -0.5);
    await sleep(ms); // eslint-disable-line no-await-in-loop
    cam.move(0, 0);
    d = await settle(link); // eslint-disable-line no-await-in-loop
    assert.deepStrictEqual([d.phys.pan, d.phys.tilt], [cam.last.pan, cam.last.tilt], `tenuta ${v}: ${JSON.stringify({ phys: d.phys, last: cam.last })}`);
    assert.strictEqual(d.stats.pairLost, 0);
  }
  assert.ok(cam.last.pan !== 125, 'si è mossa');
  ok('Lento, Veloce e pannello OBS tenuti: la testa è dove PTZ Hub crede (nessun passo perso)');

  // --- 6. tempi stimati troppo corti (testa più lenta del previsto): per le camere che confrontano con
  // l'ultimo valore ESEGUITO le conferme rimettono a posto (con la Tenveo sono spente: vedi TIMING)
  await cam.disconnect();
  link.destroy();
  ({ cam, link } = await camWith({ timing: { ...TIMING, echoSettleMs: [80, 300, 900] } }, { FAKE_UVC_PT_SPEED: '40', FAKE_UVC_DEDUPE: 'target' }));
  cam.move(0.5, 0);
  await sleep(600);
  cam.move(0, 0);
  d = await debug(link);
  const discardedDuring = d.stats.discarded;
  d = await settle(link, 2200);
  assert.ok(discardedDuring > 0, 'con la testa lenta qualche passo viene scartato');
  assert.strictEqual(d.phys.pan, cam.last.pan, `le conferme la portano dove PTZ Hub crede: ${d.phys.pan} vs ${cam.last.pan}`);
  ok(`testa più lenta del previsto: ${discardedDuring} comandi scartati, le conferme la rimettono dove PTZ Hub crede`);

  // --- 7. STOP durante un richiamo: quello che non è ancora partito non parte
  const p0 = await debug(link);
  const g = cam.gotoPosition({ kind: 'usb', pan: p0.cur.pan - 100, tilt: p0.cur.tilt + 30, zoom: 300 }).catch((e) => e);
  await sleep(5); // il pan è in coda, il tilt aspetta la pausa tra due comandi
  cam.stopAll();
  const res = await g;
  assert.ok(res && res.code === 'CANCELLED', `richiamo interrotto: ${res && res.message}`);
  d = await settle(link, 3200); // questa testa è lenta (40 unità/s): 100 unità in 2,5 s
  assert.strictEqual(d.phys.tilt, p0.phys.tilt, 'il tilt non è partito dopo STOP');
  assert.strictEqual(d.phys.pan, cam.last.pan, 'PTZ Hub sa dove è la testa');
  ok('STOP durante un richiamo: gli assi non ancora partiti restano fermi');

  // --- 7b. una freccia durante un richiamo: il richiamo si ferma, i suoi assi non ancora partiti no
  {
    const q0 = await settle(link, 300);
    const g2 = cam.gotoPosition({ kind: 'usb', pan: q0.cur.pan + 40, tilt: q0.cur.tilt - 20 }).catch((e) => e);
    await sleep(5);
    cam.stepMove(-1, 0); // il clic arriva prima che il tilt del richiamo parta
    const r2 = await g2;
    assert.ok(r2 && r2.code === 'CANCELLED');
    const q1 = await settle(link, 3500);
    assert.strictEqual(q1.phys.tilt, q0.phys.tilt, 'il tilt del richiamo interrotto non parte');
    assert.strictEqual(q1.phys.pan, cam.last.pan, 'PTZ Hub sa dove è la testa');
    ok('freccia durante un richiamo: il richiamo si ferma, i suoi assi non ancora partiti restano fermi');
  }

  // --- 8. salvataggio: la posizione salvata è quella vera della testa
  const pos = await cam.getPosition();
  d = await debug(link);
  assert.deepStrictEqual([pos.pan, pos.tilt], [d.phys.pan, d.phys.tilt]);
  ok('salvataggio: pan e tilt salvati = posizione vera della testa');

  // --- 9. Home (di nuovo con la testa alla velocità normale)
  await cam.disconnect();
  link.destroy();
  ({ cam, link } = await camWith());
  await cam.gotoPosition({ kind: 'usb', pan: 60, tilt: 20, zoom: 200 });
  await cam.home();
  d = await settle(link);
  assert.deepStrictEqual([d.phys.pan, d.phys.tilt, d.cur.zoom], [0, 0, 100]);
  ok('Home');

  // --- 10. hub: richiamo con avvisi solo per lo zoom
  const store = { settings: { camera: { protocol: 'usb' }, recallSpeed: 0.7, moveSpeed: 0.5 }, presets: [{ id: 'a', name: 'Leggio', pos: { kind: 'usb', pan: 30, tilt: -10, zoom: 250, focusAuto: true } }] };
  const hub = new Hub({ store, getCamera: () => cam, getCamStatus: () => ({ state: 'connected' }) });
  const warns = [];
  hub.on('warn', (m) => warns.push(m));
  const pr = await hub.recallIndex(1);
  d = await settle(link);
  assert.ok(pr && pr.id === 'a');
  assert.deepStrictEqual([d.phys.pan, d.phys.tilt, d.cur.zoom], [30, -10, 250]);
  assert.deepStrictEqual(warns, []);
  ok('hub: inquadratura richiamata, nessun avviso');
  await cam.disconnect();
  link.destroy();

  // --- 11. taratura: riconosce l'eco e misura lo zoom; con letture vere fa la taratura completa
  ({ cam, link } = await camWith());
  const cal = await calibrateUsb(cam, { cancelled: () => false, progress: () => {} });
  assert.strictEqual(cal.profile.usb.echo, true, JSON.stringify(cal.report.echoProbe));
  assert.strictEqual(cal.profile.summary.echo, true);
  cam.setProfile(cal.profile);
  assert.strictEqual(cam.echo, true);
  d = await settle(link, 600);
  assert.strictEqual(d.phys.pan, cam.last.pan, 'dopo la taratura la testa è dove PTZ Hub crede');
  await cam.disconnect();
  link.destroy();
  ({ cam, link } = await camWith({}, { FAKE_UVC_TENVEO: '0', FAKE_UVC_READS: 'phys', FAKE_UVC_QUANTUM: '3' }));
  const cal2 = await calibrateUsb(cam, { cancelled: () => false, progress: () => {} });
  assert.strictEqual(cal2.profile.usb.echo, false, JSON.stringify(cal2.report.echoProbe));
  cam.setProfile(cal2.profile);
  assert.strictEqual(cam.echo, false, 'letture vere: si torna al comando ad anello chiuso');
  ok('taratura: eco riconosciuta (solo zoom) / letture vere → taratura completa e niente eco');
  await cam.disconnect();
  link.destroy();

  // --- 12. tempi veri del driver con una testa lenta come la Tenveo (22 unità/s, parte dopo 250 ms):
  // Lento, Veloce, clic e richiamo senza nessun comando scartato
  {
    const link2 = linkWith({ FAKE_UVC_PT_SPEED: '22', FAKE_UVC_PT_LAT_MS: '250' });
    const cam2 = new UvcCamera({ label: 'USB Camera (1bcf:2c99)', link: link2, echo: true });
    await cam2.connect();
    cam2.move(0.03, 0); // Lento
    await sleep(2500);
    cam2.move(0, 0);
    cam2.move(0, -0.12); // Veloce in giù
    await sleep(1500);
    cam2.move(0, 0);
    for (let i = 0; i < 3; i++) { cam2.stepMove(-1, 0); await sleep(40); } // eslint-disable-line no-await-in-loop
    await cam2.gotoPosition({ kind: 'usb', pan: 25, tilt: 10, zoom: 200 });
    await sleep(1500);
    const d2 = await debug(link2);
    assert.strictEqual(d2.stats.discarded, 0, `nessun comando scartato: ${JSON.stringify(d2.stats)}`);
    assert.strictEqual(d2.stats.pairLost, 0);
    assert.deepStrictEqual([d2.phys.pan, d2.phys.tilt, d2.cur.zoom], [25, 10, 200]);
    ok(`tempi veri, testa lenta come la Tenveo: Lento, Veloce, clic e richiamo senza comandi scartati (${d2.stats.accepted} eseguiti)`);
    await cam2.disconnect();
    link2.destroy();
  }

  console.log(`uvc-echo: ${pass} prove superate`);
}

main().then(() => process.exit(0)).catch((e) => {
  console.error(e);
  process.exit(1);
});
