/**
 * A host that renders a 3D chunk itself (the app's path-traced look).
 *
 * The render stays the same up to the chunk's page: it is loaded, guarded and
 * ready (`window.__setFrame`) exactly as for a capture. For a job marked
 * `cinematic` (render.js: a full 3D shot, `settings.look3d === 'cinematic'`),
 * renderer.js hands that page to the host module named by MONTAJ_SCENE3D_NATIVE
 * instead of screenshotting it. The host steps the page itself, renders each
 * frame, and writes one PNG per output frame through `write`, in order; the
 * chunk encode is unchanged (one capture per frame, as a page that averages its
 * own motion blur).
 *
 * The host module's contract:
 *   export const version: string
 *   export function cacheKey(job): string
 *       Everything about the host that changes a cinematic chunk's pixels: its
 *       renderer and version, the samples the job's `look3dQuality` maps to,
 *       denoising, its look calibration. It is the job's `cinematicKey`
 *       (stampCinematic) and goes into the segment-cache key (segment-cache.js),
 *       so a chunk rendered at another quality or by another renderer is never
 *       reused.
 *   export async function captureChunk({ page, job, cuts, frameTimes, write, onFrame, log }): Promise<void | { notes?: string[], keep?: boolean }>
 *       `notes`: what the host left out or drew differently for this chunk, one sentence each in words a person knows (no internal
 *       names). Each becomes a `page warning: model3d: In the 3D scene at m:ss: <note>` line in the render log (once per scene,
 *       with the first time), and is kept with the chunk in the segment cache so a reused chunk tells it again
 *       (stage-warnings.js hostNoteLines). Anything else returned, or nothing, is ignored.
 *       `keep: false`: a picture of this chunk is still wrong, so the chunk (or the still) goes into this export and is not kept
 *       for the next one, which draws it again. Its notes are told all the same. Any other value keeps it.
 *       `onFrame(info?)` once per frame written. A frame the host rendered just now passes
 *       `{ frame, ms }`: its render time, without the chunk's one-off setup. That is what
 *       the 2-frame test (render.js --cinematic-test) multiplies out. A job marked
 *       `cinematicTest` is such a test: the host keeps nothing of it but the shot's own
 *       one-off state (a metered exposure, say), so a later render reuses that and nothing else.
 *       A job marked `draft` (render.js --draft) is a small, quick picture of the shot: the host draws it at few samples and
 *       keeps its frames apart from an export's, under render/drafts/cinematic, whose size draft.js limits. No project sets it.
 *   export function estimateKey(job): string | null   (optional, §845)
 *       What changes how long the host takes to draw a frame of this shot, and not which of its frames are drawn: the
 *       scene, its bake, the samples, the renderer and this computer. The 2-frame test remembers the frames it timed
 *       under the key of the shot it drew them from and, while that matches, answers at once from them times the frames
 *       the project has now. Without it, or with no key for that shot, the test runs every time.
 *   export function segmentFilter(job): string | null   (optional)
 *       An ffmpeg video filter for a cinematic segment's 3D layer once its chunks are joined (renderer.js assemble):
 *       a temporal denoise, say, which has to see across chunk seams. It runs on each shot between the scene's camera
 *       cuts, never on the cached chunks, so turning it off or changing it renders nothing again. null: no filter.
 *       Not in cacheKey: it never changes a chunk.
 *
 *   export async function shotExposure({ page, job, frameTimes, log }): Promise<{ k, knee, ... } | null>   (optional)
 *       The exposure of shot `job`, for another shot that names it (`props.exposureFrom`, linkExposures). Called first with
 *       `page` null: what an earlier measurement left, or null when the shot has to be measured, and then again with that
 *       shot's own page, loaded and guarded as for its chunk. What it gives goes to captureChunk as `job.exposure`. The
 *       host's cacheKey covers `job.exposureSpec` (the named shot's spec), so a change to that shot renders this one again.
 *       An answer without a finite `k` and `knee` above 0 (usableExposure) is a failed measurement: the shot is drawn at its
 *       own exposure, the log says so, and neither its chunks nor its stills are kept for the next export.
 *
 * No host configured, or one that fails to load or lacks this contract, fails
 * the render with `cinematic_unavailable` before any chunk is drawn: a
 * cinematic render never falls back silently.
 */
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

export const SCENE3D_NATIVE_ENV = 'MONTAJ_SCENE3D_NATIVE'
export const LOOK3D_CINEMATIC = 'cinematic'

let hostPromise = null
let hostPath = null

export class CinematicUnavailableError extends Error {
  constructor(message) {
    super(message)
    this.code = 'cinematic_unavailable'
  }
}

// Per-frame render times the host reports (onFrame's `{ frame, ms, peakBytes?, gpuBytes?, gpuLimitBytes? }`: the renderer's
// peak memory so far, its GPU allocations at their peak and the GPU memory the process may keep), for --cinematic-test.
const frameListeners = new Set()

/** Hear each cinematic frame's `{ id, frame, ms, peakBytes?, gpuBytes?, gpuLimitBytes? }`. Returns the unsubscribe. */
export function onCinematicFrame(cb) {
  frameListeners.add(cb)
  return () => frameListeners.delete(cb)
}

/** renderer.js: a host's onFrame info for chunk `id`. A listener that throws never fails the render. */
export function reportCinematicFrame(id, info) {
  if (!info || typeof info.ms !== 'number') return
  for (const cb of [...frameListeners]) {
    const mem = {}
    for (const k of ['peakBytes', 'gpuBytes', 'gpuLimitBytes']) if (Number.isFinite(info[k]) && info[k] > 0) mem[k] = info[k]
    try { cb({ id, frame: info.frame, ms: info.ms, ...mem }) } catch { /* a listener never fails the render */ }
  }
}

/**
 * `props.exposureFrom` on a cinematic 3D item: the id of another item whose exposure it is drawn at, so two shots of one
 * place match at the cut. Sets `exposureSpec` on such a spec: the spec it names, or, when that one names another in turn, the
 * last of the chain. A name that leads nowhere (no such item, one not drawn in Cinematic, a circle) sets nothing: the shot
 * keeps its own exposure, and the answer says so. `itemIdOf` gives a spec's item id. Specs without the
 * prop are untouched. The answer: `[{ id, why }]`, one for each shot that keeps its own (exposureNote makes the line).
 */
export function linkExposures(specs, itemIdOf) {
  const cine = new Map(), notes = []
  for (const s of specs) if (s.cinematic === true && !cine.has(itemIdOf(s))) cine.set(itemIdOf(s), s)
  const named = (s) => { const v = s.props?.exposureFrom; return v === undefined || v === null || v === '' ? null : v }
  for (const spec of specs) {
    if (spec.cinematic !== true || named(spec) === null) continue
    const seen = new Set([spec])
    let at = spec, why = null
    while (named(at) !== null) {
      const next = cine.get(named(at))
      if (!next) { why = `"${named(at)}" is not a shot drawn in Cinematic`; break }
      if (seen.has(next)) { why = 'the names go in a circle'; break }
      seen.add(next)
      at = next
    }
    if (why) notes.push({ id: itemIdOf(spec), why })
    else spec.exposureSpec = at
  }
  return notes
}

/**
 * linkExposures for the host that will draw them: one without shotExposure measures no shot for another, so the links are
 * taken off again before the cache keys are made, and every export says so. A host that cannot be loaded is stampCinematic's
 * to report.
 */
export async function linkHostExposures(specs, itemIdOf, env = process.env) {
  const notes = linkExposures(specs, itemIdOf)
  const linked = specs.filter((s) => s.exposureSpec)
  if (!linked.length) return notes
  let host = null
  try { host = await scene3dHost(env) } catch { return notes }
  if (!host || typeof host.shotExposure === 'function') return notes
  for (const s of linked) { delete s.exposureSpec; notes.push({ id: itemIdOf(s), why: 'this renderer cannot use another shot\'s' }) }
  return notes
}

/** linkExposures' answer as one line, however many shots it is about (what reads the log keeps few lines), or null. */
export function exposureNote(notes) {
  const clip = (v, max) => { const t = String(v).replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 3)}...` : t }
  const more = (all, max, sep) => all.slice(0, max).join(sep) + (all.length > max ? ` and ${all.length - max} more` : '')
  const byWhy = new Map()
  for (const { id, why } of notes) byWhy.set(why, (byWhy.get(why) ?? new Set()).add(id))
  if (!byWhy.size) return null
  const parts = [...byWhy].map(([why, ids]) => `${more([...ids].map((id) => `"${clip(id, 24)}"`), 3, ', ')} ${ids.size > 1 ? 'keep their' : 'keeps its'} own exposure: ${clip(why, 70)}`)
  return clip(`${more(parts, 2, '; ')} (exposureFrom).`, 300)
}

/** Whether `e` is an exposure a shot can be drawn at: a gain and a knee, both finite and above 0. */
export function usableExposure(e) {
  return [e?.k, e?.knee].every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)
}

/** The project's 3D look: 'cinematic' when asked for, else 'standard'. */
export function look3dOf(settings) {
  return settings?.look3d === LOOK3D_CINEMATIC ? LOOK3D_CINEMATIC : 'standard'
}

/** The quality a cinematic job asks its host for: the project's `look3dQuality`, else 'standard'. The host maps it to samples. */
export function look3dQualityOf(settings) {
  const q = settings?.look3dQuality
  return typeof q === 'string' && /^[a-z0-9-]{1,32}$/.test(q) ? q : 'standard'
}

/** Whether a cinematic job asks its host's segment filter (segmentFilter): yes unless the project's `look3dDenoise` is false. */
export function look3dDenoiseOf(settings) {
  return settings?.look3dDenoise !== false
}

/**
 * The host's filter for cinematic segment `job` (segmentFilter), or null: a job that is not cinematic, no host, a host
 * without the export, or one that throws or gives no string. Never throws: a filter that cannot be had is no filter.
 */
export async function segmentFilterOf(job, env = process.env) {
  if (job?.cinematic !== true) return null
  try {
    const host = await scene3dHost(env)
    if (!host || typeof host.segmentFilter !== 'function') return null
    const vf = host.segmentFilter(job)
    return typeof vf === 'string' && vf.trim() ? vf : null
  } catch {
    return null
  }
}

/** The host module, loaded once per process; null when none is configured. */
export async function scene3dHost(env = process.env) {
  const path = env[SCENE3D_NATIVE_ENV] || null
  if (!path) return null
  if (hostPromise && hostPath === path) return hostPromise
  hostPath = path
  // A path or a file URL. import() reads a path as a URL, where a Windows drive letter is a protocol and a # or a % in a
  // folder's name means something else.
  hostPromise = import(isAbsolute(path) ? pathToFileURL(path).href : path).then((host) => {
    if (typeof host.version !== 'string' || !host.version || typeof host.cacheKey !== 'function' || typeof host.captureChunk !== 'function') {
      throw new Error('it does not export version, cacheKey and captureChunk')
    }
    return host
  }).catch((err) => {
    hostPromise = null
    throw new CinematicUnavailableError(`The path-traced renderer could not be loaded: ${err?.message ?? err}`)
  })
  return hostPromise
}

/**
 * §845: the host's estimateKey for every cinematic spec, in order, or null: no cinematic spec, no host (or one that fails
 * to load), a host without estimateKey, or a spec it gives no key (or throws on). Null means nothing is remembered.
 */
export async function estimateKeysOf(specs, env = process.env) {
  const cine = specs.filter((s) => s.cinematic === true)
  if (!cine.length) return null
  let host
  try { host = await scene3dHost(env) } catch { return null }
  if (!host || typeof host.estimateKey !== 'function') return null
  const keys = []
  for (const spec of cine) {
    let k
    try { k = host.estimateKey(spec) } catch { return null }
    if (typeof k !== 'string' || !k) return null
    keys.push(k)
  }
  return keys
}

/**
 * Stamps every cinematic spec with its host's `cinematicKey` before any chunk is
 * planned or looked up in the cache. Fails with cinematic_unavailable when a spec
 * is cinematic and no host can render it. Specs that are not cinematic are untouched.
 */
export async function stampCinematic(specs, env = process.env) {
  const cine = specs.filter((s) => s.cinematic === true)
  if (!cine.length) return specs
  const host = await scene3dHost(env)
  if (!host) throw new CinematicUnavailableError('The path-traced renderer is not available on this machine.')
  for (const spec of cine) {
    const key = host.cacheKey(spec)
    if (typeof key !== 'string' || !key) throw new CinematicUnavailableError('The path-traced renderer gave no cache key.')
    spec.cinematicKey = `${host.version}|${key}`
  }
  return specs
}
