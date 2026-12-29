// render/compose.js
/**
 * compose.js — Segment-based video composition.
 *
 * Pipeline:
 *   1. planSegments() — split timeline at clip/overlay boundaries
 *   2. encodeSegmentGroup() — encode each segment independently (short ones
 *      grouped to MIN_SEGMENT_FRAMES first, see groupShortSegments)
 *   3. concat — ffmpeg concat demuxer (video: copy, audio: re-encode to uniform AAC 48kHz)
 *   4. mixAudioIntoVideo() — independent audio tracks mixed in final pass
 *
 * No monolithic filter_complex. No chunking threshold. Each ffmpeg call is simple.
 */
import { windowSegments } from './draft.js'
import { spawnSync } from 'child_process'
import { mkdirSync, writeFileSync, rmSync, renameSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { randomBytes } from 'crypto'
import { FFMPEG } from './ffmpeg-bin.js'
import { ffSeconds } from './ff-seconds.js'
import { ffmpegErrorTail } from './ffmpeg-error.js'
import { concatEntry } from './ffmpeg-filter-path.js'
import { syncResultError } from './child-killed.js'
import { planSegments, groupShortSegments, MIN_SEGMENT_FRAMES } from './segment-plan.js'
import { encodeSegmentGroup, buildVividLutChain, hasLut3d, twoStageSeek } from './encode-segment.js'
import { assertSegmentsJoinable } from './segment-check.js'
import { mixAudioIntoVideo } from './mix-audio.js'
import { pMap } from './p-map.js'

const FFMPEG_TIMEOUT_MS = 600_000

// Segments encode independently, so a bounded pool overlaps them. ffmpeg/x264
// already multithreads, so 2 concurrent encodes saturate most machines without
// thrashing; power users tune MONTAJ_SEGMENT_WORKERS. Floor of 1 keeps a bad
// value (0, NaN, negative) from disabling encoding entirely.
const SEGMENT_WORKERS = Math.max(1, parseInt(process.env.MONTAJ_SEGMENT_WORKERS ?? '', 10) || 2)

const TTY = process.stderr.isTTY
const C = {
  green: TTY ? '\x1b[92m' : '', dim: TTY ? '\x1b[2m' : '', reset: TTY ? '\x1b[0m' : '',
}
function clog(msg) { process.stderr.write(`${C.green}[montaj compose]${C.reset} ${msg}\n`) }

/**
 * Main entry point — replaces compose() from compose.js.
 * Same signature for drop-in compatibility with render.js.
 *
 * Chains the three phases below. They are exported separately so a caller can
 * encode groups in batches and delete overlay captures between them.
 */
export async function compose(opts) {
  const plan = await planCompose(opts)
  if (plan.empty) return { outputPath: plan.outputPath, leadingGap: 0 }
  startCompose(plan)
  const encoded = await encodeComposeGroups(plan, plan.groups.map((_, i) => i))
  return finishCompose(plan, encoded)
}

/**
 * Phase 1: everything before the first encode. Pure planning plus the logs.
 * Returns the plan object the other phases take; `empty: true` when there is
 * nothing to render.
 */
export async function planCompose({
  projectJson,
  puppeteerSegments = [],
  imageItems = [],
  videoItems = [],
  outputPath,
  videoWidth,
  videoHeight,
  colorSpace,
  // Look curve for every HDR→SDR conversion this compose performs — per-item
  // conversion inside the segment encoder (an HDR source in an SDR project) and
  // the poster-frame tonemap below (an HDR project's thumbnail). null uses the
  // master look, which is what every caller predating --sdr-curve gets.
  sdrCurve = null,
  // §697: the static master gain (dB) the final mix is levelled by,
  // `settings.loudness - I` (render.js measures I once, through
  // mix-loudness.js `exportMasterGain`, on the speech when there is speech).
  // null: mixAudioIntoVideo measures the whole mix it is handed for it.
  masterGainDb = null,
  // A Cinematic draft (draft.js): only the timeline's { from, to } seconds, on the frame grid, as a film of its own.
  window = null,
  // Test hook: the fewest frames one encode is given (segment-plan.js
  // MIN_SEGMENT_FRAMES). 1 turns grouping off, i.e. the pre-5.20.5 path.
  _minSegmentFrames = MIN_SEGMENT_FRAMES,
}) {
  // Default resolution is portrait (1080x1920) — montaj's default orientation.
  // render.js always passes explicit dimensions, but direct callers hitting
  // defaults should get the right orientation.
  const vw = videoWidth ?? projectJson.settings?.resolution?.[0] ?? 1080
  const vh = videoHeight ?? projectJson.settings?.resolution?.[1] ?? 1920
  const fps = projectJson.settings?.fps ?? 30
  // Project working color space — drives segment-encoder codec, pix_fmt, and
  // color metadata. Falls back to sdr_bt709 for projects predating this field.
  const projectColorSpace = colorSpace ?? projectJson.settings?.colorSpace ?? 'sdr_bt709'
  const audioTracks = projectJson.audio?.tracks ?? []
  const loudness = projectJson.settings?.loudness
  // Also true with zero unmuted project.audio.tracks when settings.loudness is
  // set: mixAudioIntoVideo's early-exit branch still needs to level the
  // clips' own audio by the master gain in that case (see mix-audio.js),
  // so the premix/mix machinery below must engage for it exactly as it would
  // for a real audio track.
  const hasAudio = audioTracks.some(t => !t.muted) || (loudness !== undefined && loudness !== null)

  // 1. Plan segments — merge video + image items
  const allItems = [...imageItems, ...videoItems]
  let segments = planSegments(allItems, puppeteerSegments, vw, vh, fps)

  if (segments.length === 0) {
    clog('no segments to render')
    // compose() returns the same shape as its success path — an empty plan has
    // no gap. Kept uniform so `const { leadingGap } = await compose(...)` can't
    // silently destructure `undefined` off a bare string on this path.
    return { empty: true, outputPath, leadingGap: 0, groups: [], segments, sdrCurve }
  }

  // ── RESPECT A LEADING GAP ───────────────────────────────────────────────
  //
  // `planSegments` derives its boundaries purely from item and overlay
  // endpoints, so t=0 only enters the boundary set when something actually
  // starts there. A timeline whose first content starts at 2.5s therefore
  // plans its first segment as [2.5, 10.7] and the concat simply BEGINS at
  // the first clip: the 2.5s of black the editor shows at the head is
  // silently dropped, and the export comes out 2.5s shorter than the
  // timeline it was built from.
  //
  // A gap BETWEEN two clips already survives, because both neighbours
  // contribute boundaries and the segment between them gets `items: []` —
  // which the encoder renders as black canvas + `anullsrc` silence. Only the
  // LEADING gap was lost, purely because nothing contributes a 0 boundary.
  // This prepends the segment the planner would have produced if something
  // had, so a leading gap behaves exactly like a middle one.
  //
  // Deliberately here and NOT in `planSegments` / `boundariesFrom`:
  //   - `resolver-parity.test.mjs` is a frozen gate proving `planSegments`
  //     still matches the pre-T7 algorithm over the whole fixture corpus.
  //     A leading gap is not an edge case, so changing the planner would
  //     diverge on many fixtures and gut that gate.
  //   - `boundariesFrom` is shared with the editor preview and
  //     `sample-frame.js`, and the PREVIEW ALREADY RESPECTS leading gaps
  //     (it shows black and reports the full duration). The bug was
  //     render-only, so the fix is render-only; touching the shared resolver
  //     would risk changing two engines to fix one.
  // `compose.js` is the only production caller of `planSegments`, so this is
  // equivalent to fixing the planner for every path that actually renders.
  //
  // The result also makes render self-consistent: output duration now equals
  // `getTotalDurationSeconds` (max end), which is the same basis the overlay
  // and caption Puppeteer segments were already timed against. Before this,
  // a leading gap shifted the picture earlier while overlays, captions and
  // the independently-mixed audio tracks stayed on absolute timeline time —
  // so they drifted by exactly the gap.
  let leadingGap = Math.max(0, segments[0].start)
  if (leadingGap > 0) {
    segments.unshift({
      start: 0,
      end: segments[0].start,
      items: [],
      opaqueVideo: false,
      overlays: [],
      vw,
      vh,
      fps,
    })
    clog(`leading gap of ${leadingGap.toFixed(2)}s — prepending a black segment`)
  }

  if (window) {
    segments = windowSegments(segments, window)
    leadingGap = 0
  }

  const lastEnd = segments[segments.length - 1].end
  clog(`planned ${segments.length} segment(s) across ${lastEnd.toFixed(1)}s`)

  // ── NO ENCODE UNDER MIN_SEGMENT_FRAMES (5.20.5) ─────────────────────────
  //
  // libx265 stamps an uninitialised DTS on an encode of 2 frames or fewer, and
  // on Sam's 4K HDR export the mp4 muxer refused it: seg-0017, the first of an
  // agent's 12 consecutive 2-frame zoom clips, came out with audio and no
  // video, and the render died (full mechanism on MIN_SEGMENT_FRAMES). Short
  // segments are grouped with their neighbours, each part still rendered on its
  // own (encode-segment.js encodeSegmentGroup), so no frame changes.
  const groups = groupShortSegments(segments, fps, _minSegmentFrames)
  const joined = groups.filter(g => g.parts.length > 1)
  if (joined.length > 0) {
    clog(`grouped ${joined.reduce((n, g) => n + g.parts.length, 0)} short part(s) into `
      + `${joined.length} segment(s) of at least ${_minSegmentFrames} frames`)
  }

  return {
    empty: false, groups, segments, leadingGap, vw, vh, fps, projectColorSpace,
    audioTracks, loudness, masterGainDb, hasAudio, outputPath, sdrCurve,
    segDir: outputPath + '.segments', ...(window ? { window } : {}),
  }
}

/**
 * Phase 2a: create the output and segment directories, wiping stale segments.
 */
export function startCompose(plan) {
  const { outputPath, segDir } = plan
  mkdirSync(dirname(outputPath), { recursive: true })
  // WIPE stale segments from a previous (possibly partial) render before
  // (re)creating the directory. Without this, leftover seg-NNNN.mp4 files from
  // a prior failed render persist and the segment count from this run won't
  // always overwrite them — but more importantly, if a previous render produced
  // segments with the same index from a different timeline configuration, we'd
  // end up concatenating a mix. Mirror render.js's wipe of `segments/` (overlay
  // chunks) at the corresponding stage.
  rmSync(segDir, { recursive: true, force: true })
  mkdirSync(segDir, { recursive: true })
}

/**
 * Phase 2b: encode the groups at `indices` (indices into plan.groups).
 *
 * `overlaysFor(overlay)` optionally maps every overlay object of those groups'
 * parts for this encode only (e.g. to point webmPath at a slice file). The
 * shared overlay objects are never mutated: parts are cloned for the call.
 * `_encodeGroup` is a test hook.
 *
 * @returns {Promise<Array<{index:number, path:string, start:number, end:number}>>}
 */
export async function encodeComposeGroups(plan, indices, { overlaysFor, _encodeGroup = encodeSegmentGroup } = {}) {
  const { groups, segDir, projectColorSpace, sdrCurve } = plan
  // Encode up to SEGMENT_WORKERS segments concurrently. pMap returns results in
  // input order; each segment writes a distinct seg-NNNN.mp4, so concurrent
  // encodes never collide.
  return pMap(indices, async (index) => {
    const group = groups[index]
    // Stamp project color space onto each segment so the encoder knows what
    // codec/pix_fmt/color metadata to emit. planSegments doesn't know about
    // color space; that's a project-level concern threaded through here.
    for (const part of group.parts) part.colorSpace = projectColorSpace
    const segPath = join(segDir, `seg-${String(index).padStart(4, '0')}.mp4`)
    const items = new Set(group.parts.flatMap(p => p.items)).size
    const overlays = new Set(group.parts.flatMap(p => p.overlays)).size

    clog(`segment ${index + 1}/${groups.length} (${group.start.toFixed(2)}-${group.end.toFixed(2)}s): ` +
         `${items} item(s), ${overlays} overlay(s)` +
         (group.parts.length > 1 ? `, ${group.parts.length} short parts` : ''))

    const toEncode = overlaysFor
      ? { ...group, parts: group.parts.map(p => withOverlaysFor(p, overlaysFor)) }
      : group
    await _encodeGroup(toEncode, segPath, { sdrCurve })
    return { index, path: segPath, start: group.start, end: group.end }
  }, SEGMENT_WORKERS)
}

/**
 * A part with each of its overlays swapped for `overlaysFor(overlay)`, wherever
 * the part names it: `overlays`, and, where an item stacks above an overlay
 * (§308 P3), the `layers` stack and its `cullBelow`. Swapping `overlays` alone
 * left the originals in `layers`, where encodeSegment, finding them in no
 * overlay set, drew each one as a clip with no `src` and the render died on it
 * (a sliced render, an image above a matte overlay).
 */
export function withOverlaysFor(part, overlaysFor) {
  const swapped = new Map(part.overlays.map(o => [o, overlaysFor(o)]))
  const swap = (x) => (swapped.has(x) ? swapped.get(x) : x)
  return {
    ...part,
    overlays: part.overlays.map(swap),
    ...(part.layers ? { layers: part.layers.map(swap) } : null),
    ...(part.cullBelow ? { cullBelow: swap(part.cullBelow) } : null),
  }
}

/**
 * Phase 3: concat, mix audio, poster, remove the segments.
 */
export function finishCompose(plan, encoded) {
  const { outputPath, segDir, hasAudio, audioTracks, loudness, masterGainDb, projectColorSpace, sdrCurve, leadingGap, window = null } = plan
  const sorted = [...encoded].sort((x, y) => x.index - y.index)
  // 3. Concat all segments
  const preMixPath = hasAudio ? outputPath.replace(/(\.\w+)$/, '_premix$1') : outputPath
  concatSegments(sorted, preMixPath)

  // 4. Mix independent audio tracks (concat output guaranteed to have audio
  //    because every segment produces AAC 48kHz — either from source or anullsrc)
  if (hasAudio) {
    mixAudioIntoVideo(preMixPath, audioTracks, outputPath, { loudness, gainDb: masterGainDb, ...(window ? { window } : {}) })
    rmSync(preMixPath, { force: true })
  }

  // 5. Embed a poster frame as an MP4 attached_pic stream so Finder, QuickTime,
  //    iMessage, Slack, and social platforms show a thumbnail instead of a
  //    black-or-blank placeholder.
  embedThumbnail(outputPath, projectColorSpace, { sdrCurve, leadingGap })

  // Cleanup segment files
  if (!process.env.MONTAJ_KEEP_SEGMENTS) {
    rmSync(segDir, { recursive: true, force: true })
  }

  // `leadingGap` rides along so the SDR-derive path in render.js can poster
  // its rendition at the same offset — `deriveSdr` maps only `0:v:0`, dropping
  // the master's attached_pic, so that file embeds a poster of its own.
  return { outputPath, leadingGap }
}

/**
 * Embed a poster image (MP4 attached_pic stream) into the final video so
 * file browsers and social platforms show a thumbnail before playback.
 *
 * Two-step: (1) extract one JPEG frame at `leadingGap + 1.0s`, (2) re-mux video+audio+jpg
 * with -disposition:v:1 attached_pic. Both passes stream-copy AV; the only
 * encode cost is the single JPEG. Total runtime ~1s on any sane host.
 *
 * Failure is non-fatal: a missing thumbnail is far better than failing an
 * otherwise-good render. On any error we log and leave outputPath untouched.
 *
 * @param {string} outputPath
 * @param {string} colorSpace  the file's color space, e.g. 'hdr_hlg'
 * @param {object} [opts]
 * @param {string|null} [opts.sdrCurve]  look curve for the HDR→SDR poster
 *   conversion; null uses the master look.
 * @param {number} [opts.leadingGap]  seconds of black at the head of the file
 *   (a timeline whose first content does not start at 0). The poster is taken
 *   1s past it so a gapped project does not thumbnail itself black. Default 0.
 */
export function embedThumbnail(outputPath, colorSpace, opts = {}) {
  const tmpJpg = outputPath + '.thumb.jpg'
  const tmpMp4 = outputPath.replace(/(\.\w+)$/, `.thumb.${randomBytes(4).toString('hex')}$1`)

  // HDR projects (HLG / PQ) must tonemap before the JPEG encode. JPEG is sRGB
  // by definition — handing it raw HLG/PQ Y'CbCr produces a washed-out,
  // colour-skewed poster on every viewer because the gamma assumption is wrong.
  // Since SP6b that tonemap is the Montaj Vivid LUT, so the poster is graded the
  // same way the SDR export and the editor preview are, and `format=yuv420p`
  // closes the chain for the JPEG encoder.
  //
  // zscale (libzimg) is already required for the HDR encode path, so it's safe
  // to assume present here when colorSpace is HDR. lut3d is NOT — `montaj
  // doctor` asks for it but an older build can lack it — so fall back to the
  // pre-SP6b Hable chain rather than emitting a filter this ffmpeg can't run.
  const isHdrFile = colorSpace === 'hdr_hlg' || colorSpace === 'hdr_pq'
  let vf = null
  if (isHdrFile) {
    vf = hasLut3d()
      ? `${buildVividLutChain(colorSpace, opts.sdrCurve ?? null)},format=yuv420p`
      : `zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p`
  }

  // Two-stage seek (PV48, see encode-segment.js's twoStageSeek): our own HDR
  // render outputs are open-GOP libx265 (same as every HDR/HLG conversion), so
  // a single input seek (`-ss t -i`) into a keyframe's leading-picture window
  // returns the keyframe instead of the frame at `t` (1-3 frames late,
  // measured PV48 T3 audit). `near` seeks the input close; `fine` finishes the
  // seek with a `trim=start=` filter at the HEAD of `-vf`, ahead of the Vivid
  // LUT, rather than an output-side `-ss` after it. An output-side `-ss`
  // still runs every decoded frame from `near` to the target through the LUT
  // before discarding all but one — measured 725ms vs 290ms on a 720p HLG
  // frame (PV48 review). `trim` drops the unwanted frames before they ever
  // reach the LUT, at an identical output (JPEG md5 matched across seeks with
  // near=0, near>0, and inside a leading-picture window, HDR and SDR).
  function extractAt(seekSeconds) {
    const seek = twoStageSeek(seekSeconds)
    const args = ['-y', '-v', 'error',
      ...(seek
        ? [...(seek.near > 0 ? ['-ss', ffSeconds(seek.near)] : []), '-i', outputPath]
        : ['-ss', ffSeconds(seekSeconds), '-i', outputPath]),
      '-frames:v', '1']
    // SDR files have no `vf` (no LUT to protect from), but still need the
    // exact frame, so the trim filter is the whole `-vf` there when a seek
    // splits into near+fine.
    const chainVf = seek
      ? (vf ? `trim=start=${seek.fine},${vf}` : `trim=start=${seek.fine}`)
      : vf
    if (chainVf) args.push('-vf', chainVf)
    args.push('-q:v', '2', tmpJpg)
    return spawnSync(FFMPEG, args, { encoding: 'utf8', timeout: FFMPEG_TIMEOUT_MS })
  }

  // Try `leadingGap + 1.0` first (past most fade-ins). The offset matters now
  // that a leading gap is preserved as real black frames: a project whose
  // first clip starts at 2.5s would otherwise poster itself with a frame from
  // the middle of that black head, and ship a thumbnail that is entirely
  // black. Seeking past the gap picks the same "1s into the picture" frame a
  // gapless project gets. Defaults to 0 so every existing caller is unchanged.
  //
  // If that fails (video shorter than the seek, decoder error), retry at 0 —
  // every valid video has a frame 0. A black frame 0 on a gapped project is
  // still better than failing the poster outright, and this arm is only
  // reached when the preferred seek could not be decoded at all.
  const leadingGap = Number.isFinite(opts.leadingGap) ? Math.max(0, opts.leadingGap) : 0
  let extract = extractAt(leadingGap + 1.0)
  if (extract.status !== 0) {
    rmSync(tmpJpg, { force: true })
    extract = extractAt(0)
  }
  if (extract.status !== 0) {
    clog(`thumbnail extract failed (skipping): ${ffmpegErrorTail(extract.stderr, 3)}`)
    rmSync(tmpJpg, { force: true })
    return
  }

  // -disposition:v:1 attached_pic flags the JPEG as the cover/poster rather
  // than a second video track. Without it, players treat the file as having
  // two video streams and either reject it or autoplay the JPEG as a 1-frame
  // stuck-frame on a separate track.
  const mux = spawnSync(FFMPEG, [
    '-y', '-v', 'error',
    '-i', outputPath,
    '-i', tmpJpg,
    '-map', '0', '-map', '1',
    '-c', 'copy',
    '-disposition:v:1', 'attached_pic',
    '-movflags', '+faststart',
    tmpMp4,
  ], { encoding: 'utf8', timeout: FFMPEG_TIMEOUT_MS })

  rmSync(tmpJpg, { force: true })
  if (mux.status !== 0) {
    clog(`thumbnail mux failed (skipping): ${ffmpegErrorTail(mux.stderr, 3)}`)
    rmSync(tmpMp4, { force: true })
    return
  }
  renameSync(tmpMp4, outputPath)
  clog('attached poster thumbnail')
}

/**
 * @param {Array<{path: string, start: number, end: number}>} segments  in timeline order
 * @param {string} outputPath
 */
function concatSegments(segments, outputPath) {
  // Every segment must have a picture and match the first one's stream
  // parameters, or the join either fails with an ffmpeg error naming the list
  // file or, worse, succeeds with the first segment's tags over all of them.
  // Fail here instead, naming the segment and its place on the timeline.
  assertSegmentsJoinable(segments)

  const listFile = outputPath + '.concat.txt'
  // Absolute: the concat demuxer resolves a relative entry against the LIST's
  // directory, not the cwd, so a relative outputPath doubled its own prefix.
  writeFileSync(listFile, segments.map(s => concatEntry(resolve(s.path))).join('\n'))

  // PHASE MARKER: "concatenating" → encoding in serve's _render_phase_for (projects.py).
  clog(`concatenating ${segments.length} segment(s)...`)

  // Video: -c:v copy. All segments from a single render share the project's
  // working codec — h264 for SDR, hevc for HDR — so stream-copy concat is safe.
  // Uniform output is now per-project, not pipeline-wide.
  // Audio: -c:a aac re-encode. Segments output stereo 48kHz pcm_s16le (see
  // encode-segment.js Step 6 — switched from per-segment AAC to PCM to make
  // segment seams sample-aligned, since AAC framing/priming/edit-list
  // metadata do not survive the concat demuxer cleanly when audio is
  // transcoded). The concat pass here decodes the joined PCM stream and
  // re-encodes to AAC once at end-of-pipeline — this is the only AAC encode
  // in the render path.
  const tmpPath = outputPath.replace(/(\.\w+)$/, `.${randomBytes(4).toString('hex')}$1`)
  // No error-tolerance flags at concat — those would mask real corruption AND
  // tell the HEVC NAL parser to accept malformed units in stream-copy mode,
  // producing a final.mp4 with garbage video bitstream. Strict by default.
  const result = spawnSync(FFMPEG, [
    '-y',
    '-f', 'concat', '-safe', '0', '-i', listFile,
    '-c:v', 'copy',
    '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart',
    tmpPath,
  ], { encoding: 'utf8', timeout: FFMPEG_TIMEOUT_MS })

  rmSync(listFile, { force: true })
  if (result.status !== 0) {
    rmSync(tmpPath, { force: true })
    const message = `ffmpeg concat failed:\n${ffmpegErrorTail(result.stderr)}`
    throw syncResultError(result, { child: 'ffmpeg', phase: 'segment-concat', message }) ?? new Error(message)
  }
  renameSync(tmpPath, outputPath)
}
