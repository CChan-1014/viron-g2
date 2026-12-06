package org.viron.sense

import kotlin.math.roundToLong

// Port of ios/VironSense/SenseFrame.swift. The JSON matches
// plugin/src/types.ts. No android.* imports here (org.json is not on a plain
// JVM), so the JSON is written by hand.

/** One person that the camera found. Android v1 has no person detector. */
data class Person(val d: Double, val side: String)

/** One thing that the camera found. Android v1 has no object detector. */
data class SeenObject(
    val id: Int,
    val name: String,
    val d: Double?,
    val x: Double,
    val y: Double,
    val w: Double,
    val h: Double,
    val ttc: Double? = null,    // seconds to contact, for a vehicle on a collision course
)

/**
 * The message that goes to the glasses plugin, 10 times a second.
 * Distances are in metres. A distance that is null is left out of the JSON,
 * and the plugin reads that as "nothing detected".
 */
data class SenseFrame(
    val t: Long = 0,                    // capture time, milliseconds since 1970
    val src: String = "android-arcore",
    val range: Double = 5.0,            // largest distance that is reported
    val ahead: Double? = null,          // nearest obstacle in the walking corridor
    val left: Double? = null,           // nearest obstacle ahead and to the left
    val right: Double? = null,          // nearest obstacle ahead and to the right
    val drop: Double? = null,           // the ground goes down (kerb down, stairs down)
    val step: Double? = null,           // a low rise (kerb up, step up)
    val people: List<Person> = emptyList(),
    val objects: List<SeenObject> = emptyList(),
    val fps: Double? = null,
    val track: String? = null,          // "normal", "limited" or "nofloor"
    val moved: Double? = null,          // metres over the ground in the last 2 seconds
    val eyes: Boolean? = null,          // false: the glasses must not show hazard text now
) {
    fun toJson(): String {
        val b = StringBuilder(160)
        b.append("{\"type\":\"sense\",\"t\":").append(t)
        b.append(",\"src\":").append(jsonString(src))
        b.append(",\"range\":").append(num(range))
        field(b, "ahead", ahead); field(b, "left", left); field(b, "right", right)
        field(b, "drop", drop); field(b, "step", step)
        b.append(",\"people\":[")
        people.forEachIndexed { i, p ->
            if (i > 0) b.append(',')
            b.append("{\"d\":").append(num(p.d)).append(",\"side\":").append(jsonString(p.side)).append('}')
        }
        b.append("],\"objects\":[")
        objects.forEachIndexed { i, o ->
            if (i > 0) b.append(',')
            b.append("{\"id\":").append(o.id).append(",\"name\":").append(jsonString(o.name))
            field(b, "d", o.d)
            b.append(",\"x\":").append(num(o.x)).append(",\"y\":").append(num(o.y))
            b.append(",\"w\":").append(num(o.w)).append(",\"h\":").append(num(o.h))
            field(b, "ttc", o.ttc)
            b.append('}')
        }
        b.append(']')
        field(b, "fps", fps)
        if (track != null) b.append(",\"track\":").append(jsonString(track))
        field(b, "moved", moved)
        if (eyes != null) b.append(",\"eyes\":").append(eyes)
        b.append('}')
        return b.toString()
    }

    companion object {
        /** Rounds to centimetres, to keep the JSON short. */
        fun metres(v: Float?): Double? = v?.let { (it.toDouble() * 100).roundToLong() / 100.0 }

        private fun field(b: StringBuilder, name: String, v: Double?) {
            if (v == null || v.isNaN() || v.isInfinite()) return
            b.append(",\"").append(name).append("\":").append(num(v))
        }

        // Locale-free: Double.toString always uses a dot.
        private fun num(v: Double): String =
            if (v == Math.rint(v) && Math.abs(v) < 1e15) v.toLong().toString() else v.toString()
    }
}

/** A JSON string literal. */
fun jsonString(s: String): String {
    val b = StringBuilder(s.length + 2).append('"')
    for (c in s) {
        when {
            c == '"' -> b.append("\\\"")
            c == '\\' -> b.append("\\\\")
            c == '\n' -> b.append("\\n")
            c == '\r' -> b.append("\\r")
            c == '\t' -> b.append("\\t")
            c < ' ' -> b.append(String.format("\\u%04x", c.code))
            else -> b.append(c)
        }
    }
    return b.append('"').toString()
}
