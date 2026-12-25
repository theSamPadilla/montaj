"""Big answers (the project list, a finished step's) are written in a thread, and are byte for byte what FastAPI writes
on the event loop for a route that returns the data itself: every comparison is against such a route."""
import asyncio
import datetime
import json
import sys
import textwrap
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from starlette.testclient import TestClient

import serve.common as common
import serve.jobs as jobs
import serve.routes.projects as projects
import serve.routes.steps as steps
from serve.server import app


def both(data, **how):
    """(the answer of a route that returns `data`, the answer of one that uses json_answer)"""
    small = FastAPI()

    @small.get("/itself")
    async def itself():
        return data

    @small.get("/written")
    async def written():
        return await common.json_answer(data, **how)

    client = TestClient(small, raise_server_exceptions=False)
    return client.get("/itself"), client.get("/written")


def same(a, b):
    assert (b.status_code, b.content, b.headers["content-type"]) == (a.status_code, a.content, a.headers["content-type"])


VALUES = {
    "text": "Película \"é\" 🎬 </script> \u2028 \x00 \\ /", "numbers": [0, -1, 1.0, -0.0, 0.1, 1e22, 1e-7, 2**70, 1.7976931348623157e308],
    "small": [None, True, False, "", [], {}, [[]], {"": {}}], "zebra": 1, "alpha": {"b": 1, "a": 2}, "tuple": (1, 2),
}


@pytest.mark.parametrize("data", [VALUES, [VALUES] * 3, [], [{}], {}, None, "text", 7, list(range(5000))])
def test_the_bytes_are_the_ones_fastapi_writes(data):
    a, b = both(data)
    assert a.status_code == 200
    same(a, b)


@pytest.mark.parametrize("n", [0, 1, 2, 50])
def test_a_list_written_entry_by_entry_has_the_same_bytes(n):
    same(*both([{**VALUES, "n": i} for i in range(n)], each=True))


@pytest.mark.parametrize("each", [False, True])
def test_what_plain_json_does_not_know_still_goes_through_fastapis_converter(each):
    a, b = both([{"path": Path("a") / "b", "day": datetime.date(2026, 1, 2), "set": {1}}], each=each)
    assert a.json() == [{"path": str(Path("a") / "b"), "day": "2026-01-02", "set": [1]}]
    same(a, b)


@pytest.mark.parametrize("value", [float("nan"), float("inf"), "\ud800"])
@pytest.mark.parametrize("each", [False, True])
def test_what_could_not_be_answered_before_cannot_be_answered_now(value, each):
    a, b = both([{"fine": 1}, {"value": value}], each=each)
    assert a.status_code == b.status_code == 500


def test_it_is_written_outside_the_event_loop(monkeypatch):
    threads, render = [], JSONResponse.render
    monkeypatch.setattr(JSONResponse, "render", lambda self, c: (threads.append(threading.current_thread().name), render(self, c))[1])

    async def main():
        await common.json_answer({"a": 1})
        await common.json_answer([{"a": 1}, {"a": 2}], each=True)
    asyncio.run(main())
    assert len(threads) == 3 and all(t.startswith("json-answer") for t in threads)


def test_an_answer_does_not_wait_for_asyncios_threads():
    """An encode or an import keeps one of them for minutes."""
    async def main():
        asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(1))
        done = threading.Event()
        encode = asyncio.create_task(asyncio.to_thread(done.wait, 60))
        try:
            await asyncio.sleep(0.05)
            return await asyncio.wait_for(common.json_answer({"a": 1}), 20)
        finally:
            done.set()
            await encode
    assert asyncio.run(main()).body == b'{"a":1}'


# ── GET /projects ────────────────────────────────────────────────────────────

@pytest.fixture()
def workspace(tmp_path, monkeypatch):
    monkeypatch.setattr(projects, "resolve_workspace", lambda: tmp_path)
    return tmp_path


def make(workspace, folder, text=None, **project):
    d = workspace / folder
    d.mkdir(parents=True)
    (d / "project.json").write_text(json.dumps(project, ensure_ascii=False) if text is None else text, encoding="utf-8")


def answers(status=None):
    """(the list as FastAPI writes it, the list as the server answers it)"""
    before = FastAPI()
    before.get("/api/projects")(projects.list_projects)
    q = {} if status is None else {"status": status}
    return tuple(TestClient(a, raise_server_exceptions=False).get("/api/projects", params=q) for a in (before, app))


@pytest.mark.parametrize("n", [0, 1, 20, 200])
def test_the_project_list_is_byte_for_byte_the_same(workspace, n):
    for i in range(n):
        make(workspace, f"p{i}", id=f"id-{i}", status="draft" if i % 3 else "final", name=f"Película {i} \"é\" 🎬 </script>",
             tracks=[[{"id": f"c{k}", "start": k * 1.1, "end": k * 1.1 + 0.7, "volume": 1.0, "words": [None, True, "a"]} for k in range(12)]])
    old, new = answers()
    assert len(new.json()) == n
    same(old, new)
    old, new = answers("final")
    assert len(new.json()) == (n + 2) // 3
    same(old, new)


def test_copies_with_one_id_and_broken_files(workspace):
    make(workspace, "one", id="twice", status="draft", name="One")
    make(workspace, "two", id="twice", status="final", name="Two")
    make(workspace, "torn", text='{"id": "torn"')
    make(workspace, "list", text="[1, 2]")
    make(workspace, "whole", id="whole", status="draft", name="Whole")
    old, new = answers()
    assert sorted(p["name"] for p in new.json()) == ["One", "Two", "Whole"]
    assert [p["duplicate"] for p in new.json() if p["id"] == "twice"] == [True, True]
    same(old, new)
    same(*answers("final"))


@pytest.mark.parametrize("text", ['{"id": "a", "volume": NaN}', '{"id": "a", "name": "\\ud800"}'])
def test_one_project_that_cannot_be_written_fails_the_list_as_before(workspace, text):
    make(workspace, "odd", text=text)
    make(workspace, "fine", id="b", status="draft")
    old, new = answers()
    assert old.status_code == new.status_code == 500


# ── a finished step ──────────────────────────────────────────────────────────

OUTPUTS = {
    "numbers": "print(json.dumps({'peaks': list(range(-3000, 3000)), 'start': 0.0, 'duration': 12.345}))",
    "text": "print(json.dumps([{'text': 'Película \"é\" 🎬', 'none': None}]))",
    "path": "print('/w/clip one.mp4')",
    "unparsed": "print('{\"a\": 1,')",
    "nothing": "pass",
}


@pytest.fixture()
def step(tmp_path, monkeypatch, request):
    py = tmp_path / "answers.py"
    py.write_text(textwrap.dedent(f"""\
        import json, sys
        sys.stdout.reconfigure(encoding="utf-8")
        {OUTPUTS[request.param]}
    """), encoding="utf-8")
    schema = {"name": "answers", "params": [], "output": {"type": "json"}}
    monkeypatch.setattr(steps, "scan_steps", lambda: {"answers": (schema, py)})


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    """The step routes alone, on one event loop for the whole module, so that a step started in the background runs on. The whole
    server would also start a source checkout's page server, by a name Windows does not know."""
    alone = FastAPI()
    alone.include_router(steps.router)
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("MONTAJ_WORKSPACE_DIR", str(tmp_path_factory.mktemp("workspace")))
        with TestClient(alone, raise_server_exceptions=False) as c:
            yield c


def as_fastapi_writes(data):
    return both(data)[0]


@pytest.mark.parametrize("step", OUTPUTS, indirect=True)
def test_a_finished_steps_answer_is_byte_for_byte_the_same(client, step):
    waited = client.post("/api/steps/answers", json={})
    assert waited.status_code == 200, waited.text
    same(as_fastapi_writes(waited.json()), waited)
    job = client.post("/api/steps/answers", json={"_async": True}).json()["job_id"]
    for _ in range(500):
        polled = client.get(f"/api/steps/jobs/{job}")
        if polled.json()["status"] != "running":
            break
        time.sleep(0.02)
    record = jobs.get_job(job)
    assert record["status"] == "done" and record["result"] == waited.json()   # others read the parsed result there
    same(as_fastapi_writes(record), polled)
    same(polled, client.get(f"/api/steps/jobs/{job}"))


def test_a_job_that_runs_failed_or_never_was(client):
    job = jobs.create_job("answers")
    same(as_fastapi_writes({"status": "running", "step": "answers"}), client.get(f"/api/steps/jobs/{job}"))
    jobs.set_error(job, {"error": "step_failed", "message": "no"})
    same(as_fastapi_writes({"status": "error", "step": "answers", "error": {"error": "step_failed", "message": "no"}}), client.get(f"/api/steps/jobs/{job}"))
    assert client.get("/api/steps/jobs/none").status_code == 404


def test_many_ask_for_one_finished_step_at_once(client):
    job = jobs.create_job("answers")
    jobs.set_done(job, {"peaks": list(range(20_000))})
    want = as_fastapi_writes(jobs.get_job(job))
    with ThreadPoolExecutor(8) as pool:
        for got in pool.map(lambda _: client.get(f"/api/steps/jobs/{job}"), range(24)):
            same(want, got)
