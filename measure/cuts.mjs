// Which picture of a clip each frame of a segment shows: read before its conversion against read from the converted
// file. usage: node cuts.mjs <montaj tree> <work folder> <cuts per clip> [only this frame rate]
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [tree, work, cuts = '12', only = '', kinds = 'even,jitter,shift,late', codec = 'hevc'] = process.argv.slice(2)
// hevc: a phone's HLG clip in an SDR project. h264: an SDR clip in an HLG project, h264:30 with a nominal rate of 30 written into it
const [name264, nominal] = codec.split(':'), SDR_CLIP = name264 === 'h264', SPACE = SDR_CLIP ? 'hdr_hlg' : 'sdr_bt709'
const ROOT = resolve(tree), WORK = resolve(work)
const { encodeSegment } = await import(pathToFileURL(join(ROOT, 'montaj_assets/render/encode-segment.js')))
const { backgroundClips, clipsReadDirectly } = await import(pathToFileURL(join(ROOT, 'montaj_assets/render/render.js')))
const FF = process.env.MONTAJ_FFMPEG || 'ffmpeg', FP = process.env.MONTAJ_FFPROBE || 'ffprobe'
const PY = process.env.MONTAJ_PYTHON || 'python3'
rmSync(WORK, { recursive: true, force: true }); mkdirSync(WORK, { recursive: true })

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { maxBuffer: 1 << 28, ...opts })
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}\n${r.stderr}`)
  return r.stdout
}
let seed = 7
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }

// Nine bits of the picture's number, as nine bars from dark to light.
const bars = "geq=lum='if(mod(floor(N/pow(2,floor(X/8))),2),700,120)':cb=512:cr=512"
const HLG = 'setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv'
const SECONDS = 9

function clip(name, rate, ticks, times) {
  const path = join(WORK, `${name}.mov`)
  run(FF, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=s=72x64:r=${rate}:d=${SECONDS},format=yuv420p10le`,
    '-vf', `${bars},settb=1/${ticks},setpts='${times}',${SDR_CLIP ? 'format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv' : HLG}`,
    '-fps_mode', 'passthrough', '-enc_time_base', `1/${ticks}`, '-preset', 'ultrafast', '-crf', '12',
    ...(SDR_CLIP ? ['-c:v', 'libx264', '-g', '30', ...(nominal ? ['-bsf:v', `h264_metadata=tick_rate=${2 * nominal}`] : [])]
      : ['-c:v', 'libx265', '-x265-params', 'log-level=error:pools=1:frame-threads=1:keyint=30']),
    '-video_track_timescale', String(ticks), '-an', path])
  const s = JSON.parse(run(FP, ['-v', 'quiet', '-select_streams', 'v:0', '-show_entries',
    'stream=color_transfer,r_frame_rate,avg_frame_rate,time_base,start_time,nb_frames', '-of', 'json', path])).streams[0]
  if (s.color_transfer !== (SDR_CLIP ? 'bt709' : 'arib-std-b67')) throw new Error(`${name}: not tagged as it should be`)
  return { path, ...s }
}

function numbers(path) {
  const raw = run(FF, ['-v', 'error', '-i', path, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'])
  const W = 72, H = 64, out = []
  for (let f = 0; f + W * H <= raw.length; f += W * H) {
    let n = 0
    for (let b = 0; b < 9; b++) {
      let sum = 0
      for (let y = 20; y < 44; y++) for (let x = b * 8 + 2; x < b * 8 + 6; x++) sum += raw[f + y * W + x]
      if (sum / 96 > 110) n += 2 ** b
    }
    out.push(n)
  }
  return out
}

const RATES = { '24000/1001': [24000, 600], 24: [24000, 600], 25: [25000, 600], '30000/1001': [30000, 600, 90000], 30: [30000, 600, 90000],
  50: [50000, 600], '60000/1001': [60000, 600, 90000], 60: [60000, 600, 90000] }
let total = 0, odd = 0, kept = 0, wrong = 0
const tally = {}
for (const [rate, tickList] of Object.entries(RATES)) {
  if (only && only !== rate) continue
  for (const ticks of tickList) {
    for (const kind of kinds.split(',')) {
      const [n, d = 1] = rate.split('/').map(Number)
      const at = `N*${d}*${ticks}/${n}`
      const times = { even: `round(${at})`, jitter: `round(${at}+(random(1)-0.5)*2)`, shift: `round(${at}+${0.31 * ticks * d / n}*gt(mod(N,40),19))`,
        late: `round(${at}+${0.4 * ticks * d / n})`,
        // as phones and screen recorders write them: `ms` is a thousandth of a second, `f` a picture's own length
        ms1: `round(${at}+(random(1)-0.5)*2*${ticks}/1000)`, ms4: `round(${at}+(random(1)-0.5)*8*${ticks}/1000)`,
        ms12: `round(${at}+(random(1)-0.5)*24*${ticks}/1000)`,
        // 30 falls to 24 pictures a second for the clip's second third (at 30: 1.25 times the length)
        dim: `round(${ticks}*${d}/${n}*(N+0.25*clip(N-90,0,90)))`,
        gaps: `round(${ticks}*${d}/${n}*(N+floor(N/17)+floor(N/41)))`,
        // half a second of full speed, then a picture every 0.2 s for a second
        bursts: `round(${ticks}*(floor(N/35)*1.5+if(lt(mod(N,35),30),mod(N,35)/60,0.5+(mod(N,35)-30)*0.2)))` }[kind]
      const name = `${rate.replace('/', '_')}-${ticks}-${kind}`
      const src = clip(name, rate, ticks, times)
      const converted = join(WORK, `${name}_c.mp4`)
      run(PY, ['-m', 'lib.normalize', '--input', src.path, '--color-space', SPACE, '--out', converted], { cwd: ROOT })
      let bad = 0, example = ''
      const background = backgroundClips({ settings: { normalizeInBackground: true }, tracks: [] }, WORK, WORK)
      const direct = clipsReadDirectly([{ src: src.path, colorTransfer: src.color_transfer, start: 0, end: 1 }], () => SPACE, { settings: {}, background }).size === 1
      if (!direct) kept++
      for (let i = 0; i < Number(cuts); i++) {
        const decimals = [0, 1, 2, 3, 4, 6][i % 6]
        const inPoint = Number((rand() * (SECONDS - 3)).toFixed(decimals))
        const speed = i % 5 === 4 ? 1.5 : undefined
        const seg = (item) => ({ start: 0, end: 0.7, items: [item], overlays: [], vw: 72, vh: 64, fps: 30, colorSpace: SPACE })
        const base = { id: 'a', type: 'video', start: 0, end: 0.7, inPoint, trackIdx: 0, layerTrack: 0, scale: 1, offsetX: 0, offsetY: 0, opacity: 1,
          hasAudio: false, probedWidth: 72, probedHeight: 64, probedAlpha: false, ...(speed ? { speed } : {}) }
        const a = join(WORK, 'a.mp4'), b = join(WORK, 'b.mp4')
        await encodeSegment(seg({ ...base, src: converted, colorTransfer: SDR_CLIP ? 'arib-std-b67' : 'bt709', probedPixFmt: SDR_CLIP ? 'yuv420p10le' : 'yuv420p' }), a, {})
        await encodeSegment(seg({ ...base, src: src.path, colorTransfer: src.color_transfer, probedPixFmt: SDR_CLIP ? 'yuv420p' : 'yuv420p10le', convertTo: SPACE }), b, {})
        const [na, nb] = [numbers(a), numbers(b)]
        total++
        if (na.join() !== nb.join()) {
          bad++; odd++
          if (!example) example = ` in ${inPoint}${speed ? ` x${speed}` : ''}: ${na.join()} | ${nb.join()}`
        }
      }
      tally[name] = bad
      if (direct) wrong += bad
      console.log(`${name.padEnd(28)} r ${src.r_frame_rate.padEnd(11)} avg ${(src.avg_frame_rate.split('/')[0] / src.avg_frame_rate.split('/')[1]).toFixed(4).padEnd(9)} tb ${src.time_base.padEnd(8)} start ${src.start_time}  ${direct ? 'read as it came' : 'converted first'}  different ${bad} of ${cuts}${example}`)
      if (existsSync(converted)) rmSync(converted)
      rmSync(src.path)
    }
  }
}
console.log(`RESULT cuts ${total}, different ${odd}; clips converted first ${kept}; different in a clip read as it came ${wrong}`)
