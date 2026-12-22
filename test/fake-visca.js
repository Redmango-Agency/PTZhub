'use strict';
// Telecamera VISCA simulata (UDP raw, TCP raw, Sony VISCA over IP) per i test.
const dgram = require('dgram');
const net = require('net');
const { toNibbles, fromNibbles, splitMessages } = require('../src/main/visca');

// Testa economica simulata (cheap: { … }), per riprodurre i problemi della Tenveo senza la camera:
//  - il movimento richiede tempo reale (la posizione avanza nel tempo, non è istantanea);
//  - sotto minSpeed il motore non parte, sotto smoothSpeed va a scatti (si muove solo a tratti);
//  - dropWhileMoving: un comando di posizione (pan/tilt assoluto, zoom assoluto) che arriva mentre un
//    asse si muove viene ignorato (ACK sì, esecuzione no);
//  - niente Completion (solo ACK), salvo completions: true;
//  - jitter: la posizione assoluta finale sbaglia di ±jitter unità;
//  - deadband: uno spostamento assoluto più piccolo di deadband unità non muove la testa;
//  - backlash: gioco meccanico. La posizione letta è quella del motore; dove guarda davvero la
//    camera (state.view) resta indietro di backlash unità nel verso dell'ultimo movimento: arrivando da
//    destra o da sinistra lo stesso valore letto inquadra due punti diversi;
//  - tiltLimit: [min, max] fine corsa meccanico (la testa non arriva oltre anche se il comando lo chiede).
const CHEAP_DEFAULTS = {
  minSpeed: 2, smoothSpeed: 4, unitsPerSpeed: 40, tiltUnitsPerSpeed: 30, zoomPerSpeed: 0x300, zoomMinSpeed: 1, zoomAbsRate: 0x2400,
  dropWhileMoving: true, completions: false, jitter: 1, deadband: 3, backlash: 0, tiltLimit: null, tickMs: 20,
};

function createFakeCamera({ udpPort = 11259, tcpPort = 15678, sonyPort = 15381, panDigits = 4, twoSockets = false, verbose = false, cheap = null, oneSpeed = false } = {}) {
  const st = { pan: 0, tilt: 0, zoom: 0, focus: 0x1000, focusAuto: true, slots: {}, log: [], busy: 0, rejected: 0, dropped: 0 };
  const ch = cheap ? { ...CHEAP_DEFAULTS, ...cheap } : null;
  // stato della testa economica (valori con il segno, decimali per il movimento continuo)
  const m = { pan: 0, tilt: 0, zoom: 0, drive: { pan: 0, tilt: 0 }, abs: null, zDrive: 0, zAbs: null, dir: { pan: 1, tilt: 1 }, t0: Date.now() };
  st.view = { pan: 0, tilt: 0 };
  let ticker = null;
  const full = 16 ** panDigits;
  const sg = (raw, d) => (raw >= (16 ** d) / 2 ? raw - 16 ** d : raw);
  const moving = () => !!(m.drive.pan || m.drive.tilt || m.abs || m.zDrive || m.zAbs);
  const lim = (k, v) => {
    if (k === 'tilt' && ch.tiltLimit) return Math.max(ch.tiltLimit[0], Math.min(ch.tiltLimit[1], v));
    return v;
  };
  function moveAxis(k, dv) {
    if (!dv) return;
    const nv = lim(k, m[k] + dv);
    const d = nv - m[k];
    if (!d) return;
    m.dir[k] = Math.sign(d);
    m[k] = nv;
  }
  // a scatti: sotto smoothSpeed il motore si muove solo 1 tick su 15 (un balzo ogni 300 ms)
  const jerkyOff = (v, tick) => v < ch.smoothSpeed && (tick % 15) !== 0;
  let tickN = 0;
  function tick() {
    const dt = ch.tickMs / 1000;
    tickN += 1;
    for (const k of ['pan', 'tilt']) {
      const v = m.drive[k];
      if (!v) continue;
      const sp = Math.abs(v);
      if (sp < ch.minSpeed || jerkyOff(sp, tickN)) continue;
      moveAxis(k, Math.sign(v) * sp * (k === 'pan' ? ch.unitsPerSpeed : ch.tiltUnitsPerSpeed) * dt * (sp < ch.smoothSpeed ? 15 : 1));
    }
    if (m.abs) {
      let done = true;
      for (const k of ['pan', 'tilt']) {
        const goal = lim(k, m.abs[k]);
        const d = goal - m[k];
        const step = m.abs.speed[k] * (k === 'pan' ? ch.unitsPerSpeed : ch.tiltUnitsPerSpeed) * dt;
        moveAxis(k, Math.abs(d) <= step ? d : Math.sign(d) * step);
        if (Math.abs(goal - m[k]) > 0.01) done = false;
      }
      if (done) {
        for (const k of ['pan', 'tilt']) if (m.abs.jit[k]) m[k] = lim(k, m[k] + m.abs.jit[k]);
        m.abs = null;
      }
    }
    if (m.zDrive) {
      const p = Math.abs(m.zDrive) - 1;
      if (p >= ch.zoomMinSpeed) m.zoom = Math.max(0, Math.min(0x4000, m.zoom + Math.sign(m.zDrive) * (p + 1) * ch.zoomPerSpeed * dt));
    }
    if (m.zAbs != null) {
      const d = m.zAbs - m.zoom;
      const step = ch.zoomAbsRate * dt;
      if (Math.abs(d) <= step) { m.zoom = m.zAbs; m.zAbs = null; } else m.zoom += Math.sign(d) * step;
    }
    // dove guarda davvero: il motore meno il gioco nel verso dell'ultimo movimento
    for (const k of ['pan', 'tilt']) st.view[k] = Math.round(m[k] - (ch.backlash / 2) * m.dir[k]);
    st.pan = ((Math.round(m.pan) % full) + full) % full;
    st.tilt = ((Math.round(m.tilt) % 0x10000) + 0x10000) % 0x10000;
    st.zoom = Math.round(m.zoom);
    st.moving = moving();
  }
  let jitN = 0;
  const jitter = () => { jitN += 1; return ch.jitter ? [0, ch.jitter, -ch.jitter][jitN % 3] : 0; };

  function handleCheap(cmd, replies) {
    const [, cat, grp, op, ...rest] = cmd;
    if (cat !== 0x01) return false;
    replies.push([0x90, 0x41, 0xff]); // ACK sempre
    const done = () => { if (ch.completions) replies.push([0x90, 0x51, 0xff]); };
    if (grp === 0x06 && op === 0x01) {
      const [ps, ts, pd, td] = rest;
      m.drive.pan = pd === 0x01 ? -ps : pd === 0x02 ? ps : 0;
      m.drive.tilt = td === 0x01 ? ts : td === 0x02 ? -ts : 0;
      if (pd === 0x03 && td === 0x03) m.abs = null; // lo stop ferma anche un movimento assoluto
      done();
      return true;
    }
    if (grp === 0x06 && op === 0x02) {
      if (ch.dropWhileMoving && moving()) { st.dropped += 1; return true; }
      const [ps, ts, ...nib] = rest;
      const pan = sg(fromNibbles(nib.slice(0, panDigits)), panDigits);
      const tilt = sg(fromNibbles(nib.slice(panDigits, panDigits + 4)), 4);
      const tgt = { pan, tilt };
      // zona morta: uno spostamento troppo piccolo non muove la testa
      for (const k of ['pan', 'tilt']) if (Math.abs(tgt[k] - m[k]) < ch.deadband) tgt[k] = m[k];
      m.abs = { pan: tgt.pan, tilt: tgt.tilt, speed: { pan: Math.max(ps, ch.minSpeed), tilt: Math.max(ts, ch.minSpeed) }, jit: { pan: tgt.pan !== m.pan ? jitter() : 0, tilt: tgt.tilt !== m.tilt ? jitter() : 0 } };
      done();
      return true;
    }
    if (grp === 0x06 && op === 0x04) { m.abs = { pan: 0, tilt: 0, speed: { pan: 10, tilt: 10 }, jit: {} }; done(); return true; }
    if (grp === 0x04 && op === 0x47) {
      if (ch.dropWhileMoving && moving()) { st.dropped += 1; return true; }
      m.zAbs = fromNibbles(rest.slice(0, 4));
      done();
      return true;
    }
    if (grp === 0x04 && op === 0x07) {
      const b = rest[0];
      if (b === 0x00) { m.zDrive = 0; m.zAbs = null; } else m.zDrive = ((b & 0xf0) === 0x20 ? 1 : -1) * ((b & 0x0f) + 1);
      done();
      return true;
    }
    if (grp === 0x04 && op === 0x3f) {
      const [sub, n] = rest;
      if (sub === 0x01) st.slots[n] = { pan: m.pan, tilt: m.tilt, zoom: m.zoom };
      if (sub === 0x02 && st.slots[n]) { m.abs = { pan: st.slots[n].pan, tilt: st.slots[n].tilt, speed: { pan: 12, tilt: 12 }, jit: {} }; m.zAbs = st.slots[n].zoom; }
      done();
      return true;
    }
    // modo e posizione del fuoco: subito
    if (grp === 0x04 && op === 0x48) st.focus = fromNibbles(rest.slice(0, 4));
    else if (grp === 0x04 && op === 0x38) st.focusAuto = rest[0] === 0x02;
    done();
    return true;
  }
  if (ch) ticker = setInterval(tick, ch.tickMs);
  // simula le camere con 2 socket di esecuzione: pan/tilt assoluto e zoom diretto restano occupati per un po'
  const occupy = (ms) => { st.busy++; setTimeout(() => { st.busy--; }, ms); };

  function handle(msg) {
    const replies = [];
    const cmd = Array.from(msg);
    st.log.push(cmd.map((b) => b.toString(16).padStart(2, '0')).join(' '));
    const [, cat, grp, op, ...rest] = cmd;
    if (verbose) console.log(st.log[st.log.length - 1]);
    if (cat === 0x09) {
      if (grp === 0x04 && op === 0x00) replies.push([0x90, 0x50, 0x02, 0xff]);
      else if (grp === 0x06 && op === 0x12) replies.push([0x90, 0x50, ...toNibbles(st.pan, panDigits), ...toNibbles(st.tilt, 4), 0xff]);
      else if (grp === 0x04 && op === 0x47) replies.push([0x90, 0x50, ...toNibbles(st.zoom, 4), 0xff]);
      else if (grp === 0x04 && op === 0x38) replies.push([0x90, 0x50, st.focusAuto ? 0x02 : 0x03, 0xff]);
      else if (grp === 0x04 && op === 0x48) replies.push([0x90, 0x50, ...toNibbles(st.focus, 4), 0xff]);
      else replies.push([0x90, 0x60, 0x02, 0xff]);
      return replies;
    }
    // Sony: velocità del tilt diversa da 00 nei movimenti assoluti = errore di sintassi
    if (oneSpeed && cat === 0x01 && grp === 0x06 && op === 0x02 && rest[1] !== 0) return [[0x90, 0x60, 0x02, 0xff]];
    if (ch && handleCheap(cmd, replies)) return replies;
    if (cat === 0x01) {
      const isLong = (grp === 0x06 && op === 0x02) || (grp === 0x04 && op === 0x47);
      if (twoSockets && st.busy >= 2) {
        st.rejected++;
        return [[0x90, 0x60, 0x03, 0xff]];
      }
      if (twoSockets && isLong) occupy(400);
      replies.push([0x90, 0x41, 0xff]);
      if (grp === 0x06 && op === 0x01) {
        const [, , pd, td] = rest;
        if (pd === 0x01) st.pan -= 100; else if (pd === 0x02) st.pan += 100;
        if (td === 0x01) st.tilt += 50; else if (td === 0x02) st.tilt -= 50;
        st.pan &= (1 << (4 * panDigits)) - 1;
        st.tilt &= 0xffff;
      } else if (grp === 0x06 && op === 0x02) {
        const nib = rest.slice(2, rest.length - 1);
        st.pan = fromNibbles(nib.slice(0, panDigits));
        st.tilt = fromNibbles(nib.slice(panDigits));
      } else if (grp === 0x06 && op === 0x04) {
        st.pan = 0; st.tilt = 0;
      } else if (grp === 0x04 && op === 0x47) {
        st.zoom = fromNibbles(rest.slice(0, 4));
      } else if (grp === 0x04 && op === 0x48) {
        st.focus = fromNibbles(rest.slice(0, 4));
      } else if (grp === 0x04 && op === 0x38) {
        st.focusAuto = rest[0] === 0x02;
      } else if (grp === 0x04 && op === 0x07) {
        if ((rest[0] & 0xf0) === 0x20) st.zoom = Math.min(0x4000, st.zoom + 0x200);
        if ((rest[0] & 0xf0) === 0x30) st.zoom = Math.max(0, st.zoom - 0x200);
      } else if (grp === 0x04 && op === 0x3f) {
        const [sub, n] = rest;
        if (sub === 0x01) st.slots[n] = { pan: st.pan, tilt: st.tilt, zoom: st.zoom };
        if (sub === 0x02 && st.slots[n]) Object.assign(st, st.slots[n]);
      }
      replies.push([0x90, 0x51, 0xff]);
    }
    return replies;
  }

  const udp = dgram.createSocket('udp4');
  udp.on('message', (msg, r) => {
    for (const m of splitMessages(msg).messages) {
      for (const rep of handle(m)) udp.send(Buffer.from(rep), r.port, r.address);
    }
  });
  udp.bind(udpPort);

  const sony = dgram.createSocket('udp4');
  sony.on('message', (msg, r) => {
    const type = msg.readUInt16BE(0);
    const seq = msg.readUInt32BE(4);
    if (type === 0x0200) {
      const h = Buffer.from([0x02, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0x01]);
      sony.send(h, r.port, r.address);
      return;
    }
    const payload = msg.subarray(8);
    for (const rep of handle(payload)) {
      const h = Buffer.alloc(8);
      h.writeUInt16BE(0x0111, 0);
      h.writeUInt16BE(rep.length, 2);
      h.writeUInt32BE(seq, 4);
      sony.send(Buffer.concat([h, Buffer.from(rep)]), r.port, r.address);
    }
  });
  sony.bind(sonyPort);

  const tcp = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      const { messages, rest } = splitMessages(buf);
      buf = Buffer.from(rest);
      for (const m of messages) for (const rep of handle(m)) sock.write(Buffer.from(rep));
    });
    sock.on('error', () => {});
  });
  tcp.listen(tcpPort);

  return {
    state: st,
    // testa economica: porta la camera in un punto (come il telecomando) e legge dove guarda davvero
    place(p) { if (ch) { Object.assign(m, { drive: { pan: 0, tilt: 0 }, abs: null, zDrive: 0, zAbs: null }); for (const k of ['pan', 'tilt', 'zoom']) if (p[k] != null) m[k] = p[k]; if (p.dir) m.dir = { ...m.dir, ...p.dir }; tick(); } },
    handle: (m) => handle(m).map((r) => Buffer.from(r)), // un messaggio, senza rete (seriale finta)
    motor: () => ({ pan: m.pan, tilt: m.tilt, zoom: m.zoom }),
    close() { clearInterval(ticker); udp.close(); sony.close(); tcp.close(); },
  };
}

module.exports = { createFakeCamera };

if (require.main === module) {
  // FAKE_CHEAP=1: testa economica (movimento in tempo reale, comandi scartati in movimento, gioco meccanico)
  createFakeCamera({ udpPort: 1259, tcpPort: 5678, sonyPort: 52381, verbose: !!process.env.FAKE_LOG, cheap: process.env.FAKE_CHEAP ? { backlash: 10 } : null });
  console.log(`Camera VISCA simulata${process.env.FAKE_CHEAP ? ' (testa economica)' : ''} in ascolto su UDP 1259, TCP 5678, Sony 52381`);
}
