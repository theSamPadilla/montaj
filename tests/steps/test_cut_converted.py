"""`cut` on a clip that serve converts to the project's color space meanwhile: its `src` moves onto the converted file while
whisper hears the original, or between the plan and its apply. Helpers are test_cut's."""
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_cut as tc  # noqa: E402
from test_cut import cc, make_project, retake_transcript, run, stub_transcribe  # noqa: E402,F401
from lib.common import ffmpeg_bin  # noqa: E402
from lib.normalize import normalized_output_path  # noqa: E402


def project(d):
    return json.loads((d / "project.json").read_text())


def convert(d, name="speech.mp4"):
    """What the background conversion leaves: the clip converted beside itself, its sound encoded once more, and every item
    and source that played the original on it."""
    src = d / name
    out = Path(normalized_output_path(str(src), "sdr_bt709", tonemapped=True))
    subprocess.run([ffmpeg_bin(), "-v", "error", "-y", "-i", str(src), "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                    "-ac", "2", str(out)], check=True)
    p = project(d)
    for clip in [it for t in p["tracks"] for it in t["items"]] + (p.get("sources") or []):
        if clip.get("src") == str(src):
            clip["src"] = str(out)
    (d / "project.json").write_text(json.dumps(p, indent=2))
    return out


def timeline(d):
    """The cut, without the names of its files and its new clips."""
    return [{k: v for k, v in it.items() if k not in ("src", "id")} for it in project(d)["tracks"][0]["items"]]


def plan_and_apply(d, monkeypatch, meanwhile=lambda: None):
    plan, _ = run(d, monkeypatch=monkeypatch)
    meanwhile()
    answer, _ = run(d, "--plan", plan["plan"], monkeypatch=monkeypatch)
    return plan, answer


def test_a_plan_still_applies_when_its_clip_was_converted_since(tmp_path, stub_transcribe, monkeypatch):
    calls = stub_transcribe(retake_transcript())
    (tmp_path / "a").mkdir(), (tmp_path / "b").mkdir()
    as_it_was, converted = make_project(tmp_path / "a"), make_project(tmp_path / "b")
    plan_and_apply(as_it_was, monkeypatch)
    calls.clear()
    plan, answer = plan_and_apply(converted, monkeypatch, lambda: convert(converted))
    assert answer["mode"] == "applied" and not plan.get("silence")
    assert timeline(converted) == timeline(as_it_was)
    assert {it["src"] for it in project(converted)["tracks"][0]["items"]} == {normalized_output_path(str(converted / "speech.mp4"), "sdr_bt709", tonemapped=True)}
    assert len(calls) == 1


def test_a_clip_converted_while_whisper_hears_it_keeps_its_words(tmp_path, stub_transcribe, monkeypatch):
    calls = stub_transcribe(retake_transcript())
    d = make_project(tmp_path)
    hear = cc.transcribe_file

    def hear_while_converting(*a, **k):
        out = hear(*a, **k)
        convert(d)
        return out
    monkeypatch.setattr(cc, "transcribe_file", hear_while_converting)
    plan, answer = plan_and_apply(d, monkeypatch)
    assert not plan.get("silence") and plan["kept"]["lines"] > 0
    assert answer["mode"] == "applied" and len(calls) == 1


def test_a_plan_of_silences_still_applies_too(tmp_path, stub_transcribe, monkeypatch):
    stub_transcribe({}, fail="transcription_failed")
    d = make_project(tmp_path)
    plan, answer = plan_and_apply(d, monkeypatch, lambda: convert(d))
    assert plan["silence"] and answer["mode"] == "applied"


def test_a_cut_stands_when_its_clip_is_converted_after_it(tmp_path, stub_transcribe, monkeypatch):
    calls = stub_transcribe(retake_transcript())
    d = make_project(tmp_path)
    p = project(d)
    p["sources"] = [{"id": "s1", "type": "video", "src": str(d / "speech.mp4"), "sourceDuration": tc.SOURCE_S}]
    (d / "project.json").write_text(json.dumps(p))
    plan_and_apply(d, monkeypatch)
    convert(d)
    again, _ = run(d, monkeypatch=monkeypatch)
    assert again["mode"] == "already-cut"
    recut, _ = run(d, "--recut", monkeypatch=monkeypatch)
    assert recut["mode"] == "plan" and not recut.get("silence") and len(calls) == 1


def test_a_clip_placed_by_its_original_is_not_left_out_when_its_source_was_converted(tmp_path, stub_transcribe, monkeypatch):
    stub_transcribe(retake_transcript())
    d = make_project(tmp_path)
    out = convert(d)
    p = project(d)
    p["tracks"][0]["items"][0]["src"] = str(d / "speech.mp4")
    p["sources"] = [{"id": "s1", "type": "video", "src": str(out), "sourceDuration": tc.SOURCE_S}]
    assert cc._unplaced(p, str(d)) == []
    p["sources"][0]["src"] = str(d / "other.mp4")
    assert cc._unplaced(p, str(d)) == ["s1"]


def test_a_piece_cut_out_of_a_converted_clip_is_heard_itself(tmp_path, stub_transcribe, monkeypatch):
    """materialize_cut names a piece after its clip. The words of the whole recording are not the piece's."""
    whole = retake_transcript()
    heard = [w for w in whole["transcription"] if w["offsets"]["from"] >= 1000 and w["offsets"]["to"] <= 6000]
    heard = [{**w, "offsets": {k: v - 1000 for k, v in w["offsets"].items()}} for w in heard]
    calls = stub_transcribe({**whole, "transcription": heard})
    d = make_project(tmp_path, whole)
    clip = convert(d)
    subprocess.run([sys.executable, str(Path(__file__).resolve().parents[2] / "steps/transform/materialize_cut.py"), "--input", str(clip),
                    "--inpoint", "1", "--outpoint", "6"], check=True, capture_output=True)
    piece = clip.with_name(clip.stem + "_cut.mp4")
    p = project(d)
    p["tracks"][0]["items"][0].update(src=str(piece), sourceDuration=5.0)
    (d / "project.json").write_text(json.dumps(p))
    plan, _ = run(d, monkeypatch=monkeypatch)
    assert [c["input"] for c in calls] == [str(piece)] and not plan.get("silence")


def test_a_plan_is_refused_as_before_when_two_clips_have_the_name(tmp_path, stub_transcribe, monkeypatch, capsys):
    stub_transcribe(retake_transcript())
    d = make_project(tmp_path)
    plan, _ = run(d, monkeypatch=monkeypatch)
    convert(d)
    shutil.copy(d / "speech.mp4", d / "speech.mov")
    assert tc.refused(d, "--plan", plan["plan"], monkeypatch=monkeypatch, capsys=capsys) == "stale_plan"
