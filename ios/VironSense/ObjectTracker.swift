import CoreGraphics
import Foundation
import simd

/// Holds each thing at its place in the room, so that its frame follows the
/// thing while the phone moves.
///
/// The camera finds things only a few times a second, and each result is late.
/// The tracker changes each result into a point in the room: the depth image
/// gives the distance, and ARKit gives the place and the direction of the
/// camera. For every new camera frame (10 a second), the tracker calculates
/// where that point is in the image now. No search in the image is necessary
/// for this, so the frames move with no delay.
///
/// A thing that moves by itself (a person who walks) gets its new place with
/// the next result from the camera.
final class ObjectTracker {
    struct Item {
        var id: Int
        var name: String
        var centre: SIMD3<Float>   // in the room (ARKit world), metres
        var width: Float           // metres, across the upright image
        var height: Float          // metres, up and down the upright image
        var seenAt: TimeInterval
        var looming = Looming()
        var ttc: Double?           // seconds to contact, if a vehicle comes to the wearer
    }

    struct Frame {
        var id: Int
        var name: String
        /// Frame in the upright image: 0...1, origin at the top left.
        var box: CGRect
        var ttc: Double? = nil
    }

    private(set) var items: [Item] = []
    private var nextID = 1

    /// A thing that the camera does not find again stays for this long.
    var keepSeconds: TimeInterval = 1.0
    /// Used when the depth image has no distance for a thing (too far).
    var defaultDepth: Float = 5.0

    func reset() {
        items = []
    }

    /// Takes a new result from the finder. `input` must be the depth image
    /// and the camera of the same frame that the finder used.
    func update(_ found: [ObjectFinder.Found], input: DepthInput, time: TimeInterval) {
        let before = frames(for: input, sorted: false)
        var used = Set<Int>()

        for thing in found {
            let z = ObjectFinder.distance(to: thing.box, in: input, maxRange: 8, alongAxis: true) ?? defaultDepth
            // Middle of the frame to a pixel of the sensor image:
            //   sensor x runs from the top of the upright image to the bottom,
            //   sensor y runs from the right of the upright image to the left.
            let px = Float(thing.box.midY) * Float(input.width)
            let py = (1 - Float(thing.box.midX)) * Float(input.height)
            // Pixel to camera space: +X right and +Y up in the sensor image,
            // and the camera looks along -Z.
            let xc = (px - input.cx) / input.fx * z
            let yc = -(py - input.cy) / input.fy * z
            let world = input.cameraToWorld * SIMD4<Float>(xc, yc, -z, 1)
            let centre = SIMD3<Float>(world.x, world.y, world.z)
            let width = Float(thing.box.width) * Float(input.height) / input.fy * z
            let height = Float(thing.box.height) * Float(input.width) / input.fx * z

            // For the collision check: the size in the image, the direction
            // in the room, and half of the angle that the thing fills.
            let ray = input.cameraToWorld * SIMD4<Float>(xc, yc, -z, 0)
            let bearing = Double(atan2(ray.x, -ray.z))
            let size = Double((thing.box.width * thing.box.height).squareRoot())
            let halfAngle = Double(atan(Float(thing.box.width) * Float(input.height) / input.fy / 2))
            // A frame at the edge of the image shows only a part of the
            // thing, so its size says nothing.
            let whole = thing.box.minX > 0.01 && thing.box.maxX < 0.99 && thing.box.minY > 0.01 && thing.box.maxY < 0.99

            // The same thing as before, if the frames are in the same place.
            let match = before
                .filter { !used.contains($0.id) && ObjectFinder.overlap($0.box, thing.box) > 0.3 }
                .max { ObjectFinder.overlap($0.box, thing.box) < ObjectFinder.overlap($1.box, thing.box) }
            if let match, let index = items.firstIndex(where: { $0.id == match.id }) {
                used.insert(match.id)
                // Move most of the way to the new result. This removes shake.
                items[index].centre = simd_mix(items[index].centre, centre, SIMD3<Float>(repeating: 0.6))
                items[index].width += (width - items[index].width) * 0.6
                items[index].height += (height - items[index].height) * 0.6
                // Keep a good name while the camera has no sure name.
                if thing.name != "Object" || items[index].name == "Person" { items[index].name = thing.name }
                items[index].seenAt = time
                if whole { items[index].looming.feed(size: size, bearing: bearing, time: time) }
                // Only a whole frame says if the thing comes nearer. A car cut
                // off at the edge of the image gets no time to contact.
                items[index].ttc = whole && Looming.vehicles.contains(items[index].name)
                    ? items[index].looming.contact(halfWidth: halfAngle, now: time) : nil
            } else {
                var item = Item(id: nextID, name: thing.name, centre: centre, width: width, height: height, seenAt: time)
                if whole { item.looming.feed(size: size, bearing: bearing, time: time) }
                items.append(item)
                used.insert(nextID)
                nextID += 1
            }
        }

        items.removeAll { time - $0.seenAt > keepSeconds }
        if items.count > ObjectFinder.maxObjects {
            items = Array(items.sorted { $0.seenAt > $1.seenAt }.prefix(ObjectFinder.maxObjects))
        }
    }

    /// Where each thing is in the image of this camera frame. The thing that
    /// the phone points at comes first.
    func frames(for input: DepthInput, sorted: Bool = true) -> [Frame] {
        let toCamera = input.cameraToWorld.inverse
        let full = CGRect(x: 0, y: 0, width: 1, height: 1)
        var out: [Frame] = []
        for item in items {
            let p = toCamera * SIMD4<Float>(item.centre.x, item.centre.y, item.centre.z, 1)
            let z = -p.z
            guard z > 0.2 else { continue }   // behind the camera
            let px = input.cx + input.fx * p.x / z
            let py = input.cy - input.fy * p.y / z
            let u = 1 - py / Float(input.height)
            let v = px / Float(input.width)
            let w = item.width * input.fy / z / Float(input.height)
            let h = item.height * input.fx / z / Float(input.width)
            let box = CGRect(x: CGFloat(u - w / 2), y: CGFloat(v - h / 2), width: CGFloat(w), height: CGFloat(h))
            // Not in view, or only a small part of it is.
            let seen = box.intersection(full)
            guard !seen.isNull, seen.width * seen.height >= 0.25 * box.width * box.height else { continue }
            out.append(Frame(id: item.id, name: item.name, box: seen, ttc: item.ttc))
        }
        guard sorted else { return out }
        func offCentre(_ f: Frame) -> CGFloat { hypot(f.box.midX - 0.5, f.box.midY - 0.5) }
        return out.sorted { offCentre($0) < offCentre($1) }
    }
}
