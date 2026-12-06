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

    static let window = 1.0     // seconds that camera images are read after the trigger
    static let maxLength = 80

    /// The text of the sign that the camera points at, or "" if there is none.
    /// `.right` tells Vision that the phone is upright.
    static func read(_ image: CVPixelBuffer, orientation: CGImagePropertyOrientation = .right) -> String {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = true
        let handler = VNImageRequestHandler(cvPixelBuffer: image, orientation: orientation, options: [:])
        guard (try? handler.perform([request])) != nil else { return "" }
        let lines = (request.results ?? []).compactMap { seen -> Line? in
            guard let best = seen.topCandidates(1).first else { return nil }
            return Line(text: best.string, box: seen.boundingBox, confidence: best.confidence)
        }
        return pick(lines)
    }

    /// A camera image has many texts. The sign that the wearer wants is large
    /// and near the middle of the image. This takes the best line, and the
    /// lines of about the same size near it, from the top to the bottom.
    static func pick(_ lines: [Line]) -> String {
        let good = lines.filter { $0.confidence >= 0.4 && $0.text.trimmingCharacters(in: .whitespaces).count >= 2 }
        func offCentre(_ l: Line) -> CGFloat { hypot(l.box.midX - 0.5, l.box.midY - 0.5) }
        func score(_ l: Line) -> CGFloat { l.box.height * (1.2 - offCentre(l)) }
        guard let best = good.max(by: { score($0) < score($1) }) else { return "" }
        let sign = good.filter {
            $0.box.height >= 0.6 * best.box.height
                && hypot($0.box.midX - best.box.midX, $0.box.midY - best.box.midY) <= max(0.25, 4 * best.box.height)
        }
        // Vision has the origin at the bottom, so a larger y is higher up.
        let ordered = sign.sorted {
            abs($0.box.midY - $1.box.midY) > 0.5 * best.box.height ? $0.box.midY > $1.box.midY : $0.box.minX < $1.box.minX
        }
        let text = ordered.map { $0.text.trimmingCharacters(in: .whitespaces) }.joined(separator: " ")
        return String(text.prefix(maxLength))
    }
}
