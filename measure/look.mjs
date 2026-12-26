// What does it cost to look where an overlay draws, and what does knowing it save? Generated footage and text only.
// usage: ENGINE=<checkout>/montaj_assets/render [SCALES=1,2] node look.mjs <work folder>
import cp, { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, openSync, closeSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import os from 'node:os'

const R = resolve(process.env.ENGINE), W = resolve(process.argv[2]), FF = process.env.MONTAJ_FFMPEG
const say = (...a) => console.log('RESULT', a.join(' | '))
const f1 = (x) => x.toFixed(1), f2 = (x) => x.toFixed(2), median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1]
mkdirSync(join(W, 'ws', 'p', 'overlays'), { recursive: true }); process.env.MONTAJ_WORKSPACE_DIR = join(W, 'ws')

// ---- the chunk's own ffmpeg: what it is sent is kept, what it used is read
let keep = null, used = 0
const realSpawn = cp.spawn
cp.spawn = function (cmd, args, ...rest) {
  if (!/ffmpeg(\.exe)?$/i.test(String(cmd))) return realSpawn.call(this, cmd, args, ...rest)
  const child = realSpawn.call(this, cmd, ['-benchmark', ...args], ...rest)
  let tail = ''
  child.stderr?.on('data', (d) => { tail = (tail + d).slice(-6000) })
  child.on('close', () => { const t = /bench: utime=([\d.]+)s stime=([\d.]+)s/.exec(tail); if (t) used += +t[1] + +t[2] })
  if (keep && args.includes('image2pipe')) { const file = keep, w = child.stdin.write.bind(child.stdin); child.stdin.write = (b, ...r) => { appendFileSync(file, b); return w(b, ...r) } }
  return child
}
syncBuiltinESMExports()
const imp = (f) => import(pathToFileURL(join(R, f)).href)
const E = {}
for (const f of ['bundle.js', 'renderer.js', 'caption-spec.js', 'encode-segment.js', 'compose.js', 'slice-run.js', 'hdr-graphics.js', 'render.js']) Object.assign(E, await imp(f))

function ff(args, input) {
  const t = Date.now(), stdin = input ? openSync(input, 'r') : 'ignore'
  const r = spawnSync(FF, ['-hide_banner', '-benchmark', ...args], { encoding: 'utf8', maxBuffer: 512e6, timeout: 900e3, stdio: [stdin, 'pipe', 'pipe'] })
  if (input) closeSync(stdin)
  if (r.status !== 0) throw new Error(`ffmpeg ${r.status}: ${r.stderr.slice(-2500)}\n${args.join(' ').slice(0, 3000)}`)
  const b = [...r.stderr.matchAll(/bench: utime=([\d.]+)s stime=([\d.]+)s/g)].pop()
  return { cpu: +b[1] + +b[2], wall: (Date.now() - t) / 1000, out: r.stdout, err: r.stderr }
}

const FONT = "fontFamily: 'Arial, sans-serif'"
const KINDS = {
  lower: `export default function A({ frame, fps }) { const s = spring({ frame, fps, stiffness: 180, damping: 22 })
    return <div style={{ position: 'absolute', left: 80, bottom: 420, opacity: interpolate(frame, [0, 8], [0, 1], { extrapolateRight: 'clamp' }), transform: \`translateX(\${interpolate(s, [0, 1], [-30, 0])}px)\`, background: '#fff', color: '#111', borderRadius: 18, padding: '26px 40px', boxShadow: '0 12px 20px rgba(0,0,0,.35)', ${FONT}, fontSize: 54, fontWeight: 700 }}>
      <div>The garden opens at seven</div><div style={{ fontSize: 34, opacity: 0.7 }}>behind the old station</div></div> }`,
  slide: `export default function A({ frame, fps }) { const s = spring({ frame, fps, stiffness: 180, damping: 22 })
    return <div style={{ position: 'absolute', left: 80, bottom: 420, transform: \`translateX(\${interpolate(s, [0, 1], [-900, 0])}px)\`, background: '#fff', color: '#111', padding: '26px 40px', ${FONT}, fontSize: 54 }}>The garden opens at seven</div> }`,
  bar: `export default function A() { return <div style={{ position: 'absolute', left: 0, right: 0, bottom: 300, height: 180, background: 'rgba(10,20,40,.8)', color: '#fff', ${FONT}, fontSize: 64, lineHeight: '180px', textAlign: 'center' }}>The garden opens at seven</div> }`,
  title: `export default function A({ frame, fps }) { return <div style={{ position: 'absolute', top: 260, left: 90, width: 900, textAlign: 'center', color: '#ffe14d', opacity: interpolate(frame, [0, 10], [0, 1], { extrapolateRight: 'clamp' }), textShadow: '0 6px 24px rgba(0,0,0,.6)', ${FONT}, fontWeight: 800, fontSize: 110, lineHeight: 1.05 }}>Before the rain starts</div> }`,
  card: `export default function A({ frame, fps }) { const s = spring({ frame, fps, stiffness: 120, damping: 18 })
    return <div style={{ position: 'absolute', left: 140, top: 520, width: 800, height: 880, transform: \`scale(\${interpolate(s, [0, 1], [0.8, 1])})\`, borderRadius: 48, background: 'linear-gradient(160deg,#20304acc,#0b1220cc)', boxShadow: '0 30px 90px rgba(0,0,0,.5)' }} /> }`,
  vignette: `export default function A() { return <div style={{ position: 'absolute', inset: 0, background: 'radial-gradient(ellipse at center, rgba(0,0,0,.02) 40%, rgba(0,0,0,.6) 100%)' }} /> }`,
  late: `export default function A({ frame, duration }) { return frame < 30 ? <div /> : <div style={{ position: 'absolute', left: 200, top: 900, color: '#fff', ${FONT}, fontSize: 80 }}>then this</div> }`,
}
const TEXT = 'the small garden behind the old station opens at seven and the first people to arrive are always the ones with the longest list'.split(' ')
function track(seconds) {
  const segs = []; let t = 0.1, i = 0
  while (t < seconds - 0.2) { const words = [], start = t; for (let k = 0; k < 4 && t < seconds; k++, i++) { const word = TEXT[i % TEXT.length], d = 0.16 + 0.035 * word.length; words.push({ word, start: +t.toFixed(3), end: +(t + d).toFixed(3) }); t += d } segs.push({ id: `c${segs.length}`, start: +start.toFixed(3), end: +t.toFixed(3), text: words.map((w) => w.word).join(' '), words }); if (segs.length % 2 === 0) t += 0.35 }
  return segs
}
say('machine', process.platform, process.arch, `${os.cpus().length} processors ${os.cpus()[0]?.model}`, `node ${process.version}`, `load ${f1(os.loadavg()[0])}`)
// The look on a branch of its own: the pictures that are kept go the way they went. And the same with the colours converted once for both.
const LOOKS = { look: 'split[o][l];[l]format=rgba,alphaextract,bbox=min_val=0,nullsink;[o]null', 'look after the conversion': 'format=yuva420p,split[o][l];[l]alphaextract,bbox=min_val=0,nullsink;[o]null' }
const worker = await E.launchWorkerBrowser({ needsGoogleFonts: false, gpuCompositing: false })
const session = await worker.browser.target().createCDPSession(), seen = new Map()
const browser = async () => { for (const p of (await session.send('SystemInfo.getProcessInfo')).processInfo) seen.set(p.id, Math.max(seen.get(p.id) ?? 0, p.cpuTime)); return [...seen.values()].reduce((a, b) => a + b, 0) }

for (const scale of (process.env.SCALES || '1,2').split(',').map(Number)) {
  const width = 1080, height = 1920, VW = width * scale, VH = height * scale, N = scale === 1 ? 90 : 45, fps = 30, tag = scale === 1 ? '1080x1920' : '2160x3840'
  // footage: SDR and HLG, a clip that ffprobe calls what it is meant to be
  const clips = {}
  for (const [space, trc, set, pix] of [['sdr_bt709', 'bt709', 'color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv', 'yuv420p'], ['hdr_hlg', 'arib-std-b67', 'color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv', 'yuv420p10le']]) {
    const src = join(W, `clip-${space}-${scale}.mp4`)
    ff(['-y', '-f', 'lavfi', '-i', `testsrc2=s=${VW}x${VH}:r=${fps},noise=alls=10:allf=t,format=${pix},setparams=${set}`, '-f', 'lavfi', '-i', 'sine=f=220:r=48000', '-t', String(N / fps + 1),
      '-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '26', '-x265-params', 'keyint=30:min-keyint=30:log-level=error', '-tag:v', 'hvc1', '-c:a', 'aac', src])
    const said = spawnSync(process.env.MONTAJ_FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=color_transfer,pix_fmt', '-of', 'csv=p=0', src], { encoding: 'utf8' }).stdout.trim()
    if (!said.includes(trc)) throw new Error(`the clip is ${said}, not ${trc}`)
    clips[space] = src
  }
  for (const kind of [...Object.keys(KINDS), 'captions']) {
    const id = `${kind}-${scale}`
    let componentPath = join(W, 'ws', 'p', 'overlays', `${kind}.jsx`), props = {}
    if (kind === 'captions') ({ componentPath, props } = E.captionOverlayFields({ style: 'word-by-word', segments: track(N / fps) }))
    else writeFileSync(componentPath, KINDS[kind])
    const b = await E.bundleComponent({ componentPath, props, fps, durationFrames: N, width, height, googleFonts: [], projectDir: join(W, 'ws', 'p') })
    const job = { id, componentPath, props, htmlPath: b.htmlPath, workDir: b.workDir, boundary: b.boundary, needsGoogleFonts: false, propsCache: new Map(), fps, width, height, captureScale: scale, frameCount: N, startSeconds: 0, endSeconds: N / fps,
      outputPath: join(W, `${id}.mkv`), opaque: false, subframes: 1, sdrMaster: true, frameStart: 0, frameEnd: N, chunkIndex: 0, totalChunks: 1 }
    const pipe = join(W, `${id}.pipe`); rmSync(pipe, { force: true })
    keep = pipe; used = 0
    const c0 = await browser(), n0 = process.cpuUsage(), t0 = Date.now()
    const { webmPath: CAP } = await E.renderChunk(worker, job, { threads: 2 })
    const clock = (Date.now() - t0) / 1000, n = process.cpuUsage(n0), chrome = await browser() - c0
    keep = null
    E.cleanupBundle(b.workDir)

    // ---- the look: the chunk's ffmpeg on the very same pictures, as it is and with the look, forwards and backwards
    const V = { plain: E.chunkEncodeArgs(job, join(W, 'plain.mkv'), { threads: 2 }) }
    Object.entries(LOOKS).forEach(([k, vf], i) => { V[k] = E.chunkEncodeArgs(job, join(W, `look${i}.mkv`), { threads: 2 }); V[k].splice(V[k].indexOf('pipe:0') + 1, 0, '-vf', vf) })
    const cost = Object.fromEntries(Object.keys(V).map((k) => [k, []])), err = {}
    for (let round = 0; round < 3; round++) for (const keys of [Object.keys(V), Object.keys(V).reverse()]) for (const v of keys) { const r = ff(V[v], pipe); cost[v].push(r.cpu / N * 1000); err[v] = r.err }
    const md5 = (f) => ff(['-i', f, '-map', '0:v:0', '-c', 'copy', '-f', 'framemd5', '-']).out.split('\n').filter((l) => l && l[0] !== '#').join('\n')
    const same = [join(W, 'plain.mkv'), join(W, 'look0.mkv'), join(W, 'look1.mkv')].map(md5).every((x) => x === md5(CAP))
    const read = (e) => e.split(/\r?\n|\r/).filter((l) => /Parsed_bbox/.test(l)).map((l) => / n:\d+ pts:\d+ pts_time:[\d.]+(?: x1:(\d+) x2:(\d+) y1:(\d+) y2:(\d+) w:\d+ h:\d+ crop=\S+ drawbox=\S+)?\s*$/.exec(l))
    const lines = read(err.look), unread = lines.filter((x) => !x).length, drawn = lines.filter((x) => x?.[1] !== undefined).map((x) => [+x[1], +x[3], +x[2], +x[4]])
    const u = drawn.length ? drawn.reduce((a, d) => [Math.min(a[0], d[0]), Math.min(a[1], d[1]), Math.max(a[2], d[2]), Math.max(a[3], d[3])]) : null
    const lo = (v) => Math.floor(Math.max(0, v - 16) / 16) * 16, hi = (v, max) => Math.min(max, Math.ceil((v + 17) / 16) * 16)
    const a = u ? { x: lo(u[0]), y: lo(u[1]), w: hi(u[2], VW) - lo(u[0]), h: hi(u[3], VH) - lo(u[1]) } : { x: 0, y: 0, w: 16, h: 16 }
    const share = a.w * a.h / (VW * VH), sides = u ? [u[0] === 0 && 'left', u[1] === 0 && 'top', u[2] === VW - 1 && 'right', u[3] === VH - 1 && 'bottom'].filter(Boolean) : []
    const show = (k) => `${f2(median(cost[k]))} (${f2(Math.min(...cost[k]))} to ${f2(Math.max(...cost[k]))})`
    say(tag, kind, 'capture', `browser ${f1(chrome / N * 1000)} node ${f1((n.user + n.system) / 1000 / N)} ffmpeg ${f1(used / N * 1000)} ms a frame, clock ${f1(clock / N * 1000)}`, `picture ${f1(statSync(pipe).size / N / 1000)} kB`)
    say(tag, kind, 'the look', `ffmpeg as it is ${show('plain')}`, `with the look ${show('look')} ms a frame`, `COSTS ${f2(median(cost.look) - median(cost.plain))}`, `after the conversion ${show('look after the conversion')}, costs ${f2(median(cost['look after the conversion']) - median(cost.plain))}`,
      `lines ${lines.length} of ${N}, unreadable ${unread}, empty ${N - drawn.length}`, `same files ${same}`, `both ways say the same ${JSON.stringify(read(err.look).map((x) => x?.slice(1))) === JSON.stringify(read(err['look after the conversion']).map((x) => x?.slice(1)))}`)
    say(tag, kind, 'drawn', u ? `x ${u[0]}-${u[2]} y ${u[1]}-${u[3]}` : 'nothing', `cut ${a.w}x${a.h} at ${a.x},${a.y}: ${f1(share * 100)} % of the picture`, sides.length ? `touches ${sides.join(', ')}` : 'touches no edge')

    // ---- what it saves: the capture laid on a clip, whole and cut to the area
    for (const space of ['sdr_bt709', 'hdr_hlg']) {
      const src = clips[space]
      if (space !== 'sdr_bt709') E.graphicsToHdrChain(space, { input: 'capture', write: true })
      const geo = E.probeVideoGeometry(src), item = { id: 'v', type: 'video', src, start: 0, end: N / fps, inPoint: 0, outPoint: N / fps, sourceDuration: N / fps + 1, scale: 1, offsetX: 0, offsetY: 0 }
      const p = { version: '0.2', id: 'x', status: 'draft', projectType: 'video', name: 'x', settings: { resolution: [VW, VH], fps, colorSpace: space }, tracks: [[item], [{ id: kind, type: 'overlay', src: componentPath, start: 0, end: N / fps, opaque: false, props: {} }]], audio: { tracks: [] } }
      const file = join(W, 'p.json'); writeFileSync(file, JSON.stringify(p))
      const l = E.loadRenderProject(file), specs = E.collectPuppeteerSegments(l.projectJson, l.fps, l.renderWidth, l.renderHeight, W), { imageItems, videoItems } = E.collectAllItems(l.projectJson)
      E.stampSourceProbes(videoItems, new Map()); for (const it of videoItems) Object.assign(it, { probedWidth: geo.width, probedHeight: geo.height, probedAlpha: geo.alpha, probedPixFmt: geo.pixFmt })
      const ds = E.plannedDescriptors(specs); for (const d of ds) d.webmPath = CAP
      const plan = await E.planCompose({ projectJson: l.projectJson, puppeteerSegments: ds, imageItems, videoItems, outputPath: join(W, 'final.mp4'), videoWidth: VW, videoHeight: VH, colorSpace: space, masterGainDb: 0 })
      const parts = plan.groups.flatMap((g) => g.parts); for (const q of parts) q.colorSpace = plan.projectColorSpace
      if (parts.length !== 1) throw new Error(`${parts.length} pieces`)
      const whole = (await E.encodeSegment(parts[0], join(W, 'piece.mp4'), { _dryRun: true })).args, g = whole.indexOf('-filter_complex') + 1
      let t = whole[g]
      if (!new RegExp(`\\[ovfmt\\d+\\]scale=${VW}:${VH}[:,]`).test(t) || !/\[ovsc\d+\]overlay=x=0:y=0:/.test(t)) throw new Error('the graph is not what this script expects: ' + t)
      t = t.replace(/\[ovfmt(\d+)\]scale=\d+:\d+/, `[ovfmt$1]crop=${a.w}:${a.h}:${a.x}:${a.y},scale=${a.w}:${a.h}`).replace(/\[ovsc(\d+)\]overlay=x=0:y=0:/, `[ovsc$1]overlay=x=${a.x}:y=${a.y}:`)
      const cut = whole.slice(); cut[g] = t
      const nul = (x) => [...x.slice(0, x.indexOf('-c:a')), '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', '-c:v', 'wrapped_avframe', '-f', 'null', '-']
      const sums = (x) => { const i = x.indexOf('-map'), j = x.indexOf('-map', i + 1); return ff([...x.slice(0, i + 2), '-c:v', 'rawvideo', '-f', 'framemd5', '-', ...(j > 0 ? ['-map', x[j + 1], '-f', 'null', '-'] : [])]).out.split('\n').filter((y) => y && y[0] !== '#').map((y) => y.split(',').pop().trim()) }
      const s1 = sums(whole), s2 = sums(cut), alike = s1.filter((x, i) => x === s2[i]).length
      const c = { whole: [], cut: [] }
      for (let round = 0; round < 2; round++) for (const v of ['whole', 'cut', 'cut', 'whole']) c[v].push(ff(nul(v === 'whole' ? whole : cut)).cpu / N * 1000)
      say(tag, kind, `laid on, ${space}`, `whole ${f1(median(c.whole))}`, `cut ${f1(median(c.cut))} ms a frame`, `SAVES ${f1(median(c.whole) - median(c.cut))}`, `same pictures ${alike} of ${s1.length} and ${s2.length}`)
    }
    rmSync(pipe, { force: true })
  }
}
await worker.close()
say('done', `load ${f1(os.loadavg()[0])}`)
process.exit(0)
