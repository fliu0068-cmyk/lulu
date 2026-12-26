// Two disposable, identically titled fixtures. No document or user content.
import AppKit

let colors: [[NSColor]] = [
  [.red, .green, .blue, .yellow],
  [.cyan, .magenta, .yellow, .red],
]
if CommandLine.arguments.dropFirst().first == "verify" {
  let data = FileHandle.standardInput.readDataToEndOfFile()
  guard let rep = NSBitmapImageRep(data: data), rep.pixelsWide > 0, rep.pixelsHigh > 0 else { exit(1) }
  // Display profiles transform RGB levels. Require the four distinct channel
  // patterns in their exact positions and reject low-contrast or blank frames.
  let expected = [[1, 2], [0, 2], [0, 1], [0]]
  for i in 0..<4 {
    let x = rep.pixelsWide * (i % 2 == 0 ? 1 : 3) / 4
    let y = rep.pixelsHigh * (i < 2 ? 3 : 1) / 4
    guard let color = rep.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { exit(2) }
    let rgb = [color.redComponent, color.greenComponent, color.blueComponent]
    let high = expected[i].map { rgb[$0] }.min()!
    let low = rgb.indices.filter { !expected[i].contains($0) }.map { rgb[$0] }.max()!
    guard high > 0.7, high - low > 0.25 else { exit(2) }
  }
  print("four markers")
  exit(0)
}

let app = NSApplication.shared
func sample(_ n: Int) -> NSWindow {
  let window = NSWindow(
    contentRect: NSRect(x: 65 + n * 290, y: 95, width: 260, height: 176),
    styleMask: [.titled, .closable], backing: .buffered, defer: false)
  window.title = "Lulu · Synthetic"
  window.isReleasedWhenClosed = false
  for index in 0..<4 {
    let panel = NSView(frame: NSRect(x: (index % 2) * 130, y: (index / 2) * 88, width: 130, height: 88))
    panel.wantsLayer = true
    panel.layer?.backgroundColor = colors[n][index].cgColor
    window.contentView?.addSubview(panel)
  }
  window.orderFrontRegardless()
  return window
}
let left = sample(0)
var right = sample(1)
FileHandle.standardInput.readabilityHandler = { handle in
  let data = handle.availableData
  DispatchQueue.main.async {
    if data.isEmpty { NSApp.terminate(nil); return }
    right.close()
    right = sample(1)
    print("replaced")
    fflush(stdout)
  }
}
Timer.scheduledTimer(withTimeInterval: 35, repeats: false) { _ in NSApp.terminate(nil) }
print("ready")
fflush(stdout)
app.run()
