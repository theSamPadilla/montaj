// What a page says it drew less of than the project asks for. The 3D stage (the app's library/model3d) fails open with
// a `model3d: ` line on the page console (its look pass failed and the rest draws ungraded, a physics bake was not
// played, textures were halved or failed, a sky is missing), and an overlay that skips a part it could not draw says
// so with an `overlay: ` line. Both use console.warn or console.info. The page's console used to be read for errors only,
// so a final render dropped these and came out degraded without a word. renderer.js now writes each one once per page
// to the render log as `page warning: <line>`, which the app reads, and sample-frame.js adds them to a sample's
// `warnings` (and keeps that frame out of the sample cache).
export const STAGE_WARNING_PREFIX = 'page warning: '
export const STAGE_WARNING_SOURCES = Object.freeze(['model3d: ', 'overlay: '])
const MAX_LEN = 300
// The stage's own report that all went well: how many meshes got levels of detail, and how fast. It counted as a warning, so a sound
// export was said to draw less than asked and such a sample was never cached. Kept here, not only in the stage, because a project
// can carry an older copy of the stage. "levels of detail could not be made" stays a warning.
const NOT_A_WARNING = 'model3d: levels of detail for '

/** A page console message `{ type, text }` -> its line (trimmed, at most 300 characters), or null. */
export function stageWarningOf({ type, text } = {}) {
  if (type !== 'warning' && type !== 'warn' && type !== 'info' && type !== 'log') return null
  const t = String(text ?? '').trim()
  if (t.startsWith(NOT_A_WARNING) || !STAGE_WARNING_SOURCES.some((p) => t.startsWith(p))) return null
  return t.length > MAX_LEN ? `${t.slice(0, MAX_LEN - 3)}...` : t
}

// What a cinematic host says it left out or drew differently, returned from captureChunk as `{ notes: [string] }` (scene3d-host.js).
// Each becomes a `page warning: model3d: In the 3D scene at m:ss: <text>` line, so it reaches the person through the same route
// as the page's own warnings. A host that returns nothing, or something malformed, is as before: never an error, never a slower export.
export const HOST_NOTES_PER_CHUNK = 40
export const HOST_NOTES_LINES = 8

/** A host's returned `notes` -> clean strings: text only, trimmed, at most 300 characters, each once, at most 40 (the lines end "and N more"). */
export function cleanHostNotes(notes) {
  if (!Array.isArray(notes)) return []
  const out = []
  for (const n of notes) {
    if (typeof n !== 'string') continue
    const t = n.replace(/\s+/g, ' ').trim()
    if (!t) continue
    const c = t.length > MAX_LEN ? `${t.slice(0, MAX_LEN - 3)}...` : t
    if (!out.includes(c)) out.push(c)
    if (out.length >= HOST_NOTES_PER_CHUNK) break
  }
  return out
}

/** Seconds -> m:ss, for the scene a note is about. */
export function sceneClock(seconds) {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/**
 * The log lines for the notes of a render's 3D chunks. `entries`: [{ scene, at, text }] in any order (scene: the segment's id,
 * at: its first second with that note). A note met in several chunks of one scene is one line, with the first time. Lines
 * run in time order; more than HOST_NOTES_LINES end with "and N more" in the last place, so nothing goes silently.
 */
export function hostNoteLines(entries) {
  const merged = new Map()
  for (const e of entries) {
    const k = `${e.scene}\u0000${e.text}`
    const had = merged.get(k)
    if (!had || e.at < had.at) merged.set(k, { at: e.at, text: e.text })
  }
  const rows = [...merged.values()].sort((a, b) => a.at - b.at)
  const line = (r) => `${STAGE_WARNING_PREFIX}model3d: In the 3D scene at ${sceneClock(r.at)}: ${r.text}`
  if (rows.length <= HOST_NOTES_LINES) return rows.map(line)
  const shown = rows.slice(0, HOST_NOTES_LINES - 1)
  return [...shown.map(line), `${STAGE_WARNING_PREFIX}model3d: and ${rows.length - shown.length} more notes about the 3D scenes`]
}
