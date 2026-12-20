import copy
import contextlib
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest

import named_sim as n

UDID = "11111111-2222-3333-4444-555555555555"


def output(error=None):
    return {"schema": "axe.output.command-result", "schemaVersion": "1",
            "didError": bool(error), "command": "tap", "data": {},
            **({"error": {"code": error, "message": "not interpreted"}} if error else {})}


def display(boot="123:456:789"):
    panel = {"identity": {"displayID": 1, "uniqueID": UDID},
             "boundsWidth": 1125, "boundsHeight": 2436,
             "nativePixelWidth": 1125, "nativePixelHeight": 2436,
             "boundsOriginX": 0, "boundsOriginY": 0, "pointScale": 3,
             "currentOrientation": "rot0", "nativeOrientation": "rot0", "primary": True}
    return {"requestedSimulatorUDID": UDID, "bootIdentity": boot,
            "activePanel": panel, "panels": [panel],
            "readInterval": {"startedUptime": 1, "finishedUptime": 2}}


class Host:
    """Only the process boundary is supplied; wrapper and filesystem are real."""
    def __init__(self):
        self.calls = []
        self.result = (1, output("inputFailed"))
        self.frames = [display(), display()]
        self.record = None
        self.state = "Booted"

    def resolve(self, name):
        return {"name": name, "udid": UDID, "runtime": "iOS-26-0",
                "state": self.state, "available": True}

    def axe_input(self, args, udid, receipt):
        self.calls.append(("input", tuple(args), udid))
        return self.result

    def read_display(self, udid, receipt):
        self.calls.append(("display", udid))
        return copy.deepcopy(self.frames.pop(0) if len(self.frames) > 1 else self.frames[0])

    def screenshot(self, udid, receipt):
        self.calls.append(("screenshot", udid))
        return {"sha256": "a" * 64}

    def quarantine(self, udid):
        return self.record

    def quiescent(self, udid):
        return contextlib.nullcontext()


class WrapperTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.host = Host()
        self.wrapper = n.Wrapper(self.host, self.root, "Codecast 3", "session-test", settle=0)
        self.wrapper.claim()

    def tearDown(self):
        self.tmp.cleanup()

    def test_failed_input_is_never_replayed_or_promoted(self):
        result = self.wrapper.input(["tap", "-x", "20", "-y", "30"])
        self.assertEqual(result["status"], "input_uncertain")
        self.assertEqual(result["observation"]["status"], "fresh_display")
        self.assertFalse(result["inputReplayed"])
        self.assertEqual([c[0] for c in self.host.calls].count("input"), 1)
        self.assertEqual(result["exitCode"], 20)
        self.assertTrue(self.wrapper.stop_path.exists())

    def test_second_input_is_latched_even_when_observation_succeeded(self):
        self.wrapper.input(["tap", "-x", "20", "-y", "30"])
        with self.assertRaises(n.Refusal):
            self.wrapper.input(["tap", "-x", "40", "-y", "30"])
        self.assertEqual([c[0] for c in self.host.calls].count("input"), 1)

    def test_known_error_classes_are_structural_not_message_guesses(self):
        for code, expected in [("quarantined", "quarantined"),
                               ("cleanupUncertain", "cleanup_uncertain"),
                               ("inputFailed", "input_uncertain"),
                               ("rejectedBeforeInput", "rejected_before_input"),
                               ("newCode", "unknown_failure")]:
            self.assertEqual(n.classify(1, output(code)), expected)
        self.assertEqual(n.classify(1, output()), "unknown_failure")
        self.assertEqual(n.classify(0, output("inputFailed")), "input_uncertain")

    def test_success_is_only_tool_completion_not_app_acceptance(self):
        self.host.result = (0, output())
        result = self.wrapper.input(["button", "HOME"])
        self.assertEqual(result["status"], "tool_completed")
        self.assertFalse(result["appOutcomeVerified"])
        self.assertFalse(self.wrapper.stop_path.exists())

    def test_changed_boot_or_geometry_fails_observation(self):
        for field, value in [("bootIdentity", "999:456:789"), ("panels", [])]:
            with self.subTest(field=field):
                changed = display()
                changed[field] = value
                self.host.frames = [display(), changed]
                result = self.wrapper.observe()
                self.assertEqual(result["status"], "observation_failed")

    def test_no_quarantine_claim_from_generic_input_error(self):
        result = self.wrapper.input(["tap", "-x", "20", "-y", "30"])
        self.assertIsNone(result["quarantine"])
        self.assertEqual(result["status"], "input_uncertain")

    def test_record_blocks_dispatch_and_acknowledgment(self):
        self.host.record = {"sha256": "b" * 64}
        with self.assertRaises(n.Refusal):
            self.wrapper.input(["tap", "-x", "20", "-y", "30"])
        self.assertEqual(self.host.calls, [])

    def test_ack_requires_exact_stop_hash_and_inspection_then_reobserves(self):
        self.wrapper.input(["tap", "-x", "20", "-y", "30"])
        digest = hashlib.sha256(self.wrapper.stop_path.read_bytes()).hexdigest()
        with self.assertRaises(n.Refusal):
            self.wrapper.acknowledge("0" * 64, inspected=True)
        with self.assertRaises(n.Refusal):
            self.wrapper.acknowledge(digest, inspected=False)
        self.host.record = {"sha256": "b" * 64}
        with self.assertRaises(n.Refusal):
            self.wrapper.acknowledge(digest, inspected=True)
        self.host.record = None
        self.wrapper.acknowledge(digest, inspected=True)
        self.assertFalse(self.wrapper.stop_path.exists())
        self.assertEqual([c[0] for c in self.host.calls].count("input"), 1)

    def test_target_overrides_and_retained_input_are_refused(self):
        for args in [["tap", "--udid", UDID], ["tap", "--device-set=/tmp/x"],
                     ["touch", "--down"], ["batch", "x"], ["serve"],
                     ["tap", "--output", "json"], ["tap", "--agent"],
                     ["type", "secret"], ["gesture", "--help"]]:
            with self.subTest(args=args), self.assertRaises(n.Refusal):
                self.wrapper.input(args)
        self.assertEqual(self.host.calls, [])

    def test_other_owner_and_recreated_device_refused(self):
        other = n.Wrapper(self.host, self.root, "Codecast 3", "other", settle=0)
        with self.assertRaises(n.Refusal):
            other.claim()
        original = self.host.resolve
        self.host.resolve = lambda name: {**original(name), "udid": "00000000-2222-3333-4444-555555555555"}
        with self.assertRaises(n.Refusal):
            self.wrapper.input(["tap", "-x", "20", "-y", "30"])

    def test_internal_scroll_repetition_is_refused_before_dispatch(self):
        for args in [["swipe", "--until-label", "Settings"],
                     ["gesture", "scroll-up", "--until-id=target"],
                     ["swipe", "--max-swipes", "3"]]:
            with self.subTest(args=args), self.assertRaises(n.Refusal):
                self.wrapper.input(args)
        self.assertEqual(self.host.calls, [])

    def test_release_refused_while_stop_pending(self):
        self.wrapper.input(["tap", "-x", "20", "-y", "30"])
        with self.assertRaises(n.Refusal):
            self.wrapper.release(clean=True)

    def test_fresh_screen_cannot_ack_while_broker_owns_input(self):
        self.wrapper.input(["tap", "-x", "20", "-y", "30"])
        digest = n.sha(self.wrapper.stop_path.read_bytes())
        def busy(udid):
            raise n.Refusal("busy")
        self.host.quiescent = busy
        with self.assertRaises(n.Refusal):
            self.wrapper.acknowledge(digest, inspected=True)
        self.assertTrue(self.wrapper.stop_path.exists())


class FormatTests(unittest.TestCase):
    def test_malformed_output_fails_closed(self):
        for data in [{}, [], {"schema": "x"}, {**output(), "didError": "false"}]:
            self.assertEqual(n.classify(0, data), "unknown_failure")

    def test_display_requires_full_finite_single_panel_identity(self):
        self.assertEqual(n.display_identity(display(), UDID)["bootIdentity"], "123:456:789")
        for change in [{"bootIdentity": ""}, {"requestedSimulatorUDID": "bad"},
                       {"panels": []}, {"activePanel": {}},
                       {"readInterval": {"startedUptime": 3, "finishedUptime": 2}}]:
            with self.subTest(change=change), self.assertRaises(n.Refusal):
                n.display_identity({**display(), **change}, UDID)
        for value in [0, -1, float("nan"), float("inf")]:
            changed = display()
            changed["panels"][0]["pointScale"] = value
            with self.assertRaises(n.Refusal):
                n.display_identity(changed, UDID)

    def test_endpoint_matches_pinned_axe_fnv_contract(self):
        endpoint = n.common_endpoint("6C1AD21B-DCE8-487A-94B9-26EDDD1C8CAB", "/tmp", 501)
        self.assertEqual(endpoint.name, "610e4cbf8e08b632-c8f1808a8cb74f3d-v3.sock")
        self.assertLess(len(str(n.common_endpoint(UDID, "/" + "x" * 120, 501)).encode()), 104)

    def test_secure_read_rejects_symlink_hardlink_public_and_changed_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "record"
            n.write_new(path, b'{"a":1}')
            self.assertEqual(n.secure_read(path), b'{"a":1}')
            link = Path(tmp) / "link"
            link.symlink_to(path)
            with self.assertRaises(n.Refusal):
                n.secure_read(link)
            link.unlink()
            os.link(path, link)
            with self.assertRaises(n.Refusal):
                n.secure_read(path)
            link.unlink()
            path.chmod(0o644)
            with self.assertRaises(n.Refusal):
                n.secure_read(path)


if __name__ == "__main__":
    unittest.main()
