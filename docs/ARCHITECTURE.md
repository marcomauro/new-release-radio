# Architecture

Three layers, one rule: **each one only knows the layer below it, through a
narrow interface.** That is what lets the rules change without touching the
player, and the player change without touching the rules.

```
 ┌──────────────────────────────────────────────────────────────────────┐
 │ ui/            Cover · Controls · Panel                              │
 │                knows: the engine's state object                      │
 └───────────────────────────────▲──────────────────────────────────────┘
                                 │  { current, why, upNext, cover, … }
 ┌───────────────────────────────┴──────────────────────────────────────┐
 │ radio/useRadio.js   the engine                                       │
 │   • owns the station and the selected provider                       │
 │   • branches ONLY on provider capabilities, never on provider id     │
 └───────────▲──────────────────────────────────────▲──────────────────┘
             │ station API                          │ provider contract
 ┌───────────┴───────────────────┐   ┌──────────────┴──────────────────┐
 │ core/                          │   │ providers/                      │
 │   graph.js   archive + index    │   │   spotify/connect  (full+queue) │
 │   rules.js   constraints/scorers│   │   youtube          (full, video)│
 │                                 │   │                                 │
 │   walker.js  the endless walk   │   │                                 │
 │                                 │   │                                 │
 │  pure, synchronous, testable in  │   │  async, all failures contained  │
 │  Node — no DOM, no network       │   │  and reported via poll()        │
 └─────────────────────────────────┘   └─────────────────────────────────┘
```

## Why the walk is pure

`core/` has no `fetch`, no DOM and no clock. A step is a function of
`(state, index, ruleset, seed)`, and the RNG is derived from
`(seed, step number)` rather than kept as a stream. Three things follow:

1. **The lookahead is free.** Peeking two tracks ahead and then committing them
   one at a time can never disagree with itself, so the "next" shown in the
   footer is exactly what will play — and, on Spotify Connect, exactly what has
   already been handed to the platform's queue.
2. **A walk is reproducible.** `(archive, seed, preset)` fully determines the
   sequence, which is what makes `scripts/walk.mjs` a real tuning tool and a
   station shareable as a URL.
3. **Rules are testable in the terminal.** No browser, no account, 0.5 ms per
   step over 873 tracks.

State is copied per step (a few Maps of ≤873 entries). Measured cost of 400
steps: ~200 ms total, so the copies are not worth optimising away.

## Why the engine branches on capabilities

`useRadio` never asks *which* provider it has; it asks what the provider can do:

| capability | strategy |
| --- | --- |
| `CAPS.QUEUE` | start once, then append each decided track. The platform owns continuity; `poll()` is the source of truth for what is on air. |
| no `CAPS.QUEUE` | advance the walk ourselves on `endedRef`, then `start()` the next track. |

This is the seam that keeps a future platform cheap. It also produces the
self-healing behaviour on Connect: whatever `poll()` reports becomes the cursor.
If the user starts a track by hand, the walk **follows** — and if that track is
in the archive, the walk continues from it, which is exactly what a listener
means by "play something like this".

The one visible consequence: after changing the ruleset, the track already handed
to the platform's queue still plays (one track of lag) and the walk re-decides
from there. The alternative — clearing the platform queue — means restarting
playback, which is worse.

**A start does not empty the queue.** `PUT /me/player/play` replaces the
*context*; whatever sits in the queue stays there and plays next, and no endpoint
removes it. The engine assumed the opposite until December 2026 — after "new
path", a search pick or a history click it forgot what it had queued, so the
previous path's next track played after the new first one and the walk
*followed* it as the listener's choice (Alfa Mist, then Snoop Dogg: three links
apart on the map). Every start now keeps those refs as **orphans**: when one
comes on air and is not a step the walk has decided, it is skipped with `next`
(audible for under a poll, ~2.5 s) and the walk stays where it is. A track the
listener picks in the Spotify app is never an orphan, so it is still followed.
`net_tests.mjs` cases 25 and 26; the stub's `play` keeps the queue, as Spotify's
does.

**Spotify does not always play the archive's id.** *Track relinking* swaps in
another release of the same song in the listener's market, and the player, the
queue and the history report that id. In one evening's history on a real
account, 8 of 15 tracks played under an id the archive does not have — and
every jump off the map in it sat next to one of them. The engine took each for
"the stream ran out" and jumped the walk ahead with a `play`. The provider now
maps those ids back (docs/PROVIDERS.md, "Refs are archive refs"); cases 27–28.

## Where each concern lives

| question | file |
| --- | --- |
| What is in the archive? | `core/graph.js` |
| What plays next, and why? | `core/rules.js` (see `docs/RULES.md`) |
| How is the walk carried out? | `core/walker.js` |
| How is it heard? | `providers/*` (see `docs/PROVIDERS.md`) |
| When does the next track start? | `radio/useRadio.js` |
| What does it look like? | `ui/*`, `index.css`, `theme.js` |

## The phone is a different machine

Not a smaller screen — a different set of rules:

| what changes | consequence |
| --- | --- |
| timers freeze when the app leaves the screen | the platform queue is filled to cover ten minutes of music while `document.hidden`, and the walk fast-forwards on return (`useRadio.js`, `targetDepth`) |
| the network comes and goes | the next section — the hardest case in the whole app |
| a browser video stops when the screen locks | YouTube is the declared fallback on touch; Connect is offered first |
| fingers, not pointers | 34 px minimum on anything tappable, under `@media (hover: none)` |
| `100%` height measures the large viewport | `100dvh`, with `100%` as the fallback |
| a square that must fit two dimensions | the cover is the largest square that fits the space **left over**: `.cover-slot` is a size container and the cover is `min(--cover, 100cqw, 100cqh)`. Sized from the viewport it could not shrink, and on a short window it overflowed upward onto the pills |
| landscape is wide and short | the stage becomes a two-column grid: cover left, everything else right |

## A network that answers sometimes

The hard case is not a network that is down — it is one that drops one request in
five. The whole design rests on one distinction:

> **A refusal changes what is true. A lost request only changes what we know.**

Collapsing the two is what produced the worst bug this app has had. A dropped
request threw the browser's raw `TypeError`, the provider turned that into an
empty snapshot, and the engine wrote it into state — so the screen said nothing
was playing while Spotify played on, and the obvious next tap sent a `play` that
restarted the track and threw away the queue.

Where the distinction lives now:

| layer | what it does |
| --- | --- |
| `providers/spotify/api.js` | one error shape, `{ kind: 'network' \| 'http' \| 'auth' }`; a deadline on every request (a stalled mobile connection hangs rather than failing); retries chosen per verb — reads freely, `queue` and `volume` once because the result is reconciled, `play`/`next`/`resume`/`seek` never, because a duplicate is audible |
| `providers/spotify/auth.js` | `acquireToken()` answers `token` / `network` / `rejected`. Only a rejection ends the session — a blip during the one minute an hour when a refresh is due used to be reported as "session expired" |
| `providers/spotify/connect.js` | a lost request returns `staleSnapshot()`, never `playing: false`; the notice is classified so transient kinds clear themselves; a network failure never marks a device as refusing volume |
| `radio/useRadio.js` | a stale snapshot is merged onto the last known state, position carried on the local clock (clamped at 45 s, then frozen); the link has a state that sets the poll cadence; the queue is topped up **during** an outage; user intents are replayed on recovery, playback commands never |

Two consequences worth stating on their own:

- **The queue is what keeps the station ours.** If it runs dry, Spotify autoplays
  and the walk starts *following* the player instead of driving it. So depth is
  measured in minutes of music, and the horizon counts the queue only — what is
  playing right now buys nothing, because when it ends we may be no more able to
  act than we are now.
- **And when it runs dry anyway, that is a state to recognise, not to follow.**
  Playback is started once from the seed track's **album** (Spotify no longer
  plays a bare `play([uri])`: since October 2026 the clients take it and stay
  silent), so a player that exhausts the queue falls back to that album. Either
  it goes on with tracks the archive does not have — read as running out when
  nothing of ours is left on the platform — or, before this change and with
  repeat on, it landed on the **first track of the session**. Following it would re-anchor the
  walk there and the station would silently start over. Stopped at position ~0
  with nothing of ours left on the platform is read as "the stream ran out": the
  walk advances past everything that played while we were blind and starts the
  next track. A stop anywhere else in a track is a pause, and pause is sacred.
- **A device that has gone wears the same shape, and a recovery has to be
  verified before it is repeated.** The Spotify app suspended in a pocket answers
  204 — no item, position 0, an empty queue — and a `play` into it makes no
  sound. The recovery used to fire again every cooldown and advance the walk one
  track each time: the screen read out a programme with nothing on air. The
  Spotify desktop left idle does a quieter version of the same: it takes a
  `play` addressed to it and sits there, pause glyph and no track, so ▶ appeared
  to do nothing. Now *every* `play` we send stays pending until the platform is
  seen playing; after `START_GRACE_MS` of silence it is sent once more, bringing
  the device forward with a transfer first, and then the radio stops and says
  what to do (`RECOVERY_TRIES`). While pending the walk does not move. A device
  that is not the active one gets that transfer before its first `play` as well —
  it is what the Spotify app itself does. A refused `play` stops it at once, with
  Spotify's reason. And how far a ran-out recovery advances is decided from evidence
  (`stepsRanOut`): the platform's word when it shows a track behind us, the
  clock when it shows nothing — a track cannot have finished before its own end,
  so a device that died mid-track costs a restart of that track, not the tracks
  queued behind it. A pause seen mid-track before the device went idle stays a
  pause.
- **Repeat and shuffle are the user's, and both are fatal to a walk.** They live
  on the account and survive between sessions, so the radio sets them off when a
  station starts, watches them on every poll, and after three refusals says which
  one is stuck and where to fix it.

### Two radios, one account — and a detection that had to be removed

A phone and a desktop can both run this app against one Spotify account, and then
both are steering: each sees a track it did not choose and follows it, and each
appends to the one queue they share. There is **no lock to take** — the two devices share nothing
but Spotify itself, `localStorage` is per-device, and this app has no server by
design.

A detection was built and then removed, and the reason is worth keeping, because
the idea is tempting enough to have a second time.

The signal was *an archive track in the platform's queue that we never handed
over*, on the argument that Spotify's own autoplay suggests from the whole
catalogue, of which 873 tracks are a rounding error. **That argument is wrong.**
The archive is not a random sample of the catalogue: it is a dense cluster of
mutually similar new releases, which is exactly what "more like this" serves. And
`GET /me/player/queue` returns the user queue *plus* what the player will pull
from the context — which, once our one-track context is spent, is autoplay. So
the queue fills with archive tracks nobody queued, on a single instance, and the
accusation fires continuously. Reproduced in the stub with one radio running:
two archive suggestions were enough.

The API has no field saying who queued a track, so the signal cannot be made
specific. It was not a threshold to tune; it was the wrong evidence.

Worse, the accusation was not free: standing down meant no top-ups, so a false
positive **caused** the dry queue it was meant to prevent, and playback stopped
until the user pressed "steer from here".

What remains true, and what a real fix would need:

- the root of this whole family of problems is that playback is started from a
  context we do not control — a **single track** until October 2026, the seed
  track's **album** since Spotify stopped playing a bare `play([uri])`. That is what
  makes the queue the only continuity we have, what sends the player back to the
  first track when the queue empties, and what lets autoplay into the queue at
  all;
- the alternative is to give Spotify a context it can play through — one rolling
  playlist, appended to as the walk decides. It costs the project's "no playlist
  objects, ever" rule and a `playlist-modify-private` scope, and it is how New
  Release Atlas simply kept playing;
- short of that, the honest position is to make the *effects* harmless rather
  than to identify the cause: never `play()` after the start except on an
  explicit user action or a confirmed stall. Two instances then both append and
  the music never stops.

### A playlist instead of a queue — built

**Status: built, playlist mode is the default for a session with the playlist
scopes.** An older session, or `?mode=queue`, keeps the queue as described above.
The field tests that decided the shape are in
[`docs/spike-0b-results.md`](spike-0b-results.md) and the plan in
[`docs/PLAN-playlist-context.md`](PLAN-playlist-context.md).

The queue was never the problem in itself — the **context** was: one track until
October 2026, the seed track's album since. A playlist the radio owns is now the
context, so Spotify plays through the walk by itself, the user's queue is theirs
again (what they add plays first, then Spotify comes back to the playlist), and
neither the album nor autoplay gets a turn while the playlist is ahead of the
cursor.

What the measurements imposed, and where it lives:

| measured on a real account | consequence | where |
| --- | --- | --- |
| appends reach the playing client in 2–3 s, a third of them in 16–23 s | the engine's depth stays as it was (one track ahead on screen, minutes when hidden); an append not yet shown counts as "on its way" for 30 s, so it is not appended twice | `station-playlist.js` `LATE_APPEND_MS`, `connect.js` `queuedRefs` |
| a `play` within ~1 s of a write plays the client's OLD copy, or nothing on a new playlist | every start waits 3.5 s after writing before its `play` | `station-playlist.js` `settle()` |
| removals never reach a playing client | nothing is removed mid-play; a start replaces the content right before the `play` that reloads it | `station-playlist.js` `replace()` |
| a `play` on the same playlist at a track boundary is inaudible; mid-track it is not | 9 s before the end of each track the provider checks that the client has the next one; if not, it plays the playlist again from it ~1.5 s before the boundary | `connect.js` `checkBoundary()` |
| the client may play another version (" - Visualizer") under another uri, with no `linked_from` | a track read back is matched by uri, then by content (first artist + title prefix) against the tracks we looked up | `connect.js` `fromPlatform()` |
| a playlist cannot be deleted with the playlist scopes | one playlist, found again by a marker in its description, never deleted | `station-playlist.js` `ensure()` |
| `POST /me/playlists` with `public: false` makes a PUBLIC playlist, and `PUT {public:false}` answers 200 and changes nothing | asked anyway, once per page; the README tells the listener to make it private in the Spotify app | `station-playlist.js` `keepPrivate()` |
| two top-ups at once (a start's, the loop's) each saw the next track missing and appended it: it played twice | playlist writes are serialised, and an append checks again when its turn comes | `station-playlist.js` `serial()`, `appendOnce()`; net_tests case 35 |
| a client that reaches the end of what it loaded goes back to the playlist's FIRST item — the first track of the session — and pauses. On a phone that is what a dropout or a page asleep in a pocket ends in: nothing can be appended, and the boundary check cannot run | the cursor only moves forward, so a client that went back is seen as such (`wrapped` in the snapshot) instead of dragging the record back with it. The engine then steps the walk past what the client played through and starts the next track — at once when the network returns, on ▶ when the page was reloaded (no autoplay on a load). Before, the whole session counted as "still ahead", nothing ever recovered, and the radio sat paused on the first track. A boundary check whose read was lost is tried again at the next poll | `station-playlist.js` `locate()`, `isBehind()`; `connect.js` `poll()`, `wrappedBehind()`; `useRadio.js` `pickUpAfterWrap`; net_tests cases 36–37 |

**One rule changes in the engine.** In queue mode a track the radio did not
choose is followed ("play something like this"). In playlist mode it is the
listener's — a track they queued, or an album they started — and the walk stands
aside: it says so once and waits for Spotify to come back to the playlist, whose
next track is still the walk's. After an album of their own, ▶ or ⏭ brings the
radio back. Rule changes still land one track later: the client cannot be made
to forget what it has loaded without a re-anchor, and that is kept for when it
is needed.

**Not yet measured:** the phone as the playing device (a 2-track buffer goes
silent after ~8 minutes in a pocket with no network, the same as the queue).

## Verification

Anything the sandbox cannot reach gets a stub, because a comment is not evidence.
The rule was learned the hard way: styling the Spotify embed's host element was
"verified" in an environment where the iFrame API never loaded, so nothing was
ever measured.

| script | what it proves |
| --- | --- |
| `scripts/walk.mjs` | the walk itself, in the terminal, with `--explain` and `--stats-only`. Runs in the deploy workflow as a smoke test |
| `scripts/rules_check.mjs` | that every control in the panel moves the walk: each one is turned end to end on the same seeds and the statistic it claims to drive must move, by a margin. Two once did nothing — see docs/RULES.md, "Every control must move the walk" |
| `scripts/net_tests.mjs` | what the radio does when the network comes and goes — Spotify stubbed at the network boundary with real state (a device, a current track, an actual queue — and in playlist mode the playlist, the client's own copy of it, and appends that never reach it), driven by Playwright. Cases 29–37 cover playlist mode. Every check asserts on what was **sent to the device** or what the screen **says** |
| `scripts/fit_tests.mjs` | whether the layout holds at eleven window sizes: the cover square and clear of the top bar, the title, the controls and the footer; the sleeve turning on a click; the panel's search field inside its column |

`net_tests.mjs` covers the cases that matter: a poll failing mid-track, a tap on
play during an outage, recovery after Spotify has moved on, a request that never
answers, a token refresh that fails for want of network, a refresh token that is
genuinely dead, a pocket plus an outage, a real `context.setOffline()`
transition, repeat and shuffle found on and refused, skipping — once, three
times in a row, twice faster than the queue can be refilled, and into a queue the
platform has emptied under us — and a
device that vanishes, one that accepts a `play` and never performs it, a pause
followed by the device going idle, and a cold ▶ on the Spotify desktop left idle
— which loads the track and does not play it until brought forward. It found
three bugs that reading the code had not: a nine-minute track made the
queue-depth horizon look covered and left one track queued behind it; a skip
trusted a record of the queue that the platform no longer agreed with; and the
ran-out recovery, given a device that had gone, advanced the walk one track per
cooldown for ever.

`fit_tests.mjs` exists because the square cover has broken four times, each time
differently and each time invisibly at whatever window size the author happened
to have open: squashed by a flex column, clamped on one axis while the other
stood, collapsed to a sliver in landscape, and finally overflowing *upward* onto
the top bar on a window that was wide enough but not tall enough. The cover is
now bounded by the space actually left for it (`.cover-slot` is a size container)
rather than by the viewport, which makes that last case impossible rather than
unlikely.

Both need a Chromium and are development tools — the deploy workflow does not run
them.

**Which build am I looking at?** The panel ends with the commit and the time it
was built, stamped in by `vite.config.js`. An installed PWA keeps serving the
version it already has until the service worker takes over on a real relaunch, so
"it is fixed" and "I can see the fix" are different claims — twice a deployed
change was reported as missing when it was only the cached build. The stamp turns
that into something you look at rather than argue about.

## Failure, by design

The radio should degrade, never break:

- the live archive is unreachable → the vendored snapshot answers, with a notice
  that fades;
- cover art fails at any of its three stages → genre-tinted placeholder;
- the Spotify token is genuinely refused → `poll()` reports `authError` and the
  panel offers to reconnect; the walk itself keeps going. A token refresh that
  merely *could not be sent* is not that, and changes nothing;
- the connection drops mid-track → the screen keeps what it knew, the queue keeps
  being fed, and nothing is restarted;
- no active Spotify device → a plain message, and YouTube remains available;
- a corner of the graph is exhausted → the walk jumps, and says so;
- constraints make a step impossible → they are relaxed in a documented order
  (`RELAX_ORDER`), repeats last.

## Deliberately absent

- **No graph rendering.** That is New Release Atlas. The only trace of the graph
  here is one caption: *shared artist · Kenny Dope*.
- **No server, no API keys in the bundle.** PKCE, client-side, or nothing.
- **No playlist *in the engine*.** The walk is still decided one step at a
  time and can change course at every track. On Spotify there is now exactly
  one playlist object — the radio's own, used as the playback context and
  rewritten as it goes (see "A playlist instead of a queue"). The rule "no
  playlist objects, ever" fell because the context it forced (one track, then
  an album) was the root of every overlap with the user's queue.
- **No AI.** The walk is a rule engine over a graph, so it is deterministic,
  free, private and works offline — the same choice the Atlas made for its
  prompt-to-playlist engine.
