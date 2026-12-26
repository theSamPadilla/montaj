// props.exposureFrom through render.js itself, in Chrome with a fake cinematic host: each shot's picture is a grey of the
// level it was drawn at. What an export and a still are drawn at, what they keep, and what they say when a measurement fails.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { FFMPEG } from '../ffmpeg-bin.js'

const RENDER_JS = join(dirname(fileURLToPath(import.meta.url)), '..', 'render.js')
const roots = []
after(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }) })

const HOST = `import { appendFileSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
const dir = import.meta.dirname, mode = () => readFileSync(join(dir, 'mode'), 'utf8')
const say = (...a) => appendFileSync(join(dir, 'calls'), JSON.stringify(a) + '\\n')
const name = (job) => job.id.split('--')[1], own = (job) => job.props.own
export const version = 'test-host'
export const cacheKey = (job) => JSON.stringify([own(job), job.exposureSpec ? own(job.exposureSpec) : null])
export const estimateKey = (job) => 'est-' + own(job)
export async function captureChunk({ job, write, onFrame }) {
  const k = job.exposure?.k ?? own(job)
  say('draw', name(job), k)
  const png = spawnSync(${JSON.stringify(FFMPEG)}, ['-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=' + job.width * job.captureScale + 'x' + job.height * job.captureScale, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-'], { maxBuffer: 1 << 28 }).stdout
  for (let f = job.frameStart; f < job.frameEnd; f++) { await write(png); onFrame?.({ frame: f, ms: 5 }) }
}
async function measured({ page, job }) {
  if (!page) return null
  say('measure', name(job))
  const m = mode()
  if (m === 'fails') throw new Error('the graphics chip was busy')
  if (m === 'crashes') { (await page.createCDPSession()).send('Page.crash').catch(() => {}); await page.waitForFunction(() => false, { timeout: 0 }) }
  if (m === 'no knee') return { k: 7 }
  return { k: own(job), knee: 0.4 }
}
export const shotExposure = mode() === 'old' ? undefined : measured
`

/** Three shots: `a` and `c` take their exposure from `b` (or from `from`). */
function project(from = 'b') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'exposure-from-export-')))
  roots.push(dir)
  const stage = join(dir, 'stage.jsx')
  writeFileSync(stage, 'export default function Stage() { return <div style={{ width: "100%", height: "100%", background: "#444" }} /> }\n')
  writeFileSync(join(dir, 'host.mjs'), HOST)
  const save = (b = 90) => writeFileSync(join(dir, 'project.json'), JSON.stringify({
    version: '0.2', id: 'p', name: 'p', projectType: 'editing', settings: { resolution: [320, 180], fps: 30, look3d: 'cinematic' },
    tracks: [{ id: 't', type: 'overlay', items: [['a', 10, from], ['b', b], ['c', 30, from]].map(([id, own, of], i) => ({
      id, type: 'overlay', src: stage, start: i / 5, end: (i + 1) / 5, opaque: true, props: { own, ...(of ? { exposureFrom: of } : {}) } })) }],
  }))
  save()
  const run = (mode, ...args) => {
    writeFileSync(join(dir, 'mode'), mode)
    writeFileSync(join(dir, 'calls'), '')
    const r = spawnSync(process.execPath, [RENDER_JS, join(dir, 'project.json'), ...args], {
      env: { ...process.env, MONTAJ_SCENE3D_STAGE: stage, MONTAJ_SCENE3D_NATIVE: join(dir, 'host.mjs'), MONTAJ_RENDER_SOFTWARE_3D: '1' }, encoding: 'utf8', timeout: 180_000 })
    assert.equal(r.status, 0, r.stderr)
    const calls = readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    return {
      stdout: r.stdout, drawn: Object.fromEntries(calls.filter((c) => c[0] === 'draw').map((c) => [c[1], c[2]])),
      measured: calls.filter((c) => c[0] === 'measure').map((c) => c[1]),
      warned: r.stderr.split('\n').filter((l) => /page warning: model3d: .*exposure/.test(l)),
    }
  }
  return { save, still: (mode) => run(mode, '--cinematic-test', '--keep-frames', '--at', '0.1'), export: (mode) => run(mode, '--out', join(dir, 'out.mp4')) }
}

test('an export draws the shots at the one they name, measured once, and keeps them until that one changes', () => {
  const p = project(), first = p.export('new')
  assert.deepEqual(first.drawn, { a: 90, b: 90, c: 90 })
  assert.deepEqual([first.measured, first.warned], [['b'], []])
  assert.deepEqual(p.export('new').drawn, {})
  p.save(120)
  assert.deepEqual(p.export('new').drawn, { a: 120, b: 120, c: 120 })
})

// Chrome on GitHub's Linux machine never says that a page crashed (no event at all, whatever its options; Windows and macOS
// do within a second), so there a crashed page is waited for, here as in every other capture.
for (const mode of ['fails', 'no knee', 'crashes']) {
  test(`a measurement that goes wrong (${mode}): the export finishes and says so, and the next one draws those shots again`, { skip: mode === 'crashes' && process.platform === 'linux' && 'this Chrome reports no page crash' }, () => {
    const p = project(), first = p.export(mode)
    assert.deepEqual(first.drawn, { a: 10, b: 90, c: 30 })
    assert.equal(first.warned.length, 1)
    assert.match(first.warned[0], /"b" could not be measured/)
    const next = p.export('new')
    assert.deepEqual([next.drawn, next.warned], [{ a: 90, c: 90 }, []])
  })
}

test('a host that measures no shot for another says so on every export, and its shots are kept as their own', () => {
  const p = project(), first = p.export('old'), next = p.export('old')
  assert.deepEqual([first.drawn, next.drawn], [{ a: 10, b: 90, c: 30 }, {}])
  for (const r of [first, next]) {
    assert.equal(r.warned.length, 1)
    assert.match(r.warned[0], /"a", "c" keep their own exposure: this renderer cannot/)
  }
  assert.deepEqual(p.export('new').drawn, { a: 90, c: 90 })
})

test('two shots that name a missing one: one warning', () => {
  const r = project('gone').export('new')
  assert.deepEqual(r.drawn, { a: 10, b: 90, c: 30 })
  assert.equal(r.warned.length, 1)
})

test('a still is drawn at the named shot too, and one whose measurement failed is not kept', () => {
  const p = project(), first = p.still('fails')
  assert.deepEqual([first.drawn, first.warned.length], [{ a: 10 }, 1])
  assert.ok(existsSync(JSON.parse(first.stdout.trim().split('\n').pop()).stills[0].path))
  const next = p.still('new')
  assert.deepEqual([next.drawn, next.measured, next.warned], [{ a: 90 }, ['b'], []])
  assert.deepEqual(p.still('new').drawn, {})
})
