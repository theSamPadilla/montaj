/**
 * SP5 T7 — canvas filmstrip rendering: the visibility fetch gate, the
 * ported sheet-index fetch-state store, tile selection + source-rect math,
 * and the draw hooks wired into `drawClipRect`/`drawTimelineContent` (draw.ts,
 * composed with T6's waveform). Follows waveforms.test.ts's (T6) conventions
 * throughout.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { VisualItem } from '../../../../schema'
import type { FilmstripIndex, FilmstripSheet, Project } from '../../../../types'
import {
  FILMSTRIP_CELL_ASPECT,
  FilmstripStore,
  centerCropTo,
  clipTimeToSourceTime,
  defaultSheetImageLoader,
  drawFilmstripTiles,
  flattenTiles,
  nearestTile,
  OVERLAY_SETTLE_MS,
  OVERLAY_RESETTLE_MS,
  isCaptionOverlay,
  scene3dRequestProps,
  scene3dWatchPath,
  stableJson,
  tileSourceRect,
  type FilmstripQueryContext,
  type FilmstripTileDraw,
  type LoadedSheetImage,
  type SheetImageLoader,
} from '../filmstrips'
import {
  computeTimelineLayout,
  drawTimelineContent,
  type DrawContext,
  type Rect,
  type TimelineScene,
} from '../draw'
import { FETCH_RETRY_COOLDOWN_MS, type WaveformColumn } from '../waveforms'
import { clipBands } from '../clip-bands'
import { BASE_VISUAL_ROW_RENDER_HEIGHT_PX } from '../../timeline-model'
import type { Viewport } from '../viewport'

// ── Recording context (mirrors waveforms.test.ts's convention) ───────────

interface RecordedCall { method: string; args: unknown[] }

function recordingContext() {
  const calls: RecordedCall[] = []
  const props: Record<string, unknown> = {}
  const proxy = new Proxy({}, {
    get(_t, prop: string) {
      if (prop in props) return props[prop]
      if (prop === 'createLinearGradient') {
        return (...args: unknown[]) => {
          calls.push({ method: 'createLinearGradient', args })
          return { addColorStop: (...s: unknown[]) => calls.push({ method: 'addColorStop', args: s }) } as unknown as CanvasGradient
        }
      }
      return (...args: unknown[]) => { calls.push({ method: prop, args }) }
    },
    set(_t, prop: string, value: unknown) {
      props[prop] = value
      calls.push({ method: `set:${prop}`, args: [value] })
      return true
    },
  }) as unknown as DrawContext
  return { ctx: proxy, calls, of: (m: string) => calls.filter(c => c.method === m) }
}

// ── Fixtures ─────────────────────────────────────────────────────────────

function clip(over: Partial<VisualItem> = {}): VisualItem {
  return { id: 'c0', type: 'video', src: 'a.mp4', start: 0, end: 10, ...over }
}

function rect(over: Partial<Rect> = {}): Rect {
  return { x: 0, y: 0, width: 100, height: BASE_VISUAL_ROW_RENDER_HEIGHT_PX, ...over }
}

function filmstripIndexFixture(over: Partial<FilmstripIndex> = {}): FilmstripIndex {
  return {
    interval: 1,
    tileWidth: 160,
    sheets: [
      {
        path: 'sheet0.jpg',
        cols: 5,
        rows: 2,
        tiles: Array.from({ length: 10 }, (_, i) => ({ t: i, row: Math.floor(i / 5), col: i % 5 })),
      },
    ],
    ...over,
  }
}

function loadedImage(width = 800, height = 320): LoadedSheetImage {
  return { image: {} as CanvasImageSource, width, height }
}

function fakeLoader(image: LoadedSheetImage = loadedImage()): SheetImageLoader {
  return vi.fn().mockResolvedValue(image)
}

function queryCtx(over: Partial<FilmstripQueryContext> = {}): FilmstripQueryContext {
  return {
    projectId: 'p1',
    getFilmstrip: vi.fn().mockResolvedValue(filmstripIndexFixture()),
    fileUrl: (p: string) => `/files/${p}`,
    viewport: { pxPerSecond: 200, scrollSeconds: 0, widthPx: 1000 },
    onReady: vi.fn(),
    loader: fakeLoader(),
    ...over,
  }
}

/** Flush the microtask queue so a mocked fetcher's `.then()`/`.catch()` runs. */
function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

// ── Cell sizing ────────────────────────────────────────────────────────────

describe('FILMSTRIP_CELL_ASPECT', () => {
  it('is square — the 9:16 footage this edits would otherwise draw as slivers', () => {
    expect(FILMSTRIP_CELL_ASPECT).toBe(1)
  })
})

describe('centerCropTo', () => {
  it('crops a tall tile top and bottom to fill a square cell', () => {
    // 9:16 source into a 1:1 destination: full width, a centered square of height.
    expect(centerCropTo({ sx: 0, sy: 0, sw: 90, sh: 160 }, 1)).toEqual({ sx: 0, sy: 35, sw: 90, sh: 90 })
  })

  it('crops a wide tile left and right to fill a square cell', () => {
    expect(centerCropTo({ sx: 0, sy: 0, sw: 160, sh: 90 }, 1)).toEqual({ sx: 35, sy: 0, sw: 90, sh: 90 })
  })

  it('keeps the tile\'s offset within its sheet, cropping relative to it', () => {
    // The crop must move the sub-rect INSIDE the tile, never back toward the
    // sheet origin, or every cell would show a slice of its neighbour.
    expect(centerCropTo({ sx: 320, sy: 90, sw: 160, sh: 90 }, 1)).toEqual({ sx: 355, sy: 90, sw: 90, sh: 90 })
  })

  it('leaves an already-matching aspect untouched', () => {
    const src = { sx: 10, sy: 20, sw: 80, sh: 40 }
    expect(centerCropTo(src, 2)).toEqual(src)
  })

  it('returns the source unchanged for a degenerate aspect or size, rather than emitting NaNs', () => {
    const src = { sx: 0, sy: 0, sw: 100, sh: 50 }
    expect(centerCropTo(src, 0)).toEqual(src)
    expect(centerCropTo(src, Number.NaN)).toEqual(src)
    expect(centerCropTo({ sx: 0, sy: 0, sw: 0, sh: 0 }, 1)).toEqual({ sx: 0, sy: 0, sw: 0, sh: 0 })
  })
})

// ── Source-time alignment ────────────────────────────────────────────────

describe('clipTimeToSourceTime', () => {
  it('anchors the clip\'s own start at source time 0 when inPoint is absent', () => {
    expect(clipTimeToSourceTime(clip({ start: 2 }), 5)).toBe(3)
  })

  it('anchors at inPoint when present, offsetting 1:1 from there', () => {
    expect(clipTimeToSourceTime(clip({ start: 2, inPoint: 10 }), 5)).toBe(13)
  })

  // ── Per-clip speed ──
  //
  // A clip at speed S eats S× the source per project second. Without this the
  // frames and the per-clip waveform described the same clip differently: the
  // waveform windows to inPoint..outPoint, which is speed-correct by
  // construction, while the frames walked the source at 1×.

  it('eats source faster on a sped-up clip', () => {
    // 3s into a 2x clip is 6s into the source.
    expect(clipTimeToSourceTime(clip({ start: 2, inPoint: 10, speed: 2 }), 5)).toBe(16)
  })

  it('eats source slower on a slowed clip', () => {
    // 3s into a 0.5x clip is only 1.5s of source.
    expect(clipTimeToSourceTime(clip({ start: 2, inPoint: 10, speed: 0.5 }), 5)).toBe(11.5)
  })

  it('is a strict no-op at speed 1 and at no speed at all', () => {
    expect(clipTimeToSourceTime(clip({ start: 2, inPoint: 10, speed: 1 }), 5))
      .toBe(clipTimeToSourceTime(clip({ start: 2, inPoint: 10 }), 5))
  })

  it('lands on outPoint at the clip\'s end, which is what makes it agree with the waveform', () => {
    // The invariant the two renderers share: at the last frame of the clip,
    // the frames have consumed exactly the window the waveform drew. A clip
    // slowed to 0.5x runs 4s of timeline off 2s of source.
    const item = clip({ start: 2, end: 6, inPoint: 10, outPoint: 12, speed: 0.5 })
    expect(clipTimeToSourceTime(item, item.end)).toBe(item.outPoint)
  })
})

// ── Tile selection ───────────────────────────────────────────────────────

describe('flattenTiles', () => {
  it('flattens multiple sheets in order, tagging each tile with its sheet index', () => {
    const index = filmstripIndexFixture({
      sheets: [
        { path: 's0.jpg', cols: 2, rows: 1, tiles: [{ t: 0, row: 0, col: 0 }, { t: 1, row: 0, col: 1 }] },
        { path: 's1.jpg', cols: 2, rows: 1, tiles: [{ t: 2, row: 0, col: 0 }, { t: 3, row: 0, col: 1 }] },
      ],
    })
    expect(flattenTiles(index)).toEqual([
      { t: 0, sheetIdx: 0, row: 0, col: 0 },
      { t: 1, sheetIdx: 0, row: 0, col: 1 },
      { t: 2, sheetIdx: 1, row: 0, col: 0 },
      { t: 3, sheetIdx: 1, row: 0, col: 1 },
    ])
  })
})

describe('nearestTile', () => {
  const tiles = flattenTiles(filmstripIndexFixture({
    sheets: [{ path: 's0.jpg', cols: 3, rows: 1, tiles: [{ t: 0, row: 0, col: 0 }, { t: 2, row: 0, col: 1 }, { t: 4, row: 0, col: 2 }] }],
  }))

  it('returns null for an empty list', () => {
    expect(nearestTile([], 5)).toBeNull()
  })

  it('matches an exact t', () => {
    expect(nearestTile(tiles, 2)).toMatchObject({ t: 2 })
  })

  it('picks the nearer neighbour on either side', () => {
    expect(nearestTile(tiles, 2.9)).toMatchObject({ t: 2 })
    expect(nearestTile(tiles, 3.1)).toMatchObject({ t: 4 })
  })

  it('ties toward the earlier tile', () => {
    expect(nearestTile(tiles, 3)).toMatchObject({ t: 2 })
  })

  it('clamps to the end tiles before the first and after the last', () => {
    expect(nearestTile(tiles, -5)).toMatchObject({ t: 0 })
    expect(nearestTile(tiles, 100)).toMatchObject({ t: 4 })
  })
})

// ── Source-rect math ─────────────────────────────────────────────────────

describe('tileSourceRect', () => {
  it('divides the loaded sheet image evenly by the sheet\'s cols/rows', () => {
    const sheet: FilmstripSheet = { path: 's.jpg', cols: 5, rows: 2, tiles: [] }
    expect(tileSourceRect(sheet, { row: 1, col: 3 }, 800, 320)).toEqual({ sx: 480, sy: 160, sw: 160, sh: 160 })
  })

  it('uses the loaded image\'s own dimensions, not a nominal tileWidth', () => {
    const sheet: FilmstripSheet = { path: 's.jpg', cols: 4, rows: 1, tiles: [] }
    // A sheet whose actual pixels don't divide evenly by a nominal 160 tileWidth.
    expect(tileSourceRect(sheet, { row: 0, col: 2 }, 601, 150)).toEqual({ sx: 300.5, sy: 0, sw: 150.25, sh: 150 })
  })
})

// ── Default loader ───────────────────────────────────────────────────────

describe('defaultSheetImageLoader', () => {
  it('is exported as the store\'s default (injectable) loader', () => {
    expect(typeof defaultSheetImageLoader).toBe('function')
  })
})

// ── Draw primitives ──────────────────────────────────────────────────────

describe('drawFilmstripTiles', () => {
  it('emits one drawImage per tile at its own destination rect', () => {
    const r = recordingContext()
    const tiles: FilmstripTileDraw[] = [
      { image: {} as CanvasImageSource, sx: 0, sy: 0, sw: 160, sh: 90, rect: { x: 10, y: 5, width: 40, height: 56 } },
      { image: {} as CanvasImageSource, sx: 160, sy: 0, sw: 160, sh: 90, rect: { x: 50, y: 5, width: 40, height: 56 } },
    ]
    drawFilmstripTiles(r.ctx, tiles)

    const calls = r.of('drawImage')
    expect(calls).toHaveLength(2)
    expect(calls[0].args.slice(5)).toEqual([10, 5, 40, 56])
    expect(calls[1].args.slice(5)).toEqual([50, 5, 40, 56])
  })

  it('skips a degenerate destination rect (zero width or height)', () => {
    const r = recordingContext()
    drawFilmstripTiles(r.ctx, [
      { image: {} as CanvasImageSource, sx: 0, sy: 0, sw: 10, sh: 10, rect: { x: 0, y: 0, width: 0, height: 40 } },
      { image: {} as CanvasImageSource, sx: 0, sy: 0, sw: 10, sh: 10, rect: { x: 0, y: 0, width: 40, height: 0 } },
    ])
    expect(r.of('drawImage')).toHaveLength(0)
  })
})

describe('FilmstripStore.clipTiles fetch policy', () => {
  const zoomedOut: Viewport = { pxPerSecond: 12, scrollSeconds: 0, widthPx: 1000 }
  const zoomedIn: Viewport = { pxPerSecond: 200, scrollSeconds: 0, widthPx: 1000 } // visible range [0, 5]

  it('fetches when zoomed out, where the old 160px/s threshold used to suppress it', () => {
    // The gate is gone on purpose: cells are sized by the frames band now, so
    // zooming out yields fewer full-size frames rather than a row of slivers.
    const store = new FilmstripStore()
    const fetcher = vi.fn().mockResolvedValue(filmstripIndexFixture())
    store.clipTiles(clip({ proxySrc: 'proxy.mp4', start: 0, end: 5 }), rect({ width: 1000 }), queryCtx({ getFilmstrip: fetcher, viewport: zoomedOut }))
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('still does not fetch when the clip is off the visible range', () => {
    const store = new FilmstripStore()
    const fetcher = vi.fn()
    store.clipTiles(clip({ proxySrc: 'proxy.mp4', start: 100, end: 105 }), rect({ width: 1000 }), queryCtx({ getFilmstrip: fetcher, viewport: zoomedIn }))
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('fetches once the clip is visible', () => {
    const store = new FilmstripStore()
    const fetcher = vi.fn().mockResolvedValue(filmstripIndexFixture())
    store.clipTiles(clip({ proxySrc: 'proxy.mp4', start: 0, end: 5 }), rect({ width: 1000 }), queryCtx({ getFilmstrip: fetcher, viewport: zoomedIn }))
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('does not fetch for a clip whose frames band has no height', () => {
    const store = new FilmstripStore()
    const fetcher = vi.fn()
    store.clipTiles(clip({ proxySrc: 'proxy.mp4', start: 0, end: 5 }), rect({ width: 1000, height: 0 }), queryCtx({ getFilmstrip: fetcher, viewport: zoomedIn }))
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('a clip with no proxySrc fetches its frames from src', () => {
    const store = new FilmstripStore()
    const fetcher = vi.fn().mockResolvedValue(filmstripIndexFixture())
    store.clipTiles(clip({ src: 'flat.mp4', start: 0, end: 5 }), rect({ width: 1000 }), queryCtx({ getFilmstrip: fetcher, viewport: zoomedIn }))
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0][0]).toMatchObject({ src: 'flat.mp4' })
  })

  it('prefers the proxy over src when there is one', () => {
    const store = new FilmstripStore()
    const fetcher = vi.fn().mockResolvedValue(filmstripIndexFixture())
    store.clipTiles(clip({ src: 'flat.mp4', proxySrc: 'proxy.mp4', start: 0, end: 5 }), rect({ width: 1000 }), queryCtx({ getFilmstrip: fetcher, viewport: zoomedIn }))
    expect(fetcher.mock.calls.map(c => c[0].src)).toEqual(['proxy.mp4'])
  })

  it('never fetches for a non-video item even with a proxySrc set', () => {
    const store = new FilmstripStore()
    const fetcher = vi.fn()
    const imageItem = clip({ type: 'image', proxySrc: 'proxy.mp4', start: 0, end: 5 } as Partial<VisualItem> as VisualItem)
    store.clipTiles(imageItem, rect({ width: 1000 }), queryCtx({ getFilmstrip: fetcher, viewport: zoomedIn }))
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('a clip with no proxy is marked original, and a failed original strip is never asked again', async () => {
    const store = new FilmstripStore()
    const fetcher = vi.fn().mockRejectedValue(new Error('timeout'))
    const now = vi.spyOn(Date, 'now')
    let t = 1_000_000
    now.mockImplementation(() => t)
    try {
      store.clipTiles(clip({ src: 'flat.mp4', start: 0, end: 5 }), rect({ width: 1000 }), queryCtx({ getFilmstrip: fetcher, viewport: zoomedIn }))
      await flush()
      t += 3600 * 1000
      store.clipTiles(clip({ src: 'flat.mp4', start: 0, end: 5 }), rect({ width: 1000 }), queryCtx({ getFilmstrip: fetcher, viewport: zoomedIn }))
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(fetcher.mock.calls[0][0]).toMatchObject({ src: 'flat.mp4', original: true })
    } finally {
      now.mockRestore()
    }
  })

  it('re-keys onto the proxy once it arrives (SSE import completion)', () => {
    const store = new FilmstripStore()
    const fetcher = vi.fn().mockResolvedValue(filmstripIndexFixture())

    store.clipTiles(clip({ src: 'flat.mp4', start: 0, end: 5 }), rect({ width: 1000 }), queryCtx({ getFilmstrip: fetcher, viewport: zoomedIn }))
    store.clipTiles(clip({ src: 'flat.mp4', start: 0, end: 5, proxySrc: 'proxy.mp4' }), rect({ width: 1000 }), queryCtx({ getFilmstrip: fetcher, viewport: zoomedIn }))
    expect(fetcher.mock.calls.map(c => c[0].src)).toEqual(['flat.mp4', 'proxy.mp4'])
  })

  it('stays inert (never fetches, never throws) when the adapter has no getFilmstrip', () => {
    const store = new FilmstripStore()
    expect(() =>
      store.clipTiles(clip({ proxySrc: 'proxy.mp4', start: 0, end: 5 }), rect({ width: 1000 }), queryCtx({ getFilmstrip: undefined, viewport: zoomedIn })),
    ).not.toThrow()
  })
})

// ── Image items (stills on a visual track) ─────────────────────────────────
//
// Images have no video-frame step at all: there is no proxy, no index, no
// sheets — `getFilmstrip` must never be called for one. What SHOULD happen is
// the still itself, loaded the same way the preview loads it
// (`OverlayItemsLayer.tsx`'s `fileUrl(item.src)`), tiled across the clip the
// way a video's frames are. Before this fix `clipTiles` bailed at the
// `item.type !== 'video'` guard for every image, so a still drew as a flat
// fill with no `drawImage` call at all — indistinguishable, at the canvas
// level, from an item with no content lookup wired up.
describe('FilmstripStore.clipTiles image items', () => {
  const zoomedIn: Viewport = { pxPerSecond: 200, scrollSeconds: 0, widthPx: 1000 }

  function imageItem(over: Partial<VisualItem> = {}): VisualItem {
    return { id: 'i0', type: 'image', src: 'photo.jpg', start: 0, end: 5, ...over } as VisualItem
  }

  it('never calls getFilmstrip for an image — there is no per-frame step for a still', () => {
    const store = new FilmstripStore()
    const fetcher = vi.fn()
    store.clipTiles(imageItem(), rect({ width: 1000 }), queryCtx({ getFilmstrip: fetcher, viewport: zoomedIn }))
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('does not load an off-screen image — same visibility gate a video filmstrip uses', () => {
    const store = new FilmstripStore()
    const loader = fakeLoader()
    store.clipTiles(imageItem({ start: 100, end: 105 }), rect({ width: 1000 }), queryCtx({ viewport: zoomedIn, loader }))
    expect(loader).not.toHaveBeenCalled()
  })

  it('draws the loaded photo itself into the frames band, not a contentless fallback', async () => {
    const store = new FilmstripStore()
    const image = loadedImage(1080, 1920) // a vertical still, same shape as the footage this edits
    const loader = fakeLoader(image)
    const item = imageItem()
    const r = rect({ width: 1000 })
    const ctx = () => queryCtx({ viewport: zoomedIn, loader })

    // First call only kicks off the (async) decode — nothing to draw yet, same
    // as a video whose sheet hasn't loaded.
    expect(store.clipTiles(item, r, ctx())).toBeNull()
    await flush()

    const tiles = store.clipTiles(item, r, ctx())
    expect(tiles).not.toBeNull()
    expect(tiles!.length).toBeGreaterThan(0)
    // Every cell must actually reference the decoded photo and a non-degenerate
    // source/destination rect — an element merely existing proves nothing; this
    // is exactly what a real `ctx.drawImage(image.image, sx, sy, sw, sh, ...)`
    // call needs to paint something other than blank canvas.
    for (const tile of tiles!) {
      expect(tile.image).toBe(image.image)
      expect(tile.sw).toBeGreaterThan(0)
      expect(tile.sh).toBeGreaterThan(0)
      expect(tile.rect.width).toBeGreaterThan(0)
      expect(tile.rect.height).toBeGreaterThan(0)
    }
    // Loaded once and reused across every cell — decoding a full-size photo
    // per tile is exactly what this must NOT do.
    expect(loader).toHaveBeenCalledTimes(1)
    expect(loader).toHaveBeenCalledWith('/files/photo.jpg')
  })

  it('center-crops the still to each square cell, same math a video tile gets', async () => {
    const store = new FilmstripStore()
    const image = loadedImage(1080, 1920)
    const item = imageItem()
    const r = rect({ width: 1000 })
    const ctx = () => queryCtx({ viewport: zoomedIn, loader: fakeLoader(image) })

    store.clipTiles(item, r, ctx())
    await flush()
    const tiles = store.clipTiles(item, r, ctx())!
    const band = clipBands(r).frames

    const first = tiles[0]
    expect(first.sw).toBe(1080)               // full width kept
    expect(first.sh).toBe(1080)               // height cropped down to a square
    expect(first.sy).toBe((1920 - 1080) / 2)  // centered crop
    expect(first.rect.width).toBe(band.height)
    expect(first.rect.height).toBe(band.height)
  })

  it('still never fetches getFilmstrip for an image even once its photo is loaded', async () => {
    const store = new FilmstripStore()
    const fetcher = vi.fn()
    const item = imageItem()
    const r = rect({ width: 1000 })
    store.clipTiles(item, r, queryCtx({ getFilmstrip: fetcher, viewport: zoomedIn }))
    await flush()
    store.clipTiles(item, r, queryCtx({ getFilmstrip: fetcher, viewport: zoomedIn }))
    expect(fetcher).not.toHaveBeenCalled()
  })
})

// ── Sheet-load laziness ────────────────────────────────────────────────────

describe('FilmstripStore.clipTiles geometry', () => {
  /** Drive the store to the point where its index AND sheet image are both
   *  resolved, then return the tiles it lays out for a clip drawn at `pxPerSecond`. */
  async function laidOut(pxPerSecond: number, image?: LoadedSheetImage) {
    const store = new FilmstripStore()
    const item = clip({ proxySrc: 'proxy.mp4', start: 0, end: 10 })
    const viewport: Viewport = { pxPerSecond, scrollSeconds: 0, widthPx: 1000 }
    // The rect the painter would compute: the clip's own on-screen width.
    const r = rect({ width: (item.end - item.start) * pxPerSecond })
    const ctx = () => queryCtx(image ? { viewport, loader: fakeLoader(image) } : { viewport })

    store.clipTiles(item, r, ctx())        // starts the index fetch
    await flush()
    store.clipTiles(item, r, ctx())        // index ready — starts the sheet fetch
    await flush()
    return { tiles: store.clipTiles(item, r, ctx()) ?? [], rect: r }
  }

  it('lays every tile inside the clip\'s frames band, never over the waveform half', async () => {
    const { tiles, rect: r } = await laidOut(60)
    const band = clipBands(r).frames

    expect(tiles.length).toBeGreaterThan(0)
    for (const tile of tiles) {
      expect(tile.rect.y).toBe(band.y)
      expect(tile.rect.height).toBe(band.height)
    }
  })

  it('sizes each full cell square to the band height, so frames are never stretched', async () => {
    const { tiles, rect: r } = await laidOut(60)
    const band = clipBands(r).frames

    // The final cell is clipped by the clip's right edge; every other one is a
    // full square.
    for (const tile of tiles.slice(0, -1)) expect(tile.rect.width).toBe(band.height)
    expect(tiles[tiles.length - 1].rect.width).toBeLessThanOrEqual(band.height)
  })

  it('crops each tile to its cell rather than squeezing a 9:16 frame into it', async () => {
    // A 450x1600 sheet over 5 cols x 2 rows gives 90x800 tiles — vertical
    // footage, the shape this editor actually cuts. Into a square cell the
    // crop must keep the full width and take a centered square of the height.
    const { tiles } = await laidOut(60, loadedImage(450, 1600))
    const first = tiles[0]

    expect(first.sw).toBe(90)   // full tile width, untouched
    expect(first.sh).toBe(90)   // 800 cropped down to a square
    expect(first.sy).toBe(355)  // centered: (800 - 90) / 2
  })

  it('walks further through the source per cell as you zoom out', async () => {
    // The point of sizing cells by the band instead of by the tile interval:
    // the same strip re-derives which frames it shows at every zoom. Zoomed
    // out, each cell spans seconds and lands on a different tile; zoomed in,
    // cells span fractions of a second and several share the nearest tile.
    const outCells = (await laidOut(12)).tiles
    const inCells = (await laidOut(200)).tiles
    const distinct = (tiles: typeof outCells) => new Set(tiles.map(t => `${t.sx},${t.sy}`)).size

    expect(distinct(outCells)).toBe(outCells.length)
    expect(distinct(inCells)).toBeLessThan(inCells.length)
  })
})

describe('FilmstripStore sheet-load laziness', () => {
  it('only requests the sheet(s) whose tiles are needed for the visible range', async () => {
    const store = new FilmstripStore()
    const index = filmstripIndexFixture({
      interval: 1,
      sheets: [
        { path: 'sheet0.jpg', cols: 5, rows: 2, tiles: Array.from({ length: 10 }, (_, i) => ({ t: i, row: Math.floor(i / 5), col: i % 5 })) },
        { path: 'sheet1.jpg', cols: 5, rows: 2, tiles: Array.from({ length: 10 }, (_, i) => ({ t: 10 + i, row: Math.floor(i / 5), col: i % 5 })) },
      ],
    })
    const urls: string[] = []
    const loader: SheetImageLoader = vi.fn((url: string) => { urls.push(url); return Promise.resolve(loadedImage()) })
    const item = clip({ start: 0, end: 20, proxySrc: 'proxy.mp4' })
    // Only the first 1000px (5s at 200px/s) of the 20s clip is "on screen" —
    // the shape a `clampRectToSurface`d rect has for a clip scrolled partly
    // off the right edge.
    const onScreenRect = rect({ x: 0, width: 1000, height: 56 })
    const ctx = queryCtx({ getFilmstrip: vi.fn().mockResolvedValue(index), loader, viewport: { pxPerSecond: 200, scrollSeconds: 0, widthPx: 1000 } })

    store.clipTiles(item, onScreenRect, ctx)
    await flush()
    store.clipTiles(item, onScreenRect, ctx) // index now ready — this call requests the needed sheet(s)

    expect(urls.some(u => u.includes('sheet0'))).toBe(true)
    expect(urls.some(u => u.includes('sheet1'))).toBe(false)
  })
})

// ── Quiet retry ──────────────────────────────────────────────────────────

describe('FilmstripStore quiet retry', () => {
  it('swallows a rejected index fetch quietly and retries on the next call once cooldown elapses', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(0)
    const store = new FilmstripStore()
    const onReady = vi.fn()
    const fetcher = vi.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(filmstripIndexFixture())
    const item = clip({ proxySrc: 'proxy.mp4', start: 0, end: 5 })
    const ctx = () => queryCtx({ getFilmstrip: fetcher, onReady, viewport: { pxPerSecond: 200, scrollSeconds: 0, widthPx: 1000 } })

    expect(() => store.clipTiles(item, rect({ width: 1000 }), ctx())).not.toThrow()
    await flush()
    expect(onReady).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenCalledTimes(1)

    nowSpy.mockReturnValue(FETCH_RETRY_COOLDOWN_MS + 1)
    store.clipTiles(item, rect({ width: 1000 }), ctx())
    await flush()
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(onReady).toHaveBeenCalledTimes(1)
    nowSpy.mockRestore()
  })

  it('does not retry a still-cooling-down error on the very next call (paint-rate request storm)', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(0)
    const store = new FilmstripStore()
    const onReady = vi.fn()
    const fetcher = vi.fn().mockRejectedValueOnce(new Error('boom'))
    const item = clip({ proxySrc: 'proxy.mp4', start: 0, end: 5 })
    const ctx = () => queryCtx({ getFilmstrip: fetcher, onReady, viewport: { pxPerSecond: 200, scrollSeconds: 0, widthPx: 1000 } })

    store.clipTiles(item, rect({ width: 1000 }), ctx())
    await flush()
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Same mocked Date.now() as the error — still in cooldown, no refetch.
    store.clipTiles(item, rect({ width: 1000 }), ctx())
    await flush()
    expect(fetcher).toHaveBeenCalledTimes(1)
    nowSpy.mockRestore()
  })
})

// ── Draw integration via drawTimelineContent (draw.ts) ────────────────────

function project(over: Partial<Project> = {}): Project {
  return { id: 'p1', ...over } as unknown as Project
}

function viewport(over: Partial<Viewport> = {}): Viewport {
  return { pxPerSecond: 200, scrollSeconds: 0, widthPx: 1000, ...over }
}

function scene(over: Partial<TimelineScene> = {}): TimelineScene {
  const p = over.project ?? project()
  return {
    project: p,
    viewport: viewport(),
    layout: computeTimelineLayout(p),
    selectedIds: [],
    surfaceWidth: 1000,
    surfaceHeight: 200,
    ...over,
  }
}

describe('drawTimelineContent filmstrip + waveform composition', () => {
  it('draws the filmstrip background and the waveform overlay together, in one drawContent hook', () => {
    const p = project({ tracks: [{ id: 'trk-0', items: [clip({ id: 'c0', start: 0, end: 4, proxySrc: 'proxy.mp4' })] }] })
    const r = recordingContext()
    const tiles: FilmstripTileDraw[] = [{ image: {} as CanvasImageSource, sx: 0, sy: 0, sw: 160, sh: 90, rect: { x: 0, y: 0, width: 800, height: 56 } }]
    const columns: WaveformColumn[] = [{ min: -1, max: 1 }, { min: -0.5, max: 0.5 }]

    drawTimelineContent(r.ctx, scene({
      project: p,
      layout: computeTimelineLayout(p),
      filmstrips: { clipTiles: (item) => (item.id === 'c0' ? tiles : null) },
      waveforms: { clipColumns: (item) => (item.id === 'c0' ? columns : null), audioColumns: () => null },
    }))

    expect(r.of('drawImage')).toHaveLength(1) // the filmstrip tile
    // fill + border + 2 waveform bars, at minimum.
    expect(r.of('fillRect').length).toBeGreaterThanOrEqual(4)
  })

  it('paints an image clip via a real drawImage call, not the grey-fill-only fallback (end to end through FilmstripStore)', async () => {
    const store = new FilmstripStore()
    const image = loadedImage(1080, 1920)
    const loader = fakeLoader(image)
    const p = project({ tracks: [{ id: 'trk-0', items: [{ id: 'img0', type: 'image', src: 'photo.jpg', start: 0, end: 4 } as VisualItem] }] })
    const makeCtx = () => ({ projectId: 'p1', fileUrl: (path: string) => `/files/${path}`, viewport: viewport(), onReady: () => {}, loader })
    const filmstrips = { clipTiles: (item: VisualItem, r: Rect) => store.clipTiles(item, r, makeCtx()) }
    const sceneArgs = { project: p, layout: computeTimelineLayout(p), filmstrips, waveforms: { clipColumns: () => null, audioColumns: () => null } }

    // First paint only kicks off the async decode of the still.
    drawTimelineContent(recordingContext().ctx, scene(sceneArgs))
    await flush()

    const r = recordingContext()
    drawTimelineContent(r.ctx, scene(sceneArgs))

    // The distinguishing signal: real ctx.drawImage calls carrying the
    // decoded photo — one per tiled cell across the clip's width, exactly like
    // a video filmstrip — not merely "some element was drawn". Before the fix
    // this is empty: the image item fell through `FilmstripStore.clipTiles`'s
    // `item.type !== 'video'` guard, drawContent was undefined, and the clip
    // painted as its plain palette fill with no drawImage call at all.
    const drawImageCalls = r.of('drawImage')
    expect(drawImageCalls.length).toBeGreaterThan(0)
    for (const call of drawImageCalls) expect(call.args[0]).toBe(image.image)
  })

  it('degrades to exactly T6\'s original waveform-only draw-call count when no filmstrip provider is set', () => {
    const p = project({ tracks: [{ id: 'trk-0', items: [clip({ id: 'c0', start: 0, end: 4 })] }] })
    const withScene = recordingContext()
    drawTimelineContent(withScene.ctx, scene({
      project: p,
      layout: computeTimelineLayout(p),
      waveforms: { clipColumns: () => null, audioColumns: () => null },
    }))
    const withoutFilmstripsKey = recordingContext()
    drawTimelineContent(withoutFilmstripsKey.ctx, scene({
      project: p,
      layout: computeTimelineLayout(p),
      filmstrips: undefined,
      waveforms: { clipColumns: () => null, audioColumns: () => null },
    }))
    expect(withScene.calls.length).toBe(withoutFilmstripsKey.calls.length)
    expect(withScene.of('drawImage')).toHaveLength(0)
  })
})


describe('FilmstripStore overlay strips', () => {
  const zoomedIn: Viewport = { pxPerSecond: 200, scrollSeconds: 0, widthPx: 1000 }
  function overlay(over: Partial<VisualItem> = {}): VisualItem {
    return { id: 'o0', type: 'overlay', src: 'overlays\\title.jsx', start: 2, end: 6, props: { text: 'hi', size: 3 }, ...over } as VisualItem
  }
  const r = rect({ x: 400, width: 800, height: 48 })

  // A controllable clock: a first strip is requested after OVERLAY_SETTLE_MS, a
  // re-request after OVERLAY_RESETTLE_MS; `settle` steps past both.
  let clock = 1_000_000
  let dateSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => { clock = 1_000_000; dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock) })
  afterEach(() => { dateSpy.mockRestore() })
  const settle = () => { clock += OVERLAY_RESETTLE_MS + 50 }

  it('a first strip is asked for once its key holds still for OVERLAY_SETTLE_MS', () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    store.clipTiles(overlay(), r, queryCtx({ getFilmstrip, viewport: zoomedIn }))
    clock += OVERLAY_SETTLE_MS - 50
    store.clipTiles(overlay(), r, queryCtx({ getFilmstrip, viewport: zoomedIn }))
    expect(getFilmstrip).not.toHaveBeenCalled()
    clock += 100
    store.clipTiles(overlay(), r, queryCtx({ getFilmstrip, viewport: zoomedIn }))
    expect(getFilmstrip).toHaveBeenCalledTimes(1)
  })

  it('one overlay strip at a time: the next is asked when the one before lands, or fails', async () => {
    const store = new FilmstripStore()
    const done: { ok: () => void; no: () => void }[] = []
    const getFilmstrip = vi.fn(() => new Promise<ReturnType<typeof filmstripIndexFixture>>((resolve, reject) => {
      done.push({ ok: () => resolve(filmstripIndexFixture()), no: () => reject(new Error('x')) })
    }))
    const paint = () => { for (const id of ['o0', 'o1', 'o2']) store.clipTiles(overlay({ id, props: { id } }), r, queryCtx({ getFilmstrip, viewport: zoomedIn })) }
    paint(); settle(); paint(); paint()
    expect(getFilmstrip).toHaveBeenCalledTimes(1)
    done[0].ok(); await Promise.resolve(); await Promise.resolve()
    paint()
    expect(getFilmstrip).toHaveBeenCalledTimes(2)
    done[1].no(); await new Promise((res) => setTimeout(res, 0))
    paint()
    expect(getFilmstrip).toHaveBeenCalledTimes(3)
  })

  it('an overlay that already has a strip waits OVERLAY_RESETTLE_MS (>= 10 s) after a change before asking again', async () => {
    expect(OVERLAY_RESETTLE_MS).toBeGreaterThanOrEqual(10_000)
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    let fire = () => {}
    const watchFile = vi.fn((_p: string, cb: () => void) => { fire = cb; return () => {} })
    const ctx = () => queryCtx({ getFilmstrip, watchFile, viewport: zoomedIn })
    store.clipTiles(overlay(), r, ctx())
    clock += OVERLAY_SETTLE_MS + 50
    store.clipTiles(overlay(), r, ctx())
    await flush()
    store.clipTiles(overlay(), r, ctx()) // the repaint its onReady asks for draws the strip
    expect(getFilmstrip).toHaveBeenCalledTimes(1)
    // An AI rewrites the overlay three times in a burst.
    for (let i = 0; i < 3; i++) { fire(); store.clipTiles(overlay(), r, ctx()); clock += 2_000 }
    store.clipTiles(overlay(), r, ctx())
    expect(getFilmstrip).toHaveBeenCalledTimes(1)
    clock += OVERLAY_RESETTLE_MS
    store.clipTiles(overlay(), r, ctx())
    expect(getFilmstrip).toHaveBeenCalledTimes(2)
    expect(getFilmstrip.mock.calls[1][0].overlay.revision).toBe(3)
  })

  it('the user\'s own edit of an overlay with a strip (its props) still asks after OVERLAY_SETTLE_MS', async () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    const ctx = () => queryCtx({ getFilmstrip, viewport: zoomedIn })
    store.clipTiles(overlay(), r, ctx())
    clock += OVERLAY_SETTLE_MS + 50
    store.clipTiles(overlay(), r, ctx())
    await flush()
    store.clipTiles(overlay(), r, ctx())
    store.clipTiles(overlay({ props: { text: 'bye', size: 3 } }), r, ctx())
    clock += OVERLAY_SETTLE_MS + 50
    store.clipTiles(overlay({ props: { text: 'bye', size: 3 } }), r, ctx())
    expect(getFilmstrip).toHaveBeenCalledTimes(2)
  })

  it('nothing is asked for while the preview plays; a paint after the pause asks', () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    let playing = true
    const ctx = () => queryCtx({ getFilmstrip, viewport: zoomedIn, playing: () => playing })
    store.clipTiles(overlay(), r, ctx())
    settle()
    store.clipTiles(overlay(), r, ctx())
    store.clipTiles(clip({ proxySrc: 'proxy.mp4', start: 0, end: 5 }), rect({ width: 1000 }), ctx())
    expect(getFilmstrip).not.toHaveBeenCalled()
    playing = false
    store.clipTiles(overlay(), r, ctx())
    store.clipTiles(clip({ proxySrc: 'proxy.mp4', start: 0, end: 5 }), rect({ width: 1000 }), ctx())
    expect(getFilmstrip).toHaveBeenCalledTimes(2)
  })

  it('requests once per key and passes the overlay args (src as given, backslashes kept)', async () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    const ctx = () => queryCtx({ getFilmstrip, viewport: zoomedIn, fps: 24, resolution: [1920, 1080] })
    store.clipTiles(overlay({ googleFonts: ['Syne:wght@800'] }), r, ctx())
    expect(getFilmstrip).not.toHaveBeenCalled()
    settle()
    store.clipTiles(overlay({ googleFonts: ['Syne:wght@800'] }), r, ctx())
    store.clipTiles(overlay({ googleFonts: ['Syne:wght@800'] }), r, ctx())
    await flush()
    store.clipTiles(overlay({ googleFonts: ['Syne:wght@800'] }), r, ctx())
    expect(getFilmstrip).toHaveBeenCalledTimes(1)
    expect(getFilmstrip.mock.calls[0][0]).toMatchObject({
      projectId: 'p1',
      src: 'overlays\\title.jsx',
      overlay: { props: { text: 'hi', size: 3 }, googleFonts: ['Syne:wght@800'], fps: 24, durationSec: 4, width: 1920, height: 1080, revision: 0 },
    })
  })

  it('a prop key order change keeps the key; changed props make a new request', async () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    const ctx = () => queryCtx({ getFilmstrip, viewport: zoomedIn })
    store.clipTiles(overlay(), r, ctx())
    settle()
    store.clipTiles(overlay(), r, ctx())
    store.clipTiles(overlay({ props: { size: 3, text: 'hi' } }), r, ctx())
    expect(getFilmstrip).toHaveBeenCalledTimes(1)
    await flush() // one strip at a time: the next is asked once this one is in
    store.clipTiles(overlay({ props: { text: 'bye', size: 3 } }), r, ctx())
    settle()
    store.clipTiles(overlay({ props: { text: 'bye', size: 3 } }), r, ctx())
    expect(getFilmstrip).toHaveBeenCalledTimes(2)
    expect(stableJson({ b: 1, a: [2, { d: 1, c: undefined }] })).toBe('{"a":[2,{"d":1}],"b":1}')
  })

  it('a canvas size change makes a new key', async () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    store.clipTiles(overlay(), r, queryCtx({ getFilmstrip, viewport: zoomedIn }))
    settle()
    store.clipTiles(overlay(), r, queryCtx({ getFilmstrip, viewport: zoomedIn }))
    await flush()
    expect(getFilmstrip.mock.calls[0][0].overlay).toMatchObject({ width: 1080, height: 1920 })
    store.clipTiles(overlay(), r, queryCtx({ getFilmstrip, viewport: zoomedIn, resolution: [1080, 1080] }))
    settle()
    store.clipTiles(overlay(), r, queryCtx({ getFilmstrip, viewport: zoomedIn, resolution: [1080, 1080] }))
    expect(getFilmstrip).toHaveBeenCalledTimes(2)
  })

  it('a watchFile change bumps the revision, redraws, and requests again with the higher revision', async () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    let fire = () => {}
    const unwatch = vi.fn()
    const watchFile = vi.fn((_p: string, cb: () => void) => { fire = cb; return unwatch })
    const onReady = vi.fn()
    const ctx = () => queryCtx({ getFilmstrip, watchFile, onReady, viewport: zoomedIn })
    store.clipTiles(overlay(), r, ctx())
    settle()
    store.clipTiles(overlay(), r, ctx())
    store.clipTiles(overlay(), r, ctx())
    expect(watchFile).toHaveBeenCalledTimes(1)
    expect(watchFile.mock.calls[0][0]).toBe('overlays\\title.jsx')
    await flush()
    onReady.mockClear()
    fire()
    expect(onReady).toHaveBeenCalled()
    store.clipTiles(overlay(), r, ctx())
    settle()
    store.clipTiles(overlay(), r, ctx())
    expect(getFilmstrip).toHaveBeenCalledTimes(2)
    expect(getFilmstrip.mock.calls[0][0].overlay.revision).toBe(0)
    expect(getFilmstrip.mock.calls[1][0].overlay.revision).toBe(1)
    store.dispose()
    expect(unwatch).toHaveBeenCalledTimes(1)
  })

  it('the same src in two projects keeps separate revisions and watches', async () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    const fires: Record<string, () => void> = {}
    const watchFile = vi.fn((_p: string, cb: () => void, pid?: string) => { fires[pid!] = cb; return () => {} })
    const ctx = (projectId: string) => queryCtx({ projectId, getFilmstrip, watchFile, viewport: zoomedIn })
    store.clipTiles(overlay(), r, ctx('pA'))
    store.clipTiles(overlay(), r, ctx('pB'))
    expect(watchFile).toHaveBeenCalledTimes(2)
    fires.pA()
    store.clipTiles(overlay(), r, ctx('pA'))
    store.clipTiles(overlay(), r, ctx('pB'))
    settle()
    store.clipTiles(overlay(), r, ctx('pA'))
    await flush()
    store.clipTiles(overlay(), r, ctx('pB'))
    const revs = Object.fromEntries(getFilmstrip.mock.calls.map(c => [c[0].projectId, c[0].overlay.revision]))
    expect(revs).toEqual({ pA: 1, pB: 0 })
  })

  it('many key changes inside the settle delay make one request', () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    for (let i = 0; i < 20; i++) {
      store.clipTiles(overlay({ end: 6 + i * 0.1 }), r, queryCtx({ getFilmstrip, viewport: zoomedIn }))
      clock += 20
    }
    expect(getFilmstrip).not.toHaveBeenCalled()
    store.clipTiles(overlay({ end: 8 }), r, queryCtx({ getFilmstrip, viewport: zoomedIn }))
    settle()
    store.clipTiles(overlay({ end: 8 }), r, queryCtx({ getFilmstrip, viewport: zoomedIn }))
    store.clipTiles(overlay({ end: 8 }), r, queryCtx({ getFilmstrip, viewport: zoomedIn }))
    expect(getFilmstrip).toHaveBeenCalledTimes(1)
    store.dispose()
  })

  it('keeps drawing the last ready strip while a new key waits, and not during a gesture', async () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    let gesture = false
    const ctx = () => queryCtx({ getFilmstrip, viewport: zoomedIn, gestureActive: () => gesture })
    store.clipTiles(overlay(), r, ctx())
    settle()
    store.clipTiles(overlay(), r, ctx())
    await flush(); store.clipTiles(overlay(), r, ctx()); await flush()
    expect(store.clipTiles(overlay(), r, ctx())).not.toBeNull()
    // Trim: the new key waits, the old strip still draws.
    gesture = true
    expect(store.clipTiles(overlay({ end: 7 }), r, ctx())).not.toBeNull()
    settle()
    expect(store.clipTiles(overlay({ end: 7 }), r, ctx())).not.toBeNull()
    expect(getFilmstrip).toHaveBeenCalledTimes(1) // gesture still active
    gesture = false
    store.clipTiles(overlay({ end: 7 }), r, ctx())
    expect(getFilmstrip).toHaveBeenCalledTimes(2)
    store.dispose()
  })

  it('a rejected key is never asked again on its own; a new revision asks again', async () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockRejectedValue(new Error('no overlay support'))
    let fire = () => {}
    const watchFile = vi.fn((_p: string, cb: () => void) => { fire = cb; return () => {} })
    const ctx = () => queryCtx({ getFilmstrip, watchFile, viewport: zoomedIn })
    expect(store.clipTiles(overlay(), r, ctx())).toBeNull()
    settle()
    expect(store.clipTiles(overlay(), r, ctx())).toBeNull()
    await flush()
    for (let i = 0; i < 5; i++) expect(store.clipTiles(overlay(), r, ctx())).toBeNull()
    clock += 24 * 3600 * 1000 // a day later, still not asked again
    store.clipTiles(overlay(), r, ctx())
    expect(getFilmstrip).toHaveBeenCalledTimes(1)
    fire() // the overlay's file changed: a new key
    store.clipTiles(overlay(), r, ctx())
    settle()
    store.clipTiles(overlay(), r, ctx())
    expect(getFilmstrip).toHaveBeenCalledTimes(2)
    expect(getFilmstrip.mock.calls[1][0].overlay.revision).toBe(1)
  })

  it('moving to a new strip drops the old one\'s decoded sheets', async () => {
    const store = new FilmstripStore()
    let n = 0
    const getFilmstrip = vi.fn(() => Promise.resolve(filmstripIndexFixture({ sheets: [{ ...filmstripIndexFixture().sheets[0], path: `s${++n}.png` }] })))
    const loader = vi.fn().mockResolvedValue(loadedImage())
    const ctx = () => queryCtx({ getFilmstrip: getFilmstrip as never, loader, viewport: zoomedIn })
    const run = async (item: VisualItem) => { store.clipTiles(item, r, ctx()); settle(); for (let i = 0; i < 3; i++) { store.clipTiles(item, r, ctx()); await flush() } }
    await run(overlay())
    expect(store.clipTiles(overlay(), r, ctx())).not.toBeNull()
    await run(overlay({ props: { text: 'new', size: 3 } }))
    expect(loader).toHaveBeenCalledTimes(2)
    // Back to the first props: its index and sheet were dropped, so both load again.
    await run(overlay())
    expect(getFilmstrip).toHaveBeenCalledTimes(3)
    expect(loader).toHaveBeenCalledTimes(3)
  })

  it('maps tiles by item-local time, not a source in-point', async () => {
    const store = new FilmstripStore()
    const item = overlay({ inPoint: 50 } as Partial<VisualItem>)
    expect(clipTimeToSourceTime(item, 2)).toBe(0)
    expect(clipTimeToSourceTime(item, 5)).toBe(3)
    const ctx = () => queryCtx({ viewport: zoomedIn })
    store.clipTiles(item, r, ctx())
    settle()
    store.clipTiles(item, r, ctx())
    await flush()
    store.clipTiles(item, r, ctx())
    await flush()
    const tiles = store.clipTiles(item, r, ctx())!
    // First cell sits at the item's start (local t = 0) => tile 0 (col 0, row 0).
    expect(tiles[0].sx).toBeCloseTo(0, 5)
    expect(tiles[0].sy).toBeGreaterThanOrEqual(0)
  })

  it('overlay tiles fill the whole item rect', async () => {
    const store = new FilmstripStore()
    const ctx = () => queryCtx({ viewport: zoomedIn })
    store.clipTiles(overlay(), r, ctx())
    settle()
    store.clipTiles(overlay(), r, ctx())
    await flush(); store.clipTiles(overlay(), r, ctx()); await flush()
    const tiles = store.clipTiles(overlay(), r, ctx())!
    expect(tiles[0].rect.y).toBe(r.y)
    expect(tiles[0].rect.height).toBe(r.height)
  })

  it('a saved 3D bumps its item\'s revision and asks again', async () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    let fire = () => {}
    const watchFile = vi.fn((_p: string, cb: () => void) => { fire = cb; return () => {} })
    const item = overlay({ src: 'engine:scene3d', props: { inPoint: 0 } })
    const ctx = () => queryCtx({ getFilmstrip, watchFile, viewport: zoomedIn })
    store.clipTiles(item, r, ctx()); settle(); store.clipTiles(item, r, ctx())
    expect(watchFile.mock.calls[0][0]).toBe('models/active.json') // the project's own 3D
    await flush()
    fire()
    store.clipTiles(item, r, ctx()); settle(); store.clipTiles(item, r, ctx())
    expect(getFilmstrip.mock.calls.map(c => c[0].overlay.revision)).toEqual([0, 1])
    expect(scene3dWatchPath({ scene: '../x' })).toBeNull()
  })

  it('a 3D item asks for its scene\'s strip: src stays engine:scene3d, watches its saved 3D, derived props left out', async () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    const watchFile = vi.fn(() => () => {})
    const ctx = () => queryCtx({ getFilmstrip, watchFile, viewport: zoomedIn })
    const scene = (props: Record<string, unknown>, id = 's0') =>
      overlay({ id, src: 'engine:scene3d', props })
    store.clipTiles(scene({ scene: 'hands', inPoint: 2, sceneJson: '{"big":1}', sceneFile: '/p/models/scenes/hands/active.json' }), r, ctx())
    settle()
    store.clipTiles(scene({ scene: 'hands', inPoint: 2, sceneJson: '{"big":1}', sceneFile: '/p/models/scenes/hands/active.json' }), r, ctx())
    // Its saved 3D is what it watches, never the reserved src.
    expect(watchFile.mock.calls.map(c => (c as unknown[])[0])).toEqual(['models/scenes/hands/active.json'])
    expect(getFilmstrip).toHaveBeenCalledTimes(1)
    expect(getFilmstrip.mock.calls[0][0]).toMatchObject({ src: 'engine:scene3d', overlay: { props: { scene: 'hands', inPoint: 2 }, revision: 0 } })
    expect(getFilmstrip.mock.calls[0][0].overlay.props).not.toHaveProperty('sceneJson')
    await flush()
    // Another 3D is another key.
    store.clipTiles(scene({ scene: 'walk', inPoint: 0 }, 's1'), r, ctx())
    settle()
    store.clipTiles(scene({ scene: 'walk', inPoint: 0 }, 's1'), r, ctx())
    expect(getFilmstrip).toHaveBeenCalledTimes(2)
    expect(getFilmstrip.mock.calls[1][0].overlay.props).toEqual({ scene: 'walk', inPoint: 0 })
    expect(scene3dRequestProps({ scene: 'a', sceneFile: 'x', sceneJson: 'y' })).toEqual({ scene: 'a' })
  })

  it('an overlay whose strip is not visual draws the plain box', async () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture({ visual: false, coverage: 0.02 }))
    const ctx = () => queryCtx({ getFilmstrip, viewport: zoomedIn })
    store.clipTiles(overlay(), r, ctx())
    settle()
    store.clipTiles(overlay(), r, ctx())
    await flush(); store.clipTiles(overlay(), r, ctx()); await flush()
    expect(getFilmstrip).toHaveBeenCalledTimes(1)
    expect(store.clipTiles(overlay(), r, ctx())).toBeNull()
  })

  it('composes each overlay tile over the base video frame at the same time', async () => {
    const store = new FilmstripStore()
    const videoImg = { image: { name: 'video' } as unknown as CanvasImageSource, width: 800, height: 320 }
    const overlayImg = { image: { name: 'overlay' } as unknown as CanvasImageSource, width: 800, height: 320 }
    const loader = vi.fn((url: string) => Promise.resolve(url.includes('ovl') ? overlayImg : videoImg))
    const getFilmstrip = vi.fn((args: { src: string; overlay?: unknown }) => Promise.resolve(args.overlay
      ? filmstripIndexFixture({ visual: true, sheets: [{ ...filmstripIndexFixture().sheets[0], path: 'ovl.png' }] })
      : filmstripIndexFixture()))
    // The base clip starts 1 s before the overlay and sits 3 s into its source.
    const base = clip({ id: 'b0', src: 'flat.mp4', proxySrc: 'proxy.mp4', start: 1, end: 10, inPoint: 3 } as Partial<VisualItem>)
    const ctx = () => queryCtx({ getFilmstrip: getFilmstrip as never, loader, viewport: zoomedIn, baseItems: [base] })
    const draw = async () => { store.clipTiles(overlay(), r, ctx()); await flush() }
    // settle, the overlay's index, its sheet, then the base clip's index and sheet
    await draw(); settle(); for (let i = 0; i < 5; i++) await draw()
    const tiles = store.clipTiles(overlay(), r, ctx())!
    expect(getFilmstrip.mock.calls.map(c => c[0].src)).toEqual(expect.arrayContaining(['overlays\\title.jsx', 'proxy.mp4']))
    // Pairs: the base footage first, then the overlay tile on top, in the same cell.
    expect(tiles.length % 2).toBe(0)
    for (let i = 0; i < tiles.length; i += 2) {
      expect(tiles[i].image).toBe(videoImg.image)
      expect(tiles[i + 1].image).toBe(overlayImg.image)
      expect(tiles[i].rect).toEqual(tiles[i + 1].rect)
    }
  })

  it('an overlay with no footage under it draws its tile alone, over its own fill', async () => {
    const store = new FilmstripStore()
    const ctx = () => queryCtx({ viewport: zoomedIn, baseItems: [clip({ start: 20, end: 30 })] })
    store.clipTiles(overlay(), r, ctx())
    settle()
    store.clipTiles(overlay(), r, ctx())
    await flush(); store.clipTiles(overlay(), r, ctx()); await flush()
    const tiles = store.clipTiles(overlay(), r, ctx())!
    expect(tiles.length).toBeGreaterThan(0)
    expect(new Set(tiles.map(t => `${t.rect.x}`)).size).toBe(tiles.length) // one tile per cell
  })

  it('never requests a strip for a caption template overlay', () => {
    const store = new FilmstripStore()
    const getFilmstrip = vi.fn().mockResolvedValue(filmstripIndexFixture())
    for (const src of ['templates/captions/karaoke.jsx', 'C:\\ws\\templates\\captions\\pop.jsx']) {
      const cap = overlay({ src })
      store.clipTiles(cap, r, queryCtx({ getFilmstrip, viewport: zoomedIn }))
      settle()
      expect(store.clipTiles(cap, r, queryCtx({ getFilmstrip, viewport: zoomedIn }))).toBeNull()
    }
    expect(getFilmstrip).not.toHaveBeenCalled()
    expect(isCaptionOverlay(overlay({ src: 'overlays/title.jsx' }))).toBe(false)
  })

  it('draws image tiles for an overlay with tiles and the plain box without', async () => {
    const store = new FilmstripStore()
    const item = overlay({ start: 0, end: 4 })
    const p = project({ tracks: [{ id: 'trk-0', items: [item] }] })
    const makeScene = () => scene({
      project: p,
      layout: computeTimelineLayout(p),
      filmstrips: { clipTiles: (it: VisualItem, rc: Rect) => store.clipTiles(it, rc, queryCtx({ viewport: viewport() })) },
      waveforms: { clipColumns: () => null, audioColumns: () => null },
    })
    const before = recordingContext()
    drawTimelineContent(before.ctx, makeScene())
    expect(before.of('drawImage')).toHaveLength(0)
    expect(before.of('fillRect').length).toBeGreaterThan(0) // the plain box still paints
    settle()
    drawTimelineContent(recordingContext().ctx, makeScene())
    await flush(); drawTimelineContent(recordingContext().ctx, makeScene())
    await flush(); drawTimelineContent(recordingContext().ctx, makeScene())
    await flush()
    const after = recordingContext()
    drawTimelineContent(after.ctx, makeScene())
    expect(after.of('drawImage').length).toBeGreaterThan(0)
    store.dispose()
  })
})
