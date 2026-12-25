"""lib/converted.py: a converted clip, the file it was made from, and that file's transcript."""
import json
import os
import re
import sys
import unicodedata
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from cli.commands.clean import KNOWN_LOOKS  # noqa: E402
from lib import converted, disk_space, ingest, speech_text, speech_units  # noqa: E402
from lib.look import MASTER_LOOK  # noqa: E402
from lib.normalize import normalized_output_path  # noqa: E402
from lib.proxy import proxy_path_for  # noqa: E402
from lib.speech_lines import sidecar_for  # noqa: E402
from project import init  # noqa: E402
from serve import save_media  # noqa: E402

NAMES = [dict(color_space="sdr_bt709", tonemapped=True), dict(color_space="sdr_bt709", tonemapped=False),
         dict(color_space="hdr_hlg", tonemapped=False, sdr_stretch=True), dict(color_space="hdr_pq", tonemapped=False),
         dict(color_space="sdr_bt709", tonemapped=True, look="vivid1")]


def words(p, text="hello"):
    p.write_text(json.dumps({"transcription": [{"text": f" {text}", "offsets": {"from": 0, "to": 500}}]}))
    return str(p)


@pytest.mark.parametrize("how", NAMES)
def test_every_name_a_conversion_gets_leads_back_to_its_source(tmp_path, how):
    src = tmp_path / "IMG_4312.MOV"
    out = normalized_output_path(str(src), how.pop("color_space"), **how)
    Path(out).touch()
    assert converted.source_stem(out) == str(tmp_path / "IMG_4312")
    assert converted.original_of(out) == out                # its source is gone
    src.touch()
    assert converted.original_of(out) == str(src)
    transcript = words(tmp_path / "IMG_4312.json")
    assert sidecar_for({"src": out}) == transcript
    assert speech_text._media_for({"src": out}, transcript) == str(src)      # heard where the plan was measured


@pytest.mark.parametrize("name", ["talk.mp4", "talk_normalized_loud.mp4", "talk_normalized_sdr_bt709.mov", "talk_nobg.mov",
                                  "talk_normalized_sdr_bt709_cut.mp4", f"talk_normalized_sdr_bt709_{MASTER_LOOK}_cut.mp4",
                                  "talk_normalized_hdr_hlg_w203_cut.mp4", "talk_normalized_sdr_bt709_clip2.mp4"])
def test_any_other_file_is_its_own_source(tmp_path, name):
    (tmp_path / "talk.mov").touch()
    words(tmp_path / "talk.json") if name != "talk.mp4" else None
    path = str(tmp_path / name)
    assert converted.source_stem(path) is None and converted.original_of(path) == path
    assert sidecar_for({"src": path}) is None


def test_a_transcript_of_its_own_comes_first(tmp_path):
    out = tmp_path / "talk_normalized_sdr_bt709.mp4"
    (tmp_path / "talk.mov").touch()
    words(tmp_path / "talk.json", "theirs")
    own = words(tmp_path / "talk_normalized_sdr_bt709.json", "own")
    assert sidecar_for({"src": str(out)}) == own
    assert speech_text._media_for({"src": str(out)}, own) == str(out)


def test_two_clips_of_one_name_leave_it_open_whose_transcript_it_is(tmp_path):
    out = str(tmp_path / "talk_normalized_sdr_bt709.mp4")
    for n in ("talk.mov", "talk.MP4"):
        (tmp_path / n).touch()
    words(tmp_path / "talk.json")
    assert converted.original_of(out) == out and sidecar_for({"src": out}) is None


@pytest.mark.parametrize("block, heard", [(None, False), ({"by": "runs", "input": "file"}, False), ({"input": "spec"}, True)])
def test_which_transcripts_of_its_source_do_for_a_clip_without_one(tmp_path, block, heard):
    """A person's own and one by runs do. Every step that asks for the missing ones hears the clip otherwise, `place` too."""
    clip = str(tmp_path / "talk_normalized_sdr_bt709.mp4")
    words(tmp_path / "talk.json")
    if block:
        (tmp_path / "talk.json").write_text(json.dumps({**json.loads((tmp_path / "talk.json").read_text()), "montaj": block}))
    before, calls = (tmp_path / "talk.json").read_bytes(), []

    def transcribe(src, prefix, model, language):
        calls.append(src)
        words(Path(prefix + ".json"), "its own")

    project = {"tracks": [{"id": "t", "items": [{"id": i, "type": "video", "src": clip, "start": 0, "end": 1} for i in ("a", "b")]}]}
    done, failed, warnings = speech_units.transcribe_missing(project, "t", str(tmp_path / "project.json"), str(tmp_path), "m", "en", transcribe)
    assert calls == [clip] * heard and done == ["a", "b"] * heard and not failed and not warnings
    assert (tmp_path / "talk.json").read_bytes() == before
    assert sidecar_for({"src": clip}) == str(tmp_path / ("talk_normalized_sdr_bt709.json" if heard else "talk.json"))


def test_a_length_that_cannot_be_read_leaves_the_name_to_decide(tmp_path):
    clip, source = tmp_path / "talk_normalized_sdr_bt709.mp4", tmp_path / "talk.mov"
    clip.touch(), source.write_text("no clip")
    assert converted.is_as_long(str(clip), str(source)) and converted.is_as_long(str(clip), str(tmp_path / "gone.mov"))


def test_the_transcript_outlives_its_source(tmp_path):
    out = str(tmp_path / "talk_normalized_sdr_bt709.mp4")
    transcript = words(tmp_path / "talk.json")
    assert sidecar_for({"src": out}) == transcript
    assert speech_text._media_for({"src": out, "normalizedSrc": "other.mp4"}, transcript) == out


@pytest.mark.parametrize("beside, name, for_a_new_file, for_one_in_place", [
    ("harbour.mov", "harbour.mp4", True, True),
    ("Harbour.MOV", "harbour.mts", True, True),                             # one stem on macOS and Windows
    (unicodedata.normalize("NFD", "h\u00e4fen.mov"), "h\u00e4fen.mp4", True, True),
    ("harbour.mp4", "harbour.mp4", True, False),                            # the file itself
    ("harbour_normalized_sdr_bt709.mp4", "harbour.mp4", True, False),       # its own, or of a clip that is gone
    ("harbour_proxy_hlg_h264.mp4", "harbour.mp4", True, False),
    *((n, "harbour.mp4", False, False) for n in (
        "harbour.json", "harbour.srt", "harbour.jpg", "harbour.wav", "harbour_roll.mov", "harbour_clip2.mov",
        "harbour2.mov", "old harbour.mov", "harbour_roll_normalized_sdr_bt709.mp4", "harbour.mov.part")),
    ("harbour.mov", "harbour.jpg", False, False),
    ("harbour.mov", "harbour_normalized_sdr_bt709.mp4", True, False),       # the clip beside it is converted onto that name
    ("Harbour.MOV", "harbour_normalized_hdr_hlg.mov", True, False),
    *(("harbour.mov", f"harbour_proxy_{look}{tag}.mp4", True, False) for look in KNOWN_LOOKS for tag in ("", "_h264")),
    ("harbour.mov", "harbour_normalized_sdr_bt709_proxy_natural1_h264.mp4", True, False),       # the converted clip's own preview
    *(("harbour.mov", n, False, False) for n in (
        "harbour_normalized_sdr_bt709_cut.mp4", "harbour_normalized.mp4", "harbour_roll_normalized_sdr_bt709.mp4", "harbour_roll_proxy_natural1_h264.mp4",
        "harbour_proxy_1080.mp4", "harbour_proxy_.mp4", "harbour_Proxy.mov", "harbour_proxy_natural1_h264_clip2.mp4", "harbour_proxy_natural1_1.mp4")),
    ("harbour.wav", "harbour_normalized_sdr_bt709.mp4", False, False),      # no clip, so nothing is converted
])
def test_a_stem_belongs_to_one_clip(tmp_path, beside, name, for_a_new_file, for_one_in_place):
    (tmp_path / beside).touch()
    assert converted.stem_is_taken(tmp_path, name) is for_a_new_file
    (tmp_path / name).touch()
    assert converted.stem_is_taken(str(tmp_path), name, in_place=True) is for_one_in_place


def test_the_name_a_preview_gets_today_is_known(tmp_path):
    (tmp_path / "harbour.mov").touch()
    assert converted.stem_is_taken(tmp_path, Path(proxy_path_for(str(tmp_path / "harbour.mov"))).name)


WAYS_IN = {
    "add": lambda src, folder: ingest._stage_into_project(src, folder, "x"),
    "create": lambda src, folder: init._copy_into_workspace(src, folder, "x"),
    "create, linked": lambda src, folder: init._copy_into_workspace(src, folder, "x", link=True),
    "save": lambda src, folder: save_media._publish(src, folder, Path(src).name),
}


@pytest.mark.parametrize("way", WAYS_IN)
@pytest.mark.parametrize("name, free", [
    ("A001_proxy_1080.mp4", None), ("A001_proxy_.mp4", None), ("A001_normalized_sdr_bt709.mp4", "A001_normalized_sdr_bt709_{}2.mp4"),
    *((f"A001_proxy_{look}{tag}.mp4", f"A001_proxy_{look}{tag}_{{}}2.mp4") for look in KNOWN_LOOKS for tag in ("", "_h264"))])
def test_every_way_into_a_project_finds_a_free_name(tmp_path, way, name, free):
    """The search used to ask for ever: `A001_proxy_1080_x2.mp4`, `..._x3.mp4` and every next one read as a preview of A001.mov too."""
    folder, away = tmp_path / "project", tmp_path / "card"
    folder.mkdir(), away.mkdir()
    (folder / "A001.mov").touch()
    (away / name).write_bytes(b"other footage")
    into = Path(WAYS_IN[way](str(away / name), str(folder)))
    assert into.name == (free or name).format("asset" if way == "save" else "x") and into.read_bytes() == b"other footage"


@pytest.mark.parametrize("way", WAYS_IN)
def test_no_way_into_a_project_gives_a_name_that_is_there(tmp_path, way):
    folder, away, tag = tmp_path / "project", tmp_path / "card", "asset" if way == "save" else "x"
    folder.mkdir(), away.mkdir()
    (folder / "cover.png").write_bytes(b"the first one")
    second = folder / f"cover_{tag}2.png"
    if os.name == "nt":
        second.write_bytes(b"another one")
    else:
        second.symlink_to(tmp_path / "gone.png")        # a link to nothing: a copy to its name would be written there
    (away / "cover.png").write_bytes(b"the second one")
    into = Path(WAYS_IN[way](str(away / "cover.png"), str(folder)))
    assert into.name == f"cover_{tag}3.png" and into.read_bytes() == b"the second one"
    assert (folder / "cover.png").read_bytes() == b"the first one" and not (tmp_path / "gone.png").exists()


@pytest.mark.parametrize("way", WAYS_IN)
def test_a_search_for_a_free_name_ends_whatever_the_rule_says(tmp_path, monkeypatch, way):
    for module in (ingest, init):
        monkeypatch.setattr(module, "stem_is_taken", lambda *_a: True)
    folder, clip = tmp_path / "project", tmp_path / "harbour.mov"
    folder.mkdir()
    names = []
    for _ in range(2):
        clip.touch()
        names.append(Path(WAYS_IN[way](str(clip), str(folder))).name)
    assert len(set(names)) == 2 and all(re.fullmatch(r"harbour_(?:x|asset)[0-9a-f]{12}\.mov", n) for n in names), names


def test_the_names_to_try_come_in_order_and_never_twice():
    tries = disk_space.names_to_try("a.mov", lambda _n, i: f"a_{i}.mov", first=1)
    found = [next(tries) for _ in range(disk_space.NUMBERED_NAMES + 101)]
    assert found[:3] == [("a.mov", False), ("a_1.mov", False), ("a_2.mov", False)]
    assert [r for _, r in found].count(True) == 100 and found[-100][1] and len({n for n, _ in found}) == len(found)


def test_nothing_is_taken_in_a_folder_that_is_not_there(tmp_path):
    assert converted.stem_is_taken(tmp_path / "gone", "harbour.mp4") is False
