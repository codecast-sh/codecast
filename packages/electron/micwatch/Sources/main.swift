// Which apps are using a microphone right now: one bundle id per line, for
// every process whose Core Audio input is running. The desktop shell runs
// this on its meeting-detection tick (meetingDetector.js) to tell a Slack
// huddle from Slack merely being open, which a process list cannot.
//
// It reads Core Audio's process objects (macOS 14.2 and later) and nothing
// else: no audio, no device names, no permission prompt. On an older macOS
// it prints nothing and exits 3, and the shell does not offer Slack huddles.
import CoreAudio
import Foundation

func global(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
}

func uint32(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> UInt32 {
    var address = global(selector)
    var value: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    return AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value) == noErr ? value : 0
}

func bundleId(_ object: AudioObjectID) -> String? {
    var address = global(kAudioProcessPropertyBundleID)
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value) == noErr, let s = value else { return nil }
    return s.takeRetainedValue() as String
}

func processObjects() -> [AudioObjectID]? {
    var address = global(kAudioHardwarePropertyProcessObjectList)
    let system = AudioObjectID(kAudioObjectSystemObject)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return nil }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &ids) == noErr else { return nil }
    return ids
}

guard #available(macOS 14.2, *) else { exit(3) }
guard let objects = processObjects() else { exit(2) }
var seen = Set<String>()
for object in objects where uint32(object, kAudioProcessPropertyIsRunningInput) != 0 {
    if let id = bundleId(object), !id.isEmpty, seen.insert(id).inserted { print(id) }
}
