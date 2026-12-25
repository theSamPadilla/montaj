"""Tests for project/init.py project creation — v0.2 unified tracks schema."""
import json, os, shutil, subprocess, sys, uuid
from pathlib import Path
import pytest

REPO_ROOT = Path(__file__).parent.parent
INIT_PY   = str(REPO_ROOT / "project" / "init.py")
from tests.conftest import HAS_FFMPEG, FFMPEG_BIN, skip_or_fail  # the ffmpeg the code runs (PV52)
# lib/proxy.py deliberately falls back to a bare tonemap (with a loud warning)
# when the resolved ffmpeg lacks zscale, so the tonemap-chain assertions below
# need a zscale ffmpeg; without one they fail (default) or skip, with the fix.
HAS_ZSCALE = HAS_FFMPEG and "zscale" in subprocess.run(
    [FFMPEG_BIN, "-hide_banner", "-filters"], capture_output=True, text=True).stdout

sys.path.insert(0, str(REPO_ROOT))
from lib.common import get_duration
from lib.project_tracks import track_items


def run_init(*args, env_override=None):
    import os
    e = {**os.environ, **(env_override or {})}
    r = subprocess.run(
        [sys.executable, INIT_PY, *args],
        capture_output=True, text=True, env=e
    )
    # init ends with one MONTAJ_TIMING stderr line; tests read stderr as init's own output.
    r.stderr = "".join(l for l in r.stderr.splitlines(keepends=True)
                       if not l.startswith("MONTAJ_TIMING "))
    return r


def _user_workflow_env(tmp_path, name, project_type, ws=None):
    """Env that makes `name` resolve as a user-global workflow of `project_type`.

    The built-in broll and lyrics_video workflows moved to the Montaj app, but the
    engine still honours those project types for any workflow that declares
    them. Tests exercise that engine path through a user workflow under a fake
    HOME instead of a shipped workflow file."""
    home = tmp_path / "home"
    wf_dir = home / ".montaj" / "workflows"
    wf_dir.mkdir(parents=True, exist_ok=True)
    (wf_dir / f"{name}.json").write_text(json.dumps(
        {"name": name, "project_type": project_type, "steps": []}))
    return {"MONTAJ_WORKSPACE_DIR": str(ws or tmp_path), "HOME": str(home)}


def _project_path_from_stdout(stdout: str) -> Path:
    """init.py emits a single stdout line — the project.json path. This helper
    exists as a defensive layer in case any future change re-introduces extra
    stdout output (e.g. by calling library functions that print). Returns the
    last non-empty line."""
    lines = [ln for ln in stdout.strip().split("\n") if ln.strip()]
    return Path(lines[-1])


def _make_tone_mov(path, seconds, freq=440):
    """A real .mov with a tone, for voiceover-take tests."""
    subprocess.run([
        "ffmpeg", "-v", "error", "-y",
        "-f", "lavfi", "-i", f"testsrc=duration={seconds}:size=320x240:rate=30",
        "-f", "lavfi", "-i", f"sine=frequency={freq}:duration={seconds}:sample_rate=48000",
        "-shortest", str(path),
    ], check=True)
    return str(path)


def _audio_duration(path):
    out = subprocess.run([
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "csv=p=0", str(path),
    ], capture_output=True, text=True, check=True).stdout.strip()
    return float(out)


def test_normal_project_has_tracks(tmp_path):
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init("--clips", str(clip), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert "tracks" in project
    assert "base_track" not in project
    assert "visual_tracks" not in project


def test_normal_project_tracks_has_one_track(tmp_path):
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init("--clips", str(clip), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert len(project["tracks"]) == 1


def test_new_projects_are_born_with_object_shape_tracks(tmp_path):
    """init writes the object track shape — {"id", "items"} — not a bare array."""
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init("--clips", str(clip), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert [set(t) for t in project["tracks"]] == [{"id", "items"}]
    assert project["tracks"][0]["id"] == "trk-0"
    assert project["tracks"][0]["items"] == []       # §590: the clips are sources


def test_a_new_projects_timeline_is_empty_and_its_clips_are_sources(tmp_path):
    """§590: nothing is laid for the person or the AI; cut builds the spine from the sources."""
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init("--clips", str(clip), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["tracks"] == [{"id": "trk-0", "items": []}]
    assert len(project["sources"]) == 1
    item = project["sources"][0]
    assert item["id"] == "clip-0"
    assert item["type"] == "video"
    assert item["src"].endswith("clip.mp4")
    assert "start" in item
    assert "end" in item


def test_normal_project_version_is_0_2(tmp_path):
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init("--clips", str(clip), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["version"] == "0.2"


def test_canvas_project_has_empty_primary_track(tmp_path):
    result = run_init("--canvas", "--prompt", "test", "--workflow", "canvas",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["tracks"] == [{"id": "trk-0", "items": []}]


def test_canvas_project_defaults_to_60fps(tmp_path):
    """Canvas projects are authored frame-by-frame, so they get 60 rather than the
    30 a footage project starts at before its clips are probed."""
    result = run_init("--canvas", "--prompt", "test", "--workflow", "canvas",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["settings"]["fps"] == 60


def test_clipless_project_gets_60fps_without_the_canvas_flag(tmp_path):
    """The 60fps default keys on the ABSENCE OF FOOTAGE, not on --canvas.

    `montaj init` does not expose --canvas, so a real animations project created
    through the CLI arrives with args.canvas False and merely an empty clips list.
    An earlier version of this keyed on the flag and silently left every
    CLI-created animation project at 30fps — the exact case it existed to fix —
    while the --canvas test above still passed. Hence this second test.
    """
    result = run_init("--prompt", "test", "--workflow", "animations",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["tracks"][0]["items"] == [], "expected a clipless project"
    assert project["settings"]["fps"] == 60


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_footage_project_fps_comes_from_the_clip_not_the_canvas_default(tmp_path):
    """A project WITH footage must still take its fps from the probe, so the
    clipless default can never leak into a footage project."""
    clip = tmp_path / "clip.mp4"
    _make_clip(clip, fps=24)
    result = run_init("--clips", str(clip), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["settings"]["fps"] == 24


def test_canvas_and_clips_are_mutually_exclusive(tmp_path):
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init("--canvas", "--clips", str(clip), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode != 0
    err = json.loads(result.stderr)
    assert err["error"] == "mutually_exclusive"


def test_multiple_clips_are_all_sources_in_order(tmp_path):
    clip1 = tmp_path / "a.mp4"
    clip2 = tmp_path / "b.mp4"
    clip1.write_bytes(b"fake")
    clip2.write_bytes(b"fake")
    result = run_init("--clips", str(clip1), str(clip2), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert track_items(project)[0] == []
    assert [c["id"] for c in project["sources"]] == ["clip-0", "clip-1"]


# ---------------------------------------------------------------------------
# projectType propagation tests
# ---------------------------------------------------------------------------

def test_a_3d_workflow_gets_the_3d_type(tmp_path):
    result = run_init("--canvas", "--prompt", "test", "--workflow", "robot",
                      env_override=_user_workflow_env(tmp_path, "robot", "3d"))
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["projectType"] == "3d"
    assert "storyboard" not in project


def test_a_workflow_with_the_retired_music_video_type_makes_an_editing_project(tmp_path):
    result = run_init("--canvas", "--prompt", "test", "--workflow", "lyrics",
                      env_override=_user_workflow_env(tmp_path, "lyrics", "music_video"))
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["projectType"] == "editing"
    assert "storyboard" not in project


def test_blank_workflow_creates_empty_editing_project(tmp_path):
    result = run_init("--canvas", "--prompt", " ", "--workflow", "blank",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["projectType"] == "editing"
    assert project["workflow"] == "blank"
    assert track_items(project)[0] == []


def test_overlays_defaults_to_editing(tmp_path):
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init("--clips", str(clip), "--prompt", "test", "--workflow", "overlays",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["projectType"] == "editing"
    assert "storyboard" not in project


def test_nonexistent_workflow_defaults_to_editing(tmp_path):
    result = run_init("--canvas", "--prompt", "test", "--workflow", "nonexistent_workflow_xyz",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["projectType"] == "editing"


def test_ai_video_workflow_gets_storyboard_stub(tmp_path):
    user_wf = Path.home() / ".montaj" / "workflows"
    user_wf.mkdir(parents=True, exist_ok=True)
    user_fixture = user_wf / "_test_ai_stub.json"
    user_fixture.write_text(json.dumps({
        "name": "_test_ai_stub",
        "description": "test fixture",
        "project_type": "ai_video",
        "requires_clips": False,
        "steps": [{"id": "noop", "uses": "montaj/probe"}]
    }))
    ws = tmp_path / "workspace"
    ws.mkdir()
    try:
        result = run_init("--canvas", "--prompt", "test", "--workflow", "_test_ai_stub",
                          env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
        assert result.returncode == 0, result.stderr
        project = json.loads(_project_path_from_stdout(result.stdout).read_text())
        assert project["projectType"] == "ai_video"
        assert "storyboard" in project
        assert project["storyboard"]["imageRefs"] == []
        assert project["storyboard"]["styleRefs"] == []
        # scenes[] is always present and starts empty — agent populates during pending
        assert project["storyboard"]["scenes"] == []
        # Intake settings are absent when not provided
        assert "aspectRatio" not in project["storyboard"]
        assert "targetDurationSeconds" not in project["storyboard"]
        # tracks[0] is empty for ai_video at intake — real clips only, no stubs
        assert track_items(project)[0] == []
    finally:
        user_fixture.unlink(missing_ok=True)


def test_ai_video_intake_settings(tmp_path):
    """aspectRatio and targetDurationSeconds flow through as structured storyboard fields,
    not appended to the prompt."""
    user_wf = Path.home() / ".montaj" / "workflows"
    user_wf.mkdir(parents=True, exist_ok=True)
    user_fixture = user_wf / "_test_ai_settings.json"
    user_fixture.write_text(json.dumps({
        "name": "_test_ai_settings",
        "description": "test",
        "project_type": "ai_video",
        "requires_clips": False,
        "steps": [{"id": "noop", "uses": "montaj/probe"}]
    }))
    ws = tmp_path / "workspace"
    ws.mkdir()
    try:
        result = run_init("--canvas", "--prompt", "A dog runs through a field",
                          "--workflow", "_test_ai_settings",
                          "--aspect-ratio", "9:16",
                          "--target-duration", "30",
                          env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
        assert result.returncode == 0, result.stderr
        project = json.loads(_project_path_from_stdout(result.stdout).read_text())
        # editingPrompt is EXACTLY what the user typed — no suffix
        assert project["editingPrompt"] == "A dog runs through a field"
        # Structured fields on storyboard
        assert project["storyboard"]["aspectRatio"] == "9:16"
        assert project["storyboard"]["targetDurationSeconds"] == 30
        # Still empty scenes + tracks[0] at intake
        assert project["storyboard"]["scenes"] == []
        assert track_items(project)[0] == []
    finally:
        user_fixture.unlink(missing_ok=True)


def test_ai_video_with_image_ref_path(tmp_path):
    # Create fixture workflow in user-global scope
    user_wf = Path.home() / ".montaj" / "workflows"
    user_wf.mkdir(parents=True, exist_ok=True)
    user_fixture = user_wf / "_test_ai_imgref.json"
    user_fixture.write_text(json.dumps({
        "name": "_test_ai_imgref",
        "description": "test",
        "project_type": "ai_video",
        "requires_clips": False,
        "steps": [{"id": "noop", "uses": "montaj/probe"}]
    }))
    # Create a fake image to reference
    img = tmp_path / "max.png"
    img.write_bytes(b"\x89PNG fake")
    ws = tmp_path / "workspace"
    ws.mkdir()
    try:
        ref_json = json.dumps({"label": "Max", "path": str(img)})
        result = run_init("--canvas", "--prompt", "test", "--workflow", "_test_ai_imgref",
                          "--image-ref", ref_json,
                          env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
        assert result.returncode == 0, result.stderr
        project = json.loads(_project_path_from_stdout(result.stdout).read_text())
        assert project["projectType"] == "ai_video"
        refs = project["storyboard"]["imageRefs"]
        assert len(refs) == 1
        assert refs[0]["id"] == "ref1"
        assert refs[0]["label"] == "Max"
        assert refs[0]["source"] == "upload"
        assert "anchor" not in refs[0]
        assert refs[0]["status"] == "pending"
        assert len(refs[0]["refImages"]) == 1
        assert refs[0]["refImages"][0].endswith("max.png")
    finally:
        user_fixture.unlink(missing_ok=True)


def test_ai_video_with_image_ref_text(tmp_path):
    user_wf = Path.home() / ".montaj" / "workflows"
    user_wf.mkdir(parents=True, exist_ok=True)
    user_fixture = user_wf / "_test_ai_textref.json"
    user_fixture.write_text(json.dumps({
        "name": "_test_ai_textref",
        "description": "test",
        "project_type": "ai_video",
        "requires_clips": False,
        "steps": [{"id": "noop", "uses": "montaj/probe"}]
    }))
    ws = tmp_path / "workspace"
    ws.mkdir()
    try:
        ref_json = json.dumps({"label": "Lena", "text": "a woman with red hair"})
        result = run_init("--canvas", "--prompt", "test", "--workflow", "_test_ai_textref",
                          "--image-ref", ref_json,
                          env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
        assert result.returncode == 0, result.stderr
        project = json.loads(_project_path_from_stdout(result.stdout).read_text())
        refs = project["storyboard"]["imageRefs"]
        assert len(refs) == 1
        assert refs[0]["label"] == "Lena"
        assert refs[0]["source"] == "text"
        assert refs[0]["anchor"] == "a woman with red hair"
        assert refs[0]["refImages"] == []
    finally:
        user_fixture.unlink(missing_ok=True)


def test_ai_video_with_style_ref(tmp_path):
    user_wf = Path.home() / ".montaj" / "workflows"
    user_wf.mkdir(parents=True, exist_ok=True)
    user_fixture = user_wf / "_test_ai_styleref.json"
    user_fixture.write_text(json.dumps({
        "name": "_test_ai_styleref",
        "description": "test",
        "project_type": "ai_video",
        "requires_clips": False,
        "steps": [{"id": "noop", "uses": "montaj/probe"}]
    }))
    clip = tmp_path / "mood.mp4"
    clip.write_bytes(b"fake video")
    ws = tmp_path / "workspace"
    ws.mkdir()
    try:
        ref_json = json.dumps({"label": "mood", "path": str(clip)})
        result = run_init("--canvas", "--prompt", "test", "--workflow", "_test_ai_styleref",
                          "--style-ref", ref_json,
                          env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
        assert result.returncode == 0, result.stderr
        project = json.loads(_project_path_from_stdout(result.stdout).read_text())
        styles = project["storyboard"]["styleRefs"]
        assert len(styles) == 1
        assert styles[0]["kind"] == "video"
        assert styles[0]["label"] == "mood"
    finally:
        user_fixture.unlink(missing_ok=True)


def test_image_ref_ignored_for_non_ai_video(tmp_path):
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    ref_json = json.dumps({"label": "Max", "text": "a dog"})
    result = run_init("--clips", str(clip), "--prompt", "test", "--workflow", "overlays",
                      "--image-ref", ref_json,
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["projectType"] == "editing"
    assert "storyboard" not in project


def test_ai_video_invalid_aspect_ratio_rejected(tmp_path):
    """init.py rejects aspect ratios outside the enum (defense-in-depth)."""
    user_wf = Path.home() / ".montaj" / "workflows"
    user_wf.mkdir(parents=True, exist_ok=True)
    user_fixture = user_wf / "_test_ai_bad_aspect.json"
    user_fixture.write_text(json.dumps({
        "name": "_test_ai_bad_aspect",
        "description": "test",
        "project_type": "ai_video",
        "requires_clips": False,
        "steps": [{"id": "noop", "uses": "montaj/probe"}]
    }))
    ws = tmp_path / "workspace"
    ws.mkdir()
    try:
        result = run_init("--canvas", "--prompt", "test",
                          "--workflow", "_test_ai_bad_aspect",
                          "--aspect-ratio", "4:3",
                          env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
        assert result.returncode != 0
        assert "invalid_aspect_ratio" in result.stderr or "4:3" in result.stderr
    finally:
        user_fixture.unlink(missing_ok=True)


def test_assets_array_untouched_with_project_type(tmp_path):
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    asset = tmp_path / "logo.png"
    asset.write_bytes(b"fake png")
    result = run_init("--clips", str(clip), "--assets", str(asset), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert "projectType" in project
    assert len(project["assets"]) == 1
    assert project["assets"][0]["type"] == "image"
    assert project["assets"][0]["name"] == "logo.png"


def test_assets_are_typed_from_the_file(tmp_path):
    # An intake's "footage or images" sends both; a video asset must not say image.
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    files = {"logo.png": "image", "broll.MOV": "video", "cut.m4v": "video", "voice.m4a": "audio", "scan.heic": "image"}
    for name in files:
        (tmp_path / name).write_bytes(b"fake")
    result = run_init("--clips", str(clip), "--assets", *[str(tmp_path / n) for n in files], "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert {a["name"]: a["type"] for a in project["assets"]} == files


# ---------------------------------------------------------------------------
# Real-video tests — parallelism, modal resolution, override, contract
# (require ffmpeg)
# ---------------------------------------------------------------------------

def _make_clip(path: Path, *, width=640, height=480, sample_rate=48000, duration=1, rotation=0, fps=30, pix_fmt="yuv420p"):
    """Make a small synthetic video clip — used by parallel + modal-resolution tests.

    Pass `rotation` (e.g. -90) to simulate iPhone vertical recording — adds a
    displaymatrix rotation tag without changing the physical pixel dimensions.
    Pass `fps` to prove fps detection reads the clip rather than a default.
    """
    cmd = [
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", f"color=red:size={width}x{height}:rate={fps}:duration={duration}",
        "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate={sample_rate}:duration={duration}",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28",
        "-pix_fmt", pix_fmt, "-g", "30", "-keyint_min", "30",
        "-c:a", "aac", "-ar", str(sample_rate),
    ]
    if rotation:
        cmd += ["-metadata:s:v:0", f"rotate={rotation}"]
    cmd.append(str(path))
    subprocess.run(cmd, check=True, capture_output=True, timeout=60)


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_normalize_preserves_clip_order(tmp_path):
    """Output project.json's tracks[0] must list clips in --clips arg order."""
    clips = []
    for i in range(4):
        c = tmp_path / f"clip_{i}.mp4"
        # 3s duration ensures ≥2 keyframes so _probe_max_keyframe_interval
        # returns a real value (1 s) and the audio fast path is taken.
        # Shorter clips probe as 999 (single keyframe) and fall through to
        # full re-encode, which still passes this test but doesn't exercise
        # what the test name claims.
        _make_clip(c, sample_rate=44100, duration=3)  # 44k → audio fast path
        clips.append(str(c))
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init("--clips", *clips, "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    track = project["sources"]
    assert len(track) == 4
    for i, item in enumerate(track):
        assert item["id"] == f"clip-{i}"


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_normalizes_clips_in_parallel(tmp_path):
    """3+ clips should be normalized concurrently. Heuristic: wall-time for 4
    clips that each need normalize should be measurably less than 4× a single
    clip's wall-time. We don't measure absolute timing; we rely on the
    observation that 4 audio-fast-path normalizes complete in << 4× serial."""
    import time
    clips = []
    for i in range(4):
        c = tmp_path / f"clip_{i}.mp4"
        # 3s duration → ≥2 keyframes → keyframe-interval probe succeeds →
        # audio fast path taken (the path this test claims to exercise).
        _make_clip(c, sample_rate=44100, duration=3)
        clips.append(str(c))
    ws = tmp_path / "ws"
    ws.mkdir()
    t0 = time.time()
    result = run_init("--clips", *clips, "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    elapsed = time.time() - t0
    assert result.returncode == 0, result.stderr
    # Sanity: 4 fast-path normalizes in parallel should finish in <30s on any
    # reasonable machine. This guards against accidental serialization but is
    # generous enough not to be flaky in CI.
    assert elapsed < 30, f"init took {elapsed:.1f}s — likely serialized"
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    # Under the new contract: 44.1kHz audio is no longer a normalize trigger
    # (audio resampled at compose time). Conformant SDR clips with bad audio
    # rate skip normalize entirely. So we just assert init finished with the
    # right number of items, not what filename they carry.
    assert len(project["sources"]) == 4


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_continues_when_one_clip_fails(tmp_path, monkeypatch):
    """If a clip can't be probed (corrupt file), init should still finish other
    clips' work without silently swallowing the error. The bad clip falls back
    to its original src path (per the existing fall-back semantics), the good
    clip gets normalized. Also: proxy scheduling is skipped (not attempted)
    for the unprobeable clip — there's no info to build the encode from — but
    the good clip still gets its proxy."""
    good = tmp_path / "good.mp4"
    # Use yuv422p so the good clip needs a transcode (yuv422p ≠ yuv420p) — this
    # exercises the transcode path and produces a _normalized_<cs>.mp4 file.
    subprocess.run([
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", "color=red:size=640x480:rate=30:duration=3",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv422p",
        "-g", "30", "-keyint_min", "30",
        "-c:a", "aac", "-ar", "48000",
        str(good),
    ], check=True, capture_output=True, timeout=60)
    bad = tmp_path / "bad.mp4"
    bad.write_bytes(b"not a video")
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init("--clips", str(good), str(bad), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    track = project["sources"]
    assert len(track) == 2
    # Good clip: normalized to project color space.
    assert track[0]["src"].endswith("_normalized_sdr_bt709.mp4")
    # Bad clip: src points at the original (copied-into-workspace) path, NOT
    # at a _normalized_*.mp4 — probe failed, normalize was skipped.
    assert "bad" in track[1]["src"]
    assert "_normalized_" not in track[1]["src"]
    # Good clip still gets a proxy; bad clip (no probe info) gets none — no crash either way.
    assert "proxySrc" in track[0]
    assert "proxySrc" not in track[1]


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_modal_resolution_detection(tmp_path):
    """Project with 1× 640×480 + 2× 1280×720 clips should set settings.resolution
    = [1280, 720] (modal across clips)."""
    a = tmp_path / "a.mp4"; _make_clip(a, width=640, height=480)
    b = tmp_path / "b.mp4"; _make_clip(b, width=1280, height=720)
    c = tmp_path / "c.mp4"; _make_clip(c, width=1280, height=720)
    ws = tmp_path / "ws"; ws.mkdir()
    result = run_init("--clips", str(a), str(b), str(c), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["settings"]["resolution"] == [1280, 720]


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_modal_tiebreak_first_appearance(tmp_path):
    """Tied modes → first-appearance wins (NOT highest resolution).

    Order: 640×480 first, then 1280×720. Both appear once → tied. Result must
    be 640×480 (first-appearance), NOT 1280×720 (highest)."""
    a = tmp_path / "a.mp4"; _make_clip(a, width=640, height=480)
    b = tmp_path / "b.mp4"; _make_clip(b, width=1280, height=720)
    ws = tmp_path / "ws"; ws.mkdir()
    result = run_init("--clips", str(a), str(b), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["settings"]["resolution"] == [640, 480]


# NOTE: The smart-detect display-dims integration test was deliberately omitted.
# Synthetic ffmpeg fixtures (lavfi sources) can't carry displaymatrix side_data
# through the write path in ffmpeg 8.x — `-metadata:s:v:0 rotate=...` silently
# no-ops, and `-display_rotation` is input-only. Real iPhone clips carry the
# metadata natively. The chain "rotated source → portrait canvas" is provable by:
#   1. probe_video swap logic — covered by tests in test_normalize.py
#      (test_probe_video_swaps_dims_for_rotation_minus_90 etc.)
#   2. init.py reads info["display_width"]/["display_height"] before modal —
#      one-line code reading verification.
# A real-iPhone-fixture integration test is filed as a follow-up if rotation
# regressions become a concern.


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_resolution_override(tmp_path):
    """--resolution 1280x720 should set settings.resolution = [1280, 720] regardless
    of source clip dims."""
    a = tmp_path / "a.mp4"; _make_clip(a, width=640, height=480)
    ws = tmp_path / "ws"; ws.mkdir()
    result = run_init("--clips", str(a), "--prompt", "test",
                      "--resolution", "1280x720",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["settings"]["resolution"] == [1280, 720]


def test_init_resolution_invalid_format(tmp_path):
    """--resolution foo should fail with invalid_resolution error."""
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init("--clips", str(clip), "--prompt", "test",
                      "--resolution", "foo",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode != 0
    err = json.loads(result.stderr)
    assert err["error"] == "invalid_resolution"


def test_init_no_clips_uses_aspect_default(tmp_path):
    """Canvas project (no clips) with aspect 9:16 should use ASPECT_RESOLUTIONS['9:16']."""
    user_wf = Path.home() / ".montaj" / "workflows"
    user_wf.mkdir(parents=True, exist_ok=True)
    user_fixture = user_wf / "_test_aspect_default.json"
    user_fixture.write_text(json.dumps({
        "name": "_test_aspect_default",
        "description": "test",
        "project_type": "ai_video",
        "requires_clips": False,
        "steps": [{"id": "noop", "uses": "montaj/probe"}]
    }))
    ws = tmp_path / "ws"; ws.mkdir()
    try:
        result = run_init("--canvas", "--prompt", "test",
                          "--workflow", "_test_aspect_default",
                          "--aspect-ratio", "9:16",
                          env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
        assert result.returncode == 0, result.stderr
        project = json.loads(_project_path_from_stdout(result.stdout).read_text())
        # ASPECT_RESOLUTIONS["9:16"] = (1080, 1920)
        assert project["settings"]["resolution"] == [1080, 1920]
    finally:
        user_fixture.unlink(missing_ok=True)


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_preserves_source_resolution_at_intake(tmp_path):
    """Contract regression: a 4K source on a 1080p-defaulted project must still
    be 4K on disk after init. Locks in resolution-preservation invariant."""
    src = tmp_path / "src4k.mp4"
    _make_clip(src, width=1280, height=720, sample_rate=44100)  # fast-path eligible
    ws = tmp_path / "ws"; ws.mkdir()
    # Force project resolution to 640x480 — different from the source.
    result = run_init("--clips", str(src), "--prompt", "test",
                      "--resolution", "640x480",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["settings"]["resolution"] == [640, 480]

    # The clip's normalized output must still be 1280x720 (source preserved).
    track = project["sources"]
    src_path = track[0]["src"]
    r = subprocess.run(
        ["ffprobe", "-v", "quiet", "-print_format", "json",
         "-show_streams", "-select_streams", "v:0", src_path],
        capture_output=True, text=True, timeout=30,
    )
    assert r.returncode == 0
    stream = json.loads(r.stdout)["streams"][0]
    assert stream["width"] == 1280
    assert stream["height"] == 720


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_contract_every_clip_is_normalized(tmp_path):
    """After init returns, every tracks[0][i].src must satisfy the new contract:
    is_normalized(path, info, project_color_space) == True. The contract checks
    the actual stream content against the project's working color space.

    Uses 3-second clips so the keyframe-interval probe (which inspects the first
    10 seconds and needs ≥2 keyframes to compute a gap) sees enough keyframes."""
    sys.path.insert(0, str(REPO_ROOT))
    from lib.normalize import is_normalized, probe_video

    a = tmp_path / "a.mp4"; _make_clip(a, sample_rate=44100, duration=3)
    b = tmp_path / "b.mp4"; _make_clip(b, sample_rate=48000, duration=3)
    ws = tmp_path / "ws"; ws.mkdir()
    result = run_init("--clips", str(a), str(b), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    project_color_space = project["settings"].get("colorSpace", "sdr_bt709")
    for item in project["sources"]:
        info = probe_video(item["src"])
        assert info is not None, f"probe failed for {item['src']}"
        assert is_normalized(item["src"], info, project_color_space), \
            f"clip is not actually conformant: {item['src']}"


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_probe_cache_is_consumed_by_normalize_loop(tmp_path):
    """probe_video is the most expensive step per clip (two ffprobe subprocesses).
    Smart-resolution detection probes every clip once; _normalize_one MUST read
    from probe_cache instead of re-probing. Verified by wrapping `ffprobe` with a
    counter shim and asserting the per-clip ffprobe count after init equals the
    detection-pass count, NOT 2× it.

    Without the cache, this test would fail: each clip would be probed twice
    (once by detection, once by _normalize_one). With the cache, each clip is
    probed exactly once during detection, then _normalize_one reads from cache.

    (probe_video itself fires 2 ffprobe calls per probe — one for stream info,
    one for keyframe interval. So expected ffprobe count = 2 × n_clips.)"""
    n_clips = 4
    clips = []
    for i in range(n_clips):
        c = tmp_path / f"clip_{i}.mp4"
        _make_clip(c, sample_rate=44100, duration=3)
        clips.append(str(c))

    # Build a counter shim that wraps real ffprobe and records each call as a
    # unique file (via mktemp — atomic across concurrent processes). The naive
    # "read counter, increment, write back" pattern races when init's pool=4
    # workers call ffprobe concurrently: two workers read the same value, both
    # write counter+1, and one increment is lost. mktemp sidesteps this entirely.
    shim_dir = tmp_path / "shim_bin"
    shim_dir.mkdir()
    counter_dir = tmp_path / "ffprobe_calls"
    counter_dir.mkdir()

    real_ffprobe = subprocess.run(["which", "ffprobe"], capture_output=True, text=True).stdout.strip()
    assert real_ffprobe, "could not locate real ffprobe"

    shim = shim_dir / "ffprobe"
    shim.write_text(
        "#!/bin/sh\n"
        f'mktemp "{counter_dir}/call.XXXXXX" >/dev/null\n'
        f'exec "{real_ffprobe}" "$@"\n'
    )
    shim.chmod(0o755)

    ws = tmp_path / "ws"; ws.mkdir()
    env = os.environ.copy()
    env["PATH"] = f"{shim_dir}:{env['PATH']}"
    env["MONTAJ_FFPROBE"] = str(shim)
    env["MONTAJ_WORKSPACE_DIR"] = str(ws)

    result = subprocess.run(
        [sys.executable, INIT_PY, "--clips", *clips, "--prompt", "test"],
        capture_output=True, text=True, env=env,
    )
    assert result.returncode == 0, result.stderr

    ffprobe_count = len(list(counter_dir.iterdir()))
    # Per-clip ffprobe call accounting:
    #   - probe_video()       = 3 ffprobe calls (stream info + keyframe interval + rotation)
    #   - get_duration()      = 1 ffprobe call (duration probe after normalize)
    #   - make_proxy()        = 0 (it is stopped when it stands still, so it needs
    #                           no duration to size a timeout from)
    #   - proxy_source_for()  = 1 ffprobe call (the proxy's provenance, PV42:
    #                           the container comment and fingerprint, which
    #                           probe_video does not read)
    #
    # Detection runs probe_video for each clip = 3 × n_clips.
    # _normalize_one reads from probe_cache (0 extra) and passes the cached
    # `info` into normalize() (which skips its internal probe = 0 extra).
    # Then get_duration is called once = 1 × n_clips, and the proxy's provenance
    # adds 1 × n_clips.
    # Expected total: 5 × n_clips.
    #
    # Without cache OR without info-passthrough, we'd see:
    #   - cache miss in _normalize_one: +3 × n_clips
    #   - normalize() internal probe:   +3 × n_clips
    #   → 11 × n_clips total.
    expected = 5 * n_clips
    expected_no_caching = 11 * n_clips
    assert ffprobe_count == expected, (
        f"probe caching appears bypassed: ffprobe ran {ffprobe_count} times for "
        f"{n_clips} clips. Expected {expected} (cache hit + info passthrough), "
        f"would-be-without-caching: {expected_no_caching}."
    )


# ---------------------------------------------------------------------------
# Color-space smart-detect + override tests
# ---------------------------------------------------------------------------

def _make_hlg_clip(path: Path, *, duration=3):
    """Make a clip tagged with HLG color metadata (yuv420p10le, arib-std-b67).

    Uses x265-params transfer= to force the value into the HEVC bitstream so
    ffprobe reports it on read-back. -color_trc alone isn't enough when the
    source is a synthetic lavfi color filter.
    """
    subprocess.run([
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", f"color=red:size=640x360:rate=30:duration={duration}",
        "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=48000:duration={duration}",
        "-c:v", "libx265", "-preset", "ultrafast", "-crf", "28",
        "-pix_fmt", "yuv420p10le",
        "-x265-params", "transfer=arib-std-b67:colorprim=bt2020:colormatrix=bt2020nc",
        "-color_trc", "arib-std-b67",
        "-color_primaries", "bt2020",
        "-colorspace", "bt2020nc",
        "-g", "30", "-keyint_min", "30",
        "-c:a", "aac", "-ar", "48000",
        str(path),
    ], check=True, capture_output=True, timeout=60)


def _make_pq_clip(path: Path, *, duration=3):
    """Make a clip tagged with PQ color metadata (yuv420p10le, smpte2084).

    Uses x265-params transfer= to force the value into the HEVC bitstream so
    ffprobe reports it on read-back.
    """
    subprocess.run([
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", f"color=red:size=640x360:rate=30:duration={duration}",
        "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=48000:duration={duration}",
        "-c:v", "libx265", "-preset", "ultrafast", "-crf", "28",
        "-pix_fmt", "yuv420p10le",
        "-x265-params", "transfer=smpte2084:colorprim=bt2020:colormatrix=bt2020nc",
        "-color_trc", "smpte2084",
        "-color_primaries", "bt2020",
        "-colorspace", "bt2020nc",
        "-g", "30", "-keyint_min", "30",
        "-c:a", "aac", "-ar", "48000",
        str(path),
    ], check=True, capture_output=True, timeout=60)


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_smart_detects_hdr_hlg_from_iphone_clips(tmp_path):
    """All-HLG clips → settings.colorSpace == 'hdr_hlg', no normalize files written."""
    clips = []
    for i in range(2):
        c = tmp_path / f"hlg_{i}.mp4"
        _make_hlg_clip(c)
        clips.append(str(c))
    ws = tmp_path / "ws"; ws.mkdir()
    result = run_init("--clips", *clips, "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["settings"]["colorSpace"] == "hdr_hlg"
    # No clip should have been normalized — sources are conformant for HLG project.
    for item in project["sources"]:
        assert "_normalized_" not in item["src"], \
            f"HLG clip should pass through HLG project unchanged: {item['src']}"


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_smart_detects_modal_hlg_with_sdr_outlier(tmp_path):
    """2× HLG + 1× SDR → settings.colorSpace == 'hdr_hlg' (modal wins).
    The 1 SDR outlier will be inverse-stretched on the fly, not the other 27
    HDR clips tonemapped down. Critical for iPhone-dominant workflows."""
    a = tmp_path / "hlg1.mp4"; _make_hlg_clip(a)
    b = tmp_path / "hlg2.mp4"; _make_hlg_clip(b)
    c = tmp_path / "sdr.mp4"; _make_clip(c, duration=3)
    ws = tmp_path / "ws"; ws.mkdir()
    result = run_init("--clips", str(a), str(b), str(c), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["settings"]["colorSpace"] == "hdr_hlg"
    # Modal-wins progress message should name the chosen space and the count.
    assert "detected colorSpace=hdr_hlg" in result.stderr
    assert "modal: 2 of 3 clips" in result.stderr


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_smart_detects_sdr_on_tie(tmp_path):
    """1× HLG + 1× SDR (tied at 1 each) → settings.colorSpace == 'sdr_bt709'.
    Tiebreak rule: SDR wins when tied with HDR (conservative on inverse-stretch)."""
    sys.path.insert(0, str(REPO_ROOT))
    from lib.look import MASTER_LOOK

    a = tmp_path / "hlg.mp4"; _make_hlg_clip(a)
    b = tmp_path / "sdr.mp4"; _make_clip(b, duration=3)
    ws = tmp_path / "ws"; ws.mkdir()
    result = run_init("--clips", str(a), str(b), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["settings"]["colorSpace"] == "sdr_bt709"
    track = project["sources"]
    # Clip order follows --clips arg order (a=hlg, b=sdr) — see
    # test_init_normalize_preserves_clip_order. The HLG clip is tone-mapped
    # down into the SDR project (transcode through the Montaj Vivid LUT), so
    # its master carries the look tag (SP6b Task T3, normalized_output_path).
    # The SDR clip is already conformant (unknown-transfer passes sdr_bt709's
    # transfer_values) — it never goes through normalize, so it keeps its
    # original, untagged filename entirely.
    assert track[0]["src"].endswith(f"_normalized_sdr_bt709_{MASTER_LOOK}.mp4"), track[0]["src"]
    assert "_normalized_" not in track[1]["src"], track[1]["src"]


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_smart_detects_pq_from_mixed_hdr(tmp_path):
    """1× HLG + 1× PQ (no SDR, tied) → settings.colorSpace == 'hdr_pq'
    (PQ wins HDR-only ties; HLG converts cleanly into PQ container)."""
    a = tmp_path / "hlg.mp4"; _make_hlg_clip(a)
    b = tmp_path / "pq.mp4"; _make_pq_clip(b)
    ws = tmp_path / "ws"; ws.mkdir()
    result = run_init("--clips", str(a), str(b), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["settings"]["colorSpace"] == "hdr_pq"


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_color_space_override_via_cli(tmp_path):
    """--color-space hdr_hlg forces HLG even when sources are all SDR."""
    a = tmp_path / "sdr.mp4"; _make_clip(a, duration=3)
    ws = tmp_path / "ws"; ws.mkdir()
    result = run_init("--clips", str(a), "--prompt", "test",
                      "--color-space", "hdr_hlg",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["settings"]["colorSpace"] == "hdr_hlg"


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_eager_sdr_into_hdr_keeps_src_on_the_staged_original(tmp_path):
    """An SDR clip converted into an HDR project (PV42): `src` stays the staged
    original and the full-source `_w203` conversion is its `normalizedSrc`
    cache, on both the track item and the `sources` entry."""
    a = tmp_path / "sdr.mp4"; _make_clip(a, duration=1)
    ws = tmp_path / "ws"; ws.mkdir()
    result = run_init("--clips", str(a), "--prompt", "test",
                      "--color-space", "hdr_hlg", "--no-proxy",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["settings"]["colorSpace"] == "hdr_hlg"
    for item in (project["sources"][0],):
        staged = Path(item["src"])
        assert staged.name == "sdr.mp4" and staged.parent != tmp_path
        assert item["normalizedSrc"] == str(staged.with_name("sdr_normalized_hdr_hlg_w203.mp4"))
        assert Path(item["normalizedSrc"]).is_file()
        assert item["normalizedInPoint"] == 0


def test_init_no_clips_uses_default_color_space(tmp_path):
    """Canvas projects (no clips) get the SDR default color space."""
    user_wf = Path.home() / ".montaj" / "workflows"
    user_wf.mkdir(parents=True, exist_ok=True)
    user_fixture = user_wf / "_test_canvas_cs.json"
    user_fixture.write_text(json.dumps({
        "name": "_test_canvas_cs",
        "description": "test",
        "project_type": "ai_video",
        "requires_clips": False,
        "steps": [{"id": "noop", "uses": "montaj/probe"}]
    }))
    ws = tmp_path / "ws"; ws.mkdir()
    try:
        result = run_init("--canvas", "--prompt", "test", "--workflow", "_test_canvas_cs",
                          env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
        assert result.returncode == 0, result.stderr
        project = json.loads(_project_path_from_stdout(result.stdout).read_text())
        assert project["settings"]["colorSpace"] == "sdr_bt709"
    finally:
        user_fixture.unlink(missing_ok=True)


def test_init_color_space_override_via_canvas(tmp_path):
    """--color-space hdr_pq forces PQ on a canvas project (no clips → no smart-detect)."""
    user_wf = Path.home() / ".montaj" / "workflows"
    user_wf.mkdir(parents=True, exist_ok=True)
    user_fixture = user_wf / "_test_canvas_pq.json"
    user_fixture.write_text(json.dumps({
        "name": "_test_canvas_pq",
        "description": "test",
        "project_type": "ai_video",
        "requires_clips": False,
        "steps": [{"id": "noop", "uses": "montaj/probe"}]
    }))
    ws = tmp_path / "ws"; ws.mkdir()
    try:
        result = run_init("--canvas", "--prompt", "test", "--workflow", "_test_canvas_pq",
                          "--color-space", "hdr_pq",
                          env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
        assert result.returncode == 0, result.stderr
        project = json.loads(_project_path_from_stdout(result.stdout).read_text())
        assert project["settings"]["colorSpace"] == "hdr_pq"
    finally:
        user_fixture.unlink(missing_ok=True)


# ---------------------------------------------------------------------------
# --profile snapshot tests (Phase 2 of profile-assets feature)
#
# All tests redirect HOME → tmp_path so the profile dir resolution
# (~/.montaj/profiles/{name}) lands inside the test sandbox. The assets
# manifest helper reads from Path.home() which honors $HOME on Unix.
# ---------------------------------------------------------------------------

def _write_profile_manifest(home: Path, profile: str, manifest: dict) -> None:
    """Write a manifest.json under the fake HOME's profile assets dir."""
    assets_dir = home / ".montaj" / "profiles" / profile / "assets"
    assets_dir.mkdir(parents=True, exist_ok=True)
    (assets_dir / "manifest.json").write_text(json.dumps(manifest))


def _make_profile_dir(home: Path, profile: str) -> Path:
    """Create the profile dir but no assets/ subdir — returns the profile dir."""
    profile_dir = home / ".montaj" / "profiles" / profile
    profile_dir.mkdir(parents=True, exist_ok=True)
    return profile_dir


def test_profile_snapshot_with_populated_manifest(tmp_path):
    """--profile <name> with a populated manifest snapshots summary + sorted
    availableAssets (each with filename, description, tags) into project.json."""
    home = tmp_path / "home"
    home.mkdir()
    _write_profile_manifest(home, "alice", {
        "summary": "alice's brand kit",
        "files": {
            "zebra.png":  {"description": "logo dark",  "tags": ["logo", "dark"]},
            "alpha.jpg":  {"description": "headshot",   "tags": []},
            "middle.svg": {"description": "wordmark",   "tags": ["logo"]},
        },
    })
    ws = tmp_path / "ws"
    ws.mkdir()
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init(
        "--clips", str(clip), "--prompt", "test", "--profile", "alice",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "HOME": str(home)},
    )
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())

    assert project["profile"] == "alice"
    snap = project["profileSnapshot"]
    assert snap["name"] == "alice"
    assert snap["summary"] == "alice's brand kit"
    # availableAssets must be sorted by filename for deterministic output.
    filenames = [a["filename"] for a in snap["availableAssets"]]
    assert filenames == ["alpha.jpg", "middle.svg", "zebra.png"]
    # Each entry has the canonical shape.
    for entry in snap["availableAssets"]:
        assert set(entry.keys()) == {"filename", "description", "tags"}
        assert isinstance(entry["description"], str)
        assert isinstance(entry["tags"], list)
    # Spot-check one entry preserves description + tags.
    by_name = {a["filename"]: a for a in snap["availableAssets"]}
    assert by_name["zebra.png"]["description"] == "logo dark"
    assert by_name["zebra.png"]["tags"] == ["logo", "dark"]
    # Empty-tags case keeps tags as [] (not omitted).
    assert by_name["alpha.jpg"]["tags"] == []


def test_profile_snapshot_byte_identical_across_runs(tmp_path):
    """Two init runs with identical inputs must yield byte-identical
    profileSnapshot blocks (sort stability)."""
    home = tmp_path / "home"
    home.mkdir()
    _write_profile_manifest(home, "bob", {
        "summary": "",
        "files": {
            "c.png": {"description": "", "tags": []},
            "a.png": {"description": "", "tags": []},
            "b.png": {"description": "", "tags": []},
        },
    })
    snaps = []
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    for i in range(2):
        ws = tmp_path / f"ws{i}"
        ws.mkdir()
        r = run_init(
            "--clips", str(clip), "--prompt", "test", "--profile", "bob",
            env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "HOME": str(home)},
        )
        assert r.returncode == 0, r.stderr
        proj = json.loads(_project_path_from_stdout(r.stdout).read_text())
        snaps.append(proj["profileSnapshot"])
    assert snaps[0] == snaps[1]
    assert [a["filename"] for a in snaps[0]["availableAssets"]] == ["a.png", "b.png", "c.png"]


def test_profile_snapshot_no_assets_dir(tmp_path):
    """--profile <name> with a profile dir but no assets/ subdir → snapshot is
    present with empty summary + empty availableAssets."""
    home = tmp_path / "home"
    home.mkdir()
    _make_profile_dir(home, "carol")  # no assets/ subdir created
    ws = tmp_path / "ws"
    ws.mkdir()
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init(
        "--clips", str(clip), "--prompt", "test", "--profile", "carol",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "HOME": str(home)},
    )
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["profile"] == "carol"
    assert project["profileSnapshot"] == {
        "name": "carol", "summary": "", "availableAssets": [],
    }


def test_profile_snapshot_assets_dir_no_manifest(tmp_path):
    """--profile <name> with assets/ but no manifest.json → snapshot is present
    with empty summary + empty availableAssets."""
    home = tmp_path / "home"
    home.mkdir()
    assets_dir = home / ".montaj" / "profiles" / "dave" / "assets"
    assets_dir.mkdir(parents=True)  # no manifest.json
    ws = tmp_path / "ws"
    ws.mkdir()
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init(
        "--clips", str(clip), "--prompt", "test", "--profile", "dave",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "HOME": str(home)},
    )
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["profileSnapshot"] == {
        "name": "dave", "summary": "", "availableAssets": [],
    }


def test_profile_snapshot_corrupt_manifest(tmp_path):
    """--profile <name> with corrupt manifest.json (invalid JSON) → snapshot is
    present with empty summary + empty availableAssets (helper handles it)."""
    home = tmp_path / "home"
    home.mkdir()
    assets_dir = home / ".montaj" / "profiles" / "eve" / "assets"
    assets_dir.mkdir(parents=True)
    (assets_dir / "manifest.json").write_text("{not valid json")
    ws = tmp_path / "ws"
    ws.mkdir()
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init(
        "--clips", str(clip), "--prompt", "test", "--profile", "eve",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "HOME": str(home)},
    )
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["profileSnapshot"] == {
        "name": "eve", "summary": "", "availableAssets": [],
    }


def test_no_profile_omits_both_fields(tmp_path):
    """No --profile → both `profile` and `profileSnapshot` absent (existing
    readers must continue seeing absence as before — no widening)."""
    ws = tmp_path / "ws"
    ws.mkdir()
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init(
        "--clips", str(clip), "--prompt", "test",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws)},
    )
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert "profile" not in project
    assert "profileSnapshot" not in project


def test_profile_snapshot_includes_style_profile_path_when_present(tmp_path):
    """A profile with style_profile.md present at init → snapshot includes
    `styleProfilePath` pointing at that absolute path. Validates the live
    pointer the agent uses to read editorial direction."""
    home = tmp_path / "home"
    home.mkdir()
    profile_dir = _make_profile_dir(home, "frank")
    style_md = profile_dir / "style_profile.md"
    style_md.write_text("# Frank's analyzed style\n")
    ws = tmp_path / "ws"
    ws.mkdir()
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init(
        "--clips", str(clip), "--prompt", "test", "--profile", "frank",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "HOME": str(home)},
    )
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    snap = project["profileSnapshot"]
    assert snap["styleProfilePath"] == str(style_md)


def test_profile_snapshot_omits_style_profile_path_when_absent(tmp_path):
    """No style_profile.md at init → `styleProfilePath` is OMITTED from the
    snapshot entirely (not present-but-empty). Agents gate on key presence."""
    home = tmp_path / "home"
    home.mkdir()
    _make_profile_dir(home, "grace")  # no style_profile.md created
    ws = tmp_path / "ws"
    ws.mkdir()
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init(
        "--clips", str(clip), "--prompt", "test", "--profile", "grace",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "HOME": str(home)},
    )
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    snap = project["profileSnapshot"]
    assert "styleProfilePath" not in snap


# ---------------------------------------------------------------------------
# --id flag tests (Task 1 of 2026-05-10-init-id-passthrough plan)
# ---------------------------------------------------------------------------

CANONICAL_ID = "550e8400-e29b-41d4-a716-446655440000"


def test_init_with_explicit_id_uses_supplied_value(tmp_path, monkeypatch):
    """--id <canonical-uuid> overrides the server-generated UUID in project.json."""
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(tmp_path))
    result = subprocess.run(
        [sys.executable, "-m", "project.init",
         "--prompt", "test",
         "--workflow", "carousel",
         "--carousel-aspect", "square",
         "--id", CANONICAL_ID,
         "--project-path", "explicit-id-test"],
        capture_output=True, text=True,
    )
    assert result.returncode == 0, result.stderr
    project_json = json.loads((tmp_path / "explicit-id-test" / "project.json").read_text())
    assert project_json["id"] == CANONICAL_ID


@pytest.mark.parametrize("non_canonical", [
    "550E8400-E29B-41D4-A716-446655440000",                # uppercase hex
    "550e8400e29b41d4a716446655440000",                    # hex32, no dashes
    "{550e8400-e29b-41d4-a716-446655440000}",              # braced
    "urn:uuid:550e8400-e29b-41d4-a716-446655440000",       # urn prefix
])
def test_init_with_non_canonical_id_is_canonicalized(tmp_path, monkeypatch, non_canonical):
    """Non-canonical-but-parseable UUID forms are accepted and stored canonicalized.
    This is the contract that makes find_project_dir's string-equality match safe
    against logically-equal-but-textually-different ids."""
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(tmp_path))
    # Use a unique project-path per parametrize case — same canonical id under
    # different surface forms would otherwise collide on directory creation.
    safe_subdir = f"non-canon-{abs(hash(non_canonical))}"
    result = subprocess.run(
        [sys.executable, "-m", "project.init",
         "--prompt", "test",
         "--workflow", "carousel",
         "--carousel-aspect", "square",
         "--id", non_canonical,
         "--project-path", safe_subdir],
        capture_output=True, text=True,
    )
    assert result.returncode == 0, result.stderr
    project_json = json.loads((tmp_path / safe_subdir / "project.json").read_text())
    assert project_json["id"] == CANONICAL_ID


def test_init_without_id_generates_uuid(tmp_path, monkeypatch):
    """Absence of --id preserves current behavior — generated UUID, valid format."""
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(tmp_path))
    result = subprocess.run(
        [sys.executable, "-m", "project.init",
         "--prompt", "test",
         "--workflow", "carousel",
         "--carousel-aspect", "square",
         "--project-path", "no-id-test"],
        capture_output=True, text=True,
    )
    assert result.returncode == 0, result.stderr
    project_json = json.loads((tmp_path / "no-id-test" / "project.json").read_text())
    # Round-trips through uuid.UUID — proves it's a valid canonical UUID string.
    assert str(uuid.UUID(project_json["id"])) == project_json["id"]


@pytest.mark.parametrize("bad_id", [
    "not-a-uuid",
    "550e8400-e29b-41d4-a716",                       # truncated
    "",                                              # empty
    "550e8400-e29b-41d4-a716-44665544000Z",          # invalid hex character
    "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz",          # all non-hex
])
def test_init_with_invalid_id_rejected(tmp_path, monkeypatch, bad_id):
    """Truly malformed --id exits non-zero with invalid_id error, no project created."""
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(tmp_path))
    result = subprocess.run(
        [sys.executable, "-m", "project.init",
         "--prompt", "test",
         "--workflow", "carousel",
         "--carousel-aspect", "square",
         "--id", bad_id,
         "--project-path", "bad-id-test"],
        capture_output=True, text=True,
    )
    assert result.returncode != 0
    err = json.loads("".join(l for l in result.stderr.splitlines(keepends=True) if not l.startswith("MONTAJ_TIMING ")))
    assert err["error"] == "invalid_id"
    # No project directory should have been created on validation failure.
    assert not (tmp_path / "bad-id-test").exists()


# ---------------------------------------------------------------------------
# --symlink-clips and --derived-from tests
# ---------------------------------------------------------------------------

@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_symlink_clips_creates_symlink(tmp_path):
    """--symlink-clips stages the clip as a symlink named clip-<n><ext> (H4), not the source's own name."""
    ws = tmp_path / "ws"; ws.mkdir()
    src = tmp_path / "source.mov"; _make_clip(src, duration=1)
    result = run_init(
        "--prompt", "p", "--workflow", "overlays",
        "--clips", str(src),
        "--symlink-clips",
        "--project-path", "proj",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws)},
    )
    assert result.returncode == 0, result.stderr
    proj_json = _project_path_from_stdout(result.stdout)
    staged = proj_json.parent / "clip-0.mov"
    assert staged.is_symlink(), "clip should be symlinked, not copied"
    assert staged.resolve() == src.resolve()
    assert not (proj_json.parent / "source.mov").exists()  # never the source's own name


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_symlink_clips_named_project_json_does_not_plant_it(tmp_path):
    """H4: a clip source called project.json (or a dot-name) is staged as clip-<n>..., never as a link
    that could redirect the project.json write. (probe_video reads content, not the extension, so a real
    video renamed project.json still links; lazy mode keeps the symlink as-is.)"""
    ws = tmp_path / "ws"; ws.mkdir()
    real = tmp_path / "real.mp4"; _make_clip(real, duration=1)
    bad = tmp_path / "project.json"; shutil.copy(real, bad)
    dot = tmp_path / ".hidden.mov"; shutil.copy(real, dot)
    result = run_init(
        "--prompt", "p", "--workflow", "overlays", "--normalize", "lazy",
        "--clips", str(bad), str(dot),
        "--symlink-clips", "--project-path", "proj",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws)},
    )
    assert result.returncode == 0, result.stderr
    proj_json = _project_path_from_stdout(result.stdout)
    staged = sorted(p.name for p in proj_json.parent.iterdir() if p.is_symlink())
    assert staged == ["clip-0.json", "clip-1.mov"], staged
    # the real project.json is a regular file montaj wrote, not a link into a clip source
    assert not (proj_json.parent / "project.json").is_symlink()
    assert json.loads(proj_json.read_text())["id"]


def test_symlink_clips_refuses_a_non_video(tmp_path):
    """H4: only files that probe as video may be linked, so an arbitrary file cannot be symlinked in."""
    ws = tmp_path / "ws"; ws.mkdir()
    notvideo = tmp_path / "secret.mov"; notvideo.write_bytes(b"\x00" * 1024)
    result = run_init(
        "--prompt", "p", "--workflow", "overlays",
        "--clips", str(notvideo), "--symlink-clips", "--project-path", "proj",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws)},
    )
    assert result.returncode != 0
    assert "video" in result.stderr.lower()


def test_write_project_json_does_not_follow_a_planted_symlink(tmp_path):
    """H4: _write_project_json opens O_NOFOLLOW, so a symlink planted at project.json is not written
    through (its target is left untouched)."""
    import project.init as init_mod
    victim = tmp_path / "victim.txt"; victim.write_text("KEEP")
    proj = tmp_path / "proj"; proj.mkdir()
    link = proj / "project.json"; link.symlink_to(victim)
    with pytest.raises(OSError):
        init_mod._write_project_json(str(link), {"id": "x"})
    assert victim.read_text() == "KEEP"


def test_derived_from_written(tmp_path):
    """--derived-from writes derivedFrom into project.json."""
    ws = tmp_path / "ws"; ws.mkdir()
    src = tmp_path / "source.mp4"; src.write_bytes(b"\x00" * 1024)
    result = run_init(
        "--prompt", "p", "--workflow", "overlays",
        "--clips", str(src),
        "--derived-from", "src-123",
        "--project-path", "proj2",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws)},
    )
    assert result.returncode == 0, result.stderr
    proj_json = _project_path_from_stdout(result.stdout)
    data = json.loads(proj_json.read_text())
    assert data["derivedFrom"] == "src-123"


# ---------------------------------------------------------------------------
# --normalize flag tests
# ---------------------------------------------------------------------------

@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_normalize_lazy_skips_transcode(tmp_path):
    """--normalize lazy must record normalize=lazy in settings, leave src
    pointing at the original staged file, and write no _normalized_* file."""
    src = tmp_path / "src.mp4"
    _make_clip(src, duration=1)
    result = run_init(
        "--prompt", "p", "--workflow", "overlays", "--clips", str(src),
        "--normalize", "lazy",
        env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)},
    )
    assert result.returncode == 0, result.stderr
    proj_json = _project_path_from_stdout(result.stdout)
    data = json.loads(proj_json.read_text())
    assert data["settings"].get("normalize") == "lazy"
    assert "_normalized_" not in data["sources"][0]["src"]
    proj_dir = proj_json.parent
    assert not list(proj_dir.glob("*_normalized_*.mp4"))


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_normalize_default_eager_unchanged(tmp_path):
    """Without --normalize, settings must NOT include a normalize key (eager
    projects remain byte-identical to today)."""
    src = tmp_path / "src.mp4"
    _make_clip(src, duration=1)
    result = run_init(
        "--prompt", "p", "--workflow", "overlays", "--clips", str(src),
        env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)},
    )
    assert result.returncode == 0, result.stderr
    data = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert "normalize" not in data["settings"]


# ---------------------------------------------------------------------------
# Editing proxy scheduling (SP3) — full-source AV1 preview asset
# ---------------------------------------------------------------------------

def _make_ffmpeg_spy(tmp_path: Path, *, fail: bool, real_ffmpeg: str | None = None) -> tuple:
    """Write an ffmpeg wrapper that appends its argv (one arg per line, a lone
    '---' line between invocations) to a log file.

    `fail=False` execs the real ffmpeg afterwards — the encode actually runs
    (safe for the plain-scale/SDR arm, which never touches zscale).
    `fail=True` exits 1 immediately without running anything — deterministic,
    used for the HDR/tonemap arm: per tests/test_proxy.py's own policy, the
    tonemap arm is asserted at the command level rather than run end-to-end,
    since a real HDR encode depends on the box having libzimg/zscale
    installed (a known-fragile dependency).

    Only MONTAJ_FFMPEG is overridden — ffprobe (probing) is untouched, so
    color-space detection and is_normalized() checks behave normally.

    `real_ffmpeg` is the binary the spy runs; the default is the ffmpeg the
    code resolves (tests.conftest.FFMPEG_BIN), not a bare PATH lookup.
    """
    log = tmp_path / "ffmpeg_calls.log"
    wrapper = tmp_path / "fake_ffmpeg.sh"
    real_ffmpeg = real_ffmpeg or FFMPEG_BIN  # the ffmpeg the code runs, not PATH's (PV52)
    assert real_ffmpeg, "could not locate real ffmpeg"
    body = (
        "#!/bin/bash\n"
        "{\n"
        '  for a in "$@"; do printf \'%s\\n\' "$a"; done\n'
        "  echo '---'\n"
        f'}} >> "{log}"\n'
        # _has_zscale()'s own capability probe (`ffmpeg -filters`) must always
        # answer truthfully, even in fail=True mode — otherwise it sees the
        # spy "fail" and concludes zscale is unavailable, silently swapping
        # in the degraded fallback vf instead of the real tonemap chain.
        'if [ "$1" = "-filters" ]; then\n'
        f'  exec "{real_ffmpeg}" "$@"\n'
        "fi\n"
    )
    body += "exit 1\n" if fail else f'exec "{real_ffmpeg}" "$@"\n'
    wrapper.write_text(body)
    wrapper.chmod(0o755)
    return wrapper, log


def _proxy_encodes(log: Path) -> list[tuple[str, str]]:
    """(input, -vf) of every proxy encode in an ffmpeg-spy log: the proxy is
    the only encode with libopus audio."""
    out = []
    for block in (b for b in log.read_text().split("---\n") if b.strip()):
        args = block.strip("\n").split("\n")
        if "libopus" in args:
            out.append((args[args.index("-i") + 1], args[args.index("-vf") + 1]))
    return out


def _zscale_ffmpeg() -> str | None:
    """The ffmpeg montaj resolves, when it has zscale and lut3d (so a proxy
    that is wrongly graded really is graded)."""
    from lib.common import ffmpeg_bin
    import lib.normalize as nm
    return ffmpeg_bin() if nm._has_zscale() and nm._has_lut3d() else None


PLAIN_PROXY_VF = "scale='if(gt(iw,ih),-2,720)':'if(gt(iw,ih),720,-2)',format=yuv420p"
# The lavfi clips these tests make are untagged; their proxy reads them as BT.709 (PV42 G6).
UNTAGGED_PROXY_VF = "setparams=colorspace=bt709:color_trc=bt709:color_primaries=bt709," + PLAIN_PROXY_VF


def _last_ffmpeg_vf(log: Path) -> str:
    """Parse an ffmpeg-spy log (see _make_ffmpeg_spy) and return the -vf
    value of the LAST logged invocation."""
    blocks = [b for b in log.read_text().split("---\n") if b.strip()]
    args = blocks[-1].strip("\n").split("\n")
    return args[args.index("-vf") + 1]


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_eager_proxy_written_to_sources_and_tracks(tmp_path):
    """Eager (default) mode: a full-source H.264 proxy is encoded and
    clip["proxySrc"] lands on BOTH project['sources'] and
    project['tracks'][0] — the two arrays share the same dict objects."""
    sys.path.insert(0, str(REPO_ROOT))
    from lib.proxy import PROXY_FORMAT, PROXY_LOOK

    src = tmp_path / "clip.mp4"
    _make_clip(src, duration=1)
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init("--clips", str(src), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    track_item = project["sources"][0]
    source_item = project["sources"][0]

    assert "proxySrc" in track_item
    assert track_item["proxySrc"] == source_item["proxySrc"]

    proxy_path = Path(track_item["proxySrc"])
    assert proxy_path.name.endswith(f"_proxy_{PROXY_LOOK}_{PROXY_FORMAT}.mp4")
    assert proxy_path.exists() and proxy_path.stat().st_size > 0


def test_init_proxy_inline_duration_gate_defers_long_sources(tmp_path):
    """SP3 fix B1: a source longer than --proxy-inline-max is NOT proxied
    inline — init logs 'proxy deferred', leaves proxySrc absent, and exits 0
    fast (the /api/proxy backfill job owns it later). Gate forced to ~0 so
    even the 1s fixture counts as 'long'."""
    src = tmp_path / "clip.mp4"
    _make_clip(src, duration=1)
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init("--clips", str(src), "--prompt", "test",
                      "--proxy-inline-max", "0.001",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert "proxySrc" not in project["sources"][0]
    assert "proxy deferred" in (result.stderr + result.stdout)
    # Nothing was encoded.
    assert not list(ws.rglob("*_proxy_*.mp4"))


def test_init_proxy_inline_duration_gate_sums_across_clips(tmp_path):
    """The inline-proxy gate is a TOTAL-footage budget, decided once for the
    whole import, not a per-clip check: many individually-short clips whose
    SUM exceeds the budget must ALL defer, even though each one alone (1s)
    would clear a per-clip gate on its own. This is exactly the case a
    per-clip gate gets wrong — and the case this total-duration gate exists
    to fix."""
    clips = []
    for i in range(3):
        c = tmp_path / f"clip_{i}.mp4"
        _make_clip(c, duration=1)
        clips.append(str(c))
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init(
        "--clips", *clips, "--prompt", "test",
        "--proxy-inline-max", "2",  # 3 * 1s = 3s total > 2s budget
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws)},
    )
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    track = project["sources"]
    assert len(track) == 3
    for item in track:
        assert "proxySrc" not in item
    assert "proxy deferred" in (result.stderr + result.stdout)
    # Nothing was encoded — not even for the first clip(s), which a buggy
    # per-clip gate would have let through before the running total crossed
    # the budget.
    assert not list(ws.rglob("*_proxy_*.mp4"))


def test_init_proxy_inline_duration_gate_under_total_budget_encodes_inline(tmp_path):
    """Converse of the above: several short clips whose SUMMED duration is
    still under the inline budget all get proxied inline, same as a single
    short clip would."""
    from lib.proxy import PROXY_FORMAT, PROXY_LOOK

    clips = []
    for i in range(3):
        c = tmp_path / f"clip_{i}.mp4"
        _make_clip(c, duration=1)
        clips.append(str(c))
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init(
        "--clips", *clips, "--prompt", "test",
        "--proxy-inline-max", "60",  # 3 * 1s = 3s total, well under budget
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws)},
    )
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    track = project["sources"]
    assert len(track) == 3
    for item in track:
        assert "proxySrc" in item
        proxy_path = Path(item["proxySrc"])
        assert proxy_path.name.endswith(f"_proxy_{PROXY_LOOK}_{PROXY_FORMAT}.mp4")
        assert proxy_path.exists() and proxy_path.stat().st_size > 0
    assert "proxy deferred" not in (result.stderr + result.stdout)


def test_init_no_proxy_flag_skips_and_persists_setting(tmp_path):
    """SP3 fix B1: --no-proxy skips proxy generation entirely and records the
    opt-out as settings.proxy: false (a workflow's "proxy": false takes the
    same proxy_enabled path)."""
    src = tmp_path / "clip.mp4"
    _make_clip(src, duration=1)
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init("--clips", str(src), "--prompt", "test", "--no-proxy",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert "proxySrc" not in project["sources"][0]
    assert project["settings"].get("proxy") is False
    assert not list(ws.rglob("*_proxy_*.mp4"))


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_eager_proxy_command_is_plain_scale_no_tonemap(tmp_path):
    """Eager clips in an SDR project are encoded with tonemap=False — the
    (possibly just-normalized) master is already SDR-conformed, so the proxy's
    -vf is plain scale, no zscale chain. (HDR-project eager clips DO tonemap
    since SP6b — see test_init_eager_proxy_command_tonemaps_for_hdr_project.)"""
    wrapper, log = _make_ffmpeg_spy(tmp_path, fail=False)
    src = tmp_path / "clip.mp4"
    _make_clip(src, duration=1)  # yuv420p/48k → conformant "skip" path, no normalize ffmpeg call
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init(
        "--clips", str(src), "--prompt", "test",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "MONTAJ_FFMPEG": str(wrapper)},
    )
    assert result.returncode == 0, result.stderr
    vf = _last_ffmpeg_vf(log)
    # scale THEN format=yuv420p, and no zscale chain between them. The pix_fmt
    # conversion is not a tonemap: libx264 (unlike the libsvtav1 it replaced)
    # takes its profile from the input pix_fmt, so a 10-bit or 4:2:2 source
    # would otherwise yield High 10 / High 4:2:2 — profiles no browser decodes,
    # handed to a capability gate that declares them playable.
    assert vf == "scale='if(gt(iw,ih),-2,720)':'if(gt(iw,ih),720,-2)',format=yuv420p"
    assert "zscale" not in vf and "tonemap" not in vf
    assert "zscale" not in vf


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_eager_proxy_command_tonemaps_for_hdr_project(tmp_path):
    """Policy v3 (SP6b Task T5): an EAGER-HDR project (all-HLG import, no SDR
    outlier — smart-detect picks hdr_hlg, the HLG clip is already conformant
    so it takes the "skip" path, no normalize() call) previously got an
    un-tone-mapped HDR AV1 proxy, leaving the browser to improvise its own
    tone-mapping for preview. The eager arm must now tone-map whenever the
    master feeding the proxy is HDR, regardless of the project's own working
    color space. Command-level assertion only (spy exits 1 immediately, same
    rationale as test_init_lazy_proxy_command_uses_tonemap_for_hdr_source
    above — a real HDR encode depends on the box having zscale)."""
    if not HAS_ZSCALE:
        skip_or_fail("ffmpeg with zscale not available (the tonemap chain needs it)")
    wrapper, log = _make_ffmpeg_spy(tmp_path, fail=True)
    src = tmp_path / "clip.mp4"
    _make_hlg_clip(src, duration=1)
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init(
        "--clips", str(src), "--prompt", "test",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "MONTAJ_FFMPEG": str(wrapper)},
    )
    assert result.returncode == 0, result.stderr  # proxy failure is non-blocking
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert project["settings"]["colorSpace"] == "hdr_hlg"
    assert project["sources"][0]["src"].endswith("clip.mp4")  # skip path: no _normalized_ master
    assert "proxySrc" not in project["sources"][0]  # the spy's exit 1 forced a failure
    assert "proxy FAILED" in result.stderr

    vf = _last_ffmpeg_vf(log)
    scale_idx = vf.index("scale=")
    zscale_idx = vf.index("zscale=")
    assert scale_idx < zscale_idx, f"scale must precede the zscale chain: {vf!r}"
    assert vf.index("format=rgb48le") < vf.index("lut3d=")


@pytest.mark.skipif(not HAS_FFMPEG or not _zscale_ffmpeg(), reason="ffmpeg with zscale not available")
def test_init_eager_sdr_into_hdr_proxy_comes_from_the_original_ungraded(tmp_path):
    """PV42: an SDR clip converted into an HDR project keeps its original as
    `src`, and its proxy is encoded from that original with no grade (the
    grade is for HDR-origin footage only, whatever the project is)."""
    wrapper, log = _make_ffmpeg_spy(tmp_path, fail=False, real_ffmpeg=_zscale_ffmpeg())
    src = tmp_path / "sdr.mp4"
    _make_clip(src, duration=1)
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init(
        "--clips", str(src), "--prompt", "test", "--color-space", "hdr_hlg",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "MONTAJ_FFMPEG": str(wrapper)},
    )
    assert result.returncode == 0, result.stderr
    item = json.loads(_project_path_from_stdout(result.stdout).read_text())["sources"][0]
    assert item["normalizedSrc"]  # converted, as a cache
    assert _proxy_encodes(log) == [(item["src"], UNTAGGED_PROXY_VF)]
    assert item["proxySrc"]


def _make_marked_conversion(tmp_path: Path) -> tuple[Path, Path]:
    """An SDR bt709 clip and its SDR-to-HLG conversion by lib.normalize, which
    carries the marker naming the clip. Returns (original, conversion)."""
    from lib.common import ffmpeg_bin
    import lib.normalize as nm

    original = tmp_path / "screen.mp4"
    subprocess.run([
        ffmpeg_bin(), "-y", "-v", "error",
        "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=1",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30",
        "-bsf:v", "h264_metadata=transfer_characteristics=1:colour_primaries=1:matrix_coefficients=1",
        "-c:a", "aac", "-shortest", str(original),
    ], check=True, capture_output=True, timeout=60)
    conversion = Path(nm.normalized_output_path(str(original), "hdr_hlg", tonemapped=False, sdr_stretch=True))
    nm.normalize(str(original), str(conversion), "hdr_hlg")
    return original, conversion


@pytest.mark.skipif(not HAS_FFMPEG or not _zscale_ffmpeg(), reason="ffmpeg with zscale not available")
def test_init_lazy_marked_conversion_proxy_comes_from_its_original(tmp_path):
    """Lazy import of an SDR clip and its marked HLG conversion: the
    conversion's proxy is the original's proxy (one encode, from the original,
    no grade), since provenance says its colour came from the original."""
    original, conversion = _make_marked_conversion(tmp_path)
    wrapper, log = _make_ffmpeg_spy(tmp_path, fail=False, real_ffmpeg=_zscale_ffmpeg())
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init(
        "--clips", str(original), str(conversion), "--prompt", "test", "--normalize", "lazy",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "MONTAJ_FFMPEG": str(wrapper)},
    )
    assert result.returncode == 0, result.stderr
    items = json.loads(_project_path_from_stdout(result.stdout).read_text())["sources"]
    staged_original = next(i["src"] for i in items if Path(i["src"]).name == "screen.mp4")
    assert _proxy_encodes(log) == [(os.path.realpath(staged_original), PLAIN_PROXY_VF)]
    assert items[0]["proxySrc"] == items[1]["proxySrc"]
    assert Path(items[0]["proxySrc"]).name.startswith("screen_proxy_")


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_eager_proxy_failure_does_not_block_import(tmp_path):
    """A proxy encode failure must never fail the import — proxies are an
    enhancement, never a blocker. The clip keeps no proxySrc; the rest of
    import (including normalize, through the SAME wrapper) proceeds
    normally."""
    wrapper = tmp_path / "fake_ffmpeg.sh"
    real_ffmpeg = subprocess.run(["which", "ffmpeg"], capture_output=True, text=True).stdout.strip()
    assert real_ffmpeg, "could not locate real ffmpeg"
    wrapper.write_text(
        "#!/bin/bash\n"
        'for a in "$@"; do\n'
        # libx264 is now BOTH the proxy AND the normalize master encoder, so
        # it can't distinguish the two calls any more. libopus stays unique
        # to the proxy encode (normalize's audio is always aac) — fail on
        # that instead.
        '  if [ "$a" = "libopus" ]; then\n'
        "    echo 'fake proxy encoder failure' >&2\n"
        "    exit 1\n"
        "  fi\n"
        "done\n"
        f'exec "{real_ffmpeg}" "$@"\n'
    )
    wrapper.chmod(0o755)

    # yuv422p forces a real transcode, so this also proves normalize's libx264
    # call succeeds through the SAME wrapper — only the proxy's libopus audio
    # call fails.
    src = tmp_path / "clip.mp4"
    subprocess.run([
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", "color=red:size=640x480:rate=30:duration=1",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv422p",
        "-g", "30", "-keyint_min", "30",
        "-c:a", "aac", "-ar", "48000",
        str(src),
    ], check=True, capture_output=True, timeout=60)

    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init(
        "--clips", str(src), "--prompt", "test",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "MONTAJ_FFMPEG": str(wrapper)},
    )
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    track_item = project["sources"][0]
    assert "proxySrc" not in track_item
    assert track_item["src"].endswith("_normalized_sdr_bt709.mp4")  # normalize still succeeded
    assert "proxy FAILED" in result.stderr


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_lazy_proxy_written_for_sdr_source(tmp_path):
    """Lazy mode: a full-source H.264 proxy is encoded from the ORIGINAL (lazy
    never conforms a master), and proxySrc lands on both sources and
    tracks[0] (same dict)."""
    sys.path.insert(0, str(REPO_ROOT))
    from lib.proxy import PROXY_FORMAT, PROXY_LOOK

    src = tmp_path / "clip.mp4"
    _make_clip(src, duration=1)
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init(
        "--clips", str(src), "--prompt", "test", "--normalize", "lazy",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws)},
    )
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    track_item = project["sources"][0]
    source_item = project["sources"][0]

    assert "_normalized_" not in track_item["src"]  # lazy: src stays the original
    assert "proxySrc" in track_item
    assert track_item["proxySrc"] == source_item["proxySrc"]

    proxy_path = Path(track_item["proxySrc"])
    assert proxy_path.name.endswith(f"_proxy_{PROXY_LOOK}_{PROXY_FORMAT}.mp4")
    assert proxy_path.exists() and proxy_path.stat().st_size > 0


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_lazy_proxy_command_is_plain_scale_for_sdr(tmp_path):
    """Lazy SDR source → tonemap=False, plain scale, no zscale chain."""
    wrapper, log = _make_ffmpeg_spy(tmp_path, fail=False)
    src = tmp_path / "clip.mp4"
    _make_clip(src, duration=1)
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init(
        "--clips", str(src), "--prompt", "test", "--normalize", "lazy",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "MONTAJ_FFMPEG": str(wrapper)},
    )
    assert result.returncode == 0, result.stderr
    vf = _last_ffmpeg_vf(log)
    # scale THEN format=yuv420p, and no zscale chain between them. The pix_fmt
    # conversion is not a tonemap: libx264 (unlike the libsvtav1 it replaced)
    # takes its profile from the input pix_fmt, so a 10-bit or 4:2:2 source
    # would otherwise yield High 10 / High 4:2:2 — profiles no browser decodes,
    # handed to a capability gate that declares them playable.
    # The lavfi source is untagged, so the proxy reads it as BT.709 (PV42 G6).
    assert vf == ("setparams=colorspace=bt709:color_trc=bt709:color_primaries=bt709,"
                  "scale='if(gt(iw,ih),-2,720)':'if(gt(iw,ih),720,-2)',format=yuv420p")
    assert "zscale" not in vf and "tonemap" not in vf
    assert "zscale" not in vf


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_lazy_proxy_command_uses_tonemap_for_hdr_source(tmp_path):
    """Lazy HLG-tagged source → tonemap=True: scale composed AHEAD of the
    zscale/LUT tonemap chain (scale-first ordering). Command-level assertion
    only (see _make_ffmpeg_spy) — the spy exits 1 immediately so this never
    depends on the box actually having zscale, and doubles as a second proof
    that a proxy failure never blocks import (lazy arm this time).

    SP6b T2 swapped the bare-tonemap chain for the Montaj Vivid LUT chain in
    the shared _build_tonemap_vf_to_sdr builder (lib/normalize.py) — this
    lazy proxy path inherits it automatically. Assertion updated to match
    (the "tonemap=hable" substring only appears in the degraded fallback arm
    now, not the real LUT arm this spy exercises)."""
    if not HAS_ZSCALE:
        skip_or_fail("ffmpeg with zscale not available (the tonemap chain needs it)")
    wrapper, log = _make_ffmpeg_spy(tmp_path, fail=True)
    src = tmp_path / "clip.mp4"
    _make_hlg_clip(src, duration=1)
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init(
        "--clips", str(src), "--prompt", "test", "--normalize", "lazy",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "MONTAJ_FFMPEG": str(wrapper)},
    )
    assert result.returncode == 0, result.stderr  # proxy failure is non-blocking
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert "proxySrc" not in project["sources"][0]  # the spy's exit 1 forced a failure
    assert "proxy FAILED" in result.stderr

    vf = _last_ffmpeg_vf(log)
    scale_idx = vf.index("scale=")
    zscale_idx = vf.index("zscale=")
    assert scale_idx < zscale_idx, f"scale must precede the zscale chain: {vf!r}"
    # decision-8a regression: format=rgb48le must land before lut3d.
    assert vf.index("format=rgb48le") < vf.index("lut3d=")
    assert "interp=tetrahedral" in vf


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_lazy_proxy_concurrent_children_freshness_short_circuits(tmp_path):
    """Two clip items that resolve (via --symlink-clips) to the SAME real
    source file — simulating concurrent children of one shared lazy source —
    must not both encode a proxy. _copy_into_workspace's collision-avoidance
    gives each clip its own local symlink name (shared.mp4, shared_clip2.mp4),
    but init.py resolves clip_path to its realpath before naming the proxy, so
    both worker threads compute the SAME proxy_out and race on it: the
    freshness check re-verified under _proxy_lock_for's per-path lock lets the
    loser skip straight to writing proxySrc once the winner's encode has
    landed."""
    wrapper, log = _make_ffmpeg_spy(tmp_path, fail=False)
    shared = tmp_path / "shared.mp4"
    _make_clip(shared, duration=1)
    ws = tmp_path / "ws"
    ws.mkdir()
    result = run_init(
        "--clips", str(shared), str(shared),
        "--symlink-clips", "--normalize", "lazy", "--prompt", "test",
        env_override={"MONTAJ_WORKSPACE_DIR": str(ws), "MONTAJ_FFMPEG": str(wrapper)},
    )
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    track = project["sources"]
    assert len(track) == 2
    assert track[0]["src"] != track[1]["src"]  # distinct local symlinks...
    assert "proxySrc" in track[0] and "proxySrc" in track[1]
    assert track[0]["proxySrc"] == track[1]["proxySrc"]  # ...but ONE shared proxy
    assert Path(track[0]["proxySrc"]).exists()

    # Exactly ONE real encode happened — the freshness short-circuit caught
    # the loser of the race before it called make_proxy a second time.
    # (lazy mode never calls normalize, so every "-c:v libx264" block in the
    # log is unambiguously a proxy encode.)
    encode_blocks = [b for b in log.read_text().split("---\n") if "libx264" in b]
    assert len(encode_blocks) == 1, (
        f"expected exactly 1 proxy encode for the shared source, got {len(encode_blocks)} "
        f"— freshness short-circuit did not dedupe concurrent children"
    )


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
@pytest.mark.parametrize("mode", ["eager", "lazy"])
def test_two_clips_of_one_name_keep_their_own_footage(tmp_path, mode):
    """harbour.mp4 and harbour.mov. Converted files and previews are named after a clip's stem alone
    (lib.converted.stem_is_taken), and the second clip used to get the first one's."""
    clips = [tmp_path / "harbour.mp4", tmp_path / "harbour.mov"]
    for clip, length in zip(clips, (1, 2)):
        _make_clip(clip, duration=length, pix_fmt="yuv422p")        # which eager converts
    result = run_init("--clips", *map(str, clips), "--normalize", mode, "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path / "ws")})
    assert result.returncode == 0, result.stderr
    sources = json.loads(_project_path_from_stdout(result.stdout).read_text())["sources"]
    for field in ("src", "proxySrc"):
        assert [round(get_duration(s[field])) for s in sources] == [1, 2], field


# ---------------------------------------------------------------------------
# Staged-upload cleanup: init deletes sources it consumed from _uploads/
# ---------------------------------------------------------------------------

def test_init_removes_consumed_uploads(tmp_path):
    """Clips/assets staged in the workspace-level _uploads/ junk drawer are
    deleted after a successful init; unconsumed neighbours are left alone."""
    uploads = tmp_path / "_uploads"
    uploads.mkdir()
    clip = uploads / "clip.mp4"
    clip.write_bytes(b"fake")
    asset = uploads / "logo.png"
    asset.write_bytes(b"fakepng")
    bystander = uploads / "unrelated.mp4"
    bystander.write_bytes(b"fake")

    result = run_init("--clips", str(clip), "--assets", str(asset),
                      "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())

    # Copies live in the project dir and are what the project references.
    assert Path(project["sources"][0]["src"]).is_file()
    assert Path(project["assets"][0]["src"]).is_file()
    # Consumed staged sources are gone; the bystander survives.
    assert not clip.exists()
    assert not asset.exists()
    assert bystander.exists()


def test_init_keeps_sources_outside_uploads(tmp_path):
    """Sources that don't live in _uploads/ (user-owned originals) are never
    deleted."""
    src_dir = tmp_path / "my_footage"
    src_dir.mkdir()
    clip = src_dir / "clip.mp4"
    clip.write_bytes(b"fake")

    result = run_init("--clips", str(clip), "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    assert clip.exists()


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_symlink_clips_keeps_staged_upload(tmp_path):
    """With --symlink-clips the project points at the staged file via symlink,
    so the staged source must NOT be deleted."""
    uploads = tmp_path / "_uploads"
    uploads.mkdir()
    clip = uploads / "clip.mp4"
    _make_clip(clip, duration=1)

    result = run_init("--clips", str(clip), "--symlink-clips", "--normalize", "lazy",
                      "--prompt", "test",
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 0, result.stderr
    project = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert clip.exists()
    # The project's clip src resolves back to the staged file.
    assert Path(project["sources"][0]["src"]).resolve() == clip.resolve()


# ---------------------------------------------------------------------------
@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_a_clip_that_is_also_the_voiceover_does_not_make_the_project_hdr(tmp_path):
    """§378: an HDR file passed as a clip AND as the voiceover is the voice. Its colour must not
    decide the project's; the picture clip (SDR) does."""
    talk = tmp_path / "talk_hlg.mp4"; _make_hlg_clip(talk)
    pic = tmp_path / "pic_sdr.mp4"; _make_clip(pic, duration=3)
    result = run_init("--workflow", "broll", "--clips", str(talk), str(pic), "--prompt", "test",
                      "--voiceover-asset", str(talk),
                      env_override=_user_workflow_env(tmp_path, "broll", "broll"))
    assert result.returncode == 0, result.stderr
    settings = json.loads(_project_path_from_stdout(result.stdout).read_text())["settings"]
    assert settings["colorSpace"] == "sdr_bt709"
    assert settings["colorSpaceSource"] == "auto"


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_the_voiceover_file_is_not_counted_even_when_it_is_the_only_clip(tmp_path):
    talk = tmp_path / "talk_hlg.mp4"; _make_hlg_clip(talk)
    result = run_init("--workflow", "broll", "--clips", str(talk), "--prompt", "test",
                      "--voiceover-asset", str(talk),
                      env_override=_user_workflow_env(tmp_path, "broll", "broll"))
    assert result.returncode == 0, result.stderr
    assert json.loads(_project_path_from_stdout(result.stdout).read_text())["settings"]["colorSpace"] == "sdr_bt709"


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_marks_whether_the_colour_space_was_picked_or_chosen(tmp_path):
    a = tmp_path / "hlg.mp4"; _make_hlg_clip(a)
    ws = tmp_path / "ws"; ws.mkdir()
    auto = run_init("--clips", str(a), "--prompt", "test", env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert auto.returncode == 0, auto.stderr
    assert json.loads(_project_path_from_stdout(auto.stdout).read_text())["settings"]["colorSpaceSource"] == "auto"
    ws2 = tmp_path / "ws2"; ws2.mkdir()
    chosen = run_init("--clips", str(a), "--color-space", "hdr_hlg", "--prompt", "test", env_override={"MONTAJ_WORKSPACE_DIR": str(ws2)})
    assert chosen.returncode == 0, chosen.stderr
    settings = json.loads(_project_path_from_stdout(chosen.stdout).read_text())["settings"]
    assert (settings["colorSpace"], settings["colorSpaceSource"]) == ("hdr_hlg", "explicit")


# --voiceover-asset intake (broll projects)
# ---------------------------------------------------------------------------

def test_init_copies_voiceover_into_workspace(tmp_path):
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    vo = tmp_path / "narration.wav"
    vo.write_bytes(b"RIFF....WAVEfake")
    result = run_init("--workflow", "broll", "--clips", str(clip), "--prompt", "test",
                      "--voiceover-asset", str(vo),
                      env_override=_user_workflow_env(tmp_path, "broll", "broll"))
    assert result.returncode == 0, result.stderr

    project_json = _project_path_from_stdout(result.stdout)
    data = json.loads(project_json.read_text())
    assert data["projectType"] == "broll"

    copied = Path(data["voiceover"]["src"])
    assert copied.exists()
    assert copied.parent == project_json.parent, "voiceover must land in the project workspace"
    assert copied.read_bytes() == vo.read_bytes()
    assert str(copied) != str(vo), "the original must not be referenced in place"


def test_init_voiceover_accepts_a_video_file(tmp_path):
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    vo = tmp_path / "talking.mp4"
    vo.write_bytes(b"\x00\x00\x00\x18ftypmp42fake")
    result = run_init("--workflow", "broll", "--clips", str(clip), "--prompt", "test",
                      "--voiceover-asset", str(vo),
                      env_override=_user_workflow_env(tmp_path, "broll", "broll"))
    assert result.returncode == 0, result.stderr
    data = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert Path(data["voiceover"]["src"]).suffix == ".mp4"


def test_init_broll_without_voiceover_is_a_project_with_no_voiceover(tmp_path):
    # A voiceover is optional: footage with music, or silent footage with
    # text on screen, is a B-roll edit too. No voiceover means no key.
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init("--workflow", "broll", "--clips", str(clip), "--prompt", "test",
                      env_override=_user_workflow_env(tmp_path, "broll", "broll"))
    assert result.returncode == 0, result.stderr
    data = json.loads(_project_path_from_stdout(result.stdout).read_text())
    assert data["projectType"] == "broll"
    assert "voiceover" not in data


def test_init_voiceover_missing_file_fails(tmp_path):
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    result = run_init("--workflow", "broll", "--clips", str(clip), "--prompt", "test",
                      "--voiceover-asset", "/nonexistent/vo.wav",
                      env_override=_user_workflow_env(tmp_path, "broll", "broll"))
    assert result.returncode == 1
    assert json.loads(result.stderr.strip().splitlines()[-1])["error"] == "file_not_found"


def test_voiceover_asset_rejected_for_non_broll_workflow(tmp_path):
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"fake")
    vo = tmp_path / "narration.wav"
    vo.write_bytes(b"RIFF....WAVEfake")
    result = run_init("--workflow", "overlays", "--clips", str(clip), "--prompt", "test",
                      "--voiceover-asset", str(vo),
                      env_override={"MONTAJ_WORKSPACE_DIR": str(tmp_path)})
    assert result.returncode == 1
    assert json.loads(result.stderr.strip().splitlines()[-1])["error"] == "invalid_argument"


def test_init_accepts_multiple_voiceover_takes(tmp_path):
    """Several takes concatenate into one narration file; src points at it."""
    clip = _make_tone_mov(tmp_path / "clip.mov", 1.0)
    takes = [_make_tone_mov(tmp_path / f"t{i}.mov", 1.0) for i in range(3)]
    result = run_init(
        "--workflow", "broll", "--prompt", "p", "--clips", clip,
        "--voiceover-asset", *takes,
        env_override=_user_workflow_env(tmp_path, "broll", "broll", ws=tmp_path / "ws"),
    )
    assert result.returncode == 0, result.stderr
    proj = json.loads(_project_path_from_stdout(result.stdout).read_text())
    vo = proj["voiceover"]
    assert vo["src"].endswith(".wav")
    assert os.path.isfile(vo["src"])
    assert _audio_duration(vo["src"]) == pytest.approx(3.0, abs=0.20)
    assert len(vo["takes"]) == 3
    assert all(os.path.isfile(t) for t in vo["takes"])


def test_init_single_take_is_unchanged(tmp_path):
    """One take is copied verbatim — no concat, no re-encode, suffix preserved."""
    clip = _make_tone_mov(tmp_path / "clip.mov", 1.0)
    take = _make_tone_mov(tmp_path / "only.mov", 1.0)
    result = run_init(
        "--workflow", "broll", "--prompt", "p", "--clips", clip,
        "--voiceover-asset", take,
        env_override=_user_workflow_env(tmp_path, "broll", "broll", ws=tmp_path / "ws"),
    )
    assert result.returncode == 0, result.stderr
    vo = json.loads(_project_path_from_stdout(result.stdout).read_text())["voiceover"]
    assert vo["src"].endswith(".mov")
    assert os.path.getsize(vo["src"]) == os.path.getsize(take)
    assert "takes" not in vo


def test_init_voiceover_takes_preserve_order(tmp_path):
    """Concat order follows argument order, not sort order."""
    clip = _make_tone_mov(tmp_path / "clip.mov", 1.0)
    b = _make_tone_mov(tmp_path / "b.mov", 1.0)
    a = _make_tone_mov(tmp_path / "a.mov", 1.0)
    result = run_init(
        "--workflow", "broll", "--prompt", "p", "--clips", clip,
        "--voiceover-asset", b, a,
        env_override=_user_workflow_env(tmp_path, "broll", "broll", ws=tmp_path / "ws"),
    )
    assert result.returncode == 0, result.stderr
    takes = json.loads(_project_path_from_stdout(result.stdout).read_text())["voiceover"]["takes"]
    # _copy_into_workspace keeps the basename unless it collides, so b.mov/a.mov
    # survive as-is — assert on the full basename, not a split fragment.
    assert [os.path.basename(t) for t in takes] == ["b.mov", "a.mov"]


def test_init_rejects_missing_file_among_takes(tmp_path):
    clip = _make_tone_mov(tmp_path / "clip.mov", 1.0)
    good = _make_tone_mov(tmp_path / "a.mov", 1.0)
    result = run_init(
        "--workflow", "broll", "--prompt", "p", "--clips", clip,
        "--voiceover-asset", good, str(tmp_path / "nope.mov"),
        env_override=_user_workflow_env(tmp_path, "broll", "broll", ws=tmp_path / "ws"),
    )
    assert result.returncode == 1
    # fail() writes the structured error to stderr, not stdout — matching the
    # four pre-existing voiceover error tests above.
    assert json.loads(result.stderr.strip().splitlines()[-1])["error"] == "file_not_found"


# ---------------------------------------------------------------------------
# _probe_duration hardening: retry-once-on-timeout, never raises, never
# {"error": ...}s.
# ---------------------------------------------------------------------------

def test_probe_duration_retries_after_timeout(monkeypatch):
    """A TimeoutExpired on the first (60s) attempt gets exactly one retry, at a
    longer (180s) timeout, and the value from that successful second attempt
    is returned."""
    sys.path.insert(0, str(REPO_ROOT))
    import project.init as init_mod

    calls = []

    def fake_run(cmd, capture_output, text, timeout):
        calls.append(timeout)
        if len(calls) == 1:
            raise subprocess.TimeoutExpired(cmd, timeout)
        return subprocess.CompletedProcess(cmd, 0, stdout="12.5\n", stderr="")

    monkeypatch.setattr(init_mod.subprocess, "run", fake_run)
    assert init_mod._probe_duration("/fake/path.mp4") == 12.5
    assert calls == [60, 180]


def test_probe_duration_returns_none_when_every_attempt_times_out(monkeypatch, capsys):
    """Both the initial attempt and the retry timing out returns None, never
    raises, and never writes anything resembling {"error": ...} to stderr —
    the module docstring's contract that serve parses stderr for that shape
    only on a non-zero init exit, and a duration miss must not trip it."""
    sys.path.insert(0, str(REPO_ROOT))
    import project.init as init_mod

    calls = []

    def fake_run(cmd, capture_output, text, timeout):
        calls.append(timeout)
        raise subprocess.TimeoutExpired(cmd, timeout)

    monkeypatch.setattr(init_mod.subprocess, "run", fake_run)
    assert init_mod._probe_duration("/fake/path.mp4") is None
    assert calls == [60, 180]
    captured = capsys.readouterr()
    assert '"error"' not in captured.err
    assert '"error"' not in captured.out


def test_probe_duration_does_not_retry_on_deterministic_failure(monkeypatch):
    """A clean non-zero exit (corrupt file, not a video, ...) is a
    deterministic failure, not a transient one — no retry, single attempt,
    result is None."""
    sys.path.insert(0, str(REPO_ROOT))
    import project.init as init_mod

    calls = []

    def fake_run(cmd, capture_output, text, timeout):
        calls.append(timeout)
        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="not a video")

    monkeypatch.setattr(init_mod.subprocess, "run", fake_run)
    assert init_mod._probe_duration("/fake/path.mp4") is None
    assert calls == [60]


# ---------------------------------------------------------------------------
# settings.resolutionSource marks where the canvas came from, so serve can
# adopt the first footage added to a project created without any.
# ---------------------------------------------------------------------------

def _init_settings(tmp_path, *args):
    ws = tmp_path / "ws"; ws.mkdir(exist_ok=True)
    result = run_init(*args, "--prompt", "test", env_override={"MONTAJ_WORKSPACE_DIR": str(ws)})
    assert result.returncode == 0, result.stderr
    return json.loads(_project_path_from_stdout(result.stdout).read_text())["settings"]


def test_init_without_clips_marks_resolution_source_default(tmp_path):
    settings = _init_settings(tmp_path)
    assert settings["resolution"] == [1920, 1080]
    assert settings["resolutionSource"] == "default"


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_with_clips_marks_resolution_source_footage(tmp_path):
    a = tmp_path / "a.mp4"; _make_clip(a, width=1280, height=720)
    settings = _init_settings(tmp_path, "--clips", str(a))
    assert settings["resolution"] == [1280, 720]
    assert settings["resolutionSource"] == "footage"


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_with_resolution_flag_marks_resolution_source_explicit(tmp_path):
    a = tmp_path / "a.mp4"; _make_clip(a, width=640, height=480)
    settings = _init_settings(tmp_path, "--clips", str(a), "--resolution", "1280x720")
    assert settings["resolutionSource"] == "explicit"
    # --resolution with no clips is explicit too.
    settings = _init_settings(tmp_path, "--resolution", "1280x720")
    assert settings["resolutionSource"] == "explicit"


def test_init_carousel_has_no_resolution_source(tmp_path):
    settings = _init_settings(tmp_path, "--workflow", "carousel", "--carousel-aspect", "square")
    assert "resolutionSource" not in settings


def test_init_without_clips_marks_fps_source_default(tmp_path):
    settings = _init_settings(tmp_path)
    assert settings["fps"] == 60 and settings["fpsSource"] == "default"


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")
def test_init_with_clips_marks_fps_source_footage(tmp_path):
    a = tmp_path / "a.mp4"; _make_clip(a, width=640, height=360, fps=24)
    settings = _init_settings(tmp_path, "--clips", str(a))
    assert settings["fps"] == 24 and settings["fpsSource"] == "footage"


def test_init_fps_is_the_real_rate_of_an_iphone_like_clip_and_the_canvas_its_display_size(tmp_path):
    """An iPhone clip reports r_frame_rate 120/1 at 29.7 fps: the project takes the real rate, and the rotated
    (display) size."""
    from tests.test_normalize import make_iphone_like_vfr_clip
    clip = make_iphone_like_vfr_clip(tmp_path / "iphone.mp4")
    settings = _init_settings(tmp_path, "--clips", clip)
    assert settings["fps"] == 30 and settings["fpsSource"] == "footage"
    assert settings["resolution"] == [180, 320] and settings["resolutionSource"] == "footage"


def test_init_carousel_has_no_fps_source(tmp_path):
    assert "fpsSource" not in _init_settings(tmp_path, "--workflow", "carousel", "--carousel-aspect", "square")


# settings.aspectSource: whether the aspect was chosen, so serve turns only a default one
# to the footage's orientation.

def test_init_without_an_aspect_marks_aspect_source_default(tmp_path):
    settings = _init_settings(tmp_path)
    assert settings["resolution"] == [1920, 1080] and settings["aspectSource"] == "default"


def test_init_with_aspect_ratio_marks_aspect_source_explicit(tmp_path):
    settings = _init_settings(tmp_path, "--aspect-ratio", "9:16")
    assert settings["resolution"] == [1080, 1920]
    assert settings["aspectSource"] == "explicit" and settings["resolutionSource"] == "default"


def test_init_with_resolution_marks_aspect_source_explicit(tmp_path):
    settings = _init_settings(tmp_path, "--resolution", "1080x1920")
    assert settings["aspectSource"] == "explicit" and settings["resolutionSource"] == "explicit"


def test_init_carousel_has_no_aspect_source(tmp_path):
    assert "aspectSource" not in _init_settings(tmp_path, "--workflow", "carousel", "--carousel-aspect", "square")
