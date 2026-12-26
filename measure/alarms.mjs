// usage: node alarms.mjs <checkout> <minutes> [seed]   Do the checks of each picture turn away what is right? Random captions of every built-in style on sheets (captureSheets as it is):
// words, signs, other scripts, fonts, weights, sizes, spacing, colours one can see through, places. Counts the chunks a check turned away, and prints each.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateSync, inflateSync } from 'node:zlib'
import * as L from './lib.mjs'
const [dir, minutes, seed = '1'] = process.argv.slice(2), { say } = L, FRAMES = 24
const E = await L.engine(dir)
// The file as it is, but where a picture is turned away the error carries what was looked for and the picture.
const file = join(E.R, 'caption-sheet.js'), code = readFileSync(file, 'utf8'), line = /    if \(places \? places\.some.*? : first < end\) throw new Error\('a picture does not show what the page does'\)\n/s
if (!line.test(code)) throw new Error('the check is not where it was')
writeFileSync(join(E.R, 'caption-sheet.probe.js'), code.replace(line, (all) => `    if (places?.length) { const missing = places.filter(([seen, ...place]) => !ink(seen * 64, ...place.map(px))); if (missing.length) throw Object.assign(new Error('a picture does not show what the page does'), { missing, png, strip }) }\n${all}`))
const { captureSheets, whyNotSheets } = await import(pathToFileURL(join(E.R, 'caption-sheet.probe.js')).href)
/** In the page: each text of the sheet, its boxes and its look. */
const texts = () => {
  const out = [], range = document.createRange(), nodes = document.createTreeWalker(document.getElementById('caption-sheet'))
  while (nodes.nextNode()) {
    const node = nodes.currentNode
    if (node.firstChild || !node.data) continue
    range.selectNode(node)
    const { fontSize, fontWeight, fontFamily, color } = getComputedStyle(node.parentElement)
    out.push({ text: node.data, look: `${fontSize} ${fontWeight} ${fontFamily.slice(0, 40)} ${color}`, boxes: [...range.getClientRects()].map((r) => [r.left, r.top, r.right, r.bottom].map((v) => +v.toFixed(1))) })
  }
  return out
}
/** A part of a picture, as a small PNG in base64, on a dark ground, and the highest opacity in it. */
function cut(png, [x0, y0, x1, y1]) {
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20), data = []
  for (let at = 8; at < png.length;) { const size = png.readUInt32BE(at); if (png.toString('latin1', at + 4, at + 8) === 'IDAT') data.push(png.subarray(at + 8, at + 8 + size)); at += size + 12 }
  const all = inflateSync(Buffer.concat(data)), clamp = (v, max) => Math.max(0, Math.min(max, Math.round(v)))
  const [a, b, c, d] = [clamp(x0, w), clamp(y0, h), clamp(x1, w), clamp(y1, h)], W = c - a, H = d - b, out = Buffer.alloc((W * 3 + 1) * H)
  let most = 0
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const from = (b + y) * (w * 4 + 1) + 1 + (a + x) * 4, alpha = all[from + 3], to = y * (W * 3 + 1) + 1 + x * 3
    most = Math.max(most, alpha)
    for (let k = 0; k < 3; k++) out[to + k] = Math.round((all[from + k] * alpha + 90 * (255 - alpha)) / 255)
  }
  const chunk = (type, body) => { const buf = Buffer.alloc(12 + body.length); buf.writeUInt32BE(body.length, 0); buf.write(type, 4, 'latin1'); body.copy(buf, 8); buf.writeUInt32BE(crc(buf.subarray(4, 8 + body.length)), 8 + body.length); return buf }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(W, 0); head.writeUInt32BE(H, 4); head[8] = 8; head[9] = 2
  return { most, png: W && H ? Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(out)), chunk('IEND', Buffer.alloc(0))]).toString('base64') : '' }
}
function crc(buf) { let c = -1; for (const v of buf) { c ^= v; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0) } return (c ^ -1) >>> 0 }
const missingWords = {}
let shown = 0
let state = Number(seed) * 7919 + 1
const rnd = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
const pick = (list) => list[Math.floor(rnd() * list.length)], some = (p, a, b) => (rnd() < p ? a() : b)
const WORDS = 'the small garden behind old station opens at seven and first people to arrive are always ones with longest list of things carry home before rain starts again I a it is jumpy quickly 7 2026 10% $5 don\u2019t it\u2019s we\u2019ll e-mail well- (maybe) \u201Cyes\u201D no! why? so, then. wait\u2026'.split(' ')
const OTHERS = ['\u05D4\u05D2\u05DF \u05E0\u05E4\u05EA\u05D7', '\u0627\u0644\u062D\u062F\u064A\u0642\u0629', '\u516C\u5712\u306F\u4E03\u6642\u306B', '\u6253\u5F00\u82B1\u56ED', '\uC815\uC6D0\uC774', '\u092C\u0917\u0940\u091A\u093E', '\u0441\u0430\u0434', '\u{1F389}', '\u2764\uFE0F', '\u2014', '-', '&']
const FAMILIES = [undefined, undefined, '"Bebas Neue"', 'Oswald', '"Playfair Display"', '"Caveat"', 'sans-serif', 'serif', 'monospace', 'cursive']
const GOOGLE = { '"Bebas Neue"': 'Bebas+Neue', 'Oswald': 'Oswald:wght@200..700', '"Playfair Display"': 'Playfair+Display:wght@400..900', '"Caveat"': 'Caveat:wght@400..700' }
/** A caption of a few words, with a look of its own. */
function caption(id, start, seconds) {
  const texts = Array.from({ length: 1 + Math.floor(rnd() * 7) }, () => (rnd() < 0.12 ? pick(OTHERS) : pick(WORDS))), each = seconds / texts.length
  const words = texts.map((word, i) => ({ word, start: +(start + i * each).toFixed(3), end: +(start + (i + 1) * each).toFixed(3), ...(rnd() < 0.12 ? { accent: pick(['serif', 'script', 'sans']) } : {}), ...(rnd() < 0.08 ? { color: '#7dd3fc' } : {}) }))
  const fontFamily = pick(FAMILIES)
  return { id, start, end: +(start + seconds).toFixed(3), text: texts.join(' '), words,
    ...(fontFamily ? { fontFamily, ...(GOOGLE[fontFamily] ? { googleFonts: [GOOGLE[fontFamily]] } : {}) } : {}),
    ...some(0.8, () => ({ fontSize: Math.round(18 * 9 ** rnd()) }), {}), ...some(0.6, () => ({ fontWeight: pick([100, 200, 300, 400, 500, 700, 900]) }), {}),
    ...some(0.3, () => ({ letterSpacing: pick(['-0.05em', '0.05em', '0.2em', '0.4em']) }), {}), ...some(0.3, () => ({ textTransform: pick(['uppercase', 'lowercase']) }), {}), ...some(0.3, () => ({ textAlign: pick(['left', 'right']) }), {}),
    ...some(0.3, () => ({ lineHeight: pick([0.8, 1, 1.6]) }), {}), ...some(0.2, () => ({ color: pick(['#ffffff80', 'rgba(255,220,0,0.35)', '#111111']) }), {}), ...some(0.5, () => ({ offsetX: +(rnd() * 20 - 10).toFixed(3), offsetY: +(rnd() * 40 - 30).toFixed(3) }), {}),
    ...(rnd() < 0.2 ? { ink: 'dark' } : {}) }
}
const say2 = (s) => JSON.stringify(s.map(({ words, start, end, id, ...x }) => x))
let w = await E.launchWorkerBrowser({ needsGoogleFonts: true, gpuCompositing: false })
const end = Date.now() + Number(minutes) * 60000, by = {}, old = {}
let chunks = 0, pictures = 0, turned = 0, other = 0, n = 0
const add = (o, k) => { o[k] = (o[k] ?? 0) + 1 }
while (Date.now() < end) {
  const style = L.STYLES[n % L.STYLES.length], scale = n % 20 < 10 ? 1 : 2, pops = ['pop', 'word-by-word'].includes(style)
  n++
  const segments = [caption('a', 0, 0.8)]
  if (!pops && rnd() < 0.35) segments.push({ id: 't', start: 0, end: 0.8, lang: 'es', translationOf: ['a'], text: 'el jard\u00EDn abre a las siete', ...some(0.5, () => ({ fontSize: Math.round(18 * 6 ** rnd()) }), {}) })
  if (!pops && rnd() < 0.35) segments.push({ ...caption('b', 0.1, 0.6), lane: 1 })
  const job = await L.makeJob(E, { style, segments, frames: FRAMES, scale, id: `r${n}` })
  let page
  try {
    const why = whyNotSheets(job, 1)
    if (why) { add(old, why); continue }
    page = await L.openPage(E, w, job)
    let left = null
    const ways = await captureSheets(page, job, { screenshot: E.screenshotOptionsFor(job), sinkFor: () => ({ write: async () => { pictures++ } }), frameDone() {}, log(m) { if (m.startsWith('one frame')) left = m } })
    if (!ways) { add(old, left); continue }
    chunks++
  } catch (e) {
    const what = String(e?.message ?? e).split('\n')[0]
    if (/^a picture does not show|^the captions reach past|^a picture never came/.test(what)) {
      chunks++; turned++; add(by, what); say(`RESULT TURNED AWAY | ${style} ${scale}x | ${what} | ${say2(segments)}`)
      if (e.missing) {
        const all = await page.evaluate(texts), told = new Set()
        for (const [seen, y0, y1, x0, x1] of e.missing) {
          const it = all.find(({ boxes }) => boxes.some(([l, t, r, b]) => t <= y0 && y1 <= b + 0.1 && Math.min(...boxes.map((v) => v[0])) <= x0 + 0.1 && x1 <= Math.max(...boxes.map((v) => v[2])) + 0.1))
          const key = `${it?.text}`
          if (told.has(key)) continue
          told.add(key); add(missingWords, key)
          const { most } = cut(e.png, [x0 * scale, y0 * scale, x1 * scale, y1 * scale]), [l, t, r, b] = it?.boxes[0] ?? [x0, y0, x1, y1]
          say(`RESULT   missing: ${JSON.stringify(it)} | rows ${y0.toFixed(1)} to ${y1.toFixed(1)}, columns ${x0.toFixed(1)} to ${x1.toFixed(1)} | seen ${seen}, most opaque there ${most} of 255${e.strip ? ', on a sheet' : ', on the picture of the strip'}`)
          if (shown++ < 24) say(`PICTURE ${process.platform}-${n} ${cut(e.png, [(l - 20) * scale, (t - 10) * scale, (Math.min(r, l + 500) + 20) * scale, (b + 10) * scale]).png}`)
        }
      }
    }
    else { other++; add(old, what) }
  } finally {
    await page?.close().catch(() => {})
    if (job.workDir) E.cleanupBundle(job.workDir)
  }
}
say(`RESULT ALARMS | ${process.platform} | seed ${seed} | ${chunks} chunks of ${FRAMES} frames on sheets, ${pictures} pictures | turned away by a check: ${turned} ${JSON.stringify(by)} | not on sheets for another reason: ${JSON.stringify(old)} | words that were missed: ${JSON.stringify(missingWords)}`)
await w.close()
process.exit(0)
