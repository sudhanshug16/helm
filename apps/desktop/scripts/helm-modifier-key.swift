// helm-modifier-key: turns a bare modifier key (e.g. Right Option) into Helm Dictation hotkey events.
//
//   helm-modifier-key <keyCode> [--hold-ms <ms>]
//
// Electron's globalShortcut cannot bind a lone modifier, so Helm Desktop spawns this listen-only
// CGEventTap helper and reads newline-delimited JSON from stdout:
//   {"event":"ready"}       tap installed
//   {"event":"toggle"}      clean quick tap (no other key/modifier/click while held)
//   {"event":"hold_start"}  held for >= hold-ms with nothing else pressed (push-to-talk start)
//   {"event":"hold_end"}    released after hold_start
//   {"event":"error",...}   e.g. code "permission_denied" (exits non-zero)
// Exits when stdin reaches EOF or the parent process dies, so it never outlives Helm.
import ApplicationServices
import CoreGraphics
import Foundation

func emit(_ fields: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]),
        let line = String(data: data, encoding: .utf8) else { return }
  print(line)
  fflush(stdout)
}

var targetKeyCode: Int64 = -1
var holdMs = 350
var argv = CommandLine.arguments.dropFirst().makeIterator()
while let arg = argv.next() {
  if arg == "--hold-ms", let value = argv.next(), let ms = Int(value), ms > 0 { holdMs = ms }
  else if let code = Int64(arg) { targetKeyCode = code }
}

// Family flag per key, plus device-dependent bits (NX_DEVICE*KEYMASK) that tell left from right.
let familyMasks: [Int64: CGEventFlags] = [
  58: .maskAlternate, 61: .maskAlternate, 54: .maskCommand, 55: .maskCommand,
  56: .maskShift, 60: .maskShift, 59: .maskControl, 62: .maskControl, 63: .maskSecondaryFn,
]
let deviceBits: [Int64: (own: UInt64, family: UInt64)] = [
  59: (0x01, 0x2001), 62: (0x2000, 0x2001), 56: (0x02, 0x06), 60: (0x04, 0x06),
  55: (0x08, 0x18), 54: (0x10, 0x18), 58: (0x20, 0x60), 61: (0x40, 0x60),
]

guard let targetMask = familyMasks[targetKeyCode] else {
  emit(["event": "error", "code": "bad_key", "message": "Usage: helm-modifier-key <keyCode 54-63> [--hold-ms <ms>]"])
  exit(2)
}

final class ModifierMonitor {
  static let modifierMasks: CGEventFlags = [.maskAlternate, .maskCommand, .maskShift, .maskControl, .maskSecondaryFn]

  let targetKeyCode: Int64
  let targetMask: CGEventFlags
  let deviceBit: (own: UInt64, family: UInt64)?
  let holdMs: Int

  var eventTap: CFMachPort?
  var isTargetDown = false
  var downAt = DispatchTime.now()
  var otherKeyPressed = false
  var holdActive = false
  var holdTimer: DispatchWorkItem?

  init(targetKeyCode: Int64, targetMask: CGEventFlags, deviceBit: (own: UInt64, family: UInt64)?, holdMs: Int) {
    self.targetKeyCode = targetKeyCode
    self.targetMask = targetMask
    self.deviceBit = deviceBit
    self.holdMs = holdMs
  }

  func targetDown() {
    isTargetDown = true
    downAt = .now()
    otherKeyPressed = false
    holdActive = false
    holdTimer?.cancel()
    let item = DispatchWorkItem { [weak self] in
      guard let self, self.isTargetDown, !self.otherKeyPressed, !self.holdActive else { return }
      self.holdActive = true
      emit(["event": "hold_start"])
    }
    holdTimer = item
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(holdMs), execute: item)
  }

  func targetUp() {
    holdTimer?.cancel()
    holdTimer = nil
    guard isTargetDown else { return }
    isTargetDown = false
    if holdActive {
      holdActive = false
      emit(["event": "hold_end"])
      return
    }
    let elapsedMs = (DispatchTime.now().uptimeNanoseconds - downAt.uptimeNanoseconds) / 1_000_000
    if !otherKeyPressed && elapsedMs < 1500 { emit(["event": "toggle"]) }
  }

  /// Any other key, modifier, or click while the target is held means it is a combo (⌥E, ⌥←, ⌥-click…).
  func markOtherInput() {
    guard isTargetDown else { return }
    otherKeyPressed = true
    if !holdActive {
      holdTimer?.cancel()
      holdTimer = nil
    }
  }

  func handleFlagsChanged(_ event: CGEvent) {
    let code = event.getIntegerValueField(.keyboardEventKeycode)
    guard code == targetKeyCode else { markOtherInput(); return }
    let flags = event.flags
    var down = flags.contains(targetMask)
    var siblingHeld = false
    if down, let bits = deviceBit {
      // Prefer the left/right device bit; keyboards that omit device bits fall back to toggling state.
      if flags.rawValue & bits.family != 0 {
        down = flags.rawValue & bits.own != 0
        siblingHeld = (flags.rawValue & (bits.family & ~bits.own)) != 0
      } else {
        down = !isTargetDown
      }
    }
    if down && !isTargetDown {
      let others = flags.intersection(Self.modifierMasks).subtracting(targetMask)
      if others.isEmpty && !siblingHeld { targetDown() }
    } else if !down && isTargetDown {
      targetUp()
    }
  }

  func handleEvent(type: CGEventType, event: CGEvent) {
    switch type {
    case .tapDisabledByTimeout, .tapDisabledByUserInput:
      if let tap = eventTap { CGEvent.tapEnable(tap: tap, enable: true) }
    case .flagsChanged:
      handleFlagsChanged(event)
    case .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown:
      markOtherInput()
    default:
      break
    }
  }
}

let monitor = ModifierMonitor(
  targetKeyCode: targetKeyCode,
  targetMask: targetMask,
  deviceBit: deviceBits[targetKeyCode],
  holdMs: holdMs
)

let callback: CGEventTapCallBack = { _, type, event, userInfo in
  if let userInfo {
    let active = Unmanaged<ModifierMonitor>.fromOpaque(userInfo).takeUnretainedValue()
    active.handleEvent(type: type, event: event)
  }
  return Unmanaged.passUnretained(event)
}

let interesting: [CGEventType] = [.flagsChanged, .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown]
let mask = interesting.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << CGEventMask($1.rawValue)) }

guard let tap = CGEvent.tapCreate(
  tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
  eventsOfInterest: mask, callback: callback, userInfo: Unmanaged.passUnretained(monitor).toOpaque()
) else {
  _ = CGRequestListenEventAccess() // registers Helm in System Settings → Input Monitoring
  emit([
    "event": "error", "code": "permission_denied",
    "message": "Grant Accessibility or Input Monitoring permission in System Settings to use a single modifier key.",
  ])
  exit(3)
}
monitor.eventTap = tap
if let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) {
  CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
}
CGEvent.tapEnable(tap: tap, enable: true)

// Never orphan: exit when the parent (Electron) dies or closes our stdin.
let parentPid = getppid()
if parentPid <= 1 { exit(0) }
let parentWatch = DispatchSource.makeProcessSource(identifier: parentPid, eventMask: .exit, queue: .main)
parentWatch.setEventHandler { exit(0) }
parentWatch.resume()
Thread.detachNewThread {
  while readLine() != nil {}
  exit(0)
}

emit(["event": "ready", "keyCode": targetKeyCode, "holdMs": holdMs])
CFRunLoopRun()
