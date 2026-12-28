"""Shots: label a long source once (Sam, 2026-10-26). `shots` finds a source's shots from where the picture changes,
keeps them in a sidecar beside the file (`<stem>.shots.json`, stamped with the file's size and mtime) with the labels
the agent gives, and answers ONE sheet with a tile per shot. Kung fu pl89i/j: both arms picked the wrong moments of a
74 s screen recording from sparse sheets. Synthetic clips here: solid colour shots, one with a moving box."""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from lib import shots as sh  # noqa: E402
from lib.common import ffmpeg_bin, ffprobe_bin  # noqa: E402
from lib.normalize import normalized_output_path  # noqa: E402


def make_clip(path, parts=(("white", 2.0, False), ("0x707070", 3.0, True), ("0x181818", 2.0, False))):
    """Shots of solid colour, each `seconds` long; a moving dark box in the ones marked True."""
    inputs, chains = [], []
    for i, (color, seconds, moving) in enumerate(parts):
        inputs += ["-f", "lavfi", "-i", f"color=c={color}:s=320x180:d={seconds}:r=30"]
        if moving:
            inputs += ["-f", "lavfi", "-i", f"color=c=0xf0f0f0:s=80x80:d={seconds}:r=30"]
    filt, k, labels = [], 0, []
    for i, (color, seconds, moving) in enumerate(parts):
        if moving:
            filt.append(f"[{k}][{k + 1}]overlay=x='10+70*t':y=50[s{i}]")
            k += 2
        else:
            filt.append(f"[{k}]null[s{i}]")
            k += 1
        labels.append(f"[s{i}]")
    filt.append("".join(labels) + f"concat=n={len(parts)}:v=1:a=0[v]")
    subprocess.run([ffmpeg_bin(), "-v", "error", "-y", *inputs, "-filter_complex", ";".join(filt), "-map", "[v]",
                    "-pix_fmt", "yuv420p", str(path)], check=True)
    return path


@pytest.fixture
def clip(tmp_path):
    return make_clip(tmp_path / "demo.mp4")


def test_shots_split_where_the_picture_changes_and_score_the_moving_one(clip):
    found = sh.detect(str(clip))
    assert [round(s["start"], 1) for s in found] == [0.0, 2.0, 5.0], found
    assert round(found[-1]["end"], 1) == 7.0
    assert [s["n"] for s in found] == [1, 2, 3]
    assert found[1]["motion"] > found[0]["motion"] and found[1]["motion"] > found[2]["motion"]


def test_a_temp_folder_whose_name_a_filter_would_read_is_no_matter(clip, tmp_path, monkeypatch):
    """As every folder on Windows is: its colon and backslashes mean something to an ffmpeg filter."""
    usual = sh.detect(str(clip))
    odd = tmp_path / "it's one, two; [three]"
    odd.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(odd))
    assert sh.detect(str(clip)) == usual
    monkeypatch.setattr(sys, "path", sys.path[:])   # profiles/analyze.py puts lib/ in front
    from profiles.analyze import count_cuts   # a profile's cuts per minute
    assert count_cuts(str(clip)) == 2


def test_too_many_shots_merge_down_to_the_cap_shortest_first():
    raw = [{"start": float(i), "end": float(i + 1), "motion": 0.1} for i in range(10)]
    raw[3]["end"] = 3.2   # a short one
    raw[4]["start"] = 3.2
    merged = sh.cap_shots(raw, 6)
    assert len(merged) == 6 and merged[0]["start"] == 0.0 and merged[-1]["end"] == 10.0
    assert all(a["end"] == b["start"] for a, b in zip(merged, merged[1:]))
    assert [s["n"] for s in merged] == [1, 2, 3, 4, 5, 6]


def test_the_sidecar_is_kept_and_read_back_without_scanning_again(clip, monkeypatch):
    first = sh.shots_for(str(clip))
    side = clip.with_name("demo.shots.json")
    doc = json.loads(side.read_text())
    assert doc["size"] == clip.stat().st_size and doc["shots"] == first["shots"]
    monkeypatch.setattr(sh, "frame_scores", lambda *a, **k: pytest.fail("scanned again"))
    assert sh.shots_for(str(clip))["shots"] == first["shots"]


def test_a_sidecar_for_another_version_of_the_file_is_scanned_again(clip):
    sh.shots_for(str(clip))
    side = clip.with_name("demo.shots.json")
    doc = json.loads(side.read_text())
    doc["mtime"] -= 100
    doc["shots"] = [{"n": 1, "start": 0, "end": 7, "motion": 0}]
    side.write_text(json.dumps(doc))
    assert len(sh.shots_for(str(clip))["shots"]) == 3


def test_labels_are_saved_by_number_and_kept(clip):
    sh.shots_for(str(clip))
    out = sh.label(str(clip), {"2": "box crosses the room", "3": "blue hold"})
    assert [s.get("label") for s in out["shots"]] == [None, "box crosses the room", "blue hold"]
    out = sh.label(str(clip), {"1": "red open"})
    assert [s.get("label") for s in out["shots"]] == ["red open", "box crosses the room", "blue hold"]
    out = sh.label(str(clip), {"3": ""})
    assert "label" not in out["shots"][2], "an empty label removes it"
    with pytest.raises(sh.ShotsError, match="no shot 9.*1 to 3"):
        sh.label(str(clip), {"9": "x"})


def test_detecting_again_keeps_the_labels_of_shots_that_are_still_there(clip):
    sh.shots_for(str(clip))
    sh.label(str(clip), {"2": "box crosses the room"})
    again = sh.shots_for(str(clip), redetect=True)
    assert again["shots"][1]["label"] == "box crosses the room"


def test_the_sheet_has_a_tile_per_shot(clip, tmp_path):
    from PIL import Image
    found = sh.shots_for(str(clip))
    out = tmp_path / "sheet.jpg"
    sh.sheet(str(clip), found["shots"], str(out))
    with Image.open(out) as im:
        w, h = im.size
    assert out.exists() and w > 0 and h > 0


# -- the step and the route -------------------------------------------------------------------------------------------

def _project(tmp_path, clip):
    pdir = tmp_path / "proj"
    pdir.mkdir()
    (pdir / "project.json").write_text(json.dumps({
        "id": "p1", "name": "t", "settings": {"fps": 30},
        "sources": [{"id": "clip-9", "type": "video", "src": str(clip), "start": 0, "end": 0}],
        "tracks": [{"id": "trk-0", "items": [{"id": "b-1", "type": "video", "src": str(clip), "start": 0, "end": 2,
                                              "inPoint": 0, "outPoint": 2}]}]}))
    return pdir / "project.json"


def test_the_step_answers_the_shots_and_one_sheet_then_saves_labels(tmp_path, clip):
    pj = _project(tmp_path, clip)
    step = [sys.executable, str(ROOT / "steps" / "media" / "shots.py"), "--project", str(pj), "--clip", "clip-9"]
    out = json.loads(subprocess.run(step, check=True, capture_output=True, text=True).stdout)
    assert out["clip"] == "clip-9" and len(out["shots"]) == 3 and os.path.isfile(out["sheet"])
    assert out["sheet"].endswith(".jpg")
    out = json.loads(subprocess.run(step + ["--labels", json.dumps({"2": "box"})], check=True, capture_output=True,
                                    text=True).stdout)
    assert out["shots"][1]["label"] == "box"
    # a timeline item id names the same file
    out = json.loads(subprocess.run(step[:-1] + ["b-1"], check=True, capture_output=True, text=True).stdout)
    assert out["shots"][1]["label"] == "box"


def test_project_shots_lists_every_source_with_a_sidecar(tmp_path, clip):
    pj = _project(tmp_path, clip)
    assert sh.project_shots(json.loads(pj.read_text())) == {}
    sh.shots_for(str(clip))
    sh.label(str(clip), {"1": "red"})
    got = sh.project_shots(json.loads(pj.read_text()))
    assert list(got) == ["clip-9"] and got["clip-9"]["src"] == str(clip) and got["clip-9"]["shots"][0]["label"] == "red"


def test_the_route_answers_the_projects_shots(tmp_path, clip):
    import asyncio
    import serve.routes.projects as projects_mod
    pj = _project(tmp_path, clip)
    assert asyncio.run(projects_mod.list_shots("p1", project_dir=pj.parent)) == {"shots": {}}
    sh.shots_for(str(clip))
    got = asyncio.run(projects_mod.list_shots("p1", project_dir=pj.parent))["shots"]
    assert list(got) == ["clip-9"] and len(got["clip-9"]["shots"]) == 3


# -- a clip that is converted behind the project: serve moves it onto the converted file, minutes after the import -----

@pytest.fixture
def converted(clip):
    """The clip's conversion to another color space, under the name it gets."""
    out = normalized_output_path(str(clip), "sdr_bt709", tonemapped=True)
    subprocess.run([ffmpeg_bin(), "-v", "error", "-i", str(clip), "-crf", "30", out], check=True)
    return out


def _labels(path):
    return [s.get("label") for s in sh.read_sidecar(path) or []]


def _earlier_versions_list(path, labels):
    """The list an earlier version wrote for a converted clip: under the converted file's own name, for that file."""
    st = os.stat(path)
    shots = [{"n": n, "start": a, "end": b, "motion": 0.1, **({"label": labels[n]} if n in labels else {})}
             for n, (a, b) in enumerate([(0.0, 1.967), (2.0, 4.967), (5.0, 7.0)], 1)]
    Path(sh.sidecar_path(path)).write_text(json.dumps({
        "version": sh.VERSION, "source": os.path.basename(path), "size": st.st_size, "mtime": round(st.st_mtime, 3),
        "shots": shots}))


def _written(path, seconds_ago):
    t = os.path.getmtime(sh.sidecar_path(path)) - seconds_ago
    os.utime(sh.sidecar_path(path), (t, t))


def test_shots_and_labels_given_before_a_conversion_ended_are_the_converted_clips_too(tmp_path, clip, converted, monkeypatch):
    import asyncio
    import serve.routes.projects as projects_mod
    before = sh.shots_for(str(clip))["shots"]
    sh.label(str(clip), {"2": "box"})
    pj = _project(tmp_path, converted)
    got = asyncio.run(projects_mod.list_shots("p1", project_dir=pj.parent))["shots"]
    assert got["clip-9"]["src"] == converted
    assert [(s["n"], s["start"], s["end"]) for s in got["clip-9"]["shots"]] == [(s["n"], s["start"], s["end"]) for s in before]
    assert [s.get("label") for s in got["clip-9"]["shots"]] == [None, "box", None]
    monkeypatch.setattr(sh, "frame_scores", lambda *a, **k: pytest.fail("scanned again"))
    assert not sh.shots_for(converted)["detected"]
    step = [sys.executable, str(ROOT / "steps" / "media" / "shots.py"), "--project", str(pj), "--clip", "clip-9"]
    subprocess.run(step + ["--labels", '{"3": "end"}'], check=True, capture_output=True)
    assert _labels(converted) == _labels(str(clip)) == [None, "box", "end"]
    sh.label(str(clip), {"2": ""})
    assert _labels(converted) == _labels(str(clip)) == [None, None, "end"], "one recording, one list"


def test_a_list_an_earlier_version_wrote_for_the_converted_clip_counts(clip, converted):
    _earlier_versions_list(converted, {1: "open", 2: "box"})
    assert _labels(converted) == ["open", "box", None]
    sh.label(converted, {"3": "end"})
    os.unlink(converted)        # a conversion can be made again; its source stays
    subprocess.run([ffmpeg_bin(), "-v", "error", "-i", str(clip), "-crf", "40", converted], check=True)
    assert _labels(converted) == _labels(str(clip)) == ["open", "box", "end"]


def test_labels_an_earlier_version_lost_come_back_and_one_taken_away_stays_away(clip, converted):
    sh.shots_for(str(clip))
    sh.label(str(clip), {"1": "open", "2": "a box"})
    _written(str(clip), 60)
    _earlier_versions_list(converted, {2: "the box crosses"})       # looked at again after the conversion
    assert _labels(converted) == ["open", "the box crosses", None], "the later word on a shot counts"
    sh.label(converted, {"1": "", "2": "the box falls", "3": "end"})
    assert _labels(converted) == _labels(str(clip)) == [None, "the box falls", "end"]
    assert [s.get("label") for s in sh.shots_for(converted, redetect=True)["shots"]] == [None, "the box falls", "end"]


def test_a_label_given_while_the_shots_are_being_found_is_kept(clip, converted, monkeypatch):
    sh.shots_for(str(clip))
    detect = sh.detect

    def slow(path, duration=None):
        sh.label(converted, {"2": "box"})       # the conversion ended meanwhile, and the agent went on
        return detect(path, duration)
    monkeypatch.setattr(sh, "detect", slow)
    assert [s.get("label") for s in sh.shots_for(str(clip), redetect=True)["shots"]] == [None, "box", None]
    assert _labels(converted) == [None, "box", None]


@pytest.mark.parametrize("other", ["two of that name", "another length"])
def test_a_list_is_never_taken_from_another_recording(clip, converted, other):
    if other == "two of that name":
        make_clip(clip.with_name("demo.mov"))
    else:
        make_clip(clip, (("white", 2.0, False), ("0x707070", 9.0, True)))
        earlier = os.path.getmtime(converted) - 5       # off a camera, with the time it was filmed at
        os.utime(clip, (earlier, earlier))
    sh.shots_for(str(clip))
    sh.label(str(clip), {"1": "white"})
    assert sh.read_sidecar(converted) is None
    sh.shots_for(converted)
    sh.label(converted, {"2": "box"})
    assert _labels(converted) == [None, "box", None]
    assert _labels(str(clip))[0] == "white" and "box" not in _labels(str(clip))


@pytest.mark.parametrize("source", ["gone", "a new date"])
def test_labels_given_after_a_conversion_outlive_its_source(clip, converted, monkeypatch, source):
    sh.shots_for(converted)
    sh.label(converted, {"1": "hands on the wheel", "2": "box"})
    if source == "gone":
        clip.unlink()
    else:
        later = os.path.getmtime(converted) + 5
        os.utime(clip, (later, later))
    monkeypatch.setattr(sh, "frame_scores", lambda *a, **k: pytest.fail("scanned again"))
    assert [s.get("label") for s in sh.shots_for(converted)["shots"]] == ["hands on the wheel", "box", None]
    sh.label(converted, {"1": "", "3": "end"})
    assert _labels(converted) == [None, "box", "end"]


def test_labels_of_a_clip_dated_in_the_future_stay_when_it_is_converted(clip, converted):
    """A camera's clock can run ahead: its file is then newer than what is made from it, for hours or for years."""
    ahead = os.path.getmtime(converted) + 5 * 3600
    os.utime(clip, (ahead, ahead))
    sh.shots_for(str(clip))
    sh.label(str(clip), {"2": "box"})
    assert _labels(converted) == [], "found after the conversion: the file could have been replaced in between"
    _written(str(clip), 60)
    assert _labels(converted) == [None, "box", None]
    sh.label(converted, {"3": "end"})
    assert _labels(converted) == [None, "box", "end"]


def test_a_retake_as_long_as_the_recording_it_replaces_shares_nothing_with_it(clip, converted):
    sh.shots_for(converted)
    sh.label(converted, {"2": "the old take"})
    make_clip(clip, (("0x707070", 3.5, True), ("white", 3.5, False)))
    later = os.path.getmtime(converted) + 5
    os.utime(clip, (later, later))
    assert sh.read_sidecar(str(clip)) is None
    assert len(sh.shots_for(str(clip))["shots"]) == 2
    sh.label(str(clip), {"1": "the retake"})
    assert _labels(converted) == [None, "the old take", None]
    sh.label(converted, {"3": "its end"})
    assert _labels(str(clip)) == ["the retake", None]


def test_an_older_detections_labels_carry_over(clip):
    sh.shots_for(str(clip))
    sh.label(str(clip), {"2": "box"})
    path = Path(sh.sidecar_path(str(clip)))
    path.write_text(json.dumps({**json.loads(path.read_text()), "version": sh.VERSION - 1}))
    assert sh.read_sidecar(str(clip)) is None
    assert [s.get("label") for s in sh.shots_for(str(clip))["shots"]] == [None, "box", None]


def test_a_converted_clip_without_a_list_costs_no_probe(tmp_path, clip, converted, monkeypatch):
    for name in ("original_of", "is_as_long"):
        monkeypatch.setattr(sh, name, lambda *a, **k: pytest.fail("looked for the source of a clip nobody labelled"))
    assert sh.project_shots(json.loads(_project(tmp_path, converted).read_text())) == {}


# -- snapshot: one sheet for several clips (clips: true answered 10+ images, most of them takes nobody needed) ---------

def test_snapshot_makes_one_sheet_a_row_per_clip(tmp_path):
    from PIL import Image
    a = make_clip(tmp_path / "a.mp4")
    b = make_clip(tmp_path / "b.mp4", parts=(("0x303030", 3.0, False),))
    out = tmp_path / "clips.jpg"
    r = subprocess.run([sys.executable, str(ROOT / "steps" / "media" / "snapshot.py"), "--inputs", str(a), "--inputs", str(b),
                        "--names", "clip-9", "--names", "clip-3", "--cols", "4", "--out", str(out)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == str(out)
    with Image.open(out) as im:
        w, h = im.size
    assert w > h, "two rows of four"


@pytest.mark.parametrize("n,sheets", [(12, 1), (13, 2), (25, 3)])
def test_snapshot_splits_more_than_twelve_clips_into_sheets(tmp_path, n, sheets):
    a = make_clip(tmp_path / "a.mp4")
    out = tmp_path / "clips.jpg"
    args = [x for i in range(n) for x in ("--inputs", str(a), "--names", f"c{i}")]
    r = subprocess.run([sys.executable, str(ROOT / "steps" / "media" / "snapshot.py"), *args, "--cols", "2",
                        "--out", str(out)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    paths = r.stdout.split()
    assert paths[0] == str(out) and len(paths) == sheets
    assert all(os.path.isfile(p) for p in paths)


def test_snapshot_declares_inputs_and_names_and_serve_passes_them():
    from serve.routes.steps import build_cli_args
    spec = json.loads((ROOT / "steps" / "media" / "snapshot.json").read_text())
    names = {p["name"] for p in spec["params"]}
    assert {"inputs", "names"} <= names
    args = build_cli_args(spec, {"inputs": ["/a.mp4", "/b.mp4"], "names": ["clip-9", "clip-3"], "cols": 4})
    pairs = list(zip(args, args[1:]))
    assert [b for a, b in pairs if a == "--inputs"] == ["/a.mp4", "/b.mp4"]
    assert [b for a, b in pairs if a == "--names"] == ["clip-9", "clip-3"]
    assert "--input" not in args


# Run 5 (Sam saw a 1-2 frame flash): a variable-frame-rate screen recording, shots reported on the 10 fps scan's grid
# (48.6 for a cut at 48.567), and an outPoint at the shot's end showed a frame of the next shot.
def vfr_clip(path):
    """48 fps for 40 frames, then about 36 fps (timebase 1/600): a hard cut from grey to near-black at frame 59."""
    first, cut = 40, 59
    pts = f"if(lt(N,{first}),N/48,{first}/48+(N-{first})/36)/TB"
    subprocess.run([ffmpeg_bin(), "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x909090:s=320x180:r=48:d=3",
                    "-vf", f"geq=lum='if(lt(N,{cut}),144,20)':cb=128:cr=128,setpts='{pts}'",
                    "-fps_mode", "vfr", "-video_track_timescale", "600", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                    "-g", "1", str(path)], check=True)
    # the frames' own times, as written (the encoder rounds them to its timebase): the new shot's first, the old's last
    times = [float(x.strip(",")) for x in subprocess.run([ffprobe_bin(), "-v", "error", "-select_streams", "v", "-show_entries",
                                               "frame=pts_time", "-of", "csv=p=0", str(path)],
                                              check=True, capture_output=True, text=True).stdout.split()]
    assert round(times[cut] * 10) != times[cut] * 10, "the cut is off the 0.1 s grid"
    return path, times[cut], times[cut - 1]


def test_a_cut_is_reported_at_the_exact_frame_times_never_on_the_scan_grid(tmp_path):
    path, first_new, last_old = vfr_clip(tmp_path / "vfr.mp4")
    found = sh.detect(str(path))
    assert len(found) == 2, found
    one, two = found
    assert abs(two["start"] - first_new) < 0.002, (two["start"], first_new)       # 1.355, not the scan's 1.4
    assert abs(one["end"] - last_old) < 0.002, (one["end"], last_old)             # the old shot's last frame
    assert one["end"] < two["start"]
