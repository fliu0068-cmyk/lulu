// A passive reader for the verified Doubao desktop sidebar layout.
// Never activate an app, click a row, capture a screen or read the chat pane.
import AppKit
import ApplicationServices
import Foundation
import Security

let bundleID = "com.bot.pc.doubao"
let supportedVersion = "2.41.16"
let chatPrefix = "chrome://doubao-chat/chat/"

func output(_ value: [String: Any]) -> Never {
  guard let data = try? JSONSerialization.data(withJSONObject: value) else { exit(70) }
  FileHandle.standardOutput.write(data)
  print("")
  exit(0)
}

func standardWindows(_ app: NSRunningApplication) -> [AXUIElement] {
  let a = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetMessagingTimeout(a, 0.5)
  guard !app.isHidden, let ws = attribute(a, "AXWindows") as? [AXUIElement], ws.count <= 50 else {
    return []
  }
  return ws.filter { w in
    guard role(w) == "AXWindow", attribute(w, "AXSubrole") as? String == "AXStandardWindow",
      attribute(w, "AXMinimized") as? Bool == false,
      let bounds = frame(w)
    else { return false }
    return bounds.width >= 100 && bounds.height >= 80
  }
}

func reply(_ state: String) -> Never { output(["state": state]) }

// Only numeric conversation links in the sidebar have this field contract.
// In this build the accessibility label ends in fixed action names. Reject
// unexpected chrome instead of treating the entire label as a title.
// The action label alone is insufficient. The independent AXTitle field
// must agree in full. Never derive a title by splitting a mixed preview.
func title(_ address: String, _ label: String, _ field: String) -> String? {
  guard
    address.range(
      of: #"\Achrome://doubao-chat/chat/[0-9]{1,24}\z"#,
      options: .regularExpression) != nil
  else { return nil }
  if label == "主对话 更多" { return field == "主对话" ? field : nil }
  let suffix = " 归档对话 更多"
  guard label.hasSuffix(suffix) else { return nil }
  let value = String(label.dropLast(suffix.count))
  guard value == field, !value.isEmpty, value.utf16.count <= 160,
    value.trimmingCharacters(in: .whitespacesAndNewlines) == value,
    value.range(of: #"[\p{C}\p{Zl}\p{Zp}]"#, options: .regularExpression) == nil,
    !value.hasSuffix("…"), !value.hasSuffix("..."), !value.contains(suffix)
  else { return nil }
  return value
}

func attribute(_ node: AXUIElement, _ key: String) -> CFTypeRef? {
  var result: CFTypeRef?
  guard AXUIElementCopyAttributeValue(node, key as CFString, &result) == .success else {
    return nil
  }
  return result
}
func role(_ node: AXUIElement) -> String {
  attribute(node, "AXRole") as? String ?? ""
}
func children(_ node: AXUIElement) -> [AXUIElement]? {
  guard let nodes = attribute(node, "AXChildren") as? [AXUIElement],
    nodes.count <= 100
  else { return nil }
  return nodes
}
func frame(_ node: AXUIElement) -> CGRect? {
  guard let raw = attribute(node, "AXFrame"), CFGetTypeID(raw) == AXValueGetTypeID() else {
    return nil
  }
  var rect = CGRect.zero
  guard AXValueGetValue(raw as! AXValue, .cgRect, &rect), !rect.isEmpty, !rect.isInfinite,
    rect.minX.isFinite, rect.minY.isFinite
  else { return nil }
  return rect
}
func address(_ node: AXUIElement) -> String? {
  guard role(node) == "AXLink" else { return nil }
  for key in ["AXURL", "AXValue"] {
    let raw = attribute(node, key)
    if let url = raw as? URL { return url.absoluteString }
    if let value = raw as? String, value.hasPrefix(chatPrefix) { return value }
  }
  return nil
}

// Chromium's macOS AX bridge adds layout groups between each section and
// its rows. Identify the section headings first, before reading any links.
func sidebar(_ window: AXUIElement, _ bounds: CGRect) -> (CGRect, [AXUIElement])? {
  var budget = 300
  var found: [(CGRect, [AXUIElement])] = []
  let expected = ["置顶 对话列表设置", "项目 新建项目 对话列表设置", "最近 对话列表设置"]
  func visit(_ node: AXUIElement, _ depth: Int, _ web: Bool) {
    guard depth <= 22, budget > 0 else { return }
    budget -= 1
    let kind = role(node)
    guard ["AXWindow", "AXGroup", "AXWebArea", "AXScrollArea", "AXSplitGroup"].contains(kind),
      let nodes = children(node)
    else { return }
    let inside = web || kind == "AXWebArea"
    if inside && kind == "AXGroup", let box = frame(node) {
      guard box.minX < bounds.minX + bounds.width * 0.4 else { return }
      if box.maxX < bounds.midX && nodes.count == expected.count {
        var headings: [String] = []
        var links: [AXUIElement] = []
        for section in nodes {
          guard role(section) == "AXGroup", let items = children(section),
            let first = items.first, role(first) == "AXButton",
            let name = attribute(first, "AXTitle") as? String, expected.contains(name)
          else { return }
          headings.append(name)
          for row in items.dropFirst() {
            guard role(row) == "AXGroup", let kids = children(row), kids.count == 1,
              let link = kids.first, role(link) == "AXLink"
            else { return }
            links.append(link)
          }
        }
        if headings == expected {
          found.append((bounds.intersection(box), links))
          return
        }
      }
    }
    for child in nodes { visit(child, depth + 1, inside) }
  }
  visit(window, 0, false)
  return budget > 0 && found.count == 1 ? found.first : nil
}

// Hit-test the label, not just its frame. A virtualized or occluded row can
// exist in AXChildren without any pixels belonging to it on screen.
func exposed(_ link: AXUIElement, _ box: CGRect, _ system: AXUIElement) -> Bool {
  for x in [box.minX + 3, box.midX] {
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(system, Float(x), Float(box.midY), &hit) == .success,
      var element = hit
    else { return false }
    for _ in 0..<4 {
      if CFEqual(element, link) { break }
      guard let parent = attribute(element, "AXParent"),
        CFGetTypeID(parent) == AXUIElementGetTypeID()
      else { return false }
      element = parent as! AXUIElement
    }
    guard CFEqual(element, link) else { return false }
  }
  return true
}

func visibleNames(_ window: AXUIElement) -> [String]? {
  guard let bounds = frame(window), let (viewport, nodes) = sidebar(window, bounds),
    !viewport.isEmpty
  else { return nil }
  var rows: [String] = []
  var seen = Set<String>()
  let system = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(system, 0.4)
  for link in nodes {
    guard role(link) == "AXLink", let box = frame(link) else { return nil }
    guard box.height >= 22, viewport.contains(box), exposed(link, box, system) else { continue }
    guard let uri = address(link) else { return nil }
    if uri.hasPrefix(chatPrefix + "notice/") { continue }
    guard seen.insert(uri).inserted,
      let field = attribute(link, "AXTitle") as? String, !field.isEmpty,
      let label = attribute(link, "AXDescription") as? String,
      let name = title(uri, label, field), frame(link) == box, address(link) == uri,
      attribute(link, "AXTitle") as? String == field
    else { return nil }
    guard exposed(link, box, system) else { return nil }
    rows.append(name)
  }
  // No positive evidence of an empty sidebar in this layout.
  return rows.isEmpty || rows.count > 50 ? nil : rows
}

// Check the running code, not just a bundle with a matching name.
func signedClient(_ pid: pid_t) -> Bool {
  let attributes = [kSecGuestAttributePid as String: NSNumber(value: pid)] as CFDictionary
  var code: SecCode?
  var rule: SecRequirement?
  let requirement =
    #"anchor apple generic and identifier "com.bot.pc.doubao" and certificate leaf[subject.OU] = "96L78H6LMH""#
  guard SecCodeCopyGuestWithAttributes(nil, attributes, [], &code) == errSecSuccess,
    let code, SecRequirementCreateWithString(requirement as CFString, [], &rule) == errSecSuccess,
    let rule
  else { return false }
  return SecCodeCheckValidity(code, [], rule) == errSecSuccess
}

func requireUnlockedSession() {
  guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
    session[kCGSessionOnConsoleKey as String] as? Bool == true,
    session[kCGSessionLoginDoneKey as String] as? Bool == true
  else { reply("inaccessible") }
  guard let locked = session["CGSSessionScreenIsLocked"] as? Bool else { reply("inaccessible") }
  if locked { reply("locked") }
}

func trusted() -> Bool { AXIsProcessTrustedWithOptions(nil) }

func readTitles() {
  requireUnlockedSession()
  guard trusted() else { reply("denied") }
  guard let app = NSWorkspace.shared.frontmostApplication, app.bundleIdentifier == bundleID,
    !app.isHidden, let location = app.bundleURL
  else { reply("wrong-app") }
  guard signedClient(app.processIdentifier),
    Bundle(url: location)?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
      == supportedVersion
  else { reply("unsupported") }
  // This passive route never asks for the chat window title or document URL.
  let choices = standardWindows(app)
  requireUnlockedSession()
  guard choices.count == 1, let chosen = choices.first,
    !app.isTerminated, trusted(),
    NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
  else { reply("inaccessible") }
  guard let names = visibleNames(chosen) else { reply("unsupported") }
  requireUnlockedSession()
  guard trusted() else { reply("denied") }
  let current = standardWindows(app)
  guard !app.isTerminated, signedClient(app.processIdentifier),
    current.count == 1, let same = current.first, CFEqual(same, chosen),
    NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
  else { reply("inaccessible") }
  requireUnlockedSession()
  let result: [String: Any] = [
    "state": "ok", "app": bundleID, "field": "conversation-title",
    "visible": true, "rows": names.map { ["title": $0] },
  ]
  output(result)
}

@main struct LuluTitles {
  static func main() {
    let args = Array(CommandLine.arguments.dropFirst())
    switch args {
    case ["check"]:
      print(trusted() ? "trusted" : "denied")
    case ["titles"]:
      readTitles()
    #if LULU_TITLE_FIXTURES
    case ["fixture"]:
      guard let line = readLine(), line.utf8.count <= 8192,
        let fields = try? JSONDecoder().decode([String].self, from: Data(line.utf8)),
        fields.count == 3, let name = title(fields[0], fields[1], fields[2])
      else { reply("unsupported") }
      output(["title": name])
    #endif
    default:
      exit(64)
    }
  }
}
