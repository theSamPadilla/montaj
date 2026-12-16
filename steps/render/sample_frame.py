#!/usr/bin/env python3
"""Render a fully composited frame from a project at a given timestamp to PNG.

Extracts the video frame, active image items, active overlay JSXs and the
captions (as the export draws them) at the requested timestamp, composites
them at project resolution, and writes a PNG.

With --scene, it renders one 3D alone instead, over the project's whole frame,
--at seconds into that 3D: a 3D no timeline item shows can be checked too.
"""
import os, re, sys, argparse, subprocess, json, tempfile, math, shutil

MONTAJ_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, MONTAJ_ROOT)
from cli.deps import render_runtime_dir
from lib.common import node_child_env, fail, require_file, run_stopping, run, ffmpeg_bin
from lib.look import curve_ids
from lib.sheet import look_sheet
from lib.types.colorspace import is_hdr, DEFAULT_COLOR_SPACE

# Resolve the render bundle at its runtime location, not the site-packages
# source copy. In prod `montaj install ui` runs `npm install` into the build
# cache (~/.cache/montaj/render); the site-packages copy has no node_modules,
# so pointing node at it crashes with "Cannot find package 'puppeteer'".
SAMPLE_FRAME_JS = os.path.join(render_runtime_dir(), "sample-frame.js")

# A 3D's id, the rule save_model and render/scene3d.js use.
SCENE_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,47}")

# Most times one call tiles into a sheet; more is contact_sheet's job.
# The one timeline look (orientation plan, 2026-10-26): any number of times up to MAX_TIMES, or --every, drawn on the
# shared 1280 px look layout (lib/sheet.look_sheet), SHEET_TIMES a sheet so every tile stays legible.
MAX_TIMES = 120
SHEET_TIMES = 24
MAX_SHEET_TIMES = SHEET_TIMES   # kept for callers that read it
SHEET_COLS = 4
SHEET_TILE_WIDTH = 360

# An interval preview (--to): at most this many seconds and frames, its frames at this short edge. serve ends a step
# at 900 s, so node is stopped at PREVIEW_NODE_CAP_S and ffmpeg at PREVIEW_FFMPEG_S: both end first, and Python
# (run_stopping stops node's whole process group) answers a JSON error, never serve's 504.
PREVIEW_MAX_SECONDS = 4
PREVIEW_MAX_FRAMES = 120
PREVIEW_NODE_CAP_S = 780
PREVIEW_NODE_PER_FRAME_S = 120
PREVIEW_FFMPEG_S = 60
PREVIEW_SHORT_EDGE = 360
# §899 D1 (Sam 12-16: previews draw at 24 fps): an interval preview draws every k-th timeline frame, k = preview_step(fps),
# so 48 to 120 fps draw about 24 a second, 60 fps 30, and 30 fps or less every frame. Every drawn frame is a real frame of
# the timeline, so record.json numbers them as the timeline does and two previews of one interval draw the same frames.
PREVIEW_RATE = 24000 / 1001   # 23.976 counts as 24: 48000/1001 fps draws every 2nd frame, as 48 does
# A frame is dark when at least this share of its pixels have max(R, G, B) at or under DARK_CODE (F4).
DARK_SHARE = 0.995
DARK_CODE = 3


# PL89c: several times are a sheet, whose tiles are a few hundred px wide: their frames composite at the design canvas
# (short edge 1080, where the overlays render and the type floors are measured), not a 4K project's own size.
SHEET_SHORT_EDGE = 1080


def look_at_args(look_at, distance, lens):
    """The node flags for look_at, a close-up on one bone of every 3D on screen (§673); [] without it."""
    if look_at is None:
        return []
    cmd = ["--look-at", json.dumps(look_at, separators=(",", ":"))]
    if distance is not None:
        cmd += ["--distance", str(distance)]
    if lens is not None:
        cmd += ["--lens", str(lens)]
    return cmd


def frame_is_dark(path):
    """True when at least DARK_SHARE of the PNG's pixels have max(R, G, B) <= DARK_CODE (Pillow only; numpy is not a
    montaj dependency). An unreadable file is not dark."""
    from PIL import Image, ImageChops
    try:
        with Image.open(path) as im:
            r, g, b = im.convert("RGB").split()
            hist = ImageChops.lighter(ImageChops.lighter(r, g), b).histogram()
    except (OSError, ValueError):
        return False
    total = sum(hist)
    return total > 0 and sum(hist[:DARK_CODE + 1]) / total >= DARK_SHARE


def _shader_error(stderr_tail):
    """The message of a shader_compile error line in node's stderr, else None."""
    for line in reversed(stderr_tail.splitlines()):
        try:
            got = json.loads(line)
        except ValueError:
            continue
        if isinstance(got, dict) and got.get("error") == "shader_compile":
            return str(got.get("message") or "shader compile failed")
    return None


def dark_times(paths, times):
    """The times, in order, whose frame (a path, or None for one that failed) is dark."""
    return [t for p, t in zip(paths, times) if p and frame_is_dark(p)]


def js_round(x):
    """Math.round: halves go up (Python's round() goes to even)."""
    return int(math.floor(x + 0.5))


def project_fps(project_path):
    """settings.fps of the project, 30 when it has none (as sample-frame.js reads it)."""
    try:
        with open(project_path) as f:
            fps = (json.load(f).get("settings") or {}).get("fps")
    except (OSError, ValueError, AttributeError):
        fail("invalid_project", f"Could not read project.json at {project_path}.")
    return fps if isinstance(fps, (int, float)) and not isinstance(fps, bool) and fps > 0 else 30


def preview_step(fps):
    """k: an interval preview draws every k-th frame of the timeline, floor(fps / 24) and at least 1 (PREVIEW_RATE)."""
    return max(1, int(math.floor(fps / PREVIEW_RATE + 1e-9)))


def preview_frames(at, to, fps):
    """(n0, n1, k): an interval preview draws frames n0, n0 + k, ... before n1, at the project's rate, k =
    preview_step(fps). The limits are counted in frames, never in float seconds: 4 s of the timeline, and
    PREVIEW_MAX_FRAMES drawn."""
    if not (math.isfinite(at) and math.isfinite(to)):
        fail("invalid_args", "--at and --to are numbers of seconds.")
    if at < 0:
        fail("invalid_at", f"--at must be 0 or more seconds (got {at:g}).")
    n0, n1 = js_round(at * fps), js_round(to * fps)
    if n1 <= n0:
        fail("invalid_args", f"--to {to:g} s holds no frame after --at {at:g} s at {fps:g} fps.")
    if n1 - n0 > js_round(PREVIEW_MAX_SECONDS * fps):
        fail("invalid_args", f"A preview is at most {PREVIEW_MAX_SECONDS} s: {n1 - n0} frames at {fps:g} fps "
                             f"is over {js_round(PREVIEW_MAX_SECONDS * fps)}.")
    k = preview_step(fps)
    drawn = len(range(n0, n1, k))
    if drawn > PREVIEW_MAX_FRAMES:
        fail("invalid_args", f"A preview is at most {PREVIEW_MAX_FRAMES} frames: --at to --to is {drawn} at {fps:g} fps.")
    return n0, n1, k


def next_preview_dir(samples_dir, label, at, to):
    """Claim a new <samples>/preview-<label>-<at>-<to>s-<k>/, k the first free number from 1: earlier previews are
    kept. os.mkdir is the claim, so two previews never share a folder."""
    prefix = f"preview-{label}-{at}-{to}s-"
    k = 1
    while True:
        d = os.path.join(samples_dir, f"{prefix}{k}")
        try:
            os.mkdir(d)
            return d
        except FileExistsError:
            k += 1


# The tags the export gives its SDR movies (nle/graphics.js BT709_PARAMS): Rec.709 primaries, transfer and matrix,
# limited range. The PNGs are sRGB-range SDR frames (an HDR project's are tonemapped), so the clip is converted with the
# 709 matrix to limited range and tagged so.
CLIP_SETPARAMS = "setparams=colorspace=bt709:color_trc=bt709:color_primaries=bt709:range=tv"
CLIP_COLOR_TAGS = ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv"]


def encode_clip(frames_dir, fps, clip):
    """frames_dir/f_%04d.png to an H.264 yuv420p CRF 18 clip at exactly fps (full precision, so 30000/1001 stays
    itself), through montaj's own ffmpeg. Any failure or overrun is a sample_failed step error."""
    cmd = [ffmpeg_bin(), "-y", "-v", "error", "-framerate", repr(fps), "-i", os.path.join(frames_dir, "f_%04d.png"),
           "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2:out_color_matrix=bt709:out_range=tv," + CLIP_SETPARAMS,
           "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", *CLIP_COLOR_TAGS,
           "-threads", "2", "-movflags", "+faststart", "-an", clip]
    try:
        r = run(cmd, timeout=PREVIEW_FFMPEG_S, check=False)
    except subprocess.TimeoutExpired:
        fail("sample_failed", f"preview clip encode exceeded {PREVIEW_FFMPEG_S}s")
    except OSError as e:
        fail("sample_failed", f"preview clip encode could not start: {e}")
    if r.returncode != 0:
        fail("sample_failed", f"preview clip encode failed: {(r.stderr or '').strip()[-300:]}")


def sample_frames(project, times, frames_dir, raw=False, scene=None, sdr_curve=None, prefer_proxy=False,
                  no_captions=False, timeout=None, errors=None, look=(), max_short_edge=None, fail_fast=False):
    """Render every time in ONE node process into frames_dir (f_0000.png...); return the paths in order. Several times
    (a sheet) composite at SHEET_SHORT_EDGE; one time keeps the project's size. The process gets `timeout` seconds,
    else 120 a time.

    A time that fails fails alone (§668): node answers it with a JSON line in place of its path. Given an `errors`
    list, its path is None and {"at", "error"} is appended to `errors`; without one, the call fails naming it."""
    timeout = timeout if timeout is not None else 120 * len(times)
    cmd = ["node", SAMPLE_FRAME_JS, "--mode", "frame", "--project", project]
    for t in times:
        cmd += ["--at", str(t)]
    # One time takes the single-frame form (--out), which node insists on.
    cmd += ["--out", os.path.join(frames_dir, "f_0000.png")] if len(times) == 1 else ["--frames-dir", frames_dir]
    if prefer_proxy:
        cmd.append("--prefer-proxy")
    if raw:
        cmd.append("--raw")
    if no_captions:
        cmd.append("--no-captions")
    if scene is not None:
        cmd += ["--scene", scene]
    if sdr_curve is not None:
        cmd += ["--sdr-curve", sdr_curve]
    cmd += list(look)
    if fail_fast:
        cmd += ["--fail-fast"]
    if max_short_edge is not None:
        cmd += ["--max-short-edge", str(max_short_edge)]
    elif len(times) > 1 and not raw:
        cmd += ["--max-short-edge", str(SHEET_SHORT_EDGE)]
    try:
        proc = run_stopping(cmd, timeout=timeout, env=node_child_env())
    except subprocess.TimeoutExpired:
        fail("sample_failed", f"sample_frame over {len(times)} times exceeded {timeout:g}s")
    err = proc.stderr.decode("utf-8", errors="replace").strip()[-400:]
    if proc.returncode != 0:
        shader = _shader_error(proc.stderr.decode("utf-8", errors="replace"))
        if shader:
            fail("shader_compile", shader)
        fail("sample_failed", f"sample_frame failed: {err}")
    paths = proc.stdout.decode("utf-8", errors="replace").splitlines()
    if len(paths) != len(times):
        fail("sample_failed", f"sample_frame expected {len(times)} frame paths, got {len(paths)}: {err}")
    for i, line in enumerate(paths):
        if not line.startswith("{"):
            continue
        code = None
        try:
            got = json.loads(line)
            reason = str(got.get("message") or "failed")
            code = got.get("error")
        except (ValueError, AttributeError):
            reason = line
        reason = re.sub(r"^at [^ ]+s: ", "", reason)
        if errors is None:
            # A one-time sample or a preview: no silent stills, a shader that does not compile fails the call.
            if code == "shader_compile":
                fail("shader_compile", reason)
            fail("sample_failed", f"sample_frame failed at {times[i]}s: {reason}")
        errors.append({"at": times[i], "error": reason})
        paths[i] = None
    missing = [p for p in paths if p is not None and not os.path.isfile(p)]
    if missing:
        fail("sample_failed", f"sample_frame reported frames that do not exist: {missing[0]}")
    return paths


def preview(args, at, sdr_forward):
    """--to: every k-th frame from `at` up to `args.to` (preview_step), each drawn at exactly n/fps in one node
    process, to a new preview folder with clip.mp4 (at fps / k) and record.json; one stdout JSON line. A folder that
    fails to complete is removed."""
    fps = project_fps(args.project)
    n0, n1, k = preview_frames(at, args.to, fps)
    ns = range(n0, n1, k)
    times = [n / fps for n in ns]
    label = "timeline" if args.scene is None else (args.scene or "3d")
    samples_dir = os.path.join(os.path.dirname(os.path.abspath(args.project)), "render", "samples")
    os.makedirs(samples_dir, exist_ok=True)
    folder = next_preview_dir(samples_dir, label, at, args.to)
    try:
        # errors=None: the first frame that fails fails the preview, naming its time (no grey tile in a clip), and
        # node stops drawing at it (--fail-fast).
        paths = sample_frames(args.project, times, folder, scene=args.scene, sdr_curve=sdr_forward,
                              prefer_proxy=args.prefer_proxy, no_captions=args.no_captions,
                              timeout=min(PREVIEW_NODE_PER_FRAME_S * len(times), PREVIEW_NODE_CAP_S),
                              max_short_edge=PREVIEW_SHORT_EDGE, fail_fast=True)
        from PIL import Image
        with Image.open(paths[0]) as im:
            size = list(im.size)
        dark = dark_times(paths, times)
        clip = os.path.join(folder, "clip.mp4")
        encode_clip(folder, fps if k == 1 else fps / k, clip)
        record = os.path.join(folder, "record.json")
        with open(record, "w") as f:
            json.dump({"fps": fps, "step": k, "size": size, "from": n0 / fps, "to": n1 / fps,
                       "frames": [{"frame": n, "t": t, "png": os.path.abspath(p)}
                                  for n, t, p in zip(ns, times, paths)]}, f, indent=2)
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    res = {"path": os.path.abspath(clip), "type": "video", "record": os.path.abspath(record), "fps": fps,
           "frames": len(ns), "from": n0 / fps, "to": n1 / fps, "size": size}
    if k > 1:
        res["step"] = k
    if dark:
        res["dark"] = dark
    print(json.dumps(res))


def main():
    parser = argparse.ArgumentParser(
        description="Render a composited project frame at a given timestamp to PNG"
    )
    parser.add_argument("--project", required=True,
                        help="Absolute path to project.json")
    parser.add_argument("--at", type=float, required=False, action="append",
                        help="Timestamp in seconds to sample: timeline seconds, or with --scene, "
                             "seconds into that 3D. Repeat for several (up to 120): labelled sheets, "
                             "24 a sheet. Or --every for the whole project.")
    parser.add_argument("--scene", default=None,
                        help="Sample one 3D alone over the project's whole frame instead of the "
                             "timeline: the id of a 3D saved under models/scenes/<id>/, or '' for the "
                             "project's own (models/active.json). --at is then seconds into it.")
    parser.add_argument("--sdr-curve", default=None,
                        help="Look curve id for the HDR-to-SDR grade (see lib/look.py::curve_ids()). "
                             "Meaningless on SDR projects: ignored with a stderr warning, not an "
                             "error. Omit to use the default look (natural1, what the editor "
                             "preview shows).")
    parser.add_argument("--prefer-proxy", action="store_true",
                        help="Decode each clip from its SDR proxy (proxySrc) instead of the master "
                             "when a proxy exists — a fast path for quick previews. The proxy is "
                             "already SDR, so no HDR tone-map is applied; do not combine with "
                             "--sdr-curve. Falls back to the master per clip when no proxy exists.")
    parser.add_argument("--raw", action="store_true",
                        help="Sample the untouched SOURCE frame under --at: the clip the timeline shows "
                             "there, decoded straight from its file, with no crop, zoom, fit, grade, "
                             "image items, overlays or captions. For reading the footage itself.")
    parser.add_argument("--no-captions", action="store_true",
                        help="Sample the frame without the captions overlay, so the picture under a caption can be read. "
                             "With --raw or --scene it changes nothing.")
    parser.add_argument("--look-at", default=None,
                        help="A close-up of the 3D on screen, JSON {cast: i, bone: name} or {cast: i, part: name}, cast its "
                             "number or id: every 3D in the frame is drawn from a camera on that bone or part instead of its own.")
    parser.add_argument("--distance", type=float, default=None,
                        help="With --look-at: metres from the bone to the camera (default 0.5)")
    parser.add_argument("--lens", type=float, default=None,
                        help="With --look-at: the lens in mm (default 50)")
    parser.add_argument("--out", default=None,
                        help="Output PNG path (default: <project_dir>/render/samples/frame-<at>s.png; "
                             "with several --at, the sheet: sheet-<first>-<last>s.png)")
    parser.add_argument("--to", type=float, default=None,
                        help="An interval preview: with exactly one --at, every k-th frame from --at up to --to "
                             "(exclusive, at most 4 s after it; k = fps // 24, at least 1), 360 px short edge, as "
                             "render/samples/preview-<label>-<at>-<to>s-<k>/ holding f_NNNN.png, clip.mp4 and "
                             "record.json. Not with --every, --raw or --look-at.")
    parser.add_argument("--every", type=float, default=None,
                        help="A sheet of the whole project, a frame every N seconds (not with --at)")
    args = parser.parse_args()
    if args.to is not None:
        for flag, on in (("--every", args.every is not None), ("--raw", args.raw), ("--look-at", args.look_at is not None)):
            if on:
                fail("invalid_args", f"--to previews an interval; it cannot combine with {flag}.")
        if not args.at or len(args.at) != 1:
            fail("invalid_args", "--to needs exactly one --at, where the preview starts.")
    if args.every is not None:
        if args.at:
            fail("invalid_args", "--every grids the whole project; leave --at out, or --every.")
        if not args.every > 0:
            fail("invalid_args", "--every is a number of seconds above 0.")
        require_file(args.project)
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        from contact_sheet import grid_times, project_duration
        times = grid_times(project_duration(args.project), args.every)
    else:
        times = args.at or []
    if not times:
        fail("invalid_args", "Pass --at (one or more times) or --every.")
    if len(times) > MAX_TIMES:
        fail("invalid_args", f"{len(times)} times > {MAX_TIMES}; raise --every or pick fewer times.")

    look_at = None
    if args.look_at is None:
        if args.distance is not None or args.lens is not None:
            fail("invalid_args", "--distance and --lens go with --look-at.")
    else:
        if args.raw:
            fail("invalid_args", "--look-at closes in on a 3D; it cannot combine with --raw.")
        try:
            look_at = json.loads(args.look_at)
        except ValueError:
            look_at = None
        bad = "look_at is {cast: i, bone: name} or {cast: i, part: name}"
        if not isinstance(look_at, dict) or set(look_at) not in ({"cast", "bone"}, {"cast", "part"}):
            fail("invalid_look_at", f"{bad} (got {args.look_at!r}).")
        key = "bone" if "bone" in look_at else "part"
        cast = look_at["cast"]
        if not ((type(cast) is int and cast >= 0) or (isinstance(cast, str) and cast and not re.fullmatch(r"[0-9]+", cast))):
            fail("invalid_look_at", f"{bad}: cast is the cast entry's number, 0 or more, or its id (a name, not a number in quotes; got {cast!r}).")
        if not isinstance(look_at[key], str) or not look_at[key]:
            fail("invalid_look_at", f"{bad}: {key} is a name (got {look_at[key]!r}).")
        for flag, v in (("distance", args.distance), ("lens", args.lens)):
            if v is not None and not (math.isfinite(v) and v > 0):
                fail("invalid_args", f"--{flag} is a number above 0 (got {v}).")

    if args.raw and args.scene is not None:
        fail("invalid_args", "--raw samples the timeline's source; it cannot combine with --scene.")

    if args.scene is not None:
        if args.scene != "" and not SCENE_ID.fullmatch(args.scene):
            fail("invalid_scene",
                 f"--scene must be a 3D id of lowercase letters, digits and -, or '' for the "
                 f"project's own (got {args.scene!r}).")
        for t in times:
            if t < 0:
                fail("invalid_at", f"--at must be 0 or more seconds into the 3D (got {t}).")

    # The project must exist BEFORE any makedirs: the default-output branch below creates
    # <project_dir>/render/samples, so a bogus --project would otherwise plant folders next to an
    # arbitrary path (low 14). require_file exits invalid_file for a missing/non-file project.
    require_file(args.project)

    # Build default output path if not specified.
    if args.out:
        out = args.out
    else:
        project_dir = os.path.dirname(os.path.abspath(args.project))
        samples_dir = os.path.join(project_dir, "render", "samples")
        os.makedirs(samples_dir, exist_ok=True)
        if len(times) > 1:
            span = f"{times[0]}-{times[-1]}s"
            if args.scene is None:
                name = f"sheet-{span}-raw.png" if args.raw else f"sheet-{span}.png"
            else:
                name = f"3d-{args.scene}-sheet-{span}.png" if args.scene else f"3d-sheet-{span}.png"
        elif args.scene is None:
            name = f"frame-{times[0]}s-raw.png" if args.raw else f"frame-{times[0]}s.png"
        else:
            name = f"3d-{args.scene}-{times[0]}s.png" if args.scene else f"3d-{times[0]}s.png"
        out = os.path.join(samples_dir, name)

    sdr_forward = None

    if args.sdr_curve is not None:
        # Fail loudly here rather than let sample-frame.js's own manifest check
        # catch it — a typo'd curve id should be a clean step error, not a
        # subprocess exit code with a JSON blob buried in stderr.
        if args.sdr_curve not in curve_ids():
            fail("invalid_sdr_curve",
                 f"--sdr-curve '{args.sdr_curve}' is not a known look curve. "
                 f"Expected one of {curve_ids()}.")

        require_file(args.project)
        try:
            with open(args.project) as f:
                project = json.load(f)
        except (OSError, json.JSONDecodeError) as e:
            fail("invalid_project", f"Could not read project.json at {args.project}: {e}")
        color_space = (project.get("settings") or {}).get("colorSpace") or DEFAULT_COLOR_SPACE

        if is_hdr(color_space):
            sdr_forward = args.sdr_curve
        else:
            # SDR projects have nothing to grade — the curve only feeds the
            # HDR->SDR LUT chain (see sample-frame.js's `hdrProject` gate). Not
            # forwarding it also keeps the JS cache key from splitting SDR
            # samples across curve values that never affected their pixels.
            sys.stderr.write(json.dumps({
                "warn": f"--sdr-curve '{args.sdr_curve}' ignored: project color space "
                        f"is '{color_space}' (SDR)",
            }) + "\n")

    if args.to is not None:
        return preview(args, times[0], sdr_forward)

    if len(times) > 1:
        # §668: a time that fails is a grey tile labelled "failed", named in `errors`; the rest still make the sheet.
        errors = []
        with tempfile.TemporaryDirectory() as work:
            paths = sample_frames(args.project, times, work, raw=args.raw, scene=args.scene,
                                  sdr_curve=sdr_forward, prefer_proxy=args.prefer_proxy,
                                  no_captions=args.no_captions, errors=errors, look=look_at_args(look_at, args.distance, args.lens))
            labels = [t if p else f"{t:.2f}s failed" for p, t in zip(paths, times)]
            dark = dark_times(paths, times)
            if errors:
                from PIL import Image
                with Image.open(next(p for p in paths if p)) as im:
                    size = im.size
                grey = os.path.join(work, "failed.png")
                Image.new("RGB", size, (64, 64, 64)).save(grey)
                paths = [p or grey for p in paths]
            os.makedirs(os.path.dirname(os.path.abspath(out)) or ".", exist_ok=True)
            stem, ext = os.path.splitext(out)
            outs = []
            for k, i in enumerate(range(0, len(times), SHEET_TIMES)):
                dest = out if k == 0 else f"{stem}-{k + 1}{ext}"
                look_sheet(paths[i:i + SHEET_TIMES], labels[i:i + SHEET_TIMES], dest)
                outs.append(os.path.abspath(dest))
        if errors or dark:
            res = {"path": "\n".join(outs), "type": "image"}
            if errors:
                res["errors"] = errors
            if dark:
                res["dark"] = dark
            print(json.dumps(res))
        else:
            print("\n".join(outs))
        return

    cmd = ["node", SAMPLE_FRAME_JS, "--mode", "frame", "--project", args.project,
           "--at", str(times[0]), "--out", out]
    if args.prefer_proxy:
        cmd.append("--prefer-proxy")
    if args.raw:
        cmd.append("--raw")
    if args.no_captions:
        cmd.append("--no-captions")
    if args.scene is not None:
        cmd += ["--scene", args.scene]
    if sdr_forward is not None:
        cmd += ["--sdr-curve", sdr_forward]
    cmd += look_at_args(look_at, args.distance, args.lens)

    env = node_child_env()

    result = subprocess.run(cmd, check=False, capture_output=True, env=env)
    stdout = result.stdout.decode("utf-8", errors="replace")
    if result.returncode == 0:
        # F4: a dark frame is flagged, never refused. Otherwise the output is node's, byte for byte.
        shown = stdout.strip()
        if shown and os.path.isfile(shown) and dark_times([shown], times):
            stdout = json.dumps({"path": shown, "type": "image", "dark": [times[0]]}) + "\n"
    sys.stdout.write(stdout)
    sys.stdout.flush()
    sys.stderr.write(result.stderr.decode("utf-8", errors="replace"))
    sys.stderr.flush()
    sys.exit(result.returncode)


if __name__ == "__main__":
    main()
