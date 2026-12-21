import SwiftUI

struct ContentView: View {
    @StateObject private var model = SenseModel()
    @State private var showSettings = false

    var body: some View {
        VStack(spacing: 0) {
            CameraPreview(session: model.sensor.session)
                .overlay { frames }
                .overlay(alignment: .bottom) { readout }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .clipped()
            controls
        }
        .background(Color.black)
        .preferredColorScheme(.dark)
    }

    // MARK: - Frames around the things that the camera found

    private var frames: some View {
        GeometryReader { area in
            // The preview fills its area with the upright camera image, which
            // is 3 wide and 4 high. A part of the image is outside the area.
            let scale = max(area.size.width / 3, area.size.height / 4)
            let image = CGSize(width: 3 * scale, height: 4 * scale)
            let left = (area.size.width - image.width) / 2
            let top = (area.size.height - image.height) / 2
            ForEach(Array((model.frame?.objects ?? []).enumerated()), id: \.offset) { _, object in
                Rectangle()
                    .stroke(object.ttc == nil ? Color.green : Color.red, lineWidth: object.ttc == nil ? 2 : 4)
                    .overlay(alignment: .topLeading) {
                        Text(object.label)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.black)
                            .lineLimit(1)
                            .fixedSize()
                            .padding(.horizontal, 5)
                            .padding(.vertical, 2)
                            .background(Color.green)
                    }
                    .frame(width: object.w * image.width, height: object.h * image.height)
                    .position(x: left + (object.x + object.w / 2) * image.width,
                              y: top + (object.y + object.h / 2) * image.height)
            }
        }
        .allowsHitTesting(false)
    }

    // MARK: - Live numbers on top of the camera image

    private var readout: some View {
        VStack(spacing: 10) {
            HStack(spacing: 8) {
                zone("Left", model.frame?.left)
                zone("Ahead", model.frame?.ahead)
                zone("Right", model.frame?.right)
            }
            HStack(spacing: 8) {
                zone("Drop", model.frame?.drop)
                zone("Step up", model.frame?.step)
                tile("People", "\(model.frame?.people.count ?? 0)")
            }
            if !model.alertText.isEmpty {
                Text("Alert: \(model.alertText)")
                    .font(.footnote.monospaced())
                    .foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if !model.signText.isEmpty {
                Text(model.signText)
                    .font(.footnote.monospaced())
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if !model.glasses.isEmpty {
                Text("Glasses: \(model.glasses)")
                    .font(.footnote.monospaced())
                    .foregroundStyle(.green)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(12)
        .background(.black.opacity(0.55))
    }

    private func zone(_ title: String, _ metres: Double?) -> some View {
        tile(title, metres.map { String(format: "%.1f m", $0) } ?? "clear")
    }

    private func tile(_ title: String, _ value: String) -> some View {
        VStack(spacing: 2) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(value).font(.title3.monospacedDigit().weight(.semibold))
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
        .background(.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
    }

    // MARK: - Controls

    private var controls: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Circle()
                    .fill(model.linkUp ? Color.green : Color.orange)
                    .frame(width: 10, height: 10)
                Text(model.linkUp ? "Feed connected" : "Feed not connected")
                Spacer()
                Text(trackText).foregroundStyle(.secondary)
            }
            .font(.subheadline)

            Text(model.status).font(.footnote).foregroundStyle(.secondary)
            if model.running && !model.linkUp && !model.linkError.isEmpty {
                Text(model.linkError).font(.footnote).foregroundStyle(.orange)
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Glasses show").font(.footnote).foregroundStyle(.secondary)
                Picker("Glasses show", selection: Binding(
                    get: { model.glassesMode },
                    set: { model.setGlassesMode($0) }
                )) {
                    Text("Hazards").tag("quiet")
                    Text("Distances").tag("live")
                    Text("Frames").tag("track")
                    Text("Picture").tag("view")
                }
                .pickerStyle(.segmented)
                .disabled(!model.running || !model.linkUp)
            }

            HStack(spacing: 8) {
                Button(model.running ? "Stop" : "Start") {
                    if model.running { model.stop() } else { model.start() }
                }
                .buttonStyle(.borderedProminent)
                .tint(model.running ? .red : .green)

                Button("Read sign") { model.readSign() }
                    .buttonStyle(.bordered)
                    .disabled(!model.running)
                Spacer()
                Button("Settings") { showSettings = true }
                    .buttonStyle(.bordered)
            }

            // Scenario 04: the touch way to start the silent capture.
            HStack(spacing: 8) {
                Button(model.sosOn ? "Stop SOS" : "Silent SOS") { model.setSOS(!model.sosOn, by: "phone") }
                    .buttonStyle(.bordered)
                    .tint(model.sosOn ? .red : nil)
                    .disabled(!model.running)
                Text(model.sosOn ? "Capture on: \(model.sosPictures) pictures, no sound" : "No capture")
                    .font(.footnote).foregroundStyle(.secondary)
                Spacer()
            }
            .controlSize(.small)

            // Marks for the test: a person who watches presses these.
            HStack(spacing: 8) {
                Text("Mark").font(.footnote).foregroundStyle(.secondary)
                Button("Real hazard") { model.mark(hazard: true) }
                Button("False alarm") { model.mark(hazard: false) }
                Spacer()
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(!model.running)

            Text("Log: \(model.logSummary)").font(.footnote).foregroundStyle(.secondary)
        }
        .padding(16)
        .background(Color(white: 0.09))
        .sheet(isPresented: $showSettings) { settings }
    }

    // MARK: - Settings

    private var settings: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("192.168.1.20:5173", text: $model.host)
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        .keyboardType(.numbersAndPunctuation)
                        #endif
                        .disabled(model.running)
                } header: {
                    Text("Computer address")
                } footer: {
                    Text("The address that npm run qr prints. Select Stop to change it.")
                }

                Section {
                    Toggle("Vibration", isOn: $model.hapticsOn)
                    Toggle("Sound", isOn: $model.soundOn)
                    Picker("Alert for", selection: $model.alertMode) {
                        Text("Critical hazards").tag("critical")
                        Text("Each approach").tag("approach")
                        Text("All hazards").tag("always")
                    }
                    Button("Test cue: left ear, right ear, glasses") { model.testCue() }
                    Button("Test: play the next sample") { model.testAlert() }
                } header: {
                    Text("Hazard alerts from the phone")
                } footer: {
                    Text("\(model.soundRoute)\n\(alertModeText)")
                }

                Section {
                    Toggle("Camera finds things", isOn: $model.cameraAI)
                    Picker("Picture on the glasses", selection: $model.imageKind) {
                        Text("Camera").tag("camera")
                        Text("Depth").tag("depth")
                    }
                    .pickerStyle(.segmented)
                } header: {
                    Text("Camera")
                } footer: {
                    Text("Off: only the LiDAR depth is used. No names, no frames and no vehicle alert. Read sign still uses the camera image, for 1 second. \(modeText)")
                }

                Section {
                    Text(model.logSummary)
                    if let file = model.log.file {
                        ShareLink("Share the log file", item: file)
                    }
                    Button("Clear the log", role: .destructive) { model.clearLog() }
                } header: {
                    Text("Test log")
                } footer: {
                    Text("Each alert with its delay, each hazard that stayed quiet, and your marks. The file stays on this phone until you share it.")
                }

                Section {
                    Button("Find floor again") { model.sensor.relockFloor() }
                        .disabled(!model.running)
                }
            }
            .navigationTitle("Settings")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { showSettings = false }
                }
            }
        }
    }

    private var alertModeText: String {
        switch model.alertMode {
        case "approach": return "A pulse for each hazard that you walk to."
        case "always": return "A pulse for each hazard in range, also while you sit. For tests."
        default: return "A pulse only if you walk to a hazard and contact is 2 seconds away or less. A vehicle on a collision course always gets a pulse."
        }
    }

    private var modeText: String {
        switch model.glassesMode {
        case "view": return "This picture shows on the glasses now."
        case "track": return "The glasses show frames, not a picture. Frames are faster."
        case "": return "No glasses plugin connected."
        default: return "Select Picture above to show this on the glasses."
        }
    }

    private var trackText: String {
        guard let frame = model.frame else { return "" }
        var rate = frame.fps.map { String(format: "%.0f Hz", $0) } ?? ""
        if !model.finderName.isEmpty { rate += "  \(model.finderName)" }
        switch frame.track {
        case "nofloor": return "Floor not found  \(rate)"
        case "limited": return "Tracking limited  \(rate)"
        default: return "LiDAR  \(rate)"
        }
    }
}
