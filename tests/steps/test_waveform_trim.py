"""Tests for steps/waveform_trim.py"""
import json
import os
import subprocess
import sys

import pytest

from lib.common import ffmpeg_bin
from tests.conftest import REPO_ROOT, run_step, assert_json_output, assert_error

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "lib"))
from trim_spec import is_trim_spec, load as load_spec
import steps.audio.waveform_trim as trim


def test_waveform_trim_outputs_trim_spec(test_video):
    proc = run_step("waveform_trim.py", "--input", str(test_video),
                    "--threshold", "-30", "--min-silence", "0.3")
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    spec = json.loads(proc.stdout)
    assert "input" in spec
    assert "keeps" in spec
    assert isinstance(spec["keeps"], list)
    assert len(spec["keeps"]) > 0
    assert all(len(k) == 2 and k[1] > k[0] for k in spec["keeps"])


def test_waveform_trim_input_is_original_path(test_video):
    proc = run_step("waveform_trim.py", "--input", str(test_video))
    spec = json.loads(proc.stdout)
    assert spec["input"] == str(test_video)


def test_waveform_trim_missing_input():
    proc = run_step("waveform_trim.py", "--input", "/no/file.mp4")
    assert_error(proc, "file_not_found")


def test_waveform_trim_batch_outputs_array(test_video):
    proc = run_step("waveform_trim.py", "--inputs", str(test_video), str(test_video))
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    result = json.loads(proc.stdout)
    assert isinstance(result, list)
    assert len(result) == 2
    for spec in result:
        assert "input" in spec and "keeps" in spec


# --- --out (FQ1.1 T8) -------------------------------------------------------

def test_waveform_trim_out_writes_file_and_prints_path(test_video, tmp_path):
    out = tmp_path / "spec.json"
    proc = run_step("waveform_trim.py", "--input", str(test_video), "--out", str(out))
    assert proc.returncode == 0, f"stderr: {proc.stderr}"

    printed = json.loads(proc.stdout)
    assert printed == {"path": str(out)}

    assert out.exists()
    on_disk = json.loads(out.read_text())
    assert on_disk["input"] == str(test_video)
    assert isinstance(on_disk["keeps"], list) and on_disk["keeps"]


def test_waveform_trim_out_resolves_to_absolute_path(test_video, tmp_path):
    """A relative --out is resolved against cwd and reported as an absolute path."""
    step = REPO_ROOT / "steps" / "audio" / "waveform_trim.py"
    proc = subprocess.run(
        [sys.executable, str(step), "--input", str(test_video), "--out", "rel_spec.json"],
        capture_output=True, text=True, cwd=str(tmp_path),
    )
    assert proc.returncode == 0, f"stderr: {proc.stderr}"

    printed = json.loads(proc.stdout)
    expected = str(tmp_path / "rel_spec.json")
    assert printed == {"path": expected}
    assert os.path.isabs(printed["path"])
    assert os.path.isfile(expected)


def test_waveform_trim_out_file_accepted_by_rm_nonspeech_loader(test_video, tmp_path):
    """The file --out writes must be exactly what rm_nonspeech's trim-spec
    loader (lib/trim_spec.py) accepts — it is the first thing rm_nonspeech
    calls on --input before doing any work."""
    out = tmp_path / "spec.json"
    proc = run_step("waveform_trim.py", "--input", str(test_video), "--out", str(out))
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    path = json.loads(proc.stdout)["path"]

    assert is_trim_spec(path)
    spec = load_spec(path)
    assert spec["input"] == str(test_video)
    assert isinstance(spec["keeps"], list) and spec["keeps"]


def test_waveform_trim_no_out_is_unchanged(test_video):
    """Without --out, stdout is still the bare trim spec — no 'path' wrapping."""
    proc = run_step("waveform_trim.py", "--input", str(test_video))
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    spec = json.loads(proc.stdout)
    assert "path" not in spec
    assert "input" in spec and "keeps" in spec


def test_waveform_trim_out_with_inputs_writes_the_batch_array(test_video, tmp_path):
    """§577: serve adds --out to a project's call, so a batch call writes its array there (the same JSON it prints
    without --out) and prints {"path"}."""
    out = tmp_path / "sub" / "batch.json"
    proc = run_step("waveform_trim.py", "--inputs", str(test_video), str(test_video), "--out", str(out))
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    assert json.loads(proc.stdout) == {"path": str(out)}
    printed = run_step("waveform_trim.py", "--inputs", str(test_video), str(test_video))
    assert json.loads(out.read_text()) == json.loads(printed.stdout)
    assert [s["input"] for s in json.loads(out.read_text())] == [str(test_video)] * 2


def test_waveform_trim_batch_through_serve_with_a_project(test_video, tmp_path, monkeypatch):
    """A project-scoped batch call through serve (which adds --out in the project's assets) runs, and its file holds
    the array."""
    import shutil
    import uuid
    from starlette.testclient import TestClient
    import serve.routes.steps as steps_mod
    from serve.server import app
    ws = tmp_path / "Montaj"
    pdir = ws / "2026-10-25-batch"
    pdir.mkdir(parents=True)
    pid = str(uuid.uuid4())
    (pdir / "project.json").write_text(json.dumps({"id": pid, "tracks": []}))
    clips = [pdir / "a.mp4", pdir / "b.mp4"]
    for c in clips:
        shutil.copy(test_video, c)
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(ws))
    steps_mod._RESERVED_OUTS.clear()
    r = TestClient(app).post("/api/steps/waveform_trim", json={"inputs": [str(c) for c in clips], "_project": pid})
    assert r.status_code == 200, r.text
    path = r.json()["path"]
    assert path.startswith(str(pdir / "assets")) and path.endswith(".json"), path
    assert [s["input"] for s in json.loads(open(path).read())] == [str(c) for c in clips]


# --- threshold is a number (§563) --------------------------------------------

def test_waveform_trim_refuses_a_filter_graph_injection(test_video, tmp_path):
    """A threshold that would splice a file-writing filter into the -af graph fails in argparse,
    before ffmpeg runs, and the file it names is never created."""
    target = tmp_path / "written-by-ffmpeg.txt"
    proc = run_step("waveform_trim.py", "--input", str(test_video),
                    "--threshold", f"1,ametadata=mode=print:file={target},silencedetect=noise=1")
    assert proc.returncode == 2
    assert "invalid float value" in proc.stderr
    assert not target.exists()


def test_waveform_trim_takes_serve_argv_for_a_negative_threshold(test_video):
    """What serve builds for a negative threshold (one `--threshold=<n>` token) parses and runs."""
    from serve.routes.steps import build_cli_args
    schema = json.loads((REPO_ROOT / "steps" / "audio" / "waveform_trim.json").read_text())
    for value in (-30, "-3e1"):
        proc = run_step("waveform_trim.py", *build_cli_args(schema, {"input": str(test_video), "threshold": value}))
        assert proc.returncode == 0, f"{value!r}: {proc.stderr}"
        assert json.loads(proc.stdout)["keeps"]


def test_cli_waveform_trim_threshold_is_a_number():
    """`montaj waveform-trim` (and the MCP tool built from its parser) types --threshold as a number too."""
    import argparse
    import pytest
    from cli.commands import waveform_trim as cmd
    parser = argparse.ArgumentParser()
    cmd.register(parser.add_subparsers())
    assert parser.parse_args(["waveform-trim", "a.mp4", "--threshold", "-30"]).threshold == -30.0
    with pytest.raises(SystemExit):
        parser.parse_args(["waveform-trim", "a.mp4", "--threshold", "1,ametadata=mode=print:file=/x"])


# --- a silent input is data, not a refusal ------------------------------------

def _silent_clip(tmp_path):
    out = tmp_path / "silent.mp4"
    subprocess.run(["ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=black:s=320x240:r=30",
                    "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", "2",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(out)],
                   check=True, capture_output=True)
    return out


def test_waveform_trim_silent_input_returns_empty_keeps_and_a_note(tmp_path):
    silent = _silent_clip(tmp_path)
    proc = run_step("waveform_trim.py", "--input", str(silent))
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    assert json.loads(proc.stdout) == {"input": str(silent), "keeps": [], "note": "No speech detected"}


def test_waveform_trim_batch_with_one_silent_input_keeps_the_others(test_video, tmp_path):
    silent = _silent_clip(tmp_path)
    proc = run_step("waveform_trim.py", "--inputs", str(silent), str(test_video))
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    first, second = json.loads(proc.stdout)
    assert first == {"input": str(silent), "keeps": [], "note": "No speech detected"}
    assert second["input"] == str(test_video) and second["keeps"] and "note" not in second


def test_rm_nonspeech_takes_a_silent_trim_spec_without_failing(test_video, tmp_path):
    spec = tmp_path / "silent-spec.json"
    spec.write_text(json.dumps({"input": str(test_video), "keeps": [], "note": "No speech detected"}))
    proc = run_step("rm_nonspeech.py", "--input", str(spec))
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    assert json.loads(proc.stdout) == {"input": str(test_video), "keeps": []}


# --- the sound alone is decoded ---------------------------------------------

def _talk(path, *extra):
    """8 s of picture with a tone from 2 to 5 s, then `extra` streams and options."""
    subprocess.run([ffmpeg_bin(), "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=8",
                    "-f", "lavfi", "-i", "aevalsrc='0.5*sin(880*PI*t)*between(t,2,5)':s=48000:d=8", *extra, str(path)],
                   check=True, capture_output=True, timeout=60)
    return str(path)


def _keeps_as_before(path):
    """What the step made of the file when ffmpeg decoded the picture as well."""
    real = trim.run
    try:
        trim.run = lambda cmd, **kw: real([a for a in cmd if a not in ("-c:v", "copy")], **kw)
        return trim.process_one(path, -30.0, 0.3)
    finally:
        trim.run = real


def test_silences_are_found_without_the_picture(tmp_path, monkeypatch):
    src = _talk(tmp_path / "talk.mp4", "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac")
    seen = []
    real = trim.run
    monkeypatch.setattr(trim, "run", lambda cmd, **kw: seen.append(real(cmd, **kw)) or seen[-1])
    got = trim.process_one(src, -30.0, 0.3)
    assert [round(x, 1) for k in got["keeps"] for x in k] == [2.0, 5.0]
    assert "-> #0:0 (copy)" in seen[0].stderr
    monkeypatch.undo()
    assert got == _keeps_as_before(src)


@pytest.mark.parametrize("extra", [
    # Two sounds: ffmpeg takes the one with more channels, here the second, silent throughout.
    ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=8", "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", "libx264", "-c:a", "aac"],
    # The sound ends before the picture, inside a silence.
    ["-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-c:a", "aac", "-af", "atrim=0:6.5"],
    # A song with its cover.
    ["-map", "0:v", "-map", "1:a", "-c:v", "mjpeg", "-frames:v", "1", "-disposition:v:0", "attached_pic", "-c:a", "aac"],
    # No sound at all: the whole clip is kept.
    ["-map", "0:v", "-c:v", "libx264"],
])
def test_silences_are_the_same_as_with_the_picture(tmp_path, extra):
    src = _talk(tmp_path / "clip.mp4", *extra)
    assert trim.process_one(src, -30.0, 0.3) == _keeps_as_before(src)


@pytest.mark.parametrize("name", ["clip.mp4", "clip.mkv", "clip.ts", "clip.mpg"])
def test_sound_that_starts_after_the_picture_keeps_its_place(tmp_path, name):
    """The kept parts are times of the clip. Without the picture ffmpeg counts them from the first sound of a .ts or .mpg."""
    whole = _talk(tmp_path / "whole.mov", "-c:v", "mjpeg", "-c:a", "pcm_s16le")
    src = str(tmp_path / name)
    subprocess.run([ffmpeg_bin(), "-y", "-v", "error", "-i", whole, "-itsoffset", "0.7", "-i", whole, "-map", "0:v", "-map", "1:a",
                    *(["-c:v", "mpeg2video", "-c:a", "mp2"] if name.endswith("mpg") else ["-c:v", "libx264", "-c:a", "aac"]),
                    "-pix_fmt", "yuv420p", src], check=True, capture_output=True, timeout=60)
    got = trim.process_one(src, -30.0, 0.3)
    assert got == _keeps_as_before(src)
    assert [x for k in got["keeps"] for x in k] == pytest.approx([0, 0.7, 2.7, 5.7], abs=0.1)
