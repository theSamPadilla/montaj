"""§558 cut v5: lib/speech_energy's two layers (layer 1, where the sound is; layer 2, whisper's words placed on it) and
the silence trim of the apply's runs. Synthetic only: envelopes written frame by frame (dB per 10 ms) and media
generated here, with invented words."""
import json
import math
import struct
import subprocess
import sys
import wave
from array import array
from pathlib import Path

import numpy as np
import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))
sys.path.insert(0, str(REPO_ROOT / "lib"))

from lib import speech_energy as se  # noqa: E402
from lib import common, speech_runs, voice  # noqa: E402
from lib.common import ffmpeg_bin  # noqa: E402
from lib.speech_build import Report, Run  # noqa: E402
from lib.speech_lines import Line, Word, norm  # noqa: E402

F = se.FRAME_S
NOISE = -70.0
SP = -20.0
MEDIA = __file__            # layer 1 is given its silences, so process_one only checks the media exists


def env_of(total, *parts, noise=NOISE):
    """An envelope of `total` seconds at `noise`, with each (t0, t1, dB) part set."""
    env = [noise] * int(round(total / F))
    for t0, t1, db in parts:
        for k in range(int(round(t0 / F)), min(len(env), int(round(t1 / F)))):
            env[k] = db
    return env


def words(*spec):
    """Words from (text, start, end)."""
    return [Word(i, t, norm(t), a, b) for i, (t, a, b) in enumerate(spec)]


def refiner(by_src, max_pause=0.45):
    """A real Refiner over envelopes: {src: (env, words)}."""
    ref = se.Refiner(max_pause)
    for src, (env, ws) in by_src.items():
        lay = se.layer1(MEDIA, env, max_pause)
        placed, kind = se.place(ws, lay, ref.breath)
        att = se._attached_frames(ws, placed, kind, lay, max_pause)  # {frame: word}
        if att:
            lay = se.layer1(MEDIA, env, max_pause, att)
            placed, kind = se.place(ws, lay, ref.breath)
        ref.layers[src], ref.raw[src], ref.placed[src], ref.kinds[src] = lay, ws, placed, kind
        ref.heard[src] = {w.idx for w, k in zip(ws, kind) if k == "heard"}
    return ref


def placed_of(env, ws, max_pause=0.45):
    ref = refiner({"a": (env, ws)}, max_pause)
    return [(w.text, round(p.start, 3), round(p.end, 3), k) for w, p, k in zip(ws, ref.placed["a"], ref.kinds["a"])]


# ── the envelope ────────────────────────────────────────────────────────────────────────────────────────────

def _stereo(path, total, anti_phase=True):
    rate = 16000
    frames = bytearray()
    for i in range(int(total * rate)):
        v = int(0.1 * 32767 * math.sin(2 * math.pi * 220 * i / rate)) if 0.5 * rate <= i < 1.0 * rate else 0
        frames += struct.pack("<hh", v, -v if anti_phase else 0)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(bytes(frames))


def test_the_envelope_takes_the_louder_channel_never_a_mixdown(tmp_path):
    """Nit 12: two channels in anti-phase cancel in a mono mixdown; the louder channel per frame does not."""
    p = tmp_path / "anti.wav"
    _stereo(p, 1.5)
    env = se.envelope(str(p))
    assert max(env[55:95]) > -25.0


def test_a_clip_with_no_audio_is_refused_clearly(tmp_path, capsys):
    p = tmp_path / "silent.mp4"
    subprocess.run([ffmpeg_bin(), "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=32x32:r=10:d=1",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(p)], check=True, capture_output=True)
    with pytest.raises(SystemExit):
        se.envelope(str(p))
    err = json.loads(capsys.readouterr().err.strip().splitlines()[-1])
    assert err["error"] == "no_audio" and "silent.mp4" in err["message"]


def test_a_decode_over_the_limit_answers_clearly(monkeypatch, tmp_path, capsys):
    def slow(cmd, **kw):
        raise subprocess.TimeoutExpired(cmd, kw.get("timeout"))
    monkeypatch.setattr(se, "run", slow)
    with pytest.raises(SystemExit):
        se.envelope(str(tmp_path / "long.mov"))
    err = json.loads(capsys.readouterr().err.strip().splitlines()[-1])
    assert err["error"] == "audio_timeout" and "600 s" in err["message"]


# ── both readings, from one decode ──────────────────────────────────────────────────────────────────────────

def recording(path, rate=16000, channels=1, samples=None, gain=0.08):
    """A WAV of a hum that comes and goes over soft noise; with more channels, each is the loudest for a while."""
    n = int(2.305 * rate) + 1 if samples is None else samples
    t, rng = np.arange(n) / rate, np.random.default_rng(n + channels)
    hum = sum(np.sin(2 * np.pi * 140 * h * t) / h for h in range(1, 9)) * (np.sin(2 * np.pi * 1.3 * t) > -0.3)
    x = [gain * hum * (1.1 + np.sin(2 * np.pi * 0.9 * t + 2 * c)) + rng.normal(0, gain / 40, n) for c in range(channels)]
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes((np.clip(np.stack(x, axis=1), -1, 1) * 32767).astype("<i2").tobytes())
    return str(path)


def as_they_were(path):
    """The two readings as they were taken before they shared a decode: the levels from a walk over every sample in
    Python, the voice channel by channel."""
    wav = path + ".16k.wav"
    subprocess.run([ffmpeg_bin(), "-v", "error", "-y", "-i", path, "-map", "0:a:0", "-ar", "16000", "-c:a", "pcm_s16le",
                    wav], check=True)
    with wave.open(wav, "rb") as w:
        ch, data = w.getnchannels(), w.readframes(w.getnframes())
    samples, step, levels = array("h", data), 160 * ch, []
    for i in range(0, len(samples) - step + 1, step):
        best = max(sum(v * v for v in samples[i + c:i + step:ch]) / 160 for c in range(ch))
        levels.append(20 * math.log10(math.sqrt(best) / 32768) if best > 0 else -120.0)
    best = None
    for c in range(ch):
        x = np.frombuffer(data, "<i2")[c::ch]
        p, _, _, low, low10 = voice.features(x, len(levels), flatness=False, scale=1 / 32768)
        if best is not None:
            p = np.where(low > best[1], p, best[0])
            low, low10 = np.maximum(low, best[1]), np.maximum(low10, best[2])
        best = p, low, low10
    return levels, voice.reading(*best)


def alike(one, other):
    """Whether two pairs of readings are the same to the last bit."""
    (a, x), (b, y) = one, other
    return a == b and all(np.array_equal(getattr(x, k), getattr(y, k)) for k in ("pitched", "low", "low10"))


@pytest.mark.parametrize("kind", [
    {}, {"channels": 2}, {"channels": 6}, {"rate": 8000}, {"rate": 48000, "channels": 2}, {"rate": 44100},
    {"gain": 0.0, "channels": 2}, {"gain": 9.0}, {"samples": 100}, {"samples": 160}, {"samples": 319, "channels": 2},
], ids=lambda k: ", ".join(f"{v} {n}" for n, v in k.items()) or "plain")
def test_the_readings_are_the_ones_two_decodes_gave(monkeypatch, tmp_path, kind):
    if kind.get("channels", 1) > 2 and sys.version_info < (3, 12):
        pytest.skip("wave reads what ffmpeg writes for more than two channels from Python 3.12 on")
    path = recording(tmp_path / "a.wav", **kind)
    before = as_they_were(path)
    env, heard = se.readings(path)
    assert alike((env, heard), before) and se.envelope(path) == env
    assert type(env) is list and {type(v) for v in env} <= {float}
    if "samples" not in kind and kind.get("gain", 1):
        assert len(env) == 230 and 20 < heard.pitched.sum() < 230 and max(env) > -30
    for block in (1, 7, 10 ** 6):       # however many frames are read at once
        monkeypatch.setattr(se, "_BLOCK", block)
        assert se.envelope(path) == env


def test_a_recording_is_decoded_once_for_both_readings(monkeypatch, tmp_path):
    path, decodes = recording(tmp_path / "a.wav", channels=2), []
    for module in (se, common):
        monkeypatch.setattr(module, "run", lambda cmd, real=module.run, **k: (decodes.append(cmd), real(cmd, **k))[1])
    se.Refiner()("a", path, words(("one", 0.2, 0.6)))
    assert len(decodes) == 1            # cut
    assert speech_runs.voiced_runs(path) and len(decodes) == 2      # transcribe


# ── layer 1 ─────────────────────────────────────────────────────────────────────────────────────────────────

def test_layer_1_reads_each_source_on_its_own_speech_level():
    """Speech at -50 over a -78 room: the line is -80, so the room is sound and nothing is cut (gain down)."""
    env = env_of(4.0, (0.5, 3.5, -50.0), noise=-78.0)
    lay = se.layer1(MEDIA, env, 0.45)
    assert lay.speech == pytest.approx(-50.0) and lay.threshold == pytest.approx(-80.0) and lay.silences == []
    env = env_of(4.0, (0.5, 1.5, SP), (2.5, 3.5, SP))
    lay = se.layer1(MEDIA, env, 0.45)
    assert lay.silences == [(0.0, 0.5), (1.5, 2.5), (3.5, 4.0)] and lay.voiced == [[0.5, 1.5], [2.5, 3.5]]


def test_a_pause_under_max_pause_stays_and_any_sound_is_kept():
    env = env_of(3.0, (0.5, 1.0, SP), (1.5, 1.53, SP), (2.0, 2.5, SP))
    lay = se.layer1(MEDIA, env, 0.45)
    assert [1.5, 1.53] in lay.voiced                    # 30 ms of sound between two silences: kept (min_keep 0)
    env = env_of(3.0, (0.5, 1.0, SP), (1.4, 2.4, SP))
    assert se.layer1(MEDIA, env, 0.45).voiced == [[0.5, 2.4]]       # a 0.4 s pause stays


def test_the_keeps_take_a_breath_each_side_and_a_sentence_end_takes_more():
    env = env_of(4.0, (0.5, 1.5, SP), (2.5, 3.5, SP))
    ws = words(("one", 0.5, 1.5), ("two", 2.5, 3.5))
    ref = refiner({"a": (env, ws)})
    assert ref.keeps("a") == [[0.46, 1.54], [2.46, 3.54]]
    ws = words(("one.", 0.5, 1.5), ("two", 2.5, 3.5))
    ref = refiner({"a": (env, ws)})
    assert ref.keeps("a") == [[0.46, 1.59], [2.41, 3.54]]          # min(1.0, 0.18) at a sentence end, half a side


def test_a_held_silence_is_kept_whole():
    env = env_of(4.0, (0.5, 1.5, SP), (2.5, 3.5, SP))
    ref = refiner({"a": (env, words(("one", 0.5, 1.5), ("two", 2.5, 3.5)))})
    ref.hold("a", 1)
    assert ref.keeps("a") == [[0.46, 3.54]]


def test_a_short_keep_widens_into_its_own_silence_away_from_the_source_edge():
    env = env_of(4.0, (0.1, 0.15, SP), (2.5, 3.5, SP))
    ref = refiner({"a": (env, words(("I", 0.1, 0.15), ("two", 2.5, 3.5)))})
    first = ref.keeps("a")[0]
    assert first[1] - first[0] == pytest.approx(se.ISLAND_TARGET_S) and first[0] >= 0.1 - se.VIDEO_EDGE_S - 1e-9


def test_sound_after_the_last_word_is_not_kept():
    env = env_of(6.0, (0.5, 1.5, SP), (3.0, 5.0, SP))
    ref = refiner({"a": (env, words(("one", 0.5, 1.5)))})
    assert ref.keeps("a") == [[0.46, 1.54]]


# ── layer 2: the words on the sound ─────────────────────────────────────────────────────────────────────────

def test_a_stretched_word_is_placed_on_its_sound():
    env = env_of(4.0, (2.8, 3.1, SP), (3.15, 3.45, SP))
    assert placed_of(env, words(("you", 0.0, 3.15), ("are.", 3.15, 3.45)))[0] == ("you", 2.8, 3.1, "heard")


def test_a_short_run_of_the_next_words_sound_at_a_spans_end_goes_to_it():
    """Whisper drift: 'is' ends 0.2 s inside 'bike's sound, after a silence in its own span."""
    env = env_of(4.0, (0.3, 0.6, SP), (1.6, 2.0, SP))
    out = placed_of(env, words(("is", 0.3, 1.8), ("bike.", 1.8, 2.0)))
    assert out == [("is", 0.3, 0.6, "heard"), ("bike.", 1.6, 2.0, "heard")]


def test_a_soft_word_whose_span_takes_in_a_neighbours_onset_keeps_its_own_sound():
    """R3-B1: 'pigeon' at -55 (35 dB under the speech, under the line) between kept words, its span running 20 ms
    into 'pepper': the 20 ms are pepper's; pigeon is attached, so its own sound plays as one burst, capped at
    max-pause less two breaths (v5 fix pass: a burst never hides an empty stretch), inside its own 0.6 s."""
    env = env_of(3.2, (0.30, 0.55, SP), (0.60, 0.85, SP), (0.95, 1.55, -55.0), (1.60, 1.85, SP), (1.90, 2.15, SP))
    ws = words(("so", 0.30, 0.60), ("the", 0.60, 0.95), ("pigeon", 0.95, 1.62), ("pepper", 1.62, 1.90),
               ("hot.", 1.90, 2.15))
    out = placed_of(env, ws)
    _, a, b, k = out[2]
    assert k == "heard" and 0.95 <= a and b <= 1.55 + 1e-9 and b - a == pytest.approx(0.45 - 2 * se.BREATH_S), out
    assert out[3][1] == 1.6, out


def test_a_soft_word_at_the_lead_or_tail_keeps_a_burst_only_when_the_guard_hears_it():
    """Attached needs kept words beside it, so the lead and tail are never attached; a word there keeps its burst only
    when it peaks at the -46 guard or over (FINISH v5: no room-relative protection)."""
    ws = words(("faint", 0.3, 0.5), ("loud", 1.2, 1.5), ("faint.", 2.4, 2.6))
    env = env_of(3.0, (0.30, 0.50, -55.0), (1.20, 1.50, SP), (2.40, 2.60, -55.0))
    assert [k for *_, k in placed_of(env, ws)] == ["inaudible", "heard", "inaudible"]      # 15 dB over the room
    env = env_of(3.0, (0.30, 0.50, -45.0), (1.20, 1.50, SP), (2.40, 2.60, -45.0))
    assert [k for *_, k in placed_of(env, ws)] == ["heard", "heard", "heard"]              # the guard hears it


def test_a_breath_with_no_word_stays_silence():
    env = env_of(3.3, (0.30, 0.60, -13.0), (0.65, 0.95, -13.0), (1.40, 1.55, -50.0), (1.95, 2.25, -13.0))
    ref = refiner({"a": (env, words(("we", 0.3, 0.65), ("went", 0.65, 1.95), ("back.", 1.95, 2.25)))})
    assert not ref.layers["a"].attached and not any(a < 1.5 < b for a, b in ref.keeps("a"))


def test_a_word_with_no_sound_in_a_pause_is_offered_and_one_in_a_silence_is_inaudible():
    env = env_of(4.0, (0.3, 0.6, SP), (0.9, 1.2, SP), (2.9, 3.2, SP))
    out = placed_of(env, words(("a", 0.3, 0.6), ("x", 0.65, 0.85), ("b", 0.9, 1.2), ("y", 1.6, 1.8),
                               ("z", 2.0, 2.2), ("c.", 2.9, 3.2)))
    assert [k for *_, k in out] == ["heard", "quiet", "heard", "inaudible", "inaudible", "heard"], out


def test_a_lone_word_in_a_silence_between_heard_words_is_inaudible_and_takes_no_neighbours_sound():
    """'x' wholly in a silence between two heard words: inaudible (removed), never folded or offered, and placed on no
    voiced frame; its neighbours keep their own sound."""
    env = env_of(4.0, (0.3, 0.6, SP), (2.9, 3.2, SP))
    ref = refiner({"a": (env, words(("a", 0.3, 0.6), ("x", 1.6, 1.8), ("c.", 2.9, 3.2)))})
    lay, p, k = ref.layers["a"], ref.placed["a"], ref.kinds["a"]
    assert k == ["heard", "inaudible", "heard"], (k, p)
    fa, fb = se._frames(lay.env, p[1].start, p[1].end)
    assert all(lay.flat[f] for f in range(fa, fb)), p
    assert (p[0].start, p[0].end) == (0.3, 0.6) and (p[2].start, p[2].end) == (2.9, 3.2), p


def test_a_protected_word_with_no_sound_of_its_own_is_quiet_never_folded():
    """L-B3: 'x' alone in a silence between heard words, its span holding a 20 ms blip at the guard (-44, under the
    line at -40, too short for a burst): never auto-removed, so it is placed against its nearest heard neighbour's
    sound and offered, as quiet."""
    env = env_of(4.0, (0.3, 0.6, -10.0), (1.70, 1.72, -44.0), (2.9, 3.2, -10.0))
    out = placed_of(env, words(("a", 0.3, 0.6), ("x", 1.6, 1.8), ("c.", 2.9, 3.2)))
    assert [k for *_, k in out] == ["heard", "quiet", "heard"], out
    assert 0.6 <= out[1][1] < out[1][2] <= 0.6 + se.BREATH_S + 1e-9, out


def test_an_inaudible_word_sits_in_the_breath_of_the_sound_before_it():
    env = env_of(4.0, (0.3, 0.6, SP), (2.9, 3.2, SP))
    ref = refiner({"a": (env, words(("a", 0.3, 0.6), ("x", 1.4, 1.6), ("y", 1.6, 1.8), ("c.", 2.9, 3.2)))})
    p = ref.placed["a"]
    assert all(0.6 < (w.start + w.end) / 2 < ref.keeps("a")[0][1] for w in p[1:3]), p


def test_words_of_no_length_never_share_an_instant():
    """ucla B88: a kept word of no length on the instant a removed word starts put the cut on the kept one, which
    then played on neither side. place() gives every word INAUDIBLE_S at least, in order."""
    lay = se.layer1(MEDIA, env_of(4.0, (0.5, 2.0, -15.0), noise=-60.0), 0.45)
    ws = [Word(0, "we", "we", 0.5, 1.0), Word(1, "go", "go", 1.0, 1.5)] + \
        [Word(2 + k, t, t, 1.5, 1.5) for k, t in enumerate(["room.", "the", "team"])] + [Word(5, "now.", "now", 1.5, 2.0)]
    placed, kind = se.place(ws, lay)
    zero = [p for p in placed[2:5]]
    assert len({round(p.start, 6) for p in zero}) == 3, placed
    assert all(a.end <= b.start + 1e-9 for a, b in zip(placed, placed[1:])), placed
    assert all(p.end - p.start >= se.INAUDIBLE_S - 1e-9 for p in placed), placed


# ── the silence trim and the island rule on the apply's runs ────────────────────────────────────────────────


class _Derived:
    def __init__(self, by_src):
        self.letters = {src: chr(ord("A") + n) for n, src in enumerate(by_src)}
        self.lines = {f"{self.letters[src]}1": Line(f"{self.letters[src]}1", tuple(ws)) for src, ws in by_src.items()}


def run_of(src, a, b, ws=()):
    return Run(src, a, b, 0, "A1", words=list(ws))


def spans(runs):
    return [(r.src, round(r.s_in, 3), round(r.s_out, 3), r.words) for r in runs]


def test_a_kept_run_is_cut_to_layer_1s_keeps():
    env = env_of(4.0, (0.5, 1.5, SP), (2.5, 3.5, SP))
    ws = words(("one", 0.5, 1.5), ("two", 2.5, 3.5))
    ref = refiner({"a": (env, ws)})
    out = se.tidy([run_of("a", 0.0, 4.0, [0, 1])], _Derived({"a": ws}), ref)
    assert spans(out) == [("a", 0.46, 1.54, [0]), ("a", 2.46, 3.54, [1])]


def test_an_island_joins_its_neighbour_across_a_pause_cut():
    env = env_of(3.0, (0.3, 0.6, SP), (0.9, 1.0, SP), (1.3, 1.9, SP))
    ws = words(("so", 0.3, 0.6), ("how", 0.9, 1.0), ("much.", 1.3, 1.9))
    ref = refiner({"a": (env, ws)})
    out = se.tidy([run_of("a", 0.26, 0.64, [0]), run_of("a", 0.86, 1.04, [1]), run_of("a", 1.26, 1.94, [2])],
                  _Derived({"a": ws}), ref)
    assert spans(out) == [("a", 0.26, 1.04, [0, 1]), ("a", 1.26, 1.94, [2])]


def test_an_island_widens_into_its_own_silence_and_a_sliver_goes():
    env = env_of(4.0, (0.3, 0.6, SP), (1.5, 1.6, SP), (2.9, 3.2, SP))
    ws = words(("a", 0.3, 0.6), ("Yes.", 1.5, 1.6), ("c.", 2.9, 3.2))
    ref = refiner({"a": (env, ws)})
    rep = Report()
    out = se.tidy([run_of("a", 0.26, 0.64, [0]), run_of("a", 1.46, 1.64, [1]), run_of("a", 2.2, 2.3),
                   run_of("a", 2.86, 3.24, [2])], _Derived({"a": ws}), ref, rep)
    assert spans(out)[1] == ("a", 1.37, 1.73, [1]) and len(out) == 3
    assert not [f for f in rep.flagged if f["kind"] == "island"]


def test_an_island_that_can_neither_join_nor_widen_is_kept_and_named():
    """(d): removed words hug 'Yes.' on both sides, so it can only stay as it is, and the answer names it."""
    from steps.edit import cut as cc
    env = env_of(3.0, (0.3, 0.6, SP), (0.9, 0.98, SP), (1.0, 1.15, SP), (1.18, 1.3, SP), (2.4, 2.7, SP))
    ws = words(("a", 0.3, 0.6), ("x", 0.9, 0.98), ("Yes.", 1.0, 1.15), ("z", 1.18, 1.3), ("b.", 2.4, 2.7))
    ref = refiner({"a": (env, ws)})
    rep = Report()
    d = _Derived({"a": ws})
    out = se.tidy([run_of("a", 0.26, 0.64, [0]), run_of("a", 0.98, 1.18, [2]), run_of("a", 2.36, 2.74, [4])], d, ref,
                  rep)
    assert spans(out)[1] == ("a", 0.98, 1.18, [2])                      # never shortened, never dropped
    assert {"kind": "island", "letter": "A", "idx": [2], "seconds": 0.2} in rep.flagged
    assert cc._piece_warnings(d, rep.flagged) == ["kept 1 short piece(s) with a heard word, under 0.35 s: A1 0.20 s"]


def test_the_video_opens_and_ends_on_sound():
    env = env_of(4.0, (1.0, 1.5, SP), (1.6, 2.4, SP))
    ws = words(("one", 1.0, 1.5), ("two.", 1.6, 2.4))
    ref = refiner({"a": (env, ws)})
    ref.layers["a"].keeps = [[0.0, 4.0]]                                 # as a held silence would leave it
    out = se.tidy([run_of("a", 0.4, 3.0, [0, 1])], _Derived({"a": ws}), ref)
    assert spans(out) == [("a", 0.96, 2.44, [0, 1])]


# ── v5 fix pass: a soft word's burst (v5a fix 2, L-B2): capped, never into a heard word ─────────────────────

def test_a_soft_words_burst_is_capped_so_it_never_hides_an_empty_stretch():
    """A soft 'so' stretched over 1.5 s of even sub-line noise (35 dB under) between heard words: its burst is one
    run of at most min(LETTER_S x letters + WORD_BASE_S, max-pause - 2 breaths), never the 1.5 s."""
    env = env_of(4.0, (0.30, 0.60, SP), (0.65, 0.95, SP), (1.0, 2.5, SP - 35.0), (2.80, 3.10, SP), (3.15, 3.45, SP),
                 noise=-75.0)
    ws = words(("this", 0.30, 0.65), ("is", 0.65, 0.98), ("so", 0.98, 2.60), ("very", 2.80, 3.15), ("good.", 3.15, 3.45))
    ref = refiner({"a": (env, ws)})
    att = sorted(ref.layers["a"].attached)
    cap = min(se.LETTER_S * 2 + se.WORD_BASE_S, 0.45 - 2 * se.BREATH_S)
    assert att and len(att) * F <= cap + 1e-9 and att[-1] - att[0] + 1 == len(att), (len(att), cap)


def test_a_soft_words_burst_never_reaches_into_a_heard_words_sound():
    """'the' (soft, at -55) right before 'bike' (heard): its burst, DRIFT_S wide of its span, stops at bike's placed
    sound, and so does the word before's."""
    env = env_of(3.0, (0.30, 0.60, SP), (0.70, 0.90, -55.0), (0.92, 1.30, SP), (1.40, 1.70, SP))
    ws = words(("we", 0.30, 0.68), ("the", 0.68, 0.92), ("bike", 0.92, 1.30), ("now.", 1.40, 1.70))
    ref = refiner({"a": (env, ws)})
    p = ref.placed["a"]
    att = ref.layers["a"].attached
    assert att and all(not (p[k].start / F - 1e-6 <= f < p[k].end / F - 1e-6) for f in att for k in (0, 2)), \
        (sorted(att), [(w.start, w.end) for w in p])
