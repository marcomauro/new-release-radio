#!/usr/bin/env node
/* ----------------------------------------------------------------------------
   net_tests.mjs — what the radio does when the network comes and goes.

   The bug this suite exists for could not be reproduced by reading: a dropped
   request used to be reported as "nothing is playing", which put a ▶ on screen
   while Spotify was playing and made the next tap restart the track. None of
   that is visible without a network that fails on demand — and a real flaky
   connection is not a test.

   So Spotify is stubbed at the network boundary (Playwright routing, so the
   page's own fetch is what fails) and the stub keeps real state: a device, a
   current track, an actual queue. Every assertion is about what the app SENT to
   the device or what the screen SAYS — never about pixels, and never about a
   promise we made in a comment.

     node scripts/net_tests.mjs                # all cases
     node scripts/net_tests.mjs --only 3,4     # a subset
     node scripts/net_tests.mjs --headed       # watch it happen

   Needs a Chromium that Playwright can drive; it is a development tool and does
   not run in the deploy workflow (see docs/ARCHITECTURE.md, "Verification").
   -------------------------------------------------------------------------- */

import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { routeYouTube } from './yt_stub.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const BASE = '/new-release-radio/'
const PORT = 5178
const ORIGIN = `http://localhost:${PORT}`

const args = process.argv.slice(2)
const only = (() => {
  const i = args.indexOf('--only')
  return i >= 0 && args[i + 1] ? args[i + 1].split(',').map((s) => s.trim()) : null
})()
const headed = args.includes('--headed')

const graph = JSON.parse(readFileSync(resolve(root, 'public', 'graph.json'), 'utf8'))
const nodeById = new Map(graph.nodes.map((n) => [n.id, n]))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* --- the world the stub keeps -------------------------------------------- */

const DEVICE = {
  id: 'dev-phone-1',
  is_active: true,
  is_private_session: false,
  is_restricted: false,
  name: 'S25 FE di Marco',
  type: 'Smartphone',
  volume_percent: 62,
  supports_volume: true,
}

function makeWorld(startId) {
  return {
    // 'ok' | 'fail' (nothing arrives) | 'fail-reads' (only reads fail) | 'hang'
    mode: 'ok',
    playing: true,
    current: startId,
    position: 12000,
    queue: [], // track ids Spotify holds, in order
    // The CONTEXT: what the starting `play` established. A real player falls
    // back to it when the queue runs out — modelled here as the first track of
    // the session alone (its album, in the real radio), so that fallback
    // replays it. This is the model
    // the earlier stub was missing, and the reason it could not reproduce
    // "playback went back to the first track".
    context: [startId],
    // The user's own player modes. They live on the account, survive between
    // sessions, and the radio does not own them.
    repeat: 'off', // 'off' | 'track' | 'context'
    shuffle: false,
    // A device that refuses to change them (some do), so the app has to say so.
    refuseModes: false,
    volume: DEVICE.volume_percent,
    // The device has GONE — the Spotify app suspended in a pocket, a speaker
    // switched off. Spotify answers 204 to "what is playing", lists no device,
    // and refuses every command with 404. From the outside this looks exactly
    // like a stream that ran out: not playing, position 0, nothing queued.
    gone: false,
    // The device is there and accepts every command, and nothing comes of it:
    // `play` is 204, the track is loaded, and `is_playing` never turns true.
    deaf: false,
    // The device is idle: it takes a `play` addressed to it and loads the track
    // without playing — until a transfer brings it forward. The Spotify desktop
    // left open with nothing on does exactly this.
    asleep: false,
    tokenMode: 'ok', // 'ok' | 'fail' | 'invalid_grant'
    // Track relinking: in the listener's market the catalogue plays ANOTHER id
    // for the same song (a reissue, a regional release). Spotify plays that id
    // whatever was asked for, and reports it — not the one the archive has.
    // On a real account about half the archive plays relinked.
    relink: false,
    // Playlist mode. `playlists` is Spotify's own copy of each playlist; `ctx`
    // is the CLIENT's copy of the one it plays, taken at the `play` — which is
    // what the field tests showed: appends reach it late (2–23 s) or, here with
    // `dropAppends`, never, and removals never do. When the client reaches the
    // end of its copy it goes back to the first item, paused.
    playlists: new Map(), // id -> { name, description, items: [ids] }
    ctx: null, // { playlistId, items: [ids], index }
    dropAppends: false,
    // A real append takes a few hundred ms: long enough for two of them to
    // overlap, which is how "Mag Sway" went into the playlist twice.
    appendDelayMs: 0,
    seen: [], // every request the stub was asked for, fulfilled or not
    calls: [], // every request it actually answered: `${method} ${path}`
  }
}

/**
 * A track ends: what the player plays next. The user's queue first, then the
 * context — the client's copy of the playlist, or the album / one-track context
 * of queue mode.
 */
function finishTrack(world) {
  const nextId = world.queue.shift()
  if (nextId) {
    world.current = nextId
    world.position = 0
    world.playing = !world.deaf
    return
  }
  if (world.ctx) {
    const c = world.ctx
    if (c.index + 1 < c.items.length) {
      c.index += 1
      world.current = c.items[c.index]
      world.position = 0
      world.playing = !world.deaf
    } else {
      // The end of what the client loaded: back to the first item, paused.
      c.index = 0
      world.current = c.items[0]
      world.position = 0
      world.playing = false
    }
    return
  }
  afterQueue(world)
}

/** What a real player does when the appended queue is exhausted. */
function afterQueue(world) {
  if (world.repeat === 'track') return // the same track again
  if (world.contextUri && world.repeat === 'off') {
    // Started from an album (the radio does, see api.playContext): the album
    // goes on, with a track the archive does not have.
    world.current = `albumnext${world.context[0]}`.slice(0, 22)
    world.position = 0
    world.playing = !world.deaf
    return
  }
  if (world.repeat === 'context' || world.repeat === 'off') {
    // Repeat off ends playback; repeat on context replays it. Both are worth
    // modelling, and with a one-track context they look the same from here.
    world.current = world.context[0]
    world.position = 0
    world.playing = world.repeat === 'context'
  }
}

// The id a relinked catalogue plays for an archive id, and back.
const relinked = (id) => `R${id.slice(1)}`
const marketId = (world, id) => (world.relink && nodeById.has(id) ? relinked(id) : id)
const byTail = new Map(graph.nodes.map((n) => [n.id.slice(1), n.id]))
const archiveIdOf = (id) => (id && id.startsWith('R') && byTail.get(id.slice(1))) || id

const item = (id) => {
  const n = nodeById.get(id) || nodeById.get(archiveIdOf(id))
  return {
    id,
    name: (n && n.title) || `Something else (${id.slice(0, 6)})`,
    duration_ms: Math.round(((n && n.duration_sec) || 210) * 1000),
    uri: `spotify:track:${id}`,
    artists: [{ name: (n && n.artist) || 'unknown' }],
    album: { uri: `spotify:album:of-${id}`, images: [{ url: `${ORIGIN}${BASE}favicon.svg`, width: 640, height: 640 }] },
  }
}

const idFromUri = (uri) => (uri || '').replace('spotify:track:', '')

/** Answer one Spotify Web API request against the world. */
const NO_DEVICE = {
  status: 404,
  json: { error: { status: 404, message: 'Device not found', reason: 'NO_ACTIVE_DEVICE' } },
}

function answer(world, method, path, search, body) {
  const p = path.replace('/v1', '')
  if (world.gone) {
    if (method === 'GET' && p === '/me/player') return { status: 204 }
    if (method === 'GET' && p === '/me/player/devices') return { json: { devices: [] } }
    if (method === 'GET' && p === '/me/player/queue') return { json: { currently_playing: null, queue: [] } }
    if (p.startsWith('/me/player')) return NO_DEVICE
  }
  if (method === 'GET' && p === '/me/player') {
    if (!world.current) return { status: 204 }
    return {
      json: {
        device: { ...DEVICE, is_active: !world.asleep, volume_percent: world.volume },
        is_playing: world.playing,
        progress_ms: world.position,
        repeat_state: world.repeat,
        shuffle_state: world.shuffle,
        item: item(world.current),
        context: world.contextUri ? { uri: world.contextUri } : null,
      },
    }
  }
  if (method === 'GET' && p === '/me/player/devices') {
    return { json: { devices: [{ ...DEVICE, is_active: !!world.current && !world.asleep, volume_percent: world.volume }] } }
  }
  if (method === 'GET' && p === '/me/player/queue') {
    return {
      json: {
        currently_playing: world.current ? item(world.current) : null,
        // The user's queue, then what the context will play: on a playlist,
        // the rest of the client's copy.
        queue: [...world.queue, ...(world.ctx ? world.ctx.items.slice(world.ctx.index + 1) : [])].map(item),
      },
    }
  }
  if (method === 'PUT' && p === '/me/player/play') {
    const uris = body && body.uris
    const context = body && body.context_uri
    // A bare `uris` list is what Spotify stopped honouring (October 2026): 204,
    // then the client sits with nothing loaded. Modelled as such, so a return
    // to it fails the suite instead of passing it.
    if (uris && uris.length) {
      world.current = null
      world.playing = false
      world.queue = []
      return { status: 204 }
    }
    // A resume with nothing loaded has nothing to resume.
    if (!context && !world.current) return NO_DEVICE
    if (context && context.startsWith('spotify:playlist:')) {
      // Playlist mode: the client loads ITS copy of the playlist now.
      const pl = world.playlists.get(context.slice('spotify:playlist:'.length))
      if (!pl) return { status: 404, json: { error: { status: 404, message: 'Context not found' } } }
      const items = [...pl.items]
      const want = body.offset && body.offset.uri ? idFromUri(body.offset.uri) : null
      const index = want ? items.indexOf(want) : (body.offset && body.offset.position) || 0
      if (index < 0 || !items.length) return { status: 400, json: { error: { status: 400, message: 'offset not in context' } } }
      world.ctx = { playlistId: pl.id, items, index }
      world.current = items[index]
      world.position = 0
      world.context = [world.current]
      world.contextUri = context
    } else if (context) {
      // A real `play` replaces the context: this is the restart we must never
      // see happen from a stale state. It does NOT empty the queue: Spotify
      // keeps what was queued and plays it next, and has no endpoint that
      // removes it. The stub used to clear it here, which is why nothing
      // could see the bug of case 25.
      world.current = marketId(world, idFromUri(body.offset && body.offset.uri))
      world.position = 0
      world.context = [world.current]
      world.contextUri = context
      world.ctx = null
    }
    world.playing = !world.deaf && !world.asleep
    return { status: 204 }
  }
  if (method === 'PUT' && p === '/me/player/pause') {
    world.playing = false
    return { status: 204 }
  }
  if (method === 'POST' && p === '/me/player/queue') {
    const uri = search.get('uri')
    if (uri) world.queue.push(marketId(world, idFromUri(uri)))
    return { status: 204 }
  }
  if (method === 'POST' && p === '/me/player/next') {
    finishTrack(world)
    return { status: 204 }
  }
  /* --- playlists (playlist mode) ------------------------------------------ */
  if (method === 'POST' && p === '/me/playlists') {
    const id = `stubpl${world.playlists.size + 1}`
    world.playlists.set(id, { id, name: body.name, description: body.description || '', items: [] })
    return { status: 201, json: { id, name: body.name, description: body.description || '' } }
  }
  if (method === 'GET' && p === '/me/playlists') {
    return { json: { items: [...world.playlists.values()].map(({ id, name, description }) => ({ id, name, description })), next: null } }
  }
  const plMatch = p.match(/^\/playlists\/([^/]+)(\/items)?$/)
  if (plMatch) {
    const pl = world.playlists.get(decodeURIComponent(plMatch[1]))
    if (!pl) return { status: 404, json: { error: { status: 404, message: 'Not found' } } }
    const uris = (body && body.uris) || []
    if (!plMatch[2] && method === 'GET') return { json: { id: pl.id, name: pl.name, description: pl.description, snapshot_id: `s${pl.items.length}` } }
    if (method === 'GET') return { json: { items: pl.items.map((id) => ({ item: { uri: `spotify:track:${id}` } })), next: null, total: pl.items.length } }
    // The playlist's details (`public`, name, description), not its items.
    if (!plMatch[2] && method === 'PUT') return { status: 200, json: null }
    if (method === 'PUT') {
      pl.items = uris.map(idFromUri)
      return { json: { snapshot_id: `s${pl.items.length}` } }
    }
    if (method === 'POST') {
      const ids = uris.map(idFromUri)
      pl.items.push(...ids)
      // The client playing it may or may not see the append.
      if (world.ctx && world.ctx.playlistId === pl.id && !world.dropAppends) world.ctx.items.push(...ids)
      return { status: 201, json: { snapshot_id: `s${pl.items.length}` } }
    }
  }
  if (method === 'PUT' && p === '/me/player/repeat') {
    if (world.refuseModes) return { status: 403, json: { error: { status: 403, message: 'Player command failed: Restriction violated', reason: 'UNKNOWN' } } }
    world.repeat = search.get('state')
    return { status: 204 }
  }
  if (method === 'PUT' && p === '/me/player/shuffle') {
    if (world.refuseModes) return { status: 403, json: { error: { status: 403, message: 'Player command failed: Restriction violated', reason: 'UNKNOWN' } } }
    world.shuffle = search.get('state') === 'true'
    return { status: 204 }
  }
  if (method === 'PUT' && p === '/me/player/volume') {
    world.volume = Number(search.get('volume_percent'))
    return { status: 204 }
  }
  if (method === 'PUT' && p === '/me/player') {
    // A transfer brings the device forward: an idle one wakes up, and what it
    // had loaded starts if asked to (`play: true`) — or on the next `play`.
    world.asleep = false
    if (body && body.play && world.current && !world.deaf) world.playing = true
    return { status: 204 }
  }
  if (method === 'PUT' && p === '/me/player/seek') {
    world.position = Number(search.get('position_ms')) || 0
    return { status: 204 }
  }
  if (method === 'GET' && p.startsWith('/tracks/')) {
    // `market=from_token` is how the app asks which version plays here.
    const asked = decodeURIComponent(p.slice('/tracks/'.length))
    const here = search.get('market') ? marketId(world, asked) : asked
    return { json: { ...item(here), ...(here !== asked ? { linked_from: { id: asked, uri: `spotify:track:${asked}` } } : {}) } }
  }
  if (method === 'GET' && p.startsWith('/tracks')) {
    const ids = (search.get('ids') || '').split(',').filter(Boolean)
    return { json: { tracks: ids.map(item) } }
  }
  return { status: 404, json: { error: { status: 404, message: 'stub has no route' } } }
}

/* --- wiring the stub into the page --------------------------------------- */

async function install(page, world) {
  // The archive: served locally so the test never depends on the live Atlas.
  await page.route('**://marcomauro.github.io/**', (route) =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify(graph) })
  )
  // Covers are not what is under test.
  await page.route('**://open.spotify.com/**', (route) =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({ thumbnail_url: '' }) })
  )

  await page.route('**://accounts.spotify.com/api/token', async (route) => {
    world.seen.push('POST /api/token')
    if (world.tokenMode === 'fail') return route.abort('connectionfailed')
    if (world.tokenMode === 'invalid_grant') {
      return route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'invalid_grant' }),
      })
    }
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        access_token: `tok-${Date.now()}`,
        refresh_token: 'refresh-1',
        expires_in: 3600,
        scope: '',
      }),
    })
  })

  await page.route('**://api.spotify.com/**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const method = req.method()
    const isRead = method === 'GET'
    world.seen.push(`${method} ${url.pathname}`)

    if (world.mode === 'hang') {
      // A stalled mobile connection does not fail, it stops answering. The
      // request stays open long past the app's own deadline, which is what must
      // abort it — the late abort here only tidies up.
      await sleep(30000)
      try {
        await route.abort('timedout')
      } catch (e) {
        /* the page moved on, as it should have */
      }
      return
    }
    if (world.mode === 'fail' || (world.mode === 'fail-reads' && isRead)) {
      return route.abort('connectionfailed')
    }

    let body = null
    try {
      body = req.postData() ? JSON.parse(req.postData()) : null
    } catch (e) {
      /* not JSON */
    }
    if (world.appendDelayMs && method === 'POST' && /\/playlists\/[^/]+\/items$/.test(url.pathname)) {
      await sleep(world.appendDelayMs)
    }
    const out = answer(world, method, url.pathname, url.searchParams, body)
    // A restart and a resume are the same endpoint; only the body tells them
    // apart, and only one of them is the bug.
    let label = `${method} ${url.pathname.replace('/v1', '')}`
    if (label === 'PUT /me/player/play' && body && (body.uris || body.context_uri)) {
      label += ' [restart]'
      if (body.context_uri && body.context_uri.startsWith('spotify:playlist:')) label += ' [playlist]'
    }
    world.calls.push(label)
    if (out.status === 204) return route.fulfill({ status: 204, body: '' })
    return route.fulfill({
      status: out.status || 200,
      contentType: 'application/json',
      body: JSON.stringify(out.json || null),
    })
  })
}

/** A logged-in browser: tokens in place before any script runs. */
const PLAYLIST_SCOPE = 'user-modify-playback-state user-read-playback-state user-read-currently-playing playlist-modify-private playlist-read-private'
const seedTokens = (expired = false, scope = '') => `
  localStorage.setItem('nrr_sp_tokens', JSON.stringify({
    access_token: 'tok-seed',
    refresh_token: 'refresh-1',
    expires_at: ${expired ? 'Date.now() - 1000' : 'Date.now() + 3600000'},
    scope: ${JSON.stringify(scope)}
  }))
  localStorage.removeItem('nrr_sp_station_playlist')
  localStorage.removeItem('nrr_session_v1')
`

/* --- reading the screen -------------------------------------------------- */

const ui = {
  title: (p) => p.locator('.meta .title').innerText(),
  why: (p) => p.locator('.meta .why').innerText(),
  step: async (p) => {
    const t = await p.locator('.footer .label').last().innerText()
    return Number(t.replace('#', '').trim())
  },
  clock: (p) => p.locator('.bar span').first().innerText(),
  notice: async (p) => ((await p.locator('.notice').count()) ? p.locator('.notice').innerText() : ''),
  paused: async (p) => (await p.locator('.ctl.main[title="Play"]').count()) > 0,
  linkDot: async (p) => (await p.locator('.chip.out .link-dot').count()) > 0,
  hasOutputPill: async (p) => (await p.locator('.chip.out').count()) > 0,
  hasConnectPill: async (p) => (await p.locator('.chip.connect').count()) > 0,
}

const clockToMs = (s) => {
  const [m, sec] = s.split(':').map(Number)
  return (m * 60 + sec) * 1000
}

/* --- the harness --------------------------------------------------------- */

const results = []
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail })
  const mark = pass ? '[32mPASS[0m' : '[31mFAIL[0m'
  console.log(`  ${mark}  ${name}${detail ? ` — ${detail}` : ''}`)
}

async function openRadio(browser, world, { expiredToken = false, startId, scope = '' } = {}) {
  const context = await browser.newContext({ viewport: { width: 420, height: 860 } })
  const page = await context.newPage()
  await page.addInitScript(seedTokens(expiredToken, scope))
  await install(page, world)
  await page.goto(`${ORIGIN}${BASE}?track=${startId}`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.meta .title', { timeout: 15000 })
  return { context, page }
}

/** The radio on the YouTube player, with the IFrame API stubbed. No Spotify login. */
async function openYouTube(browser, { startId, yt = {}, viewport = { width: 420, height: 860 } } = {}) {
  const context = await browser.newContext({ viewport })
  const page = await context.newPage()
  await page.addInitScript(`localStorage.removeItem('nrr_session_v1'); localStorage.removeItem('nrr_sp_tokens')`)
  await install(page, makeWorld(startId))
  await routeYouTube(page, yt)
  await page.goto(`${ORIGIN}${BASE}?player=youtube&track=${startId}`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.meta .title', { timeout: 15000 })
  await page.waitForFunction(() => window.__ytStub && window.__ytStub.players.length > 0, null, { timeout: 15000 })
  return { context, page }
}

const yt = {
  calls: (p) => p.evaluate(() => window.__ytStub.calls.slice()),
  loaded: (p) => p.evaluate(() => window.__ytStub.loaded.slice()),
}
const nodeByVideo = new Map(graph.nodes.filter((n) => n.yt).map((n) => [n.yt, n]))

/** Wait until the app has adopted the stub's session and is polling. */
async function settle(page, world) {
  await page.waitForFunction(
    () => {
      const t = document.querySelector('.bar span')
      return t && t.textContent !== '0:00'
    },
    { timeout: 15000 }
  )
  // give the first top-up a chance to reach the stub
  await sleep(1200)
  return world
}

export default async function run() {
  const { chromium } = await import('playwright').catch(() =>
    import('/opt/node22/lib/node_modules/playwright/index.mjs')
  )

  // Detached so the whole process group can be killed: vite survives a SIGTERM
  // sent to the npx wrapper alone, and its open pipes keep node alive for ever.
  const dev = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  const stopDev = () => {
    try {
      process.kill(-dev.pid, 'SIGKILL')
    } catch (e) {
      try {
        dev.kill('SIGKILL')
      } catch (e2) {
        /* already gone */
      }
    }
  }
  await new Promise((ok, bad) => {
    const timer = setTimeout(() => bad(new Error('vite did not start')), 30000)
    dev.stdout.on('data', (d) => {
      if (String(d).includes('ready in') || String(d).includes('Local:')) {
        clearTimeout(timer)
        ok()
      }
    })
    dev.on('exit', (c) => bad(new Error(`vite exited (${c})`)))
  })
  await sleep(600)

  const browser = await chromium.launch({
    headless: !headed,
    args: ['--no-sandbox'],
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  })

  const startId = graph.nodes[0].id
  const want = (n) => !only || only.includes(String(n))

  try {
    /* 1 — a dropped poll must not stop the music, on screen or on the device */
    if (want(1)) {
      console.log('\n1 · polls fail while a track plays')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      const title0 = await ui.title(page)
      const clock0 = clockToMs(await ui.clock(page))
      const playsBefore = world.calls.filter((c) => c.includes('player/play')).length

      world.mode = 'fail'
      await sleep(9000)

      check('the title does not change', (await ui.title(page)) === title0)
      check('the transport still shows Pause', !(await ui.paused(page)))
      check('the clock keeps moving', clockToMs(await ui.clock(page)) > clock0,
        `${clock0}ms → ${clockToMs(await ui.clock(page))}ms`)
      const notice = await ui.notice(page)
      check('no "Failed to fetch" on screen', !/failed to fetch/i.test(notice), notice)
      check('the link shows on the device pill', await ui.linkDot(page))
      check('nothing was sent to the device',
        world.calls.filter((c) => c.includes('player/play')).length === playsBefore)
      await context.close()
    }

    /* 2 — pressing play during an outage must not restart the track */
    if (want(2)) {
      console.log('\n2 · the user presses play while reads are failing')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      const onAir = world.current
      // Reads fail, writes still work: if the app sends a `play` from a stale
      // state, the stub records it and the track restarts. That is the bug.
      world.mode = 'fail-reads'
      await sleep(7000)
      await page.locator('.ctl.main').click()
      await sleep(3000)

      check('no play command was sent', !world.calls.some((c) => c.includes('player/play')),
        world.calls.filter((c) => c.includes('player/play')).join(', '))
      check('the track on the device is unchanged', world.current === onAir)
      check('the device was not rewound', world.position > 0)
      await context.close()
    }

    /* 3 — recovery: fast-forward over what played, never a jump */
    if (want(3)) {
      console.log('\n3 · the network comes back after Spotify has moved on')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      // make sure the queue holds something of ours to move onto
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      await sleep(2500)
      const step0 = await ui.step(page)
      const queued = [...world.queue]

      world.mode = 'fail'
      await sleep(8000)
      // Spotify played on while we were blind.
      if (queued.length) {
        world.current = world.queue.shift()
        world.position = 5000
      }
      world.mode = 'ok'
      await sleep(6000)

      const step1 = await ui.step(page)
      check('the walk moved on with the device', queued.length ? step1 > step0 : true,
        `#${step0} → #${step1}`)
      check('no restart was sent', !world.calls.some((c) => c.includes('[restart]')))
      const why = await ui.why(page)
      check('the why-line does not say the walk was re-anchored', !/restart/i.test(why), why)
      const notice = await ui.notice(page)
      check('the network notice cleared itself', !/network|failed to fetch/i.test(notice), notice)
      check('the link dot is gone', !(await ui.linkDot(page)))
      await context.close()
    }

    /* 4 — a request that never answers must not wedge the loop */
    if (want(4)) {
      console.log('\n4 · the connection stalls instead of failing')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      world.mode = 'hang'
      const seen0 = world.seen.filter((s) => s === 'GET /v1/me/player').length
      await sleep(20000)
      const seen1 = world.seen.filter((s) => s === 'GET /v1/me/player').length
      check('the loop kept asking after the first stall', seen1 - seen0 >= 2,
        `${seen1 - seen0} attempts in 20s`)
      world.mode = 'ok'
      // A poll that was already hanging when the network came back still has to
      // burn its own deadline before the next one can answer: allow for it.
      await sleep(20000)
      check('it recovered once answers returned', !(await ui.linkDot(page)))
      await context.close()
    }

    /* 5 — a blip at refresh time is not an expired session */
    if (want(5)) {
      console.log('\n5 · the token refresh cannot reach Spotify')
      const world = makeWorld(startId)
      world.tokenMode = 'fail'
      const { context, page } = await openRadio(browser, world, { startId, expiredToken: true })
      await sleep(9000)
      check('the device pill is still there', await ui.hasOutputPill(page))
      check('no Connect pill appeared', !(await ui.hasConnectPill(page)))
      const notice = await ui.notice(page)
      check('nobody was told the session expired', !/expired|reconnect/i.test(notice), notice)
      await context.close()
    }

    /* 6 — a dead grant still ends the session */
    if (want(6)) {
      console.log('\n6 · the refresh token is genuinely dead')
      const world = makeWorld(startId)
      world.tokenMode = 'invalid_grant'
      const { context, page } = await openRadio(browser, world, { startId, expiredToken: true })
      await sleep(9000)
      const notice = await ui.notice(page)
      const connect = await ui.hasConnectPill(page)
      check('the way back in is offered', connect || /reconnect|expired/i.test(notice),
        `pill=${connect} notice=${notice}`)
      await context.close()
    }

    /* 7 — hidden: the queue must be deep enough to survive the gap */
    if (want(7)) {
      console.log('\n7 · the phone goes in a pocket, then the network drops')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await sleep(4000)
      const depth = world.queue.length
      check('the queue was deepened for the gap', depth >= 2, `${depth} tracks queued`)

      // three tracks play while we are asleep and blind
      world.mode = 'fail'
      const played = world.queue.splice(0, Math.min(3, world.queue.length))
      if (played.length) {
        world.current = played[played.length - 1]
        world.position = 8000
      }
      const step0 = await ui.step(page)
      world.mode = 'ok'
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await sleep(5000)
      const step1 = await ui.step(page)
      check('the walk fast-forwarded over what played', played.length ? step1 >= step0 + played.length : true,
        `#${step0} → #${step1} for ${played.length} tracks`)
      check('nothing was restarted', !world.calls.some((c) => c.includes('[restart]')))
      await context.close()
    }

    /* 9 — repeat left on by the user: a station that loops its own seed */
    if (want(9)) {
      console.log('\n9 · the player has repeat on when the radio starts')
      const world = makeWorld(startId)
      world.repeat = 'context'
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await sleep(3000)
      check('repeat was turned off', world.repeat === 'off', `repeat=${world.repeat}`)
      check('the command was actually sent', world.calls.some((c) => c.includes('player/repeat')))
      const notice = await ui.notice(page)
      check('no alarm was raised for something it fixed itself',
        !/repeat/i.test(notice), notice)
      await context.close()
    }

    /* 10 — shuffle left on: the order IS the station */
    if (want(10)) {
      console.log('\n10 · the player has shuffle on when the radio starts')
      const world = makeWorld(startId)
      world.shuffle = true
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await sleep(3000)
      check('shuffle was turned off', world.shuffle === false, `shuffle=${world.shuffle}`)
      await context.close()
    }

    /* 11 — a device that refuses: say so, and stop asking */
    if (want(11)) {
      console.log('\n11 · the device refuses to change repeat')
      const world = makeWorld(startId)
      world.repeat = 'context'
      world.refuseModes = true
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await sleep(9000)
      const tries = world.seen.filter((x) => x.includes('player/repeat')).length
      check('it gave up instead of arguing every poll', tries > 0 && tries <= 4, `${tries} attempts`)
      const notice = await ui.notice(page)
      check('the user is told where to fix it', /repeat/i.test(notice) && /spotify app/i.test(notice), notice)
      await context.close()
    }

    /* 12 — the queue ran dry and the player fell back to its context */
    if (want(12)) {
      console.log('\n12 · the queue runs out and the player returns to the context')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      // One track into the session, so that the first track is BEHIND the walk
      // — as it is whenever this happens for real. (At step 1 the track on air
      // IS the first track, and a stop at its position 0 twelve seconds after
      // it was seen playing is a stall of that track, not three tracks played.)
      await page.locator('.ctl[title^="Next"]').click()
      await sleep(3000)
      const step0 = await ui.step(page)
      const first = world.context[0]
      const behind = world.queue.length
      // Everything we handed over played while we were not looking, and the
      // player has nothing left: with repeat off it stops on the context's first
      // track, which is the first track of the session.
      world.queue = []
      world.current = first
      world.position = 0
      world.playing = false
      await sleep(12000)

      const step1 = await ui.step(page)
      check('the radio noticed and started playing again', world.playing === true,
        `playing=${world.playing}`)
      check('it did not sit on the first track', world.current !== first,
        `current=${world.current} first=${first}`)
      check('the walk moved on instead of starting over', step1 > step0, `#${step0} → #${step1}`)
      check('it did not follow the platform back onto an old track',
        !/followed your player/i.test(await ui.why(page)), await ui.why(page))
      check('the queue was refilled', world.queue.length >= 1, `${world.queue.length} queued`)
      console.log(`  recovered to "${(world.current && nodeById.get(world.current) || {}).title}" · ${behind} had been queued`)
      await context.close()
    }

    /* 24 — the queue ran dry and the seed's album went on by itself */
    if (want(24)) {
      console.log('\n24 · the queue runs out and the album the station started from goes on')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await page.locator('.ctl[title^="Next"]').click() // see case 12
      await sleep(3000)
      const step0 = await ui.step(page)
      // The station started from the seed's album (api.playContext): once
      // everything we handed over has played, Spotify carries on with that
      // album — still playing, on a track the archive does not have.
      world.contextUri = `spotify:album:of-${world.context[0]}`
      world.queue = []
      afterQueue(world)
      const foreign = world.current
      await sleep(12000)

      const step1 = await ui.step(page)
      check('the album track was not left playing', world.current !== foreign,
        `current=${world.current}`)
      check('the radio is playing the walk again', world.playing === true && nodeById.has(world.current),
        `playing=${world.playing} current=${world.current}`)
      check('the walk moved on instead of pausing', step1 > step0, `#${step0} → #${step1}`)
      check('it did not stop on "outside the archive"',
        !/outside the archive/i.test(await ui.why(page)), await ui.why(page))
      check('the queue was refilled', world.queue.length >= 1, `${world.queue.length} queued`)
      await context.close()
    }

    /* 25 — a new path while a track of ours is queued: Alfa Mist, then Snoop Dogg */
    if (want(25)) {
      console.log('\n25 · new path while the previous path still has a track queued')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await sleep(2500)
      const stale = world.queue[0]
      check('the previous path has a track queued', !!stale, `${world.queue.length} queued`)
      await page.locator('.ctl[title^="New path"]').click()
      await sleep(4000)
      check('the platform kept it through the new start', world.queue[0] === stale,
        `queue=${world.queue.join(', ')}`)
      const step0 = await ui.step(page)
      const nextBefore = world.calls.filter((c) => c === 'POST /me/player/next').length
      // The new path's first track ends: Spotify plays what heads its queue.
      world.current = world.queue.shift()
      world.position = 0
      world.playing = true
      await sleep(5000)
      const staleTitle = (nodeById.get(stale) || {}).title
      check('the old track was skipped', world.current !== stale,
        `on air "${(nodeById.get(world.current) || {}).title || world.current}"`)
      check('with one `next`', world.calls.filter((c) => c === 'POST /me/player/next').length === nextBefore + 1,
        `${world.calls.filter((c) => c === 'POST /me/player/next').length - nextBefore} sent`)
      check('the walk did not follow it', (await ui.title(page)) !== staleTitle
        && !/followed your player/i.test(await ui.why(page)), `${await ui.title(page)} · ${await ui.why(page)}`)
      check('what plays is the new path\'s next track',
        (nodeById.get(world.current) || {}).title === (await ui.title(page)) && (await ui.step(page)) === step0 + 1,
        `on air "${(nodeById.get(world.current) || {}).title}" · screen "${await ui.title(page)}" #${await ui.step(page)}`)
      check('nothing was restarted for it', world.calls.filter((c) => c.includes('[restart]')).length === 1,
        world.calls.filter((c) => c.includes('[restart]')).join(', '))
      await context.close()
    }

    /* 26 — a track the listener picks in the Spotify app is still followed */
    if (want(26)) {
      console.log('\n26 · the listener plays an archive track from the Spotify app')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await sleep(2500)
      const mine = new Set([world.current, ...world.queue])
      const chosen = graph.nodes.find((n, i) => i > 40 && !mine.has(n.id))
      const nextBefore = world.calls.filter((c) => c === 'POST /me/player/next').length
      world.current = chosen.id
      world.position = 0
      world.playing = true
      await sleep(5000)
      check('the walk moved onto it', (await ui.title(page)) === chosen.title,
        `screen "${await ui.title(page)}", chosen "${chosen.title}"`)
      check('and said so', /followed your player/i.test(await ui.why(page)), await ui.why(page))
      check('nothing skipped it', world.current === chosen.id
        && world.calls.filter((c) => c === 'POST /me/player/next').length === nextBefore)
      await context.close()
    }

    /* 27 — a catalogue that plays every track under another id */
    if (want(27)) {
      console.log('\n27 · the market relinks every track: the walk must still recognise its own')
      const world = makeWorld(startId)
      world.relink = true
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await sleep(2500)
      const step0 = await ui.step(page)
      const restarts0 = world.calls.filter((c) => c.includes('[restart]')).length
      const nexts0 = world.calls.filter((c) => c === 'POST /me/player/next').length
      const heard = []
      for (let i = 0; i < 3; i++) {
        // The track on air ends; Spotify plays what heads its queue.
        world.current = world.queue.shift() || world.current
        world.position = 0
        world.playing = true
        heard.push(world.current)
        // eslint-disable-next-line no-await-in-loop
        await sleep(5000)
      }
      const title = (id) => (nodeById.get(archiveIdOf(id)) || {}).title
      console.log(`  heard: ${heard.map(title).join(' → ')}`)
      check('the queue holds the version that plays here', world.queue.every((id) => id.startsWith('R')),
        world.queue.join(', '))
      check('the walk advanced one step per track', (await ui.step(page)) === step0 + 3,
        `#${step0} → #${await ui.step(page)}`)
      check('the screen names what is on air', (await ui.title(page)) === title(world.current),
        `screen "${await ui.title(page)}" · on air "${title(world.current)}"`)
      check('nothing was restarted', world.calls.filter((c) => c.includes('[restart]')).length === restarts0,
        world.calls.filter((c) => c.includes('[restart]')).length - restarts0 + ' restarts')
      check('nothing was skipped', world.calls.filter((c) => c === 'POST /me/player/next').length === nexts0)
      check('no "outside the archive"', !/outside the archive|ran out/i.test(`${await ui.why(page)} ${await ui.notice(page)}`),
        `${await ui.why(page)} · ${await ui.notice(page)}`)
      await context.close()
    }

    /* 28 — the page opens while Spotify plays the walk's track under its market id */
    if (want(28)) {
      console.log('\n28 · joining a session that plays a relinked version of the walk\'s track')
      const world = makeWorld(startId)
      world.relink = true
      world.current = marketId(world, startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await sleep(2500)
      const name = (nodeById.get(startId) || {}).title
      check('it joined the session on the walk\'s track', (await ui.title(page)) === name,
        `screen "${await ui.title(page)}" · on air "${name}"`)
      check('not "outside the archive"', !/outside the archive/i.test(`${await ui.why(page)} ${await ui.notice(page)}`),
        `${await ui.why(page)} · ${await ui.notice(page)}`)
      check('nothing was restarted', !world.calls.some((c) => c.includes('[restart]')))
      check('and the walk queued its next track', world.queue.length >= 1, `${world.queue.length} queued`)
      await context.close()
    }

    /* --- playlist mode ------------------------------------------------------
       A session with the playlist scopes plays from the radio's own private
       playlist. The user's queue (`world.queue`) is never written by the radio. */

    /** Cold start in playlist mode: nothing on air, the user presses ▶. */
    const openPlaylistRadio = async (world) => {
      world.current = null
      world.playing = false
      const opened = await openRadio(browser, world, { startId, scope: PLAYLIST_SCOPE })
      await sleep(1500)
      await opened.page.locator('.ctl.main').click()
      // A `play` waits for the playlist write to reach the client (3.5 s).
      await opened.page.waitForFunction(() => {
        const t = document.querySelector('.bar span')
        return t && t.textContent !== '0:00'
      }, null, { timeout: 20000 }).catch(() => {})
      await sleep(3500)
      return opened
    }
    const playlistOf = (world) => (world.ctx ? world.playlists.get(world.ctx.playlistId) : null)

    /* 29 — playlist mode: the radio plays from its own playlist, never the queue */
    if (want(29)) {
      console.log('\n29 · playlist mode: a cold start plays from the radio\'s own playlist')
      const world = makeWorld(startId)
      world.position = 0
      const { context, page } = await openPlaylistRadio(world)
      const pl = playlistOf(world)
      check('one private playlist was made', world.playlists.size === 1, `${world.playlists.size} playlists`)
      check('the device plays from it', !!world.contextUri && world.contextUri.startsWith('spotify:playlist:'), world.contextUri)
      check('what plays is the walk\'s track', (nodeById.get(world.current) || {}).title === (await ui.title(page)),
        `on air "${(nodeById.get(world.current) || {}).title}" · screen "${await ui.title(page)}"`)
      check('the walk\'s next track was appended to it', !!pl && pl.items.length >= 2, pl ? pl.items.length + ' items' : 'none')
      check('the user\'s queue was never written', !world.calls.includes('POST /me/player/queue') && world.queue.length === 0,
        world.calls.filter((c) => c.includes('player/queue')).join(', '))
      check('one start, no second play', world.calls.filter((c) => c.includes('[restart]')).length === 1,
        world.calls.filter((c) => c.includes('[restart]')).join(', '))
      // Three tracks end by themselves: one step each, nothing restarted.
      const step0 = await ui.step(page)
      for (let i = 0; i < 3; i++) {
        finishTrack(world)
        // eslint-disable-next-line no-await-in-loop
        await sleep(5000)
      }
      check('the walk advanced one step per track', (await ui.step(page)) === step0 + 3, `#${step0} → #${await ui.step(page)}`)
      check('the screen names what is on air', (nodeById.get(world.current) || {}).title === (await ui.title(page)),
        `on air "${(nodeById.get(world.current) || {}).title}" · screen "${await ui.title(page)}"`)
      check('still one start', world.calls.filter((c) => c.includes('[restart]')).length === 1)
      await context.close()
    }

    /* 30 — playlist mode: a track the listener queues plays, and the radio carries on */
    if (want(30)) {
      console.log('\n30 · playlist mode: the listener queues a track of their own')
      const world = makeWorld(startId)
      world.position = 0
      const { context, page } = await openPlaylistRadio(world)
      const step0 = await ui.step(page)
      const title0 = await ui.title(page)
      const pl = playlistOf(world)
      const mine = new Set(pl ? pl.items : [])
      const theirs = graph.nodes.find((n, i) => i > 60 && !mine.has(n.id))
      world.queue.push(theirs.id) // added from the Spotify app
      finishTrack(world) // the current track ends: Spotify plays the listener's
      await sleep(5000)
      check('Spotify plays the listener\'s track', world.current === theirs.id)
      check('the walk did not follow it', (await ui.step(page)) === step0 && (await ui.title(page)) === title0,
        `#${step0} → #${await ui.step(page)} · "${await ui.title(page)}"`)
      check('and said why', /your queue/i.test(await ui.notice(page)), await ui.notice(page))
      check('nothing was skipped or restarted', !world.calls.includes('POST /me/player/next')
        && world.calls.filter((c) => c.includes('[restart]')).length === 1)
      finishTrack(world) // their track ends: back to the playlist
      await sleep(5000)
      check('back on the playlist, the walk moved one step', (await ui.step(page)) === step0 + 1,
        `#${step0} → #${await ui.step(page)}`)
      check('the screen names what is on air', (nodeById.get(world.current) || {}).title === (await ui.title(page)),
        `on air "${(nodeById.get(world.current) || {}).title}" · screen "${await ui.title(page)}"`)
      await context.close()
    }

    /* 31 — playlist mode: an append the client never sees is re-anchored at the boundary */
    if (want(31)) {
      console.log('\n31 · playlist mode: the client misses an append — re-anchor at the track change')
      const world = makeWorld(startId)
      world.position = 0
      world.dropAppends = true // appends reach Spotify, never the playing client
      const { context, page } = await openPlaylistRadio(world)
      const step0 = await ui.step(page)
      const pl = playlistOf(world)
      const next = pl && pl.items[1]
      check('the next track is in the playlist', !!next, pl ? pl.items.join(', ') : 'none')
      check('but not in the client\'s copy', world.ctx && !world.ctx.items.includes(next))
      const starts0 = world.calls.filter((c) => c.includes('[restart]')).length
      // 8 s before the end of the track: the provider checks, then plays the
      // playlist again from the next track ~1.5 s before the boundary.
      const dur = Math.round(((nodeById.get(world.current) || {}).duration_sec || 210) * 1000)
      world.position = dur - 8000
      await sleep(11000)
      check('a re-anchor was sent', world.calls.filter((c) => c.includes('[playlist]')).length === starts0 + 1,
        world.calls.filter((c) => c.includes('[restart]')).join(', '))
      check('it plays the walk\'s next track', world.current === next, `on air ${world.current}, next ${next}`)
      await sleep(3000)
      check('the walk moved one step with it', (await ui.step(page)) === step0 + 1, `#${step0} → #${await ui.step(page)}`)
      check('not "ran out"', !/ran out|outside the archive/i.test(`${await ui.notice(page)} ${await ui.why(page)}`),
        `${await ui.notice(page)} · ${await ui.why(page)}`)
      await context.close()
    }

    /* 32 — playlist mode: skip is the platform's own next, inside the playlist */
    if (want(32)) {
      console.log('\n32 · playlist mode: two skips')
      const world = makeWorld(startId)
      world.position = 0
      const { context, page } = await openPlaylistRadio(world)
      const step0 = await ui.step(page)
      for (let i = 0; i < 2; i++) {
        // eslint-disable-next-line no-await-in-loop
        await page.locator('.ctl[title^="Next"]').click()
        // eslint-disable-next-line no-await-in-loop
        await sleep(4500)
      }
      check('the walk moved two steps', (await ui.step(page)) === step0 + 2, `#${step0} → #${await ui.step(page)}`)
      check('the screen names what is on air', (nodeById.get(world.current) || {}).title === (await ui.title(page)),
        `on air "${(nodeById.get(world.current) || {}).title}" · screen "${await ui.title(page)}"`)
      check('still on the radio\'s playlist', !!world.contextUri && world.contextUri.startsWith('spotify:playlist:'))
      check('the user\'s queue was never written', !world.calls.includes('POST /me/player/queue'))
      await context.close()
    }

    /* 34 — playlist mode: a skip the client is not ready for must not go back to the first track */
    if (want(34)) {
      console.log('\n34 · playlist mode: skip when the client never saw the next track')
      const world = makeWorld(startId)
      world.position = 0
      world.dropAppends = true
      const { context, page } = await openPlaylistRadio(world)
      const step0 = await ui.step(page)
      const pl = playlistOf(world)
      const next = pl && pl.items[1]
      const nexts0 = world.calls.filter((c) => c === 'POST /me/player/next').length
      await page.locator('.ctl[title^="Next"]').click()
      await sleep(6000)
      check('the walk\'s next track is on air', world.current === next && world.playing, `on air ${world.current}, next ${next}, playing=${world.playing}`)
      check('no `next` into a client that would wrap', world.calls.filter((c) => c === 'POST /me/player/next').length === nexts0)
      check('the walk moved one step', (await ui.step(page)) === step0 + 1, `#${step0} → #${await ui.step(page)}`)
      check('the screen names what is on air', (nodeById.get(world.current) || {}).title === (await ui.title(page)),
        `on air "${(nodeById.get(world.current) || {}).title}" · screen "${await ui.title(page)}"`)
      await context.close()
    }

    /* 35 — playlist mode: two top-ups at once must not append the same track twice */
    if (want(35)) {
      console.log('\n35 · playlist mode: slow appends, a start and the loop topping up together')
      const world = makeWorld(startId)
      world.position = 0
      world.appendDelayMs = 2500 // wide enough that the loop's top-up lands inside a start's
      const { context, page } = await openPlaylistRadio(world)
      await sleep(6000)
      // and new paths, the moment it was seen on the real account
      for (let i = 0; i < 3; i++) {
        // eslint-disable-next-line no-await-in-loop
        await page.locator('.ctl[title^="New path"]').click().catch(() => {})
        // eslint-disable-next-line no-await-in-loop
        await sleep(11000)
      }
      const pl = playlistOf(world)
      const items = pl ? pl.items : []
      const dupes = items.filter((id, i) => items.indexOf(id) !== i)
      check('no track is in the playlist twice', dupes.length === 0,
        `${items.length} items${dupes.length ? ', twice: ' + dupes.map((d) => (nodeById.get(d) || {}).title).join(', ') : ''}`)
      check('the client\'s copy has no repeat either', world.ctx && world.ctx.items.every((id, i) => world.ctx.items.indexOf(id) === i),
        world.ctx ? world.ctx.items.length + ' loaded' : 'no ctx')
      await context.close()
    }

    /* 36 — playlist mode: the network drops long enough for the client to run
       out. It plays what it had loaded, goes back to the FIRST track of the
       playlist — the first of the session — and pauses there. When the network
       is back the radio must pick the walk up, not sit on that track. */
    if (want(36)) {
      console.log('\n36 · playlist mode: the client runs out during an outage and wraps to the first track')
      const world = makeWorld(startId)
      world.position = 0
      const { context, page } = await openPlaylistRadio(world)
      // Two tracks end normally, so the playlist has history behind the cursor.
      for (let i = 0; i < 2; i++) {
        finishTrack(world)
        // eslint-disable-next-line no-await-in-loop
        await sleep(5000)
      }
      const pl = playlistOf(world)
      const first = pl && pl.items[0]
      const step0 = await ui.step(page)
      const onAir0 = world.current
      const before = pl ? [...pl.items] : []
      world.mode = 'fail' // the phone loses the network
      await sleep(4000)
      // The client plays everything it had loaded, then wraps: back to item 0, paused.
      let guard = 0
      while (world.playing && guard++ < 20) finishTrack(world)
      check('the stub wrapped to the first track, paused', world.current === first && !world.playing,
        `on air ${world.current}, first ${first}, playing=${world.playing}`)
      const played = world.ctx ? world.ctx.items.indexOf(onAir0) : -1
      const loadedAfter = world.ctx ? world.ctx.items.length - 1 - played : 0
      await sleep(3000)
      world.mode = 'ok' // the network is back
      await sleep(24000)
      check('the radio is playing again', world.playing, `playing=${world.playing}, on air ${world.current}`)
      check('not the first track of the session', world.current !== first, `on air ${world.current}`)
      check('still on the radio\'s playlist', !!world.contextUri && world.contextUri.startsWith('spotify:playlist:'), world.contextUri)
      check('what plays is the walk\'s track', (nodeById.get(world.current) || {}).title === (await ui.title(page)),
        `on air "${(nodeById.get(world.current) || {}).title}" · screen "${await ui.title(page)}"`)
      check('the walk moved past what played while blind', (await ui.step(page)) === step0 + loadedAfter + 1,
        `#${step0} → #${await ui.step(page)} (${loadedAfter} loaded after the track on air)`)
      check('nothing of the session plays twice', !before.includes(world.current), `on air ${world.current}`)
      await context.close()
    }

    /* 37 — playlist mode: the phone killed the page in the background, and the
       client ran out meanwhile. The page is opened again on a player paused on
       the first track of the session: joining it would re-anchor the walk there
       and ▶ would replay the session. */
    if (want(37)) {
      console.log('\n37 · playlist mode: the page comes back to a client that ran out and wrapped')
      const world = makeWorld(startId)
      world.position = 0
      const { context, page } = await openPlaylistRadio(world)
      for (let i = 0; i < 2; i++) {
        finishTrack(world)
        // eslint-disable-next-line no-await-in-loop
        await sleep(5000)
      }
      const pl = playlistOf(world)
      const before = pl ? [...pl.items] : []
      const first = before[0]
      const step0 = await ui.step(page)
      const onAir0 = world.current
      const saved = await page.evaluate(() => ({
        session: localStorage.getItem('nrr_session_v1'),
        playlist: localStorage.getItem('nrr_sp_station_playlist'),
      }))
      await context.close() // the browser drops the page
      let guard = 0
      while (world.playing && guard++ < 20) finishTrack(world)
      const loadedAfter = world.ctx ? world.ctx.items.length - 1 - world.ctx.items.indexOf(onAir0) : 0
      check('the stub wrapped to the first track, paused', world.current === first && !world.playing,
        `on air ${world.current}, playing=${world.playing}`)

      const ctx2 = await browser.newContext({ viewport: { width: 420, height: 860 } })
      const page2 = await ctx2.newPage()
      await page2.addInitScript(seedTokens(false, PLAYLIST_SCOPE))
      await page2.addInitScript(`
        localStorage.setItem('nrr_session_v1', ${JSON.stringify(saved.session)});
        localStorage.setItem('nrr_sp_station_playlist', ${JSON.stringify(saved.playlist)});
      `)
      await install(page2, world)
      await page2.goto(`${ORIGIN}${BASE}`, { waitUntil: 'domcontentloaded' })
      await page2.waitForSelector('.meta .title', { timeout: 15000 })
      await sleep(5000)
      const firstTitle = (nodeById.get(first) || {}).title
      check('the walk was not re-anchored on the first track', (await ui.title(page2)) !== firstTitle,
        `screen "${await ui.title(page2)}"`)
      check('it stepped past what the client played', (await ui.step(page2)) === step0 + loadedAfter + 1,
        `#${step0} → #${await ui.step(page2)} (${loadedAfter} loaded after the track on air)`)
      check('it said what happened', /ran out/i.test(await ui.notice(page2)), await ui.notice(page2))
      check('nothing was started on a page load', !world.playing && world.current === first)
      await page2.locator('.ctl.main').click()
      await sleep(7000)
      check('▶ plays the walk\'s track', world.playing && (nodeById.get(world.current) || {}).title === (await ui.title(page2)),
        `on air "${(nodeById.get(world.current) || {}).title}" · screen "${await ui.title(page2)}" · playing=${world.playing}`)
      check('nothing of the session plays twice', !before.includes(world.current), `on air ${world.current}`)
      check('on the radio\'s playlist', !!world.contextUri && world.contextUri.startsWith('spotify:playlist:'), world.contextUri)
      await ctx2.close()
    }

    /* 33 — a session without the playlist scopes stays in queue mode */
    if (want(33)) {
      console.log('\n33 · an older session (no playlist scopes): queue mode, as before')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await sleep(2500)
      check('no playlist was touched', !world.calls.some((c) => c.includes('/playlists')),
        world.calls.filter((c) => c.includes('/playlists')).join(', '))
      check('the next track went to Spotify\'s queue', world.queue.length >= 1, `${world.queue.length} queued`)
      await page.locator('.chip.accent').click() // the panel
      await sleep(600)
      await page.locator('.panel .chip', { hasText: 'player' }).first().click()
      await sleep(400)
      check('the panel offers to reconnect for the playlist', (await page.locator('text=Reconnect Spotify').count()) > 0)
      await context.close()
    }

    /* 13 — a pause from the Spotify app is sacred */
    if (want(13)) {
      console.log('\n13 · the user pauses from the Spotify app, mid-track')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      // A deliberate pause: it stays where it is, in the middle of the track.
      world.playing = false
      world.position = 96000
      const onAir = world.current
      await sleep(12000)
      check('the radio left it paused', world.playing === false, `playing=${world.playing}`)
      check('and left the track alone', world.current === onAir)
      check('no play command was sent', !world.calls.some((c) => c.includes('[restart]')),
        world.calls.filter((c) => c.includes('player/play')).join(', '))
      await context.close()
    }

    /* 14 — a pause at the very start of a track is still a pause, not an outage */
    if (want(14)) {
      console.log('\n14 · paused at position 0, but the platform still holds our queue')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      check('the platform is holding something of ours', world.queue.length >= 1,
        `${world.queue.length} queued`)
      const onAir = world.current
      world.playing = false
      world.position = 0
      await sleep(12000)
      check('a full queue means it did not run out', world.playing === false,
        `playing=${world.playing}`)
      check('the track was left alone', world.current === onAir)
      await context.close()
    }

    /* 15 — skip once: the walk moves on and the queue is refilled */
    if (want(15)) {
      console.log('\n15 · one skip')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await sleep(2500)
      const depth0 = world.queue.length
      const step0 = await ui.step(page)
      const onAir = world.current
      // On screen and online the footprint in the shared queue is one track:
      // the platform's queue is the user's too, and nothing put there can be
      // taken back.
      check('the platform is holding exactly one track of ours', depth0 === 1, `${depth0} queued`)

      await page.locator('.ctl[title^="Next"]').click()
      await sleep(4000)
      check('the track changed', world.current !== onAir)
      check('it played what we had queued', world.current !== world.context[0])
      check('the walk advanced by one', (await ui.step(page)) === step0 + 1,
        `#${step0} → #${await ui.step(page)}`)
      check('the queue was refilled at once', world.queue.length === depth0,
        `${depth0} → ${world.queue.length}`)
      check('nothing was restarted', !world.calls.some((c) => c.includes('[restart]')))
      await context.close()
    }

    /* 16 — three skips in a row, the case that was broken */
    if (want(16)) {
      console.log('\n16 · three skips in a row')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await sleep(2500)
      const first = world.context[0]
      const step0 = await ui.step(page)
      const seen = []
      for (let i = 0; i < 3; i++) {
        // eslint-disable-next-line no-await-in-loop
        await page.locator('.ctl[title^="Next"]').click()
        // eslint-disable-next-line no-await-in-loop
        await sleep(2200)
        seen.push(world.current)
      }
      console.log(`  played: ${seen.map((id) => (nodeById.get(id) || {}).title || id).join(' → ')}`)
      check('three different tracks played', new Set(seen).size === 3, seen.join(', '))
      check('it never fell back to the first track of the session',
        !seen.includes(first), `first=${first}`)
      check('the walk advanced by three', (await ui.step(page)) === step0 + 3,
        `#${step0} → #${await ui.step(page)}`)
      check('the platform still holds something of ours', world.queue.length >= 1,
        `${world.queue.length} queued`)
      // With one track queued, each skip is a `next` followed by a refill; a
      // skip that lands before the refill is a `play` of the right track, which
      // is correct — but two seconds apart the refill has always landed.
      check('and each skip was a `next`, not a restart', !world.calls.some((c) => c.includes('[restart]')),
        world.calls.filter((c) => c.includes('player/play') || c.includes('player/next')).join(', '))
      await context.close()
    }

    /* 23 — two skips faster than a refill: a `play` of the right track, never a fallback */
    if (want(23)) {
      console.log('\n23 · two skips faster than the queue can be refilled')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await sleep(2500)
      const first = world.context[0]
      const step0 = await ui.step(page)
      const btn = page.locator('.ctl[title^="Next"]')
      await btn.click()
      await sleep(150)
      await btn.click()
      await sleep(4000)
      check('it never fell back to the first track of the session', world.current !== first,
        `current=${world.current} first=${first}`)
      check('the track on air is the walk\'s current track',
        world.current === (await page.evaluate(() => {
          const t = document.querySelector('.meta .title')
          return t ? t.textContent : ''
        })) || (nodeById.get(world.current) || {}).title === (await ui.title(page)),
        `on air "${(nodeById.get(world.current) || {}).title}" · screen "${await ui.title(page)}"`)
      check('the walk advanced by two', (await ui.step(page)) === step0 + 2,
        `#${step0} → #${await ui.step(page)}`)
      check('it is playing', world.playing === true)
      check('and a track of ours is queued again', world.queue.length >= 1, `${world.queue.length} queued`)
      await context.close()
    }

    /* 17 — skip with nothing of ours on the platform: never `next` into the context */
    if (want(17)) {
      console.log('\n17 · skip when the platform queue is empty')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await sleep(2500)
      // Whatever we handed over is gone — someone else's play, a lost session.
      world.queue = []
      await sleep(3000) // let the audit notice
      const nextBefore = world.calls.filter((c) => c === 'POST /me/player/next').length
      await page.locator('.ctl[title^="Next"]').click()
      await sleep(4000)
      check('it did not send a bare next into an empty queue',
        world.calls.filter((c) => c === 'POST /me/player/next').length === nextBefore,
        `${world.calls.filter((c) => c === 'POST /me/player/next').length - nextBefore} sent`)
      check('it started the next track itself', world.playing === true)
      check('and not the first track of the session', world.current !== world.context[0] || world.context.length === 1)
      await context.close()
    }

    /* 18 — the device vanishes mid-track: the bug as reported */
    if (want(18)) {
      console.log('\n18 · the device disappears mid-track')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      const step0 = await ui.step(page)
      const title0 = await ui.title(page)
      // The Spotify app is suspended by the phone. To the API the device is
      // simply gone: 204, no item, an empty queue, and 404 to every command.
      world.gone = true
      // One recovery, its refusal, and then the radio must have said its piece.
      await page.waitForFunction(
        () => /press ▶/.test((document.querySelector('.notice') || {}).textContent || ''),
        null,
        { timeout: 30000 }
      ).catch(() => {})
      const notice = await ui.notice(page)
      const restarts = () => world.calls.filter((c) => c.includes('[restart]')).length
      const r1 = restarts()
      check('the radio stopped and said why', /press ▶/.test(notice), notice)
      check('the play button is offered', await ui.paused(page))
      check('it tried to start the track at most once', r1 <= 1, `${r1} play command(s)`)
      check('the walk did not move: the track never finished', (await ui.step(page)) === step0,
        `#${step0} → #${await ui.step(page)}`)
      check('the same track is still on screen', (await ui.title(page)) === title0)
      // And then it stays stopped: no loop of one track per cooldown.
      await sleep(20000)
      check('no further play was sent while the device was gone', restarts() === r1,
        `${restarts()} after 20 s more`)
      check('the walk still did not move', (await ui.step(page)) === step0,
        `#${step0} → #${await ui.step(page)}`)
      // The user opens Spotify again and presses ▶: one play, and the walk goes on.
      world.gone = false
      world.playing = false
      world.current = null
      await page.locator('.ctl.main[title="Play"]').click()
      await sleep(4000)
      check('▶ started it again', world.playing === true && world.current !== null,
        `playing=${world.playing} current=${world.current}`)
      check('and the notice is gone', !/press ▶/.test(await ui.notice(page)), await ui.notice(page))
      await context.close()
    }

    /* 19 — the stream really ran out, and the device accepts a play it never performs */
    if (want(19)) {
      console.log('\n19 · the stream ran out, and the recovery is accepted but silent')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      await page.locator('.ctl[title^="Next"]').click() // see case 12
      await sleep(3000)
      const step0 = await ui.step(page)
      const behind = world.queue.length
      // Everything queued has played and the player fell back to the context.
      // The device is still there — and from now on it accepts every command
      // and plays none of them.
      world.deaf = true
      world.queue = []
      world.current = world.context[0]
      world.position = 0
      world.playing = false
      await page.waitForFunction(
        () => /press ▶/.test((document.querySelector('.notice') || {}).textContent || ''),
        null,
        { timeout: 60000 }
      ).catch(() => {})
      // The first is a `play` of the next track; the retry finds that track
      // loaded and paused on the device, so it is a resume — a play command
      // either way, and there must be exactly two of them.
      const plays = world.calls.filter((c) => c.startsWith('PUT /me/player/play')).length
      const step1 = await ui.step(page)
      const notice = await ui.notice(page)
      check('the walk was picked up once, past everything that had played',
        step1 === step0 + behind + 1, `#${step0} → #${step1}, ${behind} had been queued`)
      check('the play was repeated once and no more', plays === 2, `${plays} play command(s)`)
      check('then the radio stopped and named the device', /did not start playing/.test(notice) && /▶/.test(notice), notice)
      check('the play button is offered', await ui.paused(page))
      await context.close()
    }

    /* 20 — a pause from the Spotify app, and then the device goes idle */
    if (want(20)) {
      console.log('\n20 · the user pauses in the Spotify app, then the device goes idle')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      const step0 = await ui.step(page)
      world.playing = false
      world.position = 96000
      await sleep(4000) // the radio sees the pause, mid-track
      // An idle device drops off the API: 204, nothing queued — position 0 by
      // default, which used to read as "ran out" and restart the music on its own.
      world.gone = true
      await sleep(12000)
      check('no play command was sent', !world.calls.some((c) => c.includes('[restart]')),
        world.calls.filter((c) => c.includes('player/play')).join(', '))
      check('the walk did not move', (await ui.step(page)) === step0)
      check('nothing about a stream running out was said', !/ran out|stopped/.test(await ui.notice(page)),
        await ui.notice(page))
      await context.close()
    }

    /* 21 — a cold start on the Spotify desktop left idle: the screenshot */
    if (want(21)) {
      console.log('\n21 · ▶ with Spotify open and idle on the desktop')
      const world = makeWorld(startId)
      // Nothing on air, nothing loaded; the desktop is listed but not active,
      // and a `play` addressed to it loads the track without playing it.
      world.current = null
      world.playing = false
      world.asleep = true
      const { context, page } = await openRadio(browser, world, { startId })
      await sleep(3000) // the adopt has looked and found nothing on air
      await page.locator('.ctl.main[title="Play"]').click()
      await sleep(5000)
      const plays = world.calls.filter((c) => c.includes('[restart]'))
      const i = world.calls.findIndex((c) => c.includes('[restart]'))
      check('the music started', world.playing === true && world.current !== null,
        `playing=${world.playing} current=${world.current}`)
      check('with one play, not a retry', plays.length === 1, `${plays.length} play command(s)`)
      check('the device was brought forward before it', world.calls.slice(0, i).includes('PUT /me/player'),
        world.calls.slice(Math.max(0, i - 3), i + 1).join(' → '))
      check('nothing was said about a device not starting', !/did not start/.test(await ui.notice(page)),
        await ui.notice(page))
      await context.close()
    }

    /* 22 — a cold start on a device that takes every command and plays nothing */
    if (want(22)) {
      console.log('\n22 · ▶ on a device that accepts the play and never performs it')
      const world = makeWorld(startId)
      world.current = null
      world.playing = false
      world.deaf = true
      const { context, page } = await openRadio(browser, world, { startId })
      await sleep(3000)
      const step0 = await ui.step(page)
      await page.locator('.ctl.main[title="Play"]').click()
      await page.waitForFunction(
        () => /▶/.test((document.querySelector('.notice') || {}).textContent || ''),
        null,
        { timeout: 45000 }
      ).catch(() => {})
      const plays = world.calls.filter((c) => c.includes('[restart]')).length
      const transfers = world.calls.filter((c) => c === 'PUT /me/player').length
      const notice = await ui.notice(page)
      check('the play was sent twice and no more', plays === 2, `${plays} play command(s)`)
      check('the second time the device was brought forward first', transfers >= 2, `${transfers} transfer(s)`)
      check('then the radio stopped, named the device and said what to do',
        /did not start playing/.test(notice) && /press play once in Spotify/.test(notice) && /▶/.test(notice), notice)
      check('the play button is offered', await ui.paused(page))
      check('the walk did not move', (await ui.step(page)) === step0)
      // No loop: nothing more goes out once it has said its piece.
      const before = world.calls.length
      await sleep(8000)
      const sent = world.calls.slice(before).filter((c) => !c.startsWith('GET'))
      check('and nothing more was sent', sent.length === 0, sent.join(', '))
      await context.close()
    }

    /* YouTube — the provider that plays one video at a time, in the cover */
    const ytStart = graph.nodes.find((n) => n.yt && n.degree > 10) || graph.nodes.find((n) => n.yt)
    const noVideo = graph.nodes.find((n) => !n.yt && n.degree > 10) || graph.nodes.find((n) => !n.yt)

    if (want('y1')) {
      console.log('\ny1 · YouTube: ▶ plays the track in the cover, and the walk goes on by itself')
      const { context, page } = await openYouTube(browser, { startId: ytStart.id, yt: { durationSec: 3 } })
      check('the video sits inside the cover', (await page.locator('.cover .video-host iframe').count()) === 1)
      check('from the no-cookie domain',
        (await page.locator('.cover .video-host iframe').getAttribute('data-host')) === 'https://www.youtube-nocookie.com')
      await page.locator('.bigplay').click()
      await sleep(1500)
      const first = (await yt.loaded(page))[0]
      check('the seed track was loaded', first === ytStart.yt, `${first} vs ${ytStart.yt}`)
      check('the transport shows Pause', !(await ui.paused(page)))
      await sleep(9000)
      const loaded = await yt.loaded(page)
      check('the walk moved on when each video ended', loaded.length >= 3, `${loaded.length} videos`)
      check('every video loaded is a track of the archive', loaded.every((v) => nodeByVideo.has(v)), loaded.join(','))
      check('and the screen names the one playing',
        (await ui.title(page)) === nodeByVideo.get(loaded[loaded.length - 1]).title, await ui.title(page))
      check('the walk counter followed', (await ui.step(page)) >= 3, `#${await ui.step(page)}`)
      await context.close()
    }

    if (want('y2')) {
      console.log('\ny2 · YouTube: a seed with no video is passed over, out loud')
      const { context, page } = await openYouTube(browser, { startId: noVideo.id })
      check('the screen starts on it', (await ui.title(page)) === noVideo.title)
      await page.locator('.bigplay').click()
      await sleep(1500)
      const loaded = await yt.loaded(page)
      check('a track with a video was loaded instead', loaded.length === 1 && nodeByVideo.has(loaded[0]), loaded.join(','))
      check('the screen moved to it', (await ui.title(page)) === nodeByVideo.get(loaded[0]).title, await ui.title(page))
      const notice = await ui.notice(page)
      check('and said why', notice.includes(noVideo.title) && /not on YouTube/.test(notice), notice)
      const upNext = await page.locator('.footer .next').innerText()
      const nextNode = graph.nodes.find((n) => upNext.startsWith(`${n.title} — ${n.artist}`))
      check('what comes next has a video too', !!(nextNode && nextNode.yt), upNext)
      await context.close()
    }

    if (want('y3')) {
      console.log('\ny3 · YouTube: an embed its owner refused is skipped, and not chosen again')
      const { context, page } = await openYouTube(browser, {
        startId: ytStart.id,
        yt: { durationSec: 3, refuse: { [ytStart.yt]: 150 } },
      })
      await page.locator('.bigplay').click()
      await sleep(2500)
      const notice = await ui.notice(page)
      check('the reason is on screen', /skipped/.test(notice) && /owner does not allow/.test(notice), notice)
      const loaded = await yt.loaded(page)
      check('the next track was loaded', loaded.length >= 2 && loaded[1] !== ytStart.yt, loaded.join(','))
      await sleep(10000)
      const later = (await yt.loaded(page)).slice(1)
      check('the refused one did not come back', !later.includes(ytStart.yt), later.join(','))
      await context.close()
    }

    if (want('y4')) {
      console.log('\ny4 · YouTube: pause, resume, seek, volume and next reach the player')
      const { context, page } = await openYouTube(browser, { startId: ytStart.id, yt: { durationSec: 60 } })
      await page.locator('.bigplay').click()
      await sleep(1500)
      await page.locator('.ctl.main[title="Pause"]').click()
      await sleep(700)
      check('pause reached the player', (await yt.calls(page)).includes('pause'))
      check('the transport offers Play', await ui.paused(page))
      await page.locator('.ctl.main[title="Play"]').click()
      await sleep(1200)
      const calls = await yt.calls(page)
      check('play resumed instead of reloading',
        calls.filter((c) => c.startsWith('load ')).length === 1 && calls.includes('play'), calls.join(', '))
      check('and it is playing', !(await ui.paused(page)))
      const track = page.locator('.bar .track')
      const box = await track.boundingBox()
      await track.click({ position: { x: Math.round(box.width / 2), y: Math.round(box.height / 2) } })
      await sleep(600)
      check('a click on the line seeks', (await yt.calls(page)).some((c) => /^seek (29|30|31)$/.test(c)),
        (await yt.calls(page)).filter((c) => c.startsWith('seek')).join(', '))
      await page.locator('.volume input').fill('35')
      await sleep(800)
      check('the volume reached the player', (await yt.calls(page)).includes('volume 35'),
        (await yt.calls(page)).filter((c) => c.startsWith('volume')).join(', '))
      await page.locator('.ctl[title^="Next"]').click()
      await sleep(1200)
      const loads = (await yt.calls(page)).filter((c) => c.startsWith('load '))
      check('next loaded another video', loads.length === 2 && loads[1] !== loads[0], loads.join(', '))
      await context.close()
    }

    if (want('y5')) {
      console.log('\ny5 · YouTube on a phone that blocks playback a tap did not start')
      const { context, page } = await openYouTube(browser, {
        startId: ytStart.id,
        yt: { blockAutoplay: true, durationSec: 60 },
        viewport: { width: 390, height: 844 },
      })
      await page.locator('.bigplay').click()
      await sleep(6000)
      const notice = await ui.notice(page)
      check('the radio says to tap the video', /tap the video/.test(notice), notice)
      check('the transport does not pretend it is playing', await ui.paused(page))
      await page.evaluate(() => window.__ytStub.tap())
      await sleep(1500)
      check('a tap on the video starts it', !(await ui.paused(page)))
      check('and the hint goes away', !/tap the video/.test(await ui.notice(page)), await ui.notice(page))
      await context.close()
    }

    if (want('y7')) {
      console.log('\ny7 · YouTube slow to start: the radio waits, says so, and does not move on')
      const { context, page } = await openYouTube(browser, {
        startId: ytStart.id,
        yt: { startDelayMs: 9000, durationSec: 60 },
      })
      await page.locator('.bigplay').click()
      await sleep(6000)
      const notice = await ui.notice(page)
      check('the line says it is waiting for YouTube', /waiting for YouTube/.test(notice), notice)
      check('the walk did not move', (await ui.step(page)) === 1, `#${await ui.step(page)}`)
      await sleep(5000)
      check('it started by itself', !(await ui.paused(page)))
      check('the waiting line went away', !/waiting for YouTube/.test(await ui.notice(page)), await ui.notice(page))
      check('one video loaded, no retries', (await yt.loaded(page)).length === 1, (await yt.loaded(page)).join(','))
      await context.close()
    }

    if (want('y6')) {
      console.log('\ny6 · leaving YouTube for Spotify Connect leaves one player, not two')
      const { context, page } = await openYouTube(browser, { startId: ytStart.id, yt: { durationSec: 60 } })
      await page.locator('.bigplay').click()
      await sleep(1500)
      await page.locator('.topbar .chip').last().click()
      await page.waitForSelector('.panel', { timeout: 5000 })
      await page.locator('.panel > .row .chip', { hasText: 'player' }).click()
      check('YouTube is listed and chosen', (await page.locator('.panel .opt.on', { hasText: 'YouTube' }).count()) === 1)
      check('only Spotify Connect and YouTube are offered', (await page.locator('.panel .opt', { hasText: /Spotify preview|Dry run/ }).count()) === 0)
      await page.locator('.panel .opt', { hasText: 'Spotify Connect' }).click()
      await sleep(1200)
      const calls = await yt.calls(page)
      check('the video was paused and the player taken down',
        calls.includes('pause') && calls[calls.length - 1] === 'destroy', calls.slice(-3).join(', '))
      check('no YouTube iframe is left', (await page.locator('iframe.yt-fake').count()) === 0)
      await context.close()
    }

    /* 8 — a real offline transition, end to end */
    if (want(8)) {
      console.log('\n8 · the browser itself goes offline and back')
      const world = makeWorld(startId)
      const { context, page } = await openRadio(browser, world, { startId })
      await settle(page, world)
      const title0 = await ui.title(page)
      await context.setOffline(true)
      await sleep(9000)
      check('the screen still names what is playing', (await ui.title(page)) === title0)
      const notice = await ui.notice(page)
      check('no browser wording reached the user', !/failed to fetch/i.test(notice), notice)
      await context.setOffline(false)
      await sleep(8000)
      check('the radio picked itself back up', !(await ui.linkDot(page)))
      check('and it did not restart anything', !world.calls.some((c) => c.includes('[restart]')))
      await context.close()
    }
  } finally {
    await browser.close()
    stopDev()
  }

  const failed = results.filter((r) => !r.pass)
  console.log(
    `\n${results.length - failed.length}/${results.length} checks passed${failed.length ? ` — ${failed.length} FAILED` : ''}`
  )
  if (failed.length) for (const f of failed) console.log(`  · ${f.name}${f.detail ? ` (${f.detail})` : ''}`)
  // A pending 'hang' route can still be holding a timer: leave on purpose.
  process.exit(failed.length ? 1 : 0)
}

run().catch((e) => {
  console.error(e)
  process.exit(1)
})
