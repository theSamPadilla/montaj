"""usage: whole.py <checkout> [<checkout> ...]     The whole-export test of each checkout's own files, the newest checkout's test put into all of them."""
import os, shutil, subprocess, sys
trees = [os.path.abspath(t) for t in sys.argv[1:]]
name = os.path.join("montaj_assets", "render", "test", "any-folder.integration.test.mjs")
bad = 0
for t in trees:
    if t != trees[-1]:
        shutil.copy(os.path.join(trees[-1], name), os.path.join(t, name))
    r = subprocess.run(["node", "--test", "--test-timeout=280000", "--test-reporter=tap", os.path.join("test", os.path.basename(name))], cwd=os.path.join(t, "montaj_assets", "render"),
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    print("RESULT", sys.platform, os.path.basename(t), "passes" if r.returncode == 0 else "fails", flush=True)
    if r.returncode:
        print("\n".join(l for l in r.stdout.splitlines() if l.strip())[:5000], flush=True)
    bad += (r.returncode != 0) == (t == trees[-1])
sys.exit(bool(bad))
