"""Tests for steps/audio/waveform_peaks.py"""
import errno
import importlib.util
import json
import os
import random
import subprocess
import sys
import time
import wave
import zipfile
from array import array
from pathlib import Path

import pytest

from tests.conftest import HAS_FFMPEG, run_step, assert_error

pytestmark = pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not available")

STEP_PATH = Path(__file__).parent.parent.parent / "steps" / "audio" / "waveform_peaks.py"


@pytest.fixture(scope="module")
def peaks_mod():
    """Import the step module directly for pure-function unit tests (no subprocess)."""
    spec = importlib.util.spec_from_file_location("waveform_peaks", STEP_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# ── fixtures ─────────────────────────────────────────────────────────────────

@pytest.fixture(autouse=True)
def workspace(tmp_path, monkeypatch):
    """A workspace of the test's own: the step keeps its peaks there."""
    ws = tmp_path / "workspace"
    ws.mkdir()
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(ws))
    return ws


@pytest.fixture(scope="module")
def sine_wav(tmp_path_factory):
    """2s pure 440Hz sine at full scale, 44100Hz mono PCM WAV. Lossless source
    so peak amplitudes are predictable (no lossy-codec ripple).

    ffmpeg's lavfi sine source doesn't expose an amplitude option and its
    baseline level varies by build (observed ~-18dBFS on this machine), so
    volume=20 is applied to drive it into hard s16 clipping — a deterministic
    +/-32767 full-scale peak regardless of the source's baseline gain.
    """
    out = tmp_path_factory.mktemp("waveform_peaks") / "sine.wav"
    subprocess.run([
        "ffmpeg", "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2",
        "-af", "volume=20",
        "-c:a", "pcm_s16le", str(out),
    ], check=True, capture_output=True)
    return out


@pytest.fixture(scope="module")
def silence_then_sine_wav(tmp_path_factory):
    """4s WAV: [0,2) pure digital silence, [2,4) full-scale 440Hz sine.

    Lets a windowed fetch (--start/--duration) be verified against ground
    truth — the two halves have unambiguously different amplitude.
    """
    out = tmp_path_factory.mktemp("waveform_peaks") / "silence_then_sine.wav"
    subprocess.run([
        "ffmpeg", "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", "aevalsrc=0:d=2",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2",
        # volume=20 clips the sine half to full scale (see sine_wav's docstring);
        # applied to the sine input only, ahead of the concat.
        "-filter_complex", "[1:a]volume=20[boosted];[0:a][boosted]concat=n=2:v=0:a=1[a]",
        "-map", "[a]", "-c:a", "pcm_s16le", str(out),
    ], check=True, capture_output=True)
    return out


@pytest.fixture(scope="module")
def stereo_left_sine_wav(tmp_path_factory):
    """2s stereo WAV: left channel full-scale 440Hz sine, right channel silence.

    Verifies the mono mixdown actually averages channels rather than just
    picking one — mixdown amplitude should land around half of a mono
    full-scale sine's amplitude.
    """
    out = tmp_path_factory.mktemp("waveform_peaks") / "stereo.wav"
    subprocess.run([
        "ffmpeg", "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2",
        "-f", "lavfi", "-i", "aevalsrc=0:d=2",
        # volume=20 clips the sine input to full scale (see sine_wav's
        # docstring). amerge then stacks each (mono) input's channels in
        # input order, giving a deterministic left=input0/right=input1 --
        # unlike `join`, which has to guess channel names with no explicit map.
        "-filter_complex", "[0:a]volume=20[l];[l][1:a]amerge=inputs=2[a]",
        "-map", "[a]", "-ac", "2", "-c:a", "pcm_s16le", str(out),
    ], check=True, capture_output=True)
    return out


@pytest.fixture(scope="module")
def long_sine_wav(tmp_path_factory):
    """650s sine — long enough that samples-per-second=800 (800*650=520,000)
    exceeds the 500k-pair clamp, forcing a step-down to 200 (200*650=130,000)."""
    out = tmp_path_factory.mktemp("waveform_peaks") / "long_sine.wav"
    subprocess.run([
        "ffmpeg", "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=650",
        "-c:a", "pcm_s16le", str(out),
    ], check=True, capture_output=True)
    return out


# ── pure-function clamp math (fast, no ffmpeg) ────────────────────────────────

def test_choose_resolution_keeps_requested_when_under_clamp(peaks_mod):
    sps, pairs = peaks_mod.choose_resolution(800, 10.0)
    assert sps == 800
    assert pairs == 8000


def test_choose_resolution_steps_down_one_bucket(peaks_mod):
    # 800 * 650 = 520,000 > 500,000 clamp; 200 * 650 = 130,000 fits.
    sps, pairs = peaks_mod.choose_resolution(800, 650.0)
    assert sps == 200
    assert pairs == 130_000


def test_choose_resolution_steps_down_two_buckets(peaks_mod):
    # 800 and 200 both exceed the clamp at this duration; 50 fits.
    # duration where 200*d > 500_000 but 50*d <= 500_000 -> 2600 < d <= 10_000
    sps, pairs = peaks_mod.choose_resolution(800, 3000.0)
    assert sps == 50
    assert pairs == 150_000


def test_choose_resolution_degrades_below_lowest_bucket(peaks_mod):
    # Even the lowest bucket (50) exceeds the clamp at this pathological duration.
    duration = 20_000.0
    sps, pairs = peaks_mod.choose_resolution(800, duration)
    assert sps < 50
    assert pairs == peaks_mod.MAX_PEAK_PAIRS


def test_choose_resolution_never_steps_up(peaks_mod):
    # Requesting 50 never returns 200 or 800, even if there'd be room.
    sps, pairs = peaks_mod.choose_resolution(50, 1.0)
    assert sps == 50


# ── end-to-end CLI ─────────────────────────────────────────────────────────────

def test_waveform_peaks_output_shape(sine_wav):
    proc = run_step("waveform_peaks.py", "--input", str(sine_wav), "--samples-per-second", "50")
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    data = json.loads(proc.stdout)
    assert data["samplesPerSecond"] == 50
    assert data["start"] == 0.0
    assert data["duration"] == pytest.approx(2.0, abs=0.05)
    assert isinstance(data["peaks"], list)
    # 2s * 50/s = 100 pairs -> 200 interleaved values.
    assert len(data["peaks"]) == 200


def test_waveform_peaks_default_resolution(sine_wav):
    proc = run_step("waveform_peaks.py", "--input", str(sine_wav))
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    data = json.loads(proc.stdout)
    assert data["samplesPerSecond"] == 200


def test_waveform_peaks_sine_envelope_is_near_full_scale(sine_wav):
    """Every bucket spans >1 full period of the 440Hz tone at 50 buckets/sec
    (882 samples/bucket vs ~100 samples/period), so every min/max pair should
    be close to the full int16 range for a full-amplitude sine."""
    proc = run_step("waveform_peaks.py", "--input", str(sine_wav), "--samples-per-second", "50")
    data = json.loads(proc.stdout)
    peaks = data["peaks"]
    mins = peaks[0::2]
    maxs = peaks[1::2]
    assert all(m < -28000 for m in mins)
    assert all(m > 28000 for m in maxs)


def test_waveform_peaks_windowed_fetch_selects_correct_region(silence_then_sine_wav):
    # Silence half: [0, 2).
    silent = run_step("waveform_peaks.py", "--input", str(silence_then_sine_wav),
                      "--start", "0", "--duration", "2", "--samples-per-second", "50")
    assert silent.returncode == 0, f"stderr: {silent.stderr}"
    silent_data = json.loads(silent.stdout)
    assert silent_data["start"] == 0.0
    assert silent_data["duration"] == pytest.approx(2.0, abs=0.05)
    assert all(p == 0 for p in silent_data["peaks"])

    # Sine half: [2, 4).
    loud = run_step("waveform_peaks.py", "--input", str(silence_then_sine_wav),
                    "--start", "2", "--duration", "2", "--samples-per-second", "50")
    assert loud.returncode == 0, f"stderr: {loud.stderr}"
    loud_data = json.loads(loud.stdout)
    assert loud_data["start"] == pytest.approx(2.0, abs=0.01)
    assert loud_data["duration"] == pytest.approx(2.0, abs=0.05)
    assert max(loud_data["peaks"]) > 20000


def test_waveform_peaks_start_without_duration_uses_rest_of_file(silence_then_sine_wav):
    proc = run_step("waveform_peaks.py", "--input", str(silence_then_sine_wav),
                    "--start", "2", "--samples-per-second", "50")
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    data = json.loads(proc.stdout)
    assert data["start"] == pytest.approx(2.0, abs=0.01)
    assert data["duration"] == pytest.approx(2.0, abs=0.05)


def test_waveform_peaks_mono_mixdown_averages_channels(stereo_left_sine_wav):
    """Left = full-scale sine, right = silence -> mono mixdown ~ half amplitude
    of a full mono sine (not the full ~32767 the left channel alone would give)."""
    proc = run_step("waveform_peaks.py", "--input", str(stereo_left_sine_wav), "--samples-per-second", "50")
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    peaks = json.loads(proc.stdout)["peaks"]
    max_amp = max(peaks)
    assert 12000 < max_amp < 20000


def test_waveform_peaks_batch_outputs_array(sine_wav):
    proc = run_step("waveform_peaks.py", "--inputs", str(sine_wav), str(sine_wav),
                    "--samples-per-second", "50")
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    result = json.loads(proc.stdout)
    assert isinstance(result, list)
    assert len(result) == 2
    for entry in result:
        assert "samplesPerSecond" in entry and "peaks" in entry


def test_waveform_peaks_missing_input():
    proc = run_step("waveform_peaks.py", "--input", "/no/file.mp4")
    assert_error(proc, "file_not_found")


def test_waveform_peaks_samples_per_second_off_the_buckets_takes_the_nearest(sine_wav):
    # PL89i: once refused; a step carries out what it can
    proc = run_step("waveform_peaks.py", "--input", str(sine_wav), "--samples-per-second", "100")
    assert proc.returncode == 0, proc.stderr
    assert json.loads(proc.stdout)["samplesPerSecond"] == 50


@pytest.mark.slow
def test_waveform_peaks_clamp_steps_down_end_to_end(long_sine_wav):
    proc = run_step("waveform_peaks.py", "--input", str(long_sine_wav), "--samples-per-second", "800")
    assert proc.returncode == 0, f"stderr: {proc.stderr}"
    data = json.loads(proc.stdout)
    assert data["samplesPerSecond"] == 200
    assert len(data["peaks"]) == 2 * 130_000


# Kung fu run: samples-per-second 40 was refused (50, 200 or 800). Steps carry out what they can: the nearest rate,
# said in the answer.
def test_a_rate_between_the_buckets_takes_the_nearest_and_says_so(sine_wav):
    proc = run_step("waveform_peaks.py", "--input", str(sine_wav), "--samples-per-second", "40")
    assert proc.returncode == 0, proc.stderr
    data = json.loads(proc.stdout)
    assert data["samplesPerSecond"] == 50
    assert "50" in data["note"] and "40" in data["note"]
    data = json.loads(run_step("waveform_peaks.py", "--input", str(sine_wav), "--samples-per-second", "500").stdout)
    assert data["samplesPerSecond"] == 800 and "note" in data
    assert "note" not in json.loads(run_step("waveform_peaks.py", "--input", str(sine_wav), "--samples-per-second", "200").stdout)


# ── the sound read in blocks, one decode for every resolution, kept in the workspace ──

NOISE = "anoisesrc=r={r}:d=1.3:a=0.6:seed={seed}"
SOUNDS = {
    "mono 44.1 kHz": ["-f", "lavfi", "-i", NOISE.format(r=44100, seed=1)],
    "stereo": ["-f", "lavfi", "-i", NOISE.format(r=44100, seed=2), "-f", "lavfi", "-i", NOISE.format(r=44100, seed=3),
               "-filter_complex", "[0:a][1:a]amerge=inputs=2"],
    "5.1": ["-f", "lavfi", "-i", NOISE.format(r=48000, seed=4), "-ac", "6"],
    "8 kHz": ["-f", "lavfi", "-i", NOISE.format(r=8000, seed=5)],
    "96 kHz": ["-f", "lavfi", "-i", NOISE.format(r=96000, seed=6)],
    "silence": ["-f", "lavfi", "-i", "anullsrc=r=44100:d=1.3"],
    "10 ms of sound under a longer picture": ["-f", "lavfi", "-i", NOISE.format(r=44100, seed=7).replace("1.3", "0.01"),
                                              "-f", "lavfi", "-i", "testsrc=d=1.3:s=64x64:r=10", "-c:v", "mpeg4"],
}


def make(path, *args):
    subprocess.run(["ffmpeg", "-y", "-v", "error", *args, "-c:a", "pcm_s16le", str(path)], check=True, capture_output=True)
    return path


def noise(path, seed, volume=0.6):
    return make(path, "-f", "lavfi", "-i", f"anoisesrc=r=44100:d=1.3:a={volume}:seed={seed}")


def walked(samples, pairs):
    """The peaks as the step made them before it read in blocks: every bucket walked in Python."""
    peaks = []
    for i in range(pairs):
        lo = i * len(samples) // pairs
        chunk = samples[lo:max(lo + 1, (i + 1) * len(samples) // pairs)]
        peaks += [min(chunk), max(chunk)]
    return peaks


def read_whole(mod, path, rate, start=None, duration=None):
    """The step's answer as it was then: the sound decoded to a WAV and read as a whole."""
    total = mod.get_duration(str(path))
    at = start or 0.0
    length = min(total - at if duration is None else duration, total - at)
    rate, pairs = mod.choose_resolution(rate, length)
    wav = path.with_suffix(".whole.wav")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", mod.ff_seconds(at), "-t", mod.ff_seconds(length), "-i", str(path),
                    "-map", "0:a:0", "-ac", "1", "-ar", "44100", "-c:a", "pcm_s16le", str(wav)], check=True)
    with wave.open(str(wav)) as w:
        samples = array("h", w.readframes(w.getnframes()))
    return {"samplesPerSecond": rate, "start": round(at, 3), "duration": round(length, 3), "peaks": walked(samples, pairs)}


def ask(mod, path, rate=50, start=None, duration=None):
    return mod.process_one(str(path), rate, start, duration, 60)


def kept_files(workspace):
    folder = workspace / ".cache" / "waveform-peaks"
    return sorted(folder.iterdir()) if folder.is_dir() else []


@pytest.fixture
def decodes(peaks_mod, monkeypatch):
    """The ffmpeg runs of a test, and a temporary folder that must be empty after it."""
    seen, real = [], peaks_mod.run
    monkeypatch.setattr(peaks_mod, "run", lambda cmd, **kw: (seen.append(cmd), real(cmd, **kw))[1])
    return seen


@pytest.fixture
def scratch(tmp_path, monkeypatch):
    folder = tmp_path / "scratch"
    folder.mkdir()
    monkeypatch.setattr("tempfile.tempdir", str(folder))
    yield folder
    assert list(folder.iterdir()) == [], "a temporary file stayed behind"


@pytest.mark.parametrize("name", SOUNDS)
def test_the_peaks_are_those_of_the_sound_read_as_a_whole(peaks_mod, tmp_path, scratch, name):
    source = make(tmp_path / "source.mov", *SOUNDS[name])
    for rate in (50, 200, 800):
        assert ask(peaks_mod, source, rate) == read_whole(peaks_mod, source, rate)
    if "10 ms" not in name:
        assert ask(peaks_mod, source, 200, 0.4, 0.5) == read_whole(peaks_mod, source, 200, 0.4, 0.5)
        assert ask(peaks_mod, source, 50, 1.29, 0.004) == read_whole(peaks_mod, source, 50, 1.29, 0.004)


@pytest.mark.parametrize("total, pairs", [(1, 1), (5, 9), (1000, 7), (1000, 1000), (1001, 1000), (999, 1000), (40_000, 1), (39_999, 333)])
def test_blocks_of_any_size_give_the_same_peaks(peaks_mod, tmp_path, monkeypatch, total, pairs):
    rng = random.Random(total * pairs)
    samples = array("h", [rng.randint(-32768, 32767) for _ in range(total)])
    pcm = tmp_path / "sound.pcm"
    pcm.write_bytes(samples.tobytes())
    for block in (1, 7, 1000, 1 << 20):
        monkeypatch.setattr(peaks_mod, "READ_SAMPLES", block)
        assert peaks_mod.compute_peaks(str(pcm), pairs).tolist() == walked(samples, pairs)


def test_one_decode_serves_every_resolution_and_the_next_opening(peaks_mod, tmp_path, workspace, decodes, scratch, monkeypatch):
    source = noise(tmp_path / "a.wav", 1)
    first = ask(peaks_mod, source, 50)
    assert len(decodes) == 1 and len(kept_files(workspace)) == 1
    monkeypatch.setattr(peaks_mod, "get_duration", lambda path: pytest.fail("the kept peaks know the length"))
    assert ask(peaks_mod, source, 50) == first
    finer = [ask(peaks_mod, source, 200), ask(peaks_mod, source, 800)]
    assert len(decodes) == 1
    monkeypatch.undo()
    assert finer == [read_whole(peaks_mod, source, 200), read_whole(peaks_mod, source, 800)]


def test_kept_peaks_need_no_ffmpeg_at_all(tmp_path, monkeypatch):
    source = noise(tmp_path / "a.wav", 1)
    first = run_step("waveform_peaks.py", "--input", str(source), "--samples-per-second", "800")
    assert first.returncode == 0, first.stderr
    for tool in ("MONTAJ_FFMPEG", "MONTAJ_FFPROBE"):
        monkeypatch.setenv(tool, str(tmp_path / "no-such-program"))
    again = run_step("waveform_peaks.py", "--input", str(source), "--samples-per-second", "800")
    assert again.returncode == 0, again.stderr
    assert again.stdout == first.stdout


def test_another_file_under_the_same_name_is_decoded(peaks_mod, tmp_path, decodes):
    source, other = noise(tmp_path / "a.wav", 1), noise(tmp_path / "b.wav", 2, 0.1)
    assert source.stat().st_size == other.stat().st_size
    ask(peaks_mod, source)
    wanted = read_whole(peaks_mod, other, 50)["peaks"]
    before = source.stat()
    os.utime(other, ns=(before.st_atime_ns, before.st_mtime_ns))  # a copy that kept the first one's time
    os.replace(other, source)
    assert ask(peaks_mod, source)["peaks"] == wanted
    noise(source, 3)  # written over in place
    assert ask(peaks_mod, source) == read_whole(peaks_mod, source, 50)
    assert len(decodes) == 3


def _cut(path):
    path.write_bytes(path.read_bytes()[:-200])


def _flip(path):
    data = bytearray(path.read_bytes())
    data[len(data) // 2] ^= 0xFF
    path.write_bytes(data)


def _zip(**members):
    def write(path):
        with zipfile.ZipFile(path, "w") as z:
            for name, data in members.items():
                z.writestr(name.lstrip("p"), data)
    return write


@pytest.mark.parametrize("spoil", [
    lambda path: path.write_bytes(b""), lambda path: path.write_text("{}"), _cut, _flip,
    _zip(duration="1.3"), _zip(p65=b"\0" * 260), _zip(duration="soon", p65=b"\0" * 260), _zip(duration="1.3", p65=b"\0" * 100),
    _zip(duration="1.3", p7=b"\0" * 28), _zip(duration="1.3", readme="hello"),
], ids=["empty", "text", "cut off", "a flipped byte", "no peaks", "no length", "no number", "too few peaks", "other peaks", "other content"])
def test_a_broken_kept_file_is_decoded_again_and_replaced(peaks_mod, tmp_path, workspace, decodes, spoil):
    source = noise(tmp_path / "a.wav", 1)
    first = ask(peaks_mod, source)
    [kept] = kept_files(workspace)
    good = kept.read_bytes()
    spoil(kept)
    assert ask(peaks_mod, source) == first
    assert len(decodes) == 2
    assert kept_files(workspace) == [kept] and kept.read_bytes() == good


def test_without_a_place_to_keep_them_the_answer_is_the_same(peaks_mod, tmp_path, workspace, scratch, monkeypatch):
    source = noise(tmp_path / "a.wav", 1)
    wanted = read_whole(peaks_mod, source, 50)

    def full(*args, **kw):
        raise OSError(errno.ENOSPC, "No space left on device")
    with monkeypatch.context() as m:
        m.setattr(zipfile.ZipFile, "writestr", full)
        assert ask(peaks_mod, source) == wanted
    assert kept_files(workspace) == []
    with monkeypatch.context() as m:
        m.setattr(peaks_mod.os, "replace", full)  # Windows: another run is reading the kept file
        assert ask(peaks_mod, source) == wanted
    assert kept_files(workspace) == []
    (workspace / ".cache" / "waveform-peaks").rmdir()
    (workspace / ".cache" / "waveform-peaks").write_text("a file where the folder belongs")
    assert ask(peaks_mod, source) == wanted
    monkeypatch.setenv("MONTAJ_WORKSPACE_DIR", str(tmp_path / "none"))
    assert ask(peaks_mod, source) == wanted
    assert not (tmp_path / "none").exists()


def test_a_file_that_changes_while_it_is_decoded_is_not_kept(peaks_mod, tmp_path, workspace, monkeypatch):
    source, real = noise(tmp_path / "a.wav", 1), peaks_mod.run

    def grow(cmd, **kw):
        real(cmd, **kw)
        with open(source, "ab") as f:
            f.write(b"\0\0")
    monkeypatch.setattr(peaks_mod, "run", grow)
    ask(peaks_mod, source)
    assert kept_files(workspace) == []


def test_peaks_nobody_uses_are_removed_and_so_is_the_surplus(peaks_mod, tmp_path, workspace, monkeypatch):
    sources = [noise(tmp_path / f"{i}.wav", i) for i in range(4)]
    kept = []
    for i, source in enumerate(sources[:3]):
        ask(peaks_mod, source)
        [new] = set(kept_files(workspace)) - set(kept)
        kept.append(new)
        os.utime(new, (time.time() - 1000 + i,) * 2)
    os.utime(kept[1], (time.time() - peaks_mod.KEEP_AGE_S - 60,) * 2)
    ask(peaks_mod, sources[0])  # used again: the newest now
    assert kept_files(workspace) == sorted(kept)
    monkeypatch.setattr(peaks_mod, "KEEP_BYTES", kept[0].stat().st_size * 5 // 2)  # room for two
    ask(peaks_mod, sources[3])
    left = kept_files(workspace)
    assert len(left) == 2 and kept[0] in left and kept[1] not in left and kept[2] not in left


def test_two_runs_at_once_and_a_batch(peaks_mod, tmp_path, workspace):
    a, b = noise(tmp_path / "a.wav", 1), noise(tmp_path / "b.wav", 2)
    cmd = [sys.executable, str(STEP_PATH), "--samples-per-second", "200", "--inputs", str(a), str(b), str(a)]
    runs = [subprocess.Popen(cmd, stdout=subprocess.PIPE, text=True) for _ in range(3)]
    answers = [json.loads(run.communicate()[0]) for run in runs]
    first, second = read_whole(peaks_mod, a, 200), read_whole(peaks_mod, b, 200)
    assert answers == [[first, second, first]] * 3
    assert [path.suffix for path in kept_files(workspace)] == [".zip", ".zip"]


def test_no_sound_says_so_as_before_and_leaves_nothing(peaks_mod, tmp_path, workspace, scratch, capfd):
    silent = tmp_path / "silent.mov"
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=d=1:s=64x64:r=10", "-c:v", "mpeg4", str(silent)], check=True)
    with pytest.raises(SystemExit):
        ask(peaks_mod, silent)
    said = json.loads(capfd.readouterr().err)
    assert said["error"] == "unexpected_error" and "matches no streams" in said["message"]
    short = make(tmp_path / "short.mov", *SOUNDS["10 ms of sound under a longer picture"])
    with pytest.raises(SystemExit):
        ask(peaks_mod, short, 50, 1.0, 0.2)
    assert json.loads(capfd.readouterr().err) == {"error": "no_audio", "message": f"No decodable audio samples in {short}"}
    assert kept_files(workspace) == []
