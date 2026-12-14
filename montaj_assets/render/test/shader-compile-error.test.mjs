// §879: a scene shader that fails to compile at draw time answers shader_compile, its own message first, never
// three_frame_blank with the compile error buried in "page errors".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { frameErrorCode, frameErrorMessage, shaderCompileMessage } from '../sample-frame.js'
import { threeFrameBlankError } from '../three-frame.js'

const COMPILE = "Montaj scene shader pass 2 compile failed: ERROR: 0:5: 'x' : undeclared identifier"

test('a compile failure buried in a three_frame_blank is shader_compile, its message alone', () => {
  const err = threeFrameBlankError({ overlay: 'scene3d', frame: 4, reason: 'canvas blank', attempts: 3, pageErrors: ['other', COMPILE, 'later'] })
  assert.equal(frameErrorCode(err), 'shader_compile')
  assert.equal(frameErrorMessage(err), COMPILE)
})

test('a compile failure in an overlay eval failure is shader_compile too', () => {
  const err = Object.assign(new Error(`overlay render error: ${COMPILE}`), { sampleError: 'overlay_eval_failed' })
  assert.equal(frameErrorCode(err), 'shader_compile')
  assert.equal(shaderCompileMessage(err), COMPILE)
})

test('other frame errors keep their code and message', () => {
  const blank = threeFrameBlankError({ overlay: 'scene3d', frame: 4, reason: 'lost', attempts: 3, pageErrors: ['nope'] })
  assert.equal(frameErrorCode(blank), 'three_frame_blank')
  assert.equal(frameErrorMessage(blank), blank.message)
  const plain = new Error('x')
  assert.equal(frameErrorCode(plain), 'sample_failed')
  assert.equal(shaderCompileMessage(plain), null)
})
