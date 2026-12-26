"""usage: faults.py <checkout> [<test file> ...]   Plants one mistake after another in this throwaway copy and says which tests notice it."""
import os, re, subprocess, sys

tree = os.path.abspath(sys.argv[1])
WIN = os.name == "nt"
R = "montaj_assets/render/"
# (what, file, old, new, test file, only seen on Windows)
FAULTS = [
    ("nothing planted", R + "compose.js", "", "", "any-folder.integration", False),
    ("the film's pieces are listed as they are", R + "compose.js", "concatEntry(resolve(s.path))", "`file '${resolve(s.path)}'`", "any-folder.integration", False),
    ("the overlay's pieces are listed as they are", R + "renderer.js", "chunkPaths.map(concatEntry)", "chunkPaths.map(p => `file '${p}'`)", "any-folder.integration", False),
    ("only the first apostrophe is thought of", R + "ffmpeg-filter-path.js", """`file '${p.replace(/'/g, "'\\\\''")}'`""", """`file '${p.replace(/'/, "'\\\\''")}'`""", "any-folder.integration", False),
    ("nothing planted", R + "ffmpeg-filter-path.js", "", "", "ffmpeg-filter-path", False),
    ("only the first apostrophe is thought of", R + "ffmpeg-filter-path.js", """`file '${p.replace(/'/g, "'\\\\''")}'`""", """`file '${p.replace(/'/, "'\\\\''")}'`""", "ffmpeg-filter-path", False),
    ("nothing planted", R + "mix-loudness.js", "", "", "mix-loudness", False),
    ("the sounds are listed as they are", R + "mix-loudness.js", "concatEntry(resolve(w))", "`file '${resolve(w)}'`", "mix-loudness", False),
    ("nothing planted", "lib/look_check.py", "", "", "tests/steps/test_look.py", False),
    ("the overlay's path keeps its own spelling", "lib/look_check.py", "write_places.within(os.path.normcase(real), root)", "write_places.within(real, root)", "tests/steps/test_look.py", False),
    ("a file outside the project is read too", "lib/look_check.py", " or not write_places.within(os.path.normcase(real), root)", "", "tests/steps/test_look.py", False),
    ("nothing planted", "serve/routes/projects.py", "", "", "tests/test_server_project_overlays.py", False),
    ("an overlay is written as text", "serve/routes/projects.py", "target.write_bytes(body_bytes)", "target.write_text(body_bytes.decode('utf-8'), encoding='utf-8')", "tests/test_server_project_overlays.py", True),
    ("an overlay's line ends are made the same", "serve/routes/projects.py", "target.write_bytes(body_bytes)", "target.write_bytes(body_bytes.replace(b'\\r\\n', b'\\n'))", "tests/test_server_project_overlays.py", False),
    ("nothing planted", "steps/speech/speech_text.py", "", "", "tests/steps/test_speech_text.py", False),
    ("the speech text gets this system's line ends", "steps/speech/speech_text.py", ', newline="\\n"', "", "tests/steps/test_speech_text.py", True),
    ("nothing planted", "steps/edit/cut.py", "", "", "tests/steps/test_cut.py", False),
    ("the plan gets this system's line ends", "steps/edit/cut.py", ', newline="\\n"', "", "tests/steps/test_cut.py", True),
    ("an applied cut's speech text gets this system's line ends", "lib/speech_apply.py", ', newline="\\n"', "", "tests/steps/test_cut.py", True),
    ("nothing planted", "lib/shots.py", "", "", "tests/test_shots.py", False),
    ("a converted clip's list is kept for its source alone", "lib/shots.py", "dict.fromkeys((path, _source_of(path)))", "(_source_of(path),)", "tests/test_shots.py", False),
    ("a converted clip's list is kept for itself alone", "lib/shots.py", "dict.fromkeys((path, _source_of(path)))", "(path,)", "tests/test_shots.py", False),
    ("the age of the source is no matter", "lib/shots.py", "os.path.getmtime(path) >= os.path.getmtime(source) and ", "", "tests/test_shots.py", False),
    ("the length of the source is no matter", "lib/shots.py", " and is_as_long(path, source)", "", "tests/test_shots.py", False),
    ("an older detection's labels are dropped", "lib/shots.py", " or read_sidecar(path, any_version=True)", "", "tests/test_shots.py", False),
]
if sys.argv[2:]:
    FAULTS = [f for f in FAULTS if f[4] in sys.argv[2:]]
wrong = 0
for name, file, old, new, test, windows in FAULTS:
    path = os.path.join(tree, *file.split("/"))
    with open(path, encoding="utf-8", newline="") as f:
        kept = f.read()
    assert not old or kept.count(old) == 1, (name, kept.count(old))
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(kept.replace(old, new) if old else kept)
    try:
        if test.startswith("tests/"):
            r = subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", "-rfE", "--tb=line", "--timeout=280", test], cwd=tree, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1500)
            bad = sorted({m[1].split("::")[-1] for m in re.finditer(r"^(?:FAILED|ERROR) (\S+)", r.stdout, re.M)})
            n = (re.findall(r"\d+ (?:passed|failed|errors?)", r.stdout) or [r.stdout[-300:] + r.stderr[-300:]])
        else:
            r = subprocess.run(["node", "--test", "--test-timeout=280000", "--test-reporter=tap", f"test/{test}.test.mjs"], cwd=os.path.join(tree, *R.split("/")), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1500)
            bad = re.findall(r"^ *not ok \d+ - (.*)", r.stdout, re.M)
            n = {k: int(v) for k, v in re.findall(r"^# (pass|fail|cancelled) (\d+)", r.stdout, re.M)}
    finally:
        with open(path, "w", encoding="utf-8", newline="") as f:
            f.write(kept)
    known = set() if old else set(bad)
    if not old:
        base = set(bad)
    seen = [b for b in bad if b not in base]
    expect = bool(old) and (WIN or not windows)
    wrong += bool(seen) != expect
    print("RESULT", ("as it is" if not bad else f"as it is, {len(bad)} fail") if not old else "noticed" if seen else "NOT NOTICED" if expect else "not to be seen on this system", "|", name, "|", file.split("/")[-1], "|", n, "|", " / ".join(b[:110] for b in (seen if old else bad)[:4]), flush=True)
print("RESULT", wrong, "not as they should be")
sys.exit(bool(wrong))
