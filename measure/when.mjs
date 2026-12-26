// usage: MORE_ARGS=<flag> node when.mjs <checkout>
// What a page puts on the screen is as large as the page's view. When does the view of a page change its size: when the page comes to the front, when a
// picture of it is taken, when another browser takes one, or by itself? After each step the page is looked at for a while through a second connection:
// that takes what is on the screen as it is and changes nothing.
import { totalmem } from 'node:os'
import * as L from './lib.mjs'
const [checkout] = process.argv.slice(2)
const { say } = L, sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const E = await L.engine(checkout)
const SHOT = { type: 'png', omitBackground: true, optimizeForSpeed: true }
const what = `${process.platform} ${process.arch} | ${process.env.MORE_ARGS ?? ''}`
say(`RESULT when | ${what} | ${(totalmem() / 2 ** 30).toFixed(0)} GB`)

const HTML = '<style>html,body{margin:0;background:transparent}div{position:fixed;left:40px;font:80px sans-serif;color:#fff}</style>' + Array.from({ length: 12 }, (_, i) => `<div style="top:${i * 160}px">row ${i}</div>`).join('')
async function open(worker) {
  const page = await worker.browser.newPage()
  await page.setViewport({ width: 1080, height: 1920, deviceScaleFactor: 2 })
  await page.setContent(HTML)
  const eye = await page.createCDPSession()
  const now = async () => {
    const b = Buffer.from((await eye.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true })).data, 'base64')
    return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`
  }
  const watch = async (ms) => {
    const start = performance.now(), seen = []
    do { const size = await now(); if (seen.at(-1)?.size !== size) seen.push({ size, at: Math.round(performance.now() - start) }) } while (performance.now() - start < ms)
    return seen.map((e) => `${e.size} (${e.at} ms)`).join(', then ')
  }
  return { page, now, watch }
}
const again = (page) => page.setViewport(page.viewport())
const change = (page, n) => page.evaluate((n) => { for (const d of document.querySelectorAll('div')) d.textContent = `row ${n}` }, n)

const one = await E.launchWorkerBrowser({ gpuCompositing: false }), two = await E.launchWorkerBrowser({ gpuCompositing: false })
for (const [round, worker] of [['the first page of a browser', one], ['a second page of the same browser', one], ['a page of another browser', two]]) {
  const { page, watch } = await open(worker)
  const step = async (name, act, ms = 500) => {
    const start = performance.now()
    await act()
    say(`RESULT when | ${what} | ${round} | ${name} (${Math.round(performance.now() - start)} ms) | ${await watch(ms)}`)
  }
  await step('opened and given its size', async () => {}, 1000)
  await step('brought to the front', () => page.bringToFront(), 1500)
  await step('given its size again', () => again(page))
  await step('brought to the front again', () => page.bringToFront(), 1500)
  await step('given its size again', () => again(page))
  await step('a picture taken', () => page.screenshot(SHOT))
  await step('given its size again', () => again(page))
  await step('a second picture taken', () => page.screenshot(SHOT))
  await step('given its size again, and left alone for three seconds', async () => { await again(page); await sleep(3000) })
  await step('given its size again, changed', async () => { await again(page); await change(page, 7) })
  await step('given its size again, a picture without bringing it to the front', async () => {
    await again(page)
    await page._client().send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, captureBeyondViewport: false })
  })
  await step('one more picture without bringing it to the front', () => page._client().send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, captureBeyondViewport: false }))
  const other = await open(worker === one ? two : one)
  await step('given its size again, while another browser opens a page and takes three pictures', async () => {
    await again(page)
    for (let i = 0; i < 3; i++) { await other.page.bringToFront(); await other.page.screenshot(SHOT) }
  }, 1500)
  await other.page.close()
  await step('given its size again, while the other browser closes its page', async () => { await again(page) }, 1000)
  if (round.startsWith('a page')) await page.close()
}
await one.close()
await two.close()
process.exit(0)
