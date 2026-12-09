/* ----------------------------------------------------------------------------
   core/graph.js — the archive, as the radio needs it.

   The radio consumes the SAME `graph.json` that New Release Atlas publishes:
   nodes are tracks, links reference nodes by integer index and carry their
   components in `c`, one count per KIND of link. Nothing here draws anything —
   the radio only ever *walks* the graph.

   The kinds are not hard-wired. The Atlas has changed them once already
   (format 2: c = [artist, primary, secondary, playlist]; format 3, December
   2026: c = [artist, primary, secondary], "same playlist" is no longer a link)
   and the radio walked an archive with no links at all for it — every step a
   jump, no error anywhere. So the component list is resolved from the archive
   itself (`meta.components` when the Atlas declares it, else the known list for
   `meta.format`), every link is checked against it, and an archive the radio
   cannot read is REFUSED (the loader falls back to the bundled snapshot and
   says so) instead of being walked wrong. See `describeArchive` and
   scripts/archive_check.mjs, which CI runs against the live Atlas.

   Two sources, in order:
     1. the live Atlas snapshot (remote, always current with the map);
     2. the vendored copy in `public/graph.json` (offline / PWA fallback).

   The loader also builds the read-only index the walker needs: id -> node,
   id -> neighbours (weight + components), genre buckets.
   -------------------------------------------------------------------------- */

// Guarded so this module also imports cleanly outside Vite (scripts/walk.mjs
// runs the walker in plain Node against the file on disk).
const ENV = (typeof import.meta !== 'undefined' && import.meta.env) || {}

// Where the live archive lives. Override at build time with VITE_GRAPH_URL,
// or at runtime with ?graph=<url> (handy for testing a candidate archive).
export const REMOTE_GRAPH_URL =
  ENV.VITE_GRAPH_URL || 'https://marcomauro.github.io/new-release-atlas/graph.json'

export const LOCAL_GRAPH_URL = `${ENV.BASE_URL || '/'}graph.json`

/**
 * The link components of each archive format the radio knows, in `c` order.
 * A new Atlas format that changes the kinds of link needs one line here — or
 * nothing at all, if the Atlas declares `meta.components` itself.
 */
export const COMPONENTS_BY_FORMAT = {
  2: ['artist', 'primary', 'secondary', 'playlist'],
  3: ['artist', 'primary', 'secondary'],
}

// Fallback used when the archive carries no meta.linkWeights (older files).
// Only the kinds the archive actually has are taken from here.
export const DEFAULT_LINK_WEIGHTS = { artist: 3.0, primary: 1.2, secondary: 0.6, playlist: 0.3 }

const TRACK_URL = (id) => `https://open.spotify.com/track/${id}`

/** Thrown for an archive the radio cannot walk correctly. */
export class ArchiveError extends Error {}

/**
 * The link components of a raw archive, or an ArchiveError saying why they
 * cannot be known. Order of trust: what the archive declares, then its format
 * number, then (unversioned legacy files only) the shape of `c`.
 */
export function archiveComponents(raw) {
  const meta = (raw && raw.meta) || {}
  if (Array.isArray(meta.components)) {
    if (!meta.components.length || !meta.components.every((k) => typeof k === 'string' && k))
      throw new ArchiveError('meta.components is not a list of names')
    return [...meta.components]
  }
  if (meta.format != null) {
    const known = COMPONENTS_BY_FORMAT[meta.format]
    if (!known)
      throw new ArchiveError(
        `archive format ${meta.format} is newer than this radio (knows ${Object.keys(COMPONENTS_BY_FORMAT).join(', ')})`
      )
    return [...known]
  }
  // No version at all: the old full format, links with an explicit weight and
  // a 4-component c, if any.
  return [...COMPONENTS_BY_FORMAT[2]]
}

/**
 * Hydrate a compact archive: index-based links -> ids, weight from components.
 * Every link is checked against the component list; any mismatch throws
 * ArchiveError, because a wrong `c` does not fail — it silently weighs nothing.
 */
export function hydrateGraph(raw) {
  if (!raw || !Array.isArray(raw.nodes) || !raw.nodes.length) throw new ArchiveError('no nodes')
  if (!Array.isArray(raw.links)) throw new ArchiveError('no links array')
  const components = archiveComponents(raw)
  const declared = (raw.meta && raw.meta.linkWeights) || {}
  const weights = {}
  for (const k of components) {
    const v = Number.isFinite(declared[k]) ? declared[k] : DEFAULT_LINK_WEIGHTS[k]
    if (!Number.isFinite(v))
      throw new ArchiveError(`link kind "${k}" has no weight (meta.linkWeights) and no default`)
    weights[k] = v
  }
  const nodes = raw.nodes.map((n) => ({ ...n, url: n.url || TRACK_URL(n.id) }))
  const ids = new Set(nodes.map((n) => n.id))
  const endpoint = (v, i) => {
    const id = typeof v === 'number' ? nodes[v] && nodes[v].id : v
    if (!ids.has(id)) throw new ArchiveError(`link ${i} points at a track that is not in the archive (${v})`)
    return id
  }
  const zero = components.map(() => 0)
  const links = raw.links.map((l, i) => {
    const s = endpoint(l.source, i)
    const t = endpoint(l.target, i)
    const c = l.c || (l.weight != null ? zero : null)
    if (!c) throw new ArchiveError(`link ${i} has neither components nor weight`)
    if (c.length !== components.length || !c.every(Number.isFinite))
      throw new ArchiveError(
        `link ${i} has c=${JSON.stringify(c)}, expected ${components.length} numbers [${components.join(', ')}]`
      )
    return { source: s, target: t, c: [...c], weight: l.weight != null ? l.weight : componentWeight(c, weights, components) }
  })
  if (links.length && !links.some((l) => l.weight > 0))
    throw new ArchiveError('no link carries any weight: the walk would have no paths')
  return {
    nodes,
    links,
    genres: raw.genres || [],
    meta: { ...(raw.meta || {}), components, linkWeights: weights },
  }
}

/** Weight of a component vector `c` under per-kind weights `w`. */
export function componentWeight(c, w = DEFAULT_LINK_WEIGHTS, components = COMPONENTS_BY_FORMAT[2]) {
  let sum = 0
  for (let i = 0; i < components.length; i++) sum += (c[i] || 0) * (w[components[i]] || 0)
  return sum
}

/**
 * What an archive is, in one object — for the panel, the scripts and CI.
 * Throws ArchiveError exactly when hydrateGraph would.
 */
export function describeArchive(raw) {
  const g = hydrateGraph(raw)
  return {
    format: g.meta.format ?? null,
    components: g.meta.components,
    linkWeights: g.meta.linkWeights,
    tracks: g.nodes.length,
    links: g.links.length,
    declaredLinks: g.meta.edges ?? null,
    updated: g.meta.updated ?? null,
  }
}

async function fetchJson(url, timeoutMs) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null
  try {
    const r = await fetch(url, { signal: ctrl ? ctrl.signal : undefined, cache: 'no-cache' })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    return await r.json()
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Load the archive: remote first (so the radio follows the Atlas without a
 * redeploy), vendored copy as the fallback. Never throws when at least one of
 * the two answers.
 * @returns {Promise<{graph: object, index: object, source: 'remote'|'local', notice: string}>}
 */
export async function loadArchive({ remote, local = LOCAL_GRAPH_URL, timeoutMs = 5000 } = {}) {
  const override =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('graph') : null
  const remoteUrl = override || remote || REMOTE_GRAPH_URL
  const attempts = [
    { url: remoteUrl, source: 'remote' },
    { url: local, source: 'local' },
  ].filter((a, i, arr) => a.url && arr.findIndex((b) => b.url === a.url) === i)

  let lastErr = null
  for (const a of attempts) {
    try {
      const raw = await fetchJson(a.url, timeoutMs)
      // Throws ArchiveError for an archive this radio cannot read: better the
      // bundled snapshot, said out loud, than the live one walked wrong.
      const graph = hydrateGraph(raw)
      return {
        graph,
        index: buildIndex(graph),
        source: a.source,
        notice:
          a.source === 'local' && lastErr
            ? lastErr instanceof ArchiveError
              ? 'live archive in a shape this version cannot walk — using the bundled snapshot'
              : 'live archive unreachable — using the bundled snapshot'
            : '',
      }
    } catch (e) {
      if (e instanceof ArchiveError) console.warn(`archive at ${a.url} refused: ${e.message}`)
      lastErr = e
    }
  }
  throw new Error(`no archive available (${lastErr ? lastErr.message : 'unknown error'})`)
}

/**
 * Read-only index over the graph. `neighbours` is sorted by descending weight,
 * which lets the walker cut the candidate pool cheaply.
 * Each neighbour entry: { id, w, c } — `c` is kept so rules (and the "why did
 * this play" caption) can tell a shared artist from a shared genre.
 */
export function buildIndex(graph) {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const neighbours = new Map(graph.nodes.map((n) => [n.id, []]))
  const merge = (a, b, w, c) => {
    const list = neighbours.get(a)
    if (!list) return
    const prev = list.find((e) => e.id === b)
    if (prev) {
      prev.w += w
      prev.c = prev.c.map((v, i) => v + c[i])
    } else {
      list.push({ id: b, w, c: [...c] })
    }
  }
  for (const l of graph.links) {
    if (!(l.weight > 0)) continue
    merge(l.source, l.target, l.weight, l.c)
    merge(l.target, l.source, l.weight, l.c)
  }
  for (const list of neighbours.values()) list.sort((x, y) => y.w - x.w)

  const byGenre = new Map()
  for (const n of graph.nodes) {
    const g = n.genre || 'unknown'
    if (!byGenre.has(g)) byGenre.set(g, [])
    byGenre.get(g).push(n)
  }
  for (const list of byGenre.values()) list.sort((a, b) => (b.degree || 0) - (a.degree || 0))

  const maxDegree = Math.max(1, ...graph.nodes.map((n) => n.degree || 0))
  const maxBpm = Math.max(1, ...graph.nodes.map((n) => n.bpm || 0))

  return {
    graph,
    nodes: graph.nodes,
    byId,
    neighbours,
    byGenre,
    maxDegree,
    maxBpm,
    genres: graph.genres,
    meta: graph.meta,
    node: (id) => byId.get(id) || null,
    neighboursOf: (id) => neighbours.get(id) || [],
  }
}

/** Loose search over title / artist / remixer — used by the seed picker. */
export function searchTracks(index, query, limit = 12) {
  const q = norm(query)
  if (q.length < 2) return []
  const hits = []
  for (const n of index.nodes) {
    const title = norm(n.title)
    const artists = norm((n.artists || [n.artist]).join(' '))
    let score = 0
    if (title.startsWith(q)) score = 5
    else if (title.includes(q)) score = 4
    else if (artists.startsWith(q)) score = 3
    else if (artists.includes(q)) score = 2
    if (!score) continue
    hits.push({ node: n, score: score + Math.min(0.9, (n.degree || 0) / index.maxDegree) })
  }
  hits.sort((a, b) => b.score - a.score)
  return hits.slice(0, limit).map((h) => h.node)
}

export const norm = (s) =>
  (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()

/** Total archive listening time, for the "this station holds N hours" line. */
export function archiveDuration(index) {
  const sec = index.nodes.reduce((s, n) => s + (n.duration_sec || 0), 0)
  return { seconds: sec, hours: Math.round(sec / 3600) }
}
