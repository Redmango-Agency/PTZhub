# Novità

Tutte le versioni di PTZ Hub (fino alla 1.3 si chiamava PTZ Panel). Il formato segue [Keep a Changelog](https://keepachangelog.com/it/1.1.0/) e le versioni seguono il [Semantic Versioning](https://semver.org/lang/it/).

## [Non ancora pubblicata]

## [1.6.0] — 2026-12-22

### Aggiunto
- **VISCA via RS232** (adattatore USB–RS232), per le camere senza presa di rete: Impostazioni › Telecamera › Protocollo «VISCA — cavo RS232», oppure «Cavo seriale (RS232)?» nel primo avvio. «Trova la camera» prova da sola velocità (2400–115200) e indirizzo (1–7) senza muoverla. Usa lo stesso comando delle camere di rete: velocità continue, STOP a metà movimento, richiamo verificato, taratura; il video resta su USB o HDMI. Se l'adattatore si stacca il collegamento riparte da solo e la testa viene fermata. Le inquadrature salvate via rete VISCA valgono anche via RS232 sulla stessa camera, se la camera usa le stesse unità; quelle salvate via USB no. Provato con una porta virtuale, non ancora con una camera vera.
- **Tasti a scelta per ogni inquadratura e funzione** (fino a 3 ciascuna): tasto singolo, con Maiusc, o combinazione. Si assegnano dall'editor dell'inquadratura (anche mentre la si crea), da «Tasti» in Regia e da Impostazioni › Comandi esterni › Funzioni e tasti. Tasto singolo = con PTZ Hub in primo piano, anche nelle viste Compatta e Laterale; con Ctrl, Alt o ⌘, oppure F13–F24 = ovunque. Il primo tasto si legge sulla miniatura. Un tasto scelto viene prima di quelli di serie 1–9 e 0; Esc, Spazio, frecce, PagSu/PagGiù e +/− del tastierino restano riservati. Regole in `src/shared/keys.js`.
- «F1–F12 e tastierino anche fuori da PTZ Hub» (spento di default), per tastierini USB e tastiere macro semplici.
- «Zoom e movimento insieme» in Impostazioni › Telecamera › Movimento: Automatico, Sempre insieme, Uno alla volta.
- Camere di rete che si muovono ma non dicono dove si trovano (o ignorano le posizioni assolute): l'inquadratura si salva da sola nella memoria interna della camera, con un avviso.

### Cambiato
- **Camere USB: niente più pausa a metà del richiamo.** Lo zoom aspettava la fine stimata del movimento della testa (nella prova con la camera finta 12,8 s per un richiamo). Ora parte subito dopo pan e tilt; se la camera lo scarta, la lettura dello zoom (che è vera) lo dice, si rimanda a testa ferma e da lì si torna a un gruppo alla volta.
- **Richiamo in un solo movimento** (VISCA): zoom, pan e tilt partono insieme invece di due tratti. Se la camera scarta il secondo comando PTZ Hub lo vede dalla posizione, lo rimanda, e da lì in poi va un gruppo alla volta, ricordandolo nel profilo. Le camere tarate con una versione precedente come «un gruppo alla volta» restano così.
- **Niente più passaggio oltre il punto** di default: «Arrivo sempre dallo stesso verso» era acceso per tutti e in onda si vedeva andare oltre e tornare. Ora si fa solo sugli assi dove la taratura ha misurato gioco, o accendendolo a mano.
- Pan e tilt arrivano più o meno insieme (movimento in diagonale), VISCA e ONVIF.
- Al richiamo il modo del fuoco si manda solo se è diverso, e lo zoom solo se cambia: la camera non rimette a fuoco senza motivo (VISCA).
- Gli impulsi (`nudge`, `zoom`) senza velocità indicata seguono Lento/Veloce della Regia; prima erano fissi al 60%. Chi vuole la velocità di prima aggiunge `speed=0.6` all'indirizzo.

### Corretto
- **VISCA, risposte in ritardo**: una risposta arrivata dopo il tempo massimo veniva abbinata alla domanda successiva, e da lì slittavano tutte (salvataggi e richiami che fallivano a caso con rete o camera lente). Ora si controlla la forma della risposta e quelle in ritardo si scartano.
- VISCA su UDP: anche il comando di partenza si ripete una volta (se si perdeva, la testa restava ferma con la freccia premuta). Sony: numerazione azzerata quando la camera non risponde (dopo un riavvio rifiutava tutto).
- **Sony (BRC, SRG)**: i richiami con posizione assoluta venivano rifiutati, perché quelle camere vogliono una velocità sola. PTZ Hub ora se ne accorge e si adatta.
- Memorie interne: gli account nuovi partono da numeri sotto 64 (Sony ne ha 64, PTZOptics 128; prima si arrivava a 190).
- ONVIF: se la camera rifiuta la memoria perché la testa si sta ancora muovendo, si riprova.
- VISCA: camera senza comandi del fuoco, il richiamo restava in attesa circa 5 secondi.
- **ONVIF**: camere che non rispondono a GetStatus risultavano «non risponde» anche se funzionavano; una sola risposta persa bastava a dare errore; STOP e comandi manuali potevano essere seguiti da un rinvio della posizione; le memorie interne fallivano sulle camere che scelgono da sole il codice della memoria; camere che rifiutano la velocità nei movimenti assoluti; precisione del richiamo: si tenta una correzione già oltre 0,0015 (prima 0,005, quasi 1 grado).
- **Camere USB «eco»**: dopo uno zoom fatto con PTZ Hub il richiamo credeva che fosse stato usato il telecomando e faceva «su e giù»; un clic dato durante un richiamo poteva partire dal punto d'arrivo del richiamo invece che da dove stava la testa; uno zoom lento a partire veniva preso per fermo e corretto avanti e indietro. Se lo zoom mostra che è stato usato il telecomando, il salvataggio avvisa.
- Stesso tasto o miniatura premuti più volte durante il richiamo: il movimento non riparte più da capo.
- Salvataggio durante un richiamo: il richiamo si ferma davvero prima della lettura; una risposta persa non fa fallire il salvataggio.
- Mentre si sceglie una combinazione i tasti globali sono sospesi: prima premerne una già in uso muoveva la camera.

## [1.5.11] — 2026-12-12

### Corretto
- **Camere USB «eco» (Tenveo): «su e giù» tra inquadrature che cambiano solo lo zoom.** La 1.5.10 mandava sempre pan e tilt passando dal valore accanto quando erano uguali all'ultimo comando (serviva solo dopo il telecomando): la testa faceva un passo e tornava. Ora pan e tilt uguali non si mandano; il passo accanto si fa solo richiamando l'inquadratura già attiva (`reRecall` dall'hub) o se lo zoom letto è diverso dall'ultimo mandato (telecomando usato).
- **Zoom avanti e indietro e fuoco che cerca.** Lo zoom delle camere «eco» passava dal controllo ad anello chiuso con fino a 8 rinvii alternati al valore accanto: lo zoom oscillava e la camera rimetteva a fuoco ogni volta. Ora un comando, attesa della lettura ferma (vera, per lo zoom) e al massimo una correzione se lo zoom è fuori di più di un passo.

## [1.5.10] — 2026-12-12

### Corretto
- **Camere USB che non dicono dove si trova la testa** (la Tenveo, misurata il 12/12/2026 con la modalità sviluppo e `tools/ptztest.js`): via USB pan e tilt letti sono solo l'eco dell'ultimo comando (lo zoom invece è vero); un valore uguale all'ultimo viene ignorato; un comando sullo stesso asse mentre la testa si muove viene **scartato** e «avvelena» la camera (rimandato uguale dopo, viene ignorato); pan e tilt nello stesso istante: il secondo si perde (con 100 ms di distanza no); un movimento partito non si ferma né con STOP né con i comandi a velocità, che vanno sempre a scatti. PTZ Hub mandava più comandi di fila credendo la testa già arrivata, perché la lettura gli dava ragione subito: «Lento» perdeva passi, PTZ Hub credeva la camera più avanti di dove era, e inquadrature e richiami finivano in punti diversi.
- Ora con queste camere (comportamento di default per le USB): **un asse per comando**, almeno 120 ms tra due comandi, e su ogni asse il comando dopo parte **solo quando il precedente ha finito** (tempo stimato dalla distanza: pan ~21°/s, tilt ~9°/s, più 0,45 s per partire e fermarsi); niente valori ripetuti (passo accanto e poi quello giusto); niente «arrivo dallo stesso verso» e niente comandi a velocità. «Lento» = passi minimi (circa due al secondo), «Veloce» = passi da 5, pannello OBS fino a 10; i clic rapidi si sommano. Il controllo finale del richiamo vale solo per lo zoom.
- **STOP** con queste camere ferma frecce, zoom e i comandi non ancora partiti; un richiamo già in viaggio arriva comunque in fondo (prima STOP mandava la posizione letta, che era il punto d'arrivo, e la camera la ignorava).

### Cambiato
- **Taratura USB**: prima controlla se la lettura di pan è solo l'eco del comando. Se sì misura soltanto lo zoom (pochi secondi) e la camera resta comandata a tempo; se la camera dice davvero dove si trova, fa la taratura completa come prima e torna al comando ad anello chiuso (`profile.usb.echo`).

### Aggiunto
- `tools/ptztest.js`: prova completa guidata della camera dalla rete (con la modalità sviluppo), log in `test-log/`.
- Modalità sviluppo: in `info` lo stato dei comandi a tempo (`driver.echoInfo`); i valori diretti tengono aggiornata la posizione che PTZ Hub conosce.

## [1.5.9] — 2026-12-12

### Aggiunto
- **Modalità sviluppo** (Impostazioni › Comandi esterni, spenta di default): per l'assistenza da un altro computer della stessa rete senza toccare il PC su cui gira PTZ Hub. Accesa, il collegamento esterno accetta richieste dalla rete (sempre con la chiave) e risponde agli indirizzi `/api/dev/…`: informazioni su programma, camera e driver, **posizione dichiarata dalla camera senza fermarla** (anche mentre si muove o dopo il telecomando), registro comandi a pezzi, impostazioni e inquadrature, rapporto di taratura; taratura avviata dalla rete; solo USB, valori assoluti mandati così come sono. Password della camera, chiave e miniature non escono mai. In Regia la pillola «Modalità sviluppo» ricorda che è accesa e porta al punto dove spegnerla; si spegne anche dalla rete.
- **`tools/ptzdev.js`**: comando per il Mac o un altro PC (`info`, `pos`, `watch`, `log --follow`, `settings`, `report`, `calibrate`, `raw`, `recall`, `nudge`, `zoom`, `stop`, `home`, `off`). Il comando pronto, con indirizzo e chiave, si copia dalle Impostazioni.

## [1.5.8] — 2026-12-03

### Aggiunto
- **Novità dopo ogni aggiornamento**: al primo avvio con una versione nuova compare una finestra semplice «Novità della versione …». In cima, se c'è qualcosa da fare, il riquadro **Da fare adesso** con i passi numerati e un tasto che porta al punto giusto (senza mai muovere la camera); sotto, **Cosa cambia** in poche righe. Chi ha saltato più versioni vede le cose da fare di tutte (senza doppioni) e le novità raggruppate, dalla più recente. Chi passa dalla 1.5.6 o dalla 1.5.7 vede quindi le due cose da fare della 1.5.7: risalvare le inquadrature e fare «Tara la telecamera».
- «Ho capito» la chiude e la segna come vista; Esc la chiude e ferma la camera come sempre (ricompare al prossimo avvio). Non compare alla prima installazione, né sopra il primo avvio guidato, né nelle viste Compatta e Laterale (lì un avviso rimanda alla vista Completa). Si riapre da Impostazioni › Generale › «Novità di questa versione» e, sul Mac, dal menu Aiuto; «Tutte le novità» apre la pagina della versione su GitHub.

### Cambiato
- L'avviso di nuova versione disponibile ricorda che dopo l'installazione PTZ Hub dice cosa cambia. Come sempre non scarica e non installa niente da solo.

## [1.5.7] — 2026-12-03

### Corretto
- **Le inquadrature tornano nello stesso punto, da qualunque posizione parta la camera** (VISCA, USB e ONVIF). Prima pan/tilt, zoom e fuoco partivano quasi insieme: molte PTZ economiche scartano un comando mentre la testa si muove (o interrompono il movimento in corso), quindi a volte lo zoom restava sbagliato o la camera arrivava più bassa o più a destra. Ora il richiamo manda un pezzo alla volta e aspetta che la camera sia davvero arrivata e ferma (rileggendo la posizione): se l'inquadratura è più larga prima allarga lo zoom e poi si sposta, se è più stretta prima si sposta e poi stringe. Alla fine rilegge tutti gli assi e rimanda quello rimasto fuori.
- **Gioco meccanico**: pan e tilt arrivano sempre dallo stesso verso (quello da cui eri arrivato quando hai salvato), passando un po' oltre il punto solo quando serve. Così lo stesso valore inquadra lo stesso punto anche sulle teste con un po' di gioco negli ingranaggi. Si può spegnere in Impostazioni › Telecamera › Movimento («Arrivo sempre dallo stesso verso»).
- **«Lento» che non partiva o andava a scatti con le camere VISCA**: era la velocità 1 su 24, troppo bassa per le teste economiche. Ora parte da 3 (Veloce da 12, zoom 2 e 5), si può regolare e la taratura trova la più bassa che la tua camera fa in modo regolare.
- **«Lento» a scatti con le camere USB**: era un passo ogni 0,6 secondi. Ora sono passi minimi ravvicinati e regolari (circa 4 al secondo), oppure la velocità minima della camera se la taratura vede che è abbastanza bassa.
- **Clic sulle frecce con le camere VISCA**: era un impulso brevissimo alla velocità minima, che spesso non muoveva la testa. Ora è un piccolo spostamento verificato rileggendo la posizione: se la camera non si muove il passo cresce, e quello buono si ricorda.
- **Salvataggio**: PTZ Hub aspetta che la camera sia ferma prima di leggere la posizione e controlla di avere tutti i valori (destra/sinistra, altezza, zoom); se ne manca uno compare un errore invece di salvare un'inquadratura a metà.

### Aggiunto
- **Avviso quando l'inquadratura non arriva esatta**: se dopo i tentativi un asse resta fuori, la Regia lo dice con l'asse e lo scarto («altezza (tilt) fuori di 37 unità»), invece di tacere. Anche le inquadrature vecchie a cui manca un valore si richiamano, con un avviso che propone di risalvarle.
- **Taratura della telecamera** (VISCA e USB), in Impostazioni › Telecamera e proposta alla fine del primo avvio: la camera si muove da sola per circa un minuto e mezzo (non farla in diretta: STOP, Esc o Spazio la fermano subito) e PTZ Hub misura velocità vere, passo minimo, se la camera accetta zoom e movimento insieme, gioco meccanico e precisione. Il risultato regola Lento, Veloce, clic delle frecce e richiamo; un riepilogo lo mostra e il rapporto completo si può copiare o salvare su file per mandarcelo. Alla fine la camera torna dov'era.
- **Velocità di Lento e Veloce regolabili** in Impostazioni › Telecamera › Movimento (anche per lo zoom). In Regia restano i due tasti Lento / Veloce.
- **Registro comandi** (Impostazioni › Telecamera): ultimi comandi mandati alla camera, risposte, avvisi, e a ogni richiamo i valori salvati e quelli letti. Si copia con un clic per mandarcelo.

## [1.5.6] — 2026-11-12

### Aggiunto
- **Griglia sull'anteprima**: tasto «Griglia» in basso a destra sull'anteprima, con le linee dei terzi e un mirino al centro esatto, leggibili sia sulle immagini chiare sia su quelle scure. La scelta si ricorda; mentre crei o modifichi un'inquadratura la griglia si accende da sola.
- **Centra con un clic**: attivi il tasto e clicchi sull'anteprima il punto da mettere al centro (per esempio il viso di chi parla): la camera lo porta al centro. Funziona con le camere USB, VISCA e ONVIF che comunicano la posizione. La prima volta usa una stima del campo visivo, poi ritrova nell'immagine il punto cliccato, corregge con uno o due piccoli passi e impara quanto si sposta l'immagine a ogni livello di zoom (anche se la camera è capovolta o specchiata), così le volte dopo è più precisa. In Regia è spento all'avvio e si spegne da solo dopo ogni clic, per non muovere la camera in diretta per sbaglio; nella modifica di un'inquadratura è acceso. Senza anteprima video (spenta, o su Windows lasciata a OBS o Zoom) i tasti non compaiono e un messaggio lo dice.

### Cambiato
- **Home non è più al centro del cerchio**: veniva premuto per sbaglio e la camera si spostava in diretta. Ora il centro del cerchio non fa niente; Home è un tasto piccolo sotto STOP e parte solo **tenendolo premuto mezzo secondo** (una barra si riempie; un clic da solo mostra solo un suggerimento). Da tastiera globale, pannello OBS, Stream Deck e indirizzi web Home funziona come prima.
- **Frecce con le camere USB**: un clic sposta la camera del passo più piccolo che fa davvero (PTZ Hub controlla rileggendo la posizione: se la camera non si è mossa il passo cresce un po' e il valore buono si ricorda). Tenendo premuto in «Lento» la camera va a piccoli passi regolari, più lenta della velocità minima della camera; «Veloce» resta fluido come prima.

### Corretto
- **Camera USB: un clic sulle frecce non la muoveva e «Lento» tenuto premuto andava troppo veloce** (Tenveo). Il clic era un comando a velocità bassissima per un attimo, troppo breve perché la camera partisse, e la velocità minima della camera è comunque alta: ora clic e «Lento» non dipendono più da quella velocità.
- **Camera USB mossa col telecomando: il richiamo di un'inquadratura non sempre la riportava sul punto salvato.** Causa probabile: via USB la camera continua a dichiarare l'ultima posizione ricevuta e ignora un comando uguale a quello, quindi richiamando l'inquadratura già usata (o premendo Home due volte) non si muoveva. Ora il richiamo manda sempre pan, tilt e zoom e, per gli assi che risultano già sul punto giusto, passa prima da un valore accanto (un passo) e subito dopo da quello giusto: la camera può fare un piccolissimo scatto, ma arriva. Anche il modo del fuoco (automatico o manuale) si rimanda sempre, perché il telecomando può averlo cambiato.
- Salvataggio di un'inquadratura USB: la posizione si rilegge sempre dalla camera; se la camera non la comunica compare un errore invece di salvare coordinate forse vecchie.
- Muovere la camera a mano nell'app (frecce tenute, zoom, fuoco) ora interrompe anche un richiamo VISCA o ONVIF in corso, come già STOP e Home: prima zoom e fuoco dell'inquadratura potevano arrivare dopo. Un impulso dallo Stream Deck non ferma più a metà un movimento fatto a mano nell'app.

## [1.5.5] — 2026-11-08

### Corretto
- **Telecamere Dahua (e simili) con autenticazione ONVIF attiva**: la password giusta, la stessa che apre la pagina web, poteva essere rifiutata («Sender not Authorized») per colpa dell'orologio della telecamera: l'ora che dichiara non è quella con cui controlla l'accesso (fuso orario o ora legale sbagliati). Ora PTZ Hub prova da solo, con pochi tentativi, i modi di accesso che funzionano anche in questi casi (ora del PC, ora locale della telecamera, Digest HTTP) e si ricorda quello buono per ogni telecamera, così ai collegamenti successivi entra al primo colpo. Non serve più togliere l'autenticazione ONVIF.
- Con la password rifiutata PTZ Hub riprova da solo ogni 2 minuti invece che ogni 5 secondi, e non ripete i tentativi per cercare il video: molte telecamere bloccano l'utente dopo pochi errori. Se la telecamera ha bloccato l'utente, il messaggio lo dice e spiega di aspettare qualche minuto.

### Aggiunto
- Primo avvio, password rifiutata: compare la risposta esatta della telecamera (utile per l'assistenza) e due consigli nuovi: sulle Dahua l'utente ONVIF ha una password sua, che non cambia quando si cambia quella della pagina web (Impostazioni › Sistema › Account › Utente ONVIF); controllare data, ora e fuso orario della telecamera. Anche la guida spiega questi casi.

## [1.5.4] — 2026-11-08

### Aggiunto
- **Telecamere con password nel primo avvio** (Dahua, Hikvision e simili): se la telecamera chiede utente e password compare un riquadro dove scriverli e provarli subito, senza passare dalle Impostazioni. Se vengono rifiutati, si aprono i consigli: ONVIF spento (dove attivarlo su Dahua e Hikvision), telecamera nuova da attivare, password dimenticata, e un pulsante per aprire la pagina web della telecamera. Lo stesso riquadro compare se è il video a chiedere la password. Utente e password accettati vengono salvati con la telecamera.
- **Guida passo passo** per chi usa PTZ Hub per la prima volta ([docs/guida.md](docs/guida.md), in inglese [docs/guide.md](docs/guide.md)), raggiungibile dal primo avvio con «Serve aiuto?»: password, telecamera che non compare, USB, video, comandi, inquadrature.

### Corretto
- Le telecamere virtuali (OBS Virtual Camera, Snap Camera, NVIDIA Broadcast e simili) non compaiono più tra le telecamere USB da comandare; nelle Impostazioni sono in fondo, segnate come virtuali.
- Telecamera ONVIF senza movimento: la verifica dice «telecamera senza movimento, solo video» invece di «non risponde».
- Impostazioni › Telecamera: se la telecamera chiede la password, il messaggio porta direttamente alle caselle di «Accesso».

## [1.5.3] — 2026-11-08

### Cambiato
- **Movimento fine**: «Lento» ora muove la camera alla velocità più bassa, per centrare con precisione; «Veloce» è quello che prima era il lento. Vale per le frecce a schermo e da tastiera (Maiusc = sempre lento).
- **Camera USB su Windows: movimento fluido** se la camera accetta i comandi a velocità (gli stessi del telecomando): niente più scatti di un grado alla volta, e un clic sposta di pochissimo. Se la camera non li accetta si continua a passi, e un avviso lo dice. Si può spegnere in Impostazioni › Telecamera › «Movimento fluido via USB». Per sicurezza la camera si ferma da sola se PTZ Hub smette di confermare il movimento o si chiude.
- **Avviso di nuova versione più pronto**: il controllo parte 3 secondi dopo l'avvio (prima 20), poi ogni 6 ore e quando torni sulla finestra dopo almeno un'ora; se non riesce si riprova dopo 15 minuti. Oltre al tasto «Scarica» in alto compare un avviso, visibile anche nella vista Compatta.

### Corretto
- **Inquadrature via USB che andavano solo in orizzontale**: alcune camere, mentre la testa si muove, scartano il secondo valore (l'altezza). Ora, se la camera si ferma senza essere arrivata, PTZ Hub rimanda un asse alla volta finché non è sul punto salvato: basta un clic.

## [1.5.2] — 2026-11-05

### Corretto
- **Camera USB non rilevata su Windows con la 1.5.1**: torna il modo di aprire la camera della 1.5.0 (senza il comando unico per pan e tilt aggiunto nella 1.5.1, la causa più probabile). Restano le correzioni della 1.5.1: prima di muoverla si rilegge la posizione vera e l'asse fermo non salta. Se la camera USB non si collega, un avviso dice la causa precisa (codice di Windows).
- **I comandi non scorrono più**: l'avviso «la telecamera non risponde» sta sopra l'anteprima invece di spingere giù i comandi; nelle finestre basse il cerchio si rimpicciolisce e, se serve, la colonna dei comandi scende accanto alle inquadrature.
- Tasti del cerchio un po' più scuri, visibili anche su schermi poco contrastati.

## [1.5.1] — 2026-11-05

### Corretto
- **Camera USB mossa col telecomando (o da OBS)**: le frecce partivano dall'ultima posizione conosciuta da PTZ Hub, quindi un clic su «Lento» poteva far saltare la camera di molto, e la freccia a destra poteva spostarla anche in su. Ora prima di muoverla PTZ Hub rilegge dove si trova davvero, e l'asse fermo resta fermo.
- **Modificare un'inquadratura non muove più la camera**: aprendo la modifica si possono cambiare nome e ordine o eliminarla senza toccare la diretta. «Porta la camera qui» la sposta sulla posizione salvata per ritoccarla; «Salva nome e posizione» compare solo dopo che la camera si è mossa.

## [1.5.0] — 2026-11-05

### Aggiunto
- **Cerchio con 4 frecce al posto del joystick**: premi = la camera si sposta di poco, per centrare l'inquadratura; tieni premuto = si muove. Home al centro del cerchio, STOP subito sotto. **Lento / Veloce** per il movimento e, a parte, per lo zoom (se la camera ha velocità variabili; altrimenti va alla sua). Le frecce della tastiera funzionano allo stesso modo, con Maiusc sempre lento. Zoom con «− Allarga» e «Avvicina +», fuoco rapido con «Metti a fuoco».
- **Miniature che si aggiornano con l'uso**: quando la camera arriva su un'inquadratura e nessuno la sposta a mano, la miniatura prende l'ultima immagine dell'anteprima.
- **Comando via cavo USB (UVC)**: terzo protocollo accanto a VISCA e ONVIF per le camere collegate al PC solo con il cavo USB. Funziona solo se la camera accetta pan, tilt e zoom via USB: PTZ Hub lo verifica nel primo avvio («Camera collegata via USB?») e in Impostazioni › Telecamera e mostra l'esito (pan, tilt, zoom e fuoco manuale: sì/no).
- Con la camera USB funzionano Regia, editor delle inquadrature, viste Compatta e Laterale, pannello OBS, indirizzi web, tasti globali e plugin Stream Deck: il movimento continuo è fatto di piccoli passi assoluti (25 al secondo), le inquadrature salvano la posizione esatta, Home porta al centro con lo zoom al minimo, STOP ferma subito anche un richiamo a metà strada.
- Avvisi chiari per la camera USB: «non accetta movimenti via USB» (con il consiglio di usare il cavo di rete e VISCA/ONVIF), «solo zoom», «occupata» (su Windows di solito da OBS: chiudi lì la sorgente, comanda la camera via rete oppure, su Windows 11, consenti a più app di usare la fotocamera), «non risponde» quando il cavo si stacca, con nuovo collegamento automatico.

### Cambiato
- **Inquadrature sempre nella posizione salvata (camera USB)**: il richiamo manda subito pan, tilt e zoom salvati, qualunque sia la posizione di partenza, e controlla che la camera ci arrivi; se la camera scarta il comando mentre si muove, lo rimanda.
- **Anteprima USB che lascia il posto a OBS e Zoom (Windows)**: senza OBS l'anteprima si vede; appena si apre OBS (o Zoom, Teams… usano la camera) si mette in pausa e la camera resta a loro; quando la camera si libera l'anteprima torna da sola. Se la camera è occupata si riprova ogni pochi secondi. I comandi funzionano sempre.
- **Viste Compatta e Laterale solo con le inquadrature**: Home e STOP restano nel cerchio delle frecce della vista completa (STOP sempre anche con Esc e Spazio).
- **Modifica delle inquadrature**: «Salva solo il nome» cambia il nome senza toccare la posizione; «Salva nome e posizione» salva anche la nuova inquadratura; l'ordine (e quindi il tasto) si cambia trascinando le miniature.
- **Camera USB su Windows insieme a OBS o Zoom**: PTZ Hub muove la camera senza aprirne il video, con la funzione di Windows per i comandi della camera (la stessa della scheda «Controllo telecamera» di OBS). OBS o Zoom continuano a usare il video, anche su Windows 10, senza impostazioni da cambiare; l'anteprima in PTZ Hub è spenta di default per le camere USB.
- **Primo avvio**: la procedura guidata cerca insieme le camere in rete e quelle collegate via USB; se in rete non c'è nessuna camera e c'è una sola camera USB, verifica subito se accetta pan, tilt e zoom.
- **Ricerca delle telecamere più precisa**: compaiono solo i dispositivi che rispondono come telecamere (VISCA via UDP, Sony o TCP, RTSP oppure ONVIF). Router, telefoni VoIP, stampanti e altri servizi con la sola pagina web non compaiono più.
- I testi sull'anteprima USB non dicono più che i movimenti passano sempre dalla rete: via USB funzionano se la camera lo permette.
- Un richiamo interrotto direttamente dalla camera (per esempio dalle frecce della Regia) non resta più segnato «In arrivo».

## [1.4.0] — 2026-10-31

### Cambiato
- Il programma si chiama **PTZ Hub**. Al primo avvio impostazioni e inquadrature di PTZ Panel vengono copiate in automatico; l'installer sostituisce la versione precedente.
- Nuova icona e nuovo logo.
- Interfaccia chiara rifatta da capo: Regia, editor delle inquadrature, impostazioni a pagina intera in cinque sezioni (Telecamera, Anteprima video, Inquadrature, Comandi esterni, Generale).

### Aggiunto
- **Primo avvio guidato** in tre passi: trova la telecamera, l'anteprima video, tutto pronto.
- Vista **Compatta**: colonna sempre in primo piano con inquadrature, Home e STOP, agganciata al lato scelto.
- Vista **Laterale**: linguetta sul bordo sinistro o destro dello schermo che si apre al passaggio del mouse.
- **Plugin per Stream Deck** con miniatura, nome e luce «in onda» sui tasti, più i comandi (STOP, Home, successiva/precedente, zoom, fuoco).
- Avviso «La telecamera non risponde» con «Riprova ora»; Regia vuota con «Crea la prima inquadratura»; schermata dei tasti rapidi.
- Miniature senza foto: segnaposto con il numero dell'inquadratura.
- Conferma prima di importare inquadrature; filtro «Con tasto» in Funzioni e tasti.
- Collegamento esterno: lo stato indica anche l'inquadratura in arrivo e la versione di PTZ Hub.

## [1.3.0] — 2026-10-31

### Aggiunto
- Centro operativo unico: app, pannello OBS, indirizzi web e tasti globali passano tutti dal programma e vedono la stessa inquadratura attiva.
- Pannello da agganciare in OBS (*Pannelli browser personalizzati*), aggiornato in tempo reale.
- Indirizzi web per ogni funzione (Stream Deck azione «Sito web», Bitfocus Companion) e tasti globali assegnabili, anche F13–F24 per le tastiere macro.
- Avviso quando su GitHub esce una nuova versione (non scarica e non installa nulla da solo).
- Versione per Mac di prova (dmg non firmato).

### Sicurezza e affidabilità
- STOP, Home o un comando manuale interrompono un richiamo in corso; i movimenti a impulso e quelli dal pannello OBS si fermano sempre.
- Durante la modifica di un'inquadratura i comandi da fuori aspettano; STOP passa sempre.
- Collegamento locale protetto da una chiave per account e dal controllo del nome host.

## [1.2.0] — 2026-10-31

### Aggiunto
- Interfaccia in italiano e inglese, scelta in automatico da Windows.
- Installer in italiano e inglese.
- Licenza MIT.

## [1.1.0] — 2026-10-31

### Aggiunto
- Prima versione pubblica: controllo VISCA over IP (UDP, TCP, Sony) e ONVIF, anteprima RTSP con ffmpeg, joystick, zoom e fuoco.
- Inquadrature con editor dedicato, salvate per ogni account Windows, con esportazione e importazione.
- Ricerca automatica della telecamera e del flusso video, installer per Windows.

[Non ancora pubblicata]: https://github.com/Redmango-Agency/PTZhub/compare/v1.5.11...HEAD
[1.6.0]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.6.0
[1.5.11]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.5.11
[1.5.10]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.5.10
[1.5.9]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.5.9
[1.5.8]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.5.8
[1.5.7]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.5.7
[1.5.6]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.5.6
[1.5.5]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.5.5
[1.5.4]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.5.4
[1.5.3]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.5.3
[1.5.2]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.5.2
[1.5.1]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.5.1
[1.5.0]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.5.0
[1.4.0]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.4.0
[1.3.0]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.3.0
[1.2.0]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.2.0
[1.1.0]: https://github.com/Redmango-Agency/PTZhub/releases/tag/v1.1.0
