// §879: what sample_frame's interval preview (and its sheets) lean on in sample-frame.js: --max-short-edge reaching a
// 3D alone, a scene shader compile failure ending a frame as shader_compile with no PNG, never retried alone, and a
// failed preview frame stopping the draw.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCENE3D_STAGE_ENV } from '../scene3d.js'
import {
  sampleScene, sampleScenes, sampleInSessions, captureOverlay, classifyOverlayError, frameErrorCode, frameErrorMessage,
} from '../sample-frame.js'

const COMPILE = "Montaj scene shader pass 1 compile failed: ERROR: 0:5: 'x' : undeclared identifier"
const png = (path) => { const b = readFileSync(path); return [b.readUInt32BE(16), b.readUInt32BE(20)] }

// A project of 1280x720 holding one saved 3D, the stage a stub.
function threeDProject() {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-879-'))
  const stage = join(dir, 'stage.jsx')
  writeFileSync(stage, 'export default () => null')
  const pdir = join(dir, 'project')
  mkdirSync(join(pdir, 'models', 'scenes', 'boat'), { recursive: true })
  writeFileSync(join(pdir, 'models', 'scenes', 'boat', 'active.json'), JSON.stringify({ slug: 'm', model: { name: 'm' }, moves: { moves: {} }, scene: { cast: [], camera: { lens: 35 } } }))
  const path = join(pdir, 'project.json')
  writeFileSync(path, JSON.stringify({ version: '0.2', id: 'p879', status: 'final', projectType: 'editing',
    settings: { resolution: [1280, 720], fps: 10, colorSpace: 'sdr_bt709' }, tracks: [[]], audio: { tracks: [] } }))
  return { dir, path, stage }
}

test('maxShortEdge reaches a 3D alone: sampleScene and sampleScenes draw at 640x360, not 1280x720', { timeout: 180_000 }, async () => {
  const { dir, path, stage } = threeDProject()
  const before = process.env[SCENE3D_STAGE_ENV]
  try {
    process.env[SCENE3D_STAGE_ENV] = stage
    const one = join(dir, 'one.png')
    await sampleScene({ projectJson: path, scene: 'boat', atSeconds: 0, outPath: one, maxShortEdge: 360 })
    assert.deepEqual(png(one), [640, 360])
    const outPaths = [join(dir, 'a.png'), join(dir, 'b.png')]
    const got = await sampleScenes({ projectJson: path, scene: 'boat', times: [0, 0.5], outPaths, maxShortEdge: 360 })
    assert.deepEqual(got.filter((g) => g.error), [])
    for (const p of outPaths) assert.deepEqual(png(p), [640, 360])
    const full = join(dir, 'full.png')
    await sampleScene({ projectJson: path, scene: 'boat', atSeconds: 0, outPath: full })
    assert.deepEqual(png(full), [1280, 720], 'without the cap the frame keeps the project size')
  } finally {
    if (before === undefined) delete process.env[SCENE3D_STAGE_ENV]
    else process.env[SCENE3D_STAGE_ENV] = before
    rmSync(dir, { recursive: true, force: true })
  }
})

// The page-error path of a frame: captureOverlay (what sampleOverlay and every frame of a project run), on a page
// whose stage reported the compile failure as a page error. Nothing is captured, so no PNG is written.
test('a stage shader compile error from the page fails the frame as shader_compile, message first, and writes no PNG', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-879-'))
  try {
    const outPath = join(dir, 'frame.png')
    const page = { evaluate: async () => null, screenshot: async () => { writeFileSync(outPath, 'png'); return Buffer.from('png') } }
    const guard = { settleOnDemand: async () => {}, settleImages: async () => [] }
    const pageErrors = [COMPILE]
    let caught
    try {
      await captureOverlay({ page, guard, pageErrors, fontFailures: new Set(), componentPath: '/p/stage.jsx', frame: 0, measure: false, width: 640, height: 360, outPath })
    } catch (err) { caught = err }
    assert.ok(caught, 'the frame failed')
    classifyOverlayError(caught)
    assert.equal(frameErrorCode(caught), 'shader_compile')
    assert.equal(caught.sampleError, 'shader_compile')
    assert.ok(frameErrorMessage(caught).startsWith('Montaj scene shader pass 1 compile failed: ERROR: 0:5'), frameErrorMessage(caught))
    assert.equal(existsSync(outPath), false, 'no PNG at the out path')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('overlay and overlay-strip modes map a broken scene shader to shader_compile the same way', () => {
  const err = Object.assign(new Error(`overlay render error: other | ${COMPILE}`), { sampleError: 'overlay_eval_failed' })
  classifyOverlayError(err)
  assert.deepEqual([err.sampleError, err.message], ['shader_compile', COMPILE])
  const plain = Object.assign(new Error('boom'), { sampleError: 'overlay_eval_failed' })
  classifyOverlayError(plain)
  assert.deepEqual([plain.sampleError, plain.message], ['overlay_eval_failed', 'boom'])
})

function sessions() {
  const made = []
  const newSession = () => { const s = { aborted: false, closed: false, abort: async () => { s.aborted = true }, close: async () => { s.closed = true } }; made.push(s); return s }
  return { made, newSession }
}

test('a shader compile failure is not retried alone in a fresh browser; keepGoing makes it that frame\'s error', async () => {
  const { made, newSession } = sessions()
  const calls = []
  const got = await sampleInSessions({
    count: 3, newSession, keepGoing: true,
    sampleWith: async (k, session) => {
      calls.push([k, session !== null])
      if (k === 1) throw new Error(`overlay render error: ${COMPILE}`)
      return { pngPath: `f${k}` }
    },
  })
  assert.deepEqual(calls, [[0, true], [1, true], [2, true]], 'frame 1 was never sampled with no session')
  assert.equal(made.length, 1, 'no second session')
  assert.equal(frameErrorCode(got[1].error), 'shader_compile')
  assert.ok(frameErrorMessage(got[1].error).startsWith('Montaj scene shader pass 1'))
  assert.deepEqual([got[0].pngPath, got[2].pngPath], ['f0', 'f2'])
})

test('without keepGoing the first failed frame fails the call and no later frame is drawn', async () => {
  const { newSession } = sessions()
  const calls = []
  await assert.rejects(sampleInSessions({
    count: 5, newSession,
    sampleWith: async (k) => { calls.push(k); if (k === 1) throw new Error(COMPILE); return { pngPath: `f${k}` } },
  }), (e) => frameErrorCode(e) === 'shader_compile')
  assert.deepEqual(calls, [0, 1])
})
