// render/test/drawn-area.integration.test.mjs
//
// An overlay cut to where it is drawn on (drawn-area.js) gives the film it gives whole: framemd5 over the frames as they reach the
// encoder. First with pictures made here, through the engine's own two command lines: from PNG to the chunk's file, and from there
// onto a noisy clip. Then with the real Chrome: what a capture is said to be drawn on is what its finished file holds.
import { test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { FFMPEG, FFPROBE } from '../ffmpeg-bin.js'
import { bundleComponent, cleanupBundle } from '../bundle.js'
import { captionTemplatePath } from '../caption-spec.js'
import { drawnIn } from '../drawn-area.js'
import { encodeSegment } from '../encode-segment.js'
import { graphicsLutPath } from '../hdr-graphics.js'
import { chunkEncodeArgs, renderAllSegments } from '../renderer.js'
import { planSegments } from '../segment-plan.js'

const FONTS = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fonts')
// A canvas that is no multiple of 8, as 1080x1350 and 1366x768 are not.
const [W, H, FPS] = [350, 198, 30]
const SPACES = {
  sdr_bt709: { pix: 'yuv420p', tags: 'color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv', trc: 'bt709' },
  hdr_hlg: { pix: 'yuv420p10le', tags: 'color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv', trc: 'arib-std-b67' },
  hdr_pq: { pix: 'yuv420p10le', tags: 'color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv', trc: 'smpte2084' },
}

let base
const bundles = []
before(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'montaj-drawn-')))
  mkdirSync(join(base, 'ws', 'proj'), { recursive: true })
  process.env.MONTAJ_WORKSPACE_DIR = join(base, 'ws')
})
after(() => {
  for (const dir of bundles) cleanupBundle(dir)
  if (base) rmSync(base, { recursive: true, force: true })
})

function ff(args, input) {
  const r = spawnSync(FFMPEG, args, { input, maxBuffer: 1 << 28 })
  assert.equal(r.status, 0, String(r.stderr).slice(-2000))
  return r
}
const sums = (framemd5) => String(framemd5).split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').at(-1).trim())

/** One picture with these boxes on it, another colour at every pixel. A `soft` one fades out to an alpha of 1. */
function picture(boxes) {
  const px = Buffer.alloc(W * H * 4)
  for (const { x, y, w, h, a = 255, soft } of boxes) {
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      px.set([(i * 37) & 255, (j * 53) & 255, ((i + j) * 19) & 255, soft ? Math.min(a, 1 + 9 * Math.min(i, j, w - 1 - i, h - 1 - j)) : a], ((y + j) * W + x + i) * 4)
    }
  }
  return px
}
/** What is drawn in each of three frames, where that is, and the part of the picture that is laid on. */
const DRAWN = {
  // Its sides are where a cut without a margin would be.
  'a box, then nothing, then one faint pixel away from it': [
    [[{ x: 96, y: 48, w: 64, h: 32 }], [], [{ x: 255, y: 143, w: 1, h: 1, a: 1 }]], { x0: 96, y0: 48, x1: 256, y1: 144 }, 'crop=192:128:80:32'],
  'a bar from edge to edge, going down': [
    [120, 121, 122].map((y) => [{ x: 0, y, w: W, h: 31 }]), { x0: 0, y0: 120, x1: W, y1: 153 }, 'crop=350:80:0:96'],
  'one that comes in from the left, near the top': [
    [5, 25, 45].map((w) => [{ x: 0, y: 7, w, h: 40 }]), { x0: 0, y0: 7, x1: 45, y1: 47 }, 'crop=64:64:0:0'],
  'a shadow in the last corner': [
    [0, 1, 2].map((i) => [{ x: 301 + i, y: 150, w: 49 - i, h: 48, soft: true }]), { x0: 301, y0: 150, x1: W, y1: H }, 'crop=78:70:272:128'],
}

/** A clip with the capture `mkv` over it: its three frames as they reach the encoder, and the graph they came through. */
async function film(space, clip, mkv, ov) {
  const end = 3 / FPS
  const [segment] = planSegments(
    [{ id: 'v', type: 'video', src: clip, start: 0, end, inPoint: 0, outPoint: end, trackIdx: 0, layerTrack: 0, muted: true, colorTransfer: SPACES[space].trc, probedWidth: W, probedHeight: H }],
    [{ id: 'o', webmPath: mkv, startSeconds: 0, endSeconds: end, isCaption: false, opaque: false, layerTrack: 1, scale: 1, rotation: 0, offsetX: 0, offsetY: 0, opacity: 1, ...ov }], W, H, FPS)
  const { args } = await encodeSegment({ ...segment, colorSpace: space }, join(base, 'film.mp4'), { _dryRun: true })
  const [video, audio] = args.flatMap((a, i) => (a === '-map' ? [args[i + 1]] : []))
  const { stdout } = ff([...args.slice(0, args.indexOf('-map')), '-map', video, '-frames:v', '3', '-f', 'framemd5', '-', '-map', audio, '-f', 'null', '-'])
  return { graph: args[args.indexOf('-filter_complex') + 1], frames: sums(stdout) }
}

for (const [space, { pix, tags, trc }] of Object.entries(SPACES)) {
  test(`whole or cut, every frame before the encoder is the same: ${space}`, { timeout: 120_000 }, async () => {
    const clip = join(base, `${space}.mkv`), mkv = join(base, `${space}-overlay.mkv`)
    ff(['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=${FPS},noise=alls=20:allf=t,format=${pix},setparams=${tags}`, '-frames:v', '3', '-c:v', 'ffv1', clip])
    assert.equal(spawnSync(FFPROBE, ['-v', 'error', '-show_entries', 'stream=color_transfer', '-of', 'csv=p=0', clip], { encoding: 'utf8' }).stdout.trim(), trc)
    if (space !== 'sdr_bt709') graphicsLutPath(space) // a dry run does not write it
    for (const [what, [boxes, box, crop]] of Object.entries(DRAWN)) {
      const pngs = ff(['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-i', 'pipe:0', '-c:v', 'png', '-f', 'image2pipe', '-'], Buffer.concat(boxes.map(picture))).stdout
      const { stderr } = ff(chunkEncodeArgs({ fps: FPS, opaque: false, subframes: 1 }, mkv, { findDrawn: true }), pngs)
      const drawn = drawnIn(String(stderr), 3)
      assert.deepEqual(drawn, { width: W, height: H, ...box }, what)
      for (const place of [{}, { offsetX: -3.3, offsetY: 4.1, opacity: space === 'sdr_bt709' ? 0.6 : 1 }]) {
        const whole = await film(space, clip, mkv, place), cut = await film(space, clip, mkv, { ...place, drawn })
        assert.ok(cut.graph.includes(crop) && !whole.graph.includes('crop='), `${what}: ${cut.graph}`)
        assert.equal(whole.frames.length, 3)
        assert.deepEqual(cut.frames, whole.frames, `${what} ${JSON.stringify(place)}`)
      }
    }
  })
}

// ---------------------------------------------------------------------------
// Real Chrome
// ---------------------------------------------------------------------------

const WALKS = `export default function Walks() {
  return <div style={{ position: 'absolute', left: 30 + 9 * frame, top: 40 + 3 * frame, width: 41, height: 23, borderRadius: 7, background: '#e33', boxShadow: '0 3px 9px #0008', opacity: frame === 5 ? 0 : 1 }} />
}
`
const FLASHES = `export default function Flashes() {
  return frame === 7 ? <div style={{ position: 'absolute', left: -20, top: 150, width: 60, height: 20, background: '#fff' }} /> : null
}
`
async function segment(id, componentPath, { frames = 10, width = W, height = H, props = {}, ...rest } = {}) {
  const b = await bundleComponent({ componentPath, props, fps: FPS, durationFrames: frames, width, height, projectDir: join(base, 'ws', 'proj'), ...rest })
  bundles.push(b.workDir)
  return {
    id, componentPath, props, htmlPath: b.htmlPath, boundary: b.boundary, needsGoogleFonts: b.needsGoogleFonts, propsCache: new Map(), fps: FPS, width, height, captureScale: 1,
    frameCount: frames, startSeconds: 0, endSeconds: frames / FPS, outputPath: join(base, `${id}.mkv`), opaque: false,
  }
}
const overlay = (id, jsx) => { const at = join(base, 'ws', 'proj', `${id}.jsx`); writeFileSync(at, jsx); return segment(id, at) }

/** The box around every pixel of a finished capture that is not fully transparent, in any of its frames. */
function scan(mkv, width, height) {
  const alpha = ff(['-v', 'error', '-i', mkv, '-vf', 'alphaextract', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']).stdout
  const box = { width, height, x0: Infinity, y0: Infinity, x1: 0, y1: 0 }
  alpha.forEach((a, i) => {
    if (!a) return
    const x = i % width, y = Math.floor(i / width) % height
    Object.assign(box, { x0: Math.min(box.x0, x), y0: Math.min(box.y0, y), x1: Math.max(box.x1, x + 1), y1: Math.max(box.y1, y + 1) })
  })
  return box
}

for (const motionBlur of [1, 2]) {
  test(`a capture is drawn on where its file is, in any chunk and any frame${motionBlur > 1 ? ', after the motion blur' : ''}`, { timeout: 180_000 }, async () => {
    const got = await renderAllSegments([await overlay(`walks-${motionBlur}`, WALKS), await overlay(`flashes-${motionBlur}`, FLASHES)], { workers: 2, chunkSize: 4, motionBlur })
    for (const { id, webmPath, drawn } of got) assert.deepEqual(drawn, scan(webmPath, W, H), id)
    assert.deepEqual([got[1].drawn.x0, got[1].drawn.x1, got[1].drawn.y0, got[1].drawn.y1], [0, 40, 150, 170])
  })
}

test('captions captured many frames to a picture are drawn on in their rows', { timeout: 180_000 }, async () => {
  const words = ['the', 'garden', 'opens'].map((word, i) => ({ word, start: i * 0.2, end: i * 0.2 + 0.2 }))
  const props = { segments: [{ id: 'a', start: 0, end: 0.6, text: 'the garden opens', words }], fontFamily: '"Bebas Neue"', fontSize: 40 }
  const captions = await segment('captions', captionTemplatePath('word-by-word'), { frames: 18, width: 270, height: 480, props, googleFonts: ['Bebas+Neue'], fontsBaseDir: FONTS })
  const [{ webmPath, drawn }] = await renderAllSegments([{ ...captions, isCaption: true }], { workers: 1 })
  const box = scan(webmPath, 270, 480)
  assert.ok(box.x0 < box.x1 && drawn.x0 <= box.x0 && drawn.y0 <= box.y0 && drawn.x1 >= box.x1 && drawn.y1 >= box.y1, JSON.stringify({ box, drawn }))
  assert.ok(drawn.y1 - drawn.y0 < 240, `a strip: ${JSON.stringify(drawn)}`)
})

test('a caller that lays its captures on whole is told nothing', { timeout: 180_000 }, async () => {
  const [got] = await renderAllSegments([{ ...await overlay('whole', WALKS), findDrawn: false }], { workers: 1 })
  assert.equal('drawn' in got, false)
})

// Last: an ffmpeg that failed at it is not asked again for the rest of the process.
test('an ffmpeg that cannot say where a chunk is drawn on: the chunk is captured again, and the same', { timeout: 180_000 }, async (t) => {
  const walks = await overlay('walks-again', WALKS), { spawn } = childProcess, write = process.stderr.write
  let log = '', broken = (arg) => arg.replace('bbox=', 'bbox_is_not_there=')
  mock.method(childProcess, 'spawn', (cmd, args, ...rest) => spawn(cmd, cmd === FFMPEG ? args.map(broken) : args, ...rest))
  syncBuiltinESMExports()
  process.stderr.write = function (s, ...a) { log += s; return write.call(this, s, ...a) }
  t.after(() => { mock.restoreAll(); syncBuiltinESMExports(); process.stderr.write = write })

  const [got] = await renderAllSegments([walks], { workers: 1, chunkSize: 4 })
  assert.equal('drawn' in got, false)
  // Three chunks, and only the first was tried.
  assert.equal(log.match(/captured again, without finding out where it is drawn on \(.+\)/g)?.length, 1, log)
  assert.equal(sums(ff(['-v', 'error', '-i', got.webmPath, '-f', 'framemd5', '-']).stdout).length, 10)
  assert.deepEqual(scan(got.webmPath, W, H), scan(join(base, 'walks-1.mkv'), W, H))

  // One that fails either way says why, as it did.
  broken = (arg) => arg.replace(/^ffv1$/, 'no_such_encoder')
  await assert.rejects(renderAllSegments([walks], { workers: 1 }), /^Error: ffmpeg PNG→ffv1 failed \(segment walks-again chunk 0\):[^]*no_such_encoder/)
})
