"""usage: live.py <released checkout> <checkout before> <checkout after>     (MONTAJ_FFMPEG and MONTAJ_FFPROBE name the tools)

The real server and the real `shots` step, on a phone-like HDR clip in an SDR project. serve converts the clip behind the project and
then moves it onto the converted file. What is left of the shot list and its labels?

  before   the shots are found and labelled while the conversion runs; then it ends
  during   the shots are found again, over and over, from before its end until after it
  stored   the released version made the list and the labels, lost sight of them, and found the shots again; then this version opens it"""
import http.client, json, os, shutil, socket, subprocess, sys, tempfile, time

FF, FFPROBE = os.environ["MONTAJ_FFMPEG"], os.environ["MONTAJ_FFPROBE"]
WORK = os.path.realpath(tempfile.mkdtemp(prefix="live-", dir=os.environ.get("RUNNER_TEMP")))
PID = "11111111-1111-4111-8111-111111111111"
LABELS = {"1": "the test card", "3": "a slow zoom"}
WANT = ["the test card", None, "a slow zoom", None, None]


def say(*a):
    print("RESULT", " | ".join(str(x) for x in a), flush=True)


def footage(times):
    """Five scenes, repeated: HEVC 10 bit, HLG, with sound."""
    out = os.path.join(WORK, f"clip{times}.mov")
    scenes = [("testsrc2", 4.3), ("smptebars", 6.1), ("mandelbrot", 5.2), ("testsrc", 7.7), ("rgbtestsrc", 4.9)]
    args = [x for name, d in scenes for x in ("-f", "lavfi", "-t", str(d), "-i", f"{name}=size=1920x1080:rate=30")]
    chain = ";".join(f"[{i}:v]format=yuv420p10le,setsar=1[v{i}]" for i in range(5)) + ";" + "".join(f"[v{i}]" for i in range(5)) + \
        "concat=n=5:v=1:a=0,noise=alls=8:allf=t,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv[v]"
    subprocess.run([FF, "-nostdin", "-v", "error", "-y", *args, "-f", "lavfi", "-t", "28.2", "-i", "sine=f=300", "-filter_complex", chain, "-map", "[v]", "-map", "5:a",
                    "-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=error:keyint=30", "-tag:v", "hvc1", "-c:a", "aac", out], check=True)
    is_hlg = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer", "-of", "csv=p=0", out],
                            capture_output=True, text=True, check=True).stdout.strip()
    assert is_hlg == "arib-std-b67", is_hlg
    return out


class Server:
    def __init__(self, tree, workspace=None):
        self.tree = os.path.abspath(tree)
        self.home = tempfile.mkdtemp(prefix="home-", dir=WORK)
        self.workspace = workspace or os.path.join(self.home, "ws")
        self.dir = os.path.join(self.workspace, "p")
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        env = dict(os.environ, HOME=self.home, USERPROFILE=self.home, TMPDIR=self.home, TEMP=self.home, TMP=self.home, MONTAJ_WORKSPACE_DIR=self.workspace,
                   MONTAJ_HEADLESS="1", MONTAJ_SERVE_PORT=str(self.port), PYTHONPATH=self.tree)
        code = f"import sys; sys.path.insert(0, {self.tree!r})\nfrom serve.server import app\nimport uvicorn\nuvicorn.run(app, host='127.0.0.1', port={self.port}, log_level='warning')"
        os.makedirs(self.dir, exist_ok=True)
        self.process = subprocess.Popen([sys.executable, "-c", code], cwd=self.tree, env=env)
        for _ in range(400):
            try:
                self.ask("GET", "/api/projects")
                return
            except OSError:
                time.sleep(0.25)
        raise SystemExit("the server did not start")

    def ask(self, method, url, body=None, ok=(200, 202)):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=600)
        c.request(method, url, json.dumps(body) if body is not None else None, {"content-type": "application/json"})
        r = c.getresponse()
        text = r.read()
        if ok and r.status not in ok:
            raise AssertionError((url, r.status, text[:400]))
        return json.loads(text) if ok else (r.status, text)

    def created(self, clip):
        """A project as creating one with a clip leaves it: on the timeline, its conversion owed. Opening it starts that."""
        inside = os.path.join(self.dir, "talk.mov")
        os.link(clip, inside)
        item = {"id": "clip-0", "type": "video", "src": inside, "start": 0, "end": 28.2, "inPoint": 0, "outPoint": 28.2}
        with open(os.path.join(self.dir, "project.json"), "w", encoding="utf-8") as f:
            json.dump({"version": "0.2", "id": PID, "name": "p", "status": "draft", "projectType": "video",
                       "settings": {"resolution": [1080, 1920], "fps": 30, "colorSpace": "sdr_bt709", "normalizeInBackground": True},
                       "sources": [{**item, "id": "s0"}], "tracks": [{"id": "main", "items": [item]}]}, f)
        self.ask("GET", f"/api/projects/{PID}")
        return "s0"

    def added(self, clip):
        with open(os.path.join(self.dir, "project.json"), "w", encoding="utf-8") as f:
            json.dump({"version": "0.2", "id": PID, "name": "p", "status": "draft", "projectType": "video",
                       "settings": {"resolution": [1080, 1920], "fps": 30, "colorSpace": "sdr_bt709"}, "sources": [], "tracks": [{"id": "main", "items": []}]}, f)
        inside = os.path.join(self.dir, "talk.mov")
        os.link(clip, inside)
        job = self.ask("POST", f"/api/projects/{PID}/sources", {"path": inside})["job_id"]
        while (s := self.ask("GET", f"/api/projects/{PID}/sources/status/{job}"))["status"] == "running":
            time.sleep(0.05)
        assert s["status"] == "done", s
        return s["result"]["id"]

    def src(self, clip):
        while True:
            try:
                with open(os.path.join(self.dir, "project.json"), encoding="utf-8") as f:
                    return os.path.basename(next(s["src"] for s in json.load(f)["sources"] if s["id"] == clip))
            except (OSError, ValueError):
                time.sleep(0.02)

    def shots(self, clip, **more):
        t = time.perf_counter()
        status, text = self.ask("POST", "/api/steps/shots", {"project": PID, "clip": clip, **more}, ok=None)
        return (json.loads(text)["shots"] if status == 200 else f"the step failed: {text[:160]}"), time.perf_counter() - t

    def listed(self):
        got = self.ask("GET", f"/api/projects/{PID}/shots")["shots"]
        return [s.get("label") for s in got[min(got)]["shots"]] if got else "NO LIST"

    def converted(self, clip, limit=900):
        end = time.perf_counter() + limit
        while "_normalized_" not in self.src(clip):
            assert time.perf_counter() < end, "the conversion did not end"
            time.sleep(0.1)

    def lists(self):
        return sorted(n for n in os.listdir(self.dir) if n.endswith(".shots.json"))

    def end(self):
        self.process.kill()
        self.process.wait()
        if os.name == "nt":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(self.process.pid)], capture_output=True)


def verdict(got):
    return "all there" if got == WANT else f"NOT THERE: {got}"


released, before, after = sys.argv[1:4]
clip = footage(1)
bad = 0
for name, tree in (("before", before), ("after", after)):
    for how in ("added", "created"):
        s = Server(tree)
        try:
            c = getattr(s, how)(clip)
            found, took = s.shots(c)
            if isinstance(found, str):
                say(name, how, found)
                bad += tree == after
                continue
            s.shots(c, labels=json.dumps(LABELS))
            say(name, how, f"{len(found)} shots in {took:.1f} s", f"labelled on {s.src(c)}", verdict(s.listed()))
            still = "_normalized_" not in s.src(c)
            s.converted(c)
            time.sleep(1)
            got = s.listed()
            again, took = s.shots(c)
            say(name, how, "labelled before the conversion ended" if still else "THE CONVERSION WAS FASTER", f"the clip is on {s.src(c)} now", "its labels:", verdict(got),
                f"shots once more: {took:.1f} s,", verdict([x.get("label") for x in again]), s.lists())
            bad += tree == after and (got != WANT or [x.get("label") for x in again] != WANT)
        finally:
            s.end()
    s = Server(tree)
    try:
        c = s.added(clip)
        found, _ = s.shots(c)
        if isinstance(found, str):
            say(name, "during", found)
            continue
        s.shots(c, labels=json.dumps(LABELS))
        runs, across = 0, None
        while across is None:
            a = s.src(c)
            found, _ = s.shots(c, redetect=True)
            runs += 1
            if "_normalized_" in s.src(c):
                across = "_normalized_" not in a
        got = s.listed()
        say(name, "during", f"{runs} runs, the last one began before the conversion's end and ended after it: {across}", "its labels:", verdict(got), s.lists())
        bad += tree == after and got != WANT
    finally:
        s.end()
# what the released version left behind
s = Server(released)
try:
    c = s.created(clip)
    found, _ = s.shots(c)
    if isinstance(found, str):
        say("stored", "the released version:", found)
        sys.exit(bad > 0)
    s.shots(c, labels=json.dumps(LABELS))
    first = "_normalized_" not in s.src(c)
    s.converted(c)
    time.sleep(1)
    lost = s.listed()
    s.shots(c)
    s.shots(c, labels=json.dumps({"5": "the last one"}))
    then = s.listed()
    lists = s.lists()
finally:
    s.end()
for name, tree in (("before", before), ("after", after)):
    ws = os.path.join(WORK, f"ws-{name}")
    # the same folder again, since a project holds whole paths
    if not os.path.isdir(s.workspace + ".kept"):
        shutil.copytree(s.workspace, s.workspace + ".kept", copy_function=shutil.copy2)
    else:
        shutil.rmtree(s.workspace)
        shutil.copytree(s.workspace + ".kept", s.workspace, copy_function=shutil.copy2)
    t = Server(tree, workspace=s.workspace)
    try:
        got = t.listed()
        want = [*WANT[:4], "the last one"]
        say("stored", f"labelled with the released version before the conversion's end: {first}", f"after it: {lost}", f"shots once more and one label: {then}", lists,
            f"opened with the version {name}:", "all there" if got == want else f"NOT THERE: {got}")
        bad += tree == after and got != want
        t.shots(c, labels=json.dumps({"5": "", "2": "colour bars"}))
        got = t.listed()
        say("stored", name, "then one label taken away and one given:", got)
        bad += tree == after and got != ["the test card", "colour bars", "a slow zoom", None, None]
    finally:
        t.end()
say("IN ORDER" if not bad else f"{bad} THINGS WRONG")
sys.exit(bad > 0)
