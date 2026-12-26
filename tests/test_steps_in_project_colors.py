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
from pathlib import Path

import pytest

import lib.normalize as nm
import serve.routes.projects as projects_mod
from lib.disk_space import DiskFull
from serve.jobs import _STEP_JOBS, get_job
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
    """A project folder in the workspace; every .mov in it is a phone's HLG clip, every .AVIF an HDR photo, all else SDR."""
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(tmp_path / "Montaj"))
    folder = tmp_path / "Montaj" / "film"
    folder.mkdir(parents=True)
    monkeypatch.setattr(nm, "probe_video", lambda path: (HLG if str(path).endswith((".mov", ".AVIF")) else SDR) if os.path.isfile(path) else None)
    monkeypatch.setattr(nm, "is_normalized", lambda path, info, space: (info["color_transfer"] == "arib-std-b67") == (space == "hdr_hlg"))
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


def _run(name: str, body: dict, meanwhile=None) -> tuple[dict, list[str]]:
    return asyncio.run(_polled(name, body, meanwhile))


def test_a_cut_out_is_made_from_the_file_that_is_there(project, encodes):  # noqa: F811
    src, out = _clip(project)
    Path(out).write_bytes(b"converted before")
    job, _ = _run("remove_bg", {"input": src})
    assert job["result"]["read"] == [out] and "note" not in job["result"] and encodes.ran == []


def test_a_clip_nobody_converts_yet_is_converted_first(project, encodes, monkeypatch):  # noqa: F811
    """At the priority of an export's conversion, not of one nobody waits for."""
    src, out = _clip(project)
    asked = []
    monkeypatch.setattr(nm, "_run_atomic_encode", lambda *a, priority, **kw: asked.append(priority) or encodes(*a, **kw))
    job, notes = _run("remove_bg", {"input": src})
    assert job["result"]["read"] == [out] and encodes.ran == [Path(out).name] and asked == [None]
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


def test_a_clip_outside_the_folder_goes_by_the_project_the_step_names(project, encodes, tmp_path):  # noqa: F811
    (tmp_path / "Videos").mkdir()
    src, out = _clip(tmp_path / "Videos")
    job, _ = _run("remove_bg", {"input": src, "out": str(project / "cut.mov"), "_project": PID})
    assert job["result"]["read"] == [out]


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


def test_two_steps_on_one_clip_convert_it_once(project, encodes):  # noqa: F811
    src, out = _clip(project)

    async def both():
        return await asyncio.gather(_polled("remove_bg", {"input": src}), _polled("remove_bg", {"input": src}))

    assert [job["result"]["read"] for job, _ in asyncio.run(both())] == [[out]] * 2
    assert encodes.ran == [Path(out).name]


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

    job, _ = asyncio.run(run())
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

    job, notes = asyncio.run(run())
    assert job["result"]["read"] == [out] and encodes.ran == [Path(out).name]
    assert notes == ["The project's clips are converted to its colors first."]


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
