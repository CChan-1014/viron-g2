// Turns depth points into zone distances. A port of
// ios/VironSense/DepthAnalyzer.swift, with the same settings and the same
// method, for sensors other than the iPhone (Meta Quest 3).
//
// Method: each depth sample is a 3D point in a world that is aligned with
// gravity (Y up), so the height of each point above the floor is known,
// whatever the angle of the sensor. Points are then sorted:
//
//     below the floor            -> drop      (kerb down, stairs down)
//     at the floor               -> ignored
//     a little above the floor   -> step      (kerb up, step up)
//     up to head height          -> obstacle  (ahead, left or right)
//
// "Ahead" is the direction the sensor looks, projected on the ground.
//
// The input here is a list of world points, not a depth image, so that any
// sensor can use it: the iPhone gives a depth image, the Quest a depth
// texture. `unproject` changes a depth image into points.
//
// No browser calls here, so this file runs in Node for tests.

export interface Vec3 {
  x: number
  y: number
  z: number
}

/// Nearest things in each zone, in metres ahead of the wearer.
export interface Zones {
  ahead: number | null
  left: number | null
  right: number | null
  drop: number | null
  step: number | null
  floorLocked: boolean
  cameraHeight: number | null // sensor above the floor
}

export const DEPTH_SETTINGS = {
  maxRange: 5.0, // depth is not reliable beyond this
  minRange: 0.25,
  corridorHalfWidth: 0.4, // the path of the body
  sideWidth: 0.9, // width of each side zone
  floorTolerance: 0.07, // points this far above the floor are floor
  dropDepth: 0.1, // points this far below the floor are a drop
  stepMaxHeight: 0.3, // higher than this is an obstacle
  headClearance: 0.55, // obstacles count up to this far above the sensor
  minPoints: 10, // points that make an obstacle
  minFloorPoints: 30, // points that confirm the floor
  floorSearchPoints: 80, // points that find the floor in a search
  relockFrames: 15, // frames without floor before a new search
  // The floor is out of view and the sensor moved this far up or down: the
  // wearer stepped down or up. Search for the floor now, so that the old
  // floor gives no false drop or step. Higher than the bob of a walk.
  stepRelock: 0.08,
}

const BIN = 0.1
// Floor search: heights from 0.4 m to 2.2 m below the sensor, in 5 cm bins.
const SEARCH_NEAR = 0.4
const SEARCH_FAR = 2.2
const SEARCH_BIN = 0.05

export class DepthAnalyzer {
  settings = { ...DEPTH_SETTINGS }
  /** Height of the floor in the world. null until the floor is found. */
  floorY: number | null = null
  private framesWithoutFloor = 0
  private baseHeight: number | null = null // sensor above the floor while the floor is in view

  resetFloor(): void {
    this.floorY = null
    this.framesWithoutFloor = 0
    this.baseHeight = null
  }

  /** A floor height that is known already, for example from a WebXR
   *  'local-floor' space. The analyzer still follows it and searches again
   *  after a step. */
  seedFloor(y: number): void {
    this.floorY = y
    this.framesWithoutFloor = 0
    this.baseHeight = null
  }

  /**
   * `points`: x, y, z of `count` points in the world. `cam`: the place of the
   * sensor. `look`: the direction that the sensor looks, in the world.
   */
  analyze(points: Float32Array, count: number, cam: Vec3, look: Vec3): Zones {
    const s = this.settings
    const empty = (): Zones => ({
      ahead: null, left: null, right: null, drop: null, step: null,
      floorLocked: this.floorY != null, cameraHeight: null,
    })

    let fx = look.x
    let fz = look.z
    const length = Math.hypot(fx, fz)
    // The sensor points at the ground or at the sky. No result.
    if (length <= 0.2) return empty()
    fx /= length
    fz /= length
    // right = forward x up
    const rx = -fz
    const rz = fx

    const bins = Math.ceil(s.maxRange / BIN) + 1
    const ahead = new Int32Array(bins)
    const left = new Int32Array(bins)
    const right = new Int32Array(bins)
    const drop = new Int32Array(bins)
    const step = new Int32Array(bins)
    const searchBins = Math.round((SEARCH_FAR - SEARCH_NEAR) / SEARCH_BIN)
    const heights = new Int32Array(searchBins)
    const floorOffsets: number[] = []

    const floor = this.floorY
    const top = cam.y + s.headClearance
    const sideLimit = s.corridorHalfWidth + s.sideWidth

    for (let i = 0; i < count; i++) {
      const px = points[i * 3]
      const py = points[i * 3 + 1]
      const pz = points[i * 3 + 2]
      // This test is false for NaN too.
      if (!(Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz))) continue
      const relX = px - cam.x
      const relY = py - cam.y
      const relZ = pz - cam.z

      const fwd = relX * fx + relZ * fz
      if (fwd < s.minRange || fwd >= s.maxRange) continue
      const lat = relX * rx + relZ * rz
      const bin = Math.floor(fwd / BIN)
      const inCorridor = Math.abs(lat) <= s.corridorHalfWidth

      const below = -relY
      if (below >= SEARCH_NEAR && below < SEARCH_FAR && Math.abs(lat) < 1.0) {
        heights[Math.min(searchBins - 1, Math.floor((below - SEARCH_NEAR) / SEARCH_BIN))]++
      }

      let isObstacle = false
      if (floor != null) {
        const h = py - floor
        if (h < -s.dropDepth) {
          if (inCorridor) drop[bin]++
        } else if (h <= s.floorTolerance) {
          if (inCorridor && fwd < 3.0) floorOffsets.push(h)
        } else if (h < s.stepMaxHeight) {
          if (inCorridor) step[bin]++
        } else {
          isObstacle = py < top
        }
      } else {
        // Floor not found yet: use only the band from the hips to the head.
        isObstacle = relY > -0.8 && py < top
      }
      if (isObstacle) {
        if (inCorridor) ahead[bin]++
        else if (Math.abs(lat) <= sideLimit) {
          if (lat < 0) left[bin]++
          else right[bin]++
        }
      }
    }

    this.updateFloor(cam.y, heights, floorOffsets)

    const zones = empty()
    zones.ahead = nearest(ahead, s.minPoints, s.maxRange)
    zones.left = nearest(left, s.minPoints, s.maxRange)
    zones.right = nearest(right, s.minPoints, s.maxRange)
    if (floor != null) {
      zones.drop = nearest(drop, s.minPoints + 4, 4.0)
      zones.step = nearest(step, s.minPoints + 4, 3.5)
      // The bottom of a wall or a person is in the step band too. Where an
      // obstacle stands, report only the obstacle.
      if (zones.ahead != null && zones.step != null && zones.ahead <= zones.step + 0.4) zones.step = null
    }
    zones.floorLocked = this.floorY != null
    if (this.floorY != null) zones.cameraHeight = cam.y - this.floorY
    return zones
  }

  /** Follows the floor height. While the floor is in view, small changes are
   *  followed slowly. When the floor is out of view for some time (after a
   *  step down or up), the floor is searched again. */
  private updateFloor(cameraY: number, heights: Int32Array, offsets: number[]): void {
    const s = this.settings
    if (this.floorY != null) {
      if (offsets.length >= s.minFloorPoints) {
        offsets.sort((a, b) => a - b)
        this.floorY += 0.15 * offsets[Math.floor(offsets.length / 2)]
        this.framesWithoutFloor = 0
        const height = cameraY - this.floorY
        this.baseHeight = this.baseHeight == null ? height : this.baseHeight + 0.2 * (height - this.baseHeight)
        return
      }
      this.framesWithoutFloor++
      // A step down or up: the sensor moved by a step while the floor is out
      // of view. At the top of stairs the floor goes out of view too, but the
      // sensor stays at its height, so the drop stays.
      if (this.baseHeight != null && Math.abs(cameraY - this.floorY - this.baseHeight) > s.stepRelock) {
        this.framesWithoutFloor = s.relockFrames
      }
      if (this.framesWithoutFloor < s.relockFrames) return
    }
    // Search: the floor is the height with the most points below the sensor.
    let peak = 0
    for (let i = 1; i < heights.length; i++) if (heights[i] > heights[peak]) peak = i
    if (heights[peak] < s.floorSearchPoints) return
    const below = SEARCH_NEAR + (peak + 0.5) * SEARCH_BIN
    this.floorY = cameraY - below
    this.framesWithoutFloor = 0
    this.baseHeight = below
  }
}

/** Distance of the nearest bin that, with the next bin, has enough points. */
function nearest(bins: Int32Array, minPoints: number, limit: number): number | null {
  for (let i = 0; i < bins.length - 1; i++) {
    if (bins[i] > 0 && bins[i] + bins[i + 1] >= minPoints) {
      const d = (i + 0.5) * BIN
      return d <= limit ? d : null
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Depth image to world points

/** A 4 x 4 matrix, column-major, as WebXR and WebGL give it. */
export type Mat4 = ArrayLike<number>

/**
 * Changes one depth sample into a world point.
 *
 * `u`, `v`: normalized view coordinates, 0...1, origin at the top left.
 * `d`: metres along the view axis (WebXR and ARKit both give depth this way).
 * `projection`: the projection matrix of the view that the depth belongs to.
 * `viewToWorld`: the pose of that view (XRRigidTransform.matrix).
 *
 * Writes x, y, z into `out` at `offset`.
 */
export function unproject(u: number, v: number, d: number, projection: Mat4, viewToWorld: Mat4, out: Float32Array, offset: number): void {
  // Clip space of a perspective projection: x_ndc = (P0 x + P8 z) / -z, z = -d.
  const xn = 2 * u - 1
  const yn = 1 - 2 * v
  const xv = ((xn + projection[8]) * d) / projection[0]
  const yv = ((yn + projection[9]) * d) / projection[5]
  const zv = -d
  const m = viewToWorld
  out[offset] = m[0] * xv + m[4] * yv + m[8] * zv + m[12]
  out[offset + 1] = m[1] * xv + m[5] * yv + m[9] * zv + m[13]
  out[offset + 2] = m[2] * xv + m[6] * yv + m[10] * zv + m[14]
}

/** The world direction that a view looks in (its -Z axis). */
export function lookOf(viewToWorld: Mat4): Vec3 {
  return { x: -viewToWorld[8], y: -viewToWorld[9], z: -viewToWorld[10] }
}

/** The world place of a view. */
export function placeOf(viewToWorld: Mat4): Vec3 {
  return { x: viewToWorld[12], y: viewToWorld[13], z: viewToWorld[14] }
}
