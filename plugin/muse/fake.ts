// A made-up Muse headband: sends the same OSC messages as MuseLog, for tests
// without a headband. The signal changes between a "relaxed" mix (strong
// 10 Hz) and a "busy" mix (strong 20 Hz and 38 Hz).
//
//   npm run muse:fake                              to 127.0.0.1:5000
//   npm run muse:fake -- --contact 4,4,2,1         bad contact
//   npm run muse:fake -- --rate 64 --period 5
//
// Keys while it runs: c = 2 jaw clenches, b = 2 blinks, n = nod, s = shake of
// the head, q = stop.

import dgram from 'node:dgram'
import { encodeOsc } from './osc.ts'

// What the made-up wearer can do. The first four are the deliberate signals.
// The others must give no gesture.
export type FakeAct =
  | 'clench2'
  | 'blink2'
  | 'nod'
  | 'shake'
  | 'clench' // one clench
  | 'clench3' // three clenches
  | 'clenchLong' // one clench of 1.2 seconds
  | 'talk' // many short muscle bursts for 4 seconds
  | 'blink' // one blink
  | 'look' // the eyes go to a side
  | 'lookDown' // the head goes down and stays down
  | 'walk' // 6 seconds of steps

// Seeded noise, so that a test gives the same result each time.
function noise(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5
  }
}

// The signal of the made-up headband at a time `t` in seconds. No timers
// here, so the unit tests use it on a simulated clock.
export class FakeSignal {
  private acts: { kind: FakeAct; at: number }[] = []
  private rnd = noise(7)

  add(kind: FakeAct, at: number): void {
    this.acts.push({ kind, at })
  }

  // Muscle bursts: [start, length] in seconds after the start of the act.
  private static muscle: Partial<Record<FakeAct, number[][]>> = {
    clench: [[0, 0.3]],
    clench2: [[0, 0.3], [0.65, 0.3]],
    clench3: [[0, 0.3], [0.65, 0.3], [1.3, 0.3]],
    clenchLong: [[0, 1.2]],
    talk: Array.from({ length: 9 }, (_, i) => [i * 0.45, 0.2]),
    // A turn of the head also uses muscles near the ears.
    shake: [[0.1, 0.35], [0.8, 0.25]],
  }
  // Blinks: the start of each one, in seconds after the start of the act.
  private static eyelid: Partial<Record<FakeAct, number[]>> = {
    blink: [0],
    blink2: [0, 0.28],
  }

  // TP9, AF7, AF8, TP10 in microvolts.
  eeg(t: number, busy: boolean): number[] {
    let muscle = false
    let lid = 0 // 1 at the top of a blink
    let look = 0
    let sway = 0
    for (const a of this.acts) {
      const dt = t - a.at
      if (dt < 0 || dt > 6) continue
      for (const [from, len] of FakeSignal.muscle[a.kind] ?? []) if (dt >= from && dt < from + len) muscle = true
      for (const from of FakeSignal.eyelid[a.kind] ?? []) {
        // As on a real head: a pulse of 0.1 second, then a smaller swing back.
        const x = dt - from
        if (x >= 0 && x < 0.1) lid = Math.sin((Math.PI * x) / 0.1)
        else if (x >= 0.1 && x < 0.25) lid = -0.6 * Math.sin((Math.PI * (x - 0.1)) / 0.15)
      }
      // A turn of the head moves the slow part of the signal at the ears.
      if (a.kind === 'shake' && dt < 1.2) sway = 180 * Math.sin(2 * Math.PI * dt) * Math.sin((Math.PI * dt) / 1.2)
      if (a.kind === 'look' && dt < 0.4) look = 100 * Math.sin((Math.PI * dt) / 0.4)
    }
    return [0, 1, 2, 3].map((c) => {
      const ear = c === 0 || c === 3
      const phase = c * 0.7
      const alpha = (busy ? 6 : 20) * Math.sin(2 * Math.PI * 10 * t + phase)
      const theta = 6 * Math.sin(2 * Math.PI * 6 * t + phase * 2)
      const beta = (busy ? 12 : 4) * Math.sin(2 * Math.PI * 20 * t + phase * 3)
      const gamma = (busy ? 5 : 1.5) * Math.sin(2 * Math.PI * 38 * t + phase * 5)
      // Values like the recording of a real head (see gestures.ts): a clench
      // is about 6 times the usual level from 25 to 50 Hz, mains noise at
      // 60 Hz is large at one ear, and a blink shows at the ears, negative,
      // because the reference electrode is on the forehead.
      const emg = muscle ? this.rnd() * (ear ? 220 : 80) : 0
      const mains = [13, 2, 2, 5][c] * Math.sin(2 * Math.PI * 60 * t + phase)
      const eye = ear ? -120 * lid + sway : 30 * lid + (c === 1 ? look : -look)
      return 800 + alpha + theta + beta + gamma + mains + this.rnd() * 18 + emg + eye
    })
  }

  // Accelerometer in g: x goes up when the head tilts down, y to the right,
  // z is 1 with a level head.
  acc(t: number): number[] {
    let pitch = 0 // radians, head down
    let x = 0
    let y = 0
    let z = 0
    for (const a of this.acts) {
      const dt = t - a.at
      if (dt < 0) continue
      if (a.kind === 'nod' && dt < 0.7) pitch += 0.31 * Math.sin((Math.PI * dt) / 0.7) ** 2
      if (a.kind === 'lookDown' && dt < 4) pitch += 0.35 * Math.min(1, dt / 0.4) * Math.min(1, (4 - dt) / 0.4)
      if (a.kind === 'shake' && dt < 1.2) y += 0.2 * Math.sin(2 * Math.PI * 2.5 * dt)
      if (a.kind === 'walk' && dt < 6) {
        z += 0.25 * Math.sin(2 * Math.PI * 2 * dt)
        x += 0.04 * Math.sin(2 * Math.PI * 2 * dt + 1)
        y += 0.04 * Math.sin(2 * Math.PI * dt)
      }
    }
    return [Math.sin(pitch) + x, y, Math.cos(pitch) + z].map((v) => v + this.rnd() * 0.01)
  }
}

export interface FakeOptions {
  host?: string
  port?: number
  rate?: number // 256, or 64 for "Full-rate raw EEG" off
  period?: number // seconds in each state
  contact?: number[] // TP9, AF7, AF8, TP10: 1 good, 2 medium, 4 bad
}

export interface Fake {
  contact: number[] // change this while the fake runs
  act(kind: FakeAct): void // the made-up wearer does this now
  close(): void
}

export function startFake(opts: FakeOptions = {}): Fake {
  const host = opts.host ?? '127.0.0.1'
  const port = opts.port ?? 5000
  const rate = opts.rate ?? 256
  const period = opts.period ?? 10
  const udp = dgram.createSocket('udp4')
  const send = (address: string, args: number[], tag: 'f' | 'i' = 'f') => udp.send(encodeOsc(address, args, tag), port, host)
  const signal = new FakeSignal()
  const start = performance.now()
  const clock = () => (performance.now() - start) / 1000
  const fake: Fake = {
    contact: opts.contact ?? [1, 1, 1, 1],
    act: (kind) => signal.add(kind, clock() + 0.05),
    close: () => {
      clearInterval(eeg)
      clearInterval(motion)
      clearInterval(slow)
      udp.close()
    },
  }

  let sent = 0
  // A timer cannot fire 256 times a second: send the samples that are due.
  const eeg = setInterval(() => {
    const due = Math.floor(clock() * rate)
    for (; sent < due; sent++) {
      const t = sent / rate
      send('/muse/eeg', signal.eeg(t, Math.floor(t / period) % 2 === 1))
    }
  }, 10)
  const motion = setInterval(() => send('/muse/acc', signal.acc(clock())), 20)
  const slow = setInterval(() => send('/muse/elements/horseshoe', fake.contact, 'i'), 500)
  send('/muse/elements/horseshoe', fake.contact, 'i')
  return fake
}

if (import.meta.main) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name)
    return i > 0 ? process.argv[i + 1] : undefined
  }
  const [host, port] = (arg('--to') ?? '127.0.0.1:5000').split(':')
  const opts: FakeOptions = {
    host,
    port: Number(port ?? 5000),
    rate: Number(arg('--rate') ?? 256),
    period: Number(arg('--period') ?? 10),
    contact: arg('--contact')?.split(',').map(Number),
  }
  const fake = startFake(opts)
  console.log(`Fake Muse: ${opts.rate} samples/s to ${opts.host}:${opts.port}, contact ${(opts.contact ?? [1, 1, 1, 1]).join(' ')}.`)
  const keys: Record<string, FakeAct> = { c: 'clench2', b: 'blink2', n: 'nod', s: 'shake' }
  if (process.stdin.isTTY) {
    console.log('Keys: c = 2 jaw clenches, b = 2 blinks, n = nod, s = shake, q = stop.')
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.on('data', (d) => {
      const key = d.toString()
      if (key === 'q' || key === '\u0003') process.exit(0)
      if (keys[key]) {
        fake.act(keys[key])
        console.log(keys[key])
      }
    })
  } else {
    // No keyboard: a line on standard input is a key.
    process.stdin.on('data', (d) => {
      for (const key of d.toString()) if (keys[key]) fake.act(keys[key])
    })
    // The script that gave the keys is done: stop, so that no stream stays.
    process.stdin.on('end', () => process.exit(0))
  }
}
