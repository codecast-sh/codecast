// A cheap look at the file before Quick Look gets it. Quick Look answers an
// empty file or a cut-off document with a blank page and no word of why, so
// the cases it cannot explain are caught here and the card says so.
//
// Only what is certain is refused: no bytes, a PDF with no header, and an Office
// file (a zip) that is not a zip or whose end is missing (a cut download). A
// password-protected Office file is a compound file, not a zip, and goes to
// Quick Look like every other kind.
//
// The older Office and rich text names (doc, xls, ppt, rtf) are an allowlist,
// because a web page or xml document under such a name is drawn as a page, and
// Quick Look then fetches the images, stylesheets and frames it names, which the
// viewer never allows for a file the server only stores. A doc, xls or ppt is a
// compound file, a zip, or (Word saves rich text under .doc) rich text. An rtf is
// rich text. Anything else is refused, so the card offers the browser.

import Foundation

enum FileViewerSniff {
    private static let zipLocal: [UInt8] = [0x50, 0x4b, 0x03, 0x04]
    private static let compound: [UInt8] = [0xd0, 0xcf, 0x11, 0xe0]
    private static let zipEnd: [UInt8] = [0x50, 0x4b, 0x05, 0x06]
    // The end-of-central-directory record sits within 22 bytes plus a comment of up to 65535.
    private static let zipTail: Int64 = 65_557
    // Enough to see past a long run of blank lines or a byte order mark to what the file really starts with.
    static let headBytes = 65_536
    private static let rtfStart = Array("{\\rtf".utf8)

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
        if ["doc", "xls", "ppt", "rtf"].contains(ext) { return looksLikeExpected(ext: ext, head: head) ? nil : .unsupported }
        // A password-protected package is not a zip: it is a compound file holding the encrypted package.
        if head.starts(with: compound) { return nil }
        guard head.starts(with: zipLocal) else { return .damaged }
        let count = min(size, zipTail)
        guard (try? handle.seek(toOffset: UInt64(size - count))) != nil else { return .error }
        let tail = (try? handle.read(upToCount: Int(count))) ?? Data()
        return tail.range(of: Data(zipEnd)) != nil ? nil : .damaged
    }

    /// Whether the start of a doc, xls, ppt or rtf file is what its name says. A compound file or a zip is
    /// looked for at the very start. Rich text may follow blanks and a byte order mark.
    static func looksLikeExpected(ext: String, head: Data) -> Bool {
        if ext != "rtf" && (head.starts(with: compound) || head.starts(with: zipLocal)) { return true }
        return trimmed(head).starts(with: rtfStart)
    }

    /// `head` without the blanks and byte order marks it starts with.
    private static func trimmed(_ head: Data) -> Data {
        let blanks: Set<UInt8> = [0x20, 0x09, 0x0a, 0x0d, 0x0c]
        var rest = Data(head)
        while let first = rest.first {
            if blanks.contains(first) { rest = rest.dropFirst(); continue }
            if rest.starts(with: [0xef, 0xbb, 0xbf]) { rest = rest.dropFirst(3); continue }
            break
        }
        return rest
    }
}
