/* ----------------------------------------------------------------------------
   providers/spotify/connect.js — full tracks, on the user's own device.

   The app is a remote control: the audio comes out of Spotify (desktop, phone,
   speaker), we only steer it. This is the provider that makes the radio a real
   radio — whole tracks, gapless, endless.

   How the endless stream works here: playback is started ONCE on the seed
   track — played from its album, because Spotify no longer loads a bare
   `uris` list (see api.playContext) — and every track the walk decides is
   appended with `POST /me/player/queue`. Spotify keeps playing without interruption, and the
   radio learns what is on air by polling `/me/player`. No playlist is ever
   created, nothing is ever restarted.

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
import { isLoggedIn, login, logout } from './auth.js'
import { coverFor } from './artwork.js'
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
        await playFromAlbum(uri, device ? device.id : undefined)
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
            await playFromAlbum(uri, device.id)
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
        return ((q && q.queue) || []).map((t) => canonical(refOf(t))).filter(Boolean)
      } catch (e) {
        handleError(e)
        return null
      }
    },

    async pause() {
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

    /** Skip is a real "next" on the device: the queued track starts at once. */
    async skip() {
      try {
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
        lastRef = canonical(
          s.item.linked_from && s.item.linked_from.uri ? s.item.linked_from.uri : `spotify:track:${s.item.id}`
        )
        return makeSnapshot({
          playing: !!s.is_playing,
          position: s.progress_ms || 0,
          duration: s.item.duration_ms || 0,
          ref: lastRef,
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
    },
  }
}
