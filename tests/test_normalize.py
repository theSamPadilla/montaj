"""Tests for lib/normalize.py — project-color-space-aware contract.

Audio fast path was removed in the color-space-aware rewrite (audio sample rate
is no longer checked by is_normalized; conformant-video + bad-audio sources are
now is_normalized==True directly and skip normalize entirely; segment encoder
resamples per item at compose time).
"""
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).parent.parent
sys.path.insert(0, str(REPO_ROOT))

import lib.normalize as nm

from lib.normalize import (
    _build_tonemap_vf_to_sdr,
    _run_atomic_encode,
    _sweep_stale_temps,
    _tmp_for,
    is_normalized,
    normalize,
    probe_video,
)
from lib.look import lut_path

from tests.conftest import HAS_FFMPEG  # the ffmpeg the code runs (PV52)
pytestmark = pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")


# ── helpers ───────────────────────────────────────────────────────────────────

def _ffprobe_stream(path, kind="v"):
    """Return the first stream of `kind` ('v' or 'a')."""
    r = subprocess.run(
        ["ffprobe", "-v", "quiet", "-print_format", "json",
         "-show_streams", "-select_streams", kind, str(path)],
        capture_output=True, text=True, timeout=30,
    )
    if r.returncode != 0:
        return None
    streams = json.loads(r.stdout).get("streams", [])
    return streams[0] if streams else None


def _make_conformant_video(path: Path, *, width=1920, height=1080,
                           sample_rate=48000, with_audio=True, duration=2, gop=30):
    """Create a video file with conformant SDR codec/pix_fmt/keyframes; audio per args.

    Uses the h264_metadata bitstream filter to force bt709 transfer tags into
    the bitstream. Without this, lavfi-sourced clips end up with `color_transfer:
    unknown` even when -color_trc bt709 is passed (lavfi color sources don't
    propagate transfer metadata). Real iPhone SDR sources carry these tags.
    """
    cmd = [
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", f"color=red:size={width}x{height}:rate=30:duration={duration}",
    ]
    if with_audio:
        cmd += ["-f", "lavfi", "-i",
                f"sine=frequency=440:sample_rate={sample_rate}:duration={duration}"]
    cmd += [
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "23",
        "-pix_fmt", "yuv420p", "-g", str(gop), "-keyint_min", str(gop), "-sc_threshold", "0",
        "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
        # Force bt709 transfer/primaries/matrix into the bitstream so ffprobe
        # reports them on read-back. h264_metadata=1 means bt709 in the spec.
        "-bsf:v", "h264_metadata=transfer_characteristics=1:colour_primaries=1:matrix_coefficients=1",
    ]
    if with_audio:
        cmd += ["-c:a", "aac", "-ar", str(sample_rate)]
    cmd += [str(path)]
    subprocess.run(cmd, check=True, capture_output=True, timeout=60)


def _make_hdr_like_video(path: Path, *, transfer="smpte2084", duration=2):
    """Create a yuv420p10le clip tagged with HDR color metadata.

    Default produces a PQ (smpte2084) clip; pass transfer='arib-std-b67' for HLG.

    Note: -color_trc alone doesn't make the transfer metadata stick when the
    source is a synthetic lavfi color filter (filter strips color info). The
    libx265 encoder DOES respect x265-params transfer=, which writes the value
    into the bitstream and ffprobe reads it back. So we set both stream-level
    flags AND x265-params to be sure.
    """
    subprocess.run([
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", f"color=red:size=640x360:rate=30:duration={duration}",
        "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=48000:duration={duration}",
        "-c:v", "libx265", "-preset", "ultrafast", "-crf", "28",
        "-pix_fmt", "yuv420p10le",
        "-x265-params", f"transfer={transfer}:colorprim=bt2020:colormatrix=bt2020nc",
        "-color_trc", transfer,
        "-color_primaries", "bt2020",
        "-colorspace", "bt2020nc",
        "-g", "30", "-keyint_min", "30",
        "-c:a", "aac", "-ar", "48000",
        str(path),
    ], check=True, capture_output=True, timeout=60)


# ── is_normalized() with project_color_space ──────────────────────────────────

def test_is_normalized_sdr_source_in_sdr_project(tmp_path):
    """SDR conformant clip in SDR project → is_normalized==True (no transcode)."""
    src = tmp_path / "sdr.mp4"
    _make_conformant_video(src)
    info = probe_video(str(src))
    assert info is not None
    assert is_normalized(str(src), info, "sdr_bt709") is True


def test_is_normalized_hlg_source_in_hlg_project(tmp_path):
    """iPhone HDR HLG clip in HLG project must pass — no transcode needed."""
    src = tmp_path / "hlg.mp4"
    _make_hdr_like_video(src, transfer="arib-std-b67")
    info = probe_video(str(src))
    assert info is not None
    # Source is yuv420p10le + arib-std-b67 → conformant for hdr_hlg.
    assert is_normalized(str(src), info, "hdr_hlg") is True


def test_is_normalized_hlg_source_in_sdr_project(tmp_path):
    """HLG clip in SDR project must fail — tonemap needed."""
    src = tmp_path / "hlg.mp4"
    _make_hdr_like_video(src, transfer="arib-std-b67")
    info = probe_video(str(src))
    assert info is not None
    assert is_normalized(str(src), info, "sdr_bt709") is False


def test_is_normalized_sdr_source_in_hlg_project(tmp_path):
    """SDR clip in HLG project must fail — inverse-stretch needed."""
    src = tmp_path / "sdr.mp4"
    _make_conformant_video(src)
    info = probe_video(str(src))
    assert info is not None
    assert is_normalized(str(src), info, "hdr_hlg") is False


def test_is_normalized_pq_source_in_hlg_project(tmp_path):
    """PQ clip in HLG project must fail — HDR cross-conversion needed."""
    src = tmp_path / "pq.mp4"
    _make_hdr_like_video(src, transfer="smpte2084")
    info = probe_video(str(src))
    assert info is not None
    # Same pix_fmt (yuv420p10le) but different transfer (smpte2084 vs arib-std-b67).
    assert is_normalized(str(src), info, "hdr_hlg") is False


def test_is_normalized_pq_source_in_pq_project(tmp_path):
    """PQ clip in PQ project must pass — no transcode."""
    src = tmp_path / "pq.mp4"
    _make_hdr_like_video(src, transfer="smpte2084")
    info = probe_video(str(src))
    assert info is not None
    assert is_normalized(str(src), info, "hdr_pq") is True


def test_is_normalized_long_gop_sdr_source_is_conformant(tmp_path):
    """A 5 s keyframe interval is conformant, so normalize leaves it alone.
    Every consumer that cuts a source transcodes, and a transcode's input seek
    is frame-exact on any GOP (render test long-gop-seek.integration.test.mjs).
    The old 2 s rule re-encoded a 4K60 screen recording (4.17 s GOP) for 83 s
    at import."""
    src = tmp_path / "long_gop.mp4"
    out = tmp_path / "out.mp4"
    _make_conformant_video(src, width=640, height=360, duration=12, gop=150)
    info = probe_video(str(src))
    assert info is not None
    assert 4.9 < info["max_keyframe_interval"] < 5.1
    assert is_normalized(str(src), info, "sdr_bt709") is True
    assert normalize(str(src), str(out), "sdr_bt709", info=info) == str(src)
    assert not out.exists()


@pytest.mark.parametrize("interval, conformant", [
    (1.0, True), (4.17, True), (nm.MAX_KEYFRAME_INTERVAL_S, True),
    (nm.MAX_KEYFRAME_INTERVAL_S + 0.01, False),
    # The probe's "no interval found", e.g. a longer file with one keyframe.
    (999, False),
])
def test_is_normalized_keyframe_interval_bound(interval, conformant):
    """Past MAX_KEYFRAME_INTERVAL_S every seek would decode from too far back,
    so such a source is still re-encoded; up to it, it is used as is."""
    info = {"color_transfer": "bt709", "pix_fmt": "yuv420p", "max_keyframe_interval": interval}
    assert is_normalized("x.mp4", info, "sdr_bt709") is conformant


def _one_keyframe(ticks=range(0, 6 * 15360, 512), length=6 * 15360, *, tick="1/15360", container="mov,mp4,m4a,3gp,3g2,mj2", keys=(0,)):
    """What ffprobe says of an MP4 of 6 s and 30 pictures a second whose first picture is its only keyframe, or of one that differs."""
    packets = [{"pts": t, "flags": "K__" if i in keys else "___"} for i, t in enumerate(ticks)]
    return {"packets": [{k: v for k, v in p.items() if v is not None} for p in packets],
            "streams": [{"time_base": tick, **({} if length is None else {"duration_ts": length})}], "format": {"format_name": container}}


def _probed(monkeypatch, found, returncode=0):
    """What _probe_max_keyframe_interval makes of a file in which ffprobe finds one keyframe, and then `found`."""
    answers = ["0.000000,K__\n0.033333,___\n", found if isinstance(found, str) else json.dumps(found)]
    monkeypatch.setattr(nm.subprocess, "run", lambda cmd, **_kw: subprocess.CompletedProcess(cmd, returncode, answers.pop(0), ""))
    return nm._probe_max_keyframe_interval("clip.mp4")


@pytest.mark.parametrize("found, want", [
    (_one_keyframe(), 6.0),
    # In the order of the file, with B-frames, and one picture left out.
    (_one_keyframe([0, 2048, 1024, 512, 4096, 3072, 2560], 4608), 0.3),
    # 23.976 and 29.97 a second, exactly; 25 a second in whole milliseconds, which is exact too.
    (_one_keyframe(range(0, 1001 * 144, 1001), 1001 * 144, tick="1/24000"), 6.006),
    (_one_keyframe(range(0, 3003 * 90, 3003), 3003 * 90, tick="1/90000"), 3.003),
    (_one_keyframe(range(0, 5000, 40), 5000, tick="1/1000"), 5.0),
    (_one_keyframe(range(0, 1000), 1000, tick="1/1000"), 1.0),      # 1,000 a second: even steps, however small
    # Trimmed without encoding: a seek still decodes the 2 s from before its start.
    (_one_keyframe(range(-2 * 15360, 4 * 15360, 512), 4 * 15360), 6.0),
    # Its first picture comes late, or its header counts one picture more or less.
    (_one_keyframe(range(1024, 1024 + 6 * 15360, 512)), 6.0),
    (_one_keyframe(length=6 * 15360 + 512), 6 + 1 / 30),
    (_one_keyframe(length=6 * 15360 - 512), 6.0),
    (_one_keyframe(range(0, 10 * 15360, 512), 10 * 15360), 10.0),
])
def test_a_short_clip_with_one_keyframe_has_its_length_for_an_interval(monkeypatch, found, want):
    assert _probed(monkeypatch, found) == pytest.approx(want)


@pytest.mark.parametrize("found", [
    _one_keyframe(container="matroska,webm"), _one_keyframe(container="mpegts"), _one_keyframe(container="avi"),
    # An MP4 that was an MKV: 30 a second in whole milliseconds. 23.976 in ticks of 1/90000, an uneven recording.
    _one_keyframe([0, 33, 67, 100, 133, 167], 200, tick="1/1000"),
    _one_keyframe([0, 3754, 7508, 11261, 15015], 18769, tick="1/90000"),
    _one_keyframe([0, 512, 1030, 1536], 2048),
    # A stray picture 1 ms after another: every step is a multiple of that. All pictures at one time.
    _one_keyframe([0, 40, 41, 80], 81, tick="1/1000"), _one_keyframe([0, 0], 0),
    # The header says more than the pictures (cut off, a long gap, longer than the window) or less.
    _one_keyframe(range(0, 2 * 15360, 512)), _one_keyframe([0, 512], 12 * 15360),
    _one_keyframe(range(0, 10 * 15360, 512), 60 * 15360), _one_keyframe(range(0, 10 * 15360, 512), 5 * 15360),
    _one_keyframe(range(100 * 15360, 110 * 15360, 512), 60 * 15360), _one_keyframe(length=None),
    # No keyframe at the start, a second one without a time, two pictures at one time, one picture alone, none.
    _one_keyframe(keys=(1,)), _one_keyframe([0, None, 1024], 1536, keys=(0, 1)), _one_keyframe([0, 0, 512], 1024),
    _one_keyframe([0], 512), _one_keyframe([], 0), {}, "",
])
def test_any_other_file_with_one_keyframe_has_none(monkeypatch, found):
    assert _probed(monkeypatch, found) == 999


def test_keyframe_interval_of_a_file_without_keyframes_or_unreadable(monkeypatch):
    assert _probed(monkeypatch, _one_keyframe(), returncode=1) == 999
    monkeypatch.setattr(nm.subprocess, "run", lambda cmd, **_kw: subprocess.CompletedProcess(cmd, 0, "0.000000,___\n", ""))
    assert nm._probe_max_keyframe_interval("clip.mp4") == 999


@pytest.mark.parametrize("codec", [
    ["-c:v", "libx264", "-bf", "3", "-g", "9999", "-sc_threshold", "0"],
    ["-c:v", "libx264", "-bf", "0", "-g", "9999", "-sc_threshold", "0"],
    ["-c:v", "libx265", "-x265-params", "log-level=error:keyint=-1:scenecut=0"],
])
def test_a_short_clip_with_one_keyframe_is_used_as_is(tmp_path, codec):
    """A seek in it decodes no more than the clip. It used to be re-encoded in
    full: a second file, one more loss, seconds of work for a 5 s clip."""
    src, out = tmp_path / "short.mp4", tmp_path / "out.mp4"
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=5",
                    *codec, "-pix_fmt", "yuv420p", str(src)], check=True, capture_output=True, timeout=60)
    info = probe_video(str(src))
    assert info["max_keyframe_interval"] == pytest.approx(5.0, abs=0.01)
    assert normalize(str(src), str(out), "sdr_bt709", info=info) == str(src)
    assert [p.name for p in tmp_path.iterdir()] == ["short.mp4"]


def test_keyframe_bound_fits_the_probe_window():
    """The probe reads only its window, so it cannot measure an interval
    longer than that: a bound past it would be unreachable."""
    assert nm.MAX_KEYFRAME_INTERVAL_S <= nm.KEYFRAME_PROBE_WINDOW_S


def test_is_normalized_audio_rate_no_longer_checked(tmp_path):
    """Conformant SDR video with 44.1kHz audio is_normalized==True under the
    new contract (audio resampled at compose time)."""
    src = tmp_path / "sdr_44k.mp4"
    _make_conformant_video(src, sample_rate=44100)
    info = probe_video(str(src))
    assert info is not None
    # Was False under the old contract (audio rate checked); now True.
    assert is_normalized(str(src), info, "sdr_bt709") is True


def test_is_normalized_ignores_resolution(tmp_path):
    """Resolution is preserved through the pipeline — not checked here."""
    src = tmp_path / "4k.mp4"
    _make_conformant_video(src, width=3840, height=2160)
    info = probe_video(str(src))
    assert info is not None
    assert is_normalized(str(src), info, "sdr_bt709") is True


# ── rotation / display dimensions ─────────────────────────────────────────────
# Note: ffmpeg 8.x doesn't write displaymatrix side_data when encoding fresh
# clips from lavfi sources (`-metadata:s:v:0 rotate=...` silently no-ops on the
# write path; `-display_rotation` is input-only). Real iPhone vertical clips
# carry the metadata because the iPhone writes it directly. To test the
# rotation-aware logic without depending on a real iPhone fixture, we
# monkeypatch _probe_rotation to return the value we want and assert the swap
# behavior in probe_video. This is more robust than fighting the ffmpeg muxer.


def test_probe_video_reports_rotation_zero_when_unrotated(tmp_path):
    """Plain SDR clip → rotation=0, display dims = stored dims."""
    src = tmp_path / "plain.mp4"
    _make_conformant_video(src, width=1920, height=1080)
    info = probe_video(str(src))
    assert info is not None
    assert info["rotation"] == 0
    assert info["width"] == 1920
    assert info["height"] == 1080
    assert info["display_width"] == 1920
    assert info["display_height"] == 1080


def make_iphone_like_vfr_clip(path: Path) -> str:
    """A real clip with an iPhone's two traps, no fixture file needed: frames on a 120 time base at about 30 fps
    (every 4th frame of a 120 fps source, plus two early ones off the grid), so ffprobe reports r_frame_rate 120/1
    while avg_frame_rate is ~30.3 (one off-grid frame was not enough: ffprobe then guessed 30/1), and a display matrix rotating 320x180 to 180x320 (a remux, since
    -display_rotation is an input option). Measured on an iPhone 17 Pro clip, 2026-10-14: r_frame_rate 120/1,
    avg_frame_rate 10020/337 (29.7 fps), rotation -90."""
    from tests.conftest import FFMPEG_BIN
    raw = path.with_name(path.stem + "_raw.mp4")
    subprocess.run([FFMPEG_BIN, "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=120", "-t", "8",
                    "-vf", "select='not(mod(n\\,4))+eq(n\\,1)+eq(n\\,5)'", "-fps_mode", "passthrough",
                    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-video_track_timescale", "600",
                    str(raw)], check=True)
    subprocess.run([FFMPEG_BIN, "-y", "-v", "error", "-display_rotation", "90", "-i", str(raw), "-c", "copy", str(path)],
                   check=True)
    return str(path)


def test_probe_video_reads_the_real_rate_and_the_rotation_of_an_iphone_like_clip(tmp_path):
    """r_frame_rate is a timestamp base (120/1 here); the clip's rate is avg_frame_rate (~30). The rotation is real
    side data, not a monkeypatch."""
    info = probe_video(make_iphone_like_vfr_clip(tmp_path / "iphone.mp4"))
    assert info["r_frame_rate"] == "120/1", "the fixture must reproduce the trap"
    assert info["frame_rate"] == info["avg_frame_rate"]
    assert info["fps"] == 30
    assert info["rotation"] == 90
    assert (info["display_width"], info["display_height"]) == (180, 320)


def test_probe_video_swaps_dims_for_rotation_minus_90(tmp_path, monkeypatch):
    """Stored 1920×1080 + rotation=-90 → display 1080×1920 (iPhone vertical case).

    Monkeypatches _probe_rotation since synthetic ffmpeg fixtures can't carry
    displaymatrix side_data through the write path; the swap logic itself is
    the load-bearing code under test, and probe_rotation is exercised separately
    against the real iPhone clips listed in test_init's smart-detect tests.
    """
    src = tmp_path / "vert.mp4"
    _make_conformant_video(src, width=1920, height=1080)
    import lib.normalize as nm
    monkeypatch.setattr(nm, "_probe_rotation", lambda _path: -90)
    info = probe_video(str(src))
    assert info is not None
    assert info["rotation"] == -90
    assert info["width"] == 1920
    assert info["height"] == 1080
    assert info["display_width"] == 1080
    assert info["display_height"] == 1920


def test_probe_video_swaps_dims_for_rotation_plus_270(tmp_path, monkeypatch):
    """+270 also swaps (mod 180 = 90)."""
    src = tmp_path / "rot270.mp4"
    _make_conformant_video(src, width=1920, height=1080)
    import lib.normalize as nm
    monkeypatch.setattr(nm, "_probe_rotation", lambda _path: 270)
    info = probe_video(str(src))
    assert info is not None
    assert info["display_width"] == 1080
    assert info["display_height"] == 1920


def test_probe_video_does_not_swap_for_rotation_180(tmp_path, monkeypatch):
    """180° rotation does NOT swap W/H — only ±90/±270 do."""
    src = tmp_path / "rot180.mp4"
    _make_conformant_video(src, width=1920, height=1080)
    import lib.normalize as nm
    monkeypatch.setattr(nm, "_probe_rotation", lambda _path: 180)
    info = probe_video(str(src))
    assert info is not None
    assert info["rotation"] == 180
    assert info["display_width"] == 1920
    assert info["display_height"] == 1080


# ── creation time (footage-bin "Date created" sort) ───────────────────────────


def test_probe_video_reads_container_creation_time(tmp_path):
    """A container `creation_time` tag is surfaced as info['creation_time'].

    Baked in via `-metadata creation_time=...` (writes format.tags.creation_time,
    the same field iPhone/camera footage carries) so the format_tags read-back
    path is exercised end to end.
    """
    src = tmp_path / "stamped.mp4"
    _make_conformant_video(src, width=640, height=360)
    stamped = tmp_path / "stamped_meta.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-i", str(src), "-c", "copy",
         "-metadata", "creation_time=2024-06-15T12:00:00.000000Z", str(stamped)],
        check=True, capture_output=True, timeout=60,
    )
    info = probe_video(str(stamped))
    assert info is not None
    # ffprobe may trim trailing precision; the instant must round-trip.
    assert info["creation_time"] is not None
    assert info["creation_time"].startswith("2024-06-15T12:00:00")


def test_probe_video_creation_time_none_when_zeroed(tmp_path, monkeypatch):
    """The zeroed placeholder some encoders emit is dropped to None, not sorted
    as the epoch. Crafted via a stubbed ffprobe payload so the guard is proven
    independent of which encoder produced the file."""
    import lib.normalize as nm
    real_run = subprocess.run

    def fake_run(cmd, *a, **k):
        if "format_tags=creation_time" in " ".join(cmd):
            class R:
                returncode = 0
                stdout = json.dumps({
                    "streams": [{"codec_type": "video", "codec_name": "h264",
                                 "width": 640, "height": 360, "pix_fmt": "yuv420p",
                                 "r_frame_rate": "30/1"}],
                    "format": {"tags": {"creation_time": "0000-00-00T00:00:00.000000Z"}},
                })
            return R()
        return real_run(cmd, *a, **k)

    monkeypatch.setattr(subprocess, "run", fake_run)
    monkeypatch.setattr(nm, "_probe_rotation", lambda _path: 0)
    monkeypatch.setattr(nm, "_probe_max_keyframe_interval", lambda _path: 1)
    info = probe_video("/does/not/matter.mp4")
    assert info is not None
    assert info["creation_time"] is None


# ── normalize() emits the project's working format ────────────────────────────

def test_normalize_skips_when_already_conformant(tmp_path):
    """SDR conformant clip in SDR project → normalize returns input path unchanged."""
    src = tmp_path / "sdr.mp4"
    out = tmp_path / "out.mp4"
    _make_conformant_video(src)
    result = normalize(str(src), str(out), "sdr_bt709")
    # Returns the input path; output file does not get created.
    assert result == str(src)
    assert not out.exists()


def test_normalize_hlg_to_sdr_uses_tonemap(tmp_path):
    """Normalize HLG → SDR runs the zscale tonemap chain; output is yuv420p bt709."""
    src = tmp_path / "hlg.mp4"
    out = tmp_path / "out.mp4"
    _make_hdr_like_video(src, transfer="arib-std-b67")
    normalize(str(src), str(out), "sdr_bt709")
    assert out.exists()
    v = _ffprobe_stream(out, "v")
    assert v.get("pix_fmt") == "yuv420p"
    assert v.get("color_transfer") not in ("smpte2084", "arib-std-b67"), \
        f"output is still HDR-tagged: {v.get('color_transfer')!r}"


def test_normalize_sdr_to_sdr_pix_fmt_only(tmp_path):
    """Normalize SDR yuv422p → SDR project: pix_fmt conversion only, no color filter."""
    src = tmp_path / "sdr422.mp4"
    out = tmp_path / "out.mp4"
    subprocess.run([
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", "color=red:size=1280x720:rate=30:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv422p",
        "-g", "30", "-keyint_min", "30",
        "-c:a", "aac", "-ar", "48000",
        str(src),
    ], check=True, capture_output=True, timeout=60)
    normalize(str(src), str(out), "sdr_bt709")
    assert out.exists()
    v = _ffprobe_stream(out, "v")
    assert v.get("pix_fmt") == "yuv420p"


def test_normalize_emits_libx265_for_hdr_project(tmp_path):
    """When project_color_space is HDR HLG, normalize emits HEVC + yuv420p10le."""
    src = tmp_path / "sdr.mp4"
    out = tmp_path / "out.mp4"
    _make_conformant_video(src)
    normalize(str(src), str(out), "hdr_hlg")
    assert out.exists()
    v = _ffprobe_stream(out, "v")
    assert v.get("codec_name") == "hevc"
    assert v.get("pix_fmt") == "yuv420p10le"
    # arib-std-b67 is HLG transfer
    assert v.get("color_transfer") == "arib-std-b67"


def test_normalize_preserves_source_resolution(tmp_path):
    """Source resolution must be preserved through normalize()."""
    src = tmp_path / "src4k.mp4"
    out = tmp_path / "out4k.mp4"
    # Use yuv422p to force a re-encode (yuv422p ≠ yuv420p)
    subprocess.run([
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", "color=red:size=3840x2160:rate=30:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv422p",
        "-g", "30", "-keyint_min", "30",
        "-c:a", "aac", "-ar", "48000",
        str(src),
    ], check=True, capture_output=True, timeout=60)
    normalize(str(src), str(out), "sdr_bt709")
    assert out.exists()
    v = _ffprobe_stream(out, "v")
    assert v.get("width") == 3840
    assert v.get("height") == 2160
    assert v.get("pix_fmt") == "yuv420p"


# ── atomic write: a failed/interrupted encode never poisons the cache path ─────
#
# Regression for the corrupt `*_normalized_<cs>.mp4` cache that crashed renders
# with "Invalid NAL unit size" / "missing picture in access unit": a killed or
# concurrent ffmpeg run used to write its bytes straight to the final cache path,
# leaving a half-written file that downstream consumers trusted. normalize() now
# writes to a per-pid temp and os.replace()s it onto the cache only on success.
# These exercise the helper directly (no ffmpeg needed) so they're fast and
# deterministic.

class _FakeCompleted:
    def __init__(self, returncode, stderr=""):
        self.returncode = returncode
        self.stderr = stderr


def test_run_atomic_encode_success_replaces(tmp_path, monkeypatch):
    out = tmp_path / "cache.mp4"
    tmp = _tmp_for(str(out))

    def fake_run(cmd, **kw):
        with open(tmp, "w") as f:
            f.write("good-bytes")
        return _FakeCompleted(0)

    monkeypatch.setattr(nm, "run", fake_run)
    _run_atomic_encode(["ffmpeg"], tmp, str(out), label="x")
    assert out.read_text() == "good-bytes"
    assert not list(tmp_path.glob("*.tmp.*"))  # temp cleaned up


def test_run_atomic_encode_failure_leaves_no_cache(tmp_path, monkeypatch):
    """ffmpeg exits non-zero after writing a partial file → cache path stays absent."""
    out = tmp_path / "cache.mp4"
    tmp = _tmp_for(str(out))

    def fake_run(cmd, **kw):
        with open(tmp, "w") as f:
            f.write("half-written-garbage")  # the corruption we used to ship
        return _FakeCompleted(1, "ffmpeg boom")

    monkeypatch.setattr(nm, "run", fake_run)
    with pytest.raises(SystemExit):
        _run_atomic_encode(["ffmpeg"], tmp, str(out), label="x")
    assert not out.exists()                   # the cache was never poisoned
    assert not list(tmp_path.glob("*.tmp.*")) # partial temp dropped


def test_run_atomic_encode_failure_preserves_prior_good_cache(tmp_path, monkeypatch):
    """A failed re-encode must not destroy an existing good cache."""
    out = tmp_path / "cache.mp4"
    out.write_text("previous-good")
    tmp = _tmp_for(str(out))

    def fake_run(cmd, **kw):
        with open(tmp, "w") as f:
            f.write("partial")
        return _FakeCompleted(1, "boom")

    monkeypatch.setattr(nm, "run", fake_run)
    with pytest.raises(SystemExit):
        _run_atomic_encode(["ffmpeg"], tmp, str(out), label="x")
    assert out.read_text() == "previous-good"
    assert not list(tmp_path.glob("*.tmp.*"))


def test_run_atomic_encode_timeout_leaves_no_cache(tmp_path, monkeypatch):
    """A killed (timed-out) encode leaves only an orphan temp, never the cache file."""
    out = tmp_path / "cache.mp4"
    tmp = _tmp_for(str(out))

    def fake_run(cmd, **kw):
        with open(tmp, "w") as f:
            f.write("partial-on-kill")
        raise subprocess.TimeoutExpired(cmd, 600)

    monkeypatch.setattr(nm, "run", fake_run)
    with pytest.raises(subprocess.TimeoutExpired):
        _run_atomic_encode(["ffmpeg"], tmp, str(out), label="x")
    assert not out.exists()
    assert not list(tmp_path.glob("*.tmp.*"))


# Stands in for ffmpeg: writes its output in {n} pieces, one each 0.6 s, then goes on as {then}. The limit in these tests
# is 2 s: longer than one piece (and Python's start), shorter than all of them.
_PIECES = ("import sys, time\n"
           "for i in range({n}):\n"
           "    time.sleep(0.6)\n"
           "    with open(sys.argv[1], 'ab') as f: f.write(b'x' * 1000)\n"
           "{then}")


def _encode_in_pieces(tmp_path, monkeypatch, n, then="", limit=2):
    import common
    monkeypatch.setattr(common, "LOOK_S", 0.05)
    out = tmp_path / "clip" / "cache.mp4"
    out.parent.mkdir()
    tmp = _tmp_for(str(out))
    return out, lambda: _run_atomic_encode([sys.executable, "-c", _PIECES.format(n=n, then=then), tmp], tmp, str(out),
                                           label="x", timeout=limit)


def test_run_atomic_encode_that_keeps_writing_outlives_its_limit(tmp_path, monkeypatch):
    """A long clip on a slow computer: the encode takes longer than the limit and stands still for none of it."""
    out, encode = _encode_in_pieces(tmp_path, monkeypatch, n=5)
    t = time.monotonic()
    encode()
    assert time.monotonic() - t > 2.5
    assert out.stat().st_size == 5000
    assert os.listdir(out.parent) == ["cache.mp4"]


def test_run_atomic_encode_is_stopped_when_it_stands_still(tmp_path, monkeypatch):
    out, encode = _encode_in_pieces(tmp_path, monkeypatch, n=2, then="time.sleep(60)")
    t = time.monotonic()
    with pytest.raises(subprocess.TimeoutExpired):
        encode()
    assert time.monotonic() - t < 30
    assert os.listdir(out.parent) == []


@pytest.mark.parametrize("platform, behind", [("win32", 4 * 3600), ("darwin", 600)])
def test_an_encode_behind_everything_else_may_stand_still_for_hours_on_windows(tmp_path, monkeypatch, platform, behind):
    """There it gets no processor at all while an export keeps them busy. Stopped after ten minutes, it was final: the
    clip was never converted. Elsewhere it goes on slowly, and one that stands still is stuck."""
    limits = []
    out = tmp_path / "cache.mp4"
    tmp = _tmp_for(str(out))

    def fake_run(cmd, *, timeout, **kw):
        limits.append(timeout)
        Path(tmp).write_bytes(b"x")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(nm, "run", fake_run)
    monkeypatch.setattr(sys, "platform", platform)
    _run_atomic_encode(["ffmpeg"], tmp, str(out), label="x")
    _run_atomic_encode(["ffmpeg"], tmp, str(out), label="x", priority=lambda cmd: (cmd, {}))
    assert limits == [600, behind]


@pytest.mark.skipif(os.name != "posix", reason="the app ends serve's whole tree on Windows")
@pytest.mark.parametrize("behind", [False, True])
def test_an_encode_ends_with_the_process_that_runs_it(tmp_path, behind):
    """The app kills a serve that does not stop at once. Its encode went on for minutes, for a temp nobody renames, and
    beside the one the next serve starts. `behind`: at a background conversion's priority."""
    from tests.test_common import processes_with
    serve = ("import sys\n"
             "from lib.normalize import _run_atomic_encode\n"
             "from serve.routes.steps import _behind_the_steps\n"
             "tmp, out, behind = sys.argv[1:]\n"
             "_run_atomic_encode([sys.executable, '-c', 'import sys, time; open(sys.argv[1], \"w\"); time.sleep(60)', tmp], tmp, out,\n"
             "                   label='x', priority=_behind_the_steps if behind else None)\n")
    tmp = tmp_path / "encode.tmp"
    proc = subprocess.Popen([sys.executable, "-c", serve, str(tmp), str(tmp_path / "out.mp4"), "yes" if behind else ""],
                            cwd=REPO_ROOT)
    try:
        while not tmp.exists():
            assert proc.poll() is None
            time.sleep(0.05)
    finally:
        proc.kill()
        proc.wait()
    assert processes_with(str(tmp)) == []


def test_run_atomic_encode_that_moves_its_index_does_not_stand_still(tmp_path, monkeypatch):
    """ffmpeg's +faststart writes a finished file once more to put the index first. The size stays the same."""
    again = ("for i in range(5):\n"
             "    time.sleep(0.6)\n"
             "    with open(sys.argv[1], 'r+b') as f: f.write(b'y' * 1000)\n")
    out, encode = _encode_in_pieces(tmp_path, monkeypatch, n=1, then=again)
    encode()
    assert out.read_bytes() == b"y" * 1000


@pytest.mark.skipif(sys.platform == "win32", reason="Windows keeps a folder while a file in it is being written")
def test_run_atomic_encode_ends_when_its_folder_is_gone(tmp_path, monkeypatch):
    """Deleting a project renames its folder away first (serve _retire_project_dir)."""
    gone = "import os; os.rename(os.path.dirname(sys.argv[1]), os.path.dirname(sys.argv[1]) + '-deleted'); time.sleep(60)"
    out, encode = _encode_in_pieces(tmp_path, monkeypatch, n=1, then=gone, limit=45)
    t = time.monotonic()
    with pytest.raises(FileNotFoundError):
        encode()
    assert time.monotonic() - t < 30        # at the next look, not at the limit
    assert not out.parent.exists()


def test_sweep_stale_temps_reaps_dead_keeps_live_and_own(tmp_path):
    """Sweep reaps temps from dead pids but never our own or a live sibling's."""
    out = tmp_path / "cache.mp4"

    # A definitely-dead pid: spawn `true`, reap it, then reuse its (now-free) pid.
    p = subprocess.Popen(["true"])
    p.wait()
    dead_pid = p.pid

    dead_temp = tmp_path / f"cache.mp4.tmp.{dead_pid}.mp4"
    own_temp = tmp_path / f"cache.mp4.tmp.{os.getpid()}.mp4"
    unparseable = tmp_path / "cache.mp4.tmp.notapid.mp4"
    for f in (dead_temp, own_temp, unparseable):
        f.write_text("x")

    _sweep_stale_temps(str(out))

    assert not dead_temp.exists()    # orphan from a dead encode → reaped
    assert own_temp.exists()         # our own in-progress temp → preserved
    assert unparseable.exists()      # non-pid suffix → left alone


# ── Vivid LUT tonemap chain (SP6b decision 8) ──────────────────────────────────
#
# The production chain is verbatim per decision 8a: `zscale=matrixin=2020_ncl:
# rangein=limited:range=full,format=rgb48le,lut3d=file=<cube>:interp=tetrahedral`.
# The `format=rgb48le` pin BEFORE `lut3d` is load-bearing — without it ffmpeg
# feeds 8-bit into the LUT and quantizes. These tests assert the built filter
# string directly (no ffmpeg run needed) so they're fast and deterministic;
# see the `slow`-marked functional tests below for an end-to-end ffprobe check.

def test_tonemap_hlg_arm_pins_rgb48le_before_lut3d(monkeypatch):
    """Decision-8a regression: format=rgb48le must land before lut3d."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    vf, used_fallback = _build_tonemap_vf_to_sdr("hdr_hlg")
    assert used_fallback is False
    assert vf.index("format=rgb48le") < vf.index("lut3d=")


def test_tonemap_hlg_arm_uses_tetrahedral_interp(monkeypatch):
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    vf, _ = _build_tonemap_vf_to_sdr("hdr_hlg")
    assert "interp=tetrahedral" in vf


def test_tonemap_hlg_arm_uses_manifest_default_lut(monkeypatch):
    """The LUT file referenced is the manifest's default cube via lib/look.py."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    vf, _ = _build_tonemap_vf_to_sdr("hdr_hlg")
    assert f"lut3d=file={lut_path()}:interp=tetrahedral" in vf


def test_tonemap_hlg_arm_has_no_pq_prestep(monkeypatch):
    """HLG is the LUT's native input — no PQ→HLG pre-step should be added."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    vf, _ = _build_tonemap_vf_to_sdr("hdr_hlg")
    assert "smpte2084" not in vf
    assert not vf.startswith("zscale=tin=")


def test_tonemap_pq_arm_prepends_pq_to_hlg_prestep(monkeypatch):
    """PQ sources need a PQ→HLG pre-step (at the LUT's design white of 1000 nit)
    before the shared LUT chain — the LUT itself is graded for HLG input."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    vf, used_fallback = _build_tonemap_vf_to_sdr("hdr_pq")
    assert used_fallback is False
    assert vf.startswith("zscale=tin=smpte2084:t=arib-std-b67:npl=1000,")
    assert vf.index("tin=smpte2084") < vf.index("lut3d=")


def test_tonemap_yuv709_tag_appended_after_lut(monkeypatch):
    """After the LUT the pixels are full-range RGB; the trailing zscale tags
    them back to limited-range Rec.709 YUV for the encoder.

    t=/m=/p= must all be explicit here (not just r=/rin=): zscale only
    overrides an axis it's given, and an omitted axis passes the frame's
    existing tag through — which then wins over the blanket
    -color_trc/-color_primaries/-colorspace output flags. Regression for a
    real bug caught by the ffprobe functional tests below: without t=/p=
    here, HDR→SDR outputs kept reporting the source's HDR transfer/primaries."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    vf, _ = _build_tonemap_vf_to_sdr("hdr_hlg")
    assert vf.endswith(
        "zscale=tin=bt709:t=bt709:pin=bt709:p=bt709:m=bt709:rin=full:r=tv"
    )
    assert vf.index("lut3d=") < vf.rindex("zscale=tin=bt709")


def test_tonemap_trailing_zscale_pins_its_input_as_bt709(monkeypatch):
    """The trailing zscale must RETAG, never re-convert.

    zscale converts to the axes it is given, starting from whatever the frame
    is tagged. Post-LUT frames still carry the source's HDR tags, so a bare
    `t=bt709:p=bt709` re-ran HLG→709 and BT.2020→709 over already-tone-mapped
    pixels: highlights clipped per channel and hue shifted (warm wall → pure
    yellow, window → cyan). Every vivid1 proxy and every derived SDR export
    shipped that way until it was caught by eye in the editor.

    `tin=`/`pin=` declare the post-LUT truth, collapsing both conversions to
    no-ops. This is a string-level guard; the pixel-level one lives in
    tests/test_vivid_acceptance.py."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    for src in ("hdr_hlg", "hdr_pq"):
        vf, _ = _build_tonemap_vf_to_sdr(src)
        tail = vf[vf.rindex("zscale="):]
        assert "tin=bt709" in tail, f"{src}: trailing zscale must pin tin=bt709"
        assert "pin=bt709" in tail, f"{src}: trailing zscale must pin pin=bt709"


def test_tonemap_fallback_when_zscale_missing(monkeypatch):
    """No zscale → today's bare Hable tonemap fallback, loudly warned by callers."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: False)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    vf, used_fallback = _build_tonemap_vf_to_sdr("hdr_hlg")
    assert used_fallback is True
    assert vf == "format=p010le,tonemap=hable:desat=0"


def test_tonemap_fallback_when_lut3d_missing(monkeypatch):
    """zscale present but no lut3d → same fallback (can't run the LUT chain)."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: False)
    vf, used_fallback = _build_tonemap_vf_to_sdr("hdr_hlg")
    assert used_fallback is True
    assert vf == "format=p010le,tonemap=hable:desat=0"


def test_tonemap_fallback_pq_arm_same_as_hlg(monkeypatch):
    """Fallback path doesn't distinguish HLG/PQ — both degrade the same way."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: False)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: False)
    vf, used_fallback = _build_tonemap_vf_to_sdr("hdr_pq")
    assert used_fallback is True
    assert vf == "format=p010le,tonemap=hable:desat=0"


def test_has_zscale_is_memoized(monkeypatch):
    """_has_zscale must not re-spawn ffmpeg on every call."""
    calls = []
    real_run = subprocess.run

    def counting_run(cmd, **kw):
        calls.append(cmd)
        return real_run(cmd, **kw)

    monkeypatch.setattr(nm.subprocess, "run", counting_run)
    nm._has_zscale.cache_clear()
    nm._has_zscale()
    nm._has_zscale()
    nm._has_zscale()
    assert len(calls) == 1
    nm._has_zscale.cache_clear()


def test_has_lut3d_is_memoized(monkeypatch):
    """_has_lut3d must not re-spawn ffmpeg on every call."""
    calls = []
    real_run = subprocess.run

    def counting_run(cmd, **kw):
        calls.append(cmd)
        return real_run(cmd, **kw)

    monkeypatch.setattr(nm.subprocess, "run", counting_run)
    nm._has_lut3d.cache_clear()
    nm._has_lut3d()
    nm._has_lut3d()
    assert len(calls) == 1
    nm._has_lut3d.cache_clear()


# ── Denoise pairing with the master tonemap arm (SP6b decision 8b) ────────────
#
# The Vivid curve brightens midtones, which measurably amplifies iPhone shadow
# noise. Master creation (HDR→SDR normalize) pairs the curve with a light
# source-domain denoise (hqdn3d=1.5:1.5:3:3), prepended ahead of the conversion
# chain so it runs before the curve amplifies. It must NOT appear in: the hable
# fallback arm (degraded-capability path, no curve to amplify), proxy encodes
# (proxies inherit the master's pixels or tone-map separately at proxy quality),
# or SDR-source conformance runs (no curve → no amplification → no denoise).

def _minimal_info(color_transfer, *, codec="hevc", pix_fmt="yuv420p10le", has_audio=True):
    """Bare info dict shape _build_ffmpeg_cmd needs — no real probe required
    for these filter-string-assembly tests."""
    return {
        "codec": codec,
        "pix_fmt": pix_fmt,
        "color_transfer": color_transfer,
        "fps": 30,
        "has_audio": has_audio,
    }


def _vf_from_cmd(cmd):
    return cmd[cmd.index("-vf") + 1]


def test_denoise_prepended_in_master_hdr_to_sdr_tonemap_arm(monkeypatch):
    """Real LUT chain (not the fallback): hqdn3d lands source-domain, BEFORE
    the tonemap/LUT chain in the -vf assembly."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    info = _minimal_info("arib-std-b67")
    cmd, used_fallback = nm._build_ffmpeg_cmd("in.mp4", "out.mp4", "sdr_bt709", info)
    assert used_fallback is False
    vf = _vf_from_cmd(cmd)
    assert nm.HDR_TO_SDR_DENOISE_VF in vf
    assert vf.index(nm.HDR_TO_SDR_DENOISE_VF) < vf.index("zscale=")


def test_denoise_prepended_for_pq_source_too(monkeypatch):
    """PQ→SDR also goes through the master tonemap arm — same denoise pairing."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    info = _minimal_info("smpte2084")
    cmd, used_fallback = nm._build_ffmpeg_cmd("in.mp4", "out.mp4", "sdr_bt709", info)
    assert used_fallback is False
    vf = _vf_from_cmd(cmd)
    assert nm.HDR_TO_SDR_DENOISE_VF in vf
    assert vf.index(nm.HDR_TO_SDR_DENOISE_VF) < vf.index("zscale=")


def test_denoise_absent_from_fallback_hable_arm(monkeypatch):
    """No zscale/lut3d → hable fallback. Decision 8b: the fallback has no
    curve of its own to amplify — it stays exactly as today, no denoise."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: False)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: False)
    info = _minimal_info("arib-std-b67")
    cmd, used_fallback = nm._build_ffmpeg_cmd("in.mp4", "out.mp4", "sdr_bt709", info)
    assert used_fallback is True
    vf = _vf_from_cmd(cmd)
    assert "hqdn3d" not in vf


def test_denoise_absent_from_sdr_source_conformance_run(monkeypatch):
    """SDR source into an SDR project needing only a pix_fmt fix: no color
    conversion filter at all, so no curve and no denoise."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    info = _minimal_info("bt709", codec="h264", pix_fmt="yuv422p")
    cmd, used_fallback = nm._build_ffmpeg_cmd("in.mp4", "out.mp4", "sdr_bt709", info)
    assert used_fallback is False
    vf = _vf_from_cmd(cmd)
    assert "hqdn3d" not in vf


def test_denoise_absent_from_sdr_to_hdr_stretch(monkeypatch):
    """SDR → HDR stretch (no creative curve involved) must not get the denoise."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    info = _minimal_info("bt709", codec="h264", pix_fmt="yuv420p")
    cmd, used_fallback = nm._build_ffmpeg_cmd("in.mp4", "out.mp4", "hdr_hlg", info)
    assert used_fallback is False
    vf = _vf_from_cmd(cmd)
    assert "hqdn3d" not in vf


def test_denoise_absent_from_hdr_cross_conversion(monkeypatch):
    """HLG <-> PQ cross-conversion (no curve involved) must not get the denoise."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    info = _minimal_info("smpte2084")
    cmd, used_fallback = nm._build_ffmpeg_cmd("in.mp4", "out.mp4", "hdr_hlg", info)
    assert used_fallback is False
    vf = _vf_from_cmd(cmd)
    assert "hqdn3d" not in vf


def test_denoise_absent_from_proxy_cmd(monkeypatch):
    """Proxy encodes must never inherit the master's denoise — they inherit
    the master's already-denoised pixels (eager) or tone-map separately at
    proxy quality (lazy), neither of which pairs with hqdn3d. Imports and
    calls lib.proxy._build_proxy_cmd directly; proxy source/tests untouched."""
    import lib.proxy as proxy

    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    info = _minimal_info("arib-std-b67")
    cmd, used_fallback = proxy._build_proxy_cmd("in.mp4", "out.mp4", tonemap=True, info=info)
    assert used_fallback is False
    vf = _vf_from_cmd(cmd)
    assert "hqdn3d" not in vf


# ── Functional: real ffmpeg encode reports color_transfer=bt709 ───────────────
#
# Slow (spawns real ffmpeg HDR encodes + the LUT pass) and gated on the managed
# ffmpeg actually shipping zscale + lut3d, per doctor's REQUIRED_FFMPEG_FILTERS.
# Skipped by default; run explicitly with `pytest tests/test_normalize.py -m slow`.

def _skip_or_fail(reason: str) -> None:
    """Fail (default), or skip under MONTAJ_TEST_ALLOW_MISSING_CAPS=1 (an environment
    that is meant to have the HDR ffmpeg must not skip these silently)."""
    from tests.conftest import skip_or_fail
    skip_or_fail(reason)


def _ffmpeg_has_filters(*names) -> bool:
    """Checks the SAME ffmpeg binary normalize() will actually invoke
    (nm.ffmpeg_bin() — managed static build when present, else bare PATH)."""
    r = subprocess.run([nm.ffmpeg_bin(), "-filters"], capture_output=True, text=True, timeout=5)
    out = r.stdout or ""
    return all(name in out for name in names)


@pytest.mark.slow
def test_normalize_hlg_lut_chain_reports_bt709_transfer(tmp_path):
    """Synthetic HLG source through normalize() → ffprobe reports color_transfer
    bt709 on the output (the LUT chain's trailing zscale RGB→YUV709 tag)."""
    if not _ffmpeg_has_filters("zscale", "lut3d"):
        _skip_or_fail("managed ffmpeg missing zscale/lut3d")
    src = tmp_path / "hlg.mp4"
    out = tmp_path / "out.mp4"
    _make_hdr_like_video(src, transfer="arib-std-b67")
    normalize(str(src), str(out), "sdr_bt709")
    assert out.exists()
    v = _ffprobe_stream(out, "v")
    print(f"HLG→SDR output color_transfer: {v.get('color_transfer')!r}")
    assert v.get("color_transfer") == "bt709"


@pytest.mark.slow
def test_normalize_pq_lut_chain_reports_bt709_transfer(tmp_path):
    """Synthetic PQ source through normalize() → PQ→HLG pre-step + shared LUT
    chain → ffprobe reports color_transfer bt709 on the output."""
    if not _ffmpeg_has_filters("zscale", "lut3d"):
        _skip_or_fail("managed ffmpeg missing zscale/lut3d")
    src = tmp_path / "pq.mp4"
    out = tmp_path / "out.mp4"
    _make_hdr_like_video(src, transfer="smpte2084")
    normalize(str(src), str(out), "sdr_bt709")
    assert out.exists()
    v = _ffprobe_stream(out, "v")
    print(f"PQ→SDR output color_transfer: {v.get('color_transfer')!r}")
    assert v.get("color_transfer") == "bt709"


@pytest.mark.slow
def test_normalize_hdr_to_sdr_denoise_reduces_flat_patch_variance(tmp_path):
    """Decision 8b functional check: hqdn3d measurably reduces noise carried
    into the master tonemap arm. Fixture is a flat gray HLG source with
    synthetic per-frame grain (ffmpeg `noise` filter, temporal) — a center
    patch should read uniform gray but for the injected noise, so per-pixel
    variance across frames in that patch is a direct proxy for noise level.

    Normalizes the fixture twice: once through the real code path (denoise
    applied), once with HDR_TO_SDR_DENOISE_VF monkeypatched to "" — the
    least-invasive bypass that drops just the denoise filter from the -vf
    chain while exercising the exact same LUT/encode path otherwise (see
    _build_ffmpeg_cmd's truthiness guard, added for this purpose). Asserts
    the denoised output's variance is at least 20% below the un-denoised
    output's, and prints both numbers.
    """
    if not _ffmpeg_has_filters("zscale", "lut3d"):
        _skip_or_fail("managed ffmpeg missing zscale/lut3d")
    import numpy as np

    src = tmp_path / "hlg_noisy.mp4"
    subprocess.run([
        nm.ffmpeg_bin(), "-y",
        "-f", "lavfi", "-i", "color=gray:size=640x360:rate=30:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
        # Light per-frame (temporal) grain over a flat field — stands in for
        # iPhone shadow noise without depending on a real HDR camera fixture.
        "-vf", "noise=alls=4:allf=t",
        "-c:v", "libx265", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p10le",
        "-x265-params", "transfer=arib-std-b67:colorprim=bt2020:colormatrix=bt2020nc",
        "-color_trc", "arib-std-b67", "-color_primaries", "bt2020", "-colorspace", "bt2020nc",
        "-g", "30", "-keyint_min", "30", "-c:a", "aac", "-ar", "48000",
        str(src),
    ], check=True, capture_output=True, timeout=60)

    out_denoised = tmp_path / "out_denoised.mp4"
    out_raw = tmp_path / "out_raw.mp4"

    normalize(str(src), str(out_denoised), "sdr_bt709")

    orig_denoise_vf = nm.HDR_TO_SDR_DENOISE_VF
    nm.HDR_TO_SDR_DENOISE_VF = ""
    try:
        normalize(str(src), str(out_raw), "sdr_bt709")
    finally:
        nm.HDR_TO_SDR_DENOISE_VF = orig_denoise_vf

    def flat_patch_variance(path, *, w=640, h=360, patch=100):
        """Mean per-pixel variance across frames, over a centered patch."""
        x0, y0 = (w - patch) // 2, (h - patch) // 2
        cmd = [
            nm.ffmpeg_bin(), "-y", "-i", str(path),
            "-vf", f"crop={patch}:{patch}:{x0}:{y0},format=gray",
            "-f", "rawvideo", "-",
        ]
        r = subprocess.run(cmd, capture_output=True, timeout=30)
        data = np.frombuffer(r.stdout, dtype=np.uint8).astype(np.float64)
        nframes = len(data) // (patch * patch)
        data = data[: nframes * patch * patch].reshape(nframes, patch * patch)
        return float(np.mean(np.var(data, axis=0)))

    var_denoised = flat_patch_variance(out_denoised)
    var_raw = flat_patch_variance(out_raw)
    reduction_pct = (1 - var_denoised / var_raw) * 100
    print(f"flat-patch variance: raw={var_raw:.4f} denoised={var_denoised:.4f} reduction={reduction_pct:.1f}%")
    assert var_denoised < var_raw * 0.8, (
        f"expected >=20% variance reduction from hqdn3d; got {reduction_pct:.1f}% "
        f"(raw={var_raw:.4f}, denoised={var_denoised:.4f})"
    )


# ── silent-source anullsrc placement (pre-existing bug, fixed post-SP6b) ─────

def test_silent_source_anullsrc_is_an_input_not_an_output_option(monkeypatch):
    """has_audio=False: the anullsrc INPUT must sit with the inputs (right
    after the primary -i), never after output-side options like -vf — ffmpeg
    binds options positionally and rejects `-vf` applied to a lavfi input
    ("Option vf ... cannot be applied to input url anullsrc")."""
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    info = _minimal_info("arib-std-b67", has_audio=False)
    cmd, _ = nm._build_ffmpeg_cmd("/m/in.mp4", "/m/out.mp4", "sdr_bt709", info)

    i_primary = cmd.index("-i")
    assert cmd[i_primary + 1] == "/m/in.mp4"
    i_lavfi = cmd.index("anullsrc=cl=stereo:r=48000")
    assert cmd[i_lavfi - 1] == "-i" and cmd[i_lavfi - 2] == "lavfi"
    # The lavfi input is declared BEFORE any output option.
    assert i_lavfi < cmd.index("-vf")
    # Output side keeps -shortest (caps the infinite anullsrc) + audio encode.
    assert "-shortest" in cmd and cmd.index("-shortest") > cmd.index("-vf")
    assert "-c:a" in cmd and cmd[cmd.index("-c:a") + 1] == "aac"


@pytest.mark.slow
def test_normalize_silent_hdr_source_succeeds_with_silent_audio_track(tmp_path):
    """A video-only (no audio stream) HLG source normalizes successfully and
    the output carries the contract's conformant AAC track (from anullsrc).
    This exact input made normalize() fail outright before the fix."""
    if not _ffmpeg_has_filters("zscale", "lut3d"):
        _skip_or_fail("managed ffmpeg missing zscale/lut3d")
    src = tmp_path / "silent_hlg.mp4"
    out = tmp_path / "out.mp4"
    subprocess.run([
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", "color=red:size=640x360:rate=30:duration=2",
        "-c:v", "libx265", "-preset", "ultrafast", "-crf", "28",
        "-pix_fmt", "yuv420p10le",
        "-x265-params", "transfer=arib-std-b67:colorprim=bt2020:colormatrix=bt2020nc",
        "-color_trc", "arib-std-b67",
        "-color_primaries", "bt2020",
        "-colorspace", "bt2020nc",
        "-an",
        str(src),
    ], check=True, capture_output=True, timeout=60)
    assert _ffprobe_stream(src, "a") is None  # genuinely silent fixture

    normalize(str(src), str(out), "sdr_bt709")
    assert out.exists()
    v = _ffprobe_stream(out, "v")
    assert v.get("color_transfer") == "bt709"
    a = _ffprobe_stream(out, "a")
    assert a is not None and a.get("codec_name") == "aac"


# ── Untagged SDR sources are read as BT.709 ───────────────────────────────────
#
# Most web downloads carry no colour tags and are BT.709 underneath. ffmpeg
# reads an untagged input as "unknown", i.e. BT.601, and the output args ask
# for bt709, so the old normalize converted every such clip between the two
# matrices: saturated colours moved (measured on an untagged 1080p download,
# cloth patch 158/50/102 → 149/35/98). The segment encoder's untagged canvas
# used to convert most of it back; that canvas is tagged now, so the master
# has to be right on its own. The marker lets render.js tell a master built
# this way from one an older montaj built.

_SWATCHES = ["e6194b", "3cb44b", "4363d8", "f58231", "808080"]


def test_untagged_sdr_source_is_read_as_bt709_and_marked():
    info = _minimal_info("unknown", codec="h264", pix_fmt="yuv420p")
    cmd, _ = nm._build_ffmpeg_cmd("in.mp4", "out.mp4", "sdr_bt709", info)
    assert _vf_from_cmd(cmd) == f"{nm.UNTAGGED_AS_BT709_VF},format=yuv420p"
    i = cmd.index("-metadata")
    assert cmd[i + 1] == f"comment={nm.UNTAGGED_MASTER_MARKER}"
    assert i < cmd.index("out.mp4")


@pytest.mark.parametrize("transfer,color_space", [
    ("bt709", "sdr_bt709"),         # tagged SDR: nothing to guess
    ("smpte170m", "sdr_bt709"),     # tagged BT.601: ffmpeg converts it, correctly
    ("arib-std-b67", "sdr_bt709"),  # iPhone HLG: the Vivid master, unchanged
])
def test_tagged_or_hdr_normalize_carries_no_tag_or_marker(monkeypatch, transfer, color_space):
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    info = _minimal_info(transfer, codec="h264", pix_fmt="yuv420p")
    cmd, _ = nm._build_ffmpeg_cmd("in.mp4", "out.mp4", color_space, info)
    assert "setparams" not in _vf_from_cmd(cmd)
    assert "-metadata" not in cmd


# ── SDR into HDR: untagged read as 709, white at 203 nits, marked origin ──────
#
# PV42. SDR white used to land at 100 nits in the HDR output (HLG Y10 616);
# BT.2408 puts it at 203 nits (HLG Y10 721). An untagged SDR source into an HDR
# project used to fail in libx265 ("Could not open encoder"). Every SDR-to-HDR
# output carries SDR_ORIGIN_MARKER + the original's basename as its comment.


def _zscale_on(monkeypatch):
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)


@pytest.mark.parametrize("color_space,trc", [("hdr_hlg", "arib-std-b67"), ("hdr_pq", "smpte2084")])
def test_untagged_sdr_into_hdr_reads_as_709_before_the_stretch(monkeypatch, color_space, trc):
    _zscale_on(monkeypatch)
    info = _minimal_info("unknown", codec="h264", pix_fmt="yuv420p")
    cmd, _ = nm._build_ffmpeg_cmd("in.mp4", "out.mp4", color_space, info)
    vf = _vf_from_cmd(cmd)
    assert vf.startswith(nm.UNTAGGED_AS_BT709_VF + ",zscale=")
    assert f"zscale=t={trc}:p=bt2020:m=bt2020nc:npl=203" in vf
    i = cmd.index("-metadata")
    assert cmd[i + 1] == f"comment={nm.SDR_ORIGIN_MARKER}in.mp4"
    assert nm.UNTAGGED_MASTER_MARKER not in " ".join(cmd)


def test_tagged_sdr_into_hdr_has_203_nit_white_and_no_setparams(monkeypatch):
    _zscale_on(monkeypatch)
    info = _minimal_info("bt709", codec="h264", pix_fmt="yuv420p")
    cmd, _ = nm._build_ffmpeg_cmd("/a/clip.mp4", "out.mp4", "hdr_hlg", info)
    vf = _vf_from_cmd(cmd)
    assert "npl=203" in vf and "setparams" not in vf
    i = cmd.index("-metadata")
    assert cmd[i + 1] == f"comment={nm.SDR_ORIGIN_MARKER}clip.mp4"


def test_hdr_source_carries_no_origin_marker(monkeypatch):
    _zscale_on(monkeypatch)
    info = _minimal_info("smpte2084")
    cmd, _ = nm._build_ffmpeg_cmd("in.mp4", "out.mp4", "hdr_hlg", info)
    assert "-metadata" not in cmd and "npl=" not in _vf_from_cmd(cmd)


def _make_white_clip(path: Path, *, tagged=True, seconds=1):
    """`seconds` of white with one keyframe, limited-range 709 (Y 235). Untagged: no colour tags at all."""
    vf = "format=rgb24,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p"
    cmd = [nm.ffmpeg_bin(), "-y", "-v", "error", "-f", "lavfi", "-i",
           f"color=c=white:size=64x64:rate=30:duration={seconds}", "-vf", vf,
           "-c:v", "libx264", "-g", str(30 * seconds), "-pix_fmt", "yuv420p"]
    if tagged:
        cmd += ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
                "-bsf:v", "h264_metadata=transfer_characteristics=1:colour_primaries=1:matrix_coefficients=1"]
    else:
        cmd += ["-bsf:v", "h264_metadata=transfer_characteristics=2:colour_primaries=2:matrix_coefficients=2"]
    subprocess.run(cmd + [str(path)], check=True, capture_output=True, timeout=60)


def _y10_mean(path: Path) -> float:
    raw = subprocess.run([
        nm.ffmpeg_bin(), "-v", "error", "-i", str(path), "-frames:v", "1",
        "-f", "rawvideo", "-pix_fmt", "yuv420p10le", "-",
    ], capture_output=True, check=True, timeout=30).stdout
    y = raw[: 64 * 64 * 2]
    vals = [int.from_bytes(y[i:i + 2], "little") for i in range(0, len(y), 2)]
    return sum(vals) / len(vals)


def _format_comment(path: Path):
    r = subprocess.run([nm.ffprobe_bin(), "-v", "quiet", "-show_entries", "format_tags=comment",
                        "-of", "json", str(path)], capture_output=True, text=True, check=True)
    return json.loads(r.stdout).get("format", {}).get("tags", {}).get("comment")


def test_untagged_x264_clip_normalizes_into_hdr_hlg(tmp_path):
    src = tmp_path / "untagged.mp4"
    subprocess.run([
        nm.ffmpeg_bin(), "-y", "-v", "error", "-f", "lavfi", "-i",
        "testsrc2=size=320x180:rate=30:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-g", "30", "-bsf:v",
        "h264_metadata=transfer_characteristics=2:colour_primaries=2:matrix_coefficients=2",
        str(src),
    ], check=True, capture_output=True, timeout=60)
    assert probe_video(str(src))["color_transfer"] == "unknown"
    out = tmp_path / "untagged_normalized_hdr_hlg_w203.mp4"
    normalize(str(src), str(out), "hdr_hlg")
    assert out.exists()
    assert _ffprobe_stream(out, "v").get("color_transfer") == "arib-std-b67"
    assert _format_comment(out) == nm.SDR_ORIGIN_MARKER + "untagged.mp4"


@pytest.mark.parametrize("tagged", [True, False])
def test_hlg_white_lands_at_203_nits(tmp_path, tagged):
    src = tmp_path / "white.mp4"
    _make_white_clip(src, tagged=tagged)
    out = tmp_path / "white_out.mp4"
    normalize(str(src), str(out), "hdr_hlg")
    y = _y10_mean(out)
    print("HLG white Y10", y)
    assert abs(y - 721) <= 2, y
    assert _format_comment(out) == nm.SDR_ORIGIN_MARKER + "white.mp4"


def test_pq_white_lands_at_203_nits(tmp_path):
    """572 is computed from ST 2084 at 203 nits (64 + 876 x 0.580), not measured."""
    src = tmp_path / "white.mp4"
    _make_white_clip(src)
    out = tmp_path / "white_pq.mp4"
    normalize(str(src), str(out), "hdr_pq")
    y = _y10_mean(out)
    print("PQ white Y10", y)
    assert abs(y - 572) <= 2, y


def test_untagged_into_sdr_keeps_the_untagged_marker_only(tmp_path):
    src = tmp_path / "white.mp4"
    _make_white_clip(src, tagged=False, seconds=11)  # long enough to be re-encoded for its one keyframe
    out = tmp_path / "white_sdr.mp4"
    normalize(str(src), str(out), "sdr_bt709")
    assert _format_comment(out) == nm.UNTAGGED_MASTER_MARKER


def _swatch_means_709(path: Path):
    """Centre 16x16 mean of each 64-px swatch band, decoded as BT.709 limited."""
    w, h = 64 * len(_SWATCHES), 64
    raw = subprocess.run([
        nm.ffmpeg_bin(), "-v", "error", "-ss", "1.5", "-i", str(path), "-frames:v", "1",
        "-vf", "setparams=colorspace=bt709:color_trc=bt709:color_primaries=bt709,"
               "scale=in_color_matrix=bt709:in_range=tv:out_range=pc,format=rgb24",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ], capture_output=True, check=True, timeout=30).stdout
    assert len(raw) == w * h * 3
    means = []
    for i in range(len(_SWATCHES)):
        acc, n = [0, 0, 0], 0
        for y in range(h // 2 - 8, h // 2 + 8):
            for x in range(i * 64 + 24, i * 64 + 40):
                o = (y * w + x) * 3
                acc = [acc[c] + raw[o + c] for c in range(3)]
                n += 1
        means.append(tuple(round(v / n) for v in acc))
    return means


def test_untagged_bt709_source_keeps_its_colours(tmp_path):
    """Real encode: an untagged, 709-encoded swatch clip whose second keyframe
    comes after 10 s (so it is re-encoded) comes out of normalize with the same colours, tagged bt709
    and carrying the marker. The old normalize moved the red swatch ~(-16, -22)."""
    src = tmp_path / "download.mp4"
    bands = ";".join(f"color=c=0x{c}:size=64x64:rate=30:duration=11[s{i}]" for i, c in enumerate(_SWATCHES))
    stack = "".join(f"[s{i}]" for i in range(len(_SWATCHES)))
    subprocess.run([
        nm.ffmpeg_bin(), "-y", "-v", "error", "-filter_complex",
        f"{bands};{stack}hstack=inputs={len(_SWATCHES)},format=rgb24,"
        "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,"
        "setparams=colorspace=unknown:color_trc=unknown:color_primaries=unknown:range=unknown",
        "-c:v", "libx264", "-qp", "0", "-g", "300", "-pix_fmt", "yuv420p", str(src),
    ], check=True, capture_output=True, timeout=60)
    assert probe_video(str(src))["color_transfer"] == "unknown"

    out = tmp_path / "download_normalized_sdr_bt709.mp4"
    normalize(str(src), str(out), "sdr_bt709")
    assert out.exists()

    want, got = _swatch_means_709(src), _swatch_means_709(out)
    rows = [f"{c}: source {w} master {g}" for c, w, g in zip(_SWATCHES, want, got)]
    print("\n".join(rows))
    assert all(abs(a - b) <= 3 for w, g in zip(want, got) for a, b in zip(w, g)), "\n".join(rows)

    tags = subprocess.run([
        nm.ffprobe_bin(), "-v", "quiet", "-show_entries",
        "stream=color_space,color_transfer,color_primaries:format_tags=comment",
        "-of", "json", str(out),
    ], capture_output=True, text=True, check=True).stdout
    probe = json.loads(tags)
    s = probe["streams"][0]
    assert (s.get("color_space"), s.get("color_transfer"), s.get("color_primaries")) == ("bt709",) * 3
    assert probe["format"]["tags"]["comment"] == nm.UNTAGGED_MASTER_MARKER


# ── odd source dimensions ─────────────────────────────────────────────────────

def test_normalize_sdr_reencode_rounds_odd_dimensions_to_even(tmp_path):
    """libx264 yuv420p refuses odd sizes ("height not divisible by 2", then
    "Could not open encoder before EOF"). The SDR re-encode floors each side to
    even, like the segment encoder does."""
    src = tmp_path / "odd.mp4"
    out = tmp_path / "out.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-f", "lavfi", "-i", "testsrc=size=1081x1921:rate=30:duration=1",
         "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", str(src)],
        check=True, capture_output=True, timeout=60)
    result = normalize(str(src), str(out), "sdr_bt709")
    assert result == str(out)
    r = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height", "-of", "csv=p=0", str(out)],
        check=True, capture_output=True, text=True)
    assert r.stdout.strip() == "1080,1920"
