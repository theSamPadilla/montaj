"""usage: planted.py <checkout> <cases>   Plants one mistake after another in this throwaway copy: does the sweep notice?"""
import os, re, subprocess, sys

tree, cases = os.path.abspath(sys.argv[1]), sys.argv[2]
render = os.path.join(tree, "montaj_assets", "render")
A, E = "drawn-area.js", "encode-segment.js"
FAULTS = [
    ("nothing planted", A, "", ""),
    ("no margin", A, "const MARGIN = 16", "const MARGIN = 0"),
    ("a margin of 4", A, "const MARGIN = 16", "const MARGIN = 4"),
    ("a margin of 8", A, "const MARGIN = 16", "const MARGIN = 8"),
    ("cuts from every second pixel", A, "const GRID = 16", "const GRID = 2"),
    ("cuts from every eighth pixel", A, "const GRID = 16", "const GRID = 8"),
    ("faint pixels are not seen", A, "bbox=min_val=0", "bbox=min_val=16"),
    ("the last frame is left out", A, "of boxes.map((box)", "of boxes.slice(0, -1).map((box)"),
    ("not moved across", E, "x=${ovBox.x + (cut?.x ?? 0)}", "x=${ovBox.x}"),
    ("not moved down", E, "y=${ovBox.y + (cut?.y ?? 0)}", "y=${ovBox.y}"),
    ("an HDR overlay with an opacity is cut too", E, "const cut = toHdr && translucent ? null : cutTo(ov.drawn, ovBox)", "const cut = cutTo(ov.drawn, ovBox)"),
]
for name, file, old, new in FAULTS:
    path = os.path.join(render, file)
    kept = open(path, encoding="utf-8", newline="").read()
    assert not old or kept.count(old) == 1, name
    open(path, "w", encoding="utf-8", newline="").write(kept.replace(old, new) if old else kept)
    r = subprocess.run(["node", os.path.join(os.path.dirname(os.path.abspath(__file__)), "sweep.mjs"), os.path.join(os.environ["RUNNER_TEMP"], "p"), cases, "7"], capture_output=True, text=True, env={**os.environ, "ENGINE": render})
    open(path, "w", encoding="utf-8", newline="").write(kept)
    said = re.findall(r"RESULT sweep.*", r.stdout)
    print("RESULT planted |", name, "|", said[0][13:] if said else r.stderr[-600:], flush=True)
    for l in re.findall(r"RESULT BAD \| (.*)", r.stdout)[:2]:
        print("      ", l[:420], flush=True)
