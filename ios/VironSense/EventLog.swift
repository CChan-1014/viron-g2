import Foundation

/// A record of what the alerts did, for the tests of the Viron specification.
///
/// The claims "few false alarms" and "fast" need numbers. This log gives them:
/// each alert with its delay, each hazard that stayed quiet, and the marks of
/// a person who watches the test:
///   - "hazard": there was a real hazard at this moment.
///   - "false alarm": the last alert was wrong.
/// From these the log counts hits, misses and false alarms.
///
/// The log is a CSV file in the Documents folder of the app. It stays on the
/// phone until the user shares it or clears it.
final class EventLog {
    struct Stats: Equatable {
        var alerts = 0          // alert episodes, not single pulses
        var quiet = 0           // hazards in range that gave no pulse
        var hazardMarks = 0
        var hits = 0            // hazard marks with an alert near them
        var falseMarks = 0
        var notes = 0
        var reads = 0
        var medianLagMs: Double?

        var text: String {
            var parts = ["\(alerts) alerts"]
            if let medianLagMs { parts.append(String(format: "delay %.0f ms", medianLagMs)) }
            if quiet > 0 { parts.append("\(quiet) kept quiet") }
            if hazardMarks > 0 { parts.append("hits \(hits) of \(hazardMarks)") }
            if falseMarks > 0 { parts.append("\(falseMarks) false") }
            if notes > 0 { parts.append("\(notes) notes") }
            if reads > 0 { parts.append("\(reads) reads") }
            return parts.joined(separator: ", ")
        }
    }

    static let header = "time,seconds,type,kind,level,distance_m,contact_s,closing_m_s,moved_m,delay_ms,text"
    /// A hazard mark is a hit if an alert started this near to it, in seconds.
    static let hitWindow = 3.0

    let file: URL?
    private let queue = DispatchQueue(label: "viron.log")
    private var events: [(t: Double, type: String, lag: Double?)] = []
    private var started = Date()
    private let stamp: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    /// `file` nil: the log stays in memory (for tests).
    init(file: URL? = EventLog.defaultFile) {
        self.file = file
    }

    static var defaultFile: URL? {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first?
            .appendingPathComponent("viron-log.csv")
    }

    /// Types: start, stop, alert, quiet, note_in, note_out, read, mark_hazard,
    /// mark_false, mode, sos, test.
    func add(_ type: String, kind: String = "", level: Int? = nil, distance: Double? = nil,
             ttc: Double? = nil, closing: Double? = nil, moved: Double? = nil, lagMs: Double? = nil,
             text: String = "", at date: Date = Date()) {
        queue.async {
            if type == "start" { self.started = date }
            let seconds = date.timeIntervalSince(self.started)
            self.events.append((seconds, type, lagMs))
            func number(_ v: Double?, _ format: String) -> String { v.map { String(format: format, $0) } ?? "" }
            let row = [
                self.stamp.string(from: date), String(format: "%.2f", seconds), type, kind,
                level.map(String.init) ?? "", number(distance, "%.2f"), number(ttc, "%.2f"),
                number(closing, "%.2f"), number(moved, "%.2f"), number(lagMs, "%.0f"),
                "\"" + text.replacingOccurrences(of: "\"", with: "\"\"").replacingOccurrences(of: "\n", with: " ") + "\"",
            ].joined(separator: ",")
            self.write(row)
        }
    }

    /// Counts for the events since the last "start".
    var stats: Stats {
        queue.sync {
            var s = Stats()
            let from = events.lastIndex { $0.type == "start" } ?? 0
            let session = events[from...]
            let alertTimes = session.filter { $0.type == "alert" }.map(\.t)
            s.alerts = alertTimes.count
            s.quiet = session.filter { $0.type == "quiet" }.count
            s.falseMarks = session.filter { $0.type == "mark_false" }.count
            s.notes = session.filter { $0.type == "note_out" }.count
            s.reads = session.filter { $0.type == "read" }.count
            let marks = session.filter { $0.type == "mark_hazard" }.map(\.t)
            s.hazardMarks = marks.count
            s.hits = marks.filter { m in alertTimes.contains { abs($0 - m) <= Self.hitWindow } }.count
            let lags = session.compactMap { $0.type == "alert" ? $0.lag : nil }.sorted()
            if !lags.isEmpty { s.medianLagMs = lags[lags.count / 2] }
            return s
        }
    }

    func clear() {
        queue.async {
            self.events = []
            if let file = self.file { try? FileManager.default.removeItem(at: file) }
        }
    }

    private func write(_ row: String) {
        guard let file else { return }
        let fresh = !FileManager.default.fileExists(atPath: file.path)
        let text = (fresh ? Self.header + "\n" : "") + row + "\n"
        guard let data = text.data(using: .utf8) else { return }
        if fresh {
            try? data.write(to: file)
        } else if let handle = try? FileHandle(forWritingTo: file) {
            defer { try? handle.close() }
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: data)
        }
    }
}
