'use strict';
// Tasti assegnati alle inquadrature: lettura, dove valgono, formato vecchio, rifiuti
const assert = require('assert');
const K = require('../src/shared/keys');

const ev = (code, m = '') => ({ code, ctrlKey: m.includes('c'), altKey: m.includes('a'), shiftKey: m.includes('s'), metaKey: m.includes('m') });
assert.strictEqual(K.fromEvent(ev('KeyQ')), 'Q');
assert.strictEqual(K.fromEvent(ev('KeyQ', 'cas')), 'Control+Alt+Shift+Q');
assert.strictEqual(K.fromEvent(ev('Numpad5')), 'num5');
assert.strictEqual(K.fromEvent(ev('F13')), 'F13');
assert.strictEqual(K.fromEvent(ev('ControlLeft', 'c')), null, 'solo modificatori: si aspetta');

for (const [a, plain, want] of [['Q', false, false], ['Q', true, false], ['Shift+Q', true, false], ['Control+Alt+Q', false, true], ['F13', false, true], ['F5', false, false], ['F5', true, true], ['num5', false, false], ['num5', true, true], ['5', true, false]]) {
  assert.strictEqual(K.isGlobal(a, plain), want, `${a} ${plain}`);
}
assert.strictEqual(K.refuse('Space'), 'fixed', 'STOP resta raggiungibile');
assert.strictEqual(K.refuse('Shift+Left'), 'fixed');
assert.strictEqual(K.refuse('Control+Alt+Left'), null);
assert.strictEqual(K.refuse('Control+C'), 'reserved');
assert.ok(K.valid('Control+Alt+Shift+A') && K.valid('num0') && K.valid('numadd') && !K.valid('Foo+A') && !K.valid('Control') && !K.valid('') && !K.valid(5));

// formato fino alla 1.5: una stringa sola
const old = { stop: 'F13', 'preset:a': 'Control+Alt+1' };
assert.deepStrictEqual(K.list(old, 'stop'), ['F13']);
const acts = ['stop', 'home', 'preset:a', 'preset:b'];
const next = K.withKeys(old, 'preset:b', ['Q', 'F5', 'Q', 'num1', 'W'], acts);
assert.deepStrictEqual(next, { stop: ['F13'], 'preset:a': ['Control+Alt+1'], 'preset:b': ['Q', 'F5', 'num1'] }, 'doppioni via, al massimo 3');
assert.strictEqual(K.find(next, 'F5', acts), 'preset:b');
assert.strictEqual(K.find(next, 'F5', ['stop']), null, 'inquadratura eliminata: il tasto è libero');
assert.deepStrictEqual(K.withKeys(next, 'preset:b', [], acts)['preset:b'], undefined);
assert.strictEqual(K.label('Control+Shift+num5', { lang: 'it' }), 'Ctrl + Maiusc + Tast. 5');
assert.strictEqual(K.label('Control+Alt+A', { mac: true }), '⌃⌥A');
console.log('keys: tutte le prove superate');
