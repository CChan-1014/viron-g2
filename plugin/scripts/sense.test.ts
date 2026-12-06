// Unit test for the depth analyzer and the alert logic of the headset sensor
// (src/sense). Makes depth samples of simple scenes by ray casting, with the
// projection model that WebXR uses, the same way as ios/Tests/main.swift.
// Run: npm test

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HazardAlert, MotionTracker, type Pulse } from '../src/sense/alerts.ts'
import { DepthAnalyzer, lookOf, placeOf, unproject, type Zones } from '../src/sense/depth.ts'

// --- Scene ------------------------------------------------------------------

interface Box {
  min: [number, number, number]
  max: [number, number, number]
}

/** The wearer walks along -Z. The ground is at height 0 up to `kerbZ`, and at
 *  `kerbHeight` beyond it (negative: kerb down, positive: kerb up). */
interface Scene {
  boxes?: Box[]
  kerbZ?: number
  kerbHeight?: number
}

function solid(s: Scene, x: number, y: number, z: number): boolean {
  const ground = z < (s.kerbZ ?? -1000) ? (s.kerbHeight ?? 0) : 0
  if (y < ground) return true
  for (const b of s.boxes ?? []) {
    if (x >= b.min[0] && x <= b.max[0] && y >= b.min[1] && y <= b.max[1] && z >= b.min[2] && z <= b.max[2]) return true
  }
  return false
}

// --- Sensor -------------------------------------------------------------------

const W = 128
const H = 96
// A perspective projection, column-major, about 80 x 64 degrees.
const P = new Float32Array(16)
P[0] = 1.2
P[5] = 1.6
P[8] = 0.05 // a small asymmetry, as one eye of a headset has
P[9] = -0.02
P[10] = -1
P[11] = -1
P[14] = -0.2

/** Pose of a sensor at `pos`, looking along -Z, pitched down by `pitch`. */
function pose(pos: [number, number, number], pitch: number): Float32Array {
  const c = Math.cos(pitch)
  const s = Math.sin(pitch)
  return new Float32Array([1, 0, 0, 0, 0, c, -s, 0, 0, s, c, 0, pos[0], pos[1], pos[2], 1])
}

/** Depth samples of the scene, changed into world points with `unproject`. */
function sample(scene: Scene, M: Float32Array): { points: Float32Array; count: number; maxError: number } {
  const points = new Float32Array(W * H * 3)
  let count = 0
  let maxError = 0
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const u = (i + 0.5) / W
      const v = (j + 0.5) / H
      // View-space ray with z = -1, so the distance along it is the depth.
      const xv = (2 * u - 1 + P[8]) / P[0]
      const yv = (1 - 2 * v + P[9]) / P[5]
      const dx = M[0] * xv + M[4] * yv - M[8]
      const dy = M[1] * xv + M[5] * yv - M[9]
      const dz = M[2] * xv + M[6] * yv - M[10]
      for (let d = 0.2; d < 6; d += 0.01) {
        const x = M[12] + dx * d
        const y = M[13] + dy * d
        const z = M[14] + dz * d
        if (solid(scene, x, y, z)) {
          unproject(u, v, d, P, M, points, count * 3)
          maxError = Math.max(maxError, Math.hypot(points[count * 3] - x, points[count * 3 + 1] - y, points[count * 3 + 2] - z))
          count++
          break
        }
      }
    }
  }
  return { points, count, maxError }
}

/** Zones of a scene after a few frames, so that the floor search can lock. */
function measure(scene: Scene, height = 1.6, pitch = 0.35, seed = false): Zones {
  const a = new DepthAnalyzer()
  if (seed) a.seedFloor(0)
  const M = pose([0, height, 0], pitch)
  const { points, count } = sample(scene, M)
  let z: Zones | null = null
  for (let k = 0; k < 3; k++) z = a.analyze(points, count, placeOf(M), lookOf(M))
  return z!
}

const near = (v: number | null, want: number, tol = 0.15) => v != null && Math.abs(v - want) <= tol

test('unproject gives the point that the ray hit', () => {
  const { count, maxError } = sample({}, pose([0, 1.6, 0], 0.35))
  assert.ok(count > W * H * 0.5, `only ${count} samples hit the floor`)
  assert.ok(maxError < 0.02, `error ${maxError} m`)
})

test('flat floor: nothing ahead, no drop, no step, floor found', () => {
  const z = measure({})
  assert.deepEqual([z.ahead, z.left, z.right, z.drop, z.step], [null, null, null, null, null])
  assert.ok(z.floorLocked)
  assert.ok(near(z.cameraHeight, 1.6, 0.06), `camera height ${z.cameraHeight}`)
})

test('box in the path: ahead at its distance', () => {
  const z = measure({ boxes: [{ min: [-0.3, 0, -2.2], max: [0.3, 1.2, -2.0] }] })
  assert.ok(near(z.ahead, 2.0), `ahead ${z.ahead}`)
  assert.equal(z.step, null, 'the bottom of the box is not a step')
})

// From above, the edge of a kerb down hides the first part of the lower
// ground: the drop shows where the lower ground comes into view.
const hidden = (edge: number, height: number, depth: number) => (edge * (height + depth)) / height

test('kerb down: drop where the lower ground comes into view', () => {
  const z = measure({ kerbZ: -2.0, kerbHeight: -0.15 })
  assert.ok(near(z.drop, hidden(2.0, 1.6, 0.15)), `drop ${z.drop}`)
  assert.equal(z.ahead, null)
})

test('kerb up: step at its distance', () => {
  const z = measure({ kerbZ: -2.0, kerbHeight: 0.15 })
  assert.ok(near(z.step, 2.0), `step ${z.step}`)
  assert.equal(z.ahead, null)
})

test('wall at the left: left only', () => {
  const z = measure({ boxes: [{ min: [-1.2, 0, -5], max: [-0.9, 2, -0.5] }] })
  assert.ok(z.left != null, 'left not found')
  assert.equal(z.right, null)
  assert.equal(z.ahead, null)
})

test('a seeded floor works from the first frame, at another height and pitch', () => {
  const z = measure({ kerbZ: -1.5, kerbHeight: -0.2 }, 1.75, 0.5, true)
  assert.ok(near(z.drop, hidden(1.5, 1.75, 0.2)), `drop ${z.drop}`)
})

/** Walks along -Z at 1.3 m a second over a kerb at `edge` metres. Gives, for
 *  each frame, the distance past the edge and the zones. */
function walkOver(kerbHeight: number, edge = 4, seconds = 6): { past: number; z: Zones }[] {
  const scene: Scene = { kerbZ: -edge, kerbHeight }
  const a = new DepthAnalyzer()
  const out: { past: number; z: Zones }[] = []
  for (let k = 0; k < seconds * 10; k++) {
    const zPos = -1.3 * (k / 10)
    const ground = zPos < -edge ? kerbHeight : 0
    const M = pose([0, 1.6 + ground, zPos], 0.35)
    const { points, count } = sample(scene, M)
    out.push({ past: -zPos - edge, z: a.analyze(points, count, placeOf(M), lookOf(M)) })
  }
  return out
}

test('step down a kerb: the drop shows before, and no false drop after', () => {
  const run = walkOver(-0.15)
  assert.ok(run.some((x) => x.past < -1 && x.z.drop != null), 'no drop before the kerb')
  const after = run.filter((x) => x.past > 0.4 && (x.z.drop != null || x.z.step != null))
  assert.equal(after.length, 0, `false hazard after the step at ${after.map((x) => x.past.toFixed(1)).join(', ')} m`)
})

test('step up a kerb: no false step after', () => {
  const run = walkOver(0.15)
  assert.ok(run.some((x) => x.past < -1 && x.z.step != null), 'no step before the kerb')
  const after = run.filter((x) => x.past > 0.4 && (x.z.drop != null || x.z.step != null))
  assert.equal(after.length, 0, `false hazard after the step at ${after.map((x) => x.past.toFixed(1)).join(', ')} m`)
})

test('stand at the top of stairs: the drop stays', () => {
  // The floor near the feet is out of view, but the sensor does not go down.
  const scene: Scene = { kerbZ: -1.0, kerbHeight: -1.5 }
  const a = new DepthAnalyzer()
  a.seedFloor(0)
  let z: Zones | null = null
  for (let k = 0; k < 40; k++) {
    const M = pose([0, 1.6, -0.5], 0.6)
    const { points, count } = sample(scene, M)
    z = a.analyze(points, count, placeOf(M), lookOf(M))
  }
  assert.ok(z!.drop != null, 'the drop went away')
})

// --- Alerts -------------------------------------------------------------------

/** Plays readings at 10 frames a second. Returns the pulses. */
function run(alert: HazardAlert, seconds: number, at: (t: number) => Parameters<HazardAlert['feed']>[0]): { t: number; p: Pulse }[] {
  const out: { t: number; p: Pulse }[] = []
  for (let k = 0; k < seconds * 10; k++) {
    const t = k / 10
    const p = alert.feed(at(t), t)
    if (p) out.push({ t, p })
  }
  return out
}
const none = { ahead: null, left: null, right: null, drop: null, step: null, moved: 1.0 }

test('no pulse at a desk while the wearer sits', () => {
  const a = new HazardAlert()
  const got = run(a, 5, () => ({ ...none, ahead: 0.7, moved: 0.05 }))
  assert.equal(got.length, 0)
  assert.ok(a.filtered && a.text.includes('quiet'), a.text)
})

test('walk to a wall: pulses, faster when nearer, then STOP', () => {
  const a = new HazardAlert()
  const got = run(a, 3, (t) => ({ ...none, ahead: 3.0 - t * 1.0 }))
  assert.ok(got.length >= 3, `${got.length} pulses`)
  assert.equal(got[got.length - 1].p.kind, 'stop')
})

test('a far drop that is not critical does not hide a STOP', () => {
  const a = new HazardAlert()
  // The drop stays at 2.8 m (it does not come nearer: quiet). The wearer walks
  // to a pole from 1.6 m.
  const got = run(a, 1.5, (t) => ({ ...none, drop: 2.8, ahead: 1.6 - t * 0.8 }))
  assert.ok(got.some((x) => x.p.kind === 'stop'), `pulses: ${got.map((x) => x.p.text).join(', ')}`)
})

test('a hazard that flickers across a rule gets no burst of pulses', () => {
  const a = new HazardAlert()
  a.mode = 'approach'
  // AHEAD at about 2 m comes nearer slowly, and every other frame the walk
  // check fails: a pulse may come each 0.6 s or so, not each 0.2 s.
  const got = run(a, 4, (t) => ({ ...none, ahead: 2.4 - t * 0.25, moved: Math.round(t * 10) % 2 ? 0.1 : 1.0 }))
  for (let i = 1; i < got.length; i++) {
    assert.ok(got[i].t - got[i - 1].t >= 0.45, `pulses at ${got.map((x) => x.t.toFixed(1)).join(', ')}`)
  }
})

test('motion tracker: walking and standing', () => {
  const m = new MotionTracker()
  let moved = 0
  for (let k = 0; k <= 30; k++) moved = m.feed(0, -k * 0.1, k / 10) // 1 m/s for 3 s
  assert.ok(moved > 1.8 && moved < 2.2, `walking ${moved}`)
  for (let k = 31; k <= 60; k++) moved = m.feed(0.02 * Math.sin(k), -3, k / 10) // stands and sways
  assert.ok(moved < 0.1, `standing ${moved}`)
})
