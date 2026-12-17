/* ----------------------------------------------------------------------------
   radio/useRadio.js — the engine: it wires the walk to a provider.

   The one place where "what plays next" (core/) meets "how it is heard"
   (providers/). Two ways to keep the stream endless, chosen from the provider's
   capabilities:

   • CAPS.QUEUE (Spotify Connect) — playback is started once and the next track
     is appended to the platform's own queue. The provider's poll() tells us
     what is actually on air; when it changes we commit that step of the walk
     and append a new one. If the user (or Spotify) plays something we did not
     choose, the walk MOVES ONTO IT instead of fighting: whatever is playing
     becomes the current node.

   • no QUEUE (YouTube) — we advance ourselves when poll() reports the track
     ended, and start the next one.

   **Playlist mode** (Spotify, when the session has the playlist scopes) is the
   same CAPS.QUEUE strategy with a different container: the provider writes the
   walk into the radio's own playlist instead of the user's shared queue
   (providers/spotify/connect.js). What changes here is one rule: a track the
   radio did not write is the LISTENER's — something they queued, or an album
   they started — and the walk does not follow it. It stands aside and carries
   on when Spotify comes back to the playlist; after an album of their own,
   ▶ or ⏭ brings the radio back.

   Joining a session that is already running is a first-class case, not an edge
   case: on load, if Spotify is already playing, the radio adopts that session
   (no restart) and — when the track is in the archive — continues the walk from
   it. That is the difference between a remote control and a second player.

   **Backgrounded phones.** A mobile browser freezes timers as soon as the app
   leaves the screen, so a radio that keeps only ONE track queued on the
   platform goes dry within minutes and Spotify starts its own autoplay — the
   walk silently stops being the thing you are hearing. So the queue is deeper
   while the page is hidden, and on return the walk fast-forwards over the
   tracks that played while we were asleep instead of losing them.

   **A network that comes and goes.** The hard case is not a network that is
   down, it is one that answers sometimes. Four rules keep the radio honest
   there, and all four exist because of a real bug:

   1. A snapshot marked `stale` is merged onto the last known state, never over
      it, and the position is carried forward from the local clock. A lost
      request used to arrive as "nothing is playing", which put a ▶ on screen
      while Spotify was playing and made the next tap restart the track.
   2. No command is sent from a state we know to be stale. `play()` re-syncs
      first and gives up rather than guess.
   3. The platform's queue is topped up during an outage too, and our record of
      what it holds is reconciled against what Spotify itself reports. A dry
      queue is how the station gets handed to Spotify's autoplay.
   4. The user's own intents (volume, moving the stream to another device) are
      remembered while the network is gone and replayed when it returns.
      Playback commands never are: a duplicate `next` is audible, and a lost
      answer cannot be told from a lost request.

   **A stream that ran out.** The queue can still empty — a phone hidden longer
   than the horizon, an outage longer than the music we had handed over. When it
   does, the platform falls back to the context the station started from — the
   seed track's album — and goes on with tracks the archive does not have, or
   stops at the album's end.
   The radio used to notice none of this: `wantsPlay` was true, the poll said
   `playing: false`, and no rule acted on it — so the music stopped and stayed
   stopped, on the first track. It now recognises the case (stopped at position
   ~0 with nothing of ours left on the platform), advances the walk past
   everything that played while it was blind, and starts the next track. A pause
   anywhere else in a track is somebody pressing pause, and pause is sacred.

   In playlist mode the same thing ends differently: the client plays what it
   had loaded of the radio's playlist, goes back to its FIRST item — the first
   track of the session — and pauses. The provider reports that as `wrapped`
   and the walk steps past everything the client played through
   (`pickUpAfterWrap`); taking that first track for where the walk was is what
   left a phone paused on it after a dropout.

   **A device that has gone looks the same.** The Spotify app suspended in a
   pocket, a speaker switched off: the API answers 204 — no item, position 0,
   an empty queue — which is the ran-out shape exactly, and a `play` into it
   makes no sound. The recovery used to fire again every cooldown, advancing the
   walk one track each time: a programme read out on screen with nothing on
   air. And the Spotify desktop left idle does a quieter version of the same
   thing: it takes a `play` addressed to it and sits there — pause glyph, no
   track — so ▶ appeared to do nothing. Three rules now bound all of it.
   (1) EVERY `play` we send is `pending` until the platform is actually seen
   playing; after START_GRACE_MS of silence it is sent once more, bringing the
   device forward with a transfer first, and then the radio STOPS and says
   what to do — `RECOVERY_TRIES`. While pending the walk never moves. A device
   that is not the active one gets the transfer before its first `play` too,
   which is what the Spotify app itself does. (2) A refused `play` (404: no
   device) stops it at once, with Spotify's reason on screen. (3) How far a
   ran-out recovery advances is decided from
   evidence, `stepsRanOut`: the platform's word when it shows a track behind
   us, the clock when it shows nothing — a track cannot have finished before
   its own end, so a device that died mid-track costs a restart of that track,
   not the tracks queued behind it. A pause seen mid-track before the device
   went idle stays a pause.

   **Two radios, one account — and why there is no detection of it here.** A
   phone and a desktop can both run this app against one Spotify account, and
   then both are steering. There is no lock to take: the two devices share
   nothing but Spotify. An attempt was made to DETECT the other instance, from a
   platform queue holding archive tracks we never handed over, and it had to be
   removed — see docs/ARCHITECTURE.md, "Two radios, one account". The short
   version: `GET /me/player/queue` also returns what the player will pull from
   the context, which once our one-track context is spent is Spotify's own
   autoplay — and the archive is a dense cluster of mutually similar new
   releases, exactly what "more like this" serves. The signal was not specific,
   and the API has no field saying who queued a track.

   The hook owns no music logic. Rules live in core/rules.js.
   -------------------------------------------------------------------------- */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { loadArchive } from '../core/graph.js'
import { createStation, randomSeed } from '../core/walker.js'
import { DEFAULT_RULESET, presetById, normalizeRuleset } from '../core/rules.js'
import { createProviders, preferredProviderId, CAPS } from '../providers/index.js'
import { makeSnapshot, ok, failed } from '../providers/provider.js'
import { completeLoginIfNeeded, isLoggedIn } from '../providers/spotify/auth.js'
import { prefetchCovers } from '../providers/spotify/artwork.js'

const LS_SESSION = 'nrr_session_v1'

// How often we ask what is on air. Slower when the answers stop coming: there
// is nothing to learn from hammering a dead connection, and a phone in a pocket
// pays for every attempt in battery.
const POLL_MS = { queue: 2500, local: 400, degraded: 6000, offline: 15000 }

// One stale answer is a hiccup; three in a row is an outage.
const DEGRADED_AFTER = 1
const OFFLINE_AFTER = 3

// How many decided tracks may sit in the platform's own queue.
//
// ONE with the app on screen. The platform's queue is shared with the user —
// whatever they add from the Spotify app sits in the same FIFO, and the API
// has no way to REMOVE a track from it (it only appends), so every track we
// hand over is committed and plays even after they take the wheel. One track
// is the smallest footprint that still gives the player something to play at
// the boundary, and a rule change lands one track later instead of three.
//
// This was three for a while, because of skip: `next` plays whatever the
// platform holds, and with one track queued the first skip emptied the queue,
// so a second skip a moment later fell back to the one-track context — the
// FIRST track of the session. What makes one safe again is not depth but the
// skip itself: it checks the platform's queue before sending `next`, keeps its
// books at once, refills at once, and never sends `next` into an empty queue
// (it plays the walk's next track instead). Two skips faster than a refill
// cost a `play` rather than a `next`; nothing falls back. A rolling playlist,
// whose tail CAN be rewritten, remains the shape that removes the trade
// altogether; see docs/ARCHITECTURE.md, "A buffer instead of a queue".
//
// Deeper when we cannot count on being asked again soon (hidden, or a network
// that is dropping requests), sized by TIME rather than by count: what matters
// is that the stream does not run out and hand the session to Spotify's
// autoplay, and a two-minute track buys half of what a five-minute one does.
// The shared queue is not on the user's screen in those moments anyway.
const QUEUE_DEPTH = { visible: 1, max: 6 }
const HORIZON_MS = { hidden: 10 * 60 * 1000, degraded: 8 * 60 * 1000 }
const FALLBACK_TRACK_MS = 210 * 1000

// The walk decides this far ahead, which bounds both the queue depth and the
// window we search when we come back to find Spotify several tracks on.
const LOOKAHEAD = 12
const RECONCILE_WINDOW = 12

// How long a held position may keep moving on the local clock. Past this the
// track has probably ended and we are guessing: the clock stops instead.
const POSITION_TRUST_MS = 45000

// A tick that has not finished by now is abandoned rather than allowed to hold
// the loop. The transport's own budget is well under this; the watchdog is for
// whatever it fails to bound.
const WATCHDOG_MS = 18000

// Our record of the platform's queue is re-checked against the platform this
// often — and always right after the network comes back.
const QUEUE_AUDIT_MS = 20000
// A skip pays for its own audit unless one just ran: the answer decides between
// the platform's `next` and a `play` of our own, and getting it wrong sends the
// player back to the one track its context holds.
const SKIP_AUDIT_MS = 1500

// After recovering an exhausted stream, wait this long before doing it again.
// A restart that does not take must not become a loop of restarts.
const RECOVERY_COOLDOWN_MS = 15000
// Every `play` we send is pending until the platform is seen playing. This is
// how long it gets before we act on the silence — Connect wakes a desktop in a
// few seconds, a speaker in up to ten — and how many `play`s in a row may go
// unanswered before the radio stops and says so. A cooldown alone did not
// bound anything: it only set the tempo of a loop that advanced the walk one
// track per cycle into a device that had stopped listening — a radio moving
// through its programme on screen with nothing on air.
const START_GRACE_MS = 10000
const RECOVERY_TRIES = 2
// A stop at the very beginning of a track is the platform running out; a stop
// anywhere else is somebody pressing pause.
const RAN_OUT_POSITION_MS = 2000

// How long a track we stopped counting as ours (see `orphans`) is still
// expected to surface from the platform's queue. Spotify keeps its queue for as
// long as the account plays, so this only bounds the bookkeeping.
const ORPHAN_TTL_MS = 6 * 60 * 60 * 1000
// After skipping an orphan, look again this soon: the next item may be another.
const ORPHAN_RECHECK_MS = 600

const OUTBOX_MAX = 8
const VOLUME_DEBOUNCE_MS = 220
// After a local volume change, ignore the platform's reported level for a
// moment: Spotify answers with the old value for a beat and the slider jumps.
const VOLUME_HOLD_MS = 1800

/**
 * Stop counting what we handed to the platform as part of the walk — without
 * pretending it has left the platform. A `play` changes the context, NOT the
 * queue: Spotify keeps every track queued before it, plays them next, and has no
 * endpoint that removes them. Remembered as orphans, so the poll can skip them
 * when they come up instead of taking them for the listener's own choice.
 */
function orphanQueue(handedOver, queuedRefs, orphans) {
  const now = Date.now()
  for (const [r, at] of orphans.current) if (now - at > ORPHAN_TTL_MS) orphans.current.delete(r)
  for (const r of handedOver.current) orphans.current.set(r, now)
  queuedRefs.current = []
  handedOver.current = new Set()
}

function readSession() {
  try {
    return JSON.parse(localStorage.getItem(LS_SESSION) || 'null')
  } catch (e) {
    return null
  }
}

function writeSession(data) {
  try {
    localStorage.setItem(LS_SESSION, JSON.stringify(data))
  } catch (e) {
    /* private mode */
  }
}

const browserOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false

/**
 * The last known playback state, carried forward. Everything the provider could
 * not tell us stays as it was; only the position moves, and only for as long as
 * moving it is honest.
 */
/**
 * The platform has stopped at position ~0 with nothing of ours queued. How many
 * tracks — the one we believe on air, plus those queued behind it — have
 * actually finished? Or is this not a stream running out at all?
 *
 *   -1  leave it alone: a track boundary, a pause the user made, or one look
 *       too few to tell;
 *    0  the device stopped mid-track (or never started it): start it again;
 *   n>0 that many steps of the walk have played while we were blind.
 *
 * `ref` is what the platform shows now, if anything; `seen` is the last answer
 * that named a track. When the device has gone (no item at all), `seen` is the
 * only evidence there is, and time is the ruler: a track cannot have finished
 * before its own end.
 */
function stepsRanOut({ ref, seen, expected, aheadRefs, aheadNodes, behind }) {
  const shown = ref || (seen && seen.ref) || null
  if (!shown) return behind + 1 // never saw a track: the platform's word is all there is
  // The next track of ours is loading, not running out — the ref-change branch
  // commits it. Acting here would `play` two tracks ahead and skip one.
  if (aheadRefs.includes(shown)) return -1
  // A track behind us: the player fell back to its start context, which it
  // does only once everything queued has played.
  if (shown !== expected) return behind + 1
  // What is shown is the track we believe on air, and it is not playing.
  if (!seen || seen.ref !== shown) return -1 // one look is not enough: see it stopped twice
  // Paused mid-track and the device went idle: a pause, and pause is sacred.
  // Paused at the very start: loaded and never started, a stall.
  if (!seen.playing) return seen.position >= RAN_OUT_POSITION_MS ? -1 : 0
  // It was playing when last seen. Count what can have finished since.
  let t = Date.now() - seen.at - Math.max(0, (seen.duration || FALLBACK_TRACK_MS) - seen.position)
  if (t < 0) return 0
  let n = 1
  for (const u of aheadNodes) {
    t -= (u.node.duration_sec || FALLBACK_TRACK_MS / 1000) * 1000
    if (t < 0) break
    n += 1
  }
  return Math.min(n, behind + 1)
}

function holdOver(good, message) {
  const base = good && good.snap
  if (!base) return makeSnapshot({ message, stale: true })
  const gap = Math.min(Date.now() - good.at, POSITION_TRUST_MS)
  const position = base.playing
    ? Math.min(base.duration || Number.MAX_SAFE_INTEGER, (base.position || 0) + gap)
    : base.position || 0
  // `endedRef` must not survive: it is an event, and repeating it would advance
  // the walk once per failed poll.
  return { ...base, position, endedRef: null, message, stale: true }
}

export function useRadio() {
  const [phase, setPhase] = useState('loading') // loading | ready | error
  const [error, setError] = useState('')
  const [archive, setArchive] = useState(null) // { index, source, notice }
  const [, bump] = useState(0)
  const rerender = useCallback(() => bump((n) => n + 1), [])

  const [providerId, setProviderId] = useState(null)
  const [providerPinned, setProviderPinned] = useState(false)
  const [ruleset, setRulesetState] = useState(DEFAULT_RULESET)
  const [snapshot, setSnapshot] = useState({ playing: false, position: 0, duration: 0 })
  const [cover, setCover] = useState(null)
  const [notice, setNotice] = useState('')
  const [wantsPlay, setWantsPlay] = useState(false) // the user pressed play at least once
  const [volume, setVolumeState] = useState(null) // 0-100, null = unknown
  // Set when the platform refuses a volume command. Kept here, not waited for
  // from the next poll, so the control stops offering itself immediately.
  const [volumeNote, setVolumeNote] = useState('')
  const [outputs, setOutputs] = useState([])
  // online | degraded | offline — what we currently believe about the link.
  const [link, setLinkState] = useState('online')
  // Bumped to try the session adopt again when the first attempt got no answer.
  const [adoptAttempt, setAdoptAttempt] = useState(0)

  const providersRef = useRef(null)
  const stationRef = useRef(null)
  const expectedRef = useRef(null) // platform ref we believe is on air
  const queuedRefs = useRef([]) // platform refs the platform holds, in order
  const handedOver = useRef(new Set()) // every ref we gave it since the last start
  // ref -> when: tracks handed over BEFORE the last start, which the platform
  // still holds and will play before anything we queue now (orphanQueue).
  const orphans = useRef(new Map())
  const recheckSoon = useRef(false) // poll again at once: an orphan was just skipped
  const heldOn = useRef(null) // playlist mode: the listener's track we stood aside for
  const lastReported = useRef([]) // the platform's queue as it last answered
  const outbox = useRef([]) // user intents lost to the network, to replay
  const snapRef = useRef({ playing: false, position: 0, duration: 0 })
  const lastGood = useRef(null) // { snap, at } — the newest answer we trust
  const failStreak = useRef(0)
  const linkRef = useRef('online')
  const tickRef = useRef(null) // the poll body, so we can fire it on demand
  const busyRef = useRef(false)
  const busySince = useRef(0)
  const lastAuditAt = useRef(0)
  const pausedByUs = useRef(false) // we asked for the pause, so do not undo it
  const hasPlayed = useRef(false) // the platform has actually played at least once
  const lastRecoveryAt = useRef(0)
  // The walk has already stepped past what the client played before it went
  // back (`wrapped`): a retry of the start must not step again.
  const wrapStepped = useRef(false)
  // The last answer that named a track: { ref, position, duration, playing, at }.
  // A device that vanished (204, no item) answers no questions about what it
  // played before it went; this is the evidence that stands in for it.
  const lastOnAir = useRef(null)
  // Every `play` we send is `pending` until the platform is seen playing.
  // Nothing is sent twice on the strength of a `play` that produced no
  // playback, and the walk never moves on one.
  const recovery = useRef({ pending: false, since: 0, tries: 0 })
  const adoptedRef = useRef(false) // did we already look for a running session?
  const justLoggedInRef = useRef(false)
  const loginErrorRef = useRef('')
  const volumeTimer = useRef(null)
  const volumeTouchedAt = useRef(0)
  const noticeTimer = useRef(null)

  const providers = providersRef.current
  const provider = useMemo(
    () => (providers ? providers.find((p) => p.id === providerId) || providers[0] : null),
    [providers, providerId]
  )

  /** A notice that goes away on its own, and never fights a newer one. */
  const flash = useCallback((text, ms = 7000) => {
    setNotice(text)
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    noticeTimer.current = setTimeout(() => {
      noticeTimer.current = null
      setNotice('')
    }, ms)
  }, [])

  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current)
    },
    []
  )

  /* --- boot: archive + providers + station ------------------------------- */

  useEffect(() => {
    let alive = true
    ;(async () => {
      // finish a pending OAuth redirect before anything reads the token
      const login = await completeLoginIfNeeded()
      justLoggedInRef.current = login.completed
      loginErrorRef.current = login.error
      if (!providersRef.current) providersRef.current = createProviders()
      try {
        const loaded = await loadArchive()
        if (!alive) return
        const saved = readSession()
        // The whole ruleset, not just the preset's id: a session saved only the
        // id, so every slider moved in the panel came back at its default on
        // the next visit.
        const rules =
          saved && saved.ruleset ? normalizeRuleset(saved.ruleset) : presetById(saved && saved.rulesetId)
        const askedTrack =
          new URLSearchParams(window.location.search).get('track') ||
          new URLSearchParams(window.location.search).get('seed')
        const seedNode =
          (askedTrack && loaded.index.node(askedTrack)) || randomSeed(loaded.index)
        const station = createStation({
          index: loaded.index,
          ruleset: rules,
          seedNode,
          lookahead: LOOKAHEAD,
        })
        if (!askedTrack && saved && saved.station) station.restore(saved.station)
        stationRef.current = station
        setArchive(loaded)
        setRulesetState(rules)
        setProviderId(preferredProviderId(providersRef.current, saved))
        setProviderPinned(!!(saved && saved.providerPinned))
        // A refused login outranks any other notice: it is the one failure the
        // user cannot diagnose alone. The usual cause is a deployment URL that
        // is not registered as a redirect URI in the Spotify app. A login that
        // failed for want of network is not that, and says so.
        if (loginErrorRef.current === 'network') {
          setNotice('could not reach Spotify to finish signing in — try again once you have signal')
        } else if (loginErrorRef.current) {
          setNotice(
            `Spotify refused the login (${loginErrorRef.current}) — this address must be registered ` +
              `as a redirect URI in the Spotify app settings`
          )
        } else {
          setNotice(loaded.notice || '')
          if (loaded.notice) setTimeout(() => alive && setNotice(''), 6000)
        }
        setPhase('ready')
      } catch (e) {
        if (!alive) return
        setError(e.message || 'could not load the archive')
        setPhase('error')
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  /* --- keep the view in step with the walk ------------------------------- */

  useEffect(() => {
    const st = stationRef.current
    if (!st) return
    return st.subscribe(rerender)
  }, [phase, rerender])

  /* --- provider lifecycle ----------------------------------------------- */

  useEffect(() => {
    if (!provider) return
    let alive = true
    // A player that cannot play part of the archive (YouTube has no video for
    // some tracks) narrows the walk itself, so the radio never lands on silence.
    const st = stationRef.current
    if (st) st.setPlayable(provider.playable ? (n) => provider.playable(n) : null)
    provider.init().then(() => {
      if (!alive) return
      if (provider.caps.has(CAPS.OUTPUTS) && provider.outputs) {
        setOutputs([...provider.outputs()])
        // The device list already carries its volume: show the real level
        // before the first poll instead of a made-up default.
        const cur = provider.currentOutput && provider.currentOutput()
        if (cur && cur.volume != null) setVolumeState(cur.volume)
      }
      rerender()
    })
    return () => {
      alive = false
      if (provider.teardown) provider.teardown()
      expectedRef.current = null
      orphanQueue(handedOver, queuedRefs, orphans)
    }
  }, [provider, rerender])

  /* --- persistence ------------------------------------------------------ */

  useEffect(() => {
    if (phase !== 'ready' || !stationRef.current) return
    const t = setTimeout(() => {
      writeSession({
        station: stationRef.current.serialize(),
        providerId,
        providerPinned,
        rulesetId: ruleset.id,
        ruleset,
      })
    }, 500)
    return () => clearTimeout(t)
  }, [phase, providerId, providerPinned, ruleset, snapshot.ref, snapshot.playing])

  /* --- what we know, and how sure we are -------------------------------- */

  const canQueue = !!(provider && provider.caps.has(CAPS.QUEUE))
  const station = stationRef.current

  const setLink = useCallback((next) => {
    if (linkRef.current === next) return
    linkRef.current = next
    setLinkState(next)
  }, [])

  /**
   * Record the outcome of one poll and keep the link state in step.
   * @returns {boolean} true when this answer ended an outage
   */
  const noteOutcome = useCallback(
    (stale) => {
      if (stale) {
        failStreak.current += 1
        setLink(
          browserOffline() || failStreak.current >= OFFLINE_AFTER
            ? 'offline'
            : failStreak.current >= DEGRADED_AFTER
              ? 'degraded'
              : 'online'
        )
        return false
      }
      const recovered = failStreak.current > 0
      failStreak.current = 0
      setLink('online')
      return recovered
    },
    [setLink]
  )

  /** The only writer of playback state: a stale answer never overwrites truth. */
  const applySnapshot = useCallback((raw) => {
    if (!raw) return snapRef.current
    if (!raw.stale) {
      lastGood.current = { snap: raw, at: Date.now() }
      snapRef.current = raw
      setSnapshot(raw)
      return raw
    }
    const held = holdOver(lastGood.current, raw.message || '')
    snapRef.current = held
    setSnapshot(held)
    return held
  }, [])

  /* --- the platform's queue --------------------------------------------- */

  /** Remember a user intent the network swallowed. Playback is never in here. */
  const remember = useCallback((intent) => {
    const box = outbox.current
    const i = box.findIndex((x) => x.type === intent.type)
    if (i >= 0) box.splice(i, 1) // only the latest volume / device matters
    box.push(intent)
    if (box.length > OUTBOX_MAX) box.splice(0, box.length - OUTBOX_MAX)
  }, [])

  const flushOutbox = useCallback(async () => {
    if (!provider || !outbox.current.length) return
    const pending = outbox.current
    outbox.current = []
    for (const intent of pending) {
      let r = null
      // eslint-disable-next-line no-await-in-loop
      if (intent.type === 'volume' && provider.setVolume) r = await provider.setVolume(intent.value)
      // eslint-disable-next-line no-await-in-loop
      else if (intent.type === 'transfer' && provider.selectOutput) r = await provider.selectOutput(intent.id)
      if (r && r.ok === false && r.kind === 'network') {
        remember(intent) // still nothing: keep it for the next recovery
        break
      }
    }
  }, [provider, remember])

  /**
   * How much of the walk the platform should be holding right now, in tracks —
   * derived from how long we may be unable to top it up again.
   *
   * The horizon is measured over the QUEUE ALONE, deliberately: what is playing
   * right now buys nothing, because when it ends we may be no more able to act
   * than we are now. Counting it made a nine-minute track look like ten minutes
   * of safety and left exactly one track queued behind it — after which Spotify
   * autoplays and the station is no longer ours. (Caught by
   * `scripts/net_tests.mjs` case 7, which is why it is written down here.)
   */
  const targetDepth = useCallback(() => {
    if (!station) return QUEUE_DEPTH.visible
    const hidden = typeof document !== 'undefined' && document.hidden
    const horizon = hidden
      ? HORIZON_MS.hidden
      : linkRef.current !== 'online'
        ? HORIZON_MS.degraded
        : 0
    if (horizon <= 0) return QUEUE_DEPTH.visible
    let covered = 0
    let n = 0
    for (const u of station.upNext(QUEUE_DEPTH.max)) {
      if (covered >= horizon) break
      covered += (u.node.duration_sec || FALLBACK_TRACK_MS / 1000) * 1000
      n += 1
    }
    return Math.max(QUEUE_DEPTH.visible + 1, Math.min(QUEUE_DEPTH.max, n))
  }, [station])

  /**
   * Replace our record of the platform's queue with what the platform says —
   * keeping only the refs we handed over ourselves, so Spotify's own autoplay
   * suggestions are never mistaken for the walk.
   */
  const reconcileQueue = useCallback(async () => {
    if (!provider || !provider.queuedRefs) return false
    const reported = await provider.queuedRefs()
    lastAuditAt.current = Date.now()
    if (!reported) return false // could not ask; keep what we had
    lastReported.current = reported
    const mine = handedOver.current
    queuedRefs.current = reported.filter((r) => mine.has(r))
    return true
  }, [provider])

  /**
   * Keep the platform's queue filled to the current depth. Each track is handed
   * over once; `queuedRefs` is our record of what the platform already holds,
   * in the order it will play.
   */
  const topUpQueue = useCallback(async () => {
    if (!canQueue || !provider || !station) return
    const depth = targetDepth()
    // Our record can be wrong in both directions after an outage. Re-check it
    // against the platform — but only when the link is worth spending on.
    if (
      linkRef.current === 'online' &&
      (Date.now() - lastAuditAt.current > QUEUE_AUDIT_MS || queuedRefs.current.length < depth)
    ) {
      await reconcileQueue()
    }
    for (const upcoming of station.upNext(depth)) {
      if (queuedRefs.current.length >= depth) break
      // eslint-disable-next-line no-await-in-loop
      const ref = await provider.resolve(upcoming.node)
      if (!ref || queuedRefs.current.includes(ref)) continue
      if (
        orphans.current.has(ref) &&
        Date.now() - lastAuditAt.current < SKIP_AUDIT_MS &&
        lastReported.current.includes(ref)
      ) {
        // Still on the platform from before the last start, and it is what the
        // walk wants now (a start that had to be sent twice queues the same
        // next track twice otherwise): take it back instead of adding a copy.
        orphans.current.delete(ref)
        queuedRefs.current.push(ref)
        handedOver.current.add(ref)
        continue
      }
      // eslint-disable-next-line no-await-in-loop
      const r = await provider.enqueue(upcoming.node)
      if (!r || r.ok) {
        queuedRefs.current.push(ref)
        handedOver.current.add(ref)
        orphans.current.delete(ref)
      } else {
        // No point piling up commands the platform is refusing — and no point
        // remembering them either: the next tick re-derives what is needed from
        // the walk, which is always more current than a stored intent.
        break
      }
    }
  }, [canQueue, provider, station, targetDepth, reconcileQueue])

  /**
   * The platform took our `play` and nothing came of it, twice — or refused it
   * outright. Stop, and say why: a radio that keeps sending commands into
   * silence is worse than one that asks to be started again.
   */
  const giveUp = useCallback(
    (why) => {
      recovery.current = { pending: false, since: 0, tries: 0 }
      setWantsPlay(false)
      setNotice(why)
    },
    []
  )

  /**
   * Start the walk's current track on the platform. `wake` asks the provider to
   * bring the device forward first (a transfer) — for a device that took the
   * last `play` and did nothing with it.
   */
  const startCurrent = useCallback(
    async ({ wake = false } = {}) => {
      if (!provider || !station || !station.current) return
      pausedByUs.current = false
      if (provider.playable && !provider.playable(station.current)) {
        // The walk was decided before this player was chosen, or the track was
        // picked by hand: move on to the first one it can play, and say so.
        if (!archive || !archive.index.nodes.some((n) => provider.playable(n))) {
          giveUp(`none of the archive can play on ${provider.label} yet — choose another player`)
          rerender()
          return failed('http', 'nothing playable')
        }
        const missing = station.current
        for (let i = 0; i < 50 && !provider.playable(station.current); i++) station.advance()
        flash(`“${missing.title}” is not on ${provider.label} — the walk moves on`)
      }
      const ref = await provider.resolve(station.current)
      expectedRef.current = ref
      // `play` replaces the platform's context, not its queue: whatever we had
      // queued is still there and will play next. It is no longer the walk's.
      // This line used to say "whatever we had queued is gone" and reset the
      // books, so the first track queued by the previous path played after the
      // new one and the walk FOLLOWED it, as if the listener had chosen it:
      // Alfa Mist, then Snoop Dogg — three links apart on the map.
      orphanQueue(handedOver, queuedRefs, orphans)
      const r = await provider.start(station.current, { wake })
      if (r && r.ok === false) {
        // Nothing of ours is playing, so there is nothing to queue behind. The
        // result goes back to the caller: a recovery needs to know the `play` it
        // sent was refused, and why.
        if (r.kind === 'network') flash(r.message)
        rerender()
        return r
      }
      // Accepted is not playing. The poll decides which, from here on.
      const rec = recovery.current
      recovery.current = { pending: true, since: Date.now(), tries: rec.pending ? rec.tries + 1 : 1 }
      await topUpQueue()
      rerender()
      return r || ok()
    },
    [provider, station, archive, topUpQueue, rerender, flash, giveUp]
  )

  /**
   * Playlist mode: the client ran out and went back to an earlier track of our
   * playlist (`wrapped`, see providers/provider.js). It played the walk's track
   * and the `ahead` tracks we had written after it, so the walk moves past all
   * of them and the next one starts. Taking the earlier track for the walk's
   * position is what left the radio paused on the first track of the session.
   *
   * It may count a track too many — written in the last seconds before the
   * network went, before the client had loaded it — and then the walk skips a
   * track nobody heard. The other way round would replay one everybody did.
   */
  const stepPastWrap = useCallback(
    (wrapped) => {
      if (!station || !wrapped) return
      lastRecoveryAt.current = Date.now()
      if (wrapStepped.current) return
      wrapStepped.current = true
      const steps = 1 + Math.min(wrapped.ahead || 0, station.upNext(RECONCILE_WINDOW).length)
      for (let i = 0; i < steps; i++) station.advance()
      setCover(null)
    },
    [station]
  )

  const pickUpAfterWrap = useCallback(
    async (wrapped, { auto = true } = {}) => {
      if (!station || !wrapped) return
      stepPastWrap(wrapped)
      if (auto) flash('Spotify ran out of the radio’s tracks while the connection was down — picking the walk back up')
      const r = await startCurrent()
      if (r && r.ok === false && r.kind !== 'network') {
        giveUp(`playback did not start: ${r.message} — press ▶ to try again`)
      }
    },
    [station, stepPastWrap, startCurrent, flash, giveUp]
  )

  // advance the walk without touching the platform (it already moved on)
  const commitTo = useCallback(
    (node, ref) => {
      expectedRef.current = ref
      // everything up to and including `ref` has left the platform's queue
      const i = queuedRefs.current.indexOf(ref)
      queuedRefs.current = i >= 0 ? queuedRefs.current.slice(i + 1) : []
      handedOver.current.delete(ref)
      // A track boundary is the moment our record of the platform's queue is
      // most likely to be fiction, and the cheapest moment to check it: one
      // request per track instead of one per poll. On a 20-second timer alone
      // the record could claim to hold a track the platform had already lost —
      // and since it never LOOKED short, no top-up was sent either.
      lastAuditAt.current = 0
      // Keep the record of what we gave the platform from growing for ever.
      if (handedOver.current.size > 64) handedOver.current = new Set(queuedRefs.current)
      setCover(null)
      rerender()
    },
    [rerender]
  )

  /* --- join a Spotify session that is already running -------------------- */

  // Depends on `link`: if the first attempt could not reach Spotify, this runs
  // again when the network comes back instead of spending its one chance. A
  // cold start in a lift used to lose the join, so the first play restarted
  // whatever was already on air.
  useEffect(() => {
    if (phase !== 'ready' || !provider || !station || !archive || adoptedRef.current) return
    if (!canQueue || !provider.status().authenticated) return
    let alive = true
    let retry = null
    ;(async () => {
      const snap = await provider.poll()
      if (!alive) return
      noteOutcome(!!(snap && snap.stale))
      if (snap && snap.stale) {
        // No answer. This is the one chance to join a session instead of
        // restarting it, so it is worth asking again: a cold start in a lift
        // used to lose the join for the whole session.
        if (adoptAttempt < 5) retry = setTimeout(() => setAdoptAttempt((n) => n + 1), 5000)
        return
      }
      adoptedRef.current = true
      applySnapshot(snap)
      if (!snap || !snap.ref) {
        // Nothing on air. Coming straight back from the login redirect, the
        // intent was unmistakably "play": Connect puts the audio on the device,
        // not in this tab, so no autoplay policy is in the way.
        if (justLoggedInRef.current) {
          justLoggedInRef.current = false
          setWantsPlay(true)
          await startCurrent()
        }
        return
      }
      // What is on air may be a relinked version of the walk's own track — the
      // id Spotify plays in this market, not the archive's. Learn the walk's
      // current and next tracks first, then read the ref in archive terms.
      let onAir = snap.ref
      if (provider.prime && provider.canonicalRef && station.current) {
        await provider.prime([station.current, ...station.upNext(2).map((u) => u.node)])
        if (!alive) return
        onAir = provider.canonicalRef(onAir)
      }
      // **Back on a session the client ran out of.** A phone kills the page in
      // the background; meanwhile Spotify played what it had of our playlist,
      // went back to its first track — the first of the session — and paused.
      // Joining THAT would re-anchor the walk on it, and ▶ would replay the
      // whole session. The walk restored from the last visit says where the
      // radio really is: step past what the client played through, and let ▶
      // carry on from there. No autoplay on a page load.
      if (
        !snap.playing &&
        (snap.position || 0) < RAN_OUT_POSITION_MS &&
        station.current &&
        provider.wrappedBehind &&
        provider.isOwnContext &&
        provider.isOwnContext(snap.context)
      ) {
        const wrapped = await provider.wrappedBehind(await provider.resolve(station.current), onAir)
        if (!alive) return
        if (wrapped) {
          if (provider.adopt) provider.adopt(onAir)
          // Not the walk's track: ▶ must start the walk, not resume this one.
          expectedRef.current = null
          hasPlayed.current = true
          stepPastWrap(wrapped)
          setNotice('Spotify ran out of the radio’s tracks while this page was away — press ▶ to carry on from the walk')
          rerender()
          return
        }
      }
      if (provider.adopt) provider.adopt(onAir)
      expectedRef.current = onAir
      if (snap.artwork) setCover(snap.artwork)
      const id = provider.trackIdFromRef ? provider.trackIdFromRef(onAir) : null
      const node = id ? archive.index.node(id) : null
      if (node) {
        if (!station.current || station.current.id !== node.id) station.jumpTo(node.id, 'device')
        flash(`picked up your Spotify session — walking on from “${node.title}”`)
      } else {
        flash('Spotify is playing something outside the archive — press ▶ to start the walk')
      }
      if (snap.playing) setWantsPlay(true) // the loop takes it from here
      rerender()
    })()
    return () => {
      alive = false
      if (retry) clearTimeout(retry)
    }
  }, [
    phase,
    provider,
    station,
    archive,
    canQueue,
    link,
    adoptAttempt,
    startCurrent,
    stepPastWrap,
    applySnapshot,
    noteOutcome,
    rerender,
    flash,
  ])

  /* --- the loop --------------------------------------------------------- */

  useEffect(() => {
    if (phase !== 'ready' || !provider || !station || !wantsPlay) return
    let alive = true
    let handle = null

    const intervalFor = () => {
      if (!canQueue) return POLL_MS.local
      if (recheckSoon.current) {
        recheckSoon.current = false
        return ORPHAN_RECHECK_MS
      }
      if (linkRef.current === 'offline') return POLL_MS.offline
      if (linkRef.current === 'degraded') return POLL_MS.degraded
      return POLL_MS.queue
    }

    const tick = async () => {
      if (!alive) return
      // One tick at a time — unless the one in flight has outlived every budget
      // it could have had, in which case it is abandoned rather than allowed to
      // hold the radio.
      if (busyRef.current && Date.now() - busySince.current < WATCHDOG_MS) return
      busyRef.current = true
      busySince.current = Date.now()
      try {
        const raw = await provider.poll()
        if (!alive) return
        const recovered = noteOutcome(!!(raw && raw.stale))
        const snap = applySnapshot(raw)
        if (snap.volume != null && Date.now() - volumeTouchedAt.current > VOLUME_HOLD_MS) {
          setVolumeState(snap.volume)
        }
        // Not the cover of a track the client went back to: it is not on air
        // for the radio, and it is what made the screen show the first track.
        if (raw && raw.artwork && !raw.wrapped) setCover(raw.artwork)
        if (raw && !raw.stale && !raw.wrapped) wrapStepped.current = false

        if (raw && raw.stale) {
          // Nothing new is known, and nothing is worth sending: the connection
          // that just swallowed a read will swallow a queue command too, and
          // spending its budget here delayed noticing the recovery by tens of
          // seconds (net_tests case 4). What protects the queue is depth taken
          // BEFORE the gap — targetDepth widens the moment the link degrades —
          // and a top-up the instant an answer comes back, below.
          return
        }

        // Repeat or shuffle is fatal to a walk, and neither is ours: they live
        // on the user's player and survive between sessions. With repeat on, the
        // context the station started from (the seed track's album) replays the
        // moment the queue runs out — a station that loops back on itself.
        if (
          canQueue &&
          provider.enforceModes &&
          ((snap.repeat && snap.repeat !== 'off') || snap.shuffle === true)
        ) {
          const r = await provider.enforceModes()
          // A device that refuses is the user's to fix, from the Spotify app.
          if (r && r.ok === false && r.kind !== 'network') flash(r.message, 12000)
        }

        // **The client ran out and went back** (playlist mode). It played all
        // it had loaded of our playlist while we could not append — a network
        // gone, a page asleep in a pocket — returned to the first track of the
        // session and paused there. Decided before anything else: a top-up
        // would write after a cursor the client has left, and the ran-out and
        // ref-change rules below read the platform's queue, which now holds the
        // whole session again and looks full. A pause the listener made here
        // stays a pause, and ▶ picks the walk up the same way.
        if (canQueue && snap.wrapped && !snap.playing && (snap.position || 0) < RAN_OUT_POSITION_MS) {
          if (recovered) await flushOutbox() // a device chosen during the outage first
          if (
            !pausedByUs.current &&
            !recovery.current.pending &&
            Date.now() - lastRecoveryAt.current > RECOVERY_COOLDOWN_MS
          ) {
            await pickUpAfterWrap(snap.wrapped)
          }
          return
        }

        if (recovered) {
          await flushOutbox()
          await reconcileQueue()
          await topUpQueue() // first thing after an outage: refill the platform
        }

        if (snap.playing) {
          hasPlayed.current = true
          pausedByUs.current = false // it is playing, whoever asked for it
          recovery.current = { pending: false, since: 0, tries: 0 } // whatever we sent, it took
        }

        if (canQueue) {
          const ref = snap.ref
          const seen = lastOnAir.current
          const inPlaylist = !!(provider.usesPlaylist && provider.usesPlaylist())

          // Picks the walk back up when everything we handed over has played:
          // advances past what played while we were blind and starts the next
          // track. False when the platform still holds something of ours, or
          // the evidence says this is not running out.
          const recoverRanOut = async () => {
            const behind = queuedRefs.current.length
            const asked = await reconcileQueue()
            if (!asked || queuedRefs.current.length !== 0) return false
            const aheadNodes = station.upNext(RECONCILE_WINDOW)
            const aheadRefs = await Promise.all(aheadNodes.map((u) => provider.resolve(u.node)))
            const steps = stepsRanOut({
              ref,
              seen,
              expected: expectedRef.current,
              aheadRefs,
              aheadNodes,
              behind,
            })
            if (steps < 0) return false
            for (let i = 0; i < steps; i++) station.advance()
            lastRecoveryAt.current = Date.now()
            flash(
              steps > 0
                ? 'the stream ran out — picking the walk back up'
                : 'Spotify stopped mid-track — starting it again'
            )
            const r = await startCurrent()
            if (r && r.ok === false && r.kind !== 'network') {
              giveUp(`playback did not start: ${r.message} — press ▶ to try again`)
            }
            return true
          }
          if (ref) {
            lastOnAir.current = {
              ref,
              position: snap.position || 0,
              duration: snap.duration || 0,
              playing: !!snap.playing,
              at: Date.now(),
            }
          }

          // **A `play` that was accepted and did nothing.** The Spotify desktop
          // left idle takes the command and sits there — pause glyph, no track,
          // "find something to play"; a device that has gone takes nothing at
          // all. Either way the screen used to show ▶ doing nothing, or a walk
          // moving on with nothing on air. Whatever we sent gets START_GRACE_MS
          // to be seen playing; then it is sent once more, this time bringing
          // the device forward first; then the radio stops and says so.
          const rec = recovery.current
          if (rec.pending && !snap.playing && Date.now() - rec.since > START_GRACE_MS) {
            const out = provider.currentOutput ? provider.currentOutput() : null
            const name = out ? out.name : 'the device'
            if (rec.tries >= RECOVERY_TRIES) {
              giveUp(
                `Spotify accepted the command but ${name} did not start playing — press play once in Spotify on that device, then ▶ here`
              )
              return
            }
            flash(`${name} did not start — trying once more`)
            const r = await startCurrent({ wake: true })
            if (r && r.ok === false && r.kind !== 'network') {
              giveUp(`playback did not start: ${r.message} — press ▶ to try again`)
            }
            return
          }

          // **The stream ran out.** Everything we handed over has played and the
          // platform has nothing left, so it stopped — at the end of the seed
          // track's album, or back on a track of ours behind the walk. (When
          // the album goes on instead, the ref-change branch below sees tracks
          // outside the archive and recovers the same way.)
          //
          // This has to be decided BEFORE the ref-change branch below, or the
          // walk follows the platform onto that old track and re-anchors there:
          // the station would silently start over.
          //
          // A stop at position ~0 with an empty platform queue is running out; a
          // stop anywhere else is somebody pressing pause, and pause is sacred.
          //
          // The same shape is also what a device that has GONE looks like — the
          // Spotify app suspended in a pocket answers 204, no item, position 0,
          // an empty queue — and a `play` into that produces no sound. So a
          // recovery happens once, and the `play` it sends is pending like any
          // other (above): the walk does not move again until the platform has
          // actually been seen playing.
          // Playlist mode, and the player is on something else entirely — an
          // album the listener started. Its end is theirs, not the radio's.
          const listenersOwn =
            inPlaylist && snap.context && provider.isOwnContext && !provider.isOwnContext(snap.context)
          if (
            !snap.playing &&
            !rec.pending &&
            !listenersOwn &&
            hasPlayed.current &&
            !pausedByUs.current &&
            (snap.position || 0) < RAN_OUT_POSITION_MS &&
            Date.now() - lastRecoveryAt.current > RECOVERY_COOLDOWN_MS &&
            provider.queuedRefs
          ) {
            if (await recoverRanOut()) return
          }

          if (ref && ref !== expectedRef.current) {
            // Which of our decided tracks is this? Coming back from a locked
            // screen or an outage it can be several steps ahead, so look along
            // the whole window and commit every step up to it — dropping them
            // on the floor would lose the history and the no-repeat memory.
            const ahead = station.upNext(RECONCILE_WINDOW)
            let hit = -1
            for (let i = 0; i < ahead.length; i++) {
              // eslint-disable-next-line no-await-in-loop
              if ((await provider.resolve(ahead[i].node)) === ref) {
                hit = i
                break
              }
            }
            if (hit >= 0) {
              heldOn.current = null
              for (let k = 0; k <= hit; k++) station.advance()
              commitTo(ahead[hit].node, ref)
            } else if (orphans.current.has(ref)) {
              // Queued by an earlier path, before a start the platform kept the
              // queue through: not the walk, and not the listener's choice
              // either. Skip it; the walk stays where it is, and the track
              // after it is ours. Paused on it, leave it to the listener.
              if (!snap.playing) return
              const r = await provider.skip()
              if (r && r.ok === false) {
                if (r.kind !== 'network') orphans.current.delete(ref)
                return
              }
              orphans.current.delete(ref)
              recheckSoon.current = true
              const id = provider.trackIdFromRef ? provider.trackIdFromRef(ref) : null
              const left = id && archive ? archive.index.node(id) : null
              flash(`skipped ${left ? `“${left.title}”, ` : 'a track '}left in Spotify’s queue by the previous path`)
              lastAuditAt.current = 0
              return
            } else if (inPlaylist && !(provider.isOwnTrack && provider.isOwnTrack(ref))) {
              // Playlist mode: Spotify is playing something the radio did not
              // write. In queue mode the walk followed it ("play something like
              // this"), but here the user's queue is theirs again: a track they
              // added plays, and then Spotify returns to the playlist — whose
              // next track is still the walk's. Following would re-plan the walk
              // around a one-off choice. Stand aside, say so once, and keep the
              // walk where it is.
              if (heldOn.current !== ref) {
                heldOn.current = ref
                flash(
                  listenersOwn
                    ? 'Spotify is playing your own choice — press ▶ to bring the radio back'
                    : 'playing a track from your queue — the radio carries on after it',
                  8000
                )
              }
              return
            } else {
              // something else is on air: follow it if we know the track
              const id = provider.trackIdFromRef ? provider.trackIdFromRef(ref) : null
              const node = id && archive ? archive.index.node(id) : null
              // Playlist mode only gets here for a track the radio wrote and the
              // walk has passed: the client reached the end of what it had
              // loaded and went back. That is running out, not a choice.
              if (node && !inPlaylist) {
                station.jumpTo(node.id, 'device')
                commitTo(node, ref)
                flash(`Spotify moved on by itself — the walk picked it up from “${node.title}”`)
              } else {
                // The station starts from the seed track's ALBUM (Spotify no
                // longer plays a bare track list), so a queue that ran dry
                // does not stop: the album goes on, with tracks the archive
                // does not have. With nothing of ours left on the platform
                // that is the stream running out, not somebody's choice.
                if (
                  hasPlayed.current &&
                  provider.queuedRefs &&
                  Date.now() - lastRecoveryAt.current > RECOVERY_COOLDOWN_MS &&
                  (await recoverRanOut())
                ) {
                  return
                }
                // Playlist mode: not yet (a cooldown, or an append still on its
                // way) — the next tick decides again. Nothing here is outside
                // the archive, and taking it as the new position would stop the
                // recovery from ever happening.
                if (inPlaylist) return
                setNotice('playing something outside the archive — the walk is paused here')
                expectedRef.current = ref
              }
            }
          } else if (ref) {
            await topUpQueue()
          }
        } else if (snap.endedRef && snap.endedRef === expectedRef.current) {
          if (snap.skipped) flash(snap.skipped)
          station.advance()
          await startCurrent()
        }
      } finally {
        busyRef.current = false
      }
    }

    // A self-scheduling timeout rather than an interval: the gap is decided
    // after each tick, from the state of the link, and a slow tick can never
    // overlap the next one.
    const loop = async () => {
      await tick()
      if (alive) handle = setTimeout(loop, intervalFor())
    }

    tickRef.current = tick
    loop()
    return () => {
      alive = false
      if (handle) clearTimeout(handle)
      if (tickRef.current === tick) tickRef.current = null
    }
  }, [
    phase,
    provider,
    station,
    wantsPlay,
    canQueue,
    archive,
    commitTo,
    startCurrent,
    pickUpAfterWrap,
    giveUp,
    topUpQueue,
    reconcileQueue,
    flushOutbox,
    applySnapshot,
    noteOutcome,
    flash,
  ])

  /* --- leaving, returning, and losing the network ------------------------ */

  // The one moment that decides whether a phone in a pocket keeps playing OUR
  // radio: fill the platform's queue on the way out, and re-sync the instant we
  // are back, without waiting for the next interval.
  useEffect(() => {
    if (phase !== 'ready' || !canQueue || !wantsPlay) return
    const onVisibility = () => {
      if (document.hidden) topUpQueue()
      else if (tickRef.current) tickRef.current()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [phase, canQueue, wantsPlay, topUpQueue])

  // The browser knows about the network before we do. `online` is only a hint —
  // it means "there is an interface", not "Spotify answers" — so it downgrades
  // to `degraded` and lets the next poll prove it.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onOnline = () => {
      failStreak.current = 0
      setLink('degraded')
      if (tickRef.current) tickRef.current()
      flushOutbox()
    }
    const onOffline = () => setLink('offline')
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [setLink, flushOutbox])

  /* --- cover art -------------------------------------------------------- */

  const currentId = station && station.current ? station.current.id : null

  useEffect(() => {
    if (!provider || !station || !currentId) return
    let alive = true
    setCover(null)
    provider.artwork(station.current).then((c) => {
      if (alive && c) setCover(c)
    })
    // warm the covers of what the walk has already decided
    prefetchCovers(
      station.upNext(2).map((u) => u.node.id),
      { authenticated: isLoggedIn() && provider.id === 'spotify-connect' }
    )
    return () => {
      alive = false
    }
  }, [provider, station, currentId])

  /* --- actions ---------------------------------------------------------- */

  /**
   * Play. Never from a state we know to be stale: a `play` sent on a guess
   * restarts a track that never stopped, which is exactly what the amber
   * "Failed to fetch" screen invited the user to do.
   */
  const play = useCallback(async () => {
    setWantsPlay(true)
    setNotice('') // a stopped radio explained itself; the user has answered
    recovery.current = { pending: false, since: 0, tries: 0 }
    if (!provider || !station) return
    let snap = snapRef.current
    if (snap && snap.stale && tickRef.current) {
      await tickRef.current() // ask once, now
      snap = snapRef.current
    }
    if (snap && snap.stale) {
      flash('no answer from Spotify yet — the radio will pick up as soon as the network is back')
      return
    }
    pausedByUs.current = false
    if (snap && snap.wrapped) {
      // The client went back to an earlier track: resuming would replay the
      // session from there. Carry on from the walk instead.
      await pickUpAfterWrap(snap.wrapped, { auto: false })
      return
    }
    const onAir = !!(snap && snap.ref && snap.ref === expectedRef.current)
    if (onAir && snap.playing) return // already playing: nothing to restart
    if (onAir) {
      await provider.resume()
      // A resume is a `play` too: pending until the platform is seen playing.
      recovery.current = { pending: true, since: Date.now(), tries: 1 }
    } else {
      await startCurrent()
    }
  }, [provider, station, startCurrent, pickUpAfterWrap, flash])

  const pause = useCallback(async () => {
    pausedByUs.current = true
    if (provider) await provider.pause()
    const next = { ...snapRef.current, playing: false }
    snapRef.current = next
    if (lastGood.current) lastGood.current = { snap: next, at: Date.now() }
    setSnapshot(next)
  }, [provider])

  const toggle = useCallback(() => {
    if (snapRef.current.playing) pause()
    else play()
  }, [pause, play])

  /** Next track. On a queue platform the queued track is already there. */
  /**
   * Next track. On a queue platform the track is already on the device, so the
   * skip is the platform's own `next` — but only while we know the platform is
   * actually holding something of ours. `next` on an exhausted queue falls back
   * to the context, and the context is one track: the first of the session.
   */
  const next = useCallback(async () => {
    if (!provider || !station) return
    setWantsPlay(true)
    const snap = snapRef.current
    if (snap && snap.wrapped && !snap.stale) {
      // The client went back to an earlier track: its `next` would be the
      // session's second track. The walk's next is after what it played.
      pausedByUs.current = false
      await pickUpAfterWrap(snap.wrapped, { auto: false })
      return
    }
    // Our record of the queue is only as fresh as the last audit, and between
    // audits the platform can have emptied it under us — another session's
    // play, a device that dropped the queue. One read is cheap next to what a
    // wrong answer costs here, so ask before skipping, whenever the link is
    // worth spending on and the record is not already a moment old.
    if (
      canQueue &&
      provider.skip &&
      linkRef.current === 'online' &&
      Date.now() - lastAuditAt.current > SKIP_AUDIT_MS
    ) {
      await reconcileQueue()
    }
    if (canQueue && provider.skip && queuedRefs.current.length > 0) {
      const r = await provider.skip()
      if (!r || r.ok !== false) {
        station.noteSkip(false) // the platform plays what we already queued
        // Keep our own books NOW rather than waiting for the poll: a second skip
        // two seconds later would otherwise find a queue we think is full and a
        // platform that has already emptied it. Same bookkeeping as commitTo.
        const started = queuedRefs.current.shift()
        if (started) {
          station.advance()
          expectedRef.current = started
          handedOver.current.delete(started)
          lastAuditAt.current = 0
          setCover(null)
        }
        await topUpQueue() // and refill, so the next skip has somewhere to go
        rerender()
        return
      }
      // A skip that never arrived says nothing about what is playing. Falling
      // through here would send a `play` and restart the current track.
      if (r.kind === 'network') {
        flash('could not reach Spotify to skip — try again in a moment')
        return
      }
    }
    // Nothing of ours on the platform: `next` would land in the context, so the
    // walk moves on and we start the track ourselves. The user asked for it, so
    // a real `play` is the honest command here.
    station.skip()
    await startCurrent()
  }, [provider, station, canQueue, startCurrent, pickUpAfterWrap, topUpQueue, reconcileQueue, rerender, flash])

  const jumpTo = useCallback(
    async (id) => {
      if (!station) return
      setWantsPlay(true)
      station.jumpTo(id)
      await startCurrent()
    },
    [station, startCurrent]
  )

  /**
   * Start the walk again from `node`, or from a random well-connected track
   * (`{ genre }` keeps it in one corner of the map). Only from what the current
   * player can play, when it is chosen for us. Each start gets a fresh RNG seed:
   * keyed on the track alone, starting from the same song twice replayed the
   * same walk note for note.
   */
  const reseed = useCallback(
    async (node, { genre = null } = {}) => {
      if (!station || !archive) return
      const ok = provider && provider.playable ? (n) => provider.playable(n) : null
      const from = node || randomSeed(archive.index, Math.random, { ok, genre })
      station.reseed(from, `${from.id}:${Date.now().toString(36)}`)
      setWantsPlay(true)
      await startCurrent()
    },
    [station, archive, provider, startCurrent]
  )

  /**
   * Connect Spotify from anywhere, whatever provider is on air. YouTube has no
   * Spotify login of its own, so asking the *current* provider to log in would
   * be a dead end: this reaches into the registry for the one that has.
   */
  const connectSpotify = useCallback(() => {
    const list = providersRef.current || []
    const full = list.find((p) => p.caps.has(CAPS.FULL) && p.authenticate)
    if (full) full.authenticate()
  }, [])

  const setRuleset = useCallback(
    (next) => {
      const rules = typeof next === 'string' ? presetById(next) : next
      setRulesetState(rules)
      // A queue platform already holds a few tracks decided by the old rules,
      // and Spotify has no way to take them back — the API only appends. So they
      // play, the walk KEEPS them as its own next steps, and re-decides from
      // there: a track of lag, no interruption, and no caption claiming the
      // player went off by itself. Clearing the queue would mean restarting
      // playback.
      if (station) station.setRuleset(rules, canQueue ? queuedRefs.current.length : 0)
      rerender()
    },
    [station, canQueue, rerender]
  )

  const seek = useCallback(
    async (ms) => {
      if (provider && provider.caps.has(CAPS.SEEK)) await provider.seek(ms)
    },
    [provider]
  )

  /** Volume: instant on the slider, debounced on the wire, honest on refusal. */
  const setVolume = useCallback(
    (percent) => {
      const v = Math.max(0, Math.min(100, Math.round(percent)))
      setVolumeState(v)
      volumeTouchedAt.current = Date.now()
      if (!provider || !provider.caps.has(CAPS.VOLUME) || !provider.setVolume) return
      if (volumeTimer.current) clearTimeout(volumeTimer.current)
      volumeTimer.current = setTimeout(async () => {
        volumeTimer.current = null
        const r = await provider.setVolume(v)
        if (!r || r.ok !== false) return
        // A refusal used to be invisible: the slider sprang back to the old
        // value at the next poll and the reason lived in a `title` tooltip that
        // a phone never shows. Now it says so, and the control steps aside —
        // but only for a real refusal. A lost request is kept and replayed.
        if (r.kind === 'network') {
          remember({ type: 'volume', value: v })
          flash('the volume will be set as soon as the network is back')
          return
        }
        const why = r.message || 'this device does not accept remote volume'
        setVolumeNote(why) // sticks: the control stays stood down
        flash(why)
      }, VOLUME_DEBOUNCE_MS)
    },
    [provider, remember, flash]
  )

  /* --- outputs (where the audio comes out) ------------------------------ */

  const refreshOutputs = useCallback(async () => {
    if (!provider || !provider.caps.has(CAPS.OUTPUTS) || !provider.listOutputs) return []
    const list = await provider.listOutputs()
    setOutputs([...(list || [])])
    rerender()
    return list
  }, [provider, rerender])

  const selectOutput = useCallback(
    async (id) => {
      if (!provider || !provider.selectOutput) return
      const r = await provider.selectOutput(id)
      if (r && r.ok === false && r.kind === 'network') {
        remember({ type: 'transfer', id })
        flash('the stream will move to that device as soon as the network is back')
      }
      setVolumeNote('')
      await refreshOutputs()
      // Moving the stream keeps it playing: make sure the loop is watching.
      setWantsPlay(true)
    },
    [provider, refreshOutputs, remember, flash]
  )

  const switchProvider = useCallback(
    (id) => {
      if (!id || id === providerId) return
      // Never leave two players running: silence the one we are leaving.
      if (provider && provider.pause) provider.pause()
      setProviderId(id)
      setProviderPinned(true) // an explicit choice, remembered as such
      adoptedRef.current = false // the new provider may have a live session too
      expectedRef.current = null
      orphanQueue(handedOver, queuedRefs, orphans)
      outbox.current = []
      lastGood.current = null
      failStreak.current = 0
      setLink('online')
      setOutputs([])
      setVolumeState(null)
      setVolumeNote('')
      snapRef.current = { playing: false, position: 0, duration: 0 }
      setSnapshot(snapRef.current)
    },
    [provider, providerId, setLink]
  )

  const status = provider ? provider.status() : { available: false, authenticated: false, message: '' }

  // Is there a full-track player waiting behind a login?
  const canConnect = !!(providers || []).some(
    (p) => p.caps.has(CAPS.FULL) && p.authenticate && !p.status().authenticated
  )

  // Why the volume is dead, said out loud when the user reaches for it — the
  // only channel that works on a touch screen, where there is no tooltip.
  const explainVolume = useCallback(() => {
    const out = provider && provider.currentOutput ? provider.currentOutput() : null
    const isPhone = out && (out.type === 'Smartphone' || out.type === 'Tablet')
    const why =
      volumeNote ||
      (isPhone
        ? `${out.name} sets its own volume — use the buttons on the device`
        : 'this player has no volume control')
    flash(why)
  }, [volumeNote, provider, flash])

  // A dropped connection does not get the amber line: it is a state of the
  // link, shown on the device pill, and it says so in words only when the user
  // reaches for a control that cannot work right now.
  const ambient = status.messageKind === 'network' ? '' : status.message

  return {
    phase,
    error,
    archive,
    notice: notice || ambient,

    provider,
    providers: providers || [],
    providerId: provider ? provider.id : null,
    // The player was a decision (picked in the panel, or `?player=` in the
    // URL), not the default the radio fell back to.
    providerChosen:
      providerPinned ||
      (typeof window !== 'undefined' && !!new URLSearchParams(window.location.search).get('player')),
    switchProvider,
    authenticate: () => provider && provider.authenticate && provider.authenticate(),
    connectSpotify,
    canConnect,
    explainVolume,
    signOut: () => {
      if (provider && provider.signOut) provider.signOut()
      setOutputs([])
      rerender()
    },
    status,

    ruleset,
    setRuleset,

    current: station ? station.current : null,
    why: station ? station.currentWhy : null,
    upNext: station ? station.upNext(2) : [],
    history: station ? station.history(12) : [],
    trail: station ? station.trail() : [],
    position: station ? station.position : 0,
    cover,
    playing: snapshot.playing,
    progress: { position: snapshot.position || 0, duration: snapshot.duration || 0 },
    started: wantsPlay,

    // what we currently believe about the connection: 'online' | 'degraded' |
    // 'offline'. The UI shows it as a state of the device pill, not as an
    // error — a dropped request is not a failure of the radio.
    link,
    stale: !!snapshot.stale,

    // the platform's own playback modes, which a walk needs off
    repeat: snapshot.repeat || null,
    shuffle: snapshot.shuffle === true,

    // volume
    volume,
    canSetVolume:
      !!(provider && provider.caps.has(CAPS.VOLUME)) &&
      snapshot.volumeAvailable !== false &&
      !volumeNote,
    volumeNote,
    setVolume,

    // outputs
    outputs,
    currentOutput: provider && provider.currentOutput ? provider.currentOutput() : null,
    // A handset sets its own volume: Spotify refuses the remote command, and the
    // hardware buttons are the real control. The UI uses this to decide whether
    // a volume slider is worth offering on a touch screen at all.
    outputIsHandset: (() => {
      const o = provider && provider.currentOutput ? provider.currentOutput() : null
      return !!(o && (o.type === 'Smartphone' || o.type === 'Tablet'))
    })(),
    canChooseOutput: !!(provider && provider.caps.has(CAPS.OUTPUTS) && status.authenticated),
    refreshOutputs,
    selectOutput,

    play,
    pause,
    toggle,
    next,
    jumpTo,
    reseed,
    seek,
  }
}
