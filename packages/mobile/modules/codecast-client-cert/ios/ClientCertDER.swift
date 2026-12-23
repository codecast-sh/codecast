// Reads what the form shows of a certificate (subject, issuer, validity) from
// its DER bytes. iOS has no public call for a certificate's dates, and the
// shape needed is small: Certificate > TBSCertificate > validity, issuer,
// subject. Nothing here reads a key, and nothing throws: an odd certificate
// gives nil, never a crash.

import Foundation

struct DERReader {
    let bytes: [UInt8]
    var index: Int
    let end: Int

    init(_ bytes: [UInt8], from: Int = 0, to: Int? = nil) {
        self.bytes = bytes
        self.index = from
        self.end = min(to ?? bytes.count, bytes.count)
    }

    var atEnd: Bool { index >= end }

    /// The next element's tag and the range of its content; moves past it.
    mutating func next() -> (tag: UInt8, range: Range<Int>)? {
        guard index + 2 <= end else { return nil }
        let tag = bytes[index]
        var cursor = index + 1
        var length = Int(bytes[cursor])
        cursor += 1
        if length & 0x80 != 0 {
            let count = length & 0x7f
            guard count > 0, count <= 4, cursor + count <= end else { return nil }
            length = 0
            for _ in 0..<count {
                length = (length << 8) | Int(bytes[cursor])
                cursor += 1
            }
        }
        guard length >= 0, cursor + length <= end else { return nil }
        index = cursor + length
        return (tag, cursor..<(cursor + length))
    }
}

struct ParsedCertificate {
    var subject: String?
    var issuer: String?
    var notBefore: Date
    var notAfter: Date
}

enum ClientCertDER {
    private static let commonName: [UInt8] = [0x55, 0x04, 0x03]
    private static let organization: [UInt8] = [0x55, 0x04, 0x0a]

    static func parse(_ der: Data) -> ParsedCertificate? {
        let bytes = [UInt8](der)
        var top = DERReader(bytes)
        guard let cert = top.next(), cert.tag == 0x30 else { return nil }
        var certBody = DERReader(bytes, from: cert.range.lowerBound, to: cert.range.upperBound)
        guard let tbs = certBody.next(), tbs.tag == 0x30 else { return nil }
        var fields = DERReader(bytes, from: tbs.range.lowerBound, to: tbs.range.upperBound)
        guard var first = fields.next() else { return nil }
        if first.tag == 0xa0 {
            guard let serial = fields.next() else { return nil }
            first = serial
        }
        // first is now the serial number; then the signature algorithm.
        guard fields.next() != nil, let issuer = fields.next(), issuer.tag == 0x30,
              let validity = fields.next(), validity.tag == 0x30,
              let subject = fields.next(), subject.tag == 0x30 else { return nil }
        var times = DERReader(bytes, from: validity.range.lowerBound, to: validity.range.upperBound)
        guard let from = times.next(), let to = times.next(),
              let notBefore = date(bytes, from.tag, from.range), let notAfter = date(bytes, to.tag, to.range) else { return nil }
        return ParsedCertificate(
            subject: name(bytes, subject.range),
            issuer: name(bytes, issuer.range),
            notBefore: notBefore,
            notAfter: notAfter
        )
    }

    /// The common name of a distinguished name, else its organization.
    private static func name(_ bytes: [UInt8], _ range: Range<Int>) -> String? {
        var common: String?
        var org: String?
        var sets = DERReader(bytes, from: range.lowerBound, to: range.upperBound)
        while let set = sets.next() {
            guard set.tag == 0x31 else { continue }
            var pairs = DERReader(bytes, from: set.range.lowerBound, to: set.range.upperBound)
            while let pair = pairs.next(), pair.tag == 0x30 {
                var parts = DERReader(bytes, from: pair.range.lowerBound, to: pair.range.upperBound)
                guard let oid = parts.next(), oid.tag == 0x06, let value = parts.next() else { continue }
                let id = Array(bytes[oid.range])
                guard let text = string(bytes, value.tag, value.range) else { continue }
                if id == commonName, common == nil { common = text }
                if id == organization, org == nil { org = text }
            }
        }
        return common ?? org
    }

    private static func string(_ bytes: [UInt8], _ tag: UInt8, _ range: Range<Int>) -> String? {
        let slice = Data(bytes[range])
        switch tag {
        case 0x1e: return String(data: slice, encoding: .utf16BigEndian)
        case 0x0c, 0x13, 0x16, 0x14, 0x1a: return String(data: slice, encoding: .utf8) ?? String(data: slice, encoding: .isoLatin1)
        default: return nil
        }
    }

    private static func date(_ bytes: [UInt8], _ tag: UInt8, _ range: Range<Int>) -> Date? {
        guard tag == 0x17 || tag == 0x18, let text = String(data: Data(bytes[range]), encoding: .ascii) else { return nil }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = tag == 0x17 ? "yyMMddHHmmss'Z'" : "yyyyMMddHHmmss'Z'"
        // RFC 5280: a two-digit year of 50 to 99 is 19xx, of 00 to 49 is 20xx.
        formatter.twoDigitStartDate = Date(timeIntervalSince1970: -631_152_000)
        return formatter.date(from: text)
    }
}
