#!/usr/bin/env python3
"""Explicit-custody, no-replay wrapper for named simulators and AXe 2.3.0.

Not a pool allocator. Read README.md before recovery. JSON stdout is a receipt,
never proof that the app accepted input. All failures exit nonzero.
"""
import argparse
import contextlib
import ctypes
import datetime
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time
import uuid

AXE_VERSION = "2.3.0"
INPUTS = {"tap", "swipe", "gesture", "button", "key", "key-sequence", "key-combo", "type"}


class Refusal(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Refusal(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def encoded(value):
    return (json.dumps(value, sort_keys=True, indent=2, allow_nan=False) + "\n").encode()


def private_dir(path):
    missing = []
    current = path
    while not current.exists():
        missing.append(current)
        current = current.parent
    for entry in reversed(missing):
        try:
            entry.mkdir(mode=0o700)
        except FileExistsError:
            pass
        sync_dir(entry.parent)
    s = path.lstat()
    require(stat.S_ISDIR(s.st_mode) and s.st_uid == os.getuid() and not s.st_mode & 0o077,
            "State directory must be private, owned, and not a symlink")


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_new(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "wb", closefd=False) as out:
            out.write(data)
            out.flush()
            os.fsync(fd)
    finally:
        os.close(fd)
    sync_dir(path.parent)


def secure_read(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        raise
    except OSError as error:
        raise Refusal("Cannot open state record safely") from error
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
                and not info.st_mode & 0o077 and info.st_nlink == 1
                and 0 < info.st_size <= 262144, "Unsafe or oversized state record")
        with os.fdopen(fd, "rb", closefd=False) as src:
            data = src.read(262145)
        require(len(data) == info.st_size, "State record changed during read")
        return data
    except OSError as error:
        raise Refusal("Cannot read state record safely") from error
    finally:
        os.close(fd)


def read_optional(path):
    try:
        return secure_read(path)
    except FileNotFoundError:
        return None


@contextlib.contextmanager
def locked(path):
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        s = os.fstat(fd)
        require(stat.S_ISREG(s.st_mode) and s.st_uid == os.getuid()
                and not s.st_mode & 0o077 and s.st_nlink == 1, "Unsafe lock")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise Refusal("Device is busy; no operation started") from error
        yield fd
    finally:
        os.close(fd)


def endpoint(udid, developer, version, tmp, uid):
    # Inputs use Foundation URL canonicalization, like AXe. os.path.realpath
    # adds /private to /var and changes the socket-length fallback decision.
    def fnv(value):
        h = 0xcbf29ce484222325
        for b in value.encode():
            h = ((h ^ b) * 0x100000001b3) & ((1 << 64) - 1)
        return format(h, "x")
    filename = f"{fnv(str(uuid.UUID(udid)).upper())}-{fnv(developer)}-v{version}.sock"
    for root in [tmp, "/tmp"]:
        path = Path(root) / f"axe-hid-{uid}" / filename
        if len(str(path).encode()) < 104:
            return path
    raise Refusal("AXe endpoint path is too long")


def common_endpoint(udid, tmp, uid):
    return endpoint(udid, "/candidate-device-input", 3, tmp, uid)


def classify(code, envelope):
    if not isinstance(envelope, dict) or envelope.get("schema") != "axe.output.command-result" \
            or envelope.get("schemaVersion") != "1" or type(envelope.get("didError")) is not bool:
        return "unknown_failure"
    if code == 0 and envelope["didError"] is False:
        return "tool_completed"
    error = envelope.get("error")
    return {"quarantined": "quarantined", "cleanupUncertain": "cleanup_uncertain",
            "inputFailed": "input_uncertain", "rejectedBeforeInput": "rejected_before_input"
            }.get(error.get("code") if isinstance(error, dict) else None, "unknown_failure")


def display_identity(data, udid):
    require(isinstance(data, dict) and data.get("requestedSimulatorUDID") == udid,
            "Display target mismatch")
    require(isinstance(data.get("bootIdentity"), str)
            and re.fullmatch(r"\d+:\d+:\d+", data["bootIdentity"]), "Missing boot identity")
    panels = data.get("panels")
    require(isinstance(panels, list) and len(panels) == 1,
            "Recovery currently supports one integrated display only")
    p = data.get("activePanel")
    require(isinstance(p, dict) and p == panels[0], "Active display differs from catalog")
    ident = p.get("identity", {})
    require(type(ident.get("displayID")) is int and ident["displayID"] > 0
            and isinstance(ident.get("uniqueID"), str), "Missing screen identity")
    try:
        uuid.UUID(ident["uniqueID"])
    except (ValueError, TypeError) as error:
        raise Refusal("Invalid screen UUID") from error
    for field in ["nativePixelWidth", "nativePixelHeight", "pointScale", "boundsWidth", "boundsHeight"]:
        v = p.get(field)
        require(type(v) in (int, float) and math.isfinite(v) and v > 0, "Invalid display geometry")
    require(p.get("boundsOriginX") == 0 and p.get("boundsOriginY") == 0
            and p.get("currentOrientation") in ("rot0", "rot90", "rot180", "rot270"),
            "Unsupported display origin or orientation")
    interval = data.get("readInterval", {})
    start, end = interval.get("startedUptime"), interval.get("finishedUptime")
    require(type(start) in (int, float) and type(end) in (int, float)
            and math.isfinite(start) and math.isfinite(end) and 0 <= start <= end,
            "Missing display read interval")
    return {"bootIdentity": data["bootIdentity"], "panel": p}


class Host:
    def __init__(self, axe):
        require(sys.platform == "darwin", "Named simulator operations require macOS")
        self.axe = Path(axe).resolve(strict=True)
        require(not os.environ.get("AXE_DEVICE_SET_PATH") and not os.environ.get("SIMULATOR_DEVICE_SET_PATH"),
                "Custom device sets are not supported")
        self.developer = self.command(["xcode-select", "-p"]).stdout.decode().strip()
        self.tmp, self.developer, candidate, executable = self.foundation_paths([
            os.environ.get("TMPDIR", tempfile.gettempdir()), self.developer,
            "/candidate-device-input", str(self.axe)])
        self.axe = Path(executable)
        require(candidate == "/candidate-device-input", "Unexpected AXe common identity directory")
        result = self.command([str(self.axe), "--version"])
        require(result.returncode == 0 and result.stdout.decode().strip() in (AXE_VERSION, "v" + AXE_VERSION),
                "This recovery protocol is pinned to AXe 2.3.0")

    def foundation_paths(self, paths):
        source = ('import Foundation; let p = CommandLine.arguments.dropFirst().map {'
                  ' URL(fileURLWithPath: $0, isDirectory: true).standardizedFileURL'
                  '.resolvingSymlinksInPath().path };'
                  ' print(String(data: try JSONEncoder().encode(p), encoding: .utf8)!)')
        result = self.command(["xcrun", "swift", "-e", source, *paths], timeout=60)
        require(result.returncode == 0, "Cannot resolve AXe paths with Foundation")
        values = json.loads(result.stdout)
        require(len(values) == len(paths) and all(isinstance(p, str) and p.startswith("/") for p in values),
                "Unexpected Foundation path result")
        return values

    def command(self, args, timeout=30, stdin=None):
        return subprocess.run(args, input=stdin, capture_output=True, timeout=timeout, check=False)

    def simctl(self, *args, timeout=30):
        result = self.command(["xcrun", "simctl", *args], timeout)
        require(result.returncode == 0, "simctl failed; inspect the device before continuing")
        return result

    def resolve(self, name):
        data = json.loads(self.simctl("list", "devices", "--json").stdout)
        found = [{**d, "runtime": rt} for rt, rows in data["devices"].items()
                 for d in rows if d["name"] == name and d.get("isAvailable")]
        require(len(found) == 1, "Expected exactly one available simulator with that name")
        return found[0]

    def command_json(self, args, receipt, timeout=30, stdin=None):
        try:
            result = self.command([str(self.axe), "--output", "json", *args], timeout, stdin)
            write_new(receipt / "stdout.json", result.stdout or b"\n")
            write_new(receipt / "stderr.txt", result.stderr or b"\n")
            try:
                return result.returncode, json.loads(result.stdout)
            except ValueError:
                return result.returncode, None
        except subprocess.TimeoutExpired:
            # The client was killed; a detached broker may remain. Never retry input.
            return -1, None

    def axe_input(self, args, udid, receipt):
        stdin = sys.stdin.buffer.read() if args[0] == "type" else None
        return self.command_json([args[0], "--udid", udid, "--verbose", *args[1:]],
                                 receipt, timeout=120, stdin=stdin)

    def read_display(self, udid, receipt):
        start = time.monotonic()
        code, data = self.command_json(["displays", "--udid", udid, "--verbose"], receipt)
        end = time.monotonic()
        require(classify(code, data) == "tool_completed", "AXe display observation failed")
        result = data["data"]["result"]
        interval = result.get("readInterval", {})
        # Both Python monotonic and Swift systemUptime use mach_absolute_time on macOS.
        require(start - 0.1 <= interval.get("startedUptime", -1)
                <= interval.get("finishedUptime", -1) <= end + 0.1,
                "Display read was not made during this invocation")
        display_identity(result, udid)
        return result

    def screenshot(self, udid, receipt):
        path = receipt / "screen.png"
        self.simctl("io", udid, "screenshot", "--type=png", str(path))
        data = path.read_bytes()
        require(data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) > 24, "Invalid screenshot")
        return {"path": str(path), "sha256": sha(data),
                "pixels": list(struct.unpack(">II", data[16:24]))}

    def common(self, udid):
        path = common_endpoint(udid, self.tmp, os.getuid())
        private_dir(path.parent)
        return path

    def quiescent(self, udid):
        return locked(Path(str(self.common(udid)) + ".lifetime.lock"))

    def quarantine(self, udid):
        path = Path(str(self.common(udid)) + ".quarantine.json")
        raw = read_optional(path)
        if raw is None:
            return None
        data = json.loads(raw)
        require(data.get("simulatorUDID") == udid and data.get("schemaVersion") == 2
                and data.get("reason") == "uncertainInputCleanup"
                and data.get("context", {}).get("bootIdentity") == data.get("bootIdentity")
                and re.fullmatch(r"\d+:\d+:\d+", data.get("bootIdentity", ""))
                and os.path.realpath(data.get("developerDirectory", "")) == os.path.realpath(self.developer),
                "Unsupported quarantine; preserve it for manual investigation")
        s = path.lstat()
        return {"path": str(path), "sha256": sha(raw), "inode": s.st_ino,
                "device": s.st_dev, "data": data}


class Wrapper:
    def __init__(self, host, root, name, owner, settle=0.5):
        require(re.fullmatch(r"[A-Za-z0-9_-]{1,80}", owner), "Invalid custody owner")
        require(name and len(name) <= 100, "Invalid device name")
        self.host, self.root, self.name, self.owner, self.settle = host, Path(root), name, owner, settle
        private_dir(self.root)
        self.device_dir = self.root / sha(name.encode())[:20]
        private_dir(self.device_dir)
        self.claim_path = self.device_dir / "custody.json"
        self.stop_path = self.device_dir / "stop.json"

    def receipt_dir(self, kind):
        path = self.device_dir / (datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S")
                                  + "-" + kind + "-" + uuid.uuid4().hex[:8])
        private_dir(path)
        return path

    def claim(self):
        device = self.host.resolve(self.name)
        current = read_optional(self.claim_path)
        if current is not None:
            claim = json.loads(current)
            require(claim["owner"] == self.owner and claim["udid"] == device["udid"],
                    "Device has another owner or was recreated")
        else:
            write_new(self.claim_path, encoded({"name": self.name, "udid": device["udid"],
                                               "owner": self.owner, "runtime": device["runtime"]}))
        return {"status": "custody_recorded", "device": device, "owner": self.owner}

    def target(self):
        claim = json.loads(secure_read(self.claim_path))
        device = self.host.resolve(self.name)
        require(claim["owner"] == self.owner and claim["name"] == self.name
                and claim["udid"] == device["udid"] and claim["runtime"] == device["runtime"],
                "Custody or device identity changed")
        return device

    def observe(self):
        receipt = self.receipt_dir("observe")
        try:
            device = self.target()
            require(device["state"] == "Booted", "Device is not booted")
            reads = []
            for i in range(2):
                if i:
                    time.sleep(self.settle)
                part = receipt / str(i)
                private_dir(part)
                require(self.target()["udid"] == device["udid"], "Target changed")
                reads.append(display_identity(self.host.read_display(device["udid"], part), device["udid"]))
            require(reads[0] == reads[1], "Boot or display changed while observing")
            shot = self.host.screenshot(device["udid"], receipt)
            # A screenshot alone is never input-completion or contact-release proof.
            result = {"status": "fresh_display", "identity": reads[-1], "screenshot": shot,
                      "inputOutcomeVerified": False, "heldContactsVerified": False}
        except (Refusal, OSError, ValueError, KeyError, subprocess.TimeoutExpired) as error:
            result = {"status": "observation_failed", "reason": str(error)}
        result["receipt"] = str(receipt)
        write_new(receipt / "result.json", encoded(result))
        return result

    def input(self, args):
        require(args and args[0] in INPUTS, "Only complete, single input commands are supported")
        forbidden = {"--udid", "--device-set", "--output", "--agent", "--help", "--version",
                     "--verbose", "--input-mode", "--snapshot-id", "--ref",
                     "--until-id", "--until-label", "--max-swipes"}
        require(not any(a.split("=")[0] in forbidden for a in args[1:]), "Target/output overrides are forbidden")
        require(args[0] != "type" or args[1:] == ["--stdin"], "Typing accepts only non-secret stdin")
        device = self.target()
        require(device["state"] == "Booted", "Device is not booted")
        require(read_optional(self.stop_path) is None, "Input stopped: inspect and acknowledge the saved failure first")
        require(self.host.quarantine(device["udid"]) is None, "AXe quarantine requires explicit recovery")
        receipt = self.receipt_dir("input")
        # Persist BEFORE dispatch: crashes, interrupts and unknown responses cannot permit the next input.
        write_new(self.stop_path, encoded({"receipt": str(receipt), "udid": device["udid"],
                                          "owner": self.owner, "status": "dispatch_started"}))
        code, envelope = self.host.axe_input(args, device["udid"], receipt)
        status = classify(code, envelope)
        result = {"status": status, "exitCode": 0 if status == "tool_completed" else 20,
                  "inputReplayed": False, "appOutcomeVerified": False, "receipt": str(receipt),
                  "quarantine": self.host.quarantine(device["udid"])}
        if status != "tool_completed":
            result["observation"] = self.observe()
            result["stopSHA256"] = sha(secure_read(self.stop_path))
        write_new(receipt / "result.json", encoded(result))
        if status == "tool_completed":
            # No other wrapper operation can run while the caller holds device.lock.
            self.stop_path.unlink()
            sync_dir(self.device_dir)
        return result

    def acknowledge(self, expected, inspected):
        require(inspected, "Inspect the saved screen before acknowledging; no input will be replayed")
        raw = secure_read(self.stop_path)
        require(sha(raw) == expected, "Stop receipt hash differs")
        require(self.host.quarantine(self.target()["udid"]) is None, "Quarantine cannot be acknowledged away")
        # Pixels do not prove a detached request has settled. Hold AXe's actual
        # common input lease while acknowledging, or keep the stop in place.
        with self.host.quiescent(self.target()["udid"]):
            observation = self.observe()
            require(observation["status"] == "fresh_display", "Cannot establish fresh display")
            require(self.host.quarantine(self.target()["udid"]) is None
                    and secure_read(self.stop_path) == raw, "Failure state changed")
            write_new(Path(observation["receipt"]) / "acknowledged.json",
                      encoded({"stopSHA256": expected, "operatorInspected": True,
                               "commonLeaseHeld": True, "inputReplayed": False}))
            self.stop_path.unlink()
            sync_dir(self.device_dir)
        return {"status": "inspection_acknowledged", "inputReplayed": False, "observation": observation}

    def release(self, clean):
        require(clean, "Clean the simulator before releasing custody")
        device = self.target()
        require(read_optional(self.stop_path) is None and self.host.quarantine(device["udid"]) is None,
                "A stopped or quarantined device cannot be handed back as clean")
        receipt = self.receipt_dir("release")
        write_new(receipt / "result.json", encoded({"status": "released", "operatorDeclaredClean": True,
                                                  "device": device, "owner": self.owner}))
        self.claim_path.rename(receipt / "custody.json")
        sync_dir(self.device_dir)
        return {"status": "released", "receipt": str(receipt), "operatorDeclaredClean": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--name", required=True)
    parser.add_argument("--owner", required=True, help="Announced rota owner; does not replace team coordination")
    parser.add_argument("--axe", default=os.environ.get("AXE_BIN"))
    parser.add_argument("--state", type=Path, default=Path.home() / ".codecast/sim/named")
    sub = parser.add_subparsers(dest="verb", required=True)
    sub.add_parser("claim")
    sub.add_parser("observe")
    sub.add_parser("inspect")
    run = sub.add_parser("input")
    run.add_argument("args", nargs=argparse.REMAINDER)
    ack = sub.add_parser("acknowledge")
    ack.add_argument("--stop-sha256", required=True)
    ack.add_argument("--inspected", action="store_true")
    rel = sub.add_parser("release")
    rel.add_argument("--clean", action="store_true")
    recovery = sub.add_parser("recover")
    recovery.add_argument("--quarantine-sha256", required=True)
    recovery.add_argument("--reboot", action="store_true")
    recovery.add_argument("--resume-shutdown", action="store_true",
                          help="Require already Shutdown and free lease; never signal a broker")
    args = parser.parse_args()
    try:
        require(args.axe, "Set AXE_BIN or --axe to the pinned executable")
        host = Host(args.axe)
        wrapper = Wrapper(host, args.state, args.name, args.owner)
        with locked(wrapper.device_dir / "device.lock"):
            if args.verb == "claim":
                result = wrapper.claim()
            elif args.verb == "observe":
                result = wrapper.observe()
                result["exitCode"] = 0 if result["status"] == "fresh_display" else 20
            elif args.verb == "input":
                result = wrapper.input(args.args[1:] if args.args[:1] == ["--"] else args.args)
            elif args.verb == "inspect":
                target = wrapper.target()
                stop = read_optional(wrapper.stop_path)
                result = {"status": "inspected", "device": target,
                          "quarantine": host.quarantine(target["udid"]),
                          "stop": json.loads(stop) if stop else None,
                          "stopSHA256": sha(stop) if stop else None}
            elif args.verb == "acknowledge":
                result = wrapper.acknowledge(args.stop_sha256, args.inspected)
            elif args.verb == "release":
                result = wrapper.release(args.clean)
            else:
                from recovery import recover
                result = recover(wrapper, args.quarantine_sha256, args.reboot, args.resume_shutdown)
        print(encoded(result).decode(), end="")
        return result.get("exitCode", 0)
    except (Refusal, OSError, ValueError, KeyError, subprocess.TimeoutExpired) as error:
        print(encoded({"status": "refused", "reason": str(error), "inputReplayed": False}).decode(), end="")
        return 20


if __name__ == "__main__":
    # recovery imports this module. Keep one exception/class identity when this
    # file is invoked directly rather than imported by the tests.
    sys.modules["named_sim"] = sys.modules[__name__]
    sys.exit(main())
