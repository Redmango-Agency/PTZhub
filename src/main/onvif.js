'use strict';
// Client ONVIF minimale (Device, Media, PTZ, Imaging) senza dipendenze.

const crypto = require('crypto');
const { EventEmitter } = require('events');
const { t } = require('../shared/i18n');

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const NS = [
  'xmlns:s="http://www.w3.org/2003/05/soap-envelope"',
  'xmlns:tds="http://www.onvif.org/ver10/device/wsdl"',
  'xmlns:trt="http://www.onvif.org/ver10/media/wsdl"',
  'xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl"',
  'xmlns:timg="http://www.onvif.org/ver20/imaging/wsdl"',
  'xmlns:tt="http://www.onvif.org/ver10/schema"',
].join(' ');

function xmlEsc(s) {
  return String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}

// Contenuto del primo elemento con quel nome locale (ignora i prefissi di namespace)
function section(xml, name) {
  const re = new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`);
  const m = re.exec(xml);
  return m ? m[1] : null;
}

function sections(xml, name) {
  const re = new RegExp(`<(?:[\\w.-]+:)?${name}((?:\\s[^>]*)?)>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(xml))) out.push({ attrs: m[1], body: m[2] });
  return out;
}

function attr(attrsOrTag, name) {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrsOrTag || '');
  return m ? m[1] : null;
}

function emptyTagAttrs(xml, name) {
  const m = new RegExp(`<(?:[\\w.-]+:)?${name}(\\s[^>]*?)/?>`).exec(xml);
  return m ? m[1] : null;
}

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

function parseDigestChallenge(h) {
  const out = {};
  const re = /(\w+)=(?:"([^"]*)"|([^\s,]+))/g;
  let m;
  while ((m = re.exec(h))) out[m[1].toLowerCase()] = m[2] ?? m[3];
  return out;
}

function digestHeader(ch, { user, pass, method, uri }) {
  const ha1 = md5(`${user}:${ch.realm}:${pass}`);
  const ha2 = md5(`${method}:${uri}`);
  const nc = '00000001';
  const cnonce = crypto.randomBytes(8).toString('hex');
  const qop = ch.qop ? ch.qop.split(',').map((q) => q.trim()).find((q) => q === 'auth') : null;
  const response = qop
    ? md5(`${ha1}:${ch.nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : md5(`${ha1}:${ch.nonce}:${ha2}`);
  let h = `Digest username="${user}", realm="${ch.realm}", nonce="${ch.nonce}", uri="${uri}", response="${response}"`;
  if (ch.opaque) h += `, opaque="${ch.opaque}"`;
  if (qop) h += `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"`;
  if (ch.algorithm) h += `, algorithm=${ch.algorithm}`;
  return h;
}

// GET/POST con supporto Basic/Digest, usato anche dal rilevamento
async function httpRequest(url, { method = 'GET', body, headers = {}, user, pass, timeout = 3000 } = {}) {
  const doFetch = (extra = {}) => fetch(url, {
    method,
    body,
    headers: { ...headers, ...extra },
    signal: AbortSignal.timeout(timeout),
    redirect: 'follow',
  });
  let res = await doFetch();
  if (res.status === 401 && user) {
    const wa = res.headers.get('www-authenticate') || '';
    await res.arrayBuffer().catch(() => {});
    if (/^digest/i.test(wa)) {
      const ch = parseDigestChallenge(wa.replace(/^digest\s+/i, ''));
      const u = new URL(url);
      res = await doFetch({ Authorization: digestHeader(ch, { user, pass, method, uri: u.pathname + u.search }) });
    } else {
      res = await doFetch({ Authorization: 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64') });
    }
  }
  const text = await res.text();
  return { status: res.status, text, headers: res.headers };
}

// Modi di accesso ONVIF, nell'ordine in cui si provano finché non se ne trova uno buono.
// Molte Dahua (e non solo) rifiutano la password giusta per colpa dell'orologio: l'ora che
// dichiarano non è quella con cui controllano la firma (fuso orario o ora legale sbagliati).
//  wsse        firma WS-Security con l'ora UTC dichiarata dalla camera (standard ONVIF)
//  http        solo Digest HTTP, senza firma: non dipende dall'ora
//  wsse-pc     firma con l'ora del PC
//  wsse-local  firma con l'ora locale della camera letta come se fosse UTC
const AUTH_MODES = ['wsse', 'http', 'wsse-pc', 'wsse-local'];
const SAME_CLOCK_MS = 30000; // firme con ore così vicine sono doppioni: un tentativo in meno
const RETRY_BURST_MS = 20000; // dopo un giro fallito, per un po' si fa un solo tentativo (blocco account)
const authHints = new Map(); // "host:porta|utente" -> modo che ha funzionato
let authHintListener = null;

function setAuthHints(obj) {
  authHints.clear();
  for (const [k, v] of Object.entries(obj || {})) if (AUTH_MODES.includes(v)) authHints.set(k, v);
}
function onAuthHint(cb) { authHintListener = cb; }

// utente bloccato dalla camera dopo troppi errori («User locked», «AccountLocked», «locked out»;
// non «Clock skew» né «Blocked»)
const isLocked = (faultText) => /(?:\b|user|account)lock(?:ed|out)\b|\blocked\b/i.test(faultText || '');

// risposta della camera che vuol dire «accesso negato» (password, firma o orologio)
function isAuthFailure(status, faultText) {
  if (status === 401 || status === 403) return true;
  return isLocked(faultText) || /NotAuthori[sz]ed|FailedAuthentication|InvalidSecurity|FailedCheck|MessageExpired|SecurityTokenUnavailable|Unauthori[sz]ed|not\s+authori[sz]ed|authenticat|AccessDenied/i.test(faultText || '');
}

function cancelledError() {
  const e = new Error('cancelled');
  e.code = 'CANCELLED';
  return e;
}

class OnvifClient {
  constructor({ host, port = 80, user = '', pass = '' }) {
    this.host = host;
    this.port = port;
    this.user = user;
    this.pass = pass;
    this.timeOffset = 0; // ora UTC dichiarata dalla camera - ora del PC
    this.localOffset = null; // ora locale della camera (letta come UTC) - ora del PC
    this.authMode = null; // modo di accesso che funziona con questa camera (vedi AUTH_MODES)
    this.authFailedAt = 0;
    this.deviceUrl = `http://${host}:${port}/onvif/device_service`;
    this.mediaUrl = null;
    this.ptzUrl = null;
    this.imagingUrl = null;
    this.profiles = [];
    this.profileToken = null;
    this.videoSourceToken = null;
  }

  // Alcune camere restituiscono XAddr con IP sbagliati: si forza l'host configurato
  fixAddr(addr) {
    try {
      const u = new URL(addr.trim().split(/\s+/)[0]);
      u.hostname = this.host;
      if (!u.port && this.port !== 80) u.port = String(this.port);
      return u.toString();
    } catch (_) {
      return null;
    }
  }

  security(offset = this.timeOffset) {
    if (!this.user) return '';
    const nonce = crypto.randomBytes(16);
    const created = new Date(Date.now() + offset).toISOString().replace(/\.\d+Z$/, 'Z');
    const digest = crypto.createHash('sha1')
      .update(Buffer.concat([nonce, Buffer.from(created), Buffer.from(this.pass)]))
      .digest('base64');
    return '<Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">'
      + `<UsernameToken><Username>${xmlEsc(this.user)}</Username>`
      + `<Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password>`
      + `<Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</Nonce>`
      + `<Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</Created>`
      + '</UsernameToken></Security>';
  }

  hintKey() { return `${this.host}:${this.port}|${this.user}`; }

  offsetFor(mode) {
    if (mode === 'wsse') return this.timeOffset;
    if (mode === 'wsse-pc') return 0;
    if (mode === 'wsse-local') return this.localOffset;
    return null;
  }

  // modi da provare: prima quello che ha già funzionato, poi gli altri senza doppioni
  authModes() {
    const hint = authHints.get(this.hintKey());
    const list = [...new Set([...(hint ? [hint] : []), ...AUTH_MODES])];
    const clocks = [];
    return list.filter((m) => {
      if (m === 'http') return true;
      const off = this.offsetFor(m);
      if (off == null || clocks.some((c) => Math.abs(c - off) < SAME_CLOCK_MS)) return false;
      clocks.push(off);
      return true;
    });
  }

  _settle(mode) {
    this.authMode = mode;
    const key = this.hintKey();
    if ((authHints.get(key) || 'wsse') === mode) return;
    authHints.set(key, mode);
    if (authHintListener) {
      try { authHintListener(Object.fromEntries(authHints)); } catch (_) { /* non essenziale */ }
    }
  }

  async _send(url, body, mode, timeout) {
    const header = mode && mode !== 'http' ? this.security(this.offsetFor(mode)) : '';
    const envelope = `<?xml version="1.0" encoding="UTF-8"?><s:Envelope ${NS}><s:Header>${header}</s:Header><s:Body>${body}</s:Body></s:Envelope>`;
    const res = await httpRequest(url, {
      method: 'POST',
      body: envelope,
      headers: { 'Content-Type': 'application/soap+xml; charset=utf-8' },
      user: this.user,
      pass: this.pass,
      timeout,
    });
    if (res.status >= 400 || /<(?:\w+:)?Fault[\s>]/.test(res.text)) {
      const fault = section(res.text, 'Fault') || res.text;
      const reason = (section(fault, 'Text') || section(fault, 'Reason') || '').replace(/<[^>]+>/g, '').trim() || `HTTP ${res.status}`;
      const err = new Error(`ONVIF: ${reason}`);
      err.status = res.status;
      err.reply = reason;
      err.auth = isAuthFailure(res.status, fault);
      err.locked = err.auth && isLocked(fault);
      throw err;
    }
    return res.text;
  }

  // preAuth: comando che lo standard permette anche senza password (GetCapabilities). Se riesce
  // al primo colpo non prova niente: la camera potrebbe non aver controllato la firma.
  async call(url, body, { auth = true, timeout = 3000, preAuth = false } = {}) {
    if (!auth || !this.user) return this._send(url, body, null, timeout);
    if (this.authMode) return this._send(url, body, this.authMode, timeout);
    const burst = Date.now() - this.authFailedAt < RETRY_BURST_MS;
    const modes = burst ? this.authModes().slice(0, 1) : this.authModes();
    let first = null;
    for (const mode of modes) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const text = await this._send(url, body, mode, timeout);
        if (!preAuth || first) this._settle(mode);
        return text;
      } catch (e) {
        if (!e.auth || e.locked) throw e;
        if (!first) first = e;
      }
    }
    this.authFailedAt = Date.now();
    throw first;
  }

  async init() {
    this.authMode = null; // a ogni collegamento si ricontrolla (password o orologio possono essere cambiati)
    try {
      const t = await this.call(this.deviceUrl, '<tds:GetSystemDateAndTime/>', { auth: false });
      const read = (name) => {
        const x = section(t, name);
        if (!x) return null;
        const n = (k) => parseInt(section(x, k), 10);
        const ms = Date.UTC(n('Year'), n('Month') - 1, n('Day'), n('Hour'), n('Minute'), n('Second'));
        return Number.isNaN(ms) ? null : ms - Date.now();
      };
      const utc = read('UTCDateTime');
      if (utc != null) this.timeOffset = utc;
      this.localOffset = read('LocalDateTime');
    } catch (_) { /* non tutte le camere lo espongono senza autenticazione */ }

    const caps = await this.call(this.deviceUrl, '<tds:GetCapabilities><tds:Category>All</tds:Category></tds:GetCapabilities>', { preAuth: true });
    const pick = (name) => {
      const s = section(caps, name);
      const x = s ? section(s, 'XAddr') : null;
      return x ? this.fixAddr(x) : null;
    };
    this.mediaUrl = pick('Media');
    this.ptzUrl = pick('PTZ');
    this.imagingUrl = pick('Imaging');
    if (!this.mediaUrl) throw new Error(t('onvif.noMedia'));

    const prof = await this.call(this.mediaUrl, '<trt:GetProfiles/>');
    this.profiles = sections(prof, 'Profiles').map((p) => ({
      token: attr(p.attrs, 'token'),
      name: section(p.body, 'Name'),
      hasPtz: /PTZConfiguration/.test(p.body),
      sourceToken: section(section(p.body, 'VideoSourceConfiguration') || '', 'SourceToken'),
      width: parseInt(section(section(p.body, 'Resolution') || '', 'Width'), 10) || null,
      height: parseInt(section(section(p.body, 'Resolution') || '', 'Height'), 10) || null,
    }));
    const main = this.profiles.find((p) => p.hasPtz) || this.profiles[0];
    if (!main) throw new Error(t('onvif.noProfile'));
    this.profileToken = main.token;
    this.videoSourceToken = main.sourceToken;
    if (!this.ptzUrl) throw new Error(t('onvif.noPtz'));
  }

  async streamUris() {
    const out = [];
    for (const p of this.profiles) {
      try {
        const r = await this.call(this.mediaUrl,
          '<trt:GetStreamUri><trt:StreamSetup><tt:Stream>RTP-Unicast</tt:Stream><tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport></trt:StreamSetup>'
          + `<trt:ProfileToken>${xmlEsc(p.token)}</trt:ProfileToken></trt:GetStreamUri>`);
        const uri = section(r, 'Uri');
        if (uri) {
          const u = new URL(uri.trim().replace(/&amp;/g, '&'));
          u.hostname = this.host;
          out.push({ uri: u.toString(), width: p.width, height: p.height, name: p.name });
        }
      } catch (_) { /* profilo senza stream */ }
    }
    return out;
  }

  ptz(body) { return this.call(this.ptzUrl, body); }
  pt() { return `<tptz:ProfileToken>${xmlEsc(this.profileToken)}</tptz:ProfileToken>`; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AUTH_RETRY_MS = 120000;

function authDetail(e) {
  if (!e || !e.auth) return e && e.message;
  return t(e.locked ? 'onvif.locked' : 'onvif.authRefused', { reply: e.reply || e.message });
}

class OnvifCamera extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts;
    this.kind = 'onvif';
    this.c = new OnvifClient({ host: opts.host, port: opts.port || 80, user: opts.user, pass: opts.pass });
    this.vel = { x: 0, y: 0, z: 0 };
    this.inflight = false;
    this.dirty = false;
    this.idle = Promise.resolve();
    this.useTimeout = true; // ContinuousMove con Timeout: se l'app si blocca, la camera si ferma da sola
    this.imgChain = Promise.resolve();
    this.state = 'disconnected';
    this.healthTimer = null;
    this.keepAlive = null;
    this.gen = 0; // STOP, Home e comandi manuali fermano un richiamo in corso (niente rinvii dopo)
    this.healthFails = 0;
    this.posStatic = false; // la camera dichiara sempre la stessa posizione: non ci si può fidare
    this.slotTokens = new Map(); // nome della memoria -> token dato dalla camera
  }

  _setState(state, detail = '') {
    if (state === this.state && detail === this.detail) return;
    this.state = state;
    this.detail = detail;
    this.emit('status', { state, detail });
  }

  // password rifiutata: si riprova di rado, perché molte camere bloccano l'utente dopo pochi errori
  _retryLater(ms) {
    clearTimeout(this.retryTimer);
    if (!this.closed) this.retryTimer = setTimeout(() => { if (!this.closed) this.connect(); }, ms);
  }

  async connect() {
    this._setState('connecting', `${this.opts.host}:${this.opts.port || 80}`);
    try {
      await this.c.init();
      this._setState('connected');
    } catch (e) {
      this._setState('error', authDetail(e));
      this._retryLater(e.auth ? AUTH_RETRY_MS : 5000);
      return;
    }
    clearInterval(this.healthTimer);
    this.healthTimer = setInterval(async () => {
      if (this.inflight) return;
      try {
        await this.c.ptz(`<tptz:GetStatus>${this.c.pt()}</tptz:GetStatus>`);
        this.healthFails = 0;
        this._setState('connected');
      } catch (e) {
        // «funzione non disponibile»: la camera risponde, quindi è collegata (GetStatus sarebbe obbligatorio, ma
        // non tutte lo hanno; dire la posizione invece è facoltativo: capacità StatusPosition)
        if (e.status && !e.auth) { this.healthFails = 0; this._setState('connected'); return; }
        this.healthFails += 1;
        if (!e.auth && this.healthFails < 2) return; // una risposta persa non è una camera spenta
        this._setState('error', authDetail(e));
        // password cambiata nella camera: niente controlli ogni 4 secondi, si ricollega più tardi
        if (e.auth) { clearInterval(this.healthTimer); this._retryLater(AUTH_RETRY_MS); }
      }
    }, 4000);
    // durante un movimento continuo il comando viene rinnovato prima che scada il Timeout
    clearInterval(this.keepAlive);
    this.keepAlive = setInterval(() => {
      const { x, y, z } = this.vel;
      if ((x || y || z) && !this.inflight) this._flush();
    }, 1000);
  }

  async disconnect() {
    this.closed = true;
    clearInterval(this.healthTimer);
    clearInterval(this.keepAlive);
    clearTimeout(this.retryTimer);
    if (this.c.ptzUrl) {
      this.vel = { x: 0, y: 0, z: 0 };
      await Promise.race([this._flush(), sleep(1500)]);
    }
    this._setState('disconnected');
  }

  // Invia sempre l'ultima velocità richiesta, una richiesta alla volta (l'ordine non si inverte).
  // Lo stop viene ritentato se fallisce.
  _flush() {
    if (this.inflight) { this.dirty = true; return this.idle; }
    this.inflight = true;
    this.idle = (async () => {
      try {
        do {
          this.dirty = false;
          const { x, y, z } = this.vel;
          const isStop = x === 0 && y === 0 && z === 0;
          for (let attempt = 0; attempt < (isStop ? 3 : 2); attempt++) {
            try {
              if (isStop) {
                await this.c.ptz(`<tptz:Stop>${this.c.pt()}<tptz:PanTilt>true</tptz:PanTilt><tptz:Zoom>true</tptz:Zoom></tptz:Stop>`);
              } else {
                const to = this.useTimeout ? '<tptz:Timeout>PT2S</tptz:Timeout>' : '';
                await this.c.ptz(`<tptz:ContinuousMove>${this.c.pt()}<tptz:Velocity><tt:PanTilt x="${x.toFixed(3)}" y="${y.toFixed(3)}"/><tt:Zoom x="${z.toFixed(3)}"/></tptz:Velocity>${to}</tptz:ContinuousMove>`);
              }
              break;
            } catch (e) {
              if (this.dirty) break; // c'è già un comando più recente
              if (!isStop && this.useTimeout && e.status) {
                this.useTimeout = false; // camera che non accetta il Timeout: si riprova senza
                continue;
              }
              this.emit('log', e.message);
              if (isStop) await sleep(200); else break;
            }
          }
        } while (this.dirty);
      } finally {
        this.inflight = false;
      }
    })();
    return this.idle;
  }

  async _waitIdle() {
    let guard = 0;
    while (this.inflight && guard++ < 10) {
      // eslint-disable-next-line no-await-in-loop
      await this.idle;
    }
  }

  // comandi Imaging in coda: l'ordine (manuale → muovi → ferma) è garantito
  _img(fn) {
    if (!this.c.imagingUrl || !this.c.videoSourceToken) return Promise.resolve();
    const p = this.imgChain.then(fn).catch((e) => this.emit('log', t('onvif.focus', { error: e.message })));
    this.imgChain = p;
    return p;
  }

  move(x, y) {
    if (x || y) this.gen += 1;
    if (this.opts.invertPan) x = -x;
    if (this.opts.invertTilt) y = -y;
    this.vel.x = clamp(x, -1, 1);
    this.vel.y = clamp(y, -1, 1);
    this._flush();
  }

  zoom(z) {
    if (z) this.gen += 1;
    this.vel.z = clamp(z, -1, 1);
    this._flush();
  }

  focus(f) {
    const tok = () => `<timg:VideoSourceToken>${xmlEsc(this.c.videoSourceToken)}</timg:VideoSourceToken>`;
    if (Math.abs(f) < 0.01) {
      return this._img(async () => {
        try {
          await this.c.call(this.c.imagingUrl, `<timg:Stop>${tok()}</timg:Stop>`);
        } catch (e) {
          await sleep(150);
          await this.c.call(this.c.imagingUrl, `<timg:Stop>${tok()}</timg:Stop>`);
        }
      });
    }
    const speed = clamp(f, -1, 1).toFixed(2);
    return this._img(() => this.c.call(this.c.imagingUrl,
      `<timg:Move>${tok()}<timg:Focus><tt:Continuous><tt:Speed>${speed}</tt:Speed></tt:Continuous></timg:Focus></timg:Move>`));
  }

  setFocusAuto(on) {
    return this._img(() => this.c.call(this.c.imagingUrl,
      `<timg:SetImagingSettings><timg:VideoSourceToken>${xmlEsc(this.c.videoSourceToken)}</timg:VideoSourceToken>`
      + `<timg:ImagingSettings><tt:Focus><tt:AutoFocusMode>${on ? 'AUTO' : 'MANUAL'}</tt:AutoFocusMode></tt:Focus></timg:ImagingSettings>`
      + '<timg:ForcePersistence>false</timg:ForcePersistence></timg:SetImagingSettings>'));
  }

  focusOnePush() {
    // ONVIF non ha un comando standard: si riattiva l'autofocus
    return this.setFocusAuto(true);
  }

  async home() {
    this.gen += 1;
    await this._waitIdle();
    try { await this.c.ptz(`<tptz:GotoHomePosition>${this.c.pt()}</tptz:GotoHomePosition>`); } catch (e) { this.emit('log', e.message); }
  }

  stopAll() {
    this.gen += 1;
    this.vel = { x: 0, y: 0, z: 0 };
    this._flush();
    this.focus(0);
  }

  // Modalità sviluppo: una lettura così com'è, senza aspettare la testa ferma
  readRaw() { return this._status(); }

  async _status() {
    const r = await this.c.ptz(`<tptz:GetStatus>${this.c.pt()}</tptz:GetStatus>`);
    const pos = section(r, 'Position');
    if (!pos) throw Object.assign(new Error(t('onvif.noPosition')), { code: 'NOPOS' });
    const pt = emptyTagAttrs(pos, 'PanTilt');
    const zm = emptyTagAttrs(pos, 'Zoom');
    const x = parseFloat(attr(pt, 'x'));
    const y = parseFloat(attr(pt, 'y'));
    const zoom = parseFloat(attr(zm, 'x'));
    if ([x, y].some(Number.isNaN)) throw Object.assign(new Error(t('onvif.badPosition')), { code: 'NOPOS' });
    return { kind: 'onvif', x, y, zoom: Number.isNaN(zoom) ? null : zoom };
  }

  // Salvataggio: si aspetta che la testa sia ferma (due letture uguali di fila, al massimo 3 s)
  async getPosition() {
    await this._waitIdle();
    if (this.posStatic) throw Object.assign(new Error(t('onvif.static')), { code: 'NOPOS' });
    let prev = null;
    const end = Date.now() + 3000;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const p = await this._status();
      if (prev && Math.abs(p.x - prev.x) < 0.001 && Math.abs(p.y - prev.y) < 0.001 && Math.abs((p.zoom || 0) - (prev.zoom || 0)) < 0.002) return p;
      if (Date.now() > end) throw Object.assign(new Error(t('save.notStill')), { code: 'NOTSTILL' });
      prev = p;
      // eslint-disable-next-line no-await-in-loop
      await sleep(150);
    }
  }

  // Richiamo verificato (1.5.7): dopo AbsoluteMove si rilegge la posizione finché la testa è ferma;
  // se si è fermata lontano dal punto si rimanda (al massimo 2 volte) e si dice quale asse manca.
  // Se la camera non risponde a GetStatus si resta al comando semplice di prima.
  async gotoPosition(pos, speed01 = 1, cancelled = null) {
    if (!pos || pos.kind !== 'onvif') throw new Error(t('onvif.incompatible'));
    this.gen += 1;
    const gen = this.gen;
    // uno stop ancora in coda non deve interrompere il richiamo
    await this._waitIdle();
    // ma se nel frattempo è arrivato STOP (o un altro comando) il richiamo non parte più
    const check = () => { if (this.gen !== gen || (cancelled && cancelled())) throw cancelledError(); };
    check();
    let start = null;
    try { start = await this._status(); } catch (_) { start = null; }
    check();
    // pan e tilt arrivano insieme (diagonale, non a L): più piano l'asse con meno strada
    const sp = { x: clamp(speed01, 0.05, 1), y: clamp(speed01, 0.05, 1) };
    if (start) {
      const dx = Math.abs(pos.x - start.x);
      const dy = Math.abs(pos.y - start.y);
      if (dx > 0.001 && dy > 0.001) {
        const f = Math.max(0.5, Math.sqrt(Math.min(dx, dy) / Math.max(dx, dy)));
        if (dx < dy) sp.x = Math.max(0.05, sp.x * f); else sp.y = Math.max(0.05, sp.y * f);
      }
    }
    let withSpeed = true;
    const zoomPart = pos.zoom == null ? '' : `<tt:Zoom x="${pos.zoom}"/>`;
    const zoomSpeed = pos.zoom == null ? '' : '<tt:Zoom x="1"/>';
    const send = () => {
      this.emit('trace', '→', `AbsoluteMove x=${pos.x} y=${pos.y}${pos.zoom == null ? '' : ` zoom=${pos.zoom}`}`);
      return this.c.ptz(`<tptz:AbsoluteMove>${this.c.pt()}<tptz:Position><tt:PanTilt x="${pos.x}" y="${pos.y}"/>${zoomPart}</tptz:Position>`
        + `${withSpeed ? `<tptz:Speed><tt:PanTilt x="${sp.x.toFixed(2)}" y="${sp.y.toFixed(2)}"/>${zoomSpeed}</tptz:Speed>` : ''}</tptz:AbsoluteMove>`);
    };
    try {
      await send();
    } catch (e) {
      // alcune camere rifiutano la velocità nei movimenti assoluti: si riprova senza
      if (!e.status || e.auth) throw e;
      check();
      withSpeed = false;
      await send();
    }
    const tm = this.tm || {};
    const tol = { x: 0.005, y: 0.005, zoom: 0.01 }; // oltre: avviso
    const fine = { x: 0.0015, y: 0.0015, zoom: 0.005 }; // oltre: si prova una volta a correggere (0,005 = quasi 1 grado)
    const axes = pos.zoom == null ? ['x', 'y'] : ['x', 'y', 'zoom'];
    const miss = (r, lim = tol) => axes.filter((k) => r[k] != null && Math.abs(r[k] - pos[k]) > lim[k]);
    const deadline = Date.now() + (tm.confirmMs || 12000);
    let prev = null;
    let resent = 0;
    let sentAt = Date.now();
    let r = null;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(tm.pollMs || 200);
      check();
      try {
        // eslint-disable-next-line no-await-in-loop
        r = await this._status();
      } catch (_) {
        return { verified: false, misses: [] }; // la camera non dice dove si trova
      }
      check();
      // ferma = due letture quasi uguali (alcune camere danno numeri che oscillano all'ultima cifra)
      const still = prev && axes.every((k) => r[k] == null || Math.abs(r[k] - prev[k]) <= tol[k] / 4);
      prev = r;
      const m = miss(r);
      if (still && !miss(r, fine).length) break;
      if (Date.now() > deadline) break;
      if (still && Date.now() - sentAt > (tm.startGraceMs || 700)) {
        if (resent >= (m.length ? 2 : 1)) break;
        resent += 1;
        // eslint-disable-next-line no-await-in-loop
        await send();
        sentAt = Date.now();
        prev = null;
      }
    }
    const AX = { x: 'pan', y: 'tilt', zoom: 'zoom' };
    // posizione identica a prima di partire dopo tre comandi: la camera non accetta i movimenti assoluti
    // o non dice dove si trova. In tutti e due i casi servono le sue memorie interne
    const far = start && axes.some((k) => start[k] != null && Math.abs(start[k] - pos[k]) > tol[k] * 4);
    const frozen = !!(r && far && axes.every((k) => r[k] === start[k]));
    if (frozen) {
      this.posStatic = true;
      return { verified: false, misses: [], frozen: true };
    }
    if (far) this.posStatic = false;
    const misses = r ? miss(r).map((k) => ({ axis: AX[k], off: Math.round((r[k] - pos[k]) * 1000) / 1000 })) : [];
    this.emit('trace', 'i', t('onvif.recallDone', { detail: misses.length ? misses.map((x) => `${x.axis} ${x.off}`).join(', ') : 'ok' }));
    this.emit('trace', 'i', t('trace.savedRead', {
      saved: `x ${pos.x} y ${pos.y} zoom ${pos.zoom == null ? '—' : pos.zoom}`,
      read: r ? `x ${r.x} y ${r.y} zoom ${r.zoom == null ? '—' : r.zoom}` : '—',
    }));
    return { verified: true, misses };
  }

  // Memorie della camera. Lo standard vuole che il token lo scelga la camera: molte rifiutano un token
  // inventato da noi. Si cerca la memoria per nome e, se non c'è, la si crea lasciando scegliere il token.
  async _slotToken(n) {
    const name = `PTZPanel-${n}`;
    if (this.slotTokens.has(name)) return this.slotTokens.get(name);
    const r = await this.c.ptz(`<tptz:GetPresets>${this.c.pt()}</tptz:GetPresets>`);
    const p = sections(r, 'Preset').find((x) => (section(x.body, 'Name') || '').trim() === name);
    const tok = p ? attr(p.attrs, 'token') : null;
    if (tok) this.slotTokens.set(name, tok);
    return tok;
  }

  async saveSlot(n) {
    await this._waitIdle();
    const name = `PTZPanel-${n}`;
    const set = (tok) => this.c.ptz(`<tptz:SetPreset>${this.c.pt()}<tptz:PresetName>${name}</tptz:PresetName>${tok ? `<tptz:PresetToken>${xmlEsc(tok)}</tptz:PresetToken>` : ''}</tptz:SetPreset>`);
    let tok = null;
    try { tok = await this._slotToken(n); } catch (e) { if (e.auth || !e.status) throw e; }
    let r;
    try {
      r = await set(tok);
    } catch (e) {
      if (e.auth || !e.status) throw e;
      if (/moving/i.test(e.message)) { // MovingPTZ: la testa non si è ancora fermata
        await sleep(1000);
        r = await set(tok);
      } else r = await set(String(n)); // camere che invece vogliono il numero della memoria
      if (!tok) this.slotTokens.set(name, String(n));
    }
    const got = (section(r, 'PresetToken') || '').trim();
    if (got) this.slotTokens.set(name, got);
  }

  async recallSlot(n, cancelled = null) {
    this.gen += 1;
    await this._waitIdle();
    let tok = null;
    try { tok = await this._slotToken(n); } catch (e) { if (e.auth || !e.status) throw e; }
    if (cancelled && cancelled()) throw cancelledError();
    await this.c.ptz(`<tptz:GotoPreset>${this.c.pt()}<tptz:PresetToken>${xmlEsc(tok || String(n))}</tptz:PresetToken></tptz:GotoPreset>`);
  }
}

module.exports = {
  OnvifCamera, OnvifClient, httpRequest, section, sections, attr, setAuthHints, onAuthHint, AUTH_MODES,
};
