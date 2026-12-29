/**
 * A Cinematic draft: one stretch of the timeline as a small film, drawn quickly in the path-traced look (render.js --draft <from>,<to>).
 *
 * The same project, timeline, physics bake, camera, motion blur, text and sound as the export has there. Only the 3D pictures are
 * rougher: DRAFT_SHORT_EDGE high, and at the few samples the host gives a job marked `draft` (a mark of the run: no project can set it). Text and 2D are still captured at the design
 * canvas, so they sit where the export has them and stay readable.
 *
 * A draft never stands in for an export. What it writes is under <project>/render/drafts: its films, its segments, its lock and a
 * segment cache of its own (an export deletes every entry of render's cache it does not use, and so does a draft of its cache).
 * project.json is not written.
 *
 * It may be stopped at any moment and asked for again: the pictures drawn so far stay with the host and in the draft's segment cache.
 */
import { lstatSync, readdirSync, rmSync, statSync } from 'fs'
import { join } from 'path'

export const DRAFTS_DIR = 'drafts'
export const DRAFT_SHORT_EDGE = 540
/** The longest stretch, seconds. */
export const DRAFT_MAX_SECONDS = 30
/** The newest draft films a project keeps. */
export const DRAFTS_KEPT = 8
/** The most the host's kept 3D pictures for drafts take (<drafts>/cinematic); the oldest used go first. */
export const DRAFT_FRAMES_BYTES = 2e9

const EPS = 1e-6
const FILM = /^draft-[0-9a-z.-]+\.mp4$/

function draftError(code, message) { return Object.assign(new Error(message), { code }) }

/** `--draft`'s value: `<from>,<to>` in timeline seconds. Throws a line for the caller. */
export function parseDraft(text) {
  const parts = String(text ?? '').split(',').map((s) => (s.trim() === '' ? NaN : Number(s)))
  const [from, to] = parts
  if (parts.length !== 2 || !parts.every(Number.isFinite) || from < 0 || !(to > from)) {
    throw new Error(`--draft must be <from>,<to> in seconds, to after from (got ${JSON.stringify(text)})`)
  }
  if (to - from > DRAFT_MAX_SECONDS + EPS) throw new Error(`a Cinematic draft is at most ${DRAFT_MAX_SECONDS} s long (got ${Math.round((to - from) * 100) / 100} s)`)
  return { from, to }
}

/** The stretch on the frame grid, inside a timeline of `total` seconds: { from, to, a, b } (frames [a, b)). */
export function draftWindow({ from, to }, { fps, total }) {
  const end = Math.round(total * fps)
  const a = Math.round(from * fps), b = Math.min(end, Math.max(a + 1, Math.round(to * fps)))
  if (a >= end) throw draftError('no_cinematic_at', `The timeline ends at ${Math.round(total * 100) / 100} s, before ${from} s.`)
  return { from: a / fps, to: b / fps, a, b }
}

/** The draft's size for an output of `size`: DRAFT_SHORT_EDGE on its short side, never above the output's own, even. */
export function draftSize([width, height]) {
  const k = Math.min(1, DRAFT_SHORT_EDGE / Math.min(width, height))
  const even = (n) => Math.max(2, Math.round((n * k) / 2) * 2)
  return [even(width), even(height)]
}

/** compose's planned segments inside [from, to), those across an edge cut to it (a segment holds one set of layers throughout). */
export function windowSegments(segments, { from, to }) {
  return segments.filter((s) => s.end > from + EPS && s.start < to - EPS)
    .map((s) => ({ ...s, start: Math.max(s.start, from), end: Math.min(s.end, to) }))
}

/** Items on screen in the stretch. */
export function inWindow(items, { from, to }) {
  return items.filter((i) => (i.end ?? Infinity) > from + EPS && (i.start ?? 0) < to - EPS)
}

/**
 * A draft's progress, one log line a 3D picture (the slow part; text and 2D are not counted): `draft: 5/48 pictures, about 130 s
 * left`, the time from the pace of the last pictures drawn. `drew(ms)`: the host drew one now, before `done()` counts it; one
 * taken from an earlier draft is only counted.
 */
export function draftProgress({ total, log, now = Date.now }) {
  const gaps = []
  let done = 0, last = null, fresh = null, left = null
  return {
    drew(ms) { fresh = ms },
    done() {
      done++
      if (fresh !== null) {
        const at = now()
        gaps.push(last === null ? fresh : at - last)
        if (gaps.length > 8) gaps.shift()
        last = at
        fresh = null
      }
      if (gaps.length) left = Math.round((gaps.reduce((a, b) => a + b, 0) / gaps.length) * Math.max(0, total - done) / 1000)
      log(`draft: ${done}/${total} pictures${left === null ? '' : `, about ${left} s left`}`)
    },
  }
}

/** Bytes of `path` and all under it, a file with several names counted once (`seen`: inodes). */
function bytesOf(path, seen) {
  const st = lstatSync(path)
  if (st.isDirectory()) return readdirSync(path).reduce((n, name) => n + bytesOf(join(path, name), seen), 0)
  if (seen.has(st.ino)) return 0
  seen.add(st.ino)
  return st.size
}

/**
 * Keeps the host's draft pictures under `max` bytes: `dir` holds a folder per chunk and `reuse/`, a file per picture. Whole chunk
 * folders and single reuse files go, the longest unused first; nothing outside `dir`, and no link is followed. Pictures used since
 * `since` (ms) stay, so the next small edit still finds this draft's.
 */
export function limitDraftFrames(dir, { max = DRAFT_FRAMES_BYTES, since = Infinity } = {}) {
  try {
    if (!lstatSync(dir).isDirectory()) return
    const list = (d) => { try { return readdirSync(d).map((n) => join(d, n)) } catch { return [] } }
    const reuse = join(dir, 'reuse')
    const all = [...list(dir).filter((p) => p !== reuse), ...list(reuse)].map((p) => ({ p, at: lstatSync(p).mtimeMs })).sort((a, b) => b.at - a.at)
    const seen = new Set()
    let total = 0
    for (const { p, at } of all) {
      total += bytesOf(p, seen)
      if (total > max && at < since) rmSync(p, { recursive: true, force: true })
    }
  } catch { /* the next draft */ }
}

/** Removes the older draft films in `dir`, by name and only there; `keep` (a path) always stays. */
export function pruneDrafts(dir, { keep = null, kept = DRAFTS_KEPT } = {}) {
  let films = []
  try { films = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && FILM.test(e.name)).map((e) => join(dir, e.name)) } catch { return }
  const age = (f) => { try { return statSync(f).mtimeMs } catch { return 0 } }
  const old = films.filter((f) => f !== keep).map((f) => [f, age(f)]).sort((x, y) => y[1] - x[1]).slice(Math.max(0, kept - (keep ? 1 : 0)))
  for (const [f] of old) { try { rmSync(f, { force: true }) } catch { /* the next draft */ } }
}
