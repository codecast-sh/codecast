// The files the document picker leaves in the app's folders. Picking a .p12
// opens it as a copy in tmp (`<bundle>-Inbox`), and a second copy can be made in
// Caches/DocumentPicker. Both hold a private key, so `discard` deletes either one
// as soon as the import is over. `clean`, the sweep at launch, covers only the
// tmp `*-Inbox` folders and only .p12 and .pfx files in them: Caches/DocumentPicker
// is also where the chat file picker puts what a person attaches, and that must
// survive a launch.

import Foundation

enum ClientCertPicked {
    private static let kinds: Set<String> = ["p12", "pfx"]

    /// The folders the picker puts a pick in. `sweepOnly` leaves out Caches/DocumentPicker,
    /// which other pickers share.
    private static func areas(sweepOnly: Bool = false) -> [URL] {
        let fm = FileManager.default
        var found: [URL] = []
        let tmp = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        let inboxes = (try? fm.contentsOfDirectory(at: tmp, includingPropertiesForKeys: nil)) ?? []
        found += inboxes.filter { $0.lastPathComponent.hasSuffix("-Inbox") }
        if !sweepOnly, let caches = fm.urls(for: .cachesDirectory, in: .userDomainMask).first {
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

    /// Deletes every .p12 and .pfx under the picker folders; returns how many.
    static func clean() -> Int {
        let fm = FileManager.default
        var removed = 0
        for area in areas(sweepOnly: true) {
            guard let walker = fm.enumerator(at: area, includingPropertiesForKeys: [.isRegularFileKey], options: [.skipsHiddenFiles]) else { continue }
            for case let file as URL in walker {
                guard kinds.contains(file.pathExtension.lowercased()),
                      (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { continue }
                if (try? fm.removeItem(at: file)) != nil { removed += 1 }
            }
        }
        return removed
    }
}
