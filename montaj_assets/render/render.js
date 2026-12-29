#!/usr/bin/env node
/**
 * render.js — CLI entry point for the montaj render engine.
 *
 * Usage:
 *   node render/render.js <project.json> [--out <path>] [--workers <n>] [--clean]
 *   node render/render.js <project.json> --estimate [--out <path>] [--workers <n>]
 *       [--export <mode>] [--resolution <W>x<H>] [--fps <n>]
 *   node render/render.js <project.json> --cinematic-test [--look3d-quality <q>] [--keep-frames [--at <s>]...]
 *
 * stdout: absolute path to the final MP4 (follows step output convention)
 * stderr: progress lines + JSON error on failure
 * exit 0 on success, exit 1 on failure
 *
 * --estimate (§213): plan the render exactly as far as its disk check, print
 * one JSON line, `{"estimate":{"lower":{"tmpBytes","projectBytes"},"expected":
 * {...}},"volumes":[{"path","needBytes","freeBytes"}],"memory":{...},"slicing":
 * {"sliced","slices","budgetMB","peakBytes"}}` (volumes against the expected
 * need; memory the worker plan, estimateMemory; slicing the time slices the
 * overlays would be captured in, §434), and exit 0. It writes nothing,
 * fetches nothing, normalizes nothing and launches no browser; it only reads
 * the project, probes its sources and reads the memory available. --resolution and --fps stand in for the project's settings, for an
 * estimate asked before a settings change is saved; they apply to --estimate only.
 *
 * --cinematic-test (3D36): how long the path-traced 3D look would take, from a
 * 2-frame test. The project is taken as cinematic (at --look3d-quality, else its
 * own) without writing it, and the first and middle frame of its longest
 * cinematic shot are rendered by the host (scene3d-host.js), as a render would,
 * into a scratch folder deleted after. Prints one JSON line,
 * `{"cinematic":{"frames","shots","secondsPerFrame","seconds","lowerSeconds",
 * "upperSeconds","testFrames":[{"frame","ms"}],"testSeconds"}}`: the cinematic
 * frames times the test frames' mean render time (lower and upper from the
 * faster and slower). Only the 3D seconds count. A project with no cinematic
 * shot answers `{"cinematic":{"frames":0,...}}` without starting anything. It
 * launches a browser and the host's renderer, so it takes as long as two frames
 * plus the host's one-off setup. No host fails it with cinematic_unavailable.
 * §845: the frames it timed are kept in render/cinematic-estimates.json under
 * the tested shot's estimate key (the host's estimateKey: scene, samples, renderer,
 * computer; and the export's size and rate), and a test with the same key
 * answers at once from them, times the frames the project has now, with
 * `"remembered": true` and `testSeconds` 0.
 *
 * --keep-frames (PL92): the test's frames are kept as Cinematic stills (cinematic-stills.js) under
 * render/cinematic-stills/<key>/, and the line gains `"stills":[{"t","frame","shot","key","path","ms"}]` (t in
 * timeline seconds, frame in its shot's numbering). --at <s> (repeatable) draws the frames on screen at those seconds
 * instead of the test's own. A frame already kept for the shot as it is now is answered from its files: nothing is
 * rendered when all are (`"kept": true`, `testSeconds` 0). The estimate is the project's cinematic frames times these
 * frames' mean; only the test's own frames are remembered for the estimate. A project with no cinematic shot fails
 * with no_cinematic_shot, a second no cinematic shot covers with no_cinematic_at.
 *
 * MONTAJ_SLICE_BUDGET_MB (§434): a smaller budget, in MB, for one time slice's
 * overlay captures (default and ceiling 2000); it forces slicing on a small
 * project. MONTAJ_KEEP_SEGMENTS keeps each slice's captures too.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, readdirSync, statSync, openSync, writeSync, closeSync, renameSync } from 'fs'
import { resolve, join, dirname, basename, extname } from 'path'
import { fileURLToPath } from 'url'
import { spawnSync, spawn } from 'child_process'

import { bundleComponent, cleanupBundle } from './bundle.js'
import { lowerPriority } from './load.js'
import { isMain as isMainModule }        from './is-main.js'
import { renderAllSegments, planChunks, chunkJobs, currentRenderPlan, stopSignal, workersLive, bakeTotal, createBakeProgress }  from './renderer.js'
import { endOnStop } from './stop-signal.js'
import { openSegmentCache, SEGMENT_CACHE_DIR } from './segment-cache.js'
import { readMemoryPressure } from './memory.js'
import { isChildKilled }              from './child-killed.js'
import { isThreeFrameBlank }          from './three-frame.js'
import { isOverlayGone }              from './overlay-gone.js'
import { isNo3dGraphics }             from './gpu-3d.js'
import {
  estimateRenderDisk, checkDiskSpace, diskFailure, isDiskFull, dirBytes,
  FFV1_CAPTION_BYTES_PER_PIXEL, FFV1_DENSE_BYTES_PER_PIXEL,
} from './disk-space.js'
import { planSlices, sliceBytes, fitBudget, parseSliceBudget, SLICE_BUDGET_BYTES } from './slice-plan.js'
import {
  runSlices, overlayDescriptor, plannedDescriptors, previewGroups, commonEdges,
  sliceDiskTerms, slicingLine, sliceSpecs,
} from './slice-run.js'
import { tmpdir, totalmem }               from 'os'
import { prefetchPropsUrls }              from './page-guard.js'
import { namedPropsUrls }                 from './overlay-build.js'
import { compose, planCompose, startCompose, encodeComposeGroups, finishCompose } from './compose.js'
import { FFMPEG, FFPROBE }                from './ffmpeg-bin.js'
import { ffmpegErrorTail } from './ffmpeg-error.js'
import { requireValidKey, detectFromTransfer, smartDetect, isHdr, specFor, DEFAULT_COLOR_SPACE } from './color-space.js'
import { persistColorSpace }              from './persist-colour-space.js'
import { pMap }                           from './p-map.js'
import { visibleVideoItems, effectiveColorSpace } from './visible-video.js'
import { fileHasAudio, probeVideoGeometry, hasZscale, hasLut3d } from './encode-segment.js'
import { probeColorTransfer, probeColorMatrix } from './derive-sdr.js'
import { sdrLayerFor, gradeKeyFor, probeMedia, defaultDeps, originOf } from './sdr-layer.js'
import { sourceWindow, transitionPairs, isOpaqueCover, opaqueReplacesPicture, trackLayerPositions, isPlainComposite } from '@bycrux/timeline-core'
import { MASTER_LOOK, curveIds }          from './look.js'
import { resolveMotionBlur, MOTION_BLUR_MAX } from './motion-blur.js'
import { loudnessFilter }                 from './mix-audio.js'
import { effectiveItemAudio, enabledTrackItems, enabledTracks, trackItems } from './project-tracks.js'
import { captionOverlayFields }           from './caption-spec.js'
import { materializeScene3d, Scene3dError, isThreeStageOverlay, cloneSharingSceneText } from './scene3d.js'
import { STAGE_WARNING_PREFIX } from './stage-warnings.js'
import { look3dOf, look3dQualityOf, look3dDenoiseOf, stampCinematic, estimateKeysOf, linkHostExposures, exposureNote, LOOK3D_CINEMATIC, onCinematicFrame } from './scene3d-host.js'
import {
  CINEMATIC_STILLS_DIR, planCinematicStills, cinematicStillKey, stillFiles, keptStill, keepStillMeta, pruneStills,
} from './cinematic-stills.js'
import { createHash } from 'crypto'
import { DRAFTS_DIR, parseDraft, draftWindow, draftSize, inWindow, pruneDrafts, limitDraftFrames, draftProgress } from './draft.js'
import { resolveProjectSrc, resolveDerivedSrc, resolveFilePath } from './project-paths.js'

const __dirname  = dirname(fileURLToPath(import.meta.url))
// §128: where this render writes and what it is estimated to need, set by
// main's disk check and read by the mid-render disk failure (the catch below).
let diskRun = null
// §434: the slices this render runs and the budget they were cut to, set
// before capture and read by a failure line (failLine).
let renderSlicing = null
// §737: this export's segment cache (segment-cache.js), set before capture; a
// failed render ends it too (the catch below), so its unused entries go.
let segmentCacheRun = null

const isMain = isMainModule(import.meta.url, process.argv[1])
// MONTAJ_ROOT is two levels above montaj_assets/render/ (i.e. the Python project root).
const MONTAJ_ROOT = process.env.MONTAJ_ROOT || join(__dirname, '..', '..')
const PYTHON = process.env.MONTAJ_PYTHON || 'python3'
// Absolute directory holding a vendored fonts.css, set by whoever spawns this
// process (the Electron shell; nothing in the CLI/OSS case). Configuration,
// never project data — see bundleComponent's fontsBaseDir doc (bundle.js) for
// why a base must never travel inside a project file. Unset → '', which
// bundleComponent's own default already treats as "no base" and falls back to
// today's googleapis output byte-for-byte.
const MONTAJ_FONTS_DIR = process.env.MONTAJ_FONTS_DIR || ''
export const REMOVE_BG_SCRIPT = join(MONTAJ_ROOT, 'steps', 'transform', 'remove_bg.py')

const TTY = process.stderr.isTTY
const C = { cyan: TTY ? '\x1b[96m' : '', reset: TTY ? '\x1b[0m' : '' }

// ---------------------------------------------------------------------------
// Export modes (SP6b Task T7)
//
// auto: render the project at its own working color space. Exactly the
//       pre-SP6b behavior, and the default: one file, no SDR pass.
// sdr:  emit only a Rec.709 SDR file. On an HDR project that file is the
//       per-layer SDR pass alone (PV42): no HDR master is composed at all.
// both: emit the HDR master, then (sequentially) an SDR sibling composed per
//       layer. Neither file is derived from the other.
//
// Declared above the CLI block rather than beside its resolvers below because
// the flag is validated during module evaluation — a `const` further down the
// file is still in its temporal dead zone at that point.
// ---------------------------------------------------------------------------
const EXPORT_MODES = ['auto', 'sdr', 'both']

// ---------------------------------------------------------------------------
// collectAllItems' preview-field drop-list (SP-fixes-batch T2)
//
// Preview-only artifacts that collectAllItems (below) must never let reach a
// render item, even though its passthrough spread forwards everything else on
// the item by default. `proxySrc` is the SP3 full-source 720p editing proxy —
// instant-scrub preview only; render always resolves the master via
// `src`/`normalizedSrc` through `sourceWindow`, never the proxy.
// `nobg_preview_src` is the preview-resolution VP9-with-alpha
// background-removal cache; render's own remove_bg pipeline produces (and
// reads) `nobg_src`, a ProRes 4444 master, instead. See schema.ts for both
// fields' full docs and KNOWN-DIVERGENCES.md `nobg-precedence` for why preview
// and render disagree here on purpose.
//
// Declared up here beside EXPORT_MODES, not down by collectAllItems itself,
// for the SAME reason spelled out in the comment above: the CLI block right
// below calls `main()` synchronously during module evaluation, and `main()`
// reaches `collectAllItems()` before its first `await` — so a `const`
// declared near collectAllItems would still be in its temporal dead zone the
// first time a real render hits it.
// ---------------------------------------------------------------------------
const DROPPED_PREVIEW_FIELDS = ['proxySrc', 'nobg_preview_src']

// ---------------------------------------------------------------------------
// SDR masters of untagged sources (see repointStaleUntaggedMasters). Up here
// for the same temporal-dead-zone reason as DROPPED_PREVIEW_FIELDS: main()
// reads them before its first await.
// ---------------------------------------------------------------------------
/** Keep identical to lib/normalize.py's UNTAGGED_MASTER_MARKER. */
const UNTAGGED_MASTER_MARKER = 'montaj: untagged source read as BT.709'
const SDR_MASTER_SUFFIX = '_normalized_sdr_bt709.mp4'
const VIDEO_EXT = /^\.(mp4|mov|m4v|mkv|webm|avi|mts|m2ts|ts|3gp|mxf|mpg|mpeg|wmv|flv)$/i

// Twins of lib/normalize.py's MAX_KEYFRAME_INTERVAL_S and KEYFRAME_PROBE_WINDOW_S:
// the disk estimate (planVideoItemWrites) asks whether normalize would re-encode
// a source with the same test is_normalized() applies. Up here for the same
// temporal-dead-zone reason: render.js --estimate runs to its end with no await.
const MAX_KEYFRAME_INTERVAL_S = 10
const KEYFRAME_PROBE_WINDOW_S = 10

// The SDR pass's layer (sdr-layer.js's sdrLayerFor) for one video item, carried
// on the item under a symbol. collectAllItems copies an item with object spread,
// which copies symbol keys too, so each render item keeps the layer its source
// item was given; JSON never sees it.
const SDR_LAYER = Symbol('montaj.sdrLayer')

// ---------------------------------------------------------------------------
// Design resolution for overlay capture — always 1080 on the short edge,
// with the aspect ratio of settings.resolution (or 9:16 portrait by default).
//
// Why "always 1080 short edge" and not settings.resolution itself: overlay
// JSX is authored in fixed design-px coordinates (fontSize: 120, top: 350).
// If the Puppeteer viewport scaled with settings.resolution (e.g. 2160×3840
// for a 4K project), those same hardcoded sizes would be interpreted at the
// larger canvas — a 120px headline would only cover ~5% of canvas width
// instead of ~11%, and overlays would render small + top-left-cornered.
//
// Keeping the overlay canvas at 1080 short edge means JSX coordinates have
// one consistent meaning regardless of output resolution; the compose step
// then scales the captured overlay to the actual output dimensions when
// compositing onto the final video, so the same JSX fits every output size.
//
// Note the compose-time scale is NOT the design-canvas-to-output ratio: the
// capture is taken at captureScaleFor's deviceScaleFactor, so it already
// arrives on the output's own pixel grid wherever that scale is exact (an
// identity at 4K and at 1080p alike). Compose only rescales where it isn't —
// a sub-1080 output, or a project with no settings.resolution.
//
// Hoisted to module scope (rather than local to main()) so main()'s
// renderWidth/renderHeight math and captureScaleFor, below, share one
// definition of what "1080" means.
// ---------------------------------------------------------------------------
const SHORT_EDGE_TARGET = 1080

/**
 * Puppeteer capture scale (deviceScaleFactor) for a project's output resolution.
 *
 * Captures on the OUTPUT's own pixel grid so the compose-time scale from
 * captured-overlay to final-video is an identity, not a resample.
 * `deviceScaleFactor: 2` is correct only when the output is exactly 2× the
 * SHORT_EDGE_TARGET design canvas — i.e. a 4K (2160 short edge) project,
 * where 1080 × 2 = 2160. At 1080p output that same fixed 2× forces compose
 * to downscale the capture 2160 → 1080, discarding roughly a third of the
 * detail Chrome actually drew for no benefit.
 *
 * Clamped to [1, 2]: the floor of 1 keeps a sub-1080 output from capturing
 * BELOW the design canvas (the capture itself would be blurrier than the
 * design, before compose ever runs); the ceiling of 2 stops an 8K project
 * from quadrupling capture memory/CPU without that being a deliberate
 * decision.
 *
 * Takes `settings.resolution` directly rather than the eventually-resolved
 * output width/height, and deliberately does NOT fall back to probing a video
 * item when resolution is unset.
 *
 * Why not: `probeVideoDimensions` reads *coded* dimensions and ignores rotation
 * side-data. The step-"6." probe below runs late, on the POST-normalize source,
 * and normalize re-encodes through ffmpeg without `-noautorotate` — so it bakes
 * rotation into the pixels and strips the side-data, leaving coded == display.
 * Running the same probe early, before normalize, would instead read the
 * pre-normalize source, where rotated footage (an iPhone vertical clip: coded
 * 1920×1080, rotation −90, display 1080×1920) reports its dimensions
 * TRANSPOSED relative to what step 6 sees. Deriving a capture scale from that
 * is how a portrait project silently captures landscape.
 *
 * So a project with no settings.resolution keeps today's unconditional 2× — a
 * safe, deliberate no-op — rather than gaining the improvement at the cost of
 * an early probe that can be transposed.
 */
function captureScaleFor(resolution) {
  // Array.isArray, not `?? []`: settings.resolution comes from JSON.parse, so a
  // hand-edited project can hold an object, string, number or boolean there.
  // Those are not nullish, so `?? []` would pass them to the destructure, and
  // anything non-iterable throws — aborting the whole render on a malformed
  // field that every other consumer (settings.resolution?.[0] ?? 1080) has
  // always tolerated. Array.isArray splits the JSON value space exactly.
  const [rawW, rawH] = Array.isArray(resolution) ? resolution : []
  // Coerced, not type-checked, to stay consistent with the design-canvas math
  // below, which reaches the same numbers through Math.min/Math.round and so
  // accepts numeric strings. Without this, ["1920","1080"] would build a real
  // 1920x1080 canvas there while silently falling back to 2 here — the same
  // "two places disagree about a dimension" shape this change exists to fix.
  const w = Number(rawW)
  const h = Number(rawH)
  // Non-positive is malformed, not merely small: it must degrade to 2 like any
  // other bad value rather than reach the clamp, which would floor it to 1 and
  // quietly contradict this function's own contract.
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return 2
  return Math.min(2, Math.max(1, Math.min(w, h) / SHORT_EDGE_TARGET))
}

/**
 * The overlay design canvas `[width, height]` for `settings.resolution`: 1080
 * on the short edge with the resolution's aspect (9:16 portrait without one),
 * rounded to even pixels. See SHORT_EDGE_TARGET for why it is not the output
 * size. main() and the editor export's graphics step (nle/graphics.js) both
 * capture overlays on it.
 */
function designCanvasFor(resolution) {
  const aspectW = resolution?.[0] ?? 1080
  const aspectH = resolution?.[1] ?? 1920
  const aspectRatio = SHORT_EDGE_TARGET / Math.min(aspectW, aspectH)
  // Round to even pixels — odd dimensions break some yuv420 encoders.
  return [Math.round(aspectW * aspectRatio / 2) * 2, Math.round(aspectH * aspectRatio / 2) * 2]
}

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

if (isMain) {
  endOnStop({ busy: workersLive })
  const argv = process.argv.slice(2)

  if (!argv.length || argv[0] === '--help') {
    process.stderr.write('Usage: render.js <project.json> [--out <path>] [--workers <n>] [--clean] '
      + '[--export <auto|sdr|both>] [--sdr-curve <id>] [--fps <n>] [--motion-blur <n>] '
      + '[--speech-set <file>] [--estimate-rates <ms3dPerChunk>,<ms2dPerFrame>] [--estimate [--resolution <W>x<H>]] '
      + '[--cinematic-test [--look3d-quality <q>] [--keep-frames [--at <s>]...]] [--draft <from>,<to>]\n')
    process.exit(1)
  }

  let projectArg   = null
  let outArg       = null
  let workersArg   = null
  let cleanArg     = false
  let exportArg    = null
  let sdrCurveArg  = null
  let estimateArg  = false
  let resolutionArg = null
  let fpsArg       = null
  let motionBlurArg = null
  let speechSetArg = null
  let estimateRatesArg = null
  let cinematicTestArg = false
  let look3dQualityArg = null
  let keepFramesArg = false
  let draftArg = null
  const atArgs = []

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out')        { outArg       = argv[++i]; continue }
    if (argv[i] === '--workers')    { workersArg   = parseInt(argv[++i], 10); continue }
    if (argv[i] === '--clean')      { cleanArg     = true; continue }
    if (argv[i] === '--export')     { exportArg    = argv[++i]; continue }
    if (argv[i] === '--sdr-curve')  { sdrCurveArg  = argv[++i]; continue }
    if (argv[i] === '--estimate')   { estimateArg  = true; continue }
    if (argv[i] === '--resolution') { resolutionArg = argv[++i]; continue }
    if (argv[i] === '--fps')        { fpsArg       = argv[++i]; continue }
    if (argv[i] === '--motion-blur') { motionBlurArg = argv[++i]; continue }
    // §697: serve's speech set (mix-loudness.js), what the master gain is measured on.
    if (argv[i] === '--speech-set') { speechSetArg = argv[++i]; continue }
    // §737: the app's seeds for `bake left` (what a 3D chunk and a 2D frame cost on this machine before any is measured).
    if (argv[i] === '--estimate-rates') { estimateRatesArg = argv[++i]; continue }
    // 3D36: the path-traced look's 2-frame test, and the quality it is asked at.
    if (argv[i] === '--cinematic-test') { cinematicTestArg = true; continue }
    if (argv[i] === '--look3d-quality') { look3dQualityArg = argv[++i]; continue }
    // PL92: the test's frames kept as Cinematic stills, at the test's own frames or at these seconds.
    if (argv[i] === '--keep-frames') { keepFramesArg = true; continue }
    if (argv[i] === '--at')         { atArgs.push(argv[++i]); continue }
    // A small, quick Cinematic film of a stretch (draft.js).
    if (argv[i] === '--draft')      { draftArg = argv[++i] ?? ''; continue }
    if (!projectArg) projectArg = argv[i]
  }

  if (!projectArg) fail('missing_argument', 'No project.json path provided')

  // Both resolvers throw rather than exiting so they stay unit-testable; the
  // CLI is the layer that turns a bad flag into the JSON-on-stderr + exit 1
  // convention. Validated here, before any work starts, so a typo costs
  // nothing instead of surfacing after a 10-minute render.
  let exportMode = 'auto'
  let sdrCurve   = null
  let overrides  = null
  let estimateRates = null
  try {
    exportMode = resolveExportMode(exportArg)
    sdrCurve   = resolveSdrCurve(sdrCurveArg)
    overrides  = resolveEstimateOverrides({ resolution: resolutionArg, fps: fpsArg, motionBlur: motionBlurArg })
    if (estimateRatesArg != null) estimateRates = resolveEstimateRates(estimateRatesArg)
  } catch (err) {
    fail('invalid_argument', err.message)
  }
  // §284: --fps and --motion-blur apply to this render only (the export
  // window's Fast); --resolution stands in for an unsaved choice in an
  // estimate only.
  if (overrides?.resolution && !estimateArg) fail('invalid_argument', '--resolution applies to --estimate only')

  if (look3dQualityArg != null && !cinematicTestArg) fail('invalid_argument', '--look3d-quality applies to --cinematic-test only')
  if (look3dQualityArg != null && look3dQualityOf({ look3dQuality: look3dQualityArg }) !== look3dQualityArg) {
    fail('invalid_argument', `--look3d-quality must be a short lower-case name, got ${JSON.stringify(look3dQualityArg)}`)
  }

  if (keepFramesArg && !cinematicTestArg) fail('invalid_argument', '--keep-frames applies to --cinematic-test only')
  if (atArgs.length && !keepFramesArg) fail('invalid_argument', '--at applies to --cinematic-test --keep-frames only')
  const atSeconds = atArgs.map(Number)
  if (atArgs.some((a, i) => a == null || a.trim() === '' || !Number.isFinite(atSeconds[i]) || atSeconds[i] < 0)) {
    fail('invalid_argument', `--at must be seconds, 0 or more (got ${atArgs.map((a) => JSON.stringify(a)).join(', ')})`)
  }

  let draft = null
  if (draftArg != null) {
    try { draft = parseDraft(draftArg) } catch (err) { fail('invalid_argument', err.message) }
    if (cinematicTestArg || estimateArg || cleanArg || exportArg != null || overrides) {
      fail('invalid_argument', '--draft takes only --out, --workers, --speech-set and --estimate-rates')
    }
  }

  if (draft) {
    draftMain(projectArg, { out: outArg, workers: workersArg, draft, speechSetPath: speechSetArg, estimateRates })
      .then((path) => { process.stdout.write(path + '\n'); process.exit(0) })
      .catch((err) => fail(err.code && /^[a-z_0-9]+$/.test(err.code) ? err.code : isDiskFull(err) ? 'insufficient_disk' : 'render_error', err.message))
  } else if (cinematicTestArg && keepFramesArg) {
    // PL92: the test's frames kept as stills; the same one line on stdout, with `stills`.
    cinematicStillsMain(projectArg, { out: outArg, quality: look3dQualityArg, at: atSeconds.length ? atSeconds : null })
      .then((result) => { process.stdout.write(JSON.stringify(result) + '\n'); process.exit(0) })
      .catch((err) => fail(err.code || 'render_error', err.message))
  } else if (cinematicTestArg) {
    // 3D36: one JSON line on stdout, exit 0; a failure is a render's (JSON on stderr, exit 1).
    cinematicTestMain(projectArg, { out: outArg, quality: look3dQualityArg })
      .then((result) => { process.stdout.write(JSON.stringify(result) + '\n'); process.exit(0) })
      .catch((err) => fail(err.code || 'render_error', err.message))
  } else if (estimateArg) {
    // §213: one JSON line on stdout, exit 0. A project the estimate cannot plan
    // fails like a render would (JSON on stderr, exit 1); serve reads that as
    // "no estimate".
    estimateMain(projectArg, { out: outArg, workers: workersArg, exportMode, overrides })
      .then((result) => { process.stdout.write(JSON.stringify(result) + '\n') })
      .catch((err) => fail(err.code === 'missing_files' ? 'missing_files' : 'estimate_error', err.message))
  } else main(projectArg, {
    out: outArg, workers: workersArg, clean: cleanArg,
    exportMode, sdrCurve, overrides, speechSetPath: speechSetArg, estimateRates,
  }).catch(err => {
    // §128: a disk that ran out mid-render is said plainly, with the space the
    // render is expected to need (disk-space.js), never as a generic failure.
    // A failed render leaves no bundle behind (§128): a retry finds the same room.
    for (const dir of diskRun?.workDirs ?? []) { try { cleanupBundle(dir) } catch {} }
    // §737: the 3D chunks it kept stay for the next export (that is the resume);
    // only the entries it neither reused nor wrote go. Never with render/segments
    // below: a full disk does not cost the chunks already done.
    try { segmentCacheRun?.end() } catch {}
    if (isDiskFull(err)) {
      // §213: its overlay chunks and video segments are useless now (the next
      // render deletes them before writing its own), and they are what filled
      // the disk. Removed first, so the free space measured, and the space the
      // sentence asks for, is what the user really has.
      for (const dir of diskRun?.scratch ?? []) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
      const check = diskRun
        ? checkDiskSpace({ tmpDir: diskRun.tmpDir, projectDir: diskRun.projectDir, estimate: diskRun.estimate.expected })
        : null
      const f = diskFailure({ phase: 'mid-render', estimate: diskRun?.estimate ?? null, check })
      fail(f.code, f.message, f.extra)
    }
    // A SIGTERM or SIGHUP from outside (serve cancelling this render, or a
    // newer export superseding it) is a stop, not the system killing a child:
    // Puppeteer SIGKILLs Chrome on it and ffmpeg gets it with the group, so the
    // child that died of it keeps the render_error line (PL83 review).
    if (isChildKilled(err) && !stopSignal()) {
      fail('child_killed', err.message, { child: err.child, signal: err.signal, phase: err.phase })
    }
    // A machine with no usable GPU, asked before the first frame (gpu-3d.js):
    // its sentence is written for the user.
    if (isNo3dGraphics(err)) {
      fail('no_3d_graphics', err.message, { reason: err.reason })
    }
    // A 3D overlay frame that did not draw, retried (three-frame.js): named,
    // never exported blank.
    if (isThreeFrameBlank(err)) {
      fail('three_frame_blank', err.message, { overlay: err.overlay, frame: err.frame, reason: err.reason })
    }
    // An overlay that threw while it drew, twice: its sentence is written for the user.
    if (isOverlayGone(err)) fail('overlay_gone', err.message)
    // 3D36: a path-traced chunk whose host found no renderer: its sentence is written for the user.
    if (err.code === 'cinematic_unavailable') fail('cinematic_unavailable', err.message)
    // Its host drew a picture without some of the scene's objects, twice: its sentence is written for the user.
    if (err.code === 'cinematic_objects_missing') fail('cinematic_objects_missing', err.message, { frame: err.frame, objects: err.objects })
    // A file deleted after validateProjectFiles ran: same code, same message.
    fail(err.code === 'missing_files' ? 'missing_files' : 'render_error', err.message)
  })
}

/** Validate `--export`. Returns the mode ('auto' when omitted); throws on an unknown value. */
function resolveExportMode(value) {
  const chosen = value ?? 'auto'
  if (!EXPORT_MODES.includes(chosen)) {
    throw new Error(`Unknown export mode ${JSON.stringify(chosen)} — expected one of ${EXPORT_MODES.join(', ')}`)
  }
  return chosen
}

/**
 * Validate `--sdr-curve` against the look registry. Returns null when omitted
 * (meaning "the master look"); throws listing the valid ids on an unknown one.
 * A silent fallback to the master look would be a color bug the user can only
 * find by eye, so this is a hard error.
 */
function resolveSdrCurve(value) {
  if (value == null) return null
  const ids = curveIds()
  if (!ids.includes(value)) {
    throw new Error(
      `Unknown sdr curve ${JSON.stringify(value)} — expected one of ${ids.join(', ')}. `
      + `Check montaj_assets/luts/looks.json.`)
  }
  return value
}

/**
 * Validate --estimate's `--resolution <W>x<H>` and `--fps <n>` (§213). Returns
 * null when neither is given, else `{ resolution?: [w, h], fps?: n }`; throws
 * on a malformed value. serve passes them only when well formed.
 */
function resolveEstimateOverrides({ resolution = null, fps = null, motionBlur = null } = {}) {
  if (resolution == null && fps == null && motionBlur == null) return null
  const overrides = {}
  if (resolution != null) {
    const m = /^(\d+)x(\d+)$/.exec(String(resolution))
    const [w, h] = m ? [Number(m[1]), Number(m[2])] : [0, 0]
    if (!(w > 0 && h > 0)) throw new Error(`--resolution must be <width>x<height> in pixels, got ${JSON.stringify(resolution)}`)
    overrides.resolution = [w, h]
  }
  if (fps != null) {
    const n = Number(fps)
    if (!(Number.isFinite(n) && n > 0)) throw new Error(`--fps must be a positive number, got ${JSON.stringify(fps)}`)
    overrides.fps = n
  }
  if (motionBlur != null) {
    // The setting's own rule (an integer from 0 to MOTION_BLUR_MAX, 0 or 1 off), named as the flag.
    const n = Number(motionBlur)
    try {
      overrides.motionBlur = resolveMotionBlur(String(motionBlur).trim() === '' ? NaN : n)
    } catch {
      throw new Error(`--motion-blur must be an integer from 0 to ${MOTION_BLUR_MAX} (0 or 1 is off), got ${JSON.stringify(motionBlur)}`)
    }
  }
  return overrides
}

/**
 * §737: `--estimate-rates <ms per 3D chunk>,<ms per 2D frame>`, the seeds `bake left` uses until a job of that kind has
 * finished. Exactly two positive finite numbers, else throws (the CLI says invalid_argument). Ignored by --estimate.
 */
function resolveEstimateRates(value) {
  const parts = String(value).split(',')
  const nums = parts.map((p) => (p.trim() === '' ? NaN : Number(p)))
  if (parts.length !== 2 || !nums.every((n) => Number.isFinite(n) && n > 0)) {
    throw new Error(`--estimate-rates must be <ms per 3D chunk>,<ms per 2D frame>, two positive numbers, got ${JSON.stringify(value)}`)
  }
  return { ms3dPerChunk: nums[0], ms2dPerFrame: nums[1] }
}

/**
 * `<name>.mp4` + '-sdr' → `<name>-sdr.mp4`, the compose.js `.replace(/(\.\w+)$/,…)`
 * idiom. Falls back to plain appending when the path has no extension (`--out
 * /tmp/clip`): the point of a sibling name is that it is a DIFFERENT file, and
 * a no-op replace would hand ffmpeg the same path to read and write.
 */
function siblingPath(path, suffix) {
  return /(\.\w+)$/.test(path)
    ? path.replace(/(\.\w+)$/, `${suffix}$1`)
    : `${path}${suffix}`
}

/**
 * Decide what this render emits and where each compose writes.
 *
 * @param {object} args
 * @param {string} args.exportMode          'auto' | 'sdr' | 'both'
 * @param {string} args.projectColorSpace   the project's working color space
 * @param {string} args.outputPath          the file the user asked for
 * @returns {{
 *   mode: string,              effective mode: 'auto' once an SDR project downgrades
 *   composePath: string|null,  where the project-colour-space compose writes, or
 *                              null when there is none (--export sdr on HDR)
 *   derivePath: string|null,   where the per-layer SDR pass writes, or null for none
 *   outputs: string[],         files this render emits, primary first
 *   notice: string|null,       one-line explanation of a downgraded request
 * }}
 */
function planExport({ exportMode, projectColorSpace, outputPath }) {
  // An SDR project's render already IS the SDR rendition, so there is no second
  // pass to run. Say so once, then behave exactly like auto rather than emitting
  // a pointless second identical file.
  if (exportMode === 'auto' || !isHdr(projectColorSpace)) {
    const notice = exportMode === 'auto' ? null
      : `--export ${exportMode}: this project is already SDR (${projectColorSpace}) — `
        + `its render is the SDR rendition; emitting one file`
    return {
      mode: 'auto',
      composePath: outputPath,
      derivePath: null,
      outputs: [outputPath],
      notice,
    }
  }

  if (exportMode === 'both') {
    const derivePath = siblingPath(outputPath, '-sdr')
    return {
      mode: 'both',
      composePath: outputPath,
      derivePath,
      outputs: [outputPath, derivePath],
      notice: null,
    }
  }

  // 'sdr' on an HDR project: the SDR pass composes the project per layer
  // straight into the user's name (PV42). Nothing needs an HDR master, so none
  // is composed: no scratch file, nothing to clean up.
  return {
    mode: 'sdr',
    composePath: null,
    derivePath: outputPath,
    outputs: [outputPath],
    notice: null,
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * Step 1 of a render, shared with --estimate (§213): read and validate the
 * project, resolve its paths and settings, and name where the render writes.
 * Reads only: no file is written or created. Any status renders: `status`
 * is a label (pending, draft, final), never a gate. `overrides` (`{ resolution, fps, motionBlur }`: --estimate's, or a render's
 * --fps and --motion-blur, §284) stand in for the project's settings, in
 * memory only.
 */
function loadRenderProject(projectPath, { out = null, overrides = null } = {}) {
  // 1. Validate + resolve paths
  const absProjectPath = resolve(projectPath)
  if (!existsSync(absProjectPath)) fail('file_not_found', `project.json not found: ${absProjectPath}`)

  const projectJson = JSON.parse(readFileSync(absProjectPath, 'utf8'))

  if (overrides) {
    projectJson.settings = {
      ...(projectJson.settings ?? {}),
      ...(overrides.resolution ? { resolution: overrides.resolution } : {}),
      ...(overrides.fps ? { fps: overrides.fps } : {}),
      ...(overrides.motionBlur ? { motionBlur: overrides.motionBlur } : {}),
      // 3D36: --cinematic-test takes the project as cinematic, at its quality, before the choice is saved.
      ...(overrides.look3d ? { look3d: overrides.look3d } : {}),
      ...(overrides.look3dQuality ? { look3dQuality: overrides.look3dQuality } : {}),
    }
  }

  const projectDir = dirname(absProjectPath)
  // §239: a scene item (an overlay whose src is `engine:scene3d`) becomes the plain overlay of the host's stage, before
  // anything resolves or checks paths.
  try {
    materializeScene3d(projectJson, projectDir)
  } catch (err) {
    if (err instanceof Scene3dError) fail(err.code, err.message)
    throw err
  }
  resolveProjectPaths(projectJson, projectDir)
  validateProjectFiles(projectJson)
  // The project as the user wrote it (paths resolved), for the per-layer SDR
  // pass (7b). Taken before anything below mutates projectJson: the repoint
  // right after this, collectAllItems' cache swaps and every src the HDR pass
  // rewrites all act on projectJson, never on this copy.
  // PL89d: before the pristine copy too, so the per-layer SDR pass seeks the same frames (anchorFullSourceCaches).
  anchorFullSourceCaches(projectJson)
  const pristineProject = cloneSharingSceneText(projectJson)
  // Before collectAllItems swaps in any cache: an SDR master an older montaj
  // built from an untagged source is sent back to its source, so the normalize
  // pass (3) rebuilds it. See repointStaleUntaggedMasters.
  repointStaleUntaggedMasters(projectJson)

  const settings = projectJson.settings || {}
  const fps    = settings.fps || 30
  // Validated here, before normalisation and bundling, so a bad value fails fast.
  const motionBlur = (() => { try { return resolveMotionBlur(settings.motionBlur) } catch (e) { fail('invalid_argument', e.message) } })()
  // Same reasoning as motionBlur above: a bad settings.loudness should fail
  // before any work starts, not surface as an opaque ffmpeg error deep
  // in the mix pass. loudnessFilter's own range/finiteness check is reused
  // here; the built filter string is discarded.
  try { loudnessFilter('[x]', settings.loudness) } catch (e) { fail('invalid_argument', e.message) }

  // See SHORT_EDGE_TARGET's module-level comment for why the overlay design
  // canvas is always 1080 on the short edge, independent of settings.resolution.
  const [renderWidth, renderHeight] = designCanvasFor(settings.resolution)

  // project.json always lives at the workspace root (written there by project/init.py),
  // so projectDir === workspaceDir. Render outputs go to workspace/<name>/render/.
  const workspaceDir = projectDir
  const renderDir    = join(workspaceDir, 'render')
  const segDir       = join(renderDir, 'segments')
  const outputPath   = out ? resolve(out) : join(renderDir, `${safeFilename(projectJson.name)}.mp4`)

  return {
    absProjectPath, projectJson, pristineProject, settings, fps, motionBlur,
    renderWidth, renderHeight, projectDir, workspaceDir, renderDir, segDir, outputPath,
  }
}

/**
 * §697: the export's static master gain, dB (mix-loudness.js
 * `exportMasterGain`), or null with no settings.loudness. Logged with what it
 * was measured on. Imported when needed: mix-loudness.js imports this module.
 */
async function measureMasterGain(absProjectPath, settings, speechSetPath, workDir) {
  if (settings.loudness === undefined || settings.loudness === null) return null
  const { exportMasterGain, readSpeechSet } = await import('./mix-loudness.js')
  log('measuring loudness...')
  const { gainDb, measurement: m } = await exportMasterGain(absProjectPath, { speechSet: readSpeechSet(speechSetPath), workDir })
  const sign = gainDb >= 0 ? '+' : ''
  const what = m.status === 'measured' ? `${m.basis} at ${m.inputI} LUFS`
    : m.status === 'failed' ? `measurement failed (${m.message})` : `${m.basis ?? 'mix'} ${m.status}`
  log(`loudness: ${what}, target ${settings.loudness} LUFS, master gain ${sign}${gainDb.toFixed(2)} dB`)
  return gainDb
}

async function main(projectPath, { out, workers, clean, exportMode = 'auto', sdrCurve = null, overrides = null, speechSetPath = null, estimateRates = null }) {
  // §284: `overrides` (--fps, --motion-blur) stand in for the project's own
  // settings for this render only, in memory; project.json is never written
  // with them (its colorSpace write-back below re-reads the file).
  const {
    absProjectPath, projectJson, pristineProject, settings, fps, motionBlur,
    renderWidth, renderHeight, projectDir, workspaceDir, renderDir, segDir, outputPath,
  } = loadRenderProject(projectPath, { out, overrides })

  // §698: a render is a batch job beside the app: low priority, which its Chrome and ffmpeg children inherit. Fails open.
  const prio = lowerPriority({ log })
  if (prio.applied) log(`render: priority lowered (nice ${prio.level}); MONTAJ_RENDER_NICE=0 keeps it normal`)

  // Concurrent-render guard. The segment wipe below is destructive — if a second
  // render starts while the first is still encoding, the wipe deletes the first
  // render's in-progress segment files, producing corrupt output (e.g. two
  // ffmpeg processes both writing to seg-NNNN.mp4 leave AAC packet payloads as
  // zeros where one process's faststart-reopen seek crosses the other's writes).
  //
  // Acquisition uses openSync('wx') — O_CREAT | O_EXCL — which is atomic at the
  // OS level. A check-then-write sequence is NOT enough: two processes that
  // start at nearly the same instant can both observe "no lock present," both
  // write their PID, and both proceed. EXCL makes the create-or-fail single-step.
  //
  // Stale-lock reclamation: if EEXIST and the recorded PID is dead, we delete
  // the lockfile and retry once. If the retry also EEXISTs, another process
  // beat us to reclaiming it — bail out.
  mkdirSync(renderDir, { recursive: true })
  const lockPath = join(renderDir, '.render.lock')
  function tryAcquireLock() {
    try {
      const fd = openSync(lockPath, 'wx')
      writeSync(fd, String(process.pid))
      closeSync(fd)
      return true
    } catch (e) {
      if (e.code === 'EEXIST') return false
      throw e
    }
  }
  if (!tryAcquireLock()) {
    let ownerPid = 0
    try { ownerPid = parseInt(readFileSync(lockPath, 'utf8').trim(), 10) } catch {}
    let alive = false
    if (ownerPid > 0) {
      try { process.kill(ownerPid, 0); alive = true } catch {}
    }
    if (alive) {
      fail('concurrent_render', `another render is in progress (pid ${ownerPid}). Wait for it to finish, or remove ${lockPath} if it's dead.`)
    }
    rmSync(lockPath, { force: true })
    if (!tryAcquireLock()) {
      fail('concurrent_render', `another render claimed the stale lock`)
    }
  }
  process.on('exit', () => { try { rmSync(lockPath, { force: true }) } catch {} })

  // Always wipe segments from previous runs — stale files cause FFV1 decode errors in compose.
  rmSync(segDir, { recursive: true, force: true })
  mkdirSync(segDir, { recursive: true })

  // 2. Collect segments and items
  const segmentSpecs = collectPuppeteerSegments(projectJson, fps, renderWidth, renderHeight, segDir)
  // 3D36: each cinematic spec gets its host's cache key now, before any chunk is planned (no host fails here).
  logExposureNotes(await linkHostExposures(segmentSpecs, exposureItemId))
  try { await stampCinematic(segmentSpecs) } catch (e) { fail(e.code || 'render_error', e.message) }
  let { imageItems, videoItems } = collectAllItems(projectJson)
  const background = backgroundClips(projectJson, projectDir, segDir)

  // Every http(s) URL an overlay's props name, fetched once, now, by Node: the
  // pages are served from this cache and reach nothing themselves (PV54,
  // page-guard.js). A failure is logged here and fails the render only if a
  // page asks for that URL (props also hold URLs shown only as text).
  await prefetchPropsUrls(segmentSpecs.flatMap(spec => namedPropsUrls(spec.props)))

  // Puppeteer overlay capture scale — derived from settings.resolution alone
  // (not the eventual actualWidth/actualHeight below, which for a project with
  // no settings.resolution isn't resolved until AFTER normalize/remove_bg have
  // run — see captureScaleFor's doc comment for why an early probe of the
  // pre-normalize src would be unsafe for rotated footage). Computed once here
  // and stamped onto every segment spec so renderAllSegments' `{ ...seg, ... }`
  // job spread (renderer.js) carries it through to each Puppeteer capture.
  const captureScale = captureScaleFor(settings.resolution)
  for (const spec of segmentSpecs) spec.captureScale = captureScale

  // colorTransfer and hasAudio, once per unique source (see stampSourceProbes).
  const transferCache = new Map()
  stampSourceProbes(videoItems, transferCache)
  stampCutoutMatrices(videoItems, transferCache)

  // Project working color space — drives normalize CLI flag, segment encoder
  // codec/pix_fmt, and per-item conversion filter. See resolveProjectColorSpace.
  // A smart-detected key is persisted back to project.json so subsequent
  // renders skip the detection step.
  const { colorSpace: projectColorSpace, detectedFrom, downgraded } = resolvePictureColorSpace(projectJson, settings, videoItems)
  if (downgraded) {
    log(`rendering in SDR: ${settings.colorSpace} is only the project default and no video on screen is HDR`)
    ;({ imageItems, videoItems } = sdrClipsAsTheyCame(projectJson, transferCache))
  }
  if (detectedFrom != null) {
    log(`colorSpace not set — smart-detected ${projectColorSpace} from ${detectedFrom} clip(s); writing back to project.json`)
    // Re-reads the raw JSON itself (projectJson in memory has absolute srcs) and
    // writes atomically; see persist-colour-space.js.
    persistColorSpace(absProjectPath, projectColorSpace, { log })
  }

  // 2b. Export plan — what this render emits, and where compose writes. Resolved
  //     as soon as the working color space is known so a downgraded request
  //     ("--export sdr on an already-SDR project") is reported before the
  //     expensive work rather than after it.
  const exportPlan = planExport({ exportMode, projectColorSpace, outputPath })
  if (exportPlan.notice) log(exportPlan.notice)

  // 2c. Disk (§128, §213). Before anything heavy is written: each worker's
  //     Chrome profile and each segment's bundle go to TMPDIR (frames stream
  //     into ffmpeg and are never written); the overlay chunks, the masters
  //     normalize will build, the video segments and the export go to the
  //     project's disk (planDisk, disk-space.js). Refused only when the render
  //     certainly will not fit (the lower bound); a render that runs out later
  //     fails the same way. The same plan --estimate prints. It also decides
  //     whether the overlays are captured in time slices (§434, planDisk).
  let slicing
  {
    const disk = planDisk({
      projectJson, pristineProject, settings, workers, motionBlur, segmentSpecs, videoItems, imageItems, captureScale,
      renderWidth, renderHeight, projectColorSpace, exportPlan, workspaceDir, segDir, renderDir, background,
    })
    diskRun = { tmpDir: tmpdir(), projectDir: renderDir, estimate: disk.estimate, scratch: disk.scratch }
    const at = { tmpDir: diskRun.tmpDir, projectDir: diskRun.projectDir, reclaimBytes: disk.reclaimBytes }
    const check = checkDiskSpace({ ...at, estimate: disk.estimate.lower })
    if (check?.short) {
      // Refused on the lower bound; the sentence asks for the expected need.
      const f = diskFailure({ phase: 'preflight', estimate: disk.estimate, check: checkDiskSpace({ ...at, estimate: disk.estimate.expected }) })
      fail(f.code, f.message, f.extra)
    }
    slicing = disk.slicing
    if (slicing.refused) {
      // Even the smallest slice does not fit beside what the render keeps on disk.
      const f = diskFailure({
        phase: 'preflight', estimate: disk.estimate,
        check: { volumes: [{ path: renderDir, needBytes: slicing.needBytes, freeBytes: slicing.freeBytes }] },
      })
      log(`slicing: even the smallest slice does not fit (needs ${Math.round(slicing.needBytes / 1e6)} MB, free ${Math.round(slicing.freeBytes / 1e6)} MB)`)
      fail(f.code, f.message, { ...f.extra, reason: 'even the smallest slice does not fit' })
    }
    renderSlicing = { slices: slicing.sliced ? slicing.slices : 1, sliceBudgetMB: Math.round(slicing.budgetBytes / 1e6) }
  }

  // 2d. The master gain (§697): ONE static gain for the whole program,
  //     `settings.loudness - I`, I measured on the speech (serve's --speech-set)
  //     or, with none, on the whole mix, by the function the editor preview's
  //     level comes from (mix-loudness.js), on the project file this render was
  //     handed. Both composes below level by it. A failed or silent measurement
  //     is 0 dB, never a failed render.
  const masterGainDb = await measureMasterGain(absProjectPath, settings, speechSetPath, renderDir)

  // 3 to 4b. Conform every video item to the project's own colour space: the
  //     HDR pass, exactly what it always was. Skipped under --export sdr on
  //     an HDR project, which composes no HDR master; the SDR pass (7b) prepares
  //     its own items instead.
  if (exportPlan.composePath) {
    await prepareVideoItems(videoItems, () => projectColorSpace, { settings, workspaceDir, transferCache, background })
  }

  // 5. Bundle + render all overlay and caption segments
  // PHASE MARKERS: serve's `_render_phase_for` (serve/routes/projects.py) maps
  // "with Puppeteer" + "bundling segment" → rendering, and the engine's
  // `rendering <label> (N frames)...` line for the captions job (label `captions`
  // or `captions chunk i/n`) → captions. Every segment is bundled before any
  // renders, so a bundling line never means captions. Keep these substrings in
  // sync if you reword these log lines.
  log(`rendering ${segmentSpecs.length} segment(s) with Puppeteer...`)

  const workDirs = []
  if (diskRun) diskRun.workDirs = workDirs

  for (let i = 0; i < segmentSpecs.length; i++) {
    const spec = segmentSpecs[i]
    // §284: an opaque capture for an SDR master is a JPEG (captureOptionsFor,
    // renderer.js). An HDR project's captures also make its HDR master, so
    // they stay PNG, and so does its SDR rendition, which composites them.
    spec.sdrMaster = !isHdr(projectColorSpace)
    log(`bundling segment ${i + 1}/${segmentSpecs.length} (${spec.id})...`)
    workDirs.push(await bundleSegmentSpec(spec, { fps, width: renderWidth, height: renderHeight, projectDir }))
  }

  // §737: the project's 3D chunks from earlier exports, keyed on their inputs
  // (segment-cache.js): a chunk whose inputs are unchanged is not rendered
  // again, and every 3D chunk this export encodes is kept for the next one.
  // A chunk is kept only while the disk still has room for the rest of the render's own writes (minFreeBytes).
  const segmentCache = openSegmentCache({
    dir: join(renderDir, SEGMENT_CACHE_DIR), context: { colorSpace: projectColorSpace }, log,
    minFreeBytes: diskRun?.estimate?.expected?.projectBytes ?? 0,
  })
  segmentCacheRun = segmentCache
  // The swap baseline is the render's, read once before any capture: a sliced render captures once per slice, and
  // swap growth across all of them counts against the second 3D lane (renderer.js).
  const swapUsedAtStart = readMemoryPressure().swapUsedBytes

  // §434: a render whose captures would not fit the slice budget captures and
  // encodes in time slices (renderInSlices). Every other render takes the
  // path below, unchanged.
  if (slicing.sliced) {
    await renderInSlices({
      projectJson, pristineProject, settings, fps, workers, motionBlur, segmentSpecs, imageItems, videoItems,
      renderWidth, renderHeight, captureScale, projectColorSpace, exportPlan, workspaceDir, segDir, sdrCurve, slicing,
      masterGainDb, segmentCache, swapUsedAtStart, estimateRates, background,
    })
  } else {
    log(slicingLine(slicing))
    // §737: every 3D chunk's key, before any chunk runs (segment-cache.js begin).
    segmentCache.begin(chunkJobs(segmentSpecs, { workers, motionBlur }).jobs)
    // A capture is the same for every colour space: the page draws the overlay
    // as authored, and an HDR compose maps the whole capture into the project's
    // space (encode-segment.js, hdr-graphics.js). So one capture serves the HDR
    // master and the SDR rendition alike. A saved `settings.imageTone` (the
    // removed per-image tone) is ignored.
    const renderedSegments = await renderAllSegments(segmentSpecs, { workers, motionBlur, segmentCache, swapUsedAtStart, ...(estimateRates ? { estimateRates } : {}) })

    // Attach positioning offsets back onto rendered segments so compose.js can apply
    // x/y coordinates. Overlay size is derived from the output canvas at compose
    // time (see encode-segment.js), so no scale factor is stamped here. The
    // fields, and why each must ride on THIS object, are overlayDescriptor's
    // (slice-run.js), which the sliced path uses too.
    for (const rSeg of renderedSegments) {
      const spec = segmentSpecs.find(s => s.id === rSeg.id)
      if (spec) overlayDescriptor(spec, rSeg)
    }

    // 6. Output size: see outputSize. Overlays are composited by scaling the
    // 1080-design canvas to the actual output dimensions at compose time (see
    // buildOverlayFilterParts in encode-segment.js). No per-segment scale factor is
    // stamped here; the compositor derives the size from the output canvas
    // directly, so overlays fit any resolution (4K up, sub-1080 down, non-integer
    // multiples) instead of being cropped onto smaller canvases.
    let outputDims = null

    // 7. Compose final MP4 at the project's colour space (every mode but --export
    //    sdr on an HDR project).
    if (exportPlan.composePath) {
      outputDims = outputSize(settings, videoItems, renderWidth, renderHeight)
      // PHASE MARKER: "composing final video" → encoding in serve's _render_phase_for.
      log('composing final video...')
      await compose({
        projectJson,
        puppeteerSegments: renderedSegments,
        imageItems,
        videoItems,
        outputPath: exportPlan.composePath,
        videoWidth:  outputDims[0],
        videoHeight: outputDims[1],
        colorSpace:  projectColorSpace,
        sdrCurve,
        masterGainDb,
      })
    }

    // 7b. The SDR rendition of an HDR project (--export sdr|both), composed per
    //     layer (PV42): a second compose at sdr_bt709 in which each video layer is
    //     brought to SDR on its own. HDR-origin clips are graded once, in the
    //     segment encoder; SDR-origin clips come from their SDR original,
    //     ungraded; overlays and images composite as authored. The HDR master is
    //     neither read nor touched. For `both` it runs after the HDR compose,
    //     never beside it (Sam, PV42 Q3). auto skips this block entirely.
    if (exportPlan.derivePath) {
      // PHASE MARKER: "deriving SDR rendition" → `sdr_derive` in serve's
      // _render_phase_for (serve/routes/projects.py); the editor's render stepper
      // keys off that phase name, and serve keeps it once reached, through this
      // pass's own compose lines. Keep this substring in sync if you reword.
      log(`deriving SDR rendition → ${basename(exportPlan.derivePath)} (per layer)...`)
      const sdr = await prepareSdrPass(pristineProject, { projectColorSpace, workspaceDir, background })
      // One size for both files: the HDR pass's, when there is one.
      const [sdrWidth, sdrHeight] = outputDims ?? outputSize(settings, sdr.videoItems, renderWidth, renderHeight)
      // The overlay captures the SDR pass composites are the ones above, as they
      // are: a capture holds the overlay as authored (see renderAllSegments
      // above). Before the HDR <img> interceptor was removed, a capture whose
      // image it had converted was taken again at sdr_bt709 here (PV42 T7).
      // compose embeds this file's poster itself, as SDR: no LUT on the extract.
      await compose({
        projectJson: sdr.project,
        puppeteerSegments: renderedSegments,
        imageItems:  sdr.imageItems,
        videoItems:  sdr.videoItems,
        outputPath:  exportPlan.derivePath,
        videoWidth:  sdrWidth,
        videoHeight: sdrHeight,
        colorSpace:  'sdr_bt709',
        sdrCurve,
        masterGainDb,
      })
    }
  }

  // §737: the export is done; the cache keeps what it reused and wrote.
  segmentCache.end()

  // 8. Cleanup temp bundles (always); intermediate segments only if --clean
  for (const dir of workDirs) cleanupBundle(dir)

  if (clean) {
    rmSync(segDir, { recursive: true, force: true })
    log('intermediate files cleaned')
  }

  // Read by serve (projects.py _note_unconverted). Their colours are right all
  // the same: the segment encoder converts a clip that comes as it is.
  if (unconverted.size) log(`exported unconverted: ${JSON.stringify([...unconverted])}`)

  // Step output convention: final path on stdout. --export both emits two files;
  // the master keeps line 1 so every single-path reader (montaj render, Hub,
  // serve's job.result) still sees the same thing it always has, and the SDR
  // sibling follows on line 2.
  process.stdout.write(exportPlan.outputs.join('\n') + '\n')
}

/**
 * Steps 5 to 7b of a render cut in time slices (§434): the same composes as
 * the unsliced path, planned before any capture, then each slice captured,
 * encoded into every compose's segments and deleted (slice-run.js runSlices),
 * then each compose finished. Peak capture disk is one slice.
 *
 * The descriptors compose plans with are built from the specs (whole spans, no
 * webmPath); each slice's encode sees a copy pointing at its slice file. The
 * SDR pass (7b) is prepared before the loop, since its groups encode slice by
 * slice too. Slice edges sit on compose group boundaries, and for --export
 * both only on boundaries the two composes share.
 *
 * Phase markers: none inside the loop. "composing final video..." comes once,
 * before the main compose finishes, and "deriving SDR rendition" once, before
 * the SDR one finishes.
 */
async function renderInSlices({
  projectJson, pristineProject, settings, fps, workers, motionBlur, segmentSpecs, imageItems, videoItems,
  renderWidth, renderHeight, captureScale, projectColorSpace, exportPlan, workspaceDir, segDir, sdrCurve, slicing,
  masterGainDb = null, segmentCache = null, swapUsedAtStart = null, estimateRates = null, background = null,
}) {
  const descriptors = plannedDescriptors(segmentSpecs)
  const passes = []
  let outputDims = null
  if (exportPlan.composePath) {
    outputDims = outputSize(settings, videoItems, renderWidth, renderHeight)
    passes.push({
      kind: 'main',
      plan: await planCompose({
        projectJson, puppeteerSegments: descriptors, imageItems, videoItems,
        outputPath: exportPlan.composePath, videoWidth: outputDims[0], videoHeight: outputDims[1],
        colorSpace: projectColorSpace, sdrCurve, masterGainDb,
      }),
    })
  }
  if (exportPlan.derivePath) {
    const sdr = await prepareSdrPass(pristineProject, { projectColorSpace, workspaceDir, background })
    const [sdrWidth, sdrHeight] = outputDims ?? outputSize(settings, sdr.videoItems, renderWidth, renderHeight)
    passes.push({
      kind: 'sdr',
      plan: await planCompose({
        projectJson: sdr.project, puppeteerSegments: descriptors, imageItems: sdr.imageItems, videoItems: sdr.videoItems,
        outputPath: exportPlan.derivePath, videoWidth: sdrWidth, videoHeight: sdrHeight,
        colorSpace: 'sdr_bt709', sdrCurve, masterGainDb,
      }),
    })
  }
  // An empty plan writes nothing, as compose() does for it.
  const live = passes.filter((p) => !p.plan.empty)
  if (live.length === 0) return

  const plans = live.map((p) => p.plan)
  const overlays = descriptors.map((d) => ({ ...d, sparse: d.isCaption === true }))
  const slicePlan = planSlices({
    groups: plans[0].groups, overlays, fps, px: renderWidth * renderHeight * captureScale * captureScale,
    budgetBytes: slicing.budgetBytes, extraEdges: plans.length > 1 ? commonEdges(plans) : undefined,
  })
  renderSlicing = { slices: slicePlan.slices.length, sliceBudgetMB: Math.round(slicePlan.budgetBytes / 1e6) }
  log(slicingLine({ ...slicing, sliced: true, slices: slicePlan.slices.length, peakBytes: slicePlan.peakBytes }))

  // §737: every slice's 3D chunks are keyed before the first slice captures, so the
  // cache keeps exactly this export's chunks, and a slice's window is in its keys.
  segmentCache?.begin(slicePlan.slices.flatMap((slice) => chunkJobs(sliceSpecs(segmentSpecs, slice, fps, segDir), { workers, motionBlur }).jobs))
  for (const plan of plans) startCompose(plan)
  await runSlices({
    plans, slices: slicePlan.slices, specs: segmentSpecs, segDir, fps,
    capture: renderAllSegments,
    encode: encodeComposeGroups,
    finish: (plan, encoded, i) => {
      // PHASE MARKERS, as in the unsliced path: "composing final video" →
      // encoding, "deriving SDR rendition" → sdr_derive (serve's _render_phase_for).
      if (live[i].kind === 'main') log('composing final video...')
      else log(`deriving SDR rendition → ${basename(exportPlan.derivePath)} (per layer)...`)
      return finishCompose(plan, encoded)
    },
    keep: !!process.env.MONTAJ_KEEP_SEGMENTS,
    log,
    captureConfig: { workers, motionBlur, swapUsedAtStart, ...(segmentCache ? { segmentCache } : {}), ...(estimateRates ? { estimateRates } : {}) },
    bakeTotal, chunkJobs,
    createBakeProgress: ({ total }) => createBakeProgress({ total, log }),
  })
}

/**
 * What the render deletes before writing its own (`scratch`, never the segment cache) and the bytes that frees
 * (`reclaimBytes`). The cache's bytes count as reclaimable too: its stale entries are deleted at begin(), and its reused
 * ones stand in for chunk writes the estimate counts, so they must not shrink the room a slice plan sees.
 */
export function diskReclaim({ segDir, renderDir, outputs, bytesOf = dirBytes }) {
  const scratch = [segDir, ...outputs.map(p => `${p}.segments`)]
  const reclaimBytes = scratch.reduce((n, dir) => n + bytesOf(dir), 0) + bytesOf(join(renderDir, SEGMENT_CACHE_DIR))
  return { scratch, reclaimBytes }
}

/**
 * The project's working colour space:
 *   1. settings.colorSpace present → validated strictly (a hand-edited bad
 *      value fails loudly rather than silently coercing).
 *   2. Missing → smart-detected from the probed transfers (modal-wins, mirrors
 *      init.py). This handles legacy projects predating the colorSpace field:
 *      without it they'd default to SDR and trigger normalize on every
 *      iPhone-HLG clip. `detectedFrom` is then the number of clips read, and
 *      main() persists the key; --estimate does not.
 *   3. No video items at all (canvas project) → default SDR.
 */
function resolveProjectColorSpace(settings, videoItems) {
  if (settings.colorSpace != null) return { colorSpace: requireValidKey(settings.colorSpace), detectedFrom: null }
  if (videoItems.length > 0) {
    const detectedKeys = videoItems
      .filter(it => !(it.remove_bg && it.nobg_src && it.src === it.nobg_src))
      .map(it => detectFromTransfer(it.colorTransfer))
    return { colorSpace: smartDetect(detectedKeys), detectedFrom: detectedKeys.length }
  }
  return { colorSpace: DEFAULT_COLOR_SPACE, detectedFrom: null }
}

/**
 * Whether an image or a video fills the whole frame with no transparency (a
 * black card, a full-frame still): it hides the video below it. Read from the
 * file, never the extension. Any probe failure is false (not a cover).
 * A composited item (§616: a mask, a blend mode, an opacity below 1 at any
 * moment) is never one: the picture below shows through or is blended.
 */
function fillsFrameOpaquely(item, resolution) {
  if (!isPlainComposite(item)) return false
  const src = item.src
  if (typeof src !== 'string' || !existsSync(src)) return false
  const geo = probeVideoGeometry(src)
  if (!geo || geo.alpha) return false
  const [w, h] = Array.isArray(resolution) && resolution.length === 2 ? resolution : [1080, 1920]
  // Fit "contain" leaves bars unless the aspect ratio matches (within 1%).
  return Math.abs(geo.width / geo.height - w / h) / (w / h) < 0.01
}

/**
 * The colour space this render's picture needs (§378): the stored one, unless it
 * was picked automatically and no video that is actually on screen is HDR (an
 * HDR clip used only for its voice, covered by a 3D scene, outside the export).
 * The stored value is only the starting point. `videoItems` are collectAllItems'
 * stamped items; visibility is read from the enabled tracks.
 *
 * Absent colorSpace (legacy): smart-detected from the visible items alone.
 * Returns what resolveProjectColorSpace does, plus { hdrVisible, downgraded }.
 */
function resolvePictureColorSpace(projectJson, settings, videoItems) {
  const visibleRaw = visibleVideoItems(enabledTrackItems(projectJson).map((items) => items ?? []), {
    end: getTotalDurationSeconds(projectJson),
    coversPicture: (item) => fillsFrameOpaquely(item, settings.resolution),
  })
  // HDR by ORIGIN, from the item's own source file: a clip decoded from an HDR cache of an SDR
  // original is SDR, an SDR-looking conversion of an HDR original is not (sdr-layer.js originOf).
  // A file that cannot be read is unknown, never SDR: nothing is downgraded on a guess.
  const originHdr = new Map()
  const isHdrItem = (raw) => {
    if (!originHdr.has(raw.src)) {
      let hdr = true
      try { hdr = isHdr(originOf(raw.src).colorSpace) } catch { hdr = true }
      originHdr.set(raw.src, hdr)
    }
    return originHdr.get(raw.src)
  }
  // A legacy project with no stored colour space is read from what is on screen alone.
  let base
  if (settings.colorSpace != null) {
    base = resolveProjectColorSpace(settings, videoItems)
  } else {
    const keyOf = (it) => `${it.id ?? ''}|${it.src}|${it.start ?? ''}`
    const stamped = new Map(videoItems.map((it) => [keyOf(it), it]))
    const shown = visibleRaw.map((it) => stamped.get(keyOf(it))).filter(Boolean)
    base = resolveProjectColorSpace(settings, shown.length === visibleRaw.length ? shown : videoItems)
  }
  const eff = effectiveColorSpace({
    stored: base.colorSpace,
    source: settings.colorSpaceSource ?? null,
    visible: visibleRaw,
    isHdrItem,
    isHdrKey: isHdr,
  })
  return { ...base, colorSpace: eff.colorSpace, hdrVisible: eff.hdrVisible, downgraded: eff.downgraded }
}

/**
 * render.js --estimate (§213): main() as far as its disk check (2c), writing
 * nothing. No lock, no wipe of render/segments, no URL prefetch, no
 * project.json write-back, no normalize, bundle, browser or compose: the
 * project is read and its sources probed. Returns `{ estimate, volumes, memory }`,
 * volumes being checkDiskSpace against the EXPECTED need (one entry when TMPDIR
 * and the project share a disk), or [] when a disk cannot be read. Paths are
 * absolute, as in the insufficient_disk line. `memory` is the worker plan
 * (estimateMemory), null for a render that captures no overlays. `slicing`
 * (§434) is `{ sliced, slices, budgetMB, peakBytes }`: whether the overlays
 * would be captured in time slices, how many, the budget, and the peak
 * slice's captures (the whole capture when unsliced).
 *
 * Mirrors main() step for step; a change to what main() writes before or at
 * its peak belongs in planDisk, which both run.
 */
async function estimateMain(projectPath, { out = null, workers = null, exportMode = 'auto', overrides = null } = {}) {
  const {
    projectJson, pristineProject, settings, fps, motionBlur,
    renderWidth, renderHeight, projectDir, workspaceDir, renderDir, segDir, outputPath,
  } = loadRenderProject(projectPath, { out, overrides })

  let estimate, reclaimBytes, memory = null
  // §434: whether the render would capture in time slices, and at what budget.
  let slicing = { sliced: false, slices: 1, budgetMB: Math.round((parseSliceBudget(process.env.MONTAJ_SLICE_BUDGET_MB) ?? SLICE_BUDGET_BYTES) / 1e6), peakBytes: 0 }
  // §378: what the picture needs, for the export window's Format row. null: not worked out.
  let pictureColor = null
  const segmentSpecs = collectPuppeteerSegments(projectJson, fps, renderWidth, renderHeight, segDir)
  let { imageItems, videoItems } = collectAllItems(projectJson)
  const captureScale = captureScaleFor(settings.resolution)
  // As main() does: planChunks' memory plan prices a 2D worker by its capture (memory.js captureWorkerBytes).
  for (const spec of segmentSpecs) spec.captureScale = captureScale
  const transferCache = new Map()
  stampSourceProbes(videoItems, transferCache)
  const picture = resolvePictureColorSpace(projectJson, settings, videoItems)
  const { colorSpace: projectColorSpace } = picture
  if (picture.downgraded) ({ imageItems, videoItems } = sdrClipsAsTheyCame(projectJson, transferCache))
  pictureColor = { colorSpace: picture.colorSpace, hdrVisible: picture.hdrVisible }
  const exportPlan = planExport({ exportMode, projectColorSpace, outputPath })
  const disk = planDisk({
    projectJson, pristineProject, settings, workers, motionBlur, segmentSpecs, videoItems, imageItems, captureScale,
    renderWidth, renderHeight, projectColorSpace, exportPlan, workspaceDir, segDir, renderDir,
    background: backgroundClips(projectJson, projectDir, segDir),
  })
  estimate = disk.estimate
  reclaimBytes = disk.reclaimBytes
  memory = estimateMemory(disk.plan.memory)
  slicing = {
    sliced: disk.slicing.sliced, slices: disk.slicing.slices,
    budgetMB: Math.round(disk.slicing.budgetBytes / 1e6), peakBytes: Math.round(disk.slicing.peakBytes),
  }

  const check = checkDiskSpace({ tmpDir: tmpdir(), projectDir: renderDir, estimate: estimate.expected, reclaimBytes })
  return { estimate, volumes: check?.volumes ?? [], memory, ...(pictureColor ?? {}), slicing }
}

/**
 * 3D36: what the 2-frame test renders. The cinematic specs' frames (their windows), how many shots, the longest one,
 * and its first and middle frame (spec-relative, as frameFrom/frameTo are).
 */
export function planCinematicTest(specs) {
  const cine = specs.filter((s) => s.cinematic === true)
  const len = (s) => Math.max(0, (s.frameTo ?? s.frameCount) - (s.frameFrom ?? 0))
  if (!cine.length) return { frames: 0, shots: 0, spec: null, testFrames: [] }
  const spec = cine.reduce((a, b) => (len(b) > len(a) ? b : a))
  const from = spec.frameFrom ?? 0
  return {
    frames: cine.reduce((n, s) => n + len(s), 0),
    shots: cine.length,
    spec,
    testFrames: [...new Set([from, from + Math.floor(len(spec) / 2)])],
  }
}

/**
 * §777: how a Cinematic render's peak memory sits against this computer, in three bands (protections fail open: a band
 * stops an export only where it would crash or crawl). The renderer's peak moves by about 2 GB between identical runs
 * of one scene (the CPU denoiser and the path state; P6: 11.0 to 13.4 GiB), so the lines leave room for it.
 *   fits     peak at most `fit` of the memory, and the GPU part within the GPU's limit: nothing to say.
 *   slow     peak between `fit` and `slow` of the memory: macOS swaps and the export takes longer. Export stays on.
 *   too_big  peak past `slow` of the memory, or the GPU part past the GPU's limit (that one cannot swap). Export off.
 * 0.9 and 1.2 of 16 GB are 14.4 and 19.2 GB.
 */
export const CINEMATIC_MEMORY_BANDS = Object.freeze({ fit: 0.9, slow: 1.2 })

/**
 * The test's memory verdict from the frames it timed (`[{ peakBytes, gpuBytes?, gpuLimitBytes? }]`) against the
 * computer's memory (`totalBytes`): { verdict: 'fits' | 'slow' | 'too_big', peakBytes, totalBytes, gpuBytes?,
 * gpuLimitBytes? }, or null when the renderer reported no peak (an older one: no verdict, nothing shown).
 */
export function cinematicMemory(timed, totalBytes = totalmem()) {
  const most = (k) => { const v = timed.map((t) => t[k]).filter((x) => Number.isFinite(x) && x > 0); return v.length ? Math.max(...v) : null }
  const peakBytes = most('peakBytes')
  if (peakBytes === null || !(totalBytes > 0)) return null
  const gpuBytes = most('gpuBytes'), gpuLimitBytes = most('gpuLimitBytes')
  const gpuOver = gpuBytes !== null && gpuLimitBytes !== null && gpuBytes > gpuLimitBytes
  const { fit, slow } = CINEMATIC_MEMORY_BANDS
  const verdict = gpuOver || peakBytes > totalBytes * slow ? 'too_big' : peakBytes > totalBytes * fit ? 'slow' : 'fits'
  return { verdict, peakBytes, totalBytes, ...(gpuBytes !== null ? { gpuBytes } : {}), ...(gpuLimitBytes !== null ? { gpuLimitBytes } : {}) }
}

/** 3D36: the test's answer from the frames it timed (`[{ frame, ms }]`): the cinematic frames times their mean. */
export function cinematicEstimate({ frames, shots }, timed) {
  if (!frames) return { frames: 0, shots: 0, secondsPerFrame: null, seconds: 0, lowerSeconds: 0, upperSeconds: 0, testFrames: [] }
  const ms = timed.map((t) => t.ms).filter((x) => Number.isFinite(x) && x > 0)
  if (!ms.length) throw new Error('the 2-frame test timed no frame (the host reported no render times)')
  const mean = ms.reduce((a, b) => a + b, 0) / ms.length
  return {
    frames, shots,
    secondsPerFrame: Math.round(mean) / 1000,
    seconds: Math.round((frames * mean) / 1000),
    lowerSeconds: Math.round((frames * Math.min(...ms)) / 1000),
    upperSeconds: Math.round((frames * Math.max(...ms)) / 1000),
    testFrames: timed.map((t) => ({ frame: t.frame, ms: t.ms })),
  }
}

/** §845: the file in a project's render folder that keeps the 2-frame test's timed frames by estimate key, newest first. */
export const CINEMATIC_ESTIMATES_FILE = 'cinematic-estimates.json'
const CINEMATIC_ESTIMATES_KEPT = 16

/**
 * §845: the key the 2-frame test's frames are remembered under: the tested shot's host key (scene3d-host.js
 * estimateKeysOf; none remembers nothing) and the export's size, capture scale, rate and motion blur. Never a frame
 * window: a changed range is the same frames' cost times a new count. Nor another shot: an edit there changes neither
 * these frames nor their time, and the frames of all shots are counted anew at every test.
 */
export function cinematicEstimateKey(hostKey, { width, height, captureScale, fps, motionBlur = null }) {
  if (typeof hostKey !== 'string' || !hostKey) return null
  return createHash('sha256')
    .update(JSON.stringify({ v: 1, shots: [hostKey], width, height, captureScale, fps, motionBlur }))
    .digest('hex').slice(0, 32)
}

/** That key for a test's plan (planCinematicTest), taken before the shot's capture scale is set. */
async function testedShotKey(plan, look) {
  return cinematicEstimateKey((await estimateKeysOf([plan.spec]))?.[0], look)
}

/** §845: the frames remembered under `key` (`[{ frame, ms, peakBytes?, ... }]`, as the test timed them), or null. */
export function rememberedEstimate(file, key) {
  if (!key) return null
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'))
    const timed = j && j.v === 1 && j.entries && j.entries[key] && j.entries[key].timed
    return Array.isArray(timed) && timed.some((t) => Number.isFinite(t?.ms) && t.ms > 0) ? timed : null
  } catch { return null }
}

/** §845: remembers the frames the test timed under `key`, keeping the newest CINEMATIC_ESTIMATES_KEPT. Never throws. */
export function rememberEstimate(file, key, timed, now = Date.now()) {
  if (!key || !Array.isArray(timed) || !timed.length) return
  let entries = {}
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'))
    if (j && j.v === 1 && j.entries && typeof j.entries === 'object') entries = j.entries
  } catch { /* none yet, or unreadable: start again */ }
  entries[key] = { timed, at: now }
  const kept = Object.entries(entries).sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0)).slice(0, CINEMATIC_ESTIMATES_KEPT)
  const part = `${file}.part-${process.pid}`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(part, JSON.stringify({ v: 1, entries: Object.fromEntries(kept) }))
    renameSync(part, file)
  } catch (err) {
    try { rmSync(part, { force: true }) } catch {}
    log(`cinematic test: could not remember the estimate (${err.message})`)
  }
}

/**
 * 3D36 --cinematic-test: the project as cinematic, its longest cinematic shot's first and middle frame rendered by the
 * host into a scratch folder (each a one-frame window of that shot, marked `cinematicTest`), timed by the host's own
 * per-frame report (onCinematicFrame), then the scratch removed. §845: the timed frames are remembered in the render
 * folder (CINEMATIC_ESTIMATES_FILE) under that shot's estimate key, and a test whose key matches answers from them at once
 * (`remembered: true`), times the cinematic frames the project has now, without starting a browser or the host's renderer.
 */
async function cinematicTestMain(projectPath, { out = null, quality = null } = {}) {
  const { projectJson, settings, fps, motionBlur, renderWidth, renderHeight, projectDir, renderDir } =
    loadRenderProject(projectPath, { out, overrides: { look3d: LOOK3D_CINEMATIC, ...(quality ? { look3dQuality: quality } : {}) } })
  const testDir = join(renderDir, `cinematic-test-${process.pid}`)
  const specs = collectPuppeteerSegments(projectJson, fps, renderWidth, renderHeight, testDir)
  const plan = planCinematicTest(specs)
  if (!plan.spec) return { cinematic: cinematicEstimate(plan, []) }
  await stampCinematic([plan.spec])
  const captureScale = captureScaleFor(settings.resolution)
  const rememberFile = join(renderDir, CINEMATIC_ESTIMATES_FILE)
  const key = await testedShotKey(plan, { width: renderWidth, height: renderHeight, captureScale, fps, motionBlur })
  const before = rememberedEstimate(rememberFile, key)
  if (before) {
    const memory = cinematicMemory(before)
    log(`cinematic test: remembered for ${plan.shots} shot(s), ${plan.frames} frames`)
    return { cinematic: { ...cinematicEstimate(plan, before), testSeconds: 0, remembered: true, ...(memory ? { memory } : {}) } }
  }
  plan.spec.captureScale = captureScale
  plan.spec.sdrMaster = true
  await prefetchPropsUrls(namedPropsUrls(plan.spec.props))
  mkdirSync(testDir, { recursive: true })
  const timed = []
  const off = onCinematicFrame((f) => { if (f.id === plan.spec.id) timed.push({ frame: f.frame, ms: f.ms, peakBytes: f.peakBytes, gpuBytes: f.gpuBytes, gpuLimitBytes: f.gpuLimitBytes }) })
  const t0 = Date.now()
  let workDir = null
  try {
    log(`cinematic test: ${plan.shots} shot(s), ${plan.frames} frames; rendering frames ${plan.testFrames.join(', ')} of ${plan.spec.id}...`)
    workDir = await bundleSegmentSpec(plan.spec, { fps, width: renderWidth, height: renderHeight, projectDir })
    const trimmed = plan.testFrames.map((f, i) => ({
      ...plan.spec, frameFrom: f, frameTo: f + 1, cinematicTest: true,
      outputPath: join(testDir, `test-${i}-${basename(plan.spec.outputPath)}`),
    }))
    await renderAllSegments(trimmed, { workers: 1, motionBlur })
  } finally {
    off()
    if (workDir) { try { cleanupBundle(workDir) } catch {} }
    rmSync(testDir, { recursive: true, force: true })
  }
  // §777: how the render sits against this computer's memory (the export window shows a slow or too_big verdict).
  const memory = cinematicMemory(timed)
  const estimate = cinematicEstimate(plan, timed)
  rememberEstimate(rememberFile, key, timed)
  return { cinematic: { ...estimate, testSeconds: Math.round((Date.now() - t0) / 1000), ...(memory ? { memory } : {}) } }
}

/**
 * PL92 --cinematic-test --keep-frames: the test's frames kept as Cinematic stills (cinematic-stills.js), the AI's only
 * view of the path-traced look. The frames are the test's own (planCinematicTest), or those on screen at `at` (timeline
 * seconds). Each is drawn exactly as the test draws its frames (a one-frame window of its shot, marked `cinematicTest`,
 * one worker), and its PNG is kept as the host wrote it (`keepFrames`, renderer.js). A frame already kept for its shot as
 * it is now (cinematicStillKey) is not drawn again. Answers the test's line (the estimate from these frames' times;
 * `kept: true` when nothing was drawn) and `stills: [{ t, frame, shot, key, path, ms }]`. The test's own frames are
 * remembered for the estimate as the test remembers them; frames at `at` are not.
 *
 * prepareCinematicStills is its first half, everything before a frame is drawn (exported for tests): the frames
 * (`wanted`), each shot's folder (`folderOf`: { key, dir, reuse }), the frames already kept (`report`) and the frames to
 * draw (`todo`), and the test's own estimate key (`estimateKey`, null with `at`).
 */
export async function prepareCinematicStills(projectPath, { out = null, quality = null, at = null } = {}) {
  const { projectJson, settings, fps, motionBlur, renderWidth, renderHeight, projectDir, renderDir } =
    loadRenderProject(projectPath, { out, overrides: { look3d: LOOK3D_CINEMATIC, ...(quality ? { look3dQuality: quality } : {}) } })
  const testDir = join(renderDir, `cinematic-test-${process.pid}`)
  const specs = collectPuppeteerSegments(projectJson, fps, renderWidth, renderHeight, testDir)
  const plan = planCinematicTest(specs)
  const wanted = planCinematicStills(specs, { fps, at, plan })
  const shots = [...new Set(wanted.map((w) => w.spec))]
  const captureScale = captureScaleFor(settings.resolution)
  // The test's own key, taken as the test takes it.
  const estimateKey = at == null ? await testedShotKey(plan, { width: renderWidth, height: renderHeight, captureScale, fps, motionBlur }) : null
  logExposureNotes(await linkHostExposures(specs, exposureItemId))
  await stampCinematic(shots)
  const root = join(renderDir, CINEMATIC_STILLS_DIR)
  const folderOf = new Map()
  for (const spec of shots) {
    spec.captureScale = captureScale
    spec.sdrMaster = true
    const key = cinematicStillKey(spec, (await estimateKeysOf([spec]))?.[0], { fps, motionBlur })
    // A host that gives no estimate key cannot say when a shot changed: its stills are drawn every time, each in a folder of its own.
    const folder = key ?? `once-${process.pid}-${Date.now().toString(36)}`
    folderOf.set(spec, { key: folder, dir: join(root, folder), reuse: key !== null })
  }
  const report = new Map() // `${shot}\n${frame}` -> what the host reported for it (kept or drawn now)
  const idOf = (spec, frame) => `${spec.id}\n${frame}`
  for (const w of wanted) {
    const f = folderOf.get(w.spec)
    const m = f.reuse ? keptStill(f.dir, w.frame) : null
    if (m) report.set(idOf(w.spec, w.frame), m)
  }
  const todo = wanted.filter((w) => !report.has(idOf(w.spec, w.frame)))
  return {
    settings, fps, motionBlur, renderWidth, renderHeight, projectDir, renderDir, testDir, plan, wanted, todo, folderOf,
    report, idOf, root, estimateKey,
  }
}

/** The item id in an overlay spec's id (`overlay-<track>--<item id>`, collectPuppeteerSegments). */
function exposureItemId(spec) { return String(spec.id).replace(/^overlay-\d+--/, '') }
/** linkExposures' answer, as the 3D stage's own warnings are logged: the person hears it with the export. */
function logExposureNotes(notes) { const n = exposureNote(notes); if (n) log(`${STAGE_WARNING_PREFIX}model3d: ${n}`) }

async function cinematicStillsMain(projectPath, opts = {}) {
  const {
    fps, motionBlur, renderWidth, renderHeight, projectDir, renderDir, testDir, plan, wanted, todo, folderOf, report, idOf,
    root, estimateKey,
  } = await prepareCinematicStills(projectPath, opts)
  const t0 = Date.now()
  if (todo.length) {
    const drawn = [...new Set(todo.map((w) => w.spec))]
    for (const spec of drawn) await prefetchPropsUrls(namedPropsUrls(spec.props))
    mkdirSync(testDir, { recursive: true })
    const timed = new Map()
    const ids = new Set(drawn.map((s) => s.id))
    const off = onCinematicFrame((f) => { if (ids.has(f.id)) timed.set(`${f.id}\n${f.frame}`, { frame: f.frame, ms: f.ms, peakBytes: f.peakBytes, gpuBytes: f.gpuBytes, gpuLimitBytes: f.gpuLimitBytes }) })
    const workDirs = []
    let unkept = new Set() // the shots the next export must draw again (renderAllSegments)
    try {
      log(`cinematic stills: ${todo.length} of ${wanted.length} frame(s) to draw, ${wanted.length - todo.length} kept; drawing ${todo.map((w) => `${w.t} s`).join(', ')}...`)
      // A shot drawn at another's exposure needs that shot's page too, to measure it from.
      const sources = drawn.map((s) => s.exposureSpec).filter((s) => s && !drawn.includes(s))
      for (const spec of new Set([...drawn, ...sources])) workDirs.push(await bundleSegmentSpec(spec, { fps, width: renderWidth, height: renderHeight, projectDir }))
      const trimmed = todo.map((w, i) => ({
        ...w.spec, frameFrom: w.frame, frameTo: w.frame + 1, cinematicTest: true, keepFrames: folderOf.get(w.spec).dir,
        outputPath: join(testDir, `test-${i}-${basename(w.spec.outputPath)}`),
      }))
      unkept = new Set((await renderAllSegments(trimmed, { workers: 1, motionBlur })).filter((r) => r.unkept).map((r) => r.id))
    } finally {
      off()
      for (const dir of workDirs) { try { cleanupBundle(dir) } catch {} }
      rmSync(testDir, { recursive: true, force: true })
    }
    for (const w of todo) {
      const info = timed.get(idOf(w.spec, w.frame))
      const { dir } = folderOf.get(w.spec)
      if (!info || !(info.ms > 0) || !existsSync(stillFiles(dir, w.frame).png)) {
        throw Object.assign(new Error(`The Cinematic still at ${w.t} s was not drawn (the renderer kept no frame ${w.frame} of ${w.spec.id}).`), { code: 'render_error' })
      }
      // Without its report a still is drawn again the next time (keptStill).
      if (!unkept.has(w.spec.id)) keepStillMeta(dir, w.frame, info)
      report.set(idOf(w.spec, w.frame), info)
    }
  }
  const timed = wanted.map((w) => {
    const m = report.get(idOf(w.spec, w.frame))
    const mem = {}
    for (const k of ['peakBytes', 'gpuBytes', 'gpuLimitBytes']) if (Number.isFinite(m[k]) && m[k] > 0) mem[k] = m[k]
    return { frame: w.frame, ms: m.ms, ...mem }
  })
  pruneStills(root, [...folderOf.values()].map((f) => f.dir))
  if (estimateKey && todo.length) rememberEstimate(join(renderDir, CINEMATIC_ESTIMATES_FILE), estimateKey, timed)
  const memory = cinematicMemory(timed)
  const estimate = cinematicEstimate(plan, timed)
  const stills = wanted.map((w) => {
    const f = folderOf.get(w.spec)
    return { t: w.t, frame: w.frame, shot: w.spec.id, key: f.key, path: stillFiles(f.dir, w.frame).png, ms: report.get(idOf(w.spec, w.frame)).ms }
  })
  log(`cinematic stills: ${stills.length} frame(s), ${todo.length ? `${todo.length} drawn in ${Math.round((Date.now() - t0) / 1000)} s` : 'all kept'}`)
  return {
    cinematic: {
      ...estimate, testSeconds: todo.length ? Math.round((Date.now() - t0) / 1000) : 0,
      ...(todo.length ? {} : { kept: true }), ...(memory ? { memory } : {}),
    },
    stills,
  }
}

/** Takes `lockPath` for this process, over one whose owner is gone. False while another holds it. */
function takeLock(lockPath) {
  for (let n = 0; n < 2; n++) {
    try {
      const fd = openSync(lockPath, 'wx')
      writeSync(fd, String(process.pid))
      closeSync(fd)
      process.on('exit', () => { try { rmSync(lockPath, { force: true }) } catch {} })
      return true
    } catch (e) { if (e.code !== 'EEXIST') throw e }
    let owner = 0
    try { owner = parseInt(readFileSync(lockPath, 'utf8').trim(), 10) } catch {}
    try { if (owner > 0) { process.kill(owner, 0); return false } } catch (e) { if (e.code === 'EPERM') return false }
    rmSync(lockPath, { force: true })
  }
  return false
}

/**
 * --draft: a stretch of the timeline as a small Cinematic film (draft.js says what it is and is not). main()'s steps for that
 * stretch: the same specs, sources, plan, capture and compose, each cut to it as a sliced render cuts them (slice-run.js). Its
 * files are under render/drafts, with a lock and a segment cache of their own, and project.json is only read. Answers the
 * film's path. Its progress is draft.js's own line (`draft: n/total pictures, about <s> s left`).
 */
async function draftMain(projectPath, { out = null, workers = null, draft, speechSetPath = null, estimateRates = null }) {
  const startedAt = Date.now()
  const loaded = loadRenderProject(projectPath, { out, overrides: { look3d: LOOK3D_CINEMATIC } })
  const { absProjectPath, projectJson, settings, fps, motionBlur, renderWidth, renderHeight, projectDir, workspaceDir } = loaded
  const prio = lowerPriority({ log })
  if (prio.applied) log(`render: priority lowered (nice ${prio.level}); MONTAJ_RENDER_NICE=0 keeps it normal`)

  const window = draftWindow(draft, { fps, total: getTotalDurationSeconds(projectJson) })
  const dir = join(loaded.renderDir, DRAFTS_DIR)
  const segDir = join(dir, 'segments')
  const all = collectPuppeteerSegments(projectJson, fps, renderWidth, renderHeight, segDir)
  const specs = all.filter((s) => sliceSpecs([s], { start: window.from, end: window.to }, fps, segDir).length > 0)
  if (!specs.some((s) => s.cinematic === true)) {
    const shots = all.filter((s) => s.cinematic === true)
    if (!shots.length) fail('no_cinematic_shot', 'The project has no full-frame 3D shot for the Cinematic look to draw.')
    const at = shots.slice(0, 6).map((s) => `${+s.startSeconds.toFixed(2)}-${+s.endSeconds.toFixed(2)} s`).join(', ')
    fail('no_cinematic_at', `No full-frame 3D between ${draft.from} and ${draft.to} s. Cinematic draws only: ${at}${shots.length > 6 ? ` and ${shots.length - 6} more` : ''}.`)
  }

  mkdirSync(dir, { recursive: true })
  if (!takeLock(join(dir, '.render.lock'))) fail('concurrent_render', 'another Cinematic draft of this project is being drawn')
  rmSync(segDir, { recursive: true, force: true })
  mkdirSync(segDir, { recursive: true })

  for (const s of all) if (s.cinematic === true) s.draft = true // before the host makes their keys
  logExposureNotes(await linkHostExposures(all, exposureItemId))
  await stampCinematic(specs)
  let { imageItems, videoItems } = collectAllItems(projectJson)
  const background = backgroundClips(projectJson, projectDir, segDir)
  await prefetchPropsUrls(specs.flatMap((s) => namedPropsUrls(s.props)))

  const transferCache = new Map()
  stampSourceProbes(videoItems, transferCache)
  stampCutoutMatrices(videoItems, transferCache)
  const { colorSpace, downgraded } = resolvePictureColorSpace(projectJson, settings, videoItems)
  if (downgraded) ({ imageItems, videoItems } = sdrClipsAsTheyCame(projectJson, transferCache))

  // The draft's size is the export's, made small. 2D is captured as for the export and scaled at compose; the 3D is drawn small.
  const [width, height] = draftSize(outputSize(settings, videoItems, renderWidth, renderHeight))
  const captureScale = captureScaleFor([width, height])
  const small = Math.min(width, height) / SHORT_EDGE_TARGET
  // A shot drawn at another's exposure needs that shot's page too, to measure it from.
  const sources = specs.map((s) => s.exposureSpec).filter((s) => s && !specs.includes(s))
  const pages = [...new Set([...specs, ...sources])]
  for (const s of pages) {
    s.captureScale = s.cinematic === true ? small : captureScale
    s.sdrMaster = !isHdr(colorSpace)
  }
  imageItems = inWindow(imageItems, window)
  videoItems = inWindow(videoItems, window)

  const captures = sliceBytes(specs.map((s) => ({ ...s, sparse: s.isCaption === true })), window.from, window.to, fps, renderWidth * renderHeight)
  const room = checkDiskSpace({ tmpDir: tmpdir(), projectDir: dir, estimate: { tmpBytes: 5e8, projectBytes: captures + 5e8 } })
  if (room?.short) {
    const gb = (n) => (n / 1e9).toFixed(1)
    fail('insufficient_disk', `Not enough disk space for this Cinematic draft: it needs about ${gb(room.short.needBytes)} GB and ${gb(room.short.freeBytes)} GB is free. A shorter stretch needs less.`)
  }

  const gain = await measureMasterGain(absProjectPath, settings, speechSetPath, dir)
  await prepareVideoItems(videoItems, () => colorSpace, { settings, workspaceDir, transferCache, background })

  const outputPath = out ? loaded.outputPath : join(dir, `draft-${window.from.toFixed(2)}-${window.to.toFixed(2)}-${Date.now().toString(36)}.mp4`)
  const segmentCache = openSegmentCache({ dir: join(dir, SEGMENT_CACHE_DIR), context: { colorSpace }, log, minFreeBytes: captures + 5e8 })
  const workDirs = []
  let unhear = null
  try {
    log(`cinematic draft: ${window.from.toFixed(2)}-${window.to.toFixed(2)} s, ${window.b - window.a} frames at ${width}x${height}`)
    for (const s of pages) workDirs.push(await bundleSegmentSpec(s, { fps, width: renderWidth, height: renderHeight, projectDir }))
    const plan = await planCompose({
      projectJson, puppeteerSegments: plannedDescriptors(specs), imageItems, videoItems, outputPath,
      videoWidth: width, videoHeight: height, colorSpace, masterGainDb: gain, window,
    })
    const slice = { start: window.from, end: window.to }
    const config = { workers, motionBlur, swapUsedAtStart: readMemoryPressure().swapUsedBytes, segmentCache, ...(estimateRates ? { estimateRates } : {}) }
    const inSlice = sliceSpecs(specs, slice, fps, segDir)
    const pictures = draftProgress({ total: inSlice.reduce((n, s) => n + (s.cinematic === true ? s.frameTo - s.frameFrom : 0), 0), log })
    config.onFrameDone = (job) => { if (job.cinematic === true) pictures.done() }
    unhear = onCinematicFrame(({ ms }) => pictures.drew(ms))
    segmentCache.begin(chunkJobs(inSlice, { workers, motionBlur }).jobs)
    startCompose(plan)
    await runSlices({
      plans: [plan], slices: [slice], specs, segDir, fps, capture: renderAllSegments, encode: encodeComposeGroups,
      finish: (p, encoded) => { log('composing final video...'); return finishCompose(p, encoded) },
      log, captureConfig: config, bakeTotal, chunkJobs, createBakeProgress: ({ total }) => createBakeProgress({ total, log }),
    })
  } catch (err) {
    rmSync(outputPath, { force: true })
    throw err
  } finally {
    unhear?.()
    try { segmentCache.end() } catch {}
    for (const d of workDirs) { try { cleanupBundle(d) } catch {} }
    rmSync(segDir, { recursive: true, force: true })
    rmSync(`${outputPath}.segments`, { recursive: true, force: true })
  }
  if (!out) pruneDrafts(dir, { keep: outputPath })
  limitDraftFrames(join(dir, 'cinematic'), { since: startedAt })
  return outputPath
}

/**
 * --estimate's memory plan, from planChunks' (memory.js planWorkers): the
 * bytes available now, the reserve, what one worker is estimated to hold
 * (`perWorkerKind` '3d' when a 3D scene sets it), the workers the render
 * would run and the count it asked for, and what lowered it ('memory', '3d'
 * or null). Null when there is nothing to capture.
 */
function estimateMemory(m) {
  if (!m || m.workers === 0) return null
  return {
    availableBytes: m.availableBytes, reserveBytes: m.reserveBytes, perWorkerBytes: m.perWorkerBytes,
    perWorkerKind: m.footprint.kind, workers: m.workers, asked: m.asked, limitedBy: m.limitedBy,
  }
}

/**
 * The disk plan main()'s check (2c) and --estimate share (§213): what this
 * render will write, sized by estimateRenderDisk, and the scratch it deletes.
 *
 * Counted: the overlay chunks (planChunks' workers and chunk size), every
 * compose the export plan runs (its colour space, at the export's size and
 * frame rate), and, per pass, the masters, audio-strip copies and cutouts that
 * pass's preparation will write (planVideoItemWrites; for the SDR pass, on the
 * items planSdrPass gives it). A master both passes need is counted once.
 *
 * `scratch` is what the render deletes before writing its own: render/segments
 * (main() wipes it at the start) and each compose's `<export>.segments`
 * (compose.js wipes it before encoding). Its size, `reclaimBytes`, counts as
 * free space.
 *
 * Masters are assumed to be on the project's disk (serve imports sources into
 * the project); a source elsewhere is counted there anyway, which errs high.
 * A plan that cannot be made (a probe that fails hard) counts no source files
 * and says so: the estimate never fails a render on its own.
 */
function planDisk({
  projectJson, pristineProject, settings, workers, motionBlur, segmentSpecs, videoItems, imageItems = [], captureScale,
  renderWidth, renderHeight, projectColorSpace, exportPlan, workspaceDir, segDir, renderDir = dirname(segDir),
  background = null,
}) {
  const plan = planChunks(segmentSpecs, { workers, motionBlur })
  const writes = { masters: new Map(), copies: new Map(), cutouts: new Map() }
  const add = (planned) => {
    for (const kind of Object.keys(writes)) for (const w of planned[kind]) writes[kind].set(w.path, w)
  }
  try {
    if (exportPlan.composePath) {
      add(planVideoItemWrites(videoItems, () => projectColorSpace, { settings, workspaceDir, background }))
    }
    if (exportPlan.derivePath) {
      const sdr = planSdrPass(pristineProject, { projectColorSpace })
      add(planVideoItemWrites(sdr.toPrepare, sdr.targetFor, { settings: sdr.project.settings, workspaceDir, background }))
    }
  } catch (err) {
    log(`disk estimate: could not plan the source files this render writes (${err.message}); counting none`)
  }
  const [outWidth, outHeight] = outputSize(settings, videoItems, renderWidth, renderHeight)
  const inputs = {
    segments: segmentSpecs.map(spec => ({ frames: spec.frameCount, sparse: spec.id === 'captions' })),
    width: renderWidth, height: renderHeight, captureScale,
    workerCount: plan.workerCount, chunkFrames: plan.chunkSize,
    durationSeconds: getTotalDurationSeconds(projectJson),
    output: { width: outWidth, height: outHeight, fps: settings.fps || 30 },
    passes: [
      ...(exportPlan.composePath ? [projectColorSpace] : []),
      ...(exportPlan.derivePath ? ['sdr_bt709'] : []),
    ],
    masters: [...writes.masters.values()],
    copies: [...writes.copies.values()],
    cutouts: [...writes.cutouts.values()],
  }
  const { scratch, reclaimBytes } = diskReclaim({ segDir, renderDir, outputs: exportPlan.outputs })
  const unsliced = estimateRenderDisk(inputs)
  const slicing = planSlicing({
    inputs, unsliced, segmentSpecs, items: [...imageItems, ...videoItems], fps: settings.fps || 30,
    renderWidth, renderHeight, captureScale, chunkFrames: plan.chunkSize, renderDir, reclaimBytes,
  })
  const estimate = slicing.terms ? estimateRenderDisk({ ...inputs, slicing: slicing.terms }) : unsliced
  return { plan, estimate, scratch, reclaimBytes, slicing }
}

/**
 * Whether a render captures its overlays in time slices (§434), and at what
 * budget: planDisk's part, for the preflight and --estimate alike.
 *
 * The slices are planned on the groups compose would make before any
 * normalize (slice-run.js previewGroups, at the capture canvas), so the plan
 * is a preview of the one main() makes on the real groups; the budget it
 * settles on is the one main() uses. The budget is MONTAJ_SLICE_BUDGET_MB or
 * SLICE_BUDGET_BYTES, never above it, shrunk by slice-plan.js fitBudget to
 * what the project's disk holds beside everything else the render keeps there
 * at its peak (sources, compose, and TMPDIR when it shares the disk), with
 * 1 GB to spare. Those expected figures only choose the budget. A render is
 * refused on lower bounds only, as the unsliced preflight is (the smallest
 * slice at the sparse rate beside the lower bound of the rest, no headroom);
 * anything the lower bounds hold runs, at the smallest slices if need be.
 *
 * If the planning throws, the unsliced numbers stand (they err high) and the
 * render goes on.
 *
 * Returns `{ sliced, slices, budgetBytes, wantedBytes, freeBytes, peakBytes,
 * captureBytes, reason, refused, needBytes, terms }`; `terms` (for
 * estimateRenderDisk's `slicing`) only when sliced.
 */
function planSlicing({
  inputs, unsliced, segmentSpecs, items, fps, renderWidth, renderHeight, captureScale, chunkFrames,
  renderDir, reclaimBytes,
}) {
  const wantedBytes = parseSliceBudget(process.env.MONTAJ_SLICE_BUDGET_MB) ?? SLICE_BUDGET_BYTES
  const px = renderWidth * renderHeight * captureScale * captureScale
  const captureBytes = inputs.segments.reduce(
    (n, s) => n + s.frames * px * (s.sparse ? FFV1_CAPTION_BYTES_PER_PIXEL : FFV1_DENSE_BYTES_PER_PIXEL), 0)
  const off = (reason, extra = {}) => ({
    sliced: false, slices: 1, budgetBytes: wantedBytes, wantedBytes, freeBytes: null, peakBytes: captureBytes,
    captureBytes, reason, refused: false, needBytes: null, terms: null, ...extra,
  })
  if (segmentSpecs.length === 0) return off(null)
  try {
    const overlays = plannedDescriptors(segmentSpecs).map((d) => ({ ...d, sparse: d.isCaption === true }))
    const groups = previewGroups(items, overlays, renderWidth, renderHeight, fps)
    // What the render keeps on the project's disk besides the captures, and
    // that disk's free space (checkDiskSpace's reading, reclaim included).
    const disk = checkDiskSpace({ tmpDir: tmpdir(), projectDir: renderDir, estimate: { tmpBytes: 0, projectBytes: 0 }, reclaimBytes })
    const freeBytes = disk ? disk.volumes.at(-1).freeBytes : Infinity
    const noCaptures = estimateRenderDisk({ ...inputs, segments: [] })
    const oneVolume = disk?.volumes.length === 1
    const fixedBytes = noCaptures.expected.projectBytes + (oneVolume ? unsliced.expected.tmpBytes : 0)
    // The refusal is priced on lower bounds, as the unsliced preflight is.
    const lowerFixedBytes = noCaptures.lower.projectBytes + (oneVolume ? unsliced.lower.tmpBytes : 0)
    const floorBytes = 1e9
    const fit = fitBudget({ groups, overlays, fps, px, wantedBytes, fixedBytes, lowerFixedBytes, freeBytes, floorBytes })
    const known = { freeBytes: Number.isFinite(freeBytes) ? freeBytes : null }
    // Refused on lower bounds only (fitBudget): a render the disk can hold at
    // all runs, at the smallest slices when the expected figures do not fit.
    if (fit.refused) {
      return off(null, { ...known, refused: true, needBytes: fit.needBytes })
    }
    const plan = fit.plan
    const budgetBytes = fit.budgetBytes
    if (!(plan.sliced && plan.slices.length > 1)) {
      // One slice over budget: a timeline no longer than the smallest slice.
      return off(plan.sliced ? 'the timeline is a single slice at the smallest size' : null, { ...known, budgetBytes })
    }
    return {
      sliced: true, slices: plan.slices.length, budgetBytes, wantedBytes, ...known, peakBytes: plan.peakBytes,
      captureBytes, reason: null, refused: false, needBytes: null,
      terms: sliceDiskTerms({ plan, overlays, fps, px }),
    }
  } catch (err) {
    log(`slicing: could not plan the slices (${err.message}); counting the captures unsliced`)
    return off(null)
  }
}

/**
 * What prepareVideoItems (steps 3 to 4) would WRITE for these items, deciding
 * exactly as it does and writing nothing (§213):
 *   - 3, normalize: an item normalize skips (a cutout, a lazy cache, a clip
 *     read directly) writes nothing; nor does one whose master is already built and fresh
 *     (normalizedMasterCache, the render's own test), or whose source already
 *     conforms (isConformant, a twin of lib/normalize.py's is_normalized).
 *     Anything else is a master of the WHOLE source, at the target space.
 *   - 3b, audio strip: a source left as is with more than one audio stream
 *     and no fresh `_audioclean.mp4` is copied (a stream copy: its size).
 *   - 4, remove_bg: an item with no cached cutout gets one of the file it
 *     decodes, in render/.
 * Returns `{ masters, copies, cutouts }`, each keyed by `path`, sized for
 * estimateRenderDisk. Reads files and probes sources only.
 */
function planVideoItemWrites(videoItems, targetFor, { settings, workspaceDir, background = null }) {
  const masters = [], copies = [], cutouts = []
  const planned = new Set()
  const direct = clipsReadDirectly(videoItems, targetFor, { settings, background })
  const probes = background?.probes ?? new Map()
  const probe = (path) => {
    if (!probes.has(path)) probes.set(path, probeSourceForNormalize(path))
    return probes.get(path)
  }
  for (const item of videoItems) {
    if (item.remove_bg && item.nobg_src && item.src === item.nobg_src) continue
    let src = item.src
    let isNewMaster = false
    const readDirectly = direct.has(src)
    if (!readDirectly && !shouldSkipNormalize(settings, item)) {
      const target = targetFor(item)
      const tonemapped = isHdr(detectFromTransfer(item.colorTransfer)) && target === 'sdr_bt709'
      const sdrStretch = !isHdr(detectFromTransfer(item.colorTransfer)) && isHdr(target)
      const out = buildNormalizedOutputPath(src, target, tonemapped, sdrStretch)
      if (planned.has(out) || normalizedMasterCache(out, src, target, tonemapped,
        { untaggedSource: item.colorTransfer === 'unknown' }) === 'fresh') {
        src = out
      } else {
        const info = probe(src)
        // A probe that fails here fails normalize too, which falls back to the source.
        if (info && !isConformant(info, target)) {
          masters.push({ path: out, durationSeconds: info.durationSeconds, width: info.width, height: info.height, fps: info.fps, colorSpace: target })
          planned.add(out)
          src = out
          isNewMaster = true
        }
      }
    }
    // The file on disk now that holds what `src` will hold (a planned file
    // does not exist yet), for the cutout's size below.
    const readable = planned.has(src) ? item.src : src
    // A master normalize builds has one audio stream: nothing to strip.
    if (!isNewMaster && !planned.has(src) && audioStreamCount(src) > 1) {
      const copy = audioCopyPath(src, readDirectly ? background.scratch : null)
      if (!planned.has(copy) && !isFreshCopy(copy, src)) {
        let bytes = 0
        try { bytes = statSync(src).size } catch {}
        copies.push({ path: copy, bytes })
        planned.add(copy)
      }
      src = copy
    }
    if (item.remove_bg && !(item.nobg_src && existsSync(item.nobg_src))) {
      const cutout = `${join(workspaceDir, 'render', basename(src, extname(src)))}_nobg.mov`
      const info = probe(readable)
      if (info && !planned.has(cutout)) {
        cutouts.push({ path: cutout, durationSeconds: info.durationSeconds, width: info.width, height: info.height, fps: info.fps })
        planned.add(cutout)
      }
    }
  }
  return { masters, copies, cutouts }
}

/**
 * What a render needs to read clips while serve is still converting them in the background (clipsReadDirectly):
 *   inBackground  whether a file is one of those: serve's mark `normalizeInBackground` is on the settings while the whole
 *                 project owes its conversions, else on the clip itself, on a track or in `sources`
 *   scratch       where a sound copy of one goes; wiped by the next render
 *   probes        path → what ffprobe says of it, read once for the disk plan and both passes
 */
function backgroundClips(projectJson, projectDir, scratch) {
  const marked = new Set()
  for (const clip of [...trackItems(projectJson), projectJson.sources].flatMap((clips) => clips ?? [])) {
    if (clip?.normalizeInBackground !== true || typeof clip.src !== 'string') continue
    const src = resolveProjectSrc(clip.src, projectDir)
    marked.add(resolveFilePath(src) ?? src)
  }
  const all = projectJson.settings?.normalizeInBackground === true
  return { inBackground: (src) => all || marked.has(src), scratch, probes: new Map() }
}

/**
 * The files this pass reads as they came, converting their pictures as it encodes them (encode-segment.js
 * conversionHead): those serve is converting in the background now. An export pressed right after a drop used to make
 * the same file a second time beside it, of the whole clip however little of it the film shows, and waited minutes.
 * Any other clip gets its file here as before, and every later export reads that.
 *
 * Decided per file. One keeps to its file when something reads the file itself (remove_bg), when the encoder would not
 * give that file's own pictures and sound (the conditions below; tests/test_converted_while_reading.py), and when the
 * film shows it more than twice over: converting it once is less work by then.
 */
function clipsReadDirectly(videoItems, targetFor, { settings, background }) {
  const direct = new Set()
  if (!background) return direct
  const itemsOn = new Map()
  for (const item of videoItems) {
    if (typeof item.src !== 'string' || !background.inBackground(item.src)) continue
    if (!itemsOn.has(item.src)) itemsOn.set(item.src, [])
    itemsOn.get(item.src).push(item)
  }
  const once = (key, read) => {
    if (!background.probes.has(key)) background.probes.set(key, read())
    return background.probes.get(key)
  }
  for (const [src, items] of itemsOn) {
    if (items.some((item) => item.remove_bg || shouldSkipNormalize(settings, item))) continue
    const { colorTransfer } = items[0]
    const targets = [...new Set(items.map(targetFor))]
    const hasItsFile = targets.some((target) => {
      const fromHdr = isHdr(detectFromTransfer(colorTransfer))
      const tonemapped = fromHdr && target === 'sdr_bt709'
      const out = buildNormalizedOutputPath(src, target, tonemapped, !fromHdr && isHdr(target))
      return normalizedMasterCache(out, src, target, tonemapped, { untaggedSource: colorTransfer === 'unknown' }) === 'fresh'
    })
    if (hasItsFile) continue
    const info = once(src, () => probeSourceForNormalize(src))
    if (!info || targets.some((target) => isConformant(info, target))) continue
    const shown = items.reduce((n, item) => n + (item.end - item.start) * (item.speed ?? 1), 0)
    const plain = /^yuv4(20|22|44)p(10le|12le)?$/.test(info.pixFmt ?? '') && info.width % 2 === 0 && info.height % 2 === 0
      && info.maxKeyframeInterval <= MAX_KEYFRAME_INTERVAL_S
    if (!(plain && shown <= 2 * info.durationSeconds && hasZscale() && hasLut3d())) continue
    if (once(`streams:${src}`, () => hasPlainStreams(src))) direct.add(src)
  }
  return direct
}

/**
 * Whether a conversion of this file holds what the segment encoder reads from it. ffmpeg, left to choose as
 * lib/normalize.py leaves it, has to take the streams the encoder names, the first video and the first audio one; the
 * picture has to be in the limited range the conversion writes; and every picture needs a step of its own at the rate
 * ffmpeg takes the clip to have (its av_guess_frame_rate). Where two share one, in clips with very uneven times, a
 * conversion moves pictures on, or drops them. Looked at in the clip's first seconds, as its keyframes are. ffmpeg goes
 * by the rate an H.264 stream names itself when the pictures' average is over 10 % off, and ffprobe does not tell that
 * rate; it does not for HEVC, which a phone's uneven clips are.
 */
function hasPlainStreams(path) {
  const r = spawnSync(FFPROBE, [
    '-v', 'quiet', '-read_intervals', `%+${KEYFRAME_PROBE_WINDOW_S}`, '-show_entries',
    'stream=index,codec_type,codec_name,channels,color_range,r_frame_rate,avg_frame_rate:stream_disposition=default,attached_pic'
      + ':packet=stream_index,pts_time:format=start_time',
    '-of', 'json', path,
  ], { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
  let probed
  try { probed = JSON.parse(r.stdout) } catch { return false }
  const { streams = [], packets = [], format = {} } = probed
  const [video, ...others] = streams.filter((s) => s.codec_type === 'video')
  if (!video || [video, ...others].some((s) => !s.disposition?.attached_pic !== (s === video))) return false
  const audio = streams.filter((s) => s.codec_type === 'audio')
  const rank = (s) => (s.disposition?.default ? 5_000_000 : 0) + (s.channels ?? 0)
  if (video.color_range === 'pc' || audio.some((s) => rank(s) > rank(audio[0]))) return false
  const perSecond = (rate) => { const [n, d] = String(rate).split('/').map(Number); return n / d }
  const [highest, average] = [perSecond(video.r_frame_rate), perSecond(video.avg_frame_rate)]
  const rate = highest > 210 && average < 70 ? average : highest
  if (video.codec_name !== 'hevc' && Math.abs(1 - average / rate) > 0.1) return false
  const steps = packets.filter((p) => p.stream_index === video.index)
    .map((p) => Math.round((p.pts_time - (Number(format.start_time) || 0)) * rate))
  return steps.length > 0 && new Set(steps).size === steps.length
}

/**
 * The source facts normalize's conformance test and the disk estimate need:
 * `{ width, height, fps, durationSeconds, pixFmt, transfer, maxKeyframeInterval }`,
 * or null when ffprobe cannot read the file. Two ffprobe calls, the second
 * reading only the first KEYFRAME_PROBE_WINDOW_S of packets (as
 * lib/normalize.py's _probe_max_keyframe_interval does).
 */
function probeSourceForNormalize(path) {
  const r = spawnSync(FFPROBE, [
    '-v', 'quiet', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,pix_fmt,color_transfer,r_frame_rate:format=duration',
    '-of', 'json', path,
  ], { encoding: 'utf8', timeout: 30_000 })
  if (r.status !== 0) return null
  let video, format
  try {
    const parsed = JSON.parse(r.stdout)
    video = parsed.streams?.[0]
    format = parsed.format ?? {}
  } catch {
    return null
  }
  if (!video?.width || !video?.height) return null
  const [num, den] = String(video.r_frame_rate ?? '30/1').split('/').map(Number)
  const fps = num > 0 && den > 0 ? Math.round(num / den) : 30
  return {
    width: video.width,
    height: video.height,
    fps: fps || 30,
    durationSeconds: Math.max(0, Number(format.duration) || 0),
    pixFmt: video.pix_fmt ?? null,
    transfer: video.color_transfer || 'unknown',
    maxKeyframeInterval: probeMaxKeyframeInterval(path),
  }
}

/** Twin of lib/normalize.py _probe_max_keyframe_interval: 999 when unreadable or without a keyframe. */
function probeMaxKeyframeInterval(path) {
  const r = spawnSync(FFPROBE, [
    '-v', 'quiet', '-select_streams', 'v:0',
    '-show_entries', 'packet=pts_time,flags',
    '-read_intervals', `%+${KEYFRAME_PROBE_WINDOW_S}`,
    '-of', 'csv=p=0', path,
  ], { encoding: 'utf8', timeout: 30_000 })
  if (r.status !== 0) return 999
  const times = []
  for (const line of (r.stdout || '').trim().split('\n')) {
    const [pts, flags] = line.split(',')
    if (flags?.includes('K') && Number.isFinite(Number(pts)) && pts !== '') times.push(Number(pts))
  }
  if (times.length === 1) return oneKeyframeLength(path)
  if (!times.length) return 999
  let gap = 0
  for (let i = 1; i < times.length; i++) gap = Math.max(gap, times[i] - times[i - 1])
  return gap
}

/**
 * Twin of lib/normalize.py _one_keyframe_length, which says why: the length in
 * seconds of a short MP4 or MOV whose first picture is its only keyframe, whose
 * pictures are whole steps apart and whose header tells the same length. Else 999.
 */
function oneKeyframeLength(path) {
  const r = spawnSync(FFPROBE, [
    '-v', 'quiet', '-select_streams', 'v:0',
    '-show_entries', 'packet=pts,flags:stream=time_base,duration_ts:format=format_name',
    '-read_intervals', `%+${KEYFRAME_PROBE_WINDOW_S}`,
    '-of', 'json', path,
  ], { encoding: 'utf8', timeout: 30_000 })
  let found
  try { found = JSON.parse(r.stdout) } catch { return 999 }
  const { packets = [], streams: [{ duration_ts: length, time_base: tick = '' } = {}] = [], format } = found
  const times = packets.map((p) => p.pts).sort((a, b) => a - b)
  const steps = [...new Set(times.slice(1).map((t, i) => t - times[i]))]
  const step = steps.length ? Math.min(...steps) : 0
  const [num, den] = tick.split('/').map(Number)
  const even = step > 0 && (steps.length === 1 || (step * num * 250 >= den && steps.every((s) => s % step === 0)))
  if (!(format?.format_name?.startsWith('mov,') && even && packets[0].flags.includes('K'))) return 999
  const before = Math.max(0, -times[0]) // a file trimmed without encoding keeps pictures from before its start
  const shown = times.at(-1) + step - Math.max(0, times[0])
  return Math.abs(shown - length) <= step ? (Math.max(shown, length) + before) * num / den : 999
}

/**
 * Twin of lib/normalize.py is_normalized(): the source already matches
 * `target` (a transfer and pixel format color_space.json lists for it, and a
 * keyframe interval within MAX_KEYFRAME_INTERVAL_S), so normalize returns it
 * unchanged and writes nothing.
 */
function isConformant(info, target) {
  const spec = specFor(target)
  return spec.transferValues.includes(info.transfer ?? 'unknown')
    && spec.pixFmts.includes(info.pixFmt)
    && info.maxKeyframeInterval <= MAX_KEYFRAME_INTERVAL_S
}

/**
 * The geometry `render()` hands bundleComponent for one overlay spec, which
 * generateShim bakes into the capture when the spec carries `keyframes` (and
 * ignores otherwise; see the call site). Exported so a test runs the real
 * wiring, spec to bake, instead of a transcription of it.
 */
export function overlayBakeInputs(spec) {
  return {
    offsetX:   spec.offsetX   ?? 0,
    offsetY:   spec.offsetY   ?? 0,
    scale:     spec.scale     ?? 1,
    // Per-axis values as AUTHORED, undefined when absent, never defaulted to
    // `scale`: geometryAt treats a present scaleX/scaleY as authored and reads it
    // ahead of the animated `scale`, so a default here froze an overlay that
    // keyframes only `scale`. The bake resolves `?? scale ?? 1` itself.
    scaleX:    spec.scaleX,
    scaleY:    spec.scaleY,
    rotation:  spec.rotation  ?? 0,
    opacity:   spec.opacity   ?? 1,
    keyframes: spec.keyframes ?? null,
  }
}

/**
 * Bundle one Puppeteer segment spec (collectPuppeteerSegments) into its page,
 * on the `width` x `height` design canvas, and carry the page and its guard's
 * inputs on the spec (`htmlPath`, `boundary`, `needsGoogleFonts`, `propsCache`),
 * which is what renderAllSegments reads. Returns the bundle's temp dir, for
 * cleanupBundle. main() bundles every segment through this, and so does the
 * editor export's graphics step (nle/graphics.js), so both capture the same page.
 */
async function bundleSegmentSpec(spec, { fps, width, height, projectDir }) {
  // The geometry below is read by generateShim (bundle.js) ONLY when the item
  // carries `keyframes` — the one case where the ffmpeg composite cannot do
  // the positioning, because the filter graph places an overlay once for a
  // whole segment and an animated one has to move within it. That item's
  // transform is baked into the Puppeteer capture per frame instead, and
  // buildOverlayFilterParts (encode-segment.js) then composites it full-canvas.
  //
  // For every other overlay — the overwhelmingly common case — these five are
  // still DEAD PARAMETERS, exactly as they were before SP9b: generateShim
  // accepts them, emits nothing, and positioning happens entirely at ffmpeg
  // composite time. The un-baked shim is byte-identical to the pre-keyframes
  // one, deliberately, which is what keeps the render goldens valid. Don't
  // "fix" that apparent omission for a static overlay: it isn't one.
  const { htmlPath, workDir, boundary, needsGoogleFonts } = await bundleComponent({
    componentPath:  spec.componentPath,
    props:          spec.props,
    fps,
    durationFrames: spec.frameCount,
    width,
    height,
    ...overlayBakeInputs(spec),
    googleFonts:    spec.googleFonts ?? [],
    fontsBaseDir:   MONTAJ_FONTS_DIR,
    projectDir,
  })
  spec.htmlPath = htmlPath
  // The page guard's inputs (page-guard.js), carried on the spec. The cache
  // is this page's own props URLs, which the caller has already prefetched
  // (each URL is fetched once per process).
  spec.boundary = boundary
  spec.needsGoogleFonts = needsGoogleFonts
  spec.propsCache = await prefetchPropsUrls(boundary.urls)
  return workDir
}

// ---------------------------------------------------------------------------
// Video item preparation: steps 3 to 4b, and the per-layer SDR pass (PV42)
// ---------------------------------------------------------------------------

/**
 * Stamp `colorMatrix` (the cut-out file's matrix tag) and `srcColorMatrix` (the
 * original source's) on every remove_bg item whose src is its cut-out. Only
 * those; no other item gains a field, so no other graph can move. encode-segment's
 * sdrCutoutMatrix reads them (§625). The cut-out is re-stamped by 4b, after
 * remove_bg has made it; before that its src is still the original and is skipped.
 */
function stampCutoutMatrices(videoItems, cache) {
  const matrixOf = (p) => {
    const key = `matrix:${p}`
    if (!cache.has(key)) cache.set(key, probeColorMatrix(p))
    return cache.get(key)
  }
  for (const item of videoItems) {
    if (!(item.remove_bg && item.nobg_src && item.src === item.nobg_src)) continue
    item.colorMatrix = matrixOf(item.src) ?? 'unknown'
    item.srcColorMatrix = item.cutoutOrigSrc ? (matrixOf(item.cutoutOrigSrc) ?? 'unknown') : 'unknown'
  }
}

/**
 * Stamp each video item's `colorTransfer` and `hasAudio`, probing each unique
 * path once. A typical project breaks one clip into many segments; without the
 * caches, a 50-segment project with 5 items would run each ffprobe 250 times
 * instead of 5.
 *
 * This first transfer stamp is the transfer of the file an item points at
 * BEFORE preparation. It is what the colorSpace smart-detect and the normalize
 * pass (3) need. It is NOT what the segment encoder needs: normalize swaps
 * `item.src` for an already-converted master, so 4b re-stamps from the final
 * src. See the note there.
 */
function stampSourceProbes(videoItems, transferCache, audioCache = new Map()) {
  for (const item of videoItems) {
    if (!transferCache.has(item.src)) {
      transferCache.set(item.src, probeColorTransfer(item.src))
    }
    item.colorTransfer = transferCache.get(item.src) ?? 'unknown'
    // Derived by prepareSdrPass only; a stray project.json field must not
    // change the HDR pass's conversion.
    delete item.gradeFrom
    delete item.alphaGrade
    delete item.convertTo   // prepareVideoItems' alone, likewise
  }
  for (const item of videoItems) {
    if (!audioCache.has(item.src)) {
      audioCache.set(item.src, fileHasAudio(item.src))
    }
    item.hasAudio = audioCache.get(item.src)
  }
}

/**
 * Steps 3 to 4b for one pass, mutating the items: normalize each video item into
 * `targetFor(item)`, strip extra audio streams, run remove_bg, then probe the
 * file each item will actually decode (display size, alpha, and its transfer
 * again). The HDR pass passes `() => projectColorSpace`, which is exactly what
 * main() ran here before PV42; the SDR pass passes a per-layer target (see
 * prepareSdrPass).
 *
 * @param {object[]} videoItems  collectAllItems' video items, stamped by stampSourceProbes
 * @param {(item: object) => string} targetFor  the colour space to normalize an item into
 * @param {object} opts
 * @param {object} opts.settings         the project's settings (lazy normalize)
 * @param {string} opts.workspaceDir     where remove_bg writes
 * @param {Map}    [opts.transferCache]  path → transfer, shared with stampSourceProbes
 * @param {string|null} [opts.timingLabel]  when set, each normalize call logs its duration
 * @param {object|null} [opts.background]  backgroundClips': with it, a clip serve is still converting is read as it is,
 *   and stamped `convertTo`, the space the encoder brings it to
 */
async function prepareVideoItems(videoItems, targetFor,
  { settings, workspaceDir, transferCache = new Map(), timingLabel = null, background = null }) {
  // 3. Normalize non-conformant video items to their target (parallel, cap=2)
  //    Cap matches materialize_cut.py's libx264 worker count — memory-heavy at 4K.
  //    Requires normalizeIfNeeded to be async (see below) — pMap with a sync mapper
  //    runs sequentially.
  //
  //    Skip remove_bg outputs (nobg_src). collectAllItems swaps `item.src` to
  //    `item.nobg_src` for items with remove_bg: true so downstream stages read
  //    the alpha-channel ProRes file directly. Those nobg files are render-only
  //    artifacts (yuva* pix_fmt, BT.709 SDR) — running them through the
  //    HLG/PQ normalize path fails (libx265 can't open with the resulting
  //    pix_fmt + transfer combination) and would be wrong even if it worked
  //    (we don't want to lose the alpha channel).
  const NORMALIZE_WORKERS = 2
  const direct = clipsReadDirectly(videoItems, targetFor, { settings, background })
  for (const src of direct) log(`${basename(src)} is still being converted: this export reads the original`)
  await pMap(videoItems, async (item) => {
    if (item.remove_bg && item.nobg_src && item.src === item.nobg_src) return
    // Lazy normalize: a pre-built normalizedSrc cache already conforms — skip the
    // python spawn. collectAllItems already substituted it as item.src and
    // rebased inPoint. Without a cache (lazy or eager), fall through to normalize.
    if (shouldSkipNormalize(settings, item)) return
    const target = targetFor(item)
    if (direct.has(item.src)) {
      item.convertTo = target
      return
    }
    // tonemapped: this item's own probed transfer is HDR and the target is
    // SDR: the one case normalizeIfNeeded's ffmpeg chain (via lib.normalize)
    // actually runs the HDR→SDR Montaj Vivid LUT. Mirrors the Python sites'
    // `is_hdr(detect_from_transfer(...)) and color_space == "sdr_bt709"` check.
    const tonemapped = isHdr(detectFromTransfer(item.colorTransfer)) && target === 'sdr_bt709'
    // sdrStretch: an SDR source into an HDR target (lib.normalize's stretch at
    // 203 nits). Mirrors the Python sites' `sdr_stretch`.
    const sdrStretch = !isHdr(detectFromTransfer(item.colorTransfer)) && isHdr(target)
    const startedAt = Date.now()
    const normalizedPath = await normalizeIfNeeded(item.src, target, tonemapped,
      { untaggedSource: item.colorTransfer === 'unknown', sdrStretch })
    // Every call, changed path or not: a normalize killed at normalizeIfNeeded's
    // stall falls back to the unconformed source (normalizeIfNeeded logs the
    // failure), and this line is the one place its duration shows.
    if (timingLabel) {
      log(`${timingLabel}: normalized ${basename(item.src)} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
    }
    if (normalizedPath !== item.src) {
      log(`normalized ${item.src.split('/').pop()} → ${normalizedPath.split('/').pop()}`)
      item.src = normalizedPath
    }
  }, NORMALIZE_WORKERS)

  // 3b. Strip extra (non-AAC) audio streams via stream-copy. iPhone .MOV files
  //     ship TWO audio streams: stream 1 = clean stereo AAC, stream 2 = APAC
  //     (Apple Positional Audio Codec, codec_name=unknown). Even when our
  //     filter graph only references [idx:a:0] (the AAC), ffmpeg's demuxer
  //     still reads the apac packets, and under certain timing / memory
  //     conditions those packets contaminate the AAC decoder context —
  //     producing AAC bitstream output that decodes with "Prediction is not
  //     allowed in AAC-LC" / "channel element X.Y is not allocated" /
  //     "Reserved bit set" errors at concat time, eventually aborting with
  //     "Rematrix is needed between N channels and stereo". The contamination
  //     is non-deterministic — sometimes the same input renders cleanly,
  //     sometimes it produces 400+ decode errors per segment.
  //
  //     Defensive fix: produce a `_audioclean.mov` per source that contains
  //     only video + the first audio stream (`-map 0:v -map 0:a:0 -c copy`).
  //     Stream-copy, no re-encode, ~1s per clip. After this runs, encode-segment
  //     reads a file that ffmpeg cannot possibly mis-demux because the apac
  //     stream literally does not exist in the input. Eliminates the class.
  await pMap(videoItems, async (item) => {
    if (item.remove_bg && item.nobg_src && item.src === item.nobg_src) return
    const cleanPath = await stripExtraAudioStreams(item.src, item.convertTo ? background.scratch : null)
    if (cleanPath !== item.src) {
      log(`audio-stripped ${item.src.split('/').pop()} → ${cleanPath.split('/').pop()}`)
      item.src = cleanPath
    }
  }, NORMALIZE_WORKERS)

  // 4. Run remove_bg on any video items that need it
  await processVideoItems(videoItems, workspaceDir)

  // 4b. Probe each video item's display size and alpha, once per unique source,
  //     the same pre-probe idiom as stampSourceProbes. It runs HERE rather than
  //     beside that because it must read the FINAL `item.src`:
  //     normalize (3), the audio strip (3b) and remove_bg (4) can each swap it,
  //     and remove_bg's swap is to the alpha file whose alpha this records.
  //     encode-segment.js reads these to decide whether a video's decrease-fit
  //     leaves bars that must be transparent (see buildVideoItemFilterParts).
  //     Stored on probed* fields, never on sourceWidth/sourceHeight: those are
  //     project-authored and gate the sourceCrop step. A failed probe stamps
  //     nulls, and the encoder then emits its opaque-pad string unchanged.
  //
  //     colorTransfer is re-stamped here for the same reason. The encoder
  //     converts every item whose transfer differs from the project's, so it
  //     must see the transfer of the file it decodes (and the SDR pass takes
  //     its grade key from this stamp; see prepareSdrPass). Normalize hands an HLG
  //     source in an SDR project a master already graded through the Montaj
  //     Vivid LUT; the source's stale `arib-std-b67` sent that master through
  //     the LUT a second time (orange skin, neon colours) while sample_frame,
  //     which decodes the same master untouched, looked right. Pinned by
  //     test/hdr-normalize-parity.integration.test.mjs. A normalize that failed
  //     leaves the HDR source in place, and the encoder still converts it.
  const geometryCache = new Map()
  for (const item of videoItems) {
    if (!geometryCache.has(item.src)) {
      geometryCache.set(item.src, probeVideoGeometry(item.src))
    }
    const geom = geometryCache.get(item.src)
    item.probedWidth  = geom?.width  ?? null
    item.probedHeight = geom?.height ?? null
    item.probedAlpha  = geom?.alpha  ?? null
    item.probedPixFmt = geom?.pixFmt ?? null
    if (!transferCache.has(item.src)) {
      transferCache.set(item.src, probeColorTransfer(item.src))
    }
    item.colorTransfer = transferCache.get(item.src) ?? 'unknown'
  }
  stampCutoutMatrices(videoItems, transferCache)
}

/**
 * The SDR pass's project and items (PV42), ready to compose at sdr_bt709.
 *
 * Starts from the pristine project, never the HDR pass's mutated one, forces
 * sdr_bt709, and replaces each video item with its SDR layer (applySdrLayers):
 * sdr-layer.js's sdrLayerFor is the one place that decides whether a layer is
 * graded, and an SDR-origin item may come back on its SDR original with its HDR
 * conversion cache dropped. Then 5.5.5's repointStaleUntaggedMasters (this is
 * an SDR project now, so a stale unmarked SDR master is rebuilt as it would be
 * in one) and collectAllItems.
 *
 * What each layer is prepared into:
 *   - HDR origin: the project's HDR space, exactly as the HDR pass conformed it,
 *     so both passes decode the same file (a cache hit after the HDR pass). An
 *     HLG clip in a PQ project is converted to PQ here too. Never tone-mapped by
 *     normalize: the grade runs in the segment encoder, after scale. A file that
 *     is already SDR (an HLG clip whose normalizedSrc is a graded SDR master) is
 *     conformed as SDR instead: stretching it into HDR only for the encoder to
 *     grade it back down would grade it twice.
 *   - SDR origin: sdr_bt709, which only conforms (GOP, an untagged file read as
 *     BT.709) and never converts colour.
 *   - a cutout: as the HDR pass prepares it (remove_bg; normalize skips it).
 *
 * After preparation, when 4b has re-stamped colorTransfer from the file each
 * item decodes, every item gets `gradeFrom` (gradeKeyFor: the Vivid source key,
 * or null for no grade) and `alphaGrade` (a cutout of HDR footage). The key is
 * never taken from a probe made before normalize.
 *
 * `prepare` (default: every item) picks the video items that are probed,
 * prepared and graded; the rest are returned as collectAllItems made them.
 * glass-plate.js passes it to prepare only the clips under one item's range.
 */
async function prepareSdrPass(pristineProject, { projectColorSpace, workspaceDir, prepare = null, background = null }) {
  const { project, imageItems, videoItems, toPrepare, targetFor, transferCache } =
    planSdrPass(pristineProject, { projectColorSpace, prepare })

  // A remove_bg item with no cached cutout has nothing to grade as a cutout, so
  // the SDR export shows it as its plain source: say so rather than diverge quietly.
  for (const item of toPrepare) {
    if (item.remove_bg && !item.nobg_src) {
      log(`WARNING: ${basename(item.src)} has remove_bg but no nobg_src; it is rendered ungraded in the SDR export`)
    }
  }

  await prepareVideoItems(toPrepare, targetFor,
    { settings: project.settings, workspaceDir, transferCache, timingLabel: 'SDR pass', background })

  for (const item of toPrepare) {
    const layer = item[SDR_LAYER]
    item.gradeFrom  = gradeKeyFor(layer, item.convertTo ? specFor(item.convertTo).transferValues[0] : item.colorTransfer)
    item.alphaGrade = layer.cutoutKey !== null
  }
  return { project, imageItems, videoItems }
}

/**
 * The SDR pass's project, items and per-item target, before anything is
 * prepared: prepareSdrPass's first half, shared with the disk estimate
 * (planDisk). Reads only (probes). See prepareSdrPass for what each layer is
 * prepared into.
 */
function planSdrPass(pristineProject, { projectColorSpace, prepare = null }) {
  const project = cloneSharingSceneText(pristineProject)
  project.settings = { ...(project.settings ?? {}), colorSpace: 'sdr_bt709' }
  applySdrLayers(project)
  repointStaleUntaggedMasters(project)
  const { imageItems, videoItems } = collectAllItems(project)
  const toPrepare = prepare ? videoItems.filter(prepare) : videoItems

  const transferCache = new Map()
  stampSourceProbes(toPrepare, transferCache)

  const targetFor = (item) => {
    const layer = item[SDR_LAYER]
    const hdrOrigin = layer.grade && layer.cutoutKey === null
    return hdrOrigin && isHdr(detectFromTransfer(item.colorTransfer)) ? projectColorSpace : 'sdr_bt709'
  }
  return { project, imageItems, videoItems, toPrepare, targetFor, transferCache }
}

/**
 * Replace each video item on an enabled track of `project` with its SDR layer's
 * item (sdrLayerFor), carrying the layer under SDR_LAYER.
 */
function applySdrLayers(project) {
  const deps = probingEachOnce()
  replaceVideoItems(project, (item) => {
    const layer = sdrLayerFor(item, deps)
    layer.item[SDR_LAYER] = layer
    return layer.item
  })
}

/**
 * The items of an HDR project whose picture needs no HDR (resolvePictureColorSpace `downgraded`), collected anew: a clip
 * SDR by origin plays from the file it came as. Its conversion into the project's HDR space is only a cache, and graded
 * back to SDR it is darker than the clip: by 9 to 42 of 255 on average in four real ones (measured 2026-12-26).
 *
 * Everything else stays: a clip HDR by origin, which is not on screen here, one whose cache is SDR already, and one that
 * cannot be read, for which the export must not fail when only its place on the timeline is known.
 */
function sdrClipsAsTheyCame(projectJson, transferCache) {
  const deps = probingEachOnce()
  replaceVideoItems(projectJson, (item) => {
    try {
      const { item: own, grade } = sdrLayerFor(item, deps)
      const converted = item.normalizedSrc && isHdr(detectFromTransfer(deps.probe(item.normalizedSrc).transfer))
      return !grade && (converted || own.src !== item.src) ? own : item
    } catch {
      return item
    }
  })
  const items = collectAllItems(projectJson)
  stampSourceProbes(items.videoItems, transferCache)
  stampCutoutMatrices(items.videoItems, transferCache)
  return items
}

/** sdrLayerFor's `deps` with one ffprobe per distinct path, not one per item. */
function probingEachOnce() {
  const probed = new Map()
  return {
    ...defaultDeps,
    probe: (path) => {
      if (!probed.has(path)) probed.set(path, probeMedia(path))
      return probed.get(path)
    },
  }
}

/**
 * Give each video item on an enabled track of `project` to `replace`. Disabled
 * tracks render nothing and are left alone. Rewrites project.tracks, keeping its
 * shape; `replace` must not mutate the raw items.
 */
function replaceVideoItems(project, replace) {
  if (!Array.isArray(project.tracks)) return
  const each = (item) => (item?.type === 'video' ? replace(item) : item)
  project.tracks = project.tracks.map((track) => {
    if (Array.isArray(track)) return track.map(each)
    if (track && Array.isArray(track.items) && track.enabled !== false) {
      return { ...track, items: track.items.map(each) }
    }
    return track
  })
}

/**
 * The output frame size: settings.resolution when set, otherwise the coded size
 * of the first video item's prepared file, otherwise the design canvas.
 */
function outputSize(settings, videoItems, renderWidth, renderHeight) {
  let width  = settings.resolution?.[0] ?? renderWidth
  let height = settings.resolution?.[1] ?? renderHeight
  if (!settings.resolution) {
    const firstVideo = [...videoItems].sort((a, b) => a.trackIdx - b.trackIdx)[0]
    if (firstVideo) {
      // The converted file is upright; the original of a clip read before its conversion may lie on its side.
      const upright = firstVideo.convertTo && firstVideo.probedWidth > 0
      const dims = upright ? [firstVideo.probedWidth, firstVideo.probedHeight] : probeVideoDimensions(firstVideo.src)
      if (dims) { [width, height] = dims }
    }
  }
  return [width, height]
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Return [width, height] of the first video stream in a file, or null on error. */
function probeVideoDimensions(filePath) {
  const result = spawnSync(FFPROBE, [
    '-v', 'quiet', '-print_format', 'json', '-show_streams', filePath,
  ], { encoding: 'utf8', timeout: 30_000 })
  if (result.status !== 0) return null
  try {
    const streams = JSON.parse(result.stdout).streams ?? []
    const video = streams.find(s => s.codec_type === 'video')
    if (video?.width && video?.height) return [video.width, video.height]
  } catch {}
  return null
}

// probeColorTransfer lives in derive-sdr.js, which render.js no longer uses for
// the SDR rendition (PV42: it is composed per layer, 7b) but which keeps this
// read: one implementation beats two copies of the trailing-comma workaround its
// doc comment explains.

// ---------------------------------------------------------------------------
// Segment collection: Puppeteer segments (overlay + captions)
// ---------------------------------------------------------------------------

// An overlay's id is project.json text, and it names the overlay's segment file: `a/../../x` wrote that file
// (and its chunks) outside the segments dir (§563). A plain file-name id keeps the name it always had; any other
// takes the item's index, a name a plain id cannot produce (one dash, not two). The pattern lives in the
// function, not a module const: the CLI block near the top runs a render before this line is ever reached.
function overlaySegmentPath(segDir, trackIdx, itemIdx, id) {
  const name = /^[A-Za-z0-9._-]+$/.test(String(id)) ? `overlay-${trackIdx}--${id}` : `overlay-${trackIdx}-${itemIdx}`
  const path = join(segDir, `${name}.mkv`)
  if (resolve(dirname(path)) !== resolve(segDir)) throw new Error(`overlay segment path left the segments dir: ${path}`)
  return path
}

function collectPuppeteerSegments(projectJson, fps, width, height, segDir) {
  const specs = []
  const look3d = look3dOf(projectJson.settings)
  const look3dQuality = look3dQualityOf(projectJson.settings)
  const look3dDenoise = look3dDenoiseOf(projectJson.settings)
  // Quantize every spec time to the frame grid so it matches the segment
  // planner's quantization (segment-plan.js). Without this the overlay's
  // startSeconds/endSeconds disagree with the segment boundaries that display
  // it, off by up to half a frame — the compose-time seek (`segStart -
  // ov.startSeconds`) goes negative on the first segment of the overlay and the
  // frameCount over-shoots by one frame, producing a stray trailing frame the
  // segment never displays.
  const quantize = t => Math.round(t * fps) / fps
  const totalSecs = quantize(getTotalDurationSeconds(projectJson))

  // EVERY enabled track, tracks[0] included. The `item.type === 'overlay'`
  // test below is what keeps footage out of the Puppeteer path, so scanning
  // track 0 picks up its overlays without touching its video or images —
  // those still belong to `collectAllItems`.
  //
  // This used to be `.slice(1)`, on the assumption that tracks[0] is always
  // primary footage. That holds for a filmed edit and fails outright for an
  // agent-authored one: the animations workflow emits projects that are ONE
  // track of nothing but overlays. Those collected zero overlay segments, so
  // the render composited nothing and reported success over an empty output.
  //
  // `trackIdx` shifts by one for overlays that were already on tracks[1+], but
  // it only ever reaches a spec's id and its segment filename — both per-run,
  // and the segment dir is wiped at the start of every render. It is NOT the
  // overlay z-order: since §308 P3 overlays stack among the clips by their
  // `layerTrack` (the track's position in the editor's order, stamped below),
  // which segment-plan.js and sample-frame.js read.
  const overlayTracks = enabledTrackItems(projectJson)
  // §308 P3: where each track stacks, the editor's order (timeline-core
  // `trackLayerPositions`): segment-plan.js layers overlays and clips by it.
  const layerOf = trackLayerPositions(trackItems(projectJson))
  for (let trackIdx = 0; trackIdx < overlayTracks.length; trackIdx++) {
    const track = overlayTracks[trackIdx]
    // Specs this track just produced, keyed by the item's OWN id (not the
    // compound `overlay-${trackIdx}--${item.id}` spec id) — that's the id
    // `transitionPairs` below hands back on `pair.to`.
    const specsById = new Map()
    for (const [itemIdx, item] of (track ?? []).entries()) {
      if (item.type === 'overlay') {
        const startSeconds = quantize(item.start)
        const endSeconds   = quantize(item.end)
        const frameCount   = Math.round((endSeconds - startSeconds) * fps)
        const spec = {
          id:            `overlay-${trackIdx}--${item.id}`,
          componentPath: overlayTemplatePath(item),
          props:         item.props ?? {},
          offsetX:       item.offsetX ?? 0,
          offsetY:       item.offsetY ?? 0,
          scale:         item.scale   ?? 1,
          // Per-axis siblings beside `scale`, never instead of it, and only as
          // AUTHORED (undefined when absent): everything downstream of this
          // spec (bundleComponent's bake, the rSeg descriptor,
          // buildOverlayFilterParts) resolves an axis as `scaleX ?? scale ?? 1`
          // itself. A default stamped here made every overlay look per-axis, and
          // geometryAt then froze one that keyframes only `scale`.
          scaleX:        item.scaleX,
          scaleY:        item.scaleY,
          rotation:      item.rotation ?? 0,
          opacity:       item.opacity ?? 1,
          // Opaque only over the whole canvas (`isOpaqueCover`, shared with
          // the editor). This flag picks the capture (no alpha, page background
          // kept), marks an HDR card and gates the footage, so a scaled photo
          // marked opaque must read false here: it composites over the footage
          // like any other overlay and needs its alpha.
          opaque:        isOpaqueCover(item),
          // §309: an opaque overlay that is not at full opacity for its whole
          // life (a static opacity under 1, or an opacity key below it) shows
          // what is beneath while it fades, so its capture keeps an alpha plane
          // (`captureOptionsFor`). The segment planner culls the footage only
          // where it is at 1. Absent otherwise, so nothing else changes.
          ...(isOpaqueCover(item) && !opaqueReplacesPicture(item) ? { fades: true } : {}),
          // §308 P3: the overlay's track in the editor's stacking order.
          layerTrack:    layerOf[trackIdx],
          // §377: a 3D stage (a scene item, or an older project's own stage
          // overlay) averages its motion blur in its page. Absent otherwise.
          ...(isThreeStageOverlay(item, overlayTemplatePath(item)) ? { scene3d: true } : {}),
          // 3D36: a full 3D shot (opaque, covering the picture) in a project whose 3D look is 'cinematic' is
          // rendered by the path-tracing host (scene3d-host.js). Absent otherwise, so nothing else changes.
          // look3dDenoise: false only when the project turns the host's segment filter off (look3dDenoiseOf).
          ...(look3d === LOOK3D_CINEMATIC && isThreeStageOverlay(item, overlayTemplatePath(item))
            && isOpaqueCover(item) && opaqueReplacesPicture(item)
            ? { cinematic: true, look3dQuality, ...(look3dDenoise ? {} : { look3dDenoise: false }) } : {}),
          googleFonts:   item.googleFonts ?? [],
          // Keyframes drive BOTH ends of the render: bundleComponent bakes the
          // animated transform into the capture, and buildOverlayFilterParts
          // then composites that capture full-canvas instead of positioning it
          // (see both for why). Spread conditionally, NOT defaulted to `[]` —
          // an item that animates nothing must leave the key absent so it
          // reaches the un-baked shim and the byte-identical filter graph.
          ...(item.keyframes?.length ? { keyframes: item.keyframes } : {}),
          frameCount,
          fps,
          startSeconds,
          endSeconds,
          outputPath:    overlaySegmentPath(segDir, trackIdx, itemIdx, item.id),
          width,
          height,
        }
        specs.push(spec)
        specsById.set(item.id, spec)
      }
      // image and video types → handled by collectAllItems, not Puppeteer
    }

    // An opaque overlay that is the INCOMING side of a crossfade needs an alpha
    // capture — see `captureOptionsFor` (renderer.js) for why. Derived here from
    // the same `transitionPairs` the editor and the resolver use, so render can
    // never disagree with them about which item is the incoming one.
    //
    // Fed the RAW (un-quantized) item start/end, filtered to this track's
    // `overlay`-type items only — exactly what the editor's own
    // `computeVisualCrossfade` passes (timeline-model.ts), so render's pairing
    // decision can never diverge from the one that derived the fade in the
    // first place.
    const overlayItems = (track ?? []).filter(it => it.type === 'overlay')
    for (const pair of transitionPairs(overlayItems)) {
      const toSpec = specsById.get(pair.to.id)
      if (toSpec && toSpec.opaque) toSpec.transitionTo = true
    }
  }

  // Captions: top-level projectJson.captions object (unchanged from v0.1).
  // The template, props and fonts come from caption-spec.js, shared with
  // sample-frame.js so a sampled frame draws the captions the export draws.
  const caption = captionOverlayFields(projectJson.captions)
  if (caption) {
    const frameCount = Math.round(totalSecs * fps)
    specs.push({
      id:            'captions',
      componentPath: caption.componentPath,
      props:         caption.props,
      googleFonts:   caption.googleFonts,
      frameCount,
      fps,
      startSeconds:  0,
      endSeconds:    totalSecs,
      outputPath:    join(segDir, 'captions.mkv'),
      width,
      height,
      isCaption:     true,
    })
  }

  // NOTE: The old schema had a tracks[type=caption] fallback block here. It has been
  // removed — `tracks` may be on disk in either the legacy array-of-arrays shape
  // or the object shape; `trackItems()` absorbs the difference.

  return specs
}

// ---------------------------------------------------------------------------
// Direct items: image and video items from all tracks (no Puppeteer)
// ---------------------------------------------------------------------------

// DROPPED_PREVIEW_FIELDS is declared near the top of the file, beside
// EXPORT_MODES, not here — see the comment there for what it drops, why, and
// why its position (ahead of the `if (isMain)` CLI block) is load-bearing.

// Shallow-copies obj and deletes `fields` from the copy. Used to build the
// passthrough item literal below without mutating the source item.
function omitFields(obj, fields) {
  const copy = { ...obj }
  for (const field of fields) delete copy[field]
  return copy
}

function collectAllItems(projectJson) {
  const imageItems = []
  const videoItems = []

  const tracks = enabledTracks(projectJson)
  // §308 P3: each clip's track in the editor's stacking order (timeline-core
  // `trackLayerPositions`), beside its JSON `trackIdx`. The planner stacks by
  // it; `trackIdx` stays what pairs crossfades and names the track.
  const layerOf = trackLayerPositions(trackItems(projectJson))
  for (let trackIdx = 0; trackIdx < tracks.length; trackIdx++) {
    const track = tracks[trackIdx]
    // The object this collector emitted for each SOURCE item on this track, so
    // the crossfade pass below can stamp the emitted copies. Keyed by the source
    // item because that is what `transitionPairs` hands back on `pair.from` /
    // `pair.to` — the same indirection collectPuppeteerSegments uses for the
    // opaque-overlay `transitionTo` flag.
    const emitted = new Map()
    for (const item of track.items ?? []) {
      const passthrough = omitFields(item, DROPPED_PREVIEW_FIELDS)
      const geometryDefaults = {
        offsetX: item.offsetX ?? 0,
        offsetY: item.offsetY ?? 0,
        scale:   item.scale   ?? 1,
        // `scaleX`/`scaleY` are NOT defaulted here: `passthrough` carries them
        // only when the item has them, and every reader in encode-segment.js
        // resolves `scaleX ?? scale ?? 1` itself (geometryFor/geometryAt). A
        // default stamped here made every item look as if it had authored
        // per-axis values, and whether one is authored is exactly what decides
        // if a keyframed uniform `scale` moves the box (geometryAt, and
        // animatedGeometry's mirror of it). Stamped, a legacy clip's `scale`
        // animation had to be read ahead of the per-axis values, which then
        // stretched a per-axis band (scaleX 1, scaleY 0.316) to a canvas-aspect box.
        opacity: item.opacity ?? 1,
      }
      if (item.type === 'image') {
        const emit = { ...passthrough, ...geometryDefaults, fit: item.fit ?? 'cover', trackIdx, layerTrack: layerOf[trackIdx] }
        imageItems.push(emit)
        emitted.set(item, emit)
      } else if (item.type === 'video') {
        // Prefer the normalizedSrc cache when present (and not on the nobg
        // path). A normalizedSrc cache covers [normalizedInPoint, normalizedInPoint + duration]
        // of the original and plays from time 0. When we substitute it we must
        // rebase inPoint and outPoint by the cache origin so encode-segment seeks
        // to the right position inside the short cache file (actualIn = inPoint +
        // seekOffset). The cache origin is `normalizedInPoint ?? inPoint ?? 0`
        // (legacy clips without normalizedInPoint assumed origin == inPoint → rebase
        // to 0, which is reproduced by the fallback). The nobg_src path is NOT
        // a normalized cache and must keep the original inPoint/outPoint unchanged.
        //
        // ── SP2 T8: the arithmetic above moved ───────────────────────────────
        //
        // That whole computation now lives once, in `@bycrux/timeline-core`'s
        // `sourceWindow(item, 'render')` (src/source-window.js), shared with the
        // editor preview so the two engines can no longer drift apart — this used
        // to be duplicated by hand in useVideoPlayback.ts and the copies had
        // already diverged. The comment above stays because it records a real
        // production bug (Bug A: a start-trim after the cache was built), and the
        // resolver reproduces the reasoning verbatim next to the branch that
        // implements it. Two copies of a bug's history is cheap; zero is how the
        // bug comes back.
        //
        // The `'render'` variant is load-bearing. Preview and render legitimately
        // disagree on src precedence — render never loads `nobg_preview_src` and
        // only loads `nobg_src` when `remove_bg` is actually on — so the resolver
        // is variant-aware rather than unifying them, which would change render
        // output. See KNOWN-DIVERGENCES.md `nobg-precedence`.
        //
        // SANCTIONED BEHAVIOR CHANGE (the only one in this swap): the origin's
        // `?? 0` tail. The line this replaced read `item.normalizedInPoint ??
        // item.inPoint` with no tail, so an item carrying a normalizedSrc but
        // NEITHER origin field computed `undefined - undefined` = NaN and sent it
        // to ffmpeg's `-ss` (encode-segment.js:216's `?? 0` does not catch it —
        // NaN is not nullish). A missing origin means origin 0. The editor always
        // had the tail; render now matches. Pinned by render-helpers.test.mjs and
        // by timeline-core's fixtures/nan-case.json.
        //
        // NOT changed, deliberately: `src` may still be `undefined` here for an
        // item with neither `src` nor `normalizedSrc`. The render variant has no
        // `?? ''` tail (preview does), because `''` and `undefined` fail
        // DIFFERENTLY downstream and such an item is unrenderable either way.
        // Same for the `undefined === undefined` quirk that makes that item count
        // as "using the cache". Both are ported verbatim; making render total is a
        // behavior change with its own plan.
        //
        // Guarded permanently by test/encode-args-golden.test.mjs, which runs this
        // function + planSegments + encodeSegment(...,{_dryRun:true}) over the
        // shared corpus and deep-equals the result against goldens captured from
        // the pre-SP2 pipeline.
        const { src, inPoint, outPoint } = sourceWindow(item, 'render')
        // Track-wide volume/mute folded in here — the one fold point the
        // render path needs. `effectiveItemAudio` multiplies volume (never
        // replaces, so a clip an editor already turned down stays
        // proportionally quieter under a track pulled down too) and ORs mute
        // (either one silences it). Formula and rationale:
        // project-tracks.js's effectiveItemAudio; feature background:
        // docs/plans/2026-08-21-track-skip.md ("F1 · Track-wide volume and
        // mute").
        const { volume, muted } = effectiveItemAudio(track, item)
        const emit = {
          ...passthrough,
          ...geometryDefaults,
          trackIdx,
          layerTrack: layerOf[trackIdx],
          // This object used to be built field-by-field from a hand-written
          // whitelist — and a field left off it was dropped silently, with no
          // type error, before it ever reached encode-segment.js. That
          // shipped as a real production bug twice: once for `sourceCrop` &
          // friends, once for image `fit`. It's built as a spread now —
          // `{...item, <overrides>}` minus DROPPED_PREVIEW_FIELDS — so a
          // field nobody's written an explicit line for here still reaches
          // encode-segment.js instead of silently vanishing. Only the fields
          // below are the explicit part: src/inPoint/outPoint (transformed by
          // sourceWindow), volume/muted (folded by effectiveItemAudio),
          // trackIdx (synthesized above), and the geometry/remove_bg
          // defaults. Unknown fields flow; transforms and drops are the
          // explicit part. Do not add sourceCrop/sourceWidth/sourceHeight/
          // nobg_src/normalizedSrc to DROPPED_PREVIEW_FIELDS — those are
          // render inputs (crop geometry and cache substitutes), not preview
          // artifacts; only proxySrc and nobg_preview_src belong on that
          // list. One newly-passed-through field the encoder actually reads
          // today: `type` -- encode-segment.js's isImageItem() checks
          // `item.type === 'image'` before falling back to a filename-
          // extension regex, so an image whose `src` lacks a recognised
          // extension (`.avif`, `.heic`, an extensionless cache path, a URL
          // with a query string) now correctly routes to the image filter
          // path, where it previously fell through to the video one.
          src,
          // `inPoint` is already in the CHOSEN src's coordinates. Paired with
          // `start` (passed through from `item`) it is exactly the input
          // encode-segment.js:216-218 needs: `actualIn = inPoint + max(0,
          // segStart - start)`, which is the resolver's `seekTime(item,
          // segStart, 'render')` written out by hand.
          inPoint,
          // null normalizes to undefined here (source-window.js:221); no render
          // consumer reads this field today.
          outPoint,
          remove_bg: item.remove_bg ?? false,
          // The item's own source, kept past the swap to nobg_src so the cut-out's
          // matrix can be judged against it (stampCutoutMatrices, §625).
          ...(item.remove_bg ? { cutoutOrigSrc: item.src } : {}),
          muted,
          volume,
          // Per-clip playback speed (montaj/speed feature). Not defaulted here —
          // encode-segment.js treats a missing/undefined speed as 1 (no-op), so
          // forwarding the raw value (possibly undefined) is correct. The
          // spread already carries `item.speed` through; this override keeps
          // the "not defaulted" contract visible in the diff rather than
          // relying on spread behavior alone.
          speed: item.speed,
        }
        videoItems.push(emit)
        emitted.set(item, emit)
      }
    }

    // ── Clip crossfades, derived per track ────────────────────────────────
    //
    // Derived from the SAME `transitionPairs` the editor's
    // `computeVisualCrossfade` and the resolver's `crossfadesAt` use, so render
    // can never disagree with either about which items are paired. Fed the RAW
    // source items, exactly as the overlay `transitionTo` pass above does.
    //
    // PER TRACK, and CLIPS ONLY (`image`/`video`). Two items on different tracks
    // are stacked, not sequenced, so blending them would be meaningless; and an
    // overlay's crossfade is already real `opacity` keyframe data baked into the
    // Puppeteer capture, so stamping one here would apply the fade twice. Both
    // rules are activation.js's `crossfadesAt`, reproduced.
    //
    // ── TWO FIELDS NAMED `crossfade`, AND THEY ARE NOT THE SAME SHAPE ──────
    //
    //   render (here):       { role, start, end }  — the pair's TIMELINE SPAN
    //   resolver:            { role, p }           — progress AT ONE INSTANT
    //                                                (activation.js's ItemCrossfade)
    //
    // They differ because the two paths are asked different questions. The
    // resolver answers for a single instant — preview's playhead, sample_frame's
    // requested time — so a scalar `p` is the whole answer and recomputing it
    // costs one call. Render fans ONE item object across MANY segments:
    // `planSegments`'s `activeIn` hands every segment the same objects (it
    // "preserves input order and object identity"), so there is no such thing as
    // "the" progress for this item and a scalar would be wrong in every segment
    // but one. The span is the segment-invariant fact, and encode-segment.js's
    // `crossfadeIn` derives `p0`/`p1` from the segment it is actually handed.
    //
    // Do NOT "unify" these by copying one shape onto the other path. Give the
    // render item a scalar `p` and every segment past the first renders the
    // wrong frame; give the resolver a span and every consumer has to redo the
    // clamp it already does. Same name, same concept, different question.
    //
    // Written on EVERY clip, `null` when it is not transitioning, so this field
    // is authoritative rather than something a hand-authored project item could
    // leak through the passthrough spread.
    //
    // A clip in TWO pairs back to back (A→B then B→C: the incoming side of one,
    // the outgoing side of the next) carries BOTH spans, as an array; the
    // segment decides which one it is in (encode-segment.js `crossfadeIn`). A
    // single stamp let the second pair overwrite the first, and the export
    // hard-cut A→B, picture and sound, while the preview blended it (§195). A
    // clip in one pair keeps the plain object, so every existing graph is
    // byte-identical.
    const clips = (track.items ?? []).filter(it => it.type === 'image' || it.type === 'video')
    const spans = new Map()
    const stamp = (emit, cf) => {
      if (!emit) return
      if (!spans.has(emit)) spans.set(emit, [])
      spans.get(emit).push(cf)
    }
    for (const pair of transitionPairs(clips)) {
      stamp(emitted.get(pair.from), { role: 'from', start: pair.start, end: pair.end })
      stamp(emitted.get(pair.to),   { role: 'to',   start: pair.start, end: pair.end })
    }
    for (const it of clips) {
      const emit = emitted.get(it)
      if (!emit) continue
      const list = spans.get(emit)
      emit.crossfade = !list ? null : list.length === 1 ? list[0] : list
    }
  }

  return { imageItems, videoItems }
}

// Whether the normalize pre-pass can skip this item. Under lazy normalization a
// pre-built normalizedSrc cache already conforms to the project color space, so
// re-running normalize would be wasted work (and collectAllItems has already
// substituted it as item.src). When lazy but no cache exists, we must NOT skip
// — fall through to normalizeIfNeeded so the source still gets conformed. Eager
// mode (settings.normalize absent) never skips: behaviour is identical to before.
function shouldSkipNormalize(settings, item) {
  return settings.normalize === 'lazy' && !!item.normalizedSrc
}

// ---------------------------------------------------------------------------
// remove_bg pre-processing
// ---------------------------------------------------------------------------

async function processVideoItems(videoItems, workspaceDir) {
  for (const item of videoItems) {
    if (item.remove_bg) {
      if (item.nobg_src && existsSync(item.nobg_src)) {
        // Already processed — reuse the existing alpha clip
        item.src = item.nobg_src
        continue
      }
      log(`running remove_bg on ${basename(item.src)}...`)
      const stem    = join(workspaceDir, 'render', basename(item.src, extname(item.src)))
      const nobgPath = `${stem}_nobg.mov`
      const result = spawnSync(PYTHON, [
        REMOVE_BG_SCRIPT,
        '--input', item.src,
        '--out',   nobgPath,
      ], { encoding: 'utf8', timeout: 600_000 })
      if (result.status !== 0) {
        fail('remove_bg_failed', `remove_bg failed for ${item.src}: ${result.stderr}`)
      }
      item.src = nobgPath
    }
  }
}

// ---------------------------------------------------------------------------
// Caption / overlay template path resolution
// ---------------------------------------------------------------------------

function overlayTemplatePath(item) {
  if (item.type === 'overlay') return resolve(item.src)
  fail('unknown_overlay_type', `Overlay type '${item.type}' is not supported. Set "type": "overlay" and provide a "src" path to a JSX file.`)
}

// ---------------------------------------------------------------------------
// Path resolution + validation
// ---------------------------------------------------------------------------

function resolveProjectPaths(projectJson, projectDir) {
  // EVERY track, including skipped ones: this mutates `item.src` in place, and
  // resolving a path for an item we then don't render costs nothing, whereas
  // leaving a skipped track's paths unresolved would surprise anything that
  // reads them later.
  for (const track of trackItems(projectJson)) {
    for (const item of track ?? []) {
      if (item.src) item.src = resolveProjectSrc(item.src, projectDir)
      // Normalise macOS narrow no-break space (\u202f) in filenames
      if (item.src) {
        const actual = resolveFilePath(item.src)
        if (actual) item.src = actual
      }
      // nobg_src and normalizedSrc are read in place of src (§563); nobg_preview_src is the editor's alone.
      for (const field of ['nobg_src', 'normalizedSrc']) {
        if (item[field]) item[field] = resolveDerivedSrc(item[field], projectDir, field)
      }
    }
  }

  for (const track of projectJson.audio?.tracks ?? []) {
    // A track without a string src is reported by validateProjectFiles, by name.
    if (!hasAudioSrc(track)) continue
    track.src = resolveProjectSrc(track.src, projectDir)
    const actual = resolveFilePath(track.src)
    if (actual) track.src = actual
  }
}

function hasAudioSrc(track) {
  return typeof track?.src === 'string' && track.src !== ''
}

/** The clear failure for an audio.tracks entry written in the video-track shape. */
function audioTrackNoSrcMessage(track, index) {
  const id = typeof track?.id === 'string' && track.id ? ` (id "${track.id}")` : ''
  const head = `audio.tracks[${index}]${id}`
  return Array.isArray(track?.items) && track.items.length > 0
    ? `${head} has items instead of src. An audio track is one file: give each file its own entry with src.`
    : `${head} has no src. Set src to the audio file's path.`
}

function validateProjectFiles(projectJson) {
  const missing = []

  // Only the tracks that will actually be rendered: a missing source file on a
  // SKIPPED track must not fail the render — leaving it out is the whole point.
  for (const track of enabledTrackItems(projectJson)) {
    for (const item of track ?? []) {
      if (item.src && !resolveFilePath(item.src)) missing.push(item.src)
    }
  }

  const audioTracks = projectJson.audio?.tracks ?? []
  audioTracks.forEach((track, i) => {
    if (!hasAudioSrc(track)) fail('invalid_audio_track', audioTrackNoSrcMessage(track, i))
    if (!resolveFilePath(track.src)) missing.push(track.src)
  })

  if (missing.length > 0) {
    fail('missing_files', `Referenced files not found:\n  ${missing.join('\n  ')}`)
  }
}

// ---------------------------------------------------------------------------
// Duration calculation
// ---------------------------------------------------------------------------

function getTotalDurationSeconds(projectJson) {
  // Enabled tracks only: skipping the track that held the last clip shortens the
  // output rather than padding it with blank tail. See docs/plans/2026-08-21-track-skip.md.
  const allItems = enabledTrackItems(projectJson).flat()
  if (allItems.length === 0) return 0
  return Math.max(...allItems.map(i => i.end ?? 0))
}

// ---------------------------------------------------------------------------
// Normalize pre-pass
// ---------------------------------------------------------------------------

/**
 * Build the deterministic normalized-master output path for `src`, mirroring
 * lib.normalize.normalized_output_path() (the one place the Python side
 * builds this name). Namespaced per color space so SDR-then-HDR re-normalize
 * doesn't collide. When `tonemapped` is true (this item's own probed
 * transfer is HDR and the project is SDR — the HDR→SDR Montaj Vivid LUT
 * chain runs) the current master look is appended (SP6b Task T3).
 */
function buildNormalizedOutputPath(src, projectColorSpace, tonemapped, sdrStretch = false) {
  // `_w203`: SDR white moved from 100 to 203 nits (PV42), so an SDR-into-HDR
  // master is named apart from any old one. Twin: lib.normalize.
  let lookSuffix = tonemapped ? `_${MASTER_LOOK}` : ''
  if (sdrStretch) lookSuffix += '_w203'
  return src.replace(/(\.\w+)$/, `_normalized_${projectColorSpace}${lookSuffix}.mp4`)
}

// ---------------------------------------------------------------------------
// SDR masters of untagged sources
// ---------------------------------------------------------------------------
//
// An untagged source (most web downloads) is BT.709 underneath. montaj up to
// 5.5.4 normalized one reading it as BT.601 and converting to bt709, and the
// segment encoder's then-untagged canvas converted it most of the way back, so
// the error mostly cancelled. The canvas is tagged now, which exposes any
// master still carrying that conversion (measured cloth patch: source
// 158/50/102, old master 149/35/98). lib/normalize.py now reads an untagged
// source as BT.709 and marks the master; a master of an untagged source
// without the mark is rebuilt, once, in place.

/** Whether `master` carries UNTAGGED_MASTER_MARKER. One ffprobe; false on any failure. */
function hasUntaggedMasterMarker(master) {
  const r = spawnSync(FFPROBE, [
    '-v', 'quiet', '-show_entries', 'format_tags=comment', '-of', 'default=nw=1:nk=1', master,
  ], { encoding: 'utf8', timeout: 30_000 })
  return r.status === 0 && r.stdout.trim() === UNTAGGED_MASTER_MARKER
}

/**
 * The source an untagged-look SDR master (`<stem>_normalized_sdr_bt709.mp4`)
 * was built from: the one video `<stem>.<ext>` beside it. null when the path is
 * not such a master or the source is missing or ambiguous (two candidates).
 */
function originalOfSdrMaster(path) {
  const name = basename(path)
  if (!name.endsWith(SDR_MASTER_SUFFIX)) return null
  const stem = name.slice(0, -SDR_MASTER_SUFFIX.length)
  let names
  try { names = readdirSync(dirname(path)) } catch { return null }
  const found = names.filter((n) => n.startsWith(`${stem}.`) && VIDEO_EXT.test(n.slice(stem.length)))
  return found.length === 1 ? join(dirname(path), found[0]) : null
}

/**
 * Send every video item that would render an unmarked SDR master of an
 * untagged source back to that source, in the in-memory project only
 * (project.json is not rewritten). The normalize pass then rebuilds the master
 * at its usual path, which heals every pointer serve holds to it. Two shapes:
 *
 *   - `normalizedSrc` (a lazy cache) built from the item's untagged `src`:
 *     dropped, so the item renders from `src` and is normalized in full.
 *   - `src` itself is the master: serve's background normalize swaps `src`
 *     onto `<stem>_normalized_sdr_bt709.mp4`. Pointed back at `<stem>.<ext>`.
 *
 * SDR projects only (or no colorSpace yet): an HDR master is never touched.
 * The probes are paid only by items that have a cache to judge, and the
 * marker only by untagged sources; an iPhone (HLG) or tagged source costs one
 * transfer probe and is left alone.
 */
/**
 * PL89d: a video item whose `normalizedSrc` is its source's recorded cache (project.sources: a source describes a whole
 * file, so its normalizedSrc is a full-source conversion) and that has no `normalizedInPoint` gets origin 0, in the
 * in-memory project only. Without an origin, sourceWindow reads a normalizedSrc as a legacy window cache starting at
 * the item's inPoint and seeks from 0 of the full file: an item the agent added with the source's normalizedSrc pasted
 * in rendered the source's start instead of its inPoint. A cache the sources do not record keeps the legacy reading.
 */
export function anchorFullSourceCaches(projectJson) {
  const full = new Map()
  for (const s of projectJson.sources ?? []) {
    if (s && typeof s.src === 'string' && typeof s.normalizedSrc === 'string') full.set(resolve(s.src), resolve(s.normalizedSrc))
  }
  if (full.size === 0) return
  for (const items of (projectJson.tracks ?? []).map((t) => (Array.isArray(t) ? t : t?.items))) {
    for (const item of items ?? []) {
      if (item?.type !== 'video' || typeof item.src !== 'string' || typeof item.normalizedSrc !== 'string') continue
      if (item.normalizedInPoint != null) continue
      if (full.get(resolve(item.src)) === resolve(item.normalizedSrc)) {
        log(`${item.id ?? 'a clip'}: ${basename(item.normalizedSrc)} is its source's full-length cache; seeking it from 0`)
        item.normalizedInPoint = 0
      }
    }
  }
}

function repointStaleUntaggedMasters(projectJson) {
  const colorSpace = projectJson.settings?.colorSpace
  if (colorSpace != null && colorSpace !== 'sdr_bt709') return
  const untagged = new Map()
  const isUntagged = (p) => {
    if (!untagged.has(p)) untagged.set(p, (probeColorTransfer(p) ?? 'unknown') === 'unknown')
    return untagged.get(p)
  }
  for (const items of enabledTrackItems(projectJson)) {
    for (const item of items ?? []) {
      if (item?.type !== 'video' || typeof item.src !== 'string') continue
      if (item.remove_bg && item.nobg_src) continue  // renders nobg_src; no master involved
      if (item.normalizedSrc && existsSync(item.src) && isUntagged(item.src)
          && !hasUntaggedMasterMarker(item.normalizedSrc)) {
        log(`not using ${basename(item.normalizedSrc)}: it was built before untagged sources were read as BT.709`)
        delete item.normalizedSrc
        delete item.normalizedInPoint
        continue
      }
      const original = originalOfSdrMaster(item.src)
      if (original && !hasUntaggedMasterMarker(item.src) && isUntagged(original)) {
        log(`${basename(item.src)} was built before untagged sources were read as BT.709; rebuilding it from ${basename(original)}`)
        item.src = original
      }
    }
  }
}

/**
 * Whether the master `out` of `src` can be reused: 'fresh' (reuse it), 'stale'
 * (an untagged source's SDR master built before the marker: rebuild it) or
 * 'missing' (absent, older than its source, or unreadable). normalizeIfNeeded's
 * idempotency cache, shared with the disk estimate (planVideoItemWrites).
 *
 * Idempotency cache: if the deterministic output already exists and is
 * fresher than the source, the previous render already paid the cost — skip
 * the python spawn entirely. Critical for legacy projects whose tracks[0]
 * srcs point at never-normalized originals: without this, every render
 * re-encodes every clip from scratch (minutes per clip on a 4K HEVC source).
 * mtime check (not just existsSync) means re-recording or replacing a source
 * file correctly invalidates the cached output.
 *
 * One more condition, for an UNTAGGED source's SDR master only: it must carry
 * UNTAGGED_MASTER_MARKER. Without it the master was built reading the source
 * as BT.601 and has that conversion baked in, so it is rebuilt, in place.
 * Every other master (tagged or HDR sources, the iPhone `_<look>` ones) is
 * reused on mtime alone and costs no probe.
 */
function normalizedMasterCache(out, src, projectColorSpace, tonemapped, { untaggedSource = false } = {}) {
  if (!existsSync(out)) return 'missing'
  try {
    const srcStat = statSync(src)
    const outStat = statSync(out)
    if (outStat.mtimeMs < srcStat.mtimeMs) return 'missing'
    if (!(untaggedSource && projectColorSpace === 'sdr_bt709' && !tonemapped)
        || hasUntaggedMasterMarker(out)) {
      return 'fresh'
    }
    return 'stale'
  } catch {
    return 'missing'
  }
}

// One conform per output path per render. prepareVideoItems runs items two at a
// time, and items cut from one clip share a src and so an `out`: without this
// each of them spawned the same encode, to the same file.
const normalizeInflight = new Map()

/** The clips whose conform failed: this export was encoded from the originals. */
export const unconverted = new Set()

/** How long the conform's temporary output may stay the same size before it is called stalled: the conform's own limit
 * (lib/normalize.py). Not less, because a finished file is written once more to put its index first (+faststart), and
 * for a long clip on a slow disk that takes minutes in which it does not grow. */
const normalizeStallMs = () => Number(process.env.MONTAJ_NORMALIZE_STALL_MS) || 600_000
/** The longest a conform may run at all, however steadily it grows. */
const normalizeCapMs = () => Number(process.env.MONTAJ_NORMALIZE_CAP_MS) || 4 * 3600_000

/** Combined size of the `${out}.tmp.*` files a conform of `out` is writing. */
function normalizeTmpBytes(out) {
  let total = 0
  try {
    const prefix = `${basename(out)}.tmp.`
    for (const name of readdirSync(dirname(out))) {
      if (!name.startsWith(prefix)) continue
      try { total += statSync(join(dirname(out), name)).size } catch { /* gone: renamed or removed */ }
    }
  } catch { /* folder unreadable: reads as no growth */ }
  return total
}

/** Every descendant pid of `root`, from one `ps` snapshot (POSIX). */
function descendantPids(root) {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 10_000 })
  const kids = new Map()
  for (const line of (r.stdout || '').split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (!pid || !ppid) continue
    if (!kids.has(ppid)) kids.set(ppid, [])
    kids.get(ppid).push(pid)
  }
  const found = []
  const queue = [root]
  while (queue.length) for (const k of kids.get(queue.shift()) || []) { found.push(k); queue.push(k) }
  return found
}

/**
 * Kill the conform and everything it spawned (its ffmpeg), then remove the temporary
 * file it leaves. By pid, not by process group: the conform stays in render.js's own
 * group so serve's cancel (which kills that group) still reaches it.
 */
function killNormalizeTree(proc, out, { platform = process.platform, run = spawnSync } = {}) {
  if (platform === 'win32') {
    // taskkill /T walks the process tree, so python's ffmpeg goes with it.
    const r = run('taskkill', ['/T', '/F', '/PID', String(proc.pid)], { timeout: 10_000 })
    if (r?.error || (r?.status ?? 0) !== 0) {
      try { proc.kill('SIGKILL') } catch { /* already gone */ }
    }
  } else {
    const pids = descendantPids(proc.pid)
    for (const pid of [...pids, proc.pid]) {
      try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
    }
  }
  try { rmSync(`${out}.tmp.${proc.pid}.mp4`, { force: true }) } catch { /* best effort */ }
}

function normalizeIfNeeded(src, projectColorSpace, tonemapped, { untaggedSource = false, sdrStretch = false } = {}) {
  const out = buildNormalizedOutputPath(src, projectColorSpace, tonemapped, sdrStretch)

  const cache = normalizedMasterCache(out, src, projectColorSpace, tonemapped, { untaggedSource })
  if (cache === 'fresh') return Promise.resolve(out)
  if (cache === 'stale') log(`rebuilding ${basename(out)}: it was built before untagged sources were read as BT.709`)

  const running = normalizeInflight.get(out)
  if (running) return running
  // A conform that failed stays remembered for this render: the next item on the
  // same src falls back at once instead of paying for the same failure again.
  const p = runNormalize(src, projectColorSpace, out)
  normalizeInflight.set(out, p)
  p.then((result) => { if (result !== src) normalizeInflight.delete(out) })
  return p
}

function runNormalize(src, projectColorSpace, out) {
  return new Promise((resolve) => {
    const proc = spawn(PYTHON, [
      '-m', 'lib.normalize',
      '--input', src,
      '--color-space', projectColorSpace,
      '--out', out,
    ], { cwd: MONTAJ_ROOT })

    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })

    // A long clip legitimately takes far longer than any fixed limit: kill only
    // when the temporary output has stopped growing, or past the overall cap.
    const stallMs = normalizeStallMs()
    const startedAt = Date.now()
    let lastBytes = -1
    let lastGrowthAt = startedAt
    let killedFor = ''
    const timer = setInterval(() => {
      const bytes = normalizeTmpBytes(out)
      const now = Date.now()
      if (bytes !== lastBytes) { lastBytes = bytes; lastGrowthAt = now }
      if (now - lastGrowthAt >= stallMs) killedFor = 'stalled'
      else if (now - startedAt >= normalizeCapMs()) killedFor = 'ran past its limit'
      if (killedFor) { clearInterval(timer); killNormalizeTree(proc, out) }
    }, Math.max(20, Math.min(10_000, Math.floor(stallMs / 4))))

    proc.on('close', (code, signal) => {
      clearInterval(timer)
      // `code` is null when the process was killed by signal (e.g. our SIGKILL on
      // a stall). The `code !== 0` check correctly treats null as failure
      // and falls back to src — do NOT "fix" this to `code != null && code !== 0`,
      // which would treat a killed proc as success and resolve with stdout
      // (likely empty or partial → bogus path).
      if (code !== 0) {
        // Preserve original behaviour: on failure, fall back to the source path.
        // Surface stderr to render's log so the user sees what went wrong.
        log(`normalize of ${basename(src)} failed (${killedFor ? killedFor : signal ? `killed by ${signal}` : `exit ${code}`}); rendering the unconformed source`)
        if (stderr.trim()) log(`normalize stderr: ${ffmpegErrorTail(stderr)}`)
        unconverted.add(src)
        resolve(src)
        return
      }
      const outputPath = stdout.trim()
      resolve(outputPath || src)
    })

    proc.on('error', (err) => {
      clearInterval(timer)
      log(`normalize spawn error: ${err.message}`)
      unconverted.add(src)
      resolve(src)
    })
  })
}

// ---------------------------------------------------------------------------
// Strip extra audio streams (defensive — see comment at call site for the
// non-deterministic apac contamination this fixes)
// ---------------------------------------------------------------------------

// Numbers each audio-strip temporary file: prepareVideoItems strips two items
// at a time, and items cut from one clip share a src, so two copies of the
// same file can run at once in this one process.
let audioStripSeq = 0

/** How many audio streams `src` has; null when ffprobe cannot read it. */
function audioStreamCount(src) {
  const probe = spawnSync(FFPROBE, [
    '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index',
    '-of', 'csv=p=0', src,
  ], { encoding: 'utf8', timeout: 30_000 })
  if (probe.status !== 0) return null
  return probe.stdout.trim().split('\n').filter(Boolean).length
}

/** The audio-strip copy's deterministic path. */
function audioCleanPath(src) {
  return src.replace(/(\.\w+)$/, '_audioclean.mp4')
}

/**
 * Where the audio-strip copy of `src` is, or will be written: beside it, kept for later renders, or in `scratch` when
 * that is given and there is none beside it yet (a clip read before its conversion: nothing reads its copy again).
 * There the whole path is in the name, for two clips in two folders may share theirs.
 */
function audioCopyPath(src, scratch = null) {
  const beside = audioCleanPath(src)
  if (!scratch || isFreshCopy(beside, src)) return beside
  return join(scratch, `${createHash('sha1').update(src).digest('hex').slice(0, 12)}_${basename(beside)}`)
}

/** `out` exists and is at least as new as `src` (unreadable: false, so it is made again). */
function isFreshCopy(out, src) {
  if (!existsSync(out)) return false
  try {
    return statSync(out).mtimeMs >= statSync(src).mtimeMs
  } catch {
    return false
  }
}

async function stripExtraAudioStreams(src, scratch = null) {
  // Probe: how many audio streams does this file have?
  const streams = audioStreamCount(src)

  if (streams === null) {
    // Probe failure — leave the file alone; encode-segment will surface any real issue.
    return src
  }
  if (streams <= 1) {
    // Already has at most one audio stream; nothing to strip.
    return src
  }

  // Idempotency: deterministic output path, skip if already fresh.
  const out = audioCopyPath(src, scratch)
  if (isFreshCopy(out, src)) return out

  // `out` is a cache trusted on mtime alone (above, and sample_frame), so it is
  // only ever a complete copy or absent: ffmpeg writes a temporary file beside
  // it, renamed onto it only on exit 0 (lib/normalize._run_atomic_encode's
  // rule). The .mp4 ending lets ffmpeg pick the muxer.
  const tmp = `${out}.tmp.${process.pid}.${++audioStripSeq}.mp4`
  return new Promise((resolve) => {
    // -map 0:v -map 0:a:0 — copy all video streams plus the FIRST audio stream
    // only. -c copy keeps everything stream-copy (fast, no re-encode). The
    // output container is MP4, which doesn't support Apple's mebx data streams
    // (those would only be needed in a MOV roundtrip anyway).
    const proc = spawn(FFMPEG, [
      '-y', '-v', 'error',
      '-i', src,
      '-map', '0:v', '-map', '0:a:0',
      '-c', 'copy',
      tmp,
    ])
    let stderr = ''
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    proc.on('close', (code) => {
      if (code === 0) {
        try {
          renameSync(tmp, out)
          resolve(out)
          return
        } catch (err) {
          log(`audio-strip could not move its copy into place: ${err.message}`)
        }
      } else if (stderr.trim()) {
        log(`audio-strip stderr: ${ffmpegErrorTail(stderr)}`)
      }
      // Fall back to the original file — encode-segment will still use [a:0]
      // and may still trip the bug, but no worse than before this fix.
      rmSync(tmp, { force: true })
      resolve(src)
    })
    proc.on('error', (err) => {
      log(`audio-strip spawn error: ${err.message}`)
      rmSync(tmp, { force: true })
      resolve(src)
    })
  })
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

// Derive a filesystem-safe basename (no extension) from a project name.
// Strips path separators, reserved chars, and control chars, collapses
// whitespace, and trims leading/trailing dots+spaces. Falls back to 'final'
// when the name is missing or sanitizes to nothing.
function safeFilename(name) {
  if (!name) return 'final'
  const cleaned = String(name)
    .replace(/[\/\\:*?"<>|\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
  return cleaned || 'final'
}

function log(msg) {
  process.stderr.write(`${C.cyan}[montaj render]${C.reset} ${msg}\n`)
}

/**
 * The one JSON line a failed render writes to stderr. `extra` never overrides
 * `error`/`message`, and an empty message is the code; `plan` ({ workers,
 * chunkFrames, slices, sliceBudgetMB }, null until the render has planned
 * its chunks or its slices) rides along so a failure says how the work was
 * split, each field only when an integer.
 */
function failLine(code, message, extra = {}, plan = null) {
  const { error: _e, message: _m, ...rest } = extra ?? {}
  const line = { error: code, message: message || code, ...rest }
  if (Number.isInteger(plan?.workers)) line.workers = plan.workers
  if (Number.isInteger(plan?.chunkFrames)) line.chunkFrames = plan.chunkFrames
  // §434: the time slices the render ran (1 unsliced) and their budget in MB.
  if (Number.isInteger(plan?.slices)) line.slices = plan.slices
  if (Number.isInteger(plan?.sliceBudgetMB)) line.sliceBudgetMB = plan.sliceBudgetMB
  return JSON.stringify(line)
}

/** The plan a failure line carries: the chunk plan and the slicing, each once known. */
function renderPlanFacts() {
  const chunks = currentRenderPlan()
  if (!chunks && !renderSlicing) return null
  return { ...(chunks ?? {}), ...(renderSlicing ?? {}) }
}

function fail(code, message, extra = {}) {
  process.stderr.write(failLine(code, message, extra, renderPlanFacts()) + '\n')
  process.exit(1)
}

export { normalizeIfNeeded, killNormalizeTree, failLine, stampSourceProbes, getTotalDurationSeconds, collectPuppeteerSegments, collectAllItems, resolveFilePath, shouldSkipNormalize, buildNormalizedOutputPath,
         EXPORT_MODES, resolveExportMode, resolvePictureColorSpace, fillsFrameOpaquely, resolveSdrCurve, planExport, captureScaleFor,
         // §213: the disk estimate's planning, for its tests.
         resolveEstimateOverrides, resolveEstimateRates, planVideoItemWrites, isConformant, probeMaxKeyframeInterval, normalizedMasterCache, estimateMain, planSlicing,
         UNTAGGED_MASTER_MARKER, originalOfSdrMaster,
         // glass-plate.js renders the base composite through the export's own item preparation.
         resolveProjectPaths, validateProjectFiles, audioTrackNoSrcMessage, repointStaleUntaggedMasters, prepareVideoItems, prepareSdrPass, outputSize,
         stripExtraAudioStreams, backgroundClips, clipsReadDirectly,
         // The editor export (nle/graphics.js) builds its segments the render's way.
         designCanvasFor, bundleSegmentSpec,
         // §660: mix-loudness.js measures the mix of the project as the render loads it.
         loadRenderProject }
