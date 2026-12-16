import Foundation

/// The rules of `--messages-service`, kept apart from the process plumbing so
/// they can be tested (ct-105992).
///
/// The helper holds the person's Full Disk Access and Messages Automation
/// grants and runs exactly one program with them: the downloaded imsg whose
/// signature passes (ImsgBinary), as `imsg serve`. A child the helper spawns
/// is charged to the helper by TCC, which is the whole point, and also why it
/// runs nothing else: anything else the helper ran would read every message too.
public enum MessagesServicePolicy {
    /// The bundle id TCC knows the helper by. imsg reads Automation state for
    /// the client this names, so it must be the helper's own.
    public static let client = "sh.codecast.computer"

    /// Where `imsg serve` listens: codecast's own socket, never imsg's shared
    /// ~/.imsg/service.sock, where another app's imsg (Averil's) may answer
    /// without the write-token check. The CLI names it in
    /// `CODECAST_IMSG_SOCKET` when it starts the service (imsg/socket.ts);
    /// without it, the same default under the CLI state directory.
    public static func socketPath(environment: [String: String], home: String) -> String {
        if let socket = environment["CODECAST_IMSG_SOCKET"], !socket.isEmpty { return socket }
        let root = environment["CODECAST_DIR"].flatMap { $0.isEmpty ? nil : $0 } ?? (home as NSString).appendingPathComponent(".codecast")
        return (root as NSString).appendingPathComponent("imsg/service.sock")
    }

    /// The directory only Full Disk Access may list, the same one imsg reads.
    public static func messagesDirectory(environment: [String: String], home: String) -> String {
        if let dir = environment["IMSG_MESSAGES_DIR"], !dir.isEmpty { return dir }
        return (home as NSString).appendingPathComponent("Library/Messages")
    }

    /// The argv for imsg. Nothing from the helper's own argv reaches it.
    public static func serveArguments(socketPath: String) -> [String] {
        ["serve", "--socket", socketPath]
    }

    /// The child's environment: the helper's, with the client pinned.
    public static func childEnvironment(parent: [String: String]) -> [String: String] {
        var env = parent
        env["IMSG_CLIENT"] = client
        return env
    }

    /// Where the single-instance lock lives: beside the installed helper.
    public static func lockPath(environment: [String: String], home: String) -> String {
        let root = environment["CODECAST_DIR"].flatMap { $0.isEmpty ? nil : $0 } ?? (home as NSString).appendingPathComponent(".codecast")
        return (root as NSString).appendingPathComponent("computer/messages-service.lock")
    }

    /// A run that started before Full Disk Access was granted has already
    /// failed to open the archive, so the grant turning on restarts it.
    public static func restartForGrant(previous: Bool?, current: Bool) -> Bool {
        previous == false && current
    }
}

/// Restart backoff for a crashing child: 1 s doubling to a minute, reset once
/// a run has stayed up for a minute, the shape Averil's supervisor uses.
public struct MessagesServiceBackoff: Equatable {
    public let initial: TimeInterval
    public let maximum: TimeInterval
    public let stableAfter: TimeInterval
    public private(set) var current: TimeInterval

    public init(initial: TimeInterval = 1, maximum: TimeInterval = 60, stableAfter: TimeInterval = 60) {
        self.initial = initial
        self.maximum = maximum
        self.stableAfter = stableAfter
        self.current = initial
    }

    /// The wait before the next start, given how long the last run lasted.
    public mutating func delay(afterRunOf uptime: TimeInterval) -> TimeInterval {
        if uptime >= stableAfter { current = initial }
        let wait = current
        current = min(current * 2, maximum)
        return wait
    }

    /// A deliberate restart (a grant flipped) waits for nothing.
    public mutating func reset() {
        current = initial
    }
}
