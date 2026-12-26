// usage: MORE_ARGS=<flag> [VIEW=1] node unfinished.mjs <before> <after> <scale> <minutes> <busy programs> [later ms]
// Does a picture ever come out before Chrome has drawn all of it? The same chunks over and over, on sheets and one frame to a picture, while other
// programs keep the machine busy. Every picture is taken a second time a little later with nothing changed on the page, and each is held against the
// same picture of the other rounds. What counts is a pixel that should hold something and holds nothing. Chrome's own trace of a chunk on sheets says
// what it did for each picture: whether a page was shown before its parts were ready, whether parts were missing when it was drawn, and what came before.
// VIEW=1: every second round the page's size is set once more before its content changes (way 'sized'), to see whether that keeps every part.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpus, freemem, loadavg, totalmem } from 'node:os'
import * as L from './lib.mjs'
const [before, after, scaleArg, minutes, busy = 0, later = 500] = process.argv.slice(2)
const { say } = L, SCALE = Number(scaleArg), FR = 60, sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const A = await L.engine(before), B = await L.engine(after)
const hogs = Array.from({ length: Number(busy) }, () => spawn(process.execPath, ['-e', 'for(;;);'], { stdio: 'ignore' }))
process.on('exit', () => hogs.forEach((h) => h.kill('SIGKILL')))
const what = `${process.platform} ${process.arch} | ${scaleArg}x ${process.env.MORE_ARGS ?? ''} | ${busy} busy programs`
say(`RESULT unfinished | ${what} | ${cpus().length} processors, ${(totalmem() / 2 ** 30).toFixed(0)} GB`)

const WORDS = 'yellow fjord quietly jumping waffles affordable gravity beautiful kayak off rhythm flying jazz physics typography half roof joyful buffalo young'.split(' ')
const moved = { offsetX: 3.1728395, offsetY: -12.4074074 }
let n = 0
const large = (extra) => L.track(FR / 30 + 1, { ...moved, ...extra }).map((s) => { const words = s.words.map((w) => ({ ...w, word: WORDS[n++ % WORDS.length] })); return { ...s, words, text: words.map((w) => w.word).join(' ') } })
const heavy = '0 10px 60px rgba(0,0,0,0.9), 0 4px 40px rgba(0,0,0,0.6), 0 0 24px rgba(0,0,0,0.6)'
const SETS = [
  ['word-by-word', 'large letters', large({ fontSize: 150 })],
  ['pop', 'large letters', large({ fontSize: 95 })],
  ['clean', 'as usual', L.track(FR / 30 + 1, moved)],
  ['phrase', 'many wide shadows', L.track(FR / 30 + 1, moved), { textShadow: heavy }],
  ['accent', 'a script font', L.track(FR / 30 + 1, { ...moved, fontFamily: '"Great Vibes", cursive', googleFonts: ['Great+Vibes'] })],
]
const jobs = []
for (const [style, name, segments, extra = {}] of SETS) jobs.push({ name: `${style}, ${name}`, job: await L.makeJob(A, { style, segments, frames: FR, scale: SCALE, id: `u${jobs.length}`, extra }) })

const wa = await A.launchWorkerBrowser({ needsGoogleFonts: true, gpuCompositing: false }), wb = await B.launchWorkerBrowser({ needsGoogleFonts: true, gpuCompositing: false })

/** How large what the page puts on the screen is between two pictures: a page in a window can be smaller than its pictures. */
async function surface(page) {
  const s = await page.createCDPSession(), got = new Promise((r) => s.once('Page.screencastFrame', r))
  await s.send('Page.startScreencast', { format: 'png' })
  const f = await Promise.race([got, sleep(4000)])
  await s.send('Page.stopScreencast').catch(() => {})
  await s.detach()
  if (!f) return 'no frame'
  const b = Buffer.from(f.data, 'base64')
  return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)} pixels (${f.metadata.deviceWidth}x${f.metadata.deviceHeight})`
}
async function state(page) {
  const p = await page.evaluate(() => `inner ${innerWidth}x${innerHeight}, outer ${outerWidth}x${outerHeight}, screen ${screen.width}x${screen.height}, ${devicePixelRatio} to a unit, ${document.visibilityState}`)
  const s = await page.createCDPSession(), w = await s.send('Browser.getWindowForTarget').catch((e) => ({ bounds: e.message }))
  await s.detach()
  return `${p}, window ${JSON.stringify(w.bounds)}`
}
{
  const page = await L.openPage(A, wa, jobs[0].job)
  say(`RESULT the page | ${await state(page)} | on the screen ${await surface(page)}`)
  await page.screenshot({ type: 'png', omitBackground: true, optimizeForSpeed: true })
  say(`RESULT the page after a picture | ${await state(page)} | on the screen ${await surface(page)}`)
  await page.close()
}

// What Chrome writes to its log, each line once.
const says = new Map()
for (const w of [wa, wb]) {
  const err = w.browser.process()?.stderr
  err?.on('data', (d) => { for (const l of String(d).split('\n')) if (/ERROR|WARNING/.test(l)) { const s = l.replace(/^\[[^\]]*:([A-Z]+:[^\]]*)\]/, '$1').slice(0, 170); says.set(s, (says.get(s) ?? 0) + 1) } })
  err?.resume()
}

const KEY = /^(MainFrame\.(NotifyReadyToActivate|Activate|CommitComplete|Draw)|Scheduler::(SetBeginFrameSourcePaused|DidLoseLayerTreeFrameSink|DidCreateAndInitializeLayerTreeFrameSink|BeginFrameDropped)|ProxyImpl::(SetVisibleOnImplThread|OnCanDrawStateChanged|DidLoseLayerTreeFrameSinkOnImplThread)|WidgetBase::(ForceRedraw|UpdateVisualProperties|WasHidden|WasShown)|PictureLayerImpl::AppendQuads checkerboard|TileManager::(PrepareTiles|AssignGpuMemoryToTiles|ScheduleTasks|DidFinishRunningTileTasksRequiredForActivation|DidFinishRunningAllTileTasks|AssignGpuMemory tile violates memory policy)|PrepareTiles aborted|RasterizerTaskImpl::RunOnWorkerThread|RenderWidgetHostImpl::(WasHidden|WasShown)|WebContentsImpl::(WasHidden|WasShown|WasOccluded|Activate|SetDeviceEmulationSize)|DelegatedFrameHost::EmbedSurface|FrameSinkManagerImpl::RequestCopyOfOutput|CopyOutputRequests not allowed|EncodeBitmapAsPng(Fast|Slow))$/
const seen = { pages: 0, early: 0, drawn: 0, short: 0, pictures: 0 }
/** What Chrome did, in order, a list per picture: `R` the page's process, `B` the browser's, `V` the one that puts pictures together. */
function perPicture(trace) {
  const list = JSON.parse(trace).traceEvents.filter((e) => KEY.test(e.name) && e.ph !== 'e' && e.ph !== 'b').sort((a, b) => a.ts - b.ts)
  const page = list.find((e) => e.name === 'MainFrame.Activate')?.pid, browser = list.find((e) => e.name.startsWith('EncodeBitmap'))?.pid
  const out = [[]]
  let ready = true, missing = 0, commits = 0
  for (const e of list) {
    const who = e.pid === page ? 'R' : e.pid === browser ? 'B' : 'V', a = e.args ?? {}
    const more = a.missing_tile_count !== undefined ? a.missing_tile_count : a.count ?? a.paused ?? a.visible ?? a.can_draw ?? a.surface_id ?? a.had_enough_memory_to_schedule_tiles_needed_now
    if (who === 'R') {
      if (e.name === 'MainFrame.NotifyReadyToActivate') ready = true
      else if (e.name === 'MainFrame.CommitComplete') { ready = false; commits++ } else if (e.name === 'MainFrame.Activate') { seen.pages++; if (!ready) { seen.early++; out.at(-1).push({ ts: e.ts, text: 'R SHOWN BEFORE IT WAS READY' }); out.at(-1).early = true } ready = true } else if (e.name === 'MainFrame.Draw') { seen.drawn++; missing = 0 } else if (e.name.endsWith('checkerboard')) { if (!missing) seen.short++; missing += Number(more); out.at(-1).missing = true }
    }
    if (e.name === 'TileManager::AssignGpuMemoryToTiles' && String(more) !== 'false') continue
    out.at(-1).push({ ts: e.ts, text: `${who} ${e.name.replace(/^.*::|^MainFrame\./, '')}`, more: more === undefined ? '' : String(more) })
    if (e.name.startsWith('EncodeBitmap')) out.push([])
  }
  seen.pictures += out.length - 1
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

// Per picture (which chunk, which way, which one): every version of it that came out and how often.
const pictures = new Map(), events = [], counts = { sheets: 0, sized: 0, 'one by one': 0 }, went = {}, early = { sheets: 0, sized: 0 }, short = { sheets: 0, sized: 0 }
let now = null, told = 0, mode = 'sheets'
function holes(full, p) { // where `full` holds something and `p` nothing
  const a = L.decode(full), b = L.decode(p)
  if (a.w !== b.w || a.h !== b.h) return { n: -1, text: `another size: ${b.w}x${b.h}` }
  let n = 0, x0 = a.w, x1 = 0, y0 = a.h, y1 = 0, other = 0
  for (let i = 0; i < a.w * a.h; i++) {
    const p = a.px[i * 4 + 3], q = b.px[i * 4 + 3]
    if (p > 8 && !q) { const x = i % a.w, y = (i - x) / a.w; n++; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y) } else if (p !== q) other++
  }
  return { n, text: n ? `${n} pixels missing in x ${x0}..${x1} y ${y0}..${y1}, ${other} others differ` : `nothing missing, ${other} pixels differ` }
}
for (const w of [wa, wb]) {
  const { newPage } = w.browser
  w.browser.newPage = async (...a) => {
    const way = w === wa ? 'one by one' : mode
    const page = await newPage.apply(w.browser, a), shot = page.screenshot.bind(page), evaluate = page.evaluate.bind(page)
    let shown = null, taken = 0, since = 0
    const holed = [], about = []
    if (w === wb && !process.env.NO_TRACE) {
      const close = page.close.bind(page)
      await page.tracing.start({ categories: ['-*', 'cc', 'viz', 'renderer', 'renderer_host', 'content', 'devtools'] })
      page.close = async (...b) => {
        const trace = await page.tracing.stop().catch((e) => say(`no trace: ${e.message}`))
        if (trace) {
          const text = Buffer.from(trace).toString('utf8'), lists = perPicture(text)
          early[way] += lists.filter((l) => l.early).length
          short[way] += lists.filter((l) => l.missing).length
          if (told++ < 2) { say(`a trace of ${(text.length / 2 ** 20).toFixed(1)} MB, ${lists.length - 1} pictures written, ${taken * 2} taken`); for (const i of [0, 1, 4, 5]) if (lists[i]) say(`RESULT AS USUAL | ${now} | ${way} | picture ${i >> 1}, ${i % 2 ? 'again' : 'first'} | ${about[i >> 1]} | ${line(lists[i])}`) }
          // Every picture is taken twice: number 2i, then 2i + 1.
          lists.forEach((l, i) => {
            if (holed.includes(i >> 1) || l.missing || l.early) say(`RESULT ${holed.includes(i >> 1) ? 'WITH HOLES' : l.missing ? 'DRAWN WITH PARTS MISSING' : 'SHOWN EARLY'} | ${now} | ${way} | picture ${i >> 1}, ${i % 2 ? 'again' : 'first'} | ${about[i >> 1] ?? 'after the last'} | ${line(l)}`)
          })
        }
        return close(...b)
      }
    }
    page.evaluate = async (f, ...b) => {
      if (way === 'sized' && f?.name === 'showCopies') await page.setViewport(page.viewport())
      const r = await evaluate(f, ...b)
      if (f?.name === 'showCopies') { shown = b[1].strip ? `sheet from ${b[1].from}, ${b[1].strip * SCALE} rows each` : `the strip from ${b[1].from}`; since = performance.now() }
      return r
    }
    page.screenshot = async (...b) => {
      const at = performance.now(), first = await shot(...b), took = performance.now() - at, key = `${now} | ${way} | ${shown ?? `picture ${taken}`}`
      about[taken++] = shown
      counts[way]++
      await sleep(Number(later))
      const second = await shot(...b)
      const v = pictures.get(key) ?? new Map(), id = createHash('md5').update(first).digest('hex'), again = createHash('md5').update(second).digest('hex')
      for (const [i, png, which] of [[id, first, 'first'], [again, second, 'second']]) { const e = v.get(i) ?? { first: 0, second: 0, png }; e[which]++; v.set(i, e) }
      pictures.set(key, v)
      if (id !== again) {
        const h = holes(second, first)
        if (h.n) holed.push(taken - 1)
        events.push({ key, n: h.n })
        if (h.n || events.length < 20) say(`RESULT NOT THE SAME | ${key} | ${h.text} | taken ${since ? `${(at - since).toFixed(0)} ms after the page was changed, ` : ''}in ${took.toFixed(0)} ms | load ${loadavg()[0].toFixed(1)}, ${(freemem() / 2 ** 20).toFixed(0)} MB free | ${await state(page)}`)
      }
      return first
    }
    return page
  }
}
const until = Date.now() + Number(minutes) * 60000, write = process.stderr.write
let round = 0
for (; Date.now() < until; round++) for (const { name, job } of jobs) {
  if (Date.now() > until) break
  now = name
  mode = process.env.VIEW && round % 2 ? 'sized' : 'sheets'
  for (const [E, w, way] of [[B, wb, mode], ...(round % 4 ? [] : [[A, wa, 'one by one']])]) {
    let log = ''
    process.stderr.write = (s) => { log += s; return true }
    const at = performance.now()
    try { await E.renderChunk(w, { ...job, componentPath: job.componentPath.replace(A.R, E.R), outputPath: job.outputPath.replace('.mkv', `-${way.slice(0, 3)}.mkv`) }, { threads: 2 }) } catch (e) { log += `FAILED ${String(e?.message ?? e).slice(0, 300)}` } finally { process.stderr.write = write }
    const said = /: (\d+ frames? to a picture|one frame to a picture[^\n]*)\n/.exec(log)?.[1] ?? 'no line', id = `${name} | ${way} | ${w === wb ? said : ''}`
    went[id] = (went[id] ?? 0) + 1
    if (log.includes('FAILED')) say(`RESULT ${log.slice(log.indexOf('FAILED'))}`)
    if (round < 2) say(`round ${round + 1}: ${id}, ${((performance.now() - at) / 1000).toFixed(0)} s`)
  }
}
hogs.forEach((h) => h.kill('SIGKILL'))
for (const [l, times] of [...says].slice(0, 20)) say(`RESULT Chrome says ${times} times | ${l}`)
say(`RESULT pictures drawn with parts missing: ${JSON.stringify(short)}, shown early: ${JSON.stringify(early)}`)
say(`RESULT in ${seen.pictures} pictures: ${seen.pages} pages shown, ${seen.early} of them before they were ready; drawn ${seen.drawn} times, ${seen.short} with parts missing`)
for (const [id, times] of Object.entries(went)) say(`RESULT chunks | ${id} | ${times}`)
let odd = 0, missing = 0
for (const [key, v] of pictures) {
  if (v.size < 2) continue
  const list = [...v.values()].sort((a, b) => b.first + b.second - a.first - a.second)
  for (const e of list.slice(1)) {
    const h = holes(list[0].png, e.png)
    odd += e.first
    if (h.n) missing += e.first
    if (h.n || odd < 30) say(`RESULT VERSION | ${key} | ${e.first} times as the picture, ${e.second} times a little later, against ${list[0].first} and ${list[0].second} | ${h.text}`)
  }
}
if (counts.sized) {
  const most = (key) => [...(pictures.get(key) ?? [])].sort((a, b) => b[1].first + b[1].second - a[1].first - a[1].second)[0]
  let both = 0, unlike = 0
  for (const key of pictures.keys()) if (key.includes(' | sheets | ')) { const a = most(key), b = most(key.replace(' | sheets | ', ' | sized | ')); if (b) { both++; if (a[0] !== b[0]) { unlike++; say(`RESULT WITH THE SIZE SET ONCE MORE | ${key} | ${holes(a[1].png, b[1].png).text}`) } } }
  say(`RESULT with the size set once more | ${both} different pictures, ${unlike} of them not the same as without`)
}
say(`RESULT TOTAL unfinished | ${what} | ${round} rounds | ${counts.sheets} pictures of many frames${counts.sized ? `, ${counts.sized} with the size set once more` : ''}, ${counts['one by one']} of one | ${events.length} not the same a little later, ${events.filter((e) => e.n).length} of them with something missing | ${odd} unlike most of the other rounds, ${missing} of them with something missing (${['sheets', 'sized', 'one by one'].map((k) => `${events.filter((e) => e.n && e.key.includes(` | ${k} | `)).length} ${k}`).join(', ')})`)
await Promise.all([wa, wb].map((w) => w.close()))
process.exit(0)
