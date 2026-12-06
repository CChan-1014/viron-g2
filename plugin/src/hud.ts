// Draws the HUD on the glasses with Even Hub SDK containers.
//
// The G2 canvas is 576 x 288 pixels. There is one font and no text alignment,
// so position comes from where each container sits.
//
//   Text layout (quiet and live mode)        Picture layout (picture mode)
//   +------------------------------------+   +------------------------------------+
//   |                                    |   |          +--------------+          |
//   | [left]    [mid: hazard]    [right] |   | [left]   |   picture    |  [right] |
//   |           [    distance]           |   |          +--------------+          |
//   |                                    |   |          [mid: hazard]             |
//   | [foot: one short line]             |   | [foot: one short line]             |
//   +------------------------------------+   +------------------------------------+
//
// Frames layout (frames mode): each thing in view is one text container with
// a border: the border is the frame, and the text is the name and the
// distance. A page has 8 text containers at most. One collects touch events
// and one is a line at the bottom for all hazard text, so 6 are frames.
// A container cannot move, so the page is built again when a frame moves.
// That call is small (no image data), so it is much faster than a picture.
//
// Container 1 fills the canvas and only collects touch events.

import {
  CreateStartUpPageContainer,
  ImageContainerProperty,
  ImageRawDataUpdate,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
} from '@evenrealities/even_hub_sdk'
import type { FrameBox } from './frames.ts'
import type { HudState } from './types.ts'

type Key = 'mid' | 'left' | 'right' | 'foot'
export type Layout = 'text' | 'view' | 'track'
type Box = { id: number; x: number; y: number; w: number; h: number }

// Order matters: the hazard text is sent first.
const ORDER: Key[] = ['mid', 'left', 'right', 'foot']

const BOXES: Record<Layout, Record<Key, Box>> = {
  text: {
    left: { id: 2, x: 8, y: 112, w: 160, h: 48 },
    mid: { id: 3, x: 180, y: 84, w: 220, h: 96 },
    right: { id: 4, x: 420, y: 112, w: 148, h: 48 },
    foot: { id: 5, x: 8, y: 236, w: 560, h: 44 },
  },
  view: {
    left: { id: 2, x: 8, y: 96, w: 128, h: 48 },
    mid: { id: 3, x: 144, y: 190, w: 288, h: 44 },
    right: { id: 4, x: 440, y: 96, w: 128, h: 48 },
    foot: { id: 5, x: 8, y: 240, w: 560, h: 44 },
  },
  // Only `mid` is on the page in this layout.
  track: {
    left: { id: 2, x: 8, y: 96, w: 128, h: 48 },
    mid: { id: 3, x: 8, y: 240, w: 560, h: 44 },
    right: { id: 4, x: 440, y: 96, w: 128, h: 48 },
    foot: { id: 5, x: 8, y: 240, w: 560, h: 44 },
  },
}

// Frames mode: one container for each thing, 6 at most.
const FRAME_IDS = [7, 8, 9, 10, 11, 12]
const MOVE_PX = 10 // a frame on the glasses moves only if the thing moved this far
// Shortest time between two page builds. Not measured on real glasses: if the
// display flickers there, make this longer.
const REBUILD_GAP_MS = 120

// One image container can be 288 x 144 at most.
const PICTURE = { id: 6, name: 'picture', x: 144, y: 40, w: 288, h: 144 }

const BRIGHT = 4
const DIM = 2
const GAP_MS = 80 // pause between updates on the Bluetooth link

interface Cell {
  content: string
  color: number
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const blank = (): Record<Key, Cell> => ({
  mid: { content: '', color: BRIGHT },
  left: { content: '', color: BRIGHT },
  right: { content: '', color: BRIGHT },
  foot: { content: '', color: DIM },
})

export class Hud {
  private sent = blank()
  private want = blank()
  private state: HudState | null = null
  private layout: Layout = 'text'
  private shownLayout: Layout = 'text'
  private picture: Uint8Array | null = null // newest picture that is not sent yet
  private frames: FrameBox[] = [] // frames mode: where the frames must be
  private shownFrames: FrameBox[] = [] // frames mode: what the page has now
  private rebuiltAt = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private busy = false
  private ready = false
  private bridge: EvenAppBridge

  constructor(bridge: EvenAppBridge) {
    this.bridge = bridge
  }

  // The text containers get their text when the page is built, so no text
  // update is necessary after a page build.
  private page(layout: Layout, cells: Record<Key, Cell>, frames: FrameBox[]) {
    const boxes = BOXES[layout]
    const first = 2 + frames.length // z order: touch, frames, text
    const text = (k: Key, z: number) =>
      new TextContainerProperty({
        xPosition: boxes[k].x,
        yPosition: boxes[k].y,
        width: boxes[k].w,
        height: boxes[k].h,
        borderWidth: 0,
        paddingLength: 2,
        containerID: boxes[k].id,
        containerName: k,
        content: cells[k].content || ' ',
        textColor: cells[k].color,
        isEventCapture: 0,
        zOrderIndex: z,
      })
    const frame = (f: FrameBox, i: number) =>
      new TextContainerProperty({
        xPosition: f.x,
        yPosition: f.y,
        width: f.w,
        height: f.h,
        borderWidth: 2,
        borderColor: 13,
        borderRadius: 4,
        paddingLength: 6,
        containerID: FRAME_IDS[i],
        containerName: `frame${i + 1}`,
        content: f.label,
        textColor: BRIGHT,
        isEventCapture: 0,
        zOrderIndex: 2 + i,
      })
    const touch = new TextContainerProperty({
      xPosition: 0,
      yPosition: 0,
      width: 576,
      height: 288,
      borderWidth: 0,
      paddingLength: 0,
      containerID: 1,
      containerName: 'touch',
      content: ' ',
      isEventCapture: 1,
      zOrderIndex: 1,
    })
    if (layout === 'track') {
      const textObject = [touch, ...frames.map(frame), text('mid', first)]
      return { containerTotalNum: textObject.length, textObject }
    }
    const textObject = [
      touch,
      text('left', first),
      text('mid', first + 1),
      text('right', first + 2),
      text('foot', first + 3),
    ]
    if (layout !== 'view') return { containerTotalNum: textObject.length, textObject }
    const picture = new ImageContainerProperty({
      xPosition: PICTURE.x,
      yPosition: PICTURE.y,
      width: PICTURE.w,
      height: PICTURE.h,
      containerID: PICTURE.id,
      containerName: PICTURE.name,
      zOrderIndex: first + 4,
    })
    return { containerTotalNum: 6, textObject, imageObject: [picture] }
  }

  // Creates the page. Returns the SDK result code: 0 is success.
  async create(): Promise<number> {
    const cells = { ...this.want }
    const page = this.page(this.layout, cells, [])
    let result: number = await this.bridge.createStartUpPageContainer(new CreateStartUpPageContainer(page))
    if (result !== 0) {
      // After a hot reload the page exists already, and a second create is
      // refused. Replace the page in that case.
      const rebuilt = await this.bridge.rebuildPageContainer(new RebuildPageContainer(page))
      if (rebuilt) result = 0
    }
    this.ready = result === 0
    this.shownLayout = this.layout
    this.shownFrames = []
    if (this.ready) this.sent = cells
    if (this.ready) void this.pump()
    return result
  }

  set(s: HudState): void {
    this.state = s
    const main = s.level > 0 ? BRIGHT : DIM
    // In the picture layout and the frames layout there is room for one line only.
    const mid = this.layout !== 'text' ? s.mid.replace('\n', ' ') : s.mid
    if (this.layout === 'track') {
      // One line for all hazard text: side, hazard, side. If there is no
      // hazard, the line has the foot text.
      const line = [s.left, mid, s.right].filter(Boolean).join('    ')
      this.want = blank()
      this.want.mid = line ? { content: line, color: main } : { content: s.foot, color: DIM }
      void this.pump()
      return
    }
    this.want = {
      mid: { content: mid, color: main },
      left: { content: s.left, color: main },
      right: { content: s.right, color: main },
      foot: { content: s.foot, color: DIM },
    }
    void this.pump()
  }

  setLayout(layout: Layout): void {
    if (layout === this.layout) return
    this.layout = layout
    this.picture = null
    if (layout !== 'track') this.frames = []
    if (this.state) this.set(this.state)
    else void this.pump()
  }

  // Frames mode: where the frames must be now.
  setFrames(frames: FrameBox[]): void {
    if (this.layout !== 'track') return
    this.frames = frames.slice(0, FRAME_IDS.length)
    void this.pump()
  }

  private framesMoved(): boolean {
    if (this.frames.length !== this.shownFrames.length) return true
    return this.frames.some((f, i) => {
      const s = this.shownFrames[i]
      return (
        Math.abs(f.x - s.x) > MOVE_PX ||
        Math.abs(f.y - s.y) > MOVE_PX ||
        Math.abs(f.w - s.w) > MOVE_PX ||
        Math.abs(f.h - s.h) > MOVE_PX
      )
    })
  }

  // Shows a picture (the bytes of a PNG file). Only in the picture layout.
  // If pictures come faster than the glasses take them, older ones are dropped.
  image(png: Uint8Array): void {
    if (this.layout !== 'view') return
    this.picture = png
    void this.pump()
  }

  // All calls to the glasses go through this loop, one at a time:
  // layout change first, then text that changed, then the picture.
  // Newer states replace older ones while a call is in progress, so the
  // glasses always get the latest state and never a backlog.
  private async pump(): Promise<void> {
    if (this.busy || !this.ready) return
    this.busy = true
    try {
      let failures = 0
      for (;;) {
        const moved = this.layout === 'track' && this.framesMoved()
        const wait = moved ? this.rebuiltAt + REBUILD_GAP_MS - performance.now() : 0
        if (this.shownLayout === this.layout && wait > 0 && !this.timer) {
          // Too soon after the last page build. Come back for the frames.
          this.timer = setTimeout(() => {
            this.timer = null
            void this.pump()
          }, wait)
        }
        if (this.shownLayout !== this.layout || (moved && wait <= 0)) {
          const layout = this.layout
          const cells = { ...this.want }
          const frames = layout === 'track' ? this.frames.map((f) => ({ ...f })) : []
          const ok = await this.bridge.rebuildPageContainer(new RebuildPageContainer(this.page(layout, cells, frames)))
          if (!ok) {
            console.warn('HUD layout change did not go through')
            await sleep(500)
            if (++failures >= 3) break
            continue
          }
          failures = 0
          this.shownLayout = layout
          this.shownFrames = frames
          this.sent = cells // the new page has this text already
          this.rebuiltAt = performance.now()
          await sleep(GAP_MS)
          continue
        }

        // A frame that did not move, with a new distance or a new name.
        const stale = this.shownLayout === 'track' && !moved
          ? this.frames.findIndex((f, i) => f.label !== this.shownFrames[i].label)
          : -1
        if (stale >= 0) {
          const label = this.frames[stale].label
          try {
            await this.bridge.textContainerUpgrade(
              new TextContainerUpgrade({
                containerID: FRAME_IDS[stale],
                containerName: `frame${stale + 1}`,
                content: label,
              }),
            )
          } catch (err) {
            console.error('textContainerUpgrade failed', err)
          }
          this.shownFrames[stale].label = label
          await sleep(GAP_MS)
          continue
        }

        // An empty box has no visible brightness, so a brightness change alone
        // is not sent for it.
        const k = ORDER.find((key) => {
          const want = this.want[key]
          const sent = this.sent[key]
          return want.content !== sent.content || (want.content !== '' && want.color !== sent.color)
        })
        if (k) {
          const cell = { ...this.want[k] }
          let ok = false
          try {
            ok = await this.bridge.textContainerUpgrade(
              new TextContainerUpgrade({
                containerID: BOXES[this.shownLayout][k].id,
                containerName: k,
                content: cell.content || ' ',
                textColor: cell.color,
              }),
            )
          } catch (err) {
            console.error('textContainerUpgrade failed', err)
          }
          if (ok) {
            this.sent[k] = cell
            failures = 0
          } else if (++failures >= 3) {
            console.warn(`HUD update for "${k}" did not go through`)
            this.sent[k] = cell
            failures = 0
          } else {
            await sleep(250)
          }
          await sleep(GAP_MS)
          continue
        }

        if (this.picture && this.shownLayout === 'view') {
          const png = this.picture
          this.picture = null
          try {
            const result = await this.bridge.updateImageRawData(
              new ImageRawDataUpdate({ containerID: PICTURE.id, containerName: PICTURE.name, imageData: Array.from(png) }),
            )
            if (result !== 'success') console.warn('picture update:', result)
          } catch (err) {
            console.error('updateImageRawData failed', err)
          }
          await sleep(GAP_MS)
          continue
        }
        break
      }
    } finally {
      this.busy = false
    }
  }
}
