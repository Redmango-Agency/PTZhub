#!/usr/bin/env node
'use strict';
// Modalità sviluppo di PTZ Hub vista da un altro computer della stessa rete (es. il Mac).
// Legge posizione, registro comandi, taratura e impostazioni del PC su cui gira PTZ Hub,
// senza toccarlo. Sul PC: Impostazioni › Comandi esterni › Modalità sviluppo (si copia il comando).
//
//   node tools/ptzdev.js --host 192.168.1.20:8765 --key CHIAVE --save info
//   node tools/ptzdev.js watch          (dopo --save host e chiave stanno in .ptzdev.json)
//
// Nessuna dipendenza: basta Node 18 o più recente.

const fs = require('fs');
const path = require('path');
const http = require('http');

const HELP = `Uso: node tools/ptzdev.js [--host IP[:porta]] [--key CHIAVE] [--save] [--json] <comando>

Letture (la camera non si muove):
  info                    versione, camera, driver, velocità, profilo, programmi che usano la camera
  pos [--still]           posizione dichiarata dalla camera (--still: aspetta la testa ferma)
  watch [--ms 400] [--all] posizione continua, una riga quando cambia (--all: sempre). Ctrl+C per finire
  log [--follow]          registro comandi (--follow: resta in ascolto e stampa le righe nuove)
  settings                impostazioni e inquadrature, senza password né miniature
  report                  ultimo rapporto di taratura e taratura in corso

Comandi (la camera si muove):
  calibrate               avvia la taratura e ne segue l'avanzamento (Ctrl+C = STOP)
  raw pan=N tilt=N zoom=N solo USB: valori assoluti così come sono (anche focusDistance=, focusMode=manual|continuous)
  recall N                richiama l'inquadratura N (da 1)
  nudge up|down|left|right [ms]    piccolo spostamento
  zoom in|out [ms]        zoom a impulso
  stop                    STOP
  home                    posizione iniziale

  off                     spegne la modalità sviluppo sul PC

Host e chiave: --host/--key, oppure PTZ_HOST/PTZ_KEY, oppure .ptzdev.json nella cartella corrente
(lo scrive --save; non va su GitHub).`;

// ---- argomenti ------------------------------------------------------------

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--save') opts.save = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--still') opts.still = true;
    else if (a === '--follow' || a === '-f') opts.follow = true;
    else if (a === '--all') opts.all = true;
    else if (a.startsWith('--') && a.includes('=')) { const [k, v] = a.slice(2).split(/=(.*)/s); opts[k] = v; }
    else if (['--host', '--key', '--ms'].includes(a)) { opts[a.slice(2)] = argv[i + 1]; i += 1; }
    else opts._.push(a);
  }
  return opts;
}

const CONF = path.join(process.cwd(), '.ptzdev.json');

function readConf() {
  try { return JSON.parse(fs.readFileSync(CONF, 'utf8')); } catch (_) { return {}; }
}

function target(opts) {
  const conf = readConf();
  const host = opts.host || process.env.PTZ_HOST || conf.host;
  const key = opts.key || process.env.PTZ_KEY || conf.key;
  if (!host || !key) {
    console.error('Mancano host e chiave: copia il comando da PTZ Hub › Impostazioni › Comandi esterni › Modalità sviluppo.');
    process.exit(2);
  }
  const m = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(String(host).replace(/^https?:\/\//, '').replace(/\/.*$/, ''));
  const t = { hostname: m ? m[1] : host, port: m && m[2] ? Number(m[2]) : 8765, key };
  if (opts.save) {
    fs.writeFileSync(CONF, `${JSON.stringify({ host: `${t.hostname}:${t.port}`, key }, null, 2)}\n`);
    console.error(`Salvato in ${CONF}`);
  }
  return t;
}

// ---- richieste ------------------------------------------------------------

function request(t, apiPath, { method = 'GET', timeout = 15000, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const sep = apiPath.includes('?') ? '&' : '?';
    const req = http.request({
      hostname: t.hostname,
      port: t.port,
      path: `/api/${apiPath}${sep}k=${encodeURIComponent(t.key)}`,
      method,
      timeout,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (raw && res.statusCode === 200) { resolve({ text, headers: res.headers }); return; }
        let body;
        try { body = JSON.parse(text); } catch (_) { body = { ok: false, error: text.slice(0, 300) }; }
        if (res.statusCode >= 400 || body.ok === false) {
          const e = new Error(`${res.statusCode}: ${body.error || 'errore'}`);
          e.status = res.statusCode;
          reject(e);
          return;
        }
        resolve(body);
      });
    });
    req.on('timeout', () => req.destroy(new Error('il PC non risponde (timeout)')));
    req.on('error', (e) => {
      const hint = e.code === 'ECONNREFUSED' ? ' — PTZ Hub è aperto sul PC e la modalità sviluppo è accesa?'
        : e.code === 'EHOSTUNREACH' || e.code === 'ETIMEDOUT' ? ' — il PC è acceso e sulla stessa rete? Firewall di Windows?' : '';
      reject(new Error(`${e.message}${hint}`));
    });
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const stamp = () => {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
};

// posizione su una riga: USB {pan,tilt,zoom,focusDistance,focusMode}, VISCA {pan:{raw},tilt:{raw},zoom,focus},
// ONVIF {x,y,zoom}
function posLine(pos) {
  if (!pos || typeof pos !== 'object') return String(pos);
  const parts = [];
  for (const [k, v] of Object.entries(pos)) {
    if (k === 'kind') continue;
    if (v && typeof v === 'object' && 'raw' in v) parts.push(`${k} ${v.raw}`);
    else if (typeof v === 'number') parts.push(`${k} ${Number.isInteger(v) ? v : v.toFixed(4)}`);
    else if (typeof v === 'string' || typeof v === 'boolean') parts.push(`${k} ${v}`);
  }
  return `${pos.kind ? `[${pos.kind}] ` : ''}${parts.join('  ')}`;
}

const print = (opts, body, pretty) => {
  if (opts.json || !pretty) console.log(JSON.stringify(body, null, 2));
  else pretty(body);
};

// ---- comandi --------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = opts._;
  if (opts.help || !cmd) { console.log(HELP); process.exit(cmd || opts.help ? 0 : 1); }
  const t = target(opts);

  switch (cmd) {
    case 'info':
      print(opts, await request(t, 'dev/info'));
      return;
    case 'settings':
      print(opts, await request(t, 'dev/settings'));
      return;
    case 'report':
      print(opts, await request(t, 'dev/calibration'));
      return;
    case 'pos': {
      const r = await request(t, `dev/position${opts.still ? '?still=1' : ''}`);
      print(opts, r, (b) => console.log(`${stamp()}  ${posLine(b.pos)}  (${b.mode}, ${b.ms} ms)`));
      return;
    }
    case 'watch': {
      const every = Math.max(100, Number(opts.ms) || 400);
      let last = null;
      let errors = 0;
      console.error(`Posizione ogni ${every} ms, una riga quando cambia (Ctrl+C per finire)`);
      for (;;) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const r = await request(t, 'dev/position', { timeout: 5000 });
          const line = posLine(r.pos);
          if (opts.all || line !== last) console.log(`${stamp()}  ${line}`);
          last = line;
          errors = 0;
        } catch (e) {
          errors += 1;
          if (errors === 1 || errors % 10 === 0) console.log(`${stamp()}  ! ${e.message}`);
        }
        // eslint-disable-next-line no-await-in-loop
        await sleep(every);
      }
    }
    case 'log': {
      let since = 0;
      for (let first = true; ; first = false) {
        // eslint-disable-next-line no-await-in-loop
        const r = await request(t, `dev/log?since=${since}`);
        if (r.lost && !first) console.log(`… ${r.lost} righe perse (registro pieno)`);
        for (const l of r.lines) console.log(l);
        since = r.next;
        if (!opts.follow) return;
        // eslint-disable-next-line no-await-in-loop
        await sleep(1000);
      }
    }
    case 'calibrate': {
      const stopNow = async () => {
        try { await request(t, 'stop', { timeout: 3000 }); console.log('\nSTOP mandato'); } catch (e) { console.log(`\nSTOP non riuscito: ${e.message}`); }
        process.exit(130);
      };
      process.on('SIGINT', stopNow);
      await request(t, 'dev/calibrate', { method: 'POST' });
      console.error('Taratura partita: la camera si muove (Ctrl+C = STOP)');
      let lastText = '';
      for (;;) {
        // eslint-disable-next-line no-await-in-loop
        await sleep(700);
        // eslint-disable-next-line no-await-in-loop
        const r = await request(t, 'dev/calibrate');
        const c = r.calibration || {};
        const line = `${Math.round((c.f || 0) * 100)}% ${c.text || ''}`;
        if (line !== lastText) console.log(`${stamp()}  ${line}`);
        lastText = line;
        if (!c.running) {
          if (c.error) console.log(`Errore: ${c.error}`);
          else if (c.result && c.result.cancelled) console.log('Interrotta');
          else console.log(`Finita: ${JSON.stringify(c.result && c.result.summary)}\nRapporto completo: node tools/ptzdev.js report`);
          return;
        }
      }
    }
    case 'raw': {
      const q = rest.filter((a) => /^\w+=/.test(a)).map((a) => a.split('=').map(encodeURIComponent).join('=')).join('&');
      if (!q) throw new Error('scrivi i valori, es. raw pan=10 tilt=-5');
      const r = await request(t, `dev/raw?${q}`, { method: 'POST' });
      print(opts, r, (b) => console.log(`mandato ${JSON.stringify(b.sent)}\nrisposta ${posLine({ kind: 'usb', ...(b.reply || {}) })}`));
      return;
    }
    case 'recall': {
      const n = Number(rest[0]);
      if (!(n >= 1)) throw new Error('numero dell\'inquadratura (da 1)');
      print(opts, await request(t, `recall/${n}`, { timeout: 60000 }));
      return;
    }
    case 'nudge':
    case 'zoom': {
      const dir = rest[0];
      const ms = Number(rest[1]) || 300;
      print(opts, await request(t, `${cmd}/${encodeURIComponent(dir || '')}?ms=${ms}`));
      return;
    }
    case 'stop':
    case 'home':
      print(opts, await request(t, cmd));
      return;
    case 'off':
      print(opts, await request(t, 'dev/off', { method: 'POST' }));
      console.error('Modalità sviluppo spenta sul PC');
      return;
    default:
      console.error(`Comando sconosciuto: ${cmd}\n\n${HELP}`);
      process.exit(1);
  }
}

main().catch((e) => {
  console.error(`Errore: ${e.message}`);
  process.exit(1);
});
