"""An HDR clip is usable while its conversion to the project's color space is still to come. What a step makes of its
picture, and what is kept in the film, has the project's colors all the same.

`remove_bg` and `kinovi_generate` read the converted file, `export_editor` waits until the project names it, a
`snapshot` converts its own picture. The steps are stand-ins that print what they were given, and the encodes are
mocked, but for the pictures at the end.
"""
import asyncio
import json
import os
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

import lib.normalize as nm
import serve.routes.projects as projects_mod
from lib.disk_space import DiskFull
from serve.jobs import _STEP_JOBS, get_job, set_done
from serve.routes import steps as steps_mod
from tests.test_background_normalize import _clean_state                              # noqa: F401  (autouse there, used here)
from tests.test_one_conversion_at_a_time import HLG, HOLDER, REPO_ROOT, _temp, encodes  # noqa: F401

PID = "77777777-7777-4777-8777-777777777777"
SDR = {**HLG, "codec": "h264", "pix_fmt": "yuv420p", "color_transfer": "bt709"}
STAND_IN = """
import argparse, json
p = argparse.ArgumentParser()
p.add_argument("--input", action="append", default=[]); p.add_argument("--inputs", nargs="+", default=[])
p.add_argument("--ref-video", action="append", default=[]); p.add_argument("--project")
a = p.parse_known_args()[0]
doc = json.load(open(a.project, encoding="utf-8")) if a.project else {"tracks": []}
read = [*dict.fromkeys(a.input), *a.ref_video, *(i["src"] for t in doc["tracks"] for i in t["items"])]
print(json.dumps([{"read": [i]} for i in a.inputs] or {"read": read}))
"""


@pytest.fixture
def project(tmp_path, monkeypatch, encodes):  # noqa: F811
    """A project folder in the workspace; every .mov in it is a phone's HLG clip, every .AVIF an HDR photo, all else SDR,
    of which only "ten bits.mp4" can't stay as it is."""
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(tmp_path / "Montaj"))
    folder = tmp_path / "Montaj" / "film"
    folder.mkdir(parents=True)
    monkeypatch.setattr(nm, "probe_video", lambda path: (HLG if str(path).endswith((".mov", ".AVIF")) else SDR) if os.path.isfile(path) else None)
    monkeypatch.setattr(nm, "is_normalized", lambda path, info, space:
                        (info["color_transfer"] == "arib-std-b67") == (space == "hdr_hlg") and not str(path).endswith("ten bits.mp4"))
    monkeypatch.setattr(projects_mod, "_check_room_to_convert", lambda src, out: None)
    script = tmp_path / "stand_in.py"
    script.write_text(STAND_IN, encoding="utf-8")
    schemas = {p.stem: json.loads(p.read_text(encoding="utf-8")) for p in (REPO_ROOT / "steps").glob("*/*.json")}
    monkeypatch.setattr(steps_mod, "scan_steps", lambda: {name: (schema, script) for name, schema in schemas.items()})
    _write(folder)
    return folder


def _write(folder: Path, settings=None, tracks=(), sources=()) -> dict:
    doc = {"id": PID, "version": "0.2", "settings": {"colorSpace": "sdr_bt709", **(settings or {})},
           "tracks": [{"id": "trk-0", "items": list(tracks)}], "sources": list(sources)}
    (folder / "project.json").write_text(json.dumps(doc), encoding="utf-8")
    return doc


def _clip(folder: Path, name="phone.mov") -> tuple[str, str]:
    (folder / name).write_bytes(b"footage")
    return str(folder / name), nm.normalized_output_path(str(folder / name), "sdr_bt709", tonemapped=True)


async def _polled(name: str, body: dict, meanwhile=None) -> tuple[dict, list[str]]:
    """The step as the app runs it: a job, polled. Its record at the end, and the notes it had on the way."""
    job_id = json.loads((await steps_mod.run_step(name, {**body, "_async": True})).body)["job_id"]
    notes = []
    while (job := get_job(job_id))["status"] == "running":
        assert job["step"].endswith(name)
        if job.get("note") and job["note"] not in notes:
            notes.append(job["note"])
            if meanwhile:
                await meanwhile()
        await asyncio.sleep(0.02)
    return job, notes


def _in_time(work):
    """A wait that never ends fails the test, and doesn't hang it."""
    return asyncio.run(asyncio.wait_for(work, 90))


def _run(name: str, body: dict, meanwhile=None) -> tuple[dict, list[str]]:
    return _in_time(_polled(name, body, meanwhile))


def _runs(priority) -> str:
    """How a conversion runs. On Windows the steps run as they are, and so does what has no priority of its own."""
    as_a_step = priority is None if sys.platform == "win32" else priority and priority(["x"]) == (steps_mod.low_priority(["x"]), {})
    return "as the steps" if as_a_step else "behind them"


@pytest.fixture
def held(encodes, monkeypatch):  # noqa: F811
    """The conversions stand still until `held.go` is set; `held.begun` says which began, and at which priority."""
    class Held:
        go, begun = threading.Event(), []

    def encode(cmd, tmp, out, *, priority=None, **kw):
        Held.begun.append((Path(out).name.partition("_normalized_")[0], _runs(priority)))
        assert Held.go.wait(100)       # longer than `_in_time`: no step gets on because this gave up
        encodes(cmd, tmp, out, **kw)

    encodes.seconds = 0.02
    monkeypatch.setattr(nm, "_run_atomic_encode", encode)
    yield Held
    Held.go.set()


async def _until(true) -> None:
    while not true():
        await asyncio.sleep(0.02)


def _in_the_background(src: str) -> projects_mod._LookMigrationUnit:
    return projects_mod._LookMigrationUnit("normalize", src, nm.normalized_output_path(src, "sdr_bt709", tonemapped=True), "sdr_bt709")


def test_a_cut_out_is_made_from_the_file_that_is_there(project, encodes):  # noqa: F811
    src, out = _clip(project)
    Path(out).write_bytes(b"converted before")
    job, _ = _run("remove_bg", {"input": src})
    assert job["result"]["read"] == [out] and "note" not in job["result"] and encodes.ran == []


def test_a_clip_nobody_converts_yet_is_converted_first(project, encodes, monkeypatch):  # noqa: F811
    """At the priority of the steps, not of a conversion nobody waits for."""
    src, out = _clip(project)
    asked = []
    monkeypatch.setattr(nm, "_run_atomic_encode", lambda *a, priority, **kw: asked.append(priority) or encodes(*a, **kw))
    job, notes = _run("remove_bg", {"input": src})
    assert job["result"]["read"] == [out] and encodes.ran == [Path(out).name] and [*map(_runs, asked)] == ["as the steps"]
    assert notes == ["phone.mov is converted to the project's colors first."] and "note" not in job


@pytest.mark.parametrize("then", ["is done", "dies", "is stopped, its clip deleted"])
def test_a_step_waits_for_a_conversion_under_way(project, encodes, monkeypatch, then):  # noqa: F811
    """On the event loop, holding no slot, and the step's own time limit starts after it. A conversion that dies leaves
    the step to make it."""
    src, out = _clip(project)
    order = []
    slot = steps_mod.heavy_slot
    monkeypatch.setattr(steps_mod, "heavy_slot", lambda name: order.append(f"a slot for {name}") or slot(name))
    monkeypatch.setattr(steps_mod, "_step_timeout", lambda schema, body: order.append(f"the limit starts, {_notes()}") or 900)
    other = subprocess.Popen([sys.executable, "-c", HOLDER, out], cwd=REPO_ROOT, stdout=subprocess.PIPE, text=True)
    assert other.stdout.readline().strip() == "has it"

    async def meanwhile():
        await asyncio.sleep(1.5)
        assert order == [] and encodes.ran == []
        if then == "is done":
            Path(out).write_bytes(b"the other's")
        elif then != "dies":
            os.unlink(src)
        other.kill()
        other.wait()

    try:
        job, notes = _run("remove_bg", {"input": src}, meanwhile)
    finally:
        other.kill()
        other.wait()
    start = ["the limit starts, no note", "a slot for remove_bg"]
    assert order == (start if then == "is done" else ["a slot for normalize", *start]) and len(notes) == 1
    assert job["result"]["read"] == [out if then in ("is done", "dies") else src]
    assert encodes.ran == ([Path(out).name] if then == "dies" else [])


def _notes() -> str:
    return "a note" if any(job.get("note") for job in _STEP_JOBS.values()) else "no note"


@pytest.mark.parametrize("why", ["the conversion fails", "the disk is full"])
def test_a_clip_that_cant_be_converted_is_used_as_it_is_and_the_answer_says_so(project, encodes, monkeypatch, why):  # noqa: F811
    src, out = _clip(project)
    if why == "the disk is full":
        def full(*a):
            raise DiskFull(9 * 1024 ** 3, 1024 ** 3)
        monkeypatch.setattr(projects_mod, "_check_room_to_convert", full)
    encodes.fails = [Path(out).name]
    job, _ = _run("remove_bg", {"input": src})
    assert job["status"] == "done" and job["result"]["read"] == [src]
    assert job["result"]["note"].startswith("phone.mov was read in its own HDR colors, which look pale in the film: ")
    assert ("disk" in job["result"]["note"]) == (why == "the disk is full")
    assert encodes.ran == ([] if why == "the disk is full" else [Path(out).name])
    encodes.fails = [Path(out).name]
    job, _ = _run("remove_bg", {"inputs": [src, _clip(project, "screen.mp4")[0]]})
    assert [made["note"].startswith("phone.mov was read in its own HDR colors") for made in job["result"]] == [True, True]


@pytest.mark.parametrize("case", ["an HDR project", "a lazy project", "an SDR clip", "a photo", "a file of no project"])
def test_nothing_is_converted_when_nothing_is_owed(project, encodes, tmp_path, case):  # noqa: F811
    folder, name = project, {"an SDR clip": "screen.mp4", "a photo": "photo.AVIF"}.get(case, "phone.mov")
    if case in ("an HDR project", "a lazy project"):
        _write(project, {"colorSpace": "hdr_hlg"} if case == "an HDR project" else {"normalize": "lazy"})
    if case == "a file of no project":
        folder = tmp_path / "Videos"
        folder.mkdir()
    src, _ = _clip(folder, name)
    job, notes = _run("remove_bg", {"input": src, "out": str(project / "cut.mov")})     # never beside a clip in Windows' AppData
    assert job["result"]["read"] == [src] and "note" not in job["result"]
    assert notes == [] and encodes.ran == []


def test_a_clip_of_another_project_is_converted_beside_it_for_the_one_the_step_names(project, encodes):  # noqa: F811
    other = project.parent / "other" / "camera"
    other.mkdir(parents=True)
    _write(other.parent, {"colorSpace": "hdr_hlg"})
    src, out = _clip(other)
    job, _ = _run("remove_bg", {"input": src, "out": str(project / "cut.mov"), "_project": str(project)})
    assert job["result"]["read"] == [out] and "note" not in job["result"]


def test_a_linked_clip_is_converted_beside_its_link(project, encodes, tmp_path):  # noqa: F811
    (tmp_path / "card").mkdir()
    real, _ = _clip(tmp_path / "card")
    try:
        os.symlink(real, project / "clip-1.mov")
    except OSError:
        pytest.skip("this computer allows no links")
    job, _ = _run("remove_bg", {"input": str(project / "clip-1.mov")})
    assert job["result"]["read"] == [nm.normalized_output_path(str(project / "clip-1.mov"), "sdr_bt709", tonemapped=True)]
    assert os.listdir(tmp_path / "card") == ["phone.mov"]


def test_a_clip_of_no_project_is_left_as_it_is_and_nothing_is_written_beside_it(project, encodes, tmp_path):  # noqa: F811
    (tmp_path / "Videos").mkdir()
    src, _ = _clip(tmp_path / "Videos")
    job, _ = _run("remove_bg", {"input": src, "out": str(project / "cut.mov"), "_project": PID})
    assert job["result"]["read"] == [src] and encodes.ran == [] and os.listdir(tmp_path / "Videos") == ["phone.mov"]
    assert job["result"]["note"].endswith("look pale in the film: it isn't in a project's folder")


def test_a_clip_never_gets_the_converted_file_of_another_one_of_its_name(project, encodes):  # noqa: F811
    """`phone.mov` and `phone.MP4` are converted to one file."""
    (src, out), (other, _) = _clip(project), _clip(project, "phone.MP4")
    for there_already in (False, True):
        if there_already:
            Path(out).write_bytes(b"which one's?")
        job, _ = _run("remove_bg", {"input": src})
        assert job["result"]["read"] == [src] and encodes.ran == []
        assert job["result"]["note"].endswith("look pale in the film: another video beside it has the same name")
    os.unlink(other)
    job, _ = _run("remove_bg", {"input": src})
    assert job["result"]["read"] == [out] and "note" not in job["result"]


def test_every_way_to_name_the_clips(project, encodes):  # noqa: F811
    a, b, plain = _clip(project), _clip(project, "second.mov"), _clip(project, "screen.mp4")
    job, notes = _run("remove_bg", {"inputs": [a[0], plain[0], b[0]]})
    assert [made["read"] for made in job["result"]] == [[a[1]], [plain[0]], [b[1]]] and len(notes) == 2
    job, _ = _run("remove_bg", {"input": os.path.join("film", "phone.mov")})
    assert job["result"]["read"] == [a[1]]
    for given in ({"ref-video": a[0]}, {"ref_video": [a[0]]}):
        job, _ = _run("kinovi_generate", {"prompt": "the same walk at night", "out": str(project / "new.mp4"), **given})
        assert job["result"]["read"] == [a[1]]
    assert encodes.ran == [Path(a[1]).name, Path(b[1]).name]


def test_two_steps_on_one_clip_convert_it_once(project, held, encodes):  # noqa: F811
    src, out = _clip(project)

    async def both():
        steps = [asyncio.create_task(_polled("remove_bg", {"input": src})) for _ in range(2)]
        await _until(lambda: sum(1 for job in _STEP_JOBS.values() if job.get("note")) == 2)
        assert [unit.out for unit in projects_mod._look_migration_units()] == [out]
        held.go.set()
        return await asyncio.gather(*steps)

    assert [job["result"]["read"] for job, _ in _in_time(both())] == [[out]] * 2
    assert encodes.ran == [Path(out).name]


def test_many_cut_outs_are_converted_one_by_one_and_their_wait_holds_no_thread(project, held, encodes):  # noqa: F811
    """serve has few threads on a computer with few processors, and the project list and every save go through them."""
    clips = [_clip(project, f"take-{i}.mov") for i in range(14)]

    async def run():
        asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(2))
        steps = [asyncio.create_task(_polled("remove_bg", {"input": src})) for src, _ in clips]
        await _until(lambda: held.begun and sum(1 for job in _STEP_JOBS.values() if job.get("note")) == 14)
        await asyncio.sleep(0.3)
        assert len(held.begun) == 1
        await asyncio.wait_for(asyncio.to_thread(os.listdir, project), 20)
        held.go.set()
        return await asyncio.gather(*steps)

    assert [job["result"]["read"] for job, _ in _in_time(run())] == [[out] for _, out in clips]
    assert encodes.most == 1 and sorted(held.begun) == sorted((f"take-{i}", "as the steps") for i in range(14))


def test_the_clip_a_step_waits_for_is_the_next_one(project, held, monkeypatch):
    """Before the conversions nobody waits for, also when it is one of them, and beside a preview that is being made."""
    previews = asyncio.Event()

    async def preview(job_id, src, *, out, tonemap=None):
        await previews.wait()
        set_done(job_id, {"path": out, "skipped": False})

    monkeypatch.setattr(steps_mod, "run_proxy_job", preview)
    a, b, c, d = (_clip(project, f"{name}.mov")[0] for name in "abcd")

    async def run():
        for unit in (projects_mod._LookMigrationUnit("proxy", a, a + ".preview", "sdr_bt709"), *map(_in_the_background, (a, b, c))):
            projects_mod._look_migration_enqueue(unit)
        await asyncio.sleep(0.1)
        assert held.begun == [], "a conversion nobody waits for comes after the previews"
        first = asyncio.create_task(_polled("remove_bg", {"input": c}))
        await _until(lambda: held.begun)
        second = asyncio.create_task(_polled("remove_bg", {"input": d}))
        await _until(lambda: any("c.mov" in (job.get("note") or "") and "d.mov" in job["note"] for job in _STEP_JOBS.values()))
        previews.set()
        held.go.set()
        notes = [(await step)[1][0] for step in (first, second)]
        await _until(lambda: projects_mod._look_migration_worker is None)
        return notes

    assert _in_time(run()) == ["c.mov is converted to the project's colors first.",
                               "d.mov is converted to the project's colors first, as soon as c.mov is."]
    assert held.begun == [("c", "as the steps"), ("d", "as the steps"), ("a", "behind them"), ("b", "behind them")]


def test_previews_are_made_one_at_a_time(project, monkeypatch):
    now, most, made = 0, 0, []

    async def preview(job_id, src, *, out, tonemap=None):
        nonlocal now, most
        now, most = now + 1, max(most, now + 1)
        await asyncio.sleep(0.05)
        now -= 1
        made.append(src)
        set_done(job_id, {"path": out, "skipped": False})

    monkeypatch.setattr(steps_mod, "run_proxy_job", preview)
    srcs = [_clip(project, f"{name}.mov")[0] for name in "abc"]

    async def run():
        for src in srcs:
            projects_mod._look_migration_enqueue(projects_mod._LookMigrationUnit("proxy", src, src + ".preview", "sdr_bt709"))
        await _until(lambda: projects_mod._look_migration_worker is None)

    _in_time(run())
    assert most == 1 and made == srcs


def test_a_queue_that_stops_ends_its_preview(project, monkeypatch):
    begun, ended = [], []

    async def preview(job_id, src, *, out, tonemap=None):
        begun.append(src)
        try:
            await asyncio.sleep(60)
        finally:
            ended.append(src)

    monkeypatch.setattr(steps_mod, "run_proxy_job", preview)
    src, _ = _clip(project)

    async def run():
        projects_mod._look_migration_enqueue(projects_mod._LookMigrationUnit("proxy", src, src + ".preview", "sdr_bt709"))
        await _until(lambda: begun)
        projects_mod._look_migration_worker.cancel()
        await asyncio.wait_for(_until(lambda: ended), 5)
        assert projects_mod._look_migration_units() == []

    _in_time(run())
    assert begun == ended == [src]


def test_a_converted_file_that_an_export_makes_ends_the_wait_in_the_queue(project, held):
    (src, out), (long, _) = _clip(project), _clip(project, "long.mov")

    async def run():
        projects_mod._look_migration_enqueue(_in_the_background(long))
        await _until(lambda: held.begun)

        async def export():
            Path(out).write_bytes(b"the export's")

        job, _ = await _polled("remove_bg", {"input": src}, export)
        assert held.begun == [("long", "behind them")] and not held.go.is_set()
        held.go.set()
        await _until(lambda: projects_mod._look_migration_worker is None)
        return job

    assert _in_time(run())["result"]["read"] == [out]
    assert Path(out).read_bytes() == b"the export's" and len(held.begun) == 1


@pytest.mark.parametrize("before_it", [[], ["long.mov"]])
def test_no_step_waits_for_a_queue_that_has_stopped(project, held, before_it):
    src, _ = _clip(project)

    async def run():
        for name in before_it:
            projects_mod._look_migration_enqueue(_in_the_background(_clip(project, name)[0]))

        async def stop():
            await _until(lambda: held.begun)
            projects_mod._look_migration_worker.cancel()

        job, _ = await _polled("remove_bg", {"input": src}, stop)
        held.go.set()
        return job["result"]

    result = _in_time(run())
    assert result["read"] == [src] and result["note"].endswith("look pale in the film: its conversion was stopped")


def test_a_project_made_with_the_clip(project, encodes):  # noqa: F811
    """Its conversion is owed by the project, not by a mark of the clip."""
    src, out = _clip(project)
    clip = {"id": "a", "type": "video", "src": src, "start": 0, "end": 2}
    doc = _write(project, {"normalize": "lazy"}, [clip], [{**clip, "id": "source-1"}])

    async def run():
        await projects_mod._ensure_background_normalize(PID, project, doc, created=True)
        answer = await _polled("remove_bg", {"input": src})
        while projects_mod._look_migration_worker is not None:
            await asyncio.sleep(0.02)
        return answer

    job, _ = _in_time(run())
    assert job["result"]["read"] == [out] and encodes.ran == [Path(out).name]
    assert json.loads((project / "project.json").read_text(encoding="utf-8"))["tracks"][0]["items"][0]["src"] == out


@pytest.mark.parametrize("name", ["transcribe", "detect_shots", "reframe", "probe"])
def test_a_step_that_reads_words_times_or_places_starts_at_once(project, encodes, monkeypatch, name):  # noqa: F811
    monkeypatch.setattr(steps_mod, "_hdr_clip_owed", lambda *a: pytest.fail("asked for its colors"))
    src, _ = _clip(project)
    job, notes = _run(name, {"input": src})
    assert job["result"]["read"] == [src] and notes == [] and encodes.ran == []


# --------------------------------------------------------------------------- the package for another editor

def _owed(project, *, on_the_tracks=True, by="clip", **settings) -> tuple[str, str]:
    src, out = _clip(project)
    clip = {"id": "a", "type": "video", "src": src, "start": 0, "end": 2}
    mark = {projects_mod.BACKGROUND_NORMALIZE_KEY: True}
    _write(project, {**settings, **(mark if by == "project" else {})}, [clip] if on_the_tracks else [], [{**clip, "id": "source-1", **(mark if by == "clip" else {})}])
    return src, out


@pytest.mark.parametrize("by", ["clip", "project"])
def test_a_package_holds_the_converted_clips(project, encodes, by):  # noqa: F811
    _, out = _owed(project, by=by)

    async def run():
        doc = json.loads((project / "project.json").read_text(encoding="utf-8"))
        await projects_mod._ensure_background_normalize(PID, project, doc)
        assert projects_mod._look_migration_worker is not None
        return await _polled("export_editor", {"project": PID, "editor": "premiere"})

    job, notes = _in_time(run())
    assert job["result"]["read"] == [out] and encodes.ran == [Path(out).name]
    assert notes == ["The project's clips are converted to its colors first."]


@pytest.mark.parametrize("step, first", [("export_editor", ["b", "phone"]), ("remove_bg", ["phone"])])
@pytest.mark.parametrize("by", ["clip", "project"])
def test_after_a_long_import_the_clips_in_the_film_are_the_next_ones(project, held, monkeypatch, by, step, first):
    """For a package as for a cut-out: beside a preview that is being made, and before another project's clip and one of
    their own project that is on no track, neither of which they wait for."""
    previews = asyncio.Event()

    async def preview(job_id, src, *, out, tonemap=None):
        await previews.wait()
        set_done(job_id, {"path": out, "skipped": False})

    monkeypatch.setattr(steps_mod, "run_proxy_job", preview)
    made = {name: _clip(project, f"{name}.mov") for name in ("a", "b", "phone", "elsewhere")}
    clips = [{"id": name, "type": "video", "src": made[name][0], "start": 0, "end": 2} for name in ("a", "b", "phone")]
    mark = {projects_mod.BACKGROUND_NORMALIZE_KEY: True}
    doc = _write(project, mark if by == "project" else {}, clips[1:],
                 [{**clip, "id": f"source-{clip['id']}", **(mark if by == "clip" else {})} for clip in clips])
    elsewhere = made["elsewhere"][0]

    async def run():
        for unit in (projects_mod._LookMigrationUnit("proxy", elsewhere, elsewhere + ".preview", "sdr_bt709"), _in_the_background(elsewhere)):
            projects_mod._look_migration_enqueue(unit)
        await projects_mod._ensure_background_normalize(PID, project, doc)
        await asyncio.sleep(0.1)
        assert held.begun == []
        asked = asyncio.create_task(_polled(step, {"project": PID, "editor": "premiere"} if step == "export_editor" else {"input": made["phone"][0]}))
        await asyncio.wait_for(_until(lambda: held.begun), 10)
        held.go.set()
        job, _ = await asked
        assert held.begun == [(name, "as the steps") for name in first]
        previews.set()
        await _until(lambda: projects_mod._look_migration_worker is None)
        return job["result"]["read"]

    assert _in_time(run()) == [made[name][1] for name in first]
    assert held.begun[len(first):] == [(name, "behind them") for name in ("elsewhere", "a", "b") if name not in first]


def test_a_package_does_not_wait_for_a_conversion_nobody_makes(project, encodes):  # noqa: F811
    """One that failed, or finds no room on the disk. Nor for a clip on no track, nor in an HDR project, whose package
    holds the clips as they came."""
    src, _ = _owed(project)
    job, _ = _run("export_editor", {"project": PID, "editor": "premiere"})
    assert job["result"]["read"] == [src]
    _owed(project, on_the_tracks=False)
    job, notes = _run("export_editor", {"project": str(project), "editor": "premiere"})
    assert job["result"]["read"] == [] and notes == [] and encodes.ran == []
    _owed(project, colorSpace="hdr_hlg")
    job, notes = _run("export_editor", {"project": PID, "editor": "premiere"})
    assert job["result"]["read"] == [src] and notes == []


# --------------------------------------------------------------------------- frames of the film

LOOKS = [("sample_frame", {"at": 1}), ("contact_sheet", {"at": 1}), ("look", {"image": True}), ("place", {"at": "0"}), ("frame_broll", {})]
AS_ASKED = [("sample_frame", {"at": 1, "raw": True}), ("sample_frame", {"at": 1, "scene": "s"}), ("sample_frame", {"at": 1, "prefer-proxy": True}),
            ("contact_sheet", {"at": 1, "raw": True}), ("look", {})]


def _noted(name: str, body: dict) -> str | None:
    job, _ = _run(name, {"project": PID, **({"out": "sheet.jpg"} if name == "contact_sheet" else {}), **body})
    assert job["status"] == "done", job
    return job["result"].get("note")


@pytest.mark.parametrize("name, body", LOOKS)
def test_a_look_at_the_film_names_the_clips_it_shows_in_recorded_colors(project, encodes, name, body):  # noqa: F811
    """It waits for no conversion. An SDR clip looks as in the film, also one that is converted for another reason, and
    so does a converted one."""
    clips = [{"id": n, "type": "video", "src": _clip(project, n)[0], "start": i, "end": i + 1}
             for i, n in enumerate(["phone.mov", "screen.mp4", "phone.mov", "ten bits.mp4", "b.mov", "c.mov", "d.mov"])]
    mark = {projects_mod.BACKGROUND_NORMALIZE_KEY: True}
    _write(project, {}, [{**clip, **mark} for clip in clips])
    assert _noted(name, body) == "These clips of the project aren't converted yet; wherever they appear, they look paler than in the film: phone.mov, b.mov, c.mov and 1 more."
    _write(project, mark, [{**clips[0], "src": _clip(project, "new.mov")[0]}, clips[1]])
    assert _noted(name, body) == "These clips of the project aren't converted yet; wherever they appear, they look paler than in the film: new.mov."
    _write(project, {}, [{**clips[0], "src": _clip(project)[1]}, {**clips[4], **mark, "type": "audio"}])
    assert _noted(name, body) is None
    _write(project, {"colorSpace": "hdr_hlg", **mark}, clips)
    assert _noted(name, body) is None and encodes.ran == []


@pytest.mark.parametrize("name, body", AS_ASKED)
def test_no_word_about_colors_where_none_is_needed(project, encodes, name, body):  # noqa: F811
    """The clip as recorded was asked for, a scene without footage, or a preview copy, which has the film's colors."""
    _owed(project)
    assert _noted(name, body) is None


def test_a_look_asks_only_about_the_clips_that_are_marked(project, encodes, monkeypatch):  # noqa: F811
    """Not about hundreds of clips because one was added."""
    src, _ = _clip(project)
    clips = [{"id": str(i), "type": "video", "src": _clip(project, f"old-{i}.mov")[0], "start": i, "end": i + 1} for i in range(5)]
    _write(project, {}, [*clips, {"id": "new", "type": "video", "src": src, "start": 5, "end": 6, projects_mod.BACKGROUND_NORMALIZE_KEY: True}])
    asked, probe = [], nm.probe_video
    monkeypatch.setattr(nm, "probe_video", lambda path: asked.append(path) or probe(path))
    assert _noted("sample_frame", {"at": 1}).endswith("in the film: phone.mov.") and asked == [src]


def test_a_clip_whose_conversion_failed_is_named_too_and_a_file_is_asked_once(project, encodes, monkeypatch):  # noqa: F811
    src, out = _owed(project)
    encodes.fails = [Path(out).name]
    asked, probe = [], nm.probe_video
    monkeypatch.setattr(nm, "probe_video", lambda path: asked.append(path) or probe(path))

    async def run():
        doc = json.loads((project / "project.json").read_text(encoding="utf-8"))
        await projects_mod._ensure_background_normalize(PID, project, doc)
        await _until(lambda: projects_mod._look_migration_worker is None)

    _in_time(run())
    assert projects_mod.BACKGROUND_NORMALIZE_KEY not in (project / "project.json").read_text(encoding="utf-8")
    before = len(asked)
    assert [_noted("sample_frame", {"at": at}) is None for at in (1, 2)] == [False, False] and len(asked) == before


# --------------------------------------------------------------------------- stills

SCENE = ("format=yuv444p,scale=out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,"
         "zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt2020:t=arib-std-b67:m=bt2020nc:r=tv:npl=203,format=yuv420p10le,"
         "setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv")


def _rgb(path, size=(96, 96)) -> bytes:
    return subprocess.run([nm.ffmpeg_bin(), "-v", "error", "-i", str(path), "-frames:v", "1", "-vf", f"scale={size[0]}:{size[1]}:flags=area",
                           "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True, check=True, timeout=60).stdout


def _apart(a: bytes, b: bytes) -> float:
    return sum(abs(x - y) for x, y in zip(a, b)) / len(a)


def test_a_still_of_an_hdr_clip_has_the_colors_of_the_converted_one(tmp_path):
    """A frame, a sheet of times, of a clip and of several, and every frame of a window."""
    if not (nm._has_zscale() and nm._has_lut3d()):
        pytest.skip("this ffmpeg has no zscale or lut3d")
    src, converted = tmp_path / "phone.mov", tmp_path / "converted.mp4"
    subprocess.run([nm.ffmpeg_bin(), "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=360x638:rate=10:duration=2", "-vf", SCENE,
                    "-c:v", "libx265", "-preset", "ultrafast", "-crf", "12", "-x265-params", "log-level=error", str(src)], check=True, timeout=60)
    assert nm.probe_video(str(src))["color_transfer"] == "arib-std-b67"
    assert nm.normalize(str(src), str(converted), "sdr_bt709") == str(converted)

    def still(clip, name, *args):
        out = tmp_path / f"{Path(clip).stem}-{name}"
        r = subprocess.run([sys.executable, str(REPO_ROOT / "steps" / "media" / "snapshot.py"), *args, "--out", str(out)],
                           capture_output=True, text=True, encoding="utf-8", timeout=120)
        assert r.returncode == 0, r.stderr
        return out / "frame_0003.jpg" if out.is_dir() else out

    kinds = {"one.jpg": ["--at", "0.5"], "one.png": ["--at", "0.5"], "times.jpg": ["--at", "0.5", "--at", "1.5"],
             "grid.jpg": ["--cols", "2", "--rows", "2"], "frames": ["--frames", "all", "--end", "1"]}
    apart = {}
    for name, args in kinds.items():
        apart[name] = _apart(*(_rgb(still(clip, name, "--input", str(clip), *args)) for clip in (src, converted)))
    apart["clips.jpg"] = _apart(*(_rgb(still(clip, "clips.jpg", "--inputs", str(clip), "--names", "a", "--cols", "3")) for clip in (src, converted)))
    raw = tmp_path / "raw.png"
    subprocess.run([nm.ffmpeg_bin(), "-y", "-v", "error", "-ss", "0.5", "-i", str(src), "-frames:v", "1", str(raw)], check=True, timeout=60)
    pale = _apart(_rgb(raw), _rgb(tmp_path / "converted-one.png"))
    assert pale > 15 and max(apart.values()) < 3, (pale, apart)
