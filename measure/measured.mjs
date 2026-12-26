// usage: MORE_ARGS=<flag> node measured.mjs <checkout> <minutes>   How often is the picture that finds the strip of a chunk taken, until it comes out the same twice in a row?
// The first step of a chunk on sheets (captureSheets as it is, stopped once it has the strip), for 240 frames of each style at 1080p, again and again. Where two
// pictures of one chunk are not the same: by how much they differ, and whether they name the same rows.
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as L from './lib.mjs'
const [dir, minutes] = process.argv.slice(2), { say } = L, FRAMES = 240, enough = new Error('enough')
const E = await L.engine(dir)
const { captureSheets, whyNotSheets } = await import(pathToFileURL(join(E.R, 'caption-sheet.js')).href)
const w = await E.launchWorkerBrowser({ needsGoogleFonts: true, gpuCompositing: false })
const jobs = []
for (const style of L.STYLES) {
  const job = await L.makeJob(E, { style, segments: ['pop', 'word-by-word'].includes(style) ? L.track(8) : L.mixed(8), frames: FRAMES, id: `m-${style}` })
  jobs.push({ style, job, why: whyNotSheets(job), chunks: 0, takes: {}, back: {}, strips: new Set(), odd: [], ms: [] })
}
const add = (o, k) => { o[k] = (o[k] ?? 0) + 1 }
const end = Date.now() + Number(minutes) * 60000
while (Date.now() < end) for (const j of jobs) {
  if (j.why) continue
  const page = await L.openPage(E, w, j.job), shots = [], shot = page.screenshot.bind(page)
  page.screenshot = async (...a) => { const png = await shot(...a); shots.push(png); return png }
  let strip
  const from = Date.now()
  try {
    await captureSheets(page, j.job, { screenshot: E.screenshotOptionsFor(j.job), sinkFor: (sheet) => { strip = `${sheet.top}+${sheet.strip}`; throw enough }, frameDone() {}, log(m) { if (m.startsWith('one frame')) j.why = m } })
  } catch (e) { if (e !== enough) add(j.back, e.message) }
  await page.close()
  if (j.why) continue
  j.ms.push(Date.now() - from)
  j.chunks++
  add(j.takes, shots.length)
  if (strip) j.strips.add(strip)
  const kinds = []
  for (const png of shots) { const k = kinds.find((x) => x.png.equals(png)); if (k) k.n++; else kinds.push({ png, n: 1 }) }
  if (kinds.length > 1) {
    const [a, ...rest] = kinds.sort((x, y) => y.n - x.n).map((k) => ({ ...k, ...L.decode(k.png) }))
    for (const b of rest) {
      let values = 0, most = 0
      const columns = new Set(), rows = new Set()
      for (let i = 0; i < a.px.length; i++) { const d = Math.abs(a.px[i] - b.px[i]); if (d) { values++; most = Math.max(most, d); columns.add((i >> 2) % a.w); rows.add(Math.floor((i >> 2) / a.w)) } }
      const name = (p) => { const r = L.inkRows(p); return r ? r.join('-') : 'none' }
      j.odd.push({ values, most, columns: columns.size, rows: rows.size, same: name(a) === name(b) })
      if (j.odd.length <= 6) say(`RESULT ODD | ${j.style} | ${shots.length} pictures of a chunk, ${a.n} and ${b.n} the same | ${values} values by up to ${most} of 255, in ${columns.size} columns and ${rows.size} rows | drawn rows ${name(a)} and ${name(b)}`)
    }
  }
}
const all = {}, back = {}
let chunks = 0
for (const j of jobs) {
  if (j.why) { say(`RESULT MEASURED | ${j.style} | not on sheets: ${j.why}`); continue }
  chunks += j.chunks
  for (const [k, n] of Object.entries(j.takes)) all[k] = (all[k] ?? 0) + n
  for (const [k, n] of Object.entries(j.back)) back[k] = (back[k] ?? 0) + n
  const ms = [...j.ms].sort((a, b) => a - b)
  say(`RESULT MEASURED | ${j.style} | ${j.chunks} chunks of ${FRAMES} frames | pictures until two were the same, and in how many chunks: ${JSON.stringify(j.takes)} | not on sheets in the end: ${JSON.stringify(j.back)} | strips found: ${[...j.strips].join(' ')} | odd pictures: ${j.odd.length}, by up to ${Math.max(0, ...j.odd.map((o) => o.most))} of 255, ${j.odd.filter((o) => !o.same).length} with other rows | middle ${ms[ms.length >> 1]} ms`)
}
say(`RESULT MEASURED all | ${process.platform} ${process.arch} ${process.env.MORE_ARGS ?? ''} | ${chunks} chunks | ${JSON.stringify(all)} | not on sheets in the end: ${JSON.stringify(back)}`)
for (const j of jobs) if (j.job.workDir) E.cleanupBundle(j.job.workDir)
await w.close()
process.exit(0)
