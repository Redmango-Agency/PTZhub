'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const on = (ch) => (cb) => {
  const h = (_e, data) => cb(data);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
};

contextBridge.exposeInMainWorld('ptz', {
  init: () => ipcRenderer.invoke('init'),
  saveSettings: (partial) => ipcRenderer.invoke('settings:save', partial),
  savePresets: (list) => ipcRenderer.invoke('presets:save', list),
  exportPresets: (list) => ipcRenderer.invoke('presets:export', list),
  importPresets: () => ipcRenderer.invoke('presets:import'),

  cmd: (name, ...args) => ipcRenderer.send('cam:cmd', { name, args }),
  getPosition: () => ipcRenderer.invoke('cam:getPosition'),
  centerStep: (ox, oy, aspect) => ipcRenderer.invoke('cam:centerStep', ox, oy, aspect),
  centerLearn: (m) => ipcRenderer.invoke('cam:centerLearn', m),
  recallPreset: (id, speed, opts) => ipcRenderer.invoke('cam:recallPreset', id, speed, opts),
  setActive: (id) => ipcRenderer.send('cam:setActive', id),
  run: (action) => ipcRenderer.send('hub:run', action),
  suspendHotkeys: (on) => ipcRenderer.send('keys:suspend', on),
  setEditing: (on) => ipcRenderer.send('ui:editing', on),
  reconnect: () => ipcRenderer.invoke('cam:reconnect'),
  apiInfo: () => ipcRenderer.invoke('api:info'),
  newApiToken: () => ipcRenderer.invoke('api:newToken'),
  copy: (text) => ipcRenderer.invoke('app:copy', text),
  saveSlot: (n) => ipcRenderer.invoke('cam:saveSlot', n),
  recallSlot: (n) => ipcRenderer.invoke('cam:recallSlot', n),
  // taratura (la camera si muove) e registro comandi
  calibrate: () => ipcRenderer.invoke('calib:start'),
  calibReport: () => ipcRenderer.invoke('calib:report'),
  calibSaveReport: () => ipcRenderer.invoke('calib:saveReport'),
  calibClear: () => ipcRenderer.invoke('calib:clear'),
  cmdLog: () => ipcRenderer.invoke('diag:log'),
  cmdLogClear: () => ipcRenderer.invoke('diag:clear'),

  discover: () => ipcRenderer.invoke('detect:discover'),
  serialList: () => ipcRenderer.invoke('serial:list'),
  serialProbe: (port) => ipcRenderer.invoke('serial:probe', port),
  uvcProbe: (label) => ipcRenderer.invoke('uvc:probe', label),
  detectProtocols: (opts) => ipcRenderer.invoke('detect:protocols', opts),
  detectRtsp: (opts) => ipcRenderer.invoke('detect:rtsp', opts),
  testUrl: (url) => ipcRenderer.invoke('detect:testUrl', url),

  ackFrame: () => ipcRenderer.send('preview:ack'),
  // viste: 'full' | 'compact' | 'side'; lato 'left' | 'right'
  setView: (mode) => ipcRenderer.invoke('app:setView', mode),
  setSide: (side) => ipcRenderer.invoke('app:setSide', side),
  setOnTop: (on) => ipcRenderer.invoke('app:setOnTop', on),
  setCompact: (on) => ipcRenderer.invoke('app:setCompact', on),
  expandSide: (on) => ipcRenderer.send('side:expand', on),
  winControl: (what) => ipcRenderer.send('win:control', what),
  openDataFolder: () => ipcRenderer.invoke('app:openDataFolder'),
  openProject: () => ipcRenderer.invoke('app:openProject'),
  openCameraPage: (host) => ipcRenderer.invoke('app:openCameraPage', host),
  openGuide: (topic) => ipcRenderer.invoke('app:openGuide', topic),
  openCredits: () => ipcRenderer.invoke('app:openCredits'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  openUpdate: () => ipcRenderer.invoke('update:open'),
  whatsNewSeen: (from) => ipcRenderer.invoke('whatsnew:seen', from),
  openReleaseNotes: () => ipcRenderer.invoke('app:openReleaseNotes'),

  onCamStatus: on('cam:status'),
  onCamLog: on('cam:log'),
  onPreviewStatus: on('preview:status'),
  onFrame: on('preview:frame'),
  onHotkey: on('hotkey'),
  onActive: on('preset:active'),
  onApiStatus: on('api:status'),
  onUpdateStatus: on('update:status'),
  onSettingsChanged: on('settings:changed'),
  onPresetsChanged: on('presets:changed'),
  onViewChanged: on('view:changed'),
  onMaximized: on('win:maximized'),
  onCamApps: on('camapps:changed'),
  onCamManual: on('cam:manual'),
  onCalibProgress: on('calib:progress'),
  onWhatsNewOpen: on('whatsnew:open'),
});
