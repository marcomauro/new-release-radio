#!/usr/bin/env node
/* ----------------------------------------------------------------------------
   rules_check.mjs — does every control in the panel actually move the walk?

   A slider that changes nothing is worse than no slider: it teaches the
   listener that the rules are decoration. Two of them were exactly that —
   "Freshness" was a constant for the first 120 steps (noRepeat had already
   removed everything it could have told apart) and "Genre stretch" stopped at 6
   whatever it said, behind a cap the panel did not show.

   So each control is turned from one end to the other on the same seeds, and
   the statistic it claims to drive must move the right way, by a margin. The
   walk is deterministic, so this is a test, not a sample.

     node scripts/rules_check.mjs            # assert
     node scripts/rules_check.mjs --table    # also print the numbers
     node scripts/rules_check.mjs --graph /path/to/graph.json

   Runs on the vendored archive (public/graph.json) by default, no browser. The
   link sliders are the archive's own kinds of link, so a kind the Atlas adds or
   drops is checked (or no longer checked) without touching this file.
   -------------------------------------------------------------------------- */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { hydrateGraph, buildIndex } from '../src/core/graph.js'
import { createStation } from '../src/core/walker.js'
import { DEFAULT_RULESET, PRESETS, genreRunCapFor, linkKindsFor } from '../src/core/rules.js'

const here = dirname(fileURLToPath(import.meta.url))
const gi = process.argv.indexOf('--graph')
const graphPath = gi > 0 ? resolve(process.argv[gi + 1]) : resolve(here, '..', 'public/graph.json')
const index = buildIndex(hydrateGraph(JSON.parse(readFileSync(graphPath, 'utf8'))))
const table = process.argv.includes('--table')

const SEEDS = index.nodes.filter((_, i) => i % 53 === 0).slice(0, 20)
const STEPS = 150
const MOOD = ['energy', 'valence', 'danceability', 'acousticness', 'instrumentalness']

/** Walk STEPS from every seed and measure what the controls claim to change. */
function measure(rs) {
  const m = { steps: 0, kinds: {}, genreChanges: 0, maxRun: 0, overRun: 0, mood: 0, era: 0, degree: 0, bridging: 0, revisit: 0, back: 0, seedOk: 0, maxCredit: 0, relaxed: 0, leadRecent: 0 }
  for (const seed of SEEDS) {
    const st = createStation({ index, ruleset: rs, seedNode: seed, lookahead: 1 })
    if (st.current && st.current.id === seed.id) m.seedOk++
    const seen = new Set([seed.id])
    const recent = [seed]
    let prev = seed
    let run = 1
    for (let i = 0; i < STEPS; i++) {
      const { node: n, why } = st.advance()
      m.kinds[why.kind] = (m.kinds[why.kind] || 0) + 1
      if (/ back$/.test(why.text)) m.back++
      if (why.relaxed) m.relaxed++
      if (recent.slice(-3).some((t) => t.artist === n.artist)) m.leadRecent++
      // the most any one credited artist appears in the last ten tracks
      recent.push(n)
      if (recent.length > 10) recent.shift()
      const credits = new Map()
      for (const t of recent) for (const a of new Set(t.artists || [t.artist])) credits.set(a, (credits.get(a) || 0) + 1)
      m.maxCredit = Math.max(m.maxCredit, ...credits.values())
      if (n.genre !== prev.genre) {
        m.genreChanges++
        if (run > rs.targets.genreRun) m.overRun++
        run = 1
      } else m.maxRun = Math.max(m.maxRun, ++run)
      m.mood += MOOD.reduce((s, d) => s + Math.abs((n[d] ?? 0.5) - (prev[d] ?? 0.5)), 0) / MOOD.length
      m.era += Math.abs((n.era_norm ?? 0.5) - (prev.era_norm ?? 0.5))
      m.degree += (n.degree || 0) / index.maxDegree
      m.bridging += n.bridging || 0
      const nbs = index.neighboursOf(n.id)
      m.revisit += nbs.filter((x) => seen.has(x.id)).length / Math.max(1, nbs.length)
      seen.add(n.id)
      prev = n
      m.steps++
    }
  }
  const per = (v) => v / m.steps
  const kinds = {}
  for (const k of KINDS) kinds[k.stat] = per(m.kinds[k.stat] || 0)
  return {
    ...kinds,
    jump: per(m.kinds.jump || 0),
    back: per(m.back),
    genreChange: per(m.genreChanges),
    maxRun: m.maxRun,
    overRun: per(m.overRun),
    maxCredit: m.maxCredit,
    relaxed: per(m.relaxed),
    leadRecent: per(m.leadRecent),
    mood: per(m.mood),
    era: per(m.era),
    degree: per(m.degree),
    bridging: per(m.bridging),
    revisit: per(m.revisit),
    seedOk: m.seedOk / SEEDS.length,
  }
}

/**
 * Skip memory only acts on skips, so it gets a walk of its own: the listener
 * skips one track in three, and the statistic is how often a later pick is by
 * an artist already skipped in this session (the skipped track itself cannot
 * come back anyway: noRepeat).
 */
function skipped(rs) {
  let n = 0
  let back = 0
  for (const seed of SEEDS) {
    const st = createStation({ index, ruleset: rs, seedNode: seed, lookahead: 1 })
    const gone = new Set()
    for (let i = 0; i < STEPS; i++) {
      const skip = i % 3 === 0
      if (skip) gone.add(st.current.artist)
      const { node } = skip ? st.skip() : st.advance()
      n++
      if (gone.has(node.artist)) back++
    }
  }
  return { skippedBack: back / n }
}

// The caption kind each link kind produces (walker.js explainLink).
const STAT = { artist: 'artist', primary: 'genre', secondary: 'genre2', playlist: 'playlist' }
const KINDS = linkKindsFor(index).map((k) => ({ ...k, stat: STAT[k.id] || k.id }))

const D = DEFAULT_RULESET
const w = (id, v) => ({ ...D, weights: { ...D.weights, [id]: v } })
const links = (l) => ({ ...D, links: l })
const gap = (g) => ({ ...D, limits: { ...D.limits, artistGap: g } })
const stretch = (g) => ({ ...D, targets: { ...D.targets, genreRun: g }, limits: { ...D.limits, genreRunMax: genreRunCapFor(g) } })

/** One case per kind of link in the archive: that kind off, then dominant. */
function linkCases() {
  const atlas = Object.fromEntries(KINDS.map((k) => [k.id, index.meta.linkWeights[k.id]]))
  return KINDS.map((k) => [
    `Link · ${k.label.toLowerCase()}`,
    links({ ...atlas, [k.id]: 0 }),
    links({ ...atlas, [k.id]: 5 }),
    k.stat,
    +1,
    k.id === 'artist' ? 0.4 : 0.2,
  ])
}

// [control, low ruleset, high ruleset, statistic, direction, minimum change]
const CASES = [
  ['Variety (temperature)', { ...D, temperature: 0 }, { ...D, temperature: 1 }, 'artist', -1, 0.08],
  ['Memory (window)', { ...D, window: 1 }, { ...D, window: 6 }, 'back', +1, 0.1],
  ['Genre stretch', stretch(1), stretch(14), 'genreChange', -1, 0.3],
  ['Genre stretch reaches long runs', stretch(4), stretch(14), 'maxRun', +1, 4],
  // Share of picks whose lead artist is one of the three just played: ~16% at
  // 1 (never back to back, nothing more), 0 from 3 up.
  ['Artist spacing', gap(1), gap(20), 'leadRecent', -1, 0.08],
  ...linkCases(),
  ['Graph affinity', w('affinity', 0), w('affinity', 1.5), 'artist', +1, 0.2],
  // Stretches that outlast the target genre run. Not the longest one: since the
  // Atlas links same-genre tracks by mood (format 3) a rare run still reaches
  // the cap at full inertia, while the long runs as a whole all but vanish.
  ['Genre inertia', w('genreInertia', 0), w('genreInertia', 1.5), 'overRun', -1, 0.02],
  // Since format 3 the Atlas's own links already join tracks of similar mood,
  // so the slider works on top of that. Scored as 1 − gap it used a fifth of
  // its range and its margin shrank with every rule that smoothed the walk
  // (0.025, then 0.014 once affinity weighed in full); scored over MOOD_SPAN it
  // takes ~45% off the mood change, a drop of ~0.038 on these seeds.
  ['Mood continuity', w('moodContinuity', 0), w('moodContinuity', 1.5), 'mood', -1, 0.02],
  ['Exploration', w('freshness', 0), w('freshness', 1.5), 'revisit', -1, 0.02],
  ['Centrality', w('centrality', 0), w('centrality', 1.5), 'degree', +1, 0.05],
  ['Bridge bonus', w('bridge', 0), w('bridge', 1.5), 'bridging', +1, 0.03],
  ['Era continuity', w('eraContinuity', 0), w('eraContinuity', 1.5), 'era', -1, 0.1],
  // ~0.046 → ~0.008 on these seeds; a dead slider would not move it at all.
  ['Skip memory', w('skipMemory', 0), w('skipMemory', 1.5), 'skippedBack', -1, 0.02, skipped],
]

let failed = 0
const fmt = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(3))
for (const [name, lo, hi, stat, dir, min, by = measure] of CASES) {
  const a = by(lo)[stat]
  const b = by(hi)[stat]
  const moved = (b - a) * dir
  const pass = moved >= min
  if (!pass) failed++
  console.log(`${pass ? '✓' : '✗'} ${name.padEnd(32)} ${stat.padEnd(12)} ${fmt(a).padStart(6)} → ${fmt(b).padStart(6)}${pass ? '' : `  (wanted ${dir > 0 ? '+' : '−'}${min})`}`)
}

// Every preset starts where it was asked to, stays on the graph, and keeps
// any one credited artist to its quota.
const byPreset = PRESETS.map((p) => [p, measure(p)])
for (const [p, s] of byPreset) {
  const quota = p.limits.creditMaxInWindow
  const ok = s.seedOk === 1 && s.jump < 0.02 && s.maxCredit <= quota && s.relaxed < 0.02
  if (!ok) failed++
  console.log(
    `${ok ? '✓' : '✗'} preset ${p.label.padEnd(25)} starts on its seed ${s.seedOk === 1 ? 'always' : `${(s.seedOk * 100).toFixed(0)}%`}` +
      ` · jumps ${(s.jump * 100).toFixed(1)}% · relaxed ${(s.relaxed * 100).toFixed(1)}% · one artist ≤ ${s.maxCredit} of 10 (quota ${quota})`
  )
}
if (table) {
  console.log('')
  for (const [p, s] of byPreset)
    console.log(p.id.padEnd(7), Object.entries(s).map(([k, v]) => `${k} ${fmt(v)}`).join(' · '))
}

console.log(failed ? `\n${failed} control(s) did not move the walk` : '\nevery control moves the walk')
process.exit(failed ? 1 : 0)
