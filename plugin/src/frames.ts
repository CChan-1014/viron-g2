// Frames mode: changes the things that the phone found into frames on the
// glasses canvas. No SDK calls here, so this file runs in Node for tests.
//
// The phone camera image is upright (3 wide, 4 high) and the canvas is 2 wide,
// 1 high. The canvas shows the middle band of the camera image at its full
// width, the same band as the picture in picture mode.
//
// The frames show where a thing is in the camera image. They are not lined up
// with the real thing that the wearer sees through the lens: for that, the
// camera must be on the head, and the display must be calibrated to it.

import type { SeenObject } from './types.ts'

export interface FrameBox {
  id: number // the tracker number of the thing
  x: number // canvas pixels
  y: number
  w: number
  h: number
  label: string
}

export const CANVAS = { w: 576, h: 288 }
export const BAND = 0.375 // part of the camera image height that the canvas shows
export const MAX_FRAMES = 6 // the page has no room for more containers
const MIN_SEEN = 24 // less than this of a thing on the canvas: no frame
const MIN_W = 132 // room for the label inside the frame
const MIN_H = 80 // 2 lines of text. With less, the container shows a scroll bar.

const even = (v: number): number => Math.round(v / 2) * 2

export function toFrames(objects: SeenObject[]): FrameBox[] {
  const out: FrameBox[] = []
  // The phone sends the thing that it points at first. If there are too many
  // things, the first ones get a frame.
  for (const o of objects) {
    let x0 = Math.max(0, o.x * CANVAS.w)
    let x1 = Math.min(CANVAS.w, (o.x + o.w) * CANVAS.w)
    let y0 = Math.max(0, ((o.y - (1 - BAND) / 2) / BAND) * CANVAS.h)
    let y1 = Math.min(CANVAS.h, ((o.y + o.h - (1 - BAND) / 2) / BAND) * CANVAS.h)
    if (x1 - x0 < MIN_SEEN || y1 - y0 < MIN_SEEN) continue // above or below the band

    // A small frame grows around its middle, and stays on the canvas.
    if (x1 - x0 < MIN_W) {
      const mid = Math.min(CANVAS.w - MIN_W / 2, Math.max(MIN_W / 2, (x0 + x1) / 2))
      x0 = mid - MIN_W / 2
      x1 = mid + MIN_W / 2
    }
    if (y1 - y0 < MIN_H) {
      const mid = Math.min(CANVAS.h - MIN_H / 2, Math.max(MIN_H / 2, (y0 + y1) / 2))
      y0 = mid - MIN_H / 2
      y1 = mid + MIN_H / 2
    }
    const name = o.name.length > 14 ? `${o.name.slice(0, 13)}.` : o.name
    out.push({
      id: o.id,
      x: even(x0),
      y: even(y0),
      w: even(x1 - x0),
      h: even(y1 - y0),
      label: o.d != null ? `${name}\n${o.d.toFixed(1)} m` : name,
    })
    if (out.length === MAX_FRAMES) break
  }
  // Sorted by tracker number, so that a thing keeps its container.
  return out.sort((a, b) => a.id - b.id)
}
