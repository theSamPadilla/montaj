// render.js --draft in Chrome with a fake cinematic host whose picture is a grey that says which frame it is of. A draft shows the
// export's frames and sound of its stretch, small; it leaves the export and the project as if it had never been drawn; and a small
// edit draws only what changed.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { FFMPEG, FFPROBE } from '../ffmpeg-bin.js'

const RENDER_JS = join(dirname(fileURLToPath(import.meta.url)), '..', 'render.js')
const roots = []
after(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }) })

const HOST = `import { appendFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
export const version = 'test-host'
export const cacheKey = (job) => JSON.stringify([job.props.own])
export async function captureChunk({ job, write, onFrame }) {
  const w = Math.round(job.width * job.captureScale), h = Math.round(job.height * job.captureScale)
  for (let f = job.frameStart; f < job.frameEnd; f++) {
    appendFileSync(join(import.meta.dirname, 'calls'), JSON.stringify([job.id.split('--')[1], f, w + 'x' + h, job.draft === true ? 'draft' : job.look3dQuality ?? null, job.subframes ?? 1]) + '\\n')
    const c = (job.props.own + f * 2).toString(16).padStart(2, '0')
    await write(spawnSync(${JSON.stringify(FFMPEG)}, ['-v', 'error', '-f', 'lavfi', '-i', 'color=0x' + c + c + c + ':s=' + w + 'x' + h, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-'], { maxBuffer: 1 << 28 }).stdout)
    onFrame?.({ frame: f, ms: 5 })
  }
}
`

/** 4 s at 10 fps: shot a (0-2 s), shot b (2-4 s), a white label over 1-3 s at the top left, a tone from 2 s on. */
function project({ colorSpace } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'draft-render-')))
  roots.push(dir)
  const stage = join(dir, 'stage.jsx'), label = join(dir, 'label.jsx')
  writeFileSync(stage, 'export default function Stage() { return <div style={{ width: "100%", height: "100%", background: "#444" }} /> }\n')
  writeFileSync(label, 'export default function Label() { return <div style={{ position: "absolute", left: 0, top: 0, width: "25%", height: "25%", background: "#fff" }} /> }\n')
  writeFileSync(join(dir, 'host.mjs'), HOST)
  spawnSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=f=440:r=48000', '-t', '2', join(dir, 'tone.wav')])
  const item = (id, start, end, src, more = {}) => ({ id, type: 'overlay', src, start, end, ...more })
  const save = ({ a = 20, b = 100 } = {}) => writeFileSync(join(dir, 'project.json'), JSON.stringify({
    version: '0.2', id: 'p', name: 'p', projectType: 'editing', settings: { resolution: [1920, 1080], fps: 10, look3d: 'cinematic', motionBlur: 4, look3dQuality: 'draft-ish', ...(colorSpace ? { colorSpace, colorSpaceSource: 'explicit' } : {}) },
    tracks: [
      { id: 't', type: 'overlay', items: [item('a', 0, 2, stage, { opaque: true, props: { own: a } }), item('b', 2, 4, stage, { opaque: true, props: { own: b } })] },
      { id: 'l', type: 'overlay', items: [item('l', 1, 3, label)] },
    ],
    audio: { tracks: [{ id: 'm', type: 'music', src: join(dir, 'tone.wav'), start: 2, end: 4, volume: 1 }] },
  }, null, 2))
  save()
  const run = (...args) => {
    writeFileSync(join(dir, 'calls'), '')
    const r = spawnSync(process.execPath, [RENDER_JS, join(dir, 'project.json'), ...args], {
      env: { ...process.env, MONTAJ_SCENE3D_STAGE: stage, MONTAJ_SCENE3D_NATIVE: join(dir, 'host.mjs'), MONTAJ_RENDER_SOFTWARE_3D: '1' }, encoding: 'utf8', timeout: 240_000 })
    const calls = readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    return { ...r, path: r.stdout.trim(), calls }
  }
  return { dir, save, run, export: () => run('--out', join(dir, 'out.mp4')) }
}
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
/** [grey of the middle, grey of the label's corner] per frame. */
function greys(file, w, h) {
  const at = (x, y) => [...spawnSync(FFMPEG, ['-v', 'error', '-i', file, '-map', '0:v:0', '-vf', `crop=8:8:${x}:${y},scale=1:1,format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 1 << 28 }).stdout]
  const mid = at(w / 2, h / 2), corner = at(w / 8, h / 8)
  return mid.map((g, i) => [g, corner[i]])
}
const loud = (file, from, to) => {
  const s = spawnSync(FFMPEG, ['-v', 'error', '-ss', String(from), '-to', String(to), '-i', file, '-map', '0:a:0', '-ac', '1', '-f', 's16le', '-'], { maxBuffer: 1 << 28 }).stdout
  let max = 0
  for (let i = 0; i + 1 < s.length; i += 2) max = Math.max(max, Math.abs(s.readInt16LE(i)))
  return max
}

test('a draft is the export\'s stretch, small, and neither the export nor the project knows of it', () => {
  const plain = project(), drafted = project()
  const alone = plain.export()
  assert.equal(alone.status, 0, alone.stderr)

  const before = readFileSync(join(drafted.dir, 'project.json'))
  const d = drafted.run('--draft', '1.5,3.5')
  assert.equal(d.status, 0, d.stderr)
  assert.equal(dirname(d.path), join(drafted.dir, 'render', 'drafts'))
  // 3D small, as "draft", with the export's motion blur, and only the stretch's frames
  const key = (c) => `${c[0]}${c[1]}`
  assert.deepEqual(d.calls.map(key).sort(), [15, 16, 17, 18, 19].map((f) => `a${f}`).concat([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((f) => `b${f}`)).sort())
  assert.deepEqual([...new Set(d.calls.map((c) => c.slice(2).join()))], [`960x540,draft,${alone.calls[0][4]}`])
  assert.deepEqual([...new Set(alone.calls.map((c) => c.slice(2, 4).join()))], ['1920x1080,draft-ish'])
  assert.ok(alone.calls[0][4] > 1, 'motion blur is on')
  const probe = JSON.parse(spawnSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=width,height,nb_read_frames', '-of', 'json', d.path], { encoding: 'utf8' }).stdout).streams[0]
  assert.deepEqual([probe.width, probe.height, Number(probe.nb_read_frames)], [960, 540, 20])

  assert.match(d.stderr, /draft: 1\/20 pictures, about \d+ s left/)
  assert.match(d.stderr, /draft: 20\/20 pictures, about 0 s left/)
  assert.deepEqual(readFileSync(join(drafted.dir, 'project.json')), before)
  assert.deepEqual(readdirSync(join(drafted.dir, 'render')), ['drafts'])
  const after = drafted.export()
  assert.equal(after.status, 0, after.stderr)
  assert.deepEqual(after.calls.map(String).sort(), alone.calls.map(String).sort()) // every picture drawn anew, at full size
  assert.equal(sha(after.path), sha(alone.path))
  assert.ok(existsSync(d.path))

  const full = greys(alone.path, 1920, 1080), part = greys(d.path, 960, 540)
  assert.equal(part.length, 20)
  part.forEach(([mid, corner], i) => {
    assert.ok(Math.abs(mid - full[15 + i][0]) <= 1, `frame ${i}: ${mid} for ${full[15 + i][0]}`)
    assert.ok(Math.abs(corner - full[15 + i][1]) <= 1, `label, frame ${i}: ${corner} for ${full[15 + i][1]}`)
  })
  assert.ok(loud(d.path, 0, 0.4) < 50, 'silent until the tone')
  assert.ok(loud(d.path, 0.6, 1.9) > 1000, 'the tone plays')
})

test('after a small edit only the changed shot is drawn again, and an export in between takes nothing of the draft\'s', () => {
  const p = project()
  assert.equal(p.run('--draft', '1.5,2.5').calls.length, 10)
  assert.deepEqual(p.run('--draft', '1.5,2.5').calls, [])
  p.save({ b: 140 })
  assert.deepEqual([...new Set(p.run('--draft', '1.5,2.5').calls.map((c) => c[0]))], ['b'])
  assert.equal(p.export().calls.length, 40)
  assert.deepEqual(p.run('--draft', '1.5,2.5').calls, [])
})

test('an HDR film\'s draft is HDR too, with the export\'s brightness', () => {
  const p = project({ colorSpace: 'hdr_hlg' }), full = p.export(), d = p.run('--draft', '1.5,2.5')
  assert.equal(full.status, 0, full.stderr)
  assert.equal(d.status, 0, d.stderr)
  const tags = (f) => spawnSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=color_transfer,color_primaries,pix_fmt', '-of', 'csv=p=0', f], { encoding: 'utf8' }).stdout.trim()
  assert.match(tags(d.path), /arib-std-b67/)
  assert.equal(tags(d.path), tags(full.path))
  const a = greys(full.path, 1920, 1080), b = greys(d.path, 960, 540)
  assert.equal(b.length, 10)
  b.forEach((g, i) => g.forEach((v, k) => assert.ok(Math.abs(v - a[15 + i][k]) <= 1, `frame ${i}: ${g} for ${a[15 + i]}`)))
})

test('refusals say what is wrong and leave nothing', () => {
  const p = project()
  assert.match(p.run('--draft', '9,10').stderr, /no_cinematic_at.*ends at 4 s/)
  assert.match(p.run('--draft', '0,60').stderr, /at most 30 s/)
  mkdirSync(join(p.dir, 'render', 'drafts'), { recursive: true })
  writeFileSync(join(p.dir, 'render', 'drafts', '.render.lock'), String(process.pid))
  const r = p.run('--draft', '0,1')
  assert.match(r.stderr, /concurrent_render/)
  assert.deepEqual(readdirSync(join(p.dir, 'render', 'drafts')), ['.render.lock'])
})
