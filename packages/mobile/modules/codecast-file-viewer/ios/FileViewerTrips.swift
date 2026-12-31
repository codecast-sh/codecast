// How many times the app has entered the background, and when, so that a tap
// can be given the count as it was when the finger lifted.
//
// JS handles a press late when it is busy. If the person goes home in between, the
// count read at the press is already one higher and would match the open. The press
// carries the time of the touch (UITouch.timestamp, the system uptime clock), and the
// count at that time is what the open belongs to. Only the last few entries are kept.

import Foundation

struct FileViewerTrips {
    static let keep = 8

    private(set) var count = 0
    private var recent: [(at: TimeInterval, count: Int)] = []

    /// The app entered the background at `uptime` (seconds of system uptime).
    mutating func enter(at uptime: TimeInterval) {
        count += 1
        recent.append((uptime, count))
        if recent.count > Self.keep { recent.removeFirst(recent.count - Self.keep) }
    }

    /// The count as it was at `uptime`. Without a usable time (none, zero or less) it is the count now, and
    /// so it is for a time that has not come yet. A time older than every entry kept gives the count before
    /// the oldest of them.
    func count(at uptime: TimeInterval?) -> Int {
        guard let uptime, uptime > 0 else { return count }
        let before = count - recent.count
        return before + recent.filter { $0.at <= uptime }.count
    }
}
