import CodecastComputerUseCore
import XCTest

/// The helper runs a downloaded imsg only when its signature satisfies the
/// requirement. A fixture signed ad hoc under a test identifier stands in for
/// codecast's Developer ID build: the test requirement accepts it, the real
/// one refuses it, and one changed byte fails both.
final class ImsgBinaryTests: XCTestCase {
    private var dir: URL!

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("imsg-binary-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: dir)
    }

    private func signedFixture(identifier: String) throws -> String {
        let path = dir.appendingPathComponent("imsg").path
        try FileManager.default.copyItem(atPath: "/usr/bin/true", toPath: path)
        let sign = Process()
        sign.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
        sign.arguments = ["--force", "--sign", "-", "--identifier", identifier, path]
        sign.standardError = FileHandle.nullDevice
        try sign.run()
        sign.waitUntilExit()
        XCTAssertEqual(sign.terminationStatus, 0)
        return path
    }

    func testTheRealRequirementNamesCodecastsTeamAndImsg() {
        XCTAssertTrue(ImsgBinary.requirement.contains(#"identifier "sh.codecast.imsg""#))
        XCTAssertTrue(ImsgBinary.requirement.contains(#"certificate leaf[subject.OU] = "WRG9THCK9Q""#))
        XCTAssertTrue(ImsgBinary.requirement.hasPrefix("anchor apple generic"))
    }

    func testAMatchingSignaturePassesAndAnAdHocOneFailsTheRealRequirement() throws {
        let path = try signedFixture(identifier: "sh.codecast.imsg")
        XCTAssertNil(ImsgBinary.verifyOnDisk(path: path, requirement: #"identifier "sh.codecast.imsg""#))
        guard case .mismatch = ImsgBinary.verifyOnDisk(path: path) else {
            return XCTFail("an ad hoc imsg passed codecast's Developer ID requirement")
        }
    }

    func testAnotherIdentifierFails() throws {
        let path = try signedFixture(identifier: "com.example.other")
        guard case .mismatch = ImsgBinary.verifyOnDisk(path: path, requirement: #"identifier "sh.codecast.imsg""#) else {
            return XCTFail("a binary signed as another program passed")
        }
    }

    func testOneChangedByteFails() throws {
        let path = try signedFixture(identifier: "sh.codecast.imsg")
        let handle = try FileHandle(forUpdating: URL(fileURLWithPath: path))
        try handle.seek(toOffset: 0x4100)
        let byte = try XCTUnwrap(handle.readData(ofLength: 1).first)
        try handle.seek(toOffset: 0x4100)
        handle.write(Data([byte ^ 0xff]))
        try handle.close()
        XCTAssertNotNil(ImsgBinary.verifyOnDisk(path: path, requirement: #"identifier "sh.codecast.imsg""#))
    }

    func testAnUnsignedFileFails() throws {
        let path = dir.appendingPathComponent("plain").path
        try Data("#!/bin/sh\n".utf8).write(to: URL(fileURLWithPath: path))
        XCTAssertNotNil(ImsgBinary.verifyOnDisk(path: path, requirement: #"identifier "sh.codecast.imsg""#))
    }

    func testCurrentResolvesOnlyADirectoryNameUnderTheRoot() throws {
        let root = dir.path
        XCTAssertEqual(ImsgBinary.current(root: root), .failure(.notDownloaded))
        let name = "0123456789abcdef"
        let sub = dir.appendingPathComponent(name)
        try FileManager.default.createDirectory(at: sub, withIntermediateDirectories: true)
        try FileManager.default.copyItem(atPath: "/usr/bin/true", toPath: sub.appendingPathComponent("imsg").path)
        try "\(name)\n".write(toFile: dir.appendingPathComponent("current").path, atomically: true, encoding: .utf8)
        XCTAssertEqual(ImsgBinary.current(root: root), .success(sub.appendingPathComponent("imsg").path))
        for bad in ["../etc", "/usr/bin", "ABCDEF", ""] {
            try bad.write(toFile: dir.appendingPathComponent("current").path, atomically: true, encoding: .utf8)
            if case .success = ImsgBinary.current(root: root) { XCTFail("\(bad) resolved") }
        }
    }

    func testTheRootFollowsTheEnvironmentForTests() {
        XCTAssertEqual(ImsgBinary.root(environment: [:], home: "/Users/a"), "/Users/a/Library/Application Support/codecast/imsg")
        XCTAssertEqual(ImsgBinary.root(environment: ["CODECAST_IMSG_ROOT": "/tmp/x"], home: "/Users/a"), "/tmp/x")
    }
}
