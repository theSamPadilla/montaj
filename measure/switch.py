"""usage: switch.py <checkout>   MONTAJ_CAPTION_SHEETS in the environment: what serve gives the render process, and an export through `montaj render` without it and with it."""
import json, os, re, subprocess, sys, tempfile

tree = os.path.abspath(sys.argv[1])
sys.path.insert(0, tree)
from lib.common import node_child_env  # noqa: E402

FF, SECONDS = os.environ["MONTAJ_FFMPEG"], 4
files = {}
for value in (None, "1", "0"):
    os.environ.pop("MONTAJ_CAPTION_SHEETS", None)
    if value is not None:
        os.environ["MONTAJ_CAPTION_SHEETS"] = value
    folder = tempfile.mkdtemp(dir=os.environ.get("RUNNER_TEMP"))
    clip = f"{folder}/clip.mp4"
    subprocess.run([FF, "-v", "error", "-f", "lavfi", "-i", f"testsrc2=size=1080x1920:rate=30:duration={SECONDS}", "-f", "lavfi", "-i", f"sine=frequency=300:duration={SECONDS}",
                    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "24", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip], check=True)
    words = [dict(word=w, start=0.3 + 0.4 * i, end=0.7 + 0.4 * i) for i, w in enumerate("the small garden behind the old station".split())]
    with open(f"{folder}/project.json", "w") as f:
        json.dump(dict(version="0.2", id="made-up", status="final", projectType="editing", settings=dict(resolution=[1080, 1920], fps=30, colorSpace="sdr_bt709"),
                       tracks=[[dict(id="clip", type="video", src=clip, start=0, end=SECONDS, inPoint=0, outPoint=SECONDS)]],
                       captions=dict(style="clean", segments=[dict(id="a", start=0.3, end=3.1, text=" ".join(w["word"] for w in words), words=words)]), audio={}), f)
    r = subprocess.run([sys.executable, "-m", "cli.main", "render", f"{folder}/project.json", "--out", f"{folder}/out.mp4"], cwd=tree, capture_output=True, text=True, encoding="utf8", errors="replace")
    log = r.stdout + r.stderr
    if r.returncode:
        print(log[-3000:])
        raise SystemExit(1)
    ways = re.findall(r"captions[^\n]*: (\d+ frames? to a picture|one frame to a picture[^\n]*)\n", log)
    p = subprocess.run([FF, "-v", "error", "-i", f"{folder}/out.mp4", "-map", "0", "-c", "copy", "-f", "framemd5", "-"], capture_output=True, text=True, check=True).stdout
    files[value] = [x for x in p.splitlines() if not x.startswith("#software")]
    print(f"RESULT switch | {sys.platform} | set to {value} | serve gives the render process {node_child_env().get('MONTAJ_CAPTION_SHEETS')} | montaj render: {ways}", flush=True)
print(f"RESULT switch | the three files: {[len(f) for f in files.values()]} lines, the same: {files[None] == files['1'] == files['0']}")
