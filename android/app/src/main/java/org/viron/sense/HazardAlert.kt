package org.viron.sense

import java.util.Locale
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

// Port of ios/VironSense/HazardAlert.swift (the version where feed() walks all
// candidates, most urgent first, and alerts the first one that is not quiet).
// No android.* imports here, so this file runs on a plain JVM for tests.

/** One alert for the wearer: a vibration of the phone and a short sound. */
data class Pulse(
    var kind: Kind,
    var distance: Double,       // metres to the hazard. 0 if not known.
    var level: Int,             // 0 = information, 1 = caution, 2 = act now
    var pan: Float,             // sound: -1 = left ear, 0 = both ears, 1 = right ear
    var strength: Float,        // 0...1, for the vibration and the loudness
    var taps: Int,              // vibrations in this pulse. 0 = sound only
    var tones: List<Tone>,      // played one after the other
    var text: String,           // "AHEAD 1.8 m"
    var closing: Double? = null, // metres a second that the hazard comes nearer, for the log
    var ttc: Double? = null,    // seconds to contact, for the log
) {
    enum class Kind { VEHICLE, AHEAD, STOP, DROP, STEP, SIDE, NOTE }
    data class Tone(val hz: Double, val seconds: Double)
}

/** A pulse and the time to the next pulse of the same hazard. */
data class Cue(val pulse: Pulse, val interval: Double)

private fun fmt1(v: Double) = String.format(Locale.US, "%.1f", v)

/**
 * Changes the sensor frames into pulses, like a parking sensor: the nearer
 * the hazard, the faster the pulses.
 *
 * The wearer must stay calm, so the default is few alerts (`Mode.CRITICAL`):
 *   1. The wearer walks: the phone moved 0.4 m or more in the last 2 seconds.
 *   2. The hazard comes nearer, 0.2 m a second or faster.
 *   3. The hazard is safety-critical: contact in 2 seconds or less, or a
 *      hazard of level 2 (stop, near drop).
 * `Mode.APPROACH` uses only rules 1 and 2. `Mode.ALWAYS` uses no rule.
 *
 * A hazard of level 2 that shows suddenly while the wearer walks gets its
 * pulse immediately: there is no time to measure its speed.
 *
 * A vehicle on a collision course (`SeenObject.ttc`) always gets a pulse. On
 * Android v1 there is no object detector, so the object list is empty.
 */
class HazardAlert {
    enum class Mode(val key: String) {
        CRITICAL("critical"),   // safety-critical hazards only
        APPROACH("approach"),   // each hazard that the wearer walks to
        ALWAYS("always");       // each hazard in range, also while the wearer sits

        companion object {
            fun of(key: String?): Mode = values().firstOrNull { it.key == key } ?: CRITICAL
        }
    }

    object Limits {
        const val stop = 1.0        // obstacle ahead nearer than this: act now
        const val ahead = 2.5       // obstacle ahead nearer than this: caution
        const val drop = 3.0
        const val dropNear = 1.5
        const val step = 2.5
        const val side = 1.5
        const val onFrames = 2      // frames a hazard must last before an alert starts
        const val offFrames = 5     // frames a hazard must be gone before the alert stops
        const val slack = 0.3       // an alert stays until the hazard is this far past its limit
        const val minGap = 0.15     // seconds between two pulses, at least

        const val walked = 0.4      // metres in 2 seconds: the wearer walks
        const val closing = 0.2     // metres a second nearer: an approach
        const val hold = 0.3        // seconds that an approach stays after the last sign of it
        const val trendSeconds = 0.6 // the speed comes from this much time
        const val maxSpeed = 3.0    // a faster change is another thing, not the same thing nearer
        const val critical = 2.0    // seconds to contact: safety-critical
        const val vehicle = 2.5     // seconds to contact with a vehicle: alert
    }

    /** How fast one distance gets smaller. */
    private class Trend {
        private val times = ArrayList<Double>()
        private val values = ArrayList<Double>()
        private var approachUntil = Double.NEGATIVE_INFINITY

        fun feed(d: Double?, time: Double) {
            while (times.isNotEmpty() && time - times[0] > Limits.trendSeconds) {
                times.removeAt(0); values.removeAt(0)
            }
            if (d == null) return     // a frame with no value: the old samples stay
            if (times.isNotEmpty()) {
                val lastT = times.last()
                val lastD = values.last()
                if (abs(d - lastD) > Limits.maxSpeed * max(time - lastT, 0.05) + 0.1) {
                    // The sensor looks at another thing now. Start again.
                    times.clear(); values.clear()
                    approachUntil = Double.NEGATIVE_INFINITY
                }
            }
            times.add(time); values.add(d)
            val speed = closing
            if (speed != null && speed >= Limits.closing) approachUntil = time + Limits.hold
        }

        /**
         * Metres a second that the hazard comes nearer: the slope of a line
         * through the samples. null while there are not sufficient samples.
         */
        val closing: Double?
            get() {
                if (times.size < 4 || times.last() - times.first() < 0.3) return null
                return -slope(times, values)
            }

        /** True if the hazard comes nearer. If the speed is not known, the answer is `unknown`. */
        fun approaching(time: Double, unknown: Boolean): Boolean =
            if (closing == null) unknown else time < approachUntil
    }

    /** Stops flicker: a hazard must hold for some frames to switch on or off. */
    private class Latch {
        var active = false
        var value: Double? = null
        private var count = 0

        fun feed(v: Double?, limit: Double) {
            val inside = v?.let { it <= limit + (if (active) Limits.slack else 0.0) } ?: false
            if (inside == active) {
                count = 0
            } else {
                count += 1
                if (count >= (if (inside) Limits.onFrames else Limits.offFrames)) {
                    active = inside
                    count = 0
                }
            }
            if (v != null) value = v else if (!active) value = null
        }
    }

    private var drop = Latch(); private var stop = Latch(); private var step = Latch()
    private var ahead = Latch(); private var left = Latch(); private var right = Latch()
    private var dropTrend = Trend(); private var stepTrend = Trend(); private var aheadTrend = Trend()
    private var leftTrend = Trend(); private var rightTrend = Trend()
    private var lastKind: Pulse.Kind? = null
    private var lastAt = Double.NEGATIVE_INFINITY

    var mode: Mode = Mode.CRITICAL

    /**
     * The alert that is active now, for the screen: "AHEAD 1.8 m". Empty if none.
     * If the alert gives no pulse, the text says why: "AHEAD 1.8 m (quiet: ...)".
     */
    var text = ""
        private set

    /** True while there is a hazard in range that gives no pulse. */
    var filtered = false
        private set

    fun reset() {
        drop = Latch(); stop = Latch(); step = Latch(); ahead = Latch()
        left = Latch(); right = Latch()
        dropTrend = Trend(); stepTrend = Trend(); aheadTrend = Trend()
        leftTrend = Trend(); rightTrend = Trend()
        lastKind = null
        lastAt = Double.NEGATIVE_INFINITY
        text = ""
        filtered = false
    }

    /**
     * Call for each sensor frame. `time` is a steady clock in seconds.
     * Gives a pulse when it is time for one.
     */
    fun feed(f: SenseFrame, time: Double): Pulse? {
        drop.feed(f.drop, Limits.drop)
        stop.feed(f.ahead, Limits.stop)
        step.feed(f.step, Limits.step)
        ahead.feed(f.ahead, Limits.ahead)
        left.feed(f.left, Limits.side)
        right.feed(f.right, Limits.side)
        dropTrend.feed(f.drop, time)
        stepTrend.feed(f.step, time)
        aheadTrend.feed(f.ahead, time)
        leftTrend.feed(f.left, time)
        rightTrend.feed(f.right, time)

        val candidates = cues()
        var chosen = vehicle(f.objects)
        var quietText: String? = null
        if (chosen == null) {
            // The most important hazard that needs an alert now. A quiet
            // hazard must not hide one behind it: a far drop that is not
            // critical must not hide a STOP.
            for (c in candidates) {
                val speed = trend(c.pulse.kind).closing
                c.pulse.closing = speed
                if (speed != null && speed > 0.05) c.pulse.ttc = c.pulse.distance / speed
                val why = quiet(c.pulse, f.moved, time)
                if (why != null) {
                    if (quietText == null) quietText = "${c.pulse.text} (quiet: $why)"
                    continue
                }
                chosen = c
                break
            }
        }
        val cue = chosen
        if (cue == null) {
            if (quietText != null) {
                // A hazard is there, but an alert is not useful now. `lastKind`
                // and `lastAt` stay, so a hazard at the edge of a rule does not
                // get a new "first" pulse each time it comes back.
                text = quietText
                filtered = true
            } else {
                lastKind = null
                text = ""
                filtered = false
            }
            return null
        }
        text = cue.pulse.text
        filtered = false
        val since = time - lastAt
        // A new kind of hazard gets its pulse immediately.
        val due = cue.pulse.kind != lastKind || since >= cue.interval - 0.02
        if (!due || since < Limits.minGap) return null
        lastKind = cue.pulse.kind
        lastAt = time
        return cue.pulse
    }

    private fun trend(kind: Pulse.Kind): Trend = when (kind) {
        Pulse.Kind.DROP -> dropTrend
        Pulse.Kind.STEP -> stepTrend
        Pulse.Kind.SIDE -> {
            // The side that comes nearer faster.
            val none = Double.NEGATIVE_INFINITY
            val l = if (left.active) (leftTrend.closing ?: none) else none
            val r = if (right.active) (rightTrend.closing ?: none) else none
            if (l >= r) leftTrend else rightTrend
        }
        else -> aheadTrend
    }

    /** Why this pulse must stay quiet, or null if the wearer needs it. */
    private fun quiet(pulse: Pulse, moved: Double?, time: Double): String? {
        if (mode == Mode.ALWAYS) return null
        // No position (tracking is limited): assume that the wearer walks.
        if (moved != null && moved < Limits.walked) return "you do not walk"
        // A hazard of level 2 with no known speed gets its pulse.
        val urgent = pulse.level == 2
        if (!trend(pulse.kind).approaching(time, urgent)) return "it does not come nearer"
        if (mode == Mode.CRITICAL && !urgent && (pulse.ttc ?: Double.POSITIVE_INFINITY) > Limits.critical) {
            return "not critical"
        }
        return null
    }

    /**
     * All active hazards, the most important first, in the same order as on
     * the glasses: level 2 before level 1, then the nearer one. A wall at the
     * side comes last.
     */
    private fun cues(): List<Cue> {
        val out = ArrayList<Cue>()
        drop.value?.let { if (drop.active) out.add(make(Pulse.Kind.DROP, it)) }
        val sv = stop.value
        val av = ahead.value
        if (stop.active && sv != null) {
            out.add(make(Pulse.Kind.STOP, sv))
        } else if (ahead.active && av != null) {
            out.add(make(Pulse.Kind.AHEAD, av))
        }
        step.value?.let { if (step.active) out.add(make(Pulse.Kind.STEP, it)) }
        // sortWith is stable: equal level and distance keep the order above.
        out.sortWith { a, b ->
            if (a.pulse.level != b.pulse.level) b.pulse.level.compareTo(a.pulse.level)
            else a.pulse.distance.compareTo(b.pulse.distance)
        }
        val l = if (left.active) left.value else null
        val r = if (right.active) right.value else null
        if (l != null || r != null) {
            val pan = if (l != null && r != null) 0f else if (l != null) -1f else 1f
            out.add(make(Pulse.Kind.SIDE, min(l ?: Double.POSITIVE_INFINITY, r ?: Double.POSITIVE_INFINITY), pan))
        }
        return out
    }

    companion object {
        /** A vehicle on a collision course, the one with the least time first. */
        private fun vehicle(objects: List<SeenObject>): Cue? {
            val thing = objects.filter { (it.ttc ?: Double.POSITIVE_INFINITY) <= Limits.vehicle }
                .minByOrNull { it.ttc ?: 0.0 } ?: return null
            val ttc = thing.ttc ?: return null
            // The place in the image gives the ear: the left edge is the left ear.
            val pan = min(1.0, max(-1.0, (thing.x + thing.w / 2 - 0.5) * 2.5)).toFloat()
            val side = if (pan < -0.3f) "LEFT" else if (pan > 0.3f) "RIGHT" else "AHEAD"
            val pulse = Pulse(
                Pulse.Kind.VEHICLE, thing.d ?: 0.0, 2, pan, 1f, 2,
                listOf(Pulse.Tone(1047.0, 0.06), Pulse.Tone(1568.0, 0.09)),
                "${thing.name.uppercase(Locale.US)} $side ${fmt1(ttc)} s", null, ttc,
            )
            return Cue(pulse, 0.25)
        }

        /** The pulse for one kind of hazard, and the time to the next pulse. */
        fun make(kind: Pulse.Kind, distance: Double, pan: Float = 0f): Cue {
            val d = distance
            // 0 at the limit, 1 at `near` or nearer.
            fun nearness(near: Double, limit: Double) = 1 - min(1.0, max(0.0, (d - near) / (limit - near)))
            fun metres(name: String) = "$name ${fmt1(d)} m"
            fun pulse(level: Int, n: Double, taps: Int, tones: List<Pulse.Tone>, text: String) =
                Pulse(kind, d, level, pan, (0.5 + 0.5 * n).toFloat(), taps, tones, text)
            return when (kind) {
                Pulse.Kind.DROP -> {
                    // Two vibrations and a tone that goes down.
                    val n = nearness(1.0, Limits.drop)
                    Cue(pulse(if (d <= Limits.dropNear) 2 else 1, n, 2,
                        listOf(Pulse.Tone(660.0, 0.07), Pulse.Tone(440.0, 0.09)), metres("DROP")), 0.9 - 0.65 * n)
                }
                // Fast and strong: almost one long vibration.
                Pulse.Kind.STOP -> Cue(pulse(2, 1.0, 1, listOf(Pulse.Tone(1320.0, 0.08)), metres("STOP")), 0.2)
                Pulse.Kind.STEP -> {
                    // A tone that goes up.
                    val n = nearness(0.8, Limits.step)
                    Cue(pulse(1, n, 1, listOf(Pulse.Tone(440.0, 0.07), Pulse.Tone(660.0, 0.09)),
                        metres("STEP UP")), 1.0 - 0.6 * n)
                }
                Pulse.Kind.AHEAD -> {
                    val n = nearness(Limits.stop, Limits.ahead)
                    Cue(pulse(1, n, 1, listOf(Pulse.Tone(880.0, 0.07)), metres("AHEAD")), 0.9 - 0.6 * n)
                }
                Pulse.Kind.SIDE -> {
                    // A wall or a shelf at the side is usual, so this is a soft
                    // tick in one ear, with no vibration.
                    val name = if (pan < 0) "LEFT" else if (pan > 0) "RIGHT" else "SIDES"
                    val p = pulse(1, 0.0, 0, listOf(Pulse.Tone(660.0, 0.04)), metres(name))
                    p.strength = 0.3f
                    Cue(p, 1.2)
                }
                Pulse.Kind.VEHICLE -> {
                    val p = pulse(2, 1.0, 2, listOf(Pulse.Tone(1047.0, 0.06), Pulse.Tone(1568.0, 0.09)),
                        if (pan < -0.3f) "CAR LEFT" else if (pan > 0.3f) "CAR RIGHT" else "CAR AHEAD")
                    p.distance = d
                    Cue(p, 0.25)
                }
                Pulse.Kind.NOTE -> {
                    // A message, given one time when the wearer has paused: soft.
                    val p = pulse(0, 0.0, 1, listOf(Pulse.Tone(523.0, 0.07), Pulse.Tone(784.0, 0.09)), "NOTE")
                    p.strength = 0.3f
                    Cue(p, 0.0)
                }
            }
        }

        /** Sample pulses for the Test button, one for each cue. */
        val samples: List<Pulse>
            get() = listOf(
                make(Pulse.Kind.AHEAD, 2.0).pulse,
                make(Pulse.Kind.AHEAD, 1.2).pulse,
                make(Pulse.Kind.STOP, 0.8).pulse,
                make(Pulse.Kind.DROP, 2.0).pulse,
                make(Pulse.Kind.STEP, 1.5).pulse,
                make(Pulse.Kind.SIDE, 1.0, -1f).pulse,
                make(Pulse.Kind.SIDE, 1.0, 1f).pulse,
                make(Pulse.Kind.VEHICLE, 6.0, -1f).pulse,
                make(Pulse.Kind.NOTE, 0.0).pulse,
            )
    }
}

/** The slope of the best line through the points: least squares. */
fun slope(xs: List<Double>, ys: List<Double>): Double {
    val n = xs.size
    if (n < 2) return 0.0
    val meanX = xs.sum() / n
    val meanY = ys.sum() / n
    var top = 0.0
    var bottom = 0.0
    for (i in 0 until n) {
        top += (xs[i] - meanX) * (ys[i] - meanY)
        bottom += (xs[i] - meanX) * (xs[i] - meanX)
    }
    return if (bottom > 0) top / bottom else 0.0
}

/** Measures if the wearer walks, from the position of the phone. */
class MotionTracker {
    companion object { const val SECONDS = 2.0 }

    private val t = ArrayDeque<Double>()
    private val xs = ArrayDeque<Double>()
    private val zs = ArrayDeque<Double>()

    fun reset() { t.clear(); xs.clear(); zs.clear() }

    /**
     * `x` and `z` are the position over the ground, in metres. Gives the
     * distance from the place of 2 seconds ago to the place now. A person who
     * sits, leans or turns stays below 0.4 m. A person who walks does not.
     */
    fun feed(x: Double, z: Double, time: Double): Double {
        t.addLast(time); xs.addLast(x); zs.addLast(z)
        while (t.isNotEmpty() && time - t.first() > SECONDS) {
            t.removeFirst(); xs.removeFirst(); zs.removeFirst()
        }
        if (t.isEmpty()) return 0.0
        val dx = x - xs.first()
        val dz = z - zs.first()
        return sqrt(dx * dx + dz * dz)
    }
}

/**
 * Holds messages that are not urgent until the wearer has paused, and then
 * gives them one at a time.
 */
class NoteQueue {
    companion object {
        const val STILL_SECONDS = 0.5
        const val GAP = 6.0
        const val MAX_AGE = 600.0
        const val MAX_NOTES = 10
    }

    private val notes = ArrayList<Pair<String, Double>>()
    private var stillSince: Double? = null
    private var lastOut = Double.NEGATIVE_INFINITY

    val count: Int get() = notes.size

    fun add(text: String, time: Double) {
        val clean = text.trim()
        if (clean.isEmpty()) return
        notes.add(Pair(clean.take(80), time))
        while (notes.size > MAX_NOTES) notes.removeAt(0)
    }

    /** `walking`: the wearer walks, or it is not known. `hazard`: an alert is active. */
    fun next(walking: Boolean, hazard: Boolean, time: Double): String? {
        notes.removeAll { time - it.second > MAX_AGE }
        if (walking || hazard) {
            stillSince = null
            return null
        }
        val since = stillSince ?: time
        stillSince = since
        if (notes.isEmpty() || time - since < STILL_SECONDS || time - lastOut < GAP) return null
        lastOut = time
        return notes.removeAt(0).first
    }
}

/**
 * The rule for sound: it must never come out of a loudspeaker.
 *
 * Android port of `SoundRoute` in HazardAlert.swift. The Android code
 * (AlertOutput.kt) maps each AudioDeviceInfo type to a Kind.
 */
object SoundRoute {
    enum class Kind {
        WIRED,              // wired headphones or headset, USB headset
        BLUETOOTH_HEADSET,  // a Bluetooth type that is a headset by definition (BLE headset, hearing aid)
        BLUETOOTH,          // A2DP or SCO: can be a loudspeaker, so the name decides
        OTHER,              // loudspeaker, earpiece, HDMI, USB device, BLE speaker, car, ...
    }

    data class Output(val kind: Kind, val name: String)

    /**
     * Words in a Bluetooth product name that say "this is in the ear".
     * iOS permits only "AirPods". Few Android users have AirPods, so a short
     * list of headphone words is permitted too.
     */
    val earWords = listOf("airpods", "buds", "headphone", "headset", "earphone", "earbud")

    /** True only if each audio output is private to the wearer. */
    fun isPrivate(outputs: List<Output>): Boolean =
        outputs.isNotEmpty() && outputs.all { o ->
            when (o.kind) {
                Kind.WIRED, Kind.BLUETOOTH_HEADSET -> true
                Kind.BLUETOOTH -> o.name.lowercase(Locale.US).let { n -> earWords.any { n.contains(it) } }
                Kind.OTHER -> false
            }
        }

    /** The line for the screen. */
    fun text(outputs: List<Output>, soundOn: Boolean): String {
        val names = outputs.joinToString(", ") { it.name }
        if (isPrivate(outputs)) return if (soundOn) "Sound goes to $names." else "Sound is off. $names is ready."
        val why = if (outputs.isEmpty()) "no audio output" else "the output is $names"
        return "No sound: $why. Sound plays only in headphones."
    }
}
