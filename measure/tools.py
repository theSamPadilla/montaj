"""usage: tools.py <checkout>   Installs the ffmpeg build the repo itself uses and names it for the next steps."""
import os, sys

sys.path.insert(0, os.path.abspath(sys.argv[1]))
from lib import ffmpeg_static  # noqa: E402

ffmpeg_static.ensure_ffmpeg()
d, ext = ffmpeg_static.bin_dir(), ".exe" if os.name == "nt" else ""
with open(os.environ["GITHUB_ENV"], "a") as f:
    f.write(f"MONTAJ_FFMPEG={os.path.join(d, 'ffmpeg' + ext)}\nMONTAJ_FFPROBE={os.path.join(d, 'ffprobe' + ext)}\n")
print("ffmpeg in", d, os.listdir(d))
