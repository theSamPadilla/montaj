// A browser whose start fails (puppeteer.js): it is ended at once, and the process that started it goes on, to its end.
// Each case runs in a process of its own, because what went wrong on Windows ended the whole process some 16 s later. Such a process
// gets to its end only when every browser it started is gone.
// The limits are long, and the browsers are closed without the engine's limit of 15 s, for a very busy PC: there Chrome takes half a
// minute to start and Windows a minute to end it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const RENDER = join(dirname(fileURLToPath(import.meta.url)), '..')

// What every case starts with: `browsers`, each browser started so far with its profile folder (`profile`) and whether it had ended when
// that was to be deleted (`endedFirst`); `gone(browser, ms)`; and `undeletable(folder)`, which keeps a folder from being deleted: a
// program that stands in it, or a folder nobody may read.
const SETUP = `
  import childProcess from 'node:child_process'
  import fs, { chmodSync, existsSync, mkdirSync } from 'node:fs'
  import { join } from 'node:path'
  import puppeteer from 'puppeteer'
  import { launchWorkerBrowser, relaunchWorker } from './renderer.js'
  import { overlayPageLaunchOptions } from './page-guard.js'

  const browsers = [], standing = []
  let onStart = () => {}
  const { spawn } = childProcess
  childProcess.spawn = (...call) => {
    const process = spawn(...call)
    const profile = process.spawnargs.find((a) => a.startsWith('--user-data-dir='))?.slice(16)
    if (profile) { browsers.push({ process, profile }); onStart(profile) }
    return process
  }
  const ended = ({ process }) => process.exitCode !== null || process.signalCode !== null
  const gone = async (browser, ms) => {
    for (const end = Date.now() + ms; Date.now() < end && !ended(browser);) await new Promise((r) => setTimeout(r, 20))
    return ended(browser)
  }
  const { rm } = fs.promises
  fs.promises.rm = (folder, how) => {
    const browser = browsers.find((b) => b.profile === folder)
    if (browser) browser.endedFirst = ended(browser)
    return rm(folder, how)
  }
  const undeletable = (folder) => {
    if (process.platform === 'win32') { const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: folder, stdio: 'ignore' }); p.unref(); standing.push(p); return }
    mkdirSync(join(folder, 'shut', 'in'), { recursive: true })
    chmodSync(join(folder, 'shut'), 0)
  }
  // The start number \`k\` gets one millisecond: no browser answers in that.
  const { launch } = puppeteer
  let starts = 0
  const outOfTime = (k) => { puppeteer.launch = (o) => launch(++starts === k ? { ...o, timeout: 1 } : o) }
  const say = (what) => console.log(JSON.stringify(what))
`

/** Runs `script` after SETUP in a temp folder of its own; how it ended, what it said, and the profile folders still there. */
async function run(script) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'montaj-failed-start-')))
  const child = spawn(process.execPath, ['--input-type=module', '-e', SETUP + script], { cwd: RENDER, env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp } })
  let out = '', err = ''
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { err += d })
  const stuck = setTimeout(() => child.kill('SIGKILL'), 200_000)
  const code = await new Promise((r) => child.once('close', (code, signal) => r(signal ?? code)))
  clearTimeout(stuck)
  const left = readdirSync(temp).filter((f) => f.startsWith('puppeteer_dev'))
  for (const f of left) if (existsSync(join(temp, f, 'shut'))) chmodSync(join(temp, f, 'shut'), 0o700)
  try { rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { /* Windows may hold a file a little longer */ }
  return { code, err, left: left.length, said: out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)) }
}

test('a start that runs out of time: its browser is ended, the second try works, and the process gets to its end; two at once', { timeout: 240_000 }, async () => {
  const both = await Promise.all([1, 2].map(() => run(`
    outOfTime(2)
    const beside = await launchWorkerBrowser({})
    const launchOnceItIsGone = async () => {
      // puppeteer itself would let it be for 5 s. (How long Windows takes to end it depends on what else is running.)
      if (browsers.length === 2) say({ failure, gone: process.platform === 'win32' || await gone(browsers[1], 4000) })
      return launchWorkerBrowser({})
    }
    let failure = null
    const worker = await relaunchWorker(launchOnceItIsGone, { label: 'worker 0', delayMs: 0, write: (m) => { failure = m } })
    for (const { browser } of [beside, worker]) {
      const page = await browser.newPage()
      say({ drew: (await page.screenshot()).length > 0 })
    }
    await Promise.all([beside.browser.close(), worker.browser.close(), gone(browsers[1], 150_000)])
    say({ closedByThemselves: [browsers[0], browsers[2]].every((b) => b.process.exitCode === 0), endedFirst: browsers[1].endedFirst, started: browsers.length })
  `)))
  for (const { code, err, left, said } of both) {
    assert.match(said[0]?.failure ?? err, /Timed out after 1 ms/)
    delete said[0].failure
    assert.deepEqual({ code, said }, { code: 0, said: [{ gone: true }, { drew: true }, { drew: true }, { closedByThemselves: true, endedFirst: true, started: 3 }] }, err)
    // On a very busy PC a folder may stay: Chrome's helpers end later than Chrome, and puppeteer stops trying after some seconds.
    if (process.platform !== 'win32') assert.equal(left, 0)
  }
})

test('a profile folder that cannot be deleted ends nothing: neither after a failed start nor at a close', { timeout: 240_000 }, async () => {
  const { code, err, said } = await run(`
    onStart = undeletable
    outOfTime(1)
    const worker = await relaunchWorker(() => launchWorkerBrowser({}), { label: 'worker 0', delayMs: 0, write: () => {} })
    await worker.browser.close()
    say({ foldersThere: browsers.filter((b) => existsSync(b.profile)).length })
    for (const p of standing) p.kill()
  `)
  assert.deepEqual({ code, said }, { code: 0, said: [{ foldersThere: 2 }] }, err)
})

test('a browser that cannot be ended ends nothing either', { timeout: 240_000 }, async () => {
  const { code, err, said } = await run(`
    const { kill } = process, { execSync } = childProcess
    const denied = () => { throw new Error('access denied') }
    process.kill = (pid, signal) => (signal === 'SIGKILL' ? denied() : kill.call(process, pid, signal))
    childProcess.execSync = denied // taskkill
    onStart = () => { browsers[0].process.kill = denied }
    outOfTime(1)
    const worker = await relaunchWorker(() => launchWorkerBrowser({}), { label: 'worker 0', delayMs: 0, write: () => {} })
    await worker.browser.close()
    say({ runsOn: browsers[0].process.exitCode === null && browsers[0].process.signalCode === null })
    Object.assign(process, { kill })
    Object.assign(childProcess, { execSync })
    delete browsers[0].process.kill
    browsers[0].process.kill('SIGKILL')
  `)
  assert.deepEqual({ code, said }, { code: 0, said: [{ runsOn: true }] }, err)
})

test('a browser that never starts: the error is puppeteer\'s own, and the process goes on', { timeout: 240_000 }, async () => {
  const { code, err, left, said } = await run(`
    // Node takes none of Chrome's flags and ends at once. The other file is no program (Windows says so before there is a browser).
    for (const file of process.platform === 'win32' ? [process.execPath] : [process.execPath, join(process.cwd(), 'package.json')]) {
      await puppeteer.launch({ ...overlayPageLaunchOptions({}), executablePath: file }).catch((e) => say({ message: e.message }))
    }
  `)
  assert.deepEqual({ code, left }, { code: 0, left: 0 }, err)
  // " undefined" stands there when the program's end arrives before the end of what it wrote.
  assert.match(said[0].message, /^Failed to launch the browser process!( undefined)?\n[^]*TROUBLESHOOTING/)
  if (process.platform !== 'win32') assert.match(said[1].message, /^Failed to launch the browser process! spawn .*package\.json EACCES/)
})

test('no render script takes puppeteer from anywhere but puppeteer.js', () => {
  const taking = readdirSync(RENDER).filter((f) => f.endsWith('.js') && /from ['"]puppeteer['"]/.test(readFileSync(join(RENDER, f), 'utf8')))
  assert.deepEqual(taking, ['puppeteer.js'])
})
