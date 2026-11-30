/**
 * memory.js: how many browser workers a render can afford, from the memory the
 * machine has free NOW and what each worker will hold, and a governor that
 * holds a worker back from its next chunk while memory is short.
 *
 * MEASURED 2026-10-17 (a 36 GB Apple silicon Mac): a heavy 3D render opened 12
 * headless Chromes, one per core. Their GPU processes held 1.8 to 9.8 GB each,
 * about 77 GB together, each renderer about 1.6 GB more, and swap reached
 * 14.9 GB. The cap then was the machine's TOTAL memory over a 2D worker's
 * 1.5 GB (24 workers on 36 GB), so it never bound, and a 3D worker holds far
 * more than a 2D one.
 *
 * §737: a 3D render's SECOND lane is lazy. The first reading at the start no
 * longer fixes a render at one lane for its life (a Mac busy for a minute then
 * cost 44 minutes for 73 shots at one at a time): renderer.js starts one
 * browser, and the second lane's browser launches only when that lane's first
 * chunk is admitted (admitsSecond3dLane), re-checked before each of its
 * chunks. It needs free memory above the reserve, macOS's memory pressure at
 * normal and swap not growing past SWAP_GROWTH_MAX_BYTES since the render
 * began: free memory alone does not see a machine that is already swapping.
 * Anything unreadable keeps one lane. It is OFF by default (LAZY_SECOND_3D_LANE,
 * below): measured, it took turns with the first lane and was slower.
 *
 * Every budget is here, with what it is calibrated against.
 */
import os from 'os'
import { closeSync, openSync, readFileSync, readSync, statSync } from 'fs'
import { spawnSync } from 'child_process'

const GB = 1e9

/**
 * A 2D overlay or caption worker: a 4K (2160x3840) headless-Chrome capture.
 * The budget the render has always used (chunk-plan.js, before this file).
 * A segment's own 2D budget scales it by its capture's pixels over 4K's
 * (captureWorkerBytes), never below PER_WORKER_MIN_BYTES. PROVISIONAL: the
 * scaling and the floor are not measured; the floor stands for Chrome's own
 * cost, which a smaller capture does not shrink.
 */
export const PER_WORKER_BYTES = 1.5 * GB

/**
 * What a 2D worker really holds, for sizing by the memory FREE now (§698). MEASURED 2026-11-03 (c7, a live export on a 12-core
 * Mac): 0.4 to 0.8 GB resident a worker, so the top of that. PER_WORKER_BYTES stays the budget by TOTAL memory.
 */
export const FREE_PER_WORKER_BYTES = 0.8 * GB
/** A 2D render never goes below this many workers for want of free memory: one worker alone would take a 4K render from minutes to an hour. */
export const LOW_MEMORY_MIN_WORKERS = 2
export const PER_WORKER_MIN_BYTES = 0.75 * GB
const CAPTURE_4K_PIXELS = 3840 * 2160

/**
 * What a render leaves to everything else on the machine: 4 GB, or a quarter
 * of the total when that is more (9.7 GB on a 36 GB Mac). Workers are planned
 * only into what is available above it, and the governor holds a worker back
 * when its next chunk would go below it.
 */
export const RESERVE_MIN_BYTES = 4 * GB
export const RESERVE_SHARE = 0.25

/**
 * A render with any 3D in it runs at most this many workers, whatever the
 * memory. One GPU draws every worker's scene: parallel WebGL contexts contend
 * for it, so more workers buy little speed, and each holds its own copy of the
 * scene on the GPU (the 12 workers measured above).
 */
export const SCENE3D_MAX_WORKERS = 2

/**
 * A 3D segment is cut into chunks of at most this many OUTPUT frames, and
 * each chunk runs on a fresh browser (renderer.js). Chrome's GPU process can
 * grow with every SCREENSHOT within one page when any CSS effect sits over
 * the WebGL canvas (R-leak, 2026-10-17): montaj's baked opacity wrapper
 * (bundle.js __bakeStyle) at opacity < 1, about 8 MB a screenshot at opacity
 * 0 on Sam's bundles, or the studio grade, about 41 to 48 MB. Growth within
 * one page is unbounded but by its screenshots: a chunk captures one per
 * output frame when its page blurs in-page, and up to 120 x subframes (8 for 3D
 * under blur, motion-blur.js SUBFRAMES_3D) when it
 * captures every sub-frame (keyframes moving within a frame, or a page that
 * cannot blur in-page). MEASURED with this bound: about 2.6 GB per worker on
 * Sam's main bundle (4 workers, opacity 0). Short chunks do not change the
 * output: the stage is deterministic in the frame's time (R-jitter probe,
 * 2026-10-17).
 */
export const SCENE3D_MAX_CHUNK_FRAMES = 120

/**
 * A 3D segment whose scene this file cannot read (a stage bundle it cannot
 * stat, or no file at all): priced at the heaviest 3D worker measured, the
 * park-notes stage under the studio grade's 4.7 GB (cf P0, 2026-10-17,
 * below), so an unknown scene is budgeted as the worst one known rather than
 * as 2D.
 */
export const SCENE3D_UNKNOWN_BYTES = 4.7 * GB

/**
 * A 3D worker is SCENE3D_BASE_BYTES, plus SCENE3D_TEXT_FACTOR per byte of
 * its scene's text, plus each texture decoded (SCENE3D_TEXTURE_COPIES).
 *
 * Fitted to the render measured above (2026-10-17): its scene's active.json
 * is 85 MB (60 MB of it two props' inline geometry, 17 MB an 11-entry cast,
 * 6 MB the model, about 40 textures, nearly all small), captured at
 * 1080x1920 (captureScale 1). Each worker held about 1.6 GB in its renderer
 * and 1.8 GB in its GPU process (the youngest worker; older ones grew to
 * 9.8 GB, a capture-side growth being measured, not part of this estimate):
 * 3.4 GB. MEASURED again on its own 2026-10-17 (cf P0,
 * /Users/Shared/montaj-377-p0/results.txt), on the in-page blur path that
 * ships: the same stage, 85,270,896 bytes of scene, 108.8 MB of decoded
 * textures (48, by scene3dFootprint), 1080x1920, 60 fps, motion blur 5,
 * phys_footprint summed over every Chrome process, one worker: 4.1 GB peak
 * over 4 s (row s2a-w1-4s), 4.2 GB over 20 s (s2a-w1-20s), 4.7 GB under the
 * studio grade (s2a-w1-20s-studio). A base of 1.9 GB plus 30 bytes per byte
 * of text plus its textures gives 4.7 GB for it: the scene's cost is mostly
 * its text, held as text
 * (the bundle's source, the `sceneJson` prop, the parsed scene) and as the
 * geometry decoded from it (typed arrays in the page, buffers on the GPU and
 * the GPU process's own copies). One scene: the split between base and
 * factor is a fit, not two measurements. The base is a 1080p capture's; a
 * 4K one's framebuffers add a few hundred MB, inside the fit's margin.
 */
export const SCENE3D_BASE_BYTES = 1.9 * GB
export const SCENE3D_TEXT_FACTOR = 30
/**
 * Each texture decoded: RGBA in the page (stage-textures.js keeps an
 * ImageBitmap of each) and RGBA with a mip chain on the GPU (4/3 of it;
 * texture.js gpuBytes, the app's own budget).
 */
export const SCENE3D_TEXTURE_COPIES = 1 + 4 / 3
/** Decoded over encoded bytes for a texture whose header gives no size (a 4K photo JPEG is about 10x; a PNG less). */
export const TEXTURE_UNKNOWN_EXPANSION = 8
/**
 * 3D39: copies of a physics bake's bytes a 3D worker holds (scene3d.js puts the bake on the props as `physicsBake`, base64):
 * the prop's text (4/3), atob's string and its Uint8Array (1 each), and the decoded tracks (the stage's bake-format.js keeps
 * every position and rotation as float32, twice the bytes the file packs them in): 5.3, rounded up for the props' copy in
 * transit. A scene's bake is about 150 KB, about 1 MB more per cloth.
 */
export const SCENE3D_BAKE_COPIES = 6

/**
 * §737: a second 3D lane is held back once swap in use has grown by this much since the render began. PROVISIONAL: in
 * §737 T6's measurement (below) swap never grew, so nothing tested this limit.
 */
export const SWAP_GROWTH_MAX_BYTES = 1 * GB

/**
 * §737 T6: whether a render with 3D starts one browser and admits a second 3D lane later (admitsSecond3dLane). OFF, a
 * render with 3D plans its lanes once from the first memory reading, as before §737. A test turns it on with
 * renderAllSegments' `config.memory.lazySecondLane`.
 *
 * MEASURED 2026-11-15 on a 36 GB M3 Pro (Mac15,7) with 8 GB of swap in use and pressure normal, 6 3D shots of 30 frames,
 * render.js with an empty segment cache, under the test lock at nice 10. The plan's gate was 1.4x faster:
 *   one lane:        52 s, then 54 s (each shot 5.8 to 6.0 s)
 *   lazy second lane: 64 s, then 60 s (0.81x and 0.90x)
 * Peak RSS of the render's processes 2.5 to 3.3 GB either way, swap unchanged. The two lanes never rendered at once:
 * lane 2 was admitted in the gap between lane 1's chunks, when lane 1 held no memory, and lane 1 then waited on the
 * governor (available 12.9 GB, reserve 9.7 GB, 2.6 GB a worker), so the lanes took turns, each turn with a browser launch.
 */
export const LAZY_SECOND_3D_LANE = false

/** How often a held-back worker reads the memory again. */
export const GOVERNOR_POLL_MS = 3000
/**
 * §394: how long after a worker is let in that its chunk's memory may not show in a reading yet: its browser is still
 * launching and its scene loading. The governor counts a worker let in this recently as already holding its share.
 */
export const GOVERNOR_ADMIT_GRACE_MS = 20_000

/** The reserve on a machine of `totalBytes`. */
export function reserveBytes(totalBytes) {
  return Math.max(RESERVE_MIN_BYTES, RESERVE_SHARE * (Number(totalBytes) || 0))
}

// ---------------------------------------------------------------------------
// What is available now
// ---------------------------------------------------------------------------

/**
 * Bytes available from macOS `vm_stat` output: free + inactive + speculative
 * + purgeable pages, times its page size. `os.freemem()` is the free pages
 * alone, a fraction of what the system hands out on demand (MEASURED
 * 2026-10-17 on a 36 GB Mac: 5.9 GB free of 17.0 GB by this count). Purgeable
 * pages also sit in the active or inactive queue, so they can count twice;
 * they are few and the reserve absorbs it. Null when the output is not
 * vm_stat's.
 */
export function parseVmStat(text) {
  if (typeof text !== 'string') return null
  const page = /page size of (\d+) bytes/.exec(text)
  if (!page) return null
  const pages = (label) => {
    const m = new RegExp(`^Pages ${label}:\\s+(\\d+)\\.?\\s*$`, 'm').exec(text)
    return m ? Number(m[1]) : null
  }
  const free = pages('free'), inactive = pages('inactive')
  if (free === null || inactive === null) return null
  return (free + inactive + (pages('speculative') ?? 0) + (pages('purgeable') ?? 0)) * Number(page[1])
}

/** Bytes available from Linux `/proc/meminfo` (its MemAvailable), or null. */
export function parseMeminfo(text) {
  if (typeof text !== 'string') return null
  const m = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(text)
  return m ? Number(m[1]) * 1024 : null
}

function runVmStat() {
  const r = spawnSync('/usr/bin/vm_stat', [], { encoding: 'utf8', timeout: 2000 })
  return r.status === 0 ? r.stdout : null
}

/**
 * The memory a render can use now: vm_stat on macOS, MemAvailable on Linux,
 * `os.freemem()` on Windows (which reports what is available there) and
 * wherever the first two cannot be read. Every reader is injectable, so a
 * test never runs vm_stat.
 */
export function availableMemoryBytes({
  platform = process.platform,
  vmStat = runVmStat,
  meminfo = () => readFileSync('/proc/meminfo', 'utf8'),
  freemem = os.freemem,
} = {}) {
  let bytes = null
  try {
    if (platform === 'darwin') bytes = parseVmStat(vmStat())
    else if (platform === 'linux') bytes = parseMeminfo(meminfo())
  } catch {
    bytes = null
  }
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : freemem()
}

// ---------------------------------------------------------------------------
// Memory pressure and swap (§737)
// ---------------------------------------------------------------------------

/** macOS's memory pressure level from `sysctl -n kern.memorystatus_vm_pressure_level` (1 normal, 2 warn, 4 critical), or null. */
export function parsePressureLevel(text) {
  if (typeof text !== 'string') return null
  const m = /^\s*(\d+)\s*$/.exec(text)
  return m ? Number(m[1]) : null
}

/**
 * Swap from `sysctl -n vm.swapusage`: `total = 2048.00M  used = 1503.25M  free = 544.75M  (encrypted)`, units K, M, G or T
 * (binary). `{ swapTotalBytes, swapUsedBytes }`, or null when the text is not that.
 */
export function parseSwapUsage(text) {
  if (typeof text !== 'string') return null
  const unit = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }
  const field = (label) => {
    const m = new RegExp(`\\b${label}\\s*=\\s*(\\d+(?:\\.\\d+)?)([KMGT])`).exec(text)
    return m ? Number(m[1]) * unit[m[2]] : null
  }
  const swapTotalBytes = field('total'), swapUsedBytes = field('used')
  if (swapTotalBytes === null || swapUsedBytes === null) return null
  return { swapTotalBytes: Math.round(swapTotalBytes), swapUsedBytes: Math.round(swapUsedBytes) }
}

function runSysctl(name) {
  const r = spawnSync('/usr/sbin/sysctl', ['-n', name], { encoding: 'utf8', timeout: 2000 })
  return r.status === 0 ? r.stdout : null
}

/**
 * The machine's memory pressure and swap now: `{ supported, level, swapUsedBytes, swapTotalBytes }`. Each reading is null when it
 * cannot be read, and all are null (supported false) off macOS.
 */
export function readMemoryPressure({ platform = process.platform, sysctl = runSysctl } = {}) {
  const supported = platform === 'darwin'
  const none = { supported, level: null, swapUsedBytes: null, swapTotalBytes: null }
  if (platform !== 'darwin') return none
  try {
    const swap = parseSwapUsage(sysctl('vm.swapusage'))
    return {
      supported,
      level: parsePressureLevel(sysctl('kern.memorystatus_vm_pressure_level')),
      swapUsedBytes: swap?.swapUsedBytes ?? null,
      swapTotalBytes: swap?.swapTotalBytes ?? null,
    }
  } catch {
    return none
  }
}

/**
 * Why a second 3D lane may not run now, or null when it may: free memory above the reserve for one more worker, memory
 * pressure normal (1), and swap grown by less than SWAP_GROWTH_MAX_BYTES since the render began. A missing reading is a
 * refusal: one lane is the safe path.
 */
export function secondLaneRefusal({ available, reserve, perWorker, pressure, swapUsedAtStart, swapUsedNow }) {
  const num = (v) => typeof v === 'number' && Number.isFinite(v)
  if (![available, reserve, perWorker, pressure, swapUsedAtStart, swapUsedNow].every(num)) return 'a reading is unavailable'
  if (available - reserve < perWorker) return `memory: available=${gb(available)} reserve=${gb(reserve)} perWorker=${gb(perWorker)}`
  if (pressure !== 1) return `memory pressure ${pressure}`
  const grown = swapUsedNow - swapUsedAtStart
  if (grown >= SWAP_GROWTH_MAX_BYTES) return `swap grew ${gb(grown)}`
  return null
}

/** Whether a second 3D lane may run now (secondLaneRefusal). */
export function admitsSecond3dLane(args) {
  return secondLaneRefusal(args) === null
}

// ---------------------------------------------------------------------------
// What one worker holds
// ---------------------------------------------------------------------------

const u16 = (b, o) => (b[o] << 8) | b[o + 1]
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0

/** { width, height } from a PNG or JPEG's first bytes, or null (the app's texture.js imageSize). */
export function imageSize(buf, mime) {
  if (mime === 'image/png') {
    if (buf.length < 24 || u32(buf, 0) !== 0x89504e47 || u32(buf, 4) !== 0x0d0a1a0a) return null
    if (String.fromCharCode(buf[12], buf[13], buf[14], buf[15]) !== 'IHDR') return null
    return { width: u32(buf, 16), height: u32(buf, 20) }
  }
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null
  let o = 2
  while (o + 4 <= buf.length) {
    if (buf[o] !== 0xff) { o++; continue }
    const m = buf[o + 1]
    if (m === 0xff) { o++; continue }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { o += 2; continue }
    if (m === 0xd9 || m === 0xda) return null
    const len = u16(buf, o + 2)
    if (len < 2) return null
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (o + 9 > buf.length) return null
      return { height: u16(buf, o + 5), width: u16(buf, o + 7) }
    }
    o += 2 + len
  }
  return null
}

/** Base64 characters of a texture read for its header first: 64 KiB decoded, past a JPEG's usual EXIF block. */
const HEADER_CHARS = 87384

/** The size of the base64 image at text[start, end), from its header, else from all of it, else null. */
function base64ImageSize(text, start, end, mime) {
  const head = Math.min(end - start, HEADER_CHARS)
  const size = imageSize(Buffer.from(text.slice(start, start + head), 'base64'), mime)
  if (size || head === end - start) return size
  return imageSize(Buffer.from(text.slice(start, end), 'base64'), mime)
}

const TEXTURE_URI = /"data:(image\/(?:png|jpeg));base64,/g

/**
 * What a 3D worker holds for one scene, from its text (`sceneJson`, which
 * scene3d.js puts on the overlay's props): the base, SCENE3D_TEXT_FACTOR per
 * byte of the text, and each distinct texture decoded at the size its header
 * gives. A texture decodes to far more than its text (a flat 2048x2048 PNG
 * of a few KB is 16 MB of RGBA), so it is counted by its pixels as well as
 * by its text. Textures are every PNG or JPEG data URI in the text; one met
 * twice is the same image (its id is a hash of its text), which the stage
 * decodes once (stage-textures.js).
 *
 * §773: a packed scene (scene3d.js: each mesh and texture once, under `pieces`) is priced as the stage holds it: it builds
 * each cast entry's geometry from its own copy of the mesh (build.js), so `textBytes` counts each mesh piece once per map
 * that names it, as the inline text would have; a texture stays once (the stage decodes it once). `packedBytes` is the text.
 *
 * @returns {{ bytes: number, textBytes: number, textures: number, textureBytes: number, packedBytes?: number }}
 *   `textureBytes` is the decoded RGBA of the distinct textures, once.
 */
export function scene3dFootprint(sceneJson) {
  const text = String(sceneJson)
  let textureBytes = 0, textures = 0
  const seen = new Set()
  const re = new RegExp(TEXTURE_URI.source, 'g')
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = re.lastIndex
    const end = text.indexOf('"', start)
    if (end < 0) break
    re.lastIndex = end
    // Its length and three samples: two different images matching on all four does not happen in practice.
    const mid = start + ((end - start) >> 1)
    const key = `${m[1]}:${end - start}:${text.slice(start, start + 64)}:${text.slice(mid, mid + 64)}:${text.slice(end - 64, end)}`
    if (seen.has(key)) continue
    seen.add(key)
    textures++
    const size = base64ImageSize(text, start, end, m[1])
    textureBytes += size
      ? size.width * size.height * 4
      : Math.floor(((end - start) * 3) / 4) * TEXTURE_UNKNOWN_EXPANSION
  }
  const unpacked = text.startsWith(PIECES_HEAD) ? meshesAsInline(text) : null
  const textBytes = unpacked ?? text.length
  const bytes = Math.ceil(SCENE3D_BASE_BYTES + textBytes * SCENE3D_TEXT_FACTOR + textureBytes * SCENE3D_TEXTURE_COPIES)
  return { bytes, textBytes, textures, textureBytes, ...(unpacked !== null ? { packedBytes: text.length } : {}) }
}

/**
 * §814: what a 3D worker holds for a scene's frames file (`physicsFx`, { path }: the app's bake/<key>.fx, its fires), read a byte range at a
 * time: each fire's last FX_KEEP frames inflated (two bytes a cell) plus a batch in flight. From the file's header; 0 when unreadable.
 */
export const FX_KEEP = 24, FX_BATCH = 8
export function fxFootprint(physicsFx) {
  if (!physicsFx || typeof physicsFx.path !== 'string') return { fxBytes: 0, bytes: 0 }
  let fd = null
  try {
    fd = openSync(physicsFx.path, 'r')
    const pre = Buffer.alloc(8)
    if (readSync(fd, pre, 0, 8, 0) < 8 || pre.toString('latin1', 0, 4) !== 'MFX2') return { fxBytes: 0, bytes: 0 }
    const hl = pre.readUInt32LE(4), hb = Buffer.alloc(hl)
    readSync(fd, hb, 0, hl, 8)
    const H = JSON.parse(hb.toString('utf8'))
    let cells = 0
    for (const sec of H.sections || []) if (sec.type === 'fire' && Array.isArray(sec.meta?.dims)) cells += sec.meta.dims.reduce((a, b) => a * b, 1)
    const bytes = cells * 2 * (FX_KEEP + FX_BATCH)
    return { fxBytes: bytes, bytes }
  } catch {
    return { fxBytes: 0, bytes: 0 }
  } finally {
    if (fd !== null) try { closeSync(fd) } catch { /* already closed */ }
  }
}

/** What a 3D worker holds for a scene's physics bake (`physicsBake`, base64): its bytes and those bytes in the worker. */
export function bakeFootprint(physicsBake) {
  if (typeof physicsBake !== 'string' || physicsBake.length === 0) return { bakeBytes: 0, bytes: 0 }
  const pad = physicsBake.endsWith('==') ? 2 : physicsBake.endsWith('=') ? 1 : 0
  const bakeBytes = Math.max(0, Math.floor((physicsBake.length * 3) / 4) - pad)
  return { bakeBytes, bytes: Math.ceil(bakeBytes * SCENE3D_BAKE_COPIES) }
}

const PIECES_HEAD = '{"pieces":{"v":1,'
/** A packed scene's text length with each mesh piece counted once per meshRefs list naming it; null when it does not parse. */
function meshesAsInline(text) {
  let d
  try { d = JSON.parse(text) } catch { return null }
  const meshes = d && d.pieces && typeof d.pieces.meshes === 'object' && d.pieces.meshes ? d.pieces.meshes : null
  if (!meshes) return null
  const uses = new Map()
  const walk = (v) => {
    if (Array.isArray(v)) { for (const x of v) walk(x); return }
    if (!v || typeof v !== 'object') return
    for (const [k, x] of Object.entries(v)) {
      if (k === 'meshRefs' && Array.isArray(x)) for (const id of x) uses.set(id, (uses.get(id) || 0) + 1)
      else walk(x)
    }
  }
  walk(d.model); walk(d.scene)
  let extra = 0
  for (const [id, n] of uses) if (n > 1 && Object.prototype.hasOwnProperty.call(meshes, id)) extra += (n - 1) * JSON.stringify(meshes[id]).length
  return text.length + extra
}

/**
 * A 2D worker's budget for one segment: PER_WORKER_BYTES scaled by its
 * capture's pixels (width x height x captureScale squared; captureScale is 2
 * when unset, as renderer.js captures) over a 4K capture's, never below
 * PER_WORKER_MIN_BYTES. A segment without a size is PER_WORKER_BYTES.
 */
export function captureWorkerBytes(seg) {
  const w = Number(seg?.width), h = Number(seg?.height), scale = Number(seg?.captureScale ?? 2)
  if (!(w > 0 && h > 0 && scale > 0)) return PER_WORKER_BYTES
  return Math.max(PER_WORKER_MIN_BYTES, Math.ceil(PER_WORKER_BYTES * (w * h * scale * scale) / CAPTURE_4K_PIXELS))
}

/**
 * Whether a render segment draws a 3D stage: render.js marks every one
 * `scene3d: true` (scene3d.js isThreeStageOverlay: a scene item, the host's
 * stage, or a generated stage bundle), and a segment whose props carry
 * `sceneJson` is one whatever its marks.
 */
export function isScene3dSegment(seg) {
  return seg?.scene3d === true || typeof seg?.props?.sceneJson === 'string'
}

/**
 * What a 3D worker holds for a stage bundle with no `sceneJson` prop (a
 * generated stage: its .jsx inlines the scene): scene3dFootprint's model over
 * the file's size, from a stat, so its textures count only as text. A path
 * that cannot be read is SCENE3D_UNKNOWN_BYTES.
 */
export function bundleFootprint(componentPath, { stat = statSync } = {}) {
  let size = null
  try {
    if (typeof componentPath === 'string' && componentPath) size = stat(componentPath).size
  } catch {
    size = null
  }
  if (!Number.isFinite(size)) return { bytes: SCENE3D_UNKNOWN_BYTES, textBytes: 0, textures: 0, textureBytes: 0, from: 'unknown' }
  return { bytes: Math.ceil(SCENE3D_BASE_BYTES + size * SCENE3D_TEXT_FACTOR), textBytes: size, textures: 0, textureBytes: 0, from: 'bundle' }
}

/**
 * What one worker holds for this render's segments: the most any one of them
 * needs, since any worker may take any chunk. A 3D segment (isScene3dSegment)
 * is priced from its `sceneJson` (scene3dFootprint) or else from its
 * component file (bundleFootprint); a 2D one is its captureWorkerBytes.
 * A 3D render is budgeted at its largest scene, never below its largest 2D
 * budget (its captions and titles run on the same workers, and a 3D page is
 * a 2D page with WebGL besides); `kind` is then '3d', `id` that scene's
 * segment and `scene` its footprint. 3D39: a segment's physics bake
 * (`physicsBake`) adds bakeFootprint's bytes, and `scene.bakeBytes` says so;
 * §814: its frames file (`physicsFx`) adds fxFootprint's, and `scene.fxBytes` says so.
 *
 * @param {Array<{ id?: string, scene3d?: boolean, componentPath?: string, props?: object }>} segments
 * @returns {{ bytes: number, kind: '2d'|'3d', id: string|null, has3d: boolean, scene?: object }}
 */
export function workerFootprint(segments) {
  let largest = null
  let twoD = segments.length > 0 ? 0 : PER_WORKER_BYTES
  const scenes = new Map() // one scan per scene text or bundle, however many items show it
  for (const seg of segments) {
    twoD = Math.max(twoD, captureWorkerBytes(seg))
    if (!isScene3dSegment(seg)) continue
    const json = seg.props?.sceneJson
    const key = typeof json === 'string' ? json : `bundle:${seg.componentPath ?? ''}`
    if (!scenes.has(key)) scenes.set(key, typeof json === 'string' ? { ...scene3dFootprint(json), from: 'sceneJson' } : bundleFootprint(seg.componentPath))
    const bake = bakeFootprint(seg.props?.physicsBake), fx = fxFootprint(seg.props?.physicsFx)
    let scene = bake.bytes > 0 ? { ...scenes.get(key), bytes: scenes.get(key).bytes + bake.bytes, bakeBytes: bake.bakeBytes } : scenes.get(key)
    if (fx.bytes > 0) scene = { ...scene, bytes: scene.bytes + fx.bytes, fxBytes: fx.fxBytes }
    if (!largest || scene.bytes > largest.scene.bytes) largest = { id: seg.id ?? null, scene }
  }
  if (!largest) return { bytes: twoD, kind: '2d', id: null, has3d: false }
  return { bytes: Math.max(twoD, largest.scene.bytes), kind: '3d', id: largest.id, has3d: true, scene: largest.scene }
}

// ---------------------------------------------------------------------------
// How many workers
// ---------------------------------------------------------------------------

/**
 * The worker count of a render:
 *
 *   clamp(1, min(target, jobs), floor((available - reserve) / perWorker))
 *
 * and at most SCENE3D_MAX_WORKERS when the render has 3D. `target` is the
 * configured count (`--workers`, `render.workers`) or the core count: a
 * ceiling memory can lower and never raise. No jobs is no workers.
 * `limitedBy` names what lowered it below min(target, jobs): 'memory', '3d'
 * or null.
 */
export function planWorkers({ target, jobs, availableBytes, totalBytes, perWorkerBytes = PER_WORKER_BYTES, has3d = false }) {
  const reserve = reserveBytes(totalBytes)
  const asked = Math.max(1, Math.min(Math.max(1, target | 0), jobs))
  const byMemory = Math.max(1, Math.floor((availableBytes - reserve) / perWorkerBytes))
  const by3d = has3d ? SCENE3D_MAX_WORKERS : Infinity
  const workers = jobs > 0 ? Math.min(asked, byMemory, by3d) : 0
  const limitedBy = jobs === 0 || workers === asked ? null : workers === byMemory ? 'memory' : '3d'
  return { workers, asked, byMemory, availableBytes, totalBytes, reserveBytes: reserve, perWorkerBytes, has3d, limitedBy }
}

/**
 * The worker count of a render with no 3D: the configured count or half the cores (load.js), at most one per
 * PER_WORKER_BYTES of the machine's TOTAL memory, never more than the jobs, and (§698), given a reading of the memory free
 * now, at most what fits above RESERVE_MIN_BYTES at FREE_PER_WORKER_BYTES a worker, but never fewer than
 * LOW_MEMORY_MIN_WORKERS (one worker alone would take a 4K render from minutes to an hour). `availableBytes` null: no
 * reading, the total-memory count alone. Same shape as planWorkers.
 */
export function planWorkers2d({ target, jobs, totalBytes, availableBytes = null }) {
  const asked = Math.max(1, Math.min(Math.max(1, target | 0), jobs))
  const byMemory = Math.max(1, Math.floor((Number(totalBytes) || 0) / PER_WORKER_BYTES))
  // §698: with a reading of the memory free now, the workers fit what is free above the 2D reserve (RESERVE_MIN_BYTES: the
  // 25% share is a 3D render's, whose workers hold 1.5 to 4.7 GB; a 2D worker holds under 1 GB), at what a worker really
  // holds, but never fewer than LOW_MEMORY_MIN_WORKERS. No reading (null): the total-memory count alone, as before.
  const read = availableBytes !== null && availableBytes !== undefined && Number.isFinite(availableBytes)
  const byFree = read
    ? Math.max(LOW_MEMORY_MIN_WORKERS, Math.floor((availableBytes - RESERVE_MIN_BYTES) / FREE_PER_WORKER_BYTES))
    : Infinity
  const workers = jobs > 0 ? Math.min(asked, byMemory, byFree) : 0
  const limitedBy = jobs > 0 && workers < asked ? 'memory' : null
  // When the TOTAL-memory count is what binds, the plan reports no free reading, so its log line says total memory.
  const bindsOnFree = read && byFree < byMemory && workers === byFree && workers < asked
  return {
    workers, asked, byMemory, availableBytes: bindsOnFree ? availableBytes : null, totalBytes, reserveBytes: bindsOnFree ? RESERVE_MIN_BYTES : reserveBytes(totalBytes),
    perWorkerBytes: bindsOnFree ? FREE_PER_WORKER_BYTES : PER_WORKER_BYTES, has3d: false, limitedBy,
  }
}

/** Bytes as the log writes them: `17.0GB`. */
export const gb = (bytes) => `${(bytes / GB).toFixed(1)}GB`

// ---------------------------------------------------------------------------
// The governor
// ---------------------------------------------------------------------------

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Holds a worker back from its next chunk while memory is short. Before a
 * worker takes a chunk it reads what is available; below the reserve plus one
 * worker's estimate it waits, reading again every `pollMs`, until there is
 * room or no other worker is rendering a chunk. A worker alone always
 * proceeds, so a render never deadlocks; a chunk in flight is never stopped.
 * A worker waits silently after its one log line.
 *
 * §394: a reading taken while another worker is between chunks or still
 * loading its scene does not show that worker's next chunk yet, so two 3D
 * workers could start together with room for one. A worker let in less than
 * `graceMs` ago (GOVERNOR_ADMIT_GRACE_MS) is counted as holding its share on
 * top of the reading.
 *
 * §737: `admitExtra(name, readAdjusted)` is a further check a worker passes before it takes a chunk, whether or not it is
 * alone: it returns null to admit, or a reason to wait (its caller logs it). `readAdjusted()` is the memory available less
 * the share of workers let in lately.
 *
 * @param {{ perWorkerBytes: number, reserveBytes: number, readAvailable?: () => number,
 *           sleep?: (ms: number) => Promise<void>, pollMs?: number, log?: (msg: string) => void,
 *           now?: () => number, graceMs?: number }} opts
 */
export function createMemoryGovernor({
  perWorkerBytes, reserveBytes: reserve, readAvailable = availableMemoryBytes,
  sleep = sleepFor, pollMs = GOVERNOR_POLL_MS, log = () => {},
  now = Date.now, graceMs = GOVERNOR_ADMIT_GRACE_MS, admitExtra = null,
}) {
  let running = 0
  // When each worker rendering now was let in, by its name.
  const admitted = new Map()
  const justStarted = () => {
    const t = now()
    let n = 0
    for (const at of admitted.values()) if (t - at < graceMs) n++
    return n
  }
  return {
    /**
     * Resolves true once `name` may take a chunk (it then counts as rendering
     * until release()), or false as soon as `more()` says there is none left.
     */
    async acquire(name, more = () => true) {
      let waited = false
      for (;;) {
        if (!more()) return false
        let read = null
        const readOnce = () => (read ??= readAvailable())
        const fresh = justStarted()
        const refusal = admitExtra ? admitExtra(name, () => readOnce() - fresh * perWorkerBytes) : null
        if (refusal === null) {
          if (running === 0) break
          if (readOnce() - fresh * perWorkerBytes >= reserve + perWorkerBytes) break
        }
        const available = readOnce()
        if (refusal !== null) waited = true
        else if (!waited) {
          log(`${name}: waiting for memory: available=${gb(available)} reserve=${gb(reserve)} perWorker=${gb(perWorkerBytes)} rendering=${running} justStarted=${fresh}`)
          waited = true
        }
        await sleep(pollMs)
      }
      running++
      admitted.set(name, now())
      if (waited) log(`${name}: continuing`)
      return true
    },
    /** The chunk `name` took with its last acquire() has ended, either way (no name: the longest running). */
    release(name) {
      running = Math.max(0, running - 1)
      if (!admitted.delete(name)) { const first = admitted.keys().next(); if (!first.done) admitted.delete(first.value) }
    },
    get running() { return running },
  }
}
