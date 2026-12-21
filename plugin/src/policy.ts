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

import type { HudState, Mode, MuseMsg, SenseFrame } from './types.ts'

export const LIMITS = {
  stop: 1.0, // obstacle ahead nearer than this: act now
  ahead: 2.5, // obstacle ahead nearer than this: caution
  drop: 3.0,
  dropNear: 1.5,
  step: 2.5,
  side: 1.5,
  lostMs: 1500, // no sensor frame for this long: tell the wearer
  museLostMs: 3000, // no headband message for this long: the headband is gone
  walked: 0.4, // metres in 2 seconds: less than this, the wearer stands still (same as the phone)
  testSideMs: 800, // test cue: time for the left ear, and then for the right ear
  testMs: 4000, // test cue: time in all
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
  // An answer to a deliberate signal of the wearer (`intent.ts`). It takes
  // the bottom line in all modes, because the wearer asked for it.
  overlay = ''
  // A small mark that stays at the start of the bottom line: the silent
  // capture is on. The wearer must always know that the camera records.
  mark = ''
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
  private testAt = -Infinity
  private museMsg: MuseMsg | null = null
  private museAt = 0

  // The state of the wearer, from the Muse bridge.
  muse(m: MuseMsg, now: number): void {
    this.museMsg = m
    this.museAt = now
  }

  // The last headband message, or null when the headband is not linked.
  museNow(now: number): MuseMsg | null {
    return this.museMsg && now - this.museAt <= LIMITS.museLostMs ? this.museMsg : null
  }

  // Short text for the glasses. Empty when the headband is not linked.
  museShort(now: number): string {
    const m = this.museNow(now)
    if (!m) return ''
    if (m.state === 'ok' && m.level != null) return `Muse ${Math.round(m.level * 100)}%`
    return m.state === 'settling' ? 'Muse settling' : 'Muse no claim'
  }

  // Full text for the page on the phone.
  museLong(now: number): string {
    const m = this.museNow(now)
    if (!m) return 'none'
    const contact = m.contact ? `, contact ${m.contact.join(' ')}` : ''
    if (m.state === 'ok' && m.level != null) return `Arousal estimate ${Math.round(m.level * 100)}% of the session range${contact}`
    if (m.state === 'settling') return `Settling ${Math.round(m.ready * 100)}%${contact}`
    return `No claim: ${m.reason ?? 'no reason given'}`
  }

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

  // True if the phone says that the wearer stands still now.
  paused(now: number): boolean {
    const f = this.frame
    return f != null && now - this.frameAt <= LIMITS.lostMs && f.moved != null && f.moved < LIMITS.walked
  }

  // The test cue of the sprint checklist starts now. The glasses show the
  // left side, then the right side, in step with the tones in the ears.
  test(now: number): void {
    this.testAt = now
  }

  // Is the system live, and is the headband on the head: one line.
  wearer(now: number): string {
    const phone = this.frame && now - this.frameAt <= LIMITS.lostMs ? 'Phone live' : 'No phone'
    const m = this.museNow(now)
    const onHead = m?.contact != null && m.contact.filter((c) => c <= 2).length >= 2
    return `${phone} | ${!m ? 'No Muse' : onHead ? 'Muse on head' : 'Muse off head'}`
  }

  private testCue(now: number): HudState | null {
    const t = now - this.testAt
    if (t < 0 || t >= LIMITS.testMs) return null
    const foot = this.wearer(now)
    if (t < LIMITS.testSideMs) return { left: '◀ TEST', mid: 'TEST CUE\nleft ear', right: '', foot, level: 1 }
    if (t < 2 * LIMITS.testSideMs) return { left: '', mid: 'TEST CUE\nright ear', right: 'TEST ▶', foot, level: 1 }
    return { left: '', mid: 'TEST CUE\ndone', right: '', foot, level: 0 }
  }

  render(now: number): HudState {
    const s = this.testCue(now) ?? this.draw(now)
    if (this.overlay) return { ...s, foot: this.overlay }
    if (this.mark) return { ...s, foot: s.foot ? `${this.mark} ${s.foot}` : `${this.mark} REC` }
    return s
  }

  private draw(now: number): HudState {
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

    let mid = ''
    let level: 0 | 1 | 2 = 0
    let blocked = false
    if (this.drop.active && this.drop.value != null) {
      mid = `▼ DROP\n${fmt(this.drop.value)}`
      level = this.drop.value <= LIMITS.dropNear ? 2 : 1
    } else if (this.stop.active && this.stop.value != null) {
      mid = `■ STOP\n${fmt(this.stop.value)}`
      level = 2
      blocked = true
    } else if (this.step.active && this.step.value != null) {
      mid = `▲ STEP UP\n${fmt(this.step.value)}`
      level = 1
    } else if (this.ahead.active && this.ahead.value != null) {
      const d = this.ahead.value
      const person = f.people.some((p) => p.side === 'C' && Math.abs(p.d - d) < 0.7)
      mid = `${person ? '● PERSON' : '● AHEAD'}\n${fmt(d)}`
      level = 1
      blocked = true
    } else if (live) {
      mid = f.ahead != null ? fmt(f.ahead) : 'clear'
    } else if (this.mode === 'view' && thing) {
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
    // Live mode is for tests: add the headband state if the line has room.
    const muse = live ? this.museShort(now) : ''
    if (muse && !foot.trim()) foot = muse
    else if (muse && foot.length + muse.length + 3 <= NOTE_CHARS) foot = `${foot.trim()} | ${muse}`
    return { left, mid, right, foot, level }
  }
}
