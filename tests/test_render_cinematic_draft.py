"""POST/GET/DELETE /projects/{id}/render/cinematic-draft: a stretch as a quick Cinematic film that gives way to an export or a still.

A real process stands in for node: it says it drew a picture or two, then waits, or ends with a film."""
import asyncio
import sys
import types

import pytest
from fastapi import HTTPException

import serve.routes.projects as P
from tests.test_render_estimate import PID, _FakeRequest, _project

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="the stand-in is a shell script")

DRAWS = 'echo "[montaj render] draft: 1/48 pictures, about 90 s left" >&2; echo "[cinematic] a: page warning: model3d: A note." >&2\n'


@pytest.fixture(autouse=True)
def _clean():
    def wipe():
        P._drafts.clear(); P._active_renders.clear(); P._render_stops.clear()
        P._cinematic_tests = 0
    wipe()
    yield
    P.kill_cinematic_drafts()
    wipe()


def _app(tmp_path, monkeypatch, script):
    project_dir = _project(tmp_path, monkeypatch)
    node = tmp_path / "node"
    node.write_text("#!/bin/sh\necho \"$@\" >> " + str(tmp_path / "argv") + "\n" + script)
    node.chmod(0o755)
    monkeypatch.setattr(P.shutil, "which", lambda *_a, **_k: str(node))
    return types.SimpleNamespace(
        dir=project_dir, argv=lambda: (tmp_path / "argv").read_text().splitlines(),
        start=lambda a, b, pid=PID: P.start_cinematic_draft(pid, _FakeRequest({"from": a, "to": b}), project_dir=project_dir))


async def _until(state=None, **has):
    for _ in range(200):
        v = await P.cinematic_draft_status(PID)
        if (state is None or v["state"] == state) and all(v.get(k) == x for k, x in has.items()):
            return v
        await asyncio.sleep(0.05)
    raise AssertionError(v)


def test_a_draft_says_how_far_it_is_and_ends_with_its_film_and_marks_nothing(tmp_path, monkeypatch):
    film = tmp_path / "d.mp4"
    film.write_text("x")
    app = _app(tmp_path, monkeypatch, DRAWS + f"sleep 0.5; echo {film}\n")
    before = (app.dir / "project.json").read_bytes()

    async def go():
        assert (await app.start(1, 3))["state"] == "running"
        assert (await app.start(1, 3))["state"] == "running"  # the same one
        seen = await _until("running", done=1)
        assert seen["total"] == 48 and 85 <= seen["leftS"] <= 90
        assert PID not in P._active_renders and PID not in P._render_jobs
        return await _until("done")

    out = asyncio.run(go())
    assert out["path"] == str(film) and out["notes"] == ["A note."] and "leftS" not in out
    assert len(app.argv()) == 1 and "--draft 1.0,3.0" in app.argv()[0]
    assert (app.dir / "project.json").read_bytes() == before


def test_a_still_and_an_export_stop_it_first_and_it_waits_while_they_draw(tmp_path, monkeypatch):
    app = _app(tmp_path, monkeypatch, DRAWS + "sleep 60\n")

    async def go():
        await app.start(0, 2)
        await _until("running", done=1)
        proc = P._drafts[PID].proc
        P._active_renders.add("another")
        assert P._end_drafts("yielded")
        await asyncio.gather(*list(P._render_stops))
        await asyncio.wait_for(proc.wait(), 5)
        assert (await _until("yielded"))["done"] == 1
        assert (await app.start(0, 2)) == {"state": "busy"}
        P._active_renders.clear()
        P._cinematic_tests = 1
        assert (await app.start(0, 2)) == {"state": "busy"}
        P._cinematic_tests = 0
        assert (await app.start(0, 2))["state"] == "running"
        assert (await app.start(0, 1)) == {"state": "busy"}  # another stretch waits for this one
        assert await P.stop_cinematic_draft(PID) == {"stopped": True}
        assert P._drafts[PID].state == "stopped"
        assert await P.stop_cinematic_draft(PID) == {"stopped": False}
        await asyncio.wait_for(P._drafts[PID].task, 10)  # else the loop closes while its process is still starting, and waits for good

    asyncio.run(go())


def test_a_cinematic_still_ends_a_running_draft_before_it_draws(tmp_path, monkeypatch):
    app = _app(tmp_path, monkeypatch, 'case "$*" in *--cinematic-test*) echo \'{"cinematic":{"frames":1,"seconds":2}}\';; *) ' + DRAWS + 'exec sleep 60;; esac\n')

    async def go():
        await app.start(0, 2)
        await _until("running", done=1)
        out = await P.render_cinematic_estimate(PID, _FakeRequest({}), project_dir=app.dir)
        assert out == {"cinematic": {"frames": 1, "seconds": 2}}
        assert P._drafts[PID].state == "yielded"
        await asyncio.wait_for(P._drafts[PID].proc.wait(), 5)
        assert P._cinematic_tests == 0

    asyncio.run(go())


def test_serve_ending_leaves_no_renderer(tmp_path, monkeypatch):
    app = _app(tmp_path, monkeypatch, DRAWS + "sleep 60\n")

    async def go():
        await app.start(0, 2)
        await _until("running", done=1)
        proc = P._drafts[PID].proc
        P.kill_cinematic_drafts()
        await asyncio.wait_for(proc.wait(), 5)

    asyncio.run(go())


def test_errors_and_bodies(tmp_path, monkeypatch):
    app = _app(tmp_path, monkeypatch, 'echo \'{"error": "no_cinematic_at", "message": "No full-frame 3D between 0 and 2 s."}\' >&2; exit 1\n')

    async def go():
        await app.start(0, 2)
        v = await _until("error")
        assert v["code"] == "no_cinematic_at" and "No full-frame 3D" in v["error"]
        for a, b in [(0, 31), (2, 2), (-1, 2), ("0", 2), (True, 2), (0, float("nan"))]:
            with pytest.raises(HTTPException) as e:
                await app.start(a, b)
            assert e.value.status_code == 422

    asyncio.run(go())
