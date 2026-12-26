"""usage: final.py <before clips landed first> <today> <with the change> <short|talk|hd|odd|starve>     (MONTAJ_FFMPEG and MONTAJ_FFPROBE name the tools)

A phone's HDR clip is added to an SDR project. As soon as it can be used, pieces of it go on the timeline and the project is
exported at once, through the real server, as a client does it. How long from the drop to the finished film?

  short   a minute of 4K, 5 s of it are used
  talk    a minute of 4K, 50 s of it in five pieces
  hd      three minutes of full HD, 5 s of them
  tiny    a minute of 640x360, 4 s of it in two pieces
  odd     20 s of full HD that an export cannot read as they came (an odd size): one conversion, and one waits for the other
  starve  how far the conversion behind an added clip gets while every processor is kept busy at an export's priority

and what the film looks like beside the one made when the clip was converted already."""
import collections, hashlib, http.client, json, os, shutil, subprocess, sys, threading, time

import numpy as np
import psutil

FIRST, TODAY, NOW, part = sys.argv[1:5]
sys.argv = ["land.py", TODAY, NOW]
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import land
os.makedirs(land.WORK, exist_ok=True)
land.TREES["first"] = os.path.abspath(FIRST)
FF, FP, PID, TREES = land.FF, land.FFPROBE, land.PID, land.TREES
W, H = 1080, 1920
SIZE, SECONDS, PIECES = {"short": ("3840x2160", 60, [(30.5, 35.5)]),
                         "talk": ("3840x2160", 60, [(1.0, 11.0), (12.5, 22.5), (24.0, 34.0), (35.5, 45.5), (47.0, 57.0)]),
                         "hd": ("1920x1080", 180, [(90.5, 95.5)]),
                         "odd": ("1919x1079", 20, [(3.5, 6.5)]),
                         "tiny": ("640x360", 60, [(10.5, 13.5), (20.0, 21.0)]),
                         "starve": ("3840x2160", 60, [])}[part]
if sys.platform == "darwin":                 # a Mac there starts everything ahead of what a person's programs run at
    os.setpriority(os.PRIO_PROCESS, 0, 0)


def say(*a):
    print("RESULT", " | ".join(str(x) for x in a), flush=True)


def footage():
    """Four seconds with a picture of its own in every frame, encoded once and repeated as they are, then the sound for all of it."""
    piece, film, out = (os.path.join(land.WORK, n) for n in ("piece.mov", "film.mov", "clip.mov"))
    odd = part == "odd"
    tags = "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv" if odd else "setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv"
    size = "1920x1080" if odd else SIZE
    look = ["-c:v", "libx264", "-preset", "ultrafast", "-crf", 16, "-g", 30] if odd else ["-c:v", "libx265", "-preset", "ultrafast", "-b:v", "50M" if size.startswith("3840") else "12M", "-x265-params", "log-level=error:keyint=30", "-tag:v", "hvc1"]
    land.ff("-f", "lavfi", "-i", f"testsrc2=s={size}:r=30,noise=alls=10:allf=t,format={'yuv444p' if odd else 'yuv420p10le'},{tags}{',crop=1919:1079:0:0:exact=1' if odd else ''}", "-t", 4, *look, piece)
    land.ff("-stream_loop", SECONDS // 4 - 1, "-i", piece, "-c", "copy", film)
    land.ff("-i", film, "-f", "lavfi", "-i", f"anoisesrc=color=pink:seed=3:sample_rate=48000:amplitude=0.4:duration={SECONDS}", "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ac", 2, out)
    got = subprocess.run([FP, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer,width,height,nb_frames:packet=pts_time", "-of", "json", out], capture_output=True, text=True, check=True).stdout
    got = json.loads(got)
    at = sorted(float(p["pts_time"]) * 30 for p in got["packets"])
    assert got["streams"][0]["color_transfer"] == ("bt709" if odd else "arib-std-b67") and len(at) == SECONDS * 30, got["streams"]
    assert max(abs(x - i) for i, x in enumerate(at)) < 0.05, "its pictures are off their steps"
    return out


def timeline(entry):
    items, at = [], 0
    for i, (a, b) in enumerate(PIECES):
        keep = {k: entry[k] for k in ("src", "proxySrc", "sourceDuration", "sourceWidth", "sourceHeight") if k in entry}
        items.append({"id": f"i{i}", "type": "video", **keep, "start": at, "end": at + b - a, "inPoint": a, "outPoint": b})
        at += b - a
    return [{"id": "main", "items": items}]


def family(p):
    try:
        return [p, *p.children(recursive=True)]
    except psutil.Error:
        return []


def pictures(path):
    p = subprocess.Popen([FF, "-v", "error", "-i", path, "-map", "0:v:0", "-pix_fmt", "gray", "-f", "rawvideo", "-"], stdout=subprocess.PIPE)
    while len(b := p.stdout.read(W * H)) == W * H:
        yield np.frombuffer(b, np.uint8).astype(np.int16)
    p.wait()


def fingerprint(path):
    out = subprocess.run([FF, "-v", "error", "-i", path, "-map", "0:v:0", "-f", "framemd5", "-"], capture_output=True, text=True, check=True).stdout
    rows = [l.rsplit(",", 1)[1].strip() for l in out.splitlines() if l and l[0] != "#"]
    return f"{len(rows)} pictures {hashlib.md5(''.join(rows).encode()).hexdigest()[:10]}"


def compare(how, want, got):
    hist, each, near, last, n = np.zeros(256, np.int64), [], [], None, 0
    for a, b in zip(pictures(want), pictures(got)):
        d = np.abs(a - b)
        hist += np.bincount(d, minlength=256)
        each.append(d.mean())
        if n % 10 == 0 and last is not None:                 # to the picture before, now and then
            near.append(np.abs(last - b).mean())
        last, n = a, n + 1
    share = np.cumsum(hist) / hist.sum()
    say("pictures", how, f"{n} of them, brightness: mean {(hist * np.arange(256)).sum() / hist.sum():.3f} of 255, 99.9 % under {int(np.searchsorted(share, 0.999))}, most {int(np.nonzero(hist)[0].max())}, points over 40: {hist[41:].sum() / hist.sum() * 100:.5f} %",
        f"the worst picture {max(each):.3f} (number {int(np.argmax(each))}), to the one before {min(near):.2f} at least")


def alone(how, clip):
    """render.js itself, nothing beside it: with the clip converted already, and reading it as it came."""
    folder = os.path.join(land.WORK, "alone-" + how)
    os.makedirs(folder)
    inside = os.path.join(folder, "clip.mov")
    os.link(clip, inside)
    tree = TREES["new"]
    env = {**os.environ, "PYTHONPATH": tree, "MONTAJ_PYTHON": sys.executable}
    entry = {"src": inside, "sourceDuration": SECONDS}
    if how == "converted":
        done = os.path.join(folder, "clip_normalized_sdr_bt709_natural1.mp4")
        t = time.perf_counter()
        subprocess.run([sys.executable, "-m", "lib.normalize", "--input", inside, "--color-space", "sdr_bt709", "--out", done], cwd=tree, env=env, check=True, capture_output=True)
        say("the whole clip's conversion, nothing beside it", f"{time.perf_counter() - t:.1f} s")
        entry["src"] = done
    else:
        entry["normalizeInBackground"] = True
        env["MONTAJ_PYTHON"] = "node"                        # converts nothing
    doc = {"version": "0.2", "id": PID, "name": "p", "status": "final", "projectType": "video", "settings": {"resolution": [W, H], "fps": 30, "colorSpace": "sdr_bt709"},
           "sources": [{"id": "s0", "type": "video", **entry}], "tracks": timeline(entry)}
    p = os.path.join(folder, "project.json")
    json.dump(doc, open(p, "w"))
    start, cost, most = time.perf_counter(), {}, 0
    with open(os.path.join(folder, "out.txt"), "w+", encoding="utf-8", errors="replace") as out, open(os.path.join(folder, "err.txt"), "w+", encoding="utf-8", errors="replace") as err:
        q = psutil.Popen(["node", os.path.join(tree, "montaj_assets", "render", "render.js"), p], cwd=tree, env=env, stdout=out, stderr=err, creationflags=0x20 if os.name == "nt" else 0)
        while q.poll() is None:
            rss = 0
            for r in family(q):
                try:
                    t = r.cpu_times()
                    cost[r.pid] = t.user + t.system
                    rss += r.memory_info().rss
                except psutil.Error:
                    pass
            most = max(most, rss)
            time.sleep(0.1)
        took = time.perf_counter() - start
        out.seek(0), err.seek(0)
        film, log = out.read().splitlines(), err.read()
    assert q.returncode == 0 and ("reads the original" in log) == (how != "converted"), log[-2500:]
    say("alone", how, f"{took:.1f} s", f"processor {sum(cost.values()):.0f} s", f"memory {most / 1e6:.0f} MB", fingerprint(film[0].strip()), land.load())
    return film[0].strip()


def export(server):
    c = http.client.HTTPConnection("127.0.0.1", server.port, timeout=3000)
    c.request("POST", f"/api/projects/{PID}/render", "{}", {"content-type": "application/json"})
    r = c.getresponse()
    assert r.status == 200, (r.status, r.read()[:300])
    event, last = None, collections.deque(maxlen=8)
    for raw in r:
        line = raw.decode("utf-8", "replace").rstrip("\r\n")
        if line.startswith("event:"):
            event = line[6:].strip()
        elif line.startswith("data:"):
            last.append(line[5:].strip())
            assert event != "error", list(last)
            if event == "done":
                return last[-1].strip('"')
    raise SystemExit(f"no end: {list(last)}")


class Conversions:
    """The conversions that run in a folder: how many at a time, and how long one of them wrote nothing."""

    def __init__(self, folder):
        self.folder, self.most, self.still, self.files, self.on = folder, 0, 0, {}, True
        self.thread = threading.Thread(target=self.look, daemon=True)
        self.thread.start()

    def look(self):
        while self.on:
            try:
                now = {f: os.path.getsize(os.path.join(self.folder, f)) for f in os.listdir(self.folder) if ".tmp." in f and "_normalized_" in f}
            except OSError:
                time.sleep(0.1)
                continue
            t = time.perf_counter()
            for f, size in now.items():
                old = self.files.get(f)
                if old is None or old[0] != size:
                    self.files[f] = (size, t)
                else:
                    self.still = max(self.still, t - old[1])
            self.most = max(self.most, len(now))
            time.sleep(0.2)

    def end(self):
        self.on = False
        self.thread.join()


def through_the_server(tree, clip, wait=False):
    s = land.Server(tree)
    watch = Conversions(s.dir)
    try:
        before = s.spent()
        job, start = s.add(clip, "clip.mov")
        usable, entry = s.usable(job, start)
        entry = s.project()["sources"][0]
        s.ask("PUT", f"/api/projects/{PID}", {"id": PID, "tracks": timeline(entry)})
        pressed = time.perf_counter() - start
        film = export(s)
        done = time.perf_counter() - start
        time.sleep(0.3)
        kept = os.path.join(land.WORK, f"film-{tree}.mp4")
        shutil.copy(film, kept)
        say("server", tree, f"usable after {usable:.1f} s", f"FINISHED {done:.1f} s after the drop, {done - pressed:.1f} s after the press", f"processor {s.spent() - before:.0f} s", f"memory {s.memory / 1e6:.0f} MB",
            f"conversions of the clip at a time {watch.most}", f"one wrote nothing for {watch.still:.0f} s at most", fingerprint(film), land.load())
        if wait:
            at, entry = s.until(start, entry["id"], land.settled, limit=5400)
            say("server", tree, f"the clip's own conversion done {at:.1f} s after the drop", f"conversions of the clip at a time {watch.most}", f"one wrote nothing for {watch.still:.0f} s at most",
                f"the clip is {os.path.basename(entry['src'])}", f"left: {sorted(f for f in os.listdir(s.dir) if '.tmp.' in f or 'audioclean' in f)}")
            t = time.perf_counter()
            film = export(s)
            say("server", tree, f"exported again, the clip converted: {time.perf_counter() - t:.1f} s", fingerprint(film))
        return kept
    finally:
        watch.end()
        s.end()
        shutil.rmtree(s.home, ignore_errors=True)


def starve(clip):
    """The server's own conversion, started as the server starts it, beside one busy program for every processor at an export's priority."""
    sys.path.insert(0, TREES["new"])
    from serve.routes import steps
    busy = "import os, sys\nif os.name == 'nt':\n    import psutil; psutil.Process().nice(psutil.BELOW_NORMAL_PRIORITY_CLASS)\nelse:\n    os.nice(10)\nwhile True: pass"
    minutes = 14
    for name, behind in (("as an export's own class", None), ("as the server starts it now", steps._behind_the_steps)):
        if name.startswith("as an") and os.name != "nt":
            continue
        folder = os.path.join(land.WORK, "starve-" + str(len(name)))
        os.makedirs(folder)
        out = os.path.join(folder, "clip_normalized_sdr_bt709_natural1.mp4")
        code = f"import sys; sys.path.insert(0, {TREES['new']!r})\nfrom lib.normalize import normalize\nfrom serve.routes import steps\nimport subprocess\npriority = " + ("steps._behind_the_steps" if behind else "lambda cmd: (cmd, {'creationflags': 0x4000})") + f"\nnormalize({clip!r}, {out!r}, 'sdr_bt709', priority=priority)"
        load = [subprocess.Popen([sys.executable, "-c", busy], creationflags=0x20 if os.name == "nt" else 0) for _ in range(os.cpu_count())]
        time.sleep(1)
        start = time.perf_counter()
        p = psutil.Popen([sys.executable, "-c", code], cwd=TREES["new"], creationflags=0x20 if os.name == "nt" else 0)
        size, since, still, first, rows, cost = 0, start, 0, None, [], 0
        for tick in range(minutes * 60):
            time.sleep(1)
            now = time.perf_counter()
            for q in family(p):
                try:
                    if "ffmpeg" in q.name().lower():
                        t = q.cpu_times()
                        cost = max(cost, t.user + t.system)
                except psutil.Error:
                    pass
            new = max([os.path.getsize(os.path.join(folder, f)) for f in os.listdir(folder)] or [0])
            if new != size:
                size, since = new, now
                first = first or (now - start if new > 1000 else None)
            still = max(still, now - since)
            if tick % 60 == 59:
                rows.append(f"{size / 1e6:.1f} MB {cost:.0f} s")
            if p.poll() is not None:
                break
        say("starve", name, f"{os.cpu_count()} busy programs", f"the first pictures written after {first and round(first)} s", f"nothing written for {still:.0f} s at most", "file and processor time by the minute: " + ", ".join(rows), f"over after {time.perf_counter() - start:.0f} s: {p.poll()}")
        for q in [*family(p), *[psutil.Process(x.pid) for x in load if x.poll() is None]]:
            try:
                q.kill()
            except psutil.Error:
                pass


clip = footage()
say("machine", sys.platform, f"{os.cpu_count()} processors", part, f"{SIZE}, {SECONDS} s, {os.path.getsize(clip) / 1e6:.0f} MB, {sum(b - a for a, b in PIECES):.0f} s of it used", land.load())
if part == "starve":
    starve(clip)
elif part == "odd" and len(sys.argv) > 0 and os.environ.get("TURNS"):
    for tree in os.environ["TURNS"].split():
        for _ in range(60):                                  # until the machine is quiet
            if not hasattr(os, "getloadavg") or os.getloadavg()[0] < 3:
                break
            time.sleep(10)
        print("RESULT", "before it:", land.load(), flush=True)
        through_the_server(tree, clip)
elif part == "odd":
    a = through_the_server("new", clip, wait=True)
    b = through_the_server("old", clip, wait=True)
    compare("an odd size, now against today", b, a)
else:
    reference = alone("converted", clip)
    read = alone("read", clip)
    compare("read as it came against the converted clip", reference, read)
    film = through_the_server("new", clip, wait=True)
    say("through the server and alone", "the same film" if fingerprint(film) == fingerprint(read) else "NOT the same film")
    through_the_server("old", clip)
    try:
        through_the_server("first", clip)
    except AssertionError as e:                              # it gave a clip up that took more than ten minutes
        say("server", "first", "no film:", repr(e)[:300])
shutil.rmtree(land.WORK, ignore_errors=True)
