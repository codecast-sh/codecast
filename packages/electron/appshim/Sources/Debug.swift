import Cocoa
import WebKit

/// Spike and test aid, off unless the shim is launched with
/// CODECAST_APPSHIM_DEBUG_DIR (`open --env`). SIGUSR1 toggles the tray popover;
/// SIGUSR2 writes PNGs of the app's own surfaces (window page, status button,
/// popover page, the window's native frame, and each of its windows as the
/// screen shows it) and menu.txt into that directory; SIGINFO picks the app menu's "Uninstall"
/// item, as a click would. Drawing its own views needs no Screen Recording
/// grant, which a test runner usually lacks. At launch it writes the menu's
/// titles to menu.txt there, since the menu bar is outside a window's
/// accessibility tree.
extension AppDelegate {
    func installDebugSignals() {
        guard let dir = ProcessInfo.processInfo.environment["CODECAST_APPSHIM_DEBUG_DIR"] else { return }
        let out = URL(fileURLWithPath: dir)
        for (sig, handler) in [(SIGUSR1, { [weak self] in self?.debugToggleTray() }),
                               (SIGUSR2, { [weak self] in self?.debugSnapshot(into: out) }),
                               (SIGINFO, { [weak self] in self?.debugPickMenu("Uninstall") })] as [(Int32, () -> Void)] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler(handler: handler)
            source.resume()
            debugSources.append(source)
        }
        shimLog("debug signals on, snapshots to \(dir)")
        debugWriteMenu(into: out)
        // A burst of the window as the screen shows it, to catch what draws before the page paints.
        if ProcessInfo.processInfo.environment["CODECAST_APPSHIM_DEBUG_LAUNCH_FRAMES"] != nil {
            for i in 0..<24 {
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(i * 60)) { [weak self] in
                    self?.debugCaptureOwnWindows(into: out, prefix: String(format: "launch-%02d", i))
                }
            }
        }
    }

    /// Each on-screen window of this process (the app window, the tray
    /// popover, the About panel, an alert) as the screen shows it, into
    /// `<prefix>-<n>.png`. A process may capture its own windows without the
    /// Screen Recording grant.
    func debugCaptureOwnWindows(into dir: URL, prefix: String) {
        let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
        var n = 0
        for info in infos where (info[kCGWindowOwnerPID as String] as? Int32) == getpid() {
            guard let id = info[kCGWindowNumber as String] as? CGWindowID,
                  (info[kCGWindowLayer as String] as? Int ?? 0) < 25,
                  let image = CGWindowListCreateImage(.null, .optionIncludingWindow, id, [.boundsIgnoreFraming, .bestResolution]),
                  image.width > 4, image.height > 4 else { continue }
            let rep = NSBitmapImageRep(cgImage: image)
            let name = "\(prefix)-\(n).png"
            try? rep.representation(using: .png, properties: [:])?.write(to: dir.appendingPathComponent(name))
            let bounds = info[kCGWindowBounds as String] as? [String: Any] ?? [:]
            shimLog("captured \(name) \(info[kCGWindowName as String] as? String ?? "") \(bounds)")
            n += 1
        }
    }

    /// The menu bar's titles, one item per line, into menu.txt. AppKit adds
    /// items of its own after launch, so each snapshot writes it again.
    private func debugWriteMenu(into dir: URL) {
        let titles = (NSApp.mainMenu?.items ?? []).flatMap { top in
            [top.title] + (top.submenu?.items ?? []).map { "  " + ($0.isSeparatorItem ? "---" : $0.title) }
        }
        try? titles.joined(separator: "\n").write(to: dir.appendingPathComponent("menu.txt"), atomically: true, encoding: .utf8)
    }

    private func debugPickMenu(_ prefix: String) {
        for top in NSApp.mainMenu?.items ?? [] {
            for item in top.submenu?.items ?? [] where item.title.hasPrefix(prefix) {
                if let action = item.action { NSApp.sendAction(action, to: item.target, from: item) }
                return
            }
        }
    }

    private func debugToggleTray() {
        if let button = statusItem?.button { toggleTray(button) }
    }

    private func debugSnapshot(into dir: URL) {
        debugWriteMenu(into: dir)
        func write(_ image: NSImage?, _ name: String) {
            guard let tiff = image?.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]) else { return }
            try? png.write(to: dir.appendingPathComponent("\(name).png"))
            shimLog("snapshot \(name)")
        }
        webView.takeSnapshot(with: nil) { image, _ in write(image, "window") }
        // The window's native views (title bar, status overlay, drag strip); the page draws blank here.
        if let frameView = window.contentView?.superview,
           let rep = frameView.bitmapImageRepForCachingDisplay(in: frameView.bounds) {
            frameView.cacheDisplay(in: frameView.bounds, to: rep)
            let image = NSImage(size: frameView.bounds.size)
            image.addRepresentation(rep)
            write(image, "window-frame")
        }
        trayWebView?.takeSnapshot(with: nil) { image, _ in write(image, "tray-popover") }
        debugCaptureOwnWindows(into: dir, prefix: "screen")
        if let button = statusItem?.button, let rep = button.bitmapImageRepForCachingDisplay(in: button.bounds) {
            button.cacheDisplay(in: button.bounds, to: rep)
            let image = NSImage(size: button.bounds.size)
            image.addRepresentation(rep)
            write(image, "status-item")
            shimLog("status item frame \(button.window?.frame ?? .zero)")
        }
    }
}
