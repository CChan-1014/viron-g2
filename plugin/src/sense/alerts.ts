// Changes sensor frames into alert pulses, like a parking sensor: the nearer
// the hazard, the faster the pulses. A port of ios/VironSense/HazardAlert.swift
// (with its fixes: a quiet hazard does not hide an urgent one, and a hazard at
// the edge of a rule does not get a burst of pulses), for sensors other than
// the iPhone (Meta Quest 3). There is no object detector here, so there is no
// vehicle alert.
//
// The wearer must stay calm, so the default is few alerts (mode 'critical'):
//   1. The wearer walks: the sensor moved 0.4 m or more in the last 2 seconds.
//   2. The hazard comes nearer, 0.2 m a second or faster.
//   3. The hazard is safety-critical: contact in 2 seconds or less, or a
//      hazard of level 2 (stop, near drop).
// 'approach' uses only rules 1 and 2. 'always' uses no rule.
//
// No browser calls here, so this file runs in Node for tests.

import type { SenseFrame } from '../types.ts'

export type PulseKind = 'ahead' | 'stop' | 'drop' | 'step' | 'side'
export type AlertMode = 'critical' | 'approach' | 'always'

export interface Tone {
  hz: number
  seconds: number
}

export interface Pulse {
  kind: PulseKind
  distance: number // metres to the hazard
  level: 0 | 1 | 2 // 0 information, 1 caution, 2 act now
  pan: number // sound: -1 left ear, 0 both ears, 1 right ear
  strength: number // 0...1, for the vibration and the loudness
  taps: number // vibrations in this pulse. 0 = sound only
  tones: Tone[] // played one after the other
  text: string // "AHEAD 1.8 m"
  closing: number | null // metres a second that the hazard comes nearer
  ttc: number | null // seconds to contact
}

// The distance limits are the same as in policy.ts and HazardAlert.swift.
export const ALERT_LIMITS = {
  stop: 1.0,
  ahead: 2.5,
  drop: 3.0,
  dropNear: 1.5,
  step: 2.5,
  side: 1.5,
  onFrames: 2, // frames a hazard must last before an alert starts
  offFrames: 5, // frames a hazard must be gone before the alert stops
  slack: 0.3, // an alert stays until the hazard is this far past its limit
  minGap: 0.15, // seconds between two pulses, at least
  walked: 0.4, // metres in 2 seconds: the wearer walks
  closing: 0.2, // metres a second nearer: an approach
  hold: 0.3, // seconds that an approach stays after the last sign of it
  trendSeconds: 0.6, // the speed comes from this much time
  maxSpeed: 3.0, // a faster change is another thing, not the same thing nearer
  critical: 2.0, // seconds to contact: safety-critical
}
const L = ALERT_LIMITS

/** The slope of a straight line through the points (least squares). */
export function slope(points: { x: number; y: number }[]): number {
  const n = points.length
  if (n < 2) return 0
  let mx = 0
  let my = 0
  for (const p of points) {
    mx += p.x
    my += p.y
  }
  mx /= n
  my /= n
  let top = 0
  let bottom = 0
  for (const p of points) {
    top += (p.x - mx) * (p.y - my)
    bottom += (p.x - mx) * (p.x - mx)
  }
  return bottom > 0 ? top / bottom : 0
}

/** How fast one distance gets smaller. */
class Trend {
  private samples: { t: number; d: number }[] = []
  private approachUntil = -Infinity

  feed(d: number | null, time: number): void {
    this.samples = this.samples.filter((s) => time - s.t <= L.trendSeconds)
    if (d == null) return // a frame with no value: the old samples stay
    const last = this.samples[this.samples.length - 1]
    if (last && Math.abs(d - last.d) > L.maxSpeed * Math.max(time - last.t, 0.05) + 0.1) {
      // The sensor looks at another thing now. Start again.
      this.samples = []
      this.approachUntil = -Infinity
    }
    this.samples.push({ t: time, d })
    const speed = this.closing
    if (speed != null && speed >= L.closing) this.approachUntil = time + L.hold
  }

  /** Metres a second that the hazard comes nearer. null while there are not
   *  sufficient samples. */
  get closing(): number | null {
    const s = this.samples
    if (s.length < 4 || s[s.length - 1].t - s[0].t < 0.3) return null
    return -slope(s.map((p) => ({ x: p.t, y: p.d })))
  }

  /** True if the hazard comes nearer. If the speed is not known, `unknown`. */
  approaching(time: number, unknown: boolean): boolean {
    return this.closing == null ? unknown : time < this.approachUntil
  }
}

/** Stops flicker: a hazard must hold for some frames to switch on or off. */
class Latch {
  active = false
  value: number | null = null
  private count = 0

  feed(v: number | null, limit: number): void {
    const inside = v != null && v <= limit + (this.active ? L.slack : 0)
    if (inside === this.active) this.count = 0
    else if (++this.count >= (inside ? L.onFrames : L.offFrames)) {
      this.active = inside
      this.count = 0
    }
    if (v != null) this.value = v
    else if (!this.active) this.value = null
  }
}

interface Cue {
  pulse: Pulse
  interval: number // seconds to the next pulse
}

type Readings = Pick<SenseFrame, 'ahead' | 'left' | 'right' | 'drop' | 'step' | 'moved'>

export class HazardAlert {
  mode: AlertMode = 'critical'
  /** The alert that is active now: "AHEAD 1.8 m". Empty if none. If the alert
   *  gives no pulse, the text says why: "AHEAD 1.8 m (quiet: ...)". */
  text = ''
  /** True while there is a hazard in range that gives no pulse. */
  filtered = false

  private drop = new Latch()
  private stop = new Latch()
  private step = new Latch()
  private ahead = new Latch()
  private left = new Latch()
  private right = new Latch()
  private dropTrend = new Trend()
  private stepTrend = new Trend()
  private aheadTrend = new Trend()
  private leftTrend = new Trend()
  private rightTrend = new Trend()
  private lastKind: PulseKind | null = null
  private lastAt = -Infinity

  reset(): void {
    const mode = this.mode
    Object.assign(this, new HazardAlert())
    this.mode = mode
  }

  /** Call for each sensor frame. `time` is a steady clock in seconds. Gives a
   *  pulse when it is time for one. */
  feed(f: Readings, time: number): Pulse | null {
    this.drop.feed(f.drop, L.drop)
    this.stop.feed(f.ahead, L.stop)
    this.step.feed(f.step, L.step)
    this.ahead.feed(f.ahead, L.ahead)
    this.left.feed(f.left, L.side)
    this.right.feed(f.right, L.side)
    this.dropTrend.feed(f.drop, time)
    this.stepTrend.feed(f.step, time)
    this.aheadTrend.feed(f.ahead, time)
    this.leftTrend.feed(f.left, time)
    this.rightTrend.feed(f.right, time)

    // The most important hazard that needs an alert now. A quiet hazard must
    // not hide one behind it: a far drop that is not critical must not hide a
    // STOP.
    let chosen: Cue | null = null
    let quietText: string | null = null
    for (const c of this.cues()) {
      const speed = this.trend(c.pulse.kind).closing
      c.pulse.closing = speed
      if (speed != null && speed > 0.05) c.pulse.ttc = c.pulse.distance / speed
      const why = this.quiet(c.pulse, f.moved ?? null, time)
      if (why) {
        quietText ??= `${c.pulse.text} (quiet: ${why})`
        continue
      }
      chosen = c
      break
    }
    if (!chosen) {
      if (quietText) {
        // A hazard is there, but an alert is not useful now. lastKind stays,
        // so a hazard at the edge of a rule gets no burst of "first" pulses.
        this.text = quietText
        this.filtered = true
      } else {
        this.lastKind = null
        this.text = ''
        this.filtered = false
      }
      return null
    }
    this.text = chosen.pulse.text
    this.filtered = false
    const since = time - this.lastAt
    // A new kind of hazard gets its pulse immediately.
    const due = chosen.pulse.kind !== this.lastKind || since >= chosen.interval - 0.02
    if (!due || since < L.minGap) return null
    this.lastKind = chosen.pulse.kind
    this.lastAt = time
    return chosen.pulse
  }

  private trend(kind: PulseKind): Trend {
    switch (kind) {
      case 'drop':
        return this.dropTrend
      case 'step':
        return this.stepTrend
      case 'side': {
        // The side that comes nearer faster.
        const l = this.left.active ? (this.leftTrend.closing ?? -Infinity) : -Infinity
        const r = this.right.active ? (this.rightTrend.closing ?? -Infinity) : -Infinity
        return l >= r ? this.leftTrend : this.rightTrend
      }
      default:
        return this.aheadTrend
    }
  }

  /** Why this pulse must stay quiet, or null if the wearer needs it. */
  private quiet(pulse: Pulse, moved: number | null, time: number): string | null {
    if (this.mode === 'always') return null
    // No position: assume that the wearer walks.
    if (moved != null && moved < L.walked) return 'you do not walk'
    // A hazard of level 2 with no known speed gets its pulse.
    const urgent = pulse.level === 2
    if (!this.trend(pulse.kind).approaching(time, urgent)) return 'it does not come nearer'
    if (this.mode === 'critical' && !urgent && (pulse.ttc ?? Infinity) > L.critical) return 'not critical'
    return null
  }

  /** All active hazards, the most important first: level 2 before level 1,
   *  then the nearer one. A wall at the side comes last. */
  private cues(): Cue[] {
    const out: Cue[] = []
    if (this.drop.active && this.drop.value != null) out.push(make('drop', this.drop.value))
    if (this.stop.active && this.stop.value != null) out.push(make('stop', this.stop.value))
    else if (this.ahead.active && this.ahead.value != null) out.push(make('ahead', this.ahead.value))
    if (this.step.active && this.step.value != null) out.push(make('step', this.step.value))
    out.sort((a, b) => b.pulse.level - a.pulse.level || a.pulse.distance - b.pulse.distance)
    const l = this.left.active ? this.left.value : null
    const r = this.right.active ? this.right.value : null
    if (l != null || r != null) {
      const pan = l != null && r != null ? 0 : l != null ? -1 : 1
      out.push(make('side', Math.min(l ?? Infinity, r ?? Infinity), pan))
    }
    return out
  }
}

/** The pulse for one kind of hazard, and the time to the next pulse. */
export function make(kind: PulseKind, d: number, pan = 0): Cue {
  // 0 at the limit, 1 at `near` or nearer.
  const nearness = (near: number, limit: number) => 1 - Math.min(1, Math.max(0, (d - near) / (limit - near)))
  const metres = (name: string) => `${name} ${d.toFixed(1)} m`
  const pulse = (level: 0 | 1 | 2, n: number, taps: number, tones: Tone[], text: string): Pulse => ({
    kind, distance: d, level, pan, strength: 0.5 + 0.5 * n, taps, tones, text, closing: null, ttc: null,
  })
  switch (kind) {
    case 'drop': {
      // Two vibrations and a tone that goes down.
      const n = nearness(1.0, L.drop)
      const p = pulse(d <= L.dropNear ? 2 : 1, n, 2, [{ hz: 660, seconds: 0.07 }, { hz: 440, seconds: 0.09 }], metres('DROP'))
      return { pulse: p, interval: 0.9 - 0.65 * n }
    }
    case 'stop':
      // Fast and strong: almost one long vibration.
      return { pulse: pulse(2, 1, 1, [{ hz: 1320, seconds: 0.08 }], metres('STOP')), interval: 0.2 }
    case 'step': {
      // A tone that goes up.
      const n = nearness(0.8, L.step)
      const p = pulse(1, n, 1, [{ hz: 440, seconds: 0.07 }, { hz: 660, seconds: 0.09 }], metres('STEP UP'))
      return { pulse: p, interval: 1.0 - 0.6 * n }
    }
    case 'ahead': {
      const n = nearness(L.stop, L.ahead)
      return { pulse: pulse(1, n, 1, [{ hz: 880, seconds: 0.07 }], metres('AHEAD')), interval: 0.9 - 0.6 * n }
    }
    case 'side': {
      // A wall or a shelf at the side is usual, so this is a soft tick in one
      // ear, with no vibration.
      const name = pan < 0 ? 'LEFT' : pan > 0 ? 'RIGHT' : 'SIDES'
      const p = pulse(1, 0, 0, [{ hz: 660, seconds: 0.04 }], metres(name))
      p.strength = 0.3
      return { pulse: p, interval: 1.2 }
    }
  }
}

/** Sample pulses for the Test button, one for each cue. */
export const SAMPLE_PULSES: Pulse[] = [
  make('ahead', 2.0).pulse,
  make('stop', 0.8).pulse,
  make('drop', 1.2).pulse,
  make('step', 1.6).pulse,
  make('side', 1.0, -1).pulse,
]

/** Measures if the wearer walks, from the place of the sensor. Gives the
 *  distance over the ground from the place of 2 seconds ago to the place now.
 *  A person who sits, leans or turns stays below 0.4 m. */
export class MotionTracker {
  static readonly seconds = 2.0
  private samples: { t: number; x: number; z: number }[] = []

  reset(): void {
    this.samples = []
  }

  feed(x: number, z: number, time: number): number {
    this.samples.push({ t: time, x, z })
    this.samples = this.samples.filter((s) => time - s.t <= MotionTracker.seconds)
    const first = this.samples[0]
    return Math.hypot(x - first.x, z - first.z)
  }
}
