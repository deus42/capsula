import AppKit
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

struct Box: Decodable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct Crop: Decodable {
    let key: Int
    let source: String
    let destination: String
    let box: Box
}

struct Sheet: Decodable {
    let sources: [String]
    let destination: String
}

struct Preview: Decodable {
    let key: Int
    let source: String
    let destination: String
}

func uprightImage(_ file: String, maxPixelSize: Int? = nil) -> CGImage? {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: file) as CFURL, nil),
          let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = info[kCGImagePropertyPixelWidth] as? Int,
          let height = info[kCGImagePropertyPixelHeight] as? Int else { return nil }
    // Crop inputs keep their full resolution. Analysis previews are smaller.
    let options = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: maxPixelSize ?? max(width, height)
    ] as CFDictionary
    return CGImageSourceCreateThumbnailAtIndex(source, 0, options)
}

func faces(in image: CGImage) throws -> [CGRect] {
    let request = VNDetectFaceRectanglesRequest()
    try VNImageRequestHandler(cgImage: image, orientation: .up).perform([request])
    return (request.results ?? []).map { face in
        let box = face.boundingBox
        return CGRect(x: box.minX, y: 1 - box.maxY, width: box.width, height: box.height)
    }
}

func preview(_ entry: Preview) throws -> Bool {
    guard let image = uprightImage(entry.source, maxPixelSize: 1600),
          let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
          let canvas = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                                 space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
    let width = CGFloat(image.width), height = CGFloat(image.height)
    canvas.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    canvas.setFillColor(CGColor(gray: 0.35, alpha: 1))
    for face in try faces(in: image) {
        let covered = face.insetBy(dx: -face.width * 0.12, dy: -face.height * 0.12)
        let region = CGRect(x: covered.minX * width, y: (1 - covered.maxY) * height,
                            width: covered.width * width, height: covered.height * height)
        canvas.fill(region.integral)
    }
    guard let masked = canvas.makeImage() else { return false }
    return saveImage(masked, to: entry.destination, type: .jpeg,
                     options: [kCGImageDestinationLossyCompressionQuality: 0.87] as CFDictionary)
}

func saveImage(_ image: CGImage, to file: String, type: UTType = .png, options: CFDictionary? = nil) -> Bool {
    guard let out = CGImageDestinationCreateWithURL(URL(fileURLWithPath: file) as CFURL, type.identifier as CFString, 1, nil) else { return false }
    CGImageDestinationAddImage(out, image, options)
    return CGImageDestinationFinalize(out)
}

func downscale(_ image: CGImage, maxEdge: Int) -> CGImage {
    let longest = max(image.width, image.height)
    guard longest > maxEdge else { return image }
    let scale = CGFloat(maxEdge) / CGFloat(longest)
    let w = max(1, Int((CGFloat(image.width) * scale).rounded()))
    let h = max(1, Int((CGFloat(image.height) * scale).rounded()))
    guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                              space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return image }
    ctx.interpolationQuality = .high
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    return ctx.makeImage() ?? image
}

func crop(_ entry: Crop, image: CGImage, faces sourceFaces: [CGRect]) throws -> Bool {
    let b = entry.box
    guard b.x >= 0, b.y >= 0, b.width > 0, b.height > 0, b.x + b.width <= 1, b.y + b.height <= 1 else { return false }
    let rect = CGRect(x: b.x * Double(image.width), y: b.y * Double(image.height), width: b.width * Double(image.width), height: b.height * Double(image.height)).integral
    guard rect.width >= 48, rect.height >= 48 else { return false }
    let area = CGRect(x: rect.minX / CGFloat(image.width), y: rect.minY / CGFloat(image.height), width: rect.width / CGFloat(image.width), height: rect.height / CGFloat(image.height))
    // A face truncated by a crop may not be detected on the crop itself.
    guard !sourceFaces.contains(where: { $0.insetBy(dx: -$0.width * 0.04, dy: -$0.height * 0.04).intersects(area) }),
          let piece = image.cropping(to: rect), try faces(in: piece).isEmpty else { return false }
    return saveImage(downscale(piece, maxEdge: 1536), to: entry.destination)
}

func makeSheet(_ entry: Sheet) throws {
    let pictures = entry.sources.compactMap { uprightImage($0) }
    guard !pictures.isEmpty, pictures.count == entry.sources.count else { throw CocoaError(.fileReadCorruptFile) }
    let cell = 500, columns = min(3, pictures.count)
    let rows = (pictures.count + columns - 1) / columns
    let image = NSImage(size: NSSize(width: columns * cell, height: rows * cell), flipped: false) { bounds in
        NSColor.white.setFill()
        bounds.fill()
        for (index, picture) in pictures.enumerated() {
            let x = CGFloat((index % columns) * cell)
            let y = CGFloat((rows - index / columns - 1) * cell)
            let label = CGRect(x: x + 12, y: y + 10, width: 70, height: 38)
            String(index + 1).draw(in: label, withAttributes: [.font: NSFont.boldSystemFont(ofSize: 30), .foregroundColor: NSColor.black])
            let scale = min(470 / CGFloat(picture.width), 430 / CGFloat(picture.height))
            let width = CGFloat(picture.width) * scale, height = CGFloat(picture.height) * scale
            let rect = CGRect(x: x + (CGFloat(cell) - width) / 2, y: y + 45 + (430 - height) / 2, width: width, height: height)
            NSImage(cgImage: picture, size: .zero).draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1)
        }
        return true
    }
    guard let tiff = image.tiffRepresentation, let pixels = NSBitmapImageRep(data: tiff),
          let data = pixels.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
    try data.write(to: URL(fileURLWithPath: entry.destination), options: .atomic)
}

struct BodyCrop: Decodable {
    let source: String
    let destination: String
}

struct BodyCropResult: Encodable {
    let ok: Bool
    /// nil when nothing in the photo can tell (no face and no body pose): never certified as full length by guess.
    let fullBody: Bool?
    let bodyFrac: Double

    enum CodingKeys: String, CodingKey { case ok, fullBody, bodyFrac }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(ok, forKey: .ok)
        if let fullBody { try c.encode(fullBody, forKey: .fullBody) } else { try c.encodeNil(forKey: .fullBody) }
        try c.encode(bodyFrac, forKey: .bodyFrac)
    }
}

let landmarkConfidence: Float = 0.3

/// Every body pose Vision finds on the photo (empty when it finds nobody or fails).
func bodyPoses(in image: CGImage) -> [VNHumanBodyPoseObservation] {
    let request = VNDetectHumanBodyPoseRequest()
    do {
        try VNImageRequestHandler(cgImage: image, orientation: .up).perform([request])
    } catch {
        return []
    }
    return request.results ?? []
}

/// A pose's confident points in image space (origin top-left, 0…1).
func confidentPoints(_ pose: VNHumanBodyPoseObservation) -> [CGPoint] {
    guard let points = try? pose.recognizedPoints(.all) else { return [] }
    return points.values.filter { $0.confidence >= landmarkConfidence }.map { CGPoint(x: $0.location.x, y: 1 - $0.location.y) }
}

/// Which body pose is the person the photo is of.
enum PosePick {
    case matched(VNHumanBodyPoseObservation)
    /// Poses were found but none agrees unambiguously with the face: full length stays unknown.
    case ambiguous
    /// No pose at all.
    case none
}

let headJoints: [VNHumanBodyPoseObservation.JointName] = [.nose, .leftEye, .rightEye, .leftEar, .rightEar, .neck]

/// Confident head landmarks of a pose (nose, eyes, ears, neck) in image space (origin top-left, 0…1).
func headPoints(_ pose: VNHumanBodyPoseObservation) -> [(VNHumanBodyPoseObservation.JointName, CGPoint)] {
    headJoints.compactMap { joint in
        guard let p = try? pose.recognizedPoint(joint), p.confidence >= landmarkConfidence else { return nil }
        return (joint, CGPoint(x: p.location.x, y: 1 - p.location.y))
    }
}

/// How many of a pose's head landmarks fall inside the face box or right next to it (the neck just below the chin).
func headAgreement(_ pose: VNHumanBodyPoseObservation, face: CGRect) -> Int {
    let near = face.insetBy(dx: -face.width * 0.35, dy: -face.height * 0.35)
    let neck = CGRect(x: near.minX, y: near.minY, width: near.width, height: near.height + face.height * 0.75)
    return headPoints(pose).filter { joint, point in (joint == .neck ? neck : near).contains(point) }.count
}

/// The person the photo is of. With a face: the one pose whose head landmarks sit on that face (a tie or no match is
/// ambiguous, never a guess from the body's mean position). Without a face: the pose spanning the most of the frame.
func primaryPose(_ poses: [VNHumanBodyPoseObservation], face: CGRect?) -> PosePick {
    let measured = poses.compactMap { pose -> (VNHumanBodyPoseObservation, [CGPoint])? in
        let pts = confidentPoints(pose)
        return pts.isEmpty ? nil : (pose, pts)
    }
    guard !measured.isEmpty else { return .none }
    if let face {
        let scored = measured.map { ($0.0, headAgreement($0.0, face: face)) }.filter { $0.1 > 0 }.sorted { $0.1 > $1.1 }
        guard let best = scored.first else { return .ambiguous }
        if scored.count > 1 && scored[1].1 == best.1 { return .ambiguous }
        return .matched(best.0)
    }
    func span(_ pts: [CGPoint]) -> Double {
        let xs = pts.map { $0.x }, ys = pts.map { $0.y }
        return (xs.max()! - xs.min()!) * (ys.max()! - ys.min()!)
    }
    guard let widest = measured.max(by: { span($0.1) < span($1.1) })?.0 else { return .none }
    return .matched(widest)
}

/// Knees or ankles of that person, confidently seen and strictly inside the kept part of the photo (cropTop…1).
func lowerBodyInside(_ pose: VNHumanBodyPoseObservation, cropTop: Double) -> Bool {
    let joints: [VNHumanBodyPoseObservation.JointName] = [.leftKnee, .rightKnee, .leftAnkle, .rightAnkle]
    for joint in joints {
        guard let point = try? pose.recognizedPoint(joint), point.confidence >= landmarkConfidence else { continue }
        let y = 1 - Double(point.location.y)
        if y > cropTop && y < 1.0 { return true }
    }
    return false
}

func bodyCrop(_ entry: BodyCrop) throws -> BodyCropResult {
    let failed = BodyCropResult(ok: false, fullBody: nil, bodyFrac: 0)
    guard let image = uprightImage(entry.source), image.width >= 48, image.height >= 64 else { return failed }
    let detected = try faces(in: image)
    let largestFace = detected.max(by: { $0.width * $0.height < $1.width * $1.height })
    let pose = primaryPose(bodyPoses(in: image), face: largestFace)
    let startY: Double
    if detected.isEmpty {
        startY = 0
    } else {
        let maxBottom = detected.map { Double($0.maxY) }.max() ?? 0
        let maxH = detected.map { Double($0.height) }.max() ?? 0
        // Leave enough margin below tilted chins/jaws; when the person's neck landmark is confidently below that,
        // start at the suprasternal notch so no chin tip ever peeks into the headless build crop.
        var topFrac = min(0.62, max(0.12, maxBottom + maxH * 0.42))
        if case .matched(let person) = pose,
           let neck = try? person.recognizedPoint(.neck),
           neck.confidence >= landmarkConfidence {
            let neckY = 1 - Double(neck.location.y)
            if neckY > topFrac && neckY <= min(0.62, maxBottom + maxH * 0.95) {
                topFrac = neckY
            }
        }
        startY = topFrac
    }
    let w = image.width, h = image.height
    for shift in [0.0, 0.06, 0.12] {
        let top = max(0, min(h - 64, Int((min(0.68, startY + shift) * Double(h)).rounded())))
        let cropH = h - top
        guard cropH >= 64 else { continue }
        let rect = CGRect(x: 0, y: top, width: w, height: cropH)
        guard let piece = image.cropping(to: rect), try faces(in: piece).isEmpty else { continue }
        guard saveImage(downscale(piece, maxEdge: 1536), to: entry.destination) else { return failed }
        // The primary person's knees or ankles inside the crop decide; without any pose, the crop's height against a
        // detected face (a full-length photo is about 7–8 heads tall) stands in; with neither, it stays unknown.
        let cropTop = Double(top) / Double(h)
        let fullBody: Bool?
        switch pose {
        case .matched(let person):
            fullBody = lowerBodyInside(person, cropTop: cropTop)
        case .ambiguous:
            fullBody = nil
        case .none:
            if let face = largestFace, face.height > 0 {
                fullBody = Double(cropH) / (Double(face.height) * Double(h)) >= 5.2
            } else {
                fullBody = nil
            }
        }
        return BodyCropResult(ok: true, fullBody: fullBody, bodyFrac: Double(cropH) / Double(h))
    }
    return failed
}

let command = CommandLine.arguments[1]
let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2]))
if command == "crop" {
    let entries = try JSONDecoder().decode([Crop].self, from: data)
    var seen: [String: (CGImage, [CGRect])] = [:]
    var accepted: [Int] = []
    for entry in entries {
        do {
            if seen[entry.source] == nil, let image = uprightImage(entry.source) {
                seen[entry.source] = (image, try faces(in: image))
            }
            if let (image, sourceFaces) = seen[entry.source], try crop(entry, image: image, faces: sourceFaces) {
                accepted.append(entry.key)
            }
        } catch {
            // A failed photo check can never make the crop usable.
            continue
        }
    }
    print(String(decoding: try JSONEncoder().encode(accepted), as: UTF8.self))
} else if command == "preview" {
    let entries = try JSONDecoder().decode([Preview].self, from: data)
    let accepted = entries.compactMap { entry in (try? preview(entry)) == true ? entry.key : nil }
    print(String(decoding: try JSONEncoder().encode(accepted), as: UTF8.self))
} else if command == "sheet" {
    try makeSheet(JSONDecoder().decode(Sheet.self, from: data))
} else if command == "bodycrop" {
    let result = try bodyCrop(JSONDecoder().decode(BodyCrop.self, from: data))
    print(String(decoding: try JSONEncoder().encode(result), as: UTF8.self))
} else {
    throw CocoaError(.featureUnsupported)
}
