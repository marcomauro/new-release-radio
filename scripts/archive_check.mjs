#!/usr/bin/env node
/* ----------------------------------------------------------------------------
   archive_check.mjs — can this radio walk this Atlas archive?

   The radio inherits its graph from New Release Atlas: the map, the links and
   the kinds of link are all decided there, and the radio reads them at runtime.
   In December 2026 the Atlas changed the shape of a link (format 3: no more
   "same playlist" component) and the radio kept "working" — it loaded, it
   played — while every single step was a jump across the archive, because a
   3-component link weighed NaN. Nothing failed; the smoke test printed stats.

   This is the check that would have failed. It runs the archive through the
   radio's OWN loader and walker (no reimplementation to drift) and asserts:

     1. the format is understood: component list known or declared, every link
        has exactly that many components, every endpoint exists;
     2. the archive agrees with itself: link and track counts match meta, every
        kind the Atlas weighs is a kind its links carry, and vice versa;
     3. every kind of link actually occurs and carries weight;
     4. the walk stays on the graph: every preset, from many seeds, almost never
        has to jump.

     node scripts/archive_check.mjs                         # public/graph.json
     node scripts/archive_check.mjs --graph ../new-release-atlas/public/graph.json
     node scripts/archive_check.mjs --url https://marcomauro.github.io/new-release-atlas/graph.json
     node scripts/archive_check.mjs --live                  # the URL the app fetches

   Exit code 0 = the radio walks it; 1 = it does not (the reason is printed).
   -------------------------------------------------------------------------- */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { hydrateGraph, buildIndex, describeArchive, REMOTE_GRAPH_URL } from '../src/core/graph.js'
import { createStation } from '../src/core/walker.js'
import { PRESETS, linkKindsFor } from '../src/core/rules.js'

const here = dirname(fileURLToPath(import.meta.url))
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : null
}

const SEEDS = 24
const STEPS = 200
const MAX_JUMP = 0.02

let failed = 0
const ok = (msg) => console.log(`✓ ${msg}`)
const fail = (msg) => {
  failed++
  console.log(`✗ ${msg}`)
}

async function load() {
  const url = process.argv.includes('--live') ? REMOTE_GRAPH_URL : arg('url')
  if (url) {
    const r = await fetch(url, { cache: 'no-store' })
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${url}`)
    return { raw: await r.json(), origin: url }
  }
  const path = resolve(arg('graph') || resolve(here, '..', 'public/graph.json'))
  return { raw: JSON.parse(readFileSync(path, 'utf8')), origin: path }
}

const { raw, origin } = await load()
console.log(`— ${origin}`)

// 1. the format ---------------------------------------------------------------
let info
try {
  info = describeArchive(raw)
} catch (e) {
  fail(`not readable by this radio: ${e.message}`)
  process.exit(1)
}
ok(
  `format ${info.format ?? '(none)'} · c = [${info.components.join(', ')}] · ` +
    `weights ${info.components.map((k) => `${k} ${info.linkWeights[k]}`).join(' · ')}`
)

// 2. the archive agrees with itself ------------------------------------------
const meta = raw.meta || {}
if (meta.edges != null && meta.edges !== info.links) fail(`meta.edges says ${meta.edges}, the file has ${info.links} links`)
else ok(`${info.links} links`)
if (meta.unique_tracks != null && meta.unique_tracks !== info.tracks)
  fail(`meta.unique_tracks says ${meta.unique_tracks}, the file has ${info.tracks} tracks`)
else ok(`${info.tracks} tracks · updated ${info.updated ?? '?'}`)

const ids = new Set()
const missing = []
for (const n of raw.nodes) {
  if (ids.has(n.id)) fail(`track ${n.id} appears twice`)
  ids.add(n.id)
  for (const f of ['id', 'title', 'artist', 'genre']) if (n[f] == null || n[f] === '') missing.push(`${n.id || '?'}.${f}`)
}
if (missing.length) fail(`${missing.length} required track fields missing (${missing.slice(0, 5).join(', ')}…)`)
else ok('every track has id, title, artist, genre')

const weighed = Object.keys(meta.linkWeights || {})
const extra = weighed.filter((k) => !info.components.includes(k))
const unweighed = info.components.filter((k) => meta.linkWeights && !weighed.includes(k))
if (extra.length) fail(`the Atlas weighs kinds its links do not carry: ${extra.join(', ')}`)
if (unweighed.length) fail(`kinds carried by the links but not weighed by the Atlas: ${unweighed.join(', ')}`)
if (!extra.length && !unweighed.length) ok('meta.linkWeights and the link components name the same kinds')

// 3. every kind occurs --------------------------------------------------------
const graph = hydrateGraph(raw)
const counts = info.components.map((_, i) => graph.links.filter((l) => l.c[i] > 0).length)
info.components.forEach((k, i) => {
  if (!counts[i]) fail(`no link of kind "${k}"`)
})
if (counts.every((c) => c > 0)) ok(`links by kind: ${info.components.map((k, i) => `${k} ${counts[i]}`).join(' · ')}`)

// 4. the walk stays on the graph ---------------------------------------------
const index = buildIndex(graph)
const unlabelled = linkKindsFor(index).filter((k) => k.label.startsWith('Link · '))
if (unlabelled.length)
  console.log(`  note: kinds new to this build, walked under a generic label: ${unlabelled.map((k) => k.id).join(', ')}`)

const seeds = index.nodes.filter((_, i) => i % Math.max(1, Math.floor(index.nodes.length / SEEDS)) === 0).slice(0, SEEDS)
for (const p of PRESETS) {
  let steps = 0
  let jumps = 0
  for (const seed of seeds) {
    const st = createStation({ index, ruleset: p, seedNode: seed, lookahead: 1 })
    for (let i = 0; i < STEPS; i++) {
      const { why } = st.advance()
      steps++
      if (why.kind === 'jump') jumps++
    }
  }
  const rate = jumps / steps
  const line = `preset ${p.label.padEnd(10)} jumps ${(rate * 100).toFixed(1)}% of ${steps} steps`
  if (rate > MAX_JUMP) fail(`${line} (max ${MAX_JUMP * 100}%): the walk is not following the graph`)
  else ok(line)
}

console.log(failed ? `\n${failed} problem(s): the radio cannot walk this archive as the Atlas means it` : '\nthe radio walks this archive')
process.exit(failed ? 1 : 0)
