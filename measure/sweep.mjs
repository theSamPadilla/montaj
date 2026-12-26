// Overlays made of random boxes, each laid on a noisy clip twice: whole, and cut to where ffmpeg says it is drawn on. Every frame must
// be the same. No browser: the pictures are made here and go through the engine's own arguments, from the PNG to the last filter
// before the encoder.
// usage: ENGINE=<checkout>/montaj_assets/render [SEE_THROUGH=1] node sweep.mjs <work folder> <cases> [seed]
// SEE_THROUGH: only SDR, and every overlay has an opacity, so ffmpeg puts two more conversions of its own between the cut and the film.
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import os from 'node:os'

const R = resolve(process.env.ENGINE), W = resolve(process.argv[2]), CASES = Number(process.argv[3] || 60), FF = process.env.MONTAJ_FFMPEG, SEE = process.env.SEE_THROUGH === '1'
mkdirSync(W, { recursive: true })
const imp = (f) => import(pathToFileURL(join(R, f)).href)
const { chunkEncodeArgs } = await imp('renderer.js'), { drawnIn, cutTo } = await imp('drawn-area.js'), { encodeSegment } = await imp('encode-segment.js')
const { planSegments } = await imp('segment-plan.js'), { graphicsLutPath } = await imp('hdr-graphics.js')

let s = Number(process.argv[4] || 1)
const rnd = () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1)), pick = (a) => a[int(0, a.length - 1)], chance = (p) => rnd() < p
function ff(args, input) {
  const r = spawnSync(FF, args, { input, maxBuffer: 1e9, timeout: 600e3 })
  if (r.status !== 0) throw new Error(`ffmpeg ${r.status ?? r.signal ?? r.error}: ${String(r.stderr).slice(-2500)}\n${args.join(' ').slice(0, 2500)}`)
  return r
}
const SPACES = { sdr_bt709: ['yuv420p', 'color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv', 'bt709'], hdr_hlg: ['yuv420p10le', 'color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv', 'arib-std-b67'], hdr_pq: ['yuv420p10le', 'color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv', 'smpte2084'] }
const clips = new Map()
function clip(w, h, fps, space) {
  const key = `${w}x${h}-${fps}-${space}`
  if (!clips.has(key)) {
    const [pix, set, trc] = SPACES[space], out = join(W, `${key}.mkv`)
    ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${w}x${h}:r=${fps},noise=alls=20:allf=t,format=${pix},setparams=${set}`, '-frames:v', '6', '-c:v', 'ffv1', out])
    const said = spawnSync(process.env.MONTAJ_FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=color_transfer', '-of', 'csv=p=0', out], { encoding: 'utf8' }).stdout.trim()
    if (said !== trc) throw new Error(`the clip is ${said}, not ${trc}`)
    clips.set(key, out)
  }
  return clips.get(key)
}

/** One frame: what is drawn, and the box around it. */
function picture(w, h, kind, at) {
  const px = Buffer.alloc(w * h * 4), box = { x0: Infinity, y0: Infinity, x1: 0, y1: 0 }
  if (kind === 'nothing') return { px, box: null }
  if (kind === 'one faint pixel') at = { x: at.x, y: at.y, w: 1, h: 1 }
  const [r, g, b] = [int(0, 255), int(0, 255), int(0, 255)]
  for (let y = at.y; y < at.y + at.h; y++) for (let x = at.x; x < at.x + at.w; x++) {
    let a = 255, c = [r, g, b]
    if (kind === 'one faint pixel') a = 1
    else if (kind === 'noise') { a = int(1, 255); c = [int(0, 255), int(0, 255), int(0, 255)] }
    else if (kind === 'soft') { const e = Math.min(x - at.x, y - at.y, at.x + at.w - 1 - x, at.y + at.h - 1 - y); a = Math.min(255, 1 + e * 7) }
    const o = (y * w + x) * 4
    px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = a
  }
  return { px, box: { x0: at.x, y0: at.y, x1: at.x + at.w, y1: at.y + at.h } }
}
/** Where two films differ, and by how much: for each plane the box of the pixels that do. */
function where(a, b, w, h, deep) {
  const raw = (x) => ff([...x.args, '-c:v', 'rawvideo', '-f', 'rawvideo', '-', ...x.rest]).stdout, A = raw(a), B = raw(b), step = deep ? 2 : 1, out = []
  const get = (buf, o) => (deep ? buf.readUInt16LE(o) : buf[o])
  let at = 0
  for (let f = 0; at < A.length && f < 4; f++) for (const [name, pw, ph] of [['Y', w, h], ['U', w / 2, h / 2], ['V', w / 2, h / 2]]) {
    let n = 0, most = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++, at += step) { const d = Math.abs(get(A, at) - get(B, at)); if (d) { n++; most = Math.max(most, d); x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y) } }
    if (n) out.push(`frame ${f} ${name} ${n} pixels by up to ${most}, x ${x0}-${x1} y ${y0}-${y1}`)
  }
  return out.slice(0, 6).join('; ')
}
const SIZES = [[1080, 1920], [1920, 1080], [1080, 1350], [1366, 768], [540, 960], [720, 1280], [854, 480]]
const tally = { cut: 0, whole: 0, 'nothing drawn': 0, 'HDR with an opacity': 0, left: 0, top: 0, right: 0, bottom: 0, 'left and right': 0, 'a corner': 0, 'all four': 0, 'laid on twice': 0 }, bad = []
console.log('RESULT machine |', process.platform, process.arch, os.cpus().length, os.cpus()[0]?.model)
const t0 = Date.now()
for (let n = 0; n < CASES; n++) {
  const big = n % 24 === 23, [w, h] = big ? pick([[2160, 3840], [3840, 2160]]) : pick(SIZES), fps = pick([24, 30, 60]), space = SEE ? 'sdr_bt709' : Object.keys(SPACES)[n % 3]
  const blur = !big && chance(0.15) ? 2 : 1, frames = big ? 2 : 3
  const side = (max) => (chance(0.3) ? int(1, 60) : int(1, Math.round(max * 0.6)))
  const at = () => { const bw = chance(0.1) ? w : side(w), bh = chance(0.05) ? h : side(h), place = (max, size) => (chance(0.2) ? 0 : chance(0.25) ? max - size : int(0, max - size)); return { x: place(w, bw), y: place(h, bh), w: bw, h: bh } }
  const kinds = Array.from({ length: frames }, () => pick(['noise', 'noise', 'soft', 'soft', 'flat', 'one faint pixel', 'nothing']))
  const first = at(), boxes = kinds.map((k, i) => (i && chance(0.5) ? at() : first))
  if (n % 16 === 5) { kinds[1] = 'flat'; boxes[1] = { x: 0, y: 0, w, h } }
  const pics = kinds.flatMap((k, i) => Array.from({ length: blur }, () => picture(w, h, k, boxes[i])))
  // Chrome writes a picture with nothing transparent as RGB.
  const pngs = pics.map(({ px }, i) => {
    let full = true
    for (let k = 3; k < px.length && full; k += 4) full = px[k] === 255
    return ff(['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-r', String(fps), '-i', 'pipe:0', ...(full ? ['-pix_fmt', 'rgb24'] : []), '-c:v', 'png', '-compression_level', '1', '-f', 'image2pipe', '-'], px).stdout
  })
  const mkv = join(W, 'cap.mkv'), job = { fps, opaque: false, subframes: blur, sdrMaster: true, frameStart: 0, frameEnd: frames }
  const said = String(ff(chunkEncodeArgs(job, mkv, { threads: 2, findDrawn: true }), Buffer.concat(pngs)).stderr), drawn = drawnIn(said, frames)
  const all = pics.map((p) => p.box).filter(Boolean), truth = { width: w, height: h, x0: Math.min(...all.map((b) => b.x0)), y0: Math.min(...all.map((b) => b.y0)), x1: Math.max(0, ...all.map((b) => b.x1)), y1: Math.max(0, ...all.map((b) => b.y1)) }
  const what = `${n}: ${w}x${h} ${fps} fps ${space}${blur > 1 ? ' blurred' : ''} ${kinds.join(', ')}`
  // Blurred, a pixel of alpha 1 may come out as nothing: then the box may be smaller, never the other way round.
  if (!drawn || (blur === 1 ? Object.keys(truth).some((k) => drawn[k] !== truth[k]) : drawn.x0 < truth.x0 || drawn.y1 > truth.y1)) bad.push(`${what}: drawn on ${JSON.stringify(truth)}, read ${JSON.stringify(drawn)}`)
  if (drawn && all.length) { const e = [drawn.x0 === 0, drawn.y0 === 0, drawn.x1 === w, drawn.y1 === h]; ['left', 'top', 'right', 'bottom'].forEach((k, i) => { if (e[i]) tally[k]++ }); if (e[0] && e[2]) tally['left and right']++; if ((e[0] || e[2]) && (e[1] || e[3])) tally['a corner']++; if (e.every(Boolean)) tally['all four']++ }
  const place = chance(0.35) ? { offsetX: +(rnd() * 80 - 40).toFixed(2), offsetY: +(rnd() * 80 - 40).toFixed(2) } : { offsetX: 0, offsetY: 0 }, opacity = SEE ? pick([0.1, 0.35, 0.5, 0.6, 0.85, 0.99]) : chance(0.25) ? 0.6 : 1
  const dim = space !== 'sdr_bt709' && opacity !== 1, cut = dim ? null : cutTo(drawn, { scaledW: w, scaledH: h, isIdentity: true })
  tally[!all.length ? 'nothing drawn' : dim ? 'HDR with an opacity' : cut ? 'cut' : 'whole']++
  const end = frames / fps, item = { id: 'v', type: 'video', src: clip(w, h, fps, space), start: 0, end, inPoint: 0, outPoint: end, trackIdx: 0, layerTrack: 0, muted: true, colorTransfer: SPACES[space][2], probedWidth: w, probedHeight: h }
  if (space !== 'sdr_bt709') graphicsLutPath(space)
  const twice = !big && chance(0.3) ? { id: 'o2', layerTrack: 2, offsetX: +(rnd() * 30 - 15).toFixed(2), offsetY: +(rnd() * 30 - 15).toFixed(2) } : null
  if (twice) tally['laid on twice']++
  const sums = async (more) => {
    const ov = { id: 'o', startSeconds: 0, endSeconds: end, webmPath: mkv, isCaption: false, opaque: false, layerTrack: 1, scale: 1, rotation: 0, opacity, ...place, ...more }
    const [seg] = planSegments([item], twice ? [ov, { ...ov, ...twice }] : [ov], w, h, fps), { args } = await encodeSegment({ ...seg, colorSpace: space }, join(W, 'x.mp4'), { _dryRun: true })
    // As on machines with few processors and with many: ffmpeg gives each thread a part of the picture.
    const threads = pick([1, 2, 3, 5, 8, 13, 16]); args.unshift('-filter_complex_threads', String(threads))
    const i = args.indexOf('-map'), j = args.indexOf('-map', i + 1), graph = args[args.indexOf('-filter_complex') + 1]
    return { graph, threads, args: [...args.slice(0, i + 2)], rest: j > 0 ? ['-map', args[j + 1], '-f', 'null', '-'] : [], sums: String(ff([...args.slice(0, i + 2), '-c:v', 'rawvideo', '-f', 'framemd5', '-', ...(j > 0 ? ['-map', args[j + 1], '-f', 'null', '-'] : [])]).stdout).split('\n').filter((l) => l && l[0] !== '#').map((l) => l.split(',').pop().trim()) }
  }
  const whole = await sums({}), part = await sums({ drawn })
  if (Boolean(cut) !== part.graph.includes('crop=') || (!cut && part.graph !== whole.graph)) bad.push(`${what}: not the graph it should be: ${part.graph}`)
  const differ = whole.sums.filter((x, i) => x !== part.sums[i]).length
  if (differ || !whole.sums.length || part.sums.length !== whole.sums.length) bad.push(`${what} at ${JSON.stringify(place)} opacity ${opacity}, ${whole.threads} and ${part.threads} threads: ${differ} of ${whole.sums.length} and ${part.sums.length} frames differ, cut ${JSON.stringify(cut)}, drawn on ${JSON.stringify(drawn)}; ${where(whole, part, w, h, space !== 'sdr_bt709')}`)
}
for (const b of bad.slice(0, 12)) console.log('RESULT BAD |', b)
console.log(`RESULT sweep | ${CASES} overlays${SEE ? ', all SDR and see-through' : ''}, seed ${process.argv[4] || 1} | ${bad.length} not the same | ${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(', ')} | ${((Date.now() - t0) / 1000).toFixed(0)} s`)
rmSync(W, { recursive: true, force: true })
process.exit(bad.length ? 1 : 0)
