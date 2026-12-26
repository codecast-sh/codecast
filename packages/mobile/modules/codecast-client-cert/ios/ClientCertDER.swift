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

enum P12Shape {
    case notPfx
    case readable
    case needsNewerEncryption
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

extension ClientCertDER {
    private static let sha1: [UInt8] = [0x2b, 0x0e, 0x03, 0x02, 0x1a]
    /// PBES2, the password-based encryption OpenSSL 3 uses (AES) by default.
    private static let pbes2: [UInt8] = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x05, 0x0d]

    /// What a .p12 is made of, read only far enough to tell a file iOS opens
    /// (SHA-1 MAC, the PKCS#12 ciphers) from one it turns away with the same
    /// error as a bad passphrase (a SHA-256 MAC or PBES2). Reads no secret.
    static func p12Shape(_ file: Data) -> P12Shape {
        let bytes = [UInt8](file)
        var top = DERReader(bytes)
        guard let pfx = top.next(), pfx.tag == 0x30 else { return .notPfx }
        var body = DERReader(bytes, from: pfx.range.lowerBound, to: pfx.range.upperBound)
        guard let version = body.next(), version.tag == 0x02,
              version.range.count == 1, bytes[version.range.lowerBound] == 3,
              let authSafe = body.next(), authSafe.tag == 0x30 else { return .notPfx }
        if contains(bytes, pbes2) { return .needsNewerEncryption }
        guard let mac = body.next(), mac.tag == 0x30 else { return .readable }
        var macBody = DERReader(bytes, from: mac.range.lowerBound, to: mac.range.upperBound)
        guard let digestInfo = macBody.next(), digestInfo.tag == 0x30 else { return .readable }
        var digest = DERReader(bytes, from: digestInfo.range.lowerBound, to: digestInfo.range.upperBound)
        guard let algorithm = digest.next(), algorithm.tag == 0x30 else { return .readable }
        var algorithmBody = DERReader(bytes, from: algorithm.range.lowerBound, to: algorithm.range.upperBound)
        guard let oid = algorithmBody.next(), oid.tag == 0x06 else { return .readable }
        return Array(bytes[oid.range]) == sha1 ? .readable : .needsNewerEncryption
    }

    private static func contains(_ haystack: [UInt8], _ needle: [UInt8]) -> Bool {
        guard haystack.count >= needle.count else { return false }
        for start in 0...(haystack.count - needle.count) where haystack[start] == needle[0] {
            if Array(haystack[start..<(start + needle.count)]) == needle { return true }
        }
        return false
    }
}
