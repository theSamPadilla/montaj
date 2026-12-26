"""Tests for steps/media/filmstrip.py"""
import errno
import importlib.util
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

from tests.conftest import HAS_FFMPEG, REPO_ROOT, run_step, assert_error

pytestmark = pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")

SPEC = importlib.util.spec_from_file_location("filmstrip_video_mod", REPO_ROOT / "steps" / "media" / "filmstrip.py")
fs = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fs)


@pytest.fixture(scope="module")
def twelve_second_video(tmp_path_factory):
    """12s solid-color video. Content is irrelevant -- filmstrip samples a
    uniform time grid, not shot-based, so any decodable video works."""
    out = tmp_path_factory.mktemp("filmstrip") / "twelve.mp4"
    subprocess.run([
        "ffmpeg", "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=gray:s=320x240:d=12",
        "-r", "30", "-pix_fmt", "yuv420p", str(out),
    ], check=True, capture_output=True)
    return out


def test_filmstrip_tile_count_and_interval(twelve_second_video, tmp_path):
    # interval = max(12/12, 1.0) = 1.0 -> ceil(12/1.0) = 12 tiles.
    proc = run_step("filmstrip.py", "--input", str(twelve_second_video),
                    "--out-dir", str(tmp_path), "--max-tiles", "12", "--min-interval", "1.0")
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    data = json.loads(proc.stdout)
    assert data["interval"] == pytest.approx(1.0)
    tiles = [t for sheet in data["sheets"] for t in sheet["tiles"]]
    assert len(tiles) == 12


def test_filmstrip_min_interval_dominates(twelve_second_video, tmp_path):
    # interval = max(12/1000, 2.0) = 2.0 -> ceil(12/2.0) = 6 tiles.
    proc = run_step("filmstrip.py", "--input", str(twelve_second_video),
                    "--out-dir", str(tmp_path), "--max-tiles", "1000", "--min-interval", "2.0")
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    data = json.loads(proc.stdout)
    assert data["interval"] == pytest.approx(2.0)
    tiles = [t for sheet in data["sheets"] for t in sheet["tiles"]]
    assert len(tiles) == 6


def test_filmstrip_index_maps_every_tile_to_timestamp(twelve_second_video, tmp_path):
    proc = run_step("filmstrip.py", "--input", str(twelve_second_video),
                    "--out-dir", str(tmp_path), "--max-tiles", "12", "--min-interval", "1.0")
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    data = json.loads(proc.stdout)
    tiles = [t for sheet in data["sheets"] for t in sheet["tiles"]]
    ts = [t["t"] for t in tiles]
    assert ts == sorted(ts)
    assert ts[0] == pytest.approx(0.0, abs=0.01)
    # Roughly one tile per second across a 12s clip.
    assert ts[-1] == pytest.approx(11.0, abs=0.5)
    for t in tiles:
        assert isinstance(t["row"], int) and isinstance(t["col"], int)


def test_filmstrip_emits_sheet_files(twelve_second_video, tmp_path):
    proc = run_step("filmstrip.py", "--input", str(twelve_second_video),
                    "--out-dir", str(tmp_path), "--max-tiles", "12", "--min-interval", "1.0")
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    data = json.loads(proc.stdout)
    assert len(data["sheets"]) >= 1
    for sheet in data["sheets"]:
        assert Path(sheet["path"]).exists()
        assert Path(sheet["path"]).stat().st_size > 0


def test_filmstrip_reports_top_level_tile_width(twelve_second_video, tmp_path):
    proc = run_step("filmstrip.py", "--input", str(twelve_second_video),
                    "--out-dir", str(tmp_path), "--max-tiles", "6", "--tile-width", "128")
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    data = json.loads(proc.stdout)
    assert data["tileWidth"] == 128


def test_filmstrip_partial_final_sheet(twelve_second_video, tmp_path):
    """12 tiles paginated 5 per sheet -> 5, 5, 2. The last sheet is partial
    (2 tiles into a 5-col grid), exercising shot_sheet's nb_frames guard:
    without it, the ffmpeg tile filter would stall waiting for 5 frames that
    will never arrive."""
    proc = run_step("filmstrip.py", "--input", str(twelve_second_video),
                    "--out-dir", str(tmp_path), "--max-tiles", "12", "--min-interval", "1.0",
                    "--cols", "5", "--tiles-per-sheet", "5", "--timeout", "60")
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    data = json.loads(proc.stdout)
    assert len(data["sheets"]) == 3
    counts = [len(sheet["tiles"]) for sheet in data["sheets"]]
    assert counts == [5, 5, 2]
    # Partial sheet still gets a valid, non-empty image.
    last_sheet = data["sheets"][-1]
    assert last_sheet["rows"] == 1
    assert Path(last_sheet["path"]).exists()
    assert Path(last_sheet["path"]).stat().st_size > 0

    tiles = [t for sheet in data["sheets"] for t in sheet["tiles"]]
    assert len(tiles) == 12


def test_filmstrip_missing_input_fails(tmp_path):
    proc = run_step("filmstrip.py", "--input", "/no/file.mp4", "--out-dir", str(tmp_path))
    assert_error(proc, "file_not_found")


def test_filmstrip_invalid_max_tiles_rejected(twelve_second_video, tmp_path):
    proc = run_step("filmstrip.py", "--input", str(twelve_second_video),
                    "--out-dir", str(tmp_path), "--max-tiles", "0")
    assert_error(proc, "invalid_param")


def test_filmstrip_invalid_min_interval_rejected(twelve_second_video, tmp_path):
    proc = run_step("filmstrip.py", "--input", str(twelve_second_video),
                    "--out-dir", str(tmp_path), "--min-interval", "0")
    assert_error(proc, "invalid_param")


def test_filmstrip_invalid_cols_rejected(twelve_second_video, tmp_path):
    proc = run_step("filmstrip.py", "--input", str(twelve_second_video),
                    "--out-dir", str(tmp_path), "--cols", "0")
    assert_error(proc, "invalid_param")


def test_filmstrip_invalid_tile_width_rejected(twelve_second_video, tmp_path):
    proc = run_step("filmstrip.py", "--input", str(twelve_second_video),
                    "--out-dir", str(tmp_path), "--tile-width", "0")
    assert_error(proc, "invalid_param")


def test_filmstrip_tail_tick_inside_last_frame(tmp_path):
    """Camera-style clip: 15.015 s at 23.976 fps, so the last frame starts at
    14.973 and the grid's final tick (15.0) sits inside it. A seek to 15.0
    decodes no frame; the sheet used to fail and the Footage card showed
    "No preview"."""
    src = tmp_path / "tail.mp4"
    subprocess.run([
        "ffmpeg", "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=gray:s=320x240:d=15.015:r=24000/1001",
        "-pix_fmt", "yuv420p", "-g", "1", str(src),
    ], check=True, capture_output=True)
    out = tmp_path / "fs"
    proc = run_step("filmstrip.py", "--input", str(src), "--out-dir", str(out),
                    "--max-tiles", "100", "--min-interval", "1.0")
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    data = json.loads(proc.stdout)
    tiles = [t for sheet in data["sheets"] for t in sheet["tiles"]]
    assert len(tiles) == 16
    assert Path(data["sheets"][0]["path"]).stat().st_size > 0


# ── an all-intra video (an editing proxy): one run for all pictures, and the strip is kept ──

# Each picture is one even gray, 7 levels from the picture before it, so a cell's gray names the picture in it.
GRAYS = "geq=lum='16+mod(N*7,220)':cb=128:cr=128"
INTRA = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-g", "1", "-pix_fmt", "yuv420p"]


def grays(path, rate="10", seconds=12.0, sound=None, more="", codec=INTRA, start="0"):
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", f"color=black:s=64x112:r={rate}:d={seconds},{GRAYS}{more}",
                    *(["-f", "lavfi", "-i", f"sine=d={sound}:r=48000", "-c:a", "libopus"] if sound else []),
                    "-fps_mode", "vfr", *codec, "-output_ts_offset", start, str(path)], check=True, capture_output=True)
    return path


@pytest.fixture(scope="module")
def proxy(tmp_path_factory):
    return grays(tmp_path_factory.mktemp("filmstrip") / "proxy.mp4", sound=12)


def strip(src, out, **kw):
    args = dict(max_tiles=100, min_interval=1.0, cols=5, tile_width=32, tiles_per_sheet=100, timeout=60)
    return fs.build_video(str(src), str(out), **{**args, **kw})


def cells(answer):
    """The gray in the middle of every cell, sheet by sheet."""
    from PIL import Image
    out = []
    for sheet in answer["sheets"]:
        with Image.open(sheet["path"]) as im:
            gray = im.convert("L")
            w, h = (gray.width - 4 * (sheet["cols"] - 1)) // sheet["cols"], (gray.height - 4 * (sheet["rows"] - 1)) // sheet["rows"]
            for t in sheet["tiles"]:
                x, y = t["col"] * (w + 4) + w // 2, t["row"] * (h + 4) + h // 2
                box = gray.crop((x - 4, y - 4, x + 4, y + 4))
                out.append(sum(box.tobytes()) / 64)
    return out


def places(answer):
    return {**answer, "sheets": [{k: v for k, v in s.items() if k != "path"} for s in answer["sheets"]]}


@pytest.fixture
def runs(monkeypatch):
    """Every program started, by name."""
    started, real = [], subprocess.run

    def run(cmd, *a, **kw):
        started.append(Path(cmd[0]).stem)
        return real(cmd, *a, **kw)
    monkeypatch.setattr(subprocess, "run", run)
    return started


@pytest.mark.parametrize("video, grid", [
    (dict(sound=12), {}),
    (dict(rate="30000/1001", seconds=6.3, sound=6.3), dict(min_interval=0.4)),
    (dict(rate="24000/1001", seconds=15.015), {}),                                      # the last time is inside the last picture
    (dict(sound=13.6), {}),                                                             # and here past it
    (dict(start="0.45"), {}),                                                           # the file starts later than 0
    (dict(rate="30", seconds=9, more=",select='lt(t,2.2)+gt(t,6.1)*not(mod(n,4))'"), {}),  # uneven, with a hole
    (dict(rate="30", seconds=0.033), {}),
    (dict(rate="10", seconds=0.4), dict(min_interval=0.02)),                            # one picture for several times
    (dict(), dict(tiles_per_sheet=5, max_tiles=11)),
], ids=["sound", "29.97", "tail", "longer sound", "late start", "uneven", "one picture", "same picture", "three sheets"])
def test_one_run_takes_the_pictures_of_a_run_each(tmp_path, monkeypatch, runs, video, grid):
    src = grays(tmp_path / "v.mp4", **video)
    runs.clear()
    one = strip(src, tmp_path / "one", **grid)
    assert runs.count("ffmpeg") == len(one["sheets"])

    monkeypatch.setattr(fs, "intra_track", lambda src: None)
    runs.clear()
    each = strip(src, tmp_path / "each", **grid)
    tiles = [t for s in each["sheets"] for t in s["tiles"]]
    assert runs.count("ffmpeg") >= len(tiles) + len(each["sheets"])

    assert places(one) == places(each)
    a, b = cells(one), cells(each)
    assert len(a) == len(tiles)
    assert max(abs(x - y) for x, y in zip(a, b)) < 2.5  # the next picture is 7 levels away


def test_a_strip_is_kept(proxy, tmp_path, runs):
    first = strip(proxy, tmp_path / "out")
    runs.clear()
    assert strip(proxy, tmp_path / "out") == first
    assert runs == []
    assert set(first) == {"sheets", "interval", "tileWidth"}
    assert set(first["sheets"][0]) == {"path", "cols", "rows", "tiles"}
    # another grid is another strip, and the first one stays
    other = strip(proxy, tmp_path / "out", max_tiles=4)
    assert [len(s["tiles"]) for s in other["sheets"]] == [4]
    runs.clear()
    assert strip(proxy, tmp_path / "out") == first and runs == []
    assert sorted(p.name[:1] for p in (tmp_path / "out").iterdir() if p.name.startswith(".")) == []


def test_a_kept_strip_of_any_video_starts_no_program(twelve_second_video, tmp_path, runs):
    first = strip(twelve_second_video, tmp_path / "out")
    assert runs.count("ffmpeg") == 13  # not all-intra: a run each, and the sheet
    runs.clear()
    assert strip(twelve_second_video, tmp_path / "out") == first and runs == []


def test_a_replaced_file_gets_new_pictures(proxy, tmp_path):
    a, b = Path(proxy).read_bytes(), grays(tmp_path / "b.mp4", more=",negate").read_bytes()
    size = max(len(a), len(b)) + 8
    a, b = (x + (size - len(x)).to_bytes(4, "big") + b"free" + bytes(size - len(x) - 8) for x in (a, b))
    src = tmp_path / "v.mp4"
    src.write_bytes(a)
    was = src.stat()
    before = cells(strip(src, tmp_path / "out"))
    src.write_bytes(b)
    if os.name == "posix":  # there the change time tells them apart even when a copy kept the other time
        os.utime(src, ns=(was.st_atime_ns, was.st_mtime_ns))
    else:
        os.utime(src, ns=(was.st_atime_ns, was.st_mtime_ns + 10**9))
    assert src.stat().st_size == was.st_size
    after = cells(strip(src, tmp_path / "out"))
    assert max(abs(x - y) for x, y in zip(before, after)) > 50


@pytest.mark.parametrize("damage", ["no sheet", "cut-off sheet", "no index", "broken index", "strange index", "empty index"])
def test_a_damaged_strip_is_made_again(proxy, tmp_path, runs, damage):
    first = strip(proxy, tmp_path / "out")
    good = cells(first)
    sheet = Path(first["sheets"][0]["path"])
    index = sheet.parent / "index.json"
    if damage == "no sheet":
        sheet.unlink()
    elif damage == "cut-off sheet":
        sheet.write_bytes(sheet.read_bytes()[:900])
    elif damage == "no index":
        index.unlink()
    else:
        index.write_text({"broken index": "{", "strange index": '["sheets"]', "empty index": '{"sheets": [], "interval": 1, "tileWidth": 32}'}[damage])
    runs.clear()
    again = strip(proxy, tmp_path / "out")
    assert runs.count("ffmpeg") == 1
    assert again == first and cells(again) == good
    runs.clear()
    assert strip(proxy, tmp_path / "out") == first and runs == []


def test_two_at_once(proxy, tmp_path):
    cmd = [sys.executable, str(REPO_ROOT / "steps" / "media" / "filmstrip.py"), "--input", str(proxy), "--out-dir", str(tmp_path / "out")]
    procs = [subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for _ in range(4)]
    answers = [p.communicate(timeout=120) for p in procs]
    assert [p.returncode for p in procs] == [0] * 4, answers
    assert len({out for out, _ in answers}) == 1
    assert len(cells(json.loads(answers[0][0]))) == 12
    assert [p.name for p in (tmp_path / "out").iterdir()] == [Path(json.loads(answers[0][0])["sheets"][0]["path"]).parent.name]


@pytest.mark.parametrize("surprise", ["ffprobe", "a gap", "other parameter sets", "no keyframe", "broken picture", "no space", "a picture less",
                                      "decoder complains"])
def test_any_surprise_goes_the_long_way(proxy, tmp_path, monkeypatch, surprise):
    good = strip(proxy, tmp_path / "good")
    ticks = fs.intra_track(str(proxy))["ticks"]
    real_run, real_at = fs.run, fs.pictures_at

    def run(cmd, *a, **kw):
        r = real_run(cmd, *a, **kw)
        if "-read_intervals" in cmd and "%+#3" not in cmd:  # the list of pictures
            found = json.loads(r.stdout)["packets"]
            if surprise == "ffprobe":
                r.returncode = 1
            if surprise == "a gap":  # the picture at each whole second is not in it
                r.stdout = json.dumps({"packets": [p for p in found if p["pts"] % ticks]})
            if surprise == "other parameter sets":
                r.stdout = json.dumps({"packets": [*found[:-1], {**found[-1], "side_data_list": [{"side_data_type": "New Extradata"}]}]})
        if "framecrc" in cmd and surprise == "a picture less":
            r.stdout = r.stdout.rstrip().rpartition("\n")[0]
        if "framecrc" in cmd and surprise == "decoder complains":
            r.stderr = "[h264 @ 0x1] error while decoding MB 1 1"
        return r

    def raw_picture(packet, length_bytes):
        if surprise == "no space":
            raise OSError(errno.ENOSPC, "No space left on device")
        raise ValueError("not a whole picture")
    monkeypatch.setattr(fs, "run", run)
    if surprise == "no keyframe":
        monkeypatch.setattr(fs, "pictures_at", lambda *a: [{**p, "flags": "___"} for p in real_at(*a)])
    if surprise in ("broken picture", "no space"):
        monkeypatch.setattr(fs, "raw_picture", raw_picture)
    taken = []
    monkeypatch.setattr(fs, "extract_tile", lambda *a, real=fs.extract_tile: (taken.append(a[1]), real(*a)))
    answer = strip(proxy, tmp_path / "out")
    assert len(taken) == 12
    assert places(answer) == places(good)
    assert max(abs(x - y) for x, y in zip(cells(answer), cells(good))) < 2.5


def test_a_picture_damaged_in_the_file(proxy, tmp_path):
    track = fs.intra_track(str(proxy))
    hit = fs.pictures_at(str(proxy), track, [5.0], 60)[0]
    raw = bytearray(Path(proxy).read_bytes())
    raw[int(hit["pos"]):int(hit["pos"]) + 4] = b"\xff" * 4
    src = tmp_path / "damaged.mp4"
    src.write_bytes(raw)
    got, good = cells(strip(src, tmp_path / "out")), cells(strip(proxy, tmp_path / "good"))
    assert len(got) == 12
    assert max(abs(x - y) for i, (x, y) in enumerate(zip(got, good)) if i != 5) < 2.5


def test_pictures_as_a_raw_stream_holds_them():
    start = b"\0\0\0\1"
    assert fs.parameter_sets("\n00000000: 0164 001f ffe1 0002 6764 0100 0168\n") == (4, start + b"\x67\x64" + start + b"\x68")
    assert fs.parameter_sets("\n00000000: 0164 001f fde1 0002 6764 0100 0168\n")[0] == 2
    assert fs.raw_picture(b"\0\0\0\2ab\0\0\0\1c", 4) == start + b"ab" + start + b"c"
    assert fs.raw_picture(b"\0\2ab", 2) == start + b"ab"
    for broken in (b"\0\0\0\5ab", b"\0\0\0\0", b"\0\0\0\1a\0"):
        with pytest.raises(ValueError):
            fs.raw_picture(broken, 4)


@pytest.mark.parametrize("raw", ["", "0264001fffe10004 67640001 01000468ee3cb0", "0164001fffe10040 6764", "0164001fff", "0164001fffe10002 67640100 0568ee"])
def test_parameter_sets_of_something_else(raw):
    with pytest.raises((ValueError, IndexError)):
        fs.parameter_sets("\n00000000: " + raw)


@pytest.mark.parametrize("track", [{"codec_name": "hevc"}, {"field_order": "tt"}, {"color_range": "pc"}, {"extradata": ""},
                                   {"side_data_list": [{"side_data_type": "Display Matrix"}]}, {"side_data_list": [{}]}])
def test_a_track_that_is_not_a_proxys(proxy, monkeypatch, track):
    real = fs.run

    def run(cmd, *a, **kw):
        r = real(cmd, *a, **kw)
        info = json.loads(r.stdout)
        info["streams"][0].update(track)
        r.stdout = json.dumps(info)
        return r
    monkeypatch.setattr(fs, "run", run)
    assert fs.intra_track(str(proxy)) is None


def test_only_an_upright_all_intra_mp4_takes_one_run(proxy, twelve_second_video, tmp_path):
    assert fs.intra_track(str(proxy))
    assert fs.intra_track(str(twelve_second_video)) is None
    assert fs.intra_track(str(tmp_path / "missing.mp4")) is None
    mkv = tmp_path / "p.mkv"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(proxy), "-c", "copy", str(mkv)], check=True)
    assert fs.intra_track(str(mkv)) is None
    turned = tmp_path / "turned.mp4"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-display_rotation", "90", "-i", str(proxy), "-c", "copy", str(turned)], check=True)
    assert fs.intra_track(str(turned)) is None
    from PIL import Image
    with Image.open(strip(turned, tmp_path / "out", cols=1, max_tiles=1)["sheets"][0]["path"]) as im:
        assert im.width > im.height  # 64x112, lying on its side as it plays


def test_pictures_from_two_encodes_go_the_long_way(tmp_path):
    """Two pieces joined as they are: each has parameter sets of its own, and the file holds both."""
    a = grays(tmp_path / "a.mp4", seconds=5)
    b = grays(tmp_path / "b.mp4", seconds=5, more=",negate", codec=[*INTRA, "-qp", "30", "-x264-params", "cabac=0:8x8dct=0"])
    (tmp_path / "list.txt").write_text(f"file '{a.as_posix()}'\nfile '{b.as_posix()}'\n")
    src = tmp_path / "joined.mp4"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(tmp_path / "list.txt"),
                    "-c", "copy", str(src)], check=True)
    got = cells(strip(src, tmp_path / "out"))
    want = cells(strip(a, tmp_path / "one")) + cells(strip(b, tmp_path / "two"))
    assert max(abs(x - y) for x, y in zip(got, want)) < 2.5


def test_an_answer_that_cannot_be_kept(proxy, tmp_path, monkeypatch):
    def full(*a, **kw):
        raise OSError(errno.ENOSPC, "No space left on device")
    monkeypatch.setattr(fs, "_write_json_atomic", full)
    assert len(cells(strip(proxy, tmp_path / "out"))) == 12


def test_a_file_replaced_meanwhile_is_answered_but_not_kept(proxy, tmp_path, monkeypatch, runs):
    src = tmp_path / "v.mp4"
    src.write_bytes(Path(proxy).read_bytes())
    real = fs.make_sheet

    def make_sheet(*a):
        real(*a)
        os.utime(src, (time.time() + 5, time.time() + 5))
    monkeypatch.setattr(fs, "make_sheet", make_sheet)
    answer = strip(src, tmp_path / "out")
    assert len(cells(answer)) == 12
    assert [p.name[:6] for p in (tmp_path / "out").iterdir()] == ["stale_"]
    monkeypatch.setattr(fs, "make_sheet", real)
    runs.clear()
    strip(src, tmp_path / "out")
    assert runs.count("ffmpeg") == 1


def test_what_a_killed_run_left_is_pruned(proxy, tmp_path):
    out = tmp_path / "out"
    for name, age in ((".strip_old_left", fs.WORK_AGE_S + 60), (".strip_now_here", 0)):
        (out / name).mkdir(parents=True)
        (out / name / "sheet_01.jpg").write_bytes(b"x")
        os.utime(out / name, (time.time() - age, time.time() - age))
    (out / "sheet_01.jpg").write_bytes(b"of an earlier version, or anyone's")
    strip(proxy, out)
    names = {p.name for p in out.iterdir()}
    assert ".strip_old_left" not in names and {".strip_now_here", "sheet_01.jpg"} <= names


def test_only_folders_of_its_own_are_pruned(tmp_path):
    """--out-dir can be any folder, with a person's folders in it."""
    a, b, c, d, e = (x * 64 for x in "abcde")
    theirs = ["stale_takes/interview.mp4", "stale_sheets/sheet_01.jpg", "stale_tuesday2/interview.mp4", ".strip_poker_night/sheet_01.jpg",
              ".strip_holidays/beach.jpg", f"{a}/index.json", f"{a}/take.mov", f"{b}/imports.json", f"{b}/notes/sheet_01.jpg", "takes/sheet_01.jpg",
              "stale_sheets/.DS_Store", f"{e}/._take.mov", f"{e}/take.mov"]
    ours = ["stale_x1_y2_z3/sheet_01.jpg", ".strip_x1_y2_z3/t_0000.png", ".strip_x1_y2_z3/sheet_01.png", f"{c}/index.json", f"{c}/sheet_100.jpg",
            f"{c}/index.json.4321.tmp", f"{c}/.DS_Store", f"{c}/Thumbs.db", f"{c}/desktop.ini", f"{c}/._sheet_100.jpg",
            f"{d}/imports.json"]
    for f in (*theirs, *ours):
        (tmp_path / f).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / f).write_text("[]")
    long_ago = time.time() - fs.KEEP_STRIP_AGE_S - 60
    for folder in tmp_path.iterdir():
        os.utime(folder, (long_ago, long_ago))
    fs.prune_strips(str(tmp_path))
    assert sorted(str(p.relative_to(tmp_path).as_posix()) for p in tmp_path.rglob("*") if p.is_file()) == sorted(theirs)
