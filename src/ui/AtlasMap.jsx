import React, { useEffect, useMemo, useRef, useState } from 'react'
import { atlasLayout } from '../core/layout.js'
import { gColor, gLabel } from '../theme.js'
import FanPicker from './FanPicker.jsx'

/* The map behind the radio: the New Release Atlas graph and, on top of it, the
   route the walk has taken so far.

   It follows the Atlas's own rules for showing the map (new-release-atlas:
   src/MusicNetwork.jsx, src/graph/canvasMap.js) — the same layout packed into
   the screen, disc sizes, zoom range, fitting, label sizes and placement, the
   two-step hover, the selection with its neighbourhood, and on touch the
   zoom + fan picking — so the two apps read the same map the same way.

   What differs is the room: the Atlas is ink on paper, the radio is a dark
   screen. Ink becomes light, the paper halo becomes the dark background, and
   the links are drawn in their genre's colour (brightened), and stronger, so
   the bundles between and inside the islands show instead of disappearing
   into the dark. The route runs the other way round: on the
   Atlas a playlist is bright at its first track, here the walk is bright where
   it is now and fades into the past. A step that did not follow a link (the
   start, a jump, a pick by hand or by the player) is dashed: a leap. */

// --- the Atlas's numbers ----------------------------------------------------
const MOBILE_MAX_W = 640 // phone-sized: touch-first rules
const LABEL_PX = 10
const MOBILE_LABEL_PX = 11
const ROUTE_LABEL_PX = 11
const MOBILE_ZOOM_EXP = 0.4
const ROUTE_NODE_SPACING = 12
const SELECT_NODE_SPACING = 8
const HOVER_LINKS_DELAY = 450
const TOUCH_SLOP = 20
const DIRECT_MARGIN = 8
const ZOOM_GAP = 20
const FAN_REACH = 46
const FAN_MAX = 8
const MIN_K = 0.12
const MAX_K = 6
const linkWidth = (w) => Math.min(2, 0.3 + w * 0.1)

// --- the radio's room ---------------------------------------------------------
const BG = '#0d0d0f' // the Atlas's paper: halos and the ring that separates discs
const INK = '#f2efe9'
const MUTED = '#8b867f'
const ACCENT = '#1fb6e8' // the Atlas's "active" azure: route, playing, selected
const GLOW = 'rgba(31, 182, 232, 0.95)'
const ROUTE_GLOW = 'rgba(31, 182, 232, 0.7)'
const CROSS_LINK = '#d8d1c4' // a link between two genres has no single colour
const TITLE_FONT = "ui-serif, Georgia, 'Times New Roman', serif"
// Link opacities, the Atlas's re-tuned for a dark screen (it uses 0.1 / 0.15 /
// 0.02 / 0.5 of dark ink on paper). One stroke per line, as there, so where
// lines overlap they add up into the bundles. (Additive 'lighter' blending
// looked the same and cost four times as much per frame.)
const LINK_A = { plain: 0.32, route: 0.6, routeOff: 0.2, focus: 0.85, focusOff: 0.04 }
// Tracks off the route stay readable (the Atlas fades them to 0.08: on paper a
// faded disc still shows; on black it would vanish and take the map with it).
const OFF_ROUTE_ALPHA = 0.5
const ROUTE_LABELS = 20 // newest steps that carry their name

// Reasons that are not links of the graph: the line to them is a leap.
const LEAP = new Set(['seed', 'jump', 'manual', 'device', 'resume'])

// A genre's hue lifted toward white, so a thin line still carries its colour.
const tints = new Map()
function linkTint(g) {
  let c = tints.get(g)
  if (c) return c
  const base = gColor(g)
  const m = /^#([0-9a-f]{6})$/i.exec(base)
  if (m) {
    const v = parseInt(m[1], 16)
    const mix = (x) => Math.round(x + (255 - x) * 0.22)
    c = `rgb(${mix(v >> 16)}, ${mix((v >> 8) & 255)}, ${mix(v & 255)})`
  } else c = base
  tints.set(g, c)
  return c
}

// Zoom that fits points inside the box minus margins (the Atlas's fitTransform).
function fitTransform(pts, dims, m, { pad = 0, minK = MIN_K, maxK = 1 } = {}) {
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const p of pts) {
    if (p.x < minX) minX = p.x
    if (p.x > maxX) maxX = p.x
    if (p.y < minY) minY = p.y
    if (p.y > maxY) maxY = p.y
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, k: 1 }
  const uw = Math.max(120, dims.w - m.l - m.r)
  const uh = Math.max(120, dims.h - m.t - m.b)
  const bw = Math.max(60, maxX - minX) + 2 * pad
  const bh = Math.max(60, maxY - minY) + 2 * pad
  const k = Math.max(minK, Math.min(maxK, uw / bw, uh / bh))
  return { x: m.l + uw / 2 - k * ((minX + maxX) / 2), y: m.t + uh / 2 - k * ((minY + maxY) / 2), k }
}

// No header or legend sits on top of this canvas (they are above and below
// it), so the margins are only breathing room.
const MAP_MARGINS = { l: 24, r: 24, t: 20, b: 20 }
const MOBILE_MAP_MARGINS = { l: 10, r: 10, t: 10, b: 10 }
const PATH_MARGINS = { l: 40, r: 40, t: 32, b: 32 }
const MOBILE_PATH_MARGINS = { l: 16, r: 16, t: 24, b: 24 }

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)

export default function AtlasMap({ radio, onClose }) {
  const index = radio.archive ? radio.archive.index : null
  const map = useMemo(() => (index ? atlasLayout(index) : null), [index])

  const boxRef = useRef(null)
  const canvasRef = useRef(null)
  const [dims, setDims] = useState({ w: 0, h: 0 })
  const isMobile = dims.w > 0 && dims.w <= MOBILE_MAX_W
  const [settled, setSettled] = useState(() => !!(map && map.settled))
  // the first layout of this archive: worth a word while it forms
  const [forming, setForming] = useState(() => !(map && map.settled))
  const [selected, setSelected] = useState(null) // track id
  const [fan, setFan] = useState(null)
  const [mode, setMode] = useState('map') // what the camera keeps framed, or null

  // Everything the painter reads lives here, so one draw function serves
  // every frame without being rebuilt.
  const st = useRef({
    t: { x: 0, y: 0, k: 1 },
    dpr: 1,
    follow: 'map',
    hover: null,
    hoverDeep: false,
    selected: null,
    route: [],
    next: null,
    buckets: null,
    bucketsKey: '',
    anim: 0,
    nn: null,
    nnTicks: -1,
    ticks: 0,
  })
  const frame = useRef(0)
  const fanClosedAt = useRef(0)

  // --- the route, as layout nodes ------------------------------------------
  // Keyed on its content: the radio re-renders on every progress tick and
  // hands over a new array each time.
  const trailKey = radio.trail.map((s) => s.id + ':' + s.kind).join('|')
  const route = useMemo(() => {
    if (!map) return []
    return radio.trail
      .map((s, i) => ({ n: map.byId.get(s.id), kind: s.kind, step: radio.position - (radio.trail.length - 1 - i) }))
      .filter((s) => s.n)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, trailKey])
  const next = radio.upNext[0] && map ? map.byId.get(radio.upNext[0].node.id) || null : null
  const onRoute = useMemo(() => {
    const m = new Map()
    route.forEach((s) => m.set(s.n.id, s.step))
    return m
  }, [route])
  st.current.route = route
  st.current.next = next
  st.current.selected = selected

  const neighbours = (id) => new Set(index ? index.neighboursOf(id).map((e) => e.id) : [])

  /* --- camera ----------------------------------------------------------- */

  // Read from st and the layout, not from this render: the settle loop keeps
  // calling these long after the render that created it.
  const mapFit = () =>
    fitTransform(map.nodes, map.dims, map.mobile ? MOBILE_MAP_MARGINS : MAP_MARGINS, { pad: 14 })
  const pathFit = () => {
    const pts = st.current.route.map((s) => s.n)
    if (st.current.next) pts.push(st.current.next)
    return fitTransform(pts, map.dims, map.mobile ? MOBILE_PATH_MARGINS : PATH_MARGINS, { pad: 60, maxK: 2 })
  }
  const fitFor = (what) => (what === 'path' && st.current.route.length ? pathFit() : mapFit())

  const animateTo = (target, ms, then) => {
    const s = st.current
    cancelAnimationFrame(s.anim)
    const from = { ...s.t }
    const t0 = performance.now()
    const step = (now) => {
      const p = Math.min(1, (now - t0) / ms)
      const e = ease(p)
      s.t = {
        x: from.x + (target.x - from.x) * e,
        y: from.y + (target.y - from.y) * e,
        k: from.k + (target.k - from.k) * e,
      }
      requestDraw()
      if (p < 1) s.anim = requestAnimationFrame(step)
      else {
        s.anim = 0
        if (then) then()
      }
    }
    s.anim = requestAnimationFrame(step)
  }

  // A real gesture hands the camera to the user and closes the fan.
  const userMoved = () => {
    const s = st.current
    cancelAnimationFrame(s.anim)
    s.anim = 0
    if (s.follow) {
      s.follow = null
      setMode(null)
    }
    if (fan) {
      fanClosedAt.current = performance.now()
      setFan(null)
    }
  }

  const show = (what) => {
    st.current.follow = what
    setMode(what)
    setFan(null)
    if (map) animateTo(fitFor(what), what === 'path' ? 750 : 600)
  }

  /* --- painting --------------------------------------------------------- */

  const labelPxFor = (k, emphasis) => {
    const base = emphasis ? ROUTE_LABEL_PX : isMobile ? MOBILE_LABEL_PX : LABEL_PX
    return isMobile ? Math.max(8, Math.min(16, base * Math.pow(k, MOBILE_ZOOM_EXP))) : base
  }

  const draw = () => {
    frame.current = 0
    const cv = canvasRef.current
    if (!cv || !map || !index) return
    const s = st.current
    const ctx = cv.getContext('2d')
    const { w, h } = dims
    const dpr = s.dpr
    const t = s.t
    const k = t.k
    const routeNodes = s.route
    const L = routeNodes.length
    const routeSet = new Set(routeNodes.map((r) => r.n.id))
    const showRoute = L > 1
    const cur = L ? routeNodes[L - 1].n : null

    // focus: the selected track, else the one the pointer has rested on
    const focusId = s.selected || (s.hover && s.hoverDeep ? s.hover : null)
    const nbr = focusId ? neighbours(focusId) : null
    // before the pointer has rested: only a ring and a name, the map stays lit
    const lightHover = !s.selected && s.hover && !s.hoverDeep ? s.hover : null

    const nodeAlpha = (n) => {
      if (s.hover && n.id === s.hover && !s.selected) return 1
      if (focusId) return n.id === focusId ? 1 : nbr.has(n.id) ? 0.96 : 0.08
      if (showRoute) return routeSet.has(n.id) ? 1 : OFF_ROUTE_ALPHA
      return 0.96
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, cv.width, cv.height)
    ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * t.x, dpr * t.y)

    // links: one stroke per line, so overlapping lines add up into the bundles
    const routeKey = showRoute ? routeNodes.map((r) => r.n.id).join(',') : ''
    const key = `${focusId || ''}|${routeKey}`
    if (!s.buckets || s.bucketsKey !== key) {
      const b = new Map()
      for (const l of map.links) {
        const si = l.source.id
        const ti = l.target.id
        const a = focusId
          ? si === focusId || ti === focusId
            ? LINK_A.focus
            : LINK_A.focusOff
          : showRoute
            ? routeSet.has(si) && routeSet.has(ti)
              ? LINK_A.route
              : LINK_A.routeOff
            : LINK_A.plain
        const color = l.source.genre === l.target.genre ? linkTint(l.source.genre) : CROSS_LINK
        const lw = linkWidth(l.weight)
        const bk = `${color}|${a}|${lw}`
        let g = b.get(bk)
        if (!g) b.set(bk, (g = { a, color, w: lw, ls: [] }))
        g.ls.push(l)
      }
      s.buckets = [...b.values()]
      s.bucketsKey = key
    }
    ctx.lineCap = 'butt'
    for (const g of s.buckets) {
      ctx.globalAlpha = g.a
      ctx.strokeStyle = g.color
      ctx.lineWidth = g.w
      for (const l of g.ls) {
        ctx.beginPath()
        ctx.moveTo(l.source.x, l.source.y)
        ctx.lineTo(l.target.x, l.target.y)
        ctx.stroke()
      }
    }
    // the thinned-out artist links of the track in focus
    const hidden = focusId ? map.hiddenById.get(focusId) || [] : []
    if (hidden.length) {
      ctx.globalAlpha = LINK_A.focus
      for (const l of hidden) {
        ctx.strokeStyle = linkTint(l.source.genre)
        ctx.lineWidth = linkWidth(l.weight)
        ctx.beginPath()
        ctx.moveTo(l.source.x, l.source.y)
        ctx.lineTo(l.target.x, l.target.y)
        ctx.stroke()
      }
    }

    // the route: thick and bright where the radio is now, thin and faded at
    // the start, so its direction reads at a glance; leaps dashed
    if (showRoute && !focusId) {
      const denom = Math.max(1, L - 2)
      ctx.save()
      ctx.strokeStyle = ACCENT
      ctx.lineCap = 'round'
      ctx.shadowColor = ROUTE_GLOW
      for (let i = 1; i < L; i++) {
        const age = (L - 1 - i) / denom // 0 = newest step
        // the halo is costly: only the recent part of a long night gets it
        ctx.shadowBlur = L - i <= ROUTE_LABELS ? 4 * dpr : 0
        ctx.globalAlpha = 0.95 - 0.62 * age
        ctx.lineWidth = 3.6 - 2.6 * age
        ctx.setLineDash(LEAP.has(routeNodes[i].kind) ? [6, 5] : [])
        ctx.beginPath()
        ctx.moveTo(routeNodes[i - 1].n.x, routeNodes[i - 1].n.y)
        ctx.lineTo(routeNodes[i].n.x, routeNodes[i].n.y)
        ctx.stroke()
      }
      ctx.restore()
    }
    // what comes next: a dotted promise from the current track
    if (cur && s.next && !focusId) {
      ctx.save()
      ctx.globalAlpha = 0.6
      ctx.strokeStyle = ACCENT
      ctx.lineWidth = 1.2
      ctx.setLineDash([2, 4])
      ctx.beginPath()
      ctx.moveTo(cur.x, cur.y)
      ctx.lineTo(s.next.x, s.next.y)
      ctx.stroke()
      ctx.beginPath()
      ctx.arc(s.next.x, s.next.y, s.next.r + 3, 0, Math.PI * 2)
      ctx.stroke()
      ctx.restore()
    }

    // nodes: the plain ones batched by colour and opacity, the few with a
    // ring of their own (route, hover, focus, playing) on top
    const special = []
    const batches = new Map()
    for (const n of map.nodes) {
      const a = nodeAlpha(n)
      const isCur = cur && n.id === cur.id && !focusId
      const isSel = n.id === s.selected
      const isHover = n.id === s.hover && !s.selected
      const onR = showRoute && !focusId && routeSet.has(n.id)
      if (isCur || isSel || isHover || onR || n.id === focusId) {
        special.push({
          n,
          a,
          sw: isCur ? 3 : 2.4,
          sc: isCur || isSel ? ACCENT : INK,
          glow: isCur || isSel,
        })
        continue
      }
      const bk = n.genre + '|' + a
      let g = batches.get(bk)
      if (!g) batches.set(bk, (g = { a, color: gColor(n.genre), ns: [] }))
      g.ns.push(n)
    }
    ctx.strokeStyle = BG
    ctx.lineWidth = 1.2
    for (const g of [...batches.values()].sort((p, q) => p.a - q.a)) {
      ctx.globalAlpha = g.a
      ctx.fillStyle = g.color
      ctx.beginPath()
      for (const n of g.ns) {
        ctx.moveTo(n.x + n.r, n.y)
        ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2)
      }
      ctx.fill()
      ctx.stroke()
    }
    for (const sp of special) {
      ctx.save()
      ctx.globalAlpha = sp.a
      if (sp.glow) {
        ctx.shadowColor = GLOW
        ctx.shadowBlur = 9 * dpr
      }
      ctx.beginPath()
      ctx.arc(sp.n.x, sp.n.y, sp.n.r, 0, Math.PI * 2)
      ctx.fillStyle = gColor(sp.n.genre)
      ctx.fill()
      ctx.lineWidth = sp.glow ? 3.5 : sp.sw
      ctx.strokeStyle = sp.sc
      ctx.stroke()
      ctx.restore()
    }
    ctx.globalAlpha = 1

    // labels: screen space, at a controlled size, "title — artist" over a
    // halo of the background; emphasized ones placed so they do not collide
    const labels = [] // { n, a, strong }
    if (focusId) {
      labels.push({ n: map.byId.get(focusId), a: 1, strong: true })
      for (const id of nbr) {
        const n = map.byId.get(id)
        if (n) labels.push({ n, a: 0.8 })
      }
    } else if (showRoute) {
      for (let i = L - 1; i >= Math.max(0, L - ROUTE_LABELS); i--)
        labels.push({ n: routeNodes[i].n, a: i === L - 1 ? 1 : 0.55 + 0.45 * (1 - (L - 1 - i) / ROUTE_LABELS), strong: i === L - 1 })
      if (L > ROUTE_LABELS) labels.push({ n: routeNodes[0].n, a: 0.55 })
    } else if (cur) labels.push({ n: cur, a: 1, strong: true })
    const emphasis = labels.length > 1
    const px = labelPxFor(k, emphasis)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.lineJoin = 'round'
    ctx.textBaseline = 'alphabetic'
    const halo = Math.max(1.2, Math.min(4, 2.6 * k))
    const placed = []
    const grow = 2
    const overlap = (a, b) => {
      const ow = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) + grow
      const oh = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) + grow
      return ow > 0 && oh > 0 ? ow * oh : 0
    }
    const offscreen = (b) => {
      const ow = Math.max(0, -b.x) + Math.max(0, b.x + b.w - w)
      const oh = Math.max(0, -b.y) + Math.max(0, b.y + b.h - h)
      return ow * b.h + oh * b.w
    }
    const paint = (lab, place) => {
      const n = lab.n
      const node = index.node(n.id)
      if (!node) return
      const title = node.title
      const artist = ' — ' + node.artist
      ctx.font = `${lab.strong ? 600 : 400} ${px}px ${TITLE_FONT}`
      const tw = ctx.measureText(title).width
      ctx.font = `${px}px ${TITLE_FONT}`
      const aw = ctx.measureText(artist).width
      const lw = tw + aw
      const sx = n.x * k + t.x
      const sy = n.y * k + t.y
      if (sx < -lw - 40 || sx > w + lw + 40 || sy < -30 || sy > h + 30) return
      let x
      let y
      if (place) {
        const off = n.r * k + 5
        const lh = px + 4
        const cands = [
          [off, 4, 'start'],
          [off, -9, 'start'],
          [off, 17, 'start'],
          [-off, 4, 'end'],
          [-off, -9, 'end'],
          [-off, 17, 'end'],
          [off, -22, 'start'],
          [off, 30, 'start'],
          [-off, -22, 'end'],
          [-off, 30, 'end'],
        ]
        let best = null
        let bestArea = Infinity
        for (const [dx, dy, anchor] of cands) {
          const box = { x: anchor === 'start' ? sx + dx : sx + dx - lw, y: sy + dy - lh + 3, w: lw, h: lh }
          let area = offscreen(box) * 4
          for (const q of placed) area += overlap(box, q)
          if (area < bestArea) {
            bestArea = area
            best = { box, dy }
          }
          if (area === 0) break
        }
        placed.push(best.box)
        x = best.box.x
        y = sy + best.dy
      } else {
        x = sx + (n.r + 3) * k
        y = sy + 3 * k
      }
      ctx.globalAlpha = lab.a
      ctx.lineWidth = halo
      ctx.strokeStyle = BG
      ctx.font = `${lab.strong ? 600 : 400} ${px}px ${TITLE_FONT}`
      ctx.strokeText(title, x, y)
      ctx.fillStyle = INK
      ctx.fillText(title, x, y)
      ctx.font = `${px}px ${TITLE_FONT}`
      ctx.strokeText(artist, x + tw, y)
      ctx.fillStyle = MUTED
      ctx.fillText(artist, x + tw, y)
    }
    for (const lab of labels) paint(lab, emphasis)
    // the light hover names its track at once, on its default anchor
    if (lightHover && !labels.some((l) => l.n.id === lightHover)) {
      const n = map.byId.get(lightHover)
      if (n) paint({ n, a: 1 }, false)
    }
    ctx.globalAlpha = 1
  }

  const drawRef = useRef(draw)
  drawRef.current = draw
  const requestDraw = () => {
    if (!frame.current) frame.current = requestAnimationFrame(() => drawRef.current())
  }

  // Redraw on every render: the route, the selection or the size changed.
  useEffect(() => {
    requestDraw()
  })

  /* --- size: the genres are packed into THIS screen ---------------------- */

  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const ro = new ResizeObserver(() => {
      const r = box.getBoundingClientRect()
      setDims({ w: Math.round(r.width), h: Math.round(r.height) })
    })
    ro.observe(box)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const cv = canvasRef.current
    if (!cv || !map || !dims.w || !dims.h) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    st.current.dpr = dpr
    cv.width = Math.round(dims.w * dpr)
    cv.height = Math.round(dims.h * dpr)
    cv.style.width = `${dims.w}px`
    cv.style.height = `${dims.h}px`
    map.resize(dims.w, dims.h, isMobile)
    if (!map.settled) setSettled(false)
    if (st.current.follow) st.current.t = fitFor(st.current.follow)
    drawRef.current()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, dims.w, dims.h, isMobile])

  /* --- emphasis: extra room around the labelled tracks (as on the Atlas) -- */

  useEffect(() => {
    if (!map) return
    let ids = null
    let extra = 0
    let alpha = 0.12
    if (selected) {
      // as on the Atlas, a selection takes the camera off auto-framing
      if (st.current.follow) {
        st.current.follow = null
        setMode(null)
      }
      ids = new Set([selected, ...neighbours(selected)])
      extra = SELECT_NODE_SPACING
      alpha = 0.18
    } else if (route.length > 1) {
      ids = new Set(route.slice(-ROUTE_LABELS).map((r) => r.n.id))
      extra = ROUTE_NODE_SPACING
      alpha = 0.25
    }
    if (map.setBoost(ids, extra)) {
      map.reheat(alpha)
      setSettled(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, selected, trailKey])

  // The layout moves a few milliseconds per frame, the camera easing toward
  // what it follows; once it rests, the camera lands exactly on it.
  useEffect(() => {
    if (!map || settled) return
    let raf = 0
    const step = () => {
      const t0 = performance.now()
      let done = false
      while (!done && performance.now() - t0 < 10) done = map.tick(1)
      st.current.ticks++
      const s = st.current
      if (s.follow && !s.anim) {
        const f = fitFor(s.follow)
        const a = 0.12
        s.t = { x: s.t.x + (f.x - s.t.x) * a, y: s.t.y + (f.y - s.t.y) * a, k: s.t.k + (f.k - s.t.k) * a }
      }
      drawRef.current()
      if (done) {
        setSettled(true)
        setForming(false)
        if (s.follow) animateTo(fitFor(s.follow), 400)
      } else raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, settled])

  // Following the path: the walk moved on, re-frame it.
  useEffect(() => {
    if (st.current.follow === 'path' && map && dims.w) animateTo(pathFit(), 750)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trailKey])

  // Escape: the fan first, then the selection, then the map.
  useEffect(() => {
    const esc = (e) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      if (fan) setFan(null)
      else if (st.current.selected) setSelected(null)
      else onClose()
    }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [onClose, fan])

  /* --- picking (the Atlas's rules) ----------------------------------------- */

  const interactive = (n) => {
    const s = st.current
    const focusId = s.selected || (s.hover && s.hoverDeep ? s.hover : null)
    if (!focusId) return true
    return n.id === focusId || neighbours(focusId).has(n.id)
  }
  // the interactive node under a screen point (mouse)
  const nodeAt = (px, py) => {
    const t = st.current.t
    const x = (px - t.x) / t.k
    const y = (py - t.y) / t.k
    let best = null
    let bd = Infinity
    for (const n of map.nodes) {
      const d = Math.hypot(n.x - x, n.y - y)
      if (d <= n.r + 0.6 && d < bd && interactive(n)) {
        best = n
        bd = d
      }
    }
    return best
  }
  // touch: the interactive nodes whose disc comes within rPx screen px
  const nodesNear = (px, py, rPx, max = 12) => {
    const t = st.current.t
    const x = (px - t.x) / t.k
    const y = (py - t.y) / t.k
    const out = []
    for (const n of map.nodes) {
      if (!interactive(n)) continue
      const edge = Math.max(0, Math.hypot(n.x - x, n.y - y) - n.r) * t.k
      if (edge <= rPx) out.push({ n, dist: edge })
    }
    out.sort((p, q) => p.dist - q.dist)
    return out.slice(0, max)
  }
  // median distance between a track and its nearest neighbour (graph units)
  const nnGap = () => {
    const s = st.current
    if (s.nn && s.nnTicks === s.ticks) return s.nn
    const ns = map.nodes
    const ds = ns
      .map((a) => {
        let m = Infinity
        for (const b of ns) {
          if (b === a) continue
          const dd = (a.x - b.x) ** 2 + (a.y - b.y) ** 2
          if (dd < m) m = dd
        }
        return Math.sqrt(m)
      })
      .sort((p, q) => p - q)
    s.nn = ds[Math.floor(ds.length / 2)] || 10
    s.nnTicks = s.ticks
    return s.nn
  }

  const choose = (id) => {
    setFan(null)
    setSelected(id)
  }
  const openFanAt = (gx, gy) => {
    const t = st.current.t
    const x = gx * t.k + t.x
    const y = gy * t.k + t.y
    const near = nodesNear(x, y, FAN_REACH, FAN_MAX + 1)
    if (!near.length) return setFan(null)
    if (near.length === 1) return choose(near[0].n.id)
    setFan({
      x,
      y,
      gx,
      gy,
      more: t.k < MAX_K * 0.95,
      items: near.slice(0, FAN_MAX).map(({ n }) => ({
        d: { id: n.id, genre: n.genre, title: index.node(n.id).title, artist: n.artist },
        sx: n.x * t.k + t.x,
        sy: n.y * t.k + t.y,
      })),
    })
  }
  const flyTo = (gx, gy, k, withFan) => {
    const s = st.current
    s.follow = null
    setMode(null)
    const tx = dims.w / 2
    const ty = isMobile ? dims.h * 0.46 : dims.h / 2
    animateTo({ k, x: tx - gx * k, y: ty - gy * k }, 420, withFan ? () => openFanAt(gx, gy) : null)
  }
  const touchPick = (x, y) => {
    const t = st.current.t
    const near = nodesNear(x, y, TOUCH_SLOP, 2)
    if (!near.length) return choose(null)
    if (near[0].dist === 0 && (near.length === 1 || near[1].dist - near[0].dist >= DIRECT_MARGIN))
      return choose(near[0].n.id)
    const gx = (x - t.x) / t.k
    const gy = (y - t.y) / t.k
    const target = Math.min(MAX_K, ZOOM_GAP / nnGap())
    if (target > t.k * 1.15) flyTo(gx, gy, target, true)
    else openFanAt(gx, gy)
  }
  const fanZoomIn = () => {
    if (!fan) return
    const f = fan
    setFan(null)
    flyTo(f.gx, f.gy, Math.min(MAX_K, st.current.t.k * 2), false)
  }

  /* --- gestures ----------------------------------------------------------- */

  const pointers = useRef(new Map())
  const gesture = useRef(null)
  const hoverTimer = useRef(0)
  const canHover = useMemo(
    () => typeof window !== 'undefined' && window.matchMedia('(hover: hover) and (pointer: fine)').matches,
    []
  )

  const local = (e) => {
    const r = canvasRef.current.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }
  const zoomAt = (sx, sy, factor) => {
    const s = st.current
    const k = Math.max(MIN_K, Math.min(MAX_K, s.t.k * factor))
    const f = k / s.t.k
    s.t = { k, x: sx - (sx - s.t.x) * f, y: sy - (sy - s.t.y) * f }
  }
  const setHover = (id) => {
    const s = st.current
    if (s.hover === id) return
    s.hover = id
    s.hoverDeep = false
    clearTimeout(hoverTimer.current)
    if (id)
      hoverTimer.current = setTimeout(() => {
        s.hoverDeep = true
        requestDraw()
      }, HOVER_LINKS_DELAY)
    canvasRef.current.style.cursor = id ? 'pointer' : ''
    requestDraw()
  }
  useEffect(() => () => clearTimeout(hoverTimer.current), [])

  const onPointerDown = (e) => {
    canvasRef.current.setPointerCapture(e.pointerId)
    const p = local(e)
    pointers.current.set(e.pointerId, p)
    gesture.current = { start: p, moved: false, pinch: null, type: e.pointerType }
  }

  const onPointerMove = (e) => {
    const p = local(e)
    if (!pointers.current.has(e.pointerId)) {
      if (canHover && e.pointerType === 'mouse' && map) {
        const n = nodeAt(p.x, p.y)
        setHover(n ? n.id : null)
      }
      return
    }
    const prev = pointers.current.get(e.pointerId)
    pointers.current.set(e.pointerId, p)
    const g = gesture.current
    if (!g) return
    if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) > 5) {
      g.moved = true
      userMoved()
    }
    const s = st.current
    if (pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()]
      const dist = Math.hypot(a.x - b.x, a.y - b.y)
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
      if (g.pinch) {
        s.t = { ...s.t, x: s.t.x + mid.x - g.pinch.mid.x, y: s.t.y + mid.y - g.pinch.mid.y }
        zoomAt(mid.x, mid.y, dist / Math.max(1, g.pinch.dist))
      }
      g.pinch = { dist, mid }
      if (!g.moved) {
        g.moved = true
        userMoved()
      }
    } else if (g.moved) {
      s.t = { ...s.t, x: s.t.x + p.x - prev.x, y: s.t.y + p.y - prev.y }
    }
    requestDraw()
  }

  const onPointerUp = (e) => {
    const g = gesture.current
    const tap = g && !g.moved && pointers.current.size === 1
    pointers.current.delete(e.pointerId)
    if (pointers.current.size === 0) gesture.current = null
    else if (g) g.pinch = null
    if (!tap || !map) return
    if (performance.now() - fanClosedAt.current < 600) return
    if (fan) {
      // a tap beside the fan closes it and does nothing else
      fanClosedAt.current = performance.now()
      return setFan(null)
    }
    const p = local(e)
    if (g.type !== 'mouse' || isMobile) return touchPick(p.x, p.y)
    const n = nodeAt(p.x, p.y)
    setSelected((prev) => (n && prev !== n.id ? n.id : null))
  }

  // Wheel zoom needs a non-passive listener to keep the page from scrolling.
  const wheelRef = useRef(null)
  wheelRef.current = (e) => {
    e.preventDefault()
    const r = canvasRef.current.getBoundingClientRect()
    userMoved()
    zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.002))
    requestDraw()
  }
  useEffect(() => {
    const cv = canvasRef.current
    if (!cv) return
    const onWheel = (e) => wheelRef.current(e)
    cv.addEventListener('wheel', onWheel, { passive: false })
    return () => cv.removeEventListener('wheel', onWheel)
  }, [])

  /* --- words ---------------------------------------------------------------- */

  const leaps = route.filter((s, i) => i > 0 && LEAP.has(s.kind)).length
  const genresCrossed = new Set(route.map((s) => s.n.genre)).size
  const selNode = selected && index ? index.node(selected) : null
  const selStep = selected ? onRoute.get(selected) : undefined
  const provider = radio.provider
  const canPlay = (n) => !provider || !provider.playable || provider.playable(n)
  const isCurrent = selNode && radio.current && selNode.id === radio.current.id

  return (
    <div className="mapview">
      <div className="head">
        <span className="wordmark">Atlas map</span>
        <span className="spacer" />
        <button className={`chip${mode === 'map' ? ' on' : ''}`} onClick={() => show('map')}>
          whole map
        </button>
        <button
          className={`chip${mode === 'path' ? ' on' : ''}`}
          onClick={() => show('path')}
          disabled={!route.length}
        >
          the path
        </button>
        <button className="chip" onClick={onClose} aria-label="close the map">
          ✕
        </button>
      </div>

      <div className="map-box" ref={boxRef}>
        <canvas
          ref={canvasRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onPointerLeave={() => st.current.hover && setHover(null)}
        />
        {fan && (
          <FanPicker
            fan={fan}
            dims={dims}
            onPick={(d) => {
              fanClosedAt.current = performance.now()
              choose(d.id)
            }}
            onZoomIn={fanZoomIn}
          />
        )}
        {forming && <div className="map-note">drawing the Atlas…</div>}
      </div>

      <div className="map-foot">
        {selNode ? (
          <div className="map-card">
            <span className="dot" style={{ background: gColor(selNode.genre) }} />
            <div className="txt">
              <div className="t">{selNode.title}</div>
              <div className="a">
                {(selNode.artists || [selNode.artist]).join(', ')} · {gLabel(selNode.genre)}
                {selStep !== undefined ? ` · track #${selStep + 1} of this walk` : ''}
                {isCurrent ? ' · playing now' : ''}
              </div>
            </div>
            {!isCurrent && (
              <button
                className="chip"
                disabled={!canPlay(selNode)}
                title={canPlay(selNode) ? 'move the walk to this track' : `not on ${provider.label}`}
                onClick={() => {
                  radio.jumpTo(selNode.id)
                  setSelected(null)
                }}
              >
                {canPlay(selNode) ? 'play from here' : `not on ${provider.label}`}
              </button>
            )}
            <button className="chip" onClick={() => setSelected(null)} aria-label="deselect">
              ✕
            </button>
          </div>
        ) : (
          <p className="info">
            {route.length > 1
              ? `${route.length} tracks walked · ${genresCrossed} ${genresCrossed === 1 ? 'genre' : 'genres'}` +
                (leaps ? ` · ${leaps} ${leaps === 1 ? 'leap' : 'leaps'} (dashed)` : '')
              : 'The walk starts here: the ringed track is playing now.'}
            {' · '}
            {index ? `${index.meta.unique_tracks} tracks, ${index.meta.edges} links` : ''}
            <span className="hint mouse"> · click a track to see it, rest on it to light its links, scroll to zoom</span>
            <span className="hint touch"> · tap a crowded spot to zoom in and pick a track, pinch to zoom</span>
          </p>
        )}
      </div>
    </div>
  )
}
