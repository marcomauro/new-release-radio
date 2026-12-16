/* ----------------------------------------------------------------------------
   core/layout.js — where each track sits on the map.

   The archive carries no coordinates: New Release Atlas lays its map out in the
   browser with a force simulation. The radio does the same, with the SAME
   forces and constants (new-release-atlas: src/MusicNetwork.jsx and
   src/graph/layout.js), so the map behind the radio's route has the shape the
   Atlas shows — genre islands packed by size, artists kept together — rather
   than a look-alike. Only d3-force is used; no d3 drawing, no zoom library.

   The simulation is stepped by the caller (a few ticks per frame), so opening
   the map never blocks the music, and the settled layout is kept per archive:
   the second time the map opens it is already there.
   -------------------------------------------------------------------------- */

import {
  forceSimulation,
  forceLink,
  forceManyBody,
  forceX,
  forceY,
  forceCollide,
} from 'd3-force'

// Graph units. Only the proportions matter: the view fits whatever comes out.
const DIMS = { w: 1200, h: 900 }
const R_MIN = 3
const R_MAX = 10
const COLLIDE_PAD = 1.8

/** Node radius in graph units: square-root of the degree, as on the Atlas. */
export function radiusFor(degree, maxDegree) {
  const d = Math.max(1, degree || 1)
  const t = (Math.sqrt(d) - 1) / Math.max(1e-9, Math.sqrt(Math.max(1, maxDegree)) - 1)
  return R_MIN + (R_MAX - R_MIN) * Math.min(1, t)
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
function packGenreAnchors(genres, counts) {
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
 * The map of an archive index: `nodes` (the archive's tracks with x, y, r),
 * `byId`, the `links` worth drawing ({ s, t } node pairs), and `tick(n)` to
 * advance the layout — it returns true once the layout has settled. One per
 * index; a second call returns the same object, settled or still moving.
 */
export function atlasLayout(index) {
  const hit = cache.get(index)
  if (hit) return hit

  const src = index.nodes
  const genres = index.genres && index.genres.length ? index.genres : [...index.byGenre.keys()]
  const counts = {}
  for (const n of src) counts[n.genre] = (counts[n.genre] || 0) + 1
  const anchors = packGenreAnchors(genres, counts)
  const anchor = (g) => anchors.get(g) || { x: DIMS.w / 2, y: DIMS.h / 2 }

  // Simulation nodes are our own objects: the archive's are left untouched.
  const nodes = src.map((n, i) => {
    const a = anchor(n.genre)
    const ang = hashJitter(n.id) * Math.PI * 2
    const rad = 6 + 30 * hashJitter(n.id + ':r')
    return {
      id: n.id,
      i,
      genre: n.genre,
      artist: n.artist,
      degree: n.degree || 0,
      r: radiusFor(n.degree, index.maxDegree),
      x: a.x + Math.cos(ang) * rad,
      y: a.y + Math.sin(ang) * rad,
    }
  })
  const byId = new Map(nodes.map((n) => [n.id, n]))

  const all = index.graph.links
  const drops = sparseArtistDrops(src, all)
  const links = []
  all.forEach((l, li) => {
    if (drops.has(li) || !(l.weight > 0)) return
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
    .force(
      'collide',
      forceCollide()
        .radius((d) => d.r + COLLIDE_PAD + hashJitter(d.id) * 3)
        .strength(1)
        .iterations(3)
    )
    .stop()

  const map = {
    nodes,
    byId,
    // after forceLink has run, source/target are the node objects themselves
    links,
    settled: false,
    tick(n = 1) {
      if (map.settled) return true
      for (let i = 0; i < n; i++) {
        sim.tick()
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
