// §814 T3.4: keyProps, the props as the segment and sample caches key them
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { keyProps } from '../fx-read.js'

test('keyProps keeps a frames file\'s digest and drops its path; anything else passes through untouched', () => {
  const p = { sceneJson: '{}', physicsBake: 'AAAA', physicsFx: { path: '/p/models/bake/k.fx', digest: '0123456789abcdef' } }
  assert.deepEqual(keyProps(p), { sceneJson: '{}', physicsBake: 'AAAA', physicsFx: { digest: '0123456789abcdef' } })
  assert.equal(p.physicsFx.path, '/p/models/bake/k.fx', 'the page\'s props are not touched')
  const plain = { a: 1 }
  assert.equal(keyProps(plain), plain)
  assert.equal(keyProps(null), null)
  const odd = { physicsFx: { path: '/x' } }
  assert.equal(keyProps(odd), odd, 'no digest: left as it is')
})
