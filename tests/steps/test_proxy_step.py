"""Tests for steps/transform/proxy.py and POST /api/proxy.

Step CLI tests run a real (tiny) ffmpeg encode against the shared lavfi SDR
fixture (tests/conftest.py's `test_video`) — same approach as
tests/steps/test_normalize_window.py and tests/test_proxy.py. Endpoint tests
drive the same step through the actual HTTP route (no mocking of scan_steps)
to prove the job-pattern wiring end to end: 202 + job_id -> poll
GET /api/steps/jobs/{id} -> done, plus the fresh-skip short-circuit.
"""
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from tests.conftest import REPO_ROOT, assert_error, assert_file_output, run_step

from tests.conftest import HAS_FFMPEG  # the ffmpeg the code runs (PV52)
pytestmark = pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")


# ── step CLI ─────────────────────────────────────────────────────────────────

def test_proxy_step_basic(test_video, tmp_path):
    """Step encodes an all-intra H.264+Opus 720p proxy and prints the output path."""
    out = tmp_path / "proxy.mp4"
    proc = run_step(
        "proxy.py",
        "--input", str(test_video),
        "--out", str(out),
    )
    assert proc.returncode == 0, proc.stderr
    result = assert_file_output(proc)
    assert result == out

    r = subprocess.run(
        ["ffprobe", "-v", "quiet", "-print_format", "json", "-show_streams", str(out)],
        capture_output=True, text=True, timeout=30,
    )
    assert r.returncode == 0, r.stderr
    streams = json.loads(r.stdout)["streams"]
    video = next(s for s in streams if s["codec_type"] == "video")
    audio = next(s for s in streams if s["codec_type"] == "audio")
    assert video["codec_name"] == "h264"
    assert audio["codec_name"] == "opus"
    assert video["height"] == 720  # test_video is 640x480 landscape


def test_proxy_step_missing_input(tmp_path):
    """Step fails with a structured JSON error when the input file is absent."""
    out = tmp_path / "out.mp4"
    proc = run_step(
        "proxy.py",
        "--input", "/no/such/file.mp4",
        "--out", str(out),
    )
    assert_error(proc, "file_not_found")


def test_proxy_step_help():
    """Step's argparse --help exits cleanly (exit 0)."""
    script = REPO_ROOT / "steps" / "transform" / "proxy.py"
    r = subprocess.run([sys.executable, str(script), "--help"], capture_output=True, text=True)
    assert r.returncode == 0
    assert "--input" in r.stdout
    assert "--tonemap" in r.stdout
    assert "--out" in r.stdout


# ── POST /api/proxy — job pattern ───────────────────────────────────────────

@pytest.fixture(scope="module")
def client():
    """Persistent client (context-managed so the background job's asyncio
    task survives across the POST and the follow-up poll GETs — same
    reasoning as tests/test_steps_async.py's `client` fixture)."""
    from serve.server import app
    with TestClient(app, raise_server_exceptions=False) as c:
        yield c


def _poll_job(client, job_id, *, tries=300, delay=0.05):
    """Poll the job-status endpoint until it leaves `running` (or timeout)."""
    last = None
    for _ in range(tries):
        resp = client.get(f"/api/steps/jobs/{job_id}")
        last = resp
        if resp.status_code == 200 and resp.json().get("status") != "running":
            return resp
        time.sleep(delay)
    return last


def test_proxy_endpoint_missing_input_400(client):
    resp = client.post("/api/proxy", json={"input": "/no/such/file.mp4"})
    assert resp.status_code == 400, resp.text
    assert resp.json()["detail"]["error"] == "missing_input"


def test_proxy_endpoint_job_lifecycle(client, test_video, tmp_path, monkeypatch):
    """POST /api/proxy -> 202 + job_id -> poll GET /api/steps/jobs/{id} -> done."""
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(tmp_path))  # `out` is written only inside the workspace
    out = tmp_path / "endpoint_proxy.mp4"
    resp = client.post("/api/proxy", json={"input": str(test_video), "out": str(out)})
    assert resp.status_code == 202, resp.text
    body = resp.json()
    assert isinstance(body["job_id"], str) and body["job_id"]
    assert body["status"] == "running"

    done = _poll_job(client, body["job_id"])
    assert done is not None and done.status_code == 200, getattr(done, "text", None)
    payload = done.json()
    assert payload["status"] == "done", payload
    assert payload["result"]["path"] == str(out)
    assert payload["result"]["skipped"] is False
    assert out.exists() and out.stat().st_size > 0


def test_proxy_endpoint_fresh_skip_returns_200_no_job(client, test_video, tmp_path, monkeypatch):
    """A pre-existing, source-fresher proxy short-circuits synchronously (200,
    no job started) — the endpoint's idempotent fast path."""
    from lib.proxy import proxy_path_for

    # S7 routes outside-workspace sources to .sources/_proxycache; declare
    # tmp_path as the workspace so the sibling path this test pre-creates is
    # the one the endpoint computes.
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(tmp_path))
    src_copy = tmp_path / "clip.mp4"
    shutil.copyfile(test_video, src_copy)
    out = proxy_path_for(str(src_copy))
    time.sleep(0.05)
    Path(out).write_bytes(b"fake-fresh-proxy")  # newer than src -> "fresh"

    resp = client.post("/api/proxy", json={"input": str(src_copy)})
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"path": out, "skipped": True}
    # Untouched — the fresh short-circuit never re-encodes.
    assert Path(out).read_bytes() == b"fake-fresh-proxy"


# ── provenance: a marked SDR-origin conversion's proxy comes from its original (PV42) ──

def _media_ffmpeg(*args):
    from lib.common import ffmpeg_bin
    subprocess.run([ffmpeg_bin(), "-y", "-v", "error", *args], check=True, capture_output=True, timeout=60)


@pytest.fixture(scope="module")
def marked_media(tmp_path_factory):
    """screen.mp4 (SDR bt709), its marked HLG conversion by lib.normalize, and
    a trimmed re-encode of the conversion that inherits the marker but not the
    fingerprint. Returns their names in a module-scoped folder."""
    import os
    import lib.normalize as nm

    if not nm._has_zscale():
        pytest.skip("ffmpeg with zscale not available")
    d = Path(os.path.realpath(tmp_path_factory.mktemp("marked")))
    _media_ffmpeg("-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=1",
                  "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
                  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30",
                  "-bsf:v", "h264_metadata=transfer_characteristics=1:colour_primaries=1:matrix_coefficients=1",
                  "-c:a", "aac", "-shortest", str(d / "screen.mp4"))
    marked = Path(nm.normalized_output_path(str(d / "screen.mp4"), "hdr_hlg", tonemapped=False, sdr_stretch=True))
    nm.normalize(str(d / "screen.mp4"), str(marked), "hdr_hlg")
    _media_ffmpeg("-ss", "0.5", "-t", "0.5", "-i", str(marked),
                  "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p10le",
                  "-x265-params", "colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc:log-level=error",
                  "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc",
                  "-c:a", "copy", str(d / "screen_trim.mp4"))
    return d, "screen.mp4", marked.name, "screen_trim.mp4"


def _place(marked_media, dest: Path) -> tuple[str, str, str]:
    """Copy the three files into `dest` (the marker names a sibling), and
    return (original, marked, trimmed) there."""
    d, *names = marked_media
    for name in names:
        shutil.copy2(d / name, dest / name)
    return tuple(str(dest / name) for name in names)


def _step_bodies(monkeypatch) -> list:
    import serve.routes.steps as steps_mod
    seen = []

    async def _fake(job_id, schema, py_path, body, *, timeout=None):
        seen.append(dict(body))

    monkeypatch.setattr(steps_mod, "_run_proxy_to_job", _fake)
    return seen


def test_run_proxy_job_encodes_a_marked_conversion_from_its_original_ungraded(marked_media, tmp_path, monkeypatch):
    import asyncio
    import serve.routes.steps as steps_mod

    original, marked, _ = _place(marked_media, tmp_path)
    seen = _step_bodies(monkeypatch)
    asyncio.run(steps_mod.run_proxy_job("job", marked, out="/given/out.mp4", tonemap=None))
    assert seen == [{"input": original, "out": "/given/out.mp4"}]


def test_run_proxy_job_grades_a_trimmed_marked_copy_as_today(marked_media, tmp_path, monkeypatch):
    """The trimmed copy inherited the marker but is not a conversion of the
    original (fingerprint differs), so it is HDR and graded."""
    import asyncio
    import serve.routes.steps as steps_mod

    _, _, trimmed = _place(marked_media, tmp_path)
    seen = _step_bodies(monkeypatch)
    asyncio.run(steps_mod.run_proxy_job("job", trimmed, out="/given/out.mp4", tonemap=None))
    assert seen == [{"input": trimmed, "out": "/given/out.mp4", "tonemap": True}]


def test_run_proxy_job_leaves_the_encode_as_long_as_it_needs(marked_media, tmp_path, monkeypatch):
    """The encode stops itself when it stands still. The step around it only has a flat ceiling, whatever the clip's
    length, and MONTAJ_STEP_TIMEOUT still raises it."""
    import asyncio
    import serve.routes.steps as steps_mod

    original, _, _ = _place(marked_media, tmp_path)
    seen = []

    async def _fake(job_id, schema, py_path, body, *, timeout=None):
        seen.append(timeout)

    monkeypatch.setattr(steps_mod, "_run_proxy_to_job", _fake)
    asyncio.run(steps_mod.run_proxy_job("job", original, out="/given/out.mp4", tonemap=False))
    monkeypatch.setattr(steps_mod, "STEP_TIMEOUT_S", 13 * 3600)
    asyncio.run(steps_mod.run_proxy_job("job", original, out="/given/out.mp4", tonemap=False))
    assert seen == [12 * 3600, 13 * 3600]


@pytest.mark.parametrize("tonemap", [True, False])
def test_run_proxy_job_explicit_tonemap_keeps_the_input(marked_media, tmp_path, monkeypatch, tonemap):
    import asyncio
    import serve.routes.steps as steps_mod

    _, marked, _ = _place(marked_media, tmp_path)
    seen = _step_bodies(monkeypatch)
    asyncio.run(steps_mod.run_proxy_job("job", marked, out="/given/out.mp4", tonemap=tonemap))
    assert seen == [{"input": marked, "out": "/given/out.mp4", **({"tonemap": True} if tonemap else {})}]


def test_proxy_endpoint_names_a_marked_conversions_proxy_after_its_original(client, marked_media, tmp_path,
                                                                             monkeypatch):
    """POST /api/proxy with no `out`: the proxy is named after the file it is
    encoded from, the original, not after the marked conversion it was given."""
    from lib.proxy import proxy_path_for

    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(tmp_path))
    original, marked, _ = _place(marked_media, tmp_path)

    resp = client.post("/api/proxy", json={"input": marked})
    assert resp.status_code == 202, resp.text
    done = _poll_job(client, resp.json()["job_id"])
    assert done.json()["status"] == "done", done.json()
    assert done.json()["result"]["path"] == proxy_path_for(original)
    assert Path(proxy_path_for(original)).is_file()
    assert not Path(proxy_path_for(marked)).exists()
