"""usage: tools.py <checkout>   Installs the ffmpeg build the repo pins (with zscale) and names it for the next steps."""
import os, sys

sys.path.insert(0, os.path.abspath(sys.argv[1]))
from lib import ffmpeg_static  # noqa: E402

ffmpeg_static.ensure_ffmpeg()
d = ffmpeg_static.bin_dir()
with open(os.environ["GITHUB_ENV"], "a") as f:
    f.write(f"MONTAJ_FFMPEG={os.path.join(d, 'ffmpeg')}\nMONTAJ_FFPROBE={os.path.join(d, 'ffprobe')}\n")
print("ffmpeg in", d)
