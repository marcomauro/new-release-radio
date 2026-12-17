/* ----------------------------------------------------------------------------
   providers/spotify/connect.js — full tracks, on the user's own device.

   The app is a remote control: the audio comes out of Spotify (desktop, phone,
   speaker), we only steer it. This is the provider that makes the radio a real
   radio — whole tracks, gapless, endless.

   How the endless stream works here — two modes, same contract to the engine:

   • **playlist mode** (the session has the playlist scopes): the radio plays
     from ONE private playlist of its own (station-playlist.js). A start writes
     the track into it and plays it; every track the walk decides is appended;
     Spotify plays through it by itself. The user's queue is never touched, so
     what they add plays first and then Spotify comes back to the playlist.
     The client sees appends late (2–23 s), so near the end of each track the
     provider checks that the next one is loaded and, when it is not, plays the
     playlist again from it right at the boundary — measured inaudible.
   • **queue mode** (an older session, or the playlist refused): playback is
     started ONCE on the seed track's album — Spotify no longer loads a bare
     `uris` list (see api.playContext) — and every track the walk decides is
     appended with `POST /me/player/queue`.

   Either way the radio learns what is on air by polling `/me/player`, and
   nothing is restarted.

   Three things this provider is careful about:
   • an ALREADY RUNNING Spotify session is something to join, not to interrupt —
     `poll()` reports it and the engine adopts it (see radio/useRadio.js);
   • `start()` never restarts a track that is already the one on air;
   • **silence is not an answer.** When a request never arrives, `poll()` says
     `stale: true` and reports nothing else, so the engine keeps the state it
     had. Reporting a lost request as `playing: false` is what made a few
     seconds of bad signal look like a stopped radio — and made the next tap on
     play restart the track.
   -------------------------------------------------------------------------- */

import * as api from './api.js'
import { isLoggedIn, login, logout, grantedScopes, PLAYLIST_SCOPES } from './auth.js'
import { coverFor } from './artwork.js'
import { createStationPlaylist, PROPAGATE_MS, LATE_APPEND_MS } from './station-playlist.js'
import { CAPS, makeSnapshot, staleSnapshot, ok, failed } from '../provider.js'

const refOf = (track) => (track && track.id ? `spotify:track:${track.id}` : null)

// Track uri -> { context, offset } to start it from its album: `offset` is the
// version that plays in this market, which is the one the album lists.
// Catalogue facts, so they are kept for the session.
const albumStarts = new Map()

// **Track relinking.** The archive's id is often not the one that plays in the
// listener's market: Spotify swaps in another release of the same song, plays
// THAT id and reports it — in the player, in the queue, in the history. On a
// real account about half the archive plays relinked. The engine compares refs,
// so a relinked track on air looked like something it had not chosen and not an
// archive track at all: "the stream ran out", the walk jumped two steps, and a
// `play` cut the track — the radio wandering off the map with nothing failing.
// Everything above the provider speaks archive refs; this map turns what the
// platform reports back into them. Learned from `/tracks?market=from_token` for
// every track we start or queue.
const archiveRefOf = new Map() // uri that plays here -> archive uri
const canonical = (uri) => (uri && archiveRefOf.get(uri)) || uri

// **Versions the API does not declare.** The macOS client played "Movement 13 -
// Hope Taking Flight" as "… - Visualizer" — another uri, a suffixed title, no
// `linked_from`, and `/tracks?market` reporting nothing (docs/spike-0b-results.md).
// So a track we cannot map by uri is matched by what it is: same first artist,
// title starting with ours. Only against tracks we looked up ourselves.
const contentOf = new Map() // archive uri -> { name, artist } (lower case)
const lower = (s) => (s || '').toLowerCase()
const artistOf = (t) => lower(t && t.artists && t.artists[0] && t.artists[0].name)

/**
 * A track object from the player or the queue, in archive terms.
 * @param {object} t  as Spotify returns it (uri, linked_from, name, artists)
 */
function fromPlatform(t) {
  if (!t || !t.uri) return null
  const u = t.linked_from && t.linked_from.uri ? t.linked_from.uri : t.uri
  const c = canonical(u)
  if (contentOf.has(c) || !t.name) return c
  const name = lower(t.name)
  const artist = artistOf(t)
  for (const [archive, k] of contentOf) {
    if (k.name && k.name.length >= 4 && k.artist && k.artist === artist && name.startsWith(k.name)) {
      archiveRefOf.set(u, archive) // learned: the next look is a map hit
      return archive
    }
  }
  return c
}

/** Where a track starts in this market, cached: { context, offset }. */
async function lookup(uri) {
  let start = albumStarts.get(uri)
  if (!start) {
    const t = await api.track(uri.slice('spotify:track:'.length))
    if (!t || !t.album || !t.album.uri) {
      throw { kind: api.HTTP, status: 404, reason: 'NO_ALBUM', message: 'track has no album to play it from' }
    }
    start = { context: t.album.uri, offset: t.uri || uri }
    albumStarts.set(uri, start)
    contentOf.set(uri, { name: lower(t.name), artist: artistOf(t) })
  }
  if (start.offset !== uri) archiveRefOf.set(start.offset, uri)
  return start
}

async function playFromAlbum(uri, deviceId) {
  const start = await lookup(uri)
  await api.playContext(start.context, start.offset, deviceId)
}

/** The uri to hand the queue: the version that plays here, when we can learn it. */
async function playableUri(uri) {
  try {
    return (await lookup(uri)).offset
  } catch (e) {
    // Could not ask, or no album: queue what the archive has, as before.
    return uri
  }
}

// Spotify device types -> the short word the UI shows under the name.
const KIND = {
  Computer: 'computer',
  Smartphone: 'phone',
  Tablet: 'tablet',
  Speaker: 'speaker',
  TV: 'tv',
  AVR: 'amplifier',
  STB: 'set-top box',
  CastVideo: 'cast',
  CastAudio: 'cast',
  Automobile: 'car',
  GameConsole: 'console',
}

// What the user reads when the network is the problem. Never the browser's own
// wording: "Failed to fetch" is a fact about a fetch, not about their music.
const OFFLINE_NOTE = 'connection lost — the radio is waiting for the network'

export function createConnectProvider() {
  let device = null // { id, name, type, volume, supportsVolume }
  let devices = []
  let userPicked = false
  let authError = false
  let started = false
  let lastRef = null // what Spotify last told us is on air
  // The notice, with the reason it exists. Transient kinds are cleared by the
  // next successful poll; the others are cleared by whatever fixes them.
  let notice = { kind: '', text: '' }
  // Devices that answered a volume command with a real refusal. A phone usually
  // does: its level is the operating system's, not Spotify's to set. A network
  // failure must never land a device in here — that used to disable the slider
  // for the rest of the session over a lost request.
  const volumeRefused = new Set()

  /* --- playlist mode ------------------------------------------------------ */

  const station = createStationPlaylist()
  // The session we steer plays from our playlist (we started it there, or found
  // the player on it). Appends go to the playlist only then.
  let inPlaylist = false
  // The playlist was refused (a 403 we did not expect): queue mode until reload.
  let playlistBroken = false
  let reanchorTimer = null
  let boundaryChecked = '' // the track (and position in the playlist) last checked
  let loadingRecord = null // the record being read back from Spotify, once
  // A start is rewriting the playlist: the boundary check must not act on the
  // record while it changes under it (it would send a second `play`).
  let starting = false

  const hasPlaylistScopes = () => {
    const g = grantedScopes()
    return PLAYLIST_SCOPES.every((sc) => g.has(sc))
  }
  // `?mode=queue` keeps the old behaviour, for comparing the two.
  const forcedQueue = () =>
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('mode') === 'queue'
  const playlistMode = () => isLoggedIn() && hasPlaylistScopes() && !playlistBroken && !forcedQueue()

  const cancelReanchor = () => {
    if (reanchorTimer) clearTimeout(reanchorTimer)
    reanchorTimer = null
  }

  /**
   * The player is on our playlist and this page did not put it there (a
   * reload, another tab, a phone that killed the page in the background): take
   * the record back from Spotify. One read at a time, shared by whoever asks.
   */
  const loadRecord = () => {
    if (inPlaylist) return Promise.resolve(true)
    if (!loadingRecord) {
      loadingRecord = station
        .load()
        .then(() => {
          inPlaylist = true
          started = true
          return true
        })
        .catch(() => false)
        .finally(() => {
          loadingRecord = null
        })
    }
    return loadingRecord
  }

  /** The uri we wrote into the playlist for this archive ref, if any. */
  const writtenFor = (ref) => {
    if (!ref) return null
    if (station.has(ref)) return ref
    const st = albumStarts.get(ref)
    return st && station.has(st.offset) ? st.offset : null
  }

  /* --- repeat and shuffle ------------------------------------------------- */

  // These belong to the user's player, not to us, and they survive between
  // sessions: whatever was left on while listening to an album is still on when
  // the radio starts. Both are incompatible with a walk.
  //
  // Repeat is the dangerous one. Playback is started ONCE from the seed track's
  // album, so the Spotify context is that album; with repeat on, the moment the
  // queue we appended runs out the player returns to that context — back to the
  // first track of the session. "It stopped and went back to the first track" is
  // exactly what that looks like from the outside.
  //
  // Shuffle is milder and just as wrong: the order IS the station.
  let modes = { repeat: null, shuffle: null } // as Spotify last reported them
  // Attempts, so a device that cannot do it is asked a few times and then left
  // alone rather than argued with every 2.5 seconds.
  const fixes = { repeat: 0, shuffle: 0 }
  const MAX_FIXES = 3

  const isMobile = () =>
    typeof navigator !== 'undefined' && /iphone|ipad|android/i.test(navigator.userAgent)

  const say = (kind, text) => {
    notice = { kind, text }
  }
  const clearTransient = () => {
    if (notice.kind === 'network' || notice.kind === 'rate' || notice.kind === 'refused') {
      notice = { kind: '', text: '' }
    }
  }

  const asDevice = (d) =>
    d && {
      id: d.id,
      name: d.name,
      type: d.type,
      kind: KIND[d.type] || (d.type || '').toLowerCase(),
      active: !!d.is_active,
      volume: typeof d.volume_percent === 'number' ? d.volume_percent : null,
      supportsVolume: d.supports_volume !== false && !volumeRefused.has(d.id),
    }

  async function refreshDevices() {
    try {
      devices = (await api.devices()).map(asDevice).filter(Boolean)
      authError = false
      clearTransient()
      if (!userPicked || !devices.some((d) => d.id === (device && device.id))) {
        const active = devices.find((d) => d.active)
        const phone = devices.find((d) => d.type === 'Smartphone')
        device = active || (isMobile() && phone) || devices[0] || null
      }
      if (!devices.length) {
        say('device', 'no Spotify device found — open Spotify on any device, then press play')
      } else if (notice.kind === 'device') {
        notice = { kind: '', text: '' }
      }
      return devices
    } catch (e) {
      // A lost request must not empty the device list: the devices are still
      // there, we just could not ask. Only a real answer changes the list.
      handleError(e)
      return devices
    }
  }

  async function ensureDevice() {
    if (!device) await refreshDevices()
    return device
  }

  /** One place turns an error into a state and a sentence. */
  function handleError(e) {
    if (!e) return ''
    if (api.isNetworkError(e)) {
      say('network', OFFLINE_NOTE)
      return notice.text
    }
    if (api.isAuthError(e) || e.status === 401) {
      // Only a real refusal ends the session. `acquireToken` has already made
      // sure a network failure never arrives here as an auth error.
      authError = true
      say('auth', 'session expired — reconnect Spotify')
      return notice.text
    }
    if (e.reason === 'NO_ACTIVE_DEVICE' || e.status === 404) {
      say('device', 'no active device — open Spotify and press play once')
      device = null
      return notice.text
    }
    if (e.reason === 'PREMIUM_REQUIRED') {
      say('premium', 'Spotify Premium is required for full tracks')
      return notice.text
    }
    if (e.status === 429) {
      say('rate', 'Spotify is rate-limiting: slowing down')
      return notice.text
    }
    // An HTTP error carries Spotify's own message, which is safe to show.
    say('refused', e.message || 'Spotify refused the command')
    return notice.text
  }

  const fail = (e) => failed(api.isNetworkError(e) ? 'network' : api.isAuthError(e) ? 'auth' : 'http', handleError(e))

  /**
   * Put the player's repeat and shuffle back where a radio needs them.
   *
   * Called when the station starts and whenever a poll reports them wrong — the
   * user can change them from the Spotify app mid-session, and on repeat that
   * silently turns the station into a loop of its own seed.
   *
   * A device may refuse (some cannot repeat, some are restricted). That is worth
   * SAYING rather than retrying: the consequence is audible and the user is the
   * only one who can fix it, from the Spotify app.
   */
  async function enforceModes({ force = false } = {}) {
    const wrong = []
    // `null` is "not asked yet" and must not count as wrong — except at the
    // start, where we set both without waiting to be told.
    if ((force || (modes.repeat !== null && modes.repeat !== 'off')) && fixes.repeat < MAX_FIXES)
      wrong.push('repeat')
    if ((force || modes.shuffle === true) && fixes.shuffle < MAX_FIXES) wrong.push('shuffle')
    if (!wrong.length) return ok()

    for (const what of wrong) {
      fixes[what] += 1
      try {
        // eslint-disable-next-line no-await-in-loop
        if (what === 'repeat') await api.repeat('off')
        // eslint-disable-next-line no-await-in-loop
        else await api.shuffle(false)
        modes[what] = what === 'repeat' ? 'off' : false
        fixes[what] = 0 // it took: a later change gets the same three chances
      } catch (e) {
        if (api.isNetworkError(e)) return fail(e) // try again when the link is back
        if (fixes[what] >= MAX_FIXES) {
          const note =
            what === 'repeat'
              ? 'Spotify has repeat on and this device will not turn it off — the radio will keep returning to the same track. Turn repeat off in the Spotify app.'
              : 'Spotify has shuffle on and this device will not turn it off — the walk will play out of order. Turn shuffle off in the Spotify app.'
          say('modes', note)
          return failed('http', note)
        }
      }
    }
    return ok()
  }

  /** What the player says its modes are. Also clears the warning once fixed. */
  function noteModes(s) {
    if (!s) return
    if (typeof s.repeat_state === 'string') modes.repeat = s.repeat_state
    if (typeof s.shuffle_state === 'boolean') modes.shuffle = s.shuffle_state
    const good = modes.repeat === 'off' && modes.shuffle !== true
    if (good) {
      // Fixed — by us or by the user in the Spotify app. Give a later change its
      // own attempts, and take the warning down.
      fixes.repeat = 0
      fixes.shuffle = 0
      if (notice.kind === 'modes') notice = { kind: '', text: '' }
    }
  }

  /**
   * Play `uri` (archive) on the device: from the radio's playlist when we can,
   * from its album otherwise. Errors from the `play` itself propagate (the
   * caller handles a silent device); a refused playlist falls back to queue
   * mode instead of stopping the music.
   */
  async function playTrack(uri, deviceId) {
    cancelReanchor()
    if (playlistMode()) {
      const pu = await playableUri(uri)
      let written = false
      starting = true
      try {
        await station.replace([pu])
        // A `play` sent before the client has the new content plays its old copy
        // — or nothing at all on a new playlist.
        await station.settle()
        written = true
      } catch (e) {
        if (api.isNetworkError(e)) {
          starting = false
          throw e
        }
        playlistBroken = true
        say('playlist', `could not use the radio's playlist (${e.message || e.status}) — playing from Spotify's queue instead`)
      }
      if (written) {
        try {
          cancelReanchor()
          await api.playContext(station.uri(), pu, deviceId)
          inPlaylist = true
          station.locate(pu)
          return
        } finally {
          starting = false
        }
      }
      starting = false
    }
    inPlaylist = false
    await playFromAlbum(uri, deviceId)
  }

  /**
   * Near the end of a track, make sure the client has the next one. It sees
   * appends late (2–23 s measured) and removals never; if the next track is not
   * in its queue a few seconds before the boundary, play the playlist again
   * from it AT the boundary, which the field test found inaudible. Once per
   * track.
   */
  async function checkBoundary(s) {
    if (starting) return
    const remaining = ((s.item && s.item.duration_ms) || 0) - (s.progress_ms || 0)
    if (remaining > 9000 || remaining <= 0) return
    const key = `${s.item.uri}@${station.cursor()}`
    if (boundaryChecked === key) return
    boundaryChecked = key
    const next = station.items()[station.cursor() + 1]
    if (!next) return // nothing written yet: the engine's ran-out recovery owns that
    let q = null
    try {
      q = await api.queueState()
    } catch (e) {
      // Could not ask: do nothing rather than guess — but ask again at the next
      // poll. Spending the one check of this track on a lost request is how a
      // dropout in the last seconds of a track let the client run out.
      if (api.isNetworkError(e)) boundaryChecked = ''
      return
    }
    const target = canonical(next)
    const loaded = ((q && q.queue) || []).some((t) => fromPlatform(t) === target)
    if (loaded) return
    const at = Math.max(0, remaining - 1500, PROPAGATE_MS - station.sinceWrite())
    const onAir = s.item.uri
    if (starting) return
    reanchorTimer = setTimeout(async () => {
      reanchorTimer = null
      if (starting) return
      try {
        // Not if the listener paused, or the track changed meanwhile.
        const now = await api.state()
        if (!now || !now.is_playing || !now.item || now.item.uri !== onAir) return
        await api.playContext(station.uri(), next, device ? device.id : undefined)
        station.locate(next)
      } catch (e) {
        handleError(e)
      }
    }, at)
  }

  return {
    id: 'spotify-connect',
    label: 'Spotify Connect',
    shortLabel: 'Connect',
    blurb: 'full tracks on your Spotify device · Premium',
    caps: new Set([
      CAPS.FULL,
      CAPS.REMOTE,
      CAPS.QUEUE,
      CAPS.ARTWORK,
      CAPS.SEEK,
      CAPS.VOLUME,
      CAPS.OUTPUTS,
    ]),

    async init() {
      if (isLoggedIn()) await refreshDevices()
      // Recognise the radio's playlist on air even when this browser forgot its
      // id (cleared storage, another device): look it up, never create it here.
      if (playlistMode()) station.ensure({ create: false }).catch(() => {})
    },

    status() {
      return {
        available: true,
        authenticated: isLoggedIn() && !authError,
        message: notice.text,
        // What kind of problem this is, so the UI can decide where it belongs.
        // A dropped connection is a state of the link, not an error to shout.
        messageKind: notice.kind,
        device: device ? device.name : null,
        // Playlist mode is on for this session; or it could be, after a new login.
        playlistMode: playlistMode(),
        playlistUpgrade: isLoggedIn() && !authError && !hasPlaylistScopes() && !forcedQueue(),
      }
    },

    authenticate: login,
    signOut() {
      logout()
      authError = false
      started = false
      device = null
      devices = []
      lastRef = null
      inPlaylist = false
      cancelReanchor()
      station.reset()
      notice = { kind: '', text: '' }
      modes = { repeat: null, shuffle: null }
      fixes.repeat = 0
      fixes.shuffle = 0
    },

    async resolve(track) {
      return refOf(track)
    },

    /**
     * Learn which version of these tracks plays in this market, so a ref read
     * back from the player maps onto them (see `archiveRefOf`). For joining a
     * session already on air: nothing has been started or queued by this page.
     */
    async prime(tracks) {
      for (const t of tracks) {
        const uri = refOf(t)
        // eslint-disable-next-line no-await-in-loop
        if (uri) await playableUri(uri)
      }
    },

    /** A ref as the player reports it, in archive terms. */
    canonicalRef(ref) {
      return canonical(ref)
    },

    trackIdFromRef(ref) {
      return ref && ref.startsWith('spotify:track:') ? ref.slice('spotify:track:'.length) : null
    },

    /**
     * Start a track. `wake` brings the device forward with a transfer before the
     * `play`, and skips the resume shortcut: it is asked for when the last
     * command was accepted and produced nothing, so "already on air" is
     * exactly what cannot be trusted.
     */
    async start(track, { wake = false } = {}) {
      const uri = refOf(track)
      if (!uri) return failed('http', 'not a playable track')
      // Already on air: joining a running session must not restart it.
      if (uri === lastRef && started && !wake) {
        try {
          await api.resume()
          clearTransient()
          return ok()
        } catch (e) {
          // A network failure here says nothing about what is playing: do NOT
          // fall through to a `play`, which would restart the track.
          if (api.isNetworkError(e)) return fail(e)
        }
      }
      await ensureDevice()
      // A device that is not the active one — the desktop left idle, a speaker
      // asleep — is known to take a `play` addressed to it and do nothing with
      // it. Bringing it forward first is what the Spotify app itself does. The
      // transfer's own failure is not the answer; the `play` after it is.
      if (device && (wake || !device.active)) {
        try {
          await api.transfer(device.id, false)
        } catch (e) {
          if (api.isNetworkError(e)) return fail(e)
        }
      }
      try {
        await playTrack(uri, device ? device.id : undefined)
        started = true
        lastRef = uri
        clearTransient()
        // A walk cannot live with repeat or shuffle; set them without waiting to
        // be told what they are. Failure here is reported, never fatal.
        await enforceModes({ force: true })
        return ok()
      } catch (e) {
        // A silent device usually just needs the transfer first — but only when
        // Spotify actually said so. A lost request means try again later.
        if (device && !api.isNetworkError(e) && (e.status === 404 || e.reason === 'NO_ACTIVE_DEVICE')) {
          try {
            await api.transfer(device.id, false)
            await playTrack(uri, device.id)
            started = true
            lastRef = uri
            clearTransient()
            await enforceModes({ force: true })
            return ok()
          } catch (e2) {
            return fail(e2)
          }
        }
        return fail(e)
      }
    },

    /**
     * Put repeat and shuffle back where a radio needs them. The engine calls
     * this when a poll reports either of them on.
     */
    enforceModes,

    /** Adopt whatever is already playing: no command sent, just bookkeeping. */
    adopt(ref) {
      started = true
      lastRef = ref
      clearTransient()
    },

    async enqueue(track) {
      const uri = refOf(track)
      if (!uri) return failed('http', 'not a playable track')
      if (!started) return failed('http', 'nothing is playing yet')
      try {
        if (inPlaylist) {
          // Into the playlist the player is walking through. Idempotent: the
          // engine may ask again for a track the client has not shown yet.
          await station.appendOnce(await playableUri(uri))
          clearTransient()
          return ok()
        }
        await api.queue(await playableUri(uri), device ? device.id : undefined)
        clearTransient()
        return ok()
      } catch (e) {
        return fail(e)
      }
    },

    /**
     * What Spotify says it will play next. Used to correct our own record after
     * an outage, when it can be wrong in both directions: a command whose
     * response was lost did land, a command we believed landed did not.
     *
     * The list can also contain Spotify's own autoplay suggestions once our
     * queue runs out, so the engine keeps only the refs it handed over itself.
     * @returns {Promise<string[]|null>} null = could not ask
     */
    async queuedRefs() {
      try {
        const q = await api.queueState()
        clearTransient()
        const seen = ((q && q.queue) || []).map(fromPlatform).filter(Boolean)
        if (inPlaylist) {
          // Appended, not shown by the client yet: it usually is within seconds,
          // sometimes after 20. Still coming — counting it as missing would make
          // the engine append it a second time.
          for (const pu of station.ahead()) {
            const a = canonical(pu)
            if (!seen.includes(a) && Date.now() - station.appendedAt(pu) < LATE_APPEND_MS) seen.push(a)
          }
        }
        return seen
      } catch (e) {
        handleError(e)
        return null
      }
    },

    async pause() {
      cancelReanchor()
      try {
        await api.pause()
        return ok()
      } catch (e) {
        return fail(e)
      }
    },

    async resume() {
      try {
        await api.resume()
        clearTransient()
        return ok()
      } catch (e) {
        return fail(e)
      }
    },

    async seek(ms) {
      try {
        await api.seek(ms)
        return ok()
      } catch (e) {
        return fail(e)
      }
    },

    /**
     * Skip is a real "next" on the device: the queued track starts at once.
     * In playlist mode, only if the client has loaded the next track: `next`
     * past the end of its copy goes back to the FIRST track, paused. Otherwise
     * play the playlist from that track directly (Spotify has it, the client
     * reloads on `play`).
     */
    async skip() {
      cancelReanchor()
      try {
        if (inPlaylist) {
          const target = station.items()[station.cursor() + 1]
          if (target) {
            const q = await api.queueState()
            const want = canonical(target)
            const loaded = ((q && q.queue) || []).some((t) => fromPlatform(t) === want)
            if (!loaded) {
              await station.settle()
              await api.playContext(station.uri(), target, device ? device.id : undefined)
              station.locate(target)
              clearTransient()
              return ok()
            }
          }
        }
        await api.next()
        clearTransient()
        return ok()
      } catch (e) {
        return fail(e)
      }
    },

    /**
     * 0–100 on the active device. Says whether it took, because a refusal is
     * not an edge case: the Spotify app on a phone maps volume to the operating
     * system's, and answers 403. Reporting that lets the UI stop offering a
     * control that cannot work, instead of letting the slider spring back to
     * its old value at the next poll and inviting another try.
     *
     * A network failure is NOT a refusal: the device keeps its right to volume.
     */
    async setVolume(percent) {
      const v = Math.max(0, Math.min(100, Math.round(percent)))
      const target = device
      if (device) device = { ...device, volume: v }
      try {
        await api.volume(v, target ? target.id : undefined)
        clearTransient()
        return ok()
      } catch (e) {
        if (target) device = { ...device, volume: target.volume } // put the real level back
        if (api.isNetworkError(e)) return fail(e)
        if (target) volumeRefused.add(target.id)
        const phone = target && (target.type === 'Smartphone' || target.type === 'Tablet')
        const note = phone
          ? `${target.name} sets its own volume — use the buttons on the device`
          : `${(target && target.name) || 'this device'} refused the volume command`
        say('volume', note)
        return failed('http', note)
      }
    },

    /* --- outputs (Spotify devices) ---------------------------------------- */

    async listOutputs() {
      return refreshDevices()
    },

    outputs() {
      return devices
    },

    currentOutput() {
      return device
    },

    async selectOutput(id) {
      const d = devices.find((x) => x.id === id)
      if (!d) return failed('http', 'that device is no longer listed')
      userPicked = true
      volumeRefused.delete(id) // give the new device its own chance
      device = d
      try {
        // `play: true` moves the stream to the new device without a gap.
        await api.transfer(d.id, true)
        clearTransient()
        return ok()
      } catch (e) {
        return fail(e)
      }
    },

    async poll() {
      try {
        const s = await api.state()
        authError = false
        clearTransient()
        noteModes(s)
        if (s && s.device) {
          const d = asDevice(s.device)
          if (d) {
            device = d
            const i = devices.findIndex((x) => x.id === d.id)
            if (i >= 0) devices[i] = d
          }
        }
        if (!s || !s.item) {
          // Nothing is loaded — no device, or an idle one. Whatever we last saw
          // on air is not there to resume: the next `start` must be a `play`,
          // or it would "resume" into a player holding nothing.
          lastRef = null
          return makeSnapshot({
            playing: false,
            message: notice.text || (started ? '' : 'ready'),
            volume: device ? device.volume : null,
            volumeAvailable: !!(device && device.supportsVolume),
            repeat: modes.repeat,
            shuffle: modes.shuffle,
          })
        }
        const imgs = (s.item.album && s.item.album.images) || []
        // In archive terms: the version that plays here is the track we asked for.
        lastRef = fromPlatform(s.item) || canonical(`spotify:track:${s.item.id}`)
        const context = (s.context && s.context.uri) || null
        // **The client ran out.** It played everything it had loaded of our
        // playlist — the network was gone, or the page was asleep and could not
        // append — went back to the FIRST item (the first track of the session)
        // and paused. That is not the listener going back, and it is not where
        // the walk is: say so, with how many of our tracks it played through.
        let wrapped = null
        if (playlistMode() && station.isOurs(context)) {
          if (!inPlaylist) loadRecord()
          if (inPlaylist) {
            const onAir = writtenFor(lastRef) || s.item.uri
            if (station.isBehind(onAir)) {
              if (!s.is_playing) wrapped = { ahead: station.ahead().length }
            } else {
              station.locate(onAir)
              if (s.is_playing) checkBoundary(s)
            }
          }
        }
        return makeSnapshot({
          playing: !!s.is_playing,
          position: s.progress_ms || 0,
          duration: s.item.duration_ms || 0,
          ref: lastRef,
          context,
          wrapped,
          artwork: imgs.length ? { url: imgs[0].url, fallback: imgs[imgs.length - 1].url } : null,
          message: notice.text,
          volume: device ? device.volume : null,
          volumeAvailable: !!(device && device.supportsVolume),
          repeat: modes.repeat,
          shuffle: modes.shuffle,
        })
      } catch (e) {
        if (api.isNetworkError(e)) {
          // We could not ask. Say only that — the engine keeps what it knew.
          say('network', OFFLINE_NOTE)
          return staleSnapshot(OFFLINE_NOTE)
        }
        const text = handleError(e)
        if (api.isAuthError(e) || e.status === 401) {
          return makeSnapshot({ authError: true, message: text })
        }
        // Spotify answered, and the answer was not about playback (rate limit,
        // a refused command). Nothing new is known about what is on air.
        return staleSnapshot(text)
      }
    },

    artwork(track) {
      return coverFor(track && track.id, { authenticated: true })
    },

    teardown() {
      started = false
      inPlaylist = false
      cancelReanchor()
    },

    /** Playlist mode, and the session plays from our playlist right now. */
    usesPlaylist() {
      return inPlaylist
    },

    /**
     * Joining a session the client has run out of (the page was reloaded — a
     * phone often kills it in the background): the player sits paused on an
     * earlier track of our playlist, and `walkRef` — the walk's own track,
     * restored from the last visit — is further on. A page that kept running
     * learns this from `poll()` (`wrapped`); a new one has no cursor yet, so
     * the walk's track stands in for it.
     * @returns {Promise<{ahead:number}|null>} the tracks written after the
     *   walk's track — what the client played through — or null when the
     *   player is not behind the walk on our playlist
     */
    async wrappedBehind(walkRef, onAirRef) {
      if (!playlistMode() || !walkRef || !onAirRef) return null
      if (!(await loadRecord())) return null
      const items = station.items()
      const walk = writtenFor(walkRef)
      const at = walk ? items.lastIndexOf(walk) : -1
      const on = items.indexOf(writtenFor(onAirRef) || onAirRef)
      if (at < 0 || on < 0 || on >= at) return null
      station.locate(walk)
      return { ahead: station.ahead().length }
    },

    /** Is this context the radio's own playlist? */
    isOwnContext(contextUri) {
      return station.isOurs(contextUri)
    },

    /** Did the radio write this track into its playlist? (playlist mode) */
    isOwnTrack(ref) {
      return !!writtenFor(ref)
    },
  }
}
