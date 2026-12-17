/**
 * bundle.js — Compile a JSX overlay/caption component into a self-contained HTML page
 * loadable by Puppeteer.
 *
 * The entry shim:
 *   - Imports the component
 *   - Mounts it into #root with initial frame=0
 *   - Exposes window.__setFrame(n) which calls flushSync so React updates synchronously
 *     before Puppeteer takes the next screenshot
 */
import esbuild from 'esbuild'
import { writeFileSync, readFileSync, mkdirSync, rmSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { tmpdir } from 'os'
import { randomBytes } from 'crypto'
import { propFilePath, toFileHref, fontsCssHref } from './file-url.js'
import { overlayEsbuildOptions, overlayInputsFromMetafile, overlayReadBoundary, resolveFilePath } from './overlay-build.js'
import { overlayPageCspMeta, pageNeedsGoogleFonts } from './page-guard.js'
import { parseGoogleFonts } from './google-fonts.js'

// resolveFilePath lives in overlay-build.js now (the read boundary resolves
// props paths with it too); re-exported for this file's existing importers.
export { resolveFilePath }

const __dirname = dirname(fileURLToPath(import.meta.url))
// `core/` and `node_modules/` are siblings of bundle.js — always resolve via
// __dirname, not via process.env.MONTAJ_ROOT (which points at the Python
// project root and now sits two levels above us under montaj_assets/render/).

/**
 * Compile a component into a temp directory containing index.html + bundle.js.
 *
 * @param {Object} opts
 * @param {string}  opts.componentPath   - Absolute path to the .jsx file
 * @param {Object}  opts.props           - Props to pass (from project.json item, minus id/type/start/end/src)
 * @param {number}  opts.fps
 * @param {number}  opts.durationFrames  - Total frames this segment runs for
 * @param {number}  opts.width
 * @param {number}  opts.height
 * @param {number}  [opts.offsetX]   - Percent of frame width.  Read ONLY when `keyframes` is non-empty.
 * @param {number}  [opts.offsetY]   - Percent of frame height. Read ONLY when `keyframes` is non-empty.
 * @param {number}  [opts.scale]     - Frame-size multiplier.   Read ONLY when `keyframes` is non-empty.
 * @param {number}  [opts.scaleX]    - Width multiplier, as AUTHORED. Absent stays absent,
 *   and the bake resolves it to the (animated) `scale`. Read ONLY when `keyframes` is non-empty.
 * @param {number}  [opts.scaleY]    - Height multiplier, ditto.
 * @param {number}  [opts.rotation]  - Degrees.                 Read ONLY when `keyframes` is non-empty.
 * @param {number}  [opts.opacity]   - 0-1.                     Read ONLY when `keyframes` is non-empty.
 * @param {import('@bycrux/timeline-core').KeyframeTrack[]|null} [opts.keyframes]
 *   The item's keyframe tracks. Non-empty ⇒ the shim BAKES this item's transform
 *   into the capture per frame (see `generateShim`); absent/empty ⇒ the shim is
 *   byte-identical to the pre-SP9b one and the scalars above are ignored,
 *   exactly as they always were. Overlay positioning for a keyframe-free item
 *   still happens entirely at ffmpeg composite time.
 * @param {string} [opts.fontsBaseDir]
 *   Absolute filesystem DIRECTORY path holding a vendored `fonts.css`. Set ⇒ the
 *   page links that one stylesheet over `file://` instead of reaching
 *   fonts.googleapis.com. Unset (the default, and every OSS caller) ⇒ the page is
 *   byte-identical to before. See `vendoredFontsHref` for the shape and the why.
 * @param {boolean} [opts.stubIcons]  Leave the icon packages out of the bundle (for an overlay known to use none).
 * @param {boolean} [opts.awaitMount]  The first frame waits for the overlay's mount: for a page opened without an idle wait.
 * @param {string} [opts.projectDir]
 *   The project's directory, a root of the read boundary (overlay-build.js).
 * @returns {Promise<{ htmlPath: string, workDir: string, inputs: string[],
 *   boundary: object, needsGoogleFonts: boolean }>}
 *   `boundary` is this page's read boundary (overlayReadBoundary): the bundle
 *   was built under it, and the page must be loaded under it too (page-guard.js
 *   installPageGuard). `needsGoogleFonts` is whether the page links
 *   fonts.googleapis.com, the one case its guard lets the font hosts through.
 */
// `scaleX`/`scaleY` have NO default. The resolver in @bycrux/timeline-core
// (geometryAt) treats a present scaleX/scaleY as authored and reads it ahead of
// the animated `scale`; defaulting them to `scale` here froze an overlay that
// keyframes only `scale` at its static size. Left undefined, they drop out of
// the bake's JSON and geometryAt falls back to the animated `scale`, exactly as
// the preview does.
export async function bundleComponent({ componentPath, props, fps, durationFrames, width, height, offsetX = 0, offsetY = 0, scale = 1, scaleX, scaleY, rotation = 0, opacity = 1, keyframes = null, opaque = false, googleFonts = [], fontsBaseDir = '', projectDir = null, stubIcons = false, awaitMount = false }) {
  const id      = randomBytes(8).toString('hex')
  const workDir = join(tmpdir(), `montaj-bundle-${id}`)
  mkdirSync(workDir, { recursive: true })
  liveBundles.add(workDir)
  // What this overlay may read, at bundle time (the esbuild guard below) and at
  // run time (the page guard its caller installs): see overlayReadBoundary.
  const boundary = overlayReadBoundary({ projectDir, workDir, fontsDir: fontsBaseDir, props, files: [componentPath] })

  const shimPath   = join(workDir, 'shim.jsx')
  const bundlePath = join(workDir, 'bundle.js')
  const htmlPath   = join(workDir, 'index.html')

  // The MINIMAL `GeometryItem` (@bycrux/timeline-core/src/geometry.js) the bake
  // needs: the animatable scalars, which `geometryAt` falls back to for any
  // prop the item does not animate, plus the tracks themselves. `null` — the
  // overwhelmingly common case — means "no bake", and generateShim then emits
  // exactly the shim it emitted before keyframes existed.
  //
  // `scaleX`/`scaleY` ride alongside `scale`, not instead of it: `geometryAt`
  // resolves each axis as `sampleTrack(scaleX) ?? item.scaleX ?? <resolved
  // scale>`, so dropping the per-axis pair would snap a non-uniform item that
  // animates only, say, opacity back to a uniform box, while dropping `scale`
  // would break the fallback every uniform item still relies on. An axis the
  // item did not author is undefined here and JSON.stringify leaves it out.
  const bakeGeometry = Array.isArray(keyframes) && keyframes.length > 0
    ? { offsetX, offsetY, scale, scaleX, scaleY, rotation, opacity, keyframes }
    : null

  // §734: big props (a 3D shot's scene) go into the page, not the bundle.
  const propsJson = shimPropsJson(props)
  const propsInPage = Buffer.byteLength(propsJson) >= PROPS_IN_PAGE_MIN_BYTES
  writeFileSync(shimPath, generateShim(componentPath, props, fps, durationFrames, bakeGeometry, { propsJson, propsInPage, awaitMount }))

  // Same resolution as every other overlay bundle (overlay-build.js): the
  // carousel renderer and the editor preview (preview-bundle.js) share these
  // options, so an overlay's imports resolve the same way in all three.
  // metafile lists every file the bundle read. Its keys are relative to the
  // options' absWorkingDir (render's own dir, not the caller's cwd), so that is
  // what they resolve against. `inputs` is the user's own files only (no
  // engine, no generated shim); the sample cache records them so it can notice
  // an edited import.
  const options = overlayEsbuildOptions({ boundary })
  // Opt-in: an exported page whose overlay uses no icon, and a sample of the host's own ready 3D stage (scene3d.js isReadyStage), leave the
  // icon packages out. Off for every render and every other sample.
  if (stubIcons) {
    // `overlay-runtime/icons.js` re-exports whole packages (5 MB of Phosphor, 1.5 MB of Font Awesome); a stub in the
    // bundle's own work dir (inside the read boundary) stands in for them.
    const stub = join(workDir, 'icon-stub.js')
    writeFileSync(stub, 'export const FontAwesomeIcon = () => null\nexport default {}\n')
    options.alias = { ...options.alias, '@phosphor-icons/react': stub, '@fortawesome/free-solid-svg-icons': stub, '@fortawesome/free-brands-svg-icons': stub, '@fortawesome/react-fontawesome': stub }
  }
  let result
  try {
    result = await esbuild.build({
      ...options,
      entryPoints: [shimPath],
      outfile:     bundlePath,
      metafile:    true,
    })
  } catch (err) {
    cleanupBundle(workDir)
    throw err
  }
  const inputs = overlayInputsFromMetafile(result.metafile, options.absWorkingDir, { exclude: [workDir] })

  const html = generateHtml(width, height, opaque, googleFonts, fontsBaseDir, [...boundary.urls, ...boundary.onDemandUrls])
  writeFileSync(htmlPath, propsInPage ? withPropsDataBlock(html, propsJson) : html)

  return { htmlPath, workDir, inputs, boundary, needsGoogleFonts: pageNeedsGoogleFonts(html) }
}

/** Remove the temp directory for a bundle. Call after the WebM segment is encoded. */
export function cleanupBundle(workDir) {
  rmSync(workDir, { recursive: true, force: true })
  liveBundles.delete(workDir)
}

/** Every bundle's temp directory not yet cleaned up, from the moment it is made (bundling takes a while). */
const liveBundles = new Set()

/** Remove every bundle directory this process still holds: for an exit hook (export-editor.js), so it never throws. */
export function removeLiveBundles() {
  for (const dir of liveBundles) {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  liveBundles.clear()
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Recursively rewrite the files props name (propFilePath: an absolute path, or
 * a host's `/api/files?path=` URL) to file:// URLs so they resolve in
 * Puppeteer's file:// page context. Any other string is left as it is.
 */
function rewritePathsToFileUrls(value) {
  const file = propFilePath(value)
  if (file !== null) {
    // Resolve the actual path on disk — macOS screenshot filenames contain narrow
    // no-break spaces (\u202f) that don't match the regular spaces in project.json.
    const resolved = resolveFilePath(file) ?? file
    return toFileHref(resolved)
  }
  if (Array.isArray(value)) {
    return value.map(rewritePathsToFileUrls)
  }
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = rewritePathsToFileUrls(v)
    return out
  }
  return value
}

/**
 * §734: the text of an overlay's props as the shim declares them (absolute paths as file:// URLs, rewritePathsToFileUrls).
 * One function for the shim and the page's data block, so both carry the same props.
 */
export function shimPropsJson(props) {
  return JSON.stringify(rewritePathsToFileUrls(props))
}

/**
 * §734: props whose text is at least this many bytes ride in the page's HTML as a JSON data block (propsDataBlock), not in
 * the bundle. A 3D shot's props carry its whole scene (render/scene3d.js inlines a by-reference shot: 85 to 100 MB on a real
 * project), and as a string literal in the shim esbuild parsed every byte of it, once per shot (an 11-shot sample sheet fed
 * it about 1 GB). The page parses the same text either way. Smaller props stay in the shim exactly as before.
 */
export const PROPS_IN_PAGE_MIN_BYTES = 256 * 1024
export const PROPS_DATA_BLOCK_ID = '__montaj_props'

/**
 * The page's data block for props text `json` (shimPropsJson's): a <script type="application/json">, which the page never
 * runs and the CSP never blocks. Every `<` is written as its JSON escape (it can only appear inside a string), so no text in
 * the props can close the element or start a comment; JSON.parse reads the escape back as `<`.
 */
export function propsDataBlock(json) {
  return `<script type="application/json" id="${PROPS_DATA_BLOCK_ID}">${json.replace(/</g, '\\u003c')}</script>`
}

/** `html` (generateHtml's) with the props' data block just before the bundle's script, so it is in the page when the shim runs. */
export function withPropsDataBlock(html, json) {
  const tag = '<script type="module" src="bundle.js"></script>'
  if (!html.includes(tag)) throw new Error('the overlay page has no bundle script to put the props before')
  return html.replace(tag, () => `${propsDataBlock(json)}\n${tag}`)
}

/**
 * Write the entry shim for one segment.
 *
 * @param {string} componentPath
 * @param {object} props
 * @param {number} fps
 * @param {number} durationFrames
 * @param {{offsetX:number, offsetY:number, scale:number, scaleX:number, scaleY:number, rotation:number, opacity:number, keyframes:object[]}|null} [bakeGeometry]
 *   Non-null ⇒ this item is KEYFRAMED and the shim wraps the component in a
 *   full-design-canvas layer whose CSS transform is re-derived every frame from
 *   `geometryAt(item, 'overlay', frame / fps)`.
 *
 *   WHY BAKE AT ALL: the ffmpeg composite (buildOverlayFilterParts,
 *   encode-segment.js) positions an overlay ONCE for the whole segment — there
 *   is no per-frame hook in the filter graph. The only per-frame surface the
 *   render owns is this browser page, so an animated transform has to be
 *   captured INTO the frames. encode-segment.js then composites a keyframed
 *   overlay full-canvas at (0,0), because the geometry is already in the pixels.
 *
 *   WHY IT MATCHES THE PREVIEW: the transform string, the transform ORDER and
 *   `transformOrigin: 'center center'` below are copied from the editor preview's
 *   own wrapper (OverlayItemsLayer.tsx), which is likewise `absolute inset-0`
 *   over the frame — so `translate(%)` is percent-of-frame on both sides. Both
 *   engines ask the SAME `geometryAt` for the SAME instant. There is deliberately
 *   NO easing/interpolation math here: curve evaluation lives only in
 *   @bycrux/timeline-core/src/curves.js, and any lerp appearing in this file
 *   would be a parity bug, not an optimization.
 *
 *   The two-argument `scale(sx, sy)` is emitted UNCONDITIONALLY, including when
 *   the two axes are equal. That is not an oversight to tidy up: parity here is
 *   asserted on the transform STRING (test/overlay-transform-parity.test.mjs),
 *   the preview emits the two-argument form unconditionally too, and `scale(2)`
 *   is CSS-equivalent to `scale(2, 2)` but not string-equal — so a
 *   `sx === sy → scale(s)` shortcut would break the comparison for every
 *   legacy uniform overlay while changing nothing about the pixels.
 *
 *   `localT = frame / fps` is correct because this shim's frame 0 IS the
 *   overlay item's own (frame-quantized) `start`: collectPuppeteerSegments
 *   (render.js) emits one segment per overlay item spanning exactly
 *   [item.start, item.end], and renderChunk (renderer.js) passes the
 *   SEGMENT-relative frame index to `__setFrame` — a chunked render continues
 *   the count (`frameStart = i * chunkSize`) rather than restarting at 0, and
 *   only the PNG *filename* uses the chunk-local index.
 *
 *   Every interpolation below is the empty string when `bakeGeometry` is null,
 *   so a keyframe-free overlay's shim source is byte-identical to the pre-SP9b
 *   one. That identity is load-bearing: it is what keeps the render goldens
 *   valid for every project that does not animate anything.
 */
// Exported for test/shim-bake.test.mjs only — nothing else calls it directly.
// The byte-identity of the un-baked shim is a hard contract, and the only way to
// pin a contract about generated SOURCE is to read the source.
export function generateShim(componentPath, props, fps, durationFrames, bakeGeometry = null, { propsJson = null, propsInPage = false, awaitMount = false } = {}) {
  // `fps` and `durationFrames` are the only values interpolated RAW into the
  // generated JS (everything else goes through JSON.stringify, which quotes and
  // escapes). They originate in project.json — `settings.fps || 30` in
  // render.js — which is agent- and user-authored, so a non-numeric value would
  // land as executable source rather than as a number. Coerce them to finite
  // numbers here, at the single point where the source is built, so every
  // interpolation site below is covered at once rather than each caller having
  // to remember. A valid numeric fps is unaffected; a numeric STRING ("30")
  // still works and simply arrives as the number it always meant.
  const fpsNum = Number.isFinite(Number(fps)) && Number(fps) > 0 ? Number(fps) : 30
  const durationNum = Number.isFinite(Number(durationFrames)) ? Number(durationFrames) : 0
  fps = fpsNum
  durationFrames = durationNum
  // JSON.stringify handles path quoting and props serialisation safely.
  // Rewrite absolute paths → file:// so <img src> resolves in Puppeteer's file:// context
  // §734: the props' text, made once by the caller (shimPropsJson) or here. Past PROPS_IN_PAGE_MIN_BYTES it rides in the
  // page's HTML instead (propsDataBlock) and the shim reads it at mount, so esbuild never parses it.
  const propsText = propsInPage ? null : (typeof propsJson === 'string' ? propsJson : shimPropsJson(props))
  const bakeImport = bakeGeometry
    ? `import { geometryAt } from '@bycrux/timeline-core'\n`
    : ''
  // A full-canvas layer, so CSS translate percentages resolve against the FRAME
  // (matching offsetX/offsetY's percent-of-frame semantics and the preview's own
  // `absolute inset-0` wrapper). Rebuilt per frame; opacity rides beside the
  // transform rather than inside it, exactly as the preview applies it.
  const bakeDecls = bakeGeometry
    ? `const __bakeItem = ${JSON.stringify(bakeGeometry)}
function __bakeStyle(f) {
  const g = geometryAt(__bakeItem, 'overlay', f / ${fps})
  return {
    position: 'absolute',
    inset: 0,
    transform: \`translate(\${g.offsetX}%, \${g.offsetY}%) rotate(\${g.rotation}deg) scale(\${g.scaleX}, \${g.scaleY})\`,
    transformOrigin: 'center center',
    opacity: g.opacity,
  }
}
`
    : ''
  // awaitMount: the first __setFrame waits until React has put the overlay on the page. React mounts in a task of its own, and a
  // frame set before it finds no canvas to wait for and would be captured empty. A page opened with an idle wait is mounted long
  // before its first frame; without one only the font wait below happens to outlast the mount, which is no promise. An error ends
  // the wait (the caller reads the page's errors), and so do 5 s.
  const mountDecls = awaitMount
    ? `let __mountDone
const __mounted = new Promise(resolve => { __mountDone = resolve })
window.addEventListener('error', () => __mountDone())
setTimeout(() => __mountDone(), 5000)
`
    : ''
  const bakeOpen  = bakeGeometry ? '<div style={__bakeStyle(frame)}>' : ''
  const bakeClose = bakeGeometry ? '</div>' : ''
  return `
import React, { useState${awaitMount ? ', useLayoutEffect' : ''} } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { makeOverlayGlobals, drawThreeFrame, threeCaptureCheck, averageThreeFrames } from 'montaj-overlay-runtime'
import Component from ${JSON.stringify(componentPath)}
${bakeImport}
// Overlay components use frame, fps, duration, props, interpolate, spring, Ph, FaIcon,
// FaSolid, FaBrands, THREE, Canvas, useThreeFrame as bare globals (no imports, no props
// destructuring). Inject them onto window so bare-identifier access resolves correctly
// inside the component.
// NOTE: do NOT use esbuild define for these — define rewrites to the import alias name
// which esbuild renames during bundling, making the reference undefined at runtime.
const __overlayGlobals = makeOverlayGlobals('render')
for (const [__k, __v] of Object.entries(__overlayGlobals)) {
  window[__k] = __v
}
// React too: the editor preview passes React to every overlay, so an overlay
// calling React.useMemo(...) with no import works there. Without this it drew in
// the editor and failed here, at sample and export. 'react' is aliased to
// render's own copy for the whole bundle, so this is the one instance.
window.React       = React
window.fps         = ${fps}
window.duration    = ${durationFrames}
${propsInPage
    ? `const __propsBlock = document.getElementById(${JSON.stringify(PROPS_DATA_BLOCK_ID)})
const __props = JSON.parse(__propsBlock.textContent)
__propsBlock.remove()`
    : `const __props = ${propsText}`}
window.props       = __props
window.frame       = 0

${bakeDecls}${mountDecls}let __setFrame
let __setEpoch

// Set whenever a webfont finishes loading; __setFrame clears it by remounting
// the overlay. Registered before the first mount so the mount's own font
// loads count.
let __fontsDirty = false
// A failed load also fires loadingdone, with no fontfaces: nothing changed.
document.fonts?.addEventListener('loadingdone', (e) => {
  if (e.fontfaces?.length === 0) return
  __fontsDirty = true
})

function App() {
  const [frame, setFrame] = useState(0)
  const [epoch, setEpoch] = useState(0)
  __setFrame = setFrame
  __setEpoch = setEpoch
  window.frame = frame  // keep global in sync with React state during render
${awaitMount ? '  useLayoutEffect(() => { __mountDone() }, [])\n' : ''}  return (
    <div style={{ position: 'absolute', inset: 0 }}>
      ${bakeOpen}<Component
        key={epoch}
        frame={frame}
        fps={${fps}}
        duration={${durationFrames}}
        {...__props}
      />${bakeClose}
    </div>
  )
}

createRoot(document.getElementById('root')).render(<App />)

// flushSync makes React process the state update synchronously within this call,
// so the DOM is fully updated before Puppeteer takes the next screenshot.
// After flushSync, stamp the rendered frame number onto the root element so
// Puppeteer can use waitForFunction to confirm the DOM reflects the right frame
// before taking the screenshot (rAF-only waits are unreliable in headless Chrome).
//
// Block frame 0 paint on document.fonts.ready so any Google Fonts declared in
// the page <head> are fully loaded before the first screenshot (otherwise the
// first frames flash a CSS fallback). 5s timeout so a flaky network can't stall
// the render; on timeout we proceed and frames paint with whatever fallback the
// JSX declared. After the first call settles, subsequent calls re-use the same
// resolved promise (effectively free).
//
// __setFrame is defined synchronously — renderer.js does a one-shot
// \`typeof window.__setFrame === 'function'\` check right after page.goto and
// gating that on a promise would race. The fonts-ready wait happens inside the
// function, on the first call only.
//
// We read \`document.fonts.ready\` lazily on the first call, not at shim eval
// time, because the FontFaceSet.ready promise reflects only loads that are
// pending *when accessed*. If we capture it before React has committed any
// font-family styles to the DOM, the browser hasn't kicked off the woff2 load
// yet and ready resolves immediately. By first __setFrame call, React's initial
// render has committed and any required font fetches are in flight.
//
// Waiting is not enough on its own: the overlay MOUNTED before its font loaded,
// so anything it measured at mount used fallback metrics, and a re-render does
// not fix that. \`flushSync(() => __setFrame(0))\` sets a value React already
// holds, so frame 0 does not even re-render, and an effect keyed on \`frame\` or
// a mount-only (\`[]\`) effect never re-runs at the same frame. Measured
// (PV50 T1, Bebas Neue 160px): words laid out at 60,383,608 instead of
// 60,333,547 on frame 0 for an overlay measuring per frame, and on EVERY frame
// of every chunk for one measuring once at mount. So when a font has finished
// loading since the overlay last committed (\`__fontsDirty\`, set by
// \`loadingdone\`), the commit also bumps the overlay's \`key\` and it remounts,
// measuring again with the real metrics. The remount uses faces that are
// already loaded, so it starts no load of its own and cannot loop.
//
// A face the overlay first uses on a later frame is not covered by the one-shot
// wait above (T1: Oswald first used on frame 10 was captured in fallback). So
// after each commit we force a layout, which starts the load of any face that
// commit introduced (measured: \`document.fonts.status\` reads 'loading' only
// after layout), and if a new load is in flight we wait for it, with the same
// 5s cap, and remount again. \`__fontsWaitedOn\` is the \`ready\` promise last
// waited on; the browser keeps one per loading episode, so a face that never
// loads costs the 5s once rather than on every frame.
//
// An overlay that loads no font never sets the flag and never remounts, so its
// frames are byte-identical to what they were before the remount existed.
let __fontsReadyPromise
let __fontsWaitedOn
function __fontsReadyOrTimeout() {
  __fontsWaitedOn = document.fonts ? document.fonts.ready : undefined
  return Promise.race([
    __fontsWaitedOn ?? Promise.resolve(),
    new Promise(resolve => setTimeout(() => {
      console.warn('[montaj] document.fonts.ready timed out after 5s — rendering with fallback')
      resolve()
    }, 5000)),
  ])
}
function __waitForFonts() {
  if (__fontsReadyPromise) return __fontsReadyPromise
  __fontsReadyPromise = __fontsReadyOrTimeout()
  return __fontsReadyPromise
}
function __remount() {
  __fontsDirty = false
  __setEpoch?.(e => e + 1)
}
window.__setFrame = async (n) => {
${awaitMount ? '  await __mounted\n' : ''}  await __waitForFonts()
  window.frame = n  // update global before React re-renders
  flushSync(() => {
    __setFrame?.(n)
    if (__fontsDirty) __remount()
  })
  document.documentElement.getBoundingClientRect()
  if (document.fonts?.status === 'loading' && document.fonts.ready !== __fontsWaitedOn) {
    await __fontsReadyOrTimeout()
    flushSync(__remount)
  }
  // Draw every 3D canvas for this frame (montaj-overlay-runtime's
  // three-bridge.js): it waits for r3f to have rendered this frame, a remounted
  // Canvas included, then draws, and says which canvas could not be drawn.
  // The caller retries such a frame, then fails it as three_frame_blank
  // (three-frame.js). null, without waiting, when the page has no 3D canvas.
  const three = await drawThreeFrame()
  // §392(c): whether the overlay drew nothing at this frame (the component
  // rendered null, nothing outside #root): renderer.js then writes the chunk's
  // first such capture instead of taking another. A screenshot of a
  // transparent page that draws nothing grows Chrome's GPU process by about
  // one viewport-sized surface, kept after the page closes: captions in the
  // gaps between lines took a render browser past 15 GB. Stamped before the
  // frame, so a reader that sees the frame sees this.
  const __host = document.getElementById('root')?.firstElementChild
  const __inner = ${bakeGeometry ? '__host?.firstElementChild' : '__host'}
  const __empty = !!__inner && __inner.childNodes.length === 0
    && !document.body.querySelector(':scope > :not(#root):not(script)')
  document.documentElement.dataset.renderedEmpty = __empty ? '1' : ''
  document.documentElement.dataset.renderedFrame = String(n)
  return three
}
// After the capture: whether a canvas lost its drawing since (three-frame.js).
window.__montajThreeCheck = threeCaptureCheck
// A motion-blurred frame of a 3D overlay (§377): each sub-frame time in \`times\`
// (motion-blur.js frameTimes, passed by renderer.js) is set and drawn by
// __setFrame, and the average of the 3D canvases' sub-frames is drawn onto them
// (three-bridge.js averageThreeFrames), so the frame is captured once. Returns
// what __setFrame does, or { unsupported } when the page cannot average: the
// renderer then captures each sub-frame, as before.
window.__setFrameBlurred = async (n, times) => {
  const three = await averageThreeFrames(times, (t) => window.__setFrame(t))
  document.documentElement.dataset.renderedFrame = String(n)
  return three
}
`
}

// Escapes ONLY the three characters that can break out of the double-quoted
// `href="..."` attribute or open a new tag once loose of it: `"` (closes the
// attribute early), `<` (opens a new element), and `&` (starts what an
// attacker could make LOOK like a second `family=`/other query param, since
// `&` is otherwise passed through raw below). This is deliberately NOT a
// general URL-encode — see `generateHtml`'s own comment for why '+', ':',
// '@', ';' must stay literal for Google's CSS2 API to parse the family name —
// so it stops at these three rather than reaching for encodeURIComponent.
// `%22`/`%3C` (not HTML entities) so the escaped text still reads as part of
// the URL rather than as HTML markup once inside the attribute.
function escapeFontSpec(f) {
  return String(f).replace(/&/g, '&amp;').replace(/"/g, '%22').replace(/</g, '%3C')
}

// Turn an optional fonts base into the href of a vendored stylesheet, or '' for
// "no base — emit the googleapis URL exactly as before".
//
// `fontsBaseDir` is an absolute filesystem DIRECTORY path containing a
// `fonts.css` that declares every face. It is app CONFIGURATION threaded down
// from the caller, NOT project data — and that distinction is the whole reason
// this needs no `escapeFontSpec` treatment. googleFonts entries come out of
// project.json and are untrusted; nothing an author or an attacker can write
// into a project file reaches this parameter.
//
// `file://` + encodeURI is precisely the rewrite this file already applies to
// image paths (`rewritePathsToFileUrls`) so they resolve in Puppeteer's file://
// page context; fonts take that same route deliberately. It is NOT the shell's
// http origin: render.js also runs under the plain CLI (serve/routes/projects.py
// spawns it) where there is no Electron shell and therefore no shell server, so
// an origin would work in the packaged app and fail for every other caller.
//
// encodeURI also escapes the two characters that could break out of the
// `href="..."` attribute it lands in (`"` → %22, `<` → %3C), which is all the
// base needs.
//
// Anything that is not a SINGLE-slash absolute path is ignored rather than
// emitted as a half-formed URL: a relative path, a non-string, an `http(s)://`
// or `file://` URL, and — explicitly — a `//host`-shaped value, which passes a
// naive `startsWith('/')` and would yield `file:////host/fonts.css`. Chromium
// reads that as an empty-host local path and 404s, so it is not egress; it is
// a silent fall to system-fallback glyphs, where the googleapis URL this
// rejection falls back to at least renders.
//
// The guard below is duplicated verbatim in render-carousel.js's own copy of
// this helper, and `shim-bake.test.mjs` asserts the two stay identical — a
// rule tightened in one renderer only is worse than neither, because the two
// would then disagree about what a valid base is.
// The guard itself now lives in file-url.js (fontsCssHref), portable to
// Windows drive-letter bases and refusing UNC in both spellings (`//host`,
// `\\host`); both renderers delegate to it, so they cannot drift.
function vendoredFontsHref(fontsBaseDir) {
  return fontsCssHref(fontsBaseDir)
}

// A `googleFonts` entry is a SPEC, not a family name: "Baloo+2:wght@400;500",
// "Playfair+Display:ital@1", "Anton". Everything from the first ':' is the
// axis list, and '+' is how Google's API encodes the space in a family name —
// strip the one, undo the other, and what is left is the family exactly as
// `fonts.css` spells it in its `font-family` declarations, which is what
// `families.json` lists.
//
// Case-folded because CSS font-family matching is case-insensitive: a spec
// that differs from the manifest only in case names a family the vendored
// stylesheet genuinely serves, and treating it as unvendored would buy
// nothing but a fetch from Google.
//
// Duplicated verbatim in render-carousel.js, and pinned identical by
// `shim-bake.test.mjs` — see `vendoredFontsHref` above for why the two
// renderers copy rather than import, and why a rule changed in one copy only
// is worse than the change not being made at all.
function fontFamilyKey(spec) {
  return String(spec).split(':')[0].replace(/\+/g, ' ').trim().toLowerCase()
}

// Read `<base>/families.json` — the manifest the vendoring step writes next to
// `fonts.css` — or `null` if there is no readable one. Read ONCE and handed to
// the three readers below, rather than each opening the file for itself.
//
// Parsing `fonts.css` for its `font-family` declarations, or hardcoding the
// twenty picker families here, would both work today and both rot silently the
// next time the vendored set changes — which is the exact failure this reads a
// manifest to avoid. The manifest is the contract; if it is absent, say so
// (see `reportVendoredFonts`) rather than inventing a list.
//
// Duplicated verbatim in the other renderer and pinned identical by
// `shim-bake.test.mjs`.
function vendoredFontsManifest(fontsBaseDir) {
  try {
    return JSON.parse(readFileSync(fontsBaseDir.replace(/\/+$/, '') + '/families.json', 'utf8'))
  } catch {
    return null
  }
}

// The set of family keys the manifest declares, or `null` for "there is no
// usable manifest here".
//
// `null` and an EMPTY SET lead to the same OUTPUT — nothing is treated as
// vendored — but they are still distinguished, because only `null` is a fault
// and only `null` gets the loud line. An empty `families` array is a
// well-formed manifest saying "nothing is vendored"; `null` says "I cannot
// tell", which is a misconfigured base and worth naming as one.
//
// Manifest entries go through `fontFamilyKey` too, not just the requested
// specs. That is deliberate leniency: a generator that writes Google's
// '+'-encoded spelling ("Open+Sans") into families.json instead of the
// `fonts.css` one still matches, and the failure it avoids is silent egress
// for a family sitting right there on disk.
//
// Duplicated verbatim in the other renderer and pinned identical by
// `shim-bake.test.mjs`.
function vendoredFamilyKeys(manifest) {
  if (!manifest || !Array.isArray(manifest.families)) return null
  return new Set(manifest.families.filter(f => typeof f === 'string').map(fontFamilyKey))
}

// Resolve a `googleFonts` SPEC to the concrete faces it asks Google for, or
// `null` for "I cannot parse this confidently".
//
// `null` MUST be treated as a fall-through by the caller. That is the safe
// direction and it is this feature's established philosophy: fetching a font
// we happen to have costs one request, while silently dropping one we lack
// costs the author a wrong face in a finished export with no visible cause.
//
// A spec is `Family[:axes@tuples]`, where the axes are named in one
// comma-separated list and their values in another, POSITIONALLY:
//
//   Anton                                   → normal 400  (Google's default)
//   Inter:wght@400;700                      → normal 400, normal 700
//   Playfair+Display:ital@1                 → italic 400
//   Playfair+Display:ital,wght@1,700        → italic 700
//   Playfair+Display:ital,wght@0,400;1,700  → normal 400, italic 700
//
// `ital@0` is normal and `ital@1` is italic. Any other axis (`opsz`, `slnt`, a
// custom one like `GRAD`), any variable RANGE (`wght@100..900`), a duplicated
// axis, or a tuple whose arity does not match the axis list all return `null`
// rather than a guess.
//
// Duplicated verbatim in the other renderer and pinned identical by
// `shim-bake.test.mjs`.
function requiredFaces(spec) {
  const s = String(spec)
  const colon = s.indexOf(':')
  // No axis list: Google serves the family's default face, which is normal 400.
  if (colon === -1) return [{ style: 'normal', weight: 400 }]
  const axisPart = s.slice(colon + 1)
  const at = axisPart.indexOf('@')
  // `Family:` with no '@' at all, or more than one — not a shape we model.
  if (at === -1 || axisPart.indexOf('@', at + 1) !== -1) return null
  const axes = axisPart.slice(0, at).split(',')
  const tuples = axisPart.slice(at + 1).split(';')
  const iItal = axes.indexOf('ital')
  const iWght = axes.indexOf('wght')
  // Every axis must be one we model. An unmodelled, duplicated or empty axis
  // name makes the face set unknowable, and a guess here is the silent-wrong
  // answer this whole refinement exists to delete.
  for (let i = 0; i < axes.length; i++) if (i !== iItal && i !== iWght) return null
  const faces = []
  for (const tuple of tuples) {
    const values = tuple.split(',')
    if (values.length !== axes.length) return null
    let style = 'normal'
    let weight = 400
    if (iItal !== -1) {
      const v = values[iItal]
      if (v === '0') style = 'normal'
      else if (v === '1') style = 'italic'
      else return null // an `ital` range (0..1), or junk
    }
    if (iWght !== -1) {
      const v = values[iWght]
      if (!/^\d{1,4}$/.test(v)) return null // a `wght` range (100..900), or junk
      weight = Number(v)
      if (weight < 1 || weight > 1000) return null
    }
    faces.push({ style, weight })
  }
  return faces
}

// The manifest's `faces` and `requested` maps, flattened into one lookup of
// family key → available weights per style. `undefined` means the manifest
// carries NO face information at all.
//
// The vendored set is family + STYLE + WEIGHT, not family. `fonts.css` carries
// only the faces the vendoring pass actually received — every face is
// `font-style: normal`, and the weights are only the ones it asked for. So a
// family-level partition gets `Playfair+Display:ital@1` wrong: the family
// matches, the spec is treated as vendored, the real italic is never fetched,
// and the browser synthesises an oblique from the upright. `Inter:wght@300` is
// the same shape one axis over. Both are silent, and both change what the user
// sees.
//
// A face counts as AVAILABLE if it is in `faces` (we have the file) or in
// `requested` (we asked Google for it and were refused). The second half is
// not a special case: the gap between the two maps is exactly "weights Google
// does not publish", and falling through for one of those fetches a stylesheet
// that declines identically — a guaranteed-useless request rather than a
// probably-useless one. `Bebas+Neue:wght@400;700` is the only picker spec that
// exercises it; Bebas Neue ships no 700 face at all.
//
// NO face information is different from face information covering nothing.
// The first returns `undefined` and leaves the partition at family level, for
// a manifest written before this refinement existed; the second is an empty
// Map and means every requested face is genuinely absent.
//
// Duplicated verbatim in the other renderer and pinned identical by
// `shim-bake.test.mjs`.
function vendoredFaceIndex(manifest) {
  const usable = [manifest && manifest.faces, manifest && manifest.requested]
    .filter(m => m && typeof m === 'object' && !Array.isArray(m))
  if (!usable.length) return undefined
  const index = new Map()
  for (const source of usable) {
    for (const [family, styles] of Object.entries(source)) {
      if (!styles || typeof styles !== 'object') continue
      const key = fontFamilyKey(family)
      let entry = index.get(key)
      if (!entry) index.set(key, (entry = { normal: new Set(), italic: new Set() }))
      for (const style of ['normal', 'italic']) {
        const weights = styles[style]
        if (!Array.isArray(weights)) continue
        for (const w of weights) if (Number.isInteger(w)) entry[style].add(w)
      }
    }
  }
  return index
}

// Whether every face `spec` requires is available locally.
//
// A family with no entry in the index is NOT covered — the index is built from
// the same manifest as the family list, so a family present in one and absent
// from the other means the two disagree, and the safe reading of a
// disagreement is "fall through".
//
// A PARTIALLY vendored spec falls through WHOLE. `Inter:wght@400;300` goes to
// Google as one spec rather than being split into a vendored half and a
// fetched half. Splitting would mean synthesising a new spec string, and a
// spec is the author's — ours to honour or to pass on untouched, never to
// rewrite.
//
// Duplicated verbatim in the other renderer and pinned identical by
// `shim-bake.test.mjs`.
function specFacesAvailable(spec, index) {
  const entry = index.get(fontFamilyKey(spec))
  if (!entry) return false
  const required = requiredFaces(spec)
  if (!required) return false
  return required.every(f => entry[f.style].has(f.weight))
}

// A short, stable fingerprint of the vendored set, logged once per render so a
// preview/render divergence becomes two visibly different strings instead of
// something a human has to infer by watching which fonts load. The editor logs
// the same digest for the manifest its host handed it; if the two do not
// match, the two sides are partitioning against different vendored sets and
// captions WILL differ between editing and export.
//
// It fingerprints the FACES, not just the families, when face information is
// available. A families-only digest would report a match across a set that
// materially changed — re-vendor at a different weight, or drop one, and every
// family name is still identical while what the stylesheet can actually
// resolve is not. That is precisely the silent drift this exists to make loud.
//
// With NO face index the input is byte-for-byte what it was before faces
// existed, so a family-only manifest keeps producing its old digest and stays
// comparable against an older renderer. A face index changes the value exactly
// when there is new information to report, never incidentally.
//
// FNV-1a over the sorted lines, not a crypto hash, and that is deliberate: it
// has to be computable synchronously in a browser too (`crypto.subtle` is
// async), and it is a comparison token, never a security primitive. The
// editor's copy is the same algorithm over the same normalised input, and
// `fonts-fallthrough.test.mjs` pins a literal digest that the editor suite
// pins as well — this TS↔JS seam is the one place a textual comparison cannot
// reach, which is why the literal is the pin.
//
// Duplicated verbatim in the other renderer and pinned identical by
// `shim-bake.test.mjs`.
function familiesDigest(keys, faceIndex) {
  const lines = [...keys].sort().map(key => {
    const entry = faceIndex ? faceIndex.get(key) : undefined
    if (!entry) return key
    const axis = style => `${style}:${[...entry[style]].sort((a, b) => a - b).join(',')}`
    return `${key}\t${axis('normal')}\t${axis('italic')}`
  })
  let h = 0x811c9dc5
  for (const ch of lines.join('\n')) {
    h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

// Make the vendored set, and any fall-through out of it, visible. An author
// who names a family the vendored set does not carry should learn it here,
// while the render is running, rather than by noticing the wrong face in the
// exported video — silent is the whole defect this partition exists to fix.
// The digest line goes out unconditionally so it can be compared against the
// editor's, which logs the same digest for the list its host handed it.
//
// stderr, never stdout: render.js emits its JSON result on stdout and
// render-carousel.js emits the output directory there, so a line printed to
// stdout would corrupt a caller's parse.
//
// Duplicated verbatim in render-carousel.js and pinned identical by
// `shim-bake.test.mjs`.
function reportVendoredFonts(vendoredKeys, fellThrough, faceIndex) {
  if (vendoredKeys === null) {
    console.error('[montaj] fonts: no readable families.json at the fonts base — treating NOTHING as vendored, '
      + `so the vendored stylesheet is not linked and all ${fellThrough.length} requested families are being fetched from fonts.googleapis.com`)
    return
  }
  console.error(`[montaj] fonts: vendored set ${familiesDigest(vendoredKeys, faceIndex)} (${vendoredKeys.size} families)`)
  if (fellThrough.length) {
    console.error(`[montaj] fonts: not in the vendored set, fetching from fonts.googleapis.com: ${fellThrough.join(', ')}`)
  }
}

// `connectUrls` are the page's props URLs (its boundary's `urls` and
// `onDemandUrls`): the CSP's connect-src names them, so an overlay can still
// fetch() a URL its props name.
export function generateHtml(width, height, opaque = false, googleFonts = [], fontsBaseDir = '', connectUrls = []) {
  const bgRule = opaque ? '' : 'background: transparent;'
  // §140: whatever shape and spelling the entries arrive in, they become clean
  // specs here (google-fonts.js); one that cannot be a Google family is dropped
  // and named, and each family gets its own <link> below, so a family Google
  // refuses fails alone instead of taking the others with it.
  const { fonts: cleanFonts, dropped: droppedFonts } = parseGoogleFonts(googleFonts)
  if (droppedFonts.length) console.error(`[montaj] fonts: not a Google Fonts family, skipped: ${droppedFonts.map(f => JSON.stringify(f)).join(', ')}`)
  googleFonts = cleanFonts
  // Each entry in googleFonts is appended as a `family=...` parameter on the
  // Google Fonts CSS2 API URL. Callers format entries as "Anton" /
  // "Playfair+Display:ital@1" / "Roboto:wght@400;700" (spaces as +). We
  // intentionally do NOT URL-encode the entries — Google's API requires
  // literal '+', ':', '@', ';' which would be percent-encoded otherwise —
  // but entries are still untrusted project.json (`render.js`'s `googleFonts`/
  // `captionFonts`, `sample-frame.js`'s `ov.googleFonts`), and this page runs
  // in Puppeteer over `file://` WITH network access, so `escapeFontSpec`
  // covers the narrower job of keeping an entry from breaking out of the
  // attribute it's interpolated into.
  //
  // A `fontsBaseDir` changes that for the families the vendored stylesheet
  // actually declares — and ONLY those. The vendored set is built from the
  // editor's picker list, while `googleFonts` comes out of project.json, and
  // skills/write-overlay documents arbitrary Google families as first-class
  // (its own worked example names "Anton", which the picker does not carry).
  // So the page links the vendored stylesheet for what it covers and falls
  // through to googleapis for the remainder, per family.
  //
  // A family that falls through is interpolated into a googleapis URL exactly
  // as it would be with no base at all, `escapeFontSpec` and all: it is the
  // same untrusted project.json string either way.
  //
  // The vendored <link> is emitted only when at least one requested family is
  // actually in the vendored set, and the googleapis <link> only for the
  // remainder. When the remainder is empty — the common case, a project using
  // only picker fonts — the googleapis link and both `preconnect` hints are
  // gone entirely and the page reaches Google not at all. That is the point of
  // the base; a partition that leaked a preconnect would make it pointless.
  //
  // An unreadable manifest is treated as "NOTHING is vendored": no vendored
  // link, every family from Google. The tempting opposite — assume the sheet
  // covers what was asked for — is the silent-wrong option, and it is what
  // this whole change is fixing. This one is loud-wrong: every glyph is
  // correct, preview and render still agree, and the only cost is egress,
  // which is the one failure the log line below already detects. It also
  // matches the editor exactly, where the same rule applies when a host sets
  // a base without handing over a family list.
  const vendoredHref = vendoredFontsHref(fontsBaseDir)
  //
  // The partition is family-level FIRST and then refined per FACE: a spec is
  // vendored only when its family is declared AND every face it requires is
  // available. `faceIndex === undefined` means the manifest carries no face
  // information, which leaves the refinement off and the behaviour at family
  // level — see `vendoredFaceIndex`.
  const manifest     = vendoredHref && googleFonts.length ? vendoredFontsManifest(fontsBaseDir) : null
  const vendoredKeys = vendoredFamilyKeys(manifest)
  const faceIndex    = vendoredFaceIndex(manifest)
  const covered      = f => vendoredKeys.has(fontFamilyKey(f)) && (!faceIndex || specFacesAvailable(f, faceIndex))
  const vendored     = vendoredKeys ? googleFonts.filter(f =>  covered(f)) : []
  const fellThrough  = vendoredKeys ? googleFonts.filter(f => !covered(f)) : googleFonts
  if (vendoredHref && googleFonts.length) reportVendoredFonts(vendoredKeys, fellThrough, faceIndex)
  const googleFontLinks =
    fellThrough.length === 0 ? '' : `
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
${fellThrough.map(f => `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${escapeFontSpec(f)}&display=swap">`).join('\n')}`
  const fontLinks =
    googleFonts.length === 0 ? ''
    : (vendored.length ? `
<link rel="stylesheet" href="${vendoredHref}">` : '') + googleFontLinks
  // The page's CSP (page-guard.js): first in <head>, since a meta policy covers
  // only what follows it. Shared with render-carousel.js's page, not copied.
  const csp = overlayPageCspMeta({ needsGoogleFonts: fellThrough.length > 0, connectUrls })
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
${csp}${fontLinks}
<style>
* { margin: 0; padding: 0; box-sizing: border-box; }
html, body, #root {
  width: ${width}px;
  height: ${height}px;
  ${bgRule}
  overflow: hidden;
}
</style>
</head>
<body>
<div id="root"></div>
<script type="module" src="bundle.js"></script>
</body>
</html>`
}
