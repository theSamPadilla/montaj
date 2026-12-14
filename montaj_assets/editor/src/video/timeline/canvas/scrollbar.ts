/**
 * The timeline scrollbar's math: a horizontal bar under the tracks whose
 * handle shows which part of the timeline is on screen. Drag the handle to
 * pan, press the bare bar to jump there, drag either end of the handle to
 * zoom with the other end held still.
 *
 * Everything here is pure, over the same `Viewport` the canvas draws through,
 * so the bar and the surface can never disagree about where the view is.
 *
 * The bar maps the whole scrollable range, not just the content: its span is
 * `maxScrollSeconds + visibleDuration`, so the handle reaches the bar's right
 * end exactly when the view is scrolled as far as it can go (including the
 * overscroll headroom past the last clip).
 */

import {
  MAX_PX_PER_SECOND,
  OVERSCROLL_FRACTION,
  clampPxPerSecond,
  clampScrollSeconds,
  maxScrollSeconds,
  visibleDuration,
  type Viewport,
} from './viewport'

/** Seconds the whole bar stands for: the scroll range plus one screenful. */
export function scrollSpanSeconds(vp: Viewport, totalDuration: number): number {
  return maxScrollSeconds(vp, totalDuration) + visibleDuration(vp)
}

/** Where to draw the handle on a bar `trackPx` wide. The handle is never
 *  narrower than `minThumbPx` (deep zoom on a long project would otherwise
 *  leave a sliver too thin to grab); its travel is the bar minus its own
 *  width, so it still reaches both ends exactly. */
export function thumbGeometry(
  vp: Viewport,
  totalDuration: number,
  trackPx: number,
  minThumbPx: number,
): { leftPx: number; widthPx: number } {
  if (trackPx <= 0 || vp.pxPerSecond <= 0) return { leftPx: 0, widthPx: 0 }
  const span = scrollSpanSeconds(vp, totalDuration)
  const natural = span > 0 ? (visibleDuration(vp) / span) * trackPx : trackPx
  const widthPx = Math.min(trackPx, Math.max(Math.min(minThumbPx, trackPx), natural))
  const max = maxScrollSeconds(vp, totalDuration)
  const leftPx = max > 0 ? (vp.scrollSeconds / max) * (trackPx - widthPx) : 0
  return { leftPx, widthPx }
}

/** Pan for a handle dragged `dxPx` from where it was when the drag started
 *  (`vp0`). The handle's travel (`trackPx - thumbPx`) covers the scroll range. */
export function panThumbBy(vp0: Viewport, dxPx: number, trackPx: number, thumbPx: number, totalDuration: number): Viewport {
  const travel = trackPx - thumbPx
  if (travel <= 0) return vp0
  const max = maxScrollSeconds(vp0, totalDuration)
  const scrollSeconds = clampScrollSeconds(vp0.scrollSeconds + (dxPx / travel) * max, vp0, totalDuration)
  return scrollSeconds === vp0.scrollSeconds ? vp0 : { ...vp0, scrollSeconds }
}

/** Jump so the handle is centred on `xPx` (a press on the bare bar). */
export function jumpThumbTo(vp: Viewport, xPx: number, trackPx: number, thumbPx: number, totalDuration: number): Viewport {
  const travel = trackPx - thumbPx
  if (travel <= 0) return vp
  const frac = Math.min(1, Math.max(0, (xPx - thumbPx / 2) / travel))
  const scrollSeconds = clampScrollSeconds(frac * maxScrollSeconds(vp, totalDuration), vp, totalDuration)
  return scrollSeconds === vp.scrollSeconds ? vp : { ...vp, scrollSeconds }
}

/**
 * Zoom by dragging one end of the handle to `frac` (0..1 along the bar), with
 * the other end's TIME held still. Solved so the dragged end lands under the
 * pointer on the bar as it will be redrawn, not the bar as it was: the span
 * itself depends on the zoom (`T + k·v` while there is a scroll range, with
 * k the overscroll fraction and v the visible seconds), so
 *
 *   right end, left time s held:   (s + v) / (T + k·v) = frac
 *                                  v = (frac·T - s) / (1 - k·frac)
 *   left end, right time r held:   (r - v) / (T + k·v) = frac
 *                                  v = (r - frac·T) / (1 + k·frac)
 *
 * A pointer dragged past the other end (v ≤ 0) clamps to the deepest zoom
 * rather than flipping the handle inside out.
 */
export function dragThumbEdge(vp0: Viewport, edge: 'start' | 'end', frac: number, totalDuration: number): Viewport {
  if (vp0.pxPerSecond <= 0 || vp0.widthPx <= 0) return vp0
  const k = OVERSCROLL_FRACTION
  const T = totalDuration
  const s0 = vp0.scrollSeconds
  const r0 = s0 + visibleDuration(vp0)
  const visible = edge === 'end'
    ? (frac * T - s0) / (1 - k * frac)
    : (r0 - frac * T) / (1 + k * frac)
  const wanted = visible > 0 && Number.isFinite(visible) ? vp0.widthPx / visible : MAX_PX_PER_SECOND
  const pxPerSecond = clampPxPerSecond(wanted, vp0.widthPx, T)
  const zoomed: Viewport = { ...vp0, pxPerSecond }
  const scroll = edge === 'end' ? s0 : r0 - visibleDuration(zoomed)
  return { ...zoomed, scrollSeconds: clampScrollSeconds(scroll, zoomed, T) }
}
