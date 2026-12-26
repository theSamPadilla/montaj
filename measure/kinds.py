"""usage: kinds.py <checkout before> <checkout now> [word in a case's name]     (MONTAJ_FFMPEG and MONTAJ_FFPROBE name the tools)

Whole exports by render.js, of every kind of clip and of every thing a timeline does to a clip, each three times:

  the converted clip, by the version before     what a film has looked like until now
  the converted clip, by the version now        has to be the same file, packet for packet
  the clip as it came, with the server's mark   read without a conversion: compared picture by picture and sound against sound

The clips' pictures all differ (moving test pattern and new noise in each), so one too early or too late is found by its neighbours."""
import hashlib, json, os, re, shutil, subprocess, sys, tempfile, time

import numpy as np

TREES = {"before": os.path.abspath(sys.argv[1]), "now": os.path.abspath(sys.argv[2])}
ONLY = sys.argv[3] if len(sys.argv) > 3 else ""
FF, FP = os.environ["MONTAJ_FFMPEG"], os.environ["MONTAJ_FFPROBE"]
WORK = os.path.realpath(tempfile.mkdtemp(prefix="kinds-", dir=os.environ.get("RUNNER_TEMP")))
HLG, PQ, BT709, BT601 = ("arib-std-b67", "bt2020", "bt2020nc"), ("smpte2084", "bt2020", "bt2020nc"), ("bt709",) * 3, ("smpte170m",) * 3
P = [270, 480]                      # a small upright film
bad = 0


def say(*a):
    print("RESULT", " | ".join(str(x) for x in a), flush=True)


def ff(*a):
    r = subprocess.run([FF, "-v", "error", "-y", *map(str, a)], capture_output=True, text=True, encoding="utf-8", errors="replace")
    assert r.returncode == 0, r.stderr[-2000:]


def clip(path, size="640x360", fps="30", tags=HLG, pix="yuv420p10le", seconds=6, noise=6, sounds=1, codec="libx265", turned=0, times="", timecode=False, last=""):
    """A clip as a phone or a camera writes it."""
    part = os.path.join(WORK, "part.mov")
    tag = f",setparams=color_trc={tags[0]}:color_primaries={tags[1]}:colorspace={tags[2]}:range=tv" if tags else ""
    quality = ["-x265-params", "log-level=error:keyint=30"] if codec == "libx265" else ["-g", 30]
    ff("-f", "lavfi", "-i", f"testsrc2=size={size}:rate={fps}:duration={seconds}", *[x for i in range(sounds) for x in ("-f", "lavfi", "-i", f"anoisesrc=color=pink:seed={3 + i}:sample_rate=48000:amplitude=0.4:duration={seconds}")],
       "-map", "0:v", *[x for i in range(sounds) for x in ("-map", f"{i + 1}:a")], *(["-fps_mode", "passthrough", "-enc_time_base", "1/600", "-video_track_timescale", 600] if times else []),
       "-vf", f"noise=alls={noise}:allf=t{f',settb=1/600,setpts={chr(39)}{times}{chr(39)}' if times else ''},format={pix}{tag}{last}",
       "-c:v", codec, "-preset", "ultrafast", "-crf", 14, *quality, "-c:a", "aac", "-b:a", "192k", "-ac", 2, *(["-disposition:a:1", "0"] if sounds > 1 else []), *(["-timecode", "00:00:00:00"] if timecode else []), part)
    ff(*(["-display_rotation:v:0", turned] if turned else []), "-i", part, "-map", "0", "-map", "-0:d", "-c", "copy", *(["-timecode", "00:00:00:00"] if timecode else []), path)
    got = json.loads(subprocess.run([FP, "-v", "error", "-show_entries", "stream=codec_type,color_transfer,pix_fmt", "-of", "json", path], capture_output=True, text=True, check=True).stdout)["streams"]
    assert got[0].get("color_transfer", "unknown") == (tags[0] if tags else "unknown") and got[0]["pix_fmt"] == pix, got
    assert sum(s["codec_type"] == "audio" for s in got) == sounds, got


def cut(pieces, **more):
    """Pieces of the clip one after another, as a cut leaves them."""
    def tracks(source):
        items, at = [], 0
        for i, (a, b) in enumerate(pieces):
            length = (b - a) / more.get("speed", 1)
            items.append({"id": f"i{i}", "type": "video", **source, "start": round(at, 6), "end": round(at + length, 6), "inPoint": a, "outPoint": b, **more})
            at += length
        return [{"id": "main", "items": items}]
    return tracks


def key(prop, *points):
    return {"prop": prop, "points": [{"t": t, "value": v, "easing": "ease-in-out"} for t, v in points]}


def over(source):
    """The clip over itself: masked, blended, blurred, small and turned."""
    [main] = cut([(0.4, 3.4)])(source)
    item = lambda i, a, **more: {"id": f"o{i}", "type": "video", **source, "start": i * 0.9 + 0.2, "end": i * 0.9 + 1.0, "inPoint": a, "outPoint": a + 0.8, "muted": True, **more}
    return [main, {"id": "above", "items": [item(0, 2.1, scale=0.5, rotation=20, mask={"shape": "ellipse", "w": 0.8, "h": 0.8, "feather": 10}),
                                            item(1, 0.3, blendMode="screen", opacity=0.7), item(2, 1.7, blur=12, scale=0.7, offsetY=20)]}]


def dissolve(source):
    a, b = {"id": "a", "type": "video", **source, "start": 0, "end": 1.6, "inPoint": 0.5, "outPoint": 2.1}, {"id": "b", "type": "video", **source, "start": 1.1, "end": 2.8, "inPoint": 3.2, "outPoint": 4.9}
    return [{"id": "main", "items": [a, b]}]


def cards(source):
    """Pictures over the clip: every one of their edges is an edge between two pieces the export encodes by themselves."""
    card = os.path.join(WORK, "card.png")
    if not os.path.isfile(card):
        ff("-f", "lavfi", "-i", "color=orange:size=200x80", "-frames:v", 1, card)
    return [*cut([(0.21, 3.77)])(source), {"id": "cards", "items": [{"id": f"c{i}", "type": "image", "src": card, "start": a, "end": b, "scale": 0.4, "offsetY": -30} for i, (a, b) in enumerate([(0.31, 0.9), (1.27, 1.3), (1.9, 2.533)])]}]


def slices(source):
    """17 s with something drawn over them all along, so that the export goes in slices."""
    jsx = os.path.join(WORK, "word.jsx")
    if not os.path.isfile(jsx):
        with open(jsx, "w") as f:
            f.write("export default function Word() {\n  return <div style={{ position: 'absolute', left: 100, top: 200 + (frame % 60) * 4, fontSize: 90, color: 'white' }}>word</div>\n}\n")
    return [*cut([(0.0, 5.9), (0.03, 5.7), (0.2, 5.6)])(source), {"id": "words", "items": [{"id": f"w{i}", "type": "overlay", "src": jsx, "start": a, "end": a + 1.7, "props": {}} for i, a in enumerate(np.arange(0, 17, 1.7).round(3).tolist()) if a + 1.7 <= 17]}]


def beside(tags):
    """The clip, and after it one that needs no conversion."""
    def tracks(source):
        fits = os.path.join(WORK, f"fits-{tags[0]}.mov")
        if not os.path.isfile(fits):
            clip(fits, tags=tags, sounds=1)
        return [{"id": "main", "items": [{"id": "a", "type": "video", **source, "start": 0, "end": 1.4, "inPoint": 0.7, "outPoint": 2.1}, {"id": "b", "type": "video", "src": fits, "start": 1.4, "end": 2.6, "inPoint": 1, "outPoint": 2.2}]}]
    return tracks


FEW = cut([(0.0, 1.2), (2.37, 3.9), (4.011, 5.2)])
CASES = [
    ("phone, upright, shown one to one", dict(size="1080x1920", noise=10), FEW, dict(resolution=[1080, 1920])),
    ("phone, lying, in an upright film", {}, FEW, {}),
    ("phone, the last piece to the clip's end", {}, cut([(3.3, 4.1), (4.8, 6.0)]), {}),
    ("phone, two sounds and a time code", dict(sounds=2, timecode=True), FEW, {}),
    ("phone, no sound", dict(sounds=0), FEW, {}),
    ("phone, turned upright, no size set", dict(turned=90), FEW, dict(resolution=None)),
    ("phone, turned upright", dict(turned=-90), cut([(0.5, 2.1), (3.0, 3.9)], sourceWidth=360, sourceHeight=640, sourceCrop={"x": 0.1, "y": 0.2, "w": 0.6, "h": 0.6}), {}),
    ("phone, cropped to fill", {}, cut([(0.5, 2.1), (3.0, 3.9)], sourceWidth=640, sourceHeight=360, sourceCrop={"x": 0.3, "y": 0, "w": 0.31640625, "h": 1}), {}),
    ("phone, twice as fast", {}, cut([(0.3, 2.9), (3.1, 5.9)], speed=2), {}),
    ("phone, half as fast", {}, cut([(0.3, 1.4), (3.17, 3.9)], speed=0.5), {}),
    ("phone, 1.5 times as fast", {}, cut([(0.31, 2.5), (3.1, 5.0)], speed=1.5), {}),
    ("phone, pushed, moved, turned and faded", {}, cut([(0.4, 3.0)], keyframes=[key("scale", (0, 1), (2.6, 1.4)), key("offsetX", (0, 0), (2.6, 12)), key("rotation", (0, 0), (2.6, 9)), key("opacity", (0, 0), (0.5, 1), (2.6, 0.6))]), {}),
    ("phone, a moving crop", {}, cut([(0.4, 3.0)], sourceWidth=640, sourceHeight=360, keyframes=[key("cropX", (0, 0.1), (2.6, 0.5)), key("cropY", (0, 0), (2.6, 0.4)), key("cropW", (0, 0.5), (2.6, 0.25)), key("cropH", (0, 1), (2.6, 0.5))]), {}),
    ("phone, masked, blended and blurred over itself", {}, over, {}),
    ("phone, dissolving into itself", {}, dissolve, {}),
    ("phone, with pictures over it", {}, cards, {}),
    ("phone, exported in slices", dict(seconds=10), slices, {}, dict(env={"MONTAJ_SLICE_BUDGET_MB": "1"})),
    ("HDR10", dict(tags=PQ), FEW, {}),
    ("camera, ten bits 4:2:2", dict(tags=BT709, pix="yuv422p10le"), FEW, {}),
    ("camera, BT.601 4:2:2", dict(tags=BT601, pix="yuv422p", codec="libx264"), FEW, {}),
    ("no colour tags, 4:4:4", dict(tags=None, pix="yuv444p", codec="libx264"), FEW, {}),
    ("SDR in an HLG film", dict(tags=BT709, pix="yuv420p", codec="libx264"), beside(HLG), dict(colorSpace="hdr_hlg"), dict(real=True)),
    ("SDR in an HLG film, exported in both ways", dict(tags=BT709, pix="yuv420p", codec="libx264"), beside(HLG), dict(colorSpace="hdr_hlg"), dict(args=["--export", "both"], real=True)),
    ("no colour tags in an HDR10 film", dict(tags=None, pix="yuv420p", codec="libx264"), beside(PQ), dict(colorSpace="hdr_pq"), dict(real=True)),
    ("HDR10 in an HLG film", dict(tags=PQ), FEW, dict(colorSpace="hdr_hlg")),
    ("HDR10 in an HLG film, exported as SDR alone", dict(tags=PQ), FEW, dict(colorSpace="hdr_hlg"), dict(args=["--export", "sdr"])),
    ("phone in an HDR10 film", {}, FEW, dict(colorSpace="hdr_pq")),
    *[(f"phone, {fps} pictures a second", dict(fps=fps), FEW, {}) for fps in ("24", "24000/1001", "25", "30000/1001", "50", "60000/1001", "60")],
    ("phone, 24 pictures a second in a film of 24", dict(fps="24"), FEW, dict(fps=24)),
    ("phone, 60 pictures a second in a film of 60", dict(fps="60"), FEW, dict(fps=60)),
    ("phone, 30 pictures a second, 24 in the dark", dict(times="20*(N+0.25*clip(N-60,0,60))", seconds=6), FEW, {}),
    ("phone, some pictures missing", dict(times="20*(N+floor(N/17))"), FEW, {}),
    # these have to be converted first, as before
    ("odd size", dict(tags=BT709, pix="yuv444p", codec="libx264rgb", size="640x360"), None, {}),
    ("the second sound is the default one", dict(sounds=2), FEW, {}, dict(first=True, second=True)),
    ("shown more than twice over", dict(seconds=2), cut([(0.0, 1.9), (0.1, 1.9), (0.0, 1.9)]), {}, dict(first=True)),
]


def pictures(path, size):
    """Its pictures at ten bits, one after another."""
    w, h = size
    n = w * h * 3 // 2
    p = subprocess.Popen([FF, "-v", "error", "-i", path, "-map", "0:v:0", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p10le", "-f", "rawvideo", "-"], stdout=subprocess.PIPE)
    while len(b := p.stdout.read(n * 2)) == n * 2:
        yield np.frombuffer(b, np.uint16).astype(np.int32)
    p.wait()


def size(path):
    return tuple(map(int, subprocess.run([FP, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", path], capture_output=True, text=True, check=True).stdout.strip().split("x")))


def packets(path):
    return subprocess.run([FF, "-v", "error", "-i", path, "-map", "0:v:0", "-map", "0:a?", "-c", "copy", "-f", "streamhash", "-hash", "md5", "-"], capture_output=True, text=True, check=True).stdout.strip()


def compare(want, got, tempo=False):
    """What is wrong, and how far apart they are."""
    wrong = []
    a, b = size(want), size(got)
    if a != b:
        return [f"{a} and {b}"], ""
    each, near, far, counts = [], [], 0, [0, 0]
    last = None                                              # the picture before, on both sides
    pair = [pictures(want, a), pictures(got, a)]
    while True:
        x, y = next(pair[0], None), next(pair[1], None)
        counts = [counts[0] + (x is not None), counts[1] + (y is not None)]
        if x is None or y is None:
            for i, p in enumerate(pair):
                counts[i] += sum(1 for _ in p)
            break
        d = np.abs(x - y)
        each.append(d.mean() / 4)
        far += int((d > 160).sum())
        # as near to the picture before or after as to its own?
        near.append(min(np.abs(last[0] - y).mean(), np.abs(x - last[1]).mean()) / 4 if last is not None else 255)
        last = x, y
    if counts[0] != counts[1]:
        wrong.append(f"{counts[0]} and {counts[1]} pictures")
    beside = [min(near[i], near[i + 1] if i + 1 < len(near) else 255) for i in range(len(near))]
    out = [i for i, (d, n) in enumerate(zip(each, beside)) if d > 2 * n + 0.5]     # two alike beside each other are as near
    if out:
        wrong.append(f"pictures nearer to their neighbours: {out[:12]}")
    if max(each) > 3:
        wrong.append(f"a picture {max(each):.2f} apart")
    text = f"{counts[0]} pictures, {np.mean(each):.2f} apart, the worst {max(each):.2f} (number {int(np.argmax(each))}; the nearest neighbour of any {min(beside[1:]):.2f}), points over 40: {far / (len(each) * x_size(a)) * 100:.4f} %"
    s = [np.frombuffer(subprocess.run([FF, "-v", "error", "-i", p, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"], capture_output=True).stdout, np.float32) for p in (want, got)]
    if len(s[0]) != len(s[1]) and abs(len(s[0]) - len(s[1])) > 1100:
        wrong.append(f"sound of {len(s[0])} and {len(s[1])} samples")
    n = min(map(len, s))
    if n and np.abs(s[0]).max() > 0.001 and tempo:           # a change of speed joins the sound at other places for every small difference
        f = np.fft.rfft(s[0][:n], 2 * n), np.fft.rfft(s[1][:n], 2 * n)
        c = np.fft.irfft(f[0].conj() * f[1])
        at = int(np.argmax(c))
        at = at - 2 * n if at > n else at
        text += f"; sound {at} samples late"
        if abs(at) > 48:
            wrong.append("sound")
    elif n and np.abs(s[0]).max() > 0.001:
        late, left, step = [], [], 9600                      # by stretches of 0.2 s: every piece of a cut may lie a few samples off
        for i in range(0, n - step, step):
            x = s[0][i:i + step]
            if np.abs(x).max() < 0.01:
                continue
            best = min(((float(np.sqrt(np.mean((x - s[1][i + k:i + k + step]) ** 2))), k) for k in range(-60, 61) if i + k >= 0 and i + k + step <= n), default=(9, 999))
            late.append(best[1])
            left.append(20 * np.log10(best[0] / np.sqrt(np.mean(x ** 2)) + 1e-9))
        worst = sorted(left)[-1 - len(left) // 10] if len(left) > 9 else max(left)       # a stretch over a cut holds two shifts
        text += f"; sound {min(late)} to {max(late)} samples late, what differs {worst:.0f} dB"
        if max(map(abs, late)) > 48 or worst > -10:
            wrong.append("sound")
    else:
        text += "; silent" if n else "; no sound"
        if n and np.abs(s[1]).max() > 0.001:
            wrong.append("sound where there was none")
    return wrong, text


def x_size(a):
    return a[0] * a[1] * 3 // 2


def export(how, tree, folder, name, source, tracks, settings, args=(), env=None, mark=False):
    d = os.path.join(folder, how)
    os.makedirs(d)
    doc = {"version": "0.2", "id": "p", "name": "p", "status": "final", "projectType": "video", "settings": settings, "tracks": tracks(source),
           "sources": [{"id": "s0", "type": "video", **source, **({"normalizeInBackground": True} if mark else {})}]}
    with open(os.path.join(d, "project.json"), "w", encoding="utf-8") as f:
        json.dump(doc, f)
    t = TREES[tree]
    e = {**os.environ, "PYTHONPATH": t, "MONTAJ_PYTHON": sys.executable, **(env or {})}
    start = time.perf_counter()
    r = subprocess.run(["node", os.path.join(t, "montaj_assets", "render", "render.js"), os.path.join(d, "project.json"), "--out", os.path.join(d, "film.mp4"), *args], cwd=t, env=e, capture_output=True, text=True, encoding="utf-8", errors="replace")
    assert r.returncode == 0, f"{name}, {how}: {r.stderr[-2500:]}"
    return [x.strip() for x in r.stdout.splitlines() if x.strip()], r.stderr, time.perf_counter() - start


def run(n, name, spec, tracks, settings, more=None):
    global bad
    more = dict(more or {})
    first, second, real = more.pop("first", False), more.pop("second", False), more.pop("real", False)
    folder = os.path.join(WORK, f"case{n}")
    os.makedirs(folder)
    raw = os.path.join(folder, "clip.mov")
    if tracks is None:                                       # an odd size: cut to it as the decoder shows it
        clip(raw, tags=BT709, pix="yuv444p", codec="libx264", last=",crop=633:357:0:0:exact=1", noise=6)
        tracks, first = FEW, True
    else:
        clip(raw, **spec)
    if second:
        other = os.path.join(folder, "other.mov")
        ff("-i", raw, "-map", "0", "-c", "copy", "-disposition:a:0", "0", "-disposition:a:1", "default", other)
        os.replace(other, raw)
    space = settings.get("colorSpace", "sdr_bt709")
    settings = {k: v for k, v in {"resolution": P, "fps": 30, "colorSpace": space, **settings}.items() if v is not None}
    hdr = spec.get("tags", HLG) in (HLG, PQ)
    done = os.path.join(folder, "clip_converted.mp4")
    r = subprocess.run([sys.executable, "-m", "lib.normalize", "--input", raw, "--color-space", space, "--out", done], cwd=TREES["now"], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr[-2000:]
    source = {"src": raw, "normalizedSrc": done, "normalizedInPoint": 0} if not hdr and space != "sdr_bt709" else {"src": done}
    before, _, took = export("before", "before", folder, name, source, tracks, settings, **more)
    same, _, _ = export("same", "now", folder, name, source, tracks, settings, **more)
    unchanged = [packets(x) for x in before] == [packets(x) for x in same]
    env = {**more.pop("env", {}), **({} if first or real else {"MONTAJ_PYTHON": "node"})}
    got, log, took_now = export("read", "now", folder, name, {"src": raw}, tracks, settings, env=env, mark=True, **more)
    direct = "is still being converted: this export reads the original" in log
    left = sorted(f for f in os.listdir(folder) if f not in ("clip.mov", "clip_converted.mp4", "before", "same", "read"))
    wrong = [] if unchanged else ["the converted clip's film is not the one of before"]
    if len(got) != len(before):
        wrong.append(f"{len(before)} and {len(got)} files")
    if direct == first:
        wrong.append("read as it came" if first else "converted first")
    if (not first and left) or "exported unconverted" in log:
        wrong.append(f"left beside the clip: {left}")
    if "slices" in name and not re.search(r"slicing: [2-9] slice", log):
        wrong.append("no slices")
    texts = []
    for a, b in zip(before, got):
        w, t = compare(a, b, "as fast" in name)
        wrong += w
        texts.append(t)
    bad += bool(wrong)
    say(f"NOT THE SAME: {'; '.join(wrong)}" if wrong else "the same", name, "converted first" if first else "read as it came", *texts, f"{took:.1f} s with the converted clip, {took_now:.1f} s now", *(["in slices: " + re.search(r"slicing: [^\n]*", log).group(0)[:60]] if "slices" in name else []))
    shutil.rmtree(folder, ignore_errors=True)


say("machine", sys.platform, f"{os.cpu_count()} processors")
for n, case in enumerate(CASES):
    if ONLY in case[0]:
        try:
            run(n, *case)
        except Exception as e:                               # the other kinds still count
            bad += 1
            say("BROKEN", case[0], repr(e)[-1800:])
say(f"{bad} kinds are not the same")
shutil.rmtree(WORK, ignore_errors=True)
sys.exit(bool(bad))
