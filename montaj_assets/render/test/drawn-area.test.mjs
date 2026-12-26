// render/test/drawn-area.test.mjs
//
// Where a capture is drawn on (drawn-area.js), and the graph that lays on only that part. No browser, no ffmpeg: what ffmpeg says is
// text here. That the pictures come out the same is drawn-area.integration.test.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DRAWN_FILTER, drawnIn, drawnOnSheet, bothDrawn, cutTo } from '../drawn-area.js'
import { buildOverlayFilterParts } from '../encode-segment.js'
import { chunkEncodeArgs } from '../renderer.js'
import { ffmpegErrorTail } from '../ffmpeg-error.js'
import { motionBlurFilter } from '../motion-blur.js'

// ffmpeg 8.1.2 about three pictures of 64x48: an empty one, one with 4x4 pixels at 8,6 and one with a single pixel in the last corner.
const EMPTY = '[Parsed_bbox_3 @ 0x13f004c20] n:0 pts:0 pts_time:0\n'
const HEAD = `Output #0, matroska, to '/tmp/s.mkv':
  Metadata:
    encoder         : Lavf62.12.102
  Stream #0:0: Video: ffv1 (FFV1 / 0x31564646), yuva420p(tv, progressive), 64x48, q=2-31, 200 kb/s, 30 fps, 1k tbn
    Metadata:
      encoder         : Lavc62.28.102 ffv1
`
const BOX = '[Parsed_bbox_3 @ 0x13f004c20] n:1 pts:1 pts_time:0.0333333 x1:8 x2:11 y1:6 y2:9 w:4 h:4 crop=4:4:8:6 drawbox=8:6:4:4\n'
const CORNER = '[Parsed_bbox_3 @ 0x13f004c20] n:2 pts:2 pts_time:0.0666667 x1:63 x2:63 y1:47 y2:47 w:1 h:1 crop=1:1:63:47 drawbox=63:47:1:1\n'
const END = `[out#0/matroska @ 0x13e61c020] video:1KiB audio:0KiB subtitle:0KiB other streams:0KiB global headers:0KiB muxing overhead: 180942.495479%
frame=    3 fps=0.0 q=-0.0 Lsize=     978KiB time=00:00:00.10 bitrate=80093.2kbits/s speed=  66x elapsed=0:00:00.00    \n`
const SAID = EMPTY + HEAD + BOX + CORNER + END

test('drawnIn: the box around what is drawn in any frame, and the size of the capture', () => {
  assert.deepEqual(drawnIn(SAID, 3), { width: 64, height: 48, x0: 8, y0: 6, x1: 64, y1: 48 })
  assert.deepEqual(drawnIn(EMPTY + HEAD + BOX + END, 2), { width: 64, height: 48, x0: 8, y0: 6, x1: 12, y1: 10 })
  assert.deepEqual(drawnIn(SAID.replaceAll('\n', '\r\n'), 3), drawnIn(SAID, 3), 'as Windows ends its lines')
})

test('drawnIn: another message between the pieces of a line loses nothing', () => {
  const cut = SAID.replace('0.0666667 x1:63', '0.0666667frame=    2 fps=0.0 q=-0.0 size=       1KiB time=00:00:00.03 speed=1x    \r[Parsed_bbox_3 @ 0x13f004c20]  x1:63')
  assert.notEqual(cut, SAID)
  assert.deepEqual(drawnIn(cut, 3), drawnIn(SAID, 3))
})

test('drawnIn: any doubt is no area', () => {
  assert.equal(drawnIn(SAID, 4), null, 'a frame that nothing was said about')
  assert.equal(drawnIn(SAID, 2), null, 'more frames than were captured')
  assert.equal(drawnIn(SAID.replace(CORNER, ''), 3), null, 'a line is missing')
  assert.equal(drawnIn(SAID.replace('x2:63', 'x2:-'), 3), null, 'a box that reads differently')
  assert.equal(drawnIn(SAID.replace('Video: ffv1', 'Video: other'), 3), null, 'no size')
  assert.equal(drawnIn('', 3), null)
  assert.equal(drawnIn('', 0), null)
})

test('a chunk with nothing drawn adds nothing to the others, one that does not know makes the whole capture unknown', () => {
  const some = drawnIn(SAID, 3), nothing = drawnIn(EMPTY + HEAD + END, 1)
  assert.deepEqual(bothDrawn(some, nothing), some)
  assert.deepEqual(bothDrawn(nothing, some), some)
  assert.deepEqual(bothDrawn(some, { ...some, x0: 2, y1: 40 }), { ...some, x0: 2 })
  assert.equal(bothDrawn(some, null), null)
  assert.equal(bothDrawn(null, some), null)
  assert.equal(bothDrawn(some, { ...some, width: 128 }), null)
})

const FULL = { scaledW: 1080, scaledH: 1920, isIdentity: true }
const at = (x0, y0, x1, y1, width = 1080, height = 1920) => ({ width, height, x0, y0, x1, y1 })

test('cutTo: at least 16 pixels around, from a multiple of 16', () => {
  assert.deepEqual(cutTo(at(407, 1376, 672, 1475), FULL), { x: 384, y: 1360, w: 304, h: 144 })
  for (const v of [100, 111, 112, 113, 127, 128]) {
    const { x, y, w, h } = cutTo(at(v, v, v + 1, v + 1), FULL)
    assert.ok(x % 16 === 0 && y % 16 === 0 && w % 2 === 0 && h % 2 === 0, `${v}: ${[x, y, w, h]}`)
    assert.ok(v - x >= 16 && v - y >= 16 && x + w - (v + 1) >= 16 && y + h - (v + 1) >= 16, `${v}: ${[x, y, w, h]}`)
  }
})

test('cutTo: a side drawn on up to the edge ends at the edge, the others are cut', () => {
  assert.deepEqual(cutTo(at(0, 1386, 817, 1500), FULL), { x: 0, y: 1360, w: 848, h: 160 })
  assert.deepEqual(cutTo(at(0, 1440, 1080, 1620), FULL), { x: 0, y: 1424, w: 1080, h: 224 })
  assert.deepEqual(cutTo(at(1000, 1900, 1080, 1920), FULL), { x: 976, y: 1872, w: 104, h: 48 })
  // A canvas that is no multiple of 16, and a drawing 3 pixels from its last corner.
  assert.deepEqual(cutTo(at(1200, 700, 1363, 765, 1366, 768), { scaledW: 1366, scaledH: 768, isIdentity: true }), { x: 1184, y: 672, w: 182, h: 96 })
})

test('cutTo: the whole picture when there is nothing to gain or anything is in doubt', () => {
  const area = at(407, 1376, 672, 1475)
  assert.equal(cutTo(undefined, FULL), null)
  assert.equal(cutTo(null, FULL), null)
  assert.equal(cutTo(area, { ...FULL, isIdentity: false }), null, 'turned')
  assert.equal(cutTo(area, { ...FULL, scaledW: 1082 }), null, 'laid on at another width')
  assert.equal(cutTo(area, { ...FULL, scaledH: 960 }), null, 'laid on at another height')
  assert.equal(cutTo(at(Infinity, Infinity, 0, 0), FULL), null, 'nothing drawn')
  assert.equal(cutTo(at(0, 0, 1080, 1920), FULL), null, 'all of it drawn')
})

test('drawnOnSheet: the rows of the strip, as wide as the picture', () => {
  const area = drawnOnSheet({ rows: 12, strip: 160, top: 1360, width: 1080, height: 1920, frames: 90 })
  assert.deepEqual(area, at(0, 1360, 1080, 1520))
  assert.deepEqual(cutTo(area, FULL), { x: 0, y: 1344, w: 1080, h: 192 })
})

// ---------------------------------------------------------------------------
// The two ffmpeg command lines
// ---------------------------------------------------------------------------

test('chunkEncodeArgs: finding out is one filter more, after the blur, and nothing else', () => {
  for (const subframes of [1, 3]) {
    const job = { fps: 30, opaque: false, subframes }, blur = motionBlurFilter(subframes, { alpha: true })
    const plain = chunkEncodeArgs(job, '/x.mkv', { threads: 2 }), finds = chunkEncodeArgs(job, '/x.mkv', { threads: 2, findDrawn: true })
    const vf = finds.indexOf('-vf')
    assert.equal(finds[vf + 1], blur ? `${blur},${DRAWN_FILTER}` : DRAWN_FILTER)
    assert.deepEqual([...finds.slice(0, vf), ...(blur ? ['-vf', blur] : []), ...finds.slice(vf + 2)], plain)
  }
})

const OV = { webmPath: '/tmp/ov.mkv', startSeconds: 0, scale: 1 }
const AREA = at(407, 1376, 672, 1475)
const graph = (ov, opts) => buildOverlayFilterParts({ ...OV, ...ov }, 1080, 1920, 1, '[base]', 0, 2, { fps: 30, dryRun: true, ...opts }).filterParts

test('an overlay is cut to where it is drawn on, converted, and laid on there', () => {
  assert.deepEqual(graph({ drawn: AREA }), [
    '[1:v]format=yuva420p,setpts=N/(30*TB)[ovfmt1]',
    '[ovfmt1]crop=304:144:384:1360,scale=304:144[ovsc1]',
    '[base][ovsc1]overlay=x=384:y=1360:format=yuv420:shortest=0[vov1]',
  ])
  // Moved: from where it lies, on an odd column or left of the picture too. An opacity comes after the cut.
  const moved = graph({ drawn: AREA, offsetX: -40.1, offsetY: 5, opacity: 0.5 })
  assert.match(moved.at(-1), /^\[base\]\[ovop1\]overlay=x=-49:y=1456:/)
  assert.equal(moved[2], '[ovsc1]colorchannelmixer=aa=0.5[ovop1]')
  // An animated one is drawn where it is in its capture, whatever its place, its size and its opacity say.
  assert.deepEqual(graph({ drawn: AREA, offsetX: 10, scale: 0.5, opacity: 0.5, keyframes: [{ prop: 'opacity', points: [] }] }), graph({ drawn: AREA }))
})

test('the colours are converted after the cut, as they were', () => {
  for (const opts of [{ captureToBt709: true }, { captureToHdr: 'hdr_hlg' }, { captureToHdr: 'hdr_pq', compositeFormatFlag: 'yuv420p10' }]) {
    const whole = graph({}, opts), cut = graph({ drawn: AREA }, opts)
    assert.equal(cut[1], whole[1].replace('scale=1080:1920', 'crop=304:144:384:1360,scale=304:144'))
    assert.equal(cut[2], whole[2].replace('x=0:y=0', 'x=384:y=1360'))
  }
})

test('the graph is the one it always was for a turned or resized overlay, one of another size, and an HDR one with an opacity', () => {
  const same = (ov, opts) => assert.deepEqual(graph({ ...ov, drawn: AREA }, opts), graph(ov, opts))
  same({ rotation: 5 })
  same({ scale: 0.5 })
  same({ scaleX: 1.2 })
  same({ opacity: 0.6 }, { captureToHdr: 'hdr_hlg' })
  assert.deepEqual(graph({ drawn: at(814, 2752, 1344, 2950, 2160, 3840) }), graph({}))
  assert.deepEqual(graph({ drawn: null }), graph({}))
})

test('what ffmpeg says about each frame does not push its error out of the message', () => {
  const lines = Array.from({ length: 40 }, (_, i) => BOX.replace('n:1 pts:1', `n:${i} pts:${i}`)).join('')
  assert.equal(ffmpegErrorTail(`${HEAD}[out#0/matroska @ 0x1] No space left on device\n${lines}Conversion failed!\n`).split('\n').at(-2), '[out#0/matroska @ 0x1] No space left on device')
})
