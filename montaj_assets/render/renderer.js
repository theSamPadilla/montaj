/**
 * renderer.js — Puppeteer worker pool.
 * Renders JSX component HTML pages frame-by-frame, produces transparent WebM segments.
 *
 * Worker pool: N Puppeteer browser instances process all segment jobs in parallel.
 * Frame chunking: segments longer than CHUNK_SIZE frames are split, rendered in parallel,
 * then reassembled via ffmpeg concat.
 */
import puppeteer from './puppeteer.js'
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs'
import { join, dirname, basename } from 'path'
import { spawnSync, spawn } from 'child_process'
import { once } from 'events'
import { homedir } from 'os'
import os from 'os'
import { FFMPEG } from './ffmpeg-bin.js'
import { ffmpegErrorTail, describeFfmpegExit } from './ffmpeg-error.js'
import { concatEntry } from './ffmpeg-filter-path.js'
import { childKilledError, isChildKilled, syncResultError, CHILD_KILLED_PHASES } from './child-killed.js'
import { adaptiveChunkSize } from './chunk-plan.js'
import { availableMemoryBytes, workerFootprint, planWorkers, planWorkers2d, createMemoryGovernor, readMemoryPressure, secondLaneRefusal, gb, isScene3dSegment, SCENE3D_MAX_WORKERS, LAZY_SECOND_3D_LANE, SCENE3D_MAX_CHUNK_FRAMES } from './memory.js'
import { defaultWorkerTarget, ffmpegThreads } from './load.js'
import { createPlaybackThrottle, sharedPlaybackWatcher } from './playback.js'
import { toFileHref } from './file-url.js'
import { frameTimes, shutterOf, cameraCutFrames, SHUTTER_3D, motionBlurFilter, subframesOf } from './motion-blur.js'
import { geometryAt } from '@bycrux/timeline-core'
import { overlayPageLaunchOptions, installPageGuard } from './page-guard.js'
import { installFxRead } from './fx-read.js'
import { lacksLibrary, LacksLibraryError, openPage, pageToOpen, wholePage } from './overlay-page.js'
import { fontLoadFailure, fontFailureWarning } from './google-fonts.js'
import { stageWarningOf, STAGE_WARNING_PREFIX } from './stage-warnings.js'
import { cleanHostNotes, hostNoteLines } from './stage-warnings.js'
import { captureWithThree, isThreeBlurUnsupported } from './three-frame.js'
import { check3dGraphics, no3dGraphicsError, softwareAllowed } from './gpu-3d.js'
import { createReadRecorder } from './read-set.js'
import { externalizeFilterGraph } from './filter-script.js'
import { createBakeTally, addJob } from './bake-tally.js'
import { scene3dHost, CinematicUnavailableError, reportCinematicFrame, segmentFilterOf, usableExposure } from './scene3d-host.js'
import { keepingWrite } from './cinematic-stills.js'
import { whyNotSheets, captureSheets, sheetFilter } from './caption-sheet.js'
import { DRAWN_FILTER, drawnIn, drawnOnSheet, bothDrawn } from './drawn-area.js'

// A stream copy of chunks already on disk cannot stall for long, and spawnSync
// cannot watch progress, so this is a generous wall clock (the callers are sync).
const CONCAT_TIMEOUT_MS  = 30 * 60_000


/**
 * Chunk size in OUTPUT frames for a render at `subframes` sub-frames/frame.
 *
 * Motion blur multiplies per-chunk work (N sub-frame captures per output
 * frame), so a chunk sized on output frames alone gets N× more
 * expensive under blur without shrinking. Sizing on `longest * subframes`
 * instead keeps a blurred chunk's actual rendered-image count in the same
 * ballpark as an unblurred one, then converting back down to output frames
 * (`/ subframes`) is what `renderAllSegments` actually chunks segments by.
 *
 * An explicit `configChunkSize` (the `chunkSize` config option) or
 * `userConfigChunkSize` (`~/.montaj/config.json`'s `render.chunkSize`) always
 * wins — this is only the adaptive default.
 *
 * With `subframes === 1` this returns exactly `adaptiveChunkSize(longest,
 * targetWorkers)` — today's behavior, unchanged.
 *
 * Exported for unit testing; `renderAllSegments` is the only production caller.
 */
export function resolveChunkSize(longest, targetWorkers, subframes, configChunkSize, userConfigChunkSize) {
  if (configChunkSize != null) return configChunkSize
  if (userConfigChunkSize != null) return userConfigChunkSize
  return Math.max(1, Math.floor(adaptiveChunkSize(longest * subframes, targetWorkers) / subframes))
}

/**
 * Render all segments using a Puppeteer worker pool.
 *
 * @param {Array<{
 *   id:           string,
 *   htmlPath:     string,
 *   frameCount:   number,
 *   fps:          number,
 *   width:        number,
 *   height:       number,
 *   startSeconds: number,
 *   endSeconds:   number,
 *   outputPath:   string,
 *   boundary:     object,
 *   needsGoogleFonts?: boolean,
 *   propsCache?:  Map<string, { contentType: string, body: Buffer }>,
 * }>} segments
 *   `boundary`, `needsGoogleFonts` and `propsCache` are the page guard's
 *   (page-guard.js): bundleComponent returns the first two, prefetchPropsUrls
 *   the third. A segment with no boundary is refused.
 * @param {{ workers?: number, chunkSize?: number }} [config]
 * @returns {Promise<Array<{ id: string, webmPath: string, startSeconds: number, endSeconds: number }>>}
 */
/**
 * §434: the frames of an overlay one call captures. A segment with `frameFrom`
 * and `frameTo` (indices relative to the overlay's own start, 0 <= from < to <=
 * frameCount) is cut only over that window; without them it is the whole
 * overlay, as before.
 */
function windowOf(seg) {
  const from = seg.frameFrom ?? 0
  const to   = seg.frameTo ?? seg.frameCount
  return { from, to, length: to - from }
}

/**
 * The output frames the jobs of `segments` write: what a render-wide
 * createBakeProgress counter is sized with when it spans several
 * renderAllSegments calls (config.bakeProgress).
 *
 * @param {object[]} segments
 * @param {object} [config]
 * @returns {number}
 */
export function bakeTotal(segments, config = {}) {
  return planChunks(segments, config).jobs.reduce((n, j) => n + (j.frameEnd - j.frameStart), 0)
}

/**
 * The chunk plan renderAllSegments runs: every segment cut into chunks of
 * `chunkSize` frames, and how many browser workers capture them at once. Also
 * what render.js's disk check (disk-space.js, §128) sizes its estimate from.
 *
 * With any 3D segment the worker count is memory.js's planWorkers: the
 * configured count or the cores, lowered to what the memory available now
 * holds at what one worker of these segments holds (workerFootprint), and to
 * SCENE3D_MAX_WORKERS. A 2D-only render keeps 1.3.10's count
 * (planWorkers2d), sized by the total memory and, since §698, the memory free now. `memory` is that plan, with
 * `footprint`.
 * A 3D segment (isScene3dSegment) is cut at most SCENE3D_MAX_CHUNK_FRAMES
 * output frames a chunk, whatever `chunkSize` says; `chunkSize` is the
 * 2D segments' size.
 * `config.memory` replaces the machine's readings, for tests:
 * `{ readAvailable?: () => bytes, totalBytes?: number }`.
 *
 * @param {Array<{ frameCount: number, opaque?: boolean, props?: object }>} segments
 * @param {{ workers?: number, chunkSize?: number, motionBlur?: number, memory?: object }} [config]
 * @returns {{ jobs: object[], workerCount: number, chunkSize: number, subframes: number, memory: object, targetWorkers: number }}
 */
export function planChunks(segments, config = {}) {
  const { jobs, chunkSize, subframes, targetWorkers } = chunkJobs(segments, config)

  const footprint = workerFootprint(segments)
  const totalBytes = config.memory?.totalBytes ?? os.totalmem()
  // A render with 3D is sized by the memory available now; a 2D-only one by the
  // total memory and, since §698, by what is free now above the reserve (planWorkers2d).
  const memory = {
    ...(footprint.has3d
      ? planWorkers({
        target:         targetWorkers,
        jobs:           jobs.length,
        availableBytes: jobs.length > 0 ? (config.memory?.readAvailable ?? availableMemoryBytes)() : 0,
        totalBytes,
        perWorkerBytes: footprint.bytes,
        has3d:          true,
      })
      : planWorkers2d({
        target: targetWorkers,
        jobs: jobs.length,
        totalBytes,
        // No platform reading (not vm_stat or /proc/meminfo) is no reading: os.freemem() counts free pages only and would
        // always read as starved on a Mac.
        availableBytes: jobs.length > 0 ? (config.memory?.readAvailable ?? (() => availableMemoryBytes({ freemem: () => null })))() : null,
      })),
    footprint,
  }
  return { jobs, workerCount: memory.workers, chunkSize, subframes, memory, targetWorkers }
}

/**
 * planChunks' jobs without its memory plan (no memory reading): every segment
 * cut into its chunks. render.js keys the 3D ones for the segment cache
 * (segment-cache.js begin) before renderAllSegments plans the same chunks.
 *
 * @returns {{ jobs: object[], chunkSize: number, subframes: number, targetWorkers: number }}
 */
export function chunkJobs(segments, config = {}) {
  const userConfig    = config.userConfig ?? readMontajConfig()
  const longest       = segments.reduce((m, s) => Math.max(m, windowOf(s).length), 0)
  // §698: half the cores unless something asks (load.js): a render leaves the machine room.
  const cpuCount      = config.cpus ?? os.cpus().length
  const targetWorkers = config.workers ?? userConfig.render?.workers ?? defaultWorkerTarget({ cpus: cpuCount, env: config.env ?? process.env })
  // Computed before chunkSize so the default can size on sub-frames — see
  // resolveChunkSize's doc comment.
  const subframes     = Math.max(1, Math.trunc(Number(config.motionBlur) || 1))
  const chunkSize     = resolveChunkSize(longest, targetWorkers, subframes, config.chunkSize, userConfig.render?.chunkSize)

  // A 3D segment's chunks take at least SUBFRAMES_3D sub-frames when blur is on (motion-blur.js subframesOf); the
  // returned `subframes` is the setting's, which every other segment takes.
  // A 3D segment's chunk is the cap, or an explicit chunk size under it, never the adaptive default: that one is
  // divided by the sub-frames for a capture per sub-frame, and a 3D page averages its sub-frames and captures once
  // per frame, so it would only pay more fresh browsers and more physics replayed from t=0.
  const explicitChunk = config.chunkSize ?? userConfig.render?.chunkSize
  const chunk3d       = Math.max(1, Math.min(explicitChunk ?? SCENE3D_MAX_CHUNK_FRAMES, SCENE3D_MAX_CHUNK_FRAMES))

  // Expand segments into per-chunk jobs
  const jobs = []
  for (const seg of segments) {
    const opaque = seg.opaque ?? false
    const segChunk = isScene3dSegment(seg) ? chunk3d : chunkSize
    const { from, to, length } = windowOf(seg)
    if (isScene3dSegment(seg)) {
      // A 3D chunk is cut on the segment's own grid of segChunk frames, clipped to the window, so a different slice plan
      // re-cuts the same interior chunks and the segment cache (segment-cache.js) still reuses them.
      const starts = []
      for (let s = Math.floor(from / segChunk) * segChunk; s < to; s += segChunk) starts.push(s)
      starts.forEach((s, i) => {
        jobs.push({ ...seg, opaque, subframes: subframesOf(subframes, true), frameStart: Math.max(s, from), frameEnd: Math.min(s + segChunk, to), chunkIndex: i, totalChunks: starts.length })
      })
    } else if (length > segChunk) {
      const numChunks = Math.ceil(length / segChunk)
      for (let i = 0; i < numChunks; i++) {
        const frameStart = from + i * segChunk
        const frameEnd   = Math.min(frameStart + segChunk, to)
        jobs.push({ ...seg, opaque, subframes, frameStart, frameEnd, chunkIndex: i, totalChunks: numChunks })
      }
    } else {
      jobs.push({ ...seg, opaque, subframes, frameStart: from, frameEnd: to, chunkIndex: 0, totalChunks: 1 })
    }
  }
  return { jobs, chunkSize, subframes, targetWorkers }
}

/** How the log names a job: its segment, and which chunk when the segment has several. */
export function chunkLabel(job) {
  return job.totalChunks > 1 ? `${job.id} chunk ${job.chunkIndex + 1}/${job.totalChunks}` : job.id
}

/** The lines that say why the render runs fewer workers than it asked for, and what a 3D worker is estimated to hold. */
export function memoryPlanLines(memory) {
  const lines = []
  const { footprint: f } = memory
  if (f?.kind === '3d') {
    const s = f.scene
    const mb = (bytes) => `${Math.round(bytes / 1e6)}MB`
    lines.push(`3d worker estimate=${gb(f.bytes)} from=${s.from} text=${mb(s.textBytes)} textures=${s.textures} (${mb(s.textureBytes)} decoded)${s.bakeBytes ? ` bake=${(s.bakeBytes / 1e6).toFixed(2)}MB` : ''}`)
  }
  if (memory.limitedBy === 'memory' && memory.availableBytes == null) {
    lines.push(`workers lowered by memory: total=${gb(memory.totalBytes)} perWorker=${gb(memory.perWorkerBytes)} workers=${memory.workers} (asked ${memory.asked})`)
  } else if (memory.limitedBy === 'memory') {
    lines.push(`workers lowered by memory: available=${gb(memory.availableBytes)} reserve=${gb(memory.reserveBytes)} perWorker=${gb(memory.perWorkerBytes)} workers=${memory.workers} (asked ${memory.asked})`)
  } else if (memory.limitedBy === '3d') {
    lines.push(`workers capped for 3d: one GPU draws every worker, workers=${memory.workers} (asked ${memory.asked}, cap ${SCENE3D_MAX_WORKERS})`)
  }
  return lines
}

/**
 * The bake's one overall counter: every output frame any worker writes, across
 * every chunk in flight. The per-frame lines (`progressBar`) name only the
 * segment, and a segment's chunks run on several workers at once, so a reader
 * cannot add them up; this line it can. Logged as `baked <n>/<total> frames`
 * at most once per whole percent, so a long render adds about a hundred lines.
 * A chunk that runs again never pushes it past the total.
 *
 * @param {{ total: number, log: (msg: string) => void }} opts
 * @returns {() => boolean} call once per output frame written; true when it logged a line (a whole percent passed)
 */
export function createBakeProgress({ total, log: write }) {
  let done = 0
  let lastPct = -1
  return () => {
    if (!(total > 0)) return false
    done = Math.min(total, done + 1)
    const pct = Math.floor((done / total) * 100)
    if (pct === lastPct) return false
    lastPct = pct
    write(`baked ${done}/${total} frames`)
    return true
  }
}

/**
 * §392(c): whether a job's browser composites on the GPU. A captions job does
 * not: GPU compositing grew Chrome's GPU process by up to a viewport-sized
 * surface per screenshot on some caption frames and kept it until the browser
 * closed (11 to 15 GB over five caption chunks of a long video), and software
 * compositing stays flat and captures captions faster. Everything else keeps
 * the GPU: a 3D stage or a shader overlay draws WebGL, which software
 * compositing would read back every frame. No job (an empty queue): the GPU.
 */
export function compositesOnGpu(job) {
  return job?.isCaption !== true
}

/** §395: how long a worker waits before its one retry of a browser relaunch that failed. */
export const RELAUNCH_RETRY_MS = 1000

/**
 * §395: a worker's browser relaunch (after every 3D chunk, and every
 * RECYCLE_AFTER 2D jobs), tried once more after `delayMs` when it fails, so
 * one failed launch does not fail a render that relaunches a browser per 3D
 * chunk. A second failure fails the render as before.
 *
 * @template T
 * @param {() => Promise<T>} launch
 * @param {{ label: string, delayMs?: number, write?: (msg: string) => void }} opts
 * @returns {Promise<T>}
 */
export async function relaunchWorker(launch, { label, delayMs = RELAUNCH_RETRY_MS, write = log }) {
  try {
    return await launch()
  } catch (err) {
    write(`${label}: browser relaunch failed (${err?.message ?? err}); trying once more`)
    await new Promise((r) => setTimeout(r, delayMs ?? RELAUNCH_RETRY_MS))
    return await launch()
  }
}

let lastPlan = null
/** The worker count and chunk size the running render planned; null until it has. */
export function currentRenderPlan() { return lastPlan }

export async function renderAllSegments(segments, config = {}) {
  lastPlan = null // never the last render's plan
  if (segments.length === 0) return []
  for (const seg of segments) {
    if (!seg.boundary || typeof seg.boundary.allows !== 'function') {
      throw new TypeError(`renderAllSegments: segment ${seg.id} has no read boundary (bundleComponent returns one)`)
    }
  }

  const { jobs, workerCount, chunkSize, memory, targetWorkers } = planChunks(segments, config)
  lastPlan = { workers: workerCount, chunkFrames: chunkSize }
  // §737: the clock every timing below reads (a test drives it).
  const now = config.now ?? Date.now
  // §737: why the engine says the time left: a 3D shot costs far more than a caption frame, so a pace counted in
  // frames is wrong whenever the mix of work changes. The engine knows the queue and what each kind of job has taken
  // so far, so it logs `bake left <s> s` at every step the frame counter logs. Nothing is said until each kind of job
  // that still has work has finished once (no guess, no default), and the app then keeps its own pace estimate.
  // The means and the work left live in a tally a sliced render shares across its calls (bake-tally.js).
  const timing = config.bakeTally ?? createBakeTally(jobs)
  const inflight = new Map() // job -> { start, is3d }
  const lanes3dActive = new Set() // workers taking 3D jobs: the lanes a queued chunk can run on (a parked or finished lane leaves)
  let workers2dNow = () => 1
  let queueReady = false // the reuse pass below fills the queue; until then the queue says nothing about the work left
  const logBakeLeft = () => {
    if (!queueReady) return
    let flight3d = 0, flight2d = 0, flight2dFrames = 0
    for (const [j, { is3d }] of inflight) { if (is3d) flight3d++; else { flight2d++; flight2dFrames += j.frameEnd - j.frameStart } }
    const queued3d = Math.max(0, timing.left3d - flight3d)
    const queued2dFrames = Math.max(0, timing.left2dFrames - flight2dFrames)
    const need3d = timing.left3d > 0
    const need2d = timing.left2dFrames > 0
    // A measured mean, else the app's seed (--estimate-rates); a kind with work left and neither stays silent.
    const mean3d = timing.n3d > 0 ? timing.ms3d / timing.n3d : (config.estimateRates?.ms3dPerChunk ?? null)
    const perFrame2d = timing.frames2d > 0 ? timing.ms2d / timing.frames2d : (config.estimateRates?.ms2dPerFrame ?? null)
    if ((need3d && mean3d === null) || (need2d && perFrame2d === null)) return
    const t = now()
    // 3D: each lane is free when its chunk in flight ends; a queued chunk goes to the lane free first.
    let ms3d = 0
    if (need3d) {
      const free = []
      for (const [, { start, is3d }] of inflight) if (is3d) free.push(Math.max(0, mean3d - (t - start)))
      while (free.length < Math.max(1, lanes3dActive.size)) free.push(0)
      for (let i = 0; i < queued3d; i++) { free.sort((a, b) => a - b); free[0] += mean3d }
      ms3d = Math.max(...free)
    }
    // 2D: the queued frames spread over the workers, plus the jobs in flight, side by side.
    let flightLeft2d = 0
    for (const [j, { start, is3d }] of inflight) if (!is3d) flightLeft2d += Math.max(0, (j.frameEnd - j.frameStart) * perFrame2d - (t - start))
    const ms2d = need2d ? (queued2dFrames * perFrame2d) / workers2dNow() + flightLeft2d / Math.max(1, flight2d) : 0
    log(`bake left ${Math.round((ms3d + ms2d) / 1000)} s`)
  }
  // §434: a render cut in time slices passes one counter that spans every call.
  const bakeCounter = config.bakeProgress
    ?? createBakeProgress({ total: jobs.reduce((n, j) => n + (j.frameEnd - j.frameStart), 0), log })
  const noteFrame = () => { if (bakeCounter() === true) logBakeLeft() }
  log(`workers=${workerCount} chunk=${chunkSize}`)
  for (const line of memoryPlanLines(memory)) log(line)
  // Test seams: the browser a worker runs and how it renders a chunk.
  const launchWorker = config.launchWorker ?? launchWorkerBrowser
  const renderJob = config.renderJob ?? renderChunk
  // The resolver rule is per browser, and one pool renders every segment, so
  // the font hosts resolve when ANY page links Google Fonts. Each page's guard
  // still lets them through only for a page that links them.
  const needsGoogleFonts = segments.some(s => s.needsGoogleFonts)

  // chunkResults[segId][chunkIndex] = webmPath
  const chunkResults = new Map()
  const drawnAreas = new Map() // where each segment is drawn on in any of its chunks (drawn-area.js), null once one cannot say
  const keepChunk = (job, webmPath, drawn = null) => {
    if (!chunkResults.has(job.id)) chunkResults.set(job.id, [])
    chunkResults.get(job.id)[job.chunkIndex] = webmPath
    drawnAreas.set(job.id, drawnAreas.has(job.id) ? bothDrawn(drawnAreas.get(job.id), drawn) : drawn)
  }
  // A cinematic segment's camera cuts (segment frames), from its chunks: each chunk's page reports the scene's whole
  // list, and a reused chunk the list it was stored with. assemble keeps the host's segment filter to each shot.
  const segmentCuts = new Map()
  // What a cinematic host said about each 3D chunk (captureChunk's `{ notes }`), live or kept with a reused chunk: one line per
  // note per scene with its first time, written to the log once the chunks are in (assemble), where the app reads them.
  const sceneNotes = []
  const noteScene = (job, notes) => {
    if (job.cinematic !== true) return
    const texts = cleanHostNotes(notes)
    if (!texts.length) return
    const at = (Number(job.startSeconds) || 0) + (Number(job.frameStart) || 0) / (Number(job.fps) > 0 ? Number(job.fps) : 30)
    for (const text of texts) sceneNotes.push({ scene: job.id, at, text })
  }
  const noteCuts = (job, cuts) => {
    if (job.cinematic !== true || !Array.isArray(cuts)) return
    if (!segmentCuts.has(job.id)) segmentCuts.set(job.id, new Set())
    for (const c of cuts) if (Number.isFinite(c)) segmentCuts.get(job.id).add(c)
  }
  const unkeptIds = new Set() // the segments with a chunk the next export must draw again, named in the result
  let jobsDone = 0

  // §737: a 3D chunk the export's segment cache (segment-cache.js, render.js opens
  // it) holds, valid and with unchanged inputs, is not rendered: its file is used
  // in place, its frames go to the bake counter at once, and it counts toward the
  // jobs done. Looked up before any browser launches, so such a job takes no
  // browser and passes no memory gate, and a render with every 3D chunk cached
  // launches only the browsers its other jobs need (none, when it has none). 2D
  // jobs never touch the cache.
  const cache = config.segmentCache ?? null
  const reusedPaths = new Set()
  const queue = []
  for (const job of jobs) {
    const hit = cache && isScene3dSegment(job) ? cache.lookup(job) : null
    if (!hit) { queue.push(job); continue }
    addJob(timing, job, -1)
    for (let f = job.frameStart; f < job.frameEnd; f++) noteFrame()
    jobsDone++
    reusedPaths.add(hit)
    keepChunk(job, hit)
    noteCuts(job, cache.cutsOf?.(job))
    noteScene(job, cache.notesOf?.(job))
    log(`reused ${chunkLabel(job)} (${jobsDone}/${jobs.length} done)`)
  }
  queueReady = true
  if (queue.length === 0) return assemble()
  // §737: with the lazy lane on (LAZY_SECOND_3D_LANE, off by default since its measurement) and 3D jobs left, a render
  // plans SCENE3D_MAX_WORKERS lanes whatever the first memory reading, but starts ONE browser: the second lane's launches
  // when its first chunk is admitted (admitsSecond3dLane, below). Off, or off macOS (no pressure reading, supported
  // false), the render plans its lanes by memory alone, as before.
  const lazyOn = config.memory?.lazySecondLane ?? LAZY_SECOND_3D_LANE
  const readPressure = config.memory?.readMemoryPressure ?? readMemoryPressure
  const p0 = memory.has3d && lazyOn ? readPressure() : null
  const lazyLanes = lazyOn && p0?.supported !== false && memory.has3d && queue.some(isScene3dSegment) && Math.min(memory.asked, SCENE3D_MAX_WORKERS, queue.length) > 1
  const lanes = lazyLanes ? Math.min(memory.asked, SCENE3D_MAX_WORKERS, queue.length) : Math.min(workerCount, queue.length)
  const launched = lazyLanes ? 1 : lanes
  let swapUsedAtStart = null
  if (lazyLanes) {
    const p = p0
    swapUsedAtStart = config.swapUsedAtStart !== undefined ? config.swapUsedAtStart : (p.swapUsedBytes ?? null)
    log(`3d lanes: up to ${lanes} (available=${gb(memory.availableBytes)} reserve=${gb(memory.reserveBytes)} perWorker=${gb(memory.perWorkerBytes)} pressure=${p.level ?? 'unknown'} swap=${p.swapUsedBytes == null ? 'unknown' : gb(p.swapUsedBytes)})`)
  }

  log(`launching ${launched} browser worker(s) for ${queue.length} job(s)...`)

  // Launch browser pool, composited for the first job (compositesOnGpu)
  const workers = await launchPool(launched, () => launchWorker({ needsGoogleFonts, gpuCompositing: compositesOnGpu(queue[0]) }))

  log(`browsers ready`)

  // A render with 3D first asks whether this machine can draw it (gpu-3d.js). One with no usable GPU stops here, before
  // any frame, never an export that runs for hours or ends blank. A test that stands in the browsers stands in the
  // check too (config.check3dGraphics), or skips it; MONTAJ_RENDER_SOFTWARE_3D=1 skips it (CI with no GPU).
  if (queue.some(isScene3dSegment) && !softwareAllowed()) {
    const check = config.check3dGraphics ?? (config.launchWorker ? null : check3dGraphics)
    const got = check ? await check(workers[0].browser) : { ok: true }
    if (!got.ok) {
      log(`3d: this machine cannot draw it (${got.reason})`)
      await Promise.allSettled(workers.map((w) => w.close()))
      throw no3dGraphicsError(got.reason)
    }
  }

  const RECYCLE_AFTER = 5  // restart browser every N jobs to prevent memory bloat
  // and after every 3D chunk: a fresh browser per 3D chunk bounds a leaking
  // GPU process's growth to one short chunk (SCENE3D_MAX_CHUNK_FRAMES, memory.js).

  // In a render with 3D, before each chunk a worker reads the memory again,
  // and waits while its chunk would take the machine below the reserve
  // (memory.js). A worker alone never waits; a chunk in flight is never
  // stopped. A 2D-only render never waits, as in 1.3.10 (planWorkers2d).
  // §737: a lane past the first also passes admitsSecond3dLane before every chunk, and says once why it waits.
  let widened = !memory.has3d
  let laneWaitLogged = false
  const admitExtra = (name, readAdjusted) => {
    if (!lazyLanes) return null
    if (widened || name === 'worker 0') return null
    const p = readPressure()
    const refusal = secondLaneRefusal({
      available: readAdjusted(), reserve: memory.reserveBytes, perWorker: memory.perWorkerBytes,
      pressure: p.level, swapUsedAtStart, swapUsedNow: p.swapUsedBytes,
    })
    if (refusal !== null) lanes3dActive.delete(Number(name.split(' ')[1]))
    if (refusal !== null && !laneWaitLogged) { laneWaitLogged = true; log(`3d lane 2: waits for memory (${refusal})`) }
    return refusal
  }
  const governor = memory.has3d
    ? createMemoryGovernor({
      admitExtra,
      perWorkerBytes: memory.perWorkerBytes,
      reserveBytes:   memory.reserveBytes,
      readAvailable:  config.memory?.readAvailable ?? availableMemoryBytes,
      ...(config.memory?.pollMs != null ? { pollMs: config.memory.pollMs } : {}),
      log,
    })
    : { acquire: async (_name, more = () => true) => more(), release(_name) {} }

  // §128: the first failed chunk fails the render, but only once every worker
  // has stopped: the other browsers are closed at once (their chunk in
  // flight then fails too), each chunk's ffmpeg is stopped and its partial MKV removed on its way out,
  // and each browser's profile with it. Failing the moment the first chunk
  // failed left encoders and profiles behind when the process exited.
  // Every close here is the worker's own close() (PL83), so none of them is
  // taken for a Chrome the system killed.
  const live = new Set(workers)
  let firstFailure = null
  // §392: once a render's last 3D chunk is done, its 2D jobs left (captions,
  // most often, which come last) no longer run at the 3D worker count: more
  // browsers are launched, up to what a 2D-only render of them would run
  // (planWorkers2d), and the governor stops holding workers back.
  let running3d = 0
  const gate = {
    acquire: (name, more) => (widened ? Promise.resolve(more()) : governor.acquire(name, more)),
    release: (name) => { if (!widened) governor.release(name) },
  }
  // §698: each chunk's ffmpeg gets its share of the cores, so the encoders together never outnumber them.
  const encoderThreads = ffmpegThreads({ workers: Math.max(workerCount, targetWorkers), env: config.env ?? process.env })
  // §698: while the editor preview plays, most workers rest before their next chunk (playback.js). Fails open.
  const watcher = config.playback ? null : sharedPlaybackWatcher(process.env.MONTAJ_RENDER_YIELD === '0' ? '' : (process.env.MONTAJ_PLAYBACK_URL ?? ''))
  // The first answer is in before any worker takes a chunk (bounded by the watcher's timeout): otherwise every worker starts
  // from "not playing" and the first wave, most of the render, runs unthrottled.
  if (watcher) { watcher.start(); await watcher.refresh() }
  const isPlayingNow = () => (config.playback?.isPlaying ?? (() => watcher.isPlaying()))()
  const throttle = createPlaybackThrottle({
    // The share kept follows the workers a render may come to have (3D then 2D widens it), not just those it started with.
    workers: Math.max(workerCount, targetWorkers),
    isPlaying: config.playback?.isPlaying ?? (() => watcher.isPlaying()),
    ...(config.playback?.pollMs != null ? { pollMs: config.playback.pollMs } : {}),
    log,
  })
  const runs = []
  workers2dNow = () => {
    if (queue.some(isScene3dSegment) || running3d > 0) {
      const jobs2d = queue.filter((j) => !isScene3dSegment(j)).length
      return Math.max(1, jobs2d > 0 ? planWorkers2d({ target: targetWorkers, jobs: jobs2d, totalBytes: memory.totalBytes }).workers : 1)
    }
    return Math.max(1, live.size)
  }
  const widen = async () => {
    if (widened || running3d > 0 || queue.length === 0 || queue.some(isScene3dSegment) || firstFailure) return
    widened = true
    const target = planWorkers2d({ target: targetWorkers, jobs: queue.length, totalBytes: memory.totalBytes }).workers
    // Every worker the render started is still in its loop while jobs are left.
    const extra = target - lanes
    if (extra <= 0) return
    log(`3d done: ${extra} more worker(s) for the ${queue.length} 2d job(s) left (${target} in all)`)
    for (let i = 0; i < extra; i++) {
      const idx = lanes + i
      runs.push((async () => {
        let browser
        try {
          browser = await launchWorker({ needsGoogleFonts, gpuCompositing: compositesOnGpu(queue[0]) })
        } catch (err) {
          log(`worker ${idx}: could not launch (${err?.message ?? err}); the others carry on`)
          return
        }
        browser.gpuCompositing ??= compositesOnGpu(queue[0])
        live.add(browser)
        return runWorker(browser, idx)
      })())
    }
  }
  const runWorker = async (worker, workerIdx) => {
      let current = worker // null for a lane whose browser launches with its first chunk (§737)
      let jobsOnThisBrowser = 0
      try {
      for (;;) {
        await throttle.wait(workerIdx, () => queue.length > 0)
        if (!(await gate.acquire(`worker ${workerIdx}`, () => queue.length > 0))) break
        // A wait at the memory governor can be long: the preview may have started meanwhile. Rest again before the chunk.
        if (workerIdx >= throttle.keep && isPlayingNow() && queue.length > 0) { gate.release(`worker ${workerIdx}`); continue }
        // §737: a lane with no browser launches it once admitted and BEFORE it takes a job, so a failed launch loses none
        // and no 3D chunk is shifted but not yet counted in running3d (widen() reads both).
        if (!current) {
          try {
            current = await relaunchWorker(() => launchWorker({ needsGoogleFonts, gpuCompositing: compositesOnGpu(queue[0]) }), { label: `worker ${workerIdx}`, delayMs: config.relaunchDelayMs })
          } catch (err) {
            gate.release(`worker ${workerIdx}`)
            log(`3d lane ${workerIdx + 1}: could not launch (${err?.message ?? err}); the other lane carries on`)
            break
          }
          current.gpuCompositing ??= compositesOnGpu(queue[0])
          live.add(current)
          // The other lane took the last job while this browser launched: the finally closes it.
          if (queue.length === 0) { gate.release(`worker ${workerIdx}`); break }
          log(`3d lane ${workerIdx + 1}: starts`)
        }
        const job = queue.shift()
        // Another worker can take the last job between the acquire and here.
        if (!job) { gate.release(`worker ${workerIdx}`); break }
        const jobStart = now()
        inflight.set(job, { start: jobStart, is3d: isScene3dSegment(job) })
        const is3d = isScene3dSegment(job)
        if (is3d) running3d++
        // §392(c): captions run on a browser that composites in software,
        // everything else on one that composites on the GPU (compositesOnGpu).
        const gpu = compositesOnGpu(job)
        if ((current.gpuCompositing ?? true) !== gpu) {
          live.delete(current)
          await current.close()
          current = await relaunchWorker(() => launchWorker({ needsGoogleFonts, gpuCompositing: gpu }), { label: `worker ${workerIdx}`, delayMs: config.relaunchDelayMs })
          current.gpuCompositing ??= gpu
          live.add(current)
          jobsOnThisBrowser = 0
          log(`worker ${workerIdx}: browser relaunched to composite ${gpu ? 'on the GPU' : 'in software'}`)
        }
        const label = chunkLabel(job)
        log(`rendering ${label} (${job.frameEnd - job.frameStart} frames)...`)
        // `reads` (§737): what a 3D chunk's page read (read-set.js); a renderJob that gives none read nothing.
        let webmPath, reads, cuts, chunkNotes, unkept, drawn
        let lanesNow = 1
        if (is3d) lanes3dActive.add(workerIdx)
        try {
          ({ webmPath, reads, cuts, notes: chunkNotes, unkept, drawn } = await renderJob(current, job, { onFrame: noteFrame, threads: encoderThreads }))
          lanesNow = Math.max(1, running3d)
          const took = now() - jobStart
          const frames = job.frameEnd - job.frameStart
          if (is3d) {
            timing.n3d++; timing.ms3d += took; addJob(timing, job, -1)
            log(`3d chunk ${label}: ${frames} frames x${job.subframes ?? 1} in ${took} ms (lanes ${lanesNow})`)
          } else {
            timing.ms2d += took; timing.frames2d += frames; addJob(timing, job, -1)
          }
        } finally {
          inflight.delete(job)
          gate.release(`worker ${workerIdx}`)
          if (is3d) running3d--
        }
        jobsDone++
        jobsOnThisBrowser++
        log(`encoded ${label} (${jobsDone}/${jobs.length} done)`)
        // §737: kept for the next export. Never fails the render (segment-cache.js store).
        // Never one drawn at its own exposure because the shot it names could not be measured (exposureOf), or one the host says not
        // to keep (captureChunk's `{ keep: false }`: a picture in it is still wrong): the next export draws it again.
        if (unkept) unkeptIds.add(job.id)
        else if (cache && is3d) cache.store(job, webmPath, reads, { cuts, notes: chunkNotes })
        noteScene(job, chunkNotes)
        keepChunk(job, webmPath, drawn)
        noteCuts(job, cuts)

        // Recycle browser to flush memory after RECYCLE_AFTER jobs, or after any 3D job
        const after3d = is3d
        if ((after3d || jobsOnThisBrowser >= RECYCLE_AFTER) && queue.length > 0) {
          live.delete(current)
          await current.close()
          const next = compositesOnGpu(queue[0])
          current = await relaunchWorker(() => launchWorker({ needsGoogleFonts, gpuCompositing: next }), { label: `worker ${workerIdx}`, delayMs: config.relaunchDelayMs })
          current.gpuCompositing ??= next
          live.add(current)
          jobsOnThisBrowser = 0
          log(`worker ${workerIdx}: browser recycled${after3d ? ' after a 3d chunk' : ''}`)
        }
        await widen()
      }
      } catch (err) {
        // A failed chunk fails the render (§128): the other workers start no
        // new chunk, so a full disk is not filled further, and stop the one
        // they are on.
        queue.length = 0
        if (!firstFailure) {
          firstFailure = err
          for (const other of live) if (other !== current) other.close().catch(() => {})
        }
        throw err
      } finally {
        lanes3dActive.delete(workerIdx)
        if (current) {
          live.delete(current)
          await current.close().catch(() => {})
        }
      }
  }
  // §737: with every 3D chunk reused, the 2D jobs left start at the 2D worker count, as they would once the last 3D
  // chunk rendered (§392).
  if (reusedPaths.size > 0) await widen()
  runs.push(...workers.map((worker, workerIdx) => runWorker(worker, workerIdx)))
  for (let idx = launched; idx < lanes; idx++) runs.push(runWorker(null, idx))
  // A worker widen() adds joins `runs` while the first ones run: settle every one.
  const settled = []
  for (let k = 0; k < runs.length;) {
    const batch = runs.slice(k)
    k = runs.length
    settled.push(...await Promise.allSettled(batch))
  }
  if (firstFailure) throw firstFailure
  const failed = settled.find(r => r.status === 'rejected')
  if (failed) throw failed.reason

  return assemble()

  // Reassemble multi-chunk segments. A reused chunk is the cache's own file: the concat leaves it in place.
  async function assemble() {
    for (const l of hostNoteLines(sceneNotes)) log(l)
    const results = []
    for (const seg of segments) {
      const chunks = chunkResults.get(seg.id) || []
      let webmPath
      if (chunks.length === 1) {
        webmPath = chunks[0]
      } else {
        mkdirSync(dirname(seg.outputPath), { recursive: true })
        webmPath = concatChunks(chunks, seg.outputPath, { keep: reusedPaths })
      }
      // A cinematic segment: its host's filter over the joined 3D layer (segmentFilterOf), each shot on its own.
      if (seg.cinematic === true) webmPath = await filterCinematicSegment(seg, webmPath, { joined: chunks.length > 1 })
      // A windowed segment's file covers only its window: its times are the window's.
      const windowed = seg.frameFrom != null || seg.frameTo != null
      const { from, to } = windowOf(seg)
      const startSeconds = windowed ? seg.startSeconds + from / seg.fps : seg.startSeconds
      const endSeconds   = windowed ? seg.startSeconds + to / seg.fps : seg.endSeconds
      const drawn = drawnAreas.get(seg.id)
      results.push({ id: seg.id, webmPath, startSeconds, endSeconds, opaque: seg.opaque ?? false, ...(unkeptIds.has(seg.id) ? { unkept: true } : {}), ...(drawn ? { drawn } : {}) })
    }
    return results
  }

  // The host's segment filter (a temporal denoise) over cinematic segment `seg`'s joined file `input`, cut at the scene's
  // camera cuts so no shot blends into the next. The cached chunks are never touched. A filter that fails leaves the
  // segment as it was (one log line); a kill by signal still stops the render. `joined`: input is the concat's own file.
  async function filterCinematicSegment(seg, input, { joined }) {
    const vf = await (config.segmentFilterOf ?? segmentFilterOf)(seg)
    if (!vf) return input
    const { from, to } = windowOf(seg)
    const frames = to - from
    const cuts = [...(segmentCuts.get(seg.id) ?? [])]
    const output = seg.outputPath.replace(/\.\w+$/, '') + '-filtered.mkv'
    try {
      mkdirSync(dirname(output), { recursive: true })
      const ranges = shotRanges(frames, cuts.map((c) => c - from))
      await (config.filterSegment ?? filterSegment)(input, output, { vf, ranges, pixFmt: captureOptionsFor(seg).pixFmt })
      if (joined) rmSync(input, { force: true })
      log(`segment filter: ${seg.id}, ${ranges.length} shot(s)`)
      return output
    } catch (err) {
      rmSync(output, { force: true })
      if (isChildKilled(err)) throw err
      log(`segment filter: ${seg.id} left unfiltered (${String(err?.message ?? err).split('\n')[0]})`)
      return input
    }
  }
}

/**
 * A segment's shots for its filter: `[start, end)` frame ranges of a file of `frames` frames, cut where the camera cuts
 * (`cuts`, frames from the file's first; a cut mid-frame starts its shot at the next whole frame, as each frame belongs
 * to the shot its centre is in). Cuts at or outside the file's ends do not split it.
 */
export function shotRanges(frames, cuts = []) {
  const at = [...new Set(cuts.filter(Number.isFinite).map((c) => Math.ceil(c - 1e-6)))].filter((f) => f > 0 && f < frames).sort((a, b) => a - b)
  const edges = [0, ...at, frames]
  const ranges = []
  for (let i = 0; i + 1 < edges.length; i++) ranges.push([edges[i], edges[i + 1]])
  return ranges
}

/** The ffmpeg filter graph that runs `vf` on each shot of `ranges` (shotRanges) on its own and joins them, as [v]. */
export function shotFilterGraph(vf, ranges) {
  if (ranges.length <= 1) return `[0:v]${vf}[v]`
  const n = ranges.length
  const parts = [`[0:v]split=${n}${ranges.map((_, i) => `[s${i}]`).join('')}`]
  ranges.forEach(([a, b], i) => parts.push(`[s${i}]trim=start_frame=${a}:end_frame=${b},setpts=PTS-STARTPTS,${vf}[f${i}]`))
  parts.push(`${ranges.map((_, i) => `[f${i}]`).join('')}concat=n=${n}:v=1:a=0[v]`)
  return parts.join(';')
}

/**
 * Runs filter `vf` over each shot of `input` (an FFV1 3D layer) into `output`: FFV1 again, in the chunk's pix_fmt. The
 * graph goes to ffmpeg as a file beside `output` (filter-script.js: a long shot list would pass Windows' argv cap).
 */
export async function filterSegment(input, output, { vf, ranges, pixFmt }) {
  const script = externalizeFilterGraph([
    '-y', '-i', input,
    '-filter_complex', shotFilterGraph(vf, ranges), '-map', '[v]',
    '-c:v', 'ffv1', '-g', '1', '-pix_fmt', pixFmt,
    '-f', 'matroska', '-cluster_size_limit', '2000000', '-reserve_index_space', '1000000',
    output,
  ], dirname(output))
  try {
    await spawnAsync(FFMPEG, script.args, `ffmpeg segment filter failed (${basename(output)})`, 'chunk-concat')
  } finally {
    script.cleanup()
  }
}

// ---------------------------------------------------------------------------
// A worker's Chrome (PL83)
// ---------------------------------------------------------------------------

/** How long a dropped connection waits for Chrome's exit, which carries the signal. */
const CHROME_EXIT_WAIT_MS = 1000

/**
 * How long a page and a browser may take to close. Puppeteer waits without a limit: a page for its tab to go, a browser
 * for Chrome's process to exit after it said yes to closing. A Chrome whose GPU work macOS refused closed its pages and
 * never exited, and the export stood still behind it, its own error unsaid (SEEN 2026-12-24, 26 minutes).
 */
const CLOSE_LIMIT_MS = 15_000

/** True once `work` settles, false when it has not within `ms`. Never rejects; `work` may settle later, unheard. */
async function settledWithin(work, ms) {
  let timer
  const late = new Promise(resolve => { timer = setTimeout(resolve, ms, false) })
  try {
    return await Promise.race([work.then(() => true, () => true), late])
  } finally {
    clearTimeout(timer)
  }
}

/** Closes `browser`; one still running after `ms` is ended with its helpers (Chrome has a process group of its own). */
export async function closeBrowser(browser, ms = CLOSE_LIMIT_MS) {
  const proc = browser.process()
  const closed = browser.close()
  if (await settledWithin(closed, ms)) return closed
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
  console.error(`[montaj render] a browser did not close within ${ms / 1000} s and was ended`)
  try {
    if (process.platform === 'win32') proc.kill()
    else process.kill(-proc.pid, 'SIGKILL')
  } catch {
    proc.kill('SIGKILL')
  }
}

/**
 * A stop from outside is not a kill (PL83 review). Serve cancels a render, or
 * supersedes it with a newer export, by SIGTERM to its process group (Chrome
 * runs in a group of its own). Puppeteer's own SIGTERM/SIGHUP handler (on by
 * default) then keeps Node alive and SIGKILLs each Chrome's group itself,
 * around the worker's close(), so the death read as the system killing
 * Chrome. One listener per signal, installed while any worker is live, marks
 * every live worker closing first and remembers the signal for stopSignal().
 * One per browser would print MaxListenersExceededWarning past 10 workers.
 * A Chrome that is still starting counts as live, by a stand-in until its worker is there: a stop in between is seen,
 * and what started after all is closed again.
 * A live worker is a live Chrome, so Puppeteer's handler is always installed
 * beside this one, which therefore never keeps Node alive on a SIGTERM alone.
 */
const STOP_SIGNALS = ['SIGTERM', 'SIGHUP']
const liveWorkers = new Map() // worker → marks it closing
let stopSignalSeen = null

function onStopSignal(signal) {
  stopSignalSeen ??= signal
  for (const markClosing of liveWorkers.values()) markClosing()
}

function trackWorker(worker, markClosing) {
  if (liveWorkers.size === 0) for (const s of STOP_SIGNALS) process.on(s, onStopSignal)
  liveWorkers.set(worker, markClosing)
}

function untrackWorker(worker) {
  if (!liveWorkers.delete(worker) || liveWorkers.size > 0) return
  for (const s of STOP_SIGNALS) process.off(s, onStopSignal)
}

/** The SIGTERM or SIGHUP that stopped this process from outside while a worker was live, or null. */
export function stopSignal() { return stopSignalSeen }
/** Whether a worker's Chrome is open now, or starting (stop-signal.js). */
export function workersLive() { return liveWorkers.size > 0 }

/**
 * Launches `count` workers at once. If any launch fails, every worker that did
 * launch is closed before the first failure is thrown (§240): with a bare
 * Promise.all the render failed on the first rejection and a sibling's Chrome,
 * launched or still launching, outlived the process (MEASURED 2026-10-14: a
 * second worker's 6 processes, reparented to launchd, after render.js exited).
 * Waits for every launch to settle, so a sibling still starting is closed too
 * (a launch that times out ends its own: puppeteer.js).
 *
 * @template W
 * @param {number} count
 * @param {(index: number) => Promise<W & { close: () => Promise<void> }>} launch
 * @returns {Promise<W[]>}
 */
export async function launchPool(count, launch) {
  const settled = await Promise.allSettled(Array.from({ length: count }, (_, i) => launch(i)))
  const failed = settled.find(s => s.status === 'rejected')
  if (!failed) return settled.map(s => s.value)
  await Promise.allSettled(settled.filter(s => s.status === 'fulfilled').map(s => s.value.close()))
  throw failed.reason
}

/**
 * One worker's Chrome, launched with every overlay page's flags (page-guard.js),
 * --disable-dev-shm-usage included: the sidecar container's /dev/shm is the
 * 64MB Docker default, which a 4K (2160x3840) render overruns.
 *
 * A Chrome the system kills (for memory, a SIGKILL) is told apart from one the
 * engine closes: every close the engine makes (recycle, close-on-failure, the
 * siblings of a failed worker) goes through `close()`, which marks the browser
 * as closing first, and only a death while not closing calls `onDeath`, with
 * `{ signal, code, reason }`. A page passed to `watchPage()` whose renderer
 * dies calls it too, with `signal: null` (Chrome reports a crash, not why), and
 * `reason: 'page-crash'`; the browser itself stays up. `dead` holds the
 * browser's death once seen. A SIGTERM or SIGHUP to the process marks every
 * live worker closing (onStopSignal), so a cancel is never a death either.
 *
 * MEASURED (puppeteer 22.15, Chrome 127): on a SIGKILL the connection drops
 * ~1 ms before the process's exit is seen, so a drop waits for the exit (up
 * to CHROME_EXIT_WAIT_MS) to learn the signal.
 *
 * `gpuCompositing: false` launches it compositing in software (§392(c), compositesOnGpu); the worker says which.
 *
 * @param {{ needsGoogleFonts?: boolean, gpuCompositing?: boolean }} [opts]
 */
export async function launchWorkerBrowser({ needsGoogleFonts = false, gpuCompositing = true } = {}) {
  if (stopSignalSeen) throw new Error(`the render was stopped (${stopSignalSeen})`)
  const starting = {}
  let stopped = false
  trackWorker(starting, () => { stopped = true })
  let browser
  try {
    browser = await puppeteer.launch(overlayPageLaunchOptions({ needsGoogleFonts, disableWebSecurity: true, gpuCompositing }))
    if (stopped) {
      await closeBrowser(browser)
      throw new Error(`the render was stopped (${stopSignalSeen})`)
    }
  } catch (err) {
    untrackWorker(starting)
    throw err
  }
  const proc = browser.process()
  let closing = false
  let dead = null
  let exitWait = null
  const listeners = new Set()
  const worker = {
    browser, close, onDeath, watchPage, deathWithin, gpuCompositing,
    get dead() { return dead },
    get closing() { return closing },
  }

  const notify = info => {
    if (closing) return
    for (const cb of [...listeners]) cb(info)
  }
  const die = info => {
    clearTimeout(exitWait)
    if (closing || dead) return
    dead = info
    notify(info)
  }

  const exited = (code, signal) => {
    untrackWorker(worker)
    die({ reason: 'exit', signal: signal ?? null, code: code ?? null })
  }
  trackWorker(worker, () => { closing = true; clearTimeout(exitWait) })
  untrackWorker(starting)
  if (proc && (proc.exitCode !== null || proc.signalCode !== null)) exited(proc.exitCode, proc.signalCode)
  else proc?.once('exit', exited)
  browser.on('disconnected', () => {
    if (closing || dead) return
    if (!proc) return die({ reason: 'disconnected', signal: null, code: null })
    exitWait = setTimeout(() => die({ reason: 'disconnected', signal: proc.signalCode ?? null, code: proc.exitCode ?? null }), CHROME_EXIT_WAIT_MS)
    exitWait.unref?.()
  })

  /** Calls `cb(info)` on a death the engine did not cause; returns the unsubscribe. */
  function onDeath(cb) {
    listeners.add(cb)
    return () => listeners.delete(cb)
  }

  /** Makes `page`'s crash a death of this worker. */
  function watchPage(page) {
    page.on('error', err => notify({ reason: 'page-crash', signal: null, code: null, message: err?.message }))
    return page
  }

  /** The engine's own close: never a death. Quiet on a browser already dead. */
  async function close() {
    closing = true
    clearTimeout(exitWait)
    untrackWorker(worker)
    try {
      await closeBrowser(browser)
    } catch (err) {
      if (!dead) throw err
    }
  }

  /**
   * The death, if Chrome is dead or dies within `ms`; null at once while
   * closing. For a call that failed just before its death was seen.
   */
  function deathWithin(ms) {
    if (dead) return Promise.resolve(dead)
    if (closing) return Promise.resolve(null)
    return new Promise(resolve => {
      const off = onDeath(info => { clearTimeout(t); off(); resolve(info) })
      const t = setTimeout(() => { off(); resolve(closing ? null : dead) }, ms)
    })
  }

  return worker
}

/** The child_killed error of a Chrome death seen during `phase`. */
function chromeKilledError(info, phase, what) {
  const how = info.reason === 'page-crash' ? 'Chrome\'s overlay page crashed'
    : info.signal ? `Chrome was killed by ${info.signal}`
    : info.code != null ? `Chrome exited with code ${info.code}`
    : 'Chrome disconnected'
  return childKilledError({ child: 'chrome', signal: info.signal ?? null, phase, message: `${how} (${phase}, ${what})` })
}

/**
 * `work` (a capture in flight on `worker`), unless the worker's Chrome dies
 * first: then a child_killed error, `child: 'chrome'`, with the signal and the
 * phase `phaseOf()` names at that moment. A crashed page's screenshot hangs
 * until protocolTimeout (MEASURED), so the death does not wait for the work.
 * A call that fails with Chrome gone ('Target closed' while not closing) waits
 * briefly for the death to be seen, since the drop comes before the exit.
 */
async function unlessChromeDies(worker, work, phaseOf, what) {
  work.catch(() => {}) // a capture that lost the race rejects later, unawaited
  let off = () => {}
  const died = new Promise((_, reject) => {
    const fail = info => reject(chromeKilledError(info, phaseOf(), what))
    if (worker.dead) fail(worker.dead)
    else off = worker.onDeath(fail)
  })
  try {
    return await Promise.race([work, died])
  } catch (err) {
    if (isChildKilled(err) || worker.closing) throw err
    if (worker.browser.connected && err?.name !== 'TargetCloseError') throw err
    const info = await worker.deathWithin(CHROME_EXIT_WAIT_MS + 500)
    if (info) throw chromeKilledError(info, phaseOf(), what)
    throw err
  } finally {
    off()
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * How a Puppeteer overlay capture treats its background.
 *
 * `opaque: true` normally means "this overlay replaces the frame" — so the page
 * background is left alone (the JSX root's CSS owns it) and the capture is
 * encoded `yuv420p` with no alpha plane, which is cheaper and correct for
 * something that covers everything.
 *
 * `transitionTo` breaks that. When an opaque overlay is the INCOMING side of a
 * crossfade it has to fade IN over the section beneath it, and an alpha-less
 * capture cannot: the shim's CSS opacity would fade the component against the
 * browser's own page background, and the composite would have no alpha to blend
 * with even if it did not. So such a capture switches to the transparent path.
 *
 * Only the incoming side needs this. The OUTGOING side of an opaque pair holds
 * at full opacity by design (`timeline-core`'s `fadeShape` — fading it out would
 * reveal black), so it never needs an alpha plane and keeps the cheaper capture.
 *
 * `fades` (§309) breaks it the same way, for any opaque overlay that is not at
 * full opacity for its whole life: a static opacity under 1, or an opacity key
 * below it (an opaque 3D item crossfading out over another). Without alpha its
 * fade showed the page background, never what is beneath it.
 *
 * `format` (§284): how each screenshot is encoded. The screenshot is most of a
 * frame's cost (MEASURED 2026-10-15, a 1080x1920 opaque film at 60 fps: 192 of
 * 219 ms per capture, a 3.4 MB PNG each), so an opaque capture for an SDR
 * master (`job.sdrMaster`: an 8-bit 4:2:0 H.264 MP4) is a JPEG at
 * JPEG_CAPTURE_QUALITY: 75 ms per capture instead of 224. Chrome's JPEG is
 * 4:2:0 like the master itself, so nothing finer survives the export anyway
 * (fine red and blue text, through yuv420p and crf 18: PSNR 34.8 dB against the
 * PNG path, no visible difference at 3x). Everything else stays PNG: an alpha
 * capture (JPEG has none), and any master that is not that MP4 (HDR, and any
 * later lossless or ProRes export), where the capture keeps every pixel. Never
 * a setting: it follows from the overlay and the export.
 */
export function captureOptionsFor(job) {
  const needsAlpha = !job.opaque || job.transitionTo === true || job.fades === true
  // 3D36: a cinematic chunk's frames come from the path-tracing host as PNG, never a JPEG screenshot.
  const format = !needsAlpha && job.sdrMaster === true && job.cinematic !== true ? 'jpeg' : 'png'
  return { omitBackground: needsAlpha, pixFmt: needsAlpha ? 'yuva420p' : 'yuv420p', format }
}

/** §284: the JPEG quality of an opaque capture for an SDR master (captureOptionsFor). */
export const JPEG_CAPTURE_QUALITY = 95

/**
 * The `page.screenshot` options of a capture (§284). A PNG is written with
 * `optimizeForSpeed`: its compression is lighter, the file bigger, the pixels
 * the same (MEASURED: identical decoded RGBA; 1.27x faster per capture).
 */
export function screenshotOptionsFor(job) {
  const { omitBackground, format } = captureOptionsFor(job)
  return format === 'jpeg'
    ? { type: 'jpeg', quality: JPEG_CAPTURE_QUALITY }
    : { type: 'png', omitBackground, optimizeForSpeed: true }
}

/**
 * One chunk on one worker (renderPageChunk). A chunk whose overlay asks for a library its page was built without
 * (overlay-page.js) is captured again from the page with every library, and so are the overlay's chunks still to come.
 * Exported for tests.
 */
export async function renderChunk(worker, job, { onFrame, threads } = {}) {
  let reported = 0
  try {
    const htmlPath = await pageToOpen(job.htmlPath)
    return await renderPageChunk(worker, htmlPath === job.htmlPath ? job : { ...job, htmlPath }, { threads, onFrame: () => { reported++; onFrame?.() } })
  } catch (err) {
    if (!(err instanceof LacksLibraryError)) throw err
    log(`${overlayName(job)}: uses ${err.library} in a way its files do not show; captured again from a page with every library`)
    // The frames already reported are not reported twice.
    let skip = reported
    return renderPageChunk(worker, { ...job, htmlPath: await wholePage(job.htmlPath) }, { threads, onFrame: () => { if (skip > 0) skip--; else onFrame?.() } })
  }
}

/** How the error of a chunk's own ffmpeg starts. */
const ENCODE_FAILED = 'ffmpeg PNG→ffv1 failed'

/**
 * Whether the chunk's ffmpeg finds out where its pictures are drawn on (drawn-area.js). Not when they have nothing transparent, not for
 * 3D, whose chunks the segment cache keeps without it, and not for a caller that lays them on whole (`findDrawn: false` on the segment).
 * Never again in this process once an ffmpeg failed at it.
 */
const findsDrawn = (job) => !cannotFindDrawn && job.findDrawn !== false && captureOptionsFor(job).omitBackground && !isScene3dSegment(job)
let cannotFindDrawn = false

/**
 * One chunk on one worker (launchWorkerBrowser): its frames, captured straight
 * into the ffmpeg that encodes them.
 *
 * §131: the chunk's ffmpeg starts first and reads the screenshots from its
 * stdin, so no frame touches the disk. Each frame used to be a PNG in TMPDIR
 * until its chunk was encoded, workers x chunk frames at once, and the chunk
 * grows with the longest overlay: GBs for a long captioned video.
 *
 * Any failure (the capture, Chrome, ffmpeg, a props image not served) stops
 * the chunk's ffmpeg and removes its partial MKV before the chunk fails.
 *
 * Resolves `{ webmPath }`, `drawn` when it is known where the chunk is drawn on
 * (drawn-area.js), and for a 3D chunk `reads` too (§737): what its page read
 * (read-set.js), which the segment cache stores and checks.
 */
async function renderPageChunk(worker, job, { onFrame, threads } = {}) {
  // §737: decided on the job as planned: the retry below renders it with scene3d off, and its reads still count.
  const recorder = () => (isScene3dSegment(job) ? createReadRecorder({ skipDir: job.htmlPath ? dirname(job.htmlPath) : null }) : null)
  // §377: a 3D page that averaged its chunk's first frame but cannot average a later one has the chunk
  // captured again from the start, every sub-frame: its encode then reads n captures per frame.
  // Captions go many frames to a picture (caption-sheet.js); when that fails, the chunk is captured again one by one.
  const why = job.isCaption === true ? whyNotSheets(job) : null
  const sheets = job.isCaption === true && why === null
  if (why) noteOneByOne(job, why)
  const findDrawn = findsDrawn(job)
  let reported = 0
  try {
    return await renderChunkOnce(worker, job, { threads, sheets, findDrawn, onFrame: () => { reported++; onFrame?.() }, recorder: recorder() })
  } catch (err) {
    const blurFailed = isThreeBlurUnsupported(err) && blursInPage(job)
    // When its ffmpeg fails, the chunk is captured again and not looked at: finding out where it is drawn on never fails an export.
    const findFailed = findDrawn && String(err?.message).startsWith(ENCODE_FAILED)
    // A page that lacks a library is no reason to leave the sheets: renderChunk takes them from the page with every one.
    if (!blurFailed && (!(sheets || findFailed) || isChildKilled(err) || worker.closing || err instanceof LacksLibraryError)) throw err
    if (findFailed) cannotFindDrawn = true
    if (blurFailed) noteBlurFallback(job, err.reason)
    else if (sheets) noteOneByOne(job, String(err?.message ?? err).split('\n')[0])
    else log(`${chunkLabel(job)}: captured again, without finding out where it is drawn on (${err.message.split('\n').at(-1)})`)
    // The frames already reported are not reported twice.
    let skip = reported
    return renderChunkOnce(worker, blurFailed ? { ...job, scene3d: false, shutter: shutterOf(job) } : job, { threads, onFrame: () => { if (skip > 0) skip--; else onFrame?.() }, recorder: recorder() })
  }
}

async function renderChunkOnce(worker, job, { onFrame, threads, sheets = false, findDrawn = false, recorder = null } = {}) {
  const { id, chunkIndex, outputPath } = job
  // Unique per slice of one overlay (§434): callers give each slice its own outputPath, and chunkIndex restarts per call.
  const chunkMkv = outputPath.replace(/\.\w+$/, '') + `-chunk-${chunkIndex}.mkv`
  mkdirSync(dirname(chunkMkv), { recursive: true })

  const what = `${ENCODE_FAILED} (segment ${id} chunk ${chunkIndex})`
  // §377: the chunk's ffmpeg reads one capture per frame when the page averages
  // a 3D overlay's sub-frames, and every sub-frame when it cannot, which its
  // first frame tells (captureChunkFrames). So such a chunk starts its ffmpeg
  // at its first frame; every other chunk starts it first, as before.
  let sink = null
  let sinkBlursInPage = null
  let sheetOf = null
  const sinkFor = (inPage, sheet) => {
    if (sink) {
      if (inPage !== sinkBlursInPage) throw new Error(`segment ${id} chunk ${chunkIndex}: its encode reads ${sinkBlursInPage ? 'one capture' : 'every sub-frame'} per frame`)
      return sink
    }
    sinkBlursInPage = inPage
    sheetOf = sheet
    sink = frameSink(spawnAsync(FFMPEG, chunkEncodeArgs(job, chunkMkv, { blurInPage: inPage, threads, sheet, findDrawn: findDrawn && !sheet }), what, 'overlay-encode'), what)
    return sink
  }
  // 3D36: a cinematic chunk's host writes one frame per output frame, as a page that averages its own blur.
  // Captions captured many frames to a picture start it once their page has said where they are drawn.
  if (!blursInPage(job) && job.cinematic !== true && !sheets) {
    sinkFor(false)
    if (job.scene3d === true && (job.subframes ?? 1) > 1) noteKeyframesMove(job)
  }
  try {
    // PL83: a Chrome the system kills mid-capture, or a page whose renderer
    // dies, fails the chunk at once as child_killed, naming the phase.
    const at = { phase: 'overlay-load' }
    const guard = await unlessChromeDies(worker, captureChunkFrames(worker, job, sinkFor, at, onFrame, recorder, sheets),
      () => at.phase, `segment ${id} chunk ${chunkIndex}`)
    // A props image the page asked for and could not get fails the render,
    // naming it, rather than exporting without it (page-guard.js).
    guard.assertPropsServed()
    const said = await sinkFor(sinkBlursInPage ?? (job.cinematic === true || blursInPage(job))).end()
    const drawn = sheetOf ? drawnOnSheet(sheetOf) : findDrawn ? drawnIn(said, job.frameEnd - job.frameStart) : null
    return { webmPath: chunkMkv, ...(drawn ? { drawn } : {}), ...(recorder ? { reads: recorder.reads(guard.blocked) } : {}), ...(at.cuts ? { cuts: at.cuts } : {}), ...(at.notes ? { notes: at.notes } : {}), ...(at.unkept ? { unkept: true } : {}) }
  } catch (err) {
    await sink?.abort()
    rmSync(chunkMkv, { force: true })
    throw err
  }
}

/**
 * §377: whether `job`'s motion blur is averaged in its page, one capture per
 * frame: a 3D overlay (`scene3d`, render.js) under motion blur. Its page draws
 * each sub-frame and averages them on the GPU (three-bridge.js
 * averageThreeFrames), where N screenshots per frame made a long 3D overlay
 * the slowest thing in a render. Everything else captures every sub-frame and
 * the encode averages them (motionBlurFilter).
 *
 * A 3D item's keyframed move or fade is drawn outside the canvas (bundle.js
 * __bakeStyle, a wrapper div), which the GPU average does not see, so a chunk
 * where a keyframed prop changes within a frame is captured per sub-frame, as
 * before (keyframesSteady). An item with no keyframes, or one whose keyframes
 * hold still through every frame of the chunk (a 0/1 visibility window), is
 * averaged in the page.
 */
export function blursInPage(job) {
  return job.scene3d === true && (job.subframes ?? 1) > 1 && keyframesSteady(job)
}

const KEYFRAMES_MOVE = 'keyframes change within a frame'
const STEADY_EPS = 1e-9
const steadyCache = new WeakMap()

/**
 * Whether, for every output frame of the chunk (frameStart to frameEnd), the
 * item's keyframed geometry has the same value at all of that frame's sub-frame
 * times (frameTimes). Evaluated with `geometryAt` from @bycrux/timeline-core
 * at `t / fps`, exactly what the page's __bakeStyle calls (bundle.js) with the
 * time __setFrame gets, so the check and the page cannot disagree. Equal means
 * exactly, or within 1e-9. A centred shutter (§390) is checked at its window's
 * two ends too: a camera cut narrows the window, which moves its samples.
 */
export function keyframesSteady(job) {
  if (!job.keyframes?.length) return true
  if (steadyCache.has(job)) return steadyCache.get(job)
  const { frameStart = 0 } = job
  const frameEnd = job.frameEnd ?? job.frameCount ?? frameStart
  const steadyAt = frameSteady(job)
  let steady = true
  for (let frame = frameStart; frame < frameEnd && steady; frame++) steady = steadyAt(frame)
  steadyCache.set(job, steady)
  return steady
}

/** The item as overlayBakeInputs (render.js) hands the page's bake. */
function bakeItem(job) {
  return {
    offsetX: job.offsetX ?? 0, offsetY: job.offsetY ?? 0, scale: job.scale ?? 1,
    scaleX: job.scaleX, scaleY: job.scaleY, rotation: job.rotation ?? 0, opacity: job.opacity ?? 1,
    keyframes: job.keyframes,
  }
}

const BAKED_PROPS = ['offsetX', 'offsetY', 'scaleX', 'scaleY', 'rotation', 'opacity']

/**
 * keyframesSteady's check for one frame: `(frame) => whether the item's
 * keyframed geometry holds still at every sub-frame time of `frame`
 * (frameTimes, without cuts, and a centred shutter's two ends).
 */
export function frameSteady(job) {
  if (!job.keyframes?.length) return () => true
  const item = bakeItem(job), { fps } = job
  return (frame) => {
    const times = frameTimes(job, frame)
    if (shutterOf(job) === 'centred' && times.length > 1) times.push(Math.max(0, frame - SHUTTER_3D / 2), frame + SHUTTER_3D / 2)
    const first = geometryAt(item, 'overlay', times[0] / fps)
    for (let i = 1; i < times.length; i++) {
      const g = geometryAt(item, 'overlay', times[i] / fps)
      if (BAKED_PROPS.some(k => !(g[k] === first[k] || Math.abs(g[k] - first[k]) <= STEADY_EPS))) return false
    }
    return true
  }
}

/**
 * §392: `(times) => whether a 3D overlay's baked opacity is 0 at every one of
 * a frame's sub-frame times`, so the frame captures fully transparent: the
 * keyframed opacity is drawn on the wrapper around the whole overlay
 * (bundle.js __bakeStyle). null when no frame of the job can be: not a 3D
 * overlay, a capture with no alpha, or an opacity that is neither keyframed
 * nor 0.
 *
 * A 3D overlay waits at opacity 0 for most of a video that cuts between
 * several of them, and every such frame cost a draw and a screenshot, each
 * screenshot leaking GPU memory in Chrome under the wrapper's CSS. The chunk
 * captures its first such frame as usual and writes those bytes for the rest
 * (captureChunkFrames), never setting, drawing or capturing them.
 */
export function hiddenFrames(job) {
  if (!isScene3dSegment(job) || !captureOptionsFor(job).omitBackground) return null
  if (!job.keyframes?.length && (job.opacity ?? 1) !== 0) return null
  const item = bakeItem(job), { fps } = job
  return (times) => times.every(t => geometryAt(item, 'overlay', t / fps).opacity <= 0)
}

/**
 * Writes a chunk's frames into its ffmpeg's stdin (§131). `encode` is the
 * running ffmpeg's promise (spawnAsync), which settles when it exits.
 *
 * `write` awaits 'drain' whenever ffmpeg has not taken the last frame yet.
 * Without that, a capture faster than its encode would pile the frames up in
 * memory instead: the same GBs that used to be on disk.
 *
 * A write to an ffmpeg that has died fails with EPIPE. That error is only
 * recorded, and the exit decides the chunk's error, so a killed ffmpeg still
 * fails as child_killed with phase overlay-encode, and an ffmpeg that failed
 * on its own still names its last lines. A dead ffmpeg is noticed at the next
 * frame, which stops the capture.
 */
export function frameSink(encode, what) {
  // exited first: a failed spawn (EMFILE/ENFILE) rejects `encode` and leaves
  // child.stdin null, and that rejection must be handled before anything else.
  let outcome = null
  const exited = encode.then(said => { outcome = { said } }, err => { outcome = { err } })
  const { stdin } = encode.child ?? {}
  let stdinError = null
  stdin?.on('error', err => { stdinError ??= err })
  // One abort when ffmpeg exits: it settles any wait for 'drain' and removes its listeners.
  const gone = new AbortController()
  exited.then(() => gone.abort())
  const stopped = () => !stdin || outcome !== null || stdinError !== null
  const exitError = async () => {
    await exited
    if (outcome.err) return outcome.err
    const why = stdinError ? ` (${stdinError.code ?? stdinError.message})` : ''
    return new Error(`${what}:\nffmpeg stopped reading the chunk's frames before the last one${why}`)
  }

  return {
    /** One frame, in order; resolves once ffmpeg can take the next. */
    async write(frame) {
      if (stopped()) throw await exitError()
      if (stdin.write(frame)) return
      // once() rejects on the EPIPE, already recorded; an exit settles it too,
      // and then takes its listeners off.
      await once(stdin, 'drain', { signal: gone.signal }).catch(() => {})
      if (stopped()) throw await exitError()
    },
    /** The last frame was written: ffmpeg finishes the MKV. Resolves what it said. */
    async end() {
      if (stopped()) throw await exitError()
      stdin.end()
      await exited
      if (outcome.err || stdinError) throw await exitError()
      return outcome.said
    },
    /** The chunk failed: stop its ffmpeg and wait for it to be gone. */
    async abort() {
      stdin?.destroy()
      if (!outcome) encode.child.kill('SIGKILL')
      await exited
    },
  }
}

/**
 * The chunk's encode: PNG screenshots read from stdin (image2pipe) into FFV1
 * in MKV, written to `chunkMkv`. Only the input changed when the frames moved
 * from files to the pipe (§131); everything after `-i` is as it was.
 *
 * yuva420p for transparent overlays; yuv420p for opaque (no alpha needed).
 * FFV1 codec preserves alpha (yuva420p) losslessly.
 *
 * Container choice: MKV with cluster_size_limit + reserve_index_space.
 *   - NUT was used previously to avoid EBML unknown-size clusters, but the NUT muxer
 *     fails to write the end-of-file index for large files (large frames, many frames),
 *     causing "no index at the end" and backward timestamp scan failures during compose.
 *   - MKV with -cluster_size_limit <N> forces finite-size clusters (no unknown-size
 *     EBML elements), fixing the concurrent-decode EBML error that originally drove the
 *     switch to NUT.
 *   - reserve_index_space writes the seek index at the start of the file, ensuring
 *     fast and reliable seeking without a backward scan.
 *   - -g 1: every FFV1 frame is a keyframe — required so the MKV muxer places a
 *     cluster boundary (and thus a cue point) before every frame, enabling accurate
 *     per-frame seeking used by the compose filter graph.
 *
 * `blurInPage` (§377, blursInPage by default): the page averaged each
 * frame's sub-frames itself, so the chunk is one capture per frame, read at
 * fps with no blur graph: exactly the args of the same chunk unblurred. False
 * for a 3D overlay whose page could not, which captures every sub-frame.
 *
 * `sheet` (caption-sheet.js): each picture holds `sheet.rows` frames, which a filter cuts apart.
 * `findDrawn` (drawn-area.js): ffmpeg also says where each frame is drawn on. What it writes to the file is the same.
 *
 * Exported for tests.
 */
export function chunkEncodeArgs(job, chunkMkv, { blurInPage = blursInPage(job), threads, sheet, findDrawn = false } = {}) {
  const { fps, subframes = 1 } = job
  const { pixFmt, omitBackground, format } = captureOptionsFor(job)
  // Motion blur off: args are exactly as before (render goldens depend on it).
  const blurVf = blurInPage ? null : motionBlurFilter(subframes, { alpha: omitBackground })
  const vf = [blurVf, sheet && sheetFilter(sheet), findDrawn && DRAWN_FILTER].filter(Boolean).join(',')
  const inputRate = sheet ? `${fps}/${sheet.rows}` : blurVf ? String(fps * subframes) : String(fps)
  // Chrome writes a transparent capture's fully opaque frames as RGB PNG, the
  // rest as RGBA. ffmpeg rebuilds the filter graph at each flip by default,
  // and the blur graph is stateful: setpts=PTS-STARTPTS restarts at 0, so -r
  // drops the rebuilt graph's frames as late until they catch up (an opaque
  // card vanished from the segment). -reinit_filter 0 keeps one graph; premultiply takes planar
  // formats only, so the scaler ffmpeg inserts ahead of it converts each frame.
  // Not on the opaque path: its captures are always RGB, and tmix there reads
  // the input format directly, so a flip would be misread rather than converted.
  const keepGraph = blurVf && omitBackground ? ['-reinit_filter', '0'] : []
  return [
    '-y',
    ...keepGraph,
    // Each screenshot is a whole PNG (or JPEG, §284: captureOptionsFor); the
    // parser splits the stream into frames, decoded one by one as the files
    // were, RGB or RGBA per frame. A JPEG decodes to full-range YCbCr, which
    // the scale to the chunk's pix_fmt brings to video range.
    // §698: the cores shared among the workers, never every core each (undefined: no cap, the args exactly as before).
    ...(threads ? ['-threads', String(threads)] : []),
    '-f',                   'image2pipe',
    '-c:v',                 format === 'jpeg' ? 'mjpeg' : 'png',
    '-framerate',           inputRate,
    '-i',                   'pipe:0',
    ...(vf ? ['-vf', vf] : []),
    ...(blurVf ? ['-r', String(fps)] : []),
    ...(threads ? ['-threads', String(threads)] : []),
    '-c:v',                 'ffv1',
    '-g',                   '1',           // all-keyframe → MKV places cluster/cue at every frame
    '-pix_fmt',             pixFmt,
    '-f',                   'matroska',
    '-cluster_size_limit',  '2000000',     // finite-size clusters → no EBML unknown-size errors
    '-reserve_index_space', '1000000',     // seek index at file start → no backward scan needed
    chunkMkv,
  ]
}

/** An export's measurements for exposureOf: the named shot's spec -> how it is captured -> its exposure, or null (it failed). */
const shotExposures = new WeakMap()

/**
 * The exposure of the shot that `job` names (`props.exposureFrom`: linkExposures, scene3d-host.js), or null when it could
 * not be measured, which is said once and never fails the render: `job` keeps its own. Asked once per named shot, so every
 * chunk of every shot that names it is drawn alike, whether that went well or not.
 */
function exposureOf(worker, job) {
  const { exposureSpec: from, captureScale, subframes, shutter } = job
  const how = JSON.stringify([captureScale, subframes, shutter, from.sdrMaster])
  if (!shotExposures.has(from)) shotExposures.set(from, new Map())
  const asked = shotExposures.get(from)
  if (!asked.has(how)) {
    const run = measureExposure(worker, { ...from, captureScale, subframes, shutter, frameStart: 0, frameEnd: from.frameCount, exposureSpec: undefined, exposureOnly: true })
    asked.set(how, run)
    run.catch(() => asked.delete(how))
  }
  return asked.get(how)
}

/** exposureOf's measurement, by the host on the named shot's own page, loaded as its chunk's is. */
async function measureExposure(worker, of) {
  try {
    const host = await scene3dHost()
    const kept = await host.shotExposure({ page: null, job: of, log })
    if (usableExposure(kept)) return kept
    const at = {}
    const measure = (htmlPath) => {
      // A crash of this page is a failed measurement, not the worker's death (captureChunkFrames).
      const crashed = new Promise((_, reject) => { at.crashed = reject })
      const work = captureChunkFrames(worker, { ...of, htmlPath }, () => { throw new Error('an exposure writes no frame') }, at, null)
      work.catch(() => {})
      return Promise.race([work, crashed])
    }
    try { await measure(await pageToOpen(of.htmlPath)) } catch (err) {
      if (!(err instanceof LacksLibraryError)) throw err
      await measure(await wholePage(of.htmlPath)) // as renderChunk does
    }
    if (!usableExposure(at.exposure)) throw new Error(`it gave no usable exposure (k ${at.exposure?.k}, knee ${at.exposure?.knee})`)
    return at.exposure
  } catch (err) {
    if (worker.browser?.connected === false) throw err // Chrome is gone: the chunk fails as any other does
    log(`${STAGE_WARNING_PREFIX}model3d: "${String(of.id).replace(/^overlay-\d+--/, '')}" could not be measured, so the shots that take their exposure from it keep their own in this export (exposureFrom).`)
    log(`exposure of ${of.id}: ${err?.message ?? err}`)
    return null
  }
}

/**
 * Loads the chunk's page and streams its frames into the chunk's ffmpeg
 * (`sinkFor(blurInPage)`, frameSink: renderChunk); returns its page guard.
 * `recorder` (§737, a 3D chunk's: read-set.js) sees every request the guard
 * lets through and every props URL it serves. `sheets`: many frames to a picture (caption-sheet.js).
 */
async function captureChunkFrames(worker, job, sinkFor, at, onFrame, recorder = null, sheets = false) {
  if (job.cinematic === true && job.exposureSpec && !job.exposureOnly) {
    job = { ...job, exposure: await exposureOf(worker, job) }
    if (!job.exposure) at.unkept = true
  }
  const { id, htmlPath, width, height, frameStart, frameEnd, captureScale, subframes = 1 } = job

  const opened = await worker.browser.newPage()
  const page = job.exposureOnly ? opened : worker.watchPage(opened)
  // Closing a crashed page settles whatever the host still waits for on it.
  if (job.exposureOnly) page.on('error', (err) => { at.crashed(err); page.close().catch(() => {}) })
  // A failed page is closed too, so a restarted 3D chunk does not hold two scenes' GPU memory in one browser.
  try {
    // deviceScaleFactor supersamples the capture: the viewport reported to CSS
    // stays width × height, so overlay JSX authored in design pixels lays out
    // identically, while the screenshot comes back at `captureScale`× device
    // pixels. The factor is derived from the output resolution (captureScaleFor,
    // render.js) rather than fixed at 2, so the capture lands on the OUTPUT's own
    // pixel grid — an identity at 4K, native (1×) at 1080p — instead of always
    // capturing at 4K's scale and forcing compose to downscale it for every
    // smaller output. Two cases still capture off the output grid, both
    // deliberately: a sub-1080 output (clamped to 1, so compose scales down from
    // the design canvas) and a project with no `settings.resolution` at all,
    // where the true output size isn't known this early and captureScaleFor
    // returns 2 to preserve today's behaviour rather than guess.
    // This is deliberately NOT done by raising the design canvas
    // — that changes the CSS coordinate space and shrinks every overlay (see
    // SHORT_EDGE_TARGET's comment in render.js). `?? 2` is the pre-existing
    // fixed behavior, kept as a fallback for any caller that doesn't stamp
    // `captureScale` onto its job.
    await page.setViewport({ width, height, deviceScaleFactor: captureScale ?? 2 })

    // Capture page-level JS errors so we can surface them in the render log
    const pageErrors = []
    page.on('pageerror', err => pageErrors.push(err.message))
    // A request the page guard aborted is logged by the guard; Chromium's own
    // console line for it is not a page error.
    let isBlockNoise = () => false
    // §140: a family Google refuses, or a font the network cannot fetch, is
    // named in the render log. The render never failed on it (MEASURED: page
    // errors here only explain a page that did not start), it drew the overlay
    // in its fallback font without a word; now it says which family.
    const fontFailures = new Set()
    // What the page says it drew less of (stage-warnings.js): the 3D stage's look pass failed, a bake was not played,
    // textures were halved; an overlay skipped a part. Read for errors only, these were dropped and the render came out
    // degraded without a word.
    const stageWarnings = new Set()
    page.on('console', msg => {
      const stage = stageWarningOf({ type: msg.type(), text: msg.text() })
      if (stage) {
        if (!stageWarnings.has(stage)) { stageWarnings.add(stage); log(`${STAGE_WARNING_PREFIX}${stage}`) }
        return
      }
      if (msg.type() !== 'error' || isBlockNoise(msg)) return
      const font = fontLoadFailure({ type: msg.type(), text: msg.text(), url: msg.location()?.url })
      if (!font) { pageErrors.push(msg.text()); return }
      if (!fontFailures.has(font)) { fontFailures.add(font); console.error(fontFailureWarning([font])) }
    })

    // The page guard (page-guard.js) decides every request: a read outside the
    // boundary or a request off the machine is aborted, a props URL is served
    // from the cache. Images are drawn as authored. In an HDR project the whole
    // capture is mapped into the project's colour space at composite time
    // (encode-segment.js, hdr-graphics.js), so an <img> is converted with the CSS
    // around it, once.
    // A 3D scene's frames file (its fires) is read a byte range at a time through the host (fx-read.js).
    await installFxRead(page, { boundary: job.boundary })
    const guard = await installPageGuard(page, {
      boundary:         job.boundary,
      propsCache:       job.propsCache,
      needsGoogleFonts: job.needsGoogleFonts,
      ...(recorder ? {
        onAllowed: (request) => {
          recorder.allowed(request.url())
          request.continue().catch(() => {})
        },
        onCached: (request) => recorder.cached(request.url()),
      } : {}),
    })
    isBlockNoise = guard.isBlockNoise

    // Load the bundled component page (file:// URL).
    //
    // Use 'networkidle0' (not 'load'). The shim's __waitForFonts() inside
    // __setFrame relies on document.fonts.ready, which only reflects woff2
    // fetches that are *in flight at the time of access*. Google Fonts woff2
    // fetches are deferred by Chromium until something in the rendered tree
    // actually uses the font — i.e. until React has committed its initial
    // mount. With 'load', the screenshot loop can start (and call __setFrame)
    // before that commit has flushed, so document.fonts.ready resolves
    // immediately and the first frames paint with the CSS fallback font
    // (which has wider metrics — text overflows the viewport).
    //
    // 'networkidle0' gives Chromium 500ms of network silence to complete the
    // CSS link load → font-face registration → react commit → woff2 fetch
    // → fonts.ready cascade before we touch the page. The interceptor's
    // request.respond() calls do interact with the network-idle heuristic
    // but only on file:// image fetches we replace — remote font fetches
    // (the load-bearing case for networkidle0) go through request.continue()
    // and are unaffected.
    await openPage(page, htmlPath, () => page.goto(toFileHref(htmlPath), { waitUntil: 'networkidle0' }))

    // For transparent overlays, force-clear any background the OS/browser might add.
    // For opaque overlays, skip this — the JSX root's CSS controls the background.
    if (captureOptionsFor(job).omitBackground) {
      await page.evaluate(() => {
        document.documentElement.style.background = 'transparent'
        document.body.style.background = 'transparent'
      })
    }

    // Verify the component mounted successfully
    const ready = await page.evaluate(() => typeof window.__setFrame === 'function')
    if (!ready) {
      const errDetail = pageErrors.length ? pageErrors.join(' | ') : 'no JS errors captured'
      throw new Error(`window.__setFrame not initialized for segment ${id}: ${errDetail}`)
    }
    // Its frames would be captured again: the end of this function says so.
    if (await lacksLibrary(page)) return guard

    // §390: a 3D overlay's camera cuts, in this segment's frames, which keep
    // each frame's sub-frames inside its shot (shutterTimes). The stage reports
    // them once its scene is built, which networkidle0 above has waited for; a
    // stage that predates the hook reports none, and its shutter is only centred.
    // A cinematic chunk reads them whatever its shutter: they go back with the chunk (at.cuts, renderChunkOnce) for its
    // segment's filter (assemble), and only the centred shutter's sub-frames use them, as before.
    const blurCuts = subframes > 1 && shutterOf(job) === 'centred'
    const stageCuts = blurCuts || job.cinematic === true
      ? cameraCutFrames(await page.evaluate(() => (typeof window.__montajCameraCuts === 'function' ? window.__montajCameraCuts() : null)))
      : []
    const cuts = blurCuts ? stageCuts : []
    if (job.cinematic === true) at.cuts = stageCuts

    // Screenshot each frame
    // 3D36: a cinematic chunk is rendered by the path-tracing host from this page (scene3d-host.js): it steps the
    // page itself and writes one PNG per output frame. Never a silent fallback to the capture below.
    if (job.cinematic === true) {
      const host = await scene3dHost()
      if (!host) throw new CinematicUnavailableError('The path-traced renderer is not available on this machine.')
      at.phase = 'cinematic'
      if (job.exposureOnly) {
        at.exposure = await host.shotExposure({ page, job, frameTimes: (frame) => frameTimes(job, frame, cuts), log })
        return guard
      }
      const hosted = await host.captureChunk({
        page, job, cuts, log,
        frameTimes: (frame) => frameTimes(job, frame, cuts),
        // A test frame kept as a Cinematic still (render.js --keep-frames) is the host's PNG, kept before the encode.
        write: keepingWrite(job, (png) => sinkFor(true).write(png)),
        onFrame: (info) => { reportCinematicFrame(job.id, info); onFrame?.() },
      })
      // What the host left out or drew differently (optional `{ notes }`; nothing from an older host).
      const hostNotes = cleanHostNotes(hosted?.notes)
      if (hostNotes.length) at.notes = hostNotes
      if (hosted?.keep === false) at.unkept = true
      return guard
    }
    at.phase = 'overlay-capture'
    const totalFrames = frameEnd - frameStart
    const reportEvery = Math.max(1, Math.floor(totalFrames / 20))
    const renderStartMs = Date.now()
    const frameDone = (localIdx) => {
      onFrame?.()
      if ((localIdx + 1) % reportEvery === 0 || localIdx + 1 === totalFrames) log(progressBar(id, localIdx + 1, totalFrames, renderStartMs))
    }
    if (sheets && await captureSheets(page, job, {
      screenshot: screenshotOptionsFor(job), sinkFor: (sheet) => sinkFor(false, sheet), frameDone, log: (msg) => log(`${chunkLabel(job)}: ${msg}`),
    })) return guard
    // §392(c): a transparent capture of a frame where the overlay drew
    // nothing (bundle.js stamps data-rendered-empty) is taken once per chunk
    // and written for every later such frame: each screenshot of an empty
    // transparent page grows Chrome's GPU process by about a viewport-sized
    // surface, kept after the page closes (captions between lines).
    const reuseEmpty = captureOptionsFor(job).omitBackground
    let emptyCapture = null
    // Everything after the commit of frame (or sub-frame) `f`, up to and
    // including its screenshot.
    const captureAt = (f) => async () => {
      // 2. Wait until the DOM attribute confirms this exact frame has been committed.
      //    This is more reliable than rAF alone — rAF in headless Chrome can fire
      //    before the compositor has flushed, producing stale screenshots.
      const committed = await page.waitForFunction(
        (f) => {
          const d = document.documentElement.dataset
          return d.renderedFrame === String(f) && (d.renderedEmpty === '1' ? 'empty' : 'drawn')
        },
        { timeout: 10000 },
        f,
      )
      const empty = reuseEmpty && (await committed.jsonValue()) === 'empty'
      await committed.dispose()
      if (empty && emptyCapture) return emptyCapture
      // 2b. An image the props name with no extension is fetched when the page
      //     asks for it, so wait for it to arrive before capturing this frame
      //     (page-guard.js settleOnDemand; at once when the props name none).
      await guard.settleOnDemand()
      // 2c. And for every image on the page: an overlay that mounts one only
      //     from a later frame inserts it in the commit just made, on a fresh
      //     page at the first frame of every chunk (page-guard.js settleImages).
      //     Capped; past the cap the frame is captured anyway and the image named.
      await guard.settleImages()
      // 3. Double rAF: first fires after layout+paint, second fires after the result
      //    has been composited — guarantees the screenshot sees the current frame.
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      // 4. Into the chunk's ffmpeg (§131): the same bytes a `path`
      //    screenshot wrote to disk. A PNG, or a JPEG for an opaque capture
      //    of an SDR master (§284: screenshotOptionsFor).
      const shot = await page.screenshot(screenshotOptionsFor(job))
      if (empty) emptyCapture = shot
      return shot
    }
    const threeOpts = { overlay: overlayName(job), log, pageErrors }
    // §377: a 3D overlay under motion blur averages each frame's sub-frames in
    // its page and is captured once per frame. A page that cannot says so at the
    // chunk's first frame, before its encode starts, and the chunk captures every
    // sub-frame instead. A later frame that cannot be averaged (a canvas that
    // draws itself mounting after the first frame, a context lost) throws
    // three_blur_unsupported, and renderChunk captures the whole chunk again, every
    // sub-frame: the encode already reads one capture per frame, so a frame
    // averaged some other way would not do.
    let inPage = blursInPage(job)
    // §392: in a chunk captured per sub-frame because a keyframed prop changes
    // within some frame, a 3D frame whose props hold still within it is still
    // averaged in its page, and its one capture written once per sub-frame:
    // the encode's average of equal frames is that frame. Off for good once
    // the page says it cannot average.
    let averages = !inPage && job.scene3d === true && subframes > 1
    const steadyAt = averages ? frameSteady(job) : null
    // §392: a 3D frame at opacity 0 throughout is written as the bytes of the
    // chunk's first such frame, captured as usual (hiddenFrames).
    const hiddenAt = hiddenFrames(job)
    let blank = null
    for (let frame = frameStart; frame < frameEnd; frame++) {
      const localIdx = frame - frameStart
      // With motion blur on, each output frame is `subframes` sub-frames:
      // f + i/subframes (subframeTimes), or for a 3D overlay a centred
      // half-frame shutter kept inside its camera shot (shutterTimes, §390).
      const times = frameTimes(job, frame, cuts)
      const hidden = hiddenAt?.(times) ?? false
      if (hidden && blank) {
        for (let k = 0; k < (inPage ? 1 : times.length); k++) await sinkFor(inPage).write(blank)
        frameDone(localIdx)
        continue
      }
      // A capture of this frame, written once per sub-frame (or once, in page).
      let png = null
      if (inPage) {
        try {
          // 1. The page sets and draws every sub-frame, draws their average onto
          //    its 3D canvases and stamps the frame on <html>; one capture. A
          //    sub-frame that did not draw retries the frame (three-frame.js).
          png = await captureWithThree(page, frame, captureAt(frame), { ...threeOpts, subframes: times })
          await sinkFor(true).write(png)
        } catch (err) {
          if (!isThreeBlurUnsupported(err) || frame !== frameStart) throw err
          inPage = false
          averages = false
          noteBlurFallback(job, err.reason)
        }
      }
      if (!inPage && averages && steadyAt(frame)) {
        try {
          png = await captureWithThree(page, frame, captureAt(frame), { ...threeOpts, subframes: times })
          for (let k = 0; k < times.length; k++) await sinkFor(false).write(png)
        } catch (err) {
          if (!isThreeBlurUnsupported(err)) throw err
          averages = false
          noteBlurFallback(job, err.reason)
        }
      }
      if (!inPage && png === null) {
        // Each sub-frame is its own screenshot, written in order; the encode
        // averages each group.
        for (let s = 0; s < times.length; s++) {
          const t = times[s]
          // 1. Tell React to update to this frame (flushSync commits DOM synchronously,
          //    draws any 3D canvas and stamps data-rendered-frame on <html> so we can
          //    verify below). A 3D canvas that did not draw the frame, before the
          //    capture or by the end of it, has the frame set and captured again,
          //    then fails the chunk as three_frame_blank (three-frame.js).
          const shot = await captureWithThree(page, t, captureAt(t), threeOpts)
          await sinkFor(false).write(shot)
          png ??= shot
        }
      }
      if (hidden) blank = png
      frameDone(localIdx)
    }
    return guard
  } finally {
    // However it went: a page that was asked for a library it was built without (overlay-page.js) has no frames to use.
    const lacks = await lacksLibrary(page)
    await settledWithin(page.close(), CLOSE_LIMIT_MS)
    if (lacks) throw new LacksLibraryError(lacks)
  }
}

/** How a three_frame_blank error names the chunk's overlay: its file and its segment. */
function overlayName(job) {
  return job.componentPath ? `${basename(job.componentPath)} (${job.id})` : job.id
}

// §392: a 3D chunk where a keyframed prop changes within some frame encodes
// every sub-frame; its other frames are still averaged in the page
// (captureChunkFrames). Named once per segment.
// Keyed by job.id, so a render cut in slices (§434) names each overlay once, not once per slice.
const keyframesMoveNamed = new Set()
function noteKeyframesMove(job) {
  if (keyframesMoveNamed.has(job.id)) return
  keyframesMoveNamed.add(job.id)
  log(`${overlayName(job)}: ${KEYFRAMES_MOVE}; those frames are captured per sub-frame, the rest averaged in its page`)
}

// A 3D overlay whose page cannot average its motion blur is named once per
// segment, not once per chunk.
const blurFallbackNamed = new Set()
function noteBlurFallback(job, reason) {
  if (blurFallbackNamed.has(job.id)) return
  blurFallbackNamed.add(job.id)
  log(`${overlayName(job)}: its page cannot average motion blur (${reason}); capturing each sub-frame instead`)
}

/** Why a chunk of captions is captured one frame to a picture (caption-sheet.js). */
function noteOneByOne(job, why) {
  log(`${chunkLabel(job)}: one frame to a picture (${why})`)
}

const TTY = process.stderr.isTTY
const C = { cyan: TTY ? '\x1b[96m' : '', reset: TTY ? '\x1b[0m' : '' }

function log(msg) {
  process.stderr.write(`${C.cyan}[montaj render]${C.reset} ${msg}\n`)
}

function progressBar(label, done, total, startMs) {
  const BAR_WIDTH = 24
  const pct       = Math.round((done / total) * 100)
  const filled    = Math.round((done / total) * BAR_WIDTH)
  const bar       = '█'.repeat(filled) + ' '.repeat(BAR_WIDTH - filled)
  const elapsed   = (Date.now() - startMs) / 1000
  const rate      = done / Math.max(elapsed, 0.001)
  const remaining = (total - done) / rate
  const fmt = s => {
    const m = Math.floor(s / 60)
    const ss = Math.floor(s % 60)
    return `${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
  }
  const tag = label.length > 24 ? label.slice(-24) : label
  return `  ${tag}  ${String(pct).padStart(3)}%|${bar}| ${done}/${total} [${fmt(elapsed)}<${fmt(remaining)}]`
}

/**
 * Runs ffmpeg and resolves what it said (its stderr); a death by signal rejects
 * child_killed with `phase`, which is required and one of CHILD_KILLED_PHASES
 * (the app reads it).
 *
 * The returned promise carries the process as `.child`, for a caller that
 * writes to its stdin (renderChunk streams a chunk's frames into it, §131).
 * That caller handles stdin's 'error'.
 */
export function spawnAsync(cmd, args, errorPrefix, phase) {
  if (!CHILD_KILLED_PHASES.includes(phase)) {
    throw new TypeError(`spawnAsync: phase ${JSON.stringify(phase)} is not one of CHILD_KILLED_PHASES`)
  }
  let child
  const done = new Promise((resolve, reject) => {
    const proc = child = spawn(cmd, args)
    let stderr = ''
    proc.stderr.on('data', d => { stderr += d })
    proc.on('close', (code, signal) => {
      const message = `${errorPrefix}:\n${ffmpegErrorTail(stderr)}`
      if (signal) reject(childKilledError({ child: 'ffmpeg', signal, phase, message }))
      else if (code !== 0) reject(new Error(message))
      else resolve(stderr)
    })
    proc.on('error', reject)
  })
  return Object.assign(done, { child })
}

function readMontajConfig() {
  const configPath = join(homedir(), '.montaj', 'config.json')
  if (!existsSync(configPath)) return {}
  try {
    return JSON.parse(readFileSync(configPath, 'utf8'))
  } catch {
    return {}
  }
}

/** `keep`: chunks to leave in place once joined (§737: a reused chunk is the segment cache's own file). */
function concatChunks(chunkPaths, outputPath, { keep = new Set() } = {}) {
  const mkvOutput = outputPath.replace(/\.\w+$/, '.mkv')
  const listFile  = mkvOutput + '.chunks.txt'
  writeFileSync(listFile, chunkPaths.map(concatEntry).join('\n'))

  const result = spawnSync(FFMPEG, [
    '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
    '-c', 'copy',
    '-cluster_size_limit',  '2000000',
    '-reserve_index_space', '1000000',
    mkvOutput,
  ], { encoding: 'utf8', timeout: CONCAT_TIMEOUT_MS })

  if (result.status !== 0) {
    const message = `ffmpeg chunk concat failed:\n${describeFfmpegExit({ ...result, timedOut: result.error?.code === 'ETIMEDOUT', timeoutMs: CONCAT_TIMEOUT_MS, outputDir: dirname(mkvOutput) })}`
    throw syncResultError(result, { child: 'ffmpeg', phase: 'chunk-concat', message }) ?? new Error(message)
  }

  for (const p of chunkPaths) if (!keep.has(p)) rmSync(p, { force: true })
  rmSync(listFile, { force: true })

  return mkvOutput
}
