# Comandi esterni — OBS, Stream Deck, Companion, tastiere macro

*English summary at the end.*

PTZ Hub è il **centro operativo**: tiene la connessione alla telecamera e le inquadrature dell'account. OBS, Stream Deck e tastiere macro sono telecomandi che passano sempre dal programma, così lo stato è lo stesso ovunque (l'inquadratura attiva si accende in tutti).

Tutto si configura in **Impostazioni › Comandi esterni**. Il programma deve essere aperto.

## Pannello in OBS

1. In PTZ Hub copia l'**Indirizzo per il pannello di OBS**.
2. In OBS: **Pannelli › Pannelli browser personalizzati**, incolla l'indirizzo, dai un nome (es. «Telecamera») e applica.

Il pannello mostra le inquadrature con miniatura, quella attiva, STOP, Home, successiva/precedente e i comandi manuali (joystick e zoom).

## Stream Deck, Companion e simili

**Impostazioni › Funzioni e tasti…** elenca tutte le funzioni con il pulsante **Copia indirizzo**.

- **Stream Deck**: azione *Sistema › Sito web*, incolla l'indirizzo e attiva l'opzione per l'accesso in background (richiesta GET senza aprire il browser).
- **Bitfocus Companion**: modulo *Generic HTTP*, azione GET con l'indirizzo.

Gli indirizzi contengono la chiave dell'account (`k=…`). «Nuova chiave» la cambia: gli indirizzi vecchi smettono di funzionare.

## Tastiere macro

In **Funzioni e tasti…** premi **Assegna** accanto alla funzione e poi la combinazione da usare. Per funzionare con altri programmi in primo piano serve Ctrl o Alt (es. `Ctrl+Alt+Maiusc+A`), oppure un tasto F13–F24 da solo; F1–F12 e tastierino numerico anche da soli se accendi «F1–F12 e tastierino anche fuori da PTZ Hub». Gli altri tasti singoli funzionano con PTZ Hub in primo piano. Poi programma la tastiera macro perché invii quella combinazione. I tasti funzionano anche quando PTZ Hub non è in primo piano.

## Elenco indirizzi

Base: `http://127.0.0.1:8765/api/…?k=CHIAVE` (GET o POST). Rispondono in JSON: `{"ok":true}` oppure `{"ok":false,"error":"…"}`.

| Indirizzo | Funzione |
|---|---|
| `/api/recall/1` … `/api/recall/N` | richiama l'inquadratura per numero (ordine della griglia) |
| `/api/recall/id/<id>` | richiama per identificativo (non cambia se riordini) |
| `/api/next`, `/api/prev` | inquadratura successiva / precedente |
| `/api/stop`, `/api/home` | STOP, posizione Home |
| `/api/nudge/up\|down\|left\|right?ms=300&speed=0.5` | piccolo spostamento che si ferma da solo |
| `/api/zoom/in\|out?ms=300` | zoom a impulso |
| `/api/onepush` | fuoco rapido |
| `/api/move?x=&y=&z=` | movimento continuo (da −1 a 1); va ripetuto almeno ogni 700 ms, altrimenti si ferma |
| `/api/state` | stato: camera, inquadratura attiva, elenco |
| `/api/events` | stato in tempo reale (Server-Sent Events) |
| `/api/presets/<id>/thumb` | miniatura JPEG |

Durante la modifica di un'inquadratura nel programma i richiami, Home, impulsi e movimenti che arrivano da fuori vengono rifiutati (risposta 409), per non spostare la camera mentre la stai componendo. STOP funziona sempre.

Se durante un richiamo arriva STOP, Home, un comando manuale o un altro richiamo, quello in corso si interrompe: la risposta è `{"ok": true, "superseded": true}` e l'inquadratura non diventa attiva.

In `/api/state`, `activeIndex` conta da 1 come `/api/recall/<n>` (0 = nessuna inquadratura attiva).

Con una camera comandata via USB (protocollo `usb`) tutti gli indirizzi funzionano allo stesso modo; in `/api/state` il campo `camera.host` vale `"USB"` e `camera.code` spiega un eventuale problema: `noptz` (la camera non accetta movimenti via USB), `zoomonly` (solo zoom), `busy` (occupata da un altro programma, per esempio OBS), `notfound` (scollegata).

## Modalità sviluppo (assistenza da un altro computer)

Per capire come si comporta una camera senza toccare il PC su cui gira PTZ Hub (che altri magari stanno usando): Impostazioni › Comandi esterni › **Modalità sviluppo**. Accesa, il collegamento accetta richieste dalla rete (con la chiave) e risponde anche a questi indirizzi; in Regia compare la pillola «Modalità sviluppo». Spenta di default: accendila solo quando serve.

| Indirizzo | Funzione |
|---|---|
| `GET /api/dev` | elenco degli indirizzi |
| `GET /api/dev/info` | versione, sistema, camera (senza password), stato, driver, velocità, profilo di taratura, programmi che usano la camera |
| `GET /api/dev/position` | posizione così come la dichiara la camera, **senza fermarla** (anche mentre si muove o dopo il telecomando); `?still=1` aspetta la testa ferma come il salvataggio |
| `GET /api/dev/log?since=N` | registro comandi; `next` va passato come `since` alla richiesta dopo per avere solo le righe nuove; `&text=1` testo semplice |
| `GET /api/dev/settings` | impostazioni e inquadrature (senza password, chiave e miniature) |
| `GET /api/dev/calibration` | ultimo rapporto di taratura e taratura in corso |
| `POST /api/dev/calibrate` | avvia la taratura (la camera si muove; STOP la ferma); `GET` dice a che punto è |
| `POST /api/dev/raw?pan=&tilt=&zoom=&focusDistance=&focusMode=` | solo USB: valori assoluti mandati così come sono, senza la logica di PTZ Hub; finiscono nel registro |
| `POST /api/dev/off` | spegne la modalità sviluppo |

Con la modalità accesa funzionano dalla rete anche tutti gli indirizzi dell'elenco sopra (richiami, impulsi, STOP…).

Dal Mac o da un altro PC, nella cartella del progetto: `node tools/ptzdev.js --host IP:8765 --key CHIAVE --save info` (il comando pronto si copia dalle Impostazioni; `--save` ricorda host e chiave in `.ptzdev.json`, che non va su GitHub). Poi per esempio `watch` (posizione continua), `log --follow`, `pos --still`, `calibrate`, `raw pan=10`, `off`; `node tools/ptzdev.js --help` per l'elenco.

Su Windows, se dal Mac non risponde: PTZ Hub deve essere aperto (va bene ridotto a icona) e il firewall deve lasciare passare PTZ Hub sulla rete privata (la prima volta Windows lo chiede).

## Sicurezza

- Di base il collegamento accetta solo richieste dallo stesso PC (`127.0.0.1`).
- «Accetta comandi anche da altri dispositivi in rete» lo apre alla rete locale (tablet, secondo PC): la chiave resta obbligatoria.
- Le pagine web aperte nel browser non possono comandare la camera senza la chiave.
- La modalità sviluppo apre il collegamento alla rete finché resta accesa: le password della camera non escono mai, ma chi ha la chiave può leggere e muovere la camera. Spegnila quando hai finito (anche dalla rete, `POST /api/dev/off`).

---

## English summary

PTZ Hub is the control centre; OBS, Stream Deck, Companion and macro keyboards are remotes that go through it. Settings › External control shows the **OBS dock address** (OBS: Docks › Custom Browser Docks) and **Functions and keys…**, where every function has a copyable URL (Stream Deck “Website” action with background access, Companion Generic HTTP GET) and an assignable global key (Ctrl/Alt combination or F13–F24 for macro keyboards). Endpoints are listed in the table above; all require the account key `k=…`. By default only requests from the same PC are accepted.

**Developer mode** (Settings › External control, off by default) opens the link to the local network and adds read-only diagnostics under `/api/dev/` (info, live position without stopping the camera, command log with `since`, settings without passwords, calibration report) plus `POST /api/dev/calibrate`, `POST /api/dev/raw` (USB only, raw absolute values) and `POST /api/dev/off`. From another computer: `node tools/ptzdev.js --host IP:8765 --key KEY --save info`, then `watch`, `log --follow`, `calibrate`…
