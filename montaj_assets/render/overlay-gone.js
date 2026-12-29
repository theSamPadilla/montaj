/**
 * An overlay that threw while it drew. React takes the whole of it off the page and the page itself stays, so every later
 * capture is an empty picture: a white shot, or footage with the overlay missing, in an export that ends as if all were well.
 *
 * Two things together say so, and neither alone: the page reported an error (a harmless console error does that too), and
 * React's root holds nothing. The page keeps its own element around the overlay in the root (bundle.js App), so an overlay that
 * draws nothing for a while still has a root that holds something. Before React's first draw the root is empty too: a caller that
 * has not set a frame yet gives it `startMs` to fill. A 3D scene that crashes empties the root a moment after its draw returned:
 * `settle` gives the page two frames first (250 ms at most), for a caller that asks once and not again on a next frame.
 *
 * renderer.js draws such a chunk once more on a fresh page, and stops the export when it happens again.
 */
import { basename } from 'node:path'

const ASK_LIMIT_MS = 5000

/** Whether `page` reported an error and its overlay is off the page. False when the page cannot be asked. */
export async function overlayGone(page, pageErrors = [], { startMs = 0, settle = false } = {}) {
  if (!pageErrors.length && !settle) return false // settle: the error can arrive while the page is asked
  let timer
  const asked = page.evaluate(async (ms, settle) => {
    if (settle) await new Promise((r) => { const t = setTimeout(r, 250); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r() })) })
    const root = document.getElementById('root'), empty = () => !!root && root.childElementCount === 0
    for (const until = Date.now() + ms; empty() && Date.now() < until;) await new Promise((r) => setTimeout(r, 50))
    return empty()
  }, startMs, settle).catch(() => false)
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), startMs + ASK_LIMIT_MS) })
  try { return await Promise.race([asked, late]) && pageErrors.length > 0 } finally { clearTimeout(timer) }
}

const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`

/** The overlay as a person would point at it: 'The 3D scene "kitchen" at 0:12', 'The overlay "title card" at 0:03'. */
export function overlayInWords({ componentPath, props, scene3d, cinematic, startSeconds } = {}) {
  const scene = scene3d === true || cinematic === true
  const name = scene ? props?.scene : basename(String(componentPath ?? '')).replace(/\.\w+$/, '').replace(/[_-]+/g, ' ')
  const named = typeof name === 'string' && name.trim() ? ` "${name.trim()}"` : ''
  return `The ${scene ? '3D scene' : 'overlay'}${named}${Number.isFinite(startSeconds) ? ` at ${clock(startSeconds)}` : ''}`
}

/** The chunk's failure. `message` is written for the person; `details` (the page's own errors) is for the log. */
export class OverlayGoneError extends Error {
  constructor(job, pageErrors) {
    super(`${overlayInWords(job)} stopped drawing, so the export stopped too. Open it in the editor and fix or replace it, then export again.`)
    this.code = 'overlay_gone'
    this.details = pageErrors.join(' | ')
  }
}

export const isOverlayGone = (err) => !!err && typeof err === 'object' && err.code === 'overlay_gone'
