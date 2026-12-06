// A scripted walk for tests and demos, when no phone sensor is connected.
// Returns the sensor readings at time `t` seconds, or null while the mock
// sensor is silent (to show what the glasses do when the sensor stops).

import type { SenseFrame } from './types.ts'

export type Readings = Pick<SenseFrame, 'ahead' | 'left' | 'right' | 'drop' | 'step' | 'people'>

export const SCENARIO_SECONDS = 44

const clear = (): Readings => ({ ahead: null, left: null, right: null, drop: null, step: null, people: [] })
// Distance that goes from `from` to `to` between t0 and t1.
const ramp = (t: number, t0: number, t1: number, from: number, to: number) =>
  Math.round((from + ((to - from) * (t - t0)) / (t1 - t0)) * 100) / 100

export function scenario(time: number): Readings | null {
  const t = time % SCENARIO_SECONDS
  const r = clear()
  if (t < 4) return r // clear pavement
  if (t < 10) return { ...r, right: ramp(t, 4, 10, 4.5, 0.6) } // parked scooter on the right
  if (t < 16.5) {
    const d = t < 15 ? ramp(t, 10, 15, 5, 0.7) : 0.7 // person walks up and stands in the way
    return { ...r, ahead: d, left: 1.2, people: [{ d, side: 'C' }] }
  }
  if (t < 18) return { ...r, people: [{ d: 1.5, side: 'L' }] } // person moved away
  if (t < 20) return r
  if (t < 26) return { ...r, drop: ramp(t, 20, 26, 4, 0.5) } // kerb down
  if (t < 30) return r
  if (t < 36) return { ...r, step: ramp(t, 30, 36, 3.5, 0.5) } // kerb up
  if (t < 40) return r
  return null // sensor stops
}
