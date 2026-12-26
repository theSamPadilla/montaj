// Captions, many frames to a picture (caption-sheet.js): the parts that need no browser. Which chunks may be captured that way,
// where the strip lies, what is read from a screenshot, and what the chunk's ffmpeg is told.
// Run: node --test montaj_assets/render/test/caption-sheet.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'

import { captionTemplatePath } from '../caption-spec.js'
import { bouncing, whyNotSheets, planStrip, readPicture, sheetFilter } from '../caption-sheet.js'
import { chunkEncodeArgs } from '../renderer.js'

const STYLES = ['word-by-word', 'pop', 'karaoke', 'subtitle', 'highlight-box', 'outline', 'clean', 'accent', 'plate', 'phrase']
const job = (extra = {}) => ({
  id: 'captions', isCaption: true, componentPath: captionTemplatePath('pop'), width: 1080, height: 1920, captureScale: 1, fps: 30,
  props: { segments: [] }, opaque: false, subframes: 1, frameStart: 0, frameEnd: 300, ...extra,
})

/** Below 4K a scaled word on an opaque box is captured one by one, but on a Mac. */
const onABox = (why, what) => (process.platform === 'darwin' ? assert.equal(why, null, what) : assert.match(why, /on a box/, what))

test('every built-in style may go many frames to a picture, at 1080p and 4K; highlight-box off a Mac only at 4K', () => {
  for (const style of STYLES) {
    for (const captureScale of [1, 2]) {
      const why = whyNotSheets(job({ componentPath: captionTemplatePath(style), captureScale }))
      if (style === 'highlight-box' && captureScale < 2) onABox(why, `at ${captureScale}`)
      else assert.equal(why, null, `${style} at ${captureScale}`)
    }
  }
  assert.equal(whyNotSheets(job({ width: 1920, height: 1080 })), null, 'landscape')
})

test('anything else is known before the page opens', () => {
  const no = (extra) => assert.equal(typeof whyNotSheets(job(extra)), 'string', JSON.stringify(extra))
  no({ componentPath: '/project/captions/pop.jsx' })
  no({ componentPath: undefined })
  no({ props: {} })
  no({ subframes: 4 })
  no({ keyframes: [{ t: 0 }] })
  no({ transitionTo: true })
  no({ opaque: true })
  no({ width: 1081 })
  for (const captureScale of [1.0601, 4 / 3, 1.5, 5 / 3]) no({ captureScale })
  no({ frameStart: 100, frameEnd: 9101 })
  assert.equal(whyNotSheets(job({ frameStart: 100, frameEnd: 9100 })), null, 'half of ten minutes at 30 fps')
})

test('MONTAJ_CAPTION_SHEETS=0 turns it off, for every chunk', (t) => {
  const was = process.env.MONTAJ_CAPTION_SHEETS
  t.after(() => { if (was === undefined) delete process.env.MONTAJ_CAPTION_SHEETS; else process.env.MONTAJ_CAPTION_SHEETS = was })
  for (const [value, why] of [['0', 'MONTAJ_CAPTION_SHEETS is 0'], ['1', null], ['', null]]) {
    process.env.MONTAJ_CAPTION_SHEETS = value
    assert.equal(whyNotSheets(job()), why, `set to '${value}'`)
  }
})

test('a Mac where pages do not bounce, or that does not say: captured one by one, and asked once', () => {
  const said = (stdout) => ({ status: 0, stdout, stderr: '' }), failed = (status, stderr) => ({ status, stdout: '', stderr })
  const unset = failed(1, 'The domain/default pair of (kCFPreferencesAnyApplication, NSScrollViewRubberbanding) does not exist\n')
  const why = (answer) => whyNotSheets(job(), null, bouncing(() => answer, 'darwin'))
  for (const answer of [said('0\n'), said('NO\n'), said('(\n)\n'), said(''), failed(1, 'Could not read\n'), failed(2, ''), { status: null, stdout: null, stderr: null }]) {
    assert.match(String(why(answer)), /bouncing is off/, JSON.stringify(answer))
  }
  for (const answer of [unset, said('1\n'), said('YES\n')]) assert.equal(why(answer), null, JSON.stringify(answer))
  for (const [platform, times] of [['darwin', 1], ['linux', 0], ['win32', 0]]) {
    let asked = 0
    const bounces = bouncing(() => { asked++; return unset }, platform)
    for (let chunk = 0; chunk < 3; chunk++) assert.equal(whyNotSheets(job(), null, bounces), null, platform)
    assert.equal(asked, times, platform)
  }
})

// In a Node of its own, with a stand-in for ffmpeg that is asked twice at most: ffmpeg-bin.js reads MONTAJ_FFMPEG once, at import.
test('ffmpeg says too late what it can do: one by one for that chunk, and the next question is asked again', { skip: process.platform === 'win32' && 'the stand-in is a shell script' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-late-ffmpeg-')), ffmpeg = join(dir, 'ffmpeg'), calls = join(dir, 'calls')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(ffmpeg, `#!/bin/sh
echo "$@" >> '${calls}'
[ $(wc -l < '${calls}') -gt 1 ] || exec sleep 60
echo ' TSC lut3d             V->V       stand-in'
echo ' ... untile            V->V       stand-in'
echo ' T.C zscale            V->V       stand-in'
`, { mode: 0o755 })
  const from = (name) => JSON.stringify(new URL(`../${name}`, import.meta.url).href)
  const code = `import { whyNotSheets } from ${from('caption-sheet.js')}
    import { hasLut3d, hasZscale } from ${from('encode-segment.js')}
    const why = () => whyNotSheets(${JSON.stringify(job())}, null, () => true)
    console.log(JSON.stringify([why(), hasZscale(), hasLut3d(), why()]))`
  const { stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: { ...process.env, MONTAJ_FFMPEG: ffmpeg } })
  assert.deepEqual(JSON.parse(stdout || 'null'), ['ffmpeg cannot cut a picture apart, or did not say', true, true, null], stderr)
  assert.equal(readFileSync(calls, 'utf8'), '-hide_banner -filters\n'.repeat(2), 'an answer is kept')
})

test('a caption with a scale of its own: only the chunks it is shown in are captured one by one', () => {
  const props = { segments: [{ start: 0, end: 4, scale: 1 }, { start: 4, end: 5.02, scale: 1.2 }, { start: 5.02, end: 30 }] }
  const chunk = (frameStart, frameEnd) => whyNotSheets(job({ props, frameStart, frameEnd }))
  assert.equal(chunk(0, 120), null)
  assert.match(chunk(0, 121), /scale/)
  assert.match(chunk(130, 140), /scale/)
  assert.match(chunk(150, 300), /scale/, 'frame 150 is at 5.0 s')
  assert.equal(chunk(151, 300), null)
})

test('a word that pops in beside another line: captured one by one when a frame shows both', () => {
  const why = (style, ...segments) => whyNotSheets(job({ componentPath: captionTemplatePath(style), captureScale: 2, props: { segments } }))
  const one = { id: 'a', start: 0, end: 2 }, second = { id: 'b', start: 1.9, end: 3, lane: 1 }, translation = { id: 'c', start: 0, end: 2, lang: 'es', translationOf: ['a'] }
  for (const style of STYLES) {
    const pops = ['word-by-word', 'pop'].includes(style)
    for (const other of [second, translation]) assert.equal(why(style, one, other), pops ? 'a word that pops in beside another line' : null, style)
    // One after the other, a hair into each other, and between two frames (59.4 and 59.7 of 30 a second).
    for (const start of [2, 1.9999999999999998]) assert.equal(why(style, one, { ...second, start }), null, style)
    assert.equal(why(style, { ...one, end: 1.99 }, { ...second, start: 1.98 }), null, style)
  }
  assert.equal(whyNotSheets(job({ frameStart: 60, props: { segments: [one, translation, { ...second, start: 2 }] } })), null, 'not shown in this chunk')
  const both = { segments: [one, { ...second, start: 1 }] }
  assert.equal(whyNotSheets(job({ frameEnd: 30, props: both })), null, 'together from frame 30 on')
  assert.match(whyNotSheets(job({ frameEnd: 31, props: both })), /beside another line/)
  // Captions of 4/3 of a second, each starting where the one before it ends: no frame shows two, at any rate.
  const track = Array.from({ length: 200 }, (_, n) => ({ id: `c${n}`, start: n * 4 / 3, end: (n + 1) * 4 / 3 }))
  for (const fps of [24, 25, 30000 / 1001, 30, 50, 60]) assert.equal(whyNotSheets(job({ fps, frameEnd: 9000, props: { segments: track } })), null, `${fps} a second`)
})

test('plate too, when the plate may be opaque: the track\'s, or one caption\'s', () => {
  const why = (style, theme, own = {}, captureScale = 1) => whyNotSheets(job({ componentPath: captionTemplatePath(style), captureScale, props: { ...theme, segments: [{ start: 0, end: 2, ...own }] } }))
  for (const [theme, own] of [[{ plateOpacity: 1 }], [{ backgroundColor: 'black' }], [{ backgroundColor: 'rgba(0, 0, 0, 1)' }], [{}, { plateOpacity: 1 }], [{}, { backgroundColor: '#000' }]]) {
    onABox(why('plate', theme, own), JSON.stringify([theme, own]))
    assert.equal(why('plate', theme, own, 2), null, 'at 4K')
    assert.equal(why('subtitle', theme, own), null, 'no word of a subtitle is scaled')
  }
  for (const [theme, own] of [[{}], [{ plateOpacity: 0.9, backgroundColor: '#1a2B3c' }], [{}, { plateOpacity: 0 }]]) assert.equal(why('plate', theme, own), null)
})

test('what the display rules out is known once the page is open: what Chrome draws in parts, in pictures of its scale, and any scale but 100 and 200 percent', () => {
  const why = (display, style, extra, offsetX = 7.3) => whyNotSheets(job({ componentPath: captionTemplatePath(style), props: { segments: [{ start: 1, end: 2, offsetX }] }, ...extra }), display)
  for (const style of STYLES.filter((s) => s !== 'highlight-box')) {
    const box = ['subtitle', 'plate'].includes(style), changes = process.platform === 'darwin' && ['karaoke', 'outline'].includes(style)
    for (const captureScale of [1, 2]) for (const display of [1, 2]) {
      const is = (reason, parts, what) => (parts && captureScale === display ? assert.match(reason, /in parts/, what) : assert.equal(reason, null, what))
      const what = `${style} at ${captureScale} on a display at ${display}`
      is(why(display, style, { captureScale }), box || changes, `${what}, moved`)
      is(why(display, style, { captureScale }, 0), changes, `${what}, in its place`)
      is(why(display, style, { captureScale, frameStart: 60 }), changes, `${what}, a chunk without the moved caption`)
    }
    for (const display of [1.25, 1.5, 3]) assert.match(why(display, style), /display set to neither/)
  }
})

// Chrome draws letters over 256 pixels as shapes, and some of a caption's are a little larger than its font size.
test('letters over 200 pixels beside others that change: one by one when the pictures have the scale of the display', () => {
  const why = (display, style, theme, ...segments) => whyNotSheets(job({ componentPath: captionTemplatePath(style), captureScale: 2, props: { ...theme, segments: segments.length ? segments : [one] } }), display)
  const one = { id: 'a', start: 0, end: 2 }, second = { id: 'b', start: 1, end: 3, lane: 1 }, translation = { id: 'c', start: 0, end: 2, lang: 'es', translationOf: ['a'] }
  for (const style of STYLES) {
    const parts = ['karaoke', 'highlight-box', 'outline', 'plate', 'phrase'].includes(style), changes = process.platform === 'darwin' && ['karaoke', 'outline'].includes(style)
    const is = (yes, reason, what) => (yes ? assert.match(reason ?? 'on sheets', /in parts/, `${style}, ${what}`) : assert.equal(reason, null, `${style}, ${what}`))
    is(changes, why(2, style, { fontSize: 100 }), '200 pixels')
    is(changes || parts, why(2, style, { fontSize: 101 }), '202 pixels')
    is(changes || parts, why(2, style, { fontSize: 60 }, one, { ...second, start: 2, fontSize: 101 }), 'one caption of the chunk')
    is(false, why(1, style, { fontSize: 101 }), 'another scale than the display\'s')
    if (!['word-by-word', 'pop'].includes(style)) for (const other of [second, translation]) is(true, why(2, style, { fontSize: 101 }, one, other), 'two lines at once')
  }
  assert.match(why(2, 'phrase', { fontSize: 72, accentScale: 1.4 }), /in parts/, 'an accent drawn larger')
  assert.match(why(2, 'phrase', { fontSize: '60px' }), /in parts/, 'a size that is no number')
  // accent is that large by itself at 4K. A caption of it changes as a whole, a hero block word by word.
  assert.equal(why(2, 'accent'), null)
  assert.match(why(2, 'accent', {}, { ...one, hero: true }), /in parts/)
  assert.equal(why(2, 'accent', { fontSize: 100 }, { ...one, hero: true }), null)
})

test('the strip holds the drawn rows and 8 empty rows on both sides, and starts and ends on even pixel rows', () => {
  for (const scale of [1, 2]) {
    for (let y0 = 1301; y0 < 1312; y0++) {
      const y1 = y0 + 143
      const { top, strip, rows } = planStrip({ y0, y1, height: 1920, scale })
      const [a, h] = [top * scale, strip * scale]
      assert.deepEqual([a % 2, h % 2], [0, 0], `rows ${a} to ${a + h} at ${scale}`)
      assert.ok(a <= y0 - 8 && a + h >= y1 + 8, `rows ${y0} to ${y1} in ${a} to ${a + h}`)
      assert.ok(h <= y1 - y0 + 16 + 2, `no higher than it must be: ${h}`)
      assert.equal(rows, Math.floor(1920 / strip))
    }
  }
})

test('captions at the edge of the canvas, or over more than half of it, are not cut into strips', () => {
  const plan = (y0, y1) => planStrip({ y0, y1, height: 1920, scale: 1 })
  assert.throws(() => plan(5, 200), /edge/)
  assert.throws(() => plan(1700, 1915), /edge/)
  assert.throws(() => plan(300, 1300), /half/)
  assert.equal(plan(300, 1240).rows, 2)
})

/** A PNG as Chrome writes one for speed: no row filters. `ink` lists [x, y] of the pixels that are not empty. */
function png(w, h, ink, { colour = 6, filter = 0 } = {}) {
  const stride = w * 4 + 1, rows = Buffer.alloc(stride * h)
  for (let y = 0; y < h; y++) rows[y * stride] = filter
  for (const [x, y] of ink) rows[y * stride + 1 + x * 4 + 3] = 1
  const chunk = (type, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length, 0); b.write(type, 4, 'latin1'); data.copy(b, 8); return b }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = colour
  const data = deflateSync(rows)
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', data.subarray(0, 9)), chunk('IDAT', data.subarray(9)), chunk('IEND', Buffer.alloc(0))])
}

test('what is drawn on a screenshot: the first row with anything on it and the one after the last, and whether anything is in a place', () => {
  const size = { width: 20, height: 40 }
  const rows = (...a) => { const { first, end } = readPicture(png(20, 40, ...a), size); return [first, end] }
  assert.deepEqual(rows([[3, 7], [19, 12], [0, 31]]), [7, 32])
  assert.deepEqual(rows([[0, 0], [19, 39]]), [0, 40])
  assert.deepEqual(rows([]), [40, 40])
  const { ink } = readPicture(png(20, 40, [[3, 7], [19, 12]]), size)
  for (const place of [[7, 8], [0, 40], [7, 8, 3, 4], [-5, 7.1, 3.9, 4], [12.9, 99, 18.5, 99], [12, 13, -9, 20]]) assert.equal(ink(1, ...place), true, String(place))
  for (const place of [[0, 7], [8, 12], [13, 40], [7, 8, 0, 3], [7, 8, 4, 20], [12, 13, -9, 19], [0, 40, 20, 30], [40, 50], [-9, 0]]) assert.equal(ink(1, ...place), false, String(place))
  assert.equal(ink(2, 0, 40), false, 'a trace is less than was asked for')
  // A picture that cannot be read this way counts as drawn all over, which captures the chunk one by one.
  assert.deepEqual(rows([], { filter: 1 }), [0, 40])
  assert.deepEqual(rows([], { colour: 2 }), [0, 40])
  assert.throws(() => readPicture(png(20, 40, []), { width: 40, height: 80 }), /20x40, not 40x80/)
})

test('a sheet only changes how the chunk\'s ffmpeg reads its pictures: the output side stays as it was', () => {
  const sheet = { rows: 12, strip: 152, top: 1328, width: 1080, height: 1920, frames: 300 }
  const before = chunkEncodeArgs(job(), '/c.mkv', { threads: 2 })
  const after = chunkEncodeArgs(job(), '/c.mkv', { threads: 2, sheet })
  const input = before.indexOf('pipe:0') + 1
  assert.deepEqual(after.slice(0, input), before.slice(0, input).map((a, i) => (before[i - 1] === '-framerate' ? '30/12' : a)))
  assert.deepEqual(after.slice(input, input + 2), ['-vf', sheetFilter(sheet)])
  assert.deepEqual(after.slice(input + 2), before.slice(input))
  assert.equal(sheetFilter(sheet), "format=yuva420p,crop=1080:1824:0:0,untile=1x12,select='lt(n,300)',pad=1080:1920:0:1328:black@0")
})
