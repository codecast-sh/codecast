"""Host-only integration tests; no simulator, AXe process, or input is started."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import named_sim as n
import recovery as r
from test_named_sim import UDID


@unittest.skipUnless(sys.platform == "darwin", "Darwin host contract")
class NativeContractTests(unittest.TestCase):
    def setUp(self):
        self.host = n.Host.__new__(n.Host)

    def test_foundation_private_alias_and_socket_length_match(self):
        tmp = os.environ.get("TMPDIR", tempfile.gettempdir())
        paths = self.host.foundation_paths([tmp, os.path.realpath(tmp), "/candidate-device-input"])
        self.assertEqual(paths[0], paths[1])
        a = n.common_endpoint(UDID, paths[0], os.getuid())
        b = n.common_endpoint(UDID, paths[1], os.getuid())
        self.assertEqual(a, b)
        self.assertLess(len(str(a).encode()), 104)
        self.assertEqual(paths[2], "/candidate-device-input")

    def test_proc_start_and_argv_match_this_process(self):
        self.assertEqual(r.ctypes.sizeof(r.BSDInfo), 136)
        first = r.process_info(os.getpid())
        self.assertEqual(first["uid"], os.getuid())
        self.assertEqual(first, r.process_info(os.getpid()))
        self.assertTrue(r.process_args(os.getpid()))
        self.assertTrue(Path(r.process_path(os.getpid())).is_file())
        self.assertIsNone(r.process_info(2147483647))

    def test_busy_unique_opener_and_second_opener_refusal(self):
        with tempfile.TemporaryDirectory() as tmp:
            lease = Path(tmp) / "common.lock"
            code = ("import os,sys,fcntl; f=os.open(sys.argv[1],os.O_CREAT|os.O_RDWR,0o600);"
                    "fcntl.flock(f,fcntl.LOCK_EX); print('ready',flush=True); sys.stdin.readline()")
            child = subprocess.Popen([sys.executable, "-u", "-c", code, str(lease)],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            try:
                self.assertEqual(child.stdout.readline().strip(), "ready")
                self.assertEqual(r.lease_holder(self.host, lease), child.pid)
                # A second process with an open fd destroys the elimination proof,
                # even though the first still holds flock.
                fd = os.open(lease, os.O_RDONLY)
                try:
                    with self.assertRaises(n.Refusal):
                        r.lease_holder(self.host, lease)
                finally:
                    os.close(fd)
            finally:
                child.communicate("\n", timeout=5)
            # An open-only or absent owner is never authority to signal.
            with self.assertRaises(n.Refusal):
                r.lease_holder(self.host, lease)


if __name__ == "__main__":
    unittest.main()
