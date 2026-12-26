"""usage: cost.py <checkout>   Reading the shot lists of a project with 140 converted clips, all labelled on the converted file, three times in one process."""
import os, shutil, subprocess, sys, tempfile, time

tree = os.path.abspath(sys.argv[1]); sys.path.insert(0, tree)
from lib import shots as sh  # noqa: E402
from lib.normalize import normalized_output_path  # noqa: E402

work = tempfile.mkdtemp(); a = os.path.join(work, "a.mp4"); src = []
subprocess.run([os.environ["MONTAJ_FFMPEG"], "-v", "error", "-y", "-f", "lavfi", "-i", "color=red:s=64x36:r=10:d=3", a], check=True)
for i in range(140):
    s = os.path.join(work, f"c{i:03}.mov"); c = normalized_output_path(s, "sdr_bt709", tonemapped=True)
    shutil.copyfile(a, s); shutil.copyfile(a, c); src.append({"id": f"s{i}", "type": "video", "src": c})
    sh.write_sidecar(c, [{"n": 1, "start": 0, "end": 3, "motion": 0, "label": "x"}])
real, n = subprocess.run, [0]


def counted(*x, **k):
    n[0] += 1
    return real(*x, **k)


subprocess.run = counted
for k in range(3):
    n[0], t = 0, time.perf_counter()
    got = sh.project_shots({"id": "x", "sources": src, "tracks": []})
    print("RESULT", sys.argv[1], f"reading {k + 1}: {len(got)} lists, {n[0]} probes, {(time.perf_counter() - t) * 1000:.0f} ms", flush=True)
shutil.rmtree(work)
