"""usage: files.py <checkout> <part>   The render test files that name a changed module: part 0 the nearest ones, parts 1 and 2 the others."""
import os, re, sys

test = os.path.join(sys.argv[1], "montaj_assets", "render", "test")
near = """drawn-area drawn-area.integration stream-frames overlay-filter slice-run ffmpeg-error nle-graphics.integration capture-format capture-format.integration
renderer-chunk-size compose-phases encode-segment encode-args-golden hdr-ten-bit hdr-ten-bit.integration hdr-graphics hdr-graphics-white integration-compose
layering-parity caption-sheet.integration motion-blur-opaque-frames.integration child-killed close-limit renderer-bake-progress renderer-segment-cache
renderer-memory playback-yield segment-filter stream-parity.integration overlay-cadence.integration""".split()
all_ = sorted(f[: -len(".test.mjs")] for f in os.listdir(test) if f.endswith(".test.mjs"))
names = r"renderer\.js|encode-segment|ffmpeg-error|slice-run|nle/graphics|drawn-area"
others = [f for f in all_ if f not in near and re.search(names, open(os.path.join(test, f + ".test.mjs"), encoding="utf-8").read())]
part = int(sys.argv[2])
picked = [f for f in near if f in all_] if part == 0 else others[part - 1 :: 2]
print(" ".join(f + ".test.mjs" for f in picked))
