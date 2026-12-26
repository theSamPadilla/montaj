// props.exposureFrom (scene3d-host.js linkExposures): which shot's exposure a cinematic shot is drawn at. No Chrome.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { FFMPEG } from '../ffmpeg-bin.js'
import { linkExposures, exposureNote, usableExposure, SCENE3D_NATIVE_ENV } from '../scene3d-host.js'
import { renderChunk } from '../renderer.js'

const id = (s) => s.id.replace(/^overlay-\d+--/, '')
const shot = (name, from, cinematic = true) => ({ id: `overlay-0--${name}`, props: from === undefined ? {} : { exposureFrom: from }, ...(cinematic ? { cinematic } : {}) })
const link = (...specs) => { const notes = linkExposures(specs, id); return { notes, of: Object.fromEntries(specs.map((s) => [id(s), s.exposureSpec ? id(s.exposureSpec) : null])) } }

test('a shot that names none is untouched', () => {
  const a = shot('a'), before = JSON.stringify(a)
  assert.deepEqual(linkExposures([a, shot('b', null), shot('c', '')], id), [])
  assert.equal(JSON.stringify(a), before)
})

test('a named shot is used, before or after it on the timeline', () => {
  assert.deepEqual(link(shot('a', 'b'), shot('b')), { notes: [], of: { a: 'b', b: null } })
  assert.deepEqual(link(shot('b'), shot('a', 'b')), { notes: [], of: { a: 'b', b: null } })
})

test('a chain ends at its last shot', () => {
  assert.deepEqual(link(shot('a', 'b'), shot('b', 'c'), shot('c')), { notes: [], of: { a: 'c', b: 'c', c: null } })
})

test('a circle, a missing shot and one not drawn in Cinematic keep their own exposure, and say so', () => {
  for (const specs of [[shot('a', 'a')], [shot('a', 'b'), shot('b', 'a')], [shot('a', 'b'), shot('b', 'c'), shot('c', 'b')]]) {
    const r = link(...specs)
    assert.ok(Object.values(r.of).every((v) => v === null))
    assert.equal(r.notes.length, specs.length)
    assert.deepEqual(r.notes[0], { id: 'a', why: 'the names go in a circle' })
  }
  assert.deepEqual(link(shot('a', 'gone')), { notes: [{ id: 'a', why: '"gone" is not a shot drawn in Cinematic' }], of: { a: null } })
  assert.equal(link(shot('a', 'b'), shot('b', undefined, false)).notes.length, 1)
  assert.equal(link(shot('a', 5)).of.a, null)
})

test('the warning is one line, however many shots it is about', () => {
  assert.equal(exposureNote([]), null)
  assert.equal(exposureNote(link(shot('a', 'gone')).notes), '"a" keeps its own exposure: "gone" is not a shot drawn in Cinematic (exposureFrom).')
  const nine = Array.from({ length: 9 }, (_, i) => shot(`s${i + 1}`, 'gone'))
  assert.equal(exposureNote(link(...nine, shot('x', 'y'), shot('y', 'x')).notes),
    '"s1", "s2", "s3" and 6 more keep their own exposure: "gone" is not a shot drawn in Cinematic; "x", "y" keep their own exposure: the names go in a circle (exposureFrom).')
  const long = exposureNote(Array.from({ length: 40 }, (_, i) => ({ id: `${i}\n${'z'.repeat(400)}`, why: `${i % 5}${'w'.repeat(400)}` })))
  assert.ok(long.length <= 300 && !long.includes('\n'), long)
})

test('an exposure is usable with a gain and a knee, both finite and above 0', () => {
  assert.ok(usableExposure({ k: 3.59, knee: 0.4 }))
  for (const e of [null, undefined, {}, { k: 2 }, { k: NaN, knee: 0.4 }, { k: 0, knee: 0.4 }, { k: -1, knee: 0.4 }, { k: 2, knee: 0 }, { k: Infinity, knee: 0.4 }, { k: '2', knee: 0.4 }]) assert.equal(usableExposure(e), false)
})

test('an item not drawn in Cinematic is left alone, whatever it names', () => {
  assert.deepEqual(link(shot('a', 'b', false), shot('b')), { notes: [], of: { a: null, b: null } })
})

// The chunk of a shot that names another (renderer.js), with a fake page and a fake host: whose page is loaded, in what order.
const picture = (file) => assert.equal(spawnSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=16x16', '-frames:v', '1', file]).status, 0)

async function drawn(t, mode) {
  const dir = mkdtempSync(join(tmpdir(), 'exposure-from-'))
  const was = process.env[SCENE3D_NATIVE_ENV], ran = []
  globalThis.__exposureHost = { mode, ran }
  t.after(() => {
    if (was === undefined) delete process.env[SCENE3D_NATIVE_ENV]; else process.env[SCENE3D_NATIVE_ENV] = was
    delete globalThis.__exposureHost
    rmSync(dir, { recursive: true, force: true })
  })
  const host = join(dir, 'host.mjs')
  writeFileSync(host, `import { readFileSync } from 'node:fs'
const h = globalThis.__exposureHost
export const version = '1'
export function cacheKey() { return 'k' }
export async function captureChunk({ job, write }) { h.ran.push(['draw', job.id, job.exposure ?? null]); await write(readFileSync(${JSON.stringify(join(dir, 'f.png'))})) }
${mode === 'old' ? '' : `export async function shotExposure({ page, job }) {
  h.ran.push([page ? 'measure' : 'ask', job.id, job.frameStart, job.frameEnd])
  if (h.mode === 'fails' && page) throw new Error('no')
  return page || h.mode === 'kept' ? { k: 3.59, knee: 0.4 } : null
}`}`)
  picture(join(dir, 'f.png'))
  process.env[SCENE3D_NATIVE_ENV] = host
  const newPage = async () => new Proxy({}, { get: (_, k) => k === 'then' ? undefined
    : k === 'evaluate' ? async () => true
    : k === 'goto' ? async (url) => { ran.push(['open', String(url).split('/').at(-1)]) } : k === 'close' ? async () => { ran.push(['close']) }
    : async () => undefined })
  const spec = (n) => ({
    id: `overlay-0--${n}`, cinematic: true, scene3d: true, opaque: true, sdrMaster: true, props: {}, fps: 30, width: 16, height: 16, captureScale: 1,
    frameCount: 9, htmlPath: join(dir, `${n}.html`), boundary: { allows: () => true, urls: [] }, propsCache: new Map(), outputPath: join(dir, `${n}.mkv`),
  })
  await renderChunk({ browser: { newPage, connected: true }, watchPage: (p) => p, onDeath: () => () => {}, deathWithin: async () => null },
    { ...spec('a'), exposureSpec: spec('b'), frameStart: 0, frameEnd: 1, chunkIndex: 0, subframes: 1 })
  return ran
}

test('the named shot is measured on its own page, closed again, before the shot that names it opens', async (t) => {
  assert.deepEqual(await drawn(t, 'new'), [
    ['ask', 'overlay-0--b', 0, 9], ['open', 'b.html'], ['measure', 'overlay-0--b', 0, 9], ['close'],
    ['open', 'a.html'], ['draw', 'overlay-0--a', { k: 3.59, knee: 0.4 }], ['close']])
})

test('a shot already measured opens no page of its own', async (t) => {
  assert.deepEqual(await drawn(t, 'kept'), [['ask', 'overlay-0--b', 0, 9], ['open', 'a.html'], ['draw', 'overlay-0--a', { k: 3.59, knee: 0.4 }], ['close']])
})

test('a host that cannot measure it leaves the shot its own exposure and the render goes on', async (t) => {
  assert.deepEqual((await drawn(t, 'old')).filter((r) => r[0] === 'draw'), [['draw', 'overlay-0--a', null]])
})

test('a measurement that fails leaves the shot its own exposure too, with its page closed', async (t) => {
  const ran = await drawn(t, 'fails')
  assert.deepEqual(ran.filter((r) => r[0] === 'draw'), [['draw', 'overlay-0--a', null]])
  assert.equal(ran.filter((r) => r[0] === 'open').length, ran.filter((r) => r[0] === 'close').length)
})
