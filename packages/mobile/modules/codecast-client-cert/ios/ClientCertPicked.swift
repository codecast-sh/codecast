// The files the document picker leaves in the app's folders. Picking a .p12
// opens it as a copy in tmp (`<bundle>-Inbox`), and a second copy can be made in
// Caches/DocumentPicker. Both hold a private key, so `discard` deletes either one
// as soon as the import is over. `clean`, the sweep at launch, covers only the
// tmp `*-Inbox` folders, and everything in them whatever it is called (the picker
// accepts any file, so a copy named `me`, `me.pem` or `me.p12 2` holds the same
// key, and a hidden one too): Caches/DocumentPicker is also where the chat file
// picker puts what a person attaches, and that must survive a launch. A chat
// attachment is uploaded from that Caches copy, not from the tmp one, so the
// sweep never takes a file a chat still needs.

import Foundation

enum ClientCertPicked {
    /// Where the picker's folders are; a test points these at a folder of its own.
    static var tmpRoot: () -> URL = { URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true) }
    static var cachesRoot: () -> URL? = { FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first }

    /// The folders the picker puts a pick in. `sweepOnly` leaves out Caches/DocumentPicker,
    /// which other pickers share.
    private static func areas(sweepOnly: Bool = false) -> [URL] {
        let fm = FileManager.default
        var found: [URL] = []
        let inboxes = (try? fm.contentsOfDirectory(at: tmpRoot(), includingPropertiesForKeys: nil)) ?? []
        found += inboxes.filter { $0.lastPathComponent.hasSuffix("-Inbox") }
        if !sweepOnly, let caches = cachesRoot() {
            found.append(caches.appendingPathComponent("DocumentPicker", isDirectory: true))
        }
        return found.map { $0.standardizedFileURL.resolvingSymlinksInPath() }
    }

    private static func inside(_ file: URL, of area: URL) -> Bool {
        file.standardizedFileURL.resolvingSymlinksInPath().path.hasPrefix(area.path + "/")
    }

    /// Deletes one picked file, when it is in a picker folder, and the folder
    /// the picker made for it when that is left empty.
    static func discard(_ file: URL) {
        let fm = FileManager.default
        let real = file.standardizedFileURL.resolvingSymlinksInPath()
        guard let area = areas().first(where: { inside(real, of: $0) }) else { return }
        try? fm.removeItem(at: real)
        let parent = real.deletingLastPathComponent()
        if parent.path != area.path, (try? fm.contentsOfDirectory(atPath: parent.path))?.isEmpty == true {
            try? fm.removeItem(at: parent)
        }
    }

    /// Deletes everything under the tmp `*-Inbox` folders, hidden files and any
    /// name or extension included, and the folders that are left empty; returns
    /// how many files went. A link is removed itself, never followed.
    static func clean() -> Int {
        let fm = FileManager.default
        var removed = 0
        for area in areas(sweepOnly: true) {
            guard let walker = fm.enumerator(at: area, includingPropertiesForKeys: nil, options: []) else { continue }
            var folders: [URL] = []
            for case let entry as URL in walker {
                let type = (try? fm.attributesOfItem(atPath: entry.path)[.type]) as? FileAttributeType
                if type == .typeDirectory {
                    folders.append(entry)
                } else if (try? fm.removeItem(at: entry)) != nil {
                    removed += 1
                }
            }
            // Deepest first, and only when nothing is left in it.
            for folder in folders.sorted(by: { $0.path.count > $1.path.count })
            where (try? fm.contentsOfDirectory(atPath: folder.path))?.isEmpty == true {
                try? fm.removeItem(at: folder)
            }
        }
        return removed
    }
}
