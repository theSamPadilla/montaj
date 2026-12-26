"""usage: bench.py <before> <after> <part>...
  chunk=<scale>:<rounds>:<style>,...   300 caption frames as one chunk; every run is a program of its own
  slow=<scale>:<rounds>:<style>,...    the same on one processor (Linux)
  export=<rounds>                      a 20 s export with captions, start to finish
  slowexport=<rounds>                  the same on one processor (Linux)
  two                                  two exports at once
  long=<seconds>                       one export with a long caption track
  grow=<scale>:<style>,...:<frames>,...  a short and a long chunk through both, and what they hold in memory
The unchanged checkout against the changed one, in the order A B B A. Lines that start with RESULT are the ones to read.
Everything is made up: a test pattern, a tone, filler words."""
import json, os, platform, re, shutil, statistics, subprocess, sys, tempfile, time

import acct

HERE = os.path.dirname(os.path.abspath(__file__))
TREES = dict(zip(("before", "after"), (os.path.abspath(x) for x in sys.argv[1:3])))
WORK = os.path.join(os.path.realpath(os.environ.get("RUNNER_TEMP") or tempfile.gettempdir()), "work")
FF = os.environ["MONTAJ_FFMPEG"]
TEXT = ("the small garden behind the old station opens at seven and the first people to arrive are always the ones with the "
        "longest list of things to carry home before the rain starts again").split()


def say(*a):
    print(*a, flush=True)


def fresh():
    os.makedirs(f"{WORK}/tmp", exist_ok=True)
    return tempfile.mkdtemp(dir=f"{WORK}/tmp")


def env(tmp):
    return {**os.environ, "TMPDIR": tmp, "TEMP": tmp, "TMP": tmp, "RUNNER_TEMP": tmp}


def load():
    return "%.1f" % os.getloadavg()[0] if hasattr(os, "getloadavg") else "?"


def order(r):
    return ("before", "after") if r % 2 == 0 else ("after", "before")


def show(rows, key, d=2):
    a = [x[key] for x in rows]
    return f"{statistics.median(a):.{d}f} ({min(a):.{d}f} to {max(a):.{d}f})"


def packets(path):
    r = subprocess.run([FF, "-v", "error", "-i", path, "-map", "0", "-c", "copy", "-f", "framemd5", "-"], capture_output=True, text=True, check=True)
    return [x for x in r.stdout.splitlines() if not x.startswith("#software")]


def measure(cmd, tmp, wrap=(), timeout=2400):
    x = acct.run(cmd, env(tmp), timeout=timeout, wrap=wrap)
    if x["rc"] != 0:
        say("FAILED", cmd[1:4], "exit", x["rc"], "\n", x["out"][-1500:], "\n", x["err"][-3000:])
        raise SystemExit(1)
    return x


def ways(log):
    return dict(many=len(re.findall(r": \d+ frames? to a picture\n", log)), one=len(re.findall(r": one frame to a picture", log)))


def compare(a, b):
    return f"{len(a)} lines and {len(b)}, {sum(x != y for x, y in zip(a, b)) + abs(len(a) - len(b))} differ"


def chunk(spec, wrap=(), tag=""):
    scale, rounds, styles = spec.split(":")
    for style in styles.split(","):
        got, files, way = {"before": [], "after": []}, {}, {}
        for r in range(int(rounds)):
            for tree in order(r):
                d = fresh()
                x = measure(["node", f"{HERE}/chunk.mjs", TREES[tree], scale, style, "300", f"{d}/keep.mkv"], d, wrap)
                got[tree].append({**x, **json.loads(re.search(r"^COST (.*)$", x["out"], re.M)[1])})
                files.setdefault(tree, packets(f"{d}/keep.mkv"))
                way[tree] = ways(x["err"])
                shutil.rmtree(d, ignore_errors=True)
        for tree in TREES:
            g = got[tree]
            say(f"RESULT chunk{tag} {scale}x {style} | {tree} | processor s {show(g, 'chunk_cpu')} | browser {show(g, 'browser')} | node {show(g, 'node')} | ffmpeg {show(g, 'ffmpeg')}"
                f" | clock s {show(g, 'clock')} | messages a frame {show(g, 'calls', 1)} | MB {show(g, 'mb', 1)}"
                f" | whole program: processor s {show(g, 'cpu')}, clock s {show(g, 'wall')}, memory MB {show(g, 'mem', 0)} | {way[tree]} | load {load()}")
        say(f"RESULT chunk{tag} {scale}x {style} | file: {compare(files['before'], files['after'])}")


def grow(spec):
    scale, styles, counts = spec.split(":")
    for style in styles.split(","):
        for frames in counts.split(","):
            files = {}
            for tree in ("after", "before"):
                d = fresh()
                x = measure(["node", f"{HERE}/chunk.mjs", TREES[tree], scale, style, frames, f"{d}/keep.mkv"], d)
                c = json.loads(re.search(r"^COST (.*)$", x["out"], re.M)[1])
                files[tree] = packets(f"{d}/keep.mkv")
                say(f"RESULT grow {scale}x {style} | {frames} frames | {tree} | processor s {c['chunk_cpu']:.2f} | browser {c['browser']:.2f} | clock s {c['clock']:.2f}"
                    f" | whole program: memory MB {x['mem']:.0f} | {ways(x['err'])}")
                shutil.rmtree(d, ignore_errors=True)
            say(f"RESULT grow {scale}x {style} | {frames} frames | file: {compare(files['before'], files['after'])}")


def track(seconds, per=4):
    segs, t, i = [], 0.2, 0
    while t < seconds - 0.3:
        words, start = [], t
        while len(words) < per and t < seconds - 0.2:
            w = TEXT[i % len(TEXT)]
            e = t + 0.16 + 0.035 * len(w)
            words.append(dict(word=w, start=round(t, 3), end=round(e, 3)))
            t, i = e, i + 1
        segs.append(dict(id=f"c{len(segs)}", start=round(start, 3), end=round(t, 3), text=" ".join(w["word"] for w in words), words=words))
        if len(segs) % 3 == 0:
            t += 0.35
    return segs


def project(seconds, style):
    folder = f"{WORK}/project-{seconds}-{style}"
    path = f"{folder}/project.json"
    if os.path.exists(path):
        return path
    os.makedirs(folder)
    clip = f"{folder}/clip.mp4"
    subprocess.run([FF, "-v", "error", "-f", "lavfi", "-i", f"testsrc2=size=1080x1920:rate=30:duration={seconds}", "-f", "lavfi", "-i", f"sine=frequency=300:duration={seconds}",
                    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "24", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip], check=True)
    with open(path, "w") as f:
        json.dump(dict(version="0.2", id="made-up", status="final", projectType="editing", settings=dict(resolution=[1080, 1920], fps=30, colorSpace="sdr_bt709"),
                       tracks=[[dict(id="clip", type="video", src=clip, start=0, end=seconds, inPoint=0, outPoint=seconds)]],
                       captions=dict(style=style, segments=track(seconds)), audio={}), f)
    return path


def render(tree, path, out):
    return ["node", f"{TREES[tree]}/montaj_assets/render/render.js", path, "--out", out]


def one_export(tree, path, wrap=()):
    d = fresh()
    x = measure(render(tree, path, f"{d}/out.mp4"), d, wrap)
    x["file"], x["ways"] = packets(f"{d}/out.mp4"), ways(x["err"])
    shutil.rmtree(d, ignore_errors=True)
    return x


def export(rounds, wrap=(), tag="", seconds=20):
    path = project(seconds, "word-by-word")
    got = {"before": [], "after": []}
    for r in range(int(rounds)):
        for tree in order(r):
            got[tree].append(one_export(tree, path, wrap))
    for tree in TREES:
        g = got[tree]
        say(f"RESULT export{tag} {seconds} s | {tree} | processor s {show(g, 'cpu')} | clock s {show(g, 'wall')} | memory MB {show(g, 'mem', 0)} | {g[0]['ways']} | {g[0]['procs']} | load {load()}")
    say(f"RESULT export{tag} {seconds} s | file: {compare(got['before'][0]['file'], got['after'][0]['file'])} | the old one twice: {compare(got['before'][0]['file'], got['before'][-1]['file'])}")
    return got


def two():
    path = project(20, "word-by-word")
    single = one_export("before", path)
    for tree in ("before", "after", "after", "before"):
        ds = [fresh(), fresh()]
        copies = []
        for d in ds:   # an export writes next to its project: each gets a folder of its own
            shutil.copy(path, f"{d}/project.json")
            copies.append(f"{d}/project.json")
        t = time.monotonic()
        runs = [acct.Started(render(tree, p, f"{d}/out.mp4"), env(d), stderr=subprocess.STDOUT) for p, d in zip(copies, ds)]
        logs = [None, None]
        import threading
        def wait(i):
            logs[i] = runs[i].p.communicate(timeout=1500)[0]
        ths = [threading.Thread(target=wait, args=(i,)) for i in (0, 1)]
        [x.start() for x in ths]
        [x.join() for x in ths]
        clock = time.monotonic() - t
        ends = [r.finish() for r in runs]
        codes = [r.p.returncode for r in runs]
        if codes != [0, 0]:
            say("FAILED", codes, logs[0][-1500:], logs[1][-1500:])
            raise SystemExit(1)
        same = [compare(single["file"], packets(f"{d}/out.mp4")) for d in ds]
        say(f"RESULT two exports at once | {tree} | processor s {sum(e['cpu'] for e in ends):.2f} | clock s {clock:.2f} | memory MB {sum(e['mem'] for e in ends):.0f} | {[ways(x) for x in logs]} | against one alone: {same}")
        [shutil.rmtree(d, ignore_errors=True) for d in ds]


say("machine", platform.platform(), "| processors", os.cpu_count(), "| load", load())
for part in sys.argv[3:]:
    name, _, spec = part.partition("=")
    say(f"---- {part}")
    if name == "chunk":
        chunk(spec)
    elif name == "slow":
        chunk(spec, ("taskset", "-c", "0"), " on one processor")
    elif name == "export":
        export(spec)
    elif name == "slowexport":
        export(spec, ("taskset", "-c", "0"), " on one processor")
    elif name == "two":
        two()
    elif name == "long":
        export(1, seconds=int(spec))
    elif name == "grow":
        grow(spec)
say("load", load())
