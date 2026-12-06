package org.viron.sense

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import org.json.JSONObject

/**
 * Connects the sensor to the feed and to the alerts. Android version of
 * SenseModel.swift: it decides which sense gets a hazard (touch and hearing
 * while the wearer walks, the eyes only if there is no other channel), and it
 * holds messages that are not urgent until the wearer has paused.
 */
class SenseModel(context: Context) {
    /** Called on the main thread. */
    interface Listener {
        fun onFrame(frame: SenseFrame, alert: String)
        fun onLink(up: Boolean, error: String)
        fun onRoute(text: String)
        fun onGlasses(text: String)
        fun onMessage(text: String)
    }

    var listener: Listener? = null

    private val prefs = context.getSharedPreferences("viron", Context.MODE_PRIVATE)
    private val main = Handler(Looper.getMainLooper())
    private val feed = FeedClient()
    private val output = AlertOutput(context)

    // Used on the GL thread and from the screen: all in `lock`.
    private val lock = Any()
    private val alerts = HazardAlert()
    private val notes = NoteQueue()
    private var bodyOn = true           // a vibration or a sound can reach the wearer
    private var soundPlays = false
    private var testIndex = 0
    @Volatile var running = false
        private set
    private var linkUp = false
    private var linkError = ""

    var host: String = prefs.getString("host", null) ?: "192.168.1.20:5173"
        set(value) { field = value; prefs.edit().putString("host", value).apply() }

    // Vibration is on at the first start. Sound is off until the user sets it
    // to on, and then it plays only in headphones.
    var hapticsOn: Boolean = prefs.getBoolean("hapticsOn", true)
        set(value) { field = value; prefs.edit().putBoolean("hapticsOn", value).apply(); outputChanged() }
    var soundOn: Boolean = prefs.getBoolean("soundOn", false)
        set(value) { field = value; prefs.edit().putBoolean("soundOn", value).apply(); outputChanged() }

    /** See `HazardAlert.Mode`. Few alerts unless the user changes it. */
    var alertMode: HazardAlert.Mode = HazardAlert.Mode.of(prefs.getString("alertMode", null))
        set(value) {
            field = value
            prefs.edit().putString("alertMode", value.key).apply()
            synchronized(lock) { alerts.mode = value }
        }

    init {
        alerts.mode = alertMode
        bodyOn = hapticsOn
        output.onRoute = { text, plays ->
            synchronized(lock) { soundPlays = plays }
            updateBody()
            main.post { listener?.onRoute(text) }
        }
        output.set(hapticsOn, soundOn)
        feed.onOpen = { up ->
            main.post {
                linkUp = up
                listener?.onLink(up, linkError)
            }
        }
        feed.onError = { text ->
            main.post {
                linkError = text
                listener?.onLink(linkUp, text)
            }
        }
        feed.onText = { received(it) }
    }

    /** Main thread. Gives an error text, or null. */
    fun start(): String? {
        val url = FeedClient.feedUrl(host) ?: return "Type the address of the computer first"
        feed.connect(url)
        running = true
        return null
    }

    fun stop() {
        running = false
        feed.disconnect()
        synchronized(lock) { alerts.reset() }
        output.stop()
    }

    fun release() {
        stop()
        feed.release()
        output.release()
    }

    private fun outputChanged() {
        output.set(hapticsOn, soundOn)
        updateBody()
    }

    private fun updateBody() = synchronized(lock) {
        bodyOn = hapticsOn || (soundOn && soundPlays)
    }

    // Sensor frames (GL thread, 10 times a second)

    fun publish(sensed: SenseFrame) {
        if (!running) return
        val now = SystemClock.elapsedRealtime() / 1000.0
        val pulse: Pulse?
        val alert: String
        val note: String?
        val frame: SenseFrame
        // The alerts do not need the feed: they work with no glasses and no computer.
        synchronized(lock) {
            pulse = alerts.feed(sensed, now)
            alert = alerts.text
            val filtered = alerts.filtered
            // No position: assume that the wearer walks, so no note interrupts.
            val walking = sensed.moved?.let { it >= HazardAlert.Limits.walked } ?: true
            note = notes.next(walking, alert.isNotEmpty() && !filtered, now)
            // The glasses show hazard text only if no vibration and no sound
            // can give it, and only for a hazard that needs an alert.
            frame = sensed.copy(eyes = !filtered && !bodyOn)
        }
        feed.send(frame.toJson())
        pulse?.let { output.play(it) }
        note?.let { deliver(it) }
        main.post { if (running) listener?.onFrame(frame, alert) }
    }

    // Messages that are not urgent

    /** The wearer has paused: one soft cue, and the text at the edge of the display. */
    private fun deliver(note: String) {
        output.play(HazardAlert.make(Pulse.Kind.NOTE, 0.0).pulse)
        show(note, 8.0)
        main.post { listener?.onMessage("Note: $note") }
    }

    /** Shows a short text on the glasses. */
    private fun show(text: String, seconds: Double) {
        feed.send("{\"type\":\"show\",\"text\":${jsonString(text)},\"seconds\":$seconds}", "show")
    }

    /** Plays one sample alert, a different one for each call. Gives its text. */
    fun testAlert(): String {
        val samples = HazardAlert.samples
        val pulse = samples[testIndex % samples.size]
        testIndex += 1
        output.play(pulse)
        return pulse.text
    }

    // Messages from the feed (OkHttp thread)

    private fun received(text: String) {
        val message = try { JSONObject(text) } catch (e: Exception) { return }
        when (message.optString("type")) {
            "read" -> main.post { listener?.onMessage("Read sign: not available on Android yet") }
            "view" -> Unit  // no pictures on Android v1
            "note" -> {
                val note = message.optString("text", "")
                if (note.isNotBlank()) synchronized(lock) { notes.add(note, SystemClock.elapsedRealtime() / 1000.0) }
            }
            "hud" -> {
                val parts = listOf("left", "mid", "right", "foot")
                    .map { message.optString(it, "").replace("\n", " ") }
                    .filter { it.isNotEmpty() }
                main.post { listener?.onGlasses(parts.joinToString("   ")) }
            }
        }
    }
}
