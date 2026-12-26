// stop-signal.js: a stop from outside always ends render.js, with a code that is not 0. The rule on a fake process, then
// render.js itself in Chrome with a fake cinematic host (POSIX: Windows has no such signal, serve ends the tree there).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { FFMPEG } from '../ffmpeg-bin.js'
import { endOnStop, STOP_GRACE_MS } from '../stop-signal.js'

function fake() {
  const proc = new EventEmitter()
  proc.codes = []; proc.exit = (c) => { proc.codes.push(c) }; proc.stderr = { write() {} }
  return proc
}

test('with no Chrome open a stop ends it at once; with one it has the grace, and a second stop ends it now', async () => {
  const idle = fake()
  endOnStop({ busy: () => false, proc: idle })
  idle.emit('SIGTERM', 'SIGTERM')
  assert.deepEqual(idle.codes, [143])
  const busy = fake()
  endOnStop({ busy: () => true, graceMs: 50, proc: busy })
  busy.emit('SIGHUP', 'SIGHUP')
  assert.deepEqual(busy.codes, [])
  await new Promise((r) => setTimeout(r, 120))
  assert.deepEqual(busy.codes, [129])
  busy.emit('SIGTERM', 'SIGTERM')
  assert.deepEqual(busy.codes, [129, 129])
})

test('code 0 after a stop is not kept, its own failure code is, and a normal end is untouched', () => {
  const ended = (stop, code) => {
    const p = fake()
    endOnStop({ busy: () => true, graceMs: 1, proc: p })
    if (stop) p.emit('SIGTERM', 'SIGTERM')
    p.emit('exit', code)
    return p.exitCode
  }
  assert.deepEqual([ended(true, 0), ended(true, 1), ended(false, 0), ended(false, 1)], [143, undefined, undefined, undefined])
})

const RENDER_JS = join(dirname(fileURLToPath(import.meta.url)), '..', 'render.js')
const roots = []
after(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }) })
const HOST = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { join } from 'node:path'
const dir = import.meta.dirname
export const version = 'test-host'
export const cacheKey = () => 'same'
export async function captureChunk({ job, write }) {
  const name = job.id.split('--')[1], mode = readFileSync(join(dir, 'mode'), 'utf8')
  appendFileSync(join(dir, 'calls'), name + '\\n')
  if (name === 'b' && mode !== 'right') {
    if (mode === 'renderer') spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: ['ignore', 'pipe', 'pipe'] })
    if (mode !== 'nothing') setInterval(() => {}, 1000)
    writeFileSync(join(dir, 'waiting'), '')
    await new Promise(() => {})
  }
  const png = spawnSync(${JSON.stringify(FFMPEG)}, ['-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=' + job.width * job.captureScale + 'x' + job.height * job.captureScale, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-'], { maxBuffer: 1 << 28 }).stdout
  for (let f = job.frameStart; f < job.frameEnd; f++) await write(png)
}
`

/** Every process under `pid`, by parent. */
function under(pid) {
  const rows = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).stdout.split('\n').map((l) => l.trim().split(/\s+/).map(Number))
  const found = []
  for (const todo = [pid]; todo.length;) { const p = todo.pop(); for (const [c, pp] of rows) if (pp === p) { found.push(c); todo.push(c) } }
  return found
}
const alive = (pid) => { const s = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim(); return s !== '' && !s.startsWith('Z') }

for (const mode of ['renderer', 'timer', 'nothing']) {
  test(`render.js stopped while its host never answers (still open: ${mode}): it ends with a failure code, leaves no process, and the piece it had is reused`, { skip: process.platform === 'win32' && 'Windows has no such signal', timeout: 180_000 }, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stop-signal-')))
    roots.push(dir)
    const stage = join(dir, 'stage.jsx'), out = join(dir, 'out.mp4'), calls = () => readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean)
    writeFileSync(stage, 'export default function Stage() { return <div style={{ width: "100%", height: "100%", background: "#444" }} /> }\n')
    writeFileSync(join(dir, 'host.mjs'), HOST)
    writeFileSync(join(dir, 'project.json'), JSON.stringify({
      version: '0.2', id: 'p', name: 'p', projectType: 'editing', settings: { resolution: [320, 180], fps: 30, look3d: 'cinematic' },
      tracks: [{ id: 't', type: 'overlay', items: ['a', 'b'].map((id, i) => ({ id, type: 'overlay', src: stage, start: i / 5, end: (i + 1) / 5, opaque: true, props: { id } })) }],
    }))
    const start = (m) => {
      writeFileSync(join(dir, 'mode'), m)
      writeFileSync(join(dir, 'calls'), '')
      const p = spawn(process.execPath, [RENDER_JS, join(dir, 'project.json'), '--workers', '1', '--out', out], {
        detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MONTAJ_SCENE3D_STAGE: stage, MONTAJ_SCENE3D_NATIVE: join(dir, 'host.mjs'), MONTAJ_RENDER_SOFTWARE_3D: '1' } })
      p.err = ''; p.text = ''
      p.stderr.on('data', (d) => { p.err += d }); p.stdout.on('data', (d) => { p.text += d })
      p.ended = new Promise((r) => p.on('exit', (code, signal) => r({ code, signal })))
      return p
    }
    const p = start(mode)
    let below = []
    try {
      while (!existsSync(join(dir, 'waiting'))) { assert.equal(p.exitCode, null, p.err); await new Promise((r) => setTimeout(r, 50)) }
      below = under(p.pid)
      assert.ok(below.length >= (mode === 'renderer' ? 2 : 1), 'Chrome (and the renderer) are there')
      const t0 = Date.now()
      process.kill(-p.pid, 'SIGTERM')
      const end = await p.ended
      assert.deepEqual(end, { code: 143, signal: null }, p.err)
      assert.ok(Date.now() - t0 < STOP_GRACE_MS + 3000, `${Date.now() - t0} ms`)
      assert.equal(p.text, '')
      for (let i = 0; i < 40 && below.some(alive); i++) await new Promise((r) => setTimeout(r, 50))
      assert.deepEqual(below.filter(alive), [], 'nothing is left')
    } finally {
      for (const pid of [p.pid, ...below]) if (alive(pid)) process.kill(pid, 'SIGKILL')
    }
    assert.deepEqual([calls(), existsSync(out), existsSync(join(dir, 'render', '.render.lock'))], [['a', 'b'], false, false])
    const next = start('right')
    assert.deepEqual(await next.ended, { code: 0, signal: null }, next.err)
    assert.deepEqual([calls(), next.text.trim(), existsSync(out)], [['b'], out, true])
  })
}
