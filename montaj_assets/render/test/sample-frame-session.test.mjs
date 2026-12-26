// PL89: several times in one call share one sampling session: one browser, each overlay page bundled and loaded once.
// A contact sheet of eight 3D times went from about 44 s (a browser, a bundle and a scene load per time) to about 8 s.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createSampleSession, lanesFor, sampleInSessions, sampleOverlay, scenesAlone, SHEET_LANES } from '../sample-frame.js'
import { bakeRunning } from '../scene3d.js'

const SCRIPT = new URL('../sample-frame.js', import.meta.url).pathname
const tick = () => new Promise((r) => setTimeout(r, 5))

function fakes() {
  const launched = []
  const launch = async (options) => {
    const b = { options, closed: false, close: async () => { b.closed = true } }
    launched.push(b)
    return b
  }
  const opened = []
  const front = { name: null }
  const open = (name) => async () => {
    const ctx = { name, pageErrors: [], workDir: mkdtempSync(join(tmpdir(), 'session-bundle-')), page: { closed: false, close: async () => { ctx.page.closed = true }, bringToFront: async () => { front.name = name } } }
    opened.push(ctx)
    return ctx
  }
  return { launched, launch, opened, open, front }
}

test('a session launches one browser per kind of launch', async () => {
  const f = fakes()
  const s = createSampleSession()
  const a = await s.browserFor('plain', () => f.launch('plain'))
  assert.equal(await s.browserFor('plain', () => f.launch('plain')), a)
  await s.browserFor('fonts', () => f.launch('fonts'))
  assert.equal(f.launched.length, 2)
  await s.close()
  assert.ok(f.launched.every((b) => b.closed))
})

test('one page per key, opened once; its uses run one at a time, in order, with page errors cleared', async () => {
  const f = fakes()
  const s = createSampleSession()
  const seen = []
  let busy = 0
  const capture = (frame) => async (ctx) => {
    assert.deepEqual(ctx.pageErrors, [], 'errors from an earlier use are cleared')
    busy++
    assert.equal(busy, 1, 'never two uses of one page at once')
    await tick()
    seen.push(frame)
    ctx.pageErrors.push('left over')
    busy--
    return { frame }
  }
  const open = f.open('stage')
  const shots = await Promise.all([1, 2, 3].map((n) => s.sample('k', open, capture(n))))
  assert.deepEqual(shots.map((x) => x.shot.frame), [1, 2, 3])
  assert.deepEqual(seen, [1, 2, 3])
  assert.equal(f.opened.length, 1)
  await s.sample('other', f.open('captions'), capture(4))
  assert.equal(f.opened.length, 2)
  await s.close()
  assert.ok(f.opened.every((c) => c.page.closed))
  assert.ok(f.opened.every((c) => !existsSync(c.workDir)), 'the bundles are removed')
})

test('a page whose capture fails is closed and the next use opens a new one', async () => {
  const f = fakes()
  const s = createSampleSession()
  const open = f.open('stage')
  await assert.rejects(s.sample('k', open, async () => { throw new Error('blank') }), /blank/)
  assert.equal(f.opened[0].page.closed, true)
  const ok = await s.sample('k', open, async () => 'drawn')
  assert.equal(ok.shot, 'drawn')
  assert.equal(f.opened.length, 2)
  await assert.rejects(s.sample('bad', async () => { throw new Error('no bundle') }, async () => 'never'), /no bundle/)
  await s.close()
})

test('scenesAlone: one item from 0 past the last time, inPoint 0, each time a frame on the grid, in time order', () => {
  const { alone, frames, fps, order } = scenesAlone({ settings: { fps: 30 }, scene: 'mount', times: [4, 0.5, 1.26] })
  assert.equal(fps, 30)
  assert.deepEqual(frames, [120, 15, 38])
  assert.deepEqual(order, [1, 2, 0])
  const [item] = alone.tracks[0]
  assert.deepEqual({ src: item.src, start: item.start, end: item.end, props: item.props }, { src: 'engine:scene3d', start: 0, end: 121 / 30, props: { scene: 'mount', inPoint: 0 } })
  assert.deepEqual(scenesAlone({ settings: {}, scene: '', times: [1] }).alone.tracks[0][0].props, { inPoint: 0 })
})

// A real browser: the frames of one call match the same times sampled one by one.
const pj = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'session-'))
  const jsx = join(dir, 'count.jsx')
  writeFileSync(jsx, 'export default function Count() { return <div style={{ position: "absolute", left: frame * 3, top: 40, width: 60, height: 60, background: "#00b4d8" }} /> }\n')
  const file = join(dir, 'project.json')
  writeFileSync(file, JSON.stringify({
    settings: { resolution: [320, 240], fps: 10 },
    tracks: [[{ id: 'o1', type: 'overlay', src: jsx, start: 0, end: 5, props: {} }]],
  }))
  return { dir, file }
})()
const run = (args) => spawnSync('node', [SCRIPT, '--mode', 'frame', '--project', pj.file, ...args], { encoding: 'utf8', env: { ...process.env, TMPDIR: mkdtempSync(join(tmpdir(), 'session-tmp-')) } })
const probe = run(['--at', '0', '--out', join(pj.dir, 'probe.png')])
const canSample = probe.status === 0

test('an overlay sampled at several times in one call matches each time sampled alone', { skip: !canSample && `no browser: ${probe.stderr.slice(-200)}` }, () => {
  const times = ['3', '0.5', '1.2']
  const many = run([...times.flatMap((t) => ['--at', t]), '--frames-dir', join(pj.dir, 'many')])
  assert.equal(many.status, 0, many.stderr)
  const paths = many.stdout.trim().split('\n')
  times.forEach((t, k) => {
    const one = run(['--at', t, '--out', join(pj.dir, `one-${t}.png`)])
    assert.equal(one.status, 0, one.stderr)
    assert.ok(readFileSync(paths[k]).equals(readFileSync(join(pj.dir, `one-${t}.png`))), `at ${t}s`)
  })
})

test('what an overlay says it drew less of is on stderr once, one time or several; stdout stays the paths', { skip: !canSample && 'no browser' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-warn-')), file = join(dir, 'project.json')
  writeFileSync(join(dir, 'w.jsx'), 'export default function W() { console.warn("overlay: part \\"gear\\" was not drawn"); return <div style={{ position: "absolute", left: frame, top: 40, width: 60, height: 60, background: "#00b4d8" }} /> }\n')
  writeFileSync(file, JSON.stringify({ settings: { resolution: [320, 240], fps: 10 }, tracks: [[{ id: 'o1', type: 'overlay', src: join(dir, 'w.jsx'), start: 0, end: 5, props: {} }]] }))
  const go = (args) => spawnSync('node', [SCRIPT, '--mode', 'frame', '--project', file, ...args], { encoding: 'utf8', env: { ...process.env, TMPDIR: mkdtempSync(join(tmpdir(), 'session-tmp-')) } })
  for (const [args, paths] of [
    [['--at', '1', '--out', join(dir, 'one.png')], [join(dir, 'one.png')]],
    [['--at', '1', '--at', '2', '--frames-dir', join(dir, 'f')], [join(dir, 'f', 'f_0000.png'), join(dir, 'f', 'f_0001.png')]],
  ]) {
    const r = go(args)
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(r.stdout.trim().split('\n'), paths)
    assert.deepEqual(r.stderr.split('\n').filter((l) => l.startsWith('page warning: ')), ['page warning: overlay: part "gear" was not drawn'])
  }
  assert.ok(!run(['--at', '1', '--out', join(pj.dir, 'quiet.png')]).stderr.includes('page warning: '))
})

test('a frame whose page only reports its levels of detail is quiet and cached; one with a real warning is not cached', { skip: !canSample && 'no browser' }, () => {
  const again = (line) => {
    const dir = mkdtempSync(join(tmpdir(), 'session-lod-')), file = join(dir, 'project.json'), TMPDIR = mkdtempSync(join(tmpdir(), 'session-tmp-'))
    writeFileSync(join(dir, 'l.jsx'), `export default function L() { console.info(${JSON.stringify(line)}); return <div style={{ position: "absolute", left: 10, top: 40, width: 60, height: 60, background: "#00b4d8" }} /> }\n`)
    writeFileSync(file, JSON.stringify({ settings: { resolution: [320, 240], fps: 10 }, tracks: [[{ id: 'o1', type: 'overlay', src: join(dir, 'l.jsx'), start: 0, end: 5, props: {} }]] }))
    return [1, 2].map((k) => { const r = spawnSync('node', [SCRIPT, '--mode', 'frame', '--project', file, '--at', '1', '--out', join(dir, `${k}.png`)], { encoding: 'utf8', env: { ...process.env, TMPDIR } }); assert.equal(r.status, 0, r.stderr); return { warned: r.stderr.includes('page warning: '), drawn: r.stderr.includes('sampling overlay') } })
  }
  assert.deepEqual(again('model3d: levels of detail for 1 meshes (1 copies) in 429 ms, digest 1d237b9e'), [{ warned: false, drawn: true }, { warned: false, drawn: false }])
  assert.deepEqual(again('model3d: the physics bake was not played'), [{ warned: true, drawn: true }, { warned: true, drawn: true }])
})

test('at most maxPages pages stay open: one more closes the least recently used', async () => {
  const f = fakes()
  const s = createSampleSession({ maxPages: 2 })
  const openOf = (k) => f.opened.filter((c) => c.name === k)
  const live = () => f.opened.filter((c) => !c.page.closed).map((c) => c.name)
  const use = (k) => s.sample(k, f.open(k), async () => k)
  await use('a')
  await use('b')
  await use('a')
  await use('c')
  await tick()
  assert.deepEqual(live().sort(), ['a', 'c'], 'b was the least recently used')
  await use('a')
  assert.equal(openOf('a').length, 1, 'a stayed open, so it was never opened again')
  for (const k of ['d', 'e', 'f']) await use(k)
  await tick()
  assert.ok(live().length <= 2, live().join())
  await s.close()
  assert.deepEqual(live(), [])
  assert.ok(f.opened.every((c) => !existsSync(c.workDir)), 'every bundle is removed, evicted ones too')
})

test('a page is closed for room only after its use in flight finishes', async () => {
  const f = fakes()
  const s = createSampleSession({ maxPages: 1 })
  let release
  const slow = s.sample('a', f.open('a'), () => new Promise((r) => { release = r }))
  await tick()
  // b's page opens now; its capture waits its turn (captures take turns).
  const next = s.sample('b', f.open('b'), async () => 'b')
  await tick()
  assert.equal(f.opened.length, 2, 'b opened while a captures')
  assert.equal(f.opened[0].page.closed, false, 'a is still capturing')
  release('a')
  assert.equal((await slow).shot, 'a')
  assert.equal((await next).shot, 'b')
  await tick()
  assert.equal(f.opened[0].page.closed, true)
  await s.close()
})

// PL89 round 1 on a real project: a page reused after another page opened in the same browser was not the front tab,
// got no animation frames, and its capture waited out the 300 s protocolTimeout.
test('every use brings its page to the front before it captures', async () => {
  const f = fakes()
  const s = createSampleSession()
  const fronts = []
  const capture = async () => { fronts.push(f.front.name) }
  await s.sample('stage', f.open('stage'), capture)
  await s.sample('specs', f.open('specs'), capture)
  await s.sample('stage', f.open('stage'), capture)
  assert.deepEqual(fronts, ['stage', 'specs', 'stage'])
  await s.close()
})

/** A fake session for sampleInSessions: records which session each frame ran in, and whether it was aborted. */
function sessions() {
  const made = []
  const newSession = () => {
    const s = { id: made.length, aborted: false, closed: false, abort: async () => { s.aborted = true }, close: async () => { s.closed = true } }
    made.push(s)
    return s
  }
  return { made, newSession }
}

test('sampleInSessions: a frame slower than the timeout is sampled alone, its session aborted, the rest in a new one', async () => {
  const z = sessions()
  const ran = []
  const sampleWith = (k, session) => {
    ran.push([k, session ? session.id : null])
    if (k === 1 && session) return new Promise(() => {}) // a capture that never returns
    return Promise.resolve(`f${k}`)
  }
  const out = await sampleInSessions({ count: 4, sampleWith, newSession: z.newSession, frameTimeoutMs: 20 })
  assert.deepEqual(out, ['f0', 'f1', 'f2', 'f3'])
  assert.deepEqual(ran, [[0, 0], [1, 0], [1, null], [2, 1], [3, 1]])
  assert.equal(z.made[0].aborted, true, 'the hung session is aborted, not closed politely')
  assert.equal(z.made[1].closed, true)
})

test('sampleInSessions: a frame that fails in its session is sampled alone; failing alone too is the error, named by time', async () => {
  const z = sessions()
  const out = await sampleInSessions({ count: 2, sampleWith: (k, session) => (k === 0 && session ? Promise.reject(new Error('blank')) : Promise.resolve(`f${k}`)), newSession: z.newSession })
  assert.deepEqual(out, ['f0', 'f1'])
  const y = sessions()
  await assert.rejects(
    sampleInSessions({ count: 2, order: [1, 0], label: (k) => [4, 9][k], sampleWith: (k) => (k === 1 ? Promise.reject(new Error('no bundle')) : Promise.resolve('ok')), newSession: y.newSession }),
    /^Error: at 9s: no bundle$/,
  )
  assert.ok(y.made.every((s) => s.closed || s.aborted), 'every session ends closed')
})

test('sampleInSessions keepGoing (§668): a frame failing alone fails only itself, named by time; the rest are sampled', async () => {
  const z = sessions()
  const out = await sampleInSessions({ count: 3, label: (k) => [1, 99, 2][k], keepGoing: true,
    sampleWith: (k) => (k === 1 ? Promise.reject(new Error('past project end')) : Promise.resolve(`f${k}`)), newSession: z.newSession })
  assert.equal(out[0], 'f0')
  assert.equal(out[2], 'f2')
  assert.equal(out[1].error.message, 'at 99s: past project end')
  assert.ok(z.made.every((s) => s.closed || s.aborted), 'every session ends closed')
})

test('sampleInSessions: frames run in the order given and come back by index', async () => {
  const z = sessions()
  const ran = []
  const out = await sampleInSessions({ count: 3, order: [2, 0, 1], sampleWith: async (k) => { ran.push(k); return k * 10 }, newSession: z.newSession })
  assert.deepEqual(ran, [2, 0, 1])
  assert.deepEqual(out, [0, 10, 20])
})

test('abort closes the browsers at once, even while a capture is stuck', async () => {
  const f = fakes()
  const s = createSampleSession()
  const browser = await s.browserFor('plain', () => f.launch('plain'))
  s.sample('stuck', f.open('stuck'), () => new Promise(() => {})).catch(() => {})
  await tick()
  await s.abort()
  assert.equal(browser.closed, true)
})

// Two overlays live at two times: at the second time the first overlay's page is no longer the newest tab.
const two = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'session-two-'))
  const a = join(dir, 'a.jsx')
  const b = join(dir, 'b.jsx')
  writeFileSync(a, 'export default function A() { return <div style={{ position: "absolute", left: frame * 3, top: 20, width: 40, height: 40, background: "#00b4d8" }} /> }\n')
  writeFileSync(b, 'export default function B() { return <div style={{ position: "absolute", left: 10, top: 100 + frame, width: 40, height: 40, background: "#ff5a36" }} /> }\n')
  const file = join(dir, 'project.json')
  writeFileSync(file, JSON.stringify({
    settings: { resolution: [320, 240], fps: 10 },
    tracks: [[{ id: 'o1', type: 'overlay', src: a, start: 0, end: 5, props: {} }], [{ id: 'o2', type: 'overlay', src: b, start: 0, end: 5, props: {} }]],
  }))
  return { dir, file }
})()

test('two overlays at several times: each page is captured in front, quickly, matching each time alone', { skip: !canSample && 'no browser' }, () => {
  const go = (args) => spawnSync('node', [SCRIPT, '--mode', 'frame', '--project', two.file, ...args], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, TMPDIR: mkdtempSync(join(tmpdir(), 'session-tmp-')) } })
  const times = ['0.5', '1.5', '2.5']
  const t0 = Date.now()
  const many = go([...times.flatMap((t) => ['--at', t]), '--frames-dir', join(two.dir, 'many')])
  assert.equal(many.status, 0, `took ${Date.now() - t0} ms: ${many.stderr.slice(-300)}`)
  assert.ok(Date.now() - t0 < 30_000, `took ${Date.now() - t0} ms`)
  const paths = many.stdout.trim().split('\n')
  times.forEach((t, k) => {
    const one = go(['--at', t, '--out', join(two.dir, `one-${t}.png`)])
    assert.equal(one.status, 0, one.stderr)
    assert.ok(readFileSync(paths[k]).equals(readFileSync(join(two.dir, `one-${t}.png`))), `at ${t}s`)
  })
})

// One frame's overlays are sampled several at once (OVERLAY_CONCURRENCY), and only one page of a browser is in front.
test('captures in a session never overlap, even of different pages; their pages still open at once', async () => {
  const f = fakes()
  const s = createSampleSession()
  let busy = 0
  const order = []
  const capture = (k) => async () => {
    busy++
    assert.equal(busy, 1, 'one capture at a time in a session')
    assert.equal(f.front.name, k, 'and its own page is the one in front')
    await tick()
    order.push(k)
    busy--
  }
  await Promise.all(['a', 'b', 'c'].map((k) => s.sample(k, f.open(k), capture(k))))
  assert.deepEqual(order.sort(), ['a', 'b', 'c'])
  assert.equal(f.opened.length, 3)
  await s.close()
})

test("windowFor: the browser's own window for a page alone, one more for each page beside it, closed with the page", async () => {
  const windows = []
  const pageIn = (where) => Object.assign(new EventEmitter(), { where, async close() { this.emit('close') } })
  const browser = {
    newPage: async () => pageIn('own'),
    createBrowserContext: async () => {
      const w = { closed: false, newPage: async () => pageIn(w), close: () => { w.closed = true; return new Promise(() => {}) } } // never answers, and is not waited for
      windows.push(w)
      return w
    },
    close: async () => { browser.closed = true },
  }
  let launched = 0
  const s = createSampleSession({ closeCapMs: 20 })
  const open = async () => { const window = await s.windowFor('plain', async () => { launched++; return browser }); return { window, page: await window.newPage() } }
  const a = await open()
  assert.deepEqual([a.page.where, a.window.beside], ['own', false])
  const [b, c] = await Promise.all([open(), open()])
  assert.deepEqual([b.page.where, c.page.where, launched], [windows[0], windows[1], 1])
  assert.deepEqual([a, b, c].map((x) => x.window.beside), [true, true, true])
  await b.page.close()
  assert.deepEqual(windows.map((w) => w.closed), [true, false], 'a window goes with its page')
  assert.equal((await open()).page.where, windows[2], 'a is still in the own window')
  await a.page.close()
  assert.equal((await open()).page.where, 'own', 'free again')
  await s.close()
  assert.equal(browser.closed, true)
  await assert.rejects(open(), /sampling session closed/)
})

// A session's pages were tabs of one window, where only the front one gets animation frames. One that opened during a
// capture left that page without any, so its moment waited out the 60 s; one that loaded behind it could be ready 20 s late.
test('an overlay that opens while another is captured neither hides it nor loads behind it', { skip: !canSample && 'no browser', timeout: 120_000 }, async () => {
  const s = createSampleSession()
  const draw = (name, session) => sampleOverlay({ componentPath: join(two.dir, `${name}.jsx`), width: 320, height: 240, fps: 10, outPath: join(two.dir, `${name}.png`), session })
  // a's capture holds until b's page is loading.
  let begun
  const seen = []
  const holding = { ...s, sample: (key, open, capture) => s.sample(key, open, async (ctx) => {
    begun()
    const browser = ctx.page.browser()
    const isOverlay = (x) => x.url().startsWith('file:')
    for (let i = 0; i < 400 && browser.targets().filter(isOverlay).length < 2; i++) await new Promise((r) => setTimeout(r, 50))
    const look = async () => seen.push(await Promise.all((await browser.pages()).filter(isOverlay).map((p) => p.evaluate(() => document.visibilityState))))
    await look()
    await ctx.page.bringToFront()
    await look()
    return capture(ctx)
  }) }
  try {
    const capturing = new Promise((r) => { begun = r })
    const a = draw('a', holding)
    await Promise.race([capturing, a])
    await Promise.all([a, draw('b', s)])
  } finally {
    await s.close()
  }
  assert.deepEqual(seen, [['visible', 'visible'], ['visible', 'visible']], 'both, when b has opened and when a is in front again')
})

// Pages of one browser wake each other, and Chrome then calls a page ready after half a second instead of two. And a tab
// behind another gets no animation frames, so an overlay that draws a few more times after it mounts was captured half drawn.
test('an overlay beside others is drawn no earlier after its page has loaded than Chrome takes for one alone, and as finished', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'since-'))
  const names = ['a', 'b', 'c', 'd']
  // Says how long ago its page had loaded and how many of its 12 steps, one an animation frame, it has drawn. After 1.2 s it
  // has something to do once more.
  for (const n of ['kept', ...names]) writeFileSync(join(dir, `${n}.jsx`), `export default function Since() {
  const [steps, setSteps] = React.useState(0)
  React.useEffect(() => { if (steps < 12) requestAnimationFrame(() => setSteps(steps + 1)) }, [steps])
  React.useEffect(() => { const t = setTimeout(() => {}, 1200); return () => clearTimeout(t) }, [])
  return <div style={{ position: 'absolute', fontSize: 20 }}>{[Math.round(performance.now() - performance.getEntriesByType('navigation')[0].loadEventEnd), steps].join(' ')}</div>
}\n`)
  const session = createSampleSession()
  const draw = (n, measure) => sampleOverlay({ componentPath: join(dir, `${n}.jsx`), props: { call: process.pid }, frame: 5, width: 320, height: 240, measure, session, outPath: join(dir, `${n}.png`) })
  try {
    await draw('kept', false) // its page stays open, so every other one is beside it
    const drawn = await Promise.all(names.map((n) => draw(n, true)))
    const [since, steps] = [0, 1].map((i) => drawn.map((d) => Number(d.measurements.texts[0].text.split(' ')[i])))
    assert.deepEqual(steps, [12, 12, 12, 12], 'the steps that each has drawn')
    assert.ok(since.every((ms) => ms >= 2000), `drawn ${since.join(', ')} ms after they had loaded`)
  } catch (err) {
    if (err.code === 'ERR_ASSERTION' || canSample) throw err
    t.skip(`no browser: ${err.message.slice(-200)}`)
  } finally {
    await session.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) // Windows lets go of it a moment later
  }
})

// PL89c: two contact sheets of 17 and 19 times over 12 overlays and a 3D scene took about 130 s each in one session
// (captures take turns, each page in front), past the app's 110 s wait. A sheet's frames now run in up to SHEET_LANES
// lanes, each its own session (its own browser, so its own front page): contiguous runs of the order, side by side.
test('lanesFor: one lane for a few frames, up to SHEET_LANES for a sheet', () => {
  assert.equal(SHEET_LANES, 4)
  assert.equal(lanesFor(1), 1)
  assert.equal(lanesFor(3), 1)
  assert.equal(lanesFor(6), 2)
  assert.equal(lanesFor(12), 4)
  assert.equal(lanesFor(19), 4)
})

test('sampleInSessions: lanes run side by side, each its own session over a contiguous run of the order', async () => {
  const made = []
  const newSession = () => { const s = { id: made.length, closed: false, abort: async () => {}, close: async () => { s.closed = true } }; made.push(s); return s }
  let busy = 0
  let peak = 0
  const seen = []
  const sampleWith = async (k, session) => {
    busy++
    peak = Math.max(peak, busy)
    await tick()
    seen.push([k, session.id])
    busy--
    return `f${k}`
  }
  const order = [7, 6, 5, 4, 3, 2, 1, 0]
  const out = await sampleInSessions({ count: 8, order, sampleWith, newSession, lanes: 4 })
  assert.deepEqual(out, ['f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7'])
  assert.equal(made.length, 4)
  assert.ok(made.every((s) => s.closed))
  assert.equal(peak, 4)
  // each lane takes two neighbours of the order, in that order
  const byLane = made.map((s) => seen.filter(([, id]) => id === s.id).map(([k]) => k))
  assert.deepEqual(byLane, [[7, 6], [5, 4], [3, 2], [1, 0]])
})

// §899: while a physics bake runs, the bake goes first: every lane but the first rests after each frame.
function yieldRig(count, { baking = true, ms = 12 } = {}) {
  const drawn = [], opened = [], ended = [], state = { baking }
  const newSession = () => { const id = opened.length; opened.push(id); return { id, abort: async () => { ended.push(id) }, close: async () => { ended.push(id) } } }
  const sampleWith = async (k, session) => { drawn.push({ k, lane: session.id, baking: state.baking }); await new Promise((r) => setTimeout(r, ms)); return k }
  return { drawn, opened, ended, state, args: { count, sampleWith, newSession, lanes: 2, yields: () => state.baking, yieldOver: 0, yieldPollMs: 2 } }
}
const perLane = (drawn, lanes = 2) => Array.from({ length: lanes }, (_, l) => drawn.filter((d) => d.lane === l).map((d) => d.k))
const all = (n) => [...Array(n).keys()]

test('sampleInSessions: beside a bake the second lane draws about two frames to the first lane\'s three, every frame once', async () => {
  const f = yieldRig(60)
  assert.deepEqual(await sampleInSessions(f.args), all(60))
  assert.deepEqual(f.drawn.map((d) => d.k).sort((a, b) => a - b), all(60))
  const until = f.drawn.findIndex((d) => d.k === 29), [a, b] = perLane(f.drawn.slice(0, until)).map((x) => x.length) // while both are in their own runs
  assert.ok(b / a > 0.5 && b / a < 0.85, `expected about 0.67, got ${b} to ${a}`)
})

test('sampleInSessions: when the bake lands the second lane draws at full speed, and the lane that runs out first helps it', async () => {
  const f = yieldRig(60)
  setTimeout(() => { f.state.baking = false }, 200)
  assert.deepEqual(await sampleInSessions(f.args), all(60))
  const [first, second] = perLane(f.drawn)
  assert.ok(Math.abs(first.length - second.length) < 12, `shared, got ${first.length} and ${second.length}`)
  assert.ok(first.some((k) => k >= 30), 'the first lane took over part of the second lane\'s run')
  for (const run of [first, second]) assert.deepEqual(run, [...run].sort((a, b) => a - b), 'a lane only goes forward in time')
  assert.deepEqual(f.drawn.map((d) => d.k).sort((a, b) => a - b), all(60))
})

test('sampleInSessions: a bake that starts after the draw did slows the second lane from its next frame', async () => {
  const f = yieldRig(60, { baking: false })
  setTimeout(() => { f.state.baking = true }, 130)
  assert.deepEqual(await sampleInSessions(f.args), all(60))
  const before = perLane(f.drawn.filter((d) => !d.baking)).map((x) => x.length)
  assert.ok(Math.abs(before[0] - before[1]) <= 1, `level before the bake, got ${before}`)
  const beside = perLane(f.drawn.slice(0, f.drawn.findIndex((d) => d.k === 29)).filter((d) => d.baking)).map((x) => x.length)
  assert.ok(beside[1] < beside[0], `slower beside it, got ${beside}`)
})

test('sampleInSessions: the first picture never waits for a rest, and a rest ends when the bake lands', async () => {
  const f = yieldRig(8, { ms: 1 })
  const slowFirst = async (k, session) => { f.drawn.push({ k, lane: session.id }); await new Promise((r) => setTimeout(r, k === 4 ? 1000 : 1)); return k }
  setTimeout(() => { f.state.baking = false }, 1020)
  const t0 = performance.now()
  assert.deepEqual(await sampleInSessions({ ...f.args, sampleWith: slowFirst }), all(8))
  assert.ok(f.drawn.findIndex((d) => d.k === 4) <= 1, 'the second lane opens at once')
  assert.ok(performance.now() - t0 < 1450, 'a rest of 500 ms was cut short')
})

test('sampleInSessions: a short draw never rests, and a long one stops resting once it is nearly done', async () => {
  const short = yieldRig(10)
  await sampleInSessions({ ...short.args, yieldOver: 10 })
  assert.deepEqual(perLane(short.drawn), [[0, 1, 2, 3, 4], [5, 6, 7, 8, 9]])
  const long = yieldRig(60)
  await sampleInSessions({ ...long.args, yieldOver: 59 })
  const [a, b] = perLane(long.drawn).map((x) => x.length)
  assert.ok(Math.abs(a - b) <= 2, `one frame in, nothing rests any more, got ${a} and ${b}`)
})

test('sampleInSessions: with no bake the lanes keep their own runs, as ever', async () => {
  const drawn = []
  let seq = 0
  const newSession = () => { const id = seq++; return { id, abort: async () => {}, close: async () => {} } }
  await sampleInSessions({ count: 12, newSession, lanes: 2, yields: () => false, yieldOver: 0, sampleWith: async (k, s) => { drawn.push([k, s.id]); await new Promise((r) => setTimeout(r, s.id ? 15 : 1)); return k } })
  assert.deepEqual(drawn.filter(([, l]) => l === 0).map(([k]) => k), [0, 1, 2, 3, 4, 5])
  assert.deepEqual(drawn.filter(([, l]) => l === 1).map(([k]) => k), [6, 7, 8, 9, 10, 11])
})

test('sampleInSessions: a frame that fails beside a bake still fails the call, and every session ends', async () => {
  const f = yieldRig(8)
  await assert.rejects(sampleInSessions({ ...f.args, sampleWith: async (k) => { if (k === 1) throw new Error('broken frame'); return k } }), /at 1s: broken frame/)
  assert.deepEqual([...new Set(f.ended)].sort(), f.opened)
})

test('bakeRunning: a fresh progress file beside any of the project\'s scenes, never a stale one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bake-running-')), own = join(dir, 'models', 'bake'), scene = join(dir, 'models', 'scenes', 'sea', 'bake')
  assert.equal(bakeRunning(dir), false, 'no models')
  mkdirSync(own, { recursive: true }); mkdirSync(scene, { recursive: true })
  writeFileSync(join(scene, `${'a'.repeat(32)}.mjbk`), 'x')
  assert.equal(bakeRunning(dir), false, 'a bake that landed')
  const at = join(scene, '.progress.g3.4242.tmp')
  writeFileSync(at, '{}')
  assert.equal(bakeRunning(dir), true, 'a scene of its own')
  assert.equal(bakeRunning(dir, Date.now() + 60_000), false, 'left by a crash: a minute without a write')
  rmSync(at)
  assert.equal(bakeRunning(dir), false)
  writeFileSync(join(own, '.progress.g1.4242.tmp'), '{}')
  assert.equal(bakeRunning(dir), true, "the project's own 3D")
})

test('a sheet over two overlays in four lanes matches each time sampled alone, pixel for pixel', { skip: !canSample && 'no browser' }, () => {
  const go = (args) => spawnSync('node', [SCRIPT, '--mode', 'frame', '--project', two.file, ...args], { encoding: 'utf8', timeout: 90_000, env: { ...process.env, TMPDIR: mkdtempSync(join(tmpdir(), 'session-tmp-')) } })
  const times = ['0.3', '0.8', '1.3', '1.8', '2.3', '2.8', '3.3', '3.8', '4.3']
  const many = go([...times.flatMap((t) => ['--at', t]), '--frames-dir', join(two.dir, 'lanes')])
  assert.equal(many.status, 0, many.stderr.slice(-300))
  assert.match(many.stderr, /in 3 lanes/)
  const paths = many.stdout.trim().split('\n')
  times.forEach((t, k) => {
    const one = go(['--at', t, '--out', join(two.dir, `lane-one-${t}.png`)])
    assert.equal(one.status, 0, one.stderr)
    assert.ok(readFileSync(paths[k]).equals(readFileSync(join(two.dir, `lane-one-${t}.png`))), `at ${t}s`)
  })
})

// PL89c: a sheet's frames composite at the design canvas (--max-short-edge), a single sample at the project's own size,
// and the cache never serves one for the other.
test('--max-short-edge caps the frames of a 4K project, and the cache keeps the two sizes apart', { skip: !canSample && 'no browser' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-4k-'))
  const file = join(dir, 'project.json')
  const jsx = join(dir, 'box.jsx')
  writeFileSync(jsx, 'export default function B() { return <div style={{ position: "absolute", left: 100 + frame, top: 200, width: 300, height: 120, background: "#00b4d8" }} /> }\n')
  writeFileSync(file, JSON.stringify({ settings: { resolution: [2160, 3840], fps: 10 }, tracks: [[{ id: 'o1', type: 'overlay', src: jsx, start: 0, end: 5, props: {} }]] }))
  const tmp = mkdtempSync(join(tmpdir(), 'session-tmp-'))
  const go = (args) => spawnSync('node', [SCRIPT, '--mode', 'frame', '--project', file, ...args], { encoding: 'utf8', timeout: 90_000, env: { ...process.env, TMPDIR: tmp } })
  const size = (p) => { const b = readFileSync(p); return [b.readUInt32BE(16), b.readUInt32BE(20)] }
  const small = go(['--at', '0.5', '--at', '1.5', '--frames-dir', join(dir, 'small'), '--max-short-edge', '1080'])
  assert.equal(small.status, 0, small.stderr.slice(-300))
  for (const p of small.stdout.trim().split('\n')) assert.deepEqual(size(p), [1080, 1920])
  const full = go(['--at', '0.5', '--out', join(dir, 'full.png')])
  assert.equal(full.status, 0, full.stderr.slice(-300))
  assert.deepEqual(size(join(dir, 'full.png')), [2160, 3840], 'the same time, after a capped one, is full size')
})

// PL89f: a 22-time sheet wrote every frame, then its process never exited: a Chrome child kept node's event loop
// open. A frame over the per-frame limit aborts its session, but its stuck capture runs on and can open a browser in
// that session after the abort, which nothing closes. And a lane that failed let the call end before the other lanes
// closed their sessions (orphan Chromes).
test('an aborted or closed session opens no browser and takes no capture', async () => {
  for (const end of ['abort', 'close']) {
    const f = fakes()
    const s = createSampleSession()
    await s[end]()
    assert.throws(() => s.browserFor('plain', () => f.launch('plain')), /session (is )?closed/)
    await assert.rejects(s.sample('k', f.open('k'), async () => 'shot'), /session (is )?closed/)
    assert.equal(f.launched.length, 0, end)
    assert.equal(f.opened.length, 0, end)
  }
})

test('close does not wait forever on a page or browser that will not close', async () => {
  const f = fakes()
  const s = createSampleSession({ closeCapMs: 20 })
  await s.browserFor('plain', async () => ({ close: () => new Promise(() => {}), process: () => null }))
  await s.sample('k', async () => ({ pageErrors: [], workDir: mkdtempSync(join(tmpdir(), 'cap-')), page: { close: () => new Promise(() => {}), bringToFront: async () => {} } }), async () => 'shot')
  const t0 = Date.now()
  await s.close()
  assert.ok(Date.now() - t0 < 1000, `close took ${Date.now() - t0} ms`)
})

test('sampleInSessions: a lane that fails waits for the other lanes to close their sessions', async () => {
  const made = []
  const newSession = () => { const s = { id: made.length, closed: false, abort: async () => { s.closed = true }, close: async () => { await tick(); s.closed = true } }; made.push(s); return s }
  const sampleWith = async (k, session) => {
    await tick()
    if (k === 0) throw new Error('broken frame')   // fails in its session and alone
    await tick()
    return k
  }
  await assert.rejects(sampleInSessions({ count: 6, sampleWith, newSession, lanes: 3 }), /at 0s: broken frame/)
  assert.ok(made.every((s) => s.closed), made.map((s) => `${s.id}:${s.closed}`).join(' '))
})
