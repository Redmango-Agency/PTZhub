'use strict';
// VISCA via RS232 con una porta seriale finta: velocità e indirizzo giusti o silenzio, byte a pezzi,
// disturbi, adattatore staccato e riattaccato, porta occupata.
const assert = require('assert');
const { EventEmitter } = require('events');
const { createFakeCamera } = require('./fake-visca');
const { ViscaCamera, splitMessages } = require('../src/main/visca');
const { probeSerial } = require('../src/main/serial');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
const ok = (name) => { pass += 1; console.log(`  ok  ${name}`); };

const fake = createFakeCamera({ udpPort: 12901, tcpPort: 12902, sonyPort: 12903, cheap: { unitsPerSpeed: 60, tiltUnitsPerSpeed: 60, jitter: 0, dropWhileMoving: false } });
const line = { baud: 38400, address: 3, plugged: true, busy: false, open: null, tries: [] };

class Port extends EventEmitter {
  constructor(baud) { super(); this.baud = baud; this.buf = Buffer.alloc(0); this.closed = false; }

  write(b) {
    if (this.closed || this.baud !== line.baud) return; // velocità sbagliata: la camera non capisce
    this.buf = Buffer.concat([this.buf, b]);
    const { messages, rest } = splitMessages(this.buf);
    this.buf = Buffer.from(rest);
    for (const m of messages) {
      if (m[0] !== (0x80 | line.address)) continue;
      const cmd = Buffer.from(m); cmd[0] = 0x81;
      for (const r of fake.handle(cmd)) {
        r[0] = (line.address + 8) << 4;
        // disturbo davanti e risposta spezzata in due, come fanno gli adattatori
        const out = [Buffer.concat([Buffer.from([0x00]), r.subarray(0, 2)]), r.subarray(2)];
        this.q = (this.q || sleep(2)).then(async () => {
          for (const b of out) { await sleep(2); if (!this.closed) this.emit('data', b); } // eslint-disable-line no-await-in-loop
        });
      }
    }
  }

  close(cb) { if (!this.closed) { this.closed = true; line.open = null; this.emit('close'); } if (cb) cb(); }
}
const open = async (path, baud) => {
  line.tries.push(baud);
  if (!line.plugged) throw new Error('adattatore scollegato');
  if (line.busy || line.open) throw new Error('porta occupata');
  line.open = new Port(baud);
  return line.open;
};

(async () => {
  let r = await probeSerial('COM3', { open, waitMs: 40 });
  assert.deepStrictEqual(r, { ok: true, baud: 38400, address: 3, position: true });
  assert.strictEqual(line.open, null, 'porta lasciata libera');
  assert.ok(!fake.state.log.some((l) => /^81 01/.test(l)), 'la verifica non manda comandi');
  line.address = 0;
  r = await probeSerial('COM3', { open, waitMs: 20 });
  assert.deepStrictEqual(r, { ok: false });
  line.address = 3;
  ok('verifica: velocità e indirizzo trovati senza muovere la camera');

  const cam = new ViscaCamera({ mode: 'serial', path: 'COM3', baud: 38400, address: 3, openSerial: open, getApproach: () => ({ on: 'auto' }), timing: { pollMs: 40, startGraceMs: 300 } });
  await cam.connect();
  await sleep(200);
  assert.strictEqual(cam.state, 'connected', cam.detail);
  const log0 = fake.state.log.length;
  cam.move(0.5, 0);
  await sleep(300);
  cam.move(0, 0);
  await sleep(150);
  assert.strictEqual(fake.state.log.slice(log0).filter((l) => /^81 01 06 01/.test(l)).length, 2, 'via cavo ogni comando parte una volta sola');
  assert.ok(fake.motor().pan > 50);
  const p = await cam.getPosition();
  fake.place({ pan: -300, tilt: 90, zoom: 0x2000 });
  const g = await cam.gotoPosition(p, 0.8);
  assert.deepStrictEqual([g.verified, g.misses.length], [true, 0]);
  ok('movimento, salvataggio e richiamo esatto');

  // adattatore staccato mentre la testa si muove, poi riattaccato: stop, stato chiaro, si riparte da soli
  cam.move(0.5, 0);
  await sleep(60);
  line.plugged = false;
  line.open.close();
  assert.strictEqual(cam.state, 'disconnected');
  assert.ok(/COM3/.test(cam.detail), cam.detail);
  await assert.rejects(cam.gotoPosition(p, 1), /COM3/);
  await sleep(2300);
  await cam._health();
  assert.ok(/scollegato/.test(cam.detail), cam.detail);
  line.plugged = true;
  const n = fake.state.log.length;
  await sleep(2300);
  assert.strictEqual(cam.state, 'connected', cam.detail);
  assert.ok(fake.state.log.slice(n).some((l) => /^81 01 06 01 .. .. 03 03/.test(l)), 'al ritorno la testa si ferma');
  ok('adattatore staccato e riattaccato: la testa si ferma e il comando riparte da solo');

  await cam.disconnect();
  assert.strictEqual(line.open, null, 'porta chiusa');
  const t0 = line.tries.length;
  await sleep(2300);
  assert.strictEqual(line.tries.length, t0, 'dopo la chiusura nessun nuovo tentativo');
  fake.close();
  console.log(`serial: ${pass} prove superate`);
  process.exit(0);
})().catch((e) => { console.error('FALLITO:', e); process.exit(1); });
