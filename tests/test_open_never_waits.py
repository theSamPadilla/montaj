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
