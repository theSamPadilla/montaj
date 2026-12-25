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


def convert(d, name="speech.mp4", moved=("items", "sources")):
    """What the background conversion leaves: the clip converted beside itself, its sound encoded once more, and every item
    and source that played the original on it (`moved`: or only these)."""
    src = d / name
    out = Path(normalized_output_path(str(src), "sdr_bt709", tonemapped=True))
    subprocess.run([ffmpeg_bin(), "-v", "error", "-y", "-i", str(src), "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                    "-ac", "2", str(out)], check=True)
    p = project(d)
    clips = {"items": [it for t in p["tracks"] for it in t["items"]], "sources": p.get("sources") or []}
    for clip in [c for kind in moved for c in clips[kind]]:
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


def with_source(d):
    p = project(d)
    p["sources"] = [{"id": "s1", "type": "video", "src": str(d / "speech.mp4"), "sourceDuration": tc.SOURCE_S}]
    (d / "project.json").write_text(json.dumps(p))
    return d


def rows(plan):
    """A plan, without its hash and the name of the file it cuts."""
    return [line for line in Path(plan["plan"]).read_text().splitlines() if not line.startswith(("<!-- plan hash", "A = "))]


@pytest.mark.parametrize("moved", ["items", "sources"])
def test_a_recording_stays_one_when_only_its_clip_or_only_its_source_is_converted(tmp_path, stub_transcribe, monkeypatch, moved):
    calls = stub_transcribe(retake_transcript())
    (tmp_path / "a").mkdir(), (tmp_path / "b").mkdir()
    d = with_source(make_project(tmp_path / "a"))
    before = rows(run(d, monkeypatch=monkeypatch)[0])
    convert(d, moved=(moved,))
    assert rows(run(d, monkeypatch=monkeypatch)[0]) == before and len(calls) == 1
    d = with_source(make_project(tmp_path / "b"))
    assert plan_and_apply(d, monkeypatch, lambda: convert(d, moved=(moved,)))[1]["mode"] == "applied"


@pytest.mark.parametrize("part", ["file", "spec"])
def test_an_older_transcript_of_its_source_does_not_do_for_a_converted_clip(tmp_path, stub_transcribe, monkeypatch, part):
    """montaj's own transcripts from before the ones by runs are made again by a cut: one can hold the times of a part only,
    and then the rest of the speech would be cut away without a word."""
    words = retake_transcript()
    calls = stub_transcribe({**words, "montaj": {"by": "runs", "input": "file", "runs": [[0, 60]]}})
    older = {**words, "montaj": {"input": part, "offsets": "source"}}
    if part == "spec":
        older["transcription"] = words["transcription"][:len(words["transcription"]) // 2]
    (tmp_path / "a").mkdir(), (tmp_path / "b").mkdir()
    as_recorded, converted = make_project(tmp_path / "a", older), make_project(tmp_path / "b", older)
    clip = convert(converted)
    plan_and_apply(as_recorded, monkeypatch)
    calls.clear()
    plan, answer = plan_and_apply(converted, monkeypatch)
    heard = [c["input"] for c in calls if not c["input"].endswith("window.json")]      # a doubtful phrase heard once more
    assert heard == [str(clip)] and plan["transcribed"] == ["clip-0"]
    assert answer["mode"] == "applied" and timeline(converted)[-1]["outPoint"] == pytest.approx(timeline(as_recorded)[-1]["outPoint"], abs=0.1)
    assert json.loads((converted / "speech.json").read_text()) == older


def test_an_older_transcript_is_used_with_a_warning_when_the_clip_cannot_be_heard(tmp_path, stub_transcribe, monkeypatch):
    stub_transcribe({}, fail="transcription_failed")
    d = make_project(tmp_path, {**retake_transcript(), "montaj": {"input": "file", "offsets": "source"}})
    clip = convert(d)
    plan, _ = run(d, monkeypatch=monkeypatch)
    assert not plan.get("silence")
    assert [w for w in plan["warnings"] if w.startswith(f"transcription failed for {clip.name} (an older transcript of its source is used)")]


def beside_another_recording(d):
    """The project's clip is a converted one that was brought in from elsewhere; a longer recording has its source's name."""
    clip = convert(d)
    (d / "speech.mp4").unlink()
    subprocess.run([ffmpeg_bin(), "-v", "error", "-y", "-f", "lavfi", "-i", "aevalsrc=0.4*sin(880*t)*lt(mod(t\\,4)\\,1):s=48000:d=60",
                    "-f", "lavfi", "-i", "color=c=red:s=64x64:r=10:d=60", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    "-shortest", str(d / "speech.mov")], check=True)
    return clip


def test_another_recording_with_the_name_of_its_source_lends_no_words(tmp_path, stub_transcribe, monkeypatch):
    words = retake_transcript()
    calls = stub_transcribe(words)
    d = make_project(tmp_path, {**words, "transcription": [{**w, "text": " other"} for w in words["transcription"]]})
    clip = beside_another_recording(d)
    plan, _ = run(d, monkeypatch=monkeypatch)
    assert [c["input"] for c in calls] == [str(clip)] and " other" not in Path(plan["plan"]).read_text()


def test_another_recording_with_the_name_of_its_source_gives_no_silences(tmp_path, stub_transcribe, monkeypatch):
    stub_transcribe({}, fail="transcription_failed")
    d = make_project(tmp_path)
    beside_another_recording(d)
    beside, _ = run(d, monkeypatch=monkeypatch)
    (d / "speech.mov").unlink()
    alone, _ = run(d, monkeypatch=monkeypatch)
    assert beside["silence"] and beside["kept"] == alone["kept"] and beside["duration"] == alone["duration"]


def test_a_cut_stands_when_its_clip_is_converted_after_it(tmp_path, stub_transcribe, monkeypatch):
    calls = stub_transcribe(retake_transcript())
    d = with_source(make_project(tmp_path))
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
