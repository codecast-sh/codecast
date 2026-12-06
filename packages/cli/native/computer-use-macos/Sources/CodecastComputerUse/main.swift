import AppKit
import ApplicationServices
import CodecastComputerUseCore
import CoreGraphics
import Darwin
import Foundation
import ImageIO
import IOKit.pwr_mgt
import Vision

// The codecast computer helper. One signed app with a fixed identity asks for
// Accessibility and Screen Recording, so the human grants them once and every
// codecast release keeps the grant. Nothing else in codecast may ask.

private let providerVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.0.0"

struct Request: Decodable {
    let id: Int
    let method: String
    let params: [String: JSONValue]?
    let token: String?
}

enum JSONValue: Decodable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else {
            self = .object(try container.decode([String: JSONValue].self))
        }
    }

    var string: String? {
        if case let .string(value) = self { return value }
        return nil
    }

    var number: Double? {
        if case let .number(value) = self { return value }
        return nil
    }

    var bool: Bool? {
        if case let .bool(value) = self { return value }
        return nil
    }
}

struct ProviderError: Error {
    let code: ComputerErrorCode
    let message: String
    /// The action was sent and got no answer, so it may have landed.
    let outcomeUnknown: Bool

    init(_ code: ComputerErrorCode, _ message: String, outcomeUnknown: Bool = false) {
        self.code = code
        self.message = message
        self.outcomeUnknown = outcomeUnknown
    }

    /// The action itself ran; only reading the window after it failed.
    func afterAction() -> ProviderError {
        ProviderError(code, "\(message) (the action itself was sent; read the window before acting again)", outcomeUnknown: true)
    }
}

struct AppDescriptor {
    let name: String
    let bundleId: String?
    let pid: pid_t
    let app: NSRunningApplication

    /// Chromium and Electron apps expose nothing until asked. Applying this
    /// broadly is harmful: on a native Cocoa app it can collapse the tree to
    /// the app root, so the list is exact rather than heuristic.
    var needsManualAccessibilityMode: Bool {
        guard let bundleId = bundleId?.lowercased() else { return false }
        return bundleId.hasPrefix("com.google.chrome") ||
            bundleId.hasPrefix("com.microsoft.edgemac") ||
            bundleId.hasPrefix("com.brave.browser") ||
            bundleId.hasPrefix("com.operasoftware.opera") ||
            bundleId.hasPrefix("com.vivaldi.vivaldi") ||
            bundleId == "com.github.electron" ||
            bundleId == "com.tinyspeck.slackmacgap" ||
            bundleId == "com.spotify.client" ||
            bundleId == "com.hnc.discord" ||
            bundleId == "com.microsoft.teams2" ||
            bundleId == "notion.id"
    }

    var isKnownBrowser: Bool {
        let bundle = bundleId?.lowercased() ?? ""
        let appName = name.lowercased()
        return bundle == "com.apple.safari" ||
            bundle == "org.mozilla.firefox" ||
            bundle == "company.thebrowser.browser" ||
            bundle == "app.zen-browser.zen" ||
            bundle.hasPrefix("com.google.chrome") ||
            bundle.hasPrefix("com.microsoft.edgemac") ||
            bundle.hasPrefix("com.brave.browser") ||
            bundle.hasPrefix("com.operasoftware.opera") ||
            bundle.hasPrefix("com.vivaldi.vivaldi") ||
            appName == "safari" ||
            appName == "firefox" ||
            appName == "arc" ||
            appName == "zen" ||
            appName.contains("chrome") ||
            appName.contains("chromium") ||
            appName.contains("edge") ||
            appName.contains("brave") ||
            appName.contains("opera") ||
            appName.contains("vivaldi")
    }
}

final class ElementRecord {
    let index: Int
    let element: AXUIElement
    /// Refreshed when a cached snapshot is reused, so a click that falls back
    /// to the mouse lands where the element is now.
    var localFrame: CGRect?
    let actions: [String]
    let signature: String
    /// Takes a press and has no name: words read off the pixels inside its
    /// frame become its label.
    let unnamedPressable: Bool
    /// Set for words read off the pixels with no element behind them. `element`
    /// is then the window, and an action on the index goes to the point.
    let visibleText: String?
    /// Inside a web area (a browser page, an Electron app's content). A value
    /// read back there is the page's accessibility mirror, which can echo a
    /// write the page itself rejected or replaced.
    let inWebContent: Bool

    init(
        index: Int,
        element: AXUIElement,
        localFrame: CGRect?,
        actions: [String],
        signature: String,
        unnamedPressable: Bool = false,
        visibleText: String? = nil,
        inWebContent: Bool = false
    ) {
        self.inWebContent = inWebContent
        self.index = index
        self.element = element
        self.localFrame = localFrame
        self.actions = actions
        self.signature = signature
        self.unnamedPressable = unnamedPressable
        self.visibleText = visibleText
    }
}

struct Snapshot {
    let id: String
    let app: AppDescriptor
    let windowTitle: String
    let windowBounds: CGRect
    let windowId: CGWindowID
    let windowLayer: Int
    let treeText: String
    let focusedElementId: Int?
    let screenshot: ScreenshotPayload?
    let screenshotStatus: ScreenshotStatus
    let elements: [Int: ElementRecord]
    let truncated: Bool
    let maxDepthReached: Bool
    /// The app's notification count when the walk began, nil when the app
    /// cannot be observed. A count that has not moved since is the proof that
    /// this snapshot still describes the window.
    let eventMark: Int?
    /// The pixels were read for this tree, so the next one must read them too
    /// or the indexes that name visible text stop resolving.
    let readPixels: Bool
    /// "sheet" or "dialog" while one covers the window, so the tree lists only it.
    let blockedBy: String?

    /// A cached snapshot exists to prove element identity; the picture belongs
    /// to the read that took it.
    func withoutScreenshotPayload() -> Snapshot {
        Snapshot(
            id: id,
            app: app,
            windowTitle: windowTitle,
            windowBounds: windowBounds,
            windowId: windowId,
            windowLayer: windowLayer,
            treeText: treeText,
            focusedElementId: focusedElementId,
            screenshot: nil,
            screenshotStatus: .skipped,
            elements: elements,
            truncated: truncated,
            maxDepthReached: maxDepthReached,
            eventMark: eventMark,
            readPixels: readPixels,
            blockedBy: blockedBy
        )
    }
}

/// A window picture the helper wrote to a file (ScreenshotFile).

struct ScreenshotPayload {
    let path: String
    let bytes: Int
    let width: Int
    let height: Int
    /// Picture pixels per window point.
    let scale: Double
    /// The window region it shows, in window points, when it is a `--crop`.
    let crop: CGRect?
}

/// What a read asks of its picture.
struct ScreenshotRequest {
    let fullResolution: Bool
    /// Window points, from `--crop`.
    let crop: CGRect?
    let directory: String

    init(params: [String: JSONValue]) throws {
        fullResolution = params["fullResolution"]?.bool == true
        directory = params["screenshotDir"]?.string ?? ScreenshotFile.defaultDirectory()
        if case let .object(rect)? = params["crop"] {
            guard let x = rect["x"]?.number, let y = rect["y"]?.number,
                  let width = rect["width"]?.number, let height = rect["height"]?.number,
                  width > 0, height > 0
            else {
                throw ProviderError(.invalidArgument, "crop needs x, y, width and height in window points, width and height above 0")
            }
            crop = CGRect(x: x, y: y, width: width, height: height)
        } else {
            crop = nil
        }
    }
}

enum ScreenshotStatus {
    case captured
    case skipped
    case failed(String)
}

private struct CachedSnapshotEntry {
    let snapshotId: String
    let keys: [String]
    let createdAt: Date
}

final class Provider {
    private var snapshots: [String: Snapshot] = [:]
    private var snapshotEntries: [CachedSnapshotEntry] = []
    /// The tree an action saw just before it acted, so the result can say what
    /// the action changed rather than hand back a whole tree to compare by eye.
    private var preActionTree: String?
    /// The target app and its notification count just before the action ran.
    private var settleMark: (pid: pid_t, count: Int?)?
    /// The target window's pixels just before the action, for `pixelChange`.
    private var prePixels: (pid: pid_t, windowId: CGWindowID, frame: PixelFrame)?
    /// Milliseconds per phase of the action in flight, returned when asked for.
    private var phases: [(String, Double)] = []
    private var phaseStart = ProcessInfo.processInfo.systemUptime

    private func phase(_ name: String) {
        let now = ProcessInfo.processInfo.systemUptime
        phases.append((name, ((now - phaseStart) * 10_000).rounded() / 10))
        phaseStart = now
    }

    func handle(method: String, params: [String: JSONValue]) throws -> Any {
        switch method {
        case "handshake":
            return try ProviderCapabilities(providerVersion: providerVersion).jsonObject()
        case "listApps":
            return ["apps": listApps().map(renderListedApp)]
        case "listWindows":
            try requireUsableScreen()
            return try listWindows(params: params)
        case "getAppState":
            try requireUsableScreen()
            // Read before observing, which replaces the cached entry.
            let previous = params["diff"]?.bool == true ? try cachedSnapshot(params: params)?.treeText : nil
            let roundTripsBefore = AXRoundTrips.count
            var result = renderSnapshot(try observe(params: params))
            if let previous { result["baselineTreeText"] = previous }
            if params["timings"]?.bool == true { result["walkRoundTrips"] = AXRoundTrips.count - roundTripsBefore }
            return result
        case "click":
            return try actionResult(params: params, awaitsLateReaction: true) { try click(params: params) }
        case "performSecondaryAction":
            return try actionResult(params: params) { try performSecondaryAction(params: params) }
        case "setValue":
            return try actionResult(params: params) { try setValue(params: params) }
        case "typeText":
            return try actionResult(params: params, awaitsLateReaction: true) { try typeText(params: params) }
        case "pressKey":
            return try actionResult(params: params, awaitsLateReaction: true) { try pressKey(params: params) }
        case "hotkey":
            return try actionResult(params: params, awaitsLateReaction: true) { try hotkey(params: params) }
        case "pasteText":
            return try actionResult(params: params, awaitsLateReaction: true) { try pasteText(params: params) }
        case "scroll":
            return try actionResult(params: params, awaitsLateReaction: true) { try scroll(params: params) }
        case "drag":
            return try actionResult(params: params, awaitsLateReaction: true) { try drag(params: params) }
        default:
            throw ProviderError(.invalidArgument, "unknown method '\(method)'")
        }
    }

    /// Every action returns a fresh snapshot, so the agent never has to ask for
    /// state between two actions.
    ///
    /// The pixels are compared only when the tree shows no change, the one case
    /// the CLI reads them for. A click that changed neither (`awaitsLateReaction`)
    /// keeps listening a while longer before it reads as ignored: a sheet that
    /// opens after a moment's work used to be missing from the result.
    private func actionResult(
        params: [String: JSONValue],
        awaitsLateReaction: Bool = false,
        action runAction: () throws -> [String: Any]
    ) throws -> [String: Any] {
        try requireUsableScreen()
        preActionTree = nil
        settleMark = nil
        prePixels = nil
        phases = []
        phaseStart = ProcessInfo.processInfo.systemUptime
        let actedAt = phaseStart
        var action = try runAction()
        phase("act")
        // An app updates its tree on its own run loop after the event lands; a
        // read in the same instant reports the old state as "no change".
        waitForSettle(path: action["path"] as? String)
        phase("settle")
        do {
            let settledCount = settleMark.flatMap { AppEventMonitor.shared.count(pid: $0.pid) }
            var snapshot = try observe(params: params)
            phase("walk")
            var pixels = treeUnchanged(snapshot) ? pixelChange(after: snapshot) : nil
            phase("pixelsAfter")
            if awaitsLateReaction, treeUnchanged(snapshot), !PixelChange.showsReaction(pixels),
               let settledCount, awaitLateReaction(since: actedAt, countAfterSettle: settledCount) {
                snapshot = try observe(params: params)
                pixels = treeUnchanged(snapshot) ? pixelChange(after: snapshot) : nil
                phase("lateReaction")
            }
            var result = renderActionResult(action: action, snapshot: snapshot)
            if let pixels { result["pixelChange"] = pixels }
            if params["timings"]?.bool == true {
                result["timingsMs"] = Dictionary(phases, uniquingKeysWith: +)
            }
            return result
        } catch let error as ProviderError
            where (error.code == .windowNotFound || error.code == .windowStale) && hasRequestedWindowSelector(params) {
            var fallbackParams = params
            fallbackParams.removeValue(forKey: "windowId")
            fallbackParams.removeValue(forKey: "windowIndex")
            if action["verification"] == nil {
                action["verification"] = ["state": "unverified", "reason": "window_changed"]
            }
            do {
                return renderActionResult(action: action, snapshot: try observe(params: fallbackParams))
            } catch let error as ProviderError {
                throw error.afterAction()
            }
        } catch let error as ProviderError {
            throw error.afterAction()
        }
    }

    /// True when there is a pre-action tree and the CLI's diff would find
    /// nothing in it to report.
    private func treeUnchanged(_ snapshot: Snapshot) -> Bool {
        guard let preActionTree else { return true }
        return !TreeChange.bodyChanged(preActionTree, snapshot.treeText)
    }

    /// Waits, up to `ActionSettle.lateReactionCeiling` after the action, for
    /// the app to post anything, then for it to go quiet. False when it stayed
    /// silent or cannot be observed: the result stands as it was read.
    private func awaitLateReaction(since actedAt: TimeInterval, countAfterSettle: Int) -> Bool {
        guard let pid = settleMark?.pid else { return false }
        let clock = { ProcessInfo.processInfo.systemUptime }
        while AppEventMonitor.shared.count(pid: pid) == countAfterSettle {
            guard clock() - actedAt < ActionSettle.lateReactionCeiling else { return false }
            usleep(ActionSettle.pollMicroseconds)
        }
        var settle = ActionSettle(path: nil, countBeforeAction: countAfterSettle, now: clock())
        while !settle.isSettled(
            count: AppEventMonitor.shared.count(pid: pid),
            lastEventAt: AppEventMonitor.shared.lastEvent(pid: pid),
            now: clock()
        ) {
            usleep(ActionSettle.pollMicroseconds)
        }
        return true
    }

    private func waitForSettle(path: String?) {
        let pid = settleMark?.pid
        let clock = { ProcessInfo.processInfo.systemUptime }
        var settle = ActionSettle(path: path, countBeforeAction: settleMark?.count, now: clock())
        while !settle.isSettled(
            count: pid.flatMap { AppEventMonitor.shared.count(pid: $0) },
            lastEventAt: pid.flatMap { AppEventMonitor.shared.lastEvent(pid: $0) },
            now: clock()
        ) {
            usleep(ActionSettle.pollMicroseconds)
        }
    }

    private func observe(params: [String: JSONValue]) throws -> Snapshot {
        let query = try requiredString(params, "app")
        let windowId = try requestedWindowId(params)
        let windowIndex = try requestedWindowIndex(params)
        let app = try resolveApp(query)
        let restoreWindow = params["restoreWindow"]?.bool == true
        if restoreWindow {
            raiseWindow(app)
        }
        let snapshot = try buildSnapshot(
            app: app,
            screenshot: params["noScreenshot"]?.bool == true ? nil : try ScreenshotRequest(params: params),
            windowId: windowId,
            windowIndex: windowIndex,
            restoreWindow: restoreWindow,
            forcePixels: params["readPixels"]?.bool == true
        )
        rememberSnapshot(query: query, app: app, snapshot: snapshot.withoutScreenshotPayload(), windowIndex: windowIndex)
        return snapshot
    }

    private func rememberSnapshot(query: String, app: AppDescriptor, snapshot cached: Snapshot, windowIndex: Int?) {
        let keys = SnapshotCacheKeys.aliases(
            query: query,
            appName: app.name,
            bundleId: app.bundleId,
            pid: app.pid,
            windowId: cached.windowId,
            windowIndex: windowIndex
        )
        for key in keys {
            snapshots[key] = cached
        }
        snapshotEntries.append(CachedSnapshotEntry(snapshotId: cached.id, keys: keys, createdAt: Date()))
        pruneSnapshotCache()
    }

    private func pruneSnapshotCache() {
        let now = Date()
        while let oldest = snapshotEntries.first,
              ComputerSnapshotCachePolicy.shouldPrune(
                  entryCount: snapshotEntries.count,
                  createdAt: oldest.createdAt,
                  now: now
              ) {
            let expired = snapshotEntries.removeFirst()
            for key in expired.keys where snapshots[key]?.id == expired.snapshotId {
                snapshots.removeValue(forKey: key)
            }
        }
    }

    /// Re-observation before every action. Cached frames go stale after a window
    /// moves or a list scrolls, and stale geometry turns an intended action into
    /// a misclick.
    private func currentSnapshot(params: [String: JSONValue]) throws -> Snapshot {
        pruneSnapshotCache()
        let cached = try cachedSnapshot(params: params)
        if let cached {
            try ensureWindowStillAvailable(cached)
            if let unchanged = try unchangedSince(cached, params: params) {
                markBeforeAction(unchanged, eventCount: unchanged.eventMark)
                return unchanged
            }
        }
        var observeParams = params.merging(["noScreenshot": .bool(true)]) { _, replacement in replacement }
        if cached?.readPixels == true { observeParams["readPixels"] = .bool(true) }
        let snapshot = try observe(params: observeParams)
        try validateRequestedElements(cached: cached, current: snapshot, params: params)
        markBeforeAction(snapshot, eventCount: AppEventMonitor.shared.count(pid: snapshot.app.pid))
        return snapshot
    }

    private func markBeforeAction(_ snapshot: Snapshot, eventCount: Int?) {
        phase("preWalk")
        preActionTree = snapshot.treeText
        settleMark = (snapshot.app.pid, eventCount)
        defer { phase("pixelsBefore") }
        prePixels = WindowCapture.pixels(pid: snapshot.app.pid, windowId: snapshot.windowId)
            .map { (snapshot.app.pid, snapshot.windowId, $0) }
    }

    /// Where the window's pixels changed across the action, and, when they
    /// did, whether the window went on changing by itself a moment later
    /// (a spinner, a video, a clock), which makes the first answer noise.
    private func pixelChange(after snapshot: Snapshot) -> [String: Any]? {
        guard let before = prePixels, before.pid == snapshot.app.pid, before.windowId == snapshot.windowId,
              let after = WindowCapture.pixels(pid: before.pid, windowId: before.windowId)
        else { return nil }
        let changed = PixelChange.changedRect(before.frame, after)
        var repainting: CGRect?
        if changed != nil {
            usleep(PixelChange.repaintProbeMicroseconds)
            repainting = WindowCapture.pixels(pid: before.pid, windowId: before.windowId).flatMap { PixelChange.changedRect(after, $0) }
        }
        return ["changed": PixelChange.json(changed), "repainting": PixelChange.json(repainting)]
    }

    /// The tree the agent read, when the app has posted no notification since
    /// it was walked: every element in it is still the one the index named, so
    /// the action skips a second walk. Values an app changes without telling
    /// anyone can be stale here, which an action never reads; the frames it may
    /// click at are read again.
    private func unchangedSince(_ cached: Snapshot, params: [String: JSONValue]) throws -> Snapshot? {
        guard params["restoreWindow"]?.bool != true,
              let mark = cached.eventMark,
              AppEventMonitor.shared.count(pid: cached.app.pid) == mark,
              let window = cached.elements[0]?.element,
              blockingSurface(among: copyArray(window, kAXChildrenAttribute as String) ?? []) == nil
        else {
            return nil
        }
        for key in ["elementIndex", "toElementIndex"] {
            guard let index = try optionalInteger(params, key), let record = cached.elements[index], record.visibleText == nil else { continue }
            record.localFrame = absoluteFrame(record.element).map {
                $0.offsetBy(dx: -cached.windowBounds.minX, dy: -cached.windowBounds.minY)
            }
        }
        return cached
    }

    private func cachedSnapshot(params: [String: JSONValue]) throws -> Snapshot? {
        guard let query = params["app"]?.string, !query.isEmpty else { return nil }
        let keys = SnapshotCacheKeys.lookupOrder(
            query: query,
            windowId: try requestedWindowId(params),
            windowIndex: try requestedWindowIndex(params)
        )
        for key in keys {
            if let cached = snapshots[key] { return cached }
        }
        return nil
    }

    private func validateRequestedElements(cached: Snapshot?, current: Snapshot, params: [String: JSONValue]) throws {
        guard params["elementIndex"]?.number != nil else { return }
        let index = try requiredInteger(params, "elementIndex")
        guard let cached else {
            throw ProviderError(
                .elementNotFound,
                "element indexes require a fresh get-app-state snapshot for this app and window"
            )
        }
        if let noun = current.blockedBy, cached.blockedBy == nil {
            throw ProviderError(.elementNotFound, BlockingSurface.openedSince(noun: noun, index: index, tree: current.treeText))
        }
        guard let expected = cached.elements[index], let actual = current.elements[index] else {
            throw ProviderError(
                .elementNotFound,
                "element \(index) is stale; run get-app-state again and use a fresh element index"
            )
        }
        guard expected.signature == actual.signature else {
            throw ProviderError(
                .elementNotFound,
                "element \(index) changed since the last snapshot; run get-app-state again and use a fresh element index"
            )
        }
    }

    private func ensureWindowStillAvailable(_ snapshot: Snapshot) throws {
        guard WindowCapture.candidates(pid: snapshot.app.pid).contains(where: { $0.windowId == snapshot.windowId }) else {
            throw ProviderError(
                .windowStale,
                "window \(Int(snapshot.windowId)) is no longer available; run get-app-state again to refresh the target window"
            )
        }
    }

    private func listApps() -> [AppDescriptor] {
        var seen = Set<String>()
        return NSWorkspace.shared.runningApplications
            .filter { !$0.isTerminated && $0.activationPolicy == .regular }
            .compactMap { app in
                guard let name = app.localizedName, !name.isEmpty else { return nil }
                let pid = app.processIdentifier
                guard pid > 0, pidIsLive(pid) else { return nil }
                let key = (app.bundleIdentifier ?? "pid:\(pid)").lowercased()
                guard seen.insert(key).inserted else { return nil }
                return AppDescriptor(name: name, bundleId: app.bundleIdentifier, pid: pid, app: app)
            }
            .sorted { lhs, rhs in
                if lhs.app.isActive != rhs.app.isActive {
                    return lhs.app.isActive && !rhs.app.isActive
                }
                return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
            }
    }

    private func renderListedApp(_ app: AppDescriptor) -> [String: Any] {
        [
            "name": app.name,
            "bundleId": jsonNullable(app.bundleId),
            "pid": Int(app.pid),
            "isRunning": true,
            "lastUsedAt": NSNull(),
            "useCount": NSNull(),
        ]
    }

    /// The pid a request targets, for picking its lane; nil when it names no
    /// app or the name does not resolve, which the request itself reports.
    func targetPid(params: [String: JSONValue]) -> pid_t? {
        guard let query = params["app"]?.string else { return nil }
        return try? resolveApp(query).pid
    }

    private func resolveApp(_ query: String) throws -> AppDescriptor {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw ProviderError(.invalidArgument, "app query must not be empty")
        }
        if let pid = parsePid(trimmed) {
            guard let app = appByPid(pid) else {
                throw ProviderError(.appNotFound, "app '\(trimmed)' not found")
            }
            try rejectBlockedApp(app)
            return app
        }
        if AppBlockList.isBlocked(trimmed) {
            throw ProviderError(.appBlocked, AppBlockList.blockedMessage(trimmed))
        }
        guard let app = listApps().first(where: { matches($0, query: trimmed) }) else {
            throw ProviderError(.appNotFound, "app '\(trimmed)' not found")
        }
        try rejectBlockedApp(app)
        return app
    }

    private func rejectBlockedApp(_ app: AppDescriptor) throws {
        guard let bundle = app.bundleId, AppBlockList.isBlocked(bundle) else { return }
        throw ProviderError(.appBlocked, AppBlockList.blockedMessage(bundle))
    }

    private func listWindows(params: [String: JSONValue]) throws -> [String: Any] {
        let app = try resolveApp(try requiredString(params, "app"))
        let windows = WindowCapture.candidates(pid: app.pid)
            .filter { $0.layer == 0 }
            .enumerated()
            .map { index, candidate -> [String: Any] in
                [
                    "index": index,
                    "app": [
                        "name": app.name,
                        "bundleId": jsonNullable(app.bundleId),
                        "pid": Int(app.pid),
                    ],
                    "id": Int(candidate.windowId),
                    "title": candidate.title ?? "",
                    "x": Int(candidate.bounds.origin.x.rounded()),
                    "y": Int(candidate.bounds.origin.y.rounded()),
                    "width": Int(candidate.bounds.width.rounded()),
                    "height": Int(candidate.bounds.height.rounded()),
                    "isMinimized": false,
                    "isOffscreen": !candidate.isOnScreen,
                    "screenIndex": jsonNullable(screenIndex(for: candidate.bounds)),
                    "isMain": NSNull(),
                    "platform": ["layer": candidate.layer, "alpha": candidate.alpha],
                ]
            }
        return ["app": renderListedApp(app), "windows": windows]
    }

    private func appByPid(_ pid: pid_t) -> AppDescriptor? {
        guard let app = NSRunningApplication(processIdentifier: pid),
              !app.isTerminated,
              let name = app.localizedName
        else {
            return nil
        }
        return AppDescriptor(name: name, bundleId: app.bundleIdentifier, pid: pid, app: app)
    }

    private func buildSnapshot(
        app: AppDescriptor,
        screenshot request: ScreenshotRequest?,
        windowId: CGWindowID?,
        windowIndex: Int?,
        restoreWindow: Bool,
        forcePixels: Bool
    ) throws -> Snapshot {
        guard accessibilityTrustedSettled() else {
            // Agents retry failed observations, so a runtime call stays quiet.
            // Only the explicit setup flow opens a macOS privacy prompt.
            throw ProviderError(
                .permissionDenied,
                "Accessibility permission is required. Run `cast computer permissions --id accessibility`, grant Accessibility to codecast computer in System Settings, then retry."
            )
        }
        let appElement = AXUIElementCreateApplication(app.pid)
        var probe: CFTypeRef?
        if AXUIElementCopyAttributeValue(appElement, kAXRoleAttribute as CFString, &probe) == .cannotComplete {
            throw ProviderError(.actionTimeout, AppResponsiveness.notResponding(app: app.name))
        }
        // Read before the walk, so a change during it marks the tree as old.
        let eventMark = AppEventMonitor.shared.count(pid: app.pid)
        enableManualAccessibilityIfNeeded(appElement, app: app)
        let windowCandidates = WindowCapture.candidates(pid: app.pid)
        let focused = try focusedWindow(
            appElement: appElement,
            app: app,
            visibleWindowCount: windowCandidates.count,
            allowRecovery: restoreWindow
        )
        let focusedTitle = stringAttribute(focused, kAXTitleAttribute as String) ?? app.name
        let includeScreenshot = request != nil
        let canCaptureScreenshot = includeScreenshot && screenCaptureTrustedSettled()
        guard let capture = WindowCapture.resolve(
            candidates: windowCandidates,
            titleHint: focusedTitle,
            windowId: windowId,
            windowIndex: windowIndex,
            captureImage: canCaptureScreenshot
        ) else {
            throw ProviderError(.windowNotFound, "app '\(app.name)' has no on-screen window")
        }
        guard let window = matchingWindow(
            appElement: appElement,
            capture: capture,
            focused: focused,
            explicitTarget: windowId != nil || windowIndex != nil
        ) else {
            throw ProviderError(
                .windowNotFound,
                "could not match an accessibility window to the requested window; run get-app-state again or retry without a window selector"
            )
        }
        let title = stringAttribute(window, kAXTitleAttribute as String) ?? capture.title ?? app.name
        let focusedNow = focusedElement(appElement: appElement)
        var renderer = TreeRenderer(windowBounds: capture.bounds, focused: focusedNow, compactBrowserTabs: app.isKnownBrowser)
        renderer.render(window)
        if renderer.truncated, !renderer.maxDepthReached, !renderer.reader.stalled {
            let onScreen = TreeRenderer(
                windowBounds: capture.bounds,
                focused: focusedNow,
                compactBrowserTabs: app.isKnownBrowser,
                reader: renderer.reader,
                pruneOffscreen: true
            )
            onScreen.render(window)
            onScreen.lines.append("\t" + VisibleRegion.note)
            renderer = onScreen
        }
        var lines = renderer.lines
        var records = renderer.records
        if renderer.reader.stalled { lines.append("\t" + AppResponsiveness.stalledNote) }
        if let modal = (copyArray(appElement, kAXWindowsAttribute as String) ?? []).first(where: {
            !CFEqual($0, window) && boolAttribute($0, "AXModal") == true
        }), let modalId = windowNumber(modal) {
            let note = BlockingSurface.blockedNote(dialogTitle: stringAttribute(modal, kAXTitleAttribute as String) ?? "", windowId: Int(modalId))
            lines.insert("\t" + note, at: min(1, lines.count))
        }
        let readPixels = forcePixels || !renderer.hasApplicationControl
        if readPixels {
            let image = capture.image ?? (CGPreflightScreenCaptureAccess()
                ? WindowCapture.resolve(candidates: windowCandidates, titleHint: nil, windowId: capture.windowId, windowIndex: nil, captureImage: true)?.image
                : nil)
            if let image {
                mergeVisibleText(
                    TextRecognizer.read(image, size: capture.bounds.size),
                    into: &lines,
                    records: &records,
                    window: window,
                    nextIndex: renderer.nextIndex
                )
            } else {
                lines.append("\t" + VisibleText.needsScreenRecording)
            }
        }
        let id = UUID().uuidString
        var screenshot: ScreenshotPayload?
        var writeFailure: String?
        if let request {
            do {
                screenshot = try capture.screenshotPayload(request, snapshotId: id)
            } catch let failure as ScreenshotFile.Failure {
                writeFailure = "the capture could not be written to \(request.directory): \(failure)"
            } catch let failure as PrivateFileWrite.Failure {
                writeFailure = "the capture could not be written to \(request.directory): \(failure)"
            }
        }
        let screenshotStatus: ScreenshotStatus = if screenshot != nil {
            .captured
        } else if let writeFailure {
            .failed(writeFailure)
        } else if includeScreenshot && !canCaptureScreenshot {
            .failed("Screen Recording permission is required for codecast computer; grant it or pass --no-screenshot to read the accessibility tree only.")
        } else if includeScreenshot {
            .failed("window screenshot capture returned no image; retry with --no-screenshot if the accessibility tree is enough.")
        } else {
            .skipped
        }
        return Snapshot(
            id: id,
            app: app,
            windowTitle: title,
            windowBounds: capture.bounds,
            windowId: capture.windowId,
            windowLayer: capture.layer,
            treeText: renderTreeText(
                app: app,
                title: title,
                lines: lines,
                focused: renderer.focusedSummary
            ),
            focusedElementId: renderer.focusedElementId,
            screenshot: screenshot,
            screenshotStatus: screenshotStatus,
            elements: records,
            truncated: renderer.truncated,
            maxDepthReached: renderer.maxDepthReached,
            eventMark: eventMark,
            readPixels: readPixels,
            blockedBy: renderer.blockedBy
        )
    }

    private func renderSnapshot(_ snapshot: Snapshot) -> [String: Any] {
        var screenshot: Any = NSNull()
        if let payload = snapshot.screenshot {
            var rendered: [String: Any] = [
                "path": payload.path,
                "format": "png",
                "bytes": payload.bytes,
                "width": payload.width,
                "height": payload.height,
                "scale": payload.scale,
            ]
            if let crop = payload.crop {
                rendered["crop"] = [
                    "x": Int(crop.minX.rounded()), "y": Int(crop.minY.rounded()),
                    "width": Int(crop.width.rounded()), "height": Int(crop.height.rounded()),
                ]
            }
            screenshot = rendered
        }
        return [
            "snapshot": [
                "id": snapshot.id,
                "app": [
                    "name": snapshot.app.name,
                    "bundleId": jsonNullable(snapshot.app.bundleId),
                    "pid": Int(snapshot.app.pid),
                ],
                "window": [
                    "id": Int(snapshot.windowId),
                    "title": snapshot.windowTitle,
                    "x": Int(snapshot.windowBounds.origin.x.rounded()),
                    "y": Int(snapshot.windowBounds.origin.y.rounded()),
                    "width": Int(snapshot.windowBounds.width.rounded()),
                    "height": Int(snapshot.windowBounds.height.rounded()),
                    "isMinimized": false,
                    "isOffscreen": false,
                    "screenIndex": jsonNullable(screenIndex(for: snapshot.windowBounds)),
                    "platform": ["layer": snapshot.windowLayer],
                ],
                "coordinateSpace": "window",
                "treeText": snapshot.treeText,
                "elementCount": snapshot.elements.count,
                "focusedElementId": jsonNullable(snapshot.focusedElementId),
                "elements": renderElementFrames(snapshot),
                "truncation": [
                    "truncated": snapshot.truncated,
                    "maxNodes": SnapshotLimits.maxNodes,
                    "maxDepth": SnapshotLimits.maxDepth,
                    "maxDepthReached": snapshot.maxDepthReached,
                ],
            ],
            "screenshot": screenshot,
            "screenshotStatus": renderScreenshotStatus(snapshot.screenshotStatus, snapshot: snapshot),
        ]
    }

    /// Window-local frames by index, for a click at a point the tree names. A
    /// control that advertises a press and ignores it can only be reached this
    /// way, and a frame read off a screenshot is a guess.
    private func renderElementFrames(_ snapshot: Snapshot) -> [[String: Any]] {
        snapshot.elements.keys.sorted().compactMap { index in
            guard let frame = snapshot.elements[index]?.localFrame else { return nil }
            return [
                "index": index,
                "x": Int(frame.minX.rounded()),
                "y": Int(frame.minY.rounded()),
                "width": Int(frame.width.rounded()),
                "height": Int(frame.height.rounded()),
            ]
        }
    }

    private func renderActionResult(action: [String: Any], snapshot: Snapshot) -> [String: Any] {
        var result = renderSnapshot(snapshot)
        var metadata = action
        metadata["targetWindowId"] = Int(snapshot.windowId)
        result["action"] = metadata
        if let preActionTree { result["baselineTreeText"] = preActionTree }
        return result
    }

    /// A click never raises: an accessibility press when the element takes
    /// one, else a real press, which reaches a window in the back through
    /// `BackgroundMouse`. `--restore-window` brings the window forward first.
    private func click(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let button = try mouseButton(params["mouseButton"]?.string)
        let count = try positiveInteger(params["clickCount"]?.number, defaultValue: 1, name: "clickCount")
        guard count <= SyntheticMouseClickDelivery.maxClickCount else {
            throw ProviderError(.invalidArgument, "clickCount must be at most \(SyntheticMouseClickDelivery.maxClickCount)")
        }
        let modifiers = try parseModifiers(params["modifiers"]?.string)
        let forceMouse = params["mouse"]?.bool == true
        let accessible = modifiers.isEmpty && count <= 1 && button.hasAccessibilityAction
        if let elementIndex = try optionalInteger(params, "elementIndex") {
            let record = try element(snapshot, elementIndex)
            let point = center(record.localFrame, in: snapshot.windowBounds)
            if record.visibleText != nil, let point {
                return try clickPoint(point, button: button, count: count, modifiers: modifiers, accessible: accessible, snapshot: snapshot, params: params)
            }
            if !forceMouse, accessible {
                let shown = pointAt(point, snapshot: snapshot, params: params)
                if let actionName = try performClickAction(element: record.element, mouseButton: button) {
                    pressAt(shown)
                    return actionMetadata(path: "accessibility", actionName: actionName)
                }
            }
            guard let point else {
                throw ProviderError(.elementNotClickable, "element \(record.index) has no clickable frame")
            }
            return actionMetadata(
                path: "synthetic",
                fallbackReason: forceMouse ? "mouseRequested" : "actionUnsupported",
                verification: try syntheticClick(at: point, button: button, count: count, modifiers: modifiers, snapshot: snapshot, params: params)
            )
        }
        return try clickPoint(
            try coordinatePoint(params: params, xKey: "x", yKey: "y", snapshot: snapshot),
            button: button,
            count: count,
            modifiers: modifiers,
            accessible: accessible,
            snapshot: snapshot,
            params: params
        )
    }

    private func clickPoint(
        _ point: CGPoint,
        button: MouseButtonSelection,
        count: Int,
        modifiers: [KeyModifierName],
        accessible: Bool,
        snapshot: Snapshot,
        params: [String: JSONValue]
    ) throws -> [String: Any] {
        // A background window drops a real press, but the control under the
        // point can often be pressed through accessibility instead.
        if accessible, params["mouse"]?.bool != true, !isTargetWindowFocused(snapshot), let hit = pressableElement(at: point, snapshot: snapshot, button: button) {
            let shown = pointAt(point, snapshot: snapshot, params: params)
            if let actionName = try performClickAction(element: hit, mouseButton: button) {
                pressAt(shown)
                return actionMetadata(path: "accessibility", actionName: actionName, fallbackReason: "backgroundPointHit")
            }
        }
        return actionMetadata(
            path: "synthetic",
            verification: try syntheticClick(at: point, button: button, count: count, modifiers: modifiers, snapshot: snapshot, params: params)
        )
    }

    /// The agent cursor glides to where the action is about to land, unless the
    /// request or the session turned it off. It is drawn over everything, so it
    /// appears only where the target window is what the human sees at that
    /// point: a window in the back still takes an accessibility press, but a
    /// pointer gliding over whatever covers it would point at the wrong app.
    /// Returns the point when it was shown.
    @discardableResult
    private func pointAt(_ point: CGPoint?, snapshot: Snapshot, params: [String: JSONValue]) -> CGPoint? {
        guard let point, params["cursor"]?.bool != false, AgentCursor.enabledByEnvironment,
              visibleWindowOwner(at: point, target: snapshot.app.pid) == snapshot.app.pid
        else {
            return nil
        }
        AgentCursor.move(to: point)
        return point
    }

    private func pressAt(_ shown: CGPoint?) {
        guard shown != nil else { return }
        AgentCursor.press()
    }

    /// Whether a point of the target window falls inside a web page.
    private func isWebContent(at point: CGPoint, snapshot: Snapshot) -> Bool {
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(snapshot.app.pid), Float(point.x), Float(point.y), &hit) == .success,
              var current = hit
        else {
            return false
        }
        for _ in 0..<64 {
            let role = stringAttribute(current, kAXRoleAttribute as String)
            if role == "AXWebArea" { return true }
            if role == "AXWindow" { return false }
            guard let parent = copyElement(current, kAXParentAttribute as String) else { return false }
            current = parent
        }
        return false
    }

    /// The element under a window point that takes a press, if it belongs to
    /// the target window: the hit itself or one of its two nearest ancestors,
    /// since a click on a button's label hits the label.
    private func pressableElement(at point: CGPoint, snapshot: Snapshot, button: MouseButtonSelection) -> AXUIElement? {
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(snapshot.app.pid), Float(point.x), Float(point.y), &hit) == .success,
              var current = hit,
              let window = containingWindow(current),
              windowNumber(window) == snapshot.windowId
        else {
            return nil
        }
        let wanted: Set<String> = button == .right ? ["AXShowMenu"] : ["AXPress", "AXConfirm", "AXOpen"]
        for _ in 0..<3 {
            if !wanted.isDisjoint(with: actions(current)) { return current }
            guard let parent = copyElement(current, kAXParentAttribute as String) else { return nil }
            current = parent
        }
        return nil
    }

    /// A real mouse click: through the HID stream when the target is in front,
    /// fenced so it stops if focus moves; posted to the app when it is in the
    /// back, so the human's pointer and front app stay theirs.
    private func syntheticClick(
        at point: CGPoint,
        button: MouseButtonSelection,
        count: Int,
        modifiers: [KeyModifierName],
        snapshot: Snapshot,
        params: [String: JSONValue]
    ) throws -> [String: Any] {
        // Priming a background app touches window server focus, so it holds
        // the same lock as foreground input.
        try ForegroundInput.run {
            let shown = pointAt(point, snapshot: snapshot, params: params)
            if isTargetWindowFocused(snapshot) {
                try Input.click(at: point, button: button, count: count, modifiers: modifiers, targetWindow: snapshot)
                pressAt(shown)
                return syntheticVerification(.hid)
            }
            let target = try BackgroundMouse.target(snapshot: snapshot, params: params)
            let flags = modifiers.reduce(into: CGEventFlags()) { $0.insert($1.flag) }
            let report = try BackgroundMouse.click(target, at: point, button: button, count: count, flags: flags)
            pressAt(shown)
            return syntheticVerification(.process(pid: snapshot.app.pid), background: report)
        }
    }

    private func performClickAction(element: AXUIElement, mouseButton: MouseButtonSelection) throws -> String? {
        if mouseButton == .right {
            return try performAction(element, "AXShowMenu") ? "AXShowMenu" : nil
        }
        for action in ["AXPress", "AXConfirm", "AXOpen"] where try performAction(element, action) {
            return action
        }
        return nil
    }

    private func performSecondaryAction(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let record = try element(snapshot, try requiredInteger(params, "elementIndex"))
        let requested = try requiredString(params, "action")
        let action = record.actions.first {
            SnapshotRenderHeuristics.prettyAction($0).caseInsensitiveCompare(requested) == .orderedSame ||
                $0.caseInsensitiveCompare(requested) == .orderedSame
        }
        guard let action else {
            throw ProviderError(
                .actionNotSupported,
                "'\(requested)' is not a secondary action advertised by element \(record.index)"
            )
        }
        let point = center(record.localFrame, in: snapshot.windowBounds)
        let shown = pointAt(point, snapshot: snapshot, params: params)
        guard try performAction(record.element, action) else {
            throw ProviderError(.accessibilityError, "AXUIElementPerformAction(\(SnapshotRenderHeuristics.prettyAction(action))) failed")
        }
        pressAt(shown)
        return actionMetadata(path: "accessibility", actionName: SnapshotRenderHeuristics.prettyAction(action))
    }

    /// Verified by read back, matched against the value the write actually
    /// carried, so a numeric field that stored 3 for "3" still reads as verified.
    private func setValue(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let record = try element(snapshot, try requiredInteger(params, "elementIndex"))
        let expected = try requiredStringAllowingEmpty(params, "value")
        guard isSettable(record.element, kAXValueAttribute as String) else {
            throw ProviderError(.valueNotSettable, "element \(record.index) does not accept a value write")
        }
        pointAt(center(record.localFrame, in: snapshot.windowBounds), snapshot: snapshot, params: params)
        let coercion = AttributeValueCoercion(
            existingValue: rawAttributeValue(record.element, kAXValueAttribute as String),
            requested: expected
        )
        AXUIElementSetMessagingTimeout(record.element, AppResponsiveness.actionSeconds)
        let result: AXError
        switch coercion.writeValue {
        case .string:
            result = AXUIElementSetAttributeValue(record.element, kAXValueAttribute as CFString, expected as CFString)
        case let .integer(value):
            result = AXUIElementSetAttributeValue(record.element, kAXValueAttribute as CFString, NSNumber(value: value))
        case let .double(value):
            result = AXUIElementSetAttributeValue(record.element, kAXValueAttribute as CFString, NSNumber(value: value))
        case let .boolean(value):
            result = AXUIElementSetAttributeValue(record.element, kAXValueAttribute as CFString, value ? kCFBooleanTrue : kCFBooleanFalse)
        }
        if result == .cannotComplete {
            throw ProviderError(.actionTimeout, AppResponsiveness.outcomeUnknown("The value write"), outcomeUnknown: true)
        }
        guard result == .success else {
            throw ProviderError(.accessibilityError, "AXUIElementSetAttributeValue failed with \(result.rawValue)")
        }
        let verification: [String: Any]
        switch coercion.compare(readback: rawAttributeValue(record.element, kAXValueAttribute as String)) {
        case let .match(actualPreview):
            verification = verifiedAction(property: "value", expected: expected, actualPreview: actualPreview)
        case let .mismatch(actualPreview):
            verification = unverifiedAction(reason: "value_mismatch", expected: expected, actualPreview: actualPreview)
        case .unsupported:
            verification = unverifiedAction(reason: "readback_unsupported", expected: expected)
        }
        return actionMetadata(path: "accessibility", actionName: "AXSetValue", verification: readBack(verification, on: record))
    }

    private func typeText(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentKeyboardSnapshot(params: params)
        let text = try requiredString(params, "text")
        // A page hears typing as key events: a card field formats the number
        // and moves to the expiry on the 16th digit, and an accessibility
        // write skips all of that. So a field in web content gets keys, which
        // a background Chrome or Electron window takes like a typing person.
        if let focused = focusedRecord(snapshot), !focused.inWebContent,
           let verification = try TextInput.replaceSelection(focused.element, with: text) {
            return actionMetadata(path: "accessibility", actionName: "AXReplaceSelection", verification: readBack(verification, on: focused))
        }
        let route = try ForegroundInput.run {
            let route = inputRoute(snapshot)
            try Input.typeText(text, route: route)
            return route
        }
        return actionMetadata(
            path: "synthetic",
            actionName: "typeText",
            verification: syntheticVerification(route)
        )
    }

    private func pressKey(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentKeyboardSnapshot(params: params)
        let key = try requiredString(params, "key")
        let route = try ForegroundInput.run {
            let route = inputRoute(snapshot)
            try Input.pressChord(key, route: route)
            return route
        }
        return actionMetadata(
            path: "synthetic",
            actionName: "pressKey",
            verification: syntheticVerification(route)
        )
    }

    private func hotkey(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentKeyboardSnapshot(params: params)
        let key = try requiredString(params, "key")
        if KeyChord.isSelectAll(key), let focused = focusedRecord(snapshot), TextInput.selectAll(focused.element) {
            return actionMetadata(
                path: "accessibility",
                actionName: "AXSelectAll",
                verification: readBack(TextInput.selectionVerification(focused.element), on: focused)
            )
        }
        let route = try ForegroundInput.run {
            let route = inputRoute(snapshot)
            try Input.pressChord(key, route: route)
            return route
        }
        return actionMetadata(
            path: "synthetic",
            actionName: "hotkey",
            verification: syntheticVerification(route)
        )
    }

    private func pasteText(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentKeyboardSnapshot(params: params)
        let text = try requiredString(params, "text")
        guard PasteSafety.isWithinCap(text.utf8.count) else {
            throw ProviderError(.invalidArgument, PasteSafety.tooLargeMessage)
        }
        if let focused = focusedRecord(snapshot), let verification = try TextInput.replaceSelection(focused.element, with: text) {
            return actionMetadata(path: "accessibility", actionName: "AXReplaceSelection", verification: readBack(verification, on: focused))
        }
        try ForegroundInput.run { try Input.pasteText(text, route: inputRoute(snapshot)) }
        return actionMetadata(
            path: "clipboard",
            actionName: "paste",
            verification: unverifiedAction(reason: "clipboard_paste")
        )
    }

    private func scroll(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let direction = try scrollDirection(try requiredString(params, "direction"))
        let pages = try positiveNumber(params["pages"]?.number, defaultValue: 1, name: "pages")
        if let elementIndex = try optionalInteger(params, "elementIndex") {
            let record = try element(snapshot, elementIndex)
            pointAt(center(record.localFrame, in: snapshot.windowBounds), snapshot: snapshot, params: params)
            let action = "AXScroll\(direction.capitalized)ByPage"
            if pages.rounded() == pages,
               let pageCount = boundedInteger(pages, as: Int.self),
               record.actions.contains(action) {
                for _ in 0..<max(1, pageCount) {
                    _ = try performAction(record.element, action)
                }
                return actionMetadata(path: "accessibility", actionName: action)
            }
            guard let point = center(record.localFrame, in: snapshot.windowBounds) else {
                throw ProviderError(.elementNotClickable, "element \(record.index) has no scrollable frame")
            }
            try ForegroundInput.run { try Input.scroll(try BackgroundMouse.target(snapshot: snapshot, params: params), at: point, direction: direction, pages: pages) }
            return actionMetadata(path: "synthetic", fallbackReason: "actionUnsupported")
        }
        let point = try coordinatePoint(params: params, xKey: "x", yKey: "y", snapshot: snapshot)
        try ForegroundInput.run { try Input.scroll(try BackgroundMouse.target(snapshot: snapshot, params: params), at: point, direction: direction, pages: pages) }
        return actionMetadata(path: "synthetic")
    }

    /// Press at one point, move to another, release: moving a signature onto
    /// its line, a slider thumb, a file between lists. Either end is an element
    /// center or a window-local point.
    private func drag(params: [String: JSONValue]) throws -> [String: Any] {
        let snapshot = try currentSnapshot(params: params)
        let from: CGPoint
        if let index = try optionalInteger(params, "elementIndex") {
            guard let point = center(try element(snapshot, index).localFrame, in: snapshot.windowBounds) else {
                throw ProviderError(.elementNotClickable, "element \(index) has no frame to drag from")
            }
            from = point
        } else {
            from = try coordinatePoint(params: params, xKey: "x", yKey: "y", snapshot: snapshot)
        }
        let to: CGPoint
        if let index = try optionalInteger(params, "toElementIndex") {
            guard let point = center(try element(snapshot, index).localFrame, in: snapshot.windowBounds) else {
                throw ProviderError(.elementNotClickable, "element \(index) has no frame to drag to")
            }
            to = point
        } else {
            to = try coordinatePoint(params: params, xKey: "toX", yKey: "toY", snapshot: snapshot)
        }
        return try ForegroundInput.run {
            if pointAt(from, snapshot: snapshot, params: params) != nil {
                AgentCursor.follow(to: to, over: Input.dragSeconds)
            }
            if isTargetWindowFocused(snapshot) {
                try Input.drag(from: from, to: to, targetWindow: snapshot)
                return actionMetadata(path: "synthetic", actionName: "drag", verification: syntheticVerification(.hid))
            }
            // Chromium reads whether the button is held from the machine's
            // real button state, never from the posted event, so a page in a
            // background window sees the moves with nothing pressed.
            if isWebContent(at: from, snapshot: snapshot) {
                throw ProviderError(
                    .unsupportedCapability,
                    "a drag in a web page needs its window in front: the page reads whether the button is held from the real mouse. For a page in the human's Chrome, drag with cast browser; otherwise ask the human before --restore-window, which takes their screen"
                )
            }
            let target = try BackgroundMouse.target(snapshot: snapshot, params: params)
            let report = try BackgroundMouse.drag(target, from: from, to: to, steps: Input.dragSteps, stepMicroseconds: Input.dragStepMicroseconds)
            return actionMetadata(path: "synthetic", actionName: "drag", verification: syntheticVerification(.process(pid: snapshot.app.pid), background: report))
        }
    }

    /// Accessibility text replacement and select all post no global input, so
    /// only the synthetic fallbacks need the window to be focused.
    private func currentKeyboardSnapshot(params: [String: JSONValue]) throws -> Snapshot {
        try currentSnapshot(params: params.merging(["noScreenshot": .bool(true)]) { _, replacement in replacement })
    }

    private func element(_ snapshot: Snapshot, _ index: Int) throws -> ElementRecord {
        guard let record = snapshot.elements[index] else {
            throw ProviderError(
                .elementNotFound,
                "element \(index) is stale; run get-app-state again and use a fresh element index"
            )
        }
        return record
    }

    private func focusedRecord(_ snapshot: Snapshot) -> ElementRecord? {
        guard let focusedElementId = snapshot.focusedElementId else { return nil }
        return snapshot.elements[focusedElementId]
    }
}

private func requiredString(_ params: [String: JSONValue], _ key: String) throws -> String {
    guard let value = params[key]?.string, !value.isEmpty else {
        throw ProviderError(.invalidArgument, "missing \(key)")
    }
    return value
}

private func requiredStringAllowingEmpty(_ params: [String: JSONValue], _ key: String) throws -> String {
    guard let value = params[key]?.string else {
        throw ProviderError(.invalidArgument, "missing \(key)")
    }
    return value
}

private func requiredNumber(_ params: [String: JSONValue], _ key: String) throws -> Double {
    guard let value = params[key]?.number, value.isFinite else {
        throw ProviderError(.invalidArgument, "missing \(key)")
    }
    return value
}

private func requiredInteger(_ params: [String: JSONValue], _ key: String) throws -> Int {
    guard let value = boundedInteger(try requiredNumber(params, key), as: Int.self) else {
        throw ProviderError(.invalidArgument, "\(key) is out of range")
    }
    return value
}

private func optionalInteger(_ params: [String: JSONValue], _ key: String) throws -> Int? {
    guard let raw = params[key]?.number else { return nil }
    guard let value = boundedInteger(raw, as: Int.self) else {
        throw ProviderError(.invalidArgument, "\(key) is out of range")
    }
    return value
}

private func positiveInteger(_ value: Double?, defaultValue: Int, name: String) throws -> Int {
    switch ActionArgumentValidation.positiveInteger(value, defaultValue: defaultValue, name: name) {
    case let .success(value): return value
    case let .failure(error): throw ProviderError(.invalidArgument, error.message)
    }
}

private func positiveNumber(_ value: Double?, defaultValue: Double, name: String) throws -> Double {
    switch ActionArgumentValidation.positiveNumber(value, defaultValue: defaultValue, name: name) {
    case let .success(value): return value
    case let .failure(error): throw ProviderError(.invalidArgument, error.message)
    }
}

private func scrollDirection(_ value: String) throws -> String {
    switch ActionArgumentValidation.scrollDirection(value) {
    case let .success(value): return value
    case let .failure(error): throw ProviderError(.invalidArgument, error.message)
    }
}

private func mouseButton(_ raw: String?) throws -> MouseButtonSelection {
    switch ActionArgumentValidation.mouseButton(raw) {
    case let .success(button): return button
    case let .failure(error): throw ProviderError(.invalidArgument, error.message)
    }
}

private func parseModifiers(_ raw: String?) throws -> [KeyModifierName] {
    switch KeyChord.parseModifiers(raw) {
    case let .success(modifiers): return modifiers
    case let .failure(error): throw ProviderError(.invalidArgument, error.message)
    }
}

private func parsePid(_ query: String) -> pid_t? {
    guard query.hasPrefix("pid:"), let pid = Int32(query.dropFirst(4)), pid > 0 else { return nil }
    return pid
}

private func matches(_ app: AppDescriptor, query: String) -> Bool {
    app.name.caseInsensitiveCompare(query) == .orderedSame ||
        app.bundleId?.caseInsensitiveCompare(query) == .orderedSame
}

private func pidIsLive(_ pid: pid_t) -> Bool {
    kill(pid, 0) == 0
}

/// Refuses with `screen_locked` while macOS blocks every read and capture
/// (locked screen, another user's console), and wakes a display that is only
/// asleep, since an asleep display captures nothing.
private func requireUsableScreen() throws {
    let session = CGSessionCopyCurrentDictionary() as? [String: Any]
    let state = ScreenSessionGate.state(session: session, displayAsleep: CGDisplayIsAsleep(CGMainDisplayID()) != 0)
    if let refusal = ScreenSessionGate.refusal(state) {
        throw ProviderError(.screenLocked, refusal)
    }
    guard state == .displayAsleep else { return }
    var assertion = IOPMAssertionID(0)
    IOPMAssertionDeclareUserActivity("codecast computer" as CFString, kIOPMUserActiveLocal, &assertion)
    let deadline = Date().addingTimeInterval(2)
    while CGDisplayIsAsleep(CGMainDisplayID()) != 0, Date() < deadline { usleep(50_000) }
    // Waking can start the lock screen when the lock delay has passed.
    let woke = ScreenSessionGate.state(session: CGSessionCopyCurrentDictionary() as? [String: Any], displayAsleep: false)
    if let refusal = ScreenSessionGate.refusal(woke) {
        throw ProviderError(.screenLocked, refusal)
    }
}

/// A freshly launched process gets transient TCC denials before the real answer
/// arrives, so the first probe after a grant reads as denied without a settle.
private func accessibilityTrustedSettled() -> Bool {
    PermissionTrustSettling.settle(probe: { AXIsProcessTrusted() }).settled
}

private func screenCaptureTrustedSettled() -> Bool {
    PermissionTrustSettling.settle(timeoutMs: 2_000, probe: { CGPreflightScreenCaptureAccess() }).settled
}

private func permissionStatusSnapshotSettled() -> PermissionStatusSnapshot {
    PermissionStatusSnapshotProbe.capture(
        accessibilityProbe: accessibilityTrustedSettled,
        screenshotsProbe: screenCaptureTrustedSettled
    )
}

private func openSystemSettings(_ value: String) {
    guard let url = URL(string: value) else { return }
    NSWorkspace.shared.open(url)
}

private func enableManualAccessibilityIfNeeded(_ appElement: AXUIElement, app: AppDescriptor) {
    guard app.needsManualAccessibilityMode else { return }
    _ = AXUIElementSetAttributeValue(appElement, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(appElement, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
}

private func focusedWindow(
    appElement: AXUIElement,
    app: AppDescriptor,
    visibleWindowCount: Int,
    allowRecovery: Bool
) throws -> AXUIElement {
    let systemWide = AXUIElementCreateSystemWide()
    if let window = try lookupUsableWindow(systemWide: systemWide, appElement: appElement, app: app) {
        return window
    }
    if allowRecovery {
        raiseWindow(app)
        if let window = try lookupUsableWindow(systemWide: systemWide, appElement: appElement, app: app) {
            return window
        }
    }
    if visibleWindowCount > 0 {
        var settledWindow: AXUIElement?
        var unanswered: Error?
        let outcome = PermissionTrustSettling.settle {
            do {
                settledWindow = try lookupUsableWindow(systemWide: systemWide, appElement: appElement, app: app)
            } catch {
                unanswered = error
                return true
            }
            return settledWindow != nil
        }
        if let unanswered { throw unanswered }
        if let window = settledWindow, outcome.settled {
            return window
        }
        let verdict = WindowReadDiagnosis.verdict(
            appName: app.name,
            errors: windowReadErrors(appElement),
            waitedMs: outcome.waitedMs
        )
        throw ProviderError(verdict.code, verdict.message)
    }
    throw ProviderError(
        .windowNotFound,
        "app '\(app.name)' has no accessibility window; make sure it has a visible window, then retry with --restore-window."
    )
}

/// The AXError of each window read, so a failed lookup can say what macOS
/// answered instead of guessing.
private func windowReadErrors(_ appElement: AXUIElement) -> [Int32] {
    [kAXFocusedWindowAttribute, kAXWindowsAttribute].map { attribute in
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(appElement, attribute as CFString, &value).rawValue
    }
}

/// Throws when the app stops answering: retrying a read that timed out only
/// spends another timeout.
private func lookupUsableWindow(systemWide: AXUIElement, appElement: AXUIElement, app: AppDescriptor) throws -> AXUIElement? {
    if let window = focusedSystemWindow(systemWide: systemWide, app: app) {
        return window
    }
    func read(_ attribute: String) throws -> CFTypeRef? {
        var value: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(appElement, attribute as CFString, &value)
        if error == .cannotComplete { throw ProviderError(.actionTimeout, AppResponsiveness.notResponding(app: app.name)) }
        return error == .success ? value : nil
    }
    if let value = try read(kAXFocusedWindowAttribute as String), CFGetTypeID(value) == AXUIElementGetTypeID(),
       usableWindow(value as! AXUIElement) {
        return (value as! AXUIElement)
    }
    if let windows = try read(kAXWindowsAttribute as String) as? [AXUIElement] {
        return windows.first(where: usableWindow)
    }
    return nil
}

private func focusedSystemWindow(systemWide: AXUIElement, app: AppDescriptor) -> AXUIElement? {
    guard let focusedApp = copyElement(systemWide, kAXFocusedApplicationAttribute as String),
          pidAttribute(focusedApp) == app.pid
    else {
        return nil
    }
    if let window = copyElement(systemWide, kAXFocusedWindowAttribute as String), usableWindow(window) {
        return window
    }
    if let window = copyElement(focusedApp, kAXFocusedWindowAttribute as String), usableWindow(window) {
        return window
    }
    if let windows = copyArray(focusedApp, kAXWindowsAttribute as String) {
        return windows.first(where: usableWindow)
    }
    return nil
}

/// The app whose window the human sees at a point: the frontmost ordinary
/// window there, or a menu or popover of the target itself. Floating windows of
/// other apps at higher levels (the menu bar, overlays) are looked through.
private func visibleWindowOwner(at point: CGPoint, target: pid_t) -> pid_t? {
    guard let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    let me = getpid()
    for info in infos {
        guard let owner = info[kCGWindowOwnerPID as String] as? pid_t, owner != me,
              let boundsDictionary = info[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: boundsDictionary), bounds.contains(point),
              (info[kCGWindowAlpha as String] as? CGFloat ?? 1) > 0.05
        else {
            continue
        }
        if (info[kCGWindowLayer as String] as? Int ?? 0) == 0 || owner == target { return owner }
    }
    return nil
}

private func isTargetWindowFocused(_ snapshot: Snapshot) -> Bool {
    guard let focusedWindow = focusedSystemWindow(systemWide: AXUIElementCreateSystemWide(), app: snapshot.app) else {
        return false
    }
    if windowNumber(focusedWindow) == snapshot.windowId {
        return true
    }
    guard let frame = absoluteFrame(focusedWindow) else { return false }
    let intersection = frame.intersection(snapshot.windowBounds)
    return !intersection.isNull && intersection.area >= min(frame.area, snapshot.windowBounds.area) * 0.75
}

private enum AXElementProbe {
    case value(AXUIElement)
    case absent
    case unavailable
}

private func copyElementProbe(_ element: AXUIElement, _ attribute: String) -> AXElementProbe {
    var value: CFTypeRef?
    switch AXUIElementCopyAttributeValue(element, attribute as CFString, &value) {
    case .success:
        guard let value else { return .unavailable }
        return .value(value as! AXUIElement)
    case .noValue:
        return .absent
    default:
        return .unavailable
    }
}

private func currentSyntheticClickRecipient(
    snapshot: Snapshot,
    point: CGPoint
) -> SyntheticMouseClickDelivery.RecipientObservation {
    let target = SyntheticMouseClickDelivery.Recipient(ownerPID: snapshot.app.pid, windowID: snapshot.windowId)
    var cachedTargetCandidates: [WindowCandidate]?
    func targetCandidates() -> [WindowCandidate] {
        if let cachedTargetCandidates { return cachedTargetCandidates }
        let candidates = WindowCapture.candidates(pid: snapshot.app.pid)
        cachedTargetCandidates = candidates
        return candidates
    }
    switch focusedSyntheticClickRecipient(targetPID: snapshot.app.pid, targetCandidates: targetCandidates) {
    case let .focused(focused):
        guard focused == target else { return .focused(focused) }
        switch hitTestSyntheticClickRecipient(at: point, targetPID: snapshot.app.pid, targetCandidates: targetCandidates) {
        case let .focused(recipient):
            return .focused(recipient)
        case .dismissed, .unavailable:
            return .unavailable
        }
    case .dismissed:
        return .dismissed
    case .unavailable:
        return .unavailable
    }
}

private func focusedSyntheticClickRecipient(
    targetPID: pid_t,
    targetCandidates: () -> [WindowCandidate]
) -> SyntheticMouseClickDelivery.RecipientObservation {
    let systemWide = AXUIElementCreateSystemWide()
    let focusedApp: AXUIElement
    switch copyElementProbe(systemWide, kAXFocusedApplicationAttribute as String) {
    case let .value(value): focusedApp = value
    case .absent: return .dismissed
    case .unavailable: return .unavailable
    }
    guard let ownerPID = pidAttribute(focusedApp) else { return .unavailable }

    let focusedWindow: AXUIElement
    switch copyElementProbe(focusedApp, kAXFocusedWindowAttribute as String) {
    case let .value(value):
        focusedWindow = value
    case .absent:
        guard ownerPID == targetPID else { return .unavailable }
        return .dismissed
    case .unavailable:
        return .unavailable
    }

    if let windowId = windowNumber(focusedWindow) {
        return .focused(SyntheticMouseClickDelivery.Recipient(ownerPID: ownerPID, windowID: windowId))
    }
    guard ownerPID == targetPID,
          let frame = absoluteFrame(focusedWindow),
          let candidate = SyntheticMouseClickDelivery.uniqueWindowCandidate(
              from: targetCandidates(),
              matching: { windowFramesMatch($0.bounds, frame) }
          )
    else {
        return .unavailable
    }
    return .focused(SyntheticMouseClickDelivery.Recipient(ownerPID: ownerPID, windowID: candidate.windowId))
}

private func hitTestSyntheticClickRecipient(
    at point: CGPoint,
    targetPID: pid_t,
    targetCandidates: () -> [WindowCandidate]
) -> SyntheticMouseClickDelivery.RecipientObservation {
    let systemWide = AXUIElementCreateSystemWide()
    var hitElement: AXUIElement?
    switch AXUIElementCopyElementAtPosition(systemWide, Float(point.x), Float(point.y), &hitElement) {
    case .success: break
    case .noValue: return .dismissed
    default: return .unavailable
    }
    guard let hitElement, let ownerPID = pidAttribute(hitElement), let window = containingWindow(hitElement) else {
        return .unavailable
    }
    if let windowId = windowNumber(window) {
        return .focused(SyntheticMouseClickDelivery.Recipient(ownerPID: ownerPID, windowID: windowId))
    }
    guard ownerPID == targetPID,
          let frame = absoluteFrame(window),
          let candidate = SyntheticMouseClickDelivery.uniqueWindowCandidate(
              from: targetCandidates(),
              matching: { windowFramesMatch($0.bounds, frame) }
          )
    else {
        return .unavailable
    }
    return .focused(SyntheticMouseClickDelivery.Recipient(ownerPID: ownerPID, windowID: candidate.windowId))
}

private func containingWindow(_ element: AXUIElement) -> AXUIElement? {
    var current = element
    for _ in 0..<SnapshotLimits.maxDepth {
        if stringAttribute(current, kAXRoleAttribute as String) == kAXWindowRole as String {
            return current
        }
        if let window = copyElement(current, kAXWindowAttribute as String) {
            return window
        }
        guard let parent = copyElement(current, kAXParentAttribute as String) else { return nil }
        current = parent
    }
    return nil
}

/// Keys take the HID stream when the target already has the front, the app's
/// own event queue otherwise. Keys land in the app's key window, so a
/// background target becomes the app's main window first; that reorders the
/// app's own windows and never activates it, so the human's front app keeps
/// the keyboard.
private func inputRoute(_ snapshot: Snapshot) -> InputRoute {
    if isTargetWindowFocused(snapshot) { return .hid }
    makeMainWithinApp(snapshot)
    return .process(pid: snapshot.app.pid)
}

private func makeMainWithinApp(_ snapshot: Snapshot) {
    let appElement = AXUIElementCreateApplication(snapshot.app.pid)
    if let current = copyElement(appElement, kAXFocusedWindowAttribute as String), windowNumber(current) == snapshot.windowId {
        return
    }
    guard let window = (copyArray(appElement, kAXWindowsAttribute as String) ?? []).first(where: {
        windowNumber($0) == snapshot.windowId || absoluteFrame($0).map { windowFramesMatch($0, snapshot.windowBounds) } == true
    }) else { return }
    _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
    usleep(60_000)
}

private func syntheticVerification(_ route: InputRoute, background: [String: Any]? = nil) -> [String: Any] {
    var verification = unverifiedAction(reason: route.isBackground ? "background_input" : "synthetic_input")
    if let background { verification["background"] = background }
    return verification
}

private func matchingWindow(
    appElement: AXUIElement,
    capture: WindowCapture,
    focused: AXUIElement,
    explicitTarget: Bool
) -> AXUIElement? {
    guard let windows = copyArray(appElement, kAXWindowsAttribute as String) else { return nil }
    if let byNumber = windows.first(where: { windowNumber($0) == capture.windowId }) {
        return byNumber
    }
    // Without an id, an exact frame beats a title beats the largest overlap:
    // cascaded windows of one size overlap each other by most of their area.
    let usable = windows.filter(usableWindow)
    if let exact = usable.first(where: { absoluteFrame($0).map { windowFramesMatch($0, capture.bounds) } == true }) {
        return exact
    }
    if let title = capture.title, !title.isEmpty,
       let byTitle = usable.first(where: { stringAttribute($0, kAXTitleAttribute as String) == title }) {
        return byTitle
    }
    let overlaps = usable.compactMap { window -> (AXUIElement, CGFloat)? in
        guard let frame = absoluteFrame(window) else { return nil }
        let intersection = frame.intersection(capture.bounds)
        guard !intersection.isNull, intersection.area >= min(frame.area, capture.bounds.area) * 0.75 else { return nil }
        return (window, intersection.area)
    }
    if let byBounds = overlaps.max(by: { $0.1 < $1.1 })?.0 {
        return byBounds
    }
    if explicitTarget { return nil }
    guard let titleHint = capture.title, !titleHint.isEmpty else { return focused }
    return windows.first {
        usableWindow($0) && stringAttribute($0, kAXTitleAttribute as String) == titleHint
    } ?? focused
}

/// The one raise in the feature, and only ever from `--restore-window`.
private func raiseWindow(_ app: AppDescriptor, windowId: CGWindowID? = nil, windowBounds: CGRect? = nil) {
    ForegroundInput.run { raiseWindowNow(app, windowId: windowId, windowBounds: windowBounds) }
}

private func raiseWindowNow(_ app: AppDescriptor, windowId: CGWindowID?, windowBounds: CGRect?) {
    _ = app.app.unhide()
    _ = app.app.activate(options: [.activateAllWindows])
    let appElement = AXUIElementCreateApplication(app.pid)
    let focusedWindow = copyElement(appElement, kAXFocusedWindowAttribute as String)
    var cachedWindows: [AXUIElement]?
    func windows() -> [AXUIElement] {
        if let cachedWindows { return cachedWindows }
        let value = copyArray(appElement, kAXWindowsAttribute as String) ?? []
        cachedWindows = value
        return value
    }
    let targetWindow: AXUIElement?
    if let focusedWindow,
       windowId == nil && windowBounds == nil ||
       windowMatchesCapture(focusedWindow, windowId: windowId, windowBounds: windowBounds) {
        targetWindow = focusedWindow
    } else {
        let exactWindow = windowId.flatMap { targetId in windows().first { windowNumber($0) == targetId } }
        targetWindow = exactWindow ?? windowBounds.flatMap { targetBounds in
            windows().first { window in
                absoluteFrame(window).map { windowFramesMatch($0, targetBounds) } == true
            }
        }
    }
    if let window = targetWindow ?? focusedWindow ?? windows().first {
        _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(window, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    }
    Thread.sleep(forTimeInterval: 0.4)
}

private func windowMatchesCapture(_ window: AXUIElement, windowId: CGWindowID?, windowBounds: CGRect?) -> Bool {
    if let windowId, windowNumber(window) == windowId { return true }
    guard let windowBounds, let frame = absoluteFrame(window) else { return false }
    return windowFramesMatch(frame, windowBounds)
}

private func windowFramesMatch(_ lhs: CGRect, _ rhs: CGRect) -> Bool {
    let tolerance: CGFloat = 2
    return abs(lhs.minX - rhs.minX) <= tolerance &&
        abs(lhs.minY - rhs.minY) <= tolerance &&
        abs(lhs.width - rhs.width) <= tolerance &&
        abs(lhs.height - rhs.height) <= tolerance
}

private func hasRequestedWindowSelector(_ params: [String: JSONValue]) -> Bool {
    params["windowId"] != nil || params["windowIndex"] != nil
}

private func requestedWindowId(_ params: [String: JSONValue]) throws -> CGWindowID? {
    guard let raw = params["windowId"] else { return nil }
    guard let value = raw.number, value >= 0, let id = boundedInteger(value, as: UInt32.self) else {
        throw ProviderError(.invalidArgument, "windowId is out of range")
    }
    return CGWindowID(id)
}

private func requestedWindowIndex(_ params: [String: JSONValue]) throws -> Int? {
    guard let raw = params["windowIndex"] else { return nil }
    guard let value = raw.number, value >= 0, let index = boundedInteger(value, as: Int.self) else {
        throw ProviderError(.invalidArgument, "windowIndex is out of range")
    }
    return index
}

private func usableWindow(_ element: AXUIElement) -> Bool {
    stringAttribute(element, kAXRoleAttribute as String) == kAXWindowRole as String &&
        boolAttribute(element, kAXMinimizedAttribute as String) != true
}

private func focusedElement(appElement: AXUIElement) -> AXUIElement? {
    copyElement(appElement, kAXFocusedUIElementAttribute as String)
}

private func copyElement(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success, let value else {
        return nil
    }
    return (value as! AXUIElement)
}

private func copyArray(_ element: AXUIElement, _ attribute: String) -> [AXUIElement]? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success, let value else {
        return nil
    }
    return value as? [AXUIElement]
}

private func pidAttribute(_ element: AXUIElement) -> pid_t? {
    var pid: pid_t = 0
    guard AXUIElementGetPid(element, &pid) == .success else { return nil }
    return pid
}

private func stringAttribute(_ element: AXUIElement, _ attribute: String) -> String? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success, let value else {
        return nil
    }
    if CFGetTypeID(value) == CFStringGetTypeID(), let string = value as? String {
        let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
    if CFGetTypeID(value) == CFURLGetTypeID(), let url = value as? URL {
        return url.absoluteString
    }
    return nil
}

private func rawStringAttribute(_ element: AXUIElement, _ attribute: String) -> String? {
    guard let value = rawAttributeValue(element, attribute), CFGetTypeID(value) == CFStringGetTypeID() else {
        return nil
    }
    return value as? String
}

private func rawAttributeValue(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
    return value
}

private func boolAttribute(_ element: AXUIElement, _ attribute: String) -> Bool? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
    return value as? Bool
}

private func numberAttribute(_ element: AXUIElement, _ attribute: String) -> NSNumber? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
    return value as? NSNumber
}

/// The window server id behind an accessibility window. Most apps (Preview
/// among them) publish no `AXWindowNumber`, and matching by frame instead
/// picked the wrong one of two cascaded documents, so the private call every
/// macOS automation tool relies on comes first.
@_silgen_name("_AXUIElementGetWindow")
private func _AXUIElementGetWindow(_ element: AXUIElement, _ windowId: UnsafeMutablePointer<CGWindowID>) -> AXError

private func windowNumber(_ element: AXUIElement) -> CGWindowID? {
    var id: CGWindowID = 0
    if _AXUIElementGetWindow(element, &id) == .success, id != 0 { return id }
    guard let number = numberAttribute(element, "AXWindowNumber") else { return nil }
    return CGWindowID(number.uint32Value)
}

private func absoluteFrame(_ element: AXUIElement) -> CGRect? {
    var positionValue: CFTypeRef?
    var sizeValue: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &positionValue) == .success,
          AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeValue) == .success,
          let positionValue,
          let sizeValue
    else {
        return nil
    }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(positionValue as! AXValue, .cgPoint, &point),
          AXValueGetValue(sizeValue as! AXValue, .cgSize, &size)
    else {
        return nil
    }
    return CGRect(origin: point, size: size)
}

private extension CGRect {
    var area: CGFloat { max(width, 0) * max(height, 0) }
}

private func actions(_ element: AXUIElement) -> [String] {
    var value: CFArray?
    guard AXUIElementCopyActionNames(element, &value) == .success, let value else { return [] }
    return value as? [String] ?? []
}

/// False when the element does not offer the action or refused it. Throws
/// when the app did not answer: before the action, nothing happened; during
/// it, the action may have landed, so no other route may be tried after it.
private func performAction(_ element: AXUIElement, _ action: String) throws -> Bool {
    var names: CFArray?
    let listed = AXUIElementCopyActionNames(element, &names)
    if listed == .cannotComplete {
        throw ProviderError(.actionTimeout, AppResponsiveness.notResponding(app: appName(of: element)))
    }
    guard listed == .success, (names as? [String] ?? []).contains(where: { $0.caseInsensitiveCompare(action) == .orderedSame }) else {
        return false
    }
    AXUIElementSetMessagingTimeout(element, AppResponsiveness.actionSeconds)
    let result = AXUIElementPerformAction(element, action as CFString)
    if result == .cannotComplete {
        throw ProviderError(.actionTimeout, AppResponsiveness.outcomeUnknown(SnapshotRenderHeuristics.prettyAction(action)), outcomeUnknown: true)
    }
    return result == .success
}

private func appName(of element: AXUIElement) -> String {
    var pid: pid_t = 0
    guard AXUIElementGetPid(element, &pid) == .success else { return "the app" }
    return NSRunningApplication(processIdentifier: pid)?.localizedName ?? "pid \(pid)"
}

private func isSettable(_ element: AXUIElement, _ attribute: String) -> Bool {
    var settable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success && settable.boolValue
}

private func center(_ localFrame: CGRect?, in windowBounds: CGRect) -> CGPoint? {
    guard let localFrame else { return nil }
    return CGPoint(x: windowBounds.minX + localFrame.midX, y: windowBounds.minY + localFrame.midY)
}

private func screenIndex(for bounds: CGRect) -> Int? {
    NSScreen.screens.firstIndex { $0.frame.intersects(bounds) }
}

/// Action coordinates are window local. The screenshot scale converts a pixel
/// the agent read off the picture back into one of these points.
private func coordinatePoint(
    params: [String: JSONValue],
    xKey: String,
    yKey: String,
    snapshot: Snapshot
) throws -> CGPoint {
    let x = try requiredNumber(params, xKey)
    let y = try requiredNumber(params, yKey)
    return CGPoint(x: snapshot.windowBounds.minX + x, y: snapshot.windowBounds.minY + y)
}

extension MouseButtonSelection {
    /// macOS has no dedicated middle button event family; it rides `otherMouse*`
    /// with the button number carried by the event constructor.
    var cgButton: CGMouseButton {
        switch self {
        case .left: return .left
        case .right: return .right
        case .middle: return .center
        }
    }

    var downEvent: CGEventType {
        switch self {
        case .left: return .leftMouseDown
        case .right: return .rightMouseDown
        case .middle: return .otherMouseDown
        }
    }

    var upEvent: CGEventType {
        switch self {
        case .left: return .leftMouseUp
        case .right: return .rightMouseUp
        case .middle: return .otherMouseUp
        }
    }
}

extension KeyModifierName {
    var flag: CGEventFlags {
        switch self {
        case .command: return .maskCommand
        case .control: return .maskControl
        case .option: return .maskAlternate
        case .shift: return .maskShift
        }
    }

    var keyCode: CGKeyCode { CGKeyCode(KeyChord.modifierKeyCode(self)) }
}

/// The sheet or modal dialog among a window's children, if one is up. The
/// walk passes its own cached reads, so the check costs it nothing.
private func blockingSurface(
    among children: [AXUIElement],
    string: (AXUIElement, String) -> String? = stringAttribute,
    bool: (AXUIElement, String) -> Bool? = boolAttribute
) -> (element: AXUIElement, role: String)? {
    for child in children {
        let role = string(child, kAXRoleAttribute as String) ?? ""
        if BlockingSurface.blocks(role: role, modal: bool(child, "AXModal") == true) {
            return (child, role)
        }
    }
    return nil
}

/// Words read off the pixels, folded into the tree: dropped where an element
/// already says them, given to an unnamed control they sit on, and otherwise
/// listed after the tree as elements of their own.
private func mergeVisibleText(
    _ items: [VisibleTextItem],
    into lines: inout [String],
    records: inout [Int: ElementRecord],
    window: AXUIElement,
    nextIndex: Int
) {
    var lineOf: [Int: Int] = [:]
    for (position, line) in lines.enumerated() {
        let body = line.drop { $0 == "\t" }
        if let index = Int(body.prefix { $0.isNumber }) { lineOf[index] = position }
    }
    let anchors = records.values.compactMap { record -> VisibleText.Anchor? in
        guard let frame = record.localFrame, let position = lineOf[record.index] else { return nil }
        return VisibleText.Anchor(index: record.index, frame: frame, line: lines[position], unnamedPressable: record.unnamedPressable)
    }
    var seen: [Int: [String]] = [:]
    var standalone: [VisibleTextItem] = []
    for item in VisibleText.readingOrder(items).prefix(VisibleText.maxItems) {
        switch VisibleText.place(item, anchors: anchors) {
        case .duplicate: continue
        case let .names(index): seen[index, default: []].append(item.text)
        case .standalone: standalone.append(item)
        }
    }
    for (index, texts) in seen {
        if let position = lineOf[index] { lines[position] += VisibleText.seenSuffix(texts) }
    }
    guard !standalone.isEmpty else { return }
    lines.append("\t" + VisibleText.sectionNote)
    for (offset, item) in standalone.enumerated() {
        let index = nextIndex + offset
        lines.append("\t" + VisibleText.line(index: index, text: item.text))
        records[index] = ElementRecord(
            index: index,
            element: window,
            localFrame: item.frame,
            actions: [],
            signature: VisibleText.signature(item.text),
            visibleText: item.text
        )
    }
}

/// Apple Vision, on this machine: the pixels never leave it.
private enum TextRecognizer {
    static func read(_ image: CGImage, size: CGSize) -> [VisibleTextItem] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        guard (try? VNImageRequestHandler(cgImage: image, options: [:]).perform([request])) != nil else { return [] }
        return (request.results ?? []).compactMap { observation in
            guard let candidate = observation.topCandidates(1).first, candidate.confidence >= 0.3 else { return nil }
            let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            let box = observation.boundingBox
            return VisibleTextItem(
                text: text,
                frame: CGRect(
                    x: box.minX * size.width,
                    y: (1 - box.maxY) * size.height,
                    width: box.width * size.width,
                    height: box.height * size.height
                )
            )
        }
    }
}

/// Counts each app's accessibility notifications, on a thread of its own.
///
/// Every change an app makes to its tree posts one, so the count is how the
/// helper knows the app has reacted to an action, and that a tree it walked is
/// still the window's tree. An app that cannot be observed answers nil, and
/// both fall back to waiting and walking again.
private final class AppEventMonitor: @unchecked Sendable {
    static let shared = AppEventMonitor()

    private static let notifications = [
        kAXValueChangedNotification, kAXUIElementDestroyedNotification, kAXCreatedNotification,
        kAXFocusedUIElementChangedNotification, kAXFocusedWindowChangedNotification, kAXWindowCreatedNotification,
        kAXWindowMovedNotification, kAXWindowResizedNotification, kAXWindowMiniaturizedNotification,
        kAXTitleChangedNotification, kAXSelectedChildrenChangedNotification, kAXSelectedRowsChangedNotification,
        kAXSelectedTextChangedNotification, kAXRowCountChangedNotification, kAXLayoutChangedNotification,
        kAXMovedNotification, kAXResizedNotification, kAXSheetCreatedNotification, kAXMenuOpenedNotification,
        kAXMenuClosedNotification, kAXElementBusyChangedNotification,
    ]

    private let lock = NSLock()
    private var counts: [pid_t: Int] = [:]
    private var lastEventAt: [pid_t: TimeInterval] = [:]
    private var observers: [pid_t: AXObserver] = [:]
    private var unobservable: Set<pid_t> = []
    private var registering: Set<pid_t> = []
    private var runLoop: CFRunLoop?

    private init() {
        let ready = DispatchSemaphore(value: 0)
        let thread = Thread { [unowned self] in
            runLoop = CFRunLoopGetCurrent()
            RunLoop.current.add(NSMachPort(), forMode: .default)
            ready.signal()
            while true { RunLoop.current.run() }
        }
        thread.name = "codecast-ax-events"
        thread.qualityOfService = .userInteractive
        thread.start()
        ready.wait()
    }

    /// Registering an observer is a round trip per notification to the app,
    /// so it runs outside the lock: an app that does not answer delays only
    /// the caller asking about it, never a count for another app.
    func count(pid: pid_t) -> Int? {
        lock.lock()
        guard pidIsLive(pid) else {
            observers.removeValue(forKey: pid)
            lock.unlock()
            return nil
        }
        if observers[pid] != nil {
            defer { lock.unlock() }
            return counts[pid, default: 0]
        }
        guard !unobservable.contains(pid), !registering.contains(pid) else {
            lock.unlock()
            return nil
        }
        registering.insert(pid)
        lock.unlock()
        let registered = observe(pid)
        lock.lock()
        defer { lock.unlock() }
        registering.remove(pid)
        switch registered {
        case let .observed(observer):
            observers[pid] = observer
            return counts[pid, default: 0]
        case .unobservable:
            unobservable.insert(pid)
            return nil
        case .unanswered:
            return nil
        }
    }

    /// When the latest notification from the app arrived, on the uptime clock.
    func lastEvent(pid: pid_t) -> TimeInterval? {
        lock.lock()
        defer { lock.unlock() }
        return lastEventAt[pid]
    }

    fileprivate func bump(_ pid: pid_t) {
        lock.lock()
        counts[pid, default: 0] += 1
        lastEventAt[pid] = ProcessInfo.processInfo.systemUptime
        lock.unlock()
    }

    private enum Registration {
        case observed(AXObserver)
        case unobservable
        /// The app did not answer; asked again next time, since it may recover.
        case unanswered
    }

    private func observe(_ pid: pid_t) -> Registration {
        var created: AXObserver?
        let callback: AXObserverCallback = { _, _, _, refcon in
            guard let refcon else { return }
            AppEventMonitor.shared.bump(pid_t(Int(bitPattern: refcon)))
        }
        guard let runLoop, AXObserverCreate(pid, callback, &created) == .success, let observer = created else {
            return .unobservable
        }
        let app = AXUIElementCreateApplication(pid)
        let refcon = UnsafeMutableRawPointer(bitPattern: Int(pid))
        var added = 0
        for notification in Self.notifications {
            switch AXObserverAddNotification(observer, app, notification as CFString, refcon) {
            case .success: added += 1
            case .cannotComplete: return .unanswered
            default: continue
            }
        }
        guard added > 0 else { return .unobservable }
        CFRunLoopAddSource(runLoop, AXObserverGetRunLoopSource(observer), .defaultMode)
        CFRunLoopWakeUp(runLoop)
        return .observed(observer)
    }
}

private func renderTreeText(app: AppDescriptor, title: String, lines: [String], focused: String?) -> String {
    var output = [
        "App=\(app.bundleId ?? app.name.replacingOccurrences(of: " ", with: "_")) (pid \(app.pid))",
        "Window: \"\(SnapshotRenderHeuristics.sanitize(title))\", App: \(SnapshotRenderHeuristics.sanitize(app.name)).",
        "",
    ]
    output.append(contentsOf: lines)
    output.append("")
    output.append(focused.map { "The focused UI element is \($0)." } ?? "No UI element is currently focused.")
    return output.joined(separator: "\n")
}

/// A failed capture is not a failed command: the tree is still the answer, and
/// the status says why the pixels are missing.
private func renderScreenshotStatus(_ status: ScreenshotStatus, snapshot: Snapshot) -> [String: Any] {
    let metadata: [String: Any] = ["engine": "cgWindowList", "windowId": Int(snapshot.windowId)]
    switch status {
    case .captured:
        return ["state": "captured", "metadata": metadata]
    case .skipped:
        return ["state": "skipped", "reason": "no_screenshot_flag"]
    case let .failed(message):
        return [
            "state": "failed",
            "code": ComputerErrorCode.screenshotFailed.rawValue,
            "message": message,
            "metadata": metadata,
        ]
    }
}

private func actionMetadata(
    path: String,
    actionName: String? = nil,
    fallbackReason: String? = nil,
    verification: [String: Any]? = nil
) -> [String: Any] {
    var metadata: [String: Any] = [
        "path": path,
        "actionName": jsonNullable(actionName),
        "fallbackReason": jsonNullable(fallbackReason),
    ]
    if let verification {
        metadata["verification"] = verification
    }
    return metadata
}

private func verifiedAction(property: String, expected: String? = nil, actualPreview: String? = nil) -> [String: Any] {
    [
        "state": "verified",
        "property": property,
        "expected": jsonNullable(expected),
        "actualPreview": jsonNullable(actualPreview),
    ]
}

/// A read-back from web content proves only that the accessibility mirror
/// took the write, so it cannot confirm the page applied it.
private func readBack(_ verification: [String: Any], on record: ElementRecord) -> [String: Any] {
    guard record.inWebContent, verification["state"] as? String == "verified" else { return verification }
    var echoed = verification
    echoed["state"] = "unverified"
    echoed["reason"] = "web_content_echo"
    echoed.removeValue(forKey: "property")
    return echoed
}

private func unverifiedAction(reason: String, expected: String? = nil, actualPreview: String? = nil) -> [String: Any] {
    [
        "state": "unverified",
        "reason": reason,
        "expected": jsonNullable(expected),
        "actualPreview": jsonNullable(actualPreview),
    ]
}

private func jsonNullable<T>(_ value: T?) -> Any {
    value ?? NSNull()
}

private final class TreeRenderer {
    let windowBounds: CGRect
    let focused: AXUIElement?
    let compactBrowserTabs: Bool
    var lines: [String] = []
    var records: [Int: ElementRecord] = [:]
    var focusedSummary: String?
    var focusedElementId: Int?
    var truncated = false
    var maxDepthReached = false
    /// Something an agent can act on by name; without one the pixels are read.
    var hasApplicationControl = false
    var blockedBy: String?
    let reader: AXSnapshotReader
    let pruneOffscreen: Bool
    private(set) var nextIndex = 0

    init(
        windowBounds: CGRect,
        focused: AXUIElement?,
        compactBrowserTabs: Bool,
        reader: AXSnapshotReader = AXSnapshotReader(),
        pruneOffscreen: Bool = false
    ) {
        self.windowBounds = windowBounds
        self.focused = focused
        self.compactBrowserTabs = compactBrowserTabs
        self.reader = reader
        self.pruneOffscreen = pruneOffscreen
    }

    func render(_ element: AXUIElement, depth: Int = 0, ancestors: [AXUIElement] = [], region: CGRect? = nil) {
        guard !reader.stalled else {
            truncated = true
            return
        }
        guard nextIndex < SnapshotLimits.maxNodes else {
            truncated = true
            return
        }
        guard depth < SnapshotLimits.maxDepth else {
            truncated = true
            maxDepthReached = true
            return
        }
        guard !ancestors.contains(where: { CFEqual($0, element) }) else { return }

        let role = reader.stringAttribute(element, kAXRoleAttribute as String) ?? "AXUnknown"
        let localFrame = reader.frame(element, windowBounds: windowBounds)
        let region = depth == 0 && pruneOffscreen ? CGRect(origin: .zero, size: windowBounds.size) : region
        if depth > 0, VisibleRegion.isOutside(localFrame, region: region) { return }
        var children = reader.primaryChildren(element, role: role, windowBounds: windowBounds)
        var blockingNote: String?
        if depth == 0, let surface = blockingSurface(among: children, string: reader.stringAttribute, bool: reader.boolAttribute) {
            children = [surface.element]
            blockedBy = BlockingSurface.noun(role: surface.role)
            blockingNote = BlockingSurface.note(
                noun: BlockingSurface.noun(role: surface.role),
                windowTitle: reader.stringAttribute(element, kAXTitleAttribute as String) ?? ""
            )
        }
        let childRegion = VisibleRegion.narrowed(region, role: role, frame: localFrame)
        let value = reader.valueString(element, role: role)
        let placeholder = reader.placeholderString(element)
        let rawActions = reader.actions(element)
        let rowSummary = reader.rowTextSummary(element, role: role)
        let roleDescription = reader.stringAttribute(element, kAXRoleDescriptionAttribute as String)
        let title = reader.stringAttribute(element, kAXTitleAttribute as String)
        let label = reader.stringAttribute(element, kAXDescriptionAttribute as String)
        let url = reader.stringAttribute(element, kAXURLAttribute as String)
        let linkText = role == "AXLink"
            ? reader.descendantTextSnippets(element, limit: 2, maxDepth: 3).first
            : nil
        let baseNode = SnapshotRenderNode(
            role: role,
            roleDescription: roleDescription,
            title: title,
            label: label,
            linkText: linkText,
            value: value,
            placeholder: placeholder,
            url: url,
            rawActions: rawActions,
            childCount: children.count,
            rowSummary: rowSummary
        )
        let name = SnapshotRenderHeuristics.displayName(baseNode)
        let meaningful = SnapshotRenderHeuristics.meaningfulActions(rawActions, role: role)
        let traits = reader.traitsFor(element, role: role)
        let webAreaDepth = reader.webAreaDepth(role: role, ancestors: ancestors)
        let summary = reader.genericTextSummary(element, role: role, name: name, actions: meaningful, traits: traits)
        let node = SnapshotRenderNode(
            role: role,
            roleDescription: roleDescription,
            title: title,
            label: label,
            linkText: linkText,
            value: value,
            placeholder: placeholder,
            url: url,
            traits: traits,
            rawActions: rawActions,
            childCount: children.count,
            summary: summary,
            rowSummary: rowSummary,
            webAreaDepth: webAreaDepth
        )
        if SnapshotRenderHeuristics.shouldElide(node) {
            for child in children {
                render(child, depth: depth, ancestors: ancestors + [element], region: childRegion)
            }
            return
        }

        let index = nextIndex
        nextIndex += 1
        let line = SnapshotRenderHeuristics.line(index: index, node: node)
        lines.append(String(repeating: "\t", count: depth) + line)
        if let blockingNote {
            lines.append(String(repeating: "\t", count: depth + 1) + blockingNote)
        }
        let subrole = role == kAXButtonRole as String ? reader.stringAttribute(element, kAXSubroleAttribute as String) : nil
        let presses = rawActions.contains(kAXPressAction as String)
        if !hasApplicationControl, VisibleText.isApplicationControl(
            role: role,
            subrole: subrole,
            named: name != nil,
            enabled: !traits.contains("disabled"),
            hasAction: presses || !meaningful.isEmpty
        ) {
            hasApplicationControl = true
        }
        records[index] = ElementRecord(
            index: index,
            element: element,
            localFrame: localFrame,
            actions: rawActions,
            signature: ElementSignature.of(node),
            unnamedPressable: presses && name == nil && !VisibleText.isWindowControl(subrole),
            inWebContent: webAreaDepth != nil
        )
        if let focused, CFEqual(focused, element) {
            focusedElementId = index
            focusedSummary = line
        }
        if summary != nil || SnapshotRenderHeuristics.shouldSuppressChildren(node) {
            return
        }
        if compactBrowserTabs, let compaction = tabStripCompaction(parent: node, children: children) {
            for (childIndex, child) in children.enumerated() where compaction.retainedIndexes.contains(childIndex) {
                render(child, depth: depth + 1, ancestors: ancestors + [element], region: childRegion)
            }
            lines.append(
                RenderedBrowserTabCompaction.omittedLine(
                    indent: String(repeating: "\t", count: depth + 1),
                    count: compaction.omittedCount
                )
            )
            return
        }
        let childLineStart = lines.count
        for child in children {
            render(child, depth: depth + 1, ancestors: ancestors + [element], region: childRegion)
        }
        if compactBrowserTabs {
            compactRenderedBrowserTabs(parent: node, startLine: childLineStart, depth: depth + 1)
        }
    }

    private func tabStripCompaction(parent: SnapshotRenderNode, children: [AXUIElement]) -> SnapshotTabStripCompaction? {
        let childNodes = children.map { child in
            let role = reader.stringAttribute(child, kAXRoleAttribute as String) ?? "AXUnknown"
            return SnapshotRenderNode(
                role: role,
                roleDescription: reader.stringAttribute(child, kAXRoleDescriptionAttribute as String),
                title: reader.stringAttribute(child, kAXTitleAttribute as String),
                label: reader.stringAttribute(child, kAXDescriptionAttribute as String),
                value: reader.valueString(child, role: role),
                traits: reader.traitsFor(child, role: role)
            )
        }
        return SnapshotRenderHeuristics.tabStripCompaction(parent: parent, children: childNodes)
    }

    /// A strip that only becomes recognizable after its children are lines. The
    /// records for the removed tabs go with them, so no index outlives its line.
    private func compactRenderedBrowserTabs(parent: SnapshotRenderNode, startLine: Int, depth: Int) {
        guard SnapshotRenderHeuristics.roleText(parent) == "scroll area" else { return }
        let indent = String(repeating: "\t", count: depth)
        guard let plan = RenderedBrowserTabCompaction.plan(lines: lines, from: startLine, indent: indent) else {
            return
        }
        for lineIndex in plan.removedLineIndexes.reversed() {
            if let recordIndex = RenderedBrowserTabCompaction.renderedElementIndex(lines[lineIndex], indent: indent) {
                records.removeValue(forKey: recordIndex)
                if focusedElementId == recordIndex {
                    focusedElementId = nil
                    focusedSummary = nil
                }
            }
            lines.remove(at: lineIndex)
        }
        lines.insert(
            RenderedBrowserTabCompaction.omittedLine(indent: indent, count: plan.omittedCount),
            at: plan.insertionIndex
        )
    }
}

/// Accessibility requests a walk made, for measuring the walk itself: wall
/// time on a real app is mostly that app's main thread, not the helper.
enum AXRoundTrips {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var total = 0
    static func add() { lock.lock(); total += 1; lock.unlock() }
    static var count: Int { lock.lock(); defer { lock.unlock() }; return total }
}

private final class AXSnapshotReader {
    private enum CachedAttribute {
        case missing
        case found(CFTypeRef)
    }

    private final class ElementCache {
        let element: AXUIElement
        var loadedAttributeNames = false
        var advertisedAttributes: Set<String>?
        var attributes: [String: CachedAttribute] = [:]
        var prefetched = false
        var actions: [String]?
        var settable: [String: Bool] = [:]

        init(element: AXUIElement) {
            self.element = element
        }
    }

    private var elementsByHash: [CFHashCode: [ElementCache]] = [:]
    /// Set by the first request the app did not answer in time. Every read
    /// after it answers nothing at once, so a hung app costs the walk one
    /// timeout rather than one per element.
    private(set) var stalled = false

    private func answered(_ error: AXError) -> Bool {
        if error == .cannotComplete { stalled = true }
        return error == .success
    }

    func stringAttribute(_ element: AXUIElement, _ attribute: String) -> String? {
        guard let value = copyAttribute(element, attribute) else { return nil }
        if CFGetTypeID(value) == CFStringGetTypeID(), let string = value as? String {
            let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        if CFGetTypeID(value) == CFURLGetTypeID(), let url = value as? URL {
            return url.absoluteString
        }
        return nil
    }

    func boolAttribute(_ element: AXUIElement, _ attribute: String) -> Bool? {
        copyAttribute(element, attribute) as? Bool
    }

    func numberAttribute(_ element: AXUIElement, _ attribute: String) -> NSNumber? {
        copyAttribute(element, attribute) as? NSNumber
    }

    func copyArray(_ element: AXUIElement, _ attribute: String) -> [AXUIElement]? {
        copyAttribute(element, attribute) as? [AXUIElement]
    }

    func actions(_ element: AXUIElement) -> [String] {
        let cache = cache(for: element)
        if let actions = cache.actions { return actions }
        guard !stalled else { return [] }
        var value: CFArray?
        AXRoundTrips.add()
        let actions = answered(AXUIElementCopyActionNames(element, &value)) ? value as? [String] ?? [] : []
        cache.actions = actions
        return actions
    }

    func isSettable(_ element: AXUIElement, _ attribute: String) -> Bool {
        let cache = cache(for: element)
        if let cached = cache.settable[attribute] { return cached }
        guard !stalled else { return false }
        var settable = DarwinBoolean(false)
        AXRoundTrips.add()
        let value = answered(AXUIElementIsAttributeSettable(element, attribute as CFString, &settable)) && settable.boolValue
        cache.settable[attribute] = value
        return value
    }

    func frame(_ element: AXUIElement, windowBounds: CGRect) -> CGRect? {
        guard let absolute = absoluteFrame(element) else { return nil }
        return CGRect(
            x: absolute.minX - windowBounds.minX,
            y: absolute.minY - windowBounds.minY,
            width: absolute.width,
            height: absolute.height
        )
    }

    func primaryChildren(_ element: AXUIElement, role: String, windowBounds: CGRect) -> [AXUIElement] {
        // The rows on screen, when the list says which they are: one request,
        // where reading every row's frame to find them cost seconds on a long
        // table. Web areas answer with an empty list, so the frames remain the
        // fallback.
        if SnapshotRenderHeuristics.usesRowsAsPrimaryChildren(role: role) {
            if let visible = copyArray(element, kAXVisibleRowsAttribute as String) ?? copyArray(element, kAXVisibleChildrenAttribute as String),
               !visible.isEmpty {
                return Array(visible.prefix(SnapshotLimits.maxRows))
            }
            if let rows = copyArray(element, kAXRowsAttribute as String), !rows.isEmpty {
                return visibleRows(rows, parent: element, windowBounds: windowBounds)
            }
        }
        return copyArray(element, kAXChildrenAttribute as String) ?? []
    }

    func valueString(_ element: AXUIElement, role: String) -> String? {
        if SecureTextRedaction.isSecureField(
            role: role,
            subrole: stringAttribute(element, kAXSubroleAttribute as String),
            title: stringAttribute(element, kAXTitleAttribute as String),
            label: stringAttribute(element, kAXDescriptionAttribute as String),
            placeholder: placeholderString(element)
        ) {
            return SecureTextRedaction.placeholder
        }
        if let string = stringAttribute(element, kAXValueAttribute as String) {
            return string
        }
        return numberAttribute(element, kAXValueAttribute as String)?.stringValue
    }

    func placeholderString(_ element: AXUIElement) -> String? {
        stringAttribute(element, "AXPlaceholderValue") ?? stringAttribute(element, "AXPlaceholder")
    }

    func traitsFor(_ element: AXUIElement, role: String) -> [String] {
        var traits: [String] = []
        if boolAttribute(element, kAXSelectedAttribute as String) == true { traits.append("selected") }
        if boolAttribute(element, kAXExpandedAttribute as String) == true { traits.append("expanded") }
        if boolAttribute(element, kAXEnabledAttribute as String) == false { traits.append("disabled") }
        if valueSettableRoles.contains(role), isSettable(element, kAXValueAttribute as String) { traits.append("settable") }
        return traits
    }

    func genericTextSummary(
        _ element: AXUIElement,
        role: String,
        name: String?,
        actions: [String],
        traits: [String]
    ) -> String? {
        guard role == kAXGroupRole as String || role == kAXUnknownRole as String,
              name == nil,
              actions.isEmpty,
              traits.isEmpty,
              isPlainTextSubtree(element, maxDepth: SnapshotLimits.textCollapseDepth)
        else {
            return nil
        }
        return SnapshotRenderHeuristics.textCollapseSummary(
            descendantTextSnippets(
                element,
                limit: SnapshotLimits.textCollapseSnippetLimit,
                maxDepth: SnapshotLimits.textCollapseDepth
            )
        )
    }

    func rowTextSummary(_ element: AXUIElement, role: String) -> String? {
        guard ["AXRow", "AXCell", "AXOutlineRow"].contains(role) else { return nil }
        let texts = descendantTextSnippets(
            element,
            limit: SnapshotLimits.rowSummarySnippetLimit,
            maxDepth: SnapshotLimits.rowSummaryDepth
        )
        guard !texts.isEmpty else { return nil }
        return texts.joined(separator: " ")
    }

    func descendantTextSnippets(_ element: AXUIElement, limit: Int, maxDepth: Int) -> [String] {
        var values: [String] = []
        var seen = Set<String>()

        func collect(_ node: AXUIElement, depth: Int) {
            guard values.count < limit, depth <= maxDepth else { return }
            let role = stringAttribute(node, kAXRoleAttribute as String) ?? ""
            if role == kAXStaticTextRole as String || role == "AXLink" {
                for candidate in [
                    stringAttribute(node, kAXValueAttribute as String),
                    stringAttribute(node, kAXTitleAttribute as String),
                    stringAttribute(node, kAXDescriptionAttribute as String),
                ] {
                    guard let candidate else { continue }
                    let text = SnapshotRenderHeuristics.preview(candidate, maxLength: SnapshotLimits.snippetPreviewLength)
                    guard !text.isEmpty, seen.insert(text).inserted else { continue }
                    values.append(text)
                    if values.count >= limit { return }
                }
            }
            for child in copyArray(node, kAXChildrenAttribute as String) ?? [] {
                collect(child, depth: depth + 1)
                if values.count >= limit { return }
            }
        }

        collect(element, depth: 0)
        return values
    }

    func webAreaDepth(role: String, ancestors: [AXUIElement]) -> Int? {
        if role == "AXWebArea" { return 0 }
        guard let index = ancestors.firstIndex(where: {
            stringAttribute($0, kAXRoleAttribute as String) == "AXWebArea"
        }) else {
            return nil
        }
        return ancestors.count - index
    }

    /// What the walk reads from nearly every element, fetched in one round trip
    /// the first time the element is touched.
    private static let prefetchedAttributes = [
        kAXRoleAttribute, kAXSubroleAttribute, kAXRoleDescriptionAttribute, kAXTitleAttribute,
        kAXDescriptionAttribute, kAXValueAttribute, kAXPositionAttribute, kAXSizeAttribute,
        kAXEnabledAttribute, kAXSelectedAttribute, kAXExpandedAttribute, kAXURLAttribute,
        "AXPlaceholderValue", "AXPlaceholder", kAXChildrenAttribute,
    ] as [String]

    /// The value of each trait attribute that adds no trait.
    private static let traitDefaults: [String: Bool] = [
        kAXEnabledAttribute as String: true, kAXSelectedAttribute as String: false, kAXExpandedAttribute as String: false,
    ]

    private func prefetch(_ cache: ElementCache) {
        cache.prefetched = true
        var values: CFArray?
        AXRoundTrips.add()
        guard answered(AXUIElementCopyMultipleAttributeValues(
            cache.element, Self.prefetchedAttributes as CFArray, AXCopyMultipleAttributeOptions(), &values
        )), let values = values as? [AnyObject], values.count == Self.prefetchedAttributes.count
        else { return }
        for (attribute, value) in zip(Self.prefetchedAttributes, values) {
            if value is NSNull || (CFGetTypeID(value) == AXValueGetTypeID() && AXValueGetType(value as! AXValue) == .axError) {
                cache.attributes[attribute] = .missing
            } else if Self.traitDefaults[attribute].map({ value as? Bool != $0 }) ?? false {
                // AppKit answers some of these for elements that do not
                // advertise them (a splitter read as disabled), so a value
                // that would add a trait goes through the advertised names.
                continue
            } else {
                cache.attributes[attribute] = .found(value)
            }
        }
    }

    /// One batched read of the common attributes, then the advertised names
    /// for anything else, skipping the copies that are not listed: per
    /// attribute round trips are what made the walk slow.
    private func copyAttribute(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        guard !stalled else { return nil }
        let cache = cache(for: element)
        if !cache.prefetched { prefetch(cache) }
        guard !stalled else { return nil }
        if let cached = cache.attributes[attribute] {
            switch cached {
            case .missing: return nil
            case let .found(value): return value
            }
        }
        if let advertisedAttributes = advertisedAttributes(cache),
           !SnapshotRenderHeuristics.supportsAttribute(attribute, advertisedAttributes: advertisedAttributes) {
            cache.attributes[attribute] = .missing
            return nil
        }
        var value: CFTypeRef?
        AXRoundTrips.add()
        guard answered(AXUIElementCopyAttributeValue(element, attribute as CFString, &value)), let value else {
            if stalled { return nil }
            cache.attributes[attribute] = .missing
            return nil
        }
        cache.attributes[attribute] = .found(value)
        return value
    }

    private func advertisedAttributes(_ cache: ElementCache) -> Set<String>? {
        if cache.loadedAttributeNames { return cache.advertisedAttributes }
        cache.loadedAttributeNames = true
        guard !stalled else { return nil }
        var value: CFArray?
        AXRoundTrips.add()
        guard answered(AXUIElementCopyAttributeNames(cache.element, &value)),
              let attributes = value as? [String]
        else {
            return nil
        }
        cache.advertisedAttributes = Set(attributes)
        return cache.advertisedAttributes
    }

    private func absoluteFrame(_ element: AXUIElement) -> CGRect? {
        guard let positionValue = copyAttribute(element, kAXPositionAttribute as String),
              let sizeValue = copyAttribute(element, kAXSizeAttribute as String)
        else {
            return nil
        }
        var point = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(positionValue as! AXValue, .cgPoint, &point),
              AXValueGetValue(sizeValue as! AXValue, .cgSize, &size)
        else {
            return nil
        }
        return CGRect(origin: point, size: size)
    }

    private func visibleRows(_ rows: [AXUIElement], parent: AXUIElement, windowBounds: CGRect) -> [AXUIElement] {
        guard let parentFrame = frame(parent, windowBounds: windowBounds) else {
            return Array(rows.prefix(SnapshotLimits.maxRows))
        }
        let intersecting = rows.indices.filter { index in
            guard let rowFrame = frame(rows[index], windowBounds: windowBounds) else { return false }
            return rowFrame.intersects(parentFrame)
        }
        return SnapshotRenderHeuristics
            .visibleRowSelection(rowsIntersectingParent: intersecting, totalRows: rows.count)
            .map { rows[$0] }
    }

    private func isPlainTextSubtree(_ element: AXUIElement, maxDepth: Int) -> Bool {
        var sawText = false
        let allowedContainerRoles: Set<String> = [
            kAXGroupRole as String,
            kAXUnknownRole as String,
            kAXStaticTextRole as String,
            "AXLink",
            "AXImage",
        ]

        func visit(_ node: AXUIElement, depth: Int) -> Bool {
            guard depth <= maxDepth else { return false }
            let role = stringAttribute(node, kAXRoleAttribute as String) ?? "AXUnknown"
            guard allowedContainerRoles.contains(role) else { return false }
            if role == kAXStaticTextRole as String || role == "AXLink" {
                sawText = true
            }
            guard SnapshotRenderHeuristics.meaningfulActions(actions(node), role: role).isEmpty else { return false }
            for child in copyArray(node, kAXChildrenAttribute as String) ?? [] {
                guard visit(child, depth: depth + 1) else { return false }
            }
            return true
        }

        return visit(element, depth: 0) && sawText
    }

    private func cache(for element: AXUIElement) -> ElementCache {
        let hash = CFHash(element)
        if let cache = elementsByHash[hash]?.first(where: { CFEqual($0.element, element) }) {
            return cache
        }
        let cache = ElementCache(element: element)
        elementsByHash[hash, default: []].append(cache)
        return cache
    }
}

private let valueSettableRoles: Set<String> = [
    kAXCheckBoxRole as String,
    kAXComboBoxRole as String,
    kAXRadioButtonRole as String,
    "AXSearchField",
    kAXSliderRole as String,
    kAXTextAreaRole as String,
    kAXTextFieldRole as String,
]

struct WindowCandidate {
    let windowId: CGWindowID
    /// Position in the window server's front-to-back list; lower is in front.
    let order: Int
    let layer: Int
    let bounds: CGRect
    let title: String?
    let alpha: CGFloat
    let isOnScreen: Bool

    var score: Int {
        var value = Int(bounds.width * bounds.height)
        if layer == 0 { value += 1_000_000_000 }
        if title?.isEmpty == false { value += 10_000_000 }
        if isOnScreen { value += 1_000_000 }
        if alpha >= 0.99 { value += 100_000 }
        return value
    }
}

struct WindowCapture {
    let windowId: CGWindowID
    let layer: Int
    let bounds: CGRect
    let title: String?
    let image: CGImage?

    static func resolve(
        candidates: [WindowCandidate],
        titleHint: String?,
        windowId: CGWindowID?,
        windowIndex: Int?,
        captureImage: Bool
    ) -> WindowCapture? {
        if let windowId {
            guard let candidate = candidates.first(where: { $0.windowId == windowId }) else { return nil }
            return WindowCapture(candidate: candidate, siblings: candidates, captureImage: captureImage)
        }
        if let windowIndex {
            let visibleWindows = candidates.filter { $0.layer == 0 }
            guard visibleWindows.indices.contains(windowIndex) else { return nil }
            return WindowCapture(candidate: visibleWindows[windowIndex], siblings: candidates, captureImage: captureImage)
        }
        guard let best = candidates.sorted(by: { lhs, rhs in
            if let titleHint, lhs.title == titleHint, rhs.title != titleHint { return true }
            if let titleHint, rhs.title == titleHint, lhs.title != titleHint { return false }
            return lhs.score > rhs.score
        }).first else {
            return nil
        }
        return WindowCapture(candidate: best, siblings: candidates, captureImage: captureImage)
    }

    /// Probing the image APIs before the TCC preflight can raise a Screen
    /// Recording prompt, even for a `--no-screenshot` call.
    private init(candidate: WindowCandidate, siblings: [WindowCandidate], captureImage: Bool) {
        windowId = candidate.windowId
        layer = candidate.layer
        bounds = candidate.bounds
        title = candidate.title
        image = captureImage ? WindowCapture.captureWindowImage(candidate, siblings: siblings) : nil
    }

    /// ScreenCaptureKit is the replacement macOS advertises, but it is async and
    /// needs a running app loop per capture, which costs seconds on a helper
    /// that answers one request at a time. The deliberate deprecation warning
    /// below is the whole record of that choice, and it lives at one site.
    ///
    /// Popovers, sheets and menus are windows of their own, in front of the one
    /// they belong to. A capture of the target alone showed a menu the tree said
    /// was open as missing, so the app's windows in front of the target that
    /// overlap it are composited in, clipped to the target's bounds so pixel to
    /// point math is unchanged. Another document window of the same app is not
    /// one of these: composited in, it painted that window over the target.
    /// The window as raw bytes at one pixel per point, for comparing across an
    /// action. Nil without Screen Recording (the raw preflight: it never
    /// prompts and costs nothing) or when the window is not on screen.
    static func pixels(pid: pid_t, windowId: CGWindowID) -> PixelFrame? {
        guard CGPreflightScreenCaptureAccess() else { return nil }
        let siblings = candidates(pid: pid)
        guard let candidate = siblings.first(where: { $0.windowId == windowId }),
              let image = captureWindowImage(candidate, siblings: siblings, resolution: .nominalResolution),
              let data = image.dataProvider?.data as Data?
        else { return nil }
        return PixelFrame(
            width: image.width,
            height: image.height,
            bytesPerRow: image.bytesPerRow,
            bytesPerPixel: max(1, image.bitsPerPixel / 8),
            pointsPerPixel: Double(candidate.bounds.width) / Double(max(image.width, 1)),
            bytes: data
        )
    }

    private static func captureWindowImage(
        _ candidate: WindowCandidate,
        siblings: [WindowCandidate],
        resolution: CGWindowImageOption = .bestResolution
    ) -> CGImage? {
        let overlays = siblings.filter {
            $0.windowId != candidate.windowId && $0.order < candidate.order && $0.bounds.intersects(candidate.bounds) &&
                ($0.layer != 0 || ($0.title ?? "").isEmpty)
        }
        guard !overlays.isEmpty else {
            return CGWindowListCreateImage(.null, [.optionIncludingWindow], candidate.windowId, [.boundsIgnoreFraming, resolution])
        }
        var pointers: [UnsafeRawPointer?] = (overlays + [candidate])
            .sorted { $0.order < $1.order }
            .map { UnsafeRawPointer(bitPattern: UInt($0.windowId)) }
        guard let array = CFArrayCreate(kCFAllocatorDefault, &pointers, pointers.count, nil) else { return nil }
        return CGImage(windowListFromArrayScreenBounds: candidate.bounds, windowArray: array, imageOption: [resolution])
    }

    static func candidates(pid: pid_t) -> [WindowCandidate] {
        guard let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else {
            return []
        }
        // The raw preflight, not the settling one: this decides how to read a
        // field, and a stale answer for one call costs nothing.
        let screenRecordingGranted = CGPreflightScreenCaptureAccess()
        return infos.enumerated().compactMap { order, info in
            guard let ownerPid = info[kCGWindowOwnerPID as String] as? pid_t, ownerPid == pid,
                  let number = info[kCGWindowNumber as String] as? NSNumber,
                  let layer = info[kCGWindowLayer as String] as? Int,
                  let boundsDictionary = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: boundsDictionary)
            else {
                return nil
            }
            let alpha = info[kCGWindowAlpha as String] as? CGFloat ?? 1
            guard WindowCandidateFilter.keeps(
                layer: layer,
                width: bounds.width,
                height: bounds.height,
                alpha: alpha,
                sharingState: (info[kCGWindowSharingState as String] as? NSNumber)?.intValue,
                screenRecordingGranted: screenRecordingGranted
            ) else {
                return nil
            }
            return WindowCandidate(
                windowId: CGWindowID(number.uint32Value),
                order: order,
                layer: layer,
                bounds: bounds,
                title: info[kCGWindowName as String] as? String,
                alpha: alpha,
                isOnScreen: (info[kCGWindowIsOnscreen as String] as? Bool) ?? true
            )
        }
        .sorted { $0.score > $1.score }
    }

    /// The picture a read returns, written to a file.
    ///
    /// Point sized by default, so a position read off the picture is the
    /// coordinate an action takes: a retina capture made the agent divide by
    /// the scale, and a viewer that shrank a large image divided again, and a
    /// drag landed off by both. A window too large for a model to read whole
    /// is shrunk here to the model's budget (ScreenshotBoundPolicy) instead of
    /// by the model's API out of sight, so `scale` stays the true factor.
    /// `--crop` returns one region at the display's full density, for text the
    /// whole-window picture is too small to read. `--full-resolution` returns
    /// the whole window at full density, bounded only by bytes.
    func screenshotPayload(_ request: ScreenshotRequest, snapshotId: String) throws -> ScreenshotPayload? {
        guard let image else { return nil }
        let pixelsPerPoint = Double(image.width) / max(Double(bounds.width), 1)
        var source = image
        var region = CGRect(origin: .zero, size: bounds.size)
        var crop: CGRect?
        if let requested = request.crop {
            guard let clamped = ScreenshotCrop.clamp(requested, to: bounds.size) else {
                throw ProviderError(
                    .invalidArgument,
                    "crop \(Int(requested.minX)),\(Int(requested.minY)),\(Int(requested.width)),\(Int(requested.height)) lies outside the window, which is \(Int(bounds.width))x\(Int(bounds.height)) points"
                )
            }
            let pixels = ScreenshotCrop.pixelRect(clamped, pixelsPerPoint: pixelsPerPoint, imageWidth: image.width, imageHeight: image.height)
            guard let cropped = image.cropping(to: pixels) else { return nil }
            source = cropped
            region = clamped
            crop = clamped
        }
        let scale: Double = if crop != nil {
            request.fullResolution ? 1 : ScreenshotBoundPolicy.modelScale(width: Double(source.width), height: Double(source.height))
        } else if request.fullResolution {
            1
        } else {
            ScreenshotBoundPolicy.modelScale(width: region.width, height: region.height) / pixelsPerPoint
        }
        if scale < 0.99, let scaled = resizedImage(source, scale: CGFloat(scale)) {
            source = scaled
        }
        guard let bounded = boundedPngData(source) else { return nil }
        let path = try ScreenshotFile.write(bounded.data, directory: request.directory, snapshotId: snapshotId)
        return ScreenshotPayload(
            path: path,
            bytes: bounded.data.count,
            width: bounded.width,
            height: bounded.height,
            scale: Double(bounded.width) / max(Double(region.width), 1),
            crop: crop
        )
    }
}

private struct BoundedPNG {
    let data: Data
    let width: Int
    let height: Int
}

private func boundedPngData(_ image: CGImage) -> BoundedPNG? {
    let rep = NSBitmapImageRep(cgImage: image)
    guard let data = rep.representation(using: .png, properties: [:]) else { return nil }
    var best = BoundedPNG(data: data, width: image.width, height: image.height)
    if ScreenshotBoundPolicy.fits(data.count) { return best }
    for scale in ScreenshotBoundPolicy.scaleSequence(width: image.width, height: image.height) {
        guard let resized = resizePng(image, scale: CGFloat(scale)) else { break }
        best = resized
        if ScreenshotBoundPolicy.fits(resized.data.count) { return resized }
    }
    return best
}

private func resizedImage(_ image: CGImage, scale: CGFloat) -> CGImage? {
    let width = max(1, Int((CGFloat(image.width) * scale).rounded()))
    let height = max(1, Int((CGFloat(image.height) * scale).rounded()))
    guard let context = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        return nil
    }
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return context.makeImage()
}

private func resizePng(_ image: CGImage, scale: CGFloat) -> BoundedPNG? {
    guard let resized = resizedImage(image, scale: scale),
          let data = NSBitmapImageRep(cgImage: resized).representation(using: .png, properties: [:])
    else {
        return nil
    }
    return BoundedPNG(data: data, width: resized.width, height: resized.height)
}

/// Where synthetic keyboard input goes.
///
/// `hid` is the real input stream: it reaches whatever sits frontmost, so it
/// needs the target focused. `process` posts to the target app's own event
/// queue, so keys land in that app's key window while the human keeps typing
/// in theirs. Mouse input has no such route: AppKit drops a press on an
/// inactive window unless the control accepts a first click, and Preview's
/// page and toolbar both ignored pid-posted clicks and drags (measured, with
/// the window-under-pointer fields and the window location set).
/// The one input stream, the front app and the clipboard belong to the whole
/// machine, so the sections that use them run one at a time across every
/// app's lane. Recursive, because a section can call another (a raise inside a
/// keyboard route).
enum ForegroundInput {
    private static let lock = NSRecursiveLock()

    static func run<T>(_ body: () throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        return try body()
    }
}

enum InputRoute {
    case hid
    case process(pid: pid_t)

    var isBackground: Bool {
        if case .process = self { return true }
        return false
    }

    func post(_ event: CGEvent) {
        switch self {
        case .hid: event.post(tap: .cghidEventTap)
        case let .process(pid): event.postToPid(pid)
        }
    }
}

/// Where the human's pointer was before a real mouse event moved it. A click
/// has to put the pointer on the target, but the pointer is theirs, so it goes
/// straight back; a warp posts no event, so nothing under it sees a move.
struct PointerHome {
    let location: CGPoint?

    static func save() -> PointerHome {
        PointerHome(location: CGEvent(source: nil)?.location)
    }

    func restore() {
        guard let location else { return }
        usleep(30_000)
        CGWarpMouseCursorPosition(location)
        CGAssociateMouseAndMouseCursorPosition(1)
    }
}

private enum Input {
    /// Down, a dozen dragged moves, up. Apps start a drag only after the pointer
    /// has moved a few points with the button held, and track it by the moves,
    /// so a down at one point and an up at another moves nothing.
    static let dragSteps = 12
    static let dragStepMicroseconds: UInt32 = 16_000
    static var dragSeconds: Double { 0.06 + Double(dragSteps) * Double(dragStepMicroseconds) / 1_000_000 }

    static func drag(from: CGPoint, to: CGPoint, targetWindow: Snapshot) throws {
        guard let source = CGEventSource(stateID: .combinedSessionState) else {
            throw ProviderError(.accessibilityError, "failed to create event source")
        }
        let home = PointerHome.save()
        defer { home.restore() }
        func post(_ type: CGEventType, _ point: CGPoint) throws {
            guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else {
                throw ProviderError(.accessibilityError, "failed to create mouse event")
            }
            if type != .leftMouseDragged { event.setIntegerValueField(.mouseEventClickState, value: 1) }
            event.post(tap: .cghidEventTap)
        }
        try post(.mouseMoved, from)
        try post(.leftMouseDown, from)
        usleep(60_000)
        for step in 1...dragSteps {
            let t = CGFloat(step) / CGFloat(dragSteps)
            try post(.leftMouseDragged, CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t))
            usleep(dragStepMicroseconds)
        }
        try post(.leftMouseUp, to)
    }

    /// Clicks on the focused window post to the HID event tap, fenced so a
    /// press never lands in a window that took the front mid click.
    static func click(
        at point: CGPoint,
        button: MouseButtonSelection,
        count: Int,
        modifiers: [KeyModifierName],
        targetWindow: Snapshot
    ) throws {
        guard let source = CGEventSource(stateID: .combinedSessionState) else {
            throw ProviderError(.accessibilityError, "failed to create event source")
        }
        let flags = modifiers.reduce(into: CGEventFlags()) { result, modifier in result.insert(modifier.flag) }
        let home = PointerHome.save()
        defer { home.restore() }
        let target = SyntheticMouseClickDelivery.Recipient(
            ownerPID: targetWindow.app.pid,
            windowID: targetWindow.windowId
        )
        do {
            try SyntheticMouseClickDelivery.deliver(
                clickCount: count,
                target: target,
                currentObservation: { currentSyntheticClickRecipient(snapshot: targetWindow, point: point) },
                makeEvent: { step in
                    let type: CGEventType
                    switch step {
                    case .move: type = .mouseMoved
                    case .buttonDown: type = button.downEvent
                    case .buttonUp: type = button.upEvent
                    }
                    guard let event = CGEvent(
                        mouseEventSource: source,
                        mouseType: type,
                        mouseCursorPosition: point,
                        mouseButton: button.cgButton
                    ) else {
                        throw ProviderError(.accessibilityError, "failed to create mouse event")
                    }
                    event.flags = flags
                    let clickState = SyntheticMouseClickDelivery.clickState(for: step)
                    if clickState > 0 {
                        event.setIntegerValueField(.mouseEventClickState, value: clickState)
                    }
                    return event
                },
                post: { $0.post(tap: .cghidEventTap) },
                pause: { _ = usleep($0) }
            )
        } catch let failure as SyntheticMouseClickDelivery.FenceFailure {
            switch failure {
            case let .recipientChanged(expected, actual, deliveredPresses):
                let actualDescription = actual.map { "pid \($0.ownerPID) window \($0.windowID)" } ?? "no focused window"
                let recovery = deliveredPresses == 0
                    ? "bring the target window forward, run get-app-state again, and retry"
                    : "\(deliveredPresses) press(es) may already have been delivered; run get-app-state and check the state before retrying"
                throw ProviderError(
                    .windowNotFocused,
                    "coordinate click aborted because target pid \(expected.ownerPID) window \(expected.windowID) is no longer the focused topmost recipient (current: \(actualDescription)); \(recovery)"
                )
            }
        }
    }

    static func scroll(_ target: BackgroundMouseTarget, at point: CGPoint, direction: String, pages: Double) throws {
        guard let delta = boundedInteger(max(1, (12 * pages).rounded()), as: Int32.self) else {
            throw ProviderError(.invalidArgument, "pages is out of range")
        }
        let wheel1: Int32 = direction == "up" ? delta : direction == "down" ? -delta : 0
        let wheel2: Int32 = direction == "left" ? delta : direction == "right" ? -delta : 0
        try BackgroundMouse.scroll(target, at: point, wheel1: wheel1, wheel2: wheel2, ticks: 1)
    }

    static func typeText(_ text: String, route: InputRoute) throws {
        var previous: UInt16 = 0
        for unit in text.utf16 {
            defer { previous = unit }
            // Return and Tab are keys, not characters, to a page: a unicode
            // string on another key code inserts nothing for a newline and a
            // literal tab where a person's Tab moves to the next field.
            switch unit {
            case 10 where previous == 13:
                continue
            case 10, 13:
                try keyEvent(36, down: true, flags: [], route: route)
                try keyEvent(36, down: false, flags: [], route: route)
                if route.isBackground { usleep(2_000) }
                continue
            case 9:
                try keyEvent(48, down: true, flags: [], route: route)
                try keyEvent(48, down: false, flags: [], route: route)
                if route.isBackground { usleep(2_000) }
                continue
            default:
                break
            }
            var character = unit
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
            else {
                throw ProviderError(.accessibilityError, "failed to create keyboard event")
            }
            down.keyboardSetUnicodeString(stringLength: 1, unicodeString: &character)
            up.keyboardSetUnicodeString(stringLength: 1, unicodeString: &character)
            route.post(down)
            route.post(up)
            if route.isBackground { usleep(2_000) }
        }
    }

    /// One chord, pressed and released together. A modifier is never left held
    /// across two commands, because an interrupted agent would leave it down
    /// for the human.
    static func pressChord(_ key: String, route: InputRoute) throws {
        let parsed: ParsedKeyChord
        switch KeyChord.parse(key) {
        case let .success(value): parsed = value
        case let .failure(error): throw ProviderError(.invalidArgument, error.message)
        }
        var flags = CGEventFlags()
        var pressedModifiers: [KeyModifierName] = []
        defer {
            for modifier in pressedModifiers.reversed() {
                flags.remove(modifier.flag)
                try? keyEvent(modifier.keyCode, down: false, flags: flags, route: route)
            }
        }
        for modifier in parsed.modifiers {
            flags.insert(modifier.flag)
            try keyEvent(modifier.keyCode, down: true, flags: flags, route: route)
            pressedModifiers.append(modifier)
        }
        try keyEvent(CGKeyCode(parsed.keyCode), down: true, flags: flags, route: route)
        try keyEvent(CGKeyCode(parsed.keyCode), down: false, flags: flags, route: route)
    }

    /// The human's clipboard is not ours to keep.
    static func pasteText(_ text: String, route: InputRoute) throws {
        let pasteboard = NSPasteboard.general
        let previousItems: [NSPasteboardItem] = pasteboard.pasteboardItems?.map { item in
            let copy = NSPasteboardItem()
            for type in item.types {
                if let data = item.data(forType: type) {
                    copy.setData(data, forType: type)
                }
            }
            return copy
        } ?? []
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
        defer {
            pasteboard.clearContents()
            if !previousItems.isEmpty {
                pasteboard.writeObjects(previousItems)
            }
        }
        try pressChord("cmd+v", route: route)
        // The app reads the pasteboard while it handles the event; restoring
        // before a background app has run its loop would paste the old text.
        if route.isBackground { usleep(150_000) }
    }

    private static func keyEvent(_ keyCode: CGKeyCode, down: Bool, flags: CGEventFlags, route: InputRoute) throws {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: down) else {
            throw ProviderError(.accessibilityError, "failed to create key event")
        }
        event.flags = flags
        route.post(event)
        if route.isBackground { usleep(8_000) }
    }
}

private enum TextInput {
    /// Nil only when the text was not written, so the caller may type it
    /// instead. Once the write lands the text is in the field: a read-back that
    /// differs (a field that reformats its input, a mirror that lags) is
    /// reported as unverified, never typed a second time.
    static func replaceSelection(_ element: AXUIElement, with text: String) throws -> [String: Any]? {
        guard isSettable(element, kAXValueAttribute as String),
              let current = rawStringAttribute(element, kAXValueAttribute as String)
        else {
            return nil
        }
        let selectedRange = selectedTextRange(element) ?? CFRange(location: current.utf16.count, length: 0)
        let startOffset = max(0, min(selectedRange.location, current.utf16.count))
        let endOffset = max(startOffset, min(startOffset + selectedRange.length, current.utf16.count))
        let start = String.Index(utf16Offset: startOffset, in: current)
        let end = String.Index(utf16Offset: endOffset, in: current)
        let next = String(current[..<start]) + text + String(current[end...])
        switch AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, next as CFString) {
        case .success:
            break
        case .cannotComplete:
            throw ProviderError(.actionTimeout, AppResponsiveness.outcomeUnknown("The text write"), outcomeUnknown: true)
        default:
            return nil
        }
        setSelectedTextRange(element, CFRange(location: startOffset + text.utf16.count, length: 0))
        // Chrome applies the write in the page and updates its mirror after
        // this call returns, so an immediate read can still show the old text.
        var actual = rawStringAttribute(element, kAXValueAttribute as String)
        for _ in 0..<6 where actual != next {
            usleep(50_000)
            actual = rawStringAttribute(element, kAXValueAttribute as String)
        }
        guard actual == next else {
            return unverifiedAction(
                reason: "value_mismatch",
                expected: text,
                actualPreview: actual.map { SnapshotRenderHeuristics.preview($0) }
            )
        }
        return verifiedAction(
            property: "focusedText",
            expected: text,
            actualPreview: SnapshotRenderHeuristics.preview(next)
        )
    }

    static func selectAll(_ element: AXUIElement) -> Bool {
        guard let current = rawStringAttribute(element, kAXValueAttribute as String) else { return false }
        return setSelectedTextRange(element, CFRange(location: 0, length: current.utf16.count))
    }

    static func selectionVerification(_ element: AXUIElement) -> [String: Any] {
        guard let current = rawStringAttribute(element, kAXValueAttribute as String),
              let selectedRange = selectedTextRange(element),
              selectedRange.location == 0,
              selectedRange.length == current.utf16.count
        else {
            return unverifiedAction(reason: "provider_unavailable")
        }
        return verifiedAction(property: "selection", actualPreview: SnapshotRenderHeuristics.preview(current))
    }

    private static func selectedTextRange(_ element: AXUIElement) -> CFRange? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, &value) == .success,
              let value,
              CFGetTypeID(value) == AXValueGetTypeID()
        else {
            return nil
        }
        var range = CFRange(location: 0, length: 0)
        guard AXValueGetValue(value as! AXValue, .cfRange, &range) else { return nil }
        return range
    }

    @discardableResult
    private static func setSelectedTextRange(_ element: AXUIElement, _ range: CFRange) -> Bool {
        var mutableRange = range
        guard let value = AXValueCreate(.cfRange, &mutableRange) else { return false }
        return AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, value) == .success
    }
}

@MainActor
private final class AgentRuntime: NSObject, NSApplicationDelegate {
    private let socketPath: String
    private let token: String
    private var listener: SocketListener?
    private var unclaimedTimeout: DispatchWorkItem?
    private var idleTimeout: DispatchWorkItem?

    init(socketPath: String, token: String) {
        self.socketPath = socketPath
        self.token = token
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        do {
            let timeout = DispatchWorkItem {
                fputs("\(ComputerHelperLifetime.unclaimedMessage)\n", stderr)
                NSApp.terminate(nil)
            }
            unclaimedTimeout = timeout
            let listener = try SocketListener(
                socketPath: socketPath,
                token: token,
                onSessionClaimed: { [weak self] in
                    DispatchQueue.main.async {
                        MainActor.assumeIsolated {
                            timeout.cancel()
                            self?.cancelIdleTimeout()
                        }
                    }
                },
                onSessionDrained: { [weak self] in
                    DispatchQueue.main.async {
                        MainActor.assumeIsolated { self?.startIdleTimeout() }
                    }
                }
            )
            self.listener = listener
            listener.start()
            DispatchQueue.main.asyncAfter(deadline: .now() + ComputerHelperLifetime.unclaimedDeadline, execute: timeout)
        } catch let error as ProviderError {
            fputs("failed to start the computer helper socket: \(error.message)\n", stderr)
            NSApp.terminate(nil)
        } catch {
            fputs("failed to start the computer helper socket: \(error)\n", stderr)
            NSApp.terminate(nil)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        unclaimedTimeout?.cancel()
        unclaimedTimeout = nil
        cancelIdleTimeout()
        listener?.stop()
    }

    /// The helper outlives its last connection by exactly the snapshot cache
    /// age, so the indexes it handed out stay valid for a reconnecting CLI and
    /// not one second longer.
    private func startIdleTimeout() {
        cancelIdleTimeout()
        let timeout = DispatchWorkItem { MainActor.assumeIsolated { NSApp.terminate(nil) } }
        idleTimeout = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + ComputerHelperLifetime.idleDeadline, execute: timeout)
    }

    private func cancelIdleTimeout() {
        idleTimeout?.cancel()
        idleTimeout = nil
    }
}

private final class SocketListener: @unchecked Sendable {
    private let socketPath: String
    private let token: String
    private let onSessionClaimed: () -> Void
    private let onSessionDrained: () -> Void
    /// One provider per target app, each with its own lock, cache and action
    /// state: a request waits only for others on the same app, so an app that
    /// stopped answering stalls its own calls and nobody else's. Requests that
    /// name no app share `unaddressed`. Machine-wide input (the HID stream,
    /// window activation, the clipboard) is serialized by `ForegroundInput`.
    private final class Lane: @unchecked Sendable {
        let provider = Provider()
        /// Serial, so one app's requests run in the order they arrived.
        let queue = DispatchQueue(label: "codecast-computer-lane", qos: .userInitiated)
    }
    private let unaddressed = Lane()
    private var lanes: [pid_t: Lane] = [:]
    private let lanesLock = NSLock()
    private let sessionLock = NSLock()
    private var sessionOwnership = AgentSessionOwnership()
    private var lastConnectionID: UInt64 = 0
    private var castBinary: String?
    private var socketFd: Int32 = -1
    private var isStopped = false

    init(
        socketPath: String,
        token: String,
        onSessionClaimed: @escaping () -> Void,
        onSessionDrained: @escaping () -> Void
    ) throws {
        self.socketPath = socketPath
        self.token = token
        self.onSessionClaimed = onSessionClaimed
        self.onSessionDrained = onSessionDrained
        try bindSocket()
    }

    func start() {
        Thread.detachNewThread { [weak self] in self?.acceptLoop() }
    }

    func stop() {
        isStopped = true
        if socketFd >= 0 {
            close(socketFd)
            socketFd = -1
        }
        // The client owns the private temp directory and its cleanup. The helper
        // never unlinks a caller supplied path.
    }

    private func bindSocket() throws {
        socketFd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard socketFd >= 0 else {
            throw ProviderError(.accessibilityError, "failed to create the computer socket")
        }

        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let maxPathLength = MemoryLayout.size(ofValue: address.sun_path)
        guard socketPath.utf8.count < maxPathLength else {
            throw ProviderError(.invalidArgument, "computer socket path is too long")
        }
        _ = withUnsafeMutablePointer(to: &address.sun_path) { pointer in
            socketPath.withCString { source in
                strncpy(UnsafeMutableRawPointer(pointer).assumingMemoryBound(to: CChar.self), source, maxPathLength)
            }
        }

        let result = withUnsafePointer(to: &address) { pointer -> Int32 in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockaddrPointer in
                bind(socketFd, sockaddrPointer, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard result == 0 else {
            let bindErrno = errno
            let message = String(cString: strerror(bindErrno))
            close(socketFd)
            socketFd = -1
            if UnixSocketPathSafety.shouldRejectExistingPathAfterBindFailure(
                bindErrno: bindErrno,
                existingMode: existingPathMode(socketPath)
            ) {
                throw ProviderError(.invalidArgument, "refusing to replace a non socket file at the computer socket path")
            }
            throw ProviderError(.accessibilityError, "failed to bind the computer socket: \(message)")
        }
        chmod(socketPath, 0o600)

        guard listen(socketFd, 8) == 0 else {
            let message = String(cString: strerror(errno))
            close(socketFd)
            socketFd = -1
            throw ProviderError(.accessibilityError, "failed to listen on the computer socket: \(message)")
        }
    }

    private func acceptLoop() {
        while !isStopped {
            let fd = accept(socketFd, nil, nil)
            if fd < 0 {
                let acceptErrno = errno
                if !isStopped {
                    // An interrupted call is retried at once. Anything else
                    // (EMFILE, ENFILE, ENOMEM) may persist, so the loop waits
                    // before trying again and does not spin a core filling the log.
                    if acceptErrno == EINTR || acceptErrno == ECONNABORTED {
                        continue
                    }
                    fputs("computer socket accept failed: \(String(cString: strerror(acceptErrno)))\n", stderr)
                    usleep(200_000)
                }
                continue
            }
            guard let connectionID = allocateConnectionID() else {
                fputs("computer socket exhausted connection identities\n", stderr)
                close(fd)
                continue
            }
            Thread.detachNewThread { [weak self] in self?.handleConnection(fd, connectionID: connectionID) }
        }
    }

    private func allocateConnectionID() -> AgentSessionConnectionID? {
        sessionLock.lock()
        defer { sessionLock.unlock() }
        guard lastConnectionID < UInt64.max else { return nil }
        lastConnectionID += 1
        return AgentSessionConnectionID(rawValue: lastConnectionID)
    }

    private func handleConnection(_ fd: Int32, connectionID: AgentSessionConnectionID) {
        var registeredSession = false
        var hangupMonitor: AuthenticatedConnectionHangupMonitor?
        defer {
            hangupMonitor?.cancel()
            if registeredSession {
                disconnectSession(connectionID)
            }
            close(fd)
        }
        // Requests on different apps answer as each finishes, so replies can
        // leave out of order; the client matches them by id.
        let writeLock = NSLock()
        let inFlight = DispatchGroup()
        defer { inFlight.wait() }
        let reply = { (payload: Any) in
            writeLock.lock()
            writeJSON(payload, to: fd)
            writeLock.unlock()
        }
        let peer = peerProcessId(fd).map(describePeer)
        let decoder = JSONDecoder()
        while let line = readLine(from: fd) {
            guard let data = line.data(using: .utf8),
                  let request = try? decoder.decode(Request.self, from: data)
            else {
                continue
            }
            let verdict = authorize(request: request, peer: peer)
            if verdict == .authorized, !registeredSession {
                let monitor: AuthenticatedConnectionHangupMonitor
                do {
                    monitor = try AuthenticatedConnectionHangupMonitor(
                        fileDescriptor: fd,
                        onHangup: { [weak self] in self?.disconnectSession(connectionID) }
                    )
                } catch {
                    fputs("computer helper hangup monitor failed: \(error)\n", stderr)
                    return
                }
                sessionLock.lock()
                let registration = sessionOwnership.registerConnection(connectionID, authenticated: true)
                sessionLock.unlock()
                guard registration != .rejected else {
                    monitor.cancel()
                    return
                }
                registeredSession = true
                hangupMonitor = monitor
                monitor.start()
                if registration == .claimed {
                    onSessionClaimed()
                }
            }
            guard verdict == .authorized, request.method != "terminate" else {
                reply(respond(to: request, verdict: verdict, provider: unaddressed.provider))
                continue
            }
            let params = request.params ?? [:]
            let lane = lane(for: unaddressed.provider.targetPid(params: params))
            inFlight.enter()
            lane.queue.async { [self] in
                reply(respond(to: request, verdict: verdict, provider: lane.provider))
                inFlight.leave()
            }
        }
    }

    /// The peer's identity is checked on every request, not only at the
    /// handshake: a valid token from an unexpected process is still refused.
    private func authorize(request: Request, peer: SocketHandshake.Peer?) -> SocketHandshake.Verdict {
        sessionLock.lock()
        let recorded = castBinary
        sessionLock.unlock()
        // Resolved on both sides, because the peer path comes back resolved and
        // a caller's own path routinely runs through a symlinked bin directory.
        let claimed = request.params?["castBinary"]?.string.map(resolvedPath)
        let verdict = SocketHandshake.evaluate(
            expectedToken: token,
            requestToken: request.token,
            peer: peer,
            castBinary: recorded ?? claimed,
            daemonPid: daemonPid()
        )
        if verdict == .authorized, recorded == nil, let claimed, !claimed.isEmpty {
            sessionLock.lock()
            castBinary = claimed
            sessionLock.unlock()
        }
        return verdict
    }

    private func respond(to request: Request, verdict: SocketHandshake.Verdict, provider: Provider) -> Any {
        if let code = verdict.errorCode {
            return [
                "id": request.id,
                "ok": false,
                "error": ["code": code.rawValue, "message": verdict.message ?? ""],
            ]
        }
        if request.method == "terminate" {
            DispatchQueue.main.async { NSApp.terminate(nil) }
            return ["id": request.id, "ok": true, "result": ["ok": true]]
        }
        do {
            let result = try provider.handle(method: request.method, params: request.params ?? [:])
            return ["id": request.id, "ok": true, "result": result]
        } catch let error as ProviderError {
            var wire: [String: Any] = ["code": error.code.rawValue, "message": error.message]
            if error.outcomeUnknown { wire["outcomeUnknown"] = true }
            return ["id": request.id, "ok": false, "error": wire]
        } catch {
            return [
                "id": request.id,
                "ok": false,
                "error": ["code": ComputerErrorCode.accessibilityError.rawValue, "message": String(describing: error)],
            ]
        }
    }

    private func lane(for pid: pid_t?) -> Lane {
        guard let pid else { return unaddressed }
        lanesLock.lock()
        defer { lanesLock.unlock() }
        if let lane = lanes[pid] { return lane }
        lanes = lanes.filter { pidIsLive($0.key) }
        let lane = Lane()
        lanes[pid] = lane
        return lane
    }

    private func disconnectSession(_ connectionID: AgentSessionConnectionID) {
        sessionLock.lock()
        let drained = sessionOwnership.disconnect(connectionID)
        sessionLock.unlock()
        if drained {
            onSessionDrained()
        }
    }
}

private func existingPathMode(_ path: String) -> mode_t? {
    var statInfo = stat()
    guard lstat(path, &statInfo) == 0 else { return nil }
    return statInfo.st_mode
}

private func peerProcessId(_ fd: Int32) -> pid_t? {
    var pid = pid_t(0)
    var length = socklen_t(MemoryLayout<pid_t>.size)
    // SOL_LOCAL is 0 and LOCAL_PEERPID is 2; neither is exposed to Swift.
    let result = withUnsafeMutablePointer(to: &pid) { pointer in
        getsockopt(fd, 0, 2, pointer, &length)
    }
    return result == 0 && pid > 0 ? pid : nil
}

/// Four hops covers a tmux pane shell sitting between the daemon and the CLI.
private func describePeer(_ pid: pid_t) -> SocketHandshake.Peer {
    var chain: [pid_t] = []
    var current = pid
    for _ in 0..<SocketHandshake.maxParentHops {
        guard let parent = parentProcessId(current), parent > 1 else { break }
        chain.append(parent)
        current = parent
    }
    return SocketHandshake.Peer(executablePath: executablePath(of: pid), parentChain: chain)
}

/// The design reads this with `ps -p <pid> -o comm=`, which prints argv[0] and
/// so answers "cast" rather than a path whenever the binary was invoked by name
/// off PATH. `proc_pidpath` always answers the resolved executable, which is
/// what the check is actually about, and it costs no subprocess.
private func executablePath(of pid: pid_t) -> String? {
    var buffer = [UInt8](repeating: 0, count: Int(MAXPATHLEN) * 4)
    let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
    guard length > 0 else { return nil }
    return resolvedPath(String(decoding: buffer.prefix(Int(length)), as: UTF8.self))
}

private func resolvedPath(_ path: String) -> String {
    URL(fileURLWithPath: path).resolvingSymlinksInPath().path
}

/// One sysctl per hop instead of one `/bin/ps` per hop, because this walk runs
/// on every request and a fork storm under load is a real cost.
private func parentProcessId(_ pid: pid_t) -> pid_t? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var name: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&name, 4, &info, &size, nil, 0) == 0, size > 0 else { return nil }
    let parentPid = info.kp_eproc.e_ppid
    return parentPid > 1 ? parentPid : nil
}

private func daemonPid() -> pid_t? {
    let path = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".codecast/daemon.pid")
    guard let text = try? String(contentsOf: path, encoding: .utf8),
          let pid = pid_t(text.trimmingCharacters(in: .whitespacesAndNewlines)),
          pid > 1
    else {
        return nil
    }
    return pid
}

private func readLine(from fd: Int32) -> String? {
    var bytes: [UInt8] = []
    var byte: UInt8 = 0
    while true {
        let count = read(fd, &byte, 1)
        if count == 0 {
            return bytes.isEmpty ? nil : String(bytes: bytes, encoding: .utf8)
        }
        if count < 0 {
            return nil
        }
        if byte == 10 {
            return String(bytes: bytes, encoding: .utf8)
        }
        bytes.append(byte)
    }
}

private func writeJSON(_ object: Any, to fd: Int32) {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes])
    else {
        return
    }
    _ = writeAll(data, to: fd)
    _ = writeAll(Data([10]), to: fd)
}

private func writeAll(_ data: Data, to fd: Int32) -> Bool {
    data.withUnsafeBytes { rawBuffer in
        guard let baseAddress = rawBuffer.baseAddress else { return true }
        var offset = 0
        while offset < rawBuffer.count {
            let written = write(fd, baseAddress.advanced(by: offset), rawBuffer.count - offset)
            if written < 0 {
                if errno == EINTR { continue }
                return false
            }
            if written == 0 { return false }
            offset += written
        }
        return true
    }
}

private enum PermissionKind {
    case accessibility
    case screenshots
    /// Messages: the archive. No prompt exists; the person turns it on.
    case fullDiskAccess
    /// Messages: sending. Prompted once, only from its row's button.
    case automation

    static func parse(_ value: String?) -> PermissionKind? {
        switch value {
        case "accessibility": return .accessibility
        case "screenshots", "screen", "screen-recording": return .screenshots
        default: return nil
        }
    }

    static let messages: [PermissionKind] = [.fullDiskAccess, .automation]

    var title: String {
        switch self {
        case .accessibility: return "Accessibility"
        case .screenshots: return "Screen Recording"
        case .fullDiskAccess: return "Full Disk Access"
        case .automation: return "Automation for Messages"
        }
    }

    var instruction: String {
        switch self {
        case .accessibility:
            return "Add codecast computer to the Accessibility list in System Settings, then turn it on. Reveal the helper below and drag it into the list if it is not already there."
        case .screenshots:
            return "Add codecast computer to the Screen Recording list in System Settings, then turn it on. Reveal the helper below and drag it into the list if it is not already there."
        case .fullDiskAccess:
            return "Messages: add codecast computer to the Full Disk Access list and turn it on, so your sessions can read your messages. Reveal the helper below and drag it into the list if it is not already there."
        case .automation:
            return "Messages: let codecast computer control Messages, so a session can send a message after you confirm it."
        }
    }

    var settingsURL: String {
        switch self {
        case .accessibility:
            return "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        case .screenshots:
            return "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        case .fullDiskAccess:
            return "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
        case .automation:
            return "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation"
        }
    }

    /// The Messages rows act only on their button; opening the window does
    /// nothing for them.
    var actsOnOpen: Bool {
        self == .accessibility || self == .screenshots
    }

    func requestAndOpenSettings() {
        if self == .screenshots {
            _ = CGRequestScreenCaptureAccess()
        }
        openSystemSettings(settingsURL)
    }
}

/// The downloaded imsg, once its signature passes on disk, and nothing a
/// caller names (ImsgBinary). `--messages-service` and the Automation button
/// both run only what this returns, and check the running process again.
private func verifiedImsgURL() -> Result<URL, ImsgBinaryError> {
    let root = ImsgBinary.root(environment: ProcessInfo.processInfo.environment, home: homeDirectory())
    switch ImsgBinary.current(root: root) {
    case .failure(let why): return .failure(why)
    case .success(let path):
        if let why = ImsgBinary.verifyOnDisk(path: path) { return .failure(why) }
        return .success(URL(fileURLWithPath: path))
    }
}

/// Right after a spawn: the process the kernel mapped is codecast's imsg, or it dies now.
private func killUnlessVerified(_ process: Process) -> ImsgBinaryError? {
    guard let why = ImsgBinary.verifyRunning(pid: process.processIdentifier) else { return nil }
    kill(process.processIdentifier, SIGKILL)
    return why
}

private func homeDirectory() -> String {
    ProcessInfo.processInfo.environment["HOME"].flatMap { $0.isEmpty ? nil : $0 } ?? NSHomeDirectory()
}

/// Full Disk Access, read the only way that never prompts: list a directory
/// only that grant opens.
private func messagesArchiveReadable() -> Bool {
    let dir = MessagesServicePolicy.messagesDirectory(environment: ProcessInfo.processInfo.environment, home: homeDirectory())
    return (try? FileManager.default.contentsOfDirectory(atPath: dir)) != nil
}

/// Automation for Messages, asked of the OS with no prompt. Nil when it
/// cannot tell (Messages is not running).
private func messagesAutomationState() -> String {
    let target = NSAppleEventDescriptor(bundleIdentifier: "com.apple.MobileSMS")
    let status = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, false)
    switch status {
    case noErr: return "granted"
    case OSStatus(errAEEventNotPermitted): return "off"
    case OSStatus(errAEEventWouldRequireUserConsent): return "not asked yet"
    case OSStatus(procNotFound): return "unknown until Messages is open"
    default: return "unknown (\(status))"
    }
}

/// Supervises `imsg serve` for as long as this process lives (ct-105992).
///
/// The helper is the responsible process for anything it spawns, so imsg
/// reads chat.db with the helper's Full Disk Access and sends with its
/// Automation grant. It runs only the downloaded imsg whose signature passes
/// (ImsgBinary), never a path it is told, and never while another process already serves the socket (Averil's imsg
/// takes the same default path, and two servers would steal it from each
/// other on every restart).
/// Every member runs on the main queue, which is the only queue its timers,
/// signal sources and termination hops use.
private final class MessagesServiceRuntime: @unchecked Sendable {
    private let queue = DispatchQueue.main
    private let socketPath: String
    private var child: Process?
    private var childStdin: Pipe?
    private var startedAt = Date()
    private var backoff = MessagesServiceBackoff()
    private var fullDiskAccess: Bool?
    private var stopping = false
    private var waitingOnOther = false
    private var timers: [DispatchSourceTimer] = []
    private var signals: [DispatchSourceSignal] = []

    init() {
        socketPath = MessagesServicePolicy.socketPath(environment: ProcessInfo.processInfo.environment, home: homeDirectory())
    }

    func run() -> Never {
        let lockPath = MessagesServicePolicy.lockPath(environment: ProcessInfo.processInfo.environment, home: homeDirectory())
        try? FileManager.default.createDirectory(atPath: (lockPath as NSString).deletingLastPathComponent, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let fd = open(lockPath, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        guard fd >= 0, flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            fputs("codecast computer: another messages service holds \(lockPath)\n", stderr)
            exit(0)
        }
        for sig in [SIGTERM, SIGINT, SIGHUP] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: queue)
            source.setEventHandler { [weak self] in self?.stop() }
            source.resume()
            signals.append(source)
        }
        fullDiskAccess = messagesArchiveReadable()
        log("starting; Full Disk Access \(fullDiskAccess == true ? "granted" : "not granted"); socket \(socketPath)")
        every(5) { [weak self] in self?.watchGrant() }
        start()
        dispatchMain()
    }

    private func every(_ seconds: TimeInterval, _ body: @escaping () -> Void) {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + seconds, repeating: seconds)
        timer.setEventHandler(handler: body)
        timer.resume()
        timers.append(timer)
    }

    private func log(_ line: String) {
        fputs("[messages-service] \(line)\n", stderr)
    }

    /// Someone other than our child answers on the socket.
    private func socketServedElsewhere() -> Bool {
        guard child == nil else { return false }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(socketPath.utf8)
        guard bytes.count < MemoryLayout.size(ofValue: addr.sun_path) else { return false }
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            raw.copyBytes(from: bytes)
            raw[bytes.count] = 0
        }
        let size = socklen_t(MemoryLayout<sockaddr_un>.size)
        return withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, size) == 0 }
        }
    }

    private func start() {
        guard !stopping, child == nil else { return }
        if socketServedElsewhere() {
            if !waitingOnOther { log("another process serves \(socketPath); waiting for it to stop") }
            waitingOnOther = true
            queue.asyncAfter(deadline: .now() + 30) { [weak self] in self?.start() }
            return
        }
        waitingOnOther = false
        let imsg: URL
        switch verifiedImsgURL() {
        case .success(let url): imsg = url
        case .failure(let why):
            // Not downloaded yet, or not ours: look again later, never run it.
            log("not starting imsg: \(why)")
            queue.asyncAfter(deadline: .now() + 30) { [weak self] in self?.start() }
            return
        }
        let process = Process()
        process.executableURL = imsg
        process.arguments = MessagesServicePolicy.serveArguments(socketPath: socketPath)
        process.environment = MessagesServicePolicy.childEnvironment(parent: ProcessInfo.processInfo.environment)
        // imsg serve exits when its stdin closes, its sign that the parent
        // died. This process is started with stdin on /dev/null, so the child
        // gets a pipe whose write end only this process holds.
        let stdin = Pipe()
        process.standardInput = stdin
        childStdin = stdin
        process.terminationHandler = { [weak self] ended in
            self?.queue.async { self?.ended(ended) }
        }
        do {
            try process.run()
        } catch {
            log("could not start imsg: \(error)")
            retry(afterRunOf: 0)
            return
        }
        child = process
        startedAt = Date()
        if let why = killUnlessVerified(process) {
            log("killed imsg right after its start: \(why)")
            return
        }
        log("imsg serve started (pid \(process.processIdentifier))")
    }

    private func ended(_ process: Process) {
        guard child === process else { return }
        child = nil
        childStdin = nil
        if stopping {
            exit(0)
        }
        log("imsg serve exited (\(process.terminationReason == .exit ? "status" : "signal") \(process.terminationStatus))")
        retry(afterRunOf: Date().timeIntervalSince(startedAt))
    }

    private func retry(afterRunOf uptime: TimeInterval) {
        let wait = backoff.delay(afterRunOf: uptime)
        queue.asyncAfter(deadline: .now() + wait) { [weak self] in self?.start() }
    }

    private func watchGrant() {
        let now = messagesArchiveReadable()
        let restart = MessagesServicePolicy.restartForGrant(previous: fullDiskAccess, current: now)
        fullDiskAccess = now
        guard restart else { return }
        log("Full Disk Access turned on; restarting imsg serve")
        backoff.reset()
        if let child, child.isRunning {
            child.terminate()
        } else {
            start()
        }
    }

    private func stop() {
        stopping = true
        guard let child, child.isRunning else { exit(0) }
        child.terminate()
        queue.asyncAfter(deadline: .now() + 5) {
            kill(child.processIdentifier, SIGKILL)
            exit(0)
        }
    }
}

/// The setup window: the System Settings pane, plus the one instruction the
/// human needs and a way to reach the helper the list wants dragged into it.
@MainActor
private final class PermissionRuntime: NSObject, NSApplicationDelegate {
    private let kinds: [PermissionKind]
    private var window: NSWindow?

    init(kinds: [PermissionKind]) {
        self.kinds = kinds
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        stack.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)

        let heading = NSTextField(labelWithString: "codecast computer needs \(kinds.map(\.title).joined(separator: " and "))")
        heading.font = .boldSystemFont(ofSize: 15)
        stack.addArrangedSubview(heading)

        for kind in kinds {
            let detail = NSTextField(wrappingLabelWithString: kind.instruction)
            detail.preferredMaxLayoutWidth = 420
            stack.addArrangedSubview(detail)
            if kind.actsOnOpen {
                kind.requestAndOpenSettings()
            } else {
                stack.addArrangedSubview(messagesRow(kind))
            }
        }
        if kinds.contains(where: { !$0.actsOnOpen }) {
            refreshMessagesStates()
            nonisolated(unsafe) weak var window = self
            let timer = Timer(timeInterval: 2, repeats: true) { _ in
                MainActor.assumeIsolated { window?.refreshMessagesStates() }
            }
            RunLoop.main.add(timer, forMode: .common)
        }

        let reveal = NSButton(title: "Reveal codecast computer in Finder", target: self, action: #selector(revealHelper))
        stack.addArrangedSubview(reveal)

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 460, height: 220),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "codecast computer"
        window.contentView = stack
        // The Messages rows make the window taller than the fixed frame.
        window.setContentSize(NSSize(width: max(460, stack.fittingSize.width), height: max(220, stack.fittingSize.height)))
        window.center()
        window.makeKeyAndOrderFront(nil)
        self.window = window
        NSApp.activate(ignoringOtherApps: true)
    }

    // The setup window is all this process is: closing it ends the process,
    // which otherwise stayed in the Dock with no window and no menu.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    @objc private func revealHelper() {
        NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
    }

    private var fullDiskAccessState: NSTextField?
    private var automationState: NSTextField?
    private var automationButton: NSButton?

    private func messagesRow(_ kind: PermissionKind) -> NSView {
        let row = NSStackView()
        row.orientation = .horizontal
        row.spacing = 10
        let state = NSTextField(labelWithString: "")
        state.textColor = .secondaryLabelColor
        switch kind {
        case .fullDiskAccess:
            row.addArrangedSubview(NSButton(title: "Open Full Disk Access settings", target: self, action: #selector(openFullDiskAccess)))
            fullDiskAccessState = state
        default:
            let button = NSButton(title: "Allow codecast to control Messages", target: self, action: #selector(requestAutomation))
            row.addArrangedSubview(button)
            automationButton = button
            automationState = state
        }
        row.addArrangedSubview(state)
        return row
    }

    private func refreshMessagesStates() {
        fullDiskAccessState?.stringValue = messagesArchiveReadable() ? "Granted" : "Not granted"
        if automationButton?.isEnabled != false {
            automationState?.stringValue = messagesAutomationState().capitalizedFirst
        }
    }

    @objc private func openFullDiskAccess() {
        openSystemSettings(PermissionKind.fullDiskAccess.settingsURL)
    }

    /// The one Apple event that raises the Automation prompt, sent by the
    /// downloaded imsg as this helper's child, so the prompt and the grant name
    /// codecast computer. Only this button runs it.
    @objc private func requestAutomation() {
        let imsg: URL
        switch verifiedImsgURL() {
        case .success(let url): imsg = url
        case .failure(let why):
            automationState?.stringValue = "Could not ask: \(why)"
            return
        }
        let process = Process()
        process.executableURL = imsg
        process.arguments = ["permissions", "--request", "automation", "--client", MessagesServicePolicy.client]
        process.environment = MessagesServicePolicy.childEnvironment(parent: ProcessInfo.processInfo.environment)
        process.standardOutput = FileHandle.nullDevice
        nonisolated(unsafe) weak var window = self
        process.terminationHandler = { _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    window?.automationButton?.isEnabled = true
                    window?.refreshMessagesStates()
                }
            }
        }
        do {
            automationButton?.isEnabled = false
            automationState?.stringValue = "Answer the prompt from macOS"
            try process.run()
            if let why = killUnlessVerified(process) {
                automationState?.stringValue = "Could not ask: \(why)"
            }
        } catch {
            automationButton?.isEnabled = true
            automationState?.stringValue = "Could not ask: imsg would not start"
        }
    }
}

private extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}

@MainActor
private func runAgent(socketPath: String, token: String) {
    let app = NSApplication.shared
    let delegate = AgentRuntime(socketPath: socketPath, token: token)
    app.delegate = delegate
    app.run()
}

@MainActor
private func runPermissionSetup(kinds: [PermissionKind]) {
    let app = NSApplication.shared
    let delegate = PermissionRuntime(kinds: kinds)
    app.delegate = delegate
    // Setup must foreground reliably; the long lived agent stays accessory only.
    app.setActivationPolicy(.regular)
    app.run()
}

private func writePermissionStatus(to path: String) {
    let snapshot = permissionStatusSnapshotSettled()
    let accessibility = snapshot.accessibilityGranted ? "granted" : "not-granted"
    let screenshots = snapshot.screenshotsGranted ? "granted" : "not-granted"
    let text = #"{"accessibility":"\#(accessibility)","screenshots":"\#(screenshots)"}"#
    do {
        // 0600, not the umask's 0644: this says what this Mac has granted and
        // it belongs to the user who asked for it (ct-49615).
        try PrivateFileWrite.write(text, to: path)
    } catch {
        fputs("failed to write the permission status: \(error)\n", stderr)
        exit(1)
    }
}

let arguments = Array(CommandLine.arguments.dropFirst())
switch arguments.first {
case "--agent":
    guard arguments.count >= 2 else {
        fputs("usage: codecast-computer --agent <socket-path> --token-file <token-path>\n", stderr)
        exit(2)
    }
    let token = arguments.firstIndex(of: "--token-file").flatMap { index -> String? in
        let valueIndex = index + 1
        guard valueIndex < arguments.count else { return nil }
        return try? String(contentsOfFile: arguments[valueIndex], encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
    guard let token, !token.isEmpty else {
        fputs("codecast-computer --agent requires a non-empty --token-file\n", stderr)
        exit(2)
    }
    AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), AppResponsiveness.readSeconds)
    runAgent(socketPath: arguments[1], token: token)
case "--permissions":
    // `--messages` adds the two Messages rows; the CLI passes it only when
    // Messages is on for this Mac.
    runPermissionSetup(kinds: [.accessibility, .screenshots] + (arguments.contains("--messages") ? PermissionKind.messages : []))
case "--permission":
    if arguments.dropFirst().first == "messages" {
        runPermissionSetup(kinds: PermissionKind.messages)
        exit(0)
    }
    guard let kind = PermissionKind.parse(arguments.dropFirst().first) else {
        fputs("--permission must be \"accessibility\", \"screenshots\" or \"messages\"\n", stderr)
        exit(2)
    }
    runPermissionSetup(kinds: [kind])
case "--messages-service":
    MessagesServiceRuntime().run()
case "--permission-status-file":
    guard arguments.count >= 2 else {
        fputs("usage: codecast-computer --permission-status-file <path>\n", stderr)
        exit(2)
    }
    writePermissionStatus(to: arguments[1])
default:
    fputs("the codecast computer helper is launched by `cast computer`, not by hand\n", stderr)
    exit(13)
}
