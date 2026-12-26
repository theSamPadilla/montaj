"""usage: seam.py <checkout> [size, 3840x2160] [a clip of your own instead of a made-up one]        (MONTAJ_FFMPEG and MONTAJ_FFPROBE name the tools)

The same seconds of an HDR clip in an SDR film, once from its converted copy and once read as it came. Would a change from the one
to the other be seen? How far the level moves, on the whole and in any one place; how much of the fine grain stays; where the points
sit that differ most; and a film that does change over in the middle of a shot, beside one that doesn't."""
import json, os, shutil, subprocess, sys

import numpy as np

TREE, SIZE = os.path.abspath(sys.argv[1]), sys.argv[2] if len(sys.argv) > 2 else "3840x2160"
OWN = sys.argv[3] if len(sys.argv) > 3 else None
FF, FP = os.environ["MONTAJ_FFMPEG"], os.environ["MONTAJ_FFPROBE"]
WORK = os.path.join(os.path.abspath(os.environ.get("RUNNER_TEMP") or os.environ.get("TMPDIR") or "."), "seam")
KEEP = os.environ.get("SEAM_PICTURES")
W, H = 1080, 1920
shutil.rmtree(WORK, ignore_errors=True); os.makedirs(WORK)
ENV = {**os.environ, "PYTHONPATH": TREE}


def say(*a):
    print("RESULT", " | ".join(str(x) for x in a), flush=True)


def run(*cmd, **k):
    r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, encoding="utf-8", errors="replace", **k)
    assert r.returncode == 0, r.stderr[-1500:]
    return r


def footage():
    out = os.path.join(WORK, "clip.mov")
    if OWN:
        run(FF, "-v", "error", "-y", "-i", OWN, "-t", 6, "-map", "0:v:0", "-map", "0:a?", "-c", "copy", out)
    else:
        run(FF, "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=s={SIZE}:r=30,noise=alls=10:allf=t,format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv",
            "-f", "lavfi", "-i", "anoisesrc=color=pink:seed=3:sample_rate=48000:amplitude=0.4:duration=6", "-t", 6,
            "-c:v", "libx265", "-preset", "ultrafast", "-b:v", "50M", "-x265-params", "log-level=error:keyint=30", "-tag:v", "hvc1", "-c:a", "aac", out)
    trc = run(FP, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer", "-of", "csv=p=0", out).stdout.strip().strip(",")
    assert trc == "arib-std-b67", trc
    return out


def film(name, *pieces):
    """`pieces`: (file, still being converted, from, to), one after the other."""
    folder = os.path.join(WORK, name); os.makedirs(folder)
    items, sources, at = [], {}, 0
    for n, (src, waits, a, b) in enumerate(pieces):
        sources[src] = {"id": f"s{len(sources)}", "type": "video", "src": src, **({"normalizeInBackground": True} if waits else {})}
        items.append({"id": f"i{n}", "type": "video", "src": src, "start": round(at, 3), "end": round(at + b - a, 3), "inPoint": a, "outPoint": b})
        at += b - a
    doc = {"version": "0.2", "id": "p", "name": "p", "status": "final", "projectType": "video", "settings": {"resolution": [W, H], "fps": 30, "colorSpace": "sdr_bt709"},
           "sources": list(sources.values()), "tracks": [{"id": "main", "items": items}]}
    p = os.path.join(folder, "project.json")
    json.dump(doc, open(p, "w"))
    r = run("node", os.path.join(TREE, "montaj_assets", "render", "render.js"), p, cwd=TREE, env={**ENV, "MONTAJ_PYTHON": "node"})
    assert r.stderr.count("reads the original") == len({s for s, waits, *_ in pieces if waits}), r.stderr[-2000:]
    return r.stdout.splitlines()[0].strip()


def pictures(path):
    p = subprocess.Popen([FF, "-v", "error", "-i", path, "-map", "0:v:0", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], stdout=subprocess.PIPE)
    n = W * H * 3
    while len(b := p.stdout.read(n)) == n:
        yield np.frombuffer(b, np.uint8).reshape(H, W, 3)
    p.wait()


def grey(x):
    return x @ np.array([0.2126, 0.7152, 0.0722], np.float32)


def blocks(d, n):
    return d.reshape(H // n, n, W // n, n, -1).mean((1, 3))


def grain(y):
    return float(np.abs(4 * y[1:-1, 1:-1] - y[:-2, 1:-1] - y[2:, 1:-1] - y[1:-1, :-2] - y[1:-1, 2:]).mean())


def edges(y, over=24):
    """The points within two of a place where neighbours differ by more than `over`."""
    e = np.zeros(y.shape, bool)
    e[:, 1:] |= np.abs(np.diff(y, axis=1)) > over
    e[1:, :] |= np.abs(np.diff(y, axis=0)) > over
    for _ in range(2):
        g = e.copy(); g[1:] |= e[:-1]; g[:-1] |= e[1:]; g[:, 1:] |= e[:, :-1]; g[:, :-1] |= e[:, 1:]; e = g
    return e


def beside(name, one, other):
    hist, level, small, large, fine = np.zeros(256, np.int64), [], [], [], []
    worst, far_n, far_edge, edge_n, thick, seen = (0,), 0, 0, 0, 0, 0
    for n, (a, b) in enumerate(zip(pictures(one), pictures(other))):
        a, b = a.astype(np.float32), b.astype(np.float32)
        d = b - a
        level.append(d.mean((0, 1)))
        y, z = grey(a), grey(b)
        off = np.abs(z - y)
        hist += np.bincount(np.round(off).astype(np.int64).ravel(), minlength=256)[:256]
        s, l = np.abs(blocks(d, 8)).max(2), np.abs(blocks(d, 40)).max(2)
        small.append(np.percentile(s, [99.9, 100])); large.append(np.percentile(l, [99.9, 100]))
        fine.append((grain(y), grain(z)))
        if s.max() > worst[0]:
            at = np.unravel_index(int(s.argmax()), s.shape)
            worst = (float(s.max()), n, int(at[0]) * 8, int(at[1]) * 8, a, b)
        if n % 8 == 0:
            far, e = off > 10, edges(y)
            far_n += int(far.sum()); far_edge += int((far & e).sum()); edge_n += int(e.sum()); seen += far.size
            thick = max(thick, float(blocks(far.astype(np.float32), 8).max() * 64))
    share = np.cumsum(hist) / hist.sum()
    level, small, large, fine = map(np.array, (level, small, large, fine))
    say(name, f"{len(level)} pictures", f"brightness apart: mean {(hist * np.arange(256)).sum() / hist.sum():.2f} of 255, 99.9 % under {int(np.searchsorted(share, 0.999))}, most {int(np.nonzero(hist)[0].max())}")
    say(name, "the level of a whole picture moves by", "red {:+.2f}, green {:+.2f}, blue {:+.2f} of 255".format(*level.mean(0)), f"in any picture and colour by {np.abs(level).max():.2f} at most")
    say(name, "the level of a place moves by", f"8 x 8 points: 99.9 % under {small[:, 0].max():.1f}, the most {small[:, 1].max():.1f}", f"40 x 40 points: 99.9 % under {large[:, 0].max():.1f}, the most {large[:, 1].max():.1f}")
    say(name, f"fine grain {fine[:, 1].mean() / fine[:, 0].mean():.3f} times as strong")
    say(name, f"points more than 10 apart: {far_n / seen * 100:.4f} %, {far_edge / max(1, far_n) * 100:.1f} % of them on an edge or within two points of one ({edge_n / seen * 100:.1f} % of all points are)", f"at most {thick:.0f} of them in 8 x 8")
    if KEEP and worst[0]:
        _s, n, row, col, a, b = worst
        r, c = min(max(row - 60, 0), H - 128), min(max(col - 60, 0), W - 128)
        cut = [x[r:r + 128, c:c + 128] for x in (a, b, 128 + 8 * (b - a))]
        strip = np.clip(np.concatenate(cut, 1), 0, 255).astype(np.uint8)
        subprocess.run([FF, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{strip.shape[1]}x128", "-i", "-", "-vf", "scale=iw*4:ih*4:flags=neighbor", "-frames:v", "1", KEEP + f"-{name.split()[0]}-worst.png"], input=strip.tobytes(), check=True)
        say(name, f"the place that differs most: picture {n}, row {row}, column {col}")


clip = footage()
size = run(FP, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height,r_frame_rate", "-of", "csv=p=0", clip).stdout.strip()
twin, done = os.path.join(WORK, "twin.mov"), os.path.join(WORK, "twin_normalized_sdr_bt709_natural1.mp4")
os.link(clip, twin)
run(sys.executable, "-m", "lib.normalize", "--input", twin, "--color-space", "sdr_bt709", "--out", done, cwd=TREE, env=ENV)
A, B, C = 1.0, 2.0, 3.0
converted = film("converted", (done, False, A, B), (done, False, B, C))
read = film("read", (clip, True, A, B), (clip, True, B, C))
both = film("both", (done, False, A, B), (clip, True, B, C))
say("clip", size, "60 pictures, two pieces of 1 s, one after the other")
beside("read as it came against converted", converted, read)
for name, path in (("converted throughout", converted), ("read as it came throughout", read), ("converted, then read as it came", both)):
    last, moves = None, []
    for x in pictures(path):
        x = x.astype(np.float32)
        if last is not None:
            d = x - last
            moves.append((float(np.abs(grey(d)).mean()), *map(float, d.mean((0, 1)))))
        last = x
    m = np.array(moves)
    others = np.delete(m, 29, 0)
    say("from picture 29 to 30", name, f"apart {m[29, 0]:.2f} (elsewhere {others[:, 0].min():.2f} to {others[:, 0].max():.2f})", "level red {:+.2f}, green {:+.2f}, blue {:+.2f}".format(*m[29, 1:]), f"(elsewhere up to {np.abs(others[:, 1:]).max():.2f})")
shutil.rmtree(WORK, ignore_errors=True)
