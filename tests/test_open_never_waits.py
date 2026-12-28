"""An open answers within a moment, however long the footage takes to measure (a project of many 4K clips on a busy
Windows PC took 50 to 110 seconds a read, and each retry started the measuring again)."""
import asyncio
import json
import time

import pytest

import serve.routes.projects as projects_mod

PID = "77777777-7777-4777-8777-777777777778"


@pytest.fixture
def project_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(projects_mod, "OPEN_HEAL_WAIT_S", 0.05)
    projects_mod._open_heals.clear()
    (tmp_path / "project.json").write_text(json.dumps(
        {"id": PID, "version": "0.2", "name": "before", "status": "pending", "settings": {},
         "tracks": [{"id": "trk-0", "items": []}]}))
    yield tmp_path
    projects_mod._open_heals.clear()


def _slow_pass(monkeypatch, gate_box, calls):
    async def heal(project_id, project_dir, project, broadcaster=None):
        calls.append(project_id)
        gate_box.setdefault("gate", asyncio.Event())
        await gate_box["gate"].wait()
        return {**project, "healed": True}
    monkeypatch.setattr(projects_mod, "migrate_project_look", heal)


def test_a_slow_pass_does_not_hold_the_answer_and_goes_on(project_dir, monkeypatch):
    box, calls = {}, []
    _slow_pass(monkeypatch, box, calls)

    async def run():
        t = time.monotonic()
        body = await projects_mod._open_project(PID, None, project_dir, {})
        took = time.monotonic() - t
        task = projects_mod._open_heals[str(project_dir)]
        assert not task.done()
        box["gate"].set()
        assert (await task)["healed"] is True
        return body, took

    body, took = asyncio.run(run())
    assert body["name"] == "before" and "healed" not in body
    assert took < 1
    assert projects_mod._open_heals == {}


def test_opens_that_overlap_share_one_pass_and_see_the_latest_save(project_dir, monkeypatch):
    box, calls = {}, []
    _slow_pass(monkeypatch, box, calls)

    async def run():
        await projects_mod._open_project(PID, None, project_dir, {})
        doc = json.loads((project_dir / "project.json").read_text())
        (project_dir / "project.json").write_text(json.dumps({**doc, "name": "saved since"}))
        second = asyncio.create_task(projects_mod._open_project(PID, None, project_dir, {}))
        await asyncio.sleep(0)
        box["gate"].set()
        return await second

    assert asyncio.run(run())["name"] == "saved since"
    assert calls == [PID]


def test_an_open_that_goes_away_leaves_the_pass_running(project_dir, monkeypatch):
    box, calls = {}, []
    _slow_pass(monkeypatch, box, calls)
    monkeypatch.setattr(projects_mod, "OPEN_HEAL_WAIT_S", 30)

    async def run():
        first = asyncio.create_task(projects_mod._open_project(PID, None, project_dir, {}))
        while not calls:
            await asyncio.sleep(0)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        task = projects_mod._open_heals[str(project_dir)]
        box["gate"].set()
        return await task

    assert asyncio.run(run())["healed"] is True


def test_a_quick_pass_is_in_the_answer_and_the_next_open_runs_its_own(project_dir, monkeypatch):
    calls = []

    async def heal(project_id, project_dir, project, broadcaster=None):
        calls.append(project_id)
        return {**project, "healed": True}
    monkeypatch.setattr(projects_mod, "migrate_project_look", heal)

    async def run():
        return [await projects_mod._open_project(PID, None, project_dir, {}) for _ in range(2)]

    assert [b["healed"] for b in asyncio.run(run())] == [True, True]
    assert calls == [PID, PID]


def _busy(*_a, **_k):
    e = PermissionError(13, "in use")
    e.winerror = 32
    raise e


def test_a_read_that_windows_refuses_is_asked_again(project_dir, monkeypatch):
    from pathlib import Path
    box, calls = {}, []
    _slow_pass(monkeypatch, box, calls)
    real, reads = Path.read_text, []

    def read(self, *a, **k):
        if self.name == "project.json":
            reads.append(1)
            if len(reads) == 2:
                _busy()
        return real(self, *a, **k)

    async def run():
        monkeypatch.setattr(projects_mod, "OPEN_HEAL_WAIT_S", 0.3)
        monkeypatch.setattr(Path, "read_text", read)
        first = asyncio.create_task(projects_mod._open_project(PID, None, project_dir, {}))
        while not calls:
            await asyncio.sleep(0)
        doc = json.loads((project_dir / "project.json").read_bytes())
        (project_dir / "project.json").write_text(json.dumps({**doc, "name": "saved since"}))
        body, asked = await first, len(reads)
        box["gate"].set()
        return body, asked

    body, asked = asyncio.run(run())
    assert body["name"] == "saved since"
    assert asked == 3       # at the start, the refused one, and once more


@pytest.fixture
def workspace(project_dir, tmp_path_factory, monkeypatch):
    """The project in a workspace of its own, with a clip in it."""
    root = tmp_path_factory.mktemp("workspace")
    folder = root / "film"
    project_dir.rename(folder)
    (folder / "clip.mov").write_bytes(b"clip")
    monkeypatch.setattr(projects_mod, "resolve_workspace", lambda: root)
    monkeypatch.setattr(projects_mod, "get_project_dir", lambda _id: folder)
    projects_mod._look_migration_queue.clear()
    yield folder
    projects_mod._look_migration_queue.clear()
    project_dir.mkdir(exist_ok=True)


def test_a_project_in_use_stays_whole_and_the_answer_says_so(workspace, monkeypatch):
    from fastapi import HTTPException
    monkeypatch.setattr(projects_mod, "_IN_USE_WAIT_S", 0.6)
    monkeypatch.setattr(projects_mod.os, "rename", _busy)
    with pytest.raises(HTTPException) as e:
        asyncio.run(projects_mod.delete_project(PID))
    assert e.value.status_code == 500 and e.value.detail["error"] == "delete_failed"
    assert "in use" in e.value.detail["message"]
    assert sorted(p.name for p in workspace.iterdir()) == ["clip.mov", "project.json"]


def test_a_file_that_is_let_go_in_time_does_not_fail_the_delete(workspace, monkeypatch):
    real, tries = projects_mod.os.rename, []

    def rename(*a, **k):
        tries.append(1)
        return _busy() if len(tries) < 3 else real(*a, **k)
    monkeypatch.setattr(projects_mod.os, "rename", rename)
    assert asyncio.run(projects_mod.delete_project(PID)).status_code == 204
    assert not workspace.exists() and len(tries) == 3


def test_a_delete_ends_the_pass_and_the_encodes_of_its_clips_only(workspace, monkeypatch, tmp_path_factory):
    import sys
    from lib import common, normalize
    monkeypatch.setattr(common, "LOOK_S", 0.1)
    box, calls, ended = {}, [], []
    _slow_pass(monkeypatch, box, calls)
    clip, out = str(workspace / "clip.mov"), str(workspace / "clip_out.mp4")
    elsewhere = str(tmp_path_factory.mktemp("elsewhere") / "shared.mov")

    async def encode(unit):
        def work():
            cmd = [sys.executable, "-c", "import time; time.sleep(60)"]
            try:
                normalize._run_atomic_encode(cmd, normalize._tmp_for(unit.out), unit.out, label="test")
            except BaseException as e:
                ended.append((unit.out, type(e).__name__))
                raise
        await asyncio.to_thread(work)
    monkeypatch.setattr(projects_mod, "_run_look_migration_unit", encode)

    def unit(src, dest, *targets):
        u = projects_mod._LookMigrationUnit("proxy", src, dest, "sdr_bt709")
        u.targets.extend((pid, folder, "proxySrc", "c", src, None) for pid, folder in targets)
        return u

    async def run():
        await projects_mod._open_project(PID, None, workspace, {})
        heal = projects_mod._open_heals[str(workspace)]
        projects_mod._look_migration_enqueue(unit(clip, out, (PID, str(workspace))))
        while projects_mod._look_migration_current is None:
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.3)
        mine = unit(elsewhere, elsewhere + ".1.mp4", (PID, str(workspace)))
        shared = unit(elsewhere, elsewhere + ".2.mp4", (PID, str(workspace)), ("other", "/other"))
        projects_mod._look_migration_queue.extend([mine, shared])
        started = []

        async def noted(u):
            started.append(u)
        monkeypatch.setattr(projects_mod, "_run_look_migration_unit", noted)
        answer = await projects_mod.delete_project(PID)
        worker = projects_mod._look_migration_worker
        if worker is not None:
            await worker
        return answer, heal, started, shared

    answer, heal, started, shared = asyncio.run(run())
    assert answer.status_code == 204 and not workspace.exists()
    assert heal.cancelled()
    assert ended == [(out, "EncodeStopped")]
    assert started == [shared] and [t[0] for t in shared.targets] == ["other"]
    assert not normalize.os.path.exists(normalize._stop_mark(out))


def test_a_mark_that_a_killed_serve_left_stops_nothing(tmp_path):
    import os
    from lib import normalize
    out = str(tmp_path / "out.mp4")
    with normalize.stopped_encodes([out]):
        mark = normalize._stop_mark(out)
        assert normalize._is_stopped(mark)
        os.utime(mark, (time.time() - 3600,) * 2)
        assert not normalize._is_stopped(mark)
    assert not normalize._is_stopped(mark)


def test_back_to_setup_refused_puts_the_clips_back(workspace, monkeypatch):
    from fastapi import HTTPException
    clip = workspace / "clip.mov"
    doc = json.loads((workspace / "project.json").read_text())
    doc["tracks"][0]["items"] = [{"id": "c", "type": "video", "src": str(clip), "start": 0, "end": 1}]
    (workspace / "project.json").write_text(json.dumps(doc))
    seen = []

    def rename(src, dst, *a, **k):
        if str(src) == str(workspace):
            seen.append(clip.exists())
            _busy()
        return real(src, dst, *a, **k)
    real = projects_mod.os.rename
    monkeypatch.setattr(projects_mod, "_IN_USE_WAIT_S", 0)
    monkeypatch.setattr(projects_mod.os, "rename", rename)
    with pytest.raises(HTTPException):
        asyncio.run(projects_mod.delete_project(PID, preserve_assets=True))
    assert seen == [False], "the clip had been moved out by then"
    assert clip.read_bytes() == b"clip"
    assert not list((workspace.parent / "_uploads").glob("*.mov"))


def test_a_workspace_without_room_for_the_move_is_not_called_in_use(workspace, monkeypatch):
    from fastapi import HTTPException
    clip = workspace / "clip.mov"
    doc = json.loads((workspace / "project.json").read_text())
    doc["tracks"][0]["items"] = [{"id": "c", "type": "video", "src": str(clip), "start": 0, "end": 1}]
    (workspace / "project.json").write_text(json.dumps(doc))
    (workspace.parent / projects_mod.DELETING_DIR).write_text("a file in its place")
    with pytest.raises(HTTPException) as e:
        asyncio.run(projects_mod.delete_project(PID, preserve_assets=True))
    assert "in use" not in e.value.detail["message"]
    assert (workspace / "project.json").is_file()
    assert clip.read_bytes() == b"clip"


def test_back_to_setup_refused_keeps_originals_and_reference_pictures(workspace, monkeypatch):
    """A converted clip is named by its converted file, while the original beside it is what was moved."""
    from fastapi import HTTPException
    converted = workspace / "clip_normalized_sdr_bt709.mp4"
    converted.write_bytes(b"converted")
    (workspace / "ref.png").write_bytes(b"picture")
    (workspace / "style.mp4").write_bytes(b"style")
    doc = json.loads((workspace / "project.json").read_text())
    doc["tracks"][0]["items"] = [{"id": "c", "type": "video", "src": str(converted), "start": 0, "end": 1}]
    doc["storyboard"] = {"imageRefs": [{"refImages": [str(workspace / "ref.png")]}],
                         "styleRefs": [{"path": str(workspace / "style.mp4")}]}
    (workspace / "project.json").write_text(json.dumps(doc))
    before = {p.name: p.read_bytes() for p in workspace.iterdir() if p.is_file()}
    real = projects_mod.os.rename
    monkeypatch.setattr(projects_mod, "_IN_USE_WAIT_S", 0)
    monkeypatch.setattr(projects_mod.os, "rename",
                        lambda src, dst, *a, **k: _busy() if str(src) == str(workspace) else real(src, dst, *a, **k))
    with pytest.raises(HTTPException):
        asyncio.run(projects_mod.delete_project(PID, preserve_assets=True))
    assert {p.name: p.read_bytes() for p in workspace.iterdir() if p.is_file()} == before
    assert not [p for p in (workspace.parent / "_uploads").iterdir() if p.is_file()]
