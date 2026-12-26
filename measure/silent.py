"""usage: silent.py <checkout> <rounds> <busy programs>     (MONTAJ_FFMPEG, MONTAJ_FFPROBE)
An SDR clip without sound, converted for an HDR project over and over: how long is the converted file, and does Montaj still know which
clip it was made from? Its rule wants the two lengths within two frames and never tighter than 50 ms."""
import collections, json, os, shutil, subprocess, sys, tempfile

tree, rounds, busy = os.path.abspath(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])
sys.path.insert(0, tree)
os.chdir(tree)
import lib.color_provenance as cp          # noqa: E402
import lib.normalize as nm                 # noqa: E402

FF, FP = os.environ["MONTAJ_FFMPEG"], os.environ["MONTAJ_FFPROBE"]
work = tempfile.mkdtemp(prefix="silent-")


def lengths(path):
    d = json.loads(subprocess.run([FP, "-v", "error", "-show_entries", "format=duration:stream=codec_type,duration,nb_frames", "-of", "json", path], capture_output=True, text=True, check=True).stdout)
    return {"file": float(d["format"]["duration"]), **{s["codec_type"]: float(s.get("duration") or 0) for s in d["streams"]}, "frames": next((s.get("nb_frames") for s in d["streams"] if s["codec_type"] == "video"), None)}


beside = [subprocess.Popen([sys.executable, "-c", "while True: pass"]) for _ in range(busy)]
try:
    for name, size, fps, seconds in (("160x90, 1 s", "160x90", 30, 1), ("640x360, 6 s", "640x360", 30, 6), ("1280x720, 12 s, 60 fps", "1280x720", 60, 12)):
        if seconds > 6 and rounds > 20:
            rounds = 20
        src = os.path.join(work, f"screen{size}.mp4")
        subprocess.run([FF, "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=size={size}:rate={fps}:duration={seconds}", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", str(fps),
                        "-bsf:v", "h264_metadata=transfer_characteristics=1:colour_primaries=1:matrix_coefficients=1", src], check=True)
        a = lengths(src)
        over, lost, seen = [], 0, collections.Counter()
        for i in range(rounds):
            out = nm.normalized_output_path(src, "hdr_hlg", tonemapped=False, sdr_stretch=True)
            if os.path.exists(out):
                os.remove(out)
            with open(os.devnull, "w") as null:
                keep, sys.stdout = sys.stdout, null
                try:
                    nm.normalize(src, out, "hdr_hlg")
                finally:
                    sys.stdout = keep
            b = lengths(out)
            over.append(round((b["file"] - a["file"]) * 1000))
            seen[(b["frames"], round(b["video"], 3), round(b["audio"], 3))] += 1
            cp._CACHE.clear()
            lost += cp.origin_of(out).original is None
        print("RESULT", sys.platform, "|", name, "|", f"{rounds} conversions, {busy} busy programs", "|", f"the converted file is longer by {min(over)} to {max(over)} ms, allowed {max(2 / fps, 0.05) * 1000:.0f}", "|", f"{lost} no longer known as made from an SDR clip", "|", seen.most_common(4), flush=True)
finally:
    for p in beside:
        p.kill()
    shutil.rmtree(work, ignore_errors=True)
