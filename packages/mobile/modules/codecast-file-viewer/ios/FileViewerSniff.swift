// A cheap look at the file before Quick Look gets it. Quick Look answers an
// empty file or a cut-off document with a blank page and no word of why, so
// the cases it cannot explain are caught here and the card says so.
//
// Only what is certain is refused: no bytes, a PDF with no header, an Office
// file (a zip) that is not a zip or whose end is missing (a cut download), and
// a web page or xml document under the name of an older Office or rich text
// file. Quick Look draws such a page as a page and fetches the images,
// stylesheets and frames it names, which the viewer never allows for a file the
// server only stores. A password-protected Office file is a compound file, not
// a zip, and goes to Quick Look like every other kind.

import Foundation

enum FileViewerSniff {
    private static let zipLocal: [UInt8] = [0x50, 0x4b, 0x03, 0x04]
    private static let compound: [UInt8] = [0xd0, 0xcf, 0x11, 0xe0]
    private static let zipEnd: [UInt8] = [0x50, 0x4b, 0x05, 0x06]
    // The end-of-central-directory record sits within 22 bytes plus a comment of up to 65535.
    private static let zipTail: Int64 = 65_557
    // Enough to see past a long run of blank lines or a byte order mark to what the file really starts with.
    static let headBytes = 65_536
    // How much of the text, once trimmed, is searched for markers.
    private static let lead = 1024

    /// nil when the file looks like what its extension says, else why it is not worth showing.
    static func problem(file: URL) -> FileViewerFailure? {
        guard let size = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.int64Value else {
            return .error
        }
        if size == 0 { return .empty }
        let ext = file.pathExtension.lowercased()
        guard ["pdf", "docx", "xlsx", "pptx", "doc", "xls", "ppt", "rtf"].contains(ext) else { return nil }
        guard let handle = try? FileHandle(forReadingFrom: file) else { return .error }
        defer { try? handle.close() }
        let head = (try? handle.read(upToCount: headBytes)) ?? Data()
        if ext == "pdf" {
            return head.prefix(1024).range(of: Data("%PDF-".utf8)) != nil ? nil : .damaged
        }
        if ["doc", "xls", "ppt", "rtf"].contains(ext) { return looksLikeMarkup(head) ? .unsupported : nil }
        // A password-protected package is not a zip: it is a compound file holding the encrypted package.
        if head.starts(with: compound) { return nil }
        guard head.starts(with: zipLocal) else { return .damaged }
        let count = min(size, zipTail)
        guard (try? handle.seek(toOffset: UInt64(size - count))) != nil else { return .error }
        let tail = (try? handle.read(upToCount: Int(count))) ?? Data()
        return tail.range(of: Data(zipEnd)) != nil ? nil : .damaged
    }

    private static let markers = ["<html", "<!doctype", "<head", "<body", "<meta", "<link", "<img", "<script", "<iframe", "<style", "<table", "<?xml"]

    /// Whether the start of a file is a web page or xml document rather than what an older Office or rich text file holds.
    static func looksLikeMarkup(_ head: Data) -> Bool {
        if head.starts(with: compound) || head.starts(with: zipLocal) { return false }
        // Text in any width: the zero bytes of utf-16 go, so "<" and "h" are neighbours again.
        let text = String(decoding: head.filter { $0 != 0 }, as: UTF8.self).lowercased()
        let trimmed = text.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{feff}\u{fffd}")))
        // A real rich text file may carry html inside its own groups (an e-mail saved as rtf).
        if trimmed.hasPrefix("{\\rtf") { return false }
        let start = String(trimmed.prefix(lead))
        return start.hasPrefix("<") || markers.contains { start.contains($0) }
    }
}
