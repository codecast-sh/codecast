// JS face of the file viewer (modules/codecast-file-viewer/index.ts).
//
// open downloads one file in a session of its own, keeps it in a folder of its
// own, shows it in Quick Look, and answers when the viewer is closed or the
// attempt failed. It never rejects: the answer says which. One open at a time.

import ExpoModulesCore
import Foundation
import UIKit

public class CodecastFileViewerModule: Module {
    private static let lock = NSLock()
    private static var active: (id: String, download: FileViewerDownload?, folder: URL, resolve: ([String: Any]) -> Void)?
    private static var cancelled = Set<String>()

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

            Self.lock.lock()
            if Self.active != nil { Self.lock.unlock(); return reply(Self.failed("busy")) }
            Self.lock.unlock()

            guard let folder = try? FileViewerFiles.makeFolder(), let target = FileViewerFiles.destination(folder: folder, name: name) else {
                return reply(Self.failed("error"))
            }
            let download = FileViewerDownload(
                request: FileViewerRequest(url: url, headers: headers, maxBytes: maxBytes, expectedSize: expected > 0 ? expected : nil, timeout: timeout),
                destination: target
            ) { result in
                switch result {
                case .failure(let reason):
                    Self.end(id: id)?(Self.failed(reason.rawValue))
                case .success(let file):
                    Task { @MainActor in
                        if Self.wasCancelled(id) {
                            Self.end(id: id)?(Self.failed("cancelled"))
                            return
                        }
                        if let problem = FileViewerSniff.problem(file: file) {
                            Self.end(id: id)?(Self.failed(problem.rawValue))
                            return
                        }
                        // A locked app that was put away while this downloaded shows nothing on return.
                        if privacy && UIApplication.shared.applicationState != .active {
                            Self.end(id: id)?(Self.failed("cancelled"))
                            return
                        }
                        guard FileViewerPresenter.canPreview(file) else {
                            Self.end(id: id)?(Self.failed("unsupported"))
                            return
                        }
                        let shown = FileViewerPresenter.present(file, title: title, privacy: privacy) {
                            Self.end(id: id)?(["status": "closed"])
                        }
                        if !shown { Self.end(id: id)?(Self.failed("error")) }
                    }
                }
            }
            Self.lock.lock()
            Self.active = (id, download, folder, reply)
            Self.lock.unlock()
            download.start()
        }

        /// Stops what `id` started: the download, or the viewer if it is already open.
        Function("cancel") { (id: String) in
            Self.lock.lock()
            let current = Self.active
            Self.lock.unlock()
            guard let current, current.id == id else { return }
            Self.lock.lock(); Self.cancelled.insert(id); Self.lock.unlock()
            if let download = current.download {
                download.cancel()
            }
            Task { @MainActor in FileViewerPresenter.dismiss() }
        }

        /// Deletes what an earlier run left behind; how many folders went.
        Function("sweep") { () -> Int in FileViewerFiles.sweep() }
    }

    private static func wasCancelled(_ id: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return cancelled.contains(id)
    }

    /// Ends the open `id`: its folder goes, and its answer is handed back once.
    private static func end(id: String) -> (([String: Any]) -> Void)? {
        lock.lock()
        guard let current = active, current.id == id else { lock.unlock(); return nil }
        active = nil
        cancelled.remove(id)
        lock.unlock()
        FileViewerFiles.remove(current.folder)
        return current.resolve
    }

    private static func failed(_ reason: String) -> [String: Any] {
        ["status": "failed", "reason": reason]
    }
}
