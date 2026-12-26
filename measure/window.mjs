// usage: node window.mjs <checkout> <port of the server> <project> <picture to write> <the project's folder>
// The project in the engine's own window: the preview's picture of 1080x1920, and which font files drew the text.
import { existsSync, readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { extname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [tree, port, project, out, folder] = process.argv.slice(2)
const dist = join(tree, 'montaj_assets', 'ui', 'dist')
const kinds = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.json': 'application/json' }
const web = http.createServer((q, s) => {
  if (q.url.startsWith('/api')) {
    // The engine's own window asks for a project's file by the path in its timeline; a program's window makes it whole first.
    const at = new URL(q.url, 'http://x')
    const named = at.pathname === '/api/files' ? at.searchParams.get('path') : null
    if (named && !isAbsolute(named)) at.searchParams.set('path', join(folder, named))
    const p = http.request({ port, host: '127.0.0.1', path: at.pathname + at.search, method: q.method, headers: { ...q.headers, host: `127.0.0.1:${port}` } }, (r) => { s.writeHead(r.statusCode, r.headers); r.pipe(s) })
    p.on('error', () => s.destroy()); s.on('close', () => p.destroy())
    return void q.pipe(p)
  }
  const f = join(dist, decodeURIComponent(q.url.split('?')[0]))
  const file = existsSync(f) && statSync(f).isFile() ? f : join(dist, 'index.html')
  s.writeHead(200, { 'content-type': kinds[extname(file)] ?? 'application/octet-stream' }); s.end(readFileSync(file))
})
await new Promise((r) => web.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${web.address().port}/projects/${project}`
const require = createRequire(pathToFileURL(join(tree, 'montaj_assets', 'render', 'package.json')))
const puppeteer = require('puppeteer')
const browser = await puppeteer.launch({ headless: 'shell', args: ['--no-sandbox'], defaultViewport: { width: 1600, height: 1100, deviceScaleFactor: 2 } })
let code = 1
try {
  const page = await browser.newPage()
  page.on('pageerror', (e) => console.log('page error:', e.message.slice(0, 300)))
  page.on('response', (r) => { if (r.status() >= 400) console.log('answered', r.status(), decodeURIComponent(r.url()).slice(0, 200)) })
  page.on('console', (m) => { if (['error', 'warning', 'warn'].includes(m.type())) console.log('console:', m.text().slice(0, 300)) })
  page.on('requestfailed', (r) => console.log('request failed:', r.url().slice(0, 160), r.failure()?.errorText))
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  const found = await page.waitForFunction(() => [...document.querySelectorAll('h1')].some((h) => h.textContent.includes('Big news')), { timeout: 120_000 }).catch((e) => e)
  if (found instanceof Error) {
    await page.screenshot({ path: out.replace('.png', '-whole.png') })
    console.log('no text in the preview:', (await page.evaluate(() => document.body.innerText)).slice(0, 700))
  } else {
    await page.evaluate(() => document.fonts.ready)
    await new Promise((r) => setTimeout(r, 4000))
    const box = await page.evaluate(() => {
      const h = [...document.querySelectorAll('h1')].find((x) => x.textContent.includes('Big news'))
      const r = h.getBoundingClientRect(), s = r.width / 900
      return { x: r.left - 90 * s, y: r.top - 640 * s, width: 1080 * s, height: 1920 * s, s }
    })
    const cdp = await page.createCDPSession()
    await cdp.send('DOM.enable'); await cdp.send('CSS.enable')
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 })
    const fonts = {}
    for (const sel of ['h1', 'p']) {
      const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: sel })
      for (const nodeId of nodeIds) {
        const { fonts: f } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId })
        const text = await cdp.send('DOM.getOuterHTML', { nodeId })
        if (/Big news|out this week/.test(text.outerHTML) && f.length) fonts[/Big news/.test(text.outerHTML) ? 'Big news today' : 'out this week'] = f.map((x) => `${x.familyName}${x.isCustomFont ? '' : ' (of the system)'}`)
      }
    }
    await page.screenshot({ path: out.replace('.png', '-whole.png') })
    await page.screenshot({ path: out, clip: { x: box.x, y: box.y, width: box.width, height: box.height } })
    console.log(JSON.stringify(fonts))
    code = 0
  }
} finally { await browser.close() }
process.exit(code)
