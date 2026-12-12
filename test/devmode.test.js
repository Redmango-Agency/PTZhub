'use strict';
// Modalità sviluppo (1.5.9): letture dalla rete con la chiave, password nascoste, spenta di default,
// registro a pezzi, posizione senza fermare la camera, taratura chiesta dalla rete, valori diretti USB
const assert = require('assert');
const http = require('http');
const path = require('path');
const { createFakeCamera } = require('./fake-visca');
const { ViscaCamera } = require('../src/main/visca');
const { UvcNativeLink } = require('../src/main/uvc-native');
const { UvcCamera } = require('../src/main/uvc');
const { Hub } = require('../src/main/hub');
const { ControlServer } = require('../src/main/control');
const { CmdLog } = require('../src/main/cmdlog');
const { DevMode, sanitize, maskUrl } = require('../src/main/devmode');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 18766;
const TOKEN = 'chiave-sviluppo';
let pass = 0;
const ok = (name) => { pass += 1; console.log(`  ok  ${name}`); };

function req(p, { method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* testo */ }
        resolve({ status: res.statusCode, text, json, headers: res.headers });
      });
    });
    r.on('error', reject);
    r.end();
  });
}

async function main() {
  // --- registro a pezzi
  const log = new CmdLog(5);
  for (let i = 1; i <= 3; i++) log.add('i', `riga ${i}`);
  let r = log.since(0);
  assert.deepStrictEqual([r.next, r.lost, r.lines.length], [3, 0, 3]);
  log.add('→', 'riga 4');
  r = log.since(3);
  assert.strictEqual(r.lines.length, 1);
  assert.ok(/riga 4$/.test(r.lines[0]));
  for (let i = 5; i <= 9; i++) log.add('i', `riga ${i}`);
  r = log.since(2); // le righe 3 e 4 sono già uscite (massimo 5)
  assert.deepStrictEqual([r.next, r.lost, r.lines.length], [9, 2, 5]);
  r = log.since(50); // programma riavviato: si riparte dall'inizio
  assert.strictEqual(r.lines.length, 5);
  assert.strictEqual(log.since(9).lines.length, 0);
  ok('registro comandi letto a pezzi (righe nuove, perse, riavvio)');

  // --- niente password, chiavi né miniature
  assert.strictEqual(maskUrl('rtsp://admin:segreta@192.168.1.5:554/stream'), 'rtsp://admin:***@192.168.1.5:554/stream');
  assert.strictEqual(maskUrl('rtsp://192.168.1.5/stream'), 'rtsp://192.168.1.5/stream');
  const clean = sanitize({
    camera: { host: 'h', user: 'admin', pass: 'segreta' },
    api: { token: 'abc', enabled: true, dev: true },
    preview: { rtspUrl: 'rtsp://u:p@h/s' },
    thumb: `data:image/jpeg;base64,${'A'.repeat(4000)}`,
    empty: { pass: '' },
  });
  assert.strictEqual(clean.camera.pass, '***');
  assert.strictEqual(clean.camera.user, 'admin');
  assert.strictEqual(clean.api.token, '***');
  assert.strictEqual(clean.api.dev, true);
  assert.strictEqual(clean.preview.rtspUrl, 'rtsp://u:***@h/s');
  assert.ok(/^\[immagine/.test(clean.thumb));
  assert.strictEqual(clean.empty.pass, '');
  ok('copie senza password, chiavi e miniature');

  // --- collegamento con una camera VISCA finta
  const fake = createFakeCamera({ udpPort: 11410, tcpPort: 15810, sonyPort: 15510 });
  await sleep(100);
  const cam = new ViscaCamera({ host: '127.0.0.1', port: 11410, mode: 'udp' });
  await cam.connect();
  await sleep(200);
  const pos = (pan, tilt, zoom) => ({ kind: 'visca', pan: { raw: pan, digits: 4 }, tilt: { raw: tilt, digits: 4 }, zoom, focusAuto: true, focus: null });
  const store = {
    settings: {
      camera: { host: '127.0.0.1', protocol: 'visca-udp', user: 'admin', pass: 'segreta' },
      api: { enabled: true, port: PORT, lan: false, token: TOKEN, dev: false },
      preview: { rtspUrl: 'rtsp://admin:segreta@127.0.0.1/s' },
      recallSpeed: 0.7,
      moveSpeed: 0.6,
    },
    presets: [{ id: 'aaa', name: 'Palco', pos: pos(0x100, 0x10, 0x1000), thumb: `data:image/jpeg;base64,${Buffer.from('JPEG').toString('base64')}` }],
    saveSettings(p) { this.settings = { ...this.settings, ...p }; return this.settings; },
  };
  const cmdlog = new CmdLog();
  cam.on('trace', (d, m) => cmdlog.add(d, m)); // come in main.js
  const hub = new Hub({ store, getCamera: () => current, getCamStatus: () => ({ state: 'connected', detail: '' }) });
  let current = cam;
  let calRuns = 0;
  let offCalls = 0;
  const dev = new DevMode({
    hub,
    store,
    cmdlog,
    reportFile: () => path.join(__dirname, 'non-esiste', 'taratura-ultima.json'),
    calibrate: async (progress) => {
      calRuns += 1;
      progress(0.5, 'a metà');
      await sleep(120);
      progress(1, 'finita');
      return { profile: { summary: { prova: true } } };
    },
    extraInfo: () => ({ app: 'PTZ Hub', version: '0.0.0-prova' }),
  });
  const server = new ControlServer(hub, { dev, onDevOff: () => { offCalls += 1; store.settings.api.dev = false; } });
  await server.start({ port: PORT, lan: false, token: TOKEN });
  const k = `k=${TOKEN}`;

  // spenta di default: gli indirizzi non esistono, anche con la chiave giusta
  r = await req(`/api/dev/info?${k}`);
  assert.strictEqual(r.status, 404);
  assert.ok(/modalità sviluppo spenta|developer mode is off/.test(r.json.error), r.text);
  ok('spenta di default: /api/dev risponde 404');

  store.settings.api.dev = true;
  assert.strictEqual((await req('/api/dev/info')).status, 401, 'senza chiave');
  assert.strictEqual((await req('/api/dev/info?k=sbagliata')).status, 401, 'chiave sbagliata');
  r = await req(`/api/dev?${k}`);
  assert.strictEqual(r.status, 200);
  assert.ok(r.json.endpoints['GET /api/dev/position']);
  ok('accesa: vuole la chiave, /api/dev elenca gli indirizzi');

  r = await req(`/api/dev/info?${k}`);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.version, '0.0.0-prova');
  assert.strictEqual(r.json.camera.pass, '***');
  assert.ok(!r.text.includes('segreta'), 'nessuna password nella risposta');
  assert.strictEqual(r.json.driver.rawRead, true);
  assert.ok(Array.isArray(r.json.lan));
  ok('info: versione, camera senza password, driver');

  r = await req(`/api/dev/position?${k}`);
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(r.json.mode, 'raw');
  assert.strictEqual(r.json.pos.kind, 'visca');
  assert.ok(Number.isFinite(r.json.pos.pan) && Number.isFinite(r.json.pos.tilt) && Number.isFinite(r.json.pos.zoom), r.text);
  const before = cmdlog.total;
  await req(`/api/dev/position?${k}`);
  assert.strictEqual(cmdlog.total, before, 'la lettura continua non riempie il registro');
  r = await req(`/api/dev/position?still=1&${k}`);
  assert.strictEqual(r.json.mode, 'still');
  ok('posizione: così com\'è e con la testa ferma');

  cmdlog.add('→', 'comando di prova');
  r = await req(`/api/dev/log?${k}`);
  assert.strictEqual(r.json.next, cmdlog.total);
  assert.ok(r.json.lines.some((l) => /comando di prova/.test(l)));
  const next = r.json.next;
  cmdlog.add('←', 'risposta di prova');
  r = await req(`/api/dev/log?since=${next}&text=1&${k}`);
  assert.strictEqual(r.status, 200);
  assert.ok(/risposta di prova\n$/.test(r.text) && !/comando di prova/.test(r.text), r.text);
  assert.strictEqual(r.headers['x-next'], String(next + 1));
  ok('registro dalla rete: tutto, poi solo le righe nuove (anche testo semplice)');

  r = await req(`/api/dev/settings?${k}`);
  assert.ok(!r.text.includes('segreta') && !r.text.includes(TOKEN), 'niente password né chiave');
  assert.strictEqual(r.json.presets[0].hasThumb, true);
  assert.strictEqual(r.json.presets[0].thumb, undefined);
  assert.strictEqual(r.json.presets[0].pos.pan.raw, 0x100);
  r = await req(`/api/dev/calibration?${k}`);
  assert.strictEqual(r.json.report, null);
  ok('impostazioni e inquadrature senza password né miniature; rapporto assente = null');

  // comandi che muovono o cambiano: solo POST
  assert.strictEqual((await req(`/api/dev/raw?pan=1&${k}`)).status, 405);
  assert.strictEqual((await req(`/api/dev/off?${k}`)).status, 405);
  r = await req(`/api/dev/calibrate?${k}`);
  assert.strictEqual(r.json.calibration.running, false);
  assert.strictEqual(calRuns, 0, 'GET non avvia la taratura');
  r = await req(`/api/dev/raw?pan=1&${k}`, { method: 'POST' });
  assert.strictEqual(r.status, 409);
  assert.ok(/solo con la camera USB/.test(r.json.error));
  ok('muovere o spegnere vuole POST; valori diretti solo con la camera USB');

  r = await req(`/api/dev/calibrate?${k}`, { method: 'POST' });
  assert.strictEqual(r.json.calibration.running, true);
  assert.strictEqual((await req(`/api/dev/calibrate?${k}`, { method: 'POST' })).status, 409, 'una alla volta');
  await sleep(250);
  r = await req(`/api/dev/calibrate?${k}`);
  assert.deepStrictEqual([r.json.calibration.running, r.json.calibration.f, r.json.calibration.result.summary.prova], [false, 1, true]);
  assert.strictEqual(calRuns, 1);
  ok('taratura chiesta dalla rete: una alla volta, avanzamento e risultato');

  // --- camera USB finta: valori diretti e lettura senza fermare
  for (const key of Object.keys(process.env)) if (key.startsWith('FAKE_UVC')) delete process.env[key];
  Object.assign(process.env, { FAKE_UVC: 'ptz', FAKE_UVC_REL: '1' });
  const link = new UvcNativeLink({ exe: process.execPath, args: [path.join(__dirname, 'fake-uvc-helper.js')] });
  const usb = new UvcCamera({
    label: 'USB Camera (1bcf:2c99)', link, timing: { tickMs: 10, ptFullS: 0.5, zoomFullS: 0.5, focusFullS: 0.5, retryMs: 80, stepSettleMs: 20, kickGapMs: 30 },
  });
  await usb.connect();
  current = usb;
  store.settings.camera = { protocol: 'usb', usbLabel: 'USB Camera (1bcf:2c99)' };
  r = await req(`/api/dev/raw?pan=-37&zoom=222&bogus=9&${k}`, { method: 'POST' });
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual(r.json.sent, { pan: -37, zoom: 222 });
  assert.deepStrictEqual([r.json.reply.pan, r.json.reply.zoom], [-37, 222]);
  r = await req(`/api/dev/position?${k}`);
  assert.deepStrictEqual([r.json.mode, r.json.pos.kind, r.json.pos.pan, r.json.pos.zoom], ['raw', 'usb', -37, 222]);
  assert.ok(cmdlog.text().includes('valori diretti'), 'nel registro');
  r = await req(`/api/dev/info?${k}`);
  assert.strictEqual(r.json.driver.kind, 'usb');
  assert.ok(r.json.driver.axes && r.json.driver.axes.pan);
  ok('USB: valori diretti mandati così come sono, letti dalla rete, scritti nel registro');

  // --- spegnimento dalla rete
  r = await req(`/api/dev/off?${k}`, { method: 'POST' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(offCalls, 1, 'spenta subito, prima della prossima richiesta');
  assert.strictEqual((await req(`/api/dev/info?${k}`)).status, 404);
  assert.strictEqual((await req(`/api/state?${k}`)).status, 200, 'gli altri indirizzi restano');
  ok('spenta dalla rete: /api/dev non risponde più, il resto sì');

  await server.stop();
  await usb.disconnect();
  link.destroy();
  await cam.disconnect();
  fake.close();
  console.log(`devmode: ${pass} prove superate`);
}

main().then(() => process.exit(0)).catch((e) => {
  console.error(e);
  process.exit(1);
});
