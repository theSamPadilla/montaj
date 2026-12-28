/**
 * Where a capture is drawn on, so that the final encode converts and blends that part of the picture and not all of it.
 *
 * A caption or a lower third covers a tenth of its canvas, and the other nine tenths were converted to the film's colours and
 * blended too, in every frame. What is cut away here is fully transparent in every frame of the capture, so the film comes out
 * the same, pixel for pixel (test/drawn-area.integration.test.mjs).
 *
 * Captions captured many frames to a picture know their rows (caption-sheet.js). For every other capture the chunk's ffmpeg looks
 * at each picture on its way to the file (DRAWN_FILTER) and says where it is drawn on (drawnIn). An area is never a guess: with a frame
 * that nothing was said about, or a box that reads differently, there is none, and then the whole picture is laid on, as it always
 * was.
 */

/**
 * The chunk's ffmpeg writes a line for each frame: the box around every pixel that is not fully transparent. On a branch of its
 * own: the pictures that go to the file are converted as they always were. `format` is for a picture with nothing transparent,
 * which Chrome writes without an alpha.
 */
export const DRAWN_FILTER = 'split[kept][seen];[seen]format=rgba|gbrap,alphaextract,bbox=min_val=0,nullsink;[kept]null'

/**
 * What a chunk's ffmpeg said about its `frames` frames: the box around everything drawn in any of them, in the capture's pixels
 * (`x1` and `y1` are the first column and row past it), and the capture's size. Null when anything is in doubt. A line is written in
 * pieces, and another message can come between them, so what is counted is the pieces: one with a frame's number and time for every
 * frame, and after it, where the frame is drawn on, one with its box.
 */
export function drawnIn(said, frames) {
  const [, width, height] = /Video: ffv1\b.*?, (\d+)x(\d+)/.exec(said) ?? []
  const seen = said.match(/n:\d+ pts:\d+ pts_time:/g) ?? []
  const boxes = [...said.matchAll(/ x1:(\d+) x2:(\d+) y1:(\d+) y2:(\d+) w:/g)]
  if (!width || seen.length !== frames || boxes.length !== said.split(' x1:').length - 1) return null
  const drawn = { width: Number(width), height: Number(height), x0: Infinity, y0: Infinity, x1: 0, y1: 0 }
  for (const [x1, x2, y1, y2] of boxes.map((box) => box.slice(1).map(Number))) {
    drawn.x0 = Math.min(drawn.x0, x1)
    drawn.y0 = Math.min(drawn.y0, y1)
    drawn.x1 = Math.max(drawn.x1, x2 + 1)
    drawn.y1 = Math.max(drawn.y1, y2 + 1)
  }
  return drawn
}

/** The area of captions captured many frames to a picture: their rows, as wide as the picture (`sheet`: caption-sheet.js). */
export const drawnOnSheet = ({ width, height, top, strip }) => ({ width, height, x0: 0, y0: top, x1: width, y1: top + strip })

/** The box around two areas of one capture; null when either is not known. */
export function bothDrawn(a, b) {
  if (!a || !b || a.width !== b.width || a.height !== b.height) return null
  return { ...a, x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) }
}

/** Kept around what is drawn: the colour of a pixel is made from others up to 8 away. */
const MARGIN = 16

/** A cut starts on a multiple of this: an even one, as chroma has half as many pixels, and one that leaves a dither's 8x8 pattern where it was. */
const GRID = 16

/** Past this share of the picture a cut saves nothing worth a longer graph. */
const MOST = 0.7

/**
 * The part of a capture to lay on, `{ x, y, w, h }`, or null for all of it: when its area is not known, when it is turned or not laid
 * on at its own size (`box`: toRotatedPixelBox), when nothing is drawn, and when nearly all of it is. A side that is drawn on up to
 * the picture's edge ends there, as the whole picture does.
 */
export function cutTo(drawn, { scaledW, scaledH, isIdentity }) {
  if (!drawn || !isIdentity || drawn.width !== scaledW || drawn.height !== scaledH || !(drawn.x0 < drawn.x1)) return null
  const from = (v) => Math.max(0, Math.floor((v - MARGIN) / GRID) * GRID)
  const to = (v, end) => Math.min(end, Math.ceil((v + MARGIN) / GRID) * GRID)
  const x = from(drawn.x0), y = from(drawn.y0)
  const w = to(drawn.x1, scaledW) - x, h = to(drawn.y1, scaledH) - y
  return w * h > MOST * scaledW * scaledH ? null : { x, y, w, h }
}
