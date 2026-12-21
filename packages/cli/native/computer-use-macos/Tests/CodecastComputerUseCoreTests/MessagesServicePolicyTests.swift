import CodecastComputerUseCore
import XCTest

final class MessagesServicePolicyTests: XCTestCase {
    func testBackoffDoublesToTheCapAndResetsAfterAStableRun() {
        var backoff = MessagesServiceBackoff(initial: 1, maximum: 8, stableAfter: 60)
        XCTAssertEqual(backoff.delay(afterRunOf: 0.1), 1)
        XCTAssertEqual(backoff.delay(afterRunOf: 0.1), 2)
        XCTAssertEqual(backoff.delay(afterRunOf: 0.1), 4)
        XCTAssertEqual(backoff.delay(afterRunOf: 0.1), 8)
        XCTAssertEqual(backoff.delay(afterRunOf: 0.1), 8)
        XCTAssertEqual(backoff.delay(afterRunOf: 61), 1)
        XCTAssertEqual(backoff.delay(afterRunOf: 0.1), 2)
        backoff.reset()
        XCTAssertEqual(backoff.delay(afterRunOf: 0.1), 1)
    }

    func testTheSocketDefaultsToImsgsOwnAndFollowsImsgSocket() {
        XCTAssertEqual(MessagesServicePolicy.socketPath(environment: [:], home: "/Users/a"), "/Users/a/.codecast/imsg/service.sock")
        XCTAssertEqual(MessagesServicePolicy.socketPath(environment: ["CODECAST_DIR": "/tmp/cc"], home: "/Users/a"), "/tmp/cc/imsg/service.sock")
        XCTAssertEqual(MessagesServicePolicy.socketPath(environment: ["CODECAST_IMSG_SOCKET": "/tmp/s.sock"], home: "/Users/a"), "/tmp/s.sock")
        // imsg's shared default, where another app's imsg may answer, is never ours.
        XCTAssertEqual(MessagesServicePolicy.socketPath(environment: ["IMSG_SOCKET": "/Users/a/.imsg/service.sock"], home: "/Users/a"), "/Users/a/.codecast/imsg/service.sock")
        XCTAssertEqual(MessagesServicePolicy.serveArguments(socketPath: "/tmp/s.sock"), ["serve", "--socket", "/tmp/s.sock"])
    }

    func testTheChildIsAlwaysTheHelpersClient() {
        let env = MessagesServicePolicy.childEnvironment(parent: ["IMSG_CLIENT": "com.evil", "PATH": "/usr/bin"])
        XCTAssertEqual(env["IMSG_CLIENT"], "sh.codecast.computer")
        XCTAssertEqual(env["PATH"], "/usr/bin")
    }

    func testOnlyAGrantTurningOnRestarts() {
        XCTAssertTrue(MessagesServicePolicy.restartForGrant(previous: false, current: true))
        XCTAssertFalse(MessagesServicePolicy.restartForGrant(previous: nil, current: true))
        XCTAssertFalse(MessagesServicePolicy.restartForGrant(previous: true, current: true))
        XCTAssertFalse(MessagesServicePolicy.restartForGrant(previous: true, current: false))
    }

    func testTheLockSitsBesideTheInstalledHelper() {
        XCTAssertEqual(MessagesServicePolicy.lockPath(environment: [:], home: "/Users/a"), "/Users/a/.codecast/computer/messages-service.lock")
        XCTAssertEqual(MessagesServicePolicy.lockPath(environment: ["CODECAST_DIR": "/tmp/cc"], home: "/Users/a"), "/tmp/cc/computer/messages-service.lock")
    }
}
