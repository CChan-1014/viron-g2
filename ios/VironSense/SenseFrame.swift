import Foundation

/// One person that the camera found, with the distance from the LiDAR scanner.
struct Person: Codable {
    var d: Double        // metres ahead
    var side: String     // "L", "C" or "R"
}

/// One thing that the camera found, with the distance from the LiDAR scanner.
struct SeenObject: Codable {
    var id: Int          // stays the same while the tracker follows the thing
    var name: String     // "Chair", "Person", or "Object" if there is no sure name
    var d: Double?       // metres from the phone to the thing
    var x: Double        // frame in the upright camera image: 0...1,
    var y: Double        //   with the origin at the top left
    var w: Double
    var h: Double
    var ttc: Double?     // seconds to contact, for a vehicle on a collision course

    /// The text for the frame: "Chair 1.4 m".
    var label: String {
        guard let d else { return name }
        return "\(name) \(String(format: "%.1f", d)) m"
    }
}

/// The message that goes to the glasses plugin, 10 times a second.
/// Distances are in metres. A distance that is nil is left out of the JSON,
/// and the plugin reads that as "nothing detected".
struct SenseFrame: Codable {
    var type = "sense"
    var t: Double                 // capture time, milliseconds since 1970
    var src = "iphone-lidar"
    var range: Double             // largest distance that is reported
    var ahead: Double?            // nearest obstacle in the walking corridor
    var left: Double?             // nearest obstacle ahead and to the left
    var right: Double?            // nearest obstacle ahead and to the right
    var drop: Double?             // the ground goes down (kerb down, stairs down)
    var step: Double?             // a low rise (kerb up, step up)
    var people: [Person] = []
    var objects: [SeenObject] = []  // the thing that the phone points at comes first
    var fps: Double?
    var track: String?            // "normal", "limited" or "nofloor"
    var moved: Double?            // metres that the phone moved over the ground in the
                                  //   last 2 seconds. nil if the position is not known.
    var eyes: Bool?               // false: the glasses must not show hazard text now. The
                                  //   phone gives the hazard by vibration or sound, or the
                                  //   hazard needs no alert. nil: the glasses decide.
}

extension SenseFrame {
    /// Rounds to centimetres, to keep the JSON short.
    static func metres(_ v: Float?) -> Double? {
        guard let v else { return nil }
        return (Double(v) * 100).rounded() / 100
    }
}
