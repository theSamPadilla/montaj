// usage: node chunk.mjs <checkout> <scale> <style> <frames> <keep.mkv>   One chunk of captions through the checkout's own engine:
// (a style with "@apart": two captions at once, one at the top and one at the bottom, which is only known once the page has stepped through the chunk)
// a line "COST {json}" with what the chunk alone cost (without starting the browser and building the page), and its file.
import { copyFileSync } from 'node:fs'
import * as L from './lib.mjs'
const [dir, scaleArg, name, framesArg, keep] = process.argv.slice(2), [style, apart] = name.split('@')
const SCALE = scaleArg === '4/3' ? 4 / 3 : Number(scaleArg), FR = Number(framesArg)
const E = await L.engine(dir)
const job = await L.makeJob(E, { style, segments: [...L.track(FR / 30 + 1), ...(apart ? L.track(FR / 30 + 1, { lane: 1, offsetY: -62 }).map((s) => ({ ...s, id: `b${s.id}` })) : [])], frames: FR, scale: SCALE })
const worker = await E.launchWorkerBrowser({ needsGoogleFonts: true, gpuCompositing: false })
const chrome = await L.chromeMeter(worker)
const c0 = await chrome(), n0 = process.cpuUsage(), w0 = { ...E.wire }, t0 = performance.now()
let frames = 0
const { webmPath } = await E.renderChunk(worker, job, { threads: 2, onFrame: () => frames++ })
const clock = (performance.now() - t0) / 1000, n = process.cpuUsage(n0), browser = (await chrome()) - c0, node = (n.user + n.system) / 1e6
if (frames !== FR) throw new Error(`${frames} of ${FR} frames counted`)
copyFileSync(webmPath, keep)
await worker.close()
E.cleanupBundle(job.workDir)
console.log('COST ' + JSON.stringify({ chunk_cpu: browser + node + L.ff.cpu, browser, node, ffmpeg: L.ff.cpu, clock, calls: (E.wire.n - w0.n) / FR, mb: (E.wire.bytes - w0.bytes) / 1e6 }))
process.exit(0)
