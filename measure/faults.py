"""usage: faults.py <checkout> [word in a name]...   Plants one mistake after another in this throwaway copy and says which tests notice it."""
import os, re, subprocess, sys

tree = os.path.abspath(sys.argv[1])
render = os.path.join(tree, "montaj_assets", "render")
P, I, S = "drawn-area", "drawn-area.integration", "slice-run"
FAULTS = [
    ("nothing planted", "drawn-area.js", "", "", [P, S, I]),
    # where the drawing is
    ("anything fainter than 17 of 255 counts as nothing", "drawn-area.js", "bbox=min_val=0", "bbox=min_val=16", [P, I]),
    ("alpha 1 of 255 counts as nothing", "drawn-area.js", "bbox=min_val=0", "bbox=min_val=1", [P, I]),
    ("the last frame is left out", "drawn-area.js", "boxes.map((box)", "boxes.slice(0, -1).map((box)", [P, I]),
    ("only the first frame counts", "drawn-area.js", "boxes.map((box)", "boxes.slice(0, 1).map((box)", [P, I]),
    ("the last column is left out", "drawn-area.js", "drawn.x1, x2 + 1)", "drawn.x1, x2)", [P, I]),
    ("the last row is left out", "drawn-area.js", "drawn.y1, y2 + 1)", "drawn.y1, y2)", [P, I]),
    ("a frame nothing was said about is let pass", "drawn-area.js", "seen.length !== frames || ", "", [P, I]),
    ("a box that cannot be read is let pass", "drawn-area.js", " || boxes.length !== said.split(' x1:').length - 1", "", [P, I]),
    ("a chunk has the area of the one before", "renderer.js", "drawnAreas.has(job.id) ? bothDrawn(drawnAreas.get(job.id), drawn) : drawn", "drawnAreas.get(job.id) ?? drawn", [I]),
    ("a chunk has the area of the one after", "renderer.js", "drawnAreas.has(job.id) ? bothDrawn(drawnAreas.get(job.id), drawn) : drawn", "drawn", [I]),
    ("a chunk that does not know is passed over", "drawn-area.js", "if (!a || !b || a.width", "if (!a || !b) return a ?? b\n  if (a.width", [P]),
    ("two sizes are made one", "drawn-area.js", "!a || !b || a.width !== b.width || a.height !== b.height", "!a || !b", [P]),
    ("the strip's rows are a few too low", "drawn-area.js", "y0: top, x1", "y0: top + 24, x1", [P, I]),
    ("the look comes before the motion blur", "renderer.js", "[blurVf, sheet && sheetFilter(sheet), findDrawn && DRAWN_FILTER]", "[findDrawn && DRAWN_FILTER, blurVf, sheet && sheetFilter(sheet)]", [P, I]),
    ("a picture with nothing transparent has no alpha to look at", "drawn-area.js", "[seen]format=rgba|gbrap,alphaextract", "[seen]alphaextract", [P, I]),
    # what is cut
    ("no margin", "drawn-area.js", "const MARGIN = 16", "const MARGIN = 0", [P, I]),
    ("a margin of 2", "drawn-area.js", "const MARGIN = 16", "const MARGIN = 2", [P, I]),
    ("a grid of 2", "drawn-area.js", "const GRID = 16", "const GRID = 2", [P, I]),
    ("a cut that is turned", "drawn-area.js", "!isIdentity || ", "", [P]),
    ("a cut that is resized", "drawn-area.js", " || drawn.width !== scaledW || drawn.height !== scaledH", "", [P]),
    ("a cut of nothing", "drawn-area.js", " || !(drawn.x0 < drawn.x1)", "", [P, I]),
    ("not moved across", "encode-segment.js", "ovBox.x + (cut?.x ?? 0)", "ovBox.x", [P, I]),
    ("not moved down", "encode-segment.js", "ovBox.y + (cut?.y ?? 0)", "ovBox.y", [P, I]),
    ("cut after the colours are converted", "encode-segment.js", "${ovSrc}${size}${to709}${toHdr}${rotateFilterStep(ovBox)}", "${ovSrc}${cut ? size.replace(/^crop=[^,]*,/, '') : size}${to709}${toHdr}${cut ? `,${size.split(',')[0]}` : ''}${rotateFilterStep(ovBox)}", [P]),
    ("an HDR overlay with an opacity is cut too", "encode-segment.js", "toHdr && translucent ? null : cutTo(ov.drawn, ovBox)", "cutTo(ov.drawn, ovBox)", [P]),
    # when it cannot be found out
    ("an ffmpeg without the filter ends the export", "renderer.js", "!(sheets || findFailed) ||", "!sheets ||", [I]),
    ("every chunk tries again", "renderer.js", "if (findFailed) cannotFindDrawn = true", "", [I]),
    ("nothing is said about the second time", "renderer.js", "else log(`${chunkLabel(job)}: captured again,", "else void (`${chunkLabel(job)}: captured again,", [I]),
    ("a line for each frame fills ffmpeg's error", "ffmpeg-error.js", "|\\[Parsed_bbox_\\d+ @ \\w+\\] n:", "", [P]),
    # where it is handed on
    ("a slice does not hand it on", "slice-run.js", ", ...(r.drawn ? { drawn: r.drawn } : {})", "", [S]),
    ("a caller that lays them on whole is told all the same", "renderer.js", "job.findDrawn !== false && ", "", [I]),
    ("the area does not leave the capture", "renderer.js", ", ...(drawn ? { drawn } : {}) })", " })", [I]),
]
if len(sys.argv) > 2:
    FAULTS = FAULTS[:1] + [x for x in FAULTS[1:] if any(w in x[0] for w in sys.argv[2:])]
missed = 0
for name, file, old, new, tests in FAULTS:
    path = os.path.join(render, file)
    with open(path, encoding="utf-8", newline="") as f:
        kept = f.read()
    assert not old or kept.count(old) == 1, (name, kept.count(old))
    noticed = {}
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(kept.replace(old, new) if old else kept)
    try:
        for test in tests:
            r = subprocess.run(["node", "--test", "--test-timeout=280000", "--test-reporter=tap", f"test/{test}.test.mjs"], cwd=render, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1200)
            noticed[test] = [m for m in re.findall(r"^ *not ok \d+ - (.*)", r.stdout, re.M) if not m.endswith(".mjs")]
            n = {k: int(v) for k, v in re.findall(r"^# (pass|fail|cancelled|skipped) (\d+)", r.stdout, re.M)}
            if not old:
                print("RESULT", "as it is" if not noticed[test] and n.get("pass") else "FAILS AS IT IS", "|", test, "|", n, flush=True)
            if not old and noticed[test]:
                print("\n".join("      " + l.strip()[:400] for l in r.stdout.splitlines() if re.search(r"error:|Error|expected:|actual:", l))[:4000], flush=True)
    finally:
        with open(path, "w", encoding="utf-8", newline="") as f:
            f.write(kept)
    bad = any(noticed.values())
    missed += bad != bool(old)
    if old:
        print("RESULT", "noticed" if bad else "NOT NOTICED", "|", name, "|", " ; ".join(f"{t}: {len(b)}" + (f" ({b[0][:90]})" if b else "") for t, b in noticed.items()), flush=True)
print("RESULT", missed, "not as they should be")
sys.exit(bool(missed))
