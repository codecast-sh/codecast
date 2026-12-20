import contextlib
import copy
import fcntl
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import named_sim as n
import recovery as r
from test_named_sim import Host, UDID, display


class RecoveryHost(Host):
    def __init__(self, root):
        super().__init__()
        self.root = root
        self.record_path = root / "input.quarantine.json"
        self.commands = []
        self.frames = [display("900:901:902")]
        self.old_boot = "123:456:789"
        record = {"schemaVersion": 2, "simulatorUDID": UDID,
                  "screenID": 1, "screenUUID": UDID,
                  "bootIdentity": self.old_boot, "reason": "uncertainInputCleanup",
                  "context": {"bootIdentity": self.old_boot, "nativePixelWidth": 1125,
                              "nativePixelHeight": 2436, "scale": 3}}
        n.write_new(self.record_path, n.encoded(record))

    def common(self, udid):
        return self.root / "input"

    def quarantine(self, udid):
        if not self.record_path.exists():
            return None
        raw = n.secure_read(self.record_path)
        st = self.record_path.stat()
        return {"path": str(self.record_path), "sha256": n.sha(raw),
                "inode": st.st_ino, "device": st.st_dev, "data": json.loads(raw)}

    def simctl(self, *args, **kwargs):
        self.commands.append(args)
        if args[0] == "shutdown":
            self.state = "Shutdown"
        elif args[0] == "boot":
            self.state = "Booted"
            self.old_boot = "900:901:902"


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.host = RecoveryHost(self.root)
        self.wrapper = n.Wrapper(self.host, self.root / "wrapper", "Codecast 1", "owner", settle=0)
        self.wrapper.claim()
        self.original = self.host.quarantine(UDID)
        self.epoch = patch.object(r, "launchd_identities",
                                 side_effect=lambda h, u: [] if h.state == "Shutdown" else [h.old_boot])
        self.epoch.start()

    def tearDown(self):
        self.epoch.stop()
        self.tmp.cleanup()

    def recover(self):
        return r.recover(self.wrapper, self.original["sha256"], True)

    def test_reset_keeps_record_during_shutdown_and_boot_then_archives(self):
        original_simctl = self.host.simctl
        def command(*args, **kwargs):
            self.assertTrue(self.host.record_path.exists())
            return original_simctl(*args, **kwargs)
        self.host.simctl = command
        result = self.recover()
        self.assertFalse(self.host.record_path.exists())
        self.assertEqual(n.sha(Path(result["archive"]).read_bytes()), self.original["sha256"])
        self.assertEqual([x[0] for x in self.host.commands], ["shutdown", "boot", "bootstatus"])
        self.assertFalse(any(x[0] == "input" for x in self.host.calls))
        self.assertFalse(result["oldCommandCompletionProved"])
        self.assertTrue((Path(result["receipt"]) / "prepared-success.json").exists())

    def test_wrong_hash_or_no_reboot_is_side_effect_free(self):
        for digest, reboot in [("0" * 64, True), (self.original["sha256"], False)]:
            with self.assertRaises(n.Refusal):
                r.recover(self.wrapper, digest, reboot)
        self.assertEqual(self.host.commands, [])
        self.assertTrue(self.host.record_path.exists())

    def test_same_boot_or_geometry_mismatch_keeps_original_sentinel(self):
        for changed in [display("123:456:789"), display("900:901:902")]:
            if changed["bootIdentity"] != "123:456:789":
                changed["activePanel"]["nativePixelWidth"] = 1234
            self.host.frames = [changed]
            with self.assertRaises(n.Refusal):
                self.recover()
            self.assertEqual(self.host.quarantine(UDID)["sha256"], self.original["sha256"])

    def test_failed_display_keeps_record_after_boot(self):
        self.host.frames = [{"not": "display"}]
        with self.assertRaises(n.Refusal):
            self.recover()
        self.assertTrue(self.host.record_path.exists())

    def test_replaced_same_bytes_inode_is_refused(self):
        raw = self.host.record_path.read_bytes()
        self.host.record_path.rename(self.root / "old")
        n.write_new(self.host.record_path, raw)
        with self.assertRaises(n.Refusal):
            r.same_record(self.host, UDID, self.original)

    def test_raced_record_never_archives_replacement(self):
        def replace(*args):
            self.host.record_path.write_bytes(b'{"changed":true}')
        with patch.object(r, "write_new", side_effect=replace):
            with self.assertRaises((n.Refusal, KeyError)):
                r.commit_archive(self.host, UDID, self.original, self.root, {"proof": True})
        self.assertTrue(self.host.record_path.exists())

    def test_proof_write_failure_preserves_quarantine(self):
        with patch.object(r, "write_new", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                r.commit_archive(self.host, UDID, self.original, self.root, {})
        self.assertTrue(self.host.record_path.exists())

    def test_lock_is_real_cross_process_flock_and_never_deleted(self):
        path = self.root / "shared.lock"
        with n.locked(path):
            code = "import fcntl,os,sys; f=os.open(sys.argv[1],os.O_RDWR); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)"
            result = subprocess.run(["python3", "-c", code, str(path)], capture_output=True)
            self.assertNotEqual(result.returncode, 0)
        inode = path.stat().st_ino
        with n.locked(path):
            self.assertEqual(path.stat().st_ino, inode)

    def test_cleanup_failure_does_not_clear_wrapper_stop(self):
        n.write_new(self.wrapper.stop_path, b'{"status":"uncertain"}')
        self.recover()
        self.assertTrue(self.wrapper.stop_path.exists())

    def test_boot_process_must_match_fresh_display(self):
        with patch.object(r, "launchd_identities",
                          side_effect=lambda h, u: [] if h.state == "Shutdown" else ["111:222:333"]):
            with self.assertRaises(n.Refusal):
                self.recover()
        self.assertTrue(self.host.record_path.exists())

    def test_expected_physical_panel_is_required_not_just_new_boot(self):
        identity = n.display_identity(display("900:901:902"), UDID)
        r.validate_recovery_display(identity, self.original, ["123:456:789"])
        for field, value in [("scale", 2), ("nativePixelHeight", 1)]:
            rec = copy.deepcopy(self.original)
            rec["data"]["context"][field] = value
            with self.assertRaises(n.Refusal):
                r.validate_recovery_display(identity, rec, ["123:456:789"])

    def test_continuation_requires_shutdown_and_never_retires_again(self):
        with self.assertRaises(n.Refusal):
            r.recover(self.wrapper, self.original["sha256"], True, resume_shutdown=True)
        self.assertEqual(self.host.commands, [])
        self.host.state = "Shutdown"
        lease = Path(str(self.host.common(UDID)) + ".lifetime.lock")
        with n.locked(lease), patch.object(r, "retire_broker") as retire:
            with self.assertRaises(n.Refusal):
                r.recover(self.wrapper, self.original["sha256"], True, resume_shutdown=True)
            retire.assert_not_called()
        self.assertTrue(self.host.record_path.exists())

    def test_bounded_lease_wait_does_not_reboot_signal_or_change_record(self):
        self.host.state = "Shutdown"
        lease = Path(str(self.host.common(UDID)) + ".lifetime.lock")
        with n.locked(lease):
            with self.assertRaises(n.Refusal):
                with r.recovery_lease(self.host, self.wrapper.name, UDID, lease, self.original, timeout=0):
                    self.fail("busy lease admitted")
        self.assertEqual(self.host.commands, [])
        self.assertEqual(self.host.quarantine(UDID)["sha256"], self.original["sha256"])


if __name__ == "__main__":
    unittest.main()
