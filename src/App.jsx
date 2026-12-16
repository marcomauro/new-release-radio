import React, { useEffect, useRef, useState } from 'react'
import { useRadio } from './radio/useRadio.js'
import { CAPS } from './providers/index.js'
import Cover from './ui/Cover.jsx'
import Controls, { ProgressBar } from './ui/Controls.jsx'
import OutputPill from './ui/OutputPill.jsx'
import ConnectPill from './ui/ConnectPill.jsx'
import Panel from './ui/Panel.jsx'
import AtlasMap from './ui/AtlasMap.jsx'
import { gColor, gLabel } from './theme.js'

/* One screen: the cover of what is playing, the two lines that name it, the
   reason the walk chose it, and one set of controls. Everything else is behind
   a chip.

   There is exactly ONE set of controls on this page — ours. Spotify Connect
   plays on the user's own device; YouTube's terms want the video on screen, so
   it plays in the cover's place (ui/Cover.jsx), still driven by the same
   controls. */

// Touch + no hover: a phone or a tablet. Used for the one decision that really
// differs there — Connect first (a phone browser stops a YouTube video the
// moment the screen locks), YouTube as a named fallback.
const isTouchDevice = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(hover: none) and (pointer: coarse)').matches

const MapGlyph = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <circle cx="5" cy="17" r="2.2" fill="currentColor" stroke="none" />
    <circle cx="12" cy="7" r="2.2" fill="currentColor" stroke="none" />
    <circle cx="19" cy="15" r="2.2" fill="currentColor" stroke="none" />
    <path d="M6.3 15.2 10.7 8.8M13.6 8.6l4 4.8" />
  </svg>
)

const GearGlyph = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
  </svg>
)

export default function App() {
  const radio = useRadio()
  // false, or the panel tab to open on
  const [panel, setPanel] = useState(false)
  const [map, setMap] = useState(false)
  const [touch] = useState(isTouchDevice)
  const hostRef = useRef(null)

  const node = radio.current
  const genre = node ? node.genre : null

  // The genre tints the whole room (dot, progress line, ambient glow).
  useEffect(() => {
    document.documentElement.style.setProperty('--genre', gColor(genre))
  }, [genre])

  // A video player (YouTube) needs a DOM host: it gets one inside the cover,
  // where it stays visible.
  const provider = radio.provider
  const needsHost = !!(provider && provider.mount)
  const isVideo = !!(provider && provider.caps.has(CAPS.VIDEO))
  useEffect(() => {
    if (!needsHost || !hostRef.current) return
    provider.mount(hostRef.current)
    return () => provider.unmount && provider.unmount()
  }, [provider, needsHost])

  // Space toggles playback, → skips: a radio should be usable without looking.
  useEffect(() => {
    const onKey = (e) => {
      if (e.target && /input|textarea/i.test(e.target.tagName)) return
      if (e.code === 'Space') {
        e.preventDefault()
        radio.toggle()
      } else if (e.code === 'ArrowRight') radio.next()
      else if (e.key === 's') setPanel((p) => (p ? false : 'path'))
      else if (e.key === 'm') setMap((m) => !m)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [radio])

  if (radio.phase === 'loading') return <div className="center">tuning in…</div>
  if (radio.phase === 'error')
    return (
      <div className="center">
        {radio.error}
        <br />
        the radio needs the New Release Atlas archive to walk.
      </div>
    )

  const upNext = radio.upNext[0]

  // The volume is pointless on a phone playing to itself (Spotify refuses the
  // command, the buttons on the side already do it) and useful the moment the
  // stream is on a speaker or a computer. So on touch it follows the output.
  const showVolume = !touch || (!!radio.currentOutput && !radio.outputIsHandset)

  return (
    <div className="screen">
      <div
        className="ambient"
        style={radio.cover ? { backgroundImage: `url(${radio.cover.url})` } : undefined}
      />

      <div className="topbar">
        <span className="wordmark">New Release Radio</span>
        <span className="spacer" />
        {/* Devices when connected; the way in when not. One of the two is
            always there, so the main screen never dead-ends. */}
        {radio.canChooseOutput ? (
          <OutputPill
            outputs={radio.outputs}
            current={radio.currentOutput}
            onSelect={radio.selectOutput}
            onRefresh={radio.refreshOutputs}
            link={radio.link}
          />
        ) : radio.canConnect ? (
          <ConnectPill onConnect={radio.connectSpotify} />
        ) : null}
        <button
          className="chip accent"
          onClick={() => setPanel('path')}
          title={`Path through the Atlas: ${radio.ruleset.label}${radio.ruleset.custom ? ', tuned by hand' : ''}`}
        >
          {radio.ruleset.label}
          {radio.ruleset.custom ? '*' : ''}
        </button>
        {/* The map of the Atlas with the route walked so far. */}
        <button className="chip map" onClick={() => setMap(true)} title="The Atlas map and the path the radio has walked (m)">
          <MapGlyph />
          <span>map</span>
        </button>
        {/* Settings: the player, the rules, where to start. It used to be
            labelled with the player's name ("Spotify Connect"), which read as a
            button that connects rather than the door to the settings. The
            player is still named, in the tooltip and in the panel. */}
        <button
          className="chip settings"
          onClick={() => setPanel('player')}
          title={`Settings (s)${provider ? ` — playing through ${provider.label}` : ''}`}
          aria-label="settings"
        >
          <GearGlyph />
          <span className="wide">settings</span>
        </button>
      </div>

      <div className="stage">
        {/* The cover gets a SLOT, not a size of its own. The slot takes whatever
            height the stage has left over, and the cover is the largest square
            that fits inside it (see `.cover-slot`, `.cover`). Sized from the
            viewport instead, it could not shrink when the window got short — it
            overflowed upward and sat on top of the pills. */}
        <div className="cover-slot">
          <Cover
            cover={radio.cover}
            node={node}
            started={radio.started}
            playing={radio.playing}
            onPlay={radio.play}
            connectFirst={touch && !radio.canChooseOutput && radio.canConnect && !radio.providerChosen}
            onConnect={radio.connectSpotify}
            playHereLabel={provider ? provider.label : ''}
            why={radio.why}
            videoHost={needsHost && isVideo ? hostRef : null}
          />
        </div>

        <div className="meta">
          <div className="title">{node ? node.title : '—'}</div>
          <div className="artist">{node ? (node.artists || [node.artist]).join(', ') : ''}</div>
          <div className="why">
            <span className="dot" />
            {gLabel(genre)}
            {node && node.bpm ? ` · ${node.bpm} bpm` : ''}
            {radio.why && radio.why.kind !== 'seed' ? ` · ${radio.why.text}` : ''}
          </div>
        </div>

        <ProgressBar
          position={radio.progress.position}
          duration={radio.progress.duration}
          seekable={!!(provider && provider.caps.has(CAPS.SEEK))}
          onSeek={radio.seek}
        />

        <Controls
          playing={radio.playing}
          onToggle={radio.toggle}
          onNext={radio.next}
          onReseed={() => radio.reseed()}
          volume={radio.volume}
          canSetVolume={radio.canSetVolume}
          onVolume={radio.setVolume}
          volumeReason={radio.volumeNote || 'this player does not expose a volume control'}
          onVolumeUnavailable={radio.explainVolume}
          showVolume={showVolume}
        />
      </div>

      {radio.notice ? <div className="notice">{radio.notice}</div> : null}

      <div className="footer">
        <span className="label">next</span>
        <button className="next" onClick={radio.next} title="skip to it" disabled={!upNext}>
          {upNext ? (
            <>
              {upNext.node.title} — {upNext.node.artist}
              <span style={{ color: 'var(--dim)' }}>
                {upNext.why ? ` · ${upNext.why.text}` : ''}
              </span>
            </>
          ) : (
            '…'
          )}
        </button>
        <span className="label" title="tracks into this walk">
          #{radio.position + 1}
        </span>
      </div>

      {panel && <Panel radio={radio} initialTab={panel} onClose={() => setPanel(false)} />}
      {map && <AtlasMap radio={radio} onClose={() => setMap(false)} />}
    </div>
  )
}
