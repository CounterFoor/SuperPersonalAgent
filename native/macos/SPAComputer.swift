import Foundation
import Cocoa
import ApplicationServices
import CoreGraphics

func jsonEscape(_ s: String) -> String {
    var out = ""
    for ch in s.unicodeScalars {
        switch ch {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        case "\u{08}": out += "\\b"
        case "\u{0C}": out += "\\f"
        default:
            if ch.value < 0x20 {
                out += String(format: "\\u%04x", ch.value)
            } else {
                out.unicodeScalars.append(ch)
            }
        }
    }
    return out
}

func printJSON(_ s: String) { print(s) }

func okJSON(_ fields: String) -> String {
    if fields.isEmpty { return "{\"ok\":true}" }
    return "{\"ok\":true,\(fields)}"
}

func failJSON(_ error: String, code: String) -> String {
    return "{\"ok\":false,\"error\":\"\(jsonEscape(error))\",\"code\":\"\(jsonEscape(code))\"}"
}

func fail(_ error: String, code: String, exitCode: Int32 = 1) -> Never {
    printJSON(failJSON(error, code: code))
    exit(exitCode)
}

func usageFail(_ msg: String) -> Never {
    fail("usage: \(msg)", code: "usage", exitCode: 2)
}

func requireAccessibility() {
    if !AXIsProcessTrusted() {
        fail("accessibility permission not granted (System Settings > Privacy & Security > Accessibility)", code: "permission")
    }
}

func boolJSON(_ b: Bool) -> String { b ? "true" : "false" }

func permissionsJSON() -> String {
    let ax = AXIsProcessTrusted()
    let sr = CGPreflightScreenCaptureAccess()
    return okJSON("\"accessibility\":\(boolJSON(ax)),\"screenRecording\":\(boolJSON(sr))")
}

func appJSON(name: String?, bundleId: String?, pid: pid_t) -> String {
    return "{\"name\":\"\(jsonEscape(name ?? ""))\",\"bundleId\":\"\(jsonEscape(bundleId ?? ""))\",\"pid\":\(pid)}"
}

func parseInt(_ s: String?) -> Int? { guard let s = s else { return nil }; return Int(s) }
func parseDouble(_ s: String?) -> Double? { guard let s = s else { return nil }; return Double(s) }

// MARK: - AX traversal

struct AXElementInfo {
    var index: Int
    var role: String
    var title: String
    var value: String
    var description: String
    var identifier: String
    var enabled: Bool
    var actions: [String]
    var element: AXUIElement
}

func axString(_ el: AXUIElement, _ attr: CFString) -> String {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr, &value) == .success, let v = value else { return "" }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    if let b = v as? Bool { return b ? "true" : "false" }
    return ""
}

func axBool(_ el: AXUIElement, _ attr: CFString) -> Bool {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr, &value) == .success, let v = value else { return false }
    if let b = v as? Bool { return b }
    if let n = v as? NSNumber { return n.boolValue }
    return false
}

func truncate200(_ s: String) -> String {
    if s.count <= 200 { return s }
    return String(s.prefix(200))
}

func collectAX(_ el: AXUIElement, depth: Int, limit: Int, collected: inout [AXElementInfo]) {
    if collected.count >= limit || depth > 8 { return }
    let role = axString(el, kAXRoleAttribute as CFString)
    let title = axString(el, kAXTitleAttribute as CFString)
    let value = axString(el, kAXValueAttribute as CFString)
    let desc = axString(el, kAXDescriptionAttribute as CFString)
    let identifier = axString(el, kAXIdentifierAttribute as CFString)
    let enabled = axBool(el, kAXEnabledAttribute as CFString)

    var actions: [String] = []
    var actionValue: CFArray?
    if AXUIElementCopyActionNames(el, &actionValue) == .success, let arr = actionValue as? [Any] {
        for item in arr {
            if let s = item as? String { actions.append(s) }
        }
    }

    let hasInfo = !role.isEmpty || !title.isEmpty || !value.isEmpty || !desc.isEmpty || !identifier.isEmpty || !actions.isEmpty
    if hasInfo && collected.count < limit {
        collected.append(AXElementInfo(index: collected.count, role: role, title: truncate200(title), value: truncate200(value), description: truncate200(desc), identifier: truncate200(identifier), enabled: enabled, actions: actions, element: el))
    }
    if collected.count >= limit || depth >= 8 { return }

    var childrenValue: CFTypeRef?
    if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenValue) == .success,
       let children = childrenValue as? [AXUIElement] {
        for child in children {
            collectAX(child, depth: depth + 1, limit: limit, collected: &collected)
            if collected.count >= limit { return }
        }
    }
}

func traverseAX(pid: pid_t, limit: Int) -> [AXElementInfo] {
    let appEl = AXUIElementCreateApplication(pid)
    var collected: [AXElementInfo] = []
    collectAX(appEl, depth: 0, limit: limit, collected: &collected)
    return collected
}

func elementsJSON(_ elements: [AXElementInfo]) -> String {
    var parts: [String] = []
    for e in elements {
        let acts = e.actions.map { "\"\(jsonEscape($0))\"" }.joined(separator: ",")
        parts.append("{\"index\":\(e.index),\"role\":\"\(jsonEscape(e.role))\",\"title\":\"\(jsonEscape(e.title))\",\"value\":\"\(jsonEscape(e.value))\",\"description\":\"\(jsonEscape(e.description))\",\"identifier\":\"\(jsonEscape(e.identifier))\",\"enabled\":\(boolJSON(e.enabled)),\"actions\":[\(acts)]}")
    }
    return "[" + parts.joined(separator: ",") + "]"
}

// MARK: - Key mapping (US layout)

func keyCodeUS(_ key: String) -> UInt16? {
    let table: [String: UInt16] = [
        "a": 0x00, "s": 0x01, "d": 0x02, "f": 0x03, "h": 0x04, "g": 0x05,
        "z": 0x06, "x": 0x07, "c": 0x08, "v": 0x09, "b": 0x0B, "q": 0x0C,
        "w": 0x0D, "e": 0x0E, "r": 0x0F, "y": 0x10, "t": 0x11,
        "1": 0x12, "2": 0x13, "3": 0x14, "4": 0x15, "6": 0x16, "5": 0x17,
        "9": 0x18, "7": 0x19, "8": 0x1A, "0": 0x1B,
        "-": 0x1D, "=": 0x18, "[": 0x1A, "]": 0x1D, "\\": 0x2B,
        ";": 0x29, "'": 0x27, ",": 0x2C, ".": 0x2F, "/": 0x2A, "`": 0x32,
        "o": 0x1F, "u": 0x20, "j": 0x26, "i": 0x22, "k": 0x28, "p": 0x23,
        "l": 0x25, "m": 0x2E, "n": 0x2D,
        "return": 0x24, "enter": 0x24, "escape": 0x35, "esc": 0x35,
        "tab": 0x30, "space": 0x31, "backspace": 0x33, "delete": 0x75,
        "left": 0xF703, "right": 0xF702, "up": 0xF700, "down": 0xF701,
        "home": 0xF709, "end": 0xF70B, "pageup": 0xF70C, "pagedown": 0xF70E,
        "f1": 0xF704, "f2": 0xF705, "f3": 0xF706, "f4": 0xF707, "f5": 0xF708,
        "f6": 0xF70A, "f7": 0xF70D, "f8": 0xF70F, "f9": 0xF710, "f10": 0xF711,
        "f11": 0xF712, "f12": 0xF713
    ]
    // Correct the three keys whose codes are distinct from digits/minus in CarbonEvents.h:
    // kVK_ANSI_Equal, kVK_ANSI_LeftBracket, kVK_ANSI_RightBracket occupy 0x1C/0x1E/0x21
    // in the unused slots between the digit/minus row and the letter rows.
    switch key.lowercased() {
    case "=": return 0x1C
    case "[": return 0x1E
    case "]": return 0x21
    default: return table[key.lowercased()]
    }
}

// MARK: - Main

let args = CommandLine.arguments
guard args.count >= 2 else { usageFail("SPAComputer <command> [args]") }
let command = args[1]

switch command {
case "check-permissions":
    printJSON(permissionsJSON())
    exit(0)

case "request-permissions":
    let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    _ = AXIsProcessTrustedWithOptions(options)
    _ = CGRequestScreenCaptureAccess()
    printJSON(permissionsJSON())
    exit(0)

case "screenshot":
    guard args.count >= 3 else { usageFail("screenshot <outPath>") }
    let outPath = args[2]
    if !CGPreflightScreenCaptureAccess() {
        fail("screen recording permission not granted (System Settings > Privacy & Security > Screen Recording)", code: "permission")
    }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = ["-x", "-D", "1", "-t", "png", outPath]
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = FileHandle.nullDevice
    do { try proc.run() } catch { fail("failed to run screencapture: \(error.localizedDescription)", code: "exec_error") }
    proc.waitUntilExit()
    if proc.terminationStatus != 0 { fail("screencapture exited with status \(proc.terminationStatus)", code: "exec_error") }
    if !FileManager.default.fileExists(atPath: outPath) { fail("screenshot file not created: \(outPath)", code: "exec_error") }
    let bounds = CGDisplayBounds(CGMainDisplayID())
    let width = Int(bounds.width)
    let height = Int(bounds.height)
    var pixelWidth: Int? = nil
    var pixelHeight: Int? = nil
    let sips = Process()
    sips.executableURL = URL(fileURLWithPath: "/usr/bin/sips")
    sips.arguments = ["-g", "pixelWidth", "-g", "pixelHeight", outPath]
    let pipe = Pipe()
    sips.standardOutput = pipe
    sips.standardError = FileHandle.nullDevice
    do {
        try sips.run()
        sips.waitUntilExit()
        if sips.terminationStatus == 0 {
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            if let text = String(data: data, encoding: .utf8) {
                for line in text.split(separator: "\n") {
                    let parts = line.split(separator: ":", maxSplits: 1)
                    if parts.count == 2 {
                        let k = parts[0].trimmingCharacters(in: .whitespaces)
                        let v = parts[1].trimmingCharacters(in: .whitespaces)
                        if k == "pixelWidth", let n = Int(v) { pixelWidth = n }
                        if k == "pixelHeight", let n = Int(v) { pixelHeight = n }
                    }
                }
            }
        }
    } catch { }
    var fields = "\"path\":\"\(jsonEscape(outPath))\",\"width\":\(width),\"height\":\(height)"
    if let pw = pixelWidth, let ph = pixelHeight { fields += ",\"pixelWidth\":\(pw),\"pixelHeight\":\(ph)" }
    printJSON(okJSON(fields))
    exit(0)

case "list-apps":
    var apps: [NSRunningApplication] = []
    for app in NSWorkspace.shared.runningApplications {
        if app.activationPolicy == .regular, let name = app.localizedName, !name.isEmpty { apps.append(app) }
    }
    apps.sort { ($0.localizedName ?? "") < ($1.localizedName ?? "") }
    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
    var parts: [String] = []
    for app in apps {
        let isActive = (frontPid == app.processIdentifier)
        parts.append("{\"name\":\"\(jsonEscape(app.localizedName ?? ""))\",\"bundleId\":\"\(jsonEscape(app.bundleIdentifier ?? ""))\",\"pid\":\(app.processIdentifier),\"active\":\(boolJSON(isActive))}")
    }
    printJSON(okJSON("\"apps\":[\(parts.joined(separator: ","))]"))
    exit(0)

case "focus-app":
    guard args.count >= 3 else { usageFail("focus-app <nameOrBundleId>") }
    let query = args[2]
    let lower = query.lowercased()
    var found: NSRunningApplication? = nil
    for app in NSWorkspace.shared.runningApplications {
        if app.activationPolicy != .regular { continue }
        if let name = app.localizedName, name.lowercased() == lower { found = app; break }
        if let bid = app.bundleIdentifier, bid.lowercased() == lower { found = app; break }
    }
    guard let app = found else { fail("app not found: \(query)", code: "not_found") }
    _ = app.activate(options: [.activateIgnoringOtherApps])
    printJSON(okJSON("\"app\":\(appJSON(name: app.localizedName, bundleId: app.bundleIdentifier, pid: app.processIdentifier))"))
    exit(0)

case "active-app":
    guard let app = NSWorkspace.shared.frontmostApplication else { fail("no frontmost application", code: "not_found") }
    printJSON(okJSON("\"app\":\(appJSON(name: app.localizedName, bundleId: app.bundleIdentifier, pid: app.processIdentifier))"))
    exit(0)

case "move":
    guard args.count >= 4, let x = parseDouble(args[2]), let y = parseDouble(args[3]) else { usageFail("move <x> <y>") }
    requireAccessibility()
    if let ev = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left) { ev.post(tap: .cghidEventTap) }
    printJSON("{\"ok\":true}")
    exit(0)

case "click":
    guard args.count >= 4, let x = parseDouble(args[2]), let y = parseDouble(args[3]) else { usageFail("click <x> <y> [left|right] [single|double]") }
    requireAccessibility()
    var button: CGMouseButton = .left
    if args.count >= 5 {
        let b = args[4].lowercased()
        if b == "right" { button = .right }
        else if b == "left" { button = .left }
        else { usageFail("click <x> <y> [left|right] [single|double]") }
    }
    var clickCount: Int32 = 1
    if args.count >= 6 {
        let c = args[5].lowercased()
        if c == "double" { clickCount = 2 }
        else if c == "single" { clickCount = 1 }
        else { usageFail("click <x> <y> [left|right] [single|double]") }
    }
    let pt = CGPoint(x: x, y: y)
    if button == .right {
        if let down = CGEvent(mouseEventSource: nil, mouseType: .rightMouseDown, mouseCursorPosition: pt, mouseButton: .right) { down.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount)); down.post(tap: .cghidEventTap) }
        if let up = CGEvent(mouseEventSource: nil, mouseType: .rightMouseUp, mouseCursorPosition: pt, mouseButton: .right) { up.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount)); up.post(tap: .cghidEventTap) }
    } else {
        if let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left) { down.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount)); down.post(tap: .cghidEventTap) }
        if let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) { up.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount)); up.post(tap: .cghidEventTap) }
    }
    printJSON("{\"ok\":true}")
    exit(0)

case "drag":
    guard args.count >= 6, let x1 = parseDouble(args[2]), let y1 = parseDouble(args[3]), let x2 = parseDouble(args[4]), let y2 = parseDouble(args[5]) else { usageFail("drag <x1> <y1> <x2> <y2> [durationMs]") }
    requireAccessibility()
    var durationMs = 500
    if args.count >= 7 {
        guard let d = parseInt(args[6]) else { usageFail("drag <x1> <y1> <x2> <y2> [durationMs]") }
        durationMs = d
    }
    let steps = 20
    if let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: CGPoint(x: x1, y: y1), mouseButton: .left) { down.post(tap: .cghidEventTap) }
    for i in 1...steps {
        let t = Double(i) / Double(steps)
        if let ev = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: CGPoint(x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t), mouseButton: .left) { ev.post(tap: .cghidEventTap) }
        if durationMs > 0 { Thread.sleep(forTimeInterval: Double(durationMs) / 1000.0 / Double(steps)) }
    }
    if let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: CGPoint(x: x2, y: y2), mouseButton: .left) { up.post(tap: .cghidEventTap) }
    printJSON("{\"ok\":true}")
    exit(0)

case "scroll":
    guard args.count >= 4, let dx = parseDouble(args[2]), let dy = parseDouble(args[3]) else { usageFail("scroll <dx> <dy>") }
    requireAccessibility()
    if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0) { ev.post(tap: .cghidEventTap) }
    printJSON("{\"ok\":true}")
    exit(0)

case "type":
    guard args.count >= 3 else { usageFail("type <text>") }
    requireAccessibility()
    let fullText = args[2...].joined(separator: " ")
    let utf16 = Array(fullText.utf16)
    var idx = 0
    while idx < utf16.count {
        let end = min(idx + 20, utf16.count)
        let chunk = Array(utf16[idx..<end])
        var buf = [UniChar](repeating: 0, count: chunk.count)
        for (i, u) in chunk.enumerated() { buf[i] = u }
        if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true) {
            buf.withUnsafeBufferPointer { down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: $0.baseAddress) }
            down.post(tap: .cghidEventTap)
        }
        if let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
            buf.withUnsafeBufferPointer { up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: $0.baseAddress) }
            up.post(tap: .cghidEventTap)
        }
        idx = end
    }
    printJSON("{\"ok\":true}")
    exit(0)

case "key":
    guard args.count >= 3 else { usageFail("key <combo>") }
    requireAccessibility()
    let combo = args[2]
    let parts = combo.split(separator: "+", omittingEmptySubsequences: true).map { $0.trimmingCharacters(in: .whitespaces) }
    guard !parts.isEmpty else { fail("unknown key: \(combo)", code: "bad_request") }
    var flags: CGEventFlags = []
    var keyName = ""
    for part in parts {
        switch part.lowercased() {
        case "cmd", "command": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt", "option": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        default:
            if !keyName.isEmpty { fail("unknown key: \(combo)", code: "bad_request") }
            keyName = part
        }
    }
    guard !keyName.isEmpty else { fail("unknown key: \(combo)", code: "bad_request") }
    var isUpper = false
    if keyName.count == 1, let ch = keyName.first, ch.isLetter, ch.isUppercase { isUpper = true }
    guard let code = keyCodeUS(keyName) else { fail("unknown key: \(combo)", code: "bad_request") }
    if isUpper { flags.insert(.maskShift) }
    if let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true) { down.flags = flags; down.post(tap: .cghidEventTap) }
    if let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) { up.flags = flags; up.post(tap: .cghidEventTap) }
    printJSON("{\"ok\":true}")
    exit(0)

case "ax-snapshot":
    requireAccessibility()
    var limit = 80
    if args.count >= 3 {
        if args[2] == "--limit" {
            guard args.count >= 4, let n = parseInt(args[3]) else { usageFail("ax-snapshot [--limit N]") }
            limit = n
        } else { usageFail("ax-snapshot [--limit N]") }
    }
    if limit < 1 { limit = 1 }
    if limit > 200 { limit = 200 }
    guard let front = NSWorkspace.shared.frontmostApplication else { fail("no frontmost application", code: "ax_error") }
    let elements = traverseAX(pid: front.processIdentifier, limit: limit)
    printJSON(okJSON("\"app\":\(appJSON(name: front.localizedName, bundleId: front.bundleIdentifier, pid: front.processIdentifier)),\"elements\":\(elementsJSON(elements))"))
    exit(0)

case "ax-click":
    requireAccessibility()
    guard args.count >= 3, let index = parseInt(args[2]) else { usageFail("ax-click <index>") }
    guard let front = NSWorkspace.shared.frontmostApplication else { fail("no frontmost application", code: "ax_error") }
    let elements = traverseAX(pid: front.processIdentifier, limit: 200)
    guard index >= 0, index < elements.count else { fail("index out of range: \(index)", code: "not_found") }
    if AXUIElementPerformAction(elements[index].element, kAXPressAction as CFString) != .success {
        fail("element has no press action", code: "unsupported")
    }
    printJSON(okJSON("\"index\":\(index)"))
    exit(0)

case "ax-set-value":
    requireAccessibility()
    guard args.count >= 4, let index = parseInt(args[2]) else { usageFail("ax-set-value <index> <text>") }
    let text = args[3...].joined(separator: " ")
    guard let front = NSWorkspace.shared.frontmostApplication else { fail("no frontmost application", code: "ax_error") }
    let elements = traverseAX(pid: front.processIdentifier, limit: 200)
    guard index >= 0, index < elements.count else { fail("index out of range: \(index)", code: "not_found") }
    if AXUIElementSetAttributeValue(elements[index].element, kAXValueAttribute as CFString, text as CFString) != .success {
        fail("failed to set value for index \(index)", code: "ax_error")
    }
    printJSON(okJSON("\"index\":\(index)"))
    exit(0)

default:
    usageFail("unknown command: \(command)")
}
