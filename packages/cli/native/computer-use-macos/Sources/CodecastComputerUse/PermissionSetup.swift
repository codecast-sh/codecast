import AppKit
import ApplicationServices
import CodecastComputerUseCore
import CoreGraphics
import Foundation
import SwiftUI

/// One grant the setup window walks the person through.
enum PermissionKind: Hashable {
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
        case .automation: return "Control Messages"
        }
    }

    var purpose: String {
        switch self {
        case .accessibility: return "Read windows and click, type and scroll in them"
        case .screenshots: return "See what is on screen"
        case .fullDiskAccess: return "Read your Messages history"
        case .automation: return "Send a message after you confirm it"
        }
    }

    var symbol: String {
        switch self {
        case .accessibility: return "hand.point.up.left.fill"
        case .screenshots: return "rectangle.dashed.badge.record"
        case .fullDiskAccess: return "message.fill"
        case .automation: return "paperplane.fill"
        }
    }

    var tint: Color {
        switch self {
        case .accessibility: return .blue
        case .screenshots: return .purple
        case .fullDiskAccess: return .green
        case .automation: return .cyan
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

    /// The grants whose System Settings list wants the helper dragged into it
    /// when it is not there yet. Automation lists the helper itself once asked.
    var listsByDrag: Bool { self != .automation }

    /// Accessibility and Screen Recording open their pane without a press, one
    /// after the other. The Messages rows act only on their own button.
    var actsOnOpen: Bool {
        self == .accessibility || self == .screenshots
    }
}

enum PermissionStepState: Equatable {
    case on
    case off
    /// Automation was refused once; only its toggle in System Settings turns it on.
    case refused
    /// The macOS prompt is up.
    case asking
    case failed(String)
}

/// Automation for Messages, asked of the OS with no prompt.
func messagesAutomationState() -> PermissionStepState {
    let target = NSAppleEventDescriptor(bundleIdentifier: "com.apple.MobileSMS")
    let status = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, false)
    switch status {
    case noErr: return .on
    case OSStatus(errAEEventNotPermitted): return .refused
    // Not asked yet, or Messages is not running so the OS cannot say: the
    // button asks, which opens Messages.
    default: return .off
    }
}

@MainActor
@Observable
final class PermissionSetupModel {
    let kinds: [PermissionKind]
    private(set) var states: [PermissionKind: PermissionStepState] = [:]
    /// The step whose System Settings pane this window opened last.
    private(set) var active: PermissionKind?
    /// Everything was already on when the window opened.
    private(set) var startedDone = false
    var onDone: (() -> Void)?
    var onOpenedSettings: (() -> Void)?

    private var screenProbeRunning = false
    private var lastScreenProbe = Date.distantPast

    init(kinds: [PermissionKind]) {
        self.kinds = kinds
        for kind in kinds { states[kind] = .off }
        refresh()
        startedDone = allOn
    }

    var allOn: Bool { kinds.allSatisfy { states[$0] == .on } }
    var onCount: Int { kinds.filter { states[$0] == .on }.count }
    /// The first step not on yet: the one the window points at.
    var next: PermissionKind? { kinds.first { states[$0] != .on } }

    var title: String {
        if allOn { return "All set" }
        if kinds == PermissionKind.messages { return "Connect Messages" }
        if kinds.count == 1, let only = kinds.first { return "Turn on \(only.title)" }
        if kinds.allSatisfy(\.actsOnOpen) { return "Let your agents use this Mac" }
        return "Set up codecast computer"
    }

    func start() {
        if let first = next, first.actsOnOpen { turnOn(first) }
    }

    func refresh() {
        let before = allOn
        for kind in kinds {
            let previous = states[kind] ?? .off
            switch kind {
            case .accessibility:
                states[kind] = AXIsProcessTrusted() ? .on : .off
            case .screenshots:
                if CGPreflightScreenCaptureAccess() { states[kind] = .on } else { probeScreenInFreshProcess() }
            case .fullDiskAccess:
                states[kind] = messagesArchiveReadable() ? .on : .off
            case .automation:
                if previous == .asking { continue }
                if case .failed = previous, messagesAutomationState() != .on { continue }
                states[kind] = messagesAutomationState()
            }
            if previous != .on, states[kind] == .on, active == kind { advance(from: kind) }
        }
        if !before, allOn {
            active = nil
            onDone?()
        }
    }

    /// A process keeps the Screen Recording answer it first read, so a grant
    /// made while this window is open shows only to a fresh process.
    private func probeScreenInFreshProcess() {
        guard !screenProbeRunning, Date().timeIntervalSince(lastScreenProbe) > 2,
              let executable = Bundle.main.executableURL else { return }
        screenProbeRunning = true
        lastScreenProbe = Date()
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("codecast-computer-status-\(UUID().uuidString).json")
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let process = Process()
            process.executableURL = executable
            process.arguments = ["--permission-status-file", file.path]
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            var granted = false
            if (try? process.run()) != nil {
                process.waitUntilExit()
                let text = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
                granted = text.contains(#""screenshots":"granted""#)
            }
            try? FileManager.default.removeItem(at: file)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.screenProbeRunning = false
                    guard granted, self.states[.screenshots] != .on else { return }
                    self.states[.screenshots] = .on
                    if self.active == .screenshots { self.advance(from: .screenshots) }
                    if self.allOn { self.active = nil; self.onDone?() }
                }
            }
        }
    }

    /// The step the person was on just turned on: open the next one that
    /// opens by itself, so the walk through System Settings never stalls.
    private func advance(from kind: PermissionKind) {
        guard let following = next else { return }
        if following.actsOnOpen, kind.actsOnOpen {
            turnOn(following)
        } else {
            active = nil
        }
    }

    func turnOn(_ kind: PermissionKind) {
        switch kind {
        case .automation where states[kind] == .refused:
            openPane(kind)
        case .automation:
            requestAutomation()
        case .screenshots:
            _ = CGRequestScreenCaptureAccess()
            openPane(kind)
        default:
            openPane(kind)
        }
    }

    private func openPane(_ kind: PermissionKind) {
        active = kind
        openSystemSettings(kind.settingsURL)
        onOpenedSettings?()
    }

    /// The one Apple event that raises the Automation prompt, sent by the
    /// downloaded imsg as this helper's child, so the prompt and the grant name
    /// codecast computer. Only this button runs it.
    private func requestAutomation() {
        let imsg: URL
        switch verifiedImsgURL() {
        case .success(let url): imsg = url
        case .failure(let why):
            states[.automation] = .failed("Could not ask: \(why)")
            return
        }
        let process = Process()
        process.executableURL = imsg
        process.arguments = ["permissions", "--request", "automation", "--client", MessagesServicePolicy.client]
        process.environment = MessagesServicePolicy.childEnvironment(parent: ProcessInfo.processInfo.environment)
        process.standardOutput = FileHandle.nullDevice
        process.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self else { return }
                    // A rejected imsg was killed: keep the reason on screen.
                    if case .failed = self.states[.automation] { return }
                    self.states[.automation] = messagesAutomationState()
                    self.refresh()
                }
            }
        }
        do {
            active = .automation
            states[.automation] = .asking
            try process.run()
            if let why = killUnlessVerified(process) {
                states[.automation] = .failed("Could not ask: \(why)")
            }
        } catch {
            states[.automation] = .failed("Could not ask: imsg would not start")
        }
    }
}

// MARK: - Views

struct PermissionSetupView: View {
    @Bindable var model: PermissionSetupModel
    let close: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            header
            VStack(spacing: 10) {
                ForEach(model.kinds, id: \.self) { kind in
                    PermissionStepCard(
                        kind: kind,
                        state: model.states[kind] ?? .off,
                        isNext: model.next == kind,
                        isActive: model.active == kind,
                        turnOn: { model.turnOn(kind) }
                    )
                }
            }
            if model.allOn {
                HStack {
                    Spacer()
                    Button("Done", action: close)
                        .keyboardShortcut(.defaultAction)
                        .controlSize(.large)
                }
            }
        }
        .padding(.horizontal, 22)
        .padding(.top, 6)
        .padding(.bottom, 22)
        .frame(width: 500)
        .animation(.spring(duration: 0.35, bounce: 0.15), value: model.states)
        .animation(.spring(duration: 0.35, bounce: 0.15), value: model.active)
    }

    private var header: some View {
        HStack(spacing: 14) {
            ZStack(alignment: .bottomTrailing) {
                Image(nsImage: helperIcon())
                    .resizable()
                    .frame(width: 52, height: 52)
                if model.allOn {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 20))
                        .foregroundStyle(.white, .green)
                        .background(Circle().fill(.background).padding(2))
                        .offset(x: 4, y: 4)
                        .transition(.scale.combined(with: .opacity))
                }
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(model.title)
                    .font(.system(size: 18, weight: .semibold))
                    .contentTransition(.opacity)
                ProgressPips(total: model.kinds.count, on: model.onCount)
            }
            Spacer(minLength: 0)
        }
    }
}

private struct ProgressPips: View {
    let total: Int
    let on: Int

    var body: some View {
        HStack(spacing: 8) {
            HStack(spacing: 4) {
                ForEach(0..<total, id: \.self) { index in
                    Capsule()
                        .fill(index < on ? AnyShapeStyle(.green) : AnyShapeStyle(.quaternary))
                        .frame(width: 18, height: 5)
                }
            }
            Text("\(on) of \(total) on")
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
                .monospacedDigit()
        }
    }
}

private struct PermissionStepCard: View {
    let kind: PermissionKind
    let state: PermissionStepState
    let isNext: Bool
    let isActive: Bool
    let turnOn: () -> Void

    private var showsDragTile: Bool {
        isActive && kind.listsByDrag && state != .on
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(kind.tint.gradient)
                    .frame(width: 34, height: 34)
                    .overlay(
                        Image(systemName: kind.symbol)
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(.white)
                    )
                    .saturation(state == .on ? 0.35 : 1)
                VStack(alignment: .leading, spacing: 2) {
                    Text(kind.title)
                        .font(.system(size: 13, weight: .semibold))
                    Text(subtitle)
                        .font(.system(size: 12))
                        .foregroundStyle(isFailure ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                status
            }
            if showsDragTile {
                DragHelperTile(kind: kind)
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(.background.secondary)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(isActive && state != .on ? Color.accentColor.opacity(0.7) : Color.primary.opacity(0.08), lineWidth: isActive && state != .on ? 1.5 : 1)
        )
    }

    private var isFailure: Bool {
        if case .failed = state { return true }
        return false
    }

    private var subtitle: String {
        switch state {
        case .refused: return "Turned off. Under codecast computer, switch on Messages"
        case .failed(let why): return why
        default: return kind.purpose
        }
    }

    @ViewBuilder
    private var status: some View {
        switch state {
        case .on:
            Label("On", systemImage: "checkmark.circle.fill")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(.green)
                .transition(.scale(scale: 0.8).combined(with: .opacity))
        case .asking:
            HStack(spacing: 6) {
                ProgressView().controlSize(.small)
                Text("Answer the prompt")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            }
        case .refused:
            Button("Open Settings", action: turnOn)
                .controlSize(.regular)
        case .off, .failed:
            if isNext {
                Button(isActive ? "Show Settings" : "Turn On", action: turnOn)
                    .buttonStyle(.borderedProminent)
                    .controlSize(.regular)
            } else {
                Button("Turn On", action: turnOn)
                    .controlSize(.regular)
            }
        }
    }
}

/// The helper itself, draggable straight into the System Settings list, so
/// nobody has to go find it in Finder.
private struct DragHelperTile: View {
    let kind: PermissionKind
    @State private var hovering = false

    var body: some View {
        HStack(spacing: 12) {
            HStack(spacing: 8) {
                Image(nsImage: helperIcon())
                    .resizable()
                    .frame(width: 28, height: 28)
                Text("codecast computer")
                    .font(.system(size: 12, weight: .medium))
            }
            .padding(.vertical, 6)
            .padding(.horizontal, 10)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(.background)
                    .shadow(color: .black.opacity(hovering ? 0.25 : 0.12), radius: hovering ? 6 : 3, y: 1)
            )
            .scaleEffect(hovering ? 1.03 : 1)
            .onHover { inside in
                hovering = inside
                if inside { NSCursor.openHand.push() } else { NSCursor.pop() }
            }
            .onDrag {
                NSItemProvider(object: Bundle.main.bundleURL as NSURL)
            } preview: {
                Image(nsImage: helperIcon()).resizable().frame(width: 48, height: 48)
            }
            .help("Drag into the \(kind.title) list in System Settings")

            VStack(alignment: .leading, spacing: 2) {
                Text("Drag into the list, then switch it on")
                    .font(.system(size: 12, weight: .medium))
                    .fixedSize(horizontal: false, vertical: true)
                Button("Show in Finder") {
                    NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
                }
                .buttonStyle(.link)
                .font(.system(size: 11))
            }
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                .foregroundStyle(.tertiary)
        )
    }
}

/// The bundle's own icon file, in its colors; macOS tints the icon it hands
/// out for a bundle to match the Dock's icon style.
@MainActor
private func helperIcon() -> NSImage {
    Bundle.main.image(forResource: "AppIcon") ?? NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath)
}

// MARK: - Window

/// The setup window is all this process is: it lists each grant with its live
/// state, opens each System Settings pane in turn, floats beside System
/// Settings while the person works there, and closes itself once all are on.
@MainActor
final class PermissionSetupDelegate: NSObject, NSApplicationDelegate {
    private let model: PermissionSetupModel
    private var window: NSWindow?
    private var timer: Timer?

    init(kinds: [PermissionKind]) {
        model = PermissionSetupModel(kinds: kinds)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 500, height: 300),
            styleMask: [.titled, .closable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "codecast computer"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        let hosting = NSHostingController(rootView: PermissionSetupView(model: model, close: { [weak window] in window?.close() }))
        // The window follows the view's height as rows open and close.
        hosting.sizingOptions = [.preferredContentSize]
        window.contentViewController = hosting
        window.center()
        window.makeKeyAndOrderFront(nil)
        self.window = window
        NSApp.activate(ignoringOtherApps: true)

        model.onOpenedSettings = { [weak self] in self?.floatBesideSettings() }
        model.onDone = { [weak self] in self?.finish() }
        model.start()

        nonisolated(unsafe) weak var delegate = self
        let timer = Timer(timeInterval: 1, repeats: true) { _ in
            MainActor.assumeIsolated { delegate?.model.refresh() }
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    /// Everything turned on while this window was open: show it, then go.
    private func finish() {
        window?.level = .normal
        guard !model.startedDone else { return }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
            self?.window?.close()
        }
    }

    /// Keep the window above System Settings and beside its window, so the
    /// tile to drag sits next to the list it goes into.
    private func floatBesideSettings() {
        window?.level = .floating
        // A cold System Settings takes a few seconds to put its window up.
        for delay in [0.6, 1.5, 3.5] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                self?.placeBesideSettings()
            }
        }
    }

    private func placeBesideSettings() {
        guard let window, let settings = systemSettingsFrame(), let screen = NSScreen.screens.first(where: { $0.frame.intersects(settings) }) ?? NSScreen.main else { return }
        let visible = screen.visibleFrame
        let size = window.frame.size
        let gap: CGFloat = 14
        let top = min(settings.maxY, visible.maxY)
        var origin: NSPoint
        if settings.maxX + gap + size.width <= visible.maxX {
            origin = NSPoint(x: settings.maxX + gap, y: top - size.height)
        } else if settings.minX - gap - size.width >= visible.minX {
            origin = NSPoint(x: settings.minX - gap - size.width, y: top - size.height)
        } else {
            return
        }
        origin.y = max(origin.y, visible.minY)
        window.setFrameOrigin(origin)
    }
}

/// System Settings' frontmost window, in AppKit screen coordinates. Window
/// bounds need no grant; only window titles do.
@MainActor
private func systemSettingsFrame() -> NSRect? {
    let pids = Set(NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.systempreferences").map(\.processIdentifier))
    guard !pids.isEmpty,
          let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
          let primaryHeight = NSScreen.screens.first?.frame.height else { return nil }
    for info in infos {
        guard let pid = info[kCGWindowOwnerPID as String] as? pid_t, pids.contains(pid),
              (info[kCGWindowLayer as String] as? Int) == 0,
              let bounds = info[kCGWindowBounds as String] as? [String: CGFloat],
              let x = bounds["X"], let y = bounds["Y"], let w = bounds["Width"], let h = bounds["Height"],
              w > 200, h > 200 else { continue }
        return NSRect(x: x, y: primaryHeight - y - h, width: w, height: h)
    }
    return nil
}
