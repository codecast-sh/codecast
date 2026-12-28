"""python3 -B disk_report_test.py   Made-up figures; nothing leaves this machine."""
import http.server
import importlib.util
import json
import pathlib
import threading
import types
import unittest

HERE = pathlib.Path(__file__).parent
spec = importlib.util.spec_from_file_location("disk_report", HERE / "disk-report.py")
disk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(disk)

GB = 10**9
# 4 TB with 1 TB free, of which 200 GB is kept for root; the root disk has 40 of 100 GB free.
DISKS = {"/srv": (4000, 1000, 800), "/": (100, 45, 40)}


def statvfs(path):
    size, free, usable = DISKS[path]
    return types.SimpleNamespace(f_frsize=4096, f_blocks=size * GB // 4096, f_bfree=free * GB // 4096, f_bavail=usable * GB // 4096)


class Report(unittest.TestCase):
    def test_both_disks_with_the_space_a_program_may_use(self):
        r = disk.report(statvfs=statvfs, ismount=lambda _: True)
        self.assertEqual((r["srv_free_percent"], r["root_free_percent"], r["host"]), (20.0, 40.0, "convex-prod"))
        self.assertAlmostEqual(r["srv_size_bytes"] / GB, 4000, places=3)
        self.assertAlmostEqual(r["srv_free_bytes"] / GB, 800, places=3)

    def test_a_missing_data_disk_sends_no_figure(self):
        with self.assertRaisesRegex(SystemExit, "not a disk of its own"):
            disk.report(statvfs=statvfs, ismount=lambda _: False)

    def test_the_event_names_no_person_and_carries_only_disk_figures(self):
        p = disk.event(disk.report(statvfs=statvfs, ismount=lambda _: True))["properties"]
        self.assertIs(p.pop("$process_person_profile"), False)
        self.assertIs(p.pop("$geoip_disable"), True)
        kinds = [f"{d}_{k}" for d in ("srv", "root") for k in ("size_bytes", "free_bytes", "free_percent")]
        self.assertEqual(sorted(p), sorted(["source", "host", *kinds]))


class Send(unittest.TestCase):
    def serve(self, status):
        got = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                got.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(status)
                self.end_headers()

            def log_message(self, *_):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return got, f"http://127.0.0.1:{server.server_port}/"

    def test_sends_once(self):
        got, url = self.serve(200)
        disk.send(disk.event({"host": "test"}), url)
        self.assertEqual([(e["event"], e["properties"]["host"]) for e in got], [("server_disk", "test")])

    def test_a_refusal_is_one_attempt_and_an_error(self):
        got, url = self.serve(503)
        with self.assertRaises(OSError):
            disk.send(disk.event({"host": "test"}), url)
        self.assertEqual(len(got), 1)


if __name__ == "__main__":
    unittest.main()
