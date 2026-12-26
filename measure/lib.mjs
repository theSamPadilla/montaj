// Shared by the measuring scripts: the checkout's own render engine, made-up caption tracks, pictures to numbers, and what a run costs.
import cp from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import zlib from 'node:zlib'

export const say = (...a) => console.log(...a)

// ---- every ffmpeg a run starts says what it used (-benchmark); its own output is unchanged
export const ff = { cpu: 0, runs: 0, rss: 0 }
const realSpawn = cp.spawn
cp.spawn = function (cmd, args, ...rest) {
  if (!/ffmpeg(\.exe)?$/i.test(String(cmd))) return realSpawn.call(this, cmd, args, ...rest)
  const child = realSpawn.call(this, cmd, ['-benchmark', ...args], ...rest)
  let tail = ''
  child.stderr?.on('data', (d) => { tail = (tail + d).slice(-6000) })
  child.on('close', () => {
    const t = /bench: utime=([\d.]+)s stime=([\d.]+)s/.exec(tail), m = /bench: maxrss=(\d+)/.exec(tail)
    ff.runs++
    if (t) ff.cpu += Number(t[1]) + Number(t[2])
    else say('no benchmark line from ffmpeg:', tail.slice(-300))
    if (m) ff.rss = Math.max(ff.rss, Number(m[1]))
  })
  return child
}
syncBuiltinESMExports()

export async function engine(dir) {
  const R = resolve(dir, 'montaj_assets/render')
  const imp = (f) => import(pathToFileURL(join(R, f)).href)
  const E = { R }
  for (const f of ['bundle.js', 'renderer.js', 'page-guard.js', 'file-url.js', 'ffmpeg-bin.js', 'caption-spec.js']) Object.assign(E, await imp(f))
  const { Connection } = await imp('node_modules/puppeteer-core/lib/esm/puppeteer/cdp/Connection.js')
  E.wire = { n: 0, bytes: 0 }
  const send = Connection.prototype._rawSend, got = Connection.prototype.onMessage
  Connection.prototype._rawSend = function (...x) { E.wire.n++; E.wire.bytes += JSON.stringify(x[2] ?? null).length + 60; return send.apply(this, x) }
  Connection.prototype.onMessage = function (m) { E.wire.n++; E.wire.bytes += m.length; return got.call(this, m) }
  return E
}

export const WORK = realpathSync(mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'captions-')))
export const WS = join(WORK, 'ws', 'proj')
mkdirSync(WS, { recursive: true })
process.env.MONTAJ_WORKSPACE_DIR = join(WORK, 'ws')

// ---- made-up text, 4 words a caption, a short gap now and then
const TEXT = 'the small garden behind the old station opens at seven and the first people to arrive are always the ones with the longest list of things to carry home before the rain starts again'.split(' ')
const ACCENT = { 2: 'serif', 5: 'script', 9: 'sans' }
export function track(seconds, seg = {}, { from = 0.2, per = 4, pace = 1 } = {}) {
  const segs = []
  let t = from, i = 0
  while (t < seconds - 0.3) {
    const words = [], start = t
    for (let k = 0; k < per && t < seconds - 0.2; k++, i++) {
      const word = TEXT[i % TEXT.length], d = (0.16 + 0.035 * word.length) * pace * (pace > 1 ? 0.4 + 1.2 * ((i * 7) % 10) / 9 : 1)
      words.push({ word, start: +t.toFixed(3), end: +(t + d).toFixed(3), ...(ACCENT[i % 11] ? { accent: ACCENT[i % 11] } : {}), ...(i % 7 === 6 ? { color: '#7dd3fc' } : {}) })
      t += d
    }
    segs.push({ id: `c${segs.length}`, start: +start.toFixed(3), end: +t.toFixed(3), text: words.map((w) => w.word).join(' '), words, ...seg })
    if (segs.length % 3 === 0) t += 0.35
  }
  return segs
}
/** Two captions at once in different places, a translated line, an emoji, right-to-left words and a font of its own. */
export function mixed(seconds) {
  const base = track(seconds, { lane: 0 }).map((s, i) => {
    const words = s.words.map((w, k) => (i % 3 === 1 && k === 1 ? { ...w, word: '\u{1F389}' } : i % 3 === 2 && k < 2 ? { ...w, word: ['\u05D4\u05D2\u05DF', '\u05D4\u05E7\u05D8\u05DF'][k] } : w))
    return { ...s, words, text: words.map((w) => w.word).join(' '), ...(i % 2 ? { fontFamily: '"Bebas Neue", sans-serif', googleFonts: ['Bebas+Neue'] } : {}) }
  })
  const lines = base.map((s, i) => ({ id: `t${i}`, start: s.start, end: s.end, lang: 'es', translationOf: [s.id], text: 'el jard\u00EDn abre a las siete' }))
  const second = track(seconds, { lane: 1, offsetX: -3.3, offsetY: -23.4, fontSize: 43 }, { from: 0.45, per: 3 }).map((s) => ({ ...s, id: `b${s.id}` }))
  return [...base, ...lines, ...second]
}
export const STYLES = ['word-by-word', 'pop', 'karaoke', 'subtitle', 'highlight-box', 'outline', 'clean', 'accent', 'plate', 'phrase']

export async function makeJob(E, { style, segments, frames, fps = 30, scale = 1, size: [width, height] = [1080, 1920], id = 'captions', out = WORK, extra = {} }) {
  const fields = E.captionOverlayFields({ style, segments, ...extra })
  const b = await E.bundleComponent({ componentPath: fields.componentPath, props: fields.props, fps, durationFrames: frames, width, height, googleFonts: fields.googleFonts, projectDir: WS })
  return { id, isCaption: true, componentPath: fields.componentPath, props: fields.props, htmlPath: b.htmlPath, workDir: b.workDir, boundary: b.boundary, needsGoogleFonts: b.needsGoogleFonts, propsCache: new Map(),
    fps, width, height, captureScale: scale, frameCount: frames, startSeconds: 0, endSeconds: frames / fps, outputPath: join(out, `${id}-${style}.mkv`),
    opaque: false, subframes: 1, sdrMaster: true, frameStart: 0, frameEnd: frames, chunkIndex: 0, totalChunks: 1 }
}

/** The chunk's page, opened as the engine opens it. */
export async function openPage(E, worker, job) {
  const page = await worker.browser.newPage()
  page.on('pageerror', (e) => say('PAGE ERROR', e.message))
  await page.setViewport({ width: job.width, height: job.height, deviceScaleFactor: job.captureScale })
  await E.installPageGuard(page, { boundary: job.boundary, propsCache: job.propsCache, needsGoogleFonts: job.needsGoogleFonts })
  await page.goto(E.toFileHref(job.htmlPath), { waitUntil: 'networkidle0' })
  await page.evaluate(() => { document.documentElement.style.background = 'transparent'; document.body.style.background = 'transparent' })
  return page
}

// ---- pictures
export const filters = [0, 0, 0, 0, 0]
/** An 8-bit PNG as RGBA. */
export function decode(png) {
  let p = 8, w = 0, h = 0, ct = 0
  const z = []
  while (p < png.length) {
    const n = png.readUInt32BE(p), ty = png.toString('latin1', p + 4, p + 8), d = png.subarray(p + 8, p + 8 + n)
    if (ty === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); ct = d[9] } else if (ty === 'IDAT') z.push(d)
    p += 12 + n
  }
  const bpp = ct === 6 ? 4 : 3, st = w * bpp, raw = zlib.inflateSync(Buffer.concat(z)), out = Buffer.alloc(st * h)
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (st + 1)], s = y * (st + 1) + 1, o = y * st, up = o - st
    filters[ft]++
    if (ft === 0) raw.copy(out, o, s, s + st)
    else for (let i = 0; i < st; i++) {
      const a = i >= bpp ? out[o + i - bpp] : 0, b = y ? out[up + i] : 0
      let v = a
      if (ft === 2) v = b
      else if (ft === 3) v = (a + b) >> 1
      else if (ft === 4) { const c = y && i >= bpp ? out[up + i - bpp] : 0, q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); v = pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
      out[o + i] = raw[s + i] + v
    }
  }
  if (bpp === 4) return { w, h, px: out }
  const px = Buffer.alloc(w * h * 4, 255)
  for (let i = 0; i < w * h; i++) { px[i * 4] = out[i * 3]; px[i * 4 + 1] = out[i * 3 + 1]; px[i * 4 + 2] = out[i * 3 + 2] }
  return { w, h, px }
}
/** The first and one past the last row with anything drawn on it, or null. */
export function inkRows({ w, h, px }) {
  const st = w * 4, zero = Buffer.alloc(st)
  let a = 0, b = h
  while (a < h && px.compare(zero, 0, st, a * st, (a + 1) * st) === 0) a++
  if (a === h) return null
  while (px.compare(zero, 0, st, (b - 1) * st, b * st) === 0) b--
  return [a, b]
}

// ---- what the browser's processes used, the ones that ended included (read before each page closes)
export async function chromeMeter(worker) {
  const s = await worker.browser.target().createCDPSession(), seen = new Map()
  const read = async () => { for (const p of (await s.send('SystemInfo.getProcessInfo')).processInfo) seen.set(p.id, { type: p.type, cpu: Math.max(seen.get(p.id)?.cpu ?? 0, p.cpuTime) }) }
  const open = worker.browser.newPage.bind(worker.browser)
  worker.browser.newPage = async (...a) => { const page = await open(...a), close = page.close.bind(page); page.close = async (...b) => { await read().catch(() => {}); return close(...b) }; return page }
  return async () => { await read(); let n = 0; for (const p of seen.values()) n += p.cpu; return n }
}
