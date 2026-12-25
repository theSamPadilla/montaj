"""lib/readings_cache: what `cut` and `transcribe` heard of a recording is kept, so it is listened to once. Every test
has a workspace of its own; the recordings are generated."""
import errno
import itertools
import json
import os
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from lib import item_ids, readings_cache, speech_runs, voice
from lib import speech_energy as se
from lib.common import ffmpeg_bin
from steps.speech import transcribe
from tests.steps import test_cut as tc
from tests.steps.test_cut import stub_transcribe  # noqa: F401  (the fixture)
from tests.test_speech_energy import alike, recording, words

REPO_ROOT = Path(__file__).resolve().parent.parent
LIMIT = "MONTAJ_READINGS_CACHE_BYTES"


@pytest.fixture
def folder(tmp_path, monkeypatch):
    """The folder the readings go to, in a workspace of the test's own (conftest turns the cache off)."""
    (tmp_path / "workspace").mkdir()
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(tmp_path / "workspace"))
    monkeypatch.delenv(LIMIT)
    return tmp_path / "workspace" / ".cache" / "speech-readings"


@pytest.fixture
def decodes(monkeypatch):
    """The decodes speech_energy asks for from here on."""
    seen, real = [], se.run
    monkeypatch.setattr(se, "run", lambda cmd, **k: (seen.append(cmd), real(cmd, **k))[1])
    return seen


def kept(folder):
    return sorted(folder.iterdir()) if folder.exists() else []


def test_a_recording_is_listened_to_once(folder, decodes, tmp_path):
    path = recording(tmp_path / "a.wav", channels=2)
    first, again = se.readings(path, cached=True), se.readings(path, cached=True)
    assert len(decodes) == 1 and len(kept(folder)) == 1
    assert alike(again, first) and alike(again, se.readings(path))      # the last one listens
    assert type(again[0]) is list and {type(v) for v in again[0]} == {float}
    assert kept(folder)[0].stat().st_size < 25 * len(first[0]) + 600


@pytest.mark.parametrize("how", ["another file under its name", "the same file written over"])
def test_a_recording_that_changed_is_listened_to_again(folder, decodes, tmp_path, how):
    """With the same size and the same modification time too. (Windows tells no change time, so there a file written
    over is known by its modification time.)"""
    path, other = recording(tmp_path / "a.wav"), recording(tmp_path / "b.wav", gain=0.02)
    se.readings(path, cached=True)
    was = os.stat(path)
    if how.startswith("another"):
        os.replace(other, path)
    else:
        with open(path, "r+b") as f:
            f.write(Path(other).read_bytes())
    if how.startswith("another") or os.name != "nt":
        os.utime(path, ns=(was.st_atime_ns, was.st_mtime_ns))
        assert os.stat(path).st_mtime_ns == was.st_mtime_ns
    assert os.stat(path).st_size == was.st_size
    assert alike(se.readings(path, cached=True), se.readings(path)) and len(decodes) == 3


def test_a_recording_that_changes_while_it_is_listened_to_is_not_kept(folder, monkeypatch, tmp_path):
    path, real = recording(tmp_path / "a.wav"), se.run

    def run(cmd, **k):
        r = real(cmd, **k)
        with open(path, "ab") as f:
            f.write(bytes(2))
        return r
    monkeypatch.setattr(se, "run", run)
    assert se.readings(path, cached=True)[0] and not kept(folder)


def test_a_reading_ffmpeg_complained_about_is_not_kept(folder, monkeypatch, tmp_path):
    """A disk that stops answering part-way is a complaint and a good exit, with the rest of the sound missing."""
    path, real = recording(tmp_path / "a.wav"), se.run
    monkeypatch.setattr(se, "run", lambda cmd, **k: subprocess.CompletedProcess(
        cmd, real(cmd, **k).returncode, "", "[in#0] Error during demuxing: Input/output error\n"))
    assert se.readings(path, cached=True)[0] and not kept(folder)


def test_an_error_is_told_every_time_and_never_kept(folder, monkeypatch, tmp_path, capsys):
    path, silent, text = recording(tmp_path / "a.wav"), tmp_path / "silent.mp4", tmp_path / "text.wav"
    subprocess.run([ffmpeg_bin(), "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=32x32:r=10:d=1",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(silent)], check=True, capture_output=True)
    text.write_text("no recording")

    def told(media):
        with pytest.raises(SystemExit):
            se.readings(str(media), cached=True)
        return json.loads(capsys.readouterr().err.strip().splitlines()[-1])["error"]

    def slow(cmd, timeout, **k):
        raise subprocess.TimeoutExpired(cmd, timeout)
    for _ in range(2):
        assert [told(silent), told(text)] == ["no_audio", "unexpected_error"]
    monkeypatch.setattr(se, "run", slow)
    assert told(path) == "audio_timeout" and not kept(folder)


@pytest.mark.parametrize("damage", [
    lambda b: b"", lambda b: b[:len(b) // 2], lambda b: b[:-1], lambda b: b[:999] + bytes([b[999] ^ 1]) + b[1000:],
    lambda b: b"something else"], ids=["empty", "half", "a byte short", "a bit wrong", "something else"])
def test_a_damaged_file_is_never_used(folder, decodes, tmp_path, damage):
    path = recording(tmp_path / "a.wav")
    heard, (file,) = se.readings(path, cached=True), kept(folder)
    whole = file.read_bytes()
    file.write_bytes(damage(whole))
    assert alike(se.readings(path, cached=True), heard) and len(decodes) == 2
    assert file.read_bytes() == whole


def test_calls_at_the_same_time_all_get_the_readings(folder, tmp_path):
    path = recording(tmp_path / "a.wav")
    heard = se.readings(path)
    with ThreadPoolExecutor(8) as pool:
        got = list(pool.map(lambda _: se.readings(path, cached=True), range(16)))
    assert all(alike(g, heard) for g in got)
    assert [f.suffix for f in kept(folder)] == [".zip"]


def test_a_call_that_dies_while_it_writes_leaves_nothing_that_is_used(folder, tmp_path):
    path = recording(tmp_path / "a.wav")
    dies = """import os, sys
sys.path.insert(0, sys.argv[2])
from lib import speech_energy
os.replace = lambda *a: os._exit(9)
speech_energy.readings(sys.argv[1], cached=True)"""
    assert subprocess.run([sys.executable, "-c", dies, path, str(REPO_ROOT)]).returncode == 9
    (left,) = kept(folder)
    assert left.suffix == ".tmp"
    assert alike(se.readings(path, cached=True), se.readings(path))
    assert left.exists() and len(kept(folder)) == 2             # it could be another call's, still being written
    os.utime(left, (0, 0))
    se.readings(recording(tmp_path / "b.wav"), cached=True)
    assert not left.exists() and len(kept(folder)) == 2


def test_with_no_room_the_call_answers_and_nothing_is_left(folder, monkeypatch, tmp_path):
    def full(*a):
        raise OSError(errno.ENOSPC, "No space left on device")
    monkeypatch.setattr(readings_cache.zipfile.ZipFile, "writestr", full)
    path = recording(tmp_path / "a.wav")
    assert alike(se.readings(path, cached=True), se.readings(path)) and folder.exists() and not kept(folder)


@pytest.mark.skipif(getattr(os, "geteuid", lambda: 0)() == 0, reason="Windows and root write to such a folder")
def test_a_read_only_folder_still_serves_what_is_in_it(folder, decodes, tmp_path):
    a, b = recording(tmp_path / "a.wav"), recording(tmp_path / "b.wav", channels=2)
    heard = se.readings(a, cached=True)
    folder.chmod(0o500)
    try:
        assert alike(se.readings(a, cached=True), heard) and len(decodes) == 1
        assert alike(se.readings(b, cached=True), se.readings(b)) and len(kept(folder)) == 1
    finally:
        folder.chmod(0o700)


def test_another_version_of_the_code_listens_again(folder, decodes, monkeypatch, tmp_path):
    path = recording(tmp_path / "a.wav")
    assert all(x in se.Refiner.STAMP for x in (se.VERSION, voice.STAMP, f"RATE={se.RATE}", f"FRAME_S={se.FRAME_S}"))
    for stamp in (se.Refiner.STAMP, se.Refiner.STAMP + " and more"):
        monkeypatch.setattr(se.Refiner, "STAMP", stamp)
        se.readings(path, cached=True)
    assert len(decodes) == 2 and len(kept(folder)) == 2


def test_over_the_limit_what_was_used_longest_ago_goes(folder, decodes, monkeypatch, tmp_path):
    a, b, c = (recording(tmp_path / f"{name}.wav") for name in "abc")
    for path, used in ((a, 100), (b, 200)):
        se.readings(path, cached=True)
        new = max(kept(folder), key=lambda f: f.stat().st_mtime)
        os.utime(new, (used, used))
    se.readings(a, cached=True)             # used again, so b is now the oldest
    monkeypatch.setenv(LIMIT, str(5 * new.stat().st_size // 2))
    se.readings(c, cached=True)
    assert len(kept(folder)) == 2 and len(decodes) == 3
    for path, listened in ((a, 3), (c, 3), (b, 4)):
        se.readings(path, cached=True)
        assert len(decodes) == listened


def test_turned_off_or_with_no_workspace_nothing_is_kept(folder, decodes, monkeypatch, tmp_path):
    path = recording(tmp_path / "a.wav")
    monkeypatch.setenv(LIMIT, "0")
    se.readings(path, cached=True)
    monkeypatch.delenv(LIMIT)
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(tmp_path / "none"))
    se.readings(path, cached=True)
    assert len(decodes) == 2 and not folder.parent.exists() and not (tmp_path / "none").exists()


def test_cut_reads_what_transcribe_heard_of_a_sound_file(folder, decodes, monkeypatch, tmp_path):
    monkeypatch.setattr(transcribe, "require_whisper_model", lambda *a: ("base.en", "model.bin"))
    monkeypatch.setattr(transcribe, "find_whisper_bin", lambda: "whisper-cli")
    monkeypatch.setattr(speech_runs, "find_whisper_bin", lambda: sys.exit("it has listened, and whisper would be next"))
    sound, film = recording(tmp_path / "a.wav"), str(tmp_path / "film.mp4")
    with pytest.raises(SystemExit, match="whisper would be next"):
        transcribe.transcribe(sound)
    assert len(decodes) == 1
    se.Refiner()("a", sound, words(("one", 0.2, 0.6)))
    assert len(decodes) == 1 and len(kept(folder)) == 1
    # of a film, transcribe hears a temporary mono copy: another sound than the one cut listens to
    subprocess.run([ffmpeg_bin(), "-v", "error", "-y", "-i", sound, "-f", "lavfi", "-i", "color=c=black:s=32x32:r=10:d=2",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", film], check=True, capture_output=True)
    with pytest.raises(SystemExit, match="whisper would be next"):
        transcribe.transcribe(film)
    assert len(decodes) == 2 and len(kept(folder)) == 1


def test_a_cut_by_kept_readings_is_the_same_cut(folder, decodes, stub_transcribe, monkeypatch, tmp_path):  # noqa: F811
    stub_transcribe(tc.retake_transcript())
    left = []
    for limit in ("0", "1000000"):
        monkeypatch.setenv(LIMIT, limit)
        ids = itertools.count()
        monkeypatch.setattr(item_ids.secrets, "token_hex", lambda n: f"{next(ids):0{2 * n}x}")      # the same in both
        d = tc.make_project(tmp_path)
        tc.run(d, monkeypatch=monkeypatch)
        decodes.clear()
        plan, _ = tc.run(d, monkeypatch=monkeypatch)
        assert len(decodes) == (limit == "0")
        applied, _ = tc.run(d, "--plan", plan["plan"], monkeypatch=monkeypatch)
        texts = [json.dumps([plan, applied]), (d / "cut-plan.md").read_text(), (d / "project.json").read_text()]
        left.append([re.sub(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d", "<time>", t) for t in texts])
        d.rename(tmp_path / f"limit-{limit}")
    assert left[0] == left[1] and len(kept(folder)) == 1
