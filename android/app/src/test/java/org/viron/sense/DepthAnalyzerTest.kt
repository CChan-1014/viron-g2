package org.viron.sense

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin

/**
 * Port of the synthetic-scene tests in ios/Tests/main.swift (parts 1 to 9).
 * Makes depth images of simple scenes by ray casting, with the camera model of
 * ARKit and ARCore, and checks the zone distances.
 */
class DepthAnalyzerTest {

    class Box(val minX: Float, val minY: Float, val minZ: Float, val maxX: Float, val maxY: Float, val maxZ: Float) {
        fun contains(x: Float, y: Float, z: Float) =
            x in minX..maxX && y in minY..maxY && z in minZ..maxZ
    }

    /**
     * The wearer walks along -Z. The ground is at height 0 up to `kerbZ`, and at
     * `kerbHeight` beyond it (negative: kerb down, positive: kerb up).
     */
    class Scene(val boxes: List<Box> = emptyList(), val kerbZ: Float = -1000f, val kerbHeight: Float = 0f) {
        fun solid(x: Float, y: Float, z: Float): Boolean {
            if (y < (if (z < kerbZ) kerbHeight else 0f)) return true
            return boxes.any { it.contains(x, y, z) }
        }
    }

    companion object {
        const val W = 256
        const val H = 192
        const val FX = 200f
        const val FY = 200f
        const val CX = 128f
        const val CY = 96f

        /**
         * Camera-to-world matrix (column-major) for a phone at (px, py, pz)
         * that looks along -Z, pitched down by `pitch` radians. Portrait: the
         * long side of the sensor is vertical.
         */
        fun cameraTransform(px: Float, py: Float, pz: Float, pitch: Float, portrait: Boolean): FloatArray {
            val x = if (portrait) floatArrayOf(0f, -1f, 0f) else floatArrayOf(1f, 0f, 0f)
            val y = if (portrait) floatArrayOf(1f, 0f, 0f) else floatArrayOf(0f, 1f, 0f)
            val z = floatArrayOf(0f, 0f, 1f)
            // Rotation about the X axis by -pitch.
            val a = -pitch
            val c = cos(a)
            val s = sin(a)
            fun rot(v: FloatArray) = floatArrayOf(v[0], c * v[1] - s * v[2], s * v[1] + c * v[2])
            val rx = rot(x); val ry = rot(y); val rz = rot(z)
            return floatArrayOf(
                rx[0], rx[1], rx[2], 0f,
                ry[0], ry[1], ry[2], 0f,
                rz[0], rz[1], rz[2], 0f,
                px, py, pz, 1f,
            )
        }

        /**
         * Depth image of the scene: for each pixel, the distance along the
         * camera axis to the first solid point. 0 where nothing is hit within 6 m.
         */
        fun render(scene: Scene, m: FloatArray): FloatArray {
            val out = FloatArray(W * H)
            for (py in 0 until H) {
                for (px in 0 until W) {
                    val cx = (px + 0.5f - CX) / FX
                    val cy = -(py + 0.5f - CY) / FY
                    val cz = -1f
                    val dx = m[0] * cx + m[4] * cy + m[8] * cz
                    val dy = m[1] * cx + m[5] * cy + m[9] * cz
                    val dz = m[2] * cx + m[6] * cy + m[10] * cz
                    var d = 0.2f
                    while (d < 6f) {
                        if (scene.solid(m[12] + dx * d, m[13] + dy * d, m[14] + dz * d)) {
                            out[py * W + px] = d
                            break
                        }
                        d += 0.01f
                    }
                }
            }
            return out
        }

        fun zones(analyzer: DepthAnalyzer, scene: Scene, m: FloatArray): Zones =
            analyzer.analyze(
                DepthInput(
                    depth = render(scene, m), width = W, height = H, rowStride = W,
                    fx = FX, fy = FY, cx = CX, cy = CY, cameraToWorld = m,
                )
            )

        /** Two frames of one static scene: the first finds the floor, the second measures. */
        fun measure(scene: Scene, portrait: Boolean = true, pitch: Float = 0.26f, height: Float = 1.3f): Zones {
            val analyzer = DepthAnalyzer()
            val m = cameraTransform(0f, height, 0f, pitch, portrait)
            zones(analyzer, scene, m)
            return zones(analyzer, scene, m)
        }

        fun near(name: String, value: Float?, expected: Float?, tolerance: Float = 0.15f) {
            if (expected == null) {
                assertNull("$name: expected nothing, got $value", value)
            } else {
                assertNotNull("$name: expected $expected, got nothing", value)
                assertTrue("$name: $value, expected $expected", abs(value!! - expected) <= tolerance)
            }
        }
    }

    @Test fun flatFloorNothingInTheWay() {
        val z = measure(Scene())
        near("camera height", z.cameraHeight, 1.3f, 0.04f)
        near("ahead", z.ahead, null); near("left", z.left, null); near("right", z.right, null)
        near("drop", z.drop, null); near("step", z.step, null)
    }

    @Test fun boxTwoMetresAhead() {
        val z = measure(Scene(listOf(Box(-0.25f, 0f, -2.5f, 0.25f, 1.0f, -2.0f))))
        near("ahead", z.ahead, 2.0f); near("left", z.left, null); near("right", z.right, null)
        near("drop", z.drop, null); near("step", z.step, null)
    }

    @Test fun sameBoxInLandscape() {
        val z = measure(Scene(listOf(Box(-0.25f, 0f, -2.5f, 0.25f, 1.0f, -2.0f))), portrait = false)
        near("ahead", z.ahead, 2.0f); near("drop", z.drop, null); near("step", z.step, null)
    }

    @Test fun poleAheadOnTheLeft() {
        val z = measure(Scene(listOf(Box(-0.9f, 0f, -1.95f, -0.7f, 1.8f, -1.8f))))
        near("left", z.left, 1.8f); near("ahead", z.ahead, null); near("right", z.right, null)
    }

    @Test fun kerbDown() {
        val z = measure(Scene(kerbZ = -2.5f, kerbHeight = -0.15f))
        // From 1.3 m up, the edge hides the first 0.3 m of the road.
        near("drop", z.drop, 2.8f, 0.25f); near("ahead", z.ahead, null); near("step", z.step, null)
    }

    @Test fun kerbDownInLandscape() {
        val z = measure(Scene(kerbZ = -2.5f, kerbHeight = -0.15f), portrait = false)
        near("drop", z.drop, 2.8f, 0.25f); near("ahead", z.ahead, null); near("step", z.step, null)
    }

    @Test fun kerbUp() {
        val z = measure(Scene(kerbZ = -2.0f, kerbHeight = 0.15f))
        near("step", z.step, 2.0f); near("ahead", z.ahead, null); near("drop", z.drop, null)
    }

    @Test fun lowThingIsAStep() {
        val z = measure(Scene(listOf(Box(-0.3f, 0f, -2.2f, 0.3f, 0.10f, -1.6f))))
        near("step", z.step, 1.6f); near("ahead", z.ahead, null)
    }

    @Test fun lowerMountNoTilt() {
        val z = measure(Scene(listOf(Box(-0.25f, 0f, -3.5f, 0.25f, 1.2f, -3.0f))), pitch = 0f, height = 1.0f)
        near("camera height", z.cameraHeight, 1.0f, 0.04f)
        near("ahead", z.ahead, 3.0f); near("drop", z.drop, null); near("step", z.step, null)
    }

    @Test fun walkToKerbAndStepDown() {
        val kerb = Scene(kerbZ = -4.0f, kerbHeight = -0.15f)
        val walker = DepthAnalyzer()
        var firstDrop: Float? = null
        var falseAfter = 0
        for (i in 0 until 60) {
            val time = i * 0.1f
            val zPos = -1.3f * time
            val ground = if (zPos < -4.0f) -0.15f else 0f
            val r = zones(walker, kerb, cameraTransform(0f, 1.3f + ground, zPos, 0.26f, true))
            val toEdge = 4.0f + zPos
            if (r.drop != null && toEdge > 0 && firstDrop == null) firstDrop = toEdge
            if (toEdge < -0.4f && (r.drop != null || r.step != null || r.ahead != null)) falseAfter += 1
        }
        near("drop first reported when the edge is this far", firstDrop, 3.0f, 0.6f)
        assertEquals("frames with an alert 0.4 m after the step down", 0, falseAfter)
    }

    @Test fun lowConfidencePixelsAreSkipped() {
        val m = cameraTransform(0f, 1.3f, 0f, 0.26f, true)
        val scene = Scene(listOf(Box(-0.25f, 0f, -2.5f, 0.25f, 1.0f, -2.0f)))
        val depth = render(scene, m)
        val none = ByteArray(W * H)  // confidence 0 everywhere
        val analyzer = DepthAnalyzer()
        repeat(2) {
            val z = analyzer.analyze(
                DepthInput(depth, W, H, W, none, W, 1, FX, FY, CX, CY, m)
            )
            assertNull(z.ahead)
            assertTrue(!z.floorLocked)
        }
    }
}
