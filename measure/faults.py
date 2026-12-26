"""usage: faults.py <checkout> [which of them, as 0:6] [only tests with this in their name]   Puts one fault after the other into the captions' capture and runs its tests: each must be noticed."""
import os, re, subprocess, sys

render = os.path.join(os.path.abspath(sys.argv[1]), "montaj_assets", "render")
SHEET, SEGMENT, RENDERER = "caption-sheet.js", "encode-segment.js", "renderer.js"


def read(name):
    with open(os.path.join(render, name), encoding="utf8", newline="") as f:
        return f.read()


def write(name, text):
    with open(os.path.join(render, name), "w", encoding="utf8", newline="") as f:
        f.write(text)


good = {name: read(name) for name in (SHEET, SEGMENT, RENDERER)}

FAULTS = {
    "the strip one pixel too low": [("translate3d(0px, ${-top}px, 1px)", "translate3d(0px, ${1 - top}px, 1px)")],
    "no empty rows around the captions": [("const MARGIN_PX = 8", "const MARGIN_PX = 0")],
    "frames shifted by one": [("await window.__setFrame(frame)", "await window.__setFrame(frame + 1)")],
    "the last, short picture dropped": [("for (let from = 0; from < total; from += rows)", "for (let from = 0; from + rows <= total; from += rows)")],
    "a font that arrives late goes unnoticed": [("if (fonts !== null && await page.evaluate(fontsLoaded) !== fonts) throw", "if (false) throw")],
    "the strip is found from the first frame only": [("await take(from, to, true)", "await take(from, from + 1, true)")],
    "the frames are stepped through twice": [("  fonts = await page.evaluate(fontsLoaded)\n", "  fonts = await page.evaluate(fontsLoaded)\n  await page.evaluate((c) => { c.length = 0 }, copies)\n  await page.evaluate(copyFrames, copies, { from: frameStart, to: frameEnd, px: display })\n")],
    "the copies share a layer": [("translate3d(0px, ${-top}px, 1px)", "translate(0px, ${-top}px)")],
    "the boxes are visible": [("  sheet.style.visibility = 'hidden'\n", "")],
    "the copies are not cut at the canvas' edge": [("overflow:clip;", "")],
    "a caption that is not moved has no transform": [("      style.transform ||= 'translate(0px, 0px)'\n", "")],
    "captions go on a sheet at 1440p": [("return 'a size between 1080p and 4K'", ";")],
    "a caption with a scale of its own goes on a sheet": [("return 'a caption with a scale of its own'", ";")],
    "a spoken word on an opaque box goes on a sheet": [("return 'a spoken word on a box, between two pixels'", ";")],
    "one box for all the captions of a frame, or one for each, the wrong way round": [("apart: process.platform === 'darwin' }", "apart: process.platform !== 'darwin' }")],
    "a word that pops in is placed at the size it is drawn at": [("  resize('placed')\n", "")],
    "every step of a word that pops in is drawn": [("else if (dataset.opacity !== opacity || (size !== drawn && isDrawn(word, drawn, size))) dataset.drawn = size", "else dataset.drawn = size")],
    "a word's first fade does not place it anew": [(" || (opacity !== '1' && !dataset.fades)", "")],
    "every fade places a word anew": [("(opacity !== '1' && !dataset.fades)", "(opacity !== '1' && dataset.opacity === '1')")],
    "a held word does not take its last step on the sheet": [("    resize('size')\n", "")],
    "what the page shows when it opens is not looked at": [("  if (!copies.length) remember()", "  if (false) remember()")],
    "a word beside another line goes on a sheet": [("return 'a word that pops in beside another line'", ";")],
    "the display is not asked for its scale": [("why = whyNotSheets(job, display)", "why = whyNotSheets(job)")],
    "small steps are counted in the pictures' pixels, not the display's": [("to: frameStart + to, px: display })", "to: frameStart + to, px: scale })")],
    "a word between two pixels is not drawn when it gets to its full size": [("if (px !== devicePixelRatio && ", "if (false && ")],
    "what has faded is no group of its own on a sheet": [("  fade(0.5)\n", "")],
    "what has faded is a group of its own where the page has none any more": [("px === devicePixelRatio ? [...sheet", "px ? [...sheet")],
    "what is drawn in parts goes on a sheet at the scale of the display": [("return 'drawn in parts, at the scale of the display'", ";")],
    "a Mac on which pages do not bounce goes on sheets": [("  if (!bounces()) return 'scroll bouncing is off on this Mac, or cannot be told'\n", "")],
    "a Mac that cannot be asked counts as one that bounces": [("status === 1 && /does not exist/.test(stderr)", "true")],
    "any failure of the question counts as never set": [("status === 1 && /does not exist/.test(stderr)", "status === 1")],
    "a Mac is asked for every chunk": [("    if (answer === null) {\n", "    if (platform === 'darwin') {\n")],
    "a PC is asked too": [("  let answer = platform === 'darwin' ? null : true\n", "  let answer = null\n")],
    "an answer of ffmpeg's that failed is kept": [("  if (result.status !== 0) return ''\n", "  if (result.status !== 0) return (_filtersCache = '')\n", SEGMENT)],
    "ffmpeg is asked for every filter": [("  _filtersCache = result.stdout || ''\n  return _filtersCache\n", "  return result.stdout || ''\n", SEGMENT)],
    "a caption is looked for by its id": [("[...root.firstElementChild.children].find((c) => c.contains(word))", "word.closest('[data-caption-id]')")],
    "the strip is found from the first 240 frames only": [("    if (first < end) { y0 = ", "    if (first < end && !from) { y0 = ")],
    "a page that lacks a library sends its chunk the old way": [(" || err instanceof LacksLibraryError)) throw err", ")) throw err", RENDERER)],
    "a word that waits to be spoken is visible": [("    for (const { style } of captions) {\n", "    for (const { style } of captions.flatMap((c) => [c, ...c.querySelectorAll('[style*=\"visibility\"]')])) {\n")],
    "a Mac at 200 percent takes each picture once": [("await take(from, from + rows, wavers, { top, strip })", "await take(from, from + rows, false, { top, strip })")],
    "a Mac at 200 percent takes each picture twice, whatever comes out": [("same = Buffer.compare(again, png) === 0", "same = true")],
    "large letters beside others go on a sheet at the scale of the display": [("    || (large && (WORD_BY_WORD", "    || (false && (WORD_BY_WORD")],
    "large letters go one by one also where a caption changes as a whole": [("(style === 'accent' && shown.some((s) => s.hero)) || two()))", "(style === 'accent' && shown.some((s) => s.hero)) || true))")],
    "a hero block of large letters goes on a sheet": [("(style === 'accent' && shown.some((s) => s.hero)) || two()))", "two()))")],
    "large letters go on a sheet beside a second line": [("(style === 'accent' && shown.some((s) => s.hero)) || two()))", "(style === 'accent' && shown.some((s) => s.hero))))")],
    "an accent drawn larger than the rest is not counted": [(" * Math.max(1, props.accentScale ?? 1)", "")],
    "a Mac at 200 percent never gives up on a picture": [("      if (tries > 5) throw new Error('a picture never came out the same twice')\n", "")],
    "a font size that is no number counts as a small one": [("shown.some((s) => !((s.fontSize", "shown.some((s) => ((s.fontSize"), (" * scale <= LARGE_PX))", " * scale > LARGE_PX))")],
    "the page does not get its size again before it changes": [("    if (!wavers) await page.setViewport(page.viewport())\n", "")],
    "a box is fixed while the strip is looked for": [("      if (!strip) style.position = 'absolute'\n", "")],
    "each picture brings the page to the front": [("  if (!wavers) page.bringToFront = async () => {}\n", "")],
    "the strip is found from one picture": [("await take(from, to, true)", "await take(from, to, false)")],
    "the strip is found from the last 240 frames only": [("y0 = Math.min(y0, first); y1 = Math.max(y1, end)", "y0 = first; y1 = end")],
    "what the page shows is not looked for": [("if (places ? places.some(([seen, ...place]) => !ink(seen * 64, ...place.map(px))) : first < end) throw", "if (!places && first < end) throw")],
    "a word is looked for anywhere on its line": [("ink(seen * 64, ...place.map(px))", "ink(seen * 64, ...place.slice(0, 2).map(px))")],
    "a word is looked for on the whole height of its line": [("places.push([seen, top + high / 2, top + high * 3 / 4,", "places.push([seen, top, top + high,")],
    "a line is looked for as a whole": [("pieces = Math.floor((wide - 2 * rim) / size) || 1", "pieces = 1")],
    "a line is looked for beside the canvas too": [("const left = Math.max(0, Math.min(...line.map((part) => part.left))), wide = Math.min(width, Math.max(...line.map((part) => part.right))) - left", "const left = Math.min(...line.map((part) => part.left)), wide = Math.max(...line.map((part) => part.right)) - left")],
    "what is drawn by itself is looked for up to its ends": [("size = node.data ? high : wide", "size = high")],
    "any trace of colour counts as the word": [("ink(seen * 64,", "ink(1,")],
    "a word that fades in has to be as strong as any": [("ink(seen * 64,", "ink(64,")],
    "a picture of frames without a caption is not looked at": [(": first < end) throw", ": false) throw")],
    "the rows at a cut are not looked at": [("if (ink(1, y, y + MARGIN_PX / 2) || ink(", "if (false && ink(")],
    "only a strip's upper rows are looked at": [("|| ink(1, y + px(strip) - MARGIN_PX / 2, y + px(strip))) throw", ") throw")],
    "only a strip's lower rows are looked at": [("if (ink(1, y, y + MARGIN_PX / 2) || ink(", "if (ink(")],
    "only words are looked for, not what is drawn by itself": [("if (node.firstChild || node.data?.search(", "if (!node.data || node.data.search(")],
    "a blank text is looked for": [("node.firstChild || node.data?.search(/[^\\p{Z}\\p{C}]/u) === -1", "node.firstChild")],
    "a sign that only says how to write the next is looked for": [("node.data?.search(/[^\\p{Z}\\p{C}]/u) === -1", "node.data?.trim() === ''")],
    "what has faded away is looked for": [("    if (seen < 0.05) continue\n", "")],
    "each part of a line in two directions is looked for by itself": [("Object.groupBy(range.getClientRects(), ({ top }) => top)", "[...range.getClientRects()].map((part) => [part])")],
    "what is hidden is looked for": [("el.style.visibility === 'hidden' ? 0 : ", "")],
    "a word that is not there yet is looked for": [("      if (wide <= 2 || high <= 2) continue\n", "")],
    "nothing turns it off": [("  if (process.env.MONTAJ_CAPTION_SHEETS === '0') return 'MONTAJ_CAPTION_SHEETS is 0'\n", "")],
}
# With "only" as the third argument each fault runs the tests that are meant to notice it.
ONLY = {
    "the strip is found from one picture": "lacks something", "the strip is found from the last 240 frames only": "more than 240", "the strip is found from the first 240 frames only": "more than 240",
    "what the page shows is not looked for": "lacks something", "a word is looked for anywhere on its line": "lacks something", "a word is looked for on the whole height of its line": "lacks something",
    "a picture of frames without a caption is not looked at": "lacks something", "the rows at a cut are not looked at": "lacks something", "only a strip's upper rows are looked at": "lacks something", "only a strip's lower rows are looked at": "lacks something",
    "a line is looked for as a whole": "lacks something", "a line is looked for beside the canvas too": "wider than the canvas", "any trace of colour counts as the word": "lacks something", "a word that fades in has to be as strong as any": "clean at scale", "what is drawn by itself is looked for up to its ends": "phrase at scale",
    "only words are looked for, not what is drawn by itself": "lacks something", "a blank text is looked for": "phrase at scale", "what has faded away is looked for": "phrase at scale",
    "what is hidden is looked for": "hero words", "each part of a line in two directions is looked for by itself": "accent at scale 1", "a word that is not there yet is looked for": "(pop|word-by-word) at scale", "a sign that only says how to write the next is looked for": "accent at scale", "nothing turns it off": "turns it off",
    "the page does not get its size again before it changes": "in a window smaller", "each picture brings the page to the front": "in a window smaller",
    "a font that arrives late goes unnoticed": "a font that arrives", "the strip is found from the first frame only": "at scale", "the frames are stepped through twice": "at scale",
    "a Mac at 200 percent takes each picture once": "same twice", "a Mac at 200 percent takes each picture twice, whatever comes out": "same twice|lacks something", "a Mac at 200 percent never gives up on a picture": "lacks something",
}
a, _, b = (sys.argv[2] if len(sys.argv) > 2 else ":").partition(":")
TESTS = ("test/caption-sheet.test.mjs", "test/caption-sheet.integration.test.mjs")


WHY = {}


def fails(tests, only=None):
    """The tests of a file that fail; with a third argument only the ones whose name matches it."""
    try:
        r = subprocess.run(["node", "--test", "--test-reporter=tap", *([f"--test-name-pattern={only}"] if only else []), tests], cwd=render, capture_output=True, text=True, encoding="utf8", errors="replace", timeout=1500)
    except subprocess.TimeoutExpired:
        return ["took over 25 minutes"]
    for name, block in re.findall(r"^\s*not ok \d+ - ([^\n]*)\n\s*---\n(.*?)\n\s*\.\.\.$", r.stdout, re.M | re.S):
        said = re.search(r"^\s*error: (.*?)^\s*(?:code|stack|name|expected):", block + "\ncode:", re.M | re.S)
        WHY[name] = re.sub(r"\s+", " ", said[1])[:260] if said else "?"
    return [x for x in re.findall(r"^\s*not ok \d+ - (.*)$", r.stdout, re.M) if not x.endswith(".mjs")]


# A fault is noticed by a test that passes without it.
pattern = sys.argv[3] if len(sys.argv) > 3 else None
clean = {tests: fails(tests, None if pattern == "only" else pattern) for tests in TESTS}
print(f"RESULT without a fault | {sum(map(len, clean.values()))} fail | {clean}", flush=True)
for name, edits in [x for x in list(FAULTS.items())[int(a or 0):int(b or len(FAULTS))] if pattern != "only" or (x[0] in ONLY and (sys.platform == "darwin" or not x[0].startswith("a Mac at 200 percent takes each picture once")))]:
    bad = dict(good)
    for x, y, *file in edits:
        name_of = file[0] if file else SHEET
        assert bad[name_of].count(x) == 1, (name, x, bad[name_of].count(x))
        bad[name_of] = bad[name_of].replace(x, y)
    failed = []
    try:
        for file, text in bad.items():
            write(file, text)
        for tests in TESTS:
            failed = [x for x in fails(tests, ONLY[name] if pattern == "only" else pattern) if x not in clean[tests]]
            if failed:
                break
    finally:
        for file, text in good.items():
            write(file, text)
    print(f"RESULT fault | {name} | {'NOTICED by ' + str(len(failed)) if failed else 'NOT NOTICED'} | {failed}", flush=True)
    for x in failed[:9]:
        print(f"RESULT   because | {x[:60]} | {WHY.get(x)}", flush=True)
