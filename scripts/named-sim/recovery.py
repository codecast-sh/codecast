"""AXe 2.3.0 quarantine recovery by guest epoch reset, never input retry.

The quarantine is retained through shutdown, exact broker retirement and fresh
boot verification. No lock or socket is deleted. Unknown schemas fail closed.
"""
import contextlib
import ctypes
import errno
import json
import os
from pathlib import Path
import signal
import socket
import stat
import struct
import time

from named_sim import (Refusal, require, secure_read, write_new, encoded, sha,
                       sync_dir, private_dir, locked, endpoint, display_identity)


class BSDInfo(ctypes.Structure):
    # Darwin sys/proc_info.h, PROC_PIDTBSDINFO=3 (not a guessed ps timestamp).
    _fields_ = [(k, ctypes.c_uint32) for k in (
        "flags", "status", "xstatus", "pid", "ppid", "uid", "gid", "ruid", "rgid",
        "svuid", "svgid", "reserved")] + [
        ("comm", ctypes.c_char * 16), ("name", ctypes.c_char * 32)] + [
        (k, ctypes.c_uint32) for k in ("nfiles", "pgid", "pjobc", "tdev", "tpgid")
    ] + [("nice", ctypes.c_int32), ("seconds", ctypes.c_uint64), ("micros", ctypes.c_uint64)]


def process_info(pid):
    lib = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    info = BSDInfo()
    count = lib.proc_pidinfo(pid, 3, 0, ctypes.byref(info), ctypes.sizeof(info))
    if count == 0 and ctypes.get_errno() == errno.ESRCH:
        return None
    require(count == ctypes.sizeof(info), "Process identity unreadable (not evidence of absence)")
    return {"pid": info.pid, "uid": info.uid, "bootIdentity": f"{info.pid}:{info.seconds}:{info.micros}"}


def process_args(pid):
    libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN / KERN_PROCARGS2
    size = ctypes.c_size_t(0)
    require(libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) == 0
            and 4 < size.value <= 2 * 1024 * 1024, "Cannot size process arguments")
    buffer = ctypes.create_string_buffer(size.value)
    require(libc.sysctl(mib, 3, buffer, ctypes.byref(size), None, 0) == 0, "Cannot read process arguments")
    raw = buffer.raw[:size.value]
    argc = struct.unpack("i", raw[:4])[0]
    require(0 < argc < 4096, "Invalid process argument count")
    pos = raw.index(b"\0", 4) + 1  # executable path, then padding
    while pos < len(raw) and raw[pos] == 0:
        pos += 1
    # Do not retain, print or serialize the environment after argv.
    result = raw[pos:].split(b"\0", argc)[:argc]
    require(len(result) == argc, "Incomplete process arguments")
    return [part.decode("utf-8", "strict") for part in result]


def process_path(pid):
    lib = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    buf = ctypes.create_string_buffer(4096)
    require(lib.proc_pidpath(pid, buf, len(buf)) > 0, "Cannot read broker executable")
    return os.path.realpath(buf.value.decode())


def launchd_identities(host, udid):
    result = host.command(["/bin/ps", "-axo", "pid=,comm="])
    require(result.returncode == 0, "Cannot enumerate boot processes")
    identities = []
    for line in result.stdout.decode().splitlines():
        fields = line.strip().split(None, 1)
        if len(fields) != 2 or Path(fields[1]).name != "launchd_sim":
            continue
        pid = int(fields[0])
        before = process_info(pid)
        require(before is not None, "Boot process changed during enumeration")
        args = process_args(pid)
        if any(udid.lower() in arg.lower() for arg in args):
            require(before == process_info(pid), "Boot process changed during read")
            identities.append(before["bootIdentity"])
    return identities


def stopped(host, name, udid):
    device = host.resolve(name)
    require(device["udid"] == udid and device["state"] == "Shutdown", "Guest is not confirmed Shutdown")
    require(launchd_identities(host, udid) == [], "A boot process still exists")


def hello(host, udid):
    path = endpoint(udid, host.developer, 96, host.tmp, os.getuid())
    s = path.lstat()
    require(stat.S_ISSOCK(s.st_mode) and s.st_uid == os.getuid(), "Unsafe broker endpoint")
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(2)
        connection.connect(str(path))
        # Read only the server greeting. Never write a broker request.
        def read(count):
            data = b""
            while len(data) < count:
                part = connection.recv(count - len(data))
                require(part, "Incomplete broker greeting")
                data += part
            return data
        length = struct.unpack(">I", read(4))[0]
        require(0 < length <= 65536, "Oversized broker greeting")
        data = json.loads(read(length))
    require(data.get("version") == 96 and data.get("udid") == udid
            and type(data.get("workerPID")) is int, "Unexpected broker greeting")
    build = data.get("build", {})
    info = host.axe.stat()
    expected = {"executable": str(host.axe), "device": info.st_dev, "inode": info.st_ino,
                "bytes": info.st_size, "modifiedSeconds": info.st_mtime_ns // 10**9,
                "modifiedNanoseconds": info.st_mtime_ns % 10**9}
    require(build == expected, "Broker build differs: " + ",".join(
        k for k in expected if build.get(k) != expected[k]))
    return data


def lease_holder(host, lease):
    """Busy flock + complete unique-opener inventory; macOS lsof cannot mark flock."""
    try:
        with locked(lease):
            pass
    except Refusal as error:
        require(str(error) == "Device is busy; no operation started", str(error))
    else:
        raise Refusal("Lease is free; no process may be retired")
    before = lease.lstat()
    result = host.command(["/usr/sbin/lsof", "-nP", "-F", "pufDin", "--", str(lease)])
    require(result.returncode == 0 and not result.stderr, "Cannot establish complete lease inventory")
    pid = uid = None
    files = []
    item = None
    for line in result.stdout.decode().splitlines():
        tag, value = line[:1], line[1:]
        if tag == "p":
            pid = int(value)
        elif tag == "u":
            uid = int(value)
        elif tag == "f":
            item = {"pid": pid, "uid": uid, "fd": value}
            files.append(item)
        elif tag in ("i", "D", "n") and item is not None:
            item[tag] = value
    info = lease.lstat()
    require((before.st_dev, before.st_ino) == (info.st_dev, info.st_ino), "Lease file changed")
    holders = [f for f in files if f.get("i") == str(info.st_ino)
               and f.get("D") == hex(info.st_dev)
               and os.path.realpath(f.get("n", "")) == os.path.realpath(lease)]
    require(holders and len(holders) == len(files)
            and len({f["pid"] for f in holders}) == 1
            and all(f["uid"] == os.getuid() for f in holders), "Ambiguous lease owner")
    return holders[0]["pid"]


def retire_broker(host, name, udid, lease, evidence, record):
    stopped(host, name, udid)
    greeting = hello(host, udid)
    pid = greeting["workerPID"]
    require(pid == lease_holder(host, lease), "Greeting and common lease holder differ")
    identity = process_info(pid)
    require(identity is not None and identity["uid"] == os.getuid(), "Broker is not owned by this user")
    def correct_args():
        args = process_args(pid)
        return len(args) == 4 and os.path.realpath(args[0]) == os.path.realpath(host.axe) \
            and args[1:] == ["hid-broker", "--udid", udid]
    require(process_path(pid) == os.path.realpath(host.axe) and correct_args(),
            "Broker executable or argv differs")
    write_new(evidence / "broker-before-term.json",
              encoded({"identity": identity, "hello": greeting, "leaseInode": lease.stat().st_ino}))
    # Revalidate all destructive-action guards immediately before one targeted TERM.
    stopped(host, name, udid)
    require(process_info(pid) == identity and process_path(pid) == os.path.realpath(host.axe)
            and correct_args() and lease_holder(host, lease) == pid,
            "Broker changed before retirement")
    same_record(host, udid, record)
    require(process_info(pid) == identity, "Broker changed after lease enumeration")
    os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        current = process_info(pid)
        if current is None or current != identity:
            return
        time.sleep(0.1)
    raise Refusal("Pinned broker did not retire; quarantine retained (no SIGKILL)")


def same_record(host, udid, initial):
    current = host.quarantine(udid)
    require(current is not None and all(current[k] == initial[k] for k in
            ("path", "sha256", "inode", "device")), "Quarantine changed; recovery refused")
    return current


@contextlib.contextmanager
def recovery_lease(host, name, udid, lease, record, timeout=5):
    """Bounded lock readiness only; never resend a command or retire twice."""
    deadline = time.monotonic() + timeout
    while True:
        stopped(host, name, udid)
        same_record(host, udid, record)
        manager = locked(lease)
        try:
            fd = manager.__enter__()
        except Refusal as error:
            require(str(error) == "Device is busy; no operation started", str(error))
            require(time.monotonic() < deadline, "Common lease did not settle; quarantine retained")
            time.sleep(0.1)
            continue
        try:
            yield fd
        finally:
            manager.__exit__(None, None, None)
        return


def validate_recovery_display(identity, record, old_boots):
    require(identity["bootIdentity"] not in old_boots, "Recovery did not establish a new guest epoch")
    panel, context = identity["panel"], record["data"]["context"]
    require(panel["identity"]["displayID"] == record["data"]["screenID"]
            and panel["identity"]["uniqueID"] == record["data"]["screenUUID"]
            and panel["nativePixelWidth"] == context["nativePixelWidth"]
            and panel["nativePixelHeight"] == context["nativePixelHeight"]
            and panel["pointScale"] == context["scale"],
            "Fresh display does not match quarantined physical display")


def commit_archive(host, udid, initial, evidence, proof, final_guard=lambda: None):
    same_record(host, udid, initial)
    path = Path(initial["path"])
    # Archive on the SAME filesystem. Save durable success proof before removing
    # the sentinel, so a crash after rename remains auditable and replay-free.
    archive = path.parent / (path.name + ".recovered-" + evidence.name)
    require(not archive.exists(), "Recovery archive already exists")
    write_new(evidence / "prepared-success.json", encoded(proof))
    final_guard()
    same_record(host, udid, initial)
    libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    # Darwin renamex_np(RENAME_EXCL): atomic, same-filesystem, no overwrite.
    require(libc.renamex_np(os.fsencode(path), os.fsencode(archive), 4) == 0,
            "Quarantine archive failed; no replacement is permitted")
    sync_dir(path.parent)
    write_new(evidence / "committed.json", encoded({"archive": str(archive), "sha256": initial["sha256"]}))
    return archive


def recover(wrapper, expected_hash, reboot, resume_shutdown=False):
    require(reboot, "Recovery requires explicit --reboot; same-boot observation cannot prove release")
    host = wrapper.host
    device = wrapper.target()
    udid = device["udid"]
    original = host.quarantine(udid)
    require(original is not None and original["sha256"] == expected_hash, "Quarantine hash does not match")
    require(not resume_shutdown or device["state"] == "Shutdown", "Continuation requires a Shutdown guest")
    evidence = wrapper.receipt_dir("recover")
    write_new(evidence / "original.json", secure_read(Path(original["path"])))
    old_boots = launchd_identities(host, udid)
    require(len(old_boots) <= 1, "Ambiguous original boot identity")
    old_boots.append(original["data"]["bootIdentity"])
    write_new(evidence / "started.json", encoded({"udid": udid, "oldBoots": old_boots,
               "quarantineSHA256": expected_hash, "inputReplayed": False,
               "resumeShutdown": resume_shutdown}))
    if device["state"] != "Shutdown":
        host.simctl("shutdown", udid, timeout=60)
    stopped(host, wrapper.name, udid)
    same_record(host, udid, original)
    lease = Path(str(host.common(udid)) + ".lifetime.lock")
    # Probe availability without ever deleting the lock file.
    busy = False
    try:
        with locked(lease):
            pass
    except Refusal as error:
        require(str(error) == "Device is busy; no operation started", str(error))
        busy = True
    if busy:
        require(not resume_shutdown, "Continuation found a busy lease; no broker was signalled")
        retire_broker(host, wrapper.name, udid, lease, evidence, original)
    with recovery_lease(host, wrapper.name, udid, lease, original):
        stopped(host, wrapper.name, udid)
        same_record(host, udid, original)
        host.simctl("boot", udid, timeout=60)
        host.simctl("bootstatus", udid, "-b", timeout=180)
        observation = wrapper.observe()
        require(observation["status"] == "fresh_display", "Fresh-boot observation failed; quarantine retained")
        identity = observation["identity"]
        validate_recovery_display(identity, original, old_boots)
        require(launchd_identities(host, udid) == [identity["bootIdentity"]], "Boot readbacks disagree")
        same_record(host, udid, original)
        final_dir = evidence / "final-display"
        private_dir(final_dir)
        final = display_identity(host.read_display(udid, final_dir), udid)
        require(final == identity and wrapper.target()["state"] == "Booted",
                "Boot/display changed before recovery commit")
        proof = {"status": "guest_epoch_reset", "udid": udid, "oldBoots": old_boots,
                 "newIdentity": final, "observation": observation, "inputReplayed": False,
                 "oldCommandCompletionProved": False, "commonLeaseHeld": True}
        def final_guard():
            require(launchd_identities(host, udid) == [identity["bootIdentity"]]
                    and wrapper.target()["state"] == "Booted", "Boot changed after proof was saved")
        archive = commit_archive(host, udid, original, evidence, proof, final_guard)
        # A previous wrapper failure remains separately inspectable; do not erase it.
        return {**proof, "archive": str(archive), "receipt": str(evidence),
                "next": "Inspect the fresh screen, acknowledge any wrapper stop, then issue a new neutral input once."}
