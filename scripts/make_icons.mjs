#!/usr/bin/env node
/* ----------------------------------------------------------------------------
   make_icons.mjs — regenerate every app icon from one SVG source.

   The motif is the New Release Atlas graph — same nodes, same genre palette —
   on the Atlas paper colour (#f4f1ea) rather than its ink: one family, two
   apps. What makes it the *Radio* is the hub: a play mark in the central node
   and broadcast rings spreading from it. Keeping the source here means the
   icons can be re-rendered instead of being binaries nobody can edit.

     node scripts/make_icons.mjs

   The artwork is drawn on a 512-unit canvas (not the old 64-unit one), so
   strokes, halos and shadows are specified at the resolution they are seen at
   and every PNG is a straight vector render at its native size.

   Needs a Chromium that Playwright can drive (PLAYWRIGHT_BROWSERS_PATH, a
   local install, or CHROMIUM_PATH); it is a build-time tool, never shipped to
   the browser. Outputs in public/: favicon.svg plus the PNGs listed in ICONS.

   The `-vN` suffix is deliberate: an installed PWA keeps the icon it fetched
   at install time, and an unchanged URL gives the platform no reason to look
   again. When the artwork changes, bump V here, in vite.config.js and in
   index.html.
   -------------------------------------------------------------------------- */

import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const out = resolve(here, '..', 'public')

const V = 'v3'
const PAPER = '#f4f1ea'
const INK = '#2b2724'

// The Atlas graph in its original 64-unit coordinates: [x, y, r, colour].
// The first node is the hub.
const NODES = [
  [32, 32, 5.6, '#c75b4a'],
  [21.9, 23.6, 3.2, '#3a7d8c'],
  [42.1, 22.3, 3.4, '#d39a3e'],
  [17.9, 36.4, 2.9, '#8a6d9e'],
  [45.2, 38.2, 3.2, '#6b8e5a'],
  [27.2, 43.4, 3.0, '#b5697e'],
  [37.7, 44.8, 2.8, '#bf8b4a'],
  [32, 21.4, 2.4, '#b8b0a4'],
]
const EDGES = [
  [0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [0, 6], [0, 7],
  [1, 3], [2, 4],
]
// Visual centre of the graph (its bounding box), so it sits centred in the tile.
const CX = 31.55
const CY = 33.1

// --- colour helpers --------------------------------------------------------
const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16))
const toHex = (rgb) => '#' + rgb.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('')
const mix = (a, b, t) => toHex(hex(a).map((v, i) => v + (hex(b)[i] - v) * t))

const f = (n) => +n.toFixed(2)

/* The whole drawing for one tile.
   k        how many canvas units one Atlas unit becomes (size of the motif)
   radius   corner radius of the tile (0 = square; the OS rounds it)
   rings    how many broadcast rings around the hub
   tiny     a simpler drawing for favicon sizes: no shadow, no gradients */
const art = ({ k = 11.5, radius = 0, rings = 3, tiny = false }) => {
  const X = (x) => f(256 + (x - CX) * k)
  const Y = (y) => f(256 + (y - CY) * k)
  // Small nodes grow a little more than the hub, so they survive at 48 px.
  const R = (r, i) => f(r * k * (i === 0 ? 1.08 : 1.18))
  const hub = NODES[0]
  const hubR = R(hub[2], 0)

  const defs = NODES.map(([, , , c], i) => `
    <radialGradient id="n${i}" cx="0.36" cy="0.32" r="0.75">
      <stop offset="0" stop-color="${mix(c, '#ffffff', 0.32)}"/>
      <stop offset="0.55" stop-color="${c}"/>
      <stop offset="1" stop-color="${mix(c, INK, 0.22)}"/>
    </radialGradient>`).join('')

  const ringEls = Array.from({ length: rings }, (_, i) => {
    const rr = f(hubR * (1.7 + i * 0.95))
    const op = f(0.16 - i * 0.045)
    return `<circle cx="${X(hub[0])}" cy="${Y(hub[1])}" r="${rr}" fill="none" stroke="${hub[3]}" stroke-opacity="${op}" stroke-width="${f(k * 0.5)}"/>`
  }).join('\n      ')

  const edgeEls = EDGES.map(([a, b]) =>
    `<line x1="${X(NODES[a][0])}" y1="${Y(NODES[a][1])}" x2="${X(NODES[b][0])}" y2="${Y(NODES[b][1])}"/>`
  ).join('\n      ')

  const nodeEls = NODES.map(([x, y, r, c], i) =>
    `<circle cx="${X(x)}" cy="${Y(y)}" r="${R(r, i)}" fill="${tiny ? c : `url(#n${i})`}"/>`
  ).join('\n      ')

  // Play mark in the hub, optically centred (nudged right of the geometric centre).
  const p = hubR * 0.42
  const hx = X(hub[0]) + p * 0.18
  const hy = Y(hub[1])
  const play = `<path d="M${f(hx - p * 0.6)} ${f(hy - p * 0.85)} L${f(hx + p * 0.95)} ${f(hy)} L${f(hx - p * 0.6)} ${f(hy + p * 0.85)} Z" fill="${PAPER}" stroke="${PAPER}" stroke-width="${f(k * 0.55)}" stroke-linejoin="round"/>`

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <radialGradient id="bg" cx="0.42" cy="0.36" r="0.8">
      <stop offset="0" stop-color="${mix(PAPER, '#ffffff', 0.55)}"/>
      <stop offset="0.6" stop-color="${PAPER}"/>
      <stop offset="1" stop-color="${mix(PAPER, INK, 0.07)}"/>
    </radialGradient>${tiny ? '' : `
    <filter id="shadow" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="${f(k * 0.45)}" stdDeviation="${f(k * 0.6)}" flood-color="${INK}" flood-opacity="0.22"/>
    </filter>${defs}`}
  </defs>
  <rect width="512" height="512" rx="${radius}" fill="${tiny ? PAPER : 'url(#bg)'}"/>
  ${tiny ? '' : ringEls}
  <g stroke="${INK}" stroke-opacity="0.34" stroke-width="${f(k * 1.05)}" stroke-linecap="round">
      ${edgeEls}
  </g>
  <g stroke="${PAPER}" stroke-width="${f(k * 0.8)}"${tiny ? '' : ' filter="url(#shadow)"'}>
      ${nodeEls}
  </g>
  ${play}
</svg>`
}

// The manifest icons. `k` is the motif size: ~10.8 makes the graph span ~80%
// of the tile; a maskable icon must keep it inside the 80%-diameter safe
// circle the platform crops to, so it is drawn smaller there.
const ICONS = [
  { file: `pwa-192-${V}.png`, size: 192, k: 10.2 },
  { file: `pwa-512-${V}.png`, size: 512, k: 10.2 },
  { file: `pwa-1024-${V}.png`, size: 1024, k: 10.2 },
  { file: `pwa-maskable-192-${V}.png`, size: 192, k: 8.6, rings: 2 },
  { file: `pwa-maskable-512-${V}.png`, size: 512, k: 8.6, rings: 2 },
  // iOS rounds the corners itself, so ship it square.
  { file: `apple-touch-icon-180-${V}.png`, size: 180, k: 10.2 },
  // Browser-tab fallback for agents without SVG favicons.
  { file: `favicon-48-${V}.png`, size: 48, k: 12.2, tiny: true, radius: 96 },
]

// favicon.svg: rounded tile, bigger motif, no filters — it is seen at 16–32 px.
writeFileSync(resolve(out, 'favicon.svg'), art({ k: 12.2, radius: 96, tiny: true }) + '\n')
console.log('favicon.svg')

const { chromium } = await import('playwright').catch(() =>
  import('/opt/node22/lib/node_modules/playwright/index.mjs')
)

const browser = await chromium.launch({
  args: ['--no-sandbox'],
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
})
mkdirSync(out, { recursive: true })

for (const icon of ICONS) {
  const page = await browser.newPage({
    viewport: { width: icon.size, height: icon.size },
    deviceScaleFactor: 1,
  })
  await page.setContent(
    `<!doctype html><style>html,body{margin:0;padding:0;background:transparent}svg{display:block;width:${icon.size}px;height:${icon.size}px}</style>${art(icon)}`
  )
  const png = await page.screenshot({ omitBackground: !!icon.radius })
  writeFileSync(resolve(out, icon.file), png)
  await page.close()
  console.log(`${icon.file}  ${icon.size}×${icon.size}  ${(png.length / 1024).toFixed(1)} kB`)
}

await browser.close()
