"""A converted clip and the file it was made from.

A clip in another color space is converted beside itself, as `<stem>_normalized_<color space>...mp4`
(lib/normalize.normalized_output_path), and serve moves the clip's `src` onto that file when it is done, which can be
minutes after the clip was transcribed and planned on. It is the same recording with the same times, so what is known by
the source's name (its transcript) or was measured on its sound (a cut's pauses) still holds.

Only the names a conversion gives count. A file made from a converted clip is named after it too, and is another
recording: `talk_normalized_sdr_bt709_cut.mp4` is a piece of it (steps/transform/materialize_cut.py).
"""
import os
import re

from lib.look import MASTER_LOOK, PREVIOUS_MASTER_LOOKS
from lib.types.colorspace import ALL_COLOR_SPACES

_CONVERTED = re.compile(r"^(?P<stem>.+)_normalized_(?:%s)(?:_(?:%s))?(?:_w203)?\.mp4$" % tuple(
    "|".join(map(re.escape, names)) for names in (ALL_COLOR_SPACES, (*PREVIOUS_MASTER_LOOKS, MASTER_LOOK))))
CLIP_EXTENSIONS = (".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi")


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


def original_of(path: str) -> str:
    """The file beside it that the converted clip `path` was made from. `path` itself when it is no converted clip, when
    that file is gone, and when two could be it (`a.mov` and `a.mp4` are converted to one name)."""
    stem = source_stem(path)
    clips = clips_named(stem) if stem else []
    return clips[0] if len(clips) == 1 else path
