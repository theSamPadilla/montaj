# Project JSON

> The single format that flows through the entire montaj pipeline. Describes a video edit completely — source clips, trim points, captions, overlays, audio. No media bytes, just data.

---

## States

| State | Who writes it | What's in it |
|-------|--------------|-------------|
| `pending` | `montaj run` or `montaj serve` (on `POST /run`) | Clip paths, editing prompt, workflow name. For `ai_video`, also the pre-seeded `storyboard` stub (raw intake references copied from the upload form). No agent work yet. |
| `storyboard_ready` | agent (for `projectType: "ai_video"` only) | Agent has populated `storyboard.imageRefs[]` with anchors + reference images, written `storyboard.styleAnchor`, and populated `storyboard.scenes[]` with the editorial plan (each with a prompt, duration, and refImages). `tracks[0]` is still empty — real clips only appear after approval + generation. Awaiting user approval before scene videos are generated. |
| `draft` | agent (for `editing`) or agent (for `ai_video` after all scene videos complete) | Trim points, ordering, captions, overlays. Complete edit — for `ai_video`, all `tracks[0]` items have non-empty `src`. |
| `final` | human (via UI) | Reviewed and tweaked. Ready to render. |

The status transition for `ai_video` is: `pending → storyboard_ready → draft → final`. For all other project types it remains `pending → draft → final`.

The agent writes project.json as it works — every write pushes to the browser via SSE.

---

## Top-level shape

```json
{
  "version": "0.2",
  "id": "a1b2c3d4-e5f6-...",
  "status": "pending | draft | final",
  "name": "Wedding BTS",
  "workflow": "tight-reel",
  "editingPrompt": "tight cuts, remove filler, 9:16 for Reels",
  "settings": { ... },
  "tracks": [ ... ],
  "captions": { ... },
  "audio": { ... }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `version` | string | Schema version — `"0.2"` |
| `id` | string | UUID v4. Stable unique identifier for this project. Never changes. |
| `status` | string | Pipeline state: `pending`, `storyboard_ready`, `draft`, `final` |
| `projectType` | string | Inherited from the workflow's `project_type` at init time. One of `"editing"`, `"ai_video"`, `"carousel"`, `"broll"`, `"3d"`. Default: `"editing"`. Never changes after creation, except that serve reads a retired shape as its current one (`lib/project_migrate.py`: `"music_video"`, the retired Lyric video, reads as `"editing"`; an `"editing"` or untyped project from a 3D template, `workflow` model-3d or toy-world-3d, reads as `"3d"`) and writes it at the next open or save. |
| `name` | string \| null | Human-readable label set at init time. Optional. Does not need to be unique. |
| `workflow` | string | Workflow used to produce this edit |
| `editingPrompt` | string | The free-form prompt passed in |
| `settings` | object | Output resolution, fps, brand kit |
| `tracks` | array | Array of track objects (`{id, items, volume?, muted?, enabled?}`); a legacy array-of-arrays shape is also still read everywhere. `tracks[0]` is the primary footage track. `tracks[1+]` are overlay tracks. Higher-index tracks render on top. `tracks[0]` may have an empty `items` array for animation-only projects. See [tracks](#tracks) below. |
| `captions` | object | Caption configuration. Always rendered topmost, above all tracks. |
| `markers` | array | Optional. Operator markers dropped with `M` in the editor — `{id, t, label}`, kept sorted by `t`. Editing aid only: never rendered into output. Surfaced to agents through the context endpoint. See [markers](#markers). |
| `notes` | array | Optional. Private operator notes. A video project holds time notes added with `N` in the editor, `{id, t, tEnd?, text, done?}`, kept sorted by `t`; a carousel project holds slide notes, `{id, slideId, x?, y?, text, done?}`. Never rendered into output and never shown to reviewers. See [notes](#notes). |
| `audio` | object | Music and ducking config |
| `derivedFrom` | string | Optional. Set on clip projects fanned out from a source by the `clips` workflow; the source project's id. |
| `cleanCut` | object | Optional. Written by the `cut` step when it applies a plan, in the same write as the cut: `{at, maxPause, stepVersion, mode, kept, removed, duration, tracksRev, planStamp, planHash}`. While it is there, planning a `cut` answers `already-cut` unless `recut` is passed. A later edit leaves it in place, so it can then be out of date: `tracksRev` (the revision of the tracks it wrote) tells, and `cut` reports `changedSince`. `planStamp` and `planHash` identify the plan it applied (its stamp, and a hash of its text), so the same plan is not applied twice. |

---

## Settings

```json
{
  "settings": {
    "resolution": [1080, 1920],
    "fps": 30,
    "brandKit": "default",
    "normalize": "eager"
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `resolution` | number[2] | Output resolution `[width, height]` in pixels. |
| `fps` | number | Output frame rate. |
| `resolutionSource` | string | Optional. Where `resolution` came from: `"explicit"` (`--resolution` at init, or a later save that changed it), `"footage"` (the clips' most common display size), or `"default"` (the aspect's default canvas, for a project created without footage). See *Canvas and frame rate from the first footage* below. |
| `aspectSource` | string | Optional. Whether the canvas's aspect was chosen at create: `"explicit"` (`--aspect-ratio` or `--resolution` at init) or `"default"` (neither). Read only while `resolutionSource` is `"default"`: a default aspect turns to the first footage's orientation, a chosen one is kept. See *Canvas and frame rate from the first footage* below. |
| `colorSpaceSource` | string | Optional. Who chose `colorSpace`: `"auto"` (init picked it from the footage) or `"explicit"` (`--color-space` at init, or a later save that changed it). A project with no marker counts as `"auto"`. An `"auto"` HDR project exports SDR when no video that is on screen is HDR (a clip used only for its voice, covered by an opaque scene or card, or outside the export). Its SDR clips are then read from the files they came as, never from their conversion into the HDR space; an `"explicit"` choice is never overridden. |
| `fpsSource` | string | Optional. Where `fps` came from, with the same three values: `"footage"` (the first probed clip's frame rate), `"default"` (a project created without footage, which starts at 60), or `"explicit"` (a later save that changed `fps`; init has no fps flag). |
| `brandKit` | string | Brand kit name. |
| `normalize` | string | Source normalization strategy. `"eager"` (default) — re-encodes the full source to a dense-keyframe, conformant file at import time. `"lazy"` — skips full-source normalization; instead each clip's `[inPoint, outPoint]` window is normalized on demand and cached as `normalizedSrc` on the track item. The `clips` workflow imports with `lazy` so large sources are not re-encoded up front. |

### Canvas and frame rate from the first footage

`project/init.py` writes `resolutionSource`, `aspectSource` and `fpsSource` on video projects (never on carousels). A project created with clips gets `"footage"` for both (or `"explicit"` for a `--resolution`). A project created without footage gets `"default"`: the aspect's default canvas and 60 fps. `aspectSource` is `"explicit"` when `--aspect-ratio` or `--resolution` was given, else `"default"`.

While a marker is `"default"`, serve heals it once, on `GET /projects/{id}` and after a `PUT /projects/{id}` that carries `tracks` or `sources` (`ensure_source_dims` in `serve/routes/projects.py`, with the shared rules in `lib/canvas.py`):

- **Canvas.** Once a video item carries `sourceWidth`/`sourceHeight` (backfilled by the same pass when missing), `resolution` becomes the most common footage size, in track order, first appearance winning a tie, as init does. Footage of another aspect (more than 1% apart) keeps the canvas's aspect, scaled so its short side equals the footage's: a 9:16 canvas with 3840x2160 footage becomes 2160x3840. When `aspectSource` is `"default"` (nobody chose the aspect), the canvas first turns to the footage's orientation, so a default 16:9 canvas with 2160x3840 footage becomes 2160x3840; a chosen aspect, a square canvas or square footage is never turned, and a project without `aspectSource` keeps its aspect as before.
- **Frame rate.** `fps` becomes the first probeable clip's frame rate, in track order. A failed probe changes nothing, so a later open retries.
- Each marker becomes `"footage"` in the same write, and that setting never changes again. The two markers are independent.

**An explicit value always wins.** A `PUT` whose `settings.resolution` or `settings.fps` differs from the stored value sets that marker to `"explicit"`, and no heal touches it after that. A `PUT` whose `settings` leaves a marker out (`aspectSource` included) keeps the stored one. Projects made before these markers existed have neither and are never changed.

---

## tracks

Each entry in `tracks` is a track object:

```json
"tracks": [
  { "id": "trk-0", "items": [ /* video items */ ] },
  { "id": "trk-1", "items": [ /* overlay items */ ], "volume": 0.8, "muted": false, "enabled": true }
]
```

`tracks[0]` is the primary track (source footage). `tracks[1+]` are overlay tracks. Track order is meaningful, and it sets the stack: every track holding a video item draws below every other track, the tracks in each group stack in index order (a higher index on top), and within one track its clips (videos, images) draw before its overlays. The editor preview, `sample_frame` and the export all use this one rule (timeline-core `trackLayerPositions`), so an image-only track listed below a video track draws over that video, and an image track above an overlay track draws over the overlay.

### Track object fields

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Stable track identifier. Assigned when a legacy project is migrated (rule below) or when a drag creates a new track in the editor; never reused within a project. |
| `items` | array | The track's timeline items — same item shapes as before: `type: "video"` on `tracks[0]`, `overlay`/`image`/`video` on `tracks[1+]`. See [Overlay track items](#overlay-track-items) below. |
| `volume` | number | Optional. Gain for the track's audio. Absent = unity (1.0). |
| `muted` | boolean | Optional. Absent or `false` = audible. |
| `enabled` | boolean | Optional. Absent or `true` = the track renders. |

`volume`/`muted`/`enabled` carry a setting that belongs to the TRACK rather than to one clip on it, and the track rail (the mute button, skip toggle, and volume gear on a track's sidebar) reads and writes them. `volume` scales every item's audio on that track — it multiplies against each item's own `volume` rather than replacing it, so balancing two clips against each other survives turning the whole track down. `muted` silences the track's audio without touching the clip volumes underneath; un-muting restores them. `enabled: false` skips the track entirely — it renders in neither preview nor final render, and its items are excluded when the render pipeline computes the project's total duration. They are unrelated to the per-clip `item.muted`/`item.volume` fields on individual `tracks[1+]` video items (below) and to `audio.tracks[].muted`/`.volume`, both of which render and preview already honor independently. A track carrying none of the three optional fields behaves exactly as it always has.

### Legacy shape and the both-shapes contract

Before this, `tracks` was a bare array of arrays — `[[item, item], [item]]` — with no place to hang a track-level setting. Both shapes are read everywhere in the codebase today. A project converts to the object shape the first time it's opened in the editor, riding the existing lazy on-open pass — there is no separate migration command or button. A project that's never opened keeps rendering and editing correctly as-is: the CLI and the render pipeline read both shapes directly, without requiring a migration.

When a legacy track is converted, its `id` is generated as `trk-<index>`; a collision with an id already present elsewhere in the project is resolved by appending `-2`, `-3`, … A project already in object form is returned unchanged by the conversion (same object, same ids) — converting is idempotent, and a converged project triggers no extra write.

**Read or write tracks through the shared accessors, never `project.tracks` directly** — they absorb the shape difference so callers don't have to:

- Python: `normalize_tracks`, `track_items`, `replace_track_items` in `lib/project_tracks.py`
- Render pipeline (Node): `normalizeTracks`, `trackItems` in `montaj_assets/render/project-tracks.js`
- Editor (TypeScript): `normalizeTracks`, `trackItems`, `mapTrackItems` in `montaj_assets/editor/src/video/timeline/timeline-model.ts`

The three are kept in lock-step by convention: the same input produces the same ids and the same structure from any of them. `engine/validate.py` accepts both shapes on read.

### Track conventions

| Property | Rule |
|----------|------|
| **Primary track** | `tracks[0]` — always. Its `items` contain the main footage clips (`type: "video"`). |
| **Z-order** | Tracks holding a plain video item (not a `remove_bg` cut-out, which stacks like an image; `tracks[0]` is the exception and always counts as video) draw below all others; within each group, index order (higher on top); within a track, clips before overlays. One rule for the preview, `sample_frame` and the export (timeline-core `trackLayerPositions`). |
| **Primary audio** | Non-muted items in `tracks[0]`'s `items` provide the primary audio mix. |
| **Transcript source** | Whisper runs against `tracks[0]` audio. |
| **Canvas projects** | `tracks[0].items` is `[]` for animation-only projects. Duration is inferred from max `end` across all overlay tracks. |

### Primary track (`tracks[0]`)

Items in `tracks[0].items` are always `type: "video"`. They have explicit `start`/`end` positions on the output timeline. Gaps between items render as black + silence.

```json
"tracks": [
  {
    "id": "trk-0",
    "items": [
      {
        "id": "clip-1",
        "type": "video",
        "src": "./footage/take1.mp4",
        "start": 0.0,
        "end": 5.8,
        "inPoint": 2.5,
        "outPoint": 8.3,
        "transition": { "type": "crossfade", "duration": 0.3 }
      },
      {
        "id": "clip-2",
        "type": "video",
        "src": "./footage/take2.mp4",
        "start": 5.8,
        "end": 17.9,
        "inPoint": 0.0,
        "outPoint": 12.1
      }
    ]
  }
]
```

**Speech as text.** Nothing about it is stored in the project. `speech_text` derives the text from each source's words JSON sidecar, the speech track's items and the audio, and `speech_edit` applies an edited copy back as ordinary changes to these items and the layers synced to them.

`clip-1`'s `transition` field above is round-tripped but **inert** — nothing
in the editor or the render pipeline reads it. See the `transition` row below
and [Transitions](#transitions) for the mechanism that actually blends two
overlapping clips.

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique identifier |
| `type` | string | Always `"video"` for primary track items |
| `src` | string | Local file path — always local, never a URL |
| `start` | number | Output timeline position — when this clip starts (seconds) |
| `end` | number | Output timeline position — when this clip ends (seconds). `end - start` must equal `outPoint - inPoint`. |
| `inPoint` | number | Start time in the source file (seconds). Set by clean/trim steps. |
| `outPoint` | number | End time in the source file (seconds). Set by clean/trim steps. |
| `transition` | object | **Dead — nothing reads this field.** Round-tripped for backward compatibility only; a project written years ago may still carry it. It described the shape of a per-clip transition, but a real crossfade mechanism now exists and does not use it — see [Transitions](#transitions) below for what actually drives a blend between two overlapping clips. |
| `sourceCrop` | object | Optional. `{x, y, w, h}` as fractions of the source's DISPLAY dimensions — rotation-corrected, not the coded/stored dimensions (`[0, 1]`). Defines the visible region for vertical reframing (e.g. auto-reframe from landscape to portrait). All four keys required when present. A `tracks[0]` image takes `sourceCrop` too, cropped before its fit, with no stored size needed. |
| `sourceWidth` | number | Optional. The source's DISPLAY pixel width (post-rotation) — required for `sourceCrop` to render correctly. Written by the `montaj/reframe` step; a raw `probe` reports CODED dimensions instead (e.g. a rotated iPhone clip codes 1920x1080 but displays 1080x1920), and using those here crops the wrong axis. `engine/validate.py` rejects a `sourceCrop`ped or crop-keyframed video whose recorded dims disagree with the source's real display dimensions. |
| `sourceHeight` | number | Optional. The source's DISPLAY pixel height (post-rotation) — see `sourceWidth` above; same source, same validation. |
| `normalizedSrc` | string | Optional. Path to a per-window normalized cache produced by `montaj step normalize_window`. Covers exactly `[inPoint, outPoint]` of the original source — dense-keyframe, conformant. Render and preview prefer `normalizedSrc` over `src` when present; `src` always stays the original file. `inPoint`/`outPoint` remain original-source timestamps; the render engine rebases them automatically when reading from the cache (cache always starts at 0). Written by the `clips` workflow under `settings.normalize: "lazy"`. `normalizedSrc` also holds a full-source colour conversion of an SDR `src` into an HDR project, with `normalizedInPoint: 0`. |
| `normalizeInBackground` | boolean | Optional, written by serve. `true` on a clip added with `POST /api/projects/{id}/sources` while its conversion to the project's color space waits or runs: `src` is still the file as it came. When the conversion is done, `src` moves onto the converted file in `sources` and on every item that plays the clip (an SDR clip in an HDR project keeps `src` and gets `normalizedSrc`), and the key goes. It goes too when the conversion fails, unless the disk had no room for it: then it stays, and the clip is converted when the project is opened with more room. An export meanwhile reads the original and converts only the parts it shows, or waits for the conversion (`docs/RENDER.md`, *Normalize pre-pass*); once the key has gone without a converted file, it converts the clip itself. `remove_bg`, `kinovi_generate` (`ref-video`) and `export_editor`, whose results keep the picture, wait for the converted file. So find an added clip by its `id`, not by the `src` it was added with. A project with `settings.normalize` set has the clip converted before it is added, and never gets the key. |
| `proxySrc` | string | Optional. Path to a full-source, all-intra 720p H.264+Opus editing proxy for instant-scrub preview. Always covers the whole original file — never a window, no `proxyInPoint` — so one proxy can serve every clip that shares a lazy source. **Preview-only: render never reads this field.** Preview's src precedence is `nobg_preview_src ?? proxySrc ?? normalizedSrc ?? src` — the proxy sits after `nobg_preview_src` deliberately, since an opaque proxy ahead of it would resurrect a removed background in preview while render still composites alpha. The filename carries a look-version tag (`<stem>_proxy_<LOOK>.mp4`); `LOOK` is the current master look from `montaj_assets/luts/looks.json` (`lib/look.py`'s `MASTER_LOOK`, currently `"natural1"`) — bumping the manifest's `masterLook` invalidates every existing proxy by construction, since the freshness check (`mtime(proxy) >= mtime(src)`) sees a different filename and treats it as absent. Written by `project/init.py` at import, best-effort (a failed encode just leaves the item without `proxySrc`; the editor falls back to playing `src`/`normalizedSrc`), or via `POST /api/proxy` for backfill. |
| `muted` | boolean | Optional. When `true`, this clip's audio is suppressed in both preview and final render. Default: `false`. ORed with the track's own `muted` (above) — either one silences the clip. |
| `volume` | number | Optional. Gain for this clip's audio, `0.0`–`2.0`. Default `1.0`. Multiplies with the track's own `volume` (above) rather than replacing it. |
| `speed` | number | Optional. Playback speed, `0.25`–`4`. Default `1.0`. Pitch-corrected in both preview and final render — audio plays at the new speed without a pitch shift. Speeding a clip up shortens its `end - start` on the timeline; slowing it down lengthens it. |

**Transition types (historical, unused):** `cut` (default), `crossfade`,
`flash-white`, `flash-black` — the values the dead `transition.type` field
above would take if anything read it. Nothing does; see
[Transitions](#transitions).

**Duration formula:**
```
totalDuration = max(item.end) across all items in all tracks
```

### Overlay tracks (`tracks[1+]`)

An overlay track's `items` array holds the same item types as before: `overlay`, `image`, and `video`. See the field reference below.

---

## Overlay track items

All timed graphical elements live in `tracks[1+]`'s `items` arrays. Each track is one spatial z-level; items on higher-index tracks render on top. Three item types are supported: `overlay`, `image`, and `video`.

### `type: "overlay"` — JSX component layer

```json
{
  "id": "hook",
  "type": "overlay",
  "src": "./overlays/hook.jsx",
  "start": 0.0,
  "end": 3.5,
  "props": { "text": "Watch this" },
  "offsetX": 0,
  "offsetY": 0,
  "scale": 1,
  "opacity": 1.0,
  "opaque": false
}
```

### `type: "image"` — static image layer (no JSX required)

```json
{
  "id": "logo",
  "type": "image",
  "src": "./assets/logo.png",
  "start": 0.0,
  "end": 120.0,
  "offsetX": 0.82,
  "offsetY": 0.04,
  "scale": 0.12,
  "opacity": 1.0
}
```

### `type: "video"` — video layer (with optional background removal)

```json
{
  "id": "presenter",
  "type": "video",
  "src": "./assets/presenter.mp4",
  "remove_bg": true,
  "nobg_src": "./assets/presenter_nobg.mov",
  "nobg_preview_src": "./assets/presenter_nobg_preview.webm",
  "muted": false,
  "start": 0.0,
  "end": 120.0,
  "inPoint": 5.0,
  "outPoint": 25.0,
  "offsetX": 0.6,
  "offsetY": 0.65,
  "scale": 0.35,
  "opacity": 1.0
}
```

### Field reference

| Field | Type | Types | Description |
|-------|------|-------|-------------|
| `id` | string | all | Unique identifier |
| `type` | string | all | `"overlay"`, `"image"`, or `"video"` |
| `src` | string | all | Path to JSX file, image, or video — relative to project.json |
| `start` / `end` | number | all | Timestamps in output video (seconds) |
| `offsetX` | number | all | Horizontal offset as % of frame width |
| `offsetY` | number | all | Vertical offset as % of frame height |
| `scale` | number | all | Size multiplier from center |
| `rotation` | number | all | Clockwise rotation in degrees. Optional; default 0. Any finite number — values outside [0,360) are normalized at render. |
| `opacity` | number | all | Opacity 0.0–1.0 (default 1.0). Applied at compose time. On an `image` or `video` item it can be keyframed (prop `opacity`) and is sampled per frame at render — see "Clip opacity" below. An overlapping OVERLAY pair may carry editor-derived `opacity` *keyframes* that dissolve between the two — see [Transitions](#transitions) below. |
| `fit` | string | image, video | `cover`, `contain` or `fill`: how the image or video, or its `sourceCrop`, fills its box. Default `cover` for an image, `contain` for a video. An image whose crop is keyframed always covers; a video's `fill` covers then. |
| `sourceCrop` | object | image, video | `{x, y, w, h}`, fractions in `[0, 1]` of the source as DISPLAYED (EXIF or rotation applied). An image is cropped before its `fit` and needs no stored size; a video needs `sourceWidth`/`sourceHeight` (see the tracks[0] table). Both can be keyframed (`cropX`/`cropY`/`cropW`/`cropH`): see "Crop keyframes". |
| `keyframes` | array | all | Animate `offsetX`/`offsetY`/`scale`/`scaleX`/`scaleY`/`rotation`/`opacity` over the item's own lifetime. An image or a video also takes the mask props `maskX`/`maskY`/`maskW`/`maskH`/`maskRotation`/`maskFeather` (each overrides the matching `mask` field; a save refuses one on an item with no `mask`), and `maskPoints` on a `path` mask (each point's `value` is a list of `[x, y]` pairs, as many as `mask.points`, morphing point by point). An image or a video also takes `cropX`/`cropY`/`cropW`/`cropH`, its source crop: see "Crop keyframes". |
| `mask` | object | image, video | Optional shape that hides part of the clip: `{shape, x, y, w, h, rotation, radius, feather, invert, enabled}`. `shape` is required: `ellipse`, `rect`, `wipe` or `path`. A `path` also needs `points`, 3 to 64 `[x, y]` pairs from 0 to 1 of the mask's own box (`x`, `y`, `w`, `h`, `rotation` place it), and takes `smooth: true` for a closed curve through them. `x`,`y` (default 0.5) are the centre, or for a wipe a point on the edge; `w`,`h` (default 0.5, > 0) are the diameters or sides; `rotation` is degrees clockwise (default 0); `radius` rounds a rect, 0-1 of half its shorter side; `feather` is the width of the soft band centred on the edge (half inside, half outside), 0-1 of the box's shorter side, drawn as a Gaussian blur with sigma a quarter of that width; `invert` swaps inside and outside; `enabled` (default true) set to false hides the mask and keeps its settings (its tracks do nothing while it is off). All fractions of the clip's own box before rotation (the image's fitted box, the video's padded box). A wipe shows the side where `(px-x)*cos(r)+(py-y)*sin(r) <= 0`, so the left at rotation 0. Overlays refuse it. |
| `blendMode` | string | image, video | Optional: `normal`, `screen`, `multiply`, `add`, `lighten`, `darken`, `overlay`; absent is `normal`. Blends the clip with what is beneath it; pixels outside the clip are untouched. Overlays refuse it. |
| `blur` | number | image, video | Optional Gaussian blur over the clip's picture: its standard deviation in pixels of the 1080-short-edge design canvas (scaled to the output, so it looks the same at 1080x1920 and 2160x3840), 0 to 200; absent or 0 is sharp. Static, not keyframable. The fitted picture is blurred before its box is padded, averaging only its own pixels, so its edges stay opaque (a blurred clip filling the frame never gets dark or see-through edges) and its own transparency is kept. E.g. a landscape clip behind a card of itself: `"scale": 3.2, "blur": 40`. Its meaning and range follow `blurType`: a sigma (0 to 200) for `uniform` and `linear`, the sweep in degrees (0 to 180) for `spin`, percent (0 to 200) for `zoom`. Overlays refuse it. |
| `blurType` | string | image, video | Optional: `uniform` (the default when absent) blurs every way alike; `linear` blurs along `blurAngle` only, `blur` the sigma along it; `spin` turns about and `zoom` streaks out from (`blurX`, `blurY`): the average of copies of the picture turned across `blur` degrees (centred on each pixel) or scaled from 1 / (1 + `blur`/200) to 1 + `blur`/200, Gaussian-weighted so the streaks' ends are soft, averaging only the picture's own pixels (its edges stay opaque; where almost nothing of the average lands on the picture, at the far corners of a wide spin, the sharp picture shows). Drawn in the export, `sample_frame` and the preview alike. Static. Overlays refuse it. |
| `blurAngle` | number | image, video | Optional, linear only: the blur's direction in degrees. 0 is horizontal streaks (along x), positive turns it clockwise on screen as `rotation` does, taken mod 180; default 0. On the clip's own picture, so it turns with the clip's rotation. Static. Overlays refuse it. |
| `blurX`, `blurY` | number | image, video | Optional, spin and zoom only: the centre, fractions of the clip's box as a mask's `x`, `y` (0 the left or top edge, 0.5 the centre, the default; from -10 to 10). Static. Overlays refuse them. |
| `props` | object | overlay | Arbitrary props passed to the JSX component |
| `opaque` | boolean | overlay | When `true`, render engine skips alpha — JSX controls full frame. Only over the whole canvas (scale 1, no offset or rotation, no keyframes other than `opacity`); a scaled or moved opaque overlay leaves the footage drawn |
| `googleFonts` | array | overlay | Google Font names to load before rendering |
| `remove_bg` | boolean | video | Marks this item as background-removed. `src` stays as the original (used for browser preview). Render uses `nobg_src` when present. |
| `nobg_src` | string | video | Path to the ProRes 4444 `.mov` with alpha channel produced by the `remove_bg` step. Used at final render time. |
| `nobg_preview_src` | string | video | Path to the VP9 WebM with alpha produced by the `remove_bg` step. Used in the browser preview player (Chrome supports VP9 alpha; ProRes does not play in browsers). |
| `proxySrc` | string | video | Full-source, all-intra 720p H.264+Opus editing proxy — same field and same rules as `tracks[0]`'s `proxySrc` above. `OverlayItemsLayer` adopts it at `nobg_preview_src ?? proxySrc ?? src` (this track type has no `normalizedSrc` tier); render never reads it. |
| `muted` | boolean | video | When `true`, audio from this video item is suppressed in both preview and final render. Default: `false`. |
| `inPoint` | number | video | Trim start in the source video file (seconds) |
| `outPoint` | number | video | Trim end in the source video file (seconds) |

### Overlay keyframes

Any `overlay` item may carry a `keyframes` array to animate `offsetX`,
`offsetY`, `scale`, `rotation`, and `opacity` over its own lifetime, instead
of holding them fixed for the item's whole `start`–`end` window. One entry
per animated property:

```json
"keyframes": [
  { "prop": "offsetX", "points": [{ "t": 0, "value": -20 }, { "t": 1.5, "value": 20, "easing": "ease-out" }] },
  { "prop": "opacity",  "points": [{ "t": 0, "value": 0, "easing": "hold" }, { "t": 0.5, "value": 1 }] }
]
```

| Field | Type | Description |
|-------|------|-------------|
| `prop` | string | One of `offsetX`, `offsetY`, `scale`, `rotation`, `opacity` |
| `points` | array | Ascending by `t`, no duplicate `t` |
| `points[].t` | number | Item-relative seconds — `0` is this overlay's own `start`, not the project timeline |
| `points[].value` | number | The property's value at `t`, same units as the static field of the same name |
| `points[].easing` | string | How the segment **leaving** this keyframe is shaped (outgoing, not incoming). Absent or unrecognized = `linear`. Ignored on the last point of a track — it has no outgoing segment. One of `linear`, `ease`, `ease-in`, `ease-out`, `ease-in-out`, `hold` |

`hold` is step-end: the value stays at this keyframe's own value until the
*next* keyframe's own `t`, then jumps — it does not ease toward the next
value at all.

A property with no track (or an item with no `keyframes` at all) keeps
reading its static field exactly as before; a track is only consulted for the
props it names. Before an animated property's first keyframe or after its
last, the value clamps to that endpoint rather than extrapolating.

**Which kinds animate.** `overlay`, `image` and
`video` items all animate `offsetX`, `offsetY`, `scale`/`scaleX`/`scaleY` and
`rotation`, in the editor preview and in the rendered export alike (clips also animate `opacity`, below). Overlays get
that from the per-frame Puppeteer capture they already went through; clips get it
from the renderer compiling each curve into a time-varying ffmpeg filter
expression (`render/encode-segment.js`, `animatedGeometry`).

**Clip opacity.** An `opacity` track on an `image` or `video` item animates in the
render and in the editor preview. ffmpeg's `colorchannelmixer` takes no expression
for `aa`, so the renderer samples the curve per frame (`render/item-opacity.js`) and
feeds the values to the filter with `sendcmd`. The editor writes the track like any
other, and the Export dialog's still frame samples it too.

**[Transitions](#transitions) below are separate.** A crossfade between two
overlapping clips is not an `opacity` keyframe track: it is a structural blend,
computed from the pair's overlap span and never written as data.

### Masks and blend modes

`mask`, `blendMode` and `blur` with `blurType`, `blurAngle`, `blurX`, `blurY` (field table above) apply to `image` and `video` items. The
mask geometry is shared (`timeline-core/src/mask.js`): the renderer rasterizes the
same polygon the editor preview draws. A mask track (`maskX` and the rest) overrides
the matching `mask` field per frame. Save names the bad field when a value is out of
range (a blur's amount by its type), and refuses `mask`, `blendMode` and the blur fields on an overlay.

**NLE exports carry less.** The FCPXML, XMEML and After Effects exports read the
static `opacity` only: opacity keyframes, masks, blend modes and blurs are
dropped, each with a marker on its clip and a warning.

### Crop keyframes

An `image` or `video` item may animate its source crop, pan and zoom inside
its box, with four more `keyframes` tracks:

- `cropX`, `cropY`: the crop's top-left corner, in `[0, 1]`.
- `cropW`, `cropH`: the crop's size, in `(0, 1]`.

A prop with no track falls back to the static `sourceCrop`, then to the full
frame. Overlay items cannot take crop tracks: `validate` rejects them. An image
whose crop is keyframed always covers its box; a video keeps its own fit
(`contain` shows the whole crop rect, `fill` covers).

An image keys all four at the same times with the same easing (the editor
does), so the rect keeps its shape. A video must:

- carry `sourceWidth` and `sourceHeight` (both `> 0`), since its crop is in
  fractions of the displayed source and the export needs the pixels;
- key `cropW` and `cropH` together, at the same times, with the same easing on
  each point. Only then does linear interpolation of `w` and `h` keep `w/h`
  constant between keys;
- keep one pixel aspect: `w * sourceWidth / (h * sourceHeight)` at every key
  must be within 1% of the first key's. The export draws the whole animation
  at one pixel aspect, so the crop pans and zooms but never changes shape.
  The error names the two keyframes that disagree.

`cropX` and `cropY` may be keyed on their own times.

```json
{
  "type": "video", "sourceWidth": 1920, "sourceHeight": 1080,
  "keyframes": [
    { "prop": "cropX", "points": [{ "t": 0, "value": 0.1, "easing": "ease-in-out" }, { "t": 4, "value": 0.5 }] },
    { "prop": "cropY", "points": [{ "t": 0, "value": 0, "easing": "ease-in-out" }, { "t": 4, "value": 0.4 }] },
    { "prop": "cropW", "points": [{ "t": 0, "value": 0.5, "easing": "ease-in-out" }, { "t": 4, "value": 0.25 }] },
    { "prop": "cropH", "points": [{ "t": 0, "value": 1, "easing": "ease-in-out" }, { "t": 4, "value": 0.5 }] }
  ]
}
```

(`0.5 * 1920 / (1 * 1080)` and `0.25 * 1920 / (0.5 * 1080)` are both 0.889.)
An image takes the same four tracks without the size fields or the aspect rule.

### Transitions

Two neighbouring items on the same track — either `tracks[0]` or an overlay
track — may partially overlap: the incoming item starts before the outgoing
one ends. Where the overlap is legal, that overlap **is** the transition: the
render and the editor's preview both dissolve from one item to the other
across the shared span, from the same blend factor. An overlap of 1 ms or
less (`@bycrux/timeline-core`'s `TRANSITION_EPSILON_S`) is not a transition:
the two items only touch, and hard-cut.

**The bounded-overlap rule.** A partial overlap between two neighbours is
always legal. Two shapes are not, and `engine/validate.py` rejects both under
the error code `visual_track_overlap`:

- **Containment** — one item's span fully swallows the other's, identical
  spans included. There is no "from" and no "to" to blend between; the inner
  item is simply buried.
- **Three or more items live at the same instant.** A transition is a pair.
  A third overlapping item is the authoring mistake this check exists to
  catch — put it on its own track instead.

`tracks[0]` has never enforced the CONTAINMENT check — primary clips have
always been free to overlap that way, with render compositing them in
`itsoffset` order, and that stays true. The THREE-OR-MORE-LIVE check,
however, applies to every track including `tracks[0]`: the resolver
(`@bycrux/timeline-core`'s `transitionPairs`) always pairs CONSECUTIVE
neighbours only, so a third clip live at the same instant as an existing
pair has no honest "from"/"to" to join — the pair model itself breaks, not
just the render's compositing order, so `tracks[0]` gets the same rejection
an overlay track does. To summarize: on `tracks[0]`, an unbounded number of
clips may overlap or nest so long as no more than two are ever live at the
same instant; overlay tracks additionally forbid nesting (containment)
between any two.

**Two mechanisms, because a clip and an overlay can't use the same one.**

- **A clip pair (`tracks[0]`, or `type: "image"`/`"video"` on an overlay
  track) blends structurally, with nothing written to the project file.** The
  resolver (`@bycrux/timeline-core`'s `transitionPairs`/`transitionProgress`)
  derives the blend purely from each pair's overlap span, and both the render
  and the editor's own preview engine read that same factor to composite the
  two frames. No `opacity` field, static or keyframed, is involved at any
  point. (A clip's own `opacity` track is separate and does animate: see
  "Clip opacity" above.)
- **An overlay pair (`tracks[1+]`, `type: "overlay"` items) gets real,
  editable `opacity` keyframes.** The editor writes complementary keyframe
  tracks across the overlap — the outgoing item fading `1 → 0`, the incoming
  one `0 → 1` — each marked `"origin": "crossfade"` on its `KeyframeTrack`
  (see [Overlay keyframes](#overlay-keyframes) above for the track shape).
  The operator can edit a derived curve like any other keyframe curve; the
  moment it is edited by hand it stops carrying that marker, and from then on
  the editor never rewrites it again — it belongs to the operator. This
  derivation runs in the editor only. A project authored directly — a script,
  an agent — gets no automatic fade: writing two overlapping overlays with no
  `opacity` keyframes produces two items simply drawn on top of each other,
  not a dissolve. To author a crossfade by hand, write the same `1 → 0` /
  `0 → 1` `opacity` keyframe pair the editor would derive.

**A mixed clip/overlay pair is NOT a transition — it hard-cuts.** The
bounded-overlap rule only says a pairwise overlap is *legal*; it does not
promise every legal overlap blends. On an overlay track, a `type: "video"`
or `type: "image"` clip item can partially overlap a `type: "overlay"` item
and pass validation (each item individually satisfies the bounded-overlap
check), but nothing composites a blend between them: `transitionPairs`
(the clip mechanism above) only ever pairs two CLIPS, and the editor's
`opacity`-keyframe derivation (the overlay mechanism above) only ever pairs
two OVERLAYS. Neither mechanism has any notion of the other's item type, and
there is no meaningful way to make them agree — one is a structural frame
blend computed from an overlap span, the other is baked `opacity` keyframe
data on a JSX-rendered layer; there is no shared "blend factor" a clip's
ffmpeg filter and an overlay's Puppeteer capture could both read. A clip and
an overlay that partially overlap on the same track are therefore composited
exactly as an author who wrote no crossfade at all would see: one item
simply appears on top of (or beside) the other, cutting cleanly at each
item's own `start`/`end`, with no dissolve. This is not something
`engine/validate.py` rejects — a hard cut is a safe, unsurprising outcome,
and rejecting a shape that safely degrades would risk breaking projects that
already carry it.

**The HOLD rule.** An overlay marked `opaque: true` covers the whole frame, so
fading it out during a transition would reveal black — not the incoming item
underneath it. When the OUTGOING side of a pair is `opaque`, it holds at full
opacity for the whole transition and only the incoming item fades in over it —
a true dissolve with no dip to black. An `opaque` item fading IN stays
symmetric, since fading it in uncovers nothing.

---

## captions

The `captions` field is a top-level object (not a track). It always renders above all tracks — topmost in the compositing stack.

```json
{
  "captions": {
    "style": "word-by-word",
    "segments": [
      {
        "text": "This is how it works",
        "start": 0.0,
        "end": 2.1,
        "words": [
          { "word": "This",  "start": 0.0, "end": 0.3 },
          { "word": "is",    "start": 0.3, "end": 0.5 },
          { "word": "how",   "start": 0.5, "end": 0.8 },
          { "word": "it",    "start": 0.8, "end": 1.0 },
          { "word": "works", "start": 1.0, "end": 2.1 }
        ]
      }
    ]
  }
}
```

`start` and `end` are timestamps in the **output video** — after trim and concat. The `words` array comes from Whisper and is required for animated styles.

**Segment end is explicit.** Each segment carries its own `end`; the next segment's `start` does NOT imply the previous segment's `end`. The editor's active-segment test is `currentTime >= start && currentTime < end`.

**Caption styles:** `word-by-word`, `pop`, `karaoke`, `subtitle`, `highlight-box`, `outline`, `clean`, `accent`, `plate`, `phrase`

Each style maps to a built-in JSX template served at `GET /api/caption-template/:style`. An unknown style value renders no captions. `words` is optional in the schema but required for the per-word styles: without words, `word-by-word`, `pop` and `accent` draw nothing for that segment, and `karaoke`, `highlight-box`, `outline` and `phrase` fall back to its plain text. A translated segment (see "Translated rows" below) is the exception: it never needs words.

**Per-segment positioning.** Each entry in `segments[]` may carry its own `offsetX`, `offsetY`, and `scale`, letting one segment be moved or resized independently of the rest — e.g. to clear a beat that puts something else (a whiteboard card, a lower-third) at the bottom of the frame. 

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `id` | string | — | Stable identifier for the segment, used for selection in the editor (drag in preview, click in timeline). Optional in hand-authored captions — the editor backfills a `cap-<n>` id for any segment missing one, both on load and after caption regeneration. Ids are minted against those already in use, so a track mixing identified and unidentified segments never gets a duplicate. |
| `lane` | integer | 0 | Which row this segment renders in. Absent means row 0; rows are dense from `0` (no holes) and are read/written through `video/captionLanes.ts` in the editor, never touched directly. Segments in different rows can be simultaneous — **every** active row renders at once, highest lane painting on top. A row is a z-order only, not a vertical offset, so two overlapping rows can visually collide on screen; `offsetX`/`offsetY` per segment (above) is how an author keeps them apart. `Captions.style` stays track-global — one template draws every row, there is no per-row override; text styling can be overridden per segment (see "Per-segment text styling" below), never per row. |
| `offsetX` | number | 0 | Horizontal offset as % of frame width. `0` or absent = the style's default anchor (e.g. `bottom: 18%`, which varies per style). |
| `offsetY` | number | 0 | Vertical offset as % of frame height. `0` or absent = the style's default anchor. |
| `scale` | number | 1 | Visual scale of the whole caption block, about its own centre. This is a CSS transform, not a font-size change: it scales the background box (`subtitle`) and text stroke (`outline`) along with the text, and it does **not** re-wrap the text — a scaled-up caption keeps its original line breaks and can overflow the frame. |
| `color` | string | — | Per-segment override of the base text color, overriding the track-level `color` below for this segment only (the per-style accent colors are overridable too, see "Per-segment text styling" below). Absent = inherit the track-level `color` → the style's own default. Like `offsetX`/`offsetY`/`scale`. |
| `hero` | boolean | false | `accent` style only (PL41; other styles ignore it): draw the segment as a hero block, a stacked block on two staggered lines (the second indented) whose words cut on as they are spoken, instead of running captions of up to three words. |
| `lang` | string | — | Marks a translated segment, with `translationOf`: its language code (`"es"`, `"pt-BR"`). See "Translated rows" below. |
| `translationOf` | string[] | — | The ids of the source segments this translated segment translates. With `lang`, it makes the segment a translation. |

**Per-word `accent`.** An entry in a segment's `words[]` may carry `accent`: `serif`, `sans` or `script`. The `accent` style draws that word with the matching treatment (`serif`: italic serif in `accentColor`; `sans`: the running font in `accentColor`; `script`: white script, consecutive script words forming one line directly above the word after them in a hero, drawn as `serif` inside a running window). The `phrase` style draws `serif` and `script` in its accent face (`accentFontFamily`, `accentFontStyle`, `accentFontWeight` at `accentScale` times the size) and `sans` in the running font, all three in `accentColor`. Other styles ignore it.

**Per-word `color`.** An entry in a segment's `words[]` may carry `color`: a CSS colour, as a hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`), a name (`cyan`, `currentcolor`) or a colour function (`rgb()`, `rgba()`, `hsl()`, `hsla()`, `hwb()`, `lab()`, `lch()`, `oklab()`, `oklch()`, `color()`) holding no `;`, `{` or `}`, or, from a hand edit, `inherit`, `initial`, `unset`, `revert` or `var(--name)` (`validate` refuses anything else; absent, `null` or `""` is none; the `captions` step's own colour params take only the first kinds). Every per-word style draws that word in it, over the segment's `color` and the track's: `word-by-word`, `pop` and `phrase` when the word is up, `accent` on the running words and in a hero, and `karaoke`, `highlight-box`, `outline` and `plate` except while the word is being spoken, when the spoken-word highlight wins. `clean` and `subtitle` draw phrases, not words, and ignore it. The editor keeps it across a text edit on every word whose text did not change (case and punctuation aside, paired in order by a longest common subsequence; a word with no letter or digit, an emoji or a dash, is never paired), and the `captions` step writes it.

**Text-styling fields.** The following optional fields may appear on the top-level `captions` object. They are consumed by the JSX caption templates (browser preview and render).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `fontFamily` | string | style-specific | CSS `font-family` stack for the caption text, e.g. `'"Baloo 2", system-ui, sans-serif'`. Each style keeps its own default when the field is absent — `clean` defaults to Figtree, `accent` defaults to Inter Tight, the other six styles (`word-by-word`, `pop`, `karaoke`, `subtitle`, `highlight-box`, `outline`) default to the system sans stack — so an existing project with no `fontFamily` renders unchanged. |
| `fontWeight` | number \| string | style-specific | CSS `font-weight` value for the caption text. Each style keeps its own default when the field is absent — `clean` and `karaoke` default to 700, `subtitle` to 600, `pop` and `word-by-word` to 800, `highlight-box` and `outline` to 900, `accent` to 700, `phrase` to 600 — so an existing project with no `fontWeight` renders unchanged. |
| `googleFonts` | string[] | — | Google Fonts family specs to fetch for the caption template, e.g. `["Figtree:wght@700"]`. **Travels with `fontFamily`:** setting a family without adding its matching `googleFonts` spec means the font file is never fetched, and the caption renders in the fallback face instead. Paired example: `"fontFamily": "\"Baloo 2\", system-ui, sans-serif"` with `"googleFonts": ["Baloo+2:wght@400;700"]` (note Google's `+` for spaces in the spec). |
| `textTransform` | string | style-specific | CSS `text-transform` value: `uppercase`, `lowercase`, `capitalize`, or `none`. Six styles have no default at all — absent renders in ordinary case. `outline` defaults to `uppercase` (its all-caps stencil look), but only for a segment that has word timestamps; a segment with no `words` array falls back to plain text with no transform applied, default or not. |
| `letterSpacing` | string | style-specific | CSS length, e.g. `0.02em`. `clean` defaults to `0.01em`; `pop` and `word-by-word` default to `-0.02em`; `accent` to `-0.03em`; `phrase` to `-0.01em`; `karaoke`, `subtitle`, `highlight-box`, and `outline` have no default — absent renders with normal spacing. |
| `lineHeight` | number \| string | style-specific | CSS `line-height` value. `clean` defaults to `1.3`, `subtitle` to `1.4`. `highlight-box` defaults to `1.25` and `outline` to `1.15`, but — same caveat as `outline`'s `textTransform` above — only for a segment that has word timestamps; the no-timestamps fallback branch renders with no line-height, default or not. `accent` defaults to `0.76`, `phrase` to `1.18`. `karaoke`, `pop`, and `word-by-word` have no default. |
| `textAlign` | string | `center` | CSS `text-align` value: `left`, `center`, or `right`. Every style centers by default except `phrase`, which defaults to `left` (its block anchors at the aligned side) — so an existing project with no `textAlign` renders unchanged. |
| `plateOpacity` | number | `0.6` | The `plate` style's plate opacity, 0 to 1. Applied to a `#rrggbb` `backgroundColor`; a colour that is not hex (such as `rgba(...)`) carries its own alpha and is used as it is. |
| `platePadding` | number | `14` | The `plate` style's padding in px (the vertical figure; the sides take 1.6 times). |
| `plateRadius` | number | `16` | The `plate` style's corner radius in px. The plate's colour is `backgroundColor` (default `#000000`), and the spoken word takes `accentColor`. |
| `wordFade` | number | `0.1` | The `phrase` style: each word's fade in, in seconds, from its own start (smoothstep). `0` cuts each word on. |
| `accentFontFamily`, `accentFontStyle`, `accentFontWeight`, `accentScale` | string, string, number, number | `"Playfair Display", Georgia, serif`, `italic`, `700`, `1.08` | The `phrase` style's face for `serif` and `script` accent words, at `accentScale` times the size. With no `googleFonts` the export and the preview still load Playfair Display italic 700. (`accent` reads `accentFontFamily` for its serif words too.) |
| `showRule`, `ruleColor`, `ruleWidth`, `ruleLength`, `ruleGap`, `ruleSolid` | boolean, string, number, number, number, number | `true`, the accent colour in force, `4`, `336`, `40`, `0.55` | The `phrase` style's rule above the block: on or off, its colour, thickness, length and gap to the text in px, and the share of its length drawn solid before it fades out. It appears with the first word. |
| `maxWidth`, `insetX`, `insetBottom` | CSS length or px number | `75%`, `6%`, `13%` | The `phrase` style's layout: the block's most width, the inset of its aligned side (left or right; a centred block is centred) and of its bottom, of the frame. |
| `textShadow` | string | `0 2px 12px rgba(0,0,0,0.6)` | The `phrase` style's text shadow (none under dark ink). |

**Per-segment text styling.** Each entry in `segments[]` may also carry any of the text-styling fields above, plus the track's colour fields, as its own override: `fontSize` (number; note the camelCase, unlike the track's legacy `fontsize`), `fontFamily`, `googleFonts`, `fontWeight`, `textTransform`, `letterSpacing`, `lineHeight`, `textAlign`, `accentColor`, `highlightColor`, `activeColor`, `backgroundColor` (and `color`, above). Precedence for each field: the segment's value, else the track's, else the style's own default, so a segment without them renders exactly as before. Each template takes only the fields it already reads from the track (e.g. `pop` has no base `color`, `clean` no accent colour). A segment's `googleFonts` travel with its `fontFamily`, as on the track: the preview and the export fetch the track's specs and every segment's. The editor writes them from the Format tab while "Apply to all" is off, onto exactly the selected captions; with "Apply to all" on it writes the track and removes that field from every segment. Caption regeneration rebuilds the segments, so per-segment styling, like per-segment position, does not survive it.

**Per-segment `auto` (§585).** A caption run (`generate_captions`, the caption route) stamps every line it writes with `auto`: 12 hex characters of sha256 over its `text` with the spacing evened. A line whose text no longer matches its stamp (a person edited or split it), or with no stamp on a track that has stamps (a person added it), is the person's: when the AI runs `generate_captions` again it keeps those lines as they are and writes the new captions around them (a new line keeps only its words whose middle is outside them; the answer names them as `keptYours`), unless `replace-edited` is set. The editor's Regenerate replaces them as before. A track with no stamp at all (made before stamps) is not guarded. `caption_ink` re-stamps the pieces of a generated line it splits; the app's `edit_timeline` re-stamps a generated line whose text the AI changes.

**Per-segment `ink`.** A segment may carry `ink: "dark"`: the caption is drawn as dark ink (`#1c1c1e`) on paper, for a caption over a light card, where the usual white text with a black outline barely reads. The base text takes the dark ink and loses its outline and dark shadow (the segment's and the track's `color` are not used for it); the accents (the spoken or active word's colour, a word's own `color`) are darkened in their own hue until they reach 4.5:1 against `inkAuto.backdrop`, or against 0.5 without it; `highlight-box`'s box stays as it is. A translation stacked under the caption takes its ink. `accent`, `clean`, `highlight-box`, `karaoke`, `outline`, `pop` and `word-by-word` honour it; `plate` and `subtitle` draw their own box and ignore it. Absent or `"light"` is the usual look. A card is the graphics that cover the caption's band: an `opaque` overlay, a 3D scene whose backdrop is not `transparent`, or any other overlay placed over the whole canvas whose own pixels cover the band (at least 90% of it at alpha 0.9 or more, as `frame_broll`'s paper matte round its window does); footage drawn above it over the band is not a card. `inkAuto` (`{card, ink, backdrop}`) records what the `caption_ink` step wrote: the card it measured under the caption, the ink it set and `backdrop`, the mean relative luminance (0..1, 3 decimals) it measured under the caption, which the templates darken the accents against. An `ink` is the step's only while `inkAuto` is there and `inkAuto.ink` equals it; `ink` with no `inkAuto`, an `ink` that differs from `inkAuto.ink`, and `inkAuto` with no `ink` are a person's choice, which the step never changes, clears or flags. A caption whose words lie over different cards (or over a card and footage) is split by the step at the word nearest the card's edge, each piece inked on its own; a person's captions, translated ones and captions that have translations are never split. A caption inked dark that shows over footage for a frame or more before its card starts or after it ends is snapped to the card's edge (its start or end, and its words clamped inside); one whose snap would leave a word no time on screen is left light. A single word at a caption's edge, over footage, splits off however short.

**Base text color and size.** The following optional fields may appear on the top-level `captions` object. The caption templates read them. The caption generation route preserves them across regeneration.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `color` | string | — | CSS-style hex or named color for caption text |
| `fontsize` | number | — | Font size in pixels |

**Retired fields.** `captions.position` and `captions.bgColor` were read only by the ffmpeg `drawtext` render mode (`renderMode: "ffmpeg-drawtext"`, the lyric-video mode), which is gone. Nothing reads them now. A project that still carries them, or `renderMode: "ffmpeg-drawtext"`, loads, validates and renders the normal way, with the field ignored.

**Translated rows.** A second (third, ...) row can carry the captions in another language. Each of its segments has `lang`, `translationOf` (the ids of the source segments it translates) and no `words`, in a lane of its own. Every style draws a translated segment the same way: not as a caption of its own, but as a plain line (the style's font, colour and case, no per-word animation, a line size in the per-word styles) stacked under the source caption, inside that caption's own block. The block grows from its anchor, so the browser lays out the stack and the two rows never collide, whatever the style, size or line count. Two languages stack in lane order. While stacked, a translation's own `offsetX`/`offsetY`/`scale` are not used: moving the caption moves both (the editor's selection box and drag address the source caption). A translation whose source is not on screen draws alone, at the style's anchor, never under another caption. The editor never fills in words for a translated segment. The `plate` style is the one difference: a translation gets its own plate directly under the caption's plate (a small gap, one column so they never overlap, each plate hugging its own text), and the spoken-word accent stays on the caption's plate.

**Languages shown.** `captions.lang` (string, optional) is the language the source captions are in, recorded when they are generated: the requested language, or the one whisper detected when it was `auto`; absent when unknown, and the editor then calls the source "Original". `captions.showLangs` (string[], optional) picks which languages are DRAWN, in the preview, a sampled frame and the export: the source's code (`lang`, or `"source"` when it has none) and/or the `lang` of each translated row. Absent: every row draws. Naming only one language draws only its row, at the style's normal caption position (a translation with no caption on screen draws alone). A list that matches no row (a language since removed) draws everything, never nothing. Editing, the caption list and regeneration always see every row. A language written while a choice is active joins it. The editor's Languages row (one chip per language, at least one on) writes it; so does `add_caption_translation` with `show`.

Write a translated row through `POST /api/projects/:id/captions/translation` (below) rather than by hand: it cuts the source row and the translated row at the same phrase boundaries, so each translated line is on screen exactly while its source phrase is.

**Hand-authorable.** `project.captions` is a first-class field: an agent that holds word-level transcripts can write captions directly via `PUT /api/projects/:id` without going through the generation pipeline. The Hub proxy validates the shape on PUT (when captions are written through Hub) and rejects malformed captions before forwarding (style must be a known enum value; each segment must have `text`, `start`, and `end`; `words`, if present, must be well-formed); Montaj itself stores whatever it receives. Agents writing captions by hand should include `words` whenever using an animated style.

### HTTP endpoints

```
POST /api/projects/:id/captions
```

SSE stream (default). Runs the materialize → transcribe → caption pipeline and streams `log` / `done` / `error` events. Writes `project.captions` on success, REPLACING the segments — the fresh transcript is a single row (`lane` absent on every segment) with `cap-<n>` ids minted, so any additional hand-authored rows (see `lane` above) are discarded, not merged. **Translated rows are the exception:** each kept phrase is found again in the new transcript by its words (in order, at least 60% of them), not by its old times, so footage added, removed or moved around it does not shift it. A phrase found again becomes one source segment, keeping its id, and its translations are re-timed to it; words outside every phrase keep the fresh grouping, untranslated; a phrase not found again drops its translations rather than pairing them with the wrong words. Translate again after a change to the words. The project is read again just before the write, so a translation (or any edit) saved while the captions were generating is kept. Every other caption-track field (the theme) is carried forward. The `generate_captions` step finishes its track the same way (`lib/caption_translation.py`).

Optional body fields: `model` (Whisper model, default `"large"`), `language` (default `"auto"`), `style` (default: existing `captions.style`, or `"pop"`).

Returns `409` if a caption job for the project is already in flight.

```
POST /api/projects/:id/captions?async=1
```

Async kick. Launches the same pipeline detached and returns immediately:

```json
HTTP 202
{ "projectId": "<id>", "status": "running" }
```

```
GET /api/projects/:id/captions/status
```

Poll the state of the current or last detached caption job. Returns `idle` when no job has run since the server started.

```json
{ "status": "idle | running | done | error", "captions": { ... }, "error": "..." }
```

`captions` is present only when `status` is `done`. `error` is present only when `status` is `error`.

```
POST /api/projects/:id/captions/translation
```

Writes, replaces or removes one language's translated row, and/or chooses which languages draw. Body:

```json
{ "lang": "es", "phrases": [
  { "source": "So just to give you an example,", "text": "Por ejemplo," },
  { "source": "you can't develop wheels.", "text": "no se pueden desarrollar ruedas." }
], "show": ["en", "es"] }
```

`show` is optional, alone (no `lang` or `phrases`) or with them (applied after the translation): the languages to draw, by code (`"source"`, or the source's own `lang`, and each translated `lang`). Naming every language clears `showLangs`; naming one draws only that row. Each phrase's `source` is the source captions' own words for that phrase, in order (case and punctuation are ignored); the phrases must cover every word of the source row (`lane` 0), in order. The source row is re-cut at the phrase boundaries, keeping every word's real timing; the translated row gets the same start and end per phrase, marked with `lang` and `translationOf`, in the next free lane. The same `lang` again replaces its row; `"phrases": []` removes it. When another language already has a row, the phrases must be that row's lines, one per caption line, so both translations stay aligned. Limits: at most 14 source words per phrase, at most 90 characters per translated line.

Answers `{ "lang", "lane", "phrases": <count>, "showLangs", "captions": { ... } }`. Refuses with `400` and an error code: `bad_show` (not a list of codes), `unknown_language` (names what the captions have), `bad_lang`, `bad_phrases`, `no_captions`, `no_word_timings` (a source caption without words: generate the captions again), `phrase_mismatch` (names the phrase and what the captions say there), `incomplete`, `phrase_too_long`, `text_too_long`, `phrases_differ`. `409` while a caption job started through `POST /api/projects/:id/captions` runs for the project.

---

## Audio

Independent audio tracks, mixed into the video in a final pass. Every audio source — music bed, voiceover spine, sound effect — is a track in this array. There is no separate `music` block.

```json
{
  "audio": {
    "tracks": [
      {
        "src": "/tmp/audio/track.mp3",
        "volume": 0.15,
        "ducking": { "enabled": true, "depth": -12, "attack": 0.3, "release": 0.5 }
      }
    ]
  }
}
```

| field | type | meaning |
|---|---|---|
| `src` | string | Absolute path to the audio (or video — only its audio is read) file. Required. |
| `id` | string | Optional. Unique id for this track. Not required when writing a project — the editor backfills it on open — but required for the editor to address a track individually (mute/volume/fade/delete); leaving it out on every track in a project is safe, since the backfill assigns each one its own id before any edit is applied. |
| `muted` | bool | When true the track is skipped entirely. |
| `volume` | number | Linear gain. Defaults to `1.0`. |
| `start` | number | Where the track begins on the output timeline, in seconds. Implemented as a delay; defaults to `0`. |
| `end` | number | Where the track stops on the output timeline, in seconds. Optional: absent, or not after `start`, means the track plays to the end of its source slice. |
| `inPoint` / `outPoint` | number | Slice of the **source** file to use. Optional. The track stops at whichever of `end`, `outPoint` and the end of the file comes first, in the editor preview and the export alike. |
| `fadeIn` / `fadeOut` | number | Fade durations in seconds. **Auto-managed on overlap** — see "Automatic crossfade" below before setting these by hand. |
| `fadeInCurve` / `fadeOutCurve` | string | `'linear' \| 'log' \| 'exp'`. Absent means `'exp'`, which is also the shape every fade rendered before curves existed, so an un-set project looks unchanged. Maps to ffmpeg `afade`'s `curve=`. |
| `lane` | integer | Which timeline **row** this track renders in. An explicit `lane` is kept as written. Tracks with no `lane` are packed by kind (`type`, absent meaning `audio`; music, sfx and voice never share a row): each clip goes into the first row of its kind it does not overlap (an overlap under 50 ms does not count), trying explicit lanes whose clips are all that kind first, then new rows above the highest explicit lane. So back-to-back clips share a row, overlapping ones get separate rows, and a clip added later joins its kind's row when it fits. The editor writes the packed rows down as explicit lanes the next time the project is edited. Purely visual: the mix is unaffected by lane, and every track is summed regardless of which row it sits in. |
| `magnetic` | bool | When set, this track's whole **lane** is kept gapless — no gaps and **no overlaps**. Fanned out across the lane like `muted`: a lane counts as magnetic only when every track in it sets it, so toggling it makes the whole row magnetic at once. **A magnetic lane can never crossfade**, because a crossfade requires the overlap magnetism removes. Dragging a track onto a magnetic row in the editor makes it inherit that row's magnet state. |
| `ducking` | object | `{ enabled, depth, attack, release }` — see below. |

**Automatic crossfade.** When two audio tracks on the **same row and of the same kind** overlap **sequentially** (the
earlier starts first and ends first, `a.start < b.start` and `a.end < b.end`),
the editor sets the outgoing track's `fadeOut` and the incoming track's `fadeIn`
to the overlap duration (rounded to 0.1s), producing a symmetric crossfade.
**Layered tracks never crossfade:** one track inside the other, or identical
spans, is layering, so a full-length music bed under full-length sfx keeps its
own fades. A track in two sequential pairs takes the longer overlap per side. This happens on any
audio change with no user gesture, so **a hand-authored fade on an overlapping
pair will be overwritten** — write the overlap you want and let the fades be
derived, rather than authoring mismatched fades and expecting them to survive.
Non-overlapping fades (a track's outer fade-in at the top of the timeline, or
fade-out at the end) are left alone. The row is the drawn row (see `lane`), so
two overlapping tracks with no `lane` sit on separate rows and get **no** fade:
to crossfade, put both on the same explicit `lane`. Muted tracks are skipped. Implemented by
`computeAutoCrossfade` in the editor; the render side needs nothing special,
since `mix-audio.js` emits a per-track `afade` either way and the sum of two
complementary fades *is* the crossfade.

**One track is one contiguous slice of one file.** There is no multi-segment cut list for audio; a track carries a single `inPoint`/`outPoint` pair. A voiceover that has been cut down (silence, non-speech, and fillers removed) is therefore materialized to a single file first — see `materialize_cut --audio` — rather than emitted as one track per surviving segment.

**Ducking** auto-lowers a track under speech and raises it in pauses. `depth` is in dB (negative). `attack` and `release` are in seconds. Export clamps the compressor to ffmpeg's ratio range, so depths below about -26 dB duck the same as -26 dB (the editor preview does not play ducking back).

---

## Voiceover

Present only on `broll` projects — `engine/validate.py` requires this block (with a non-empty `src`) whenever `projectType` is `"broll"`.

```json
{
  "voiceover": {
    "src": "/abs/path/to/workspace/narration.mp4",
    "cleanedSrc": "/abs/path/to/workspace/narration_cut.wav"
  }
}
```

| Field | Type | Description |
|-------|------|--------------|
| `src` | string | Required. Absolute path to the voiceover source file in the workspace — audio or video. Only its audio is used; a video file's picture is never placed on a visual track unless the editing prompt explicitly asks for it. Written by `project/init.py` from `--voiceover-asset` (CLI, accepting one or more paths) or `voiceoverAsset` / `voiceoverAssets` (HTTP `POST /api/run`). When several takes are supplied, `src` points at the concatenated `voiceover_full.wav` rather than at any single input (`voiceover_full_<N>.wav` in the rare case a take of the user's own already claims that name). Not rewritten by any step after init. |
| `takes` | string[] | Optional. Absolute paths to the individual voiceover takes in the workspace, in the order they were concatenated to produce `src`. Written by `project/init.py` only when more than one file was supplied via `--voiceover-asset` / `voiceoverAssets`; absent for a single-take project, where `src` **is** the take. Provenance only — no step reads it. |
| `cleanedSrc` | string | Optional. Absolute path to the cleaned voiceover, written by the `broll` skill after running `materialize_cut --audio` on the clean-cut chain. Present once the skill has produced its draft; absent before. |

The footage index the `broll` skill builds while assembling the draft is written to `broll_index.json` in the project workspace — a working artifact for the skill, not part of `project.json`.

---

## Assets

Image files (logos, watermarks, b-roll stills) passed in at project creation and copied into the workspace.

```json
{
  "assets": [
    { "id": "asset-0", "src": "/abs/path/to/workspace/logo.png", "type": "image", "name": "logo.png" }
  ]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique identifier — reference this when passing the asset to an overlay |
| `src` | string | Absolute path to the asset file in the workspace |
| `type` | string | `"image"` |
| `name` | string | Original filename. Human-readable label only. |

Assets are passed at project creation:

```bash
# CLI
montaj run clip.mp4 --prompt "add logo watermark" --assets logo.png

# HTTP
POST /api/run
{ "clips": ["/path/clip.mp4"], "assets": ["/path/logo.png"], "prompt": "add logo watermark" }
```

To use an asset in a `tracks[1+]` item, pass its `src` path via `props` (for overlays) or directly as `src` (for image/video types):

```json
{ "id": "logo", "type": "image", "src": "/abs/path/to/workspace/logo.png", "start": 0.0, "end": 30.0,
  "offsetX": 0.82, "offsetY": 0.04, "scale": 0.12 }
```

---

## Where each file came from (`assets/.provenance.json`)

A record beside project.json, never inside it, of where each file in the project folder came from. It maps the file's path relative to the project folder (so a moved project keeps it) to one entry. Serve is its only writer (`serve/provenance.py` `record_many`, under the project lock, written whole to a temp file and renamed over it, once per step run or request); nothing else writes the file. `POST /api/files`, `DELETE /api/projects/{id}/files`, a step's `out` and a media copy into `assets/` all refuse `.provenance.json` and `.generated.json`, by name under case and Unicode folding and as the same file on disk. A deleted project's folders are never made again for it.

```json
{
  "assets/elon.jpg": {"kind": "stock", "at": "2026-10-20T14:03:09+00:00", "source": "commons",
                      "licence": "CC BY-SA 4.0", "artist": "Jane Doe",
                      "sourceUrl": "https://upload.wikimedia.org/…/elon.jpg", "title": "Elon at the IPO"},
  "assets/generate_image-20261020-140501.png": {"kind": "ai", "at": "2026-10-20T14:05:01+00:00",
                      "provider": "gemini", "step": "generate_image", "prompt": "a cat on a sofa"},
  "assets/cut.mp4":   {"kind": "derived", "at": "2026-10-20T14:07:44+00:00", "step": "trim", "from": ["clip.mp4"]}
}
```

An entry is recorded only for a file (or folder) that exists. Every entry has `kind` and `at` (when it was recorded, ISO 8601 UTC to the second), and a file's entry has `bytes`, its size then. Serve sets `at` when the caller leaves it out, and sets `bytes` when the file exists; a caller cannot send `bytes`. Keys are the path in Unicode NFC. The kind's own fields:

| `kind` | Fields | Recorded by |
|---|---|---|
| `user` | `via` (required): `drop`, `picker`, `new-project`, `import`, `agent-image`, `import_model`, `record` | the app's import paths |
| `stock` | `source` (`commons`, `openverse`, `sportsdb`, `web`, `site`, `favicon`), `licence`, `artist`, `sourceUrl`, `title` | `fetch_image`, given its search result's fields as params |
| `web` | `via` (required): `url`, `youtube`, `capture_site`, `fetch`; `sourceUrl`, `title`, `uploader` | the `fetch` and `capture_site` steps, the YouTube source download (`sourceDownload`), the app |
| `ai` | `provider` and `step` (required), `model`, `prompt` | every generate step |
| `derived` | `step` (required), `from`: the inputs inside the project folder, as keys | every other step whose output lands in a project (a file it rewrites in place keeps its entry, with its new `bytes`) |
| `synth` | `step` (required) | `synth_audio` |
| `library` | `id` (required), `version` (string or integer), `spdx`, `source`, `notice` | the app |
| `template` | `templateId` (required) | the app |
| `brand_kit` | `profileId` (required) | the app |
| `montaj` | `what` (required): `preset`, `sample` | the app |

Strings are capped at 1000 characters (a prompt at 2000), `from` at 500 paths, and the record at 4 MB: a write that would pass the cap first drops the entries whose file is gone, and is refused, with the record kept, only when it still would. A later entry for a path replaces the earlier one. A file with no entry is untagged: nothing is guessed. `GET .../provenance` marks an entry `stale: true` when its file is gone or is not the size `bytes` says (an entry without `bytes`, a folder's or an older `.generated.json` one, only when the file is gone), and `GET .../generated` leaves those out, so a new file under a deleted file's name inherits nothing; the entry itself is kept. A replacement of exactly the same size is not caught. The steps declare what they record in their schema's `provenance` ([step.md](step.md)); a step run outside serve (the CLI) is not recorded.

`assets/.generated.json`, the AI-only record this replaces (`{provider, model, prompt, step, at}` per path, no `kind`), is no longer written and is still read: its entries count as kind `ai` for any path the new record has no entry for.

| Route | |
|---|---|
| `GET /api/projects/{id}/provenance` | `{dir, provenance: {path: entry}}`: the whole record, with `.generated.json`'s entries merged in and `stale: true` on each entry whose file is gone or changed size |
| `POST /api/projects/{id}/provenance` | The app's only: with the engine guard on (`MONTAJ_ENGINE_GUARD=1`), a caller needs the launch secret and writer `editor` (the window) or `tool` (the app's main process); the AI, or a caller without the secret, is 403 `shell_only`. Body `{path, entry}`: `path` relative to the project folder or absolute inside it. Answers `{path: the key, entry: as stored}`. 422 `outside_project` for a path outside the folder (symlinks followed), `invalid_path` for project.json, the lock, the records or `.git` (folded, or the same file), `file_not_found` for a path that does not exist (a derived entry's `from` is checked the same way, each path made a key), `invalid_entry` for an unknown kind or field, a wrong type, a value outside a field's set or a missing required field, `record_full` past the cap, `project_gone` for a deleted project |
| `POST /api/projects/{id}/upload-asset` | Takes an optional `provenance` form field (the entry as JSON) and records it for the stored file, with the same guard as above. A refused entry is a 422 (403 for the guard) and nothing is stored; a record that cannot be written once the file is stored answers `provenanceError` with the path |
| `POST /api/projects/{id}/sources` | Takes an optional `provenance` (the entry) and records it for the files the clip stores (`src`, and `normalizedSrc` when there is one), and for the converted file when that comes later (`normalizeInBackground`), with the same guard. A refused entry is a 422 (403 for the guard) before anything runs |
| `GET /api/projects/{id}/generated` | `{dir, generated: {path: {provider, model, prompt, step, at}}}`: the record's ai entries whose file is still the one recorded, in `.generated.json`'s shape (plus `bytes` on newer ones) |

Without an entry, upload-asset and sources record nothing.

---

## Source download (`sourceDownload`)

A project created from a YouTube link (`POST /api/run` with `clipUrls: ["<watch or youtu.be link>"]`) is created at once, as a canvas project with an empty `tracks[0]`, and serve downloads the video in the background with yt-dlp. The top-level `sourceDownload` record says where that stands. **Serve is its only writer** (`serve/routes/projects.py`, `_start_source_download` and below); a client never sets it.

```json
"sourceDownload": {
  "kind": "youtube",
  "url": "https://www.youtube.com/watch?v=<id>",
  "status": "downloading",
  "jobId": "<hex>"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `kind` | string | `"youtube"`. |
| `url` | string | The canonical watch link (every other query parameter dropped). |
| `status` | string | `"downloading"`, `"done"` or `"failed"`. Independent of the project's own `status`, which stays the agent lifecycle (`pending`). |
| `percent` | integer | Only while `downloading`, once yt-dlp reports progress: the whole download (video and audio streams together) from 0 to 99, never going back. Written at most once a second. |
| `jobId` | string | Only while `downloading`. A `serve/jobs.py` job: `GET /api/steps/jobs/{jobId}` answers `running`, then `done` with the clip as `result`, or `error` with `{"error": <code>, "message"}`. This is what the MCP `get_step_result` waits on. |
| `clipId` | string | Only when `done`: the `sources` entry the download became. |
| `error` | string | Only when `failed`, one code: `unavailable` (private, removed, age-restricted, members-only, region-locked), `blocked` (bot check, sign-in, HTTP 429), `offline`, `too_long` (over 3 hours, or a live stream), `too_large` (over 4 GB), `no_space`, `failed` (anything else). |

The record is kept after `done` as the source's provenance.

- **Request.** `clipUrls` takes one link; Shorts are refused (`400 invalid_clip_url`), and so is any other link. It is either/or with `clips` and `remoteClips` (`400 mutually_exclusive`). The link counts as footage for a workflow's `requires_clips`.
- **Download.** 1080p H.264 where available, to `<project>/youtube-<id>.mp4`. Capped at 3 hours (`--match-filters duration<=10800`) and 4 GB (`--max-filesize 4G`). The argv is `lib/youtube.py` `ytdlp_argv`.
- **Done.** The file is ingested lazily, as `POST /projects/{id}/sources` does, and appended to `sources`. While the project is `pending` the same item also goes on `tracks[0].items`, in init's shape (`start` and `end` 0); a `draft` project gets it in `sources` only. Then the proxy is queued and the canvas and fps follow the footage (*Canvas and frame rate from the first footage*). This step is idempotent, keyed by the file's path: a source already at that `src` is reused.
- **Name.** A project with no `name` takes the video's title (up to 120 characters) as soon as yt-dlp knows it, before the download; a project with a name keeps it.
- **Failed.** Every `youtube-<id>.*` file yt-dlp left in the project folder is deleted.
- **Retry.** `POST /projects/{id}/source-download/retry` starts a `failed` download again from its `url`, under a new `jobId`, and answers `{"sourceDownload": <the downloading record>}`. Anything but a `failed` record is `409 not_failed`.
- **Resume.** The job registry is in-process. `GET /projects/{id}` restarts a record that says `downloading` with no live download (serve restarted, or a stale save wrote an old record back) under a new `jobId`; yt-dlp continues the partial, and a complete file is not downloaded again. One download per project at a time.
- **Cancel.** `DELETE /projects/{id}` kills the download before removing the folder. Serve's shutdown kills every running download and leaves its record `downloading`, to resume on the next open.

---

## Markers

Timestamps the operator dropped while scrubbing the timeline, for their own
navigation and to give an agent an index of "the moments I cared about."
Editing aid only — nothing in the render pipeline or the preview reads
`markers`; it never affects output.

```json
{
  "markers": [
    { "id": "m1", "t": 2.0, "label": "intro ends" },
    { "id": "m2", "t": 8.0, "label": "outro" }
  ]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique identifier for this marker. |
| `t` | number | Position on the output timeline, in seconds. |
| `label` | string | Operator-entered text. May be empty. |

**Kept sorted by `t`.** Both the editor and the context endpoint maintain
this invariant, so nothing downstream needs to sort markers itself.

**Absent, not `[]`, when a project has no markers.** "The operator marked
nothing" and "this project has never had markers" are different claims —
only the first should read as an empty array. A project that has never had a
marker dropped simply omits the field.

**Dropped with `M` in the editor**, at the current playhead position.

---

## Notes

Private, time-stamped notes the operator writes while reviewing the timeline,
for themselves and for an agent to act on. Editing aid only: nothing in the
render pipeline or the preview reads `notes`; it never affects output.

```json
{
  "notes": [
    { "id": "note-1", "t": 2.0, "text": "caption covers the face" },
    { "id": "note-2", "t": 8.0, "tEnd": 10.5, "text": "tighten this cut", "done": true }
  ]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique identifier for this note. |
| `t` | number | Position on the output timeline, in seconds. |
| `tEnd` | number | Optional end of a range, in seconds. The editor UI never writes it; agents may. |
| `text` | string | Operator-entered text. May be empty. |
| `done` | boolean | Present and `true` once resolved; absent otherwise. |

**Kept sorted by `t`.**

**Absent, not `[]`, when a project has no notes.**

**Private: never shown to reviewers.**

**Agents may set `done: true`** after addressing a note.

**Added with `N` in the editor**, at the current playhead position.

### Slide notes (carousel projects)

A carousel project's `notes` hold slide notes instead: a note pinned to one
slide, and optionally to a point on it. A video project only holds time notes
and a carousel project only holds slide notes; code that reads one kind skips
the other.

```json
{
  "notes": [
    { "id": "note-1", "slideId": "slide-3", "x": 0.4, "y": 0.25, "text": "logo too small" },
    { "id": "note-2", "slideId": "slide-1", "text": "too much text on this slide", "done": true }
  ]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique identifier for this note. |
| `slideId` | string | The slide's stable `id` (see [`Slide` shape](#slide-shape)), not its position. Find the slide by looking it up in `slides`. |
| `x` | number | Optional. Horizontal point on the slide, a fraction 0..1 of the slide's design width (0 = left edge). |
| `y` | number | Optional. Vertical point on the slide, a fraction 0..1 of the slide's design height (0 = top edge). |
| `text` | string | Operator-entered text. May be empty. |
| `done` | boolean | Present and `true` once resolved; absent otherwise. |

**`x` and `y` are both present or both absent.** A note with no point is about
the whole slide.

**A note whose slide was deleted is kept**, not dropped; it no longer belongs
to any slide.

**Absent, not `[]`, when a project has no notes**, as for time notes.

**Agents set `done: true` once they have addressed a note, and never delete
it.** The note is the operator's; removing it is theirs to do.

---

## Profile

Optional fields that associate a project with a creator style profile. Both are present together when `--profile` is passed at init; both are absent otherwise.

| Field | Type | Description |
|-------|------|-------------|
| `profile` | string | Optional profile name (e.g., `"thesampadilla"`). When set, the project is associated with the profile at `~/.montaj/profiles/{profile}/`. Live link: changes to the profile dir affect what the agent reads (e.g., `style_profile.md`). |
| `profileSnapshot` | object | Optional snapshot of the profile's assets manifest at project init time. Pinned — does NOT update if the profile changes after init. Shape described below. |

### `profileSnapshot` shape

```json
{
  "profileSnapshot": {
    "name": "thesampadilla",
    "summary": "Always end with bumper.mov. Logo bottom-right at 60% opacity.",
    "styleProfilePath": "/Users/sam/.montaj/profiles/thesampadilla/style_profile.md",
    "availableAssets": [
      { "filename": "bumper.mov", "description": "End-card bumper", "tags": ["branding", "end-card"] },
      { "filename": "logo.png",   "description": "Channel logo",   "tags": ["branding"] }
    ]
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `name` | string | Same as `profile` — kept for self-containment. |
| `summary` | string | Hand-written guidance about how to use this asset library. Frozen at project init. Distinct from `style_profile.md` (which is analysis-derived editorial direction); `summary` is hand-curated rules tied to the asset library. When the two conflict, `summary` wins. |
| `styleProfilePath` | string | Absolute path to the profile's `style_profile.md`. The agent reads this file **live** (not snapshotted) for editorial direction analyzed from the creator's content. **Field is omitted** when `style_profile.md` did not exist at project init time (e.g., a project created before `montaj profile analyze` was run). |
| `availableAssets` | object[] | Alpha-sorted list of files in the profile's assets dir at init time, with their manifest descriptions. Frozen at project init. |
| `availableAssets[i].filename` | string | Filename of the asset (e.g., `"bumper.mov"`). |
| `availableAssets[i].description` | string | User-written description from the assets manifest. |
| `availableAssets[i].tags` | string[] | Optional tags. |

The agent reads `profileSnapshot` as creative context: load `styleProfilePath` for editorial direction (live read), use `summary` for asset-library guidance (frozen), and use `availableAssets` as a directory of reusable files the user has curated. Specific assets are included into the project by the user via the editor side panel — included assets land in the top-level `assets[]` array with the standard asset shape.

---

## Storyboard

All `ai_video`-specific state lives under a single top-level `storyboard` object. Absent for `editing` projects. Distinct from the flat `assets` array (which is unrelated and used by all project types for user-uploaded logos/watermarks).

The `storyboard` holds four logical groups:

1. **Intake settings** — `aspectRatio`, `targetDurationSeconds`. Structured parameters the user chose at intake.
2. **Reference library** — `imageRefs[]` (things that appear in the video), `styleRefs[]` (things that influence style without appearing), `styleAnchor` (the agent-written style string prepended to every Kling prompt at call time).
3. **The editorial plan** — `scenes[]`. One entry per planned scene, reviewable in the StoryboardView before approval. Populated by the agent during `pending`; empty at intake.
4. **Approval marker** — `approval`. Written by the UI when the user clicks "Approve & Generate."

```json
{
  "storyboard": {
    "aspectRatio": "16:9",
    "targetDurationSeconds": 30,
    "imageRefs": [
      {
        "id": "ref1",
        "label": "Max",
        "anchor": "A golden retriever with one floppy ear, wearing a red collar.",
        "refImages": ["/abs/path/to/workspace/max.png"],
        "source": "upload",
        "status": "ready"
      },
      {
        "id": "ref2",
        "label": "Lena",
        "anchor": "A woman in her 30s with curly red hair, freckles, wearing denim.",
        "refImages": ["/abs/path/to/workspace/lena_generated.png"],
        "source": "text",
        "status": "ready"
      }
    ],
    "styleRefs": [
      {
        "id": "style1",
        "kind": "video",
        "path": "/abs/path/to/workspace/mood_clip.mp4",
        "label": "mood reference"
      }
    ],
    "styleAnchor": "warm golden-hour lighting, shallow depth of field, cinematic framing",
    "scenes": [
      {
        "id": "scene1",
        "prompt": "Max runs into the sunlit kitchen, ball in mouth, sliding on tiles.",
        "duration": 6,
        "refImages": ["ref1"]
      },
      {
        "id": "scene2",
        "prompt": "Close-up of Max dropping the ball by the fridge, panting.",
        "duration": 5,
        "refImages": ["ref1"]
      }
    ],
    "approval": {
      "approvedAt": "2026-04-18T14:32:00Z"
    }
  }
}
```

### Top-level storyboard fields

| Field | Type | Written by | When | Description |
|-------|------|-----------|------|-------------|
| `aspectRatio` | string | `init.py` | Intake | Kling body parameter. Enum: `"16:9" \| "9:16" \| "1:1"`. Constant across the project — every scene generates at this aspect. Mutable later via agent chat (rewrites the field; regeneration reads the current value). |
| `targetDurationSeconds` | number | `init.py` | Intake | Editorial aggregate goal — informs the agent's scene count and per-scene durations. NOT passed to Kling directly. The agent divides this across scenes when populating `scenes[]`. |
| `styleAnchor` | string | agent | `pending` | Style string prepended to every scene's prompt at call time. Informed by `styleRefs` analysis. Not persisted into per-scene prompts — applied at the `kling_generate` call site. |
| `scenes` | object[] | agent | `pending` | The editorial plan. Empty at intake. See "`scenes[]` fields" below. |
| `approval` | object | **UI** | On Approve click | `{approvedAt: ISO-8601}`. The agent watches for field presence (not value) to start scene generation. |

### `imageRefs[]` fields

Anything that *appears in* the video: characters, locations, specific objects. Populated by `init.py` from the user's intake form; anchors written by the agent during `pending`.

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Stable within the project. Referenced by `scenes[i].refImages` as well as `tracks[0].items[i].generation.refImages`. |
| `label` | string | Short human-friendly name. The user provides this at intake (e.g. "Max"). Agents use labels to match natural-language prompt mentions to refs. |
| `anchor` | string | Agent-written longer description. If the user provided an image at intake, the agent writes the anchor from the image + label. If the user provided a text description, the anchor starts as that text and the agent enriches it. |
| `refImages` | string[] | Absolute paths to reference images. For `source: "upload"`, populated at intake with the user's file. For `source: "text"`, starts empty; agent runs the `generate_image` step with the anchor as prompt and appends the result. Fed into Kling's `image_list` (up to 7 per scene, Kling's hard limit). |
| `source` | string | What the user gave us at intake. `"upload"` = user uploaded a file (that file is `refImages[0]`). `"text"` = user provided a text description (`anchor` holds it; `refImages` starts empty and the agent populates it). Immutable after intake — describes the user's input, not the ref's current state. The UI shows a "your upload" chip when `source === "upload"`. |
| `status` | string | `"pending"` \| `"generating"` \| `"ready"` \| `"failed"`. Written by the agent / UI as generation/regeneration runs. |

### `styleRefs[]` fields

Audio/video/image files that influence *style* without appearing in the final video. Consumed once by the agent during `pending` (via `analyze_media`), folded into `storyboard.styleAnchor`. Display-only in the StoryboardView afterwards.

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Stable within the project. |
| `kind` | string | `"video"` \| `"audio"` \| `"image"`. Determined from the file extension at intake. |
| `path` | string | Absolute path to the file in the workspace. |
| `label` | string | User-given label (optional). |

Style refs do not reach Kling directly — their influence is mediated entirely through `styleAnchor`.

### `scenes[]` fields

The editorial plan — one entry per scene the agent intends to generate. Empty at intake; agent populates during `pending` informed by `editingPrompt`, `imageRefs`, `styleAnchor`, and `targetDurationSeconds`. Editable pre-approval via the StoryboardView's scene-prompt editor.

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Stable within the project. Provenance pointer on every resulting `tracks[0]` clip via `generation.sceneId`. |
| `prompt` | string | Scene-specific prompt. Does NOT include `styleAnchor` — that's prepended at call time by the director skill (not the connector). Max 2500 chars single-shot, 512 chars per shot in multi-shot mode. |
| `duration` | number | Per-scene duration in integer seconds (Kling-enforced enum: 3–15). Sum across scenes should approximate `targetDurationSeconds` but is not enforced. |
| `refImages` | string[] | IDs into `storyboard.imageRefs[]`. Max 7 per scene (Kling API limit). The agent picks refs that match labels mentioned in the prompt. |
| `lastError` | object \| undefined | Optional. Written by the agent on a failed `kling_generate` call: `{ts: ISO-8601, message: string}`. Cleared on eventual success. The UI's ApproveAndGenerate progress panel reads this to show "failed" status per scene. |

At approval time, the agent iterates `scenes[]` and runs the `kling_generate` step for each entry. A successful run appends a new `tracks[0]` clip with a frozen `generation` block. See next section.

---

### `generation` (optional, on video items in `tracks[0]`)

Post-generation provenance record. Present on clips produced by an AI-generation step. Absent for items sourced from user-uploaded clips.

This block is a **frozen snapshot** of what was sent to the provider when the clip was created. It is the authoritative record for that clip — regeneration reads from here, not from `storyboard.scenes[]` (which may have drifted since the clip was produced). When a clip is cut into pieces, all pieces inherit the same `generation` block at cut time and can diverge independently on future regeneration.

```json
{
  "id": "clip-scene1",
  "type": "video",
  "src": "/path/to/scene1.mp4",
  "start": 0,
  "end": 6,
  "inPoint": 0,
  "outPoint": 6,
  "generation": {
    "sceneId": "scene1",
    "provider": "kling",
    "model": "kling-v3-omni",
    "prompt": "warm golden-hour lighting... Max runs into the sunlit kitchen...",
    "refImages": ["ref1"],
    "duration": 6,
    "attempts": [
      { "ts": "2026-04-18T14:40:00Z", "prompt": "...", "src": "/path/to/scene1_v1.mp4" }
    ]
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `generation.sceneId` | string | Optional pointer back to the `storyboard.scenes[i].id` this clip was generated from. Convenience for UI grouping when one scene is cut into multiple pieces. |
| `generation.provider` | string | The connector id of the provider that made the clip: `"kling"`, or `"gemini"` for Gemini video clips (Veo before §550, Gemini Omni Flash since) (`lib/ai_video.py`). |
| `generation.model` | string | Model used (e.g. `"kling-v3-omni"`). Recorded for reproducibility. |
| `generation.prompt` | string | The exact combined prompt that was sent to the provider (includes `styleAnchor` and `<<<image_N>>>` tokens for reference images). Useful for "why did this clip look weird" debugging — one field, one answer. |
| `generation.refImages` | string[] | IDs into `storyboard.imageRefs[]`. Regeneration resolves these to current paths (`imageRefs[i].refImages[0]`), so if the user regenerates a reference image, subsequent regens of this clip pick up the new visual. |
| `generation.duration` | number | Duration in seconds that was requested for this specific clip. Regeneration pre-fills the modal with this value. |
| `generation.attempts` | object[] | Chronological (oldest first). On every regeneration, the previous `{ts, prompt, src}` is appended. Does NOT include the current state — that's the top-level `prompt`/`src`. |

**`aspectRatio` is NOT on the generation block.** Aspect ratio lives at `storyboard.aspectRatio` (project-wide). Regeneration reads the current project-wide value. If the user switches aspect mid-draft, regenerated clips pick up the new value — intentionally.

#### Batched clips (multi-shot mode)

When the agent uses Kling's multi-shot mode, a SINGLE `tracks[0]` clip can contain up to 6 scenes concatenated into one video. The `generation` block shifts shape: `sceneId` / `prompt` / `refImages` / `duration` are replaced by `batchShots[]`, which carries the per-scene mapping.

```json
{
  "id": "batch-scene1-scene3",
  "type": "video",
  "src": "/path/to/batch.mp4",
  "start": 0,
  "end": 10,
  "inPoint": 0,
  "outPoint": 10,
  "generation": {
    "provider": "kling",
    "model": "kling-v3-omni",
    "multiShot": true,
    "shotType": "customize",
    "refImages": ["ref1", "ref2"],
    "attempts": [],
    "batchShots": [
      { "sceneId": "scene1", "index": 1, "prompt": "...", "start": 0.0, "end": 3.0, "duration": 3 },
      { "sceneId": "scene2", "index": 2, "prompt": "...", "start": 3.0, "end": 7.0, "duration": 4 },
      { "sceneId": "scene3", "index": 3, "prompt": "...", "start": 7.0, "end": 10.0, "duration": 3 }
    ]
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `generation.multiShot` | boolean | `true` when this clip came from a multi-shot call. Omitted otherwise. |
| `generation.shotType` | string | `"customize"` or `"intelligence"`. Mirrors Kling's `shot_type` request param. |
| `generation.batchShots` | object[] | Per-scene mapping inside the batch. One entry per shot. |
| `generation.batchShots[i].sceneId` | string | The `storyboard.scenes[i].id` this shot was generated from. |
| `generation.batchShots[i].index` | number | 1-based, matches Kling's `multi_prompt[].index`. |
| `generation.batchShots[i].prompt` | string | Combined prompt for this shot (styleAnchor + scene prose + any `<<<image_N>>>` tokens). 512-char cap per Kling's docs. |
| `generation.batchShots[i].start` | number | Shot start in seconds, **relative to the batch clip** (not the project timeline). UI derives per-scene progress windows from these values. |
| `generation.batchShots[i].end` | number | Shot end in seconds, relative to the batch clip. |
| `generation.batchShots[i].duration` | number | Requested duration in seconds (same as `end - start` barring Kling rounding). |

**UI progress check.** A scene is "done" if `tracks[0].items.some(c => c.generation?.sceneId === s.id || c.generation?.batchShots?.some(x => x.sceneId === s.id))`. Both cases must be checked — the agent chooses between single-shot and batched dispatch per its judgment.

**Regenerating one scene from a batch.** Run that scene as a single-shot call; append the resulting clip to `tracks[0].items` as a new entry. Leave the original batched clip in place; its window for the replaced scene becomes unused time between other shots. The timeline readers place clips by `start`/`end`; unused windows are acceptable for v1.

### `regenQueue` (ai_video only)

Per-clip regeneration queue. The UI (inspect modal, subcut tool) and CLI (`montaj regen`) append entries; the agent drains them when triggered by the user in chat.

```json
{
  "regenQueue": [
    {
      "id": "req-1713658092",
      "clipId": "clip-scene-2",
      "mode": "full",
      "subrange": null,
      "prompt": "warm golden-hour lighting... Max running faster through the meadow",
      "refImages": ["imgref_max", "imgref_meadow"],
      "duration": 5,
      "useFirstFrame": false,
      "useLastFrame": false,
      "model": "kling-v3-omni",
      "requestedAt": "2026-04-20T15:28:12Z"
    }
  ]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique within the queue. Convention: `"req-<timestamp>"`. |
| `clipId` | string | Must match a `tracks[0].items[i].id`. |
| `mode` | string | `"full"` (replace entire clip) or `"subcut"` (replace a window within the clip). |
| `subrange` | object \| null | `{start: <int>, end: <int>}` in source-seconds. Null for `mode: "full"`. For subcut, `end - start` must be in [3, 15] integer. |
| `prompt` | string | Natural language. The agent/step composes the ref clause and `<<<image_N>>>` tokens via `compose_prompt()`. |
| `refImages` | string[] | `imageRef` IDs. Resolved against `storyboard.imageRefs[i].refImages[0]` at call time. |
| `duration` | number | Integer seconds in [3, 15]. For `kling-video-o1`: must be 5 or 10. |
| `useFirstFrame` | boolean | Subcut only. When true, the agent extracts the frame at `subrange.start` and passes it as `--first-frame`. |
| `useLastFrame` | boolean | Subcut only. When true, the agent extracts the frame at `subrange.end` and passes it as `--last-frame`. |
| `model` | string | `"kling-v3-omni"` or `"kling-video-o1"`. Inherited from `clip.generation.model`, user-overridable. |
| `requestedAt` | string | ISO-8601 timestamp. |
| `lastError` | object \| undefined | Set by the agent on failure: `{ts: ISO-8601, message: string}`. Entry stays in queue until user re-triggers or removes it. |

**Lifecycle:** UI/CLI appends → agent drains on user trigger → entries removed on success, marked with `lastError` on failure.

**UI progress convention:** A small "N queued" chip appears on any clip whose `id` matches a `regenQueue[i].clipId`.

### Lifecycle: when `tracks[0]` is populated

`tracks[0]` holds **real clips only** — items whose `src` is a file that exists on disk. There are no stubs, no placeholder items, no `src: ""` entries. This invariant is consistent across all project types:

- `editing` projects populate `tracks[0].items` at intake with user-uploaded clips.
- `ai_video` projects start with `tracks[0].items = []` and grow by append as each `kling_generate` call returns.

For `ai_video`:
- At `pending` and `storyboard_ready` (including during active generation), `tracks[0].items` is empty or partial. The StoryboardView stays mounted; per-scene progress is derived by checking whether `tracks[0].items.some(c => c.generation?.sceneId === scene.id)`.
- Status transitions `storyboard_ready → draft` only when every `storyboard.scenes[i]` has a corresponding clip in `tracks[0]`. At that point `EditorPage` routes to `ReviewView` and the user sees a coherent timeline for the first time.
- On partial failure, status stays `storyboard_ready`. The failed scene has no corresponding clip; the agent can retry later (idempotent — scenes with existing clips are skipped).

---

## Full example

Talking-head presenter over a screen recording, with a logo watermark, hook overlay, and captions.

```json
{
  "version": "0.2",
  "id": "abc123",
  "status": "final",
  "settings": { "resolution": [1080, 1920], "fps": 30 },
  "tracks": [
    {
      "id": "trk-0",
      "items": [
        { "id": "clip-1", "type": "video", "src": "./screen_recording.mp4", "start": 0.0, "end": 120.0, "inPoint": 0, "outPoint": 120 }
      ]
    },
    {
      "id": "trk-1",
      "items": [
        {
          "id": "presenter",
          "type": "video",
          "src": "./presenter.mp4",
          "remove_bg": true,
          "start": 0.0,
          "end": 120.0,
          "inPoint": 0.0,
          "outPoint": 120.0,
          "offsetX": 0.6,
          "offsetY": 0.65,
          "scale": 0.35
        }
      ]
    },
    {
      "id": "trk-2",
      "items": [
        {
          "id": "logo",
          "type": "image",
          "src": "./assets/logo.png",
          "start": 0.0,
          "end": 120.0,
          "offsetX": 0.82,
          "offsetY": 0.04,
          "scale": 0.12
        }
      ]
    },
    {
      "id": "trk-3",
      "items": [
        {
          "id": "hook",
          "type": "overlay",
          "src": "./overlays/hook.jsx",
          "start": 0.0,
          "end": 3.5,
          "props": { "text": "Watch this" }
        }
      ]
    }
  ],
  "captions": { "style": "word-by-word", "segments": [] }
}
```

---

## Versioning

Project JSON versioning uses two layers:

**1. Git — milestone checkpoints (durable)**

`montaj run` initializes the workspace as a git repo if one doesn't exist. Commits are created automatically at state transitions:

| Event | Commit message |
|-------|---------------|
| `pending` created | `init: new project` |
| Agent marks `draft` | `draft: agent pass complete` |
| Human saves in UI | `review: human edits` |
| Manual checkpoint | `checkpoint: <name>` |

```bash
montaj checkpoint "before re-run"   # named commit before a risky operation
montaj undo                          # git checkout previous commit
```

The agent can also create checkpoints before major operations — e.g. before a caption pass, before resize. Full diff history via `git log` and `git diff`.

**2. In-memory undo stack — fine-grained UI undo**

The browser UI maintains an undo stack for the current review session. Every edit to a caption, overlay, or trim point pushes the previous state onto the stack. Undo/redo operates on this stack without touching disk or git.

The stack is cleared when the human saves (triggering a git commit) or when the page is reloaded.

---

## Conventions

- All timestamps in seconds (float)
- `src` fields are always local file paths — Montaj never reads or writes URLs
- A project owns its media. When a `PUT /projects/{id}` sets a new or changed `src` (video and image track items, `sources[]`, `assets[]`, `audio.tracks[]`) to a file in another project's folder, the workspace's `.imports/` or `_uploads/`, serve copies it into `<project>/assets/` (an APFS clone where it can) and saves the copy's path. The save is written first with the path as sent; the copy's path follows in a second write (and SSE frame) once the copy is done, whenever that is; the answer waits up to 30 s for it. A path the project already has anywhere, in any entry, however spelled, is unchanged, except a failed copy, which the project's next save tries again. The answer adds `copied: [{from, to}]` (never saved, even when sent back), and `warnings` for a file it left in place (no clone and a plain copy over 8 GB, a later one past 2 GB of plain copies in this save or without the file's size plus 1 GB free, the copy failed, or it was still copying after 30 s). `assets/.copied.json` records each copy (source realpath to file name, with the source's device, inode, size and mtime then and the copy's mtime) so an unchanged source saved again, by any spelling of its path, reuses an unchanged copy. Links inside the project, `.sources/`, `proxySrc` and files outside the workspace are never copied. (`serve/save_media.py`)
- Filename: `project.json`
- Encoding: UTF-8

---

## Carousel projects

Carousel projects (`projectType: "carousel"`) share the universal header fields (`version`, `id`, `status`, `projectType`, `name`, `workflow`, `editingPrompt`, `runCount`, `settings.resolution`) but omit `tracks`, `sources`, `audio`, `storyboard`, and `settings.fps`. The render target is a set of PNGs, not a video.

Carousel-specific top-level fields:

| Field | Type | Description |
|-------|------|-------------|
| `projectType` | `"carousel"` | Identifies this project as a carousel. Set at init; immutable. |
| `carousel.aspect` | string | One of `square`, `portrait`, `vertical`. Locked at creation. Drives `settings.resolution` — `[1080,1080]`, `[1080,1350]`, `[1080,1920]` respectively. |
| `slides` | `Slide[]` | Ordered slide deck. Element order within a slide is z-order, bottom → top. |
| `notes` | `SlideNote[]` | Optional. The operator's private notes, each pinned to a slide by its `id`. See [slide notes](#slide-notes-carousel-projects). |

### `Slide` shape

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | UUID v4. Stable identifier. |
| `base_color` | string | CSS hex color for the slide background. Default `#ffffff`. |
| `elements` | `Element[]` | Ordered array of elements. Bottom → top z-order. |

### `Element` variants

**`type: "image"`**

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | UUID v4. |
| `type` | `"image"` | |
| `src` | string | Path relative to the project directory. |
| `x`, `y` | number | Top-left position in pixels at native resolution. |
| `w`, `h` | number | Width and height in pixels at native resolution. |
| `rotation` | number | Clockwise rotation in degrees. |
| `group` | string | Optional. Elements with the same `group` are one group in the editor: selected, moved, resized and turned as one. Its members must sit next to each other in `elements` (validation rejects a scattered group). A group belongs to its slide: the same id on another slide is another group. Ignored at render time. |

**`type: "overlay"`**

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | UUID v4. |
| `type` | `"overlay"` | |
| `overlay.template` | string | Overlay ID — matches the overlay's id in the global or profile library. |
| `overlay.props` | object | Per-overlay props (text, color, etc.). `offsetX`/`offsetY`/`scale` inside props are ignored at render time; position is owned by `x/y/w/h/rotation`. |
| `frame` | number | Frame index passed to the overlay component at render time. Carousels have no time axis; each element renders at exactly one frame. Default = overlay's `staticFrame` export, or `duration - 1`. |
| `x`, `y` | number | Top-left position in pixels at native resolution. |
| `w`, `h` | number | Width and height in pixels at native resolution. |
| `rotation` | number | Clockwise rotation in degrees. |
| `group` | string | Optional. Elements with the same `group` are one group in the editor: selected, moved, resized and turned as one. Its members must sit next to each other in `elements` (validation rejects a scattered group). A group belongs to its slide: the same id on another slide is another group. Ignored at render time. |

### Example

```jsonc
{
  "version": "0.2",
  "id": "abc123",
  "projectType": "carousel",
  "status": "final",
  "carousel": { "aspect": "portrait" },
  "settings": { "resolution": [1080, 1350] },
  "slides": [
    {
      "id": "slide-1",
      "base_color": "#ffffff",
      "elements": [
        {
          "id": "el-1",
          "type": "image",
          "src": "assets/hero.jpg",
          "x": 0, "y": 0, "w": 1080, "h": 1350,
          "rotation": 0
        },
        {
          "id": "el-2",
          "type": "overlay",
          "overlay": {
            "template": "lower-third",
            "props": { "text": "Day one." }
          },
          "frame": 60,
          "x": 0, "y": 1100, "w": 1080, "h": 200,
          "rotation": 0
        }
      ]
    }
  ]
}
```

Source of truth for the exact contract: `engine/validate.py`.
