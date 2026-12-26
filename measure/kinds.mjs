// Made-up projects of many kinds, each exported by two versions of the engine: are the frames that reach the encoder the same?
// usage: node kinds.mjs <old checkout> <new checkout> <work folder> [kind,kind,...]     Generated footage, pictures and words only.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'

const ENGINES = { old: resolve(process.argv[2]), new: resolve(process.argv[3]) }, W = resolve(process.argv[4]), ONLY = (process.argv[5] ?? '').split(',').filter(Boolean)
const HOOK = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'hook.mjs')).href, FF = process.env.MONTAJ_FFMPEG
const say = (...a) => console.log('RESULT', a.join(' | '))
mkdirSync(W, { recursive: true })
function ff(args) {
  const r = spawnSync(FF, ['-hide_banner', '-v', 'error', ...args], { encoding: 'utf8', maxBuffer: 1e9 })
  if (r.status !== 0) throw new Error(`ffmpeg ${r.status}: ${r.stderr.slice(-1500)}`)
  return r.stdout
}
const FONT = "fontFamily: 'Arial, sans-serif'"
const JSX = {
  lower: `export default function A({ frame, fps }) { const s = spring({ frame, fps, stiffness: 180, damping: 22 })
    return <div style={{ position: 'absolute', left: 80, bottom: 420, opacity: interpolate(frame, [0, 8], [0, 1], { extrapolateRight: 'clamp' }), transform: \`translateX(\${interpolate(s, [0, 1], [-30, 0])}px)\`, background: '#fff', color: '#111', borderRadius: 18, padding: '26px 40px', boxShadow: '0 12px 20px rgba(0,0,0,.35)', ${FONT}, fontSize: 54, fontWeight: 700 }}>
      <div>The garden opens at seven</div><div style={{ fontSize: 34, opacity: 0.7 }}>behind the old station</div></div> }`,
  slide: `export default function A({ frame, fps }) { const s = spring({ frame, fps, stiffness: 180, damping: 22 })
    return <div style={{ position: 'absolute', left: 80, bottom: 120, transform: \`translateX(\${interpolate(s, [0, 1], [-900, 0])}px)\`, background: '#fff', color: '#111', padding: '26px 40px', ${FONT}, fontSize: 54 }}>The garden opens at seven</div> }`,
  bar: `export default function A() { return <div style={{ position: 'absolute', left: 0, right: 0, bottom: 300, height: 180, background: 'rgba(10,20,40,.8)', color: '#fff', ${FONT}, fontSize: 64, lineHeight: '180px', textAlign: 'center' }}>The garden opens at seven</div> }`,
  title: `export default function A({ frame, fps, duration }) { return <div style={{ position: 'absolute', top: 160, left: 90, width: 900, textAlign: 'center', color: '#ffe14d', opacity: interpolate(frame, [0, 10, duration - 10, duration - 1], [0, 1, 1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }), textShadow: '0 6px 24px rgba(0,0,0,.6)', ${FONT}, fontWeight: 800, fontSize: 110, lineHeight: 1.05 }}>Before the rain starts</div> }`,
  card: `export default function A({ frame, fps }) { const s = spring({ frame, fps, stiffness: 120, damping: 18 })
    return <div style={{ position: 'absolute', left: '13%', top: '27%', width: '74%', height: '46%', transform: \`scale(\${interpolate(s, [0, 1], [0.8, 1])})\`, borderRadius: 48, background: 'linear-gradient(160deg,#20304acc,#0b1220cc)', boxShadow: '0 30px 90px rgba(0,0,0,.5)' }} /> }`,
  vignette: `export default function A() { return <div style={{ position: 'absolute', inset: 0, background: 'radial-gradient(ellipse at center, rgba(0,0,0,.02) 40%, rgba(0,0,0,.6) 100%)' }} /> }`,
  late: `export default function A({ frame }) { return frame < 45 ? <div /> : <div style={{ position: 'absolute', left: 200, top: 700, color: '#fff', ${FONT}, fontSize: 80 }}>then this</div> }`,
  flash: `export default function A({ frame }) { return frame === 17 ? <div style={{ position: 'absolute', left: 700, top: 333, width: 91, height: 57, background: '#0f8' }} /> : null }`,
  faint: `export default function A() { return <div style={{ position: 'absolute', right: 0, bottom: 0, width: 1, height: 1, background: 'rgba(255,255,255,0.004)' }} /> }`,
  shadow: `export default function A({ frame }) { return <div style={{ position: 'absolute', left: 300, top: 500, width: 100 + 6 * frame, height: 80 + 3 * frame, background: '#fa3', boxShadow: '0 0 60px 20px rgba(0,0,0,.4)', filter: 'blur(3px)' }} /> }`,
  grows: `export default function A({ frame }) { return <div style={{ position: 'absolute', left: 101 + 7 * frame, top: 211 + 5 * frame, width: 87, height: 61, borderRadius: 9, background: '#c3f' }} /> }`,
}
for (const [name, at] of Object.entries({ L: 'left: 0, top: 611', T: 'left: 333, top: 0', R: 'right: 0, top: 411', B: 'left: 517, bottom: 0', LT: 'left: 0, top: 0', RT: 'right: 0, top: 0', LB: 'left: 0, bottom: 0', RB: 'right: 0, bottom: 0' })) {
  JSX[`edge${name}`] = `export default function A({ frame }) { return <div style={{ position: 'absolute', ${at}, width: 63 + frame, height: 41, background: 'linear-gradient(90deg, #f06, #06f)' }} /> }`
}
const TEXT = 'the small garden behind the old station opens at seven and the first people to arrive are always the ones with the longest list'.split(' ')
function words(seconds) {
  const segs = []; let t = 0.1, i = 0
  while (t < seconds - 0.2) {
    const ws = [], start = t
    for (let k = 0; k < 4 && t < seconds - 0.1; k++, i++) { const word = TEXT[i % TEXT.length], d = 0.16 + 0.035 * word.length; ws.push({ word, start: +t.toFixed(3), end: +(t + d).toFixed(3) }); t += d }
    segs.push({ id: `c${segs.length}`, start: +start.toFixed(3), end: +t.toFixed(3), text: ws.map((w) => w.word).join(' '), words: ws })
    if (segs.length % 2 === 0) t += 0.3
  }
  return segs
}
const SPACES = {
  sdr_bt709: ['yuv420p', 'color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv', 'bt709'],
  hdr_hlg: ['yuv420p10le', 'color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv', 'arib-std-b67'],
  hdr_pq: ['yuv420p10le', 'color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv', 'smpte2084'],
}
/** Footage with sound, and ffprobe asked whether it is what it is meant to be. */
function clip(space, [w, h], fps) {
  const out = join(W, `clip-${space}-${w}x${h}-${fps}.mp4`), [pix, tags, trc] = SPACES[space]
  if (existsSync(out)) return out
  ff(['-f', 'lavfi', '-i', `testsrc2=s=${w}x${h}:r=${fps},noise=alls=10:allf=t,format=${pix},setparams=${tags}`, '-f', 'lavfi', '-i', 'sine=f=220:r=48000', '-t', '7',
    ...(space === 'sdr_bt709' ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21'] : ['-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '24', '-x265-params', `keyint=${fps}:min-keyint=${fps}:log-level=error`, '-tag:v', 'hvc1']), '-g', String(fps), '-c:a', 'aac', out])
  const said = spawnSync(process.env.MONTAJ_FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=color_transfer', '-of', 'csv=p=0', out], { encoding: 'utf8' }).stdout.trim()
  if (said !== trc) throw new Error(`the clip is ${said}, not ${trc}`)
  return out
}
const ov = (kind, start, end, more = {}) => ({ id: `${kind}-${start}`, type: 'overlay', src: kind, start, end, props: {}, ...more })
const HD = [1080, 1920]
/** name: [size, fps, colours, seconds, tracks of overlays (and what lies on top), more] */
const KINDS = {
  'SDR 1080x1920': [HD, 30, 'sdr_bt709', 3, [[ov('lower', 0.2, 2.4), ov('title', 2.4, 3)], [ov('bar', 0.7, 1.9)]], { captions: true, clips: 2 }],
  'HLG 1080x1920': [HD, 30, 'hdr_hlg', 3, [[ov('lower', 0.2, 2.4), ov('title', 2.4, 3)], [ov('bar', 0.7, 1.9)]], { captions: true, clips: 2 }],
  'PQ 1920x1080, 24 fps': [[1920, 1080], 24, 'hdr_pq', 3, [[ov('slide', 0.25, 2.5)], [ov('title', 0.5, 2)]], { captions: true, clips: 2 }],
  'SDR 1080x1350, 60 fps': [[1080, 1350], 60, 'sdr_bt709', 2, [[ov('slide', 0.1, 1.5)], [ov('shadow', 0.5, 1.7)]], { captions: true, clips: 2 }],
  'HLG 1080x1350': [[1080, 1350], 30, 'hdr_hlg', 2, [[ov('slide', 0.1, 1.5)], [ov('shadow', 0.5, 1.7)]], { captions: true, clips: 1 }],
  'SDR 1366x768': [[1366, 768], 30, 'sdr_bt709', 2, [[ov('lower', 0.2, 1.4)], [ov('grows', 0.5, 1.7)]], { captions: true, clips: 1 }],
  'PQ 1080x1920': [HD, 30, 'hdr_pq', 2, [[ov('lower', 0.2, 1.4)], [ov('shadow', 0.5, 1.7)]], { captions: true, clips: 1 }],
  'SDR 4K': [[2160, 3840], 30, 'sdr_bt709', 1.5, [[ov('lower', 0.1, 1.2)]], { captions: true, clips: 1 }],
  'HLG 4K': [[2160, 3840], 30, 'hdr_hlg', 1.5, [[ov('lower', 0.1, 1.2)]], { captions: true, clips: 1 }],
  'placed: moved, small, stretched, turned, see-through, animated, SDR': [HD, 30, 'sdr_bt709', 3, [
    [ov('lower', 0, 1, { offsetX: 7.3, offsetY: -11.1 }), ov('title', 1, 2, { opacity: 0.6, offsetX: -31.7 }), ov('lower', 2, 3, { scale: 0.5, offsetX: -20 })],
    [ov('grows', 0, 1, { rotation: 5 }), ov('grows', 1, 2, { scaleX: 1.3, scaleY: 0.8 }), ov('grows', 2, 3, { keyframes: [{ prop: 'offsetX', points: [{ t: 0, value: -20 }, { t: 1, value: 20 }] }, { prop: 'opacity', points: [{ t: 0, value: 0.3 }, { t: 0.5, value: 1 }] }] })],
  ], { clips: 1 }],
  'placed, HLG': [HD, 30, 'hdr_hlg', 3, [
    [ov('lower', 0, 1, { offsetX: 7.3, offsetY: -11.1 }), ov('title', 1, 2, { opacity: 0.6, offsetX: -31.7 }), ov('lower', 2, 3, { scale: 0.5, offsetX: -20 })],
    [ov('grows', 0, 1, { rotation: 5 }), ov('grows', 1, 2, { scaleX: 1.3, scaleY: 0.8 }), ov('grows', 2, 3, { keyframes: [{ prop: 'offsetX', points: [{ t: 0, value: -20 }, { t: 1, value: 20 }] }, { prop: 'opacity', points: [{ t: 0, value: 0.3 }, { t: 0.5, value: 1 }] }] })],
  ], { clips: 1 }],
  'every edge and corner, SDR': [HD, 30, 'sdr_bt709', 1, ['L', 'T', 'R', 'B', 'LT', 'RT', 'LB', 'RB'].map((e) => [ov(`edge${e}`, 0, 1)]), { clips: 1 }],
  'every edge and corner, HLG': [HD, 30, 'hdr_hlg', 1, ['L', 'T', 'R', 'B', 'LT', 'RT', 'LB', 'RB'].map((e) => [ov(`edge${e}`, 0, 1)]), { clips: 1 }],
  'every edge and corner, 1366x768': [[1366, 768], 30, 'sdr_bt709', 1, ['L', 'T', 'R', 'B', 'LT', 'RT', 'LB', 'RB'].map((e) => [ov(`edge${e}`, 0, 1)]), { clips: 1 }],
  'a faint pixel, one frame only, nothing at first, all of it, most of it': [HD, 30, 'sdr_bt709', 3, [[ov('faint', 0, 1), ov('flash', 1, 2), ov('vignette', 2, 3)], [ov('late', 0, 3)], [ov('card', 0.5, 2.5)]], { clips: 3 }],
  'the same, HLG': [HD, 30, 'hdr_hlg', 3, [[ov('faint', 0, 1), ov('flash', 1, 2), ov('vignette', 2, 3)], [ov('late', 0, 3)], [ov('card', 0.5, 2.5)]], { clips: 3 }],
  'motion blur': [HD, 30, 'sdr_bt709', 1.5, [[ov('grows', 0, 1.5)], [ov('shadow', 0.3, 1.2)]], { captions: true, clips: 1, settings: { motionBlur: 3 } }],
  'several chunks': [HD, 30, 'sdr_bt709', 3, [[ov('grows', 0, 3)], [ov('late', 0, 3)], [ov('lower', 0, 3)]], { captions: true, clips: 2, chunk: 13 }],
  'several chunks, HLG': [HD, 30, 'hdr_hlg', 3, [[ov('grows', 0, 3)], [ov('late', 0, 3)]], { captions: true, clips: 2, chunk: 13 }],
  'in slices': [HD, 30, 'sdr_bt709', 10, [[ov('grows', 0.5, 4.5), ov('shadow', 5, 9.5)], [ov('late', 0, 10)], [ov('lower', 1, 9)]], { captions: true, clips: 4, env: { MONTAJ_SLICE_BUDGET_MB: '1' }, must: /slicing: [2-9] slice\(s\)/ }],
  'pieces of one and two frames': [HD, 30, 'sdr_bt709', 2, [Array.from({ length: 24 }, (_, i) => ov(['grows', 'bar', 'edgeL', 'shadow'][i % 4], i / 15, (2 * i + 2 - (i % 2)) / 30))], { captions: true, clips: 2, must: /grouped \d+ short part\(s\)/ }],
  'pieces of one and two frames, HLG': [HD, 30, 'hdr_hlg', 1, [Array.from({ length: 12 }, (_, i) => ov(['grows', 'bar', 'edgeL', 'shadow'][i % 4], i / 15, (2 * i + 2 - (i % 2)) / 30))], { captions: true, clips: 1, must: /grouped \d+ short part\(s\)/ }],
  'an item above an overlay': [HD, 30, 'sdr_bt709', 2, [[ov('card', 0, 2)], [{ id: 'photo', type: 'image', start: 0.3, end: 1.7, scale: 0.4, offsetX: 12, offsetY: 8 }], [ov('lower', 0.5, 2)]], { captions: true, clips: 1 }],
  'both an HDR and an SDR file': [HD, 30, 'hdr_hlg', 1.5, [[ov('lower', 0.1, 1.4)]], { captions: true, clips: 1, args: ['--export', 'both'] }],
  'no overlay, no captions': [HD, 30, 'sdr_bt709', 2, [], { clips: 2 }],
  'the graphics for an editor': [HD, 30, 'sdr_bt709', 2, [[ov('lower', 0.1, 1.4, { offsetX: 3.3 }), ov('late', 1.4, 2)], [ov('grows', 0.5, 1.7, { opacity: 0.7 })]], { captions: true, clips: 1, editor: true }],
}
const packets = (f, map) => ff(['-i', f, ...(map ? ['-map', map] : []), '-c', 'copy', '-f', 'framemd5', '-']).split('\n').filter((l) => l && !l.startsWith('#software')).join('\n')
const walk = (d) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)])) : [])

let bad = 0, ran = 0, laidOn = 0, cutOf = 0
say('machine', process.platform, process.arch, `${os.cpus().length} processors ${os.cpus()[0]?.model.trim()}`, `node ${process.version}`)
for (const [name, [size, fps, space, seconds, tracks, more]] of Object.entries(KINDS)) {
  if (ONLY.length && !ONLY.some((o) => name.includes(o))) continue
  ran++
  const got = {}, n = more.clips
  for (const which of ['old', 'new']) {
    const dir = join(W, `k-${which}`), engine = join(ENGINES[which], 'montaj_assets', 'render')
    rmSync(dir, { recursive: true, force: true }); mkdirSync(join(dir, 'home', '.montaj'), { recursive: true }); mkdirSync(join(dir, 'p'), { recursive: true }); mkdirSync(join(dir, 'tmp'))
    if (more.chunk) writeFileSync(join(dir, 'home', '.montaj', 'config.json'), JSON.stringify({ render: { chunkSize: more.chunk } }))
    const photo = join(dir, 'p', 'photo.png'); ff(['-f', 'lavfi', '-i', 'mandelbrot=s=900x700', '-frames:v', '1', photo])
    const src = clip(space, size, fps), q = (t) => Math.round(t * fps) / fps
    const footage = Array.from({ length: n }, (_, i) => { const start = q((seconds * i) / n), end = q((seconds * (i + 1)) / n); return { id: `clip-${i}`, type: 'video', src, start, end, inPoint: q(0.4 * i), outPoint: q(0.4 * i + end - start), sourceDuration: 7 } })
    const placed = tracks.map((t) => t.map((item) => {
      if (item.type === 'image') return { ...item, src: photo }
      const jsx = join(dir, 'p', `${item.src}.jsx`); writeFileSync(jsx, JSX[item.src]); return { ...item, src: jsx }
    }))
    const file = join(dir, 'p', 'project.json')
    writeFileSync(file, JSON.stringify({ version: '0.2', id: 'made-up', status: 'final', projectType: 'editing', settings: { resolution: size, fps, colorSpace: space, ...more.settings }, tracks: [footage, ...placed], ...(more.captions ? { captions: { style: 'word-by-word', segments: words(seconds) } } : {}), assets: [], audio: {} }))
    const env = { ...process.env, PUPPETEER_CACHE_DIR: process.env.PUPPETEER_CACHE_DIR ?? join(os.homedir(), '.cache', 'puppeteer'), HOME: join(dir, 'home'), USERPROFILE: join(dir, 'home'), TMPDIR: join(dir, 'tmp'), TEMP: join(dir, 'tmp'), TMP: join(dir, 'tmp'), MONTAJ_WORKSPACE_DIR: dir, SUMS: join(dir, 'sums'), ...(more.editor ? { ONE_THREAD: '1' } : {}), ...more.env }
    const t = Date.now(), out = join(dir, 'out')
    mkdirSync(out)
    const r = spawnSync(process.execPath, ['--import', HOOK, ...(more.editor ? [join(engine, 'export-editor.js'), '--project', file, '--editor', 'premiere', '--out', out] : [join(engine, 'render.js'), file, '--out', join(out, 'film.mp4'), ...(more.args ?? [])])], { env, cwd: dir, encoding: 'utf8', maxBuffer: 1e9, timeout: 900e3 })
    if (r.status !== 0) { say('FAILED', name, which, `exit ${r.status ?? r.signal}`, `${r.stdout.slice(-300)} ${r.stderr.slice(-1800)}`); bad++; break }
    got[which] = {
      took: (Date.now() - t) / 1000, log: r.stderr,
      encodes: Object.fromEntries((existsSync(env.SUMS) ? readFileSync(env.SUMS, 'utf8') : '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((e, i, all) => [`${e.out}${all.slice(0, i).some((x) => x.out === e.out) ? ' again' : ''}`, e])),
      captures: Object.fromEntries(walk(join(dir, 'p', 'render', 'segments')).filter((f) => f.endsWith('.mkv')).sort().map((f) => [basename(f), packets(f)])),
      films: Object.fromEntries(walk(out).filter((f) => /\.(mp4|mov)$/.test(f) && !f.includes('.segments')).sort().map((f) => [basename(f), packets(f, '0:v:0')])),
    }
  }
  if (!got.new) continue
  // An HDR graph names its LUT by a path in the export's own folder.
  for (const which of ['old', 'new']) for (const e of Object.values(got[which].encodes)) e.graph = e.graph.replaceAll(`k-${which}`, 'k')
  const { old: a, new: b } = got, names = [...new Set([...Object.keys(a.encodes), ...Object.keys(b.encodes)])]
  let frames = 0, same = 0, laid = 0, cut = 0; const wrong = []
  for (const k of names) {
    const x = a.encodes[k], y = b.encodes[k]
    if (!x || !y || x.status !== 0 || y.status !== 0) { wrong.push(`${k}: ${!x || !y ? 'only in one' : x.err || y.err}`); continue }
    frames += Math.max(x.sums.length, y.sums.length); const ok = x.sums.filter((s, i) => s === y.sums[i]).length; same += ok
    if (ok !== x.sums.length || x.sums.length !== y.sums.length || !ok) wrong.push(`${k}: ${ok} of ${x.sums.length} and ${y.sums.length}, not the same: ${x.sums.flatMap((s, i) => (s === y.sums[i] ? [] : [i])).slice(0, 12).join(' ')}`)
    const here = (y.graph.match(/\[ovfmt\d+\]crop=/g) ?? []).length; laid += (y.graph.match(/\]setpts=N[^;]*\[ovfmt\d+\]|\[ovfmt\d+\](?=;)/g) ?? []).length; cut += here
    if (!here && x.graph !== y.graph) { let i = 0; while (x.graph[i] === y.graph[i]) i++; wrong.push(`${k}: another graph with nothing cut: ${x.graph.slice(i - 40, i + 60)} / ${y.graph.slice(i - 40, i + 60)}`) }
  }
  const eq = (p, r) => { const keys = [...new Set([...Object.keys(p), ...Object.keys(r)])]; return `${keys.filter((k) => p[k] !== undefined && p[k] === r[k]).length} of ${keys.length}` }
  const shapes = [...new Set(Object.values(b.encodes).flatMap((e) => e.graph.match(/\[ovfmt\d+\]crop=[\d:]+/g) ?? []))].map((s) => s.replace(/.*crop=/, ''))
  laidOn += laid; cutOf += cut
  // What a kind is there for has to have happened, in both.
  const seen = more.must ? ['old', 'new'].map((w) => got[w].log.split('\n').find((l) => more.must.test(l))) : []
  if (seen.some((l) => !l)) wrong.push(`it did not happen: ${more.must}, the log says ${b.log.split('\n').filter((l) => /slicing|grouped/.test(l)).join(' / ')}`)
  if (wrong.length || same !== frames || (!frames && Object.keys(a.encodes).length)) bad++
  const chunks = (b.log.match(/chunk \d+\/(\d+) \(/g) ?? []).length
  say(name, `frames before the encoder: ${same} of ${frames} the same, in ${names.length} encodes`, `overlays laid on ${laid}, cut ${cut}`, `captures the same ${eq(a.captures, b.captures)}`, `films the same ${eq(a.films, b.films)}`, `${a.took.toFixed(0)} and ${b.took.toFixed(0)} s${seen[1] ? `, ${seen[1].trim()}` : ''}${more.chunk ? `, ${chunks} chunk lines` : ''}`, `cuts ${shapes.slice(0, 5).join(' ')}`)
  for (const w of wrong.slice(0, 6)) say('BAD', name, w)
  for (const l of b.log.split('\n').filter((l) => /captured again|one frame to a picture/.test(l)).slice(0, 3)) say('log', l.slice(0, 260))
}
say(`${ran} kinds, ${bad} not the same`, `overlays laid on ${laidOn}, cut ${cutOf}`)
process.exit(bad || !ran ? 1 : 0)
