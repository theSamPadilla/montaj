// A Chrome that agrees to close and never exits must not hold the render: it is ended after a limit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeBrowser } from '../renderer.js'

const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
/** A process with a child of its own, in a group of its own, as puppeteer starts Chrome. */
async function group() {
  const proc = spawn(process.execPath, ['-e', "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1e3)"], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  const [out] = await once(proc.stdout, 'data')
  return { proc, helper: Number(String(out)) }
}

test('closeBrowser: a browser that never exits is ended with its helpers', { timeout: 20_000, skip: process.platform === 'win32' }, async () => {
  const { proc, helper } = await group()
  const exited = once(proc, 'exit')
  await closeBrowser({ process: () => proc, close: () => new Promise(() => {}) }, 200)
  assert.equal((await exited)[1], 'SIGKILL')
  for (let i = 0; i < 100 && alive(helper); i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(alive(helper), false)
})

test('closeBrowser: one that closes in time is left alone, and its error still comes through', async () => {
  const { proc, helper } = await group()
  try {
    await closeBrowser({ process: () => proc, close: async () => {} }, 5000)
    assert.equal(proc.signalCode, null)
    await assert.rejects(closeBrowser({ process: () => proc, close: async () => { throw new Error('boom') } }, 5000), /boom/)
    assert.equal(alive(helper), true)
  } finally {
    try { process.kill(-proc.pid, 'SIGKILL') } catch { proc.kill('SIGKILL') }
  }
})
