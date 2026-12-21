// Stand-in for ARSensor.swift, which needs ARKit and so does not compile on a
// Mac. Lets the other files be type-checked without Xcode. Not part of the app.
import SwiftUI

final class FakeSession {}

final class ARSensor {
    let session = FakeSession()
    var onFrame: ((SenseFrame) -> Void)?
    var onStatus: ((String) -> Void)?
    var onImage: ((ImageMessage) -> Void)?
    var onFinder: ((String) -> Void)?
    var onSign: ((SignReader.Sign?) -> Void)?
    var onCapture: ((Int) -> Void)?
    func start() {}
    func stop() {}
    func relockFloor() {}
    func setImageKind(_ kind: String) {}
    func requestImages() {}
    func setCameraAI(_ on: Bool) {}
    func readSign() {}
    func setCapture(_ folder: URL?) {}
}

// Stand-in for AlertOutput.swift, which needs the audio session and the haptic
// engine of iOS.
final class AlertOutput {
    var onRoute: ((String, Bool) -> Void)?
    func speak(_ text: String) {}
    func set(haptics: Bool, sound: Bool) {}
    func play(_ pulse: Pulse) {}
    func stop() {}
}

struct CameraPreview: View {
    let session: FakeSession
    var body: some View { Color.black }
}
