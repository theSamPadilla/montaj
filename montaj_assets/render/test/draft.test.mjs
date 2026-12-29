// A Cinematic draft's own rules (draft.js): the stretch, its size, the segments cut to it, and what its folder may lose.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DRAFTS_KEPT, draftProgress, draftSize, draftWindow, inWindow, limitDraftFrames, parseDraft, pruneDrafts, windowSegments } from '../draft.js'
import { buildMixGraph } from '../mix-audio.js'

test('--draft is <from>,<to>, at most 30 s', () => {
  assert.deepEqual(parseDraft('1.5,4'), { from: 1.5, to: 4 })
  assert.deepEqual(parseDraft('0,30'), { from: 0, to: 30 })
  for (const bad of ['', '1', '1,', ',2', '2,2', '3,1', '-1,2', '1,2,3', 'a,b', null]) assert.throws(() => parseDraft(bad), /from>,<to>/, String(bad))
  assert.throws(() => parseDraft('0,31'), /at most 30 s/)
})

test('the stretch lies on the frame grid, inside the film', () => {
  assert.deepEqual(draftWindow({ from: 1.01, to: 2.02 }, { fps: 24, total: 10 }), { from: 1, to: 48 / 24, a: 24, b: 48 })
  assert.deepEqual(draftWindow({ from: 9, to: 12 }, { fps: 24, total: 10 }), { from: 9, to: 10, a: 216, b: 240 })
  assert.throws(() => draftWindow({ from: 10, to: 12 }, { fps: 24, total: 10 }), /ends at 10 s/)
})

test('540 on the short side, the export\'s shape, never larger than the export', () => {
  assert.deepEqual([[1920, 1080], [3840, 2160], [1080, 1920], [1080, 1080], [320, 180]].map(draftSize), [[960, 540], [960, 540], [540, 960], [540, 540], [320, 180]])
})

test('segments and items are cut to the stretch', () => {
  const w = { from: 1, to: 3 }
  assert.deepEqual(windowSegments([{ n: 0, start: 0, end: 1 }, { n: 1, start: 1, end: 2 }, { n: 2, start: 2, end: 5 }, { n: 3, start: 5, end: 6 }], w), [{ n: 1, start: 1, end: 2 }, { n: 2, start: 2, end: 3 }])
  assert.deepEqual(inWindow([{ n: 0, start: 0, end: 1 }, { n: 1, start: 0, end: 9 }, { n: 2, start: 3, end: 4 }], w).map((i) => i.n), [1])
})

test('the sound of a stretch: its own put where it plays, the mix cut to it; a whole film\'s graph is as it was', () => {
  const lanes = [{ id: 'm', src: '/m.wav', start: 2, end: 9 }]
  const whole = buildMixGraph(lanes, ['-i', 'v.mp4']), part = buildMixGraph(lanes, ['-i', 'v.mp4'], { from: 4, to: 6 })
  assert.equal(whole.label, '[amid0]')
  assert.ok(!whole.parts.join().includes('atline'))
  assert.equal(part.parts[0], '[0:a]adelay=4000:all=1[atline]')
  assert.equal(part.parts.at(-1), '[amid0]atrim=start=4:end=6,asetpts=PTS-STARTPTS[awindow]')
  assert.equal(part.label, '[awindow]')
})

test('progress counts the 3D pictures; the time left follows the pace of those drawn now', () => {
  const said = []
  let at = 0
  const p = draftProgress({ total: 10, log: (l) => said.push(l), now: () => at })
  p.done(); p.done() // from an earlier draft
  p.drew(4000); p.done()
  at = 6000; p.drew(5000); p.done()
  assert.deepEqual(said, ['draft: 1/10 pictures', 'draft: 2/10 pictures', 'draft: 3/10 pictures, about 28 s left', 'draft: 4/10 pictures, about 30 s left'])
})

const folder = (t) => { const d = mkdtempSync(join(tmpdir(), 'draft-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d }
const aged = (p, minutes) => { const at = new Date(Date.now() - minutes * 60_000); utimesSync(p, at, at) }

test('the newest films stay; nothing that is not a draft\'s film is removed', (t) => {
  const d = folder(t)
  for (let i = 0; i < DRAFTS_KEPT + 3; i++) { const f = join(d, `draft-0.00-1.00-${i}.mp4`); writeFileSync(f, 'x'); aged(f, 100 - i) }
  for (const other of ['mine.mp4', 'draft-notes.txt', '.render.lock']) { writeFileSync(join(d, other), 'x'); aged(join(d, other), 900) }
  const keep = join(d, 'draft-0.00-1.00-0.mp4')
  pruneDrafts(d, { keep })
  const films = readdirSync(d).filter((n) => /^draft-.*mp4$/.test(n))
  assert.equal(films.length, DRAFTS_KEPT)
  assert.ok(existsSync(keep))
  assert.ok(!films.includes('draft-0.00-1.00-1.mp4'))
  for (const other of ['mine.mp4', 'draft-notes.txt', '.render.lock']) assert.ok(existsSync(join(d, other)), other)
})

test('kept 3D pictures stay under the limit: the longest unused go, this draft\'s stay, nothing outside is touched', (t) => {
  const root = folder(t), d = join(root, 'drafts', 'cinematic'), outside = join(root, 'cinematic')
  mkdirSync(join(d, 'reuse'), { recursive: true }); mkdirSync(outside)
  writeFileSync(join(outside, 'export.png'), Buffer.alloc(5000))
  symlinkSync(outside, join(d, 'link')); // removed as a link at most
  for (const [name, min] of [['old', 60], ['mid', 30], ['now', 0]]) {
    mkdirSync(join(d, name))
    writeFileSync(join(d, name, 'f.png'), Buffer.alloc(1000))
    linkSync(join(d, name, 'f.png'), join(d, 'reuse', `${name}.png`)) // one file, two names
    aged(join(d, name, 'f.png'), min); aged(join(d, name), min)
  }
  limitDraftFrames(d, { max: 2500, since: Date.now() - 60_000 })
  assert.deepEqual(['old', 'mid', 'now'].map((n) => [existsSync(join(d, n)), existsSync(join(d, 'reuse', `${n}.png`))]), [[false, false], [true, true], [true, true]])
  limitDraftFrames(d, { max: 10, since: Date.now() - 60_000 })
  assert.deepEqual([existsSync(join(d, 'mid')), existsSync(join(d, 'now', 'f.png')), existsSync(join(d, 'reuse', 'now.png'))], [false, true, true])
  assert.ok(existsSync(join(outside, 'export.png')))
  limitDraftFrames(join(root, 'none'))
})
