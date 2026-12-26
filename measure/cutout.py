"""usage: cutout.py <released checkout> <checkout now>     (MONTAJ_FFMPEG, MONTAJ_FFPROBE, KEEP)

A phone's HDR clip of a person is added to an SDR project and the background is taken out at once, before the clip's conversion has ended. Which file does the
step read, and what colours does the person have in the export? Beside it the same with the conversion waited for. Real server, real step, real model."""
import http.client, json, os, pathlib, shutil, socket, subprocess, sys, tempfile, time
import numpy as np

FF, FFPROBE = os.environ["MONTAJ_FFMPEG"], os.environ["MONTAJ_FFPROBE"]
KEEP = pathlib.Path(os.environ["KEEP"]); KEEP.mkdir(parents=True, exist_ok=True)
HOME = os.path.expanduser("~")
W, H = 1080, 1920


def say(*a):
    print("RESULT", " | ".join(x if isinstance(x, str) else json.dumps(x) for x in a), flush=True)


def ff(*a):
    subprocess.run([FF, "-nostdin", "-v", "error", "-y", *map(str, a)], check=True)


class Server:
    def __init__(self, tree):
        self.tree = os.path.abspath(tree)
        self.ws = tempfile.mkdtemp(prefix="ws-", dir=os.environ.get("RUNNER_TEMP"))
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0)); self.port = s.getsockname()[1]
        env = dict(os.environ, MONTAJ_WORKSPACE_DIR=self.ws, MONTAJ_HEADLESS="1", MONTAJ_SERVE_PORT=str(self.port), PYTHONPATH=self.tree)
        code = f"import sys; sys.path.insert(0, {self.tree!r})\nfrom serve.server import app\nimport uvicorn\nuvicorn.run(app, host='127.0.0.1', port={self.port}, log_level='warning')"
        self.p = subprocess.Popen([sys.executable, "-c", code], cwd=self.tree, env=env)
        for _ in range(400):
            try:
                self.ask("GET", "/api/projects"); return
            except OSError:
                time.sleep(0.25)
        raise SystemExit("the server did not start")

    def ask(self, method, url, body=None):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=1500)
        c.request(method, url, json.dumps(body) if body is not None else None, {"content-type": "application/json"})
        r = c.getresponse(); b = r.read()
        if r.status >= 300:
            raise AssertionError((url, r.status, b[:600]))
        return json.loads(b)

    def job(self, start, status):
        a = start
        while a.get("status") in ("running", None) and "job_id" in start:
            time.sleep(0.1); a = self.ask("GET", status.format(start["job_id"]))
        return a


def frame(path, at):
    raw = subprocess.run([FF, "-v", "error", "-ss", str(at), "-i", str(path), "-map", "0:v:0", "-frames:v", "1", "-vf", "scale=540:960:flags=area,format=rgb24", "-f", "rawvideo", "pipe:1"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(960, 540, 3).astype(int)


def keep(path, at, name):
    ff("-ss", at, "-i", path, "-map", "0:v:0", "-frames:v", "1", "-vf", "scale=405:720:flags=area", KEEP / f"{name}.png")


work = pathlib.Path(tempfile.mkdtemp(prefix="cut-", dir=os.environ.get("RUNNER_TEMP")))
person = pathlib.Path(sys.argv[2]).resolve() / "tests" / "fixtures" / "remove_bg" / "person.jpg"
# The picture as a phone would record it: its light put into HLG (203 nits for white), 10 bit HEVC, tagged. A slow zoom, 4 s; a long clip so that its conversion takes a while.
hlg = "format=yuv444p,scale=out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt2020:t=arib-std-b67:m=bt2020nc:r=tv:npl=203,format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv"
seconds = 12
ff("-loop", 1, "-framerate", 30, "-t", seconds, "-i", person, "-f", "lavfi", "-t", seconds, "-i", "sine=f=300", "-vf", f"scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},{hlg}", "-map", "0:v", "-map", "1:a",
   "-c:v", "libx265", "-preset", "ultrafast", "-crf", 16, "-x265-params", "log-level=error:keyint=30", "-tag:v", "hvc1", "-c:a", "aac", work / "phone.mov")
tag = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer,pix_fmt", "-of", "csv=p=0", str(work / "phone.mov")], capture_output=True, text=True).stdout.strip()
assert "arib-std-b67" in tag, tag
ff("-f", "lavfi", "-i", f"color=c=0x2a6f4e:s={W}x{H}:r=30:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", work / "wall.mp4")
films = {}
for side, tree in (("released", sys.argv[1]), ("now", sys.argv[2])):
    for wait in (False, True):
        s = Server(tree)
        try:
            p = s.ask("POST", "/api/run", {"prompt": "A test", "workflow": "blank", "name": "t", "clips": [str(work / "wall.mp4")], "projectPath": "t"})
            pid, wall = p["id"], p["sources"][0]["src"]
            t0 = time.time()
            added = s.job(s.ask("POST", f"/api/projects/{pid}/sources", {"path": str(work / "phone.mov")}), f"/api/projects/{pid}/sources/status/" + "{}")
            usable = time.time() - t0
            assert added.get("status") == "done", added
            src = added["result"]["src"]
            if wait:
                while "_normalized_" not in src and time.time() - t0 < 600:
                    time.sleep(0.5)
                    src = next(x["src"] for x in s.ask("GET", f"/api/projects/{pid}")["sources"] if x["id"] == added["result"]["id"])
            cut = s.ask("POST", "/api/steps/remove_bg", {"input": src})
            now = s.ask("GET", f"/api/projects/{pid}")
            cs = (now.get("settings") or {}).get("colorSpace")
            later = next(x["src"] for x in now["sources"] if x["id"] == added["result"]["id"])
            s.ask("PUT", f"/api/projects/{pid}", {"id": pid, "tracks": [{"id": "a", "items": [{"id": "w", "type": "video", "src": wall, "start": 0, "end": 2, "inPoint": 0, "outPoint": 2}]},
                  {"id": "b", "items": [{"id": "h", "type": "video", "src": later, "start": 0, "end": 2, "inPoint": 0, "outPoint": 2, "remove_bg": True, **{k: cut[k] for k in ("nobg_src", "nobg_preview_src")}}]}]})
            s.ask("POST", f"/api/projects/{pid}/render?async=1", {})
            while (a := s.ask("GET", f"/api/projects/{pid}/render/status"))["status"] not in ("done", "error", "idle"):
                time.sleep(1)
            assert a["status"] == "done", (a.get("log") or [a])[-3:]
            name = f"{side}-{'waited' if wait else 'at-once'}"
            films[name] = frame(a["outputPath"], 1.0); keep(a["outputPath"], 1.0, name); keep(cut["nobg_preview_src"], 1.0, name + "-window")
            say(side, "the conversion waited for" if wait else "at once", f"the clip is usable after {usable:.1f} s", f"project {cs}", "the step read", os.path.basename(src), "wrote", os.path.basename(cut["nobg_src"]))
        finally:
            s.p.kill(); s.p.wait()
wall = np.array([0x2a, 0x6f, 0x4e])
ref = films["now-waited"]
mask = np.abs(ref - wall).sum(axis=2) > 60       # where the person is, not the wall
for name, f in films.items():
    d = f[mask] - ref[mask]
    say(name, f"against the one that waited, on the person ({int(mask.sum())} pixels): mean difference {np.abs(d).mean():.1f} of 255, largest {int(np.abs(d).max())}", "mean colour", [round(float(x), 1) for x in f[mask].mean(axis=0)])
