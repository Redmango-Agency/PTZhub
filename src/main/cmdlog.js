'use strict';
// Registro comandi (1.5.7): ultimi comandi mandati alla camera, risposte, avvisi ed errori, per
// capire a distanza cosa non va (Impostazioni › Telecamera › Registro comandi, si copia e si manda).
// Solo in memoria: si svuota alla chiusura del programma.

class CmdLog {
  constructor(max = 600) {
    this.max = max;
    this.lines = [];
    this.t0 = Date.now();
  }

  // dir: '→' mandato, '←' ricevuto, 'i' informazione, '!' avviso o errore
  add(dir, text) {
    const d = new Date();
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    const at = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
    this.lines.push(`${at} ${dir} ${String(text).slice(0, 400)}`);
    if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
  }

  text() { return this.lines.join('\n'); }

  clear() { this.lines = []; }
}

module.exports = { CmdLog };
