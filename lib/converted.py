"""A converted clip and the file it was made from.

A clip in another color space is converted beside itself, as `<stem>_normalized_<color space>...mp4`
(lib/normalize.normalized_output_path), and serve moves the clip's `src` onto that file when it is done, which can be
minutes after the clip was transcribed and planned on. It is the same recording with the same times, so what is known by
the source's name (its transcript) or was measured on its sound (a cut's pauses) still holds.

Only the names a conversion gives count. A file made from a converted clip is named after it too, and is another
recording: `talk_normalized_sdr_bt709_cut.mp4` is a piece of it (steps/transform/materialize_cut.py).
"""
import functools
import os
import re
import subprocess
import unicodedata

from lib.common import ff_path, ffprobe_bin
from lib.look import MASTER_LOOK, PREVIOUS_MASTER_LOOKS
from lib.types.colorspace import ALL_COLOR_SPACES

_SPACES, _LOOKS = ("|".join(map(re.escape, names)) for names in (ALL_COLOR_SPACES, (*PREVIOUS_MASTER_LOOKS, MASTER_LOOK)))
_CONVERTED = re.compile(rf"^(?P<stem>.+)_normalized_(?:{_SPACES})(?:_(?:{_LOOKS}))?(?:_w203)?\.mp4$")
# Every name lib/proxy.proxy_path_for has given (cli/commands/clean.PROXY_RE), and no other: `a_proxy_1080.mp4` is a camera's.
_PREVIEW = re.compile(rf"^(?P<stem>.+)_proxy_(?:hable1|{_LOOKS})(?:_h264)?\.mp4$")
CLIP_EXTENSIONS = (".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi", ".mts", ".m2ts", ".ts", ".3gp", ".mxf", ".mpg", ".mpeg",
                   ".wmv", ".flv")      # render.js VIDEO_EXT


def source_stem(path: str) -> str | None:
    """The path, less its ending, of the file a converted clip is named after. None for any other file."""
    name = os.path.basename(path)
    m = _CONVERTED.match(name)
    return path[:len(path) - len(name) + m.end("stem")] if m else None


def clips_named(stem: str) -> list[str]:
    """The clips on disk whose path is `stem` and an ending."""
    folder, name = os.path.split(stem)
    try:
        found = os.listdir(folder or ".")
    except OSError:
        return []
    clips = [stem + n[len(name):] for n in found if n.startswith(name + ".") and n[len(name):].lower() in CLIP_EXTENSIONS]
    return [c for c in clips if os.path.isfile(c)]


def stem_is_taken(folder, name: str, in_place: bool = False) -> bool:
    """Whether a video named `name` would share its stem with one in `folder`, or with a file made from one: now, from
    one that is gone, or later. Converted files and previews are named after the stem alone, so `a.mp4` beside `a.mov`
    would show, and write over, the ones of `a.mov`, and `a_normalized_sdr_bt709.mp4` would be written over once `a.mov`
    is converted. What lies there for a clip (`a.json`, `a.srt`) is no other clip. `in_place`: `name` is in the folder
    already, and what was made from its stem may be its own.

    A number behind a name must free it (`a_proxy_natural1_h264_clip2.mp4`), or the search for a free one finds none."""
    def parts(n):       # names that differ in case, or in how an accent is written, are one file on macOS
        return os.path.splitext(unicodedata.normalize("NFC", n).casefold())

    stem, ending = parts(name)
    if ending not in CLIP_EXTENSIONS:
        return False
    try:
        held = [parts(n) for n in os.listdir(folder)]
    except OSError:
        return False
    clips = [s for s, e in held if e in CLIP_EXTENSIONS]
    if in_place:
        return clips.count(stem) > 1
    if stem in clips or any(s.startswith((f"{stem}_normalized_", f"{stem}_proxy_")) for s, _ in held):
        return True
    while made := _CONVERTED.match(f"{stem}.mp4") or _PREVIEW.match(f"{stem}.mp4"):     # a converted clip has a preview too
        stem = made["stem"]
        if stem in clips:
            return True
    return False


def original_of(path: str) -> str:
    """The file beside it that the converted clip `path` was made from. `path` itself when it is no converted clip, when
    that file is gone, and when two could be it (`a.mov` and `a.mp4` are converted to one name)."""
    stem = source_stem(path)
    clips = clips_named(stem) if stem else []
    return clips[0] if len(clips) == 1 else path


@functools.lru_cache(maxsize=8192)      # two files a clip; a project can hold hundreds
def _seconds(path: str, size: int, mtime_ns: int) -> float:
    probe = [ffprobe_bin(), "-v", "quiet", "-show_entries", "format=duration", "-of", "csv=p=0", ff_path(path)]
    return float(subprocess.run(probe, capture_output=True, text=True, timeout=30).stdout)


def is_as_long(clip: str, source: str) -> bool:
    """Whether a converted clip can have been made from `source`: a conversion keeps the length. One that was brought in
    from elsewhere can lie beside another recording with the name of its source. True when a length can't be read."""
    if clip == source:
        return True
    try:
        a, b = (_seconds(p, st.st_size, st.st_mtime_ns) for p, st in ((p, os.stat(p)) for p in (clip, source)))
    except (OSError, ValueError, subprocess.SubprocessError):
        return True
    return abs(a - b) <= max(0.5, b / 100)
