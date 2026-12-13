// render/test/cinematic-stills.test.mjs
//
// PL92: the Cinematic test's frames kept as stills (render.js --cinematic-test --keep-frames [--at <s>]). Pure checks
// and CLI runs that draw nothing, no Chrome: which frames a still is drawn at (the test's own, or the shot on screen at a
// second), the folder key (every input that changes a frame moves it; the shot's place on the timeline does not), the
// kept files (whole or none, the host's bytes as written), an unchanged shot answered from its files without drawing,
// a changed one drawn again in a new folder, and the test without --keep-frames answering as before.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync, utimesSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  planCinematicStills, cinematicStillKey, stillFiles, keepStillPng, keepStillMeta, keptStill, keepingWrite, pruneStills,
  CINEMATIC_STILLS_DIR, CINEMATIC_STILLS_KEPT,
} from '../cinematic-stills.js'
import { planCinematicTest, prepareCinematicStills, rememberEstimate, CINEMATIC_ESTIMATES_FILE } from '../render.js'

const RENDER_JS = join(dirname(fileURLToPath(import.meta.url)), '..', 'render.js')
const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), 'montaj-stills-')))
const shot = (id, start, end, extra = {}) => ({ id, cinematic: true, startSeconds: start, endSeconds: end, frameCount: Math.round((end - start) * 30), ...extra })

test("with no seconds, the stills are the test's own frames: the longest shot's first and middle, at their timeline seconds", () => {
  const specs = [shot('a', 0, 2), shot('b', 2, 8), { id: 'captions', startSeconds: 0, endSeconds: 8, frameCount: 240 }]
  const w = planCinematicStills(specs, { fps: 30, plan: planCinematicTest(specs) })
  assert.deepEqual(w.map((x) => [x.spec.id, x.frame, x.t]), [['b', 0, 2], ['b', 90, 5]])
})

test('at a second, the still is the frame of the shot on screen then (rounded); the top shot where two overlap; one frame once', () => {
  const specs = [shot('a', 0, 2), shot('b', 2, 4), shot('low', 3, 4, { layerTrack: 0 }), shot('top', 3, 4, { layerTrack: 2 })]
  const plan = planCinematicTest(specs)
  const at = (list) => planCinematicStills(specs, { fps: 30, at: list, plan }).map((x) => [x.spec.id, x.frame, x.t])
  assert.deepEqual(at([0, 1.01, 1.99]), [['a', 0, 0], ['a', 30, 1.01], ['a', 59, 1.99]], 'rounded, never past the shot')
  assert.deepEqual(at([2]), [['b', 0, 2]], 'a cut belongs to the shot that starts there')
  assert.deepEqual(at([3.5]), [['top', 15, 3.5]], 'the top shot of two')
  assert.deepEqual(at([4]), [['top', 29, 4]], 'the last second of the film is its last frame')
  assert.deepEqual(at([1, 1.001, 1]), [['a', 30, 1]], 'the same frame asked again is drawn once')
})

test('a second no cinematic shot covers, or a project with none, is refused by name', () => {
  const specs = [shot('a', 0, 2), shot('b', 6, 8)]
  const plan = planCinematicTest(specs)
  assert.throws(() => planCinematicStills(specs, { fps: 30, at: [1, 4, 5.5], plan }), (e) => e.code === 'no_cinematic_at'
    && e.message === 'No full-frame 3D at 4, 5.5 s. The Cinematic look draws full-frame 3D shots only: 0-2 s, 6-8 s.')
  const none = [{ id: 'x', startSeconds: 0, endSeconds: 2, frameCount: 60 }]
  assert.throws(() => planCinematicStills(none, { fps: 30, plan: planCinematicTest(none) }), (e) => e.code === 'no_cinematic_shot')
  assert.throws(() => planCinematicStills(none, { fps: 30, at: [1], plan: planCinematicTest(none) }), (e) => e.code === 'no_cinematic_shot')
})

const SPEC = {
  id: 'overlay-0--s', cinematic: true, cinematicKey: 'cinematic-1|{"samples":64}', componentPath: '/app/stage.jsx',
  props: { scene: 's', sceneJson: '{"cast":[1]}', inPoint: 0, physicsBake: 'AAAA' }, frameCount: 60, width: 1920,
  height: 1080, captureScale: 1, sdrMaster: true, look3dQuality: 'standard', startSeconds: 0, endSeconds: 2,
  outputPath: '/p/render/cinematic-test-1/overlay-0--s.mkv',
}
const OPTS = { fps: 30, motionBlur: null }

test('the still folder moves with everything that changes a frame, and only that', () => {
  const k = cinematicStillKey(SPEC, 'host-1', OPTS)
  assert.match(k, /^[0-9a-f]{32}$/)
  assert.equal(cinematicStillKey({ ...SPEC }, 'host-1', OPTS), k, 'the same shot again')
  const moved = (patch) => cinematicStillKey({ ...SPEC, ...patch }, 'host-1', OPTS)
  for (const [what, other] of [
    ['another host view (scene, stage, renderer, computer)', cinematicStillKey(SPEC, 'host-2', OPTS)],
    ['another cache key (samples, capture)', moved({ cinematicKey: 'cinematic-1|{"samples":256}' })],
    ['the scene text', moved({ props: { ...SPEC.props, sceneJson: '{"cast":[2]}' } })],
    ['the shot window', moved({ props: { ...SPEC.props, inPoint: 1.5 } })],
    ['the physics bake', moved({ props: { ...SPEC.props, physicsBake: 'BBBB' } })],
    ['keyframes', moved({ keyframes: [{ t: 0, opacity: 1 }] })],
    ['the length', moved({ frameCount: 90 })],
    ['the size', moved({ width: 1080, height: 1920 })],
    ['the capture scale', moved({ captureScale: 2 })],
    ['the quality', moved({ look3dQuality: 'high' })],
    ['the stage file', moved({ componentPath: '/app2/stage.jsx' })],
    ['the rate', cinematicStillKey(SPEC, 'host-1', { ...OPTS, fps: 24 })],
    ['motion blur', cinematicStillKey(SPEC, 'host-1', { ...OPTS, motionBlur: { subframes: 5 } })],
  ]) assert.notEqual(other, k, what)
  for (const [what, same] of [
    ['its place on the timeline', moved({ startSeconds: 4, endSeconds: 6 })],
    ['its render folder', moved({ outputPath: '/q/render/cinematic-test-2/overlay-1--s.mkv', id: 'overlay-1--s' })],
  ]) assert.equal(same, k, what)
  assert.equal(cinematicStillKey(SPEC, null, OPTS), null, 'no host key: nothing is reused')
  assert.equal(cinematicStillKey({ ...SPEC, cinematicKey: undefined }, 'host-1', OPTS), null, 'never stamped')
})

test("a kept frame is the bytes written, whole: its PNG and its report, and neither alone counts", () => {
  const dir = join(scratch(), 'k')
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    assert.equal(keptStill(dir, 30), null, 'nothing yet')
    keepStillPng(dir, 30, png)
    assert.equal(keptStill(dir, 30), null, 'a PNG with no report')
    keepStillMeta(dir, 30, { frame: 30, ms: 7123, peakBytes: 4e9, gpuBytes: NaN })
    assert.deepEqual(keptStill(dir, 30), { v: 1, frame: 30, ms: 7123, peakBytes: 4e9 })
    assert.deepEqual(readFileSync(stillFiles(dir, 30).png), png)
    assert.equal(stillFiles(dir, 30).png, join(dir, 'f00030.png'))
    assert.deepEqual(readdirSync(dir).sort(), ['f00030.json', 'f00030.png'], 'no part file left behind')
    rmSync(stillFiles(dir, 30).png)
    assert.equal(keptStill(dir, 30), null, 'a report with no PNG')
    keepStillPng(dir, 30, png)
    writeFileSync(stillFiles(dir, 30).meta, '{"v":1,"frame":30')
    assert.equal(keptStill(dir, 30), null, 'a broken report')
    writeFileSync(stillFiles(dir, 30).meta, JSON.stringify({ v: 1, frame: 31, ms: 5 }))
    assert.equal(keptStill(dir, 30), null, "another frame's report")
  } finally { rmSync(dirname(dir), { recursive: true, force: true }) }
})

test("a test chunk that keeps its frames hands the encode the host's bytes and keeps them, from its first frame on", () => {
  const dir = join(scratch(), 'k')
  try {
    const sent = []
    const write = (png) => { sent.push(png); return 'ok' }
    const job = { cinematicTest: true, keepFrames: dir, frameStart: 45, frameEnd: 47 }
    const w = keepingWrite(job, write)
    assert.equal(w(Buffer.from('a')), 'ok')
    assert.equal(w(Buffer.from('b')), 'ok')
    assert.deepEqual(sent.map(String), ['a', 'b'])
    assert.equal(readFileSync(join(dir, 'f00045.png'), 'utf8'), 'a')
    assert.equal(readFileSync(join(dir, 'f00046.png'), 'utf8'), 'b')
    assert.equal(keepingWrite({ frameStart: 0, keepFrames: dir }, write), write, 'an export chunk keeps nothing')
    assert.equal(keepingWrite({ cinematicTest: true, frameStart: 0 }, write), write, 'a test that keeps nothing')
  } finally { rmSync(dirname(dir), { recursive: true, force: true }) }
})

test('the newest folders stay, and the ones a run used are the newest', () => {
  const root = scratch()
  try {
    const old = new Date(Date.now() - 3600e3)
    for (let i = 0; i < CINEMATIC_STILLS_KEPT + 3; i++) {
      mkdirSync(join(root, `k${i}`))
      const at = new Date(old.getTime() + i * 1000)
      utimesSync(join(root, `k${i}`), at, at)
    }
    pruneStills(root, [join(root, 'k0')])
    const left = readdirSync(root)
    assert.equal(left.length, CINEMATIC_STILLS_KEPT)
    assert.ok(left.includes('k0'), 'used now, so kept')
    for (const gone of ['k1', 'k2', 'k3']) assert.ok(!left.includes(gone), `${gone} is among the oldest`)
    assert.ok(left.includes('k4'))
    pruneStills(join(root, 'missing'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// A project whose one overlay is the 3D stage (MONTAJ_SCENE3D_STAGE), full frame, in the Cinematic look, and a host that
// keys it and refuses to draw: a run that draws anything fails.
function cinematicProject({ props = { scene: 'one' } } = {}) {
  const dir = scratch()
  const stage = join(dir, 'stage.jsx')
  writeFileSync(stage, 'export default function Stage() { return null }\n')
  const host = join(dir, 'host.mjs')
  writeFileSync(host, [
    "export const version = 'test-host'",
    "export function cacheKey(job) { return 'samples-' + (job.look3dQuality === 'high' ? 256 : 64) }",
    "export function estimateKey(job) { return 'est-' + JSON.stringify(job.props && job.props.scene) }",
    "export async function captureChunk() { throw new Error('this test draws nothing') }",
  ].join('\n'))
  const project = join(dir, 'project.json')
  const write = (p) => writeFileSync(project, JSON.stringify({
    version: '0.2', id: 'stills', name: 'stills', projectType: 'editing',
    settings: { resolution: [1920, 1080], fps: 30, look3d: 'cinematic' },
    tracks: [{ id: 't', type: 'overlay', items: [{ id: 's', type: 'overlay', src: stage, start: 0, end: 2, opaque: true, props: p }] }],
  }))
  write(props)
  const env = { MONTAJ_SCENE3D_STAGE: stage, MONTAJ_SCENE3D_NATIVE: host }
  return { dir, project, env, write }
}
const withEnv = async (env, fn) => {
  const was = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
  Object.assign(process.env, env)
  try { return await fn() } finally { for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
}
const cli = (p, ...args) => spawnSync(process.execPath, [RENDER_JS, p.project, ...args], { env: { ...process.env, ...p.env }, encoding: 'utf8', timeout: 60_000 })
const lastJson = (text) => JSON.parse(text.trim().split('\n').pop())

test("an unchanged shot's stills come from their files at once: nothing drawn, the frames named, the cost from when they were drawn", async () => {
  const p = cinematicProject()
  try {
    const prep = await withEnv(p.env, () => prepareCinematicStills(p.project))
    assert.deepEqual(prep.wanted.map((w) => [w.frame, w.t]), [[0, 0], [30, 1]])
    assert.equal(prep.todo.length, 2, 'nothing kept yet: both would be drawn')
    const { key, dir } = prep.folderOf.get(prep.wanted[0].spec)
    assert.equal(dir, join(p.dir, 'render', CINEMATIC_STILLS_DIR, key))
    for (const [frame, ms] of [[0, 6000], [30, 8000]]) {
      keepStillPng(dir, frame, Buffer.from(`png-${frame}`))
      keepStillMeta(dir, frame, { frame, ms, peakBytes: 2e9 })
    }
    const r = cli(p, '--cinematic-test', '--keep-frames')
    assert.equal(r.status, 0, r.stderr)
    const out = lastJson(r.stdout)
    assert.deepEqual(out.stills, [
      { t: 0, frame: 0, shot: 'overlay-0--s', key, path: join(dir, 'f00000.png'), ms: 6000 },
      { t: 1, frame: 30, shot: 'overlay-0--s', key, path: join(dir, 'f00030.png'), ms: 8000 },
    ])
    assert.equal(out.cinematic.kept, true)
    assert.equal(out.cinematic.testSeconds, 0)
    assert.equal(out.cinematic.secondsPerFrame, 7)
    assert.equal(out.cinematic.frames, 60)
    assert.equal(readFileSync(join(dir, 'f00030.png'), 'utf8'), 'png-30', 'the kept bytes, untouched')
    assert.match(r.stderr, /cinematic stills: 2 frame\(s\), all kept/)
    // at a second whose frame is kept, the same: and only that frame
    const one = lastJson(cli(p, '--cinematic-test', '--keep-frames', '--at', '1.0').stdout)
    assert.deepEqual(one.stills.map((s) => [s.t, s.frame, s.path]), [[1, 30, join(dir, 'f00030.png')]])
    assert.equal(one.cinematic.kept, true)
    // the kept answer does not stand in for the test's remembered estimate
    assert.equal(existsSync(join(p.dir, 'render', CINEMATIC_ESTIMATES_FILE)), false)
  } finally { rmSync(p.dir, { recursive: true, force: true }) }
})

test('a changed scene is a new folder: its stills are drawn again, never answered from the old ones', async () => {
  const p = cinematicProject()
  try {
    const before = await withEnv(p.env, () => prepareCinematicStills(p.project, { at: [1] }))
    const old = before.folderOf.get(before.wanted[0].spec)
    keepStillPng(old.dir, 30, Buffer.from('old'))
    keepStillMeta(old.dir, 30, { frame: 30, ms: 5000 })
    const same = await withEnv(p.env, () => prepareCinematicStills(p.project, { at: [1] }))
    assert.equal(same.todo.length, 0, 'unchanged: kept')
    p.write({ scene: 'two' })
    const after = await withEnv(p.env, () => prepareCinematicStills(p.project, { at: [1] }))
    const now = after.folderOf.get(after.wanted[0].spec)
    assert.notEqual(now.key, old.key)
    assert.notEqual(now.dir, old.dir)
    assert.deepEqual(after.todo.map((w) => w.frame), [30], 'drawn again')
    p.write({ scene: 'one' })
    const quality = await withEnv(p.env, () => prepareCinematicStills(p.project, { at: [1], quality: 'high' }))
    assert.notEqual(quality.folderOf.get(quality.wanted[0].spec).key, old.key, 'another quality is another still')
    assert.equal(quality.todo.length, 1)
  } finally { rmSync(p.dir, { recursive: true, force: true }) }
})

test('without --keep-frames the test answers as before: its remembered estimate, no stills, nothing kept', async () => {
  const p = cinematicProject()
  try {
    const prep = await withEnv(p.env, () => prepareCinematicStills(p.project))
    assert.match(prep.estimateKey, /^[0-9a-f]{32}$/)
    rememberEstimate(join(p.dir, 'render', CINEMATIC_ESTIMATES_FILE), prep.estimateKey, [{ frame: 0, ms: 9000 }, { frame: 30, ms: 11000 }])
    const r = cli(p, '--cinematic-test')
    assert.equal(r.status, 0, r.stderr)
    const out = lastJson(r.stdout)
    assert.deepEqual(Object.keys(out), ['cinematic'])
    assert.equal(out.cinematic.remembered, true)
    assert.equal(out.cinematic.secondsPerFrame, 10)
    assert.equal(existsSync(join(p.dir, 'render', CINEMATIC_STILLS_DIR)), false)
  } finally { rmSync(p.dir, { recursive: true, force: true }) }
})

test('--keep-frames and --at are refused outside the test, and --at must be seconds', () => {
  const p = cinematicProject()
  try {
    const code = (r) => JSON.parse(r.stderr.trim().split('\n').pop())
    for (const [args, re] of [
      [['--keep-frames'], /--keep-frames applies to --cinematic-test only/],
      [['--cinematic-test', '--at', '1'], /--at applies to --cinematic-test --keep-frames only/],
      [['--cinematic-test', '--keep-frames', '--at', 'soon'], /--at must be seconds/],
      [['--cinematic-test', '--keep-frames', '--at', '-1'], /--at must be seconds/],
      [['--cinematic-test', '--keep-frames', '--at'], /--at must be seconds/],
    ]) {
      const r = cli(p, ...args)
      assert.equal(r.status, 1, args.join(' '))
      assert.equal(code(r).error, 'invalid_argument')
      assert.match(code(r).message, re)
    }
    const none = cli(p, '--cinematic-test', '--keep-frames', '--at', '5')
    assert.equal(none.status, 1)
    assert.equal(code(none).error, 'no_cinematic_at')
  } finally { rmSync(p.dir, { recursive: true, force: true }) }
})
