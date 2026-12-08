import { expect, test } from "bun:test";
import { parseProcessSnapshot } from "./resourceMonitor";
import { attributeProcesses } from "./systemResources";

test("process names with spaces retain attribution and never expose full executable paths", () => {
  const snapshot = parseProcessSnapshot(`
  101 1 150.5 1024 01:02 /private/work/bin/claude
  102 101 25.0 2048 00:03 /Applications/Browser.app/Helpers/Google Chrome Helper (Renderer)
  invalid process line
`, 100000);
  expect(snapshot.size).toBe(2);
  expect(snapshot.get(101)).toMatchObject({ cpu: 150.5, rss: 1048576, startedAt: 38000 });
  const rows = attributeProcesses(snapshot, new Map([["session", 101]]));
  expect(rows[1]).toMatchObject({ sessionId: "session", name: "Google Chrome Helper (Renderer)", kind: "browser", startedAt: 97000 });
  expect(JSON.stringify(rows)).not.toContain("/private/work");
  expect(JSON.stringify(rows)).not.toContain("/Applications");
});

test("an age past the machine's uptime claims no start time", () => {
  // Linux procps wraps etime for a process born during the scan; the server
  // refuses a whole report over one negative start (2026-11-27).
  const snapshot = parseProcessSnapshot(`
  201 1 0.0 1024 441056434-05:12:09 kworker
  202 1 0.0 1024 02:00:00 sshd
  203 1 0.0 1024 01:00 bash
`, 10_000_000, 3600);
  expect(snapshot.get(201)?.startedAt).toBeUndefined();
  expect(snapshot.get(202)?.startedAt).toBeUndefined();
  expect(snapshot.get(203)?.startedAt).toBe(10_000_000 - 60_000);
  expect(snapshot.size).toBe(3);
});
