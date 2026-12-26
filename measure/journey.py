"""usage: journey.py <checkout before> <checkout after> <speech program as built> <the same program set to UTF-8>

A person, their own folder, the real server: a clip comes in, its words, a cut, an edit of the cut's plan, captions, a text placed on the video and
edited, the export, the files for another editor. Before and after, for a folder with a space, an accent and an apostrophe, and for a plain one.
Then: a film the version before finished, exported by both; and the text's font in the export beside the one in the window's preview."""
import glob, json, os, pathlib, re, shutil, socket, subprocess, sys, tempfile, time, urllib.error, urllib.parse, urllib.request
import numpy as np

WIN = os.name == "nt"
FF, FFPROBE = os.environ["MONTAJ_FFMPEG"], os.environ["MONTAJ_FFPROBE"]
ACCOUNT = pathlib.Path(os.environ["USERPROFILE" if WIN else "HOME"]).resolve()
MODELS = ACCOUNT / ".local" / "share" / "montaj" / "models" / "whisper"
KEEP = pathlib.Path(os.environ["KEEP"]); KEEP.mkdir(parents=True, exist_ok=True)
MODEL = {"model": "base.en", "language": "en"}
SHARED = "export const INK = '#ffe45c'\n"
TITLE = """import { INK } from './shared.jsx'

// Two faces, no motion.
export default function Title() {
  return (
    <div style={{ position: 'absolute', left: 90, top: 640, width: 900 }}>
      <h1 style={{ margin: 0, fontFamily: "'Anton', sans-serif", fontSize: 170, lineHeight: 1.1, color: INK }}>
        Big news today
      </h1>
      <p style={{ margin: 0, fontFamily: "'Pacifico', cursive", fontSize: 90, color: INK }}>out this week</p>
    </div>
  )
}
"""
MOVING = """export default function Moving() {
  const m = Motion.motion(frame, fps, duration)
  return <div style={{ position: 'absolute', left: 120, top: 300, fontFamily: 'Arial, sans-serif', fontSize: 80, color: 'white', ...m.style }}>Step one</div>
}
"""
bad = []


def say(*a):
    print("RESULT", " | ".join(x if isinstance(x, str) else json.dumps(x, ensure_ascii=False) for x in a), flush=True)


def why(a):
    a = a.get("detail", a) if isinstance(a, dict) else a
    t = str(a.get("message") or a.get("error") or a) if isinstance(a, dict) else str(a)
    return "FAILS: " + (t if len(t) < 330 else t[:130] + " [...] " + t[-190:]).replace("\n", " ")


class Engine:
    """The server as a desktop program starts it, for the person whose folder is `name`."""
    def __init__(self, tree, name, whisper):
        self.tree = os.path.abspath(tree)
        self.home = ACCOUNT.parent / name if WIN else ACCOUNT / "homes" / name
        self.ws, self.videos = self.home / "Montaj", self.home / "Videos"
        eng, tmp = self.home / "AppData" / "Local" / "Engine" / "home", self.home / "AppData" / "Local" / "Temp"
        at = eng / ".local" / "share" / "montaj" / "models" / "whisper"
        for d in (self.ws, self.videos, eng / "AppData" / "Roaming", tmp):
            d.mkdir(parents=True, exist_ok=True)
        shutil.rmtree(at, ignore_errors=True)
        at.mkdir(parents=True)
        for f in list(pathlib.Path(whisper).iterdir()) + list(MODELS.glob("*.bin")):
            shutil.copy2(f, at / f.name) if f.suffix != ".bin" else os.link(f, at / f.name)
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        env = dict(os.environ, HOME=str(eng), USERPROFILE=str(eng), TMPDIR=str(tmp), TEMP=str(tmp), TMP=str(tmp), MONTAJ_WORKSPACE_DIR=str(self.ws), MONTAJ_SERVE_PORT=str(self.port),
                   PYTHONPATH=self.tree, PUPPETEER_CACHE_DIR=str(ACCOUNT / ".cache" / "puppeteer"), APPDATA=str(eng / "AppData" / "Roaming"), LOCALAPPDATA=str(eng / "AppData" / "Local"))
        code = f"import sys; sys.path.insert(0, {self.tree!r})\nfrom serve.server import app\nimport uvicorn\nuvicorn.run(app, host='127.0.0.1', port={self.port}, log_level='warning')"
        self.log = open(KEEP / f"serve-{os.path.basename(tree)}-{len(name)}-{self.port}.log", "wb")
        self.p = subprocess.Popen([sys.executable, "-c", code], cwd=self.tree, env=env, stdout=self.log, stderr=self.log)
        for _ in range(400):
            try:
                self.call("GET", "/api/projects")
                return
            except OSError:
                time.sleep(0.25)
        raise SystemExit("the server did not start")

    def call(self, method, path, body=None, raw=None):
        data = raw if raw is not None else json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, method=method, headers={"Content-Type": "text/plain" if raw is not None else "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=1500) as r:
                b, st = r.read(), r.status
        except urllib.error.HTTPError as e:
            b, st = e.read(), e.code
        try:
            return st, json.loads(b)
        except ValueError:
            return st, b.decode("utf-8", "replace")

    def step(self, what, **body):
        return self.call("POST", f"/api/steps/{what}", body)

    def render(self, pid):
        st, a = self.call("POST", f"/api/projects/{pid}/render?async=1", {})
        while st < 400:
            time.sleep(1)
            st, a = self.call("GET", f"/api/projects/{pid}/render/status")
            if a.get("status") in ("done", "error", "idle"):
                return a
        return {"status": "refused", "error": a}

    def end(self):
        self.p.kill()
        self.p.wait()
        if WIN:
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(self.p.pid)], capture_output=True)


def picture(path, at, name=None):
    """One frame, 540x960, as an array; kept as a small file when named."""
    raw = subprocess.run([FF, "-v", "error", "-ss", str(at), "-i", str(path), "-map", "0:v:0", "-frames:v", "1", "-vf", "scale=540:960:flags=area,format=rgb24", "-f", "rawvideo", "pipe:1"],
                         capture_output=True, check=True).stdout
    a = np.frombuffer(raw, np.uint8).reshape(960, 540, 3).astype(int)
    if name:
        subprocess.run([FF, "-v", "error", "-y", "-ss", str(at), "-i", str(path), "-map", "0:v:0", "-frames:v", "1", "-vf", "scale=540:960:flags=area", str(KEEP / f"{'win' if WIN else 'linux'}-{name}.png")], check=True)
    return a


def ink(a):
    """Where the title's yellow is: the heading's box and the line's below it, in 1080x1920 pixels."""
    yellow = (a[..., 0] > 200) & (a[..., 1] > 170) & (a[..., 2] < 160)
    boxes = []
    for y0, y1 in ((320, 414), (414, 495)):
        ys, xs = np.nonzero(yellow[y0:y1])
        boxes.append([int(xs.min()) * 2, int(ys.min() + y0) * 2, int(xs.max()) * 2, int(ys.max() + y0) * 2] if len(xs) else None)
    return boxes


def made(e, name, clip):
    st, p = e.call("POST", "/api/run", {"prompt": "A short test video", "workflow": "blank", "name": name, "clips": [str(clip)], "projectPath": name.replace(" ", "-")})
    if st >= 300:
        return st, p, None, None
    src = p["sources"][0]["src"]
    folder = pathlib.Path(src).parent
    e.call("PUT", f"/api/projects/{p['id']}", {"id": p["id"], "tracks": [{"id": "trk-0", "items": [{"id": "a", "type": "video", "src": src, "start": 0, "end": 20, "inPoint": 0, "outPoint": 20}]}]})
    return st, p["id"], folder, src


def placed(e, pid):
    e.call("PUT", f"/api/projects/{pid}/overlays/shared", raw=SHARED.encode())
    e.call("PUT", f"/api/projects/{pid}/overlays/title", raw=TITLE.encode())
    return e.step("place", project=pid, at="0", until=5, overlay="overlays/title.jsx", id="title", detail=True)


def journey(side, tree, name, whisper, footage, footage2):
    say(f"== {side}, a person whose folder is called {name}")
    got = {}

    def tell(what, ok, more=""):
        got[what] = bool(ok)
        say(side, name, what, "works" if ok else "DOES NOT WORK", more)

    e = Engine(tree, name, whisper)
    try:
        clip, second = e.videos / "My talk (1).mp4", e.videos / "second one.mp4"
        shutil.copy2(footage, clip); shutil.copy2(footage2, second)
        st, pid, folder, src = made(e, f"Spring talk {side}", clip)
        tell("import: a project with a clip", st < 300, "" if st < 300 else why(pid))
        if st >= 300:
            return got
        st, a = e.call("POST", f"/api/projects/{pid}/sources", {"path": str(second)})
        job, a = a.get("job_id"), a if st >= 300 else {"status": "running"}
        while a.get("status") == "running":
            time.sleep(0.2)
            st, a = e.call("GET", f"/api/projects/{pid}/sources/status/{job}")
        tell("import: a clip added to it", a.get("status") == "done", "" if a.get("status") == "done" else why(a))
        st, a = e.step("cut", project=pid, **MODEL)
        plan = a.get("text", "") if st < 300 else ""
        words = re.sub(r"[^a-z ]", " ", plan.split("## Cut")[-1].lower()).split() if plan else []
        got["words"] = words
        tell("words: a cut's plan", st < 300 and len(words) > 40, f"{len(words)} words in it" if st < 300 else why(a))
        if plan:
            disk = (folder / "cut-plan.md").read_bytes()
            rows = [i for i, l in enumerate(plan.split("\n")) if re.match(r"[A-Z]+\d+ ", l)][:2]
            two = "\n".join(plan.split("\n")[rows[0]:rows[1] + 1])
            tell("an edit of the plan over more than one row", two.encode() in disk, "" if two.encode() in disk else "the file on disk has other line ends")
            st, a = e.step("cut", project=pid, plan=str(folder / "cut-plan.md"), **MODEL)
            tell("the cut from the plan", st < 300, "" if st < 300 else why(a))
        st, a = e.step("generate_captions", project_id=pid, **MODEL)
        tell("captions", st < 300, "" if st < 300 else why(a))
        st, a = placed(e, pid)
        fonts = a.get("fonts") if isinstance(a, dict) else a
        tell("a placed text finds its fonts", fonts and len(fonts) >= 2, {"fonts": fonts})
        two, disk = "        Big news today\n      </h1>", (folder / "overlays" / "title.jsx").read_bytes()
        tell("an edit of that text over more than one row", two.encode() in disk, f"{len(TITLE.encode())} bytes sent, {len(disk)} on disk")
        e.call("PUT", f"/api/projects/{pid}/overlays/moving", raw=MOVING.encode())
        e.step("place", project=pid, at="6", until=10, overlay="overlays/moving.jsx", id="moving")
        st, a = e.step("look", project=pid, detail=True)
        still = [str(i) for i in a.get("issues") or [] if "moving" in str(i) and "motion" in str(i)] if st < 300 else [why(a)]
        tell("look sees that a moving text moves", st < 300 and not still, still[0][:160] if still else "")
        a = e.render(pid)
        film = a.get("outputPath")
        tell("the export", a.get("status") == "done" and film and os.path.isfile(film), "" if a.get("status") == "done" else why((a.get("log") or [a])[-1]))
        if got["the export"]:
            got["ink"] = ink(picture(film, 1.0, f"{side}-{'plain' if name == 'Anna' else 'other'}-export"))
            say(side, name, "the text in the export, heading and line below", got["ink"])
        st, a = e.step("export_editor", project=pid, editor="premiere")
        tell("the files for another editor", st < 300, "" if st < 300 else why(a))
    finally:
        e.end()
    return got


before, after, plain, utf8 = sys.argv[1:5]
work = pathlib.Path(tempfile.mkdtemp(prefix="journey-", dir=os.environ.get("RUNNER_TEMP")))
talk = pathlib.Path(after).resolve() / "tests" / "fixtures" / "speech_text" / "speech.mp4"
footage, footage2 = work / "talk.mp4", work / "two.mp4"
subprocess.run([FF, "-v", "error", "-y", "-i", str(talk), "-f", "lavfi", "-i", "testsrc2=s=1080x1920:r=30:d=28.8", "-map", "1:v", "-map", "0:a", "-vf", "hue=s=0.25,eq=brightness=-0.3", "-c:v", "libx264", "-preset", "ultrafast",
                "-pix_fmt", "yuv420p", "-c:a", "copy", "-shortest", str(footage)], check=True)
subprocess.run([FF, "-v", "error", "-y", "-f", "lavfi", "-i", "smptebars=s=640x360:r=30:d=4", "-f", "lavfi", "-i", "sine=f=300:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(footage2)], check=True)

OTHER = "Zoë O'Neil"
R = {}
for side, tree, whisper in (("before", before, plain), ("after", after, utf8)):
    for name in (OTHER, "Anna"):
        R[side, name] = journey(side, tree, name, whisper, footage, footage2)
want = [k for k in R["after", "Anna"] if k not in ("words", "ink")]
for name in (OTHER, "Anna"):
    broken = [k for k in want if not R["after", name].get(k)]
    say("after", name, "all of it works" if not broken else f"STILL BROKEN: {broken}")
    bad += broken
if R["before", "Anna"].get("words"):
    same = R["before", "Anna"]["words"] == R["after", "Anna"].get("words") == R["after", OTHER].get("words")
    say("the same words from the program as built and set to UTF-8, in both folders:", same)
    bad += [] if same else ["other words"]

# A film the version before made, exported again by both, and then with its text placed again.
e = Engine(before, "Anna", plain)
shutil.copy2(footage, e.videos / "finished.mp4")
st, pid, folder, src = made(e, "Finished film", e.videos / "finished.mp4")
st, a = placed(e, pid)
say("finished film", "fonts the version before found when it placed the text", a.get("fonts"))
first = picture(e.render(pid)["outputPath"], 1.0, "finished-before")
e.end()
e = Engine(after, "Anna", utf8)
second = picture(e.render(pid)["outputPath"], 1.0, "finished-after")
d = np.abs(first - second)
say("finished film", "its next export with the new version", {"largest difference of a pixel": int(d.max()), "mean": round(float(d.mean()), 4), "text before": ink(first), "text now": ink(second)})
if d.mean() > 0.5:
    bad.append("a finished film looks different")
st, a = placed(e, pid)
say("finished film", "its text placed again", a.get("fonts"))
third = picture(e.render(pid)["outputPath"], 1.0, "placed-again")
say("finished film", "and exported", {"text now": ink(third)})

# The window's preview of the same project.
shot = KEEP / f"{'win' if WIN else 'linux'}-window.png"
r = subprocess.run(["node", str(pathlib.Path(__file__).with_name("window.mjs").resolve()), str(pathlib.Path(after).resolve()), str(e.port), pid, str(shot)], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
print(r.stdout[-3000:], r.stderr[-3000:], flush=True)
if shot.exists() and r.returncode == 0:
    p = picture(shot, 0, "preview")
    a, b = ink(third), ink(p)
    say("the window's preview", {"text in the export": a, "text in the preview": b, "fonts the preview drew": json.loads(r.stdout.strip().splitlines()[-1])})
    if not all(x and y and max(abs(i - j) for i, j in zip(x, y)) <= 24 for x, y in zip(a, b)):
        bad.append("the preview's text differs from the export's")
else:
    bad.append("no preview")
e.end()
say("not as they should be:", bad or "nothing")
sys.exit(1 if bad else 0)
