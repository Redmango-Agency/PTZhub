# PTZ Hub — note per Claude

Programma gratuito (MIT, © Redmango S.r.l.) per comandare telecamere PTZ da Windows e Mac: anteprima, cerchio con 4 frecce (Lento/Veloce), zoom e fuoco, inquadrature con posizione esatta, viste ridotte, pannello per OBS, indirizzi web, tasti globali e plugin per Stream Deck. Fino alla 1.3 si chiamava PTZ Panel.

Storico completo dello sviluppo, decisioni e cose in sospeso: `storico.local.md` nella cartella del progetto (solo locale, non va su GitHub). Leggilo all’inizio di un lavoro nuovo.

## Regole di lavoro
- Rispondi in italiano, breve e concreto. Commenti nel codice e messaggi dei commit in italiano.
- Ogni testo dell'interfaccia va in italiano **e** inglese in `src/shared/i18n.js`: mai chiavi non tradotte.
- Stile grafico chiaro tipo Apple (non scuro), angoli morbidi; riusa le classi di `src/renderer/styles.css` e `base.css`.
- Sicurezza in diretta: il centro del cerchio non fa niente; Home nell'app parte solo tenendolo premuto mezzo secondo (tasto piccolo sotto STOP); «Centra con un clic» in Regia è spento all'avvio e si spegne dopo ogni clic.
- Camera USB (1.5.6–1.5.7): clic = passo assoluto minimo verificato rileggendo la posizione (`_stepOnce`, passo ricordato in `minInc`/`goodInc` e nel profilo); «Lento» tenuto = passi minimi ravvicinati a cadenza regolare (`_stepFast`, `MOTION.usbStepCadence`, ~267 ms) o la velocità minima se la taratura dice `usb.slowMode: 'speed'`; «Veloce» = comando a velocità; il richiamo passa da un valore accanto per gli assi che la camera dà già sul punto («spinta», `kickOf` in `_goAbsolute`), perché dopo il telecomando la camera ignora un valore uguale all'ultimo ricevuto. L'aiuto finto `test/fake-uvc-helper.js` riproduce questi casi (`FAKE_UVC_READS`, `FAKE_UVC_SAME`, `FAKE_UVC_QUANTUM`, `FAKE_UVC_REL_START_MS`, `FAKE_UVC_REL_FLOOR`, comando `ir`).
- **Camere USB «eco» (1.5.10, default per le USB, `this.echo` in `uvc.js`)**: la Tenveo via USB dà pan/tilt = ultimo valore MANDATO (anche se scartato), ignora un valore uguale, SCARTA un comando sullo stesso asse mentre la testa si muove (e il registro resta «avvelenato»), perde il secondo asse se pan e tilt arrivano insieme, non si ferma a metà. Quindi: un asse per comando (`_pump` con `echoGapMs`), ritmo per asse (`_echoWant`/`_echoFlush`, tempo stimato `_echoTravel` da `echoLatencyMs`/`echoSpeed`, tarabile in `profile.usb`), richiamo `_goEcho` (pan/tilt uguali all'ultimo comando non si mandano; spinta solo con `reRecall` = inquadratura già attiva, o se lo zoom letto è cambiato senza PTZ Hub = telecomando; zoom con `_echoZoom`: un comando, attesa lettura ferma, al massimo una correzione — 1.5.11, prima «su e giù» e zoom avanti e indietro), Lento/Veloce `_echoHoldStart` (1 / 5 passi), STOP = `_echoClear`. Mai mandare pan/tilt mentre l'asse è occupato: non c'è modo di correggere dopo. Camera finta: `FAKE_UVC_TENVEO=1` (+ `FAKE_UVC_DEDUPE=register`) in `test/fake-uvc-helper.js`, prove in `test/uvc-echo.test.js`. Le regole qui sotto «ad anello chiuso» valgono per VISCA, ONVIF e le USB con `profile.usb.echo === false`.
- Comando ad anello chiuso (1.5.7), per tutti i protocolli che danno la posizione: il richiamo va un gruppo alla volta (`auto`: se l'inquadratura è più larga prima zoom poi pan/tilt, se è più stretta il contrario; `parallel` solo se la taratura ha visto che la camera accetta zoom e movimento insieme), aspetta la testa ferma (letture uguali), rimanda il gruppo che si ferma altrove, rilegge tutto alla fine e ritorna `{ verified, misses }`: l'hub avvisa con asse e scarto (`recall.missed`), mai in silenzio. Pan/tilt arrivano sempre dallo stesso verso (quello salvato in `pos.approach`, passando oltre solo se serve) salvo `recallApproach: 'off'`; «Centra con un clic» passa `noApproach`. Il salvataggio (`hub.readPosition`) aspetta la testa ferma e rifiuta letture a metà (`missingAxes`). Camere VISCA economiche simulate: `createFakeCamera({ cheap: {…} })` in `test/fake-visca.js` (tempo reale, soglia/scatti, comandi scartati in movimento, niente Completion, zona morta, gioco meccanico `backlash` con `state.view` = dove guarda davvero); `FAKE_CHEAP=1 node test/fake-visca.js` per provarla a mano.
- **Richiamo 1.6.0**: `_together()` in `visca.js`: zoom+pan/tilt insieme salvo `profile.recall.order` 'seq' (imparato dal vivo con l'evento `learn`, o dalla taratura), profilo tarato prima della 1.6 con 'auto', o `settings.recallTogether` 'off'. USB «eco»: `_echoTogether()`, zoom 300 ms dopo pan/tilt senza aspettarne la fine stimata (un movimento partito non si ferma, lo zoom letto è vero: uno scarto si vede, si rimanda e si passa a 'seq'). `recallApproach` di default 'auto' (solo assi con `profile.backlash`). `syncSpeeds` rallenta l'asse con meno strada, mai sotto metà. Domande VISCA sempre con `accept` (forma della risposta). Telecomando sulle USB «eco»: `_noteZoom`/`headMoved` per asse, `reRecall` solo se la camera non è stata mossa da PTZ Hub (`hub.departed`). Errore con `code: 'NOPOS'` = la camera risponde ma non dà la posizione → l'interfaccia salva in una memoria interna.
- **Tasti (1.6.0)**: `src/shared/keys.js` è l'unica fonte delle regole; `settings.shortcuts[funzione]` = elenco (la stringa sola è il formato vecchio, si legge ancora). Globali li registra `applyGlobalHotkeys`, quelli locali li gestiscono `app.js` e `side.js`. Prove in `test/keys.test.js`; richiamo e casi per camera in `test/fluid.test.js`.
- Velocità (1.5.7): tutte da `src/shared/motion.js` (`resolveSpeeds`): regolazione a mano `settings.motion[camKey]` > taratura `settings.camProfiles[camKey].speeds` > `DEFAULTS` (VISCA Lento 3/24, Veloce 12/24, zoom 2/7 e 5/7). Niente slider in Regia: lì solo Lento/Veloce. Taratura in `src/main/calibrate.js` (la camera si muove: solo su richiesta, qualsiasi comando la interrompe via `hub.gen`); registro comandi in `src/main/cmdlog.js` (eventi `trace` dei driver).
- Sicurezza in diretta: STOP sempre raggiungibile (Esc/Spazio, tasto rosso sotto il cerchio delle frecce e nelle Impostazioni; le viste Compatta e Laterale hanno solo le inquadrature, scelta di Daniele); la testa si ferma al rilascio, alla perdita del fuoco e alla chiusura; STOP, Home o un comando manuale interrompono un richiamo in corso.
- Non è una regia video: il cambio tra le camere lo fa OBS. Più PTZ (solo per muoverle) è previsto per la 2.0.
- Modalità sviluppo (1.5.9): per provare la Tenveo sul PC Windows senza toccarlo, dal Mac `node tools/ptzdev.js …` (host e chiave in `.ptzdev.json`, mai su GitHub). Non leggere posizioni «ferme» (`--still`) mentre qualcuno usa la camera: con la USB fermano il movimento a velocità.
- Tutti i comandi passano dal centro operativo `src/main/hub.js` (app, pannello OBS, indirizzi web, tasti globali, Stream Deck), così tutti vedono la stessa inquadratura attiva.

## Dove sta cosa
```
src/main/main.js       finestre (Completa, Compatta, Laterale), menu, IPC, migrazione dati da «PTZ Panel», aggiornamenti
src/main/hub.js        centro operativo: richiami annullabili (gen + cancelled), stop, comandi esterni, avvisi (warn), salvataggio verificato, taratura
src/main/calibrate.js  taratura automatica VISCA e USB → profilo della camera (settings.camProfiles)
src/main/cmdlog.js     registro comandi in memoria (Impostazioni › Telecamera); since(n) per la lettura a pezzi
src/main/devmode.js    modalità sviluppo (1.5.9): letture dalla rete sotto /api/dev/ (info, posizione senza fermare con readRaw() dei driver,
                       registro, impostazioni senza password, taratura, valori diretti USB); spenta di default (settings.api.dev)
src/main/visca.js      VISCA over IP (UDP 1259, TCP 5678, Sony 52381)
src/main/serial.js     porta seriale per VISCA via RS232 (pacchetto serialport): elenco, apertura, probeSerial (velocità e indirizzo);
                       il trasporto è mode 'serial' in visca.js (stream = tcp o serial). Prove in test/serial.test.js
src/main/onvif.js      ONVIF PTZ; accesso con più modi (AUTH_MODES: firma con ora camera/PC/locale, Digest HTTP) per le Dahua con l'orologio sbagliato, modo buono ricordato in settings.onvifAuth
src/main/uvc.js        camera via cavo USB (UVC, provata su Windows con la Tenveo); uvc-link.js + src/renderer/uvc.* = finestra nascosta col MediaStreamTrack (Mac/Linux);
                       uvc-native.js + native/uvc-win/ptzhub-uvc.exe = Windows, comandi DirectShow senza aprire il video (OBS/Zoom tengono la camera)
src/main/control.js    server locale 127.0.0.1:8765 con chiave per account (pannello OBS, Stream Deck, Companion)
src/main/updates.js    controllo nuove versioni su GitHub releases/latest (solo avviso)
src/main/store.js      impostazioni e inquadrature per account (userData «PTZ Hub»)
src/main/preview.js    anteprima RTSP con ffmpeg (vendor/ffmpeg, non nel repo)
src/renderer/          interfaccia (app.js, index.html, side.* = linguetta Laterale, common.js)
src/control/           pannello per OBS
src/shared/            i18n.js, whatsnew.js (novità per versione, finestra dopo l'aggiornamento), uvc-caps.js, center.js («Centra con un clic»: clic → spostamento, inseguimento del punto, taratura),
                       keys.js (tasti assegnati: regole, dove valgono, etichette), motion.js (velocità di Lento/Veloce, chiave camera, profilo)
streamdeck/            plugin Stream Deck (SDK v2), test e pacchetto propri
test/                  test con camere simulate (fake-visca anche «economica», fake-onvif con password e casi Dahua `dahua`/`digest`, fake-uvc-helper) + smoke-main.js (prova completa in Electron, con taratura)
docs/                  guida.md / guide.md (guida per chi non è esperto, aperta da «Serve aiuto?»), comandi-esterni.md
scripts/               fetch-ffmpeg, release-notes, ci-annotate, make-dmg-linux
tools/                 rileva-camera.js; ptzdev.js = modalità sviluppo vista dal Mac (info, pos, watch, log --follow, calibrate, raw…)
                       ptztest.js = prova completa guidata (la camera si muove, chiede cosa fa davvero la testa, misura lo zoom) → test-log/
```

## Comandi
```bash
npm install
node scripts/fetch-ffmpeg.js darwin-arm64     # ffmpeg per l'anteprima (Windows: npm run ffmpeg:win)
npm start
npm test                                      # VISCA (anche testa economica), ONVIF, collegamento esterno, hub, USB, centratura, taratura, aggiornamenti, novità
cd streamdeck && npm ci && npm test && npm run pack   # plugin -> streamdeck/dist/PTZ-Hub.streamDeckPlugin
```
- Prova completa: `test/smoke-main.js` (modalità `main` vuole `node test/fake-visca.js` acceso e in `XDG_CONFIG_HOME/PTZ Hub/impostazioni.json` una camera `visca-udp` su 127.0.0.1:1259; modalità con `PTZ_SMOKE=main|wizard|wizauth|startup|usb|usb-noptz|whatsnew` (`whatsnew` con `PTZ_WN_EXPECT=show|hide|compact`); `wizauth` vuole `node test/fake-onvif.js 8080` acceso, oppure `node test/fake-onvif.js 8080 dahua` per la Dahua con l'ora sbagliata). È pensata per Linux con `xvfb-run` e `XDG_CONFIG_HOME` vuota: sul Mac userebbe i dati veri dell'account, quindi non lanciarla lì senza una cartella dati separata.
- Aiuto USB per Windows: `npm run uvc:win` (serve mingw-w64; `brew install mingw-w64` sul Mac, `apt install g++-mingw-w64-x86-64` su Linux) → `vendor/uvc-win/ptzhub-uvc.exe`.
- Pacchetti: Windows `npm run dist:win`; Mac (dal Mac) `npx electron-builder --mac dmg --arm64 --x64`. L'app per Mac non è firmata: al primo avvio `xattr -cr "/Applications/PTZ Hub.app"`.

## Pubblicare una versione
1. `npm version X.Y.Z --no-git-tag-version`; in `CHANGELOG.md` sezione `## [X.Y.Z] — data` e link in fondo.
   **Sempre** la voce della versione in cima a `src/shared/whatsnew.js` (`{ version, todo, changes }`, IT ed EN): «changes» 3–6 righe semplici senza termini tecnici; «todo» con i passi se chi usa il programma deve fare qualcosa (risalvare, tarare…, con `id` e `action` se c'è un punto dove portarlo), altrimenti vuoto. È la finestra «Novità» che compare al primo avvio dopo l'aggiornamento; `test/whatsnew.test.js` fallisce se manca la voce della versione di package.json.
2. Commit e push su `main`.
3. `git tag vX.Y.Z && git push origin vX.Y.Z`: GitHub Actions (`.github/workflows/build.yml`) crea installer Windows, versione portatile, dmg arm64 e x64, plugin Stream Deck e somme SHA256, e pubblica la release con le note prese dal CHANGELOG (`scripts/release-notes.js`). I test si riprovano una volta; un fallimento compare come avviso nella pagina della compilazione.

## Da non cambiare senza motivo
- `appId` resta `agency.redmango.ptzpanel`: serve all'installer per sostituire PTZ Panel.
- Dati per account in `PTZ Hub` (copiati una volta da `PTZ Panel`).
- Repository per gli aggiornamenti: `ptzPanel.updateRepo` in package.json (`Redmango-Agency/PTZhub`). Il controllo funziona solo quando il repository è pubblico.
