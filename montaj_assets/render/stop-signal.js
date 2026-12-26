/**
 * Ends render.js after a stop from outside (SIGTERM, SIGHUP: serve cancels an export, or a newer one takes its place).
 *
 * With a Chrome open, Puppeteer's own handler keeps Node alive on the signal and only kills the Chrome. The render was then
 * left to end by itself: one that waited for something that never came stayed for good, and one with nothing left to wait
 * for ended with code 0, as if the export were done. Now it gets STOP_GRACE_MS to fail and clean up as it does for any
 * error, and always ends with a code that is not 0. With no Chrome open it ends at once, as it did before. A normal end
 * is untouched. (Windows has no such signal: serve ends the process tree there.)
 */
import { constants } from 'node:os'

export const STOP_GRACE_MS = 5000

/** Installed once, by render.js as a program. `busy()`: whether a Chrome of the render is open. */
export function endOnStop({ busy, graceMs = STOP_GRACE_MS, proc = process }) {
  let code = 0
  const stop = (signal) => {
    if (code) return proc.exit(code) // a second one: now
    code = 128 + (constants.signals[signal] ?? 15)
    if (!busy()) return proc.exit(code)
    setTimeout(() => {
      proc.stderr.write(`[montaj render] stopped (${signal}): ended after ${graceMs / 1000} s, something was still waiting\n`)
      proc.exit(code)
    }, graceMs).unref()
  }
  for (const s of ['SIGTERM', 'SIGHUP']) proc.on(s, stop)
  proc.on('exit', (c) => { if (code && !c) proc.exitCode = code })
}
