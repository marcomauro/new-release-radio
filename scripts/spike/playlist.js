/* ----------------------------------------------------------------------------
   scripts/spike/playlist.js — Fase 0b: a playlist as the playback context.

   A development tool, served by `npm run dev` at
     http://127.0.0.1:5173/new-release-radio/scripts/spike/playlist.html
   and never built into the app. It answers, on a real account and a real device,
   the questions the Claude Spotify connector could not (docs/PLAN-playlist-
   context.md, "Fase 0b"):

     A  how often a track appended to the playing playlist is actually taken by
        the client, against time since `play`, a user-queued track in between,
        and whether a pause/resume makes a lost one appear;
     B  which DELETE /playlists/{id}/items body Spotify accepts (by uri, by
        position) and whether a removal after the cursor disturbs playback;
     D  whether the client plays a playlist's NEW content after it has been
        replaced, or its own old copy — by position and by uri;
     C  how audible a re-anchor is — `play` again on the same context at a track
        boundary, and mid-track at the current position.

   "Taken" is read from GET /me/player/queue, which the Fase 0 run showed to
   mirror exactly what the client has loaded.

   Raw fetch on purpose, not api.js: a spike wants every status and body as
   Spotify sent it, without retries smoothing them over.
   -------------------------------------------------------------------------- */

import {
  login,
  logout,
  isLoggedIn,
  acquireToken,
  completeLoginIfNeeded,
  grantedScopes,
} from '../../src/providers/spotify/auth.js'

const API = 'https://api.spotify.com/v1'
const BASE = import.meta.env.BASE_URL || '/'
const LS_PLAYLIST = 'nrr_spike_playlist'
// The client sees a playlist as it was ~2.5 s ago: appends show in its queue
// after 2.5–2.8 s, and a `play` sent ~1 s after writing played the OLD content
// (or nothing, on a brand-new playlist). Every write that a `play` depends on
// waits this long first.
const PROPAGATE_MS = 3500
const LS_ALL = 'nrr_spike_playlists' // every playlist the spike made, for the cleanup
const PLAYLIST_SCOPES = ['playlist-modify-private', 'playlist-read-private']
const PLAYLIST_NAME = 'NRR spike 0b — test contesto (da cancellare)'

const $ = (id) => document.getElementById(id)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const T0 = performance.now()
const now = () => Math.round(performance.now() - T0)

/* --- results and log ------------------------------------------------------ */

const results = {
  startedAt: new Date().toISOString(),
  userAgent: navigator.userAgent,
  device: null,
  playlistId: null,
  scopes: [],
  A: null,
  B: null,
  C: null,
  events: [],
}

function log(msg, data) {
  const line = `[${(now() / 1000).toFixed(1).padStart(6)}s] ${msg}`
  results.events.push({ t: now(), msg, data })
  const el = $('log')
  el.textContent += line + (data !== undefined ? '  ' + JSON.stringify(data) : '') + '\n'
  el.scrollTop = el.scrollHeight
  refreshOut()
}

function status(text) {
  $('status').textContent = text
}

function refreshOut() {
  $('out').value = JSON.stringify(results, null, 2)
  try {
    localStorage.setItem('nrr_spike_results', $('out').value)
  } catch (e) {
    /* too big or private mode: the textarea still has it */
  }
}

/* --- stop ----------------------------------------------------------------- */

let stopped = false
class Stopped extends Error {}
function checkStop() {
  if (stopped) throw new Stopped('fermato')
}
async function nap(ms) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    checkStop()
    await sleep(Math.min(250, until - Date.now()))
  }
}

/* --- Spotify, raw --------------------------------------------------------- */

/** Never throws for HTTP: returns what Spotify said. status 0 = no answer. */
async function sp(method, path, body) {
  const tok = await acquireToken()
  if (!tok.token) return { status: 0, ok: false, data: { error: tok.error || 'no token' }, ms: 0 }
  const t = performance.now()
  try {
    const r = await fetch(API + path, {
      method,
      headers: {
        Authorization: `Bearer ${tok.token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    })
    const raw = await r.text()
    let data = null
    try {
      data = raw ? JSON.parse(raw) : null
    } catch (e) {
      data = raw
    }
    return { status: r.status, ok: r.ok, data, ms: Math.round(performance.now() - t) }
  } catch (e) {
    return { status: 0, ok: false, data: { error: String(e) }, ms: Math.round(performance.now() - t) }
  }
}

const deviceId = () => $('device').value
const playlistUri = () => `spotify:playlist:${results.playlistId}`
const dq = () => (deviceId() ? `?device_id=${deviceId()}` : '')

/* --- relinking --------------------------------------------------------------
   Spotify may play a track under ANOTHER uri than the one in the playlist.
   Found the hard way: batch 2 "did not start" while it was playing its first
   track under a different id. */
// Not even `linked_from` is reliable: the macOS client played "Fourteen
// Reveries: 1" as 6yM2try… while the playlist holds 6KlvDep…, and the API
// reported no relinking for either. So a track read back is recognised by what
// it IS — ISRC, else title + first artist — and mapped to the uri we wrote.
// And then a third shape: the client played "Movement 13 - Hope Taking Flight
// - Visualizer" (1w6P…), the video version, for 70vbC4… "Movement 13 - Hope
// Taking Flight". Title starts the same, artist the same — that is the match.
const written = [] // { uri, name, artist } for every track we wrote
const byKey = new Map() // isrc:… / name:… -> uri we wrote
const learned = new Set()
results.relinked = []
const keysOf = (t) => {
  const k = []
  if (t && t.external_ids && t.external_ids.isrc) k.push('isrc:' + t.external_ids.isrc)
  if (t && t.name) k.push('name:' + t.name.toLowerCase() + '|' + ((t.artists && t.artists[0] && t.artists[0].name) || '').toLowerCase())
  return k
}
async function learn(uris) {
  await Promise.all(
    uris.map(async (u) => {
      if (learned.has(u)) return
      learned.add(u)
      const r = await sp('GET', `/tracks/${u.split(':').pop()}?market=from_token`)
      if (r.ok && r.data) {
        for (const k of keysOf(r.data)) byKey.set(k, u)
        written.push({
          uri: u,
          name: (r.data.name || '').toLowerCase(),
          artist: ((r.data.artists && r.data.artists[0] && r.data.artists[0].name) || '').toLowerCase(),
        })
      }
    })
  )
}
const norm = (t) => {
  if (!t) return null
  let wrote = null
  for (const k of keysOf(t)) if (byKey.has(k)) { wrote = byKey.get(k); break }
  if (!wrote && t.name) {
    const name = t.name.toLowerCase()
    const artist = ((t.artists && t.artists[0] && t.artists[0].name) || '').toLowerCase()
    const w = written.find((x) => x.name && name.startsWith(x.name) && x.artist === artist)
    if (w) wrote = w.uri
  }
  if (!wrote) return t.uri
  if (wrote !== t.uri && !results.relinked.some((x) => x.plays === t.uri)) {
    results.relinked.push({ wrote, plays: t.uri, name: t.name })
  }
  return wrote
}

async function playerState() {
  const r = await sp('GET', '/me/player?market=from_token')
  if (!r.ok || !r.data) return { ok: r.ok, status: r.status, playing: false, uri: null, progress: 0, duration: 0, context: null }
  const d = r.data
  return {
    ok: true,
    status: r.status,
    playing: !!d.is_playing,
    uri: norm(d.item),
    progress: d.progress_ms || 0,
    duration: d.item ? d.item.duration_ms : 0,
    context: d.context ? d.context.uri : null,
    device: d.device ? d.device.name : null,
  }
}

async function queueUris() {
  const r = await sp('GET', '/me/player/queue')
  if (!r.ok || !r.data) return null
  return {
    current: norm(r.data.currently_playing),
    next: (r.data.queue || []).map(norm).filter(Boolean),
  }
}

async function setItems(uris) {
  await learn(uris)
  const r = await sp('PUT', `/playlists/${results.playlistId}/items`, { uris })
  log(`PUT items (${uris.length})`, { status: r.status, ms: r.ms, snapshot: r.data && r.data.snapshot_id })
  return r
}

async function addItems(uris) {
  await learn(uris)
  const r = await sp('POST', `/playlists/${results.playlistId}/items`, { uris })
  return r
}

async function playContext({ position = 0, positionMs = 0, offsetUri = null } = {}) {
  const r = await sp('PUT', `/me/player/play${dq()}`, {
    context_uri: playlistUri(),
    offset: offsetUri ? { uri: offsetUri } : { position },
    position_ms: positionMs,
  })
  return r
}

async function ensureActive() {
  const id = deviceId()
  if (!id) throw new Error('scegli un dispositivo')
  const d = await sp('GET', '/me/player/devices')
  const dev = d.ok && d.data && (d.data.devices || []).find((x) => x.id === id)
  if (dev && !dev.is_active) {
    const r = await sp('PUT', '/me/player', { device_ids: [id], play: false })
    log('transfer', { status: r.status })
    await nap(1500)
  }
  await sp('PUT', `/me/player/shuffle?state=false${deviceId() ? '&device_id=' + deviceId() : ''}`)
  await sp('PUT', `/me/player/repeat?state=off${deviceId() ? '&device_id=' + deviceId() : ''}`)
}

/** Poll until `pred(state)` or timeout. Returns { state, ms } or { state, ms, timeout }. */
async function waitState(pred, timeoutMs = 15000, every = 700) {
  const t = Date.now()
  let s = null
  while (Date.now() - t < timeoutMs) {
    checkStop()
    s = await playerState()
    if (pred(s)) return { state: s, ms: Date.now() - t }
    await sleep(every)
  }
  return { state: s, ms: Date.now() - t, timeout: true }
}

/** Start the playlist from `position` and wait until it is audibly ours. */
async function startAndConfirm(uris, position = 0) {
  const r = await playContext({ position })
  log('play context', { status: r.status, ms: r.ms, position })
  if (!r.ok) throw new Error(`play rifiutato: ${r.status} ${JSON.stringify(r.data)}`)
  const w = await waitState((s) => s.playing && s.uri === uris[position] && s.progress > 0, 15000)
  log(w.timeout ? 'NON parte entro 15 s' : 'in riproduzione', { ms: w.ms, state: w.state })
  if (w.timeout) throw new Error('la playlist non è partita')
  return w
}

/* --- track pool ------------------------------------------------------------ */

// Short tracks from the archive, so a run covers many boundaries. Each test
// takes fresh ones, so a uri is never in the playlist twice and "is it in the
// queue" has one meaning.
let pool = []
let poolAt = 0
async function loadPool() {
  const g = await (await fetch(`${BASE}graph.json`)).json()
  pool = g.nodes
    .filter((n) => n.id && n.duration_sec >= 60 && n.duration_sec <= 150)
    .sort((a, b) => a.duration_sec - b.duration_sec)
    .map((n) => `spotify:track:${n.id}`)
  log(`pool: ${pool.length} brani tra 1:00 e 2:30`)
}
function take(n) {
  const out = []
  for (let i = 0; i < n; i++) out.push(pool[poolAt++ % pool.length])
  return out
}

/* --- ask the listener ------------------------------------------------------ */

function ask(question, options) {
  return new Promise((resolve) => {
    $('askText').textContent = question
    const box = $('askButtons')
    box.innerHTML = ''
    for (const o of options) {
      const b = document.createElement('button')
      b.textContent = o
      b.onclick = () => {
        $('ask').classList.remove('on')
        resolve(o)
      }
      box.appendChild(b)
    }
    $('ask').classList.add('on')
  })
}

/* --- A: are appends taken? ------------------------------------------------- */

/**
 * Four batches of five appends, each batch on a freshly started playlist of
 * three tracks (≥ 3 minutes ahead, so nothing runs out during a batch).
 *   batch 1–2  plain
 *   batch 3    a user-queued track is added early in the batch (before the
 *              second append, ~15 s in, because each append waits up to 12 s
 *              for the queue; `sinceStartMs` records the real timing)
 *   batch 4    a lost append gets a pause/resume, then the queue is read again
 */
async function testA() {
  const DELAYS = [3, 10, 20, 40, 60]
  const VARIANTS = ['semplice', 'semplice', 'coda utente', 'pausa/ripresa']
  const trials = []
  results.A = { trials, summary: null }
  // An append not seen in 12 s may still arrive: every later queue read checks
  // the lost ones of the same batch and marks them 'late'.
  const noteLate = (q) => {
    if (!q) return
    for (const t of trials) {
      if (t.outcome === 'lost' && t.batch === trials[trials.length - 1].batch && q.next.includes(t.uri)) {
        t.outcome = 'late'
        t.lateAfterMs = Date.now() - t.addedAt
        log(`A ${t.batch} @${t.delayS}s arrivata in ritardo`, { afterMs: t.lateAfterMs })
      }
    }
  }
  await ensureActive()

  for (let b = 0; b < VARIANTS.length; b++) {
    const variant = VARIANTS[b]
    status(`A · batch ${b + 1}/4 (${variant})`)
    await freshPlaylist(`A${b + 1}`)
    const seed = take(3)
    await setItems(seed)
    await nap(PROPAGATE_MS)
    await startAndConfirm(seed, 0)
    const t0 = Date.now()
    let userQueued = false

    for (const d of DELAYS) {
      // The user-queue variant: one track from "outside", as if added in the app.
      if (variant === 'coda utente' && !userQueued && Date.now() - t0 >= 6000) {
        const u = take(1)[0]
        await learn([u])
        const r = await sp('POST', `/me/player/queue?uri=${encodeURIComponent(u)}${deviceId() ? '&device_id=' + deviceId() : ''}`)
        log('coda utente', { status: r.status, uri: u })
        userQueued = true
      }
      const wait = t0 + d * 1000 - Date.now()
      if (wait > 0) await nap(wait)

      const before = await playerState()
      const uri = take(1)[0]
      const r = await addItems([uri])
      const trial = {
        batch: b + 1,
        variant,
        delayS: d,
        sinceStartMs: Date.now() - t0,
        addStatus: r.status,
        addMs: r.ms,
        inContext: before.context === playlistUri(),
        currentUri: before.uri,
        uri,
        addedAt: Date.now(),
        outcome: null,
        seenAfterMs: null,
        recovered: null,
      }
      if (!r.ok) {
        trial.outcome = 'add-refused'
        trial.error = r.data
        trials.push(trial)
        log('aggiunta rifiutata', trial)
        continue
      }
      // Poll the queue for up to 12 s.
      const tq = Date.now()
      let last = null
      while (Date.now() - tq < 12000) {
        checkStop()
        last = await queueUris()
        noteLate(last)
        if (last && last.next.includes(uri)) {
          trial.outcome = 'taken'
          trial.seenAfterMs = Date.now() - tq
          break
        }
        await sleep(1000)
      }
      if (!trial.outcome) {
        // The queue endpoint lists about twenty items; past that we cannot tell.
        trial.outcome = last && last.next.length >= 20 ? 'unknown' : 'lost'
        trial.queueLen = last ? last.next.length : null
      }
      if (trial.outcome === 'lost' && variant === 'pausa/ripresa') {
        await sp('PUT', `/me/player/pause${dq()}`)
        await nap(1500)
        await sp('PUT', `/me/player/play${dq()}`)
        await nap(3000)
        const q = await queueUris()
        trial.recovered = !!(q && q.next.includes(uri))
      }
      trials.push(trial)
      noteLate(last)
      log(`A ${b + 1}.${trials.filter((x) => x.batch === b + 1).length} @${d}s → ${trial.outcome}`, trial)
    }
    // Give the last lost ones of the batch 15 s more to show up.
    for (let i = 0; i < 15; i++) {
      checkStop()
      noteLate(await queueUris())
      await sleep(1000)
    }
  }

  const count = (f) => trials.filter(f).length
  results.A.summary = {
    total: trials.length,
    taken: count((t) => t.outcome === 'taken'),
    late: count((t) => t.outcome === 'late'),
    lateAfterMs: trials.filter((t) => t.outcome === 'late').map((t) => t.lateAfterMs),
    lost: count((t) => t.outcome === 'lost'),
    unknown: count((t) => t.outcome === 'unknown'),
    refused: count((t) => t.outcome === 'add-refused'),
    byDelay: Object.fromEntries(
      DELAYS.map((d) => [d, `${count((t) => t.delayS === d && t.outcome === 'taken')}/${count((t) => t.delayS === d)}`])
    ),
    byVariant: Object.fromEntries(
      [...new Set(VARIANTS)].map((v) => [
        v,
        `${count((t) => t.variant === v && t.outcome === 'taken')}/${count((t) => t.variant === v)}`,
      ])
    ),
    pauseResumeRecovered: `${count((t) => t.recovered === true)}/${count((t) => t.recovered !== null)}`,
  }
  log('A · riepilogo', results.A.summary)
}

/* --- B: removal after the cursor ------------------------------------------- */

async function testB() {
  status('B · rimozione')
  results.B = { attempts: [], glitches: [], samples: 0 }
  await ensureActive()
  await freshPlaylist('B')
  const seed = take(7)
  await setItems(seed)
  await nap(PROPAGATE_MS)
  await startAndConfirm(seed, 0)
  await nap(4000)

  // Sample playback every second in the background: a removal that disturbs
  // the player shows up as a jump in progress, a new track, or a stop.
  let sampling = true
  let prev = null
  const sampler = (async () => {
    while (sampling) {
      const s = await playerState()
      results.B.samples++
      if (prev && s.ok) {
        const jumped = s.uri === prev.uri && (s.progress < prev.progress - 500 || s.progress > prev.progress + 4000)
        if (s.uri !== prev.uri || !s.playing || jumped) {
          results.B.glitches.push({ t: now(), from: prev, to: s })
        }
      }
      prev = s
      await sleep(1000)
    }
  })()

  const meta = await sp('GET', `/playlists/${results.playlistId}?fields=snapshot_id`)
  let snapshot = meta.data && meta.data.snapshot_id
  const variants = [
    { name: 'items+uri+snapshot', target: 6, body: (u) => ({ items: [{ uri: u }], snapshot_id: snapshot }) },
    { name: 'tracks+uri+snapshot (vecchio formato)', target: 5, body: (u) => ({ tracks: [{ uri: u }], snapshot_id: snapshot }) },
    { name: 'uris', target: 4, body: (u) => ({ uris: [u] }) },
    { name: 'items+uri+positions', target: 3, body: (u, i) => ({ items: [{ uri: u, positions: [i] }], snapshot_id: snapshot }) },
    { name: 'items+uri senza snapshot', target: 2, body: (u) => ({ items: [{ uri: u }] }) },
  ]
  for (const v of variants) {
    checkStop()
    const uri = seed[v.target]
    const qBefore = await queueUris()
    const r = await sp('DELETE', `/playlists/${results.playlistId}/items`, v.body(uri, v.target))
    if (r.ok && r.data && r.data.snapshot_id) snapshot = r.data.snapshot_id
    // Changes reach the client in 2–23 s (test A): watch for up to 30 s.
    const tr = Date.now()
    let qAfter = await queueUris()
    while (r.ok && qAfter && qAfter.next.includes(uri) && Date.now() - tr < 30000) {
      await nap(1000)
      qAfter = await queueUris()
    }
    const goneAfterMs = qAfter && !qAfter.next.includes(uri) ? Date.now() - tr : null
    const a = {
      variant: v.name,
      status: r.status,
      response: r.data,
      inQueueBefore: !!(qBefore && qBefore.next.includes(uri)),
      inQueueAfter: !!(qAfter && qAfter.next.includes(uri)),
      goneAfterMs,
    }
    results.B.attempts.push(a)
    log(`B · ${v.name} → ${r.status}`, a)
  }
  const items = await sp('GET', `/playlists/${results.playlistId}/items?fields=items(item(uri),track(uri))`)
  results.B.finalItems = items.ok && items.data ? items.data.items.map((x) => (x.item || x.track || {}).uri) : items.data
  sampling = false
  await sampler
  log('B · riepilogo', { glitches: results.B.glitches.length, samples: results.B.samples, finalItems: results.B.finalItems })
}

/* --- C: re-anchor ---------------------------------------------------------- */

const HEARD = ['nessuno', 'buco breve', 'evidente', 'non ho sentito, ripeti']
const AGAIN = HEARD[3]

async function testC() {
  results.C = { boundary: null, midTrack: null, attempts: [] }
  await ensureActive()

  // C1 — at a boundary: the way the engine would recover a lost append.
  // Repeated until the listener actually heard it.
  let heard1 = AGAIN
  let seed = null
  while (heard1 === AGAIN) {
    status('C1 · riaggancio al cambio brano')
    await freshPlaylist('C')
    seed = take(3)
    await setItems(seed)
    await nap(PROPAGATE_MS)
    await startAndConfirm(seed, 0)
    await nap(5000)
    const extra = take(1)[0]
    const add = await addItems([extra])
    await nap(4000)
    const q0 = await queueUris()
    const takenBefore = !!(q0 && q0.next.includes(extra))
    log('C1 · aggiunta prima del riaggancio', { status: add.status, taken: takenBefore })

    await ask('C1 · Pronto ad ascoltare? Il riaggancio al cambio brano avviene circa 10 s dopo che premi Pronto.', [
      'Pronto',
    ])
    status('C1 · ascolta: riaggancio tra ~10 s')
    // Skip ahead to ~10 s before the end of the current track, then wait for ~1.5 s left.
    let s = await playerState()
    const at = Math.max(0, seed.indexOf(s.uri))
    await sp('PUT', `/me/player/seek?position_ms=${Math.max(0, s.duration - 10000)}${deviceId() ? '&device_id=' + deviceId() : ''}`)
    await nap(1200)
    s = await playerState()
    const localAt = Date.now()
    const remaining = () => s.duration - (s.progress + (Date.now() - localAt))
    while (remaining() > 1500) {
      checkStop()
      await sleep(100)
    }
    const tCmd = Date.now()
    const r1 = await playContext({ position: at + 1, positionMs: 0 })
    const w1 = await waitState((x) => x.playing && x.uri === seed[at + 1] && x.progress > 0, 10000, 300)
    const commandToConfirmMs = w1.timeout ? null : Date.now() - tCmd
    const q1 = await queueUris()
    heard1 = await ask('C1 · Riaggancio al cambio brano appena avvenuto. Hai sentito un buco o un taglio?', HEARD)
    const rec = {
      kind: 'C1',
      playStatus: r1.status,
      commandToConfirmMs,
      confirmMs: w1.ms,
      takenBefore,
      takenAfter: !!(q1 && q1.next.includes(extra)),
      heard: heard1,
    }
    results.C.attempts.push(rec)
    if (heard1 !== AGAIN) results.C.boundary = rec
    log('C1 · riepilogo', rec)
  }

  // C2 — mid-track, at the current position: the worst case, if the engine
  // could not wait for a boundary.
  let heard2 = AGAIN
  while (heard2 === AGAIN) {
    status('C2 · riaggancio a metà brano')
    await ask('C2 · Pronto ad ascoltare? Il riaggancio a metà brano avviene circa 5 s dopo che premi Pronto.', [
      'Pronto',
    ])
    status('C2 · ascolta: riaggancio tra ~5 s')
    await nap(5000)
    const s = await playerState()
    const idx = seed.indexOf(s.uri)
    const tCmd2 = Date.now()
    const r2 = await playContext({ position: idx >= 0 ? idx : 1, positionMs: s.progress + 350 })
    const w2 = await waitState((x) => x.playing && x.progress > 0, 10000, 300)
    const commandToConfirmMs2 = Date.now() - tCmd2
    heard2 = await ask(
      'C2 · Riaggancio a metà brano, alla stessa posizione, appena avvenuto. Hai sentito un buco, un salto o un taglio?',
      HEARD
    )
    const rec = {
      kind: 'C2',
      playStatus: r2.status,
      confirmMs: w2.ms,
      commandToConfirmMs: commandToConfirmMs2,
      progressBefore: s.progress,
      progressAfter: w2.state && w2.state.progress,
      heard: heard2,
    }
    results.C.attempts.push(rec)
    if (heard2 !== AGAIN) results.C.midTrack = rec
    log('C2 · riepilogo', rec)
  }
}

/* --- D: the client's copy of a playlist --------------------------------------- */

/**
 * One playlist, its content replaced between rounds, then `play` again:
 * which content does the client play — the new one, or its old copy?
 *   by position  offset { position: 0 }: a stale copy plays its own first track
 *   by uri       offset { uri: new[0] }: a stale copy does not hold that uri
 * Six rounds, alternating. After each `play` the queue says which content the
 * client has loaded.
 */
async function testD() {
  const rounds = []
  results.D = { rounds, summary: null }
  await ensureActive()
  await freshPlaylist('D')
  let prev = take(3)
  await setItems(prev)
  await nap(PROPAGATE_MS)
  await startAndConfirm(prev, 0)
  await nap(4000)

  const MODES = ['posizione', 'uri', 'posizione', 'uri', 'posizione', 'uri']
  for (let i = 0; i < MODES.length; i++) {
    const mode = MODES[i]
    status(`D · giro ${i + 1}/6 (${mode})`)
    const next = take(3)
    await setItems(next)
    await nap(3000)
    const r = await playContext(mode === 'uri' ? { offsetUri: next[0] } : { position: 0 })
    const w = await waitState((s) => s.playing && s.progress > 0 && s.uri !== null, 10000, 500)
    await nap(1500)
    const s = await playerState()
    const q = await queueUris()
    const plays = s.uri === next[0] ? 'nuovo' : prev.includes(s.uri) ? 'VECCHIO' : `altro (${s.uri})`
    const loaded = q
      ? next.slice(1).every((u) => q.next.includes(u))
        ? 'nuovo'
        : prev.some((u) => q.next.includes(u))
          ? 'VECCHIO'
          : 'altro'
      : 'ignoto'
    const round = { round: i + 1, mode, playStatus: r.status, playError: r.ok ? null : r.data, confirmMs: w.ms, plays, loaded, context: s.context }
    rounds.push(round)
    log(`D ${i + 1} (${mode}) → suona ${plays}, caricato ${loaded}`, round)
    prev = next
    await nap(3000)
  }
  const n = (m, f) => rounds.filter((x) => x.mode === m && f(x)).length
  results.D.summary = {
    posizione: `${n('posizione', (x) => x.plays === 'nuovo')}/3 nuovo`,
    uri: `${n('uri', (x) => x.plays === 'nuovo')}/3 nuovo`,
    staleByPosition: n('posizione', (x) => x.plays === 'VECCHIO'),
    staleByUri: n('uri', (x) => x.plays === 'VECCHIO'),
    refusedByUri: n('uri', (x) => x.playStatus >= 400),
  }
  log('D · riepilogo', results.D.summary)
}

/* --- wiring ---------------------------------------------------------------- */

async function refreshDevices() {
  const r = await sp('GET', '/me/player/devices')
  const sel = $('device')
  const keep = sel.value
  sel.innerHTML = '<option value="">— nessun dispositivo —</option>'
  for (const d of (r.data && r.data.devices) || []) {
    const o = document.createElement('option')
    o.value = d.id
    o.textContent = `${d.name} (${d.type})${d.is_active ? ' · attivo' : ''}`
    sel.appendChild(o)
    if (d.id === keep || (!keep && d.is_active)) o.selected = true
  }
  results.device = sel.selectedOptions[0] ? sel.selectedOptions[0].textContent : null
  log('dispositivi', { status: r.status, n: ((r.data && r.data.devices) || []).length })
}

async function ensurePlaylist() {
  let id = localStorage.getItem(LS_PLAYLIST)
  if (id) {
    const r = await sp('GET', `/playlists/${id}?fields=id,name`)
    if (!r.ok) id = null
  }
  if (!id) {
    const r = await sp('POST', '/me/playlists', {
      name: PLAYLIST_NAME,
      public: false,
      description: 'Playlist temporanea di verifica di New Release Radio (Fase 0b). Si può cancellare.',
    })
    log('POST /me/playlists', { status: r.status, id: r.data && r.data.id })
    if (!r.ok) throw new Error(`creazione rifiutata: ${r.status} ${JSON.stringify(r.data)}`)
    id = r.data.id
    localStorage.setItem(LS_PLAYLIST, id)
    const all = JSON.parse(localStorage.getItem(LS_ALL) || '[]')
    localStorage.setItem(LS_ALL, JSON.stringify([...all, id]))
  }
  results.playlistId = id
  $('pl').textContent = `playlist: ${id}`
  refreshOut()
}

/**
 * A brand-new playlist, made the current one. The macOS client keeps its own
 * copy of a playlist and does not always read it again — not even on a new
 * `play` (batch 2 of the first runs played the PREVIOUS content). A fresh id
 * has no copy anywhere, so each batch measures one thing only.
 */
async function freshPlaylist(label) {
  const r = await sp('POST', '/me/playlists', {
    name: `NRR spike 0b · ${label} (da cancellare)`,
    public: false,
    description: 'Playlist temporanea di verifica di New Release Radio (Fase 0b). Si può cancellare.',
  })
  log(`nuova playlist · ${label}`, { status: r.status, id: r.data && r.data.id })
  if (!r.ok) throw new Error(`creazione rifiutata: ${r.status} ${JSON.stringify(r.data)}`)
  const all = JSON.parse(localStorage.getItem(LS_ALL) || '[]')
  all.push(r.data.id)
  localStorage.setItem(LS_ALL, JSON.stringify(all))
  results.playlistId = r.data.id
  $('pl').textContent = `playlist: ${r.data.id}`
  await nap(500)
  return r.data.id
}

function guard(fn) {
  return async () => {
    stopped = false
    const buttons = document.querySelectorAll('button:not(#stop)')
    buttons.forEach((b) => (b.disabled = true))
    try {
      if (!results.playlistId) await ensurePlaylist()
      if (!pool.length) await loadPool()
      await fn()
      status('fatto')
    } catch (e) {
      status(e instanceof Stopped ? 'fermato' : `errore: ${e.message}`)
      log(e instanceof Stopped ? 'fermato' : `errore: ${e.message}`)
    } finally {
      saveDone()
      buttons.forEach((b) => (b.disabled = false))
      renderSummary()
    }
  }
}

function renderSummary() {
  const rows = []
  if (results.A && results.A.summary) {
    const a = results.A.summary
    rows.push(['A · aggiunte prese', `${a.taken}/${a.total} (in ritardo ${a.late} ${JSON.stringify(a.lateAfterMs)}, perse ${a.lost}, ignote ${a.unknown}, rifiutate ${a.refused})`])
    rows.push(['A · per ritardo (s)', JSON.stringify(a.byDelay)])
    rows.push(['A · per variante', JSON.stringify(a.byVariant)])
    rows.push(['A · recuperate da pausa/ripresa', a.pauseResumeRecovered])
  }
  if (results.B) {
    for (const x of results.B.attempts) rows.push([`B · ${x.variant}`, `${x.status} · in coda prima ${x.inQueueBefore} → dopo ${x.inQueueAfter}`])
    rows.push(['B · disturbi alla riproduzione', String(results.B.glitches.length)])
  }
  if (results.D && results.D.summary) {
    const d = results.D.summary
    rows.push(['D · dopo sostituzione, per posizione', `${d.posizione} (vecchio: ${d.staleByPosition})`])
    rows.push(['D · dopo sostituzione, per uri', `${d.uri} (vecchio: ${d.staleByUri}, rifiutati: ${d.refusedByUri})`])
  }
  if (results.C) {
    if (results.C.boundary) rows.push(['C1 · al cambio brano', `${results.C.boundary.heard} · conferma in ${results.C.boundary.confirmMs} ms · aggiunta presa dopo: ${results.C.boundary.takenAfter}`])
    if (results.C.midTrack) rows.push(['C2 · a metà brano', `${results.C.midTrack.heard} · ${results.C.midTrack.commandToConfirmMs} ms`])
  }
  $('summary').innerHTML = rows.length
    ? `<table>${rows.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join('')}</table>`
    : ''
}

// Finished tests survive a reload: the dev server reloads the page on every
// edit of this file, and once that threw away six minutes of test A.
const LS_SAVED = 'nrr_spike_saved'
function saveDone() {
  try {
    localStorage.setItem(
      LS_SAVED,
      JSON.stringify({ A: results.A, B: results.B, C: results.C, D: results.D, relinked: results.relinked })
    )
  } catch (e) {
    /* the textarea still has it */
  }
}
function restoreDone() {
  try {
    const s = JSON.parse(localStorage.getItem(LS_SAVED) || 'null')
    if (!s) return
    for (const k of ['A', 'B', 'C', 'D']) if (s[k]) results[k] = s[k]
    if (s.relinked) results.relinked = s.relinked
  } catch (e) {
    /* a corrupt save is not worth stopping for */
  }
}

async function boot() {
  restoreDone()
  const back = await completeLoginIfNeeded() // only if the redirect landed here
  if (back.error) log(`login: ${back.error}`)
  const scopes = grantedScopes()
  results.scopes = [...scopes]
  const missing = PLAYLIST_SCOPES.filter((s) => !scopes.has(s))
  $('scopes').innerHTML = !isLoggedIn()
    ? '<span class="warn">non connesso</span>'
    : missing.length
      ? `<span class="bad">mancano: ${missing.join(', ')}</span> — accedi di nuovo`
      : '<span class="ok">scope delle playlist concessi</span>'

  $('login').onclick = () =>
    login({ extraScopes: PLAYLIST_SCOPES, returnTo: location.pathname })
  $('logout').onclick = () => {
    logout()
    location.reload()
  }
  $('refresh').onclick = refreshDevices
  $('device').onchange = () => {
    results.device = $('device').selectedOptions[0].textContent
    refreshOut()
  }
  $('ensure').onclick = guard(async () => {})
  $('runA').onclick = guard(testA)
  $('runB').onclick = guard(testB)
  $('runC').onclick = guard(testC)
  $('runD').onclick = guard(testD)
  $('stop').onclick = () => {
    stopped = true
  }
  $('copy').onclick = async () => {
    refreshOut()
    await navigator.clipboard.writeText($('out').value)
    status('risultati copiati negli appunti')
  }
  $('clean').onclick = async () => {
    await sp('PUT', `/me/player/pause${dq()}`)
    const ids = new Set(JSON.parse(localStorage.getItem(LS_ALL) || '[]'))
    if (results.playlistId) ids.add(results.playlistId)
    if (localStorage.getItem(LS_PLAYLIST)) ids.add(localStorage.getItem(LS_PLAYLIST))
    if (!ids.size) return status('nessuna playlist di prova')
    const left = []
    for (const id of ids) {
      const r = await sp('DELETE', `/playlists/${id}/followers`)
      log('cancella playlist di prova', { status: r.status, id })
      if (!r.ok) left.push(id)
    }
    localStorage.setItem(LS_ALL, JSON.stringify(left))
    if (!left.length) {
      localStorage.removeItem(LS_PLAYLIST)
      results.playlistId = null
      $('pl').textContent = ''
    }
    status(left.length ? `non cancellate: ${left.join(', ')}` : `cancellate ${ids.size} playlist di prova`)
  }
  $('cleanExtra').onclick = async () => {
    const id = $('extra').value.trim()
    if (!id) return
    const r = await sp('DELETE', `/playlists/${encodeURIComponent(id)}/followers`)
    log('cancella playlist', { status: r.status, id })
  }

  if (isLoggedIn()) {
    await refreshDevices()
    const id = localStorage.getItem(LS_PLAYLIST)
    if (id) {
      results.playlistId = id
      $('pl').textContent = `playlist: ${id}`
    }
  }
  refreshOut()
  renderSummary()
}

boot()
