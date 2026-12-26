/**
 * Ends render.js after a stop from outside (SIGTERM, SIGHUP: serve cancels an export, or a newer one takes its place).
 *
 * With a Chrome open, Puppeteer's own handler keeps Node alive on the signal and only kills the Chrome. The render was then
 * left to end by itself: one that waited for something that never came stayed for good, and one with nothing left to wait
 * for ended with code 0, as if the export were done. Now it gets STOP_GRACE_MS to fail and clean up as it does for any
 * error, and always ends with a code that is not 0. With no Chrome open or starting it ends at once, as it did before. A
 * second signal changes nothing: a closed terminal sends two, and ending at once would cut the clean-up short. A normal end
 * is untouched. (Windows has no such signal: serve ends the process tree there.)
 *
 * What still runs below it when it ends is killed: a Chrome leads a process group of its own, so nobody else would find it
 * afterwards, and Puppeteer's own exit handler misses every second one (22.15 changes its list while it walks it).
 */
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { constants } from 'node:os'

export const STOP_GRACE_MS = 5000

/** Every process below `pid`, by parent, those in groups of their own included: { pid, command }. */
export function below(pid = process.pid) {
  const ps = spawnSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 10_000, maxBuffer: 1 << 28 })
  const rows = (ps.stdout ?? '').split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter((m) => m && Number(m[1]) !== ps.pid)
    .map((m) => ({ pid: Number(m[1]), parent: Number(m[2]), command: m[3] }))
  const found = new Map()
  for (const todo = [pid]; todo.length;) {
    const at = todo.pop()
    for (const r of rows) if (r.parent === at && !found.has(r.pid)) { found.set(r.pid, r); todo.push(r.pid) }
  }
  return [...found.values()]
}

/** The profile folders Puppeteer made for the Chromes among `found`. */
const profilesOf = (found) => found.map((r) => /--user-data-dir=(.*?puppeteer_dev_chrome_profile-\w+)/.exec(r.command)?.[1]).filter(Boolean)

/**
 * What a stopped render leaves behind: `note()` at the stop, `clear()` at the end. Puppeteer removes a Chrome's profile
 * folder before it kills the Chrome, which may write it again, so the folders go once more when the Chromes are dead.
 */
export function leftovers() {
  const profiles = new Set()
  const note = () => { const found = below(); for (const p of profilesOf(found)) profiles.add(p); return found }
  const clear = () => {
    for (const { pid } of note()) try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
    // A killed Chrome's helpers can still write for a moment: until the folders were gone twice in a row, 1 s at most.
    for (let gone = 0, n = 0; profiles.size && gone < 2 && n < 20; n++) {
      gone = [...profiles].some((p) => existsSync(p)) ? 0 : gone + 1
      for (const p of profiles) try { rmSync(p, { recursive: true, force: true }) } catch { /* the next round */ }
      if (gone < 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
  }
  return { note, clear }
}

/** Installed once, by render.js as a program. `busy()`: whether a Chrome of the render is open or starting. */
export function endOnStop({ busy, graceMs = STOP_GRACE_MS, proc = process, left = leftovers() }) {
  let code = 0
  const stop = (signal) => {
    if (code) return
    code = 128 + (constants.signals[signal] ?? 15)
    if (!busy()) return proc.exit(code)
    left.note() // before Puppeteer's own handler, which comes after this one
    setTimeout(() => {
      proc.stderr.write(`[montaj render] stopped (${signal}): ended after ${graceMs / 1000} s, something was still waiting\n`)
      proc.exit(code)
    }, graceMs).unref()
  }
  for (const s of ['SIGTERM', 'SIGHUP']) proc.on(s, stop)
  proc.on('exit', (c) => {
    if (!code) return
    if (!c) proc.exitCode = code
    left.clear()
  })
}
