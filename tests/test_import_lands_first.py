"""A clip added to a project (POST /projects/{id}/sources) joins it on the file as it came; its colour conversion runs
behind its preview and moves the clip onto the converted file when it is done.

Driven through the route, so each test also says what a client sees. Encodes, probes and lib.ingest.ingest_source are
mocked (nothing spawns ffmpeg); the harness is tests/test_background_normalize.py's, whose subject is the same
conversion for a project created with its clips.
"""
import asyncio
import json
import os
import shutil
from pathlib import Path
from types import SimpleNamespace

import pytest

import lib.ingest as ingest_mod
import serve.routes.projects as projects_mod
from lib.normalize import normalized_output_path
from lib.project_tracks import track_items
from lib.proxy import proxy_path_for
from serve import provenance
from serve.routes.projects import (
    BACKGROUND_NORMALIZE_KEY, _ensure_background_normalize, get_project, ingest_project_source, save_project)
from tests.test_background_normalize import (  # noqa: F401  (fixtures)
    PID, _clean_state, _converted, _make_project, _read, _settle, _swapped, _write, encodes, probes, workspace)

SDR = "sdr_bt709"


@pytest.fixture
def ingests(monkeypatch, probes):  # noqa: F811
    """lib.ingest.ingest_source without ffmpeg, and the mode of each call. Every file is an HLG clip nobody converted
    yet (`probes`); "eager" converts it before it answers, as the real one does. Its own probe isn't in the count."""
    probes["transfer"] = "arib-std-b67"
    modes = []

    def ingest(project_dir, path, color_space, mode="eager", *, proxy=True, should_stop=None, on_probe=None):
        modes.append(mode)
        if on_probe is not None:
            on_probe({"color_transfer": probes["transfer"], "codec": "h264", "pix_fmt": "yuv420p"})
        src = str(path)
        if mode == "eager":
            src = _swapped(Path(path), color_space)
            Path(src).write_bytes(b"converted inline")
        return {"type": "video", "src": src, "start": 0.0, "end": 0.0, "sourceDuration": 5.0,
                "sourceWidth": 3840, "sourceHeight": 2160}

    monkeypatch.setattr(projects_mod, "ingest_source", ingest)
    return modes


@pytest.fixture
def project(workspace) -> Path:  # noqa: F811
    """An SDR project with one older clip on its timeline, on a file that was never converted either."""
    return _make_project(workspace, lazy=False, color_space=SDR)[0]


def _clip(project_dir: Path, name: str = "phone.MOV") -> Path:
    path = project_dir / name
    path.write_bytes(b"footage")
    return path


def _request(frames: list | None = None):
    publish = (lambda project_id, frame: frames.append(frame)) if frames is not None else (lambda *a: None)
    return SimpleNamespace(headers={}, app=SimpleNamespace(state=SimpleNamespace(broadcaster=SimpleNamespace(publish=publish))))


async def _add(project_dir: Path, path: Path, frames: list | None = None, **body) -> dict:
    """The route, then its job to the end. The clip the job answers with."""
    answer = await ingest_project_source(PID, _request(frames), {"path": str(path), **body}, project_dir)
    job = projects_mod._ingest_jobs[json.loads(answer.body)["job_id"]]
    await job.task
    assert job.status == "done", job.error
    return job.result


def _source(project_dir: Path, clip: dict) -> dict:
    return next(s for s in _read(project_dir)["sources"] if s["id"] == clip["id"])


def _place(project_dir: Path, item_id: str, src: str) -> None:
    project = _read(project_dir)
    project["tracks"][0]["items"].append({
        "id": item_id, "type": "video", "src": src, "start": 5.0, "end": 9.0, "inPoint": 1.0, "outPoint": 5.0,
        "sourceWidth": 3840, "sourceHeight": 2160})
    _write(project_dir, project)


def _item(project_dir: Path, item_id: str) -> dict:
    return next(i for lane in track_items(_read(project_dir)) for i in lane if i["id"] == item_id)


# --------------------------------------------------------------------------- the clip and its conversion

def test_the_clip_is_there_before_its_conversion_and_moves_onto_it(project, encodes, ingests):  # noqa: F811
    path = _clip(project)
    settings = _read(project)["settings"]

    async def run():
        encodes.gate = asyncio.Event()
        clip = await _add(project, path)
        assert ingests == ["lazy"]
        assert clip["src"] == str(path)
        # Its preview is made behind the answer, so on a slow machine it is in the project already.
        assert {**_source(project, clip), "proxySrc": None} == {**clip, "proxySrc": None}
        assert clip[BACKGROUND_NORMALIZE_KEY] is True
        _place(project, "dropped", clip["src"])     # a person drops it while it converts
        while not encodes.normalize:
            await asyncio.sleep(0)
        # Its preview was made first, from the file as it came.
        assert (str(path), proxy_path_for(str(path))) in encodes.proxy
        encodes.gate.set()
        await _settle()
        return clip

    clip = asyncio.run(run())
    converted = _swapped(path, SDR)
    assert encodes.normalize == [(str(path), converted)]
    for item in (_source(project, clip), _item(project, "dropped")):
        assert item["src"] == converted
        assert item["proxySrc"] == proxy_path_for(converted)
        assert BACKGROUND_NORMALIZE_KEY not in item
    assert _item(project, "dropped")["inPoint"] == 1.0
    assert _read(project)["settings"] == settings


def test_only_the_added_clip_is_converted(project, encodes, ingests):  # noqa: F811
    older = _read(project)["sources"][0]["src"]
    path = _clip(project)

    async def run():
        await _add(project, path)
        await _settle()
        await get_project(PID, project_dir=project)
        await _settle()

    asyncio.run(run())
    assert [src for src, _out in encodes.normalize] == [str(path)]
    assert _read(project)["sources"][0]["src"] == older


def test_a_clip_that_fits_the_project_is_not_marked(project, encodes, ingests, probes):  # noqa: F811
    path = _clip(project)
    probes["conformant"].add(str(path))

    async def run():
        clip = await _add(project, path)
        await _settle()
        return clip

    clip = asyncio.run(run())
    assert BACKGROUND_NORMALIZE_KEY not in clip
    assert _source(project, clip)["src"] == str(path)
    assert encodes.normalize == []
    assert probes["count"] == 0, "the import has probed it, nobody asks again"


def test_an_sdr_clip_in_an_hdr_project_keeps_its_file(workspace, encodes, ingests, probes):  # noqa: F811
    project = _make_project(workspace, lazy=False)[0]
    probes["transfer"] = "bt709"
    path = _clip(project)

    async def run():
        clip = await _add(project, path)
        await _settle()
        return clip

    source = _source(project, asyncio.run(run()))
    assert source["src"] == str(path)
    assert (source["normalizedSrc"], source["normalizedInPoint"]) == (_converted(path), 0)
    assert source["proxySrc"] == proxy_path_for(str(path))
    assert BACKGROUND_NORMALIZE_KEY not in source


def test_a_conversion_that_fails_leaves_the_clip_as_it_came_and_is_not_tried_at_every_opening(project, encodes, ingests):  # noqa: F811
    path = _clip(project)
    encodes.fail_normalize = True

    async def run():
        clip = await _add(project, path)
        await _settle()
        await get_project(PID, project_dir=project)
        await _settle()
        return clip

    source = _source(project, asyncio.run(run()))
    assert source["src"] == str(path)
    assert BACKGROUND_NORMALIZE_KEY not in source
    assert len(encodes.normalize) == 1


def test_a_restarted_serve_goes_on_at_the_next_opening(project, encodes, ingests):  # noqa: F811
    path = _clip(project)

    async def stopped():
        encodes.gate = asyncio.Event()
        clip = await _add(project, path)
        while not encodes.normalize:
            await asyncio.sleep(0)
        projects_mod._look_migration_worker.cancel()
        await asyncio.sleep(0.01)
        assert projects_mod._look_migration_units() == []
        return clip

    async def opened():
        encodes.gate = None
        await get_project(PID, project_dir=project)
        await get_project(PID, project_dir=project)
        await _settle()

    clip = asyncio.run(stopped())
    assert _source(project, clip)[BACKGROUND_NORMALIZE_KEY] is True
    asyncio.run(opened())
    assert len(encodes.normalize) == 2      # the one that was cut off, and one more
    assert _source(project, clip)["src"] == _swapped(path, SDR)


def test_a_mark_goes_when_its_clip_needs_nothing_and_stays_while_its_file_is_away(project, encodes, ingests, probes):  # noqa: F811
    fits, away = _clip(project, "fits.MOV"), project / "away.MOV"
    probes["conformant"].add(str(fits))
    doc = _read(project)
    doc["sources"] += [{"id": path.stem, "type": "video", "src": str(path), BACKGROUND_NORMALIZE_KEY: True} for path in (fits, away)]
    _write(project, doc)

    async def run():
        await get_project(PID, project_dir=project)
        await _settle()

    asyncio.run(run())
    assert [BACKGROUND_NORMALIZE_KEY in s for s in _read(project)["sources"]] == [False, False, True]
    assert encodes.normalize == []


def test_a_clip_added_while_the_projects_own_are_converted(workspace, encodes, ingests):  # noqa: F811
    """The project was created with a clip that still converts: its marker stands until both are done."""
    project, first = _make_project(workspace, color_space=SDR)
    path = _clip(project)

    async def run():
        encodes.gate = asyncio.Event()
        await _ensure_background_normalize(PID, project, _read(project), created=True)
        clip = await _add(project, path)
        settings = _read(project)["settings"]
        assert settings[BACKGROUND_NORMALIZE_KEY] is True and "normalize" not in settings
        encodes.gate.set()
        await _settle()
        return clip

    source = _source(project, asyncio.run(run()))
    assert [src for src, _out in encodes.normalize] == [str(first), str(path)]
    assert source["src"] == _swapped(path, SDR)
    doc = _read(project)
    assert doc["sources"][0]["src"] == _swapped(first, SDR)
    assert BACKGROUND_NORMALIZE_KEY not in source and BACKGROUND_NORMALIZE_KEY not in doc["settings"]


@pytest.mark.parametrize("mode", ["lazy", "eager"])
def test_a_project_that_names_a_mode_has_the_clip_converted_first(project, encodes, ingests, mode):  # noqa: F811
    doc = _read(project)
    doc["settings"]["normalize"] = mode
    _write(project, doc)
    path = _clip(project)

    async def run():
        clip = await _add(project, path)
        await _settle()
        return clip

    clip = asyncio.run(run())
    assert ingests == ["eager"]
    assert clip["src"] == _swapped(path, SDR)
    assert BACKGROUND_NORMALIZE_KEY not in clip
    assert encodes.normalize == []
    assert _read(project)["settings"]["normalize"] == mode


def test_a_converted_file_of_that_name_is_never_taken_for_this_clips(project, encodes, ingests):  # noqa: F811
    """`phone.MOV` was added and deleted, or `phone.mp4` is another clip: its converted file has the name this one
    gets, and may be newer than this clip's file. So this clip is converted before it joins."""
    path = _clip(project)
    Path(_swapped(path, SDR)).write_bytes(b"another clip")

    async def run():
        clip = await _add(project, path)
        await _settle()
        return clip

    clip = asyncio.run(run())
    assert ingests == ["lazy", "eager"]
    assert clip["src"] == _swapped(path, SDR)
    assert Path(clip["src"]).read_bytes() == b"converted inline"
    assert BACKGROUND_NORMALIZE_KEY not in clip


@pytest.mark.parametrize("together", [True, False])
def test_two_clips_of_one_name_show_their_own_footage(project, encodes, probes, monkeypatch, tmp_path, together):  # noqa: F811
    """`harbour.mov` and `harbour.mp4`, through the real `ingest_source`: a converted file is named after the stem."""
    probes["transfer"] = "arib-std-b67"
    monkeypatch.setattr(ingest_mod, "probe_video", lambda _p: {
        "color_transfer": "arib-std-b67", "codec": "h264", "pix_fmt": "yuv420p", "display_width": 3840, "display_height": 2160})
    monkeypatch.setattr(ingest_mod, "get_duration", lambda _p: 5.0)
    monkeypatch.setattr(ingest_mod, "is_silent_audio", lambda _p: False)
    monkeypatch.setattr(ingest_mod, "normalize", lambda src, out, *a, **kw: Path(out).write_bytes(b"converted inline"))
    outside = [_clip(tmp_path, "harbour.mov"), _clip(tmp_path, "harbour.mp4")]

    async def run():
        if together:
            clips = await asyncio.gather(*(_add(project, p) for p in outside))
        else:
            clips = []
            for p in outside:
                clips.append(await _add(project, p))
                await _settle()
        await _settle()
        return clips

    first, second = asyncio.run(run())
    came_as = [Path(c["src"]) for c in (first, second)]
    # The first one to come keeps its name; of two at once that is either.
    assert [p.name for p in came_as] in [["harbour.mov", "harbour_clip2.mp4"], ["harbour_clip2.mov", "harbour.mp4"]][:2 if together else 1]
    assert {p.parent for p in came_as} == {Path(project)}
    assert sorted(encodes.normalize) == sorted((str(p), _swapped(p, SDR)) for p in came_as)
    assert [_source(project, c)["src"] for c in (first, second)] == [_swapped(p, SDR) for p in came_as]


@pytest.mark.parametrize("age", [-100, 100])
def test_footage_named_like_anothers_conversion_stays_its_own(project, encodes, probes, monkeypatch, tmp_path, age):  # noqa: F811
    """A converted file out of an older project's folder, added beside another recording of its source's name. That one's
    conversion would write over it or, if it is the newer file, be taken for made, and the clip would show it."""
    probes["transfer"] = "arib-std-b67"
    monkeypatch.setattr(ingest_mod, "probe_video", lambda _p: {
        "color_transfer": "arib-std-b67", "codec": "h264", "pix_fmt": "yuv420p", "display_width": 3840, "display_height": 2160})
    monkeypatch.setattr(ingest_mod, "get_duration", lambda _p: 5.0)
    monkeypatch.setattr(ingest_mod, "is_silent_audio", lambda _p: False)
    clip = _clip(tmp_path, "harbour.mov")
    other = Path(_swapped(clip, SDR))
    other.write_bytes(b"footage of its own")
    os.utime(other, (clip.stat().st_mtime + age,) * 2)

    async def run():
        encodes.gate = asyncio.Event()      # the first one's conversion is still to come when the second is added
        clips = [await _add(project, p) for p in (clip, other)]
        encodes.gate.set()
        await _settle()
        return clips

    first, second = asyncio.run(run())
    assert Path(second["src"]).read_bytes() == b"footage of its own"
    assert _source(project, first)["src"] == _swapped(Path(first["src"]), SDR) != second["src"]


def test_the_converted_file_came_from_where_the_clip_did(project, encodes, ingests):  # noqa: F811
    path = _clip(project)

    async def run():
        await _add(project, path, provenance={"kind": "stock", "source": "openverse", "title": "Harbour"})
        await _settle()

    asyncio.run(run())
    record = provenance.merged(project)
    converted = record[provenance.key_for(project, _swapped(path, SDR))]
    assert (converted["kind"], converted["source"], converted["title"]) == ("stock", "openverse", "Harbour")
    assert converted["bytes"] == len(b"converted")


# --------------------------------------------------------------------------- what happens meanwhile

def test_twenty_clips_at_once_all_land_and_convert_one_by_one(project, encodes, ingests, monkeypatch):  # noqa: F811
    import serve.routes.steps as steps_mod
    running, most = [], []
    convert = steps_mod.run_normalize_job

    async def counted(*args, **kwargs):
        running.append(1)
        most.append(len(running))
        await asyncio.sleep(0.001)
        await convert(*args, **kwargs)
        running.pop()

    monkeypatch.setattr(steps_mod, "run_normalize_job", counted)
    paths = [_clip(project, f"take-{i}.MOV") for i in range(20)]

    async def run():
        clips = await asyncio.gather(*(_add(project, p) for p in paths))
        await _settle()
        return clips

    clips = asyncio.run(run())
    sources = _read(project)["sources"][1:]
    assert len({c["id"] for c in clips}) == len(sources) == 20
    assert {s["src"] for s in sources} == {_swapped(p, SDR) for p in paths}
    assert not any(BACKGROUND_NORMALIZE_KEY in s for s in sources)
    assert max(most) == 1


def test_a_preview_does_not_wait_for_a_conversion(project, encodes, ingests, probes):  # noqa: F811
    long, short = _clip(project, "long.MOV"), _clip(project, "short.MOV")
    probes["conformant"].add(str(short))

    async def run():
        encodes.gate = asyncio.Event()
        await _add(project, long)
        while not encodes.normalize:
            await asyncio.sleep(0)
        clip = await _add(project, short)
        for _ in range(200):
            await asyncio.sleep(0.001)
            if "proxySrc" in _source(project, clip):
                break
        assert _source(project, clip)["proxySrc"] == proxy_path_for(str(short))
        assert projects_mod._look_migration_converting.src == str(long)
        encodes.gate.set()
        await _settle()

    asyncio.run(run())
    assert _read(project)["sources"][1]["src"] == _swapped(long, SDR)


def test_the_color_space_changed_meanwhile(project, encodes, ingests):  # noqa: F811
    path = _clip(project)

    async def run():
        encodes.gate = asyncio.Event()
        clip = await _add(project, path)
        while not encodes.normalize:
            await asyncio.sleep(0)
        doc = _read(project)
        doc["settings"]["colorSpace"] = "hdr_pq"
        _write(project, doc)
        encodes.gate.set()
        await _settle()
        # Not moved onto a file in the old space, and still owed one in the new.
        source = _source(project, clip)
        assert source["src"] == str(path)
        assert source[BACKGROUND_NORMALIZE_KEY] is True
        await get_project(PID, project_dir=project)
        await _settle()
        return clip

    source = _source(project, asyncio.run(run()))
    assert source["src"] == _swapped(path, "hdr_pq")
    assert BACKGROUND_NORMALIZE_KEY not in source


@pytest.mark.parametrize("when", ["queued", "converting"])
def test_a_project_deleted_meanwhile_does_not_come_back(project, encodes, ingests, monkeypatch, when):  # noqa: F811
    import serve.routes.steps as steps_mod
    from serve.jobs import set_done
    started = []

    async def convert(job_id, src, color_space, *, out=None, wanted=False):
        started.append(src)
        await encodes.gate.wait()
        set_done(job_id, {"path": out, "skipped": False})       # even one that ended well

    monkeypatch.setattr(steps_mod, "run_normalize_job", convert)
    first, second = _clip(project, "first.MOV"), _clip(project, "second.MOV")

    async def run():
        encodes.gate = asyncio.Event()
        await _add(project, first)
        if when == "queued":
            await _add(project, second)
        while not started:
            await asyncio.sleep(0)
        shutil.rmtree(project)
        encodes.gate.set()
        await _settle()

    asyncio.run(run())
    assert not project.exists()


# --------------------------------------------------------------------------- a save built on the time before

async def _save(project_dir: Path, **body) -> dict:
    """PUT /projects/{id}: `body` as the route gets it, parsed from text, so nothing of the test's own is changed by it."""
    return await save_project(PID, SimpleNamespace(headers={}), json.loads(json.dumps({"id": PID, **body})), _request(), project_dir)


def _landed(project_dir: Path, path: Path) -> dict:
    async def run():
        clip = await _add(project_dir, path)
        await _settle()
        return clip
    return asyncio.run(run())


def test_a_save_that_still_names_the_clips_first_file_gets_the_converted_one(project, encodes, ingests):  # noqa: F811
    """The timeline drop places the import's answer, an agent the path it remembers, an undo the item as it was."""
    path = _clip(project)
    clip = _landed(project, path)
    before = _read(project)
    dropped = {"id": "dropped", "type": "video", "src": clip["src"], "start": 5.0, "end": 9.0, "inPoint": 0.0, "outPoint": 4.0,
               "sourceWidth": 3840, "sourceHeight": 2160}

    async def run():
        await _save(project, tracks=[{"id": "main", "items": [*before["tracks"][0]["items"], dropped]}],
                    sources=[before["sources"][0], clip])
        await _settle()

    asyncio.run(run())
    converted = _swapped(path, SDR)
    assert clip["src"] == str(path)
    assert _item(project, "dropped")["src"] == converted
    source = _source(project, clip)
    assert source["src"] == converted
    assert BACKGROUND_NORMALIZE_KEY not in source
    assert _item(project, "clip-0") == before["tracks"][0]["items"][0]


def test_a_save_keeps_an_original_that_was_there_and_a_file_that_only_shares_the_name(project, encodes, ingests):  # noqa: F811
    path = _clip(project)
    clip = _landed(project, path)
    _place(project, "on purpose", str(path))        # on the original already, in the file on disk
    items = _read(project)["tracks"][0]["items"]
    asyncio.run(_save(project, tracks=[{"id": "main", "items": [dict(i) for i in items]}]))
    assert _item(project, "on purpose")["src"] == str(path)

    twin = _clip(project, "phone.mp4")              # which of the two was converted, nobody can say any more
    asyncio.run(_save(project, tracks=[{"id": "main", "items": [*items, {**items[0], "id": "twin", "src": str(twin)}]}]))
    assert _item(project, "twin")["src"] == str(twin)
    assert _source(project, clip)["src"] == _swapped(path, SDR)


@pytest.mark.parametrize("name", ["phone.mp4", "phone.MOV"])
def test_a_save_keeps_another_recording_that_took_the_place_of_the_converted_one(project, encodes, ingests, name):  # noqa: F811
    """A team replaces a clip's file, under another ending or under the same name."""
    path = _clip(project)
    _landed(project, path)
    path.unlink()
    other = _clip(project, name)
    later = os.path.getmtime(_swapped(path, SDR)) + 5
    os.utime(other, (later, later))
    items = _read(project)["tracks"][0]["items"]
    asyncio.run(_save(project, tracks=[{"id": "main", "items": [*items, {**items[0], "id": "other", "src": str(other)}]}]))
    assert _item(project, "other")["src"] == str(other)


def test_the_name_rule_is_the_conversions():
    clip = Path("/a/phone.MOV")
    assert _swapped(clip, SDR) == normalized_output_path(str(clip), SDR, tonemapped=True)
    assert projects_mod.source_stem(_swapped(clip, SDR)) == os.path.splitext(str(clip))[0]
