"""Speech as text: words from a whisper sidecar, refined edges, and source lines with stable ids.

Whisper words are gapless: a pause is absorbed into a neighbouring word's span. `refine`
moves a word's edge out of a measured silence so the word covers speech only.
Times are read from `offsets` (ms) only, never the `timestamps` strings.
"""
import contextlib
import json
import os
import re
import time
from dataclasses import dataclass, replace

from lib.converted import clips_named, source_stem

LINE_BREAK_PAUSE_S = 0.6
LINE_MAX_WORDS = 25
SHOW_PAUSE_S = 0.15
PAUSE_SPLIT_S = SHOW_PAUSE_S
EDGE_TOUCH_S = 0.05


@dataclass(frozen=True)
class Word:
    idx: int
    text: str
    norm: str
    start: float
    end: float


@dataclass(frozen=True)
class Line:
    id: str
    words: tuple[Word, ...]


def norm(token: str) -> str:
    t = re.sub(r"^[^\w]+|[^\w]+$", "", token.strip().lower())
    return t


# `cut` asks for every piece on the timeline whether its transcript is there, and reads the words again for each plan
# it tries: 2,500 parses of one file for half an hour of talk. Inside `read_once` a transcript is parsed once by each of
# the two readers below, and again as soon as the file is another one. Nothing is kept outside it: a process that runs
# for days reads the file each time.
_SETTLED_NS = 2_000_000_000      # a file written less than this long ago may be written again with the same time on it
_kept: dict | None = None        # inside read_once: {(reader, path): (the file's _stamp, what the reader gave)}


@contextlib.contextmanager
def read_once():
    """While this is open a transcript is parsed once, however often it is asked for, and again when it changed."""
    global _kept
    before = _kept
    _kept = {} if before is None else before
    try:
        yield
    finally:
        _kept = before


def _stamp(path: str):
    """Which file it is, its size and its times: another one when the file is replaced or written to. (On Windows the
    last is when the file was made, not when it last changed.) None when there is none."""
    try:
        s = os.stat(path)
    except OSError:
        return None
    return s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns


def _once(read, path: str):
    """`read(path)`, or what it gave before in this `read_once` while the file has the same stamp. Not kept: a read that
    fails, a file written just now. One that changes during the read has another stamp at the next look."""
    if _kept is None:
        return read(path)
    now, stamp = time.time_ns(), _stamp(path)
    had = _kept.get((read, path))
    if had and had[0] == stamp:
        return had[1]
    out = read(path)
    if stamp and now - max(stamp[3:]) > _SETTLED_NS:
        _kept[read, path] = stamp, out
    return out


def _head(path: str):
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    return {**d, "transcription": None} if isinstance(d, dict) and "transcription" in d else d


def transcript_head(path: str):
    """A transcript without its words: what the file says about itself. Read it, never change it: it may be shared."""
    return _once(_head, path)


def _sidecar_has_transcription(path: str) -> bool:
    if not os.path.isfile(path):
        return False
    try:
        d = transcript_head(path)
    except (OSError, ValueError):
        return False
    return isinstance(d, dict) and "transcription" in d


def sidecar_for(item: dict, has=_sidecar_has_transcription) -> str | None:
    """The item's transcript sidecar, or None. `has` decides whether a sidecar file counts (default: it
    holds a `transcription` key); speech_set passes a cached "holds a word" check. A converted clip with none of
    its own has its source's: it may have been transcribed before the conversion was done."""
    src = item.get("src")
    if src:
        p = os.path.splitext(src)[0] + ".json"
        if has(p):
            return p
        stem = source_stem(src)
        if stem and has(stem + ".json") and len(clips_named(stem)) < 2:      # two clips of that name: whose is it?
            return stem + ".json"
    nsrc = item.get("normalizedSrc")
    if nsrc and item.get("normalizedInPoint") == 0:
        p = os.path.splitext(nsrc)[0] + ".json"
        if has(p):
            return p
    return None


# A token with no letter or digit that is not a dash or an ellipsis is a sound whisper wrote down, not a word
# ("¶¶" or "♪" over music, a lone "." over noise): left out, so its time reads as a pause. speech_edit could never
# keep one anyway: a token that normalises to nothing is dropped from the text (lib/speech_align.py).
_MARKS = ("-", "\u2013", "\u2014", "...", "\u2026")


def _is_word(text: str) -> bool:
    return any(c.isalnum() for c in text) or text.strip("\"'").endswith(_MARKS)


def sidecar_has_words(path: str) -> bool:
    """Whether the sidecar holds at least one word (`load_words` would return something)."""
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        return False
    segs = d.get("transcription") if isinstance(d, dict) else None
    return isinstance(segs, list) and any(
        isinstance(s, dict) and (s.get("text") or "").strip() and _is_word((s.get("text") or "").strip())
        for s in segs)


def load_words(sidecar: str) -> list[Word]:
    return list(_once(_words, sidecar))


def _words(sidecar: str) -> tuple[Word, ...]:
    with open(sidecar, encoding="utf-8") as f:
        d = json.load(f)
    words: list[Word] = []
    for seg in d.get("transcription", []):
        text = (seg.get("text") or "").strip()
        if not text or not _is_word(text):
            continue
        off = seg["offsets"]
        words.append(Word(len(words), text, norm(text), off["from"] / 1000.0, off["to"] / 1000.0))
    return tuple(words)


def _sound_segments(a: float, b: float, sils: list[tuple[float, float]]):
    """Word span [a, b] minus its splitting silences, as (start, end) pairs. None when no silence splits it."""
    cuts = []
    for s0, s1 in sils:
        if s1 <= a or s0 >= b:
            continue
        # a short silence mid-word is a consonant closure, not a pause
        if s1 - s0 >= PAUSE_SPLIT_S or s0 - a <= EDGE_TOUCH_S or b - s1 <= EDGE_TOUCH_S:
            cuts.append((max(s0, a), min(s1, b)))
    if not cuts:
        return None
    segs, cur = [], a
    for c0, c1 in sorted(cuts):
        if c0 > cur:
            segs.append((cur, c0))
        cur = max(cur, c1)
    if cur < b:
        segs.append((cur, b))
    return segs


def refine(words: list[Word], sils: list[tuple[float, float]]) -> tuple[list[Word], dict]:
    """Move word edges out of pauses so every visible pause becomes a gap between words.

    Whisper's boundary often sits 30-80 ms before a pause, so a word is cut by every silence that is
    at least PAUSE_SPLIT_S long or touches one of its edges (within EDGE_TOUCH_S). Its refined span is
    the longest remaining sound segment (the later on ties). A leftover segment is given to the
    neighbouring word only when it is contiguous with that word's refined edge; otherwise it is orphan.
    A word entirely inside a pause keeps its raw span and is listed in stats["inside_words"].
    Returns (words, stats) with stats keys inside, inside_words, attached, orphan.
    """
    from lib.near import near
    beside = near(sils)
    stats: dict = {"inside": 0, "inside_words": [], "attached": 0, "orphan": 0}
    spans: list[list[float]] = []
    leftovers: list[list[tuple[float, float]]] = []
    mains: list[tuple[float, float]] = []
    for i, w in enumerate(words):
        segs = _sound_segments(w.start, w.end, [sils[n] for n in beside(w.start, w.end)])
        if segs is None:
            main, rest = (w.start, w.end), []
        elif not segs:
            stats["inside_words"].append(i)
            main, rest = (w.start, w.end), []
        else:
            main = max(segs, key=lambda sg: (sg[1] - sg[0], sg[0]))
            rest = [sg for sg in segs if sg is not main]
        mains.append(main)
        spans.append([main[0], main[1]])
        leftovers.append(rest)
    for i, rest in enumerate(leftovers):
        for a, b in rest:
            if b <= mains[i][0] and i > 0 and abs(spans[i - 1][1] - a) < 1e-6:
                spans[i - 1][1] = b
                stats["attached"] += 1
            elif a >= mains[i][1] and i + 1 < len(words) and abs(spans[i + 1][0] - b) < 1e-6:
                spans[i + 1][0] = a
                stats["attached"] += 1
            else:
                stats["orphan"] += 1
    stats["inside"] = len(stats["inside_words"])
    return [replace(w, start=sp[0], end=sp[1]) for w, sp in zip(words, spans)], stats


def uncertain_gaps(stats: dict) -> set[tuple[int, int]]:
    """Consecutive-word index pairs next to a word whisper placed inside a pause: the pause position there is unsure."""
    gaps: set[tuple[int, int]] = set()
    for i in stats["inside_words"]:
        if i > 0:
            gaps.add((i - 1, i))
        gaps.add((i, i + 1))
    return gaps


def _gap(prev: Word, nxt: Word) -> float:
    return nxt.start - prev.end


def _ends_sentence(text: str) -> bool:
    """True when the text, after trailing closing quotes and brackets, ends in . ? or !."""
    return text.rstrip("\"'\u201d\u2019)]").endswith((".", "?", "!"))


def split_lines(letter: str, words: list[Word], breaks=frozenset()) -> list[Line]:
    """Lines of `words`: split at a sentence end, a pause of LINE_BREAK_PAUSE_S or more, every LINE_MAX_WORDS words
    (at the longest gap), and before each word index in `breaks` (cut's refiner: the first word after a silence it
    cuts, so each piece of a line has an id of its own)."""
    groups: list[list[Word]] = []
    cur: list[Word] = []
    for w in words:
        if cur:
            prev = cur[-1]
            if _ends_sentence(prev.text) or _gap(prev, w) >= LINE_BREAK_PAUSE_S or w.idx in breaks:
                groups.append(cur)
                cur = []
            elif len(cur) >= LINE_MAX_WORDS:
                k = max(range(1, len(cur)), key=lambda i: (_gap(cur[i - 1], cur[i]), -i))
                groups.append(cur[:k])
                cur = cur[k:]
        cur.append(w)
    if cur:
        groups.append(cur)
    return [Line(f"{letter}{n}", tuple(g)) for n, g in enumerate(groups, 1)]
