"""usage: bench.py <before> <after> <part>...     Whole exports of a made-up project, the unchanged checkout against the changed one, A B B A.
  time=<what>:<rounds>             24 s in full HD, 8 clips, captions and 4 overlays; processor time a stage. <what>: SDR, HLG, none (no
                                   captions, no overlays), calm (footage without noise), phone (4K HEVC clips), 4K (12 s of a 4K film)
  slow=<SDR|HLG>                   8 s of it on one processor (Linux)
  two=<SDR|HLG>                    two exports at once
  many=<n>                         n short overlays
  long=<seconds>                   a long caption track, footage without noise
  stop                             an export stopped while it captures, and while it encodes: how soon is everything gone?
  kill                             the ffmpeg of a capture is killed half-way (Linux)
  odd                              an ffmpeg without the filter, and one that has it and says nothing (Linux)
Everything is made up: a test pattern, a tone, filler words. Lines that start with RESULT are the ones to read."""
import json, os, platform, re, shutil, signal, statistics, subprocess, sys, tempfile, threading, time

import acct

TREES = dict(zip(("before", "after"), (os.path.abspath(x) for x in sys.argv[1:3])))
WORK = os.path.join(os.path.realpath(os.environ.get("RUNNER_TEMP") or tempfile.gettempdir()), "b")
FF, FP = os.environ["MONTAJ_FFMPEG"], os.environ["MONTAJ_FFPROBE"]
TEXT = ("the small garden behind the old station opens at seven and the first people to arrive are always the ones with the "
        "longest list of things to carry home before the rain starts again").split()
FONT = "fontFamily: 'Arial, sans-serif'"
JSX = dict(
    lower="""export default function A({ frame, fps }) { const s = spring({ frame, fps, stiffness: 180, damping: 22 })
  return <div style={{ position: 'absolute', left: 80, bottom: 420, opacity: interpolate(frame, [0, 8], [0, 1], { extrapolateRight: 'clamp' }), transform: `translateX(${interpolate(s, [0, 1], [-30, 0])}px)`, background: '#fff', color: '#111', borderRadius: 18, padding: '26px 40px', boxShadow: '0 12px 20px rgba(0,0,0,.35)', FONT, fontSize: 54, fontWeight: 700 }}>
    <div>The garden opens at seven</div><div style={{ fontSize: 34, opacity: 0.7 }}>behind the old station</div></div> }""",
    title="""export default function A({ frame }) { return <div style={{ position: 'absolute', top: 260, left: 90, width: 900, textAlign: 'center', color: '#ffe14d', opacity: interpolate(frame, [0, 10], [0, 1], { extrapolateRight: 'clamp' }), textShadow: '0 6px 24px rgba(0,0,0,.6)', FONT, fontWeight: 800, fontSize: 110, lineHeight: 1.05 }}>Before the rain starts</div> }""",
    bar="""export default function A() { return <div style={{ position: 'absolute', left: 0, right: 0, bottom: 700, height: 180, background: 'rgba(10,20,40,.8)', color: '#fff', FONT, fontSize: 64, lineHeight: '180px', textAlign: 'center' }}>The garden opens at seven</div> }""",
    card="""export default function A({ frame, fps }) { const s = spring({ frame, fps, stiffness: 120, damping: 18 })
  return <div style={{ position: 'absolute', left: 290, top: 520, width: 500, height: 560, transform: `scale(${interpolate(s, [0, 1], [0.8, 1])})`, borderRadius: 48, background: 'linear-gradient(160deg,#20304acc,#0b1220cc)', boxShadow: '0 20px 60px rgba(0,0,0,.5)' }} /> }""",
    dot="""export default function A({ frame, x, y }) { return <div style={{ position: 'absolute', left: x, top: y + 3 * frame, width: 90, height: 60, borderRadius: 9, background: '#c3f' }} /> }""",
)
SPACE = dict(SDR=("sdr_bt709", "yuv420p", "color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv", "bt709"),
             HLG=("hdr_hlg", "yuv420p10le", "color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv", "arib-std-b67"))


def say(*a):
    print(*a, flush=True)


def load():
    return "%.1f" % os.getloadavg()[0] if hasattr(os, "getloadavg") else "?"


def show(rows, key, d=1):
    a = [x[key] for x in rows]
    return f"{statistics.median(a):.{d}f} ({min(a):.{d}f} to {max(a):.{d}f})"


def footage(space, size, seconds, noise=10):
    name, pix, tags, trc = SPACE[space]
    out = f"{WORK}/clip-{space}-{size[0]}x{size[1]}-{seconds}-{noise}.mp4"
    if os.path.exists(out):
        return out
    enc = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21"] if space == "SDR" and max(size) < 3000 else ["-c:v", "libx265", "-preset", "ultrafast", "-crf", "24", "-x265-params", "keyint=30:min-keyint=30:log-level=error", "-tag:v", "hvc1"]
    subprocess.run([FF, "-v", "error", "-f", "lavfi", "-i", f"testsrc2=s={size[0]}x{size[1]}:r=30,noise=alls={noise}:allf=t,format={pix},setparams={tags}", "-f", "lavfi", "-i", "sine=f=220:r=48000", "-t", str(seconds), *enc, "-g", "30", "-c:a", "aac", out], check=True)
    said = subprocess.run([FP, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer", "-of", "csv=p=0", out], capture_output=True, text=True, check=True).stdout.strip()
    if said != trc:
        raise SystemExit(f"the clip is {said}, not {trc}")
    return out


def track(seconds):
    segs, t, i = [], 0.2, 0
    while t < seconds - 0.3:
        words, start = [], t
        while len(words) < 4 and t < seconds - 0.2:
            w = TEXT[i % len(TEXT)]
            e = t + 0.16 + 0.035 * len(w)
            words.append(dict(word=w, start=round(t, 3), end=round(e, 3)))
            t, i = e, i + 1
        segs.append(dict(id=f"c{len(segs)}", start=round(start, 3), end=round(t, 3), text=" ".join(w["word"] for w in words), words=words))
        if len(segs) % 3 == 0:
            t += 0.35
    return segs


def project(folder, space, seconds, overlays, captions=True, size=(1080, 1920), clips=8, noise=10, clip_size=None):
    os.makedirs(folder)
    q = lambda t: round(t * 30) / 30
    src, step = footage(space, clip_size or size, 18, noise), seconds / clips
    items = []
    for i in range(clips):
        a, b, at = q(i * step), q((i + 1) * step), round((i * 7.37) % max(0.5, 17 - step), 3)
        items.append(dict(id=f"clip-{i}", type="video", src=src, start=a, end=b, inPoint=at, outPoint=round(at + b - a, 3), sourceDuration=18))
    for name in {o["src"] for o in overlays}:
        with open(f"{folder}/{name}.jsx", "w") as f:
            f.write(JSX[name].replace("FONT", FONT))
    ovs = [dict(o, type="overlay", src=f"{folder}/{o['src']}.jsx", start=q(o["start"]), end=q(o["end"])) for o in overlays]
    p = dict(version="0.2", id="made-up", status="final", projectType="editing", settings=dict(resolution=list(size), fps=30, colorSpace=SPACE[space][0]),
             tracks=[items, *([ovs] if ovs else [])], **(dict(captions=dict(style="word-by-word", segments=track(seconds))) if captions else {}), assets=[], audio={})
    with open(f"{folder}/project.json", "w") as f:
        json.dump(p, f)
    return f"{folder}/project.json"


def four(seconds):
    return [dict(id=f"ov-{i}", src=k, props={}, start=seconds * (0.1 + 0.21 * i), end=seconds * (0.1 + 0.21 * i) + seconds * 0.146) for i, k in enumerate(("lower", "title", "bar", "card"))]


MARKS = [("capture", "with Puppeteer..."), ("encode", "composing final video..."), ("join", "concatenating")]


class Export:
    """One export in a folder of its own. What it cost is counted at the lines its log has at the start of each stage."""

    def __init__(self, tree, space, seconds, overlays, wrap=(), **more):
        self.d = tempfile.mkdtemp(dir=WORK)
        os.makedirs(f"{self.d}/tmp")
        path = project(f"{self.d}/p", space, seconds, overlays, **more)
        env = {**os.environ, "TMPDIR": f"{self.d}/tmp", "TEMP": f"{self.d}/tmp", "TMP": f"{self.d}/tmp", "MONTAJ_WORKSPACE_DIR": self.d}
        self.marks, self.log, self.tree = [], [], tree
        self.s = acct.Started(["node", f"{TREES[tree]}/montaj_assets/render/render.js", path, "--out", f"{self.d}/out.mp4"], env, wrap=wrap)
        self.th = [threading.Thread(target=self._err, daemon=True), threading.Thread(target=self.s.p.stdout.read, daemon=True)]
        [t.start() for t in self.th]

    def _err(self):
        for line in self.s.p.stderr:
            self.log.append(line)
            if len(self.marks) < len(MARKS) and MARKS[len(self.marks)][1] in line:
                self.marks.append((MARKS[len(self.marks)][0], self.s.cpu(), time.monotonic()))

    def wait(self, timeout=3000):
        self.s.p.wait(timeout)
        [t.join() for t in self.th]
        wall, end = time.monotonic() - self.s.t0, self.s.finish()
        if self.s.p.returncode != 0:
            say("FAILED", self.tree, "exit", self.s.p.returncode, "".join(self.log)[-3000:])
            raise SystemExit(1)
        at = [("start", 0.0, self.s.t0), *self.marks, ("end", end["cpu"], self.s.t0 + wall)]
        r = dict(cpu=end["cpu"], wall=wall, mem=end["mem"], film=packets(f"{self.d}/out.mp4"), log="".join(self.log))
        for (name, c, t), (_, c2, t2) in zip(at, at[1:]):
            r[name], r[name + " clock"] = c2 - c, t2 - t
        shutil.rmtree(self.d, ignore_errors=True)
        return r


def packets(path):
    r = subprocess.run([FF, "-v", "error", "-i", path, "-map", "0:v:0", "-c", "copy", "-f", "framemd5", "-"], capture_output=True, text=True, check=True)
    return [x for x in r.stdout.splitlines() if not x.startswith("#software")]


def differ(a, b):
    n = [sum(line[0] != "#" for line in x) for x in (a, b)]
    return f"{n[0]} packets and {n[1]}, {sum(x != y for x, y in zip(a, b)) + abs(len(a) - len(b))} differ"


def rounds(tag, n, make):
    got = dict(before=[], after=[])
    for r in range(n):
        for tree in ("before", "after") if r % 2 == 0 else ("after", "before"):
            got[tree].append(make(tree).wait())
            g = got[tree][-1]
            say(f"  {tag} | {tree} | processor s {g['cpu']:.1f}, capture {g.get('capture', 0):.1f}, encode {g.get('encode', 0):.1f} | clock s {g['wall']:.1f} | load {load()}")
    for tree in TREES:
        g = got[tree]
        stages = " | ".join(f"{k} {show(g, k)}, clock {show(g, k + ' clock')}" for k in ("start", "capture", "encode", "join") if k in g[0])
        say(f"RESULT {tag} | {tree} | processor s {show(g, 'cpu')} | clock s {show(g, 'wall')} | {stages} | memory MB {show(g, 'mem', 0)}")
    med = {t: {k: statistics.median(x.get(k, 0) for x in got[t]) for k in ("cpu", "capture", "encode", "wall")} for t in TREES}
    say(f"RESULT {tag} | after against before | " + " | ".join(f"{n} {100 * (med['after'][k] / med['before'][k] - 1):+.1f} %" for k, n in (("cpu", "processor time"), ("capture", "capture"), ("encode", "encode"), ("wall", "clock")) if med["before"][k]))
    say(f"RESULT {tag} | film: {differ(got['before'][0]['film'], got['after'][0]['film'])} | load {load()}")
    return got


def two(space):
    alone = Export("before", space, 12, four(12)).wait()
    for tree in ("before", "after", "after", "before"):
        t = time.monotonic()
        pair = [Export(tree, space, 12, four(12)) for _ in range(2)]
        got = [None, None]
        ths = [threading.Thread(target=lambda i=i: got.__setitem__(i, pair[i].wait())) for i in (0, 1)]
        [x.start() for x in ths], [x.join() for x in ths]
        say(f"RESULT two at once, {space} | {tree} | processor s {sum(g['cpu'] for g in got):.1f} | clock s {time.monotonic() - t:.1f} | memory MB {sum(g['mem'] for g in got):.0f} | against one alone: {[differ(alone['film'], g['film']) for g in got]}")


def stop():
    for when, mark in (("while it captures", "capture"), ("while it encodes", "encode")):
        for tree in ("before", "after", "after", "before"):
            e = Export(tree, "SDR", 12, four(12))
            while not any(m[0] == mark for m in e.marks):
                time.sleep(0.05)
            time.sleep(4)
            t = time.monotonic()
            e.s.p.send_signal(signal.SIGTERM)
            e.s.p.wait(60)
            gone = time.monotonic() - t
            while e.s.pids() and time.monotonic() - t < 20:
                time.sleep(0.02)
            clean, end = time.monotonic() - t, e.s.finish()
            say(f"RESULT stopped {when} | {tree} | the export ended after {gone:.2f} s, everything it started after {clean:.2f} s | left running {end['left']} | again: {'captured again' in ''.join(e.log)}")
            shutil.rmtree(e.d, ignore_errors=True)


def kill():
    for tree in ("before", "after"):
        e, hit = Export(tree, "SDR", 6, four(6), captions=False, clips=2), None
        while hit is None and e.s.p.poll() is None:
            for pid in e.s.pids():
                try:
                    with open(f"/proc/{pid}/cmdline", "rb") as f:
                        if b"image2pipe" in f.read():
                            hit = pid
                except OSError:
                    pass
            time.sleep(0.01)
        time.sleep(0.4)
        t = time.monotonic()
        os.kill(hit, signal.SIGKILL)
        e.s.p.wait(300)
        [x.join() for x in e.th]
        gone, end = time.monotonic() - t, e.s.finish()
        say(f"RESULT an ffmpeg of the capture is killed | {tree} | exit {e.s.p.returncode} after {gone:.1f} s | left running {end['left']} | {''.join(e.log).strip().splitlines()[-1][:400]}")
        shutil.rmtree(e.d, ignore_errors=True)


def odd():
    real, films = os.environ["MONTAJ_FFMPEG"], {}
    ways = {"as it is": None,
            "an ffmpeg without the filter": f"""#!/bin/sh
for a in "$@"; do case "$a" in *bbox*) echo "[AVFilterGraph @ 0x1] No such filter: 'bbox'" >&2; exit 8;; esac; done
exec {real} "$@"
""",
            "an ffmpeg that says nothing about it": f"""#!/bin/bash
case "$*" in *bbox*) exec {real} "$@" 2> >(grep -v --line-buffered bbox >&2);; esac
exec {real} "$@"
"""}
    for tree in ("before", "after"):
        for what, text in ways.items():
            if text:
                with open(f"{WORK}/ffmpeg", "w") as f:
                    f.write(text)
                os.chmod(f"{WORK}/ffmpeg", 0o755)
                os.environ["MONTAJ_FFMPEG"] = f"{WORK}/ffmpeg"
            r = Export(tree, "SDR", 6, four(6), clips=2).wait()
            os.environ["MONTAJ_FFMPEG"] = real
            films[tree, what] = r["film"]
            again = [x for x in r["log"].splitlines() if "captured again" in x]
            say(f"RESULT {what} | {tree} | processor s {r['cpu']:.1f}, encode {r['encode']:.1f} | against the unchanged one as it is: {differ(films['before', 'as it is'], r['film'])} | lines about it {len(again)} {again[:1]}")


os.makedirs(WORK, exist_ok=True)
if os.name == "nt":   # a job there runs below normal, and what it starts would too
    import psutil
    psutil.Process().nice(psutil.NORMAL_PRIORITY_CLASS)
say("machine", platform.platform(), "| processors", os.cpu_count(), "| load", load())
for part in sys.argv[3:]:
    name, _, spec = part.partition("=")
    say(f"---- {part}")
    if name == "time":
        kind, n = spec.split(":")
        s, more, what = {"SDR": (24, {}, "SDR"), "HLG": (24, {}, "HLG"), "none": (24, dict(captions=False), "no captions, no overlays"), "calm": (24, dict(noise=0), "SDR, footage without noise"),
                         "phone": (24, dict(clip_size=(2160, 3840)), "SDR, 4K HEVC clips in a full HD film"), "4K": (12, dict(size=(2160, 3840), clips=4), "SDR, a 4K film")}[kind]
        rounds(f"{s} s, {what}", int(n), lambda tree: Export(tree, "HLG" if kind == "HLG" else "SDR", s, [] if kind == "none" else four(s), **more))
    elif name == "slow":
        rounds(f"8 s on one processor, {spec}", 2, lambda tree: Export(tree, spec, 8, four(8), wrap=("taskset", "-c", "0"), clips=3))
    elif name == "two":
        two(spec)
    elif name == "many":
        n = int(spec)
        rounds(f"{n} short overlays", 1, lambda tree: Export(tree, "SDR", n * 0.2, [dict(id=f"o{i}", src="dot", props=dict(x=40 + (i * 137) % 900, y=60 + (i * 211) % 1700), start=i * 0.2, end=i * 0.2 + 0.4 - 0.2 * (i % 2)) for i in range(n - 1)], captions=False))
    elif name == "long":
        rounds(f"{spec} s of captions, footage without noise", 1, lambda tree: Export(tree, "SDR", int(spec), [], noise=0, clips=40))
    elif name in ("stop", "kill", "odd"):
        globals()[name]()
say("load", load())
