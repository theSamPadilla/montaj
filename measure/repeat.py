"""usage: repeat.py <old checkout> <new checkout> <rounds> <busy programs> <test file> [--at-once]
One test file over and over, old and new in turns (or both at once), beside some busy programs. Prints which tests failed how often."""
import collections, os, re, subprocess, sys
old, new, rounds, busy, test, *more = sys.argv[1:]
beside = [subprocess.Popen([sys.executable, "-c", "while True: pass"]) for _ in range(int(busy))]
failed = {old: collections.Counter(), new: collections.Counter()}
shown = 0


def start(tree):
    return subprocess.Popen([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", "--tb=short", "--timeout=200", test], cwd=tree, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")


try:
    for i in range(int(rounds)):
        order = (old, new) if i % 2 else (new, old)
        if more:
            running = [(t, start(t)) for t in order]
            done = [(t, p.communicate()[0]) for t, p in running]
        else:
            done = [(t, start(t).communicate()[0]) for t in order]
        for tree, text in done:
            names = set(re.findall(r"^(?:FAILED|ERROR) (\S+)", text, re.M))
            failed[tree].update(names)
            if names and shown < 3:
                shown += 1
                print(f"--- {tree}, round {i}\n{text[-6000:]}", flush=True)
finally:
    for p in beside:
        p.kill()
for tree in (old, new):
    print("RESULT", test, "|", f"{rounds} rounds, {busy} busy programs{', both at once' if more else ''}", "|", tree, "|", dict(failed[tree]) or "none failed", "| load", round(os.getloadavg()[0], 1), flush=True)
