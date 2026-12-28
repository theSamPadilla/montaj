/**
 * Captions, many frames to a picture.
 *
 * A caption frame is a line or two of text on an empty canvas, and each was a screenshot of the whole canvas, sent to the
 * chunk's ffmpeg as a PNG of its own. Here the page shows the captions of many frames at once, one under the other, each cut
 * to the strip of the canvas this chunk's captions are drawn on. One screenshot takes them all; ffmpeg cuts it apart
 * (untile) and puts each strip back in its place on the full canvas (pad). The chunk's file is the one a screenshot per
 * frame makes, packet for packet (test/caption-sheet.integration.test.mjs).
 *
 * The page steps through the chunk's frames once, and a copy of what it shows at each is kept (copyFrames). Then:
 *   1. The strip. The copies of a few hundred frames are shown over each other, where they are, and the rows with anything on
 *      them are read from the picture: a shadow, an outline, a descender or an emoji is found, never guessed.
 *   2. The pictures. Each copy goes on its own row (showCopies).
 * Every picture is looked at before it counts (captureSheets): what the page shows must be on it, and nothing where two strips meet.
 *
 * Only when nothing is in doubt. whyNotSheets() says no before the page opens, or once it is open and before its first picture when
 * the display is what rules it out. Anything found later (a strip higher than half the canvas, a picture without one of its words, a
 * font that arrives late, a failure half-way) throws, and renderChunk captures the whole chunk again from a new page. Then the chunk
 * goes one frame to a picture, as every other overlay.
 */
import { spawnSync } from 'child_process'
import { basename } from 'path'
import { inflateSync } from 'zlib'
import { captionTemplatePath } from './caption-spec.js'
import { hasUntile } from './encode-segment.js'

/** Empty pixel rows kept above and below the captions in a strip: the chroma of a row is made from up to 4 rows around it. */
const MARGIN_PX = 8

/** How many frames are shown over each other at once to find the strip. */
const MEASURE_FRAMES = 240

/** The longest chunk, in frames: until its pictures are taken the page keeps a copy of what it shows at each. */
const MAX_FRAMES = 9000

/** The styles whose word pops in: its size follows a spring. */
const POPS_IN = ['pop', 'word-by-word']

/** The styles that change word by word beside words that stay. accent's hero words do too. */
const WORD_BY_WORD = ['karaoke', 'highlight-box', 'outline', 'plate', 'phrase']

/**
 * Letters of more pixels than this may be drawn as shapes. Chrome does so from 256 on, and a style draws some a little larger than its
 * font size: a serif accent (1.2 times), the spoken word on a box (1.08).
 */
const LARGE_PX = 200

/**
 * Whether a page bounces at its end. On a Mac it does, but for a hidden setting: `read` asks macOS for it, once for all chunks of an
 * export, and never off a Mac. Never set is a yes; anything but a clear yes, or no answer, is a no.
 */
export function bouncing(read, platform = process.platform) {
  let answer = platform === 'darwin' ? null : true
  return () => {
    if (answer === null) {
      const { status, stdout, stderr } = read()
      answer = status === 0 ? /^(1|yes|true)$/i.test(stdout.trim()) : status === 1 && /does not exist/.test(stderr)
    }
    return answer
  }
}
const pagesBounce = bouncing(() => spawnSync('/usr/bin/defaults', ['read', '-g', 'NSScrollViewRubberbanding'], { encoding: 'utf8', timeout: 5000 }))

/**
 * Why the captions of `job` are captured one frame to a picture; null when they need not be. Asked before the chunk's page opens, and
 * again with the scale of the `display`, which only the open page can tell (displayScale).
 *
 * Some captions can come out a little differently on a sheet, and are captured as they always were. Chrome only draws the part of
 * a page that changed since the frame before, and a sheet has no frame before it:
 *   - A caption with a scale of its own: its edges lie between two pixels.
 *   - A word that pops in while another line is on the screen, a second caption or a translation. Once its steps are too small to
 *     see, the word stays as it was last drawn, but for the part that lies where the other line changes.
 *   - What is cut off where the changed part ends, when the pictures have the scale of the display (at any other, every picture makes
 *     Chrome draw the whole page): a round corner of a moved box, between two pixels (subtitle's, plate's), on a Mac the shadow beside
 *     a word that changes its colour (karaoke's, outline's), and most of all the edge of a large letter that the part ends inside.
 * And when a layer lies between two pixels, how its edges come out depends on how far down the picture it is:
 *   - Any caption at a scale that is not whole (1440p).
 *   - The spoken word on a box one cannot see through, at 1080p: highlight-box's, and plate's when the plate is opaque. The word is
 *     scaled, and Chrome gives it a layer of its own where it may draw letters in sub-pixel colours: not on a Mac, and not at 4K.
 * And on a Mac where pages do not bounce (`bounces`), captions that are on together share a layer. A sheet gives each its own
 * (showCopies), and the letters of a second caption can come out up to 194 of 255 differently.
 * A Mac at 200 percent goes on sheets at 1080p too, but there each picture is taken until it comes out the same twice (captureSheets).
 * MONTAJ_CAPTION_SHEETS=0 in the environment turns sheets off, for every caption.
 */
export function whyNotSheets(job, display = null, bounces = pagesBounce) {
  const { componentPath = '', props, fps, frameStart, frameEnd, width, height, captureScale: scale = 2 } = job
  const style = basename(componentPath, '.jsx')
  if (process.env.MONTAJ_CAPTION_SHEETS === '0') return 'MONTAJ_CAPTION_SHEETS is 0'
  if (componentPath !== captionTemplatePath(style)) return 'not a built-in style'
  if (job.opaque || job.keyframes?.length || job.transitionTo) return 'an animated layer'
  if ((job.subframes ?? 1) > 1) return 'motion blur'
  if (!Number.isInteger(scale)) return 'a size between 1080p and 4K'
  if (width * scale % 2 || height * scale % 2) return 'an uneven canvas'
  if (frameEnd - frameStart > MAX_FRAMES) return `more than ${MAX_FRAMES} frames`
  const shown = props?.segments?.filter((s) => s.end * fps > frameStart && s.start * fps < frameEnd)
  if (!shown) return 'no list of its captions'
  if (shown.some((s) => (s.scale ?? 1) !== 1)) return 'a caption with a scale of its own'
  // Whether a frame of the chunk shows both, in the template's own arithmetic: captions that only touch are never on together.
  const together = (a, b) => {
    const from = Math.max(a.start, b.start)
    let frame = Math.max(frameStart, Math.floor(from * fps))
    while (frame / fps < from) frame++
    return a !== b && frame < frameEnd && frame / fps < Math.min(a.end, b.end)
  }
  const two = () => shown.some((a) => shown.some((b) => together(a, b)))
  if (POPS_IN.includes(style) && two()) return 'a word that pops in beside another line'
  const moved = shown.some((s) => s.offsetX || s.offsetY)
  const large = shown.some((s) => !((s.fontSize ?? props.fontSize ?? (style === 'accent' ? 168 : 0)) * Math.max(1, props.accentScale ?? 1) * scale <= LARGE_PX))
  const inParts = (moved && ['subtitle', 'plate'].includes(style)) || (process.platform === 'darwin' && ['karaoke', 'outline'].includes(style))
    || (large && (WORD_BY_WORD.includes(style) || (style === 'accent' && shown.some((s) => s.hero)) || two()))
  if (display === scale && inParts) return 'drawn in parts, at the scale of the display'
  const opaque = ({ plateOpacity, backgroundColor }) => plateOpacity >= 1 || (backgroundColor && !/^#[0-9a-f]{6}$/i.test(backgroundColor))
  const boxed = style === 'highlight-box' || (style === 'plate' && [props, ...shown].some(opaque))
  if (boxed && scale === 1 && process.platform !== 'darwin') return 'a spoken word on a box, between two pixels'
  if (!bounces()) return 'scroll bouncing is off on this Mac, or cannot be told'
  if (!hasUntile()) return 'ffmpeg cannot cut a picture apart, or did not say'
  // On a PC set to 125 or 150 percent a strip of whole page units can start between two of the display's pixels.
  if (display && display !== 1 && display !== 2) return 'a display set to neither 100 nor 200 percent'
  return null
}

/**
 * The strip of the canvas that holds pixel rows `y0` to `y1` and their margins, in page units, and how many fit one picture. It starts
 * and ends on an even pixel row: chroma is one value for two rows.
 */
export function planStrip({ y0, y1, height, scale }) {
  const step = scale % 2 ? 2 : 1
  const top = Math.floor((y0 - MARGIN_PX) / scale / step) * step
  const strip = Math.ceil((y1 + MARGIN_PX) / scale / step) * step - top
  if (top < 0 || top + strip > height) throw new Error('the captions reach the edge of the canvas')
  if (strip * 2 > height) throw new Error('the captions take more than half the canvas')
  return { top, strip, rows: Math.floor(height / strip) }
}

/**
 * What is drawn on a transparent screenshot: the `first` pixel row with anything on it and the `end`, the one after the last (`first` again
 * when nothing is), and `ink(least, y0, y1, x0, x1)`, whether a pixel on these rows, between these columns, is at least so opaque (of 255).
 * Chrome writes these PNGs without row filters (optimizeForSpeed), so what is empty is zeros. A PNG written some other way counts as drawn
 * all over, which captures the chunk one by one.
 */
export function readPicture(png, { width, height }) {
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20), rgba = png[24] === 8 && png[25] === 6
  if (w !== width || h !== height) throw new Error(`the page came back as ${w}x${h}, not ${width}x${height}`)
  if (!rgba) return { first: 0, end: h, ink: () => true }
  const data = []
  for (let at = 8; at < png.length;) {
    const size = png.readUInt32BE(at)
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') data.push(png.subarray(at + 8, at + 8 + size))
    at += size + 12
  }
  const stride = w * 4 + 1, none = Buffer.alloc(stride) // a row starts with the byte that names its filter
  const rows = inflateSync(Buffer.concat(data), { chunkSize: stride * h + 1 }) // in one piece, not in thousands of 16 KB
  const empty = (y) => rows.compare(none, 0, stride, y * stride, (y + 1) * stride) === 0
  let first = 0, end = h
  while (first < h && empty(first)) first++
  while (end > first && empty(end - 1)) end--
  const ink = (least, y0, y1, x0 = 0, x1 = w) => {
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(h, Math.ceil(y1)); y++) {
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, Math.ceil(x1)); x++) if (rows[y * stride + 4 * x + 4] >= least) return true
    }
    return false
  }
  return { first, end, ink }
}

/**
 * In the page: steps through frames `from` to `to` and adds a copy of what the page shows at each to `copies`. Each frame is set
 * once and in order, as in every capture: a plate, for one, measures its text when it first appears. Frames that show the same
 * share a copy.
 *
 * What Chrome shows of a word that pops in depends on the frames before, so such a word carries three sizes, for showCopies:
 *   - `placed`: its size when Chrome last worked out its place, which is when it appears and at its first fade after that. A box
 *     that is scaled then goes on a whole pixel, one at its full size may lie between two, and there it stays while only its size
 *     changes.
 *   - `drawn`: its size when it was last drawn. Outside a fade a small step is not: one of 0.0001 or less that moves the word's
 *     corner by 0.01 of a pixel or less. That is one of the display's pixels, `px` to a page unit, whatever the scale of the
 *     pictures. When that is another scale, every picture makes Chrome work out the places again, so a word that lies between two
 *     pixels is drawn when it gets to its full size, and when it leaves it.
 *   - `size`: its size in this frame, in single precision, as Chrome has it.
 * And whatever has faded is marked (`fades`).
 */
async function copyFrames(copies, { from, to, px }) {
  const root = document.getElementById('root'), f = Math.fround
  // Worked out as Chrome does, in single precision: at 600 pixels from the page's corner a hundredth is not told from 0.00994.
  const isDrawn = (word, a, b) => {
    if (Math.abs(a - b) > f(1e-4)) return true
    const box = word.getBoundingClientRect(), caption = [...root.firstElementChild.children].find((c) => c.contains(word)).getBoundingClientRect()
    const [x, y] = getComputedStyle(word).transformOrigin.split(' ').map((v) => Math.round(parseFloat(v) * px * 128) / 128)
    // Across and down: where the caption starts, how far into it the word does, and how far into the word is the point that stays.
    const axes = [[caption.left, box.left + box.width / 2, x], [caption.top, box.bottom, y]].map(([start, still, into]) => [start * px, (still - start) * px - into, into])
    if (px !== devicePixelRatio && (a === 1) !== (b === 1) && axes.some(([, word]) => Math.abs(word - Math.round(word)) > 1 / 128)) return true
    // Where the word's corner is at a size. Its place is a whole pixel of its caption.
    const corner = ([start, word, into], size) => f(f(start + Math.round(word)) + f(into - f(into * size)))
    return axes.some((axis) => Math.abs(corner(axis, a) - corner(axis, b)) > f(0.01))
  }
  const remember = () => {
    for (const word of root.querySelectorAll('[style*="scale("]')) {
      const { dataset, textContent: text, style: { opacity } } = word
      const size = f(word.attributeStyleMap.get('transform').toMatrix().a), drawn = Number(dataset.drawn)
      if (dataset.text !== text || (opacity !== '1' && !dataset.fades)) Object.assign(dataset, { text, placed: size, drawn: size, fades: '' })
      else if (dataset.opacity !== opacity || (size !== drawn && isDrawn(word, drawn, size))) dataset.drawn = size
      Object.assign(dataset, { size, opacity })
    }
    for (const { dataset, style } of root.querySelectorAll('[style*="opacity"]')) if (style.opacity !== '1') dataset.fades = 'yes'
  }
  if (!copies.length) remember() // the page opens at the video's first frame
  for (let frame = from; frame < to; frame++) {
    await window.__setFrame(frame)
    if (document.fonts.status === 'loading') throw new Error('a font is still loading')
    remember()
    const copy = root.firstElementChild.cloneNode(true), before = copies.at(-1)
    copies.push(before?.isEqualNode(copy) ? before : copy)
  }
}

/**
 * In the page: shows `copies` number `from` to `to` in place of the captions. With a `strip`, one under the other, each cut to the
 * strip of the canvas that starts at `top`; without, over each other where they are. Returns where something must be drawn, or null when
 * it shows no caption: how much of it has faded in (`seen`), its rows and its columns. A line of text is looked for in pieces, each one to two
 * times as wide as the line is high, from its middle to three quarters of its height, where every letter has a part. Whatever else is drawn by
 * itself (phrase's rule) is looked for in its middle. The rim is left out, for the shadow of what is beside it can lie there. So is what draws
 * nothing: blank text (spaces, a mark for the direction), a word that is not there yet (hidden, or no larger than 2 pixels), and whatever has
 * faded to less than a twentieth.
 *
 * A copy must come out as the page draws its frame, pixel for pixel. Chrome draws a page in layers and a layer in tiles, and how
 * the edge of a box or a shadow comes out depends on where it lies in its layer. So a copy gets the layers the page has:
 *   - A box stands for the page: as large as the canvas, cut at its edge, and what `position: fixed` is measured from.
 *   - Only the captions are visible. A visible box counts to a layer even when it draws nothing.
 *   - A caption that is not moved gets a transform that moves nothing, as Chrome gives a fixed box. It is not cut before that.
 *   - On a Mac each caption gets a box (`apart`): a page bounces there, and a fixed box is a layer of its own. Not without a strip:
 *     hundreds of layers can take more memory than Chrome has for a page, and it leaves out what does not fit.
 *   - In a strip a box is moved by a transform that is not flat (1px of depth changes nothing else). By a flat one, the boxes of a
 *     picture would share a layer.
 *   - A word that pops in has the size it was placed at until Chrome has worked out its place (elementFromPoint() makes it do so),
 *     then the size it was drawn at until it is drawn, then the size it has. Chrome skips that last step again, or draws it, as it
 *     did on the page: past the edge of the canvas it draws some it skips elsewhere. Without a strip it has that size at once: the
 *     rows it is on do not depend on it, and each step draws all the copies once more.
 *   - What has faded (`fades`) is faded until then too. Chrome draws it as a group of its own, and does so at full opacity from then
 *     on. In a group the place of a letter is worked out from another corner, so its last digit can come out differently, and with it
 *     the quarter of a pixel the letter is drawn on. Not when the display's scale (`px`) is not the pictures': there every picture
 *     makes Chrome work that out again, and what is at full opacity is no group any more.
 */
async function showCopies(copies, { from, to, width, height, top, strip, apart, px }) {
  const box = (css, ...inside) => {
    const el = document.createElement('div')
    el.style.cssText = `position:absolute;left:0;top:0;width:${width}px;height:${height}px;${css}`
    el.append(...inside)
    return el
  }
  const place = strip ? `translate3d(0px, ${-top}px, 1px)` : 'translate(0px, 0px)'
  const page = (...captions) => box(`overflow:clip;transform:${place}`, ...captions)
  const sheet = document.createElement('div')
  sheet.id = 'caption-sheet'
  sheet.style.visibility = 'hidden'
  let last = null
  copies.slice(from, to).forEach((copy, i) => {
    if (!copy.childElementCount || (!strip && copy === last)) return
    last = copy
    const captions = [...copy.cloneNode(true).children]
    for (const { style } of captions) {
      style.visibility = 'visible'
      style.transform ||= 'translate(0px, 0px)'
      if (!strip) style.position = 'absolute'
    }
    sheet.append(box(`top:${i * strip}px;height:${strip || height}px;overflow:hidden`, ...(apart ? captions.map((c) => page(c)) : [page(...captions)])))
  })
  const words = strip ? [...sheet.querySelectorAll('[style*="scale("]')] : []
  const faded = strip && px === devicePixelRatio ? [...sheet.querySelectorAll('[data-fades="yes"]')].filter(({ style }) => style.opacity === '1') : []
  const resize = (size) => words.forEach(({ style, dataset }) => { style.transform = `scale(${dataset[size]})` })
  const fade = (opacity) => faded.forEach(({ style }) => { style.opacity = opacity })
  resize('placed')
  fade(0.5)
  document.getElementById('caption-sheet')?.remove()
  document.getElementById('root').style.opacity = '0'
  document.body.append(sheet)
  if (words.length || faded.length) document.elementFromPoint(0, 0)
  fade(1)
  resize('drawn')
  if (words.some(({ dataset }) => dataset.drawn !== dataset.size)) {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    resize('size')
  }
  if (sheet.querySelector('canvas, video, img, svg, iframe, [style*="url("]') || document.getAnimations().length) throw new Error('the captions hold more than text')
  const places = [], range = document.createRange(), nodes = document.createTreeWalker(sheet)
  while (nodes.nextNode()) {
    const node = nodes.currentNode
    if (node.firstChild || node.data?.search(/[^\p{Z}\p{C}]/u) === -1) continue
    let seen = 1
    for (let el = node.data ? node.parentElement : node; el !== sheet; el = el.parentElement) seen *= el.style.visibility === 'hidden' ? 0 : el.style.opacity || 1
    if (seen < 0.05) continue
    range.selectNode(node)
    // A line written in two directions has a box for each part, and one can be a space. Beside the canvas nothing is drawn.
    for (const line of Object.values(Object.groupBy(range.getClientRects(), ({ top }) => top))) {
      const left = Math.max(0, Math.min(...line.map((part) => part.left))), wide = Math.min(width, Math.max(...line.map((part) => part.right))) - left
      const { top, height: high } = line[0]
      if (wide <= 2 || high <= 2) continue
      const size = node.data ? high : wide, rim = Math.min(wide, size) / 4, pieces = Math.floor((wide - 2 * rim) / size) || 1
      const at = (i) => left + rim + (wide - 2 * rim) * i / pieces
      for (let i = 0; i < pieces; i++) places.push([seen, top + high / 2, top + high * 3 / 4, at(i), at(i + 1)])
    }
  }
  return sheet.childElementCount ? places : null
}

/** In the page: how many font faces are loaded. */
function fontsLoaded() {
  return [...document.fonts].filter((f) => f.status === 'loaded').length
}

/**
 * In the page: how many of the display's pixels a page unit is. Chrome lays a page out in those, whatever the scale of its pictures
 * (devicePixelRatio), and shrinks or enlarges that for a picture. A border is at least one of them wide.
 */
function displayScale() {
  const line = document.createElement('div')
  line.style.border = '0.01px solid'
  document.body.append(line)
  const width = parseFloat(getComputedStyle(line).borderTopWidth)
  line.remove()
  return 1 / width
}

/**
 * Captures the chunk's captions, many frames to a picture, into the ffmpeg `sinkFor(sheet)` starts, with the `screenshot`
 * options of every other capture. `frameDone(i)` hears of each frame once ffmpeg has it. Returns false, with nothing done yet, when
 * the display rules it out, and throws when the captions turn out to.
 */
export async function captureSheets(page, job, { screenshot, sinkFor, frameDone, log }) {
  const display = await page.evaluate(displayScale), why = whyNotSheets(job, display)
  if (why) {
    log(`one frame to a picture (${why})`)
    return false
  }
  const { width, height, frameStart, frameEnd, captureScale: scale = 2 } = job
  const px = (css) => css * scale
  const total = frameEnd - frameStart
  const copies = await page.evaluateHandle(() => [])
  const here = { width, height, px: display, apart: process.platform === 'darwin' }
  // At 1080p on a Mac's display of 200 percent, Chrome now and then draws the same page a little differently, one frame to a picture or
  // many: one column of pixels, by up to 5 of 255. There every picture is taken until it comes out the same twice.
  const wavers = process.platform === 'darwin' && display > scale
  // Of a page that changed Chrome first draws what is in view. page.screenshot() brings the page to the front each time, which on a Mac
  // shrinks its view to the window, and then makes the view as large as the page. If Chrome shows the changed page just then, the rest of it
  // can be missing in the picture. So the page is not brought to the front (it is the only one at work here), and whatever else made its
  // view smaller, it gets the page's size before each change. Not where every picture has to come out the same twice: there Chrome would
  // first draw all that is in view at the display's scale, and for `clean` that takes it longer than a picture per frame does.
  if (!wavers) page.bringToFront = async () => {}
  const show = async (from, to, top, strip) => {
    if (!wavers) await page.setViewport(page.viewport())
    return page.evaluate(showCopies, copies, { from, to, top, strip, ...here })
  }
  // The second frame after the change is on the screen, as in captureChunkFrames.
  const shoot = async () => {
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
    return page.screenshot(screenshot)
  }

  // A picture of copies `from` to `to`, and the rows with anything on it. `twice`: it counts once it has come out the same twice in a row, each
  // time from copies put in anew. Something must be drawn at every place the page names, and nothing when it shows no caption.
  let nothing = null // §392(c): a picture with nothing on it is taken once
  let fonts = null // how many were loaded when the strip was found
  const take = async (from, to, twice, { top = 0, strip = 0 } = {}) => {
    const places = await show(from, to, top, strip)
    if (!places && nothing) return nothing
    let png = await shoot()
    for (let same = !places || !twice, tries = 1; !same; tries++) {
      if (tries > 5) throw new Error('a picture never came out the same twice')
      await show(from, to, top, strip)
      const again = await shoot()
      same = Buffer.compare(again, png) === 0
      png = again
    }
    if (fonts !== null && await page.evaluate(fontsLoaded) !== fonts) throw new Error('a font arrived late')
    const { first, end, ink } = readPicture(png, { width: px(width), height: px(height) })
    // Drawn is what is a quarter as opaque as it should be: the shadow of the next line is less.
    if (places ? places.some(([seen, ...place]) => !ink(seen * 64, ...place.map(px))) : first < end) throw new Error('a picture does not show what the page does')
    // What reaches this near to a cut is more than was measured, and would be cut or leave its colour on the next strip.
    for (let y = 0; strip && y + px(strip) <= px(height); y += px(strip)) {
      if (ink(1, y, y + MARGIN_PX / 2) || ink(1, y + px(strip) - MARGIN_PX / 2, y + px(strip))) throw new Error('the captions reach past their strip')
    }
    const picture = { png, first, end }
    if (!places) nothing = picture
    return picture
  }

  let y0 = Infinity, y1 = -Infinity
  for (let from = 0; from < total; from += MEASURE_FRAMES) {
    const to = Math.min(from + MEASURE_FRAMES, total)
    await page.evaluate(copyFrames, copies, { from: frameStart + from, to: frameStart + to, px: display })
    const { first, end } = await take(from, to, true)
    if (first < end) { y0 = Math.min(y0, first); y1 = Math.max(y1, end) }
  }
  fonts = await page.evaluate(fontsLoaded)
  // Nothing drawn in the whole chunk: any strip will do.
  if (y1 < y0) y0 = y1 = px(height) / 2
  const { top, strip, rows } = planStrip({ y0, y1, height, scale })
  log(`${rows} frames to a picture`)

  const sink = sinkFor({ rows, strip: px(strip), top: px(top), width: px(width), height: px(height), frames: total })
  for (let from = 0; from < total; from += rows) {
    const { png } = await take(from, from + rows, wavers, { top, strip })
    await sink.write(png)
    for (let i = from; i < Math.min(from + rows, total); i++) frameDone(i)
  }
  return true
}

/**
 * ffmpeg's half: each picture is cut into its `rows` strips, the rows the last picture has left over are dropped, and each strip
 * goes back in its place on the empty canvas. The colours are converted once per picture; MARGIN_PX keeps that exact.
 * pad's colour goes without its name: `color=black` in a command line is how the final encode is told from a chunk's
 * (test/render-fail-line.test.mjs).
 */
export function sheetFilter({ rows, strip, top, width, height, frames }) {
  return `format=yuva420p,crop=${width}:${rows * strip}:0:0,untile=1x${rows},select='lt(n,${frames})',pad=${width}:${height}:0:${top}:black@0`
}
