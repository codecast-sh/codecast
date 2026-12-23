// What the app does while one open is under way, when the app lock is on.
//
// The lock screen is drawn under a presented screen, so a viewer that appears
// while the app is locked or has been in the background would sit in front of
// it. Two rules keep that from happening, for the whole open, download included:
// an app that reaches the background ends the open as cancelled, and a document
// that arrives while the app is only inactive (the Face ID sheet, Control
// Center) waits for the app to be active again instead of being shown at once.

import UIKit

final class FileViewerWatch {
    private let lock = NSLock()
    private var away = false
    private var waiting: ((Bool) -> Void)?
    private var tokens: [NSObjectProtocol] = []
    private let onBackground: () -> Void

    /// `onBackground` runs on the main queue each time the app enters the background.
    init(onBackground: @escaping () -> Void) {
        self.onBackground = onBackground
        let center = NotificationCenter.default
        tokens.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.entered()
        })
        tokens.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.became()
        })
    }

    deinit { stop() }

    func stop() {
        for token in tokens { NotificationCenter.default.removeObserver(token) }
        tokens = []
    }

    /// Runs `run(true)` when the app is active and has not been in the background since the open began,
    /// at once or at the next activation. `run(false)` when it was in the background, or when `release()` is called.
    @MainActor
    func whenActive(_ run: @escaping (Bool) -> Void) {
        lock.lock()
        let wasAway = away
        lock.unlock()
        if wasAway { return run(false) }
        if UIApplication.shared.applicationState == .active { return run(true) }
        lock.lock(); waiting = run; lock.unlock()
    }

    /// Answers a document that is waiting for the app to be active with "no".
    func release() {
        lock.lock(); let run = waiting; waiting = nil; lock.unlock()
        run?(false)
    }

    private func entered() {
        lock.lock(); away = true; let run = waiting; waiting = nil; lock.unlock()
        onBackground()
        run?(false)
    }

    private func became() {
        lock.lock(); let run = waiting; waiting = nil; lock.unlock()
        run?(true)
    }
}
