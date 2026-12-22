/* Novità mostrate al primo avvio dopo un aggiornamento (finestra «Novità della versione X»).
 * Usato sia dal processo principale e dai test (require) sia dall'interfaccia (window.WHATSNEW).
 *
 * A OGNI VERSIONE si aggiunge in cima a ENTRIES la sua voce, in italiano e inglese:
 *   { version: 'X.Y.Z', todo: [...], changes: [...] }
 *   - todo: cose che chi usa il programma DEVE fare dopo l'aggiornamento (vanno in cima, numerate).
 *     Vuoto se non c'è niente da fare. Ogni passo: { id, it, en, action? }.
 *     id: uguale tra versioni diverse se è lo stesso compito (così compare una volta sola).
 *     action: dove porta il tasto accanto al passo: 'presets' (inquadrature) | 'calib' (taratura).
 *   - changes: 3–6 righe semplici, senza termini tecnici: { it, en }.
 * test/whatsnew.test.js fallisce se la versione di package.json non ha la sua voce. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WHATSNEW = api;
}(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  const ENTRIES = [
    {
      version: '1.6.0',
      todo: [],
      changes: [
        {
          it: 'Puoi dare a ogni inquadratura i tasti che vuoi, anche combinazioni: apri l\'inquadratura con la matita e premi «Assegna». Il tasto scelto si legge sulla miniatura.',
          en: 'You can give each preset the keys you want, combinations included: open the preset with the pencil and press “Assign”. The chosen key is shown on the thumbnail.',
        },
        {
          it: 'Un tasto da solo funziona con PTZ Hub in primo piano; con Ctrl o Alt funziona anche mentre usi OBS o Zoom.',
          en: 'A single key works with PTZ Hub in front; with Ctrl or Alt it also works while you use OBS or Zoom.',
        },
        {
          it: 'L\'inquadratura arriva in un solo movimento, con lo zoom insieme alla testa. Se la camera non lo accetta, PTZ Hub se ne accorge e va un passo alla volta.',
          en: 'A preset is reached in a single movement, with the zoom moving along with the head. If the camera does not accept it, PTZ Hub notices and goes one step at a time.',
        },
        {
          it: 'Camere USB: niente più piccolo movimento su e giù richiamando un\'inquadratura dopo aver usato lo zoom.',
          en: 'USB cameras: no more small up-and-down move when recalling a preset after using the zoom.',
        },
        {
          it: 'Nuovo comando via cavo RS232, per le camere senza presa di rete: scegli «VISCA — cavo RS232» in Impostazioni › Telecamera e premi «Trova la camera».',
          en: 'New control over an RS232 cable, for cameras without a network socket: choose “VISCA — RS232 cable” in Settings › Camera and press “Find the camera”.',
        },
        {
          it: 'I tasti «impulso» (su, giù, zoom…) di Stream Deck e tastiera seguono Lento e Veloce scelti in Regia: prima andavano sempre forte.',
          en: 'The “pulse” keys (up, down, zoom…) of Stream Deck and keyboard follow Slow and Fast chosen in the control room: before, they always went fast.',
        },
      ],
    },
    {
      version: '1.5.11',
      todo: [],
      changes: [
        {
          it: 'Camere USB: passando tra inquadrature che cambiano solo lo zoom, la camera non fa più il piccolo movimento su e giù.',
          en: 'USB cameras: switching between presets that only change the zoom, the camera no longer makes the small up-and-down move.',
        },
        {
          it: 'Lo zoom va al punto in un solo movimento, senza andare avanti e indietro: la camera mette a fuoco una volta sola.',
          en: 'The zoom reaches its position in one movement, without going back and forth: the camera focuses only once.',
        },
        {
          it: 'Dopo aver usato il telecomando, per rimettere la camera sull\'inquadratura attiva richiamala di nuovo.',
          en: 'After using the remote, recall the active preset again to put the camera back on it.',
        },
      ],
    },
    {
      version: '1.5.10',
      todo: [
        {
          id: 'usb-check-presets',
          action: 'presets',
          it: 'Se usi una camera collegata via USB: richiama le inquadrature una per una. Se una non è dove dovrebbe, sistemala con le frecce di PTZ Hub (non col telecomando) e salva la posizione.',
          en: 'If you use a camera connected over USB: recall your presets one by one. If one is not where it should be, fix it with the PTZ Hub arrows (not with the remote) and save the position.',
        },
      ],
      changes: [
        {
          it: 'Camere USB come la Tenveo: PTZ Hub manda un comando alla volta e aspetta che la camera abbia finito, così nessun movimento va perso.',
          en: 'USB cameras like the Tenveo: PTZ Hub sends one command at a time and waits for the camera to finish, so no movement is lost.',
        },
        {
          it: 'Le inquadrature tornano nel punto giusto e «Lento» non perde più passi (prima la camera ne scartava una parte).',
          en: 'Presets go back to the right spot and “Slow” no longer loses steps (before, the camera discarded some of them).',
        },
        {
          it: '«Veloce» con la camera USB va a passi più lunghi invece che a scatti irregolari.',
          en: '“Fast” with a USB camera moves in longer steps instead of irregular jerks.',
        },
        {
          it: 'Con queste camere un movimento già partito arriva comunque in fondo: STOP ferma frecce, zoom e quello che non è ancora partito.',
          en: 'With these cameras a movement that has started always runs to the end: STOP stops arrows, zoom and whatever has not started yet.',
        },
        {
          it: 'Componi le inquadrature con le frecce di PTZ Hub: se muovi la camera col telecomando, PTZ Hub non sa dove si trova.',
          en: 'Frame your presets with the PTZ Hub arrows: if you move the camera with the remote, PTZ Hub does not know where it is.',
        },
      ],
    },
    {
      version: '1.5.9',
      todo: [],
      changes: [
        {
          it: 'Nuova «Modalità sviluppo» in Impostazioni › Comandi esterni: serve solo per l’assistenza a distanza e di solito resta spenta.',
          en: 'New “Developer mode” in Settings › External control: it is only for remote support and normally stays off.',
        },
        {
          it: 'Quando è accesa, in alto compare la scritta «Modalità sviluppo»: un clic porta al punto dove spegnerla.',
          en: 'When it is on, “Developer mode” appears at the top: one click takes you to where you can turn it off.',
        },
        {
          it: 'Per chi usa il programma non cambia nient’altro.',
          en: 'Nothing else changes for people using the program.',
        },
      ],
    },
    {
      version: '1.5.8',
      todo: [],
      changes: [
        {
          it: 'Dopo ogni aggiornamento compare questo avviso: cosa cambia e, se c’è qualcosa da fare, i passi in cima.',
          en: 'After every update this notice appears: what has changed and, if there is something to do, the steps at the top.',
        },
        {
          it: 'Lo ritrovi quando vuoi in Impostazioni › Generale › «Novità di questa versione» (sul Mac anche nel menu Aiuto).',
          en: 'You can open it again any time in Settings › General › “What’s new in this version” (on the Mac also in the Help menu).',
        },
        {
          it: 'Quando esce una nuova versione, l’avviso per scaricarla ricorda che dopo l’installazione ti diciamo cosa cambia.',
          en: 'When a new version comes out, the download notice reminds you that after installing we tell you what has changed.',
        },
      ],
    },
    {
      version: '1.5.7',
      todo: [
        {
          id: 'resave-presets',
          action: 'presets',
          it: 'Risalva le inquadrature, così ricordano da che parte arrivare: su ognuna «Modifica», poi «Porta la camera qui», ritocca se serve e salva la posizione.',
          en: 'Save your presets again, so they remember which side to arrive from: on each one “Edit”, then “Move the camera here”, adjust if needed and save the position.',
        },
        {
          id: 'calibrate',
          action: 'calib',
          it: 'Quando la camera non è in diretta, fai «Tara la telecamera» in Impostazioni › Telecamera: dura circa un minuto e mezzo e la camera si muove da sola.',
          en: 'When the camera is not live, run “Calibrate the camera” in Settings › Camera: it takes about a minute and a half and the camera moves by itself.',
        },
      ],
      changes: [
        {
          it: 'Le inquadrature tornano nello stesso punto, da qualunque posizione parta la camera.',
          en: 'Presets go back to the same spot, wherever the camera starts from.',
        },
        {
          it: '«Lento» parte sempre ed è fluido, senza scatti, anche con le camere più economiche.',
          en: '“Slow” always starts and moves smoothly, without jerks, even with cheaper cameras.',
        },
        {
          it: 'Un clic sulle frecce sposta la camera di poco, ma la sposta davvero.',
          en: 'One click on the arrows moves the camera a little, but it really moves it.',
        },
        {
          it: 'Se un’inquadratura non arriva esatta, PTZ Hub te lo dice invece di tacere.',
          en: 'If a preset does not land exactly, PTZ Hub tells you instead of staying silent.',
        },
        {
          it: 'Nuova taratura: PTZ Hub impara come si muove la tua camera e si regola da solo.',
          en: 'New calibration: PTZ Hub learns how your camera moves and adjusts itself.',
        },
        {
          it: 'Velocità di Lento e Veloce regolabili, e un registro dei comandi da mandarci se qualcosa non va.',
          en: 'Adjustable Slow and Fast speeds, and a command log to send us if something goes wrong.',
        },
      ],
    },
  ];

  // chi aggiorna da una versione che non ricordava ancora le novità viste (fino alla 1.5.7)
  // vede le voci dalla 1.5.7 in poi
  const LEGACY_SEEN = '1.5.6';

  function parse(v) {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i.exec(String(v || '').trim());
    if (!m) return null;
    return { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' };
  }

  // > 0 se a è più recente di b (1.5.10 > 1.5.9; 1.5.8-beta.1 < 1.5.8); 0 se non si riconosce
  function compare(a, b) {
    const x = parse(a);
    const y = parse(b);
    if (!x || !y) return 0;
    for (let i = 0; i < 3; i += 1) if (x.n[i] !== y.n[i]) return x.n[i] - y.n[i];
    if (x.pre === y.pre) return 0;
    if (!x.pre) return 1;
    if (!y.pre) return -1;
    const pa = x.pre.split('.');
    const pb = y.pre.split('.');
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
      if (pa[i] === undefined) return -1;
      if (pb[i] === undefined) return 1;
      const na = /^\d+$/.test(pa[i]);
      const nb = /^\d+$/.test(pb[i]);
      if (na && nb && Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) - Number(pb[i]);
      if (na !== nb) return na ? -1 : 1;
      if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    }
    return 0;
  }

  // versione senza «-beta.1»: una pre-release mostra le novità della versione a cui porta
  const core = (v) => { const p = parse(v); return p ? p.n.join('.') : ''; };

  // voci con from < versione <= current, dalla più recente
  function entriesBetween(from, current, entries = ENTRIES) {
    const top = core(current);
    if (!top) return [];
    return entries
      .filter((e) => parse(e.version) && compare(e.version, top) <= 0 && (!from || compare(e.version, from) > 0))
      .sort((a, b) => compare(b.version, a.version));
  }

  // passi «Da fare» di più versioni, senza doppioni (stesso id o stesso testo: resta il più recente)
  function mergeTodo(list) {
    const seen = new Set();
    const out = [];
    for (const e of list) {
      for (const td of e.todo || []) {
        const key = td.id || td.it;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ ...td, version: e.version });
      }
    }
    return out;
  }

  /**
   * Cosa fare all'avvio.
   *  current: versione del programma; seen: settings.seenVersion; hasData: esistono già
   *  impostazioni con una telecamera configurata (cioè non è un'installazione nuova).
   * Ritorna { show, markSeen, fresh, from, versions, todo }:
   *  - fresh: installazione nuova → niente finestra, la versione si segna come vista dopo il primo avvio
   *  - show: c'è almeno una voce da mostrare
   *  - markSeen: la versione è più nuova di quella vista (si segna vista con «Ho capito», o subito se
   *    non c'è niente da mostrare)
   */
  function plan({ current, seen, hasData, entries = ENTRIES }) {
    const none = { show: false, markSeen: false, fresh: false, from: null, versions: [], todo: [] };
    if (!parse(current)) return none;
    if (!parse(seen)) {
      if (!hasData) return { ...none, fresh: true, markSeen: true };
      seen = LEGACY_SEEN; // eslint-disable-line no-param-reassign
    }
    if (compare(current, seen) <= 0) return none; // già vista, o programma più vecchio di quella vista
    const versions = entriesBetween(seen, current, entries);
    return {
      show: versions.length > 0, markSeen: true, fresh: false, from: seen, versions, todo: mergeTodo(versions),
    };
  }

  // riapertura a mano (menu Aiuto, Impostazioni › Generale): le stesse voci viste con l'ultimo
  // aggiornamento (dalla versione di partenza ricordata), altrimenti solo la versione corrente
  function forReopen({ current, seenFrom, entries = ENTRIES }) {
    let versions = parse(seenFrom) ? entriesBetween(seenFrom, current, entries) : [];
    if (!versions.length) versions = entries.filter((e) => core(e.version) === core(current));
    if (!versions.length) versions = entriesBetween(null, current, entries).slice(0, 1);
    return { versions, todo: mergeTodo(versions) };
  }

  // testo nella lingua scelta (l'italiano se manca)
  const text = (item, lang) => (item && (item[lang] || item.it)) || '';

  return {
    ENTRIES, LEGACY_SEEN, parse, compare, core, entriesBetween, mergeTodo, plan, forReopen, text,
  };
}));
