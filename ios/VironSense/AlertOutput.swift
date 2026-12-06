import AVFoundation
import CoreHaptics
import UIKit

/// Gives a pulse to the wearer: a vibration of the phone, and a short sound in
/// AirPods or wired headphones.
///
/// The sound must never come out of a loudspeaker. These are the guards:
///   1. Sound is off until the user sets it to on.
///   2. Before each sound, the audio route is read. If one output is not
///      private (`SoundRoute.isPrivate`), there is no sound.
///   3. When the route changes (AirPods removed), the sound engine stops
///      immediately.
///   4. The audio category is `.ambient`. With the phone in silent mode, iOS
///      itself keeps this category away from the loudspeaker.
/// A tone is 0.16 s at most, so if AirPods disconnect in the middle of a
/// tone, the remainder is shorter than that. Speech (a sign that was read) is
/// longer: guard 3 stops it, and guard 4 is the protection for the short time
/// before that.
final class AlertOutput {
    /// The line for the screen, and true if a sound can reach the wearer now.
    /// Called on a background queue.
    var onRoute: ((String, Bool) -> Void)?

    private let queue = DispatchQueue(label: "viron.alert")
    private var hapticsOn = true
    private var soundOn = false

    private var haptics: CHHapticEngine?
    private var hapticsReady = false

    private var engine: AVAudioEngine?
    private var node: AVAudioPlayerNode?
    private var sessionReady = false
    private let format = AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 2)!
    private var observers: [NSObjectProtocol] = []
    private let voice = AVSpeechSynthesizer()

    init() {
        let centre = NotificationCenter.default
        observers.append(centre.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { [weak self] note in
            let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            let ours = raw == AVAudioSession.RouteChangeReason.categoryChange.rawValue
            self?.queue.async { self?.routeChanged(byCategory: ours) }
        })
        for name in [AVAudioSession.interruptionNotification, AVAudioSession.mediaServicesWereResetNotification] {
            observers.append(centre.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
                self?.queue.async {
                    self?.sessionReady = false
                    self?.silence()
                    self?.report()
                }
            })
        }
    }

    deinit { observers.forEach(NotificationCenter.default.removeObserver) }

    func set(haptics: Bool, sound: Bool) {
        queue.async {
            self.hapticsOn = haptics
            self.soundOn = sound
            if sound { self.prepareSession() } else { self.silence() }
            self.report()
        }
    }

    func play(_ pulse: Pulse) {
        queue.async {
            if pulse.taps > 0 { self.buzz(pulse) }
            self.tone(pulse)
        }
    }

    /// Says a short text in AirPods or wired headphones, with a low voice.
    /// The same guards as for the tones: no private output, no speech.
    func speak(_ text: String) {
        queue.async {
            guard self.soundOn, SoundRoute.isPrivate(self.outputs()) else { return }
            self.prepareSession()
            guard self.sessionReady, SoundRoute.isPrivate(self.outputs()) else { return }
            let words = AVSpeechUtterance(string: text)
            words.volume = 0.5
            self.voice.stopSpeaking(at: .immediate)
            self.voice.speak(words)
        }
    }

    /// Stops all output. The next `play` starts it again.
    func stop() {
        queue.async {
            self.silence()
            self.haptics?.stop()
            self.hapticsReady = false
        }
    }

    // MARK: - Vibration (all on `queue`)

    private func buzz(_ pulse: Pulse) {
        guard hapticsOn else { return }
        do {
            if haptics == nil {
                let made = try CHHapticEngine()
                made.playsHapticsOnly = true    // this engine makes no sound
                made.resetHandler = { [weak self] in self?.queue.async { self?.hapticsReady = false } }
                made.stoppedHandler = { [weak self] _ in self?.queue.async { self?.hapticsReady = false } }
                haptics = made
            }
            guard let haptics else { return }
            if !hapticsReady {
                try haptics.start()
                hapticsReady = true
            }
            let length = pulse.level == 2 ? 0.12 : 0.07
            let events = (0..<pulse.taps).map { i in
                CHHapticEvent(eventType: .hapticContinuous, parameters: [
                    CHHapticEventParameter(parameterID: .hapticIntensity, value: pulse.strength),
                    CHHapticEventParameter(parameterID: .hapticSharpness, value: 0.7),
                ], relativeTime: Double(i) * (length + 0.06), duration: length)
            }
            let player = try haptics.makePlayer(with: CHHapticPattern(events: events, parameters: []))
            try player.start(atTime: CHHapticTimeImmediate)
        } catch {
            // No haptic engine: use the simple tap of the system.
            hapticsReady = false
            DispatchQueue.main.async { UIImpactFeedbackGenerator(style: .heavy).impactOccurred() }
        }
    }

    // MARK: - Sound (all on `queue`)

    private func outputs() -> [SoundRoute.Output] {
        AVAudioSession.sharedInstance().currentRoute.outputs.map { port in
            let kind: SoundRoute.Kind
            switch port.portType {
            case .headphones: kind = .wired
            case .bluetoothA2DP, .bluetoothLE, .bluetoothHFP: kind = .bluetooth
            default: kind = .other    // loudspeaker, receiver, AirPlay, car, USB, HDMI
            }
            return SoundRoute.Output(kind: kind, name: port.portName)
        }
    }

    private func report() {
        let now = outputs()
        onRoute?(SoundRoute.text(now, soundOn: soundOn), soundOn && SoundRoute.isPrivate(now))
    }

    private func prepareSession() {
        guard !sessionReady else { return }
        let session = AVAudioSession.sharedInstance()
        // Ambient: mixes with music, and silent mode keeps it off the loudspeaker.
        guard (try? session.setCategory(.ambient, mode: .default, options: [.mixWithOthers])) != nil,
              (try? session.setActive(true)) != nil else { return }
        sessionReady = true
    }

    private func routeChanged(byCategory: Bool) {
        if !SoundRoute.isPrivate(outputs()) {
            silence()
        } else if !byCategory {
            // Other hardware: the engine must be made again for it.
            dropEngine()
        }
        report()
    }

    private func tone(_ pulse: Pulse) {
        guard soundOn, SoundRoute.isPrivate(outputs()) else {
            silence()
            return
        }
        prepareSession()
        // The session can change the route. Look again before the sound starts.
        guard sessionReady, SoundRoute.isPrivate(outputs()) else {
            silence()
            return
        }
        do {
            if engine == nil {
                let made = AVAudioEngine()
                let player = AVAudioPlayerNode()
                made.attach(player)
                made.connect(player, to: made.mainMixerNode, format: format)
                engine = made
                node = player
            }
            guard let engine, let node, let buffer = buffer(for: pulse) else { return }
            if !engine.isRunning { try engine.start() }
            node.scheduleBuffer(buffer, at: nil, options: .interrupts, completionHandler: nil)
            node.play()
        } catch {
            silence()
        }
    }

    private func dropEngine() {
        node?.stop()
        engine?.stop()
        node = nil
        engine = nil
    }

    private func silence() {
        dropEngine()
        if voice.isSpeaking { voice.stopSpeaking(at: .immediate) }
    }

    /// The tones of the pulse as stereo samples, with the pan in the levels of
    /// the two channels.
    private func buffer(for pulse: Pulse) -> AVAudioPCMBuffer? {
        let rate = format.sampleRate
        let total = pulse.tones.reduce(0) { $0 + Int($1.seconds * rate) }
        guard total > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(total)),
              let channels = buffer.floatChannelData else { return nil }
        buffer.frameLength = AVAudioFrameCount(total)

        let gain = 0.12 + 0.2 * pulse.strength
        let angle = (min(1, max(-1, pulse.pan)) + 1) / 2 * Float.pi / 2
        let levels = [gain * cos(angle), gain * sin(angle)]    // left, right
        let ramp = Int(0.004 * rate)                            // no click at the start and the end

        var at = 0
        for tone in pulse.tones {
            let count = Int(tone.seconds * rate)
            for i in 0..<count {
                let edge = Float(min(1, min(Double(i), Double(count - 1 - i)) / Double(ramp)))
                let sample = Float(sin(2 * Double.pi * tone.hz * Double(i) / rate)) * edge
                channels[0][at + i] = sample * levels[0]
                channels[1][at + i] = sample * levels[1]
            }
            at += count
        }
        return buffer
    }
}
