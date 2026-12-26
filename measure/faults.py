"""usage: faults.py <checkout>   Plants one mistake after another in this throwaway copy and says which tests notice it."""
import os, re, subprocess, sys

tree = os.path.abspath(sys.argv[1])
render = os.path.join(tree, "montaj_assets", "render")
FAULTS = [
    ("nothing planted", "puppeteer.js", "", "", "failed-start"),
    ("puppeteer's last try at the exit is left as it is", "puppeteer.js", "  chrome.kill = () => { try { kill.call(chrome) } catch { /* said above */ } }\n", "", "failed-start"),
    ("the process is let go of, its pipes are not", "puppeteer.js", "[chrome.nodeProcess, ...stdio]", "[chrome.nodeProcess]", "failed-start"),
    ("the pipes are let go of, the process is not", "puppeteer.js", "[chrome.nodeProcess, ...stdio]", "[...stdio]", "failed-start"),
    ("no limit for one that stays", "puppeteer.js", "late = setTimeout(no, END_LIMIT_MS,", "late = setTimeout(() => {}, END_LIMIT_MS,", "failed-start"),
    ("the browser left behind is not named", "puppeteer.js", "  console.error(`[montaj render] a browser that did not start", "  void (`[montaj render] a browser that did not start", "failed-start"),
    ("the folder left behind is not named", "puppeteer.js", ".catch((err) => console.error(", ".catch((err) => void (", "failed-start"),
    ("a video by its full name is not watched", "overlay-page.js", "  watch(Document.prototype, 'createElementNS', (_, [, name]) => !/(?:^|:)(?:video|audio)$/i.test(name))\n", "", "overlay-page"),
    ("a prefix is not thought of", "overlay-page.js", "/(?:^|:)(?:video|audio)$/i", "/^(?:video|audio)$/i", "overlay-page"),
    ("every element of an SVG picture counts", "overlay-page.js", "(_, [, name]) => !/(?:^|:)(?:video|audio)$/i.test(name))", "() => false)", "overlay-page"),
    ("nothing planted", "overlay-page.js", "", "", "overlay-page"),
    ("the listener stays after the page is open", "overlay-page.js", "  page.off('request', asked)\n", "", "overlay-page"),
]
if len(sys.argv) > 2:
    FAULTS = [x for x in FAULTS if x[4] in sys.argv[2:]]
missed = 0
for name, file, old, new, test in FAULTS:
    path = os.path.join(render, file)
    with open(path, encoding="utf-8", newline="") as f:
        kept = f.read()
    assert not old or kept.count(old) == 1, name
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(kept.replace(old, new) if old else kept)
    r = subprocess.run(["node", "--test", "--test-timeout=280000", "--test-reporter=tap", f"test/{test}.test.mjs"], cwd=render, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1200)
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(kept)
    bad = [m for m in re.findall(r"^ *not ok \d+ - (.*)", r.stdout, re.M)]
    n = {k: int(v) for k, v in re.findall(r"^# (pass|fail|cancelled) (\d+)", r.stdout, re.M)}
    missed += bool(bad) != bool(old)
    print("RESULT", ("noticed" if bad else "NOT NOTICED") if old else ("as it is" if not bad else "FAILS AS IT IS"), "|", name, "|", n, "|", " / ".join(b[:120] for b in bad[:4]), flush=True)
    for l in [l.strip() for l in r.stdout.splitlines() if re.search(r"^ *(error:|expected:|actual:|code:)|^ +\+|^ +-", l)][:10]:
        print("      ", l[:220], flush=True)
print("RESULT", missed, "not as they should be")
sys.exit(bool(missed))
