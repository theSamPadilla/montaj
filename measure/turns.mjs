// usage: MORE_ARGS=<flag> node turns.mjs <before> <after> <rounds> [rounds done elsewhere]   Is a picture per frame as steady as the sheets? At 1080p the same chunks of captions are captured
// over and over, in turns: twice one frame to a picture (the old way) and once on sheets. Then the old way is held against itself, and against the sheets.
// For every frame that differs: the largest difference, how many values, and where they lie: in the strip of the canvas the captions are on or not, and at
// the edge of the part that changes at that frame (what Chrome draws again, one frame to a picture) or not.
import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as L from './lib.mjs'
const [before, after, rounds, first = 0] = process.argv.slice(2)
// TURNS=held: words held until they fade out, on the small canvas and with the fonts of the branch's own tests.
const HELD = process.env.TURNS === 'held'
const { say } = L, [W, H] = HELD ? [540, 960] : [1080, 1920], BYTES = W * H * 2.5, MARGIN = 8, NEAR = 3, CELL = HELD ? 4 : 8
const A = await L.engine(before), B = await L.engine(after)
const run = (args) => { const r = spawnSync(A.FFMPEG, ['-v', 'error', ...args], { maxBuffer: 1 << 30 }); if (r.status !== 0) throw new Error(String(r.stderr)); return r.stdout }
const packets = (mkv) => String(run(['-i', mkv, '-map', '0:v', '-c', 'copy', '-f', 'framemd5', '-'])).split('\n').filter((l) => l && !l.startsWith('#'))
const frame = (mkv, k) => run(['-i', mkv, '-vf', `select='eq(n,${k})'`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuva420p', '-'])
const PLANES = [['Y', 0, 1], ['U', W * H, 2], ['V', W * H * 1.25, 2], ['A', W * H * 1.5, 1]]
const EMPTY = Buffer.alloc(BYTES).fill(16, 0, W * H).fill(128, W * H, W * H * 1.5) // a canvas with nothing on it

const moved = { offsetX: 3.1728395, offsetY: -12.4074074 }, off = process.platform === 'darwin'
const held = (word, extra = {}) => [{ id: 'a', start: 0, end: 1.2, text: word, words: [{ word, start: 0, end: 1.2 }], ...extra }]
/** A chunk as the tests make it. */
async function heldJob(E, { style, segments, frames, id, fontSize }) {
  const componentPath = E.captionTemplatePath(style), props = { segments, fontFamily: '"Bebas Neue"', accentFontFamily: 'Oswald', scriptFontFamily: 'Oswald', fontSize }
  const b = await E.bundleComponent({ componentPath, props, fps: 30, durationFrames: frames, width: W, height: H, projectDir: L.WS, googleFonts: ['Bebas+Neue', 'Oswald'], fontsBaseDir: resolve(after, 'montaj_assets/render/test/fixtures/fonts') })
  return { id, isCaption: true, componentPath, props, htmlPath: b.htmlPath, boundary: b.boundary, needsGoogleFonts: b.needsGoogleFonts, propsCache: new Map(),
    fps: 30, width: W, height: H, captureScale: 1, frameCount: frames, startSeconds: 0, endSeconds: frames / 30, outputPath: join(L.WORK, `${id}-${style}.mkv`),
    opaque: false, subframes: 1, frameStart: 0, frameEnd: frames, chunkIndex: 0, totalChunks: 1 }
}
const CHUNKS = HELD ? [
  ['pop', 'a long word', held('determination'), 36, 100], ['pop', 'a short word', held('garden'), 36, 40], ['pop', 'a long word, moved', held('determination', { offsetX: 4.7, offsetY: -9.1 }), 36, 90],
  ['word-by-word', 'a long word', held('determination'), 36, 100], ['word-by-word', 'a short word', held('garden'), 36, 32],
] : [
  ['clean', 'in its place', L.track(4), 45], ['clean', 'moved', L.track(4, moved), 45], ['clean', 'two at once', L.mixed(4), 90],
  ...['outline', 'karaoke', off ? 'highlight-box' : 'phrase'].flatMap((style) => [[style, 'in its place', L.track(4), 45], [style, 'moved', L.track(4, moved), 45], [style, 'two at once', L.mixed(4), 45]]),
  ['word-by-word', 'in its place', L.track(4), 45], ['word-by-word', 'moved', L.track(4, moved), 45],
]
const ORDERS = [['old A', 'old B', 'sheets'], ['old A', 'sheets', 'old B'], ['sheets', 'old A', 'old B']]
const PAIRS = { 'old against old': ['old A', 'old B'], 'old against sheets': ['old A', 'sheets'] }

const wa = await A.launchWorkerBrowser({ needsGoogleFonts: true, gpuCompositing: false }), wb = await B.launchWorkerBrowser({ needsGoogleFonts: true, gpuCompositing: false })
// On sheets: how often each picture is taken. What the page was last asked to show says which picture it is.
let takes = new Map()
const { newPage } = wb.browser
wb.browser.newPage = async (...a) => {
  const page = await newPage.apply(wb.browser, a), shot = page.screenshot.bind(page), evaluate = page.evaluate.bind(page)
  let shown = 'a frame'
  page.evaluate = (f, ...b) => { if (f?.name === 'showCopies') shown = b[1].strip ? `sheet ${b[1].from}` : 'the strip'; return evaluate(f, ...b) }
  page.screenshot = (...b) => { takes.set(shown, (takes.get(shown) ?? 0) + 1); return shot(...b) }
  return page
}
const back = { chunks: 0, of: 0, why: [] }
const jobs = []
for (const [style, set, segments, frames, fontSize] of CHUNKS) {
  const id = `c${jobs.length}`, job = HELD ? await heldJob(A, { style, segments, frames, id, fontSize }) : await L.makeJob(A, { style, segments, frames, scale: 1, id })
  // Per frame: every version of it that came out, how often each way made it, and a file that holds it.
  jobs.push({ name: `${style}, ${set}`, style, frames, job, rows: 0, versions: Array.from({ length: frames }, () => new Map()) })
}
const pairs = [] // { pair, c, round, k, x, y }: frames of a pair that are not the same
const compared = {}
let n = 0
const started = Date.now()
async function capture(c, way) {
  const [E, w] = way === 'sheets' ? [B, wb] : [A, wa]
  let log = '', file
  if (way === 'sheets') { takes = new Map(); back.of++ }
  const write = process.stderr.write
  process.stderr.write = (s) => { log += s; return true }
  try {
    file = (await E.renderChunk(w, { ...c.job, componentPath: c.job.componentPath.replace(A.R, E.R), outputPath: c.job.outputPath.replace('.mkv', `-${n++}.mkv`) }, { threads: 2 })).webmPath
  } finally { process.stderr.write = write }
  if (way === 'sheets') {
    const rows = Number(/: (\d+) frames to a picture/.exec(log)?.[1] ?? 1)
    if (rows === 1 || log.includes('one frame to a picture')) { back.chunks++; back.why.push(/one frame to a picture \(([^\n]*)\)/.exec(log)?.[1]); throw new Error(`not on sheets: ${log.slice(0, 250)}`) }
    ;(c.takes ??= []).push([...takes].filter(([what]) => what.startsWith('sheet ')).map(([, times]) => times))
    c.rows = rows
  }
  const p = packets(file)
  if (p.length !== c.frames) throw new Error(`${way}: ${p.length} frames`)
  let holds = false
  p.forEach((md5, k) => {
    const v = c.versions[k].get(md5) ?? { old: 0, sheets: 0, file }
    if (v.file === file) holds = true
    v[way === 'sheets' ? 'sheets' : 'old']++
    c.versions[k].set(md5, v)
  })
  if (!holds) rmSync(file, { force: true })
  c.now[way] = p
}
for (let round = 0; round < Number(rounds); round++) {
  for (const c of jobs) {
    c.now = {}
    try { for (const way of ORDERS[(round + Number(first)) % 3]) await capture(c, way) } catch (e) {
      // A chunk that fails is left out of this round, whichever way it was.
      say(`RESULT LEFT OUT | round ${round + 1} | ${c.name} | ${String(e?.message ?? e).slice(0, 300)}`)
      continue
    }
    for (const [pair, [x, y]] of Object.entries(PAIRS)) {
      const t = compared[pair] ??= {}
      t[c.style] = (t[c.style] ?? 0) + c.frames
      c.now[x].forEach((md5, k) => { if (md5 !== c.now[y][k]) pairs.push({ pair, c, round, k, x: md5, y: c.now[y][k] }) })
    }
  }
  if (!compared['old against sheets']) throw new Error('no chunk came through all three ways: nothing to measure')
  if (round % 4 === 3) say(`round ${round + 1}: ${((Date.now() - started) / 60000).toFixed(0)} min, ${pairs.filter((p) => p.pair === 'old against old').length} and ${pairs.filter((p) => p.pair === 'old against sheets').length} frames so far`)
}

for (let i = jobs.length - 1; i >= 0; i--) if (!jobs[i].versions[0].size) { say(`RESULT NOTHING | ${jobs[i].name}`); jobs.splice(i, 1) }
const most = (c, k) => [...c.versions[k]].sort((a, b) => b[1].old + b[1].sheets - a[1].old - a[1].sheets)[0][0]
const pixels = (c, k, md5) => frame(c.versions[k].get(md5).file, k)
/** The rows of the canvas a chunk's captions are drawn on, from its alpha as most captures have it. */
function strip(c) {
  let y0 = H, y1 = 0
  for (let k = 0; k < c.frames; k += 3) {
    const p = pixels(c, k, most(c, k)), at = W * H * 1.5
    for (let y = 0; y < H; y++) if (p.subarray(at + y * W, at + (y + 1) * W).some((v) => v)) { y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1) }
  }
  return [y0 - MARGIN, y1 + MARGIN]
}
/** The boxes around what changes from frame k - 1 to frame k, in pixels of the canvas. */
function changes(c, k) {
  const q = pixels(c, k, most(c, k)), p = k ? pixels(c, k - 1, most(c, k - 1)) : EMPTY, cw = W / CELL, ch = H / CELL, cells = new Map()
  for (const [, at, step] of PLANES) {
    const w = W / step, h = H / step
    for (let i = 0; i < w * h; i++) if (p[at + i] !== q[at + i]) {
      const x = (i % w) * step, y = Math.floor(i / w) * step, id = Math.floor(y / CELL) * cw + Math.floor(x / CELL), b = cells.get(id) ?? [x, y, x + step, y + step]
      cells.set(id, [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x + step), Math.max(b[3], y + step)])
    }
  }
  const boxes = [], todo = new Set(cells.keys())
  while (todo.size) {
    const queue = [todo.values().next().value], box = [W, H, 0, 0]
    todo.delete(queue[0])
    while (queue.length) {
      const id = queue.pop(), b = cells.get(id), x = id % cw, y = Math.floor(id / cw)
      box[0] = Math.min(box[0], b[0]); box[1] = Math.min(box[1], b[1]); box[2] = Math.max(box[2], b[2]); box[3] = Math.max(box[3], b[3])
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const next = (y + dy) * cw + x + dx
        if (x + dx >= 0 && x + dx < cw && y + dy >= 0 && y + dy < ch && todo.delete(next)) queue.push(next)
      }
    }
    boxes.push(box)
  }
  return boxes
}
/** By how much two versions of a frame differ once they are laid over black or white, as an export lays them over its picture. */
function seenOver(p, q) {
  const alpha = W * H * 1.5
  let most = 0
  const over = (a, b, x, y, ground) => { most = Math.max(most, Math.abs((x - ground) * a - (y - ground) * b) / 255) }
  for (let i = 0; i < W * H; i++) {
    const a = p[alpha + i], b = q[alpha + i], x = p[i], y = q[i]
    if ((a || b) && (a !== b || x !== y)) { over(a, b, x, y, 16); over(a, b, x, y, 235) }
  }
  for (const at of [W * H, W * H * 1.25]) for (let y = 0; y < H / 2; y++) for (let x = 0; x < W / 2; x++) {
    const i = y * (W / 2) + x, j = alpha + 2 * y * W + 2 * x, mean = (f) => (f[j] + f[j + 1] + f[j + W] + f[j + W + 1]) / 4, a = mean(p), b = mean(q)
    if ((a || b) && (a !== b || p[at + i] !== q[at + i])) over(a, b, p[at + i], q[at + i], 128)
  }
  return most
}
/** How two versions of a frame differ. */
const known = new Map()
function difference(c, k, x, y) {
  const key = [c.name, k, x, y].sort().join('|')
  if (known.has(key)) return known.get(key)
  const p = pixels(c, k, x), q = pixels(c, k, y), boxes = changes(c, k), [y0, y1] = c.strip ??= strip(c)
  const out = { values: 0, most: 0, inStrip: 0, edge: 0, within: 0, elsewhere: 0, planes: {}, sizes: {}, far: [], box: [W, H, 0, 0], columns: new Set(), rows: new Set() }
  for (const [plane, at, step] of PLANES) for (let i = 0, w = W / step; i < w * (H / step); i++) {
    const d = Math.abs(p[at + i] - q[at + i])
    if (!d) continue
    const px = (i % w) * step, py = Math.floor(i / w) * step
    out.values++; out.most = Math.max(out.most, d); out.planes[plane] = (out.planes[plane] ?? 0) + 1; out.sizes[d] = (out.sizes[d] ?? 0) + 1
    out.columns.add(px); out.rows.add(py)
    out.box = [Math.min(out.box[0], px), Math.min(out.box[1], py), Math.max(out.box[2], px + step), Math.max(out.box[3], py + step)]
    if (py >= y0 && py + step <= y1) out.inStrip++
    // How far inside the nearest box of what changed (or outside it: below 0).
    let deep = -Infinity
    for (const [bx0, by0, bx1, by1] of boxes) {
      const sides = [px - bx0, py - by0, bx1 - px - step, by1 - py - step], least = Math.min(...sides)
      deep = Math.max(deep, least >= 0 ? least : -Math.hypot(Math.max(0, -sides[0], -sides[2]), Math.max(0, -sides[1], -sides[3])))
    }
    if (Math.abs(deep) <= NEAR) out.edge++
    else if (deep > 0) out.within++
    else { out.elsewhere++; out.far.push(-deep) }
  }
  out.boxes = boxes
  out.seen = seenOver(p, q)
  known.set(key, out)
  return out
}
const middle = (list) => { const s = [...list].sort((a, b) => a - b); return s.length ? `${s[0]}, ${s[Math.floor(s.length / 2)]}, ${s.at(-1)}` : 'none' }
const thousand = (a, b) => `${(1000 * a / b).toFixed(2)} in a thousand`
/** The place in the picture, over blue, as a small PNG in the log. */
function crop(file, k, [x0, y0, x1, y1]) {
  const w = Math.min(320, x1 - x0 + 80), h = Math.min(200, y1 - y0 + 80), x = Math.max(0, Math.min(W - w, x0 - 40)), y = Math.max(0, Math.min(H - h, y0 - 40))
  return `at ${x},${y} ${run(['-i', file, '-filter_complex', `color=c=0x305070:s=${W}x${H}[b];[0:v]select='eq(n,${k})',setpts=0[f];[b][f]overlay=shortest=1,crop=${w}:${h}:${x}:${y}`, '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', '-']).toString('base64')}`
}

const where = `${process.platform} ${process.arch} ${process.env.MORE_ARGS ?? ''}`
say(`RESULT turns | ${where} | ${rounds} rounds of ${jobs.length} chunks, ${jobs.reduce((s, c) => s + c.frames, 0)} frames a round, ${((Date.now() - started) / 60000).toFixed(0)} min | frames to a picture: ${jobs.map((c) => c.rows)}`)
say(`RESULT most sheets are not as most of the old way in ${jobs.reduce((s, c) => s + c.versions.filter((v) => { const top = (way) => [...v].sort((a, b) => b[1][way] - a[1][way])[0][0]; return top('old') !== top('sheets') }).length, 0)} of ${jobs.reduce((s, c) => s + c.frames, 0)} frames`)
// How often the pictures of the sheets were taken: where two in a row have to be the same, twice at least, but one with nothing on it once.
{
  const count = (lists) => { const by = {}; for (const times of lists.flat()) by[times] = (by[times] ?? 0) + 1; return by }
  const words = (by) => Object.entries(by).map(([times, pictures]) => `${pictures} taken ${times} time${times === '1' ? '' : 's'}`).join(', ')
  for (const c of jobs) say(`RESULT AGAIN | ${c.name} | ${c.takes.length} times ${Math.ceil(c.frames / c.rows)} pictures of up to ${c.rows} frames | ${words(count(c.takes))}`)
  const all = count(jobs.flatMap((c) => c.takes)), again = Object.entries(all).reduce((a, [times, pictures]) => a + (times > 2 ? pictures : 0), 0), pictures = Object.values(all).reduce((a, b) => a + b, 0)
  say(`RESULT AGAIN all | ${where} | ${words(all)} | a third time or more: ${again} of ${pictures} pictures | chunks that went back to one frame to a picture: ${back.chunks} of ${back.of}${back.why.length ? ` (${[...new Set(back.why)].join('; ')})` : ''}`)
}
for (const [pair, by] of Object.entries(compared)) {
  const total = Object.values(by).reduce((a, b) => a + b, 0), list = pairs.filter((p) => p.pair === pair), d = list.map((p) => difference(p.c, p.k, p.x, p.y)), sum = (f) => d.reduce((a, b) => a + b[f], 0)
  say(`RESULT PAIR ${pair} | ${total} frames compared | ${list.length} differ, ${thousand(list.length, total)} | by up to ${Math.max(0, ...d.map((x) => x.most))} of 255, laid over black or white by up to ${Math.max(0, ...d.map((x) => x.seen)).toFixed(1)} | values in such a frame (least, middle, most): ${middle(d.map((x) => x.values))} of ${BYTES} | in the strip of the captions: ${sum('inStrip')} of ${sum('values')} | at the edge of what changes at that frame (within ${NEAR} pixels): ${sum('edge')}, inside it: ${sum('within')}, elsewhere: ${sum('elsewhere')}`)
  for (const [style, frames] of Object.entries(by)) {
    const mine = list.filter((p) => p.c.style === style), e = mine.map((p) => difference(p.c, p.k, p.x, p.y))
    say(`RESULT PAIR ${pair} | ${style} | ${mine.length} of ${frames} differ, ${thousand(mine.length, frames)} | by up to ${Math.max(0, ...e.map((x) => x.most))}, laid over black or white ${Math.max(0, ...e.map((x) => x.seen)).toFixed(1)}`)
  }
}
// Which of the two it was: a version of a frame that is not the one most captures made.
let shown = 0
for (const way of ['old', 'sheets']) {
  let frames = 0, odd = 0, largest = 0
  const events = new Set()
  for (const c of jobs) c.versions.forEach((versions, k) => {
    const top = most(c, k)
    for (const [md5, v] of versions) {
      frames += v[way]
      if (md5 === top || !v[way]) continue
      odd += v[way]
      const d = difference(c, k, top, md5)
      largest = Math.max(largest, d.most)
      const event = `${c.name} ${way === 'sheets' ? Math.floor(k / c.rows) : k} ${v.file}`, first = !events.has(event)
      events.add(event)
      if (shown++ < 120) say(`RESULT ODD ${way} | ${c.name} | frame ${k}${way === 'sheets' ? ` (picture ${Math.floor(k / c.rows)} of ${c.rows} frames)` : ''}, ${v[way]} times | ${d.values} values by up to ${d.most}, laid over black or white ${d.seen.toFixed(1)}, sizes ${JSON.stringify(d.sizes)}, planes ${JSON.stringify(d.planes)} | in ${d.columns.size} columns and ${d.rows.size} rows of x ${d.box[0]}-${d.box[2]} y ${d.box[1]}-${d.box[3]}, strip y ${c.strip} | edge ${d.edge}, inside ${d.within}, elsewhere ${d.elsewhere} (${middle(d.far.map((x) => Math.round(x)))} pixels away) | what changes: ${JSON.stringify(d.boxes.slice(0, 6))}`)
      if (first && events.size <= 5) try { say(`RESULT IMG ${way} ${c.name} ${k} odd ${crop(v.file, k, d.box)}`); say(`RESULT IMG ${way} ${c.name} ${k} as most ${crop(versions.get(top).file, k, d.box)}`) } catch (e) { say('no picture:', String(e).slice(0, 200)) }
    }
  })
  say(`RESULT WAY ${way} | ${frames} frames captured | not as most: ${odd}, ${thousand(odd, frames)}, in ${events.size} pictures or more | by up to ${largest} of 255`)
}
for (const c of jobs) if (c.job.workDir) A.cleanupBundle(c.job.workDir)
await Promise.all([wa.close(), wb.close()])
process.exit(0)
