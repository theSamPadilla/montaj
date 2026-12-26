"""usage: node.py <old checkout> <new checkout> <render test file> ...   Each file by itself on both, then the new versions of the changed files on the old code."""
import filecmp, os, re, shutil, subprocess, sys

old, new, *files = sys.argv[1:]


def one(tree, f, label):
    render = os.path.join(tree, "montaj_assets", "render")
    if not os.path.exists(os.path.join(render, "test", f)):
        print("RESULT", label, f, "| not there", flush=True)
        return set()
    r = subprocess.run(["node", "--test", "--test-timeout=280000", "--test-reporter=tap", "test/" + f], cwd=render, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
    n = {k: int(v) for k, v in re.findall(r"^# (pass|fail|skipped|cancelled) (\d+)", r.stdout, re.M)}
    print("RESULT", label, f, "|", n, flush=True)
    # A file that fails as a whole is named by its path, which is another in the other checkout.
    bad = {"the file as a whole" if m.rstrip().endswith(".mjs") else re.sub(r"\s+# .*", "", m) for m in re.findall(r"^ *not ok \d+ - (.*)", r.stdout, re.M)}
    for b in sorted(bad):
        print("RESULT   fails:", b[:200], flush=True)
    if bad and label != "new tests on the old code":
        seen = [l.strip() for l in r.stdout.splitlines() if re.search(r"error:|Error|ERR_|unavailable|expected:|actual:", l)]
        print("\n".join("      " + l[:500] for l in seen[:30]), flush=True)
    return bad


worse = 0
for f in files:
    a, b = one(old, f, "old"), one(new, f, "new")
    if b - a:
        worse = 1
        print("RESULT ONLY THE NEW ONE FAILS:", f, sorted(b - a), flush=True)
at = lambda t, f: os.path.join(t, "montaj_assets", "render", "test", f)
changed = [f for f in files if not os.path.exists(at(old, f)) or not filecmp.cmp(at(old, f), at(new, f), shallow=False)]
kept = {f: open(at(old, f), "rb").read() if os.path.exists(at(old, f)) else None for f in changed}
for f in changed:
    shutil.copy(at(new, f), at(old, f))
    one(old, f, "new tests on the old code")
    if kept[f] is None:
        os.remove(at(old, f))
    else:
        open(at(old, f), "wb").write(kept[f])
sys.exit(worse)
