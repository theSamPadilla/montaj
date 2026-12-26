"""An export reads a clip whose colour conversion serve still has in work as it came (render.js clipsReadDirectly), and
the segment encoder converts its pictures while it reads them (encode-segment.js conversionHead). The film must be the
one the converted file gives: here the filters are compared with the conversion's own, and the pictures with a film made
from the converted file.
"""
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

import lib.normalize as nm
from tests.conftest import HAS_FFMPEG  # the ffmpeg the code runs (PV52)

ENCODER = Path(__file__).resolve().parent.parent / "montaj_assets" / "render" / "encode-segment.js"
RENDER = ENCODER.with_name("render.js")
WIDTH, HEIGHT, RATE = 128, 96, 30

# the clip's tags (transfer, primaries, matrix) and pixel format, the project's color space
KINDS = {
    "phone HDR, SDR project": (("arib-std-b67", "bt2020", "bt2020nc"), "yuv420p10le", "sdr_bt709"),
    "HDR10, SDR project": (("smpte2084", "bt2020", "bt2020nc"), "yuv420p10le", "sdr_bt709"),
    "ten bits, SDR project": (("bt709",) * 3, "yuv422p10le", "sdr_bt709"),
    "BT.601, SDR project": (("smpte170m",) * 3, "yuv422p", "sdr_bt709"),
    "untagged, SDR project": (None, "yuv444p", "sdr_bt709"),
    "SDR, HLG project": (("bt709",) * 3, "yuv420p", "hdr_hlg"),
    "untagged, PQ project": (None, "yuv420p", "hdr_pq"),
    "HDR10, HLG project": (("smpte2084", "bt2020", "bt2020nc"), "yuv420p10le", "hdr_hlg"),
    "phone HDR, PQ project": (("arib-std-b67", "bt2020", "bt2020nc"), "yuv420p10le", "hdr_pq"),
}
kinds = pytest.mark.parametrize("tags, pix_fmt, space", KINDS.values(), ids=KINDS)
needs_tools = pytest.mark.skipif(not (HAS_FFMPEG and shutil.which("node")), reason="needs ffmpeg and node")


def _node(script: str, *args) -> str:
    r = subprocess.run(["node", "--input-type=module", "-e", script, ENCODER.as_uri(), *(json.dumps(a) for a in args)],
                       capture_output=True, text=True, encoding="utf-8", timeout=120)
    assert r.returncode == 0, r.stderr[-3000:]
    return r.stdout


def _item(src, tags, pix_fmt, in_point, convert_to=None) -> dict:
    item = {"id": "a", "type": "video", "src": str(src), "start": 0, "end": 0.8, "inPoint": in_point, "trackIdx": 0,
            "scale": 1, "offsetX": 0, "offsetY": 0, "opacity": 1, "hasAudio": False, "probedAlpha": False,
            "probedWidth": WIDTH, "probedHeight": HEIGHT, "probedPixFmt": pix_fmt, "colorTransfer": tags[0] if tags else "unknown"}
    return {**item, "convertTo": convert_to} if convert_to else item


@pytest.mark.skipif(shutil.which("node") is None, reason="node not available")
@kinds
def test_its_filters_are_the_conversions(monkeypatch, tags, pix_fmt, space):
    monkeypatch.setattr(nm, "_has_zscale", lambda: True)
    monkeypatch.setattr(nm, "_has_lut3d", lambda: True)
    info = {"color_transfer": tags[0] if tags else "unknown", "pix_fmt": pix_fmt, "has_audio": True, "fps": RATE,
            "display_width": WIDTH, "display_height": HEIGHT}
    cmd, _ = nm._build_ffmpeg_cmd("clip.mov", "out.mp4", space, info)
    conversion = cmd[cmd.index("-vf") + 1]
    chains = json.loads(_node(
        "const [url, items, space] = process.argv.slice(1)\n"
        "const { buildVideoItemFilterParts } = await import(url)\n"
        "const opts = { segStart: 0, duration: 0.8, projectColorSpace: JSON.parse(space), zscaleAvailable: true, lut3dAvailable: true }\n"
        f"console.log(JSON.stringify(JSON.parse(items).map((item) => buildVideoItemFilterParts(item, {WIDTH}, {HEIGHT}, 1, '[c]', opts).filterParts.join(';'))))",
        [_item("clip.mov", tags, pix_fmt, at, space) for at in (0, 7.3)], space))
    for chain in chains:
        times = re.match(r"\[1:v[^\]]*\]settb=1/120000,setpts='[^']*',", chain)
        assert times, chain
        assert re.sub(r"^trim=start=[^,]*,", "", chain[times.end():]).startswith(conversion + ","), chain


def _clip(path, tags, pix_fmt, rate=RATE, seconds=3, times=None):
    """`times`: when picture N is shown, in 1/600 s, as a phone counts."""
    tag = f",setparams=color_trc={tags[0]}:color_primaries={tags[1]}:colorspace={tags[2]}:range=tv" if tags else ""
    own = [f",settb=1/600,setpts='{times}'", "-fps_mode", "passthrough", "-enc_time_base", "1/600", "-video_track_timescale", "600"] if times else [""]
    subprocess.run([
        nm.ffmpeg_bin(), "-y", "-v", "error", "-f", "lavfi", "-i", f"testsrc2=size={WIDTH}x{HEIGHT}:rate={rate}:duration={seconds}",
        "-vf", f"noise=alls=3:allf=t,format={pix_fmt}{tag}{own[0]}", *own[1:], "-c:v", "libx265", "-preset", "ultrafast", "-crf", "10",
        "-x265-params", "log-level=error:keyint=30", str(path),
    ], check=True, capture_output=True, timeout=60)
    assert nm.probe_video(str(path))["color_transfer"] == (tags[0] if tags else "unknown")


def _pictures(path) -> list[bytes]:
    raw = subprocess.run([nm.ffmpeg_bin(), "-v", "error", "-i", str(path), "-map", "0:v:0", "-f", "rawvideo",
                          "-pix_fmt", "yuv420p", "-"], capture_output=True, check=True, timeout=60).stdout
    size = WIDTH * HEIGHT * 3 // 2
    return [raw[i:i + size] for i in range(0, len(raw), size)]


def _apart(a: bytes, b: bytes) -> float:
    return sum(abs(x - y) for x, y in zip(a, b)) / len(a)


def _needs_filters():
    if not (nm._has_zscale() and nm._has_lut3d()):
        pytest.skip("this ffmpeg has no zscale or lut3d: an export converts the clip first")


def _compare(tmp_path, tags, pix_fmt, space, starts, **clip):
    _needs_filters()
    src, converted = tmp_path / "clip.mov", tmp_path / "clip_converted.mp4"
    _clip(src, tags, pix_fmt, **clip)
    assert nm.normalize(str(src), str(converted), space) == str(converted)
    done = nm.probe_video(str(converted))
    for at in starts:
        films = [tmp_path / f"{name}-{at}.mp4" for name in ("read", "converted")]
        items = [_item(src, tags, pix_fmt, at, space),
                 _item(converted, (done["color_transfer"],), done["pix_fmt"], at)]
        _node("const [url, films, items, space] = process.argv.slice(1)\n"
              "const { encodeSegment } = await import(url)\n"
              "for (const [i, film] of JSON.parse(films).entries()) {\n"
              f"  await encodeSegment({{ start: 0, end: 0.8, vw: {WIDTH}, vh: {HEIGHT}, fps: {RATE}, colorSpace: JSON.parse(space),\n"
              "    items: [JSON.parse(items)[i]], overlays: [] }, film, {})\n"
              "}", [str(f) for f in films], items, space)
        read, same = (_pictures(f) for f in films)
        assert len(read) == len(same) == round(0.8 * RATE)
        for i, picture in enumerate(read):
            apart = _apart(picture, same[i])
            assert apart < 3, f"picture {i} from {at}"            # 10 and more without the conversion
            # nearer to its own than to the ones beside it, where those are another picture of the clip and not this one again
            others = [same[j] for j in (i - 1, i + 1) if 0 <= j < len(same) and _apart(same[i], same[j]) > 1]
            assert all(apart < _apart(picture, other) for other in others), f"picture {i} from {at}"


@needs_tools
@kinds
def test_its_pictures_are_the_converted_files(tmp_path, tags, pix_fmt, space):
    _compare(tmp_path, tags, pix_fmt, space, (0, 1.31))


@needs_tools
def test_a_cut_far_into_a_clip_shows_the_same_pictures(tmp_path):
    # The encoder seeks to a whole second first, here to 19 s, which are 455.54 pictures of this rate. Counted from
    # there and not from the clip's start, every picture would come half a picture early.
    _compare(tmp_path, *KINDS["phone HDR, SDR project"], (21.3,), rate="24000/1001", seconds=23)


@needs_tools
def test_a_picture_a_little_early_or_late_goes_where_the_conversion_puts_it(tmp_path):
    # A phone's pictures come a tick early or late. An encoder writes each on the nearest step of the clip's rate.
    _compare(tmp_path, *KINDS["phone HDR, SDR project"], (0, 1.31), times="20*N+eq(mod(N,3),2)-eq(mod(N,3),1)")


def _export(folder, src, space, *options, marked=True, size=(WIDTH, HEIGHT)) -> tuple[list[Path], str]:
    """The films an export makes of 0.8 s of a clip, and its log. Node stands in for the Python that converts clips: an
    export that wants to convert one says in its log that it failed."""
    folder.mkdir()
    project = folder / "project.json"
    project.write_text(json.dumps({
        "version": "0.2", "id": folder.name, "name": folder.name, "status": "final",
        "settings": {"fps": RATE, "colorSpace": space, **({"resolution": size} if size else {})},
        "sources": [{"id": "s", "type": "video", "src": str(src), "normalizeInBackground": marked}],
        "tracks": [{"id": "main", "items": [{"id": "a", "type": "video", "src": str(src), "start": 0, "end": 0.8, "inPoint": 0.5, "outPoint": 1.3}]}],
    }))
    node = shutil.which("node")
    r = subprocess.run([node, str(RENDER), str(project), "--out", str(folder / "film.mp4"), *options],
                       env={**os.environ, "MONTAJ_PYTHON": node}, capture_output=True, text=True, encoding="utf-8", timeout=120)
    assert r.returncode == 0, r.stderr[-3000:]
    return [Path(line) for line in r.stdout.splitlines()], r.stderr


@needs_tools
def test_the_sdr_copy_of_an_hdr_film_reads_the_clip_too_and_looks_the_same(tmp_path):
    _needs_filters()
    tags, pix_fmt, space = KINDS["HDR10, HLG project"]
    src = tmp_path / "clip.mov"
    _clip(src, tags, pix_fmt)
    (_, read), log = _export(tmp_path / "read", src, space, "--export", "both")
    assert "normalize of" not in log, log
    converted = nm.normalized_output_path(str(src), space, tonemapped=False)
    nm.normalize(str(src), converted, space)
    (_, same), log = _export(tmp_path / "converted", src, space, "--export", "both", marked=False)
    assert "normalize of" not in log, log
    for i, (picture, other) in enumerate(zip(_pictures(read), _pictures(same), strict=True)):
        assert _apart(picture, other) < 3, f"picture {i}"


@needs_tools
def test_a_clip_that_lies_on_its_side_makes_an_upright_film(tmp_path):
    # A project without a size of its own takes its first clip's.
    _needs_filters()
    tags, pix_fmt, space = KINDS["phone HDR, SDR project"]
    lying, src = tmp_path / "lying.mov", tmp_path / "clip.mov"
    _clip(lying, tags, pix_fmt)
    subprocess.run([nm.ffmpeg_bin(), "-y", "-v", "error", "-display_rotation", "90", "-i", str(lying), "-c", "copy", str(src)], check=True, timeout=60)
    (film,), log = _export(tmp_path / "film", src, space, size=None)
    assert "this export reads the original" in log
    size = subprocess.run([nm.ffprobe_bin(), "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", str(film)],
                          capture_output=True, text=True, check=True, timeout=60).stdout.strip()
    assert size == f"{HEIGHT},{WIDTH}"
