// Where the viewer keeps a file, and nowhere else.
//
// Caches/CodecastFileViewer holds one folder per open, named by a fresh UUID,
// and the file sits in it under a name JS made safe (lib/fileViewer). The folder
// goes when the viewer closes, a download is cancelled or fails, and at the next
// launch for what a kill left behind. A path is checked against its folder
// before anything is written, so a name that slipped through still cannot
// leave it.

import Foundation

enum FileViewerFiles {
    private static let rootName = "CodecastFileViewer"
    private static let lock = NSLock()
    private static var inUse = Set<String>()

    static var root: URL {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        return caches.appendingPathComponent(rootName, isDirectory: true)
    }

    /// A new folder for one open. Protected while the phone is locked.
    static func makeFolder() throws -> URL {
        let folder = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
        lock.lock(); inUse.insert(folder.lastPathComponent); lock.unlock()
        return folder
    }

    /// A new folder for one open and the place for `name` in it, or nil with no folder left behind.
    static func prepare(name: String) -> (folder: URL, target: URL)? {
        guard let folder = try? makeFolder() else { return nil }
        guard let target = destination(folder: folder, name: name) else {
            remove(folder)
            return nil
        }
        return (folder, target)
    }

    /// The place for `name` in `folder`: one plain component, inside the folder, or nil.
    static func destination(folder: URL, name: String) -> URL? {
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.contains("\\"), !name.contains("\0"),
              name.utf8.count <= 255 else { return nil }
        let target = folder.appendingPathComponent(name, isDirectory: false)
        return contained(target, in: folder) ? target : nil
    }

    /// Whether `url` is below `folder` once both are resolved.
    static func contained(_ url: URL, in folder: URL) -> Bool {
        let base = folder.resolvingSymlinksInPath().standardizedFileURL.path
        let path = url.resolvingSymlinksInPath().standardizedFileURL.path
        return path.hasPrefix(base.hasSuffix("/") ? base : base + "/")
    }

    /// Keeps a file moved into place readable only while the phone is unlocked.
    static func protect(_ url: URL) {
        try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
    }

    static func remove(_ folder: URL) {
        guard folder.deletingLastPathComponent().standardizedFileURL.path == root.standardizedFileURL.path else { return }
        try? FileManager.default.removeItem(at: folder)
        lock.lock(); inUse.remove(folder.lastPathComponent); lock.unlock()
    }

    /// Deletes every folder no open holds; how many went.
    @discardableResult
    static func sweep() -> Int {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []
        lock.lock(); let held = inUse; lock.unlock()
        var removed = 0
        for name in names where !held.contains(name) {
            if (try? FileManager.default.removeItem(at: root.appendingPathComponent(name))) != nil { removed += 1 }
        }
        return removed
    }
}
