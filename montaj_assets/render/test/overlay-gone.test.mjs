// render/test/overlay-gone.test.mjs
//
// An overlay that throws while it draws is taken off the page by React, and the export went on over an empty page: a white 3D
// shot, exit 0, not a word in the log. overlay-gone.js: drawn once more on a fresh page, then the export stops. What must
// still export is here too: an overlay with a harmless error, one that draws nothing for a while, one that threw only once.
//
// The render path itself: a real worker Chrome, the real bundle, renderChunk and its ffmpeg, frames read back out of the MKV.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

import { FFMPEG } from '../ffmpeg-bin.js'
import * as R from '../renderer.js'
import { bundleComponent, cleanupBundle } from '../bundle.js'
import { overlayGone, overlayInWords, OverlayGoneError } from '../overlay-gone.js'

const SIZE = 160
const RENDER_JS = join(dirname(fileURLToPath(import.meta.url)), '..', 'render.js')
const GREEN = `<div style={{ position: 'absolute', inset: 0, background: '#00ff00' }} />`
const CANVAS = (inside) => `
  <Canvas frameloop="never" flat style={{ position: 'absolute', inset: 0 }} camera={{ position: [0, 0, 5], fov: 50 }} gl={{ preserveDrawingBuffer: true, antialias: false, alpha: true }}>
    ${inside}<mesh><planeGeometry args={[2, 2]} /><meshBasicMaterial color="#00ff00" toneMapped={false} /></mesh>
  </Canvas>`
const OVERLAYS = {
  Steady: `export default function Steady() { return ${GREEN} }`,
  AtOnce: `export default function AtOnce() { throw new Error('no such mesh') }`,
  HalfWay: `export default function HalfWay({ frame }) { if (frame >= 3) throw new Error('lost at 3'); return ${GREEN} }`,
  // throws on a page that has been told to (the first one only)
  Once: `export default function Once() { if (window.__boom) throw new Error('this page only'); return ${GREEN} }`,
  Noisy: `console.error('harmless'); setTimeout(() => { throw new Error('harmless too') }, 0)\nexport default function Noisy() { return ${GREEN} }`,
  // nothing before frame 2 and nothing at 4 and after, with an error on the page all along
  Shy: `console.error('harmless')\nexport default function Shy({ frame }) { return frame < 2 || frame >= 4 ? null : ${GREEN} }`,
  Scene: `export default function Scene({ frame }) { return (${CANVAS('<Inside frame={frame} />')}) }
function Inside({ frame }) { useThreeFrame(); if (frame >= 2) throw new Error('scene lost'); return null }`,
}

let base, projDir
const bundles = {}
before(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'montaj-overlay-gone-')))
  const ws = join(base, 'ws')
  projDir = join(ws, 'proj')
  mkdirSync(join(projDir, 'overlays'), { recursive: true })
  process.env.MONTAJ_WORKSPACE_DIR = ws
  for (const [name, jsx] of Object.entries(OVERLAYS)) {
    const componentPath = join(projDir, 'overlays', `${name}.jsx`)
    writeFileSync(componentPath, jsx)
    bundles[name] = { ...await bundleComponent({ componentPath, props: {}, fps: 30, durationFrames: 30, width: SIZE, height: SIZE, projectDir: projDir }), componentPath }
  }
})
after(() => {
  for (const b of Object.values(bundles)) cleanupBundle(b.workDir)
  if (base) rmSync(base, { recursive: true, force: true })
})

/** Frames [0, frames) of `name` through renderChunk. -> {frames, err, pages opened, frames reported, partial file left} */
async function draw(name, { frames = 6, first, ...more } = {}) {
  const b = bundles[name], id = `overlay-1--${name.toLowerCase()}`
  const outputPath = join(base, 'segs', `${id}-${Math.random().toString(16).slice(2, 8)}.mkv`)
  const job = { id, componentPath: b.componentPath, htmlPath: b.htmlPath, fps: 30, width: SIZE, height: SIZE, captureScale: 1, frameCount: 30, startSeconds: 72, endSeconds: 73,
    outputPath, boundary: b.boundary, needsGoogleFonts: b.needsGoogleFonts, opaque: false, subframes: 1, frameStart: 0, frameEnd: frames, chunkIndex: 0, totalChunks: 1, ...more }
  const worker = await R.launchWorkerBrowser({}), newPage = worker.browser.newPage.bind(worker.browser)
  let pages = 0, reported = 0
  worker.browser.newPage = async (...a) => {
    const page = await newPage(...a)
    if (++pages === 1 && first) await page.evaluateOnNewDocument(first)
    return page
  }
  try {
    const { webmPath } = await R.renderChunk(worker, job, { onFrame: () => { reported++ } })
    const r = spawnSync(FFMPEG, ['-v', 'error', '-i', webmPath, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { maxBuffer: 1 << 28 })
    assert.equal(r.status, 0, String(r.stderr))
    const size = SIZE * SIZE * 4
    return { frames: Array.from({ length: r.stdout.length / size }, (_, i) => r.stdout.subarray(i * size, (i + 1) * size)), pages, reported }
  } catch (err) {
    return { err, pages, reported, left: existsSync(outputPath.replace(/\.mkv$/, '') + '-chunk-0.mkv') }
  } finally {
    await worker.close().catch(() => {})
  }
}
const middle = (f) => { const i = (SIZE * SIZE / 2 + SIZE / 2) * 4, [r, g, b, a] = f.subarray(i, i + 4); return a < 20 ? '-' : g > 200 && r < 60 && b < 60 ? 'G' : `(${[r, g, b, a]})` }
const seen = (r) => { assert.ifError(r.err); return r.frames.map(middle).join('') }
const gone = (r, what) => {
  assert.ok(r.err, 'the chunk must fail, not hand back empty pictures')
  assert.equal(r.err.code, 'overlay_gone', r.err.message)
  assert.match(r.err.details, what)
  assert.doesNotMatch(r.err.message, what, 'the page\'s own words are for the log')
  assert.equal(r.pages, 2, 'drawn once more on a fresh page, and no more than once')
  assert.equal(r.left, false, 'no partial chunk is left')
}

test('an overlay that throws at once stops the chunk, on the second try', { timeout: 120_000 }, async () => {
  const r = await draw('AtOnce'); gone(r, /no such mesh/)
  assert.equal(r.err.message, 'The overlay "AtOnce" at 1:12 couldn\'t be drawn, so the export stopped. Fix or replace it in the editor, then export again.')
})

test('one that throws half way through stops it too: the first half is not handed over', { timeout: 120_000 }, async () => {
  gone(await draw('HalfWay'), /lost at 3/)
  assert.equal(seen(await draw('HalfWay', { frames: 3 })), 'GGG', 'and its frames before that are fine')
})

test('one that throws only the first time is drawn again and exported, each frame reported once', { timeout: 120_000 }, async () => {
  const r = await draw('Once', { first: () => { window.__boom = true } })
  assert.equal(seen(r), 'GGGGGG'); assert.equal(r.pages, 2); assert.equal(r.reported, 6)
})

test('an error on the page of an overlay that keeps drawing changes nothing: the same pictures, one page', { timeout: 120_000 }, async () => {
  const quiet = await draw('Steady'), noisy = await draw('Noisy')
  assert.equal(seen(noisy), 'GGGGGG'); assert.equal(noisy.pages, 1)
  noisy.frames.forEach((f, i) => assert.ok(f.equals(quiet.frames[i]), `frame ${i}`))
})

test('an overlay that draws nothing at first, and nothing after it ends, exports', { timeout: 120_000 }, async () => {
  const r = await draw('Shy'); assert.equal(seen(r), '--GG--'); assert.equal(r.pages, 1)
})

test('a 3D scene that throws inside its canvas stops it, with motion blur and without', { timeout: 180_000 }, async () => {
  gone(await draw('Scene'), /scene lost/)
  gone(await draw('Scene', { scene3d: true, subframes: 4, props: { scene: 'kitchen' } }), /scene lost/)
  assert.equal(seen(await draw('Scene', { frames: 2 })), 'GG', 'the scene does draw before that')
})

test('one that crashes in the very last picture of its chunk stops it too', { timeout: 180_000 }, async () => {
  gone(await draw('Scene', { frames: 3 }), /scene lost/)
  gone(await draw('Scene', { frames: 3, scene3d: true, subframes: 4, props: { scene: 'kitchen' } }), /scene lost/)
  gone(await draw('HalfWay', { frames: 4 }), /lost at 3/)
})

test('overlayGone wants both: an error, and an empty root', async () => {
  const page = (answer) => ({ evaluate: async () => { if (answer instanceof Error) throw answer; return answer } })
  assert.equal(await overlayGone(page(true), []), false); assert.equal(await overlayGone(page(true), ['x']), true)
  assert.equal(await overlayGone(page(false), ['x']), false); assert.equal(await overlayGone(page(new Error('closed')), ['x']), false)
  const late = []
  assert.equal(await overlayGone({ evaluate: async () => { late.push('x'); return true } }, late, { settle: true }), true, 'an error that arrives while the page is asked')
  assert.equal(await overlayGone(page(true), [], { settle: true }), false)
})

test('before the first draw the root is empty too: it is given time to fill', { timeout: 60_000 }, async () => {
  const worker = await R.launchWorkerBrowser({})
  try {
    const page = await worker.browser.newPage()
    await page.setContent('<div id="root"></div><script>setTimeout(() => { document.getElementById("root").innerHTML = "<div></div>" }, 600)</script>')
    assert.equal(await overlayGone(page, ['x'], { startMs: 3000 }), false)
    await page.setContent('<div id="root"></div>')
    assert.equal(await overlayGone(page, ['x']), true); assert.equal(await overlayGone(page, ['x'], { startMs: 200 }), true); assert.equal(await overlayGone(page, []), false)
  } finally { await worker.close().catch(() => {}) }
})

test('the message names the shot as a person would', () => {
  assert.equal(overlayInWords({ componentPath: '/x/stage.jsx', scene3d: true, props: { scene: 'kitchen' }, startSeconds: 125.9 }), 'The 3D scene "kitchen" at 2:05')
  assert.equal(overlayInWords({ componentPath: '/x/stage.jsx', cinematic: true, props: {}, startSeconds: 0 }), 'The 3D scene at 0:00')
  assert.equal(overlayInWords({ componentPath: '/x/title_card.jsx', startSeconds: 3 }), 'The overlay "title card" at 0:03')
  assert.doesNotMatch(new OverlayGoneError({ componentPath: '/x/a.jsx' }, ['TypeError: null']).message, /TypeError|jsx|undefined|—/)
})

test('render.js ends with the sentence and no file', { timeout: 180_000 }, async (t) => {
  const enc = spawnSync(FFMPEG, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 10_000 }).stdout || ''
  if (!/\blibx264\b/.test(enc)) { t.skip(`${FFMPEG} lacks libx264`); return }
  const dir = join(projDir, 'e2e'), clip = join(dir, 'clip.mp4'), overlay = join(dir, 'title_card.jsx')
  mkdirSync(dir, { recursive: true })
  assert.equal(spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=270x480:r=30:d=1', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', clip]).status, 0)
  writeFileSync(overlay, OVERLAYS.HalfWay)
  writeFileSync(join(dir, 'project.json'), JSON.stringify({ version: '0.2', id: 'gone', status: 'final', name: 'gone', settings: { resolution: [1080, 1920], fps: 30, colorSpace: 'sdr_bt709' },
    tracks: [{ id: 'a', items: [{ id: 'c', type: 'video', src: clip, start: 0, end: 1, inPoint: 0, outPoint: 1 }] }, { id: 'b', items: [{ id: 'ov', type: 'overlay', src: overlay, start: 0, end: 1, props: {} }] }], audio: { tracks: [] } }))
  const child = spawn(process.execPath, [RENDER_JS, join(dir, 'project.json'), '--out', join(dir, 'out.mp4'), '--workers', '1'], { env: { ...process.env, TMPDIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] })
  let all = '', stderr = ''
  child.stdout.on('data', (d) => { all += d }); child.stderr.on('data', (d) => { all += d; stderr += d })
  const code = await new Promise((res) => child.on('exit', res)), line = JSON.parse(stderr.trim().split('\n').pop())
  assert.equal(code, 1, all.slice(-800)); assert.equal(line.error, 'overlay_gone'); assert.match(line.message, /^The overlay "title card" at 0:00 couldn't be drawn, so the export stopped\./)
  assert.match(all, /drawn once more on a fresh page/); assert.match(all, /lost at 3/, 'the reason is in the log')
  assert.equal(existsSync(join(dir, 'out.mp4')), false)
})
