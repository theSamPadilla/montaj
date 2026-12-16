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
 *   export async function captureChunk({ page, job, cuts, frameTimes, write, onFrame, log }): Promise<void>
 *       `onFrame(info?)` once per frame written. A frame the host rendered just now passes
 *       `{ frame, ms }`: its render time, without the chunk's one-off setup. That is what
 *       the 2-frame test (render.js --cinematic-test) multiplies out. A job marked
 *       `cinematicTest` is such a test: the host keeps nothing of it but the shot's own
 *       one-off state (a metered exposure, say), so a later render reuses that and nothing else.
 *   export function estimateKey(job): string | null   (optional, §845)
 *       What changes how long the host takes to draw a frame of this shot, and not which of its frames are drawn: the
 *       scene, its bake, the samples, the renderer and this computer. The 2-frame test remembers the frames it timed
 *       under every cinematic shot's key and, while they all match, answers at once from them times the frames the
 *       project has now. Without it, or with no key for a shot, the test runs every time.
 *   export async function prepare(specs, { visit, targets, log }): Promise<void>   (optional)
 *       Once per render, before any chunk is planned or looked up: every cinematic spec of the project, in timeline
 *       order, and `targets`, the ones this render draws (all of them for an export; the test's or the stills' shots).
 *       It makes what one shot's frames depend on that other shots change (one exposure for every shot of one world,
 *       say), opening a shot when it needs its page: `visit(spec, fn)` loads the spec's page exactly as its first chunk's
 *       is loaded and hands it to `fn({ page, cuts, frameTimes, log })` instead of drawing a frame; it returns fn's
 *       answer. It may set fields on the specs, which their chunks' jobs carry and which cacheKey reads: the keys are
 *       stamped again after it (prepareCinematic). An export, the 2-frame test and Cinematic stills all call it, so a
 *       shot draws the same in all three. One that throws is logged and the render goes on as stamped.
 *   export function segmentFilter(job): string | null   (optional)
 *       An ffmpeg video filter for a cinematic segment's 3D layer once its chunks are joined (renderer.js assemble):
 *       a temporal denoise, say, which has to see across chunk seams. It runs on each shot between the scene's camera
 *       cuts, never on the cached chunks, so turning it off or changing it renders nothing again. null: no filter.
 *       Not in cacheKey: it never changes a chunk.
 *
 * No host configured, or one that fails to load or lacks this contract, fails
 * the render with `cinematic_unavailable` before any chunk is drawn: a
 * cinematic render never falls back silently.
 */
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
  hostPromise = import(path).then((host) => {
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
 * §880: the host's prepare (above) over every cinematic spec of `specs`, then their keys stamped again. `targets`: the
 * specs this render draws (default every cinematic spec). Nothing without a cinematic spec or a host without prepare.
 * A prepare that throws is logged and the specs are stamped as they are, so the render goes on.
 */
export async function prepareCinematic(specs, { visit, targets = null, log: write = (m) => console.error(m), env = process.env } = {}) {
  const cine = specs.filter((s) => s.cinematic === true)
  if (!cine.length) return specs
  const host = await scene3dHost(env)
  if (!host || typeof host.prepare !== 'function') return specs
  try {
    await host.prepare(cine, { visit, targets: (targets ?? cine).filter((s) => s.cinematic === true), log: write })
  } catch (err) {
    write(`cinematic prepare failed, each shot as it is: ${err?.message ?? err}`)
  }
  return stampCinematic(specs, env)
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
