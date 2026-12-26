"""Shared fixtures for the Montaj test suite."""
import json
import os
import shutil
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

REPO_ROOT  = Path(__file__).parent.parent
STEPS_DIR  = REPO_ROOT / "steps"
# Probe the SAME ffmpeg the code runs (lib/common.py: env -> managed build ->
# Homebrew -> PATH), not a bare PATH lookup. Tests used to probe PATH while the
# code resolved the managed build first, so every skip decision was made about
# a binary the code would not use (PV52).
from lib.common import ffmpeg_bin as _ffmpeg_bin  # noqa: E402
FFMPEG_BIN = _ffmpeg_bin()
HAS_FFMPEG = shutil.which(FFMPEG_BIN) is not None or os.access(FFMPEG_BIN, os.X_OK)

# A missing capability FAILS by default (PV52). MONTAJ_TEST_ALLOW_MISSING_CAPS=1
# skips instead, with the reason; a run that skips never meets the release
# gate's 0-skipped bar. MONTAJ_REQUIRE_HDR_FFMPEG is no longer needed.
REQUIRE_CAPS = os.environ.get("MONTAJ_TEST_ALLOW_MISSING_CAPS") != "1"
CAPS_FIX = ("point MONTAJ_FFMPEG/MONTAJ_FFPROBE at the managed build "
            "(~/.local/share/montaj/models/ffmpeg is a directory; the binaries are inside), "
            "or set MONTAJ_TEST_ALLOW_MISSING_CAPS=1 to skip")


def skip_or_fail(reason: str) -> None:
    """Fail (default) or, under MONTAJ_TEST_ALLOW_MISSING_CAPS=1, skip for a
    missing capability. The failure names the probed ffmpeg and the fix."""
    if REQUIRE_CAPS:
        pytest.fail(f"{reason} [ffmpeg: {FFMPEG_BIN}]; to fix, {CAPS_FIX}")
    pytest.skip(f"{reason} (MONTAJ_TEST_ALLOW_MISSING_CAPS=1)")


def pytest_report_header(config):
    return f"ffmpeg: {FFMPEG_BIN} | missing capabilities: {'FAIL' if REQUIRE_CAPS else 'skip (MONTAJ_TEST_ALLOW_MISSING_CAPS=1)'}"


def _find_step(script: str) -> Path:
    """Find a step script in STEPS_DIR, checking flat then subdirectories."""
    path = STEPS_DIR / script
    if path.exists():
        return path
    for subdir in STEPS_DIR.iterdir():
        if subdir.is_dir() and not subdir.name.startswith((".", "_")):
            path = subdir / script
            if path.exists():
                return path
    raise FileNotFoundError(f"Step script not found: {script}")


if sys.platform == "win32":
    _setenv = pytest.MonkeyPatch.setenv

    def _setenv_and_profile(self, name, value, prepend=None):
        """A test that gives the code a home of its own sets HOME. Windows reads USERPROFILE for it, so without this
        such a test read and wrote the ~/.montaj of whoever ran it."""
        _setenv(self, name, value, prepend)
        if name == "HOME":
            _setenv(self, "USERPROFILE", value, prepend)

    pytest.MonkeyPatch.setenv = _setenv_and_profile


# ── helpers ───────────────────────────────────────────────────────────────────

def run_step(script: str, *args) -> subprocess.CompletedProcess:
    """Run a step script as a subprocess and return the completed process."""
    path = _find_step(script)
    return subprocess.run(
        [sys.executable, str(path), *args],
        capture_output=True, text=True,
    )


def assert_file_output(proc: subprocess.CompletedProcess) -> Path:
    """Assert step succeeded and stdout is a path to a non-empty file."""
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    out = Path(proc.stdout.strip())
    assert out.exists(), f"Output file does not exist: {out}"
    assert out.stat().st_size > 0, f"Output file is empty: {out}"
    return out


def assert_json_output(proc: subprocess.CompletedProcess) -> dict:
    """Assert step succeeded and stdout is valid JSON."""
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    return json.loads(proc.stdout)


def assert_error(proc: subprocess.CompletedProcess, code: str | None = None):
    """Assert step failed with a structured JSON error on stderr."""
    assert proc.returncode != 0
    err = json.loads(proc.stderr)
    assert "error" in err
    assert "message" in err
    if code:
        assert err["error"] == code


# ── video fixture ─────────────────────────────────────────────────────────────

@pytest.fixture(autouse=True)
def _no_real_credentials(tmp_path, monkeypatch):
    """No test sees the operator's real keys, in this process or in a step subprocess.

    A test that forgot to mock a connector must fail on a missing credential, never
    reach a paid API with ~/.montaj/credentials.json. MONTAJ_CREDENTIALS_PATH goes in
    the environment, so a child re-importing lib.credentials inherits it; a path patch
    would not reach it. Every provider env var lib/credentials.py maps is removed too.
    A test that needs a credential sets its own."""
    import lib.credentials as creds
    monkeypatch.setenv(creds.CREDENTIALS_PATH_ENV, str(tmp_path / "no-credentials.json"))
    for provider, keys in creds.KNOWN_PROVIDERS.items():
        for key in keys:
            monkeypatch.delenv(creds._env_var_name(provider, key), raising=False)


@pytest.fixture(autouse=True)
def _no_kept_readings(monkeypatch):
    """cut and transcribe keep what they heard of a recording in the workspace (lib/readings_cache). No test writes into
    the developer's own, in this process or in a step subprocess; one about the keeping sets its own workspace."""
    monkeypatch.setenv("MONTAJ_READINGS_CACHE_BYTES", "0")


@pytest.fixture(autouse=True)
def _audio_conform_pool_survives_lifespan():
    """serve's lifespan exit (any `with TestClient(app)`) shuts serve.audio_conform's
    module-level pool for good. Right for a serve process, which exits next; wrong for
    one pytest process: every later conform test raised "cannot schedule new futures
    after shutdown" (19 failures in the 5.30.0 release run, after
    tests/steps/test_proxy_step.py, test_speech_edit.py and test_speech_text.py). Every
    test starts with a live pool: checked before it, not after the one that shut it, since a
    module-scoped client shuts it only after that module's last test has torn down."""
    mod = sys.modules.get("serve.audio_conform")
    if mod is not None and getattr(mod._pool, "_shutdown", False):
        from concurrent.futures import ThreadPoolExecutor
        mod._pool = ThreadPoolExecutor(max_workers=mod.MAX_JOBS, thread_name_prefix="audio-conform")
    yield


@pytest.fixture(scope="session")
def test_video(tmp_path_factory) -> Path:
    """3-second 640×480 black video with silent audio. Generated once per session."""
    if not HAS_FFMPEG:
        pytest.skip("ffmpeg not available")
    d = tmp_path_factory.mktemp("video")
    out = d / "test.mp4"
    subprocess.run(
        [
            "ffmpeg", "-y",
            "-f", "lavfi", "-i", "color=c=black:s=640x480:r=30",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
            "-t", "3",
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac",
            str(out),
        ],
        check=True, capture_output=True,
    )
    return out


# ── transcript fixture ────────────────────────────────────────────────────────

@pytest.fixture(scope="session")
def transcript_json(tmp_path_factory) -> Path:
    """Fake whisper.cpp word-level transcript JSON."""
    d = tmp_path_factory.mktemp("transcript")
    path = d / "words.json"
    data = {
        "transcription": [
            {"text": "Hello",   "offsets": {"from": 0,    "to": 500}},
            {"text": "world",   "offsets": {"from": 600,  "to": 1200}},
            {"text": "this",    "offsets": {"from": 1300, "to": 1600}},
            {"text": "is",      "offsets": {"from": 1700, "to": 1900}},
            {"text": "a",       "offsets": {"from": 2000, "to": 2100}},
            {"text": "test",    "offsets": {"from": 2200, "to": 2800}},
        ]
    }
    path.write_text(json.dumps(data))
    return path


# ── fake whisper environment ──────────────────────────────────────────────────

@pytest.fixture(scope="session")
def fake_whisper_env(tmp_path_factory) -> dict:
    """
    A fake WHISPER_DIR containing:
      - main          (executable that outputs valid whisper JSON)
      - models/ggml-base.en.bin  (empty placeholder)

    Inject via env={"WHISPER_DIR": ...} when calling whisper-dependent steps.
    """
    d = tmp_path_factory.mktemp("whisper")
    models = d / "models"
    models.mkdir()
    (models / "ggml-base.en.bin").touch()
    (models / "ggml-base.bin").touch()

    fake_script = textwrap.dedent("""\
        #!/usr/bin/env python3
        import sys, json

        args = sys.argv[1:]
        out_file = None
        for i, a in enumerate(args):
            if a == "--output-file" and i + 1 < len(args):
                out_file = args[i + 1]

        data = {
            "transcription": [
                {"text": "Hello",   "offsets": {"from": 0,    "to": 500}},
                {"text": "world",   "offsets": {"from": 600,  "to": 1200}},
                {"text": "this",    "offsets": {"from": 1300, "to": 1600}},
                {"text": "is",      "offsets": {"from": 1700, "to": 1900}},
                {"text": "a",       "offsets": {"from": 2000, "to": 2100}},
                {"text": "test",    "offsets": {"from": 2200, "to": 2800}},
            ]
        }
        if not out_file:
            # by runs (the default): no --output-file, a <clip>.json beside every -f clip
            for i, a in enumerate(args):
                if a == "-f" and i + 1 < len(args):
                    with open(args[i + 1] + ".json", "w") as f:
                        json.dump(data, f)
        if out_file:
            with open(out_file + ".json", "w") as f:
                json.dump(data, f)
            with open(out_file + ".srt", "w") as f:
                f.write("1\\n00:00:00,000 --> 00:00:02,800\\nHello world this is a test\\n")
    """)

    # main — used by WHISPER_DIR path
    main = d / "main"
    main.write_text(fake_script)
    main.chmod(0o755)

    # whisper-cpp — shadows any real binary on PATH
    bin_dir = d / "bin"
    bin_dir.mkdir()
    fake_bin = bin_dir / "whisper-cpp"
    fake_bin.write_text(fake_script)
    fake_bin.chmod(0o755)

    original_path = os.environ.get("PATH", "")
    return {
        "WHISPER_DIR": str(d),
        "PATH": f"{bin_dir}:{original_path}",
    }


def run_step_env(script: str, env_extra: dict, *args) -> subprocess.CompletedProcess:
    """Run a step with extra environment variables merged in."""
    env = {**os.environ, **env_extra}
    path = _find_step(script)
    return subprocess.run(
        [sys.executable, str(path), *args],
        capture_output=True, text=True, env=env,
    )


@pytest.fixture(autouse=True)
def _cut_never_runs_whisper(monkeypatch):
    """cut transcribes a clip with no transcript, or montaj's own older full-file one (PL89): with a whisper model in
    HOME a test would reach the real whisper. A test that wants a transcription stubs cut's transcribe_file itself."""
    cut = sys.modules.get("steps.edit.cut")
    if cut is not None:
        def refuse(*a, **k):
            raise AssertionError("cut ran whisper in a test: stub steps.edit.cut.transcribe_file")
        monkeypatch.setattr(cut, "transcribe_file", refuse)
