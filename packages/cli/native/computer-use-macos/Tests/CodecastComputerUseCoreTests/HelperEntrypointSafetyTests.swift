import XCTest

/// The rules below are properties of the executable that no unit test on the
/// Core module can reach, and each one is a bug the design names by hand.
final class HelperEntrypointSafetyTests: XCTestCase {
    func testTheHelperNeverUnlinksACallerSuppliedPath() throws {
        let source = try everyHelperSource()

        // `--agent` takes paths from its caller; deleting them here would remove
        // a user file if argument validation were ever bypassed.
        XCTAssertFalse(source.contains("unlink("))
    }

    /// The helper holds Full Disk Access once Messages is on, and everything it
    /// spawns inherits that. So it spawns two things: the downloaded imsg, only
    /// after its signature passes on disk, checked again once it runs, and
    /// itself, to read the Screen Recording grant in a fresh process.
    func testTheHelperExecsOnlyAVerifiedImsgOrItself() throws {
        let source = try everyHelperSource()
        XCTAssertEqual(source.components(separatedBy: ".executableURL =").count - 1, 3)
        XCTAssertEqual(source.components(separatedBy: " Process()").count - 1, 3)

        let service = try region(of: "private final class MessagesServiceRuntime", until: "private func runAgent(")
        let button = try region(of: "private func requestAutomation()", until: "// MARK: - Views", file: "PermissionSetup.swift")
        for spawn in [service, button] {
            XCTAssertEqual(spawn.components(separatedBy: ".executableURL = imsg").count - 1, 1)
            XCTAssertEqual(spawn.components(separatedBy: "switch verifiedImsgURL()").count - 1, 1)
            XCTAssertEqual(spawn.components(separatedBy: "killUnlessVerified(process)").count - 1, 1)
        }

        // The third site: this bundle's own executable, with fixed arguments.
        let probe = try region(of: "private func probeScreenInFreshProcess()", until: "private func advance(", file: "PermissionSetup.swift")
        XCTAssertTrue(probe.contains("let executable = Bundle.main.executableURL"))
        XCTAssertEqual(probe.components(separatedBy: ".executableURL = executable").count - 1, 1)
        XCTAssertTrue(probe.contains("process.arguments = [\"--permission-status-file\", file.path]"))

        let resolve = compact(try region(of: "func verifiedImsgURL()", until: "func killUnlessVerified("))
        XCTAssertTrue(resolve.contains("ImsgBinary.verifyOnDisk(path: path)"))
        XCTAssertFalse(resolve.contains("requirement:"))
        XCTAssertFalse(source.contains("posix_spawn"))
        XCTAssertFalse(source.contains("execv"))
        XCTAssertFalse(source.contains("launchPath"))
    }

    /// imsg serve exits on stdin EOF, and the helper itself runs with stdin on
    /// /dev/null, so the service would exit as soon as it started.
    func testTheServiceHoldsImsgsStdinOpen() throws {
        let runtime = try region(of: "private final class MessagesServiceRuntime", until: "private func runAgent(")
        XCTAssertTrue(runtime.contains("process.standardInput = stdin"))
        XCTAssertTrue(runtime.contains("childStdin = stdin"))
    }

    /// The Automation prompt is raised by its button and nothing else.
    func testTheAutomationPromptRunsOnlyFromItsButton() throws {
        let source = try everyHelperSource()
        XCTAssertEqual(source.components(separatedBy: "\"--request\", \"automation\"").count - 1, 1)
        XCTAssertTrue(try region(of: "private func requestAutomation()", until: "// MARK: - Views", file: "PermissionSetup.swift")
            .contains("\"--request\", \"automation\""))
        // Asked for by the button's case alone, never on a refresh.
        XCTAssertEqual(source.components(separatedBy: "requestAutomation()").count - 1, 2)
        XCTAssertTrue(compact(try region(of: "func turnOn(_ kind: PermissionKind)", until: "private func openPane(", file: "PermissionSetup.swift"))
            .contains("case .automation: requestAutomation()"))
        XCTAssertFalse(try region(of: "private final class MessagesServiceRuntime", until: "private func runAgent(")
            .contains("--request"))
    }

    func testThePermissionPreflightCannotRequestOrCaptureTheScreen() throws {
        let source = try helperSource()
        let start = try XCTUnwrap(source.range(of: "private func screenCaptureTrustedSettled()"))
        let end = try XCTUnwrap(
            source.range(of: "private func permissionStatusSnapshotSettled()", range: start.upperBound..<source.endIndex)
        )
        let preflight = source[start.lowerBound..<end.lowerBound]

        XCTAssertTrue(preflight.contains("CGPreflightScreenCaptureAccess()"))
        XCTAssertTrue(preflight.contains("timeoutMs: 2_000"))
        XCTAssertFalse(preflight.contains("CGRequestScreenCaptureAccess()"))
        XCTAssertFalse(preflight.contains("CGWindowListCreateImage"))
    }

    /// Only `--restore-window` may raise a window, and the setup flow may open
    /// System Settings. Nothing else in the helper takes the human's screen.
    func testTheOnlyRaiseSiteIsTheRestoreWindowFlag() throws {
        let source = try helperSource()

        // The definition, the `restoreWindow` branch in `observe`, and the
        // recovery inside `focusedWindow`, which only runs when the flag is set.
        XCTAssertEqual(source.components(separatedBy: "raiseWindow(").count - 1, 3)
        XCTAssertTrue(compact(try region(of: "private func observe(", until: "private func rememberSnapshot("))
            .contains("if restoreWindow { raiseWindow(app) }"))
        XCTAssertTrue(source.contains("allowRecovery: restoreWindow"))
        XCTAssertTrue(compact(try region(of: "private func focusedWindow(", until: "private func lookupUsableWindow("))
            .contains("if allowRecovery { raiseWindow(app)"))
    }

    /// A click and a drag never raise: a focused target takes the HID stream,
    /// a background one goes to its process through `BackgroundMouse`.
    func testAClickNeverRaisesTheTargetWindow() throws {
        let click = try region(of: "private func click(params:", until: "private func performClickAction(")

        XCTAssertFalse(click.contains("raiseWindow"))
        XCTAssertTrue(click.contains("if isTargetWindowFocused(snapshot) {"))
        XCTAssertTrue(click.contains("BackgroundMouse.click("))
    }

    func testADragNeverRaises() throws {
        let drag = try region(of: "private func drag(params:", until: "private func currentKeyboardSnapshot(")

        XCTAssertFalse(drag.contains("raiseWindow"))
        XCTAssertTrue(drag.contains("BackgroundMouse.drag("))
    }

    /// Background mouse input must leave the human's front app and screen
    /// alone: nothing in it brings a process to the front or raises a window,
    /// and the focus shield's taps see focus messages only, never the human's
    /// keys or pointer.
    func testBackgroundMouseNeverTakesTheFront() throws {
        let source = try helperSource(file: "BackgroundMouse.swift")

        for raise in ["SetFrontProcess", "activate(", "raiseWindow", "kAXRaiseAction", "makeKeyAndOrderFront", "CGWarpMouseCursorPosition", "post(tap:"] {
            XCTAssertFalse(source.contains(raise), raise)
        }
        XCTAssertTrue(source.contains("eventsOfInterest: FocusShieldPolicy.eventMask"))
        XCTAssertFalse(source.contains("CGEventMask.max"))
    }

    /// An interrupted agent must never leave a modifier logically held for the
    /// human, so the release rides a defer rather than the happy path.
    func testSyntheticModifiersAreAlwaysReleased() throws {
        let chord = compact(try region(of: "static func pressChord(", until: "static func pasteText("))

        XCTAssertTrue(chord.contains("var pressedModifiers: [KeyModifierName] = []"))
        XCTAssertTrue(chord.contains(
            "defer { for modifier in pressedModifiers.reversed() { flags.remove(modifier.flag) try? keyEvent(modifier.keyCode, down: false, flags: flags, route: route) } }"
        ))
    }

    /// A pid targeted mouse event reaches the app with no window association,
    /// so AppKit never routes it as a real press.
    func testClicksPostToTheHidEventTap() throws {
        let click = try region(of: "static func click(", until: "static func scroll(")

        XCTAssertTrue(click.contains("post(tap: .cghidEventTap)"))
        XCTAssertFalse(click.contains("postToPid"))
    }

    func testPasteRestoresTheClipboard() throws {
        let paste = try region(of: "static func pasteText(", until: "private static func keyEvent(")

        XCTAssertTrue(paste.contains("previousItems"))
        XCTAssertTrue(paste.contains("defer {"))
        XCTAssertTrue(paste.contains("pasteboard.writeObjects(previousItems)"))
    }

    private func region(of start: String, until end: String, file: String = "main.swift") throws -> String {
        let source = try helperSource(file: file)
        let startRange = try XCTUnwrap(source.range(of: start), "missing \(start)")
        let endRange = try XCTUnwrap(
            source.range(of: end, range: startRange.upperBound..<source.endIndex),
            "missing \(end)"
        )
        return String(source[startRange.lowerBound..<endRange.lowerBound])
    }

    /// Collapse indentation so an assertion pins the code rather than its layout.
    private func compact(_ source: String) -> String {
        source.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    private func helperSource(file: String = "main.swift") throws -> String {
        try String(contentsOf: helperSources().appendingPathComponent(file), encoding: .utf8)
    }

    /// Every file of the executable, for a rule that holds wherever code moves.
    private func everyHelperSource() throws -> String {
        let files = try FileManager.default.contentsOfDirectory(atPath: helperSources().path)
            .filter { $0.hasSuffix(".swift") }
            .sorted()
        XCTAssertTrue(files.contains("main.swift"))
        return try files.map { try helperSource(file: $0) }.joined(separator: "\n")
    }

    private func helperSources() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources")
            .appendingPathComponent("CodecastComputerUse")
    }
}
