// render/test/any-folder.integration.test.mjs
//
// An export from a folder with an apostrophe in its name, as every project of a
// person called O'Neil has on Windows. Everything the export joins by a list:
// the overlay's chunks, the film's pieces and its sound.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FFMPEG, FFPROBE } from '../ffmpeg-bin.js'

const RENDER_JS = join(dirname(fileURLToPath(import.meta.url)), '..', 'render.js')
// So many pictures a second that the overlay is drawn in two chunks (chunk-plan.js: 120 frames).
const [W, H, FPS] = [360, 640, 50]

function run(cmd, args, encoding = 'utf8') {
  const r = spawnSync(cmd, args, { encoding, timeout: 280_000, maxBuffer: 1 << 26 })
  assert.equal(r.status, 0, `${cmd}: ${String(r.stderr).slice(-900)}`)
  return r.stdout
}

const pixel = (file, n, x, y) => [...run(FFMPEG, ['-v', 'error', '-i', file, '-map', '0:v:0',
  '-vf', `select=eq(n\\,${n}),format=rgb24,crop=1:1:${x}:${y}`, '-frames:v', '1', '-f', 'rawvideo', 'pipe:1'], 'buffer')]

test('an export from a folder named "Pat O\'Neil\'s films" is whole: two clips, an overlay, captions and music', { timeout: 300_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'montaj-any-folder-'))
  try {
    const dir = join(root, "Pat O'Neil's films", "Mum's day")
    mkdirSync(dir, { recursive: true })
    for (const [name, color, tone] of [['green.mp4', '0x00ff00', 440], ['red.mp4', '0xff0000', 550]]) {
      run(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=${W}x${H}:r=${FPS}:d=2`, '-f', 'lavfi', '-i', `sine=f=${tone}:r=48000:d=2`,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(dir, name)])
    }
    run(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=220:r=48000:d=4', '-af', 'volume=0.1', join(dir, 'music.wav')])
    // On the overlay's own canvas, 1080 wide: half of the picture's width.
    writeFileSync(join(dir, 'square.jsx'), 'export default function Square() {\n  return <div style={{ position: \'absolute\', left: 0, top: 0, width: 540, height: 540, background: \'#0000ff\', opacity: 0.999 }}>{frame}</div>\n}\n')
    const clip = (id, src, start) => ({ id, type: 'video', src: join(dir, src), start, end: start + 2, inPoint: 0, outPoint: 2 })
    writeFileSync(join(dir, 'project.json'), JSON.stringify({
      version: '0.2', id: 'any-folder', status: 'final', projectType: 'editing',
      settings: { resolution: [W, H], fps: FPS, colorSpace: 'sdr_bt709', loudness: -14 },
      tracks: [{ id: 'trk-0', items: [clip('a', 'green.mp4', 0), clip('b', 'red.mp4', 2)] },
        { id: 'ovl-0', items: [{ id: 'sq', type: 'overlay', src: join(dir, 'square.jsx'), start: 0.5, end: 3.5 }] }],
      captions: { style: 'clean', segments: [{ text: 'hello there', start: 1, end: 3, words: [{ word: 'hello', start: 1, end: 2 }, { word: 'there', start: 2, end: 3 }] }] },
      audio: { tracks: [{ id: 'music', src: join(dir, 'music.wav'), start: 0, end: 4 }] },
    }))
    const out = join(dir, 'out.mp4')
    run(process.execPath, [RENDER_JS, join(dir, 'project.json'), '--out', out, '--workers', '2'])
    const seconds = Number(run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]))
    assert.ok(Math.abs(seconds - 4) < 0.15, `${seconds} s`)
    const near = (got, want, what) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= 60), `${what}: got ${got}, want about ${want}`)
    near(pixel(out, 30, 60, 90), [0, 0, 255], 'the overlay is there')
    near(pixel(out, 30, 300, 60), [0, 255, 0], 'over the first clip')
    near(pixel(out, 160, 60, 90), [0, 0, 255], 'in its second chunk too')
    near(pixel(out, 160, 300, 60), [255, 0, 0], 'over the second clip')
    near(pixel(out, 190, 60, 90), [255, 0, 0], 'and then it is gone')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
