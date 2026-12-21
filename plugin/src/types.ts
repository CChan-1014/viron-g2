// Messages on the feed. The phone sensing app sends `sense` frames.
// The glasses plugin sends `hud` frames back so that other clients can see
// what the glasses show.

export type Side = 'L' | 'C' | 'R'
// quiet: hazards only. live: all distances. track: a frame around each thing
// in view. view: a picture from the phone.
export type Mode = 'quiet' | 'live' | 'track' | 'view'

export interface Person {
  d: number // distance ahead, metres
  side: Side
}

// One thing that the phone camera found. The frame is in the upright camera
// image: 0...1, with the origin at the top left.
export interface SeenObject {
  id: number // stays the same while the phone follows the thing
  name: string // 'Chair', 'Person', or 'Object' if the phone has no sure name
  d: number | null // metres from the phone, from the LiDAR scanner
  x: number
  y: number
  w: number
  h: number
  ttc?: number | null // seconds to contact, for a vehicle on a collision course
}

export interface SenseFrame {
  type: 'sense'
  t: number // sensor clock, milliseconds since 1970
  src: string // 'iphone-lidar' or 'mock'
  range: number // largest distance the sensor reports, metres
  ahead: number | null // nearest obstacle in the walking corridor
  left: number | null // nearest obstacle ahead and to the left
  right: number | null // nearest obstacle ahead and to the right
  drop: number | null // ground goes down (kerb down, stairs down)
  step: number | null // low rise (kerb up, step up)
  people: Person[]
  objects: SeenObject[] // the thing that the phone points at comes first
  fps: number | null
  track: string | null // 'normal', 'limited' or 'nofloor'
  // Metres that the phone moved over the ground in the last 2 seconds.
  moved?: number | null
  // false: the glasses must not show hazard text now. The phone gives the
  // hazard by vibration or sound, or the hazard needs no alert.
  eyes?: boolean | null
}

// A short text for the edge of the display: a note that waited until the
// wearer paused, or the text of a sign that the phone read.
export interface ShowMsg {
  type: 'show'
  text: string
  seconds: number
}

export function toShowMsg(m: any): ShowMsg | null {
  if (!m || m.type !== 'show' || typeof m.text !== 'string') return null
  const seconds = num(m.seconds) ?? 8
  return { type: 'show', text: m.text.replace(/\s+/g, ' ').trim().slice(0, 120), seconds: Math.min(30, Math.max(1, seconds)) }
}

// The state of the wearer, from a Muse headband through the Muse bridge
// (`muse/bridge.ts`). `level` is a band-power ratio of the EEG against the
// range of this session. It is an estimate of arousal. It is not emotion,
// stress, focus or thought.
export interface MuseMsg {
  type: 'muse'
  t: number
  src: string // 'muselog-osc'
  // no_claim: the electrodes cannot support a number. `reason` says why.
  state: 'ok' | 'settling' | 'no_claim'
  reason: string | null
  contact: number[] | null // TP9, AF7, AF8, TP10: 1 good, 2 medium, 4 bad
  index: number | null // (beta + gamma) / (alpha + theta)
  level: number | null // 0...1 in the range of this session
  ready: number // 0...1: how much of the settling time is done
  rate: number | null // EEG samples a second that arrive
  acc: number[] | null // accelerometer of the headband, g
}

export function toMuseMsg(m: any): MuseMsg | null {
  if (!m || m.type !== 'muse') return null
  const state = m.state === 'ok' || m.state === 'settling' ? m.state : 'no_claim'
  const list = (v: any, n: number): number[] | null =>
    Array.isArray(v) && v.length >= n && v.slice(0, n).every((x: unknown) => num(x) != null) ? v.slice(0, n) : null
  const level = num(m.level)
  return {
    type: 'muse',
    t: num(m.t) ?? Date.now(),
    src: typeof m.src === 'string' ? m.src : 'unknown',
    // A number without the state `ok` is not a claim: drop it.
    state: state === 'ok' && level == null ? 'no_claim' : state,
    reason: typeof m.reason === 'string' ? m.reason.slice(0, 60) : null,
    contact: list(m.contact, 4),
    index: num(m.index),
    level: state === 'ok' && level != null ? Math.min(1, Math.max(0, level)) : null,
    ready: Math.min(1, Math.max(0, num(m.ready) ?? 0)),
    rate: num(m.rate),
    acc: list(m.acc, 3),
  }
}

export interface HudState {
  left: string
  mid: string
  right: string
  foot: string
  level: 0 | 1 | 2 // 0 information, 1 caution, 2 act now
}

export interface HudMsg extends HudState {
  type: 'hud'
  t: number
  mode: Mode
  lag: number | null // sensor frame to display decision, milliseconds
}

// A picture for the glasses: a PNG file in base64, 288 x 144, greyscale.
export interface ImageMsg {
  type: 'image'
  t: number
  kind: string // 'camera', 'depth' or 'mock'
  w: number
  h: number
  png: string
}

export function toImageMsg(m: any): ImageMsg | null {
  if (!m || m.type !== 'image' || typeof m.png !== 'string' || m.png.length > 200_000) return null
  return { type: 'image', t: num(m.t) ?? Date.now(), kind: String(m.kind ?? ''), w: num(m.w) ?? 288, h: num(m.h) ?? 144, png: m.png }
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

// The phone leaves out keys that have no value. Fill them in here.
export function toSenseFrame(m: any): SenseFrame | null {
  if (!m || m.type !== 'sense') return null
  const people: Person[] = Array.isArray(m.people)
    ? m.people
        .filter((p: any) => p && num(p.d) != null)
        .map((p: any) => ({ d: p.d, side: p.side === 'L' || p.side === 'R' ? p.side : 'C' }))
    : []
  const objects: SeenObject[] = Array.isArray(m.objects)
    ? m.objects
        .filter((o: any) => o && typeof o.name === 'string' && o.name)
        .slice(0, 8)
        .map((o: any, i: number) => ({
          id: num(o.id) ?? i + 1,
          name: o.name.slice(0, 18),
          d: num(o.d),
          x: num(o.x) ?? 0,
          y: num(o.y) ?? 0,
          w: num(o.w) ?? 0,
          h: num(o.h) ?? 0,
          ttc: num(o.ttc),
        }))
    : []
  return {
    type: 'sense',
    t: num(m.t) ?? Date.now(),
    src: typeof m.src === 'string' ? m.src : 'unknown',
    range: num(m.range) ?? 5,
    ahead: num(m.ahead),
    left: num(m.left),
    right: num(m.right),
    drop: num(m.drop),
    step: num(m.step),
    people,
    objects,
    fps: num(m.fps),
    track: typeof m.track === 'string' ? m.track : null,
    moved: num(m.moved),
    eyes: typeof m.eyes === 'boolean' ? m.eyes : null,
  }
}
