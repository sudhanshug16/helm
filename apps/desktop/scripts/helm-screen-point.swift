// helm-screen-point: macOS Accessibility element hit-tester for Helm's "Point & Ask" overlay.
//
//   helm-screen-point
//
// Helm Desktop spawns this helper only while it reads the front window or Point mode is active, and talks line-delimited JSON
// over stdio (one request per line, one response per line, matched by `id`):
//   {"id":1,"cmd":"perm"}                       -> {"id":1,"ok":true,"trusted":true}
//   {"id":2,"cmd":"prompt"}                     -> {"id":2,"ok":true,"trusted":false}   (shows the macOS prompt)
//   {"id":3,"cmd":"hit","x":123,"y":456,"helmPid":42,"ignoreWindowIds":[9001]}
//     -> {"id":3,"ok":true,"hit":{appName,bundleId,pid,windowTitle,windowId,role,title,description,value,
//                                  bounds:{x,y,width,height},snippet,contextText,helm}}
//     -> {"id":3,"ok":true,"hit":null}                                   (nothing under the point)
//     -> {"id":3,"ok":false,"code":"not_trusted","error":"…"}            (Accessibility not granted)
//   {"id":4,"cmd":"front","helmPid":42,"ignoreWindowIds":[9001]}
//     -> {"id":4,"ok":true,"hit":{appName,bundleId,pid,windowId,windowTitle,role:"AXWindow",bounds,
//                                  snippet,contextText,url,helm}}         (the frontmost app's window)
//     Never fails with not_trusted: without Accessibility it still names the app and its window's bounds.
//   On start it prints {"event":"ready","trusted":<bool>}.
//
// Coordinates are global macOS logical points with a top-left origin (the same space as Electron's
// `screen` API, CGWindowList bounds and AXPosition).
//
// Helm's own full-screen overlay sits on top of everything while pointing, so a plain systemWide
// hit-test would always return Helm. Instead the helper walks the on-screen window list front to
// back (skipping `ignoreWindowIds`, i.e. the overlay), finds the owning app of the topmost window
// under the point, and hit-tests *that app's* AX tree. When the topmost window is Helm's own
// (`helmPid`) it returns `{helm:true, windowId}` so Electron can hit-test its live DOM instead.
//
// Exits when stdin reaches EOF or the parent process dies, so it never outlives Helm.
import AppKit
import ApplicationServices
import Foundation

let maxContextChars = 6000
let maxFieldChars = 600

func emit(_ fields: [String: Any]) {
  guard JSONSerialization.isValidJSONObject(fields),
        let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]),
        let line = String(data: data, encoding: .utf8) else {
    print("{\"ok\":false,\"error\":\"encode_failed\"}")
    fflush(stdout)
    return
  }
  print(line)
  fflush(stdout)
}

func clip(_ text: String, _ max: Int) -> String {
  let flat = text.replacingOccurrences(of: "\u{0}", with: "")
  if flat.count <= max { return flat }
  return String(flat.prefix(max - 1)) + "…"
}

func oneLine(_ text: String) -> String {
  return text.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
}

/* ------------------------------ AX helpers ------------------------------ */

func attr(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(element, name as CFString, &value)
  return err == .success ? value : nil
}

func stringAttr(_ element: AXUIElement, _ name: String) -> String? {
  guard let value = attr(element, name) else { return nil }
  if let text = value as? String {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }
  if CFGetTypeID(value) == CFBooleanGetTypeID() { return nil }
  if let number = value as? NSNumber { return number.stringValue }
  if let attributed = value as? NSAttributedString {
    let trimmed = attributed.string.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }
  return nil
}

func elementAttr(_ element: AXUIElement, _ name: String) -> AXUIElement? {
  guard let value = attr(element, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
  return (value as! AXUIElement)
}

func elementsAttr(_ element: AXUIElement, _ name: String) -> [AXUIElement] {
  guard let value = attr(element, name), CFGetTypeID(value) == CFArrayGetTypeID() else { return [] }
  let array = value as! CFArray
  var out: [AXUIElement] = []
  let count = CFArrayGetCount(array)
  for index in 0..<min(count, 200) {
    let raw = CFArrayGetValueAtIndex(array, index)
    let item = Unmanaged<CFTypeRef>.fromOpaque(raw!).takeUnretainedValue()
    if CFGetTypeID(item) == AXUIElementGetTypeID() { out.append(item as! AXUIElement) }
  }
  return out
}

func frameOf(_ element: AXUIElement) -> CGRect? {
  guard let posValue = attr(element, "AXPosition"), let sizeValue = attr(element, "AXSize"),
        CFGetTypeID(posValue) == AXValueGetTypeID(), CFGetTypeID(sizeValue) == AXValueGetTypeID() else { return nil }
  var point = CGPoint.zero
  var size = CGSize.zero
  guard AXValueGetValue(posValue as! AXValue, .cgPoint, &point),
        AXValueGetValue(sizeValue as! AXValue, .cgSize, &size) else { return nil }
  return CGRect(origin: point, size: size)
}

func pidOf(_ element: AXUIElement) -> pid_t? {
  var pid: pid_t = 0
  return AXUIElementGetPid(element, &pid) == .success ? pid : nil
}

/// The element's own readable text: title, value, description, then help.
func ownText(_ element: AXUIElement) -> String? {
  for name in ["AXTitle", "AXValue", "AXDescription", "AXHelp", "AXPlaceholderValue"] {
    if let text = stringAttr(element, name) { return text }
  }
  return nil
}

/// Readable text under `element` (breadth-first, bounded so huge web areas stay fast).
func descendantText(_ element: AXUIElement, budget: Int, maxNodes: Int = 120) -> String {
  var parts: [String] = []
  var used = 0
  var queue: [(AXUIElement, Int)] = [(element, 0)]
  var visited = 0
  var seen = Set<String>()
  while !queue.isEmpty && visited < maxNodes && used < budget {
    let (node, depth) = queue.removeFirst()
    visited += 1
    if let text = ownText(node) {
      let flat = oneLine(text)
      if !flat.isEmpty && !seen.contains(flat) {
        seen.insert(flat)
        parts.append(flat)
        used += flat.count + 1
      }
    }
    if depth < 6 {
      for child in elementsAttr(node, "AXChildren").prefix(40) { queue.append((child, depth + 1)) }
    }
  }
  return clip(parts.joined(separator: "\n"), budget)
}

/* ------------------------- meaningful container -------------------------- */

let preferredRoles: Set<String> = [
  "AXRow", "AXCell", "AXStaticText", "AXTextArea", "AXTextField", "AXButton", "AXGroup", "AXLink",
  "AXWebArea", "AXHeading", "AXListItem", "AXOutlineRow", "AXCheckBox", "AXRadioButton", "AXPopUpButton",
  "AXMenuItem", "AXImage", "AXTable", "AXList", "AXScrollArea", "AXComboBox", "AXTabGroup", "AXDisclosureTriangle",
]

/// Roles that should climb to a richer parent when one is close by (a table cell's row, a link's paragraph).
let climbableRoles: Set<String> = ["AXStaticText", "AXImage", "AXUnknown", "AXLayoutItem"]

func screenArea() -> CGFloat {
  var largest: CGFloat = 1
  for screen in NSScreen.screens {
    largest = max(largest, screen.frame.width * screen.frame.height)
  }
  return largest
}

func isTiny(_ frame: CGRect?) -> Bool {
  guard let frame else { return true }
  return frame.width < 18 || frame.height < 10
}

/// Walk up from the raw AX hit to the best meaningful container.
func bestElement(from hit: AXUIElement) -> AXUIElement {
  let area = screenArea()
  var current = hit
  for _ in 0..<8 {
    let role = stringAttr(current, "AXRole") ?? "AXUnknown"
    let frame = frameOf(current)
    let text = ownText(current)
    let tooBig = frame.map { $0.width * $0.height > area * 0.6 } ?? false
    if tooBig { break }
    let blank = text == nil
    let shouldClimb = isTiny(frame) || (blank && !preferredRoles.contains(role)) || (blank && role == "AXGroup" && (frame?.height ?? 0) < 20)
    if !shouldClimb {
      // A bare text run inside a table row / list item / cell reads better as its row.
      if climbableRoles.contains(role), let parent = elementAttr(current, "AXParent") {
        let parentRole = stringAttr(parent, "AXRole") ?? ""
        let parentFrame = frameOf(parent)
        let parentArea = (parentFrame?.width ?? 0) * (parentFrame?.height ?? 0)
        if ["AXRow", "AXCell", "AXListItem", "AXOutlineRow", "AXLink", "AXButton", "AXHeading"].contains(parentRole) && parentArea < area * 0.25 {
          return parent
        }
      }
      return current
    }
    guard let parent = elementAttr(current, "AXParent") else { break }
    let parentRole = stringAttr(parent, "AXRole") ?? ""
    if parentRole == "AXWindow" || parentRole == "AXApplication" { break }
    current = parent
  }
  return current
}

/* ------------------------------ context text ----------------------------- */

func tableHeaders(for element: AXUIElement) -> String? {
  var node: AXUIElement? = element
  for _ in 0..<5 {
    guard let current = node else { return nil }
    let role = stringAttr(current, "AXRole") ?? ""
    if role == "AXTable" || role == "AXOutline" || role == "AXGrid" {
      let headers = elementsAttr(current, "AXColumnHeaderUIElements")
      if !headers.isEmpty {
        let names = headers.prefix(20).compactMap { ownText($0) ?? descendantText($0, budget: 80, maxNodes: 8).nilIfEmpty }
        if !names.isEmpty { return names.map(oneLine).joined(separator: " | ") }
      }
      if let header = elementAttr(current, "AXHeader") {
        let text = descendantText(header, budget: 300, maxNodes: 40)
        if !text.isEmpty { return text.replacingOccurrences(of: "\n", with: " | ") }
      }
      return nil
    }
    node = elementAttr(current, "AXParent")
  }
  return nil
}

extension String {
  var nilIfEmpty: String? { isEmpty ? nil : self }
}

func describeShort(_ element: AXUIElement, budget: Int) -> String? {
  let text = ownText(element).map(oneLine) ?? oneLine(descendantText(element, budget: budget, maxNodes: 30))
  return text.isEmpty ? nil : clip(text, budget)
}

func buildContext(for element: AXUIElement, role: String) -> String {
  var lines: [String] = []
  var used = 0
  func add(_ line: String) {
    guard used < maxContextChars, !line.isEmpty else { return }
    let room = maxContextChars - used
    let piece = clip(line, room)
    lines.append(piece)
    used += piece.count + 1
  }

  let selfText = descendantText(element, budget: 1800)
  if !selfText.isEmpty { add("Element text:\n" + selfText) }
  if let headers = tableHeaders(for: element) { add("Table columns: " + headers) }

  if let parent = elementAttr(element, "AXParent") {
    let siblings = elementsAttr(parent, "AXChildren")
    if let index = siblings.firstIndex(where: { CFEqual($0, element) }) {
      let before = siblings[max(0, index - 3)..<index].compactMap { describeShort($0, budget: 240) }
      let after = siblings[(index + 1)..<min(siblings.count, index + 4)].compactMap { describeShort($0, budget: 240) }
      if !before.isEmpty { add("Before: " + before.joined(separator: " · ")) }
      if !after.isEmpty { add("After: " + after.joined(separator: " · ")) }
    }
    // The nearest labelled ancestor (a message thread, a calendar day, a document section).
    var ancestor: AXUIElement? = parent
    for _ in 0..<4 {
      guard let current = ancestor else { break }
      let ancestorRole = stringAttr(current, "AXRole") ?? ""
      if ancestorRole == "AXWindow" || ancestorRole == "AXApplication" { break }
      if let label = stringAttr(current, "AXTitle") ?? stringAttr(current, "AXDescription") {
        add("Inside: \(clip(oneLine(label), 200)) (\(ancestorRole))")
        break
      }
      ancestor = elementAttr(current, "AXParent")
    }
  }
  if role == "AXWebArea" || role == "AXGroup" || role == "AXScrollArea", let url = attr(element, "AXURL") {
    if let link = url as? URL { add("URL: " + link.absoluteString) }
    else if let text = url as? String { add("URL: " + text) }
  }
  return lines.joined(separator: "\n")
}

/* ------------------------------- window list ----------------------------- */

struct WindowHit {
  let pid: pid_t
  let windowId: Int
  let title: String?
  let ownerName: String?
}

/// Topmost normal on-screen window containing `point`, skipping Helm's overlay window(s).
func topWindow(at point: CGPoint, ignoring ignored: Set<Int>) -> WindowHit? {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
    return nil
  }
  for info in list {
    let windowId = (info[kCGWindowNumber as String] as? NSNumber)?.intValue ?? -1
    if ignored.contains(windowId) { continue }
    let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
    // 0 = normal windows; floating panels sit a little higher. Skip the menu bar, Dock, overlays and cursors.
    if layer < 0 || layer >= 20 { continue }
    let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
    if alpha < 0.05 { continue }
    guard let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
          let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
          bounds.contains(point) else { continue }
    guard let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value else { continue }
    return WindowHit(
      pid: pid,
      windowId: windowId,
      title: info[kCGWindowName as String] as? String,
      ownerName: info[kCGWindowOwnerName as String] as? String
    )
  }
  return nil
}

func windowTitle(of element: AXUIElement) -> String? {
  if let window = elementAttr(element, "AXWindow"), let title = stringAttr(window, "AXTitle") { return title }
  var node: AXUIElement? = element
  for _ in 0..<30 {
    guard let current = node else { return nil }
    if stringAttr(current, "AXRole") == "AXWindow" { return stringAttr(current, "AXTitle") }
    node = elementAttr(current, "AXParent")
  }
  return nil
}

func snippetFor(role: String, title: String?, value: String?, description: String?, text: String) -> String {
  let candidates = [title, value, description, text.components(separatedBy: "\n").first(where: { !$0.isEmpty })]
  for candidate in candidates {
    if let candidate, !candidate.isEmpty { return clip(oneLine(candidate), 90) }
  }
  return role.hasPrefix("AX") ? String(role.dropFirst(2)) : role
}

/* --------------------------------- hit ----------------------------------- */

func handleHit(id: Any, request: [String: Any]) {
  guard let x = (request["x"] as? NSNumber)?.doubleValue, let y = (request["y"] as? NSNumber)?.doubleValue else {
    emit(["id": id, "ok": false, "code": "bad_request", "error": "hit needs numeric x and y"])
    return
  }
  let point = CGPoint(x: x, y: y)
  let helmPid = (request["helmPid"] as? NSNumber)?.int32Value ?? -1
  let ignored = Set((request["ignoreWindowIds"] as? [NSNumber])?.map { $0.intValue } ?? [])
  let window = topWindow(at: point, ignoring: ignored)

  if let window, window.pid == helmPid {
    let helmHit: [String: Any] = ["helm": true, "pid": Int(window.pid), "windowId": window.windowId]
    emit(["id": id, "ok": true, "hit": helmHit])
    return
  }
  guard AXIsProcessTrusted() else {
    emit(["id": id, "ok": false, "code": "not_trusted", "error": "Accessibility permission is not granted."])
    return
  }

  var raw: AXUIElement?
  if let window {
    let app = AXUIElementCreateApplication(window.pid)
    _ = AXUIElementSetMessagingTimeout(app, 0.35)
    var element: AXUIElement?
    if AXUIElementCopyElementAtPosition(app, Float(x), Float(y), &element) == .success { raw = element }
  }
  if raw == nil {
    let systemWide = AXUIElementCreateSystemWide()
    _ = AXUIElementSetMessagingTimeout(systemWide, 0.35)
    var element: AXUIElement?
    if AXUIElementCopyElementAtPosition(systemWide, Float(x), Float(y), &element) == .success,
       let element, pidOf(element) != helmPid {
      raw = element
    }
  }
  guard let hit = raw else {
    emit(["id": id, "ok": true, "hit": NSNull()])
    return
  }

  let element = bestElement(from: hit)
  let pid = pidOf(element) ?? window?.pid ?? 0
  let running = NSRunningApplication(processIdentifier: pid)
  let role = stringAttr(element, "AXRole") ?? "AXUnknown"
  let title = stringAttr(element, "AXTitle")
  let value = stringAttr(element, "AXValue")
  let description = stringAttr(element, "AXDescription")
  let contextText = buildContext(for: element, role: role)
  let firstText = descendantText(element, budget: 200, maxNodes: 20)

  var fields: [String: Any] = [
    "pid": Int(pid),
    "role": role,
    "snippet": snippetFor(role: role, title: title, value: value, description: description, text: firstText),
    "contextText": contextText,
  ]
  if let name = running?.localizedName ?? window?.ownerName { fields["appName"] = name }
  if let bundleId = running?.bundleIdentifier { fields["bundleId"] = bundleId }
  if let windowId = window?.windowId { fields["windowId"] = windowId }
  if let wt = windowTitle(of: element) ?? window?.title { fields["windowTitle"] = clip(oneLine(wt), 300) }
  if let title { fields["title"] = clip(title, maxFieldChars) }
  if let value { fields["value"] = clip(value, maxFieldChars) }
  if let description { fields["description"] = clip(description, maxFieldChars) }
  if let frame = frameOf(element) {
    let bounds: [String: Double] = [
      "x": Double(frame.origin.x), "y": Double(frame.origin.y),
      "width": Double(frame.size.width), "height": Double(frame.size.height),
    ]
    fields["bounds"] = bounds
  }
  emit(["id": id, "ok": true, "hit": fields])
}

/* -------------------------------- front ---------------------------------- */

struct FrontWindow {
  let hit: WindowHit
  let bounds: CGRect
}

/// The frontmost app's topmost normal window, else the topmost normal window of any app.
func frontWindow(ignoring ignored: Set<Int>) -> FrontWindow? {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
    return nil
  }
  let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
  var topmost: FrontWindow?
  for info in list {
    guard let windowId = (info[kCGWindowNumber as String] as? NSNumber)?.intValue, !ignored.contains(windowId),
          (info[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
          (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1 >= 0.05,
          let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
          let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
          let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) else { continue }
    // Apps keep small helper windows (tab strips, drop targets) next to the real one.
    if bounds.width < 80 || bounds.height < 60 { continue }
    let hit = WindowHit(
      pid: pid,
      windowId: windowId,
      title: info[kCGWindowName as String] as? String,
      ownerName: info[kCGWindowOwnerName as String] as? String
    )
    let window = FrontWindow(hit: hit, bounds: bounds)
    if pid == frontPid { return window }
    if topmost == nil { topmost = window }
  }
  return topmost
}

func isSecure(_ element: AXUIElement) -> Bool {
  return stringAttr(element, "AXSubrole") == "AXSecureTextField"
}

/// The part of a text area that is scrolled into view (a terminal or editor can hold megabytes).
func visibleAreaText(_ element: AXUIElement) -> String? {
  guard let range = attr(element, "AXVisibleCharacterRange") else { return nil }
  var value: CFTypeRef?
  let err = AXUIElementCopyParameterizedAttributeValue(element, "AXStringForRange" as CFString, range, &value)
  guard err == .success, let text = value as? String else { return nil }
  return text.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
}

/// Menus, scroll bars and the like: never content.
let skippedRoles: Set<String> = [
  "AXMenuBar", "AXMenu", "AXMenuItem", "AXMenuBarItem", "AXScrollBar", "AXSplitter", "AXGrowArea", "AXRuler", "AXValueIndicator",
]

/// Text inside `window`, breadth-first from the focused area outwards, until `budget` characters, the node cap or `deadline`.
func visibleWindowText(seeds: [AXUIElement], window: CGRect?, budget: Int, deadline: Date) -> (text: String, url: String?) {
  var parts: [String] = []
  var seen = Set<String>()
  var used = 0
  var url: String?
  func add(_ text: String) {
    let clean = text.components(separatedBy: .newlines).map(oneLine).filter { !$0.isEmpty }.joined(separator: "\n")
    guard !clean.isEmpty, used < budget, seen.insert(clean).inserted else { return }
    let piece = clip(clean, budget - used)
    parts.append(piece)
    used += piece.count + 1
  }
  var queue: [(AXUIElement, Int)] = seeds.map { ($0, 0) }
  var next = 0
  while next < queue.count && next < 900 && used < budget && Date() < deadline {
    let (node, depth) = queue[next]
    next += 1
    let role = stringAttr(node, "AXRole") ?? ""
    if skippedRoles.contains(role) || isSecure(node) { continue }
    if let window, let frame = frameOf(node), frame.width > 0, frame.height > 0, !frame.intersects(window) { continue }
    if role == "AXWebArea", url == nil, let link = attr(node, "AXURL") as? URL { url = link.absoluteString }
    if role == "AXTextArea", let text = visibleAreaText(node) {
      add(text)
      continue
    }
    if role != "AXWindow", let text = ownText(node) { add(text) }
    if depth >= 24 { continue }
    // Long tables and lists report just the rows on screen.
    var children = elementsAttr(node, "AXVisibleRows")
    if children.isEmpty { children = elementsAttr(node, "AXVisibleChildren") }
    if children.isEmpty { children = elementsAttr(node, "AXChildren") }
    for child in children { queue.append((child, depth + 1)) }
  }
  return (parts.joined(separator: "\n"), url)
}

/// The scrolling area or web page around the focused element: what the owner is working in.
func focusedArea(of element: AXUIElement) -> AXUIElement? {
  var node: AXUIElement? = element
  for _ in 0..<16 {
    guard let current = node else { return nil }
    let role = stringAttr(current, "AXRole") ?? ""
    if role == "AXWebArea" || role == "AXScrollArea" || role == "AXTextArea" { return current }
    if role == "AXWindow" || role == "AXApplication" { return nil }
    node = elementAttr(current, "AXParent")
  }
  return nil
}

func handleFront(id: Any, request: [String: Any]) {
  let helmPid = (request["helmPid"] as? NSNumber)?.int32Value ?? -1
  let ignored = Set((request["ignoreWindowIds"] as? [NSNumber])?.map { $0.intValue } ?? [])
  guard let front = frontWindow(ignoring: ignored) else {
    emit(["id": id, "ok": true, "hit": NSNull()])
    return
  }
  let pid = front.hit.pid
  if pid == helmPid {
    let helmHit: [String: Any] = ["helm": true, "pid": Int(pid), "windowId": front.hit.windowId]
    emit(["id": id, "ok": true, "hit": helmHit])
    return
  }

  let running = NSRunningApplication(processIdentifier: pid)
  let bounds: [String: Double] = [
    "x": Double(front.bounds.origin.x), "y": Double(front.bounds.origin.y),
    "width": Double(front.bounds.size.width), "height": Double(front.bounds.size.height),
  ]
  var fields: [String: Any] = ["pid": Int(pid), "windowId": front.hit.windowId, "role": "AXWindow", "bounds": bounds]
  if let name = running?.localizedName ?? front.hit.ownerName { fields["appName"] = name }
  if let bundleId = running?.bundleIdentifier { fields["bundleId"] = bundleId }
  var title = front.hit.title

  if AXIsProcessTrusted() {
    let deadline = Date().addingTimeInterval(0.15)
    let app = AXUIElementCreateApplication(pid)
    _ = AXUIElementSetMessagingTimeout(app, 0.15)
    let window = elementAttr(app, "AXFocusedWindow") ?? elementAttr(app, "AXMainWindow")
    let focused = elementAttr(app, "AXFocusedUIElement")
    if let window, let better = stringAttr(window, "AXTitle") { title = better }

    var context = ""
    if let focused, !isSecure(focused), let selected = stringAttr(focused, "AXSelectedText") {
      fields["snippet"] = clip(oneLine(selected), 90)
      context = "Selected text: " + clip(selected, 2000) + "\n"
    }
    var seeds: [AXUIElement] = []
    if let focused, let area = focusedArea(of: focused) { seeds.append(area) }
    if let window { seeds.append(window) }
    let read = visibleWindowText(seeds: seeds, window: front.bounds, budget: maxContextChars - context.count, deadline: deadline)
    context += read.text
    if let text = context.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty { fields["contextText"] = text }
    if let url = read.url { fields["url"] = url }
  }
  if let title = title.map(oneLine)?.nilIfEmpty { fields["windowTitle"] = clip(title, 300) }
  emit(["id": id, "ok": true, "hit": fields])
}

/* --------------------------------- main ---------------------------------- */

// Never orphan: exit when the parent (Electron) dies or closes our stdin.
let parentPid = getppid()
if parentPid <= 1 { exit(0) }
let parentWatch = DispatchSource.makeProcessSource(identifier: parentPid, eventMask: .exit, queue: DispatchQueue.global())
parentWatch.setEventHandler { exit(0) }
parentWatch.resume()

emit(["event": "ready", "trusted": AXIsProcessTrusted()])

while let line = readLine() {
  let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
  if trimmed.isEmpty { continue }
  guard let data = trimmed.data(using: .utf8),
        let object = try? JSONSerialization.jsonObject(with: data),
        let request = object as? [String: Any] else {
    emit(["ok": false, "code": "bad_json", "error": "Request is not a JSON object."])
    continue
  }
  let id: Any = request["id"] ?? NSNull()
  switch request["cmd"] as? String {
  case "perm":
    emit(["id": id, "ok": true, "trusted": AXIsProcessTrusted()])
  case "prompt":
    let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    emit(["id": id, "ok": true, "trusted": AXIsProcessTrustedWithOptions(options)])
  case "hit":
    autoreleasepool { handleHit(id: id, request: request) }
  case "front":
    autoreleasepool { handleFront(id: id, request: request) }
  default:
    emit(["id": id, "ok": false, "code": "bad_cmd", "error": "Unknown cmd."])
  }
}
exit(0)
