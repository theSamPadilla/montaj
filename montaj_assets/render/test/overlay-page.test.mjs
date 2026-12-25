// render/test/overlay-page.test.mjs
//
// overlay-page.js: a page holds only the libraries its overlay uses, and one with nothing left to do opens without
// Chrome's 2 s. What must never happen is an overlay that drew before and does not now, so most of this is about the
// pages that stay as they were, with every library and the whole wait:
//
//   (a) the search: every name an overlay is handed belongs to a library or to every page, every library is found by
//       each of its names, and every way to reach one without naming it, or to go on by itself, asks for them all;
//   (b) the page that is built: what it weighs, what it reports as its inputs, how it fails;
//   (c) what it draws, in a real browser;
//   (d) how long its opening waits, and for what.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import puppeteer, { HTTPRequest } from 'puppeteer'
import { bundleComponent, cleanupBundle } from '../bundle.js'
import { FFMPEG } from '../ffmpeg-bin.js'
import { fromFileHref, toFileHref } from '../file-url.js'
import { LIBRARIES, librariesUsed, openPage } from '../overlay-page.js'
import { installPageGuard, overlayPageLaunchOptions } from '../page-guard.js'
import { renderAllSegments } from '../renderer.js'
import { sampleOverlay } from '../sample-frame.js'

const RENDER = join(dirname(fileURLToPath(import.meta.url)), '..')
const EVERY = Object.keys(LIBRARIES)

let dir, n = 0
before(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'montaj-overlay-page-')))
  // The overlays below import their neighbours, which the read boundary allows inside the workspace only.
  process.env.MONTAJ_WORKSPACE_DIR = dir
})
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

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
      `const once = 1, one = { on: true, only: 2, icon: 3 }, off = x.once === null, said = 'and then it was on'`,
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
      `new Worker(url).onmessage = f`, `const w = new SharedWorker(url)`, `const o = new ResizeObserver(f)`,
      `const x = <img onLoad={f} />`, `const x = <img onLoad={onLoad} />`, `h('img', { 'onLoad': f })`, `img.onload = f`, `el.addEventListener('ended', f)`, `canvas.toBlob(f)`, `document.fonts.load('9px X').then(f)`,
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

/** RGB of the centre pixel of a sample of the first file. */
async function centre(texts) {
  const [componentPath] = files(texts), out = join(dir, `s${++n}.png`)
  const res = await sampleOverlay({ componentPath, props: {}, frame: 0, fps: 30, width: 200, height: 200, outPath: out })
  assert.deepEqual(res.warnings ?? [], [])
  const r = spawnSync(FFMPEG, ['-v', 'error', '-i', out, '-vf', 'crop=1:1:100:100', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer' })
  assert.equal(r.status, 0, `ffmpeg: ${r.stderr}`)
  return [...r.stdout.subarray(0, 3)]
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
// (d) how long its opening waits
// ---------------------------------------------------------------------------

const DOT = 'data:image/gif;base64,R0lGODlhAQABAIAAAP8AAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw=='

describe('a still page', () => {
  test('holds React, icons at most, and no doubt, and says so in its folder', { timeout: 120_000 }, async () => {
    const still = async (text) => (await built({ 'o.jsx': text })).left.includes('still')
    assert.equal(await still(draws('plain')), true)
    assert.equal(await still(draws('<Ph.Heart />')), true)
    assert.equal(await still(draws('{THREE.REVISION}')), false)
    assert.equal(await still(draws('<PieChart />')), false)
    assert.equal(await still(draws(`{String(window['Ph'])}`)), false)
    assert.equal(await still(`setTimeout(() => {}, 1200)\n${draws('late')}`), false)
  })
})

describe('the opening', () => {
  let browser
  before(async () => { browser = await puppeteer.launch(overlayPageLaunchOptions({ disableWebSecurity: true })) })
  after(async () => { await browser?.close() })

  /** Opens an overlay's page as renderer.js does. `ticks` counts what its intervals have run, `ms` is the time since the document was there. */
  async function open(text, props = {}) {
    const [componentPath] = files({ 'o.jsx': text })
    const b = await bundleComponent({ componentPath, ...PAGE, props })
    const page = await browser.newPage()
    try {
      await page.evaluateOnNewDocument(() => {
        window.__ticks = 0
        const every = window.setInterval
        window.setInterval = (f, ms) => every(() => { window.__ticks += 1; f() }, ms)
      })
      await installPageGuard(page, { boundary: b.boundary })
      await openPage(page, b.htmlPath, () => page.goto(toFileHref(b.htmlPath), { waitUntil: 'networkidle0' }))
      const now = () => page.evaluate(() => ({ ticks: window.__ticks, left: '__montajOpened' in window, ms: performance.now() - performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd, text: document.body.innerText.trim() }))
      const opened = await now()
      await new Promise((r) => setTimeout(r, 350))
      return { ...opened, later: await now() }
    } finally {
      await page.close()
      cleanupBundle(b.workDir)
    }
  }

  test('of a still page is over after half a second, and nothing ticks from then on', { timeout: 120_000 }, async () => {
    const runs = []
    for (let i = 0; i < 3; i++) runs.push(await open(draws('plain')))
    for (const r of runs) {
      assert.ok(r.ticks >= 4, `${r.ticks} ticks`)
      assert.equal(r.later.ticks, r.ticks)
      assert.equal(r.left, false)
    }
    assert.ok(Math.min(...runs.map((r) => r.ms)) < 1700, `${runs.map((r) => Math.round(r.ms))} ms`)
  })

  test('of any other page is the caller\'s own and nothing else', { timeout: 120_000 }, async () => {
    for (const text of [`setTimeout(() => {}, 1200)\n${draws('late')}`, draws('{THREE.REVISION}'), draws('<PieChart />')]) {
      const [componentPath] = files({ 'o.jsx': text }), did = []
      const b = await bundleComponent({ componentPath, ...PAGE })
      try {
        await openPage({ evaluateOnNewDocument: () => did.push('a script'), evaluate: () => did.push('a call') }, b.htmlPath, () => did.push('goto'))
      } finally { cleanupBundle(b.workDir) }
      assert.deepEqual(did, ['goto'], text)
    }
  })

  test('has its tick stopped by what moves by itself, and by a CSS or SVG picture, wherever it came from', { timeout: 180_000 }, async () => {
    const HTML = `export default function O({ html }) { return <div style={{ position: 'absolute', inset: 0 }} dangerouslySetInnerHTML={{ __html: html }} /> }\n`
    for (const html of [
      `<style>@keyframes go { to { opacity: 0 } } p { animation: go 9s }</style><p>x</p>`,
      `<p style="background-image: url(${DOT})">x</p>`, `<style>p { background: url('${DOT}') }</style><p>x</p>`,
      `<svg><image href="${DOT}"></image></svg>`, `<svg><filter id="f"><feImage href="${DOT}"></feImage></filter></svg>`, `<svg><rect><animate attributeName="x" to="9" dur="9s"></animate></rect></svg>`,
      `<video></video>`, `<iframe srcdoc="x"></iframe>`, `<img src="${DOT}">`,
    ]) {
      const r = await open(HTML, { html })
      assert.ok(r.ticks <= 3, `${r.ticks} ticks with ${html}`)
    }
    for (const html of [
      `<svg><defs><linearGradient id="g"></linearGradient></defs><rect style="fill: url(#g)" width="9" height="9"></rect></svg>`,
      `<style>@font-face { font-family: X; src: url(data:font/woff2;base64,AAAA) }</style><p style="font-family: X">x</p>`,
    ]) {
      const r = await open(HTML, { html })
      assert.ok(r.ticks >= 4, `${r.ticks} ticks with ${html}`)
    }
  })

  test('waits for a CSS picture that is slow to come, through the renderer', { timeout: 120_000 }, async () => {
    const [componentPath] = files({ 'o.jsx': `export default ({ picture }) => <div style={{ position: 'absolute', inset: 0, backgroundImage: 'url("' + picture + '")', backgroundSize: 'cover' }} />\n` })
    const picture = join(dirname(componentPath), 'slow.png')
    const made = spawnSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x2266cc:s=64x64', '-frames:v', '1', picture], { encoding: 'utf8' })
    assert.equal(made.status, 0, made.stderr)
    // Held back before Chrome loads it, as image-load-wait.integration.test.mjs holds an <img>.
    const go = HTTPRequest.prototype.continue
    HTTPRequest.prototype.continue = async function (...args) {
      const url = this.url()
      if (url.startsWith('file:') && fromFileHref(url) === picture) await new Promise((r) => setTimeout(r, 1500))
      return go.apply(this, args)
    }
    let b
    try {
      b = await bundleComponent({ componentPath, ...PAGE, props: { picture }, projectDir: dirname(componentPath) })
      const [film] = await renderAllSegments([{ id: 'slow', htmlPath: b.htmlPath, fps: 30, width: 200, height: 200, captureScale: 1, frameCount: 1, startSeconds: 0, endSeconds: 1 / 30, outputPath: join(dirname(componentPath), 'out.mkv'), boundary: b.boundary, needsGoogleFonts: false }], { workers: 1 })
      const r = spawnSync(FFMPEG, ['-v', 'error', '-i', film.webmPath, '-vf', 'crop=2:2:100:100,scale=1:1:flags=area,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
      assert.equal(r.status, 0, `ffmpeg: ${r.stderr}`)
      assert.ok([0x22, 0x66, 0xcc].every((v, i) => Math.abs(v - r.stdout[i]) <= 8), `the first frame shows ${[...r.stdout]}`)
    } finally {
      HTTPRequest.prototype.continue = go
      if (b) cleanupBundle(b.workDir)
    }
  })

  test('of a slide is the same, and its pictures are decoded before it is taken', () => {
    const source = (f) => readFileSync(join(RENDER, f), 'utf8')
    for (const f of ['renderer.js', 'render-carousel.js']) {
      assert.match(source(f), /await openPage\(page, htmlPath, \(\) => page\.goto\(toFileHref\(htmlPath\), \{ waitUntil: 'networkidle0'/, f)
    }
    assert.equal(source('render-carousel.js').match(/await imagesLoaded\(\)\n(?:\s*\/\/.*\n)*\s*await guard\.settleImages\(\)/g)?.length, source('render-carousel.js').match(/await imagesLoaded\(\)/g).length)
  })
})
