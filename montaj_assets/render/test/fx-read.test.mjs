import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync, renameSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fxReadable, readFxRange, FX_READ_MAX } from '../fx-read.js'

const K = 'a'.repeat(32)
function project() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fx-read-')))
  const bake = join(dir, 'models', 'bake'), sbake = join(dir, 'models', 'scenes', 's1', 'bake')
  mkdirSync(bake, { recursive: true }); mkdirSync(sbake, { recursive: true })
  const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i & 255))
  writeFileSync(join(bake, `${K}.fx`), bytes); writeFileSync(join(sbake, `${K}.fx`), bytes)
  const boundary = { allows: (p) => p.startsWith(dir) }
  return { dir, bake, sbake, bytes, boundary }
}

test('a page reads byte ranges of its scene\'s frames file, in the project\'s models folder', async () => {
  const P = project()
  try {
    for (const f of [join(P.bake, `${K}.fx`), join(P.sbake, `${K}.fx`)]) {
      assert.equal(fxReadable(f, P.boundary), true)
      assert.deepEqual(Buffer.from(await readFxRange(f, 10, 20, P.boundary), 'base64'), P.bytes.subarray(10, 30))
    }
    assert.equal(Buffer.from(await readFxRange(join(P.bake, `${K}.fx`), 990, 50, P.boundary), 'base64').length, 10, 'a read past the end is short')
    // the props carry it as a file:// href (bundle.js rewritePathsToFileUrls)
    const href = pathToFileURL(join(P.bake, `${K}.fx`)).href
    assert.equal(fxReadable(href, P.boundary), true)
    assert.deepEqual(Buffer.from(await readFxRange(href, 0, 4, P.boundary), 'base64'), P.bytes.subarray(0, 4))
    // a page's handle keeps the file it opened: replaced under the same name mid-render, it still reads the first
    const handles = new Map(), f = join(P.bake, `${K}.fx`)
    await readFxRange(f, 0, 4, P.boundary, handles)
    writeFileSync(f + '.tmp', Buffer.alloc(1000, 7)); renameSync(f + '.tmp', f)
    assert.deepEqual(Buffer.from(await readFxRange(f, 10, 4, P.boundary, handles), 'base64'), P.bytes.subarray(10, 14))
    for (const h of handles.values()) await (await h).close()
  } finally { rmSync(P.dir, { recursive: true, force: true }) }
})

test('refused: outside the models bake folder, a `..`, a link (the file or a folder), another name, outside the boundary, a bad range', async () => {
  const P = project()
  try {
    const good = join(P.bake, `${K}.fx`)
    writeFileSync(join(P.dir, `${K}.fx`), 'x'); writeFileSync(join(P.bake, 'notes.fx'), 'x')
    assert.equal(fxReadable(join(P.dir, `${K}.fx`), P.boundary), false, 'not in models/bake')
    assert.equal(fxReadable(join(P.bake, 'notes.fx'), P.boundary), false, 'not a bake key')
    assert.equal(fxReadable(`${P.bake}/../bake/${K}.fx`, P.boundary), false, 'a ..')
    assert.equal(fxReadable(`models/bake/${K}.fx`, P.boundary), false, 'relative')
    const L = 'b'.repeat(32)
    symlinkSync(good, join(P.bake, `${L}.fx`))
    assert.equal(fxReadable(join(P.bake, `${L}.fx`), P.boundary), false, 'the file a link')
    mkdirSync(join(P.dir, 'real', 'bake'), { recursive: true }); writeFileSync(join(P.dir, 'real', 'bake', `${K}.fx`), 'x')
    mkdirSync(join(P.dir, 'models', 'scenes', 's2'), { recursive: true })
    symlinkSync(join(P.dir, 'real', 'bake'), join(P.dir, 'models', 'scenes', 's2', 'bake'))
    assert.equal(fxReadable(join(P.dir, 'models', 'scenes', 's2', 'bake', `${K}.fx`), P.boundary), false, 'a folder a link')
    assert.equal(fxReadable(good, { allows: () => false }), false, 'outside the boundary')
    await assert.rejects(readFxRange(join(P.dir, `${K}.fx`), 0, 1, P.boundary), /not a frames file/)
    await assert.rejects(readFxRange(good, -1, 1, P.boundary), /out of range/)
    await assert.rejects(readFxRange(good, 0, FX_READ_MAX + 1, P.boundary), /out of range/)
    await assert.rejects(readFxRange(good, 0.5, 1, P.boundary), /out of range/)
  } finally { rmSync(P.dir, { recursive: true, force: true }) }
})
