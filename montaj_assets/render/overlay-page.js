/**
 * overlay-page.js — which libraries an overlay page holds.
 *
 * makeOverlayGlobals (montaj-overlay-runtime) hands every overlay the icon packages, three.js and Recharts: 95% of a
 * page's text, built, read and started again for every overlay, and most overlays use none of it. So a page is first
 * built without them, which is quick and says which files of the user's own the page is made of. Those files are
 * searched for the names an overlay calls the libraries by, and the page is built again with each library they name.
 * Where that is not sure to tell (UNSURE), the page stays as it always was.
 *
 * The search saves time; no picture rests on it. Every name a page was built without has a tripwire on it, so an overlay
 * that reaches one in a way the search does not know is noticed (lacksLibrary), and its picture is taken again from a page
 * with every library (wholePage).
 *
 * bundle.js (an overlay, the captions, a sampled frame) and render-carousel.js (a slide) build through buildPage. Whoever
 * takes a picture of a page asks lacksLibrary before using it: renderer.js, render-carousel.js, sample-frame.js.
 */
import { readFileSync, writeFileSync } from 'fs'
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
 * Code whose page stays as it always was, with every library. It can reach a library without naming it, it runs code none
 * of the page's files hold, or what it draws depends on how soon the page started.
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

/** What stands in for a package left out: what the overlay runtime imports from it. One that is used after all is noted as the name an overlay calls it by. */
const STAND_INS = { FontAwesomeIcon: 'FaIcon', Canvas: 'Canvas', useThree: 'useThreeFrame', ...Object.fromEntries(LIBRARIES.charts.names.map((name) => [name, name])) }
const STAND_IN = `const leftOut = (name) => () => { window.__montajLacks ??= name; return null }
${Object.entries(STAND_INS).map(([name, called]) => `export const ${name} = leftOut('${called}')`).join('\n')}
`

/** The last lines of a page built without `names`: the first one its overlay asks for is noted (lacksLibrary). */
const tripwire = (names) => `for (const name of ${JSON.stringify(names)}) {
  let value = window[name]
  Object.defineProperty(window, name, { configurable: true, enumerable: true, get() { window.__montajLacks ??= name; return value }, set(v) { value = v } })
}`

/** The pages built in this process by their folder: how to build each with every library, and its path once that was asked for. */
const pages = new Map()

/**
 * Builds a page's bundle.js with the libraries its own files use, and returns that build.
 *
 * @param {object} options  overlayEsbuildOptions', for this page
 * @param {string} workDir  the page's own folder (inside its read boundary); the stand-in goes there
 * @param {(options: object, outfile: string) => Promise<{ metafile: object }>} build  the caller's esbuild call, with `metafile: true`
 * @param {{ stubIcons?: boolean, everyLibrary?: boolean }} [opts]  leave the icon packages out whatever the files say; leave
 *   nothing else out, for a page that is handed on and that nobody can ask lacksLibrary
 */
export async function buildPage(options, workDir, build, { stubIcons = false, everyLibrary = false } = {}) {
  const standIn = join(workDir, 'left-out.js')
  writeFileSync(standIn, STAND_IN)
  const every = Object.keys(LIBRARIES)
  const buildWith = (used, file = 'bundle.js') => {
    const leftOut = every.filter((key) => !used.includes(key)).map((key) => LIBRARIES[key])
    const packages = leftOut.flatMap((library) => library.packages), names = leftOut.flatMap((library) => library.names)
    return build({
      ...options,
      alias: { ...options.alias, ...Object.fromEntries(packages.map((name) => [name, standIn])) },
      ...(names.length > 0 && !everyLibrary ? { footer: { js: tripwire(names) } } : {}),
    }, join(workDir, file))
  }
  pages.set(workDir, { build: () => buildWith(every, 'whole.js'), whole: null })
  let page = null
  let used = every
  if (!everyLibrary) {
    try {
      page = await buildWith([])
      used = await librariesUsed(overlayInputsFromMetafile(page.metafile, options.absWorkingDir, { exclude: [workDir] }))
    } catch {
      // It does not build this way. The build with every library says what is wrong with it, or finds nothing wrong.
    }
  }
  if (stubIcons) used = used.filter((key) => key !== 'icons')
  return used.length > 0 ? buildWith(used) : page
}

/** How long a page may take to answer lacksLibrary. */
const ANSWER_LIMIT_MS = 10_000

/**
 * The library name an open page's overlay asked for although the page was built without it, or null. What such a page shows
 * is not the overlay's picture: take that from wholePage. Null as well for a page that has crashed or hangs, so that what
 * went wrong there is what gets reported.
 */
export async function lacksLibrary(page) {
  let timer
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ANSWER_LIMIT_MS, null) })
  const name = await Promise.race([page.evaluate(() => window.__montajLacks ?? null).catch(() => null), late])
  clearTimeout(timer)
  return Object.values(LIBRARIES).some(({ names }) => names.includes(name)) ? name : null
}

/** Thrown where a page cannot be opened again on the spot: whoever has the job takes it again from wholePage. */
export class LacksLibraryError extends Error {
  constructor(name) {
    super(`the overlay uses ${name}, which its page was built without`)
    this.library = name
  }
}

/**
 * The path of `htmlPath`'s page with every library. It is built once, however many ask, and beside the first, which another
 * browser may be reading.
 */
export function wholePage(htmlPath) {
  const dir = dirname(htmlPath)
  const page = pages.get(dir)
  page.whole ??= page.build().then(() => {
    const path = join(dir, 'whole.html')
    writeFileSync(path, readFileSync(htmlPath, 'utf8').replace('src="bundle.js"></script>', 'src="whole.js"></script>'))
    return path
  }).catch((err) => {
    page.whole = null
    throw err
  })
  return page.whole
}

/** The path to open `htmlPath`'s page by: its own, or wholePage's once somebody needed that one. */
export async function pageToOpen(htmlPath) {
  return (htmlPath && await pages.get(dirname(htmlPath))?.whole) || htmlPath
}

/** Call when a page's folder is removed. */
export function forgetPage(workDir) {
  pages.delete(workDir)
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
