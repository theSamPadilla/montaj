/**
 * The timeline scrollbar's math: where the handle sits for a viewport, and
 * what viewport a handle drag, an end drag or a press on the bare bar means.
 * All pure, over the same `Viewport` the canvas draws through.
 */
import { describe, it, expect } from 'vitest'
import { MAX_PX_PER_SECOND, maxScrollSeconds, visibleDuration, type Viewport } from '../viewport'
import { dragThumbEdge, jumpThumbTo, panThumbBy, scrollSpanSeconds, thumbGeometry } from '../scrollbar'

const vp = (o: Partial<Viewport> = {}): Viewport => ({ pxPerSecond: 50, scrollSeconds: 20, widthPx: 1000, ...o })

// 100s timeline, 20s visible (50px/s across 1000px), scrolled to 20s.
// maxScroll = 100 - 20 + 20 * 0.25 = 85, span = 85 + 20 = 105.
// On a 1050px bar: handle 200px wide, left at 20/85 * 850 = 200px.
const T = 100
const TRACK = 1050

describe('scrollSpanSeconds', () => {
  it('is the scroll range plus one screenful', () => {
    expect(scrollSpanSeconds(vp(), T)).toBe(105)
  })
})

describe('thumbGeometry', () => {
  it('sizes the handle to the visible share and places it at the scroll position', () => {
    const g = thumbGeometry(vp(), T, TRACK, 24)
    expect(g.widthPx).toBeCloseTo(200)
    expect(g.leftPx).toBeCloseTo(200)
  })

  it('fills the bar when the content already fits (no scroll range)', () => {
    // 10s project zoomed out to 20s visible: maxScroll = max(0, 10 - 20 + 5) = 0.
    const g = thumbGeometry(vp({ pxPerSecond: 50, scrollSeconds: 0 }), 10, TRACK, 24)
    expect(g).toEqual({ leftPx: 0, widthPx: TRACK })
  })

  it('never draws the handle narrower than the minimum, and still reaches both ends', () => {
    // 2000s project at 1000px/s: 1s visible, a natural handle under 1px.
    const deep = vp({ pxPerSecond: 1000, scrollSeconds: 0 })
    const start = thumbGeometry(deep, 2000, TRACK, 24)
    expect(start).toEqual({ leftPx: 0, widthPx: 24 })
    const end = thumbGeometry({ ...deep, scrollSeconds: maxScrollSeconds(deep, 2000) }, 2000, TRACK, 24)
    expect(end.leftPx + end.widthPx).toBeCloseTo(TRACK)
  })

  it('collapses to nothing before the first layout', () => {
    expect(thumbGeometry(vp({ pxPerSecond: 0 }), T, TRACK, 24)).toEqual({ leftPx: 0, widthPx: 0 })
    expect(thumbGeometry(vp(), T, 0, 24)).toEqual({ leftPx: 0, widthPx: 0 })
  })
})

describe('panThumbBy', () => {
  it('moves the scroll by the handle travel, proportionally to the scroll range', () => {
    // 850px of handle travel covers 85s of scroll: 85px is 8.5s.
    expect(panThumbBy(vp(), 85, TRACK, 200, T).scrollSeconds).toBeCloseTo(28.5)
  })

  it('clamps at both ends of the range', () => {
    expect(panThumbBy(vp(), -10_000, TRACK, 200, T).scrollSeconds).toBe(0)
    expect(panThumbBy(vp(), 10_000, TRACK, 200, T).scrollSeconds).toBeCloseTo(85)
  })

  it('does nothing when the handle fills the bar', () => {
    const fits = vp({ scrollSeconds: 0 })
    expect(panThumbBy(fits, 50, TRACK, TRACK, 10)).toBe(fits)
  })

  it('leaves zoom alone', () => {
    expect(panThumbBy(vp(), 85, TRACK, 200, T).pxPerSecond).toBe(50)
  })
})

describe('jumpThumbTo', () => {
  it('centres the handle on the pressed point', () => {
    // Centre of the bar → handle left at 425 of 850 travel → half of 85s.
    expect(jumpThumbTo(vp(), 525, TRACK, 200, T).scrollSeconds).toBeCloseTo(42.5)
  })

  it('clamps a press near either end', () => {
    expect(jumpThumbTo(vp(), 5, TRACK, 200, T).scrollSeconds).toBe(0)
    expect(jumpThumbTo(vp(), TRACK - 5, TRACK, 200, T).scrollSeconds).toBeCloseTo(85)
  })
})

describe('dragThumbEdge', () => {
  const endFrac = (v: Viewport, total: number) => {
    const g = thumbGeometry(v, total, TRACK, 0)
    return (g.leftPx + g.widthPx) / TRACK
  }
  const startFrac = (v: Viewport, total: number) => thumbGeometry(v, total, TRACK, 0).leftPx / TRACK

  it('dragging the right end zooms with the left end pinned, and the right end lands under the pointer', () => {
    const next = dragThumbEdge(vp(), 'end', 0.5, T)
    expect(next.scrollSeconds).toBeCloseTo(20)
    expect(next.pxPerSecond).toBeCloseTo(1000 / (30 / 0.875))
    expect(endFrac(next, T)).toBeCloseTo(0.5)
  })

  it('dragging the left end zooms with the right end pinned, and the left end lands under the pointer', () => {
    const before = vp()
    const rightTime = before.scrollSeconds + visibleDuration(before)
    const next = dragThumbEdge(before, 'start', 0.1, T)
    expect(next.scrollSeconds + visibleDuration(next)).toBeCloseTo(rightTime)
    expect(startFrac(next, T)).toBeCloseTo(0.1)
  })

  it('a shorter handle zooms in, a longer one zooms out', () => {
    expect(dragThumbEdge(vp(), 'end', 0.3, T).pxPerSecond).toBeGreaterThan(50)
    expect(dragThumbEdge(vp(), 'end', 0.8, T).pxPerSecond).toBeLessThan(50)
  })

  it('dragging an end past the other end clamps to the deepest zoom instead of flipping', () => {
    const endPast = dragThumbEdge(vp(), 'end', 0.1, T)
    expect(endPast.pxPerSecond).toBe(MAX_PX_PER_SECOND)
    expect(endPast.scrollSeconds).toBeCloseTo(20)
    const startPast = dragThumbEdge(vp(), 'start', 0.9, T)
    expect(startPast.pxPerSecond).toBe(MAX_PX_PER_SECOND)
    expect(Number.isFinite(startPast.scrollSeconds)).toBe(true)
  })

  it('stays inside the legal zoom and scroll range when dragged far out', () => {
    const out = dragThumbEdge(vp({ scrollSeconds: 0 }), 'end', 5, T)
    expect(out.pxPerSecond).toBeGreaterThan(0)
    expect(out.scrollSeconds).toBe(0)
  })
})
