'use strict';
/* global ptz */

const { t } = window.I18N;
const {
  esc, HOTKEYS, presetNum, PROTOCOL_LABEL, ICONS, thumbHtml, cameraName, camLevel, camConfigured, camAddress,
} = window.UI;
const UVC = window.UVC;
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const DEFAULT_PORTS = { 'visca-udp': 1259, 'visca-tcp': 5678, 'visca-sony': 52381, onvif: 80 };
const PROTOCOL_DESC = {
  'visca-udp': 'VISCA over IP, UDP', 'visca-tcp': 'VISCA over IP, TCP', 'visca-sony': 'Sony VISCA over IP', 'visca-serial': 'VISCA via RS232', onvif: 'ONVIF', usb: 'USB (UVC)',
};

let settings = null;
let presets = [];
let info = {};
let activeId = null;
let recallingId = null; // inquadratura verso cui la camera sta andando (richiesta da qui)
let camState = { state: 'disconnected', detail: '' };
let view = { mode: 'full', side: 'right', alwaysOnTop: false };

// vista compatta già all'apertura (?view=compact): niente Regia schiacciata a 260 px nel primo istante
if (new URLSearchParams(window.location.search).get('view') === 'compact') document.body.classList.add('compact');

// ---------------------------------------------------------------------------
// Utilità

const lastToastAt = new Map();
const TOAST_ICON = { ok: 'check', err: 'fail', warn: 'warnDot' };

function toast(msg, kind = 'info', ms = 3800) {
  // lo stesso messaggio non si ripete prima di 10 secondi (es. errori di rete ricorrenti)
  const now = Date.now();
  if (now - (lastToastAt.get(msg) || 0) < 10000) return;
  lastToastAt.set(msg, now);
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = `${TOAST_ICON[kind] ? `<span class="ti">${ICONS[TOAST_ICON[kind]]}</span>` : ''}<span class="tt"></span>`;
  el.querySelector('.tt').textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), ms);
}

function errMsg(e) {
  return String(e && e.message ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function uid() {
  return (crypto.randomUUID && crypto.randomUUID()) || `p${Date.now()}${Math.random().toString(16).slice(2)}`;
}

const pageOpen = () => document.body.classList.contains('settings-open') || document.body.classList.contains('wizard-open');
function anyDialogOpen() {
  return $$('dialog').some((d) => d.open);
}

// controlli segmentati (pulsanti con data-v)
function segSet(el, v) {
  el.dataset.value = v;
  el.querySelectorAll('button[data-v]').forEach((b) => b.classList.toggle('on', b.dataset.v === String(v)));
}
const segGet = (el) => el.dataset.value;
function segBind(el, onChange) {
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]');
    if (!b || b.disabled) return;
    segSet(el, b.dataset.v);
    if (onChange) onChange(b.dataset.v);
  });
}

// Conferma con icona (eliminare, nuova chiave, importare…): true se si conferma
function confirmDlg({
  icon = 'question', title, text, ok, danger = false,
}) {
  return new Promise((resolve) => {
    const dlg = $('#dlgConfirm');
    const ico = $('#cfIcon');
    ico.className = `cf-icon ${icon}`;
    ico.innerHTML = ICONS[{ delete: 'trash', key: 'key', import: 'importIcon' }[icon] || 'question'];
    $('#cfTitle').textContent = title;
    $('#cfText').textContent = text;
    const okBtn = $('#cfOk');
    okBtn.textContent = ok;
    okBtn.classList.toggle('btn-danger', danger);
    dlg.returnValue = '';
    dlg.onclose = () => resolve(dlg.returnValue === 'ok');
    dlg.showModal();
    $('#cfCancel').focus();
  });
}
$('#cfOk').addEventListener('click', () => $('#dlgConfirm').close('ok'));
$('#cfCancel').addEventListener('click', () => $('#dlgConfirm').close('cancel'));

// ---------------------------------------------------------------------------
// Barra del titolo

$$('.tb-controls [data-win]').forEach((b) => b.addEventListener('click', () => ptz.winControl(b.dataset.win)));
function renderMaximized(on) {
  const b = $('#tbMax');
  b.innerHTML = on ? ICONS.restore : ICONS.maximize;
  b.title = on ? t('win.restore') : t('win.maximize');
  b.setAttribute('aria-label', b.title);
}
function setWindowTitle(text) {
  $('#tbTitle').textContent = text;
  document.title = text;
}

// ---------------------------------------------------------------------------
// Stato camera e avviso «non risponde»

let camFirstAttempt = true; // primo tentativo di collegamento: niente avviso finché non fallisce
let offlineTimer = null;

function camStateText() {
  const c = settings.camera;
  if (!camConfigured(c)) return t('cam.openSettings');
  // camera USB: la causa conta più di «non risponde»
  if (camState.code === 'noptz') return t('cam.noPtz');
  if (camState.code === 'busy' && camState.state !== 'connected') return t('cam.busy');
  if (camState.code === 'zoomonly' && camState.state === 'connected') return t('cam.zoomOnly');
  return {
    connected: t('cam.connected'),
    connecting: t('cam.connecting'),
    error: t('cam.noReply'),
    disconnected: t('cam.noReply'),
  }[camState.state] || '';
}

function renderCamStatus() {
  const c = settings.camera;
  const on = camConfigured(c);
  const lvl = camLevel(camState, on);
  const pill = $('#camStatus');
  pill.className = `status-pill ${lvl}`;
  pill.querySelector('.dot').className = `dot ${lvl}`;
  $('#camLabel').textContent = on ? `${cameraName(c)} · ${camAddress(c)}` : t('top.notConfigured');
  const stateTxt = camStateText();
  $('#camDetail').textContent = document.body.classList.contains('editing') && camState.state === 'connected' && c.name
    ? `${PROTOCOL_DESC[c.protocol] || ''} · ${stateTxt}` : stateTxt;
  pill.title = camState.detail || '';
  // vista compatta
  $('#cDot').className = `dot ${lvl}`;
  $('#cName').textContent = on ? (c.name || camAddress(c)) : t('top.notConfigured');
  $('#cName').title = on ? `${cameraName(c)} · ${camAddress(c)} — ${stateTxt}` : '';
  // impostazioni
  const badge = $('#sCamBadge');
  badge.className = `state-badge ${{ ok: 'ok', wait: 'wait', bad: 'bad', off: 'off' }[lvl]}`;
  badge.textContent = on ? {
    ok: t('cam.badgeOk'), wait: t('cam.badgeWait'), bad: t('cam.badgeBad'), off: '',
  }[lvl] : t('cam.badgeOff');
  updateOffline();
}

// testi dell'avviso: per la camera USB si spiega la causa (occupata, senza movimenti, scollegata)
function renderOfflineText() {
  let k = ['off.title', 'off.text'];
  if (camState.code === 'noptz') k = ['off.noPtzTitle', 'off.noPtzText'];
  else if (camState.code === 'busy') k = ['off.busyTitle', 'off.busyText'];
  else if (settings.camera.protocol === 'usb') k = ['off.usbTitle', 'off.usbText'];
  else if (settings.camera.protocol === 'visca-serial') k = ['off.title', 'off.serialText'];
  $('#offTitle').textContent = t(k[0]);
  $('#offText').textContent = t(k[1]);
}

function showOffline(on) {
  if (on) renderOfflineText();
  $('#offlineBanner').hidden = !on;
  document.body.classList.toggle('offline', !!on);
  renderPreviewState();
}

function updateOffline() {
  const configured = camConfigured(settings.camera);
  const st = camState.state;
  if (!$('#offlineBanner').hidden) renderOfflineText();
  if (!configured || st === 'connected') {
    if (st === 'connected') camFirstAttempt = false;
    clearTimeout(offlineTimer);
    offlineTimer = null;
    if (!$('#offlineBanner').hidden) showOffline(false);
    return;
  }
  if (st === 'error' || st === 'disconnected') camFirstAttempt = false;
  if (st === 'connecting' && camFirstAttempt) return;
  if (!offlineTimer && $('#offlineBanner').hidden) {
    offlineTimer = setTimeout(() => {
      offlineTimer = null;
      if (camState.state !== 'connected' && camConfigured(settings.camera)) showOffline(true);
    }, 3000);
  }
}

$('#btnRetry').addEventListener('click', async () => {
  const b = $('#btnRetry');
  b.disabled = true;
  b.textContent = t('off.retrying');
  try { await ptz.reconnect(); } catch (_) { /* lo stato arriva comunque */ }
  setTimeout(() => { b.disabled = false; b.textContent = t('off.retry'); }, 2500);
});
$('#btnCamSettings').addEventListener('click', () => openSettings('camera'));

// ---------------------------------------------------------------------------
// Movimento: frecce, tastiera, pulsanti

let moveTarget = { x: 0, y: 0 };
let moveSentAt = 0;
let moveTimer = null;
let moveActive = false;

function setMove(x, y) {
  moveTarget = { x, y };
  moveActive = x !== 0 || y !== 0;
  if (moveActive) markManual();
  const now = performance.now();
  const flush = () => {
    moveSentAt = performance.now();
    ptz.cmd('move', moveTarget.x, moveTarget.y);
  };
  if (!moveActive) { clearTimeout(moveTimer); flush(); return; }
  if (now - moveSentAt > 50) flush();
  else { clearTimeout(moveTimer); moveTimer = setTimeout(flush, 50 - (now - moveSentAt)); }
}

// riporta a riposo frecce, pulsanti e tasti (senza mandare comandi)
function resetManualUi() {
  clearTimeout(moveTimer);
  moveTarget = { x: 0, y: 0 };
  moveActive = false;
  zoomActive = false;
  focusActive = false;
  keys.clear();
  keyHoldTimers.forEach((tm) => clearTimeout(tm));
  keyHoldTimers.clear();
  if (dpadHold) { clearTimeout(dpadHold.timer); dpadHold.btn.classList.remove('pressed'); dpadHold = null; }
  $$('.hold.pressed').forEach((b) => b.classList.remove('pressed'));
}

$('#btnStopPage').addEventListener('click', () => stopAll());

function stopAll() {
  homeDisarm();
  resetManualUi();
  ptz.cmd('stop');
}

// Cerchio con 4 tasti. Un clic = un passo piccolo verificato, per centrare l'inquadratura; tenendo
// premuto (oltre 350 ms) la camera si muove. Lento = la velocità più bassa che la camera regge in modo
// regolare; Veloce = circa 4 volte tanto. A parte Lento / Veloce per lo zoom; sulla tastiera
// Maiusc = sempre lento. I valori vengono da shared/motion.js: regolazione a mano in Impostazioni ›
// Telecamera, altrimenti la taratura, altrimenti valori prudenti per le PTZ economiche.
const DIR_VEC = { up: [0, 1], down: [0, -1], left: [-1, 0], right: [1, 0] };
const HOLD_MS = 350;
let dpadHold = null; // { btn, dir, timer, moving }

const holdSpeed = (shift = false) => { const r = window.MOTION.resolveSpeeds(settings).move; return settings.moveFast && !shift ? r.fast : r.slow; };
const zoomSpeed = (shift = false) => { const r = window.MOTION.resolveSpeeds(settings).zoom; return settings.zoomFast && !shift ? r.fast : r.slow; };

// I comandi non devono scorrere. Se nella colonna non ci stanno: 1) il cerchio si rimpicciolisce
// (fino a 112 px); 2) la colonna scende accanto alle inquadrature; 3) i tasti si stringono.
let fitFrame = 0;
function fitControls() {
  cancelAnimationFrame(fitFrame);
  fitFrame = requestAnimationFrame(() => {
    const regia = $('#regia');
    const box = document.querySelector('.controls');
    const ring = $('#dpad');
    if (!regia || !box || !ring || !box.clientHeight) return;
    const over = () => box.scrollHeight - box.clientHeight;
    const shrink = (min) => {
      ring.style.removeProperty('--ring');
      if (over() <= 0) return true;
      const size = ring.getBoundingClientRect().width;
      ring.style.setProperty('--ring', `${Math.max(min, Math.floor(size - over()))}px`);
      return over() <= 0;
    };
    regia.classList.remove('ctl-tall');
    box.classList.remove('tight');
    if (shrink(112)) return;
    regia.classList.add('ctl-tall');
    if (shrink(112)) return;
    box.classList.add('tight');
    shrink(96);
  });
}
window.addEventListener('resize', fitControls);
if (window.ResizeObserver) new ResizeObserver(fitControls).observe(document.querySelector('.controls'));

function renderSpeeds() {
  segSet($('#moveSpeedSeg'), settings.moveFast ? 'fast' : 'slow');
  segSet($('#zoomSpeedSeg'), settings.zoomFast ? 'fast' : 'slow');
}
segBind($('#moveSpeedSeg'), (v) => {
  settings.moveFast = v === 'fast';
  ptz.saveSettings({ moveFast: settings.moveFast });
  // un movimento già in corso cambia subito velocità
  if (dpadHold && dpadHold.moving) {
    const [x, y] = DIR_VEC[dpadHold.dir];
    setMove(x * holdSpeed(), y * holdSpeed());
  }
});
segBind($('#zoomSpeedSeg'), (v) => {
  settings.zoomFast = v === 'fast';
  ptz.saveSettings({ zoomFast: settings.zoomFast });
});

function dpadRelease() {
  if (!dpadHold) return;
  clearTimeout(dpadHold.timer);
  dpadHold.btn.classList.remove('pressed');
  const was = dpadHold.moving;
  dpadHold = null;
  if (was) setMove(0, 0);
}

for (const b of $$('#dpad .wedge[data-dir]')) {
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    dpadRelease();
    b.setPointerCapture(e.pointerId);
    b.classList.add('pressed');
    const dir = b.dataset.dir;
    markManual();
    ptz.cmd('step', dir); // passo piccolo subito
    const hold = { btn: b, dir, moving: false, timer: null };
    hold.timer = setTimeout(() => {
      if (dpadHold !== hold) return;
      hold.moving = true;
      const [x, y] = DIR_VEC[dir];
      const sp = holdSpeed();
      setMove(x * sp, y * sp);
    }, HOLD_MS);
    dpadHold = hold;
  });
  const end = () => { if (dpadHold && dpadHold.btn === b) dpadRelease(); };
  b.addEventListener('pointerup', end);
  b.addEventListener('pointercancel', end);
  b.addEventListener('lostpointercapture', end);
}

let zoomActive = false;
let focusActive = false;

function setAfUi(on) {
  segSet($('#focusSeg'), on ? '1' : '0');
}
$$('#focusSeg button').forEach((b) => { b.dataset.v = b.dataset.af; });
segBind($('#focusSeg'), (v) => ptz.cmd('focusAuto', v === '1'));

for (const b of $$('.hold')) {
  const start = (e) => {
    e.preventDefault();
    b.setPointerCapture(e.pointerId);
    b.classList.add('pressed');
    markManual();
    if (b.dataset.zoom) {
      zoomActive = true;
      ptz.cmd('zoom', Number(b.dataset.zoom) * zoomSpeed());
    } else if (b.dataset.focus) {
      focusActive = true;
      setAfUi(false);
      ptz.cmd('focusAuto', false);
      ptz.cmd('focus', Number(b.dataset.focus) * 0.4);
    }
  };
  const end = () => {
    if (!b.classList.contains('pressed')) return;
    b.classList.remove('pressed');
    if (b.dataset.zoom) { zoomActive = false; ptz.cmd('zoom', 0); }
    if (b.dataset.focus) { focusActive = false; ptz.cmd('focus', 0); }
  };
  b.addEventListener('pointerdown', start);
  b.addEventListener('pointerup', end);
  b.addEventListener('pointercancel', end);
  b.addEventListener('lostpointercapture', end);
}

function goHome() {
  activeId = null;
  renderPresets();
  editorMoved();
  ptz.cmd('home');
}
$('#btnOnePush').addEventListener('click', () => ptz.cmd('onePush'));
// Home sotto STOP: parte solo tenendolo premuto mezzo secondo (in diretta un clic per sbaglio
// non deve spostare la camera). Tasti globali, pannello OBS, indirizzi web e Stream Deck restano immediati.
const HOME_HOLD_MS = 500;
let homeArm = null;
function homeDisarm() {
  if (!homeArm) return;
  clearTimeout(homeArm.timer);
  homeArm = null;
  $('#btnHome').classList.remove('arming');
}
function homeArmStart() {
  homeDisarm();
  const b = $('#btnHome');
  b.classList.remove('fired');
  void b.offsetWidth; // la barra riparte da zero
  b.classList.add('arming');
  const arm = {
    timer: setTimeout(() => {
      if (homeArm !== arm) return;
      homeArm = null;
      b.classList.remove('arming');
      b.classList.add('fired');
      setTimeout(() => b.classList.remove('fired'), 600);
      goHome();
    }, HOME_HOLD_MS),
  };
  homeArm = arm;
}
// rilasciato prima del tempo: niente movimento, solo il suggerimento
function homeArmEnd() {
  if (!homeArm) return;
  homeDisarm();
  toast(t('ctl.homeHint'), 'info', 3000);
}
{
  const b = $('#btnHome');
  b.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    b.setPointerCapture(e.pointerId);
    homeArmStart();
  });
  b.addEventListener('pointerup', homeArmEnd);
  b.addEventListener('pointercancel', homeDisarm);
  b.addEventListener('lostpointercapture', homeDisarm);
  b.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.repeat) return;
    e.preventDefault();
    homeArmStart();
  });
  b.addEventListener('keyup', (e) => { if (e.key === 'Enter') homeArmEnd(); });
  b.addEventListener('blur', homeDisarm);
}
$('#btnStop').addEventListener('click', () => stopAll());

// Tastiera. Ogni tasto premuto viene ricordato per codice fisico (e.code): così il
// rilascio ferma sempre il movimento, anche se nel frattempo è cambiato Maiusc.
const keys = new Map(); // e.code -> azione
const isTyping = () => {
  const a = document.activeElement;
  if (!a) return false;
  if (a.tagName === 'INPUT') return !['range', 'checkbox', 'radio', 'button'].includes(a.type);
  return a.tagName === 'SELECT' || a.tagName === 'TEXTAREA';
};
const held = (action) => [...keys.values()].includes(action);

// frecce della tastiera come quelle a schermo: un tocco = passo piccolo, tenute = movimento
const keyHoldTimers = new Map(); // e.code -> timer del movimento continuo
const ARROWS = ['left', 'right', 'up', 'down'];
const continuous = (action) => [...keys.entries()].some(([code, a]) => a === action && !keyHoldTimers.has(code));

function keyMove(shift) {
  const x = (continuous('right') ? 1 : 0) - (continuous('left') ? 1 : 0);
  const y = (continuous('up') ? 1 : 0) - (continuous('down') ? 1 : 0);
  if (!x && !y && !moveActive) return; // solo passi: niente stop che li accorcerebbe
  const sp = holdSpeed(shift);
  setMove(x * sp, y * sp);
}

function keyZoom(shift) {
  const z = (held('zoomIn') ? 1 : 0) - (held('zoomOut') ? 1 : 0);
  zoomActive = z !== 0;
  if (z) markManual();
  ptz.cmd('zoom', z * zoomSpeed(shift));
}

const CODE_ACTIONS = {
  ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down',
  PageUp: 'zoomIn', NumpadAdd: 'zoomIn', PageDown: 'zoomOut', NumpadSubtract: 'zoomOut',
};
const KEY_ACTIONS = { '+': 'zoomIn', '-': 'zoomOut' }; // tasti +/- della tastiera principale

// tasti assegnati che valgono solo con PTZ Hub in primo piano (quelli globali li prende il sistema)
function localAction(e) {
  const accel = window.KEYS.fromEvent(e);
  if (!accel || window.KEYS.isGlobal(accel, settings.globalPlainKeys)) return null;
  return window.KEYS.find(settings.shortcuts, accel, validActions());
}

function runLocalAction(action) {
  if (action === 'stop') { stopAll(); return; }
  // mentre si modifica un'inquadratura i richiami sposterebbero la posizione da salvare
  if (editor && /^(preset:|home$|next$|prev$)/.test(action)) return;
  if (action === 'home') { goHome(); return; }
  if (action.startsWith('preset:')) { recall(presets.find((p) => `preset:${p.id}` === action)); return; }
  if (/^(nudge|zoom):/.test(action)) markManual();
  ptz.run(action);
}

window.addEventListener('keydown', (e) => {
  if (anyDialogOpen() || pageOpen() || isTyping()) return;
  if (e.key === 'Escape' || e.code === 'Space') {
    e.preventDefault();
    stopAll();
    return;
  }
  // i tasti scelti da chi usa il programma vengono prima di quelli di serie (1–9 e 0)
  const mine = localAction(e);
  if (mine) {
    e.preventDefault();
    if (!e.repeat) runLocalAction(mine);
    return;
  }
  const action = CODE_ACTIONS[e.code] || (!e.ctrlKey && !e.altKey ? KEY_ACTIONS[e.key] : null);
  if (action) {
    e.preventDefault();
    if (e.repeat || keys.has(e.code)) return;
    keys.set(e.code, action);
    if (action.startsWith('zoom')) { keyZoom(e.shiftKey); return; }
    if (ARROWS.includes(action)) {
      markManual();
      ptz.cmd('step', action); // passo piccolo subito
      const code = e.code;
      const shift = e.shiftKey;
      keyHoldTimers.set(code, setTimeout(() => {
        keyHoldTimers.delete(code);
        if (keys.has(code)) keyMove(shift);
      }, HOLD_MS));
    }
    return;
  }
  if (!e.ctrlKey && !e.altKey && !e.metaKey && !e.repeat) {
    const digit = /^Digit(\d)$/.exec(e.code) || /^Numpad(\d)$/.exec(e.code);
    if (digit && !editor) {
      e.preventDefault();
      const idx = HOTKEYS.indexOf(digit[1]);
      if (presets[idx]) recall(presets[idx]);
    }
  }
});

window.addEventListener('keyup', (e) => {
  if (e.code === 'Space') e.preventDefault();
  const action = keys.get(e.code);
  if (!action) return;
  keys.delete(e.code);
  clearTimeout(keyHoldTimers.get(e.code));
  keyHoldTimers.delete(e.code);
  if (action.startsWith('zoom')) keyZoom(e.shiftKey); else keyMove(e.shiftKey);
});

// Se la finestra perde il fuoco durante un movimento manuale, si ferma la testa
// (non si interrompe il richiamo di un'inquadratura già avviato)
window.addEventListener('blur', () => {
  homeDisarm();
  stopCapture(); // i tasti globali erano sospesi
  if (moveActive || zoomActive || focusActive || keys.size) stopAll();
});

// Velocità
function bindSlider(id, key) {
  const input = $(`#${id}`);
  const out = $(`#${id}Val`);
  input.value = settings[key];
  out.textContent = `${Math.round(settings[key] * 100)}%`;
  let tm = null;
  input.addEventListener('input', () => {
    settings[key] = Number(input.value);
    out.textContent = `${Math.round(settings[key] * 100)}%`;
    clearTimeout(tm);
    tm = setTimeout(() => ptz.saveSettings({ [key]: settings[key] }), 400);
  });
}

// Tasti rapidi
$('#btnKeys').addEventListener('click', () => {
  renderMyKeys();
  $('#dlgKeys').showModal();
  if (document.activeElement) document.activeElement.blur();
});
$('#keysDone').addEventListener('click', () => $('#dlgKeys').close());
$('#keysToSettings').addEventListener('click', () => {
  $('#dlgKeys').close();
  openCommands();
});

// ---------------------------------------------------------------------------
// Anteprima

const canvas = $('#video');
const ctx = canvas.getContext('2d');
const wzCanvas = $('#wzCanvas');
const wzCtx = wzCanvas.getContext('2d');
const usbVideo = $('#usbVideo');
let lastFrame = null; // ImageBitmap o elemento video
let usbStream = null;
let usbRaf = null;
let previewState = { state: 'off', detail: '' };

function fitCanvas(cv) {
  const r = cv.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(r.width * dpr));
  const h = Math.max(1, Math.round(r.height * dpr));
  if (cv.width !== w || cv.height !== h) {
    cv.width = w;
    cv.height = h;
    if (lastFrame) draw(lastFrame);
  }
}
new ResizeObserver(() => fitCanvas(canvas)).observe($('#videoWrap'));
new ResizeObserver(() => fitCanvas(wzCanvas)).observe($('#wzPreview'));

function sourceSize(src) {
  return src instanceof HTMLVideoElement ? [src.videoWidth, src.videoHeight] : [src.width, src.height];
}

function drawOn(cv, g, src, withGrid) {
  const [sw, sh] = sourceSize(src);
  if (!sw || !sh || !cv.width || !cv.height) return;
  const W = cv.width;
  const H = cv.height;
  const s = Math.min(W / sw, H / sh);
  const dw = sw * s;
  const dh = sh * s;
  const dx = (W - dw) / 2;
  const dy = (H - dh) / 2;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = '#000000';
  g.fillRect(0, 0, W, H);
  if (settings.preview.rotate180) {
    g.translate(W, H);
    g.rotate(Math.PI);
  }
  g.drawImage(src, dx, dy, dw, dh);
  g.setTransform(1, 0, 0, 1, 0, 0);
  if (withGrid) {
    // linee dei terzi e mirino al centro: ognuna due volte (scura sotto, chiara sopra), così si
    // leggono sia su un fondo chiaro sia su uno scuro
    const dpr = window.devicePixelRatio || 1;
    const lines = (stroke, width) => {
      g.strokeStyle = stroke;
      g.lineWidth = width;
      g.beginPath();
      for (let i = 1; i < 3; i++) {
        g.moveTo(dx + (dw * i) / 3, dy); g.lineTo(dx + (dw * i) / 3, dy + dh);
        g.moveTo(dx, dy + (dh * i) / 3); g.lineTo(dx + dw, dy + (dh * i) / 3);
      }
      if (!document.body.classList.contains('editing')) {
        // nell'editor il mirino centrale è già disegnato sopra l'anteprima
        const cx = dx + dw / 2;
        const cy = dy + dh / 2;
        const k = 14 * dpr;
        const gap = 4 * dpr;
        g.moveTo(cx - k, cy); g.lineTo(cx - gap, cy);
        g.moveTo(cx + gap, cy); g.lineTo(cx + k, cy);
        g.moveTo(cx, cy - k); g.lineTo(cx, cy - gap);
        g.moveTo(cx, cy + gap); g.lineTo(cx, cy + k);
      }
      g.stroke();
    };
    lines('rgba(0,0,0,0.35)', Math.max(2, 2.5 * dpr));
    lines('rgba(255,255,255,0.8)', Math.max(1, dpr));
  }
}

// griglia: quella delle impostazioni in Regia; nell'editor accesa da sola (spegnibile col tasto)
const gridOn = () => (editor ? editorGrid : !!settings.preview.grid);

function draw(src) {
  drawOn(canvas, ctx, src, gridOn());
  if (wz.step === 2 && document.body.classList.contains('wizard-open')) drawOn(wzCanvas, wzCtx, src, false);
}

function setPreviewMsg(title, sub = '', cls = '') {
  const el = $('#previewMsg');
  el.classList.toggle('hidden', !title);
  el.classList.toggle('connecting', cls === 'connecting');
  $('#previewTitle').textContent = title || '';
  $('#previewSub').textContent = sub || '';
}

const camOffline = () => camConfigured(settings.camera) && !$('#offlineBanner').hidden;

function renderPreviewState() {
  if (!settings) return;
  const src = settings.preview.source;
  const live = previewState.state === 'live';
  $('#liveBadge').classList.toggle('on', live);
  $('#videoWrap').classList.toggle('live', live);
  canvas.classList.toggle('off', !live);
  if (src === 'none') setPreviewMsg(t('preview.off'), t('preview.offSub'));
  else if (live) setPreviewMsg('');
  else if (src === 'rtsp' && !settings.preview.rtspUrl) setPreviewMsg(t('preview.notConfigured'), t('preview.needUrl'));
  else if (camOffline()) setPreviewMsg(t('preview.noSignal'), t('preview.noSignalSub'));
  else if (previewState.state === 'paused') setPreviewMsg(t('preview.yielded', { apps: previewState.detail }), t('preview.yieldedSub'));
  else if (previewState.state === 'connecting') setPreviewMsg(t('preview.connecting'), '', 'connecting');
  else if (previewState.state === 'error') setPreviewMsg(t('preview.noSignal'), t('preview.error', { detail: previewState.detail }));
  else setPreviewMsg(t('preview.noSignal'));
  renderVideoBadge();
  renderWzVideo();
  renderPvTools();
}

function renderVideoBadge() {
  const b = $('#sVideoBadge');
  const src = settings.preview.source;
  let cls = 'off';
  let txt = t('pv.badgeOff');
  if (src !== 'none') {
    if (previewState.state === 'paused') { cls = 'wait'; txt = t('pv.badgePaused'); } else if (previewState.state === 'live') { cls = 'ok'; txt = t('pv.badgeLive'); } else if (previewState.state === 'connecting') { cls = 'wait'; txt = t('pv.badgeWait'); } else if (previewState.state === 'error') { cls = 'bad'; txt = t('pv.badgeBad'); } else { txt = t('pv.badgeIdle'); }
  }
  b.className = `state-badge ${cls}`;
  b.textContent = txt;
}

ptz.onFrame(async (buf) => {
  try {
    const bmp = await createImageBitmap(new Blob([buf], { type: 'image/jpeg' }));
    const first = !lastFrame;
    if (lastFrame && lastFrame.close) lastFrame.close();
    lastFrame = bmp;
    draw(bmp);
    if (first) renderPvTools(); // primo fotogramma: griglia e «Centra» disponibili
  } catch (_) {
    // fotogramma corrotto: si salta
  } finally {
    ptz.ackFrame();
  }
});

ptz.onPreviewStatus((s) => {
  if (settings.preview.source !== 'rtsp') return;
  previewState = s;
  renderPreviewState();
});

// Windows: OBS, Zoom e simili hanno la precedenza sulla camera USB. Se sono aperti l'anteprima
// si mette in pausa (la camera resta a loro, i comandi funzionano lo stesso) e torna da sola
// quando la camera si libera; se la camera è occupata si riprova ogni pochi secondi.
let camApps = [];
let usbRetryTimer = null;
const usbYield = () => info.platform === 'win32' && camApps.length > 0;

function scheduleUsbRetry() {
  clearTimeout(usbRetryTimer);
  usbRetryTimer = setTimeout(() => {
    if (settings.preview.source === 'usb' && view.mode === 'full' && !usbStream) applyPreviewSource();
  }, 4000);
}

async function startUsb() {
  stopUsb();
  clearTimeout(usbRetryTimer);
  try {
    const constraints = { video: settings.preview.usbDeviceId ? { deviceId: { exact: settings.preview.usbDeviceId } } : true, audio: false };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    // nel frattempo si è aperto OBS (o l'anteprima non serve più): la camera si lascia subito
    if (usbYield() || settings.preview.source !== 'usb' || view.mode !== 'full') {
      stream.getTracks().forEach((tr) => tr.stop());
      applyPreviewSource();
      return;
    }
    usbStream = stream;
    // camera staccata o presa da un altro programma: si riprova da soli
    stream.getVideoTracks().forEach((tr) => { tr.onended = () => { if (usbStream === stream) { stopUsb(); previewState = { state: 'error', detail: t('preview.usbBusy') }; renderPreviewState(); scheduleUsbRetry(); } }; });
    usbVideo.srcObject = usbStream;
    await usbVideo.play();
    previewState = { state: 'live', detail: '' };
    renderPreviewState();
    const loop = () => {
      if (!usbStream) return;
      if (lastFrame !== usbVideo) { lastFrame = usbVideo; renderPvTools(); }
      draw(usbVideo);
      usbRaf = requestAnimationFrame(loop);
    };
    loop();
  } catch (e) {
    const busy = ['NotReadableError', 'TrackStartError', 'AbortError'].includes(e && e.name);
    previewState = { state: 'error', detail: busy ? t('preview.usbBusy') : t('preview.usbError', { detail: e.message }) };
    renderPreviewState();
    scheduleUsbRetry();
  }
}

function stopUsb() {
  cancelAnimationFrame(usbRaf);
  if (usbStream) usbStream.getTracks().forEach((tr) => tr.stop());
  usbStream = null;
  usbVideo.srcObject = null;
}

function applyPreviewSource() {
  // nelle viste ridotte l'anteprima non si vede: anche la camera USB si ferma
  if (settings.preview.source === 'usb' && view.mode === 'full') {
    if (usbYield()) {
      // la camera è di OBS, Zoom…: niente anteprima finché non la lasciano
      stopUsb();
      clearTimeout(usbRetryTimer);
      if (lastFrame instanceof HTMLVideoElement) lastFrame = null;
      previewState = { state: 'paused', detail: camApps.join(', ') };
      renderPreviewState();
      return;
    }
    if (!usbStream) startUsb();
  } else {
    stopUsb();
    if (lastFrame instanceof HTMLVideoElement) lastFrame = null;
    if (settings.preview.source !== 'rtsp') previewState = { state: 'off', detail: '' };
    renderPreviewState();
  }
}

// ---------------------------------------------------------------------------
// Griglia e «Centra con un clic» (conti in src/shared/center.js)

let editorGrid = true; // nell'editor la griglia parte accesa
let centerMode = false; // in Regia mai acceso all'avvio: un clic sull'anteprima non deve muovere la camera
let centering = false;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function previewLive() { return previewState.state === 'live' && !!lastFrame; }

function renderPvTools() {
  if (!settings) return;
  const live = previewLive();
  const camOk = camConfigured(settings.camera) && camState.state === 'connected';
  const bGrid = $('#btnGrid');
  const bCenter = $('#btnCenter');
  bGrid.hidden = !live;
  bGrid.classList.toggle('on', gridOn());
  bCenter.hidden = !live || !camConfigured(settings.camera);
  bCenter.disabled = !camOk || centering;
  bCenter.classList.toggle('on', centerMode && camOk);
  bCenter.title = camOk ? t('ctr.centerTitle') : t('ctr.noCamera');
  let note = '';
  if (!live) note = settings.preview.source === 'none' && !editor ? '' : t('ctr.noPreview');
  else if (centering) note = t('ctr.working');
  else if (centerMode && camOk) note = t('ctr.hint');
  $('#pvNote').textContent = note;
  $('#videoWrap').classList.toggle('center-on', live && centerMode && camOk && !centering);
  $('#videoWrap').classList.toggle('centering', centering);
}

$('#btnGrid').addEventListener('click', () => {
  if (editor) editorGrid = !editorGrid;
  else {
    settings.preview.grid = !settings.preview.grid;
    ptz.saveSettings({ preview: { grid: settings.preview.grid } });
    if ($('#sGrid')) $('#sGrid').checked = settings.preview.grid;
  }
  if (lastFrame) draw(lastFrame);
  renderPvTools();
});
$('#btnCenter').addEventListener('click', () => {
  centerMode = !centerMode;
  renderPvTools();
});

// immagine in grigio, piccola, nelle coordinate del video vero (senza rotazione)
const GRAY_W = 160;
let grayCanvas = null;
function grayOf(src) {
  const [sw, sh] = sourceSize(src);
  if (!sw || !sh) return null;
  const w = GRAY_W;
  const h = Math.max(24, Math.round((GRAY_W * sh) / sw));
  if (!grayCanvas) grayCanvas = document.createElement('canvas');
  grayCanvas.width = w;
  grayCanvas.height = h;
  const g = grayCanvas.getContext('2d', { willReadFrequently: true });
  try { g.drawImage(src, 0, 0, w, h); } catch (_) { return null; } // fotogramma già chiuso
  const d = g.getImageData(0, 0, w, h).data;
  const data = new Float32Array(w * h);
  for (let i = 0; i < data.length; i++) data[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  return { w, h, data };
}

// aspetta che l'immagine si fermi dopo lo spostamento (l'anteprima di rete arriva in ritardo)
async function waitSettled(before) {
  const t0 = performance.now();
  const minWait = settings.preview.source === 'rtsp' ? 900 : 350;
  let prev = null;
  let cur = null;
  let changed = false;
  let still = 0;
  while (performance.now() - t0 < 4000) {
    // eslint-disable-next-line no-await-in-loop
    await pause(150);
    if (!previewLive()) return null;
    cur = grayOf(lastFrame);
    if (!cur) continue;
    if (!changed && CENTER.meanDiff(cur, before) > 3) changed = true;
    still = prev && CENTER.meanDiff(cur, prev) < 1.5 ? still + 1 : 0;
    prev = cur;
    const el = performance.now() - t0;
    if (el > minWait && still >= 2 && (changed || el > 2000)) return cur;
  }
  return cur;
}

// Un clic sull'anteprima: il punto va al centro. Primo passo con la stima del campo visivo, poi
// si ritrova il punto nell'immagine nuova, si misura lo spostamento vero (taratura ricordata per
// camera e zoom) e si corregge il resto, al massimo 3 passi.
async function centerAt(clientX, clientY) {
  const src = lastFrame;
  if (!src || !previewLive()) { toast(t('ctr.noPreview'), 'warn'); return; }
  const [sw, sh] = sourceSize(src);
  const r = canvas.getBoundingClientRect();
  const pt = CENTER.toSource(clientX - r.left, clientY - r.top, r.width, r.height, sw, sh, !!settings.preview.rotate180);
  if (!pt) return; // clic sulle bande nere
  stopManualOnly();
  markManual();
  centering = true;
  renderPvTools();
  let { u, v } = pt;
  let img = grayOf(src);
  const tpl = img ? CENTER.patchAt(img, u, v, 10) : null;
  let lost = false;
  try {
    for (let i = 0; i < 3; i++) {
      const ox = u - 0.5;
      const oy = v - 0.5;
      if (Math.abs(ox) < 0.015 && Math.abs(oy) < 0.02) break; // già al centro
      // eslint-disable-next-line no-await-in-loop
      const res = await ptz.centerStep(ox, oy, sw / sh);
      if (!res || !res.moved) break;
      if (!tpl) { lost = true; break; }
      // eslint-disable-next-line no-await-in-loop
      const after = await waitSettled(img);
      const m = after && CENTER.findPatch(after, tpl);
      if (!m || m.score < 0.6) { lost = true; break; }
      const pan = CENTER.learnFactor(res.fPan, ox, m.u - u);
      const tilt = CENTER.learnFactor(res.fTilt, oy, m.v - v);
      if (pan != null || tilt != null) ptz.centerLearn({ bucket: res.bucket, pan, tilt });
      u = m.u;
      v = m.v;
      img = after;
    }
    if (lost) toast(t('ctr.lost'), 'info', 4500);
  } catch (e) {
    toast(t('ctr.error', { error: errMsg(e) }), 'err', 6000);
  } finally {
    centering = false;
    if (!editor) centerMode = false; // in Regia un clic alla volta
    renderPvTools();
  }
}

canvas.addEventListener('click', (e) => {
  if (!centerMode || centering || !previewLive()) return;
  if (camState.state !== 'connected') return;
  centerAt(e.clientX, e.clientY);
});

// Miniature aggiornate con l'uso: quando la camera è arrivata su un'inquadratura e nessuno la sposta
// a mano, la miniatura prende il fotogramma dell'anteprima (dopo 3 s, poi ogni 20 s finché resta attiva).
let thumbWatch = null; // { id, manual, timer }
let thumbSaveTimer = null;

function stopThumbWatch() {
  if (thumbWatch) clearTimeout(thumbWatch.timer);
  thumbWatch = null;
}

function watchThumb(id) {
  stopThumbWatch();
  thumbWatch = { id, manual: false, timer: setTimeout(tickThumb, 3000) };
}

// un comando manuale: l'immagine non è più quella dell'inquadratura salvata
function markManual() {
  if (thumbWatch) thumbWatch.manual = true;
  editorMoved();
}

// nell'editor di un'inquadratura esistente la camera resta ferma finché non la si muove:
// da quel momento «Salva nome e posizione» salva l'inquadratura com'è ora
function editorMoved() {
  if (!editor || editor.mode !== 'edit' || editor.moved) return;
  editor.moved = true;
  renderEditor();
}

function tickThumb() {
  const w = thumbWatch;
  if (!w) return;
  const p = presets.find((x) => x.id === w.id);
  if (!p || activeId !== w.id || w.manual || editor) { stopThumbWatch(); return; }
  const th = captureThumb();
  if (th && th !== p.thumb) {
    p.thumb = th;
    if (!editor) renderPresets();
    clearTimeout(thumbSaveTimer);
    thumbSaveTimer = setTimeout(() => persist(), 1500);
  }
  w.timer = setTimeout(tickThumb, 20000);
}

function captureThumb() {
  if (!lastFrame || previewState.state !== 'live') return null; // niente fotogrammi vecchi
  const [sw, sh] = sourceSize(lastFrame);
  if (!sw || !sh) return null;
  const c = document.createElement('canvas');
  c.width = 320;
  c.height = 180;
  const g = c.getContext('2d');
  g.fillStyle = '#000';
  g.fillRect(0, 0, 320, 180);
  const s = Math.max(320 / sw, 180 / sh);
  if (settings.preview.rotate180) { g.translate(320, 180); g.rotate(Math.PI); }
  g.drawImage(lastFrame, (320 - sw * s) / 2, (180 - sh * s) / 2, sw * s, sh * s);
  return c.toDataURL('image/jpeg', 0.72);
}

// ---------------------------------------------------------------------------
// Inquadrature

function persist() {
  return ptz.savePresets(presets).catch((e) => toast(t('presets.saveFailed', { error: errMsg(e) }), 'err'));
}

function renderActiveBadge() {
  const i = presets.findIndex((p) => p.id === activeId);
  const b = $('#activeBadge');
  b.classList.toggle('on', i >= 0);
  b.textContent = i >= 0 ? `${presetNum(i)} · ${presets[i].name}` : '';
}

function renderPresets() {
  const grid = $('#presetGrid');
  grid.innerHTML = '';
  renderActiveBadge();
  renderCompactList();
  if (!presets.length) {
    grid.innerHTML = `<div class="empty-state">
      <span class="thumb placeholder es-icon"><span class="ph-glyph">${ICONS.camera}</span><span class="num-big">1</span></span>
      <div class="es-text"><b>${esc(t('presets.emptyTitle'))}</b><span>${esc(t('presets.emptyText'))}</span></div>
      <div class="es-action"><button class="btn-primary" id="btnFirstPreset">${esc(t('presets.emptyAction'))}</button>
      <small>${esc(t('presets.emptyHint'))}</small></div></div>`;
    $('#btnFirstPreset').addEventListener('click', () => openEditor());
    return;
  }
  presets.forEach((p, i) => {
    const b = document.createElement('button');
    b.className = `preset${p.id === activeId ? ' active' : ''}${p.id === recallingId ? ' busy' : ''}`;
    b.dataset.id = p.id;
    const own = window.KEYS.list(settings.shortcuts, `preset:${p.id}`).map(keyLabel);
    const all = [...(digitFree(i) ? [HOTKEYS[i]] : []), ...own];
    b.title = all.length ? t('presets.withKey', { text: p.name, key: all.join(' · ') }) : p.name;
    b.innerHTML = `<span class="tw">${thumbHtml(p, i)}`
      + `<span class="onair">${esc(t('presets.onAir'))}</span><span class="arriving">${esc(t('presets.arriving'))}</span>`
      + `${p.slot != null ? `<span class="slot-tag">${esc(t('presets.slot', { n: p.slot }))}</span>` : ''}</span>`
      + `<span class="meta"><span class="name">${esc(p.name)}</span>${own.length ? `<kbd class="p-key">${esc(own[0])}</kbd>` : ''}`
      + `<span class="edit" role="button" title="${esc(t('presets.edit'))}" aria-label="${esc(t('presets.edit'))}">${ICONS.pencil}</span></span>`;
    b.addEventListener('click', (e) => {
      if (e.target.closest('.edit')) { openEditor(p.id); return; }
      recall(p);
    });
    b.addEventListener('contextmenu', (e) => { e.preventDefault(); openEditor(p.id); });
    // trascinando una miniatura si cambia l'ordine (e quindi il tasto 1–9, 0)
    b.draggable = !editor;
    b.addEventListener('dragstart', (e) => {
      dragPresetId = p.id;
      b.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', p.id);
    });
    b.addEventListener('dragend', () => {
      dragPresetId = null;
      $$('#presetGrid .preset').forEach((x) => x.classList.remove('dragging', 'drop-target'));
    });
    b.addEventListener('dragover', (e) => {
      if (!dragPresetId || dragPresetId === p.id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      b.classList.add('drop-target');
    });
    b.addEventListener('dragleave', () => b.classList.remove('drop-target'));
    b.addEventListener('drop', (e) => {
      e.preventDefault();
      b.classList.remove('drop-target');
      const from = presets.findIndex((x) => x.id === dragPresetId);
      const to = presets.findIndex((x) => x.id === p.id);
      dragPresetId = null;
      if (from < 0 || to < 0 || from === to) return;
      const [moved] = presets.splice(from, 1);
      presets.splice(to, 0, moved);
      persist();
      renderPresets();
    });
    grid.appendChild(b);
  });
}
let dragPresetId = null;

const keyLabel = (accel) => window.KEYS.label(accel, { mac: info.platform === 'darwin', lang: window.I18N.getLang() });
// il tasto di serie 1–9 e 0 vale se non è stato assegnato a qualcos'altro
const digitFree = (i) => i < 10 && !window.KEYS.find(settings.shortcuts, HOTKEYS[i], validActions());

function renderCompactList() {
  const box = $('#compactList');
  if (!presets.length) {
    box.innerHTML = `<div class="p-empty">${esc(t('presets.emptyShort'))}</div>`;
    return;
  }
  box.innerHTML = presets.map((p, i) => `<button class="p-row${p.id === activeId ? ' active' : ''}${p.id === recallingId ? ' busy' : ''}" data-id="${esc(p.id)}" title="${esc(p.name)}">`
    + `${thumbHtml(p, i, { big: false })}<span class="p-name">${esc(p.name)}</span></button>`).join('');
}
$('#compactList').addEventListener('click', (e) => {
  const row = e.target.closest('.p-row');
  if (!row) return;
  const p = presets.find((x) => x.id === row.dataset.id);
  if (p) recall(p);
});

// il richiamo passa dal centro operativo del programma, come quelli da OBS e Stream Deck
async function recall(p, opts) {
  if (!p) return;
  stopManualOnly();
  recallingId = p.id;
  if (!editor) renderPresets();
  try {
    const r = await ptz.recallPreset(p.id, settings.recallSpeed, opts);
    if (!r || !r.id) return; // superato da STOP o da un altro comando
    activeId = p.id;
    if (!editor) watchThumb(p.id);
    else editorMoved();
    if (p.pos && p.pos.focusAuto !== undefined) setAfUi(p.pos.focusAuto !== false);
  } catch (e) {
    toast(t('presets.recallError', { name: p.name, error: errMsg(e) }), 'err');
  } finally {
    if (recallingId === p.id) recallingId = null;
    if (!editor) renderPresets();
  }
}

// ferma solo i comandi manuali in corso, prima di un richiamo
function stopManualOnly() {
  // si "staccano" frecce, pulsanti e tasti tenuti premuti: al loro rilascio
  // non deve partire uno stop che interromperebbe il richiamo
  if (dpadHold) { clearTimeout(dpadHold.timer); dpadHold.btn.classList.remove('pressed'); dpadHold = null; }
  $$('.hold.pressed').forEach((btn) => btn.classList.remove('pressed'));
  keys.clear();
  keyHoldTimers.forEach((tm) => clearTimeout(tm));
  keyHoldTimers.clear();
  if (moveActive) setMove(0, 0);
  if (zoomActive) { zoomActive = false; ptz.cmd('zoom', 0); }
  if (focusActive) { focusActive = false; ptz.cmd('focus', 0); }
}

function usedSlots() {
  return new Set(presets.filter((p) => p.slot != null).map((p) => p.slot));
}

function nextFreeSlot(from = settings.slotBase | 0) {
  const used = usedSlots();
  for (let n = Math.max(0, from); n <= 254; n++) {
    if (n >= 90 && n <= 99) continue; // memorie spesso riservate a funzioni speciali (menu, ecc.)
    if (!used.has(n)) return n;
  }
  throw new Error(t('presets.noFreeSlot'));
}

async function captureCurrent(existingSlot = null) {
  if (settings.presetMode === 'slot') {
    const slot = existingSlot != null ? existingSlot : nextFreeSlot();
    await ptz.saveSlot(slot);
    return { pos: null, slot };
  }
  const pos = await ptz.getPosition();
  if (pos && pos.unsupported) {
    // la camera si muove ma non dice dove si trova: si usa una sua memoria interna, che è esatta
    // (sotto 64: Sony e altre non hanno memorie più alte)
    const slot = existingSlot != null ? existingSlot : nextFreeSlot(settings.slotBase > 63 ? 10 : settings.slotBase);
    await ptz.saveSlot(slot);
    toast(t('presets.slotFallback', { n: slot }), 'warn', 8000);
    return { pos: null, slot };
  }
  return { pos, slot: null };
}

function explainCaptureError(e) {
  const m = errMsg(e);
  if (/nessuna risposta|posizione|non comunica|inattesa|no reply|position|unexpected/i.test(m)) {
    return t('presets.captureHint', { error: m });
  }
  return m;
}

// ---------------------------------------------------------------------------
// Editor delle inquadrature: la Regia diventa "modifica", con l'anteprima incorniciata di blu.
// Si posiziona la testa e con «Salva» si memorizzano le coordinate (pan, tilt, zoom, fuoco)
// lette dalla camera, più una miniatura.

let editor = null; // { mode: 'new' | 'edit', id }

// tasti dell'inquadratura che si sta modificando. Di una nuova si salvano insieme all'inquadratura
const editorAction = () => `preset:${editor.id || editor.newId}`;
const keysOf = (action) => (editor && !editor.id && action === editorAction() ? editor.keys : window.KEYS.list(settings.shortcuts, action));

function renderEditorKeys() {
  const box = $('#edKeys');
  box.innerHTML = '';
  if (editor) box.appendChild(keyCell(editorAction()));
}

function editorPreset() {
  return editor && editor.id ? presets.find((x) => x.id === editor.id) : null;
}

function renderEditor() {
  const p = editorPreset();
  const idx = p ? presets.indexOf(p) : -1;
  $('#edTitle').textContent = p ? t('ed.editTitle', { name: p.name }) : t('ed.new');
  const moved = !!(p && editor && editor.moved);
  // finché la camera non si muove si salva solo il nome: la posizione salvata resta com'è
  $('#edSave').textContent = p ? t(moved ? 'ed.saveChanges' : 'ed.saveEdit') : t('ed.save');
  $('#edSave').title = p && !moved ? t('ed.saveEditTitle') : '';
  $('#edExisting').style.display = p ? '' : 'none';
  // il secondo tasto fa l'altra scelta: dopo il telecomando (che PTZ Hub non vede) si può
  // salvare la posizione anche senza aver mosso la camera da qui
  $('#edSaveName').style.display = p ? '' : 'none';
  $('#edSaveName').textContent = t(moved ? 'ed.saveName' : 'ed.savePosToo');
  $('#edSaveName').title = t(moved ? 'ed.saveNameTitle' : 'ed.savePosTooTitle');
  $('#edLeft').disabled = idx <= 0;
  $('#edRight').disabled = idx < 0 || idx >= presets.length - 1;
  const keyIdx = p ? idx : presets.length;
  $('#edKey').textContent = keyIdx >= 0 && digitFree(keyIdx) ? t('presets.key', { key: HOTKEYS[keyIdx] }) : '';
  renderEditorKeys();
  $('#edHint').textContent = p ? t(moved ? 'ed.hintMoved' : 'ed.hintEdit') : t('ed.hintNew');
  $('#editNote').textContent = settings.presetMode === 'slot' ? t('ed.noteSlot') : t('ed.noteApp');
}

async function openEditor(id = null) {
  if (editor) return;
  const p = id ? presets.find((x) => x.id === id) : null;
  if (id && !p) return;
  stopManualOnly();
  if (view.mode !== 'full') applyView(await ptz.setView('full'));
  editor = { mode: p ? 'edit' : 'new', id: p ? p.id : null, moved: false, newId: p ? null : uid(), keys: [] };
  document.body.classList.add('editing');
  editorGrid = true;
  centerMode = true; // nell'editor un clic sull'anteprima centra quel punto
  renderPvTools();
  $('#edName').value = p ? p.name : t('presets.defaultName', { n: presets.length + 1 });
  renderEditor();
  renderCamStatus();
  if (lastFrame) draw(lastFrame);
  if (document.activeElement) document.activeElement.blur(); // le frecce muovono la camera
  if (camState.state !== 'connected') toast(t('ed.notConnected'), 'warn', 6000);
  // da qui i richiami esterni (OBS, Stream Deck, tasti) restano in attesa;
  // il richiamo dell'editor stesso passa comunque.
  // Aprendo un'inquadratura la camera NON si muove: si può cambiare nome, ordine o eliminarla
  // senza toccare la diretta; «Porta la camera qui» la sposta per ritoccarla.
  ptz.setEditing(true);
}

async function editorGoto() {
  const p = editorPreset();
  if (!p) return;
  await recall(p, { editor: true });
  if (!editor) ptz.setEditing(false); // editor chiuso mentre la camera arrivava
}

async function closeEditor() {
  if (!editor) return;
  stopCapture();
  editor = null;
  ptz.setEditing(false);
  document.body.classList.remove('editing');
  centerMode = false;
  renderPvTools();
  renderCamStatus();
  renderPresets();
  if (lastFrame) draw(lastFrame);
}

async function saveEditor(withPosition = false) {
  if (!editor) return;
  const btn = $('#edSave');
  const existing = editorPreset();
  // la camera non si è mossa: si salva solo il nome (la posizione salvata resta com'è)
  if (existing && !editor.moved && !withPosition) { await saveNameOnly(); return; }
  btn.disabled = true;
  let captured;
  try {
    captured = await captureCurrent(existing ? existing.slot : null);
  } catch (e) {
    toast(explainCaptureError(e), 'err', 7000);
    btn.disabled = false;
    return;
  }
  btn.disabled = false;
  const thumb = captureThumb();
  const now = new Date().toISOString();
  const name = $('#edName').value.trim() || (existing ? existing.name : t('presets.defaultName', { n: presets.length + 1 }));
  let p = existing;
  if (p) {
    Object.assign(p, {
      name, pos: captured.pos, slot: captured.slot, protocol: settings.camera.protocol, updatedAt: now,
    });
    if (thumb) p.thumb = thumb;
  } else {
    p = {
      id: editor.newId, name, protocol: settings.camera.protocol, pos: captured.pos, slot: captured.slot, thumb, createdAt: now, updatedAt: now,
    };
    presets.push(p);
  }
  activeId = p.id;
  const newKeys = existing ? [] : editor.keys;
  await persist();
  if (newKeys.length) {
    editor.id = p.id; // da qui i tasti si leggono dalle impostazioni
    await saveShortcut(`preset:${p.id}`, newKeys, { quiet: true });
  }
  ptz.setActive(p.id); // la camera è su questa inquadratura: lo sanno anche OBS e successiva/precedente
  const idx = presets.indexOf(p);
  const msg = t(existing ? 'presets.updated' : 'presets.saved', { name: p.name });
  toast(digitFree(idx) ? t('presets.withKey', { text: msg, key: HOTKEYS[idx] }) : msg, 'ok');
  await closeEditor();
}

// solo il nome (anche con la camera spenta): posizione, zoom e fuoco salvati non cambiano
async function saveNameOnly() {
  const p = editorPreset();
  if (!p) return;
  const name = $('#edName').value.trim();
  if (name && name !== p.name) {
    p.name = name;
    p.updatedAt = new Date().toISOString();
    await persist();
    toast(t('presets.renamed', { name }), 'ok');
  }
  await closeEditor();
}

function moveEdited(delta) {
  const p = editorPreset();
  if (!p) return;
  const idx = presets.indexOf(p);
  const to = idx + delta;
  if (to < 0 || to >= presets.length) return;
  presets.splice(idx, 1);
  presets.splice(to, 0, p);
  persist();
  renderEditor();
}

$('#btnSavePreset').addEventListener('click', () => openEditor());
$('#edSave').addEventListener('click', () => saveEditor());
$('#edCancel').addEventListener('click', () => closeEditor());
$('#edSaveName').addEventListener('click', () => (editor && editor.moved ? saveNameOnly() : saveEditor(true)));
$('#edGoto').addEventListener('click', editorGoto);
$('#edLeft').addEventListener('click', () => moveEdited(-1));
$('#edRight').addEventListener('click', () => moveEdited(1));
$('#edName').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); saveEditor(); }
  if (e.key === 'Escape') { e.preventDefault(); e.target.blur(); }
});
$('#edDelete').addEventListener('click', async () => {
  const p = editorPreset();
  if (!p) return;
  const ok = await confirmDlg({
    icon: 'delete', title: t('presets.deleteTitle', { name: p.name }), text: t('presets.deleteText'), ok: t('common.delete'), danger: true,
  });
  if (!ok || !editorPreset()) return;
  presets = presets.filter((x) => x.id !== p.id);
  if (activeId === p.id) activeId = null;
  await persist();
  await closeEditor();
  toast(t('presets.deleted', { name: p.name }), 'ok');
});

// ---------------------------------------------------------------------------
// Viste: completa, compatta (colonna sul bordo), laterale (linguetta sul bordo)

function applyView(v) {
  if (!v) return;
  const prevMode = view.mode;
  view = v;
  settings.alwaysOnTop = !!v.alwaysOnTop;
  document.body.classList.toggle('compact', v.mode === 'compact');
  $$('#viewSeg button').forEach((b) => b.classList.toggle('on', b.dataset.view === v.mode));
  $$('#sideSeg button').forEach((b) => b.classList.toggle('on', b.dataset.side === v.side));
  for (const id of ['#btnPin', '#cPin']) $(id).setAttribute('aria-pressed', v.alwaysOnTop ? 'true' : 'false');
  const other = v.side === 'left' ? 'right' : 'left';
  const swapTitle = t(other === 'left' ? 'v.toLeft' : 'v.toRight');
  $('#cSwap').title = swapTitle;
  $('#cSwap').setAttribute('aria-label', swapTitle);
  // in Compatta la finestra resta sempre in primo piano: la puntina è accesa e bloccata
  const cPinOn = v.mode === 'compact' || v.alwaysOnTop;
  $('#cPin').setAttribute('aria-pressed', cPinOn ? 'true' : 'false');
  $('#cPin').disabled = v.mode === 'compact';
  if (prevMode !== v.mode) {
    if (v.mode !== 'full') stopManualOnly(); // manda lo stop se un movimento manuale era in corso
    applyPreviewSource();
    if (v.mode === 'full' && wnPending) setTimeout(maybeShowWhatsNew, 400);
  }
}

async function setViewMode(mode) {
  if (editor && mode !== 'full') return;
  // un tasto o una freccia tenuti premuti non devono lasciare la camera in movimento
  // quando la finestra cambia o sparisce (vista Laterale)
  if (mode !== 'full') stopManualOnly();
  applyView(await ptz.setView(mode));
}

$('#viewSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-view]');
  if (b) setViewMode(b.dataset.view);
});
$('#sideSeg').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-side]');
  if (b) applyView(await ptz.setSide(b.dataset.side));
});
const togglePin = async () => applyView(await ptz.setOnTop(!view.alwaysOnTop));
$('#btnPin').addEventListener('click', togglePin);
$('#cPin').addEventListener('click', togglePin);
$('#cSwap').addEventListener('click', async () => applyView(await ptz.setSide(view.side === 'left' ? 'right' : 'left')));
$('#cFull').addEventListener('click', () => setViewMode('full'));
$('#cOpen').addEventListener('click', () => setViewMode('full'));

// ---------------------------------------------------------------------------
// Rilevamento della camera (impostazioni e primo avvio)

// sceglie il protocollo dai risultati: prima chi legge la posizione
function analyzeDetection(r) {
  const order = ['udp', 'tcp', 'sony'];
  const proto = { udp: 'visca-udp', tcp: 'visca-tcp', sony: 'visca-sony' };
  const visca = order.map((m) => r.visca.find((v) => v.mode === m)).filter(Boolean);
  const best = visca.find((v) => v.ok && v.position);
  const anyVisca = visca.find((v) => v.ok);
  let chosen = null;
  let needSlot = false;
  if (best) chosen = { protocol: proto[best.mode], port: best.port };
  else if (r.onvif.ok && r.onvif.ptz && r.onvif.position) chosen = { protocol: 'onvif', port: r.onvif.port };
  else if (anyVisca) { chosen = { protocol: proto[anyVisca.mode], port: anyVisca.port }; needSlot = true; }
  else if (r.onvif.ok && r.onvif.ptz) { chosen = { protocol: 'onvif', port: r.onvif.port }; needSlot = true; }
  const onvifAuth = !!(!chosen && r.onvif.ok && r.onvif.error && (r.onvif.authNeeded || /author|autoriz|401|password|credential/i.test(r.onvif.error)));
  const onvifLocked = !!(onvifAuth && r.onvif.locked);
  const onvifNoPtz = !chosen && r.onvif.ok && !r.onvif.error && !r.onvif.ptz;
  const line = (html, cls = '') => `<div class="line ${cls}">${html}</div>`;
  const rows = [];
  for (const v of r.visca) {
    const st = v.ok ? `${t('d.replies')}${v.position ? t('d.position') : t('d.noPosition')}` : t('d.noReply');
    rows.push(line(`${esc(v.label)}: ${esc(st)}`, v.ok ? 'ok' : 'bad'));
  }
  if (r.onvif.ok) {
    const det = r.onvif.error ? t('d.onvifErr', { error: r.onvif.error }) : `${r.onvif.ptz ? t('d.onvifPtz') : t('d.onvifNoPtz')}${r.onvif.position ? t('d.onvifPos') : ''}`;
    rows.push(line(esc(t('d.onvif', { port: r.onvif.port, detail: det })), r.onvif.ptz ? 'ok' : 'bad'));
  } else {
    rows.push(line(esc(t('d.onvifNone')), 'bad'));
  }
  if (r.http.ok) rows.push(line(`${esc(t('d.web', { title: r.http.title || t('d.webPresent') }))}${r.http.server ? ` (${esc(r.http.server)})` : ''}`, 'bad'));
  if (chosen) rows.unshift(line(`<b>${esc(t('d.set', { protocol: PROTOCOL_LABEL[chosen.protocol], port: chosen.port }))}</b>${needSlot ? esc(t('d.setSlot')) : ''}`, 'ok'));
  return {
    chosen, needSlot, onvifAuth, onvifLocked, onvifNoPtz, anyReply: !!(r.onvif.ok || r.http.ok || anyVisca), rows,
    onvifReply: r.onvif.reply || '',
    // porta ONVIF da cui chiedere gli indirizzi video: non se la password è stata rifiutata
    // (altri tentativi sbagliati possono far bloccare l'utente dalla camera)
    onvifPort: chosen && chosen.protocol === 'onvif' ? chosen.port : (r.onvif.ok && !onvifAuth ? r.onvif.port : null),
  };
}

function deviceTags(d) {
  return [d.visca ? t('d.tagVisca') : null, d.onvif ? 'ONVIF' : null, d.rtsp ? t('d.tagRtsp') : null].filter(Boolean).join(' · ');
}
const deviceName = (d) => [d.name, d.hardware].filter(Boolean).join(' ').trim();
const discoveredNames = new Map(); // ip -> nome letto dalla rete

function deviceHtml(d, { selected = false, recommended = false } = {}) {
  const name = deviceName(d);
  return `<button type="button" class="device${selected ? ' sel' : ''}" data-ip="${esc(d.ip)}">`
    + `<span class="dev-thumb">${ICONS.camera}</span>`
    + `<span class="dev-text"><b>${esc(name || t('w.deviceGeneric'))}</b><span>${esc([d.ip, deviceTags(d)].filter(Boolean).join(' · '))}</span></span>`
    + `${recommended ? `<span class="tag ok">${esc(t('w.recommended'))}</span>` : ''}</button>`;
}

// ---------------------------------------------------------------------------
// Impostazioni: pagina a tutta finestra con le sezioni a sinistra

let settingsSnapshot = '';
let detectedProtocol = null;

// linea sopra Annulla/Salva solo quando sotto c'è altro da scorrere
function updateFootLine() {
  const sc = $('#sScroll');
  $('.s-foot').classList.toggle('scrolled', sc.scrollTop + sc.clientHeight < sc.scrollHeight - 2);
}

function showSection(sec) {
  $$('.s-link').forEach((b) => b.classList.toggle('on', b.dataset.sec === sec));
  $$('.s-panel').forEach((p) => p.classList.toggle('on', p.dataset.panel === sec));
  $('#sScroll').scrollTop = 0;
  updateFootLine();
}
$$('.s-link').forEach((b) => b.addEventListener('click', () => showSection(b.dataset.sec)));
$('#sScroll').addEventListener('scroll', updateFootLine);
new ResizeObserver(updateFootLine).observe($('#sScroll'));

function setLine(iconEl, textEl, kind, text) {
  iconEl.innerHTML = { ok: ICONS.check, bad: ICONS.fail, warn: ICONS.warnDot, busy: ICONS.spinner }[kind] || '';
  textEl.textContent = text || '';
}

function fillSettingsForm() {
  const c = settings.camera;
  const p = settings.preview;
  $('#sHost').value = c.host || '';
  $('#sProtocol').value = c.protocol;
  $('#sPort').value = c.port || DEFAULT_PORTS[c.protocol];
  $('#sAddress').value = c.address || 1;
  $('#sUser').value = c.user || '';
  $('#sPass').value = c.pass || '';
  $('#sInvertPan').checked = !!c.invertPan;
  $('#sInvertTilt').checked = !!c.invertTilt;
  $('#sUsbSmooth').checked = c.usbSmooth !== false;
  motionDraft = { ...window.MOTION.manualFor(settings) };
  $('#sApproach').checked = settings.recallApproach === 'on';
  $('#sTogether').value = settings.recallTogether || 'auto';
  $('#sPlainKeys').checked = !!settings.globalPlainKeys;
  renderMotion();
  renderCalib();
  segSet($('#sSource'), p.source);
  $('#sWidth').value = String(p.width || 960);
  $('#sRtsp').value = p.rtspUrl || '';
  $('#sRotate').checked = !!p.rotate180;
  $('#sGrid').checked = !!p.grid;
  $(settings.presetMode === 'slot' ? '#sModeSlot' : '#sModeApp').checked = true;
  $('#sSlotBase').value = settings.slotBase;
  $('#sGlobal').checked = !!settings.globalHotkeys;
  $('#discoverOut').innerHTML = '';
  $('#detectDetails').hidden = true;
  $('#foundList').hidden = true;
  $('#foundList').innerHTML = '';
  detectedProtocol = null;
  setLine($('#detectIcon'), $('#detectText'), '', t('d.hint'));
  $('#btnDetect').textContent = t('s.detect');
  $('#rtspOut').innerHTML = '';
  setLine($('#rtspIcon'), $('#rtspText'), '', t('r.hint'));
  // camera USB: l'elenco si legge ogni volta (la camera può essere stata scollegata)
  $('#sUvcDevice').innerHTML = '';
  $('#uvcOut').innerHTML = '';
  setLine($('#uvcIcon'), $('#uvcText'), '', t('s.uvcHint'));
  $('#sLanguage').value = settings.language || 'auto';
  $('#xEnable').checked = !!settings.api.enabled;
  $('#xPort').value = settings.api.port || 8765;
  $('#xLan').checked = !!settings.api.lan;
  $('#xLanWarn').hidden = !settings.api.lan;
  $('#xDev').checked = !!settings.api.dev;
  renderDevBox();
  $('#sUpdates').checked = !settings.updates || settings.updates.check !== false;
  segSet($('#sSide'), view.side);
  $('#sOnTop').checked = !!view.alwaysOnTop;
  $('#sDataDir').textContent = info.dataDir;
  $('#gDataDir').textContent = info.dataDir;
  $('#gAccount').textContent = info.user;
  $('#sPresetsBadge').textContent = t('s.presetsBadge', { user: info.user, n: presets.length });
  $('#aboutName').textContent = t('g.appVersion', { version: info.version });
  $('#updVersion').textContent = t('g.version', { version: info.version });
  $('#btnProject').hidden = !info.hasProject;
  renderUpdate(updateState);
  refreshApiInfo();
  updateFormVisibility();
  renderCamStatus();
  renderVideoBadge();
  if (p.source === 'usb') listUsbDevices(p.usbDeviceId);
  if (c.protocol === 'usb') listUvcDevices(c.usbDeviceId, c.usbLabel).then(() => checkUvc());
  $('#sSerialPort').innerHTML = '';
  $('#sSerialBaud').value = String(c.serialBaud || 9600);
  setLine($('#serialIcon'), $('#serialText'), '', t('s.serialHint'));
  if (c.protocol === 'visca-serial') listSerial(c.serialPath);
}

// ---------------------------------------------------------------------------
// Movimento (Lento/Veloce a mano), taratura e registro comandi — Impostazioni › Telecamera

let motionDraft = {}; // regolazioni a mano nel modulo: frazione 0–1, null = automatica
let calibRunning = false;
const MO_KIND = (k) => (k.startsWith('zoom') ? 'zoom' : 'move');
const MO_SPEED = (k) => (k.endsWith('Slow') ? 'slow' : 'fast');

function renderMotion() {
  const M = window.MOTION;
  const fam = M.family(settings.camera.protocol);
  const r = M.resolveSpeeds({ ...settings, motion: { [M.camKey(settings.camera)]: motionDraft } });
  for (const row of $$('.mo-row')) {
    const k = row.dataset.mo;
    const sc = M.scale(fam, MO_KIND(k));
    const inp = row.querySelector('.mo-range');
    inp.min = sc.min;
    inp.max = sc.max;
    inp.step = 1;
    const v = sc.fromFrac(r[MO_KIND(k)][MO_SPEED(k)]);
    inp.value = v;
    row.querySelector('.mo-val').textContent = sc.unit === 'visca' ? t('mo.viscaVal', { v, max: sc.max }) : t('mo.pctVal', { v });
    const fe = row.querySelector('.mo-from');
    fe.textContent = t(`mo.from.${r.from[k]}`);
    fe.classList.toggle('manual', r.from[k] === 'manual');
  }
}
for (const row of $$('.mo-row')) {
  row.querySelector('.mo-range').addEventListener('input', (e) => {
    const k = row.dataset.mo;
    const sc = window.MOTION.scale(window.MOTION.family(settings.camera.protocol), MO_KIND(k));
    motionDraft[k] = sc.toFrac(Number(e.target.value));
    renderMotion();
  });
}
$('#moReset').addEventListener('click', () => {
  motionDraft = { moveSlow: null, moveFast: null, zoomSlow: null, zoomFast: null };
  renderMotion();
});

function calibSummary(p) {
  const s = (p && p.summary) || null;
  if (!s) return '';
  if (p.family === 'usb') {
    if (s.echo) {
      // camera che non dice dove si trova (1.5.10): comandi a tempo, un asse alla volta
      return [t('cal.sum.usbEcho'), t('cal.sum.step', { v: s.step }), s.zoomS ? t('cal.sum.zoomS', { s: s.zoomS }) : ''].filter(Boolean).join(' · ');
    }
    return [
      s.slowMode === 'speed' ? t('cal.sum.usbSlowSpeed') : t('cal.sum.usbSlowSteps', { ms: s.cadence }),
      t('cal.sum.step', { v: s.step }),
      t(`cal.sum.order.${s.order === 'parallel' ? 'parallel' : 'auto'}`),
    ].join(' · ');
  }
  return [
    t('cal.sum.slow', { v: s.panSlow }),
    t('cal.sum.fast', { v: s.panFast }),
    t('cal.sum.zoom', { a: s.zoomSlow, b: s.zoomFast }),
    t(`cal.sum.order.${s.order === 'parallel' ? 'parallel' : 'auto'}`),
    t('cal.sum.prec', { v: s.tol }),
    s.backlashSeen ? t('cal.sum.backlash', { v: s.backlash }) : t('cal.sum.noBacklash'),
  ].join(' · ');
}

function renderCalib() {
  const M = window.MOTION;
  const onvif = M.family(settings.camera.protocol) === 'onvif';
  const p = M.profileFor(settings);
  const done = !!(p && p.summary);
  $('#calOnvif').hidden = !onvif;
  $('#calStart').hidden = onvif;
  $('#calTools').hidden = onvif || !p;
  $('#calCopy').hidden = !done;
  $('#calSave').hidden = !done;
  $('#calState').textContent = onvif ? t('cal.onvifState') : (done ? t('cal.done', { when: new Date(p.at).toLocaleString() }) : t('cal.none'));
  $('#calSummary').textContent = done ? calibSummary(p) : (onvif ? '' : t('cal.noneNote'));
  $('#calStart').textContent = done ? t('cal.again') : t('cal.start');
  $('#calStart').disabled = calibRunning;
}

function renderCalibProgress(p) {
  if (!calibRunning || !p) return;
  $('#calBar').style.width = `${Math.round(Math.max(0, Math.min(1, p.f)) * 100)}%`;
  if (p.text) $('#calPhase').textContent = p.text;
}

async function startCalib() {
  if (calibRunning) return;
  const f = formCamera();
  const c = settings.camera;
  const same = f.protocol === c.protocol && (f.protocol === 'usb' ? (f.usbLabel || f.usbDeviceId) === (c.usbLabel || c.usbDeviceId) : f.protocol === 'visca-serial' ? f.serialPath === c.serialPath : f.host === c.host && Number(f.port) === Number(c.port));
  if (!same) { toast(t('cal.saveFirst'), 'warn', 6000); return; }
  if (camState.state !== 'connected') { toast(t('cal.notConnected'), 'err', 6000); return; }
  const ok = await confirmDlg({
    icon: 'question', title: t('cal.confirmTitle'), text: t('cal.confirmText'), ok: t('cal.confirmOk'),
  });
  if (!ok) return;
  calibRunning = true;
  document.body.classList.add('calibrating');
  $('#calRun').hidden = false;
  $('#calBar').style.width = '0%';
  $('#calPhase').textContent = t('cal.running');
  renderCalib();
  try {
    const r = await ptz.calibrate();
    if (r && r.cancelled) toast(t('cal.cancelled'), 'warn', 6000);
    else toast(t('cal.ok'), 'ok', 6000);
  } catch (e) {
    toast(t('cal.failed', { error: errMsg(e) }), 'err', 9000);
  } finally {
    calibRunning = false;
    document.body.classList.remove('calibrating');
    $('#calRun').hidden = true;
    renderCalib();
    renderMotion();
  }
}
$('#calStart').addEventListener('click', () => startCalib());
$('#calStop').addEventListener('click', () => stopAll());
$('#calCopy').addEventListener('click', async () => {
  const txt = await ptz.calibReport();
  if (!txt) { toast(t('cal.noReport'), 'warn'); return; }
  await ptz.copy(txt);
  toast(t('cal.copied'), 'ok');
});
$('#calSave').addEventListener('click', async () => {
  const file = await ptz.calibSaveReport();
  if (file) toast(t('cal.savedTo', { file }), 'ok', 6000);
});
$('#calClear').addEventListener('click', async () => {
  const ok = await confirmDlg({
    icon: 'delete', title: t('cal.clearTitle'), text: t('cal.clearText'), ok: t('cal.clear'), danger: true,
  });
  if (!ok) return;
  settings = await ptz.calibClear();
  renderCalib();
  renderMotion();
});

async function refreshLog() {
  const txt = await ptz.cmdLog();
  const box = $('#logBox');
  box.textContent = txt || t('log.empty');
  box.scrollTop = box.scrollHeight;
}
$('#logOpen').addEventListener('click', async () => {
  $('#logCopied').textContent = '';
  $('#dlgLog').showModal();
  await refreshLog(); // a finestra aperta, così si vedono subito le righe più recenti
});
$('#logRefresh').addEventListener('click', refreshLog);
$('#logCopy').addEventListener('click', async () => {
  await ptz.copy(await ptz.cmdLog());
  $('#logCopied').textContent = t('log.copied');
});
$('#logClear').addEventListener('click', async () => { await ptz.cmdLogClear(); refreshLog(); });
$('#logDone').addEventListener('click', () => $('#dlgLog').close());

function updateFormVisibility() {
  const src = segGet($('#sSource'));
  $$('.rtsp-only').forEach((el) => { el.hidden = src !== 'rtsp'; });
  $$('.usb-only').forEach((el) => { el.hidden = src !== 'usb'; });
  const slot = $('#sModeSlot').checked;
  $('#modeSlotRow').classList.toggle('sel', slot);
  $('#modeAppRow').classList.toggle('sel', !slot);
  $('#sSlotBase').disabled = !slot;
  const onvif = $('#sProtocol').value === 'onvif';
  $('#sCamPanel').classList.toggle('onvif-mode', onvif);
  $('#sAddress').disabled = onvif;
  $('#rowAddress').style.opacity = onvif ? '.55' : '';
  $('#sDetected').hidden = !detectedProtocol || $('#sProtocol').value !== detectedProtocol;
  // camera USB: niente IP, porta e accesso; le inquadrature si salvano nel programma
  const usb = $('#sProtocol').value === 'usb';
  $('#sCamPanel').classList.toggle('usb-mode', usb);
  $('#sCamPanel').classList.toggle('serial-mode', $('#sProtocol').value === 'visca-serial');
  $('#sModeSlot').disabled = usb;
}

segBind($('#sSource'), (v) => {
  updateFormVisibility();
  if (v === 'usb') listUsbDevices(settings.preview.usbDeviceId);
});
$$('input[name="presetMode"]').forEach((r) => r.addEventListener('change', () => {
  updateFormVisibility();
  if ($('#sModeSlot').checked) toast(t('s.slotWarn', { n: $('#sSlotBase').value }), 'warn', 7000);
}));
$('#sProtocol').addEventListener('change', () => {
  const v = $('#sProtocol').value;
  if (DEFAULT_PORTS[v]) $('#sPort').value = DEFAULT_PORTS[v];
  if (v === 'visca-serial') listSerial(settings.camera.serialPath);
  if (v === 'usb') {
    if ($('#sModeSlot').checked) {
      $('#sModeApp').checked = true;
      toast(t('s.uvcNoSlot'), 'warn', 6000);
    }
    listUvcDevices(settings.camera.usbDeviceId, settings.camera.usbLabel).then(() => checkUvc());
  }
  updateFormVisibility();
});
segBind($('#sSide'));

// videocamere collegate al PC. I nomi a volte restano nascosti finché non si apre una camera
// telecamere virtuali: programmi che si presentano come webcam, senza una testa da muovere
const VIRTUAL_CAM = /OBS Virtual|Virtual ?Cam|Snap Camera|NVIDIA Broadcast|ManyCam|XSplit|Logi Capture|DroidCam|Iriun|\bCamo\b|e2eSoft|SplitCam|YouCam|vMix Video|Streamlabs|mmhmm|Elgato Virtual|Camera Hub|AlterCam|CamTwist|Epoc ?Cam|NDI Virtual|NewTek NDI/i;
const isVirtualCam = (label) => VIRTUAL_CAM.test(String(label || ''));

async function videoDevices() {
  const list = async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  let devs = await list();
  if (!devs.length || devs.every((d) => !d.label)) {
    const tmp = await navigator.mediaDevices.getUserMedia({ video: true, audio: false }).catch(() => null);
    if (tmp) tmp.getTracks().forEach((tr) => tr.stop());
    devs = await list();
  }
  return devs;
}

async function listUsbDevices(selected) {
  const sel = $('#sUsb');
  try {
    const devs = await videoDevices();
    sel.innerHTML = devs.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || t('s.usbCamera', { n: i + 1 }))}</option>`).join('')
      || `<option value="">${esc(t('s.usbNone'))}</option>`;
    if (selected) sel.value = selected;
  } catch (e) {
    sel.innerHTML = `<option value="">${esc(e.message)}</option>`;
  }
}

// ---- telecamera comandata via USB (UVC, in prova)

// elenco per Impostazioni › Telecamera: la camera scelta resta in elenco anche se scollegata
async function listUvcDevices(selectedId, selectedLabel) {
  const sel = $('#sUvcDevice');
  let devs = [];
  try { devs = await videoDevices(); } catch (_) { devs = []; }
  const opts = devs.map((d, i) => {
    const label = d.label || t('s.usbCamera', { n: i + 1 });
    return { id: d.deviceId, label, text: isVirtualCam(label) ? t('s.usbVirtual', { name: label }) : label, virtual: isVirtualCam(label) };
  }).sort((a, b) => Number(a.virtual) - Number(b.virtual));
  let pick = opts.find((o) => selectedId && o.id === selectedId) || opts.find((o) => selectedLabel && o.label === selectedLabel);
  if (!pick && (selectedId || selectedLabel)) {
    pick = { id: selectedId || '', label: selectedLabel || '', text: t('s.uvcMissing', { name: selectedLabel || 'USB' }) };
    opts.unshift(pick);
  }
  sel.innerHTML = opts.map((o) => `<option value="${esc(o.id)}" data-label="${esc(o.label)}">${esc(o.text)}</option>`).join('')
    || `<option value="" data-label="">${esc(t('w.usbNone'))}</option>`;
  if (pick) sel.selectedIndex = opts.indexOf(pick);
  return devs;
}

// Prova dei comandi via USB: si apre la camera chiedendo pan/tilt/zoom e si leggono le capacità.
// Dentro PTZ Hub la cattura è condivisa: funziona anche con l'anteprima o i comandi già attivi.
async function probeUvc(deviceId, label = '') {
  if (info.uvcNative) {
    // Windows: verifica senza aprire il video, così funziona anche con la camera aperta in OBS o Zoom
    let lab = label;
    if (!lab && deviceId) {
      try {
        const d = (await navigator.mediaDevices.enumerateDevices()).find((x) => x.deviceId === deviceId);
        lab = d ? d.label : '';
      } catch (_) { /* nessun elenco */ }
    }
    const r = await ptz.uvcProbe(lab);
    if (r.ok) return { ok: true, label: lab || r.label, axes: UVC.analyzeCaps(r.caps) };
    return { ok: false, code: UVC.classifyError({ name: r.name }), error: r.message };
  }
  let stream = null;
  try {
    const video = { pan: true, tilt: true, zoom: true };
    if (deviceId) video.deviceId = { exact: deviceId };
    stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    const tr = stream.getVideoTracks()[0];
    return { ok: true, label: tr.label, axes: UVC.analyzeCaps(tr.getCapabilities()) };
  } catch (e) {
    return { ok: false, code: UVC.classifyError(e), error: errMsg(e) };
  } finally {
    if (stream) stream.getTracks().forEach((x) => x.stop());
  }
}

const capFirst = (x) => (x ? x.charAt(0).toUpperCase() + x.slice(1) : x);

// esito della prova: kind (ok, warn, bad), frase per esteso e risposta breve per il primo avvio
function uvcVerdict(r) {
  if (!r.ok) {
    const text = { busy: t('uvc.busy'), notfound: t('uvc.notFound'), denied: t('uvc.denied') }[r.code] || t('uvc.error', { error: r.error });
    return { kind: 'bad', text: capFirst(text), short: r.code === 'busy' ? t('w.usbBusy') : t('w.usbErr') };
  }
  const a = r.axes;
  if (!a.any) return { kind: 'bad', text: `${t('uvc.noPtz')}.`, short: t('w.usbNo') };
  if (a.pan && a.tilt && a.zoom) return { kind: 'ok', text: t('s.uvcAll'), short: t('w.usbAll') };
  if (!a.move) return { kind: 'warn', text: `${t('uvc.zoomOnly')}.`, short: t('w.usbZoom') };
  const list = [a.pan && 'pan', a.tilt && 'tilt', a.zoom && 'zoom'].filter(Boolean).join(', ');
  return { kind: 'warn', text: t('s.uvcSome', { list }), short: list };
}

let uvcCheckToken = 0;
async function checkUvc() {
  const sel = $('#sUvcDevice');
  const opt = sel.selectedOptions[0];
  uvcCheckToken += 1;
  const token = uvcCheckToken;
  $('#uvcOut').innerHTML = '';
  if (!opt || (!opt.value && !opt.dataset.label)) {
    setLine($('#uvcIcon'), $('#uvcText'), 'bad', t('w.usbNone'));
    return;
  }
  const btn = $('#btnUvcCheck');
  btn.disabled = true;
  setLine($('#uvcIcon'), $('#uvcText'), 'busy', t('s.uvcChecking'));
  const r = await probeUvc(opt.value, opt.dataset.label || '');
  if (token !== uvcCheckToken) return;
  btn.disabled = false;
  const v = uvcVerdict(r);
  setLine($('#uvcIcon'), $('#uvcText'), v.kind, v.text);
  if (r.ok) {
    $('#uvcOut').innerHTML = [['s.uvcPan', r.axes.pan], ['s.uvcTilt', r.axes.tilt], ['s.uvcZoom', r.axes.zoom], ['s.uvcFocus', r.axes.focusDistance]]
      .map(([k, on]) => `<div class="line ${on ? 'ok' : 'bad'}">${esc(t(k))}: <b>${esc(t(on ? 's.uvcYes' : 's.uvcNo'))}</b></div>`).join('');
  }
}
$('#sUvcDevice').addEventListener('change', () => checkUvc());
$('#btnUvcCheck').addEventListener('click', () => checkUvc());

// ---- VISCA via RS232: porte e verifica

async function listSerial(selected) {
  const sel = $('#sSerialPort');
  let list = [];
  try { list = await ptz.serialList(); } catch (e) { setLine($('#serialIcon'), $('#serialText'), 'bad', errMsg(e)); }
  // la porta salvata resta in elenco anche con l'adattatore staccato
  if (selected && !list.some((p) => p.path === selected)) list.unshift({ path: selected, label: t('s.uvcMissing', { name: selected }) });
  sel.innerHTML = list.map((p) => `<option value="${esc(p.path)}">${esc(p.label)}</option>`).join('')
    || `<option value="">${esc(t('serial.none'))}</option>`;
  if (selected) sel.value = selected;
}
$('#btnSerialList').addEventListener('click', () => listSerial($('#sSerialPort').value));
$('#btnSerialCheck').addEventListener('click', async () => {
  const btn = $('#btnSerialCheck');
  const line = (k, txt) => setLine($('#serialIcon'), $('#serialText'), k, txt);
  if (!$('#sSerialPort').value) { line('bad', t('serial.none')); return; }
  btn.disabled = true;
  line('busy', t('s.serialChecking'));
  try {
    const r = await ptz.serialProbe($('#sSerialPort').value);
    if (r.ok) {
      $('#sSerialBaud').value = String(r.baud);
      $('#sAddress').value = r.address;
      line(r.position ? 'ok' : 'warn', t(r.position ? 's.serialFound' : 's.serialFoundNoPos', { baud: r.baud, address: r.address }));
    } else line('bad', t('s.serialNotFound'));
  } catch (e) {
    line('bad', capFirst(errMsg(e)));
  } finally {
    btn.disabled = false;
  }
});

function formCamera() {
  const host = $('#sHost').value.trim();
  const protocol = $('#sProtocol').value;
  const usb = protocol === 'usb';
  // camera USB: elenco non ancora letto = la scelta salvata
  const opt = $('#sUvcDevice').selectedOptions[0];
  const usbDeviceId = opt ? opt.value : (settings.camera.usbDeviceId || '');
  const usbLabel = opt ? (opt.dataset.label || '') : (settings.camera.usbLabel || '');
  let name = '';
  const serialMode = protocol === 'visca-serial';
  if (usb) name = usbLabel;
  else if (serialMode) name = '';
  else if (discoveredNames.has(host)) name = discoveredNames.get(host);
  else if (host === settings.camera.host && settings.camera.protocol !== 'usb') name = settings.camera.name || '';
  return {
    host,
    name,
    protocol,
    port: usb || serialMode ? (Number(settings.camera.port) || 1259) : (Number($('#sPort').value) || DEFAULT_PORTS[protocol]),
    address: clamp(Number($('#sAddress').value) || 1, 1, 7),
    user: $('#sUser').value.trim(),
    pass: $('#sPass').value,
    invertPan: $('#sInvertPan').checked,
    invertTilt: $('#sInvertTilt').checked,
    usbSmooth: $('#sUsbSmooth').checked,
    usbDeviceId,
    usbLabel,
    // elenco non ancora letto = la porta salvata
    serialPath: serialMode && $('#sSerialPort').options.length ? $('#sSerialPort').value : (settings.camera.serialPath || ''),
    serialBaud: Number($('#sSerialBaud').value) || 9600,
  };
}

function formPartial() {
  return {
    camera: formCamera(),
    preview: {
      source: segGet($('#sSource')),
      rtspUrl: $('#sRtsp').value.trim(),
      usbDeviceId: $('#sUsb').value || settings.preview.usbDeviceId || '',
      width: Number($('#sWidth').value) || 960,
      rotate180: $('#sRotate').checked,
      grid: $('#sGrid').checked,
    },
    // la camera USB non ha memorie interne
    presetMode: $('#sModeSlot').checked && $('#sProtocol').value !== 'usb' ? 'slot' : 'app',
    slotBase: clamp(Number($('#sSlotBase').value) || 0, 0, 240),
    globalHotkeys: $('#sGlobal').checked,
    globalPlainKeys: $('#sPlainKeys').checked,
    language: $('#sLanguage').value,
    api: {
      enabled: $('#xEnable').checked,
      port: clamp(Number($('#xPort').value) || 8765, 1024, 65535),
      lan: $('#xLan').checked,
      dev: $('#xDev').checked,
    },
    updates: { check: $('#sUpdates').checked },
    alwaysOnTop: $('#sOnTop').checked,
    view: { side: segGet($('#sSide')) },
    // Lento/Veloce a mano per la camera salvata (null = automatica) e arrivo dallo stesso verso
    motion: { [window.MOTION.camKey(settings.camera)]: Object.fromEntries(window.MOTION.KEYS.map((k) => [k, motionDraft[k] == null ? null : motionDraft[k]])) },
    recallApproach: $('#sApproach').checked ? 'on' : (settings.recallApproach === 'off' ? 'off' : 'auto'),
    recallTogether: $('#sTogether').value,
  };
}

// confronto per «uscire senza salvare?» (i dispositivi USB si leggono in ritardo: non contano)
function formSignature() {
  const f = formPartial();
  delete f.preview.usbDeviceId;
  delete f.camera.usbLabel;
  delete f.camera.name;
  if (f.camera.protocol !== 'usb') delete f.camera.usbDeviceId;
  return JSON.stringify(f);
}

function openSettings(section = 'camera') {
  if (anyDialogOpen()) $$('dialog').forEach((d) => { if (d.open) d.close(); });
  if (moveActive || zoomActive || focusActive || keys.size) stopAll();
  fillSettingsForm();
  showSection(section);
  document.body.classList.add('settings-open');
  setWindowTitle(t('s.windowTitle'));
  settingsSnapshot = formSignature();
  requestAnimationFrame(updateFootLine);
}

function closeSettings() {
  stopCapture();
  document.body.classList.remove('settings-open');
  setWindowTitle(t('app.name'));
}

async function cancelSettings() {
  if (formSignature() !== settingsSnapshot) {
    const ok = await confirmDlg({
      icon: 'question', title: t('s.discardTitle'), text: t('s.discardText'), ok: t('s.discard'), danger: true,
    });
    if (!ok) return;
  }
  closeSettings();
}

async function saveSettingsPage() {
  const partial = formPartial();
  const langChanged = partial.language !== (settings.language || 'auto');
  const camNow = Object.fromEntries(Object.keys(partial.camera).map((k) => [k, k === 'name' ? (settings.camera.name || '') : settings.camera[k]]));
  const camChanged = JSON.stringify(partial.camera) !== JSON.stringify(camNow);
  const prevSource = `${settings.preview.source}|${settings.preview.usbDeviceId}`;
  const btn = $('#btnSaveSettings');
  btn.disabled = true;
  try {
    const r = await ptz.saveSettings(partial);
    settings = r.settings;
    renderDevPill();
    if (r.hotkeys && !r.hotkeys.ok) {
      toast(t('s.hotkeysBusy', { keys: r.hotkeys.failed.join(', ') }), 'warn', 6000);
    }
    if (camChanged) { camFirstAttempt = true; showOffline(false); }
    if (`${settings.preview.source}|${settings.preview.usbDeviceId}` !== prevSource) applyPreviewSource();
    closeSettings();
    renderCamStatus();
    renderPreviewState();
    renderEditor();
    if (lastFrame) draw(lastFrame);
    if (langChanged) { window.location.reload(); return; }
    toast(t('s.saved'), 'ok');
  } catch (e) {
    toast(t('s.notSaved', { error: errMsg(e) }), 'err');
  } finally {
    btn.disabled = false;
  }
}

$('#btnSettings').addEventListener('click', () => openSettings('camera'));
$('#btnSaveSettings').addEventListener('click', saveSettingsPage);
$('#btnCancelSettings').addEventListener('click', cancelSettings);
$('#btnCloseSettings').addEventListener('click', cancelSettings);
$('#btnBackRegia').addEventListener('click', cancelSettings);
document.addEventListener('keydown', (e) => {
  // taratura in corso: Esc (e Spazio) la fermano subito, prima di tutto il resto
  if (calibRunning && (e.key === 'Escape' || e.code === 'Space')) {
    e.preventDefault();
    stopAll();
    return;
  }
  if (e.key === 'Escape' && document.body.classList.contains('settings-open') && !anyDialogOpen() && !capture) {
    e.preventDefault();
    cancelSettings();
  }
});

// ---- telecamera: ricerca in rete e rilevamento del protocollo

$('#btnDiscover').addEventListener('click', async () => {
  const btn = $('#btnDiscover');
  const box = $('#foundList');
  btn.disabled = true;
  setLine($('#detectIcon'), $('#detectText'), 'busy', t('d.searching'));
  box.hidden = true;
  try {
    const r = await ptz.discover();
    const nets = r.networks.map((n) => `${n.address}`).join(', ') || t('d.netsNone');
    if (!r.devices.length) {
      setLine($('#detectIcon'), $('#detectText'), 'bad', t('d.none', { nets }));
      return;
    }
    for (const d of r.devices) if (deviceName(d)) discoveredNames.set(d.ip, deviceName(d));
    box.innerHTML = r.devices.map((d) => deviceHtml(d, { selected: d.ip === $('#sHost').value.trim() })).join('');
    box.hidden = false;
    setLine($('#detectIcon'), $('#detectText'), 'ok', t('d.pick', { nets }));
  } catch (e) {
    setLine($('#detectIcon'), $('#detectText'), 'bad', t('d.searchError', { error: errMsg(e) }));
  } finally {
    btn.disabled = false;
  }
});
$('#foundList').addEventListener('click', (e) => {
  const el = e.target.closest('.device');
  if (!el) return;
  $('#sHost').value = el.dataset.ip;
  $$('#foundList .device').forEach((d) => d.classList.toggle('sel', d === el));
  detectProtocol();
});

async function detectProtocol() {
  const c = formCamera();
  if (!c.host) { toast(t('s.needIp'), 'warn'); return; }
  const btn = $('#btnDetect');
  btn.disabled = true;
  setLine($('#detectIcon'), $('#detectText'), 'busy', t('d.checking', { host: c.host }));
  try {
    const r = await ptz.detectProtocols({ host: c.host, user: c.user, pass: c.pass, address: c.address });
    const a = analyzeDetection(r);
    $('#discoverOut').innerHTML = a.rows.join('');
    $('#detectDetails').hidden = false;
    if (a.chosen) {
      $('#sProtocol').value = a.chosen.protocol;
      $('#sPort').value = a.chosen.port;
      detectedProtocol = a.chosen.protocol;
      if (a.needSlot) $('#sModeSlot').checked = true;
      setLine($('#detectIcon'), $('#detectText'), a.needSlot ? 'warn' : 'ok', a.needSlot ? t('d.sumSlot') : t('d.sumOk'));
    } else if (a.onvifAuth) {
      // utente e password sono qui sotto in «Accesso»: ci si porta lì
      detectedProtocol = null;
      setLine($('#detectIcon'), $('#detectText'), 'bad', t(a.onvifLocked ? 'w.authLocked' : c.pass ? 'd.onvifAuthWrong' : 'd.onvifAuth'));
      $('#sPass').scrollIntoView({ block: 'center', behavior: 'smooth' });
      setTimeout(() => (c.pass ? $('#sPass').select() : $('#sPass').focus()), 250);
    } else if (a.onvifNoPtz) {
      detectedProtocol = null;
      setLine($('#detectIcon'), $('#detectText'), 'bad', t('w.noPtz'));
    } else {
      detectedProtocol = null;
      setLine($('#detectIcon'), $('#detectText'), 'bad', t('d.nothing'));
    }
    updateFormVisibility();
    btn.textContent = t('s.detectAgain');
    if (segGet($('#sSource')) === 'rtsp' && !$('#sRtsp').value && a.anyReply) findRtsp();
  } catch (e) {
    setLine($('#detectIcon'), $('#detectText'), 'bad', t('common.error', { error: errMsg(e) }));
  } finally {
    btn.disabled = false;
  }
}
$('#btnDetect').addEventListener('click', detectProtocol);

// ---- anteprima: ricerca e prova del flusso

async function findRtsp() {
  const out = $('#rtspOut');
  const c = formCamera();
  if (!c.host) { toast(t('s.needIp'), 'warn'); return; }
  const btn = $('#btnFindRtsp');
  btn.disabled = true;
  out.innerHTML = '';
  setLine($('#rtspIcon'), $('#rtspText'), 'busy', t('r.searching'));
  try {
    const onvifPort = c.protocol === 'onvif' ? c.port : 80;
    const r = await ptz.detectRtsp({ host: c.host, user: c.user, pass: c.pass, onvifPort });
    const ok = r.filter((x) => x.ok);
    if (!ok.length) {
      setLine($('#rtspIcon'), $('#rtspText'), 'bad', t('r.none'));
      out.innerHTML = r.map((x) => `<div class="line bad">${esc(x.display)} — ${esc(x.error || t('r.invalid'))}</div>`).join('');
      return;
    }
    $('#sRtsp').value = ok[0].url;
    setLine($('#rtspIcon'), $('#rtspText'), 'ok', `${t('r.found')} ${ok[0].display} (${ok[0].note}).${ok.length > 1 ? ` ${t('r.foundHint')}` : ''}`);
    if (ok.length > 1) {
      out.innerHTML = ok.map((x) => `<div class="line pick" data-url="${esc(x.url)}">${esc(x.display)} — ${esc(x.note)}</div>`).join('');
    }
  } catch (e) {
    setLine($('#rtspIcon'), $('#rtspText'), 'bad', t('common.error', { error: errMsg(e) }));
  } finally {
    btn.disabled = false;
  }
}
$('#btnFindRtsp').addEventListener('click', findRtsp);
$('#rtspOut').addEventListener('click', (e) => {
  const el = e.target.closest('.pick');
  if (el) $('#sRtsp').value = el.dataset.url;
});

$('#btnTestRtsp').addEventListener('click', async () => {
  const url = $('#sRtsp').value.trim();
  if (!url) return;
  const btn = $('#btnTestRtsp');
  btn.disabled = true;
  setLine($('#rtspIcon'), $('#rtspText'), 'busy', t('r.testing'));
  const r = await ptz.testUrl(url);
  btn.disabled = false;
  if (r.ok) setLine($('#rtspIcon'), $('#rtspText'), 'ok', t('r.works'));
  else setLine($('#rtspIcon'), $('#rtspText'), 'bad', t('r.fails', { error: r.error || t('cam.error') }));
});

// ---- inquadrature: esporta, importa, cartella dati

$('#btnExport').addEventListener('click', async () => {
  try {
    const f = await ptz.exportPresets(presets);
    if (f) toast(t('presets.exported', { n: presets.length }), 'ok');
  } catch (e) { toast(errMsg(e), 'err'); }
});

// Inquadratura da un file importato: si tengono solo campi del tipo giusto
// (un file preparato ad arte non deve poter alterare l'interfaccia, per esempio nascondere STOP)
const THUMB_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
function cleanPos(pos) {
  if (!pos || typeof pos !== 'object') return null;
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const raw = (o) => o && num(o.raw) && (o.digits === 4 || o.digits === 5) ? { raw: o.raw, digits: o.digits } : null;
  if (pos.kind === 'visca') {
    const pan = raw(pos.pan);
    const tilt = raw(pos.tilt);
    if (!pan || !tilt || !num(pos.zoom)) return null;
    return { kind: 'visca', pan, tilt, zoom: pos.zoom, focusAuto: pos.focusAuto !== false, focus: num(pos.focus) ? pos.focus : null };
  }
  if (pos.kind === 'onvif') {
    if (!num(pos.x) || !num(pos.y)) return null;
    return { kind: 'onvif', x: pos.x, y: pos.y, zoom: num(pos.zoom) ? pos.zoom : null };
  }
  if (pos.kind === 'usb') {
    // camera USB: valori assoluti; una camera con solo zoom salva solo lo zoom
    const out = { kind: 'usb' };
    for (const k of ['pan', 'tilt', 'zoom']) if (num(pos[k])) out[k] = pos[k];
    if (Object.keys(out).length === 1) return null;
    out.focusAuto = pos.focusAuto !== false;
    out.focus = !out.focusAuto && num(pos.focus) ? pos.focus : null;
    return out;
  }
  return null;
}
function cleanImported(p) {
  if (!p || typeof p !== 'object') return null;
  const pos = cleanPos(p.pos);
  const slot = Number.isInteger(p.slot) && p.slot >= 0 && p.slot <= 254 ? p.slot : null;
  if (!pos && slot == null) return null;
  const now = new Date().toISOString();
  return {
    name: String(p.name || '').slice(0, 80) || t('presets.defaultName', { n: presets.length + 1 }),
    protocol: typeof p.protocol === 'string' ? p.protocol.slice(0, 20) : '',
    pos, slot,
    thumb: typeof p.thumb === 'string' && THUMB_RE.test(p.thumb) ? p.thumb : null,
    createdAt: now,
    updatedAt: now,
  };
}

$('#btnImport').addEventListener('click', async () => {
  let res;
  try { res = await ptz.importPresets(); } catch (e) { toast(errMsg(e), 'err'); return; }
  if (!res) return;
  const list = Array.isArray(res) ? res : res.presets;
  const file = Array.isArray(res) ? '' : res.name;
  const valid = (list || []).map(cleanImported).filter(Boolean);
  if (!valid.length) { toast(t('presets.importInvalid'), 'warn'); return; }
  const ok = await confirmDlg({
    icon: 'import',
    title: t('presets.importTitle', { n: valid.length }),
    text: t('presets.importText', { file, n: presets.length }),
    ok: t('presets.importAdd'),
  });
  if (!ok) return;
  // si aggiungono in fondo, con un codice nuovo (così non si confondono con quelle che ci sono già)
  const fresh = valid.map((p) => ({ ...p, id: uid() }));
  presets = presets.concat(fresh);
  renderPresets();
  await persist();
  $('#sPresetsBadge').textContent = t('s.presetsBadge', { user: info.user, n: presets.length });
  toast(t('presets.imported', { n: fresh.length }), 'ok');
});

$('#btnDataFolder').addEventListener('click', () => ptz.openDataFolder());
$('#btnDataFolder2').addEventListener('click', () => ptz.openDataFolder());
$('#btnProject').addEventListener('click', () => ptz.openProject());
$('#btnCredits').addEventListener('click', () => ptz.openCredits());

// ---------------------------------------------------------------------------
// Aggiornamenti: avviso discreto in alto quando su GitHub c'è una versione più recente

let updateState = null;
let updateDismissed = false; // «più tardi»: l'avviso torna al prossimo avvio

function updateText(st) {
  if (!st) return '';
  switch (st.state) {
    case 'checking': return t('up.checking');
    case 'available': return `${t('up.newer', { v: st.latest })} · ${t('up.afterInstall')}`;
    case 'current': return t('up.current', { v: st.current || info.version });
    case 'none': return t('up.none');
    case 'error': return t('up.error', { error: st.detail || '' });
    case 'disabled': return t('up.disabled');
    default: return '';
  }
}

let updateToasted = ''; // versione già segnalata con l'avviso (che si vede anche nella vista Compatta)
function renderUpdate(st) {
  if (st) updateState = st;
  const s = updateState;
  if (s && s.state === 'available' && s.latest && s.latest !== updateToasted && !updateDismissed) {
    updateToasted = s.latest;
    toast(t('up.toast', { v: s.latest }));
  }
  const show = !!s && s.state === 'available' && !updateDismissed;
  $('#updatePill').hidden = !show;
  if (show) $('#btnUpdateText').textContent = t('up.available', { v: s.latest });
  const status = $('#updStatus');
  status.textContent = updateText(s);
  status.classList.toggle('upd-link', !!s && s.state === 'available');
  $('#btnCheckUpdate').disabled = !!s && (s.state === 'checking' || s.state === 'disabled');
}

$('#btnUpdate').addEventListener('click', () => { ptz.openUpdate(); });
$('#updStatus').addEventListener('click', () => { if (updateState && updateState.state === 'available') ptz.openUpdate(); });
$('#btnUpdateLater').addEventListener('click', () => { updateDismissed = true; renderUpdate(); });
$('#btnCheckUpdate').addEventListener('click', async () => {
  renderUpdate({ state: 'checking' });
  const r = await ptz.checkUpdate().catch((e) => ({ state: 'error', detail: errMsg(e) }));
  updateDismissed = false;
  renderUpdate(r);
});

// ---------------------------------------------------------------------------
// Novità dopo un aggiornamento (testi e regole in src/shared/whatsnew.js). La finestra compare al
// primo avvio con una versione nuova, solo nella vista Completa e mai sopra il primo avvio guidato;
// non muove mai la camera. «Ho capito» la segna come vista; Esc la chiude e ferma la camera, come sempre.

const WN = window.WHATSNEW;
let wnPending = null; // novità da mostrare appena si è nella vista Completa
let wnFresh = false; // installazione nuova: la versione si segna vista alla fine del primo avvio
let wnShown = null; // voci nella finestra aperta ({ versions, todo, from, auto })
let wnCompactToast = false;

function renderWhatsNew(p) {
  const lang = info.lang;
  const v = info.version;
  $('#wnTitle').textContent = t('wn.title', { v: WN.core(v) || v });
  $('#wnLead').hidden = p.versions.length < 2;
  $('#wnTodo').hidden = !p.todo.length;
  $('#wnTodoList').innerHTML = p.todo.map((td) => {
    const btn = td.action === 'presets' ? 'wn.goPresets' : td.action === 'calib' ? 'wn.goCalib' : '';
    return `<li><p>${esc(WN.text(td, lang))}</p>${btn
      ? `<button type="button" class="btn-secondary small" data-wn-action="${td.action}">${esc(t(btn))}</button>` : ''}</li>`;
  }).join('');
  const many = p.versions.length > 1;
  $('#wnChanges').innerHTML = p.versions.map((e) => `${many ? `<h3>${esc(t('wn.version', { v: e.version }))}</h3>` : ''}`
    + `<ul>${(e.changes || []).map((c) => `<li>${esc(WN.text(c, lang))}</li>`).join('')}</ul>`).join('');
  $('#wnAll').hidden = !info.hasProject;
}

function openWhatsNew(p, auto) {
  if (!p || !p.versions || !p.versions.length) return;
  wnShown = { ...p, auto: !!auto };
  renderWhatsNew(p);
  const dlg = $('#dlgNews');
  if (!dlg.open) dlg.showModal();
  dlg.querySelector('.news-body').scrollTop = 0;
  $('#wnOk').focus();
}

// all'avvio o tornando alla vista Completa: si mostra solo se non c'è altro davanti
function maybeShowWhatsNew() {
  if (!wnPending) return;
  if (view.mode !== 'full') {
    // vista Compatta: solo un rimando alla Completa (nella Laterale la finestra è nascosta)
    if (view.mode === 'compact' && !wnCompactToast) {
      wnCompactToast = true;
      toast(t('wn.compact', { v: WN.core(info.version) }), 'info', 9000);
    }
    return;
  }
  if (pageOpen() || editor || anyDialogOpen()) return;
  const p = wnPending;
  wnPending = null;
  openWhatsNew(p, true);
}

async function markWhatsNewSeen(from) {
  try {
    const r = await ptz.whatsNewSeen(from || '');
    settings.seenVersion = r.seenVersion;
    settings.seenFrom = r.seenFrom;
  } catch (_) { /* si riproverà al prossimo avvio */ }
  renderWhatsNewNote();
}

function renderWhatsNewNote() {
  $('#wnNote').textContent = t('wn.menuNote', { v: WN.core(info.version) || info.version });
}

// decisione all'avvio (dopo aver capito se parte il primo avvio guidato)
function startWhatsNew(wizardOpen) {
  renderWhatsNewNote();
  const p = WN.plan({ current: info.version, seen: settings.seenVersion, hasData: !wizardOpen && camConfigured(settings.camera) });
  if (wizardOpen) {
    // primo avvio (o telecamera mai configurata): niente novità sopra la procedura guidata
    wnFresh = true;
    return;
  }
  if (p.show) {
    wnPending = p;
    maybeShowWhatsNew();
  } else if (p.markSeen) {
    markWhatsNewSeen(p.from);
  }
}

function closeWhatsNew(seen) {
  const dlg = $('#dlgNews');
  const shown = wnShown;
  if (dlg.open) dlg.close();
  wnShown = null;
  if (seen && shown) markWhatsNewSeen(shown.auto ? shown.from : (settings.seenFrom || shown.from));
}

$('#wnOk').addEventListener('click', () => closeWhatsNew(true));
$('#wnAll').addEventListener('click', () => ptz.openReleaseNotes());
$('#wnStop').addEventListener('click', () => stopAll());
// Esc: chiude senza segnarla vista (ricompare al prossimo avvio) e ferma la camera, come Esc ovunque
$('#dlgNews').addEventListener('cancel', (e) => {
  e.preventDefault();
  stopAll();
  closeWhatsNew(false);
});
// i tasti portano al punto giusto senza muovere la camera; la finestra torna al prossimo avvio
// finché non si preme «Ho capito» (si riapre anche da Impostazioni › Generale)
$('#wnTodoList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-wn-action]');
  if (!b) return;
  const action = b.dataset.wnAction;
  closeWhatsNew(false);
  const flash = (el) => {
    if (!el) return;
    el.classList.remove('wn-flash');
    void el.offsetWidth; // eslint-disable-line no-void
    el.classList.add('wn-flash');
    setTimeout(() => el.classList.remove('wn-flash'), 2600);
  };
  if (action === 'calib') {
    if (!document.body.classList.contains('settings-open')) openSettings('camera');
    else showSection('camera');
    requestAnimationFrame(() => {
      $('#sCalib').scrollIntoView({ block: 'center', behavior: 'smooth' });
      flash($('#sCalib .list'));
    });
    toast(t('wn.calibHint'), 'info', 8000);
  } else if (action === 'presets') {
    if (document.body.classList.contains('settings-open')) closeSettings();
    requestAnimationFrame(() => {
      $('#presetsCard').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      flash($('#presetsCard'));
    });
    toast(t('wn.presetsHint'), 'info', 9000);
  }
});
// riapertura a mano: Impostazioni › Generale e (sul Mac) menu Aiuto
function reopenWhatsNew() {
  const p = WN.forReopen({ current: info.version, seenFrom: settings.seenFrom });
  openWhatsNew({ ...p, from: settings.seenFrom || null }, false);
}
$('#btnWhatsNew').addEventListener('click', reopenWhatsNew);

// ---------------------------------------------------------------------------
// Comandi esterni: pannello OBS, indirizzi per Stream Deck/Companion, tasti globali

let api = null; // informazioni del collegamento (indirizzi, chiave, stato)

function renderApiStatus(st) {
  if (!st) return;
  const on = st.state === 'on';
  const err = st.state === 'error';
  $('#xDot').className = `big-dot ${on ? 'ok' : err ? 'bad' : ''}`;
  $('#xStatusTitle').textContent = on ? t('x.activeTitle') : err ? t('x.errorTitle') : t('x.offTitle');
  const lan = /^0\.0\.0\.0/.test(st.detail || '');
  $('#xStatus').textContent = on ? `${lan ? t('x.fromLan') : t('x.fromLocal')} · ${st.detail}`
    : err ? t('x.statusError', { error: st.detail }) : t('x.offNote');
}

const maskKey = (url) => url.replace(/k=[^&]*/, 'k=•••••••••••');

// Modalità sviluppo: comando pronto da usare sull'altro computer (nella cartella di PTZ Hub)
function devCommand(a) {
  const ip = (a.lanIps && a.lanIps[0]) || 'IP-DI-QUESTO-PC';
  return `node tools/ptzdev.js --host ${ip}:${a.port} --key ${a.token} info`;
}

function renderDevBox() {
  const on = $('#xDev').checked;
  const saved = !!(settings.api && settings.api.dev);
  $('#xDevWarn').hidden = !on;
  $('#xDevBox').hidden = !on;
  if (!on) return;
  $('#xDevCmd').value = api ? devCommand(api) : '';
  const ips = api && api.lanIps ? api.lanIps : [];
  $('#xDevNote').textContent = !saved ? t('x.devSaveFirst')
    : !ips.length ? t('x.devNoLan')
      : ips.length > 1 ? t('x.devMoreIps', { ips: ips.join(', ') }) : t('x.devActive');
}

function renderDevPill() {
  $('#devPill').hidden = !(settings && settings.api && settings.api.dev);
}

async function refreshApiInfo() {
  api = await ptz.apiInfo();
  renderDevBox();
  $('#xObsUrl').value = maskKey(api.obsUrl);
  renderApiStatus(api.status);
  const keyed = api.actions.filter((a) => window.KEYS.list(settings.shortcuts, a).length).length;
  $('#xCommandsInfo').textContent = t('x.commandsInfo', { n: api.actions.length, k: keyed });
  return api;
}

async function copyText(text, note) {
  await ptz.copy(text);
  if (note) $('#cmdCopied').textContent = note;
  else toast(t('x.copied'), 'ok', 2000);
}

const ACTION_PATHS = {
  stop: 'stop', home: 'home', next: 'next', prev: 'prev', onepush: 'onepush',
  'zoom:in': 'zoom/in', 'zoom:out': 'zoom/out',
  'nudge:up': 'nudge/up', 'nudge:down': 'nudge/down', 'nudge:left': 'nudge/left', 'nudge:right': 'nudge/right',
};

const FIXED_ACTIONS_UI = Object.keys(ACTION_PATHS);

function actionPath(action) {
  return action.startsWith('preset:')
    ? `recall/id/${encodeURIComponent(action.slice(7))}`
    : ACTION_PATHS[action];
}

function actionUrl(action) {
  return `${api.base}/api/${actionPath(action)}?k=${encodeURIComponent(api.token)}`;
}

function actionLabel(action) {
  if (action.startsWith('preset:')) {
    const p = presets.find((x) => x.id === action.slice(7));
    return t('a.preset', { name: p ? p.name : '?' });
  }
  return t(`a.${action}`);
}

// Tasti assegnati (regole in shared/keys.js)
let capture = null; // { action, handler, timer }

function renderKeyViews() {
  renderCommands();
  if (editor) renderEditorKeys(); else renderPresets();
}

function stopCapture() {
  if (!capture) return;
  window.removeEventListener('keydown', capture.handler, true);
  clearTimeout(capture.timer);
  capture = null;
  ptz.suspendHotkeys(false);
  renderKeyViews();
}

function validActions() {
  return [...FIXED_ACTIONS_UI, ...presets.map((p) => `preset:${p.id}`)];
}

async function saveShortcut(action, accels, { quiet = false } = {}) {
  const added = accels.filter((k) => !keysOf(action).includes(k));
  if (editor && !editor.id && action === editorAction()) {
    editor.keys = accels; // inquadratura nuova: si salvano con lei
    renderEditorKeys();
    return;
  }
  const r = await ptz.saveSettings({ shortcuts: window.KEYS.withKeys(settings.shortcuts, action, accels, validActions()) });
  settings = r.settings;
  const busy = accels.filter((k) => r.hotkeys && r.hotkeys.failed.includes(k));
  if (busy.length) toast(t('s.hotkeysBusy', { keys: busy.map(keyLabel).join(', ') }), 'warn', 6000);
  else if (added.length && !quiet) {
    const g = window.KEYS.isGlobal(added[0], settings.globalPlainKeys);
    toast(t(g ? 'c.savedGlobal' : 'c.savedLocal', { key: keyLabel(added[0]) }), 'ok', 4000);
  }
  renderKeyViews();
  if (api) refreshApiInfo();
}

function startCapture(action) {
  stopCapture();
  const handler = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') { stopCapture(); return; }
    const accel = window.KEYS.fromEvent(e);
    if (!accel) return; // solo modificatori: si aspetta il tasto
    const why = window.KEYS.refuse(accel);
    if (why) { toast(t(why === 'fixed' ? 'c.fixed' : 'c.reserved', { key: keyLabel(accel) }), 'warn', 5000); return; }
    const other = window.KEYS.find(settings.shortcuts, accel, validActions());
    const ready = settings.globalHotkeys && (/^Control\+Alt\+\d$/.test(accel) || accel === 'Control+Alt+S');
    if ((other && other !== action) || ready) {
      toast(t('c.taken', { name: ready ? t('x.ready') : actionLabel(other) }), 'warn', 5000);
      return;
    }
    const cur = keysOf(action);
    stopCapture();
    if (!cur.includes(accel)) saveShortcut(action, [...cur, accel]);
  };
  // durante la cattura i tasti globali sono sospesi: altrimenti premerne uno già in uso muoverebbe la
  // camera. Al massimo per 15 secondi, così STOP da fuori non resta spento
  capture = { action, handler, timer: setTimeout(stopCapture, 15000) };
  ptz.suspendHotkeys(true);
  window.addEventListener('keydown', handler, true);
  renderKeyViews();
}

// tasti di una funzione, ognuno con la sua ×, e il tasto per aggiungerne un altro
function keyCell(action) {
  const cell = document.createElement('div');
  cell.className = 'key-cell';
  const list = keysOf(action);
  const capturing = !!capture && capture.action === action;
  for (const accel of list) {
    const chip = document.createElement('span');
    chip.className = 'key-chip set';
    const text = keyLabel(accel);
    const glob = window.KEYS.isGlobal(accel, settings.globalPlainKeys);
    chip.title = t(glob ? 'c.scopeGlobal' : 'c.scopeLocal');
    chip.innerHTML = `<span class="kc-text">${esc(text)}</span><button type="button" class="kc-clear b-clear" title="${esc(t('c.clear'))}" aria-label="${esc(t('c.clearOf', { key: text }))}">${ICONS.x}</button>`;
    chip.querySelector('.b-clear').addEventListener('click', () => saveShortcut(action, list.filter((k) => k !== accel)));
    cell.appendChild(chip);
  }
  if (capturing) {
    const chip = document.createElement('span');
    chip.className = 'key-chip capturing';
    chip.textContent = t('c.press');
    cell.appendChild(chip);
  }
  if (capturing || list.length < window.KEYS.MAX) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'b-assign';
    b.textContent = capturing ? t('common.cancel') : t(list.length ? 'c.add' : 'c.assign');
    b.addEventListener('click', () => { b.blur(); if (capturing) stopCapture(); else startCapture(action); });
    cell.appendChild(b);
  }
  return cell;
}

// finestra «Tasti rapidi»: le inquadrature che hanno un tasto scelto
function renderMyKeys() {
  const rows = presets.map((p) => ({ p, keys: keysOf(`preset:${p.id}`) })).filter((x) => x.keys.length);
  $('#myKeys').innerHTML = rows.map(({ p, keys: ks }) => `<div class="key-row"><span class="kbd-group">${ks.map((k) => `<kbd>${esc(keyLabel(k))}</kbd>`).join('')}</span><span>${esc(p.name)}</span></div>`).join('');
}

function commandRow(action) {
  const row = document.createElement('div');
  row.className = `cmd-row${capture && capture.action === action ? ' capturing' : ''}`;
  row.dataset.action = action;
  const idx = action.startsWith('preset:') ? presets.findIndex((p) => `preset:${p.id}` === action) : -1;
  const name = idx >= 0 ? presets[idx].name : actionLabel(action);
  const thumb = idx >= 0 ? thumbHtml(presets[idx], idx, { big: false }) : '';
  row.innerHTML = `<div class="label" title="${esc(actionLabel(action))}">${thumb}<span class="lname">${esc(name)}</span></div>`
    + `<button type="button" class="b-url" title="${esc(t('c.copyUrl'))}" aria-label="${esc(t('c.copyUrlOf', { name }))}">${ICONS.link}</button>`;
  row.insertBefore(keyCell(action), row.querySelector('.b-url'));
  row.querySelector('.b-url').addEventListener('click', () => copyText(actionUrl(action), t('c.copiedUrl', { path: actionPath(action) })));
  return row;
}

function renderCommands() {
  const box = $('#cmdTable');
  if (!box || !api) return;
  $('#cmdApiOff').hidden = !!settings.api.enabled;
  const keyedOnly = segGet($('#cmdFilter')) === 'keyed';
  const keep = (a) => !keyedOnly || keysOf(a).length > 0 || (capture && capture.action === a);
  const fixed = api.actions.filter((a) => !a.startsWith('preset:')).filter(keep);
  const pres = presets.map((p) => `preset:${p.id}`).filter(keep);
  box.innerHTML = '';
  const section = (title, list) => {
    if (!list.length) return;
    const h = document.createElement('h3');
    h.className = 'cmd-sec';
    h.textContent = title;
    box.appendChild(h);
    list.forEach((a) => box.appendChild(commandRow(a)));
  };
  section(t('c.secPresets'), pres);
  section(t('c.secControl'), fixed);
  if (!box.children.length) box.innerHTML = `<div class="cmd-empty">${esc(t('c.noneKeyed'))}</div>`;
}

segBind($('#cmdFilter'), () => renderCommands());
$('#xCopyObs').addEventListener('click', () => copyText(api ? api.obsUrl : ''));
$('#xCommands').addEventListener('click', () => openCommands());
async function openCommands() {
  await refreshApiInfo();
  segSet($('#cmdFilter'), 'all');
  $('#cmdCopied').textContent = '';
  renderCommands();
  $('#dlgCommands').showModal();
  if (document.activeElement) document.activeElement.blur(); // niente anello di selezione all'apertura
}
$('#cmdDone').addEventListener('click', () => $('#dlgCommands').close());
$('#dlgCommands').addEventListener('close', () => stopCapture());
$('#dlgCommands').addEventListener('cancel', (e) => {
  // Esc durante la cattura annulla solo la cattura
  if (capture) e.preventDefault();
});
$('#xNewKey').addEventListener('click', async () => {
  const ok = await confirmDlg({
    icon: 'key', title: t('x.newKeyTitle'), text: t('x.newKeyText'), ok: t('x.newKey'),
  });
  if (!ok) return;
  api = await ptz.newApiToken();
  settings.api.token = api.token;
  $('#xObsUrl').value = maskKey(api.obsUrl);
  renderApiStatus(api.status);
  toast(t('x.newKeyDone'), 'ok');
});
$('#xLan').addEventListener('change', () => { $('#xLanWarn').hidden = !$('#xLan').checked; });
$('#xDev').addEventListener('change', renderDevBox);
$('#xCopyDev').addEventListener('click', () => copyText($('#xDevCmd').value));
$('#devPill').addEventListener('click', () => openSettings('external'));

// ---------------------------------------------------------------------------
// Primo avvio: trova la telecamera, l'anteprima video, poi «tutto pronto»

const wz = {
  step: 1, devices: [], selected: null, name: '', manual: false, analysis: null, rtsp: null,
  token: 0, searching: false, saved: false,
  mode: 'net', // net = camera di rete; usb = camera comandata via USB (in prova)
  usbOpen: false, usbDevices: [], usb: null,
};

function renderWzSteps() {
  const names = [t('w.stepCamera'), t('w.stepVideo'), t('w.stepReady')];
  const html = names.map((n, i) => {
    const s = i + 1;
    const cls = s < wz.step ? 'done' : s === wz.step ? 'cur' : 'todo';
    return `<li class="${cls}"><span class="n">${s < wz.step ? '✓' : s}</span>${esc(n)}</li>`;
  }).join('');
  $$('.wz-steps').forEach((ol) => { ol.innerHTML = html; });
}

function wzGo(n) {
  wz.step = n;
  $$('.wz-step').forEach((el) => el.classList.toggle('on', Number(el.dataset.step) === n));
  renderWzSteps();
  if (n === 2) {
    fitCanvas(wzCanvas);
    const src = settings.preview.source;
    $$('input[name="wzSrc"]').forEach((r) => { r.checked = r.value === src; });
    // flusso non trovato da solo: si chiede subito l'indirizzo
    const missing = src === 'rtsp' && !settings.preview.rtspUrl;
    $('#wzUrlBox').hidden = !missing;
    if (missing) $('#wzRtsp').value = '';
    renderWzVideo();
    if (lastFrame) draw(lastFrame);
  }
  if (n === 3) renderWzReady();
  $('.wz-scroll').scrollTop = 0;
}

function openWizard() {
  document.body.classList.add('wizard-open');
  setWindowTitle(t('app.name'));
  wzGo(1);
  wzSearch();
}

function closeWizard() {
  document.body.classList.remove('wizard-open');
  renderAll();
  // installazione nuova: la versione di oggi si segna come vista (le novità non servono)
  if (wnFresh) { wnFresh = false; markWhatsNewSeen(''); }
}

function wzSetSearch(kind, title, sub) {
  $('#wzSearchIcon').innerHTML = { ok: ICONS.check, bad: ICONS.fail, busy: ICONS.spinner, warn: ICONS.warnDot }[kind] || '';
  $('#wzSearchTitle').textContent = title;
  $('#wzSearchSub').textContent = sub || '';
}

function renderWzDevices() {
  const best = wz.devices[0] && (wz.devices[0].visca || wz.devices[0].onvif || wz.devices[0].rtsp) ? wz.devices[0].ip : null;
  $('#wzDevices').innerHTML = wz.devices.map((d) => deviceHtml(d, { selected: d.ip === wz.selected, recommended: d.ip === best })).join('');
}

async function wzSearch() {
  if (wz.searching) return;
  wz.searching = true;
  $('#wzSearchAgain').disabled = true;
  wzSetSearch('busy', t('w.searching'), t('w.searchingSub'));
  // camere collegate via USB: si cercano insieme a quelle in rete
  const usbFound = videoDevices().then((l) => l.filter((d) => !isVirtualCam(d.label))).catch(() => []);
  try {
    const r = await ptz.discover();
    const usb = await usbFound;
    wz.devices = r.devices;
    for (const d of r.devices) if (deviceName(d)) discoveredNames.set(d.ip, deviceName(d));
    const nets = r.networks.map((n) => n.address.replace(/\.\d+$/, '.x')).join(', ') || t('d.netsNone');
    if (!r.devices.length) {
      wzSetSearch('warn', t('w.noneTitle'), t(usb.length ? 'w.noneSubUsb' : 'w.noneSub', { nets }));
      // niente in rete: le camere USB, altrimenti l'indirizzo a mano
      if (!wz.selected && wz.mode !== 'usb') {
        if (!usb.length) wzShowManual(true);
        if (!wz.usbOpen) await wzShowUsb(true);
        // una sola camera USB: si verifica subito se accetta i comandi
        if (wz.usbDevices.length === 1 && !wz.selected && wz.mode !== 'usb' && !wz.manual) wzSelectUsb(wz.usbDevices[0].deviceId);
      }
    } else {
      wzSetSearch('ok', t('w.doneTitle'), t('w.doneSub', { nets, n: r.devices.length }));
      const best = r.devices[0];
      if (!wz.selected && !wz.manual && wz.mode !== 'usb' && (best.visca || best.onvif || best.rtsp)) wzSelect(best.ip);
      // ci sono anche camere USB: si mostrano, la scelta resta a chi usa il programma
      if (usb.length && !wz.usbOpen) wzShowUsb(true);
    }
    renderWzDevices();
  } catch (e) {
    wzSetSearch('bad', t('d.searchError', { error: errMsg(e) }), '');
    wzShowManual(true);
  } finally {
    wz.searching = false;
    $('#wzSearchAgain').disabled = false;
  }
}

function wzShowManual(on) {
  wz.manual = on;
  $('#wzManual').hidden = !on;
  if (on) setTimeout(() => $('#wzHost').focus(), 0);
}

function wzSelect(ip) {
  wz.selected = ip;
  wz.name = discoveredNames.get(ip) || '';
  renderWzDevices();
  wzCheck(ip);
}

function wzCheckLine(el, kind, text, result) {
  const icon = { ok: ICONS.check, bad: ICONS.fail, warn: ICONS.warnDot, wait: ICONS.spinner }[kind] || '';
  el.innerHTML = `${icon}<span class="t">${esc(text)}</span><span class="r ${kind}">${esc(result)}</span>`;
}

async function wzCheck(host) {
  wz.token += 1;
  const token = wz.token;
  wz.analysis = null;
  wz.rtsp = null;
  // scelta una camera di rete: quella USB eventualmente scelta prima non vale più
  wz.mode = 'net';
  wz.usb = null;
  renderWzUsbDevices();
  wzNote('');
  if ($('#wzAuth').dataset.host !== host) wzAuthShow(null);
  $('#wzUse').disabled = true;
  $('#wzChecks').hidden = false;
  $('#wzChecksTitle').textContent = t('w.checkOf', { host });
  wzCheckLine($('#wzCheckCmd'), 'wait', t('w.cmd'), t('w.checkingShort'));
  wzCheckLine($('#wzCheckPos'), 'wait', t('w.pos'), t('w.checkingShort'));
  wzCheckLine($('#wzCheckVideo'), 'wait', t('w.video'), t('w.checkingShort'));
  // utente e password: quelli scritti nel riquadro (se provati), altrimenti quelli salvati
  const tried = !!(wz.cred && wz.cred.host === host);
  const user = tried ? wz.cred.user : (settings.camera.user || 'admin');
  const pass = tried ? wz.cred.pass : (settings.camera.pass || '');
  $('#wzAuthTry').disabled = true;
  let a;
  try {
    const r = await ptz.detectProtocols({ host, user, pass, address: 1 });
    if (token !== wz.token) return;
    a = analyzeDetection(r);
  } catch (e) {
    if (token !== wz.token) return;
    wzCheckLine($('#wzCheckCmd'), 'bad', t('w.cmd'), errMsg(e));
    $('#wzAuthTry').disabled = false;
    return;
  }
  $('#wzAuthTry').disabled = false;
  wz.analysis = { ...a, host, user, pass, cred: tried };
  if (a.chosen) {
    wzCheckLine($('#wzCheckCmd'), 'ok', `${t('w.cmd')} · ${PROTOCOL_DESC[a.chosen.protocol]} ${a.chosen.port}`, t('w.replies'));
    if (a.needSlot) wzCheckLine($('#wzCheckPos'), 'warn', t('w.pos'), t('w.posSlot'));
    else wzCheckLine($('#wzCheckPos'), 'ok', t('w.pos'), t('w.posOk'));
    $('#wzUse').disabled = false;
    if (tried && a.chosen.protocol === 'onvif') wzAuthShow(host, 'ok');
    else if (!tried) wzAuthShow(null);
  } else if (a.onvifAuth) {
    // protetta da password: riquadro per inserirla qui (se era già stata provata, è sbagliata)
    wzCheckLine($('#wzCheckCmd'), 'bad', t('w.cmdAuth'), t(a.onvifLocked ? 'w.authLockedShort' : tried ? 'w.authRefused' : 'w.authNeeded'));
    wzCheckLine($('#wzCheckPos'), '', t('w.pos'), '—');
    wzAuthShow(host, a.onvifLocked ? 'locked' : tried ? 'wrong' : 'ask', user, a.onvifReply);
  } else {
    wzCheckLine($('#wzCheckCmd'), 'bad', a.onvifNoPtz ? t('w.noPtz') : t('w.cmd'), a.onvifNoPtz ? t('w.noPtzShort') : t('w.noReply'));
    wzCheckLine($('#wzCheckPos'), '', t('w.pos'), '—');
    if (!tried) wzAuthShow(null);
  }
  // flusso video: può richiedere fino a un minuto, intanto si può già andare avanti
  try {
    const list = await ptz.detectRtsp({ host, user, pass, onvifPort: a.onvifPort });
    if (token !== wz.token) return;
    const ok = list.find((x) => x.ok);
    wz.rtsp = ok ? { url: ok.url, display: ok.display } : { url: '', display: '' };
    // il video chiede la password (e i comandi no): stesso riquadro
    const videoAuth = !ok && list.some((x) => x.note === t('r.needsPassword'));
    if (ok) wzCheckLine($('#wzCheckVideo'), 'ok', `${t('w.video')} · ${ok.display}`, t('w.videoOk'));
    else wzCheckLine($('#wzCheckVideo'), 'warn', t('w.video'), videoAuth ? t('w.authNeeded') : t('w.videoNone'));
    if (videoAuth && $('#wzAuth').hidden) wzAuthShow(host, tried ? 'wrong' : 'askVideo', user);
    // la camera è già stata scelta mentre si cercava il video: si usa subito il flusso trovato
    if (ok && wz.saved && wz.saved === host && !settings.preview.rtspUrl
      && document.body.classList.contains('wizard-open') && !wz.sourcePicked) await wzSavePreview('rtsp', ok.url);
  } catch (e) {
    if (token !== wz.token) return;
    wz.rtsp = { url: '', display: '' };
    wzCheckLine($('#wzCheckVideo'), 'warn', t('w.video'), t('w.videoNone'));
  }
}

// riquadro «utente e password»: state = ask | askVideo | wrong | locked | ok, null = nascosto
// reply: risposta della telecamera quando rifiuta (utile a chi deve dare assistenza)
function wzAuthShow(host, state, user, reply) {
  const box = $('#wzAuth');
  if (!host) { box.hidden = true; return; }
  const wasHidden = box.hidden;
  box.hidden = false;
  box.dataset.host = host;
  $('#wzAuthTitle').textContent = t(state === 'ok' ? 'w.authTitleOk' : state === 'askVideo' ? 'w.authTitleVideo' : 'w.authTitle');
  // accesso riuscito: i consigli non servono più
  $('#wzAuthHelp').hidden = state === 'ok';
  if (state === 'ok') $('#wzAuthHelp').open = false;
  if (wasHidden || !$('#wzUser').value) $('#wzUser').value = user || (wz.cred && wz.cred.user) || settings.camera.user || 'admin';
  const msg = $('#wzAuthMsg');
  const refused = state === 'wrong' || state === 'locked';
  msg.hidden = !refused && state !== 'ok';
  msg.classList.toggle('ok', state === 'ok');
  msg.textContent = state === 'wrong' ? t('w.authWrong') : state === 'locked' ? t('w.authLocked') : state === 'ok' ? t('w.authOk') : '';
  const rep = $('#wzAuthReply');
  rep.hidden = !(refused && reply);
  rep.textContent = refused && reply ? t('w.authReply', { reply }) : '';
  // rifiutata: i consigli si aprono da soli
  if (refused) $('#wzAuthHelp').open = true;
  $$('#wzAuth .wz-auth-row, #wzAuth .wz-auth-text').forEach((el) => { el.hidden = state === 'ok'; });
  if (state === 'ask' || state === 'askVideo' || refused) setTimeout(() => (refused ? $('#wzPass').select() : $('#wzPass').focus({ preventScroll: true })), 0);
  // il riquadro (o, ad accesso riuscito, il pulsante per andare avanti) deve essere in vista
  setTimeout(() => (state === 'ok' ? $('#wzUse') : box).scrollIntoView({ block: refused ? 'end' : 'nearest', behavior: 'smooth' }), 60);
}

function wzAuthTry() {
  const host = $('#wzAuth').dataset.host;
  if (!host) return;
  wz.cred = { host, user: $('#wzUser').value.trim() || 'admin', pass: $('#wzPass').value };
  wzCheck(host);
}
$('#wzAuthTry').addEventListener('click', wzAuthTry);
$('#wzPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); wzAuthTry(); } });
$('#wzUser').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#wzPass').focus(); } });
$('#wzPassEye').addEventListener('click', () => {
  const p = $('#wzPass');
  p.type = p.type === 'password' ? 'text' : 'password';
  $('#wzPassEye').textContent = t(p.type === 'password' ? 'w.authShow' : 'w.authHide');
});
$('#wzOpenWeb').addEventListener('click', () => { const h = $('#wzAuth').dataset.host; if (h) ptz.openCameraPage(h); });
$('#wzAuthGuide').addEventListener('click', () => ptz.openGuide('password'));
$('#wzGuide').addEventListener('click', () => ptz.openGuide(''));

$('#wzSearchAgain').addEventListener('click', () => wzSearch());
$('#wzDevices').addEventListener('click', (e) => {
  const el = e.target.closest('.device');
  if (el) wzSelect(el.dataset.ip);
});
$('#wzManualBtn').addEventListener('click', () => wzShowManual(!wz.manual));
$('#wzCheck').addEventListener('click', () => {
  const host = $('#wzHost').value.trim();
  if (!host) { toast(t('s.needIp'), 'warn'); return; }
  wz.selected = host;
  wz.name = discoveredNames.get(host) || '';
  renderWzDevices();
  wzCheck(host);
});
$('#wzHost').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#wzCheck').click(); } });
$('#wzSkip').addEventListener('click', () => { closeWizard(); openSettings('camera'); });

// ---- camera collegata via USB (UVC, in prova): si sceglie dall'elenco e si prova subito

function wzNote(text) {
  $('#wzCheckNote').textContent = text || '';
  $('#wzCheckNote').hidden = !text;
}

function renderWzUsbDevices() {
  const box = $('#wzUsbDevices');
  if (!wz.usbOpen) return;
  if (!wz.usbDevices.length) {
    box.innerHTML = `<div class="muted small">${esc(t('w.usbNone'))}</div>`;
    return;
  }
  box.innerHTML = wz.usbDevices.map((d) => {
    const sel = wz.mode === 'usb' && wz.usb && wz.usb.deviceId === d.deviceId;
    return `<button type="button" class="device${sel ? ' sel' : ''}" data-usb="${esc(d.deviceId)}">`
      + `<span class="dev-thumb">${ICONS.camera}</span>`
      + `<span class="dev-text"><b>${esc(d.label)}</b><span>${esc(t('w.usbDevice'))}</span></span></button>`;
  }).join('');
}

async function wzShowUsb(on) {
  wz.usbOpen = on;
  $('#wzUsb').hidden = !on;
  if (!on) return;
  let devs = [];
  try { devs = await videoDevices(); } catch (_) { devs = []; }
  wz.usbDevices = devs.filter((d) => !isVirtualCam(d.label))
    .map((d, i) => ({ deviceId: d.deviceId, label: d.label || t('s.usbCamera', { n: i + 1 }) }));
  renderWzUsbDevices();
}

async function wzSelectUsb(deviceId) {
  const d = wz.usbDevices.find((x) => x.deviceId === deviceId);
  if (!d) return;
  wz.token += 1;
  const token = wz.token;
  wz.mode = 'usb';
  wz.selected = null; // nessuna camera di rete scelta
  wz.analysis = null;
  wzAuthShow(null);
  wz.usb = { ...d, ok: false };
  renderWzDevices();
  renderWzUsbDevices();
  $('#wzUse').disabled = true;
  $('#wzChecks').hidden = false;
  $('#wzChecksTitle').textContent = t('w.checkOf', { host: d.label });
  wzCheckLine($('#wzCheckCmd'), 'wait', t('w.cmdUsb'), t('w.checkingShort'));
  wzCheckLine($('#wzCheckPos'), 'wait', t('w.pos'), t('w.checkingShort'));
  wzCheckLine($('#wzCheckVideo'), 'wait', t('w.video'), t('w.checkingShort'));
  wzNote('');
  const r = await probeUvc(deviceId, d.label);
  if (token !== wz.token) return;
  const v = uvcVerdict(r);
  wz.usb.ok = !!(r.ok && r.axes.any);
  if (r.ok && r.label) wz.usb.label = r.label;
  wzCheckLine($('#wzCheckCmd'), v.kind, t('w.cmdUsb'), v.short);
  if (wz.usb.ok) wzCheckLine($('#wzCheckPos'), 'ok', t('w.pos'), t('w.posOk'));
  else wzCheckLine($('#wzCheckPos'), '', t('w.pos'), '—');
  if (r.ok) wzCheckLine($('#wzCheckVideo'), 'ok', t('w.video'), t(info.uvcNative ? 'w.videoElsewhere' : 'w.videoUsb'));
  else wzCheckLine($('#wzCheckVideo'), 'bad', t('w.video'), t('w.usbErr'));
  // esito non pieno: si spiega perché e cosa fare
  wzNote(v.kind === 'ok' ? '' : v.text);
  $('#wzUse').disabled = !wz.usb.ok;
}

// RS232: si sceglie la porta nelle Impostazioni, già sul protocollo giusto
$('#wzSerialBtn').addEventListener('click', () => {
  wz.token += 1;
  closeWizard();
  openSettings('camera');
  $('#sProtocol').value = 'visca-serial';
  $('#sProtocol').dispatchEvent(new Event('change'));
});
$('#wzUsbBtn').addEventListener('click', () => wzShowUsb(!wz.usbOpen));
$('#wzUsbDevices').addEventListener('click', (e) => {
  const el = e.target.closest('.device');
  if (el) wzSelectUsb(el.dataset.usb);
});

async function wzUseUsb() {
  const u = wz.usb;
  if (!u || !u.ok) return;
  const btn = $('#wzUse');
  btn.disabled = true;
  try {
    const camera = {
      ...settings.camera, protocol: 'usb', usbDeviceId: u.deviceId, usbLabel: u.label, name: u.label,
    };
    // anteprima dalla stessa camera; su Windows si mette in pausa da sola quando OBS o Zoom la usano
    const preview = { source: 'usb', usbDeviceId: u.deviceId };
    await wzSave({ camera, presetMode: 'app', preview });
    wz.saved = 'usb';
    camFirstAttempt = true;
    stopUsb();
    applyPreviewSource();
    renderCamStatus();
    wzGo(2);
  } catch (e) {
    toast(t('s.notSaved', { error: errMsg(e) }), 'err');
  } finally {
    btn.disabled = false;
  }
}

async function wzSave(partial) {
  const r = await ptz.saveSettings(partial);
  settings = r.settings;
  return settings;
}

async function wzSavePreview(source, rtspUrl) {
  const p = { source };
  if (rtspUrl != null) p.rtspUrl = rtspUrl;
  await wzSave({ preview: p });
  if (source !== 'rtsp') previewState = { state: 'off', detail: '' };
  applyPreviewSource();
  renderWzVideo();
}

$('#wzUse').addEventListener('click', async () => {
  if (wz.mode === 'usb') { await wzUseUsb(); return; }
  const a = wz.analysis;
  if (!a || !a.chosen) return;
  const btn = $('#wzUse');
  btn.disabled = true;
  try {
    const camera = {
      ...settings.camera,
      host: a.host,
      name: wz.name || '',
      protocol: a.chosen.protocol,
      port: a.chosen.port,
      address: 1,
    };
    if (a.cred) { camera.user = a.user; camera.pass = a.pass; } // inseriti nel riquadro e accettati
    const partial = { camera, presetMode: a.needSlot ? 'slot' : 'app' };
    if (wz.rtsp && wz.rtsp.url) partial.preview = { source: 'rtsp', rtspUrl: wz.rtsp.url };
    await wzSave(partial);
    wz.saved = a.host;
    camFirstAttempt = true;
    applyPreviewSource();
    renderCamStatus();
    wzGo(2);
  } catch (e) {
    toast(t('s.notSaved', { error: errMsg(e) }), 'err');
  } finally {
    btn.disabled = false;
  }
});

function renderWzVideo() {
  if (!settings || wz.step !== 2) return;
  const src = settings.preview.source;
  const live = previewState.state === 'live';
  const url = settings.preview.rtspUrl;
  $$('.choice').forEach((c) => c.classList.toggle('sel', c.querySelector('input').checked));
  $('#wzLive').hidden = !live;
  wzCanvas.style.visibility = live ? 'visible' : 'hidden';
  $('#wzNoVideo').classList.toggle('hidden', live);
  $('#wzChangeUrl').hidden = src !== 'rtsp';
  let kind = '';
  let title = '';
  let sub = '';
  if (src === 'none') {
    kind = 'ok'; title = t('w.noVideoChosen');
    const usbWin = settings.camera.protocol === 'usb' && info.uvcNative;
    $('#wzNoVideoText').textContent = usbWin ? t('w.usbWinNote') : t('preview.off');
  } else if (src === 'usb') {
    kind = live ? 'ok' : previewState.state === 'error' ? 'bad' : 'busy';
    title = live ? t('w.usbFound') : previewState.state === 'error' ? t('w.usbFail') : t('preview.connecting');
    sub = previewState.state === 'error' ? previewState.detail : '';
    $('#wzNoVideoText').textContent = title;
  } else if (!url) {
    kind = 'warn'; title = t('w.videoMissing');
    $('#wzNoVideoText').textContent = t('w.videoMissingSub');
  } else {
    kind = live ? 'ok' : previewState.state === 'error' ? 'bad' : 'busy';
    title = live ? t('w.videoFound') : previewState.state === 'error' ? t('preview.noSignal') : t('preview.connecting');
    sub = url.replace(/\/\/[^@/]*@/, '//');
    $('#wzNoVideoText').textContent = title;
  }
  $('#wzVideoIcon').innerHTML = { ok: ICONS.check, bad: ICONS.fail, busy: ICONS.spinner, warn: ICONS.warnDot }[kind] || '';
  $('#wzVideoTitle').textContent = title;
  $('#wzVideoUrl').textContent = sub;
  $('#wzVideoUrl').title = sub;
}

$('#wzSources').addEventListener('change', (e) => {
  if (e.target.name === 'wzSrc') wz.sourcePicked = true; // scelta dell'utente: non va più cambiata da sola
  if (e.target.name !== 'wzSrc') return;
  wzSavePreview(e.target.value);
});
$('#wzChangeUrl').addEventListener('click', () => {
  $('#wzUrlBox').hidden = !$('#wzUrlBox').hidden;
  $('#wzRtsp').value = settings.preview.rtspUrl || '';
  if (!$('#wzUrlBox').hidden) $('#wzRtsp').focus();
});
$('#wzTest').addEventListener('click', async () => {
  const url = $('#wzRtsp').value.trim();
  if (!url) return;
  const btn = $('#wzTest');
  btn.disabled = true;
  $('#wzVideoIcon').innerHTML = ICONS.spinner;
  $('#wzVideoTitle').textContent = t('r.testing');
  const r = await ptz.testUrl(url);
  btn.disabled = false;
  if (r.ok) {
    $('#wzUrlBox').hidden = true;
    await wzSavePreview('rtsp', url);
  } else {
    renderWzVideo();
    toast(t('r.fails', { error: r.error || t('cam.error') }), 'err', 6000);
  }
});
$('#wzRtsp').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#wzTest').click(); } });
$('#wzBack').addEventListener('click', () => wzGo(1));
$('#wzContinue').addEventListener('click', () => wzGo(3));

function renderWzReady() {
  const c = settings.camera;
  const src = settings.preview.source;
  const name = c.name ? `<b>${esc(c.name)}</b> · ` : '';
  const where = c.protocol === 'usb' || c.protocol === 'visca-serial' ? '' : `${esc(c.host)} · `; // camera USB: niente indirizzo IP
  const lines = [
    `${t('w.sumCamera')} ${name}${where}${esc(PROTOCOL_DESC[c.protocol] || c.protocol)}`,
    esc(src === 'rtsp' ? t('w.sumRtsp') : src === 'usb' ? t('w.sumUsb') : t('w.sumNone')),
    settings.presetMode === 'slot' ? esc(t('w.sumSlot')) : t('w.sumApp', { user: `<b>${esc(info.user)}</b>` }),
  ];
  $('#wzSummary').innerHTML = lines.map((l) => `<div class="line">${ICONS.check}<span>${l}</span></div>`).join('');
  $('#wzReadyLead').textContent = src === 'none' ? t('w.readyLeadNoVideo') : t('w.readyLead');
  $('#wzCalib').hidden = c.protocol === 'onvif'; // la taratura è per VISCA e USB
}

$('#wzFirstPreset').addEventListener('click', () => { closeWizard(); openEditor(); });
// taratura proposta alla fine del primo avvio: si apre la sezione, la conferma resta quella di sempre
$('#wzCalib').addEventListener('click', () => {
  closeWizard();
  openSettings('camera');
  requestAnimationFrame(() => {
    $('#sCalib').scrollIntoView({ block: 'center', behavior: 'smooth' });
    startCalib();
  });
});
$('#wzObs').addEventListener('click', () => { closeWizard(); openSettings('external'); });
$('#wzReduced').addEventListener('click', () => { closeWizard(); openSettings('general'); });
$('#wzOpen').addEventListener('click', () => closeWizard());

// ---------------------------------------------------------------------------
// Avvio

function renderAll() {
  renderCamStatus();
  renderPresets();
  renderPreviewState();
}

(async () => {
  const s = await ptz.init();
  settings = s.settings;
  renderDevPill();
  presets = s.presets || [];
  activeId = s.activeId || null;
  info = s.info;
  window.I18N.setLang(info.lang);
  document.documentElement.lang = info.lang;
  if (info.platform === 'darwin') {
    document.body.classList.add('mac');
    const acc = document.querySelector('[data-i18n="g.winAccount"]');
    if (acc) acc.dataset.i18n = 'g.macAccount';
  }
  window.UI.applyI18n(t);
  setWindowTitle(t('app.name'));
  renderMaximized(!!info.maximized);
  camState = s.camStatus;
  previewState = s.previewStatus;
  $('#account').textContent = info.user;
  bindSlider('recallSpeed', 'recallSpeed');
  setAfUi(true);
  applyView(s.view);
  applyPreviewSource();
  renderAll();

  ptz.onCamStatus((st) => {
    const was = camState.state;
    camState = st;
    renderCamStatus();
    renderPreviewState();
    if (was === 'connected' && st.state !== 'connected') toast(t('cam.toast', { detail: st.detail || t('cam.lost') }), 'warn');
  });
  // avvisi della camera (richiamo arrivato fuori tolleranza, inquadratura incompleta…): restano a
  // schermo abbastanza per leggerli
  ptz.onCamLog((m) => toast(m, 'warn', Math.min(12000, Math.max(3800, String(m).length * 70))));
  ptz.onHotkey((h) => {
    if (h.type === 'stop') resetManualUi(); // lo stop è già partito: si sistema solo l'interfaccia
  });
  // inquadratura richiamata da OBS, Stream Deck, tasti globali, vista laterale o da questa finestra
  ptz.onActive((id) => {
    if (id !== activeId) { if (id && !editor) watchThumb(id); else stopThumbWatch(); }
    activeId = id;
    const p = presets.find((x) => x.id === id);
    if (p && p.pos && p.pos.focusAuto !== undefined) setAfUi(p.pos.focusAuto !== false);
    if (!editor) renderPresets(); else renderCompactList();
  });
  ptz.onApiStatus((st) => renderApiStatus(st));
  renderUpdate(s.update || null);
  ptz.onUpdateStatus((st) => renderUpdate(st));
  ptz.onSettingsChanged((s2) => {
    setTimeout(() => { if (!editor) renderPresets(); }, 0); // tasti cambiati: etichette sulle miniature
    const devBefore = !!(settings.api && settings.api.dev);
    settings = s2;
    renderSpeeds();
    renderDevPill(); // modalità sviluppo spenta dalla rete
    // spenta dalla rete con le Impostazioni aperte: l'interruttore lo segue (salvando non si riaccende)
    const devNow = !!(settings.api && settings.api.dev);
    if (devNow !== devBefore && document.body.classList.contains('settings-open') && $('#xDev').checked === devBefore) {
      const clean = formSignature() === settingsSnapshot;
      $('#xDev').checked = devNow;
      if (clean) settingsSnapshot = formSignature(); // nessun'altra modifica: niente «uscire senza salvare?»
      renderDevBox();
    }
    // taratura finita o eliminata mentre le Impostazioni sono aperte: stato e velocità aggiornati
    if (document.body.classList.contains('settings-open')) { renderCalib(); renderMotion(); }
  });
  ptz.onCalibProgress((p) => renderCalibProgress(p));
  ptz.onViewChanged((v) => applyView(v));
  ptz.onMaximized((on) => renderMaximized(on));
  ptz.onCamManual(() => markManual()); // comandi manuali da OBS, Stream Deck, indirizzi web
  renderSpeeds();
  camApps = Array.isArray(s.camApps) ? s.camApps : [];
  ptz.onCamApps((list) => {
    camApps = Array.isArray(list) ? list : [];
    applyPreviewSource();
  });

  // primo avvio di questo account: la procedura guidata trova la telecamera
  const wizard = !camConfigured(settings.camera);
  if (wizard) {
    if (view.mode !== 'full') applyView(await ptz.setView('full'));
    openWizard();
  }
  // novità dopo un aggiornamento (mai sopra la procedura guidata)
  startWhatsNew(wizard);
  ptz.onWhatsNewOpen(() => {
    if (document.body.classList.contains('wizard-open') || editor) return;
    if (document.body.classList.contains('settings-open')) closeSettings();
    reopenWhatsNew();
  });
})();
