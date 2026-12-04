// render/test/cinematic-test.test.mjs
//
// 3D36: the path-traced look's 2-frame test (render.js --cinematic-test). Pure checks, no Chrome: which frames it renders
// (the longest cinematic shot's first and middle, in that shot's window), what it multiplies out (only the cinematic
// frames, at the mean of the timed frames, with the faster and slower as the range), and the host's per-frame report
// reaching a listener without ever failing a render. §845: the key its timed frames are remembered under, the file
// that keeps them, and the host's estimateKey reaching it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  planCinematicTest, cinematicEstimate, cinematicMemory, CINEMATIC_MEMORY_BANDS,
  cinematicEstimateKey, rememberedEstimate, rememberEstimate, CINEMATIC_ESTIMATES_FILE,
  cinematicShots, cinematicPrice, memoryAtExportSize, cinematicAnswer, CINEMATIC_TEST_SCALE, CINEMATIC_BYTES_PER_PIXEL,
  memoryNeedsFullFrame, CINEMATIC_BYTES_PER_PIXEL_ERROR, rememberedEntry,
} from '../render.js'
import { chunkJobs } from '../renderer.js'
import { onCinematicFrame, reportCinematicFrame, estimateKeysOf, SCENE3D_NATIVE_ENV } from '../scene3d-host.js'

const spec = (id, frameCount, extra = {}) => ({ id, frameCount, cinematic: true, ...extra })

test('the test renders the longest cinematic shot, its first and middle frame', () => {
  const p = planCinematicTest([spec('a', 90), { id: 'captions', frameCount: 900 }, spec('b', 360), spec('c', 30)])
  assert.equal(p.spec.id, 'b')
  assert.equal(p.frames, 480)
  assert.equal(p.shots, 3)
  assert.deepEqual(p.testFrames, [0, 180])
})

test('a shot cut to a window (a time slice) is counted and tested within it', () => {
  const p = planCinematicTest([spec('a', 300, { frameFrom: 100, frameTo: 200 })])
  assert.equal(p.frames, 100)
  assert.deepEqual(p.testFrames, [100, 150])
})

test('a one-frame shot is tested once; no cinematic shot tests nothing', () => {
  assert.deepEqual(planCinematicTest([spec('a', 1)]).testFrames, [0])
  const none = planCinematicTest([{ id: 'x', frameCount: 90 }])
  assert.equal(none.spec, null)
  assert.deepEqual(cinematicEstimate(none, []), { frames: 0, shots: 0, secondsPerFrame: null, seconds: 0, lowerSeconds: 0, upperSeconds: 0, testFrames: [] })
})

test('the estimate is the cinematic frames times the mean test frame, with the faster and slower as its range', () => {
  const e = cinematicEstimate({ frames: 360, shots: 1 }, [{ frame: 0, ms: 18000 }, { frame: 180, ms: 22000 }])
  assert.equal(e.secondsPerFrame, 20)
  assert.equal(e.seconds, 7200)
  assert.equal(e.lowerSeconds, 6480)
  assert.equal(e.upperSeconds, 7920)
  assert.deepEqual(e.testFrames.map((t) => t.frame), [0, 180])
})

test('a test that timed nothing fails rather than guessing', () => {
  assert.throws(() => cinematicEstimate({ frames: 90, shots: 1 }, []), /timed no frame/)
  assert.throws(() => cinematicEstimate({ frames: 90, shots: 1 }, [{ frame: 0, ms: NaN }]), /timed no frame/)
})

test("the host's per-frame report reaches a listener; a frame without a time, or a throwing listener, is harmless", () => {
  const heard = []
  const off = onCinematicFrame((f) => heard.push(f))
  const offBad = onCinematicFrame(() => { throw new Error('listener') })
  reportCinematicFrame('s1', { frame: 4, ms: 1234 })
  reportCinematicFrame('s1', undefined)
  reportCinematicFrame('s1', { frame: 5 })
  reportCinematicFrame('s1', { frame: 7, ms: 900, peakBytes: 11.9e9, gpuBytes: 3.9e9, gpuLimitBytes: 11.4e9 })
  reportCinematicFrame('s1', { frame: 8, ms: 900, peakBytes: 'lots', gpuBytes: -1 })
  off(); offBad()
  reportCinematicFrame('s1', { frame: 6, ms: 1 })
  assert.deepEqual(heard, [{ id: 's1', frame: 4, ms: 1234 }, { id: 's1', frame: 7, ms: 900, peakBytes: 11.9e9, gpuBytes: 3.9e9, gpuLimitBytes: 11.4e9 }, { id: 's1', frame: 8, ms: 900 }])
})

test("the test's memory verdict in three bands: fits, slow (Export stays on), too_big (the memory or the GPU's limit)", () => {
  const GB = 2 ** 30
  assert.deepEqual(CINEMATIC_MEMORY_BANDS, { fit: 0.9, slow: 1.2 })
  const v = (peak, total, gpu, limit) => cinematicMemory([{ peakBytes: peak * GB, ...(gpu ? { gpuBytes: gpu * GB, gpuLimitBytes: limit * GB } : {}) }], total * GB)
  // P6 after §777 peaks at 11.0 to 13.4 GiB between runs: every one fits a 16 GB Mac (GPU 3.6 GiB against about 10.7).
  for (const p of [11.0, 11.5, 12.3, 13.4]) assert.equal(v(p, 16, 3.6, 10.7).verdict, 'fits', `P6 at ${p} GiB`)
  assert.deepEqual(v(11.1, 16, 3.6, 10.7), { verdict: 'fits', peakBytes: 11.1 * GB, totalBytes: 16 * GB, gpuBytes: 3.6 * GB, gpuLimitBytes: 10.7 * GB })
  assert.equal(v(14.4, 16).verdict, 'fits', 'exactly 0.9 fits')
  assert.equal(v(15, 16, 3.6, 10.7).verdict, 'slow')
  assert.equal(v(19.2, 16).verdict, 'slow', 'exactly 1.2 is still slow')
  assert.equal(v(26.2, 16, 12.6, 10.7).verdict, 'too_big', 'P6 before §777')
  assert.equal(v(11.1, 8).verdict, 'too_big', 'P6 on an 8 GB Mac')
  assert.equal(v(9, 16, 11, 10.7).verdict, 'too_big', 'the GPU part past its limit, whatever the total')
  // the highest of the frames counts; an older renderer reports no peak: no verdict
  assert.equal(cinematicMemory([{ peakBytes: 10 * GB }, { peakBytes: 15 * GB }], 16 * GB).verdict, 'slow')
  assert.equal(cinematicMemory([{ frame: 0, ms: 900 }], 16 * GB), null)
  assert.equal(cinematicMemory([{ peakBytes: 5 * GB }], 0), null)
})

const scratch = () => mkdtempSync(join(tmpdir(), 'montaj-845-'))
const SIZE = { width: 1920, height: 1080, captureScale: 1, fps: 30, motionBlur: null }

test("§845: the remembered key is every shot's host key (any order) and the export's size, scale, rate and motion blur", () => {
  const k = cinematicEstimateKey(['a', 'b'], SIZE)
  assert.match(k, /^[0-9a-f]{32}$/)
  assert.equal(cinematicEstimateKey(['b', 'a'], SIZE), k, 'the shots in another order')
  for (const [what, other] of [
    ['another shot key', cinematicEstimateKey(['a', 'c'], SIZE)],
    ['a shot more', cinematicEstimateKey(['a', 'b', 'c'], SIZE)],
    ['the width', cinematicEstimateKey(['a', 'b'], { ...SIZE, width: 3840 })],
    ['the height', cinematicEstimateKey(['a', 'b'], { ...SIZE, height: 1920 })],
    ['the capture scale', cinematicEstimateKey(['a', 'b'], { ...SIZE, captureScale: 2 })],
    ['the rate', cinematicEstimateKey(['a', 'b'], { ...SIZE, fps: 60 })],
    ['motion blur', cinematicEstimateKey(['a', 'b'], { ...SIZE, motionBlur: { shutter: 180 } })],
  ]) assert.notEqual(other, k, what)
  // no host key for some shot: nothing is remembered
  assert.equal(cinematicEstimateKey(null, SIZE), null)
  assert.equal(cinematicEstimateKey([], SIZE), null)
})

test('§845: timed frames are remembered by key and read back; a frame-range change answers from them times its frames', () => {
  const dir = scratch()
  try {
    const file = join(dir, 'render', CINEMATIC_ESTIMATES_FILE)
    const timed = [{ frame: 0, ms: 18000, peakBytes: 9e9 }, { frame: 180, ms: 22000, peakBytes: 9.5e9 }]
    assert.equal(rememberedEstimate(file, 'k1'), null, 'nothing yet')
    rememberEstimate(file, 'k1', timed)
    assert.deepEqual(rememberedEstimate(file, 'k1'), timed)
    assert.equal(rememberedEstimate(file, 'k2'), null, 'another key')
    assert.equal(rememberedEstimate(file, null), null, 'no key')
    // the project now has 600 cinematic frames instead of 360: the same per-frame time, times 600
    const e = cinematicEstimate({ frames: 600, shots: 2 }, rememberedEstimate(file, 'k1'))
    assert.equal(e.secondsPerFrame, 20)
    assert.equal(e.seconds, 12000)
    assert.equal(cinematicMemory(rememberedEstimate(file, 'k1'), 16 * 2 ** 30).verdict, 'fits')
    // nothing timed is never remembered
    rememberEstimate(file, 'k3', [])
    assert.equal(rememberedEstimate(file, 'k3'), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('§845: the file keeps the newest 16 keys, and a broken file is read as none and replaced', () => {
  const dir = scratch()
  try {
    const file = join(dir, CINEMATIC_ESTIMATES_FILE)
    for (let i = 0; i < 20; i++) rememberEstimate(file, `k${i}`, [{ frame: 0, ms: 1000 + i }], 1000 + i)
    const kept = Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries)
    assert.equal(kept.length, 16)
    assert.equal(rememberedEstimate(file, 'k3'), null, 'the oldest go')
    assert.deepEqual(rememberedEstimate(file, 'k19'), [{ frame: 0, ms: 1019 }])
    writeFileSync(file, '{not json')
    assert.equal(rememberedEstimate(file, 'k19'), null)
    rememberEstimate(file, 'k20', [{ frame: 0, ms: 5 }])
    assert.deepEqual(rememberedEstimate(file, 'k20'), [{ frame: 0, ms: 5 }])
    // an entry with no usable time is none
    writeFileSync(file, JSON.stringify({ v: 1, entries: { bad: { timed: [{ frame: 0, ms: 0 }] } } }))
    assert.equal(rememberedEstimate(file, 'bad'), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("§845: the host's estimateKey for every cinematic shot, or null when any shot has none", async () => {
  const dir = scratch()
  try {
    const host = (name, body) => {
      const f = join(dir, `${name}.mjs`)
      writeFileSync(f, `export const version = 'h1'\nexport function cacheKey() { return 'c' }\nexport async function captureChunk() {}\n${body}`)
      return { [SCENE3D_NATIVE_ENV]: f }
    }
    const specs = [spec('a', 90, { props: { k: 'A' } }), { id: 'captions', frameCount: 900 }, spec('b', 30, { props: { k: 'B' } })]
    const keyed = host('keyed', "export function estimateKey(job) { return 'key-' + job.props.k }")
    assert.deepEqual(await estimateKeysOf(specs, keyed), ['key-A', 'key-B'])
    assert.equal(await estimateKeysOf([{ id: 'x', frameCount: 9 }], keyed), null, 'no cinematic shot')
    assert.equal(await estimateKeysOf(specs, host('older', '')), null, 'a host without estimateKey')
    assert.equal(await estimateKeysOf(specs, host('partial', "export function estimateKey(job) { return job.props.k === 'B' ? '' : 'x' }")), null)
    assert.equal(await estimateKeysOf(specs, host('throws', "export function estimateKey() { throw new Error('no') }")), null)
    assert.equal(await estimateKeysOf(specs, {}), null, 'no host configured')
    assert.equal(await estimateKeysOf(specs, { [SCENE3D_NATIVE_ENV]: join(dir, 'missing.mjs') }), null, 'a host that fails to load')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// §845: a quarter-size test frame (960x540 of 1920x1080) as a §845 host reports it.
const quarter = (frame, renderMs, extra = {}) => ({
  frame, ms: renderMs + 800, renderMs, denoiseMs: 500, splitMs: 0, cardsMs: 0, writeMs: 100, updateMs: 200,
  width: 960, height: 540, fullWidth: 1920, fullHeight: 1080, samples: 64, subframes: 1,
  chunk: { packageMs: 4000, sampleMs: 500, packageSamples: 2, loadMs: 1500, meterMs: 19000, bendsMs: 1000, radius: 3 }, ...extra,
})
const SHOTS = [
  { id: 'a', from: 0, to: 240, frames: 240, chunks: [[0, 120], [120, 240]] },
  { id: 'b', from: 0, to: 60, frames: 60, chunks: [[0, 60]] },
]

test('§845: the test draws a quarter of the pixels at the export\'s samples', () => {
  assert.equal(CINEMATIC_TEST_SCALE, 0.5)
})

test("§845: the export's shots are its cinematic specs' windows, cut into the export's own chunks", () => {
  const specs = [spec('a', 300, { scene3d: true }), { id: 'captions', frameCount: 900 }, spec('b', 300, { scene3d: true, frameFrom: 100, frameTo: 160 })]
  const shots = cinematicShots(specs, { chunk: (segs, cfg) => chunkJobs(segs, { ...cfg, userConfig: {} }) })
  assert.deepEqual(shots.map((s) => [s.id, s.from, s.to, s.frames]), [['a', 0, 300, 300], ['b', 100, 160, 60]])
  assert.deepEqual(shots[0].chunks, [[0, 120], [120, 240], [240, 300]], 'a 3D shot is cut at 120 frames')
  assert.deepEqual(shots[1].chunks, [[100, 120], [120, 160]], 'a window is cut on its shot\'s own grid')
})

test('§845: the price: frames at the export\'s pixels, chunks with their neighbours, a meter per shot', () => {
  const p = cinematicPrice(SHOTS, [quarter(0, 3000), quarter(120, 4000, { denoiseMs: 600, writeMs: 100 })])
  // a frame: (render + denoise + split + cards + write) x 4 (pixels) + its update: 14600 and 19000 ms, mean 16800
  assert.equal(p.frameMs, 16800)
  // a chunk: its package less its two page steps (4000 - 2 x 500), and the renderer's load
  assert.equal(p.chunkMs, 4500)
  assert.equal(p.oneOffMs, 20000)
  assert.equal(p.chunks, 3)
  // 123 + 123 + 60: each chunk renders 3 neighbours either side, never past its shot
  assert.equal(p.renderedFrames, 306)
  // 2 shots x 20000 + 3 chunks x 4500 + 306 frames x (frame + one 500 ms page step)
  assert.equal(p.ms, 40000 + 13500 + 306 * 17300)
  assert.equal(p.lowerMs, 40000 + 13500 + 306 * 15100)
  assert.equal(p.upperMs, 40000 + 13500 + 306 * 19500)
})

test('§845: a fire shot\'s own split denoise is priced as pixels; no motion filter renders no neighbours', () => {
  const plain = cinematicPrice(SHOTS, [quarter(0, 3000)])
  const split = cinematicPrice(SHOTS, [quarter(0, 3000, { denoiseMs: 0, splitMs: 700 })])
  assert.equal(split.frameMs - plain.frameMs, (700 - 500) * 4)
  const noFilter = cinematicPrice(SHOTS, [quarter(0, 3000, { chunk: { ...quarter(0, 0).chunk, radius: 0 } })])
  assert.equal(noFilter.renderedFrames, 300)
})

test('§845: an older host (no breakdown) is not priced, and the answer falls back to frames x the mean test frame', () => {
  assert.equal(cinematicPrice(SHOTS, [{ frame: 0, ms: 18000 }, { frame: 120, ms: 22000 }]), null)
  assert.equal(cinematicPrice([], [quarter(0, 3000)]), null)
  const a = cinematicAnswer({ frames: 300, shots: 2 }, SHOTS, [{ frame: 0, ms: 18000 }, { frame: 120, ms: 22000 }])
  assert.equal(a.seconds, 6000)
  assert.equal(a.price, undefined)
  const b = cinematicAnswer({ frames: 300, shots: 2 }, SHOTS, [quarter(0, 3000), quarter(120, 4000, { denoiseMs: 600 })], 64 * 2 ** 30)
  assert.equal(b.seconds, Math.round((40000 + 13500 + 306 * 17300) / 1000))
  assert.equal(b.lowerSeconds, Math.round((40000 + 13500 + 306 * 15100) / 1000))
  assert.equal(b.secondsPerFrame, 16.8)
  assert.deepEqual(b.price, { frameMs: 16800, chunkMs: 4500, oneOffMs: 20000, chunks: 3, renderedFrames: 306 })
  assert.deepEqual(b.testFrames, [{ frame: 0, ms: 3800 }, { frame: 120, ms: 4800 }])
})

test("§845: the memory verdict is taken at the export's size: each pixel not drawn adds to the peak and the GPU's", () => {
  const extra = (1920 * 1080 - 960 * 540) * CINEMATIC_BYTES_PER_PIXEL
  const [m] = memoryAtExportSize([quarter(0, 3000, { peakBytes: 6e9, gpuBytes: 2e9, gpuLimitBytes: 30e9 })])
  assert.equal(m.peakBytes, 6e9 + extra)
  assert.equal(m.gpuBytes, 2e9 + extra)
  assert.equal(m.gpuLimitBytes, 30e9)
  // a full-size report, or one without sizes, is as it came
  assert.deepEqual(memoryAtExportSize([{ frame: 0, ms: 1, peakBytes: 6e9 }]), [{ frame: 0, ms: 1, peakBytes: 6e9 }])
  const full = quarter(0, 1, { width: 1920, height: 1080, peakBytes: 6e9 })
  assert.equal(memoryAtExportSize([full])[0].peakBytes, 6e9)
  // a quarter-size peak just under 0.9 of 16 GB is slow at the export's size once the missing pixels count
  const GB = 2 ** 30
  const near = quarter(0, 1, { peakBytes: 14.3 * GB })
  assert.equal(cinematicMemory([near], 16 * GB).verdict, 'fits')
  assert.equal(cinematicMemory(memoryAtExportSize([near]), 16 * GB).verdict, 'slow')
})

test("§845: the host's report reaches the test with its breakdown, sizes and chunk times, and nothing else", () => {
  const heard = []
  const off = onCinematicFrame((f) => heard.push(f))
  reportCinematicFrame('s9', {
    ...quarter(4, 3000), peakBytes: 5e9, junk: 'x', renderMs: 3000, denoiseMs: -1, width: 0,
    chunk: { ...quarter(0, 0).chunk, junk: 1, loadMs: 'slow' },
  })
  off()
  const { chunk, ...f } = heard[0]
  assert.deepEqual(f, { id: 's9', frame: 4, ms: 3800, peakBytes: 5e9, renderMs: 3000, splitMs: 0, cardsMs: 0, writeMs: 100, updateMs: 200, height: 540, fullWidth: 1920, fullHeight: 1080, samples: 64, subframes: 1 })
  assert.deepEqual(chunk, { packageMs: 4000, sampleMs: 500, packageSamples: 2, meterMs: 19000, bendsMs: 1000, radius: 3 })
})

// §845 (88): §777's Export-off lines, kept exact. 16 GiB: the peak's line is 1.2 x 16 GiB; the quarter-size test misses
// 1920 x 1080 - 960 x 540 pixels, each CINEMATIC_BYTES_PER_PIXEL more at the export's size, give or take the error.
const GiB = 2 ** 30
const TOTAL = 16 * GiB
const MISSING = 1920 * 1080 - 960 * 540
const LINE = TOTAL * CINEMATIC_MEMORY_BANDS.slow
const MARGIN = MISSING * CINEMATIC_BYTES_PER_PIXEL_ERROR
const EXTRA = MISSING * CINEMATIC_BYTES_PER_PIXEL
const atPeak = (exportPeak, extra = {}) => quarter(0, 1, { peakBytes: exportPeak - EXTRA, ...extra })

test("§845: memory clear of §777's line by more than the slope's error is judged from the quarter-size test", () => {
  assert.equal(memoryNeedsFullFrame([atPeak(LINE - MARGIN - 1)], TOTAL), false, 'clear below: fits or slow, from the test')
  assert.equal(memoryNeedsFullFrame([atPeak(LINE + MARGIN + 1)], TOTAL), false, 'clear above: too_big, from the test')
  assert.equal(cinematicMemory(memoryAtExportSize([atPeak(LINE + MARGIN + 1)]), TOTAL).verdict, 'too_big')
  assert.equal(memoryNeedsFullFrame([atPeak(6 * GiB)], TOTAL), false)
})

test("§845: memory within the slope's error of §777's peak line or the GPU's limit needs a full-size frame", () => {
  assert.equal(memoryNeedsFullFrame([atPeak(LINE - MARGIN + 1)], TOTAL), true, 'just under the line')
  assert.equal(memoryNeedsFullFrame([atPeak(LINE + MARGIN - 1)], TOTAL), true, 'just over the line')
  const limit = 10.7 * GiB
  const gpu = (exportGpu) => atPeak(6 * GiB, { gpuBytes: exportGpu - EXTRA, gpuLimitBytes: limit })
  assert.equal(memoryNeedsFullFrame([gpu(limit + MARGIN - 1)], TOTAL), true, 'the GPU part near its limit')
  assert.equal(memoryNeedsFullFrame([gpu(limit - MARGIN - 1)], TOTAL), false, 'the GPU part clear of its limit')
  // a report drawn at full size (the full-size frame itself), or one without sizes, never needs another
  assert.equal(memoryNeedsFullFrame([quarter(0, 1, { width: 1920, height: 1080, peakBytes: LINE })], TOTAL), false)
  assert.equal(memoryNeedsFullFrame([{ frame: 0, ms: 1, peakBytes: LINE }], TOTAL), false)
})

test('§845: a full-size frame decides the verdict on its measured peak, and is remembered with the test', () => {
  const near = atPeak(LINE - 1)
  const fullFrame = quarter(0, 1, { width: 1920, height: 1080, peakBytes: LINE + 1 })
  assert.equal(cinematicAnswer({ frames: 300, shots: 2 }, SHOTS, [near], TOTAL).memory.verdict, 'slow', 'extrapolated')
  assert.equal(cinematicAnswer({ frames: 300, shots: 2 }, SHOTS, [near], TOTAL, [fullFrame]).memory.verdict, 'too_big', 'measured')
  const dir = scratch()
  try {
    const file = join(dir, CINEMATIC_ESTIMATES_FILE)
    rememberEstimate(file, 'k', [near], 1, [fullFrame])
    assert.deepEqual(rememberedEntry(file, 'k'), { timed: [near], full: [fullFrame] })
    rememberEstimate(file, 'k2', [near])
    assert.deepEqual(rememberedEntry(file, 'k2'), { timed: [near], full: null })
    assert.equal(rememberedEntry(file, 'none'), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
