/**
 * CaptionPreview — renders the active caption style on top of the video player.
 *
 * Loads the exact same JSX template used by the render engine
 * (render/templates/captions/<style>.jsx) so preview and final output
 * are a single source of truth. Receives `compileOverlay` as a prop from
 * PreviewPlayer (sourced from adapter.compileOverlay) so the package has no
 * direct dependency on the host's overlay-eval module.
 *
 * The caption layer is sized at the project's design canvas (`designCanvas`,
 * 1080 on the short edge: 1080 × 1920 for 9:16, 1920 × 1080 for 16:9), the
 * same canvas render.js captures captions at, and scaled down to fit the player
 * via ResizeObserver so pixel values are 1:1 with the render output.
 *
 * Per-segment positioning
 * -----------------------
 * The caption layer itself stays `pointer-events-none` at all times — the
 * template DOM is arbitrary per style AND changes per frame (word-by-word swaps
 * its content every few frames), so it is not something that can be hit-tested
 * reliably. Instead the rendered caption's bounding box is *measured* and a
 * separate interactive selection box is drawn over it (z 50, the same layer the
 * overlay handles use). That box is the only interactive element: clicking it
 * selects the target segment, dragging it moves the segment (offsetX/offsetY),
 * and dragging a corner scales it (scale).
 *
 * Captions have lanes (rows), so several segments can be on screen at once and
 * the templates paint all of them. There is still exactly ONE selection box:
 * it addresses the segment the operator already selected when that segment is
 * on screen, otherwise the highest-lane one (the caption painted last, hence
 * on top). It is measured from that segment's own `data-caption-id` subtree,
 * so it wraps one caption rather than the union of everything on screen.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { activeCaptionSegments, captionSegmentsToShow } from '@bycrux/timeline-core'
import type { Captions, CaptionSegment } from '../../schema'
import type { OverlayFactory } from '../../types'
import OverlayErrorBoundary from '../../carousel/OverlayErrorBoundary'
import { ensureGoogleFontsLoaded } from '../../lib/google-fonts'
import { captionFontsFor } from '../captionStyleDefaults'
import { captionGoogleFonts } from '../captionSegmentStyle'
import { isCaptionTranslation } from '../captionTranslation'
import type { CaptionEditAllPatch, CaptionEditPatch } from '../timeline/makeCaptionEdit'
import {
  captionDragGeometry,
  captionDragPatch,
  captionGroupDragPatches,
  hasEscapedClickSlop,
  liveCaptionSegments,
  measureCaptionContentRect,
  readCaptionGeometry,
  type CaptionDragState,
  type CaptionGeometry,
} from './captionDragState'

// Screen-px padding added around the measured text so the selection box is
// comfortably grabbable and its outline clears the templates' glyph shadows.
const BOX_PAD = 6

// One array for every track without lines, so the memos keyed on it hold still.
const NO_SEGMENTS: Captions['segments'] = []

// Corner handles, as [corner, x fraction, y fraction] of the selection box.
const CORNERS = [['nw', 0, 0], ['ne', 1, 0], ['sw', 0, 1], ['se', 1, 1]] as const

// Screen px of the selection box that must stay inside the frame — see the
// clamp in the layout effect for why a fully-offscreen box is unrecoverable.
const BOX_KEEP_VISIBLE = 24

/**
 * Clamp one axis of the selection box so at least `BOX_KEEP_VISIBLE` px of it
 * overlaps the frame. `pos` is the box's leading edge relative to the frame,
 * `size` its extent on that axis, `extent` the frame's.
 *
 * A box entirely inside the frame is returned untouched: the clamp range
 * [KEEP - size, extent - KEEP] contains every such position, since a fitting
 * box has 0 >= KEEP - size and pos <= extent - size <= extent - KEEP.
 */
export function clampVisible(pos: number, size: number, extent: number): number {
  const min = BOX_KEEP_VISIBLE - size
  const max = extent - BOX_KEEP_VISIBLE
  // A frame smaller than the keep-visible margin inverts the range; leave the
  // position alone rather than snapping it to a meaningless bound.
  if (max < min) return pos
  return Math.max(min, Math.min(max, pos))
}

interface CaptionPreviewProps {
  track:                    Captions
  currentTime:              number
  fps:                      number
  compileOverlay:           (src: string) => Promise<OverlayFactory>
  resolveCaptionTemplate?:  (style: string) => string
  /** Currently-selected caption segment id (shared with the timeline row). */
  selectedCaptionId?:       string
  /** Click on the selection box — selects the segment the box is addressing.
   *  Accepts null for symmetry with the timeline row's copy of this callback
   *  (VideoEditor supplies one handler to both); the preview only ever passes
   *  an id, since it has no deselect affordance of its own. */
  onSelectCaption?:         (id: string | null) => void
  /** Commit a finished drag/resize onto one segment. Also what arms a drag at
   *  all: without it the box only selects. */
  onCaptionSegmentChange?:  (segmentId: string, patch: CaptionEditPatch) => void
  /** "Apply to all" (the captions panel's checkbox). On, and with
   *  `onCaptionAllSegmentsChange` supplied, a drag or resize shows every
   *  caption taking the dragged one's position or size live, and commits it to
   *  every segment through `onCaptionAllSegmentsChange` instead of
   *  `onCaptionSegmentChange`. Absent or false: one segment, as before. */
  applyToAll?:              boolean
  /** Commit a finished drag/resize onto EVERY segment, as the same absolute
   *  values. Only called while `applyToAll` is on. */
  onCaptionAllSegmentsChange?: (patch: CaptionEditAllPatch) => void
  /** Every selected caption id (the timeline's Cmd-click, Shift-click or
   *  marquee), `selectedCaptionId` among them. With "Apply to all" off, a
   *  drag or resize of a selected caption moves or sizes every one of them by
   *  the same relative change, live and on release through
   *  `onCaptionSegmentsChange`. Absent: `[selectedCaptionId]`. */
  selectedCaptionIds?:      readonly string[]
  /** Commit a finished drag/resize onto several segments at once, one patch
   *  per id, as one change. Absent: a selection drag commits the dragged
   *  caption alone, as before. */
  onCaptionSegmentsChange?: (patches: Record<string, CaptionEditAllPatch>) => void
  /** The project's design canvas, `getOverlayDesignCanvas(settings.resolution)`:
   *  the box the templates lay captions out in, and the one render.js captures
   *  them at. Required rather than defaulted to 9:16 — a fixed 1080 × 1920
   *  here made the layer ~1.78× too tall on a landscape project, so captions
   *  anchored near the bottom landed below the frame and were clipped. */
  designCanvas:             [number, number]
}

export default function CaptionPreview({
  track,
  currentTime,
  fps,
  compileOverlay,
  resolveCaptionTemplate,
  selectedCaptionId,
  onSelectCaption,
  onCaptionSegmentChange,
  applyToAll = false,
  onCaptionAllSegmentsChange,
  selectedCaptionIds,
  onCaptionSegmentsChange,
  designCanvas,
}: CaptionPreviewProps) {
  const [RENDER_W, RENDER_H] = designCanvas
  const wrapRef            = useRef<HTMLDivElement>(null)
  const contentRef         = useRef<HTMLDivElement>(null)
  const boxRef             = useRef<HTMLDivElement>(null)
  const [frameW, setFrameW] = useState<number | null>(null)
  const [factory, setFactory] = useState<OverlayFactory | null>(null)
  const [hovered, setHovered] = useState(false)

  // In-flight gesture + its live geometry. `live` is applied to the segment we
  // hand the template (not to the project) so the caption moves under the
  // cursor; the project is written once, on mouseup.
  const [drag, setDrag] = useState<CaptionDragState | null>(null)
  const [live, setLive] = useState<({ id: string } & CaptionGeometry) | null>(null)
  const liveRef = useRef<typeof live>(null)
  // Read through a ref so a host that passes a fresh callback identity per
  // render can't re-subscribe the document listeners mid-gesture.
  const changeRef = useRef(onCaptionSegmentChange)
  changeRef.current = onCaptionSegmentChange
  // "Apply to all" is on only when there is somewhere to send it; read at
  // release through a ref for the same reason as `changeRef`.
  const allMode = applyToAll && !!onCaptionAllSegmentsChange
  const allChangeRef = useRef(allMode ? onCaptionAllSegmentsChange : undefined)
  allChangeRef.current = allMode ? onCaptionAllSegmentsChange : undefined
  // The selection's commit channel, for a drag with a group. Same ref reason.
  const manyChangeRef = useRef(onCaptionSegmentsChange)
  manyChangeRef.current = onCaptionSegmentsChange
  // Read at release: the group's patches are relative to the geometry from
  // before the gesture, which is what the track still holds then.
  // A project's captions can be an object without lines ({}): no captions.
  const allSegs = track.segments ?? NO_SEGMENTS
  const segmentsRef = useRef(allSegs)
  segmentsRef.current = allSegs
  const selectedSet = new Set(selectedCaptionIds ?? (selectedCaptionId ? [selectedCaptionId] : []))

  // Scale the design-canvas layer to fit the actual player size. The player's
  // width is what is observed, and the scale derived from it per render, so a
  // canvas change (the project's resolution) rescales without a resize.
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const obs = new ResizeObserver(([entry]) => {
      setFrameW(entry.contentRect.width)
    })
    obs.observe(el)
    return () => obs.disconnect()
  }, [])
  const scale = frameW === null ? null : frameW / RENDER_W

  // Load the render-engine template for the active style.
  // If the host did not supply resolveCaptionTemplate, render nothing (graceful
  // no-op — host does not support captions).
  useEffect(() => {
    setFactory(null)
    if (!resolveCaptionTemplate) return
    const templateSrc = resolveCaptionTemplate(track.style)
    compileOverlay(templateSrc)
      .then(f  => setFactory(() => f))
      .catch(e => console.warn('[CaptionPreview] failed to load template:', e))
  }, [track.style, compileOverlay, resolveCaptionTemplate])

  const frame    = Math.round(currentTime * fps)
  const lastSeg  = allSegs[allSegs.length - 1]

  // EVERY segment the template is showing, lane-ascending. `activeCaptionSegments`
  // quantizes to `frame / fps` (not raw currentTime) and applies the templates'
  // own `>= start && < end` predicate, so the selection box can never address a
  // segment that is not on screen. Captions have lanes, so more than one can be
  // painted at once — the templates draw them all.
  // `showLang` can hide a language: only the segments the template DRAWS can be addressed.
  const drawn = captionSegmentsToShow(track)
  const activeSegs = activeCaptionSegments({ segments: drawn }, currentTime, fps) as CaptionSegment[]

  // The ONE segment the selection box addresses. With several captions on
  // screen "the active one" is ambiguous, so: the operator's current selection
  // if it is among them (the primary one first, then any other selected
  // caption), otherwise the highest-lane one — the caption painted last, and
  // therefore the one visually on top at that instant.
  // §244: a translation draws inside its source caption's block, so the box
  // (and a drag) addresses that caption, and the box covers both lines.
  const blockOf = (s: CaptionSegment) =>
    (isCaptionTranslation(s) && activeSegs.find(a => !!a.id && !isCaptionTranslation(a) && s.translationOf!.includes(a.id))) || s
  const pickedSeg =
    (selectedCaptionId ? activeSegs.find(s => s.id === selectedCaptionId) : undefined)
    ?? activeSegs.find(s => !!s.id && selectedSet.has(s.id))
    ?? activeSegs[activeSegs.length - 1]
    ?? null
  const targetSeg = pickedSeg ? blockOf(pickedSeg) : null

  // Interactivity requires a stable segment id (backfilled by VideoEditor) and a
  // host that wired at least one caption callback. Without both, the layer stays
  // exactly as it was: a passive, click-through caption overlay.
  const targetId    = targetSeg?.id
  const canInteract = !!targetId && !!(onSelectCaption || onCaptionSegmentChange)
  const isSelected  = canInteract && !!targetId && selectedSet.has(targetId)

  // The box unmounts when the playhead leaves a segment, so a pending
  // mouseleave never arrives and the hover hairline would carry over onto the
  // next segment's box. Drop it whenever the target segment changes; a pointer
  // that really is over the new box gets its mouseenter back on the next move.
  useEffect(() => { setHovered(false) }, [targetId])

  // Theme props for the template: everything on the track except style/segments
  // (handled separately) and googleFonts — not a template prop, but the editor
  // must still LOAD it (see the effect below) so preview and render use the same
  // face. Normalize the legacy lowercase `fontsize` key to the camelCase
  // `fontSize` templates actually read.
  const { style: _style, segments: _segments, showLangs: _showLangs, lang: _lang, googleFonts, fontsize, ...theme } = track
  const themeProps: Record<string, unknown> = { ...theme }
  if (fontsize != null) themeProps.fontSize = fontsize

  // Inject the caption track's Google Fonts so the preview paints the same face
  // the renderer fetches (render.js hands `captions.googleFonts` to
  // bundleComponent, which injects the same stylesheet into the Puppeteer page).
  // Without this, `captions.fontFamily` reaches the template in both paths but
  // only the render has the font file — a silent preview/render divergence.
  // Depend on the joined list rather than the array: `track` is a fresh object
  // on every project edit, and String() flattens both the typed string[] and the
  // bare string persisted projects occasionally carry (see google-fonts.ts).
  // A caption with its own font (per-caption styling) brings its own specs;
  // load the union then, and exactly the track's list otherwise.
  const fontsToLoad = captionFontsFor(
    track.style,
    allSegs.some(s => s.googleFonts !== undefined) ? captionGoogleFonts(track) : googleFonts,
  )
  useEffect(() => { ensureGoogleFontsLoaded(fontsToLoad) }, [String(fontsToLoad)])

  // Live drag preview: overlay the in-flight geometry onto the dragged segment,
  // with "Apply to all" onto every segment as the same absolute value, and
  // otherwise onto the rest of a multi-selection as the same relative change
  // (see `liveCaptionSegments`). The templates read offsetX/offsetY/scale straight
  // off the segment, so this is all it takes for the captions to follow the
  // cursor.
  const segments = live && drag
    ? liveCaptionSegments(allSegs, drag, live, allMode).filter(s => drawn.some(d => d.id !== undefined ? d.id === s.id : d === s))
    : (drawn as CaptionSegment[])

  const element  = (factory && scale !== null)
    ? factory(frame, fps, Math.round((lastSeg?.end ?? 0) * fps), { segments, ...themeProps })
    : null

  // ── Gesture lifecycle ──────────────────────────────────────────────────────
  // Mirrors useDragOverlay's shape (document-level listeners for the life of the
  // gesture, live state during, one commit on mouseup) — see captionDragState.ts
  // for why the maths is duplicated rather than shared.
  useEffect(() => {
    const d = drag
    // `scale === null` is defensive only — a gesture can start only from the
    // box, which renders only when `element` exists, which requires a measured
    // scale. Kept so the metrics below can never be built from a null scale.
    if (!d || scale === null) return
    const metrics = { previewScale: scale, renderW: RENDER_W, renderH: RENDER_H }

    function onMove(e: MouseEvent) {
      // Inside the click slop the press is still just a selection click, so
      // clear any live geometry — that also makes "drag out and back" cancel.
      const next = hasEscapedClickSlop(d!, e.clientX, e.clientY)
        ? { id: d!.id, ...captionDragGeometry(d!, e.clientX, e.clientY, metrics) }
        : null
      setLive(next)
      liveRef.current = next
    }
    function onUp() {
      // Only commit if the pointer actually moved — a bare click selects and
      // must not push an undo step or queue a save.
      const l = liveRef.current
      if (l) {
        const patch = captionDragPatch(d!, l)
        // "Apply to all" wins over a selection; a selection (two or more
        // captions, the dragged one among them) wins over one caption.
        const groupPatches = allChangeRef.current || !manyChangeRef.current
          ? null
          : captionGroupDragPatches(segmentsRef.current, d!, l)
        if (allChangeRef.current) allChangeRef.current(patch)
        else if (groupPatches) manyChangeRef.current!(groupPatches)
        else changeRef.current?.(l.id, patch)
      }
      setDrag(null)
      setLive(null)
      liveRef.current = null
    }

    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
    return () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
  }, [drag, scale, RENDER_W, RENDER_H])

  function startGesture(type: CaptionDragState['type'], e: React.MouseEvent) {
    if (!targetId) return
    // Keep the mousedown from starting a text selection and from reaching the
    // player's play/pause layer underneath.
    e.preventDefault()
    e.stopPropagation()
    // Select and begin the gesture in the same press: unlike overlays (selected
    // from the timeline) the preview box IS the caption's selection affordance,
    // so requiring a separate click first would just cost a click.
    // Pressing a caption that is already part of a multi-selection keeps the
    // selection, so the whole selection moves; pressing any other caption
    // selects it alone, as a plain click does elsewhere.
    const inSelection = selectedSet.has(targetId)
    if (!inSelection) onSelectCaption?.(targetId)
    if (!onCaptionSegmentChange) return
    const g = readCaptionGeometry(targetSeg)
    setDrag({
      id: targetId, type,
      initX: e.clientX, initY: e.clientY,
      initOffsetX: g.offsetX, initOffsetY: g.offsetY, initScale: g.scale,
      // Only a host that can commit several captions at once gets a group;
      // otherwise the live preview would show captions the release leaves.
      group: inSelection && onCaptionSegmentsChange ? [...selectedSet] : undefined,
    })
  }

  // ── Selection box placement ────────────────────────────────────────────────
  // Positioned imperatively (style writes on a ref) rather than through state:
  // the caption content is re-measured after every render — which for
  // word-by-word means every frame of playback — and routing that through
  // setState would cost an extra render per frame and risk a measure→render→
  // measure loop. No dependency array on purpose: it must run after *every*
  // commit, since any of them (new frame, resize, live drag) can move the text.
  useLayoutEffect(() => {
    const box = boxRef.current
    const root = wrapRef.current
    const content = contentRef.current
    if (!box || !root || !content) return
    // Measure the TARGET segment's own subtree, not the whole layer: with two
    // captions on screen the union of both would wrap a box around the pair.
    // A template that emits no `data-caption-id` marker falls back to the whole
    // root inside measureCaptionContentRect, i.e. the pre-lane behaviour.
    const rect = measureCaptionContentRect(content, targetId)
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      box.style.display = 'none'
      return
    }
    // Both rects are in client coords; the root is inset-0 of the player frame,
    // so subtracting it gives offsets in the box's own positioning context.
    const rootRect = root.getBoundingClientRect()
    const w = rect.width  + BOX_PAD * 2
    const h = rect.height + BOX_PAD * 2
    // Keep a grabbable sliver of the box inside the frame. offsetX/offsetY are
    // unbounded and there is no numeric reset control for captions (unlike
    // overlays, whose Transform panel has one), so a segment dragged fully past
    // the frame edge would have BOTH its text and its selection box clipped
    // away by this wrapper's `overflow-hidden` — leaving no way to drag it back
    // short of hand-editing project.json. Dragging is delta-based (see
    // captionDragState.ts), so a clamped box still moves the segment correctly.
    // Captions inside the frame are never clamped, so nothing else changes.
    const left = clampVisible(rect.left - rootRect.left - BOX_PAD, w, rootRect.width)
    const top  = clampVisible(rect.top  - rootRect.top  - BOX_PAD, h, rootRect.height)
    box.style.display = 'block'
    box.style.left    = `${left}px`
    box.style.top     = `${top}px`
    box.style.width   = `${w}px`
    box.style.height  = `${h}px`
  })

  return (
    // zIndex 45 keeps captions above the active <video> (z 1) and overlay items
    // (z `trackIdx + 12`, ≈12–20) — mirroring the final render, where the caption
    // track composites on top — while staying below the editing affordances
    // (selection handles z 50, play button z 100). Without an explicit z-index the
    // root sits at `auto`, so the opaque active video paints over it and captions
    // never appear in the preview.
    <div ref={wrapRef} className="absolute inset-0 pointer-events-none overflow-hidden" style={{ zIndex: 45 }}>
      <OverlayErrorBoundary label={`caption: ${track.style}`} resetKey={track.style}>
        {element && scale !== null && (
          <div ref={contentRef} style={{
            position:        'absolute',
            top: 0, left: 0,
            width:           RENDER_W,
            height:          RENDER_H,
            transform:       `scale(${scale})`,
            transformOrigin: 'top left',
          }}>
            {element}
          </div>
        )}
      </OverlayErrorBoundary>

      {/* Centre/middle snap guides. Same amber hairlines, same z 50, and the
          same `drag.type === 'move'` gate the overlay layer uses, so a snapped
          caption reads identically to a snapped overlay. Only the centre pair
          exists here — caption edge snap is deliberately not implemented (its
          geometry does not transfer; see captionDragState.ts). */}
      {drag?.type === 'move' && live?.snapX && (
        <div className="absolute top-0 bottom-0 left-1/2 w-px bg-amber-400 pointer-events-none" style={{ zIndex: 50 }} />
      )}
      {drag?.type === 'move' && live?.snapY && (
        <div className="absolute left-0 right-0 top-1/2 h-px bg-amber-400 pointer-events-none" style={{ zIndex: 50 }} />
      )}

      {/* Selection box — the only interactive part of the caption layer. z 50
          matches the overlay selection handles (see the layering note above);
          the wrapper stays click-through so only the box itself catches events. */}
      {element && canInteract && (
        <div className="absolute inset-0" style={{ zIndex: 50, pointerEvents: 'none' }}>
          <div
            ref={boxRef}
            onMouseDown={(e) => startGesture('move', e)}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            style={{
              // left/top/width/height are written by the layout effect above.
              position:      'absolute',
              display:       'none',
              pointerEvents: 'auto',
              touchAction:   'none',
              cursor:        isSelected ? (drag?.type === 'move' ? 'grabbing' : 'grab') : 'pointer',
              // Unselected captions show a hairline on hover only — a permanent
              // outline around every caption would be noise during review.
              outline:       isSelected ? '2px solid var(--editor-selection)'
                           : hovered    ? '1px dashed var(--editor-selection)'
                           : 'none',
            }}
          >
            {isSelected && onCaptionSegmentChange && CORNERS.map(([corner, fx, fy]) => (
              <div
                key={corner}
                onMouseDown={(e) => startGesture(`resize-${corner}`, e)}
                style={{
                  position: 'absolute',
                  left: `calc(${fx * 100}% - 6px)`,
                  top:  `calc(${fy * 100}% - 6px)`,
                  width: 12, height: 12, backgroundColor: '#fff',
                  border: '1.5px solid var(--editor-selection)', borderRadius: 2,
                  cursor: corner === 'nw' || corner === 'se' ? 'nwse-resize' : 'nesw-resize',
                  pointerEvents: 'auto', touchAction: 'none',
                }}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
