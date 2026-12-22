'use strict';
// Prova completa dell'app (Electron) con camera simulata: avvia, salva e richiama
// le inquadrature, apre tutte le schermate e cattura le schermate.
// Uso: xvfb-run electron test/smoke-main.js <cartellaOutput>
//  - PTZ_SMOKE=wizard (con XDG_CONFIG_HOME vuota): primo avvio guidato e Regia senza inquadrature
//  - PTZ_UPDATE_REPO / PTZ_UPDATE_API / PTZ_UPDATE_DELAY_MS: avviso di nuova versione
//  - PTZ_SMOKE=usb (con XDG_CONFIG_HOME vuota e la camera finta di Chromium:
//    --use-fake-device-for-media-stream --use-fake-ui-for-media-stream): camera comandata via USB
//  - PTZ_SMOKE=usb-noptz: come sopra, ma senza il permesso pan/tilt/zoom (camera che non li accetta)
//  - PTZ_SMOKE=whatsnew (impostazioni con una camera già configurata): finestra «Novità» dopo un
//    aggiornamento. PTZ_WN_EXPECT=show (compare, «Ho capito» la segna vista) | hide (non deve comparire)
//    | compact (avvio nella vista Compatta: solo un rimando, compare tornando alla Completa)
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, session } = require('electron');

const outDir = process.argv[process.argv.length - 1];
const MODE = process.env.PTZ_SMOKE || 'main';
fs.mkdirSync(outDir, { recursive: true });

// file da importare (solo per la conferma «Importare N inquadrature?»: si annulla)
const importFile = path.join(outDir, 'import-prova.json');
fs.writeFileSync(importFile, JSON.stringify({
  version: 1,
  presets: [
    { id: 'a', name: 'Importata 1', pos: { kind: 'visca', pan: { raw: 10, digits: 4 }, tilt: { raw: 0, digits: 4 }, zoom: 0 } },
    { id: 'b', name: 'Importata 2', pos: { kind: 'visca', pan: { raw: 20, digits: 4 }, tilt: { raw: 0, digits: 4 }, zoom: 0 } },
  ],
}));
process.env.PTZ_TEST_IMPORT_FILE = importFile;

const logs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (w, name) => {
  const img = await w.webContents.capturePage();
  fs.writeFileSync(path.join(outDir, `${name}.png`), img.toPNG());
};

// registro della console di tutte le finestre (principale, laterale, pannello OBS)
let mainWin = null;
app.on('browser-window-created', (_e, w) => {
  const tag = mainWin ? 'w' : 'main';
  if (!mainWin) mainWin = w;
  w.webContents.on('console-message', (...a) => {
    const ev = a[0];
    const msg = ev && ev.message !== undefined ? `${ev.level}: ${ev.message}` : a.slice(1).join(' ');
    logs.push(`[${tag}] ${msg}`);
  });
  w.webContents.on('preload-error', (_ev, p, err) => logs.push(`PRELOAD ERROR ${p}: ${err}`));
  w.webContents.on('render-process-gone', (_ev, d) => logs.push(`RENDERER GONE ${JSON.stringify(d)}`));
  if (tag === 'main') w.webContents.once('did-finish-load', () => run(w));
});

const UNTRANSLATED = `(() => {
  const keys = new Set(Object.keys(window.I18N.dictionaries.it));
  const out = [];
  const walk = (n) => { if (n.nodeType === 3) { const v = n.textContent.trim(); if (keys.has(v)) out.push(v); } n.childNodes.forEach(walk); };
  walk(document.body);
  document.querySelectorAll('[title],[placeholder],[aria-label]').forEach((el) => {
    [el.title, el.placeholder, el.getAttribute('aria-label')].forEach((v) => { if (v && keys.has(v)) out.push(v); });
  });
  return out;
})()`;

// testi tagliati o che escono dal loro contenitore (elementi visibili con testo)
const OVERFLOW = `(() => {
  const out = [];
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
  document.querySelectorAll('button, .row-label, h1, h2, .cam-name, .badge, .chips li, .tag, .seg > button, .s-link, label, .wz-tile b').forEach((el) => {
    if (!vis(el)) return;
    const cs = getComputedStyle(el);
    if (cs.textOverflow === 'ellipsis') return; // taglio voluto, con i puntini
    if (el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== 'visible') out.push((el.id || el.className || el.tagName) + ': ' + el.textContent.trim().slice(0, 40));
  });
  const doc = document.documentElement;
  if (doc.scrollWidth > doc.clientWidth + 1) out.push('pagina più larga della finestra: ' + doc.scrollWidth);
  return out;
})()`;

// la colonna dei comandi deve stare intera (0 = nessuno scorrimento) e le schede delle inquadrature intere
const CONTROLS_FIT = `(() => {
  const c = document.querySelector('.controls');
  const g = document.querySelector('#presetGrid');
  const card = g.querySelector('.preset');
  return { controlsHidden: c.scrollHeight - c.clientHeight, gridVisible: g.clientHeight, cardHeight: card ? card.offsetHeight : 0 };
})()`;

async function run(win) {
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const waitFor = async (code, ms = 10000, step = 200) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // eslint-disable-next-line no-await-in-loop
      if (await js(code)) return true;
      // eslint-disable-next-line no-await-in-loop
      await sleep(step);
    }
    return false;
  };
  const result = { mode: MODE };
  try {
    if (MODE === 'wizard') await runWizard(win, js, waitFor, result);
    else if (MODE === 'wizauth') await runWizardAuth(win, js, waitFor, result);
    else if (MODE === 'startup') await runStartup(win, js, waitFor, result);
    else if (MODE === 'usb') await runUsb(win, js, waitFor, result);
    else if (MODE === 'usb-noptz') await runUsbNoPtz(win, js, waitFor, result);
    else if (MODE === 'whatsnew') await runWhatsNew(win, js, waitFor, result);
    else await runMain(win, js, waitFor, result);
    result.untranslated = await js(UNTRANSLATED);
    result.lang = await js('document.documentElement.lang');
  } catch (e) {
    result.error = String(e && e.stack ? e.stack : e);
  }
  result.consoleErrors = logs.filter((l) => /error|uncaught|failed/i.test(l));
  fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({ result, logs }, null, 2));
  if (MODE === 'usb') {
    // chiusura dalla finestra principale: il programma esce anche con la finestra nascosta USB aperta
    win.close();
    setTimeout(() => app.exit(3), 8000);
  } else {
    app.quit();
  }
}

// ---------------------------------------------------------------------------
// Configurazione normale: Regia, editor, impostazioni, viste ridotte, OBS

async function runMain(win, js, waitFor, result) {
  await sleep(4500);
  // impostazioni senza seenVersion: compare la finestra «Novità» (provata a fondo in PTZ_SMOKE=whatsnew)
  result.whatsNewAtStart = await js("document.querySelector('#dlgNews').open");
  if (result.whatsNewAtStart) { await js("document.querySelector('#wnOk').click()"); await sleep(400); }
  win.setBounds({ x: 40, y: 30, width: 1280, height: 820 });
  await sleep(600);
  result.camLabel = await js("document.querySelector('#camLabel').textContent + ' | ' + document.querySelector('#camDetail').textContent");
  result.previewLive = await js("document.querySelector('#liveBadge').classList.contains('on')");
  result.presetsAtStart = await js("document.querySelectorAll('.preset').length");
  await shot(win, '01-regia');
  result.overflowRegia = await js(OVERFLOW);
  result.controlsFit = await js(CONTROLS_FIT);
  result.ringCenterEl = await js("(() => { const r = document.querySelector('#dpad').getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2).className; })()");
  result.pvTools = await js("[...document.querySelectorAll('#pvTools .pv-btn')].filter((b) => !b.hidden).map((b) => b.textContent).join(' | ')");
  const g0 = await js('window.ptz.init().then((s) => s.settings.preview.grid)');
  await js("document.querySelector('#btnGrid').click()");
  await sleep(300);
  const g1 = await js('window.ptz.init().then((s) => s.settings.preview.grid)');
  result.gridToggle = `${g0}->${g1}|on=${await js("document.querySelector('#btnGrid').classList.contains('on')")}`;
  await shot(win, '01b-griglia');
  await js("document.querySelector('#btnGrid').click()");
  await sleep(300);
  result.homeBelowStop = await js("document.querySelector('#btnHome').getBoundingClientRect().top >= document.querySelector('#btnStop').getBoundingClientRect().bottom");

  // cerchio: tenendo premuto un tasto resta acceso, al rilascio si spegne; Lento / Veloce si salvano
  const wr = await js("(() => { const r = document.querySelector('.wedge.right').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()");
  win.webContents.sendInputEvent({ type: 'mouseDown', x: wr.x, y: wr.y, button: 'left', clickCount: 1 });
  await sleep(600);
  result.wedgeHeld = await js("document.querySelector('.wedge.right').classList.contains('pressed')");
  win.webContents.sendInputEvent({ type: 'mouseUp', x: wr.x, y: wr.y, button: 'left', clickCount: 1 });
  await sleep(200);
  result.wedgeReleased = !(await js("document.querySelector('.wedge.right').classList.contains('pressed')"));
  await js("document.querySelector('#moveSpeedSeg [data-v=fast]').click(); document.querySelector('#zoomSpeedSeg [data-v=fast]').click()");
  await sleep(300);
  result.speedsSaved = await js("window.ptz.init().then((s) => `${s.settings.moveFast}/${s.settings.zoomFast}`)");
  await js("document.querySelector('#moveSpeedSeg [data-v=slow]').click(); document.querySelector('#zoomSpeedSeg [data-v=slow]').click()");
  await sleep(300);

  // tasti rapidi
  await js("document.querySelector('#btnKeys').click()");
  await sleep(300);
  result.keysSheet = await js("document.querySelector('#dlgKeys').open");
  await shot(win, '02-tasti-rapidi');
  await js("document.querySelector('#keysDone').click()");
  await sleep(200);

  // nuova inquadratura: si apre l'editor, si posiziona, si salva
  await js("document.querySelector('#btnSavePreset').click()");
  await sleep(600);
  result.editorOpen = await js("document.body.classList.contains('editing')");
  // nell'editor griglia e «Centra con un clic» partono accesi
  result.editorTools = await js("`grid=${document.querySelector('#btnGrid').classList.contains('on')} center=${document.querySelector('#btnCenter').classList.contains('on')} | ${document.querySelector('#pvNote').textContent}`");
  await js("document.querySelector('#edName').value='Palco largo'");
  await shot(win, '03-editor-nuova');
  result.overflowEditor = await js(OVERFLOW);
  await js("document.querySelector('#edSave').click()");
  await sleep(1200);
  result.presetCount = await js("document.querySelectorAll('.preset').length");
  result.editorClosed = await js("!document.body.classList.contains('editing')");

  // seconda: nell'editor si muove la camera e si salva
  await js("document.querySelector('#btnSavePreset').click()");
  await sleep(500);
  await js("window.ptz.cmd('move', 0.8, 0.2)");
  await sleep(300);
  await js("window.ptz.cmd('move', 0, 0)");
  await js("window.ptz.cmd('zoom', 1)");
  await sleep(200);
  await js("window.ptz.cmd('zoom', 0)");
  await sleep(300);
  // tasto scelto nell'editor di un'inquadratura nuova: si salva insieme a lei
  await js("document.querySelector('#edKeys .b-assign').click()");
  await js("window.dispatchEvent(new KeyboardEvent('keydown', {key:' ', code:'Space', bubbles:true}))");
  result.editorKeyRefused = await js("!!document.querySelector('#edKeys .capturing') && !document.querySelector('#edKeys .kc-text')");
  await js("window.dispatchEvent(new KeyboardEvent('keydown', {key:'k', code:'KeyK', bubbles:true}))");
  await sleep(200);
  result.editorKey = await js("document.querySelector('#edKeys .kc-text')?.textContent");
  await shot(win, '03b-editor-tasto');
  result.overflowEditorKeys = await js(OVERFLOW);
  await js("document.querySelector('#edName').value='Relatore'; document.querySelector('#edSave').click()");
  await sleep(1200);

  // modifica della prima: aprendo l'editor la camera resta ferma (nessun richiamo);
  // conferma di eliminazione (annullata)
  const activeBeforeEdit = await js("document.querySelector('.preset.active .name')?.textContent || ''");
  await js("document.querySelectorAll('.preset .edit')[0].click()");
  await sleep(900);
  result.editTitle = await js("document.querySelector('#edTitle').textContent");
  result.editNoRecall = (await js("document.querySelector('.preset.active .name')?.textContent || ''")) === activeBeforeEdit
    && !(await js("!!document.querySelector('.preset.busy')"));
  result.editSaveLabel = await js("document.querySelector('#edSave').textContent + ' | nome: ' + getComputedStyle(document.querySelector('#edSaveName')).display");
  await shot(win, '04-editor-modifica');
  await js("document.querySelector('#edDelete').click()");
  await sleep(400);
  result.deleteConfirm = await js("document.querySelector('#dlgConfirm').open ? document.querySelector('#cfTitle').textContent : ''");
  await shot(win, '05-conferma-elimina');
  await js("document.querySelector('#cfCancel').click()");
  await sleep(300);
  result.stillEditingAfterCancel = await js("document.body.classList.contains('editing')");
  await js("document.querySelector('#edGoto').click()");
  await sleep(1200);
  result.editAfterGoto = await js("document.querySelector('#edSave').textContent + ' | ' + document.querySelector('#edHint').textContent");
  await js("window.ptz.cmd('move', -0.5, 0)");
  await sleep(200);
  await js("window.ptz.cmd('move', 0, 0)");
  await sleep(300);
  await js("document.querySelector('#edName').value='Palco largo (ritoccata)'; document.querySelector('#edSave').click()");
  await sleep(1200);

  // richiamo con il tasto 1
  await js("window.dispatchEvent(new KeyboardEvent('keydown', {key:'1', code:'Digit1'}))");
  await sleep(700);
  result.activeAfterKey1 = await js("document.querySelector('.preset.active .name')?.textContent");
  result.activeBadge = await js("document.querySelector('#activeBadge').textContent");
  await js("document.querySelector('#presetGrid').scrollTop = 0");
  await shot(win, '06-inquadrature');

  // il tasto scelto richiama la sua inquadratura; la miniatura lo mostra
  await js("window.dispatchEvent(new KeyboardEvent('keydown', {key:'k', code:'KeyK'}))");
  await sleep(2500);
  result.activeAfterOwnKey = await js("document.querySelector('.preset.active .name')?.textContent");
  result.keyOnCard = await js("document.querySelector('.preset .p-key')?.textContent");

  // con uno slider selezionato i tasti funzionano ancora
  await js("document.querySelectorAll('.preset')[1].click()");
  await sleep(500);
  await js("document.querySelector('#recallSpeed').focus()");
  await js("window.dispatchEvent(new KeyboardEvent('keydown', {key:'1', code:'Digit1'}))");
  await sleep(600);
  result.activeAfterSliderFocus = await js("document.querySelector('.preset.active .name')?.textContent");

  // zoom con '+': il rilascio con Maiusc (tasto '=') deve fermarlo
  await js("window.dispatchEvent(new KeyboardEvent('keydown', {key:'+', code:'Equal'}))");
  await sleep(250);
  await js("window.dispatchEvent(new KeyboardEvent('keyup', {key:'=', code:'Equal', shiftKey:true}))");
  await sleep(400);

  // impostazioni: le cinque sezioni
  await js("document.querySelector('#btnSettings').click()");
  await sleep(600);
  result.settingsOpen = await js("document.body.classList.contains('settings-open')");
  await shot(win, '07-impostazioni-telecamera');
  result.overflowSettings = {};
  result.overflowSettings.camera = await js(OVERFLOW);
  await js("document.querySelector('#btnDetect').click()");
  await waitFor("!document.querySelector('#detectIcon .spinner')", 15000);
  result.detectSummary = await js("document.querySelector('#detectText').textContent");
  result.detectDetected = await js("!document.querySelector('#sDetected').hidden");
  await js("document.querySelector('#detectDetails').open = true");
  result.detectOut = await js("document.querySelector('#discoverOut').innerText");
  await sleep(300);
  await shot(win, '08-rilevamento');
  for (const [sec, name] of [['video', '09-impostazioni-video'], ['presets', '10-impostazioni-inquadrature'], ['external', '11-impostazioni-comandi'], ['general', '12-impostazioni-generale']]) {
    // eslint-disable-next-line no-await-in-loop
    await js(`document.querySelector('.s-link[data-sec="${sec}"]').click()`);
    // eslint-disable-next-line no-await-in-loop
    await sleep(500);
    // eslint-disable-next-line no-await-in-loop
    await shot(win, name);
    // eslint-disable-next-line no-await-in-loop
    result.overflowSettings[sec] = await js(OVERFLOW);
  }
  // anche la parte bassa della sezione Generale
  await js("document.querySelector('#sScroll').scrollTop = 10000");
  await sleep(200);
  await shot(win, '12b-impostazioni-generale-fondo');

  // Telecamera › Movimento, Taratura (con la camera finta) e Registro comandi
  await js(`document.querySelector('.s-link[data-sec="camera"]').click()`);
  await sleep(300);
  await js("document.querySelector('#sMotion').scrollIntoView({ block: 'start' })");
  await sleep(300);
  result.motionRows = await js("[...document.querySelectorAll('.mo-row')].map((r) => r.querySelector('.row-label span').textContent + ' = ' + r.querySelector('.mo-val').textContent + ' (' + r.querySelector('.mo-from').textContent + ')').join(' | ')");
  await shot(win, '12c-movimento-taratura');
  result.overflowMotion = await js(OVERFLOW);
  await js("document.querySelector('#calStart').click()");
  await sleep(400);
  result.calConfirm = await js("document.querySelector('#dlgConfirm').open ? document.querySelector('#cfTitle').textContent + ' | ' + document.querySelector('#cfText').textContent : ''");
  await shot(win, '12d-conferma-taratura');
  await js("document.querySelector('#cfOk').click()");
  await sleep(1500);
  result.calRunning = await js("!document.querySelector('#calRun').hidden ? document.querySelector('#calPhase').textContent : ''");
  await shot(win, '12e-taratura-in-corso');
  await waitFor("document.querySelector('#calRun').hidden", 180000, 500);
  await sleep(500);
  result.calDone = await js("document.querySelector('#calState').textContent + ' | ' + document.querySelector('#calSummary').textContent");
  result.calProfile = await js("window.ptz.init().then((s) => JSON.stringify(window.MOTION.profileFor(s.settings)))");
  await shot(win, '12f-taratura-finita');
  // una seconda taratura fermata con Esc: la camera si ferma, il profilo di prima resta
  await js("document.querySelector('#calStart').click()");
  await sleep(400);
  await js("document.querySelector('#cfOk').click()");
  await sleep(1500);
  await js("document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', code:'Escape', bubbles:true}))");
  await waitFor("document.querySelector('#calRun').hidden", 15000, 200);
  result.calEscStops = await js("document.querySelector('#calRun').hidden && document.body.classList.contains('settings-open')");
  await js("document.querySelector('#logOpen').click()");
  await sleep(500);
  result.logLines = await js("document.querySelector('#logBox').textContent.split('\\n').length");
  result.logSample = await js("document.querySelector('#logBox').textContent.split('\\n').filter((l) => /taratura|→|salvata/.test(l)).slice(-4).join(' || ')");
  await shot(win, '12g-registro-comandi');
  await js("document.querySelector('#logDone').click()");
  await sleep(200);

  // importa: conferma «Importare N inquadrature?» (annullata)
  await js(`document.querySelector('.s-link[data-sec="presets"]').click()`);
  await js("document.querySelector('#btnImport').click()");
  await waitFor("document.querySelector('#dlgConfirm').open", 4000);
  result.importConfirm = await js("document.querySelector('#cfTitle').textContent + ' | ' + document.querySelector('#cfText').textContent");
  await shot(win, '13-conferma-importa');
  await js("document.querySelector('#cfCancel').click()");
  await sleep(300);
  result.presetsAfterImportCancel = await js("document.querySelectorAll('.preset').length");

  // comandi esterni: nuova chiave (annullata), funzioni e tasti
  await js(`document.querySelector('.s-link[data-sec="external"]').click()`);
  await sleep(300);
  result.apiStatus = await js("document.querySelector('#xStatusTitle').textContent + ' | ' + document.querySelector('#xStatus').textContent");
  await js("document.querySelector('#xNewKey').click()");
  await sleep(400);
  result.newKeyConfirm = await js("document.querySelector('#dlgConfirm').open ? document.querySelector('#cfTitle').textContent : ''");
  await shot(win, '14-conferma-chiave');
  await js("document.querySelector('#cfCancel').click()");
  await sleep(300);
  await js("document.querySelector('#xCommands').click()");
  await sleep(700);
  await shot(win, '15-funzioni-e-tasti');
  await js("document.querySelector('.cmd-row .b-assign').click()");
  await sleep(250);
  result.captureChip = await js("document.querySelector('.cmd-row .key-chip.capturing').textContent");
  await shot(win, '15b-funzioni-cattura');
  await js("window.dispatchEvent(new KeyboardEvent('keydown', {key:'q', code:'KeyQ', ctrlKey:true, altKey:true, bubbles:true}))");
  await sleep(900);
  result.assignedKey = await js("document.querySelector('.cmd-row .kc-text').textContent");
  // secondo tasto, singolo: vale con PTZ Hub in primo piano
  await js("document.querySelector('.cmd-row .b-assign').click()");
  await js("window.dispatchEvent(new KeyboardEvent('keydown', {key:'g', code:'KeyG', bubbles:true}))");
  await sleep(700);
  result.assignedKeys = await js("[...document.querySelectorAll('.cmd-row')][0].querySelectorAll('.key-chip.set').length");
  await js("document.querySelector('#cmdFilter button[data-v=\"keyed\"]').click()");
  await sleep(200);
  result.keyedRows = await js("document.querySelectorAll('#cmdTable .cmd-row').length");
  await shot(win, '15c-funzioni-con-tasto');
  await js("document.querySelector('#cmdDone').click()");
  await sleep(200);
  await js("document.querySelector('#btnCancelSettings').click()");
  await sleep(400);
  if (await js("document.querySelector('#dlgConfirm').open")) {
    result.discardAsked = true;
    await js("document.querySelector('#cfOk').click()");
    await sleep(300);
  }
  result.settingsClosed = await js("!document.body.classList.contains('settings-open')");

  // modalità sviluppo (1.5.9): accesa dalle Impostazioni, letta dalla rete, spenta dalla rete
  result.devPillBefore = await js("!document.querySelector('#devPill').hidden");
  await js("document.querySelector('#btnSettings').click()");
  await sleep(300);
  await js(`document.querySelector('.s-link[data-sec="external"]').click()`);
  await sleep(300);
  await js("document.querySelector('#xDev').click()");
  await sleep(200);
  result.devNoteUnsaved = await js("document.querySelector('#xDevNote').textContent");
  await js("document.querySelector('#xDevBox').scrollIntoView({ block: 'center' })");
  await sleep(200);
  await shot(win, '15d-modalita-sviluppo-da-salvare');
  await js("document.querySelector('#btnSaveSettings').click()");
  await sleep(900);
  result.devPillOn = await js("!document.querySelector('#devPill').hidden && document.querySelector('#devPill').textContent");
  await shot(win, '15e-pillola-sviluppo');
  await js("document.querySelector('#devPill').click()");
  await sleep(500);
  await js("document.querySelector('#xDevBox').scrollIntoView({ block: 'center' })");
  await sleep(200);
  result.devCmd = (await js("document.querySelector('#xDevCmd').value")).replace(/--key \S+/, '--key …');
  result.devNoteSaved = await js("document.querySelector('#xDevNote').textContent");
  result.overflowDev = await js(OVERFLOW);
  await shot(win, '15f-modalita-sviluppo-accesa');
  const devInfo = await js('window.ptz.apiInfo()');
  const devReq = (p, method = 'GET') => new Promise((resolve) => {
    const r = require('http').request(`${devInfo.base}/api/dev/${p}${p.includes('?') ? '&' : '?'}k=${devInfo.token}`, { method }, (res) => {
      const c = [];
      res.on('data', (d) => c.push(d));
      res.on('end', () => { let j = null; try { j = JSON.parse(Buffer.concat(c).toString()); } catch (_) { /* */ } resolve({ status: res.statusCode, json: j }); });
    });
    r.on('error', (e) => resolve({ status: 0, error: e.message }));
    r.end();
  });
  const di = await devReq('info');
  result.devInfo = di.json ? { status: di.status, version: di.json.version, camera: di.json.camera && di.json.camera.protocol, driver: di.json.driver && di.json.driver.kind, api: di.json.api } : di;
  const dp = await devReq('position');
  result.devPosition = dp.json ? { status: dp.status, mode: dp.json.mode, pos: dp.json.pos } : dp;
  const dl = await devReq('log');
  result.devLog = dl.json ? { status: dl.status, lines: dl.json.lines.length, devOn: dl.json.lines.some((l) => /modalità sviluppo: accesa/.test(l)) } : dl;
  result.devOff = (await devReq('off', 'POST')).status;
  await sleep(700);
  result.devPillAfterOff = await js("!document.querySelector('#devPill').hidden");
  result.devAfterOff = (await devReq('info')).status;
  await js("document.querySelector('#btnCancelSettings').click()");
  await sleep(400);
  if (await js("document.querySelector('#dlgConfirm').open")) {
    await js("document.querySelector('#cfOk').click()");
    await sleep(300);
  }

  // pannello OBS: pagina servita dal programma, aperta come farebbe OBS
  const info = await js('window.ptz.apiInfo()');
  result.obsUrl = info.obsUrl.replace(/k=.*/, 'k=…');
  const dock = new BrowserWindow({ width: 380, height: 800, show: true, webPreferences: { sandbox: true } });
  await dock.loadURL(info.obsUrl);
  await sleep(1500);
  result.dockCards = await dock.webContents.executeJavaScript("document.querySelectorAll('.card').length");
  await dock.webContents.executeJavaScript("document.querySelectorAll('.card')[1].click()");
  await sleep(1000);
  result.activeAfterDock = await js("document.querySelector('.preset.active .name')?.textContent");
  result.dockActive = await dock.webContents.executeJavaScript("document.querySelector('.card.active .name')?.textContent");
  await shot(dock, '16-pannello-obs');

  // "Stream Deck": semplice richiesta all'indirizzo della prima inquadratura
  await new Promise((resolve) => {
    require('http').get(`${info.base}/api/recall/1?k=${info.token}`, (res) => { res.resume(); res.on('end', resolve); });
  });
  await sleep(800);
  result.activeAfterUrl = await js("document.querySelector('.preset.active .name')?.textContent");
  result.dockActiveAfterUrl = await dock.webContents.executeJavaScript("document.querySelector('.card.active .name')?.textContent");
  dock.destroy();

  // aggiornamenti: il finto GitHub (PTZ_UPDATE_API) pubblica una versione più recente
  if (process.env.PTZ_UPDATE_API) {
    result.updatePill = await js("document.querySelector('#updatePill').hidden ? '' : document.querySelector('#btnUpdateText').textContent");
    await shot(win, '17-aggiornamento');
    await js("document.querySelector('#btnUpdateLater').click()");
    result.updatePillAfterLater = await js("document.querySelector('#updatePill').hidden");
    await js("document.querySelector('#btnSettings').click()");
    await sleep(300);
    await js(`document.querySelector('.s-link[data-sec="general"]').click()`);
    await js("document.querySelector('#btnCheckUpdate').click()");
    await sleep(1200);
    result.updateStatusText = await js("document.querySelector('#updStatus').textContent");
    result.updatePillAgain = await js("!document.querySelector('#updatePill').hidden");
    await shot(win, '17b-aggiornamento-impostazioni');
    await js("document.querySelector('#btnCancelSettings').click()");
    await sleep(300);
  }

  // finestra più piccola: niente testi che escono dai bordi
  win.setBounds({ x: 40, y: 30, width: 960, height: 640 });
  await sleep(700);
  await shot(win, '18-regia-960x640');
  result.overflowSmall = await js(OVERFLOW);
  result.controlsFitSmall = await js(CONTROLS_FIT);
  win.setBounds({ x: 40, y: 30, width: 1280, height: 820 });
  await sleep(500);

  // camera che non risponde: porta sbagliata, poi si torna a quella giusta
  await js("window.ptz.saveSettings({ camera: { port: 1299 } })");
  await waitFor("!document.querySelector('#offlineBanner').hidden", 9000);
  result.offlineBanner = await js("!document.querySelector('#offlineBanner').hidden");
  result.offlinePill = await js("document.querySelector('#camStatus').className + ' | ' + document.querySelector('#camDetail').textContent");
  await shot(win, '19-camera-non-risponde');
  result.controlsFitOffline = await js(CONTROLS_FIT); // l'avviso non deve far scorrere i comandi
  await js("document.querySelector('#btnRetry').click()");
  await sleep(500);
  result.retryState = await js("document.querySelector('#btnRetry').textContent");
  await js("window.ptz.saveSettings({ camera: { port: 1259 } })");
  await waitFor("document.querySelector('#offlineBanner').hidden", 8000);
  result.offlineBannerAfterFix = await js("!document.querySelector('#offlineBanner').hidden");

  // vista compatta: colonna stretta sul bordo destro
  await js("document.querySelector('#viewSeg button[data-view=\"compact\"]').click()");
  await sleep(1200);
  result.compactBody = await js("document.body.classList.contains('compact')");
  result.compactBounds = win.getBounds();
  result.compactOnTop = win.isAlwaysOnTop();
  result.compactRows = await js("document.querySelectorAll('#compactList .p-row').length");
  await shot(win, '20-compatta');
  result.overflowCompact = await js(OVERFLOW);
  await js("document.querySelectorAll('#compactList .p-row')[1].click()");
  await sleep(900);
  result.compactActive = await js("document.querySelector('#compactList .p-row.active .p-name')?.textContent");
  await js("window.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', code:'Escape'}))");
  await js("document.querySelector('#cSwap').click()");
  await sleep(600);
  result.compactBoundsLeft = win.getBounds();
  await shot(win, '20b-compatta-sinistra');
  await js("document.querySelector('#cSwap').click()");
  await sleep(400);
  await js("document.querySelector('#cOpen').click()");
  await sleep(1000);
  result.fullBoundsBack = win.getBounds();
  result.fullBodyBack = await js("!document.body.classList.contains('compact')");

  // vista laterale: finestra a parte sul bordo, la principale si nasconde
  await js("document.querySelector('#viewSeg button[data-view=\"side\"]').click()");
  await sleep(1800);
  const side = BrowserWindow.getAllWindows().find((w) => w !== win && /side\.html/.test(w.webContents.getURL()));
  result.sideWindow = !!side;
  result.mainVisibleInSide = win.isVisible();
  if (side) {
    const sjs = (code) => side.webContents.executeJavaScript(code, true);
    result.sideClosedBounds = side.getBounds();
    result.sideTab = await sjs("document.querySelector('#tabNum').textContent + ' | ' + document.querySelector('#tabName').textContent");
    await shot(side, '21-laterale-chiusa');
    await sjs("document.querySelector('#tab').dispatchEvent(new MouseEvent('mouseenter'))");
    await sleep(700);
    result.sideOpenBounds = side.getBounds();
    result.sideRows = await sjs("document.querySelectorAll('#pList .p-row').length");
    await shot(side, '22-laterale-aperta');
    result.overflowSide = await sjs(OVERFLOW);
    // richiamo dalla laterale: lo vedono anche la Regia e il centro operativo
    await sjs("document.querySelectorAll('#pList .p-row')[1].click()");
    await sleep(1000);
    result.sideActive = await sjs("document.querySelector('#pList .p-row.active .p-name')?.textContent");
    result.mainActiveFromSide = await js("document.querySelector('.preset.active .name')?.textContent");
    // richiamo da Stream Deck: la laterale si aggiorna
    await new Promise((resolve) => {
      require('http').get(`${info.base}/api/recall/1?k=${info.token}`, (res) => { res.resume(); res.on('end', resolve); });
    });
    await sleep(900);
    result.sideActiveAfterUrl = await sjs("document.querySelector('#pList .p-row.active .p-name')?.textContent");
    await sjs("window.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', code:'Escape'}))");
    // tieni aperta e cambia lato
    await sjs("document.querySelector('#sPin').click()");
    await sjs("document.querySelector('#panel').dispatchEvent(new MouseEvent('mouseleave'))");
    await sleep(900);
    result.sideStaysOpenPinned = await sjs("document.body.classList.contains('open')");
    await sjs("document.querySelector('#sSwap').click()");
    await sleep(800);
    result.sideLeftBounds = side.getBounds();
    result.sideLeftClass = await sjs("document.body.className");
    await shot(side, '23-laterale-sinistra');
    await sjs("document.querySelector('#sPin').click()");
    await sjs("document.querySelector('#panel').dispatchEvent(new MouseEvent('mouseleave'))");
    await sleep(1000);
    result.sideCollapsed = await sjs("!document.body.classList.contains('open')");
    result.sideCollapsedBounds = side.getBounds();
    await sjs("document.querySelector('#sSwap').click()");
    await sleep(300);
    result.untranslatedSide = await sjs(UNTRANSLATED);
    await sjs("document.querySelector('#sFull').click()");
    await sleep(1500);
  }
  result.sideGone = !BrowserWindow.getAllWindows().some((w) => w !== win && /side\.html/.test(w.webContents.getURL()));
  result.mainVisibleAfterSide = win.isVisible();
  result.viewAfterSide = await js("document.body.classList.contains('compact') ? 'compact' : 'full'");
  await shot(win, '24-regia-finale');
  result.presetFile = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'preset.json'), 'utf8')).presets.map((p) => ({ name: p.name, thumb: !!p.thumb }));
  result.savedView = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'impostazioni.json'), 'utf8')).view;
}

// ---------------------------------------------------------------------------
// Account nuovo: primo avvio guidato, poi la Regia vuota

// primo avvio con una telecamera ONVIF protetta da password (test/fake-onvif.js sulla porta 8080,
// nessuna camera VISCA): riquadro per utente e password, password sbagliata, poi giusta
async function runWizardAuth(win, js, waitFor, result) {
  win.setBounds({ x: 40, y: 30, width: 1280, height: 820 });
  await sleep(1500);
  await waitFor("!document.querySelector('#wzSearchIcon .spinner')", 30000);
  if (await js("document.querySelector('#wzManual').hidden")) await js("document.querySelector('#wzManualBtn').click()");
  await js("document.querySelector('#wzHost').value = '127.0.0.1'; document.querySelector('#wzCheck').click()");
  await waitFor("!document.querySelector('#wzAuth').hidden", 20000);
  result.authShown = await js("!document.querySelector('#wzAuth').hidden");
  result.authUserPrefill = await js("document.querySelector('#wzUser').value");
  result.authCmdLine = await js("document.querySelector('#wzCheckCmd').innerText.replace(/\\s+/g, ' ').trim()");
  result.useDisabledBefore = await js("document.querySelector('#wzUse').disabled");
  await shot(win, 'a1-chiede-password');
  // password sbagliata: messaggio e consigli aperti
  await js("document.querySelector('#wzPass').value = 'sbagliata'; document.querySelector('#wzAuthTry').click()");
  await sleep(500);
  await waitFor("!document.querySelector('#wzAuthTry').disabled && !document.querySelector('#wzAuthMsg').hidden", 20000);
  result.authWrongMsg = await js("document.querySelector('#wzAuthMsg').textContent");
  result.authReply = await js("document.querySelector('#wzAuthReply').hidden ? '' : document.querySelector('#wzAuthReply').textContent");
  result.authHelpOpen = await js("document.querySelector('#wzAuthHelp').open");
  result.useDisabledWrong = await js("document.querySelector('#wzUse').disabled");
  await shot(win, 'a2-password-sbagliata');
  // password giusta (Invio nella casella): comando ONVIF, pulsante attivo, accesso riuscito
  await js("document.querySelector('#wzPass').value = 'segreta'; document.querySelector('#wzPass').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))");
  await waitFor("!document.querySelector('#wzUse').disabled", 20000);
  result.authOkMsg = await js("document.querySelector('#wzAuthMsg').textContent");
  result.authCmdOk = await js("document.querySelector('#wzCheckCmd').innerText.replace(/\\s+/g, ' ').trim()");
  await waitFor("!document.querySelector('#wzCheckVideo .spinner')", 60000);
  await sleep(800);
  await shot(win, 'a3-accesso-riuscito');
  result.overflowAuth = await js(OVERFLOW);
  await js("document.querySelector('#wzUse').click()");
  await waitFor("document.querySelector('.wz-step[data-step=\"2\"]').classList.contains('on')", 5000);
  await sleep(1500);
  result.savedCamera = await js("window.ptz.init().then((s) => `${s.settings.camera.protocol} ${s.settings.camera.port} ${s.settings.camera.user}/${s.settings.camera.pass}`)");
  // modo di accesso ricordato (con la camera finta «dahua»: firma con l'ora del PC)
  result.onvifAuth = await js("window.ptz.init().then((s) => JSON.stringify(s.settings.onvifAuth || {}))");
}

async function runWizard(win, js, waitFor, result) {
  const video = process.env.PTZ_SMOKE_VIDEO || '';
  win.setBounds({ x: 40, y: 30, width: 1280, height: 820 });
  await sleep(1500);
  result.wizardOpen = await js("document.body.classList.contains('wizard-open')");
  result.whatsNewOverWizard = await js("document.querySelector('#dlgNews').open"); // deve essere false
  await shot(win, 'w1-benvenuto-ricerca');
  await waitFor("!document.querySelector('#wzSearchIcon .spinner')", 30000);
  result.searchTitle = await js("document.querySelector('#wzSearchTitle').textContent + ' | ' + document.querySelector('#wzSearchSub').textContent");
  await shot(win, 'w1b-benvenuto-esito');
  // indirizzo scritto a mano
  if (await js("document.querySelector('#wzManual').hidden")) await js("document.querySelector('#wzManualBtn').click()");
  await js("document.querySelector('#wzHost').value = '127.0.0.1'; document.querySelector('#wzCheck').click()");
  await waitFor("!document.querySelector('#wzUse').disabled", 20000);
  await waitFor("!document.querySelector('#wzCheckVideo .spinner')", 60000);
  result.checks = await js("[...document.querySelectorAll('.wz-check')].map((e) => e.innerText.replace(/\\s+/g, ' ').trim())");
  await shot(win, 'w2-verifica');
  result.overflowStep1 = await js(OVERFLOW);
  await js("document.querySelector('#wzUse').click()");
  await waitFor("document.querySelector('.wz-step[data-step=\"2\"]').classList.contains('on')", 5000);
  await sleep(800);
  result.step2Title = await js("document.querySelector('#wzVideoTitle').textContent");
  await shot(win, 'w3-video');
  if (video) {
    await js("document.querySelector('#wzUrlBox').hidden && document.querySelector('#wzChangeUrl').click()");
    await js(`document.querySelector('#wzRtsp').value = ${JSON.stringify(video)}; document.querySelector('#wzTest').click()`);
    await waitFor("!document.querySelector('#wzLive').hidden", 20000);
    await sleep(800);
    result.step2Live = await js("!document.querySelector('#wzLive').hidden");
    result.step2TitleAfter = await js("document.querySelector('#wzVideoTitle').textContent");
    await shot(win, 'w4-video-trovato');
  }
  await js("document.querySelector('#wzContinue').click()");
  await sleep(500);
  result.summary = await js("document.querySelector('#wzSummary').innerText");
  await shot(win, 'w5-pronto');
  result.overflowStep3 = await js(OVERFLOW);
  await js("document.querySelector('#wzOpen').click()");
  await sleep(2500);
  result.wizardClosed = await js("!document.body.classList.contains('wizard-open')");
  result.whatsNewAfterWizard = await js("document.querySelector('#dlgNews').open"); // installazione nuova: false
  result.seenAfterWizard = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'impostazioni.json'), 'utf8')).seenVersion;
  result.emptyState = await js("document.querySelector('.empty-state')?.innerText");
  result.camLabel = await js("document.querySelector('#camLabel').textContent + ' | ' + document.querySelector('#camDetail').textContent");
  await shot(win, 'w6-regia-vuota');
  result.overflowEmpty = await js(OVERFLOW);
  // la vista compatta senza inquadrature
  await js("document.querySelector('#viewSeg button[data-view=\"compact\"]').click()");
  await sleep(1000);
  await shot(win, 'w7-compatta-vuota');
  await js("document.querySelector('#cOpen').click()");
  await sleep(800);
  // «Crea la prima inquadratura» apre l'editor
  await js("document.querySelector('#btnFirstPreset').click()");
  await sleep(600);
  result.editorFromEmpty = await js("document.body.classList.contains('editing')");
  await js("document.querySelector('#edCancel').click()");
  await sleep(300);
  const s = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'impostazioni.json'), 'utf8'));
  result.savedCamera = s.camera;
  result.savedPreview = { source: s.preview.source, rtspUrl: s.preview.rtspUrl };
}

// ---------------------------------------------------------------------------
// Avvio nella vista ridotta usata l'ultima volta (impostazioni con view.mode già salvato)

async function runStartup(win, js, waitFor, result) {
  await sleep(3500);
  const others = () => BrowserWindow.getAllWindows().filter((w) => w !== win && /side\.html/.test(w.webContents.getURL()));
  result.startView = await js("document.body.classList.contains('compact') ? 'compact' : 'full'");
  result.mainVisible = win.isVisible();
  result.mainBounds = win.getBounds();
  result.sideAtStart = others().length;
  if (others().length) await shot(others()[0], 's1-avvio-laterale');
  else await shot(win, 's1-avvio');
  // si torna sempre alla vista completa (così la configurazione resta come prima)
  await js("window.ptz.setView('full')");
  await sleep(1200);
  result.afterFull = { visible: win.isVisible(), bounds: win.getBounds(), side: others().length };
}

// ---------------------------------------------------------------------------
// Camera comandata via USB (camera finta di Chromium, che espone pan/tilt/zoom 100–400)

const uvcWindow = () => BrowserWindow.getAllWindows().find((w) => /uvc\.html/.test(w.webContents.getURL()));

// apre l'elenco USB del primo avvio e prova la prima videocamera
async function wizardPickUsb(win, js, waitFor, result) {
  win.setBounds({ x: 40, y: 30, width: 1280, height: 820 });
  await sleep(1200);
  result.wizardOpen = await js("document.body.classList.contains('wizard-open')");
  result.whatsNewOverWizard = await js("document.querySelector('#dlgNews').open"); // deve essere false
  await waitFor("!document.querySelector('#wzSearchIcon .spinner')", 40000);
  result.searchTitle = await js("document.querySelector('#wzSearchTitle').textContent");
  if (await js("document.querySelector('#wzUsb').hidden")) await js("document.querySelector('#wzUsbBtn').click()");
  await waitFor("document.querySelectorAll('#wzUsbDevices .device').length > 0", 8000);
  result.usbDevices = await js("[...document.querySelectorAll('#wzUsbDevices .device')].map((d) => d.innerText.replace(/\\s+/g, ' ').trim())");
  await js("document.querySelector('#wzUsbDevices .device').click()");
  await waitFor("!!document.querySelector('#wzCheckCmd .r') && !document.querySelector('#wzCheckCmd .spinner')", 10000);
  result.usbChecks = await js("[...document.querySelectorAll('.wz-check')].map((e) => e.innerText.replace(/\\s+/g, ' ').trim())");
  result.usbCheckNote = await js("document.querySelector('#wzCheckNote').hidden ? '' : document.querySelector('#wzCheckNote').textContent");
  result.usbUseEnabled = await js("!document.querySelector('#wzUse').disabled");
}

async function runUsb(win, js, waitFor, result) {
  await wizardPickUsb(win, js, waitFor, result);
  await shot(win, 'u1-primo-avvio-usb');
  result.overflowWizardUsb = await js(OVERFLOW);
  await js("document.querySelector('.wz-scroll').scrollTop = 10000");
  await sleep(200);
  await shot(win, 'u1b-primo-avvio-usb-esito');
  await js("document.querySelector('#wzUse').click()");
  await waitFor("document.querySelector('.wz-step[data-step=\"2\"]').classList.contains('on')", 5000);
  await waitFor("!document.querySelector('#wzLive').hidden", 10000);
  await sleep(700);
  result.step2 = await js("document.querySelector('#wzVideoTitle').textContent + ' | live=' + !document.querySelector('#wzLive').hidden");
  await shot(win, 'u2-video-usb');
  await js("document.querySelector('#wzContinue').click()");
  await sleep(400);
  result.summary = await js("document.querySelector('#wzSummary').innerText");
  await shot(win, 'u3-pronto');
  await js("document.querySelector('#wzOpen').click()");
  await waitFor("document.querySelector('#camStatus').classList.contains('ok')", 10000);
  await sleep(1200);
  result.camLabel = await js("document.querySelector('#camLabel').textContent + ' | ' + document.querySelector('#camDetail').textContent");
  result.previewLive = await js("document.querySelector('#liveBadge').classList.contains('on')");
  const uw = uvcWindow();
  result.hiddenWindow = uw ? { visible: uw.isVisible(), url: path.basename(uw.webContents.getURL()) } : null;
  if (!uw) throw new Error('finestra nascosta USB assente');
  // valori letti direttamente dal track della finestra nascosta (quello che la camera ha ricevuto)
  const trk = () => uw.webContents.executeJavaScript('(() => { const s = track.getSettings(); return { pan: s.pan, tilt: s.tilt, zoom: s.zoom }; })()', true);
  result.trackCaps = await uw.webContents.executeJavaScript('(() => { const c = track.getCapabilities(); return { pan: c.pan, tilt: c.tilt, zoom: c.zoom }; })()', true);
  await shot(win, 'u4-regia-usb');
  result.overflowRegia = await js(OVERFLOW);

  // movimento continuo: destra e su, poi zoom stretto
  const t0 = await trk();
  await js("window.ptz.cmd('move', 1, 0.5)");
  await sleep(600);
  await js("window.ptz.cmd('move', 0, 0)");
  await js("window.ptz.cmd('zoom', 1)");
  await sleep(500);
  await js("window.ptz.cmd('zoom', 0)");
  await sleep(150);
  const t1 = await trk();
  result.move = { before: t0, after: t1, ok: t1.pan > t0.pan && t1.tilt > t0.tilt && t1.zoom > t0.zoom };
  // STOP: dopo il clic la camera non riceve più incrementi
  await js("window.ptz.cmd('move', 1, 0)");
  await sleep(250);
  await js("document.querySelector('#btnStop').click()");
  await sleep(100);
  const s1 = await trk();
  await sleep(600);
  const s2 = await trk();
  result.stop = { atStop: s1.pan, later: s2.pan, ok: s1.pan === s2.pan && s1.pan > t1.pan };

  // due inquadrature dall'editor
  await js("document.querySelector('#btnSavePreset').click()");
  await sleep(600);
  await js("document.querySelector('#edName').value='USB largo'; document.querySelector('#edSave').click()");
  await sleep(1500);
  await js("document.querySelector('#btnSavePreset').click()");
  await sleep(500);
  await js("window.ptz.cmd('move', -1, -0.6)");
  await sleep(500);
  await js("window.ptz.cmd('move', 0, 0)");
  await js("window.ptz.cmd('zoom', -1)");
  await sleep(300);
  await js("window.ptz.cmd('zoom', 0)");
  await sleep(200);
  await js("document.querySelector('#edName').value='USB stretto'; document.querySelector('#edSave').click()");
  await sleep(1500);
  const saved = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'preset.json'), 'utf8')).presets;
  result.presets = saved.map((p) => ({ name: p.name, protocol: p.protocol, pos: p.pos, thumb: !!p.thumb }));
  const [A, B] = saved;
  const at = (p, v) => v.pan === p.pos.pan && v.tilt === p.pos.tilt && v.zoom === p.pos.zoom;
  await shot(win, 'u5-inquadrature-usb');

  // richiamo con il tasto 1: la camera torna esattamente su A
  await js("window.dispatchEvent(new KeyboardEvent('keydown', {key:'1', code:'Digit1'}))");
  await waitFor("document.querySelector('.preset.active .name')?.textContent === 'USB largo'", 8000);
  const rA = await trk();
  result.recallA = { expected: A.pos, got: rA, ok: at(A, rA) };
  // richiamo dal pannello Inquadrature (clic) su B
  await js("document.querySelectorAll('.preset')[1].click()");
  await waitFor("document.querySelector('.preset.active .name')?.textContent === 'USB stretto'", 8000);
  const rB = await trk();
  result.recallB = { expected: B.pos, got: rB, ok: at(B, rB) };

  // «Centra con un clic»: spento all'avvio; acceso, un clic in alto a destra dell'anteprima porta
  // il pan a destra e il tilt in su, poi in Regia si spegne da solo
  result.centerOffAtStart = !(await js("document.querySelector('#btnCenter').classList.contains('on')"));
  const c0 = await trk();
  await js("document.querySelector('#btnCenter').click()");
  await sleep(200);
  result.centerHint = await js("document.querySelector('#pvNote').textContent");
  const vr = await js("(() => { const r = document.querySelector('#video').getBoundingClientRect(); return { x: Math.round(r.x + r.width * 0.8), y: Math.round(r.y + r.height * 0.3) }; })()");
  win.webContents.sendInputEvent({ type: 'mouseDown', x: vr.x, y: vr.y, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', x: vr.x, y: vr.y, button: 'left', clickCount: 1 });
  await sleep(300);
  await waitFor("!document.querySelector('#videoWrap').classList.contains('centering')", 20000);
  await sleep(300);
  const c1 = await trk();
  result.centerClick = {
    before: c0, after: c1, ok: c1.pan > c0.pan && c1.tilt > c0.tilt && c1.zoom === c0.zoom,
    offAfter: !(await js("document.querySelector('#btnCenter').classList.contains('on')")),
  };

  // Home: il centro del cerchio non fa niente; un clic breve su Home non muove la camera (solo
  // un suggerimento); tenendolo premuto mezzo secondo pan e tilt vanno al centro della corsa
  // (la camera finta non ha lo 0) e lo zoom al minimo
  const center = async (sel) => js(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
  const press = async (pt, ms) => {
    win.webContents.sendInputEvent({ type: 'mouseDown', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await sleep(ms);
    win.webContents.sendInputEvent({ type: 'mouseUp', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  };
  const h0 = await trk();
  const rc = await center('#dpad');
  result.ringCenterEl = await js(`document.elementFromPoint(${rc.x}, ${rc.y}).className`);
  await press(rc, 80);
  await sleep(900);
  const h1 = await trk();
  result.ringCenterInert = h1.pan === h0.pan && h1.tilt === h0.tilt && h1.zoom === h0.zoom;
  const hb = await center('#btnHome');
  await press(hb, 120);
  await sleep(900);
  const h2 = await trk();
  result.homeShortIgnored = h2.pan === h0.pan && h2.tilt === h0.tilt && h2.zoom === h0.zoom;
  result.homeHint = await js("[...document.querySelectorAll('#toasts .toast')].map((x) => x.textContent).join(' | ')");
  win.webContents.sendInputEvent({ type: 'mouseDown', x: hb.x, y: hb.y, button: 'left', clickCount: 1 });
  await sleep(300);
  await shot(win, 'u5b-home-tenuto');
  result.homeArming = await js("document.querySelector('#btnHome').classList.contains('arming')");
  await sleep(400);
  win.webContents.sendInputEvent({ type: 'mouseUp', x: hb.x, y: hb.y, button: 'left', clickCount: 1 });
  await sleep(2500);
  result.home = await trk();

  // STOP (Esc) durante un richiamo lento: si ferma a metà e «USB largo» non diventa attiva
  const setRecallSpeed = (v) => js(`(() => { const r = document.querySelector('#recallSpeed'); r.value = '${v}'; r.dispatchEvent(new Event('input')); })()`);
  await setRecallSpeed(0.1);
  await js("window.dispatchEvent(new KeyboardEvent('keydown', {key:'1', code:'Digit1'}))");
  await sleep(1200);
  result.arrivingDuringRecall = await js("document.querySelector('.preset.busy .name')?.textContent || ''");
  await js("window.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', code:'Escape'}))");
  await sleep(150);
  const m1 = await trk();
  await sleep(800);
  const m2 = await trk();
  result.stopDuringRecall = {
    from: result.home,
    stoppedAt: m1,
    still: m1.pan === m2.pan && m1.tilt === m2.tilt && m1.zoom === m2.zoom,
    moved: m1.pan !== result.home.pan || m1.tilt !== result.home.tilt,
    notAtA: !at(A, m2),
    active: await js("document.querySelector('.preset.active .name')?.textContent || ''"),
    arriving: await js("document.querySelectorAll('.preset.busy').length"),
  };
  await setRecallSpeed(0.7);
  await sleep(600);

  // impostazioni › telecamera: USB scelta, esito della verifica
  await js("document.querySelector('#btnSettings').click()");
  await waitFor("!document.querySelector('#uvcIcon .spinner') && document.querySelector('#uvcOut').children.length > 0", 10000);
  await sleep(300);
  result.settingsUsb = {
    protocol: await js("document.querySelector('#sProtocol').value"),
    device: await js("document.querySelector('#sUvcDevice').selectedOptions[0]?.textContent"),
    verdict: await js("document.querySelector('#uvcText').textContent"),
    lines: await js("[...document.querySelectorAll('#uvcOut .line')].map((l) => l.textContent)"),
    netRowsHidden: await js("getComputedStyle(document.querySelector('#sHost').closest('.row')).display === 'none'"),
    slotDisabled: await js("document.querySelector('#sModeSlot').disabled"),
  };
  await shot(win, 'u6-impostazioni-usb');
  result.overflowSettingsUsb = await js(OVERFLOW);
  // taratura con la camera USB finta di Chromium: parte, finisce e la camera torna dov'era
  const cal0 = await trk();
  await js("document.querySelector('#sCalib').scrollIntoView({ block: 'center' })");
  await js("document.querySelector('#calStart').click()");
  await sleep(400);
  await js("document.querySelector('#cfOk').click()");
  await sleep(800);
  await waitFor("document.querySelector('#calRun').hidden", 180000, 500);
  await sleep(500);
  const cal1 = await trk();
  result.calUsb = {
    state: await js("document.querySelector('#calState').textContent + ' | ' + document.querySelector('#calSummary').textContent"),
    toast: await js("[...document.querySelectorAll('#toasts .toast')].map((x) => x.textContent).join(' | ')"),
    back: { before: cal0, after: cal1 },
  };
  await shot(win, 'u6b-taratura-usb');
  await js("document.querySelector('#btnCancelSettings').click()");
  await sleep(400);
  result.discardAsked = await js("document.querySelector('#dlgConfirm').open");
  if (result.discardAsked) { await js("document.querySelector('#cfOk').click()"); await sleep(300); }

  // vista compatta: richiamo dalla colonna
  await js("document.querySelector('#viewSeg button[data-view=\"compact\"]').click()");
  await sleep(1200);
  await js("document.querySelectorAll('#compactList .p-row')[0].click()");
  // (USB largo può essere già attiva: si aspetta che il richiamo sia finito, non solo il segno «attiva»)
  await waitFor("document.querySelector('#compactList .p-row.active .p-name')?.textContent === 'USB largo' && !document.querySelector('#compactList .p-row.busy')", 8000);
  result.compactRecall = at(A, await trk());
  result.compactName = await js("document.querySelector('#cName').textContent");
  await shot(win, 'u7-compatta-usb');
  await js("document.querySelector('#cOpen').click()");
  await sleep(1000);

  // pannello OBS e indirizzi web (Stream Deck): stesso centro operativo
  const info = await js('window.ptz.apiInfo()');
  const dock = new BrowserWindow({ width: 380, height: 800, show: true, webPreferences: { sandbox: true } });
  await dock.loadURL(info.obsUrl);
  await sleep(1500);
  result.dockCam = await dock.webContents.executeJavaScript("document.querySelector('#cam').textContent + ' | ' + document.querySelector('#camState').textContent");
  await dock.webContents.executeJavaScript("document.querySelectorAll('.card')[1].click()");
  await sleep(1800);
  result.dockRecall = at(B, await trk());
  await shot(dock, 'u8-pannello-obs-usb');
  dock.destroy();
  const get = (p) => new Promise((resolve) => {
    require('http').get(`${info.base}/api/${p}?k=${info.token}`, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve(d)); });
  });
  await get('recall/1');
  await sleep(1800);
  result.urlRecall = at(A, await trk());
  const n0 = await trk();
  await get('nudge/right');
  await sleep(600);
  await get('zoom/in');
  await sleep(600);
  const n1 = await trk();
  result.urlNudge = { before: n0, after: n1, ok: n1.pan > n0.pan && n1.zoom > n0.zoom };

  // vista Laterale: la Regia si nasconde e ferma l'anteprima USB, i comandi passano dalla finestra nascosta
  await js("document.querySelector('#viewSeg button[data-view=\"side\"]').click()");
  await sleep(1800);
  const side = BrowserWindow.getAllWindows().find((w) => /side\.html/.test(w.webContents.getURL()));
  result.sideWindow = !!side;
  result.previewStoppedInSide = await js("!document.querySelector('#usbVideo').srcObject");
  if (side) {
    const sjs = (code) => side.webContents.executeJavaScript(code, true);
    await sjs("document.querySelector('#tab').dispatchEvent(new MouseEvent('mouseenter'))");
    await sleep(700);
    result.sideCam = await sjs("document.querySelector('#pCam').textContent");
    await sjs("document.querySelectorAll('#pList .p-row')[1].click()");
    await sleep(2200);
    result.sideRecall = at(B, await trk());
    await shot(side, 'u11-laterale-usb');
    await sjs("document.querySelector('#sFull').click()");
    await sleep(1500);
  }

  // camera «scollegata»: il track finisce e getUserMedia non la trova più
  const uwjs = (code) => uw.webContents.executeJavaScript(code, true);
  const bannerNow = () => js("document.querySelector('#offTitle').textContent + ' | ' + document.querySelector('#offText').textContent + ' | pill: ' + document.querySelector('#camDetail').textContent + ' | ' + document.querySelector('#camStatus').className");
  await uwjs("window.realGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Requested device not found', 'NotFoundError')); track.dispatchEvent(new Event('ended')); true");
  await waitFor("!document.querySelector('#offlineBanner').hidden", 8000);
  await sleep(300);
  result.unplug = await bannerNow();
  await shot(win, 'u9-usb-scollegata');
  // occupata da un altro programma (su Windows di solito OBS): NotReadableError
  await uwjs("navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Could not start video source', 'NotReadableError')); true");
  await waitFor("document.querySelector('#offTitle').textContent.includes('occupata')", 9000);
  await sleep(300);
  result.busy = await bannerNow();
  await shot(win, 'u10-usb-occupata');
  // torna disponibile: con «dispositivi cambiati» si ricollega subito, senza aspettare il tentativo
  await uwjs("navigator.mediaDevices.getUserMedia = window.realGum; navigator.mediaDevices.dispatchEvent(new Event('devicechange')); true");
  const tRe = Date.now();
  await waitFor("document.querySelector('#offlineBanner').hidden && document.querySelector('#camStatus').classList.contains('ok')", 12000, 100);
  result.reconnectMs = Date.now() - tRe;
  result.reconnected = await js("document.querySelector('#camStatus').classList.contains('ok')");
  await js("document.querySelectorAll('.preset')[1].click()");
  await sleep(2200);
  result.recallAfterReconnect = at(B, await trk());
}

async function runUsbNoPtz(win, js, waitFor, result) {
  await wizardPickUsb(win, js, waitFor, result);
  await shot(win, 'n1-primo-avvio-senza-ptz');
  result.overflowWizard = await js(OVERFLOW);
  // si sceglie lo stesso «USB» dalle Impostazioni: l'esito e l'avviso spiegano cosa fare
  await js("document.querySelector('#wzSkip').click()");
  await sleep(600);
  await js("const s = document.querySelector('#sProtocol'); s.value = 'usb'; s.dispatchEvent(new Event('change'))");
  await waitFor("!document.querySelector('#uvcIcon .spinner') && document.querySelector('#uvcText').textContent.length > 0 && !!document.querySelector('#uvcIcon svg')", 10000);
  await sleep(300);
  result.settingsVerdict = await js("document.querySelector('#uvcText').textContent");
  await shot(win, 'n2-impostazioni-senza-ptz');
  result.overflowSettings = await js(OVERFLOW);
  await js("document.querySelector('#btnSaveSettings').click()");
  await sleep(800);
  await waitFor("!document.querySelector('#offlineBanner').hidden", 9000);
  result.banner = await js("document.querySelector('#offTitle').textContent + ' | ' + document.querySelector('#offText').textContent");
  result.pill = await js("document.querySelector('#camLabel').textContent + ' | ' + document.querySelector('#camDetail').textContent");
  result.hiddenWindowClosedTrack = await (async () => {
    const uw = uvcWindow();
    return uw ? uw.webContents.executeJavaScript('track === null', true) : 'nessuna finestra';
  })();
  // i comandi non fanno nulla e non danno errori; salvare un'inquadratura lo spiega
  await js("window.ptz.cmd('move', 1, 1); window.ptz.cmd('zoom', 1); window.ptz.cmd('focus', 1); window.ptz.cmd('focusAuto', false); window.ptz.cmd('onePush'); window.ptz.cmd('home'); window.ptz.cmd('stop')");
  await sleep(300);
  await js("document.querySelector('#btnSavePreset').click()");
  await sleep(700);
  await js("document.querySelector('#edSave').click()");
  await sleep(1200);
  result.saveToast = await js("[...document.querySelectorAll('.toast .tt')].map((x) => x.textContent)");
  await shot(win, 'n3-regia-senza-ptz');
  await js("document.querySelector('#edCancel').click()");
  await sleep(300);
}

// ---------------------------------------------------------------------------
// Finestra «Novità» dopo un aggiornamento

async function runWhatsNew(win, js, waitFor, result) {
  const expect = process.env.PTZ_WN_EXPECT || 'show';
  const tag = process.env.PTZ_WN_TAG || expect;
  const settingsFile = path.join(app.getPath('userData'), 'impostazioni.json');
  const readSeen = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8')).seenVersion;
  win.setBounds({ x: 20, y: 20, width: 960, height: 640 });
  await sleep(3000);
  const isOpen = () => js("document.querySelector('#dlgNews').open");
  result.expect = expect;
  result.seenBefore = readSeen();
  result.openAtStart = await isOpen();
  if (expect === 'compact') {
    result.startView = await js("document.body.classList.contains('compact') ? 'compact' : 'full'");
    result.toasts = await js("[...document.querySelectorAll('.toast .tt')].map((x) => x.textContent)");
    await shot(win, `wn-${tag}-compatta`);
    await js("window.ptz.setView('full')");
    await sleep(1500);
    result.openAfterFull = await isOpen();
  }
  if (expect === 'hide') { await shot(win, `wn-${tag}`); return; }
  if (!(await isOpen())) return;
  await sleep(400);
  result.title = await js("document.querySelector('#wnTitle').textContent");
  // «Da fare» in cima, prima di «Cosa cambia», con i passi numerati e i tasti
  result.todoFirst = await js(`(() => {
    const todo = document.querySelector('#wnTodo'); const ch = document.querySelector('.news-changes');
    return !todo.hidden && todo.getBoundingClientRect().top < ch.getBoundingClientRect().top;
  })()`);
  result.todo = await js("[...document.querySelectorAll('#wnTodoList li')].map((li) => li.innerText.replace(/\\s+/g, ' ').trim())");
  result.todoButtons = await js("[...document.querySelectorAll('#wnTodoList [data-wn-action]')].map((b) => b.dataset.wnAction + ':' + b.textContent)");
  result.versionsShown = await js("[...document.querySelectorAll('#wnChanges h3')].map((h) => h.textContent)");
  result.changes = await js("[...document.querySelectorAll('#wnChanges li')].map((li) => li.textContent)");
  result.footer = await js("[...document.querySelectorAll('#dlgNews .sheet-foot button')].filter((b) => !b.hidden).map((b) => b.textContent)");
  // tutto dentro la finestra 960×640: niente testi tagliati, piede visibile
  result.overflow = await js(OVERFLOW);
  result.fits = await js(`(() => {
    const d = document.querySelector('#dlgNews').getBoundingClientRect();
    const f = document.querySelector('#dlgNews .sheet-foot').getBoundingClientRect();
    return d.top >= 0 && d.bottom <= innerHeight && f.bottom <= d.bottom + 1;
  })()`);
  await shot(win, `wn-${tag}`);
  // la camera non si è mossa: nessun comando partito all'apertura
  result.untranslatedDialog = await js(UNTRANSLATED);
  if (process.env.PTZ_WN_ACTION === 'calib') {
    await js("document.querySelector('[data-wn-action=\"calib\"]').click()");
    await sleep(900);
    result.afterCalib = await js("({ settings: document.body.classList.contains('settings-open'), dialog: document.querySelector('#dlgNews').open, calibRunning: !document.querySelector('#calRun').hidden })");
    await shot(win, `wn-${tag}-taratura`);
    result.seenAfterAction = readSeen();
    return;
  }
  await js("document.querySelector('#wnOk').click()");
  await sleep(600);
  result.closedByOk = !(await isOpen());
  result.seenAfter = readSeen();
  // riapribile da Impostazioni › Generale
  await js("document.querySelector('#btnSettings').click()");
  await sleep(400);
  await js("document.querySelector('.s-link[data-sec=\"general\"]').click()");
  await sleep(300);
  result.reopenRow = await js("document.querySelector('#wnNote').textContent");
  await js("document.querySelector('#btnWhatsNew').click()");
  await sleep(500);
  result.reopened = await isOpen();
  result.reopenTitle = await js("document.querySelector('#wnTitle').textContent");
  // Esc chiude
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await sleep(400);
  result.closedByEsc = !(await isOpen());
  await js("document.querySelector('#btnCancelSettings').click()");
  await sleep(300);
}

// camera che non accetta pan/tilt/zoom: il permesso per il controllo PTZ viene negato
if (MODE === 'usb-noptz') {
  app.whenReady().then(() => {
    session.defaultSession.setPermissionCheckHandler((_wc, perm, _origin, details) => !(perm === 'media' && !(details && details.mediaType)));
  });
}

require('../src/main/main.js');
