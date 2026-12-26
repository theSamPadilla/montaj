"""Shots of a long source, labelled once (Sam, 2026-10-26): find where the picture changes, keep the shot list and the
agent's labels in a sidecar beside the file, and draw one sheet with a tile per shot.

- Detection (`detect`): ffmpeg's scene score on a small, 10 fps decode (cheap on a 4K 120 fps screen recording: 74 s
  in about 25 s), a cut where the score passes CUT_SCORE, then each cut placed at the file's own frames (`refine_cut`:
  a shot starts at its first frame's time and ends at its last frame's, never on the scan's 0.1 s grid, so an outPoint
  at a shot's end shows no frame of the next; run 5's flash), no shot shorter than MIN_SHOT_S, then the shortest shots
  merged into a neighbour until there are at most MAX_SHOTS (`cap_shots`). Each shot's `motion` is its mean scene
  score inside (the cut frames left out): a shot where something happens scores higher than a held one.
- The sidecar (`<stem>.shots.json` beside the file): {version, source, size, mtime, shots: [{n, start, end, motion,
  label?}]}. It belongs to that version of the file: a different size or mtime means it is detected again. Written
  atomically. Labels are kept when shots are detected again, on every shot whose span is still there (within
  KEEP_LABEL_S); `label` sets them by number and an empty string removes one.
- A clip in another color space is converted behind the project, and serve moves the clip onto the converted file when
  that is done, which can be minutes after it was labelled (lib/converted.py). It is the same recording with the same
  times, so both files have ONE list, beside the source. What is found or labelled on the converted clip is also kept
  under that clip's own name, where it still holds when the source is gone or was replaced.
- `project_shots`: every source and timeline video of a project whose file has a sidecar, by its id.
"""
import json
import os
import re
import tempfile

from lib.common import ff_input, ffmpeg_bin, ffmpeg_filter_path, get_duration, run
from lib.converted import is_as_long, original_of, source_stem

VERSION = 2          # 2: shot edges at the file's own frame times (1: on the 10 fps scan's grid); labels carry over
CUT_SCORE = 0.15
MIN_SHOT_S = 0.6
MAX_SHOTS = 36
SCAN_FPS = 10
SCAN_WIDTH = 256
KEEP_LABEL_S = 0.25
TILE_WIDTH = 320
LABEL_PX = 30
COLS = 6

_SCORE_RE = re.compile(r"pts_time:([0-9.]+)\s*\n\s*lavfi\.scene_score=([0-9.]+)")


class ShotsError(Exception):
    pass


def frame_scores(path, timeout=1800):
    """[(time, scene score)] over the whole file, on a SCAN_FPS, SCAN_WIDTH decode."""
    with tempfile.TemporaryDirectory() as work:
        out = os.path.join(work, "scores.txt")
        run([ffmpeg_bin(), "-nostdin", "-v", "error", "-i", ff_input(path), "-an",
             "-vf", f"fps={SCAN_FPS},scale={SCAN_WIDTH}:-2,select='gte(scene,0)',metadata=print:file={ffmpeg_filter_path(out)}",
             "-f", "null", "-"], timeout=timeout)
        with open(out, encoding="utf-8", errors="replace") as f:
            text = f.read()
    return [(float(a), float(b)) for a, b in _SCORE_RE.findall(text)]


def refine_cut(path, t):
    """(the old shot's last frame, the new shot's first frame), in seconds at the file's own frame times, for a cut the
    scan put at its sample `t` (the cut lies in the scan interval before it): the frame with the highest scene score in
    a short native-rate decode around it. None when that decode reads fewer than two frames."""
    a = max(0.0, t - 1.5 / SCAN_FPS)
    with tempfile.TemporaryDirectory() as work:
        out = os.path.join(work, "cut.txt")
        try:
            run([ffmpeg_bin(), "-nostdin", "-v", "error", "-ss", f"{a:.6f}", "-i", ff_input(path), "-t",
                 f"{t + 0.5 / SCAN_FPS - a:.6f}", "-an", "-vf",
                 f"scale={SCAN_WIDTH}:-2,select='gte(scene,0)',metadata=print:file={ffmpeg_filter_path(out)}", "-f", "null", "-"], timeout=120)
            with open(out, encoding="utf-8", errors="replace") as f:
                text = f.read()
        except Exception:
            return None
    frames = [(a + float(x), float(y)) for x, y in _SCORE_RE.findall(text)]
    if len(frames) < 2:
        return None
    k = max(range(1, len(frames)), key=lambda i: frames[i][1])
    return frames[k - 1][0], frames[k][0]


def cap_shots(shots, limit=MAX_SHOTS):
    """`shots` ({start, end, motion}) merged, the shortest into its shorter neighbour, until there are at most
    `limit`; numbered from 1. A merged shot's motion is the time-weighted mean of the two."""
    out = [dict(s) for s in shots]
    while len(out) > max(1, limit):
        i = min(range(len(out)), key=lambda k: out[k]["end"] - out[k]["start"])
        if i == 0:
            j = 1
        elif i == len(out) - 1:
            j = i - 1
        else:
            left, right = out[i - 1], out[i + 1]
            j = i - 1 if (left["end"] - left["start"]) <= (right["end"] - right["start"]) else i + 1
        a, b = sorted((i, j))
        da, db = out[a]["end"] - out[a]["start"], out[b]["end"] - out[b]["start"]
        motion = (out[a]["motion"] * da + out[b]["motion"] * db) / max(da + db, 1e-9)
        out[a:b + 1] = [{"start": out[a]["start"], "end": out[b]["end"], "motion": motion}]
    for n, s in enumerate(out, 1):
        s["n"] = n
    return out


def detect(path, duration=None):
    """The shots of the file at `path`: [{n, start, end, motion}] (seconds, 3 decimals; motion 3 decimals)."""
    duration = duration if duration is not None else get_duration(path)
    scores = frame_scores(path)
    cuts, prev = [], 0.0
    for t, s in scores:
        if s > CUT_SCORE and t - prev >= MIN_SHOT_S and duration - t >= MIN_SHOT_S:
            cuts.append(t)
            prev = t
    edges = [0.0] + cuts + [duration]
    exact = [refine_cut(path, t) or (t, t) for t in cuts]          # (old shot's last frame, new shot's first)
    starts = [0.0] + [first for _, first in exact]
    ends = [last for last, _ in exact] + [duration]
    raw = []
    for n, (a, b) in enumerate(zip(edges, edges[1:])):
        inner = [s for t, s in scores if a + 1.5 / SCAN_FPS < t < b - 0.5 / SCAN_FPS]
        raw.append({"start": starts[n], "end": ends[n], "motion": sum(inner) / len(inner) if inner else 0.0})
    return [{"n": s["n"], "start": round(s["start"], 3), "end": round(s["end"], 3), "motion": round(s["motion"], 3)}
            for s in cap_shots(raw)]


def sidecar_path(path):
    return os.path.splitext(path)[0] + ".shots.json"


def sidecar_paths(path):
    """The sidecars the shots of the file at `path` can come from (see `read_sidecar`), whether they are there or not."""
    stem = source_stem(path)
    return [sidecar_path(path)] + ([stem + ".shots.json"] if stem else [])


def _stamp(path):
    st = os.stat(path)
    return st.st_size, round(st.st_mtime, 3)


def _source_of(path):
    """The file whose list the one at `path` shares: the source of a converted clip. Any other file is its own, and so is
    a converted clip older than its source: that one was replaced since (serve and the export go by the same rule),
    unless this very source has a list older still: a camera's clock can run ahead."""
    source = original_of(path)
    try:
        made, known = os.path.getmtime(path), _read(source, True)
        shares = (made >= os.path.getmtime(source) or known and known[0] <= made) and is_as_long(path, source)
    except OSError:
        shares = False
    return source if shares else path


def _read(path, any_version):
    """(when it was written, its shots) of the sidecar beside `path`; None when there is none for this version of the
    file (and of this module's detection, unless `any_version`)."""
    try:
        with open(sidecar_path(path), encoding="utf-8") as f:
            doc, written = json.load(f), os.fstat(f.fileno()).st_mtime
        size, mtime = _stamp(path)
    except (OSError, ValueError):
        return None
    if not isinstance(doc, dict) or doc.get("size") != size or abs(float(doc.get("mtime", -1)) - mtime) > 0.01:
        return None
    if not any_version and doc.get("version") != VERSION:
        return None
    shots = doc.get("shots")
    return (written, shots) if isinstance(shots, list) else None


def read_sidecar(path, any_version=False):
    """The file's shots when their sidecar belongs to this version of it (and of this module's detection, unless
    `any_version`: an older detection's labels carry over), else None.

    A converted clip's shots are its source's. An earlier version gave it a list under its own name when it was looked at
    again: that one counts while it is the later of the two, and a shot with no label there has the source's."""
    own, shared = _read(path, any_version), None
    stem = source_stem(path)
    if stem and os.path.isfile(stem + ".shots.json"):       # most clips have no list, and then nothing is probed
        source = _source_of(path)
        shared = _read(source, any_version) if source != path else None
    if own and shared:
        return _carry_labels(shared[1], own[1]) if own[0] > shared[0] else shared[1]
    return (own or shared or (0, None))[1]


def write_sidecar(path, shots):
    for p in dict.fromkeys((path, _source_of(path))):       # a converted clip's source last: `read_sidecar` takes the later
        _write(p, shots)


def _write(path, shots):
    size, mtime = _stamp(path)
    doc = {"version": VERSION, "source": os.path.basename(path), "size": size, "mtime": mtime, "shots": shots}
    target = sidecar_path(path)
    fd, tmp = tempfile.mkstemp(prefix=".shots-", suffix=".json", dir=os.path.dirname(target) or ".")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(doc, f, indent=1, ensure_ascii=False)
        os.replace(tmp, target)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _carry_labels(old, new):
    """Each new shot without a label takes the one of an old shot with the same span (within KEEP_LABEL_S)."""
    for s in new:
        for o in old or []:
            if s.get("label"):
                break
            if o.get("label") and abs(o["start"] - s["start"]) <= KEEP_LABEL_S and abs(o["end"] - s["end"]) <= KEEP_LABEL_S:
                s["label"] = o["label"]
    return new


def shots_for(path, redetect=False, scan_path=None):
    """{"shots": [...]} for the file at `path`: from its sidecar, else detected (on `scan_path`, an editing proxy of
    the same timing, when given) and kept in the sidecar. `redetect` detects again, keeping the labels."""
    stored = read_sidecar(path)
    if stored is not None and not redetect:
        return {"shots": stored, "detected": False}
    found = detect(scan_path or path, get_duration(path))
    # Read after the scan, which takes a while: what was labelled meanwhile counts too. An older detection's labels of
    # this same file carry over; another file's never do.
    write_sidecar(path, _carry_labels(read_sidecar(path) or read_sidecar(path, any_version=True), found))
    return {"shots": found, "detected": True}


def label(path, labels):
    """Set labels by shot number ({"7": "mannequin pulled out"}; "" removes one) in the file's sidecar. Raises
    ShotsError for a file with no shots yet or a number with no shot."""
    shots = read_sidecar(path)
    if shots is None:
        raise ShotsError("this file has no shots yet: run shots without labels first")
    by_n = {s.get("n"): s for s in shots}
    for key, text in (labels or {}).items():
        try:
            n = int(key)
        except (TypeError, ValueError):
            raise ShotsError(f"label key {key!r} is not a shot number")
        if n not in by_n:
            raise ShotsError(f"no shot {n}: shots run 1 to {len(shots)}")
        text = " ".join(str(text if text is not None else "").split())[:120]
        if text:
            by_n[n]["label"] = text
        else:
            by_n[n].pop("label", None)
    write_sidecar(path, shots)
    return {"shots": shots}


def sheet(path, shots, out, scan_path=None):
    """One sheet of `path` (or `scan_path`, same timing): a tile per shot at its middle, labelled "n  start-end"."""
    from concurrent.futures import ThreadPoolExecutor
    from lib.sheet import look_sheet
    src = scan_path or path
    with tempfile.TemporaryDirectory() as work:
        paths = [os.path.join(work, f"s_{s['n']:03d}.png") for s in shots]

        def grab(i):
            s = shots[i]
            t = (s["start"] + s["end"]) / 2
            run([ffmpeg_bin(), "-nostdin", "-v", "error", "-y", "-ss", f"{t:.3f}", "-i", ff_input(src),
                 "-frames:v", "1", "-vf", f"scale={TILE_WIDTH * 2}:-2", paths[i]])

        with ThreadPoolExecutor(4) as pool:
            list(pool.map(grab, range(len(shots))))
        labels = [f"{s['n']}  {s['start']:.1f}-{s['end']:.1f}" for s in shots]
        look_sheet(paths, labels, out)
    return out


def project_shots(project):
    """{id: {"src", "shots"}} for every source and timeline video of `project` whose file has a sidecar (a source's id
    first; a timeline item's id when no source holds its file)."""
    out, seen = {}, set()
    entries = [s for s in (project.get("sources") or []) if isinstance(s, dict)]
    for t in project.get("tracks") or []:
        items = t.get("items") if isinstance(t, dict) else t
        entries += [it for it in (items or []) if isinstance(it, dict) and it.get("type") == "video"]
    for e in entries:
        src = e.get("src")
        if not isinstance(src, str) or not src or src in seen or not isinstance(e.get("id"), str):
            continue
        seen.add(src)
        shots = read_sidecar(src) if os.path.isfile(src) else None
        if shots:
            out[e["id"]] = {"src": src, "shots": shots}
    return out
