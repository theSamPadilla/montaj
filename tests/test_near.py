"""What `cut` looks up beside a word, a silence or a piece (lib/near) is what a look at every one of them finds, in the
same order. The `plain_` functions are the rules as they read without it."""
import contextlib
import json
import math
import random
import wave
from types import SimpleNamespace

import numpy as np
import pytest

from lib import near as beside
from lib import speech_build, speech_lines, speech_rehear, speech_text, speech_units, voice
from lib import speech_energy as se
from lib.near import SLACK_S, middles, near
from lib.speech_lines import Word
from steps.speech import rm_fillers
from tests.steps import test_cut as tc
from tests.steps.test_cut import stub_transcribe  # noqa: F401  (the fixture)
from tests.test_transcript_read_once import cut

VOCAB = "apple river candle marble pigeon lantern velvet copper meadow saddle thimble walrus um".split()
FILLERS, LAYER1 = rm_fillers.filler_matcher("en"), se.layer1


# ── the rules without it ────────────────────────────────────────────────────────────────────────────────────

def plain_near(spans):
    return lambda a, b: range(len(spans))


def plain_middles(words):
    return lambda a, b: [n for n, w in enumerate(words) if a <= (w.start + w.end) / 2 < b]


def plain_noise_word(env, voiced, line, a, b, keep=()):
    hit = [f for f in range(a, b) if env[f] >= line] if voiced is not None else []
    return bool(hit) and all(voice._no_voice(voiced, keep, p0, p1) for p0, p1 in voice.pieces(env, line, keep)
                             if any(p0 <= f < p1 for f in hit))


def plain_joined(env, voiced, line, a, b, keep=()):
    return voiced is None or not all(voice._no_voice(voiced, keep, p0, p1) for p0, p1 in [(a, b), *voice.pieces(env, line, keep)]
                                     if p0 <= b and p1 >= a)


def plain_noise(lay, w):
    a, b = se._frames(lay.env, w.start, max(w.end, w.start + se.FRAME_S))
    return not se._speech_by_evidence(lay.env, w) and plain_noise_word(lay.env, lay.voice, lay.audible, a, b, set(lay.attached) | lay.speech_frames)


def plain_layer1(media, env, max_pause, attached=frozenset(), spectral=None, speech_frames=frozenset(), known=None):
    return LAYER1(media, env, max_pause, attached, spectral, speech_frames)


def plain_voiced_run(flat, k, step, n, most):
    m = 0
    while 0 <= k < n and not flat[k]:
        m, k = m + 1, k + step
    return m


def plain_silence_pads(lay, words, placed, kind, breath):
    out = {}
    for n, (s0, s1) in enumerate(lay.silences):
        before = [i for i in range(len(placed)) if kind[i] != "inaudible" and placed[i].end <= s0 + se.FRAME_S + se._EPS]
        pad, length = breath, s1 - s0
        if before and words[before[-1]].text.endswith("."):
            pad = max(breath, min(length, se.SENTENCE_END_S) / 2)
        pad = min(pad, length / 2) if 0 < s0 and s1 < lay.end - se._EPS else min(pad, length)
        out[n] = (pad if s0 > se._EPS else 0.0, pad if s1 < lay.end - se._EPS else 0.0)
    return out


def plain_lcs_members(a, b):
    n, m = len(a), len(b)
    t = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(n - 1, -1, -1):
        for j in range(m - 1, -1, -1):
            t[i][j] = t[i + 1][j + 1] + 1 if a[i] == b[j] else max(t[i + 1][j], t[i][j + 1])
    out, i, j = set(), 0, 0
    while i < n and j < m:
        if a[i] == b[j]:
            out.add(j)
            i, j = i + 1, j + 1
        elif t[i + 1][j] >= t[i][j + 1]:
            i += 1
        else:
            j += 1
    return out


def plain_minus(a, b):
    out = []
    for s0, e0 in a:
        cur = [(s0, e0)]
        for s1, e1 in b:
            cur = [p for x0, x1 in cur for p in ((x0, min(x1, s1)), (max(x0, e1), x1)) if p[1] - p[0] > 1e-6]
        out += cur
    return out


def plain_seams(items, words):
    played, out, edge = [], [], tc.cc.SEAM_EDGE_S
    for it in sorted(items, key=lambda x: x["start"]):
        ws, a, b = words.get(it["src"]) or [], float(it["inPoint"]), float(it["outPoint"])
        idx = [k for k, (_, s, e) in enumerate(ws) if a <= s <= e <= b and s < b or min(e, b) - max(s, a) > edge]
        if idx:
            played.append((it, it["src"], idx, a, b))
    flat = [(n, words[key][k][0]) for n, (_, key, idx, _, _) in enumerate(played) for k in idx]
    for n in range(len(played) - 1):
        (_, pk, pi, _, pb), (nit, nk, ni, na, _) = played[n], played[n + 1]
        inside = any(s + edge < t < e - edge for t, k in ((pb, pk), (na, nk)) for _, s, e in words[k])
        if inside or nk != pk or ni[0] > pi[-1] + 1 or ni[0] < pi[-1]:
            before, after = [w for m, w in flat if m <= n][-3:], [w for m, w in flat if m > n][:3]
            out.append(f"{nit['start']:.2f} {' '.join(before)} | {' '.join(after)}" + (" (cuts a word)" if inside else ""))
    return out if len(out) <= tc.cc.SEAMS_MAX else out[:tc.cc.SEAMS_MAX] + [f"... {len(out) - tc.cc.SEAMS_MAX} more"]


def plain_fillers(keeps, raw, placed):
    return rm_fillers.spec_keeps(keeps, [{"text": w.text, "start": p.start, "end": p.end} for w, p in zip(raw, placed)], FILLERS)


def fillers(keeps, raw, placed):
    return rm_fillers.spec_keeps(keeps, list(tc.cc._for_fillers(raw, placed, FILLERS).values()), FILLERS)


def plain_slow_phrases(entries):
    words, spans, out = [w for _, w in speech_rehear._words(entries)], [], []
    for k in range(len(words)):
        if k and words[k][1] - words[k - 1][2] < speech_rehear.PHRASE_GAP_S:
            spans[-1] = (spans[-1][0], k)
        else:
            spans.append((k, k))
    rates = {(i, j): speech_rehear._rate(words[i:j + 1]) for i, j in spans if j - i + 1 >= speech_rehear.RATE_MIN_WORDS}
    for i, j in spans:
        held, whole = [k for k in range(i, j + 1) if speech_rehear._held(words[k])], j - i + 1 <= speech_rehear.PHRASE_MAX_WORDS
        others = sorted(r for k, r in rates.items() if k != (i, j))
        if held and not whole:
            h = max(held, key=lambda k: words[k][2] - words[k][1])
            out.append((max(i, h - speech_rehear.AROUND_HELD), min(j, h + speech_rehear.AROUND_HELD)))
        elif held or (i, j) in rates and others and whole and rates[(i, j)] < speech_rehear.SLOW_RATE * others[len(others) // 2]:
            out.append((i, j))
    return out


PLAIN = [(beside, "near", plain_near), (se, "near", plain_near), (speech_build, "near", plain_near), (tc.cc, "near", plain_near),
         (speech_text, "middles", plain_middles), (tc.cc, "middles", plain_middles), (voice, "noise_word", plain_noise_word),
         (voice, "joined", plain_joined), (se, "_noise", plain_noise), (se, "layer1", plain_layer1), (se, "_voiced_run", plain_voiced_run),
         (se, "_silence_pads", plain_silence_pads), (speech_build, "_lcs_members", plain_lcs_members), (tc.cc, "_minus", plain_minus),
         (tc.cc, "_seams", plain_seams), (speech_rehear, "slow_phrases", plain_slow_phrases)]


@contextlib.contextmanager
def plainly(monkeypatch):
    with monkeypatch.context() as m:
        for where, name, plain in PLAIN:
            m.setattr(where, name, plain)
        yield


# ── the lookup ──────────────────────────────────────────────────────────────────────────────────────────────

def spans(rng, n, back=0.0):
    """n stretches of time on a grid of a twentieth of a second, so many touch; some overlap or have no length, a share
    `back` of them ends before it starts."""
    out = []
    for _ in range(n):
        a = rng.randrange(160) / 20
        b = a + rng.choice([0, 1, 1, 2, 5, 40]) / 20
        out.append((b, a) if rng.random() < back else (a, b))
    return out if rng.random() < 0.3 else sorted(out)


def test_near_leaves_none_out_and_keeps_the_order():
    rng = random.Random(1)
    for _ in range(3000):
        there, a = spans(rng, rng.choice([0, 1, 4, 30]), 0.05), rng.randrange(160) / 20
        b = a + rng.choice([-1, 0, 0, 1, 12]) / 20
        found = near(there)(a, b)
        assert found == sorted(set(found))
        assert {n for n, (s, e) in enumerate(there) if e >= a - SLACK_S and s <= b + SLACK_S} <= set(found)
    assert near([(1.0, 2.0)])(2.04, 3.0) == near([(1.0, 2.0)])(0.0, 0.96) == [0]     # beside it, by less than a caller's tolerance


def test_one_without_a_time_hides_no_other():
    rng, nan = random.Random(3), math.nan
    for _ in range(500):
        there = spans(rng, 30)
        odd = {n: rng.choice([(nan, nan), (nan, 4.0), (4.0, nan)]) for n in rng.sample(range(30), 3)}
        there = [odd.get(n, s) for n, s in enumerate(there)]
        a, b = sorted((rng.randrange(160) / 20, rng.randrange(160) / 20))
        found = near(there)(a, b)
        assert {n for n, (s, e) in enumerate(there) if e >= a - SLACK_S and s <= b + SLACK_S} <= set(found) and not odd.keys() & set(found)
        words = [Word(n, "x", "x", s, e) for n, (s, e) in enumerate(there)]
        assert middles(words)(a, b) == plain_middles(words)(a, b)


def test_near_names_only_the_few_beside():
    look = near([(k / 2, k / 2 + 0.4) for k in range(4000)])
    assert max(len(look(k * 0.37, k * 0.37 + 0.3)) for k in range(5000)) <= 3


def test_middles_are_those_a_scan_finds():
    rng = random.Random(2)
    for _ in range(3000):
        words = [Word(n, "x", "x", a, b) for n, (a, b) in enumerate(spans(rng, rng.choice([0, 1, 4, 30]), 0.05))]
        a, b = rng.randrange(160) / 20, rng.randrange(160) / 20
        assert middles(words)(a, b) == plain_middles(words)(a, b)


# ── each rule, on odd times ─────────────────────────────────────────────────────────────────────────────────

def said(rng, n):
    return [Word(k, w, w, a, b) for k, (a, b) in enumerate(spans(rng, n, 0.03)) for w in [rng.choice(VOCAB) + rng.choice(["", "."])]]


def for_noise(rng):
    env = [rng.choice([-60.0, -40.0, -20.0]) for _ in range(rng.choice([1, 9, 60]))]
    a, b = sorted((rng.randrange(len(env) + 1), rng.randrange(len(env) + 1)))
    voiced = None if rng.random() < 0.05 else bytearray(rng.random() < 0.1 for _ in env[rng.choice([0, 0, 1]):])
    return env, voiced, -40.0, a, b, {k for k in range(len(env)) if rng.random() < 0.05}


def for_pads(rng):
    silences, words = sorted(spans(rng, rng.choice([1, 6]))), said(rng, rng.choice([0, 1, 9]))
    placed = [Word(w.idx, w.text, w.norm, w.start, rng.choice([w.end, rng.choice(silences)[0] + se.FRAME_S + se._EPS])) for w in words]
    return SimpleNamespace(silences=silences, end=rng.choice([8.0, 11.0])), words, placed, [rng.choice(["heard", "quiet", "inaudible"]) for _ in words], 0.08


def for_members(rng):
    a = [rng.randrange(5) for _ in range(rng.choice([0, 1, 5, 12]))]
    return a, [x for x in a if rng.random() < 0.7] if rng.random() < 0.5 else [rng.randrange(5) for _ in range(rng.choice([0, 1, 5, 12]))]


def for_minus(rng):
    return spans(rng, rng.choice([0, 1, 5]), 0.05), spans(rng, rng.choice([0, 1, 12]))


def for_seams(rng):
    words = {src: [(w.text, w.start, w.end) for w in said(rng, rng.choice([0, 1, 20]))] for src in "ab"}
    return [{"src": rng.choice("abc"), "start": rng.randrange(20) / 4, "inPoint": a, "outPoint": b} for a, b in spans(rng, rng.choice([0, 2, 9, 90]), 0.03)], words


def for_the_fillers(rng):
    raw = said(rng, rng.choice([0, 1, 4, 9]))
    return sorted(spans(rng, rng.choice([0, 1, 4]))), raw, [Word(w.idx, w.text, w.norm, a, b) for w, (a, b) in zip(raw, spans(rng, len(raw)))]


def for_phrases(rng):
    out, t = [], 0.0
    for _ in range(rng.choice([0, 3, 40])):
        t += rng.choice([0, 0, 0, 0.1, 0.3, 1.0])
        to = t + rng.choice([0, 0.1, 0.2, 0.2, 0.3, 1.1, 2.5])
        out.append({"text": " " + rng.choice(["a", "so", "river", "walrus."]), "offsets": {"from": round(1000 * t), "to": round(1000 * to)}})
        t = to
    return (out,)


@pytest.mark.parametrize("rule, plain, given", [
    (voice.noise_word, plain_noise_word, for_noise), (voice.joined, plain_joined, for_noise), (se._silence_pads, plain_silence_pads, for_pads),
    (speech_build._lcs_members, plain_lcs_members, for_members), (tc.cc._minus, plain_minus, for_minus),
    (tc.cc._seams, plain_seams, for_seams), (speech_rehear.slow_phrases, plain_slow_phrases, for_phrases), (fillers, plain_fillers, for_the_fillers)])
def test_a_rule_answers_as_it_reads(rule, plain, given):
    for seed in range(2000):
        args = given(random.Random(seed))
        assert rule(*args) == plain(*args), seed


def test_a_window_that_ends_before_it_starts_is_taken_away_as_before():
    for seed in range(2000):
        rng = random.Random(seed)
        a, b = spans(rng, 2, 0.2), spans(rng, rng.choice([1, 6, 12]), 0.3)
        assert sorted(tc.cc._minus(a, b)) == sorted(plain_minus(a, b)), seed


def test_words_leave_the_same_pauses(monkeypatch):
    for seed in range(2000):
        rng = random.Random(seed)
        words, silences = said(rng, rng.choice([1, 9])), spans(rng, rng.choice([0, 1, 9]))
        found = speech_lines.refine(words, silences)
        with plainly(monkeypatch):
            assert speech_lines.refine(words, silences) == found, seed


def test_a_piece_knows_its_old_item_and_what_played_before():
    for seed in range(500):
        rng = random.Random(seed)
        old = [{"id": f"i{n}", "type": "video", "src": rng.choice("ab"), "start": rng.randrange(9), "end": 9, "inPoint": a, "outPoint": b}
               for n, (a, b) in enumerate(spans(rng, rng.choice([0, 1, 9])))]
        runs = [speech_build.Run(rng.choice("ab"), a, b, 0, "A1", item_id=rng.choice([None, "i3"])) for a, b in spans(rng, 9) if b > a]
        _, prov = speech_build.items_from_runs(runs, old, 30)
        for n, (run, was) in enumerate(zip(runs, prov.values(), strict=True)):
            same = [it for it in sorted(old, key=lambda it: it["start"]) if it["src"] == run.src]
            meets = lambda it: min(it["outPoint"], run.s_out) - max(it["inPoint"], run.s_in)  # noqa: E731
            of = [it for it in same if it["inPoint"] <= run.s_in < it["outPoint"]] or \
                sorted((it for it in same if meets(it) > 0), key=meets, reverse=True)
            assert was["old_id"] == next((it["id"] for it in of if it["id"] == run.item_id), of[0]["id"] if of else None), seed
            assert was["repeat"] == any(min(r.s_out, run.s_out) - max(r.s_in, run.s_in) > speech_build._TOUCH_S
                                        for r in runs[:n] if r.src == run.src), seed


def test_a_soft_word_takes_no_sound_of_the_heard_words_beside_it():
    for seed in range(500):
        rng = random.Random(seed)
        env = [-20.0] * 80 + [rng.choice([-70.0, -55.0, -55.0, -20.0]) for _ in range(800)]
        words = [Word(n, "river", "river", a, b) for n, (a, b) in enumerate(sorted(spans(rng, 12)))]
        kind = [rng.choice(["heard", "quiet", "inaudible"]) for _ in words]
        for f, i in se._attached_frames(words, words, kind, se.layer1(__file__, env, 0.45), 0.45).items():
            heard = [n for n in range(len(words)) if kind[n] == "heard"]
            before, after = [words[n].end for n in heard if n < i][-1:], [words[n].start for n in heard if n > i][:1]
            assert all(f * se.FRAME_S > t - se.FRAME_S - se._EPS for t in before) and all(f * se.FRAME_S < t + se._EPS for t in after), seed


def test_a_silent_word_looks_only_to_the_next_word_that_has_a_sound():
    env = [-20.0 if 50 <= k < 90 or 200 <= k < 240 else -60.0 for k in range(300)]
    times = [(0.5, 0.9), (1.3, 1.4), (2.0, 2.4), (0.92, 0.94)]            # the last one has none either, and lies before it
    placed, kind = se.place([Word(n, "river", "river", a, b) for n, (a, b) in enumerate(times)], se.layer1(__file__, env, 0.45))
    assert kind == ["heard", "inaudible", "heard", "inaudible"]
    assert (placed[1].start, placed[1].end) == (0.938, 0.94)              # at the end of the breath after the word before it


class _Counted(list):
    looks = 0

    def __getitem__(self, k):
        self.looks += 1
        return super().__getitem__(k)


def test_a_word_is_judged_without_a_look_at_the_whole_recording():
    env = _Counted([-20.0 if k % 40 < 25 else -60.0 for k in range(200_000)])
    assert voice.noise_word(env, bytearray(len(env)), -40.0, 100_000, 100_030)
    assert env.looks < 200
    env, voiced = _Counted([-20.0] * 200_000), bytearray(200_000)         # a sound without an end
    voiced[100_050] = 1
    voiced[99_950] = 1
    assert not voice.noise_word(env, voiced, -40.0, 100_000, 100_030) and voice.joined(env, voiced, -40.0, 100_000, 100_030)
    assert env.looks < 200


def test_a_word_is_placed_without_a_look_at_the_whole_recording():
    words = [Word(k, "river", "river", 300.0 + k, 300.9 + k) for k in range(20)]
    lay = se.layer1(__file__, [-20.0] * 60_000, 0.45)                       # as loud everywhere: no silence to stop at
    lay.flat = _Counted(lay.flat)
    assert se.place(words, lay)[1] == ["heard"] * 20
    assert lay.flat.looks < 20 * 1000


def test_the_clip_with_the_most_words_gives_the_language(tmp_path):
    def track(*clips):
        items = []
        for n, (language, count, length) in enumerate(clips):
            (tmp_path / f"c{n}.json").write_text(json.dumps({"result": {"language": language}, "transcription": [
                {"text": f" word{k}", "offsets": {"from": 500 * k, "to": 500 * k + length}} for k in range(count)]}))
            items.append({"id": f"c{n}", "type": "video", "src": str(tmp_path / f"c{n}.mp4"), "sourceDuration": 10})
        return {"id": "trk-0", "items": items * 2}
    language = lambda *clips: speech_units.language_of("auto", track(*clips), str(tmp_path))  # noqa: E731
    assert language(("es", 6, 400), ("en", 9, 400)) == "en"
    assert language(("es", 9, 400), ("en", 9, 400)) == "es"          # as many: the first
    assert language(("es", 6, 400), ("en", 9, 0)) == "es"            # words of no length are made up
    assert language(("", 9, 400), ("es", 6, 400)) == "es"


# ── whole ───────────────────────────────────────────────────────────────────────────────────────────────────

def recording(rng, folder, name, count):
    """`name`.wav with its transcript: made-up words that touch, overlap, have no length or lie beside their sound, some
    too soft to hear, and a noise here and there. Its length in seconds."""
    hz, g, tones = 16000, np.random.default_rng(rng.randrange(2 ** 32)), rng.choice([0.9, 0.9, 0.5])
    words, sounds, t = [], [], rng.choice([0.0, 0.3, 1.2])
    for _ in range(count):
        a, length = max(0.0, t + rng.choice([0, 0, 0, 0.06, -0.08])), rng.choice([0, 0.05, 0.2, 0.3, 0.3, 0.45, 1.4])
        words.append({"text": " " + rng.choice(VOCAB) + rng.choice(["", "", "", ".", ","]),
                      "offsets": {"from": round(1000 * a), "to": round(1000 * (a + length))}})
        sounds.append((a + rng.choice([0, 0, 0.03, -0.1]), length, rng.choice([-18, -18, -18, -24, -45, -52, -90]), rng.random() < tones))
        t = a + length + rng.choice([0, 0, 0, 0.1, 0.35, 0.7, 1.6])
        if rng.random() < 0.1:
            sounds.append((t, 0.06, -26, False))
    x = g.normal(0, 10 ** (-66 / 20), round((t + 0.5) * hz))
    for at, length, db, voiced in sounds:
        part = x[max(0, round(at * hz)):max(0, round((at + length) * hz))]
        tone = 2 * math.pi * 140 * np.arange(len(part)) / hz
        part += 10 ** (db / 20) * (sum(np.sin(h * tone) / h for h in range(1, 9)) if voiced else g.normal(0, 1, len(part)))
    with wave.open(str(folder / f"{name}.wav"), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(hz)
        w.writeframes((np.clip(x, -1, 1) * 32767).astype("<i2").tobytes())
    (folder / f"{name}.json").write_text(json.dumps({"result": {"language": "en"}, "transcription": words}))
    return len(x) / hz


def test_words_lie_where_the_plain_rules_put_them(tmp_path, monkeypatch):
    def heard(name):
        ref, out = se.Refiner(0.25), []
        for held in (0, 2):
            placed, stats, _ = ref(name, str(tmp_path / f"{name}.wav"), speech_lines.load_words(str(tmp_path / f"{name}.json")))
            out.append((placed, stats, ref.keeps(name), ref.kinds[name], ref.dropped[name], ref.noise[name]))
            assert not any(a <= (w.start + w.end) / 2 <= b for a, b in ref.dropped[name] for w in placed)
            if held < len(ref.layers[name].silences):
                ref.hold(name, held)
        return out
    for seed in range(30):
        recording(random.Random(seed), tmp_path, f"rec{seed}", 25)
        found = heard(f"rec{seed}")
        with plainly(monkeypatch):
            assert heard(f"rec{seed}") == found, seed


@pytest.mark.parametrize("seed", range(3))
def test_a_cut_is_the_one_the_plain_rules_make(tmp_path, monkeypatch, stub_transcribe, seed):  # noqa: F811
    stub_transcribe({}, fail="transcription_failed")

    def calls():
        rng, d, items, at = random.Random(seed), tmp_path / "talk", [], 0.0      # the same place each time: a revision holds it
        d.mkdir()
        for n in range(2):
            end = recording(rng, d, f"rec{n}", 40)
            for a, b in ((0.0, 0.6 * end), (0.4 * end, end)) if n else ((0.0, end),):
                items.append({"id": f"clip-{len(items)}", "type": "video", "src": str(d / f"rec{n}.wav"), "start": at, "end": at + b - a,
                              "inPoint": a, "outPoint": b, "sourceDuration": end})
                at += b - a
        cards = [{"id": f"card-{n}", "type": "overlay", "src": str(d / "card.jsx"), "start": 5.0 * n, "end": 5.0 * n + 2} for n in range(6)]
        (d / "project.json").write_text(json.dumps({
            "version": "0.2", "id": "talk", "status": "draft", "workflow": "overlays", "editingPrompt": "", "sources": [], "assets": [],
            "settings": {"resolution": [1080, 1920], "fps": 30}, "tracks": [{"id": "trk-0", "items": items}, {"id": "trk-1", "items": cards}]}))
        out, plan = cut(d, "--max-pause", "0.3", monkeypatch=monkeypatch), d / "cut-plan.md"
        rows = plan.read_text(encoding="utf-8").splitlines(True)
        plan.write_text("".join(r for n, r in enumerate(rows) if n % 6 or not r.startswith(("A", "B")) or " = " in r), encoding="utf-8")
        out += cut(d, "--plan", str(plan), monkeypatch=monkeypatch)
        out += cut(d, "--recut", "--detail", monkeypatch=monkeypatch)
        d.rename(tmp_path / f"talk {len(list(tmp_path.iterdir()))}")
        return out
    found = calls()
    with plainly(monkeypatch):
        assert calls() == found
    assert len(json.loads(found[5])["tracks"][0]["items"]) > 10 and json.loads(found[3])["seams"]
