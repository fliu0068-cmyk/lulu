import Foundation
import ImageIO
import Vision

// Local thumbnails only. Return indices and visual attributes, never pixels or face data.
let paths = try JSONDecoder().decode(
  [String].self, from: FileHandle.standardInput.readDataToEndOfFile())
let start = Date()
var single = 0
var centered = 0
var checked = 0
var unreadable = 0
var tested = 0
var hits = [[String: Any]]()
func inspect(_ i: Int) {
  let path = paths[i]
  checked += 1
  guard URL(fileURLWithPath: path).resolvingSymlinksInPath().path == path,
    let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
    let meta = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [String: Any],
    let w = meta[kCGImagePropertyPixelWidth as String] as? Int,
    let h = meta[kCGImagePropertyPixelHeight as String] as? Int
  else {
    unreadable += 1
    return
  }
  let rotate = (meta[kCGImagePropertyOrientation as String] as? Int ?? 1) >= 5
  let width = rotate ? h : w
  let height = rotate ? w : h
  let ratio = Double(width) / Double(height)
  guard width >= 90, ratio >= 0.54, ratio <= 1.03 else { return }
  guard
    let image = CGImageSourceCreateThumbnailAtIndex(
      src, 0,
      [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 360,
      ] as CFDictionary)
  else {
    unreadable += 1
    return
  }
  var pixels = [UInt8](repeating: 0, count: 16 * 16 * 4)
  pixels.withUnsafeMutableBytes { raw in
    let ctx = CGContext(
      data: raw.baseAddress, width: 16, height: 16, bitsPerComponent: 8, bytesPerRow: 64,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    ctx?.draw(image, in: CGRect(x: 0, y: 0, width: 16, height: 16))
  }
  var colors = [String: Int]()
  for y in 0..<8 {
    for x in [0, 1, 14, 15] {
      let k = (y * 16 + x) * 4
      let r = Int(pixels[k])
      let g = Int(pixels[k + 1])
      let b = Int(pixels[k + 2])
      let color =
        min(r, g, b) > 192 && max(r, g, b) - min(r, g, b) < 38
        ? "白" : b - r > 42 && b > g && b > 115 ? "蓝" : r - max(g, b) > 60 && r > 135 ? "红" : ""
      if !color.isEmpty { colors[color, default: 0] += 1 }
    }
  }
  let bg = colors.max(by: { $0.value < $1.value })
  let request = VNDetectFaceRectanglesRequest()
  do { try VNImageRequestHandler(cgImage: image).perform([request]) } catch {
    unreadable += 1
    return
  }
  tested += 1
  let size = "\(width)×\(height)"
  let standard = [
    "295×413", "413×579", "413×626", "390×567", "358×441", "480×640", "300×400", "260×378",
    "354×472", "600×800", "240×320", "390×480", "360×480", "150×200", "413×531", "626×826",
    "590×826", "420×560",
  ].contains(size)
  let shade = (bg?.value ?? 0) >= 25
  if standard || (shade && width >= 180 && abs(ratio - 0.73) < 0.055) {
    hits.append([
      "index": i, "color": shade ? bg!.key : "", "size": size, "face": false,
      "score": (standard ? 3 : 1) + (shade ? 1 : 0),
    ])
  }
  guard let faces = request.results, faces.count == 1 else { return }
  single += 1
  let box = faces[0].boundingBox
  guard abs(box.midX - 0.5) < 0.17, box.width > 0.24, box.width < 0.92, box.midY > 0.33 else {
    return
  }
  centered += 1
  let solid = (bg?.value ?? 0) >= 20
  let score =
    (solid ? 6 : 0) + (abs(ratio - 0.72) < 0.095 ? 3 : 0) + (abs(box.midX - 0.5) < 0.06 ? 2 : 0)
    + (box.width > 0.36 ? 2 : 0)
  if score >= 6 {
    if standard || (shade && width >= 180 && abs(ratio - 0.73) < 0.055) { hits.removeLast() }
    hits.append([
      "index": i, "face": true, "color": solid ? bg!.key : "", "size": "\(width)×\(height)",
      "score": score,
    ])
  }
}
for i in paths.indices {
  if Date().timeIntervalSince(start) > 22 { break }
  autoreleasepool { inspect(i) }
}
let result: [String: Any] = [
  "single": single, "centered": centered, "checked": checked, "unreadable": unreadable,
  "tested": tested, "hits": hits,
]
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: result))
