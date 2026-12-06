package org.viron.sense

import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

// Port of ios/VironSense/DepthAnalyzer.swift. No android.* imports here, so
// this file runs on a plain JVM for tests.

/**
 * One depth image, plus the data that turns its pixels into 3D points.
 *
 * `depth` is in metres along the camera axis, row by row (0 or NaN: no value).
 * `cameraToWorld` is a 4x4 matrix in column-major order (the layout of
 * `Pose.toMatrix` in ARCore and of simd_float4x4 in ARKit). The camera space
 * is the OpenGL one: +X right and +Y up in the sensor image, the camera looks
 * along -Z. The world is gravity-aligned with +Y up.
 */
class DepthInput(
    val depth: FloatArray,
    val width: Int,
    val height: Int,
    val rowStride: Int,                 // values in one row of `depth`
    val confidence: ByteArray? = null,  // unsigned 0..255, optional
    val confidenceRowStride: Int = 0,   // bytes in one row of `confidence`
    val minConfidence: Int = 1,         // pixels with less confidence are skipped
    val fx: Float,                      // camera intrinsics, scaled to the depth image
    val fy: Float,
    val cx: Float,
    val cy: Float,
    val cameraToWorld: FloatArray,      // 16 values, column-major
)

/** Nearest things in each zone, in metres ahead of the wearer. */
data class Zones(
    var ahead: Float? = null,
    var left: Float? = null,
    var right: Float? = null,
    var drop: Float? = null,
    var step: Float? = null,
    var floorLocked: Boolean = false,
    var cameraHeight: Float? = null,    // camera above the floor
)

/**
 * Turns depth images into zone distances.
 *
 * Each depth pixel becomes a 3D point in the world. The world is aligned with
 * gravity, so the height of each point above the floor is known, whatever the
 * angle of the phone. Points are then sorted:
 *
 *     below the floor            -> drop      (kerb down, stairs down)
 *     at the floor               -> ignored
 *     a little above the floor   -> step      (kerb up, step up)
 *     up to head height          -> obstacle  (ahead, left or right)
 *
 * "Ahead" is the direction the camera points, projected on the ground.
 */
class DepthAnalyzer {
    data class Settings(
        var maxRange: Float = 5.0f,             // depth is not reliable beyond this
        var minRange: Float = 0.25f,
        var corridorHalfWidth: Float = 0.40f,   // the path of the body
        var sideWidth: Float = 0.90f,           // width of each side zone
        var floorTolerance: Float = 0.07f,      // points this far above the floor are floor
        var dropDepth: Float = 0.10f,           // points this far below the floor are a drop
        var stepMaxHeight: Float = 0.30f,       // higher than this is an obstacle
        var headClearance: Float = 0.55f,       // obstacles count up to this far above the camera
        var pixelStride: Int = 2,               // use every 2nd pixel in x and y
        var minPoints: Int = 10,                // points that make an obstacle
        var minFloorPoints: Int = 30,           // points that confirm the floor
        var relockFrames: Int = 15,             // frames without floor before a new search
        // The floor is out of view and the camera moved this far up or down:
        // the wearer stepped down or up. Search for the floor now, so that the
        // old floor gives no false drop or step. Higher than the bob of a walk.
        var stepRelock: Float = 0.08f,
    )

    var settings = Settings()

    /** Height of the floor in the world. null until the floor is found. */
    var floorY: Float? = null
        private set
    private var framesWithoutFloor = 0
    private var baseHeight: Float? = null       // camera above the floor while the floor is in view

    companion object {
        private const val BIN_SIZE = 0.1f
        // Floor search: heights from 0.4 m to 2.2 m below the camera, in 5 cm bins.
        private const val SEARCH_NEAR = 0.4f
        private const val SEARCH_FAR = 2.2f
        private const val SEARCH_BIN = 0.05f
    }

    fun resetFloor() {
        floorY = null
        framesWithoutFloor = 0
        baseHeight = null
    }

    fun analyze(input: DepthInput): Zones {
        val s = settings
        val m = input.cameraToWorld
        val camX = m[12]; val camY = m[13]; val camZ = m[14]

        // The camera looks along its -Z axis.
        var fX = -m[8]
        var fZ = -m[10]
        val length = sqrt(fX * fX + fZ * fZ)
        if (length <= 0.2f) {
            // The camera points at the ground or at the sky. No result.
            return Zones(floorLocked = floorY != null)
        }
        fX /= length; fZ /= length
        // right = forward x (0, 1, 0)
        val rX = -fZ
        val rZ = fX

        val bins = ceil(s.maxRange / BIN_SIZE).toInt() + 1
        val ahead = IntArray(bins)
        val left = IntArray(bins)
        val rightBins = IntArray(bins)
        val drop = IntArray(bins)
        val step = IntArray(bins)
        val searchBins = ((SEARCH_FAR - SEARCH_NEAR) / SEARCH_BIN).roundToInt()
        val heights = IntArray(searchBins)
        val floorOffsets = FloatList()

        val floor = floorY
        val top = camY + s.headClearance
        val sideLimit = s.corridorHalfWidth + s.sideWidth
        val conf = input.confidence

        var y = 0
        while (y < input.height) {
            val rowStart = y * input.rowStride
            var x = 0
            while (x < input.width) {
                val d = input.depth[rowStart + x]
                // This test is false for NaN too.
                if (!(d > s.minRange && d <= s.maxRange)) { x += s.pixelStride; continue }
                if (conf != null &&
                    (conf[y * input.confidenceRowStride + x].toInt() and 0xFF) < input.minConfidence
                ) { x += s.pixelStride; continue }

                // Pixel to camera space: +X right and +Y up in the sensor
                // image, and the camera looks along -Z.
                val xc = (x + 0.5f - input.cx) / input.fx * d
                val yc = -(y + 0.5f - input.cy) / input.fy * d
                val zc = -d
                val px = m[0] * xc + m[4] * yc + m[8] * zc + m[12]
                val py = m[1] * xc + m[5] * yc + m[9] * zc + m[13]
                val pz = m[2] * xc + m[6] * yc + m[10] * zc + m[14]
                val relX = px - camX; val relY = py - camY; val relZ = pz - camZ

                val fwd = relX * fX + relZ * fZ
                if (fwd < s.minRange || fwd >= s.maxRange) { x += s.pixelStride; continue }
                val lat = relX * rX + relZ * rZ
                val bin = (fwd / BIN_SIZE).toInt()
                val inCorridor = abs(lat) <= s.corridorHalfWidth

                val below = -relY
                if (below >= SEARCH_NEAR && below < SEARCH_FAR && abs(lat) < 1.0f) {
                    heights[min(searchBins - 1, ((below - SEARCH_NEAR) / SEARCH_BIN).toInt())] += 1
                }

                var isObstacle = false
                if (floor != null) {
                    val h = py - floor
                    if (h < -s.dropDepth) {
                        if (inCorridor) drop[bin] += 1
                    } else if (h <= s.floorTolerance) {
                        if (inCorridor && fwd < 3.0f) floorOffsets.add(h)
                    } else if (h < s.stepMaxHeight) {
                        if (inCorridor) step[bin] += 1
                    } else {
                        isObstacle = py < top
                    }
                } else {
                    // Floor not found yet: use only the band from the hips to the head.
                    isObstacle = relY > -0.8f && py < top
                }
                if (isObstacle) {
                    if (inCorridor) {
                        ahead[bin] += 1
                    } else if (abs(lat) <= sideLimit) {
                        if (lat < 0) left[bin] += 1 else rightBins[bin] += 1
                    }
                }
                x += s.pixelStride
            }
            y += s.pixelStride
        }

        updateFloor(camY, heights, floorOffsets)

        val zones = Zones()
        zones.ahead = nearest(ahead, s.minPoints, s.maxRange)
        zones.left = nearest(left, s.minPoints, s.maxRange)
        zones.right = nearest(rightBins, s.minPoints, s.maxRange)
        if (floor != null) {
            zones.drop = nearest(drop, s.minPoints + 4, 4.0f)
            zones.step = nearest(step, s.minPoints + 4, 3.5f)
            // The bottom of a wall or a person is in the step band too. Where an
            // obstacle stands, report only the obstacle.
            val a = zones.ahead
            val st = zones.step
            if (a != null && st != null && a <= st + 0.4f) zones.step = null
        }
        zones.floorLocked = floorY != null
        floorY?.let { zones.cameraHeight = camY - it }
        return zones
    }

    /**
     * Position of one depth pixel relative to the wearer: metres ahead and
     * metres to the right. Uses the median of a small window around the pixel.
     */
    fun locate(pixelX: Int, pixelY: Int, input: DepthInput): Pair<Float, Float>? {
        val values = FloatList()
        for (y in maxOf(0, pixelY - 3)..minOf(input.height - 1, pixelY + 3)) {
            for (x in maxOf(0, pixelX - 3)..minOf(input.width - 1, pixelX + 3)) {
                val d = input.depth[y * input.rowStride + x]
                if (d > settings.minRange && d <= settings.maxRange) values.add(d)
            }
        }
        if (values.size < 8) return null
        values.sort()
        val d = values[values.size / 2]

        val m = input.cameraToWorld
        var fX = -m[8]
        var fZ = -m[10]
        val length = sqrt(fX * fX + fZ * fZ)
        if (length <= 0.2f) return null
        fX /= length; fZ /= length
        val rX = -fZ
        val rZ = fX
        val xc = (pixelX + 0.5f - input.cx) / input.fx * d
        val yc = -(pixelY + 0.5f - input.cy) / input.fy * d
        val zc = -d
        val relX = m[0] * xc + m[4] * yc + m[8] * zc
        val relZ = m[2] * xc + m[6] * yc + m[10] * zc
        return Pair(relX * fX + relZ * fZ, relX * rX + relZ * rZ)
    }

    // Floor

    /**
     * Follows the floor height. While the floor is in view, small changes are
     * followed slowly. When the floor is out of view for some time (after a
     * step down or up), the floor is searched again.
     */
    private fun updateFloor(cameraY: Float, heights: IntArray, offsets: FloatList) {
        val s = settings
        val floor = floorY
        if (floor != null) {
            if (offsets.size >= s.minFloorPoints) {
                offsets.sort()
                val newFloor = floor + 0.15f * offsets[offsets.size / 2]
                floorY = newFloor
                framesWithoutFloor = 0
                val height = cameraY - newFloor
                baseHeight = baseHeight?.let { it + 0.2f * (height - it) } ?: height
                return
            }
            framesWithoutFloor += 1
            // A step down or up: the camera moved by a step while the floor is
            // out of view. At the top of stairs the floor goes out of view too,
            // but the camera stays at its height, so the drop stays.
            val base = baseHeight
            if (base != null && abs(cameraY - floor - base) > s.stepRelock) {
                framesWithoutFloor = s.relockFrames
            }
            if (framesWithoutFloor < s.relockFrames) return
        }
        // Search: the floor is the height with the most points below the camera.
        var peak = -1
        for (i in heights.indices) if (peak < 0 || heights[i] > heights[peak]) peak = i
        if (peak < 0 || heights[peak] < 80) return
        val below = SEARCH_NEAR + (peak + 0.5f) * SEARCH_BIN
        floorY = cameraY - below
        framesWithoutFloor = 0
        baseHeight = below
    }

    /** Distance of the nearest bin that, with the next bin, has enough points. */
    private fun nearest(bins: IntArray, minPoints: Int, limit: Float): Float? {
        for (i in 0 until bins.size - 1) {
            if (bins[i] > 0 && bins[i] + bins[i + 1] >= minPoints) {
                val d = (i + 0.5f) * BIN_SIZE
                return if (d <= limit) d else null
            }
        }
        return null
    }
}

/** A growable list of floats with no boxing. */
private class FloatList {
    private var data = FloatArray(2048)
    var size = 0
        private set

    fun add(v: Float) {
        if (size == data.size) data = data.copyOf(size * 2)
        data[size++] = v
    }

    fun sort() = data.sort(0, size)

    operator fun get(i: Int): Float = data[i]
}
