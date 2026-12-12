#!/usr/bin/env node
'use strict';
// Prova completa della camera dalla rete (modalità sviluppo di PTZ Hub 1.5.9 sul PC), dal Mac.
// LA CAMERA SI MUOVE. Via USB la Tenveo dichiara per pan e tilt solo l'ultimo valore ricevuto
// (eco), non dove è davvero la testa: per quegli assi lo script chiede cosa ha fatto la camera.
// Lo zoom invece si legge davvero e lo script lo misura da solo.
// Tutto finisce in test-log/ (comandi, risposte, letture ogni 100 ms, risposte, registro di PTZ Hub).
//
//   node tools/ptztest.js               host e chiave da .ptzdev.json (scritto da ptzdev.js --save)
//   node tools/ptztest.js --solo 9,10   solo alcune prove
//   node tools/ptztest.js --host IP:8765 --key CHIAVE
//
// Risposte: il numero dell'opzione e Invio, oppure una frase (si salva com'è). Ctrl+C = STOP e salva.

const fs = require('fs');
const path = require('path');
const http = require('http');
const readline = require('readline');

// ---- argomenti e collegamento ----------------------------------------------

const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : undefined;
};
let conf = {};
try { conf = JSON.parse(fs.readFileSync(path.join(process.cwd(), '.ptzdev.json'), 'utf8')); } catch (_) { /* nessun file */ }
const HOST = arg('host') || process.env.PTZ_HOST || conf.host;
const KEY = arg('key') || process.env.PTZ_KEY || conf.key;
if (!HOST || !KEY) {
  console.error('Mancano host e chiave: lancia prima «node tools/ptzdev.js --host IP:8765 --key CHIAVE --save info».');
  process.exit(2);
}
const [HOSTNAME, PORT] = (() => {
  const m = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(String(HOST).replace(/^https?:\/\//, '').replace(/\/.*$/, ''));
  return [m ? m[1] : HOST, m && m[2] ? Number(m[2]) : 8765];
})();
const SOLO = arg('solo') ? new Set(arg('solo').split(',').map((s) => s.trim())) : null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function api(p, { method = 'GET', timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const sep = p.includes('?') ? '&' : '?';
    const req = http.request({
      hostname: HOSTNAME, port: PORT, path: `/api/${p}${sep}k=${encodeURIComponent(KEY)}`, method, timeout,
    }, (res) => {
      const c = [];
      res.on('data', (d) => c.push(d));
      res.on('end', () => {
        let j;
        try { j = JSON.parse(Buffer.concat(c).toString()); } catch (_) { j = { ok: false, error: Buffer.concat(c).toString().slice(0, 200) }; }
        if (res.statusCode >= 400 || j.ok === false) reject(new Error(`${res.statusCode}: ${j.error || 'errore'}`));
        else resolve(j);
      });
    });
    req.on('timeout', () => req.destroy(new Error('il PC non risponde (timeout)')));
    req.on('error', reject);
    req.end();
  });
}

// ---- registro su file -------------------------------------------------------

const DIR = path.join(process.cwd(), 'test-log');
fs.mkdirSync(DIR, { recursive: true });
const startedAt = new Date();
const pad = (n, w = 2) => String(n).padStart(w, '0');
const fileBase = `ptztest-${startedAt.getFullYear()}${pad(startedAt.getMonth() + 1)}${pad(startedAt.getDate())}-${pad(startedAt.getHours())}${pad(startedAt.getMinutes())}${pad(startedAt.getSeconds())}`;
const TXT = path.join(DIR, `${fileBase}.txt`);
const JSONF = path.join(DIR, `${fileBase}.json`);
const T0 = Date.now();
const stamp = () => {
  const d = new Date();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
};
const data = { startedAt: startedAt.toISOString(), host: `${HOSTNAME}:${PORT}`, info: null, steps: [], summary: [] };
let current = null; // prova in corso

function log(text, { quiet = false } = {}) {
  const line = `${stamp()} ${text}`;
  fs.appendFileSync(TXT, `${line}\n`);
  if (!quiet) console.log(text);
}

function event(kind, payload) {
  const e = { t: Date.now() - (current ? current.t0 : T0), kind, ...payload };
  if (current) current.events.push(e);
  return e;
}

function saveJson() {
  try { fs.writeFileSync(JSONF, JSON.stringify(data, null, 2)); } catch (_) { /* si riprova alla fine */ }
}

// ---- letture continue (ogni 100 ms, una riga quando cambia) -----------------

let lastPos = null;
let polling = false;
const posLine = (p) => `pan ${p.pan}  tilt ${p.tilt}  zoom ${p.zoom}`;

async function poller() {
  polling = true;
  let errors = 0;
  while (polling) {
    const t = Date.now();
    try {
      // eslint-disable-next-line no-await-in-loop
      const r = await api('dev/position', { timeout: 3000 });
      const p = r.pos || {};
      const key = posLine(p);
      if (!lastPos || key !== posLine(lastPos)) {
        log(`   lettura ${key}`, { quiet: true });
        event('read', { pan: p.pan, tilt: p.tilt, zoom: p.zoom });
      }
      lastPos = p;
      errors = 0;
    } catch (e) {
      errors += 1;
      if (errors === 1) log(`   ! lettura non riuscita: ${e.message}`, { quiet: true });
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(Math.max(0, 100 - (Date.now() - t)));
  }
}

// ---- domande ----------------------------------------------------------------

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const lineQueue = [];
const lineWaiters = [];
rl.on('line', (l) => {
  if (lineWaiters.length) lineWaiters.shift()(l);
  else lineQueue.push(l);
});
rl.on('close', () => { while (lineWaiters.length) lineWaiters.shift()(''); });
const nextLine = () => (lineQueue.length ? Promise.resolve(lineQueue.shift()) : new Promise((r) => lineWaiters.push(r)));

async function ask(question, options) {
  console.log(`\n   ${question}`);
  options.forEach((o, i) => console.log(`     ${i + 1}) ${o}`));
  process.stdout.write('   > ');
  const raw = (await nextLine()).trim();
  const n = Number(raw);
  const answer = Number.isInteger(n) && n >= 1 && n <= options.length ? options[n - 1] : (raw || '(nessuna risposta)');
  log(`   ? ${question} → ${answer}`, { quiet: true });
  event('answer', { question, answer });
  if (current) current.answers.push({ question, answer });
  return answer;
}

// Invio quando la camera si ferma: tempo dall'ultimo comando (a occhio, ±0,3 s)
async function enter(text) {
  const from = current && current.lastCmdAt ? current.lastCmdAt : Date.now();
  process.stdout.write(`\n   ${text} [Invio] `);
  await nextLine();
  const ms = Date.now() - from;
  log(`   ⏎ ${text} (${(ms / 1000).toFixed(1)} s dall'ultimo comando)`, { quiet: true });
  event('enter', { text, ms });
  return ms;
}

// ---- comandi ----------------------------------------------------------------

async function raw(v) {
  const q = Object.entries(v).filter(([, x]) => x != null).map(([k, x]) => `${k}=${encodeURIComponent(x)}`).join('&');
  if (current) current.lastCmdAt = Date.now();
  log(`   → valori diretti ${JSON.stringify(v)}`, { quiet: true });
  const r = await api(`dev/raw?${q}`, { method: 'POST' });
  log(`   ← risposta ${posLine(r.reply || {})}`, { quiet: true });
  event('raw', { sent: r.sent, reply: r.reply });
  return r.reply || {};
}

async function stop() {
  log('   → STOP', { quiet: true });
  event('stop', {});
  try { await api('stop', { timeout: 3000 }); } catch (e) { log(`   ! STOP: ${e.message}`); }
}

// comandi «tieni premuto» come il pannello OBS (va rinnovato ogni 200 ms), poi STOP
async function hold(seq, ms, every = 200) {
  if (current) current.lastCmdAt = Date.now();
  const end = Date.now() + ms;
  for (let i = 0; Date.now() < end; i++) {
    const v = seq[i % seq.length];
    const q = `x=${v.x || 0}&y=${v.y || 0}&z=${v.z || 0}`;
    log(`   → movimento ${q}`, { quiet: true });
    event('move', { x: v.x || 0, y: v.y || 0, z: v.z || 0 });
    try {
      // eslint-disable-next-line no-await-in-loop
      await api(`move?${q}`, { timeout: 3000 });
    } catch (e) {
      log(`   ! movimento: ${e.message}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(every);
  }
  await stop();
  if (current) current.lastCmdAt = Date.now();
  await sleep(700); // dopo STOP PTZ Hub ignora per 0,4 s i movimenti da fuori
}

// zoom: si legge davvero, si aspetta che la lettura resti ferma per quietMs
async function zoomSettle(target, { timeout = 20000, quietMs = 800 } = {}) {
  const from = target == null || !current.lastCmdAt ? Date.now() : current.lastCmdAt;
  let last = null;
  let since = Date.now();
  let moveEnd = from;
  while (Date.now() - from < timeout) {
    // eslint-disable-next-line no-await-in-loop
    const p = (await api('dev/position', { timeout: 3000 })).pos || {};
    if (p.zoom !== last) { last = p.zoom; since = Date.now(); moveEnd = since; }
    if (Date.now() - since >= quietMs) break;
    // eslint-disable-next-line no-await-in-loop
    await sleep(100);
  }
  const ms = moveEnd - from;
  const r = { target, final: last, ms, ok: target == null ? null : last === target };
  log(`   zoom fermo a ${last}${target != null ? ` (chiesto ${target})` : ''} dopo ${(ms / 1000).toFixed(1)} s`);
  event('zoomSettle', r);
  return r;
}

// ---- assi -------------------------------------------------------------------

let AX = { pan: { min: -180, max: 180 }, tilt: { min: -90, max: 90 }, zoom: { min: 1, max: 100 } };
const clampAx = (k, v) => Math.max(AX[k].min, Math.min(AX[k].max, Math.round(v)));
let base = null;

// Porta la camera in un punto sicuro. moved: la testa può essere altrove (telecomando, comandi a
// velocità) e la camera ignora un valore uguale all'ultimo ricevuto → prima un passo accanto.
// Un asse alla volta: la Tenveo può scartare il tilt mandato subito dopo il pan.
async function goTo(target, { moved = true, label = '' } = {}) {
  const cur = (await api('dev/position')).pos || {};
  for (const k of ['pan', 'tilt']) {
    if (target[k] == null) continue;
    const v = clampAx(k, target[k]);
    if (cur[k] === v) {
      if (!moved) continue;
      const kick = v < AX[k].max ? v + 1 : v - 1;
      // eslint-disable-next-line no-await-in-loop
      await raw({ [k]: kick });
      // eslint-disable-next-line no-await-in-loop
      await enter(`(${label || 'ritorno'}) ${k} quasi sul punto: Invio quando è ferma`);
    }
    // eslint-disable-next-line no-await-in-loop
    await raw({ [k]: v });
    // eslint-disable-next-line no-await-in-loop
    await enter(`(${label || 'ritorno'}) ${k} sul punto: Invio quando è ferma`);
  }
  if (target.zoom != null && cur.zoom !== clampAx('zoom', target.zoom)) {
    await raw({ zoom: clampAx('zoom', target.zoom) });
    await zoomSettle(clampAx('zoom', target.zoom));
  }
}

// ---- prove ------------------------------------------------------------------

async function step(id, title, fn) {
  if (SOLO && !SOLO.has(String(id)) && !['0', '99'].includes(String(id))) return;
  current = { id: String(id), title, t0: Date.now(), events: [], answers: [] };
  data.steps.push(current);
  console.log(`\n━━ Prova ${id}: ${title}`);
  log(`== PROVA ${id}: ${title}`, { quiet: true });
  try {
    await fn();
  } catch (e) {
    current.error = e.message;
    log(`   ! errore: ${e.message}`);
    await stop();
  }
  current.ms = Date.now() - current.t0;
  saveJson();
}

const MOVED = ['sì, si è mossa', 'no, è rimasta ferma', 'un piccolo scatto', 'non so / non ho visto'];

// prima lettura uguale al valore mandato: quanto dopo il comando (eco = subito)
function echoMs(axis, value) {
  const raws = current.events.filter((e) => e.kind === 'raw');
  const at = raws.length ? raws[raws.length - 1].t : 0;
  const r = current.events.find((e) => e.kind === 'read' && e.t >= at && e[axis] === value);
  return r ? r.t - at : null;
}

async function run() {
  const info = await api('dev/info');
  data.info = info;
  if (info.driver && info.driver.axes) {
    for (const k of ['pan', 'tilt', 'zoom']) {
      const a = info.driver.axes[k];
      if (a && Number.isFinite(a.min) && Number.isFinite(a.max)) AX[k] = { min: a.min, max: a.max };
    }
  }
  const logStart = (await api('dev/log')).next;
  const p0 = (await api('dev/position')).pos || {};
  base = { pan: p0.pan, tilt: p0.tilt, zoom: p0.zoom };
  log(`PTZ Hub ${info.version} su ${info.host} (${info.platform}), camera ${info.camera && (info.camera.name || info.camera.usbLabel || info.camera.host)} via ${info.camera && info.camera.protocol}`);
  log(`Punto di partenza (letto): ${posLine(base)} — assi ${JSON.stringify(AX)}`);
  console.log(`\nLog: ${TXT}`);
  console.log('\nLA CAMERA SI MUOVERÀ PIÙ VOLTE. Tieni d\'occhio la camera (o l\'immagine in OBS).');
  const go = await ask('Nessuno la sta usando e posso partire?', ['sì, parti', 'no, esci']);
  if (go !== 'sì, parti') return;
  poller();

  await step(0, 'Partenza: porto la camera sul punto di partenza', async () => {
    await goTo(base, { moved: true, label: 'partenza' });
  });

  await step(1, 'Pan assoluto +20 (la lettura è un\'eco?)', async () => {
    await raw({ pan: clampAx('pan', base.pan + 20) });
    const ms = await enter('Invio appena la camera si FERMA (se non si muove, Invio subito)');
    await ask('Cosa ha fatto?', MOVED);
    current.echoMs = echoMs('pan', clampAx('pan', base.pan + 20));
    current.travelMs = ms;
  });

  await step(2, 'Tilt assoluto +10', async () => {
    await raw({ tilt: clampAx('tilt', base.tilt + 10) });
    current.travelMs = await enter('Invio appena la camera si FERMA');
    await ask('Cosa ha fatto?', ['si è alzata', 'si è abbassata', 'è rimasta ferma', 'altro / non so']);
  });

  await step(3, 'Pan e tilt nello stesso comando', async () => {
    await raw({ pan: clampAx('pan', base.pan - 20), tilt: clampAx('tilt', base.tilt - 5) });
    current.travelMs = await enter('Invio appena la camera si FERMA');
    await ask('Quali assi si sono mossi?', ['tutti e due (destra/sinistra e su/giù)', 'solo destra/sinistra', 'solo su/giù', 'nessuno']);
  });

  await step(4, 'Comando nuovo mentre la testa si muove', async () => {
    console.log('   Mando pan +60 e, dopo un quarto di secondo, di nuovo il punto di partenza.');
    await raw({ pan: clampAx('pan', base.pan + 60) });
    await sleep(250);
    await raw({ pan: base.pan === clampAx('pan', base.pan - 20) ? clampAx('pan', base.pan + 1) : base.pan });
    current.travelMs = await enter('Invio appena la camera si FERMA');
    await ask('Dove si è fermata?', ['al punto di partenza (il secondo comando ha vinto)', 'lontano, verso +60 (il secondo comando è stato scartato)', 'a metà strada', 'altro / non so']);
  });

  await step(5, 'Stesso valore dopo il telecomando', async () => {
    await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: 'prova 5' });
    await enter('Ora muovi la camera COL TELECOMANDO dove vuoi (lontano), poi');
    await raw({ pan: base.pan, tilt: base.tilt });
    await enter('Mandato lo STESSO valore di prima: Invio quando hai visto cosa fa');
    await ask('Stesso valore: cosa ha fatto?', ['è tornata sul punto', 'è rimasta dov\'era', 'solo in parte', 'non so']);
    await raw({ pan: clampAx('pan', base.pan + 1), tilt: base.tilt });
    await enter('Mandato un valore diverso di 1 (pan): Invio quando hai visto cosa fa');
    await ask('Valore diverso di 1: cosa ha fatto?', ['è tornata sul punto (quasi)', 'è rimasta dov\'era', 'solo in parte', 'non so']);
  });

  await step(6, 'Tempo per 90° di pan, andata e ritorno', async () => {
    await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: 'prova 6' });
    await raw({ pan: clampAx('pan', base.pan - 90) });
    current.goMs = await enter('Invio appena la camera si FERMA (andata)');
    await raw({ pan: base.pan });
    current.backMs = await enter('Invio appena la camera si FERMA (ritorno)');
    await ask('Si è mossa in modo fluido o a scatti?', ['fluido', 'a scatti', 'non si è mossa', 'altro']);
  });

  await step(7, 'Tempo per 30° di tilt, andata e ritorno', async () => {
    await raw({ tilt: clampAx('tilt', base.tilt + 30) });
    current.goMs = await enter('Invio appena la camera si FERMA (andata)');
    await raw({ tilt: base.tilt });
    current.backMs = await enter('Invio appena la camera si FERMA (ritorno)');
  });

  await step(8, 'Passo minimo (1 unità)', async () => {
    const SIZE = ['non l\'ho visto muovere', 'pochissimo (va bene per centrare)', 'uno scatto evidente', 'tanto'];
    await raw({ pan: clampAx('pan', base.pan + 1) });
    await sleep(1200);
    await ask('Pan +1: quanto si è mossa?', SIZE);
    await raw({ pan: base.pan });
    await sleep(1200);
    await raw({ tilt: clampAx('tilt', base.tilt + 1) });
    await sleep(1200);
    await ask('Tilt +1: quanto si è mossa?', SIZE);
    await raw({ tilt: base.tilt });
    await sleep(1200);
  });

  // Daniele: col telecomando i movimenti sono più brevi e precisi. Confronto col passo minimo USB
  // (1 unità, prova 8). Lo zoom si misura dalle letture, la testa a occhio.
  await step('8b', 'Telecomando a confronto (tocco e tenuta)', async () => {
    const CMP = ['più piccolo del passo di PTZ Hub', 'uguale', 'più grande', 'non si è mossa', 'non so'];
    await enter('Premi UNA volta, breve, la freccia DESTRA del telecomando, poi');
    await ask('Lo spostamento, rispetto al «pan +1» della prova 8, era:', CMP);
    await enter('Premi UNA volta, breve, la freccia SU del telecomando, poi');
    await ask('Lo spostamento, rispetto al «tilt +1» della prova 8, era:', CMP);
    await enter('Tieni premuta la freccia SINISTRA del telecomando per circa 2 secondi, poi');
    await ask('Com\'era il movimento?', ['fluido e lento', 'fluido e veloce', 'a scatti', 'altro']);
    const z0 = (await api('dev/position')).pos.zoom;
    await enter('PRIMA premi UNA volta, breve, lo zoom AVVICINA (T / +) del telecomando, DOPO premi Invio qui');
    const z1 = (await zoomSettle(null, { quietMs: 1000 })).final;
    await enter('PRIMA tieni premuto lo zoom ALLONTANA (W / −) del telecomando per circa 2 secondi, DOPO premi Invio qui');
    const z2 = (await zoomSettle(null, { quietMs: 1000 })).final;
    current.remoteZoom = { start: z0, tap: z1 - z0, hold2s: z2 - z1 };
    log(`   telecomando: tocco zoom ${z1 - z0 >= 0 ? '+' : ''}${z1 - z0}, tenuta 2 s ${z2 - z1 >= 0 ? '+' : ''}${z2 - z1} (unità USB 1–100)`);
    await goTo(base, { moved: true, label: 'dopo il telecomando' });
  });

  await step(9, 'Zoom assoluto (misura automatica)', async () => {
    console.log('   Zoom al minimo, al massimo, a metà e di nuovo com\'era: misuro io dalle letture.');
    const results = [];
    for (const z of [AX.zoom.min, AX.zoom.max, Math.round((AX.zoom.min + AX.zoom.max) / 2), base.zoom]) {
      // eslint-disable-next-line no-await-in-loop
      await raw({ zoom: z });
      // eslint-disable-next-line no-await-in-loop
      results.push(await zoomSettle(z));
    }
    current.zoom = results;
  });

  await step(10, 'Zoom tenuto, come i tasti Avvicina/Allarga (misura automatica)', async () => {
    const mid = Math.round((AX.zoom.min + AX.zoom.max) / 2);
    await raw({ zoom: mid });
    await zoomSettle(mid);
    const runs = [];
    for (const [name, z] of [['Lento, avvicina', 0.15], ['Lento, allarga', -0.15], ['Veloce, avvicina', 0.7], ['Veloce, allarga', -0.7]]) {
      const before = (await api('dev/position')).pos.zoom; // eslint-disable-line no-await-in-loop
      await hold([{ z }], 2000, 250); // eslint-disable-line no-await-in-loop
      const after = await zoomSettle(null, { quietMs: 600 }); // eslint-disable-line no-await-in-loop
      const r = { name, before, after: after.final, delta: after.final - before };
      log(`   ${name}: zoom da ${before} a ${after.final} in 2 s (${r.delta > 0 ? '+' : ''}${r.delta})`);
      runs.push(r);
    }
    current.zoomHold = runs;
    await raw({ zoom: base.zoom });
    await zoomSettle(base.zoom);
  });

  const SPEED = ['ferma', 'un solo scatto', 'più scatti', 'movimento continuo e fluido', 'altro'];

  await step(11, '«Veloce» di oggi: stessa velocità ripetuta (pan)', async () => {
    await goTo({ pan: base.pan, tilt: base.tilt }, { moved: false, label: 'prova 11' });
    await hold([{ x: 1 }], 2500);
    await ask('Cosa ha fatto mentre «tenevo premuto» per 2,5 s?', SPEED);
  });

  await step(12, 'Due velocità vicine alternate, alte (pan 10/9)', async () => {
    await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: 'prova 12' });
    await hold([{ x: 1 }, { x: 0.9 }], 2500);
    await ask('Cosa ha fatto?', SPEED);
  });

  await step(13, 'Due velocità vicine alternate, basse (pan 1/2)', async () => {
    await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: 'prova 13' });
    await hold([{ x: 0.05 }, { x: 0.1 }], 3000);
    await ask('Cosa ha fatto?', SPEED);
  });

  await step(14, 'Due velocità vicine alternate (tilt 10/9)', async () => {
    await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: 'prova 14' });
    await hold([{ y: 1 }, { y: 0.9 }], 2000);
    await ask('Cosa ha fatto?', SPEED);
  });

  await step(15, 'Velocità e STOP: si ferma subito?', async () => {
    await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: 'prova 15' });
    await hold([{ x: 1 }, { x: 0.9 }], 1500);
    await ask('Al comando STOP (fine dei 1,5 s) si è fermata subito?', ['sì, subito', 'dopo un po\'', 'non si è mai mossa', 'non si è fermata (premi STOP!)']);
  });


  // ---- 1.5.10: cosa succede ai comandi mentre la testa si muove, STOP, tempi veri ----

  await step(16, 'Secondo asse mandato mentre il primo si muove', async () => {
    await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: 'prova 16' });
    console.log('   Mando pan +80 e, mezzo secondo dopo, tilt +10.');
    await raw({ pan: clampAx('pan', base.pan + 80) });
    await sleep(500);
    await raw({ tilt: clampAx('tilt', base.tilt + 10) });
    await enter('Invio quando la camera è del tutto FERMA');
    await ask('Alla fine si è anche ALZATA?', ['sì, si è alzata', 'no, si è mossa solo a destra/sinistra', 'non so']);
  });

  await step(17, 'STOP di PTZ Hub durante un movimento lungo', async () => {
    await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: 'prova 17' });
    console.log('   Mando pan −80 e, dopo un secondo, STOP.');
    await raw({ pan: clampAx('pan', base.pan - 80) });
    await sleep(1000);
    await stop();
    await enter('Invio quando la camera è FERMA');
    await ask('Si è fermata a metà strada con STOP?', ['sì, subito', 'no, è arrivata fino in fondo', 'ha rallentato o fatto uno scatto e poi ha continuato', 'non so']);
  });

  await step(18, 'Fermare un movimento lungo con un comando a velocità', async () => {
    await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: 'prova 18' });
    console.log('   Mando pan +80 e, dopo un secondo, «velocità 1» e subito «velocità 0».');
    await raw({ pan: clampAx('pan', base.pan + 80) });
    await sleep(1000);
    if (current) current.lastCmdAt = Date.now();
    await api('move?x=0.05&y=0&z=0', { timeout: 3000 });
    event('move', { x: 0.05 });
    await sleep(150);
    await api('move?x=0&y=0&z=0', { timeout: 3000 });
    event('move', { x: 0 });
    await enter('Invio quando la camera è FERMA');
    await ask('Si è fermata a metà strada?', ['sì, subito', 'no, è arrivata fino in fondo', 'ha fatto uno scatto e poi ha continuato', 'non so']);
  });

  await step(19, 'Tempi su distanze lunghe (pan 160°, tilt 55°)', async () => {
    await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: 'prova 19' });
    const legs = [];
    const leg = async (axis, from, to) => {
      await raw({ [axis]: to });
      const ms = await enter(`${axis} da ${from} a ${to}: Invio appena la camera si FERMA`);
      legs.push({ axis, from, to, deg: Math.abs(to - from), ms });
    };
    const pA = clampAx('pan', base.pan - 80);
    const pB = clampAx('pan', base.pan + 80);
    await leg('pan', base.pan, pA);
    await leg('pan', pA, pB);
    await leg('pan', pB, base.pan);
    const tA = clampAx('tilt', base.tilt + 30);
    const tB = clampAx('tilt', base.tilt - 25);
    await leg('tilt', base.tilt, tA);
    await leg('tilt', tA, tB);
    await leg('tilt', tB, base.tilt);
    // tempo di reazione stimato 0,4 s
    for (const l of legs) l.degPerS = Math.round((l.deg / Math.max(0.3, l.ms / 1000 - 0.4)) * 10) / 10;
    current.legs = legs;
    log(`   velocità stimate: ${legs.map((l) => `${l.axis} ${l.deg}° in ${(l.ms / 1000).toFixed(1)} s ≈ ${l.degPerS}°/s`).join('; ')}`);
  });

  // ---- per uno STOP vero e per l'attesa minima tra pan e tilt ----

  await step(20, 'Comando nuovo sullo STESSO asse durante il movimento', async () => {
    const OPT = ['si è fermata più o meno lì, senza tornare indietro (come uno STOP)', 'è arrivata in fondo e poi è tornata indietro', 'è arrivata in fondo ed è rimasta lì', 'altro / non so'];
    await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: 'prova 20' });
    console.log('   Mando pan +80 e, dopo 1,5 s, pan +30 (circa dove dovrebbe trovarsi in quel momento).');
    await raw({ pan: clampAx('pan', base.pan + 80) });
    await sleep(1500);
    await raw({ pan: clampAx('pan', base.pan + 30) });
    await enter('Invio quando la camera è FERMA');
    await ask('Pan: cosa ha fatto?', OPT);
    await goTo({ pan: base.pan }, { moved: false, label: 'prova 20' });
    console.log('   Ora tilt +40 e, dopo 1,5 s, tilt +15.');
    await raw({ tilt: clampAx('tilt', base.tilt + 40) });
    await sleep(1500);
    await raw({ tilt: clampAx('tilt', base.tilt + 15) });
    await enter('Invio quando la camera è FERMA');
    await ask('Tilt: cosa ha fatto?', OPT);
  });

  for (const [id, gap] of [[21, 100], [22, 250]]) {
    // eslint-disable-next-line no-await-in-loop
    await step(id, `Tilt mandato ${gap} ms dopo il pan`, async () => {
      await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: `prova ${id}` });
      await raw({ pan: clampAx('pan', base.pan - 30) });
      await sleep(gap);
      await raw({ tilt: clampAx('tilt', base.tilt + 8) });
      await enter('Invio quando la camera è FERMA');
      await ask('Si è mossa anche in su/giù (tilt)?', ['sì, tutti e due gli assi', 'no, solo destra/sinistra', 'non so']);
    });
  }

  // ---- 1.5.10: come la camera decide se un valore è «uguale», e quanto aspettare tra due passi ----

  await step(23, 'Valore scartato e poi rimandato', async () => {
    await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: 'prova 23' });
    console.log('   Mando pan +60 e, dopo 0,6 s (mentre si muove), pan +20: dovrebbe essere scartato.');
    await raw({ pan: clampAx('pan', base.pan + 60) });
    await sleep(600);
    await raw({ pan: clampAx('pan', base.pan + 20) });
    await enter('Invio quando la camera è del tutto FERMA');
    await ask('Dove si è fermata?', ['lontano, verso +60 (il +20 è stato scartato)', 'vicino, al +20', 'altro / non so']);
    console.log('   Ora rimando lo STESSO +20 di prima, a camera ferma.');
    await raw({ pan: clampAx('pan', base.pan + 20) });
    await enter('Invio quando hai visto cosa fa');
    await ask('Con il +20 rimandato:', ['si è mossa, è andata al +20', 'è rimasta ferma', 'altro / non so']);
  });

  for (const [id, axis, gap] of [[24, 'pan', 150], [25, 'pan', 300], [26, 'pan', 500], [27, 'tilt', 300], [28, 'tilt', 500]]) {
    // eslint-disable-next-line no-await-in-loop
    await step(id, `Due passi da 1 sul ${axis} a ${gap} ms di distanza`, async () => {
      await goTo({ pan: base.pan, tilt: base.tilt }, { moved: true, label: `prova ${id}` });
      await sleep(800);
      console.log(`   Guarda la camera: due passi da 1 sul ${axis}, il secondo ${gap} ms dopo il primo.`);
      await sleep(1200);
      await raw({ [axis]: clampAx(axis, base[axis] + 1) });
      await sleep(gap);
      await raw({ [axis]: clampAx(axis, base[axis] + 2) });
      await sleep(1500);
      await ask('Quanti scatti hai visto?', ['uno', 'due', 'non so']);
    });
  }

  await step(99, 'Ritorno al punto di partenza', async () => {
    await goTo(base, { moved: true, label: 'fine' });
  });

  // registro di PTZ Hub dall'inizio della prova
  try {
    const l = await api(`dev/log?since=${logStart}`);
    data.ptzhubLog = l.lines;
    fs.appendFileSync(TXT, `\n== REGISTRO COMANDI DI PTZ HUB (dall'inizio della prova)\n${l.lines.join('\n')}\n`);
  } catch (e) { log(`! registro di PTZ Hub: ${e.message}`); }
}

// ---- riepilogo ----------------------------------------------------------------

function summary() {
  const out = ['', '== RIEPILOGO'];
  for (const s of data.steps) {
    const extra = [];
    if (s.echoMs != null) extra.push(`lettura = valore mandato dopo ${s.echoMs} ms`);
    if (s.travelMs != null) extra.push(`ferma dopo ${(s.travelMs / 1000).toFixed(1)} s`);
    if (s.goMs != null) extra.push(`andata ${(s.goMs / 1000).toFixed(1)} s, ritorno ${(s.backMs / 1000).toFixed(1)} s`);
    if (s.zoom) extra.push(s.zoom.map((z) => `zoom→${z.target}: ${z.final} in ${(z.ms / 1000).toFixed(1)} s`).join('; '));
    if (s.zoomHold) extra.push(s.zoomHold.map((z) => `${z.name} ${z.delta > 0 ? '+' : ''}${z.delta}`).join('; '));
    if (s.legs) extra.push(s.legs.map((l) => `${l.axis} ${l.deg}° in ${(l.ms / 1000).toFixed(1)} s ≈ ${l.degPerS}°/s`).join('; '));
    if (s.remoteZoom) extra.push(`telecomando: tocco zoom ${s.remoteZoom.tap}, tenuta 2 s ${s.remoteZoom.hold2s} (unità USB)`);
    const ans = s.answers.map((x) => `${x.question} ${x.answer}`);
    out.push(`${s.id}. ${s.title}${s.error ? ` — ERRORE ${s.error}` : ''}`);
    for (const x of [...ans, ...extra]) out.push(`     ${x}`);
  }
  data.summary = out;
  fs.appendFileSync(TXT, `${out.join('\n')}\n`);
  console.log(out.join('\n'));
}

let ending = false;
async function finish(code = 0) {
  if (ending) return;
  ending = true;
  polling = false;
  summary();
  data.endedAt = new Date().toISOString();
  saveJson();
  console.log(`\nSalvato:\n  ${TXT}\n  ${JSONF}`);
  rl.close();
  process.exit(code);
}

async function abort() {
  if (ending) return;
  console.log('\nInterrotta: mando STOP e salvo.');
  log('!! interrotta con Ctrl+C', { quiet: true });
  await stop();
  await finish(130);
}
process.on('SIGINT', abort);
rl.on('SIGINT', abort);

run().then(() => finish(0), async (e) => {
  log(`!! ${e.message}`);
  await stop();
  await finish(1);
});
