// The host's own 3D stage that says SCENE_READY v1: its page opens without an idle wait and without the icon packages, because each
// frame it draws waits for what the stage loads. Every other overlay keeps both.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import puppeteer from 'puppeteer'
import { bundleComponent, cleanupBundle, generateShim } from '../bundle.js'
import { overlayPageLaunchOptions } from '../page-guard.js'
import { isReadyStage, SCENE3D_STAGE_ENV } from '../scene3d.js'

const SCRIPT = new URL('../sample-frame.js', import.meta.url).pathname
const HEAD = (marks) => `// GENERATED\n// The 3D scene item stage. SCENE_PIECES v1: x. ${marks}\n// ENGINE_VERSION 73\n`
// A 3D canvas as the host's stage draws one: its draw is registered only once a picture it loads by itself is in (blue before, red after).
const STAGE = `function Bridge() { useThreeFrame(); return null }
export default function Stage({ late }) {
  const [tex, setTex] = React.useState(null)
  React.useEffect(() => { const id = setTimeout(() => setTex(new THREE.Color('red')), late ?? 400); return () => clearTimeout(id) }, [])
  return <div style={{ position: 'absolute', inset: 0 }}>
    <Canvas frameloop="never" gl={{ preserveDrawingBuffer: true }}>
      <color attach="background" args={[tex ? 'red' : 'blue']} />
      {tex ? <Bridge /> : null}
    </Canvas>
  </div>
}
`
const dir = mkdtempSync(join(tmpdir(), 'ready-stage-'))
const write = (name, text) => { const f = join(dir, name); writeFileSync(f, text); return f }
const ready = write('stage.jsx', HEAD('SCENE_READY v1: every load is waited for.') + STAGE)
const plain = write('plain.jsx', HEAD('') + STAGE)
test.after(() => rmSync(dir, { recursive: true, force: true }))

test('isReadyStage: only the stage the host names, and only when its header says so', () => {
  const env = { [SCENE3D_STAGE_ENV]: ready }
  assert.equal(isReadyStage(ready, { env }), true)
  assert.equal(isReadyStage(write('copy.jsx', readFileSync(ready, 'utf8')), { env }), false, 'another file with the same header is not the host\'s stage')
  assert.equal(isReadyStage(plain, { env: { [SCENE3D_STAGE_ENV]: plain } }), false, 'a stage from before the mark keeps the wait')
  assert.equal(isReadyStage(write('late.jsx', HEAD('') + '// SCENE_READY v1\n' + STAGE), { env: { [SCENE3D_STAGE_ENV]: join(dir, 'late.jsx') } }), false, 'past the header is not the header')
  assert.equal(isReadyStage(ready, { env: {} }), false)
  assert.equal(isReadyStage(join(dir, 'gone.jsx'), { env: { [SCENE3D_STAGE_ENV]: join(dir, 'gone.jsx') } }), false)
})

test('the mount wait is in the shim only when asked for: every other page is built from the same text as before', () => {
  const args = ['/abs/overlay.jsx', { a: 1 }, 30, 90, null]
  assert.equal(generateShim(...args), generateShim(...args, { awaitMount: false }))
  assert.doesNotMatch(generateShim(...args), /__mounted|useLayoutEffect/)
  assert.match(generateShim(...args, { awaitMount: true }), /await __mounted\n {2}await __waitForFonts\(\)/)
})

test('a frame set before React has mounted the overlay waits for the mount, whatever else it waits for', async (t) => {
  const bundle = (awaitMount) => bundleComponent({ componentPath: ready, props: { late: 50 }, fps: 30, durationFrames: 30, width: 64, height: 64, projectDir: dir, stubIcons: true, awaitMount })
  let browser
  try { browser = await puppeteer.launch(overlayPageLaunchOptions({ disableWebSecurity: true })) } catch (e) { return t.skip(`no browser: ${e.message}`) }
  try {
    const first = async (awaitMount) => {
      const b = await bundle(awaitMount), page = await browser.newPage(), errors = []
      page.on('pageerror', (e) => errors.push(e.message)); page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
      try {
        // The first frame, asked for in the very task that defines __setFrame: React mounts in a later one. The page has no
        // FontFaceSet here, so the font wait, which in practice outlasts the mount, resolves at once: the mount is then the mount wait's alone.
        await page.evaluateOnNewDocument(() => {
          Object.defineProperty(document, 'fonts', { configurable: true, value: undefined })
          let set
          Object.defineProperty(window, '__setFrame', { configurable: true, get: () => set, set: (f) => { if (!set) { set = f; window.__first = Promise.resolve(f(0)) } else set = f } })
        })
        await page.goto(`file://${b.htmlPath}`, { waitUntil: 'load' })
        assert.equal(await page.evaluate(() => '__first' in window), true, `the page never set a frame: ${errors.join(' | ')}`)
        return await page.evaluate(async () => ({ three: await window.__first }))
      } finally { await page.close(); cleanupBundle(b.workDir) }
    }
    assert.deepEqual((await first(true)).three, { canvases: 1, blank: null }, 'it drew the canvas')
    assert.equal((await first(false)).three, null, 'without the wait it finds no canvas, and the capture would be empty')
  } finally { await browser.close() }
})

test('a ready stage draws the frame the idle wait drew, and its page is built without the icon packages', async () => {
  const project = join(dir, 'p'); mkdirSync(join(project, 'models'), { recursive: true })
  writeFileSync(join(project, 'models', 'active.json'), JSON.stringify({ model: { name: 'm' }, moves: {}, scene: {} }))
  const pj = join(project, 'project.json')
  writeFileSync(pj, JSON.stringify({ version: '0.2', id: 'r', status: 'final', projectType: 'editing', settings: { resolution: [64, 64], fps: 30, colorSpace: 'sdr_bt709' }, tracks: [], audio: { tracks: [] } }))
  const draw = (stage, name) => {
    const out = join(dir, `${name}.png`)
    const r = spawnSync(process.execPath, [SCRIPT, '--mode', 'frame', '--project', pj, '--scene', '', '--at', '0', '--out', out],
      { encoding: 'utf8', env: { ...process.env, [SCENE3D_STAGE_ENV]: stage, TMPDIR: mkdtempSync(join(dir, 'tmp-')) } })
    assert.equal(r.status, 0, r.stderr)
    return readFileSync(out)
  }
  assert.ok(draw(ready, 'ready').equals(draw(plain, 'plain')), 'the late picture is in both')
  // Guards a page open of 0.1 s against 1.3 s: the stage paints one colour when the real packages (thousands of icons) are in its page,
  // another when they are not, and the whole sample path is what is asked. It looks without reading Ph: a page without the icons is drawn
  // again with them once its overlay reads one (overlay-page.js).
  const LOOK = `export default function Stage() { return <div style={{ position: 'absolute', inset: 0, background: Object.getOwnPropertyDescriptor(window, 'Ph').get ? 'lime' : 'red' }} /> }\n`
  const COUNT = `export default function Stage() { return <div style={{ position: 'absolute', inset: 0, background: Object.keys(Ph).length > 100 ? 'red' : 'lime' }} /> }\n`
  const FLAT = (c) => `export default function Stage() { return <div style={{ position: 'absolute', inset: 0, background: '${c}' }} /> }\n`
  const lime = draw(write('lime.jsx', HEAD('') + FLAT('lime')), 'lime'), red = draw(write('red.jsx', HEAD('') + FLAT('red')), 'red')
  assert.ok(draw(write('look-ready.jsx', HEAD('SCENE_READY v1: x.') + LOOK), 'look-ready').equals(lime), 'the icon packages are back in the ready stage\'s page')
  assert.ok(draw(write('look-plain.jsx', HEAD('') + LOOK), 'look-plain').equals(red), 'any other stage has them')
  assert.ok(draw(write('count-ready.jsx', HEAD('SCENE_READY v1: x.') + COUNT), 'count-ready').equals(red), 'a ready stage that does read one is drawn with them')
  assert.ok(draw(write('count-plain.jsx', HEAD('') + COUNT), 'count-plain').equals(red), 'any other stage keeps its icons')
  const size = async (stubIcons) => { const b = await bundleComponent({ componentPath: join(dir, 'count-plain.jsx'), props: {}, fps: 30, durationFrames: 30, width: 64, height: 64, projectDir: dir, stubIcons }); try { return statSync(join(b.workDir, 'bundle.js')).size } finally { cleanupBundle(b.workDir) } }
  assert.ok(await size(true) < 0.5 * await size(false))
})
