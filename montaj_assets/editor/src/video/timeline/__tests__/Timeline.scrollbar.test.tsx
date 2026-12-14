/// <reference types="vitest/globals" />
/**
 * The scrollbar under the timeline's tracks: drag the handle to pan, press the
 * bare bar to jump, drag an end of the handle to zoom. Mounted inside the real
 * Timeline so it drives the same viewport store the canvas draws through.
 *
 * Numbers: 10s of content fits as 15s of timeline (content + 5s headroom) on
 * the harness' 1000px surface. At fit 15s are visible, the scroll range is the
 * 25% overscroll (3.75s), so the bar spans 18.75s: an 800px handle with 200px
 * of travel. The bar's own rect is the harness' non-surface rect (left 0), so
 * a clientX here is an x along the bar.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, fireEvent, screen } from '@testing-library/react'
import type { Project } from '../../../types'
import { createPlaybackClock } from '../../playback-clock'
import Timeline from '../Timeline'
import { installCanvasHarness } from './_canvasSelect'

let uninstall: () => void
beforeEach(() => { uninstall = installCanvasHarness() })
afterEach(() => { cleanup(); uninstall() })

function makeProject(): Project {
  return {
    id: 'p1',
    status: 'draft',
    settings: { resolution: [1080, 1920], fps: 30 },
    tracks: [[{ id: 'clip-0', type: 'video', src: 'a.mp4', start: 0, end: 10, inPoint: 0, outPoint: 10 }]],
  } as unknown as Project
}

function mount() {
  const clock = createPlaybackClock(4)
  const onSelectIds = vi.fn()
  const utils = render(
    <Timeline project={makeProject()} clock={clock} selectedIds={['clip-0']} onSelectIds={onSelectIds} />,
  )
  const bar = screen.getByRole('scrollbar', { name: 'Timeline scroll' })
  const part = (name: string) => bar.querySelector(`[data-scrollbar-part="${name}"]`) as HTMLElement
  return { clock, onSelectIds, bar, part, ...utils }
}

function drag(target: HTMLElement, fromX: number, toX: number) {
  fireEvent.mouseDown(target, { button: 0, clientX: fromX })
  fireEvent.mouseMove(window, { clientX: toX })
  fireEvent.mouseUp(window, { clientX: toX })
}

const px = (el: HTMLElement, prop: 'left' | 'width') => parseFloat(el.style[prop])

const zoomBadge = () => Number(screen.getByText(/×$/).textContent!.replace('×', ''))

describe('Timeline scrollbar', () => {
  it('shows the handle sized to what is on screen', () => {
    const { part } = mount()
    expect(px(part('thumb'), 'width')).toBeCloseTo(800)
    expect(px(part('thumb'), 'left')).toBeCloseTo(0)
  })

  it('dragging the handle pans the timeline', () => {
    const { part } = mount()
    drag(part('thumb'), 400, 500)
    expect(px(part('thumb'), 'left')).toBeCloseTo(100)
    expect(zoomBadge()).toBe(1)
  })

  it('stops following the pointer once released', () => {
    const { part } = mount()
    drag(part('thumb'), 400, 450)
    fireEvent.mouseMove(window, { clientX: 600 })
    expect(px(part('thumb'), 'left')).toBeCloseTo(50)
  })

  it('pressing the bare bar jumps there', () => {
    const { bar, part } = mount()
    fireEvent.mouseDown(bar, { button: 0, clientX: 990 })
    fireEvent.mouseUp(window, { clientX: 990 })
    expect(px(part('thumb'), 'left')).toBeCloseTo(200)
  })

  it('dragging the right end of the handle inwards zooms in', () => {
    const { part } = mount()
    drag(part('end'), 800, 400)
    expect(zoomBadge()).toBeGreaterThan(1)
    expect(px(part('thumb'), 'left')).toBeCloseTo(0)
  })

  it('dragging the left end of the handle zooms in with the right end held', () => {
    const { part } = mount()
    drag(part('start'), 0, 300)
    expect(zoomBadge()).toBeGreaterThan(1)
  })

  it('a press on the bar neither seeks nor clears the selection', () => {
    const { bar, clock, onSelectIds } = mount()
    fireEvent.mouseDown(bar, { button: 0, clientX: 990 })
    fireEvent.mouseUp(window, { clientX: 990 })
    fireEvent.click(bar, { clientX: 990 })
    expect(onSelectIds).not.toHaveBeenCalled()
    expect(clock.get()).toBe(4)
  })

  it('ignores a right-button press', () => {
    const { bar, part } = mount()
    fireEvent.mouseDown(bar, { button: 2, clientX: 990 })
    expect(px(part('thumb'), 'left')).toBeCloseTo(0)
  })
})
