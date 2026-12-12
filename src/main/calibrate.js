'use strict';
// Taratura automatica (1.5.7): «mappa» come la camera si lascia comandare davvero, leggendo la
// posizione, e ne ricava il profilo usato da Lento/Veloce, clic delle frecce e richiamo.
// LA CAMERA SI MUOVE: parte solo su richiesta esplicita (Impostazioni › Telecamera). Qualsiasi
// comando (STOP, Esc, frecce, un richiamo) la interrompe subito: cancelled() diventa vero.
// Alla fine riporta la camera dov'era.
//
// VISCA misura: velocità vera di pan, tilt e zoom per ogni valore (e se il movimento è regolare),
// passo minimo che muove la testa, impulso minimo, se la camera accetta zoom e movimento insieme,
// messaggi di arrivo (Completion), gioco meccanico visibile nelle letture, precisione d'arrivo.
// USB misura: passo minimo, tempo di un passo, velocità minima vera (comandi a velocità, se ci
// sono), se accetta tutti gli assi in un comando, precisione d'arrivo.

const { t } = require('../shared/i18n');
const MOTION = require('../shared/motion');
const { cancelledError } = require('./visca');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v) => typeof v === 'number' && Number.isFinite(v);

const TIMING = {
  sampleMs: 100, // lettura durante una prova di velocità
  driveMs: 600, // durata di una prova di velocità pan/tilt
  zoomMs: 400, // durata di una prova di velocità dello zoom
  settleMs: 4000, // tempo massimo per vedere la testa ferma
  settleGapMs: 120,
};

// --------------------------------------------------------------------------------------------
// VISCA

async function calibrateVisca(cam, { cancelled, progress, timing }) {
  const tm = { ...TIMING, ...(timing || {}) };
  const check = () => { if (cancelled()) throw cancelledError(); };
  check.cancelled = cancelled;
  const rep = {
    family: 'visca', when: new Date().toISOString(), pan: [], tilt: [], zoom: [], step: {}, pulse: [], recall: [], backlash: {}, repeat: [], completions: [], notes: [],
  };
  const comp = [];
  const onRx = (m) => { if (m.length === 3 && (m[1] & 0xf0) === 0x50) comp.push(Date.now()); };
  cam.t.on('rx', onRx);
  const readAll = async () => ({ ...(await cam.readPT(true)), zoom: await cam.readZoom(true) });
  const settle = async (maxMs = tm.settleMs) => {
    const end = Date.now() + maxMs;
    let prev = null;
    let r = null;
    while (Date.now() < end) {
      check();
      try {
        // eslint-disable-next-line no-await-in-loop
        r = await readAll();
      } catch (_) { r = null; }
      if (r && prev && r.pan === prev.pan && r.tilt === prev.tilt && r.zoom === prev.zoom) return r;
      prev = r;
      // eslint-disable-next-line no-await-in-loop
      await sleep(tm.settleGapMs);
    }
    return r || prev;
  };
  const stopPT = () => cam.driveRaw(1, 1, 0x03, 0x03);

  try {
    progress(0.01, t('cal.ph.start'));
    let start;
    try { start = await readAll(); } catch (_) { throw new Error(t('cal.noPosition')); }
    start = await settle();
    if (!start) throw new Error(t('cal.noPosition'));
    rep.start = start;
    const D = start.digits;
    const back = async (to) => {
      // ritorno verificato (stesso meccanismo del richiamo, arrivo dallo stesso verso)
      await cam._goGroup(['zoom'], { ...to, digits: D, ps: 12, ts: 10 }, check);
      await cam._goPT({ ...to, digits: D, ps: 12, ts: 10, approach: { pan: 1, tilt: 1 } }, await cam.readPT(true), check);
    };

    // 1–2. velocità di pan e tilt: avanti e indietro, letture ogni 100 ms (regolare = niente pause)
    const speedTest = async (axis, list, p0, p1) => {
      let dir = 1;
      for (let i = 0; i < list.length; i += 1) {
        const v = list[i];
        progress(p0 + ((p1 - p0) * i) / list.length, t(`cal.ph.${axis}`, { v }));
        // eslint-disable-next-line no-await-in-loop
        const a = await settle(2000);
        const samples = [a[axis]];
        if (axis === 'pan') cam.driveRaw(v, 1, dir > 0 ? 0x02 : 0x01, 0x03);
        else cam.driveRaw(1, v, 0x03, dir > 0 ? 0x01 : 0x02);
        const t0 = Date.now();
        while (Date.now() - t0 < tm.driveMs) {
          // eslint-disable-next-line no-await-in-loop
          await sleep(tm.sampleMs);
          if (cancelled()) { stopPT(); check(); }
          // eslint-disable-next-line no-await-in-loop
          try { samples.push((await cam.readPT(true))[axis]); } catch (_) { /* lettura persa */ }
        }
        stopPT();
        // eslint-disable-next-line no-await-in-loop
        const b = await settle(2000);
        const delta = b[axis] - a[axis];
        const incs = samples.slice(1).map((x, j) => x - samples[j]).slice(1); // il primo tratto è la partenza
        const still = incs.filter((x) => Math.abs(x) < 1).length;
        const regular = Math.abs(delta) >= 2 && incs.length > 0 && still / incs.length <= 0.25;
        rep[axis].push({ v, dir, delta, speed: Math.round(Math.abs(delta) / (tm.driveMs / 1000)), regular, samples });
        dir = -dir;
      }
    };
    await speedTest('pan', [1, 2, 3, 4, 5, 6, 8, 10, 12, 16], 0.03, 0.22);
    await speedTest('tilt', [1, 2, 3, 4, 5, 6, 8, 10, 12], 0.22, 0.38);
    await back(start);

    // 3. velocità dello zoom 0–7
    {
      let dir = 1;
      for (let p = 0; p <= 7; p += 1) {
        progress(0.38 + (0.1 * p) / 8, t('cal.ph.zoom', { v: p }));
        // eslint-disable-next-line no-await-in-loop
        const a = await settle(2000);
        const samples = [a.zoom];
        cam.zoomRaw(dir, p);
        const t0 = Date.now();
        while (Date.now() - t0 < tm.zoomMs) {
          // eslint-disable-next-line no-await-in-loop
          await sleep(tm.sampleMs);
          if (cancelled()) { cam.zoomRaw(0); check(); }
          // eslint-disable-next-line no-await-in-loop
          try { samples.push(await cam.readZoom(true)); } catch (_) { /* lettura persa */ }
        }
        cam.zoomRaw(0);
        // eslint-disable-next-line no-await-in-loop
        const b = await settle(2000);
        const delta = b.zoom - a.zoom;
        const incs = samples.slice(1).map((x, j) => x - samples[j]).slice(1);
        const still = incs.filter((x) => Math.abs(x) < 1).length;
        rep.zoom.push({ v: p, dir, delta, regular: Math.abs(delta) >= 8 && incs.length > 0 && still / incs.length <= 0.25 });
        // a zoom tutto stretto o tutto largo si cambia verso
        if (b.zoom > 0x3800) dir = -1; else if (b.zoom < 0x0400) dir = 1; else dir = -dir;
      }
    }
    await back(start);

    // velocità scelte: Lento = la più bassa regolare, Veloce = ~40% della più alta misurata
    const pick = (list, fallback) => {
      const ok = list.filter((x) => x.regular);
      if (!ok.length) return { slow: fallback.slow, fast: fallback.fast };
      const slow = ok[0].v;
      const max = Math.max(...list.map((x) => x.speed || 0));
      const fastRow = ok.find((x) => x.v >= slow + 2 && x.speed >= 0.4 * max) || ok[ok.length - 1];
      return { slow, fast: Math.max(fastRow.v, slow + 1) };
    };
    const pp = pick(rep.pan, { slow: 3, fast: 12 });
    const tp = pick(rep.tilt, { slow: 3, fast: 10 });
    const zr = rep.zoom.filter((x) => x.regular);
    const zSlow = zr.length ? zr[0].v : 2;
    const zFast = clamp(Math.max(zSlow + 2, 5), 1, 7);
    let moveSlow = pp.slow / MOTION.VISCA_PAN_MAX;
    while (MOTION.viscaSpeeds(moveSlow).tilt < tp.slow && moveSlow < 1) moveSlow += 1 / MOTION.VISCA_PAN_MAX;
    const moveFast = Math.max(pp.fast / MOTION.VISCA_PAN_MAX, moveSlow + 1 / MOTION.VISCA_PAN_MAX);
    const speeds = {
      moveSlow: Math.min(1, moveSlow),
      moveFast: Math.min(1, moveFast),
      zoomSlow: zSlow === 0 ? 0.05 : zSlow / MOTION.VISCA_ZOOM_MAX,
      zoomFast: zFast / MOTION.VISCA_ZOOM_MAX,
    };
    const slowSp = MOTION.viscaSpeeds(speeds.moveSlow);

    // 4. passo minimo (posizione assoluta, verificato)
    for (const axis of ['pan', 'tilt']) {
      progress(axis === 'pan' ? 0.5 : 0.54, t('cal.ph.step'));
      for (let inc = 1; inc <= 128; inc *= 2) {
        // eslint-disable-next-line no-await-in-loop
        const a = await settle(2000);
        const to = { pan: a.pan, tilt: a.tilt };
        to[axis] += inc;
        const t0 = Date.now();
        // eslint-disable-next-line no-await-in-loop
        await cam.absPT(to.pan, to.tilt, D, slowSp.pan, slowSp.tilt, cancelled);
        // eslint-disable-next-line no-await-in-loop
        const b = await settle(1500);
        if (b[axis] !== a[axis]) { rep.step[axis] = { inc, ms: Date.now() - t0, moved: b[axis] - a[axis] }; break; }
      }
    }
    await back(start);

    // 5. impulso minimo a velocità Lento (per le camere che a volte non danno la posizione)
    progress(0.58, t('cal.ph.pulse'));
    for (const ms of [60, 100, 150, 250, 400]) {
      // eslint-disable-next-line no-await-in-loop
      const a = await settle(2000);
      cam.driveRaw(slowSp.pan, 1, 0x02, 0x03);
      // eslint-disable-next-line no-await-in-loop
      await sleep(ms);
      stopPT();
      // eslint-disable-next-line no-await-in-loop
      const b = await settle(2000);
      rep.pulse.push({ ms, delta: b.pan - a.pan });
      if (b.pan !== a.pan) break;
    }
    await back(start);

    // 6. zoom e movimento insieme? (pan/tilt e subito dopo lo zoom, come fino alla 1.5.6)
    const T = {
      pan: start.pan + 300, tilt: start.tilt + 100, zoom: start.zoom > 0x2000 ? start.zoom - 0x1000 : start.zoom + 0x1000,
    };
    let parallelOk = 0;
    for (let rep2 = 0; rep2 < 2; rep2 += 1) {
      progress(0.62 + rep2 * 0.06, t('cal.ph.recall'));
      const c0 = comp.length;
      const t0 = Date.now();
      // eslint-disable-next-line no-await-in-loop
      await cam.absPT(T.pan, T.tilt, D, 16, 14, cancelled);
      // eslint-disable-next-line no-await-in-loop
      await sleep(120);
      // eslint-disable-next-line no-await-in-loop
      await cam.absZoom(T.zoom, cancelled);
      // eslint-disable-next-line no-await-in-loop
      const r = await settle(10000);
      const ms = Date.now() - t0;
      const err = { pan: r.pan - T.pan, tilt: r.tilt - T.tilt, zoom: r.zoom - T.zoom };
      const ok = Math.abs(err.pan) <= 8 && Math.abs(err.tilt) <= 8 && Math.abs(err.zoom) <= 64;
      if (ok) parallelOk += 1;
      rep.recall.push({ variant: 'insieme', ms, err, ok });
      rep.completions.push(comp.slice(c0).map((x) => x - t0));
      // eslint-disable-next-line no-await-in-loop
      await back(start);
    }
    const order = parallelOk === 2 ? 'parallel' : 'auto';
    const all = rep.completions.flat();
    const completions = !all.length ? 'none' : (all.some((x) => x > 400) ? 'arrival' : 'immediate');

    // 7. gioco meccanico visibile nelle letture: stesso punto da sinistra e da destra (comando semplice)
    progress(0.76, t('cal.ph.backlash'));
    const P = { pan: start.pan + 150, tilt: start.tilt + 50 };
    const land = {};
    for (const side of [-1, 1]) {
      // eslint-disable-next-line no-await-in-loop
      await cam.absPT(P.pan + side * 200, P.tilt + side * 80, D, 12, 10, cancelled);
      // eslint-disable-next-line no-await-in-loop
      await settle(8000);
      // eslint-disable-next-line no-await-in-loop
      await cam.absPT(P.pan, P.tilt, D, slowSp.pan + 2, slowSp.tilt + 2, cancelled);
      // eslint-disable-next-line no-await-in-loop
      land[side] = await settle(8000);
    }
    rep.backlash = { pan: Math.abs(land[1].pan - land[-1].pan), tilt: Math.abs(land[1].tilt - land[-1].tilt), fromLeft: land[-1], fromRight: land[1] };

    // 8. precisione: lo stesso punto da tre partenze diverse, comando semplice
    const starts = [{ pan: -250, tilt: -60 }, { pan: 250, tilt: 60 }, { pan: 0, tilt: 120 }];
    for (let i = 0; i < starts.length; i += 1) {
      progress(0.82 + i * 0.04, t('cal.ph.repeat'));
      const s = starts[i];
      // eslint-disable-next-line no-await-in-loop
      await cam.absPT(T.pan + s.pan, T.tilt + s.tilt, D, 14, 12, cancelled);
      // eslint-disable-next-line no-await-in-loop
      await settle(8000);
      // eslint-disable-next-line no-await-in-loop
      await cam.absPT(T.pan, T.tilt, D, 14, 12, cancelled);
      // eslint-disable-next-line no-await-in-loop
      const r = await settle(8000);
      rep.repeat.push({ pan: r.pan - T.pan, tilt: r.tilt - T.tilt });
    }
    const spread = (k) => Math.max(...rep.repeat.map((x) => Math.abs(x[k])), 0);
    const tol = {
      pan: clamp(spread('pan') + 1, 2, 32),
      tilt: clamp(spread('tilt') + 1, 2, 32),
      zoom: 32,
    };
    const backlash = {};
    for (const k of ['pan', 'tilt']) if (rep.backlash[k] > tol[k]) backlash[k] = rep.backlash[k];

    // 9. ritorno al punto di partenza
    progress(0.95, t('cal.ph.back'));
    await back(start);
    rep.end = await settle();

    const profile = MOTION.cleanProfile({
      at: rep.when,
      family: 'visca',
      speeds,
      step: { pan: rep.step.pan && rep.step.pan.inc, tilt: rep.step.tilt && rep.step.tilt.inc },
      tol,
      recall: { order },
      pulseMs: (rep.pulse.find((x) => x.delta) || {}).ms,
      arriveMs: Math.max(...rep.recall.map((x) => x.ms)),
      completions,
      backlash,
      summary: {
        panSlow: pp.slow, panFast: pp.fast, tiltSlow: tp.slow, tiltFast: tp.fast, zoomSlow: zSlow, zoomFast: zFast,
        order, tol: Math.max(tol.pan, tol.tilt), backlash: Math.max(rep.backlash.pan, rep.backlash.tilt),
        backlashSeen: Object.keys(backlash).length > 0, step: rep.step.pan ? rep.step.pan.inc : null, completions,
      },
    });
    progress(1, '');
    return { profile, report: rep };
  } finally {
    cam.t.removeListener('rx', onRx);
  }
}

// --------------------------------------------------------------------------------------------
// USB

// Camere USB (1.5.10): prima si guarda se la lettura di pan è solo l'eco del comando (Tenveo):
// in quel caso le misure basate sulle letture non hanno senso e si misura solo lo zoom (lettura vera).
async function calibrateUsb(cam, o) {
  const { cancelled, progress } = o;
  const check = () => { if (cancelled() || !cam.ready) throw cancelledError(); };
  const read = async () => cam.link.settings();
  if (!cam.axes.pan || !cam.axes.tilt) throw new Error(t('uvc.zoomOnly'));
  progress(0.02, t('cal.ph.echo'));
  const wasEcho = cam.echo;
  cam.echo = true; // la prova va fatta con i comandi a tempo (un asse, mai mentre si muove)
  let echo;
  let probe;
  try {
    await cam._echoWait(check);
    await cam._idle();
    const a0 = await read();
    check();
    if (!a0 || !num(a0.pan)) throw new Error(t('cal.noPosition'));
    const ax = cam.axes.pan;
    const span = ax.max - ax.min;
    const q = (v) => require('../shared/uvc-caps').quantize(ax, clamp(v, ax.min, ax.max));
    const dir = a0.pan + span * 0.05 <= ax.max ? 1 : -1;
    const target = q(a0.pan + dir * span * 0.05);
    cam.last.pan = a0.pan;
    cam._echoWant('pan', target);
    await cam._idle(); // il comando è arrivato alla camera
    const t0 = Date.now();
    const r = await read();
    // lettura subito uguale al valore mandato (prima che la testa possa arrivare) = eco
    echo = !!(r && r.pan === target);
    probe = { from: a0.pan, target, read: r && r.pan, ms: Date.now() - t0, echo };
    await cam._echoWait(check, ['pan']);
    cam._echoWant('pan', a0.pan);
    await cam._echoWait(check, ['pan']);
    check();
  } catch (e) {
    cam.echo = wasEcho;
    throw e;
  }
  if (!echo) {
    // la camera dice dove si trova: taratura completa, senza comandi a tempo
    cam.echo = false;
    try {
      const r = await calibrateUsbClassic(cam, o);
      r.profile = MOTION.cleanProfile({ ...r.profile, usb: { ...(r.profile.usb || {}), echo: false } });
      r.report.echoProbe = probe;
      return r;
    } catch (e) {
      cam._applyEcho();
      throw e;
    }
  }
  // camera «eco»: si misura solo lo zoom (da un capo all'altro), poi si rimette com'era
  const rep = { family: 'usb', when: new Date().toISOString(), echoProbe: probe, zoom: [], notes: ['pan/tilt: la lettura è l’eco dell’ultimo comando'] };
  let zoomFullS;
  const z = cam.axes.zoom;
  if (z) {
    progress(0.4, t('cal.ph.zoomTime'));
    const start = await read();
    check();
    const timeTo = async (v) => {
      cam._send({ zoom: v });
      await cam._idle();
      const t0 = Date.now();
      let last = null;
      let since = Date.now();
      let end = t0;
      while (Date.now() - t0 < 20000) {
        check();
        // eslint-disable-next-line no-await-in-loop
        const x = await read();
        if (x && x.zoom !== last) { last = x.zoom; since = Date.now(); end = since; }
        if (Date.now() - since >= 700) break;
        // eslint-disable-next-line no-await-in-loop
        await sleep(80);
      }
      rep.zoom.push({ to: v, final: last, ms: end - t0 });
      return end - t0;
    };
    await timeTo(z.min);
    progress(0.65, t('cal.ph.zoomTime'));
    const ms = await timeTo(z.max);
    zoomFullS = ms > 0 ? ms / 1000 : undefined;
    progress(0.85, t('cal.ph.back'));
    if (start && num(start.zoom)) await timeTo(start.zoom);
  }
  const step = cam.axes.pan.step > 0 ? cam.axes.pan.step : 1;
  const profile = MOTION.cleanProfile({
    at: rep.when,
    family: 'usb',
    speeds: {},
    step: { pan: step, tilt: cam.axes.tilt.step > 0 ? cam.axes.tilt.step : 1 },
    recall: { order: 'auto' },
    usb: { echo: true, slowMode: 'steps', zoomFullS },
    summary: { echo: true, step, zoomS: zoomFullS ? Math.round(zoomFullS * 10) / 10 : null, order: 'auto' },
  });
  progress(1, '');
  return { profile, report: rep };
}

async function calibrateUsbClassic(cam, { cancelled, progress, timing }) {
  const tm = { ...TIMING, ...(timing || {}) };
  const check = () => { if (cancelled() || !cam.ready) throw cancelledError(); };
  const rep = { family: 'usb', when: new Date().toISOString(), step: {}, rel: [], recall: [], repeat: [], notes: [] };
  const read = async () => cam.link.settings();
  const settle = async (maxMs = tm.settleMs) => {
    const end = Date.now() + maxMs;
    let prev = null;
    let r = null;
    while (Date.now() < end) {
      check();
      // eslint-disable-next-line no-await-in-loop
      try { r = await read(); } catch (_) { r = null; }
      if (r && prev && ['pan', 'tilt', 'zoom'].every((k) => r[k] === prev[k])) return r;
      prev = r;
      // eslint-disable-next-line no-await-in-loop
      await sleep(tm.settleGapMs);
    }
    return r || prev;
  };
  progress(0.02, t('cal.ph.start'));
  if (!cam.axes.pan || !cam.axes.tilt) throw new Error(t('uvc.zoomOnly'));
  const start = await settle();
  if (!start || !num(start.pan) || !num(start.tilt)) throw new Error(t('cal.noPosition'));
  rep.start = start;
  const startPos = { kind: 'usb', pan: start.pan, tilt: start.tilt, approach: { pan: 1, tilt: 1 } };
  if (cam.axes.zoom && num(start.zoom)) startPos.zoom = start.zoom;
  const gen = cam.gen;
  const alive = () => !cancelled() && cam.ready && cam.gen === gen;

  // 1. passo minimo (lo stesso del clic) e tempo di un passo
  cam.minInc = {};
  cam.goodInc = {};
  for (const [axis, dx, dy] of [['pan', 1, 0], ['tilt', 0, 1]]) {
    progress(axis === 'pan' ? 0.08 : 0.16, t('cal.ph.step'));
    // eslint-disable-next-line no-await-in-loop
    const a = await settle(2000);
    const t0 = Date.now();
    // eslint-disable-next-line no-await-in-loop
    await cam._stepOnce(dx, dy, alive);
    check();
    // eslint-disable-next-line no-await-in-loop
    const b = await settle(2000);
    rep.step[axis] = { inc: cam.minInc[axis] || cam._minInc(axis), ms: Date.now() - t0, moved: b[axis] - a[axis] };
  }

  // 2. velocità minima vera dei comandi a velocità (Windows), se ci sono
  let slowMode = 'steps';
  if (cam._relOn()) {
    const c = cam.rel.pan;
    const hi = Math.max(Math.abs(c.min), Math.abs(c.max));
    const list = [1, 2, 3, 4, 6, 8].filter((v) => v <= hi);
    let dir = 1;
    for (let i = 0; i < list.length; i += 1) {
      const v = list[i];
      progress(0.24 + (0.3 * i) / list.length, t('cal.ph.rel', { v }));
      // eslint-disable-next-line no-await-in-loop
      const a = await settle(2000);
      // eslint-disable-next-line no-await-in-loop
      await cam.link.rel({ pan: dir * v, tilt: 0 });
      const samples = [a.pan];
      const t0 = Date.now();
      while (Date.now() - t0 < tm.driveMs) {
        // eslint-disable-next-line no-await-in-loop
        await sleep(tm.sampleMs);
        if (cancelled()) { await cam.link.rel({ pan: 0, tilt: 0 }).catch(() => {}); check(); }
        // eslint-disable-next-line no-await-in-loop
        try { samples.push((await read()).pan); } catch (_) { /* lettura persa */ }
      }
      // eslint-disable-next-line no-await-in-loop
      await cam.link.rel({ pan: 0, tilt: 0 }).catch(() => {});
      // eslint-disable-next-line no-await-in-loop
      const b = await settle(2000);
      const incs = samples.slice(1).map((x, j) => x - samples[j]).slice(1);
      const still = incs.filter((x) => x === 0).length;
      rep.rel.push({ v, dir, delta: b.pan - a.pan, speed: Math.abs(b.pan - a.pan) / (tm.driveMs / 1000), regular: b.pan !== a.pan && incs.length > 0 && still / incs.length <= 0.4 });
      dir = -dir;
    }
    cam.lastSendAt = 0;
    cam.syncedAt = 0;
    // Lento a velocità solo se la più bassa è regolare e non più di 1,5 volte i passi di Lento
    const stepSpeed = (rep.step.pan.inc * 1000) / MOTION.usbStepCadence(MOTION.DEFAULTS.usb.moveSlow);
    const low = rep.rel[0];
    if (low && low.regular && low.speed <= 1.5 * stepSpeed) slowMode = 'speed';
    rep.notes.push(`passi di Lento: ${stepSpeed.toFixed(1)} unità/s; velocità minima: ${low ? low.speed.toFixed(1) : '—'} unità/s`);
  }

  // 3. tutti gli assi in un comando? (pan, tilt e zoom insieme)
  progress(0.6, t('cal.ph.recall'));
  const q = (k, v) => require('../shared/uvc-caps').quantize(cam.axes[k], clamp(v, cam.axes[k].min, cam.axes[k].max));
  const span = (k) => cam.axes[k].max - cam.axes[k].min;
  const T = { pan: q('pan', start.pan + span('pan') * 0.08), tilt: q('tilt', start.tilt + span('tilt') * 0.06) };
  if (cam.axes.zoom && num(start.zoom)) T.zoom = q('zoom', start.zoom + (start.zoom > (cam.axes.zoom.min + cam.axes.zoom.max) / 2 ? -1 : 1) * span('zoom') * 0.2);
  let together = 0;
  for (let i = 0; i < 2; i += 1) {
    cam._send({ ...T });
    // eslint-disable-next-line no-await-in-loop
    await cam._idle();
    // eslint-disable-next-line no-await-in-loop
    const r = await settle(8000);
    const ok = Object.keys(T).every((k) => Math.abs(r[k] - T[k]) <= cam._tolOf(k));
    if (ok) together += 1;
    rep.recall.push({ variant: 'insieme', ok, read: r });
    // eslint-disable-next-line no-await-in-loop
    await cam.gotoPosition(startPos, 1, () => cancelled());
  }
  const order = together === 2 ? 'parallel' : 'auto';

  // 4. precisione: lo stesso punto (verificato) da due partenze
  for (const s of [-1, 1]) {
    progress(s < 0 ? 0.75 : 0.85, t('cal.ph.repeat'));
    // eslint-disable-next-line no-await-in-loop
    await cam.gotoPosition({ kind: 'usb', pan: q('pan', T.pan + s * span('pan') * 0.05), tilt: q('tilt', T.tilt + s * span('tilt') * 0.04) }, 1, () => cancelled());
    // eslint-disable-next-line no-await-in-loop
    const r = await cam.gotoPosition({ kind: 'usb', ...T, approach: { pan: 1, tilt: 1 } }, 1, () => cancelled());
    rep.repeat.push(r.misses);
  }

  progress(0.95, t('cal.ph.back'));
  await cam.gotoPosition(startPos, 1, () => cancelled());
  rep.end = await settle();
  const stepMs = Math.max(rep.step.pan.ms, rep.step.tilt.ms);
  const profile = MOTION.cleanProfile({
    at: rep.when,
    family: 'usb',
    speeds: {},
    step: { pan: rep.step.pan.inc, tilt: rep.step.tilt.inc },
    recall: { order },
    usb: { slowMode, stepMs: stepMs > 600 ? Math.round(stepMs * 0.6) : undefined },
    summary: {
      step: rep.step.pan.inc, stepTilt: rep.step.tilt.inc, slowMode, order, cadence: MOTION.usbStepCadence(MOTION.DEFAULTS.usb.moveSlow),
    },
  });
  progress(1, '');
  return { profile, report: rep };
}

async function runCalibration(cam, opts) {
  const o = { progress: () => {}, ...opts };
  if (!cam) throw new Error(t('cal.notConnected'));
  if (cam.state !== 'connected') throw new Error(t('cal.notConnected'));
  if (cam.kind === 'visca') return calibrateVisca(cam, o);
  if (cam.kind === 'usb') return calibrateUsb(cam, o);
  throw new Error(t('cal.unsupported'));
}

module.exports = { runCalibration, calibrateVisca, calibrateUsb, TIMING };
