// JS face of the file viewer (modules/codecast-file-viewer/index.ts).
//
// open downloads one file in a session of its own, keeps it in a folder of its
// own, shows it in Quick Look, and answers when the viewer is closed or the
// attempt failed. It never rejects: the answer says which. One open at a time.
//
// cancel stops the download and nothing else: from the moment the viewer is
// handed to UIKit the person alone closes it (Done, a swipe down), and a card
// that scrolls away or unmounts does not take the document with it. With the
// app lock on, an open also ends when the app reaches the background and waits
// out an inactive moment before showing (FileViewerWatch).

import ExpoModulesCore
import Foundation
import UIKit

/// One open, from the call to the answer.
private final class OpenState {
    let id: String
    let folder: URL
    let resolve: ([String: Any]) -> Void
    var download: FileViewerDownload?
    var watch: FileViewerWatch?
    /// Set once the viewer is handed to UIKit; cancel reaches nothing after that.
    var presenting = false
    var cancelled = false

    init(id: String, folder: URL, resolve: @escaping ([String: Any]) -> Void) {
        self.id = id
        self.folder = folder
        self.resolve = resolve
    }
}

public class CodecastFileViewerModule: Module {
    private static let lock = NSLock()
    private static var active: OpenState?

    public func definition() -> ModuleDefinition {
        Name("CodecastFileViewer")

        /// Whether this binary can show a file in Quick Look.
        Function("support") { () -> Bool in true }

        /// Options: id, url, headers, fileName (already safe), title, maxBytes,
        /// expectedSize (0 when unknown), timeoutMs, privacyCover (the app lock is on).
        AsyncFunction("open") { (options: [String: Any], promise: Promise) in
            let id = options["id"] as? String ?? ""
            let reply: ([String: Any]) -> Void = { promise.resolve($0) }
            guard let text = options["url"] as? String, let url = URL(string: text), !id.isEmpty,
                  let name = options["fileName"] as? String else { return reply(Self.failed("error")) }
            let headers = (options["headers"] as? [String: String]) ?? [:]
            let maxBytes = Int64((options["maxBytes"] as? Double) ?? 25_000_000)
            let expected = Int64((options["expectedSize"] as? Double) ?? 0)
            let timeout = ((options["timeoutMs"] as? Double) ?? 30_000) / 1000
            let title = (options["title"] as? String) ?? name
            let privacy = (options["privacyCover"] as? Bool) ?? false

            if Self.isBusy() { return reply(Self.failed("busy")) }
            guard let (folder, target) = FileViewerFiles.prepare(name: name) else { return reply(Self.failed("error")) }
            let state = OpenState(id: id, folder: folder, resolve: reply)
            Self.lock.lock()
            if Self.active != nil {
                Self.lock.unlock()
                FileViewerFiles.remove(folder)
                return reply(Self.failed("busy"))
            }
            Self.active = state
            Self.lock.unlock()

            if privacy {
                state.watch = FileViewerWatch { [weak state] in
                    if let state { Self.abort(state) }
                }
            }
            state.download = FileViewerDownload(
                request: FileViewerRequest(url: url, headers: headers, maxBytes: maxBytes, expectedSize: expected > 0 ? expected : nil, timeout: timeout),
                destination: target
            ) { result in
                switch result {
                case .failure(let reason):
                    Self.finish(state, Self.failed(reason.rawValue))
                case .success(let file):
                    Task { @MainActor in Self.arrived(state, file: file, title: title, privacy: privacy) }
                }
            }
            state.download?.start()
        }

        /// Stops the download `id` started. Nothing else: an open viewer stays until the person closes it.
        Function("cancel") { (id: String) in
            Self.lock.lock()
            let current = Self.active
            Self.lock.unlock()
            guard let current, current.id == id else { return }
            Self.abort(current)
        }

        /// Deletes what an earlier run left behind; how many folders went.
        Function("sweep") { () -> Int in FileViewerFiles.sweep() }
    }

    private static func isBusy() -> Bool {
        lock.lock(); defer { lock.unlock() }
        return active != nil
    }

    /// The file is here: check it, then show it.
    @MainActor
    private static func arrived(_ state: OpenState, file: URL, title: String, privacy: Bool) {
        if isCancelled(state) { return finish(state, failed("cancelled")) }
        if let problem = FileViewerSniff.problem(file: file) { return finish(state, failed(problem.rawValue)) }
        guard FileViewerPresenter.canPreview(file) else { return finish(state, failed("unsupported")) }
        guard let watch = state.watch else { return show(state, file: file, title: title, privacy: privacy) }
        // The app lock is on: not while the app is in the background, and not before it is active again.
        watch.whenActive { allowed in
            Task { @MainActor in
                if allowed { show(state, file: file, title: title, privacy: privacy) } else { finish(state, failed("cancelled")) }
            }
        }
    }

    @MainActor
    private static func show(_ state: OpenState, file: URL, title: String, privacy: Bool) {
        lock.lock()
        let stopped = state.cancelled || active !== state
        if !stopped { state.presenting = true }
        lock.unlock()
        if stopped { return finish(state, failed("cancelled")) }
        FileViewerPresenter.present(file, title: title, privacy: privacy, onClose: {
            finish(state, ["status": "closed"])
        }, onFailure: {
            finish(state, failed("error"))
        })
    }

    /// Ends the download of `state`, up to the moment the viewer is presented.
    private static func abort(_ state: OpenState) {
        lock.lock()
        guard active === state, !state.presenting else { lock.unlock(); return }
        state.cancelled = true
        let download = state.download
        let watch = state.watch
        lock.unlock()
        download?.cancel()
        // A document that was waiting for the app to be active is not coming.
        watch?.release()
    }

    private static func isCancelled(_ state: OpenState) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return state.cancelled
    }

    /// Ends the open: its folder goes, and its answer is handed back once.
    private static func finish(_ state: OpenState, _ answer: [String: Any]) {
        lock.lock()
        guard active === state else { lock.unlock(); return }
        active = nil
        lock.unlock()
        state.watch?.stop()
        state.watch = nil
        state.download = nil
        FileViewerFiles.remove(state.folder)
        state.resolve(answer)
    }

    private static func failed(_ reason: String) -> [String: Any] {
        ["status": "failed", "reason": reason]
    }
}
