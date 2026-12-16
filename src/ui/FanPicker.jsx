import React from 'react'
import { gColor } from '../theme.js'

/* Touch picking for the dense genre clusters — the Atlas's fan
   (new-release-atlas: src/components/FanPicker.jsx), in the radio's dark room.

   At the whole-map zoom a track is a few px wide and its neighbour a few px
   away, while a fingertip covers ~44 px: a tap lands on dozens of tracks at
   once. So a tap in a crowded spot first brings the camera closer, then fans
   the nearest tracks out with their names; a precise tap on a lone disc picks
   it directly (that logic lives in AtlasMap). Entries open in two curved
   columns, ( ), around the tapped point: tracks lying left of it go left,
   the others right, each column ordered by height, so the leader lines back
   to the map barely cross. The centre button leaves the fan for a map two
   times closer.

   The layer lets every touch through except on its buttons: a pan or a pinch
   on the map still works, and closes the fan. */

const INK = '#f2efe9'
const MUTED = '#8b867f'
const BG = '#0d0d0f'
const ACCENT = '#1fb6e8'

const clamp = (v, a, b) => Math.max(a, Math.min(b, v))
const ITEM = 34 // disc diameter of an entry (finger-sized)
const GAP = 42 // vertical step between entries
const COL = 40 // horizontal distance of each column from the centre
const LABEL_W = 118 // max label width: two columns fit a 360 px phone
const FAN_RING = 46 // the area the fan gathered (= FAN_REACH)
// The Atlas keeps the fan clear of its header and its playlist bar; here the
// head and the foot sit outside the canvas, so a small inset is enough.
const TOP = 12
const BOTTOM = 12

export default function FanPicker({ fan, dims, onPick, onZoomIn }) {
  const byX = [...fan.items].sort((a, b) => a.sx - b.sx)
  const half = Math.floor(byX.length / 2)
  const cols = [byX.slice(0, half), byX.slice(half)].map((c) => c.sort((a, b) => a.sy - b.sy))
  const rows = Math.max(cols[0].length, cols[1].length)
  const minX = COL + ITEM / 2 + 6 + LABEL_W + 8
  const maxX = dims.w - minX
  const cx = minX <= maxX ? clamp(fan.x, minX, maxX) : dims.w / 2
  const halfH = ((rows - 1) * GAP) / 2 + ITEM / 2
  const cy = clamp(fan.y, TOP + halfH, dims.h - BOTTOM - halfH)
  const placed = []
  cols.forEach((c, side) => {
    c.forEach((it, j) => {
      const rel = c.length > 1 ? (j / (c.length - 1)) * 2 - 1 : 0 // -1..1
      const dx = COL + 16 * (1 - rel * rel) // ( ) curve
      placed.push({
        ...it,
        px: cx + (side ? dx : -dx),
        py: cy + (j - (c.length - 1) / 2) * GAP,
        right: side === 1,
      })
    })
  })
  const R = ITEM / 2
  return (
    <div className="fan">
      <div className="fan-veil" />
      <svg width={dims.w} height={dims.h} className="fan-lines">
        <circle cx={fan.x} cy={fan.y} r={FAN_RING} fill="none" stroke={MUTED} strokeDasharray="3 3" />
        {placed.map((p) => (
          <g key={p.d.id}>
            <line x1={p.sx} y1={p.sy} x2={p.px} y2={p.py} stroke={INK} strokeOpacity={0.35} strokeWidth={1} />
            <circle cx={p.sx} cy={p.sy} r={4} fill={gColor(p.d.genre)} stroke={INK} strokeWidth={1.2} />
          </g>
        ))}
      </svg>
      {placed.map((p, i) => (
        <button
          key={p.d.id}
          className={`fan-item${p.right ? ' right' : ''}`}
          aria-label={`${p.d.title} — ${p.d.artist}`}
          onClick={() => onPick(p.d)}
          style={{
            top: p.py - R,
            height: ITEM,
            ...(p.right ? { left: p.px - R } : { right: dims.w - p.px - R }),
            transformOrigin: p.right ? `${R}px ${R}px` : `calc(100% - ${R}px) ${R}px`,
            '--fx': `${p.sx - p.px}px`,
            '--fy': `${p.sy - p.py}px`,
            animationDelay: `${i * 0.018}s`,
          }}
        >
          <span className="disc" style={{ width: ITEM, height: ITEM, flexBasis: ITEM, background: gColor(p.d.genre), borderColor: BG }} />
          <span className="lbl" style={{ maxWidth: LABEL_W }}>
            <span className="t">{p.d.title}</span>
            <span className="a">{p.d.artist}</span>
          </span>
        </button>
      ))}
      {fan.more && (
        <button className="fan-zoom" aria-label="Zoom in closer" onClick={onZoomIn} style={{ left: cx - 20, top: cy - 20 }}>
          <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
            <circle cx="7.5" cy="7.5" r="5.5" fill="none" stroke={ACCENT} strokeWidth="2" />
            <path d="M12 12l4.5 4.5M7.5 5v5M5 7.5h5" stroke={INK} strokeWidth="1.8" strokeLinecap="round" />
          </svg>
        </button>
      )}
    </div>
  )
}
