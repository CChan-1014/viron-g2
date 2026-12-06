import Foundation

/// One alert for the wearer: a vibration of the phone and a short sound.
struct Pulse: Equatable {
    enum Kind: String, CaseIterable { case vehicle, ahead, stop, drop, step, side, note }
    struct Tone: Equatable {
        var hz: Double
        var seconds: Double
    }

    var kind: Kind
    var distance: Double    // metres to the hazard. 0 if not known.
    var level: Int          // 0 = information, 1 = caution, 2 = act now
    var pan: Float          // sound: -1 = left ear, 0 = both ears, 1 = right ear
    var strength: Float     // 0...1, for the vibration and the loudness
    var taps: Int           // vibrations in this pulse. 0 = sound only
    var tones: [Tone]       // played one after the other
    var text: String        // "AHEAD 1.8 m"
    var closing: Double?    // metres a second that the hazard comes nearer, for the log
    var ttc: Double?        // seconds to contact, for the log
}

/// Changes the sensor frames into pulses, like a parking sensor: the nearer
/// the hazard, the faster the pulses. No iOS calls here, so this file runs on
/// a Mac for tests.
///
/// The wearer must stay calm, so the default is few alerts (`Mode.critical`):
///   1. The wearer walks: the phone moved 0.4 m or more in the last 2 seconds.
///   2. The hazard comes nearer, 0.2 m a second or faster.
///   3. The hazard is safety-critical: contact in 2 seconds or less, or a
///      hazard of level 2 (stop, near drop).
/// `Mode.approach` uses only rules 1 and 2. `Mode.always` uses no rule.
///
/// A hazard of level 2 that shows suddenly while the wearer walks gets its
/// pulse immediately: there is no time to measure its speed.
///
/// A vehicle on a collision course (`SeenObject.ttc`) always gets a pulse,
/// also while the wearer stands.
///
/// The distance limits are the same as in the glasses plugin
/// (`plugin/src/policy.ts`).
final class HazardAlert {
    enum Mode: String, CaseIterable {
        case critical   // safety-critical hazards only
        case approach   // each hazard that the wearer walks to
        case always     // each hazard in range, also while the wearer sits
    }

    enum Limits {
        static let stop = 1.0       // obstacle ahead nearer than this: act now
        static let ahead = 2.5      // obstacle ahead nearer than this: caution
        static let drop = 3.0
        static let dropNear = 1.5
        static let step = 2.5
        static let side = 1.5
        static let onFrames = 2     // frames a hazard must last before an alert starts
        static let offFrames = 5    // frames a hazard must be gone before the alert stops
        static let slack = 0.3      // an alert stays until the hazard is this far past its limit
        static let minGap = 0.15    // seconds between two pulses, at least

        static let walked = 0.4     // metres in 2 seconds: the wearer walks
        static let closing = 0.2    // metres a second nearer: an approach
        static let hold = 0.3       // seconds that an approach stays after the last sign of it
        static let trendSeconds = 0.6   // the speed comes from this much time
        static let maxSpeed = 3.0   // a faster change is another thing, not the same thing nearer
        static let critical = 2.0   // seconds to contact: safety-critical
        static let vehicle = 2.5    // seconds to contact with a vehicle: alert
    }

    /// How fast one distance gets smaller.
    private struct Trend {
        private var samples: [(t: Double, d: Double)] = []
        private var approachUntil = -Double.infinity

        mutating func feed(_ d: Double?, time: Double) {
            samples.removeAll { time - $0.t > Limits.trendSeconds }
            guard let d else { return }     // a frame with no value: the old samples stay
            if let last = samples.last,
               abs(d - last.d) > Limits.maxSpeed * max(time - last.t, 0.05) + 0.1 {
                // The sensor looks at another thing now. Start again.
                samples = []
                approachUntil = -Double.infinity
            }
            samples.append((time, d))
            if let speed = closing, speed >= Limits.closing { approachUntil = time + Limits.hold }
        }

        /// Metres a second that the hazard comes nearer: the slope of a line
        /// through the samples. nil while there are not sufficient samples.
        var closing: Double? {
            guard samples.count >= 4, let first = samples.first, let last = samples.last,
                  last.t - first.t >= 0.3 else { return nil }
            return -slope(samples.map { ($0.t, $0.d) })
        }

        /// True if the hazard comes nearer. If the speed is not known, the
        /// answer is `unknown`.
        func approaching(at time: Double, unknown: Bool) -> Bool {
            closing == nil ? unknown : time < approachUntil
        }
    }

    // Stops flicker: a hazard must hold for some frames to switch on or off.
    private struct Latch {
        var active = false
        var value: Double?
        private var count = 0

        mutating func feed(_ v: Double?, limit: Double) {
            let inside = v.map { $0 <= limit + (active ? Limits.slack : 0) } ?? false
            if inside == active {
                count = 0
            } else {
                count += 1
                if count >= (inside ? Limits.onFrames : Limits.offFrames) {
                    active = inside
                    count = 0
                }
            }
            if let v { value = v } else if !active { value = nil }
        }
    }

    private var drop = Latch(), stop = Latch(), step = Latch(), ahead = Latch()
    private var left = Latch(), right = Latch()
    private var dropTrend = Trend(), stepTrend = Trend(), aheadTrend = Trend()
    private var leftTrend = Trend(), rightTrend = Trend()
    private var lastKind: Pulse.Kind?
    private var lastAt = -Double.infinity

    var mode: Mode = .critical

    /// The alert that is active now, for the screen: "AHEAD 1.8 m". Empty if none.
    /// If the alert gives no pulse, the text says why: "AHEAD 1.8 m (quiet: ...)".
    private(set) var text = ""
    /// True while there is a hazard in range that gives no pulse.
    private(set) var filtered = false

    func reset() {
        drop = Latch(); stop = Latch(); step = Latch(); ahead = Latch()
        left = Latch(); right = Latch()
        dropTrend = Trend(); stepTrend = Trend(); aheadTrend = Trend()
        leftTrend = Trend(); rightTrend = Trend()
        lastKind = nil
        lastAt = -Double.infinity
        text = ""
        filtered = false
    }

    /// Call for each sensor frame. `time` is a steady clock in seconds.
    /// Gives a pulse when it is time for one.
    func feed(_ f: SenseFrame, time: Double) -> Pulse? {
        drop.feed(f.drop, limit: Limits.drop)
        stop.feed(f.ahead, limit: Limits.stop)
        step.feed(f.step, limit: Limits.step)
        ahead.feed(f.ahead, limit: Limits.ahead)
        left.feed(f.left, limit: Limits.side)
        right.feed(f.right, limit: Limits.side)
        dropTrend.feed(f.drop, time: time)
        stepTrend.feed(f.step, time: time)
        aheadTrend.feed(f.ahead, time: time)
        leftTrend.feed(f.left, time: time)
        rightTrend.feed(f.right, time: time)

        let candidates = cues()
        var chosen = Self.vehicle(in: f.objects)
        var quietText: String?
        if chosen == nil {
            // The most important hazard that needs an alert now. A quiet
            // hazard must not hide one behind it: a far drop that is not
            // critical must not hide a STOP.
            for var c in candidates {
                let speed = trend(for: c.pulse.kind).closing
                c.pulse.closing = speed
                if let speed, speed > 0.05 { c.pulse.ttc = c.pulse.distance / speed }
                if let why = quiet(c.pulse, moved: f.moved, time: time) {
                    if quietText == nil { quietText = "\(c.pulse.text) (quiet: \(why))" }
                    continue
                }
                chosen = c
                break
            }
        }
        guard let cue = chosen else {
            if let quietText {
                // A hazard is there, but an alert is not useful now. `lastKind`
                // and `lastAt` stay, so a hazard at the edge of a rule does not
                // get a new "first" pulse each time it comes back.
                text = quietText
                filtered = true
            } else {
                lastKind = nil
                text = ""
                filtered = false
            }
            return nil
        }
        text = cue.pulse.text
        filtered = false
        let since = time - lastAt
        // A new kind of hazard gets its pulse immediately.
        let due = cue.pulse.kind != lastKind || since >= cue.interval - 0.02
        guard due, since >= Limits.minGap else { return nil }
        lastKind = cue.pulse.kind
        lastAt = time
        return cue.pulse
    }

    private func trend(for kind: Pulse.Kind) -> Trend {
        switch kind {
        case .drop: return dropTrend
        case .step: return stepTrend
        case .side:
            // The side that comes nearer faster.
            let none = -Double.infinity
            let l = left.active ? (leftTrend.closing ?? none) : none
            let r = right.active ? (rightTrend.closing ?? none) : none
            return l >= r ? leftTrend : rightTrend
        default: return aheadTrend
        }
    }

    /// Why this pulse must stay quiet, or nil if the wearer needs it.
    private func quiet(_ pulse: Pulse, moved: Double?, time: Double) -> String? {
        if mode == .always { return nil }
        // No position (tracking is limited): assume that the wearer walks.
        if let moved, moved < Limits.walked { return "you do not walk" }
        // A hazard of level 2 with no known speed gets its pulse.
        let urgent = pulse.level == 2
        guard trend(for: pulse.kind).approaching(at: time, unknown: urgent) else {
            return "it does not come nearer"
        }
        if mode == .critical, !urgent, (pulse.ttc ?? .infinity) > Limits.critical {
            return "not critical"
        }
        return nil
    }

    // All active hazards, the most important first, in the same order as on
    // the glasses: level 2 before level 1, then the nearer one. A wall at the
    // side comes last.
    private func cues() -> [(pulse: Pulse, interval: Double)] {
        var out: [(pulse: Pulse, interval: Double)] = []
        if drop.active, let d = drop.value { out.append(Self.make(.drop, distance: d)) }
        if stop.active, let d = stop.value {
            out.append(Self.make(.stop, distance: d))
        } else if ahead.active, let d = ahead.value {
            out.append(Self.make(.ahead, distance: d))
        }
        if step.active, let d = step.value { out.append(Self.make(.step, distance: d)) }
        out.sort { a, b in
            a.pulse.level != b.pulse.level ? a.pulse.level > b.pulse.level : a.pulse.distance < b.pulse.distance
        }
        let l = left.active ? left.value : nil
        let r = right.active ? right.value : nil
        if l != nil || r != nil {
            let pan: Float = (l != nil && r != nil) ? 0 : (l != nil ? -1 : 1)
            out.append(Self.make(.side, distance: min(l ?? .infinity, r ?? .infinity), pan: pan))
        }
        return out
    }

    /// A vehicle on a collision course, the one with the least time first.
    private static func vehicle(in objects: [SeenObject]) -> (pulse: Pulse, interval: Double)? {
        guard let thing = objects.filter({ ($0.ttc ?? .infinity) <= Limits.vehicle })
            .min(by: { ($0.ttc ?? 0) < ($1.ttc ?? 0) }), let ttc = thing.ttc else { return nil }
        // The place in the image gives the ear: the left edge is the left ear.
        let pan = Float(min(1, max(-1, (thing.x + thing.w / 2 - 0.5) * 2.5)))
        let side = pan < -0.3 ? "LEFT" : pan > 0.3 ? "RIGHT" : "AHEAD"
        let pulse = Pulse(kind: .vehicle, distance: thing.d ?? 0, level: 2, pan: pan, strength: 1, taps: 2,
                          tones: [.init(hz: 1047, seconds: 0.06), .init(hz: 1568, seconds: 0.09)],
                          text: "\(thing.name.uppercased()) \(side) \(String(format: "%.1f", ttc)) s",
                          closing: nil, ttc: ttc)
        return (pulse, 0.25)
    }

    /// The pulse for one kind of hazard, and the time to the next pulse.
    static func make(_ kind: Pulse.Kind, distance d: Double, pan: Float = 0) -> (pulse: Pulse, interval: Double) {
        // 0 at the limit, 1 at `near` or nearer.
        func nearness(_ near: Double, _ limit: Double) -> Double {
            1 - min(1, max(0, (d - near) / (limit - near)))
        }
        func metres(_ name: String) -> String { "\(name) \(String(format: "%.1f", d)) m" }
        func pulse(level: Int, n: Double, taps: Int, tones: [Pulse.Tone], text: String) -> Pulse {
            Pulse(kind: kind, distance: d, level: level, pan: pan, strength: Float(0.5 + 0.5 * n),
                  taps: taps, tones: tones, text: text)
        }
        switch kind {
        case .drop:
            // Two vibrations and a tone that goes down.
            let n = nearness(1.0, Limits.drop)
            return (pulse(level: d <= Limits.dropNear ? 2 : 1, n: n, taps: 2,
                          tones: [.init(hz: 660, seconds: 0.07), .init(hz: 440, seconds: 0.09)],
                          text: metres("DROP")), 0.9 - 0.65 * n)
        case .stop:
            // Fast and strong: almost one long vibration.
            return (pulse(level: 2, n: 1, taps: 1, tones: [.init(hz: 1320, seconds: 0.08)],
                          text: metres("STOP")), 0.2)
        case .step:
            // A tone that goes up.
            let n = nearness(0.8, Limits.step)
            return (pulse(level: 1, n: n, taps: 1,
                          tones: [.init(hz: 440, seconds: 0.07), .init(hz: 660, seconds: 0.09)],
                          text: metres("STEP UP")), 1.0 - 0.6 * n)
        case .ahead:
            let n = nearness(Limits.stop, Limits.ahead)
            return (pulse(level: 1, n: n, taps: 1, tones: [.init(hz: 880, seconds: 0.07)],
                          text: metres("AHEAD")), 0.9 - 0.6 * n)
        case .side:
            // A wall or a shelf at the side is usual, so this is a soft tick
            // in one ear, with no vibration.
            let name = pan < 0 ? "LEFT" : pan > 0 ? "RIGHT" : "SIDES"
            var p = pulse(level: 1, n: 0, taps: 0, tones: [.init(hz: 660, seconds: 0.04)], text: metres(name))
            p.strength = 0.3
            return (p, 1.2)
        case .vehicle:
            var p = pulse(level: 2, n: 1, taps: 2,
                          tones: [.init(hz: 1047, seconds: 0.06), .init(hz: 1568, seconds: 0.09)],
                          text: pan < -0.3 ? "CAR LEFT" : pan > 0.3 ? "CAR RIGHT" : "CAR AHEAD")
            p.distance = d
            return (p, 0.25)
        case .note:
            // A message, given one time when the wearer has paused: soft.
            var p = pulse(level: 0, n: 0, taps: 1,
                          tones: [.init(hz: 523, seconds: 0.07), .init(hz: 784, seconds: 0.09)], text: "NOTE")
            p.strength = 0.3
            return (p, 0)
        }
    }

    /// Sample pulses for the Test button, one for each cue.
    static let samples: [Pulse] = [
        make(.ahead, distance: 2.0).pulse,
        make(.ahead, distance: 1.2).pulse,
        make(.stop, distance: 0.8).pulse,
        make(.drop, distance: 2.0).pulse,
        make(.step, distance: 1.5).pulse,
        make(.side, distance: 1.0, pan: -1).pulse,
        make(.side, distance: 1.0, pan: 1).pulse,
        make(.vehicle, distance: 6.0, pan: -1).pulse,
        make(.note, distance: 0).pulse,
    ]
}

/// The slope of the best line through the points: least squares.
func slope(_ points: [(x: Double, y: Double)]) -> Double {
    let n = Double(points.count)
    guard n >= 2 else { return 0 }
    let meanX = points.reduce(0) { $0 + $1.x } / n
    let meanY = points.reduce(0) { $0 + $1.y } / n
    var top = 0.0, bottom = 0.0
    for p in points {
        top += (p.x - meanX) * (p.y - meanY)
        bottom += (p.x - meanX) * (p.x - meanX)
    }
    return bottom > 0 ? top / bottom : 0
}

/// Measures if the wearer walks, from the position of the phone.
struct MotionTracker {
    static let seconds = 2.0
    private var samples: [(t: Double, x: Double, z: Double)] = []

    mutating func reset() { samples = [] }

    /// `x` and `z` are the position over the ground, in metres. Gives the
    /// distance from the place of 2 seconds ago to the place now. A person who
    /// sits, leans or turns stays below 0.4 m. A person who walks does not.
    mutating func feed(x: Double, z: Double, time: Double) -> Double {
        samples.append((time, x, z))
        samples.removeAll { time - $0.t > Self.seconds }
        guard let first = samples.first else { return 0 }
        return ((x - first.x) * (x - first.x) + (z - first.z) * (z - first.z)).squareRoot()
    }
}

/// Finds a thing on a collision course from the camera image alone, with no
/// distance: a thing that comes nearer gets larger in the image ("looming").
/// If its size grows at a rate r (1/second), contact is in 1/r seconds.
///
/// A thing that only passes changes its direction as it comes. A thing on a
/// collision course stays in the same direction. So contact needs these two:
/// the size grows, and the direction stays.
struct Looming {
    static let seconds = 1.2        // the rate comes from this much time
    static let minSamples = 4
    static let minSpan = 0.55       // seconds
    static let maxContact = 6.0     // seconds. A slower growth is noise.
    static let minMiss = 0.12       // radians: a change of direction below this is a hit

    private var samples: [(t: Double, size: Double, bearing: Double)] = []

    /// `size`: a length of the thing in the image (any unit). `bearing`: the
    /// direction to the thing in the room, in radians.
    mutating func feed(size: Double, bearing: Double, time: Double) {
        samples.removeAll { time - $0.t > Self.seconds }
        guard size > 0 else { return }
        samples.append((time, size, bearing))
    }

    /// Seconds to contact, or nil if the thing does not come to the wearer.
    /// `halfWidth`: half of the angle that the thing fills, in radians.
    /// `now`: the time now. Samples older than `seconds` do not count, also
    /// when no new sample came (the thing is at the edge of the image): an old
    /// approach must not give an alert after the wearer has stopped.
    func contact(halfWidth: Double, now: Double? = nil) -> Double? {
        let samples = now.map { now in self.samples.filter { now - $0.t <= Self.seconds } } ?? self.samples
        guard samples.count >= Self.minSamples, let first = samples.first, let last = samples.last,
              last.t - first.t >= Self.minSpan, last.size > first.size * 1.1 else { return nil }
        let rate = slope(samples.map { ($0.t, log($0.size)) })
        guard rate > 1 / Self.maxContact else { return nil }
        // The rate is the mean over the samples, so 1/rate is the time to
        // contact at the middle of them. Time went on since then.
        let middle = samples.reduce(0) { $0 + $1.t } / Double(samples.count)
        let ttc = max(0.1, 1 / rate - (last.t - middle))
        // Direction change until contact. The bearing can go past +-180 degrees.
        let turn = slope(samples.map { s -> (x: Double, y: Double) in
            var d = s.bearing - first.bearing
            while d > .pi { d -= 2 * .pi }
            while d < -.pi { d += 2 * .pi }
            return (s.t, d)
        })
        guard abs(turn) * ttc <= max(halfWidth, Self.minMiss) else { return nil }
        return ttc
    }

    /// Kinds of things that get this check.
    static let vehicles: Set<String> = ["Car", "Bus", "Truck", "Motorbike", "Bicycle", "Train"]
}

/// Holds messages that are not urgent until the wearer has paused, and then
/// gives them one at a time. An interruption while the wearer walks takes
/// attention away from the walk.
struct NoteQueue {
    static let stillSeconds = 0.5   // the wearer must stand for this long (after the 2 s of `MotionTracker`)
    static let gap = 6.0            // seconds between two notes
    static let maxAge = 600.0       // an older note is dropped
    static let maxNotes = 10

    private var notes: [(text: String, at: Double)] = []
    private var stillSince: Double?
    private var lastOut = -Double.infinity

    var count: Int { notes.count }

    mutating func add(_ text: String, time: Double) {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        notes.append((String(clean.prefix(80)), time))
        if notes.count > Self.maxNotes { notes.removeFirst(notes.count - Self.maxNotes) }
    }

    /// Call for each sensor frame. `walking`: the wearer walks, or it is not
    /// known. `hazard`: an alert is active. Gives one note when it is time.
    mutating func next(walking: Bool, hazard: Bool, time: Double) -> String? {
        notes.removeAll { time - $0.at > Self.maxAge }
        guard !walking, !hazard else {
            stillSince = nil
            return nil
        }
        let since = stillSince ?? time
        stillSince = since
        guard !notes.isEmpty, time - since >= Self.stillSeconds, time - lastOut >= Self.gap else { return nil }
        lastOut = time
        return notes.removeFirst().text
    }
}

/// The rule for sound: it must never come out of a loudspeaker.
enum SoundRoute {
    enum Kind { case wired, bluetooth, other }
    struct Output {
        var kind: Kind
        var name: String
    }

    /// True only if each audio output is private to the wearer: AirPods, or
    /// wired headphones. A Bluetooth output that is not AirPods can be a
    /// loudspeaker, so it is not permitted.
    static func isPrivate(_ outputs: [Output]) -> Bool {
        !outputs.isEmpty && outputs.allSatisfy { output in
            switch output.kind {
            case .wired: return true
            case .bluetooth: return output.name.lowercased().contains("airpods")
            case .other: return false
            }
        }
    }

    /// The line for the screen.
    static func text(_ outputs: [Output], soundOn: Bool) -> String {
        let names = outputs.map(\.name).joined(separator: ", ")
        if isPrivate(outputs) { return soundOn ? "Sound goes to \(names)." : "Sound is off. \(names) is ready." }
        let why = outputs.isEmpty ? "no audio output" : "the output is \(names)"
        return "No sound: \(why). Sound plays only in AirPods or wired headphones."
    }
}
