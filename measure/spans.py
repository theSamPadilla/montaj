"""Shots of a phone-like HLG clip and of its conversion to SDR, by frame rate: how far apart are the spans?"""
import json, os, subprocess, sys, tempfile, time
sys.path.insert(0, os.getcwd())
from lib import shots as sh
from lib.common import ffmpeg_bin, ffprobe_bin
from lib.normalize import normalize, normalized_output_path
from lib.converted import original_of, is_as_long

TAG = "setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv"
def make(path, rate, uneven=False, late=0.0, size="640x360"):
    # five scenes of odd lengths; the cuts lie at the clip's own frames
    parts = [("testsrc2", 1.37), ("smptebars", 2.21), ("mandelbrot", 1.9), ("testsrc", 2.63), ("rgbtestsrc", 1.11)]
    inputs, chains = [], []
    for i, (src, d) in enumerate(parts):
        inputs += ["-f", "lavfi", "-t", str(d), "-i", f"{src}=size={size}:rate={rate}"]
        chains.append(f"[{i}:v]format=yuv420p10le,setsar=1[v{i}]")
    vf = ";".join(chains) + ";" + "".join(f"[v{i}]" for i in range(len(parts))) + f"concat=n={len(parts)}:v=1:a=0"
    if uneven:      # a phone's times: every frame up to 3 ms beside the grid
        vf += ",settb=1/90000,setpts='PTS+(random(1)-0.5)*0.006/TB'"
    vf += f",{TAG}[v]"
    subprocess.run([ffmpeg_bin(), "-nostdin", "-v", "error", "-y", *inputs, "-f", "lavfi", "-t", "9.22", "-i", "sine=f=300",
                    "-filter_complex", vf, "-map", "[v]", "-map", f"{len(parts)}:a", "-c:v", "libx265", "-preset", "ultrafast",
                    "-x265-params", "pools=2:log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc",
                    "-tag:v", "hvc1", "-c:a", "aac", *(["-fps_mode", "passthrough", "-enc_time_base", "1/90000", "-video_track_timescale", "90000"] if uneven else []),
                    *(["-output_ts_offset", str(late)] if late else []), path], check=True)
def tag(path):
    return subprocess.run([ffprobe_bin(), "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer,start_time,r_frame_rate",
                           "-of", "csv=p=0", path], capture_output=True, text=True).stdout.strip()
work = tempfile.mkdtemp(dir=os.environ.get("TMPDIR"))
kinds = [("23.976", "24000/1001", {}), ("24", "24", {}), ("25", "25", {}), ("29.97", "30000/1001", {}), ("30", "30", {}),
         ("30 uneven", "30", {"uneven": True}), ("59.94", "60000/1001", {}), ("60", "60", {}), ("60 uneven", "60", {"uneven": True}),
         ("30 starts 1.4 s late", "30", {"late": 1.4})]
pick = sys.argv[1:]
for name, rate, kw in kinds:
    if pick and not any(p == name for p in pick): continue
    src = os.path.join(work, f"clip{abs(hash(name)) % 9999}.mov")
    make(src, rate, **kw)
    t = tag(src); assert "arib-std-b67" in t, t
    out = normalized_output_path(src, "sdr_bt709", tonemapped=True)
    normalize(src, "sdr_bt709", out) if False else subprocess.run([sys.executable, "-m", "lib.normalize", "--input", src, "--color-space", "sdr_bt709", "--out", out], check=True, capture_output=True)
    assert original_of(out) == src and is_as_long(out, src), out
    a, b = sh.detect(src), sh.detect(out)
    f = 1 / eval(rate)
    d = [max(abs(x["start"] - y["start"]), abs(x["end"] - y["end"])) for x, y in zip(a, b)]
    print(f"RESULT {name:22} | {t} | shots {len(a)} and {len(b)} | furthest apart {max(d)*1000:.1f} ms = {max(d)/f:.2f} of a frame | "
          f"{[ (x['start'], x['end']) for x in a]} | {[ (y['start'], y['end']) for y in b]}", flush=True)
