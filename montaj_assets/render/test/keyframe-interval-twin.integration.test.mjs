// render/test/keyframe-interval-twin.integration.test.mjs
//
// Whether a source is used as it is hangs on its keyframe interval, and two
// places ask: lib/normalize.py before it converts, render.js when it estimates
// what an export will write. Here both read the same real files and must agree.
//
// GATING: skips when Python cannot import montaj's lib (set MONTAJ_PYTHON).

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FFMPEG } from '../ffmpeg-bin.js'
import { probeMaxKeyframeInterval } from '../render.js'

const MONTAJ_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const PYTHON = process.env.MONTAJ_PYTHON || 'python3'
const NONE = 999

const dir = mkdtempSync(path.join(tmpdir(), 'montaj-keyframes-'))
after(() => rmSync(dir, { recursive: true, force: true }))

function ff(args, opts = {}) {
  const r = spawnSync(FFMPEG, ['-y', '-v', 'error', ...args], { timeout: 60_000, maxBuffer: 64 * 1024 * 1024, ...opts })
  assert.equal(r.status, 0, `ffmpeg ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout
}
const picture = (seconds, rate = 30) => ['-f', 'lavfi', '-i', `testsrc2=size=160x96:rate=${rate}:duration=${seconds}`]
const sound = (seconds) => ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${seconds}`]
const h264 = (gop = 9999, bf = 3) => ['-c:v', 'libx264', '-preset', 'ultrafast', '-bf', String(bf), '-g', String(gop),
  '-keyint_min', String(gop), '-sc_threshold', '0', '-pix_fmt', 'yuv420p']
const hevc = ['-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error:keyint=-1:scenecut=0', '-pix_fmt', 'yuv420p']

// name: [the interval both must find, how the file is made (`out` is its path)]
const FILES = {
  'one keyframe.mp4': [6, (out) => ff([...picture(6), ...h264(), out])],
  'one keyframe, no B-frames.mp4': [6, (out) => ff([...picture(6), ...h264(9999, 0), out])],
  'one keyframe, HEVC.mp4': [6, (out) => ff([...picture(6), ...hevc, out])],
  'one keyframe, 29.97.mov': [90 * 1001 / 30000, (out) => ff([...picture(90 * 1001 / 30000, '30000/1001'), ...h264(), out])],
  'one keyframe.mkv': [6, (out) => ff([...picture(6), ...h264(), out])],
  'one keyframe.ts': [6, (out) => ff([...picture(6), ...h264(), out])],
  '9.9 s.mp4': [9.9, (out) => ff([...picture(9.9), ...h264(), out])],
  '10 s.mp4': [10, (out) => ff([...picture(10), ...h264(), out])],
  '10.1 s.mp4': [NONE, (out) => ff([...picture(10.1), ...h264(), out])],
  'nothing new from 1 to 11.8 s.mkv': [NONE, (out) => ff([...picture(12, 10), '-vf', "select='lt(t,1)+gt(t,11.8)'", '-fps_mode', 'vfr', ...h264(9999, 0), out])],
  'the sound goes on.mp4': [8, (out) => ff([...picture(4), ...sound(8), ...h264(), '-c:a', 'pcm_s16le', '-f', 'mov', out])],
  'the sound goes on too long.mp4': [NONE, (out) => ff([...picture(4), ...sound(12), ...h264(), '-c:a', 'pcm_s16le', '-f', 'mov', out])],
  'keyframes every 2 s.mp4': [2, (out) => ff([...picture(6), ...h264(60), out])],
  'keyframes every 5 s, long.mp4': [5, (out) => ff([...picture(14), ...h264(150), out])],
  'trimmed without encoding.mp4': [6, (out) => {
    const whole = path.join(dir, 'whole.mp4')
    ff([...picture(6), ...h264(9999, 0), whole])
    ff(['-ss', '2', '-i', whole, '-c', 'copy', out])
  }],
  'no keyframe at the start.mp4': [NONE, (out) => {
    const two = path.join(dir, 'two.mp4')
    ff([...picture(4), ...h264(60, 0), two])
    ff(['-i', two, '-ss', '1', '-c', 'copy', '-copyinkf', '-avoid_negative_ts', 'make_zero', out])
  }],
  'no length in the header.mkv': [NONE, (out) => writeFileSync(out, ff([...picture(6), ...h264(), '-f', 'matroska', 'pipe:1']))],
  'one frame.mp4': [NONE, (out) => ff([...picture(1, 1), ...h264(), out])],
  'a song with its cover.m4a': [NONE, (out) => ff([...picture(1, 1), ...sound(5), '-c:v', 'mjpeg', '-disposition:v:0', 'attached_pic', '-c:a', 'aac', '-f', 'mp4', out])],
  'not a video.mp4': [NONE, (out) => writeFileSync(out, 'nothing')],
}

test('lib/normalize.py and render.js find the same keyframe interval in every kind of file', { timeout: 300_000 }, (t) => {
  const ready = spawnSync(PYTHON, ['-c', 'import lib.normalize'], { cwd: MONTAJ_ROOT, encoding: 'utf8' })
  if (ready.status !== 0) return t.skip(`${PYTHON} cannot import lib.normalize (set MONTAJ_PYTHON): ${(ready.stderr || '').trim().slice(-200)}`)
  const paths = Object.entries(FILES).map(([name, [, make]]) => { const out = path.join(dir, name); make(out); return out })
  const py = spawnSync(PYTHON, ['-c',
    'import json, sys; from lib.normalize import _probe_max_keyframe_interval as p; print(json.dumps([p(f) for f in sys.argv[1:]]))', ...paths],
  { cwd: MONTAJ_ROOT, encoding: 'utf8', timeout: 60_000 })
  assert.equal(py.status, 0, py.stderr)
  const theirs = JSON.parse(py.stdout)
  const wrong = Object.entries(FILES).flatMap(([name, [want]], i) => {
    const ours = probeMaxKeyframeInterval(paths[i])
    t.diagnostic(`${name}: want ${want.toFixed(3)}, render.js ${ours.toFixed(3)}, normalize.py ${theirs[i].toFixed(3)}`)
    return Math.abs(ours - theirs[i]) < 1e-6 && Math.abs(ours - want) < 0.05 ? [] : [`${name}: want ${want}, render.js ${ours}, normalize.py ${theirs[i]}`]
  })
  assert.deepEqual(wrong, [])
})
