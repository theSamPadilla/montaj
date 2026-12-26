"""usage: each.py <old checkout> <new checkout> <file> [file ...]   Runs each test file by itself on both checkouts, three at a time, with a limit
of its own, so one that stands still hides nothing. Then runs the new versions of the changed test files against the old code: what fails there
is what the new tests see. Exit code 1 if a test fails, or a file doesn't end, on the new checkout only."""
import concurrent.futures as cf, filecmp, os, re, shutil, subprocess, sys

old, new, *files = sys.argv[1:]
LIMIT = 600


def one(job):
    tree, f = job
    if not os.path.exists(os.path.join(tree, f)):
        return tree, f, None, []
    log = f"{tree}.{f.replace('/', '.')}.log"
    with open(log, "wb") as out:
        p = subprocess.Popen([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", "-rfE", "--tb=short", "--timeout=200", "--timeout-method=thread", f], cwd=tree, stdout=out, stderr=out, stdin=subprocess.DEVNULL)
        try:
            p.wait(LIMIT)
        except subprocess.TimeoutExpired:
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(p.pid)] if os.name == "nt" else ["kill", "-9", str(p.pid)], capture_output=True)
    text = open(log, encoding="utf-8", errors="replace").read()
    bad = sorted({m[1] for m in re.finditer(r"^(?:FAILED|ERROR) (\S+)", text, re.M)})
    counts = [x for x in text.splitlines() if re.search(r"\d+ (passed|failed|skipped|error).* in [\d.]+s", x)]
    if not counts:
        bad.append(f"{f} (stands still)")
    return tree, f, counts[-1].strip("= ") if counts else "stands still", bad


def total(rows):
    n = {}
    for _, _, counts, _ in rows:
        for k, what in re.findall(r"(\d+) (passed|failed|skipped|errors?)", counts or ""):
            n[what] = n.get(what, 0) + int(k)
    return ", ".join(f"{v} {k}" for k, v in sorted(n.items()))


with cf.ThreadPoolExecutor(int(os.environ.get('AT_ONCE', 3))) as pool:
    rows = list(pool.map(one, [(t, f) for f in files for t in (old, new)]))
a, b = [r for r in rows if r[0] == old], [r for r in rows if r[0] == new]
print("RESULT old:", total(a))
print("RESULT new:", total(b))
bad_old = {t for r in a for t in r[3]}
fresh = [t for r in b for t in r[3] if t not in bad_old]
for t in sorted(bad_old):
    print("RESULT fails on the old one", "too:" if any(t in r[3] for r in b) else "only:", t)
for t in fresh:
    print("RESULT ONLY THE NEW ONE FAILS:", t)
    f = t.split("::")[0].split(" ")[0]
    print(open(f"{new}.{f.replace('/', '.')}.log", encoding="utf-8", errors="replace").read()[-9000:])

changed = [f for f in files if os.path.exists(os.path.join(old, f)) and os.path.exists(os.path.join(new, f)) and not filecmp.cmp(os.path.join(old, f), os.path.join(new, f), shallow=False)]
if changed:
    shutil.copytree(old, "both", symlinks=True, ignore=shutil.ignore_patterns(".git", "node_modules"))
    for f in changed:
        shutil.copy(os.path.join(new, f), os.path.join("both", f))
    with cf.ThreadPoolExecutor(int(os.environ.get('AT_ONCE', 3))) as pool:
        for _, f, counts, bad in pool.map(one, [("both", f) for f in changed]):
            print(f"RESULT new tests on the old code, {f}: {counts}")
            for t in bad:
                if t not in bad_old:
                    print("RESULT   seen:", t)
sys.exit(1 if fresh else 0)
