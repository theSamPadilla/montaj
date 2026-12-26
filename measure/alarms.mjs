// usage: node alarms.mjs <checkout> <minutes> [seed]   Do the checks of each picture turn away what is right? Random captions of every built-in style on sheets (captureSheets as it is):
// words, signs, other scripts, fonts, weights, sizes, spacing, colours one can see through, places. Counts the chunks a check turned away, and prints each.
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as L from './lib.mjs'
const [dir, minutes, seed = '1'] = process.argv.slice(2), { say } = L, FRAMES = 24
const E = await L.engine(dir)
const { captureSheets, whyNotSheets } = await import(pathToFileURL(join(E.R, 'caption-sheet.js')).href)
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
    if (/^a picture does not show|^the captions reach past|^a picture never came/.test(what)) { chunks++; turned++; add(by, what); say(`RESULT TURNED AWAY | ${style} ${scale}x | ${what} | ${say2(segments)}`) }
    else { other++; add(old, what) }
  } finally {
    await page?.close().catch(() => {})
    if (job.workDir) E.cleanupBundle(job.workDir)
  }
}
say(`RESULT ALARMS | ${process.platform} | seed ${seed} | ${chunks} chunks of ${FRAMES} frames on sheets, ${pictures} pictures | turned away by a check: ${turned} ${JSON.stringify(by)} | not on sheets for another reason: ${JSON.stringify(old)}`)
await w.close()
process.exit(0)
