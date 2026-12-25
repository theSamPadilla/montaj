"""What lib/speech_energy heard of a recording, kept on disk, so a recording is listened to once.

Every plan and every apply of `cut` goes by the same two readings (the level of each 10 ms, and what sounds like a
voice), and listening to a 31-minute talk takes 11 to 40 s. The first call keeps what it heard, and so does `transcribe`
when it heard the recording itself.

One file a recording in `<workspace>/.cache/speech-readings`, 25 bytes a frame (9 MB an hour of sound), named by the
recording's real path, size, times and file number and by the version of the code that listened. So a recording that
changed, another one under its name and a new version of the code are heard again. A file is written beside its place
and moved there whole, and every byte is checked when it is read. None of this can fail a call: what cannot be written
or read back is listened to, as ever. Over MAX_BYTES, what was used longest ago goes. MONTAJ_READINGS_CACHE_BYTES sets
another limit, and 0 turns all of this off."""
import hashlib
import json
import os
import time
import uuid
import zipfile

import numpy as np

from lib.disk_space import workspace_root

MAX_BYTES = 256 * 1024 * 1024     # about 30 hours of sound
TMP_AGE_S = 3600                  # a half-written file this old is no longer being written: its call died
PARTS = (("level", "<f8"), ("pitched", "?"), ("low", "<f8"), ("low10", "<f8"))


def _limit():
    try:
        return int(os.environ["MONTAJ_READINGS_CACHE_BYTES"])
    except (KeyError, ValueError):
        return MAX_BYTES


def path_for(media, version):
    """Where the readings of `media`, as it is on disk now, belong; None when they are not kept (turned off, no
    workspace folder, or no such file)."""
    root = workspace_root()
    if _limit() <= 0 or not os.path.isdir(root):
        return None
    try:
        real = os.path.realpath(media)
        s = os.stat(real)
    except (OSError, ValueError):
        return None
    key = json.dumps([PARTS, version, real, s.st_size, s.st_mtime_ns, s.st_ctime_ns, s.st_ino])
    return os.path.join(root, ".cache", "speech-readings", hashlib.sha256(key.encode()).hexdigest() + ".zip")


def load(path):
    """The arrays of PARTS at `path`; None when there are none, or one byte is not as it was written."""
    try:
        with zipfile.ZipFile(path) as z:
            parts = [np.frombuffer(z.read(name), kind) for name, kind in PARTS]      # read() compares the checksum
    except Exception:           # not there, not ours to read, cut off, damaged in any way
        return None
    try:
        os.utime(path)          # used now: the last to go
    except OSError:
        pass
    return parts


def save(path, parts):
    """Write the arrays of PARTS to `path`, whole or not at all."""
    tmp = f"{path}.{uuid.uuid4().hex}.tmp"       # not mkstemp: on Windows it can try for ever where it may not write
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with zipfile.ZipFile(tmp, "w") as z:
            for (name, kind), part in zip(PARTS, parts):
                z.writestr(zipfile.ZipInfo(name), np.asarray(part, kind).tobytes())
        os.replace(tmp, path)
        _drop_oldest(os.path.dirname(path))
    except Exception:           # no room, not ours to write: the call has its readings all the same
        pass
    finally:
        _unlink(tmp)            # there only when something above went wrong


def _drop_oldest(folder):
    """Drop what was used longest ago until the folder is under its limit, and what a call that died left
    half-written."""
    left, files = _limit(), []
    with os.scandir(folder) as entries:
        for e in entries:
            try:
                files.append((e.stat().st_mtime, e.stat().st_size, e.path))
            except OSError:     # another call dropped it
                pass
    for used, size, path in sorted(files, reverse=True):
        left -= size
        if left < 0 or path.endswith(".tmp") and time.time() - used > TMP_AGE_S:
            _unlink(path)


def _unlink(path):
    try:
        os.unlink(path)
    except OSError:
        pass
