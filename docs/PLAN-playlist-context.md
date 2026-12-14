# Piano: dalla coda alla playlist come contesto di riproduzione

**Stato:** Fasi 1–3 e 5 costruite (branch `claude/playlist-context`); la sezione
"A playlist instead of a queue — built" di `docs/ARCHITECTURE.md` descrive cosa è
in produzione. Restano il test sul telefono, la Fase 4 (due istanze) e la Fase 6
(pulizia).

## 1. Diagnosi: perché la radio si sovrappone alla coda di Spotify

Oggi (`src/providers/spotify/connect.js`) la riproduzione parte **una volta**
dall'album della traccia seme (`playFromAlbum`) e ogni traccia decisa dal walk
viene accodata con `POST /me/player/queue`. Tutti i problemi vengono da lì:

| sintomo | causa |
| --- | --- |
| tracce della radio che suonano dopo quelle che hai messo tu, o in mezzo | la coda di Spotify è **una sola FIFO**, condivisa tra radio e utente |
| impossibile correggere una traccia già accodata (cambio regole, skip) | non esiste un endpoint per **rimuovere** dalla coda |
| la radio torna alla prima traccia / suona l'album del seme | quando la coda si svuota il player torna al **contesto** = album del seme |
| entra l'autoplay di Spotify e il walk lo "segue" | contesto esaurito → autoplay; `/me/player/queue` lo mostra come se fosse coda |
| logica di recupero complessa (`stepsRanOut`, `RECOVERY_TRIES`, audit coda) | tutta serve a compensare un contesto che non controlliamo |

La coda non è il difetto in sé: il difetto è **il contesto da una traccia/album**.

## 2. Nuovo modello

Una **playlist privata unica**, "New Release Radio", riusata tra le sessioni, è
il contesto di riproduzione. Il walk la scrive in avanti; Spotify la suona da
solo.

```
 walk (core/)  ──decide──▶  buffer locale  ──POST items──▶  playlist privata
                                                               │ context_uri
                                                     Spotify suona in ordine
 poll /me/player ◀── context.uri + item.uri ── cursore = posizione nella playlist
```

Conseguenze dirette:

- **La coda utente torna dell'utente.** La radio non chiama più
  `/me/player/queue`. Quello che accodi tu dall'app Spotify suona prima, poi
  Spotify riprende la playlist da dove era. Nessuna sovrapposizione.
- **Niente precipizio.** Finché la playlist ha tracce dopo il cursore, il player
  va avanti; l'autoplay non entra mai.
- **La coda diventa revocabile, ma solo al cambio brano.** *(Rivisto dopo la
  Fase 0b.)* Il client non vede le rimozioni mentre suona: la coda si riscrive e
  poi si fa un riaggancio inudibile al cambio brano.
- **Skip = `next` nativo, sempre sicuro**, perché c'è sempre una traccia dopo.
- **Profondità piccola:** 2 brani impegnati dopo quello in onda *(rivisto: non
  90 minuti, perché quello che è nel client non si ritira)*.

## 3. Fasi

Ogni fase è una PR separata, testabile da sola.

### Fase 0 — Verifica sul campo (prima di scrivere codice)

Il progetto è già stato morso due volte da comportamenti di Spotify assunti e
non verificati. Con un account reale, uno script (`scripts/spike_playlist.mjs`,
non deployato) verifica:

1. traccia aggiunta a una playlist **mentre è il contesto in riproduzione** →
   viene suonata senza interruzioni?
2. rimozione di tracce **dopo** il cursore mentre suona → nessun salto/restart?
3. `PUT /me/player/play` con `context_uri` playlist + `offset.position` (o
   `offset.uri`) → parte davvero (ricordare: da ott. 2026 il bare `uris` non
   suona più)?
4. `/me/player` riporta `context.uri` = la playlist? e dopo una traccia accodata
   a mano dall'utente, il contesto riprende correttamente?
5. Endpoint e scope attuali (verificare se `/playlists/{id}/tracks` è ancora
   valido o se va usato `/playlists/{id}/items`, e le restrizioni delle app in
   development mode).
6. Desktop idle e telefono in tasca: il contesto playlist sopravvive meglio della
   coda?

**Uscita:** sì/no su ogni punto, annotato in `ARCHITECTURE.md`. Se 1 o 3 falliscono
il piano si ferma qui.

#### Risultati — 14 dic 2026, Spotify desktop su macOS (MacminiMarco)

Eseguita col connettore Spotify di Claude (non con il token dell'app), playlist
privata di prova `NRR spike — test contesto (da cancellare)`, brani brevi
(1–1:30) dall'archivio.

| # | verifica | esito |
| --- | --- | --- |
| 3 | `play` con `context_uri` della playlist | ✅ parte e suona. **Ma** un secondo `play` senza offset è ripartito dal brano 3, non dall'1: Spotify ricorda la posizione nel contesto → passare sempre `offset` |
| 1 | brano aggiunto mentre la playlist suona | ⚠️ **intermittente: 2 volte su 4.** Preso: aggiunta ~5 s dopo il `play`, e aggiunta a 30 s dentro un brano della playlist. Perso: aggiunta ~10 s dopo il primo `play` di una playlist appena creata, e aggiunta mentre suonava un brano della coda utente. Quando è perso, a fine contesto il player **torna al brano 1 e va in pausa**, cioè lo stesso sintomo di oggi |
| 1′ | segnale affidabile | ✅ `GET /me/player/queue` mostra esattamente ciò che il client ha caricato: il brano aggiunto compare subito se è stato preso, non compare mai se è perso. È un segnale per **verificare** ogni aggiunta |
| 1″ | un nuovo `play` del contesto | ✅ ricarica tutta la playlist, comprese le aggiunte perse |
| 4 | coda utente e playlist insieme | ✅ il brano accodato dall'utente suona prima, poi Spotify riprende la playlist dal punto giusto. Nessuna sovrapposizione |
| 2 | rimozione dopo il cursore | ❓ non verificata: lo strumento del connettore usa un body che `DELETE` rifiuta ("No uris provided"). Va provata con il token dell'app |
| 5 | API attuali (changelog feb/mar/dic 2026) | `/playlists/{id}/tracks` **rimosso** → usare `/playlists/{id}/items` (GET/POST/PUT/DELETE); creare con `POST /me/playlists` (`/users/{id}/playlists` rimosso); player (`play` con `context_uri`/`offset`, `queue`, `next`) invariato; `GET /tracks?ids=` di nuovo disponibile nel tier Personal; "Development Mode" rinominato **Personal tier**. Changelog di maggio e luglio non letti |
| 6 | telefono / altri dispositivi | ❓ non verificata (serve il telefono in mano) |

**Conclusione.** *(Corretta dalla Fase 0b: quelle aggiunte non erano perse, ma
arrivate dopo 16–23 s.)* La premessa del piano ("le aggiunte a un contesto in corso
vengono prese") **non regge da sola** sul client desktop: metà delle aggiunte va
persa senza errori. Il piano non si ferma, perché i test 1′, 1″ e 4 danno gli
strumenti per una variante robusta (sotto). Ma la Fase 2 cambia.

#### Variante: playlist come contesto, con verifica e riaggancio

1. **Ogni aggiunta va verificata.** Dopo `POST /items`, il provider controlla
   `/me/player/queue`: se il brano compare, è preso.
2. **Un'aggiunta non presa si recupera, in ordine di preferenza:**
   a. **Riaggancio al cambio brano.** Quando il brano corrente sta per finire
      (ultimi ~2 s) o appena è iniziato il successivo, si manda
      `play(context_uri, offset.uri = brano corrente, position_ms)`. Il client
      ricarica la playlist intera (1″). Da misurare: quanto è udibile.
   b. **Ricaduta sulla coda:** `POST /me/player/queue` del solo brano successivo,
      come oggi. Garantisce la continuità, ma riporta la sovrapposizione con la coda
      utente per un brano.
3. **Mai lasciare che il client arrivi alla fine di ciò che ha caricato.** La
   condizione da sorvegliare è "il client ha caricato < 1 brano dopo il cursore".

#### Fase 0b — da fare prima della Fase 1, con il token dell'app

Uno script nel browser (`scripts/spike_playlist.html`, servito da Vite in dev,
riusa `auth.js` con gli scope di playlist) misura ciò che il connettore non può:

- `DELETE /items` per URI e per posizione/`snapshot_id`, mentre la playlist suona;
- il riaggancio (2a): è udibile? quanto dura il buco?
- quante aggiunte vengono perse su 20 tentativi, su desktop **e su telefono**,
  e se c'entra il tempo dall'ultimo `play` o la coda utente;
- il client riprende le aggiunte dopo un evento, per esempio pausa e ripresa?

**Come eseguirla.** La pagina è `scripts/spike/playlist.html` (+ `playlist.js`):
solo in sviluppo, non entra nella build.

1. `npm run dev -- --host 127.0.0.1` e apri
   `http://127.0.0.1:5173/new-release-radio/scripts/spike/playlist.html`.
2. **Accedi con gli scope delle playlist.** Il redirect passa dalla radice
   dell'app (l'unico URI registrato) e torna alla pagina (`login({ extraScopes,
   returnTo })` in `auth.js`). La sessione ottenuta vale anche per la radio.
3. Scegli il dispositivo e premi **Prepara playlist di prova**: crea
   `NRR spike 0b — test contesto (da cancellare)` con `POST /me/playlists`.
4. Esegui **A** (~6 min), **B** (~1 min), **C** (~3 min). C chiede due volte se
   hai sentito un buco, e quindi serve ascoltare. Per il telefono: scegli il
   telefono come dispositivo e ripeti A.
5. **Copia risultati (JSON)** e incollali nella conversazione, poi **Pausa e
   cancella la playlist di prova**. Il secondo pulsante cancella anche la playlist
   della Fase 0.

#### Risultati Fase 0b — 14 dic 2026, Spotify desktop su macOS (MacminiMarco)

Dati completi in [`spike-0b-results.md`](spike-0b-results.md). Il test D (copia
nel client) è stato aggiunto durante l'esecuzione, quando A si fermava al
secondo gruppo.

| test | domanda | esito |
| --- | --- | --- |
| A | le aggiunte durante la riproduzione arrivano? | ✅ **20/20.** 14 visibili nella coda del client in 2,2–3,0 s, **6 in 16–23 s**. Nessuna persa. Ritardi più frequenti con un brano della coda utente in mezzo (3/5). La pausa/ripresa non accelera (0/2). I "persi" della Fase 0 erano quasi certamente ritardi |
| D | dopo una riscrittura, `play` suona il contenuto nuovo? | ✅ 6/6 con **3 s** tra scrittura e `play`, per posizione e per uri. ❌ Con 0,8–1 s: contenuto **vecchio** (playlist riscritta) o **niente** (playlist appena creata, `play` 204 ma silenzio) |
| B | si possono togliere brani dopo il cursore? | ⚠️ L'API sì: `DELETE /items` con `{"items":[{"uri":…}]}`, anche con `positions`; `tracks` e `uris` → 400 "No uris provided". Una risposta 200 non ha rimosso nulla (con lo `snapshot_id` letto prima): va verificata rileggendo. **Ma il client che suona non vede le rimozioni**: dopo 30 s i brani tolti erano ancora nella sua coda. Nessun disturbo alla riproduzione |
| C1 | riaggancio (`play` sullo stesso contesto) al cambio brano | ✅ **Nessun buco udibile.** Confermato in 0,85 s; il client ricarica la playlist |
| C2 | riaggancio a metà brano, alla stessa posizione | ⚠️ **Buco breve udibile** (confermato in 0,38 s, posizione ripresa a +0,4 s) |
| — | brani sostituiti dal client | ⚠️ Il client ha suonato `70vbC4…` "Movement 13 - Hope Taking Flight" come `1w6P70…` "… **- Visualizer**": altro uri, titolo con suffisso, **nessun `linked_from`**, e `GET /tracks?market=from_token` non segnala nulla. Riconoscibile solo con titolo che inizia uguale + stesso artista (o ISRC) |
| — | telefono | ❓ non provato |

#### Cosa cambia nel progetto

Le conclusioni della Fase 0 vanno corrette, e il modello si semplifica:

1. **Aggiungere funziona, con un ritardo fino a ~25 s.** Basta scrivere il brano
   successivo con margine: appena parte un brano (≥ 60 s nell'archivio), la
   playlist deve già contenere i due successivi. Verifica con
   `/me/player/queue`, ma "non ancora visto" diventa "perso" solo dopo 30 s.
2. **La coda della playlist non si riscrive mentre suona.** Le rimozioni non
   arrivano al client. Quindi il buffer *impegnato* resta piccolo (2 brani dopo
   quello in onda), non 90 minuti. La profondità per il telefono in tasca va
   ripensata (vedi rischi).
3. **Ogni correzione passa da un riaggancio al cambio brano**, inudibile (C1):
   riscrivere la playlist, aspettare ≥ 3 s, e a ~1,5 s dalla fine del brano mandare
   `play(context_uri, offset.uri = prossimo, position_ms 0)`. Copre: cambio
   regole, skip verso un brano diverso, aggiunta non arrivata in tempo, playlist
   modificata dall'utente. Mai a metà brano, salvo un comando esplicito
   dell'utente (C2 si sente).
4. **Mai `play` subito dopo una scrittura:** almeno 3 s (D).
5. **Riconoscere il brano in onda anche per contenuto, non solo per uri.** Su
   `main` il provider mappa già il relinking che l'API *dichiara*
   (`/tracks?market=from_token`, c8a1efc: `archiveRefOf`/`canonicalRef`). La
   sostituzione con la versione "Visualizer" sfugge a quella mappa: altro uri,
   titolo con suffisso, e l'API non segnala nulla. Serve un ripiego per
   contenuto (ISRC, o titolo che inizia uguale + stesso artista) su quello che il
   player riporta. Non è verificato quanto spesso capiti con la coda di oggi.
6. **Una playlist nuova per sessione** non serve: con l'attesa di 3 s la stessa
   playlist si riusa (D).
7. **Cancellare una playlist non è possibile con gli scope delle playlist.**
   `DELETE /playlists/{id}/followers` è stato rimosso (feb 2026: 403
   "Forbidden"). Il sostituto `DELETE /me/library?uris=spotify:playlist:…`
   risponde 403 "Insufficient client scope" con
   `playlist-modify-private`/`playlist-read-private`: serve uno scope di
   libreria. La radio deve quindi **riusare una sola playlist** e non cancellarla
   mai. Le 13 playlist di prova sono state tolte con il connettore Spotify di
   Claude.

### Fase 1 — Accesso alla playlist (`auth.js`, `api.js`, nuovo `playlist.js`)

- Scope aggiunti: `playlist-modify-private`, `playlist-read-private`.
  `auth.js` legge lo scope concesso: se manca, la radio continua in modalità coda
  (attuale) e il pannello offre "riconnetti per la riproduzione continua".
- `api.js`: `createPlaylist`, `playlistItems(id, offset)`, `addItems(id, uris, position?)`,
  `removeItems(id, items, snapshotId)`, `replaceItems`. Policy di retry: `add` e
  `remove` una volta, riconciliati leggendo la playlist (come oggi `queue`).
- `providers/spotify/playlist.js`: trova-o-crea la playlist (id salvato in
  `localStorage`, verificato all'avvio; ricreata se cancellata dall'utente).
  Descrizione con marcatore riconoscibile, così non si confonde con playlist
  dell'utente.

### Fase 2 — Il provider con contesto (`connect.js`, `provider.js`)

- Nuova capability **`CAPS.CONTEXT`** in `provider.js` (accanto a `CAPS.QUEUE`,
  non al suo posto: YouTube e un'eventuale ricaduta non cambiano).
- Nuovi membri del contratto:
  - `startContext(tracks, { at })` — svuota la playlist, scrive seme + buffer,
    `play` con `context_uri` + offset 0;
  - `extend(tracks)` — append in coda;
  - `rewriteTail(fromPosition, tracks)` — taglia dopo il cursore e riscrive;
    *(Fase 0b: il client non lo vede, quindi va sempre seguito da `reanchor`)*
  - `reanchor(nextRef)` — `play(context_uri, offset.uri)` a ~1,5 s dalla fine del
    brano, almeno 3 s dopo l'ultima scrittura;
  - `contextRefs()` — cosa c'è nella playlist dopo il cursore (sostituisce
    `queuedRefs()`, senza il problema dell'autoplay mescolato);
  - `inContext(snapshot)` — il player sta suonando la *nostra* playlist?
- `poll()` aggiunge `context` (uri) allo snapshot.
- **Potatura della testa:** le tracce già suonate oltre una finestra (es. 50)
  vengono rimosse, così la playlist resta piccola e la posizione resta stabile.
  Una sola richiesta ogni tanto, mai durante uno skip.
- `enqueue`/`skip` restano per la modalità coda; `playFromAlbum` sparisce dal
  percorso principale.

### Fase 3 — Il motore (`radio/useRadio.js`)

È la fase più grande: il ramo `CAPS.QUEUE` (~400 righe) viene affiancato da un
ramo `CAPS.CONTEXT` molto più semplice.

| oggi (coda) | domani (contesto) |
| --- | --- |
| `topUpQueue` + audit periodico | `extendBuffer`: se minuti dopo il cursore < `targetDepth()`, `extend()` |
| `queuedRefs` con riconciliazione | `bufferRefs` = finestra della playlist, letta con `contextRefs()` |
| `stepsRanOut`, recupero da coda esaurita | rimosso: con buffer pieno il caso non esiste; resta solo "silenzio a fine buffer" |
| skip: controlla la coda, `next` o `play` | skip: `next` sempre |
| cambio regole: una traccia di ritardo | `rewriteTail(cursore+1, …)` + `reanchor` al cambio brano: effetto dalla prossima traccia |
| riconoscimento del brano in onda per uri | per contenuto (ISRC, titolo che inizia uguale + artista): il client sostituisce brani con altre versioni |
| traccia avviata a mano → il walk segue | uguale; in più: **fuori contesto** (l'utente ha messo un album suo) = la radio è in pausa logica, mostra "Riprendi la radio" e non tocca nulla |

Regole che restano invariate e vanno preservate:
- *una richiesta persa cambia ciò che sappiamo, non ciò che è vero* (snapshot stale);
- pausa sacra; nessun `play` replicato dopo un'interruzione di rete;
- `START_GRACE_MS` / trasferimento del dispositivo per il desktop idle;
- shuffle forzato off (con shuffle on la playlist esce in ordine sbagliato);
  repeat forzato off (repeat `context` riavvolgerebbe la playlist).

### Fase 4 — Due istanze, un account

La playlist dà finalmente uno stato condiviso senza server: la **descrizione
della playlist** può portare un *lease* (`radio:<istanza>:<scadenza>`), rinnovato
a ogni `extend`. Un'istanza che vede un lease altrui valido non scrive: diventa
telecomando (mostra, pausa, skip) finché il lease scade o l'utente preme "guida
da qui". Da verificare in fase 0 che la descrizione sia leggibile/scrivibile
senza ritardi di cache rilevanti; altrimenti si accetta il comportamento
"entrambe accodano, la musica non si ferma".

### Fase 5 — Test e documentazione

- `scripts/net_tests.mjs`: lo stub Spotify modella una playlist reale (items,
  snapshot_id, contesto, cursore) e la coda utente separata. Casi nuovi:
  - l'utente accoda 2 tracce sue → suonano, poi la radio riprende senza duplicati;
  - cambio regole a metà traccia → la prossima traccia è già quella nuova;
  - 3 skip rapidi → mai fuori dalla playlist;
  - rete persa 2 h con buffer 90 min → silenzio a 90 min, ripresa al ritorno;
  - scope mancante → modalità coda, invito a riconnettere;
  - playlist cancellata dall'utente a sessione in corso → ricreata;
  - due istanze → una guida, l'altra telecomando.
- I test esistenti della modalità coda restano (è la ricaduta).
- `docs/ARCHITECTURE.md`: rimuovere "No playlist objects" da *Deliberately absent*
  spiegando perché la regola è caduta; chiudere "the open decision".
- `docs/PROVIDERS.md`: `CAPS.CONTEXT` nel contratto.
- `README.md`: nuovo consenso e la playlist che compare nell'account.

### Fase 6 — Pulizia (dopo qualche settimana di uso reale)

Se la modalità contesto regge, la modalità coda resta solo come ricaduta per
scope negato e si eliminano le parti di recupero non più raggiungibili.

## 4. Rischi

| rischio | mitigazione |
| --- | --- |
| Spotify non riprende le tracce aggiunte a un contesto in corso | fase 0; il piano si ferma |
| restrizioni API per app in development mode | fase 0, punto 5 |
| l'utente vede/modifica la playlist | nome e descrizione chiari; la radio legge la playlist prima di riscriverla (`snapshot_id`) e si adatta |
| impegno in avanti (tracce già scritte) | buffer impegnato di 2 brani; correzioni con riaggancio al cambio brano |
| telefono in tasca senza rete: con 2 brani impegnati la musica finisce dopo ~8 min | da misurare sul telefono: se il client tiene la connessione anche in tasca, il riaggancio non serve e il buffer si può allungare; altrimenti si sceglie una profondità più lunga accettando l'impegno |
| aggiunte che arrivano dopo 25 s | scrivere con ≥ 1 brano di margine; verificare con `/me/player/queue`, riaggancio se dopo 30 s non c'è |
| non verificato sul telefono | ripetere A e C con il telefono come dispositivo prima della Fase 3 |
| un nuovo schermo di consenso | ricaduta automatica alla coda se negato |

## 5. Ordine consigliato

Fase 0 → 1 → 2 → 3 (con flag `?mode=context` per provarla in parallelo alla
coda) → 5 → attivazione di default → 4 → 6.
