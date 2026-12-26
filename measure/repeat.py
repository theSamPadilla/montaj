"""usage: repeat.py <checkout before> <checkout after> <rounds> <at once> <pytest arguments>   The same tests again and again on both, in turns: how often does each stand still?"""
import concurrent.futures as cf, re, subprocess, sys

old, new, rounds, at_once, *args = sys.argv[1:]


def one(tree):
    try:
        r = subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", *args], cwd=tree, capture_output=True, text=True, timeout=90)
    except subprocess.TimeoutExpired as e:
        return tree, "stands still after " + ((e.stdout or b"").decode()[-60:].strip().splitlines() or ["nothing"])[-1]
    return tree, " ".join(re.findall(r"\d+ (?:passed|failed)", r.stdout)) or r.stdout[-200:]


with cf.ThreadPoolExecutor(int(at_once)) as pool:
    seen = {old: {}, new: {}}
    for tree, what in pool.map(one, [t for i in range(int(rounds)) for t in ((old, new) if i % 2 else (new, old))]):
        seen[tree][what] = seen[tree].get(what, 0) + 1
for tree in (old, new):
    print("RESULT", tree, "|", at_once, "at once |", seen[tree], flush=True)
