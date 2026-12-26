// render/test/background-clips.integration.test.mjs
//
// A clip serve is still converting to the project's colour space is read by an export as it came, instead of being
// converted a second time beside it. Which clips that holds for, what the disk plan says of them, and a whole export.
// tests/test_converted_while_reading.py compares the pictures. Real clips, tiny; ffmpeg only, no Python: MONTAJ_PYTHON
// is a program that cannot convert, so an export that starts a conversion says that it failed.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, utimesSync, rmSync, realpathSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FFMPEG, FFPROBE } from '../ffmpeg-bin.js'
import { hasZscale, hasLut3d } from '../encode-segment.js'
import { backgroundClips, clipsReadDirectly, planVideoItemWrites, buildNormalizedOutputPath } from '../render.js'

const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'montaj-background-clips-')))
after(() => rmSync(WORK, { recursive: true, force: true }))
const skip = hasZscale() && hasLut3d() ? false : 'this ffmpeg has no zscale or lut3d: an export converts the clip first'

const HLG = 'setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv'
let made = 0
/** A second of video in a folder of its own, HLG unless `tags` says otherwise. */
function clip(name, { size = '64x48', pix = 'yuv420p10le', tags = HLG, keyint = 30, seconds = 1, videos = 1, sound = [], last = '' } = {}) {
  const dir = join(WORK, `clip-${++made}`)
  mkdirSync(dir)
  const path = join(dir, name)
  const inputs = sound.flatMap((s, i) => ['-f', 'lavfi', '-i', `sine=frequency=${440 + 220 * i}:duration=${seconds}`])
  const maps = [...Array(videos).fill(['-map', '0:v']).flat(), ...sound.flatMap((s, i) => ['-map', `${i + 1}:a`, `-ac:a:${i}`, String(s.channels ?? 2), `-disposition:a:${i}`, s.default ? 'default' : '0'])]
  const r = spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=30:duration=${seconds}`, ...inputs, ...maps,
    '-vf', [`format=${pix}`, tags, last].filter(Boolean).join(','), '-c:v', 'libx265', '-preset', 'ultrafast',
    '-x265-params', `log-level=error:keyint=${keyint}:min-keyint=${keyint}:scenecut=0${last.includes('range=pc') ? ':range=full' : ''}`, '-c:a', 'aac', path], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const tag = spawnSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=color_transfer', '-of', 'csv=p=0', path], { encoding: 'utf8' })
  if (tags === HLG) assert.equal(tag.stdout.trim(), 'arib-std-b67', 'the clip is what it says')
  return path
}

/** That clip with a cover picture, as a download can have one. */
function withCover(src) {
  const path = join(src, '..', 'cover.mp4')
  const r = spawnSync(FFMPEG, ['-y', '-v', 'error', '-i', src, '-f', 'lavfi', '-i', 'color=red:size=64x64:duration=0.03', '-map', '0:v', '-map', '1:v', '-c:v:0', 'copy',
    '-c:v:1', 'mjpeg', '-pix_fmt:v:1', 'yuvj420p', '-disposition:v:1', 'attached_pic', path], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return path
}

const item = (src, over = {}) => ({ type: 'video', src, colorTransfer: 'arib-std-b67', start: 0, end: 0.5, ...over })
const marked = (...srcs) => backgroundClips({ settings: {}, sources: srcs.map((src) => ({ src, normalizeInBackground: true })), tracks: [] }, WORK, join(WORK, 'scratch'))
const direct = (items, { background = marked(items[0].src), settings = {}, target = () => 'sdr_bt709' } = {}) =>
  [...clipsReadDirectly(items, target, { settings, background })].map((src) => basename(src))

test('a clip that carries serve\'s mark is read as it came, wherever the mark is', { skip }, () => {
  const src = clip('phone.mov')
  const other = clip('older.mov')
  const items = [item(src), item(other)]
  const marks = {
    'in sources': { sources: [{ src, normalizeInBackground: true }, { src: other }], tracks: [] },
    'on a track': { tracks: [{ id: 'main', items: [{ ...item(src), normalizeInBackground: true }, item(other)] }] },
  }
  for (const [where, project] of Object.entries(marks)) {
    assert.deepEqual(direct(items, { background: backgroundClips(project, WORK, WORK) }), ['phone.mov'], where)
  }
  const whole = backgroundClips({ settings: { normalizeInBackground: true }, tracks: [] }, WORK, WORK)
  assert.deepEqual(direct(items, { background: whole }), ['phone.mov', 'older.mov'], 'while the whole project owes its conversions')
  assert.deepEqual(direct(items, { background: backgroundClips({ settings: {}, tracks: [] }, WORK, WORK) }), [], 'no mark: converted, and kept for later exports')
  assert.deepEqual(direct(items, { background: null }), [])
})

test('a clip is found by its file, however the project writes the path', { skip }, () => {
  const src = clip('phone.mov')
  const project = { sources: [{ src: basename(src), normalizeInBackground: true }], tracks: [] }
  assert.deepEqual(direct([item(src)], { background: backgroundClips(project, join(src, '..'), WORK) }), ['phone.mov'])
})

test('it keeps to its converted file once that is there, and when something needs the file itself', { skip }, () => {
  const src = clip('phone.mov')
  const converted = buildNormalizedOutputPath(src, 'sdr_bt709', true, false)
  writeFileSync(converted, 'converted')
  assert.deepEqual(direct([item(src)]), [], 'converted meanwhile')
  const before = new Date(Date.now() - 60_000)
  utimesSync(converted, before, before)
  assert.deepEqual(direct([item(src)]), ['phone.mov'], 'of an older file of this name')
  assert.deepEqual(direct([item(src), item(src, { remove_bg: true })]), [], 'remove_bg reads the file')
  assert.deepEqual(direct([item(src, { normalizedSrc: src })], { settings: { normalize: 'lazy' } }), [], 'a lazy cache')
  assert.deepEqual(direct([item(src)], { target: () => 'hdr_hlg' }), [], 'needs no conversion')
})

test('one shown more than twice over is converted once instead', { skip }, () => {
  const src = clip('phone.mov')
  const shows = (n, over) => Array.from({ length: n }, () => item(src, { end: 0.99, ...over }))
  assert.deepEqual(direct(shows(2)), ['phone.mov'])
  assert.deepEqual(direct(shows(3)), [])
  assert.deepEqual(direct(shows(2, { speed: 2 })), [], 'twice as fast takes twice the footage')
})

test('one whose conversion would not hold what the encoder reads from it is converted first', { skip }, () => {
  const ten = (over) => clip('a.mov', { tags: 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709', ...over })
  const sdr = (src) => direct([item(src, { colorTransfer: 'bt709' })])
  assert.deepEqual(sdr(ten()), ['a.mov'])
  assert.deepEqual(sdr(ten({ last: 'scale=out_range=pc' })), [], 'full range')
  assert.deepEqual(sdr(ten({ pix: 'yuv444p', last: 'crop=63:48:exact=1' })), [], 'an odd side')
  assert.deepEqual(sdr(ten({ pix: 'yuv420p', seconds: 12, keyint: 400 })), [], 'keyframes too far apart to seek in')
  assert.deepEqual(direct([item(clip('a.mov', { videos: 2 }))]), [], 'a second video: which one ffmpeg takes is its own choice')
  assert.deepEqual(direct([item(withCover(clip('a.mov')))]), ['cover.mp4'], 'a cover picture is never taken for the video')
  assert.deepEqual(direct([item(clip('a.mov', { sound: [{}, {}] }))]), ['a.mov'], 'two streams of sound, the first as good as the second')
  assert.deepEqual(direct([item(clip('a.mov', { sound: [{}, { default: true }] }))]), [], 'ffmpeg takes the default one')
  assert.deepEqual(direct([item(clip('a.mov', { sound: [{ channels: 1, default: true }, { channels: 2, default: true }] }))]), [], 'of two such, the one with more channels')
})

test('with an ffmpeg that lacks a filter the conversion is made of, every clip is converted first', { skip: skip || (process.platform === 'win32' && 'needs a shell script for a program') }, () => {
  const src = clip('phone.mov')
  const script = `const [render, src, dir] = process.argv.slice(1)
    const { backgroundClips, clipsReadDirectly } = await import(render)
    const background = backgroundClips({ settings: { normalizeInBackground: true }, tracks: [] }, dir, dir)
    const item = { type: 'video', src, colorTransfer: 'arib-std-b67', start: 0, end: 0.5 }
    console.log(clipsReadDirectly([item], () => 'sdr_bt709', { settings: {}, background }).size)`
  const readDirectly = (without) => {
    const program = join(WORK, `ffmpeg-without-${without}`)
    writeFileSync(program, `#!/bin/sh\n"${FFMPEG}" "$@" | grep -v " ${without} "\n`, { mode: 0o755 })
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, new URL('../render.js', import.meta.url).href, src, WORK],
      { encoding: 'utf8', timeout: 60_000, env: { ...process.env, MONTAJ_FFMPEG: program } })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  assert.deepEqual(['nothing', 'zscale', 'lut3d'].map(readDirectly), ['1', '0', '0'])
})

test('one whose pictures come so unevenly that its conversion moves or drops some is converted first', { skip }, () => {
  /** Nine seconds at `rate`, their times in steps of 1/600 s, written as `at` puts them. */
  const timed = (rate, at, h264 = false) => {
    const path = join(WORK, `uneven-${++made}.mov`)
    const r = spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=size=64x48:rate=${rate}:duration=9`, '-fps_mode', 'passthrough', '-enc_time_base', '1/600',
      '-vf', `format=${h264 ? 'yuv422p' : 'yuv420p10le'},settb=1/600,setpts='round(${at})',${HLG}`, '-preset', 'ultrafast',
      ...(h264 ? ['-c:v', 'libx264', '-g', '30', '-bsf:v', 'h264_metadata=tick_rate=60'] : ['-c:v', 'libx265', '-x265-params', 'log-level=error:keyint=30']),
      '-video_track_timescale', '600', path], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return direct([item(path)]).length === 1
  }
  assert.equal(timed('30000/1001', 'N*20.02'), true, 'a phone\'s: each time up to half a step off')
  assert.equal(timed('30', '20*(N+0.25*clip(N-90,0,90))'), true, '30 pictures a second, 24 in the dark, 30')
  assert.equal(timed('30', '20*(N+floor(N/17))'), true, 'some missing')
  const bursts = '600*(floor(N/35)*1.5+if(lt(mod(N,35),30),mod(N,35)/60,0.5+(mod(N,35)-30)*0.2))'
  assert.equal(timed('30', bursts), true, 'half a second at 60, then five a second')
  assert.equal(timed('30', '20*N', true), true, 'H.264, evenly')
  assert.equal(timed('30', bursts, true), false, 'the same in H.264 that says it has 30')
  assert.equal(timed('60', '10*(N+0.25*clip(N-90,0,90))'), false, 'taken for its average of 57.6, while most come at 60')
  assert.equal(timed('30000/1001', 'N*20.02+6.2*gt(mod(N,40),19)'), false, 'taken for 29.58')
  assert.equal(timed('30', 'N*20+(random(1)-0.5)*14.4'), false, 'up to 12 ms early or late')
})

test('the disk plan counts no converted file for it, and its sound copy where the next export clears it away', { skip }, () => {
  const plain = clip('plain.mov'), two = clip('two.mov', { sound: [{}, {}] })
  const items = [item(plain), item(two)]
  const plan = (background) => planVideoItemWrites(items, () => 'sdr_bt709', { settings: {}, workspaceDir: WORK, background })
  const before = plan(null)
  assert.deepEqual([before.masters.length, before.copies.length], [2, 0])
  const now = plan(marked(plain, two))
  assert.deepEqual(now.masters, [])
  assert.equal(now.copies.length, 1)
  assert.match(now.copies[0].path.slice(join(WORK, 'scratch').length), /^[\\/][0-9a-f]{12}_two_audioclean\.mp4$/)
})

test('an export reads the clip and converts nothing beside serve; without the mark it converts, as before', { skip, timeout: 120_000 }, () => {
  const src = clip('phone.mov', { sound: [{}, {}] })
  const project = (name, over) => {
    const dir = join(WORK, name)
    mkdirSync(dir)
    copyFileSync(src, join(dir, 'phone.mov'))
    writeFileSync(join(dir, 'project.json'), JSON.stringify({
      version: '0.2', id: name, name, status: 'final', settings: { resolution: [64, 48], fps: 30, colorSpace: 'sdr_bt709' },
      sources: [{ id: 's', type: 'video', src: join(dir, 'phone.mov'), ...over }],
      tracks: [{ id: 'main', items: [{ id: 'a', type: 'video', src: join(dir, 'phone.mov'), start: 0, end: 0.5, inPoint: 0.2, outPoint: 0.7 }] }],
    }))
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../render.js', import.meta.url)), join(dir, 'project.json'), '--out', join(dir, 'film.mp4')],
      { encoding: 'utf8', timeout: 100_000, env: { ...process.env, MONTAJ_PYTHON: process.execPath } })
    assert.equal(r.status, 0, r.stderr)
    return { log: r.stderr, files: readdirSync(dir).filter((f) => f.startsWith('phone')).sort() }
  }
  const now = project('marked', { normalizeInBackground: true })
  assert.match(now.log, /phone\.mov is still being converted: this export reads the original/)
  assert.doesNotMatch(now.log, /exported unconverted|normalize of/)
  assert.deepEqual(now.files, ['phone.mov'], 'nothing beside the clip')
  assert.match(project('unmarked', {}).log, /normalize of phone\.mov failed/)
})
