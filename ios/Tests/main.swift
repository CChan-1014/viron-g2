// Test for DepthAnalyzer and FeedClient on a Mac, without Xcode and without a
// phone. Makes depth images of simple scenes by ray casting, with the same
// camera model that ARKit uses, and checks the zone distances.
//
//   sh Tests/run.sh                 checks the scenes
//   sh Tests/run.sh localhost:5173  also walks to a kerb and sends the frames
//                                   to the relay, so that the glasses show them
//   sh Tests/run.sh objects photo.jpg out.png
//                                   finds the things in a photo with Vision
import CoreGraphics
import CoreText
import CoreVideo
import Foundation
import ImageIO
import simd

// MARK: - Scene

struct Box {
    var minP: SIMD3<Float>
    var maxP: SIMD3<Float>
    func contains(_ p: SIMD3<Float>) -> Bool {
        p.x >= minP.x && p.x <= maxP.x && p.y >= minP.y && p.y <= maxP.y && p.z >= minP.z && p.z <= maxP.z
    }
}

/// The wearer walks along -Z. The ground is at height 0 up to `kerbZ`, and at
/// `kerbHeight` beyond it (negative: kerb down, positive: kerb up).
struct Scene {
    var boxes: [Box] = []
    var kerbZ: Float = -1000
    var kerbHeight: Float = 0
    func solid(_ p: SIMD3<Float>) -> Bool {
        if p.y < (p.z < kerbZ ? kerbHeight : 0) { return true }
        for b in boxes where b.contains(p) { return true }
        return false
    }
}

// MARK: - Camera

let W = 256, H = 192
let FX: Float = 200, FY: Float = 200, CX: Float = 128, CY: Float = 96

/// ARKit camera transform for a phone at `position` that looks along -Z, pitched
/// down by `pitch` radians. Portrait: the long side of the sensor is vertical.
func cameraTransform(position: SIMD3<Float>, pitch: Float, portrait: Bool) -> simd_float4x4 {
    // Camera axes in the world for a level camera.
    let x: SIMD3<Float> = portrait ? [0, -1, 0] : [1, 0, 0]
    let y: SIMD3<Float> = portrait ? [1, 0, 0] : [0, 1, 0]
    let z: SIMD3<Float> = [0, 0, 1]
    let tilt = simd_float3x3(simd_quatf(angle: -pitch, axis: [1, 0, 0]))
    let rx = tilt * x, ry = tilt * y, rz = tilt * z
    return simd_float4x4(columns: (
        SIMD4(rx.x, rx.y, rx.z, 0), SIMD4(ry.x, ry.y, ry.z, 0), SIMD4(rz.x, rz.y, rz.z, 0),
        SIMD4(position.x, position.y, position.z, 1)))
}

/// Depth image of the scene: for each pixel, the distance along the camera axis
/// to the first solid point. 0 where nothing is hit within 6 m.
func render(_ scene: Scene, _ T: simd_float4x4) -> [Float32] {
    var out = [Float32](repeating: 0, count: W * H)
    let origin = SIMD3<Float>(T.columns.3.x, T.columns.3.y, T.columns.3.z)
    for py in 0..<H {
        for px in 0..<W {
            let dirCam = SIMD4<Float>((Float(px) + 0.5 - CX) / FX, -(Float(py) + 0.5 - CY) / FY, -1, 0)
            let d4 = T * dirCam
            let dir = SIMD3<Float>(d4.x, d4.y, d4.z)
            var d: Float = 0.2
            while d < 6 {
                if scene.solid(origin + dir * d) { out[py * W + px] = d; break }
                d += 0.01
            }
        }
    }
    return out
}

func zones(_ analyzer: DepthAnalyzer, _ scene: Scene, _ T: simd_float4x4) -> Zones {
    let image = render(scene, T)
    return image.withUnsafeBufferPointer { buffer in
        analyzer.analyze(DepthInput(depth: buffer.baseAddress!, width: W, height: H, rowStride: W,
                                    confidence: nil, confidenceRowStride: 0,
                                    fx: FX, fy: FY, cx: CX, cy: CY, cameraToWorld: T))
    }
}

// MARK: - Checks

var failures = 0
func show(_ v: Float?) -> String { v.map { String(format: "%.2f", $0) } ?? "nil" }
func check(_ name: String, _ value: Float?, near expected: Float?, tolerance: Float = 0.15) {
    let ok: Bool
    if let expected { ok = value.map { abs($0 - expected) <= tolerance } ?? false } else { ok = value == nil }
    if !ok { failures += 1 }
    print("  \(ok ? "ok  " : "FAIL") \(name): \(show(value)) (expected \(show(expected)))")
}

/// Two frames of one static scene: the first finds the floor, the second measures.
func measure(_ scene: Scene, portrait: Bool = true, pitch: Float = 0.26, height: Float = 1.3) -> Zones {
    let analyzer = DepthAnalyzer()
    let T = cameraTransform(position: [0, height, 0], pitch: pitch, portrait: portrait)
    _ = zones(analyzer, scene, T)
    return zones(analyzer, scene, T)
}

print("1. Flat floor, nothing in the way")
var z = measure(Scene())
check("floor found, camera height", z.cameraHeight, near: 1.3, tolerance: 0.04)
check("ahead", z.ahead, near: nil); check("left", z.left, near: nil); check("right", z.right, near: nil)
check("drop", z.drop, near: nil); check("step", z.step, near: nil)

print("2. Box 2.0 m ahead (0.5 m wide, 1 m high)")
z = measure(Scene(boxes: [Box(minP: [-0.25, 0, -2.5], maxP: [0.25, 1.0, -2.0])]))
check("ahead", z.ahead, near: 2.0); check("left", z.left, near: nil); check("right", z.right, near: nil)
check("drop", z.drop, near: nil); check("step", z.step, near: nil)

print("3. Same box, phone held in landscape (the result must not change)")
z = measure(Scene(boxes: [Box(minP: [-0.25, 0, -2.5], maxP: [0.25, 1.0, -2.0])]), portrait: false)
check("ahead", z.ahead, near: 2.0); check("drop", z.drop, near: nil); check("step", z.step, near: nil)

print("4. Pole ahead on the left (0.8 m to the left, 1.8 m ahead)")
z = measure(Scene(boxes: [Box(minP: [-0.9, 0, -1.95], maxP: [-0.7, 1.8, -1.8])]))
check("left", z.left, near: 1.8); check("ahead", z.ahead, near: nil); check("right", z.right, near: nil)

print("5. Kerb down 15 cm, edge 2.5 m ahead")
z = measure(Scene(kerbZ: -2.5, kerbHeight: -0.15))
// From 1.3 m up, the edge hides the first 0.3 m of the road.
check("drop", z.drop, near: 2.8, tolerance: 0.25); check("ahead", z.ahead, near: nil); check("step", z.step, near: nil)

print("6. Kerb up 15 cm, edge 2.0 m ahead")
z = measure(Scene(kerbZ: -2.0, kerbHeight: 0.15))
check("step", z.step, near: 2.0); check("ahead", z.ahead, near: nil); check("drop", z.drop, near: nil)

print("7. Low thing on the floor (10 cm high) is a step, not an obstacle")
z = measure(Scene(boxes: [Box(minP: [-0.3, 0, -2.2], maxP: [0.3, 0.10, -1.6])]))
check("step", z.step, near: 1.6); check("ahead", z.ahead, near: nil)

print("8. Phone mounted lower (1.0 m) and upright (no tilt): box at 3.0 m")
z = measure(Scene(boxes: [Box(minP: [-0.25, 0, -3.5], maxP: [0.25, 1.2, -3.0])]), pitch: 0.0, height: 1.0)
check("camera height", z.cameraHeight, near: 1.0, tolerance: 0.04)
check("ahead", z.ahead, near: 3.0); check("drop", z.drop, near: nil); check("step", z.step, near: nil)

// MARK: - Walk to a kerb, and step down

print("9. Walk at 1.3 m/s to a kerb down (edge 4 m ahead), step down, walk on")
let kerb = Scene(kerbZ: -4.0, kerbHeight: -0.15)
let walker = DepthAnalyzer()
var frames: [SenseFrame] = []
var firstDrop: Float?
var lastDropBeforeEdge: Float?
var falseAfter = 0
for i in 0..<60 {
    let time = Float(i) * 0.1
    let zPos = -1.3 * time
    let ground: Float = zPos < -4.0 ? -0.15 : 0
    let T = cameraTransform(position: [0, 1.3 + ground, zPos], pitch: 0.26, portrait: true)
    let r = zones(walker, kerb, T)
    let toEdge = 4.0 + zPos
    if let d = r.drop, toEdge > 0 {
        if firstDrop == nil { firstDrop = toEdge }
        lastDropBeforeEdge = d
    }
    if toEdge < -2.0, r.drop != nil || r.step != nil || r.ahead != nil { falseAfter += 1 }
    frames.append(SenseFrame(t: 0, src: "mac-test", range: 5, ahead: SenseFrame.metres(r.ahead),
                             left: SenseFrame.metres(r.left), right: SenseFrame.metres(r.right),
                             drop: SenseFrame.metres(r.drop), step: SenseFrame.metres(r.step),
                             people: [], fps: 10, track: r.floorLocked ? "normal" : "nofloor"))
    if i % 5 == 0 {
        print(String(format: "     t %.1f s  edge in %5.2f m   drop %@  step %@  ahead %@",
                     time, toEdge, show(r.drop), show(r.step), show(r.ahead)))
    }
}
check("drop first reported when the edge is this far", firstDrop, near: 3.0, tolerance: 0.6)
let quiet = falseAfter == 0
if !quiet { failures += 1 }
print("  \(quiet ? "ok  " : "FAIL") no alert 2 m after the step down (\(falseAfter) frames with one)")

// MARK: - Send the walk through the relay

if CommandLine.arguments.count == 2 {
    let host = CommandLine.arguments[1]
    print("10. Sending the walk to ws://\(host)/feed")
    let feed = FeedClient()
    let opened = DispatchSemaphore(value: 0)
    feed.onOpen = { up in if up { opened.signal() } }
    var heard: [String] = []
    let lock = NSLock()
    feed.onText = { text in
        guard text.contains("\"hud\""), let data = text.data(using: .utf8),
              let m = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let mid = m["mid"] as? String else { return }
        lock.lock(); heard.append(mid.replacingOccurrences(of: "\n", with: " ")); lock.unlock()
    }
    feed.connect(to: URL(string: "ws://\(host)/feed?role=sensor")!)
    if opened.wait(timeout: .now() + 5) == .timedOut {
        print("  FAIL could not connect"); failures += 1
    } else {
        let encoder = JSONEncoder()
        for var frame in frames {
            frame.t = (Date().timeIntervalSince1970 * 1000).rounded()
            feed.send(String(data: try! encoder.encode(frame), encoding: .utf8)!)
            Thread.sleep(forTimeInterval: 0.1)
        }
        Thread.sleep(forTimeInterval: 0.5)
        lock.lock(); let shown = heard; lock.unlock()
        var unique: [String] = []
        for s in shown where unique.last != s { unique.append(s) }
        print("     the plugin showed: \(unique.map { $0.isEmpty ? "(empty)" : $0 }.joined(separator: " | "))")
        let ok = shown.contains { $0.hasPrefix("▼ DROP") }
        if !ok { failures += 1 }
        print("  \(ok ? "ok  " : "FAIL") the plugin showed the drop")
    }
    feed.disconnect()
}

// MARK: - Picture for the glasses

// sh Tests/run.sh <relay-host:port> picture <file.png>
// Makes the depth picture of a scene (box ahead, pole on the left), saves it,
// and sends it to the relay for 6 seconds with matching sense frames.
if CommandLine.arguments.count > 3, CommandLine.arguments[2] == "picture" {
    print("11. Depth picture of a scene: box 2 m ahead, pole on the left")
    let scene = Scene(boxes: [Box(minP: [-0.25, 0, -2.5], maxP: [0.25, 1.0, -2.0]),
                              Box(minP: [-0.95, 0, -1.95], maxP: [-0.75, 1.8, -1.8])])
    let T = cameraTransform(position: [0, 1.3, 0], pitch: 0.26, portrait: true)
    let depthImage = render(scene, T)
    let pixels = depthImage.withUnsafeBufferPointer { buffer in
        GlassesImage.depth(DepthInput(depth: buffer.baseAddress!, width: W, height: H, rowStride: W,
                                      confidence: nil, confidenceRowStride: 0,
                                      fx: FX, fy: FY, cx: CX, cy: CY, cameraToWorld: T), maxRange: 5)
    }
    if let png = GlassesImage.png(pixels) {
        try? png.write(to: URL(fileURLWithPath: CommandLine.arguments[3]))
        print("     PNG: \(png.count) bytes")
        let feed = FeedClient()
        let opened = DispatchSemaphore(value: 0)
        feed.onOpen = { up in if up { opened.signal() } }
        feed.connect(to: URL(string: "ws://\(CommandLine.arguments[1])/feed?role=sensor")!)
        if opened.wait(timeout: .now() + 5) == .timedOut {
            print("  FAIL could not connect"); failures += 1
        } else {
            let encoder = JSONEncoder()
            for i in 0..<60 {
                let now = (Date().timeIntervalSince1970 * 1000).rounded()
                let frame = SenseFrame(t: now, src: "mac-test", range: 5, ahead: 2.0, left: 1.8, people: [], fps: 10, track: "normal")
                feed.send(String(data: try! encoder.encode(frame), encoding: .utf8)!)
                if i % 5 == 0 {
                    let message = ImageMessage(t: now, kind: "depth", w: GlassesImage.width, h: GlassesImage.height,
                                               png: png.base64EncodedString())
                    feed.send(String(data: try! encoder.encode(message), encoding: .utf8)!, kind: "image")
                }
                Thread.sleep(forTimeInterval: 0.1)
            }
            print("  ok   sent")
        }
        feed.disconnect()
    } else {
        print("  FAIL no PNG"); failures += 1
    }
}

// MARK: - Things in view: names and distance

func expect(_ name: String, _ ok: Bool, _ detail: String = "") {
    if !ok { failures += 1 }
    print("  \(ok ? "ok  " : "FAIL") \(name)\(detail.isEmpty ? "" : "  (\(detail))")")
}

/// Depth image where the part inside `box` (upright image, origin top left)
/// is at `near` metres, and the other parts are at `far` metres.
func depthWithBox(_ box: CGRect, near: Float, far: Float) -> [Float32] {
    var image = [Float32](repeating: far, count: W * H)
    for py in 0..<H {
        for px in 0..<W {
            let u = 1 - (CGFloat(py) + 0.5) / CGFloat(H)
            let v = (CGFloat(px) + 0.5) / CGFloat(W)
            if box.contains(CGPoint(x: u, y: v)) { image[py * W + px] = near }
        }
    }
    return image
}

func distance(to box: CGRect, in image: [Float32]) -> Float? {
    image.withUnsafeBufferPointer { buffer in
        ObjectFinder.distance(
            to: box,
            in: DepthInput(depth: buffer.baseAddress!, width: W, height: H, rowStride: W,
                           confidence: nil, confidenceRowStride: 0,
                           fx: FX, fy: FY, cx: CX, cy: CY, cameraToWorld: matrix_identity_float4x4),
            maxRange: 5)
    }
}

print("12. Things in view: names and distance")
expect("exact name wins over group name",
       ObjectFinder.name(from: [("furniture", 0.9), ("chair", 0.8)]) == "Chair")
expect("group name if there is no exact name",
       ObjectFinder.name(from: [("interior_room", 0.9), ("furniture", 0.6), ("chair", 0.1)]) == "Furniture")
expect("the more exact group wins",
       ObjectFinder.name(from: [("machine", 0.71), ("consumer_electronics", 0.71)]) == "Device")
expect("person", ObjectFinder.name(from: [("adult", 0.7), ("clothing", 0.6)]) == "Person")
expect("no name for a scene", ObjectFinder.name(from: [("structure", 0.5), ("chair", 0.1)]) == nil)
expect("name text", ObjectFinder.pretty("computer_monitor") == "Computer monitor" && ObjectFinder.pretty("chair_other") == "Chair")
let thing = CGRect(x: 0.4, y: 0.4, width: 0.2, height: 0.2)
let thingDepth = depthWithBox(thing, near: 1.5, far: 3.0)
check("distance to a thing in the middle", distance(to: thing, in: thingDepth), near: 1.5, tolerance: 0.05)
check("distance to the wall on the left", distance(to: CGRect(x: 0.05, y: 0.4, width: 0.2, height: 0.2), in: thingDepth),
      near: 3.2, tolerance: 0.25)
let low = CGRect(x: 0.6, y: 0.7, width: 0.3, height: 0.2)
check("distance to a thing low on the right", distance(to: low, in: depthWithBox(low, near: 1.0, far: 4.0)),
      near: 1.1, tolerance: 0.12)

// MARK: - Tracker: the frame follows the thing while the camera moves

/// Frame of the test box in the upright image, found from the depth image:
/// all pixels that show a point inside the box.
func truthFrame(_ image: [Float32], _ T: simd_float4x4, lowX: Float, highX: Float) -> CGRect? {
    var minU: CGFloat = 2, maxU: CGFloat = -1, minV: CGFloat = 2, maxV: CGFloat = -1
    for py in 0..<H {
        for px in 0..<W {
            let d = image[py * W + px]
            if !(d > 0.1) { continue }
            let p = T * SIMD4<Float>((Float(px) + 0.5 - CX) / FX * d, -(Float(py) + 0.5 - CY) / FY * d, -d, 1)
            guard p.x > lowX - 0.02, p.x < highX + 0.02, p.y > 0.05, p.y < 1.02, p.z > -2.52, p.z < -1.98 else { continue }
            let u = 1 - (CGFloat(py) + 0.5) / CGFloat(H), v = (CGFloat(px) + 0.5) / CGFloat(W)
            minU = min(minU, u); maxU = max(maxU, u); minV = min(minV, v); maxV = max(maxV, v)
        }
    }
    return maxU > minU ? CGRect(x: minU, y: minV, width: maxU - minU, height: maxV - minV) : nil
}

func input(_ buffer: UnsafeBufferPointer<Float32>, _ T: simd_float4x4) -> DepthInput {
    DepthInput(depth: buffer.baseAddress!, width: W, height: H, rowStride: W, confidence: nil, confidenceRowStride: 0,
               fx: FX, fy: FY, cx: CX, cy: CY, cameraToWorld: T)
}

print("13. Tracker: the frame follows a box while the camera moves")
do {
    let scene = Scene(boxes: [Box(minP: [-0.25, 0, -2.5], maxP: [0.25, 1.0, -2.0])])
    let poseA = cameraTransform(position: [0, 1.3, 0], pitch: 0.26, portrait: true)
    // Second pose: 0.35 m to the side, 0.2 m nearer, turned 9 degrees.
    let yaw: Float = -0.16
    let turn = simd_float4x4(SIMD4<Float>(cos(yaw), 0, -sin(yaw), 0), SIMD4<Float>(0, 1, 0, 0),
                             SIMD4<Float>(sin(yaw), 0, cos(yaw), 0), SIMD4<Float>(0, 0, 0, 1))
    var poseB = cameraTransform(position: [0, 1.3, 0], pitch: 0.26, portrait: true)
    poseB = turn * poseB
    poseB.columns.3 = SIMD4<Float>(0.35, 1.3, -0.2, 1)
    let imageA = render(scene, poseA), imageB = render(scene, poseB)
    if let truthA = truthFrame(imageA, poseA, lowX: -0.25, highX: 0.25),
       let truthB = truthFrame(imageB, poseB, lowX: -0.25, highX: 0.25) {
        let tracker = ObjectTracker()
        imageA.withUnsafeBufferPointer {
            tracker.update([ObjectFinder.Found(name: "Box", box: truthA)], input: input($0, poseA), time: 0)
        }
        let same = imageA.withUnsafeBufferPointer { tracker.frames(for: input($0, poseA)) }
        let moved = imageB.withUnsafeBufferPointer { tracker.frames(for: input($0, poseB)) }
        let shift = hypot(truthB.midX - truthA.midX, truthB.midY - truthA.midY)
        expect("the test moves the box in the image", shift > 0.1, String(format: "%.2f of the image", shift))
        if let a = same.first, let b = moved.first {
            let errorA = hypot(a.box.midX - truthA.midX, a.box.midY - truthA.midY)
            let errorB = hypot(b.box.midX - truthB.midX, b.box.midY - truthB.midY)
            expect("same camera: frame stays on the box", errorA < 0.02, String(format: "off by %.3f", errorA))
            expect("moved camera: frame is on the box", errorB < 0.05, String(format: "off by %.3f", errorB))
            expect("moved camera: frame has about the size of the box",
                   abs(b.box.width / truthB.width - 1) < 0.35 && abs(b.box.height / truthB.height - 1) < 0.35,
                   String(format: "%.2f x %.2f, box %.2f x %.2f", b.box.width, b.box.height, truthB.width, truthB.height))
            expect("the name and the number stay", b.name == "Box" && b.id == a.id)
            // The camera finds the thing again, a little to the side: same thing.
            imageB.withUnsafeBufferPointer {
                tracker.update([ObjectFinder.Found(name: "Object", box: truthB.offsetBy(dx: 0.02, dy: 0.01))],
                               input: input($0, poseB), time: 0.3)
            }
            expect("found again: still one thing with its name", tracker.items.count == 1 && tracker.items[0].name == "Box")
            imageB.withUnsafeBufferPointer { tracker.update([], input: input($0, poseB), time: 2.0) }
            expect("not found for 1 s: the thing goes away", tracker.items.isEmpty)
        } else {
            expect("tracker gives a frame", false)
        }
    } else {
        expect("the box is in view in the two poses", false)
    }
}

// sh Tests/run.sh objects <photo> <file.png> [relay-host:port]
// Finds the things in a photo with the real Vision framework, in the same way
// as the phone: the photo is turned into a landscape sensor image first.
// Saves the picture for the glasses with the frames on it. With a relay
// address, also sends the picture and the sense frames for 6 seconds.
if CommandLine.arguments.count > 3, CommandLine.arguments[1] == "objects" {
    print("14. Things in a photo: \(CommandLine.arguments[2])")
    let SW = 1920, SH = 1440   // sensor image; the upright image is 1440 x 1920
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: CommandLine.arguments[2]) as CFURL, nil),
          let photo = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        print("  FAIL cannot read the photo"); exit(1)
    }
    // Upright image, 4 bytes for each pixel, row 0 at the top.
    var upright = [UInt8](repeating: 0, count: SH * SW * 4)
    upright.withUnsafeMutableBytes { raw in
        let context = CGContext(data: raw.baseAddress, width: SH, height: SW, bitsPerComponent: 8, bytesPerRow: SH * 4,
                                space: CGColorSpaceCreateDeviceRGB(),
                                bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
        context.setFillColor(CGColor(gray: 0.5, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: SH, height: SW))
        context.draw(photo, in: CGRect(x: 0, y: 0, width: SH, height: SW))
    }
    // Sensor image: sensor x runs from the top of the upright image to the
    // bottom, sensor y runs from the right of the upright image to the left.
    var buffer: CVPixelBuffer?
    CVPixelBufferCreate(kCFAllocatorDefault, SW, SH, kCVPixelFormatType_32BGRA,
                        [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &buffer)
    var luma = [UInt8](repeating: 0, count: SW * SH)
    CVPixelBufferLockBaseAddress(buffer!, [])
    let base = CVPixelBufferGetBaseAddress(buffer!)!.assumingMemoryBound(to: UInt8.self)
    let stride = CVPixelBufferGetBytesPerRow(buffer!)
    for sy in 0..<SH {
        for sx in 0..<SW {
            let from = (sx * SH + (SH - 1 - sy)) * 4   // upright row sx, column SH - 1 - sy
            let to = sy * stride + sx * 4
            for c in 0..<4 { base[to + c] = upright[from + c] }
            luma[sy * SW + sx] = UInt8((Int(upright[from]) + 4 * Int(upright[from + 1]) + 2 * Int(upright[from + 2])) / 7)
        }
    }
    CVPixelBufferUnlockBaseAddress(buffer!, [])

    // VIRON_MODEL: the compiled detector model (a .mlmodelc folder). Without
    // it, the finder uses Vision only.
    let finder = ObjectFinder(model: ProcessInfo.processInfo.environment["VIRON_MODEL"].map { URL(fileURLWithPath: $0) })
    print("     finder: \(finder.usesDetector ? "YOLOv3 and Vision" : "Vision only")")
    _ = finder.find(in: buffer!)   // the first search loads the model
    let started = Date()
    let found = finder.find(in: buffer!)
    print(String(format: "     Vision took %.2f s", Date().timeIntervalSince(started)))
    var objects: [SeenObject] = []
    for (i, item) in found.enumerated() {
        // Pretend depth: the thing is at 1.5 m, 2.0 m, 2.5 m; the wall is at 4 m.
        let d = distance(to: item.box, in: depthWithBox(item.box, near: 1.5 + 0.5 * Float(i), far: 4.0))
        objects.append(SeenObject(id: i + 1, name: item.name, d: d.map { (Double($0) * 10).rounded() / 10 },
                                  x: Double(item.box.minX), y: Double(item.box.minY),
                                  w: Double(item.box.width), h: Double(item.box.height)))
        print(String(format: "     %@   frame x %.2f y %.2f w %.2f h %.2f", objects[i].label,
                     item.box.minX, item.box.minY, item.box.width, item.box.height))
    }
    expect("Vision found a thing", !found.isEmpty)

    var pixels = luma.withUnsafeBufferPointer {
        GlassesImage.camera(luma: $0.baseAddress!, width: SW, height: SH, rowStride: SW)
    }
    GlassesImage.mark(&pixels, objects: objects, band: GlassesImage.band(sensorWidth: SW, sensorHeight: SH))
    if let png = GlassesImage.png(pixels) {
        try? png.write(to: URL(fileURLWithPath: CommandLine.arguments[3]))
        print("     PNG: \(png.count) bytes")
        if CommandLine.arguments.count > 4 {
            let feed = FeedClient()
            let opened = DispatchSemaphore(value: 0)
            feed.onOpen = { up in if up { opened.signal() } }
            feed.connect(to: URL(string: "ws://\(CommandLine.arguments[4])/feed?role=sensor")!)
            if opened.wait(timeout: .now() + 5) == .timedOut {
                print("  FAIL could not connect"); failures += 1
            } else {
                let encoder = JSONEncoder()
                for i in 0..<60 {
                    let now = (Date().timeIntervalSince1970 * 1000).rounded()
                    let frame = SenseFrame(t: now, src: "mac-test", range: 5, people: [], objects: objects, fps: 10, track: "normal")
                    feed.send(String(data: try! encoder.encode(frame), encoding: .utf8)!)
                    if i % 5 == 0 {
                        let message = ImageMessage(t: now, kind: "camera", w: GlassesImage.width, h: GlassesImage.height,
                                                   png: png.base64EncodedString())
                        feed.send(String(data: try! encoder.encode(message), encoding: .utf8)!, kind: "image")
                    }
                    Thread.sleep(forTimeInterval: 0.1)
                }
                print("  ok   sent")
            }
            feed.disconnect()
        }
    } else {
        print("  FAIL no PNG"); failures += 1
    }
}

// MARK: - Hazard alerts: vibration and sound pulses

print("15. Hazard alerts: pulses for the vibration and the sound")
do {
    func frame(ahead: Double? = nil, left: Double? = nil, right: Double? = nil,
               drop: Double? = nil, step: Double? = nil, moved: Double? = nil) -> SenseFrame {
        SenseFrame(t: 0, range: 5, ahead: ahead, left: left, right: right, drop: drop, step: step, moved: moved)
    }
    /// Feeds frames at 10 Hz. Gives the pulses with their times.
    func run(_ alert: HazardAlert, from start: Double = 0, _ frames: [SenseFrame]) -> [(t: Double, pulse: Pulse)] {
        var out: [(t: Double, pulse: Pulse)] = []
        for (i, f) in frames.enumerated() {
            let t = start + Double(i) * 0.1
            if let p = alert.feed(f, time: t) { out.append((t, p)) }
        }
        return out
    }
    func gaps(_ pulses: [(t: Double, pulse: Pulse)]) -> [Double] {
        zip(pulses.dropFirst(), pulses).map { (($0.t - $1.t) * 10).rounded() / 10 }
    }
    /// "Always" in the app: a pulse for each hazard in range.
    func always() -> HazardAlert {
        let alert = HazardAlert()
        alert.mode = .always
        return alert
    }

    var alert = always()
    var got = run(alert, Array(repeating: frame(), count: 30))
    expect("clear way: no pulse", got.isEmpty && alert.text.isEmpty)

    alert = always()
    got = run(alert, Array(repeating: frame(ahead: 2.4), count: 30))
    expect("obstacle at 2.4 m: first pulse on frame 2", got.first?.t == 0.1 && got.first?.pulse.kind == .ahead,
           "\(got.count) pulses, gaps \(gaps(got).prefix(3))")
    let far = gaps(got).first ?? 0
    expect("far obstacle: slow pulses", far >= 0.8 && far <= 0.9, "\(far) s")
    expect("ahead: one vibration, both ears", got.first?.pulse.taps == 1 && got.first?.pulse.pan == 0)

    alert = always()
    got = run(alert, Array(repeating: frame(ahead: 1.2), count: 30))
    let near = gaps(got).first ?? 0
    expect("near obstacle: fast pulses", near >= 0.3 && near <= 0.4 && near < far, "\(near) s")
    expect("near obstacle: stronger", (got.first?.pulse.strength ?? 0) > 0.9)

    alert = always()
    got = run(alert, Array(repeating: frame(ahead: 0.8), count: 20))
    expect("0.8 m: STOP, level 2, pulse each 0.2 s",
           got.first?.pulse.kind == .stop && got.first?.pulse.level == 2 && gaps(got).allSatisfy { $0 == 0.2 },
           alert.text)

    // A walk to a wall: the pulses get faster, and then change to STOP.
    alert = always()
    got = run(alert, (0..<60).map { frame(ahead: 3.0 - Double($0) * 0.04) })
    let walk = gaps(got.filter { $0.pulse.kind == .ahead })
    expect("walk to a wall: pulses get faster", walk.count >= 4 && walk.first! > walk.last!, "\(walk)")
    expect("walk to a wall: ends with STOP", got.last?.pulse.kind == .stop)

    alert = always()
    got = run(alert, Array(repeating: frame(ahead: 2.0, drop: 1.2), count: 10))
    expect("drop comes before obstacle: 2 vibrations, level 2",
           got.first?.pulse.kind == .drop && got.first?.pulse.taps == 2 && got.first?.pulse.level == 2)

    alert = always()
    got = run(alert, Array(repeating: frame(step: 1.5), count: 10))
    expect("step up: tone goes up", got.first?.pulse.kind == .step
           && (got.first?.pulse.tones.first?.hz ?? 0) < (got.first?.pulse.tones.last?.hz ?? 0))

    alert = always()
    got = run(alert, Array(repeating: frame(left: 1.0), count: 30))
    expect("wall on the left: left ear, no vibration",
           got.first?.pulse.kind == .side && got.first?.pulse.pan == -1 && got.first?.pulse.taps == 0, alert.text)
    alert = always()
    got = run(alert, Array(repeating: frame(right: 1.0), count: 30))
    expect("wall on the right: right ear", got.first?.pulse.pan == 1, alert.text)

    alert = always()
    _ = run(alert, Array(repeating: frame(ahead: 1.5), count: 10))
    got = run(alert, from: 1.0, Array(repeating: frame(), count: 30))
    expect("hazard gone: pulses stop in 0.5 s", (got.last?.t ?? 0) < 1.5 && alert.text.isEmpty,
           "last pulse at \(got.last?.t ?? 0) s")

    alert = always()
    got = run(alert, [frame(ahead: 1.5), frame(), frame(), frame(ahead: 1.5), frame()])
    expect("one bad frame: no pulse", got.isEmpty)

    // "Each approach" in the app: no pulse for a thing that is only there.
    print("16. Hazard alerts: quiet unless the wearer walks to the hazard")
    func noisy(_ d: Double, _ i: Int) -> Double { d + (i % 2 == 0 ? 0.03 : -0.03) }   // sensor noise
    func approach() -> HazardAlert {
        let alert = HazardAlert()
        alert.mode = .approach
        return alert
    }

    var smart = approach()
    got = run(smart, (0..<100).map { frame(ahead: noisy(0.6, $0), moved: 0.05) })
    expect("sit at a desk, computer at 0.6 m: no pulse", got.isEmpty, smart.text)

    smart = approach()
    got = run(smart, (0..<40).map { frame(ahead: max(0.5, 4.0 - Double($0) * 0.1), moved: 0.03) })
    expect("sit, a person walks to you: no pulse", got.isEmpty, smart.text)

    smart = approach()
    got = run(smart, (0..<60).map { frame(ahead: noisy(1.5, $0), moved: 2.0) })
    expect("walk behind a person at 1.5 m: no pulse", got.isEmpty, smart.text)

    smart = approach()
    got = run(smart, (0..<60).map { frame(left: noisy(0.8, $0), right: noisy(0.9, $0 + 1), moved: 2.0) })
    expect("walk between shelves: no pulse", got.isEmpty, smart.text)

    smart = approach()
    got = run(smart, (0..<30).map { frame(ahead: $0 < 10 ? nil : noisy(1.4, $0), moved: 2.0) })
    expect("turn, and a thing at 1.4 m comes in view: no pulse", got.isEmpty, smart.text)

    // Walk to a wall at 1 m a second, then stand still at 0.7 m.
    smart = approach()
    let walkIn = (0..<60).map { frame(ahead: noisy(max(0.7, 3.5 - Double($0) * 0.1), $0), moved: 2.0) }
    got = run(smart, walkIn)
    let toWall = gaps(got.filter { $0.pulse.kind == .ahead })
    expect("walk to a wall: pulses, and they get faster", toWall.count >= 2 && toWall.first! > toWall.last!,
           "first pulse at \(got.first?.t ?? -1) s, gaps \(toWall)")
    expect("walk to a wall: STOP below 1 m", got.contains { $0.pulse.kind == .stop })
    // The wall is at 0.7 m from frame 28 (2.8 s).
    expect("stand still at the wall: quiet in less than 1 s", (got.last?.t ?? 9) < 3.8,
           "last pulse at \(got.last?.t ?? -1) s, \(smart.text)")

    smart = approach()
    got = run(smart, (0..<80).map { frame(ahead: noisy(3.0 - Double($0) * 0.03, $0), moved: 0.6) })
    expect("slow walk to a wall, 0.3 m a second: pulses", got.count >= 3, "\(got.count) pulses")

    smart = approach()
    got = run(smart, (0..<30).map { frame(drop: noisy(3.2 - Double($0) * 0.1, $0), moved: 2.0) })
    expect("walk to a drop: pulses", got.first?.pulse.kind == .drop, "\(got.count) pulses")

    smart = approach()
    got = run(smart, (0..<10).map { frame(ahead: $0 < 5 ? nil : 0.7, moved: 2.0) })
    expect("walk, and a thing shows suddenly at 0.7 m: pulse in 0.2 s",
           got.first?.pulse.kind == .stop && (got.first?.t ?? 9) <= 0.61, "at \(got.first?.t ?? -1) s")

    smart = approach()
    got = run(smart, (0..<30).map { frame(ahead: 3.5 - Double($0) * 0.1) })
    expect("position not known, wall comes nearer: pulses", !got.isEmpty)

    smart = approach()
    got = run(smart, (0..<60).map { frame(left: noisy(max(0.4, 2.0 - Double($0) * 0.05), $0), moved: 2.0) })
    expect("walk and drift to a wall on the left: tick in the left ear",
           got.first?.pulse.kind == .side && got.first?.pulse.pan == -1, "\(got.count) pulses")

    var motion = MotionTracker()
    var moved = 0.0
    for i in 0..<30 { moved = motion.feed(x: 0.05 * sin(Double(i) * 0.5), z: 0.03 * cos(Double(i) * 0.3), time: Double(i) * 0.1) }
    expect("motion: a person who sits does not walk", moved < HazardAlert.Limits.walked, String(format: "%.2f m", moved))
    motion = MotionTracker()
    for i in 0..<12 { moved = motion.feed(x: 0, z: -min(0.3, Double(i) * 0.05), time: Double(i) * 0.1) }
    expect("motion: a lean of 0.3 m is not a walk", moved < HazardAlert.Limits.walked, String(format: "%.2f m", moved))
    motion = MotionTracker()
    var walkAfter = -1.0
    for i in 0..<30 {
        moved = motion.feed(x: Double(i) * 0.1, z: 0, time: Double(i) * 0.1)
        if walkAfter < 0, moved >= HazardAlert.Limits.walked { walkAfter = Double(i) * 0.1 }
    }
    expect("motion: a walk at 1 m a second shows in 0.4 s", walkAfter >= 0 && walkAfter <= 0.41, "\(walkAfter) s")
    for i in 30..<55 { moved = motion.feed(x: 2.9, z: 0, time: Double(i) * 0.1) }
    expect("motion: after a stop, no walk", moved < HazardAlert.Limits.walked, String(format: "%.2f m", moved))

    print("17. Hazard alerts: safety-critical hazards only (the default)")
    var calm = HazardAlert()
    expect("the default is critical hazards only", calm.mode == .critical)
    // Walk to a wall at 1 m a second, from 3.5 m.
    got = run(calm, (0..<40).map { frame(ahead: noisy(max(0.7, 3.5 - Double($0) * 0.1), $0), moved: 2.0) })
    let firstAt = got.first?.pulse.distance ?? 9
    expect("fast walk to a wall: first pulse 2 s before contact", firstAt <= 2.2 && firstAt >= 1.6,
           String(format: "at %.1f m", firstAt))
    calm = HazardAlert()
    got = run(calm, (0..<80).map { frame(ahead: noisy(3.0 - Double($0) * 0.03, $0), moved: 0.6) })
    let slowAt = got.first?.pulse.distance ?? 9
    expect("slow walk to a wall: quiet until the stop distance", slowAt <= 1.05 && got.first?.pulse.kind == .stop,
           String(format: "first pulse at %.1f m", slowAt))
    calm = HazardAlert()
    got = run(calm, (0..<60).map { frame(ahead: noisy(1.5, $0), moved: 2.0) })
    expect("walk behind a person: no pulse", got.isEmpty && calm.filtered, calm.text)
    calm = HazardAlert()
    got = run(calm, (0..<10).map { frame(ahead: $0 < 5 ? nil : 0.7, moved: 2.0) })
    expect("thing shows suddenly at 0.7 m: pulse", got.first?.pulse.kind == .stop)

    print("18. Vehicle on a collision course, from the camera image alone")
    /// Samples of a thing that comes from `d0` metres at `v` metres a second,
    /// `side` metres beside the line to the wearer. 5 samples a second.
    func looming(d0: Double, v: Double, side: Double, noise: Double = 0.02, seconds: Double = 1.2) -> Looming {
        var l = Looming()
        var i = 0
        var t = 0.0
        while t <= seconds + 0.001 {
            let z = d0 - v * t
            let size = 1.0 / z * (1 + (i % 2 == 0 ? noise : -noise))
            l.feed(size: size, bearing: atan2(side, z), time: t)
            t += 0.2
            i += 1
        }
        return l
    }
    // After 1.2 s, a cyclist from 8 m at 4 m a second is at 3.2 m: 0.8 s to contact.
    var ttc = looming(d0: 8, v: 4, side: 0).contact(halfWidth: 0.05)
    expect("cyclist straight to the wearer: contact time is correct", ttc != nil && abs(ttc! - 0.8) < 0.4,
           String(format: "%.2f s (expected 0.8)", ttc ?? -1))
    ttc = looming(d0: 12, v: 4, side: 0.3).contact(halfWidth: 0.05)
    expect("cyclist from 12 m, almost straight: contact in about 1.8 s", ttc != nil && abs(ttc! - 1.8) < 0.6,
           String(format: "%.2f s", ttc ?? -1))
    ttc = looming(d0: 8, v: 4, side: 2.0).contact(halfWidth: 0.05)
    expect("cyclist who passes 2 m beside: no contact", ttc == nil, String(format: "%.2f s", ttc ?? -1))
    ttc = looming(d0: 6, v: 0, side: 0, noise: 0.05).contact(halfWidth: 0.05)
    expect("parked car, shaky frame: no contact", ttc == nil, String(format: "%.2f s", ttc ?? -1))
    ttc = looming(d0: 8, v: -3, side: 0).contact(halfWidth: 0.05)
    expect("car that goes away: no contact", ttc == nil)
    ttc = looming(d0: 8, v: 4, side: 0, seconds: 0.4).contact(halfWidth: 0.05)
    expect("too few images: no answer yet", ttc == nil)

    calm = HazardAlert()
    let bike = SeenObject(id: 1, name: "Bicycle", d: nil, x: 0.05, y: 0.4, w: 0.2, h: 0.2, ttc: 1.4)
    var seen = frame(moved: 0.0)
    seen.objects = [bike]
    got = run(calm, Array(repeating: seen, count: 6))
    expect("vehicle alert also while the wearer stands: left ear, level 2",
           got.first?.pulse.kind == .vehicle && (got.first?.pulse.pan ?? 0) < -0.5 && got.first?.pulse.level == 2,
           calm.text)
    seen.objects = [SeenObject(id: 1, name: "Bicycle", d: nil, x: 0.4, y: 0.4, w: 0.2, h: 0.2, ttc: 4.0)]
    calm = HazardAlert()
    expect("vehicle with 4 s to contact: no pulse yet", run(calm, Array(repeating: seen, count: 6)).isEmpty)

    print("19. Notes wait until the wearer has paused")
    var queue = NoteQueue()
    queue.add("Line 1 delayed 4 mins", time: 0)
    queue.add("Second note", time: 0)
    var out: [(Double, String)] = []
    // Walk for 5 s, stand for 10 s, walk again.
    for i in 0..<200 {
        let t = Double(i) * 0.1
        let walking = t < 5 || t >= 15
        if let n = queue.next(walking: walking, hazard: false, time: t) { out.append((t, n)) }
    }
    expect("no note while the wearer walks", out.allSatisfy { $0.0 >= 5 })
    expect("first note 0.5 s after the pause", out.first?.1 == "Line 1 delayed 4 mins" && abs((out.first?.0 ?? 0) - 5.5) < 0.11,
           "at \(out.first?.0 ?? -1) s")
    expect("one note at a time, 6 s apart", out.count == 2 && abs(out[1].0 - out[0].0 - 6) < 0.11, "\(out.map { $0.0 })")
    queue = NoteQueue()
    queue.add("Held", time: 0)
    var early = false
    for i in 0..<50 { if queue.next(walking: false, hazard: true, time: Double(i) * 0.1) != nil { early = true } }
    expect("no note while a hazard alert is active", !early && queue.count == 1)
    queue = NoteQueue()
    queue.add("Old", time: 0)
    expect("a note older than 10 minutes is dropped", queue.next(walking: false, hazard: false, time: 700) == nil && queue.count == 0)

    print("20. Test log: hits, false alarms, delay")
    let log = EventLog(file: nil)
    let t0 = Date()
    log.add("start", at: t0)
    log.add("alert", kind: "ahead", lagMs: 120, at: t0.addingTimeInterval(10))
    log.add("mark_hazard", at: t0.addingTimeInterval(11))       // hit
    log.add("mark_hazard", at: t0.addingTimeInterval(30))       // miss: no alert near it
    log.add("alert", kind: "stop", lagMs: 180, at: t0.addingTimeInterval(50))
    log.add("mark_false", at: t0.addingTimeInterval(51))
    log.add("alert", kind: "drop", lagMs: 150, at: t0.addingTimeInterval(70))
    log.add("quiet", at: t0.addingTimeInterval(80))
    let stats = log.stats
    expect("log counts", stats.alerts == 3 && stats.hazardMarks == 2 && stats.hits == 1 && stats.falseMarks == 1 && stats.quiet == 1,
           stats.text)
    expect("log gives the median delay", stats.medianLagMs == 150)
    let file = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("viron-log-test.csv")
    try? FileManager.default.removeItem(at: file)
    let disk = EventLog(file: file)
    disk.add("start")
    disk.add("alert", kind: "ahead", level: 1, distance: 1.84, ttc: 1.5, closing: 1.2, moved: 2, lagMs: 140, text: "AHEAD 1.8 m, \"x\"")
    _ = disk.stats   // waits for the writes
    let rows = ((try? String(contentsOf: file, encoding: .utf8)) ?? "").split(separator: "\n")
    expect("log file: header and rows", rows.count == 3 && rows.first.map(String.init) == EventLog.header
           && rows.last?.contains(",alert,ahead,1,1.84,1.50,1.20,2.00,140,") == true, rows.last.map(String.init) ?? "")

    print("21. Read a sign")
    typealias L = SignReader.Line
    func line(_ text: String, x: CGFloat, y: CGFloat, h: CGFloat, c: Float = 0.9) -> L {
        L(text: text, box: CGRect(x: x, y: y, width: 0.3, height: h), confidence: c)
    }
    expect("the large text in the middle wins", SignReader.pick([
        line("EXIT", x: 0.35, y: 0.5, h: 0.08), line("no smoking please", x: 0.02, y: 0.05, h: 0.02),
    ]) == "EXIT")
    expect("two lines of one sign, from the top", SignReader.pick([
        line("on your right", x: 0.35, y: 0.42, h: 0.06), line("Entrance", x: 0.35, y: 0.52, h: 0.07),
        line("tiny print", x: 0.4, y: 0.9, h: 0.015),
    ]) == "Entrance on your right")
    expect("unsure text is not read", SignReader.pick([line("Xq#", x: 0.35, y: 0.5, h: 0.08, c: 0.2)]).isEmpty)
    expect("no text: empty", SignReader.pick([]).isEmpty)
    // The box starts at x and is 0.3 wide, so its middle is at x + 0.15.
    let atLeft = SignReader.pickSign([line("Entrance", x: 0.05, y: 0.5, h: 0.08)])
    let atRight = SignReader.pickSign([line("Entrance", x: 0.6, y: 0.5, h: 0.08)])
    let inFront = SignReader.pickSign([line("Entrance", x: 0.35, y: 0.5, h: 0.08)])
    expect("a sign at the left: arrow and words say left",
           atLeft?.side == "left" && atLeft?.shown == "◀ Entrance" && atLeft?.place == "on your left")
    expect("a sign at the right: arrow and words say right",
           atRight?.side == "right" && atRight?.shown == "▶ Entrance" && atRight?.place == "on your right")
    expect("a sign in the middle: no arrow", inFront?.side == "ahead" && inFront?.shown == "Entrance")
    expect("two lines of one sign: the side comes from their middle", SignReader.pickSign([
        line("Platform 2", x: 0.62, y: 0.52, h: 0.07), line("Line 1", x: 0.58, y: 0.42, h: 0.06),
    ])?.side == "right")

    // The real text reader of the system, on a drawn sign. The image is in
    // the orientation of the sensor, as on the phone.
    do {
        let W = 1440, H = 1920
        let space = CGColorSpaceCreateDeviceGray()
        let upright = CGContext(data: nil, width: W, height: H, bitsPerComponent: 8, bytesPerRow: W,
                                space: space, bitmapInfo: CGImageAlphaInfo.none.rawValue)!
        upright.setFillColor(gray: 0.35, alpha: 1)
        upright.fill(CGRect(x: 0, y: 0, width: W, height: H))
        upright.setFillColor(gray: 0.95, alpha: 1)
        upright.fill(CGRect(x: 270, y: 760, width: 900, height: 420))
        func draw(_ text: String, size: CGFloat, y: CGFloat) {
            let font = CTFontCreateWithName("Helvetica-Bold" as CFString, size, nil)
            let attributed = NSAttributedString(string: text, attributes: [
                NSAttributedString.Key(kCTFontAttributeName as String): font,
                NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0.05, alpha: 1),
            ])
            let ctLine = CTLineCreateWithAttributedString(attributed)
            let width = CTLineGetTypographicBounds(ctLine, nil, nil, nil)
            upright.textPosition = CGPoint(x: (CGFloat(W) - CGFloat(width)) / 2, y: y)
            CTLineDraw(ctLine, upright)
        }
        draw("Entrance", size: 150, y: 1000)
        draw("on your right", size: 110, y: 840)
        // Turn the upright image into the sensor image (landscape).
        let sensor = CGContext(data: nil, width: H, height: W, bitsPerComponent: 8, bytesPerRow: H,
                               space: space, bitmapInfo: CGImageAlphaInfo.none.rawValue)!
        sensor.translateBy(x: CGFloat(H), y: 0)
        sensor.rotate(by: .pi / 2)
        sensor.draw(upright.makeImage()!, in: CGRect(x: 0, y: 0, width: W, height: H))
        var buffer: CVPixelBuffer?
        CVPixelBufferCreate(nil, H, W, kCVPixelFormatType_OneComponent8, nil, &buffer)
        CVPixelBufferLockBaseAddress(buffer!, [])
        let stride = CVPixelBufferGetBytesPerRow(buffer!)
        let to = CVPixelBufferGetBaseAddress(buffer!)!.assumingMemoryBound(to: UInt8.self)
        let from = sensor.data!.assumingMemoryBound(to: UInt8.self)
        for row in 0..<W { memcpy(to + row * stride, from + row * H, H) }
        CVPixelBufferUnlockBaseAddress(buffer!, [])
        let began = Date()
        let read = SignReader.read(buffer!)
        expect("the system reads the drawn sign", read == "Entrance on your right",
               "\"\(read)\" in \(String(format: "%.2f", Date().timeIntervalSince(began))) s")
    }

    // The sound must never come out of a loudspeaker.
    typealias Out = SoundRoute.Output
    expect("sound: iPhone speaker is not permitted", !SoundRoute.isPrivate([Out(kind: .other, name: "Speaker")]))
    expect("sound: no output is not permitted", !SoundRoute.isPrivate([]))
    expect("sound: AirPods are permitted", SoundRoute.isPrivate([Out(kind: .bluetooth, name: "Sam’s AirPods Pro")]))
    expect("sound: a Bluetooth loudspeaker is not permitted", !SoundRoute.isPrivate([Out(kind: .bluetooth, name: "JBL Flip 6")]))
    expect("sound: wired headphones are permitted", SoundRoute.isPrivate([Out(kind: .wired, name: "Headphones")]))
    expect("sound: AirPods and a speaker together are not permitted",
           !SoundRoute.isPrivate([Out(kind: .bluetooth, name: "AirPods"), Out(kind: .other, name: "Speaker")]))
    print("     \(SoundRoute.text([Out(kind: .other, name: "Speaker")], soundOn: true))")
    print("     \(SoundRoute.text([Out(kind: .bluetooth, name: "AirPods Pro")], soundOn: true))")
    let sos0 = HazardAlert.make(.sos, distance: 0).pulse
    let longest = HazardAlert.samples.map { $0.tones.reduce(0) { $0 + $1.seconds } }.max() ?? 0
    expect("each sound is 0.16 s or shorter", longest <= 0.161, "\(longest) s")
    let tick = HazardAlert.make(.side, distance: 1.0, pan: -1).pulse
    expect("side hazard, sound plays: soft tick in the ear, no vibration", tick.reaching(sound: true).taps == 0)
    expect("side hazard, no sound: one vibration, so the hazard has an output",
           tick.reaching(sound: false).taps == 1 && tick.reaching(sound: false).pan == -1)
    let ahead = HazardAlert.make(.ahead, distance: 2.0).pulse
    expect("other hazards do not change", ahead.reaching(sound: false) == ahead && sos0.reaching(sound: false) == sos0)
    let cueL = Pulse.test(pan: -1), cueR = Pulse.test(pan: 1)
    expect("test cue: left ear then right ear, one vibration each, short",
           cueL.pan == -1 && cueR.pan == 1 && cueL.taps == 1 && cueR.taps == 1 && cueL.tones[0].seconds <= 0.16)
    let sos = sos0
    expect("silent capture: one vibration and no sound", sos.taps == 1 && sos.tones.isEmpty && sos.level == 0)
}

print(failures == 0 ? "\nALL PASS" : "\n\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
