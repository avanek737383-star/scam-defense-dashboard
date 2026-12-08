import Foundation
import Vision
import ImageIO
import CoreGraphics

struct Observation: Codable {
    var text: String
    var confidence: Float
    var x: Double
    var y: Double
    var width: Double
    var height: Double
}

struct OCRResult: Codable {
    var lines: [String]
    var observations: [Observation]
}

guard CommandLine.arguments.count > 1 else {
    fputs("Usage: ocr_helper <image-path>\n", stderr)
    exit(1)
}

let imagePath = CommandLine.arguments[1]
let fileURL = URL(fileURLWithPath: imagePath)

guard let imageSource = CGImageSourceCreateWithURL(fileURL as CFURL, nil),
      let cgImage = CGImageSourceCreateImageAtIndex(imageSource, 0, nil) else {
    fputs("Error: Could not load image at \(imagePath)\n", stderr)
    exit(1)
}

var orientation: CGImagePropertyOrientation = .up
if let props = CGImageSourceCopyPropertiesAtIndex(imageSource, 0, nil) as? [CFString: Any],
   let rawOrient = props[kCGImagePropertyOrientation] as? UInt32,
   let parsedOrient = CGImagePropertyOrientation(rawValue: rawOrient) {
    orientation = parsedOrient
}

var observations: [Observation] = []

let request = VNRecognizeTextRequest { req, error in
    if let error = error {
        fputs("Vision error: \(error.localizedDescription)\n", stderr)
        return
    }
    guard let results = req.results as? [VNRecognizedTextObservation] else { return }
    for observation in results {
        guard let candidate = observation.topCandidates(1).first else { continue }
        let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty {
            let box = observation.boundingBox
            observations.append(Observation(
                text: text,
                confidence: candidate.confidence,
                x: Double(box.origin.x),
                y: Double(box.origin.y),
                width: Double(box.size.width),
                height: Double(box.size.height)
            ))
        }
    }
}

request.revision = VNRecognizeTextRequestRevision2
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false

let handler = VNImageRequestHandler(cgImage: cgImage, orientation: orientation, options: [:])
do {
    try handler.perform([request])
} catch {
    fputs("Handler error: \(error.localizedDescription)\n", stderr)
    exit(1)
}

// Sort top-to-bottom (higher y is higher in Vision coordinates), then left-to-right
observations.sort { a, b in
    if abs(a.y - b.y) > 0.015 {
        return a.y > b.y
    }
    return a.x < b.x
}

let lines = observations.map { $0.text }
let ocrResult = OCRResult(lines: lines, observations: observations)

let encoder = JSONEncoder()
encoder.outputFormatting = .prettyPrinted
if let jsonData = try? encoder.encode(ocrResult),
   let jsonString = String(data: jsonData, encoding: .utf8) {
    print(jsonString)
} else {
    exit(1)
}
