"""usage: own.py <checkout before> <checkout now> [word in a case's name]     (MONTAJ_FFMPEG and MONTAJ_FFPROBE name the tools)

An SDR clip in an HDR project: whole exports by render.js, before and now, beside the same film in an SDR project, which
has the clip's own colours. Which films change and which stay the same, packet for packet."""
import hashlib, json, os, re, shutil, subprocess, sys, tempfile, time

import numpy as np

TREES = {"before": os.path.abspath(sys.argv[1]), "now": os.path.abspath(sys.argv[2])}
ONLY = sys.argv[3] if len(sys.argv) > 3 else ""
FF, FP = os.environ["MONTAJ_FFMPEG"], os.environ["MONTAJ_FFPROBE"]
WORK = os.path.realpath(tempfile.mkdtemp(prefix="kinds-", dir=os.environ.get("RUNNER_TEMP")))
HLG, PQ, BT709, BT601 = ("arib-std-b67", "bt2020", "bt2020nc"), ("smpte2084", "bt2020", "bt2020nc"), ("bt709",) * 3, ("smpte170m",) * 3
P = [480, 270]                      # a small film the clip fills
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


def beside_a_fitting_one(source):
    fits = os.path.join(WORK, "fits.mov")
    if not os.path.isfile(fits):
        clip(fits, tags=HLG, sounds=1)
    return [{"id": "main", "items": [{"id": "a", "type": "video", **source, "start": 0, "end": 1.4, "inPoint": 0.7, "outPoint": 2.1}, {"id": "b", "type": "video", "src": fits, "start": 1.4, "end": 2.6, "inPoint": 1, "outPoint": 2.2}]}]


FEW = cut([(0.0, 1.2), (2.37, 3.9), (4.011, 5.2)])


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
    if n and np.abs(s[0]).max() > 0.001:
        f = np.fft.rfft(s[0][:n], 2 * n), np.fft.rfft(s[1][:n], 2 * n)
        c = np.fft.irfft(f[0].conj() * f[1])
        at = int(np.argmax(c))
        at = at - 2 * n if at > n else at
        x, y = (s[0][: n - at], s[1][at:n]) if at >= 0 else (s[0][-at:n], s[1][: n + at])
        left = 20 * np.log10(np.sqrt(np.mean((x - y) ** 2)) / np.sqrt(np.mean(x ** 2)) + 1e-9)
        text += f"; sound {at} samples late, what differs {left:.0f} dB"
        if abs(at) > 48 or left > (3 if tempo else -10):     # a change of speed joins the sound at other places for every small difference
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


HLG_FILM, PQ_FILM, SDR_FILM = dict(colorSpace="hdr_hlg"), dict(colorSpace="hdr_pq"), dict(colorSpace="sdr_bt709")
SDR = dict(tags=BT709, pix="yuv420p", codec="libx264")


def unseen(source):
    """A phone's clip that an SDR clip covers from end to end."""
    [main] = FEW(source)
    end = main["items"][-1]["end"]
    return [{"id": "under", "items": [{"id": "h", "type": "video", "src": phone(), "start": 0, "end": end, "inPoint": 0, "outPoint": end}]}, main]


def beside(source):
    [main] = FEW(source)
    end = main["items"][-1]["end"]
    return [{"id": "main", "items": [*main["items"], {"id": "h", "type": "video", "src": phone(), "start": end, "end": end + 1, "inPoint": 1, "outPoint": 2}]}]


def phone():
    p = os.path.join(WORK, "phone.mov")
    if not os.path.isfile(p):
        clip(p)
    return p


# name, the clip, the project, the timeline, more: `how` the clip stands in it (converted, replaced, window, cached, raw), arguments, and what has to come out
CASES = [
    ("converted into the project's space", SDR, HLG_FILM, FEW, {}),
    ("the same in an HDR10 project", SDR, PQ_FILM, FEW, {}),
    ("full HD, lying, in an upright film of 1080x1920", dict(SDR, size="1920x1080", noise=4), dict(HLG_FILM, resolution=[1080, 1920]), FEW, {}),
    ("its conversion took its place (older projects)", SDR, HLG_FILM, FEW, dict(how="replaced")),
    ("only the used part converted (normalize: lazy)", SDR, dict(HLG_FILM, normalize="lazy"), cut([(2.37, 3.9)]), dict(how="window")),
    ("no colour tags, as a screen recording", dict(SDR, tags=None), HLG_FILM, FEW, {}),
    ("BT.601", dict(SDR, tags=BT601), HLG_FILM, FEW, {}),
    ("a phone's HDR clip under it, never seen", SDR, HLG_FILM, unseen, {}),
    ("with pictures over it", SDR, HLG_FILM, cards, {}),
    ("dissolving into itself", SDR, HLG_FILM, dissolve, {}),
    ("masked, blended and blurred over itself", SDR, HLG_FILM, over, {}),
    ("cropped, twice as fast", SDR, HLG_FILM, cut([(0.3, 2.9), (3.1, 5.9)], speed=2, sourceWidth=640, sourceHeight=360, sourceCrop={"x": 0.3, "y": 0.2, "w": 0.5, "h": 0.5}), {}),
    ("ten bits 4:2:2, needs a conversion of its own", dict(tags=BT709, pix="yuv422p10le", codec="libx265"), HLG_FILM, FEW, {}),
    ("asked for in both ways", SDR, HLG_FILM, FEW, dict(args=["--export", "both"])),
    # these have to stay as they were, packet for packet
    ("not converted yet", SDR, HLG_FILM, FEW, dict(how="raw", same=True)),
    ("a phone's clip beside it: an HDR film", SDR, HLG_FILM, beside, dict(same=True, other=True)),
    ("the same, exported in both ways", SDR, HLG_FILM, beside, dict(same=True, other=True, args=["--export", "both"])),
    ("HDR chosen by hand", SDR, dict(HLG_FILM, colorSpaceSource="explicit"), FEW, dict(same=True, other=True)),
    ("an SDR project", SDR, SDR_FILM, FEW, dict(how="raw", same=True)),
    ("a phone's clip in an SDR project", {}, SDR_FILM, FEW, dict(how="raw", same=True, other=True)),
    ("a phone's clip in an HDR project", {}, HLG_FILM, FEW, dict(how="raw", same=True, other=True)),
    ("a phone's clip in an HDR10 project, converted", {}, PQ_FILM, FEW, dict(how="replaced", same=True, other=True)),
]


def run(n, name, spec, settings, tracks, more):
    global bad
    how, args = more.get("how", "converted"), more.get("args", ())
    folder = os.path.join(WORK, f"case{n}")
    os.makedirs(folder)
    raw, done = os.path.join(folder, "clip.mov"), os.path.join(folder, "clip_converted.mp4")
    clip(raw, **spec)
    settings = {"resolution": P, "fps": 30, **settings}
    space = settings["colorSpace"]
    if how == "window":
        [item] = tracks({})[0]["items"]
        code = "import json, sys; from lib.normalize import normalize_window as n; n(*json.loads(sys.argv[1]))"
        r = subprocess.run([sys.executable, "-c", code, json.dumps([raw, done, space, item["inPoint"], item["outPoint"]])], cwd=TREES["now"], capture_output=True, text=True)
        assert r.returncode == 0, r.stderr[-2000:]
        source = {"src": raw, "normalizedSrc": done, "normalizedInPoint": item["inPoint"]}
    elif how != "raw":
        r = subprocess.run([sys.executable, "-m", "lib.normalize", "--input", raw, "--color-space", space, "--out", done], cwd=TREES["now"], capture_output=True, text=True)
        assert r.returncode == 0, r.stderr[-2000:]
        source = {"src": done} if how == "replaced" else {"src": raw, "normalizedSrc": done, "normalizedInPoint": 0}
    else:
        source = {"src": raw}
    was = set(os.listdir(folder))
    before, _, took = export("before", "before", folder, name, source, tracks, settings, args=args)
    left_before = sorted(set(os.listdir(folder)) - was - {"before"})
    now, log, took_now = export("now", "now", folder, name, source, tracks, settings, args=args)
    left = sorted(set(os.listdir(folder)) - was - {"before", "now"} - set(left_before))
    same = [packets(x) for x in before] == [packets(x) for x in now]
    texts, wrong = [], []
    if same != bool(more.get("same")):
        wrong.append("the film changed" if not same else "the film did not change")
    if not more.get("other"):
        [own], _, took_own = export("own", "before", folder, name, {"src": raw}, tracks, {**settings, "colorSpace": "sdr_bt709"})
        for side, film in (("before", before[0]), ("now", now[0])):
            _, text = compare(own, film)
            texts.append(f"{side}: {text.split(' (number')[0]}, {text.split('), ')[1].split(';')[0]}")
        if packets(own) != packets(now[0]):
            wrong.append("not the film of an SDR project")
    bad += bool(wrong)
    say(f"WRONG: {'; '.join(wrong)}" if wrong else "as it should be", name, "the same, packet for packet" if same else "changed", *texts, f"{took:.1f} s before, {took_now:.1f} s now", *([f"new files beside the clip: {left}"] if left else []))
    shutil.rmtree(folder, ignore_errors=True)


say("machine", sys.platform, f"{os.cpu_count()} processors")
for n, case in enumerate(CASES):
    if ONLY in case[0]:
        try:
            run(n, *case)
        except Exception as e:                               # the other kinds still count
            bad += 1
            say("BROKEN", case[0], repr(e)[-1800:])
say(f"{bad} of {len(CASES)} are not as they should be")
shutil.rmtree(WORK, ignore_errors=True)
sys.exit(bool(bad))
