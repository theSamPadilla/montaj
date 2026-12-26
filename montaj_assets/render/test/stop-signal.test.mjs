// stop-signal.js: a stop from outside always ends render.js, with a code that is not 0. The rule on a fake process, then
// render.js itself in Chrome with a fake cinematic host (POSIX: Windows has no such signal, serve ends the tree there).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { FFMPEG } from '../ffmpeg-bin.js'
import { below, endOnStop, STOP_GRACE_MS } from '../stop-signal.js'

function fake() {
  const proc = new EventEmitter()
  proc.codes = []; proc.exit = (c) => { proc.codes.push(c) }; proc.stderr = { write() {} }
  return proc
}

test('with no Chrome open a stop ends it at once; with one it has the grace, and a second stop does not cut it short', async () => {
  const idle = fake()
  endOnStop({ busy: () => false, proc: idle, left: { note() {}, clear() {} } })
  idle.emit('SIGTERM', 'SIGTERM')
  assert.deepEqual(idle.codes, [143])
  const busy = fake()
  endOnStop({ busy: () => true, graceMs: 50, proc: busy, left: { note() {}, clear() {} } })
  busy.emit('SIGHUP', 'SIGHUP')
  busy.emit('SIGTERM', 'SIGTERM')
  assert.deepEqual(busy.codes, [])
  await new Promise((r) => setTimeout(r, 120))
  assert.deepEqual(busy.codes, [129])
})

test('code 0 after a stop is not kept, its own failure code is, and a normal end is untouched', () => {
  const ended = (stop, code) => {
    const p = fake()
    endOnStop({ busy: () => true, graceMs: 1, proc: p, left: { note() {}, clear() {} } })
    if (stop) p.emit('SIGTERM', 'SIGTERM')
    p.emit('exit', code)
    return p.exitCode
  }
  assert.deepEqual([ended(true, 0), ended(true, 1), ended(false, 0), ended(false, 1)], [143, undefined, undefined, undefined])
})

test('what runs below is found by parent, and cleared at the end after a stop only', { skip: process.platform === 'win32' && 'Windows has no such signal' }, async () => {
  const swept = (stop) => {
    const p = fake()
    let n = 0
    endOnStop({ busy: () => false, proc: p, left: { note() {}, clear() { n++ } } })
    if (stop) p.emit('SIGTERM', 'SIGTERM')
    p.emit('exit', 1)
    return n
  }
  assert.deepEqual([swept(true), swept(false)], [1, 0])
  // a child with a child of its own, both leading groups of their own, as a Chrome does
  const nap = "setTimeout(() => {}, 60000)"
  const top = spawn(process.execPath, ['-e', `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(nap)}], { detached: true, stdio: 'ignore' }); console.log(c.pid); ${nap}`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  const low = Number(await new Promise((res) => top.stdout.once('data', res)))
  assert.deepEqual(below(top.pid).map((x) => x.pid), [low])
  process.kill(low, 'SIGKILL')
  top.kill('SIGKILL')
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

// Two workers, so two Chromes: puppeteer's own clean-up at exit misses every second one, and one of them can still be
// starting when the stop comes. Each run has a temp folder of its own, whose name is on every one of its Chromes.
const PTY = `import os, pty, select, sys, time
cmd, ready, gone = sys.argv[1:]
pid, fd = pty.fork()
if pid == 0: os.execvp("bash", ["bash", "--norc", "--noprofile", "-i"])
os.write(fd, (cmd + "\\n").encode())
end = time.time() + 120
while time.time() < end and not os.path.exists(ready):
    if select.select([fd], [], [], .05)[0]: os.read(fd, 4096)
os.close(fd)
open(gone, "w").close()
os.waitpid(pid, 0)
`
const TWO = [
  ['a stop while the Chromes start', 0, (p) => process.kill(-p.pid, 'SIGTERM')],
  ['a stop 30 ms after a Chrome is there', 30, (p) => process.kill(-p.pid, 'SIGTERM')],
  ['a stop 200 ms after a Chrome is there', 200, (p) => process.kill(-p.pid, 'SIGTERM')],
  ['two stops 10 ms apart while they draw', 'drawing', async (p) => { process.kill(-p.pid, 'SIGTERM'); await nap(10); process.kill(-p.pid, 'SIGTERM') }],
  ['the terminal closed while they draw', 'terminal', null],
]
const nap = (ms) => new Promise((res) => setTimeout(res, ms))
const python = process.platform === 'win32' ? null : ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import pty']).status === 0)
for (const [what, when, stop] of TWO) {
  const skip = process.platform === 'win32' ? 'Windows has no such signal' : when === 'terminal' && !python && 'no python for a terminal'
  test(`two workers, ${what}: no process and no temp folder is left`, { skip, timeout: 180_000 }, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stop-two-'))), tmp = join(dir, 'tmp'), log = join(dir, 'err')
    roots.push(dir)
    mkdirSync(tmp)
    writeFileSync(join(dir, 'o.jsx'), 'export default function A({ frame }) { return <div style={{ position: "absolute", left: frame % 200, top: 40, width: 90, height: 60, background: "#c33" }} /> }\n')
    writeFileSync(join(dir, 'project.json'), JSON.stringify({
      version: '0.2', id: 'p', name: 'p', projectType: 'editing', settings: { resolution: [320, 180], fps: 30 },
      tracks: [{ id: 't', type: 'overlay', items: [{ id: 'a', type: 'overlay', src: join(dir, 'o.jsx'), start: 0, end: 20, props: {} }] }],
    }))
    const args = [RENDER_JS, join(dir, 'project.json'), '--workers', '2', '--out', join(dir, 'out.mp4')]
    const mine = () => spawnSync('ps', ['-A', '-ww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout.split('\n').filter((l) => l.includes(dir))
    const chromes = () => mine().filter((l) => l.includes('--user-data-dir=' + tmp) && !/--type=|crashpad/.test(l))
    const env = { ...process.env, TMPDIR: tmp }
    let err = ''
    const until = async (ok) => { for (const end = Date.now() + 100_000; !ok();) { assert.ok(Date.now() < end, err || (existsSync(log) && readFileSync(log, 'utf8'))); await nap(5) } }
    let p
    try {
      if (when === 'terminal') {
        const q = (s) => `'${s}'`
        p = spawn(python, ['-c', PTY, `exec 2>${q(log)}; ${[process.execPath, ...args].map(q).join(' ')}`, join(dir, 'ready'), join(dir, 'gone')], { stdio: 'ignore', env })
        const over = new Promise((res) => p.on('exit', res))
        await until(() => existsSync(log) && /browsers ready/.test(readFileSync(log, 'utf8')) && chromes().length === 2)
        writeFileSync(join(dir, 'ready'), '')
        await over
        await until(() => !mine().some((l) => l.includes(RENDER_JS)))
      } else {
        p = spawn(process.execPath, args, { detached: true, stdio: ['ignore', 'ignore', 'pipe'], env })
        p.stderr.on('data', (d) => { err += d })
        const over = new Promise((res) => p.on('exit', (code, signal) => res({ code, signal })))
        await until(() => p.exitCode !== null || (when === 'drawing' ? /browsers ready/.test(err) && chromes().length === 2 : chromes().length > 0))
        assert.equal(p.exitCode, null, err)
        if (when > 0) await nap(when)
        const t0 = Date.now()
        await stop(p)
        const end = await over
        assert.ok(end.signal === null && end.code > 0, JSON.stringify(end))
        assert.ok(Date.now() - t0 < STOP_GRACE_MS + 3000, `${Date.now() - t0} ms`)
      }
      for (let i = 0; i < 60 && mine().length; i++) await nap(50)
      assert.deepEqual(mine(), [], 'no process is left')
      assert.deepEqual(readdirSync(tmp).filter((n) => /puppeteer|chrome/i.test(n)), [], 'no profile folder is left')
    } finally {
      for (const l of mine()) try { process.kill(Number(l.trim().split(/\s+/)[0]), 'SIGKILL') } catch { /* gone */ }
    }
  })
}
