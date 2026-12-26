// usage: node compare.mjs <before> <after> <scale> <frames> [slow|more|two|hero <chunks> [<from> <to>]|fonts [part of a name|of another]]   Every caption style through both engines: the packets of both files, and for packets that
// differ the pixels behind them. The unchanged checkout is the reference, twice: as it is, and in a Chrome that draws whole tiles. As it is, Chrome draws only
// the part of a tile that changed, over what the tile held, and at the rim of that part a value can come out a little differently.
import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import * as L from './lib.mjs'
const [before, after, scaleArg, framesArg] = process.argv.slice(2)
const SCALE = scaleArg === '4/3' ? 4 / 3 : Number(scaleArg), FR = Number(framesArg), { say } = L
const A = await L.engine(before), B = await L.engine(after)
const SETS = {
  'in its place': (t) => L.track(t),
  'moved': (t) => L.track(t, { offsetX: 3.1728395, offsetY: -12.4074074 }),
  'two at once, translated, own font, emoji, right-to-left': (t) => L.mixed(t),
  'moved and larger': (t) => L.track(t, { offsetX: 7.3, offsetY: -21.7, scale: 1.35 }),
}
// The two styles whose word pops in take one picture a frame while two lines are on the screen, so for them the third set's captions are also tried one at a time.
const POPS_IN = ['word-by-word', 'pop'], ALONE = 'one at a time, own font, emoji, right-to-left'
SETS[ALONE] = (t) => L.mixed(t).filter((s) => !s.translationOf && !s.lane)
const FLAGS = process.env.MORE_ARGS ?? '' // of the display
const open = async (E, more = '') => { process.env.MORE_ARGS = [FLAGS, more].filter(Boolean).join(' '); try { return await E.launchWorkerBrowser({ needsGoogleFonts: true, gpuCompositing: false }) } finally { delete process.env.MORE_ARGS } }
const wa = await open(A), wb = await open(B), wc = await open(A, '--disable-partial-raster')
const run = (args) => { const r = spawnSync(A.FFMPEG, ['-v', 'error', ...args], { maxBuffer: 1 << 30 }); if (r.status !== 0) throw new Error(String(r.stderr)); return r.stdout }
const packets = (mkv) => String(run(['-i', mkv, '-map', '0:v', '-c', 'copy', '-f', 'framemd5', '-'])).split('\n').filter((l) => l && !l.startsWith('#software'))
const frame = (mkv, k) => run(['-i', mkv, '-vf', `select='eq(n,${k})'`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuva420p', '-'])
const only = (l) => l.filter((x) => !x.startsWith('#'))
/** What a value of a frame adds to the picture below it, over black and over white: the value and its alpha together. */
function laid(f, i, w, h) {
  const n = w * h, chroma = i >= n && i < n * 1.5
  if (!chroma) { const j = i % (n * 1.5), a = f[n * 1.5 + j] / 255; return [f[j] * a, (f[j] - 255) * a] }
  const j = (i - n) % (n / 4), at = n * 1.5 + 2 * Math.floor(j / (w / 2)) * w + 2 * (j % (w / 2)), a = (f[at] + f[at + 1] + f[at + w] + f[at + w + 1]) / 4 / 255
  return [f[i] * a, (f[i] - 255) * a]
}
/** What differs between two files: which frames, the largest difference of any value in them (also as laid on a picture) and how many values. */
function against(a, b) {
  const pa = only(packets(a)), pb = only(packets(b)), off = pa.map((l, i) => (l === pb[i] ? -1 : i)).filter((i) => i >= 0)
  let worst = 0, values = 0, laidOn = 0
  const where = [], w = off.length ? Number(/#dimensions 0: (\d+)x/.exec(packets(a).join('\n'))[1]) : 0
  for (const k of off) {
    const x = frame(a, k), y = frame(b, k), h = y.length / w / 2.5
    let most = 0, n = 0, x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1
    for (let i = 0; i < y.length; i++) {
      const d = Math.abs(x[i] - y[i])
      if (!d) continue
      n++
      if (d > most) most = d
      const p = laid(x, i, w, h), q = laid(y, i, w, h)
      laidOn = Math.max(laidOn, Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]))
      if (i < w * h) { const r = Math.floor(i / w), c = i % w; x0 = Math.min(x0, c); x1 = Math.max(x1, c); y0 = Math.min(y0, r); y1 = Math.max(y1, r) }
    }
    values += n
    worst = Math.max(worst, most)
    where.push(`${k}: ${n} by up to ${most}${x1 < 0 ? '' : ` in x ${x0}..${x1} y ${y0}..${y1}`}`)
  }
  return { frames: pa.length, other: pb.length, off, worst, values, laidOn, where }
}
const text = (r) => `${r.off.length} frames differ${r.off.length ? `, largest ${r.worst}, ${r.values} values, ${r.laidOn.toFixed(2)} on a picture` : ''}`

const ONLY_SLOW = process.argv[6] === 'slow'
const PAIRS = ['new against today', 'new against today with whole tiles', 'today against today with whole tiles']
const add = (t, rs) => rs.forEach((r, i) => { const s = t[i] ??= { frames: 0, off: 0, worst: 0, values: 0, laidOn: 0 }; s.frames += r.frames; s.off += r.off.length; s.worst = Math.max(s.worst, r.worst); s.values += r.values; s.laidOn = Math.max(s.laidOn, r.laidOn) })
const OWN = 'as a style of the project\'s own'
let looks = 0
const taken = {}
process.on('exit', () => say(`RESULT WAYS ${scaleArg}x ${process.platform} ${FLAGS} | chunks ${JSON.stringify(taken)}`))
async function pair(style, what, job, ...tallies) {
  let log = '', n = 0
  const font = () => { for (const l of log.split('\n')) if (/font/i.test(l)) say(`RESULT   ${style} | ${what} | says: ${l.slice(0, 200)}`) }
  const write = process.stderr.write
  process.stderr.write = (s) => { log += s; return true }
  const b = (await B.renderChunk(wb, { ...job, componentPath: job.componentPath.replace(A.R, B.R), outputPath: job.outputPath.replace('.mkv', '-new.mkv') }, { onFrame: () => n++, threads: 2 })).webmPath
  const a = (await A.renderChunk(wa, job, { threads: 2 })).webmPath
  const c = ONLY_SLOW ? null : (await A.renderChunk(wc, { ...job, outputPath: job.outputPath.replace('.mkv', '-whole.mkv') }, { threads: 2 })).webmPath
  process.stderr.write = write
  font()
  const rs = c ? [against(b, a), against(b, c), against(a, c)] : [against(b, a)]
  for (const t of tallies) add(t, rs)
  const ways = [...log.matchAll(/: (\d+ frames? to a picture|one frame to a picture[^\n]*)\n/g)].map((m) => m[1]), way = ways.join(', then ')
  if (ways.length > 1) say(`RESULT   ${style} | ${what} | DID NOT STAY ON SHEETS: ${way}`)
  const kind = ways.length > 1 ? 'turned back' : /^\d/.test(way) ? 'on sheets to the end' : 'one frame to a picture from the start'
  taken[kind] = (taken[kind] ?? 0) + 1
  const heads = (f) => packets(f).filter((l) => l.startsWith('#')).join()
  say(`RESULT ${scaleArg}x | ${style} | ${what} | ${way} | frames ${rs[0].frames} and ${rs[0].other}, counted ${n}${heads(a) === heads(b) ? '' : ' | HEADS DIFFER'} | ${rs.map((r, i) => `${PAIRS[i]}: ${text(r)}`).join(' | ')}`)
  if ((/a built-in style/.test(way) || !way) && what !== OWN) throw new Error(`${style}, ${what}: went ${way}`)
  if (rs[0].off.length) {
    for (const [i, r] of rs.entries()) if (r.off.length) say(`RESULT   ${style} | ${what} | ${PAIRS[i]} | frame ${r.where.slice(0, 12).join('; ')}`)
    const at = rs[0].where.findIndex((l) => l.includes(`up to ${rs[0].worst} in x`))
    if (rs[0].worst > 3 && at >= 0 && looks++ < 6) {
      const k = rs[0].off[at], [, x0, x1, y0, y1] = / x (\d+)\.\.(\d+) y (\d+)\.\.(\d+)/.exec(rs[0].where[at]).map(Number)
      const crop = `crop=${Math.min(x1 - x0 + 24, 700) & ~1}:${Math.min(y1 - y0 + 24, 300) & ~1}:${Math.max(0, x0 - 10) & ~1}:${Math.max(0, y0 - 10) & ~1}`
      for (const [name, f] of [['new', b], ['today', a], ...(c ? [['anew', c]] : [])]) (run(['-i', f, '-vf', `select='eq(n,${k})',${crop},format=rgba`, '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', '-']).toString('base64').match(/.{1,3000}/g)).forEach((t, j) => say(`LOOK ${style} ${what} ${k} ${name} ${j} ${t}`))
    }
  }
  for (const f of [a, b, c]) if (f) rmSync(f, { force: true })
}

// What the sets above leave out: accent's hero block (all its words from the first frame, each hidden until it is spoken), dark ink, capitals,
// other alignments, captions without an id, and one chunk of more than 240 frames.
if (process.argv[6] === 'two') {
  const two = 'two at once, translated, own font, emoji, right-to-left', all = []
  for (const style of L.STYLES) {
    const job = await L.makeJob(A, { style, segments: SETS[two](FR / 30 + 1), frames: FR, scale: SCALE })
    await pair(style, two, job, all)
    A.cleanupBundle(job.workDir)
  }
  say(`RESULT TOTAL ${scaleArg}x ${process.platform} | two at once | ${all[0].frames} frames | ${all.map((r, i) => `${PAIRS[i]}: ${r.off} differ, largest ${r.worst} of 255, values ${r.values}`).join(' | ')}`)
  await Promise.all([wa, wb, wc].map((w) => w.close()))
  process.exit(0)
}
// Words whose letters reach past their box, always the same ones in the same order.
let seed = 20261226
const random = (from, to) => { seed = (seed * 1103515245 + 12345) % 2147483648; return from + (to - from) * seed / 2147483648 }
const WORDS = 'yellow fjord quietly jumping waffles affordable gravity beautiful kayak off rhythm flying jazz physics typography half roof joyful buffalo young'.split(' ')
// Every style in two script fonts, one of them tight: letters that reach far past their box, to the sides, up and down. And in letters of
// more than 256 pixels at 4K, which Chrome draws as shapes: how the edge of a shape comes out can depend on where the drawn part ends.
if (process.argv[6] === 'fonts') {
  const FONTS = {
    'Great Vibes': { fontFamily: '"Great Vibes", cursive', googleFonts: ['Great+Vibes'] },
    'Caveat, tight': { fontFamily: '"Caveat", cursive', googleFonts: ['Caveat:wght@700'], fontWeight: 700, letterSpacing: '-0.08em', lineHeight: 0.8 },
    'large letters': { fontSize: 0 },
    'at the limit': { fontSize: 100 },
    'a wide shadow': { only: 'phrase', extra: { textShadow: '0 10px 60px rgba(0,0,0,0.9)' } }, // the one style with a shadow of one's own
  }
  const byStyle = {}, all = []
  for (const [name, { only, extra, ...font }] of Object.entries(FONTS).filter(([name]) => new RegExp(process.argv[7] ?? '').test(name))) for (const [place, at] of Object.entries({ 'in its place': {}, 'moved': { offsetX: 3.1728395, offsetY: -12.4074074 } })) for (const style of only ? [only] : L.STYLES) {
    const segments = L.track(FR / 30 + 1, { ...font, ...at }).map((s) => {
      const words = s.words.map((w) => ({ ...w, word: WORDS[Math.floor(random(0, WORDS.length))] }))
      return { ...s, words, text: words.map((w) => w.word).join(' '), ...(font.fontSize === 0 ? { fontSize: Math.round(random(129, 170)) } : {}) }
    })
    const job = await L.makeJob(A, { style, segments, frames: FR, scale: SCALE, extra })
    await pair(style, `${name}, ${place}`, job, byStyle[style] ??= [], all)
    A.cleanupBundle(job.workDir)
  }
  for (const [name, t] of [...Object.entries(byStyle), ['all', all]]) say(`RESULT TOTAL ${scaleArg}x ${process.platform} ${FLAGS} | ${process.argv[7] ?? 'script fonts, large letters'}, ${name} | ${t[0].frames} frames | ${t.map((r, i) => `${PAIRS[i]}: ${r.off} differ, largest ${r.worst} of 255, values ${r.values}, ${r.laidOn.toFixed(2)} on a picture`).join(' | ')}`)
  await Promise.all([wa, wb, wc].map((w) => w.close()))
  process.exit(0)
}
// accent's hero words, one chunk after the other: other words, places, sizes (from ... to ...) and accents each time.
if (process.argv[6] === 'hero') {
  const all = []
  for (let n = 0; n < Number(process.argv[7]); n++) {
    const segments = L.track(FR / 30 + 1, {}, { from: 0.1, per: 3 + n % 3 }).map((s) => {
      const words = s.words.map(({ accent, ...w }) => ({ ...w, word: WORDS[Math.floor(random(0, WORDS.length))], ...(random(0, 1) < 0.6 ? { accent: ['serif', 'script', 'sans'][Math.floor(random(0, 3))] } : {}) }))
      return { ...s, words, text: words.map((w) => w.word).join(' '), hero: true, offsetX: +random(-9, 9).toFixed(4), offsetY: +random(-25, 25).toFixed(4), fontSize: Math.round(random(Number(process.argv[8] || 84), Number(process.argv[9] || 170))) }
    })
    const job = await L.makeJob(A, { style: 'accent', segments, frames: FR, scale: SCALE })
    await pair('accent', `hero words, chunk ${n + 1}`, job, all)
    A.cleanupBundle(job.workDir)
  }
  say(`RESULT TOTAL ${scaleArg}x ${process.platform} ${FLAGS} | hero words${process.argv[8] ? ` of ${process.argv[8]} to ${process.argv[9]}` : ''} | ${all[0].frames} frames | ${all.map((r, i) => `${PAIRS[i]}: ${r.off} differ, largest ${r.worst} of 255, values ${r.values}, ${r.laidOn.toFixed(2)} on a picture`).join(' | ')}`)
  await Promise.all([wa, wb, wc].map((w) => w.close()))
  process.exit(0)
}
if (process.argv[6] === 'more') {
  const totals = {}, T = FR / 30 + 1
  const hero = (s, i) => (s.translationOf ? s : { ...s, hero: true, words: s.words.map((w, k) => ({ ...w, accent: [['serif', undefined, 'script'], [undefined, 'script', 'sans'], ['script', 'script', undefined, 'serif']][i % 3][k] })) })
  const one = async (name, style, what, { frames = FR, ...spec }) => {
    const job = await L.makeJob(A, { style, frames, scale: SCALE, ...spec })
    await pair(style, `${name}, ${what}`, job, totals[name] ??= [])
    A.cleanupBundle(job.workDir)
  }
  for (const [what, segments] of Object.entries({
    'in their place': L.track(T), 'moved': L.track(T, { offsetX: 3.1728395, offsetY: -12.4074074 }), 'dark ink': L.track(T, { ink: 'dark' }), 'two at once, translated, own font, emoji, right-to-left': L.mixed(T),
  })) await one('hero words', 'accent', what, { segments: segments.map(hero) })
  for (const style of L.STYLES) {
    await one('dark ink, capitals, aligned left', style, 'in its place', { segments: L.track(T, { ink: 'dark' }), frames: FR / 2, extra: { textTransform: 'uppercase', textAlign: 'left' } })
    await one('aligned to the other side', style, 'moved', { segments: L.track(T, { offsetX: -4.21, offsetY: -9.3 }), frames: FR / 2, extra: { textAlign: style === 'phrase' ? 'center' : 'right' } })
  }
  for (const style of POPS_IN) await one('captions without an id, spoken slowly', style, 'in their place', { segments: L.track(5, {}, { pace: 3 }).map(({ id, ...s }) => s), frames: FR * 2 })
  if (SCALE === 1) for (const style of ['pop', 'clean']) await one('a chunk of 300 frames', style, 'moved half-way', { segments: L.track(11).map((s) => (s.start > 8.1 ? { ...s, offsetY: -14.2 } : s)), frames: 300 })
  for (const [name, t] of Object.entries(totals)) say(`RESULT TOTAL ${scaleArg}x ${process.platform} ${FLAGS} | ${name} | ${t[0].frames} frames | ${t.map((r, i) => `${PAIRS[i]}: ${r.off} differ, largest ${r.worst} of 255, values ${r.values}`).join(' | ')}`)
  await Promise.all([wa, wb, wc].map((w) => w.close()))
  process.exit(0)
}

const byStyle = {}, bySet = {}, all = []
if (!ONLY_SLOW) for (const [set, segments] of Object.entries(SETS)) for (const style of set === ALONE ? POPS_IN : L.STYLES) {
  const job = await L.makeJob(A, { style, segments: segments(FR / 30 + 1), frames: FR, scale: SCALE })
  await pair(style, set, job, byStyle[style] ??= [], bySet[set] ??= [], all)
  A.cleanupBundle(job.workDir)
}
const sum = (name, t) => say(`RESULT TOTAL ${scaleArg}x ${process.platform} | ${name} | ${t[0].frames} frames | ${t.map((r, i) => `${PAIRS[i]}: ${r.off} differ, largest ${r.worst} of 255, values ${r.values}, on a picture ${r.laidOn.toFixed(2)} of 255`).join(' | ')}`)
if (!ONLY_SLOW) for (const [name, t] of [...Object.entries(byStyle), ...Object.entries(bySet), ['all', all]]) sum(name, t)
// Other canvases, colours and rates, a chunk from the middle of a track, and a style of the project's own (which goes the old way).
const other = []
if (!ONLY_SLOW) for (const size of [[1920, 1080], [1080, 1080]]) for (const style of ['word-by-word', 'highlight-box', 'phrase', 'clean']) {
  const job = await L.makeJob(A, { style, segments: L.track(FR / 30 + 1, { offsetY: 3.7037037 }), frames: FR, scale: SCALE, size })
  await pair(style, `a canvas of ${size.join(' x ')}`, job, other)
  A.cleanupBundle(job.workDir)
}
for (const [style, extra] of ONLY_SLOW ? [] : [['plate', { plateOpacity: 1 }], ['subtitle', { backgroundColor: '#141a22' }]]) for (const [set, segments] of Object.entries(SETS).slice(0, 3)) {
  const job = await L.makeJob(A, { style, segments: segments(FR / 30 + 1), frames: FR, scale: SCALE, extra })
  await pair(style, `an opaque box, ${set}`, job, other)
  A.cleanupBundle(job.workDir)
}
if (!ONLY_SLOW) sum('a wide and a square canvas, opaque boxes', other)
const rates = []
if (!ONLY_SLOW) for (const fps of [24, 25, 30000 / 1001, 50, 60]) for (const style of ['pop', 'word-by-word', 'phrase']) {
  if (SCALE !== 1 && (style === 'phrase' || fps === 25 || fps === 50)) continue
  const job = await L.makeJob(A, { style, segments: L.track(8), frames: 200, fps, scale: SCALE })
  await pair(style, `${fps.toFixed(2)} frames a second, frames 41 to 161 of 200`, { ...job, frameStart: 41, frameEnd: 161, chunkIndex: 1, totalChunks: 3 }, rates)
  A.cleanupBundle(job.workDir)
}
if (!ONLY_SLOW) sum('other frame rates', rates)
// Words spoken slowly: held 0.3 to 1.7 seconds, so most of them reach their full size. A chunk from the start and one from the middle, which starts on
// a held word; in their place, and moved.
const slow = {}
const SLOW = { 'spoken slowly': L.track(26, {}, { pace: 3 }), 'spoken slowly, moved': L.track(26, { offsetX: 3.1728395, offsetY: -12.4074074 }, { pace: 3 }) }
const RATES = SCALE === 1 ? [24, 25, 30000 / 1001, 30, 50, 60] : [24, 30, 60], LONG = SCALE === 1 ? 180 : 120
if (ONLY_SLOW) for (const [what, segments] of Object.entries(SLOW)) for (const fps of RATES) for (const style of POPS_IN) for (const from of [0, 410]) {
  const job = await L.makeJob(A, { style, segments, frames: 610, fps, scale: SCALE })
  await pair(style, `${what}, ${fps.toFixed(2)} frames a second, frames ${from} to ${from + LONG}`, { ...job, frameStart: from, frameEnd: from + LONG, chunkIndex: from ? 1 : 0, totalChunks: 2 }, slow[`${style}, ${what}`] ??= [])
  A.cleanupBundle(job.workDir)
}
for (const [name, t] of Object.entries(slow)) sum(name, t)
if (ONLY_SLOW) { await Promise.all([wa, wb, wc].map((w) => w.close())); process.exit(0) }
const own = await L.makeJob(A, { style: 'highlight-box', segments: L.track(3), frames: 40, scale: SCALE })
await pair('highlight-box', OWN, { ...own, componentPath: join('/elsewhere', 'highlight-box.jsx') })
await Promise.all([wa, wb, wc].map((w) => w.close()))
process.exit(0)
