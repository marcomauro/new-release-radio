# Fase 0b: risultati grezzi

Spotify desktop su macOS (MacminiMarco), 14 dic 2026, pagina `scripts/spike/playlist.html`.

## D: copia della playlist nel client (playlist 48mYZyIqG4TJEWwXUkCYII)

Contenuto sostituito, 3 s di attesa, poi `play`. 6 giri alternati.

| giro | partenza | `play` | suona | caricato |
| --- | --- | --- | --- | --- |
| 1 | posizione | 204 | nuovo | nuovo |
| 2 | uri | 204 | nuovo | nuovo |
| 3 | posizione | 204 | nuovo | nuovo |
| 4 | uri | 204 | nuovo | nuovo |
| 5 | posizione | 204 | nuovo | nuovo |
| 6 | uri | 204 | nuovo | nuovo |

Nelle esecuzioni precedenti, con solo 0,8–1 s tra la scrittura e il `play`:
- su una playlist riscritta, ha suonato il **contenuto vecchio** ("Lil Things", primo brano del gruppo precedente);
- su una playlist appena creata, `play` accettato (204) e **niente in riproduzione** (il client la vedeva ancora vuota).

## A: aggiunte durante la riproduzione (una playlist nuova per gruppo, 3,5 s prima del `play`)

| prova | variante | ritardo nominale | t reale (ms) | esito | visto dopo (ms) |
| --- | --- | --- | --- | --- | --- |
| 1.1 | semplice | 3 s | 3719 | preso | 2806 |
| 1.2 | semplice | 10 s | 10564 | preso | 2924 |
| 1.3 | semplice | 20 s | 20730 | preso | 2721 |
| 1.4 | semplice | 40 s | 40712 | preso | 3044 |
| 1.5 | semplice | 60 s | 60459 | preso | 2694 |
| 2.1 | semplice | 3 s | 3742 | preso | 2564 |
| 2.2 | semplice | 10 s | 10577 | preso | 2689 |
| 2.3 | semplice | 20 s | 20807 | preso | 2886 |
| 2.4 | semplice | 40 s | 40729 | **in ritardo** | 22672 |
| 2.5 | semplice | 60 s | 60717 | preso | 2686 |
| 3.1 | coda utente | 3 s | 3950 | **in ritardo** | 16301 |
| 3.2 | coda utente | 10 s | 17468 | **in ritardo** | 16124 |
| 3.3 | coda utente | 20 s | 30581 | preso | 3014 |
| 3.4 | coda utente | 40 s | 40580 | **in ritardo** | 23012 |
| 3.5 | coda utente | 60 s | 60802 | preso | 2793 |
| 4.1 | pausa/ripresa | 3 s | 3866 | **in ritardo** (pausa/ripresa: no) | 21129 |
| 4.2 | pausa/ripresa | 10 s | 22115 | preso | 2883 |
| 4.3 | pausa/ripresa | 20 s | 25966 | **in ritardo** (pausa/ripresa: no) | 21548 |
| 4.4 | pausa/ripresa | 40 s | 44726 | preso | 2791 |
| 4.5 | pausa/ripresa | 60 s | 60589 | preso | 2181 |

**Totale: 20/20 presi, 14 in 2,2–3,0 s, 6 in 16–23 s, 0 persi.** Pausa e ripresa non accelerano (0/2).
Tutte le aggiunte sono state fatte con la playlist come contesto attivo (`context.uri`).

## Sostituzioni di brano viste dal client

- `70vbC4BGJn2AMUEhRxYBoq` "Movement 13 - Hope Taking Flight" (Floating Points) è suonato come
  `1w6P70KQ5tux0YRGlg6HEK` "Movement 13 - Hope Taking Flight **- Visualizer**". Nessun `linked_from`,
  e `GET /tracks/{id}?market=from_token` non segnala relinking. Riconoscibile solo con il titolo che
  inizia uguale e lo stesso artista.

## B: rimozione dopo il cursore (playlist 0M00bSE9qyNFlph0S8fUSd, 7 brani)

Attesa fino a 30 s per vedere sparire il brano dalla coda del client. Campionamento della riproduzione ogni secondo (77 campioni).

| formato del body `DELETE /playlists/{id}/items` | risposta | brano tolto dalla playlist | sparito dalla coda del client |
| --- | --- | --- | --- |
| `{items:[{uri}], snapshot_id}` (snapshot letto prima) | 200 | **no** (ancora presente alla fine) | no |
| `{tracks:[{uri}], snapshot_id}` | 400 "No uris provided" | no | no |
| `{uris:[uri]}` | 400 "No uris provided" | no | no |
| `{items:[{uri, positions:[3]}], snapshot_id}` | 200 | sì | **no, dopo 30 s** |
| `{items:[{uri}]}` senza snapshot | 200 | sì | **no, dopo 30 s** |

Disturbi alla riproduzione: nessuno. L'unico cambio registrato è il passaggio naturale a fine brano.

## C: riaggancio (playlist 3IlF8B9y0vCShSl96mcFZV)

| prova | comando | conferma | ascolto |
| --- | --- | --- | --- |
| C1 al cambio brano (~1,5 s dalla fine) | `play` 204, `offset.position` = brano successivo | 846 ms dal comando | **nessun buco** |
| C2 a metà brano (37,7 s → 38,1 s) | `play` 204, stesso brano, `position_ms` +350 | 375 ms dal comando | **buco breve** |

Il brano aggiunto prima di C1 era nella coda del client prima e dopo il riaggancio.

La prima esecuzione di C1 è stata ripetuta perché non si era potuto ascoltare.
