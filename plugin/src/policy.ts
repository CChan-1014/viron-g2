// Decides what the glasses show. No SDK calls here, so this file runs in Node
// for tests.
//
// Rules from the Viron concept:
//   - Quiet is the default: the display is empty when nothing needs attention.
//   - It suggests, you decide: the display names the hazard and where there is
//     more room. It does not give orders about where to go.
//   - The eyes are busy while the wearer walks. If the phone gives a hazard by
//     vibration or sound, quiet mode shows no hazard text (`eyes: false` in
//     the sensor frame). Live mode shows all, for tests.
//   - A note that is not urgent shows at the bottom edge. The phone sends it
//     only after the wearer has paused.

import type { HudState, Mode, SenseFrame } from './types.ts'

export const LIMITS = {
  stop: 1.0, // obstacle ahead nearer than this: act now
  ahead: 2.5, // obstacle ahead nearer than this: caution
  drop: 3.0,
  dropNear: 1.5,
  step: 2.5,
  side: 1.5,
  lostMs: 1500, // no sensor frame for this long: tell the wearer
  onFrames: 2, // frames a hazard must last before the display shows it
  offFrames: 5, // frames a hazard must be gone before the display clears it
  slack: 0.3, // a shown hazard stays until it is this far past its limit
}

// Stops flicker: a hazard must hold for some frames to switch on or off.
class Latch {
  active = false
  value: number | null = null
  private count = 0

  feed(v: number | null, limit: number): void {
    const inside = v != null && v <= limit + (this.active ? LIMITS.slack : 0)
    if (inside === this.active) this.count = 0
    else if (++this.count >= (inside ? LIMITS.onFrames : LIMITS.offFrames)) {
      this.active = inside
      this.count = 0
    }
    if (v != null) this.value = quantize(v, this.value)
    if (!this.active && v == null) this.value = null
  }
}

// Rounds a distance, and keeps the old number while the change is small.
function quantize(v: number, shown: number | null): number {
  const q = v < 2 ? 0.1 : 0.5
  if (shown != null && Math.abs(v - shown) < q * 0.75) return shown
  return Math.round(v / q) * q
}

const fmt = (d: number): string => `${d.toFixed(1)} m`

const NOTE_CHARS = 44 // one line at the bottom of the display

export class Policy {
  mode: Mode = 'quiet'
  private frame: SenseFrame | null = null
  private frameAt = 0
  private drop = new Latch()
  private stop = new Latch()
  private step = new Latch()
  private ahead = new Latch()
  private left = new Latch()
  private right = new Latch()
  private note = ''
  private noteUntil = 0

  // Shows a short text at the bottom edge for some seconds. One line: a
  // longer text is cut.
  show(text: string, seconds: number, now: number): void {
    this.note = text.length > NOTE_CHARS ? `${text.slice(0, NOTE_CHARS - 3)}...` : text
    this.noteUntil = now + seconds * 1000
  }

  // `now` is a steady clock in milliseconds (performance.now()).
  push(f: SenseFrame, now: number): void {
    this.frame = f
    this.frameAt = now
    this.drop.feed(f.drop, LIMITS.drop)
    this.stop.feed(f.ahead, LIMITS.stop)
    this.step.feed(f.step, LIMITS.step)
    this.ahead.feed(f.ahead, LIMITS.ahead)
    this.left.feed(f.left, LIMITS.side)
    this.right.feed(f.right, LIMITS.side)
  }

  render(now: number): HudState {
    const f = this.frame
    const live = this.mode === 'live'
    const note = now < this.noteUntil ? this.note : ''
    if (!f) {
      return { left: '', right: '', mid: 'WAITING\nfor sensor', foot: note || 'Start Viron Sense on the phone', level: 0 }
    }
    if (now - this.frameAt > LIMITS.lostMs) {
      return { left: '', right: '', mid: 'NO SENSOR', foot: 'Hazard alerts are off', level: 1 }
    }

    // The thing that the phone points at, with its distance: "Chair 1.4 m".
    const seen = f.objects[0]
    const thing = seen ? (seen.d != null ? `${seen.name} ${fmt(seen.d)}` : seen.name) : ''

    // The most urgent hazard shows: level 2 before level 1, and the nearer one
    // when two have the same level. So a far drop never hides a near obstacle.
    const hazards: { mid: string; level: 1 | 2; d: number; blocked: boolean }[] = []
    if (this.drop.active && this.drop.value != null) {
      const d = this.drop.value
      hazards.push({ mid: `▼ DROP\n${fmt(d)}`, level: d <= LIMITS.dropNear ? 2 : 1, d, blocked: false })
    }
    if (this.stop.active && this.stop.value != null) {
      hazards.push({ mid: `■ STOP\n${fmt(this.stop.value)}`, level: 2, d: this.stop.value, blocked: true })
    } else if (this.ahead.active && this.ahead.value != null) {
      const d = this.ahead.value
      const person = f.people.some((p) => p.side === 'C' && Math.abs(p.d - d) < 0.7)
      hazards.push({ mid: `${person ? '● PERSON' : '● AHEAD'}\n${fmt(d)}`, level: 1, d, blocked: true })
    }
    if (this.step.active && this.step.value != null) {
      hazards.push({ mid: `▲ STEP UP\n${fmt(this.step.value)}`, level: 1, d: this.step.value, blocked: false })
    }
    hazards.sort((a, b) => b.level - a.level || a.d - b.d)
    const top = hazards[0]

    let mid = top?.mid ?? ''
    let level: 0 | 1 | 2 = top?.level ?? 0
    let blocked = top?.blocked ?? false
    if (!top && live) {
      mid = f.ahead != null ? fmt(f.ahead) : 'clear'
    } else if (!top && this.mode === 'view' && thing) {
      // Picture mode, no hazard: name the thing that the phone points at.
      mid = thing
    }

    const side = (l: Latch, v: number | null, text: (s: string) => string): string => {
      if (l.active && l.value != null) {
        level = Math.max(level, 1) as 0 | 1 | 2
        return text(fmt(l.value))
      }
      if (!live) return ''
      return text(v != null ? fmt(v) : 'clear')
    }
    let left = side(this.left, f.left, (s) => `◀ ${s}`)
    let right = side(this.right, f.right, (s) => `${s} ▶`)

    // The phone gives this hazard to the body, or the hazard needs no alert:
    // the display stays clear.
    if (this.mode === 'quiet' && f.eyes === false) {
      mid = ''
      left = ''
      right = ''
      level = 0
      blocked = false
    }

    let foot = ''
    if (blocked) {
      // A side with no return is clear as far as the sensor can see.
      const roomL = f.left ?? f.range
      const roomR = f.right ?? f.range
      if (Math.max(roomL, roomR) >= 2 && Math.abs(roomL - roomR) >= 0.7) {
        foot = `More room on the ${roomL > roomR ? 'left' : 'right'}`
      }
    }
    if (!foot && note) foot = note
    if (!foot && f.track === 'nofloor') foot = 'Floor not found: tilt the phone down'
    if (!foot && f.track === 'limited') foot = 'Tracking limited: drop alerts are off'
    if (!foot && live) {
      const p = f.people[0]
      foot = thing && seen.name !== 'Person'
        ? thing
        : p
        ? `Person ${p.side === 'L' ? 'left' : p.side === 'R' ? 'right' : 'ahead'} ${fmt(p.d)}`
        : `${f.src}  ${f.fps != null ? `${Math.round(f.fps)} Hz` : ''}`
    }
    return { left, mid, right, foot, level }
  }
}
