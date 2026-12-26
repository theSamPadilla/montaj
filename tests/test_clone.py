"""A clip brought into a project is cloned where the disk can (lib/clone.py), and is the copy it always was.

The rules run on every OS with a stand-in for clonefile(2), and on macOS with the real one too.
"""
import asyncio
import ctypes
import errno
import os
import shutil
import stat
import subprocess
import sys
import threading
import time
import types
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from starlette.testclient import TestClient

import lib.clone as clone
import lib.disk_space as disk_space
import lib.ingest as ingest_mod
import project.init as init_mod
import serve.routes.files as files_mod
import serve.save_media as save_media
import serve.server as server_mod
from lib.converted import stem_is_taken
from serve.server import app

on_a_mac = pytest.mark.skipif(sys.platform != "darwin", reason="clonefile is macOS only")


def _new_project(src, folder):
    return init_mod._copy_into_workspace(str(src), str(folder), "clip")


def _added_clip(src, folder):
    return ingest_mod._stage_into_project(str(src), str(folder), "clip")


both = pytest.mark.parametrize("bring_in", [_new_project, _added_clip])


class _Clones:
    """Counts the clones. Without `real`, clonefile(2) for any OS: refuses a name that exists, writes through a
    dangling link as the real one does, or fails with `error` having made nothing."""

    def __init__(self, real=None, error=None):
        self.real, self.error, self.made = real, error, 0

    def __call__(self, src, dest, flags):
        if self.real:
            result = self.real(src, dest, flags)
        elif self.error or os.path.exists(dest):
            ctypes.set_errno(self.error or errno.EEXIST)
            result = -1
        else:
            shutil.copyfile(os.fsdecode(src), os.fsdecode(dest))
            shutil.copystat(os.fsdecode(src), os.fsdecode(dest))
            result = 0
        self.made += result == 0
        return result


@pytest.fixture(params=["stand-in", pytest.param("clonefile", marks=on_a_mac)])
def cloning(request, monkeypatch):
    fn = _Clones(clone._clonefile_fn() if request.param == "clonefile" else None)
    monkeypatch.setattr(clone, "_clonefile_fn", lambda: fn)
    return fn


@pytest.fixture
def settled(monkeypatch):
    """The files a test has just written count as written an hour ago."""
    now = time.time
    monkeypatch.setattr(clone, "time", types.SimpleNamespace(time=lambda: now() + 3600))


@pytest.fixture
def copies(monkeypatch):
    """The names of the files that were copied, not cloned."""
    made, real = [], shutil.copy2

    def copy2(src, dest, **k):
        made.append(os.path.basename(src))
        return real(src, dest, **k)
    monkeypatch.setattr(shutil, "copy2", copy2)
    return made


@pytest.fixture
def folder(tmp_path):
    p = tmp_path / "project"
    p.mkdir()
    return p


def _clip(tmp_path, name="clip.mov", body=b"footage" * 999):
    p = tmp_path / "card" / name
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(body)
    return p


def _free(monkeypatch, free):
    monkeypatch.setattr(shutil, "disk_usage", lambda _p: types.SimpleNamespace(total=10 ** 12, used=0, free=free))


# --- what a real clone is and keeps -----------------------------------------------------------------------------------

@on_a_mac
@both
@pytest.mark.parametrize("changed", ["original", "project's"])
@pytest.mark.parametrize("how", ["written into", "cut short", "deleted"])
def test_changing_one_of_the_two_leaves_the_other_whole(tmp_path, folder, copies, settled, bring_in, changed, how):
    src = _clip(tmp_path, body=os.urandom(3 << 20))
    before = src.read_bytes()
    dest = Path(bring_in(src, folder))
    assert copies == [], "cloned"
    assert dest.read_bytes() == before
    assert not dest.is_symlink() and dest.stat().st_nlink == 1 and dest.stat().st_ino != src.stat().st_ino, "a file of its own"
    touched, other = (src, dest) if changed == "original" else (dest, src)
    if how == "deleted":
        touched.unlink()
    else:
        with open(touched, "r+b") as f:
            f.write(b"something else") if how == "written into" else f.truncate(5)
    assert other.read_bytes() == before


@on_a_mac
@both
@pytest.mark.parametrize("mode", [0o644, 0o444, 0o600])
def test_a_clone_has_what_a_copy_has(tmp_path, folder, copies, settled, bring_in, mode):
    src = _clip(tmp_path)
    for mark, value in (("com.apple.quarantine", "0081;65e0a3b2;Safari;"), ("com.apple.metadata:com_apple_backup_excludeItem", "com.apple.backupd"), ("user.mark", "x")):
        subprocess.run(["/usr/bin/xattr", "-w", mark, value, str(src)], check=True)
    os.chflags(src, stat.UF_HIDDEN)
    src.chmod(mode)
    os.utime(src, ns=(1_600_000_000_123_456_789, 1_500_000_000_987_654_321))
    by_copy2 = tmp_path / "by-copy2.mov"
    shutil.copy2(src, by_copy2)
    copies.clear()

    dest = Path(bring_in(src, folder))

    def xattr(*a):
        return subprocess.run(["/usr/bin/xattr", *map(str, a)], capture_output=True, text=True, check=True).stdout.splitlines()

    def kept(p):
        st = p.stat()
        return oct(st.st_mode), st.st_mtime_ns, st.st_flags, st.st_uid, st.st_gid, xattr(p)
    assert copies == [], "cloned"
    assert kept(dest) == kept(by_copy2)
    assert dest.stat().st_mtime_ns == 1_500_000_000_987_654_321 and "user.mark" in kept(src)[-1]
    # copy2 writes this one anew on newer systems, so its content is compared with the original's
    assert xattr("-p", "com.apple.quarantine", dest) == ["0081;65e0a3b2;Safari;"]
    dest.unlink()       # a read-only clip leaves the project as easily


@on_a_mac
@both
def test_a_locked_original_is_copied(tmp_path, folder, copies, settled, bring_in):
    src = _clip(tmp_path)
    os.chflags(src, stat.UF_IMMUTABLE)
    try:
        dest = Path(bring_in(src, folder))
        assert copies == ["clip.mov"] and dest.read_bytes() == src.read_bytes()
    finally:
        for p in (src, *folder.iterdir()):
            os.chflags(p, 0)


# --- what is cloned, and what is copied as before ---------------------------------------------------------------------

@both
def test_a_clip_is_cloned_not_copied(tmp_path, folder, cloning, copies, settled, bring_in):
    src = _clip(tmp_path)
    os.utime(src, (1_500_000_000, 1_500_000_000))
    dest = bring_in(src, folder)
    assert dest == str(folder / "clip.mov") and cloning.made == 1 and copies == []
    assert Path(dest).read_bytes() == src.read_bytes() and os.stat(dest).st_mtime_ns == src.stat().st_mtime_ns
    assert os.listdir(folder) == ["clip.mov"]


@both
@pytest.mark.parametrize("ago, cloned", [(0, 0), (5, 0), (30, 1), (-86400, 1)], ids=["now", "5 s ago", "30 s ago", "tomorrow"])
def test_a_file_that_may_still_be_being_written_is_copied(tmp_path, folder, cloning, copies, bring_in, ago, cloned):
    src = _clip(tmp_path)
    written = time.time() - ago
    os.utime(src, (written, written))       # which changes the file now, as a new name or a tag does, but writes nothing
    dest = bring_in(src, folder)
    assert cloning.made == cloned and copies == ["clip.mov"] * (1 - cloned)
    assert Path(dest).read_bytes() == src.read_bytes()


@both
@pytest.mark.parametrize("flag", [0x2, 0x20, 0x40000000], ids=["locked", "compressed", "only in the cloud"])
def test_a_file_with_a_flag_that_changes_what_it_is_gets_copied(tmp_path, folder, cloning, copies, settled, monkeypatch, bring_in, flag):
    src, real = _clip(tmp_path), os.stat

    def flagged(path, *a, **k):
        st = real(path, *a, **k)
        if path != str(src):
            return st
        return types.SimpleNamespace(st_mode=st.st_mode, st_mtime=st.st_mtime, st_flags=flag)
    monkeypatch.setattr(clone, "os", types.SimpleNamespace(**{**vars(os), "stat": flagged}))
    dest = bring_in(src, folder)
    assert cloning.made == 0 and copies == ["clip.mov"] and Path(dest).read_bytes() == src.read_bytes()


@both
@pytest.mark.parametrize("error", [errno.EXDEV, errno.ENOTSUP, errno.EPERM, errno.ENOSPC, errno.EIO], ids=errno.errorcode.get)
def test_where_the_disk_cannot_clone_it_is_copied(tmp_path, folder, copies, settled, monkeypatch, bring_in, error):
    monkeypatch.setattr(clone, "_clonefile_fn", lambda: _Clones(error=error))
    src = _clip(tmp_path)
    dest = bring_in(src, folder)
    assert copies == ["clip.mov"] and dest == str(folder / "clip.mov") and Path(dest).read_bytes() == src.read_bytes()
    assert os.listdir(folder) == ["clip.mov"]


@both
def test_a_system_without_clones_is_asked_nothing_more(tmp_path, folder, copies, monkeypatch, bring_in):
    monkeypatch.setattr(clone, "_clonefile_fn", lambda: None)
    monkeypatch.setattr(clone, "os", None)
    src = _clip(tmp_path)
    assert Path(bring_in(src, folder)).read_bytes() == src.read_bytes() and copies == ["clip.mov"]


@both
@pytest.mark.parametrize("fails", ["_drop_attributes", "copystat", "replace"])
def test_a_clone_that_cannot_be_finished_goes_and_the_file_is_copied(tmp_path, folder, cloning, copies, settled, monkeypatch, bring_in, fails):
    def no(*_a):
        raise PermissionError(errno.EPERM, "no")
    if fails == "replace":
        monkeypatch.setattr(clone, "os", types.SimpleNamespace(**{**vars(os), "replace": no}))
    elif fails == "copystat":
        monkeypatch.setattr(clone, "shutil", types.SimpleNamespace(copystat=no))
    else:
        monkeypatch.setattr(clone, fails, no)
    src = _clip(tmp_path)
    dest = bring_in(src, folder)
    assert cloning.made == 1 and copies == ["clip.mov"]
    assert os.listdir(folder) == ["clip.mov"] and Path(dest).read_bytes() == src.read_bytes()


@both
@pytest.mark.parametrize("when", ["_drop_attributes", "replace"])
def test_an_import_stopped_part_way_leaves_nothing(tmp_path, folder, cloning, settled, monkeypatch, bring_in, when):
    there = []

    def stop(*_a):
        there.extend(os.listdir(folder))
        raise SystemExit(143)
    if when == "replace":
        monkeypatch.setattr(clone, "os", types.SimpleNamespace(**{**vars(os), "replace": stop}))
    else:
        monkeypatch.setattr(clone, when, stop)
    with pytest.raises(SystemExit):
        bring_in(_clip(tmp_path), folder)
    assert len(there) == (2 if when == "replace" else 1) and os.listdir(folder) == []


@both
def test_an_original_that_is_gone_fails_as_a_copy_does(tmp_path, folder, cloning, settled, bring_in):
    with pytest.raises(FileNotFoundError):
        bring_in(tmp_path / "gone.mov", folder)
    assert os.listdir(folder) == []


def test_what_a_crash_leaves_is_swept_when_the_project_is_opened(folder, monkeypatch):
    left = Path(clone._temp_name(str(folder)))
    for p in (left, folder / "clip.mov", folder / ".mine"):
        p.write_bytes(b"x")
    save_media.sweep_stale_temps(folder)
    assert len(os.listdir(folder)) == 3, "it may be an import that is running"
    monkeypatch.setattr(save_media, "_now", lambda: time.time() + 2 * save_media.STALE_TEMP_SECONDS)
    save_media.sweep_stale_temps(folder)
    assert sorted(os.listdir(folder)) == [".mine", "clip.mov"]


def test_what_a_crash_leaves_outside_the_projects_is_swept_as_serve_starts(tmp_path, monkeypatch):
    """A new project's clips are cloned on trial in the workspace itself, an upload into `_uploads/`."""
    workspace = tmp_path / "workspace"
    folders = (workspace, workspace / "_uploads", workspace / "a project")
    for folder in folders:
        folder.mkdir()
        for name in (os.path.basename(clone._temp_name("")), "clip.mov", ".mine", ".copied.json.1.tmp", "project.json.1.tmp"):
            (folder / name).write_bytes(b"x")
    monkeypatch.setattr(server_mod, "resolve_workspace", lambda: workspace)
    monkeypatch.setattr(server_mod, "HEADLESS", True)
    monkeypatch.setattr(server_mod.lockfile, "_lockfile_path", lambda: tmp_path / "serve.json")
    for watcher in ("ProjectWatcher", "GlobalOverlayWatcher"):
        monkeypatch.setattr(server_mod, watcher, MagicMock())

    async def serve():
        async with server_mod.lifespan(app):
            pass

    def files_left():
        asyncio.run(serve())    # ends once its threads have
        return [len([f for f in folder.iterdir() if f.is_file()]) for folder in folders]
    assert files_left() == [5, 5, 5], "an upload may be running"
    monkeypatch.setattr(save_media, "_now", lambda: time.time() + 2 * save_media.STALE_TEMP_SECONDS)
    assert files_left() == [4, 4, 5]
    assert not list(workspace.glob(".copying-*")) + list(workspace.glob("_uploads/.copying-*"))


# --- names ------------------------------------------------------------------------------------------------------------

NAMES = ("clip.mov", "clip.mp4", "CLIP.MOV", "dusk.mp4", "Größe 1.mov", "noon.mov")


def _a_stem_each(folder):
    return not any(stem_is_taken(folder, n, in_place=True) for n in os.listdir(folder))


@both
def test_a_clone_gets_the_name_a_copy_gets(tmp_path, cloning, copies, settled, monkeypatch, bring_in):
    names = {}
    for way in ("cloned", "copied"):
        there = tmp_path / way
        there.mkdir()
        (there / "clip.mov").write_bytes(b"there before")
        (there / "dusk.mp4").symlink_to(tmp_path / "nowhere.mp4")
        (there / "noon_normalized_sdr_bt709.mp4").write_bytes(b"made from a noon.mov that is gone")
        if way == "copied":
            monkeypatch.setattr(clone, "_clonefile_fn", lambda: None)
        names[way] = [os.path.basename(bring_in(_clip(tmp_path, n), there)) for n in NAMES]
        assert (there / "clip.mov").read_bytes() == b"there before"
        assert not (tmp_path / "nowhere.mp4").exists(), "never written through a link"
        assert len(os.listdir(there)) == 9 and _a_stem_each(there)
    assert names["cloned"] == names["copied"]
    assert names["cloned"][:5] == ["clip_clip2.mov", "clip_clip3.mp4", "CLIP_clip4.MOV", "dusk_clip2.mp4", "Größe 1.mov"]
    assert cloning.made == 6 and len(copies) == 6


@both
def test_imports_of_one_name_at_once_each_get_a_file(tmp_path, folder, cloning, copies, settled, bring_in):
    clips = [_clip(tmp_path / str(i), ("GX01.MP4", "GX01.MOV")[i % 2], bytes([i]) * 5000) for i in range(12)]
    start, made = threading.Barrier(len(clips)), {}

    def run(src):
        start.wait(10)
        made[src] = bring_in(src, folder)
    threads = [threading.Thread(target=run, args=(c,)) for c in clips]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    assert copies == [] and len(made) == 12
    assert all(Path(dest).read_bytes() == src.read_bytes() for src, dest in made.items())
    assert len(os.listdir(folder)) == 12 and _a_stem_each(folder)


# --- room on the disk -------------------------------------------------------------------------------------------------

def test_an_added_clip_that_is_cloned_needs_no_room(tmp_path, folder, cloning, copies, settled, monkeypatch):
    _free(monkeypatch, 100)
    assert Path(_added_clip(_clip(tmp_path), folder)).stat().st_size == 7 * 999 and copies == []


def test_an_added_clip_that_is_copied_still_has_to_fit(tmp_path, folder, copies, settled, monkeypatch):
    monkeypatch.setattr(clone, "_clonefile_fn", lambda: _Clones(error=errno.EXDEV))
    _free(monkeypatch, 100)
    with pytest.raises(disk_space.DiskFull):
        _added_clip(_clip(tmp_path), folder)
    assert os.listdir(folder) == [] and copies == []


@pytest.fixture
def ws(tmp_path, monkeypatch):
    w = (tmp_path / "ws").resolve()
    (w / "_uploads").mkdir(parents=True)
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(w))
    return w


def _create(monkeypatch, *files):
    """`montaj init` in this process, with the files as assets; its exit code."""
    monkeypatch.setattr(sys, "argv", ["init.py", "--prompt", "p", "--workflow", "overlays", "--name", "new", "--assets", *map(str, files)])
    try:
        init_mod.main()
    except SystemExit as e:
        return e.code or 0
    return 0


def _projects(ws):
    return sorted(p.name for p in ws.iterdir() if p.name != "_uploads")


def test_a_new_project_clones_its_uploads_and_then_removes_them(ws, cloning, copies, monkeypatch):
    upload = ws / "_uploads" / "clip.mov"
    upload.write_bytes(b"just now")         # montaj wrote it, and had finished before it said so
    _free(monkeypatch, 1)                   # and it needs no room
    assert _create(monkeypatch, upload) == 0
    [project] = _projects(ws)
    assert copies == [] and (ws / project / "clip.mov").read_bytes() == b"just now"
    assert os.listdir(ws / "_uploads") == []


def test_a_new_project_copies_a_chosen_file_that_may_still_be_being_written(ws, cloning, copies, monkeypatch):
    chosen, upload = ws / "other" / "chosen.mov", ws / "_uploads" / "clip.mov"
    chosen.parent.mkdir()
    chosen.write_bytes(b"in another project, just now")
    upload.write_bytes(b"just now")
    assert _create(monkeypatch, chosen, upload) == 0
    assert copies == ["chosen.mov"] and cloning.made == 1
    [project] = set(_projects(ws)) - {"other"}
    assert (ws / project / "chosen.mov").read_bytes() == chosen.read_bytes() == b"in another project, just now"


def test_a_new_project_still_refuses_what_it_has_to_copy(ws, tmp_path, copies, monkeypatch, capsys):
    here, elsewhere = ws / "_uploads" / "here.mov", _clip(tmp_path, "elsewhere.mov", b"x" * 5000)
    here.write_bytes(b"y" * 7000)
    fn = _Clones()
    monkeypatch.setattr(clone, "_clonefile_fn", lambda: lambda s, d, f: fn(s, d, f) if os.path.basename(s) == b"here.mov" else -1)
    _free(monkeypatch, 4999)
    assert _create(monkeypatch, here, elsewhere) == 1
    err = capsys.readouterr().err
    assert '"error": "disk_full"' in err and '"needed": 5000' in err
    assert _projects(ws) == [] and copies == [], "refused before anything is written"
    assert os.listdir(ws / "_uploads") == ["here.mov"]
    _free(monkeypatch, 5000)
    assert _create(monkeypatch, here, elsewhere) == 0 and copies == ["elsewhere.mov"]


def test_a_creation_that_fails_after_the_clone_leaves_the_upload(ws, cloning, copies, monkeypatch):
    upload = ws / "_uploads" / "clip.mov"
    upload.write_bytes(b"the only one")
    real, there = init_mod._read_project_type, []

    def then_fail(workflow):                # its second read comes when every file is in the project
        there.append(len(list(ws.glob("*/clip.mov"))))
        if len(there) == 2:
            raise RuntimeError("no")
        return real(workflow)
    monkeypatch.setattr(init_mod, "_read_project_type", then_fail)
    with pytest.raises(RuntimeError):
        _create(monkeypatch, upload)
    assert there == [1, 2] and cloning.made == 1 and copies == [], "the project had it"
    assert upload.read_bytes() == b"the only one" and _projects(ws) == []


# --- an upload: the framework has it in a temp file without a name ----------------------------------------------------

MB = 1 << 20


@pytest.fixture
def client(ws):
    with TestClient(app, raise_server_exceptions=False) as c:
        yield c


@pytest.fixture
def writes(monkeypatch):
    """How often an upload's file is written to by the route itself."""
    made = []

    class Counted:
        def __init__(self, f):
            self.f = f

        def write(self, data):
            made.append(len(data))
            return self.f.write(data)

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            self.f.close()
    monkeypatch.setattr(files_mod, "open", lambda path, mode: Counted(open(path, mode)), raising=False)
    return made


not_on_windows = pytest.mark.skipif(os.name == "nt", reason="no clones there, and an open file cannot be replaced")


@pytest.fixture(params=[pytest.param("stand-in", marks=not_on_windows), pytest.param("fclonefileat", marks=on_a_mac)])
def cloning_open_files(request, monkeypatch):
    made, real = [], clone._try_clone_open

    def try_clone_open(fd, dest):
        if request.param == "stand-in":
            size = os.fstat(fd).st_size
            with open(dest, "xb") as f:
                f.write(_read_all(fd, size))
            os.chmod(dest, 0o600)
        elif not real(fd, dest):
            return False
        made.append(dest)
        return True
    monkeypatch.setattr(clone, "_try_clone_open", try_clone_open)
    if request.param == "stand-in":
        monkeypatch.setattr(clone, "_clonefile_fn", lambda: _Clones())
    return made


def _read_all(fd, size):
    at = os.lseek(fd, 0, os.SEEK_CUR)
    os.lseek(fd, 0, os.SEEK_SET)
    body = b""
    while len(body) < size:
        body += os.read(fd, size - len(body))
    os.lseek(fd, at, os.SEEK_SET)
    return body


def _upload(client, body, name="clip.mov", to="/api/upload"):
    r = client.post(to, files={"file": (name, body)})
    assert r.status_code == 200, r.text
    return Path(r.json()["path"])


@pytest.mark.parametrize("size, cloned", [(0, 0), (5, 0), (MB, 0), (MB + 1, 1), (3 * MB + 7, 1)])
def test_a_big_upload_is_not_written_a_second_time(ws, client, cloning_open_files, writes, size, cloned):
    body = os.urandom(size)
    path = _upload(client, body)
    assert path.read_bytes() == body and path == ws / "_uploads" / "clip.mov"
    assert len(cloning_open_files) == cloned and sum(writes) == size * (1 - cloned)
    plain = ws / "plain"
    plain.write_bytes(b"")
    assert path.stat().st_mode == plain.stat().st_mode and path.stat().st_nlink == 1
    assert abs(path.stat().st_mtime - time.time()) < 60
    assert os.listdir(ws / "_uploads") == ["clip.mov"]


def test_a_clip_dropped_into_a_project_neither(ws, client, cloning_open_files, writes):
    (ws / "p").mkdir()
    (ws / "p" / "project.json").write_text('{"id": "p-1", "version": "0.2", "tracks": []}')
    body = os.urandom(2 * MB)
    paths = [_upload(client, body, to="/api/projects/p-1/upload-asset") for _ in range(2)]
    assert [p.name for p in paths] == ["clip.mov", "clip_1.mov"] and all(p.read_bytes() == body for p in paths)
    assert len(cloning_open_files) == 2 and writes == []
    assert sorted(os.listdir(ws / "p")) == ["clip.mov", "clip_1.mov", "project.json"]


@pytest.mark.parametrize("how", ["no clones here", "it fails", "it is too short", "it cannot take its place"])
def test_an_upload_that_cannot_be_cloned_is_written_as_before(ws, client, writes, monkeypatch, how):
    def try_clone_open(fd, dest):
        if how == "it fails":
            return False
        Path(dest).write_bytes(b"short" if how == "it is too short" else _read_all(fd, os.fstat(fd).st_size))
        return True

    def no(*_a):
        raise PermissionError(errno.EPERM, "no")
    monkeypatch.setattr(clone, "_clonefile_fn", lambda: None if how == "no clones here" else _Clones())
    monkeypatch.setattr(clone, "_try_clone_open", try_clone_open)
    if how == "it cannot take its place":
        monkeypatch.setattr(clone, "os", types.SimpleNamespace(**{**vars(os), "replace": no}))
    body = os.urandom(2 * MB + 3)
    path = _upload(client, body)
    assert path.read_bytes() == body and sum(writes) == len(body)
    assert os.listdir(ws / "_uploads") == ["clip.mov"]


def test_uploads_of_one_name_at_once_each_get_a_file(ws, client, cloning_open_files):
    bodies = [bytes([i]) * (MB + 1 + i) for i in range(8)]
    made = {}
    threads = [threading.Thread(target=lambda b=b: made.__setitem__(b[:1], _upload(client, b, ("clip.mov", "CLIP.MP4")[b[0] % 2]))) for b in bodies]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)
    assert len(set(made.values())) == 8 and len(cloning_open_files) == 8
    assert all(made[b[:1]].read_bytes() == b for b in bodies)
    assert len(os.listdir(ws / "_uploads")) == 8 and _a_stem_each(ws / "_uploads")
