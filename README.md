# New Release Radio

An **endless radio** over the [New Release Atlas](https://marcomauro.github.io/new-release-atlas/)
archive. It starts from one track and keeps walking the music graph — shared
artist, same genre and close in mood, shared genre — deciding the next track one step at a
time. No playlist, no end: a station that plays the archive the way it is
actually connected.

The map is the other project. Here there is **no graph on screen**: just the
cover of what is playing, its title, and one line saying why the walk chose it.

Archive: **1103 tracks · 6679 links · 12 genres** (playlists #1–#52 + 1 extra, updated 2026-11-23).

---

## What it is

- **A walk, not a playlist.** The engine holds a cursor and a lookahead of two
  tracks. It never materialises a list, so the stream is infinite by
  construction and every step can react to what you just heard (and to what you
  skipped).
- **Rules, in one file.** Which track comes next is decided by *which links are
  paths* (the Atlas's own kinds of link: today shared artist, same genre,
  shared genre — weighted as the Atlas weighs them, or as you tune them), *constraints* (hard: no repeats,
  artist spacing) and *scorers* (soft: graph affinity, genre inertia, mood and
  tempo continuity, exploration…), all in
  [`src/core/rules.js`](src/core/rules.js). See [`docs/RULES.md`](docs/RULES.md).
  Every control in the panel is checked to actually move the walk:
  `node scripts/rules_check.mjs`.
- **Provider-agnostic playback.** Spotify is an implementation, not an
  assumption. Everything above `src/providers/` deals in archive tracks and one
  playback contract, so a second platform is a new folder and a line in a
  registry. See [`docs/PROVIDERS.md`](docs/PROVIDERS.md).
- **Minimalist.** One screen, one accent colour (the genre of the track), three
  buttons. Everything else lives behind one chip.

```
   core/graph.js      the archive: nodes, links, neighbours
   core/rules.js      constraints + scorers          ← the rules live here
   core/walker.js     the endless walk, one step at a time
        │
   radio/useRadio.js  the engine: walk ⇄ player
        │
   providers/         Spotify Connect · YouTube
        │
   ui/                cover, two lines, three buttons
```

---

## Quick start

```bash
npm install
npm run dev -- --host 127.0.0.1   # http://127.0.0.1:5173/new-release-radio/
```

Open it at **`127.0.0.1`, not `localhost`**: Spotify no longer accepts
`localhost` redirect URIs (only loopback IPs), so a login started from
`http://localhost:5173/…` fails with *"redirect_uri: Not matching
configuration"*. `--host 127.0.0.1` makes Vite answer on that address.

The archive is fetched from the live Atlas at runtime, with the copy in
`public/graph.json` as the offline fallback — so the radio works with no setup,
and follows the Atlas as new playlists land there.

Watch the rules work without a browser or an account:

```bash
node scripts/walk.mjs -n 40                 # 40 steps of the default station
node scripts/walk.mjs -n 200 --preset drift --explain
node scripts/walk.mjs -n 500 --stats-only   # repeats, artist spread, genre runs
node scripts/rules_check.mjs --table        # does every panel control move the walk?
node scripts/archive_check.mjs --live       # can this build walk what the Atlas publishes?
```

Same seed + same preset + same archive = the same walk, every time.

Check what happens when the network comes and goes — the hardest thing to test by
hand, and the source of the worst bug this app has had:

```bash
node scripts/net_tests.mjs           # 42 cases, ~20 minutes
node scripts/net_tests.mjs --only 3  # just the recovery case
node scripts/net_tests.mjs --headed  # watch it happen
```

Spotify is stubbed at the network boundary and keeps real state — a device, a
current track, an actual queue — so every check asserts on what the app *sent to
the device* or what the screen *says*.

And that the layout holds at every window size — the square cover has broken four
times, each time invisibly at whatever size the author happened to have open:

```bash
node scripts/fit_tests.mjs           # 11 windows, ~1 minute
node scripts/fit_tests.mjs --shots /tmp/shots
```

Both need a Chromium that Playwright can drive; see
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), "Verification".

### Production build

```bash
npm run build     # dist/
npm run preview   # serve dist/ for a realistic check
```

> The app reads `graph.json` over `fetch`, so it needs a server (dev, preview,
> or Pages). Opening `dist/index.html` from the file system will not work.

---

## Listening

Two players ship, picked from the provider registry:

| player | what you hear | needs |
| --- | --- | --- |
| **Spotify Connect** | **whole tracks**, on your own Spotify device | Premium login |
| **YouTube** (default without a login) | **whole tracks**, the video playing where the cover is | nothing |

(A 30-second Spotify preview player and a silent "dry run" shipped until October
2026. Neither was a way to listen to a radio; `scripts/walk.mjs` and
`scripts/rules_check.mjs` do the dry run's job of watching the rules work.)

**YouTube** plays the video New Release Atlas matched to each track (the `yt`
field of `graph.json`, resolved offline there and confirmed by hand where it was
doubtful). Not every track has one, so on YouTube the walk only chooses tracks
that do; a track picked by hand without a video, or one whose owner has
disabled embedding, is passed over and the notice line says which and why.
YouTube's terms want the video seen, so it plays in the cover's square, with
nothing laid over it. Two limits come with
it on a phone: a browser may want the first tap on the video itself (the
radio says so), and a video does not play while the app is in the background.
Pick it in the panel, or open `?player=youtube`.

**Spotify Connect is the real radio.** The radio plays from **one private
playlist of its own**, "New Release Radio", which it writes as the walk goes on:
Spotify plays through it by itself, so the stream never stops and never
restarts, and **your Spotify queue stays yours** — whatever you add plays first,
then the radio carries on. The playlist appears in your account; it is reused,
never multiplied, and the radio never deletes it. **Spotify creates it public**
whatever the radio asks (and ignores a later "make private" from the API), so
make it private once from the Spotify app: on the playlist, **… → Make private**. The app is a remote control:
the audio comes out of Spotify on the device you choose.

This needs the `playlist-modify-private` and `playlist-read-private` scopes,
asked at login. A session from before them keeps working in **queue mode** (the
first track's album plus Spotify's shared queue) and the panel offers to
reconnect; `?mode=queue` forces queue mode, for comparing the two.

**A live Spotify session always wins.** If there is a token, the radio
remote-controls Spotify — it never stays on YouTube for someone with a Premium
session just because YouTube is what played last time. And if Spotify
is *already playing* when the page loads, the radio **joins that session**
instead of interrupting it: no restart, and when the track is in the archive the
walk continues from it. The only things that outrank this are `?player=<id>` in
the URL and a player you picked by hand in the panel.

It also works the other way round — if you change track yourself in Spotify, the
walk **moves onto that track** and carries on from there instead of fighting you.

**One set of controls, ours.** Whatever the source, the page shows a single set
of controls: cover, progress, play/pause, next, new path, volume, and a pill for
the device.

**On a phone.** Two things work differently, both deliberate:

- **The queue is deeper when the app is not on screen.** A mobile browser freezes
  timers the moment you lock the screen, so a radio holding a single track in
  Spotify's queue runs dry within minutes and Spotify's own autoplay takes the
  session over — you are no longer listening to the walk. Hidden, the radio queues
  enough tracks to cover **ten minutes of music** (counted in minutes, not in
  tracks: a two-minute track buys half of what a five-minute one does); visible,
  **one**, so the rules panel stays responsive. Coming back, the walk
  **fast-forwards** over whatever played while it was asleep instead of losing
  those steps.
- **Connect comes first.** Before the first play on a touch device the cover
  offers `connect Spotify`, with YouTube underneath, named for what it is: a
  video in the browser, which stops when the screen locks.

**Not connected?** A `connect Spotify` pill sits in the top bar — YouTube has no
Spotify login of its own, so the pill asks the registry for the player that has.

**Volume** drives the real device volume over Connect. A device that refuses it
(a phone sets its own) leaves the slider visible but disabled, saying why,
rather than pretending to work.

**Where it plays**: the pill in the top bar lists your Spotify devices (phone,
desktop, speaker, car) and moves the stream without a gap — it is the contract's
`CAPS.OUTPUTS`, not a Spotify special case, so a future platform gets the same
pill for free.

### Spotify setup (Connect only)

Login is OAuth **Authorization Code + PKCE**, entirely client-side — no secret in
the bundle, no backend. The redirect URI is computed as
`window.location.origin + BASE_URL`, so **every deployment's URL must be
registered** in the Spotify app dashboard:

```
https://marcomauro.github.io/new-release-radio/     # production
http://127.0.0.1:5173/new-release-radio/            # local dev
```

Local dev must use the loopback IP: Spotify rejects `localhost` redirect URIs,
and the match is exact (scheme, host, port, trailing slash). A mismatch shows up
on Spotify's page as *"redirect_uri: Not matching configuration"*; the
`redirect_uri=` parameter in that page's address is the URI the app sent.
The same Spotify app also serves New Release Atlas
(`https://marcomauro.github.io/new-release-atlas/`), so its URIs live in the
same list.

The client id lives in [`src/providers/spotify/auth.js`](src/providers/spotify/auth.js)
and can be overridden at build time with `VITE_SPOTIFY_CLIENT_ID`.
Without the redirect registered, YouTube still works: only Connect needs it.

### Cover art

`graph.json` is metadata only, so covers are resolved per track and cached in
`localStorage`:

- **connected** → `GET /tracks?ids=…`, batched, album art at full size;
- **anonymous** → the public **oEmbed** endpoint (no token, no scope), asking
  optimistically for the 640 px variant of the returned thumbnail;
- **neither** → a placeholder tinted with the track's genre colour, showing the
  artist's initials. The screen is never empty and never shows a broken image.

---

## Keyboard

| key | |
| --- | --- |
| `space` | play / pause |
| `→` | next track (the walk moves on, and remembers the skip) |
| `s` | open / close the panel |

---

## Data

The radio does not own any data. It reads the `graph.json` published by New
Release Atlas — the same compact file the map uses: nodes are tracks, links
carry their components `c` (one count per kind of link) so the walk can tell
*why* two tracks are connected, and `meta.linkWeights` gives the default weight
of each kind.

**The map's revisions are inherited, not copied.** Which kinds of link exist,
how the Atlas builds them and how it weighs them are the Atlas's decisions; the
radio reads them from the archive at runtime:

| Atlas format | `c` | since |
| --- | --- | --- |
| 2 | `[artist, primary, secondary, playlist]` | — |
| 3 | `[artist, primary, secondary]` — same-genre links are the closest in mood, "same playlist" is no longer a link | Dec 2026 |

The component list comes from `meta.components` when the archive declares it,
else from `meta.format` (`COMPONENTS_BY_FORMAT` in
[`src/core/graph.js`](src/core/graph.js)). A new Atlas revision that re-links
the map (different neighbours, different weights, new playlists) needs nothing
here; one that changes the *shape* of a link needs either `meta.components` in
the Atlas or one line in that table. The panel's link sliders, the walk, the
"why it played" caption and `rules_check.mjs` all follow the archive's kinds.

What the radio will not do is walk an archive it does not understand. Format 3
reached the live Atlas before the radio knew it, and for a while every step was
a "jump across the archive" — loaded, playing, and no longer walking the map,
with nothing failing anywhere. Now:

- **at runtime** an archive with an unknown format, or links that do not match
  its components, is refused and the bundled snapshot plays instead, with a
  notice saying why;
- **`scripts/archive_check.mjs`** runs an archive through the radio's own loader
  and walker and fails unless every kind of link occurs and every preset stays
  on the graph (< 2 % jumps);
- **CI** runs it against the live Atlas on every deploy, **every day**, and on
  an `atlas-updated` dispatch the Atlas can send after its own deploy — so a
  change to the map that the radio cannot follow is a failed workflow (and
  GitHub's failure e-mail) the same day.

```bash
python3 scripts/sync_graph.py                    # the live Atlas (what the app fetches)
python3 scripts/sync_graph.py --from ../new-release-atlas/public/graph.json
python3 scripts/sync_graph.py --check            # validate the snapshot (CI does this)
node scripts/archive_check.mjs --live            # the contract, against the live Atlas
```

`sync_graph.py` is standard-library only, validates before writing, keeps a
`.bak`, refuses (and rolls back) a snapshot that `archive_check.mjs` rejects, and
updates the `Archive:` line in this README so the numbers never drift from the
data. It reads a sibling checkout only with `--from` or when offline: a clone
that has not been pulled is an old archive. CI refreshes the snapshot on every
deploy and daily, so the offline copy does not go stale on its own.

To add tracks, add a playlist **to the Atlas** — the radio picks it up on the
next load.

---

## Install as an app (PWA)

Installable on desktop and mobile, and the walk keeps working offline (playback
obviously still needs the network). A service worker precaches the app shell and
the archive snapshot; cover art is cached separately, cache-first.

---

## Deploy to GitHub Pages

Every push to `main` builds and publishes `dist/` via
[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml), which also
refreshes the archive snapshot, validates it, and runs a 120-step walk as a
smoke test.

### Note on `base` (critical)

Pages serves project sites from `/<repo-name>/`. In
[`vite.config.js`](vite.config.js), `base` **must** equal the repository name:

```js
const base = '/new-release-radio/'
```

Rename the repo and this has to follow, or production goes blank: the archive
fallback path, the PWA scope and the Spotify redirect URI all derive from it.

### First-time setup

1. create the empty `new-release-radio` repository on GitHub;
2. push this project to `main`;
3. **Settings → Pages → Source: GitHub Actions**;
4. register the Pages URL as a Spotify redirect URI (see above) if you want
   Connect.

---

## Project structure

```
new-release-radio/
├── .github/workflows/deploy.yml   # build + deploy to Pages
├── docs/
│   ├── ARCHITECTURE.md            # how the pieces fit, and why
│   ├── RULES.md                   # the rule contract — read before editing rules
│   └── PROVIDERS.md               # how to add a streaming platform
├── public/graph.json              # vendored archive snapshot (fallback / offline)
├── scripts/
│   ├── sync_graph.py              # refresh + validate the snapshot
│   ├── walk.mjs                   # run the walk in the terminal
│   ├── rules_check.mjs            # every panel control must move the walk
│   ├── archive_check.mjs          # can the radio walk this Atlas archive?
│   ├── net_tests.mjs              # the radio on a network that comes and goes
│   ├── fit_tests.mjs              # the layout at eleven window sizes
│   └── make_icons.mjs             # re-render the PNG icons from one SVG source
├── src/
│   ├── core/
│   │   ├── graph.js               # load + hydrate + index the archive
│   │   ├── rules.js               # CONSTRAINTS + SCORERS + presets
│   │   └── walker.js              # the station: one step at a time
│   ├── providers/
│   │   ├── provider.js            # the playback contract (CAPS, Snapshot, Result)
│   │   ├── index.js               # the registry
│   │   ├── youtube.js             # whole tracks, the video in the cover
│   │   └── spotify/               # auth (PKCE) · api · connect · artwork
│   ├── radio/useRadio.js          # the engine: walk ⇄ player
│   ├── ui/                        # Cover · Controls · OutputPill · Panel
│   ├── App.jsx · theme.js · index.css
└── vite.config.js
```

---

## Where this goes next

- **The real rules.** Everything in `rules.js` today is a working default, not
  the final answer: time of day, energy arcs across an hour, key/harmonic
  transitions, "never two remixes in a row", listening history across sessions.
  The engine, the UI and the players should not need to change for any of them.
- **A third platform.** The contract in `docs/PROVIDERS.md` exists so the
  archive can outlive Spotify; YouTube is the proof that it does.
- **Sharing a station.** A walk is reproducible from `(seed, preset, archive)`,
  so a station is a URL: `?seed=<track-id>&preset=drift`.
- **A rolling playlist instead of the queue — decided when the current build has
  been lived with.** Playback is started from the seed track's *album* (since
  October 2026 Spotify no longer plays a bare `play([uri])`: the clients take
  it and stay silent), and the walk lives in the queue on top of it. Before
  that the context was a *single track*, the root of the whole family of
  playback bugs this app has had: the return to the first track when the queue
  empties, the stall that followed it, and Spotify's autoplay leaking into the
  queue we read. One private playlist, used as the context and appended to as the
  walk decides, removes all three — it is what New Release Atlas did, and why its
  streaming never stopped. See `docs/ARCHITECTURE.md`, "Two radios, one account"
  and "A buffer instead of a queue", for the sizing, the trade-offs, and the one
  platform behaviour that must be verified before building on it.

---

## Related

- **[New Release Atlas](https://github.com/marcomauro/new-release-atlas)** — the
  map, the archive and the data pipeline this radio walks. Genre colours and link
  weights are deliberately the same, so a track keeps its identity between the
  two projects.
