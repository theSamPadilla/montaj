// The run-up of a sampled frame (the seconds decoded before it, up to 120 frames) is dropped before the filters and the
// conversion to rgb instead of after them, and the finished picture is the same byte for byte. ffmpeg runs behind a script
// that writes its arguments down; every picture is made once as it is and once with the trim taken out of the arguments,
// from clips whose frames are hard to seek to: open GOPs, a varying frame rate, a late first timestamp, a turned picture,
// an HDR grade.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FFMPEG } from '../ffmpeg-bin.js'

const SAMPLER = new URL('../sample-frame.js', import.meta.url).href
const encoders = spawnSync(FFMPEG, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout || ''
const filters = spawnSync(FFMPEG, ['-hide_banner', '-filters'], { encoding: 'utf8' }).stdout || ''
const missing = [...['libx264', 'libx265'].filter((e) => !encoders.includes(e)), ...['zscale', 'lut3d'].filter((f) => !new RegExp(` ${f} `).test(filters))]
// The wrapper is a shebang script, which Windows cannot run.
const skip = process.platform === 'win32' ? 'a shebang script stands in for ffmpeg' : missing.length > 0 && `${FFMPEG} lacks ${missing.join(', ')}`

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trim-first-')))
after(() => rmSync(dir, { recursive: true, force: true }))

const TEST = ['-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=30:duration=5']
const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '30']
const X265 = (pix, more = '') => ['-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', pix, '-x265-params', `log-level=error:keyint=30:min-keyint=30${more}`]
const BT709 = ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709']
const CLIPS = {
  'plain.mp4': [...TEST, ...X264, ...BT709],
  'open-gop.mp4': [...TEST, ...X265('yuv420p', ':open-gop=1:bframes=4'), ...BT709],
  'varying.mp4': [...TEST, '-vf', "select='lt(t\\,2)+not(mod(n\\,4))'", '-fps_mode', 'vfr', ...X264, ...BT709],
  'late.ts': [...TEST, ...X264, '-muxdelay', '0', '-output_ts_offset', '7.4'],
  'turned.mp4': ['-display_rotation', '90', '-i', join(dir, 'plain.mp4'), '-c', 'copy'],
  'hlg.mp4': [...TEST, ...X265('yuv420p10le', ':colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc'), '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc'],
}
const TIMES = [0, 0.5, 1.9667, 2, 2.9333, 3, 3.5167, 4.9]

/** Samples the jobs in one process with a temp folder (and so a sample cache) of its own: the arguments of the ffmpeg
 *  commands that took the frames out of their clips, and the finished pictures. Without `trim`, ffmpeg gets none. */
function sampled(jobs, trim) {
  const tmp = mkdtempSync(join(dir, 'run-'))
  const log = join(tmp, 'argv.log')
  const wrapper = join(tmp, 'ffmpeg')
  writeFileSync(log, '')
  writeFileSync(wrapper, `#!${process.execPath}
const args = process.argv.slice(2)
require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')
const at = args.indexOf('-vf')
if (${!trim} && at >= 0) {
  const rest = args[at + 1].replace(/^trim=start=[\\d.]+,?/, '')
  args.splice(at, 2, ...(rest ? ['-vf', rest] : []))
}
process.exit(require('child_process').spawnSync(${JSON.stringify(FFMPEG)}, args, { stdio: 'inherit' }).status ?? 1)
`)
  chmodSync(wrapper, 0o755)
  const pictures = jobs.map((_, i) => join(tmp, `${i}.png`))
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { sampleFrame, sampleRawFrame } = await import(${JSON.stringify(SAMPLER)})
    const pictures = ${JSON.stringify(pictures)}
    for (const [i, { raw, project, at }] of ${JSON.stringify(jobs)}.entries()) await (raw ? sampleRawFrame : sampleFrame)({ projectJson: project, atSeconds: at, outPath: pictures[i] })
  `], { encoding: 'utf8', env: { ...process.env, MONTAJ_FFMPEG: wrapper, TMPDIR: tmp } })
  assert.equal(r.status, 0, r.stderr)
  const extracts = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a.includes('-frames:v') && a.indexOf('-ss', a.indexOf('-i')) > 0)
  assert.equal(extracts.length, jobs.length, 'every frame was taken out of its clip, none came from the cache')
  return { extracts, pictures }
}
const project = (clip, more = {}, settings = {}) => ({ settings: { resolution: [160, 96], fps: 30, ...settings }, tracks: [[{ id: 'c', type: 'video', src: join(dir, clip), start: 0, end: 5, inPoint: 0, outPoint: 5, ...more }]] })

test('oneFrameVf: the trim comes first, at the instant of the -ss after -i, and only where there is a run-up', async () => {
  const { oneFrameVf } = await import(SAMPLER)
  assert.deepEqual(oneFrameVf(2, ['crop=2:2:0:0', 'format=rgb24']), ['-vf', 'trim=start=2,crop=2:2:0:0,format=rgb24'])
  assert.deepEqual(oneFrameVf(1.9667), ['-vf', 'trim=start=1.9667'])
  assert.deepEqual(oneFrameVf(0, ['format=rgb24']), ['-vf', 'format=rgb24'])
  assert.deepEqual(oneFrameVf(1e-15), [], 'a rounding residue is no run-up')
})

test('every sampled frame drops its run-up before the filters, and is the same picture as without', { skip, timeout: 240_000 }, () => {
  for (const [name, args] of Object.entries(CLIPS)) {
    const r = spawnSync(FFMPEG, ['-y', '-v', 'error', ...args, join(dir, name)], { encoding: 'utf8' })
    assert.equal(r.status, 0, `${name}: ${r.stderr}`)
  }
  const crop = { sourceCrop: { x: 0.25, y: 0.1, w: 0.5, h: 0.6 }, sourceWidth: 160, sourceHeight: 96 }
  const cases = [
    ...Object.keys(CLIPS).map((c) => ({ project: project(c) })),
    { project: project('open-gop.mp4', crop) },
    { project: project('hlg.mp4', crop, { colorSpace: 'hdr_hlg' }) },
    { project: project('late.ts', {}, { colorSpace: 'hdr_hlg' }) },
    { project: project('open-gop.mp4'), raw: true },
    { project: project('hlg.mp4'), raw: true },
  ]
  const jobs = cases.flatMap((c) => TIMES.map((at) => ({ ...c, at })))
  const [trimmed, plain] = [sampled(jobs, true), sampled(jobs, false)]
  let graded = 0
  for (const [i, args] of trimmed.extracts.entries()) {
    const what = `${args[args.indexOf('-i') + 1]} at ${jobs[i].at}${jobs[i].raw ? ', raw' : ''}`
    const fine = args[args.indexOf('-ss', args.indexOf('-i')) + 1]
    const chain = args.includes('-vf') ? args[args.indexOf('-vf') + 1] : ''
    if (chain.includes('lut3d')) graded++
    if (Number(fine) === 0) assert.doesNotMatch(chain, /trim/, what)
    else assert.equal(chain.split(',')[0], `trim=start=${fine}`, `${what}: the run-up went through ${chain || 'the conversion'}`)
    assert.ok(readFileSync(trimmed.pictures[i]).equals(readFileSync(plain.pictures[i])), `${what}: another picture than without the trim`)
  }
  assert.ok(graded > 0, 'an HDR grade was among them')
})
