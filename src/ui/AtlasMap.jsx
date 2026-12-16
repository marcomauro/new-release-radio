import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { atlasLayout } from '../core/layout.js'
import { gColor, gLabel } from '../theme.js'

/* The map behind the radio: the New Release Atlas graph, laid out with the
   Atlas's own forces (core/layout.js), and on top of it the route the walk has
   taken so far — oldest steps faint, the current track ringed, the next one
   dashed. A step that did not follow a link (the start, a jump, a track picked
   by hand or by the player) is drawn dashed too: it is a leap, not a path.

   One canvas, drawn on demand. Drag to pan, wheel or pinch to zoom, tap a
   track to see it — and to move the walk there. */

// Reasons that are not links of the graph: the line to them is a leap.
const LEAP = new Set(['seed', 'jump', 'manual', 'device', 'resume'])

const BG = '#0d0d0f'
const INK = '#f2efe9'

function fit(points, w, h, { pad = 24, maxK = 4 } = {}) {
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const p of points) {
    minX = Math.min(minX, p.x - p.r)
    maxX = Math.max(maxX, p.x + p.r)
    minY = Math.min(minY, p.y - p.r)
    maxY = Math.max(maxY, p.y + p.r)
  }
  if (!Number.isFinite(minX)) return { x: w / 2, y: h / 2, k: 1 }
  const bw = Math.max(80, maxX - minX)
  const bh = Math.max(80, maxY - minY)
  const k = Math.min(maxK, (w - 2 * pad) / bw, (h - 2 * pad) / bh)
  return { x: w / 2 - k * ((minX + maxX) / 2), y: h / 2 - k * ((minY + maxY) / 2), k }
}

export default function AtlasMap({ radio, onClose }) {
  const index = radio.archive ? radio.archive.index : null
  const map = useMemo(() => (index ? atlasLayout(index) : null), [index])

  const boxRef = useRef(null)
  const canvasRef = useRef(null)
  const size = useRef({ w: 0, h: 0, dpr: 1 })
  const view = useRef({ x: 0, y: 0, k: 1 })
  // What the camera keeps framed while nobody has touched it: 'map' | 'path'.
  const follow = useRef('map')
  const frame = useRef(0)
  const [settled, setSettled] = useState(() => !!(map && map.settled))
  const [selected, setSelected] = useState(null)
  const [hover, setHover] = useState(null)
  const [mode, setMode] = useState('map')

  // The route, as layout nodes. Keyed on its content: the radio re-renders on
  // every progress tick and hands over a new array each time.
  const trailKey = radio.trail.map((s) => s.id + ':' + s.kind).join('|')
  const route = useMemo(() => {
    if (!map) return []
    return radio.trail
      .map((s, i) => ({ n: map.byId.get(s.id), kind: s.kind, step: radio.position - (radio.trail.length - 1 - i) }))
      .filter((s) => s.n)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, trailKey])
  const next = radio.upNext[0] && map ? map.byId.get(radio.upNext[0].node.id) : null
  const nextId = next ? next.id : null
  const onRoute = useMemo(() => {
    const m = new Map()
    route.forEach((s) => m.set(s.n.id, s.step))
    return m
  }, [route])

  const fitTo = useCallback(
    (what) => {
      if (!map) return
      const { w, h } = size.current
      if (!w || !h) return
      if (what === 'path' && route.length) {
        const pts = route.map((s) => s.n)
        if (next) pts.push(next)
        view.current = fit(pts, w, h, { pad: 48, maxK: 3.5 })
      } else {
        view.current = fit(map.nodes, w, h, { pad: 16, maxK: 4 })
      }
    },
    [map, route, next]
  )

  /* --- drawing ---------------------------------------------------------- */

  const draw = useCallback(() => {
    frame.current = 0
    const cv = canvasRef.current
    if (!cv || !map) return
    const ctx = cv.getContext('2d')
    const { w, h, dpr } = size.current
    const t = view.current
    const k = t.k

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)
    ctx.save()
    ctx.translate(t.x, t.y)
    ctx.scale(k, k)

    // every link of the Atlas, barely there
    ctx.lineWidth = 0.7 / k
    ctx.strokeStyle = 'rgba(242, 239, 233, 0.05)'
    ctx.beginPath()
    for (const l of map.links) {
      ctx.moveTo(l.source.x, l.source.y)
      ctx.lineTo(l.target.x, l.target.y)
    }
    ctx.stroke()

    // every track, in its genre's colour, stepped back
    const quiet = route.length ? 0.3 : 0.6
    ctx.globalAlpha = quiet
    let last = null
    for (const n of map.nodes) {
      if (n.genre !== last) {
        ctx.fillStyle = gColor(n.genre)
        last = n.genre
      }
      ctx.beginPath()
      ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.globalAlpha = 1

    // the route: older steps fade, leaps are dashed
    const L = route.length
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    for (let i = 1; i < L; i++) {
      const a = route[i - 1].n
      const b = route[i].n
      ctx.globalAlpha = 0.25 + 0.75 * (i / Math.max(1, L - 1))
      ctx.strokeStyle = INK
      ctx.lineWidth = 1.8 / k
      ctx.setLineDash(LEAP.has(route[i].kind) ? [4 / k, 4 / k] : [])
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(b.x, b.y)
      ctx.stroke()
    }
    ctx.setLineDash([])

    // what comes next: a dashed promise from the current track
    const cur = L ? route[L - 1].n : null
    if (cur && next) {
      ctx.globalAlpha = 0.55
      ctx.strokeStyle = gColor(next.genre)
      ctx.lineWidth = 1.4 / k
      ctx.setLineDash([2 / k, 4 / k])
      ctx.beginPath()
      ctx.moveTo(cur.x, cur.y)
      ctx.lineTo(next.x, next.y)
      ctx.stroke()
      ctx.setLineDash([])
      ctx.beginPath()
      ctx.arc(next.x, next.y, next.r + 2 / k, 0, Math.PI * 2)
      ctx.stroke()
    }

    // the tracks on the route, in full colour
    for (let i = 0; i < L; i++) {
      const n = route[i].n
      ctx.globalAlpha = 0.45 + 0.55 * (i / Math.max(1, L - 1))
      ctx.fillStyle = gColor(n.genre)
      ctx.beginPath()
      ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2)
      ctx.fill()
      ctx.lineWidth = 1 / k
      ctx.strokeStyle = BG
      ctx.stroke()
    }
    ctx.globalAlpha = 1

    // where the radio is now
    if (cur) {
      ctx.strokeStyle = gColor(cur.genre)
      ctx.lineWidth = 2 / k
      ctx.beginPath()
      ctx.arc(cur.x, cur.y, cur.r + 5 / k, 0, Math.PI * 2)
      ctx.stroke()
    }
    const sel = selected ? map.byId.get(selected) : null
    if (sel) {
      ctx.strokeStyle = INK
      ctx.lineWidth = 1.5 / k
      ctx.beginPath()
      ctx.arc(sel.x, sel.y, sel.r + 3 / k, 0, Math.PI * 2)
      ctx.stroke()
    }
    ctx.restore()

    // labels, in screen space so they keep their size at any zoom
    const family = getComputedStyle(cv).fontFamily || 'system-ui, sans-serif'
    const label = (n, text, color, weight = 400) => {
      const sx = n.x * k + t.x
      const sy = n.y * k + t.y
      if (sx < -200 || sx > w + 200 || sy < -20 || sy > h + 20) return
      ctx.font = `${weight} 11px ${family}`
      const off = n.r * k + 8
      const tw = ctx.measureText(text).width
      const left = sx + off + tw > w - 6
      const x = left ? sx - off - tw : sx + off
      const y = sy + 4
      ctx.lineWidth = 3.5
      ctx.strokeStyle = BG
      ctx.strokeText(text, x, y)
      ctx.fillStyle = color
      ctx.fillText(text, x, y)
    }
    const nodeOf = (id) => index.node(id)
    if (L > 1) label(route[0].n, 'start', 'rgba(242, 239, 233, 0.6)')
    if (cur) label(cur, nodeOf(cur.id).title, INK, 600)
    const hov = hover && hover !== selected ? map.byId.get(hover) : null
    if (hov && hov !== cur) label(hov, nodeOf(hov.id).title, 'rgba(242, 239, 233, 0.85)')
    if (sel && sel !== cur) label(sel, nodeOf(sel.id).title, INK)
  }, [map, index, route, next, selected, hover])

  const requestDraw = useCallback(() => {
    if (!frame.current) frame.current = requestAnimationFrame(draw)
  }, [draw])

  // Redraw whenever what is drawn changes.
  useEffect(() => {
    requestDraw()
  }, [requestDraw])

  // Size the canvas to its box (and to the screen's pixel density).
  useEffect(() => {
    const box = boxRef.current
    const cv = canvasRef.current
    if (!box || !cv) return
    const ro = new ResizeObserver(() => {
      const r = box.getBoundingClientRect()
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      size.current = { w: r.width, h: r.height, dpr }
      cv.width = Math.round(r.width * dpr)
      cv.height = Math.round(r.height * dpr)
      cv.style.width = `${r.width}px`
      cv.style.height = `${r.height}px`
      if (follow.current) fitTo(follow.current)
      draw()
    })
    ro.observe(box)
    return () => ro.disconnect()
  }, [draw, fitTo])

  // Let the layout settle, a few milliseconds per frame, the camera framing it
  // as it goes. The music never waits for it.
  useEffect(() => {
    if (!map || map.settled) return
    let raf = 0
    const step = () => {
      const t0 = performance.now()
      let done = false
      while (!done && performance.now() - t0 < 10) done = map.tick(1)
      if (follow.current) fitTo(follow.current)
      draw()
      if (done) setSettled(true)
      else raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [map, fitTo, draw])

  // Following the path: keep the newest step in frame as the walk moves on.
  useEffect(() => {
    if (follow.current === 'path') {
      fitTo('path')
      requestDraw()
    }
  }, [trailKey, fitTo, requestDraw])

  const show = (what) => {
    follow.current = what
    setMode(what)
    fitTo(what)
    requestDraw()
  }

  // Escape closes, like the panel.
  useEffect(() => {
    const esc = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [onClose])

  /* --- pan, zoom, pick --------------------------------------------------- */

  const pointers = useRef(new Map())
  const gesture = useRef(null)

  const pick = (sx, sy) => {
    if (!map) return null
    const t = view.current
    const gx = (sx - t.x) / t.k
    const gy = (sy - t.y) / t.k
    let best = null
    let bd = Infinity
    for (const n of map.nodes) {
      const d = (n.x - gx) ** 2 + (n.y - gy) ** 2
      if (d < bd) {
        bd = d
        best = n
      }
    }
    if (!best) return null
    const reach = Math.max(12, best.r * t.k + 6) / t.k
    return bd <= reach * reach ? best.id : null
  }

  const local = (e) => {
    const r = canvasRef.current.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  const zoomAt = (sx, sy, factor) => {
    const t = view.current
    const k = Math.max(0.15, Math.min(14, t.k * factor))
    const f = k / t.k
    view.current = { k, x: sx - (sx - t.x) * f, y: sy - (sy - t.y) * f }
  }

  const leaveFollow = () => {
    follow.current = null
    setMode(null)
  }

  const onPointerDown = (e) => {
    canvasRef.current.setPointerCapture(e.pointerId)
    const p = local(e)
    pointers.current.set(e.pointerId, p)
    gesture.current = { start: p, moved: false, pinch: pointers.current.size === 2 ? null : undefined }
  }

  const onPointerMove = (e) => {
    const p = local(e)
    if (!pointers.current.has(e.pointerId)) {
      // hover, on a mouse only
      if (e.pointerType === 'mouse') {
        const id = pick(p.x, p.y)
        if (id !== hover) setHover(id)
      }
      return
    }
    const prev = pointers.current.get(e.pointerId)
    pointers.current.set(e.pointerId, p)
    const g = gesture.current
    if (!g) return
    if (Math.hypot(p.x - g.start.x, p.y - g.start.y) > 5) g.moved = true
    if (pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()]
      const dist = Math.hypot(a.x - b.x, a.y - b.y)
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
      if (g.pinch) {
        const t = view.current
        view.current = { ...t, x: t.x + mid.x - g.pinch.mid.x, y: t.y + mid.y - g.pinch.mid.y }
        zoomAt(mid.x, mid.y, dist / Math.max(1, g.pinch.dist))
      }
      g.pinch = { dist, mid }
      g.moved = true
    } else {
      const t = view.current
      view.current = { ...t, x: t.x + p.x - prev.x, y: t.y + p.y - prev.y }
    }
    if (g.moved) leaveFollow()
    requestDraw()
  }

  const onPointerUp = (e) => {
    const g = gesture.current
    const wasTap = g && !g.moved && pointers.current.size === 1
    pointers.current.delete(e.pointerId)
    if (pointers.current.size === 0) gesture.current = null
    else if (g) g.pinch = null
    if (wasTap) {
      const p = local(e)
      setSelected(pick(p.x, p.y))
    }
  }

  // Wheel zoom needs a non-passive listener to keep the page from scrolling.
  useEffect(() => {
    const cv = canvasRef.current
    if (!cv) return
    const onWheel = (e) => {
      e.preventDefault()
      const r = cv.getBoundingClientRect()
      zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015))
      leaveFollow()
      requestDraw()
    }
    cv.addEventListener('wheel', onWheel, { passive: false })
    return () => cv.removeEventListener('wheel', onWheel)
  }, [requestDraw])

  /* --- words ------------------------------------------------------------- */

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
          onPointerLeave={() => hover && setHover(null)}
        />
        {!settled && <div className="map-note">drawing the Atlas…</div>}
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
              : 'The walk starts here: the ring is the track playing now.'}
            {' · '}
            {index ? `${index.meta.unique_tracks} tracks, ${index.meta.edges} links` : ''}
            <span className="hint mouse"> · click a track to see it, drag to move, scroll to zoom</span>
            <span className="hint touch"> · tap a track to see it, pinch to zoom</span>
          </p>
        )}
      </div>
    </div>
  )
}
