// usage: node marks.mjs <checkout>   Words of one sign: which of them have nothing in the lower half of their box, so that their chunk goes one frame to a picture?
// Each sign by itself between two words, in every style, 1080p (highlight-box at 4K). Prints per sign the styles that stay on sheets and those that do not.
import { rmSync } from 'node:fs'
import * as L from './lib.mjs'
const E = await L.engine(process.argv[2]), { say } = L
const w = await E.launchWorkerBrowser({ needsGoogleFonts: true, gpuCompositing: false })
const SIGNS = { 'a': 'a letter', '"': 'quote mark', '\u201C': 'opening quote mark', '\u201D': 'closing quote mark', '\u2019': 'apostrophe', '*': 'asterisk', '\u00B0': 'degree', '-': 'hyphen', '\u2014': 'long dash', '\u2026': 'ellipsis', '.': 'full stop', ',': 'comma',
  '\u3002': 'ideographic full stop', '\u3001': 'ideographic comma', '\u30FB': 'middle dot', '\u300C': 'opening corner bracket', '\u266A': 'note', '&': 'and' }
const count = {}
for (const [sign, name] of Object.entries(SIGNS)) {
  const stays = [], back = {}
  for (const style of L.STYLES) {
    const words = ['garden', sign, 'opens'].map((word, i) => ({ word, start: 0.1 + 0.2 * i, end: 0.3 + 0.2 * i }))
    const job = await L.makeJob(E, { style, segments: [{ id: 'a', start: 0.1, end: 0.7, text: words.map((x) => x.word).join(' '), words }], frames: 24, scale: style === 'highlight-box' ? 2 : 1, id: `s-${style}` })
    let log = ''
    const write = process.stderr.write
    process.stderr.write = (s) => { log += s; return true }
    try { rmSync((await E.renderChunk(w, job, { threads: 2 })).webmPath, { force: true }) } finally { process.stderr.write = write }
    const why = /one frame to a picture \(([^\n]*)\)/.exec(log)?.[1]
    if (why) (back[why] ??= []).push(style)
    else stays.push(style)
    if (job.workDir) E.cleanupBundle(job.workDir)
  }
  say(`RESULT SIGN | ${name} U+${sign.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')} | on sheets: ${stays.length} of ${L.STYLES.length} | not: ${JSON.stringify(back)}`)
}
await w.close()
process.exit(0)
