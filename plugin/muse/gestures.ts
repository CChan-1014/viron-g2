// Finds deliberate signals of the wearer in the Muse headband stream. No
// network calls here, so this file runs in Node for tests.
//
//   clench2  two short jaw clenches            muscle signal at the ear electrodes
//   blink2   two blinks, one after the other   eye signal, also at the ear electrodes
//   nod      the head goes down and back up    accelerometer
//   shake    the head turns left-right-left    accelerometer
//
// These are muscle and movement signals. They are not thought.
//
// Rule from the Viron specification: the default is no operation. A signal
// counts only if it has the full pattern, with quiet before it and after it.
// Speech and walking must give nothing. An electrode with bad contact
// switches its detector off.
//
// The limits for the jaw clench and the blink come from one recording of one
// wearer (npm run muse:record, 2026-12-09). What that recording showed:
//  - A jaw clench is 6 to 9 times the usual level in the band from 25 to
//    50 Hz. Mains noise at 60 Hz is as large as a clench, so it must be
//    filtered out first.
//  - A turn of the head gives the same muscle signal. It also moves the slow
//    part of the signal by more than 85 microvolts, and a clench does not.
//  - A blink is a pulse of -85 to -140 microvolts for about 0.1 second at
//    TP9 and TP10 together. The reference electrode of the Muse is on the
//    forehead, so the eye signal shows at the ears and not at AF7 and AF8.
// The limits for the nod and the shake come from typical values. They are
// not tested on a real head: MuseLog sent no accelerometer data.

export type GestureKind = 'clench2' | 'blink2' | 'nod' | 'shake'

export const LIMITS = {
  // Jaw clench: muscle signal from 25 to 50 Hz at TP9 and TP10.
  clenchHz: [25, 50],
  clenchRatio: 3, // times the usual level: a clench starts
  clenchOffRatio: 1.8, // and stops
  clenchUv: 6, // and at least this many microvolts
  clenchMs: [120, 600], // length of one clench
  clenchGapMs: [200, 1000], // from the end of clench 1 to the start of clench 2
  clenchMinHz: 200, // samples a second that the filters need
  // The head moves: the slow part of the signal at an ear moves this much.
  moveUv: 70,
  moveMs: 400, // a clench this near to a movement does not count
  // Blink: a short negative pulse at TP9 and TP10 together.
  blinkUv: 70,
  blinkOffUv: 25,
  blinkMs: [40, 250],
  blinkGapMs: [60, 450],
  blinkQuietMs: 600, // no other blink in this time before and after
  // For the pair of clenches: nothing in this time before, and after.
  quietBeforeMs: 1000,
  quietAfterMs: 600,
  // Nod: the head tilts down by this angle, and comes back.
  nodDeg: 10,
  nodBackDeg: 4,
  nodMs: [250, 1200],
  nodSideDeg: 8, // more tilt to a side than this: not a nod
  nodUpDeg: 6, // the head went up by this just before or after: not a nod
  // Shake: fast swings to the sides, with no tilt.
  shakeG: 0.06,
  shakeSwings: 4,
  shakeSwingMs: [80, 450],
  shakeTiltDeg: 6,
}

interface Burst {
  start: number
  end: number
  ok: boolean // the length is in the limits, and nothing spoiled it
}

// Finds a pair: 2 bursts of the correct length, with the correct gap, and
// with quiet before and after. Three bursts, or one long burst, give nothing.
class Pair {
  private bursts: Burst[] = []
  private open: number | null = null
  private judged = true
  private spoiledAt = -Infinity
  private length: number[]
  private gap: number[]
  private before: number
  private after: number

  constructor(length: number[], gap: number[], before: number, after: number) {
    this.length = length
    this.gap = gap
    this.before = before
    this.after = after
  }

  get lastEnd(): number {
    return this.open != null ? Infinity : (this.bursts.at(-1)?.end ?? -Infinity)
  }

  // Something at time `t` shows that a burst near it is not a signal of the
  // wearer (the head moved).
  spoil(t: number): void {
    this.spoiledAt = t
  }

  // `on`: the signal is above its limit now. `t` in milliseconds. Returns
  // true one time, when a pair is complete.
  feed(on: boolean, t: number): boolean {
    if (on && this.open == null) this.open = t
    if (!on && this.open != null) {
      const ms = t - this.open
      this.bursts.push({ start: this.open, end: t, ok: ms >= this.length[0] && ms <= this.length[1] })
      if (this.bursts.length > 3) this.bursts.shift()
      this.open = null
      this.judged = false
    }
    if (this.open != null || this.judged) return false
    const [b0, b1, b2] = [this.bursts.at(-3), this.bursts.at(-2), this.bursts.at(-1)!]
    if (t - b2.end < this.after) return false
    this.judged = true
    if (!b1 || !b1.ok || !b2.ok) return false
    if (this.spoiledAt >= b1.start - LIMITS.moveMs) return false
    const gap = b2.start - b1.end
    if (gap < this.gap[0] || gap > this.gap[1]) return false
    return !b0 || b1.start - b0.end >= this.before
  }

  reset(): void {
    this.bursts = []
    this.open = null
    this.judged = true
  }
}

// One filter of the second order (the "cookbook" forms of R. Bristow-Johnson).
class Biquad {
  private b: number[]
  private a: number[]
  private x1 = 0
  private x2 = 0
  private y1 = 0
  private y2 = 0

  constructor(kind: 'notch' | 'high' | 'low', hz: number, q: number, fs: number) {
    const w = (2 * Math.PI * hz) / fs
    const alpha = Math.sin(w) / (2 * q)
    const c = Math.cos(w)
    const b = kind === 'notch' ? [1, -2 * c, 1] : kind === 'high' ? [(1 + c) / 2, -(1 + c), (1 + c) / 2] : [(1 - c) / 2, 1 - c, (1 - c) / 2]
    this.b = b.map((v) => v / (1 + alpha))
    this.a = [(-2 * c) / (1 + alpha), (1 - alpha) / (1 + alpha)]
  }

  step(x: number): number {
    const y = this.b[0] * x + this.b[1] * this.x1 + this.b[2] * this.x2 - this.a[0] * this.y1 - this.a[1] * this.y2
    this.x2 = this.x1
    this.x1 = x
    this.y2 = this.y1
    this.y1 = y
    return y
  }
}

// The muscle band of one ear electrode: mains noise out (60 Hz and 50 Hz),
// then 25 to 50 Hz.
function muscleBand(fs: number): Biquad[] {
  return [
    new Biquad('notch', 60, 6, fs),
    new Biquad('notch', 50, 12, fs),
    new Biquad('high', LIMITS.clenchHz[0], 0.7, fs),
    new Biquad('low', LIMITS.clenchHz[1], 0.7, fs),
  ]
}

const deg = (rad: number): number => (rad * 180) / Math.PI

export class Gestures {
  onGesture: (kind: GestureKind) => void = () => {}

  // EEG state. Time comes from the sample count, so that network delay does
  // not change a length. All of it is for the ear electrodes TP9 and TP10.
  private n = 0
  private fs = 0
  private filters: Biquad[][] = []
  private env = [0, 0] // level of the muscle band
  private base = [0, 0] // the usual level
  private clenchOn = false
  private clench = new Pair(LIMITS.clenchMs, LIMITS.clenchGapMs, LIMITS.quietBeforeMs, LIMITS.quietAfterMs)
  private low: number[] | null = null // signal without the fast part
  private slow = [0, 0] // the level of the last 2 seconds
  private drift = [0, 0] // signal without blinks
  private rest = [0, 0] // the level of the last 3 seconds
  private blinkOn = false
  private blink = new Pair(LIMITS.blinkMs, LIMITS.blinkGapMs, LIMITS.blinkQuietMs, LIMITS.blinkQuietMs)

  // Accelerometer state.
  private accAt: number | null = null
  private fast: number[] | null = null
  private still: number[] | null = null // gravity: the mean of the last seconds
  private mid: number[] | null = null
  private calm: number[] | null = null
  private track: { t: number; pitch: number; roll: number; calm: number }[] = []
  private nodStart: number | null = null
  private nodArmed = false // the head was level after the last tilt
  private nodWait: { end: number; start: number } | null = null
  private swings: { t: number; sign: number }[][] = [[], []]
  private peak: ({ t: number; v: number } | null)[] = [null, null]

  // One EEG sample for TP9, AF7, AF8, TP10 in microvolts. `fs`: samples a
  // second. `contact`: 1 good, 2 medium, 4 bad for each electrode, or null.
  eeg(v: number[], fs: number, contact: number[] | null): void {
    const t = (this.n++ * 1000) / fs
    if (!v.slice(0, 4).every(Number.isFinite)) return
    const ears = [v[0], v[3]]
    if (fs !== this.fs || !this.low) {
      // The first sample, or a new sample rate: start again.
      this.fs = fs
      this.filters = [muscleBand(fs), muscleBand(fs)]
      this.low = [...ears]
      this.slow = [...ears]
      this.drift = [...ears]
      this.rest = [...ears]
      this.env = [0, 0]
      this.base = [0, 0]
      this.n = 1
      this.clenchOn = false
      this.blinkOn = false
      this.clench.reset()
      this.blink.reset()
      return
    }
    const low = this.low
    const step = (ms: number) => 1 - Math.exp(-1000 / (ms * fs))
    const earsOk = contact != null && contact[0] <= 2 && contact[3] <= 2
    const warm = this.n >= 3 * fs // the filters and the usual levels are ready

    // The head moves: the slow part of the signal moves. A blink is too
    // short to do this.
    let moved = false
    let pulse = Infinity // the least negative of the two ears
    let above = 0
    let below = 0
    ears.forEach((x, i) => {
      this.drift[i] += step(100) * (x - this.drift[i])
      this.rest[i] += step(3000) * (x - this.rest[i])
      if (Math.abs(this.drift[i] - this.rest[i]) > LIMITS.moveUv) moved = true

      low[i] += step(30) * (x - low[i])
      this.slow[i] += step(2000) * (low[i] - this.slow[i])
      pulse = Math.min(pulse, -(low[i] - this.slow[i]))

      // Muscle gives a signal from 25 to 50 Hz that is much larger than EEG.
      let y = x
      for (const f of this.filters[i]) y = f.step(y)
      this.env[i] += step(50) * (Math.abs(y) - this.env[i])
      // The usual level follows slowly, and a clench cannot lift it much.
      const seen = this.n < 2 * fs ? this.env[i] : Math.min(this.env[i], 2 * this.base[i])
      if (!this.clenchOn) this.base[i] += step(this.n < 3 * fs ? 500 : 10_000) * (seen - this.base[i])
      if (this.env[i] > Math.max(LIMITS.clenchUv, LIMITS.clenchRatio * this.base[i])) above++
      if (this.env[i] < Math.max(LIMITS.clenchUv, LIMITS.clenchOffRatio * this.base[i])) below++
    })

    // Jaw clench.
    if (!earsOk || !warm || fs < LIMITS.clenchMinHz) {
      this.clenchOn = false
      this.clench.reset()
    } else {
      if (moved) this.clench.spoil(t)
      if (!this.clenchOn && above === 2) this.clenchOn = true
      else if (this.clenchOn && below >= 1) this.clenchOn = false
      if (this.clench.feed(this.clenchOn, t)) this.onGesture('clench2')
    }

    // Blink: the two ears go negative together for a short time. A clench
    // also moves this signal: no blink during a clench, and for 1 second
    // after it.
    const muscle = this.clenchOn || t - this.clench.lastEnd < 1000
    if (!earsOk || muscle || !warm) {
      this.blinkOn = false
      this.blink.reset()
    } else {
      if (!this.blinkOn && pulse > LIMITS.blinkUv) this.blinkOn = true
      else if (this.blinkOn && pulse < LIMITS.blinkOffUv) this.blinkOn = false
      if (this.blink.feed(this.blinkOn, t)) this.onGesture('blink2')
    }
  }

  // One accelerometer sample in g. `now` in milliseconds. Axes of the Muse:
  // x goes up when the head tilts down, y goes up when the head tilts to the
  // right, z is 1 with a level head.
  acc(a: number[], now: number): void {
    if (a.length < 3 || !a.slice(0, 3).every(Number.isFinite)) return
    const dt = this.accAt == null ? 0 : now - this.accAt
    this.accAt = now
    if (!this.fast || !this.still || !this.mid || !this.calm || dt <= 0 || dt > 500) {
      // The first sample, or a gap: start again.
      this.fast = a.slice(0, 3)
      this.still = a.slice(0, 3)
      this.mid = a.slice(0, 3)
      this.calm = a.slice(0, 3)
      this.track = []
      this.nodStart = null
      this.nodArmed = false
      this.nodWait = null
      this.swings = [[], []]
      this.peak = [null, null]
      return
    }
    const step = (ms: number) => 1 - Math.exp(-dt / ms)
    for (let i = 0; i < 3; i++) {
      this.fast[i] += step(150) * (a[i] - this.fast[i])
      this.mid[i] += step(250) * (a[i] - this.mid[i])
      this.calm[i] += step(500) * (a[i] - this.calm[i])
      this.still[i] += step(3000) * (a[i] - this.still[i])
    }
    // Tilt against the position of the last seconds, in degrees.
    const pitch = deg(Math.atan2(this.fast[0], this.fast[2]) - Math.atan2(this.still[0], this.still[2]))
    const roll = deg(Math.atan2(this.fast[1], this.fast[2]) - Math.atan2(this.still[1], this.still[2]))
    // The same tilt with the fast swings of a shake taken out.
    const calm = Math.max(
      Math.abs(deg(Math.atan2(this.calm[0], this.calm[2]) - Math.atan2(this.still[0], this.still[2]))),
      Math.abs(deg(Math.atan2(this.calm[1], this.calm[2]) - Math.atan2(this.still[1], this.still[2]))),
    )
    this.track.push({ t: now, pitch, roll, calm })
    while (this.track[0].t < now - 2500) this.track.shift()

    // Nod: down, and back up in a short time. After a tilt that stayed, the
    // head must be level again before a new nod can start.
    if (this.nodStart == null && pitch < LIMITS.nodBackDeg) this.nodArmed = true
    if (this.nodStart == null && this.nodArmed && !this.nodWait && pitch > LIMITS.nodDeg) {
      this.nodStart = now
      this.nodArmed = false
    }
    if (this.nodStart != null) {
      const ms = now - this.nodStart
      if (ms > LIMITS.nodMs[1]) this.nodStart = null // the head stays down: the wearer looks at something
      else if (pitch < LIMITS.nodBackDeg) {
        if (ms >= LIMITS.nodMs[0]) this.nodWait = { start: this.nodStart, end: now }
        this.nodStart = null
      }
    }
    // A swing looks like a nod for a moment. Wait, and look at the time
    // before and after: a nod does not go up past level, and has no side tilt.
    if (this.nodWait && now - this.nodWait.end >= 250) {
      const w = this.nodWait
      this.nodWait = null
      const near = this.track.filter((p) => p.t >= w.start - 400)
      const up = Math.min(...near.map((p) => p.pitch))
      const side = Math.max(...near.filter((p) => p.t <= w.end).map((p) => Math.abs(p.roll)))
      if (up > -LIMITS.nodUpDeg && side < LIMITS.nodSideDeg) {
        this.swings = [[], []]
        this.onGesture('nod')
      }
    }

    // Shake: a turn of the head gives a sideways push to the sensor, to one
    // side and then to the other, and gravity stays where it was. The sensor
    // is at the forehead or at an ear, so look at the two level axes.
    for (let axis = 0; axis < 2; axis++) {
      const v = a[axis] - this.mid[axis]
      const p = this.peak[axis]
      if (Math.abs(v) > LIMITS.shakeG) {
        if (!p || Math.sign(v) !== Math.sign(p.v)) {
          this.peak[axis] = { t: now, v }
          const list = this.swings[axis]
          const last = list.at(-1)
          const gap = last ? now - last.t : 0
          if (last && (gap < LIMITS.shakeSwingMs[0] || gap > LIMITS.shakeSwingMs[1])) list.length = 0
          list.push({ t: now, sign: Math.sign(v) })
          if (list.length >= LIMITS.shakeSwings) {
            const from = list[0].t
            const tilt = Math.max(...this.track.filter((q) => q.t >= from).map((q) => q.calm))
            this.swings = [[], []]
            this.peak = [null, null]
            if (tilt < LIMITS.shakeTiltDeg && this.nodStart == null && !this.nodWait) this.onGesture('shake')
            break
          }
        }
      }
    }
  }
}
