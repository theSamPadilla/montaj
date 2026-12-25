/**
 * overlay-page.js — which libraries an overlay page holds, and how long its opening waits.
 *
 * makeOverlayGlobals (montaj-overlay-runtime) hands every overlay the icon packages, three.js and Recharts: 95% of a
 * page's text, built, read and started again for every overlay, and most overlays use none of it. So a page is first
 * built without them, which is quick and says which files of the user's own the page is made of. Those files are
 * searched for the names an overlay calls the libraries by, and the page is built again with each library they name.
 * Where that is not sure to tell (UNSURE), the page stays as it always was.
 *
 * bundle.js (an overlay, the captions, a sampled frame, an exported page) and render-carousel.js (a slide) build
 * through buildPage; renderer.js and render-carousel.js open a page through openPage.
 */
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { dirname, extname, join } from 'path'
import esbuild from 'esbuild'
import { overlayInputsFromMetafile } from './overlay-build.js'

/**
 * The libraries a page can do without: the names an overlay calls each by, and the packages it comes from. Every other
 * name of makeOverlayGlobals is in every page (test/overlay-page.test.mjs lists them, so a new one is decided on).
 */
export const LIBRARIES = {
  icons: {
    names: ['Ph', 'FaIcon', 'FaSolid', 'FaBrands'],
    packages: ['@phosphor-icons/react', '@fortawesome/free-solid-svg-icons', '@fortawesome/free-brands-svg-icons', '@fortawesome/react-fontawesome'],
  },
  three: {
    names: ['THREE', 'Canvas', 'useThreeFrame'],
    packages: ['three', '@react-three/fiber'],
  },
  charts: {
    names: ['BarChart', 'Bar', 'LineChart', 'Line', 'PieChart', 'Pie', 'Cell', 'XAxis', 'YAxis', 'CartesianGrid', 'Tooltip', 'Legend', 'ResponsiveContainer'],
    packages: ['recharts'],
  },
}

/**
 * Code whose page stays as it always was, with every library and with Chrome's own wait. It can reach a library without
 * naming it, it runs code none of the page's files hold, or what it draws depends on how soon the page started.
 */
const UNSURE = [
  // the global object for anything but one thing it is asked for by name: window[key], {...window}, globals = window
  /(?<![\w$-]|typeof )(?:window|globalThis|self|defaultView|contentWindow)\b(?!\??\.[\w$]|\s*[\w$"'`]|&&)/,
  /\b(?:window|globalThis|self|defaultView)\.(?:top|parent|frames)\b|\b(?:top|parent|frames)(?:\?\.)?\[|\breturn this\b/,
  // code made out of text
  /\b(?:eval|Function)\b|[."'`]constructor\b/,
  // code from somewhere else
  /\bimport\(|\b(?:require|importScripts)\b|\(["'`]script\b|<script\b/,
  // the object that holds every library
  /overlay-runtime|\*(?:as [\w$]+ )?from"montaj\/render"/,
  // code that goes on after the page has drawn, with no request to see it by: a timer, a worker, a sound being decoded.
  // What it brings comes back through a promise, an event or a callback, so these are the words for those. An overlay
  // that keeps to its contract (docs/schemas/overlay.md: drawn from `frame` alone) has none. document.fonts.ready is
  // not one: every capture waits for it as well.
  /\b(?:async|await|Promise|fetch|setTimeout|setInterval|requestIdleCallback|addEventListener|toBlob|\w*Worker|\w*Observer)\b|\buse\(/,
  /(?<!\bfonts\??\.ready\??)\.(?:then|catch|finally)\(|\bon[A-Z]\w*"?[:,}]|\.on[a-z]+=(?!=)/,
]

/** The file in a page's folder that says the page is still: once it has drawn, nothing in it goes on. */
const STILL = 'still'

/** What stands in for a package left out. Should one be used after all, the render log and a sample's warnings say so (stage-warnings.js). */
const STAND_IN = `const leftOut = (name) => () => { console.warn('overlay: ' + name + ' drew nothing: no file of this overlay names it, so its page was built without it'); return null }
export const FontAwesomeIcon = leftOut('FaIcon')
${['Canvas', 'useThree', ...LIBRARIES.charts.names].map((name) => `export const ${name} = leftOut('${name}')`).join('\n')}
`

/**
 * Builds a page with the libraries its own files use, and returns that build.
 *
 * @param {object} options  overlayEsbuildOptions', for this page
 * @param {string} workDir  the page's own folder (inside its read boundary); the stand-in goes there
 * @param {(options: object) => Promise<{ metafile: object }>} build  the caller's esbuild call, with `metafile: true`
 * @param {{ stubIcons?: boolean }} [opts]  leave the icon packages out whatever the files say
 */
export async function buildPage(options, workDir, build, { stubIcons = false } = {}) {
  const standIn = join(workDir, 'left-out.js')
  writeFileSync(standIn, STAND_IN)
  const every = Object.keys(LIBRARIES)
  const buildWith = (used) => {
    const leftOut = every.filter((key) => !used.includes(key)).flatMap((key) => LIBRARIES[key].packages)
    return build({ ...options, alias: { ...options.alias, ...Object.fromEntries(leftOut.map((name) => [name, standIn])) } })
  }
  let page = null
  let used = every
  try {
    page = await buildWith([])
    used = await librariesUsed(overlayInputsFromMetafile(page.metafile, options.absWorkingDir, { exclude: [workDir] }))
    // three.js and Recharts go on by themselves: a canvas starts late, a chart grows its bars.
    if (!used.some((key) => key !== 'icons')) writeFileSync(join(workDir, STILL), '')
  } catch {
    // It does not build this way. The build with every library says what is wrong with it, or finds nothing wrong.
  }
  if (stubIcons) used = used.filter((key) => key !== 'icons')
  return used.length > 0 ? buildWith(used) : page
}

/** Which of LIBRARIES the user's own files of a page use: all of them when a file cannot be read or is UNSURE. */
export async function librariesUsed(files) {
  const every = Object.keys(LIBRARIES)
  const used = new Set()
  for (const file of files) {
    let code
    try { code = await codeOf(file) } catch { return every }
    if (UNSURE.some((unsure) => unsure.test(code))) return every
    for (const key of every) {
      const { names, packages } = LIBRARIES[key]
      if (new RegExp(`\\b(?:${names.join('|')})\\b|\\b(?:from|import)"(?:${packages.join('|')})["/]`).test(code)) used.add(key)
    }
  }
  return files.length > 0 ? [...used] : every
}

const SCRIPTS = { '.js': 'js', '.jsx': 'jsx', '.mjs': 'js', '.cjs': 'js', '.ts': 'ts', '.tsx': 'tsx', '.mts': 'ts', '.cts': 'ts' }

/** A script as esbuild writes it: no comments (one that says "Line 2" asks for no chart), no spaces, every name spelled out. Any other file as it is. */
async function codeOf(file) {
  const text = readFileSync(file, 'utf8')
  const loader = SCRIPTS[extname(file).toLowerCase()]
  return loader ? (await esbuild.transform(text, { loader, jsx: 'automatic', minifyWhitespace: true, legalComments: 'none' })).code : text
}

/**
 * Opens a page: `goto` is the caller's own page.goto of `htmlPath`, waiting for 'networkidle0'.
 *
 * That is half a second without a request, but Chrome looks at the clock only when the page runs something, and
 * otherwise after 2 s. A page that has drawn runs nothing, so each one waited the 2 s. In a still page a tick gives
 * Chrome something to look at the clock by, and is gone once the page is open. Any other page waits as it always did:
 * the 2 s may be what its timer or its worker was done in.
 */
export async function openPage(page, htmlPath, goto) {
  if (!existsSync(join(dirname(htmlPath), STILL))) return goto()
  await page.evaluateOnNewDocument(() => {
    if (window !== window.top) return
    // What props can bring to a still page: something that moves by itself, or a CSS or SVG picture, which is decoded
    // late and which nothing waits for (settleImages waits for <img>).
    const goesOn = () => document.getAnimations().length > 0
      || document.querySelector('video, iframe, object, embed, img[src*="gif" i], image, feImage, animate, animateMotion, animateTransform, set') !== null
      || [...document.querySelectorAll('[style*="url("], style')].some((el) =>
        /url\((?!["']?#)/.test((el.getAttribute('style') ?? el.textContent).replace(/@font-face\s*\{[^}]*\}/g, '')))
    const tick = setInterval(() => { if (goesOn()) clearInterval(tick) }, 100)
    window.__montajOpened = () => clearInterval(tick)
  })
  await goto()
  await page.evaluate(() => { window.__montajOpened?.(); delete window.__montajOpened })
}
