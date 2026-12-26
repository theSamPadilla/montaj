> **Canonical docs:** https://docs.montaj.ag/render — this file is a local quick-reference. Update the docs site in `../landing-montaj/docs/content/docs/render.mdx` for any user-facing changes.

# Render Engine Architecture

The render engine lives in `render/` and is invoked as:

```
node render/render.js <project.json> [--out <path>] [--workers <n>] [--clean]
```

`stdout`: absolute path to the final MP4.
`stderr`: progress lines.
`exit 1` + JSON error on failure.

A project renders at any status (`status` is a label). The render is non-destructive — source files are never modified.

---

## Pipeline (render.js)

```
project.json
    │
    ├─ 1. Validate + resolve paths
    ├─ 2. Collect segment specs + video/image items
    ├─ 2.5. Normalize pre-pass (project working color space)
    ├─ 3. processVideoItems (remove_bg if flagged)
    ├─ 4. Bundle JSX → HTML  (bundle.js, one per overlay/caption)
    ├─ 5. Render HTML → NUT/FFV1  (renderer.js, Puppeteer pool)
    ├─ 6. Probe source video dimensions → pixelRatio
    ├─ 7. compose()  →  segments joined via concat
    ├─ 7a. mix-audio.js  →  final.mp4
    └─ 7b. per-layer SDR compose  (--export sdr|both on an HDR project only)  →  <name>-sdr.mp4
```

### Step 4 — JSX bundling (bundle.js)

Each overlay/caption JSX component is compiled into a self-contained HTML page. The page exposes `window.__setFrame(n)` so Puppeteer can drive it frame-by-frame. A temporary work directory is created per segment and cleaned up after rendering.

### Step 5 — Puppeteer rendering (renderer.js)

A pool of N Chromium browsers (default: `os.cpus().length`, cap at job count) renders each segment in parallel.

**Per-job flow:**
1. Open a new page, set viewport to design resolution (1080×1920).
2. Navigate to the bundled HTML file.
3. For each frame: call `window.__setFrame(f)`, wait for `data-rendered-frame` attribute to confirm paint, double-rAF to ensure compositor flush, screenshot to PNG. `__setFrame` also draws each 3D canvas (`<Canvas frameloop="never">`) once r3f has rendered that frame. A 3D canvas that did not draw it (not rendered in time, a lost WebGL context, a resize after the draw, no `useThreeFrame()`) has the frame set and captured again, twice at most, then the render fails with `three_frame_blank` (`three-frame.js`). The captions of a built-in style go many frames to a screenshot, which ffmpeg cuts apart; the log names each chunk that does not and why (`caption-sheet.js`). `MONTAJ_CAPTION_SHEETS=0` in the environment of `montaj render` or `montaj serve` turns that off: every caption frame is a screenshot of its own.
4. Encode PNG sequence → FFV1 in a **MKV container** (see Container Choice below). The same ffmpeg says where each picture is drawn on, and compose converts and blends only that part of the overlay (`drawn-area.js`).
5. If a segment exceeds `chunkSize` frames, it is split into chunks and concatenated after encoding.

**Plates.** Each overlay item is its own transparent page, composited over the footage afterwards, so CSS `backdrop-filter` never sees the footage or another item. Frosted glass uses the `glass_plate` step: it renders the footage under the item's range through this pipeline, blurs it, and the component draws plate frame `n` inside its glass shape at screen coordinates. `track_points` supplies per-frame positions for shapes pinned to moving footage.

**Browser recycling:** each worker restarts its browser every 5 jobs (`RECYCLE_AFTER = 5`). After many segments, browser processes accumulate memory and can start timing out on `page.evaluate()` calls. Recycling flushes that state.

**Segment directory:** always wiped at the start of each render (`render/segments/`). Stale files from a failed previous run cause FFV1 decode errors during compose — never rely on leftover segment files.

#### Container choice: MKV with finite-size clusters

Puppeteer segments are stored as **FFV1 in MKV** (`.mkv`) with two muxer flags:

```
-cluster_size_limit 2000000   # finite-size clusters
-reserve_index_space 1000000  # seek index written at file start
-g 1                          # all-keyframe FFV1 → cue point per frame
```

**Why not plain MKV?** The default MKV muxer writes Cluster elements with EBML unknown-size encoding. Under concurrent heavy decode (multiple segment files open simultaneously in the ffmpeg filter graph) this produces:

```
[matroska,webm] Unknown-sized element at 0x... inside parent with finite size
[ffv1] Slice pointer chain broken
Error submitting packet to decoder: Invalid data found when processing input
```

**Why not NUT?** NUT was the previous container choice (simpler than MKV, no EBML). However, the NUT muxer fails to write a proper end-of-file seek index for large files. When overlay animation frames are large (>32 KB each, typical for complex 1080×1920 content), the NUT demuxer's mandatory backward timestamp scan encounters frames without packet checksums and fails:

```
[nut] no index at the end
[nut] read_timestamp failed.
[nut] frame size > 2max_distance and no checksum
[in#N/nut] Error during demuxing: Invalid data found when processing input
```

This corruption happens during `avformat_open_input()`, leaving the demuxer state broken for all subsequent frame reads.

**Fix: MKV with `-cluster_size_limit 2000000`** forces finite-size clusters, eliminating the EBML unknown-size issue. Combined with:
- `-reserve_index_space 1000000` — seek index at the start of the file; the demuxer finds timestamps without backward scanning
- `-g 1` — every FFV1 frame is a keyframe, so the MKV muxer places a cue point before every frame for accurate per-frame seeking in the compose filter graph

### Overlay keyframes (SP9b)

An overlay item with a non-empty `keyframes` array skips the ordinary
"position once per segment" path. `bundle.js`'s `generateShim` wraps the
component in a full-canvas layer whose CSS transform is re-derived every
frame from `@bycrux/timeline-core`'s `geometryAt(item, 'overlay', frame /
fps)` — the same function the editor preview samples — so the motion is
baked into the PNG sequence Step 5 captures, frame by frame, rather than left
for compositing to apply once. `encode-segment.js`'s `buildOverlayFilterParts`
(Stage 2, below) then composites a keyframed overlay's capture full-canvas at
`overlay=x=0:y=0`, with no `scale`/`rotate`/`colorchannelmixer` positioning
step — the geometry is already in the pixels. A keyframe-free overlay is
untouched: same shim, same filter graph, byte-identical to before this
feature existed.

**Cost.** `renderer.js` captures every overlay, keyframed or not, over the
1080-short-edge design canvas at a `deviceScaleFactor` derived from
`settings.resolution` and clamped to `[1, 2]` (`captureScaleFor` in
`render.js`): 2 for a 4K export, 1 for 1080p, fractional in between, 1 below
1080, and 2 when `settings.resolution` is unset. The capture therefore lands
on the export's own pixel grid and composites at roughly 1:1 — a 4K export
gets no upscale, and a 1080p export no longer gets a 2:1 downscale. That
capture resolution doesn't change for a keyframed overlay. What does change is per-frame cost: re-evaluating
the curve and re-styling the DOM every frame measured at about 27% slower per
frame than the same overlay captured static, independent of export
resolution.

### Video and image keyframes (SP9d)

A `video` or `image` item with a non-empty `keyframes` array has its geometry
compiled into **time-varying ffmpeg filter expressions** rather than the single
static box the composite normally emits. There is no browser step involved:
`encode-segment.js` (`animatedGeometry`) turns each curve into an expression in
`t` and interpolates it into the filter options that accept one — `overlay`'s
`x`/`y`, `scale`'s `w`/`h` (with `eval=frame`), and `rotate`'s angle.

**What compiles.** `offsetX`, `offsetY`, `scale`/`scaleX`/`scaleY` and
`rotation`. `opacity` takes another route, a per-frame `sendcmd` (see below).

**How a curve becomes an expression.** Not by translating the easing. The
`ease*` easings are cubic Béziers inverted by Newton-Raphson, and porting that
into ffmpeg's expression language would mean one iterative solver written twice,
in two languages, that must agree forever. Instead `timeline-core`'s
`compileTrackExpr` samples the curve through the SAME `sampleTrack` the preview
uses and emits a piecewise-**linear** expression through those samples, so
ffmpeg only ever does `if`/`between` plus a lerp. Breakpoints are chosen
adaptively against a 0.25px tolerance, converted into each property's own units
(rotation's against the item's PEAK box size, since an angle error's pixel cost
scales with how large the item is). Subdivision is globally greedy and capped at
63 segments; hitting the cap logs a warning naming the item and property.

**Why the filter chain changes shape on an animated item.** Three filters cannot
accept a variable-size input, and all three fail *silently* — no ffmpeg warning,
roughly right at small deltas, visibly wrong at the extremes:

- `rotate` configures against its first frame and mis-scales every resized frame
  after it (an animated *angle* alone is fine; it is the changing frame SIZE);
- the colour conversion (`zscale` + `lut3d`) does the same — the path every HDR
  source takes, i.e. the common one;
- `pad` exposes no `t` or `n` at all, even at `eval=frame`.

So an animated item's chain keeps every size-sensitive filter on a constant
frame and does the varying resize afterwards:

```
crop → scale(STATIC, peak box) → convert → pad(STATIC, peak box)
     → scale(ANIMATED, eval=frame)  [→ pad(peak, transparent) → rotate]  → overlay
```

`pad` still sits after the conversion, so its black bars stay out of the LUT.
Animating position ALONE skips all of this — `overlay`'s x/y are already
evaluated per frame — so it costs nothing.

Every expression fed to a pixel option is wrapped in `round()`: ffmpeg truncates
such an option toward zero while the shared geometry rounds, so a bare
expression can land a whole pixel short of the preview.

**Cost.** 3s segment, real footage, full encode, median of 5 interleaved runs.
Only segments that actually use keyframes pay any of this.

| | 1080p | 4K |
|---|---|---|
| static baseline | 1.00× | 1.00× |
| position only | 1.06× | ~1.07× |
| + scale | 1.67× | ~1.19× |
| + rotation | 2.28× | ~1.59× |

The 1080p column is measured against the shipped implementation. The 4K column
is carried over from the SP9d Task 1 spike, whose chains were equivalent but did
not include the peak-box pre-fit resample this implementation adds — which is
why 1080p's `+ scale` came out at 1.67× against the spike's 1.50×. Expect the
4K figures to be similarly conservative-by-a-little rather than exact. They were
not re-measured against the final code because the machine was under a load
average of ~37 at the time and 4K run-to-run spread reached 200%; 1080p stayed
inside 25% and was usable. Re-measure on an idle machine before quoting 4K.

Scale's cost is proportional to the ANIMATED SPAN, not the clip length (a long
clip with a short push-in pays almost nothing extra); rotation's is per frame of
the whole segment. Peak memory at 4K rises from ~514 MB to ~900 MB on a
scale-animated item. Expression arm count is free — 64 arms measured the same as
1 — so the tolerance can be tightened without a render-time penalty.

**Opacity.** ffmpeg applies alpha through `colorchannelmixer`, whose `aa` option is a literal number (no expression). A clip's `opacity` track is therefore sampled per frame in Node (`render/item-opacity.js`) and sent to the filter with `sendcmd`. No per-frame browser bake is involved.

**Masks.** A clip's `mask` (ellipse, rect, wipe or a drawn path, which can morph) is rasterized by a pre-pass (`render/item-mask.js`): Node draws the shared polygon (`timeline-core/src/mask.js`) per frame, ffmpeg `gblur` applies the feather (sigma = the band's width / 4, `maskSigmaPx`), and the result is a gray PNG for a still mask or an ffv1 file for a moving one. `encode-segment.js` multiplies the clip's alpha by it.

**Blend modes.** A blended clip (`render/item-blend.js`) is mixed in RGB with the backdrop as the first input, then composited as a canvas-format layer carrying the item's alpha, so pixels outside the item are bit-exact. Cost at 4K is about 50 ms a frame for a blended clip, against about 6 ms for a plain one.

**Blur.** A clip's `blur` (`render/item-blur.js`, sigma = `blur * min(w, h) / 1080`, timeline-core `blurSigmaPx`) runs on the fitted picture before the box's pad, in 16-bit 4:4:4 with alpha: a transparent margin of 3 sigma, `gblur` (3 passes) on every plane, `unpremultiply` to renormalise by the blurred alpha (so only the picture's own pixels count and its edges stay opaque), the margin cropped off, then the clip's own alpha put back (`mergeplanes`) or, for an opaque clip, dropped. When nothing but the scale sits between them and the scale is an upscale of known footage, a video's blur runs on the footage before the scale at the scaled-down sigma (13 times fewer pixels for a 960x540 clip blown up to a 3456x1944 card). The editor preview draws the same renormalised blur with an SVG filter; `render/test/item-blur-preview-parity.test.mjs` measures the two in Chromium (within 9 codes, mean under 2). Cost: about 75 ms a frame at 3456x1944 when blurred after the scale.

**Linear blur.** `blurType: "linear"` blurs along `blurAngle` only (timeline-core `blurAngleOf`). `gblur` with `sigmaV=0` blurs along x alone, so the picture gets two transparent pixels of pad (rotate's bilinear read misplaces a picture's edge without them), is turned by -angle (`rotate`, into a canvas sized from the picture, transparent), blurred along x with the transparent margin, turned back by +angle onto its own size, unpremultiplied and cropped; every step is linear on premultiplied pixels, so the result is still the average over the picture's own pixels, edges opaque. 0 and 90 degrees skip the turns (gblur's own axis). A turned image blurs in `yuva444p16le` (rotate takes no `gbrap16le`). Before an upscale the direction and sigma are mapped through the scale. The preview turns two wrappers around the media (`editor/src/video/preview/itemBlur.tsx`); the parity test measures it at 0, 30, 90 and 135 degrees (within 13 codes, mean under 1.6, edge rows within 3). Cost on a 960x540 clip shown at scale 3.2 on 1080x1920 (blurred before the upscale, known footage): 9.7 ms a frame over the unblurred encode at 30 degrees against 7.0 for uniform, 2.6 at 0 degrees. With the footage size unknown (blurred after the scale) a turned blur is about 3.6 times uniform's 93 ms, because its canvas must hold any picture the box could.

**Spin and zoom** (`blurType` `spin`, `zoom`, centre `blurX`, `blurY`, fractions of the clip's box). Both renderers draw from one sampling plan (timeline-core `radialBlurPlan`: Gaussian taps across the sweep, one pass up to 12 px of travel, else 2 or 3 passes of up to 12 taps) and meet one CPU reference (`radialBlurReference`). The export (`render/item-blur.js`, `sample_frame` shares it): the picture, premultiplied explicitly (`premultiply`, then `setparams` relabels it straight so `perspective` and `mix`, which take straight alpha only, get no conversion; left to ffmpeg 8.1.2 the premultiply landed after the mix and a flat clip's edges came out 10% dark), in a 2 px transparent margin; per pass, `split` into N copies, each moved about the centre by `perspective` (sense source: each output corner names the source point it reads, the tap's inverse map; bilinear; it clamps reads to the frame's edge, hence the margin), back to 16 bits, `mix` with the plan's weights, and cropped to the picture, which drops what a pass moved outside it (the reference's rule); then `unpremultiply` (the renormalisation) and the clip's own alpha (`maskedmerge` on the colour planes takes it from the source). `perspective` takes 8-bit formats only (`yuva444p`, `gbrap`), so each copy is rounded to 8 bits; where under 1/16 of the average lands on the picture (the far corners of a wide spin, a centre outside the picture) that rounding is most of the colour, so the source pixel fades in there instead (the ramp is made on the alpha plane: `lut` clips a YUV format's colour planes to the limited range). Degrees and percent are the same at any size, so an animated box needs nothing per frame, and before an upscale of known footage the blur always runs on the footage, where the plan takes fewer taps. A contain image's size is probed so its plan is the picture's own; a picture of unknown size is planned on its box and placed by `perspective`'s `W` and `H`, and the log says so once per item (a spin, zoom or linear blur on footage of unknown size, or a contain image that could not be probed), since that export is far slower. The fade is the reference's own rule (`radialBlurReference` step 3, `RADIAL_THIN_COVERAGE`), drawn by the preview too, so parity counts every pixel: against the reference, RGB worst 5 codes, YUV worst 12 (in a thinly covered pixel, 8 elsewhere), mean under 1.2 (`render/test/item-blur-radial.test.mjs`); against the preview in Chromium, RGB worst 8, YUV 12, mean under 1 (`editor/browser/radial-blur.test.mjs`). Both renderers must plan on the same picture size: near its edges a pass keeps only what lands on the picture, so another tap count lands differently there (planned on the box instead of the picture, an edge pixel was 58 codes off). Cost of a 10 s 1080x1920 30 fps export of one full-frame clip (960x540 at scale 3.2, footage known, through `render.js`, ffmpeg 8.1.2, Apple silicon): no blur 4.6 s, uniform 40 5.7 s, linear 40 at 30 degrees 8.6 s, spin 30 degrees 11.7 s (7x7x7 taps on the footage), zoom 40% 12.3 s (12x12), so spin and zoom add about 24 to 26 ms a frame. With the footage size unknown they run after the scale on the 3456x1944 picture, planned on the 3456x6144 box (12x12x12 and 11x11x11 taps): the segment encode alone took 262 s for spin against 32 s for uniform and 3.7 s unblurred (zoom 548 s, measured while other work loaded the machine). On an HDR (10-bit) canvas the copies would band (each rounded to 8 bits: a 10-bit ramp came out in plateaus of 4 codes, up to 10 px long against the ramp's 2), so there each pass's input is split into its high and low bytes (`lut` on the frame reinterpreted as `gbrap16le` by `mergeplanes`; multiples of 256, so the 8-bit conversion is exact), both moved by every tap and summed back in the `mix` (the low copies weighted 1/256, `scale=1`): about 16 bits a copy, the reference's plateaus, within 1.7 10-bit codes of it on the ramp; SDR graphs are unchanged. Cost, the same clip converted to 10-bit HLG in an `hdr_hlg` project (10-bit HEVC out): no blur 10.7 s, spin 30 degrees 31.9 s, zoom 40% 30.0 s, about 65 to 70 ms a frame for the blur, against 21 for SDR's spin measured in the same session (no blur 3.4 s, spin 9.6 s).

---

## Project Color Space

Each project has an explicit working **color space** stored at
`settings.colorSpace` in `project.json`. This setting drives the codec, pixel
format, and color metadata the entire render pipeline emits — from the
normalize pre-pass through the segment encoder to the final concat.

Three color spaces are supported:

| Key | Encoder | Pixel format | Transfer | Typical source |
|---|---|---|---|---|
| `sdr_bt709` | `libx264` | `yuv420p` | `bt709` | most non-HDR footage |
| `hdr_hlg` | `libx265` | `yuv420p10le` | `arib-std-b67` | iPhone "HDR Video" default |
| `hdr_pq` | `libx265` | `yuv420p10le` | `smpte2084` | iPhone "Dolby Vision", HDR10 |

The taxonomy lives in `montaj_assets/schemas/color_space.json` and is loaded by both
the Python pipeline (`lib/types/colorspace.py`) and the JS render engine
(`montaj_assets/render/color-space.js`). One file, two loaders — no JS/Python
drift.

**Smart-detect at init.** When clips are added to a project (`montaj run` or
`montaj init`), each clip's `color_transfer` is probed and the project color
space is the **modal** (most common) value across all clips. Outliers get
converted on the fly: HDR sources in an SDR project are tonemapped per-segment;
SDR sources in an HDR project are stretched into the HDR container. This
matches the FCP/Resolve pattern — a single SDR clip in an iPhone-HDR project
is treated as SDR-graded content shown on an HDR canvas, not a reason to flip
the entire project down to SDR.

- All clips HLG → `hdr_hlg`.
- All clips PQ → `hdr_pq`.
- 27 HLG + 1 SDR → `hdr_hlg` (modal wins; the 1 SDR clip is stretched into HLG).
- 27 SDR + 1 HLG → `sdr_bt709` (modal wins; the 1 HLG clip is tonemapped).
- Tied modes — tiebreaks:
  - HLG + PQ tied (HDR only) → `hdr_pq` (larger gamut; HLG converts cleanly into PQ).
  - SDR + HDR tied (no clear majority) → `sdr_bt709` (conservative — tonemap-down
    is well-defined, inverse-stretch is creative when there's no signal of intent).
- No clips probed → `sdr_bt709` default.

**Override.** Pass `--color-space {sdr_bt709|hdr_hlg|hdr_pq|auto}` to
`montaj init` (default `auto` runs the smart-detect rules above), or include
`"colorSpace"` in the HTTP intake JSON, to force a specific working space
regardless of source detection.

**An HDR project with no HDR on screen exports SDR**, unless its color space
was chosen by hand (`settings.colorSpaceSource: "explicit"`). A clip that was
SDR when it came is then read from its own file, as in an SDR project, and not
from `normalizedSrc`, its conversion into the project's HDR space: graded back
to SDR, that one comes out darker than the clip. The SDR pass
(`--export sdr|both`) picks the same way, clip by clip.

**Per-color-space behavior in the segment encoder.** `encode-segment.js`
reads `settings.colorSpace` and looks up the spec at compose time. SDR
projects emit `libx264 yuv420p` with `bt709` color metadata; HDR projects
emit `libx265 yuv420p10le` with `bt2020nc` colorimetry plus the appropriate
transfer (`arib-std-b67` for HLG, `smpte2084` for PQ with static HDR10
mastering metadata). Sources whose color space conflicts with the project
are converted at the per-item filter chain in the segment encoder
(the default look's LUT for HDR→SDR, see *One look: the default curve* below;
stretch into HDR container for SDR→HDR; HLG↔PQ via zscale transfer-curve
conversion). The conversion runs AFTER the per-item crop/scale and before
pad, so a 4K HDR source feeding a 1080 canvas is tone-mapped at 1080, not
4K (SP6b's ordering fix — pad still runs last so synthetic bars are
generated in the destination space), with `force_divisible_by=2` pinning
even scale dims only on converted items (zscale rejects odd dimensions).

## One look: the default curve

Every HDR→SDR conversion in the product goes through one LUT,
`montaj_assets/luts/montaj-natural-v1.cube` (id `natural1`, labeled
"Natural"), named by the manifest `montaj_assets/luts/looks.json`
(`masterLook: "natural1"`) and loaded by
`lib/look.py` (Python) and `montaj_assets/render/look.js` (Node) — the same
one-file-two-loaders pattern as the color-space taxonomy. The binding chain,
character-identical in both runtimes (regression-tested cross-runtime):

```
zscale=matrixin=2020_ncl:rangein=limited:range=full,format=rgb48le,
lut3d=file=<cube>:interp=tetrahedral,
zscale=tin=bt709:t=bt709:pin=bt709:p=bt709:m=bt709:rin=full:r=tv
```

The `format=rgb48le` pin BEFORE `lut3d` is load-bearing (8-bit quantization
otherwise); the explicit `t=/m=/p=` on the trailing zscale is too (zscale
passes stale HDR transfer/primaries tags through unless explicitly
overridden). The matching `tin=/pin=` are load-bearing for the opposite
reason: zscale *converts* to the axes it is handed rather than relabelling
them, and post-LUT frames still carry the source's HDR tags, so without the
pins it re-ran HLG→709 and BT.2020→709 over pixels the LUT had already
tone-mapped — clipping highlights per channel and shifting hue. Pinning the
post-LUT truth turns both conversions into no-ops and leaves only the retag.
PQ sources prepend `zscale=tin=smpte2084:t=arib-std-b67:npl=1000`
(PQ→HLG at the LUT's 1000-nit design white). Builds without zscale or lut3d
fall back to the legacy `tonemap=hable:desat=0` chain with loud warnings;
`montaj doctor` checks for `lut3d`.

The LUT applies at five sites, which previously carried four independent
tone-map implementations: the normalize master encode (`lib/normalize.py`,
paired with a light `hqdn3d=1.5:1.5:3:3` denoise pre-LUT — master creation
only, never proxies or fallbacks), the editing proxy (`lib/proxy.py`), the
per-item segment conversion (`encode-segment.js`; with the master's denoise too
when it stands in for the conversion, see *Step 6.5*), the embedded thumbnail
(`compose.js`), and frame sampling (`sample-frame.js`; `--at` may repeat, with `--frames-dir`, to render several times in one process).

`natural1` is Apple's own HLG-to-SDR conversion (`avconvert -p
Preset1920x1080`, macOS 26.6.2) captured as a 33³ cube over exactly this
chain's input domain, so the export and the editor preview match what Apple
devices produce from the same HLG footage. On a real HLG master it scores
ΔE00 mean 0.75 and p95 2.41 against Apple's output, at the H.264 noise floor
(0.64 and 2.47); vivid1 scores about 4.8 to 5.2 mean on the same measure.
Provenance, method and numbers are in `montaj-natural-v1.params.json` (PL24,
2026-10-02).

The manifest registers two more curves alongside the default:
`montaj-vivid-v1.cube` (id `vivid1`, labeled "Montaj Vivid", the default
from SP6b until PL24) and `montaj-vivid-v1-neutral.cube` (id
`vivid1-neutral`, labeled "Neutral brights"). All three run through the
identical binding chain above; a curve is a different `.cube` grade, not a
different filter graph. `curve_ids()` / `lut_path(curve_id)` (Python) and
their Node equivalents in `montaj_assets/render/look.js` resolve any id;
passing no id resolves to `masterLook` (`natural1`), which is what every site
listed above uses. The vivid curves are only ever selected explicitly, via
`--sdr-curve` on the derived SDR export (see *Export modes* below) or
`sample_frame`'s matching `--sdr-curve` param.

---

## Step 6.5 — Normalize pre-pass

After `collectAllItems` (Step 2) and before `processVideoItems` (Step 3), the
render engine runs a **normalize pre-pass** on all video items. This is
enforcement point 3 — the render pipeline refuses to compose sources that
don't match the project's working color space.

The normalize pre-pass is now **color-space-aware**. A source is conformant
when its `color_transfer` and bit depth match the project's working color
space spec, and its keyframe interval is ≤ 10 s (`MAX_KEYFRAME_INTERVAL_S` in
`lib/normalize.py`; an MP4 or MOV up to that length, its pictures whole steps
apart, needs no keyframe but its first).
That bound caps how far back each seek decodes; it is not
needed for accuracy, since the segment encoder's input seek transcodes and is
frame-exact on any GOP (`render/test/long-gop-seek.integration.test.mjs`).
When all three hold, the source passes
through with no transcode — iPhone HDR HLG clips in an `hdr_hlg` project are
essentially a no-op at intake.

When a source conflicts, normalize emits the project's working format using
the encoder/pix_fmt/color args from the color-space spec:

- **`sdr_bt709` project:** `libx264 -pix_fmt yuv420p` with `bt709` stream
  metadata. HDR sources are tone-mapped through the default look's LUT chain
  (see *One look: the default curve* above), preceded by a light
  `hqdn3d=1.5:1.5:3:3` denoise in the source domain — added for the vivid
  curve, which brightens midtones in a way that would otherwise amplify
  phone-camera shadow grain (a bare tonemap fallback runs when `zscale`/`lut3d` are
  missing — accompanied by a loud warning, and without the denoise).
- **`hdr_hlg` project:** `libx265 -pix_fmt yuv420p10le` with `bt2020nc` /
  `arib-std-b67` stream metadata.
- **`hdr_pq` project:** `libx265 -pix_fmt yuv420p10le` with `bt2020nc` /
  `smpte2084` stream metadata + static HDR10 mastering metadata.

Both HDR projects: every layer composites onto the 10-bit canvas at 10 bits
(`overlay=format=yuv420p10`), except a blended clip's own placement (8-bit).

All paths emit AAC 48 kHz audio and force IDR keyframes every ~1s (`-g <fps>
-keyint_min <fps>`).

**Resolution is preserved.** Source clips remain at their native resolution
through the entire pipeline; the segment encoder scales per-item at compose
time via the `scale=` filter in `encode-segment.js`. This avoids the permanent
quality loss of intake-time downscaling and preserves headroom for crops,
zooms, and re-frames.

**A clip serve is still converting is not converted a second time.** An added
clip lands before its conversion (`normalizeInBackground` in
`docs/schemas/project.md`), so an export can come first. It then reads the clip
as it came: the segment encoder runs the conversion's own filters in the
conversion's own order (retag, denoise, tone map at the clip's size, then scale;
`conversionHead`), on the parts the film shows and no others, and writes no
converted file. `clipsReadDirectly` in `render.js` says which clips: those with
serve's mark that have no converted file yet, unless something needs that file
itself (`remove_bg`, a lazy cache), the film shows more than twice the clip's
length, or its conversion would not hold what the encoder reads from it (an odd
size, full range, keyframes further apart than `MAX_KEYFRAME_INTERVAL_S`, a
second video or a better sound stream than the first, pictures that come so
unevenly that ffmpeg moves or drops some). Those are converted as before. The
render log names each clip read this way.

**One conversion of a file at a time.** `lib/normalize.py` holds a lock per
converted file (in the temp folder, gone with its process), so whoever comes
second, serve or an export, waits for the first and uses its file.

**Parallel execution:** Both init-time and render-time pre-pass normalize
loops run with concurrency cap of 2. Memory-heavy 4K HDR encodes are the worst
case; 2 workers stays within bounds on systems with ≥8GB free RAM. The cap
applies to both libx264 (SDR projects) and libx265 (HDR projects) — both are
preset-bound CPU encodes.

The normalize step creates `_normalized_<colorSpace>.mp4` files alongside the
originals (e.g. `clip_normalized_sdr_bt709.mp4` or
`clip_normalized_hdr_hlg.mp4`) — originals are never modified and are
preserved for potential re-export. Namespacing by color space lets a project
flip between SDR and HDR without colliding with cached normalize output.
Tone-mapped masters additionally carry the master look tag —
`clip_normalized_sdr_bt709_natural1.mp4` — so a future LUT change can detect
stale artifacts by name (same contract as proxy filenames). SDR-source
conformance masters stay untagged: their pixels carry no look, and retagging
them would churn every SDR project for nothing. One helper per runtime builds
the name (`normalized_output_path()` in `lib/normalize.py`,
`buildNormalizedOutputPath()` in `render.js`); opening a project made under
an earlier look heals stale `normalizedSrc`/`proxySrc` fields in the
background (see *Architecture — look-version regeneration*): an untagged
pre-vivid1 master, or one tagged with a look in `looks.json`'s
`previousMasterLooks` (`_vivid1` since PL24), is re-normalized from the
original at the current look. A clip whose `src` itself is such a master
(an eager import) is not re-pointed and keeps its old look. The
`lib/normalize.py` module is the shared infrastructure backing this (also
used by `project/init.py` for ingest-time normalization and `steps/ai_video.py`
for generated clip normalization).

After normalization, every source entering the compose pipeline conforms to
the project's working color space. The segment encoder still handles per-item
scaling at compose time, and applies in-line color conversion for any source
that arrives in a different color space than the project (the render engine
remains permissive — sources that didn't pass through intake-time normalize
are converted lazily). Resolution is intentionally NOT unified at intake.

---

## Step 7 — Compositing (segment-based pipeline)

Compositing uses a **segment-based pipeline** that replaces the previous monolithic `filter_complex` approach. The pipeline has three stages: plan, encode, concat.

### Overview

```
normalized video items + Puppeteer segments
    │
    ├─ 1. segment-plan.js   → plan segments at clip/overlay boundaries
    ├─ 2. encode-segment.js → encode each segment independently
    ├─ 3. ffmpeg concat      → join segments via concat demuxer
    └─ 4. mix-audio.js       → mix independent audio tracks (unchanged)
```

### Stage 1 — Segment planning (segment-plan.js)

The timeline is divided into **segments** at every clip and overlay boundary. Each segment is a contiguous time range where the set of active layers does not change. Within a segment, the stack of layers is fixed — N video/image items ordered by `trackIdx`, plus any overlays and captions active during that time window.

Boundary snapping ensures clean cuts — segment boundaries align to frame boundaries at the project frame rate.

### Stage 2 — Segment encoding (encode-segment.js)

Each segment is encoded independently with its own ffmpeg call. The filter graph
for a single segment layers items by `trackIdx` (lowest first), then composites
overlays and captions on top. Items at non-project resolution are scaled by the
per-item `scale=` filter — this is what enables source-resolution preservation
at intake.

Segments are encoded in parallel using the worker pool.

### Stage 3 — Concat via demuxer

All encoded segments are joined using the **ffmpeg concat demuxer** with:

```
-c:v copy    # no re-encode — segments share the project's working codec
-c:a aac     # audio re-encoded to ensure consistent stream format
```

Because every segment in a single render is encoded to the project's working
codec (`libx264` for SDR projects, `libx265` for HDR projects), stream-copy
concat is safe — the concat invariant holds per-project, not globally. This
is a near-instant operation since the video stream is copied verbatim.

### Stage 4 — Audio mixing (mix-audio.js)

Independent audio tracks (music, voiceover, sound effects) are mixed in a final pass. This stage is unchanged from the previous pipeline — it handles volume, ducking (`sidechaincompress`), delay offsets, and in/out points.

### Debugging: `MONTAJ_KEEP_SEGMENTS=1`

By default, intermediate segment files are cleaned up after a successful concat. Set the environment variable `MONTAJ_KEEP_SEGMENTS=1` to preserve them for inspection:

```bash
MONTAJ_KEEP_SEGMENTS=1 montaj render
```

Segment files are written to `render/segments/` within the project directory.

### Clip seeking: `-ss` / `-t`

Each video clip is fed as:

```
-ss <actualInPoint> -t <duration> -i <src>
```

**Use `-t duration` (not `-to`).** After normalization, all clips have frequent keyframes (every 1s), so `-ss` lands accurately. `-t` stops after reading `duration` seconds of content, or at EOF — whichever comes first. This is safer than `-to` for clips where the source is shorter than the timeline slot (e.g., a 24fps clip normalized to 30fps may lose frames at the tail). With `-to`, ffmpeg would hold the last frame past EOF; `-t` simply stops.

### Output encoding

Per-segment encoding follows the project's color space (see *Project Color
Space* above). Within a single render every segment shares one codec and pix
format, so the concat demuxer can stream-copy video without re-encoding:

- **SDR projects (`sdr_bt709`):** `libx264 -preset fast -crf 18 -pix_fmt
  yuv420p` with `bt709` stream-level color metadata.
- **HDR projects (`hdr_hlg`, `hdr_pq`):** `libx265 -preset fast -crf 22
  -pix_fmt yuv420p10le` with `bt2020nc` colorimetry plus the project's
  transfer curve (`arib-std-b67` for HLG, `smpte2084` + static HDR10
  mastering metadata for PQ).

Per-frame `setparams` and per-stream color args come from the color-space
spec in `montaj_assets/schemas/color_space.json`, ensuring downstream players read the
same colorimetry the encoder produced.

---

## Export modes (`--export`)

HDR projects render an HDR master by default, untouched. `montaj render`
(and the serve render route, via an optional JSON body
`{"export": ..., "sdrCurve": ...}`) accepts a render-time choice:

| Mode | HDR project | SDR project |
|---|---|---|
| `auto` (default) | HDR master at `<name>.mp4` — today's behavior, byte-identical | unchanged |
| `sdr` | no HDR master: a single SDR compose (`sdr_bt709`) written to `<name>.mp4` | one notice, behaves as `auto` |
| `both` | HDR master at `<name>.mp4`, then the SDR compose to sibling `<name>-sdr.mp4` | one notice, behaves as `auto` |

The SDR rendition is a **second compose** at `sdr_bt709`, not a conversion of
the HDR master, and there is no temp master. Each layer is graded once from its
origin: HDR-origin clips through the default look's LUT chain, SDR-origin clips from
their original file, ungraded. Overlays and photos are as authored, and `<img>`
overlays are re-captured for SDR. `both` runs this compose after the HDR
compose. Audio is mixed by the SDR compose, not stream-copied from the master.
The compose emits a `sdr_derive` progress phase (`_render_phase_for` maps the
`deriving SDR rendition` log line); in `both` mode render.js prints one output
path per stdout line (master first) and the serve status route surfaces
`outputPaths[]` alongside the first-line `outputPath`. Thumbnails are embedded in every emitted file.

`--sdr-curve <id>` selects the curve from the `looks.json` registry
(`natural1` default, `vivid1` for the richer Montaj Vivid look,
`vivid1-neutral` for Vivid with restrained brights). It affects the EXPORT
only; preview and proxies always use the default, so an export without
`--sdr-curve` matches the preview. The editor's RenderModal
surfaces all of this for HDR projects (export choice + an Advanced curve
picker with per-project `sample_frame` thumbnails and an honesty line about
preview/export parity); SDR projects keep the zero-friction fire-on-mount
render. `sample_frame` accepts the same curve via its optional `sdr-curve`
param.

---

## File layout

```
<project>/
└── render/
    ├── segments/           Puppeteer FFV1/MKV files + composed segment files
    │   ├── <id>-chunk-0.mkv    (Puppeteer renders)
    │   ├── seg-000.mp4         (composed segments, cleaned unless MONTAJ_KEEP_SEGMENTS=1)
    │   └── ...
    └── final.mp4           Final output
```

---

## Carousel Rendering

Carousel projects use `render/render-carousel.js` instead of the video pipeline. Puppeteer screenshots each slide at the project's native resolution and writes `slide_NN.png` + `manifest.json` into `<project>/render/`.

### High-DPI output (`--scale`)

Pass `--scale N` (where N is `1`, `2`, or `3`) to rasterize slides at N× the base resolution. **Default is `2`** — slides export at 2× device pixels (e.g. portrait 1080×1350 → 2160×2700) so they stay crisp on desktop/Retina without any flag. Pass `--scale 1` for design-resolution (1×) output. This default applies end-to-end, including the auto-render triggered when a project reaches `status: final`.

- `node render/render-carousel.js --project-json project.json` — 2× by default
- `montaj render` — carousel projects render at 2×; `--scale 1` opts back to 1×; flag is silently ignored for video projects.
- `POST /api/projects/{id}/render` — 2× by default; `?scale=1` for 1×. Carousel projects only.

The design canvas and overlay coordinates are unchanged; only the output PNG pixel dimensions scale.

### PDF (`--pdf`)

`render-carousel.js --pdf` (and `montaj render --pdf`) also writes `render/carousel.pdf`: one page per slide, each page the slide PNG itself at the design size in points. The manifest gets `pdf: "carousel.pdf"`, or `null` when a slide failed or the PDF could not be written (a warning, never a failed run). A render without `--pdf` removes any earlier `carousel.pdf`. Serve always passes `--pdf` for carousels (including the auto-render on `final`); download it with `GET /api/projects/{id}/render-pdf`.

### Manifest fields added by `--scale`

The render manifest gains two top-level fields (`outputResolution`, `scale`) and each `slides[i]` entry exposes both `designWidth`/`designHeight` (always design coords) and `width`/`height` (actual PNG pixel dims). At `scale=1` the two pairs are identical; at the default `scale=2` `width`/`height` are double the design coords.

### Chart system overlays

Three chart system overlays ship for carousel slides: `bar-chart`, `line-chart`, `pie-chart`. SVG-rendered (Recharts); operators add them via the system-overlay catalog like `static-text`. See the canonical render docs for details.

For video, `synced-chart` is a line chart (up to 3 lines) that draws itself in time with the item: each point is `[t, y]` with `t` in seconds from the item's start. It is hand-drawn SVG and a pure function of the frame, with no Recharts, so the preview, the export and `sample_frame` draw it identically. Its props are in `templates/overlays/synced-chart/synced-chart.json` and `skills/write-overlay/SKILL.md`.

---

## Known failure modes

| Error | Cause | Fix |
|-------|-------|-----|
| `Runtime.callFunctionOn timed out` | Browser memory-saturated after many segments | Browser recycles every 5 jobs; reduce `--workers` if still failing |
| `Network.enable timed out` | Chromium failed to launch (memory pressure) | Reduce `--workers`; increase `protocolTimeout` in `renderer.js` |
| `Unknown-sized element` / `Slice pointer chain broken` | Default MKV Cluster EBML unknown-size encoding under concurrent decode | Fixed by `-cluster_size_limit 2000000` in the MKV muxer (Puppeteer segment encoding) |
| Clips trimmed short at cut points | Sparse keyframes caused seek overshoot | Fixed by normalize pre-pass (keyframes every 1s) + `-t duration` in segment encoder |
| Mixed HDR/SDR in compose causes color shifts | HDR and SDR sources with different pixel formats, color spaces, or transfer functions in the same filter graph | Fixed by project-color-space contract — every source is converted to the project's working color space (at intake or per-item in the segment encoder) before composing |
| `no index at the end` / `frame size > 2max_distance and no checksum` / `Invalid data found when processing input` (NUT demux) | NUT muxer fails to write end-of-file seek index for large files; backward timestamp scan hits large frames without checksums, corrupting demuxer state | Fixed by switching Puppeteer segments from NUT to MKV with `-cluster_size_limit 2000000 -reserve_index_space 1000000 -g 1` |
