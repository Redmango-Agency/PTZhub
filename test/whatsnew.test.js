'use strict';
// Novità dopo un aggiornamento: quali versioni mostrare, installazione nuova, salto di più versioni,
// confronto versioni, pre-release, e la voce obbligatoria per la versione di package.json

const assert = require('assert');
const W = require('../src/shared/whatsnew');
const PKG = require('../package.json');

let pass = 0;
const ok = (name) => { pass += 1; console.log(`  ok  ${name}`); };

// voci finte per provare la logica senza dipendere dai testi veri
const E = [
  { version: '1.5.10', todo: [{ id: 'cal', it: 'tara di nuovo', en: 'calibrate again', action: 'calib' }], changes: [{ it: 'c10', en: 'c10' }] },
  { version: '1.5.9', todo: [], changes: [{ it: 'c9', en: 'c9' }] },
  { version: '1.5.8', todo: [], changes: [{ it: 'c8', en: 'c8' }] },
  { version: '1.5.7', todo: [{ id: 'resave', it: 'risalva', en: 'resave' }, { id: 'cal', it: 'tara', en: 'calibrate' }], changes: [{ it: 'c7', en: 'c7' }] },
];
const vers = (p) => p.versions.map((e) => e.version).join(',');

// --- confronto versioni
assert.ok(W.compare('1.5.10', '1.5.9') > 0);
assert.ok(W.compare('1.10.0', '1.9.9') > 0);
assert.ok(W.compare('2.0.0', '1.99.99') > 0);
assert.strictEqual(W.compare('v1.5.8', '1.5.8'), 0);
assert.ok(W.compare('1.5.8', '1.5.8-beta.1') > 0);
assert.ok(W.compare('1.5.8-beta.10', '1.5.8-beta.9') > 0);
assert.ok(W.compare('1.5.8-beta.1', '1.5.7') > 0);
assert.strictEqual(W.compare('rotta', '1.0.0'), 0);
ok('confronto versioni (1.5.10 > 1.5.9, pre-release)');

// --- installazione nuova: niente finestra, versione da segnare dopo il primo avvio
let p = W.plan({ current: '1.5.8', seen: undefined, hasData: false, entries: E });
assert.strictEqual(p.show, false);
assert.strictEqual(p.fresh, true);
assert.strictEqual(p.markSeen, true);
ok('installazione nuova: non compare');

// --- aggiornamento da una versione senza seenVersion (tutti fino alla 1.5.7): dalla 1.5.7 in poi
p = W.plan({ current: '1.5.8', seen: undefined, hasData: true, entries: E });
assert.strictEqual(p.show, true);
assert.strictEqual(vers(p), '1.5.8,1.5.7');
assert.deepStrictEqual(p.todo.map((x) => x.id), ['resave', 'cal']);
ok('aggiornamento senza seenVersion: compaiono le «Da fare» della 1.5.7');

// --- dalla 1.5.7 (vista) alla 1.5.8: solo la 1.5.8
p = W.plan({ current: '1.5.8', seen: '1.5.7', hasData: true, entries: E });
assert.strictEqual(vers(p), '1.5.8');
assert.strictEqual(p.todo.length, 0);
assert.strictEqual(p.show, true);
ok('una versione alla volta');

// --- già vista / programma più vecchio di quella vista: niente
assert.strictEqual(W.plan({ current: '1.5.8', seen: '1.5.8', hasData: true, entries: E }).show, false);
assert.strictEqual(W.plan({ current: '1.5.8', seen: '1.5.8', hasData: true, entries: E }).markSeen, false);
assert.strictEqual(W.plan({ current: '1.5.7', seen: '1.5.8', hasData: true, entries: E }).show, false);
ok('versione già vista: non ricompare');

// --- salto di più versioni: tutte, dalla più recente, «Da fare» senza doppioni (resta la più recente)
p = W.plan({ current: '1.5.10', seen: '1.5.5', hasData: true, entries: E });
assert.strictEqual(vers(p), '1.5.10,1.5.9,1.5.8,1.5.7');
assert.deepStrictEqual(p.todo.map((x) => `${x.id}@${x.version}`), ['cal@1.5.10', 'resave@1.5.7']);
ok('salto di più versioni: novità raggruppate e «Da fare» senza doppioni');

// --- 1.5.9 → 1.5.10 (confronto numerico, non alfabetico)
p = W.plan({ current: '1.5.10', seen: '1.5.9', hasData: true, entries: E });
assert.strictEqual(vers(p), '1.5.10');
ok('1.5.9 → 1.5.10');

// --- pre-release: mostra le voci della versione a cui porta; la finale le rimostra
p = W.plan({ current: '1.5.10-beta.1', seen: '1.5.9', hasData: true, entries: E });
assert.strictEqual(vers(p), '1.5.10');
p = W.plan({ current: '1.5.10', seen: '1.5.10-beta.1', hasData: true, entries: E });
assert.strictEqual(vers(p), '1.5.10');
assert.strictEqual(W.plan({ current: '1.5.10-beta.2', seen: '1.5.10-beta.2', hasData: true, entries: E }).show, false);
ok('pre-release');

// --- versione senza voce (non dovrebbe capitare: il test sotto lo impedisce): si segna in silenzio
p = W.plan({ current: '1.5.11', seen: '1.5.10', hasData: true, entries: E });
assert.strictEqual(p.show, false);
assert.strictEqual(p.markSeen, true);
ok('versione senza voce: niente finestra, segnata vista');

// --- riapertura: le stesse voci dell'ultimo aggiornamento, oppure la versione corrente
assert.strictEqual(vers(W.forReopen({ current: '1.5.10', seenFrom: '1.5.5', entries: E })), '1.5.10,1.5.9,1.5.8,1.5.7');
assert.strictEqual(vers(W.forReopen({ current: '1.5.10', seenFrom: null, entries: E })), '1.5.10');
assert.strictEqual(vers(W.forReopen({ current: '1.5.10-beta.1', seenFrom: null, entries: E })), '1.5.10');
ok('riapertura dal menu o dalle Impostazioni');

// --- voci vere: la versione di package.json DEVE avere la sua voce, in italiano e inglese
const cur = W.ENTRIES.find((e) => W.core(e.version) === W.core(PKG.version));
assert.ok(cur, `manca la voce delle novità per la ${PKG.version} in src/shared/whatsnew.js`);
assert.ok(Array.isArray(cur.changes) && cur.changes.length >= 1, `la ${PKG.version} non ha righe in «changes»`);
const seenVersions = new Set();
for (const e of W.ENTRIES) {
  assert.ok(W.parse(e.version), `versione non valida: ${e.version}`);
  assert.ok(!seenVersions.has(e.version), `voce doppia per la ${e.version}`);
  seenVersions.add(e.version);
  assert.ok(Array.isArray(e.todo) && Array.isArray(e.changes), `${e.version}: servono todo e changes (anche vuoti)`);
  for (const item of [...e.todo, ...e.changes]) {
    assert.ok(typeof item.it === 'string' && item.it.trim(), `${e.version}: testo italiano mancante`);
    assert.ok(typeof item.en === 'string' && item.en.trim(), `${e.version}: testo inglese mancante (${item.it})`);
  }
  for (const td of e.todo) assert.ok(!td.action || ['presets', 'calib'].includes(td.action), `${e.version}: azione sconosciuta ${td.action}`);
}
// in ordine dalla più recente
for (let i = 1; i < W.ENTRIES.length; i += 1) assert.ok(W.compare(W.ENTRIES[i - 1].version, W.ENTRIES[i].version) > 0, 'ENTRIES va dalla versione più recente');
ok(`voce della ${PKG.version} presente in italiano e inglese`);

// --- voci vere: chi passa dalla 1.5.6 o 1.5.7 (senza seenVersion) alla versione attuale vede le «Da fare» della 1.5.7
p = W.plan({ current: PKG.version, seen: undefined, hasData: true });
assert.ok(p.show);
assert.ok(p.todo.some((x) => x.id === 'resave-presets') && p.todo.some((x) => x.id === 'calibrate'));
ok('aggiornamento dalla 1.5.7: compaiono risalvare e tarare');

console.log(`whatsnew: ${pass} prove superate`);
