/* ----------------------------------------------------------------------------
   core/layout.js — where each track sits on the map.

   The archive carries no coordinates: New Release Atlas lays its map out in the
   browser with a force simulation. The radio does the same, with the SAME
   forces and constants (new-release-atlas: src/MusicNetwork.jsx and
   src/graph/layout.js), so the map behind the radio's route has the shape the
   Atlas shows — genre islands packed by size, artists kept together — rather
   than a look-alike. Only d3-force is used; no d3 drawing, no zoom library.

   As on the Atlas, the genre territories are packed into the SCREEN: graph
   units are screen pixels at zoom 1, so a portrait phone gets a tall map and a
   wide window a wide one (`resize`). A phone-sized screen also gets the Atlas's
   phone rules: smaller discs and tighter padding, so the islands stay apart.

   The simulation is stepped by the caller (a few ticks per frame), so opening
   the map never blocks the music, and the layout is kept per archive: the
   second time the map opens it is already there.
   -------------------------------------------------------------------------- */

import {
  forceSimulation,
  forceLink,
  forceManyBody,
  forceX,
  forceY,
  forceCollide,
} from 'd3-force'

// The Atlas's own numbers (new-release-atlas: src/MusicNetwork.jsx).
const R_RANGE = { mobile: [3, 8], desktop: [3, 12] }
const COLLIDE_PAD = { mobile: 1.5, desktop: 2.0 }
const JITTER = { mobile: 1, desktop: 4 }

/** Node radius: square-root scale of the degree, as on the Atlas. */
export function radiusFor(degree, maxDegree, mobile = false) {
  const [lo, hi] = R_RANGE[mobile ? 'mobile' : 'desktop']
  const d = Math.max(1, degree || 1)
  const t = (Math.sqrt(d) - 1) / Math.max(1e-9, Math.sqrt(Math.max(1, maxDegree)) - 1)
  return lo + (hi - lo) * Math.min(1, t)
}

// Deterministic 0..1 jitter from an id: unequal discs pack organically
// instead of into a hexagonal lattice.
function hashJitter(id) {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0
  return ((h >>> 0) % 1000) / 1000
}

// Pull every node sharing a key toward the key's centroid.
function clusterForce(keyFn, strength, groupScale) {
  let groups = []
  function force(alpha) {
    for (const arr of groups) {
      if (arr.length < 2) continue
      const k = strength * (groupScale ? groupScale(arr.length) : 1) * alpha
      let cx = 0
      let cy = 0
      for (const n of arr) {
        cx += n.x
        cy += n.y
      }
      cx /= arr.length
      cy /= arr.length
      for (const n of arr) {
        n.vx += (cx - n.x) * k
        n.vy += (cy - n.y) * k
      }
    }
  }
  force.initialize = (nodes) => {
    const m = new Map()
    for (const n of nodes) {
      const key = keyFn(n)
      if (!m.has(key)) m.set(key, [])
      m.get(key).push(n)
    }
    groups = [...m.values()]
  }
  return force
}

/**
 * Artist links form a full clique per artist; above `maxClique` tracks only a
 * ring with chords is kept for the link force and the drawing (the walk still
 * reads every link — this only shapes the picture). Same rule as the Atlas.
 */
function sparseArtistDrops(nodes, links, { maxClique = 5, k = 2 } = {}) {
  const idx = new Map(nodes.map((n, i) => [n.id, i]))
  const groups = new Map()
  nodes.forEach((n, i) => {
    for (const a of new Set(n.artists || [n.artist])) {
      if (!groups.has(a)) groups.set(a, [])
      groups.get(a).push(i)
    }
  })
  const key = (a, b) => (a < b ? a * 1e6 + b : b * 1e6 + a)
  const keep = new Set()
  let big = false
  for (const ids of groups.values()) {
    if (ids.length <= maxClique) {
      for (let i = 0; i < ids.length; i++)
        for (let j = i + 1; j < ids.length; j++) keep.add(key(ids[i], ids[j]))
      continue
    }
    big = true
    const first = (i) => Math.min(...(nodes[i].playlists || [0]))
    const ord = [...ids].sort((a, b) => first(a) - first(b) || (nodes[a].id < nodes[b].id ? -1 : 1))
    for (let i = 0; i < ord.length; i++)
      for (let s = 1; s <= k; s++) keep.add(key(ord[i], ord[(i + s) % ord.length]))
  }
  const drops = new Set()
  if (!big) return drops
  links.forEach((l, li) => {
    const c = l.c || []
    if (!(c[0] > 0) || (c[1] || 0) + (c[2] || 0) > 0) return
    if (!keep.has(key(idx.get(l.source), idx.get(l.target)))) drops.add(li)
  })
  return drops
}

// Genre territories with an area proportional to their size, laid out around
// the centre without overlaps (a small deterministic simulation of its own).
function packGenreAnchors(genres, counts, DIMS) {
  const cx = DIMS.w / 2
  const cy = DIMS.h / 2
  const GOLD = Math.PI * (3 - Math.sqrt(5))
  const a = genres.map((g, i) => ({
    genre: g,
    r: Math.sqrt(Math.max(1, counts[g] || 1)),
    x: cx + 14 * Math.sqrt(i + 0.5) * Math.cos(i * GOLD),
    y: cy + 14 * Math.sqrt(i + 0.5) * Math.sin(i * GOLD),
  }))
  const sim = forceSimulation(a)
    .force('collide', forceCollide((d) => d.r + 6).iterations(6))
    .force('x', forceX(cx).strength(0.045))
    .force('y', forceY(cy).strength(0.045))
    .stop()
  for (let i = 0; i < 320; i++) sim.tick()
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const d of a) {
    minX = Math.min(minX, d.x - d.r)
    maxX = Math.max(maxX, d.x + d.r)
    minY = Math.min(minY, d.y - d.r)
    maxY = Math.max(maxY, d.y + d.r)
  }
  const margin = Math.min(DIMS.w, DIMS.h) * 0.1
  let sx = (DIMS.w - 2 * margin) / Math.max(1, maxX - minX)
  let sy = (DIMS.h - 2 * margin) / Math.max(1, maxY - minY)
  const RATIO = 1.7
  if (sx > sy * RATIO) sx = sy * RATIO
  if (sy > sx * RATIO) sy = sx * RATIO
  const bcx = (minX + maxX) / 2
  const bcy = (minY + maxY) / 2
  const m = new Map()
  for (const d of a) m.set(d.genre, { x: cx + (d.x - bcx) * sx, y: cy + (d.y - bcy) * sy })
  return m
}

const cache = new WeakMap()

/**
 * The map of an archive index: `nodes` (layout nodes with x, y, r), `byId`,
 * the `links` worth drawing (source/target are layout nodes), `hiddenById`
 * (the thinned-out artist links of each node, drawn only when it is in focus),
 * and the controls:
 *   resize(w, h, mobile)  pack the genres into this screen; re-settles
 *   setBoost(ids, extra)  extra collision room for emphasized nodes
 *   reheat(alpha)         let the layout move again
 *   tick(n)               advance; true once settled
 * One per index; a second call returns the same object.
 */
export function atlasLayout(index) {
  const hit = cache.get(index)
  if (hit) return hit

  const src = index.nodes
  const genres = index.genres && index.genres.length ? index.genres : [...index.byGenre.keys()]
  const counts = {}
  for (const n of src) counts[n.genre] = (counts[n.genre] || 0) + 1

  let dims = { w: 1200, h: 900 }
  let mobile = false
  let anchors = packGenreAnchors(genres, counts, dims)
  const anchor = (g) => anchors.get(g) || { x: dims.w / 2, y: dims.h / 2 }
  let boost = null // { ids: Set, extra }
  let ticks = 0

  // Simulation nodes are our own objects: the archive's are left untouched.
  const place = (n) => {
    const a = anchor(n.genre)
    const ang = hashJitter(n.id) * Math.PI * 2
    const rad = 6 + 30 * hashJitter(n.id + ':r')
    n.x = a.x + Math.cos(ang) * rad
    n.y = a.y + Math.sin(ang) * rad
    n.vx = 0
    n.vy = 0
  }
  const nodes = src.map((n, i) => {
    const d = {
      id: n.id,
      i,
      genre: n.genre,
      artist: n.artist,
      title: n.title,
      degree: n.degree || 0,
      r: radiusFor(n.degree, index.maxDegree, false),
    }
    place(d)
    return d
  })
  const byId = new Map(nodes.map((n) => [n.id, n]))

  const all = index.graph.links
  const drops = sparseArtistDrops(src, all)
  const links = []
  const hiddenById = new Map()
  all.forEach((l, li) => {
    if (!(l.weight > 0)) return
    if (drops.has(li)) {
      const h = { source: byId.get(l.source), target: byId.get(l.target), weight: l.weight }
      for (const id of [l.source, l.target]) {
        if (!hiddenById.has(id)) hiddenById.set(id, [])
        hiddenById.get(id).push(h)
      }
      return
    }
    links.push({ source: l.source, target: l.target, weight: l.weight, c: l.c })
  })

  const artistDeg = new Map()
  for (const l of links) {
    if ((l.c[0] || 0) > 0) {
      artistDeg.set(l.source, (artistDeg.get(l.source) || 0) + 1)
      artistDeg.set(l.target, (artistDeg.get(l.target) || 0) + 1)
    }
  }
  const cliqueNorm = (d) => {
    if ((d.c[0] || 0) <= 0) return 1
    const s = d.source.id ?? d.source
    const t = d.target.id ?? d.target
    return 1 / Math.sqrt(Math.max(1, Math.max(artistDeg.get(s) || 1, artistDeg.get(t) || 1)))
  }
  const sameGenre = (l) => l.source.genre === l.target.genre
  const collideRadius = (d) =>
    d.r +
    COLLIDE_PAD[mobile ? 'mobile' : 'desktop'] +
    hashJitter(d.id) * JITTER[mobile ? 'mobile' : 'desktop'] +
    (boost && boost.ids.has(d.id) ? boost.extra : 0)

  const collide = forceCollide().radius(collideRadius).strength(1).iterations(3)
  const sim = forceSimulation(nodes)
    .force(
      'link',
      forceLink(links)
        .id((d) => d.id)
        .distance((d) => (55 / (0.4 + d.weight * 0.22)) * (sameGenre(d) ? 0.7 : 2.4))
        .strength((d) => Math.min(1, d.weight * 0.1) * (sameGenre(d) ? 1.6 : 0.12) * cliqueNorm(d))
    )
    .force('charge', forceManyBody().strength(-34))
    .force('x', forceX((d) => anchor(d.genre).x).strength(0.26))
    .force('y', forceY((d) => anchor(d.genre).y).strength(0.26))
    .force('genreCohesion', clusterForce((n) => n.genre, 0.06))
    .force(
      'artistCohesion',
      clusterForce((n) => n.genre + '|' + n.artist, 0.15, (k) => 1 / Math.sqrt(Math.max(1, k / 2)))
    )
    .force('collide', collide)
    .stop()

  const map = {
    nodes,
    byId,
    // after forceLink has run, source/target are the node objects themselves
    links,
    hiddenById,
    settled: false,
    get dims() {
      return dims
    },
    get mobile() {
      return mobile
    },
    resize(w, h, isMobile) {
      w = Math.round(w)
      h = Math.round(h)
      if (w < 50 || h < 50) return
      if (w === dims.w && h === dims.h && isMobile === mobile) return
      dims = { w, h }
      anchors = packGenreAnchors(genres, counts, dims)
      if (isMobile !== mobile) {
        mobile = isMobile
        for (const n of nodes) n.r = radiusFor(n.degree, index.maxDegree, mobile)
      }
      sim.force('x', forceX((d) => anchor(d.genre).x).strength(0.26))
      sim.force('y', forceY((d) => anchor(d.genre).y).strength(0.26))
      collide.radius(collideRadius)
      if (ticks === 0) {
        // never laid out yet: start from the anchors of THIS screen
        for (const n of nodes) place(n)
        sim.alpha(1)
      } else {
        sim.alpha(Math.max(sim.alpha(), 0.3))
      }
      map.settled = false
    },
    setBoost(ids, extra) {
      const same =
        (!boost && !ids) ||
        (boost && ids && boost.extra === extra && boost.ids.size === ids.size && [...ids].every((id) => boost.ids.has(id)))
      if (same) return false
      boost = ids ? { ids, extra } : null
      collide.radius(collideRadius)
      return true
    },
    reheat(alpha) {
      sim.alpha(Math.max(sim.alpha(), alpha))
      map.settled = false
    },
    tick(n = 1) {
      if (map.settled) return true
      for (let i = 0; i < n; i++) {
        sim.tick()
        ticks++
        if (sim.alpha() < sim.alphaMin()) {
          map.settled = true
          break
        }
      }
      return map.settled
    },
  }
  cache.set(index, map)
  return map
}
