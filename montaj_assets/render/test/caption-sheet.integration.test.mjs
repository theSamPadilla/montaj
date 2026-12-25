// Captions, many frames to a picture (caption-sheet.js), through the real path: a worker Chrome, the real bundle of each built-in
// style, renderChunk and its ffmpeg. The same chunk captured one frame to a picture is what it is held to, by framemd5 over the
// packets: each frame's bytes, size, timestamp and duration, so the frame count and the order too.
//
// One frame to a picture is asked for by naming the same style's file somewhere else: a style that is not built in is captured
// as it always was, from the same page. For the styles that is done by a Chrome that draws whole tiles (wholeTiles): else it only
// draws the part of a tile that changed, over what the tile held, and at the rim of that part a value can come out a little
// different. A copy on a sheet has nothing before it.
//
// The canvas is half of 1080x1920 with fonts to match, and the captions are made up to hold what could tell the two apart:
// captions moved aside, two at once, a translation under one, an emoji, right-to-left words, gaps.
// The first is there at frame 0, where every page starts, whatever its chunk; and a font first used by the third loads while the
// second is on screen. Both decide where a plate measures its text. The second lies a hair off the middle between two pixel
// rows (112.50002 pixels up at scale 1, 224.50002 at scale 2): when its last digits are lost, it falls to the other side.
import { test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer'

import { FFMPEG } from '../ffmpeg-bin.js'
import { bundleComponent, cleanupBundle } from '../bundle.js'
import { captionTemplatePath } from '../caption-spec.js'
import { launchWorkerBrowser, renderAllSegments, renderChunk } from '../renderer.js'

const FONTS = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fonts')
const STYLES = ['word-by-word', 'pop', 'karaoke', 'subtitle', 'highlight-box', 'outline', 'clean', 'accent', 'plate', 'phrase']
const [W, H, FPS] = [540, 960, 30]

/** One caption whose words follow each other, spoken fast: a test pays for every frame. */
function caption(id, start, text, extra = {}) {
  let t = start
  const words = text.split(' ').map((word, i) => {
    const w = { word, start: +t.toFixed(3), end: +(t + 0.08 + 0.014 * word.length).toFixed(3), ...(i === 1 ? { accent: 'serif' } : {}) }
    t = w.end
    return w
  })
  return { id, start, end: words.at(-1).end, text, words, ...extra }
}
const captions = (captureScale) => [
  caption('a', 0, 'the garden opens'),
  caption('b', 0.57, 'moved to the side', { offsetX: 6.3, offsetY: captureScale === 2 ? -11.692709 : -11.718752 }),
  caption('c', 0.73, 'two at once', { lane: 1, offsetX: -3.2, offsetY: 4.45, fontSize: 23, fontFamily: 'Oswald', fontWeight: 400 }),
  caption('d', 1.2, 'a party \u{1F389} tonight', { color: '#7dd3fc' }),
  { id: 'd2', start: 1.2, end: 1.6, lang: 'es', translationOf: ['d'], text: 'una fiesta esta noche' },
  caption('e', 1.8, '\u05D4\u05D2\u05DF \u05E0\u05E4\u05EA\u05D7', { offsetY: -6.51 }),
]
const FRAMES = 66
/**
 * What goes one frame to a picture when that has the display's scale, which is 1 but where a test says so: the styles with a box, when
 * it is moved, and on a Mac the two whose words change colour.
 */
const BOXES = ['subtitle', 'plate'], CHANGE = process.platform === 'darwin' ? ['karaoke', 'outline'] : []
/** The styles whose word pops in, which go many frames to a picture only while one line is on the screen: the same captions, one after the other. */
const POPS_IN = ['word-by-word', 'pop']
const inTurn = (segments) => {
  let end = 0
  return segments.filter((s) => !s.translationOf).map((s) => {
    const by = Math.max(0, end - s.start), later = (x) => ({ ...x, start: x.start + by, end: x.end + by })
    end = s.end + by
    return { ...later(s), words: s.words.map(later) }
  })
}

/** A worker Chrome on a display set to `ratio` times 100 percent, with the flags `more`. */
async function workerAt(ratio, ...more) {
  const { launch } = puppeteer
  const flagged = mock.method(puppeteer, 'launch', (o) => launch.call(puppeteer, { ...o, args: [...o.args, `--force-device-scale-factor=${ratio}`, ...more] }))
  try { return await launchWorkerBrowser({ gpuCompositing: false }) } finally { flagged.mock.restore() }
}

let base, worker, wholeTiles
before(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'montaj-caption-sheet-')))
  mkdirSync(join(base, 'ws', 'proj'), { recursive: true })
  process.env.MONTAJ_WORKSPACE_DIR = join(base, 'ws')
  worker = await workerAt(1)
  wholeTiles = await workerAt(1, '--disable-partial-raster')
})
after(async () => {
  await worker?.close().catch(() => {})
  await wholeTiles?.close().catch(() => {})
  if (base) rmSync(base, { recursive: true, force: true })
})

let jobs = 0
/** A caption track in `style`, bundled as the export bundles it, with offline fonts. */
async function captionJob(t, style, { frames = FRAMES, captureScale = 1, segments, props = {}, ...extra } = {}) {
  const componentPath = captionTemplatePath(style)
  segments ??= captions(captureScale).map((s) => (BOXES.includes(style) && captureScale === 1 ? { ...s, offsetX: 0, offsetY: 0 } : s))
  if (POPS_IN.includes(style)) segments = inTurn(segments)
  props = { segments, fontFamily: '"Bebas Neue"', accentFontFamily: 'Oswald', scriptFontFamily: 'Oswald', fontSize: { accent: 74, pop: 40 }[style] ?? 32, ...props }
  const b = await bundleComponent({
    componentPath, props, fps: FPS, durationFrames: frames, width: W, height: H, projectDir: join(base, 'ws', 'proj'),
    googleFonts: ['Bebas+Neue', 'Oswald'], fontsBaseDir: FONTS,
  })
  t.after(() => cleanupBundle(b.workDir))
  const id = `captions-${++jobs}`
  return {
    id, isCaption: true, componentPath, props, htmlPath: b.htmlPath, boundary: b.boundary, needsGoogleFonts: b.needsGoogleFonts, propsCache: new Map(),
    fps: FPS, width: W, height: H, captureScale, frameCount: frames, startSeconds: 0, endSeconds: frames / FPS,
    outputPath: join(base, 'segs', `${id}.mkv`), opaque: false, subframes: 1, frameStart: 0, frameEnd: frames, chunkIndex: 0, totalChunks: 1, ...extra,
  }
}
/**
 * Runs `work` with the pages of `w` watched: how many opened, their screenshots, and what the render log said. `onShot(n, page)` runs
 * before each.
 */
async function watched(w, work, onShot = () => {}) {
  const seen = { pages: 0, shots: 0, log: '' }
  const newPage = w.browser.newPage, write = process.stderr.write
  w.browser.newPage = async (...a) => {
    const page = await newPage.apply(w.browser, a), shot = page.screenshot.bind(page)
    seen.pages++
    page.screenshot = async (...b) => { seen.shots++; await onShot(seen.shots, page); return shot(...b) }
    return page
  }
  process.stderr.write = function (s, ...a) { seen.log += s; return write.call(this, s, ...a) }
  try { seen.result = await work() } catch (err) { seen.err = err } finally { w.browser.newPage = newPage; process.stderr.write = write }
  return seen
}
async function chunk(w, job, onShot) {
  let frames = 0
  const seen = await watched(w, () => renderChunk(w, job, { onFrame: () => { frames++ } }), onShot)
  return { ...seen, frames }
}
/** The same chunk, captured one frame to a picture. */
const oneByOne = (job, w = worker) => chunk(w, { ...job, componentPath: join('/elsewhere', `${job.id}.jsx`), outputPath: job.outputPath.replace('.mkv', '-one.mkv') })

function packets(mkv) {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-i', mkv, '-map', '0:v', '-c', 'copy', '-f', 'framemd5', '-'], { encoding: 'utf8', maxBuffer: 1 << 26 })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.split('\n').filter((l) => l && !l.startsWith('#software'))
}
/** Frame `n` of a chunk's file, as its bytes. */
const pixels = (mkv, n) => spawnSync(FFMPEG, ['-v', 'error', '-i', mkv, '-vf', `select='eq(n,${n})'`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuva420p', '-'], { maxBuffer: 1 << 26 }).stdout
/** Both files hold the same packets, or how far the frames that differ are apart. */
function same(seen, reference, what) {
  assert.ifError(seen.err)
  assert.ifError(reference.err)
  const files = [seen.result.webmPath, reference.result.webmPath], [a, b] = files.map((f) => packets(f).filter((l) => !l.startsWith('#')))
  const off = b.flatMap((l, n) => (l === a[n] ? [] : [n])).map((n) => {
    const [x, y] = files.map((f) => pixels(f, n))
    let most = 0, values = 0
    y.forEach((v, i) => { const d = Math.abs(v - x[i]); if (d) { values++; most = Math.max(most, d) } })
    return `frame ${n}: ${values} values by up to ${most} of 255 (${a[n]} | ${b[n]})`
  })
  assert.ok(!off.length && a.length === b.length, `${what}: ${off.length} of ${b.length} frames differ, ${a.length} came out\n${off.join('\n')}`)
  assert.deepEqual(...files.map((f) => packets(f).filter((l) => l.startsWith('#'))))
}

for (const captureScale of [1, 2]) for (const style of STYLES) {
  // Off a Mac highlight-box's word is a layer of its own at scale 1, and the chunk is captured one by one.
  if (captureScale === 1 && (CHANGE.includes(style) || (style === 'highlight-box' && process.platform !== 'darwin'))) continue
  test(`${style} at scale ${captureScale}: the file is the one a picture per frame makes`, { timeout: 120_000 }, async (t) => {
    // At scale 2 the chunk starts and ends inside captions, and its last picture is not full.
    const part = captureScale === 2 ? { frameStart: 7, frameEnd: 52, chunkIndex: 1, totalChunks: 3 } : {}
    const job = await captionJob(t, style, { captureScale, ...part })
    const count = job.frameEnd - job.frameStart
    const sheets = await chunk(worker, job)
    const single = await oneByOne(job, wholeTiles)
    same(sheets, single, style)
    assert.match(sheets.log, /: \d+ frames to a picture\n/)
    assert.match(single.log, /: one frame to a picture \(not a built-in style\)\n/)
    assert.deepEqual([sheets.pages, sheets.frames, single.frames], [1, count, count], 'one page, and every frame reported')
    assert.ok(sheets.shots * 2 <= single.shots, `${sheets.shots} pictures instead of ${single.shots}`)
  })
}

test('what Chrome draws in parts, when the pictures have the scale of the display: the chunk is captured one by one, from the page it opened', { timeout: 120_000 }, async (t) => {
  for (const style of [...BOXES, ...CHANGE]) {
    const seen = await chunk(worker, await captionJob(t, style, { segments: captions(1), frames: 30 }))
    assert.ifError(seen.err)
    assert.match(seen.log, /: one frame to a picture \(drawn in parts, at the scale of the display\)\n/)
    assert.deepEqual([seen.pages, seen.frames], [1, 30])
    assert.ok(seen.shots > 20, `${seen.shots} pictures`)
  }
})

/** A caption whose words are each held for 1.2 s, 36 frames. A word that pops in is at its full size after 19 (pop) or 23 of them (word-by-word). */
const held = (id, start, words, extra = {}) => ({
  id, start, end: start + 1.2 * words.length, text: words.join(' '), words: words.map((word, i) => ({ word, start: start + 1.2 * i, end: start + 1.2 * (i + 1) })), ...extra,
})

// The last steps of a word that pops in are too small for Chrome to draw, so here the frames before a frame count, and each is held
// to the page as it is, drawn as always. The words are ones where the last digit decides: whether a step is drawn, or on which quarter
// of a pixel a letter is. The first chunk has every word from its start. The others start on a word at its full size, on one that
// fades out (pop's), on one not yet at its full size, and on a caption that is moved.
for (const [style, captureScale, fontSize, ...words] of [
  ['pop', 1, 40, 'marble', 'tonight'], ['pop', 2, 40, 'departure', 'tonight'],
  ['word-by-word', 1, 32, 'basket', 'gardener'], ['word-by-word', 2, 60, 'orchestra', 'ladder'],
]) {
  test(`${style} at scale ${captureScale}: words held until they are at their full size`, { timeout: 180_000 }, async (t) => {
    const segments = [held('a', 0, words), held('b', 2.4, ['garden'], { offsetX: 4.7, offsetY: -9.1 })]
    for (const [chunkIndex, [frameStart, frameEnd]] of [[0, 108], [24, 40], [32, 40], [44, 76], [97, 108]].entries()) {
      const job = await captionJob(t, style, { segments, props: { fontSize }, frames: 108, captureScale, frameStart, frameEnd, chunkIndex, totalChunks: 5 })
      const sheets = await chunk(worker, job)
      same(sheets, await oneByOne(job), `frames ${frameStart} to ${frameEnd}`)
      assert.match(sheets.log, /: \d+ frames to a picture\n/)
    }
  })
}

// A page opens at the video's first frame and goes from there to its chunk's. When a font has loaded by then it starts its captions
// anew, so these use a font of the system.
test('a word that is there when the page opens, in a chunk that starts once it is at its full size', { timeout: 120_000 }, async (t) => {
  for (const style of POPS_IN) {
    const job = await captionJob(t, style, { segments: [held('a', 0, ['garden'])], props: { fontFamily: 'sans-serif' }, frames: 36, frameStart: 24, chunkIndex: 1, totalChunks: 2 })
    same(await chunk(worker, job), await oneByOne(job), style)
  }
})

test('a word wider than the canvas: the file is the one a picture per frame makes', { timeout: 120_000 }, async (t) => {
  const job = await captionJob(t, 'accent', { segments: [held('a', 0, ['misunderstandings'])], props: { fontSize: 134 }, captureScale: 2, frames: 12 })
  const sheets = await chunk(worker, job)
  same(sheets, await oneByOne(job, wholeTiles), 'wide')
  assert.match(sheets.log, /: \d+ frames to a picture\n/)
})

// Chrome lays a page out in the display's own pixels, whatever the scale of its pictures: a PC's is often set to 125 or 150 percent, and
// a Retina display has two pixels to a page unit. The shadow of the long word reaches past the canvas, and there Chrome draws a step it
// skips in any other word: from just above its full size to just below.
for (const [ratio, way, ...chunks] of [
  [1.25, /: one frame to a picture \(a display set to neither 100 nor 200 percent\)\n/, ['karaoke']],
  [2, /: \d+ frames to a picture\n/, ['karaoke'], ['pop', [held('a', 0, ['garden'])]], ['pop', [held('a', 0, ['determination'])], 100],
    ['subtitle', [held('a', 0, ['garden'], { offsetX: 4.7, offsetY: -9.1 })]]],
]) {
  test(`on a display set to ${ratio * 100} percent the file is the one a picture per frame makes there`, { timeout: 120_000 }, async (t) => {
    const w = await workerAt(ratio)
    t.after(() => w.close().catch(() => {}))
    for (const [style, segments, fontSize] of chunks) {
      const job = await captionJob(t, style, { frames: 36, segments, props: fontSize && { fontSize } })
      const sheets = await chunk(w, job)
      same(sheets, await oneByOne(job, w), `${style} at ${ratio}`)
      assert.match(sheets.log, way)
      assert.deepEqual([sheets.pages, sheets.frames], [1, 36], 'one page, and every frame reported')
    }
  })
}

test('a chunk with no caption on screen is one picture', { timeout: 120_000 }, async (t) => {
  const job = await captionJob(t, 'clean', { segments: [caption('z', 9, 'much later')], frames: 90 })
  const sheets = await chunk(worker, job)
  same(sheets, await oneByOne(job), 'empty')
  assert.equal(sheets.shots, 1)
})

test('captions over more than half the canvas are captured one by one, from a new page', { timeout: 120_000 }, async (t) => {
  const segments = [caption('a', 0.05, 'at the top', { offsetY: -55 }), caption('b', 0.1, 'at the bottom')]
  const job = await captionJob(t, 'clean', { segments, frames: 12 })
  const sheets = await chunk(worker, job)
  same(sheets, await oneByOne(job), 'far apart')
  assert.match(sheets.log, /: one frame to a picture \(the captions take more than half the canvas\)\n/)
  assert.deepEqual([sheets.pages, sheets.frames], [2, 12])
})

test('a capture that fails half-way: the whole chunk again, one by one, and no frame reported twice', { timeout: 120_000 }, async (t) => {
  const job = await captionJob(t, 'clean')
  // The first picture finds the strip; the third is the second with captions on it.
  const sheets = await chunk(worker, job, (n) => { if (n === 3) throw new Error('no picture today') })
  same(sheets, await oneByOne(job), 'after a failure')
  assert.match(sheets.log, /\d+ frames to a picture\n[^]*: one frame to a picture \(no picture today\)\n/)
  assert.deepEqual([sheets.pages, sheets.frames], [2, FRAMES])
})

test('a font that arrives while the chunk is captured: the whole chunk again, one by one', { timeout: 120_000 }, async (t) => {
  // The captions ask for a face that is not there, and are measured in the next one of the list. Then it loads.
  const late = `data:font/woff2;base64,${readFileSync(join(FONTS, 'oswald-400-latin.woff2')).toString('base64')}`
  const job = await captionJob(t, 'clean', { props: { fontFamily: 'Late, "Bebas Neue"' }, segments: [caption('a', 0.1, 'the garden opens at seven tonight')], frames: 20 })
  const sheets = await chunk(worker, job, async (n, page) => {
    if (n === 2) await page.evaluate(async (src) => { document.fonts.add(await new FontFace('Late', `url(${src})`).load()) }, late)
  })
  same(sheets, await oneByOne(job), 'late font')
  assert.match(sheets.log, /: one frame to a picture \(a font arrived late\)\n/)
})

/** This process's chunk encoders still running. */
const encoders = () => (process.platform === 'win32' ? '' : spawnSync('pgrep', ['-P', String(process.pid), '-f', 'image2pipe'], { encoding: 'utf8' }).stdout.trim())
const left = (job) => readdirSync(dirname(job.outputPath)).filter((f) => f.startsWith(`${job.id}-chunk`))

for (const [how, stop, check] of [
  ['the engine closing its browser', (w) => { w.close() }, (err) => assert.notEqual(err.code, 'child_killed')],
  ['the system killing Chrome', (w) => { w.browser.process().kill('SIGKILL') }, (err) => assert.deepEqual([err.code, err.child, err.phase], ['child_killed', 'chrome', 'overlay-capture'])],
]) {
  test(`${how} half-way stops the chunk at once: no second try, no ffmpeg and no file left`, { timeout: 120_000 }, async (t) => {
    const w = await launchWorkerBrowser({ gpuCompositing: false })
    t.after(() => w.close().catch(() => {}))
    const job = await captionJob(t, 'pop')
    const from = Date.now()
    const seen = await chunk(w, job, (n) => { if (n === 3) stop(w) })
    assert.ok(seen.err, 'the chunk fails')
    check(seen.err)
    assert.equal(seen.pages, 1)
    assert.doesNotMatch(seen.log, /one frame to a picture/)
    assert.ok(Date.now() - from < 20_000, 'at once')
    assert.deepEqual([encoders(), left(job)], ['', []])
  })
}

test('an export\'s captions: the lines the log had are still there, and every frame is counted', { timeout: 120_000 }, async (t) => {
  const job = { ...await captionJob(t, 'word-by-word'), id: 'captions' }
  let counted = 0
  const seen = await watched(worker, () => renderAllSegments([job], { workers: 1, chunkSize: 40, bakeProgress: () => { counted++ }, launchWorker: async () => ({ browser: worker.browser, watchPage: worker.watchPage, onDeath: worker.onDeath, deathWithin: worker.deathWithin, gpuCompositing: false, close: async () => {} }) }))
  assert.ifError(seen.err)
  for (const line of ['rendering captions chunk 1/2 (40 frames)...', 'rendering captions chunk 2/2 (26 frames)...', 'encoded captions chunk 2/2 (2/2 done)', '40/40 [', '26/26 [']) {
    assert.ok(seen.log.includes(line), `${line} in:\n${seen.log}`)
  }
  assert.equal(seen.log.match(/captions chunk \d\/2: \d+ frames to a picture\n/g)?.length, 2)
  assert.equal(counted, FRAMES)
  assert.ok(existsSync(seen.result[0].webmPath))
  assert.equal(packets(seen.result[0].webmPath).filter((l) => !l.startsWith('#')).length, FRAMES)
})
