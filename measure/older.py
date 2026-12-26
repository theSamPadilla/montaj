"""usage: older.py <before> <after> [part of a name ...]   Every older test file that names a function or a module the change touches (and those around captions, $AROUND), without
the change and with it. Prints the counts, what fails on both, and what fails only with the change: such a file runs three more times alone, on both."""
import glob, os, re, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor

NAMES = r"renderChunk|renderPageChunk|renderChunkOnce|chunkEncodeArgs|captureChunkFrames|frameSink|noteBlurFallback|filterList|hasZscale|hasLut3d|encode-segment|renderer\.js"
before, after = (os.path.abspath(p) for p in sys.argv[1:3])
R = os.path.join("montaj_assets", "render")
os.environ["PATH"] = os.path.dirname(os.environ["MONTAJ_FFMPEG"]) + os.pathsep + os.environ["PATH"]


def files():
    named = subprocess.run(["git", "-C", before, "grep", "-lE", NAMES, "HEAD", "--", "tests", "montaj_assets/render/test"], capture_output=True, text=True).stdout.split()
    named = {n.removeprefix("HEAD:") for n in named}
    around = {"montaj_assets/render/test/" + os.path.basename(p) for g in os.environ["AROUND"].split() for p in glob.glob(os.path.join(before, R, *g.split("/")))}
    return sorted(f for f in named | around if (f.endswith(".test.mjs") or re.search(r"(^|/)test_\w+\.py$", f)) and (not sys.argv[3:] or any(part in f for part in sys.argv[3:])))


def run(tree, f):
    """The names of the tests that fail, how many there are and are skipped, and the output."""
    if f.endswith(".py"):
        cmd, cwd = [sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", "-rfE", "--tb=short", f], tree
    else:
        cmd, cwd = ["node", "--test", "--test-reporter=tap", "test/" + os.path.basename(f)], os.path.join(tree, R)
    try:
        r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
        out = r.stdout + r.stderr
    except subprocess.TimeoutExpired as e:
        return {"took over 15 minutes"}, 0, 0, str(e.stdout or "")[-3000:]
    if f.endswith(".py"):
        bad = {m[2] for m in re.finditer(r"^(FAILED|ERROR) (\S+)", out, re.M)}
        count = lambda what: sum(int(n) for n in re.findall(r"(\d+) " + what, (re.findall(r"^.*\d+ (?:passed|failed|skipped|error).* in [\d.]+s.*$", out, re.M) or [""])[-1]))
        n, skipped = count("(?:passed|failed|error)"), count("skipped")
    else:
        bad = {m[1].strip() for m in re.finditer(r"^ *not ok \d+ - (.*)$", out, re.M) if not m[1].strip().endswith(".mjs")}
        number = lambda what: int((re.findall(rf"^# {what} (\d+)", out, re.M) or ["0"])[-1])
        n, skipped = number("tests"), number("skipped")
        if number("fail") and not bad:
            bad = {"the file itself"}
    if not n:
        bad = bad or {"no test ran"}
    return bad, n, skipped, out


def both(job):
    k, f = job
    order = [("before", before), ("after", after)][:: 1 if k % 2 else -1]
    return f, {name: run(tree, f) for name, tree in order}


started, todo = time.time(), files()
print(f"RESULT older | {sys.platform} | {len(todo)} files, {sum(f.endswith('.py') for f in todo)} of them Python")
with ThreadPoolExecutor(2) as pool:
    seen = dict(pool.map(both, enumerate(todo)))
for name in ("before", "after"):
    print(f"RESULT older | {name} | {sum(r[name][1] for r in seen.values())} tests, {sum(len(r[name][0]) for r in seen.values())} fail, {sum(r[name][2] for r in seen.values())} skipped")
same = [(f, t) for f, r in seen.items() for t in sorted(r["before"][0] & r["after"][0])]
print(f"RESULT older | {len(same)} fail without the change and with it, in {len({f for f, _ in same})} files")
for f, t in same:
    print(f"RESULT older | both | {os.path.basename(f)} | {t[:160]}")
for f in {f for f, _ in same}:
    print(f"why, {f}:", " / ".join(dict.fromkeys(re.findall(r"^\s*(?:error: |E   )(.*)$", seen[f]["before"][3], re.M)))[:400])
new = 0
for f, r in seen.items():
    fresh, gone = r["after"][0] - r["before"][0], r["before"][0] - r["after"][0]
    if not fresh and not gone and r["before"][1:3] == r["after"][1:3]:
        continue
    print(f"RESULT older | not the same | {f} | only with the change: {sorted(fresh)} | only without: {sorted(gone)} | tests {r['before'][1]} and {r['after'][1]}")
    if not fresh:
        continue
    print(r["after"][3][-12000:])
    again = {name: [sorted(run(tree, f)[0]) for _ in range(3)] for name, tree in (("before", before), ("after", after))}
    print(f"RESULT older | again, three times alone | {f} | with the change: {again['after']} | without: {again['before']}")
    new += any(set(a) - {t for b in again["before"] for t in b} for a in again["after"])
print(f"RESULT older | files that fail only with the change, alone too: {new} | {(time.time() - started) / 60:.0f} minutes")
sys.exit(1 if new else 0)
