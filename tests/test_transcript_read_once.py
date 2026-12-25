"""`cut` parses a transcript once a call, not once for every piece on the timeline (lib/speech_lines.read_once), and
reads one that was replaced, written just now or broken as it does without."""
import contextlib
import copy
import io
import itertools
import json
import os
import secrets
import shutil
import subprocess
import sys
import time
from datetime import datetime

import pytest

from lib import speech_lines as sl
from lib import speech_runs
from lib.common import ffmpeg_bin
from tests.steps import test_cut as tc
from tests.steps.test_cut import stub_transcribe  # noqa: F401  (the fixture)

LINES = ["apple river candle marble.", "pigeon lantern um velvet.", "copper meadow saddle.", "copper meadow saddle.",
         "thimble walrus juniper falcon.", "harbor nickel pepper.", "quartz raven sable tundra.", "umber violet.",
         "willow yonder zephyr basket.", "cobalt dagger ember.", "fennel garnet hazel.", "indigo jasper kettle."]


def transcript(*texts, language="en"):
    return json.dumps({"result": {"language": language}, "transcription": [
        {"text": f" {t}", "offsets": {"from": 400 * k, "to": 400 * k + 300}} for k, t in enumerate(texts)]})


def said(path):
    return [w.text for w in sl.load_words(str(path))]


@pytest.fixture
def settled(monkeypatch):
    """Every file counts as written long ago, so it is kept from its first read on."""
    monkeypatch.setattr(sl, "_SETTLED_NS", -10**9, raising=False)


@pytest.fixture
def parsed(monkeypatch):
    """Every text parsed as JSON from here on."""
    seen, real = [], json.loads

    def spy(text, *a, **kw):
        seen.append(text.decode() if isinstance(text, bytes) else text)
        return real(text, *a, **kw)
    monkeypatch.setattr(json, "loads", spy)
    return seen


class _Noon:
    now = staticmethod(lambda tz=None: datetime(2026, 1, 2, 12, tzinfo=tz))


def cut(d, *extra, monkeypatch):
    """One call of `cut`, its ids numbered and always at the same time of day: [its answer, the plan, the project]."""
    ids = itertools.count()
    monkeypatch.setattr(secrets, "token_hex", lambda n=16: f"{next(ids):0{2 * n}x}")
    monkeypatch.setattr(tc.cc, "datetime", _Noon)
    monkeypatch.setattr(sys, "argv", ["cut.py", "--project", str(d / "project.json"), *extra])
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        tc.cc.main()
    return [out.getvalue(), *((d / f).read_text(encoding="utf-8") for f in ("cut-plan.md", "project.json"))]


def pieces(project):
    return len(json.loads(project)["tracks"][0]["items"])


# ── how often ───────────────────────────────────────────────────────────────────────────────────────────────

def test_the_pieces_on_the_timeline_do_not_add_a_parse(tmp_path, monkeypatch, settled, parsed):
    d = tc.spoken_project(tmp_path, LINES, LINES[:4])
    files = [(d / f"vo{n}.json").read_text() for n in (0, 1)]

    def times(*extra):
        parsed.clear()
        _, _, project = cut(d, *extra, monkeypatch=monkeypatch)
        return pieces(project), max(parsed.count(text) for text in files)
    # what a transcript says about itself, its words, and in a plan the second listen, which may write to the file
    n, parses = times()
    assert n == 2 and parses <= 3
    n, parses = times("--plan", str(d / "cut-plan.md"))
    assert n > 12 and parses <= 2
    n, parses = times("--recut")
    assert n > 12 and parses <= 3


def test_nothing_is_kept_outside_the_call(tmp_path, monkeypatch, settled, parsed):
    p = tmp_path / "a.json"
    p.write_text(transcript("one", "two"))
    for _ in range(3):
        assert said(p) == ["one", "two"]
    assert len(parsed) == 3
    with sl.read_once():
        with sl.read_once():
            assert said(p) == said(p) == ["one", "two"]
        assert said(p) == ["one", "two"] and len(parsed) == 4        # one inside another ends nothing
    assert said(p) == ["one", "two"] and len(parsed) == 5
    with pytest.raises(SystemExit), sl.read_once():                  # as a refused cut ends
        said(p)
        sys.exit(1)
    assert sl._kept is None


# ── a file that changes ─────────────────────────────────────────────────────────────────────────────────────

def _replace(p, text):
    new = p.with_name("new")
    new.write_text(text)
    os.replace(new, p)


def _in_place(p, text):
    with open(p, "r+") as f:
        f.write(text)
        f.truncate()


@pytest.mark.parametrize("old_time_back", [False, True])
@pytest.mark.parametrize("now_says", [("uno", "two"), ("one", "two", "three")])
@pytest.mark.parametrize("write", [_replace, _in_place])
def test_a_change_from_outside_is_seen_at_the_next_look(tmp_path, settled, write, now_says, old_time_back):
    p = tmp_path / "a.json"
    p.write_text(transcript("one", "two"))
    item = {"src": str(tmp_path / "a.mp4")}
    with sl.read_once():
        assert said(p) == ["one", "two"] and sl.sidecar_for(item) and sl.transcript_head(str(p))["result"] == {"language": "en"}
        before = p.stat()
        time.sleep(0.02)                 # longer than one tick of a file system's clock
        write(p, transcript(*now_says, language="es"))
        if old_time_back:
            os.utime(p, ns=(before.st_atime_ns, before.st_mtime_ns))
            if os.name == "nt" and write is _in_place and p.stat().st_size == before.st_size:
                pytest.skip("Windows keeps no time of the last change: seen by the next call of cut")
        assert said(p) == list(now_says) and sl.transcript_head(str(p))["result"] == {"language": "es"}
        write(p, json.dumps({"keeps": [[0, 1]]}))
        assert sl.sidecar_for(item) is None
        p.unlink()
        assert sl.sidecar_for(item) is None
        with pytest.raises(FileNotFoundError):
            said(p)


def test_a_file_written_just_now_is_not_kept(tmp_path, monkeypatch):
    p = tmp_path / "a.json"
    at = [time.time_ns() - 10**8]        # two writes within one tick of a file system's clock (2 s on some): one stamp
    monkeypatch.setattr(sl, "_stamp", lambda path: (1, 2, 3, *at, *at))
    with sl.read_once():
        for text in ("one", "two"):
            p.write_text(transcript(text))
            assert said(p) == [text]
        at[0] -= 2 * sl._SETTLED_NS
        assert said(p) == ["two"]
        p.write_text(transcript("three"))
        assert said(p) == ["two"]        # by now it is kept: this is what the stamp guards


def test_a_file_that_changes_while_it_is_read_is_not_kept(tmp_path, monkeypatch, settled):
    p = tmp_path / "a.json"
    p.write_text(transcript("one"))
    real = sl._words

    def slow(path):
        out = real(path)
        if out[0].text == "one":
            _replace(p, transcript("two, longer"))
        return out
    monkeypatch.setattr(sl, "_words", slow)
    with sl.read_once():
        assert said(p) == ["one"]
        assert said(p) == ["two, longer"]


@pytest.mark.parametrize("broken", ["", '{"transcription": [{"text": " on', "[1, 2]", '{"transcription": [{"text": " one"}]}'])
def test_a_broken_transcript_fails_as_without_and_is_read_again(tmp_path, settled, broken):
    p = tmp_path / "a.json"
    item = {"src": str(tmp_path / "a.mp4")}

    def look():
        out = [sl.sidecar_for(item), speech_runs.runs_of(str(p)), speech_runs.is_full_file_montaj(str(p))]
        try:
            return out + [said(p)]
        except Exception as e:
            return out + [type(e), str(e)]
    p.write_text(broken)
    without = look()
    with sl.read_once():
        assert look() == without and look() == without
        p.write_text(transcript("whole", "again"))
        assert look() == [str(p), None, False, ["whole", "again"]]


# ── nobody changes what is shared ───────────────────────────────────────────────────────────────────────────

def test_a_caller_may_change_the_words_it_got(tmp_path, settled):
    p = tmp_path / "a.json"
    p.write_text(json.dumps({**json.loads(transcript("one", "two")), "montaj": {"by": "runs", "runs": [[0, 1], [2, 3]]}}))
    with sl.read_once():
        sl.load_words(str(p)).clear()
        assert said(p) == ["one", "two"]
        speech_runs.runs_of(str(p)).clear()
        assert speech_runs.runs_of(str(p)) == [(0.0, 1.0), (2.0, 3.0)]


def _several_kinds(folder):
    """Two talks, a clip without sound and a clip nobody can transcribe."""
    folder.mkdir()
    d = tc.spoken_project(folder, LINES, LINES[2:6])
    shutil.copy(d / "vo1.mov", d / "nobody.mov")
    subprocess.run([ffmpeg_bin(), "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x64:r=30:d=3",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(d / "silent.mov")], check=True, capture_output=True)
    p = json.loads((d / "project.json").read_text())
    items = p["tracks"][0]["items"]
    for name in ("silent", "nobody"):
        items.insert(1, {**items[0], "id": f"clip-{name}", "src": str(d / f"{name}.mov"),
                         "sourceDuration": tc.cc.get_duration(str(d / f"{name}.mov"))})
    (d / "project.json").write_text(json.dumps(p, indent=2))
    return d


def test_a_cut_is_the_same_as_with_a_parse_for_every_look(tmp_path, monkeypatch, settled, stub_transcribe):  # noqa: F811
    stub_transcribe({}, fail="transcription_failed")

    def calls():
        d = _several_kinds(tmp_path / "talk")                        # the same place each time: a revision holds it
        out, plan = cut(d, monkeypatch=monkeypatch), d / "cut-plan.md"
        plan.write_text(tc.dropped(plan.read_text(encoding="utf-8"), "A3"), encoding="utf-8")
        out += cut(d, "--plan", str(plan), monkeypatch=monkeypatch)
        return out + cut(d, "--recut", "--detail", monkeypatch=monkeypatch)
    given, real = [], sl._head

    def head(path):
        doc = real(path)
        given.append((doc, copy.deepcopy(doc)))
        return doc
    with monkeypatch.context() as m:
        m.setattr(sl, "_head", head)
        once = calls()
    assert given and all(doc == was for doc, was in given)           # nobody changed what is shared
    (tmp_path / "talk").rename(tmp_path / "once")
    monkeypatch.setattr(tc.cc, "read_once", contextlib.nullcontext)
    assert calls() == once
    assert pieces(once[5]) > 10
