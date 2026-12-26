#!/usr/bin/env python3
"""Ingest a single new source clip into an already-initialized project.

Reproduces `montaj init`'s per-clip ingest pipeline (stage -> probe ->
normalize -> proxy) for ONE source, so a clip can be added to a project after
init and land a `sources` entry identical in shape to what init writes. This is
the shared primitive behind a post-init "add clip" route; init itself is
untouched — it stays the source of truth for the multi-clip creation flow, and
this module mirrors its per-clip decisions (see project/init.py:_normalize_one,
_schedule_proxy, _copy_into_workspace).

Deliberate deviations from init (all sound for a single, synchronous add):
  - No proxy inline-duration gate. init defers long-source proxies to a
    backfill job because it runs inside serve's 1800s project-creation budget;
    a standalone add has no such budget, so it always proxies inline.
  - No concurrency machinery (ThreadPoolExecutor, encode semaphores, per-path
    proxy locks). Those exist to parallelize N clips safely; here there is one
    clip and one caller.
  - Staging is copy-only (init also offers a symlink path for clips-workflow
    fan-out, which this entry point does not need).
"""
import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(__file__))  # add lib/ so `from common` works in all invocation modes
from common import get_duration, progress
from audio_level import is_silent_audio

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))  # add repo root so `from lib.types...` works
from lib.clone import clone_new
from lib.color_provenance import ProbeError, proxy_source_for
from lib.converted import stem_is_taken
from lib.disk_space import create_new, file_sizes, preflight, remove_partial
from lib.normalize import probe_video, is_audio_only, is_normalized, normalized_output_path, normalize
from lib.proxy import proxy_path_for, is_proxy_fresh, make_proxy
from lib.types.colorspace import detect_from_transfer, is_hdr, require_valid_key


def _is_inside(path: str, directory: str) -> bool:
    """True if *path*'s realpath is *directory*'s realpath or nested under it."""
    path = os.path.realpath(path)
    directory = os.path.realpath(directory)
    return path == directory or path.startswith(directory + os.sep)


def _stage_into_project(src: str, project_dir: str, prefix: str) -> str:
    """Copy *src* into *project_dir*, avoiding name collisions with a numeric suffix.

    Faithful replication of project/init.py:_copy_into_workspace's copy path: on
    collision the destination is renamed ``<base>_<prefix><N><ext>`` where N
    starts at 2; ``a.mp4`` collides with ``a.mov`` too (`stem_is_taken`).
    Returns the copied file's path.

    Replicated rather than imported: that helper is private, and importing
    project.init into a lib/ module would both invert the lib<-project
    dependency layering and pull init's entire CLI import tree (remote_io,
    profile_assets, workflow, the type modules) into this small primitive.
    Copy-only here — post-init ingest never symlinks.

    Guard: when *src* already lives inside *project_dir* — e.g. a browser
    upload staged there by an existing route before ingest runs — no copy is
    made; the file is used in place. Without this, a source already staged at
    (say) ``<project_dir>/uploads/shot.mp4`` would get copied a second time to
    ``<project_dir>/shot.mp4`` (or ``shot_clip2.mp4`` on a name collision),
    leaving a duplicate on disk. Native-picker sources (outside project_dir)
    are unaffected and still get copied in as before, and so is a file beside
    another clip of its stem, to get one of its own.
    """
    name = os.path.basename(src)
    if _is_inside(src, project_dir) and not stem_is_taken(os.path.dirname(os.path.realpath(src)), name, in_place=True):
        return src
    base, ext = os.path.splitext(name)
    naming = (project_dir, name, lambda _n, i: f"{base}_{prefix}{i}{ext}", stem_is_taken)
    # A clone takes no space, so it comes before the check for room.
    dest = clone_new(src, *naming)
    if dest is not None:
        return dest
    # §541: refuse before copying when the source will not fit (with headroom;
    # an unreadable size or free space never blocks).
    preflight(project_dir, file_sizes([src]))
    # The name is reserved by creating the file exclusively, so two imports of
    # one name at once (GX010001.MP4 repeats across cards) never pick the same
    # file, and a failed copy removes only the file this import created.
    dest = create_new(*naming)
    try:
        shutil.copy2(src, dest)
    except BaseException:
        remove_partial(dest)
        raise
    return dest


def ingest_source(
    project_dir: str,
    src_path: str,
    color_space: str,
    normalize_mode: str = "eager",
    *,
    proxy: bool = True,
    clip_id: str | None = None,
    should_stop=None,
    on_probe=None,
) -> dict:
    """Ingest one source video into an initialized project; return its clip dict.

    Mirrors init's per-clip pipeline for a single source:
      1. Stage (copy) the source into *project_dir* (collision-suffixed).
      2. Probe it.
      3. Normalize per *normalize_mode* ("eager" transcodes non-conformant
         sources to *color_space*; "lazy" leaves the source untouched).
      4. Record source duration.
      5. Generate a preview proxy (unless *proxy* is False).

    Args:
      project_dir: project directory the clip is staged into and artifacts land in.
      src_path: source video to ingest (may live outside *project_dir*).
      color_space: project target color space key (one of the valid
        `ColorSpaceKey`s). Validated up front — raises ValueError if unknown.
      normalize_mode: "eager" (default) or "lazy", same semantics as init.
      proxy: whether to encode a preview proxy.
      clip_id: id for the returned dict. When None (default), the ``id`` key is
        OMITTED entirely so the caller (e.g. the add-clip route) assigns the
        final id when appending to ``project["sources"]`` — this keeps id
        allocation the caller's responsibility, exactly as init owns ``clip-<i>``.
      on_probe: called with probe_video's answer for the staged file (None for
        one that isn't video), so a caller that needs it doesn't ask again.

    Returns a clip dict of the same shape init writes, plus source dimensions:
        {"id"?, "type": "video" (or "audio" for an audio file), "src", "start": 0.0, "end": 0.0,
         "sourceDuration", "sourceWidth"?, "sourceHeight"?, "sourceCreatedAt"?, "silentAudio"?,
         "proxySrc"?}
    Optional keys: ``id`` only when *clip_id* is given; ``sourceWidth`` /
    ``sourceHeight`` only when the probe succeeded; ``sourceCreatedAt`` only when
    the container carried a `creation_time` tag; ``proxySrc`` only when a
    proxy was generated (or an already-fresh one adopted). Transcode/proxy
    failures never raise — they fall back to the staged source and no proxy,
    mirroring init. So does a clip whose provenance ffprobe could not read
    (ProbeError): it is imported without a proxy, and the failure is logged.
    """
    require_valid_key(color_space)

    staged_src = os.path.abspath(_stage_into_project(os.path.abspath(src_path), project_dir, "clip"))
    info = probe_video(staged_src)
    if on_probe is not None:
        on_probe(info)

    clip: dict = {}
    if clip_id is not None:
        clip["id"] = clip_id
    # An audio file (cover art included) is not footage: it has no video to probe, normalize or proxy.
    clip["type"] = "audio" if info is None and is_audio_only(staged_src) else "video"
    clip["src"] = staged_src
    clip["start"] = 0.0
    clip["end"] = 0.0

    # Lazy mode never transcodes: `src` stays the staged original.
    if normalize_mode != "lazy":
        # Eager: conform non-normalized sources to the project color space.
        if info is not None and not is_normalized(staged_src, info, color_space):
            tonemapped = (
                is_hdr(detect_from_transfer(info.get("color_transfer")))
                and color_space == "sdr_bt709"
            )
            sdr_stretch = (
                not is_hdr(detect_from_transfer(info.get("color_transfer")))
                and is_hdr(color_space)
            )
            out = normalized_output_path(staged_src, color_space, tonemapped=tonemapped,
                                         sdr_stretch=sdr_stretch)
            # §682: the project was deleted meanwhile: normalize would make its output folder again.
            if should_stop is not None and should_stop():
                raise RuntimeError("stopped")
            try:
                normalize(staged_src, out, color_space, info=info)
                if sdr_stretch:
                    # An SDR source into an HDR project (PV42): the conversion is
                    # a full-source cache, and `src` stays the staged original.
                    clip["normalizedSrc"] = out
                    clip["normalizedInPoint"] = 0
                else:
                    clip["src"] = out
            except SystemExit:
                # normalize() fails via fail() -> SystemExit; keep the original src.
                pass

    # Source duration — computed against the final src (post-normalize in eager).
    try:
        clip["sourceDuration"] = get_duration(clip["src"])
    except (Exception, SystemExit):
        pass

    # Audio present but silent, measured on the staged original (a normalized
    # master may add a silent track): data only, key absent otherwise.
    if is_silent_audio(staged_src):
        clip["silentAudio"] = True

    if info is not None:
        clip["sourceWidth"] = info["display_width"]
        clip["sourceHeight"] = info["display_height"]
        # Recording timestamp (ISO 8601), when the container carries one — lets
        # the footage bin sort by "Date created". Absent for footage with no
        # creation_time tag, which the bin sorts last.
        if info.get("creation_time"):
            clip["sourceCreatedAt"] = info["creation_time"]

    if proxy and info is not None:
        # The proxy's input and grade come from the provenance of the final
        # `src` (PV42): an SDR original (an SDR clip in an HDR project keeps it
        # as `src`, T3) or a master conformed to SDR is encoded ungraded; HDR-
        # origin footage is graded. A marked SDR-origin conversion is encoded
        # from its original. The proxy is named after the file it reads.
        # Lazy encodes from the realpath so symlinked fan-out children converge
        # on one shared proxy (init's lazy-arm contract).
        try:
            proxy_src, proxy_tonemap = proxy_source_for(clip["src"])
        except ProbeError as e:
            # The clip, or the original its marker names, exists and could not
            # be read (PV57): which file the proxy comes from and its grade are
            # unknown. The import is kept and only its proxy is skipped, logged
            # with the file and the reason like init's own proxy failure. A
            # later proxy pass (serve's "Generate previews") makes it once the
            # file reads; a proxy made now would be kept until its source changes.
            progress(f"ingest: no proxy for {os.path.basename(clip['src'])}: {e}")
            return clip
        if normalize_mode == "lazy":
            proxy_src = os.path.realpath(proxy_src)
        proxy_out = proxy_path_for(proxy_src)
        try:
            if not is_proxy_fresh(proxy_out, proxy_src):
                # `info` must describe the file the proxy reads (its
                # color_transfer builds the grade): re-probe when that is not
                # the staged file.
                proxy_info = info
                if os.path.realpath(proxy_src) != os.path.realpath(staged_src):
                    proxy_info = probe_video(proxy_src) or info
                make_proxy(proxy_src, proxy_out, tonemap=proxy_tonemap, info=proxy_info)
            clip["proxySrc"] = proxy_out
        except (Exception, SystemExit):
            pass  # proxies are an enhancement, never a blocker (mirrors init)

    return clip
