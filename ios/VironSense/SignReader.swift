import CoreGraphics
import CoreVideo
import Foundation
import Vision

/// Reads the text of a sign in one camera image, on the phone. No image and
/// no text goes to a server, and the image is not kept.
///
/// The wearer starts this with a long press on the temple of the glasses, or
/// with the button in the app. The camera image is used for 1 second at most.
enum SignReader {
    struct Line {
        var text: String
        var box: CGRect         // upright image, 0...1, origin at the bottom left (as Vision gives it)
        var confidence: Float
    }

    /// A sign that was read. `side` is where the sign is in the view of the
    /// camera: "left", "right" or "ahead".
    struct Sign: Equatable {
        var text: String
        var side: String

        /// For the voice: "on your right".
        var place: String { side == "left" ? "on your left" : side == "right" ? "on your right" : "ahead" }
        /// For the glasses: the arrow comes first, so that a long text cannot cut it.
        var shown: String { side == "left" ? "◀ \(text)" : side == "right" ? "▶ \(text)" : text }
    }

    static let window = 1.0     // seconds that camera images are read after the trigger
    static let sideLimit = 0.12 // the middle of the sign is this far from the middle of the image: a side
    static let maxLength = 80

    /// The text of the sign that the camera points at, or "" if there is none.
    static func read(_ image: CVPixelBuffer, orientation: CGImagePropertyOrientation = .right) -> String {
        readSign(image, orientation: orientation)?.text ?? ""
    }

    /// The sign that the camera points at, with its side, or nil if there is
    /// none. `.right` tells Vision that the phone is upright.
    static func readSign(_ image: CVPixelBuffer, orientation: CGImagePropertyOrientation = .right) -> Sign? {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = true
        let handler = VNImageRequestHandler(cvPixelBuffer: image, orientation: orientation, options: [:])
        guard (try? handler.perform([request])) != nil else { return nil }
        let lines = (request.results ?? []).compactMap { seen -> Line? in
            guard let best = seen.topCandidates(1).first else { return nil }
            return Line(text: best.string, box: seen.boundingBox, confidence: best.confidence)
        }
        return pickSign(lines)
    }

    static func pick(_ lines: [Line]) -> String { pickSign(lines)?.text ?? "" }

    /// A camera image has many texts. The sign that the wearer wants is large
    /// and near the middle of the image. This takes the best line, and the
    /// lines of about the same size near it, from the top to the bottom.
    /// The side comes from the middle of these lines in the image.
    static func pickSign(_ lines: [Line]) -> Sign? {
        let good = lines.filter { $0.confidence >= 0.4 && $0.text.trimmingCharacters(in: .whitespaces).count >= 2 }
        func offCentre(_ l: Line) -> CGFloat { hypot(l.box.midX - 0.5, l.box.midY - 0.5) }
        func score(_ l: Line) -> CGFloat { l.box.height * (1.2 - offCentre(l)) }
        guard let best = good.max(by: { score($0) < score($1) }) else { return nil }
        let sign = good.filter {
            $0.box.height >= 0.6 * best.box.height
                && hypot($0.box.midX - best.box.midX, $0.box.midY - best.box.midY) <= max(0.25, 4 * best.box.height)
        }
        // Vision has the origin at the bottom, so a larger y is higher up.
        let ordered = sign.sorted {
            abs($0.box.midY - $1.box.midY) > 0.5 * best.box.height ? $0.box.midY > $1.box.midY : $0.box.minX < $1.box.minX
        }
        let text = ordered.map { $0.text.trimmingCharacters(in: .whitespaces) }.joined(separator: " ")
        let middle = sign.reduce(0) { $0 + $1.box.midX } / CGFloat(sign.count)
        let side = middle < 0.5 - sideLimit ? "left" : middle > 0.5 + sideLimit ? "right" : "ahead"
        return Sign(text: String(text.prefix(maxLength)), side: side)
    }
}
