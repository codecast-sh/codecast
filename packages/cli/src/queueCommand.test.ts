import { expect, spyOn, test } from "bun:test";
import { renderQueueReport, runQueueCommand, serverStartQueue, withQueuePositions, type QueueReport } from "./queueCommand.js";

const caps = { per_session: 10, per_machine: 2 };
const now = 10 * 60_000;

test("queued workers carry their place among rows that compete for the same machine", () => {
  const rows = withQueuePositions([
    { id: "jx7run1aaa", parent: "p1", device: "mac", slot: "running", at: 0, caps, title: "a" },
    { id: "jx7que1bbb", parent: "p1", device: "mac", slot: "queued", at: 1, caps, title: "b" },
    { id: "jx7que2ccc", parent: "p2", device: "mac", slot: "queued", at: 2, caps, title: "c" },
  ]);
  expect(rows.map((r) => r.ahead)).toEqual([null, 0, 1]);
});

test("the report shows each queue's load against its cap, what waits, and how to change the caps", () => {
  const report: QueueReport = {
    check: { cap: 6, running: [{ project: "cli", root: "/r", pid: 1, checking: true }], waiting: [{ project: "web", root: "/r", pid: 2, at: now - 120_000 }] },
    interactive_jobs: { cap: 8, running: [{ pid: 3, at: now - 3 * 60_000, what: "cast spawn --cloud x" }], waiting: [] },
    slots: [{ name: "local_ci", cap: 2, running: [{ pid: 4, at: now - 5 * 60_000, what: "Local CI of ct-7" }], waiting: [{ pid: 5, at: now - 60_000, what: "Local CI of ct-8" }] }],
    workers: {
      device: "mac",
      machine_limit: 2,
      rows: withQueuePositions([
        { id: "jx7run1aaa", parent: "p1", device: "mac", slot: "running", at: 0, caps, title: "a" },
        { id: "jx7que1bbb", parent: "p1", device: "mac", slot: "queued", at: now - 60_000, caps, title: "fix the thing" },
        { id: "jx7else1dd", parent: "p9", device: "linux", slot: "running", at: 0, caps, title: "x" },
      ]),
    },
  };
  const text = renderQueueReport(report, now);
  expect(text).toContain("Typecheck watchers  1/6 running, 1 waiting");
  expect(text).toContain("waiting 2m: web @ /r");
  expect(text).toContain("Interactive jobs  1/8 running");
  expect(text).toContain("3m  pid 3  cast spawn --cloud x");
  expect(text).toContain("Slot local_ci  1/2 running, 1 waiting");
  expect(text).toContain("waiting 1m: pid 5  Local CI of ct-8");
  expect(text).toContain("Workers on this machine  1/2 running, 1 waiting");
  expect(text).toContain("jx7que1  waiting, next, 1m  fix the thing");
  expect(text).toContain("(1 more on your other machines)");
  expect(text).toContain("interactive_jobs.per_machine");
});

test("a server that cannot be reached leaves the local queues readable", () => {
  const text = renderQueueReport({ check: { cap: 6, running: [], waiting: [] }, interactive_jobs: { cap: 8, running: [], waiting: [] }, slots: [], workers: { error: "offline" } }, now);
  expect(text).toContain("Workers  unavailable: offline");
  expect(text).toContain("Typecheck watchers  0/6 running");
});

test("the start queue lists each waiting session's place, rank and wait", () => {
  const base = { check: { cap: 6, running: [], waiting: [] }, interactive_jobs: { cap: 8, running: [], waiting: [] }, slots: [], workers: { error: "offline" } };
  const text = renderQueueReport({
    ...base,
    start_queue: { rows: [
      { id: "jx7aaaa111", short_id: "jx7aaaa", title: "ship the queue", place: 1, rank: 2, queued_at: now - 4 * 60_000 },
      { id: "jx7bbbb222", short_id: "jx7bbbb", title: "tidy", place: 2, rank: null, queued_at: now - 60_000 },
    ] },
  }, now);
  expect(text).toContain("Waiting to start  2 waiting for a machine with room");
  expect(text).toContain("1st  jx7aaaa  rank 2, waiting 4m  ship the queue");
  expect(text).toContain("2nd  jx7bbbb  no priority, waiting 1m  tidy");
  expect(renderQueueReport({ ...base, start_queue: { rows: [] } }, now)).toContain("Waiting to start  nothing waiting");
});

test("with the work queue off, or no answer from the server, the report has no start queue section or json key", async () => {
  const rows = [{ id: "jx7aaaa111", short_id: "jx7aaaa", title: "t", place: 1, rank: null, queued_at: now }];
  expect(await serverStartQueue(async () => ({ on: true, rows }))).toEqual({ rows });
  expect(await serverStartQueue(async () => ({ on: false, rows: [] }))).toBeUndefined();
  // An older server answers without `on`; a failed call throws.
  expect(await serverStartQueue(async () => ({ rows: [] }))).toBeUndefined();
  expect(await serverStartQueue(async () => { throw new Error("offline"); })).toBeUndefined();
  const local = () => ({ check: { cap: 6, running: [], waiting: [] }, interactive_jobs: { cap: 8, running: [], waiting: [] }, slots: [] });
  const printed = async (json: boolean, startQueue: () => Promise<QueueReport["start_queue"]>) => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await runQueueCommand({ json }, { local, workers: async () => ({ error: "offline" }), startQueue });
      return String(log.mock.calls[0]![0]);
    } finally {
      log.mockRestore();
    }
  };
  const off = () => serverStartQueue(async () => ({ on: false, rows: [] }));
  expect(await printed(false, off)).not.toContain("Waiting to start");
  expect("start_queue" in JSON.parse(await printed(true, off))).toBe(false);
  const on = () => serverStartQueue(async () => ({ on: true, rows }));
  expect(await printed(false, on)).toContain("Waiting to start  1 waiting");
  expect(JSON.parse(await printed(true, on)).start_queue).toEqual({ rows });
});

test("a waiting worker names the limit holding it, so the header's limit never hides why it waits", () => {
  const base = { check: { cap: 6, running: [], waiting: [] }, interactive_jobs: { cap: 8, running: [], waiting: [] }, slots: [] };
  // Spawned from a machine limited to 6 onto this one, which has no limit and runs 10.
  const spawner = { per_session: 0, per_machine: 6 };
  const busy = Array.from({ length: 10 }, (_, i) => ({ id: `jx7run${i}aaa`, parent: `p${i}`, device: "laptop", slot: "running" as const, at: i, caps: { per_session: 0, per_machine: 0 }, machine_limit: 0, title: `w${i}` }));
  const report = (machine_limit: number, held: { full: "session" | "machine"; limit: number; running: number } | null): QueueReport => ({
    ...base,
    workers: {
      device: "laptop",
      machine_limit,
      rows: withQueuePositions([...busy.map((b) => ({ ...b, machine_limit })), { id: "jx72103zzz", parent: "m2", device: "laptop", slot: "queued", at: now - 60_000, caps: { ...spawner, per_machine: 0 }, machine_limit, held, title: "Wake model retraining" }]),
    },
  });
  // Target limit 0: nothing holds it (the server starts it on its next drain).
  const free = renderQueueReport(report(0, null), now);
  expect(free).toContain("Workers on this machine  10/no limit running, 1 waiting");
  expect(free).toContain("jx72103  waiting, next, 1m  Wake model retraining");
  // Target limit 2: held by this machine's limit, named.
  const held = renderQueueReport(report(2, { full: "machine", limit: 2, running: 10 }), now);
  expect(held).toContain("Workers on this machine  10/2 running, 1 waiting");
  expect(held).toContain("jx72103  waiting, next, 1m, held by this machine's limit of 2 (10 running)  Wake model retraining");
  // A session limit holds it: the header can say no limit, and the row says why it waits.
  const bySession = renderQueueReport(report(0, { full: "session", limit: 6, running: 6 }), now);
  expect(bySession).toContain("10/no limit running");
  expect(bySession).toContain("held by its session's limit of 6 (6 running)");
});
