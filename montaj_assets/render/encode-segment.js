// render/encode-segment.js
/**
 * Encode a single timeline segment to MP4 in the project's working color space.
 *
 * Each call composites, in ONE bottom-to-top pass by track in the editor's
 * order (§308 P3, planSegments' `layers`; without it every item below every
 * overlay, as before):
 *   - N visual items. Each item has scale, offsetX, offsetY, opacity,
 *     rotation. Images loop, videos seek+trim.
 *   - 0-N overlays: Puppeteer-rendered MKV/WebM with alpha, scaled from the
 *     1080-design canvas to the output resolution and positioned via offsetX,
 *     offsetY, scale. Captions are always last (topmost z-layer) — ensured by
 *     planSegments.
 *   - Audio: extracted from ALL unmuted video items with audio and mixed via amix.
 *     When only one item has audio, it's used directly (no amix overhead).
 *     When multiple items have audio, they're combined with
 *     amix=inputs=N:duration=longest:normalize=0 — matching the pattern in mix-audio.js.
 *
 * Output codec / pix_fmt / color metadata follow the project's color space:
 *   - sdr_bt709 → libx264 yuv420p bt709
 *   - hdr_hlg   → libx265 yuv420p10le bt2020nc / arib-std-b67 (HLG)
 *   - hdr_pq    → libx265 yuv420p10le bt2020nc / smpte2084 (PQ) + static HDR10 metadata
 *
 * All segments from a single render share the project's working codec, so concat
 * with -c:v copy is safe (uniform format invariant holds, just per-project now).
 *
 * Per-item color conversion: when an item's source color space differs from the
 * project's color space, a conversion filter is injected between the per-item
 * scale and pad steps (see the step-order note in buildVideoItemFilterParts —
 * geometry first so the conversion runs on canvas-sized frames, pad after it so
 * its bars are synthesized in the destination color space). The source's
 * color_transfer is read from item.colorTransfer, which render.js stamps from
 * the file this encoder will decode (after normalize has swapped `src`) — no
 * per-segment ffprobe.
 */
import { spawn, spawnSync } from 'child_process'
import { mkdirSync, rmSync } from 'fs'
import { dirname } from 'path'
import { FFMPEG, FFPROBE } from './ffmpeg-bin.js'
import { ffSeconds } from './ff-seconds.js'
import { finiteNumber, positiveNumber, frameSize } from './filter-number.js'
import { describeFfmpegExit, assertInputsExist, fileInputsOf } from './ffmpeg-error.js'
import { childKilledError } from './child-killed.js'
import { specFor, encoderArgsFor, detectFromTransfer, isHdr, DEFAULT_COLOR_SPACE } from './color-space.js'
import { lutPath } from './look.js'
import { ffmpegFilterPath } from './ffmpeg-filter-path.js'
import { graphicsToHdrChain } from './hdr-graphics.js'
import { cutTo } from './drawn-area.js'
import { externalizeFilterGraph } from './filter-script.js'
import { assertSegmentHasVideo } from './segment-check.js'
import { opacityFilterStep } from './item-opacity.js'
import { planItemMask, writeItemMask, maskFilterParts } from './item-mask.js'
import { blendCompositeParts } from './item-blend.js'
import { blurFilterStep, VIDEO_BLUR_FORMAT, IMAGE_BLUR_FORMAT } from './item-blur.js'
import { pMap } from './p-map.js'
import {
  geometryFor, geometryAt, toRotatedPixelBox, toPixelBox, compileTrackExprInfo,
  transitionProgress, hasCropKeyframes, imageFitFor, videoFitFor, isFullFrameCrop, CROP_KEYFRAME_PROPS, blendModeOf,
  blurOf, blurSigmaPx, blurTypeOf,
} from '@bycrux/timeline-core'

// Stall limit for an encode: silence (no stderr progress) this long kills it.
export const FFMPEG_STALL_MS = 300_000
const IMAGE_EXTENSIONS = /\.(jpe?g|png|gif|webp|bmp|tiff?)$/i
// A video's blur runs on the footage before an upscale only when its sigma
// there is at least this many footage pixels; below it the upscale's own
// interpolation is a visible part of the result, so it blurs after the scale.
const PRE_SCALE_BLUR_MIN_SIGMA = 2

/**
 * How far ahead of the wanted instant a two-stage seek jumps with `-ss` before
 * `-i`; the rest is decoded and trimmed away, so the frame it lands on is
 * exact. Shared by this file's video items and sample-frame.js's frame extract.
 */
export const SEEK_PREROLL_S = 2

/**
 * Lays a video item's decoded audio where its timestamps say (encodeSegment,
 * Step 2), instead of back to back.
 *
 * The segment's PCM track keeps no timestamps: the mp4 muxer writes its samples
 * in a row. So any hole in the decoded audio was squeezed out at the mux, and
 * the sound ran ahead of the picture, which `overlay` places by timestamp, by
 * the sum of the holes. A source has holes when its decoded samples are fewer
 * than its timestamps claim: an AAC packet dropped with the others' timestamps
 * kept, or packets stamped further apart than the 1024 samples they hold. Such
 * a file still reports equal audio and video durations and no packet gaps
 * (each mp4 packet's duration is the distance to the next), and a stream copy
 * of it plays in sync. Measured on synthetic clips with 0.85% fewer samples
 * than timestamps: audio 0.64 s early 75 s into a clip, back in sync at the
 * next clip, a 0.72 s hole at the cut, an export 1.28 s short of its video.
 *
 * Mixed mode, both halves load-bearing:
 *   - `async=1000`: drift (packets stamped a little apart) is stretched away,
 *     at most 1000 samples a second, about 2%. Soft compensation settles a
 *     fixed distance behind: the drift rate times one second, so 0.86% drift
 *     sits a steady 8.6 ms early (measured, flat over 150 s; comp_duration
 *     does not change it). A stretch inserts nothing: no zero runs inside the
 *     sound and no step larger than the source's own.
 *   - `min_hard_comp=0.02`: a hole over 20 ms is filled with silence, exactly.
 *     One dropped AAC packet is 21.3 ms at 48 kHz (23.2 ms at 44.1), so it
 *     always lands here. At 0.025 the same hole was stretched over instead,
 *     the sound up to 23 ms early. At 0.01 a source drifting 1.5% kept
 *     crossing the line and took hard fills inside its sound (zero runs in 3
 *     of 82 beeps); at 0.02, none.
 * `first_pts=0` holds the start where asetpts put it.
 *
 * A source whose samples match its timestamps never compensates: its segment
 * PCM is byte-identical to before (measured).
 */
export const AUDIO_FILL_BY_TIMESTAMP = 'aresample=async=1000:min_hard_comp=0.02:first_pts=0'

/**
 * Split a video item's source seek into an input seek and a decoded remainder
 * (PV48). Returns null for a seek of 0, which needs no split.
 *
 * An input seek alone (`-ss t -i`) lands on the keyframe at or before `t`. On
 * an open-GOP file (x265 at its defaults: every SDR clip converted to HLG) a
 * keyframe's leading pictures are displayed before it but decoded after it,
 * from the previous GOP. A seek into that window drops them, the keyframe
 * becomes the first frame, and `setpts=PTS-STARTPTS` moves it to t=0: the
 * item's picture ran 1 to 3 frames ahead of its own audio for the whole
 * segment (measured in a real render, PV48 T1). Seeking to `near` first gives
 * the decoder the previous GOP, and the `fine` seconds are trimmed off after.
 *
 * `near` is whole seconds and `fine` repeats actualIn's own decimals, so that
 * near + fine is exactly the microseconds ffmpeg read from `-ss actualIn`
 * (it truncates past 6 decimals) and whole seconds are a whole number of ticks
 * in any 1/N time base. The kept frames and samples then match the old single
 * seek wherever it did not drop anything. `actualIn - 2` computed as a float
 * does not: 5.1 - 2 prints as 3.0999999999999996. So the preroll runs from
 * SEEK_PREROLL_S up to one second more.
 *
 * @param {number} actualIn the item's source seek, in seconds
 * @returns {{near: number, fine: string} | null}
 */
export function twoStageSeek(actualIn) {
  const s = ffSeconds(actualIn) // §478: never "1e-14", and a residue under 1e-6 is no seek
  if (!(Number(s) > 0)) return null
  const dot = s.indexOf('.')
  const whole = Number(dot < 0 ? s : s.slice(0, dot))
  const near = Math.max(0, whole - SEEK_PREROLL_S)
  const fine = near === 0 ? s : `${whole - near}${dot < 0 ? '' : s.slice(dot)}`
  return { near, fine }
}

// Only surface ffmpeg lines that carry actionable signal — suppress banner/input listing.
const FFMPEG_SIGNAL = /warning|error|invalid|failed|matches no streams|^\[.*@/i
function logFfmpegStderr(stderr) {
  const TTY = process.stderr.isTTY
  const dim = TTY ? '\x1b[2m' : ''
  const reset = TTY ? '\x1b[0m' : ''
  for (const line of stderr.split('\n')) {
    if (line.trim() && FFMPEG_SIGNAL.test(line)) {
      process.stderr.write(`${dim}[montaj ffmpeg]${reset} ${line}\n`)
    }
  }
}

/**
 * Async ffmpeg runner shaped like spawnSync's result so call sites keep their
 * checks. Resolves (never rejects) with { status, signal, stderr, error? }. Used
 * for the per-segment encode so a bounded pool (compose.js) can drive several
 * encodes at once without blocking the event loop the way spawnSync would.
 *
 * The filter graph goes to ffmpeg as a file (`-/filter_complex <path>` in
 * scriptDir), never inline: an animated graph is ~90k characters and Windows
 * caps a command line at 32,767 (WIN1b, filter-script.js). `args` itself keeps
 * the inline pair, so `_dryRun` still returns the graph the goldens pin. The
 * file is removed on 'error' and on 'close' ('close' also follows the timeout's
 * SIGKILL). A cancel kills the process without either, which is why the caller
 * passes the render's own segments dir: compose wipes it on every render.
 */
export function runFfmpeg(args, timeoutMs, scriptDir, { hardMs = 4 * 3600_000 } = {}) {
  return new Promise((resolve) => {
    let script
    let proc
    try {
      script = externalizeFilterGraph(args, scriptDir)
      proc = spawn(FFMPEG, script.args)
    } catch (error) {
      script?.cleanup()
      resolve({ status: null, signal: null, stderr: '', error })
      return
    }
    let stderr = ''
    let timedOut = false
    let stalledMs
    let hardCapMs
    // `timeoutMs` is a STALL limit: ffmpeg writes progress about every second,
    // so every stderr chunk resets it. `hardMs` caps the whole run.
    const kill = () => { timedOut = true; proc.kill('SIGKILL') }
    let timer = setTimeout(() => { stalledMs = timeoutMs; kill() }, timeoutMs)
    const hardTimer = setTimeout(() => { hardCapMs = hardMs; kill() }, hardMs)
    proc.stderr.on('data', (d) => {
      stderr += d.toString('utf8')
      if (timedOut) return
      clearTimeout(timer)
      timer = setTimeout(() => { stalledMs = timeoutMs; kill() }, timeoutMs)
    })
    proc.on('error', (err) => {
      clearTimeout(timer)
      clearTimeout(hardTimer)
      script.cleanup()
      resolve({ status: null, signal: null, stderr, error: err })
    })
    proc.on('close', (status, signal) => {
      clearTimeout(timer)
      clearTimeout(hardTimer)
      script.cleanup()
      resolve({ status, signal: timedOut ? 'SIGKILL' : signal, timedOut, ...(stalledMs ? { stalledMs } : {}), ...(hardCapMs && !stalledMs ? { hardCapMs } : {}), stderr })
    })
  })
}

/** Returns true if the file has at least one audio stream. */
export function fileHasAudio(filePath) {
  const result = spawnSync(FFPROBE, [
    '-v', 'quiet', '-select_streams', 'a:0',
    '-show_entries', 'stream=codec_type',
    '-of', 'csv=p=0', filePath,
  ], { encoding: 'utf8', timeout: 5000 })
  return result.status === 0 && result.stdout.trim().length > 0
}

// Pixel formats that carry an alpha plane: yuva*, gbrap*, rgba/bgra/argb/abgr
// (8- and 16-bit), ya8/ya16, ayuv64/vuya/uyva. `rgb0`/`bgr0` have a padding
// byte, not alpha, and are correctly excluded.
const ALPHA_PIX_FMT = /^(yuva|gbrap|rgba|bgra|argb|abgr|ya\d|ayuv|vuya|uyva)/

/**
 * The display geometry of a probed video stream, from ffprobe's JSON.
 *
 * Pure (no spawn) so the rotation and alpha rules can be tested without a
 * file. Display size is the coded size with a ±90/±270 displaymatrix applied,
 * because ffmpeg autorotates on decode — the frame the segment encoder's
 * `scale` step receives is the DISPLAY frame, the same convention
 * lib/normalize.py's probe_video uses for display_width/display_height.
 *
 * @param {object} probe  parsed `ffprobe -of json` output for stream v:0
 * @returns {{width: number, height: number, alpha: boolean} | null}
 *   null when the stream carries no usable size.
 */
export function parseVideoGeometry(probe) {
  const s = probe?.streams?.[0]
  const w = s?.width
  const h = s?.height
  if (!(Number.isInteger(w) && w > 0 && Number.isInteger(h) && h > 0)) return null
  let rotation = 0
  for (const sd of s.side_data_list ?? []) {
    if (sd && sd.rotation != null) { rotation = Number(sd.rotation) || 0; break }
  }
  const quarterTurn = Math.abs(Math.round(rotation)) % 180 === 90
  return {
    width: quarterTurn ? h : w,
    height: quarterTurn ? w : h,
    alpha: typeof s.pix_fmt === 'string' && ALPHA_PIX_FMT.test(s.pix_fmt),
    pixFmt: typeof s.pix_fmt === 'string' ? s.pix_fmt : null,
  }
}

/**
 * The size a video item's `sourceCrop` fractions are cut in (§668): the file
 * the encoder actually DECODES, as shown (render.js stamps `probedWidth` /
 * `probedHeight` from it, rotation applied, as ffmpeg's autorotate shows it).
 * That file is often not the one the crop was authored on: a converted copy
 * (normalizedSrc, an HDR normalize) of an iPhone clip stored 1920x1440 at -90
 * is 1308x1744, and a crop cut in the 1440x1920 the item records asks for more
 * pixels than it has (ffmpeg: "Invalid too big ... size"). The item's own
 * `sourceWidth` / `sourceHeight` are the size only while nothing was probed
 * (dry runs, a failed ffprobe). They still gate the crop, as before: without
 * them it is not cut (KNOWN-DIVERGENCES `sourcecrop-missing-dims-silent-drop`).
 *
 * @returns {{ width: number, height: number } | null}
 */
export function cropSourceSize(item) {
  if (!(item.sourceWidth > 0 && item.sourceHeight > 0)) return null
  return item.probedWidth > 0 && item.probedHeight > 0
    ? { width: item.probedWidth, height: item.probedHeight }
    : { width: item.sourceWidth, height: item.sourceHeight }
}

/**
 * Probe a video file's display size, whether its pixel format has alpha, and
 * that format. One ffprobe; null on any failure. render.js calls this once per
 * unique final `src` and stamps the result on `probedWidth` / `probedHeight` /
 * `probedAlpha` / `probedPixFmt` — see buildVideoItemFilterParts and
 * animatedVideoCrop for what they decide.
 *
 * @param {string} filePath
 * @returns {{width: number, height: number, alpha: boolean, pixFmt: string|null} | null}
 */
export function probeVideoGeometry(filePath) {
  const result = spawnSync(FFPROBE, [
    '-v', 'quiet', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,pix_fmt:stream_side_data=rotation',
    '-of', 'json', filePath,
  ], { encoding: 'utf8', timeout: 30_000 })
  if (result.status !== 0) return null
  try {
    return parseVideoGeometry(JSON.parse(result.stdout))
  } catch {
    return null
  }
}

/**
 * An image's DISPLAY size: the size ffmpeg decodes it to, EXIF orientation
 * applied. MEASURED (PV55 T1, ffmpeg 8.1.2): ffprobe reports a JPEG's STORED
 * size at stream level and carries its orientation only as a FRAME-level
 * display matrix, which the decode applies (orientation 6 decodes 40x80 from an
 * 80x40 store, through -filter_complex too). So the first frame is read and a
 * quarter turn swaps the axes. Cached per path for the process; null on failure.
 *
 * @param {string} filePath
 * @returns {{width: number, height: number} | null}
 */
const imageSizeCache = new Map()
export function probeImageDisplaySize(filePath) {
  if (imageSizeCache.has(filePath)) return imageSizeCache.get(filePath)
  let size = null
  const r = spawnSync(FFPROBE, [
    '-v', 'quiet', '-select_streams', 'v:0', '-read_intervals', '%+#1',
    '-show_entries', 'frame=width,height:frame_side_data=rotation',
    '-of', 'json', filePath,
  ], { encoding: 'utf8', timeout: 30_000 })
  if (r.status === 0) {
    try {
      const f = JSON.parse(r.stdout).frames?.[0]
      const w = Number(f?.width)
      const h = Number(f?.height)
      if (w > 0 && h > 0) {
        const rot = (f.side_data_list ?? []).find((s) => typeof s?.rotation === 'number')?.rotation ?? 0
        size = Math.abs(Math.round(rot / 90)) % 2 === 1 ? { width: h, height: w } : { width: w, height: h }
      }
    } catch { /* size stays null */ }
  }
  imageSizeCache.set(filePath, size)
  return size
}

/**
 * The size ffmpeg's `scale=boxW:boxH:force_original_aspect_ratio=decrease`
 * (plus `:force_divisible_by=d` when given) produces from an inW×inH input.
 *
 * A mirror of libavfilter's `ff_scale_adjust_dimensions` for the decrease
 * case, integer arithmetic included: `av_rescale` rounds half away from zero
 * (`(a*b + c/2) / c` in integers), the result is clamped to the box, and a
 * divisor > 1 then rounds each side DOWN to a multiple of it. Used only to
 * decide whether the pad after that scale has anything to fill.
 *
 * @returns {{width: number, height: number}}
 */
export function decreaseFitSize(inW, inH, boxW, boxH, divisibleBy = 1) {
  const d = divisibleBy > 1 ? divisibleBy : 1
  const rescale = (a, b, c) => Math.floor((a * b + Math.floor(c / 2)) / c)
  let width = Math.min(rescale(boxH, inW, inH * d) * d, boxW)
  let height = Math.min(rescale(boxW, inH, inW * d) * d, boxH)
  if (d > 1) {
    width = Math.floor(width / d) * d
    height = Math.floor(height / d) * d
  }
  return { width, height }
}

/**
 * The part of an inW x inH picture a cover fit into boxW x boxH shows (§669),
 * at the size it is shown: the box's aspect cut from the picture's middle,
 * scaled down to the box when it is larger, never up.
 */
export function coverWindowSize(inW, inH, boxW, boxH) {
  const a = boxW / boxH
  const cut = inW / inH > a ? { width: inH * a, height: inH } : { width: inW, height: inW / a }
  return cut.width > boxW ? { width: boxW, height: boxH } : cut
}

/**
 * The segment without its clips and images that name no file (`src` missing or
 * not a string), each logged: one such item is skipped, never the whole render.
 * Anything in `overlays` is drawn from its capture and has no `src`; it stays.
 */
export function withoutSourcelessItems(segment) {
  const overlaySet = new Set(segment.overlays ?? [])
  const bad = new Set()
  for (const item of [...(segment.items ?? []), ...(segment.layers ?? [])]) {
    if (overlaySet.has(item) || bad.has(item)) continue
    if (typeof item?.src === 'string' && item.src !== '') continue
    bad.add(item)
    console.warn(`[montaj] skipping ${item?.type ?? 'an'} item ${item?.id ?? '(unnamed)'} in ${Number(segment.start).toFixed(2)}-${Number(segment.end).toFixed(2)}s: it names no file to read`)
  }
  if (bad.size === 0) return segment
  const keep = (x) => !bad.has(x)
  const out = { ...segment, items: (segment.items ?? []).filter(keep) }
  if (segment.layers) {
    out.layers = segment.layers.filter(keep)
    if (segment.cullBelow && bad.has(segment.cullBelow)) out.cullBelow = null
  }
  return out
}

function isImageItem(item) {
  return item.type === 'image' || IMAGE_EXTENSIONS.test(item.src)
}

/**
 * The items of a segment whose PICTURE an opaque overlay above them replaces
 * (their audio is still mixed). Without `layers` (segment-plan.js: every item
 * below every overlay) that is every item when `opaqueVideo` is set, as it
 * always was. With `layers` (§308 P3, an item above an overlay) it is only the
 * items below `cullBelow`, the topmost overlay replacing the picture: an item
 * stacked over it is drawn. By identity, so the crossfade pre-pass may reorder
 * the list freely.
 *
 * @param {{ items?: object[], opaqueVideo?: boolean, layers?: object[], cullBelow?: object|null }} segment
 * @returns {Set<object>}
 */
export function culledClips(segment) {
  const items = segment.items ?? []
  if (!segment.layers) return segment.opaqueVideo ? new Set(items) : new Set()
  const cover = segment.cullBelow == null ? -1 : segment.layers.indexOf(segment.cullBelow)
  return new Set(segment.layers.slice(0, Math.max(0, cover)).filter((x) => items.includes(x)))
}

// Cache the `ffmpeg -filters` listing across calls — a build's filter set can't
// change mid-process, and the probes below read the same listing so this costs
// one spawn total, not one per filter. Mirrors the functools.lru_cache on
// lib/normalize.py's _has_zscale/_has_lut3d. Only an answer is kept: when the
// call fails, or takes too long on a busy machine, the next probe asks again,
// so one late answer never costs every later HDR clip its grade.
let _filtersCache = null
function filterList() {
  if (_filtersCache !== null) return _filtersCache
  const result = spawnSync(FFMPEG, ['-hide_banner', '-filters'], {
    encoding: 'utf8', timeout: 5000,
  })
  if (result.status !== 0) return ''
  _filtersCache = result.stdout || ''
  return _filtersCache
}

/** True when this ffmpeg build has zscale (requires libzimg). */
export function hasZscale() {
  return /^[A-Z. ]+ zscale\b/m.test(filterList())
}

/** True when this ffmpeg build has lut3d — the filter that applies the look's .cube. */
export function hasLut3d() {
  return /^[A-Z. ]+ lut3d\b/m.test(filterList())
}

/** True when this ffmpeg build has untile (4.4 and later) — it cuts a picture of many caption frames apart (caption-sheet.js). */
export function hasUntile() {
  return /^[A-Z. ]+ untile\b/m.test(filterList())
}

/**
 * The Montaj Vivid HDR→SDR chain (SP6b decision 8a). VERBATIM — do not reorder.
 *
 * Byte-for-byte the same shape lib/normalize.py's `_build_tonemap_vf_to_sdr`
 * produces, and for the same reasons; both suites assert these literals so the
 * two runtimes can't drift. Like the Python one, this returns the chain with NO
 * terminal `format=` — the caller appends whatever its encoder needs
 * (`yuv420p` for video, `rgb24` for a PNG).
 *
 * The `format=rgb48le` pin BEFORE `lut3d` is load-bearing: without it ffmpeg
 * hands 8-bit to the LUT and quantizes the grade. After the LUT the pixels are
 * full-range RGB, and the trailing zscale converts them back to limited-range
 * Rec.709 YUV.
 *
 * That trailing zscale sets t=/m=/p= explicitly, not just r=/rin=: zscale only
 * retags an axis it is explicitly given, and an axis it passes through keeps
 * the HDR source's tag — which then beats the encoder's own
 * -color_trc/-color_primaries/-colorspace flags. Omitting t=/p= here produced
 * files still reporting arib-std-b67/bt2020 over bt709 pixels (verified against
 * the managed ffmpeg 8.1.2 during T2).
 *
 * `tin=`/`pin=` are equally load-bearing, for the opposite reason: zscale does
 * not relabel an axis, it CONVERTS to it from whatever the frame currently
 * claims. Arriving frames still carry the source's HDR tags (the LUT rewrites
 * pixels, not tags), so `t=bt709:p=bt709` alone ran a real HLG→709 transfer
 * conversion plus a BT.2020→709 gamut map on pixels the LUT had already
 * tone-mapped — highlights clipped per channel and shifted hue (warm wall →
 * yellow, window → cyan). Pinning the post-LUT truth makes both conversions
 * no-ops and leaves only the retag. See lib/normalize.py's twin for the
 * measured numbers.
 *
 * The LUT is graded for HLG input, so PQ sources get a PQ→HLG pre-step at the
 * LUT's 1000-nit design white — the same value SP6a's generator OOTF used.
 *
 * `matrixIn` is the YUV matrix the source was ENCODED with, which is BT.2020
 * NCL for every camera HDR file. The one exception is a remove_bg cutout,
 * whose YUV is BT.601 (buildCutoutGradeFilter). Omitted, the chain is
 * byte-identical to lib/normalize.py's, which has no such parameter.
 *
 * @param {string} srcKey     'hdr_hlg' or 'hdr_pq'
 * @param {string|null} [sdrCurve]  curve id from looks.json; null → MASTER_LOOK
 * @param {object} [opts]
 * @param {string} [opts.matrixIn='2020_ncl']  zscale matrix name of the source's YUV
 * @returns {string}
 */
export function buildVividLutChain(srcKey, sdrCurve = null, { matrixIn = '2020_ncl' } = {}) {
  const prestep = srcKey === 'hdr_pq'
    ? 'zscale=tin=smpte2084:t=arib-std-b67:npl=1000,'
    : ''
  return prestep
       + `zscale=matrixin=${matrixIn}:rangein=limited:range=full,`
       + 'format=rgb48le,'
       + `lut3d=file=${ffmpegFilterPath(lutPath(sdrCurve))}:interp=tetrahedral,`
       + 'zscale=tin=bt709:t=bt709:pin=bt709:p=bt709:m=bt709:rin=full:r=tv'
}

/**
 * Where SDR reference white lands in an HDR output, per ITU-R BT.2408 (203
 * nits; HLG Y10 721, PQ Y10 572). Twin: SDR_WHITE_NITS in lib/normalize.py.
 */
export const SDR_WHITE_NITS = 203

/** Twin of lib/normalize.py UNTAGGED_AS_BT709_VF. */
export const UNTAGGED_AS_BT709_VF = 'setparams=colorspace=bt709:color_trc=bt709:color_primaries=bt709'

/**
 * Build the ffmpeg filter chain to convert a source's color space to the project's.
 * Returns an empty string when src === dst (no conversion needed). Mirrors the
 * Python _build_color_conversion_vf() in lib/normalize.py.
 *
 * The two capability flags control the HDR→SDR arm, in descending fidelity:
 * zscale + lut3d gives the Montaj Vivid LUT; zscale alone falls back to the
 * pre-SP6b Hable chain; neither falls back to the bare tonemap. Both fallbacks
 * are degraded (washed-out highlights, shifted colors). The Python loader emits
 * a loud warning when it takes them at intake; segment-encoder usage is more
 * limited (only kicks in when intake didn't already convert), and warnings here
 * would spam render logs once per segment, so we silently fall back.
 *
 * @param {string} srcKey
 * @param {string} dstKey
 * @param {boolean} hasZscaleFlag
 * @param {object} [opts]
 * @param {string|null} [opts.sdrCurve]  curve id for the LUT; null → MASTER_LOOK.
 *   T7 threads `--sdr-curve` down to here for derived SDR renditions.
 * @param {boolean} [opts.srcUntagged]  the SDR source carries no colour tags; the
 *   SDR→HDR arm reads it as BT.709 first (twin of lib/normalize.py).
 * @param {boolean} [opts.hasLut3d]  defaults to the real probe, so a caller that
 *   forgets it gets a chain this ffmpeg can actually run rather than one naming
 *   a missing filter. Deterministic callers (dry-run) pass it explicitly.
 * @param {string} [opts.matrixIn]  the Vivid LUT arm's input matrix; see
 *   buildVividLutChain. Only buildCutoutGradeFilter passes it.
 */
export function buildColorConversionFilter(srcKey, dstKey, hasZscaleFlag, opts = {}) {
  if (srcKey === dstKey) return ''
  const { sdrCurve = null, hasLut3d: hasLut3dFlag = hasLut3d(), srcUntagged = false, matrixIn } = opts
  // HDR → SDR
  if ((srcKey === 'hdr_hlg' || srcKey === 'hdr_pq') && dstKey === 'sdr_bt709') {
    if (hasZscaleFlag && hasLut3dFlag) {
      return buildVividLutChain(srcKey, sdrCurve, { matrixIn })
    }
    if (hasZscaleFlag) {
      return 'zscale=t=linear:npl=100,format=gbrpf32le,'
           + 'zscale=p=bt709,tonemap=hable:desat=0,'
           + 'zscale=t=bt709:m=bt709:r=tv'
    }
    return 'format=p010le,tonemap=hable:desat=0'
  }
  // SDR → HDR
  if (srcKey === 'sdr_bt709' && (dstKey === 'hdr_hlg' || dstKey === 'hdr_pq')) {
    const dstTransfer = dstKey === 'hdr_hlg' ? 'arib-std-b67' : 'smpte2084'
    const stretch = `zscale=t=${dstTransfer}:p=bt2020:m=bt2020nc:npl=${SDR_WHITE_NITS}`
    return srcUntagged ? `${UNTAGGED_AS_BT709_VF},${stretch}` : stretch
  }
  // HDR ↔ HDR
  if ((srcKey === 'hdr_hlg' || srcKey === 'hdr_pq')
      && (dstKey === 'hdr_hlg' || dstKey === 'hdr_pq')) {
    const dstTransfer = dstKey === 'hdr_hlg' ? 'arib-std-b67' : 'smpte2084'
    return `zscale=t=${dstTransfer}`
  }
  return ''
}

/**
 * The HDR to SDR grade for the COLOUR of a remove_bg cutout (PV42 T8), from
 * its input declaration to the chain's trailing zscale. The caller splits the
 * alpha off first and merges it back after (buildVideoItemFilterParts).
 *
 * What the _nobg.mov holds (steps/transform/remove_bg.py): PyAV decodes the
 * HDR source to rgb24 with the source's own matrix (BT.2020 NCL, limited to
 * full), the model returns that RGB plus alpha, and PyAV's default RGB to YUV
 * conversion writes it as BT.601 limited, with no colour tags. So the file is
 * HLG (or PQ) signal in BT.601 YUV: measured on PyAV 17, pure red encodes to
 * Y 327 of 1023 (BT.601 326, BT.709 250, BT.2020 294).
 *
 * The declaration below says exactly that, so zscale has a transfer and
 * primaries to work from (with none it fails: "no path between colorspaces"),
 * and the LUT chain decodes the YUV with the matrix it was encoded with.
 * Measured on a real iPhone cutout (IMG_0679_cut_nobg.mov against its HLG
 * source through the Vivid chain, no encode, alpha = max boxes, mean abs of
 * rgb24), declared BT.2020 NCL (the chain as is) vs BT.601 (this):
 *   frame 10: face 4.35 vs 1.72, torso 1.94 vs 0.95
 *   frame 40: face 3.68 vs 1.51, torso 2.03 vs 1.04
 *   frame 70: face 3.34 vs 1.40, torso 2.23 vs 1.10
 * BT.2020 NCL pulls skin green down 3 to 5 levels. Ungraded (5.5.6) was 24 to
 * 25 on the face and 48 to 53 on the torso.
 *
 * @param {string} srcKey  the cutout's provenance key, 'hdr_hlg' or 'hdr_pq'
 * @param {boolean} hasZscaleFlag
 * @param {object} [opts]  sdrCurve and hasLut3d, as buildColorConversionFilter
 * @returns {string}
 */
export function buildCutoutGradeFilter(srcKey, hasZscaleFlag, opts = {}) {
  const trc = srcKey === 'hdr_pq' ? 'smpte2084' : 'arib-std-b67'
  return `setparams=colorspace=smpte170m:color_trc=${trc}:color_primaries=bt2020:range=tv,`
       + buildColorConversionFilter(srcKey, 'sdr_bt709', hasZscaleFlag, { ...opts, matrixIn: '170m' })
}

// ---------------------------------------------------------------------------
// Shared filter helpers
// Extracted so sample-frame.js can import and call them without duplicating
// the filter-graph logic. Each helper returns { inputArgs, filterParts,
// newVideoLabel }. Callers append inputArgs to their inputs array and push
// filterParts into their filterParts array.
// ---------------------------------------------------------------------------

/**
 * The ONE place ffmpeg rotation filter SYNTAX lives. `@bycrux/timeline-core`'s
 * `toRotatedPixelBox` owns the NUMBERS (normalized degrees, the grown
 * axis-aligned bounding box, the centre-preserving top-left); this owns the
 * string that spends them. No `rotate=` appears in timeline-core, and no
 * geometry is re-derived here — the boundary runs exactly along that seam.
 *
 * Returns a chain fragment with a LEADING comma, or `''` when the box is not
 * rotated. The leading comma (rather than the trailing one `cropStep` /
 * `conversionStep` use below) is what lets all three call sites share one
 * helper: on the video path the rotate step lands AFTER `pad`, which is the
 * last filter before the output label, so there is nothing for a trailing
 * comma to precede.
 *
 * That shape is also what makes the no-rotation guarantee STRUCTURAL rather
 * than a promise. Every call site interpolates this into an otherwise
 * unmodified template literal, and concatenating `''` cannot alter a string,
 * so an item with rotation absent / 0 / 360 emits filters byte-identical to
 * the pre-rotation pipeline. Two frozen encode-args goldens depend on that.
 *
 * `format=yuva420p` is emitted INSIDE this helper — on the video path only,
 * and UNCONDITIONALLY when rotating — so it structurally cannot leak onto an
 * unrotated item. It is a defensive pin, not a load-bearing one: in the
 * production chain (`scale(decrease)` → `pad` → this step → `rotate`), `pad`
 * already leaves the stream alpha-capable, so the `c=black@0.0` corner fill
 * shows the canvas through either way (measured corner Y=150 against ffmpeg
 * 8.1.2, pinned or not). The pin still earns its place: explicitly stating
 * the format beats trusting filter-negotiation to keep doing the right
 * thing, and it is what saves a bare `yuv420p → rotate` chain with no
 * preceding `pad` from going opaque (measured Y=0 unpinned vs. Y=150 pinned
 * in that isolated shape). Same explicit-pin discipline as the
 * `format=rgb48le` before `lut3d` in buildVividLutChain, and for the same
 * class of reason: ffmpeg will pick a format that silently discards what the
 * next filter needs. The image and overlay paths need no pin — their chains
 * already carry alpha (every image fit chain runs through `format=rgba`;
 * the overlay input is pinned to `yuva420p`/`rgba` at its own `format=`
 * step).
 *
 * The angle is emitted as a DEGREE expression (`45*PI/180`), not a
 * pre-computed float radian. ffmpeg evaluates it to the identical double, and
 * the authored degrees stay legible in filter strings, render logs and
 * goldens.
 *
 * @param {{outW: number, outH: number, rotationDeg: number, isIdentity: boolean}} box
 *   — a `toRotatedPixelBox` result. Note that 180° is NOT identity: the box
 *   does not grow, but the pixels still have to turn.
 * @param {boolean} [alphaPin=false] — true on the video path only.
 * @param {boolean} [tenBit=false]: the 10-bit (HDR) canvas: the pin is
 *   `yuva444p10le`, the format the pad already pins there, so an HDR item is
 *   not narrowed to 8 bits before `rotate`.
 * @returns {string} `''`, or `,[format=yuva420p,]rotate=…` (the pin is
 *   `yuva444p10le` when `tenBit`)
 */
/**
 * ANIMATED-ITEM GEOMETRY — the keyframed sibling of `toRotatedPixelBox`.
 *
 * Returns `null` for an item with no keyframes, which is what keeps the static
 * path byte-identical: every caller below branches on this being null and
 * otherwise emits exactly the strings it always has.
 *
 * ── Why the filter chain changes shape, and not just its numbers ────────────
 *
 * Three filters in the existing chain CANNOT accept a variable-size input, and
 * all three fail SILENTLY — no ffmpeg warning, roughly the right picture at
 * small deltas, visibly wrong at the extremes (measured; see the SP9d spike):
 *
 *   1. `rotate` configures against its first frame and mis-scales every
 *      resized frame after it. An animated ANGLE alone is fine; it is the
 *      changing frame SIZE that breaks it.
 *   2. The colour conversion (`zscale` + `lut3d`) does the same. That is the
 *      path every HDR source takes, i.e. the common one, not an edge case.
 *   3. `pad` exposes NO `t` and no `n` even at `eval=frame` — its whole
 *      vocabulary is geometric (`iw ih ow oh a sar dar x y`) — so it cannot be
 *      driven from a curve at all.
 *
 * So the animated chain keeps every size-sensitive filter on a CONSTANT frame
 * and does the varying resize afterwards. `scale` and `pad` still run at their
 * usual place in the order, just sized to the PEAK box the item ever reaches
 * rather than to its current one, and a second `scale` — the animated one —
 * follows the pad:
 *
 *     crop → scale(STATIC, peak box) → convert → pad(STATIC, peak box)
 *          → scale(ANIMATED)  [→ pad(peak, transparent) → rotate]  → overlay
 *
 * `pad` therefore still sits AFTER the conversion, which is the rule the
 * step-order comment in buildVideoItemFilterParts exists to protect: its bars
 * are synthesized black and must stay out of the LUT. And because that pad
 * brings the frame to the canvas's own aspect, the animated `scale` after it is
 * a plain uniform resize — no second fit, no second pad, and nothing for the
 * `t`-less `pad` to have to express.
 *
 * The cost is one extra resample on animated items only (peak box → current
 * box, always a downscale since the peak is by definition the largest). The
 * static path resamples once, and is untouched.
 *
 * @param {object} item     the timeline item
 * @param {'video'|'image'} kind
 * @param {number} vw       canvas width, pixels
 * @param {number} vh       canvas height, pixels
 * @param {number} timeOffset  ITEM-relative seconds at which ffmpeg's `t` is 0
 * @param {number} duration    segment duration, seconds
 * @param {(prop: string, info: object) => void} onCap  called per capped track
 * @returns {null | {
 *   peakW: number, peakH: number, hasRotation: boolean,
 *   rotOutW: number, rotOutH: number,
 *   boxWExpr: string, boxHExpr: string,
 *   xExpr: string, yExpr: string, angleExpr: string | null,
 * }}
 */
function animatedGeometry(item, kind, vw, vh, timeOffset, duration, onCap, { pixelTolerance = 0.25 } = {}) {
  const tracks = item?.keyframes
  if (!Array.isArray(tracks) || tracks.length === 0) return null

  // Only the geometry props compile here. `opacity` is absent on purpose:
  // `colorchannelmixer aa` takes no expression, so a clip's opacity curve is
  // sampled per frame and sent with sendcmd instead (item-opacity.js, §616).
  // The crop props (cropX/cropY/cropW/cropH, PV55) are absent too, and must stay
  // so: they move the picture inside the box (animatedImageCrop), never the box.
  const GEOMETRY_PROPS = ['offsetX', 'offsetY', 'scale', 'scaleX', 'scaleY', 'rotation']
  const animatedProps = tracks.filter(
    (tr) => tr && GEOMETRY_PROPS.includes(tr.prop) && Array.isArray(tr.points) && tr.points.length > 0,
  )
  if (animatedProps.length === 0) return null

  const staticGeom = geometryFor(item, kind)

  // Sample the resolved geometry across the segment to find the largest box the
  // item ever occupies, and the widest angle it ever reaches. Keyframe instants
  // are included explicitly because a cubic-bezier easing is monotone between
  // keyframes, so the extremes land ON them; the uniform grid is belt-and-braces
  // for a hand-authored track with an easing that is not.
  const probes = new Set([0, duration])
  for (let i = 0; i <= 120; i++) probes.add((duration * i) / 120)
  for (const tr of animatedProps) {
    for (const p of tr.points) {
      const local = p.t - timeOffset
      if (local >= 0 && local <= duration) probes.add(local)
    }
  }

  let peakW = 0
  let peakH = 0
  let maxAbsDeg = 0
  for (const localT of probes) {
    const g = geometryAt(item, kind, timeOffset + localT)
    const b = toPixelBox(g, vw, vh)
    if (b.width > peakW) peakW = b.width
    if (b.height > peakH) peakH = b.height
    const deg = Number.isFinite(g.rotation) ? Math.abs(g.rotation) : 0
    if (deg > maxAbsDeg) maxAbsDeg = deg
  }
  // A degenerate track (every sample zero-sized) has nothing to animate.
  if (!(peakW > 0) || !(peakH > 0)) return null

  /**
   * One property as an ffmpeg expression, or its static value as a literal.
   * Times are shifted so the compiled `t` is ffmpeg's `t` (0 at the start of
   * this segment) rather than the item-relative `t` the curve is authored in —
   * shifting the BREAKPOINTS rather than rewriting the emitted string keeps
   * this exact and avoids surgery on an expression we just built.
   */
  // A static value is project.json text going into a quoted x='…' / w='…' / rotate='…' expression, where a `'`
  // ends the quote: only a number gets there (§563).
  const lit = (v, field) => String(finiteNumber(v, field))
  const exprFor = (prop, staticValue, unitsPerPixel) => {
    const tr = animatedProps.find((x) => x.prop === prop)
    if (!tr) return null
    const shifted = { prop, points: tr.points.map((p) => ({ ...p, t: p.t - timeOffset })) }
    // The sub-pixel chain asks for a finer fit (SUBPIXEL_TOLERANCE): drawn exactly, a curve's chords show as jumps in
    // speed. The warning still means what it always did, an error past the whole-pixel chain's 0.25 px.
    const info = compileTrackExprInfo(shifted, { pixelTolerance, unitsPerPixel })
    if (info.capped && info.maxError > Math.abs(0.25 * unitsPerPixel)) onCap(prop, info)
    return info.expr ?? lit(staticValue, prop)
  }
  // scaleX/scaleY in geometryAt's own order: the per-axis track, then the
  // AUTHORED static per-axis value, then the (animated) uniform `scale`. An
  // authored scaleX/scaleY therefore wins over a `scale` track, exactly as the
  // preview draws it. Taking the `scale` track first sized a per-axis band
  // (scaleX 1, scaleY 0.316) as a canvas-aspect box and stretched the footage
  // fitted to the band 3.16x tall. This relies on render.js NOT defaulting
  // `scaleX`/`scaleY` onto the item, which would make every value look authored.
  const sExpr = exprFor('scale', staticGeom.scale, 1 / vw)
  const sxExpr = exprFor('scaleX', staticGeom.scaleX, 1 / vw)
    ?? (item.scaleX != null ? lit(item.scaleX, 'scaleX') : sExpr) ?? lit(staticGeom.scaleX, 'scaleX')
  const syExpr = exprFor('scaleY', staticGeom.scaleY, 1 / vh)
    ?? (item.scaleY != null ? lit(item.scaleY, 'scaleY') : sExpr) ?? lit(staticGeom.scaleY, 'scaleY')
  const oxExpr = exprFor('offsetX', staticGeom.offsetX, 100 / vw) ?? lit(staticGeom.offsetX, 'offsetX')
  const oyExpr = exprFor('offsetY', staticGeom.offsetY, 100 / vh) ?? lit(staticGeom.offsetY, 'offsetY')
  // Rotation's tolerance is converted against the item's PEAK size, per the
  // plan: the pixel error an angle error produces scales with the box's current
  // size, so referencing a fixed or first-frame size under-subdivides exactly
  // when the item is largest and the wobble is most visible. Degrees per pixel
  // at the peak radius.
  const peakDim = Math.max(peakW, peakH)
  const rotExpr = exprFor('rotation', staticGeom.rotation ?? 0, (180 / Math.PI) / (peakDim / 2))

  // `round(...)`, always. ffmpeg TRUNCATES a pixel option's expression toward
  // zero while toPixelBox uses Math.round, so a bare expression that lands a
  // hair under an integer costs a whole pixel against the preview. Pinned by
  // timeline-core's expr.ffmpeg test.
  // A resized box steps in 4 px about an even centre (34, 5.43.0). The composite is 4:2:0 (overlay=format=yuv420, or
  // yuv420p10), whose overlay snaps x and y down to even pixels. An even size (2 px steps) placed at a corner rounded on
  // its own, then snapped, grew the box on one side one step and shifted it the next, so a slow keyframed push shook
  // back and forth by up to 2 px a frame (lfx measured 1.6 px). In 4 px steps about a centre snapped to even, half the
  // size is even too, so each step grows the box 2 px on every side and every point of it moves only the way the keys
  // move it, in whole-pixel steps. Sub-pixel placement (a resample to exact corners) is the next step, not this one.
  const quadBox = (dim, sc) => `round(round(${dim}*(${sc}))/4)*4`
  const boxWExpr = quadBox(vw, sxExpr)
  const boxHExpr = quadBox(vh, syExpr)

  // Animating POSITION alone is nearly free — the overlay's x/y are already
  // evaluated per frame, so nothing else in the chain has to change. Only a
  // size or rotation curve forces the restructured chain (and its extra
  // resample), so the two cases are kept apart rather than lumped together.
  const sizeAnimates = animatedProps.some((tr) => tr.prop === 'scale' || tr.prop === 'scaleX' || tr.prop === 'scaleY')
  const rotationAnimates = animatedProps.some((tr) => tr.prop === 'rotation')
  const needsAnimatedChain = sizeAnimates || rotationAnimates
  // A rotate step is emitted on the animated chain whenever the item is turned
  // at all, animated or not: a STATIC angle over a resized input breaks exactly
  // the same way an animated one does.
  const emitRotate = needsAnimatedChain && maxAbsDeg > 0
  let rotOutW = peakW
  let rotOutH = peakH
  if (emitRotate) {
    // `rotate`'s ow/oh are CONFIG-TIME ONLY — `t` in them evaluates to nan and
    // the graph dies — so the grown box is reserved once, at the worst angle the
    // item reaches, and held for every frame.
    const a = (maxAbsDeg * Math.PI) / 180
    rotOutW = Math.round((Math.abs(peakW * Math.cos(a)) + Math.abs(peakH * Math.sin(a))) / 2) * 2
    rotOutH = Math.round((Math.abs(peakW * Math.sin(a)) + Math.abs(peakH * Math.cos(a))) / 2) * 2
  }

  // Composite position. Without rotation the overlay input IS the current box,
  // so its top-left is the box's own. With rotation the input is the frozen
  // rotOutW×rotOutH box, which has to be re-centred on the box centre every
  // frame — the expression sibling of toRotatedPixelBox's centre-preserving
  // `x = xPx - (outW - scaledW)/2`.
  const xPxExpr = `round(${vw}*(0.5*(1-(${sxExpr}))+(${oxExpr})/100))`
  const yPxExpr = `round(${vh}*(0.5*(1-(${syExpr}))+(${oyExpr})/100))`
  // On the resized (and rotated) chain the corner is the box centre snapped to even, less half the box: half of a 4 px
  // box, or of the frozen rotate box (rotOutW, even), is a whole pixel, so no round() is needed. Position alone keeps
  // xPxExpr/yPxExpr (staticBoxPosition): a box of fixed size moves monotonically through the even snap already.
  const cxExpr = `2*round(${vw}*(0.5+(${oxExpr})/100)/2)`
  const cyExpr = `2*round(${vh}*(0.5+(${oyExpr})/100)/2)`
  const xExpr = emitRotate ? `${cxExpr}-${rotOutW / 2}` : `${cxExpr}-(${boxWExpr})/2`
  const yExpr = emitRotate ? `${cyExpr}-${rotOutH / 2}` : `${cyExpr}-(${boxHExpr})/2`

  return {
    peakW, peakH, needsAnimatedChain, emitRotate, rotOutW, rotOutH,
    boxWExpr, boxHExpr, xExpr, yExpr, xPxExpr, yPxExpr,
    // The exact geometry, unrounded, for the sub-pixel chain (§801): per-axis scale, offset in percent, and the angle in
    // degrees (null when the item is never turned).
    sxExpr, syExpr, oxExpr, oyExpr,
    rotDegExpr: maxAbsDeg > 0 ? (rotExpr ?? lit(staticGeom.rotation ?? 0, 'rotation')) : null,
    angleExpr: emitRotate
      ? (rotExpr ? `(${rotExpr})*PI/180` : `${lit(staticGeom.rotation ?? 0, 'rotation')}*PI/180`)
      : null,
  }
}

/**
 * Composite position for an item whose SIZE and ROTATION are static but whose
 * POSITION animates. The grown-box correction `toRotatedPixelBox` folds into
 * `box.x` is a constant here, so it is simply added to the moving top-left
 * rather than recomputed per frame.
 */
function staticBoxPosition(anim, box) {
  const dx = box.x - box.xPx
  const dy = box.y - box.yPx
  return {
    x: dx === 0 ? anim.xPxExpr : `round(${anim.xPxExpr}+${dx})`,
    y: dy === 0 ? anim.yPxExpr : `round(${anim.yPxExpr}+${dy})`,
  }
}

// ── Sub-pixel motion (§801) ─────────────────────────────────────────────────
//
// A keyframed box on an 8-bit canvas is drawn at its exact, unrounded place, size and angle every frame. The overlay
// can only place a picture at whole pixels (even ones, on the 4:2:0 composite), and `scale` only makes whole sizes, so
// a slow push or pan stepped: still, then a whole pixel, then still (34's bd6378f3 made those steps go one way only).
// Here the picture is resampled ONCE more, by `perspective` (cubic, re-evaluated per frame), onto its exact corners
// inside a fixed frame, and that frame is overlaid at a fixed even place. Nothing moves in whole pixels any more.
//
//   fit(P) → [opacity] → pad P by M, the margin smeared with the edge colour at alpha 0
//          → [scale per frame to an even size, only for a big zoom] → pad to the fixed frame F → perspective → overlay
//
// The margin is smeared, not black: the resample mixes the picture's edge with the margin, and against transparent
// black (straight alpha) an edge pixel half covered comes out dark, a 1 px rim that flickers as the box moves
// (measured 255 → 191 on white over white). premultiply/unpremultiply would do it too, but in 8 bits their round trip
// moves opaque pixels by 1 (measured on 8.1.2), and in 16 bits too once stored back at 8 for perspective.
//
// perspective is 8-bit only (8.1.2 inserts a 10-to-8-bit converter in front of it), so a 10-bit (HDR) canvas keeps the
// whole-pixel chain. perspective has no `t`: its frame counter `in` is 1 on the first frame (measured), and the
// item comes in at the segment's rate (an image's -framerate, a video's fps filter), so frame k is t = (in-1)/fps.
// The overlay, at a fixed place, has no clock of its own to agree with.
//
// The `scale` per frame is there for downscale quality only: perspective samples 4x4 taps, which alias when they
// shrink a picture far (a zoom out to half size). When the box never falls under BULK_BELOW of the fitted size, the
// fitted picture goes to perspective as it is, one resample.
const SUBPIXEL_MARGIN = 8
const SUBPIXEL_BULK_BELOW = 0.75
// How closely the chain's piecewise-linear curves follow an eased key, in pixels. Drawn exactly, a chord's joint shows
// as a jump in speed. Measured on an ease-in-out push whose edge travels 144 px in 3 s: from one frame to the next the
// speed changes by up to 0.21 px at the whole-pixel chain's 0.25 px, 0.10 px at 0.02 (the compiler's 63-segment cap),
// and 0.08 px in the keys themselves.
const SUBPIXEL_TOLERANCE = 0.02

/**
 * Where the fixed frame goes and how big it is: it holds the box at every frame of the segment (as far as the
 * canvas shows it, plus 3 px for the cubic taps), and the fitted picture with its margin.
 */
function subpixelPlan(item, kind, anim, { vw, vh, timeOffset, duration, fps, contentW: pw, contentH: ph }) {
  const m = SUBPIXEL_MARGIN
  const frames = Math.max(1, Math.ceil(duration * fps - 1e-6))
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, minRatio = Infinity
  for (let k = 0; k <= frames; k++) {
    const g = geometryAt(item, kind, timeOffset + Math.min(k / fps, duration))
    const bw = vw * (g.scaleX ?? g.scale ?? 1)
    const bh = vh * (g.scaleY ?? g.scale ?? 1)
    const cx = vw * (0.5 + (g.offsetX ?? 0) / 100)
    const cy = vh * (0.5 + (g.offsetY ?? 0) / 100)
    const a = anim.rotDegExpr ? ((g.rotation ?? 0) * Math.PI) / 180 : 0
    const hx = (Math.abs(bw * Math.cos(a)) + Math.abs(bh * Math.sin(a))) / 2
    const hy = (Math.abs(bw * Math.sin(a)) + Math.abs(bh * Math.cos(a))) / 2
    x0 = Math.min(x0, cx - hx); x1 = Math.max(x1, cx + hx)
    y0 = Math.min(y0, cy - hy); y1 = Math.max(y1, cy + hy)
    minRatio = Math.min(minRatio, Math.abs(bw) / pw, Math.abs(bh) / ph)
  }
  const span = (lo, hi, dim, content) => {
    let a = Math.max(lo - 3, -3)
    let b = Math.min(hi + 3, dim + 3)
    if (!(b > a)) { a = lo - 3; b = a }
    const at = 2 * Math.floor(a / 2)
    const size = Math.max(Math.ceil(b) - at, content + 2 * m + 4)
    return { at, size: size + (size % 2) }
  }
  const sx = span(x0, x1, vw, pw)
  const sy = span(y0, y1, vh, ph)
  return { m, pw, ph, fw: sx.size, fh: sy.size, x: sx.at, y: sy.at, bulk: minRatio < SUBPIXEL_BULK_BELOW, fps }
}

/**
 * The sub-pixel chain as filter parts, from `inLabel` (the fitted picture, pw x ph) to `outLabel` (the fixed frame).
 * `pre` runs on the fitted picture first (its opacity, a video's fps pin), `post` last (an image's setpts). `fmt` is the
 * 8-bit format the chain works in: gbrap for an image, yuva420p for a video (the composite's own, so nothing is
 * converted twice).
 */
function subpixelParts(anim, plan, { vw, vh, idx, inLabel, outLabel, pre = '', post = '', fmt }) {
  const { m, pw, ph, fw, fh, bulk, fps } = plan
  const sw = pw + 2 * m
  const sh = ph + 2 * m
  // The item's own curves, read at perspective's frame (t = (in-1)/fps). They hold only numbers, `t`, if and between.
  const T = `((in-1)/${fps})`
  const at = (e) => String(e).replace(/\bt\b/g, T)
  const bw = (tv) => `${vw}*(${tv(anim.sxExpr)})`
  const bh = (tv) => `${vh}*(${tv(anim.syExpr)})`
  // A big zoom's per-frame size, even, about the box's own: `scale` reads it at its `t`, perspective at its frame.
  const bulkW = (tv) => `2*round(${sw}*${bw(tv)}/${pw}/2)`
  const bulkH = (tv) => `2*round(${sh}*${bh(tv)}/${ph}/2)`
  const kx = bulk ? `(${bulkW(at)})/${sw}` : '1'
  const ky = bulk ? `(${bulkH(at)})/${sh}` : '1'
  // The source corner at input pixel (u, v), as a point of the box about its centre, in canvas pixels. perspective's
  // coordinates are pixel indices (0 is the first pixel's centre, W one past the last: measured), so an edge coordinate
  // is the index plus a half.
  const A = (u) => `(${bw(at)})*(((${u + 0.5})/(${kx})-${m})/${pw}-0.5)`
  const B = (v) => `(${bh(at)})*(((${v + 0.5})/(${ky})-${m})/${ph}-0.5)`
  const cx = `${vw}*(0.5+(${at(anim.oxExpr)})/100)-(${plan.x})-0.5`
  const cy = `${vh}*(0.5+(${at(anim.oyExpr)})/100)-(${plan.y})-0.5`
  let corner
  if (anim.rotDegExpr) {
    // Clockwise for a positive angle, about the box's centre, as `rotate` turns it (measured against it).
    const th = `(${at(anim.rotDegExpr)})*PI/180`
    corner = (u, v) => [
      `${cx}+cos(${th})*${A(u)}-sin(${th})*${B(v)}`,
      `${cy}+sin(${th})*${A(u)}+cos(${th})*${B(v)}`,
    ]
  } else {
    corner = (u, v) => [`${cx}+${A(u)}`, `${cy}+${B(v)}`]
  }
  const pts = [corner(0, 0), corner(fw, 0), corner(0, fh), corner(fw, fh)]
  const persp = 'perspective=' + pts.map(([x, y], i) => `x${i}='${x}':y${i}='${y}'`).join(':')
    + ':interpolation=cubic:sense=destination:eval=frame'
  const sizeStep = bulk ? `,scale=w='${bulkW((e) => e)}':h='${bulkH((e) => e)}':eval=frame` : ''
  return [
    `${inLabel}${pre}format=${fmt},pad=${sw}:${sh}:${m}:${m}:color=black@0.0,split=2[spc${idx}][spa${idx}]`,
    `[spa${idx}]alphaextract[spaa${idx}]`,
    `[spc${idx}]fillborders=left=${m}:right=${m}:top=${m}:bottom=${m}:mode=smear[spcs${idx}]`,
    `[spcs${idx}][spaa${idx}]alphamerge${sizeStep},pad=${fw}:${fh}:0:0:color=black@0.0${bulk ? ':eval=frame' : ''},`
      + `${persp}${post}${outLabel}`,
  ]
}

/**
 * The `[→ pad(peak, transparent) → rotate]` tail of an animated chain.
 *
 * Empty when the item never rotates. Otherwise it re-establishes a CONSTANT
 * frame size before `rotate` — which is the whole reason this exists, since
 * `rotate` mis-renders a resized input — by padding out to the peak box with a
 * TRANSPARENT fill. Transparent, not black: the item's own letterbox bars were
 * already synthesized by the static pad upstream, and painting more black here
 * would draw bars beyond the item's actual box.
 */
function animatedRotateStep(anim, alphaPin = false, tenBit = false) {
  if (!anim.emitRotate) return ''
  return `,${alphaPin ? `format=${tenBit ? 'yuva444p10le' : 'yuva420p'},` : ''}`
       + `pad=${anim.peakW}:${anim.peakH}:(ow-iw)/2:(oh-ih)/2:color=black@0.0:eval=frame,`
       + `rotate='${anim.angleExpr}':ow=${anim.rotOutW}:oh=${anim.rotOutH}:c=black@0.0`
}

/**
 * Warn, once per property, when a track could not be approximated within
 * tolerance. Task 2's compiler reports the cap on a return value, which proves
 * it noticed; this is the only place the information reaches an operator whose
 * export came out slightly coarse and who has no idea why.
 */
function warnIfCapped(item, kind) {
  return (prop, info) => {
    console.warn(
      `[montaj] ${kind} item ${item.id ?? item.src ?? '(unnamed)'}: '${prop}' keyframe curve `
      + `hit the ${info.segments}-segment cap; achieved ${info.maxError.toPrecision(3)} `
      + `vs a ${info.tolerance.toPrecision(3)} target (in ${prop} units). `
      + `The animation renders slightly coarser than the preview.`,
    )
  }
}

/** A crop rect is interpolated into the filter graph as TEXT, so only finite
 *  numbers may reach it. validate.py checks project files; this also covers any
 *  caller that skipped validate (PV55 T13). */
function isFiniteCrop(c) {
  return !!c && Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.w) && Number.isFinite(c.h)
}

/**
 * The largest frame, in pixels, the eval=frame `scale` of a keyframed crop
 * (movingCropChain: images and video) may produce. That scale renders the WHOLE
 * union at the deepest zoom's output resolution, so its peak frame is
 * ceil(uw*kMax) x ceil(uh*kMax) however the rest of the chain is built.
 * MEASURED (PV55 T13, ffmpeg 8.1.2): 15062x26846 (404 Mpx) rendered, at 4.2 GB
 * RSS; 18992x33724 failed the whole export ("Picture size ... is invalid",
 * ENOMEM), a plain zoom from the 9:16 framing of a 4032x3024 photo to the crop
 * tool's 2% limit.
 *
 * Past it the crop still animates, so the framing always matches the preview:
 * the chain renders at 1/S, S = sqrt(peak / budget), and is upscaled to the box
 * (by its own `scale` for an image, by the decrease-fit for a video). Only
 * sharpness gives, mostly at the zoomed-out end (PV55 F9). MEASURED (PV55
 * F9, that same zoom held at its deepest for half of 1 s, 1080x1920 box): the
 * peak frame is 6004x10661 at 1/3.80, 0.55 s and ~370 MB RSS, against a still
 * cover fit's 0.32 s and ~166 MB; a 256 Mpx budget took ~760 MB, hence 64 Mpx.
 */
const MAX_ANIMATED_CROP_PX = 64_000_000

const NOT_A_RECT = 'its crop is not a finite, non-empty rect'

/**
 * Every source-crop rect a keyframed item shows in this segment (PV55), sampled
 * through the shared `geometryAt` on a uniform grid plus the keys. null when any
 * of them is not a finite, non-empty rect: text from a hand-written project
 * must never reach the filter graph (PV55 T13).
 *
 * @returns {null | { cropTracks: object[], rects: {x: number, y: number, w: number, h: number}[] }}
 */
function sampleCropRects(item, kind, timeOffset, duration) {
  const cropTracks = item.keyframes.filter(
    (tr) => tr && CROP_KEYFRAME_PROPS.includes(tr.prop) && Array.isArray(tr.points) && tr.points.length > 0,
  )
  // Every rect the item shows in this segment: a uniform grid plus the keys.
  const probes = new Set([0, duration])
  for (let i = 0; i <= 120; i++) probes.add((duration * i) / 120)
  for (const tr of cropTracks) {
    for (const p of tr.points) {
      const local = p.t - timeOffset
      if (local >= 0 && local <= duration) probes.add(local)
    }
  }
  const rects = []
  for (const local of probes) {
    const c = geometryAt(item, kind, timeOffset + local).sourceCrop
    if (!isFiniteCrop(c) || !(c.w > 0) || !(c.h > 0)) return null
    rects.push(c)
  }
  return { cropTracks, rects }
}

/**
 * The moving crop at the heart of every keyframed source crop (PV55), shared by
 * images (animatedImageCrop) and video (animatedVideoCrop): a chain whose output
 * is a CONSTANT `bw`x`bh` frame showing the crop rect at each instant,
 * cover-fitted into `boxW`x`boxH` (or into that box at 1/S, past `budgetPx`).
 * The caller appends only what comes AFTER the fixed crop.
 *
 * WHY THIS SHAPE. Each point was measured (PV55 T1, ffmpeg 8.1.2); do not re-derive.
 *   - `crop` evaluates w/h ONCE; only x/y follow `t`. So the size change is done
 *     by `scale` at eval=frame (the source resized so the current rect lands at
 *     the box size), and a FIXED-size `crop` cuts the box out at a moving x/y.
 *   - `crop`'s own iw/ih are frozen at configuration, so x/y use `t` and
 *     literals only, never iw. That is why the source size is needed.
 *   - `crop` clamps x/y against its INPUT LINK's size. Straight after the
 *     eval=frame `scale` that is the current frame. Put ANY filter between them
 *     (`format=rgba` was the one measured) and the link keeps the first frame's
 *     size: a zoom-in silently freezes. Everything else goes AFTER the crop: an
 *     image's `scale` then `format=rgba` (bare at full resolution, `scale=box`
 *     at 1/S; either way it does the rgba conversion at box size), a video's
 *     decrease-fit, colour conversion and pad (the conversion breaks on a
 *     varying size too; see animatedGeometry). The zoom pixel tests, per kind,
 *     at full resolution and at 1/S, exist to catch exactly this.
 *
 * Not `zoompan`: it rounds its window to whole INPUT pixels (visible stepping on
 * a slow pan unless the source is upscaled first), and it is a frame generator
 * (`d`, `fps`, `on`/`in`) where every other animated step here is a function of `t`.
 *
 * Cost: the static pre-crop to the UNION of the rects shown keeps the per-frame
 * resize to the region the animation visits. A pan at one zoom resizes about
 * what a still cover fit does; a zoom-in resizes the union at its deepest zoom.
 * When that peak frame exceeds `budgetPx`, every size in the chain is divided by
 * S = sqrt(peak / budgetPx): the eval=frame scale uses k/S, the fixed crop is
 * floor(box/S), and the caller scales it back up to the box. The framing is the
 * same rect at every instant; only sharpness is lost.
 *
 * @param {number} SW, SH        the source's display size, pixels
 * @param {number} boxW, boxH    the size the current rect is cover-fitted into
 * @param {{cropTracks: object[], rects: object[]}} sampled  sampleCropRects' result
 * @param {number} shownW, shownH  the size, in OUTPUT pixels, the box finally
 *   shows at: the curve tolerance is a quarter of one of those pixels
 * @returns {{ hold: string } | { chain: string, bw: number, bh: number,
 *   S: number, downscaled: boolean, peakW: number, peakH: number }}
 */
function movingCropChain(item, SW, SH, boxW, boxH, sampled, timeOffset, onCap, budgetPx, shownW, shownH, evenX = false) {
  const { cropTracks, rects } = sampled
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0, minW = 1, minH = 1, kMax = 0
  for (const c of rects) {
    kMax = Math.max(kMax, boxW / (c.w * SW), boxH / (c.h * SH))
    x0 = Math.min(x0, c.x); y0 = Math.min(y0, c.y)
    x1 = Math.max(x1, c.x + c.w); y1 = Math.max(y1, c.y + c.h)
    minW = Math.min(minW, c.w); minH = Math.min(minH, c.h)
  }
  // The union in whole source pixels, origin on even pixels (a JPEG, and most
  // video, decodes 4:2:0).
  const ux = Math.max(0, Math.floor((x0 * SW) / 2) * 2)
  const uy = Math.max(0, Math.floor((y0 * SH) / 2) * 2)
  const uw = Math.min(SW, Math.ceil(x1 * SW)) - ux
  const uh = Math.min(SH, Math.ceil(y1 * SH)) - uy
  // Past the budget the whole chain runs at 1/S (MAX_ANIMATED_CROP_PX). S is
  // rounded UP to 6 decimals, and every size below is computed from the number
  // the graph reads. toFixed prints a plain decimal only below 1e21; an S that
  // large needs a rect under ~1e-15 of the image, which is empty in all but name.
  const peakW = Math.ceil(uw * kMax)
  const peakH = Math.ceil(uh * kMax)
  const sText = peakW * peakH > budgetPx
    ? (Math.ceil(Math.sqrt((peakW * peakH) / budgetPx) * 1e6) / 1e6).toFixed(6)
    : null
  const S = sText ? Number(sText) : 1
  if (!(S < 1e21)) return { hold: NOT_A_RECT }

  const base = item.sourceCrop ?? { x: 0, y: 0, w: 1, h: 1 }
  const exprFor = (prop, fallback, unitsPerPixel) => {
    const tr = cropTracks.find((x) => x.prop === prop)
    if (!tr) return String(fallback)
    const shifted = { prop, points: tr.points.map((p) => ({ ...p, t: p.t - timeOffset })) }
    const info = compileTrackExprInfo(shifted, { pixelTolerance: 0.25, unitsPerPixel })
    if (info.capped) onCap(prop, info)
    return info.expr ?? String(fallback)
  }
  // A crop-fraction error d moves the picture about d*shown/w output pixels,
  // worst at the deepest zoom (the smallest w, h).
  const X = exprFor('cropX', base.x, minW / shownW)
  const Y = exprFor('cropY', base.y, minH / shownH)
  const W = exprFor('cropW', base.w, minW / shownW)
  const H = exprFor('cropH', base.h, minH / shownH)

  // k: source px -> box px, the cover factor of the current rect into the box.
  // At 1/S it is k/S, and the fixed crop is the box at 1/S: FLOOR, so it always
  // fits inside the resized union (and at least 1 px, or `crop` fails the graph).
  const k = `max(${boxW}/((${W})*${SW}),${boxH}/((${H})*${SH}))`
  const kS = sText ? `(${k})/${sText}` : k
  const bw = sText ? Math.max(1, Math.floor(boxW / S)) : boxW
  const bh = sText ? Math.max(1, Math.floor(boxH / S)) : boxH
  // ceil, never round: the box must always fit inside the resized union.
  const xPx = `round(((${X})*${SW}-${ux})*${kS}+((${W})*${SW}*${kS}-${bw})/2)`
  // evenX (oddCropSafe): clamped first, because crop's own clamp can land on an
  // odd x. Against the scale's width, never `iw`: crop's expressions read the
  // first frame's size (the stale-clamp trap, WHY THIS SHAPE, above).
  const x = evenX ? `2*floor(clip(${xPx},0,ceil(${uw}*${kS})-${bw})/2)` : xPx
  const y = `round(((${Y})*${SH}-${uy})*${kS}+((${H})*${SH}*${kS}-${bh})/2)`
  // NOTHING may ever sit between the eval=frame `scale` and the fixed `crop`
  // below, for either kind, in EITHER branch (full resolution, or 1/S): not
  // `format=`, not the upscale, not a colour conversion. The crop would clamp
  // x/y against the FIRST frame's size and a zoom-in would silently freeze (WHY
  // THIS SHAPE, above). Guarded by the zoom cases in
  // test/image-crop.integration.test.mjs and test/video-crop.integration.test.mjs,
  // one per branch.
  return {
    chain: `crop=${uw}:${uh}:${ux}:${uy}:exact=1,`
         + `scale=w='ceil(${uw}*${kS})':h='ceil(${uh}*${kS})':eval=frame,`
         + `crop=${bw}:${bh}:x='${x}':y='${y}':exact=1`,
    bw, bh, S, downscaled: sText !== null, peakW, peakH,
  }
}

/** Items already warned about by {@link warnBlurOnBox}: once per item and kind per process, not per segment. */
const blurOnBoxWarned = new Set()

/**
 * One line for an operator reading the logs: why a spin, zoom or linear
 * blur's export is slow. Its picture's size is unknown, so it is planned on
 * the whole box after the scale (item-blur.js: correct, but a box many times
 * the footage's pixels, with the taps that size needs).
 */
export function warnBlurOnBox(kind, item, box) {
  const type = blurTypeOf(item)
  if (type === 'uniform') return
  const key = `${kind}:${item.id ?? item.src ?? ''}`
  if (blurOnBoxWarned.has(key)) return
  blurOnBoxWarned.add(key)
  console.warn(
    `[montaj] ${kind} item ${item.id ?? item.src ?? '(unnamed)'}: its picture's size is unknown`
    + `${kind === 'video' ? ' (no sourceWidth/sourceHeight, not probed)' : ' (the image could not be probed)'}, `
    + `so its ${type} blur runs on the whole ${box.w}x${box.h} box after the scale; the export may be much slower.`,
  )
}

/** One line for an operator reading the logs: why a keyframed crop looks soft. */
function warnCropDownscaled(kind, item, m, budgetPx) {
  console.warn(
    `[montaj] ${kind} item ${item.id ?? item.src ?? '(unnamed)'}: its animated crop's deepest zoom `
    + `needs a ${m.peakW}x${m.peakH} px frame, past the ${budgetPx} px budget, so the crop renders at `
    + `1/${m.S.toFixed(2)} resolution and is upscaled to the box. The framing is unchanged; it looks softer.`,
  )
}

/**
 * The keyframed source crop of an IMAGE (PV55), as a chain whose output is
 * exactly `boxW`x`boxH` rgba: the crop rect at each instant, cover-fitted into
 * the box (movingCropChain, then a `scale` and `format=rgba` after its fixed
 * crop). Returns null when the item has no crop keyframes, `{ chain }` when it
 * animates, and `{ hold: reason }` when it cannot (size unreadable, or a rect
 * that is not finite and positive): the caller then holds the crop at the
 * segment start and warns with the reason. A zoom past `budgetPx`
 * (MAX_ANIMATED_CROP_PX unless a test injects one) still animates, at 1/S.
 */
function animatedImageCrop(item, boxW, boxH, timeOffset, duration, onCap, budgetPx = MAX_ANIMATED_CROP_PX) {
  if (!hasCropKeyframes(item)) return null
  // probedWidth/probedHeight are a test seam here. render.js stamps them on VIDEO items only,
  // from probeVideoGeometry, which reads a JPEG's STORED size (EXIF ignored). Never stamp them
  // on an image that way: the animated crop would use the wrong axes on a rotated photo.
  const dims = item.probedWidth > 0 && item.probedHeight > 0
    ? { width: item.probedWidth, height: item.probedHeight }
    : probeImageDisplaySize(item.src)
  if (!dims) return { hold: 'could not read its size' }
  const sampled = sampleCropRects(item, 'image', timeOffset, duration)
  if (!sampled) return { hold: NOT_A_RECT }
  const m = movingCropChain(item, dims.width, dims.height, boxW, boxH, sampled, timeOffset, onCap, budgetPx, boxW, boxH)
  if (m.hold) return m
  if (m.downscaled) warnCropDownscaled('image', item, m, budgetPx)
  // AFTER the fixed crop, never between it and the eval=frame scale (movingCropChain).
  return { chain: `${m.chain},${m.downscaled ? `scale=${boxW}:${boxH},format=rgba` : 'scale,format=rgba'}` }
}

/**
 * Whether ffmpeg's exact `crop` may start at an odd x in frames of `pixFmt`.
 * MEASURED (ffmpeg 8.1.2, one frame cropped at x 1074 and 1075): at the odd x,
 * yuv420p10le and yuv422p10le misread their chroma and come out magenta (a keyed
 * pan on an HLG clip did on 61 of 129 frames), and p010le swaps U and V;
 * yuv420p and yuv444p10le are the same at both. Safe: 8-bit planar formats, and
 * formats with no horizontal subsampling. Any other, or no probe, is unsafe.
 */
function oddCropSafe(pixFmt) {
  if (typeof pixFmt !== 'string') return false
  return /^yuv[ja]?4(20|22|11|10)p$/.test(pixFmt)
    || /^(yuva?444p|yuvj444p|gbra?p|gray|ya\d|rgb|bgr|argb|abgr|rgba|bgra|0rgb|0bgr)/.test(pixFmt)
}

/**
 * The keyframed source crop of a VIDEO (PV55 phase 2), as a chain for the crop
 * slot of buildVideoItemFilterParts: its output is a CONSTANT `width`x`height`
 * frame holding the crop rect at each instant, so the decrease-fit, the colour
 * conversion, the pad and the rotate after it all see one frame size, exactly
 * as they do for a still crop.
 *
 * That frame is cut at the size the picture is SHOWN (D1): the largest rect's
 * fit into the box, even, never above that rect in source pixels (RW x RH,
 * even). A rect smaller than its box keeps its own pixels and the decrease-fit
 * upscales it, as it does a still crop. Cut at source size instead, a 4K zoom
 * resized every frame to 4K and more, then threw most of it away in the
 * decrease-fit (MEASURED, PV55 D1, ffmpeg 8.1.2: a 4K clip zooming 1x to 2x in
 * a 1080x1920 box, 1 s at 30 fps, 379 ms / 1.08 GB RSS source-sized against
 * 243 ms / 498 MB shown-sized; uncropped 128 ms / 439 MB). Past the budget the
 * frame is that at 1/S, and the decrease-fit upscales it.
 *
 * The rect is cover-fitted into that frame, so a key whose pixel aspect is off
 * by validate's 1% tolerance (or by the even rounding) trims a sliver instead
 * of reading past the rect. In a format where an odd crop x breaks the chroma
 * (oddCropSafe) the window moves on even x only. The caller has checked
 * `hasCropKeyframes` and `cropSourceSize` (the size every video crop is cut
 * in). A `cover` fit (§669) cuts the window at the box's aspect, so the
 * rect covers it and the head's increase-fit only scales it.
 * Returns `{ chain, width, height }`, or `{ hold: reason }` for a rect that is
 * not finite and positive (the caller then holds the crop at the segment start).
 *
 * @param {number} fitW, fitH  the box the decrease-fit fits it into (the PEAK
 *   unrotated box when the box itself animates): the shown size, and the curve
 *   tolerance
 */
function animatedVideoCrop(item, fitW, fitH, timeOffset, duration, onCap, budgetPx = MAX_ANIMATED_CROP_PX, fit = 'contain') {
  const { width: SW, height: SH } = cropSourceSize(item)
  const sampled = sampleCropRects(item, 'video', timeOffset, duration)
  if (!sampled) return { hold: NOT_A_RECT }
  let maxW = 0
  let maxH = 0
  for (const c of sampled.rects) {
    maxW = Math.max(maxW, c.w * SW)
    maxH = Math.max(maxH, c.h * SH)
  }
  const RW = Math.max(2, Math.round(maxW / 2) * 2)
  const RH = Math.max(2, Math.round(maxH / 2) * 2)
  const shown = fit === 'cover' ? coverWindowSize(RW, RH, fitW, fitH) : decreaseFitSize(RW, RH, fitW, fitH)
  // D1: the fixed crop is the SHOWN size, which nothing after it enlarges:
  //  - the head's decrease-fit fits into this same fitW x fitH, so on this size
  //    it is a no-op (the box is even, one side equals it, the other is inside
  //    it); it upscales only the RW x RH cap or the 1/S crop, as it always has;
  //  - fitW x fitH is the PEAK unrotated box (animatedGeometry), and the tail's
  //    eval=frame scale only shrinks the peak to the current box;
  //  - the conversion, the cutout grade and the pad never resize, `rotate` turns
  //    pixels 1:1 into a larger canvas, and overlay composites 1:1.
  const BW = Math.max(2, Math.min(RW, Math.round(shown.width / 2) * 2))
  const BH = Math.max(2, Math.min(RH, Math.round(shown.height / 2) * 2))
  const m = movingCropChain(item, SW, SH, BW, BH, sampled, timeOffset, onCap, budgetPx,
    Math.max(1, shown.width), Math.max(1, shown.height), !oddCropSafe(item.probedPixFmt))
  if (m.hold) return m
  if (m.downscaled) warnCropDownscaled('video', item, m, budgetPx)
  return { chain: m.chain, width: m.bw, height: m.bh }
}

function rotateFilterStep(box, alphaPin = false, tenBit = false) {
  if (box.isIdentity) return ''
  const pin = alphaPin ? `format=${tenBit ? 'yuva444p10le' : 'yuva420p'},` : ''
  return `,${pin}rotate=${box.rotationDeg}*PI/180:ow=${box.outW}:oh=${box.outH}:c=black@0.0`
}

// The geometry of an overlay whose transform is ALREADY baked into its capture:
// the identity. Built by `geometryFor` from an empty item rather than written
// out as an object literal, so it cannot drift from the defaults that function
// applies. Consumed only by buildOverlayFilterParts' keyframed branch.
const BAKED_OVERLAY_GEOMETRY = geometryFor({}, 'overlay')

/**
 * Build filter-graph parts for one image item.
 *
 * The chain is: source crop → fit → [box animation] → setpts. A still
 * `sourceCrop` (PV55) is cut first, in the image's own pixels, and then the fit
 * runs on it as always, so all three fits honour it. A KEYFRAMED crop replaces
 * both steps with animatedImageCrop's chain, which always COVERS the box
 * (`imageFitFor`): a per-frame contain or fill of a changing crop would need
 * per-frame bars.
 *
 * @param {object} item       — the image item from segment.items
 * @param {number} vw         — canvas width  (pixels)
 * @param {number} vh         — canvas height (pixels)
 * @param {number} idx        — ffmpeg input index for this item
 * @param {string} videoLabel — current composite label, e.g. '[canvas]'
 * @param {number} duration   — segment duration in seconds (used for -t)
 * @param {number} [segStart] — segment start on the timeline (seconds)
 * @param {{ cropBudgetPx?: number, toHdr?: string|null, whiteNits?: number, dryRun?: boolean,
 *   fps?: number, maskBase?: string }} [opts]
 *   `cropBudgetPx` is a test seam: the animated crop's pixel budget,
 *   MAX_ANIMATED_CROP_PX when absent. No production caller passes it.
 *   `toHdr` ('hdr_hlg' or 'hdr_pq'): map the image into that space through the
 *   graphics mapping (hdr-graphics.js); encodeSegment sets it for an HDR
 *   segment; `whiteNits` is GRAPHICS_WHITE_NITS when absent. `dryRun` names
 *   the mapping's LUT without writing it. `fps` samples keyframed opacity and
 *   a keyframed mask (30 when absent). `maskBase`: where the item's mask file
 *   goes, without its extension; without it a `mask` is not drawn. `matrix`
 *   ('bt709' | 'bt2020') and `canvasPixFmt` (the segment's outputPixFmt) are
 *   the canvas a blend mode composites in (item-blend.js); SDR when absent.
 * @returns {{ inputArgs: string[], filterParts: string[], newVideoLabel: string,
 *   maskInputArgs?: string[], maskJobs?: import('./item-mask.js').ItemMaskPlan[] }}
 *   The mask keys are present only for a masked item: its mask file is ffmpeg
 *   input `idx + 1`, and the caller writes each job before the encode.
 */
/**
 * blendCompositeParts' options from a builder's `opts` (`matrix`,
 * `canvasPixFmt`, `fps`, which encodeSegment passes) and the composite's own.
 * Without them (a caller that is not encodeSegment) the canvas is the SDR one.
 */
function blendOpts(opts, o) {
  const canvasPixFmt = opts?.canvasPixFmt ?? 'yuv420p'
  return {
    ...o,
    x: String(o.x), y: String(o.y),
    tenBit: canvasPixFmt.includes('10'),
    matrix: opts?.matrix ?? 'bt709',
    canvasPixFmt,
    fps: opts?.fps ?? 30,
    duration: ffSeconds(o.duration),
    out: `[iv${o.idx}]`,
  }
}

/**
 * The `overlay` format of a layer's composite. A 10-bit canvas (HDR) keeps 10
 * bits: `yuv420`, overlay's default, converts the canvas and everything on it
 * to 8-bit yuv420p (measured: a 10-bit ramp steps by 4). Otherwise `sdr`,
 * today's flag, so every SDR graph stays byte-identical. §619.
 */
function compositeFormat(canvasPixFmt, sdr) {
  return canvasPixFmt?.includes('10') ? 'yuv420p10' : sdr
}

// NOTE: item.speed is intentionally ignored here — a still image has no
// motion to time-scale, so speed is a no-op for image items (unlike video,
// where it re-times decoded frames).
export function buildImageItemFilterParts(item, vw, vh, idx, videoLabel, duration, segStart, opts) {
  // Geometry comes from the shared resolver — see @bycrux/timeline-core's
  // src/geometry.js. This file used to carry its own copy of the formula; three
  // copies lived here and a fourth in the editor, which is what KNOWN-DIVERGENCES
  // D9 tracked. Equivalence is pinned by timeline-core's switchover sweep.
  // toRotatedPixelBox DELEGATES to toPixelBox for scaledW/scaledH, so those are
  // the same integers this line has always produced; it adds the bounding box a
  // rotated frame grows into (outW/outH) and the centre-preserving top-left to
  // composite that box at (box.x/box.y). At rotation absent/0/360 the grown box
  // IS the unrotated box, so box.x/box.y are exactly toPixelBox's x/y and every
  // string below is unchanged.
  const box = toRotatedPixelBox(geometryFor(item, 'image'), vw, vh)
  const { scaledW, scaledH } = box

  // ITEM-relative timeline seconds at the instant ffmpeg's `t` reads 0. The
  // input is `-loop 1 -t duration`, so PTS start at 0 and `t` runs 0..duration
  // in SEGMENT time — hence the shift is (segStart - item.start), the same
  // quantity the video path calls seekOffset. `segStart` is optional so
  // sample-frame.js's six-argument call keeps working; its pseudo-item never
  // carries `keyframes`, so the animated branch cannot engage there anyway.
  const imgOffset = segStart == null ? 0 : Math.max(0, segStart - (item.start ?? 0))
  // On an 8-bit canvas every keyframed image takes the sub-pixel chain (§801). A 10-bit canvas keeps the whole-pixel one.
  const eightBit = !opts?.toHdr && !String(opts?.canvasPixFmt ?? '').includes('10') && !opts?.wholePixel
  const anim = animatedGeometry(item, 'image', vw, vh, imgOffset, duration, warnIfCapped(item, 'image'),
    eightBit ? { pixelTolerance: SUBPIXEL_TOLERANCE } : undefined)

  // A resized box reads `t` per IMAGE frame (its eval=frame scale) and the overlay per OUTPUT frame: a looped image comes
  // in at the image demuxer's 25 fps, so in a 30 fps segment the size and the place came from different instants and
  // the box jumped 2 px back on the frames the overlay repeated an image frame (34, 5.43.0). Its frames come at the
  // segment's own rate now. A still image keeps its input exactly as before.
  // The sub-pixel chain redraws the image per frame, so a pan (position only) comes in at the segment's rate too.
  const subpixel = Boolean(anim) && eightBit
  const inputArgs = anim?.needsAnimatedChain || subpixel
    ? ['-framerate', String(opts?.fps ?? 30), '-loop', '1', '-t', ffSeconds(duration), '-i', item.src]
    : ['-loop', '1', '-t', ffSeconds(duration), '-i', item.src]
  const filterParts = []

  // Fit the source image into its scaledW×scaledH box. Default 'cover' preserves
  // aspect ratio and fills the box (cropping overflow); 'contain' preserves AR and
  // letterboxes with transparency; 'fill' is the legacy stretch-to-box behavior
  // (does NOT preserve AR — kept only for explicit opt-in). Mirrors the AR-safe
  // treatment the video branch already applies via force_original_aspect_ratio.
  const fit = imageFitFor(item)
  // When animated, the fit runs to the PEAK box and the varying resize is
  // appended after it. All three fits stay correct under that split because the
  // peak box and every animated box share the CANVAS's aspect ratio, so the
  // trailing resize is uniform and changes framing in none of them.
  const fitW = anim?.needsAnimatedChain ? anim.peakW : scaledW
  const fitH = anim?.needsAnimatedChain ? anim.peakH : scaledH
  // PV55: the source crop, BEFORE the fit. Keyframed: a chain that outputs the
  // fitted box itself (animatedImageCrop). Held still: `sourceCrop` in the
  // image's own pixels, then the fit as always. No stored size is needed there.
  const cropAnim = animatedImageCrop(item, fitW, fitH, imgOffset, duration, warnIfCapped(item, 'image'), opts?.cropBudgetPx)
  let stillCrop = item.sourceCrop
  if (cropAnim?.hold) {
    stillCrop = geometryAt(item, 'image', imgOffset).sourceCrop
    console.warn(`[montaj] image item ${item.id ?? item.src}: ${cropAnim.hold}, so its animated crop is held at ${imgOffset}s`)
  }
  const cropStep = !cropAnim?.chain && isFiniteCrop(stillCrop) && stillCrop.w > 0 && stillCrop.h > 0 && !isFullFrameCrop(stillCrop)
    ? `crop=w='round(iw*${stillCrop.w})':h='round(ih*${stillCrop.h})':x='round(iw*${stillCrop.x})':y='round(ih*${stillCrop.y})':exact=1,`
    : ''
  // A blur (item-blur.js) runs on the fitted picture, before a `contain`
  // fit's transparent pad, so its edges stay opaque. In planar RGB with the
  // image's own alpha put back, then RGBA again, so every fit still ends in
  // `format=rgba`. On an animated box it runs at the peak box with a
  // per-frame sigma. '' (and every string below unchanged) without one.
  // A linear blur's picture: the box itself after a cover or fill fit (and a
  // keyframed crop's chain), anything the box holds after a contain fit. A
  // spin or zoom's plan depends on the picture's size (its taps, and so what
  // each pass keeps at the picture's edges), so a contain fit gets it from
  // the image's own size (one cached probe), as the preview knows it.
  let picture = { w: fitW, h: fitH, exact: fit !== 'contain' || Boolean(cropAnim?.chain) }
  const radialBlur = blurOf(item) > 0 && (blurTypeOf(item) === 'spin' || blurTypeOf(item) === 'zoom')
  if (radialBlur && !picture.exact) {
    const size = probeImageDisplaySize(item.src)
    if (size) {
      const c = isFiniteCrop(stillCrop) && stillCrop.w > 0 && stillCrop.h > 0 && !isFullFrameCrop(stillCrop) ? stillCrop : null
      const iw = c ? Math.round(size.width * c.w) : size.width
      const ih = c ? Math.round(size.height * c.h) : size.height
      const f = decreaseFitSize(iw, ih, fitW, fitH)
      picture = { w: f.width, h: f.height, exact: true }
    }
  }
  if (radialBlur && !picture.exact) warnBlurOnBox('image', item, { w: fitW, h: fitH })
  const blurCore = blurFilterStep(item, {
    vw, vh, format: IMAGE_BLUR_FORMAT, alpha: true, name: 'bl' + idx,
    picture,
    // A 10-bit (HDR) canvas moves spin and zoom's copies in 16 bits (item-blur.js).
    precise: Boolean(opts?.toHdr),
    // Spin and zoom's centre is a fraction of this box.
    box: { w: fitW, h: fitH },
    animated: anim?.needsAnimatedChain
      ? { kind: 'image', peakW: anim.peakW, peakH: anim.peakH, offset: imgOffset, duration, fps: opts?.fps ?? 30 }
      : undefined,
  })
  const blur = blurCore ? `${blurCore},format=rgba` : ''
  let fitChain
  if (fit === 'contain') {
    fitChain = `scale=${fitW}:${fitH}:force_original_aspect_ratio=decrease,format=rgba,${blur ? blur + ',' : ''}`
             + `pad=${fitW}:${fitH}:(ow-iw)/2:(oh-ih)/2:color=black@0.0`
  } else if (fit === 'fill') {
    fitChain = `scale=${fitW}:${fitH},format=rgba${blur ? ',' + blur : ''}`
  } else { // 'cover' (default)
    fitChain = `scale=${fitW}:${fitH}:force_original_aspect_ratio=increase,`
             + `crop=${fitW}:${fitH},format=rgba${blur ? ',' + blur : ''}`
  }
  // A keyframed crop's chain always covers the box (animatedImageCrop).
  fitChain = cropAnim?.chain ? `${cropAnim.chain}${blur ? ',' + blur : ''}` : (cropStep + fitChain)
  // A blurred still whose picture does not change over time (no animated box,
  // no animated crop) is blurred ONCE: one frame goes through the fit and the
  // blur, and `loop` replays it for the item's duration. `-loop 1` would push
  // every frame through gblur (measured: a 2 s 1080x1920 image, 1.7 s without
  // a blur, 6.9 s with one). The replay's timestamps are rebuilt at the
  // input's frame rate, and the `trim` ends it where `-t` ended the input.
  if (blur && !anim?.needsAnimatedChain && !cropAnim?.chain) {
    fitChain = `trim=end_frame=1,${fitChain},loop=loop=-1:size=1,setpts=N/FRAME_RATE/TB,trim=duration=${ffSeconds(duration)}`
  }
  // No alpha pin on the rotate: all three fit chains already run through
  // `format=rgba`, so the transparent pad and `c=black@0.0` corners are
  // representable exactly as the static path assumes.
  // The opacity mixer goes before the animated resize (§672): behind it ffmpeg's converter was configured on the
  // first frame and drew every later one at the first frame's size. The fit chains end in `format=rgba`, so the
  // mixer has its alpha plane here.
  const op = opacityFilterStep(item, 'op' + idx, imgOffset, duration, opts?.fps ?? 30)
  const opInChain = (anim?.needsAnimatedChain || subpixel) && op ? `,${op}` : ''
  const animStep = anim?.needsAnimatedChain
    ? `${opInChain},scale=w='${anim.boxWExpr}':h='${anim.boxHExpr}':eval=frame${animatedRotateStep(anim, false)}`
    : ''
  // Rotate AFTER the fit chain, BEFORE setpts: the fit chain is what establishes
  // the scaledW×scaledH box rotation is defined against, and setpts is timing,
  // not geometry, so it neither cares nor should pay for the grown frame. No
  // alpha pin — all three fit chains above run through `format=rgba`, so the
  // `c=black@0.0` corners are already representable.
  // An HDR segment maps the image through the same graphics mapping as the
  // overlay captures (hdr-graphics.js), so an image and a CSS swatch of the same
  // colour land on the same code value. Before this an image item went into the
  // HDR canvas unconverted, its sRGB values read as HLG/PQ signal. Right after
  // the fit, on the fitted box: nothing upstream converts an image item
  // (render.js hands encode-segment the project's own file), and the box
  // animation and rotate after it work on mapped pixels.
  const toHdr = opts?.toHdr
    ? `,${graphicsToHdrChain(opts.toHdr, { input: 'rgb', write: !opts.dryRun, whiteNits: opts.whiteNits })}`
    : ''
  const geometryStep = anim?.needsAnimatedChain ? animStep : rotateFilterStep(box)
  // The mask (§616) cuts the FITTED box, the frame its fractions are measured
  // against: after the fit and the HDR mapping, before the animated resize and
  // the rotate, so it scales and turns with the image exactly as the preview's
  // SVG clip does. Its pre-pass file is the input right after the image's own
  // (`idx + 1`, wired by encodeSegment). Every fit ends in `format=rgba` and
  // the HDR mapping in `yuva444p10le`, so the alpha the mask multiplies is
  // already there; the HDR one is 10-bit, and the mask matches it rather than
  // leave ffmpeg to insert a gray -> gray10le scaler. No `maskBase` (the still
  // sampler, sample-frame.js) means no mask: there is no file to read.
  const mask = opts?.maskBase
    ? planItemMask(item, fitW, fitH, imgOffset, duration, opts?.fps ?? 30, opts.maskBase)
    : null
  let subAt = null
  if (subpixel) {
    // The sub-pixel chain (§801) takes the fitted (and masked) picture, its opacity first.
    if (mask) {
      filterParts.push(
        `[${idx}:v]${fitChain}[imgb${idx}]`,
        ...maskFilterParts(`[imgb${idx}]`, idx + 1, `[imgm${idx}]`, { tenBit: false }),
      )
    } else {
      filterParts.push(`[${idx}:v]${fitChain}[imgm${idx}]`)
    }
    const plan = subpixelPlan(item, 'image', anim, { vw, vh, timeOffset: imgOffset, duration, fps: opts?.fps ?? 30, contentW: fitW, contentH: fitH })
    filterParts.push(...subpixelParts(anim, plan, {
      vw, vh, idx, inLabel: `[imgm${idx}]`, outLabel: `[img${idx}]`,
      pre: op ? `${op},` : '', post: ',setpts=PTS-STARTPTS', fmt: 'gbrap',
    }))
    subAt = { x: plan.x, y: plan.y }
  } else if (mask) {
    filterParts.push(
      `[${idx}:v]${fitChain}${toHdr}[imgb${idx}]`,
      ...maskFilterParts(`[imgb${idx}]`, idx + 1, `[imgm${idx}]`, { tenBit: Boolean(opts?.toHdr) }),
      // geometryStep carries its own leading comma, as it does after the fit.
      `[imgm${idx}]${geometryStep.slice(1)}${geometryStep ? ',' : ''}setpts=PTS-STARTPTS[img${idx}]`,
    )
  } else {
    filterParts.push(
      `[${idx}:v]${fitChain}${toHdr}${geometryStep},setpts=PTS-STARTPTS[img${idx}]`
    )
  }
  let src = `[img${idx}]`
  // Static opacity keeps its plain mixer; a keyframed one is a sendcmd-driven
  // mixer sampled at the segment's fps (a missing fps means 30: sample-frame
  // renders one instant, and Task 6 gives it a sampled scalar instead).
  if (op && !opInChain) {
    filterParts.push(`${src}${op}[imgop${idx}]`)
    src = `[imgop${idx}]`
  }
  // box.x/box.y, not the unrotated x/y: a rotated frame arrives here at
  // outW×outH, so compositing it at the unrotated top-left would translate it
  // by half the growth instead of turning it in place.
  // The sub-pixel frame sits still at its even place; its picture moves inside it.
  const iPos = subpixel ? null : anim
    ? (anim.needsAnimatedChain ? { x: anim.xExpr, y: anim.yExpr } : staticBoxPosition(anim, box))
    : null
  const iAt = subAt ?? { x: box.x, y: box.y }
  const blend = blendModeOf(item)
  const imgComposite = compositeFormat(opts?.canvasPixFmt, '')
  const imgFmt = imgComposite ? ':format=' + imgComposite : ''
  if (blend !== 'normal') {
    // A blend mode (§616) replaces this overlay with item-blend.js's graph,
    // which places the image with the same x/y (expressions included) and
    // merges it with this overlay's own format (imgFmt).
    filterParts.push(...blendCompositeParts(blendOpts(opts, {
      backdrop: videoLabel, item: src, mode: blend, idx, vw, vh, duration, overlayFormat: imgFmt,
      x: iPos ? `'${iPos.x}'` : iAt.x, y: iPos ? `'${iPos.y}'` : iAt.y,
    })))
  } else {
    filterParts.push(
      `${videoLabel}${src}overlay=` +
      `x=${iPos ? `'${iPos.x}'` : iAt.x}:y=${iPos ? `'${iPos.y}'` : iAt.y}` +
      `${imgFmt}:shortest=0[iv${idx}]`
    )
  }
  const newVideoLabel = `[iv${idx}]`

  // The mask's keys only when there is a mask: callers and tests that compare
  // the whole result (JSON round trips included) see the shape they always did.
  return mask
    ? { inputArgs, filterParts, newVideoLabel, maskInputArgs: mask.inputArgs, maskJobs: [mask] }
    : { inputArgs, filterParts, newVideoLabel }
}

/** Twin of lib/normalize.py HDR_TO_SDR_DENOISE_VF. */
export const HDR_TO_SDR_DENOISE_VF = 'hqdn3d=1.5:1.5:3:3'

/**
 * The head of the chain of a clip that is read before it has been converted (`item.convertTo`, render.js
 * clipsReadDirectly), in place of its trim: every step lib/normalize.py's conversion takes, in its order and at the
 * clip's own size, so that what follows gets the frames the converted file would have given, without the file.
 * `_build_ffmpeg_cmd` there is its twin (tests/test_converted_while_reading.py compares the two).
 *
 * The times come first. An encoder writes its pictures on the steps of the clip's frame rate, so the converted file's
 * lie exactly there; a phone's own are a tick early or late, and against the segment's grid a picture a tick late is
 * shown one frame later: one doubled, one missing. `near` is where the input seek went, for the steps count from the
 * clip's start. 1/120000 s holds a frame of every usual rate, 29.97 and 23.976 included, without a remainder.
 *
 * @param {object} item          the clip as render.js stamped it, `colorTransfer` being the original's own
 * @param {{near: number, fine: string} | null} seek  twoStageSeek's
 * @param {number} srcDur        source seconds the segment takes
 */
function conversionHead(item, seek, srcDur, { zscaleAvailable, lut3dAvailable }) {
  const from = detectFromTransfer(item.colorTransfer)
  const srcUntagged = item.colorTransfer === 'unknown'
  const near = seek ? seek.near : 0
  const onItsSteps = `settb=1/120000,setpts='if(gt(FR,0),round((round((T+${near})*FR)/FR-${near})/TB),PTS)',`
  const denoise = isHdr(from) && !isHdr(item.convertTo) ? `${HDR_TO_SDR_DENOISE_VF},` : ''
  const trim = seek ? `trim=start=${seek.fine}:duration=${ffSeconds(srcDur)},` : ''
  // The master look, whatever --sdr-curve says: the converted file is graded with it too.
  const conversion = buildColorConversionFilter(from, item.convertTo, zscaleAvailable, { hasLut3d: lut3dAvailable, srcUntagged })
    || (srcUntagged ? UNTAGGED_AS_BT709_VF : '')
  return `${onItsSteps}${trim}${denoise}${conversion ? `${conversion},` : ''}format=${specFor(item.convertTo).outputPixFmt},`
}

/**
 * Build filter-graph parts for one video clip item.
 * Does NOT include the audio extraction step — that stays in the caller.
 *
 * @param {object} item             — the video item from segment.items
 * @param {number} vw               — canvas width  (pixels)
 * @param {number} vh               — canvas height (pixels)
 * @param {number} idx              — ffmpeg input index for this item
 * @param {string} videoLabel       — current composite label, e.g. '[canvas]'
 * @param {object} opts
 * @param {number}  opts.segStart         — segment.start (seconds)
 * @param {number}  opts.duration         — segment duration (seconds)
 * @param {string}  opts.projectColorSpace — e.g. 'sdr_bt709'
 * @param {boolean} opts.zscaleAvailable  — whether ffmpeg has zscale
 * @param {boolean} [opts.lut3dAvailable] — whether ffmpeg has lut3d; omitted → probed
 * @param {string|null} [opts.sdrCurve]   — look curve id for the HDR→SDR LUT
 * @param {number} [opts.cropBudgetPx]    — test seam: a keyframed crop's pixel
 *   budget, MAX_ANIMATED_CROP_PX when absent. No production caller passes it.
 * @param {boolean} [opts.wholePixel]     — test seam: a keyframed item takes the whole-pixel chain a 10-bit canvas
 *   takes, on any canvas (§801). No production caller passes it.
 * @param {number} [opts.fps]             — samples keyframed opacity and a keyframed mask (30 when absent)
 * @param {string} [opts.maskBase]        — where the item's mask file goes, without
 *   its extension; without it a `mask` is not drawn
 * @param {string} [opts.matrix]          — the canvas's YUV matrix for a blend mode
 *   ('bt709' | 'bt2020'); 'bt709' when absent
 * @param {string} [opts.canvasPixFmt]    — the segment's outputPixFmt, for a blend
 *   mode; 'yuv420p' when absent
 * @returns {{ inputArgs: string[], filterParts: string[], newVideoLabel: string,
 *   audioTrim: string, maskInputArgs?: string[], maskJobs?: object[] }} audioTrim
 *   is the head of this item's audio chain, which must cut the same source
 *   window as the video (the caller builds the audio). The mask keys are present
 *   only for a masked item, as on the image path.
 */
export function buildVideoItemFilterParts(item, vw, vh, idx, videoLabel, opts) {
  const { segStart, duration, projectColorSpace, zscaleAvailable,
          lut3dAvailable, sdrCurve, cropBudgetPx } = opts

  // A clip read before it has been converted: conversionHead gives the converted file's frames, so everything below
  // sees the item as it would be on that file.
  const unconverted = item.convertTo ? item : null
  if (unconverted) {
    const spec = specFor(item.convertTo)
    item = { ...item, colorTransfer: spec.transferValues[0], probedPixFmt: spec.outputPixFmt }
  }

  // Geometry comes from the shared resolver — see @bycrux/timeline-core's
  // src/geometry.js. This file used to carry its own copy of the formula; three
  // copies lived here and a fourth in the editor, which is what KNOWN-DIVERGENCES
  // D9 tracked. Equivalence is pinned by timeline-core's switchover sweep.
  // See the note on the image path: toRotatedPixelBox delegates for
  // scaledW/scaledH and adds the grown box plus its centre-preserving top-left.
  const box = toRotatedPixelBox(geometryFor(item, 'video'), vw, vh)
  const { scaledW, scaledH } = box

  const inPt = item.inPoint ?? 0
  const seekOffset = Math.max(0, segStart - item.start)
  // Per-clip playback speed (montaj/speed feature): at speed S the clip
  // consumes S× the source per timeline-second, so the seek advance and the
  // input trim window both scale by S. STRICT NO-OP at S undefined/1 — every
  // string below must stay byte-identical to the pre-speed pipeline (two
  // frozen encode-args goldens depend on it), so the `*speed` arithmetic only
  // runs when hasSpeed is true.
  const speed = item.speed == null ? item.speed : positiveNumber(item.speed, 'speed')  // §563: text in the graph
  const hasSpeed = speed != null && speed !== 1
  const actualIn = hasSpeed ? inPt + seekOffset * speed : inPt + seekOffset

  // `seekOffset` is ITEM-relative TIMELINE seconds at the instant ffmpeg's `t`
  // reads 0, which is exactly the base `Keyframe.t` is authored in — so it is
  // the shift the compiler needs, and it is speed-independent. Speed scales the
  // SOURCE seek (`actualIn`, above) because a 2x clip eats 2x the source per
  // timeline-second; it does not scale timeline time. `setpts` at the head of
  // the chain divides PTS by the speed, so every downstream filter's `t` is
  // already back in timeline seconds. Verified against real footage at 1x, 2x
  // and 0.5x: the animation lands identically at all three.
  // On an 8-bit canvas every keyframed clip takes the sub-pixel chain (§801). A 10-bit canvas keeps the whole-pixel one.
  const eightBit = !isHdr(projectColorSpace) && !String(opts.canvasPixFmt ?? '').includes('10') && !opts.wholePixel
  const anim = animatedGeometry(item, 'video', vw, vh, seekOffset, duration, warnIfCapped(item, 'video'),
    eightBit ? { pixelTolerance: SUBPIXEL_TOLERANCE } : undefined)

  // ProRes 4444 (.mov from remove-bg) has alpha: format=auto. A 10-bit canvas
  // composites at yuv420p10 either way (§619).
  const ovFmt = ':format=' + compositeFormat(opts.canvasPixFmt, item.src.endsWith('.mov') && !unconverted ? 'auto' : 'yuv420')

  const itemColorSpace = detectFromTransfer(item.colorTransfer)
  // The key this item's conversion starts from. render.js's per-layer SDR pass
  // (PV42) stamps `gradeFrom` on every video item it prepares: the Vivid source
  // key for an HDR-origin layer, taken from the file it decodes, or null for a
  // layer the SDR output does not grade (converting from the project's own key
  // is no conversion at all). Whether a layer is graded is provenance, decided
  // once by sdr-layer.js, never re-derived here from the transfer. An item
  // without the field (every SDR project, the HDR pass) converts from its
  // decoded transfer, exactly as before.
  const convertFrom = item.gradeFrom !== undefined
    ? (item.gradeFrom ?? projectColorSpace)
    : itemColorSpace
  const skipConversionForAlpha = item.remove_bg && item.nobg_src
  const conversionFilter = skipConversionForAlpha
    ? ''
    : buildColorConversionFilter(convertFrom, projectColorSpace, zscaleAvailable,
        { sdrCurve, hasLut3d: lut3dAvailable, srcUntagged: item.colorTransfer === 'unknown' })
  // A remove_bg cutout of HDR footage in the SDR pass (PV42 T8): render.js
  // stamps `alphaGrade`, and `gradeFrom` with the provenance key, since the
  // alpha file it decodes is untagged. Its colour is graded on a split branch
  // (buildCutoutGradeFilter) and its alpha merged back, after crop and scale,
  // before pad; the pin to yuv420p is the same as gradePin's below, and
  // yuva420p gives alphamerge a plane to write. Every other cutout, and every
  // cutout in an HLG or PQ segment, keeps skipConversionForAlpha untouched.
  const cutoutGrade = skipConversionForAlpha && item.alphaGrade === true
    && projectColorSpace === 'sdr_bt709' && isHdr(convertFrom)
    ? `${buildCutoutGradeFilter(convertFrom, zscaleAvailable, { sdrCurve, hasLut3d: lut3dAvailable })},`
      + 'format=yuv420p,format=yuva420p'
    : ''
  // An HDR→SDR grade ends pinned to yuv420p, as derive-sdr.js and
  // lib/normalize.py already pin it, so the Vivid chain's own last zscale
  // (m=bt709:r=tv) does the RGB→YUV step and the 4:2:0 subsampling, exactly as
  // on those two paths. Unpinned, that step fell to whatever scaler ffmpeg
  // inserted downstream. Under the old untagged canvas it used the BT.601
  // matrix. With the canvas tagged (Step 1 of encodeSegment) the matrix comes
  // out right either way, and what the pin still decides is where chroma is
  // subsampled: on a letterboxed item (transparent pad) the unpinned grade
  // drifted from the pinned one at colour edges (measured: max 56 / mean abs
  // 0.57, pinned 21 / 0.29). Pinned by composite-matrix.integration.test.mjs.
  // Keyed on the same effective key as the conversion (convertFrom, above).
  const gradePin = conversionFilter && isHdr(convertFrom) && projectColorSpace === 'sdr_bt709'
    ? 'format=yuv420p,' : ''
  const conversionStep = conversionFilter ? `${conversionFilter},${gradePin}` : ''

  // Source seconds this segment consumes from the item (speed-scaled).
  const srcDur = hasSpeed ? duration * speed : duration
  // Two-stage seek (PV48, see twoStageSeek): the input seeks to `near`, and
  // `trim` / `atrim` (below, and audioTrim for encodeSegment) keep `srcDur`
  // seconds from `fine` on. `duration=`, not an end time, because that is what
  // the single seek's `-t` did: it counts from the first frame kept, which is
  // not always at the seek instant. The input's `-t` is only an upper bound
  // now, one second past the end so it can never cut a frame the trim keeps.
  const seek = twoStageSeek(actualIn)
  // An input seek of 0 is no `-ss` at all (§94). Even `-ss 0` seeks: it lands
  // on the AAC packet at 0 and skips the priming packet stamped before it, so
  // the decoder starts cold and garbles the clip's first ~700 samples
  // (measured: up to 17394 off on a beep of 16383). Read from the first
  // packet, the decoder primes itself and drops the priming samples, and the
  // timestamps come out the same (pinned by audio-first-samples.integration).
  const seekArgs = (t) => (Number(ffSeconds(t)) > 0 ? ['-ss', ffSeconds(t)] : [])
  // -err_detect ignore_err + -max_error_rate 1.0: tolerate broken audio
  // packets from iPhone .MOV sources (see encodeSegment for full comment).
  const inputArgs = [
    '-err_detect', 'ignore_err',
    '-max_error_rate', '1.0',
    ...(seek
      ? [...seekArgs(seek.near), '-t', ffSeconds(Number(seek.fine) + srcDur + 1), '-i', item.src]
      : ['-t', ffSeconds(srcDur), '-i', item.src]),
  ]
  const trimStep = unconverted ? conversionHead(unconverted, seek, srcDur, { zscaleAvailable, lut3dAvailable })
    : seek ? `trim=start=${seek.fine}:duration=${ffSeconds(srcDur)},` : ''
  const audioTrim = seek ? `atrim=start=${seek.fine}:duration=${ffSeconds(srcDur)}` : `atrim=0:${ffSeconds(srcDur)}`
  const filterParts = []

  // The box the footage is fitted and padded into: the PEAK box when the box
  // itself animates (animatedGeometry), else the item's own.
  const padW = anim?.needsAnimatedChain ? anim.peakW : scaledW
  const padH = anim?.needsAnimatedChain ? anim.peakH : scaledH

  // How the footage fits its box (§669): 'contain' (the default, and every
  // video before §669), 'cover' or 'fill' (timeline-core `videoFitFor`).
  const fit = videoFitFor(item)

  // Optional source crop (clips workflow vertical reframe). Cut in the pixels
  // of the file decoded (§668, cropSourceSize); no-op without the item's source
  // dims. Even dims keep ffmpeg/x264 happy.
  const cropSize = cropSourceSize(item)
  let cropStep = ''
  // The size the `scale` step below receives, when it is known: the crop's own
  // output when a crop runs, otherwise the display size render.js probed.
  let footageW = null
  let footageH = null
  let sc = item.sourceCrop
  // PV55 phase 2: a KEYFRAMED crop takes the crop slot with a moving crop
  // (animatedVideoCrop). Its output is a constant frame, so everything after it
  // (the decrease-fit, the conversion, the pad, the rotate) is unchanged and
  // never sees the varying size, which lives only inside that chain. Without a
  // source size (validate requires one) it renders uncropped, as a still crop
  // does; a rect that is not finite and positive holds the segment start's.
  let movingCrop = null
  if (hasCropKeyframes(item)) {
    const who = `[montaj] video item ${item.id ?? item.src ?? '(unnamed)'}`
    if (!cropSize) {
      console.warn(`${who}: its crop is keyframed but it has no sourceWidth/sourceHeight, so it renders uncropped`)
    } else {
      movingCrop = animatedVideoCrop(item, padW, padH, seekOffset, duration, warnIfCapped(item, 'video'), cropBudgetPx, fit)
      if (movingCrop.hold) {
        const held = geometryAt(item, 'video', seekOffset).sourceCrop
        sc = isFiniteCrop(held) && held.w > 0 && held.h > 0 ? held : null
        console.warn(`${who}: ${movingCrop.hold}, so its animated crop is ${sc ? `held at ${seekOffset}s` : 'dropped'}`)
      }
    }
  }
  if (movingCrop?.chain) {
    cropStep = `${movingCrop.chain},`
    footageW = movingCrop.width
    footageH = movingCrop.height
  } else if (sc && cropSize) {
    const cw = Math.round(cropSize.width  * sc.w / 2) * 2  // even: x264 needs even dims
    const ch = Math.round(cropSize.height * sc.h / 2) * 2  // even: x264 needs even dims
    const cx = Math.round(cropSize.width  * sc.x)          // origin NOT even-rounded (offsets don't require it)
    const cy = Math.round(cropSize.height * sc.y)          // origin NOT even-rounded
    cropStep = `crop=${cw}:${ch}:${cx}:${cy},`
    footageW = cw
    footageH = ch
  } else if (item.probedWidth > 0 && item.probedHeight > 0) {
    footageW = item.probedWidth
    footageH = item.probedHeight
  }

  // STEP ORDER IS LOAD-BEARING: crop → scale → convert → pad → [mask] → rotate
  // (SP6b T6; rotate added by SP9a-2; the mask by §616, see `afterPad` below).
  //
  // A keyframed crop (PV55 phase 2) fills the crop slot with
  // crop(union) → scale(eval=frame) → crop(fixed): the only varying frame size
  // in this chain, and it ends at that fixed crop, ahead of everything below.
  // Nothing may be inserted between its scale and its fixed crop
  // (movingCropChain).
  //
  // Geometry first. The conversion used to run at the head of this chain, which
  // meant tone-mapping every source pixel in float before throwing most of them
  // away — a 4K clip feeding a 1080 canvas paid ~9× the pixels it needed. crop
  // and scale are pure geometry (they resample, they don't reinterpret color),
  // so doing them first is color-neutral and the conversion then runs on canvas
  // -sized frames.
  //
  // pad stays AFTER the conversion, exactly as before. Its bars are synthesized
  // (opaque black, or transparent — see `padStep` below), and synthesizing them
  // post-conversion keeps them in the final domain — black in, black out. Move
  // pad ahead of the conversion and those bars get pushed through the LUT with
  // everything else, which maps them to whatever the grade does to 0,0,0 and
  // tints the letterbox.
  //
  // force_divisible_by=2, and ONLY when a conversion follows: decrease-fit
  // computes the un-pinned dimension from the aspect ratio and will happily
  // return an odd one (a 320x180 source into a 360x640 box fits to 360x203).
  // zscale rejects odd dimensions on subsampled formats outright — "code 1027:
  // image dimensions must be divisible by subsampling factor" — and the whole
  // encode dies. This never bit before because the conversion ran ahead of
  // scale, on the decoder's always-even frame. Rounding is at most one pixel
  // and only on items that are being converted, which keeps every SDR render
  // (and the frozen encode-args goldens) byte-identical.
  //
  // rotate goes LAST, after pad, for two independent reasons.
  //
  // Geometrically it has to. Rotation is defined against the scaledW×scaledH
  // box the item occupies on the canvas, and it is `pad` that produces that
  // box — `scale=…:force_original_aspect_ratio=decrease` fits INSIDE it and
  // generally lands smaller. Rotating before pad would turn the decrease-fit
  // frame and then letterbox the result, i.e. rotate the wrong rectangle and
  // put the bars on the wrong axis.
  //
  // And it is the cheap place. rotate is the one geometry step that GROWS the
  // frame — at scale 1, 45° the bounding box is ~2.2× the pixels — so rotating
  // ahead of the conversion would hand every one of those extra pixels to the
  // LUT chain (rgb48le + lut3d + two zscales), which is by far the most
  // expensive stretch in this graph. Same instinct as the crop → scale →
  // convert ordering above: never make the color chain pay for pixels the
  // geometry chain could have settled first.
  const divisibleBy = (conversionStep || cutoutGrade) ? ':force_divisible_by=2' : ''
  // setpts time-compresses the sped-up source back to timeline-real-time: at
  // speed S the S× extra source seconds consumed above play out over 1/S the
  // time. A no-op (bare setpts=PTS-STARTPTS) at speed undefined/1.
  const ptsStep = hasSpeed ? `setpts=(PTS-STARTPTS)/${speed}` : 'setpts=PTS-STARTPTS'
  // An untagged video is taken as BT.709, which is what it is underneath in
  // practice (web downloads such as X exports). Against the tagged SDR canvas an untagged layer would be
  // read as "unknown" (BT.601) and converted: measured red -19/-25, green
  // +8/+19. Tagged here, it composites unchanged, as it did before the canvas
  // was tagged. Keyed on the probed transfer, which render.js stamps 'unknown'
  // for an untagged file. Overlay captures and images are NOT tagged: those are
  // encoded from RGB with ffmpeg's BT.601 default, and converting them is right.
  // A graded cutout is the exception: its alpha file holds HDR signal, and the
  // grade's own declaration says so (buildCutoutGradeFilter).
  // HDR: an untagged remove_bg cutout (no conversion, no grade) holds BT.601
  // YUV, because remove_bg decodes with the source's matrix and writes YUV with
  // PyAV's BT.601 default. The SDR pass declares the same (buildCutoutGradeFilter);
  // ffmpeg's "unknown" would read it as BT.601 only by negotiation. Measured on an
  // HLG skin tone (YUV 690/369/614): smpte170m lands at 689/370/614 (within 1
  // code), bt2020nc at 683/365/624 (up to 10 off). Never bt2020nc.
  // SDR (§625): the same cutout holds BT.601 YUV over BT.709 primaries and
  // transfer, which pass through remove_bg unchanged. Declared smpte170m, and
  // converted to BT.709 by the item's own scale (cutoutMatrix): the tag alone
  // moves no pixel, because the YUV overlay copies YUV as it finds it. Measured
  // on a cutout over the SDR canvas, RGB read back through BT.709: before, red
  // 230/25/75 came out 247/48/74; after, red 230/25/74, green 30/200/40 ->
  // 31/200/41, skin 224/172/105 -> 225/172/104.
  // Which cut-outs hold BT.601: remove_bg now tags what it writes (smpte170m,
  // matrix only), and an OLDER cut-out is untagged. An old one of a TAGGED source
  // is BT.601 too (PyAV read the source by its tag). An old one of an UNTAGGED
  // source is not: PyAV read it through BT.601 although it holds BT.709, then
  // wrote BT.601 of that wrong RGB, which lands within a code or two of the
  // source's own BT.709 YUV (measured, red 230/25/74 -> source YUV decoded as
  // 213/0/74 -> written back ~ source YUV). That one keeps the pre-§625 graph.
  const isMatrixTagged = (m) => m === 'smpte170m' || m === 'bt470bg'
  const isUntaggedMatrix = (m) => !m || m === 'unknown' || m === 'unspecified'
  const cutoutIs601 = isMatrixTagged(item.colorMatrix)
    || (isUntaggedMatrix(item.colorMatrix) && !isUntaggedMatrix(item.srcColorMatrix))
  const sdrCutoutMatrix = !isHdr(projectColorSpace) && item.colorTransfer === 'unknown' && !cutoutGrade
    && Boolean(skipConversionForAlpha) && cutoutIs601
  const untaggedTag = !isHdr(projectColorSpace) && item.colorTransfer === 'unknown' && !cutoutGrade
    ? (sdrCutoutMatrix
      ? 'setparams=colorspace=smpte170m:color_trc=bt709:color_primaries=bt709,'
      : 'setparams=colorspace=bt709:color_trc=bt709:color_primaries=bt709,')
    : isHdr(projectColorSpace) && item.colorTransfer === 'unknown' && !conversionStep && !cutoutGrade
      ? 'setparams=colorspace=smpte170m,' : ''

  // ── The pad fill: transparent where the preview shows nothing ─────────────
  //
  // The pad fills the part of the box the decrease-fit footage does not cover
  // (a `contain` fit; cover and fill leave none). The editor preview and
  // sample_frame (which composites a video frame through the image path's fit,
  // the video's own) show that area as EMPTY — whatever sits
  // underneath shows through. `pad`'s default fill is opaque black, so before
  // this fill existed the export drew black bars there instead, and on a
  // remove_bg cutout they blacked out everything behind the presenter.
  //
  // The transparent fill is emitted only when it can change the picture: the
  // fit leaves more than a 1 px gap (the tolerance absorbs rounding), or the
  // footage has alpha of its own, which the pad must carry through untouched.
  // Everything else — footage that fills its box, and every item whose size is
  // unknown (no crop, no probe: dry runs, a failed ffprobe) — keeps the exact
  // opaque-pad string it always had, so a render with nothing to fix is
  // byte-identical.
  //
  // The explicit `format=` is what GUARANTEES `color=black@0.0` means
  // transparent: pad draws in whatever format negotiation hands it, and an
  // alpha-less one would silently drop the @0.0. (In the measured SDR chain
  // negotiation happened to pick an alpha format anyway; the pin makes that a
  // property instead of luck, as rotateFilterStep's pin does.) Which format:
  //   • yuva420p — the SDR path. It is the format `overlay=format=yuv420`
  //     converts its input to anyway, so the pin adds no conversion.
  //   • yuva444p10le — whenever a colour conversion ran (the LUT chain works in
  //     rgb48le/zscale) or the project is HDR (10-bit canvas). 10-bit keeps the
  //     pad from becoming an 8-bit bottleneck ahead of the overlay; 4:4:4 keeps
  //     it from making a chroma-subsampling decision the encoder makes anyway;
  //     YUV rather than rgba64le because the conversion's output is already
  //     tagged limited-range BT.709/2020 YUV, and a round trip through RGB would
  //     re-apply a colour matrix swscale picks by default. The managed ffmpeg
  //     8.1.2's trailing zscale writes yuva444p10le itself (measured: no
  //     auto-inserted scaler); a build whose zscale lacks alpha formats gets a
  //     lossless yuv→yuva conversion inserted instead.
  // An HDR→SDR grade reaches this pad already pinned to yuv420p (gradePin,
  // above), so for it the 10-bit pin only adds the alpha plane.
  // A rotated item still passes through rotateFilterStep's alpha pin after
  // this. On a 10-bit canvas that pin is yuva444p10le too; only an SDR canvas
  // narrows to yuva420p before `rotate`.
  //
  // A MASKED item (§616) always takes the transparent fill. The mask multiplies
  // the item's alpha, so the item must carry an alpha plane by the time the
  // mask meets it, and the pinned format here is that plane: yuva420p, or
  // yuva444p10le, whose 10-bit alpha the mask then matches (gray10le). The box
  // the mask is drawn in is padW x padH, the frame pad produces: the item's own
  // box, or the PEAK box when the geometry animates, since pad runs at the peak
  // and the varying resize comes after the mask.
  const mask = opts.maskBase
    ? planItemMask(item, padW, padH, seekOffset, duration, opts.fps ?? 30, opts.maskBase)
    : null
  // §672: a clip's opacity is colorchannelmixer's `aa`, which needs an alpha plane: on an opaque 4:2:0 frame it is
  // silently ignored (measured on ffmpeg 8.1.2: aa=0.5 left the pixel at full red). So an item with an opacity pads
  // through an alpha format, like a letterboxed one.
  const op = opacityFilterStep(item, 'op' + idx, seekOffset, duration, opts.fps ?? 30)
  let transparentPad = item.probedAlpha === true || mask !== null || op !== null
  // A cover or fill fit fills the box: there is no gap to make transparent.
  if (!transparentPad && footageW && footageH && fit === 'contain') {
    const fitted = decreaseFitSize(footageW, footageH, padW, padH, (conversionStep || cutoutGrade) ? 2 : 1)
    transparentPad = padW - fitted.width > 1 || padH - fitted.height > 1
  }
  const padAlphaFmt = (conversionStep || isHdr(projectColorSpace)) ? 'yuva444p10le' : 'yuva420p'

  // ── The blur (item-blur.js) ───────────────────────────────────────────────
  //
  // On the fitted footage, before the pad, so the picture's own edges are the
  // ones it renormalises at and stay opaque; after the conversion, so it blurs
  // the colours the canvas gets. In 16-bit 4:4:4 with alpha (item-blur.js); a
  // clip with an alpha of its own gets it back,
  // any other comes out opaque. With nothing between them but the
  // scale (no conversion, no graded cutout) and the scale an UPSCALE of known
  // footage, it runs on the footage before the scale instead, at the sigma
  // scaled down by the same factor: blurring then upscaling is the same
  // picture as upscaling then blurring once the blur is a couple of footage
  // pixels or more, and the footage is the smaller frame (the 960x540 clip a
  // 1080x1920 card blows up to 3456x1944 is 13 times fewer pixels). '' for
  // both, and the chain unchanged, without a blur.
  let preBlur = ''
  let postBlur = ''
  if (blurSigmaPx(item, vw, vh) > 0) {
    const format = VIDEO_BLUR_FORMAT
    const alpha = item.probedAlpha === true || Boolean(skipConversionForAlpha) || Boolean(cutoutGrade)
    const name = 'bl' + idx
    const animated = anim?.needsAnimatedChain
      ? { kind: 'video', peakW: anim.peakW, peakH: anim.peakH, offset: seekOffset, duration, fps: opts.fps ?? 30 }
      : undefined
    const fitted = footageW && footageH && !conversionStep && !cutoutGrade && fit === 'contain'
      ? decreaseFitSize(footageW, footageH, padW, padH, 1) : null
    const unitX = fitted ? footageW / fitted.width : 1
    const unitY = fitted ? footageH / fitted.height : 1
    // A linear blur's picture (item-blur.js sizes its turned canvas by it):
    // the footage before the scale; after it, the fitted size when the footage
    // is known, else anything the box holds.
    // Spin and zoom's centre is a fraction of the box (padW x padH), and
    // their plan sizes its taps by the picture's pixels, so on the footage
    // before an upscale it simply takes fewer: they always run there when
    // they can (their sweep is in degrees and percent, the same at any size).
    const radial = blurTypeOf(item) === 'spin' || blurTypeOf(item) === 'zoom'
    const box = { w: padW, h: padH }
    // A 10-bit (HDR) canvas moves spin and zoom's copies in 16 bits (item-blur.js).
    const precise = isHdr(projectColorSpace)
    if (fitted && unitX < 1 && unitY < 1
      && (radial || blurSigmaPx(item, vw, vh) * Math.max(unitX, unitY) >= PRE_SCALE_BLUR_MIN_SIGMA)) {
      const picture = { w: footageW, h: footageH, exact: true }
      const step = blurFilterStep(item, { vw, vh, format, alpha, name, unitX, unitY, animated, picture, box, precise })
      preBlur = step ? `${step},` : ''
    } else {
      // A cover or fill fit's picture is the box itself.
      const shown = fit !== 'contain' ? { width: padW, height: padH }
        : footageW && footageH ? decreaseFitSize(footageW, footageH, padW, padH, divisibleBy ? 2 : 1) : null
      const picture = shown ? { w: shown.width, h: shown.height, exact: true } : { w: padW, h: padH, exact: false }
      if (!shown) warnBlurOnBox('video', item, box)
      const step = blurFilterStep(item, { vw, vh, format, alpha, name, animated, picture, box, precise })
      postBlur = step ? `${step},` : ''
    }
  }
  const padStep = transparentPad
    ? `format=${padAlphaFmt},pad=${padW}:${padH}:(ow-iw)/2:(oh-ih)/2:color=black@0.0`
    : `pad=${padW}:${padH}:(ow-iw)/2:(oh-ih)/2`

  // The animated branch sizes scale+pad to the PEAK box instead of the current
  // one and appends the varying resize AFTER the pad, so the conversion and
  // `rotate` only ever see a constant frame size — see animatedGeometry's header
  // for why all three of them silently mis-render otherwise. With an opaque pad
  // the static branch below is byte-for-byte what it has always been; the frozen
  // goldens say so.
  // trimStep first: it counts in source seconds, before the speed setpts.
  const cutoutMatrix = sdrCutoutMatrix ? ':in_color_matrix=bt601:out_color_matrix=bt709' : ''
  // The fit (§669), into the peak box when the box animates. contain fits
  // inside and the pad below letterboxes; cover scales to fill and crops the
  // overflow, centred; fill stretches. Both of those leave the pad nothing to
  // add. The box is even, so cover's crop and fill's size need no rounding.
  const fitStep = (w, h) => fit === 'cover'
    ? `scale=${w}:${h}:force_original_aspect_ratio=increase${divisibleBy}${cutoutMatrix},crop=${w}:${h},`
    : fit === 'fill'
      ? `scale=${w}:${h}${cutoutMatrix},`
      : `scale=${w}:${h}:force_original_aspect_ratio=decrease${divisibleBy}${cutoutMatrix},`
  const head = `[${idx}:v]${trimStep}${untaggedTag}${ptsStep},${cropStep}${preBlur}` +
    (anim?.needsAnimatedChain ? fitStep(anim.peakW, anim.peakH) : fitStep(scaledW, scaledH))
  // What follows the pad: the varying resize (and its rotate), or the static
  // rotate. Each starts with its own comma, and the static one may be empty.
  // The opacity mixer goes BEFORE the animated resize on that chain (§672): like `rotate` and the colour conversion
  // it cannot follow a changing frame size. Behind the resize ffmpeg's format negotiation gave it a converter
  // configured on the first frame, which drew every later frame at the first frame's size (a landing card stuck
  // at its first scale, a blurred one at its largest, both out of place), and only a keyframed item has one.
  // The sub-pixel chain (§801) runs after the pad (and the mask) instead.
  const subpixel = Boolean(anim) && eightBit
  // The clip's frames at the segment's rate before anything is resized per frame: the resize reads `t` per CLIP frame
  // and the overlay per OUTPUT frame, so a 24 fps clip in a 30 fps segment took its size and its place from different
  // instants and stepped back, as a looped image at 25 fps did (§801).
  const fpsPin = anim?.needsAnimatedChain || subpixel ? `fps=${positiveNumber(opts.fps ?? 30, 'settings.fps')}` : ''
  const opInChain = (anim?.needsAnimatedChain || subpixel) && op ? `,${op}` : ''
  const afterPad = subpixel ? '' : anim?.needsAnimatedChain
    ? `,${fpsPin}${opInChain},scale=w='${anim.boxWExpr}':h='${anim.boxHExpr}':eval=frame` +
      `${animatedRotateStep(anim, true, isHdr(projectColorSpace))}`
    : rotateFilterStep(box, true, isHdr(projectColorSpace))
  // A mask (§616) goes BETWEEN the two: after pad, which made the box the
  // mask's fractions are measured in, and before the resize and rotate, so it
  // moves with the item as the preview's clip does. The chain is cut at the
  // pad (`[vidb]`), masked (maskFilterParts, mask file at input `idx + 1`), and
  // resumed from `[vidm]`; with nothing after the pad the mask writes `[vid]`.
  const tail = mask ? padStep : `${padStep}${afterPad}`
  const chainOut = mask ? `[vidb${idx}]` : subpixel ? `[vidm${idx}]` : `[vid${idx}]`
  const maskParts = mask
    ? [
        ...maskFilterParts(`[vidb${idx}]`, idx + 1, afterPad || subpixel ? `[vidm${idx}]` : `[vid${idx}]`,
          { tenBit: padAlphaFmt === 'yuva444p10le' }),
        ...(afterPad ? [`[vidm${idx}]${afterPad.slice(1)}[vid${idx}]`] : []),
      ]
    : []
  // The sub-pixel chain from the padded (and masked) box, `[vidm]`, to `[vid]`: the fps pin, the opacity, then the
  // move, in the composite's own 4:2:0 with alpha.
  let subAt = null
  const subParts = []
  if (subpixel) {
    const plan = subpixelPlan(item, 'video', anim, { vw, vh, timeOffset: seekOffset, duration, fps: opts.fps ?? 30, contentW: padW, contentH: padH })
    subParts.push(...subpixelParts(anim, plan, {
      vw, vh, idx, inLabel: `[vidm${idx}]`, outLabel: `[vid${idx}]`,
      pre: `${fpsPin},${op ? `format=yuva420p,${op},` : ''}`, fmt: 'yuva420p',
    }))
    subAt = { x: plan.x, y: plan.y }
  }
  if (cutoutGrade) {
    // The graded cutout: colour and alpha split after scale, the colour graded,
    // the alpha merged back, then the same pad (yuva420p: the SDR path's pin,
    // a no-op on alphamerge's output) and rotate as any other item. `[a${idx}]`
    // is this item's audio label (encodeSegment's Step 5), hence `ca`.
    // The pin before split is load-bearing: split gives both outputs one
    // format, and without it the grade's branch negotiates an alpha-less one
    // that alphaextract cannot read ("could not choose their formats",
    // measured on ffmpeg 8.1.2). yuva444p12le is what ProRes 4444 decodes to,
    // so the pin adds no conversion.
    filterParts.push(
      `${head}format=yuva444p12le,split=2[c${idx}][ca${idx}]`,
      `[ca${idx}]alphaextract[al${idx}]`,
      `[c${idx}]${cutoutGrade}[cg${idx}]`,
      `[cg${idx}][al${idx}]alphamerge,${postBlur}${tail}${chainOut}`,
    )
  } else {
    filterParts.push(`${head}${conversionStep}${postBlur}${tail}${chainOut}`)
  }
  filterParts.push(...maskParts, ...subParts)
  let src = `[vid${idx}]`
  // Static opacity keeps its plain mixer; a keyframed one is a sendcmd-driven
  // mixer sampled once per frame at the segment's fps (item-opacity.js, §616).
  // On an animated-size chain it is already in the chain, before the resize.
  if (op && !opInChain) {
    filterParts.push(`${src}${op}[vidop${idx}]`)
    src = `[vidop${idx}]`
  }
  // box.x/box.y, not the unrotated x/y — see the image path.
  // The sub-pixel frame sits still at its even place; its picture moves inside it.
  const vPos = subpixel ? null : anim
    ? (anim.needsAnimatedChain ? { x: anim.xExpr, y: anim.yExpr } : staticBoxPosition(anim, box))
    : null
  const vAt = subAt ?? { x: box.x, y: box.y }
  const blend = blendModeOf(item)
  if (blend !== 'normal') {
    // A blend mode (§616): item-blend.js's graph in place of this overlay,
    // the same x/y, merged with this overlay's own format (ovFmt).
    filterParts.push(...blendCompositeParts(blendOpts(opts, {
      backdrop: videoLabel, item: src, mode: blend, idx, vw, vh, duration, overlayFormat: ovFmt,
      x: vPos ? `'${vPos.x}'` : vAt.x, y: vPos ? `'${vPos.y}'` : vAt.y,
    })))
  } else {
    filterParts.push(
      `${videoLabel}${src}overlay=` +
      `x=${vPos ? `'${vPos.x}'` : vAt.x}:y=${vPos ? `'${vPos.y}'` : vAt.y}` +
      `${ovFmt}:shortest=0[iv${idx}]`
    )
  }
  const newVideoLabel = `[iv${idx}]`

  return mask
    ? { inputArgs, filterParts, newVideoLabel, audioTrim, maskInputArgs: mask.inputArgs, maskJobs: [mask] }
    : { inputArgs, filterParts, newVideoLabel, audioTrim }
}

/**
 * Build filter-graph parts for one JSX overlay (rendered as WebM/MKV with alpha).
 *
 * @param {object} ov         — overlay descriptor from segment.overlays
 * @param {number} vw         — canvas width  (pixels)
 * @param {number} vh         — canvas height (pixels)
 * @param {number} ovIdx      — ffmpeg input index for this overlay
 * @param {string} videoLabel — current composite label
 * @param {number} segStart   — segment.start (seconds), used to compute seek offset
 * @param {number} duration   — segment duration (seconds)
 * @param {object} [opts]
 * @param {number} opts.fps — REQUIRED for stream overlays (see the guard below). The
 *   segment's own fps, the same value that generates the base canvas, so the overlay
 *   is re-stamped onto exactly the grid it will be composited against.
 * @param {string} [opts.inputFormatFlag='yuva420p'] — pixel-format conversion applied to
 *   the overlay input before scale/composite. Default `yuva420p` is the production
 *   render's setting — VP9 decoders may silently drop the alpha plane otherwise.
 *   Callers operating on already-alpha-bearing inputs (e.g. the `sample-frame.js`
 *   mini-composer, which feeds PNG screenshots not VP9) should pass `'rgba'`.
 * @param {string} [opts.compositeFormatFlag='yuv420'] — `format=` flag on the final
 *   overlay step. Default `yuv420` matches production (output is composited onto a
 *   yuv420 video chain). Callers building PNG output should pass `'auto'`.
 * @param {boolean} [opts.loopedInput=false] — when true, emit `-loop 1 -t <duration> -i`
 *   input args instead of the default `-ss <seek> -t <duration> -i` pair. Use for
 *   single-frame PNG overlay inputs (sample-frame.js's overlay path); leave false for
 *   VP9/MKV overlay segments coming from the production renderer chunk pipeline.
 * @param {boolean} [opts.captureToBt709=false] — convert the capture from BT.601
 *   (what renderer.js's untagged PNG→FFV1 encode writes) to bt709 inside the scale
 *   step, with accurate rounding. encodeSegment sets it for an SDR segment, whose
 *   canvas is tagged bt709; see the note at the scale step. PNG callers leave it off.
 * @param {string|null} [opts.captureToHdr=null] — 'hdr_hlg' or 'hdr_pq': map the
 *   capture into that space (hdr-graphics.js), right after the scale step.
 *   encodeSegment sets it for an HDR segment, whose canvas is tagged bt2020nc.
 *   PNG callers leave it off (sample-frame composites in SDR).
 * @param {number} [opts.captureWhiteNits] — where the mapping puts white;
 *   GRAPHICS_WHITE_NITS when absent.
 * @param {boolean} [opts.dryRun=false] — name the mapping's LUT without writing it.
 * @returns {{ inputArgs: string[], filterParts: string[], newVideoLabel: string }}
 */
export function buildOverlayFilterParts(ov, vw, vh, ovIdx, videoLabel, segStart, duration, opts = {}) {
  const inputFormatFlag     = opts.inputFormatFlag     ?? 'yuva420p'
  const compositeFormatFlag = opts.compositeFormatFlag ?? 'yuv420'
  const loopedInput         = opts.loopedInput         ?? false

  // Stream overlays MUST declare the segment's fps. The FFV1-in-Matroska chunk
  // carries millisecond-rounded PTS (0.033/0.067/0.100 against the base
  // canvas's exact 0.033333/0.066667/0.100000), so framesync holds every third
  // frame unless the input is re-stamped onto the exact grid below. Defaulting
  // this to 30 would silently reintroduce that defect on any 24 or 60 fps
  // project — hence a throw, not a fallback.
  if (!loopedInput && !(opts.fps > 0)) {
    throw new Error('buildOverlayFilterParts: opts.fps is required for stream overlays')
  }

  const inputArgs = loopedInput
    ? ['-loop', '1', '-t', ffSeconds(duration), '-i', ov.webmPath]
    // §478: an overlay baked from a render slice's start leaves segStart - startSeconds at 1.4e-14, which String()
    // wrote as exponent notation and ffmpeg refused ("Invalid duration for option ss"): the export failed.
    : ['-ss', ffSeconds(Math.max(0, segStart - ov.startSeconds)), '-t', ffSeconds(duration), '-i', ov.webmPath]
  const filterParts = []

  // Overlay sizing: scale the overlay from its design canvas (always rendered at
  // 1080 on the short edge — see render.js) to the actual output canvas (vw×vh),
  // times the user scale. The target is derived from the OUTPUT dimensions, not
  // by multiplying the design size by a design→output ratio. This is what lets an
  // overlay fit ANY output resolution — 4K upscale, sub-1080 downscale, or a
  // non-integer multiple (e.g. 1440p). The old design→output multiplier assumed
  // output ≥ 1080 and an integer multiple, so on a smaller canvas it left the
  // 1080-design overlay at full size and the compositor cropped it instead of
  // shrinking it. Even-rounded — yuv420/yuva420 encoders reject odd dimensions.
  // Mirrors the image/video item path (buildImage/VideoItemFilterParts), which
  // already sizes to round(vw * scale / 2) * 2.
  //
  // ── Keyframed overlays are already positioned (SP9b T2.3) ─────────────────
  //
  // This filter graph places an overlay ONCE for the whole segment; there is no
  // per-frame hook in it. So an ANIMATED overlay is positioned somewhere that
  // does have one — the Puppeteer page — where the shim wraps the component in a
  // full-canvas layer carrying `geometryAt(item,'overlay',frame/fps)` as a CSS
  // transform (bundle.js `generateShim`). By the time the capture reaches this
  // function, offset/scale/rotation/opacity are IN THE PIXELS, and the only
  // correct thing left to do is drop the (already design-canvas-sized) frame
  // onto the output canvas unchanged.
  //
  // "Unchanged" is spelled as the IDENTITY geometry rather than as hand-written
  // numbers, so it inherits the even-pixel rounding (`round(vw/2)*2`) every
  // other path here uses, and `rotateFilterStep` sees an identity box and emits
  // nothing — a keyframed overlay must NOT rotate twice.
  //
  // Applying `geometryFor` here as well would DOUBLE-apply the transform: a
  // half-scaled, animated overlay would come out quarter-sized.
  const keyframed = Array.isArray(ov.keyframes) && ov.keyframes.length > 0
  const ovBox = toRotatedPixelBox(keyframed ? BAKED_OVERLAY_GEOMETRY : geometryFor(ov, 'overlay'), vw, vh)
  const { scaledW: targetW, scaledH: targetH } = ovBox

  // Force yuva420p (or caller-specified format) — VP9 decoders may silently drop
  // the alpha plane on the production path; PNG-based callers pass 'rgba' to
  // avoid an unnecessary colorspace bounce.
  const ptsPin = loopedInput ? '' : `,setpts=N/(${positiveNumber(opts.fps, 'settings.fps')}*TB)`
  filterParts.push(`[${ovIdx}:v]format=${inputFormatFlag}${ptsPin}[ovfmt${ovIdx}]`)
  let ovSrc = `[ovfmt${ovIdx}]`

  // Scale design-canvas → output-canvas (× user scale). When the output already
  // matches the design canvas at scale 1 this is an identity scale (1080→1080),
  // which ffmpeg fast-paths.
  // Rotate AFTER that scale — the design→output scale is what establishes the
  // targetW×targetH box rotation turns within. No alpha pin needed here: the
  // `format=${inputFormatFlag}` step above already put this chain in yuva420p
  // (or rgba for the PNG callers), so `c=black@0.0` is representable.
  //
  // captureToBt709: the capture is BT.601 (renderer.js encodes its RGB PNGs
  // with ffmpeg's default for an untagged stream) and the SDR canvas is bt709.
  // Left to the scaler ffmpeg inserts before `overlay`, that conversion is
  // correct in colour but not in level on a width that is not a multiple of 16
  // (1080, the usual vertical canvas): measured white Y 235 → 233, grey
  // 126 → 124. Done here, with accurate_rnd+full_chroma_int, it is exact at
  // every width, and the output is tagged so the overlay has nothing to convert.
  const to709 = opts.captureToBt709
    ? ':flags=bicubic+accurate_rnd+full_chroma_int:in_color_matrix=bt601:out_color_matrix=bt709'
      + ':in_range=tv:out_range=tv,setparams=colorspace=bt709:color_trc=bt709:color_primaries=bt709:range=tv'
    : ''
  // captureToHdr: the same capture into an HLG/PQ segment, through the one
  // graphics mapping (hdr-graphics.js): sRGB white at GRAPHICS_WHITE_NITS, sRGB
  // colours in BT.2020. Overlays and captions both come through here. After the
  // scale, so the LUT runs on output-sized frames, and before rotate and
  // opacity, which then work on mapped pixels as they work on the bt709 ones
  // above. Before this the capture went into the HDR canvas unconverted (white
  // at Y10 940, the HLG peak; colours read as BT.2020 primaries).
  const toHdr = opts.captureToHdr
    ? `,${graphicsToHdrChain(opts.captureToHdr, { input: 'capture', write: !opts.dryRun, whiteNits: opts.captureWhiteNits })}`
    : ''
  // Only the part that is drawn on, when that is known and the capture is neither resized nor turned (drawn-area.js): the rest is
  // fully transparent. Cut before the conversion, and laid on where it was cut from. Not for an opacity below 1 in an HDR film: the
  // mixer's conversions leave an alpha of 1 in 1023 where nothing is drawn, and with it the whole picture counts.
  const translucent = !keyframed && Math.abs((ov.opacity ?? 1) - 1) > 0.001
  const cut = toHdr && translucent ? null : cutTo(ov.drawn, ovBox)
  const size = cut ? `crop=${cut.w}:${cut.h}:${cut.x}:${cut.y},scale=${cut.w}:${cut.h}` : `scale=${targetW}:${targetH}`
  filterParts.push(`${ovSrc}${size}${to709}${toHdr}${rotateFilterStep(ovBox)}[ovsc${ovIdx}]`)
  ovSrc = `[ovsc${ovIdx}]`

  // Item-level opacity, in the same position and the same shape the image path
  // (buildImageItemFilterParts) and video path (buildVideoItemFilterParts) have
  // always used it: after the geometry chain, before the composite.
  //
  // This was MISSING here until SP9b, and missing in two places at once — this
  // function had no opacity term at all, and render.js never stamped `opacity`
  // onto the descriptor to begin with. A translucent overlay therefore looked
  // translucent in the editor preview and rendered fully opaque. Both ends are
  // fixed now. Unrelated to keyframes; it was simply a gap.
  //
  // The epsilon guard is the sibling paths' guard verbatim, and it is
  // load-bearing beyond tidiness: opacity 1 (and absent) must emit NOTHING, so
  // every overlay that does not set opacity keeps a byte-identical filter graph
  // and the frozen render goldens stay valid.
  //
  // NOT applied to a keyframed overlay: the shim already baked opacity into the
  // capture as CSS (bundle.js `generateShim`), so a second multiply here would
  // square it — 0.5 would render at 0.25. The two paths are mutually exclusive
  // by construction, and the alpha is definitely present either way because the
  // `format=${inputFormatFlag}` step above pinned this chain to yuva420p/rgba.
  if (translucent) {
    filterParts.push(`${ovSrc}colorchannelmixer=aa=${finiteNumber(ov.opacity, 'overlay opacity')}[ovop${ovIdx}]`)
    ovSrc = `[ovop${ovIdx}]`
  }

  // ovBox.x/ovBox.y is the top-left of the GROWN box; identical to the
  // unrotated top-left whenever the overlay is not rotated. `overlay` accepts
  // negative coordinates, and a rotated overlay near an edge legitimately
  // produces them — do not clamp.
  filterParts.push(
    `${videoLabel}${ovSrc}overlay=x=${ovBox.x + (cut?.x ?? 0)}:y=${ovBox.y + (cut?.y ?? 0)}:format=${compositeFormatFlag}:shortest=0[vov${ovIdx}]`
  )
  const newVideoLabel = `[vov${ovIdx}]`

  return { inputArgs, filterParts, newVideoLabel }
}

/**
 * Pitch-preserving time-compression chain for a sped-up clip's audio.
 * ffmpeg's `atempo` filter accepts a per-instance factor in [0.5, 2.0] only —
 * outside that range it must be chained, each instance's factor still within
 * bounds, so their product equals the requested speed. Preserves pitch, unlike
 * scaling PTS directly (which is how the video side re-times, but would
 * chipmunk/slow-motion-drone the audio).
 *
 * @param {number} speed — clip playback speed, e.g. 4 or 0.25
 * @returns {string} e.g. speed=4 -> 'atempo=2,atempo=2'; speed=0.25 -> 'atempo=0.5,atempo=0.5'
 */
function atempoChain(speed) {
  const factors = []
  let r = speed
  while (r > 2.0) { factors.push(2.0); r /= 2.0 }
  while (r < 0.5) { factors.push(0.5); r *= 2.0 }
  factors.push(r)
  return factors.map((f) => `atempo=${f}`).join(',')
}

/**
 * How far through its crossfade this item is at BOTH ends of one segment, or
 * null when it is not crossfading here.
 *
 * `item.crossfade` (stamped by render.js's collectAllItems) carries the PAIR'S
 * SPAN in timeline seconds — `{ role, start, end }` — never a progress value,
 * and the progress is derived here instead. That split is forced, not stylistic:
 * `segment-plan.js`'s `activeIn` hands every segment the SAME item objects (it
 * "preserves input order and object identity"), so one item is shared by every
 * segment it is active in and a per-segment number has nowhere to live on it.
 *
 * Deriving it here is also what gates the fade correctly. The outgoing clip
 * carries its `crossfade` through every earlier segment too, and `p0 === p1`
 * there — so a segment sitting outside the span reads as "not transitioning"
 * and emits exactly the graph it always did, rather than fading a clip to
 * silence long before the overlap begins.
 *
 * @param {object} [item]
 * @param {number} segStart
 * @param {number} segEnd
 * @returns {{ role: 'from' | 'to', p0: number, p1: number, start: number, end: number } | null}
 */
function crossfadeIn(item, segStart, segEnd) {
  const cf = item?.crossfade
  if (!cf) return null
  // A clip in two pairs back to back carries both spans (render.js); at most
  // one of them overlaps a given segment, so the first that moves here wins.
  for (const span of Array.isArray(cf) ? cf : [cf]) {
    const p0 = transitionProgress(span, segStart)
    const p1 = transitionProgress(span, segEnd)
    if (p1 > p0) return { role: span.role, p0, p1, start: span.start, end: span.end }
  }
  return null
}

/**
 * Match every outgoing item with the incoming one it is actually paired with,
 * and return the items reordered so each matched partner sits IMMEDIATELY
 * AFTER its own outgoing item.
 *
 * ── WHY THIS EXISTS: THE TWO HALVES DO NOT ARRIVE ADJACENT ─────────────────
 *
 * They do not even arrive in document order. `compose.js` merges its two
 * collections as `[...imageItems, ...videoItems]` and `planSegments`
 * stable-sorts that by `trackIdx` ONLY, so two clips sharing a track keep the
 * images-before-videos order the merge imposed (KNOWN-DIVERGENCES D7). A
 * video → image transition therefore reaches the encoder with the INCOMING
 * item FIRST. Read the partner off `items[ii + 1]` and that pair finds no
 * incoming item at all: the export hard-cuts while the preview,
 * `sample-frame.js` and the audio ramp all crossfade. Worse, when some
 * unrelated item happens to sit at `ii + 1` — the incoming half of a DIFFERENT
 * pair, on a different track — position-matching adopts it and splits the
 * canvas around a pair that does not exist.
 *
 * ── WHAT IDENTIFIES A PAIR: THE SPAN, PLUS THE TRACK ───────────────────────
 *
 * `render.js` stamps the identical `{ start, end }` on both halves as it walks
 * `transitionPairs`, so the span is the pair's NAME — the one fact both sides
 * share and nobody else does. The track is the other half of the rule because
 * crossfades are derived PER TRACK: two items on different tracks are stacked,
 * not sequenced, so blending them is meaningless even when their spans
 * coincide (which, for two transitions running at the same instant, they do).
 * Array position identifies nothing at all.
 *
 * The search runs over the WHOLE array rather than forward from the outgoing
 * item, because in front of it is exactly where the partner is most often
 * found — see the merge order above.
 *
 * ── REORDERING IS SAFE FOR Z-ORDER ─────────────────────────────────────────
 *
 * `encodeSegment` hands this the segment's LAYER list (§308 P3: planSegments'
 * `layers`, or `[...items, ...overlays]`), sorted by track in the editor's
 * order with a track's clips before its overlays. A pair shares a track, so it
 * shares a layer, and its clips sort before that track's overlays: every item
 * BETWEEN the two halves is a clip on that same track. Overlays carry no
 * crossfade stamp, so they are never matched and never move. The permutation
 * is contained inside a single track's clips — where the order was already the
 * arbitrary images-then-videos artifact of the merge and never a meaningful
 * z-order. Nothing moves across tracks, so the layering the segment renders is
 * untouched. Reordering here (rather than
 * matching at the branch) is also what keeps the compositing correct when a
 * third item on the same track sits between the two halves: it would otherwise
 * composite onto ONE branch of the split and vanish from the other.
 *
 * @param {object[]} items — one segment's layers, bottom to top (items and overlays)
 * @param {number} segStart
 * @param {number} segEnd
 * @returns {{ items: object[], partnerOf: Map<object, object>, paired: Set<object> }}
 *   `partnerOf` is keyed by outgoing item; `paired` holds BOTH halves of every
 *   matched pair, and is what gates the audio ramp.
 */
function matchCrossfadePairs(items, segStart, segEnd) {
  const partnerOf = new Map()
  const paired = new Set()
  for (const from of items) {
    // The span ACTIVE in this segment, not the item's field: a clip in two
    // pairs carries both, and only one is the pair being matched here.
    const span = crossfadeIn(from, segStart, segEnd)
    if (span?.role !== 'from') continue
    // `!paired.has(c)` keeps two simultaneous transitions from claiming the
    // same incoming item; missing trackIdx reads as 0, matching timeline-core's
    // `byTrackIdx` (segment-plan.js's sort comparator).
    const to = items.find((c) => {
      if (paired.has(c) || (c.trackIdx ?? 0) !== (from.trackIdx ?? 0)) return false
      const cs = crossfadeIn(c, segStart, segEnd)
      return cs?.role === 'to' && cs.start === span.start && cs.end === span.end
    })
    if (!to) continue
    partnerOf.set(from, to)
    paired.add(from)
    paired.add(to)
  }
  // The overwhelmingly common case: nothing is transitioning here. Return the
  // caller's own array so a segment with no pair is byte-identical to one from
  // a project that has no transition anywhere.
  if (partnerOf.size === 0) return { items, partnerOf, paired }

  // Stable: every item keeps its place except a matched incoming one, which is
  // lifted out and re-inserted directly behind its own outgoing item.
  const lifted = new Set(partnerOf.values())
  const ordered = []
  for (const item of items) {
    if (lifted.has(item)) continue
    ordered.push(item)
    const to = partnerOf.get(item)
    if (to) ordered.push(to)
  }
  return { items: ordered, partnerOf, paired }
}

/**
 * The video encoder half of a segment encode: codec, pix_fmt, colour tags,
 * GOP, length and mp4 flags, in the order the encode-args goldens pin. Shared
 * by encodeSegment and encodeSegmentGroup, so a grouped segment is encoded
 * exactly like every other one and the join can stream-copy them all.
 */
export function segmentVideoArgs(spec, projectColorSpace, fps, duration) {
  return [
    '-c:v', spec.encoder, ...encoderArgsFor(spec), '-pix_fmt', spec.outputPixFmt,
    ...spec.outputColorArgs,
    // HDR segments are pinned LIMITED range here, at the encoder. compose.js
    // joins segments with `-c:v copy` and the joined mp4 keeps only the FIRST
    // segment's parameter sets, so one segment's range flag is the whole
    // film's. The HDR canvas's range tag (Step 1) would not hold on its own:
    // each layer reaches `overlay` through an inserted scaler that is free to
    // change range (before §619 the 10-bit canvas did too, through
    // `overlay=format=yuv420`). So each segment took the
    // range of the layers it composited, full for a clip normalized from a
    // full-range source (an iPhone screen recording). One at 0 s flagged a
    // film full range over limited samples: every player lifted the blacks
    // and dimmed the whites of every other segment, SDR-origin clips worst.
    // Pinned here, ffmpeg converts a full-range layer to limited instead.
    // Measured: a segment with only limited layers decodes byte-identical.
    // SDR is already limited via its canvas tag (Step 1). Pinned by
    // hdr-segment-range.integration.test.mjs.
    ...(isHdr(projectColorSpace) ? ['-color_range', 'tv'] : []),
    // A Dolby Vision source (e.g. an iPhone HDR clip) carries a DV RPU, and
    // nothing upstream strips it: its side data propagates through the filter
    // graph into libx265, which re-emits the RPU in-band (HEVC NAL type 62), and
    // the MP4 muxer then dies with "Error submitting a packet to the muxer: Not
    // yet implemented in FFmpeg, patches welcome". Montaj outputs HDR10/HLG,
    // never Dolby Vision, so the RPU is unwanted — dropping NAL 62 before the
    // muxer leaves plain HEVC (the HDR10 mastering-display / content-light SEI,
    // NAL 39/40, are untouched). No-op on a non-DV or non-HEVC stream.
    // The SAME muxer message has a second cause: libx265's uninitialised DTS
    // on an encode of 2 frames or fewer (segment-plan.js MIN_SEGMENT_FRAMES).
    ...(/265|hevc/i.test(spec.encoder) ? ['-bsf:v', 'filter_units=remove_types=62'] : []),
    '-g', String(fps), '-keyint_min', String(fps),
    '-t', ffSeconds(duration),
    '-movflags', '+faststart',
  ]
}

/**
 * A lossless stand-in for segmentVideoArgs: one part of a segment group,
 * decoded again by encodeSegmentGroup's single real encode. FFV1 in NUT keeps
 * the samples bit-exact and NUT keeps 1/fps timestamps exact (Matroska rounds
 * them to the millisecond). Colour tags are restamped by that encode.
 */
function intermediateVideoArgs(spec, duration) {
  return ['-c:v', 'ffv1', '-level', '3', '-pix_fmt', spec.outputPixFmt, '-t', ffSeconds(duration), '-f', 'nut']
}

/**
 * @param {object} segment — from planSegments(); may carry a colorSpace key
 *   (project working color space). Defaults to sdr_bt709 when missing.
 * @param {string} outputPath
 * @param {object} [opts]
 * @param {boolean} [opts._dryRun] — return { inputs, filterParts, args } without executing,
 *   plus `maskJobs` (the item mask files the encode would write) when there are any
 * @param {boolean} [opts.intermediate] — write a lossless FFV1/NUT part for
 *   encodeSegmentGroup instead of the final codec
 * @param {string|null} [opts.sdrCurve] — look curve id for any HDR→SDR item
 *   conversion in this segment; null/omitted uses the master look.
 * @returns {string | object} outputPath, or dry-run result
 */
export async function encodeSegment(segment, outputPath, opts = {}) {
  segment = withoutSourcelessItems(segment)
  const { start, end, overlays, vw, vh, fps } = segment
  // §308 P3: ONE bottom-to-top list of the segment's items and overlays, by
  // track in the editor's order (segment-plan.js `layers`). A segment without
  // it has every item below every overlay, so the list is `[...items,
  // ...overlays]` and the graph below is the one this function always built.
  //
  // Pair up the crossfading items BEFORE anything is emitted. `layers` is the
  // reordered array from here down, so every "the incoming item follows the
  // outgoing one" assumption below is true by construction rather than by
  // luck — see matchCrossfadePairs for why the raw order cannot be trusted.
  // Overlays carry no crossfade stamp, so they are never paired and never move;
  // a track's overlays follow all of its clips, so none sits between two halves.
  const { items: layers, partnerOf, paired } = matchCrossfadePairs(segment.layers ?? [...segment.items, ...overlays], start, end)
  const overlayLayers = new Set(overlays)
  // When an opaque overlay covers this segment, the overlay replaces the frame
  // but the underlying items still contribute their AUDIO. The cull gates the
  // VIDEO compositing of items only — never their audio — and only for the
  // items below the overlay that replaces the picture (culledClips): an item
  // stacked over it is drawn. A segment that sets neither culls nothing, so
  // pre-existing callers/tests keep their behaviour.
  const culled = culledClips(segment)
  const duration = end - start
  const projectColorSpace = segment.colorSpace ?? DEFAULT_COLOR_SPACE
  const spec = specFor(projectColorSpace)
  // Dry-run pins both probes to true so the golden capture never depends on the
  // host's ffmpeg build (see encode-args-golden.test.mjs's determinism note).
  const zscaleAvailable = opts._dryRun ? true : hasZscale()
  const lut3dAvailable  = opts._dryRun ? true : hasLut3d()
  const sdrCurve = opts.sdrCurve ?? null

  if (!opts._dryRun) mkdirSync(dirname(outputPath), { recursive: true })

  const inputs = []
  const filterParts = []
  let videoLabel
  const audioLabels = []
  let inputIdx = 0
  // Item mask pre-passes (§616), written before the encode spawns. Each mask
  // file sits next to this segment's output and is named after it, since the
  // segments of one render share a directory and encode concurrently: a bare
  // `mask-<idx>` would be written by two segments at once. compose.js removes
  // the directory with the segments.
  const maskJobs = []
  const maskBaseFor = (idx) => `${outputPath.replace(/\.[^./\\]+$/, '')}.mask-${idx}`
  // A blended clip (§616) converts to RGB and back with the canvas's matrix,
  // named: BT.2020 on the HDR canvas (tagged bt2020nc, Step 1), else BT.709.
  const blendMatrix = isHdr(projectColorSpace) ? 'bt2020' : 'bt709'

  // --- Step 1: Black canvas base (always present — items layer on top) ---
  // Canvas format follows the project's working pix_fmt so item layers can
  // composite without forced bit-depth conversion.
  //
  // The SDR canvas is TAGGED bt709, limited range. ffmpeg 8 negotiates colour
  // space across the graph, and an untagged canvas made `overlay` convert every
  // layer to "unknown", i.e. the BT.601 matrix, while Step 4's setparams labels
  // the file bt709: a bt709 video layer was re-matrixed and an untagged overlay
  // capture or image (601-encoded) went through unconverted. Neutrals have no
  // chroma, so only saturated colours moved (measured: red swatch R +16 / G +22).
  // Tagged, the composite is bit-exact to a bt709 layer and images convert
  // correctly; overlay captures convert in their own scale step
  // (buildOverlayFilterParts' captureToBt709). Pinned by
  // composite-matrix.integration.test.mjs.
  //
  // The HDR canvas is tagged bt2020nc the same way, for the graphics: overlay
  // and caption captures and image items arrive mapped and tagged bt2020nc
  // (hdr-graphics.js). Untagged, the canvas left the composite's matrix to
  // negotiation: over a clip (bt2020nc) a mapped overlay landed as mapped, but
  // over nothing `overlay` re-matrixed it to "unknown", i.e. BT.601 (measured
  // on HLG with graphics white at 900 nits, before it moved to 800: red
  // #e6194b Y 535 → 552 and Cb 475 → 465, cyan #00b4d8 Cb 569 → 576). Tagged, every layer lands the same over anything. Measured on
  // segments without graphics, HLG and PQ: an HLG clip (scaled or not), an SDR
  // clip (tagged, untagged, full range), a remove_bg cutout, a clip with a
  // cutout over it and a crossfade decode byte-identical to the untagged canvas.
  // Its RANGE is still also pinned at the encoder (Step 6).
  // Pinned by hdr-overlay-color.integration.test.mjs.
  inputs.push('-f', 'lavfi', '-i',
    `color=black:size=${frameSize(vw, vh)}:rate=${positiveNumber(fps, 'settings.fps')}:duration=${ffSeconds(duration)}`)
  const canvasTag = `,${spec.setparams}:range=tv`
  filterParts.push(`[0:v]format=${spec.outputPixFmt}${canvasTag}[canvas]`)
  videoLabel = '[canvas]'
  inputIdx++

  // --- Steps 2 and 3: every layer, bottom to top (§308 P3) ---
  // Items and overlays in one loop, in `layers` order: an overlay goes through
  // buildOverlayFilterParts, an item through the image or video builder, onto
  // the one running label. Inputs are added in the same order. With every item
  // below every overlay this is Step 2 (items) then Step 3 (overlays, captions
  // last), byte for byte.
  //
  // The half-built crossfade, live only between the outgoing item and its
  // matched partner — which the pre-pass has already placed immediately after
  // it. Carries that partner so the blend closes on the item it opened for and
  // not merely on the next `to` to come along. Null everywhere else.
  let pendingBlend = null
  for (const layer of layers) {
    // --- Overlay + caption layers ---
    if (overlayLayers.has(layer)) {
      const ov = layer
      const ovIdx = inputIdx
      const { inputArgs, filterParts: fp, newVideoLabel } =
        buildOverlayFilterParts(ov, vw, vh, ovIdx, videoLabel, start, duration,
          { fps, captureToBt709: !isHdr(projectColorSpace),
            captureToHdr: isHdr(projectColorSpace) ? projectColorSpace : null,
            dryRun: opts._dryRun,
            compositeFormatFlag: compositeFormat(spec.outputPixFmt, 'yuv420') })
      inputs.push(...inputArgs)
      filterParts.push(...fp)
      videoLabel = newVideoLabel
      inputIdx++
      continue
    }

    // --- Visual items (lower = background) ---
    const item = layer
    const idx  = inputIdx
    // A masked item's mask file is one more input, right after the item's own
    // (`idx + 1`), so the next layer starts one further on. Only a composited
    // item has one: a culled video still adds its input, for its audio, but no
    // mask, and the next layer takes `idx + 1` as before.
    let maskInputs = 0

    // ── Clip crossfade ──────────────────────────────────────────────────
    //
    // Split the running canvas, composite the OUTGOING item down one branch
    // and the INCOMING one down the other, then blend the two finished frames.
    //
    // Blending the composited FRAMES (rather than alpha-ramping the incoming
    // item's layer) is what makes this exact: both branches share the same
    // background, so the background cancels out of the mix and what is left is
    // a straight lerp between the two pictures — no dip toward black, and it
    // works whether the items are full-frame or small boxes.
    //
    // `blend` and not `xfade`: xfade can only run a full 0->1 ramp, and a
    // segment gets a PARTIAL slice of the span whenever an overlay or caption
    // boundary lands strictly inside the overlap. `blend`'s all_expr takes the
    // sub-range directly, so there is one code path and no boundary surgery.
    // Its per-pixel cost was measured before this was committed — see the
    // plan's Spike Results.
    //
    // Do NOT "optimize" this to xfade later on its headline 1.10-1.12x. That
    // number is not one cheap filter: xfade refuses 4:2:0 and forces
    // yuva420p -> yuva444p on BOTH branches plus one conversion back to
    // yuv420p10le — three extra full-frame conversions this path never incurs
    // — and it still cannot express a partial ramp, which is the whole reason
    // the design does not use it.
    //
    // Colour: each branch has already been through its own per-item conversion
    // inside buildVideoItemFilterParts, so both sides are in the project's
    // working colour space by the time they meet here. Blending BEFORE that
    // conversion would mix two different transfer curves.
    //
    // The partner is the one `matchCrossfadePairs` matched by SPAN + TRACK, not
    // whatever sits next to it in the list. The two halves reach this loop in an
    // order that is neither document order nor adjacency (compose merges
    // `[...imageItems, ...videoItems]`, sorted by trackIdx only), so a
    // positional read blends the wrong pair or no pair at all — the full
    // argument is on that function.
    const xf = crossfadeIn(item, start, end)
    const opensCrossfade = !culled.has(item) && partnerOf.has(item)
    if (opensCrossfade) {
      filterParts.push(`${videoLabel}split=2[xfa${idx}][xfb${idx}]`)
      pendingBlend = { idx, p0: xf.p0, p1: xf.p1, fromOut: null, to: partnerOf.get(item) }
      videoLabel = `[xfa${idx}]`
    }

    if (isImageItem(item)) {
      // Under an opaque overlay the frame is fully covered and images carry no
      // audio, so an image item contributes nothing here — skip it entirely
      // (no input, no inputIdx bump).
      if (culled.has(item)) continue
      const { inputArgs, filterParts: fp, newVideoLabel, maskInputArgs, maskJobs: jobs } =
        buildImageItemFilterParts(item, vw, vh, idx, videoLabel, duration, start,
          { toHdr: isHdr(projectColorSpace) ? projectColorSpace : null, dryRun: opts._dryRun, fps,
            maskBase: maskBaseFor(idx), matrix: blendMatrix, canvasPixFmt: spec.outputPixFmt })
      inputs.push(...inputArgs)
      if (maskInputArgs) {
        inputs.push(...maskInputArgs)
        maskJobs.push(...jobs)
        maskInputs = 1
      }
      filterParts.push(...fp)
      videoLabel = newVideoLabel
    } else {
      // Video clip
      // Per-item color conversion: when the source's color space differs from
      // the project's, inject the conversion filter (tonemap / inverse-stretch /
      // HDR cross). item.colorTransfer is stamped by render.js from the final
      // src, the file decoded here — no per-segment ffprobe.
      //
      // EXCEPTION: skip color conversion for remove_bg items. Their `src` is a
      // ProRes 4444 alpha file (yuva422p10le / yuva444p10le) and zscale (libzimg)
      // does not accept alpha pixel formats — the pipeline errors out with
      // "Generic error in an external library / Could not open encoder before
      // EOF". Splitting alpha from YUV, converting YUV through zscale, then
      // recombining is doable but complex; for v1 we accept that bg-removed
      // SDR content composites into HDR canvas as-is. The segment output is
      // still tagged HLG/PQ at the container level, so players treat the cutout
      // pixels as SDR-on-HDR-canvas (slightly lifted highlights but watchable).
      // Sources that aren't bg-removed go through the normal conversion path.
      // The one split that does exist: in an HDR project's SDR export, a cutout
      // of HDR footage (item.alphaGrade) is graded through an alpha split
      // (PV42 T8, buildVideoItemFilterParts / buildCutoutGradeFilter).
      const { inputArgs, filterParts: fp, newVideoLabel, audioTrim, maskInputArgs, maskJobs: jobs } =
        buildVideoItemFilterParts(item, vw, vh, idx, videoLabel, {
          segStart: start,
          duration,
          projectColorSpace,
          zscaleAvailable,
          lut3dAvailable,
          sdrCurve,
          fps,
          maskBase: maskBaseFor(idx),
          matrix: blendMatrix,
          canvasPixFmt: spec.outputPixFmt,
        })
      // The input (carrying its -ss/-t window) is ALWAYS added so the clip's
      // audio is available to Step 5. Its VIDEO is composited only when the
      // frame is NOT covered by an opaque overlay — opaque replaces the picture,
      // it must not silence the voiceover underneath. Its mask input goes with
      // the picture, never with the sound.
      inputs.push(...inputArgs)
      if (!culled.has(item)) {
        if (maskInputArgs) {
          inputs.push(...maskInputArgs)
          maskJobs.push(...jobs)
          maskInputs = 1
        }
        filterParts.push(...fp)
        videoLabel = newVideoLabel
      }

      // Audio from ALL unmuted video items — collected here, mixed in Step 5.
      // Runs regardless of the cull so audio survives full-screen animations.
      // item.hasAudio, when stamped (render.js pre-probes once per unique
      // source — see the audioCache loop), wins over the per-segment check.
      // Otherwise: in dry-run mode, skip the ffprobe check (file may not
      // exist) and assume audio present.
      if (!item.muted && (item.hasAudio ?? (opts._dryRun || fileHasAudio(item.src)))) {
        const vol = finiteNumber(item.volume ?? 1.0, 'volume')  // §563: text in the graph
        const aLabel = `a${idx}`
        // atrim=0:${duration} makes the per-segment sample count exact and
        // explicit in the filter chain, rather than implicit in ffmpeg's
        // -accurate_seek + -t behaviour. Matches the anullsrc path which
        // already does this, and pairs with the PCM codec (no AAC framing
        // means no rounding to absorb a stray trailing sample).
        //
        // Per-clip speed (S !== 1): the input above was trimmed to S× the
        // segment duration of source seconds (see buildVideoItemFilterParts),
        // so atrim's window widens to match, and atempoChain time-compresses
        // that S× window back down to `duration` output seconds — pitch
        // preserved, unlike scaling PTS the way the video side does. atrim
        // stays BEFORE asetpts either way: it locks the sample range against
        // the input's own (seek-based) PTS, not the zero-based PTS asetpts
        // produces.
        //
        // audioTrim comes from buildVideoItemFilterParts, which owns the seek:
        // `atrim=0:<window>` after a seek of 0, and after a two-stage seek
        // (PV48) `atrim=start=<fine>:duration=<window>`, the same source
        // window as the video's trim.
        const speed = item.speed == null ? item.speed : positiveNumber(item.speed, 'speed')  // §563
        const hasSpeed = speed != null && speed !== 1
        // The picture crossfades; the sound must too, or the overlap plays both
        // clips at full level. Same shape as mix-audio.js's per-track fade, and
        // it runs even under an opaque overlay — opaque replaces the picture,
        // never the voiceover.
        //
        // NOT `afade`: a segment gets a PARTIAL slice of the transition span
        // whenever an overlay or caption boundary lands strictly inside the
        // overlap (same reason the video ramp above uses `blend` and not
        // `xfade`), and `afade` cannot express a partial ramp — it anchors the
        // fade at `st=0` and rejects a negative `st` outright (verified:
        // "Value -0.500000 for parameter 'st' out of range"), so there is no
        // way to tell it "this segment's slice of the fade already began
        // before t=0". Instead this mirrors the video's own `p0 + k*T` ramp
        // (see `prog` above) with a `volume` time expression: `afade`'s
        // default curve is `tri` (linear), so this produces the identical
        // ramp `afade` did for the old full-span case and the correct
        // sub-range ramp for a partial one.
        //
        // Placed after `volume` and before `aformat` so it shapes the item's own
        // level and the existing `amix` then sums two complementary ramps. After
        // `atempoChain` too, on the sped-up branch: by that point the audio has
        // already been time-compressed back to `duration` output seconds, which
        // is the clock this expression's `t` is measured in.
        //
        // Gated on the PAIR, not on this item's own `crossfade` field: an item
        // whose partner could not be matched is not transitioning, whatever its
        // field says, and its picture hard-cuts. Duck its sound anyway and the
        // two disagree about whether a transition is happening — the same fault
        // the partial-segment ramp above fixes, in a different direction (there
        // the ramp had the wrong SHAPE; here it should not exist at all). Note
        // this is the pair and NOT `opensCrossfade`: an opaque overlay replaces
        // the picture, so the blend is skipped while the voiceover underneath
        // still crossfades, and `paired` is deliberately blind to that flag.
        let fade = ''
        if (xf && paired.has(item)) {
          const k = (xf.p1 - xf.p0) / duration
          const aprog = xf.p0 === 0 ? `${k}*t` : `${xf.p0}+${k}*t`
          fade = xf.role === 'from'
            ? `,volume='1-(${aprog})':eval=frame`
            : `,volume='${aprog}':eval=frame`
        }
        // AUDIO_FILL_BY_TIMESTAMP right after asetpts, in source time, ahead of
        // the tempo chain: it lays the samples where their timestamps say, as
        // the video side's overlay already does for frames.
        const audioFilter = hasSpeed
          ? `[${idx}:a:0]${audioTrim},asetpts=PTS-STARTPTS,${AUDIO_FILL_BY_TIMESTAMP},${atempoChain(speed)},volume=${vol}${fade},aformat=channel_layouts=stereo:sample_rates=48000[${aLabel}]`
          : `[${idx}:a:0]${audioTrim},asetpts=PTS-STARTPTS,${AUDIO_FILL_BY_TIMESTAMP},volume=${vol}${fade},aformat=channel_layouts=stereo:sample_rates=48000[${aLabel}]`
        filterParts.push(audioFilter)
        audioLabels.push(`[${aLabel}]`)
      }
    }

    if (opensCrossfade) {
      // Park the outgoing branch's finished frame and send the incoming item
      // down the other half of the split.
      pendingBlend.fromOut = videoLabel
      videoLabel = `[xfb${pendingBlend.idx}]`
    } else if (pendingBlend?.to === item) {
      // Closes on the MATCHED partner by identity — not on the next item that
      // happens to be a `to`. The pre-pass has already made these the same item,
      // and keeping the identity check means a future change to the ordering
      // cannot silently resurrect the cross-track mismatch.
      //
      // ── The EXPRESSION FORM IS LOAD-BEARING (measured, Task 1) ───────────
      //
      // Emit `A+(B-A)*p`, NEVER the algebraically identical `A*(1-p)+B*p`.
      // On a real 4K HDR overlap segment the literal form costs 1.86-2.01x the
      // hard-cut baseline — straddling this feature's 2x gate — while the folded
      // form costs 1.35-1.49x and produces BYTE-IDENTICAL output (verified
      // per-pixel over the whole 8.3 MP frame: max|diff| = 0). `blend` evaluates
      // all_expr per pixel per plane, so one fewer multiply and one fewer
      // subtract per pixel is worth ~0.5x of baseline. Fold the coefficients in
      // JS at graph-build time; do not make ffmpeg do arithmetic it can't hoist.
      //
      // `A` is the FIRST input — verified against ffmpeg, not assumed — so the
      // outgoing branch goes first and the expression lands on it at p=0 and on
      // the incoming one at p=1.
      const { idx: xfIdx, p0, p1, fromOut } = pendingBlend
      // p(T) = p0 + k*T over this segment's own clock. The p0 === 0 case (the
      // common one — a segment covering the whole overlap) drops a term.
      const k = (p1 - p0) / duration
      const prog = p0 === 0 ? `${k}*T` : `${p0}+${k}*T`
      filterParts.push(`${fromOut}${videoLabel}blend=all_expr='A+(B-A)*(${prog})'[xf${xfIdx}]`)
      videoLabel = `[xf${xfIdx}]`
      pendingBlend = null
    }
    inputIdx += 1 + maskInputs
  }

  // --- Step 4: Per-frame color metadata stamping (per project color space) ---
  filterParts.push(`${videoLabel}${spec.setparams}[vout]`)
  videoLabel = '[vout]'

  // --- Step 5: Audio ---
  //
  // Build the final audioLabel. Three cases:
  //   - No video items contributed audio → silent stereo 48kHz via anullsrc.
  //   - Exactly one source            → use it directly.
  //   - Multiple sources               → amix them, preserving per-item volumes
  //                                      (normalize=0).
  //
  // The encoder always runs (PCM s16le — see Step 6 for the rationale). There
  // is no stream-copy fast path: the previous fast path bypassed the encoder
  // for single-audioclean-vol=1 segments and was the source of an audible pop
  // at every intra-clip segment boundary, because input seek aligned to the
  // nearest AAC frame (up to ~21ms early) and the concat demuxer dropped the
  // per-segment edit list when re-encoding audio. Always encoding to PCM here
  // removes the per-segment AAC framing/priming/edit-list class of artifacts;
  // any residual seam discontinuity is bounded by the source AAC decoder's
  // per-process seek precision (empirically ~500-unit sample delta vs ~2400
  // pre-fix on the same boundaries), not by the encoder/container.
  let audioLabel
  if (audioLabels.length === 0) {
    inputs.push('-f', 'lavfi', '-i', `anullsrc=cl=stereo:r=48000`)
    filterParts.push(`[${inputIdx}:a]atrim=0:${ffSeconds(duration)},asetpts=PTS-STARTPTS[sil]`)
    audioLabel = '[sil]'
    inputIdx++
  } else if (audioLabels.length === 1) {
    audioLabel = audioLabels[0]
  } else {
    const mixInput = audioLabels.join('')
    filterParts.push(`${mixInput}amix=inputs=${audioLabels.length}:duration=longest:normalize=0[amixed]`)
    audioLabel = '[amixed]'
  }

  // Every segment's audio is exactly its duration, sample for sample. The join
  // (compose.js concatSegments) starts each segment where the previous file
  // ends, which is where its video ends, so an audio track even a little short
  // left a hole at the cut that the final AAC pass kept as a timestamp jump,
  // and an export whose last segment was short ended its audio before its
  // picture. Padded with silence, cut at the sample.
  const segmentSamples = Math.round(duration * 48000)
  filterParts.push(`${audioLabel}apad=whole_len=${segmentSamples},atrim=end_sample=${segmentSamples}[aseg]`)
  audioLabel = '[aseg]'

  // --- Step 6: Encode ---
  // Encoder, encoder params, output pix_fmt, and stream-level color metadata
  // are all driven by the project's color space spec.
  // Per-segment audio is PCM s16le, NOT AAC. AAC framing (~21ms per frame),
  // encoder priming (~2112 samples per encode), and MP4 edit-list metadata
  // do not survive ffmpeg's concat demuxer cleanly when audio is decoded for
  // re-encode at concat — see the audio-pop bug noted in the CHANGELOG. PCM
  // has none of those per-segment encoder/container properties, so the seam
  // artifacts collapse into the much smaller residual from the source AAC
  // decoder's seek precision across independent ffmpeg processes (~10× less
  // than the prior artifact in measurements). The concat step in compose.js
  // re-encodes the joined PCM stream to AAC once, end-to-end — that single
  // AAC encode is the only one in the pipeline now.
  //
  // The previous `aac_at`-under-libx265-4K-concurrent-encode corruption issue
  // (which the deleted stream-copy fast path worked around) is also resolved
  // by this change in principle: aac_at is no longer invoked at all, and the
  // end-of-pipeline native-`aac` encode at concat runs after every libx265
  // process has exited. That claim is asserted, not empirically reverified —
  // if the corruption pattern recurs at the concat re-encode, it's a separate
  // follow-up rather than a regression of this fix.
  const audioArgs = ['-map', audioLabel, '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2']
  const args = [
    '-y', ...inputs,
    '-filter_complex', filterParts.join(';'),
    '-map', videoLabel,
    ...audioArgs,
    ...(opts.intermediate
      ? intermediateVideoArgs(spec, duration)
      : segmentVideoArgs(spec, projectColorSpace, fps, duration)),
    outputPath,
  ]

  // `maskJobs` only when there are some: the goldens compare the whole dry-run
  // result, and an unmasked segment's must stay exactly what it was.
  if (opts._dryRun) return maskJobs.length ? { inputs, filterParts, args, maskJobs } : { inputs, filterParts, args }

  // The mask files the graph reads (§616), two at a time: each is one ffmpeg
  // fed rasterized planes, and the segment encodes beside it are the heavy part.
  // They are scratch: removed once this segment has encoded, or failed, so a long
  // export does not hold every ffv1 mask until compose and `glass-plate --parts-only`
  // does not leave them in the caller's outDir.
  try {
    if (maskJobs.length) await pMap(maskJobs, (job) => writeItemMask(job), 2)

    // Preflight ran long before this segment's turn; a file deleted since fails by name.
    assertInputsExist(fileInputsOf(inputs))

    const result = await runFfmpeg(args, FFMPEG_STALL_MS, dirname(outputPath))

    if (result.stderr) logFfmpegStderr(result.stderr)

    if (result.status !== 0) {
      // spawn() can throw, or the script fail to write, before any stderr exists.
      const message = `ffmpeg segment encode failed (${start.toFixed(2)}-${end.toFixed(2)}s):\n${describeFfmpegExit({ ...result, timeoutMs: FFMPEG_STALL_MS, outputDir: dirname(outputPath) })}`
      if (result.signal && !result.timedOut) {
        throw childKilledError({ child: 'ffmpeg', signal: result.signal, phase: 'segment-encode', message })
      }
      throw new Error(message)
    }

    // An exit code of 0 does not promise a picture: a graph can end without a
    // frame, and the join then fails far from the cause. Name it here (5.20.5).
    assertSegmentHasVideo(outputPath, { start, end })
  } finally {
    for (const job of maskJobs) rmSync(job.path, { force: true })
  }

  return outputPath
}

/**
 * Encode one group from segment-plan.js `groupShortSegments` to `outputPath`
 * (5.20.5).
 *
 * A group of one is encodeSegment, unchanged. A group of several holds planned
 * segments too short to hand libx265 alone (MIN_SEGMENT_FRAMES). Each part is
 * rendered by encodeSegment exactly as it would have been, into a lossless
 * FFV1/NUT file, and the parts are joined with the concat FILTER into ONE encode
 * with the segment's own codec arguments (segmentVideoArgs). So every frame shows
 * what its part composited, and the result has the same stream parameters as
 * every other segment, which is what compose.js's stream-copy join needs. Parts
 * render one after another, never in one graph: a single part of Sam's zoom
 * scaled its b-roll to 6682x11878 at 4:4:4 10-bit, about 600 MB a frame.
 *
 * @param {{start: number, end: number, parts: object[]}} group  parts carry colorSpace
 * @param {string} outputPath
 * @param {object} [opts]  as encodeSegment; `_dryRun` returns the join's args only
 */
export async function encodeSegmentGroup(group, outputPath, opts = {}) {
  const { start, end, parts } = group
  if (parts.length === 1) return encodeSegment(parts[0], outputPath, opts)

  const { fps } = parts[0]
  const spec = specFor(parts[0].colorSpace ?? DEFAULT_COLOR_SPACE)
  const duration = end - start
  const partPath = k => `${outputPath.replace(/\.mp4$/i, '')}.part-${String(k).padStart(2, '0')}.nut`
  // The concat filter takes each part's video and audio in turn. setparams
  // restamps the tags the direct path's frames carry (its canvas is tagged
  // limited range, Step 1, and its last step is spec.setparams, Step 4); NUT
  // does not keep them.
  const graph = parts.map((_, k) => `[${k}:v:0][${k}:a:0]`).join('')
    + `concat=n=${parts.length}:v=1:a=1[cv][ca];[cv]${spec.setparams}:range=tv[vout]`
  const args = [
    '-y', ...parts.flatMap((_, k) => ['-i', partPath(k)]),
    '-filter_complex', graph,
    '-map', '[vout]',
    '-map', '[ca]', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2',
    ...segmentVideoArgs(spec, parts[0].colorSpace ?? DEFAULT_COLOR_SPACE, fps, duration),
    outputPath,
  ]
  if (opts._dryRun) return { args }

  try {
    for (const [k, part] of parts.entries()) {
      await encodeSegment(part, partPath(k), { ...opts, intermediate: true })
    }
    const result = await runFfmpeg(args, FFMPEG_STALL_MS, dirname(outputPath))
    if (result.stderr) logFfmpegStderr(result.stderr)
    if (result.status !== 0) {
      const message = `ffmpeg segment encode failed (${start.toFixed(2)}-${end.toFixed(2)}s, `
        + `${parts.length} short parts joined):\n${describeFfmpegExit({ ...result, timeoutMs: FFMPEG_STALL_MS, outputDir: dirname(outputPath) })}`
      if (result.signal && !result.timedOut) {
        throw childKilledError({ child: 'ffmpeg', signal: result.signal, phase: 'segment-group-join', message })
      }
      throw new Error(message)
    }
    assertSegmentHasVideo(outputPath, { start, end })
  } finally {
    for (let k = 0; k < parts.length; k++) rmSync(partPath(k), { force: true })
  }
  return outputPath
}
