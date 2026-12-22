'use strict';
// Testa VISCA economica simulata (movimento in tempo reale, comandi scartati mentre si muove, niente
// Completion, imprecisione, zona morta, gioco meccanico): richiamo sequenziale verificato, arrivo dallo
// stesso verso, passo fine verificato, salvataggio a testa ferma, avvisi chiari.
const assert = require('assert');
const { createFakeCamera } = require('./fake-visca');
const { ViscaCamera, toNibbles } = require('../src/main/visca');
const MOTION = require('../src/shared/motion');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
const ok = (name) => { pass += 1; console.log(`  ok  ${name}`); };
let port = 12400;

// tempi accorciati per i test (la testa finta è veloce)
const TIMING = { pollMs: 50, startGraceMs: 300, readTimeoutMs: 400, stepWaitMs: 500 };

async function setup(cheap = {}, camOpts = {}) {
  port += 3;
  const fake = createFakeCamera({ udpPort: port, tcpPort: port + 1, sonyPort: port + 2, cheap: { unitsPerSpeed: 60, tiltUnitsPerSpeed: 50, ...cheap } });
  await sleep(80);
  const cam = new ViscaCamera({ host: '127.0.0.1', port, mode: 'udp', timing: TIMING, ...camOpts });
  const logs = [];
  const traces = [];
  const learned = [];
  cam.on('log', (m) => logs.push(m));
  cam.on('trace', (d, m) => traces.push(`${d} ${m}`));
  cam.on('learn', (l) => learned.push(l));
  await cam.connect();
  await sleep(150);
  return { fake, cam, logs, traces, learned };
}
const viscaPos = (pan, tilt, zoom, extra = {}) => ({
  kind: 'visca', pan: { raw: (pan + 0x10000) % 0x10000, digits: 4 }, tilt: { raw: (tilt + 0x10000) % 0x10000, digits: 4 }, zoom, focusAuto: true, focus: null, ...extra,
});
const near = (a, b, tol) => Math.abs(a - b) <= tol;

(async () => {
  // 1. Il difetto della 1.5.6: pan/tilt e subito dopo lo zoom. La testa economica scarta lo zoom
  //    arrivato mentre si muove: l'inquadratura arriva con lo zoom sbagliato.
  {
    const { fake, cam } = await setup();
    cam.t.send([0x01, 0x06, 0x02, 0x10, 0x0e, ...toNibbles(300, 4), ...toNibbles(120, 4)]);
    await sleep(100);
    cam.t.send([0x01, 0x04, 0x47, ...toNibbles(0x2000, 4)]);
    await sleep(1500);
    assert.ok(fake.state.dropped >= 1, 'zoom scartato dalla testa in movimento');
    assert.ok(fake.state.zoom !== 0x2000, `comandi «alla cieca»: lo zoom non arriva (${fake.state.zoom})`);
    // la 1.5.7: un gruppo alla volta, verificato
    fake.place({ pan: 0, tilt: 0, zoom: 0 });
    const r = await cam.gotoPosition(viscaPos(300, 120, 0x2000), 0.7);
    assert.ok(r.verified && r.misses.length === 0, JSON.stringify(r));
    assert.ok(near(fake.motor().pan, 300, 4) && near(fake.motor().tilt, 120, 4) && near(fake.motor().zoom, 0x2000, 32), JSON.stringify(fake.motor()));
    await cam.disconnect(); fake.close();
    ok('richiamo sequenziale verificato: zoom e pan/tilt arrivano anche se la camera scarta i comandi in movimento');
  }

  // 2. Ordine «auto»: per stringere prima ci si sposta poi si zooma; per allargare prima lo zoom
  {
    const { fake, cam, traces } = await setup({}, { getTogether: () => 'off' });
    fake.place({ pan: 0, tilt: 0, zoom: 0x3000 });
    await cam.gotoPosition(viscaPos(-200, 50, 0x0800), 1);
    const done1 = traces.filter((x) => /zoom.*→.*pt|pt.*→.*zoom/.test(x)).pop();
    assert.ok(/zoom .*→ pt/.test(done1), `allargare: prima lo zoom (${done1})`);
    await cam.gotoPosition(viscaPos(150, -40, 0x3800), 1);
    const done2 = traces.filter((x) => /zoom.*→.*pt|pt.*→.*zoom/.test(x)).pop();
    assert.ok(/pt .*→ zoom/.test(done2), `stringere: prima lo spostamento (${done2})`);
    assert.ok(traces.some((x) => /salvat|saved/i.test(x)), 'nel registro: valori salvati e letti');
    await cam.disconnect(); fake.close();
    ok('ordine del richiamo: si allarga prima di spostarsi, si stringe dopo; registro con salvato/letto');
  }

  // 3. Gioco meccanico + comandi scartati: la stessa inquadratura richiamata da quattro punti di
  //    partenza diversi finisce entro la tolleranza su pan, tilt e zoom, anche dove guarda davvero
  {
    const { fake, cam } = await setup({ backlash: 14 });
    // l'utente arriva sull'inquadratura muovendo a sinistra e in basso, poi salva
    fake.place({ pan: 260, tilt: 90, zoom: 0x1800 });
    cam.move(-0.5, -0.5);
    await sleep(250);
    cam.move(0, 0);
    await sleep(200);
    const saved = await cam.getPosition();
    assert.deepStrictEqual(saved.approach, { pan: -1, tilt: -1 }, 'verso dell\'ultimo movimento salvato');
    const view0 = { ...fake.state.view };
    const want = { pan: MOTION && saved.pan.raw >= 0x8000 ? saved.pan.raw - 0x10000 : saved.pan.raw, tilt: saved.tilt.raw >= 0x8000 ? saved.tilt.raw - 0x10000 : saved.tilt.raw, zoom: saved.zoom };
    const starts = [{ pan: -400, tilt: -150, zoom: 0 }, { pan: 600, tilt: 300, zoom: 0x3c00 }, { pan: -300, tilt: 280, zoom: 0x1000 }, { pan: 500, tilt: -200, zoom: 0x2a00 }];
    const res = [];
    for (const s of starts) {
      fake.place({ ...s, dir: { pan: s.pan > want.pan ? -1 : 1, tilt: s.tilt > want.tilt ? -1 : 1 } });
      // eslint-disable-next-line no-await-in-loop
      const r = await cam.gotoPosition(saved, 0.8);
      const mo = fake.motor();
      res.push({ s, misses: r.misses, motor: mo, view: { ...fake.state.view } });
      assert.ok(r.misses.length === 0, `da ${JSON.stringify(s)}: ${JSON.stringify(r.misses)}`);
      assert.ok(near(mo.pan, want.pan, 4) && near(mo.tilt, want.tilt, 4) && near(mo.zoom, want.zoom, 32), `letto da ${JSON.stringify(s)}: ${JSON.stringify(mo)}`);
      assert.ok(near(fake.state.view.pan, view0.pan, 4) && near(fake.state.view.tilt, view0.tilt, 4), `inquadra davvero lo stesso punto da ${JSON.stringify(s)}: ${JSON.stringify(fake.state.view)} invece di ${JSON.stringify(view0)}`);
    }
    // senza arrivo dallo stesso verso lo stesso richiamo inquadra punti diversi (il gioco si vede)
    cam.opts.getApproach = () => ({ on: false });
    const views = [];
    for (const s of [starts[0], starts[1]]) {
      fake.place({ ...s, dir: { pan: s.pan > want.pan ? -1 : 1, tilt: s.tilt > want.tilt ? -1 : 1 } });
      // eslint-disable-next-line no-await-in-loop
      await cam.gotoPosition(saved, 0.8);
      views.push({ ...fake.state.view });
    }
    assert.ok(Math.abs(views[0].pan - views[1].pan) >= 10, `controprova: senza arrivo dallo stesso verso ${JSON.stringify(views)}`);
    await cam.disconnect(); fake.close();
    ok(`quattro partenze diverse, stesso punto (gioco meccanico 14): ${res.map((x) => `${x.view.pan}/${x.view.tilt}`).join(', ')}; senza arrivo dallo stesso verso: ${views.map((v) => v.pan).join(' vs ')}`);
  }

  // 4. Asse che non arriva (fine corsa meccanico): avviso con asse e scarto, niente silenzio
  {
    const { fake, cam } = await setup({ tiltLimit: [-200, 100] });
    fake.place({ pan: 0, tilt: 0, zoom: 0 });
    const r = await cam.gotoPosition(viscaPos(100, 180, 0x1000), 1);
    assert.ok(r.misses.length === 1 && r.misses[0].axis === 'tilt' && r.misses[0].off < -60, JSON.stringify(r.misses));
    await cam.disconnect(); fake.close();
    ok(`asse fuori tolleranza dopo i rinvii: segnalato (${r.misses[0].axis} ${r.misses[0].off})`);
  }

  // 5. Passo fine: zona morta di 3 unità → il passo cresce da 2 a 4, si ricorda e si comunica
  {
    const { fake, cam, learned, logs } = await setup({ deadband: 3 });
    fake.place({ pan: 0, tilt: 0, zoom: 0 });
    await cam.stepMove(1, 0);
    const p1 = fake.motor().pan;
    assert.ok(p1 >= 3 && p1 <= 6, `il primo clic muove (${p1})`);
    assert.ok(learned.some((l) => l.step && l.step.pan === 4), JSON.stringify(learned));
    assert.ok(logs.some((m) => /passo/i.test(m)), logs.join(' | '));
    const sent = fake.state.log.length;
    await cam.stepMove(1, 0);
    const p2 = fake.motor().pan;
    assert.ok(p2 > p1, `secondo clic col passo ricordato: ${p1} -> ${p2}`);
    const abs = fake.state.log.slice(sent).filter((l) => l.startsWith('81 01 06 02'));
    assert.strictEqual(abs.length, 1, 'un solo comando: il passo buono è già noto');
    await cam.stepMove(0, -1);
    assert.ok(fake.motor().tilt < 0, 'anche in altezza');
    // STOP prima del passo: non parte
    const n = fake.state.log.length;
    const pr = cam.stepMove(-1, 0);
    cam.stopAll();
    await pr;
    assert.ok(!fake.state.log.slice(n).some((l) => l.startsWith('81 01 06 02')), 'STOP: nessun passo');
    await cam.disconnect(); fake.close();
    ok('clic: passo verificato rileggendo la posizione, cresce con la zona morta e si ricorda');
  }

  // 6. Lento predefinito: la testa parte (velocità 1 non partirebbe) e va regolare
  {
    const { fake, cam } = await setup({ minSpeed: 2, smoothSpeed: 3 });
    fake.place({ pan: 0, tilt: 0, zoom: 0 });
    const slow = MOTION.DEFAULTS.visca.moveSlow;
    assert.strictEqual(MOTION.viscaSpeeds(slow).pan, 3);
    cam.move(slow, 0);
    await sleep(600);
    cam.move(0, 0);
    await sleep(100);
    assert.ok(fake.motor().pan > 20, `Lento predefinito si muove: ${fake.motor().pan}`);
    fake.place({ pan: 0, tilt: 0, zoom: 0 });
    cam.move(0.02, 0); // il vecchio Lento (velocità 1)
    await sleep(500);
    cam.move(0, 0);
    await sleep(100);
    assert.strictEqual(Math.round(fake.motor().pan), 0, 'velocità 1: la testa economica non parte (il difetto della 1.5.6)');
    await cam.disconnect(); fake.close();
    ok('Lento: velocità 3 su 24 invece di 1, la testa economica si muove');
  }

  // 7. Salvataggio: si aspetta che la testa sia ferma; STOP durante il richiamo lo annulla
  {
    const { fake, cam } = await setup();
    fake.place({ pan: 0, tilt: 0, zoom: 0 });
    cam.move(0.5, 0);
    await sleep(150);
    cam.move(0, 0);
    cam.t.send([0x01, 0x04, 0x07, 0x24]); // zoom ancora in corso
    setTimeout(() => cam.t.send([0x01, 0x04, 0x07, 0x00]), 250);
    const p = await cam.getPosition();
    await sleep(200);
    assert.strictEqual(p.zoom, Math.round(fake.motor().zoom), 'letto a zoom fermo');
    fake.place({ pan: 0, tilt: 0, zoom: 0 });
    const pr = cam.gotoPosition(viscaPos(900, 200, 0x3000), 0.3);
    await sleep(200);
    cam.stopAll();
    await assert.rejects(pr, (e) => e.code === 'CANCELLED');
    // inquadratura vecchia senza zoom: pan/tilt sì, lo zoom resta com'è
    const z0 = fake.motor().zoom;
    const r = await cam.gotoPosition({ ...viscaPos(50, 20, 0), zoom: undefined }, 1);
    assert.ok(r.misses.length === 0 && near(fake.motor().pan, 50, 4) && fake.motor().zoom === z0, JSON.stringify(r));
    await cam.disconnect(); fake.close();
    ok('salvataggio a testa ferma; STOP ferma il richiamo; inquadratura senza zoom richiamata senza toccarlo');
  }

  console.log(`visca-cheap: ${pass} prove superate`);
  process.exit(0);
})().catch((e) => { console.error('FALLITO:', e); process.exit(1); });
