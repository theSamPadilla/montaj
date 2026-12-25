"""Unit tests for lib/common.py — no external dependencies required."""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent / "lib"))
import common


# ── fail() ───────────────────────────────────────────────────────────────────

def test_fail_exits_nonzero():
    with pytest.raises(SystemExit) as exc:
        common.fail("test_error", "something went wrong")
    assert exc.value.code == 1


def test_fail_writes_json_to_stderr(capsys):
    with pytest.raises(SystemExit):
        common.fail("test_code", "test message")
    captured = capsys.readouterr()
    err = json.loads(captured.err)
    assert err["error"] == "test_code"
    assert err["message"] == "test message"


# ── require_file() ────────────────────────────────────────────────────────────

def test_require_file_passes_for_existing(tmp_path):
    f = tmp_path / "file.txt"
    f.write_text("hello")
    common.require_file(str(f))  # should not raise


def test_require_file_fails_for_missing():
    with pytest.raises(SystemExit):
        common.require_file("/nonexistent/path/file.mp4")


# ── require_cmd() ─────────────────────────────────────────────────────────────

def test_require_cmd_passes_for_python():
    common.require_cmd("python3")  # always available in test env


def test_require_cmd_fails_for_unknown():
    with pytest.raises(SystemExit):
        common.require_cmd("__montaj_nonexistent_cmd__")


# ── check_output() ────────────────────────────────────────────────────────────

def test_check_output_passes_for_nonempty(tmp_path):
    f = tmp_path / "out.mp4"
    f.write_bytes(b"data")
    common.check_output(str(f))


def test_check_output_fails_for_missing():
    with pytest.raises(SystemExit):
        common.check_output("/nonexistent/output.mp4")


def test_check_output_fails_for_empty(tmp_path):
    f = tmp_path / "empty.mp4"
    f.touch()
    with pytest.raises(SystemExit):
        common.check_output(str(f))


# ── run() ─────────────────────────────────────────────────────────────────────

def test_run_captures_stdout():
    r = common.run(["echo", "hello"])
    assert r.stdout.strip() == "hello"
    assert r.returncode == 0


def test_run_raises_on_failure():
    with pytest.raises(SystemExit):
        common.run(["false"])  # exits 1


def test_run_no_raise_when_check_false():
    r = common.run(["false"], check=False)
    assert r.returncode != 0


# ── ffprobe helpers ───────────────────────────────────────────────────────────

@pytest.mark.skipif(not __import__("shutil").which("ffprobe"), reason="ffprobe not available")
def test_get_duration(tmp_path):
    import subprocess
    video = tmp_path / "t.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x64:r=30",
         "-f", "lavfi", "-i", "anullsrc", "-t", "2",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(video)],
        check=True, capture_output=True,
    )
    dur = common.get_duration(str(video))
    assert 1.9 <= dur <= 2.1


# ── find_whisper_bin() ────────────────────────────────────────────────────────

def test_find_whisper_bin_prefers_montaj_managed(tmp_path, monkeypatch):
    """find_whisper_bin picks up Montaj-managed binary over system PATH."""
    import models as _models
    monkeypatch.setattr(_models, "MONTAJ_MODELS_DIR", str(tmp_path))
    bin_path = tmp_path / "whisper" / "whisper-cli"
    bin_path.parent.mkdir(parents=True)
    bin_path.write_text("#!/bin/sh\necho fake")
    bin_path.chmod(0o755)
    result = common.find_whisper_bin()
    assert result == str(bin_path)

def test_find_whisper_bin_falls_back_to_path(tmp_path, monkeypatch):
    """find_whisper_bin falls back to system PATH when no managed binary exists."""
    import models as _models
    monkeypatch.setattr(_models, "MONTAJ_MODELS_DIR", str(tmp_path))
    # No managed binary — should fall through to system PATH
    # If whisper-cpp or whisper-cli exists on PATH, it finds it. If not, it calls fail().
    # We mock shutil.which to return a fake path.
    monkeypatch.setattr(common.shutil, "which", lambda name: f"/usr/bin/{name}" if name == "whisper-cli" else None)
    result = common.find_whisper_bin()
    assert result == "/usr/bin/whisper-cli"


def test_find_whisper_bin_managed_looks_for_exe_on_windows(tmp_path, monkeypatch):
    """Windows seam: the managed-path check must look for whisper-cli.exe via
    common._exe (the _EXE_SUFFIX seam), never sys.platform."""
    import models as _models
    monkeypatch.setattr(common, "_EXE_SUFFIX", ".exe")
    monkeypatch.setattr(_models, "MONTAJ_MODELS_DIR", str(tmp_path))
    wdir = tmp_path / "whisper"
    wdir.mkdir()
    exe = wdir / "whisper-cli.exe"
    exe.write_text("MZ")
    result = common.find_whisper_bin()
    assert result == str(exe)


# ── resolve_whisper_model() ──────────────────────────────────────────────────

@pytest.fixture
def fake_models(tmp_path, monkeypatch):
    """Point the model registry at a tmp dir; create the given whisper weights.

    Also redirects the legacy whisper.cpp dir to a nonexistent path so resolution
    is deterministic regardless of what's installed on the host."""
    import models
    monkeypatch.setattr(models, "MONTAJ_MODELS_DIR", str(tmp_path))
    monkeypatch.setattr(common, "LEGACY_WHISPER_DIR", str(tmp_path / "no-legacy"))
    wdir = tmp_path / "whisper"
    wdir.mkdir()
    def _install(*names):
        for n in names:
            (wdir / f"ggml-{n}.bin").write_bytes(b"x")
    return _install


def test_resolve_english_passthrough(fake_models):
    fake_models("base.en", "base")
    assert common.resolve_whisper_model("base.en", "en") == "base.en"
    assert common.resolve_whisper_model("base.en", "english") == "base.en"
    assert common.resolve_whisper_model("base.en", "") == "base.en"


def test_resolve_swaps_en_to_multilingual_sibling(fake_models):
    fake_models("base.en", "base")
    assert common.resolve_whisper_model("base.en", "es") == "base"
    # 'auto' is treated as non-English so a multilingual model can detect the language
    assert common.resolve_whisper_model("base.en", "auto") == "base"


def test_resolve_multilingual_passthrough(fake_models):
    fake_models("base", "large")
    assert common.resolve_whisper_model("base", "es") == "base"
    assert common.resolve_whisper_model("large", "es") == "large"


def test_resolve_falls_back_when_sibling_missing(fake_models):
    # medium (multilingual) not installed → fall back to an installed multilingual weight
    fake_models("medium.en", "large")
    assert common.resolve_whisper_model("medium.en", "es") == "large"


def test_resolve_fails_clearly_when_no_multilingual_installed(fake_models, capsys):
    # Only the English-only weight is present; a non-English request must fail with
    # an actionable message instead of returning a missing model name.
    fake_models("base.en")
    with pytest.raises(SystemExit) as exc:
        common.resolve_whisper_model("base.en", "es")
    assert exc.value.code == 1
    err = json.loads(capsys.readouterr().err)
    assert err["error"] == "missing_multilingual_model"
    assert "montaj models download base" in err["message"]


def test_resolve_finds_weight_in_legacy_dir(tmp_path, monkeypatch):
    # A multilingual weight present only in the legacy whisper.cpp dir still counts.
    import models
    monkeypatch.setattr(models, "MONTAJ_MODELS_DIR", str(tmp_path / "managed"))
    (tmp_path / "managed" / "whisper").mkdir(parents=True)
    legacy = tmp_path / "legacy"
    legacy.mkdir()
    (legacy / "ggml-base.bin").write_bytes(b"x")
    monkeypatch.setattr(common, "LEGACY_WHISPER_DIR", str(legacy))
    assert common.resolve_whisper_model("base.en", "es") == "base"


# ── DEFAULT_WHISPER_MODEL (large-v3-turbo-q5_0) fallback ─────────────────────

TURBO = "large-v3-turbo-q5_0"


def test_default_whisper_model_is_turbo():
    from common import DEFAULT_WHISPER_MODEL
    assert DEFAULT_WHISPER_MODEL == TURBO


def test_missing_model_falls_back_to_installed_turbo(fake_models):
    fake_models(TURBO)
    assert common.resolve_whisper_model("base.en", "en") == TURBO
    assert common.resolve_whisper_model("base", "es") == TURBO
    assert common.resolve_whisper_model("base.en", "auto") == TURBO
    assert common.resolve_whisper_model("small.en", "en") == TURBO


def test_installed_model_is_used_as_requested(fake_models):
    fake_models("base.en", TURBO)
    assert common.resolve_whisper_model("base.en", "en") == "base.en"


def test_non_english_prefers_turbo_over_same_size_sibling(fake_models):
    fake_models("base.en", "base", TURBO)
    assert common.resolve_whisper_model("base.en", "es") == TURBO


def test_missing_model_without_turbo_keeps_old_behaviour(fake_models, capsys):
    fake_models("base.en")
    assert common.resolve_whisper_model("base.en", "en") == "base.en"
    with pytest.raises(SystemExit):
        common.resolve_whisper_model("base.en", "es")
    err = json.loads(capsys.readouterr().err)
    assert err["error"] == "missing_multilingual_model"


def test_default_turbo_falls_back_to_base_en_for_older_cli_installs(fake_models):
    fake_models("base.en")
    assert common.resolve_whisper_model(TURBO, "en") == "base.en"


def test_default_turbo_falls_back_to_base_for_non_english(fake_models):
    fake_models("base.en", "base")
    assert common.resolve_whisper_model(TURBO, "es") == "base"


def test_default_turbo_non_english_with_only_en_weights_says_what_to_install(fake_models, capsys):
    fake_models("base.en")
    with pytest.raises(SystemExit):
        common.resolve_whisper_model(TURBO, "auto")
    err = json.loads(capsys.readouterr().err)
    assert err["error"] == "missing_multilingual_model"
    assert TURBO in err["message"]


def test_nothing_installed_returns_requested_model(fake_models):
    # No weights at all: resolution leaves the name alone so transcribe_words'
    # require_file names the missing file.
    assert common.resolve_whisper_model(TURBO, "en") == TURBO


# ── ffmpeg/ffprobe resolver ──────────────────────────────────────────────────

class TestFfmpegResolver:
    def test_env_override_wins(self, monkeypatch, tmp_path):
        fake = tmp_path / "myffmpeg"
        fake.write_text("#!/bin/sh\n")
        fake.chmod(0o755)
        monkeypatch.setenv("MONTAJ_FFMPEG", str(fake))
        # Even with a managed AND a bundled binary present, env must win.
        managed_dir = tmp_path / "managed"
        managed_dir.mkdir()
        managed = managed_dir / "ffmpeg"
        managed.write_text("#!/bin/sh\n")
        managed.chmod(0o755)
        monkeypatch.setattr(common, "_managed_ffmpeg_dir", lambda: str(managed_dir))
        bundled_dir = tmp_path / "bundled"
        bundled_dir.mkdir()
        bundled = bundled_dir / "ffmpeg"
        bundled.write_text("#!/bin/sh\n")
        bundled.chmod(0o755)
        monkeypatch.setattr(common, "_bundled_av_dir", lambda: str(bundled_dir))
        assert common.ffmpeg_bin() == str(fake)

    def test_managed_binary_preferred_over_bundled(self, monkeypatch, tmp_path):
        monkeypatch.delenv("MONTAJ_FFMPEG", raising=False)
        managed_dir = tmp_path / "managed"
        managed_dir.mkdir()
        managed = managed_dir / "ffmpeg"
        managed.write_text("#!/bin/sh\n")
        managed.chmod(0o755)
        monkeypatch.setattr(common, "_managed_ffmpeg_dir", lambda: str(managed_dir))
        bundled_dir = tmp_path / "bundled"
        bundled_dir.mkdir()
        bundled = bundled_dir / "ffmpeg"
        bundled.write_text("#!/bin/sh\n")
        bundled.chmod(0o755)
        monkeypatch.setattr(common, "_bundled_av_dir", lambda: str(bundled_dir))
        assert common.ffmpeg_bin() == str(managed)

    def test_bundled_used_when_managed_absent(self, monkeypatch, tmp_path):
        monkeypatch.delenv("MONTAJ_FFMPEG", raising=False)
        monkeypatch.setattr(common, "_managed_ffmpeg_dir", lambda: str(tmp_path / "absent"))
        bundled_dir = tmp_path / "bundled"
        bundled_dir.mkdir()
        bundled = bundled_dir / "ffmpeg"
        bundled.write_text("#!/bin/sh\n")
        bundled.chmod(0o755)
        monkeypatch.setattr(common, "_bundled_av_dir", lambda: str(bundled_dir))
        assert common.ffmpeg_bin() == str(bundled)

    def test_falls_back_to_path_name(self, monkeypatch, tmp_path):
        monkeypatch.delenv("MONTAJ_FFMPEG", raising=False)
        monkeypatch.setattr(common, "_managed_ffmpeg_dir", lambda: str(tmp_path / "absent"))
        monkeypatch.setattr(common, "_bundled_av_dir", lambda: str(tmp_path / "no-bundle"))
        assert common.ffmpeg_bin() == "ffmpeg"

    def test_ffprobe_mirrors(self, monkeypatch, tmp_path):
        monkeypatch.delenv("MONTAJ_FFPROBE", raising=False)
        monkeypatch.setattr(common, "_managed_ffmpeg_dir", lambda: str(tmp_path / "absent"))
        monkeypatch.setattr(common, "_bundled_av_dir", lambda: str(tmp_path / "no-bundle"))
        assert common.ffprobe_bin() == "ffprobe"

    def test_ffprobe_mirrors_bundled_tier(self, monkeypatch, tmp_path):
        monkeypatch.delenv("MONTAJ_FFPROBE", raising=False)
        monkeypatch.setattr(common, "_managed_ffmpeg_dir", lambda: str(tmp_path / "absent"))
        bundled_dir = tmp_path / "bundled"
        bundled_dir.mkdir()
        bundled = bundled_dir / "ffprobe"
        bundled.write_text("#!/bin/sh\n")
        bundled.chmod(0o755)
        monkeypatch.setattr(common, "_bundled_av_dir", lambda: str(bundled_dir))
        assert common.ffprobe_bin() == str(bundled)

    # Windows: proven through common's _EXE_SUFFIX seam, never sys.platform.
    def test_windows_managed_looks_for_exe(self, monkeypatch, tmp_path):
        monkeypatch.setattr(common, "_EXE_SUFFIX", ".exe")
        monkeypatch.delenv("MONTAJ_FFMPEG", raising=False)
        managed_dir = tmp_path / "managed"
        managed_dir.mkdir()
        # A suffix-less decoy must NOT be picked on Windows.
        (managed_dir / "ffmpeg").write_text("#!/bin/sh\n")
        (managed_dir / "ffmpeg").chmod(0o755)
        exe = managed_dir / "ffmpeg.exe"
        exe.write_text("MZ")
        exe.chmod(0o755)
        monkeypatch.setattr(common, "_managed_ffmpeg_dir", lambda: str(managed_dir))
        monkeypatch.setattr(common, "_bundled_av_dir", lambda: str(tmp_path / "no-bundle"))
        assert common.ffmpeg_bin() == str(exe)

    def test_windows_bundled_looks_for_exe(self, monkeypatch, tmp_path):
        monkeypatch.setattr(common, "_EXE_SUFFIX", ".exe")
        monkeypatch.delenv("MONTAJ_FFPROBE", raising=False)
        monkeypatch.setattr(common, "_managed_ffmpeg_dir", lambda: str(tmp_path / "absent"))
        bundled_dir = tmp_path / "bundled"
        bundled_dir.mkdir()
        exe = bundled_dir / "ffprobe.exe"
        exe.write_text("MZ")
        exe.chmod(0o755)
        monkeypatch.setattr(common, "_bundled_av_dir", lambda: str(bundled_dir))
        assert common.ffprobe_bin() == str(exe)

    def test_windows_ignores_suffixless_managed(self, monkeypatch, tmp_path):
        monkeypatch.setattr(common, "_EXE_SUFFIX", ".exe")
        monkeypatch.delenv("MONTAJ_FFMPEG", raising=False)
        managed_dir = tmp_path / "managed"
        managed_dir.mkdir()
        (managed_dir / "ffmpeg").write_text("#!/bin/sh\n")
        (managed_dir / "ffmpeg").chmod(0o755)
        monkeypatch.setattr(common, "_managed_ffmpeg_dir", lambda: str(managed_dir))
        monkeypatch.setattr(common, "_bundled_av_dir", lambda: str(tmp_path / "no-bundle"))
        assert common.ffmpeg_bin() == "ffmpeg"

    def test_exe_is_identity_off_windows(self, monkeypatch):
        monkeypatch.setattr(common, "_EXE_SUFFIX", "")
        assert common._exe("ffmpeg") == "ffmpeg"
        monkeypatch.setattr(common, "_EXE_SUFFIX", ".exe")
        assert common._exe("whisper-cli") == "whisper-cli.exe"


# ── node_child_env() ──────────────────────────────────────────────────────────
# Environment for the node-based render children (render.js, sample-frame.js,
# sample-overlay.js, render-carousel.js), which fall back to bare `python3` on
# PATH when MONTAJ_PYTHON is unset. Only cli/commands/mcp.py set it before this
# change; serve's render spawns never did, so every render on a stock Windows
# install failed with `spawn python3 ENOENT` (no python3.exe on PATH there).

class TestNodeChildEnv:
    def test_sets_ffmpeg_ffprobe_and_python(self, monkeypatch):
        monkeypatch.setattr(common, "ffmpeg_bin", lambda: "/resolved/ffmpeg")
        monkeypatch.setattr(common, "ffprobe_bin", lambda: "/resolved/ffprobe")
        env = common.node_child_env()
        assert env["MONTAJ_FFMPEG"] == "/resolved/ffmpeg"
        assert env["MONTAJ_FFPROBE"] == "/resolved/ffprobe"
        assert env["MONTAJ_PYTHON"] == sys.executable

    def test_returns_a_copy_and_never_mutates_os_environ(self, monkeypatch):
        monkeypatch.delenv("MONTAJ_FFMPEG", raising=False)
        monkeypatch.delenv("MONTAJ_FFPROBE", raising=False)
        monkeypatch.delenv("MONTAJ_PYTHON", raising=False)

        env = common.node_child_env()

        assert env is not os.environ
        assert "MONTAJ_FFMPEG" not in os.environ
        assert "MONTAJ_FFPROBE" not in os.environ
        assert "MONTAJ_PYTHON" not in os.environ

    def test_preserves_existing_environ_entries(self, monkeypatch):
        monkeypatch.setenv("SOME_UNRELATED_VAR", "keep-me")
        env = common.node_child_env()
        assert env["SOME_UNRELATED_VAR"] == "keep-me"


# ── transcribe_words() ───────────────────────────────────────────────────────

def test_transcribe_words_fails_when_whisper_errors(tmp_path, monkeypatch, capsys):
    import subprocess as _sp
    import models
    monkeypatch.setattr(models, "MONTAJ_MODELS_DIR", str(tmp_path))
    monkeypatch.setattr(common, "LEGACY_WHISPER_DIR", str(tmp_path / "no-legacy"))
    wdir = tmp_path / "whisper"
    wdir.mkdir()
    (wdir / "ggml-base.en.bin").write_bytes(b"x")
    monkeypatch.setattr(common, "find_whisper_bin", lambda: "/fake/whisper-cpp")

    def fake_run(cmd, timeout=300, check=True, cwd=None, done=None):
        # Simulate whisper crashing: non-zero exit, no JSON written.
        return _sp.CompletedProcess(cmd, returncode=1, stdout="", stderr="ggml: CUDA boom")

    monkeypatch.setattr(common, "run", fake_run)

    wav = tmp_path / "a.wav"
    wav.write_bytes(b"RIFF....WAVE")
    work = tmp_path / "work"
    work.mkdir()

    with pytest.raises(SystemExit):
        common.transcribe_words(str(wav), "base.en", work_dir=str(work))
    err = capsys.readouterr().err
    assert "transcription_failed" in err
    assert "CUDA boom" in err


# ── the lone non-fallback model (PV27 follow-up) ─────────────────────────────

def test_resolve_uses_a_lone_non_fallback_model_for_english(fake_models):
    # Only small.en is installed: neither turbo nor base.en nor base. It used to
    # return the missing default, which failed later as a bare file-not-found.
    fake_models("small.en")
    assert common.resolve_whisper_model(common.DEFAULT_WHISPER_MODEL, "en") == "small.en"


def test_resolve_prefers_the_most_capable_lone_model(fake_models):
    fake_models("tiny.en", "large-v2")
    assert common.resolve_whisper_model(common.DEFAULT_WHISPER_MODEL, "en") == "large-v2"


def test_resolve_takes_a_lone_multilingual_model_for_other_languages(fake_models):
    fake_models("medium")
    assert common.resolve_whisper_model(common.DEFAULT_WHISPER_MODEL, "es") == "medium"


def test_resolve_still_fails_clearly_when_only_english_weights_serve_another_language(fake_models, capsys):
    fake_models("small.en")
    with pytest.raises(SystemExit):
        common.resolve_whisper_model(common.DEFAULT_WHISPER_MODEL, "es")
    assert json.loads(capsys.readouterr().err)["error"] == "missing_multilingual_model"


def test_resolve_with_nothing_installed_returns_the_name_unchanged(fake_models):
    fake_models()
    assert common.resolve_whisper_model(common.DEFAULT_WHISPER_MODEL, "en") == common.DEFAULT_WHISPER_MODEL


# ── the whisper runaway guard (PV27 follow-up) ───────────────────────────────

@pytest.mark.parametrize("duration", [None, "x", 0, -5, float("nan"), float("inf"), 10, 225])
def test_runaway_timeout_never_drops_below_the_old_900s(duration):
    assert common.whisper_runaway_timeout(duration) == common.WHISPER_RUNAWAY_FLOOR_S == 900


def test_runaway_timeout_scales_with_long_audio():
    # 10 minutes of audio: 4x = 2400 s, well past the flat 300 s / 900 s that
    # used to kill a CPU transcription part-way.
    assert common.whisper_runaway_timeout(600) == 600 * common.WHISPER_RUNAWAY_FACTOR == 2400


def test_runaway_timeout_for_an_unprobeable_file_is_the_floor(tmp_path):
    assert common.whisper_runaway_timeout_for(str(tmp_path / "missing.wav")) == 900


def test_run_whisper_turns_a_timeout_into_a_structured_failure(monkeypatch, capsys):
    # A stuck whisper used to escape as a raw TimeoutExpired traceback.
    monkeypatch.setattr(common, "whisper_runaway_timeout_for", lambda _path: 1)
    with pytest.raises(SystemExit) as exc:
        common.run_whisper([sys.executable, "-c", "import time; time.sleep(10)"], "audio.wav")
    assert exc.value.code == 1
    err = json.loads(capsys.readouterr().err)
    assert err["error"] == "transcription_timeout"
    assert "1s" in err["message"] and "runaway guard" in err["message"]


def test_run_whisper_passes_through_a_normal_run(monkeypatch):
    monkeypatch.setattr(common, "whisper_runaway_timeout_for", lambda _path: 30)
    r = common.run_whisper([sys.executable, "-c", "print('ok')"], "audio.wav")
    assert r.returncode == 0 and r.stdout.strip() == "ok"


# Stands in for whisper-cli with many `-f` files: 0.6 s for each clip, one after another, with a line on both streams.
# The limit in the tests is 2 s: longer than one clip (and Python's start), shorter than all four.
_CLIPS = ("import sys, time, pathlib\n"
          "for i in range({n}):\n"
          "    time.sleep(0.6); pathlib.Path(sys.argv[1], str(i)).touch()\n"
          "    print('clip', i, flush=True); print('heard', i, file=sys.stderr, flush=True)\n"
          "{then}")


def _finished(folder):
    return lambda: len(list(folder.iterdir()))


def test_run_whisper_gives_the_limit_to_each_clip_not_to_all_of_them(monkeypatch, tmp_path):
    """Four clips take longer than the limit together. That is a slow computer, not a stuck whisper."""
    monkeypatch.setattr(common, "whisper_runaway_timeout", lambda _s: 2)
    monkeypatch.setattr(common, "LOOK_S", 0.05)
    cmd = [sys.executable, "-c", _CLIPS.format(n=4, then=""), str(tmp_path)]
    r = common.run_whisper(cmd, "audio.wav", check=True, duration_s=16, done=_finished(tmp_path))
    assert r.returncode == 0
    assert r.stdout.split() == ["clip", "0", "clip", "1", "clip", "2", "clip", "3"]     # none of it lost on the way
    assert r.stderr.split() == ["heard", "0", "heard", "1", "heard", "2", "heard", "3"]


def test_run_whisper_still_stops_one_that_hangs_after_some_clips(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(common, "whisper_runaway_timeout", lambda _s: 2)
    monkeypatch.setattr(common, "LOOK_S", 0.05)
    cmd = [sys.executable, "-c", _CLIPS.format(n=2, then="time.sleep(60)"), str(tmp_path)]
    t = time.monotonic()
    with pytest.raises(SystemExit):
        common.run_whisper(cmd, "audio.wav", check=True, duration_s=16, done=_finished(tmp_path))
    assert time.monotonic() - t < 30
    assert len(list(tmp_path.iterdir())) == 2
    err = json.loads(capsys.readouterr().err)
    assert err["error"] == "transcription_timeout" and "without finishing a phrase" in err["message"]


def test_run_whisper_with_many_clips_still_fails_with_the_command_s_own_error(monkeypatch, tmp_path, capsys):
    cmd = [sys.executable, "-c", "import sys; print('no such model', file=sys.stderr); sys.exit(3)"]
    with pytest.raises(SystemExit):
        common.run_whisper(cmd, "audio.wav", check=True, duration_s=16, done=_finished(tmp_path))
    err = json.loads(capsys.readouterr().err)
    assert err["error"] == "unexpected_error" and "no such model" in err["message"]
    assert common.run_whisper(cmd, "audio.wav", duration_s=16, done=_finished(tmp_path)).returncode == 3


def _capture_whisper_spawn(monkeypatch):
    seen = {}

    def fake_run(cmd, **kw):
        seen["cmd"], seen["kw"] = cmd, kw
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(common.subprocess, "run", fake_run)
    monkeypatch.setattr(common, "whisper_runaway_timeout_for", lambda _path: 30)
    return seen


def test_run_whisper_spawns_with_the_binarys_own_directory_as_cwd(tmp_path, monkeypatch):
    # whisper.cpp loads ggml-cpu-*.dll from its cwd as well as its exe dir; an
    # inherited cwd (serve's) would let a DLL planted there load.
    seen = _capture_whisper_spawn(monkeypatch)
    exe = tmp_path / "bin" / "whisper-cli"
    common.run_whisper([str(exe), "-m", "m.bin"], "a.wav")
    assert seen["kw"]["cwd"] == str(tmp_path / "bin")


def test_run_whisper_resolves_a_relative_binary_before_taking_its_directory(tmp_path, monkeypatch):
    seen = _capture_whisper_spawn(monkeypatch)
    monkeypatch.chdir(tmp_path)
    common.run_whisper([os.path.join("rel", "whisper-cli")], "a.wav")
    assert seen["kw"]["cwd"] == str(tmp_path / "rel")
    assert seen["cmd"][0] == str(tmp_path / "rel" / "whisper-cli")


def test_run_whisper_makes_path_arguments_absolute_so_the_cwd_change_cannot_move_them(tmp_path, monkeypatch):
    # -f, -m and --output-file were relative to the caller's cwd; whisper now
    # runs elsewhere, so a relative one would read or write the wrong place.
    seen = _capture_whisper_spawn(monkeypatch)
    monkeypatch.chdir(tmp_path)
    exe = str(tmp_path / "bin" / "whisper-cli")
    common.run_whisper([exe, "-m", "models/m.bin", "-f", "clip.wav", "-l", "en",
                        "--output-file", "out/prefix", "--output-json"], "clip.wav")
    cmd = seen["cmd"]
    assert cmd[cmd.index("-m") + 1] == str(tmp_path / "models" / "m.bin")
    assert cmd[cmd.index("-f") + 1] == str(tmp_path / "clip.wav")
    assert cmd[cmd.index("--output-file") + 1] == str(tmp_path / "out" / "prefix")
    assert cmd[cmd.index("-l") + 1] == "en"      # non-path values untouched


def test_run_leaves_cwd_unset_for_other_callers(monkeypatch):
    seen = _capture_whisper_spawn(monkeypatch)
    common.run(["echo", "x"])
    assert seen["kw"].get("cwd") is None


@pytest.mark.parametrize("done", [None, lambda: 0])
def test_run_hands_other_arguments_to_the_process(done):
    r = common.run([sys.executable, "-c", "import os; print(os.environ['SAID'])"], done=done, env={**os.environ, "SAID": "yes"})
    assert r.stdout.strip() == "yes"


def processes_with(mark, wait=10):
    """The command lines on this computer that hold `mark`, once there are none or `wait` seconds have passed."""
    until = time.monotonic() + wait
    while True:
        out = subprocess.run(["ps", "-Awwo", "args"], capture_output=True, text=True, check=True).stdout
        left = [line for line in out.splitlines() if mark in line]
        if not left or time.monotonic() > until:
            return left
        time.sleep(0.05)


def test_run_with_us_is_the_command_as_without(tmp_path):
    said = "import sys; print(sys.argv[2:]); print('no', file=sys.stderr); sys.exit(7)"
    args = ["a b", "$HOME", "it's", '"q"', "*", "", "-n", "; exit 1"]
    for done in (None, lambda: 0):
        r = common.run([sys.executable, "-c", said, str(tmp_path), *args], check=False, done=done, with_us=True)
        assert (r.returncode, r.stdout.strip(), r.stderr.strip()) == (7, str(args), "no")
    if os.name == "posix":
        assert common.run(["/bin/sh", "-c", "read x; kill -TERM $$", str(tmp_path)], check=False, with_us=True).returncode == -15
        assert processes_with(str(tmp_path)) == []        # nor is the watcher left


@pytest.mark.skipif(os.name != "posix", reason="POSIX only")
def test_run_with_us_that_stands_still_is_stopped(tmp_path, monkeypatch):
    monkeypatch.setattr(common, "LOOK_S", 0.05)
    for done in (None, lambda: 0):
        with pytest.raises(subprocess.TimeoutExpired):
            common.run([sys.executable, "-c", "import time; time.sleep(60)", str(tmp_path)], timeout=1, done=done, with_us=True)
        assert processes_with(str(tmp_path)) == []


# ── ff_seconds() (§478) ──────────────────────────────────────────────────────
# ffmpeg refuses a time in exponent notation ("Invalid duration"), and str() writes any |x| under 1e-4 that way.

def test_ff_seconds_a_residue_under_1e_6_is_zero_so_a_positive_guard_drops_the_seek():
    assert str(78.4 - 78.39999999999999) == "1.4210854715202004e-14"
    assert common.ff_seconds(78.4 - 78.39999999999999) == "0"
    assert common.ff_seconds(-1.4210854715202004e-14) == "0"  # a negative residue too, never "-0"
    assert common.ff_seconds(9.99e-7) == "0"
    assert not float(common.ff_seconds(1e-14)) > 0


def test_ff_seconds_writes_str_exponents_in_plain_decimals_and_keeps_every_other_time_as_str_writes_it():
    assert common.ff_seconds(1e-6) == "0.000001"  # the boundary
    assert str(5e-05) == "5e-05"
    assert common.ff_seconds(5e-05) == "0.00005"
    assert common.ff_seconds(1.2345e-05) == "0.000012345"
    for x in [78.4, 2.0, 0.5, 137 / 30, 82.96666666666667, -0.5, 3]:
        assert common.ff_seconds(x) == str(x)
    for x in [1e-6, 1.5e-6, 5e-05, 9.9e-05, 0.1, 1 / 3]:
        assert "e" not in common.ff_seconds(x).lower(), x


# --- ff_path / ff_input: a caller's media path reaches ffmpeg as a file, never a protocol (§563) ---

def test_ff_path_keeps_an_absolute_path_and_makes_a_relative_one_absolute(tmp_path, monkeypatch):
    assert common.ff_path("/a/b.mp4") == "/a/b.mp4"
    assert common.ff_path(Path("/a/b.mp4")) == "/a/b.mp4"
    monkeypatch.chdir(tmp_path)
    assert common.ff_path("concat:a.mp4|b.mp4") == str(tmp_path / "concat:a.mp4|b.mp4")


def test_ff_input_requires_a_file_then_makes_it_absolute(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    with pytest.raises(SystemExit):
        common.ff_input("concat:missing.mp4")
    (tmp_path / "concat:planted.mp4").write_bytes(b"x")
    assert common.ff_input("concat:planted.mp4") == str(tmp_path / "concat:planted.mp4")


def test_a_planted_protocol_named_file_is_read_as_that_file(test_video, tmp_path):
    """A relative `concat:clip.mp4` input that exists as a file reaches ffprobe and ffmpeg -i as its absolute
    path, so the step reads THAT file, not `clip.mp4` through the concat protocol. The two differ: the planted
    file has a second of silence in the middle (two keeps), `clip.mp4` is a tone throughout (one keep)."""
    import shutil
    shutil.copy(test_video, tmp_path / "clip.mp4")
    r = subprocess.run([common.ffmpeg_bin(), "-y", "-v", "error",
                        "-f", "lavfi", "-i", "color=c=black:s=64x48:r=30:d=3",
                        "-f", "lavfi", "-i", "aevalsrc=if(between(t\\,1\\,2)\\,0\\,0.5*sin(2*PI*440*t)):s=44100:d=3",
                        "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                        str(tmp_path / "concat:clip.mp4")], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    step = Path(__file__).resolve().parent.parent / "steps" / "audio" / "waveform_trim.py"
    proc = subprocess.run([sys.executable, str(step), "--input", "concat:clip.mp4"],
                          capture_output=True, text=True, cwd=str(tmp_path))
    assert proc.returncode == 0, proc.stderr
    spec = json.loads(proc.stdout)
    assert spec["input"] == "concat:clip.mp4"
    assert len(spec["keeps"]) == 2, spec["keeps"]


# PL89: a renderer that overruns is stopped with SIGTERM first (its whole process group), so a node renderer can close
# the Chromium it started; SIGKILL alone left that browser running with no parent.
_posix_only = pytest.mark.skipif(os.name != "posix", reason="process groups are POSIX")


def _alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def test_run_stopping_returns_what_the_command_printed():
    run_stopping = common.run_stopping
    r = run_stopping([sys.executable, "-c", "import sys; print('hi'); sys.stderr.write('e')"], timeout=30, text=True)
    assert (r.returncode, r.stdout.strip(), r.stderr) == (0, "hi", "e")


@_posix_only
def test_run_stopping_terms_the_whole_group_and_the_child_cleans_up(tmp_path):
    run_stopping = common.run_stopping
    marker = tmp_path / "cleaned"
    pidfile = tmp_path / "grandchild"
    # The child starts a grandchild (as node starts Chromium), then hangs; on SIGTERM it writes a marker and exits.
    child = (
        "import signal, subprocess, sys, time\n"
        "g = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
        f"open({str(pidfile)!r}, 'w').write(str(g.pid))\n"
        f"def bye(*a):\n    open({str(marker)!r}, 'w').write('1'); sys.exit(0)\n"
        "signal.signal(signal.SIGTERM, bye)\n"
        "time.sleep(60)\n"
    )
    with pytest.raises(subprocess.TimeoutExpired):
        run_stopping([sys.executable, "-c", child], timeout=1.5, grace=5)
    assert marker.exists(), "the child got SIGTERM and could clean up"
    grandchild = int(pidfile.read_text())
    for _ in range(50):
        if not _alive(grandchild):
            break
        time.sleep(0.1)
    assert not _alive(grandchild), "the grandchild in its group got the signal too"


@_posix_only
def test_run_stopping_kills_a_child_that_ignores_sigterm():
    run_stopping = common.run_stopping
    stubborn = "import signal, time\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\ntime.sleep(60)\n"
    t0 = time.monotonic()
    with pytest.raises(subprocess.TimeoutExpired):
        run_stopping([sys.executable, "-c", stubborn], timeout=1, grace=1)
    assert time.monotonic() - t0 < 10


# ── whisper_language(): a region code reaches whisper as its base language ───

@pytest.mark.parametrize("code,want", [
    ("pt-BR", "pt"), ("zh_TW", "zh"), ("EN-us", "en"), ("es", "es"), ("FR", "fr"),
    ("auto", "auto"), ("AUTO", "auto"), (" Auto ", "auto"), ("yue", "yue"), (None, None),
])
def test_whisper_language_maps_a_region_code_to_the_base_code(code, want):
    assert common.whisper_language(code) == want


def test_resolve_treats_a_regional_english_as_english(fake_models):
    fake_models("base.en", "base")
    assert common.resolve_whisper_model("base.en", "en-US") == "base.en"
    assert common.resolve_whisper_model("base.en", "EN_gb") == "base.en"
    assert common.resolve_whisper_model("base.en", "pt-BR") == "base"


def test_transcribe_words_gives_whisper_the_base_language(fake_models, tmp_path, monkeypatch):
    fake_models("base")
    monkeypatch.setattr(common, "find_whisper_bin", lambda: "/fake/whisper-cpp")
    seen = []

    def fake_whisper(cmd, audio, **kw):
        import subprocess as _sp
        seen.append(list(cmd))
        Path(cmd[cmd.index("--output-file") + 1] + ".json").write_text(json.dumps({"transcription": [
            {"text": " oi", "offsets": {"from": 0, "to": 400}}]}))
        return _sp.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(common, "run_whisper", fake_whisper)
    wav = tmp_path / "a.wav"
    wav.write_bytes(b"RIFF....WAVE")
    work = tmp_path / "work"
    work.mkdir()
    words = common.transcribe_words(str(wav), "base", work_dir=str(work), language="pt-BR")
    assert words and seen[0][seen[0].index("-l") + 1] == "pt"


def test_fail_prints_its_line_but_not_inside_quiet_failures(capsys):
    with pytest.raises(SystemExit):
        common.fail("x", "loud")
    assert '"loud"' in capsys.readouterr().err
    with common.quiet_failures():
        with pytest.raises(SystemExit):
            common.fail("x", "quiet")
    assert capsys.readouterr().err == ""
    with pytest.raises(SystemExit):
        common.fail("x", "loud again")
    assert '"loud again"' in capsys.readouterr().err


def test_quiet_failures_is_per_thread(capsys):
    import threading
    out = {}

    def other():
        try:
            common.fail("x", "other thread")
        except SystemExit:
            out["exited"] = True
    with common.quiet_failures():
        t = threading.Thread(target=other)
        t.start()
        t.join()
    assert out["exited"] and "other thread" in capsys.readouterr().err


def test_fail_prints_charged_and_credits_only_when_given(capsys):
    import json
    import pytest
    from lib.common import fail
    for kwargs, expected in [
        ({}, {"error": "e", "message": "m"}),
        ({"charged": False}, {"error": "e", "message": "m", "charged": False}),
        ({"charged": True, "credits_used": 3.5}, {"error": "e", "message": "m", "charged": True, "creditsUsed": 3.5}),
        ({"credits_used": 0}, {"error": "e", "message": "m", "creditsUsed": 0}),
    ]:
        with pytest.raises(SystemExit):
            fail("e", "m", **kwargs)
        assert json.loads(capsys.readouterr().err) == expected
