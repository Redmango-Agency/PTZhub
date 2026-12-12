'use strict';
// Registro comandi (1.5.7): ultimi comandi mandati alla camera, risposte, avvisi ed errori, per
// capire a distanza cosa non va (Impostazioni › Telecamera › Registro comandi, si copia e si manda).
// Solo in memoria: si svuota alla chiusura del programma.

class CmdLog {
  constructor(max = 600) {
    this.max = max;
    this.lines = [];
    this.total = 0; // righe aggiunte dall'avvio (anche quelle già uscite dal registro)
    this.t0 = Date.now();
  }

  // dir: '→' mandato, '←' ricevuto, 'i' informazione, '!' avviso o errore
  add(dir, text) {
    const d = new Date();
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    const at = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
    this.lines.push(`${at} ${dir} ${String(text).slice(0, 400)}`);
    this.total += 1;
    if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
  }

  text() { return this.lines.join('\n'); }

  // Righe arrivate dopo il numero n (modalità sviluppo: lettura a pezzi dalla rete).
  // next = numero da passare alla prossima richiesta; lost = righe uscite dal registro prima di leggerle
  since(n = 0) {
    const first = this.total - this.lines.length; // numero della riga più vecchia rimasta, meno uno
    let from = Math.max(0, Math.floor(Number(n) || 0));
    // numero più alto di quelli dati: il programma è stato riavviato, si riparte dall'inizio
    if (from > this.total) from = 0;
    const start = Math.max(0, from - first);
    return { next: this.total, lost: Math.max(0, first - from), lines: this.lines.slice(start) };
  }

  clear() { this.lines = []; }
}

module.exports = { CmdLog };
