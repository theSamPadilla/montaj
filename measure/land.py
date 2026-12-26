"""usage: land.py <old checkout> <new checkout> <part> [part ...]     (MONTAJ_FFMPEG and MONTAJ_FFPROBE name the tools; needs psutil)

The real server on a project without footage. Clips are added with POST /api/projects/{id}/sources, as a client does, and
followed until the clip is usable (the job says done), until its first preview is there, and until all work for it is done.

  one       an HDR phone clip in an SDR project, a clip that fits the project, and an SDR clip in an HDR project
  minute    a minute of 4K HDR
  behind    a short clip that fits, added while a long one is being converted
  five      five HDR clips at once: the last one usable, the most memory and ffmpeg processes at a time
  killed    everything is killed during the conversion, the server started again and the project opened
  length    how long the clip is, by its first file and by the converted one
  long      five minutes of 4K HDR, new code only: until it is usable"""
import http.client, json, math, os, shutil, socket, statistics as st, subprocess, sys, tempfile, threading, time
import psutil

TREES = {"old": os.path.abspath(sys.argv[1]), "new": os.path.abspath(sys.argv[2])}
FF, FFPROBE = os.environ["MONTAJ_FFMPEG"], os.environ["MONTAJ_FFPROBE"]
WORK = os.path.realpath(tempfile.mkdtemp(prefix="land-", dir=os.environ.get("RUNNER_TEMP")))
PID = "11111111-1111-4111-8111-111111111111"


def say(*a):
    print("RESULT", " | ".join(str(x) for x in a), flush=True)


def load():
    return f"load {os.getloadavg()[0]:.1f}" if hasattr(os, "getloadavg") else ""


def ff(*a):
    subprocess.run([FF, "-v", "error", "-y", *map(str, a)], check=True)


def footage(size, fps, seconds, hdr=True):
    """A phone's clip: HEVC 10 bit, HLG, a keyframe a second, with sound; or H.264 SDR. Four seconds are encoded and
    repeated as they are."""
    name = f"{size.split('x')[1]}p{str(fps).replace('/', '-')}-{'hdr' if hdr else 'sdr'}"
    piece = os.path.join(WORK, f"piece-{name}.mov")
    if not os.path.isfile(piece):
        rate = "50M" if size.startswith("3840") else "12M"
        gop = math.ceil(eval(str(fps)))
        look = ["-c:v", "libx265", "-preset", "ultrafast", "-b:v", rate, "-x265-params", f"log-level=error:keyint={gop}", "-tag:v", "hvc1",
                "-color_trc", "arib-std-b67", "-color_primaries", "bt2020", "-colorspace", "bt2020nc"] if hdr else \
               ["-c:v", "libx264", "-preset", "veryfast", "-b:v", rate, "-g", gop, "-bf", 0, "-color_trc", "bt709", "-color_primaries", "bt709", "-colorspace", "bt709"]
        ff("-f", "lavfi", "-i", f"testsrc2=s={size}:r={fps},noise=alls=10:allf=t,format={'yuv420p10le' if hdr else 'yuv420p'},{'setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv' if hdr else 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv'}", "-f", "lavfi", "-i", "sine=f=440:r=48000",
           "-t", 4, *look, "-c:a", "aac", "-ac", 2, piece)
    out = os.path.join(WORK, f"clip-{name}-{seconds}.mov")
    if not os.path.isfile(out):
        ff("-stream_loop", math.ceil(seconds / 4) - 1, "-i", piece, "-c", "copy", "-t", seconds, out)
        tags = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer,color_primaries,color_space", "-of", "csv=p=0", out], capture_output=True, text=True, check=True).stdout.strip()
        assert tags == ("bt2020nc,arib-std-b67,bt2020" if hdr else "bt709,bt709,bt709"), tags
    return out


class Server:
    """The server of one checkout on a workspace of its own, and what it and everything it starts costs."""

    def __init__(self, tree, workspace=None, color="sdr_bt709"):
        self.tree = tree
        self.home = tempfile.mkdtemp(prefix=f"{tree}-", dir=WORK)
        self.workspace = workspace or os.path.join(self.home, "ws")
        self.dir = os.path.join(self.workspace, "p")
        if not workspace:
            os.makedirs(self.dir)
            with open(os.path.join(self.dir, "project.json"), "w", encoding="utf-8") as f:
                json.dump({"version": "0.2", "id": PID, "name": "p", "status": "draft", "projectType": "video",
                           "settings": {"resolution": [1080, 1920], "fps": 30, "colorSpace": color}, "sources": [], "tracks": [{"id": "main", "items": []}]}, f)
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        env = dict(os.environ, HOME=self.home, USERPROFILE=self.home, TMPDIR=self.home, TEMP=self.home, TMP=self.home, MONTAJ_WORKSPACE_DIR=self.workspace,
                   MONTAJ_HEADLESS="1", MONTAJ_SERVE_PORT=str(self.port), PYTHONPATH=TREES[tree])
        code = f"import sys; sys.path.insert(0, {TREES[tree]!r})\nfrom serve.server import app\nimport uvicorn\nuvicorn.run(app, host='127.0.0.1', port={self.port}, log_level='warning')"
        # the runner starts everything below normal priority on Windows, where a person's programs run at normal
        self.process = subprocess.Popen([sys.executable, "-c", code], cwd=TREES[tree], env=env, creationflags=0x20 if os.name == "nt" else 0)
        self.cost, self.memory, self.encoders, self.on = {}, 0, 0, True
        for _ in range(240):
            try:
                self.ask("GET", f"/api/projects/{PID}/sources/status/none", want=404)
                break
            except OSError:
                time.sleep(0.25)
        else:
            raise SystemExit("the server did not start")
        self.watch = threading.Thread(target=self.look, daemon=True)
        self.watch.start()

    def family(self):
        top = psutil.Process(self.process.pid)
        return [top, *top.children(recursive=True)]

    def look(self):
        while self.on:
            memory = encoders = 0
            try:
                for p in self.family():
                    try:
                        with p.oneshot():
                            t = p.cpu_times()
                            self.cost[p.pid, p.create_time()] = t.user + t.system
                            memory += p.memory_info().rss
                            encoders += p.name().lower().startswith("ffmpeg")
                    except psutil.Error:
                        pass
            except psutil.Error:
                pass
            self.memory, self.encoders = max(self.memory, memory), max(self.encoders, encoders)
            time.sleep(0.1)

    def spent(self):
        return sum(self.cost.values())

    def ask(self, method, url, body=None, want=200):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=120)
        c.request(method, url, json.dumps(body) if body is not None else None, {"content-type": "application/json"})
        r = c.getresponse()
        text = r.read()
        assert r.status == want, (url, r.status, text[:300])
        return json.loads(text)

    def add(self, clip, name):
        """The clip, laid into the project's folder as an upload leaves it, then added. (job, start)"""
        inside = os.path.join(self.dir, name)
        os.link(clip, inside)
        start = time.perf_counter()
        return self.ask("POST", f"/api/projects/{PID}/sources", {"path": inside}, want=202)["job_id"], start

    def usable(self, job, start):
        while True:
            s = self.ask("GET", f"/api/projects/{PID}/sources/status/{job}")
            if s["status"] != "running":
                assert s["status"] == "done", s
                return time.perf_counter() - start, s["result"]
            time.sleep(0.05)

    def project(self):
        while True:
            try:
                with open(os.path.join(self.dir, "project.json"), encoding="utf-8") as f:
                    return json.load(f)
            except (OSError, ValueError):
                time.sleep(0.02)

    def until(self, start, clip_id, there, limit=1500):
        while True:
            entry = next(s for s in self.project()["sources"] if s["id"] == clip_id)
            if there(entry):
                return time.perf_counter() - start, entry
            assert time.perf_counter() - start < limit, entry
            time.sleep(0.1)

    def end(self):
        self.on = False
        self.watch.join()
        family = self.family()
        for p in family:
            try:
                p.kill()
            except psutil.Error:
                pass
        psutil.wait_procs(family, timeout=20)
        self.process.wait()


def preview(entry):
    return bool(entry.get("proxySrc")) and os.path.isfile(entry["proxySrc"])


def settled(entry):
    """Converted, with the preview of the file it ends on."""
    if "normalizeInBackground" in entry or not preview(entry):
        return False
    if "_normalized_" in entry["src"]:
        return "_normalized_" in os.path.basename(entry["proxySrc"])
    return "normalizedSrc" in entry


def one_import(tree, clip, color="sdr_bt709", fits=False):
    s = Server(tree, color=color)
    try:
        time.sleep(0.5)
        before = s.spent()
        job, start = s.add(clip, "clip.mov")
        usable, result = s.usable(job, start)
        seen, _ = s.until(start, result["id"], preview)
        done, entry = s.until(start, result["id"], preview if fits else settled)
        time.sleep(0.4)
        return {"usable": usable, "preview": seen, "done": done, "cost": s.spent() - before, "memory": s.memory,
                "entry": {k: os.path.basename(v) if isinstance(v, str) and os.sep in v else v for k, v in entry.items() if k != "id"}, "project": s.project()}
    finally:
        s.end()
        shutil.rmtree(s.home, ignore_errors=True)


def compare(what, clip, order=("old", "new", "new", "old"), **more):
    got = {"old": [], "new": []}
    for tree in order:
        got[tree].append(one_import(tree, clip, **more))
    for tree in ("old", "new"):
        r = got[tree]
        cell = lambda k: f"{st.median(x[k] for x in r):.1f} s ({' '.join(f'{x[k]:.1f}' for x in r)})"
        say(what, tree, f"usable after {cell('usable')}", f"first preview {cell('preview')}", f"all done {cell('done')}", f"processor time {cell('cost')}",
            f"memory {max(x['memory'] for x in r) / 1e6:.0f} MB", load())
    a, b = got["old"][0], got["new"][0]
    differ = sorted(k for k in {*a["entry"], *b["entry"]} if a["entry"].get(k) != b["entry"].get(k))
    say(what, "the clip in the project at the end", "the same" if not differ else f"differs in {[(k, a['entry'].get(k), b['entry'].get(k)) for k in differ]}",
        "settings the same" if a["project"]["settings"] == b["project"]["settings"] else f"settings {a['project']['settings']} {b['project']['settings']}")


def one():
    compare("4K30 HDR, 12 s", footage("3840x2160", 30, 12))
    compare("1080p30 HDR, 20 s", footage("1920x1080", 30, 20))
    compare("1080p30 SDR, 20 s, fits the project", footage("1920x1080", 30, 20, hdr=False), fits=True)
    compare("1080p30 SDR, 20 s, in an HDR project", footage("1920x1080", 30, 20, hdr=False), color="hdr_hlg")


def minute():
    compare("4K30 HDR, 60 s", footage("3840x2160", 30, 60), order=("old", "new"))


def behind():
    long, short = footage("3840x2160", 30, 60), footage("1920x1080", 30, 8, hdr=False)
    for tree in ("old", "new", "new", "old"):
        s = Server(tree)
        try:
            s.add(long, "long.mov")
            while not any(".tmp." in f and os.path.getsize(os.path.join(s.dir, f)) > 2e6 for f in os.listdir(s.dir) if "_normalized_" in f):
                time.sleep(0.1)
            job, start = s.add(short, "short.mov")
            usable, result = s.usable(job, start)
            seen, _ = s.until(start, result["id"], preview)
            names = [os.path.basename(x["src"]) for x in s.project()["sources"]]
            say("a short clip while a long one is converted", tree, f"usable after {usable:.1f} s", f"its preview {seen:.1f} s", f"in the project by then: {names}")
        finally:
            s.end()
            shutil.rmtree(s.home, ignore_errors=True)


def five():
    clip = footage("3840x2160", 30, 12)
    for tree in ("old", "new"):
        s = Server(tree)
        try:
            before = s.spent()
            jobs = [s.add(clip, f"take-{i}.mov") for i in range(5)]
            landed = [s.usable(*j) for j in jobs]
            seen = [s.until(jobs[0][1], r["id"], preview)[0] for _t, r in landed]
            done = [s.until(jobs[0][1], r["id"], settled)[0] for _t, r in landed]
            time.sleep(0.4)
            sources = s.project()["sources"]
            say("five 4K30 HDR clips of 12 s at once", tree, f"first usable after {min(t for t, _ in landed):.1f} s", f"last {max(t for t, _ in landed):.1f} s", f"first preview {min(seen):.1f} s, last {max(seen):.1f} s",
                f"all done {max(done):.1f} s", f"processor time {s.spent() - before:.0f} s", f"most memory {s.memory / 1e6:.0f} MB", f"most ffmpeg at once {s.encoders}",
                f"{len(sources)} clips, {len({x['src'] for x in sources})} files", load())
        finally:
            s.end()
            shutil.rmtree(s.home, ignore_errors=True)


def killed():
    clip = footage("3840x2160", 30, 12)
    for tree in ("old", "new"):
        s = Server(tree)
        job, start = s.add(clip, "clip.mov")
        while not any(".tmp." in f and os.path.getsize(os.path.join(s.dir, f)) > 2e6 for f in os.listdir(s.dir) if "_normalized_" in f):
            time.sleep(0.1)
        s.end()
        left = s.project()["sources"]
        again = Server(tree, workspace=s.workspace)
        try:
            t = time.perf_counter()
            again.ask("GET", f"/api/projects/{PID}")
            if left:
                took, entry = again.until(t, left[0]["id"], settled)
                after = f"converted {took:.1f} s after the project was opened: {os.path.basename(entry['src'])}"
            else:
                time.sleep(5)
                after = f"clips in the project then: {len(again.project()['sources'])}"
            files = sorted(f for f in os.listdir(s.dir) if ".tmp." in f)
            say("killed during the conversion", tree, f"clips in the project: {[os.path.basename(x['src']) for x in left]}", after, f"unfinished files left: {files}")
        finally:
            again.end()
            shutil.rmtree(s.home, ignore_errors=True)
            shutil.rmtree(again.home, ignore_errors=True)


def length():
    for fps in ("24000/1001", 24, 25, "30000/1001", 30, 50, "60000/1001", 60):
        clip = footage("1280x720", fps, 7)
        got = {tree: one_import(tree, clip)["entry"]["sourceDuration"] for tree in ("old", "new")}
        say(f"a clip of 7 s at {fps}", f"old says {got['old']}", f"new says {got['new']}", f"{(got['new'] - got['old']) * 1000:+.1f} ms, a frame is {1000 / eval(str(fps)):.1f} ms")


def long():
    clip = footage("3840x2160", 30, 300)
    s = Server("new")
    try:
        job, start = s.add(clip, "clip.mov")
        usable, _ = s.usable(job, start)
        say("4K30 HDR, 300 s", "new", f"{os.path.getsize(clip) / 1e6:.0f} MB", f"usable after {usable:.1f} s")
    finally:
        s.end()


say("machine", sys.platform, f"{os.cpu_count()} processors", load())
for part in sys.argv[3:]:
    globals()[part]()
shutil.rmtree(WORK, ignore_errors=True)
