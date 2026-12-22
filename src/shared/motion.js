/* Velocità di «Lento» e «Veloce» e profilo della camera (taratura).
 * Usato dal processo principale (require) e dall'interfaccia (window.MOTION), così le due parti
 * usano gli stessi valori. Tutto qui è puro: si prova con test/motion.test.js.
 *
 * Le velocità sono frazioni da 0 a 1 (come i comandi move/zoom dei driver). Per VISCA la frazione
 * diventa la velocità della camera: pan = frazione × 24, tilt = frazione × 20, zoom = frazione × 7.
 *
 * Da dove viene il valore usato, in ordine:
 *   1. la regolazione a mano in Impostazioni › Telecamera (settings.motion[chiave camera]);
 *   2. il profilo misurato dalla taratura (settings.camProfiles[chiave camera].speeds);
 *   3. i valori prudenti qui sotto (DEFAULTS).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MOTION = api;
}(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  const VISCA_PAN_MAX = 0x18; // 24
  const VISCA_TILT_MAX = 0x14; // 20
  const VISCA_ZOOM_MAX = 7;

  // Valori prudenti senza taratura (scelti per le PTZ economiche: Tenveo, PTZOptics, SMTAV e simili).
  // VISCA:
  //  - Lento 3/24 e non 1: sulle teste a motore passo-passo economiche le velocità 1–2 spesso non
  //    partono o vanno a scatti (il motore lavora sotto la sua frequenza minima); 3 è la più bassa
  //    che di solito gira continua, circa 2–4 °/s, ancora adatta a centrare.
  //  - Veloce 12/24: metà della corsa di velocità, circa 4 volte il Lento; 24 è troppo per la diretta.
  //  - Zoom Lento 2/7 e Veloce 5/7: le velocità 0–1 dello zoom su queste camere spesso non partono.
  // ONVIF: la velocità è una frazione della massima; sotto ~0,05 molte camere non si muovono.
  // USB: Lento sotto 0,04 = passi minimi ravvicinati (la velocità minima della Tenveo via USB è
  //   troppo alta per centrare); Veloce 0,12 come nella 1.5.6.
  const DEFAULTS = {
    visca: { moveSlow: 3 / VISCA_PAN_MAX, moveFast: 12 / VISCA_PAN_MAX, zoomSlow: 2 / VISCA_ZOOM_MAX, zoomFast: 5 / VISCA_ZOOM_MAX },
    onvif: { moveSlow: 0.05, moveFast: 0.2, zoomSlow: 0.25, zoomFast: 0.7 },
    usb: { moveSlow: 0.03, moveFast: 0.12, zoomSlow: 0.15, zoomFast: 0.7 },
  };
  const KEYS = ['moveSlow', 'moveFast', 'zoomSlow', 'zoomFast'];

  // USB: sotto questa velocità la tenuta va a passi minimi (stesso valore del driver)
  const USB_STEP_BELOW = 0.04;

  function family(protocol) {
    if (protocol === 'usb') return 'usb';
    if (protocol === 'onvif') return 'onvif';
    return 'visca';
  }

  // stessa chiave di «Centra qui» (shared/center.js): protocollo + indirizzo, o nome USB
  function camKey(cam) {
    const c = cam || {};
    if (c.protocol === 'usb') return `usb|${c.usbLabel || c.usbDeviceId || ''}`.slice(0, 160);
    if (c.protocol === 'visca-serial') return `visca-serial|${c.serialPath || ''}`.slice(0, 160);
    return `${c.protocol || ''}|${c.host || ''}:${c.port || ''}`.slice(0, 160);
  }

  const validFrac = (v) => num(v) && v > 0 && v <= 1;

  function profileFor(settings) {
    const s = settings || {};
    const p = (s.camProfiles || {})[camKey(s.camera)];
    return p && typeof p === 'object' ? p : null;
  }

  function manualFor(settings) {
    const s = settings || {};
    const m = (s.motion || {})[camKey(s.camera)];
    return m && typeof m === 'object' ? m : {};
  }

  // { family, move: { slow, fast }, zoom: { slow, fast }, from: { moveSlow: 'manual'|'profile'|'default', … } }
  function resolveSpeeds(settings) {
    const s = settings || {};
    const fam = family(s.camera && s.camera.protocol);
    const base = DEFAULTS[fam];
    const prof = profileFor(s);
    const ps = (prof && prof.speeds) || {};
    const man = manualFor(s);
    const from = {};
    const val = {};
    for (const k of KEYS) {
      if (validFrac(man[k])) { val[k] = man[k]; from[k] = 'manual'; } else if (validFrac(ps[k])) { val[k] = ps[k]; from[k] = 'profile'; } else { val[k] = base[k]; from[k] = 'default'; }
    }
    return {
      family: fam,
      move: { slow: val.moveSlow, fast: val.moveFast },
      zoom: { slow: val.zoomSlow, fast: val.zoomFast },
      from,
    };
  }

  // Regolazione a mano: per VISCA i passi sono le velocità della camera (1–24, zoom 0–7),
  // altrove percentuali (1–100). toFrac/fromFrac convertono tra il valore dello slider e la frazione.
  function scale(fam, kind) {
    if (fam === 'visca' && kind === 'zoom') {
      return { min: 1, max: VISCA_ZOOM_MAX, toFrac: (v) => clamp(v, 0, VISCA_ZOOM_MAX) / VISCA_ZOOM_MAX, fromFrac: (f) => clamp(Math.round(f * VISCA_ZOOM_MAX), 1, VISCA_ZOOM_MAX), unit: 'visca' };
    }
    if (fam === 'visca') {
      return { min: 1, max: VISCA_PAN_MAX, toFrac: (v) => clamp(v, 1, VISCA_PAN_MAX) / VISCA_PAN_MAX, fromFrac: (f) => clamp(Math.round(f * VISCA_PAN_MAX), 1, VISCA_PAN_MAX), unit: 'visca' };
    }
    return { min: 1, max: 100, toFrac: (v) => clamp(v, 1, 100) / 100, fromFrac: (f) => clamp(Math.round(f * 100), 1, 100), unit: 'pct' };
  }

  // velocità VISCA usate dal driver per una frazione (stessi conti di visca.js)
  function viscaSpeeds(f) {
    const a = Math.abs(f);
    return {
      pan: clamp(Math.round(a * VISCA_PAN_MAX), 1, VISCA_PAN_MAX),
      tilt: clamp(Math.round(a * VISCA_TILT_MAX), 1, VISCA_TILT_MAX),
      zoom: clamp(Math.round(a * VISCA_ZOOM_MAX), 0, VISCA_ZOOM_MAX),
    };
  }

  // Lento USB a passi: cadenza in ms dalla velocità (più bassa = passi più distanziati).
  // 0,03 → 267 ms (circa 4 passi al secondo).
  function usbStepCadence(v) {
    const a = Math.abs(v) || 0.03;
    return clamp(Math.round(8 / a), 100, 1000);
  }

  // Profilo valido (salvato dalla taratura): solo i campi conosciuti, numeri controllati
  function cleanProfile(p) {
    if (!p || typeof p !== 'object') return null;
    const out = { v: 1, at: typeof p.at === 'string' ? p.at.slice(0, 40) : '', family: p.family === 'usb' ? 'usb' : 'visca' };
    const sp = {};
    for (const k of KEYS) if (p.speeds && validFrac(p.speeds[k])) sp[k] = p.speeds[k];
    out.speeds = sp;
    const pos = (o, max) => {
      const r = {};
      for (const k of ['pan', 'tilt', 'zoom']) if (o && num(o[k]) && o[k] > 0 && o[k] <= max) r[k] = o[k];
      return r;
    };
    out.step = pos(p.step, 1e6);
    out.tol = pos(p.tol, 1e6);
    out.backlash = pos(p.backlash, 1e6); // gioco meccanico visto nelle letture (allunga il passaggio oltre)
    const order = p.recall && p.recall.order;
    out.recall = { order: ['auto', 'parallel', 'seq', 'zoomFirst', 'moveFirst'].includes(order) ? order : 'auto' };
    if (num(p.pulseMs) && p.pulseMs > 0 && p.pulseMs <= 2000) out.pulseMs = Math.round(p.pulseMs);
    if (num(p.arriveMs) && p.arriveMs > 0) out.arriveMs = Math.round(p.arriveMs);
    if (typeof p.completions === 'string') out.completions = p.completions.slice(0, 20);
    if (p.usb && typeof p.usb === 'object') {
      out.usb = {
        slowMode: p.usb.slowMode === 'speed' ? 'speed' : 'steps',
        stepMs: num(p.usb.stepMs) ? clamp(Math.round(p.usb.stepMs), 50, 2000) : undefined,
      };
      // camere «eco» (1.5.10): pan/tilt letti = ultimo comando; tempi per i comandi a tempo
      if (typeof p.usb.echo === 'boolean') out.usb.echo = p.usb.echo;
      if (num(p.usb.latencyMs)) out.usb.latencyMs = clamp(Math.round(p.usb.latencyMs), 50, 3000);
      if (p.usb.speed && typeof p.usb.speed === 'object') {
        const sp2 = {};
        for (const k of ['pan', 'tilt']) if (num(p.usb.speed[k]) && p.usb.speed[k] > 0.001 && p.usb.speed[k] <= 2) sp2[k] = p.usb.speed[k];
        if (Object.keys(sp2).length) out.usb.speed = sp2;
      }
      if (num(p.usb.zoomFullS) && p.usb.zoomFullS > 0 && p.usb.zoomFullS < 120) out.usb.zoomFullS = Math.round(p.usb.zoomFullS * 10) / 10;
    }
    if (p.summary && typeof p.summary === 'object') out.summary = JSON.parse(JSON.stringify(p.summary));
    return out;
  }

  return {
    DEFAULTS, KEYS, USB_STEP_BELOW, VISCA_PAN_MAX, VISCA_TILT_MAX, VISCA_ZOOM_MAX,
    family, camKey, resolveSpeeds, profileFor, manualFor, scale, viscaSpeeds, usbStepCadence, cleanProfile,
  };
}));
