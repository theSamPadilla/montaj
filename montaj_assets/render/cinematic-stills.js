/**
 * Cinematic stills: the path-traced look's test frames kept as pictures (render.js --cinematic-test --keep-frames).
 *
 * The 2-frame test (render.js --cinematic-test) renders frames of the project's cinematic shots through the host and
 * throws them away once timed. Kept, they are the only way to see the Cinematic look before an export: an AI that set
 * the look can check it. A kept frame is the host's own PNG, byte for byte (keepingWrite tees what the host hands the
 * chunk's encode), so a still at the test's frames is the very frame the test rendered.
 *
 * Where: <project>/render/cinematic-stills/<key>/f<frame>.png, the frame in its shot's own numbering, beside
 * f<frame>.json ({ v, frame, ms, peakBytes?, gpuBytes?, gpuLimitBytes? }: what the host reported when it drew it). The
 * key (cinematicStillKey) is the shot as it is drawn: the host's estimate key (scene, bake, stage, renderer, samples,
 * computer), its cache key, the page's inputs (props, window, keyframes), its length and the export's size, scale, rate
 * and motion blur. A changed scene is a new key and a new folder, so two versions of a scene never share a file, and
 * an unchanged shot answers from the files at once. Each file is written whole and renamed into place, so two runs of
 * one key never show a reader half a frame. The newest CINEMATIC_STILLS_KEPT folders stay; older ones go.
 */
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, readdirSync, statSync, utimesSync } from 'fs'
import { join } from 'path'

export const CINEMATIC_STILLS_DIR = 'cinematic-stills'
export const CINEMATIC_STILLS_KEPT = 24

const r6 = (x) => Math.round(x * 1e6) / 1e6
const pad = (f) => String(f).padStart(5, '0')
const sha = (s) => createHash('sha256').update(s).digest('hex')

/** A stills error with a code render.js fails with (serve passes it on). */
function stillsError(code, message) {
  return Object.assign(new Error(message), { code })
}

/** The cinematic shot on screen at timeline second `t`: inside its window (its end too, for the last frame), the top one
 *  (`layerTrack`, then the later spec) where two overlap. null when none is. */
function shotAt(cine, t) {
  const eps = 1e-6
  const on = cine.filter((s) => (s.startSeconds ?? 0) - eps <= t && t <= (s.endSeconds ?? 0) + eps)
  if (!on.length) return null
  const inside = on.filter((s) => t < (s.endSeconds ?? 0) - eps)
  const pool = inside.length ? inside : on
  return pool.reduce((a, b) => ((b.layerTrack ?? 0) >= (a.layerTrack ?? 0) ? b : a))
}

/**
 * The frames the stills are drawn at: `[{ t, spec, frame }]`, `frame` in the shot's own numbering (the test's), `t` in
 * timeline seconds. With no `at`, the test's own frames (`plan`: planCinematicTest's longest shot, first and middle).
 * With `at`, the frame of the shot on screen at each second (rounded, as sample-frame.js picks a frame). The same frame
 * asked twice is drawn once. Throws `no_cinematic_shot` when the project has none, `no_cinematic_at` naming the seconds
 * no cinematic shot covers and the seconds the shots do.
 */
export function planCinematicStills(specs, { fps, at = null, plan }) {
  const cine = specs.filter((s) => s.cinematic === true)
  if (!cine.length || !plan?.spec) throw stillsError('no_cinematic_shot', 'The project has no full-frame 3D shot for the Cinematic look to draw.')
  let wanted
  if (at == null) {
    wanted = plan.testFrames.map((f) => ({ t: r6((plan.spec.startSeconds ?? 0) + f / fps), spec: plan.spec, frame: f }))
  } else {
    wanted = []
    const missing = []
    for (const t of at) {
      const spec = shotAt(cine, t)
      if (!spec) { missing.push(t); continue }
      const from = spec.frameFrom ?? 0
      const to = spec.frameTo ?? spec.frameCount
      const frame = Math.min(Math.max(from, Math.round((t - (spec.startSeconds ?? 0)) * fps)), Math.max(from, to - 1))
      wanted.push({ t, spec, frame })
    }
    if (missing.length) {
      const shots = cine.slice(0, 6).map((s) => `${r6(s.startSeconds ?? 0)}-${r6(s.endSeconds ?? 0)} s`).join(', ')
      throw stillsError('no_cinematic_at', `No full-frame 3D at ${missing.join(', ')} s. The Cinematic look draws full-frame 3D shots only: ${shots}.`)
    }
  }
  const seen = new Set()
  return wanted.filter((w) => {
    const k = `${w.spec.id}\n${w.frame}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/**
 * The folder a shot's stills are kept in: everything that changes a frame of it. `hostKey` is the host's estimateKey for
 * the shot (scene, bake, stage, renderer, samples, full-res copies, this computer); without one nothing is reused (null).
 * The spec carries its cinematicKey (stampCinematic: the host's version and cache key) and the page's inputs: props (the
 * scene text, its window and bake), keyframes and placement, length, size and capture scale. Never the shot's place on
 * the timeline: a moved shot draws the same frames.
 */
export function cinematicStillKey(spec, hostKey, { fps, motionBlur = null } = {}) {
  if (typeof hostKey !== 'string' || !hostKey || typeof spec?.cinematicKey !== 'string' || !spec.cinematicKey) return null
  const page = {
    componentPath: spec.componentPath ?? null, props: spec.props ?? {}, keyframes: spec.keyframes ?? null,
    offsetX: spec.offsetX ?? 0, offsetY: spec.offsetY ?? 0, scale: spec.scale ?? 1, scaleX: spec.scaleX ?? null,
    scaleY: spec.scaleY ?? null, rotation: spec.rotation ?? 0, opacity: spec.opacity ?? 1,
  }
  return sha(JSON.stringify({
    v: 1, cinematic: spec.cinematicKey, host: hostKey, page: sha(JSON.stringify(page)), frames: spec.frameCount ?? null,
    width: spec.width ?? null, height: spec.height ?? null, captureScale: spec.captureScale ?? null,
    sdrMaster: spec.sdrMaster === true, quality: spec.look3dQuality ?? null, fps, motionBlur,
  })).slice(0, 32)
}

/** A kept frame's two files in folder `dir`. */
export function stillFiles(dir, frame) {
  return { png: join(dir, `f${pad(frame)}.png`), meta: join(dir, `f${pad(frame)}.json`) }
}

let parts = 0
function writeWhole(file, data) {
  const part = `${file}.part-${process.pid}-${parts++}`
  try {
    writeFileSync(part, data)
    renameSync(part, file)
  } catch (err) {
    try { rmSync(part, { force: true }) } catch {}
    throw err
  }
}

/** Keeps a frame's PNG (the host's bytes), whole or not at all. */
export function keepStillPng(dir, frame, png) {
  mkdirSync(dir, { recursive: true })
  writeWhole(stillFiles(dir, frame).png, png)
}

/** Keeps what the host reported for a frame, after its PNG: a frame with both is kept. */
export function keepStillMeta(dir, frame, info) {
  const meta = { v: 1, frame, ms: info.ms }
  for (const k of ['peakBytes', 'gpuBytes', 'gpuLimitBytes']) if (Number.isFinite(info[k]) && info[k] > 0) meta[k] = info[k]
  mkdirSync(dir, { recursive: true })
  writeWhole(stillFiles(dir, frame).meta, JSON.stringify(meta))
}

/** A kept frame's report (`{ v, frame, ms, ... }`) when both its files are there and the report is whole, else null. */
export function keptStill(dir, frame) {
  const { png, meta } = stillFiles(dir, frame)
  try {
    const m = JSON.parse(readFileSync(meta, 'utf8'))
    if (!m || m.v !== 1 || m.frame !== frame || !(Number.isFinite(m.ms) && m.ms > 0) || !existsSync(png)) return null
    return m
  } catch {
    return null
  }
}

/**
 * renderer.js: the host's `write` for a cinematic test chunk that keeps its frames (`job.keepFrames`, a folder): each PNG
 * is kept as that frame's still before the chunk's encode gets it. Frames come in order from the chunk's first. Any
 * other chunk gets `write` itself.
 */
export function keepingWrite(job, write) {
  if (job?.cinematicTest !== true || typeof job.keepFrames !== 'string' || !job.keepFrames) return write
  let n = 0
  return (png) => {
    keepStillPng(job.keepFrames, job.frameStart + n++, png)
    return write(png)
  }
}

/** Marks the folders a run used as the newest, then removes all but the newest `max` (never one in `used`). Never throws. */
export function pruneStills(root, used = [], max = CINEMATIC_STILLS_KEPT, now = new Date()) {
  try {
    for (const dir of used) { try { utimesSync(dir, now, now) } catch {} }
    const keep = new Set(used)
    const dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(root, d.name))
    const byAge = dirs.map((d) => { try { return [d, statSync(d).mtimeMs] } catch { return [d, 0] } }).sort((a, b) => b[1] - a[1])
    for (const [d] of byAge.slice(max)) if (!keep.has(d)) rmSync(d, { recursive: true, force: true })
  } catch { /* a folder that cannot be listed keeps its stills */ }
}
