import CoreGraphics
import CoreML
import CoreVideo
import Foundation
import Vision

/// Finds things in the camera image and gives each one a name.
///
/// With the detector model in the app (YOLOv3, `Models/YOLOv3FP16.mlmodel`):
///
///   1. The detector finds the things that it knows: 80 kinds, for example
///      person, chair, sofa, table, TV, laptop, bottle, cup, book.
///   2. Vision finds the parts of the image that stand out but that the
///      detector did not find, and names them (about 1300 names). If no name
///      is sure, the name is "Object".
///
/// Without the model file, the finder uses only the Vision framework of iOS:
/// people, and 3 parts of the image that stand out.
///
/// The distance does not come from the camera. It comes from the LiDAR depth
/// image at the place of the frame: see `distance(to:in:maxRange:)`.
final class ObjectFinder {
    struct Found {
        var name: String
        /// Frame in the upright image: 0...1, origin at the top left.
        var box: CGRect
    }

    static let maxObjects = 8
    static let modelName = "YOLOv3FP16"
    private static let detectorConfidence: Float = 0.4

    private let detector: VNCoreMLModel?
    var usesDetector: Bool { detector != nil }

    /// `model` is the compiled detector model (a `.mlmodelc` folder). Xcode
    /// compiles the `.mlmodel` file and puts the result in the app.
    init(model: URL? = Bundle.main.url(forResource: ObjectFinder.modelName, withExtension: "mlmodelc")) {
        var loaded: VNCoreMLModel?
        if let model {
            let configuration = MLModelConfiguration()
            configuration.computeUnits = .all
            if let network = try? MLModel(contentsOf: model, configuration: configuration) {
                loaded = try? VNCoreMLModel(for: network)
            }
        }
        detector = loaded
    }

    /// `orientation` tells Vision how the sensor image must turn to be
    /// upright. The camera image of an upright phone is `.right`.
    func find(in image: CVPixelBuffer, orientation: CGImagePropertyOrientation = .right) -> [Found] {
        let handler = VNImageRequestHandler(cvPixelBuffer: image, orientation: orientation, options: [:])
        let salient = VNGenerateObjectnessBasedSaliencyImageRequest()
        var found: [Found] = []

        if let detector {
            let detect = VNCoreMLRequest(model: detector)
            // The model takes a square image. Squeeze the full image into it.
            detect.imageCropAndScaleOption = .scaleFill
            do {
                try handler.perform([detect, salient])
            } catch {
                return []
            }
            let things = (detect.results as? [VNRecognizedObjectObservation] ?? [])
                .filter { $0.confidence >= Self.detectorConfidence }
                .sorted { $0.confidence > $1.confidence }
            for thing in things.prefix(Self.maxObjects) {
                guard let label = thing.labels.first else { continue }
                let box = thing.boundingBox.intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
                guard !box.isNull else { continue }
                found.append(Found(name: Self.detectorName(label.identifier), box: Self.topLeft(box)))
            }
        } else {
            let humans = VNDetectHumanRectanglesRequest()
            humans.upperBodyOnly = false
            do {
                try handler.perform([humans, salient])
            } catch {
                return []
            }
            for person in (humans.results ?? []).prefix(2) {
                found.append(Found(name: "Person", box: Self.topLeft(person.boundingBox)))
            }
        }

        // Parts of the image that stand out and have no frame yet.
        var extras = detector == nil ? 3 : 2
        for thing in salient.results?.first?.salientObjects ?? [] {
            guard extras > 0, found.count < Self.maxObjects else { break }
            // Vision gives the frame with the origin at the bottom left.
            let box = thing.boundingBox.intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
            let area = box.width * box.height
            // Too small to name, or almost the full image (a scene, not a thing).
            guard !box.isNull, area >= 0.004, area <= 0.85 else { continue }
            let upright = Self.topLeft(box)
            // The same thing as a frame that is there already, a part of it,
            // or a group around it.
            if found.contains(where: {
                Self.part(of: upright, inside: $0.box) > 0.5 || Self.part(of: $0.box, inside: upright) > 0.5
            }) { continue }

            let classify = VNClassifyImageRequest()
            classify.regionOfInterest = box
            try? handler.perform([classify])
            let labels = (classify.results ?? []).map { (id: $0.identifier, confidence: $0.confidence) }
            let name = Self.name(from: labels) ?? "Object"
            if name == "Person", found.contains(where: { $0.name == "Person" && Self.part(of: upright, inside: $0.box) > 0.3 }) {
                continue
            }
            found.append(Found(name: name, box: upright))
            extras -= 1
        }

        // The thing that the phone points at comes first.
        func offCentre(_ f: Found) -> CGFloat { hypot(f.box.midX - 0.5, f.box.midY - 0.5) }
        return Array(found.sorted { offCentre($0) < offCentre($1) }.prefix(Self.maxObjects))
    }

    /// Shorter or more usual text for some names of the detector.
    private static let detectorNames: [String: String] = [
        "tvmonitor": "TV", "diningtable": "Table", "pottedplant": "Plant", "cell phone": "Phone",
        "aeroplane": "Plane", "hair drier": "Hair dryer", "sports ball": "Ball",
    ]

    static func detectorName(_ id: String) -> String {
        if let text = detectorNames[id] { return text }
        return id.prefix(1).uppercased() + id.dropFirst()
    }

    // MARK: - Names

    private static let minConfidence: Float = 0.3
    private static let minGeneralConfidence: Float = 0.45

    /// Vision uses these names for a person.
    private static let people: Set<String> = ["adult", "people", "child", "teen", "baby", "crowd"]

    /// Names for a place or for the full picture. They are not things.
    private static let scenes: Set<String> = [
        "interior_room", "living_room", "bedroom", "dining_room", "kitchen_room", "bathroom_room", "bathroom",
        "kitchen", "classroom", "library", "restaurant", "museum", "hospital", "garage", "cellar", "closet",
        "cubicle", "conference", "auditorium", "theater", "storefront", "interior_shop", "health_club",
        "outdoor", "daytime", "sky", "blue_sky", "cloudy", "night_sky", "haze", "land", "structure", "material",
        "building", "domicile", "cityscape", "street", "road", "path", "park", "garden", "forest", "foliage",
        "vegetation", "water", "water_body", "liquid", "textile", "wood_processed", "wood_natural", "raw_glass",
        "brick", "polka_dots", "light", "screenshot", "illustrations", "diagram", "chart", "art", "media",
        "recreation", "celebration", "performance", "sport", "games", "frame",
    ]

    /// Names for a group of things. A more exact name is better: "Chair" is
    /// better than "Furniture". These are used only if there is no exact name.
    /// The more exact groups come first.
    private static let general: [String] = [
        "computer", "automobile", "seat", "canine", "feline", "bird", "fruit", "vegetable", "drink", "document",
        "printed_page", "furniture", "appliance", "tool", "toy", "container", "tableware", "utensil", "clothing",
        "footwear", "headgear", "timepiece", "office_supplies", "sports_equipment", "musical_instrument",
        "optical_equipment", "consumer_electronics", "housewares", "decoration", "vehicle", "conveyance",
        "machine", "mammal", "animal", "plant", "food",
    ]

    /// Shorter text for some group names.
    private static let renamed: [String: String] = [
        "consumer_electronics": "Device", "office_supplies": "Office item", "sports_equipment": "Sports item",
        "musical_instrument": "Instrument", "optical_equipment": "Optics", "printed_page": "Page",
    ]

    /// Picks the name to show from the labels that Vision gives.
    static func name(from labels: [(id: String, confidence: Float)]) -> String? {
        var fallback: (rank: Int, id: String)?
        for label in labels.sorted(by: { $0.confidence > $1.confidence }) {
            if label.confidence < minConfidence { break }
            if people.contains(label.id) { return "Person" }
            if scenes.contains(label.id) { continue }
            if let rank = general.firstIndex(of: label.id) {
                // Vision gives a group and its parts the same confidence.
                if label.confidence >= minGeneralConfidence, rank < fallback?.rank ?? Int.max {
                    fallback = (rank, label.id)
                }
                continue
            }
            return pretty(label.id)
        }
        return fallback.map { pretty($0.id) }
    }

    /// "computer_monitor" becomes "Computer monitor".
    static func pretty(_ id: String) -> String {
        if let text = renamed[id] { return text }
        var words = id.split(separator: "_").map(String.init)
        if words.count > 1, let last = words.last, ["other", "real", "regular", "room"].contains(last) {
            words.removeLast()
        }
        let text = words.joined(separator: " ")
        return text.prefix(1).uppercased() + text.dropFirst()
    }

    // MARK: - Distance

    /// Distance in metres from the phone to the thing in the frame.
    ///
    /// Reads the depth image in the middle half of the frame. The result is
    /// the value that 30 % of the points are nearer than: the thing is usually
    /// in front of the background, and the middle of the frame can be a hole
    /// (the legs of a chair).
    ///
    /// With `alongAxis`, the result is the distance along the camera axis
    /// (the value in the depth image), not along the line of sight.
    static func distance(to box: CGRect, in input: DepthInput, maxRange: Float, alongAxis: Bool = false) -> Float? {
        let inner = box.insetBy(dx: box.width * 0.25, dy: box.height * 0.25)
        let steps = 12
        var values: [Float] = []
        values.reserveCapacity(steps * steps)
        for j in 0..<steps {
            for i in 0..<steps {
                let u = Float(inner.minX) + (Float(i) + 0.5) / Float(steps) * Float(inner.width)
                let v = Float(inner.minY) + (Float(j) + 0.5) / Float(steps) * Float(inner.height)
                // Upright image to sensor image:
                //   sensor x runs from the top of the upright image to the bottom,
                //   sensor y runs from the right of the upright image to the left.
                let px = Int(v * Float(input.width))
                let py = Int((1 - u) * Float(input.height))
                guard px >= 0, px < input.width, py >= 0, py < input.height else { continue }
                if let confidence = input.confidence, confidence[py * input.confidenceRowStride + px] == 0 { continue }
                let z = input.depth[py * input.rowStride + px]
                guard z.isFinite, z > 0.1 else { continue }
                // The depth image has the distance along the camera axis.
                // Change it to the distance along the line of sight.
                if alongAxis { values.append(z); continue }
                let rx = (Float(px) + 0.5 - input.cx) / input.fx
                let ry = (Float(py) + 0.5 - input.cy) / input.fy
                values.append(z * (1 + rx * rx + ry * ry).squareRoot())
            }
        }
        guard values.count >= steps * steps / 5 else { return nil }
        values.sort()
        let d = values[values.count * 3 / 10]
        return d <= maxRange ? d : nil
    }

    // MARK: - Geometry

    /// Vision has the origin at the bottom left. The app has it at the top left.
    private static func topLeft(_ box: CGRect) -> CGRect {
        CGRect(x: box.minX, y: 1 - box.maxY, width: box.width, height: box.height)
    }

    /// Part of `a` that is inside `b`: 0...1.
    private static func part(of a: CGRect, inside b: CGRect) -> CGFloat {
        let both = a.intersection(b)
        guard !both.isNull, a.width * a.height > 0 else { return 0 }
        return both.width * both.height / (a.width * a.height)
    }

    /// Shared area divided by the total area: 0...1.
    static func overlap(_ a: CGRect, _ b: CGRect) -> CGFloat {
        let both = a.intersection(b)
        guard !both.isNull else { return 0 }
        let shared = both.width * both.height
        return shared / (a.width * a.height + b.width * b.height - shared)
    }
}
