import { useEffect, useRef, useState } from 'react'
import { dragThumbEdge, jumpThumbTo, panThumbBy, scrollSpanSeconds, thumbGeometry } from './canvas/scrollbar'
import { maxScrollSeconds, useViewportValue, visibleDuration, type ViewportStore } from './canvas/viewport'

/** Narrowest the handle is drawn, so a deep zoom on a long project still
 *  leaves something to grab (and room for both ends plus a middle). */
const MIN_THUMB_PX = 24

type Part = 'thumb' | 'start' | 'end' | 'track'

const tint = (pct: number) => `color-mix(in srgb, var(--editor-text) ${pct}%, transparent)`

/**
 * The horizontal scrollbar under the timeline's tracks. The handle is the part
 * of the timeline on screen: drag it to pan, press the bare bar to jump there
 * (and keep dragging), drag either end of the handle to zoom with the other
 * end held still. All the math is in `canvas/scrollbar.ts`.
 *
 * It subscribes to the viewport itself, like `CanvasZoomBadge`, so a pan or
 * zoom re-renders this bar and nothing else in Timeline.
 *
 * Mouse events with window-level move/up listeners, like the canvas surface:
 * a drag keeps tracking when the pointer leaves the thin bar. The press stops
 * propagation and the bar is `data-timeline-chrome`, so Timeline's background
 * click never seeks or clears the selection from here.
 */
export default function TimelineScrollbar({ store, totalDuration }: { store: ViewportStore; totalDuration: number }) {
  const viewport = useViewportValue(store)
  const barRef = useRef<HTMLDivElement>(null)
  const endDragRef = useRef<(() => void) | null>(null)
  const [dragging, setDragging] = useState(false)

  useEffect(() => () => endDragRef.current?.(), [])

  if (totalDuration <= 0 || viewport.pxPerSecond <= 0 || viewport.widthPx <= 0) return null

  // The bar sits in the canvas' own column, so it is exactly the surface's
  // width: the viewport's width is the bar's width.
  const trackPx = viewport.widthPx
  const thumb = thumbGeometry(viewport, totalDuration, trackPx, MIN_THUMB_PX)
  const max = maxScrollSeconds(viewport, totalDuration)

  function onMouseDown(e: React.MouseEvent<HTMLDivElement>) {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const bar = barRef.current
    if (!bar) return
    endDragRef.current?.()

    const barLeft = bar.getBoundingClientRect().left
    const startX = e.clientX - barLeft
    const partEl = (e.target as HTMLElement).closest('[data-scrollbar-part]') as HTMLElement | null
    const part = (partEl?.dataset.scrollbarPart ?? 'track') as Part
    let vp0 = store.get()
    let move: (x: number) => void

    if (part === 'start' || part === 'end') {
      // Grab-relative: where the end sits in the scroll model can differ from
      // where it is drawn (a minimum-width handle), so remember the offset at
      // the press and the end does not jump to the pointer on the first move.
      const span = scrollSpanSeconds(vp0, totalDuration)
      const edgeTime = part === 'end' ? vp0.scrollSeconds + visibleDuration(vp0) : vp0.scrollSeconds
      const offset = (span > 0 ? edgeTime / span : 0) - startX / trackPx
      move = x => store.set(dragThumbEdge(vp0, part, x / trackPx + offset, totalDuration))
    } else {
      if (part === 'track') {
        vp0 = jumpThumbTo(vp0, startX, trackPx, thumb.widthPx, totalDuration)
        store.set(vp0)
      }
      const thumbPx = thumb.widthPx
      move = x => store.set(panThumbBy(vp0, x - startX, trackPx, thumbPx, totalDuration))
    }

    const onMove = (ev: MouseEvent) => move(ev.clientX - barLeft)
    const end = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', end)
      window.removeEventListener('blur', end)
      endDragRef.current = null
      setDragging(false)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', end)
    window.addEventListener('blur', end)
    endDragRef.current = end
    setDragging(true)
  }

  return (
    <div
      ref={barRef}
      data-timeline-chrome=""
      role="scrollbar"
      aria-label="Timeline scroll"
      aria-orientation="horizontal"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={max > 0 ? Math.round((viewport.scrollSeconds / max) * 100) : 0}
      // In the column's bottom padding (`pb-4` on the column, `-mb-4` here), so
      // the canvas' pane fill, which leaves the padding below the surface clear,
      // leaves room for this bar too and the pane does not start scrolling.
      // `sticky` keeps it at the bottom of the pane when the tracks are taller
      // than the pane; the surface colour hides the tracks scrolling under it.
      className="sticky bottom-0 z-30 -mb-4 h-3 w-full shrink-0 cursor-pointer bg-[var(--editor-surface)]"
      onMouseDown={onMouseDown}
      onClick={e => e.stopPropagation()}
    >
      <div
        className="pointer-events-none absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full"
        style={{ background: tint(8) }}
      />
      <div
        data-scrollbar-part="thumb"
        className={`absolute inset-y-0 ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
        style={{ left: thumb.leftPx, width: thumb.widthPx }}
      >
        <div
          className="pointer-events-none absolute inset-x-0 top-1/2 h-2 -translate-y-1/2 rounded-full transition-colors"
          style={{ background: tint(dragging ? 45 : 28) }}
        />
        <EndGrip part="start" />
        <EndGrip part="end" />
      </div>
    </div>
  )
}

/** One end of the handle: an 8px zone that zooms when dragged, with a short
 *  grip line so the end reads as something to pull. */
function EndGrip({ part }: { part: 'start' | 'end' }) {
  return (
    <div
      data-scrollbar-part={part}
      className={`absolute inset-y-0 ${part === 'start' ? 'left-0' : 'right-0'} flex w-2 cursor-ew-resize items-center justify-center rounded-full opacity-60 hover:opacity-100`}
    >
      <span className="pointer-events-none h-1.5 w-px rounded-full" style={{ background: tint(70) }} />
    </div>
  )
}
