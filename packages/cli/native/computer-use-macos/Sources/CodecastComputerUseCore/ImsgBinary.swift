import Foundation
import Security

/// The imsg the helper runs, and the check it passes first (ct-106059).
///
/// imsg no longer rides inside the helper. `cast imsg enable` downloads one
/// signed build into `~/Library/Application Support/codecast/imsg/<dir>/imsg`
/// and names `<dir>` in the `current` file beside it. That directory is the
/// person's to write, and the helper holds Full Disk Access, so whatever sits
/// at the path would read every message: the helper runs it only after its
/// code signature satisfies `requirement` (codecast's Developer ID team and
/// imsg's identifier), checked on disk right before the spawn and again on
/// the running process right after, killing it on a mismatch.
public enum ImsgBinary {
    /// Codecast's Developer ID, imsg's signing identifier. Nothing else runs.
    public static let requirement = #"anchor apple generic and identifier "sh.codecast.imsg" and certificate leaf[subject.OU] = "WRG9THCK9Q""#

    /// Where downloads live. `CODECAST_IMSG_ROOT` moves it for tests; the
    /// signature check, not the path, is what makes a binary trusted.
    public static func root(environment: [String: String], home: String) -> String {
        if let root = environment["CODECAST_IMSG_ROOT"], !root.isEmpty { return root }
        return (home as NSString).appendingPathComponent("Library/Application Support/codecast/imsg")
    }

    /// The downloaded imsg the `current` file names, or nil with why not.
    public static func current(root: String) -> Result<String, ImsgBinaryError> {
        let pointer = (root as NSString).appendingPathComponent("current")
        guard let raw = try? String(contentsOfFile: pointer, encoding: .utf8) else {
            return .failure(.notDownloaded)
        }
        let name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        // A directory name and nothing else: no separators, no "..".
        guard !name.isEmpty, name.count <= 64, name.allSatisfy({ $0.isHexDigit && ($0.isNumber || $0.isLowercase) }) else {
            return .failure(.badPointer(name))
        }
        let path = ((root as NSString).appendingPathComponent(name) as NSString).appendingPathComponent("imsg")
        guard FileManager.default.isExecutableFile(atPath: path) else { return .failure(.notDownloaded) }
        return .success(path)
    }

    /// The file's signature, every architecture, strictly, against `requirement`.
    public static func verifyOnDisk(path: String, requirement text: String = requirement) -> ImsgBinaryError? {
        var code: SecStaticCode?
        var status = SecStaticCodeCreateWithPath(URL(fileURLWithPath: path) as CFURL, [], &code)
        guard status == errSecSuccess, let code else { return .unsigned(path, status) }
        var req: SecRequirement?
        status = SecRequirementCreateWithString(text as CFString, [], &req)
        guard status == errSecSuccess, let req else { return .badRequirement(status) }
        let flags = SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSStrictValidate | kSecCSCheckNestedCode)
        status = SecStaticCodeCheckValidity(code, flags, req)
        return status == errSecSuccess ? nil : .mismatch(path, status)
    }

    /// The running process's signature against `requirement`: what the kernel
    /// actually mapped, so a file swapped between the check and the spawn is caught.
    public static func verifyRunning(pid: pid_t, requirement text: String = requirement) -> ImsgBinaryError? {
        var code: SecCode?
        var status = SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributePid: pid] as CFDictionary, [], &code)
        guard status == errSecSuccess, let code else { return .unsigned("pid \(pid)", status) }
        var req: SecRequirement?
        status = SecRequirementCreateWithString(text as CFString, [], &req)
        guard status == errSecSuccess, let req else { return .badRequirement(status) }
        status = SecCodeCheckValidity(code, [], req)
        return status == errSecSuccess ? nil : .mismatch("pid \(pid)", status)
    }
}

public enum ImsgBinaryError: Error, Equatable, CustomStringConvertible {
    case notDownloaded
    case badPointer(String)
    case unsigned(String, OSStatus)
    case badRequirement(OSStatus)
    case mismatch(String, OSStatus)

    public var description: String {
        switch self {
        case .notDownloaded: return "imsg is not downloaded on this Mac; run cast imsg enable"
        case .badPointer(let name): return "the imsg current file names \"\(name)\", not a download directory"
        case .unsigned(let what, let status): return "\(what) has no readable code signature (\(status))"
        case .badRequirement(let status): return "the imsg signing requirement did not parse (\(status))"
        case .mismatch(let what, let status): return "\(what) is not codecast's signed imsg (\(status)); refusing to run it"
        }
    }
}
