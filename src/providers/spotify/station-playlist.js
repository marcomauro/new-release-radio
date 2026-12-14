/* ----------------------------------------------------------------------------
   providers/spotify/station-playlist.js — the radio's one playlist.

   Playlist mode plays from a private playlist the radio owns, instead of from
   the seed track's album plus the user's shared queue. The walk appends to it;
   Spotify plays through it by itself; the user's own queue stays theirs (what
   they add plays first, then Spotify comes back to the playlist).

   What the field tests established (docs/spike-0b-results.md), and what this
   module therefore does:

   • **One playlist, reused, never deleted.** Deleting needs a library scope the
     radio does not ask for (`/followers` is gone; `/me/library` refuses with the
     playlist scopes). It is found again by the marker in its description.
   • **A write reaches the playing client late.** Appends show in 2–3 s, some in
     16–23 s; a `play` sent within ~1 s of a write plays the client's OLD copy
     (or nothing, on a brand-new playlist). So every `play` waits until
     PROPAGATE_MS after the last write — `settle()`.
   • **Removals never reach a playing client.** The content is replaced only at
     a start, right before a `play` that reloads it; nothing is ever removed
     mid-play.

   The record here (`items`, `cursor`) is what WE wrote. The client's own view
   is read through `/me/player/queue` by the provider.
   -------------------------------------------------------------------------- */

import * as api from './api.js'

export const PROPAGATE_MS = 3500
// An append not yet visible in the client's queue after this long is treated as
// lost (the slowest seen arrived after 23 s).
export const LATE_APPEND_MS = 30000

const LS_ID = 'nrr_sp_station_playlist'
const NAME = 'New Release Radio'
const MARK = '[new-release-radio station]'
const DESCRIPTION = `Played by New Release Radio while you listen — it rewrites itself. ${MARK}`

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function readId() {
  try {
    return localStorage.getItem(LS_ID) || null
  } catch (e) {
    return null
  }
}

function writeId(id) {
  try {
    if (id) localStorage.setItem(LS_ID, id)
    else localStorage.removeItem(LS_ID)
  } catch (e) {
    /* private mode: it is found again by its marker */
  }
}

export function createStationPlaylist() {
  let id = readId()
  let verified = false
  let items = [] // uris as written, in order
  let cursor = -1 // index of the item on air, as far as we know
  let writtenAt = 0
  const appendedAt = new Map() // uri -> when it was appended

  const uri = () => (id ? `spotify:playlist:${id}` : null)

  /**
   * Find the radio's playlist, or make it (`create: false` only looks — for a
   * page that joins a session and must recognise the playlist on air).
   * Throws the api error shape.
   */
  async function ensure({ create = true } = {}) {
    if (id && verified) return id
    if (id) {
      try {
        const p = await api.playlist(id)
        if (p && (p.description || '').includes(MARK)) {
          verified = true
          return id
        }
      } catch (e) {
        if (api.isNetworkError(e)) throw e
        // 404, or not ours any more: look for it by its marker below.
      }
      id = null
    }
    for (let offset = 0; offset < 500; offset += 50) {
      // eslint-disable-next-line no-await-in-loop
      const page = await api.myPlaylists(offset)
      const list = (page && page.items) || []
      const hit = list.find((p) => p && (p.description || '').includes(MARK))
      if (hit) {
        id = hit.id
        break
      }
      if (!page || !page.next) break
    }
    if (!id && !create) return null
    if (!id) {
      const made = await api.createPlaylist({ name: NAME, public: false, description: DESCRIPTION })
      id = made && made.id
      if (!id) throw { kind: api.HTTP, status: 500, message: 'Spotify did not return the new playlist' }
    }
    verified = true
    writeId(id)
    return id
  }

  return {
    ensure,
    uri,
    /** Is this the context of the radio's playlist? */
    isOurs(contextUri) {
      return !!contextUri && contextUri === uri()
    },
    items: () => items,
    cursor: () => cursor,
    /** What we wrote after the track on air. */
    ahead: () => items.slice(cursor + 1),
    has: (u) => items.includes(u),
    appendedAt: (u) => appendedAt.get(u) || 0,

    /** New content, for a start. The client sees it only after `settle()` + a `play`. */
    async replace(uris) {
      await ensure()
      await api.replaceItems(id, uris)
      items = [...uris]
      cursor = -1
      writtenAt = Date.now()
      appendedAt.clear()
    },

    async append(uris) {
      await ensure()
      await api.addItems(id, uris)
      const now = Date.now()
      for (const u of uris) {
        items.push(u)
        appendedAt.set(u, now)
      }
      writtenAt = now
    },

    /** Wait until a `play` will see what we wrote. */
    async settle() {
      const left = writtenAt + PROPAGATE_MS - Date.now()
      if (left > 0) await wait(left)
    },
    sinceWrite: () => Date.now() - writtenAt,

    /**
     * Move the cursor onto `u`, the track on air. Searches forward from the
     * cursor first: the walk avoids repeats, but a track may appear twice.
     * @returns {number} the index, or -1 when we did not write it
     */
    locate(u) {
      if (!u) return -1
      let i = items.indexOf(u, Math.max(0, cursor))
      if (i < 0) i = items.lastIndexOf(u)
      if (i >= 0) cursor = i
      return i
    },

    /** Rebuild the record from Spotify: joining a session already on it. */
    async load() {
      await ensure()
      const all = []
      for (let offset = 0; offset < 10000; offset += 100) {
        // eslint-disable-next-line no-await-in-loop
        const page = await api.playlistUris(id, offset)
        all.push(...page.items)
        if (!page.next) break
      }
      items = all
      cursor = -1
      appendedAt.clear()
    },

    lastWrite: () => writtenAt,

    reset() {
      items = []
      cursor = -1
      appendedAt.clear()
    },
  }
}
