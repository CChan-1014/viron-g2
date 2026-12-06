package org.viron.sense

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRouting
import android.media.AudioTrack
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.max
import kotlin.math.sin

/**
 * Gives a pulse to the wearer: a vibration of the phone, and a short sound in
 * headphones. Android version of AlertOutput.swift.
 *
 * The sound must never come out of a loudspeaker. These are the guards:
 *   1. Sound is off until the user sets it to on.
 *   2. Before each sound, the outputs are read. If one output is not private
 *      (`SoundRoute.isPrivate`), there is no sound.
 *   3. When the outputs change (headphones removed), the sound stops
 *      immediately (AudioDeviceCallback).
 *   4. Each tone is pinned to the private device (`setPreferredDevice`), and
 *      it stops if Android routes it to another device (OnRoutingChangedListener).
 * A tone is 0.16 s at most.
 *
 * Android has no silent-mode guard like iOS (`.ambient`): the media stream
 * plays in silent mode too. Guards 2 to 4 do that work.
 */
class AlertOutput(context: Context) {
    /** The line for the screen, and true if a sound can reach the wearer now. On the alert thread. */
    var onRoute: ((String, Boolean) -> Unit)? = null

    private val thread = HandlerThread("viron.alert").apply { start() }
    private val handler = Handler(thread.looper)
    private val audio = context.getSystemService(AudioManager::class.java)
    private val vibrator: Vibrator? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            context.getSystemService(VibratorManager::class.java)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }

    private var hapticsOn = true
    private var soundOn = false
    private var track: AudioTrack? = null

    // Media, not alarm or notification: Android plays those on the
    // loudspeaker too while headphones are connected.
    private val attributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build()

    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>?) = routeChanged()
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>?) = routeChanged()
    }

    init {
        audio.registerAudioDeviceCallback(devices, handler)
        handler.post { report() }
    }

    fun set(haptics: Boolean, sound: Boolean) {
        handler.post {
            hapticsOn = haptics
            soundOn = sound
            if (!sound) silence()
            report()
        }
    }

    fun play(pulse: Pulse) {
        handler.post {
            if (pulse.taps > 0) buzz(pulse)
            tone(pulse)
        }
    }

    /** Stops all output. */
    fun stop() {
        handler.post {
            silence()
            vibrator?.cancel()
        }
    }

    fun release() {
        audio.unregisterAudioDeviceCallback(devices)
        handler.post {
            silence()
            thread.quitSafely()
        }
    }

    // Vibration (alert thread)

    private fun buzz(pulse: Pulse) {
        val v = vibrator ?: return
        if (!hapticsOn || !v.hasVibrator()) return
        val length = if (pulse.level == 2) 120L else 70L
        val timings = LongArray(pulse.taps * 2)
        val amplitudes = IntArray(pulse.taps * 2)
        val amplitude = (pulse.strength * 255).toInt().coerceIn(1, 255)
        for (i in 0 until pulse.taps) {
            timings[2 * i] = if (i == 0) 0L else 60L
            timings[2 * i + 1] = length
            amplitudes[2 * i + 1] = amplitude
        }
        val effect = if (v.hasAmplitudeControl()) {
            VibrationEffect.createWaveform(timings, amplitudes, -1)
        } else {
            VibrationEffect.createWaveform(timings, -1)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            // Accessibility: not muted by the "touch feedback" setting.
            v.vibrate(effect, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_ACCESSIBILITY))
        } else {
            v.vibrate(effect)
        }
    }

    // Sound (alert thread)

    private fun kind(device: AudioDeviceInfo): SoundRoute.Kind = when (device.type) {
        AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        AudioDeviceInfo.TYPE_WIRED_HEADSET,
        AudioDeviceInfo.TYPE_USB_HEADSET -> SoundRoute.Kind.WIRED
        AudioDeviceInfo.TYPE_BLE_HEADSET,
        AudioDeviceInfo.TYPE_HEARING_AID -> SoundRoute.Kind.BLUETOOTH_HEADSET
        AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> SoundRoute.Kind.BLUETOOTH
        else -> SoundRoute.Kind.OTHER   // loudspeaker, earpiece, BLE speaker, HDMI, USB device, line out, ...
    }

    private fun output(device: AudioDeviceInfo) =
        SoundRoute.Output(kind(device), device.productName?.toString()?.takeIf { it.isNotBlank() } ?: typeName(device.type))

    private fun isPrivate(device: AudioDeviceInfo?) = device != null && SoundRoute.isPrivate(listOf(output(device)))

    /**
     * The outputs that a media sound goes to now. Android 13 and newer say it
     * directly. Before that, the built-in loudspeaker is always in the list,
     * and media goes to an external output when one is connected: so the
     * external outputs are the route, and with none it is the loudspeaker.
     */
    private fun outputs(): List<SoundRoute.Output> {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return audio.getAudioDevicesForAttributes(attributes).map { output(it) }
        }
        val external = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).filter { it.type !in internalTypes }
        return if (external.isEmpty()) listOf(SoundRoute.Output(SoundRoute.Kind.OTHER, "Phone speaker"))
        else external.map { output(it) }
    }

    private fun report() {
        val now = outputs()
        onRoute?.invoke(SoundRoute.text(now, soundOn), soundOn && SoundRoute.isPrivate(now))
    }

    private fun routeChanged() {
        if (!SoundRoute.isPrivate(outputs())) silence()
        report()
    }

    private fun tone(pulse: Pulse) {
        if (!soundOn || !SoundRoute.isPrivate(outputs())) {
            silence()
            return
        }
        val target = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).firstOrNull { isPrivate(it) }
        if (target == null) {
            silence()
            return
        }
        val samples = buffer(pulse) ?: return
        silence()   // a new pulse interrupts the old one
        val t = try {
            AudioTrack.Builder()
                .setAudioAttributes(attributes)
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(RATE)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
                        .build()
                )
                .setTransferMode(AudioTrack.MODE_STATIC)
                .setBufferSizeInBytes(samples.size * 2)
                .build()
        } catch (e: Exception) {
            return
        }
        if (t.write(samples, 0, samples.size) < 0) {
            t.release()
            return
        }
        t.setPreferredDevice(target)
        t.addOnRoutingChangedListener(AudioRouting.OnRoutingChangedListener { router ->
            // Android moved the sound to another device: stop at once if it is not private.
            if (!isPrivate(router.routedDevice) && router.routedDevice != null) silence()
        }, handler)
        track = t
        try {
            t.play()
        } catch (e: Exception) {
            silence()
            return
        }
        val routed = t.routedDevice
        if (routed != null && !isPrivate(routed)) {
            silence()
            return
        }
        val ms = (samples.size / 2) * 1000L / RATE + 100
        handler.postDelayed({ if (track === t) silence() }, ms)
    }

    private fun silence() {
        val t = track ?: return
        track = null
        try {
            t.pause()
            t.flush()
            t.stop()
        } catch (_: Exception) {
        }
        t.release()
    }

    /** The tones of the pulse as interleaved stereo samples, with the pan in the levels of the two channels. */
    private fun buffer(pulse: Pulse): ShortArray? {
        val total = pulse.tones.sumOf { (it.seconds * RATE).toInt() }
        if (total <= 0) return null
        val out = ShortArray(total * 2)
        val gain = 0.12f + 0.2f * pulse.strength
        val angle = (min(1f, max(-1f, pulse.pan)) + 1f) / 2f * (PI.toFloat() / 2f)
        val leftLevel = gain * cos(angle)
        val rightLevel = gain * sin(angle)
        val ramp = (0.004 * RATE).toInt()   // no click at the start and the end
        var at = 0
        for (tone in pulse.tones) {
            val count = (tone.seconds * RATE).toInt()
            for (i in 0 until count) {
                val edge = min(1.0, min(i, count - 1 - i).toDouble() / ramp).toFloat()
                val sample = sin(2 * PI * tone.hz * i / RATE).toFloat() * edge
                out[2 * (at + i)] = (sample * leftLevel * Short.MAX_VALUE).toInt().toShort()
                out[2 * (at + i) + 1] = (sample * rightLevel * Short.MAX_VALUE).toInt().toShort()
            }
            at += count
        }
        return out
    }

    private companion object {
        const val RATE = 44_100

        /** Outputs in the phone itself, or not real outputs. */
        val internalTypes = setOf(
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
            AudioDeviceInfo.TYPE_BUILTIN_EARPIECE,
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER_SAFE,
            AudioDeviceInfo.TYPE_TELEPHONY,
            AudioDeviceInfo.TYPE_REMOTE_SUBMIX,
            AudioDeviceInfo.TYPE_FM,
        )

        fun typeName(type: Int) = when (type) {
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "Phone speaker"
            AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "Phone earpiece"
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "Wired headphones"
            AudioDeviceInfo.TYPE_WIRED_HEADSET -> "Wired headset"
            AudioDeviceInfo.TYPE_USB_HEADSET -> "USB headset"
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP -> "Bluetooth audio"
            else -> "Audio output $type"
        }
    }
}
