"""usage: race.py <work folder>   Is ffmpeg's `overlay` the same each time? A see-through box that moves, laid on whole and cut to its area,
on a canvas with an alpha (as the movies for an editor have) and on one without (as every film has), eight times each, with 1 to 13 threads."""
import os, subprocess, sys

FF, W, N = os.environ.get("MONTAJ_FFMPEG", "ffmpeg"), os.path.abspath(sys.argv[1]), 24
os.makedirs(W, exist_ok=True)
TAG = "setparams=colorspace=bt709:color_trc=bt709:color_primaries=bt709:range=tv"
TO709 = "flags=bicubic+accurate_rnd+full_chroma_int:in_color_matrix=bt601:out_color_matrix=bt709:in_range=tv:out_range=tv," + TAG
capture = os.path.join(W, "capture.mkv")
box = "geq=r='204':g='51':b='255':a='255*between(X,101+7*N,187+7*N)*between(Y,211+5*N,271+5*N)'"
subprocess.run([FF, "-y", "-v", "error", "-f", "lavfi", "-i", f"color=c=black@0.0:s=1080x1920:r=30,format=rgba,{box}", "-frames:v", str(N), "-c:v", "ffv1", "-pix_fmt", "yuva420p", capture], check=True)


def sums(cut, threads, alpha):
    size, at = ("crop=384:272:80:192,scale=384:272", "x=80:y=192") if cut else ("scale=1080:1920", "x=0:y=0")
    graph = (f"[0:v]format={'yuva420p' if alpha else 'yuv420p'},{TAG}[c];[1:v]format=yuva420p,{size}:{TO709}[a];[a]colorchannelmixer=aa=0.7[b];"
             f"[c][b]overlay={at}:format=yuv420:shortest=0[v];[v]format={'yuva444p10le' if alpha else 'yuv420p'}[o]")
    r = subprocess.run([FF, "-v", "error", "-filter_complex_threads", str(threads), "-f", "lavfi", "-i", "color=c=black@0.0:s=1080x1920:r=30,format=yuva420p", "-i", capture,
                        "-filter_complex", graph, "-map", "[o]", "-frames:v", str(N), "-f", "framemd5", "-"], capture_output=True, text=True, check=True)
    return [line.split(",")[-1].strip() for line in r.stdout.splitlines() if line and line[0] != "#"]


bad = False
for alpha in (True, False):
    name = "a canvas with an alpha" if alpha else "a canvas without one"
    one = sums(False, 1, alpha)
    differ = lambda got: sum(a != b for a, b in zip(one, got)) if len(got) == len(one) == N else "?"
    first = differ(sums(True, 1, alpha))
    print(f"RESULT {name} | 1 thread, whole against cut: {first} of {N} frames differ", flush=True)
    bad |= first != 0
    for threads in (4, 5, 7, 13):
        whole, cut = [differ(sums(False, threads, alpha)) for _ in range(8)], [differ(sums(True, threads, alpha)) for _ in range(8)]
        print(f"RESULT {name} | {threads} threads, 8 times, frames that differ from 1 thread: whole {whole} | cut {cut}", flush=True)
        bad |= not alpha and any(whole + cut)
sys.exit(bad)
