"""`_normalize_sync` (behind POST /api/normalize) names and marks SDR-to-HDR outputs.

SDR white moved from 100 to 203 nits (PV42), so an SDR clip normalized into an
HDR project is named `_w203` and carries SDR_ORIGIN_MARKER; every other name is
unchanged. Real ffmpeg, tiny clips.
"""
import asyncio
import json
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

import lib.normalize as nm
from serve import audio_conform
from serve.jobs import create_job, get_job
from serve.routes.steps import _behind_the_steps, _normalize_sync, run_normalize_job

from tests.conftest import HAS_FFMPEG  # the ffmpeg the code runs (PV52)

pytestmark = pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")


def _sdr_clip(path):
    subprocess.run([
        nm.ffmpeg_bin(), "-y", "-v", "error", "-f", "lavfi", "-i",
        "testsrc2=size=160x90:rate=30:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-g", "30", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
        "-bsf:v", "h264_metadata=transfer_characteristics=1:colour_primaries=1:matrix_coefficients=1",
        str(path),
    ], check=True, capture_output=True, timeout=60)


def _comment(path):
    r = subprocess.run([nm.ffprobe_bin(), "-v", "quiet", "-show_entries", "format_tags=comment",
                        "-of", "json", str(path)], capture_output=True, text=True, check=True)
    return json.loads(r.stdout).get("format", {}).get("tags", {}).get("comment")


def test_sdr_clip_into_hdr_hlg_is_named_w203_and_marked(tmp_path):
    src = tmp_path / "clip.mp4"
    _sdr_clip(src)
    res = _normalize_sync(str(src), "hdr_hlg", None)
    assert res["skipped"] is False
    assert res["path"] == str(tmp_path / "clip_normalized_hdr_hlg_w203.mp4")
    assert _comment(res["path"]) == nm.SDR_ORIGIN_MARKER + "clip.mp4"


def test_sdr_clip_into_sdr_keeps_its_name(tmp_path):
    src = tmp_path / "clip.mp4"
    _sdr_clip(src)
    subprocess.run([nm.ffmpeg_bin(), "-y", "-v", "error", "-i", str(src), "-c:v", "libx264",
                    "-pix_fmt", "yuv422p", "-g", "30", "-c:a", "aac",
                    "-color_trc", "bt709", str(tmp_path / "c2.mp4")], check=True, capture_output=True)
    res = _normalize_sync(str(tmp_path / "c2.mp4"), "sdr_bt709", None)
    assert res["skipped"] is False
    assert res["path"] == str(tmp_path / "c2_normalized_sdr_bt709.mp4")


def test_a_background_conversion_runs_below_the_steps_and_one_that_is_waited_for_does_not(tmp_path, monkeypatch):
    src = tmp_path / "clip.mp4"
    _sdr_clip(src)
    ran, run = [], nm.run
    monkeypatch.setattr(nm, "run", lambda cmd, **kw: ran.append((cmd, kw)) or run(cmd, **kw))

    job = create_job("normalize")
    asyncio.run(run_normalize_job(job, str(src), "hdr_hlg", out=str(tmp_path / "behind.mp4")))
    assert get_job(job)["status"] == "done" and (tmp_path / "behind.mp4").is_file()
    assert _normalize_sync(str(src), "hdr_hlg", str(tmp_path / "waited_for.mp4"))["skipped"] is False

    (behind, behind_kw), (waited_for, waited_for_kw) = ran
    prefix, kw = _behind_the_steps([])
    assert behind[:len(prefix) + 1] == [*prefix, nm.ffmpeg_bin()] and kw.items() <= behind_kw.items()
    assert waited_for[0] == nm.ffmpeg_bin() and "creationflags" not in waited_for_kw


def test_a_conversion_that_fills_the_disk_says_so_and_leaves_nothing(tmp_path, monkeypatch, capsys):
    src = tmp_path / "clip.mp4"
    _sdr_clip(src)
    words = (Path(__file__).parent / "fixtures" / "ffmpeg_full_disk" / "libx265.txt").read_text(encoding="utf-8")

    def run(cmd, **kw):
        Path(cmd[-1]).write_bytes(b"as far as it got")
        return SimpleNamespace(returncode=1, stdout="", stderr=words)

    monkeypatch.setattr(nm, "run", run)
    monkeypatch.setattr(nm, "is_normalized", lambda *_: False)
    there = []      # what lies in the folder when its free space is read for the sentence
    monkeypatch.setattr(nm.disk_space, "free_bytes", lambda folder: there.append(os.listdir(folder)) or 5_000_000)
    with pytest.raises(HTTPException) as refused:
        _normalize_sync(str(src), "sdr_bt709", None)
    assert refused.value.status_code == 507 and refused.value.detail["error"] == "disk_full"
    assert json.loads(capsys.readouterr().err.splitlines()[-1])["error"] == "disk_full"     # a step's or the command line's word

    job = create_job("normalize")
    asyncio.run(run_normalize_job(job, str(src), "sdr_bt709"))
    assert get_job(job)["status"] == "error" and get_job(job)["error"]["message"].startswith("Not enough disk space.")
    assert os.listdir(tmp_path) == ["clip.mp4"] and there and all(names == ["clip.mp4"] for names in there)


@pytest.mark.parametrize("system, chip, argv, kw", [
    ("darwin", "x86_64", ["/usr/sbin/taskpolicy", "-b", "ffmpeg"], {}),         # niceness hardly counts on macOS
    ("darwin", "arm64", ["/usr/bin/nice", "-n", "19", "ffmpeg"], {}),
    ("linux", "x86_64", ["/usr/bin/nice", "-n", "19", "ffmpeg"], {}),
    ("win32", "AMD64", ["ffmpeg"], {"creationflags": 0x4000}),                  # below normal, where the steps are normal
])
def test_how_a_background_conversion_stays_below_the_steps(monkeypatch, system, chip, argv, kw):
    monkeypatch.setattr(sys, "platform", system)
    monkeypatch.setattr(platform, "machine", lambda: chip)
    monkeypatch.setattr(audio_conform, "_nice_bin", lambda: "/usr/bin/nice")
    monkeypatch.setattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0x4000, raising=False)
    assert _behind_the_steps(["ffmpeg"]) == (argv, kw)
