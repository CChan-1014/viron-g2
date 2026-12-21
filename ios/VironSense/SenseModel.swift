import Combine
import Foundation

/// Connects the sensor to the feed, and holds what the screen shows.
///
/// This is also the router of the Viron specification: it decides which sense
/// gets a hazard (touch and hearing while the wearer walks, the eyes only if
/// there is no other channel), and it holds messages that are not urgent until
/// the wearer has paused.
final class SenseModel: ObservableObject {
    @Published var host: String
    @Published var running = false
    @Published var linkUp = false
    @Published var status = "Stopped"
    @Published var linkError = ""   // why the feed link failed, from the system
    @Published var frame: SenseFrame?
    @Published var glasses = ""     // what the glasses show now, reported by the plugin
    @Published var glassesMode = "" // "quiet", "live", "track" or "view", reported by the plugin
    @Published var finderName = ""  // what finds the things in view: "YOLOv3" or "Vision"
    @Published var alertText = ""   // the hazard alert that is active now: "AHEAD 1.8 m"
    @Published var signText = ""    // the last sign that was read, or the state of the reading
    @Published var soundRoute = ""  // where the alert sound goes, or why there is none
    @Published var logSummary = "No events"
    @Published var sosOn = false    // the silent capture of scenario 04 is on
    @Published var sosPictures = 0  // pictures saved in this capture
    @Published var hapticsOn: Bool {
        didSet {
            UserDefaults.standard.set(hapticsOn, forKey: "hapticsOn")
            output.set(haptics: hapticsOn, sound: soundOn)
            updateBody()
        }
    }
    @Published var soundOn: Bool {
        didSet {
            UserDefaults.standard.set(soundOn, forKey: "soundOn")
            output.set(haptics: hapticsOn, sound: soundOn)
            updateBody()
        }
    }
    /// "critical", "approach" or "always": see `HazardAlert.Mode`.
    @Published var alertMode: String {
        didSet {
            UserDefaults.standard.set(alertMode, forKey: "alertMode")
            alertLock.lock()
            alerts.mode = HazardAlert.Mode(rawValue: alertMode) ?? .critical
            alertLock.unlock()
            log.add("mode", kind: alertMode)
        }
    }
    /// True: the camera image is searched for things and people all the time.
    /// False: only the depth image is used, and the camera image is read only
    /// for 1 second when the wearer asks for a sign.
    @Published var cameraAI: Bool {
        didSet {
            UserDefaults.standard.set(cameraAI, forKey: "cameraAI")
            sensor.setCameraAI(cameraAI)
        }
    }
    @Published var imageKind: String {
        didSet {
            UserDefaults.standard.set(imageKind, forKey: "imageKind")
            sensor.setImageKind(imageKind)
        }
    }

    let sensor = ARSensor()
    let log = EventLog()
    private let feed = FeedClient()
    private let encoder = JSONEncoder()
    private let output = AlertOutput()
    private var testIndex = 0

    // Used on the sensor queue. `alertLock` is for the changes from the screen.
    private let alertLock = NSLock()
    private let alerts = HazardAlert()
    private var notes = NoteQueue()
    private var bodyOn = false          // a vibration or a sound can reach the wearer
    private var soundReaches = false    // a sound can reach the wearer
    private var soundPlays = false
    private var episodeKind: Pulse.Kind?
    private var lastPulseAt = -Double.infinity
    private var lastQuietAt = -Double.infinity
    private var wasFiltered = false
    private var readStarted: Date?

    init() {
        host = UserDefaults.standard.string(forKey: "host") ?? ""
        imageKind = UserDefaults.standard.string(forKey: "imageKind") ?? "camera"
        // Vibration is on at the first start. Sound is off until the user
        // sets it to on, and then it plays only in AirPods or headphones.
        hapticsOn = UserDefaults.standard.object(forKey: "hapticsOn") as? Bool ?? true
        soundOn = UserDefaults.standard.bool(forKey: "soundOn")
        // Few alerts unless the user changes it: safety-critical hazards only.
        alertMode = UserDefaults.standard.string(forKey: "alertMode") ?? HazardAlert.Mode.critical.rawValue
        cameraAI = UserDefaults.standard.object(forKey: "cameraAI") as? Bool ?? true
        alerts.mode = HazardAlert.Mode(rawValue: alertMode) ?? .critical
        bodyOn = hapticsOn

        output.onRoute = { [weak self] text, plays in
            guard let self else { return }
            self.alertLock.lock()
            self.soundPlays = plays
            self.alertLock.unlock()
            DispatchQueue.main.async {
                self.soundRoute = text
                self.updateBody()
            }
        }
        output.set(haptics: hapticsOn, sound: soundOn)
        sensor.setImageKind(imageKind)
        sensor.setCameraAI(cameraAI)
        sensor.onImage = { [weak self] image in self?.publish(image) }
        sensor.onFinder = { [weak self] name in
            DispatchQueue.main.async { self?.finderName = name }
        }
        sensor.onFrame = { [weak self] frame in self?.publish(frame) }
        sensor.onSign = { [weak self] sign in self?.signRead(sign) }
        sensor.onCapture = { [weak self] count in
            DispatchQueue.main.async {
                guard let self, self.sosOn else { return }
                self.sosPictures = count
                self.sendSOS()   // also tells a plugin that connected late
            }
        }
        sensor.onStatus = { [weak self] text in
            DispatchQueue.main.async { self?.status = text }
        }
        feed.onOpen = { [weak self] up in
            DispatchQueue.main.async { self?.linkUp = up }
        }
        feed.onError = { [weak self] text in
            DispatchQueue.main.async { self?.linkError = text }
        }
        feed.onText = { [weak self] text in self?.received(text) }
    }

    /// The feed address. The user types the address that `npm run qr` prints,
    /// for example 192.168.1.20:5173.
    var feedURL: URL? {
        var text = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if !text.contains("://") {
            if !text.contains(":") { text += ":5173" }
            text = "ws://\(text)/feed"
        }
        guard var parts = URLComponents(string: text) else { return nil }
        var items = parts.queryItems ?? []
        items.append(URLQueryItem(name: "role", value: "sensor"))
        parts.queryItems = items
        return parts.url
    }

    func start() {
        guard let url = feedURL else {
            status = "Type the address of the computer first"
            return
        }
        UserDefaults.standard.set(host, forKey: "host")
        linkError = ""
        signText = ""
        log.add("start", kind: alertMode,
                text: "vibration \(hapticsOn ? "on" : "off"), sound \(soundOn ? "on" : "off"), camera AI \(cameraAI ? "on" : "off")")
        feed.connect(to: url)
        sensor.start()
        running = true
        refreshLog()
    }

    func stop() {
        if sosOn { setSOS(false, by: "stop") }
        sensor.stop()
        feed.disconnect()
        running = false
        frame = nil
        glasses = ""
        glassesMode = ""
        linkError = ""
        alertLock.lock()
        alerts.reset()
        episodeKind = nil
        wasFiltered = false
        alertLock.unlock()
        output.stop()
        alertText = ""
        status = "Stopped"
        log.add("stop")
        refreshLog()
    }

    // MARK: - Sensor frames (sensor queue, 10 times a second)

    private func publish(_ sensed: SenseFrame) {
        var frame = sensed
        let now = ProcessInfo.processInfo.systemUptime
        // The alerts do not need the feed: they work with no glasses and no computer.
        alertLock.lock()
        // A pulse with sound only gets a vibration if no sound can play now.
        let pulse = alerts.feed(frame, time: now)?.reaching(sound: soundReaches)
        let alert = alerts.text
        let filtered = alerts.filtered
        // No position: assume that the wearer walks, so no note interrupts.
        let walking = frame.moved.map { $0 >= HazardAlert.Limits.walked } ?? true
        let note = notes.next(walking: walking, hazard: !alert.isEmpty && !filtered, time: now)
        // The glasses show hazard text only if no vibration and no sound can
        // give it, and only for a hazard that needs an alert.
        frame.eyes = !filtered && !bodyOn

        var logAlert = false, logQuiet = false
        if let pulse {
            logAlert = pulse.kind != episodeKind || now - lastPulseAt > 2
            episodeKind = pulse.kind
            lastPulseAt = now
        }
        if filtered, !wasFiltered, now - lastQuietAt > 2 {
            logQuiet = true
            lastQuietAt = now
        }
        wasFiltered = filtered
        alertLock.unlock()

        if let data = try? encoder.encode(frame), let text = String(data: data, encoding: .utf8) {
            feed.send(text)
        }
        if let pulse {
            output.play(pulse)
            if logAlert {
                // Delay: from the capture of the camera frame to the pulse.
                let lag = Date().timeIntervalSince1970 * 1000 - frame.t
                log.add("alert", kind: pulse.kind.rawValue, level: pulse.level, distance: pulse.distance,
                        ttc: pulse.ttc, closing: pulse.closing, moved: frame.moved, lagMs: lag, text: pulse.text)
                refreshLog()
            }
        }
        if logQuiet {
            log.add("quiet", moved: frame.moved, text: alert)
            refreshLog()
        }
        if let note { deliver(note) }
        DispatchQueue.main.async {
            self.frame = frame
            if self.running, self.alertText != alert { self.alertText = alert }
        }
    }

    private func updateBody() {
        alertLock.lock()
        soundReaches = soundOn && soundPlays
        bodyOn = hapticsOn || soundReaches
        alertLock.unlock()
    }

    private func refreshLog() {
        let text = log.stats.text
        DispatchQueue.main.async { self.logSummary = text }
    }

    // MARK: - Messages that are not urgent

    /// The wearer has paused: one soft cue, and the text at the edge of the display.
    private func deliver(_ note: String) {
        output.play(HazardAlert.make(.note, distance: 0).pulse)
        show(note, seconds: 8)
        log.add("note_out", text: note)
        refreshLog()
        DispatchQueue.main.async { self.signText = "Note: \(note)" }
    }

    /// Shows a short text on the glasses.
    private func show(_ text: String, seconds: Double) {
        let message: [String: Any] = ["type": "show", "text": text, "seconds": seconds]
        if let data = try? JSONSerialization.data(withJSONObject: message),
           let json = String(data: data, encoding: .utf8) {
            feed.send(json, kind: "show")
        }
    }

    // MARK: - Read a sign

    /// Reads the sign that the camera points at. The camera image is used for
    /// 1 second, on the phone only.
    func readSign() {
        guard running else {
            signText = "Select Start first."
            return
        }
        readStarted = Date()
        signText = "Reading..."
        show("◉ CAMERA: reading", seconds: 2)
        sensor.readSign()
    }

    // Called on the sensor queue.
    private func signRead(_ sign: SignReader.Sign?) {
        let seconds = readStarted.map { Date().timeIntervalSince($0) } ?? 0
        log.add("read", kind: sign?.side ?? "", lagMs: seconds * 1000, text: sign?.text ?? "")
        refreshLog()
        guard let sign else {
            show("No text found", seconds: 8)
            DispatchQueue.main.async { self.signText = "No text found." }
            return
        }
        // The cue says where the sign is: an arrow on the glasses, a soft
        // tick in the ear of that side, and the words "on your right".
        show(sign.shown, seconds: 8)
        if sign.side != "ahead" {
            output.play(HazardAlert.make(.side, distance: 0, pan: sign.side == "left" ? -1 : 1).pulse)
        }
        output.speak("\(sign.text), \(sign.place)")
        DispatchQueue.main.async { self.signText = "Sign: \(sign.text) (\(sign.place))" }
    }

    // MARK: - Silent capture (scenario 04)

    /// Starts or stops the silent capture. It makes no sound: one vibration
    /// confirms it. While it is on, one camera picture a second goes to a
    /// folder in the Documents folder of the app. Nothing leaves the phone.
    /// `by`: what asked for it, for the log ("clench2+nod", "phone").
    /// Call on the main thread.
    func setSOS(_ on: Bool, by: String) {
        guard running else { return }
        guard on != sosOn else {
            sendSOS()   // the glasses asked again: tell them the state
            return
        }
        sosOn = on
        if on {
            sosPictures = 0
            let name = "sos-" + Self.folderStamp.string(from: Date())
            let folder = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first?
                .appendingPathComponent(name)
            if let folder {
                try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            }
            sensor.setCapture(folder)
            log.add("sos", kind: "start", text: "\(by), pictures in \(name)")
        } else {
            sensor.setCapture(nil)
            log.add("sos", kind: "stop", text: "\(by), \(sosPictures) pictures")
        }
        output.play(HazardAlert.make(.sos, distance: 0).pulse)
        refreshLog()
        sendSOS()
    }

    private static let folderStamp: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyyMMdd-HHmmss"
        return f
    }()

    /// Tells the glasses plugin the state of the capture.
    private func sendSOS() {
        feed.send("{\"type\":\"sos\",\"on\":\(sosOn),\"pictures\":\(sosPictures)}", kind: "sos")
    }

    // MARK: - Marks for the test

    /// A person who watches the test marks a real hazard, or a wrong alert.
    func mark(hazard: Bool) {
        log.add(hazard ? "mark_hazard" : "mark_false", moved: frame?.moved, text: alertText)
        refreshLog()
    }

    func clearLog() {
        log.clear()
        refreshLog()
    }

    /// The test cue of the sprint checklist: left ear, then right ear, each
    /// with one vibration, and the same on the glasses. `tell` false: the
    /// glasses plugin started it, so it shows it already.
    func testCue(tell: Bool = true) {
        if tell { feed.send("{\"type\":\"test\"}", kind: "test") }
        output.play(Pulse.test(pan: -1))
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
            self?.output.play(Pulse.test(pan: 1))
        }
        log.add("test", text: "vibration \(hapticsOn ? "on" : "off"), \(soundRoute)")
        if !running || alertText.isEmpty {
            alertText = "Test cue: left, then right"
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
                if self?.alertText == "Test cue: left, then right" { self?.alertText = "" }
            }
        }
    }

    /// Plays one sample alert, a different one for each call.
    func testAlert() {
        let pulse = HazardAlert.samples[testIndex % HazardAlert.samples.count]
        testIndex += 1
        output.play(pulse)
        if !running { alertText = "Test: \(pulse.text)" }
    }

    /// Tells the glasses plugin which mode to show: "quiet", "live", "track" or "view".
    func setGlassesMode(_ mode: String) {
        glassesMode = mode
        feed.send("{\"type\":\"mode\",\"mode\":\"\(mode)\"}", kind: "mode")
        if mode == "view" { sensor.requestImages() }
    }

    private func publish(_ image: ImageMessage) {
        if let data = try? encoder.encode(image), let text = String(data: data, encoding: .utf8) {
            feed.send(text, kind: "image")
        }
    }

    // MARK: - Messages from the feed

    // The plugin reports what it shows on the glasses, asks for pictures while
    // it is in picture mode, passes the long press that reads a sign, and
    // passes the request for the silent capture.
    // Other clients send notes.
    private func received(_ text: String) {
        guard let data = text.data(using: .utf8),
              let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = message["type"] as? String else { return }
        switch type {
        case "view":
            sensor.requestImages()
        case "read":
            DispatchQueue.main.async { self.readSign() }
        case "test":
            DispatchQueue.main.async { self.testCue(tell: false) }
        case "sos":
            // The wearer asked on the glasses, with the headband or a touch.
            guard let want = message["want"] as? Bool else { return }
            let by = message["by"] as? String ?? "glasses"
            DispatchQueue.main.async { self.setSOS(want, by: by) }
        case "note":
            guard let note = message["text"] as? String else { return }
            alertLock.lock()
            notes.add(note, time: ProcessInfo.processInfo.systemUptime)
            alertLock.unlock()
            log.add("note_in", text: note)
        case "hud":
            let mode = message["mode"] as? String ?? ""
            let parts = ["left", "mid", "right", "foot"]
                .compactMap { message[$0] as? String }
                .map { $0.replacingOccurrences(of: "\n", with: " ") }
                .filter { !$0.isEmpty }
            DispatchQueue.main.async {
                self.glasses = parts.joined(separator: "   ")
                self.glassesMode = mode
            }
        default:
            break
        }
    }
}
