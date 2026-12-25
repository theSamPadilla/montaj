import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from serve import common as sc


def _mk_project(root: Path, name: str, pid: str) -> Path:
    d = root / name
    d.mkdir(parents=True)
    (d / "project.json").write_text(json.dumps({"id": pid, "status": "draft"}))
    return d


def test_cache_hit_skips_rescan(tmp_path, monkeypatch):
    sc._project_dir_cache.clear()
    d = _mk_project(tmp_path, "p1", "abc")
    assert sc.find_project_dir(tmp_path, "abc") == d
    def boom(self, *a, **k):
        raise AssertionError("rglob called on cache hit")
    monkeypatch.setattr(Path, "rglob", boom)
    assert sc.find_project_dir(tmp_path, "abc") == d


def test_stale_cache_rescans_after_move(tmp_path):
    sc._project_dir_cache.clear()
    d = _mk_project(tmp_path, "p1", "abc")
    assert sc.find_project_dir(tmp_path, "abc") == d
    moved = tmp_path / "elsewhere"
    d.rename(moved)
    assert sc.find_project_dir(tmp_path, "abc") == moved


def test_cache_scoped_to_workspace(tmp_path):
    sc._project_dir_cache.clear()
    ws1, ws2 = tmp_path / "ws1", tmp_path / "ws2"
    d1 = _mk_project(ws1, "p", "abc")
    d2 = _mk_project(ws2, "p", "abc")
    assert sc.find_project_dir(ws1, "abc") == d1
    assert sc.find_project_dir(ws2, "abc") == d2


def test_missing_project_returns_none(tmp_path):
    sc._project_dir_cache.clear()
    assert sc.find_project_dir(tmp_path, "nope") is None


def test_non_dict_project_json_is_skipped(tmp_path):
    # A project.json that is valid JSON but not an object (e.g. an array) must
    # not break the whole scan — one bad file used to raise AttributeError on
    # .get() and fail every lookup.
    sc._project_dir_cache.clear()
    bad = tmp_path / "bad"
    bad.mkdir(parents=True)
    (bad / "project.json").write_text("[1, 2, 3]")
    good = _mk_project(tmp_path, "good", "abc")
    assert sc.find_project_dir(tmp_path, "abc") == good


# ---------------------------------------------------------------------------
# A project.json's id is remembered with the file's stat (`_project_id_at`)
# ---------------------------------------------------------------------------

@pytest.fixture
def settled(monkeypatch):
    """Every file counts as written long ago, so its id is remembered at the first look."""
    sc._project_dir_cache.clear()
    monkeypatch.setattr(sc, "_SETTLED_NS", -10**9)


def _past_a_tick():
    """Longer than one tick of a file system's clock (at most 10 ms here), so the next write gets a later time."""
    time.sleep(0.02)


def _reads(monkeypatch) -> list:
    """Every text parsed as JSON from here on."""
    seen = []
    real = json.loads

    def spy(text, *a, **kw):
        seen.append(text)
        return real(text, *a, **kw)

    monkeypatch.setattr(json, "loads", spy)
    return seen


@pytest.mark.skipif(os.name == "nt", reason="st_ctime is no change time there: the file is read at every look")
def test_an_unchanged_project_json_is_read_once(tmp_path, monkeypatch, settled):
    d = _mk_project(tmp_path, "p1", "abc")
    _mk_project(tmp_path, "p2", "def")
    reads = _reads(monkeypatch)
    assert sc.find_project_dir(tmp_path, "abc") == d
    assert len(reads) == 2                                   # the scan read both
    assert sc.find_project_dir(tmp_path, "abc") == d         # a hit
    assert sc.find_project_dir(tmp_path, "nope") is None     # a scan of the whole workspace
    assert len(reads) == 2


def _replace(pj: Path, text: str):
    new = pj.with_name("new")
    new.write_text(text)
    os.replace(new, pj)


def _in_place(pj: Path, text: str):
    with open(pj, "r+") as f:
        f.write(text)
        f.truncate()


@pytest.mark.parametrize("first_look", ["aaa", "bbb"])
@pytest.mark.parametrize("old_time_back", [False, True])
@pytest.mark.parametrize("write", [_replace, _in_place])
def test_a_change_from_outside_is_seen_at_the_next_look(tmp_path, settled, write, old_time_back, first_look):
    d = _mk_project(tmp_path, "p1", "aaa")
    pj = d / "project.json"
    assert sc.find_project_dir(tmp_path, "aaa") == d
    before = pj.stat()
    _past_a_tick()
    write(pj, pj.read_text().replace("aaa", "bbb"))          # the same length
    if old_time_back:
        os.utime(pj, ns=(before.st_atime_ns, before.st_mtime_ns))
        assert (pj.stat().st_size, pj.stat().st_mtime_ns) == (before.st_size, before.st_mtime_ns)
    now = {"aaa": None, "bbb": d}
    assert sc.find_project_dir(tmp_path, first_look) == now.pop(first_look)
    for pid, expected in now.items():
        assert sc.find_project_dir(tmp_path, pid) == expected


def test_two_writes_within_one_tick_of_the_file_systems_clock_are_told_apart(tmp_path, monkeypatch):
    # A clock that moves every 2 s (FAT) gives both the same times. Same file, same length: the stat is the same too.
    sc._project_dir_cache.clear()
    real = os.fstat

    def coarse(fd):
        st = real(fd)
        times = {k: getattr(st, k) // 2_000_000_000 * 2_000_000_000 for k in ("st_mtime_ns", "st_ctime_ns")}
        return os.stat_result(tuple(st), times)

    monkeypatch.setattr(os, "fstat", coarse)
    d = _mk_project(tmp_path, "p1", "aaa")
    assert sc.find_project_dir(tmp_path, "aaa") == d
    _in_place(d / "project.json", (d / "project.json").read_text().replace("aaa", "bbb"))
    assert sc.find_project_dir(tmp_path, "aaa") is None
    assert sc.find_project_dir(tmp_path, "bbb") == d


@pytest.mark.skipif(os.name == "nt", reason="a folder cannot be moved there while a file in it is open")
def test_folders_that_change_places_during_a_look_keep_their_own_ids(tmp_path, monkeypatch, settled):
    # Moving a folder does not touch the times of the project.json in it, so an id kept with the other file's stat stays.
    a, b, away = _mk_project(tmp_path, "a", "aaa"), _mk_project(tmp_path, "b", "bbb"), tmp_path / "away"
    swaps = []

    def swap():
        a.rename(away)
        b.rename(a)
        away.rename(b)

    def and_swap(real):
        def stat(*args, **kw):
            st = real(*args, **kw)
            if not swaps:
                swaps.append(1)
                swap()
            return st
        return stat

    monkeypatch.setattr(os, "stat", and_swap(os.stat))
    monkeypatch.setattr(os, "fstat", and_swap(os.fstat))
    sc._project_id_at(a / "project.json")   # they change places between its stat and its read
    assert swaps
    swap()
    assert sc.find_project_dir(tmp_path, "aaa") == a
    assert sc.find_project_dir(tmp_path, "bbb") == b


@pytest.mark.parametrize("text", ["", "{", "[1, 2, 3]", "null", '"abc"'])
def test_a_project_json_that_is_no_json_object_is_never_remembered(tmp_path, monkeypatch, settled, text):
    pj = _mk_project(tmp_path, "p1", "abc") / "project.json"
    pj.write_text(text)
    reads = _reads(monkeypatch)
    for look in (1, 2, 3):
        assert sc.find_project_dir(tmp_path, "abc") is None
        assert len(reads) == look
    _in_place(pj, '{"id": "abc"}')
    assert sc.find_project_dir(tmp_path, "abc") == pj.parent


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="needs a file its owner cannot read")
def test_a_project_json_that_cannot_be_read_is_never_remembered(tmp_path, settled):
    pj = _mk_project(tmp_path, "p1", "abc") / "project.json"
    assert sc.find_project_dir(tmp_path, "abc") == pj.parent
    _past_a_tick()
    pj.chmod(0)
    for _ in range(2):
        assert sc.find_project_dir(tmp_path, "abc") is None, "its id was remembered while it could be read"
    pj.chmod(0o644)
    assert sc.find_project_dir(tmp_path, "abc") == pj.parent


def test_a_project_that_appears_is_found_at_the_next_look(tmp_path, settled):
    # An id that was not found is not remembered: a folder can be copied, synced or checked out into place at any moment.
    ws = tmp_path / "ws"
    ws.mkdir()
    made = _mk_project(tmp_path / "elsewhere", "p1", "abc")
    assert sc.find_project_dir(ws, "abc") is None
    made.rename(ws / "p1")
    assert sc.find_project_dir(ws, "abc") == ws / "p1"


# ---------------------------------------------------------------------------
# Eight threads at once (the per-project routes look a project up in worker threads)
# ---------------------------------------------------------------------------

def _move(src: Path, dst: Path):
    give_up = time.monotonic() + 30
    while True:
        try:
            return src.rename(dst)
        except PermissionError:   # Windows, while a file in the folder is open
            if time.monotonic() > give_up:
                raise
            time.sleep(0.001)


def test_threads_that_meet_a_moved_folder_together_all_get_the_right_answer(tmp_path, settled):
    ws, away = tmp_path / "ws", tmp_path / "away"
    a, b = _mk_project(ws, "a", "aaa"), _mk_project(ws, "b", "bbb")
    with ThreadPoolExecutor(8) as pool:
        def look(pid):
            gate = threading.Barrier(8)
            return set(pool.map(lambda _: (gate.wait(), sc.find_project_dir(ws, pid))[1], range(8)))

        for _ in range(25):
            assert look("aaa") == {a} and look("bbb") == {b}
            _move(a, away)
            assert look("aaa") == {None}
            _move(b, a)            # another project takes its place
            assert look("aaa") == {None} and look("bbb") == {a}
            _move(a, b)
            _move(away, a)


def test_threads_looking_while_a_folder_moves_away_and_back_get_it_or_nothing(tmp_path, settled):
    ws, away = tmp_path / "ws", tmp_path / "away"
    a = _mk_project(ws, "a", "aaa")
    _mk_project(ws, "b", "bbb")
    done = threading.Event()

    def look():
        answers = set()
        while not done.is_set():
            answers.add(sc.find_project_dir(ws, "aaa"))
            if os.name == "nt":   # eight that never pause always have the file open, and then the folder cannot move
                time.sleep(0.005)
        return answers

    with ThreadPoolExecutor(8) as pool:
        looking = [pool.submit(look) for _ in range(8)]
        try:
            for _ in range(100):
                _move(a, away)
                _move(away, a)
        finally:
            done.set()
        assert set().union(*(f.result() for f in looking)) <= {a, None}
    assert sc.find_project_dir(ws, "aaa") == a
