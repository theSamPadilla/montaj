"""lib/converted.py: a converted clip, the file it was made from, and that file's transcript."""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from lib import converted, speech_text  # noqa: E402
from lib.look import MASTER_LOOK  # noqa: E402
from lib.normalize import normalized_output_path  # noqa: E402
from lib.speech_lines import sidecar_for  # noqa: E402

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


def test_the_transcript_outlives_its_source(tmp_path):
    out = str(tmp_path / "talk_normalized_sdr_bt709.mp4")
    transcript = words(tmp_path / "talk.json")
    assert sidecar_for({"src": out}) == transcript
    assert speech_text._media_for({"src": out, "normalizedSrc": "other.mp4"}, transcript) == out
