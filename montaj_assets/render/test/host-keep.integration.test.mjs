// captureChunk's `{ keep: false }` through render.js itself, in Chrome with a fake cinematic host: a chunk that holds a picture
// which is still wrong goes into the export and is drawn again by the next one; the others are reused. A still likewise.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { FFMPEG } from '../ffmpeg-bin.js'

const RENDER_JS = join(dirname(fileURLToPath(import.meta.url)), '..', 'render.js')
const NOTE = 'Picture 7 came out wrong.'
const roots = []
after(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }) })

const HOST = `import { appendFileSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
const dir = import.meta.dirname
export const version = 'test-host'
export const cacheKey = () => 'same'
export const estimateKey = (job) => 'est-' + job.props.id
export async function captureChunk({ job, write, onFrame }) {
  const name = job.id.split('--')[1]
  appendFileSync(join(dir, 'calls'), name + ' ' + job.frameStart + '\\n')
  const png = spawnSync(${JSON.stringify(FFMPEG)}, ['-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=' + job.width * job.captureScale + 'x' + job.height * job.captureScale, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-'], { maxBuffer: 1 << 28 }).stdout
  for (let f = job.frameStart; f < job.frameEnd; f++) { await write(png); onFrame?.({ frame: f, ms: 5 }) }
  if (name === 'b' && readFileSync(join(dir, 'mode'), 'utf8') === 'wrong') return { notes: [${JSON.stringify(NOTE)}], keep: false }
  return { keep: true }
}
`

function project() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'host-keep-')))
  roots.push(dir)
  const stage = join(dir, 'stage.jsx')
  writeFileSync(stage, 'export default function Stage() { return <div style={{ width: "100%", height: "100%", background: "#444" }} /> }\n')
  writeFileSync(join(dir, 'host.mjs'), HOST)
  writeFileSync(join(dir, 'project.json'), JSON.stringify({
    version: '0.2', id: 'p', name: 'p', projectType: 'editing', settings: { resolution: [320, 180], fps: 30, look3d: 'cinematic' },
    tracks: [{ id: 't', type: 'overlay', items: ['a', 'b', 'c'].map((id, i) => ({ id, type: 'overlay', src: stage, start: i / 5, end: (i + 1) / 5, opaque: true, props: { id } })) }],
  }))
  return (mode, ...args) => {
    writeFileSync(join(dir, 'mode'), mode)
    writeFileSync(join(dir, 'calls'), '')
    const r = spawnSync(process.execPath, [RENDER_JS, join(dir, 'project.json'), ...args, ...(args.length ? [] : ['--out', join(dir, 'out.mp4')])], {
      env: { ...process.env, MONTAJ_SCENE3D_STAGE: stage, MONTAJ_SCENE3D_NATIVE: join(dir, 'host.mjs'), MONTAJ_RENDER_SOFTWARE_3D: '1' }, encoding: 'utf8', timeout: 180_000 })
    assert.equal(r.status, 0, r.stderr)
    return {
      stdout: r.stdout, drawn: readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ')[0]).sort(),
      told: r.stderr.split('\n').filter((l) => l.includes('page warning: model3d: ') && l.includes(NOTE)).length, out: existsSync(join(dir, 'out.mp4')),
    }
  }
}

test('a piece with a wrong picture is in the export and drawn again by the next one, as long as it is wrong; good pieces are reused', () => {
  const run = project(), first = run('wrong')
  assert.deepEqual([first.drawn, first.told, first.out], [['a', 'b', 'c'], 1, true])
  const still = run('wrong')
  assert.deepEqual([still.drawn, still.told], [['b'], 1])
  const good = run('right')
  assert.deepEqual([good.drawn, good.told], [['b'], 0])
  assert.deepEqual(run('right').drawn, [])
})

test('a still that is wrong is shown and drawn again the next time', () => {
  const run = project(), still = (mode) => run(mode, '--cinematic-test', '--keep-frames', '--at', '0.3')
  const first = still('wrong')
  assert.deepEqual(first.drawn, ['b'])
  assert.ok(existsSync(JSON.parse(first.stdout.trim().split('\n').pop()).stills[0].path))
  assert.deepEqual(still('right').drawn, ['b'])
  assert.deepEqual(still('right').drawn, [])
})
