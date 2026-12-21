// Turns the Muse headband stream into one small state message for the feed.
// No network calls here, so this file runs in Node for tests.
//
// What it gives:
//   - contact: the headband's own contact value for each electrode.
//   - index: a band-power ratio of the EEG, (beta + gamma) / (alpha + theta).
//     This is the same ratio that MuseLog calls its arousal estimate.
//   - level: the index against the range of this session, 0 to 1.
//
// What it does not give: emotion, stress, focus or thought. Muscle activity
// of the jaw, forehead and neck also raises the index.
//
// Rule from MuseLog: if the electrodes cannot support a number, the state is
// `no_claim` with the reason, and there is no number.

import type { MuseMsg } from '../src/types.ts'
import { Gestures } from './gestures.ts'

export const SITES = ['TP9', 'AF7', 'AF8', 'TP10']

export const RULES = {
  windowSeconds: 2, // length of signal for one index value
  hopSeconds: 0.5, // time between index values
  minOkay: 3, // electrodes with contact 1 or 2 that a claim needs
  minGood: 2, // electrodes with contact 1 that a claim needs
  flatUv: 0.5, // an electrode with less variation than this has no signal
  railUv: 400, // an electrode with a larger swing than this is not EEG
  settleWindows: 60, // usable index values before a level is given (30 s)
  historyWindows: 600, // the session range uses the last 5 minutes
  staleMs: 2000, // no EEG for this long: the stream stopped
  contactStaleMs: 5000,
}
export type Rules = typeof RULES

const BANDS = { theta: [4, 8], alpha: [8, 13], beta: [13, 30], gamma: [30, 45] } as const

export interface BandPowers {
  theta: number
  alpha: number
  beta: number
  gamma: number | null // null when the sample rate is too low for this band
}

// Power in each band for one electrode. `x` holds 2 seconds of signal, so one
// frequency step is 0.5 Hz. Hann window, mean removed.
export function bandPowers(x: ArrayLike<number>, fs: number): BandPowers {
  const n = x.length
  let mean = 0
  for (let i = 0; i < n; i++) mean += x[i]
  mean /= n
  const w = new Float64Array(n)
  for (let i = 0; i < n; i++) w[i] = (x[i] - mean) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)))
  const df = fs / n
  const top = fs >= 200 ? BANDS.gamma[1] : BANDS.beta[1]
  const sum = { theta: 0, alpha: 0, beta: 0, gamma: 0 }
  for (let k = Math.ceil(BANDS.theta[0] / df); k * df <= top && k < n / 2; k++) {
    let re = 0
    let im = 0
    const step = (2 * Math.PI * k) / n
    for (let i = 0; i < n; i++) {
      re += w[i] * Math.cos(step * i)
      im -= w[i] * Math.sin(step * i)
    }
    const f = k * df
    const band = f < BANDS.theta[1] ? 'theta' : f < BANDS.alpha[1] ? 'alpha' : f < BANDS.beta[1] ? 'beta' : 'gamma'
    sum[band] += re * re + im * im
  }
  return { ...sum, gamma: fs >= 200 ? sum.gamma : null }
}

const median = (v: number[]): number => {
  const s = [...v].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const quantile = (sorted: number[], q: number): number => {
  const i = (sorted.length - 1) * q
  const lo = Math.floor(i)
  return sorted[lo] + (sorted[Math.ceil(i)] - sorted[lo]) * (i - lo)
}

// The reason for no claim, or null when the contact supports a claim. Same
// rule and same words as MuseLog (`lib/core/signal_quality.dart`).
export function contactProblem(hsi: number[], rules: Rules = RULES): string | null {
  const okay = hsi.filter((v) => v <= 2).length
  const good = hsi.filter((v) => v === 1).length
  if (okay >= rules.minOkay && good >= rules.minGood) return null
  const bad = SITES.filter((_, i) => hsi[i] > 2)
  if (bad.length === SITES.length) return 'headband not on scalp'
  if (bad.length) return `poor contact: ${bad.join(', ')}`
  return `contact too weak (${good}/4 good)`
}

export class MuseBrain {
  gestures = new Gestures() // deliberate signals: clench, blink, nod, shake
  windows = 0 // index values tried
  usable = 0 // index values that passed all gates
  private rules: Rules
  private fs = 0 // 256 or 64, from the measured rate; 0 = not known yet
  private buf: Float64Array[] = []
  private head = 0
  private filled = 0
  private sinceHop = 0
  private rateStart: number | null = null
  private rateCount = 0
  private measured: number | null = null
  private eegAt: number | null = null
  private hsi: number[] | null = null
  private hsiAt = 0
  private okSince = 0 // when the contact last became good enough
  private index: number | null = null
  private indexAt = 0
  private level: number | null = null
  private history: number[] = [] // natural log of the usable index values
  private accel: number[] | null = null

  constructor(rules: Partial<Rules> = {}) {
    this.rules = { ...RULES, ...rules }
  }

  // `now` is a steady clock in milliseconds, for all calls.

  // Contact for TP9, AF7, AF8, TP10: 1 good, 2 medium, 4 bad.
  horseshoe(values: number[], now: number): void {
    if (values.length < 4) return
    const next = values.slice(0, 4).map((v) => (v === 1 || v === 2 ? v : 4))
    const was = this.hsi != null && now - this.hsiAt <= this.rules.contactStaleMs && !contactProblem(this.hsi, this.rules)
    if (!was && !contactProblem(next, this.rules)) this.okSince = now
    this.hsi = next
    this.hsiAt = now
  }

  // Accelerometer, in g.
  acc(values: number[], now: number): void {
    if (values.length >= 3 && values.slice(0, 3).every(Number.isFinite)) this.accel = values.slice(0, 3)
    this.gestures.acc(values, now)
  }

  // One raw EEG sample for TP9, AF7, AF8, TP10, in microvolts.
  eeg(values: number[], now: number): void {
    if (values.length < 4) return
    // After a gap, old and new signal must not go into one window.
    if (this.eegAt != null && now - this.eegAt > 1000) {
      this.filled = 0
      this.rateStart = null
      this.rateCount = 0
    }
    this.eegAt = now

    // MuseLog sends 256 samples a second with "Full-rate raw EEG" on, and
    // each 4th sample (64 a second) with it off. Find which from the count.
    if (this.rateStart == null) this.rateStart = now
    this.rateCount++
    const elapsed = now - this.rateStart
    if (elapsed >= 2000) {
      this.measured = (this.rateCount * 1000) / elapsed
      this.rateStart = now
      this.rateCount = 0
      const fs = this.measured > 128 ? 256 : 64
      if (fs !== this.fs) this.setRate(fs)
    }
    if (!this.fs) return
    this.gestures.eeg(values, this.fs, this.contactNow(now))

    const n = this.buf[0].length
    for (let c = 0; c < 4; c++) this.buf[c][this.head] = Number.isFinite(values[c]) ? values[c] : NaN
    this.head = (this.head + 1) % n
    this.filled = Math.min(n, this.filled + 1)
    if (++this.sinceHop >= this.fs * this.rules.hopSeconds && this.filled === n) {
      this.sinceHop = 0
      this.window(now)
    }
  }

  private setRate(fs: number): void {
    this.fs = fs
    this.buf = SITES.map(() => new Float64Array(fs * this.rules.windowSeconds))
    this.head = 0
    this.filled = 0
    this.sinceHop = 0
    // The index has no gamma band at 64 samples a second, so values from the
    // two rates do not compare.
    this.history = []
    this.index = null
    this.level = null
  }

  private contactNow(now: number): number[] | null {
    return this.hsi && now - this.hsiAt <= this.rules.contactStaleMs ? this.hsi : null
  }

  private window(now: number): void {
    this.windows++
    const hsi = this.contactNow(now)
    if (!hsi || contactProblem(hsi, this.rules)) return
    const n = this.buf[0].length
    const ratios: number[] = []
    for (let c = 0; c < 4; c++) {
      if (hsi[c] > 2) continue
      const x = new Float64Array(n)
      let min = Infinity
      let max = -Infinity
      let sum = 0
      let sumSq = 0
      for (let i = 0; i < n; i++) {
        const v = this.buf[c][(this.head + i) % n]
        x[i] = v
        min = Math.min(min, v)
        max = Math.max(max, v)
        sum += v
        sumSq += v * v
      }
      const sd = Math.sqrt(Math.max(0, sumSq / n - (sum / n) ** 2))
      if (!Number.isFinite(sum) || sd < this.rules.flatUv || max - min > this.rules.railUv) continue
      const p = bandPowers(x, this.fs)
      const ratio = (p.beta + (p.gamma ?? 0)) / (p.alpha + p.theta)
      if (Number.isFinite(ratio) && ratio > 0) ratios.push(ratio)
    }
    // The median, because one noisy electrode would take over a mean.
    if (ratios.length < 2) return
    const index = median(ratios)
    this.index = index
    this.indexAt = now
    this.usable++
    this.history.push(Math.log(index))
    if (this.history.length > this.rules.historyWindows) this.history.shift()
    if (this.history.length < this.rules.settleWindows) return
    const sorted = [...this.history].sort((a, b) => a - b)
    const lo = quantile(sorted, 0.1)
    const hi = quantile(sorted, 0.9)
    const raw = hi - lo < 0.05 ? 0.5 : Math.min(1, Math.max(0, (Math.log(index) - lo) / (hi - lo)))
    this.level = this.level == null ? raw : this.level + 0.3 * (raw - this.level)
  }

  // The message for the feed. `wall` is the time of day in milliseconds.
  message(now: number, wall: number): MuseMsg {
    const live = this.eegAt != null && now - this.eegAt <= this.rules.staleMs
    const hsi = live ? this.contactNow(now) : null
    const m: MuseMsg = {
      type: 'muse',
      t: wall,
      src: 'muselog-osc',
      state: 'no_claim',
      reason: null,
      contact: hsi,
      index: null,
      level: null,
      ready: 0,
      rate: live && this.measured != null ? Math.round(this.measured) : null,
      acc: live ? this.accel : null,
    }
    if (!live) return { ...m, reason: this.eegAt == null ? 'waiting for MuseLog' : 'no data from MuseLog' }
    if (!hsi) return { ...m, reason: 'no contact data yet' }
    const problem = contactProblem(hsi, this.rules)
    if (problem) return { ...m, reason: problem }
    if (this.index == null || now - this.indexAt > 3000) {
      // The first window is not full yet, or the contact has just come back.
      const young = !this.fs || this.filled < this.buf[0].length || now - this.okSince < 3000
      return young ? { ...m, state: 'settling' } : { ...m, reason: 'signal too noisy' }
    }
    const ready = Math.min(1, this.history.length / this.rules.settleWindows)
    if (this.level == null) return { ...m, state: 'settling', index: this.index, ready }
    return { ...m, state: 'ok', index: this.index, level: this.level, ready: 1 }
  }
}
