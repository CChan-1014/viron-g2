import CoreGraphics
import CoreText
import Foundation
import ImageIO

/// The message that carries one picture to the glasses plugin.
struct ImageMessage: Codable {
    var type = "image"
    var t: Double           // milliseconds since 1970
    var kind: String        // "camera" or "depth"
    var w: Int
    var h: Int
    var png: String         // PNG file, base64
}

/// Makes the small greyscale picture that the glasses show in picture mode.
///
/// One G2 image container is 288 x 144 pixels with 16 levels of green. Black is
/// off, so black parts of the picture are transparent on the glasses.
///
/// The phone is upright, and the sensor image is landscape. The picture is the
/// middle band of the upright image:
///
///     sensor x runs from the top of the upright image to the bottom,
///     sensor y runs from the right of the upright image to the left.
enum GlassesImage {
    static let width = 288
    static let height = 144

    /// Position in the sensor image (0...1 in x and y) for one output pixel.
    @inline(__always)
    private static func source(_ ox: Int, _ oy: Int, band: Float) -> (x: Float, y: Float) {
        let u = (Float(ox) + 0.5) / Float(width)
        let v = (1 - band) / 2 + (Float(oy) + 0.5) / Float(height) * band
        return (v, 1 - u)
    }

    /// Draws a frame and a label ("Chair 1.4 m") for each thing in view.
    /// The frames are in the upright image, and the picture shows only the
    /// middle band of that image, so a frame can be cut at the top or bottom.
    static func mark(_ pixels: inout [UInt8], objects: [SeenObject], band: Float) {
        guard pixels.count == width * height, !objects.isEmpty else { return }
        pixels.withUnsafeMutableBytes { raw in
            guard let context = CGContext(
                data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
                space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return }
            // Core Graphics has the origin at the bottom left. Row 0 of the
            // buffer is the top row of the picture.
            func rect(_ x: CGFloat, _ top: CGFloat, _ w: CGFloat, _ h: CGFloat) -> CGRect {
                CGRect(x: x, y: CGFloat(height) - top - h, width: w, height: h)
            }
            let font = CTFontCreateWithName("Helvetica-Bold" as CFString, 12, nil)
            let limit = CGRect(x: 1.5, y: 1.5, width: CGFloat(width) - 3, height: CGFloat(height) - 3)

            // The main thing is first in the list. Draw it last, on top.
            for object in objects.reversed() {
                let left = CGFloat(object.x) * CGFloat(width)
                let top = (CGFloat(object.y) - CGFloat(1 - band) / 2) / CGFloat(band) * CGFloat(height)
                let w = CGFloat(object.w) * CGFloat(width)
                let h = CGFloat(object.h) / CGFloat(band) * CGFloat(height)
                let frame = rect(left, top, w, h).intersection(limit)
                guard !frame.isNull, frame.width >= 8, frame.height >= 8 else { continue }

                // A white line with a black line on each side shows on bright
                // and on dark parts of the picture.
                context.setStrokeColor(gray: 0, alpha: 1)
                context.setLineWidth(4)
                context.stroke(frame)
                context.setStrokeColor(gray: 1, alpha: 1)
                context.setLineWidth(2)
                context.stroke(frame)

                // Label: on top of the frame if there is room, if not inside it.
                let text = object.label
                let attributes: [NSAttributedString.Key: Any] = [
                    NSAttributedString.Key(kCTFontAttributeName as String): font,
                    NSAttributedString.Key(kCTForegroundColorFromContextAttributeName as String): true,
                ]
                let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attributes))
                let textWidth = CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
                let boxWidth = min(CGFloat(width), textWidth + 6)
                let boxHeight: CGFloat = 14
                let frameTop = CGFloat(height) - frame.maxY
                let labelTop = frameTop >= boxHeight ? frameTop - boxHeight : frameTop
                let labelLeft = max(0, min(CGFloat(width) - boxWidth, frame.minX - 1))
                let box = rect(labelLeft, labelTop, boxWidth, boxHeight)
                context.setFillColor(gray: 1, alpha: 1)
                context.fill(box)
                context.setFillColor(gray: 0, alpha: 1)
                context.textPosition = CGPoint(x: box.minX + 3, y: box.minY + 3.5)
                CTLineDraw(line, context)
            }
        }
    }

    /// Part of the upright image height that a 2:1 picture covers.
    static func band(sensorWidth: Int, sensorHeight: Int) -> Float {
        min(1, Float(sensorHeight) / 2 / Float(sensorWidth))
    }

    /// Depth picture: near things are bright, far things are dim, and places
    /// with no measurement are black.
    static func depth(_ input: DepthInput, maxRange: Float) -> [UInt8] {
        var out = [UInt8](repeating: 0, count: width * height)
        let band = band(sensorWidth: input.width, sensorHeight: input.height)
        let near: Float = 0.3
        for oy in 0..<height {
            for ox in 0..<width {
                let s = source(ox, oy, band: band)
                let x = min(input.width - 1, Int(s.x * Float(input.width)))
                let y = min(input.height - 1, Int(s.y * Float(input.height)))
                let d = input.depth[y * input.rowStride + x]
                if !(d > 0.1 && d <= maxRange) { continue }
                let t = max(0, min(1, (d - near) / (maxRange - near)))
                out[oy * width + ox] = UInt8(40 + 215 * (1 - t) * (1 - t))
            }
        }
        return out
    }

    /// Camera picture from the brightness plane of the camera image, with the
    /// contrast stretched so that 16 levels are enough.
    static func camera(luma: UnsafePointer<UInt8>, width w: Int, height h: Int, rowStride: Int) -> [UInt8] {
        var out = [UInt8](repeating: 0, count: width * height)
        let band = band(sensorWidth: w, sensorHeight: h)
        // One output pixel covers a block of sensor pixels. Average 4 samples.
        let spread = max(1, Int(Float(h) / Float(width) / 4))
        var histogram = [Int](repeating: 0, count: 256)
        for oy in 0..<height {
            for ox in 0..<width {
                let s = source(ox, oy, band: band)
                let x = max(spread, min(w - 1 - spread, Int(s.x * Float(w))))
                let y = max(spread, min(h - 1 - spread, Int(s.y * Float(h))))
                let sum = Int(luma[(y - spread) * rowStride + x - spread]) + Int(luma[(y - spread) * rowStride + x + spread])
                    + Int(luma[(y + spread) * rowStride + x - spread]) + Int(luma[(y + spread) * rowStride + x + spread])
                let value = sum / 4
                out[oy * width + ox] = UInt8(value)
                histogram[value] += 1
            }
        }
        // Stretch between the 2nd and the 98th percentile.
        let total = width * height
        var low = 0, high = 255, count = 0
        for i in 0..<256 { count += histogram[i]; if count >= total / 50 { low = i; break } }
        count = 0
        for i in stride(from: 255, through: 0, by: -1) { count += histogram[i]; if count >= total / 50 { high = i; break } }
        let range = max(16, high - low)
        for i in 0..<out.count {
            out[i] = UInt8(max(0, min(255, (Int(out[i]) - low) * 255 / range)))
        }
        return out
    }

    /// PNG file of the picture. The values are rounded to 16 levels first: the
    /// glasses show no more, and the file is smaller.
    static func png(_ pixels: [UInt8]) -> Data? {
        guard pixels.count == width * height else { return nil }
        let rounded = pixels.map { ($0 & 0xF0) | ($0 >> 4) }
        guard let provider = CGDataProvider(data: Data(rounded) as CFData),
              let image = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 8,
                                  bytesPerRow: width, space: CGColorSpaceCreateDeviceGray(),
                                  bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue),
                                  provider: provider, decode: nil, shouldInterpolate: false,
                                  intent: .defaultIntent) else { return nil }
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return data as Data
    }
}
