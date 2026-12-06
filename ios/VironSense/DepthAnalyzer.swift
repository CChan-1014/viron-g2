import Foundation
import simd

/// One depth image, plus the data that turns its pixels into 3D points.
/// The pointers are valid only during the call to `analyze`.
struct DepthInput {
    var depth: UnsafePointer<Float32>       // metres along the camera axis, row by row
    var width: Int
    var height: Int
    var rowStride: Int                      // Float32 values in one row of the buffer
    var confidence: UnsafePointer<UInt8>?   // 0 low, 1 medium, 2 high
    var confidenceRowStride: Int            // bytes in one row of the buffer
    var fx: Float                           // camera intrinsics, scaled to the depth image
    var fy: Float
    var cx: Float
    var cy: Float
    var cameraToWorld: simd_float4x4        // ARKit camera transform, gravity-aligned world
}

/// Nearest things in each zone, in metres ahead of the wearer.
struct Zones {
    var ahead: Float?
    var left: Float?
    var right: Float?
    var drop: Float?
    var step: Float?
    var floorLocked = false
    var cameraHeight: Float?    // camera above the floor
}

/// Turns LiDAR depth images into zone distances.
///
/// Method: each depth pixel becomes a 3D point in the ARKit world. The world is
/// aligned with gravity, so the height of each point above the floor is known,
/// whatever the angle of the phone. Points are then sorted:
///
///     below the floor            -> drop      (kerb down, stairs down)
///     at the floor               -> ignored
///     a little above the floor   -> step      (kerb up, step up)
///     up to head height          -> obstacle  (ahead, left or right)
///
/// "Ahead" is the direction the camera points, projected on the ground.
final class DepthAnalyzer {
    struct Settings {
        var maxRange: Float = 5.0             // LiDAR is not reliable beyond this
        var minRange: Float = 0.25
        var corridorHalfWidth: Float = 0.40   // the path of the body
        var sideWidth: Float = 0.90           // width of each side zone
        var floorTolerance: Float = 0.07      // points this far above the floor are floor
        var dropDepth: Float = 0.10           // points this far below the floor are a drop
        var stepMaxHeight: Float = 0.30       // higher than this is an obstacle
        var headClearance: Float = 0.55       // obstacles count up to this far above the camera
        var pixelStride = 2                   // use every 2nd pixel in x and y
        var minPoints = 10                    // points that make an obstacle
        var minFloorPoints = 30               // points that confirm the floor
        var relockFrames = 15                 // frames without floor before a new search
        // The floor is out of view and the camera moved this far up or down:
        // the wearer stepped down or up. Search for the floor now, so that the
        // old floor gives no false drop or step. Higher than the bob of a walk.
        var stepRelock: Float = 0.08
    }

    var settings = Settings()

    /// Height of the floor in the ARKit world. nil until the floor is found.
    private(set) var floorY: Float?
    private var framesWithoutFloor = 0
    private var baseHeight: Float?        // camera above the floor while the floor is in view

    private static let binSize: Float = 0.1
    // Floor search: heights from 0.4 m to 2.2 m below the camera, in 5 cm bins.
    private static let searchNear: Float = 0.4
    private static let searchFar: Float = 2.2
    private static let searchBin: Float = 0.05

    func resetFloor() {
        floorY = nil
        framesWithoutFloor = 0
        baseHeight = nil
    }

    func analyze(_ input: DepthInput) -> Zones {
        let s = settings
        let T = input.cameraToWorld
        let cam = SIMD3<Float>(T.columns.3.x, T.columns.3.y, T.columns.3.z)

        // The camera looks along its -Z axis.
        var forward = SIMD3<Float>(-T.columns.2.x, 0, -T.columns.2.z)
        let length = simd_length(forward)
        guard length > 0.2 else {
            // The camera points at the ground or at the sky. No result.
            return Zones(floorLocked: floorY != nil)
        }
        forward /= length
        let right = simd_cross(forward, SIMD3<Float>(0, 1, 0))

        let bins = Int((s.maxRange / Self.binSize).rounded(.up)) + 1
        var ahead = [Int](repeating: 0, count: bins)
        var left = [Int](repeating: 0, count: bins)
        var rightBins = [Int](repeating: 0, count: bins)
        var drop = [Int](repeating: 0, count: bins)
        var step = [Int](repeating: 0, count: bins)
        let searchBins = Int(((Self.searchFar - Self.searchNear) / Self.searchBin).rounded())
        var heights = [Int](repeating: 0, count: searchBins)
        var floorOffsets: [Float] = []
        floorOffsets.reserveCapacity(2048)

        let floor = floorY
        let top = cam.y + s.headClearance
        let sideLimit = s.corridorHalfWidth + s.sideWidth

        for y in stride(from: 0, to: input.height, by: s.pixelStride) {
            let row = input.depth + y * input.rowStride
            for x in stride(from: 0, to: input.width, by: s.pixelStride) {
                let d = row[x]
                // This test is false for NaN too.
                if !(d > s.minRange && d <= s.maxRange) { continue }
                if let c = input.confidence, c[y * input.confidenceRowStride + x] < 1 { continue }

                // Pixel to camera space. ARKit camera space: +X right and +Y up
                // in the sensor image, and the camera looks along -Z.
                let xc = (Float(x) + 0.5 - input.cx) / input.fx * d
                let yc = -(Float(y) + 0.5 - input.cy) / input.fy * d
                let p = T * SIMD4<Float>(xc, yc, -d, 1)
                let rel = SIMD3<Float>(p.x - cam.x, p.y - cam.y, p.z - cam.z)

                let fwd = simd_dot(rel, forward)
                if fwd < s.minRange || fwd >= s.maxRange { continue }
                let lat = simd_dot(rel, right)
                let bin = Int(fwd / Self.binSize)
                let inCorridor = abs(lat) <= s.corridorHalfWidth

                let below = -rel.y
                if below >= Self.searchNear && below < Self.searchFar && abs(lat) < 1.0 {
                    heights[min(searchBins - 1, Int((below - Self.searchNear) / Self.searchBin))] += 1
                }

                var isObstacle = false
                if let floor {
                    let h = p.y - floor
                    if h < -s.dropDepth {
                        if inCorridor { drop[bin] += 1 }
                    } else if h <= s.floorTolerance {
                        if inCorridor && fwd < 3.0 { floorOffsets.append(h) }
                    } else if h < s.stepMaxHeight {
                        if inCorridor { step[bin] += 1 }
                    } else {
                        isObstacle = p.y < top
                    }
                } else {
                    // Floor not found yet: use only the band from the hips to the head.
                    isObstacle = rel.y > -0.8 && p.y < top
                }
                if isObstacle {
                    if inCorridor {
                        ahead[bin] += 1
                    } else if abs(lat) <= sideLimit {
                        if lat < 0 { left[bin] += 1 } else { rightBins[bin] += 1 }
                    }
                }
            }
        }

        updateFloor(cameraY: cam.y, heights: heights, offsets: &floorOffsets)

        var zones = Zones()
        zones.ahead = nearest(ahead, minPoints: s.minPoints, limit: s.maxRange)
        zones.left = nearest(left, minPoints: s.minPoints, limit: s.maxRange)
        zones.right = nearest(rightBins, minPoints: s.minPoints, limit: s.maxRange)
        if floor != nil {
            zones.drop = nearest(drop, minPoints: s.minPoints + 4, limit: 4.0)
            zones.step = nearest(step, minPoints: s.minPoints + 4, limit: 3.5)
            // The bottom of a wall or a person is in the step band too. Where an
            // obstacle stands, report only the obstacle.
            if let a = zones.ahead, let st = zones.step, a <= st + 0.4 { zones.step = nil }
        }
        zones.floorLocked = floorY != nil
        if let f = floorY { zones.cameraHeight = cam.y - f }
        return zones
    }

    /// Position of one depth pixel relative to the wearer: metres ahead and
    /// metres to the right. Uses the median of a small window around the pixel.
    func locate(pixelX: Int, pixelY: Int, in input: DepthInput) -> (forward: Float, lateral: Float)? {
        var values: [Float] = []
        for y in max(0, pixelY - 3)...min(input.height - 1, pixelY + 3) {
            for x in max(0, pixelX - 3)...min(input.width - 1, pixelX + 3) {
                let d = input.depth[y * input.rowStride + x]
                if d > settings.minRange && d <= settings.maxRange { values.append(d) }
            }
        }
        guard values.count >= 8 else { return nil }
        values.sort()
        let d = values[values.count / 2]

        let T = input.cameraToWorld
        var forward = SIMD3<Float>(-T.columns.2.x, 0, -T.columns.2.z)
        let length = simd_length(forward)
        guard length > 0.2 else { return nil }
        forward /= length
        let right = simd_cross(forward, SIMD3<Float>(0, 1, 0))
        let xc = (Float(pixelX) + 0.5 - input.cx) / input.fx * d
        let yc = -(Float(pixelY) + 0.5 - input.cy) / input.fy * d
        let p = T * SIMD4<Float>(xc, yc, -d, 1)
        let rel = SIMD3<Float>(p.x - T.columns.3.x, p.y - T.columns.3.y, p.z - T.columns.3.z)
        return (simd_dot(rel, forward), simd_dot(rel, right))
    }

    // MARK: - Floor

    /// Follows the floor height. While the floor is in view, small changes are
    /// followed slowly. When the floor is out of view for some time (after a
    /// step down or up), the floor is searched again.
    private func updateFloor(cameraY: Float, heights: [Int], offsets: inout [Float]) {
        let s = settings
        if let floor = floorY {
            if offsets.count >= s.minFloorPoints {
                offsets.sort()
                let newFloor = floor + 0.15 * offsets[offsets.count / 2]
                floorY = newFloor
                framesWithoutFloor = 0
                let height = cameraY - newFloor
                baseHeight = baseHeight.map { $0 + 0.2 * (height - $0) } ?? height
                return
            }
            framesWithoutFloor += 1
            // A step down or up: the camera moved by a step while the floor is
            // out of view. At the top of stairs the floor goes out of view too,
            // but the camera stays at its height, so the drop stays.
            if let base = baseHeight, abs(cameraY - floor - base) > s.stepRelock {
                framesWithoutFloor = s.relockFrames
            }
            if framesWithoutFloor < s.relockFrames { return }
        }
        // Search: the floor is the height with the most points below the camera.
        guard let peak = heights.indices.max(by: { heights[$0] < heights[$1] }), heights[peak] >= 80 else {
            return
        }
        let below = Self.searchNear + (Float(peak) + 0.5) * Self.searchBin
        floorY = cameraY - below
        framesWithoutFloor = 0
        baseHeight = below
    }

    /// Distance of the nearest bin that, with the next bin, has enough points.
    private func nearest(_ bins: [Int], minPoints: Int, limit: Float) -> Float? {
        for i in 0..<(bins.count - 1) where bins[i] > 0 && bins[i] + bins[i + 1] >= minPoints {
            let d = (Float(i) + 0.5) * Self.binSize
            return d <= limit ? d : nil
        }
        return nil
    }
}
