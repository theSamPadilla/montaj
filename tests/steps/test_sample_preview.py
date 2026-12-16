"""§879: sample_frame's interval preview (--to), dark-frame flags (F4) and the shader_compile failure.

`node` is shadowed on PATH by a fake that writes real PNGs (one per --at, 640x360, a colour set by FAKE_NODE_COLORS,
a comma list per frame number, or FAKE_NODE_COLOR for all) and logs its argv, so the step's own frame grid, folder
layout, record, clip and stdout JSON are real, and the node process is not. The clip goes through montaj's ffmpeg.
"""
import json
import os
import shutil
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

from tests.conftest import HAS_FFMPEG, run_step_env

STEP = "sample_frame.py"

FAKE_NODE = textwrap.dedent('''\
    import json, os, sys
    from PIL import Image
    a = sys.argv[1:]
    def vals(flag): return [a[i + 1] for i, x in enumerate(a) if x == flag]
    with open(os.environ["FAKE_NODE_LOG"], "a") as f:
        f.write(json.dumps(a) + "\\n")
    ats = [float(v) for v in vals("--at")]
    fail_at = os.environ.get("FAKE_NODE_FAIL_AT")
    out = vals("--out")
    d = vals("--frames-dir")
    paths = [out[0]] if out else [os.path.join(d[0], "f_%04d.png" % k) for k in range(len(ats))]
    os.makedirs(os.path.dirname(paths[0]), exist_ok=True)
    colors = os.environ.get("FAKE_NODE_COLORS", "").split(",") if os.environ.get("FAKE_NODE_COLORS") else None
    lines = []
    for k, (t, p) in enumerate(zip(ats, paths)):
        if fail_at is not None and abs(t - float(fail_at)) < 1e-9:
            if os.environ.get("FAKE_NODE_SHADER"):
                msg = "Montaj scene shader pass 2 compile failed: ERROR: 0:5: 'x' : undeclared identifier"
                if out:
                    sys.stderr.write(json.dumps({"error": "shader_compile", "message": msg}) + "\\n"); sys.exit(1)
                lines.append(json.dumps({"at": t, "error": "shader_compile", "message": msg}))
            else:
                lines.append(json.dumps({"at": t, "error": "sample_failed", "message": "boom"}))
            continue
        c = int(colors[k]) if colors else int(os.environ.get("FAKE_NODE_COLOR", "120"))
        Image.new("RGB", (640, 360), (c, c, c)).save(p)
        lines.append(p)
    print("\\n".join(lines))
''')


@pytest.fixture
def fake(tmp_path):
    d = tmp_path / "fakenode"
    d.mkdir()
    node = d / "node"
    node.write_text(f"#!{sys.executable}\n" + FAKE_NODE)
    node.chmod(0o755)
    log = tmp_path / "node.log"
    return {"PATH": f"{d}:{os.environ.get('PATH', '')}", "FAKE_NODE_LOG": str(log)}, log


def _project(tmp_path, fps=30):
    pj = tmp_path / "proj" / "project.json"
    pj.parent.mkdir()
    pj.write_text(json.dumps({"settings": {"fps": fps, "resolution": [1920, 1080]}}))
    return pj


def _run(env, pj, *args, **extra):
    return run_step_env(STEP, {**env, **{k: str(v) for k, v in extra.items()}}, "--project", str(pj), *args)


def _err(proc):
    return json.loads(proc.stderr.strip().splitlines()[-1])


# -- args --------------------------------------------------------------------

@pytest.mark.parametrize("extra", [["--every", "1"], ["--raw"], ["--look-at", '{"cast":0,"bone":"hand_r"}']])
def test_to_refuses_every_raw_look_at(fake, tmp_path, extra):
    env, log = fake
    pj = _project(tmp_path)
    proc = _run(env, pj, "--at", "1", "--to", "1.5", *extra)
    assert proc.returncode != 0 and _err(proc)["error"] == "invalid_args"
    assert not log.exists()


@pytest.mark.parametrize("at", [[], ["--at", "1", "--at", "2"]])
def test_to_needs_exactly_one_at(fake, tmp_path, at):
    env, _ = fake
    proc = _run(env, _project(tmp_path), *at, "--to", "2")
    assert proc.returncode != 0 and _err(proc)["error"] == "invalid_args"


@pytest.mark.parametrize("at,to", [("1", "1"), ("1", "0.5"), ("1", "1.01"), ("0", "4.5"), ("0", "4.04")])
def test_to_refuses_no_frames_and_over_four_seconds(fake, tmp_path, at, to):
    env, log = fake
    proc = _run(env, _project(tmp_path), "--at", at, "--to", to)
    assert proc.returncode != 0 and _err(proc)["error"] == "invalid_args"
    assert not log.exists()


def test_to_refuses_over_120_frames_even_within_four_seconds_and_says_which_limit(fake, tmp_path):
    env, log = fake
    pj24 = tmp_path / "p24" / "project.json"
    pj24.parent.mkdir()
    pj24.write_text(json.dumps({"settings": {"fps": 24, "resolution": [1920, 1080]}}))
    pj40 = tmp_path / "p40" / "project.json"
    pj40.parent.mkdir()
    pj40.write_text(json.dumps({"settings": {"fps": 40, "resolution": [1920, 1080]}}))
    proc = _run(env, pj40, "--at", "0", "--to", "3.5")    # 140 frames drawn (40 fps draws every frame), 3.5 s
    err = _err(proc)
    assert proc.returncode != 0 and err["error"] == "invalid_args" and "120 frames" in err["message"]
    proc = _run(env, pj24, "--at", "0", "--to", "4.2")   # 101 frames at 24 fps: over round(4 * 24) = 96
    assert "at most 4 s" in _err(proc)["message"]
    assert not log.exists()


def test_to_refuses_a_negative_at_on_the_timeline_too(fake, tmp_path):
    env, log = fake
    proc = _run(env, _project(tmp_path), "--at", "-1", "--to", "0")
    assert proc.returncode != 0 and _err(proc)["error"] == "invalid_at"
    assert not log.exists()


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg")
def test_exactly_four_seconds_at_a_two_decimal_start_is_allowed(fake, tmp_path):
    # 8.05 + 4 s: the float difference is 4.000000000000001, but the frames are 120 = round(4 * 30)
    env, _ = fake
    res = json.loads(_run(env, _project(tmp_path), "--at", "8.05", "--to", "12.05").stdout)
    assert res["frames"] == 120


# -- §899 D1: every k-th frame -------------------------------------------------

@pytest.mark.parametrize("fps,k", [(10, 1), (24, 1), (24000 / 1001, 1), (25, 1), (30, 1), (30000 / 1001, 1), (47.9, 1),
                                   (48, 2), (48000 / 1001, 2), (50, 2), (60, 2), (60000 / 1001, 2), (72, 3), (96, 4),
                                   (120, 5), (120000 / 1001, 5)])
def test_preview_step_is_floor_fps_over_24_and_at_least_1(fps, k):
    from steps.render.sample_frame import preview_step
    assert preview_step(fps) == k


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg")
def test_a_48_fps_preview_draws_every_2nd_timeline_frame_and_says_so(fake, tmp_path):
    env, log = fake
    pj = _project(tmp_path, fps=48)
    proc = _run(env, pj, "--at", "1.0", "--to", "1.25")
    assert proc.returncode == 0, proc.stderr
    res = json.loads(proc.stdout)
    # timeline frames 48..59 (round(1.25*48) = 60, exclusive), every 2nd, each at exactly n/fps
    assert (res["fps"], res["step"], res["frames"], res["from"], res["to"]) == (48, 2, 6, 1.0, 1.25)
    argv = json.loads(log.read_text().splitlines()[0])
    ats = [float(argv[i + 1]) for i, x in enumerate(argv) if x == "--at"]
    assert ats == [n / 48 for n in range(48, 60, 2)]
    rec = json.loads(Path(res["record"]).read_text())
    assert (rec["fps"], rec["step"]) == (48, 2)
    assert [f["frame"] for f in rec["frames"]] == list(range(48, 60, 2)) and [f["t"] for f in rec["frames"]] == ats
    from lib.common import ffprobe_bin
    out = subprocess.run([ffprobe_bin(), "-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
                          "stream=r_frame_rate,nb_read_frames", "-of", "json", res["path"]],
                         capture_output=True, text=True).stdout
    st = json.loads(out)["streams"][0]
    assert (st["r_frame_rate"], st["nb_read_frames"]) == ("24/1", "6")   # the clip plays the drawn frames in real time


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg")
def test_a_60_fps_preview_of_4_s_draws_120_frames_at_30(fake, tmp_path):
    env, _ = fake
    res = json.loads(_run(env, _project(tmp_path, fps=60), "--at", "0", "--to", "4").stdout)
    assert (res["frames"], res["step"]) == (120, 2)


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg")
def test_a_preview_that_draws_every_frame_says_no_step(fake, tmp_path):
    env, _ = fake
    proc = _run(env, _project(tmp_path, fps=30), "--at", "0", "--to", "0.1")
    assert proc.returncode == 0, proc.stderr
    assert "step" not in json.loads(proc.stdout)


# -- the preview ---------------------------------------------------------------

@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg")
def test_preview_grid_layout_record_stdout_and_clip(fake, tmp_path):
    env, log = fake
    pj = _project(tmp_path, fps=24)
    proc = _run(env, pj, "--at", "1.0", "--to", "1.25")
    assert proc.returncode == 0, proc.stderr
    res = json.loads(proc.stdout)
    folder = pj.parent / "render" / "samples" / "preview-timeline-1.0-1.25s-1"
    assert res["path"] == str(folder / "clip.mp4") and res["type"] == "video"
    assert res["record"] == str(folder / "record.json")
    # frames 24..29 (round(1.25*24) = 30, exclusive), each at exactly n/fps
    assert (res["fps"], res["frames"], res["from"], res["to"], res["size"]) == (24, 6, 1.0, 1.25, [640, 360])
    assert "dark" not in res
    argv = json.loads(log.read_text().splitlines()[0])
    ats = [float(argv[i + 1]) for i, x in enumerate(argv) if x == "--at"]
    assert ats == [n / 24 for n in range(24, 30)]
    assert argv[argv.index("--max-short-edge") + 1] == "360"
    assert argv[argv.index("--frames-dir") + 1] == str(folder)
    rec = json.loads((folder / "record.json").read_text())
    assert rec["fps"] == 24 and rec["step"] == 1 and rec["size"] == [640, 360] and rec["from"] == 1.0 and rec["to"] == 1.25
    assert [f["frame"] for f in rec["frames"]] == list(range(24, 30))
    assert [f["t"] for f in rec["frames"]] == ats
    assert rec["frames"][0]["png"] == str(folder / "f_0000.png") and os.path.isfile(rec["frames"][5]["png"])
    # the clip: H.264, yuv420p, the project's rate, one frame a PNG
    from lib.common import ffprobe_bin
    out = subprocess.run([ffprobe_bin(), "-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
                          "stream=codec_name,pix_fmt,r_frame_rate,nb_read_frames,width,height,color_space,color_transfer,color_primaries,color_range", "-of", "json",
                          res["path"]], capture_output=True, text=True).stdout
    st = json.loads(out)["streams"][0]
    assert (st["codec_name"], st["pix_fmt"], st["r_frame_rate"], st["nb_read_frames"]) == ("h264", "yuv420p", "24/1", "6")
    assert (st["color_space"], st["color_transfer"], st["color_primaries"], st["color_range"]) == ("bt709", "bt709", "bt709", "tv")
    assert (st["width"], st["height"]) == (640, 360)


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg")
def test_preview_folders_number_up_and_are_kept(fake, tmp_path):
    env, _ = fake
    pj = _project(tmp_path)
    a = json.loads(_run(env, pj, "--at", "0", "--to", "0.1").stdout)
    b = json.loads(_run(env, pj, "--at", "0", "--to", "0.1").stdout)
    assert a["path"].endswith("preview-timeline-0.0-0.1s-1/clip.mp4")
    assert b["path"].endswith("preview-timeline-0.0-0.1s-2/clip.mp4")
    assert os.path.isfile(a["path"]) and os.path.isfile(b["path"])


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg")
def test_preview_labels_scene_and_own_3d(fake, tmp_path):
    env, log = fake
    pj = _project(tmp_path)
    r = json.loads(_run(env, pj, "--at", "0", "--to", "0.1", "--scene", "boat").stdout)
    assert "/preview-boat-0.0-0.1s-1/" in r["path"]
    r = json.loads(_run(env, pj, "--at", "0", "--to", "0.1", "--scene", "").stdout)
    assert "/preview-3d-0.0-0.1s-1/" in r["path"]
    assert "--scene" in json.loads(log.read_text().splitlines()[-1])


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg")
def test_one_frame_preview_uses_the_single_frame_form_at_360(fake, tmp_path):
    env, log = fake
    pj = _project(tmp_path)
    res = json.loads(_run(env, pj, "--at", "1", "--to", "1.03").stdout)   # round(30.9) = 31: frame 30 only
    assert res["frames"] == 1
    argv = json.loads(log.read_text().splitlines()[0])
    assert argv[argv.index("--max-short-edge") + 1] == "360"


def test_a_failed_frame_fails_the_preview_naming_its_time(fake, tmp_path):
    env, _ = fake
    pj = _project(tmp_path)
    proc = _run(env, pj, "--at", "0", "--to", "0.2", FAKE_NODE_FAIL_AT=3 / 30)
    err = _err(proc)
    assert proc.returncode != 0 and err["error"] == "sample_failed" and str(3 / 30) in err["message"]
    assert not list((pj.parent / "render" / "samples").glob("preview-*"))   # no partial folder


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg")
def test_a_failed_encode_is_a_json_sample_failed_and_leaves_no_folder(fake, tmp_path):
    env, _ = fake
    pj = _project(tmp_path)
    bad = tmp_path / "badbin"
    bad.mkdir()
    ff = bad / "ffmpeg"
    ff.write_text("#!/bin/sh\necho nope >&2\nexit 1\n")
    ff.chmod(0o755)
    proc = _run({**env, "MONTAJ_FFMPEG": str(ff)}, pj, "--at", "0", "--to", "0.1")
    assert proc.returncode != 0 and _err(proc)["error"] == "sample_failed" and "Traceback" not in proc.stderr
    assert not list((pj.parent / "render" / "samples").glob("preview-*"))


def test_the_preview_node_timeout_stays_under_serves_900_s(fake, tmp_path):
    from steps.render import sample_frame as sf
    assert sf.PREVIEW_NODE_CAP_S + 10 + sf.PREVIEW_FFMPEG_S < 900


def test_the_preview_asks_node_to_stop_at_the_first_failed_frame(fake, tmp_path):
    env, log = fake
    pj = _project(tmp_path)
    _run(env, pj, "--at", "0", "--to", "0.2", FAKE_NODE_FAIL_AT=3 / 30)
    argv = json.loads(log.read_text().splitlines()[0])
    assert "--fail-fast" in argv


# -- dark frames ---------------------------------------------------------------

@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg")
def test_preview_flags_dark_frames_in_order(fake, tmp_path):
    env, _ = fake
    pj = _project(tmp_path, fps=10)
    res = json.loads(_run(env, pj, "--at", "0", "--to", "0.4", FAKE_NODE_COLORS="120,3,4,0").stdout)
    assert res["dark"] == [0.1, 0.3]    # code 3 and 0 are dark, 4 is not


def test_one_time_sample_prints_a_bare_path_unless_dark(fake, tmp_path):
    env, _ = fake
    pj = _project(tmp_path)
    out = tmp_path / "a.png"
    lit = _run(env, pj, "--at", "2", "--out", str(out))
    assert lit.stdout == f"{out}\n"
    dark = _run(env, pj, "--at", "2", "--out", str(out), FAKE_NODE_COLOR=0)
    assert dark.returncode == 0
    assert dark.stdout == json.dumps({"path": str(out), "type": "image", "dark": [2.0]}) + "\n"


def test_dark_share_threshold_is_99_5_percent(tmp_path):
    from PIL import Image
    from steps.render.sample_frame import frame_is_dark
    im = Image.new("RGB", (200, 100), (0, 0, 0))
    for n, expect in ((100, True), (101, False)):     # 20000 px: 100 lit px is 0.5%
        t = im.copy()
        for i in range(n):
            t.putpixel((i % 200, i // 200), (255, 0, 0))
        p = tmp_path / f"t{n}.png"
        t.save(p)
        assert frame_is_dark(str(p)) is expect


def test_sheet_output_unchanged_when_nothing_is_dark_and_dark_is_added_when_it_is(fake, tmp_path):
    env, _ = fake
    pj = _project(tmp_path)
    out = tmp_path / "sheet.png"
    lit = _run(env, pj, "--at", "1", "--at", "2", "--out", str(out))
    assert lit.returncode == 0 and lit.stdout == f"{out}\n"
    dark = _run(env, pj, "--at", "1", "--at", "2", "--out", str(out), FAKE_NODE_COLORS="0,120")
    assert json.loads(dark.stdout) == {"path": str(out), "type": "image", "dark": [1.0]}


# -- shader_compile --------------------------------------------------------------

def test_shader_compile_fails_a_still_and_writes_no_png(fake, tmp_path):
    env, _ = fake
    pj = _project(tmp_path)
    out = tmp_path / "still.png"
    proc = _run(env, pj, "--at", "1", "--out", str(out), FAKE_NODE_FAIL_AT=1, FAKE_NODE_SHADER=1)
    assert proc.returncode != 0
    assert _err(proc)["error"] == "shader_compile" and _err(proc)["message"].startswith("Montaj scene shader pass 2 compile failed")
    assert not out.exists()


def test_shader_compile_in_a_timeline_sheet_is_a_grey_tile_naming_the_shader(fake, tmp_path):
    env, _ = fake
    pj = _project(tmp_path)
    sheet = tmp_path / "sheet.png"
    proc = _run(env, pj, "--at", "1", "--at", "2", "--out", str(sheet), FAKE_NODE_FAIL_AT=2, FAKE_NODE_SHADER=1)
    assert proc.returncode == 0, proc.stderr
    res = json.loads(proc.stdout)
    assert sheet.exists() and res["path"] == str(sheet)
    assert res["errors"][0]["at"] == 2.0 and res["errors"][0]["error"].startswith("Montaj scene shader pass 2 compile failed")


def test_shader_compile_fails_a_preview_with_no_folder(fake, tmp_path):
    env, _ = fake
    pj = _project(tmp_path)
    proc = _run(env, pj, "--at", "0", "--to", "0.2", FAKE_NODE_FAIL_AT=2 / 30, FAKE_NODE_SHADER=1)
    assert _err(proc)["error"] == "shader_compile"
    assert not list((pj.parent / "render" / "samples").glob("preview-*"))


def test_a_one_time_sample_uses_out_and_a_shader_failure_writes_no_png(fake, tmp_path):
    env, log = fake
    pj = _project(tmp_path)
    out = tmp_path / "one.png"
    _run(env, pj, "--at", "1", "--out", str(out), FAKE_NODE_FAIL_AT=1, FAKE_NODE_SHADER=1)
    argv = json.loads(log.read_text().splitlines()[0])
    assert argv[argv.index("--out") + 1] == str(out) and "--frames-dir" not in argv
    assert not out.exists()


# -- a real end-to-end preview (real node, real ffmpeg; a still image project, no browser) ----------------------------

@pytest.mark.skipif(not HAS_FFMPEG or shutil.which("node") is None, reason="node and ffmpeg")
def test_real_three_frame_preview_of_a_tiny_project(tmp_path):
    from PIL import Image
    img = tmp_path / "bg.png"
    Image.new("RGB", (1280, 720), (90, 140, 200)).save(img)
    pj = tmp_path / "project.json"
    pj.write_text(json.dumps({
        "version": "0.2", "id": "e2e", "status": "draft", "projectType": "editing",
        "settings": {"fps": 10, "resolution": [1280, 720], "colorSpace": "sdr_bt709"},
        "tracks": [[{"id": "i0", "type": "image", "src": str(img), "start": 0, "end": 2}]],
        "audio": {"tracks": []},
    }))
    proc = run_step_env(STEP, {}, "--project", str(pj), "--at", "0.5", "--to", "0.8")
    assert proc.returncode == 0, proc.stderr
    res = json.loads(proc.stdout)
    folder = tmp_path / "render" / "samples" / "preview-timeline-0.5-0.8s-1"
    assert res == {"path": str(folder / "clip.mp4"), "type": "video", "record": str(folder / "record.json"),
                   "fps": 10, "frames": 3, "from": 0.5, "to": 0.8, "size": [640, 360]}
    rec = json.loads((folder / "record.json").read_text())
    assert rec["size"] == [640, 360] and [f["frame"] for f in rec["frames"]] == [5, 6, 7]
    assert [f["t"] for f in rec["frames"]] == [n / 10 for n in (5, 6, 7)]
    for f in rec["frames"]:
        with Image.open(f["png"]) as im:
            assert im.size == (640, 360)
    from lib.common import ffprobe_bin
    st = json.loads(subprocess.run([ffprobe_bin(), "-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
                                    "stream=codec_name,nb_read_frames,width,height,color_space", "-of", "json", res["path"]],
                                   capture_output=True, text=True).stdout)["streams"][0]
    assert (st["codec_name"], st["nb_read_frames"], st["width"], st["height"], st["color_space"]) == ("h264", "3", 640, 360, "bt709")


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg")
def test_the_clip_keeps_a_fractional_fps_exactly(fake, tmp_path):
    env, _ = fake
    pj = _project(tmp_path, fps=30000 / 1001)
    res = json.loads(_run(env, pj, "--at", "0", "--to", "0.2").stdout)
    from lib.common import ffprobe_bin
    r = subprocess.run([ffprobe_bin(), "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate",
                        "-of", "default=nw=1:nk=1", res["path"]], capture_output=True, text=True).stdout.strip()
    assert r == "30000/1001"
