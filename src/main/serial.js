'use strict';
// Porta seriale per VISCA via RS232 (adattatore USB–RS232): elenco delle porte, apertura e verifica.
// Il protocollo è lo stesso VISCA delle camere di rete: il trasporto «serial» è in visca.js.

const { t } = require('../shared/i18n');

const BAUDS = [9600, 38400, 115200, 19200, 4800, 2400]; // dal più probabile (Tenveo: 9600 o 38400)

let lib;
function serialport() {
  if (lib === undefined) {
    try { lib = require('serialport').SerialPort; } catch (_) { lib = null; } // eslint-disable-line global-require
  }
  if (!lib) throw new Error(t('serial.noModule'));
  return lib;
}

// Causa dell'errore in parole semplici (testi di Windows, Mac e Linux)
function openError(e, path) {
  const m = (e && e.message) || String(e);
  if (/access denied|permission|EACCES/i.test(m) && process.platform === 'linux') return new Error(t('serial.denied', { port: path }));
  if (/access denied|busy|EBUSY|lock|in use/i.test(m)) return new Error(t('serial.busy', { port: path }));
  if (/file not found|no such file|ENOENT|cannot find|unknown error code (2|31|433)\b/i.test(m)) return new Error(t('serial.missing', { port: path }));
  return new Error(t('serial.error', { port: path, error: m }));
}

function openPort(path, baud) {
  const SerialPort = serialport();
  return new Promise((resolve, reject) => {
    const p = new SerialPort({ path, baudRate: baud, dataBits: 8, stopBits: 1, parity: 'none', autoOpen: false });
    p.open((err) => { if (err) reject(openError(err, path)); else resolve(p); });
  });
}

// { path, label } con gli adattatori USB per primi; sul Mac si usa /dev/cu.* (tty.* aspetta un segnale)
async function listPorts() {
  const list = await serialport().list();
  return list
    .map((p) => {
      const path = process.platform === 'darwin' ? p.path.replace('/dev/tty.', '/dev/cu.') : p.path;
      const name = String(p.friendlyName || p.manufacturer || '').replace(/\s*\(COM\d+\)\s*$/i, '').trim();
      return { path, label: name ? `${path.replace('/dev/', '')} · ${name}` : path.replace('/dev/', ''), usb: !!p.vendorId };
    })
    .filter((p) => !/bluetooth|debug-console|wlan-debug/i.test(p.path))
    .sort((a, b) => Number(b.usb) - Number(a.usb) || a.path.localeCompare(b.path, undefined, { numeric: true }));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const closePort = (p) => new Promise((r) => { try { p.close(() => r()); } catch (_) { r(); } });

// Cerca la camera sulla porta: a ogni velocità chiede «sei accesa?» agli indirizzi 1–7 (la camera non si
// muove). La risposta dice da sola l'indirizzo. Ritorna { ok, baud, address, position }.
async function probeSerial(path, { open = openPort, bauds = BAUDS, waitMs = 450 } = {}) {
  for (const baud of bauds) {
    // eslint-disable-next-line no-await-in-loop
    const port = await open(path, baud);
    try {
      let buf = Buffer.alloc(0);
      port.on('error', () => {});
      port.on('data', (d) => { buf = Buffer.concat([buf, d]).subarray(-512); });
      const ask = async (bytes) => {
        buf = Buffer.alloc(0);
        port.write(Buffer.from(bytes));
        await wait(waitMs + (bytes.length * 10000) / baud);
        return buf;
      };
      // risposta completa y0 50 … FF, con l'indirizzo in y (9 = camera 1)
      const answer = (b, addr, len) => {
        for (let i = 0; i + 3 < b.length; i += 1) {
          const y = b[i] >> 4;
          if (y < 9 || (b[i] & 0x0f) || b[i + 1] !== 0x50 || (addr && y !== addr + 8)) continue;
          const end = b.indexOf(0xff, i);
          if (end > 0 && end - i + 1 >= len && end - i + 1 <= 16) return y - 8;
        }
        return 0;
      };
      const all = [];
      for (let a = 1; a <= 7; a += 1) all.push(0x80 | a, 0x09, 0x04, 0x00, 0xff);
      // eslint-disable-next-line no-await-in-loop
      const address = answer(await ask([0xff, ...all]), 0, 4); // il primo FF chiude un messaggio rimasto a metà
      if (address) {
        // eslint-disable-next-line no-await-in-loop
        const position = !!answer(await ask([0x80 | address, 0x09, 0x06, 0x12, 0xff]), address, 11);
        return { ok: true, baud, address, position };
      }
    } finally {
      // eslint-disable-next-line no-await-in-loop
      await closePort(port);
    }
  }
  return { ok: false };
}

module.exports = { BAUDS, listPorts, openPort, probeSerial };
