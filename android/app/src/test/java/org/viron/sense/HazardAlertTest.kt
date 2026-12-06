package org.viron.sense

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Port of parts 15 to 17 of ios/Tests/main.swift, and the fix for a quiet hazard that hid a STOP. */
class HazardAlertTest {

    private fun frame(
        ahead: Double? = null, left: Double? = null, right: Double? = null,
        drop: Double? = null, step: Double? = null, moved: Double? = null,
    ) = SenseFrame(ahead = ahead, left = left, right = right, drop = drop, step = step, moved = moved)

    private data class Hit(val t: Double, val pulse: Pulse)

    /** Feeds frames at 10 Hz. Gives the pulses with their times. */
    private fun run(alert: HazardAlert, frames: List<SenseFrame>, start: Double = 0.0): List<Hit> {
        val out = ArrayList<Hit>()
        frames.forEachIndexed { i, f ->
            val t = start + i * 0.1
            alert.feed(f, t)?.let { out.add(Hit(t, it)) }
        }
        return out
    }

    private fun gaps(hits: List<Hit>): List<Double> =
        hits.zipWithNext { a, b -> Math.round((b.t - a.t) * 10) / 10.0 }

    private fun alert(mode: HazardAlert.Mode) = HazardAlert().also { it.mode = mode }

    /** Sensor noise of 3 cm. */
    private fun noisy(d: Double, i: Int) = d + if (i % 2 == 0) 0.03 else -0.03

    // Part 15: pulse rate and order, mode "always".

    @Test fun clearWayNoPulse() {
        val a = alert(HazardAlert.Mode.ALWAYS)
        assertTrue(run(a, List(30) { frame() }).isEmpty())
        assertEquals("", a.text)
    }

    @Test fun pulsesGetFasterNearer() {
        var a = alert(HazardAlert.Mode.ALWAYS)
        val far = run(a, List(30) { frame(ahead = 2.4) })
        assertEquals("first pulse on frame 2", 0.1, far.first().t, 1e-9)
        assertEquals(Pulse.Kind.AHEAD, far.first().pulse.kind)
        val farGap = gaps(far).first()
        assertTrue("far gap $farGap", farGap in 0.8..0.9)

        a = alert(HazardAlert.Mode.ALWAYS)
        val near = run(a, List(30) { frame(ahead = 1.2) })
        val nearGap = gaps(near).first()
        assertTrue("near gap $nearGap", nearGap in 0.3..0.4)
        assertTrue(near.first().pulse.strength > 0.9f)

        a = alert(HazardAlert.Mode.ALWAYS)
        val stop = run(a, List(20) { frame(ahead = 0.8) })
        assertEquals(Pulse.Kind.STOP, stop.first().pulse.kind)
        assertEquals(2, stop.first().pulse.level)
        assertTrue(gaps(stop).all { it == 0.2 })
    }

    @Test fun nearDropComesBeforeObstacle() {
        val a = alert(HazardAlert.Mode.ALWAYS)
        val got = run(a, List(10) { frame(ahead = 2.0, drop = 1.2) })
        assertEquals(Pulse.Kind.DROP, got.first().pulse.kind)
        assertEquals(2, got.first().pulse.taps)
        assertEquals(2, got.first().pulse.level)
    }

    @Test fun sideWallTicksInOneEar() {
        val a = alert(HazardAlert.Mode.ALWAYS)
        val got = run(a, List(30) { frame(left = 1.0) })
        assertEquals(Pulse.Kind.SIDE, got.first().pulse.kind)
        assertEquals(-1f, got.first().pulse.pan)
        assertEquals(0, got.first().pulse.taps)
    }

    @Test fun oneBadFrameNoPulse() {
        val a = alert(HazardAlert.Mode.ALWAYS)
        assertTrue(run(a, listOf(frame(ahead = 1.5), frame(), frame(), frame(ahead = 1.5), frame())).isEmpty())
    }

    // Part 16: mode "approach".

    @Test fun sitAtDeskNoPulse() {
        val a = alert(HazardAlert.Mode.APPROACH)
        val got = run(a, List(100) { frame(ahead = noisy(0.6, it), moved = 0.05) })
        assertTrue(a.text, got.isEmpty())
        assertTrue(a.filtered)
    }

    @Test fun sitPersonWalksToYouNoPulse() {
        val a = alert(HazardAlert.Mode.APPROACH)
        assertTrue(run(a, List(40) { frame(ahead = maxOf(0.5, 4.0 - it * 0.1), moved = 0.03) }).isEmpty())
    }

    @Test fun walkBehindPersonNoPulse() {
        val a = alert(HazardAlert.Mode.APPROACH)
        assertTrue(run(a, List(60) { frame(ahead = noisy(1.5, it), moved = 2.0) }).isEmpty())
    }

    @Test fun walkBetweenShelvesNoPulse() {
        val a = alert(HazardAlert.Mode.APPROACH)
        assertTrue(run(a, List(60) { frame(left = noisy(0.8, it), right = noisy(0.9, it + 1), moved = 2.0) }).isEmpty())
    }

    @Test fun walkToWall() {
        val a = alert(HazardAlert.Mode.APPROACH)
        val got = run(a, List(60) { frame(ahead = noisy(maxOf(0.7, 3.5 - it * 0.1), it), moved = 2.0) })
        val toWall = gaps(got.filter { it.pulse.kind == Pulse.Kind.AHEAD })
        assertTrue("gaps $toWall", toWall.size >= 2 && toWall.first() > toWall.last())
        assertTrue(got.any { it.pulse.kind == Pulse.Kind.STOP })
        // The wall is at 0.7 m from frame 28 (2.8 s): quiet in less than 1 s.
        assertTrue("last pulse at ${got.last().t}", got.last().t < 3.8)
    }

    @Test fun walkToDrop() {
        val a = alert(HazardAlert.Mode.APPROACH)
        val got = run(a, List(30) { frame(drop = noisy(3.2 - it * 0.1, it), moved = 2.0) })
        assertEquals(Pulse.Kind.DROP, got.first().pulse.kind)
    }

    @Test fun motionTracker() {
        var m = MotionTracker()
        var moved = 0.0
        for (i in 0 until 30) moved = m.feed(0.05 * Math.sin(i * 0.5), 0.03 * Math.cos(i * 0.3), i * 0.1)
        assertTrue("sits: $moved", moved < HazardAlert.Limits.walked)
        m = MotionTracker()
        var walkAfter = -1.0
        for (i in 0 until 30) {
            moved = m.feed(i * 0.1, 0.0, i * 0.1)
            if (walkAfter < 0 && moved >= HazardAlert.Limits.walked) walkAfter = i * 0.1
        }
        assertTrue("walk shows after $walkAfter s", walkAfter in 0.0..0.41)
    }

    // Part 17: mode "critical", the default.

    @Test fun defaultIsCritical() {
        assertEquals(HazardAlert.Mode.CRITICAL, HazardAlert().mode)
    }

    @Test fun criticalFastWalkFirstPulseTwoSecondsBeforeContact() {
        val a = HazardAlert()
        val got = run(a, List(40) { frame(ahead = noisy(maxOf(0.7, 3.5 - it * 0.1), it), moved = 2.0) })
        val at = got.first().pulse.distance
        assertTrue("first pulse at $at m", at in 1.6..2.2)
    }

    @Test fun criticalSlowWalkQuietUntilStop() {
        val a = HazardAlert()
        val got = run(a, List(80) { frame(ahead = noisy(3.0 - it * 0.03, it), moved = 0.6) })
        assertEquals(Pulse.Kind.STOP, got.first().pulse.kind)
        assertTrue(got.first().pulse.distance <= 1.05)
    }

    @Test fun criticalThingShowsSuddenly() {
        val a = HazardAlert()
        val got = run(a, List(10) { frame(ahead = if (it < 5) null else 0.7, moved = 2.0) })
        assertEquals(Pulse.Kind.STOP, got.first().pulse.kind)
        assertTrue(got.first().t <= 0.61)
    }

    // The fix: a quiet hazard must not hide an urgent one behind it.

    @Test fun farDropThatIsNotCriticalDoesNotHideStop() {
        val a = HazardAlert()
        // The wearer walks. A drop stays at 2.8 m (not critical, does not come
        // nearer). Then a thing shows suddenly at 0.7 m.
        val frames = List(20) { frame(drop = noisy(2.8, it), ahead = if (it < 10) null else 0.7, moved = 2.0) }
        val got = run(a, frames)
        assertTrue("the drop alone is quiet", got.none { it.t < 1.0 })
        assertTrue("STOP gets a pulse: ${a.text}", got.any { it.pulse.kind == Pulse.Kind.STOP })
        assertTrue(got.first().t <= 1.11)
    }

    @Test fun quietNearDropDoesNotHideStop() {
        val a = HazardAlert()
        // A near drop (level 2) at 0.6 m that does not come nearer sorts
        // before a STOP at 0.8 m, and is quiet. The STOP behind it gets the pulse.
        val frames = List(20) { frame(drop = noisy(0.6, it), ahead = if (it < 10) null else 0.8, moved = 2.0) }
        val got = run(a, frames)
        // A level-2 drop with no known speed yet gets its first pulse. Once its
        // speed is known (0 m/s), it is quiet.
        assertTrue("the drop alone is quiet", got.none { it.t in 0.5..0.99 })
        val after = got.filter { it.t >= 1.0 }
        assertEquals(Pulse.Kind.STOP, after.first().pulse.kind)
        assertTrue(after.first().t <= 1.11)
    }

    @Test fun quietFramesKeepTheLastKind() {
        // A hazard at the edge of a rule must not get a new "first" pulse each
        // time it comes back: STOP pulses stay 0.2 s apart, not each frame.
        val a = alert(HazardAlert.Mode.ALWAYS)
        val got = run(a, List(20) { frame(ahead = 0.8) })
        assertTrue(gaps(got).all { it >= 0.2 })
    }

    @Test fun vehicleGivesTwoTaps() {
        val a = alert(HazardAlert.Mode.CRITICAL)
        val car = SeenObject(1, "Car", 6.0, 0.1, 0.4, 0.2, 0.2, ttc = 1.5)
        val p = a.feed(SenseFrame(objects = listOf(car), moved = 0.0), 0.0)!!
        assertEquals(Pulse.Kind.VEHICLE, p.kind)
        assertEquals(2, p.taps)
        assertTrue(p.pan < 0)
    }

    // Sound route and JSON.

    @Test fun soundRoute() {
        assertFalse(SoundRoute.isPrivate(emptyList()))
        assertFalse(SoundRoute.isPrivate(listOf(SoundRoute.Output(SoundRoute.Kind.OTHER, "Speaker"))))
        assertFalse(SoundRoute.isPrivate(listOf(SoundRoute.Output(SoundRoute.Kind.BLUETOOTH, "JBL Flip 5"))))
        assertTrue(SoundRoute.isPrivate(listOf(SoundRoute.Output(SoundRoute.Kind.BLUETOOTH, "AirPods Pro"))))
        assertTrue(SoundRoute.isPrivate(listOf(SoundRoute.Output(SoundRoute.Kind.WIRED, "Headphones"))))
        assertFalse(
            SoundRoute.isPrivate(
                listOf(
                    SoundRoute.Output(SoundRoute.Kind.WIRED, "Headphones"),
                    SoundRoute.Output(SoundRoute.Kind.OTHER, "HDMI"),
                )
            )
        )
    }

    @Test fun senseFrameJson() {
        val f = SenseFrame(
            t = 1700000000123, ahead = SenseFrame.metres(1.234f), drop = 2.0, fps = 9.8,
            track = "normal", moved = 0.42, eyes = false,
        )
        assertEquals(
            "{\"type\":\"sense\",\"t\":1700000000123,\"src\":\"android-arcore\",\"range\":5," +
                "\"ahead\":1.23,\"drop\":2,\"people\":[],\"objects\":[],\"fps\":9.8,\"track\":\"normal\"," +
                "\"moved\":0.42,\"eyes\":false}",
            f.toJson(),
        )
    }
}
