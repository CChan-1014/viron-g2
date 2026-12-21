import ARKit
import SwiftUI
import UIKit
import Vision

/// Reads the LiDAR scanner and the camera through ARKit, and reports a
/// `SenseFrame` 10 times a second.
///
/// ARKit runs only while this app is in front. Start the plugin in the Even app
/// first, then switch to this app and leave it open.
///
/// The phone must be upright (portrait), with the back camera pointing ahead.
final class ARSensor: NSObject, ARSessionDelegate {
    let session = ARSession()
    var onFrame: ((SenseFrame) -> Void)?      // called on the sensor queue
    var onStatus: ((String) -> Void)?
    var onImage: ((ImageMessage) -> Void)?    // called on the sensor queue
    var onFinder: ((String) -> Void)?         // "YOLOv3" or "Vision", after the first search
    var onSign: ((SignReader.Sign?) -> Void)? // the sign that was read, or nil (sensor queue)
    var onCapture: ((Int) -> Void)?           // pictures saved in this capture (capture queue)

    private let analyzer = DepthAnalyzer()
    private let queue = DispatchQueue(label: "viron.sensor", qos: .userInitiated)
    private let interval: TimeInterval = 0.1  // 10 frames a second
    private var lastSent: TimeInterval = 0
    private var frameCount = 0
    private var rateStart: TimeInterval = 0
    private var rateCount = 0
    private var rate: Double?
    private var people: [Person] = []
    private var imageKind = "camera"
    private var imageWantedUntil: TimeInterval = 0

    // Things in view. Vision is slow, so it runs on its own queue. Its result
    // goes to the tracker, which holds each thing at its place in the room.
    // For every camera frame, the tracker says where each thing is now.
    // The finder loads the detector model, which takes a moment. It is made
    // on its queue with the first search, not when the app starts.
    private lazy var finder = ObjectFinder()
    private var finderReported = false
    private let tracker = ObjectTracker()
    private var motion = MotionTracker()
    private let finderQueue = DispatchQueue(label: "viron.objects", qos: .userInitiated)
    private var finding = false
    private var cameraAI = true     // false: no search in the camera image

    // Sign reading: camera images go to the text reader only for 1 second
    // after the wearer asks for it.
    private let readerQueue = DispatchQueue(label: "viron.reader", qos: .userInitiated)
    private var readPending = false
    private var readUntil: TimeInterval = 0
    private var readingNow = false

    // Silent capture (scenario 04): one camera picture a second goes to a
    // folder on the phone, only while the wearer has it switched on.
    static let captureLimit = 900             // pictures: 15 minutes
    private let captureQueue = DispatchQueue(label: "viron.capture", qos: .utility)
    private let captureContext = CIContext()
    private var captureFolder: URL?
    private var captureCount = 0
    private var lastCapture: TimeInterval = 0

    static var isSupported: Bool {
        ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth)
    }

    override init() {
        super.init()
        session.delegate = self
        session.delegateQueue = queue
    }

    func start() {
        guard Self.isSupported else {
            onStatus?("This device has no LiDAR scanner")
            return
        }
        let config = ARWorldTrackingConfiguration()
        config.worldAlignment = .gravity
        config.frameSemantics = .sceneDepth
        queue.async {
            self.analyzer.resetFloor()
            self.people = []
            self.tracker.reset()
            self.motion.reset()
            self.rate = nil
            self.rateCount = 0
        }
        session.run(config, options: [.resetTracking, .removeExistingAnchors])
        DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = true }
        onStatus?("Starting. Tilt the phone a little down, so that it sees the floor.")
    }

    func stop() {
        session.pause()
        DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = false }
    }

    func relockFloor() {
        queue.async { self.analyzer.resetFloor() }
    }

    /// Which picture the glasses get in picture mode: "camera" or "depth".
    func setImageKind(_ kind: String) {
        queue.async { self.imageKind = kind }
    }

    /// False: only the depth image is used. The camera image is not searched
    /// for things or people.
    func setCameraAI(_ on: Bool) {
        queue.async {
            self.cameraAI = on
            if !on {
                self.people = []
                self.tracker.reset()
            }
        }
    }

    /// A folder: save one camera picture a second there. nil: stop.
    func setCapture(_ folder: URL?) {
        queue.async {
            self.captureFolder = folder
            self.captureCount = 0
            self.lastCapture = 0
        }
    }

    /// Reads the text of a sign from the camera images of the next second.
    /// The result comes through `onSign`.
    func readSign() {
        queue.async {
            self.readPending = true
            self.readUntil = ProcessInfo.processInfo.systemUptime + SignReader.window
        }
    }

    /// The plugin asks for pictures while it is in picture mode. Each request
    /// is good for 3 seconds, so pictures stop when the plugin goes away.
    func requestImages() {
        queue.async { self.imageWantedUntil = ProcessInfo.processInfo.systemUptime + 3 }
    }

    // MARK: - ARSessionDelegate

    func session(_ session: ARSession, didUpdate frame: ARFrame) {
        // The camera gives 60 frames a second. Use 10.
        guard frame.timestamp - lastSent >= interval - 0.005,
              let depthData = frame.sceneDepth else { return }
        lastSent = frame.timestamp

        if let folder = captureFolder, captureCount < Self.captureLimit, frame.timestamp - lastCapture >= 1 {
            lastCapture = frame.timestamp
            captureCount += 1
            let number = captureCount
            let image = frame.capturedImage
            captureQueue.async { [weak self] in
                guard let self else { return }
                // The phone is upright, and the camera image is on its side.
                let picture = CIImage(cvPixelBuffer: image).oriented(.right)
                    .transformed(by: CGAffineTransform(scaleX: 0.5, y: 0.5))
                guard let space = CGColorSpace(name: CGColorSpace.sRGB),
                      let data = self.captureContext.jpegRepresentation(of: picture, colorSpace: space) else { return }
                let file = folder.appendingPathComponent(String(format: "%04d.jpg", number))
                if (try? data.write(to: file)) != nil { self.onCapture?(number) }
            }
        }

        let depth = depthData.depthMap
        guard CVPixelBufferGetPixelFormatType(depth) == kCVPixelFormatType_DepthFloat32 else { return }
        CVPixelBufferLockBaseAddress(depth, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(depth, .readOnly) }
        guard let depthBase = CVPixelBufferGetBaseAddress(depth) else { return }

        let confidence = depthData.confidenceMap
        if let confidence { CVPixelBufferLockBaseAddress(confidence, .readOnly) }
        defer { if let confidence { CVPixelBufferUnlockBaseAddress(confidence, .readOnly) } }
        var confidencePointer: UnsafePointer<UInt8>?
        var confidenceStride = 0
        if let confidence, let base = CVPixelBufferGetBaseAddress(confidence) {
            confidencePointer = UnsafePointer(base.assumingMemoryBound(to: UInt8.self))
            confidenceStride = CVPixelBufferGetBytesPerRow(confidence)
        }

        // The intrinsics are for the full camera image. Scale them to the
        // depth image, which is smaller (256 x 192).
        let width = CVPixelBufferGetWidth(depth)
        let height = CVPixelBufferGetHeight(depth)
        let k = frame.camera.intrinsics
        let sx = Float(width) / Float(frame.camera.imageResolution.width)
        let sy = Float(height) / Float(frame.camera.imageResolution.height)
        let input = DepthInput(
            depth: UnsafePointer(depthBase.assumingMemoryBound(to: Float32.self)),
            width: width,
            height: height,
            rowStride: CVPixelBufferGetBytesPerRow(depth) / MemoryLayout<Float32>.size,
            confidence: confidencePointer,
            confidenceRowStride: confidenceStride,
            fx: k[0][0] * sx,
            fy: k[1][1] * sy,
            cx: k[2][0] * sx,
            cy: k[2][1] * sy,
            cameraToWorld: frame.camera.transform
        )

        var zones = analyzer.analyze(input)

        var track = "normal"
        var moved: Double?
        if case .normal = frame.camera.trackingState {
            if !zones.floorLocked { track = "nofloor" }
            // How far the phone moved over the ground: tells if the wearer walks.
            let place = frame.camera.transform.columns.3
            moved = motion.feed(x: Double(place.x), z: Double(place.z), time: frame.timestamp)
        } else {
            // Without good tracking the heights are not reliable.
            track = "limited"
            zones.drop = nil
            zones.step = nil
            motion.reset()
        }

        // Sign reading, for 1 second after the trigger. One image at a time.
        if readPending, !readingNow {
            if frame.timestamp <= readUntil {
                readingNow = true
                let image = frame.capturedImage
                readerQueue.async { [weak self] in
                    let sign = SignReader.readSign(image)
                    self?.queue.async {
                        guard let self else { return }
                        self.readingNow = false
                        guard self.readPending, let sign else { return }
                        self.readPending = false
                        self.onSign?(sign)
                    }
                }
            } else {
                // The second is over, and no image had text.
                readPending = false
                onSign?(nil)
            }
        }

        // People detection is slower than depth. Do it on every 3rd frame.
        frameCount += 1
        if cameraAI, frameCount % 3 == 0 {
            people = findPeople(in: frame.capturedImage, input: input)
        }

        // Things in view: search 5 times a second, and never 2 searches at
        // one time. The search keeps the depth image and the camera of its
        // frame, because the tracker needs them with the result. The rate is
        // for the collision check of vehicles, which needs some results in
        // one second.
        if cameraAI, frameCount % 2 == 1, !finding {
            finding = true
            let image = frame.capturedImage
            let stamp = frame.timestamp
            var then = input
            finderQueue.async { [weak self] in
                guard let self else { return }
                let result = self.finder.find(in: image)
                if !self.finderReported {
                    self.finderReported = true
                    self.onFinder?(self.finder.usesDetector ? "YOLOv3" : "Vision")
                }
                self.queue.async {
                    CVPixelBufferLockBaseAddress(depth, .readOnly)
                    if let base = CVPixelBufferGetBaseAddress(depth) {
                        then.depth = UnsafePointer(base.assumingMemoryBound(to: Float32.self))
                        then.confidence = nil
                        self.tracker.update(result, input: then, time: stamp)
                    }
                    CVPixelBufferUnlockBaseAddress(depth, .readOnly)
                    self.finding = false
                }
            }
        }
        let objects = tracker.frames(for: input).map { item -> SeenObject in
            let d = ObjectFinder.distance(to: item.box, in: input, maxRange: analyzer.settings.maxRange)
            return SeenObject(
                id: item.id,
                name: item.name,
                d: d.map { (Double($0) * 10).rounded() / 10 },
                x: (Double(item.box.minX) * 1000).rounded() / 1000,
                y: (Double(item.box.minY) * 1000).rounded() / 1000,
                w: (Double(item.box.width) * 1000).rounded() / 1000,
                h: (Double(item.box.height) * 1000).rounded() / 1000,
                ttc: item.ttc.map { ($0 * 10).rounded() / 10 })
        }

        // Frame rate, measured over one second.
        rateCount += 1
        if frame.timestamp - rateStart >= 1 {
            if rateStart > 0 { rate = Double(rateCount) / (frame.timestamp - rateStart) }
            rateStart = frame.timestamp
            rateCount = 0
        }

        // Capture time on the wall clock. The frame timestamp counts from boot.
        let age = ProcessInfo.processInfo.systemUptime - frame.timestamp
        let captured = Date().timeIntervalSince1970 - age

        onFrame?(SenseFrame(
            t: (captured * 1000).rounded(),
            range: Double(analyzer.settings.maxRange),
            ahead: SenseFrame.metres(zones.ahead),
            left: SenseFrame.metres(zones.left),
            right: SenseFrame.metres(zones.right),
            drop: SenseFrame.metres(zones.drop),
            step: SenseFrame.metres(zones.step),
            people: people,
            objects: objects,
            fps: rate.map { ($0 * 10).rounded() / 10 },
            track: track,
            moved: moved.map { ($0 * 100).rounded() / 100 }
        ))

        // Picture for the glasses: 2 a second, and only while the plugin asks.
        if frameCount % 5 == 0, frame.timestamp < imageWantedUntil {
            sendImage(frame: frame, input: input, objects: objects, time: captured)
        }
    }

    private func sendImage(frame: ARFrame, input: DepthInput, objects: [SeenObject], time: TimeInterval) {
        var pixels: [UInt8]?
        if imageKind == "depth" {
            pixels = GlassesImage.depth(input, maxRange: analyzer.settings.maxRange)
        } else {
            // Plane 0 of the camera image is the brightness.
            let image = frame.capturedImage
            guard CVPixelBufferGetPlaneCount(image) >= 1 else { return }
            CVPixelBufferLockBaseAddress(image, .readOnly)
            defer { CVPixelBufferUnlockBaseAddress(image, .readOnly) }
            guard let base = CVPixelBufferGetBaseAddressOfPlane(image, 0) else { return }
            pixels = GlassesImage.camera(
                luma: UnsafePointer(base.assumingMemoryBound(to: UInt8.self)),
                width: CVPixelBufferGetWidthOfPlane(image, 0),
                height: CVPixelBufferGetHeightOfPlane(image, 0),
                rowStride: CVPixelBufferGetBytesPerRowOfPlane(image, 0))
        }
        guard var pixels else { return }
        // The depth image and the camera image show the same view, so one
        // set of frames is correct for the two pictures.
        GlassesImage.mark(&pixels, objects: objects,
                          band: GlassesImage.band(sensorWidth: input.width, sensorHeight: input.height))
        guard let png = GlassesImage.png(pixels) else { return }
        onImage?(ImageMessage(t: (time * 1000).rounded(), kind: imageKind,
                              w: GlassesImage.width, h: GlassesImage.height,
                              png: png.base64EncodedString()))
    }

    func session(_ session: ARSession, cameraDidChangeTrackingState camera: ARCamera) {
        switch camera.trackingState {
        case .normal:
            onStatus?("Running")
        case .notAvailable:
            onStatus?("Tracking not available")
        case .limited(let reason):
            switch reason {
            case .initializing: onStatus?("Starting: move the phone a little")
            case .excessiveMotion: onStatus?("Tracking limited: too much motion")
            case .insufficientFeatures: onStatus?("Tracking limited: too dark or too plain")
            case .relocalizing: onStatus?("Tracking limited: finding position again")
            @unknown default: onStatus?("Tracking limited")
            }
        }
    }

    func sessionWasInterrupted(_ session: ARSession) {
        onStatus?("Paused: this app must stay in front")
    }

    func sessionInterruptionEnded(_ session: ARSession) {
        analyzer.resetFloor()
        onStatus?("Running")
    }

    func session(_ session: ARSession, didFailWithError error: Error) {
        onStatus?("Sensor error: \(error.localizedDescription)")
    }

    // MARK: - Camera: people

    /// Finds people in the camera image with the Vision framework, and reads
    /// the distance of each person from the depth image.
    private func findPeople(in image: CVPixelBuffer, input: DepthInput) -> [Person] {
        let request = VNDetectHumanRectanglesRequest()
        request.upperBodyOnly = false
        // The sensor image is landscape. `.right` tells Vision that the phone is upright.
        let handler = VNImageRequestHandler(cvPixelBuffer: image, orientation: .right, options: [:])
        do {
            try handler.perform([request])
        } catch {
            return []
        }
        var found: [Person] = []
        for box in request.results ?? [] {
            // Vision gives the box in the upright image, with the origin at the
            // bottom left. Convert the box centre to the sensor image:
            //   sensor x runs from the top of the upright image to the bottom,
            //   sensor y runs from the right of the upright image to the left.
            let u = Float(box.boundingBox.midX)
            let v = Float(box.boundingBox.midY)
            let px = Int((1 - v) * Float(input.width))
            let py = Int((1 - u) * Float(input.height))
            guard px >= 0, px < input.width, py >= 0, py < input.height,
                  let place = analyzer.locate(pixelX: px, pixelY: py, in: input) else { continue }
            let half = analyzer.settings.corridorHalfWidth
            let side = abs(place.lateral) <= half ? "C" : (place.lateral < 0 ? "L" : "R")
            found.append(Person(d: SenseFrame.metres(place.forward) ?? 0, side: side))
        }
        return Array(found.sorted { $0.d < $1.d }.prefix(3))
    }
}

/// Shows the camera image of the AR session, to help aim the phone.
struct CameraPreview: UIViewRepresentable {
    let session: ARSession

    func makeUIView(context: Context) -> ARSCNView {
        let view = ARSCNView()
        view.session = session
        view.automaticallyUpdatesLighting = false
        view.rendersContinuously = false
        return view
    }

    func updateUIView(_ view: ARSCNView, context: Context) {}
}
