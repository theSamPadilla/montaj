"""An export reads a clip whose colour conversion serve still has in work as it came (render.js clipsReadDirectly), and
the segment encoder converts its pictures while it reads them (encode-segment.js conversionHead). The film must be the
one the converted file gives: here the filters are compared with the conversion's own, and the pictures with a film made
from the converted file.
"""
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

import lib.normalize as nm
from tests.conftest import HAS_FFMPEG  # the ffmpeg the code runs (PV52)

ENCODER = Path(__file__).resolve().parent.parent / "montaj_assets" / "render" / "encode-segment.js"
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


def _clip(path, tags, pix_fmt):
    tag = f",setparams=color_trc={tags[0]}:color_primaries={tags[1]}:colorspace={tags[2]}:range=tv" if tags else ""
    subprocess.run([
        nm.ffmpeg_bin(), "-y", "-v", "error", "-f", "lavfi", "-i", f"testsrc2=size={WIDTH}x{HEIGHT}:rate={RATE}:duration=3",
        "-vf", f"noise=alls=3:allf=t,format={pix_fmt}{tag}", "-c:v", "libx265", "-preset", "ultrafast", "-crf", "10",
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


@pytest.mark.skipif(not (HAS_FFMPEG and shutil.which("node")), reason="needs ffmpeg and node")
@kinds
def test_its_pictures_are_the_converted_files(tmp_path, tags, pix_fmt, space):
    if not (nm._has_zscale() and nm._has_lut3d()):
        pytest.skip("this ffmpeg has no zscale or lut3d: an export converts the clip first")
    src, converted = tmp_path / "clip.mov", tmp_path / "clip_converted.mp4"
    _clip(src, tags, pix_fmt)
    assert nm.normalize(str(src), str(converted), space) == str(converted)
    done = nm.probe_video(str(converted))
    for at in (0, 1.31):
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
            assert all(apart < _apart(picture, same[j]) for j in (i - 1, i + 1) if 0 <= j < len(same)), f"picture {i} from {at}"
