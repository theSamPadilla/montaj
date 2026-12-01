// montaj_assets/render/fx-read.js
//
// A 3D page's reads of its scene's frames file (the Montaj app's bake/<key>.fx, its fires; montaj does not
// make it): a render chunk draws only its own frames, and a frames file can be hundreds of megabytes, so the
// page reads byte ranges through the host instead of holding the file in its props (as `physicsBake` does).
// The page's file:// context cannot fetch a file itself.
//
//   installFxRead(page, { boundary }) exposes window.__montajReadRange(path, offset, length) -> base64
//
// A path is read only when it is a frames file in a project's models folder (models/bake/<32 hex>.fx, or
// models/scenes/<name>/bake/<32 hex>.fx), reached through no link and no `..`, inside the page's read
// boundary (overlay-build.js overlayReadBoundary); anything else is refused with an error the page sees.
import { open } from 'node:fs/promises'
import { realpathSync, lstatSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { fromFileHref } from './file-url.js'

const FX_PATH = /[\\/]models[\\/](?:scenes[\\/][a-z0-9-]+[\\/])?bake[\\/][0-9a-f]{32}\.fx$/
/** The most one read returns (a batch of a big fire's frames is a few megabytes). */
export const FX_READ_MAX = 64 * 1024 * 1024

/**
 * §814 T3.4: the props as a cache key sees them. A scene's frames file (`physicsFx`, { path, digest }) is keyed by its digest alone: the
 * app re-keys a bake by the scene file's bytes, so an edit that leaves the fires alone (a camera move: the bake key leaves the camera
 * out) copies the same frames file under a new name, and its path would miss every cached chunk and sample over a file whose bytes did
 * not change. The page still gets the path; only the keys leave it out. Other props pass through as they are.
 */
export function keyProps(props) {
  if (!props || typeof props !== 'object' || Array.isArray(props)) return props
  const fx = props.physicsFx
  if (!fx || typeof fx !== 'object' || typeof fx.digest !== 'string') return props
  return { ...props, physicsFx: { digest: fx.digest } }
}
const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)

/** The page's path as a filesystem path: the props rewrite every absolute path to a file:// href (bundle.js rewritePathsToFileUrls). */
export function fxPathOf(path) {
  if (typeof path !== 'string') return null
  if (/^file:\/\//i.test(path)) { try { return fromFileHref(path) } catch { return null } }
  return path
}

/** Whether a page may read `path`: a models bake .fx, linked nowhere, inside `boundary`. */
export function fxReadable(path, boundary) {
  path = fxPathOf(path)
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || path.split(/[\\/]/).includes('..')) return false
  if (!FX_PATH.test(path)) return false
  let real
  try { real = realpathSync(path) } catch { return false }
  if (!same(real, resolve(path))) return false // a link somewhere in it
  try { const st = lstatSync(real); if (st.isSymbolicLink() || !st.isFile()) return false } catch { return false }
  return !!(boundary && typeof boundary.allows === 'function' && boundary.allows(real))
}

/** `length` bytes of `path` from `offset`, as base64; throws for a path the page may not read or a bad range. */
export async function readFxRange(path, offset, length, boundary, handles = null) {
  if (!fxReadable(path, boundary)) throw new Error(`[montaj] not a frames file this page may read: ${path}`)
  path = fxPathOf(path)
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || length > FX_READ_MAX) {
    throw new Error(`[montaj] a frames file read out of range: ${offset}+${length}`)
  }
  // one handle a path for the page's life (handles): the file it opened first is the one it reads, even if the app prunes the bake or
  // writes a new one under the same name while the chunk renders
  const own = !handles, fh = own ? await open(path, 'r') : await (handles.get(path) || handles.set(path, open(path, 'r')).get(path))
  try {
    const buf = Buffer.alloc(length)
    let got = 0
    while (got < length) {
      const { bytesRead } = await fh.read(buf, got, length - got, offset + got)
      if (bytesRead === 0) break
      got += bytesRead
    }
    return buf.subarray(0, got).toString('base64')
  } finally {
    if (own) await fh.close()
  }
}

/** Expose the read to `page` (before it loads). */
export async function installFxRead(page, { boundary }) {
  if (!page || typeof page.exposeFunction !== 'function') return // a test's page double
  const handles = new Map()
  await page.exposeFunction('__montajReadRange', (path, offset, length) => readFxRange(path, offset, length, boundary, handles))
  if (typeof page.once === 'function') page.once('close', () => { for (const p of handles.values()) p.then((fh) => fh.close()).catch(() => {}); handles.clear() })
}
