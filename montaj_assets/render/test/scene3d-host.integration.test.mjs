// render/test/scene3d-host.integration.test.mjs
//
// A full 3D shot drawn by a host module (scene3d-host.js), from the project to the finished film, with everything in
// folders named as people name them: a space, an accent, a # and a %. The stand-in host does with the paths it is given
// what a real one does: it finds the project from the scene's file, adds a script that lies beside it to the page, keeps
// each frame as a file under the project's render folder, hands that file to a program of its own and returns its bytes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FFMPEG } from '../ffmpeg-bin.js'
import { SCENE3D_SRC, SCENE3D_STAGE_ENV } from '../scene3d.js'
import { SCENE3D_NATIVE_ENV } from '../scene3d-host.js'

const RENDER_JS = join(dirname(fileURLToPath(import.meta.url)), '..', 'render.js')
const [W, H, FPS] = [360, 640, 10]

// Red over the whole frame, brighter from frame to frame; a host's own mark is green (BESIDE).
const STAGE = `export default function Stage({ sceneJson }) {
  const { red } = JSON.parse(sceneJson).model
  return <div style={{ position: 'absolute', inset: 0, background: \`rgb(\${red + 8 * frame}, 0, 0)\` }} />
}
`
const BESIDE = "window.__beside = () => document.body.insertAdjacentHTML('beforeend', '<div style=\"position:fixed;inset:0 0 50% 0;background:rgb(0,200,0);z-index:99\"></div>')"
const HOST = `import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const beside = join(dirname(fileURLToPath(import.meta.url)), 'beside.js')
export const version = 'stand-in'
export const cacheKey = () => 'samples=1'
export const estimateKey = (job) => job.props.scene
export const segmentFilter = () => 'null'
export async function captureChunk({ page, job, frameTimes, write, onFrame }) {
  const project = resolve(dirname(job.props.sceneFile), '..', '..', '..')
  const gone = [job.componentPath, job.htmlPath, dirname(job.outputPath), join(project, 'project.json')].filter((p) => !existsSync(p))
  if (gone.length) throw new Error('not on this disk: ' + gone.join(', '))
  const work = join(project, 'render', 'cinematic')
  mkdirSync(work, { recursive: true })
  await page.addScriptTag({ path: beside })
  await page.evaluate(() => window.__beside())
  for (let f = job.frameStart; f < job.frameEnd; f++) {
    const began = Date.now()
    await page.evaluate((t) => window.__setFrame(t), frameTimes(f)[0])
    await page.waitForFunction((t) => document.documentElement.dataset.renderedFrame === String(t), {}, frameTimes(f)[0])
    const file = join(work, 'f' + f + '.png')
    writeFileSync(file, await page.screenshot({ type: 'png' }))
    const r = spawnSync(process.execPath, ['-e', 'console.log(require("fs").statSync(process.argv[1]).size)', file], { encoding: 'utf8' })
    if (Number(r.stdout) !== readFileSync(file).length) throw new Error('the program did not find ' + file + ': ' + r.stderr)
    await write(readFileSync(file))
    onFrame({ frame: f, ms: Date.now() - began })
  }
  return { notes: ['The stand-in drew this.'] }
}
`

/** RGB of one pixel of each frame of a film: in the middle, `y` of the way down. */
function pixels(film, y) {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-i', film, '-map', '0:v:0', '-vf', `format=rgb24,crop=1:1:iw/2:ih*${y}`, '-f', 'rawvideo', 'pipe:1'], { encoding: 'buffer' })
  assert.equal(r.status, 0, String(r.stderr))
  return Array.from({ length: r.stdout.length / 3 }, (_, i) => [...r.stdout.subarray(3 * i, 3 * i + 3)])
}

test("a full 3D shot goes through a host in a person's own folders, from the project to the film", { timeout: 300_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'montaj-host-it-'))
  try {
    const home = join(dir, 'Zoë Müller', '100% #1', 'engine')
    const project = join(dir, 'Zoë Müller', 'My Films 50%41', 'p')
    const scene = join(project, 'models', 'scenes', 'one', 'active.json')
    for (const d of [home, dirname(scene)]) mkdirSync(d, { recursive: true })
    writeFileSync(join(home, 'stage.jsx'), STAGE)
    writeFileSync(join(home, 'host.mjs'), HOST)
    writeFileSync(join(home, 'beside.js'), BESIDE)
    writeFileSync(scene, JSON.stringify({ model: { name: 'm', red: 100 }, moves: {}, scene: {} }))
    writeFileSync(join(project, 'project.json'), JSON.stringify({
      version: '0.2', id: 'host-it', name: 'film', status: 'final', projectType: 'editing',
      settings: { resolution: [W, H], fps: FPS, colorSpace: 'sdr_bt709', look3d: 'cinematic' },
      tracks: [{ id: 't', type: 'overlay', items: [{ id: 's', type: 'overlay', src: SCENE3D_SRC, start: 0, end: 1, opaque: true, props: { scene: 'one' } }] }],
      audio: { tracks: [] },
    }))
    const run = (...args) => {
      const r = spawnSync(process.execPath, [RENDER_JS, join(project, 'project.json'), ...args], {
        encoding: 'utf8', timeout: 240_000,
        // The stand-in stage draws no 3D, so a machine without a graphics chip can draw it.
        env: { ...process.env, MONTAJ_RENDER_SOFTWARE_3D: '1', [SCENE3D_STAGE_ENV]: join(home, 'stage.jsx'), [SCENE3D_NATIVE_ENV]: join(home, 'host.mjs') },
      })
      assert.equal(r.status, 0, r.stderr.slice(-3000))
      return r
    }

    const { stdout, stderr } = run()
    const film = stdout.trim().split(/\r?\n/)[0]
    assert.ok(existsSync(film), film)
    const [top, bottom] = [pixels(film, 0.25), pixels(film, 0.75)]
    assert.equal(top.length, FPS)
    for (const [r, g] of top) assert.ok(g > 180 && r < 25, `the host's own mark: ${JSON.stringify(top)}`)
    bottom.forEach(([r, g], f) => assert.ok(Math.abs(r - (100 + 8 * f)) < 8 && g < 25, `frame ${f} of the stage: ${JSON.stringify(bottom)}`))
    assert.match(stderr, /The stand-in drew this\./)
    assert.equal(readdirSync(join(project, 'render', 'cinematic')).length, FPS)

    const { cinematic, stills } = JSON.parse(run('--cinematic-test', '--keep-frames').stdout.trim().split('\n').pop())
    assert.deepEqual([cinematic.frames, cinematic.shots, stills.length], [FPS, 1, 2])
    for (const s of stills) assert.ok(s.path.startsWith(project) && existsSync(s.path), s.path)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
