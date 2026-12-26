// render/test/cinematic-test.test.mjs
//
// 3D36: the path-traced look's 2-frame test (render.js --cinematic-test). Pure checks, no Chrome: which frames it renders
// (the longest cinematic shot's first and middle, in that shot's window), what it multiplies out (only the cinematic
// frames, at the mean of the timed frames, with the faster and slower as the range), and the host's per-frame report
// reaching a listener without ever failing a render. §845: the key its timed frames are remembered under, the file
// that keeps them, the host's estimateKey reaching it, and which edits of a film draw the test again.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  planCinematicTest, cinematicEstimate, cinematicMemory, CINEMATIC_MEMORY_BANDS, prepareCinematicStills,
  cinematicEstimateKey, rememberedEstimate, rememberEstimate, CINEMATIC_ESTIMATES_FILE,
} from '../render.js'
import { onCinematicFrame, reportCinematicFrame, estimateKeysOf, SCENE3D_NATIVE_ENV } from '../scene3d-host.js'

const spec = (id, frameCount, extra = {}) => ({ id, frameCount, cinematic: true, ...extra })

test('the test renders the longest cinematic shot, its first and middle frame', () => {
  const p = planCinematicTest([spec('a', 90), { id: 'captions', frameCount: 900 }, spec('b', 360), spec('c', 30)])
  assert.equal(p.spec.id, 'b')
  assert.equal(p.frames, 480)
  assert.equal(p.shots, 3)
  assert.deepEqual(p.testFrames, [0, 180])
  assert.equal(planCinematicTest([spec('a', 90), spec('b', 360), spec('c', 360)]).spec.id, 'b', 'of two equal shots the first')
})

test('a shot cut to a window (a time slice) is counted and tested within it', () => {
  const p = planCinematicTest([spec('a', 300, { frameFrom: 100, frameTo: 200 })])
  assert.equal(p.frames, 100)
  assert.deepEqual(p.testFrames, [100, 150])
})

test('a one-frame shot is tested once; no cinematic shot tests nothing', () => {
  assert.deepEqual(planCinematicTest([spec('a', 1)]).testFrames, [0])
  const none = planCinematicTest([{ id: 'x', frameCount: 90 }])
  assert.equal(none.spec, null)
  assert.deepEqual(cinematicEstimate(none, []), { frames: 0, shots: 0, secondsPerFrame: null, seconds: 0, lowerSeconds: 0, upperSeconds: 0, testFrames: [] })
})

test('the estimate is the cinematic frames times the mean test frame, with the faster and slower as its range', () => {
  const e = cinematicEstimate({ frames: 360, shots: 1 }, [{ frame: 0, ms: 18000 }, { frame: 180, ms: 22000 }])
  assert.equal(e.secondsPerFrame, 20)
  assert.equal(e.seconds, 7200)
  assert.equal(e.lowerSeconds, 6480)
  assert.equal(e.upperSeconds, 7920)
  assert.deepEqual(e.testFrames.map((t) => t.frame), [0, 180])
})

test('a test that timed nothing fails rather than guessing', () => {
  assert.throws(() => cinematicEstimate({ frames: 90, shots: 1 }, []), /timed no frame/)
  assert.throws(() => cinematicEstimate({ frames: 90, shots: 1 }, [{ frame: 0, ms: NaN }]), /timed no frame/)
})

test("the host's per-frame report reaches a listener; a frame without a time, or a throwing listener, is harmless", () => {
  const heard = []
  const off = onCinematicFrame((f) => heard.push(f))
  const offBad = onCinematicFrame(() => { throw new Error('listener') })
  reportCinematicFrame('s1', { frame: 4, ms: 1234 })
  reportCinematicFrame('s1', undefined)
  reportCinematicFrame('s1', { frame: 5 })
  reportCinematicFrame('s1', { frame: 7, ms: 900, peakBytes: 11.9e9, gpuBytes: 3.9e9, gpuLimitBytes: 11.4e9 })
  reportCinematicFrame('s1', { frame: 8, ms: 900, peakBytes: 'lots', gpuBytes: -1 })
  off(); offBad()
  reportCinematicFrame('s1', { frame: 6, ms: 1 })
  assert.deepEqual(heard, [{ id: 's1', frame: 4, ms: 1234 }, { id: 's1', frame: 7, ms: 900, peakBytes: 11.9e9, gpuBytes: 3.9e9, gpuLimitBytes: 11.4e9 }, { id: 's1', frame: 8, ms: 900 }])
})

test("the test's memory verdict in three bands: fits, slow (Export stays on), too_big (the memory or the GPU's limit)", () => {
  const GB = 2 ** 30
  assert.deepEqual(CINEMATIC_MEMORY_BANDS, { fit: 0.9, slow: 1.2 })
  const v = (peak, total, gpu, limit) => cinematicMemory([{ peakBytes: peak * GB, ...(gpu ? { gpuBytes: gpu * GB, gpuLimitBytes: limit * GB } : {}) }], total * GB)
  // P6 after §777 peaks at 11.0 to 13.4 GiB between runs: every one fits a 16 GB Mac (GPU 3.6 GiB against about 10.7).
  for (const p of [11.0, 11.5, 12.3, 13.4]) assert.equal(v(p, 16, 3.6, 10.7).verdict, 'fits', `P6 at ${p} GiB`)
  assert.deepEqual(v(11.1, 16, 3.6, 10.7), { verdict: 'fits', peakBytes: 11.1 * GB, totalBytes: 16 * GB, gpuBytes: 3.6 * GB, gpuLimitBytes: 10.7 * GB })
  assert.equal(v(14.4, 16).verdict, 'fits', 'exactly 0.9 fits')
  assert.equal(v(15, 16, 3.6, 10.7).verdict, 'slow')
  assert.equal(v(19.2, 16).verdict, 'slow', 'exactly 1.2 is still slow')
  assert.equal(v(26.2, 16, 12.6, 10.7).verdict, 'too_big', 'P6 before §777')
  assert.equal(v(11.1, 8).verdict, 'too_big', 'P6 on an 8 GB Mac')
  assert.equal(v(9, 16, 11, 10.7).verdict, 'too_big', 'the GPU part past its limit, whatever the total')
  // the highest of the frames counts; an older renderer reports no peak: no verdict
  assert.equal(cinematicMemory([{ peakBytes: 10 * GB }, { peakBytes: 15 * GB }], 16 * GB).verdict, 'slow')
  assert.equal(cinematicMemory([{ frame: 0, ms: 900 }], 16 * GB), null)
  assert.equal(cinematicMemory([{ peakBytes: 5 * GB }], 0), null)
})

const scratch = () => mkdtempSync(join(tmpdir(), 'montaj-845-'))
const SIZE = { width: 1920, height: 1080, captureScale: 1, fps: 30, motionBlur: null }

test("§845: the remembered key is the tested shot's host key and the export's size, scale, rate and motion blur", () => {
  const k = cinematicEstimateKey('a', SIZE)
  assert.match(k, /^[0-9a-f]{32}$/)
  assert.equal(cinematicEstimateKey('a', { ...SIZE }), k)
  for (const [what, other] of [
    ['another shot key', cinematicEstimateKey('b', SIZE)],
    ['the width', cinematicEstimateKey('a', { ...SIZE, width: 3840 })],
    ['the height', cinematicEstimateKey('a', { ...SIZE, height: 1920 })],
    ['the capture scale', cinematicEstimateKey('a', { ...SIZE, captureScale: 2 })],
    ['the rate', cinematicEstimateKey('a', { ...SIZE, fps: 60 })],
    ['motion blur', cinematicEstimateKey('a', { ...SIZE, motionBlur: { shutter: 180 } })],
  ]) assert.notEqual(other, k, what)
  // no host key: nothing is remembered
  for (const none of [null, undefined, '']) assert.equal(cinematicEstimateKey(none, SIZE), null)
})

test('§845: timed frames are remembered by key and read back; a frame-range change answers from them times its frames', () => {
  const dir = scratch()
  try {
    const file = join(dir, 'render', CINEMATIC_ESTIMATES_FILE)
    const timed = [{ frame: 0, ms: 18000, peakBytes: 9e9 }, { frame: 180, ms: 22000, peakBytes: 9.5e9 }]
    assert.equal(rememberedEstimate(file, 'k1'), null, 'nothing yet')
    rememberEstimate(file, 'k1', timed)
    assert.deepEqual(rememberedEstimate(file, 'k1'), timed)
    assert.equal(rememberedEstimate(file, 'k2'), null, 'another key')
    assert.equal(rememberedEstimate(file, null), null, 'no key')
    // the project now has 600 cinematic frames instead of 360: the same per-frame time, times 600
    const e = cinematicEstimate({ frames: 600, shots: 2 }, rememberedEstimate(file, 'k1'))
    assert.equal(e.secondsPerFrame, 20)
    assert.equal(e.seconds, 12000)
    assert.equal(cinematicMemory(rememberedEstimate(file, 'k1'), 16 * 2 ** 30).verdict, 'fits')
    // nothing timed is never remembered
    rememberEstimate(file, 'k3', [])
    assert.equal(rememberedEstimate(file, 'k3'), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('§845: the file keeps the newest 16 keys, and a broken file is read as none and replaced', () => {
  const dir = scratch()
  try {
    const file = join(dir, CINEMATIC_ESTIMATES_FILE)
    for (let i = 0; i < 20; i++) rememberEstimate(file, `k${i}`, [{ frame: 0, ms: 1000 + i }], 1000 + i)
    const kept = Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries)
    assert.equal(kept.length, 16)
    assert.equal(rememberedEstimate(file, 'k3'), null, 'the oldest go')
    assert.deepEqual(rememberedEstimate(file, 'k19'), [{ frame: 0, ms: 1019 }])
    writeFileSync(file, '{not json')
    assert.equal(rememberedEstimate(file, 'k19'), null)
    rememberEstimate(file, 'k20', [{ frame: 0, ms: 5 }])
    assert.deepEqual(rememberedEstimate(file, 'k20'), [{ frame: 0, ms: 5 }])
    // an entry with no usable time is none
    writeFileSync(file, JSON.stringify({ v: 1, entries: { bad: { timed: [{ frame: 0, ms: 0 }] } } }))
    assert.equal(rememberedEstimate(file, 'bad'), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("§845: the host's estimateKey for every cinematic shot, or null when any shot has none", async () => {
  const dir = scratch()
  try {
    const host = (name, body) => {
      const f = join(dir, `${name}.mjs`)
      writeFileSync(f, `export const version = 'h1'\nexport function cacheKey() { return 'c' }\nexport async function captureChunk() {}\n${body}`)
      return { [SCENE3D_NATIVE_ENV]: f }
    }
    const specs = [spec('a', 90, { props: { k: 'A' } }), { id: 'captions', frameCount: 900 }, spec('b', 30, { props: { k: 'B' } })]
    const keyed = host('keyed', "export function estimateKey(job) { return 'key-' + job.props.k }")
    assert.deepEqual(await estimateKeysOf(specs, keyed), ['key-A', 'key-B'])
    assert.equal(await estimateKeysOf([{ id: 'x', frameCount: 9 }], keyed), null, 'no cinematic shot')
    assert.equal(await estimateKeysOf(specs, host('older', '')), null, 'a host without estimateKey')
    assert.equal(await estimateKeysOf(specs, host('partial', "export function estimateKey(job) { return job.props.k === 'B' ? '' : 'x' }")), null)
    assert.equal(await estimateKeysOf(specs, host('throws', "export function estimateKey() { throw new Error('no') }")), null)
    assert.equal(await estimateKeysOf(specs, {}), null, 'no host configured')
    assert.equal(await estimateKeysOf(specs, { [SCENE3D_NATIVE_ENV]: join(dir, 'missing.mjs') }), null, 'a host that fails to load')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// A film of full-frame 3D shots one after another (`[id, seconds, scene]`), and a host that keys each shot by its scene. The
// stage does not compile, so a test that has to draw stops right after it said which frames: no browser starts.
const RENDER_JS = join(dirname(fileURLToPath(import.meta.url)), '..', 'render.js')
const KEYED = "export function estimateKey(job) { return 'key-' + job.props.scene }"
function film(hostBody = KEYED) {
  const dir = scratch()
  const stage = join(dir, 'stage.jsx'), host = join(dir, 'host.mjs'), project = join(dir, 'project.json')
  writeFileSync(stage, 'export default function Stage() { return')
  writeFileSync(host, `export const version = 'h1'\nexport function cacheKey() { return 'c' }\nexport async function captureChunk() {}\n${hostBody}`)
  const env = { MONTAJ_SCENE3D_STAGE: stage, [SCENE3D_NATIVE_ENV]: host }
  const write = (shots) => {
    let at = 0
    const items = shots.map(([id, seconds, scene]) => ({ id, type: 'overlay', src: stage, start: at, end: (at += seconds), opaque: true, props: { scene } }))
    writeFileSync(project, JSON.stringify({
      version: '0.2', id: 'film', name: 'film', projectType: 'editing', settings: { resolution: [1920, 1080], fps: 30, look3d: 'cinematic' },
      tracks: [{ id: 't', type: 'overlay', items }],
    }))
  }
  /** What the command does with these shots: { draws: <the shot whose frames it draws> }, or the remembered answer. */
  const ask = (shots) => {
    write(shots)
    const r = spawnSync(process.execPath, [RENDER_JS, project, '--cinematic-test'], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60_000 })
    const draws = /cinematic test: .*; rendering frames [\d, ]+ of (\S+)\.\.\./.exec(r.stderr)
    if (draws) return { draws: draws[1] }
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout.trim().split('\n').pop()).cinematic
  }
  /** The key the stills of these shots remember the test's own frames under (render.js prepareCinematicStills). */
  const keyOf = async (shots) => {
    write(shots)
    const was = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
    Object.assign(process.env, env)
    try { return (await prepareCinematicStills(project)).estimateKey } finally { for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
  }
  const remember = async (shots, ms) => rememberEstimate(join(dir, 'render', CINEMATIC_ESTIMATES_FILE), await keyOf(shots), ms.map((v, i) => ({ frame: i, ms: v })))
  return { dir, ask, keyOf, remember }
}
const FILM = [['a', 3, 'A'], ['long', 12, 'L'], ['c', 5, 'C']]

test('an edit in a shot the test does not draw keeps the answer, times the frames the film has now', async () => {
  const f = film()
  try {
    assert.deepEqual(f.ask(FILM), { draws: 'overlay-0--long' }, 'nothing remembered yet')
    await f.remember(FILM, [18000, 22000])
    for (const [what, shots, seconds] of [
      ['as it was', FILM, 20],
      ["the first shot's scene", [['a', 3, 'A2'], FILM[1], FILM[2]], 20],
      ["the last shot's scene and length", [FILM[0], FILM[1], ['c', 2, 'C2']], 17],
      ['a shot more', [...FILM, ['d', 4, 'D']], 24],
      ['a shot less', [FILM[1], FILM[2]], 17],
      ['the tested shot cut shorter, still the longest', [FILM[0], ['long', 6, 'L'], FILM[2]], 14],
    ]) {
      const r = f.ask(shots)
      assert.equal(r.remembered, true, what)
      assert.deepEqual([r.shots, r.frames, r.seconds, r.lowerSeconds, r.upperSeconds, r.testSeconds],
        [shots.length, seconds * 30, seconds * 30 * 20, seconds * 30 * 18, seconds * 30 * 22, 0], what)
    }
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('an edit in the shot it draws, or another shot now the longest, draws again; that shot back, its answer is still there', async () => {
  const f = film()
  try {
    await f.remember(FILM, [18000, 22000])
    assert.deepEqual(f.ask([FILM[0], ['long', 12, 'L2'], FILM[2]]), { draws: 'overlay-0--long' })
    const longer = [FILM[0], FILM[1], ['c', 15, 'C']]
    assert.deepEqual(f.ask(longer), { draws: 'overlay-0--c' })
    await f.remember(longer, [9000, 11000])
    assert.equal(f.ask(longer).secondsPerFrame, 10)
    assert.equal(f.ask(FILM).secondsPerFrame, 20)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('with no key for the tested shot nothing is remembered; a shot the test does not draw needs none', async () => {
  for (const [what, body, remembers] of [
    ['a host without estimateKey', '', false],
    ['no key for the tested shot', "export function estimateKey(job) { return job.props.scene === 'L' ? '' : 'x' }", false],
    ['a throw for the tested shot', "export function estimateKey(job) { if (job.props.scene === 'L') throw new Error('no'); return 'x' }", false],
    ['no key for another shot', "export function estimateKey(job) { return job.props.scene === 'A' ? '' : 'x' }", true],
  ]) {
    const f = film(body)
    try {
      assert.equal(typeof await f.keyOf(FILM) === 'string', remembers, what)
      await f.remember(FILM, [18000, 22000])
      const r = f.ask(FILM)
      if (remembers) assert.equal(r.remembered, true, what)
      else assert.deepEqual(r, { draws: 'overlay-0--long' }, what)
    } finally { rmSync(f.dir, { recursive: true, force: true }) }
  }
})
