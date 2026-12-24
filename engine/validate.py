#!/usr/bin/env python3
"""Validate step, project, and workflow JSON files against the montaj spec."""
import argparse, json, math, os, re, sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "lib"))
from common import fail

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from lib.types.carousel import CAROUSEL_ASPECTS, CAROUSEL_RESOLUTIONS
from lib.project_tracks import track_items
from lib.overlay_validation import VISUAL_TYPES, item_problems
from lib.css_color import is_css_color

# Re-export existing step validation so tests can import from validate
from validate_step import validate as validate_step  # noqa: F401
from validate_step import resolve_step_path  # noqa: F401

VALID_USES_PREFIXES = {"montaj/", "user/", "./steps/"}
STEP_NOTE_MAX = 320  # an optional one-line `note` on a workflow step (was 160: a note says why, not only what; Sam, 2026-10-26)

# `foreach` accepts any dotted identifier path — `"clips"`, `"storyboard.scenes"`,
# `"storyboard.imageRefs"`, etc. No whitelist and no predicate grammar; the agent
# decides what it means to iterate. The regex only rejects genuinely malformed
# values (empty strings, whitespace, leading dots, non-identifier characters).
FOREACH_PATH_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)*$")

# PRIMARY_CLIP_REQUIRED and VISUAL_ITEM_REQUIRED are currently the same set but kept
# separate — primary clips and overlay items are expected to diverge in future parts.
PRIMARY_CLIP_REQUIRED = {"id", "type", "src", "start", "end"}
# tracks[0] item types: the renderer and editor composite footage, stills and overlays
# on the first track (an all-3D or all-graphics timeline has nothing else there).
PRIMARY_CLIP_TYPES = ("video", "image", "overlay")
VISUAL_ITEM_REQUIRED = {"id", "type", "src", "start", "end"}


_BASE_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$|^#[0-9a-fA-F]{8}$")
_CAROUSEL_FORBIDDEN = ("tracks", "sources", "audio", "storyboard")


def _orientation(w, h):
    return "landscape" if w > h else "portrait" if w < h else "square"


def _int_dim(val):
    """A recorded pixel dimension as an int, or None if it isn't one.

    `1080.0` counts (JSON round-trips whole numbers as floats); `True` does not,
    bool being a subclass of int. Anything else has no dimension to compare.
    """
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    return int(val) if float(val).is_integer() else None


def _probe_display_dims(src, project_dir, cache):
    """Rotation-corrected (display_width, display_height) for `src`, or None.

    None means "don't judge this item" — an unresolvable relative path, a file
    that isn't there, an ffprobe failure, a source with no usable dims. See the
    `sourceCrop`/`sourceWidth` check in `_validate_clip_extensions` for why an
    unprobeable source is skipped rather than failed.

    `cache` is per-validation-run, keyed by resolved path: a 69-clip b-roll
    project draws from a handful of sources, so this is a handful of ffprobe
    calls rather than one per clip. It is deliberately NOT module-level — a
    long-lived process would then serve dims from before a file was replaced.
    """
    if not isinstance(src, str) or not src:
        return None
    if not os.path.isabs(src):
        # Relative `src` is relative to the project.json, never the process CWD.
        # With no project dir to resolve against, there is nothing to probe.
        if not project_dir:
            return None
        src = os.path.normpath(os.path.join(project_dir, src))
    if src in cache:
        return cache[src]

    dims = None
    if os.path.isfile(src):
        # Lazy import: `lib/normalize.py` drags in lib.types.colorspace and
        # lib.look, and the overwhelmingly common project carries no sourceCrop
        # at all. Importing at module scope would charge every validate for a
        # check that almost never runs.
        import subprocess
        from normalize import probe_video
        try:
            info = probe_video(src) or {}
        except (OSError, subprocess.SubprocessError):
            info = {}
        dw, dh, rot = info.get("display_width"), info.get("display_height"), info.get("rotation")
        if dw and dh:
            dims = (int(dw), int(dh), int(rot or 0))
    cache[src] = dims
    return dims


def _validate_video_crop_keyframes(ti, item, tracks):
    """PV55 phase 2: a video's keyed crop is exported with ONE pixel aspect, so
    it needs its source size, cropW and cropH keyed as a pair (same times, same
    easing, so linear interpolation of w and h keeps w/h between keys), and the
    pixel aspect w*sourceWidth/(h*sourceHeight) within 1% at every key time.
    `tracks` maps each keyed crop prop to its non-empty track."""
    who = f"tracks[{ti}] item '{item.get('id','?')}'"
    sw, sh = _int_dim(item.get("sourceWidth")), _int_dim(item.get("sourceHeight"))
    if sw is None or sh is None or sw <= 0 or sh <= 0:
        fail("invalid_field", f"{who}: crop keyframes on a video need sourceWidth and sourceHeight")
    if "cropW" not in tracks and "cropH" not in tracks:
        return
    if "cropW" not in tracks or "cropH" not in tracks:
        keyed = "cropW" if "cropW" in tracks else "cropH"
        fail("invalid_field", f"{who}: only one of cropW/cropH is keyed ({keyed}); key both, at the same times")

    def pts(tr):
        # Order is enforced (strictly increasing) by the caller's crop loop.
        return [(float(p["t"]), p["value"], p.get("easing") or "linear") for p in tr["points"]
                if isinstance(p.get("t"), (int, float)) and not isinstance(p.get("t"), bool)]

    w_pts, h_pts = pts(tracks["cropW"]), pts(tracks["cropH"])
    w_times, h_times = [p[0] for p in w_pts], [p[0] for p in h_pts]
    if w_times != h_times:
        for t in w_times:
            if t not in h_times:
                fail("invalid_field", f"{who}: cropW and cropH are not keyed at the same times: t={t:.1f} is on cropW but not on cropH")
        for t in h_times:
            if t not in w_times:
                fail("invalid_field", f"{who}: cropW and cropH are not keyed at the same times: t={t:.1f} is on cropH but not on cropW")
    for (t, _, we), (_, _, he) in zip(w_pts, h_pts):
        if we != he:
            fail("invalid_field", f"{who}: cropW and cropH have different easing at t={t:.1f} (cropW {we}, cropH {he}); use the same easing on both")
    aspects = [(t, wv * sw / (hv * sh)) for (t, wv, _), (_, hv, _) in zip(w_pts, h_pts)]
    t0, a0 = aspects[0]
    for t, a in aspects[1:]:
        if abs(a - a0) / a0 > 0.01:
            fail("invalid_field", f"{who}: crop aspect at t={t:.1f} ({a:.4f}) differs from t={t0:.1f} ({a0:.4f}) "
                 "by more than 1%; key cropW and cropH with one aspect")


def _validate_crop_key_bounds(ti, item, tracks, sc):
    """At every crop key time the window must stay inside the frame: past the edge
    the export clamps (shifts) it while the preview shows it as requested. A prop
    is known at a time when it is keyed exactly there, or not keyed at all (then the
    static sourceCrop, else the full frame). An edge (x+w, y+h) is checked only when
    BOTH its props are known; if either is keyed but not at that time its value is
    interpolated, which is not computed here, so the edge is skipped. That can miss
    an overshoot between mismatched key times but never rejects a valid project.
    1e-3 slack, not 1e-6: agent-written crops are rounded to 4 decimals."""
    who = f"tracks[{ti}] item '{item.get('id','?')}'"
    static = {"cropX": 0.0, "cropY": 0.0, "cropW": 1.0, "cropH": 1.0}
    if sc:
        for prop, k in (("cropX", "x"), ("cropY", "y"), ("cropW", "w"), ("cropH", "h")):
            if isinstance(sc.get(k), (int, float)) and not isinstance(sc.get(k), bool):
                static[prop] = float(sc[k])
    at = {prop: {float(p["t"]): float(p["value"]) for p in tr["points"]} for prop, tr in tracks.items()}
    for t in sorted({t for m in at.values() for t in m}):
        def known(prop):
            if prop not in at:
                return static[prop]
            return at[prop].get(t)  # keyed elsewhere only: interpolated, unknown here

        x, w, y, h = known("cropX"), known("cropW"), known("cropY"), known("cropH")
        if x is not None and w is not None and x + w > 1 + 1e-3:
            fail("invalid_field", f"{who}: crop window passes the right edge at t={t:.1f} (cropX + cropW = {x + w:.4f} > 1)")
        if y is not None and h is not None and y + h > 1 + 1e-3:
            fail("invalid_field", f"{who}: crop window passes the bottom edge at t={t:.1f} (cropY + cropH = {y + h:.4f} > 1)")


def _validate_clip_extensions(data, project_dir=None):
    """Optional clips-workflow fields plus per-item speed/rotation checks.

    Validates derivedFrom and cleanCut (top-level) and sourceCrop on video items.

    `project_dir` is the directory holding the project.json, used to resolve a
    relative item `src` for the source-dimension check below. Omit it to skip
    that check for relative paths.

    Also range-checks the optional per-clip `speed` (montaj/speed): a number in
    [0.25, 4] when present; absent means the default 1.0.

    Also validates the optional per-item `rotation` (degrees, clockwise, set by
    the editor's rotate handle): must be a finite number when present.
    `json.load` accepts `NaN`/`Infinity` as valid floats, so an isinstance
    check alone would let either through to poison the geometry math
    downstream — `math.isfinite()` catches what isinstance can't. Range is
    intentionally unchecked here: a helper elsewhere normalizes any finite
    value into [0,360).

    Also checks keyframed crop props (cropX/cropY/cropW/cropH): image and video
    items only, values in range, plus the video pairing and one-aspect rules
    (PV55, `_validate_video_crop_keyframes`).

    Also checks an image or video item's `mask`, `blendMode`, `opacity`,
    `blur` and keyframe props (§616) through `lib.overlay_validation.item_problems`."""
    df = data.get("derivedFrom")
    if df is not None and not isinstance(df, str):
        fail("invalid_field", "derivedFrom must be a string")
    cc = data.get("cleanCut")
    if cc is not None and not isinstance(cc, dict):
        fail("invalid_field", "cleanCut must be an object (the record cut writes)")
    probe_cache = {}
    # The remediation command below is an instruction the agent will follow, so
    # it must name THIS project's canvas, not a hardcoded 9:16.
    _res = (data.get("settings") or {}).get("resolution")
    if (isinstance(_res, list) and len(_res) == 2
            and all(isinstance(n, (int, float)) and not isinstance(n, bool) and n > 0 for n in _res)):
        _g = math.gcd(int(_res[0]), int(_res[1])) or 1
        _target = f"{int(_res[0]) // _g}:{int(_res[1]) // _g}"
    else:
        _target = "9:16"
    for ti, items in enumerate(track_items(data)):
        for item in items:
            speed = item.get("speed")
            if speed is not None:
                # bool is a subclass of int — reject it so `True`/`False` isn't read as 1/0.
                if isinstance(speed, bool) or not isinstance(speed, (int, float)) or not (0.25 <= float(speed) <= 4.0):
                    fail("invalid_field", f"tracks[{ti}] item '{item.get('id','?')}': speed must be a number in [0.25, 4]")

            rotation = item.get("rotation")
            if rotation is not None:
                # bool is a subclass of int — reject it, as the speed check above does.
                if isinstance(rotation, bool) or not isinstance(rotation, (int, float)) or not math.isfinite(rotation):
                    fail("invalid_field", f"tracks[{ti}] item '{item.get('id','?')}': rotation must be a finite number")

            # §616: mask, blend mode, clip opacity and their keyframe tracks, and
            # the blur (the same check save_project runs; the first problem is
            # the failure).
            if item.get("type") in VISUAL_TYPES:
                problems = item_problems(item, strict=False)
                if problems:
                    field, problem = problems[0]
                    fail("invalid_field", f"tracks[{ti}] item '{item.get('id','?')}': {field} {problem}")

            # PV55: keyframed source crop, on images and videos (an overlay has no
            # source). x/y in [0, 1]; w/h in (0, 1] because the renderer divides
            # by them. A video adds the rules in `_validate_video_crop_keyframes`.
            crop_tracks = {}
            for tr in item.get("keyframes") or []:
                prop = tr.get("prop") if isinstance(tr, dict) else None
                if prop not in ("cropX", "cropY", "cropW", "cropH"):
                    continue
                if item.get("type") not in ("image", "video"):
                    fail("invalid_field", f"tracks[{ti}] item '{item.get('id','?')}': {prop} keyframes are for image or video items only")
                for p in tr.get("points") or []:
                    pt = p.get("t") if isinstance(p, dict) else None
                    if isinstance(pt, bool) or not isinstance(pt, (int, float)) or not math.isfinite(pt):
                        fail("invalid_field", f"tracks[{ti}] item '{item.get('id','?')}': {prop} keyframe points need a numeric t")
                    val = p.get("value") if isinstance(p, dict) else None
                    ok = (isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val)
                          and val <= 1.0 and (val > 0.0 if prop in ("cropW", "cropH") else val >= 0.0))
                    if not ok:
                        fail("invalid_field", f"tracks[{ti}] item '{item.get('id','?')}': {prop} keyframe values must be numbers in "
                             + ("(0,1]" if prop in ("cropW", "cropH") else "[0,1]"))
                # The sampler uses the FIRST track of a prop and walks its points in
                # array order, so both must be unambiguous.
                times = [p["t"] for p in tr.get("points") or []]
                if any(b <= a for a, b in zip(times, times[1:])):
                    fail("invalid_field", f"tracks[{ti}] item '{item.get('id','?')}': {prop} keyframe times must be strictly increasing")
                if tr.get("points"):
                    if prop in crop_tracks:
                        fail("invalid_field", f"tracks[{ti}] item '{item.get('id','?')}': more than one {prop} track")
                    crop_tracks[prop] = tr
            if crop_tracks and item.get("type") == "video":
                _validate_video_crop_keyframes(ti, item, crop_tracks)

            sc = item.get("sourceCrop")
            if crop_tracks:
                _validate_crop_key_bounds(ti, item, crop_tracks, sc if isinstance(sc, dict) else None)
            if sc is None and not crop_tracks:
                continue
            if sc is not None:
                if not isinstance(sc, dict):
                    fail("invalid_field", f"tracks[{ti}] item '{item.get('id','?')}': sourceCrop must be an object")
                for k in ("x", "y", "w", "h"):
                    val = sc.get(k)
                    if not isinstance(val, (int, float)) or not (0.0 <= float(val) <= 1.0):
                        fail("invalid_field", f"tracks[{ti}] item '{item.get('id','?')}': sourceCrop.{k} must be a number in [0,1]")

            # Boundary invariant: the crop's frame of reference must be the frame
            # of reference the renderer will use. `sourceCrop` is a fraction of
            # `sourceWidth`/`sourceHeight`, and the renderer applies it to the
            # source AS DISPLAYED. So a reframe computed from CODED dimensions
            # crops the wrong axis: an iPhone portrait clip codes 1920x1080 with a
            # -90 rotation flag but displays 1080x1920, and a "crop this landscape
            # down to 9:16" computed off the coded 1.78 aspect becomes a ~228px
            # sliver of an already-upright frame, stretched to fill the canvas.
            # Nothing downstream notices — the crop is in [0,1], the render
            # succeeds, and the defect is only visible in the output.
            #
            # This lives here rather than in render because the agent gets it as
            # early, actionable feedback instead of a wasted export. The reframe
            # step computes these dims correctly; this catches whatever routes
            # around it — a hand-written crop, a project that arrives by PUT.
            #
            # Only items that carry a `sourceCrop` are probed (a project without
            # one pays nothing, not even the import), and only "video" items —
            # a still's recorded dims can legitimately differ from its coded ones
            # (EXIF orientation, which no displaymatrix reports).
            rw, rh = _int_dim(item.get("sourceWidth")), _int_dim(item.get("sourceHeight"))
            if item.get("type") != "video" or rw is None or rh is None:
                # Missing dims mean there is nothing to compare against. That
                # combination no-ops the crop at render time — a separate,
                # documented behaviour, not this check's business.
                continue
            dims = _probe_display_dims(item.get("src"), project_dir, probe_cache)
            if dims is None:
                # An unprobeable source is skipped, never failed: validate has
                # never been a file-existence checker, and projects are routinely
                # validated away from their media.
                continue
            dw, dh, rot = dims
            if (rw, rh) != (dw, dh):
                rot_clause = f" after its {rot} rotation" if rot else ""
                if _orientation(rw, rh) != _orientation(dw, dh):
                    diagnosis = f"the reframe was computed as if the source were {_orientation(rw, rh)}"
                else:
                    diagnosis = "the recorded dimensions are not this source's"
                fail(
                    "source_dims_mismatch",
                    f"tracks[{ti}] item '{item.get('id','?')}': source displays {dw}x{dh}{rot_clause}; "
                    f"recorded sourceWidth/sourceHeight are {rw}x{rh} — {diagnosis}. "
                    f"Recompute it with the reframe step "
                    f"(`montaj step reframe --input {item.get('src')} --target {_target}`), "
                    f"which reads rotation-corrected display dimensions."
                )


def _validate_audio_tracks(data):
    """`audio.tracks` shape check.

    **Deliberately does NOT require `end`.** A track with no `end` is legal and
    renders correctly: it plays to the end of its source slice (`outPoint`, else
    the file's end), in the export and in the editor preview alike, since both
    read timeline-core's `audioSourceWindow`. A music bed with neither `end` nor
    `outPoint` plays its natural length. Requiring `end` here would outlaw a
    valid project in order to paper over an editor defect; the editor is fixed
    instead — see `resolveAudioWindow` / `groupAudioLanes` in
    `montaj_assets/editor/src/video/timeline/timeline-model.ts` and
    `audioWindow` in `montaj_assets/timeline-core/src/audio.js`.

    What IS checked is the shape. A track with no `src` renders nothing at all.
    A non-numeric `start`/`end`/`volume` reaches ffmpeg as a malformed filter
    argument. And `end <= start` is a zero- or negative-width lane, which is
    the exact defect this validator exists to catch: it is never a legitimate
    edit, and it is invisible in the editor and correct in the export, so
    nothing else will tell you about it.
    """
    audio = data.get("audio")
    if audio is None:
        return
    if not isinstance(audio, dict):
        fail("invalid_field", "'audio' must be an object")

    tracks = audio.get("tracks")
    if tracks is None:
        return
    if not isinstance(tracks, list):
        fail("invalid_field", "'audio.tracks' must be an array")

    seen_ids = set()
    for i, track in enumerate(tracks):
        if not isinstance(track, dict):
            fail("invalid_field", f"audio.tracks[{i}] must be an object")

        src = track.get("src")
        if not isinstance(src, str) or not src:
            fail("missing_field", f"audio.tracks[{i}]: 'src' must be a non-empty string")

        track_id = track.get("id")
        if track_id is not None:
            if not isinstance(track_id, str) or not track_id:
                fail("invalid_field", f"audio.tracks[{i}]: 'id' must be a non-empty string")
            if track_id in seen_ids:
                fail("duplicate_audio_track_id",
                     f"Duplicate audio track id '{track_id}' at audio.tracks[{i}]")
            seen_ids.add(track_id)

        # bool is a subclass of int — reject it so True/False isn't read as 1/0.
        for key in ("start", "end", "volume", "inPoint", "outPoint", "fadeIn", "fadeOut"):
            val = track.get(key)
            if val is None:
                continue
            if isinstance(val, bool) or not isinstance(val, (int, float)):
                fail("invalid_field", f"audio.tracks[{i}]: '{key}' must be a number")
            # Negatives are the other half of "malformed filter argument": a
            # negative `start` reaches ffmpeg as `adelay=-2000` (mix-audio.js:66)
            # and a negative `inPoint` as `-ss -3`, neither of which ffmpeg
            # accepts. Nothing in this repo emits one.
            if val < 0:
                fail("invalid_field", f"audio.tracks[{i}]: '{key}' must be >= 0")

        lane = track.get("lane")
        if lane is not None and (isinstance(lane, bool) or not isinstance(lane, int)):
            fail("invalid_field", f"audio.tracks[{i}]: 'lane' must be an integer")

        muted = track.get("muted")
        if muted is not None and not isinstance(muted, bool):
            fail("invalid_field", f"audio.tracks[{i}]: 'muted' must be a boolean")

        # Compare against the RENDERED default, not just an explicit `start`.
        # `mix-audio.js` delays by `track.start ?? 0`, so `{"src": ..., "end": 0}`
        # with no `start` is the same zero-width lane as `start: 0, end: 0` — the
        # omitted-`start` spelling of the exact defect this check exists to catch.
        start, end = track.get("start"), track.get("end")
        base = start if isinstance(start, (int, float)) else 0
        if isinstance(end, (int, float)) and end <= base:
            fail("invalid_field",
                 f"audio.tracks[{i}]: 'end' ({end}) must be greater than 'start' ({base}); "
                 f"omit 'end' to play the source's natural length")


def _validate_captions_shape(data):
    """The editor reads captions as an object whose segments are a list of objects. No captions, null, anything
    empty and missing or null segments all mean "no captions"; any other shape is refused before it is saved."""
    caps = data.get("captions")
    if not caps:
        return
    if not isinstance(caps, dict):
        fail("invalid_field", "captions must be an object with a segments list (or left out)")
    segs = caps.get("segments")
    if segs is None:
        return
    if not isinstance(segs, list):
        fail("invalid_field", "captions.segments must be a list")
    for i, seg in enumerate(segs):
        if not isinstance(seg, dict):
            fail("invalid_field", f"captions.segments[{i}] must be an object")


def _validate_caption_word_colors(data):
    """§558: a caption word's own `color` (words[].color, read by the per-word caption styles) is optional (absent, null or
    ""), and when present a CSS colour (lib/css_color.py). Nothing else of the captions is checked
    here: no caption rule existed before, and validate runs on saves."""
    caps = data.get("captions")
    if not isinstance(caps, dict) or not isinstance(caps.get("segments"), list):
        return
    for si, seg in enumerate(caps["segments"]):
        if not isinstance(seg, dict) or not isinstance(seg.get("words"), list):
            continue
        for wi, w in enumerate(seg["words"]):
            if isinstance(w, dict) and w.get("color") not in (None, "") and not is_css_color(w["color"], cascade=True):
                fail("invalid_field", f"captions.segments[{si}].words[{wi}].color must be a CSS colour (a hex, a name, rgb(), hsl(), var(--x) or inherit), got {w['color']!r}")


def validate_project(path):
    if not os.path.isfile(path):
        fail("file_not_found", f"File not found: {path}")

    try:
        with open(path) as f:
            data = json.load(f)
    except json.JSONDecodeError as e:
        fail("invalid_json", f"Invalid JSON in {path}: {e}")

    project_type = data.get("projectType")

    if project_type == "carousel":
        for field in ("version", "id", "status", "workflow", "editingPrompt", "settings", "carousel", "slides"):
            if field not in data:
                fail("missing_field", f"Missing required field: {field}")

        for key in _CAROUSEL_FORBIDDEN:
            if key in data:
                fail("invalid_carousel_field", f"carousel projects must not have '{key}' field")

        carousel = data["carousel"]
        if not isinstance(carousel, dict) or carousel.get("aspect") not in CAROUSEL_ASPECTS:
            fail("invalid_carousel", f"carousel.aspect must be one of {list(CAROUSEL_ASPECTS)}")

        slides = data["slides"]
        if not isinstance(slides, list):
            fail("invalid_slides", "slides must be an array")

        aspect = carousel["aspect"]
        expected_res = list(CAROUSEL_RESOLUTIONS[aspect])
        actual_res = list(data["settings"].get("resolution", []))
        if actual_res != expected_res:
            fail("invalid_resolution", f"settings.resolution {actual_res} does not match expected {expected_res} for aspect '{aspect}'")

        slide_ids = set()
        for si, slide in enumerate(slides):
            slide_id = slide.get("id")
            if not isinstance(slide_id, str):
                fail("missing_field", f"slides[{si}].id must be a string")
            if slide_id in slide_ids:
                fail("duplicate_slide_id", f"Duplicate slide id '{slide_id}' at slides[{si}]")
            slide_ids.add(slide_id)

            base_color = slide.get("base_color")
            if not isinstance(base_color, str) or not _BASE_COLOR_RE.match(base_color):
                fail("invalid_field", f"slides[{si}].base_color must be a 6- or 8-digit hex color")

            elements = slide.get("elements")
            if not isinstance(elements, list):
                fail("missing_field", f"slides[{si}].elements must be an array")

            el_ids = set()
            # §587: a group's members sit side by side in `elements` (the
            # editor moves a group through the stack as one block). A group
            # belongs to its slide: the same id on another slide is another group.
            group_last = {}
            for ei, el in enumerate(elements):
                el_id = el.get("id")
                if not isinstance(el_id, str):
                    fail("missing_field", f"slides[{si}].elements[{ei}].id must be a string")
                if el_id in el_ids:
                    fail("duplicate_element_id", f"Duplicate element id '{el_id}' in slides[{si}]")
                el_ids.add(el_id)

                el_type = el.get("type")
                if el_type not in ("image", "overlay"):
                    fail("invalid_field", f"slides[{si}].elements[{ei}].type must be 'image' or 'overlay'")

                for coord in ("x", "y", "w", "h", "rotation"):
                    val = el.get(coord)
                    if not isinstance(val, (int, float)):
                        fail("missing_field", f"slides[{si}].elements[{ei}].{coord} must be a number")
                if el["w"] <= 0:
                    fail("invalid_field", f"slides[{si}].elements[{ei}].w must be > 0")
                if el["h"] <= 0:
                    fail("invalid_field", f"slides[{si}].elements[{ei}].h must be > 0")
                # §587: the editor's groups; null is no group.
                group = el.get("group")
                if group is not None and (not isinstance(group, str) or not group):
                    fail("invalid_field", f"slides[{si}].elements[{ei}].group must be a non-empty string")
                if group is not None:
                    prev = group_last.get(group)
                    if prev is not None and prev != ei - 1:
                        fail("invalid_field", f"slides[{si}]: group '{group}' members at elements[{prev}] and elements[{ei}] must be adjacent; move them next to each other in elements")
                    group_last[group] = ei

                if el_type == "image":
                    src = el.get("src")
                    if not isinstance(src, str) or not src:
                        fail("missing_field", f"slides[{si}].elements[{ei}].src must be a non-empty string")
                    crop = el.get("crop")
                    if crop is not None:
                        if not isinstance(crop, dict):
                            fail("invalid_field", f"slides[{si}].elements[{ei}].crop must be an object")
                        for k in ("x", "y", "w", "h"):
                            v = crop.get(k)
                            if not isinstance(v, (int, float)):
                                fail("missing_field", f"slides[{si}].elements[{ei}].crop.{k} must be a number")
                            if v < 0 or v > 1:
                                fail("invalid_field", f"slides[{si}].elements[{ei}].crop.{k} must be in [0, 1]")
                        if crop["w"] <= 0 or crop["h"] <= 0:
                            fail("invalid_field", f"slides[{si}].elements[{ei}].crop w/h must be > 0")
                        if crop["x"] + crop["w"] > 1 + 1e-6 or crop["y"] + crop["h"] > 1 + 1e-6:
                            fail("invalid_field", f"slides[{si}].elements[{ei}].crop exceeds source bounds")
                elif el_type == "overlay":
                    overlay = el.get("overlay")
                    if not isinstance(overlay, dict):
                        fail("missing_field", f"slides[{si}].elements[{ei}].overlay must be an object")
                    if not isinstance(overlay.get("template"), str):
                        fail("missing_field", f"slides[{si}].elements[{ei}].overlay.template must be a string")
                    if not isinstance(overlay.get("props"), dict):
                        fail("missing_field", f"slides[{si}].elements[{ei}].overlay.props must be an object")
                    frame = el.get("frame")
                    if not isinstance(frame, (int, float)) or frame < 0:
                        fail("missing_field", f"slides[{si}].elements[{ei}].frame must be a number >= 0")
                    # §587 r3: the element's own font files.
                    font_files = el.get("fontFiles")
                    if font_files is not None and (not isinstance(font_files, list) or not all(
                        isinstance(f, dict)
                        and isinstance(f.get("family"), str) and f["family"].strip()
                        and isinstance(f.get("src"), str) and f["src"]
                        for f in font_files
                    )):
                        fail("invalid_field", f"slides[{si}].elements[{ei}].fontFiles must be a list of {{family, src}} non-empty strings")

    else:
        for field in ("version", "id", "status", "workflow", "editingPrompt", "settings", "tracks"):
            if field not in data:
                fail("missing_field", f"Missing required field: {field}")

        if project_type == "broll":
            vo = data.get("voiceover")
            if vo is None:
                fail("missing_field", "broll projects require a 'voiceover' object")
            if not isinstance(vo, dict):
                fail("invalid_field", "'voiceover' must be an object")
            if not isinstance(vo.get("src"), str) or not vo["src"]:
                fail("invalid_field", "'voiceover.src' must be a non-empty string")

        tracks = data["tracks"]
        if not isinstance(tracks, list):
            fail("invalid_tracks", "tracks must be an array")

        for i, track in enumerate(tracks):
            # Both shapes are legal: a bare array of items (legacy) or a track
            # object carrying an `items` array plus optional track settings.
            if isinstance(track, list):
                items = track
            elif isinstance(track, dict):
                items = track.get("items")
                if not isinstance(items, list):
                    fail("invalid_tracks", f"tracks[{i}] must be an array of items, or an object with an 'items' array")
                if "id" in track and not isinstance(track["id"], str):
                    fail("invalid_field", f"tracks[{i}]: 'id' must be a string")
                if "volume" in track and (isinstance(track["volume"], bool) or not isinstance(track["volume"], (int, float))):
                    fail("invalid_field", f"tracks[{i}]: 'volume' must be a number")
                for key in ("muted", "enabled"):
                    if key in track and not isinstance(track[key], bool):
                        fail("invalid_field", f"tracks[{i}]: '{key}' must be a boolean")
            else:
                fail("invalid_tracks", f"tracks[{i}] must be an array of items, or an object with an 'items' array")

            if i == 0:
                # Primary track: items must be type "video" or "image" with
                # start/end. Images are accepted because the renderer composites
                # them on tracks[0] and the editor previews them there; the checks
                # below are the ones that hold for both (required fields and
                # start/end order). Nothing in this block is video-only — the
                # inPoint/outPoint window is not checked here, and the per-item
                # speed/rotation/sourceCrop checks in `_validate_clip_extensions`
                # already run on every track's items, images included.
                # CONTAINMENT is intentionally NOT checked here — primary clips can
                # overlap on the timeline; compose.js handles rendering order via
                # itsoffset. THREE-OR-MORE-LIVE *is* checked below, shared with
                # overlay tracks: `activation.js`'s `crossfadesAt` models an overlap
                # as a PAIR (`out.set(pair.from, ...)` / `out.set(pair.to, ...)`), and
                # a three-way overlap on track 0 breaks that pair model exactly the
                # way it does on an overlay track — see the shared check below.
                for item in items:
                    for field in PRIMARY_CLIP_REQUIRED:
                        if field not in item:
                            fail("missing_field", f"tracks[0] item missing required field '{field}': {item.get('id', '?')}")
                    if item.get("type") not in PRIMARY_CLIP_TYPES:
                        fail("invalid_primary_clip", f"tracks[0] item '{item.get('id', '?')}' must have type 'video', 'image' or 'overlay', got '{item.get('type')}'")
                    s, e = item.get("start"), item.get("end")
                    if isinstance(s, (int, float)) and isinstance(e, (int, float)):
                        # Permit start == end == 0.0: init.py writes these as placeholders;
                        # the agent fills real values after probing the source file.
                        if not (s == 0.0 and e == 0.0) and e < s:
                            fail("invalid_field", f"tracks[0] item '{item.get('id', '?')}': end ({e}) < start ({s})")
                sorted_items = sorted(items, key=lambda x: (x.get("start", 0), x.get("end", 0)))
            else:
                # Overlay tracks: standard visual item validation + bounded-overlap check.
                #
                # Overlap is no longer forbidden outright. A partial overlap between two
                # neighbours is how a crossfade is expressed (see docs/schemas/project.md,
                # "Transitions"), and rejecting it made the validator stricter than the
                # editor, whose drag rule (`resolveTargetTrackIdx`, overlapMin = 30% of the
                # dragged item's duration) has always permitted a small overlap. Two cases
                # remain errors because neither can be a transition:
                #
                #   1. CONTAINMENT — one item's span swallows the other's. There is no
                #      "from" and "to" to blend between; the inner item is simply buried.
                #      Identical spans are mutual containment and are caught here too.
                #      Overlay-tracks-only: track 0 stays exempt, see the `i == 0`
                #      branch above.
                #   2. THREE OR MORE LIVE AT ONE INSTANT — a transition is a pair. Three
                #      overlapping items is the authoring mistake this check was written
                #      to catch, and it survives. Shared with track 0 below.
                #
                # The error code stays `visual_track_overlap` so existing consumers of it
                # keep working.
                sorted_items = sorted(items, key=lambda x: (x.get("start", 0), x.get("end", 0)))
                for item in sorted_items:
                    for field in VISUAL_ITEM_REQUIRED:
                        if field not in item:
                            fail("missing_field", f"tracks[{i}] item missing required field '{field}': {item.get('id', '?')}")
                    if "opaque" in item and not isinstance(item["opaque"], bool):
                        fail("invalid_field", f"Visual item '{item['id']}': 'opaque' must be boolean")

                for a_idx, a in enumerate(sorted_items):
                    for b in sorted_items[a_idx + 1:]:
                        if b["start"] >= a["end"]:
                            break  # sorted by start: nothing further can overlap `a`
                        # Containment is tested BOTH ways round, because `a` is not
                        # reliably the outer item. Two items sharing a start sort by
                        # `end` ascending, which puts the SHORTER — the contained —
                        # one first: an `a`-contains-`b` test alone reads (0,3) then
                        # (0,9), finds 3 >= 9 false, and lets a buried overlay pass.
                        # The 3-live check below does not cover it either (only two
                        # items are live). Identical spans satisfy both directions.
                        if a["start"] <= b["start"] and a["end"] >= b["end"]:
                            outer, inner = a, b
                        elif b["start"] <= a["start"] and b["end"] >= a["end"]:
                            outer, inner = b, a
                        else:
                            continue
                        fail(
                            "visual_track_overlap",
                            f"Overlap in tracks[{i}]: item '{inner['id']}' ({inner['start']}-{inner['end']}) is "
                            f"fully contained by '{outer['id']}' ({outer['start']}-{outer['end']}). A partial "
                            f"overlap is a transition; containment is not."
                        )

            # Three-or-more live at one instant. Applies to EVERY track, track 0
            # included: containment is exempt there (primary clips can overlap by
            # design), but a three-way overlap still breaks the pair model
            # `activation.js`'s `crossfadesAt` and `transitions.js`'s
            # `transitionPairs` are built on — a THIRD clip live at the same
            # instant has nowhere to go in a `from`/`to` pair, and (pre-fix)
            # silently lost its blend on whichever pair got overwritten last.
            # Every start is a candidate instant: the live count can only rise at
            # a start, so checking starts is exhaustive.
            for probe in sorted_items:
                t = probe["start"]
                live = [x for x in sorted_items if x["start"] <= t < x["end"]]
                if len(live) > 2:
                    names = ", ".join(f"'{x['id']}'" for x in live)
                    fail(
                        "visual_track_overlap",
                        f"Overlap in tracks[{i}]: {len(live)} items are live at t={t} ({names}). "
                        f"A transition is a pair; put the extra item on its own track."
                    )

        _validate_clip_extensions(data, os.path.dirname(os.path.abspath(path)))
        _validate_audio_tracks(data)
        _validate_captions_shape(data)
        _validate_caption_word_colors(data)

    return {"valid": True}


def validate_workflow(path):
    if not os.path.isfile(path):
        fail("file_not_found", f"File not found: {path}")

    try:
        with open(path) as f:
            data = json.load(f)
    except json.JSONDecodeError as e:
        fail("invalid_json", f"Invalid JSON in {path}: {e}")

    stem = os.path.splitext(os.path.basename(path))[0]

    for field in ("name", "description", "steps"):
        if field not in data:
            fail("missing_field", f"Missing required field: {field}")

    if data["name"] != stem:
        fail("name_mismatch", f"name '{data['name']}' does not match filename '{stem}'")

    if "requires_clips" in data and not isinstance(data["requires_clips"], bool):
        fail("invalid_field", "'requires_clips' must be boolean")

    steps = data["steps"]
    if not isinstance(steps, list):
        fail("invalid_field", "'steps' must be an array")

    step_ids = set()
    for step in steps:
        if "id" not in step:
            fail("missing_field", "Step entry missing required field 'id'")
        if "uses" not in step:
            fail("missing_field", f"Step '{step['id']}' missing required field 'uses'")
        if not any(step["uses"].startswith(p) for p in VALID_USES_PREFIXES):
            fail("invalid_uses", f"Step '{step['id']}' uses '{step['uses']}' — prefix must be montaj/, user/, or ./steps/")
        if "foreach" in step:
            value = step["foreach"]
            if not isinstance(value, str) or not FOREACH_PATH_RE.match(value):
                fail(
                    "invalid_foreach",
                    f"Step '{step['id']}': foreach must be a dotted identifier path "
                    f"(e.g. 'clips', 'storyboard.scenes'); got {value!r}",
                )
        if "input" in step:
            value = step["input"]
            if not isinstance(value, str) or not FOREACH_PATH_RE.match(value):
                fail(
                    "invalid_input",
                    f"Step '{step['id']}': input must be a dotted identifier path "
                    f"(e.g. 'clips', 'voiceover.src'); got {value!r}",
                )
        if "note" in step:
            note = step["note"]
            if not isinstance(note, str) or not note:
                fail("invalid_note", f"Step '{step['id']}': note must be a non-empty string; got {note!r}")
            if "\n" in note or "\r" in note:
                fail("invalid_note", f"Step '{step['id']}': note must be one line")
            if len(note) > STEP_NOTE_MAX:
                fail("invalid_note", f"Step '{step['id']}': note is {len(note)} characters; the limit is {STEP_NOTE_MAX}")
        step_ids.add(step["id"])

    # Validate needs references
    graph = {}
    for step in steps:
        needs = step.get("needs", [])
        for dep in needs:
            if dep not in step_ids:
                fail("unknown_step", f"Step '{step['id']}' needs '{dep}' which is not defined in this workflow")
        graph[step["id"]] = needs

    # DFS cycle detection
    WHITE, GRAY, BLACK = 0, 1, 2
    color = {sid: WHITE for sid in step_ids}

    def dfs(node, path):
        color[node] = GRAY
        for neighbor in graph.get(node, []):
            if color[neighbor] == GRAY:
                cycle = " → ".join(path + [neighbor])
                fail("circular_dependency", f"Cycle detected: {cycle}")
            if color[neighbor] == WHITE:
                dfs(neighbor, path + [neighbor])
        color[node] = BLACK

    for sid in step_ids:
        if color[sid] == WHITE:
            dfs(sid, [sid])

    return {"valid": True}


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="kind", required=True)

    sp = sub.add_parser("step")
    sp.add_argument("filename")

    pp = sub.add_parser("project")
    pp.add_argument("filename")

    wp = sub.add_parser("workflow")
    wp.add_argument("filename")

    args = parser.parse_args()

    if args.kind == "step":
        schema = validate_step(args.filename)
        print(json.dumps({"valid": True, "name": schema["name"]}))
    elif args.kind == "project":
        result = validate_project(args.filename)
        print(json.dumps(result))
    elif args.kind == "workflow":
        result = validate_workflow(args.filename)
        print(json.dumps(result))


if __name__ == "__main__":
    main()
