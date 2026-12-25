#!/usr/bin/env python3
"""Emit min/max peak pairs for an audio waveform at a fixed samples-per-second
resolution, for driving a scrubbable waveform view in the editor timeline.

Decodes the first audio stream (-map 0:a:0) to mono PCM — peaks are a visual,
one channel by design — then downsamples it into min/max buckets. An optional
--start/--duration window limits decode to just part of the source file.

Total peak pairs are clamped to 500k per call: if the requested resolution
times the window duration would exceed that, the resolution is stepped down
through the bucketed values (800 -> 200 -> 50) and the actual value used is
reported in the output, never silently truncated.

One decode gives every resolution. They are kept in the workspace, so the next
zoom level and the next opening of the project need no ffmpeg.
"""
import json, math, os, sys, argparse, hashlib, tempfile, time, zipfile
from array import array
from concurrent.futures import ThreadPoolExecutor, as_completed

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "lib"))
from common import fail, require_file, run, get_duration, ffmpeg_bin, ff_seconds, ff_input
from disk_space import workspace_root

RESOLUTIONS = (50, 200, 800)      # bucketed samples-per-second values
MAX_PEAK_PAIRS = 500_000          # total-samples clamp per invocation
DECODE_SAMPLE_RATE = 44100
READ_SAMPLES = 1 << 20            # held at a time: two hours of sound are 635 MB

KEPT_VERSION = 1                  # one more when the same file would give other numbers
KEEP_BYTES = 256 * 1024 ** 2
KEEP_AGE_S = 30 * 24 * 3600       # not used for this long


def choose_resolution(requested: int, window_duration: float) -> tuple:
    """Return (samples_per_second, pairs) honoring the MAX_PEAK_PAIRS clamp.

    Steps down through RESOLUTIONS (never up) until the total pairs fit the
    clamp. If even the lowest bucket doesn't fit (a pathologically long
    window), degrades further so the clamp always holds — the reported value
    stays truthful rather than silently overflowing.
    """
    for sps in sorted((r for r in RESOLUTIONS if r <= requested), reverse=True):
        pairs = max(1, math.ceil(window_duration * sps))
        if pairs <= MAX_PEAK_PAIRS:
            return sps, pairs
    degraded = MAX_PEAK_PAIRS / window_duration
    return round(degraded, 3), MAX_PEAK_PAIRS


def decode_mono_samples(input_path: str, start: float, duration: float, timeout: int) -> str:
    """Decode a source-time window of the first audio stream to mono int16 PCM, in a file the caller deletes."""
    fd, pcm_path = tempfile.mkstemp(suffix=".pcm")
    os.close(fd)
    try:
        run([ffmpeg_bin(), "-y",
             "-ss", ff_seconds(start), "-t", ff_seconds(duration),
             "-i", ff_input(input_path),
             "-map", "0:a:0", "-ac", "1", "-ar", str(DECODE_SAMPLE_RATE),
             "-c:a", "pcm_s16le", "-f", "s16le",
             pcm_path], timeout=timeout)
        return pcm_path
    except BaseException:
        _remove(pcm_path)
        raise


def compute_peaks(pcm_path: str, pairs: int) -> array:
    """Interleaved [min, max, min, max, ...] — one pair per bucket, buckets
    split as evenly as possible across the decoded sample count."""
    import numpy as np  # here, not above: a kept answer needs none
    total = os.path.getsize(pcm_path) // 2
    edges = np.arange(pairs + 1, dtype=np.int64) * total // pairs
    peaks = np.empty((pairs, 2), dtype=np.int16)
    with open(pcm_path, "rb") as f:
        if total < pairs:  # a bucket without a sample of its own takes the one it falls on
            peaks[:] = np.fromfile(f, dtype="<i2")[edges[:-1], None]
        else:
            step = max(1, READ_SAMPLES * pairs // total)
            for i in range(0, pairs, step):
                here = edges[i:i + step + 1]
                samples = np.fromfile(f, dtype="<i2", count=int(here[-1] - here[0]))
                peaks[i:i + step, 0] = np.minimum.reduceat(samples, here[:-1] - here[0])
                peaks[i:i + step, 1] = np.maximum.reduceat(samples, here[:-1] - here[0])
    return array("h", peaks.tobytes())


def kept_path(input_path: str, start, duration):
    """Where this file's peaks are kept: another name as soon as the file is another. None without a workspace."""
    try:
        root, st = workspace_root(), os.stat(input_path)
    except OSError:
        return None
    if not os.path.isdir(root):
        return None
    key = json.dumps([KEPT_VERSION, os.path.realpath(input_path), st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_ino,
                      start, duration])
    return os.path.join(root, ".cache", "waveform-peaks", hashlib.sha256(key.encode()).hexdigest() + ".zip")


def read_kept(path) -> tuple:
    """(the file's length in seconds, {pairs: peaks}) as an earlier run kept them, or (None, {})."""
    try:
        with zipfile.ZipFile(path) as z:  # checks every byte it reads
            total_duration = float(z.read("duration"))
            levels = {int(name): array("h", z.read(name)) for name in z.namelist() if name != "duration"}
        if not levels or any(len(peaks) != 2 * pairs for pairs, peaks in levels.items()):
            return None, {}
        os.utime(path)  # in use
        return total_duration, levels
    except Exception:  # none, or a broken one: decode again
        return None, {}


def keep(path: str, total_duration: float, levels: dict):
    """Best effort: on a full or read-only disk the next request decodes again."""
    tmp = None
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        fd, tmp = tempfile.mkstemp(suffix=".tmp", dir=os.path.dirname(path))
        with os.fdopen(fd, "wb") as f, zipfile.ZipFile(f, "w") as z:
            z.writestr(zipfile.ZipInfo("duration"), repr(total_duration))
            for pairs, peaks in levels.items():
                z.writestr(zipfile.ZipInfo(str(pairs)), peaks.tobytes())
        os.replace(tmp, path)  # whole or not at all
        tmp = None
        prune(os.path.dirname(path))
    except OSError:
        pass
    finally:
        if tmp:
            _remove(tmp)


def prune(folder: str):
    """Remove what was not used for long, and the least recently used beyond KEEP_BYTES."""
    files = []
    for entry in os.scandir(folder):
        try:
            files.append((entry.stat().st_mtime, entry.stat().st_size, entry.path))
        except OSError:
            pass  # another run removed it
    now, room = time.time(), KEEP_BYTES
    for mtime, size, path in sorted(files, reverse=True):
        room -= size
        if room < 0 or now - mtime > KEEP_AGE_S:
            _remove(path)


def _remove(path: str):
    try:
        os.unlink(path)
    except OSError:
        pass


def process_one(input_path: str, samples_per_second: int, start, duration, timeout: int) -> dict:
    require_file(input_path)
    kept = kept_path(input_path, start, duration)
    total_duration, levels = read_kept(kept)
    if total_duration is None:
        total_duration = get_duration(input_path)

    window_start = max(0.0, start) if start is not None else 0.0
    if window_start >= total_duration:
        fail("invalid_window",
             f"--start ({window_start}) is at or beyond the file duration ({total_duration})")

    window_duration = duration if duration is not None else (total_duration - window_start)
    window_duration = min(window_duration, total_duration - window_start)
    if window_duration <= 0:
        fail("invalid_window", "--duration must select a positive window within the file")

    sps, pairs = choose_resolution(samples_per_second, window_duration)

    if pairs not in levels:
        pcm_path = decode_mono_samples(input_path, window_start, window_duration, timeout)
        try:
            if os.path.getsize(pcm_path) == 0:
                fail("no_audio", f"No decodable audio samples in {input_path}")
            levels = {n: compute_peaks(pcm_path, n)
                      for n in {choose_resolution(r, window_duration)[1] for r in RESOLUTIONS}}
        finally:
            _remove(pcm_path)
        if kept and kept == kept_path(input_path, start, duration):  # not when the file changed meanwhile
            keep(kept, total_duration, levels)

    return {
        "samplesPerSecond": sps,
        "start": round(window_start, 3),
        "duration": round(window_duration, 3),
        "peaks": levels[pairs].tolist(),
    }


def main():
    parser = argparse.ArgumentParser(
        description="Emit min/max audio peak pairs at a fixed samples-per-second resolution")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--input",  help="Single source video or audio file")
    group.add_argument("--inputs", nargs="+", metavar="FILE", help="Multiple source files (processed in parallel)")
    parser.add_argument("--samples-per-second", type=int, default=200,
                        help="Peak-pair resolution per second: 50, 200, or 800 (default: 200). "
                             "Stepped down automatically (and reported in the output) if the total "
                             "pairs would exceed the 500k clamp.")
    parser.add_argument("--start",    type=float, default=None, help="Window start in seconds (default: 0)")
    parser.add_argument("--duration", type=float, default=None, help="Window duration in seconds (default: rest of the file)")
    parser.add_argument("--timeout",  type=int, default=300, help="ffmpeg decode timeout in seconds")
    parser.add_argument("-P", "--parallel", type=int, default=0,
                        help="Max parallel workers for --inputs (default: number of inputs)")
    args = parser.parse_args()
    # PL89i: a rate between the buckets takes the nearest one (the higher on a tie), said in each answer, never refused
    asked = args.samples_per_second
    args.samples_per_second = min(RESOLUTIONS, key=lambda r: (abs(r - asked), -r))
    note = None if asked in RESOLUTIONS else f"samples-per-second {asked} is not a bucket: {args.samples_per_second} (of 50, 200, 800)"

    def noted(r):
        return {**r, "note": note} if note else r

    if args.input:
        result = process_one(args.input, args.samples_per_second, args.start, args.duration, args.timeout)
        print(json.dumps(noted(result)))
    else:
        workers = args.parallel or len(args.inputs)
        results: dict[int, dict] = {}
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {
                pool.submit(process_one, path, args.samples_per_second, args.start, args.duration, args.timeout): i
                for i, path in enumerate(args.inputs)
            }
            for future in as_completed(futures):
                idx = futures[future]
                results[idx] = future.result()
        print(json.dumps([noted(results[i]) for i in range(len(args.inputs))]))


if __name__ == "__main__":
    main()
