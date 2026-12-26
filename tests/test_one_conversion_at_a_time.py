"""One conversion to a file at a time, whichever process runs it (lib/normalize.py `_only_conversion`).

serve converts an added clip in the background, and an export pressed meanwhile used to make the same file beside it. The
encodes are mocked; the lock is the real one, between threads and between processes.
"""
import asyncio
import os
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

import lib.normalize as nm
from serve.jobs import create_job, get_job
from serve.routes import steps as steps_mod

REPO_ROOT = Path(__file__).resolve().parent.parent
HLG = {"codec": "hevc", "pix_fmt": "yuv420p10le", "color_transfer": "arib-std-b67", "fps": 30, "has_audio": True}

HOLDER = """
import sys, time
from lib.normalize import _only_conversion
with _only_conversion(sys.argv[1]):
    print("has it", flush=True)
    time.sleep(60)
"""


@pytest.fixture(autouse=True)
def _temp(tmp_path, monkeypatch):
    """The locks go into the temporary folder: this test's own."""
    (tmp_path / "temp").mkdir()
    for name in ("TMPDIR", "TEMP", "TMP"):
        monkeypatch.setenv(name, str(tmp_path / "temp"))
    monkeypatch.setattr(tempfile, "tempdir", None)


class _Encodes:
    """In place of ffmpeg: takes `seconds`, notes when it ran, and fails for the names in `fails`."""

    def __init__(self):
        self.ran, self.now, self.most, self.seconds, self.fails = [], 0, 0, 0.6, []
        self._count = threading.Lock()

    def __call__(self, cmd, tmp_path, out_path, **kw):
        with self._count:
            self.ran.append(Path(out_path).name)
            self.now += 1
            self.most = max(self.most, self.now)
        time.sleep(self.seconds)
        with self._count:
            self.now -= 1
            fails = Path(out_path).name in self.fails
            if fails:
                self.fails.remove(Path(out_path).name)
        if fails:
            nm.fail("encode_error", "boom")
        Path(out_path).write_bytes(b"converted")


@pytest.fixture
def encodes(monkeypatch) -> _Encodes:
    rec = _Encodes()
    monkeypatch.setattr(nm, "_run_atomic_encode", rec)
    monkeypatch.setattr(nm, "probe_video", lambda path: HLG)
    monkeypatch.setattr(nm, "_build_ffmpeg_cmd", lambda *a, **kw: (["ffmpeg"], False))
    return rec


def _clip(folder: Path, name: str = "phone.MOV") -> tuple[str, str]:
    (folder / name).write_bytes(b"footage")
    return str(folder / name), str(folder / f"{Path(name).stem}_converted.mp4")


def _convert_at_once(*clips) -> list:
    def one(clip):
        try:
            return nm.normalize(clip[0], clip[1], "sdr_bt709", info=HLG)
        except SystemExit as e:
            return e
    with ThreadPoolExecutor(len(clips)) as pool:
        return list(pool.map(one, clips))


def test_the_same_file_is_made_once_and_everyone_gets_it(tmp_path, encodes):
    clip = _clip(tmp_path)
    assert _convert_at_once(clip, clip, clip) == [clip[1]] * 3
    assert encodes.ran == ["phone_converted.mp4"]
    assert sorted(p.name for p in tmp_path.iterdir()) == ["phone.MOV", "phone_converted.mp4", "temp"]


def test_different_files_do_not_wait_for_each_other(tmp_path, encodes):
    _convert_at_once(_clip(tmp_path, "a.mov"), _clip(tmp_path, "b.mov"))
    assert sorted(encodes.ran) == ["a_converted.mp4", "b_converted.mp4"] and encodes.most == 2


def test_the_next_makes_it_when_the_first_could_not(tmp_path, encodes):
    clip = _clip(tmp_path)
    encodes.fails = ["phone_converted.mp4"]
    results = _convert_at_once(clip, clip)
    assert encodes.ran == ["phone_converted.mp4"] * 2 and encodes.most == 1
    assert clip[1] in results and any(isinstance(r, SystemExit) for r in results)


def test_a_file_that_is_there_is_made_again_when_that_is_asked_for(tmp_path, encodes):
    """An export asks for it when the file was made by an older montaj that read the clip wrongly."""
    clip = _clip(tmp_path)
    Path(clip[1]).write_bytes(b"from before")
    assert nm.normalize(*clip, "sdr_bt709", info=HLG) == clip[1]
    assert encodes.ran == ["phone_converted.mp4"] and Path(clip[1]).read_bytes() == b"converted"


def test_a_process_that_dies_lets_go(tmp_path, encodes):
    clip = _clip(tmp_path)
    assert not nm.being_converted(clip[1])
    other = subprocess.Popen([sys.executable, "-c", HOLDER, clip[1]], cwd=REPO_ROOT, stdout=subprocess.PIPE, text=True)
    try:
        assert other.stdout.readline().strip() == "has it"
        assert nm.being_converted(clip[1]) and not nm.being_converted(clip[0])
    finally:
        other.kill()
        other.wait()
    assert nm.normalize(*clip, "sdr_bt709", info=HLG) == clip[1] and encodes.ran == ["phone_converted.mp4"]


def test_without_a_place_for_locks_conversions_run_as_they_come(tmp_path, encodes, monkeypatch):
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path / "no-folder.txt"))
    (tmp_path / "no-folder.txt").write_text("a file")
    clip = _clip(tmp_path)
    assert _convert_at_once(clip, clip) == [clip[1]] * 2 and len(encodes.ran) == 2
    assert not nm.being_converted(clip[1])


# --------------------------------------------------------------------------- serve's conversion in the background


@pytest.mark.parametrize("made", [True, False], ids=["the export makes it", "the export is stopped"])
def test_serves_conversion_waits_for_an_exports(tmp_path, encodes, made):
    """It waits on the event loop, not in a thread, so that serve can stop, and what is there by then is not made twice."""
    src, out = _clip(tmp_path)
    export = subprocess.Popen([sys.executable, "-c", HOLDER, out], cwd=REPO_ROOT, stdout=subprocess.PIPE, text=True)
    assert export.stdout.readline().strip() == "has it"

    async def serve():
        job = create_job("normalize")
        task = asyncio.create_task(steps_mod.run_normalize_job(job, src, "sdr_bt709", out=out))
        threads = threading.active_count()
        for _ in range(8):
            await asyncio.sleep(0.2)
            assert not task.done() and encodes.ran == [] and threading.active_count() == threads
        if made:
            Path(out).write_bytes(b"the export's")
        export.kill()
        export.wait()
        await asyncio.wait_for(task, 20)
        return get_job(job)

    try:
        job = asyncio.run(serve())
    finally:
        export.kill()
        export.wait()
    assert job["status"] == "done" and job["result"]["path"] == out
    assert Path(out).read_bytes() == (b"the export's" if made else b"converted")
    assert encodes.ran == ([] if made else ["phone_converted.mp4"])


@pytest.mark.parametrize("newer", ["the file", "the clip"])
def test_serve_does_not_convert_a_clip_an_export_has_converted(tmp_path, encodes, newer):
    src, out = _clip(tmp_path)
    Path(out).write_bytes(b"the export's")
    later = time.time() + 60        # a file older than its clip was made from what was there under that name before
    os.utime(out if newer == "the file" else src, (later, later))
    job = create_job("normalize")
    asyncio.run(steps_mod.run_normalize_job(job, src, "sdr_bt709", out=out))
    assert get_job(job)["status"] == "done" and get_job(job)["result"]["path"] == out
    assert encodes.ran == ([] if newer == "the file" else ["phone_converted.mp4"])
