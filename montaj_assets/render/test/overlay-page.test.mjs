// render/test/overlay-page.test.mjs
//
// overlay-page.js: a page holds only the libraries its overlay uses, and one with nothing left to do opens without Chrome's
// 2 s. What must never happen is an overlay that drew before and does not now, so most of this is about the pages that stay
// as they were, with every library and the whole wait, and about the picture of an overlay the search was wrong about:
//
//   (a) the search: every name an overlay is handed belongs to a library or to every page, every library is found by
//       each of its names, and every way to reach one without naming it, or to go on by itself, asks for them all;
//   (b) the page that is built: what it weighs, what it reports as its inputs, how it fails;
//   (c) what it draws, in a real browser;
//   (d) an overlay that reaches a library the search missed: a sample, a sheet, an export and a slide all show it;
//   (e) how long a page is waited for: one that goes on by itself as long as before, whatever its files say.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import puppeteer, { HTTPRequest } from 'puppeteer'
import { bundleComponent, cleanupBundle } from '../bundle.js'
import { exportPages } from '../export-pages.js'
import { FFMPEG } from '../ffmpeg-bin.js'
import { toFileHref } from '../file-url.js'
import { LIBRARIES, lacksLibrary, librariesUsed, openPage, wholePage } from '../overlay-page.js'
import { installPageGuard, overlayPageLaunchOptions } from '../page-guard.js'
import { launchWorkerBrowser, renderAllSegments, renderChunk } from '../renderer.js'
import { createSampleSession, sampleOverlay } from '../sample-frame.js'

const RENDER = join(dirname(fileURLToPath(import.meta.url)), '..')
const EVERY = Object.keys(LIBRARIES)

let dir, n = 0
before(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'montaj-overlay-page-')))
  // The overlays below import their neighbours, which the read boundary allows inside the workspace only.
  process.env.MONTAJ_WORKSPACE_DIR = dir
})
after(() => {
  // A browser that has just ended still holds the folder it ran in on Windows: what stays then is in the temp folder.
  try { if (dir) rmSync(dir, { recursive: true, force: true }) } catch (e) { if (process.platform !== 'win32') throw e }
})

/** Writes files into a folder of their own; returns their paths, in order. */
function files(texts) {
  const own = join(dir, `o${++n}`)
  mkdirSync(own)
  return Object.entries(texts).map(([name, text]) => { const f = join(own, name); writeFileSync(f, text); return f })
}
const used = (text, name = 'overlay.jsx') => librariesUsed(files({ [name]: text }))

// ---------------------------------------------------------------------------
// (a) the search
// ---------------------------------------------------------------------------

describe('which libraries a page holds', () => {
  test('every name an overlay is handed is in every page or belongs to one library', async () => {
    // Loaded here, so that the rest of this file runs where the libraries are not installed.
    const { makeOverlayGlobals } = await import('montaj-overlay-runtime')
    const always = ['interpolate', 'spring', 'springStep', 'springSum', 'Motion', 'captionOuterStyle', 'captionInnerStyle', 'useCanvas2DFrame']
    assert.deepEqual([...always, ...EVERY.flatMap((key) => LIBRARIES[key].names)].sort(), Object.keys(makeOverlayGlobals('render')).sort())
  })

  test('every package behind those names is one a page can be built without', () => {
    const { dependencies } = JSON.parse(readFileSync(join(RENDER, '..', 'overlay-runtime', 'package.json'), 'utf8'))
    assert.deepEqual(EVERY.flatMap((key) => LIBRARIES[key].packages).sort(), Object.keys(dependencies).sort())
  })

  for (const [key, { names, packages }] of Object.entries(LIBRARIES)) {
    test(`${key}: found by each of its names and packages, and only it`, async () => {
      for (const name of names) {
        for (const text of [`export default () => <${name} />`, `const x = ${name}.a`, `const { ${name}: Mine } = props`, `window.${name}`, `window.\\u{${name.charCodeAt(0).toString(16)}}${name.slice(1)}`, `const by = { type: '${name}' }`]) {
          assert.deepEqual(await used(text), [key], text)
        }
      }
      for (const name of packages) {
        for (const text of [`import { a } from '${name}'\na()`, `import '${name}'`, `export * from '${name}'`, `import * as All from '${name}/deep/file.js'\nAll.a()`]) {
          assert.deepEqual(await used(text), [key], text)
        }
      }
    })
  }

  test('none for an overlay that uses none, whatever its comments and its words say', async () => {
    for (const text of [
      `// Line 2 of the Legend: drawn on a Canvas with THREE, or as a Ph icon\nexport default () => null`,
      `/* window['THREE'], eval(text), import('./chart.js') */ export default () => null`,
      `const box = {\n  // esbuild keeps this one: no ResponsiveContainer, no window[name]\n  width: 1 }`,
      `export default () => <p>{/* a Pie */}</p>`,
      `export default () => <p style={{ alignSelf: 'center' }}>A window on the world, self made</p>`,
      `const width = typeof window !== 'undefined' ? window.innerWidth : 720`,
      `const title = window.props?.title ?? window?.props`,
      `const cs = doc.defaultView && doc.defaultView.getComputedStyle ? doc.defaultView.getComputedStyle(el) : null`,
      `const faces = new Set(['serif', 'script']), own = word.accent === 'script'`,
      `const c = new OffscreenCanvas(1, 1), type = 'HTMLCanvasElement'`,
      `const once = 1, one = { on: true, only: 2, icon: 3 }, off = x.once === null, said = 'and then it was on'`, `const shop = { online: true, ongoing: 2 }`,
      `requestAnimationFrame(f)`, `document.fonts.ready.then(f)`, `document.fonts?.ready?.then(f)`,
      `import { interpolate, spring } from 'montaj/render'\nconst o = interpolate(0, [0, 1], [0, 1]) + spring({ frame: 0, fps: 30 })`,
    ]) assert.deepEqual(await used(text), [], text)
  })

  test('every one for a file that could reach a library without naming it', async () => {
    for (const text of [
      `const lib = window['THR' + 'EE']`, `const lib = window[name]`, `const lib = window?.[name]`, `const all = window`, `take(window)`, `const { [name]: Lib } = window`, `const all = { ...window }`,
      `const lib = globalThis[name]`, `const lib = self[name]`, `const all = Object.entries(globalThis)`,
      `const lib = window.window[name]`, `const all = window.top`, `const lib = top[name]`, `const lib = parent?.[name]`, `const lib = frames[0]`, `const all = document.defaultView`, `const lib = el.ownerDocument.defaultView[name]`, `const all = document.defaultView.parent`, `const all = iframe.contentWindow`, `const all = (function () { return this })()`,
      `eval('THR' + 'EE')`, `const run = (0, eval)(text)`, `const lib = new Function('return ' + name)()`, `const lib = (() => {}).constructor(text)()`, `const make = f['constructor']`,
      `const Lazy = import('./chart.js')`, `const lib = require(name)`, `importScripts(url)`, `const s = document.createElement('script')`, `React.createElement("script", { src })`, `export default () => <script src={url} />`, `el.innerHTML = '<script src=x>'`,
      `import * as all from 'montaj/render'\ntake(all)`, `export * from 'montaj/render'`, `import { makeOverlayGlobals } from 'montaj-overlay-runtime'\ntake(makeOverlayGlobals)`,
    ]) assert.deepEqual(await used(text), EVERY, text)
  })

  test('every one for a file that goes on after the page has drawn: how far it gets may depend on how soon the page started', async () => {
    for (const text of [
      `setTimeout(f, 1200)`, `const t = window.setInterval(f, 50)`, `requestIdleCallback(f)`,
      `const f = async () => {}`, `const x = await y`, `p.then(f)`, `p?.then(f)`, `p.finally(f)`, `const p = new Promise(f)`, `const p = fetch(url)`, `const d = React.use(Promise.all(ps))`, `use(img.decode())`,
      `new Worker(url).onmessage = f`, `const w = new SharedWorker(url)`, `CSS.paintWorklet.addModule(url)`, `const o = new ResizeObserver(f)`,
      `const x = <img onLoad={f} />`, `const x = <img onLoad={onLoad} />`, `h('img', { 'onLoad': f })`, `img.onload = f`, `el.addEventListener('ended', f)`, `canvas.toBlob(f)`, `document.fonts.load('9px X').then(f)`,
      `Object.assign(new Image(), { onload() { f() } })`, `const on = { onended: f }`, `scheduler.postTask(f, { delay: 900 })`, `video.requestVideoFrameCallback(f)`, `sound.decodeAudioData(bytes, f)`, `document.startViewTransition(f)`,
    ]) assert.deepEqual(await used(text), EVERY, text)
  })

  test('every one when a file cannot be read or understood, or when there is none', async () => {
    assert.deepEqual(await librariesUsed([join(dir, 'gone.jsx')]), EVERY)
    assert.deepEqual(await used('export default () => <p'), EVERY)
    assert.deepEqual(await librariesUsed([]), EVERY)
  })

  test('every file of the page is searched, TypeScript and data included', async () => {
    assert.deepEqual(await librariesUsed(files({ 'a.jsx': 'export default () => null', 'b.js': 'export const c = () => new THREE.Color()', 'c.tsx': 'export const D = ({ s }: { s: number }) => <Ph.Heart size={s} />' })), ['three', 'icons'])
    assert.deepEqual(await used('{ "type": "BarChart" }', 'chart.json'), ['charts'])
    assert.deepEqual(await used('export type Make = Function\nexport const x: Canvas = null', 'types.ts'), [], 'a type is not in the page')
  })

  test('the shipped captions and overlays: the three made with Recharts get it, and no other gets anything', async () => {
    const all = readdirSync(join(RENDER, 'templates'), { recursive: true }).map(String).filter((f) => /\.jsx?$/.test(f))
    assert.ok(all.length > 50, `${all.length} templates`)
    const using = {}
    for (const f of all) {
      const libraries = await librariesUsed([join(RENDER, 'templates', f)])
      if (libraries.length) using[basename(f)] = libraries
    }
    assert.deepEqual(using, { 'bar-chart.jsx': ['charts'], 'line-chart.jsx': ['charts'], 'pie-chart.jsx': ['charts'] })
  })
})

// ---------------------------------------------------------------------------
// (b) the page that is built
// ---------------------------------------------------------------------------

const PAGE = { props: {}, fps: 30, durationFrames: 30, width: 200, height: 200 }

/** Builds the first file's page; returns its script, its size, its inputs and the files in its folder. */
async function built(texts, opts = {}) {
  const [componentPath] = files(texts)
  const b = await bundleComponent({ componentPath, ...PAGE, ...opts })
  try {
    const script = join(b.workDir, 'bundle.js')
    return { text: readFileSync(script, 'utf8'), size: statSync(script).size, inputs: b.inputs, own: dirname(componentPath), left: readdirSync(b.workDir) }
  } finally { cleanupBundle(b.workDir) }
}
const draws = (inner) => `export default function O() { return <div style={{ position: 'absolute', inset: 0 }}>${inner}</div> }\n`

describe('the page', () => {
  test('weighs React and its helpers, and each library only where it is used', { timeout: 120_000 }, async () => {
    const none = await built({ 'o.jsx': draws('plain') })
    const icons = await built({ 'o.jsx': draws('<Ph.Heart />') })
    const three = await built({ 'o.jsx': draws('{THREE.REVISION}') })
    const charts = await built({ 'o.jsx': draws('<PieChart />') })
    const every = await built({ 'o.jsx': draws(`{String(window['Ph'])}`) })
    assert.ok(none.size < every.size / 10, `${none.size} of ${every.size} bytes`)
    // Together the three are what the page of every library holds more: none is left out for good, none is in every page.
    const more = [icons, three, charts].map((p) => p.size - none.size)
    assert.ok(more.every((bytes) => bytes > 200_000), `${more}`)
    assert.ok(Math.abs(none.size + more.reduce((a, b) => a + b) - every.size) < 0.02 * every.size, `${none.size} + ${more} is not ${every.size}`)
    // montaj/render, which every caption imports from, brings none of them.
    const imports = await built({ 'o.jsx': `import { interpolate } from 'montaj/render'\n${draws('{interpolate(1, [0, 2], [0, 1])}')}` })
    assert.ok(Math.abs(imports.size - none.size) < 5000, `${imports.size} against ${none.size}`)
    // One React in each, the one with 3D included.
    for (const page of [none, icons, three, charts, every]) assert.equal(page.text.match(/^\/\/ .*react\/cjs\/react\.production\.js$/gm)?.length, 1)
  })

  test('stubIcons keeps the icons out whatever the file says', async () => {
    const page = await built({ 'o.jsx': draws('<Ph.Heart />') }, { stubIcons: true })
    assert.ok(page.size < 1_500_000, `${page.size}`)
  })

  test('its inputs are the overlay\'s own files, with a library and without', async () => {
    const plain = await built({ 'o.jsx': `import { a } from './a.js'\n${draws('{a}')}`, 'a.js': 'export const a = 1' })
    assert.deepEqual(plain.inputs, ['a.js', 'o.jsx'].map((f) => join(plain.own, f)))
    const three = await built({ 'o.jsx': `import { a } from './a.js'\n${draws('{a}')}`, 'a.js': 'export const a = THREE.REVISION' })
    assert.deepEqual(three.inputs, ['a.js', 'o.jsx'].map((f) => join(three.own, f)))
    assert.ok(three.size > plain.size + 200_000, 'the library a helper file names is in the page')
  })

  test('an overlay that does not build says why, as it did', async () => {
    await assert.rejects(built({ 'o.jsx': `import { a } from './gone.js'\n${draws('{a}')}` }), /Could not resolve "\.\/gone\.js"/)
    await assert.rejects(built({ 'o.jsx': 'export default () => <p' }), /found end of file/)
    // Only the engine has these packages: an overlay is handed them, and one that imports them has never built.
    await assert.rejects(built({ 'o.jsx': `import * as T from 'three'\n${draws('{T.REVISION}')}` }), /Could not resolve "three"/)
  })
})

// ---------------------------------------------------------------------------
// (c) what it draws
// ---------------------------------------------------------------------------

/** RGB of the centre pixel of every frame of a picture or a film. */
function centres(file) {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-i', file, '-vf', 'crop=2:2:iw/2:ih/2,scale=1:1:flags=area,format=rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
  assert.equal(r.status, 0, `ffmpeg: ${r.stderr}`)
  return Array.from({ length: r.stdout.length / 3 }, (_, i) => [...r.stdout.subarray(i * 3, i * 3 + 3)])
}

/** RGB of the centre pixel of a sample of the first file. */
async function centre(texts, { frame = 0, ...opts } = {}) {
  const [componentPath] = files(texts), out = join(dir, `s${++n}.png`)
  const res = await sampleOverlay({ componentPath, props: {}, frame, fps: 30, width: 200, height: 200, outPath: out, ...opts })
  assert.deepEqual(res.warnings ?? [], [])
  return centres(out)[0]
}
const paints = (colour) => `export default function O() { return <div style={{ position: 'absolute', inset: 0, background: ${colour} }} /> }\n`

describe('the picture', () => {
  test('a library reached by a name put together is there', { timeout: 120_000 }, async () => {
    // esbuild itself puts 'THR' + 'EE' together
    assert.deepEqual(await centre({ 'o.jsx': paints(`'#' + new window[['THR', 'EE'].join('')].Color(0, 1, 0).getHexString()`) }), [0, 255, 0])
  })

  test('an icon drawn by a helper file is there', { timeout: 120_000 }, async () => {
    assert.deepEqual(await centre({
      'o.jsx': `import { Mark } from './mark.jsx'\nexport default function O() { return <div style={{ position: 'absolute', inset: 0 }}><Mark /></div> }\n`,
      'mark.jsx': `export const Mark = () => <Ph.Square size={200} weight="fill" color="#ff0000" />\n`,
    }), [255, 0, 0])
  })

  test('a chart is there', { timeout: 120_000 }, async () => {
    assert.deepEqual(await centre({
      'o.jsx': `export default function O() { return <BarChart width={200} height={200} data={[{ v: 1 }]} margin={{ top: 0, right: 0, bottom: 0, left: 0 }} barCategoryGap={0}><Bar dataKey="v" fill="#0000ff" isAnimationActive={false} /></BarChart> }\n`,
    }), [0, 0, 255])
  })
})

// ---------------------------------------------------------------------------
// (d) what the search misses
// ---------------------------------------------------------------------------

// A way to the global object that the search does not know. Should it learn this one, find another: what is tested here is
// what happens when it is wrong.
const MISSED = `const root = top\nconst get = (...parts) => root[parts.join('')]\n`
const FILL = `position: 'absolute', inset: 0`
/** Overlays that fill the frame with one colour, each by a library the search misses. */
const MISSES = {
  THREE: [`export default () => <div style={{ ${FILL}, background: '#' + new (get('TH', 'REE').Color)(0, 1, 0).getHexString() }} />`, [0, 255, 0]],
  Ph: [`export default () => { const Icon = get('P', 'h').Square; return <div style={{ ${FILL} }}><Icon size={200} weight="fill" color="#ff0000" /></div> }`, [255, 0, 0]],
  FaIcon: [`export default () => { const Icon = get('Fa', 'Icon'); return <div style={{ ${FILL} }}><Icon icon={get('Fa', 'Solid').faSquare} style={{ color: '#ff00ff', width: 400, height: 400, marginLeft: -100, marginTop: -100 }} /></div> }`, [255, 0, 255]],
  BarChart: [`export default () => { const Chart = get('Ba', 'rChart'), One = get('Ba', 'r'); return <Chart width={200} height={200} data={[{ v: 1 }]} margin={{ top: 0, right: 0, bottom: 0, left: 0 }} barCategoryGap={0}><One dataKey="v" fill="#0000ff" isAnimationActive={false} /></Chart> }`, [0, 0, 255]],
}
/** One that is white until frame 20 and only then asks for three.js. */
const LATE = `${MISSED}export default ({ frame }) => <div style={{ ${FILL}, background: frame < 20 ? '#ffffff' : '#' + new (get('TH', 'REE').Color)(0, 1, 0).getHexString() }} />\n`

/** What `work` returns, and the lines it wrote to stderr that say a picture was taken again. */
async function takenAgain(work) {
  const write = process.stderr.write, lines = []
  process.stderr.write = function (text, ...rest) {
    if (/with every library/.test(text)) lines.push(String(text))
    return write.call(this, text, ...rest)
  }
  try { return { result: await work(), lines } } finally { process.stderr.write = write }
}

/** Renders `frameCount` frames of the overlay as an export does; returns the centre of each frame, and what was reported. */
async function film(text, { frameCount, workers = 1, chunkSize }) {
  const [componentPath] = files({ 'o.jsx': text })
  const b = await bundleComponent({ componentPath, ...PAGE, durationFrames: frameCount })
  try {
    const { result: [seg], lines } = await takenAgain(() => renderAllSegments([{
      id: 'o', componentPath, htmlPath: b.htmlPath, fps: 30, width: 200, height: 200, captureScale: 1, frameCount, startSeconds: 0, endSeconds: frameCount / 30,
      outputPath: join(dirname(componentPath), 'out.mkv'), boundary: b.boundary, needsGoogleFonts: false,
    }], { workers, chunkSize }))
    return { frames: centres(seg.webmPath), lines, left: readdirSync(b.workDir) }
  } finally { cleanupBundle(b.workDir) }
}
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 3)

describe('an overlay that reaches a library the search missed', () => {
  test('is one: the search finds nothing in any of these', async () => {
    for (const text of [...Object.values(MISSES).map(([text]) => MISSED + text), LATE]) assert.deepEqual(await used(text), [], text)
  })

  test('a sample shows it, and says so in the log only', { timeout: 180_000 }, async () => {
    for (const [name, [text, colour]] of Object.entries(MISSES)) {
      const { result, lines } = await takenAgain(() => centre({ 'o.jsx': `${MISSED}${text}\n` }))
      assert.deepEqual(result, colour, name)
      assert.equal(lines.length, 1, `${name}: ${lines}`)
      assert.match(lines[0], new RegExp(`o\\.jsx uses ${name} in a way`))
    }
  })

  test('a sheet shows it in the frame that first asks for it, and keeps that page', { timeout: 120_000 }, async () => {
    const [componentPath] = files({ 'o.jsx': LATE }), session = createSampleSession()
    try {
      const { result, lines } = await takenAgain(async () => {
        const seen = []
        for (const frame of [0, 25, 5, 30]) {
          const outPath = join(dir, `s${++n}.png`)
          await sampleOverlay({ componentPath, props: {}, frame, fps: 30, width: 200, height: 200, durationFrames: 60, outPath, session })
          seen.push(centres(outPath)[0])
        }
        return seen
      })
      assert.deepEqual(result, [[255, 255, 255], [0, 255, 0], [255, 255, 255], [0, 255, 0]])
      assert.equal(lines.length, 1)
    } finally { await session.close() }
  })

  test('a film shows it, whether asked for at once or in a later frame, and every frame once', { timeout: 240_000 }, async () => {
    const at = await film(`${MISSED}${MISSES.THREE[0]}\n`, { frameCount: 20, chunkSize: 5 })
    assert.equal(at.frames.length, 20)
    assert.ok(at.frames.every((c) => near(c, [0, 255, 0])), JSON.stringify(at.frames))
    assert.equal(at.lines.length, 1, 'the three pieces after the first open the page with every library at once')
    assert.ok(at.left.includes('whole.js'))
    const later = await film(LATE, { frameCount: 40 })
    assert.equal(later.frames.length, 40)
    later.frames.forEach((c, f) => assert.ok(near(c, f < 20 ? [255, 255, 255] : [0, 255, 0]), `frame ${f}: ${c}`))
    assert.equal(later.lines.length, 1)
  })

  test('a frame that is captured again is reported once', { timeout: 120_000 }, async () => {
    const [componentPath] = files({ 'o.jsx': LATE }), worker = await launchWorkerBrowser({})
    const b = await bundleComponent({ componentPath, ...PAGE, durationFrames: 30 })
    try {
      let reported = 0
      await renderChunk(worker, {
        id: 'o', componentPath, htmlPath: b.htmlPath, fps: 30, width: 200, height: 200, captureScale: 1, frameStart: 0, frameEnd: 30, totalChunks: 1, chunkIndex: 0,
        outputPath: join(dirname(componentPath), 'out.mkv'), boundary: b.boundary, needsGoogleFonts: false,
      }, { onFrame: () => reported++ })
      assert.equal(reported, 30)
    } finally {
      cleanupBundle(b.workDir)
      await worker.close()
    }
  })

  test('the pieces of one film, on several browsers, share one page with every library', { timeout: 240_000 }, async () => {
    const { frames, lines, left } = await film(`${MISSED}${MISSES.Ph[0]}\n`, { frameCount: 400, workers: 3 })
    assert.equal(frames.length, 400)
    assert.ok(frames.every((c) => near(c, [255, 0, 0])))
    assert.ok(lines.length >= 1 && lines.length <= 3, `${lines.length} pieces were taken again`)
    assert.deepEqual(left.filter((f) => f.startsWith('whole')).sort(), ['whole.html', 'whole.js'])
  })

  test('a slide shows it', { timeout: 120_000 }, async () => {
    const own = join(dir, `o${++n}`)
    mkdirSync(own)
    writeFileSync(join(own, 'o.jsx'), `${MISSED}${MISSES.Ph[0]}\n`)
    writeFileSync(join(own, 'project.json'), JSON.stringify({ version: '0.2', id: 'c', name: 'c', projectType: 'carousel', settings: { aspect: '1:1', resolution: [1080, 1080] }, slides: [{ id: 's', background: { type: 'color', color: '#ffffff' }, elements: [{ id: 'e', type: 'overlay', x: 0, y: 0, w: 200, h: 200, overlay: { template: join(own, 'o.jsx'), props: {} } }] }] }))
    const r = spawnSync(process.execPath, [join(RENDER, 'render-carousel.js'), '--project-json', join(own, 'project.json'), '--out', join(own, 'out')], { encoding: 'utf8', env: { ...process.env, MONTAJ_WORKSPACE_DIR: dir } })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /slide 1 uses Ph in a way its files do not show/)
    const c = spawnSync(FFMPEG, ['-v', 'error', '-i', join(own, 'out', 'slide_01.png'), '-vf', 'crop=2:2:100:100,scale=1:1:flags=area,format=rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
    assert.deepEqual([...c.stdout], [255, 0, 0], r.stderr)
  })

  test('one whose libraries were found is never taken again, and its page has nothing on their names', { timeout: 120_000 }, async () => {
    const { lines, left, frames } = await film(paints(`'#' + new THREE.Color(0, 1, 0).getHexString()`), { frameCount: 3 })
    assert.ok(frames.every((c) => near(c, [0, 255, 0])))
    assert.deepEqual(lines, [])
    assert.ok(!left.some((f) => f.startsWith('whole')), `${left}`)
    const wired = async (text, opts) => (await built({ 'o.jsx': text }, opts)).text.match(/__montajLacks \?\?= name; return value/g)?.length ?? 0
    assert.equal(await wired(draws('plain')), 1)
    assert.equal(await wired(draws(`{String(window['Ph'])}`)), 0, 'a page with every library is as it always was')
  })

  test('the page with every library is built once, beside the first, which stays as it was', { timeout: 120_000 }, async () => {
    const [componentPath] = files({ 'o.jsx': `${MISSED}${MISSES.Ph[0]}\n` })
    const b = await bundleComponent({ componentPath, ...PAGE })
    try {
      const first = readFileSync(join(b.workDir, 'bundle.js'), 'utf8'), html = readFileSync(b.htmlPath, 'utf8')
      const asked = wholePage(b.htmlPath)
      assert.equal(wholePage(b.htmlPath), asked, 'who asks meanwhile waits for the same build')
      const one = await asked
      assert.equal(one, join(b.workDir, 'whole.html'))
      assert.equal(readFileSync(one, 'utf8'), html.replace('bundle.js', 'whole.js'))
      assert.equal(readFileSync(join(b.workDir, 'bundle.js'), 'utf8'), first)
      assert.equal(readFileSync(b.htmlPath, 'utf8'), html)
      assert.ok(statSync(join(b.workDir, 'whole.js')).size > 10 * first.length)
    } finally { cleanupBundle(b.workDir) }
  })

  test('a page with every library that could not be built can be asked for again', { timeout: 60_000 }, async () => {
    const [componentPath] = files({ 'o.jsx': `${MISSED}${MISSES.Ph[0]}\n` }), text = readFileSync(componentPath, 'utf8')
    const b = await bundleComponent({ componentPath, ...PAGE })
    try {
      rmSync(componentPath)
      await assert.rejects(wholePage(b.htmlPath), /Could not resolve/)
      writeFileSync(componentPath, text)
      assert.equal(await wholePage(b.htmlPath), join(b.workDir, 'whole.html'))
    } finally { cleanupBundle(b.workDir) }
  })

  test('a page that has crashed, hangs, or answers something else lacks nothing: its own error is the one reported', async (t) => {
    const says = (evaluate) => lacksLibrary({ evaluate })
    assert.equal(await says(async () => 'THREE'), 'THREE')
    assert.equal(await says(async () => null), null)
    assert.equal(await says(async () => ({ of: 'the overlay' })), null)
    assert.equal(await says(async () => { throw new Error('Target closed') }), null)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const hangs = says(() => new Promise(() => {}))
    t.mock.timers.tick(10_000)
    assert.equal(await hangs, null)
  })

  test('a page that is exported as a file holds what it held before the search: nobody could ask it', { timeout: 120_000 }, async () => {
    const own = join(dir, `o${++n}`)
    mkdirSync(own)
    writeFileSync(join(own, 'o.jsx'), `${MISSED}${MISSES.THREE[0]}\n`)
    writeFileSync(join(own, 'project.json'), JSON.stringify({ version: '0.2', id: 'p', name: 'p', status: 'draft', settings: { resolution: [200, 200], fps: 30 }, tracks: [[], [{ id: 'e', type: 'overlay', src: join(own, 'o.jsx'), start: 0, end: 1, props: {} }]] }))
    const cwd = process.cwd()
    try {
      const { dir: out, pages } = await exportPages({ projectPath: join(own, 'project.json'), outDir: join(own, 'pages') })
      assert.ok(statSync(join(out, pages[0].file)).size > 600_000, 'three.js is in the page')
    } finally { process.chdir(cwd) }
  })
})

// ---------------------------------------------------------------------------
// (e) how long a page is waited for
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const DOT = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
/** What a script can start that goes on after the page has drawn, by names the search does not see. */
const HIDDEN = {
  'a timer': `get('set', 'Timeout')(() => {}, 1200)`,
  'a timer without a delay': `get('set', 'Timeout')(() => {})`,
  'an interval': `get('set', 'Interval')(() => {}, 1200)`,
  'an animation frame': `get('request', 'AnimationFrame')(() => {})`,
  'an idle callback': `get('request', 'IdleCallback')(() => {})`,
  'a task': `get('sche', 'duler')[['post', 'Task'].join('')](() => {}, { delay: 1200 })`,
  'a look at its size': `new (get('ResizeObs', 'erver'))(() => {})`,
  'a look at what is in view': `new (get('IntersectionObs', 'erver'))(() => {})`,
  'a worker': `new (get('Wor', 'ker'))('data:text/javascript,0')`,
  'a promise': `get('create', 'ImageBitmap')(new ImageData(1, 1))['then'](() => {})`,
  'a canvas made a file': `document.createElement('canvas')[['to', 'Blob'].join('')](() => {})`,
  'a video that is not in the page': `document.createElement(['Vid', 'eo'].join(''))`,
  'a video by its full name': `document.createElementNS(document.documentElement.namespaceURI, ['any:vid', 'eo'].join(''))`,
  'a sound': `new (get('Aud', 'io'))()`,
  'a sound that is made': `new (get('Audio', 'Context'))()`,
  'a video being decoded': `new (get('Video', 'Decoder'))({ output() {}, error() {} })`,
  'a sound being decoded': `new (get('Audio', 'Decoder'))({ output() {}, error() {} })`,
  'a video\'s next frame': `Object.assign(document.createElement('p'), { innerHTML: ['<vid', 'eo>'].join('') }).firstChild[['request', 'VideoFrameCallback'].join('')](() => {})`,
  'a shadow tree': `document.createElement('p').attachShadow({ mode: 'open' })`,
}
/** What goes on with no script at all: markup that an overlay is handed as a prop. */
const MARKUP = {
  'a CSS animation that starts late': `<style>@keyframes go { to { opacity: 0 } } p { animation: go 1s 1s }</style><p>x</p>`,
  'a ticker': `<marquee>x</marquee>`,
  'a CSS picture': `<p style="background-image: url(${DOT})">x</p>`,
  'a CSS picture in capitals': `<p style="BACKGROUND: URL(${DOT})">x</p>`,
  'a CSS picture for each kind of screen': `<p style="background-image: image-set('${DOT}' 1x)">x</p>`,
  'a CSS picture in a style element': `<style>@media all { p { background: url("${DOT}") } }</style><p>x</p>`,
  'a CSS picture in a file': `<link rel="stylesheet" href="own.css"><p>x</p>`,
  'a picture behind a table': `<table background="${DOT}"><tr><td>x</td></tr></table>`,
  'a picture that is a button': `<input type="image" src="${DOT}">`,
  'an SVG picture': `<svg><image href="${DOT}"></image></svg>`,
  'a picture in an SVG filter': `<svg><filter id="f"><feImage href="${DOT}"></feImage></filter></svg>`,
  'an SVG animation': `<svg><rect><animate attributeName="x" to="9" dur="9s"></animate></rect></svg>`,
  'an SVG animation that starts late': `<svg><rect><set attributeName="x" to="9" begin="1s"></set></rect></svg>`,
  'a video': `<video></video>`,
  'a sound': `<audio></audio>`,
  'a page of its own': `<iframe srcdoc="x"></iframe>`,
  'a picture that loads when it is seen': `<img loading="lazy" src="${DOT}">`,
  'a GIF': `<img src="data:image/gif;base64,R0lGODlhAQABAIAAAP8AAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==">`,
  'a GIF among the sizes of a picture': `<img src="${DOT}" srcset="data:image/gif;base64,R0lGODlhAQABAIAAAP8AAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw== 1x">`,
  'an SVG file': `<img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E">`,
}
const FROM_PROPS = `export default ({ html }) => <div style={{ ${FILL} }} dangerouslySetInnerHTML={{ __html: html }} />\n`

describe('a page that is opened', () => {
  let browser
  before(async () => { browser = await puppeteer.launch(overlayPageLaunchOptions({ disableWebSecurity: true })) })
  after(async () => { await browser?.close() })

  /** Builds the first file's page and hands `work` a tab for it, as renderer.js makes one. */
  async function withPage(texts, work, props = {}, googleFonts = []) {
    const [componentPath] = files(texts)
    const b = await bundleComponent({ componentPath, ...PAGE, props, googleFonts, projectDir: dirname(componentPath) })
    const page = await browser.newPage()
    try {
      await installPageGuard(page, { boundary: b.boundary, needsGoogleFonts: b.needsGoogleFonts })
      return await work(page, b.htmlPath, dirname(componentPath))
    } finally {
      await page.close()
      cleanupBundle(b.workDir)
    }
  }
  /** Whether the page's files say that it has nothing left to do once it has drawn. */
  async function saysStill(text) {
    const [componentPath] = files({ 'o.jsx': text }), b = await bundleComponent({ componentPath, ...PAGE })
    // A tab that can do nothing: whoever asks it for something gets an error.
    try { return await openPage({}, b.htmlPath, () => {}) } catch { return true } finally { cleanupBundle(b.workDir) }
  }
  /** Whether the page still ticks 450 ms after it has loaded. If not, Chrome has not looked at the clock because of it: it waits as it always did. */
  async function ticks(page, htmlPath) {
    let ticking, times = 0
    const still = await openPage(page, htmlPath, async () => {
      times++
      await page.goto(toFileHref(htmlPath), { waitUntil: 'load' })
      await sleep(450)
      ticking = await page.evaluate(() => typeof window.__montajTicks === 'function')
    })
    assert.equal(times, 1, 'what goes on is noticed while the page opens, not after')
    assert.equal(still, ticking, 'what whoever opened it is told')
    return ticking
  }

  test('is a still one when it is quiet for half a second: it ticks until then, and never again', { timeout: 120_000 }, async () => {
    const runs = []
    for (let i = 0; i < 3; i++) {
      runs.push(await withPage({ 'o.jsx': draws('plain') }, async (page, htmlPath) => {
        await page.evaluateOnNewDocument(() => {
          const every = window.setInterval
          window.setInterval = (f, ms) => every(() => { window.ran = (window.ran ?? 0) + 1; f() }, ms)
          window.own = { setTimeout: window.setTimeout, then: Promise.prototype.then }
        })
        const listening = page.listenerCount('request')
        await openPage(page, htmlPath, () => page.goto(toFileHref(htmlPath), { waitUntil: 'networkidle0' }))
        assert.equal(page.listenerCount('request'), listening, 'nobody listens on after it is open')
        const now = () => page.evaluate(() => ({
          ran: window.ran, left: '__montajTicks' in window, own: setTimeout === window.own.setTimeout && Promise.prototype.then === window.own.then,
          ms: performance.now() - performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd,
        }))
        const opened = await now()
        await sleep(350)
        return { ...opened, later: (await now()).ran }
      }))
    }
    for (const { ran, later, left, own, ms } of runs) {
      assert.ok(ran >= 4, `${ran} ticks`)
      assert.equal(later, ran, 'nothing ticks while its frames are drawn')
      assert.equal(left, false)
      assert.equal(own, true, 'the browser\'s own functions are back')
      assert.ok(ms >= 450, `opened ${ms} ms after the document: before the half second was over`)
    }
    assert.ok(runs.some(({ ms }) => ms < 1500), `opened ${runs.map(({ ms }) => Math.round(ms))} ms after the document`)
  })

  test('is waited for as it always was when its files say it goes on, draws by a clock, or uses 3D or a chart: the caller\'s own goto and nothing besides', { timeout: 120_000 }, async () => {
    for (const text of [draws('plain'), draws('<Ph.Heart />'), draws(`{new Date('2026-01-02').getUTCDate()}`), `// Date, and performance\n${draws('plain')}`, `document.fonts.ready.then(() => {})\n${draws('plain')}`]) assert.equal(await saysStill(text), true, text)
    for (const text of [`setTimeout(() => {}, 1200)\n${draws('plain')}`, draws('{performance.now()}'), draws('{Date.now()}'), draws('{new Date().getDate()}'), `const { now } = Date\n${draws('{now()}')}`, draws(`{document.timeline.currentTime}`), draws(`<p ref={(el) => el?.scrollIntoView({ behavior: 'smooth' })} />`), draws('{THREE.REVISION}'), draws('<PieChart />'), draws(`{String(window['Ph'])}`)]) assert.equal(await saysStill(text), false, text)
  })

  test('is waited for as it always was when it has a video or a sound, in the page or not', { timeout: 120_000 }, async () => {
    // Drawn on a canvas once it is there. Nothing in the page shows that it is still seeking, and Chrome counts no request for it.
    const onCanvas = `export default function O({ frame, src }) {
  const ref = React.useRef(null)
  const film = React.useMemo(() => { const v = document.createElement('video'); v.muted = true; v.src = src; v.currentTime = 39; return v }, [src])
  React.useLayoutEffect(() => { if (film.readyState >= 2 && !film.seeking) ref.current.getContext('2d').drawImage(film, 0, 0, 200, 200) }, [frame])
  return <canvas ref={ref} width={200} height={200} />
}\n`
    for (const text of [onCanvas, draws('<video src="a.mp4" />'), draws(`<p dangerouslySetInnerHTML={{ __html: '<video src="a.mp4"></video>' }} />`), draws('<audio src="a.mp3" />'), `const a = new Audio('a.mp3')\n${draws('{a.duration}')}`,
      `const a = new (window.AudioContext || window.webkitAudioContext)()\n${draws('{a.currentTime}')}`, `new VideoDecoder({ output() {}, error() {} })\n${draws('plain')}`]) assert.equal(await saysStill(text), false, text)
    for (const text of [draws('A video about audio'), `const video = 'a.mp4'\n${draws('{video}')}`, draws('<Ph.VideoCamera />')]) assert.equal(await saysStill(text), true, text)
  })

  test('is waited for as it always was when it is the page with every library, in the same tab too', { timeout: 60_000 }, async () => {
    await withPage({ 'o.jsx': `${MISSED}${MISSES.Ph[0]}\n` }, async (page, htmlPath) => {
      assert.equal(await ticks(page, htmlPath), true)
      assert.equal(await ticks(page, await wholePage(htmlPath)), false)
      assert.equal(await ticks(page, htmlPath), false, 'the search was wrong about this overlay once')
    })
  })

  test('is waited for as it always was when it starts something that goes on, by whatever name', { timeout: 120_000 }, async () => {
    for (const [name, code] of Object.entries(HIDDEN)) {
      const text = `${MISSED}export default () => { React.useEffect(() => { ${code} }, []); return null }\n`
      assert.equal(await saysStill(text), true, `${name}: the search sees this one, so it is not what is tested here`)
      assert.equal(await withPage({ 'o.jsx': text }, ticks), false, name)
    }
  })

  test('is waited for as it always was when it moves by itself or shows a picture that nothing else waits for, wherever that came from', { timeout: 120_000 }, async () => {
    for (const [name, html] of Object.entries(MARKUP)) {
      const [css] = files({ 'own.css': `p { background: url("${DOT}") }` })
      assert.equal(await withPage({ 'o.jsx': FROM_PROPS }, ticks, { html: html.replace('own.css', toFileHref(css)) }), false, name)
    }
  })

  test('is opened again, as it always was, when it moves by itself and no tick got to see it', { timeout: 60_000 }, async () => {
    const opened = (html) => withPage({ 'o.jsx': FROM_PROPS }, async (page, htmlPath) => {
      let times = 0
      await page.evaluateOnNewDocument(() => { window.setInterval = () => 0 })
      const still = await openPage(page, htmlPath, async () => {
        times++
        await page.goto(toFileHref(htmlPath), { waitUntil: 'load' })
        await page.waitForSelector('p')
      })
      assert.equal(await page.evaluate(() => '__montajTicks' in window), false)
      return { times, still }
    }, { html })
    assert.deepEqual(await opened('<p>x</p>'), { times: 1, still: true })
    assert.deepEqual(await opened(MARKUP['a CSS animation that starts late']), { times: 2, still: false })
  })

  test('is opened again, as it always was, when it loads a video or a sound that no tick can see', { timeout: 60_000 }, async () => {
    // Out of a text it is handed, into an element that is nowhere in the page.
    const outside = `export default ({ html }) => { React.useMemo(() => { document.createElement('p').innerHTML = html }, [html]); return <p>x</p> }\n`
    const [file] = files({ 'a.wav': '' }), sound = `<audio src="${toFileHref(file)}"></audio>`
    assert.equal(await saysStill(outside), true, 'the search sees this one, so it is not what is tested here')
    for (const [text, html, expected] of [
      [outside, '<p>x</p>', { times: 1, still: true }],
      [outside, sound, { times: 2, still: false }],
      [outside, `<video><source src="${toFileHref(file)}"></video>`, { times: 2, still: false }],
      [FROM_PROPS, sound, { times: 1, still: false }], // in the page a tick sees it, in time
    ]) {
      assert.deepEqual(await withPage({ 'o.jsx': text }, async (page, htmlPath) => {
        let times = 0
        const still = await openPage(page, htmlPath, async () => { times++; await page.goto(toFileHref(htmlPath), { waitUntil: 'networkidle0' }) })
        return { times, still }
      }, { html }), expected, html)
    }
  })

  test('is a still one with pictures, a gradient, a font of its own, and something to do once its fonts are ready', { timeout: 60_000 }, async () => {
    for (const html of [
      `<img src="${DOT}">`,
      `<svg><defs><linearGradient id="g"></linearGradient></defs><rect style="fill: url(#g)" width="9" height="9"></rect></svg>`,
      `<style>@font-face { font-family: X; src: url(data:font/woff2;base64,AAAA) }</style><p style="font-family: X">x</p>`,
    ]) assert.equal(await withPage({ 'o.jsx': FROM_PROPS }, ticks, { html }), true, html)
    assert.equal(await withPage({ 'o.jsx': draws('<svg><path d="M0 0h9" /></svg>') }, ticks), true)
    assert.equal(await withPage({ 'o.jsx': `export default () => { React.useEffect(() => { document.fonts.ready.then(() => {}) }, []); return null }\n` }, ticks), true)
  })

  test('keeps a function that its overlay has put in the place of the browser\'s', { timeout: 60_000 }, async () => {
    await withPage({ 'o.jsx': `window.requestAnimationFrame = () => 'its own'\n${draws('plain')}` }, async (page, htmlPath) => {
      assert.equal(await ticks(page, htmlPath), true)
      assert.equal(await page.evaluate(() => requestAnimationFrame(() => {})), 'its own')
    })
  })

  test('is a still one, with no error on it, in a browser that lacks what would be watched', { timeout: 60_000 }, async () => {
    await withPage({ 'o.jsx': draws('plain') }, async (page, htmlPath) => {
      const errors = []
      page.on('pageerror', (err) => errors.push(err.message))
      await page.evaluateOnNewDocument(() => { delete window.Worker; delete window.Scheduler })
      assert.equal(await ticks(page, htmlPath), true)
      assert.deepEqual(errors, [])
    })
  })

  test('is open once its web font is there, however late that comes', { timeout: 60_000 }, async (t) => {
    // Stands in for the two servers that a web font comes from: the stylesheet, and then the file it names, 0.7 s each.
    const go = HTTPRequest.prototype.continue, font = readFileSync(join(RENDER, 'test', 'fixtures', 'fonts', 'bebas-neue-400-latin.woff2'))
    t.mock.method(HTTPRequest.prototype, 'continue', async function (...args) {
      const [, server] = /^https:\/\/fonts\.(googleapis|gstatic)\.com\//.exec(this.url()) ?? []
      if (!server) return go.apply(this, args)
      await sleep(700)
      const answer = server === 'googleapis' ? { contentType: 'text/css', body: '@font-face { font-family: Late; src: url(https://fonts.gstatic.com/late.woff2) }' } : { contentType: 'font/woff2', body: font }
      return this.respond({ status: 200, headers: { 'access-control-allow-origin': '*' }, ...answer })
    })
    await withPage({ 'o.jsx': draws(`<p style={{ fontFamily: 'Late' }}>x</p>`) }, async (page, htmlPath) => {
      assert.equal(await openPage(page, htmlPath, () => page.goto(toFileHref(htmlPath), { waitUntil: 'networkidle0' })), true)
      assert.deepEqual(await page.evaluate(() => [...document.fonts].map((face) => face.status)), ['loaded'])
    }, {}, ['Late:wght@400'])
  })

  test('says why when it never gets quiet, as it always did', { timeout: 60_000 }, async (t) => {
    // Never answered, as image-load-wait.integration.test.mjs holds a picture back.
    const go = HTTPRequest.prototype.continue, [never] = files({ 'never.png': '' })
    t.mock.method(HTTPRequest.prototype, 'continue', function (...args) { return this.url().endsWith('/never.png') ? new Promise(() => {}) : go.apply(this, args) })
    await withPage({ 'o.jsx': FROM_PROPS }, async (page, htmlPath) => {
      const goto = () => page.goto(toFileHref(htmlPath), { waitUntil: 'networkidle0', timeout: 1500 })
      await assert.rejects(openPage(page, htmlPath, goto), { name: 'TimeoutError', message: 'Navigation timeout of 1500 ms exceeded' })
    }, { html: `<img src="${toFileHref(never)}">` })
  })

  /** Draws the overlay on a slide, with a picture over all of it if `src` is one; returns the colour of the slide's centre. */
  function slide(text, src) {
    const [overlay, project] = files({ 'o.jsx': text, 'project.json': '' }), own = dirname(overlay)
    const at = { x: 0, y: 0, w: 1080, h: 1080 }
    writeFileSync(project, JSON.stringify({ version: '0.2', id: 'c', name: 'c', projectType: 'carousel', settings: { aspect: '1:1', resolution: [1080, 1080] }, slides: [{ id: 's', background: { type: 'color', color: '#ffffff' }, elements: [...(src ? [{ id: 'p', type: 'image', src, ...at }] : []), { id: 'e', type: 'overlay', ...at, overlay: { template: overlay, props: {} } }] }] }))
    const r = spawnSync(process.execPath, [join(RENDER, 'render-carousel.js'), '--project-json', project, '--out', join(own, 'out')], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, MONTAJ_WORKSPACE_DIR: dir } })
    assert.equal(r.status, 0, r.stderr)
    return centres(join(own, 'out', 'slide_01.png'))[0]
  }

  test('is opened this way by an export, a slide and a sample', { timeout: 120_000 }, async () => {
    const text = `const ticked = typeof window.__montajTicks === 'function'\n${paints(`ticked ? '#00ff00' : '#ff0000'`)}`
    assert.deepEqual(await centre({ 'o.jsx': text }), [0, 255, 0])
    assert.deepEqual(slide(text), [0, 255, 0])
    const { frames } = await film(text, { frameCount: 2 })
    assert.ok(frames.every((c) => near(c, [0, 255, 0])), JSON.stringify(frames))
  })

  test('has its pictures decoded before a slide is taken of it', { timeout: 60_000 }, async () => {
    const [picture] = files({ 'p.png': '' })
    const made = spawnSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-frames:v', '1', picture], { encoding: 'utf8' })
    assert.equal(made.status, 0, made.stderr)
    // Green once its page has been given two animation frames after a picture was decoded: then what was decoded is on the screen.
    const text = `const decode = HTMLImageElement.prototype.decode, frame = window.requestAnimationFrame, seen = []
let decoded = false, frames = 0
HTMLImageElement.prototype.decode = function () { const done = decode.call(this); done['then'](() => { decoded = true }); return done }
window.requestAnimationFrame = (f) => frame((t) => { if (decoded && ++frames === 2) for (const el of seen) el.style.background = '#00ff00'; f(t) })
export default () => <div ref={(el) => { if (el) seen.push(el) }} style={{ ${FILL}, background: '#0000ff' }} />\n`
    assert.deepEqual(slide(text, picture), [0, 255, 0])
  })

  test('is taken for a slide even if its overlay has stopped the animation frames', { timeout: 90_000 }, () => {
    assert.deepEqual(slide(`window.requestAnimationFrame = () => 0\n${paints(`'#00ff00'`)}`), [0, 255, 0])
  })

  test('is not waited for 2 s beside others in a sheet either, unless it goes on', { timeout: 120_000 }, async () => {
    // Says how long ago its page had loaded, by a clock the search does not see.
    const age = (more = '') => `${MISSED}export default () => { ${more}; const clock = get('perfor', 'mance'); return <p>{Math.round(clock.now() - clock.getEntriesByType('navigation')[0].loadEventEnd)}</p> }\n`
    const session = createSampleSession(), [still, goesOn] = files({ 'still.jsx': age(), 'goes-on.jsx': age(HIDDEN['a timer']) })
    const draw = (componentPath, measure) => sampleOverlay({ componentPath, props: { call: ++n }, frame: 1, fps: 30, width: 200, height: 200, durationFrames: 30, outPath: join(dir, `s${n}.png`), measure, session })
    const drawn = async (componentPath) => Number((await draw(componentPath, true)).measurements.texts[0].text)
    try {
      await draw(still, false) // its page stays open, so every other one is beside it
      const ages = [await drawn(still), await drawn(still), await drawn(still)]
      assert.ok(ages.some((ms) => ms < 1500), `drawn ${ages} ms after they had loaded`)
      assert.ok(ages.every((ms) => ms >= 400), `drawn ${ages} ms after they had loaded: before the half second was over`)
      const late = await drawn(goesOn)
      assert.ok(late >= 2000, `drawn ${late} ms after it had loaded`)
    } finally { await session.close() }
  })
})
