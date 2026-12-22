'use strict';
// 1.6.0: richiamo in un solo movimento, adattamento alla camera, risposte in ritardo, casi ONVIF e USB
const assert = require('assert');
const dgram = require('dgram');
const http = require('http');
const path = require('path');
const { createFakeCamera } = require('./fake-visca');
const { ViscaCamera, toNibbles } = require('../src/main/visca');
const { OnvifCamera } = require('../src/main/onvif');
const { UvcCamera } = require('../src/main/uvc');
const { UvcNativeLink } = require('../src/main/uvc-native');
const { Hub } = require('../src/main/hub');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
const ok = (name) => { pass += 1; console.log(`  ok  ${name}`); };
const TIMING = { pollMs: 50, startGraceMs: 300, readTimeoutMs: 400, stepWaitMs: 500 };
const vpos = (pan, tilt, zoom) => ({ kind: 'visca', pan: { raw: (pan + 0x10000) % 0x10000, digits: 4 }, tilt: { raw: (tilt + 0x10000) % 0x10000, digits: 4 }, zoom, focusAuto: true, focus: null });
let port = 12700;
async function visca(cheap, opts = {}) {
  port += 3;
  const fake = createFakeCamera({ udpPort: port, tcpPort: port + 1, sonyPort: port + 2, cheap: { unitsPerSpeed: 40, tiltUnitsPerSpeed: 40, jitter: 0, ...cheap } });
  await sleep(60);
  const cam = new ViscaCamera({ host: '127.0.0.1', port, mode: 'udp', timing: TIMING, getApproach: () => ({ on: 'auto' }), ...opts });
  const learned = [];
  cam.on('learn', (l) => learned.push(l));
  await cam.connect();
  await sleep(100);
  return { fake, cam, learned, close: async () => { await cam.disconnect(); fake.close(); } };
}

(async () => {
  // 1. camera che accetta tutto: zoom e testa si muovono insieme, un comando ciascuno, niente ritorni
  {
    const { fake, cam, learned, close } = await visca({ dropWhileMoving: false });
    fake.place({ pan: 0, tilt: 0, zoom: 0 });
    let both = 0;
    let maxPan = 0;
    const w = setInterval(() => { const m = fake.motor(); maxPan = Math.max(maxPan, m.pan); if (m.pan > 5 && m.pan < 795 && m.zoom > 50 && m.zoom < 0x37f0) both += 1; }, 20);
    fake.state.log.length = 0;
    const t0 = Date.now();
    let r = await cam.gotoPosition(vpos(800, 200, 0x3800), 0.7);
    const ms = Date.now() - t0;
    clearInterval(w);
    assert.deepStrictEqual([r.verified, r.misses.length], [true, 0]);
    assert.ok(both >= 10, `zoom e pan insieme (${both})`);
    assert.ok(maxPan <= 804, `non passa oltre il punto (${maxPan})`);
    assert.strictEqual(fake.state.log.filter((l) => /^81 01 06 02|^81 01 04 47/.test(l)).length, 2);
    assert.ok(!fake.state.log.some((l) => /^81 01 04 38/.test(l)), 'autofocus già acceso: non si tocca');
    assert.deepStrictEqual(learned, []);
    cam.opts.getTogether = () => 'off';
    const t1 = Date.now();
    r = await cam.gotoPosition(vpos(0, 0, 0), 0.7);
    assert.ok(Date.now() - t1 > ms + 300, `uno alla volta è più lento: ${Date.now() - t1} contro ${ms} ms`);
    await close();
    ok(`richiamo in un solo movimento (${ms} ms), senza passare oltre il punto`);
  }

  // 2. camera che scarta: arriva lo stesso, si impara, il richiamo dopo va un gruppo alla volta
  {
    const { fake, cam, learned, close } = await visca({ dropWhileMoving: true });
    fake.place({ pan: 0, tilt: 0, zoom: 0 });
    const r = await cam.gotoPosition(vpos(500, 100, 0x2000), 0.7);
    assert.deepStrictEqual(r.misses, []);
    assert.deepStrictEqual(learned, [{ recall: { order: 'seq' } }]);
    const d = fake.state.dropped;
    await cam.gotoPosition(vpos(-300, -100, 0x0800), 0.7);
    assert.strictEqual(fake.state.dropped, d, 'nessun comando scartato la seconda volta');
    // il profilo ricordato vale anche al prossimo avvio; hub.learn lo salva
    const store = { settings: { camera: { protocol: 'visca-udp', host: 'x', port: 1 }, camProfiles: {} }, saveSettings(p) { Object.assign(this.settings.camProfiles, p.camProfiles); } };
    new Hub({ store, getCamera: () => cam }).learn(learned[0]);
    cam.setProfile(Object.values(store.settings.camProfiles)[0]);
    assert.strictEqual(cam._together(), false);
    await close();
    ok('camera che scarta i comandi in movimento: arriva esatta, si impara e si ricorda');
  }

  // 3. diagonale: l'asse con meno strada rallenta, mai sotto metà
  assert.deepStrictEqual(ViscaCamera.syncSpeeds(16, 16, 400, 400), { ps: 16, ts: 16 });
  assert.deepStrictEqual(ViscaCamera.syncSpeeds(16, 16, 400, 10), { ps: 16, ts: 8 });
  assert.deepStrictEqual(ViscaCamera.syncSpeeds(16, 16, 0, 10), { ps: 16, ts: 16 });

  // 4. risposte in ritardo: mai prese per quelle di un'altra domanda (prima: fuoco salvato come zoom)
  {
    port += 3;
    const s = dgram.createSocket('udp4');
    let n = 0;
    s.on('message', (m, r) => {
      const q = `${m[2]}-${m[3]}`;
      const a = { '4-0': [2], '6-18': [0, 1, 0, 0, 0, 0, 5, 0], '4-71': [0, 0, 7, 7], '4-56': [3], '4-72': [0, 9, 9, 9] }[q];
      if (m[1] !== 9 || !a) return;
      n += 1;
      // una risposta su cinque arriva dopo il tempo massimo
      setTimeout(() => { try { s.send(Buffer.from([0x90, 0x50, ...a, 0xff]), r.port, r.address); } catch (_) { /* chiuso */ } }, n % 5 === 0 ? 1000 : 5);
    });
    await new Promise((r) => s.bind(port, r));
    const cam = new ViscaCamera({ host: '127.0.0.1', port, mode: 'udp', timing: TIMING });
    await cam.t.open();
    let good = 0;
    for (let i = 0; i < 8; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const p = await cam._getPositionOnce().catch(() => null);
      if (!p) continue; // meglio nessuna lettura che una sbagliata
      good += 1;
      assert.deepStrictEqual([p.pan.raw, p.tilt.raw, p.zoom], [0x100, 0x50, 0x77], JSON.stringify(p));
      assert.ok(p.focus === null || p.focus === 0x999, JSON.stringify(p));
    }
    assert.ok(good > 0);
    cam.t.close(); s.close();
    ok(`risposte in ritardo: ${good} letture buone, nessuna scambiata`);
  }

  // 5. hub: stesso tasto premuto più volte durante il richiamo = un richiamo solo
  {
    let goes = 0;
    const cam = { move() {}, zoom() {}, stopAll() {}, async gotoPosition(p, sp, c) { goes += 1; await sleep(80); if (c()) throw Object.assign(new Error('x'), { code: 'CANCELLED' }); cam.re = !!p.reRecall; } };
    const store = { settings: { camera: { protocol: 'visca-udp' }, recallSpeed: 1 }, presets: [{ id: 'a', pos: { kind: 'm' } }, { id: 'b', pos: { kind: 'm' } }] };
    const hub = new Hub({ store, getCamera: () => cam });
    const r = await Promise.all([hub.recallId('a'), hub.recallId('a'), hub.recallId('a')]);
    assert.deepStrictEqual([goes, r.map((x) => x.id).join()], [1, 'a,a,a']);
    await hub.recallId('a');
    assert.deepStrictEqual([goes, cam.re], [2, true], 'a richiamo finito si può ripetere (dopo il telecomando)');
    const p = hub.recallId('a'); hub.stop(); assert.strictEqual(await p, null);
    const q = hub.recallId('a'); await q; assert.strictEqual(goes, 4, 'dopo STOP riparte');
    hub.manualMove(0.1, 0); hub.manualMove(0, 0);
    await hub.recallId('a');
    assert.strictEqual(cam.re, false, 'spostata con PTZ Hub: niente spinta');
    ok('tasto premuto più volte: un solo richiamo');
  }

  // 5b. Sony: nei movimenti assoluti una velocità sola (secondo byte 00)
  {
    port += 3;
    const fake = createFakeCamera({ udpPort: port, tcpPort: port + 1, sonyPort: port + 2, oneSpeed: true });
    await sleep(60);
    const cam = new ViscaCamera({ host: '127.0.0.1', port: port + 2, mode: 'sony', timing: TIMING, getApproach: () => ({ on: 'auto' }) });
    await cam.connect();
    await sleep(100);
    const r = await cam.gotoPosition(vpos(500, -100, 0x2000), 0.7);
    assert.deepStrictEqual([r.verified, r.misses.length, fake.state.pan, fake.state.zoom], [true, 0, 500, 0x2000]);
    await cam.stepMove(1, 0);
    assert.ok(fake.state.pan > 500);
    await cam.disconnect(); fake.close();
    ok('Sony: movimento assoluto con una velocità sola');
  }

  // 6. ONVIF: camera senza GetStatus, memorie con token scelto dalla camera, STOP
  {
    const st = { presets: {}, calls: [], pos: null, x: 0, moves: true };
    const srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => { b += d; });
      req.on('end', () => {
        const op = (/<s:Body><\w+:(\w+)/.exec(b) || [])[1];
        const base = `http://${req.headers.host}/x`;
        const send = (x, code = 200) => { res.writeHead(code); res.end(`<s:Envelope><s:Body>${x}</s:Body></s:Envelope>`); };
        const fault = (m) => send(`<s:Fault><s:Reason><s:Text>${m}</s:Text></s:Reason></s:Fault>`, 400);
        st.calls.push(op);
        if (op === 'GetCapabilities') send(`<a:Media><a:XAddr>${base}</a:XAddr></a:Media><a:PTZ><a:XAddr>${base}</a:XAddr></a:PTZ>`);
        else if (op === 'GetProfiles') send('<t:Profiles token="p"><a:Name>n</a:Name><a:PTZConfiguration/></t:Profiles>');
        else if (op === 'GetStatus') { if (st.pos) send(`<a:Position><a:PanTilt x="${st.pos.x}" y="${st.pos.y}"/><a:Zoom x="0"/></a:Position>`); else fault('not supported'); }
        else if (op === 'SetPreset') {
          const tok = (/PresetToken>([^<]+)/.exec(b) || [])[1];
          if (tok && !st.presets[tok]) fault('invalid token');
          else { const k = tok || `tok${Object.keys(st.presets).length + 1}`; st.presets[k] = /PresetName>([^<]+)/.exec(b)[1]; send(`<p:PresetToken>${k}</p:PresetToken>`); }
        } else if (op === 'GetPresets') send(Object.entries(st.presets).map(([k, n]) => `<p:Preset token="${k}"><a:Name>${n}</a:Name></p:Preset>`).join(''));
        else if (op === 'GotoPreset') { st.went = (/PresetToken>([^<]+)/.exec(b) || [])[1]; send('<ok/>'); }
        else send('<ok/>');
      });
    });
    await new Promise((r) => srv.listen(18099, r));
    const cam = new OnvifCamera({ host: '127.0.0.1', port: 18099 });
    await cam.connect();
    await sleep(4300);
    assert.strictEqual(cam.state, 'connected', `senza GetStatus resta collegata: ${cam.detail}`);
    const hub = new Hub({ store: { settings: { camera: { protocol: 'onvif' } }, presets: [] }, getCamera: () => cam });
    await assert.rejects(hub.readPosition(), (e) => e.code === 'NOPOS');
    st.presets.altro = 'Del telecomando';
    await hub.saveSlot(12);
    await hub.saveSlot(12);
    assert.deepStrictEqual(Object.values(st.presets), ['Del telecomando', 'PTZPanel-12'], 'creata una volta, poi riscritta');
    cam.slotTokens.clear(); // come a un nuovo avvio
    await cam.recallSlot(12);
    assert.strictEqual(st.presets[st.went], 'PTZPanel-12');
    // dichiara sempre la stessa posizione: avviso, e il salvataggio passa alle memorie
    st.pos = { x: 0, y: 0 };
    cam.tm = { pollMs: 20, startGraceMs: 60 };
    const r = await cam.gotoPosition({ kind: 'onvif', x: 0.5, y: 0.2, zoom: 0 }, 1);
    assert.strictEqual(r.frozen, true);
    await assert.rejects(cam.getPosition(), (e) => e.code === 'NOPOS');
    // STOP dato alla camera: il richiamo non rimanda più niente
    st.calls.length = 0;
    const g = cam.gotoPosition({ kind: 'onvif', x: 0.7, y: 0.2, zoom: 0 }, 1).catch((e) => e);
    await sleep(40);
    cam.stopAll();
    assert.strictEqual((await g).code, 'CANCELLED');
    const n = st.calls.filter((c) => c === 'AbsoluteMove').length;
    await sleep(300);
    assert.strictEqual(st.calls.filter((c) => c === 'AbsoluteMove').length, n);
    await cam.disconnect(); srv.closeAllConnections(); srv.close();
    ok('ONVIF: senza GetStatus, memorie della camera, posizione finta, STOP');
  }

  // 7. USB «eco»
  {
    const link = new UvcNativeLink({ exe: process.execPath, args: [path.join(__dirname, 'fake-uvc-helper.js')] });
    process.env.FAKE_UVC_TENVEO = '1';
    const cam = new UvcCamera({ label: 'USB Camera (1bcf:2c99)', link, echo: true });
    await cam.connect();
    assert.strictEqual(cam.ready, true, cam.detail);
    const traces = [];
    cam.on('trace', (d, m) => { if (d === '→') traces.push(m); });
    await cam.gotoPosition({ kind: 'usb', pan: 10, tilt: 5, zoom: 200 });
    // zoom a mano in cui la camera ha perso gli ultimi passi: letto diverso dall'ultimo mandato
    cam.last.zoom = 330;
    cam.zoomSentAt = Date.now();
    traces.length = 0;
    await cam.gotoPosition({ kind: 'usb', pan: 10, tilt: 5, zoom: 150 });
    assert.deepStrictEqual(traces.filter((m) => /pan|tilt/.test(m)), [], `niente «su e giù» dopo uno zoom fatto con PTZ Hub: ${traces}`);
    // clic mentre il richiamo ha un asse in attesa: si parte da dove sta la testa
    cam.stepMove(1, 0); await sleep(150); // pan occupato: il pan del richiamo aspetta
    const from = cam.last.pan;
    const g = cam.gotoPosition({ kind: 'usb', pan: 100, tilt: 5 }).catch((e) => e);
    await sleep(20);
    cam.stepMove(1, 0);
    assert.strictEqual((await g).code, 'CANCELLED');
    await sleep(1200);
    assert.strictEqual(cam.last.pan, from + 1, 'il clic parte dalla testa, non dal punto del richiamo interrotto');
    // telecomando usato (zoom cambiato da solo): si avvisa chi salva
    cam.zoomSentAt = 0;
    await link.request('ir', ['zoom=300']);
    assert.strictEqual((await cam.getPosition()).unsure, true);
    // zoom insieme al movimento: parte subito, non a fine viaggio stimato
    const order = [];
    cam.on('trace', (d2, m) => { if (d2 === '→') order.push([Date.now(), m]); });
    const t0 = Date.now();
    await cam.gotoPosition({ kind: 'usb', pan: 30, tilt: -5, zoom: 180 });
    const z = order.find(([, m]) => /zoom/.test(m));
    assert.ok(z && z[0] - t0 < 900, `zoom partito dopo ${z && z[0] - t0} ms`);
    assert.strictEqual(cam._echoTogether(), true);
    // camera che scarta lo zoom mentre la testa si muove: si vede, si rimanda e si va uno alla volta
    const apply = link.apply.bind(link);
    let lost = 0;
    link.apply = (v) => { if ('zoom' in v && !cam._echoFree('pan')) { lost += 1; return Promise.resolve(); } return apply(v); };
    const r7 = await cam.gotoPosition({ kind: 'usb', pan: 0, tilt: 0, zoom: 260 });
    assert.deepStrictEqual([r7.misses.length, lost > 0, cam._echoTogether()], [0, true, false]);
    assert.strictEqual((await link.settings()).zoom, 260);
    link.apply = apply;
    await cam.gotoPosition({ kind: 'usb', pan: 30, tilt: -5, zoom: 180 });
    const s = await link.settings();
    assert.deepStrictEqual([s.pan, s.tilt, s.zoom], [30, -5, 180]);
    await cam.disconnect(); link.destroy();
    ok('USB: niente «su e giù» dopo lo zoom, clic durante un richiamo, avviso telecomando');
  }

  console.log(`fluid: ${pass} prove superate`);
  process.exit(0);
})().catch((e) => { console.error('FALLITO:', e); process.exit(1); });
