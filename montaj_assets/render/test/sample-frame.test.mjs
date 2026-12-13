// render/test/sample-frame.test.mjs
//
// Integration tests for sample-frame.js.
//
// Most tests require a live Puppeteer browser + ffmpeg — they're integration
// tests, not unit tests. Slow tests carry an explicit { timeout } option.
//
// Tests (a)–(g) cover sampleOverlay.
// Tests (h)–(o) cover sampleFrame.
//
// (a)-(g) are ungated — each authors its own throwaway JSX inline into a temp
// dir, so they run everywhere including CI. (a) used to point at a machine-local
// `recursion.jsx` that existed nowhere (not even on the author's machine), so it
// skipped forever; it now writes a solid-fill overlay and asserts real pixels.
//
// (h)-(l) and (o) used to be gated on a machine-local project.json
// (FIXTURE_PROJECT_EXISTS) that did not exist even on the author's machine, so
// they silently skipped everywhere, including CI. T9 replaced that fixture
// with `makeSyntheticFixture` below — small ffmpeg-generated media built fresh
// into each test's own temp dir — so every one of them now actually executes
// in CI (ffmpeg is installed there; see .github/workflows/ci.yml). (n) never
// depended on the missing fixture and is unchanged.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync,
  existsSync, rmSync, statSync, utimesSync,
} from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

import { sampleOverlay, sampleFrame, clampAtToEnd, buildFrameCacheKey, buildOverlayCacheKey, SAMPLE_CACHE_VERSION, measureOverlays, serveOverlayJobs } from '../sample-frame.js'
import { PassThrough } from 'stream'
import { buildOverlayFilterParts } from '../encode-segment.js'
import { FFMPEG } from '../ffmpeg-bin.js'
import { MASTER_LOOK } from '../look.js'
import { normalizeTracks } from '../project-tracks.js'
import { resolveAt } from '@bycrux/timeline-core'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MONTAJ_ROOT = join(__dirname, '..', '..', '..')

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Returns true if ffmpeg has the zscale filter. */
function hasZscale() {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8', timeout: 10_000 })
  return r.status === 0 && /zscale/m.test(r.stdout || '')
}

/** Returns true if ffmpeg has lut3d — the filter that applies the Montaj Vivid cube. */
function hasLut3d() {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8', timeout: 10_000 })
  return r.status === 0 && /^[A-Z. ]+ lut3d\b/m.test(r.stdout || '')
}

/** Read a single pixel (R,G,B,A) from a PNG using ffmpeg rawvideo. */
function readPixelRgba(pngPath, x, y) {
  const r = spawnSync('ffmpeg', [
    '-y', '-i', pngPath,
    '-vf', `crop=1:1:${x}:${y},format=rgba`,
    '-f', 'rawvideo', '-frames:v', '1', 'pipe:1',
  ], { encoding: 'buffer', timeout: 10_000 })
  if (r.status !== 0) throw new Error('pixel read failed: ' + r.stderr?.toString?.().slice(-200))
  const buf = r.stdout
  if (buf.length < 4) throw new Error(`expected ≥4 bytes, got ${buf.length}`)
  return { r: buf[0], g: buf[1], b: buf[2], a: buf[3] }
}

/** Get image dimensions { w, h } from a PNG using ffprobe. */
function pngDimensions(pngPath) {
  const r = spawnSync('ffprobe', [
    '-v', 'quiet', '-print_format', 'json', '-show_streams', pngPath,
  ], { encoding: 'utf8', timeout: 10_000 })
  if (r.status !== 0) return null
  try {
    const streams = JSON.parse(r.stdout).streams ?? []
    const v = streams.find(s => s.codec_type === 'video')
    if (v?.width && v?.height) return { w: v.width, h: v.height }
  } catch {}
  return null
}

/**
 * Build a small synthetic project + backing media, entirely inside `dir`, so
 * tests (h)-(l),(o) don't depend on any machine-local fixture. Two solid-color
 * clips (red then blue, back to back on track 0) plus a tiny JSX overlay
 * (track 1, active over the first ~1s) — enough to exercise sampleFrame's
 * video-item, image-item-absent, and overlay-item paths without a real source
 * video. Colors are deliberately distinct and solid so a single sampled pixel
 * proves WHICH clip was resolved, not just that ffmpeg produced *some* frame.
 *
 * Kept intentionally tiny (64×64 source, 3s clips) — these run in CI on every
 * `node --test` invocation of this file, so cost matters.
 *
 * @param {string} dir
 * @param {{ colorSpace?: string, resolution?: [number, number], colors?: [string, string] }} [opts]
 * @returns {{ project: object, clipARaw: string, clipBRaw: string } | null}
 *   `null` when ffmpeg couldn't synthesize the sources — callers should skip
 *   the test rather than fail it (this is an environment-capability check,
 *   not a machine-local-path one: ffmpeg is a hard requirement of this whole
 *   test file already, via readPixelRgba/pngDimensions/hasZscale above).
 */
function makeSyntheticFixture(dir, opts = {}) {
  // `colors` exists for the curve tests: the default primaries are gamut-edge
  // colors that every look curve clamps identically, so a test asking "did the
  // curve change anything?" needs a tone the curves actually treat differently.
  const { colorSpace = 'sdr_bt709', resolution = [480, 854],
          colors = ['red', 'blue'] } = opts
  const clipARaw = join(dir, 'clip-a.mp4')
  const clipBRaw = join(dir, 'clip-b.mp4')
  const overlayJsx = join(dir, 'overlay.jsx')
  writeFitJsx(overlayJsx)

  // For an HDR project, tag the source itself as HLG. sample-frame.js's tonemap
  // filter chain opens with `zscale=t=linear`, which needs a real source
  // transfer characteristic to linearize FROM — an untagged source (ffmpeg's
  // lavfi `color=` default) makes zscale fail with "no path between
  // colorspaces" before it ever gets to tonemap. `-color_primaries`/
  // `-color_trc` alone don't reliably stick on an h264 stream; `-x264-params`
  // does. Real HDR sources (HLG/PQ camera footage) always carry these tags for
  // real, which is the whole reason this filter chain exists.
  const hdrArgs = colorSpace === 'hdr_hlg'
    ? ['-c:v', 'libx264', '-x264-params', 'colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc']
    : []

  for (const [color, out] of [[colors[0], clipARaw], [colors[1], clipBRaw]]) {
    const r = spawnSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', `color=c=${color}:size=64x64:rate=30:duration=3`,
      '-pix_fmt', 'yuv420p', ...hdrArgs, out,
    ], { encoding: 'utf8', timeout: 15_000 })
    if (r.status !== 0) return null
  }

  const project = {
    version: '0.2',
    status: 'final',
    name: 'synthetic-corpus-fixture',
    settings: { resolution, fps: 30, colorSpace },
    tracks: [
      [
        { id: 'clip-0', type: 'video', src: clipARaw, start: 0, end: 3, inPoint: 0 },
        { id: 'clip-1', type: 'video', src: clipBRaw, start: 3, end: 6, inPoint: 0 },
      ],
      [
        { id: 'ov-intro', type: 'overlay', src: overlayJsx, start: 0, end: 1, offsetX: 0, offsetY: 0, scale: 1 },
      ],
    ],
    audio: { tracks: [] },
  }
  return { project, clipARaw, clipBRaw }
}

/**
 * Two solid, fully-opaque clips on ONE track that OVERLAP by 1s — clip-a
 * [0,4), clip-b [3,7). `crossfadesAt` (@bycrux/timeline-core/src/activation.js)
 * derives a transition straight from that overlap; no explicit transition
 * field is needed. Distinct primaries with no source alpha channel, so a
 * still sampled inside [3,4) proves the ACTUAL blend factor was applied, not
 * merely that ffmpeg produced a frame: an unfixed sampler shows plain blue
 * there (clip-b's static opacity 1, fully covering clip-a), while a fixed one
 * shows both colors mixed at the pair's progress.
 *
 * No overlay track — this exercises the video-item path only, so it runs
 * without Puppeteer.
 *
 * @param {string} dir
 * @returns {{ project: object } | null} `null` when ffmpeg couldn't
 *   synthesize the sources — see `makeSyntheticFixture`'s note above.
 */
function makeOverlappingClipsFixture(dir) {
  const clipARaw = join(dir, 'clip-a.mp4')
  const clipBRaw = join(dir, 'clip-b.mp4')
  for (const [color, out] of [['red', clipARaw], ['blue', clipBRaw]]) {
    const r = spawnSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', `color=c=${color}:size=480x854:rate=30:duration=8`,
      '-pix_fmt', 'yuv420p', out,
    ], { encoding: 'utf8', timeout: 15_000 })
    if (r.status !== 0) return null
  }
  const project = {
    version: '0.2',
    status: 'final',
    name: 'crossfade-sample-fixture',
    settings: { resolution: [480, 854], fps: 30, colorSpace: 'sdr_bt709' },
    tracks: [
      [
        { id: 'clip-a', type: 'video', src: clipARaw, start: 0, end: 4, inPoint: 0 },
        { id: 'clip-b', type: 'video', src: clipBRaw, start: 3, end: 7, inPoint: 0 },
      ],
    ],
    audio: { tracks: [] },
  }
  return { project }
}

/**
 * The IMAGE twin of `makeOverlappingClipsFixture`: two solid-colour PNGs on one
 * track with the same [3,4) overlap.
 *
 * Image clips are not exempt from transitions on either side of the parity
 * boundary, which is exactly why this fixture exists separately:
 *   - `crossfadesAt` (timeline-core/src/activation.js) pushes BOTH
 *     `kind === 'video'` and `kind === 'image'` into its `clips` array, so it
 *     stamps `crossfade` on an image pair.
 *   - `encode-segment.js` evaluates `opensCrossfade` and emits the canvas split
 *     BEFORE its `isImageItem(item)` branch, so the export really does dissolve
 *     an image pair rather than hard-cutting it.
 *
 * sample-frame.js reached the video branch's transition factor and the image
 * branch's static opacity through two separate expressions once, and the image
 * one silently skipped the transition half. The rule is computed once above the
 * branch now; (y) is what keeps it that way.
 */
function makeOverlappingImagesFixture(dir) {
  const imgA = join(dir, 'img-a.png')
  const imgB = join(dir, 'img-b.png')
  for (const [color, out] of [['red', imgA], ['blue', imgB]]) {
    const r = spawnSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', `color=c=${color}:size=480x854:rate=1`,
      '-frames:v', '1', '-update', '1', out,
    ], { encoding: 'utf8', timeout: 15_000 })
    if (r.status !== 0) return null
  }
  const project = {
    version: '0.2',
    status: 'final',
    name: 'crossfade-image-sample-fixture',
    settings: { resolution: [480, 854], fps: 30, colorSpace: 'sdr_bt709' },
    tracks: [
      [
        { id: 'img-a', type: 'image', src: imgA, start: 0, end: 4, scale: 1, opacity: 1 },
        { id: 'img-b', type: 'image', src: imgB, start: 3, end: 7, scale: 1, opacity: 1 },
      ],
    ],
    audio: { tracks: [] },
  }
  return { project }
}

/**
 * Write a minimal JSX that paints a solid, fully-opaque field over the whole
 * canvas plus a text run. Used by (a) to assert sampleOverlay emits a PNG with
 * genuinely non-zero pixels — a transparent overlay would still produce a valid
 * PNG, so the fill is what makes the assertion mean something.
 */
function writeSolidJsx(path) {
  writeFileSync(path, `
export default function Solid() {
  return (
    <div style={{ position: 'absolute', inset: 0, background: '#2244cc', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ fontFamily: 'monospace', fontSize: 96, color: 'white' }}>
        SOLID
      </div>
    </div>
  )
}
`)
}

/**
 * Write a minimal JSX that renders one oversized text element.
 * fontSize 999 guarantees the text overflows the canvas on any device.
 */
function writeOverflowJsx(path) {
  writeFileSync(path, `
export default function Overflow() {
  return (
    <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ fontFamily: 'monospace', fontSize: 999, color: 'white', whiteSpace: 'nowrap' }}>
        OVERFLOW
      </div>
    </div>
  )
}
`)
}

/**
 * Write a minimal JSX where the text comfortably fits within the canvas.
 */
function writeFitJsx(path) {
  writeFileSync(path, `
export default function Fits() {
  return (
    <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ fontFamily: 'monospace', fontSize: 24, color: 'white' }}>
        Hi
      </div>
    </div>
  )
}
`)
}

/**
 * Write a JSX with a parent that has overflow:hidden and a child that overflows it.
 */
function writeClipAncestorJsx(path) {
  writeFileSync(path, `
export default function Clip() {
  return (
    <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div id="clipper" style={{ overflow: 'hidden', width: 100, height: 50, background: 'black' }}>
        <span style={{ fontFamily: 'monospace', fontSize: 200, color: 'white', whiteSpace: 'nowrap' }}>CLIPPED</span>
      </div>
    </div>
  )
}
`)
}

/**
 * Write a JSX that throws on render.
 */
function writeErrorJsx(path) {
  writeFileSync(path, `
export default function Broken() {
  throw new Error('intentional render error')
  return <div>never</div>
}
`)
}

// ---------------------------------------------------------------------------
// (a) sampleOverlay on a known overlay produces a non-empty PNG
// ---------------------------------------------------------------------------
test('(a) sampleOverlay: produces a PNG with non-zero pixels', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-a-'))
  try {
    const jsxPath = join(dir, 'solid.jsx')
    writeSolidJsx(jsxPath)
    const outPath = join(dir, 'out.png')

    const result = await sampleOverlay({
      componentPath: jsxPath,
      frame: 0,
      fps: 30,
      width: 1080,
      height: 1920,
      outPath,
    })

    assert.ok(existsSync(result.pngPath), 'PNG file should exist')
    assert.equal(result.pngPath, outPath)

    // Check dimensions
    const dims = pngDimensions(result.pngPath)
    assert.ok(dims, 'should be readable PNG')
    assert.equal(dims.w, 1080)
    assert.equal(dims.h, 1920)

    // Non-zero PIXELS, not just a non-zero file size: a fully transparent
    // overlay still writes a valid (small) PNG, so assert the actual fill
    // colour landed. #2244cc, opaque.
    const px = readPixelRgba(result.pngPath, 40, 40)
    assert.ok(px, 'should be able to read a pixel back')
    assert.equal(px.a, 255, 'fill should be fully opaque')
    assert.ok(px.b > px.r, `expected a blue-dominant fill, got rgba(${px.r},${px.g},${px.b},${px.a})`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (b) --measure flags overflow case (fontSize 999)
// ---------------------------------------------------------------------------
test('(b) sampleOverlay --measure: flags overflow with fontSize:999', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-b-'))
  try {
    const jsxPath = join(dir, 'overflow.jsx')
    writeOverflowJsx(jsxPath)
    const outPath = join(dir, 'out.png')

    const result = await sampleOverlay({
      componentPath: jsxPath,
      frame: 0,
      fps: 30,
      width: 1080,
      height: 1920,
      outPath,
      measure: true,
    })

    assert.ok(result.measurements, 'measurements should be present')
    assert.equal(result.measurements.anyOverflow, true, 'anyOverflow should be true for fontSize:999')
    assert.ok(result.measurements.texts.length > 0, 'should have at least one text element')
    const overflowing = result.measurements.texts.filter(t =>
      t.overflow.left > 0 || t.overflow.right > 0 || t.overflow.top > 0 || t.overflow.bottom > 0
    )
    assert.ok(overflowing.length > 0, 'at least one text element should report overflow')
    // viewport should match requested dimensions
    assert.equal(result.measurements.viewport.w, 1080)
    assert.equal(result.measurements.viewport.h, 1920)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (c) --measure returns anyOverflow: false on a sane overlay
// ---------------------------------------------------------------------------
test('(c) sampleOverlay --measure: anyOverflow: false when text fits', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-c-'))
  try {
    const jsxPath = join(dir, 'fits.jsx')
    writeFitJsx(jsxPath)
    const outPath = join(dir, 'out.png')

    const result = await sampleOverlay({
      componentPath: jsxPath,
      frame: 0,
      fps: 30,
      width: 1080,
      height: 1920,
      outPath,
      measure: true,
    })

    assert.ok(result.measurements, 'measurements should be present')
    assert.equal(result.measurements.anyOverflow, false, 'anyOverflow should be false when text fits')
    assert.ok(result.measurements.texts.length > 0, 'should detect the text element')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (d) --measure populates clippingAncestor when a child overflows a clipping parent
// ---------------------------------------------------------------------------
test('(d) sampleOverlay --measure: clippingAncestor populated for overflow:hidden parent', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-d-'))
  try {
    const jsxPath = join(dir, 'clip.jsx')
    writeClipAncestorJsx(jsxPath)
    const outPath = join(dir, 'out.png')

    const result = await sampleOverlay({
      componentPath: jsxPath,
      frame: 0,
      fps: 30,
      width: 1080,
      height: 1920,
      outPath,
      measure: true,
    })

    assert.ok(result.measurements, 'measurements should be present')
    // The SPAN inside the clipping div should have a clippingAncestor
    const span = result.measurements.texts.find(t => t.text.includes('CLIPPED'))
    assert.ok(span, 'should find the CLIPPED text element')
    assert.ok(span.clippingAncestor !== null, 'clippingAncestor should not be null for child of overflow:hidden parent')
    assert.ok(span.clippingAncestor.tag, 'clippingAncestor should have a tag')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (e) JSX runtime error surfaces in result, not a hang or blank PNG
// ---------------------------------------------------------------------------
test('(e) sampleOverlay: runtime error surfaces as overlay_eval_failed', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-e-'))
  try {
    const jsxPath = join(dir, 'broken.jsx')
    writeErrorJsx(jsxPath)
    const outPath = join(dir, 'out.png')

    let threw = false
    let errorCode = null
    try {
      await sampleOverlay({
        componentPath: jsxPath,
        frame: 0,
        fps: 30,
        width: 1080,
        height: 1920,
        outPath,
      })
    } catch (err) {
      threw = true
      errorCode = err.sampleError
    }

    // Should throw, not hang
    assert.ok(threw, 'should throw on JSX runtime error')
    // The error should carry an error code
    assert.ok(errorCode, `error should have a sampleError code, got: ${errorCode}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (f) Cache hit on identical inputs returns < 200 ms
// ---------------------------------------------------------------------------
test('(f) sampleOverlay: cache hit is fast (< 200ms)', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-f-'))
  try {
    const jsxPath = join(dir, 'fits.jsx')
    writeFitJsx(jsxPath)
    const outPath1 = join(dir, 'out1.png')
    const outPath2 = join(dir, 'out2.png')

    // Cold render (fills cache)
    await sampleOverlay({
      componentPath: jsxPath,
      frame: 0,
      fps: 30,
      width: 1080,
      height: 1920,
      outPath: outPath1,
    })

    // Warm render (should hit cache)
    const t0 = Date.now()
    await sampleOverlay({
      componentPath: jsxPath,
      frame: 0,
      fps: 30,
      width: 1080,
      height: 1920,
      outPath: outPath2,
    })
    const elapsed = Date.now() - t0

    assert.ok(existsSync(outPath2), 'cache hit should produce output file')
    assert.ok(elapsed < 200, `cache hit should be < 200ms, got ${elapsed}ms`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (g) Cache miss on changed props re-renders
// ---------------------------------------------------------------------------
test('(g) sampleOverlay: changed props invalidate cache', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-g-'))
  try {
    const jsxPath = join(dir, 'fits.jsx')
    writeFitJsx(jsxPath)
    const outPath1 = join(dir, 'out1.png')
    const outPath2 = join(dir, 'out2.png')

    // Render with props = {}
    await sampleOverlay({
      componentPath: jsxPath,
      frame: 0,
      fps: 30,
      width: 1080,
      height: 1920,
      props: { x: 1 },
      outPath: outPath1,
    })

    const warmStart = Date.now()
    // Render with different props — should NOT be a fast cache hit
    await sampleOverlay({
      componentPath: jsxPath,
      frame: 0,
      fps: 30,
      width: 1080,
      height: 1920,
      props: { x: 2 },
      outPath: outPath2,
    })
    const elapsed = Date.now() - warmStart

    assert.ok(existsSync(outPath2), 'should produce output with changed props')
    // Changed props = different cache key = full render path (> 200ms)
    assert.ok(elapsed > 200, `changed props should trigger full render (${elapsed}ms), not instant cache hit`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (h) sampleFrame at a timestamp where only one video item is active
// ---------------------------------------------------------------------------
test('(h) sampleFrame: single video item produces a non-black frame', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-h-'))
  try {
    const fixture = makeSyntheticFixture(dir)
    if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }

    const outPath = join(dir, 'frame.png')

    // At t=1.5, only clip-0 (red, 0-3s) is active; ov-intro ends at 1s so no
    // overlay is active either.
    const result = await sampleFrame({
      projectJson: fixture.project,
      atSeconds: 1.5,
      outPath,
    })

    assert.ok(existsSync(result.pngPath), 'PNG should exist')

    const dims = pngDimensions(result.pngPath)
    assert.ok(dims, 'should be readable PNG')
    assert.equal(dims.w, 480)
    assert.equal(dims.h, 854)

    // Center pixel should be red-ish (clip-0's solid color), not black.
    const centerPx = readPixelRgba(result.pngPath, dims.w >> 1, dims.h >> 1)
    assert.ok(
      centerPx.r > 150 && centerPx.g < 100 && centerPx.b < 100,
      `center pixel should be red-ish (clip-0), got R=${centerPx.r} G=${centerPx.g} B=${centerPx.b}`
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (h2) sampleFrame: preferProxy decodes the proxy, the default decodes the master
// ---------------------------------------------------------------------------
test('(h2) sampleFrame: preferProxy decodes the proxy, not the master', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-h2-'))
  try {
    const fixture = makeSyntheticFixture(dir)  // clip-0's master is RED
    if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }

    // A GREEN proxy for clip-0, distinct from its RED master, so which source
    // was decoded is directly visible in the sampled pixel.
    const proxyPath = join(dir, 'clip-a_proxy.mp4')
    const pr = spawnSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=green:size=64x64:rate=30:duration=3',
      '-pix_fmt', 'yuv420p', proxyPath,
    ], { encoding: 'utf8', timeout: 15_000 })
    if (pr.status !== 0) { t.skip('ffmpeg proxy generation failed'); return }
    fixture.project.tracks[0][0].proxySrc = proxyPath

    // preferProxy → the GREEN proxy is decoded (t=1.5: only clip-0, no overlay).
    const proxyOut = join(dir, 'proxy.png')
    const rProxy = await sampleFrame({ projectJson: fixture.project, atSeconds: 1.5, outPath: proxyOut, preferProxy: true })
    const dims = pngDimensions(rProxy.pngPath)
    const gpx = readPixelRgba(rProxy.pngPath, dims.w >> 1, dims.h >> 1)
    assert.ok(gpx.g > 100 && gpx.r < 120 && gpx.b < 120,
      `preferProxy should decode the green proxy, got R=${gpx.r} G=${gpx.g} B=${gpx.b}`)

    // Default (no preferProxy) → the RED master is decoded. Distinct cache key
    // (preferProxy is part of it), so this is a real second render, not a hit.
    const masterOut = join(dir, 'master.png')
    const rMaster = await sampleFrame({ projectJson: fixture.project, atSeconds: 1.5, outPath: masterOut })
    const rpx = readPixelRgba(rMaster.pngPath, dims.w >> 1, dims.h >> 1)
    assert.ok(rpx.r > 150 && rpx.g < 100 && rpx.b < 100,
      `default should decode the red master, got R=${rpx.r} G=${rpx.g} B=${rpx.b}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (s) sampleFrame: object-shape tracks (VisualTrack[]) resolve, not throw
// ---------------------------------------------------------------------------
test('(s) sampleFrame: object-shape tracks produce a frame, not a throw', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-s-'))
  try {
    const fixture = makeSyntheticFixture(dir)
    if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }

    // `makeSyntheticFixture` builds the legacy VisualItem[][] shape, like every
    // other test in this file. `normalizeTracks` is the exact function
    // `project/init.py`-created and PUT-normalized projects are converged
    // through in production, so running the fixture through it here produces a
    // real object-shape project, not a hand-rolled stand-in.
    //
    // This is the regression test for the bug where sampleFrame's `resolveAt`
    // call took the raw project straight from disk: @bycrux/timeline-core's
    // resolver reads `project.tracks` as bare item arrays, so an un-adapted
    // object-shape project threw `TypeError: object is not iterable` deep
    // inside the resolver. sample-frame.js now routes through
    // `withEnabledItemTracks()` before calling `resolveAt` — this test would
    // have failed before that fix.
    const objectProject = normalizeTracks(fixture.project)
    assert.ok(!Array.isArray(objectProject.tracks[0]), 'fixture sanity: tracks are objects here, not bare arrays')

    const outPath = join(dir, 'frame.png')
    const result = await sampleFrame({
      projectJson: objectProject,
      atSeconds: 1.5,
      outPath,
    })

    assert.ok(existsSync(result.pngPath), 'PNG should exist')
    const dims = pngDimensions(result.pngPath)
    assert.ok(dims, 'should be readable PNG')

    // Same scene as (h): at t=1.5 only clip-0 (red, 0-3s) is active. Asserting
    // the actual pixel (not just "didn't throw") proves the object-shape
    // project resolved the SAME scene the legacy-shape fixture does.
    const centerPx = readPixelRgba(result.pngPath, dims.w >> 1, dims.h >> 1)
    assert.ok(
      centerPx.r > 150 && centerPx.g < 100 && centerPx.b < 100,
      `center pixel should be red-ish (clip-0), got R=${centerPx.r} G=${centerPx.g} B=${centerPx.b}`
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (t) sampleFrame: a skipped track's clip does not appear in the sampled frame
// ---------------------------------------------------------------------------
test('(t) sampleFrame: a skipped track\'s clip does not appear in the sampled frame', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-t-'))
  try {
    const fixture = makeSyntheticFixture(dir)
    if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }

    // Same scene as (h)/(s), but track 0 — the red/blue video track — is
    // skipped. This is the regression test for the sample-frame half of the
    // A2 fix: the duration check used `enabledTrackItems` (enabled tracks
    // only) while the `resolveAt` compositing call used the ALL-tracks
    // `withItemTracks` adapter, so the two halves of this file disagreed
    // about which tracks were "in" — a skipped track's clip kept compositing
    // into the sampled frame even though the duration calc had already
    // dropped it.
    const project = {
      ...fixture.project,
      tracks: [
        { id: 't0', items: fixture.project.tracks[0], enabled: false },
        { id: 't1', items: fixture.project.tracks[1] },
      ],
    }

    const outPath = join(dir, 'frame.png')
    // t=0.5: ov-intro (track 1, 0-1s) is still active, so the timestamp stays
    // within the enabled-tracks duration even though clip-0 (track 0, red) is
    // skipped and must not composite.
    const result = await sampleFrame({ projectJson: project, atSeconds: 0.5, outPath })

    assert.ok(existsSync(result.pngPath), 'PNG should exist')
    const dims = pngDimensions(result.pngPath)
    assert.ok(dims, 'should be readable PNG')

    // clip-0 is red. If the skipped track's clip still composited (the bug),
    // the center pixel would be red-dominant, same as (h)/(s). It must not be.
    const centerPx = readPixelRgba(result.pngPath, dims.w >> 1, dims.h >> 1)
    assert.ok(
      !(centerPx.r > 150 && centerPx.g < 100 && centerPx.b < 100),
      `skipped track's clip-0 must not composite into the frame, got R=${centerPx.r} G=${centerPx.g} B=${centerPx.b}`
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (i) sampleFrame with one overlay active composites the overlay
// ---------------------------------------------------------------------------
test('(i) sampleFrame: overlay active at timestamp produces larger file than video-only', { timeout: 180_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-i-'))
  try {
    const fixture = makeSyntheticFixture(dir)
    if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }

    // At t=0.5, clip-0 is active + ov-intro overlay (start=0, end=1)
    const outWithOverlay = join(dir, 'with-overlay.png')
    // At t=2.0, clip-0 is active but no overlays
    const outNoOverlay = join(dir, 'no-overlay.png')

    await sampleFrame({ projectJson: fixture.project, atSeconds: 0.5, outPath: outWithOverlay })
    await sampleFrame({ projectJson: fixture.project, atSeconds: 2.0, outPath: outNoOverlay })

    const sizeWith = statSync(outWithOverlay).size
    const sizeWithout = statSync(outNoOverlay).size

    // Both should be valid PNGs
    assert.ok(existsSync(outWithOverlay))
    assert.ok(existsSync(outNoOverlay))
    // An absolute byte threshold doesn't suit these solid-color synthetic
    // clips — a flat color frame compresses far smaller than a real video
    // frame ever would. Compare the two against EACH OTHER instead, which is
    // what the test's own name asserts: the overlay's white "Hi" text adds
    // detail a perfectly flat canvas doesn't have, so it must compress worse
    // (i.e. produce a larger file) than the video-only frame.
    assert.ok(
      sizeWith > sizeWithout,
      `overlay frame (${sizeWith} bytes) should be larger than video-only frame (${sizeWithout} bytes)`
    )
    // Both should have the same dimensions
    const d1 = pngDimensions(outWithOverlay)
    const d2 = pngDimensions(outNoOverlay)
    assert.ok(d1 && d2)
    assert.equal(d1.w, d2.w)
    assert.equal(d1.h, d2.h)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (j) sampleFrame on HDR project produces sRGB-displayable PNG (tonemap applied)
// ---------------------------------------------------------------------------
test('(j) sampleFrame: HDR project sample is graded to SDR', { timeout: 120_000 }, async (t) => {
  if (!hasZscale() || !hasLut3d()) {
    t.skip('ffmpeg lacks zscale and/or lut3d — skipping the HDR grade test')
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-j-'))
  try {
    // sample-frame.js's HDR branch is gated on project.settings.colorSpace alone
    // (isHdr(projectColorSpace)) — it doesn't inspect the source file's own
    // tagged transfer characteristic. makeSyntheticFixture still tags the source
    // HLG for real, because the chain's first zscale declares matrixin=2020_ncl
    // and needs a plausible source to convert FROM. What this proves: the
    // Montaj Vivid chain is syntactically valid, ffmpeg accepts it, and the
    // resulting PNG is a normal SDR image rather than one left tagged HDR.
    const fixture = makeSyntheticFixture(dir, { colorSpace: 'hdr_hlg' })
    if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }

    const outPath = join(dir, 'hdr-sample.png')

    const result = await sampleFrame({
      projectJson: fixture.project,
      atSeconds: 1.5,
      outPath,
    })

    assert.ok(existsSync(result.pngPath))

    // Probe the output PNG's transfer characteristic
    const probe = spawnSync('ffprobe', [
      '-v', 'quiet', '-select_streams', 'v:0',
      '-show_entries', 'stream=color_transfer,pix_fmt',
      '-of', 'csv=p=0', result.pngPath,
    ], { encoding: 'utf8', timeout: 10_000 })

    const fields = (probe.stdout || '').trim().split(',')
    const pixFmt = fields[0] ?? ''
    const transfer = (fields[1] ?? '').trim()
    // After the grade the PNG must be an ordinary SDR image: BT.709 or untagged
    // (sRGB default), NOT arib-std-b67 (HLG) or smpte2084 (PQ), and in an
    // RGB pixel format the png encoder actually accepts.
    const isHlgOrPq = transfer === 'arib-std-b67' || transfer === 'smpte2084'
    assert.ok(
      !isHlgOrPq,
      `sample PNG should NOT have HDR transfer tag after the grade, got: '${transfer}'`
    )
    assert.match(pixFmt, /^rgb/, `sample PNG should be RGB, got pix_fmt '${pixFmt}'`)

    // The frame is a solid-color clip, so a center pixel is the whole picture:
    // it must be neither black (extraction silently failed) nor blown to white
    // (what happens when HDR highlights are clipped instead of tone-mapped).
    const px = readPixelRgba(result.pngPath, 240, 427)
    const sum = px.r + px.g + px.b
    assert.ok(sum > 30 && sum < 720,
      `graded frame should be a real mid-tone, got rgb(${px.r}, ${px.g}, ${px.b})`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (p) Aspect-mismatched HDR source: letterbox bars stay black through the grade
// ---------------------------------------------------------------------------
test('(p) sampleFrame: aspect-mismatched HDR source letterboxes to black, not tint',
  { timeout: 120_000 }, async (t) => {
  if (!hasZscale() || !hasLut3d()) {
    t.skip('ffmpeg lacks zscale and/or lut3d — skipping the HDR letterbox test')
    return
  }
  // The synthetic clips are 64x64 square; asking for a wide 854x480 canvas
  // makes the fit pillarbox them, so most of the frame is bar. Bars are the
  // canvas showing through a contain-fit composite — they are generated after
  // the grade and must be pure black. Tinted bars mean something started
  // pushing synthesized pixels through the cube.
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-p-'))
  try {
    const fixture = makeSyntheticFixture(dir, {
      colorSpace: 'hdr_hlg',
      resolution: [854, 480],
    })
    if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }

    const outPath = join(dir, 'hdr-letterbox.png')
    const result = await sampleFrame({
      projectJson: fixture.project,
      atSeconds: 4.5, // inside clip-1 (blue), past the overlay's 0-1s window
      outPath,
    })
    assert.ok(existsSync(result.pngPath))

    const dims = pngDimensions(result.pngPath)
    assert.deepEqual(dims, { w: 854, h: 480 })

    // 64x64 contain-fit into 854x480 → a 480x480 picture centered at x 187-667.
    for (const x of [20, 830]) {
      const px = readPixelRgba(result.pngPath, x, 240)
      assert.ok(px.r <= 4 && px.g <= 4 && px.b <= 4,
        `pillarbox at x=${x} should be black, got rgb(${px.r}, ${px.g}, ${px.b}) — `
        + 'tinted bars mean synthesized pixels are being graded')
    }
    // And the picture itself is still there, graded, in the middle.
    const mid = readPixelRgba(result.pngPath, 427, 240)
    assert.ok(mid.r + mid.g + mid.b > 30,
      `picture area should carry the graded clip, got rgb(${mid.r}, ${mid.g}, ${mid.b})`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (q) The look/curve components of the frame cache key (SP6b decision 10)
// ---------------------------------------------------------------------------
test('(q) buildFrameCacheKey: the requested curve is part of the key', () => {
  // Without this, a frame sampled under one curve is served back for another —
  // the RenderModal's side-by-side thumbnails would show the same image twice —
  // and a LUT change would serve pre-change frames forever, since nothing else
  // in the key moves when the manifest does.
  //
  // Asserted on the key itself rather than on rendered pixels: two cubes only
  // disagree on some colors (both clamp the gamut edge identically), so a
  // pixel-level version of this test passes or fails on the fixture's color
  // rather than on the cache logic. The pixel side is covered by (r).
  const project = { settings: { colorSpace: 'hdr_hlg' } }
  const base = buildFrameCacheKey(null, project, 1.5)
  const neutral = buildFrameCacheKey(null, project, 1.5, 'vivid1-neutral')

  assert.notEqual(base, neutral, 'a different curve must produce a different cache key')
  assert.equal(buildFrameCacheKey(null, project, 1.5, MASTER_LOOK), base,
    'explicitly naming the master look must match the default')
  assert.equal(buildFrameCacheKey(null, project, 1.5, null), base, 'null curve → master look')
  // Sanity: the key still discriminates on everything it used to.
  assert.notEqual(buildFrameCacheKey(null, project, 2.5), base)
  assert.notEqual(buildFrameCacheKey(null, { settings: { colorSpace: 'sdr_bt709' } }, 1.5), base)
})

// ---------------------------------------------------------------------------
// (q2) The fonts-base component of the overlay cache key
// ---------------------------------------------------------------------------
test('(q2) buildOverlayCacheKey: fontsBaseDir is part of the key, and unset is unchanged', () => {
  // Without this, sampling the same overlay once with MONTAJ_FONTS_DIR set and
  // once unset (or set to a different base) — both spawn a fresh process
  // against the SAME on-disk cache under tmpdir(), which is outside $HOME and
  // outside this repo's scratch-HOME QA isolation — gets a cache hit on the
  // second call and silently serves a PNG rendered under the OTHER font
  // configuration. See buildOverlayCacheKey's doc comment in sample-frame.js.
  const componentPath = fileURLToPath(import.meta.url) // any real, stat-able path; content is irrelevant to the key
  const props = { foo: 'bar' }
  const args = [componentPath, props, 0, 1080, 1920, ['Figtree:wght@700'], false, 30, 30]

  // Reference re-implementation of the PRE-fontsBaseDir raw-string build, byte
  // for byte, so "unset adds nothing for the base" is checked against the actual
  // old algorithm rather than merely against buildOverlayCacheKey calling
  // itself twice. From SAMPLE_CACHE_VERSION 5 (PV50) the version is appended
  // always, so the reference appends it too; that part retires old entries on
  // purpose (see (q2b)). The rate is in it too, for the same reason (see (q2c)).
  function oldStyleKey(componentPath, props, frame, width, height, googleFonts, measure, durationFrames, fps) {
    let mtime = '0'
    try { mtime = String(statSync(componentPath).mtimeMs) } catch {}
    const raw = [
      `${componentPath}:${mtime}`,
      JSON.stringify(props),
      String(frame),
      String(width),
      String(height),
      googleFonts.join(','),
      measure ? 'measure' : '',
      String(durationFrames),
      `fps:${fps}`,
    ].join('|') + `|sample-v${SAMPLE_CACHE_VERSION}`
    return createHash('sha256').update(raw).digest('hex')
  }

  const preChangeKey = oldStyleKey(...args)
  const unsetOmitted   = buildOverlayCacheKey(...args)
  const unsetExplicit  = buildOverlayCacheKey(...args, '')
  const baseA1 = buildOverlayCacheKey(...args, '/Users/x/fonts/a')
  const baseA2 = buildOverlayCacheKey(...args, '/Users/x/fonts/a')
  const baseB  = buildOverlayCacheKey(...args, '/Users/x/fonts/b')

  assert.equal(unsetOmitted, preChangeKey,
    'omitting fontsBaseDir must add nothing to the key for the base')
  assert.equal(unsetExplicit, preChangeKey,
    'an explicit empty string must behave identically to omitting the argument')
  assert.equal(baseA1, baseA2, 'the same base must produce the same key (deterministic, cacheable)')
  assert.notEqual(baseA1, unsetOmitted, 'a set base must differ from unset')
  assert.notEqual(baseA1, baseB, 'two different bases must produce different keys — the VALUE is hashed, not just whether a base was set')
})

test('(q2b) buildOverlayCacheKey: SAMPLE_CACHE_VERSION is part of the key', () => {
  // PV50: a frame-key miss re-composites through the per-overlay cache, so a
  // bump that reached only buildFrameCacheKey re-served pre-fix overlay PNGs.
  const componentPath = fileURLToPath(import.meta.url)
  const args = [componentPath, {}, 0, 1080, 1920, [], false, 30, 30]
  // 12: a 3D canvas drawn for the sampled frame, or the sample fails; 13: a sampled frame draws
  // the captions (§59). A floor, not a pin: a revert fails here, a later bump does not.
  assert.ok(Number.isInteger(SAMPLE_CACHE_VERSION) && SAMPLE_CACHE_VERSION >= 13, `SAMPLE_CACHE_VERSION ${SAMPLE_CACHE_VERSION}`)
  assert.equal(buildOverlayCacheKey(...args, '', SAMPLE_CACHE_VERSION), buildOverlayCacheKey(...args))
  assert.notEqual(buildOverlayCacheKey(...args, '', SAMPLE_CACHE_VERSION - 1), buildOverlayCacheKey(...args))
  assert.notEqual(buildOverlayCacheKey(...args, '/Users/x/fonts/a', SAMPLE_CACHE_VERSION - 1),
                  buildOverlayCacheKey(...args, '/Users/x/fonts/a'))
})

test('(q2c) buildOverlayCacheKey: the rate is part of the key', () => {
  // The overlay draws (frame, fps): the same frame number and length at another rate is another picture, and a
  // project whose fps changed re-composites through this key once its frame key misses.
  const componentPath = fileURLToPath(import.meta.url)
  const at = (fps) => buildOverlayCacheKey(componentPath, {}, 12, 1080, 1920, [], false, 60, fps)
  assert.notEqual(at(24), at(30))
  assert.notEqual(at(30), at(60))
  assert.notEqual(at(29.97), at(30))
  assert.equal(at(30), at(30))
  assert.equal(at(30), at(30.0), 'a rate is its number')
  const args = [componentPath, {}, 12, 1080, 1920, [], false, 60]
  assert.equal(buildOverlayCacheKey(...args, 24), buildOverlayCacheKey(...args, 24, ''), 'the rate is never taken as the fonts base')
})

// ---------------------------------------------------------------------------
// (q3) buildFrameCacheKey: overlay item source mtimes are part of the key
//
// T6, 2026-09-27 motion-film-craft plan. Before this, buildFrameCacheKey
// hashed only project.json's own mtime (or, with no projectPath, its JSON) —
// nothing about the overlay JSX files a project's `type: "overlay"` items
// point at. sampleFrame checks this key BEFORE it ever reaches the per-overlay
// sampleOverlay calls, so re-sampling the same timestamp after editing an
// overlay (without touching project.json) returned the stale cached PNG for
// up to CACHE_TTL_MS (24h) — which breaks visual verification and lets a
// stale frame fool sample_diff's pop scan. See overlaySourceCacheComponent's
// doc comment in sample-frame.js.
// ---------------------------------------------------------------------------
test('(q3) buildFrameCacheKey: editing a referenced overlay file busts the key, an unedited one reuses it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-q3-'))
  try {
    const overlayPath = join(dir, 'overlay.jsx')
    writeFileSync(overlayPath, 'export default function O() { return null }')

    const project = {
      settings: { colorSpace: 'sdr_bt709' },
      tracks: [[{ id: 'ov', type: 'overlay', src: overlayPath, start: 0, end: 1 }]],
    }

    const before = buildFrameCacheKey(null, project, 1.5)

    // Calling again with nothing changed must reproduce the same key — the
    // "unchanged project reuses the cache" half of the fix. A cache is only
    // useful if the common case (nothing edited) still hits it.
    assert.equal(buildFrameCacheKey(null, project, 1.5), before,
      'an unchanged project must keep producing the same key so a real cache hit still works')

    // "Editing" the overlay: bump its mtime forward, same effect as saving a
    // file — content doesn't matter to the key, only mtimeMs does.
    const future = new Date(statSync(overlayPath).mtimeMs + 10_000)
    utimesSync(overlayPath, future, future)

    const after = buildFrameCacheKey(null, project, 1.5)
    assert.notEqual(after, before,
      'editing the overlay JSX referenced by the project must bust the frame cache key, '
      + 'or a re-sample after the edit serves the stale PNG for up to 24h (CACHE_TTL_MS)')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('(q3) buildFrameCacheKey: editing a file the project does NOT reference as an overlay does not bust the key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-q3b-'))
  try {
    const overlayPath = join(dir, 'overlay.jsx')
    const unusedPath = join(dir, 'unused.jsx') // exists on disk; no item points at it
    writeFileSync(overlayPath, 'export default function O() { return null }')
    writeFileSync(unusedPath, 'export default function U() { return null }')

    const project = {
      settings: { colorSpace: 'sdr_bt709' },
      tracks: [[{ id: 'ov', type: 'overlay', src: overlayPath, start: 0, end: 1 }]],
    }

    const before = buildFrameCacheKey(null, project, 1.5)

    const future = new Date(statSync(unusedPath).mtimeMs + 10_000)
    utimesSync(unusedPath, future, future)

    assert.equal(buildFrameCacheKey(null, project, 1.5), before,
      'touching a file the project does not reference as an overlay src must not bust the cache key — '
      + 'only the sources the sampled frame actually depends on should invalidate it')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('(q3) buildFrameCacheKey: relative overlay src resolves against dirname(projectPath), like resolveProjectPaths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-q3c-'))
  try {
    const projectPath = join(dir, 'project.json')
    const overlayPath = join(dir, 'overlay.jsx')
    writeFileSync(overlayPath, 'export default function O() { return null }')

    const project = {
      settings: { colorSpace: 'sdr_bt709' },
      // Relative src, as a real project.json stores it on disk.
      tracks: [[{ id: 'ov', type: 'overlay', src: 'overlay.jsx', start: 0, end: 1 }]],
    }
    writeFileSync(projectPath, JSON.stringify(project))

    const before = buildFrameCacheKey(projectPath, project, 1.5)

    const future = new Date(statSync(overlayPath).mtimeMs + 10_000)
    utimesSync(overlayPath, future, future)

    assert.notEqual(buildFrameCacheKey(projectPath, project, 1.5), before,
      'a relative overlay src must resolve against dirname(projectPath) — the same directory '
      + 'resolveProjectPaths rebases it against — or an edit to it is invisible to the key')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('(q3) buildFrameCacheKey: object-shape tracks see overlay edits too, not just the legacy array shape', () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-q3d-'))
  try {
    const overlayPath = join(dir, 'overlay.jsx')
    writeFileSync(overlayPath, 'export default function O() { return null }')

    const objectShapeProject = {
      settings: { colorSpace: 'sdr_bt709' },
      tracks: [{ id: 'trk-0', items: [{ id: 'ov', type: 'overlay', src: overlayPath, start: 0, end: 1 }] }],
    }

    const before = buildFrameCacheKey(null, objectShapeProject, 1.5)
    const future = new Date(statSync(overlayPath).mtimeMs + 10_000)
    utimesSync(overlayPath, future, future)

    assert.notEqual(buildFrameCacheKey(null, objectShapeProject, 1.5), before,
      'trackItems() is shape-tolerant, so object-shape tracks must see the overlay edit exactly '
      + 'like the legacy array shape does')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (r) The curve actually reaches ffmpeg
// ---------------------------------------------------------------------------
test('(r) sampleFrame: --sdr-curve changes the graded pixels', { timeout: 120_000 }, async (t) => {
  if (!hasZscale() || !hasLut3d()) {
    t.skip('ffmpeg lacks zscale and/or lut3d — skipping the curve grade test')
    return
  }
  // (q) proves the two curves get separate cache entries; this proves the curve
  // is threaded all the way into the filter chain rather than being accepted
  // and dropped. Needs a color the two cubes treat differently — vivid1-neutral
  // is vivid1 minus the Helmholtz-Kohlrausch pop/skin terms, so a warm
  // skin-adjacent tone separates them where a saturated primary does not (both
  // clamp those to the same gamut edge).
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-r-'))
  try {
    const fixture = makeSyntheticFixture(dir, {
      colorSpace: 'hdr_hlg',
      colors: ['0xc0a080', '0xc0a080'],
    })
    if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }

    const defaultPath = join(dir, 'curve-default.png')
    const neutralPath = join(dir, 'curve-neutral.png')
    await sampleFrame({ projectJson: fixture.project, atSeconds: 1.5, outPath: defaultPath })
    await sampleFrame({
      projectJson: fixture.project, atSeconds: 1.5, outPath: neutralPath,
      sdrCurve: 'vivid1-neutral',
    })

    const a = readPixelRgba(defaultPath, 240, 427)
    const b = readPixelRgba(neutralPath, 240, 427)
    assert.notDeepEqual(
      a, b,
      `both curves produced rgb(${a.r}, ${a.g}, ${a.b}) — sdrCurve is not reaching the LUT `
      + '(or the two cubes stopped differing on this tone, in which case pick another)',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (k) sampleFrame on a 2160×3840 project produces exactly 2160×3840 output
// ---------------------------------------------------------------------------
test('(k) sampleFrame: 4K project output is 2160×3840', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-k-'))
  try {
    // The output canvas size comes straight from settings.resolution — it does
    // not depend on the source media's own resolution (ffmpeg's scale filter
    // fits whatever it's given), so the tiny 64×64 synthetic sources are enough
    // to exercise the real 4K canvas math end to end.
    const fixture = makeSyntheticFixture(dir, { resolution: [2160, 3840] })
    if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }

    const outPath = join(dir, 'frame-4k.png')
    const result = await sampleFrame({
      projectJson: fixture.project,
      atSeconds: 1.5,
      outPath,
    })

    const dims = pngDimensions(result.pngPath)
    assert.ok(dims, 'should be readable PNG')
    assert.equal(dims.w, 2160, `width should be 2160, got ${dims.w}`)
    assert.equal(dims.h, 3840, `height should be 3840, got ${dims.h}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (l) sampleFrame on a project with no overlays still produces a video+image composite
// ---------------------------------------------------------------------------
test('(l) sampleFrame: project with no overlays active at timestamp still produces frame', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-l-'))
  try {
    const fixture = makeSyntheticFixture(dir)
    if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }

    // At t=2.0, no overlays are active (ov-intro ends at 1.0)
    const outPath = join(dir, 'video-only.png')
    const result = await sampleFrame({
      projectJson: fixture.project,
      atSeconds: 2.0,
      outPath,
    })

    assert.ok(existsSync(result.pngPath))

    // A solid-color synthetic frame compresses far below the old fixture-derived
    // "non-trivial size" threshold (a real, detailed video frame doesn't
    // compress nearly as well as a flat color does), so pin actual content
    // instead: center pixel should be red-ish (clip-0), not black/empty.
    const dims = pngDimensions(result.pngPath)
    assert.ok(dims, 'should be readable PNG')
    const centerPx = readPixelRgba(result.pngPath, dims.w >> 1, dims.h >> 1)
    assert.ok(
      centerPx.r > 150 && centerPx.g < 100 && centerPx.b < 100,
      `center pixel should be red-ish (clip-0), got R=${centerPx.r} G=${centerPx.g} B=${centerPx.b}`
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (m) sampleFrame on a project with image items only produces an image composite
// ---------------------------------------------------------------------------
test('(m) sampleFrame: image-only project produces a frame (no video crash)', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-m-'))
  try {
    // Create a test PNG for the image item
    const imgPath = join(dir, 'solid.png')
    const r = spawnSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=blue:size=1080x1920:rate=1',
      '-frames:v', '1', '-update', '1', imgPath,
    ], { encoding: 'utf8', timeout: 15_000 })
    if (r.status !== 0) { t.skip('ffmpeg solid image creation failed'); return }

    const imageOnlyProject = {
      version: '0.2',
      status: 'final',
      name: 'image-only-test',
      settings: { resolution: [1080, 1920], fps: 30, colorSpace: 'sdr_bt709' },
      tracks: [
        [
          {
            id: 'img-0', type: 'image', src: imgPath,
            start: 0, end: 5, offsetX: 0, offsetY: 0, scale: 1, opacity: 1,
          },
        ],
      ],
      audio: { tracks: [] },
    }

    const outPath = join(dir, 'frame.png')
    const result = await sampleFrame({
      projectJson: imageOnlyProject,
      atSeconds: 1.0,
      outPath,
    })

    assert.ok(existsSync(result.pngPath))
    const dims = pngDimensions(result.pngPath)
    assert.ok(dims, 'should be readable PNG')
    // Blue solid fills canvas — center pixel should be blue-ish
    const center = readPixelRgba(result.pngPath, 540, 960)
    // Blue: R < 50, G < 50, B > 100
    assert.ok(center.b > 80, `center pixel should be blue-ish, got R=${center.r} G=${center.g} B=${center.b}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (pv55) sampleFrame crops a still by its sampled sourceCrop
// ---------------------------------------------------------------------------
// Source 640x360: four 160px stripes, red | lime | blue | white. Built with the
// code under test's own ffmpeg (PV52: fail, do not skip, when it is missing).
function pv55Stripes(dir) {
  if (spawnSync(FFMPEG, ['-version']).status !== 0) {
    if (process.env.MONTAJ_TEST_ALLOW_MISSING_CAPS === '1') return null
    assert.fail(`${FFMPEG} is not runnable; set MONTAJ_TEST_ALLOW_MISSING_CAPS=1 to skip`)
  }
  const out = join(dir, 'stripes.png')
  const r = spawnSync(FFMPEG, ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=red:size=160x360', '-f', 'lavfi', '-i', 'color=lime:size=160x360',
    '-f', 'lavfi', '-i', 'color=blue:size=160x360', '-f', 'lavfi', '-i', 'color=white:size=160x360',
    '-filter_complex', '[0:v][1:v][2:v][3:v]hstack=inputs=4,format=rgba[out]',
    '-map', '[out]', '-frames:v', '1', out], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stderr)
  return out
}

function pv55Project(src, extra) {
  return {
    version: '0.2', status: 'final', name: 'pv55-crop',
    settings: { resolution: [180, 320], fps: 30, colorSpace: 'sdr_bt709' },
    tracks: [[{ id: 'img-0', type: 'image', src, start: 0, end: 2, scale: 1, offsetX: 0, offsetY: 0, opacity: 1, ...extra }]],
    audio: { tracks: [] },
  }
}

test('(pv55-a) sampleFrame: a still sourceCrop shows the cropped region', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-pv55a-'))
  try {
    const src = pv55Stripes(dir)
    if (!src) return
    const outPath = join(dir, 'frame.png')
    const result = await sampleFrame({
      projectJson: pv55Project(src, { sourceCrop: { x: 0.5, y: 0, w: 0.5, h: 1 } }),
      atSeconds: 1, outPath,
    })
    const dims = pngDimensions(result.pngPath)
    const px = readPixelRgba(result.pngPath, dims.w >> 2, dims.h >> 1)
    assert.ok(px.b > 150 && px.r < 100 && px.g < 100, `left-quarter pixel should be blue, got R=${px.r} G=${px.g} B=${px.b}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('(pv55-b) sampleFrame: a keyframed crop is sampled at the requested time', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-pv55b-'))
  try {
    const src = pv55Stripes(dir)
    if (!src) return
    const lin = (prop, a, b) => ({ prop, points: [{ t: 0, value: a }, { t: 0.5, value: b }] })
    const keyframes = [lin('cropX', 0, 0.68359375), lin('cropY', 0, 0), lin('cropW', 0.31640625, 0.31640625), lin('cropH', 1, 1)]
    const at = async (s) => {
      const result = await sampleFrame({
        projectJson: pv55Project(src, { keyframes }), atSeconds: s, outPath: join(dir, `frame-${s}.png`),
      })
      const dims = pngDimensions(result.pngPath)
      return readPixelRgba(result.pngPath, dims.w >> 1, dims.h >> 1)
    }
    const p0 = await at(0)
    assert.ok(p0.r > 200 && p0.g < 80 && p0.b < 80, `t=0 centre should be red, got R=${p0.r} G=${p0.g} B=${p0.b}`)
    const p1 = await at(1)
    assert.ok(p1.r > 200 && p1.g > 200 && p1.b > 200, `t=1 centre should be white, got R=${p1.r} G=${p1.g} B=${p1.b}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (n) sampleFrame at timestamp on empty timeline gap produces all-black frame
// ---------------------------------------------------------------------------
test('(n) sampleFrame: empty timeline gap produces all-black frame', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-n-'))
  try {
    // Project with a clip from 0–3 and another from 6–10, gap at t=4.5
    const emptyGapProject = {
      version: '0.2',
      status: 'final',
      name: 'gap-test',
      settings: { resolution: [1080, 1920], fps: 30, colorSpace: 'sdr_bt709' },
      tracks: [
        [
          {
            id: 'clip-a', type: 'video',
            src: '/nonexistent/clip-a.mp4',
            start: 0, end: 3, inPoint: 0,
          },
          {
            id: 'clip-b', type: 'video',
            src: '/nonexistent/clip-b.mp4',
            start: 6, end: 10, inPoint: 0,
          },
        ],
      ],
      audio: { tracks: [] },
    }

    const outPath = join(dir, 'gap-frame.png')
    const result = await sampleFrame({
      projectJson: emptyGapProject,
      atSeconds: 4.5,
      outPath,
    })

    assert.ok(existsSync(result.pngPath), 'PNG should exist for empty gap')
    const dims = pngDimensions(result.pngPath)
    assert.ok(dims, 'should be readable PNG')

    // Frame should be black (no items active)
    const center = readPixelRgba(result.pngPath, 540, 960)
    assert.ok(
      center.r < 20 && center.g < 20 && center.b < 20,
      `empty gap frame should be black, got R=${center.r} G=${center.g} B=${center.b}`
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (o) sampleFrame at clip boundary picks the LATER clip (start <= t < end tiebreak)
// ---------------------------------------------------------------------------
test('(o) sampleFrame: clip boundary tiebreak picks later clip', { timeout: 60_000 }, async (t) => {
  // --- Part 1: structural, no media — pin the resolver's OWN tiebreak decision ---
  //
  // sample-frame.js's item-selection loop now delegates directly to
  // resolveAt(project, atSeconds, {variant:'render'}) (see sample-frame.js, T9),
  // whose containsTime predicate is `start <= t < end`. Asserting that decision
  // here, on a project shaped like the shared timeline-core corpus (nonexistent
  // `/corpus/...` srcs, matching fixtures/README.md's convention — no real media
  // needed to check WHICH item gets selected), pins the exact rule sample-frame
  // depends on: deterministic, sub-millisecond, and immune to ffmpeg/puppeteer
  // flakiness. This is the "encode as a corpus golden" the tiebreak needed —
  // this file can't add to the actual timeline-core/fixtures/ corpus (out of
  // T9's writable scope), so the pin lives here instead, in the same shape.
  const boundaryProject = {
    version: '0.2',
    status: 'final',
    name: 'boundary-tiebreak-corpus',
    settings: { resolution: [480, 854], fps: 30, colorSpace: 'sdr_bt709' },
    tracks: [
      [
        { id: 'clip-0', type: 'video', src: '/corpus/clip-0.mp4', start: 0, end: 3, inPoint: 0 },
        { id: 'clip-1', type: 'video', src: '/corpus/clip-1.mp4', start: 3, end: 6, inPoint: 0 },
      ],
    ],
    audio: { tracks: [] },
  }
  const tracks0 = boundaryProject.tracks[0]
  const clipBoundary = tracks0[0].end // 3

  assert.equal(
    clipBoundary,
    tracks0[1].start,
    'test setup: clip-0.end should equal clip-1.start at the boundary'
  )

  // clip-0: start=0 end=3 → 0 <= 3 < 3 is FALSE (not < end) → inactive
  // clip-1: start=3 end=6 → 3 <= 3 < 6 is TRUE → active
  const atScene = resolveAt(boundaryProject, clipBoundary, { variant: 'render' })
  assert.equal(atScene.items.length, 1, 'exactly one item active at the boundary')
  assert.equal(atScene.items[0].item.id, 'clip-1', 'later clip wins the boundary tie')

  const beforeScene = resolveAt(boundaryProject, clipBoundary - 0.001, { variant: 'render' })
  assert.equal(beforeScene.items[0].item.id, 'clip-0', 'earlier clip active just before the boundary')

  // --- Part 2: full pipeline, real media — the same rule end to end through sampleFrame ---
  //
  // Complements Part 1 with a genuine pixel check: red is clip-0, blue is
  // clip-1, so a wrong tiebreak (picking clip-0 at t=3) is visible as the wrong
  // color, not just inferred from file size like this test used to do.
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-o-'))
  try {
    const fixture = makeSyntheticFixture(dir)
    if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }

    const clipBoundarySecs = fixture.project.tracks[0][0].end // 3
    const outAtBoundary = join(dir, 'boundary.png')
    const outAfterBoundary = join(dir, 'after.png')

    await sampleFrame({ projectJson: fixture.project, atSeconds: clipBoundarySecs, outPath: outAtBoundary })
    await sampleFrame({ projectJson: fixture.project, atSeconds: clipBoundarySecs + 0.5, outPath: outAfterBoundary })

    assert.ok(existsSync(outAtBoundary))
    assert.ok(existsSync(outAfterBoundary))

    const d1 = pngDimensions(outAtBoundary)
    const d2 = pngDimensions(outAfterBoundary)
    assert.ok(d1 && d2)
    assert.equal(d1.w, d2.w)
    assert.equal(d1.h, d2.h)

    // Both frames should be blue-ish (clip-1) — the earlier-clip red must NOT show.
    const p1 = readPixelRgba(outAtBoundary, d1.w >> 1, d1.h >> 1)
    const p2 = readPixelRgba(outAfterBoundary, d2.w >> 1, d2.h >> 1)
    assert.ok(p1.b > 150 && p1.r < 100, `boundary frame should be blue-ish (clip-1), got R=${p1.r} G=${p1.g} B=${p1.b}`)
    assert.ok(p2.b > 150 && p2.r < 100, `post-boundary frame should be blue-ish (clip-1), got R=${p2.r} G=${p2.g} B=${p2.b}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (u)-(v) — sample-frame needs NO keyframe bake (SP9b T2.5)
//
// The production renderer bakes a keyframed overlay's transform into its capture
// per frame, because the ffmpeg filter graph places an overlay once per segment
// and cannot animate within one. sample-frame has the opposite problem: it makes
// exactly ONE frame, and one frame needs exactly one geometry.
//
// It already has it. The descriptor sample-frame hands to buildOverlayFilterParts
// is a flat list of scalars read off `ri.geometry`, which is
// `geometryAt(item, kind, ri.seek)` — the item's geometry AT the sampled instant.
// Carrying no `keyframes` key, that descriptor takes buildOverlayFilterParts'
// ORDINARY path and gets positioned statically at exactly those values, which is
// the correct answer. So: no bake, and the Export dialog's preview frame already
// matches the real render at that timestamp.
//
// What would break it is a leak. `sampleOverlay` bundles the overlay with NO
// geometry at all (an un-baked capture); if `keyframes` ever reached the
// descriptor — via a spread of the item, or of ri.geometry — the composite would
// flip to the baked branch (full-canvas, overlay=0:0) against an un-baked
// capture, and every overlay would silently lose its position in the preview.
// These two tests are cheap and pin exactly that.
// ---------------------------------------------------------------------------

test('(u) the sampled geometry positions the overlay statically, at the instant\'s values', () => {
  // An overlay that slides from offsetX 0 to 40 over its first 2s. Sampled at
  // t=1.0 (localT 1.0, halfway, linear) the resolver must hand back offsetX 20 —
  // and the filter graph must place the PNG THERE, not at the item's static 0
  // and not full-canvas.
  const project = {
    settings: { fps: 30, resolution: [1080, 1920] },
    tracks: [
      [],
      [{
        id: 'ov1', type: 'overlay', src: '/abs/ov.jsx', start: 0.5, end: 4,
        offsetX: 0, scale: 1,
        keyframes: [{ prop: 'offsetX', points: [{ t: 0, value: 0 }, { t: 2, value: 40 }] }],
      }],
    ],
  }
  const scene = resolveAt(project, 1.5, { variant: 'render' })
  const ri = scene.items.find(i => i.kind === 'overlay')
  assert.ok(ri, 'the overlay must be active at t=1.5')
  assert.equal(ri.seek, 1.0, 'seek is item-relative: 1.5 - 0.5')
  assert.equal(ri.geometry.offsetX, 20, 'halfway along a linear 0→40 track')

  // Rebuilt exactly as sample-frame.js builds it — a flat list of sampled
  // scalars, no `keyframes` key, no spread.
  const ov = {
    webmPath: '/tmp/ov.png',
    startSeconds: 0.5,
    offsetX: ri.geometry.offsetX,
    offsetY: ri.geometry.offsetY,
    scale: ri.geometry.scale,
    rotation: ri.geometry.rotation,
    opaque: false,
  }
  const s = buildOverlayFilterParts(ov, 1080, 1920, 1, '[base]', 0, 2, {
    inputFormatFlag: 'rgba', compositeFormatFlag: 'auto', loopedInput: true,
  }).filterParts.join('\n')

  // 20% of 1080 = 216. Static placement at the SAMPLED offset is the whole point.
  assert.match(s, /overlay=x=216:y=0:/,
    'a still frame must be composited at the geometry of its own instant')
  assert.doesNotMatch(s, /overlay=x=0:y=0:/, 'not full-canvas — nothing was baked into this PNG')
})

test('(v) sample-frame\'s overlay descriptor never carries `keyframes`', () => {
  // A source-level guard, because the invariant IS about the shape of an object
  // literal: the moment someone "simplifies" it to `...ov` or `...ri.geometry`,
  // a keyframed overlay silently flips onto the baked composite branch while its
  // capture stays un-baked. No behavioural test upstream of the PNG would catch
  // that; this one costs nothing.
  const src = readFileSync(join(__dirname, '..', 'sample-frame.js'), 'utf8')
  // Comments stripped first: the guard is about what the literal DOES, and the
  // comment sitting on it necessarily names the very things forbidden below.
  const descriptor = src
    .slice(
      src.indexOf('// Shape expected by buildOverlayFilterParts'),
      src.indexOf('}, OVERLAY_CONCURRENCY)'),
    )
    .replace(/^\s*\/\/.*$/gm, '')
  assert.ok(descriptor.includes('webmPath'), 'the overlay descriptor literal must still be findable')
  assert.doesNotMatch(descriptor, /^\s*keyframes\s*:/m,
    'sample-frame renders ONE frame at an already-sampled geometry — it must never '
    + 'claim to be baked')
  assert.doesNotMatch(descriptor, /\.\.\.ri\.geometry|\.\.\.ov\b|\.\.\.ri\.item/,
    'spreading would leak keyframes (and anything else added to the item later) '
    + 'onto the descriptor')
})

// ---------------------------------------------------------------------------
// (w)-(x) T12: the still-frame sampler honours clip crossfades
// ---------------------------------------------------------------------------
test('(w) a still frame inside a clip transition composites both sides at their blend alphas',
  { timeout: 60_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-w-'))
    try {
      const fixture = makeOverlappingClipsFixture(dir)
      if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }

      const outPath = join(dir, 'frame.png')
      // 3.5s is the midpoint of the pair's [3,4) overlap — p=0.5, so the
      // finished picture must be a 50/50 mix of the two clips.
      await sampleFrame({ projectJson: fixture.project, atSeconds: 3.5, outPath })

      const dims = pngDimensions(outPath)
      assert.ok(dims, 'should be readable PNG')
      const { r, g, b, a } = readPixelRgba(outPath, dims.w >> 1, dims.h >> 1)

      // What the EXPORT produces for this fixture at this instant, and therefore
      // the only correct answer here: encode-segment.js composites solid red
      // over black down one branch and solid blue over black down the other,
      // then lerps them with `A+(B-A)*0.5` — (128, 0, 128).
      //
      // sample-frame is a SEQUENTIAL source-over compositor, so it reaches the
      // same pixel a different way: red painted at factor 1, then blue painted
      // at alpha p=0.5 over it — `0.5*blue + 0.5*red`. Hence BOTH channels at
      // ~128, and hence the outgoing side is NOT scaled by `1-p`.
      //
      // The old expectation here was r ≈ 64 (255*0.5*0.5), and it was WRONG: it
      // pinned the symmetric `1-p`/`p` factors, which in a sequential stack give
      // `p*to + (1-p)^2*from + p(1-p)*bg` — the outgoing clip at quarter weight
      // with black leaking through. It passed only because it was written
      // against the same mistaken model as the code. Do not widen these bands
      // back down toward 64.
      assert.ok(r > 105 && r < 150,
        `expected clip-a at half weight (~128), got r=${r}`)
      assert.ok(b > 105 && b < 150,
        `expected clip-b at half weight (~128), got b=${b}`)
      assert.equal(g, 0, 'neither source color has a green component')
      assert.equal(a, 255, 'the still frame itself carries no alpha channel')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

test('(x) a still frame outside a transition reads the STATIC opacity, unchanged',
  { timeout: 120_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-x-'))
    try {
      const fixture = makeSyntheticFixture(dir)
      if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }

      // clip-0 [0,3) and clip-1 [3,6) are butt-joined, not overlapping —
      // `transitionPairs`' own `start >= end` guard treats that as no
      // transition at all, so clip-0's `crossfade` is null the whole way
      // through. Give it a static opacity and sample well inside its span:
      // the SP9d rule (a clip's opacity CURVE is unreachable by ffmpeg) still
      // applies, and T12's transition factor must default to 1 with no
      // crossfade in play, so this must read exactly as it always has.
      fixture.project.tracks[0][0].opacity = 0.4

      const outPath = join(dir, 'frame.png')
      await sampleFrame({ projectJson: fixture.project, atSeconds: 1.5, outPath })

      const dims = pngDimensions(outPath)
      assert.ok(dims, 'should be readable PNG')
      const { r, g, b } = readPixelRgba(outPath, dims.w >> 1, dims.h >> 1)

      // Solid red at opacity 0.4 over an opaque black canvas: r ≈ 255*0.4 ≈ 102.
      assert.ok(r > 85 && r < 120,
        `expected static opacity 0.4 red over black (~102), got r=${r}`)
      assert.equal(g, 0)
      assert.equal(b, 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

test('(y) a still frame inside an IMAGE clip transition blends, exactly like a video pair',
  { timeout: 60_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-y-'))
    try {
      const fixture = makeOverlappingImagesFixture(dir)
      if (!fixture) { t.skip('ffmpeg synthetic image generation failed'); return }

      const outPath = join(dir, 'frame.png')
      // Same instant and same pair geometry as (w), so the two tests are
      // directly comparable: 3.5s is the midpoint of the [3,4) overlap, p=0.5.
      await sampleFrame({ projectJson: fixture.project, atSeconds: 3.5, outPath })

      const dims = pngDimensions(outPath)
      assert.ok(dims, 'should be readable PNG')
      const { r, g, b, a } = readPixelRgba(outPath, dims.w >> 1, dims.h >> 1)

      // IDENTICAL expectation to (w), and that is the whole point: the still's
      // opacity rule is computed once for every clip kind, so an image pair and
      // a video pair at the same p must land on the same pixel. Red painted at
      // factor 1, then blue painted at alpha p=0.5 over it — `0.5*blue +
      // 0.5*red` — which is what `encode-segment.js` produces for an image pair
      // too (it splits the canvas before its `isImageItem` branch).
      //
      // Before the shared rule existed this branch hard-coded a static opacity
      // and ignored `crossfade` entirely, so this read plain blue (0, 0, 255):
      // img-b at opacity 1, fully covering img-a, while the export dissolved.
      assert.ok(r > 105 && r < 150,
        `expected img-a at half weight (~128), got r=${r}`)
      assert.ok(b > 105 && b < 150,
        `expected img-b at half weight (~128), got b=${b}`)
      assert.equal(g, 0, 'neither source color has a green component')
      assert.equal(a, 255, 'the still frame itself carries no alpha channel')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

// ---------------------------------------------------------------------------
// (z) --clamp-to-end: a time past the project's end samples the last frame
// ---------------------------------------------------------------------------
test('(z1) clampAtToEnd: half-open last frame, floored at 0, untouched before the end', () => {
  assert.deepEqual(clampAtToEnd(10, 6, 30), { clamped: true, requested: 10, at: 6 - 1 / 30, end: 6 })
  assert.equal(clampAtToEnd(6, 6, 30).clamped, true, 'the end itself is not visible (half-open)')
  assert.deepEqual(clampAtToEnd(5.99, 6, 30), { clamped: false, requested: 5.99, at: 5.99, end: 6 })
  assert.equal(clampAtToEnd(1, 0.01, 30).at, 0, 'floored at 0 when the project is under one frame')
  assert.equal(clampAtToEnd(9, 0, 30).clamped, false, 'an empty project is left to the caller')
})

test('(z2) sampleFrame clampToEnd: past the end renders the last frame and writes the sidecar',
  { timeout: 120_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-z2-'))
    try {
      const fixture = makeSyntheticFixture(dir)
      if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }
      const outPath = join(dir, 'frame.png')

      // Without the flag: the error is unchanged and no sidecar appears.
      await assert.rejects(
        sampleFrame({ projectJson: fixture.project, atSeconds: 50, outPath }),
        /Requested timestamp 50 is past project end 6/,
      )
      assert.equal(existsSync(`${outPath}.clamped.json`), false)

      // A stale sidecar is removed by an unclamped render.
      writeFileSync(`${outPath}.clamped.json`, '{"stale":true}')
      await sampleFrame({ projectJson: fixture.project, atSeconds: 1.5, outPath })
      assert.equal(existsSync(`${outPath}.clamped.json`), false, 'stale sidecar deleted')

      // With the flag: the last frame (clip-1, blue) and the sidecar.
      await sampleFrame({ projectJson: fixture.project, atSeconds: 50, outPath, clampToEnd: true })
      const side = JSON.parse(readFileSync(`${outPath}.clamped.json`, 'utf8'))
      assert.equal(side.requested, 50)
      assert.equal(side.end, 6)
      assert.ok(Math.abs(side.at - (6 - 1 / 30)) < 1e-9)
      const dims = pngDimensions(outPath)
      const px = readPixelRgba(outPath, dims.w >> 1, dims.h >> 1)
      assert.ok(px.b > 150 && px.r < 100, `last frame is clip-1 (blue), got R=${px.r} B=${px.b}`)

      // Inside the project the flag changes nothing and writes no sidecar.
      await sampleFrame({ projectJson: fixture.project, atSeconds: 1.5, outPath, clampToEnd: true })
      assert.equal(existsSync(`${outPath}.clamped.json`), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

// ---------------------------------------------------------------------------
// noCaptions: the frame without the captions overlay (--no-captions)
// ---------------------------------------------------------------------------

test('buildFrameCacheKey: a frame without captions never shares an entry with a captioned one', () => {
  const project = { settings: { colorSpace: 'sdr_bt709' } }
  const captioned = buildFrameCacheKey(null, project, 1.5)
  const bare = buildFrameCacheKey(null, project, 1.5, null, false, SAMPLE_CACHE_VERSION, null, true)
  assert.notEqual(bare, captioned)
  assert.equal(buildFrameCacheKey(null, project, 1.5, null, false, SAMPLE_CACHE_VERSION, null, false), captioned,
    'the default key is unchanged, so captioned frames cached before stay valid')
})

test('sampleFrame noCaptions: the captions overlay is left out, and the cache does not hand it back', { timeout: 180_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-nc-'))
  try {
    const fixture = makeSyntheticFixture(dir)
    if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }
    const plain = { ...fixture.project, tracks: [fixture.project.tracks[0]] }
    const captioned = {
      ...plain,
      captions: { style: 'subtitle', segments: [{ id: 'c1', start: 1.0, end: 2.5, text: 'HELLO CAPTIONS', words: [] }] },
    }
    const withCaption = join(dir, 'with.png')
    const bare = join(dir, 'bare.png')
    const bareAgain = join(dir, 'bare-again.png')
    await sampleFrame({ projectJson: captioned, atSeconds: 1.5, outPath: withCaption })
    await sampleFrame({ projectJson: captioned, atSeconds: 1.5, outPath: bare, noCaptions: true })
    await sampleFrame({ projectJson: captioned, atSeconds: 1.5, outPath: bareAgain, noCaptions: true })
    assert.ok(statSync(bare).size < statSync(withCaption).size, 'the bare frame is the plain footage, smaller than the captioned one')
    assert.ok(readFileSync(bare).equals(readFileSync(bareAgain)))
    const plainOut = join(dir, 'plain.png')
    await sampleFrame({ projectJson: plain, atSeconds: 1.5, outPath: plainOut })
    assert.equal(statSync(bare).size, statSync(plainOut).size, 'noCaptions equals the project with no captions')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// (§59) a sampled frame draws the captions, as the export does
// ---------------------------------------------------------------------------

test('(§59) sampleFrame: the captions are drawn (the export\'s own caption overlay), and only where a segment is active', { timeout: 180_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-u-'))
  try {
    const fixture = makeSyntheticFixture(dir)
    if (!fixture) { t.skip('ffmpeg synthetic source generation failed'); return }
    // Footage only, so the caption is the one thing that can differ.
    const plain = { ...fixture.project, tracks: [fixture.project.tracks[0]] }
    const captioned = {
      ...plain,
      captions: {
        style: 'subtitle',
        segments: [{ id: 'c1', start: 1.0, end: 2.5, text: 'HELLO CAPTIONS', words: [] }],
      },
    }

    const withCaption = join(dir, 'with-caption.png')
    const withoutCaption = join(dir, 'without-caption.png')
    const outsideSegment = join(dir, 'outside-segment.png')
    await sampleFrame({ projectJson: captioned, atSeconds: 1.5, outPath: withCaption })
    await sampleFrame({ projectJson: plain, atSeconds: 1.5, outPath: withoutCaption })
    await sampleFrame({ projectJson: captioned, atSeconds: 0.5, outPath: outsideSegment })

    // The caption's text and its backing box add detail a flat frame does not
    // have (test (i)'s reasoning), so the captioned frame compresses larger.
    const sizeWith = statSync(withCaption).size
    const sizeWithout = statSync(withoutCaption).size
    assert.ok(sizeWith > sizeWithout, `captioned frame (${sizeWith} bytes) should be larger than the plain one (${sizeWithout} bytes)`)
    // Before the segment starts nothing is drawn: the frame is (close to) the
    // plain one, not the captioned one.
    assert.ok(Math.abs(statSync(outsideSegment).size - sizeWithout) < sizeWith - sizeWithout,
      'a frame outside every segment should be (close to) the plain frame, not the captioned one')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// PL89f: a centred title written as a full-width box (left 0, width 1080, textAlign center) measures its element as
// the whole width, so every zone check called it inside the title-safe margin and look told the agent to narrow the
// four letters "UCLA". Each text also reports `glyphs`: its own text's extent, which the zone checks use.
// ---------------------------------------------------------------------------
test('(pl89f) sampleOverlay --measure: a full-width centred title reports its glyphs apart from its box', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-glyphs-'))
  try {
    const jsxPath = join(dir, 'title.jsx')
    writeFileSync(jsxPath, "export default function T() { return <div style={{ position: 'absolute', left: 0, top: 300, width: 1080, " +
      "textAlign: 'center', fontSize: 96, fontFamily: 'monospace', color: 'white' }}>UCLA</div> }\n")
    const result = await sampleOverlay({ componentPath: jsxPath, frame: 0, fps: 30, width: 1080, height: 1920, outPath: join(dir, 'out.png'), measure: true })
    const t = result.measurements.texts.find((x) => x.text.includes('UCLA'))
    assert.ok(t, 'the title is measured')
    assert.equal(Math.round(t.bbox.w), 1080, 'the box is the element: the full width')
    assert.ok(t.glyphs && t.glyphs.w > 100 && t.glyphs.w < 400, `the glyphs are the four letters: ${JSON.stringify(t.glyphs)}`)
    assert.ok(Math.abs(t.glyphs.x + t.glyphs.w / 2 - 540) < 4, `centred: ${JSON.stringify(t.glyphs)}`)
    assert.ok(t.glyphs.y >= t.bbox.y - 1 && t.glyphs.h > 40, `on its line: ${JSON.stringify(t.glyphs)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// PL89g: look measured each overlay in its own process, with its own Chromium (9 overlays: 9 launches, 3 at a time).
// measureOverlays measures them all in one call over `lanes` browsers, each overlay on its own page; one that fails
// is answered on its own and the rest are measured.
// ---------------------------------------------------------------------------
test('(pl89g) measureOverlays: several overlays in one call share one browser, a broken one answers alone', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-batch-'))
  try {
    const jsx = (text, top) => "export default function T() { return <div style={{ position: 'absolute', left: 100, top: " + top +
      ", fontSize: 60, color: 'white' }}>" + text + "</div> }\n"
    writeFileSync(join(dir, 'a.jsx'), jsx('Alpha', 200))
    writeFileSync(join(dir, 'b.jsx'), 'export default function T() { return <div>{undefinedThing.x}</div> }\n')
    writeFileSync(join(dir, 'c.jsx'), jsx('Gamma', 900))
    const job = (name) => ({ componentPath: join(dir, `${name}.jsx`), frame: 0, fps: 30, width: 1080, height: 1920, outPath: join(dir, `${name}.png`) })
    const { results, browsers } = await measureOverlays([job('a'), job('b'), job('c')], { lanes: 1 })
    assert.equal(results.length, 3)
    assert.ok(results[0].measurements.texts.some((t) => t.text === 'Alpha'), JSON.stringify(results[0]))
    assert.ok(results[1].error, `the broken one says why: ${JSON.stringify(results[1])}`)
    assert.ok(results[2].measurements.texts.some((t) => t.text === 'Gamma' && Math.round(t.bbox.y) === 900), JSON.stringify(results[2]))
    assert.equal(browsers, 1, 'one browser for the three')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// caption_ink renders one overlay at many frames: measureOverlays with measure: false (--mode overlays) renders each
// job's PNG only, one browser per lane and one page per overlay kept open across its frames, each PNG its own frame.
test('measureOverlays with measure: false: many frames of one overlay in one browser, each its own frame', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-frames-'))
  try {
    // white from the top down to frame * 40 px: frame 10 paints rows 0..399, frame 30 rows 0..1199
    writeFileSync(join(dir, 'grow.jsx'), "export default function T() { return <div style={{ position: 'absolute', left: 0, top: 0, width: 1080, " +
      "height: frame * 40, background: 'white' }} /> }\n")
    writeFileSync(join(dir, 'bad.jsx'), 'export default function T() { return <div>{undefinedThing.x}</div> }\n')
    const job = (name, frame) => ({ componentPath: join(dir, `${name}.jsx`), frame, fps: 30, width: 1080, height: 1920, durationFrames: 60, outPath: join(dir, `${name}-${frame}.png`) })
    const { results, browsers } = await measureOverlays([job('grow', 10), job('grow', 30), job('bad', 0), job('grow', 50)], { lanes: 1, measure: false })
    assert.equal(results.length, 4)
    assert.equal(results[0].pngPath, join(dir, 'grow-10.png'))
    assert.ok(results[2].error, `the broken one says why: ${JSON.stringify(results[2])}`)
    assert.ok(results[3].pngPath && !results[3].measurements, JSON.stringify(results[3]))
    assert.equal(readPixelRgba(join(dir, 'grow-10.png'), 500, 800).a, 0, 'frame 10 has not reached row 800')
    assert.equal(readPixelRgba(join(dir, 'grow-30.png'), 500, 800).a, 255, 'frame 30 has')
    assert.equal(readPixelRgba(join(dir, 'grow-50.png'), 500, 1900).a, 255, 'frame 50 paints row 1900')
    assert.equal(browsers, 1, 'one browser for the four')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --serve: caption_ink asks for frames round after round; the browsers and the overlay's page stay open between rounds.
test('serveOverlayJobs: a line of jobs per round, answered in order, one browser for every round', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-serve-'))
  try {
    writeFileSync(join(dir, 'grow.jsx'), "export default function T() { return <div style={{ position: 'absolute', left: 0, top: 0, width: 1080, " +
      "height: frame * 40, background: 'white' }} /> }\n")
    const job = (frame) => ({ component: join(dir, 'grow.jsx'), frame, fps: 30, width: 1080, height: 1920, duration: 60, out: join(dir, `g-${frame}.png`) })
    const input = new PassThrough()
    const output = new PassThrough()
    const lines = []
    let pending = ''
    const got = (n) => new Promise((done) => {
      const check = () => { if (lines.length >= n) { output.off('data', on); done() } }
      const on = (chunk) => {
        pending += chunk
        const parts = pending.split('\n')
        pending = parts.pop()
        lines.push(...parts.filter(Boolean).map((l) => JSON.parse(l)))
        check()
      }
      output.on('data', on)
      check()
    })
    const served = serveOverlayJobs({ input, output, lanes: 3 })
    input.write(JSON.stringify([job(10)]) + '\n')
    await got(1)
    input.write('not json\n')
    input.write(JSON.stringify([job(30), job(50)]) + '\n')
    await got(3)
    input.end()
    await served
    assert.equal(lines[0].results[0].pngPath, join(dir, 'g-10.png'))
    assert.ok(lines[1].error, 'a line that is not a list says so')
    assert.deepEqual(lines[2].results.map((r) => r.pngPath), [join(dir, 'g-30.png'), join(dir, 'g-50.png')])
    assert.equal(readPixelRgba(join(dir, 'g-10.png'), 500, 800).a, 0)
    assert.equal(readPixelRgba(join(dir, 'g-30.png'), 500, 800).a, 255)
    assert.equal(lines[2].browsers, 1, 'the second round used the browser the first started')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// PL89g: look reads a text's fill against the picture behind it, so the measure gives each text its `color`, and
// `plate`: the colour of an opaque background behind it inside the overlay (it is read against that, not the picture).
test('(pl89g) sampleOverlay --measure: each text has its color, and its plate when it sits on one', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-sf-test-color-'))
  try {
    const jsxPath = join(dir, 'labels.jsx')
    writeFileSync(jsxPath, "export default function T() { return <div>" +
      "<div style={{ position: 'absolute', left: 100, top: 200, fontSize: 50, color: 'rgb(255, 255, 255)' }}>bare</div>" +
      "<div style={{ position: 'absolute', left: 100, top: 600, padding: 20, background: 'rgb(20, 20, 24)' }}>" +
      "<span style={{ fontSize: 50, color: 'rgb(250, 250, 250)' }}>plated</span></div></div> }\n")
    const result = await sampleOverlay({ componentPath: jsxPath, frame: 0, fps: 30, width: 1080, height: 1920, outPath: join(dir, 'out.png'), measure: true })
    const bare = result.measurements.texts.find((t) => t.text === 'bare')
    const plated = result.measurements.texts.find((t) => t.text === 'plated')
    assert.equal(bare.color, 'rgb(255, 255, 255)')
    assert.equal(bare.plate, null)
    assert.equal(plated.plate, 'rgb(20, 20, 24)')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
