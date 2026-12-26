// Passive, single-window only. Window titles, document names and process
// identifiers never leave this process. Listing does not allocate an image.
import AppKit
import ApplicationServices
import CryptoKit
import Foundation
import IOKit
import ScreenCaptureKit
import Security

private let doubao = "com.bot.pc.doubao"

private func emit(_ obj: [String: Any]) -> Never {
  guard let data = try? JSONSerialization.data(withJSONObject: obj, options: [.withoutEscapingSlashes])
  else { exit(70) }
  FileHandle.standardOutput.write(data)
  exit(0)
}
private func stop(_ state: String) -> Never { emit(["state": state]) }

private func locked() -> Bool? {
  guard let info = CGSessionCopyCurrentDictionary() as? [String: Any],
    info[kCGSessionOnConsoleKey as String] as? Bool == true,
    info[kCGSessionLoginDoneKey as String] as? Bool == true,
    info[kCGSessionUserIDKey as String] as? uid_t == getuid()
  else { return nil }
  // Some unlocked sessions omit the per-session flag. Require an explicit
  // console reading, and treat a second signal as an independent veto.
  let root = IORegistryGetRootEntry(kIOMainPortDefault)
  guard root != IO_OBJECT_NULL else { return nil }
  defer { IOObjectRelease(root) }
  guard let value = IORegistryEntryCreateCFProperty(
    root, "IOConsoleLocked" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue(),
    CFGetTypeID(value) == CFBooleanGetTypeID(), let console = value as? Bool
  else { return nil }
  if let flag = info["CGSSessionScreenIsLocked"] {
    guard CFGetTypeID(flag as CFTypeRef) == CFBooleanGetTypeID(), let other = flag as? Bool
    else { return nil }
    if other { return true }
  }
  return console
}

private func checkAccess() {
  guard let flag = locked() else { stop("inaccessible") }
  guard !flag else { stop("locked") }
  guard AXIsProcessTrusted() else { stop("denied") }
  guard CGPreflightScreenCaptureAccess() else { stop("screen-denied") }
}

private func signed(_ pid: pid_t, _ bundle: String) -> Bool {
  let attrs = [kSecGuestAttributePid as String: NSNumber(value: pid)] as CFDictionary
  var guest: SecCode?
  guard SecCodeCopyGuestWithAttributes(nil, attrs, [], &guest) == errSecSuccess, let guest
  else { return false }
  var requirement: SecRequirement?
  if bundle == doubao {
    let rule =
      #"anchor apple generic and identifier "com.bot.pc.doubao" and certificate leaf[subject.OU] = "96L78H6LMH""#
    guard SecRequirementCreateWithString(rule as CFString, [], &requirement) == errSecSuccess,
      requirement != nil else { return false }
  }
  return SecCodeCheckValidity(guest, [], requirement) == errSecSuccess
}

// NSRunningApplication.launchDate can be nil for a directly launched bundle.
// A PID by itself is reusable. Pin the kernel-reported start time and owner.
private func incarnation(_ pid: pid_t) -> String {
  var info = proc_bsdinfo()
  let size = Int32(MemoryLayout<proc_bsdinfo>.size)
  guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
    info.pbi_pid == UInt32(pid), info.pbi_uid == getuid(), info.pbi_start_tvsec > 0
  else { stop("inaccessible") }
  return String(info.pbi_start_tvsec) + "." + String(info.pbi_start_tvusec)
}

@MainActor private func resolve(_ name: String) -> NSRunningApplication {
  let alias = ["豆包", "doubao", doubao].contains(name.lowercased())
  let apps = NSWorkspace.shared.runningApplications.filter { app in
    guard !app.isTerminated, let id = app.bundleIdentifier else { return false }
    if alias { return id == doubao }
    return id == name || (app.activationPolicy == .regular && app.localizedName == name)
  }
  guard !apps.isEmpty else { stop("unknown-app") }
  guard apps.count == 1, let app = apps.first else { stop("ambiguous-app") }
  guard !app.isHidden else { stop("no-window") }
  guard let id = app.bundleIdentifier, signed(app.processIdentifier, id) else { stop("unsigned-app") }
  return app
}

private func attribute(_ node: AXUIElement, _ key: String) -> CFTypeRef? {
  var result: CFTypeRef?
  guard AXUIElementCopyAttributeValue(node, key as CFString, &result) == .success else { return nil }
  return result
}

private func frame(_ node: AXUIElement) -> CGRect? {
  guard let raw = attribute(node, "AXFrame"), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
  var rect = CGRect.zero
  guard AXValueGetValue(raw as! AXValue, .cgRect, &rect), !rect.isEmpty, !rect.isInfinite,
    rect.minX.isFinite, rect.minY.isFinite, rect.width.isFinite, rect.height.isFinite,
    rect.width >= 100, rect.height >= 80 else { return nil }
  return rect
}

private func identity(_ fields: [String]) -> String {
  guard let bytes = try? JSONEncoder().encode(fields) else { stop("unsupported") }
  return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
}

private struct Target {
  let id: String
  let node: AXUIElement
  let window: SCWindow
  var row: [String: Any] {
    let rect = window.frame
    return ["id": id, "x": Int(rect.minX), "y": Int(rect.minY),
            "width": Int(rect.width), "height": Int(rect.height)]
  }
}

@MainActor private func candidates(_ name: String) async throws -> [Target] {
  checkAccess()
  let app = resolve(name)
  let pid = app.processIdentifier
  guard let bundle = app.bundleIdentifier else { stop("unsupported") }
  let launched = incarnation(pid)
  let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
  checkAccess()
  guard !app.isTerminated, !app.isHidden, resolve(name).processIdentifier == pid,
    incarnation(pid) == launched else { stop("stale") }
  let process = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(process, 0.5)
  guard let nodes = attribute(process, "AXWindows") as? [AXUIElement], nodes.count <= 50
  else { stop("inaccessible") }
  let windows = content.windows.filter {
    $0.owningApplication?.processID == pid && $0.owningApplication?.bundleIdentifier == bundle
      && $0.windowLayer == 0 && $0.isOnScreen && $0.isActive && $0.windowID != 0
      && $0.frame.width >= 100 && $0.frame.height >= 80
  }
  guard !windows.isEmpty else { stop("no-window") }
  guard windows.count <= 9 else { stop("ambiguous") }
  let standard = nodes.filter {
    attribute($0, "AXRole") as? String == "AXWindow"
      && attribute($0, "AXSubrole") as? String == "AXStandardWindow"
      && attribute($0, "AXMinimized") as? Bool == false
  }
  var result: [Target] = []
  for window in windows {
    let matches = standard.filter { frame($0) == window.frame }
    guard matches.count == 1, let node = matches.first,
      !result.contains(where: { CFEqual($0.node, node) || $0.window.windowID == window.windowID })
    else { stop("ambiguous") }
    let id = identity([
      bundle, String(pid), launched, String(window.windowID),
      NSStringFromRect(window.frame), window.title ?? "", attribute(node, "AXTitle") as? String ?? "",
      attribute(node, "AXDocument") as? String ?? "", attribute(node, "AXIdentifier") as? String ?? "",
    ])
    result.append(Target(id: id, node: node, window: window))
  }
  checkAccess()
  return result
}

@MainActor private func capture(_ name: String, _ target: Target) async throws -> Never {
  let window = target.window
  let filter = SCContentFilter(desktopIndependentWindow: window)
  let config = SCStreamConfiguration()
  config.showsCursor = false
  config.ignoreShadowsSingleWindow = true
  if #available(macOS 14.2, *) { config.includeChildWindows = false }
  let scale = min(CGFloat(filter.pointPixelScale), 2048 / max(window.frame.width, window.frame.height))
  guard scale.isFinite, scale > 0 else { stop("unsupported") }
  config.width = Int(window.frame.width * scale)
  config.height = Int(window.frame.height * scale)
  guard frame(target.node) == window.frame, window.isOnScreen else { stop("stale") }
  checkAccess()
  let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
  let after = try await candidates(name)
  guard after.contains(where: { $0.id == target.id && CFEqual($0.node, target.node) })
  else { stop("stale") }
  guard let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]),
    !data.isEmpty, data.count <= 8 * 1024 * 1024 else { stop("capture-failed") }
  checkAccess()
  emit(["state": "image", "id": target.id, "png": data.base64EncodedString()])
}

@main struct LuluWindow {
  @MainActor static func main() async {
    let args = Array(CommandLine.arguments.dropFirst())
    if args == ["check"] {
      emit(["unlocked": locked() == false, "accessibility": AXIsProcessTrusted(),
            "screenCapture": CGPreflightScreenCaptureAccess()])
    }
    guard (args.count == 2 && args[0] == "list") ||
      (args.count == 3 && args[0] == "capture" &&
       args[2].range(of: #"\A[a-f0-9]{64}\z"#, options: .regularExpression) != nil),
      !args[1].isEmpty, args[1].utf16.count <= 96,
      args[1].range(of: #"[\p{C}\p{Zl}\p{Zp}/\\]"#, options: .regularExpression) == nil
    else { exit(64) }
    _ = NSApplication.shared
    do {
      let items = try await candidates(args[1])
      if args[0] == "list" { emit(["state": "windows", "windows": items.map(\.row)]) }
      guard let target = items.first(where: { $0.id == args[2] }) else { stop("stale") }
      try await capture(args[1], target)
    } catch { stop("capture-failed") }
  }
}
