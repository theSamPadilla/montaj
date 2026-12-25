import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent, cleanup, within } from '@testing-library/react'
import type { EditorAdapter, Project } from '../../types'
import type { CaptionSegment } from '../../schema'
import type { PlaybackClock } from '../playback-clock'
import { formatTimecode } from '../timecode'
import VideoEditor from '../VideoEditor'

/**
 * The playhead ticks ~60 times a second during playback. The review surface
 * does not read it: the timecode, the crop tool and the caption list each do,
 * on their own. These pin what each one shows, and what a tick re-renders.
 *
 * The preview is a stub that hands out the clock, so a test IS the playback
 * engine. The timeline is a stub that counts: `ReviewSurface` renders it
 * directly, with fresh props every time, so it renders when the surface does.
 */
const seen = vi.hoisted(() => ({
  clock: null as PlaybackClock | null,
  surface: 0,
  list: 0,
  select: (_ids: string[]) => {},
  crop: null as null | { initialCrop?: { x: number } },
}))

vi.mock('../preview/PreviewPlayer', () => ({
  default: ({ clock }: { clock: PlaybackClock }) => { seen.clock = clock; return null },
}))
vi.mock('../timeline/Timeline', () => ({
  default: ({ onSelectIds }: { onSelectIds: (ids: string[]) => void }) => { seen.surface++; seen.select = onSelectIds; return null },
}))
vi.mock('../CaptionListPanel', async importOriginal => {
  const actual = await importOriginal<typeof import('../CaptionListPanel')>()
  const Panel = actual.default
  return { ...actual, default: (props: Parameters<typeof Panel>[0]) => { seen.list++; return <Panel {...props} /> } }
})
vi.mock('../../crop/VideoSourceCropModal', () => ({
  VideoSourceCropModal: (props: { initialCrop?: { x: number } }) => { seen.crop = props; return null },
}))

const FRAME = 1 / 30

function makeProject(extra: Record<string, unknown> = {}): Project {
  return {
    id: 'p1', name: 'Test', status: 'draft', editingPrompt: '', projectType: 'video',
    settings: { resolution: [1080, 1920], fps: 30 },
    tracks: [[{ id: 'clip-0', type: 'video', src: 'a.mp4', start: 0, end: 100, inPoint: 0, outPoint: 100 }]],
    audio: { tracks: [] }, assets: [],
    ...extra,
  } as unknown as Project
}

const caption = (id: string, start: number, end: number, lane = 0): CaptionSegment =>
  ({ id, start, end, text: id, ...(lane ? { lane } : {}), words: [{ word: id, start, end }] })

function mount(project: Project) {
  let push: (p: Project) => void = () => {}
  const adapter = {
    loadProject: async () => project,
    saveProject: vi.fn(async () => {}),
    subscribe: (_id: string, onFrame: (p: Project) => void) => { push = onFrame; return () => {} },
    render: async function* () {},
    resolveImageSrc: (el: { src: string }) => el.src,
    compileOverlay: async () => () => null,
    listGlobalOverlays: async () => [],
    listSystemOverlays: async () => [],
    uploadFile: async () => '/path',
    fileUrl: (path: string) => path,
  } as unknown as EditorAdapter<Project>
  render(<VideoEditor project={project} adapter={adapter} />)
  return { push: (p: Project) => act(() => push(p)) }
}

const tick = (t: number) => act(() => seen.clock!.set(t))

beforeEach(() => {
  window.localStorage.clear()
  Element.prototype.scrollIntoView = vi.fn()
  // jsdom has no Web Audio; the editor builds its drag-scrub source on mount.
  vi.stubGlobal('AudioContext', class {
    state = 'running'
    destination = {}
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} } }
    close() {}
  })
  Object.assign(seen, { clock: null, surface: 0, list: 0, crop: null })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('a tick of the playhead', () => {
  it('with 400 captions, 60 frames redraw the list only at a caption edge and the surface never', () => {
    // 0.5 s of caption, 0.1 s of gap, from 0.
    const segments = Array.from({ length: 400 }, (_, i) => caption(`c${i}`, i * 0.6, i * 0.6 + 0.5))
    mount(makeProject({ captions: { style: 'clean', segments } }))
    tick(12.05)
    const edges = segments.flatMap(s => [s.start, s.end])
    const surface = seen.surface
    const list = seen.list

    let crossed = 0
    let last = 12.05
    for (let f = 1; f <= 60; f++) {
      const t = 12.05 + f * FRAME
      if (edges.some(e => e > last && e <= t)) crossed++
      last = t
      tick(t)
    }

    expect(crossed).toBeGreaterThan(3)
    expect(seen.list - list).toBe(crossed)
    expect(seen.surface - surface).toBe(0)
  })

  it('moves the timecode: forward, one frame, backward, past the end', () => {
    mount(makeProject())
    const readout = screen.getByTestId('preview-timecode')
    const shows = (t: number) => `${formatTimecode(Math.min(t, 100))} / ${formatTimecode(100)}`
    expect(readout.textContent).toBe(shows(0))
    for (const t of [FRAME, 2 * FRAME, 3, 3 + FRAME, 3, 61.25, 0.5, 99.99, 100, 115, 0]) {
      tick(t)
      expect(readout.textContent).toBe(shows(t))
    }
  })
})

describe('the highlighted caption rows', () => {
  // Overlaps in a second lane, a gap (4 to 5), and two captions that touch.
  const segments = [
    caption('a', 1, 2), caption('b', 2, 3), caption('c', 2.5, 4, 1), caption('d', 5, 6), caption('e', 5.2, 5.4, 1),
  ]
  const TIMES = [0, 0.99, 1, 1.5, 2 - 1e-9, 2, 2.5, 3, 3.99, 4, 4.5, 5, 5.2, 5.4, 6, 7, 2.6, 1.2, 0.5, 5.3]

  const highlighted = () => within(screen.getByRole('list', { name: 'Caption segments' }))
    .getAllByRole('listitem')
    .filter(row => row.className.includes('border-indigo-500/30'))
    .map(row => row.querySelector('[contenteditable]')!.textContent)
    .sort()
  const active = (segs: CaptionSegment[], t: number) => segs.filter(s => t >= s.start && t < s.end).map(s => s.id).sort()

  it('are those active at the playhead, going forward, back and through gaps', () => {
    mount(makeProject({ captions: { style: 'clean', segments } }))
    for (const t of TIMES) {
      tick(t)
      expect([t, highlighted()]).toEqual([t, active(segments, t)])
    }
  })

  it('follow captions edited during playback, before the next tick and after', () => {
    const { push } = mount(makeProject({ captions: { style: 'clean', segments } }))
    tick(4.5)
    expect(highlighted()).toEqual([])
    const edited = [...segments, caption('f', 4.4, 4.7)]
    push(makeProject({ captions: { style: 'clean', segments: edited } }))
    expect(highlighted()).toEqual(['f'])
    for (const t of [4.6, 4.7, 4.4, 4.39, 5.3]) {
      tick(t)
      expect([t, highlighted()]).toEqual([t, active(edited, t)])
    }
  })

  it('never scroll the list; a selection during playback scrolls its row once', () => {
    mount(makeProject({ captions: { style: 'clean', segments } }))
    for (const t of TIMES) tick(t)
    const scroll = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>
    expect(scroll).not.toHaveBeenCalled()

    // jsdom lays nothing out, so give the list a box the row is outside of.
    const list = screen.getByRole('list', { name: 'Caption segments' })
    list.getBoundingClientRect = () => ({ top: -20, bottom: -10 } as DOMRect)
    act(() => seen.select(['d']))
    tick(5.5)
    tick(6.5)
    expect(scroll).toHaveBeenCalledTimes(1)
  })
})

describe('the crop tool', () => {
  it('follows the crop keyframes as the playhead moves', () => {
    const still = {
      id: 'img-0', type: 'image', src: 'a.png', start: 2, end: 6,
      keyframes: [{ prop: 'cropX', points: [{ t: 0, value: 0 }, { t: 4, value: 0.4 }] }],
      sourceCrop: { x: 0, y: 0, w: 0.5, h: 0.5 },
    }
    mount(makeProject({ tracks: [[still]] }))
    act(() => seen.select(['img-0']))
    fireEvent.click(screen.getByRole('button', { name: 'Crop source' }))
    for (const [t, x] of [[2, 0], [3, 0.1], [4, 0.2], [6, 0.4], [9, 0.4], [3, 0.1], [0, 0]]) {
      tick(t)
      expect(seen.crop!.initialCrop!.x).toBeCloseTo(x, 6)
    }
  })
})
