"""A stopped render ends, and only a render that wrote its file is done.

Real processes stand in for render.js: a leader that ignores SIGTERM, with a child in its group and one that leads a group of
its own (as Chrome does)."""
import asyncio
import subprocess
import sys
import time

import pytest

import lib.proc as proc_mod
from lib.proc import detached_kwargs, finish_kill, kill_tree
import serve.routes.projects as projects_mod
from serve.routes.projects import _RenderJob, _run_render_detached, cancel_render

PID = "p"
posix = pytest.mark.skipif(sys.platform == "win32", reason="Windows: taskkill /T /F ends the tree at once")

LEADER = """
import signal, subprocess, sys, time
if "stubborn" in sys.argv: signal.signal(signal.SIGTERM, signal.SIG_IGN)
nap = [sys.executable, "-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('up', flush=True); time.sleep(60)"]
kids = [subprocess.Popen(nap, stdout=subprocess.PIPE), subprocess.Popen(nap, stdout=subprocess.PIPE, start_new_session=True)] if "children" in sys.argv else []
for k in kids: k.stdout.readline()
print("ready", *[k.pid for k in kids], file=sys.stderr, flush=True)
time.sleep(60)
"""


@pytest.fixture(autouse=True)
def _clean():
    for s in (projects_mod._active_renders, projects_mod._render_procs, projects_mod._render_jobs, projects_mod._render_stops, projects_mod._waiting_renders):
        s.clear()
    yield
    for s in (projects_mod._active_renders, projects_mod._render_procs, projects_mod._render_jobs, projects_mod._render_stops, projects_mod._waiting_renders):
        s.clear()


def _gone(pid, within=3.0):
    end = time.monotonic() + within
    while time.monotonic() < end:
        state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
        if not state or state.startswith("Z"):
            return True
        time.sleep(0.05)
    return False


def _start(*args):
    p = subprocess.Popen([sys.executable, "-c", LEADER, *args], stderr=subprocess.PIPE, text=True, **detached_kwargs())
    return p, [int(x) for x in p.stderr.readline().split()[1:]]


@posix
def test_what_ignores_the_stop_is_killed_with_its_children_the_one_in_a_group_of_its_own_too():
    p, kids = _start("stubborn", "children")
    try:
        assert len(kids) == 2
        kill_tree(p)
        assert finish_kill(p, 0.5) is True
        assert p.wait(5) == -9
        assert all(_gone(k) for k in kids)
    finally:
        for pid in [p.pid, *kids]:
            subprocess.run(["kill", "-9", str(pid)], capture_output=True)
        p.wait()


@posix
def test_one_that_ends_when_asked_is_not_waited_for_or_killed():
    p, _ = _start()
    kill_tree(p)
    p.wait(5)
    t = time.monotonic()
    assert finish_kill(p, 30) is False
    assert time.monotonic() - t < 2


def test_windows_has_nothing_to_finish(monkeypatch):
    monkeypatch.setattr(proc_mod, "_IS_WINDOWS", True)
    assert finish_kill(type("P", (), {"pid": 999})(), 0) is False


def _run(tmp_path, *py, job=None):
    job = job or _RenderJob()
    projects_mod._active_renders.add(PID)
    pp = tmp_path / "project.json"
    return job, _run_render_detached(PID, [sys.executable, "-c", *py], None, pp, pp, job)


@posix
def test_a_cancelled_render_that_ignores_the_stop_ends_and_the_next_one_waits_for_it(tmp_path, monkeypatch):
    monkeypatch.setattr(projects_mod, "RENDER_STOP_GRACE_S", 0.5)
    out = tmp_path / "x.mp4"

    async def go():
        old, coro = _run(tmp_path, LEADER, "stubborn")
        task = asyncio.create_task(coro)
        while not old.lines:
            await asyncio.sleep(0.02)
        old_pid = projects_mod._render_procs[PID].pid
        assert await cancel_render(PID) == {"cancelled": True}
        new, coro = _run(tmp_path, f"import subprocess, pathlib; s = subprocess.run(['ps', '-o', 'stat=', '-p', '{old_pid}'], capture_output=True, text=True).stdout.strip(); pathlib.Path({str(out)!r}).write_text(s); print({str(out)!r})")
        await asyncio.wait_for(asyncio.gather(task, coro), 20)
        return old, new

    old, new = asyncio.run(go())
    assert (old.status, old.result) == ("error", "Render failed (exit -15)"), "a stop, not the system killing it for memory"
    assert new.status == "done"
    assert out.read_text()[:1] in ("", "Z"), "the old render was gone before the new one started"
    assert PID not in projects_mod._active_renders


def test_a_render_cancelled_while_it_waits_for_a_stop_never_starts(tmp_path):
    out = tmp_path / "x.mp4"

    async def go():
        held = asyncio.Event()
        projects_mod._render_stops.add(asyncio.create_task(held.wait()))
        job, coro = _run(tmp_path, f"import pathlib; pathlib.Path({str(out)!r}).write_text('v'); print({str(out)!r})")
        task = asyncio.create_task(coro)
        await asyncio.sleep(0.05)
        assert await cancel_render(PID) == {"cancelled": True}
        assert await cancel_render(PID) == {"cancelled": False}
        held.set()
        await task
        return job

    job = asyncio.run(go())
    assert (job.status, job.result, out.exists()) == ("error", "Render failed (exit -15)", False)
    assert PID not in projects_mod._active_renders


@pytest.mark.parametrize("code, status", [
    ("pass", "error"),
    ("print('/nowhere/x.mp4')", "error"),
    ("import pathlib; pathlib.Path(OUT).write_text('v'); print(OUT)", "done"),
    ("import pathlib; pathlib.Path(OUT).write_text('v'); print(OUT); print('/nowhere/x-sdr.mp4')", "error"),
    ("import os, pathlib; os.mkdir(OUT); print(OUT)", "done"),   # a carousel's folder
])
def test_code_0_counts_as_done_only_with_the_files_it_names(tmp_path, code, status):
    job, coro = _run(tmp_path, f"OUT = {str(tmp_path / 'x')!r}\n{code}")
    asyncio.run(coro)
    assert job.status == status
    if status == "error":
        assert job.result == "Render failed (it ended without writing its file)"
        assert job.phase != "done"


@pytest.mark.parametrize("ch", ["\u2028", "\u0085", "\x0c"])
def test_a_folder_name_with_an_odd_line_break_is_one_path(tmp_path, ch):
    out = tmp_path / f"a{ch}b" / "x.mp4"
    out.parent.mkdir()
    out.write_text("v")
    assert projects_mod._outputs_exist(str(out))
    assert not projects_mod._outputs_exist(f"{out}\n{out}-sdr")
