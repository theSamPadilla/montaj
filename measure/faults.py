"""usage: faults.py <mirror> : each planted mistake, one at a time, on a copy; which tests notice it."""
import os, re, subprocess, sys
M = sys.argv[1]; os.chdir(M)
S, B = "lib/shots.py", "lib/project_brief.py"
faults = [
 ("a list of another length is taken", S, "    return source if is_as_long(path, source) else path\n", "    return source\n"),
 ("lists of an earlier version are not read", S, "    own, shared = _read(path, any_version), None\n", "    own, shared = (_read(path, any_version) if not source_stem(path) else None), None\n"),
 ("the converted clip's own list always counts", S, "if own[0] > shared[0] else shared[1]", "if True else shared[1]"),
 ("the source's list always counts", S, "if own[0] > shared[0] else shared[1]", "if False else shared[1]"),
 ("written under the converted clip's own name", S, "    path = _source_of(path)\n    size, mtime", "    size, mtime"),
 ("labels are read before the scan", S, "    found = detect(scan_path or path, get_duration(path))\n", "    early = read_sidecar(path) or read_sidecar(path, any_version=True)\n    found = detect(scan_path or path, get_duration(path))\n"),
 ("every converted clip is probed", S, '    if stem and os.path.isfile(stem + ".shots.json"):', "    if stem:"),
 ("an old label replaces a newer one", S, '            if s.get("label"):\n                break\n', ""),
 ("the brief looks at the clip's own list only", B, 'shots_lib.sidecar_paths(s["src"])', '[shots_lib.sidecar_path(s["src"])]'),
 ("a source's list is ignored", S, "        shared = _read(source, any_version) if source != path else None\n", "        shared = None\n"),
]
def run():
    r = subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", "--no-header", "tests/test_shots.py", "tests/test_project_brief.py", "-k",
                        "converted or conversion or earlier or being_found or another_recording or costs_no_probe or keeps_the_labels or saved_by_number"], capture_output=True, text=True)
    return re.findall(r"^FAILED \S+::(\S+)", r.stdout, re.M), re.findall(r"^(?:=+ )?(\d+ .*?) in ", r.stdout, re.M)[-1:]
print("RESULT nothing planted:", run(), flush=True)
missed = 0
for name, f, a, b in [x for x in faults if len(sys.argv) < 3 or sys.argv[2] in x[0]]:
    text = open(f, encoding="utf-8").read()
    assert text.count(a) == 1, (name, text.count(a))
    bad = text.replace(a, b)
    if "before the scan" in name:
        bad = bad.replace("_carry_labels(read_sidecar(path) or read_sidecar(path, any_version=True), found)", "_carry_labels(early, found)")
    open(f, "w", encoding="utf-8").write(bad)
    failed, tail = run()
    open(f, "w", encoding="utf-8").write(text)
    missed += not failed
    print("RESULT", "noticed" if failed else "NOT NOTICED", "|", name, "|", [t[:70] for t in failed], tail, flush=True)
print("RESULT", len(faults) - missed, "of", len(faults), "noticed")
