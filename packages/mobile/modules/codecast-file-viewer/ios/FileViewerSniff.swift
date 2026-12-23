// A cheap look at the file before Quick Look gets it. Quick Look answers an
// empty file or a cut-off document with a blank page and no word of why, so
// the cases it cannot explain are caught here and the card says so.
//
// Only what is certain is refused: no bytes, a PDF with no header, an Office
// file (a zip) that is not a zip or whose end is missing (a cut download). Every
// other kind goes to Quick Look as it is.

import Foundation

enum FileViewerSniff {
    private static let zipLocal: [UInt8] = [0x50, 0x4b, 0x03, 0x04]
    private static let zipEnd: [UInt8] = [0x50, 0x4b, 0x05, 0x06]
    // The end-of-central-directory record sits within 22 bytes plus a comment of up to 65535.
    private static let zipTail: Int64 = 65_557

    /// nil when the file looks like what its extension says, else why it is not worth showing.
    static func problem(file: URL) -> FileViewerFailure? {
        guard let size = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.int64Value else {
            return .error
        }
        if size == 0 { return .empty }
        let ext = file.pathExtension.lowercased()
        guard ext == "pdf" || ext == "docx" || ext == "xlsx" || ext == "pptx" else { return nil }
        guard let handle = try? FileHandle(forReadingFrom: file) else { return .error }
        defer { try? handle.close() }
        let head = (try? handle.read(upToCount: 1024)) ?? Data()
        if ext == "pdf" {
            return head.range(of: Data("%PDF-".utf8)) != nil ? nil : .damaged
        }
        guard head.starts(with: zipLocal) else { return .damaged }
        let count = min(size, zipTail)
        guard (try? handle.seek(toOffset: UInt64(size - count))) != nil else { return .error }
        let tail = (try? handle.read(upToCount: Int(count))) ?? Data()
        return tail.range(of: Data(zipEnd)) != nil ? nil : .damaged
    }
}
