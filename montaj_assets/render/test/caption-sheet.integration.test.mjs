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
// captions moved aside, two at once, a translation under one, an emoji, right-to-left words, one without text, gaps.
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
/** A caption with nothing to draw but what a style puts behind it: a space, no text, and a sign that only says how to write the next. */
const blank = (start, end) => ({ id: 'z', start, end, text: ' ', words: [' ', '', '\u200F'].map((word, i) => ({ word, start: start + i * (end - start) / 3, end: start + (i + 1) * (end - start) / 3 })) })
const captions = (captureScale) => [
  caption('a', 0, 'the garden opens'),
  caption('b', 0.57, 'moved to the side', { offsetX: 6.3, offsetY: captureScale === 2 ? -11.692709 : -11.718752 }),
  caption('c', 0.73, 'two at once', { lane: 1, offsetX: -3.2, offsetY: 4.45, fontSize: 23, fontFamily: 'Oswald', fontWeight: 400 }),
  blank(1.1, 1.2),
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
/** The chunk went many frames to a picture, to its end. When a check turns a picture away it is captured again, and that file is the same too. */
function onSheets({ log }) {
  assert.match(log, /: \d+ frames to a picture\n/)
  assert.doesNotMatch(log, /: one frame to a picture/)
}
/** The same chunk, captured one frame to a picture. */
const oneByOne = (job, w = worker) => chunk(w, { ...job, componentPath: join('/elsewhere', `${job.id}.jsx`), outputPath: job.outputPath.replace('.mkv', '-one.mkv') })

function packets(mkv) {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-i', mkv, '-map', '0:v', '-c', 'copy', '-f', 'framemd5', '-'], { encoding: 'utf8', maxBuffer: 1 << 26 })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.split('\n').filter((l) => l && !l.startsWith('#software'))
}
/** Frame `n` of a chunk's file, as its bytes; with a `ground`, laid over that colour as an export lays it over its picture. */
function pixels(mkv, n, ground) {
  const over = ground ? `[f];color=${ground}:s=${W}x${H}[g];[g][f]overlay=shortest=1` : ''
  const r = spawnSync(FFMPEG, ['-v', 'error', '-i', mkv, '-filter_complex', `select='eq(n,${n})',setpts=0${over}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', ground ? 'yuv420p' : 'yuva420p', '-'], { maxBuffer: 1 << 26 })
  assert.equal(r.status, 0, String(r.stderr))
  return r.stdout
}
/**
 * Both files hold the same packets, or how far the frames that differ are apart. With a `waver` a frame may be off by that much as it is
 * seen, over black and over white: where a caption has nearly faded out, what nobody sees can be a large step in the file's colours.
 */
function same(seen, reference, what, waver = 0) {
  assert.ifError(seen.err)
  assert.ifError(reference.err)
  const files = [seen.result.webmPath, reference.result.webmPath], [a, b] = files.map((f) => packets(f).filter((l) => !l.startsWith('#')))
  const apart = (n, ground) => {
    const [x, y] = files.map((f) => pixels(f, n, ground))
    let most = 0, values = 0
    y.forEach((v, i) => { const d = Math.abs(v - x[i]); if (d) { values++; most = Math.max(most, d) } })
    return { most, values }
  }
  const off = b.flatMap((l, n) => (l === a[n] ? [] : [n])).flatMap((n) => {
    const { values, most } = apart(n), over = waver ? Math.max(apart(n, 'black').most, apart(n, 'white').most) : most
    return most && over <= waver ? [] : [`frame ${n}: ${values} values by up to ${most} of 255, seen by up to ${over} (${a[n]} | ${b[n]})`]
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
    onSheets(sheets)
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
      onSheets(sheets)
    }
  })
}

// A page opens at the video's first frame and goes from there to its chunk's. When a font has loaded by then it starts its captions
// anew, so these use a font of the system.
test('a word that is there when the page opens, in a chunk that starts once it is at its full size', { timeout: 120_000 }, async (t) => {
  for (const style of POPS_IN) {
    const job = await captionJob(t, style, { segments: [held('a', 0, ['garden'])], props: { fontFamily: 'sans-serif' }, frames: 36, frameStart: 24, chunkIndex: 1, totalChunks: 2 })
    const sheets = await chunk(worker, job)
    same(sheets, await oneByOne(job), style)
    onSheets(sheets)
  }
})

test('captions without an id go on sheets too, from the first page', { timeout: 120_000 }, async (t) => {
  for (const style of POPS_IN) {
    const job = await captionJob(t, style, { segments: [held(undefined, 0, ['garden'])], frames: 36 })
    const sheets = await chunk(worker, job)
    same(sheets, await oneByOne(job), style)
    onSheets(sheets)
    assert.deepEqual([sheets.pages, sheets.frames], [1, 36])
  }
})

// The strip is found 240 frames at a time, from two pictures each. The caption that lies lowest is over long before the 240th, the word is
// still on its way to its full size at it, and the caption that lies highest comes after it. The many frames with nothing on them are
// taken once. While the strip is looked for no box is fixed: on a Mac each would be a layer of its own, and Chrome leaves out what does not
// fit the memory it has for a page.
test('a chunk of more than 240 frames, with captions at one height before the 240th and at others after it', { timeout: 180_000 }, async (t) => {
  const segments = [caption('a', 0.1, 'further down', { offsetY: 8.4 }), held('b', 7.8, ['garden']), caption('c', 9.1, 'higher up', { offsetY: -12.3 })]
  const job = await captionJob(t, 'pop', { segments, frames: 290 })
  const fixed = () => [...document.querySelectorAll('#caption-sheet *')].some((el) => getComputedStyle(el).position === 'fixed')
  let seen = ''
  const sheets = await chunk(worker, job, async (n, page) => { seen += Number(await page.evaluate(fixed)) })
  same(sheets, await oneByOne(job), 'long')
  assert.match(seen, /^0{4,}1/)
  onSheets(sheets)
  assert.deepEqual([sheets.pages, sheets.frames], [1, 290])
})

// On a Mac each picture shrinks the page's view to the window. Here that happens everywhere. Of a page that changes Chrome first draws what
// is in view, and the rest could be missing in the next picture.
test('in a window smaller than the page: no picture shrinks the view, and it has the page\'s size again when the page changes', { timeout: 120_000 }, async (t) => {
  const job = await captionJob(t, 'clean'), sizes = []
  let view, toFront
  const sheets = await chunk(worker, job, async (n, page) => {
    if (n === 1) {
      toFront = t.mock.method(Object.getPrototypeOf(page), 'bringToFront')
      view = await page.createCDPSession() // its pictures are of the view as it is
      const evaluate = page.evaluate.bind(page)
      page.evaluate = async (f, ...a) => {
        if (f.name === 'showCopies') {
          const png = Buffer.from((await view.send('Page.captureScreenshot')).data, 'base64')
          sizes.push([png.readUInt32BE(16), png.readUInt32BE(20)])
        }
        return evaluate(f, ...a)
      }
    }
    await view.send('Emulation.setVisibleSize', { width: 300, height: 200 })
  })
  const brought = toFront.mock.callCount(), reference = await oneByOne(job, wholeTiles)
  same(sheets, reference, 'in a small window')
  onSheets(sheets)
  assert.ok(sizes.length > 1, `${sizes.length} changes`)
  assert.deepEqual(sizes, sizes.map(() => [W, H]))
  // A page brought to the front has a view as small as the window on a Mac. One frame to a picture does that each time.
  assert.deepEqual([brought, toFront.mock.callCount()], [0, reference.shots])
})

// accent's hero block has all its words from the first frame, each hidden until it is spoken, and a script word on a line of its own.
test('hero words of accent: the file is the one a picture per frame makes', { timeout: 120_000 }, async (t) => {
  const hero = (seg, ...accents) => ({ ...seg, hero: true, words: seg.words.map(({ accent, ...w }, i) => (accents[i] ? { ...w, accent: accents[i] } : w)) })
  const segments = [
    hero(caption('a', 0, 'we really love slow mornings'), '', 'script', 'serif', '', 'sans'),
    hero(caption('b', 1.1, 'the very best garden', { offsetX: 6.3, offsetY: -11.7 }), '', 'script', 'script', 'sans'),
    { id: 'b2', start: 1.1, end: 1.7, lang: 'es', translationOf: ['b'], text: 'el mejor de los jardines' },
  ]
  for (const captureScale of [1, 2]) {
    const job = await captionJob(t, 'accent', { segments, props: { fontSize: 52 }, captureScale, frames: 54 })
    const sheets = await chunk(worker, job)
    same(sheets, await oneByOne(job, wholeTiles), `at scale ${captureScale}`)
    onSheets(sheets)
  }
})

// Letters over 256 pixels are shapes to Chrome. When a word appears it draws the part around it anew, and how the edge of a shape comes
// out depends on where that part ends. When the pictures have another scale than the display, it draws the whole page.
test('large letters, a phrase and a hero block: on sheets, but not when the pictures have the scale of the display', { timeout: 180_000 }, async (t) => {
  const retina = await workerAt(2)
  t.after(() => retina.close().catch(() => {}))
  for (const [style, hero] of [['phrase'], ['accent', true]]) {
    const job = await captionJob(t, style, { segments: [{ ...caption('a', 0, 'yellow fjord'), hero }], props: { fontSize: 140 }, captureScale: 2, frames: 18 })
    for (const [w, way] of [[worker, /: \d+ frames to a picture\n/], [retina, /\(drawn in parts, at the scale of the display\)\n/]]) {
      const seen = await chunk(w, job)
      same(seen, await oneByOne(job, w), style)
      assert.match(seen.log, way)
      assert.deepEqual([seen.pages, seen.frames], [1, 18])
    }
  }
})

test('a word wider than the canvas: the file is the one a picture per frame makes', { timeout: 120_000 }, async (t) => {
  const job = await captionJob(t, 'accent', { segments: [held('a', 0, ['misunderstandings'])], props: { fontSize: 134 }, captureScale: 2, frames: 12 })
  const sheets = await chunk(worker, job)
  same(sheets, await oneByOne(job, wholeTiles), 'wide')
  onSheets(sheets)
})

// Chrome lays a page out in the display's own pixels, whatever the scale of its pictures: a PC's is often set to 125 or 150 percent, and
// a Retina display has two pixels to a page unit. The shadow of the long word reaches past the canvas, and there Chrome draws a step it
// skips in any other word: from just above its full size to just below. At 1080p a Mac does not always draw the same page the same way
// there, one frame to a picture either: now and then a column of pixels is off, by up to `WAVER` of 255 as it is seen.
const WAVER = process.platform === 'darwin' ? 5 : 0
for (const [ratio, captureScale, way, ...chunks] of [
  [1.25, 1, /: one frame to a picture \(a display set to neither 100 nor 200 percent\)\n/, ['karaoke']],
  [2, 1, /: \d+ frames to a picture\n/, ['karaoke'], ['pop', [held('a', 0, ['garden'])]], ['pop', [held('a', 0, ['determination'])], 100],
    ['subtitle', [held('a', 0, ['garden'], { offsetX: 4.7, offsetY: -9.1 })]]],
  [2, 2, /: \d+ frames to a picture\n/, ['clean'], ['pop', [held('a', 0, ['garden'])]]],
]) {
  test(`on a display set to ${ratio * 100} percent the file is the one a picture per frame makes there, at scale ${captureScale}`, { timeout: 120_000 }, async (t) => {
    const w = await workerAt(ratio)
    t.after(() => w.close().catch(() => {}))
    for (const [style, segments, fontSize] of chunks) {
      const job = await captionJob(t, style, { frames: 36, segments, captureScale, props: fontSize && { fontSize } })
      const sheets = await chunk(w, job)
      same(sheets, await oneByOne(job, w), `${style} at ${ratio}`, ratio > captureScale ? WAVER : 0)
      assert.match(sheets.log, way)
      assert.deepEqual([sheets.pages, sheets.frames], [1, 36], 'one page, and every frame reported')
    }
  })
}

/**
 * Takes away, before a picture is taken, what is then not on it, as if Chrome had not drawn it: the `parts` of the sheet, or all that lies
 * `above` a line through its highest text, or `below` one through its lowest, at that share of the text's height, or `beside` one through its
 * highest, at that share of its width. With `more`, puts something where there is no caption.
 */
const lose = (page, what) => page.evaluate(async ({ parts, faded = 0, above, below, beside, more }) => {
  const sheet = document.getElementById('caption-sheet'), place = (el) => el.getBoundingClientRect()
  if (!sheet) return // a page that takes one frame to a picture
  if (parts) for (const { style } of sheet.querySelectorAll(parts)) style.opacity = faded
  if (above || below || beside) {
    const texts = [...sheet.querySelectorAll('*')].filter((el) => el.firstChild?.data?.trim()).map(place).sort((a, b) => a.top - b.top)
    const from = above ? texts[0].top + above * texts[0].height : 0, to = below ? texts.at(-1).top + below * texts.at(-1).height : Infinity
    const end = beside ? texts[0].left + beside * texts[0].width : Infinity
    for (const box of sheet.children) {
      const { top, right, bottom } = place(box)
      box.style.clipPath = `inset(${Math.max(0, from - top)}px ${Math.max(0, right - end)}px ${Math.max(0, bottom - to)}px 0)`
    }
  }
  if (more && !sheet.childElementCount) document.body.append(Object.assign(document.createElement('div'), { textContent: 'what is that', style: 'position:fixed;left:0;top:0' }))
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
}, what)

// The first pictures find the strip that every frame of the chunk is cut to, until two are the same; then come the sheets. The first caption
// of `phrase` has a rule over it. The second, a translation by itself, has none and lies higher. After each there is nothing for a while. A line
// of `clean` is one text, and its shadow reaches far into the line above it.
test('a picture that lacks something: the chunk is captured one by one, unless the next picture of the strip has it', { timeout: 300_000 }, async (t) => {
  const first = caption('a', 0, 'the garden opens'), second = { id: 'b', start: 1, end: 1.3, lang: 'es', translationOf: ['z'], text: 'arriba', offsetY: -12.3 }
  const close = { lineHeight: 0.8 }, translated = { id: 'b', start: 0, end: 1, lang: 'es', translationOf: ['a'], text: 'el jardin abre a las siete', ...close }
  const all = { parts: '*' }, wrong = /: one frame to a picture \(a picture does not show what the page does\)\n/, past = /: one frame to a picture \(the captions reach past their strip\)\n/
  for (const [style, segments, frames, cases] of [
    ['phrase', [first, second], 40, [
      ['the first picture of the strip is empty', ({ n }) => n === 1 && all],
      ['all pictures of the strip are', ({ strip }) => strip && all, wrong],
      ['they lack the second caption', ({ strip }) => strip && { parts: '[data-caption-id="b"]' }, wrong],
      ['they lack the upper part of the highest letters', ({ strip }) => strip && { above: 0.4 }, past],
      ['they lack the lower part of the lowest letters', ({ strip }) => strip && { below: 0.65 }, past],
      ['no two of them are the same', ({ n }) => ({ parts: '[data-caption-id]', faded: 1 - n / 50 }), /: one frame to a picture \(a picture never came out the same twice\)\n/],
      ['a sheet ends just above the middle of its last line', ({ sheet }) => sheet === 2 && { below: 0.4 }, wrong],
      ['a sheet of frames without a caption has something on it', () => ({ more: true }), wrong],
    ]],
    ['phrase', [first], 16, [
      ['the pictures of the strip lack the rule', ({ strip }) => strip && { parts: 'div:empty' }, wrong],
      ['a sheet lacks one word of a line', ({ sheet }) => sheet === 2 && { parts: 'span:nth-of-type(2)' }, wrong],
    ]],
    ['clean', [{ ...first, ...close }, translated], 16, [
      ['a sheet lacks the end of a line', ({ sheet }) => sheet === 2 && { beside: 0.7 }, wrong],
      ['a sheet lacks a line, but the shadow of the next one lies there', ({ sheet }) => sheet === 2 && { parts: 'div:has(+ [data-caption-id="b"])' }, wrong],
    ]],
  ]) {
    const job = await captionJob(t, style, { segments, frames }), today = await oneByOne(job), anew = await oneByOne(job, wholeTiles)
    for (const [what, lost, way] of cases) await t.test(what, async () => {
      let sheet = 0
      const sheets = await chunk(worker, job, async (n, page) => {
        const strip = await page.evaluate((h) => document.querySelector('#caption-sheet > div')?.style.height === `${h}px`, H)
        if (!strip) sheet++
        const it = lost({ n, strip, sheet })
        if (it) await lose(page, it)
      })
      same(sheets, way ? today : anew, what)
      if (way) assert.match(sheets.log, way)
      else onSheets(sheets)
      assert.deepEqual([sheets.pages, sheets.frames], [way ? 2 : 1, frames])
    })
  }
})

test('a chunk with nothing but a blank caption stays on sheets', { timeout: 120_000 }, async (t) => {
  const job = await captionJob(t, 'clean', { segments: [blank(0, 0.3)], frames: 9 })
  const sheets = await chunk(worker, job)
  same(sheets, await oneByOne(job), 'blank')
  onSheets(sheets)
})

test('a Mac at 200 percent, 1080p: every picture is taken until it comes out the same twice', { skip: process.platform !== 'darwin' && 'other systems draw a page the same way each time', timeout: 180_000 }, async (t) => {
  const w = await workerAt(2)
  t.after(() => w.close().catch(() => {}))
  // A caption that is on in every frame: a picture with nothing on it is taken once.
  const job = await captionJob(t, 'clean', { segments: [held('a', 0, ['garden'])], frames: 24 }), reference = await oneByOne(job, w)
  // Two pictures find the strip. The fourth is the first sheet's second, and here an odd one: so there are four of that sheet.
  const sheets = await chunk(w, job, async (n, page) => { if (n === 4) await lose(page, { parts: '[data-caption-id]', faded: 0.5 }) })
  same(sheets, reference, 'one odd picture', WAVER)
  const pictures = Math.ceil(24 / Number(/: (\d+) frames to a picture\n/.exec(sheets.log)[1]))
  assert.ok(sheets.shots >= 4 + 2 * pictures, `${sheets.shots} for ${pictures} pictures`)
  assert.deepEqual([sheets.pages, sheets.frames], [1, 24])
})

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
  // Two pictures find the strip; the fourth is the second with frames for the file.
  const sheets = await chunk(worker, job, (n) => { if (n === 4) throw new Error('no picture today') })
  same(sheets, await oneByOne(job), 'after a failure')
  assert.match(sheets.log, /\d+ frames to a picture\n[^]*: one frame to a picture \(no picture today\)\n/)
  assert.deepEqual([sheets.pages, sheets.frames], [2, FRAMES])
})

// A page is built with the libraries its files name (overlay-page.js). No built-in style uses one, so here the page is asked for one while
// its pictures are taken.
test('a page that turns out to lack a library: the chunk again from the page with every one, on sheets there too', { timeout: 120_000 }, async (t) => {
  const job = await captionJob(t, 'clean')
  const three = []
  const sheets = await chunk(worker, job, async (n, page) => { three.push(await page.evaluate(() => typeof window.THREE.Scene)) })
  same(sheets, await oneByOne(job, wholeTiles), 'from the page with every library')
  assert.match(sheets.log, /: \d+ frames to a picture\n[^]*captured again from a page with every library\n[^]*: \d+ frames to a picture\n/)
  assert.doesNotMatch(sheets.log, /: one frame to a picture/)
  assert.deepEqual([sheets.pages, sheets.frames, three[0], three.at(-1)], [2, FRAMES, 'undefined', 'function'])
})

test('a font that arrives while the chunk is captured: the whole chunk again, one by one', { timeout: 120_000 }, async (t) => {
  // The captions ask for a face that is not there, and are measured in the next one of the list. Then it loads.
  const late = `data:font/woff2;base64,${readFileSync(join(FONTS, 'oswald-400-latin.woff2')).toString('base64')}`
  const job = await captionJob(t, 'clean', { props: { fontFamily: 'Late, "Bebas Neue"' }, segments: [caption('a', 0.1, 'the garden opens at seven tonight')], frames: 20 })
  const sheets = await chunk(worker, job, async (n, page) => {
    if (n === 3) await page.evaluate(async (src) => { document.fonts.add(await new FontFace('Late', `url(${src})`).load()) }, late)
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
    const seen = await chunk(w, job, (n) => { if (n === 4) stop(w) })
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
  onSheets(seen)
  assert.equal(counted, FRAMES)
  assert.ok(existsSync(seen.result[0].webmPath))
  assert.equal(packets(seen.result[0].webmPath).filter((l) => !l.startsWith('#')).length, FRAMES)
})
