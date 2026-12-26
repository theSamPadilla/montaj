// usage: MORE_ARGS=<flag> node view.mjs <checkout> <scale> <minutes> <busy programs> <ways: asis,small,large,...> [pictures a sheet]
// What Chrome draws of a page is as large as the page's view. A window can be smaller than the page in it; Chrome then makes the view as large as the
// page for a picture, and as small as before after it. Does a picture then ever come out before Chrome has drawn all of it? The checkout captures the
// same chunks over and over, and each of its sheets is put in anew and taken many times, while other programs keep the machine busy. One way a chunk:
//   asis   as the checkout does it
//   small  the view is made as small as a window of 800x600 before the page changes, whatever the window is
//   large  the view is made as large as the page before the page changes
//   flat   no box is fixed while the strip is looked for, so that all copies share a layer; and as large
//   fixed  the boxes are fixed while the strip is looked for, whatever the checkout does; and as large
//   back   as in a window that is smaller than the page, wherever this runs: the view is made small, and at once as large as the page, before the page changes
//   front  as back, and small once more right before the picture, as if bringing the page to the front did that
//   twice  as small, and each picture is taken until two in a row are the same
//   bare   as large, and the picture is taken without bringing the page to the front first
// With STRIPS=1 only pictures that look for the strip are taken many times, of long chunks: which rows of the canvas has each of them?
// ONLY=<pattern> keeps the chunks whose name matches it.
// A picture that is not like most others of its sheet is held against them. What counts is a pixel that should hold something and holds nothing.
// Chrome's own trace says what it did for such a picture, and for each that was drawn with parts missing.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpus, loadavg, totalmem } from 'node:os'
import * as L from './lib.mjs'
const [checkout, scaleArg, minutes, busy = 0, waysArg = 'asis', eachArg = 12] = process.argv.slice(2)
const STRIPS = Boolean(process.env.STRIPS)
const { say } = L, SCALE = Number(scaleArg), FR = 60, EACH = Number(eachArg), WAYS = waysArg.split(','), sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const E = await L.engine(checkout)
const hogs = Array.from({ length: Number(busy) }, () => spawn(process.execPath, ['-e', 'for(;;);'], { stdio: 'ignore' }))
process.on('exit', () => hogs.forEach((h) => h.kill('SIGKILL')))
const what = `${process.platform} ${process.arch} | ${scaleArg}x ${process.env.MORE_ARGS ?? ''} | ${busy} busy programs`
say(`RESULT view | ${what} | ${cpus().length} processors, ${(totalmem() / 2 ** 30).toFixed(0)} GB`)

const WORDS = 'yellow fjord quietly jumping waffles affordable gravity beautiful kayak off rhythm flying jazz physics typography half roof joyful buffalo young'.split(' ')
const moved = { offsetX: 3.1728395, offsetY: -12.4074074 }
let n = 0
const large = (seconds, extra) => L.track(seconds, { ...moved, ...extra }).map((s) => { const words = s.words.map((w) => ({ ...w, word: WORDS[n++ % WORDS.length] })); return { ...s, words, text: words.map((w) => w.word).join(' ') } })
const heavy = '0 10px 60px rgba(0,0,0,0.9), 0 4px 40px rgba(0,0,0,0.6), 0 0 24px rgba(0,0,0,0.6)'
const SETS = [
  ['word-by-word', 'large letters', 60, large(FR / 30 + 1, { fontSize: 150 })],
  ['accent', 'a script font', 60, L.track(FR / 30 + 1, { ...moved, fontFamily: '"Great Vibes", cursive', googleFonts: ['Great+Vibes'] })],
  ['clean', 'as usual', 60, L.track(FR / 30 + 1, moved)],
  ['pop', 'large letters', 60, large(FR / 30 + 1, { fontSize: 95 })],
  ['phrase', 'many wide shadows', 60, L.track(FR / 30 + 1, moved), { textShadow: heavy }],
  ['word-by-word', 'a long chunk', 300, large(301 / 30 + 1, { fontSize: 120 })],
]
// Long chunks whose letters reach high and low in a few words only.
if (STRIPS) {
  const LOW = 'some same area nose zero once more none rose sea'.split(' ')
  let k = 0
  const mostly = (seconds, extra) => L.track(seconds, { ...moved, ...extra }).map((s) => { const words = s.words.map((w) => ({ ...w, word: ++k % 23 === 5 ? 'fjord' : LOW[k % LOW.length] })); return { ...s, words, text: words.map((w) => w.word).join(' ') } })
  SETS.splice(0, SETS.length, ['word-by-word', 'a long chunk', 240, mostly(9, { fontSize: 72 })], ['word-by-word', 'a long chunk, larger letters', 240, mostly(9, { fontSize: 150 })],
    ['pop', 'a long chunk', 240, mostly(9, { fontSize: 72 })], ['accent', 'a long chunk', 240, mostly(9, {})], ['clean', 'a long chunk', 240, mostly(9, { fontSize: 72 })], ['phrase', 'a long chunk', 240, mostly(9, { fontSize: 72 })],
    ['phrase', 'a long chunk, larger letters', 240, mostly(9, { fontSize: 120 })], ['clean', 'a long chunk, larger letters', 240, mostly(9, { fontSize: 120 })])
}
if (process.env.ONLY) { const only = new RegExp(process.env.ONLY), kept = SETS.filter(([style, name]) => only.test(`${style}, ${name}`)); SETS.splice(0, SETS.length, ...kept) }
const jobs = []
for (const [style, name, frames, segments, extra = {}] of SETS) jobs.push({ name: `${style}, ${name}`, job: await L.makeJob(E, { style, segments, frames, scale: SCALE, id: `v${jobs.length}`, extra }) })
const worker = await E.launchWorkerBrowser({ needsGoogleFonts: true, gpuCompositing: false })

// What Chrome writes to its log, each line once.
const says = new Map(), err = worker.browser.process()?.stderr
err?.on('data', (d) => { for (const l of String(d).split('\n')) if (/ERROR|WARNING/.test(l)) { const s = l.replace(/^\[[^\]]*:([A-Z]+:[^\]]*)\]/, '$1').slice(0, 170); says.set(s, (says.get(s) ?? 0) + 1) } })
err?.resume()

/** How large what the page puts on the screen is between two pictures. */
async function surface(page) {
  const s = await page.createCDPSession(), got = new Promise((r) => s.once('Page.screencastFrame', r))
  await s.send('Page.startScreencast', { format: 'png' })
  const f = await Promise.race([got, sleep(3000)])
  await s.send('Page.stopScreencast').catch(() => {})
  await s.detach()
  if (!f) return 'no frame'
  const b = Buffer.from(f.data, 'base64')
  return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)} pixels`
}
const state = (page) => page.evaluate(() => `inner ${innerWidth}x${innerHeight}, outer ${outerWidth}x${outerHeight}, screen ${screen.width}x${screen.height}, ${devicePixelRatio} to a unit, ${document.visibilityState}`)

const KEY = /^(MainFrame\.(NotifyReadyToActivate|Activate|CommitComplete|Draw)|Scheduler::(SetBeginFrameSourcePaused|DidLoseLayerTreeFrameSink|DidCreateAndInitializeLayerTreeFrameSink)|ProxyImpl::(SetVisibleOnImplThread|DidLoseLayerTreeFrameSinkOnImplThread)|WidgetBase::(ForceRedraw|UpdateVisualProperties|WasHidden|WasShown)|PictureLayerImpl::AppendQuads checkerboard|TileManager::(PrepareTiles|AssignGpuMemoryToTiles|ScheduleTasks|DidFinishRunningTileTasksRequiredForActivation|DidFinishRunningAllTileTasks|AssignGpuMemory tile violates memory policy)|PrepareTiles aborted|RenderWidgetHostImpl::(WasHidden|WasShown)|WebContentsImpl::(Activate|WasHidden|WasShown|WasOccluded|SetDeviceEmulationSize)|DelegatedFrameHost::EmbedSurface|FrameSinkManagerImpl::RequestCopyOfOutput|CopyOutputRequests not allowed|EncodeBitmapAsPng(Fast|Slow))$/
/** What Chrome did, in order, a list per picture: `R` the page's process, `B` the browser's, `V` the one that puts pictures together. */
function perPicture(trace) {
  const list = JSON.parse(trace).traceEvents.filter((e) => 'XBiI'.includes(e.ph) && KEY.test(e.name) || (e.ph === 'E' && e.name === 'TileManager::AssignGpuMemoryToTiles')).sort((a, b) => a.ts - b.ts)
  const browser = list.find((e) => e.name.startsWith('EncodeBitmap'))?.pid
  // The browser draws its own window too: the page's process is the one that is asked for a picture.
  const page = list.find((e) => e.name === 'WidgetBase::ForceRedraw')?.pid
  const out = [[]]
  let ready = true
  for (const e of list) {
    const who = e.pid === page ? 'R' : e.pid === browser ? 'B' : 'V', a = e.args ?? {}, now = out.at(-1)
    if (who === 'B' && /^(MainFrame|TileManager|Scheduler|PrepareTiles)/.test(e.name)) continue
    const more = a.missing_tile_count ?? a.count ?? a.paused ?? a.visible ?? a.surface_id ?? a.had_enough_memory_to_schedule_tiles_needed_now
    if (e.name === 'TileManager::AssignGpuMemoryToTiles') { if (String(more) === 'false') { now.push({ ts: e.ts, text: `${who} NOT ENOUGH MEMORY`, more: '' }); now.memory = true } continue }
    if (who === 'R') {
      if (e.name === 'MainFrame.NotifyReadyToActivate') ready = true
      else if (e.name === 'MainFrame.CommitComplete') ready = false
      else if (e.name === 'MainFrame.Activate') { if (!ready) { now.push({ ts: e.ts, text: 'R SHOWN BEFORE IT WAS READY', more: '' }); now.early = true } ready = true } else if (e.name.endsWith('checkerboard')) now.missing = (now.missing ?? 0) + Number(more)
    }
    now.push({ ts: e.ts, text: `${who} ${e.name.replace(/^.*::|^MainFrame\./, '')}`, more: more === undefined ? '' : String(more) })
    if (e.name.startsWith('EncodeBitmap')) out.push([])
  }
  return out
}
/** One picture's list as a line: milliseconds before the picture was written, what is the same in a row once. */
function line(list) {
  const end = list.at(-1)?.ts, out = []
  for (const { ts, text, more } of list) {
    const last = out.at(-1)
    if (last?.text === text && (text.endsWith('checkerboard') || last.more === more)) { last.n++; if (more && last.more !== more) last.more += `+${more}`; last.to = ts } else out.push({ ts, to: ts, text, more, n: 1 })
  }
  return out.map((e) => `${((e.ts - end) / 1000).toFixed(0)}${e.n > 1 ? `..${((e.to - end) / 1000).toFixed(0)}` : ''} ${e.text}${e.n > 1 ? ` x${e.n}` : ''}${e.more ? ` ${e.more.slice(0, 60)}` : ''}`).join(', ')
}
function holes(full, p) { // where `full` holds something and `p` nothing
  const a = L.decode(full), b = L.decode(p)
  if (a.w !== b.w || a.h !== b.h) return { n: -1, text: `another size: ${b.w}x${b.h}` }
  const area = () => { let n = 0, x0 = a.w, x1 = 0, y0 = a.h, y1 = 0; return { add(i) { const x = i % a.w, y = (i - x) / a.w; n++; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y) }, get n() { return n }, text: () => (n ? `${n} pixels in x ${x0}..${x1} y ${y0}..${y1}` : 'none') } }
  const missing = area(), other = area()
  let most = 0, seen = 0
  for (let i = 0; i < a.w * a.h; i++) {
    const at = i * 4, p = a.px[at + 3], q = b.px[at + 3]
    if (p > 8 && !q) { missing.add(i); continue }
    if (p === q && a.px[at] === b.px[at] && a.px[at + 1] === b.px[at + 1] && a.px[at + 2] === b.px[at + 2]) continue
    other.add(i)
    most = Math.max(most, Math.abs(p - q))
    // As it is seen over black and over white.
    for (let c = 0; c < 3; c++) { const x = a.px[at + c] * p / 255, y = b.px[at + c] * q / 255; seen = Math.max(seen, Math.abs(x - y), Math.abs(x + 255 - p - y - 255 + q)) }
  }
  return { n: missing.n, text: `missing: ${missing.text()} | other differences: ${other.text()}, by up to ${most} in what covers, ${seen.toFixed(1)} of 255 as it is seen` }
}

/** The rows of the canvas a picture has anything on. */
function extent(p) {
  const { w, h, px } = L.decode(p)
  let y0 = -1, y1 = 0
  for (let y = 0; y < h; y++) for (let x = 3, at = y * w * 4; x < w * 4; x += 4) if (px[at + x]) { if (y0 < 0) y0 = y; y1 = y + 1; break }
  return `${y0}..${y1}`
}
const strips = new Map()

const tally = Object.fromEntries(WAYS.map((w) => [w, { pictures: 0, odd: 0, holes: 0, short: 0, early: 0, memory: 0, again: 0, ms: 0 }])), usual = new Map()
let chunk = null, way = WAYS[0], usually = {}, shownSizes = new Set()
const { newPage } = worker.browser
worker.browser.newPage = async (...a) => {
  const page = await newPage.apply(worker.browser, a), shot = page.screenshot.bind(page), evaluate = page.evaluate.bind(page), T = tally[way], done = new Set()
  let last = null
  const view = await page.createCDPSession(), little = () => view.send('Emulation.setVisibleSize', { width: 800, height: 572 })
  const prepare = async () => {
    if (['small', 'back', 'front', 'twice'].includes(way)) await little()
    if (['large', 'flat', 'fixed', 'back', 'front', 'bare'].includes(way)) await page.setViewport(page.viewport())
  }
  // How many pictures were taken for each one that counts.
  const takes = []
  const take = async (...b) => {
    if (way === 'front') await little()
    if (way === 'bare') {
      await page._client().send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } })
      takes.push(1)
      return Buffer.from((await page._client().send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, captureBeyondViewport: false })).data, 'base64')
    }
    let n = 1, last = await shot(...b)
    if (way === 'twice') for (; n < 7; n++) { const next = await shot(...b), same = next.equals(last); last = next; if (same) { n++; break } }
    if (n > 2) T.again++
    takes.push(n)
    return last
  }
  page.evaluate = async (f, ...b) => {
    if (f?.name !== 'showCopies') return evaluate(f, ...b)
    if (way === 'flat') {
      const line = "style.transform ||= 'translate(0px, 0px)'", source = String(f)
      if (source.split(line).length !== 2) throw new Error('showCopies reads differently')
      f = (0, eval)(`(${source.replace(line, `${line}; if (!strip) style.position = 'absolute'`)})`)
    }
    if (way === 'fixed') {
      const line = "if (!strip) style.position = 'absolute'", source = String(f)
      if (source.split(line).length !== 2) throw new Error('showCopies reads differently')
      f = (0, eval)(`(${source.replace(line, '')})`)
    }
    last = [f, ...b]
    await prepare()
    return evaluate(f, ...b)
  }
  page.screenshot = async (...b) => {
    const first = await take(...b)
    if (!last) return first
    const [, , { from, strip }] = last, key = `${chunk} | ${strip ? `sheet from ${from}, ${strip * SCALE} rows each` : `the strip from ${from}${way === 'flat' ? ', flat' : ''}`}`
    if (done.has(key) || (STRIPS && strip)) return first
    done.add(key)
    if (!shownSizes.has(way)) { shownSizes.add(way); say(`RESULT the page between two pictures | ${way} | ${await surface(page)} on the screen | ${await state(page)}`) }
    const pictures = [first], took = performance.now()
    await page.tracing.start({ categories: ['-*', 'cc', 'viz', 'renderer', 'renderer_host', 'content', 'devtools'] })
    takes.length = 0
    for (let i = 0; i < EACH; i++) {
      await prepare()
      const at = performance.now()
      await evaluate(...last)
      await evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      pictures.push(await take(...b))
      T.ms += performance.now() - at
    }
    const trace = await page.tracing.stop().catch((e) => { say(`no trace: ${e.message}`) }), each = trace ? perPicture(Buffer.from(trace).toString('utf8')) : []
    // One list for all pictures that were taken for one that counts.
    const lists = takes.map((n, i) => { const from = takes.slice(0, i).reduce((a, x) => a + x, 0), all = each.slice(from, from + n), out = all.flat(); for (const l of all) { out.missing = (out.missing ?? 0) + (l.missing ?? 0); out.early ||= l.early; out.memory ||= l.memory } return out })
    // The usual picture of this sheet: the one that came out most often, here or in a chunk before.
    const ids = pictures.map((p) => createHash('md5').update(p).digest('hex')), all = usual.get(key) ?? new Map()
    ids.forEach((id, i) => { const e = all.get(id) ?? { times: 0, png: pictures[i] }; e.times++; all.set(id, e) })
    usual.set(key, all)
    const most = [...all].sort((x, y) => y[1].times - x[1].times)[0]
    T.pictures += pictures.length
    if (!strip) {
      const mine = strips.get(`${chunk} | from ${from} | ${way}`) ?? { shown: 0, ms: 0, times: 0, rows: new Map() }
      mine.shown = await evaluate(() => document.getElementById('caption-sheet').childElementCount)
      mine.ms += performance.now() - took; mine.times += pictures.length
      for (const id of new Set(ids)) { const r = extent(pictures[ids.indexOf(id)]); mine.rows.set(r, (mine.rows.get(r) ?? 0) + ids.filter((x) => x === id).length) }
      strips.set(`${chunk} | from ${from} | ${way}`, mine)
    }
    usually[way] = (usually[way] ?? 0) + 1
    if (usually[way] < 3) say(`RESULT AS USUAL | ${way} | ${key} | ${line(lists[1] ?? [])}`)
    ids.forEach((id, i) => {
      const l = lists[i - 1] ?? [], h = id === most[0] ? { n: 0, text: 'like most others' } : holes(most[1].png, pictures[i])
      if (id !== most[0]) T.odd++
      if (h.n) T.holes++
      if (l.missing) T.short++
      if (l.early) T.early++
      if (l.memory) T.memory++
      if (id !== most[0] || l.missing || l.early) if (h.n || T.odd + T.short + T.early < 25) say(`RESULT ${h.n ? 'WITH HOLES' : id !== most[0] ? 'NOT THE SAME' : l.missing ? 'DRAWN WITH PARTS MISSING' : 'SHOWN EARLY'} | ${way} | ${key} | picture ${i} of ${EACH} | ${h.text} | load ${loadavg()[0].toFixed(1)} | ${line(l)}`)
    })
    return first
  }
  return page
}
const until = Date.now() + Number(minutes) * 60000, write = process.stderr.write
let chunks = 0
for (; Date.now() < until; chunks++) {
  // Every way takes each chunk in turn; the long one goes every third time.
  const turn = Math.floor(chunks / WAYS.length), i = STRIPS ? turn % jobs.length : turn % 8 === 7 ? 5 : turn % 8 % 5, { name, job } = jobs[i]
  way = WAYS[chunks % WAYS.length]
  chunk = name
  let log = ''
  process.stderr.write = (s) => { log += s; return true }
  const at = performance.now()
  try { await E.renderChunk(worker, { ...job, outputPath: job.outputPath.replace('.mkv', `-${way}.mkv`) }, { threads: 2 }) } catch (e) { log += `FAILED ${String(e?.message ?? e).slice(0, 300)}` } finally { process.stderr.write = write }
  if (log.includes('FAILED')) say(`RESULT ${log.slice(log.indexOf('FAILED'))}`)
  if (turn < 1 || i === 5 || STRIPS) say(`${name} | ${way} | ${/: (\d+ frames? to a picture|one frame to a picture[^\n]*)\n/.exec(log)?.[1] ?? 'no line'}, ${((performance.now() - at) / 1000).toFixed(0)} s`)
}
hogs.forEach((h) => h.kill('SIGKILL'))
for (const [l, times] of [...says].slice(0, 20)) say(`RESULT Chrome says ${times} times | ${l}`)
for (const [key, { shown, times, ms, rows }] of strips) say(`RESULT STRIP | ${what} | ${key} | ${shown} copies over each other, ${times} pictures, ${(ms / times).toFixed(0)} ms each | rows ${[...rows].map(([r, n]) => `${r} (${n} times)`).join(', ')}`)
let many = 0
for (const [key, all] of usual) { const v = [...all.values()].sort((a, b) => b.times - a.times); if (v.length > 1 && v[1].times > 2) { many++; say(`RESULT TWO USUAL PICTURES | ${key} | ${v[0].times} and ${v[1].times} times | ${holes(v[0].png, v[1].png).text}`) } }
for (const w of WAYS) { const t = tally[w]; say(`RESULT TOTAL view | ${what} | ${w} | ${t.pictures} pictures, ${t.odd} unlike most of their sheet, ${t.holes} of them with something missing | drawn with parts missing on the way: ${t.short}, shown before ready: ${t.early}, not enough memory: ${t.memory}${w === 'twice' ? `, taken a third time or more: ${t.again}` : ''} | ${(t.ms / Math.max(1, t.pictures)).toFixed(0)} ms a picture`) }
say(`RESULT TOTAL view | ${what} | ${chunks} chunks, ${usual.size} different sheets, ${many} with more than one usual picture`)
await worker.close()
process.exit(0)
