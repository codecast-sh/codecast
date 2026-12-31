import { describe, expect, test } from "bun:test";
import { admit, drainQueue, machineLimitOf, mergeBackLabel, mergeBackNote, normalizeSubagentCaps, queueAhead, queuedLabel, spawnedCaps, type SlotRow } from "./subagentFleet";

const caps = (per_session: number, per_machine: number) => ({ per_session, per_machine });
const row = (id: string, slot: SlotRow["slot"], at: number, parent: string | null, device: string | null = "mac", c = caps(2, 8)): SlotRow =>
  ({ id, slot, at, parent, device, caps: c });

describe("normalizeSubagentCaps", () => {
  test("defaults are no cap: 0 per session and 0 per machine", () => {
    expect(normalizeSubagentCaps()).toEqual({ per_session: 0, per_machine: 0 });
  });
  test("takes positive whole numbers, from strings too, and drops the rest", () => {
    expect(normalizeSubagentCaps({ per_session: "6", per_machine: 0 })).toEqual({ per_session: 6, per_machine: 0 });
    expect(normalizeSubagentCaps({ per_session: 2.5, per_machine: -1 })).toEqual({ per_session: 0, per_machine: 0 });
  });
});

describe("admit", () => {
  test("a session at its limit queues, whatever the machine has free", () => {
    const running = [row("a", "running", 1, "p"), row("b", "running", 2, "p")];
    expect(admit({ parent: "p", device: "mac", caps: caps(2, 8) }, running)).toEqual({ start: false, full: "session", limit: 2, running: 2 });
    expect(admit({ parent: "q", device: "mac", caps: caps(2, 8) }, running)).toEqual({ start: true });
  });
  test("the machine limit counts every session's workers on that machine only", () => {
    const running = [row("a", "running", 1, "p"), row("b", "running", 2, "q"), row("c", "running", 3, "r", "linux")];
    expect(admit({ parent: "s", device: "mac", caps: caps(4, 2) }, running)).toEqual({ start: false, full: "machine", limit: 2, running: 2 });
    expect(admit({ parent: "s", device: "linux", caps: caps(4, 2) }, running)).toEqual({ start: true });
  });
  test("0 means no limit: the default admits any number per session and per machine", () => {
    const running: SlotRow[] = Array.from({ length: 40 }, (_, i) => ({ id: `w${i}`, parent: "p", device: "mac", slot: "running", at: i, caps: caps(0, 0) }));
    expect(admit({ parent: "p", device: "mac", caps: caps(0, 0) }, running)).toEqual({ start: true });
    expect(admit({ parent: "p", device: "mac", caps: caps(0, 2) }, running)).toEqual({ start: false, full: "machine", limit: 2, running: 40 });
    expect(admit({ parent: "p", device: "mac", caps: caps(2, 0) }, running)).toEqual({ start: false, full: "session", limit: 2, running: 40 });
  });
});

describe("a worker spawned onto another machine", () => {
  // jb-m2-pro (subagents.per_machine 6) spawns with --device onto the laptop, which runs 10 workers.
  const spawner = caps(0, 6);
  const laptopBusy = Array.from({ length: 10 }, (_, i) => row(`w${i}`, "running", i, `s${i}`, "laptop", caps(0, 0)));

  test("does not bring the spawner's machine limit with it; the session limit stays", () => {
    expect(spawnedCaps(caps(3, 6), { device: "laptop", spawnDevice: "m2" })).toEqual({ per_session: 3, per_machine: 0 });
    expect(spawnedCaps(caps(3, 6), { device: "m2", spawnDevice: "m2" })).toEqual({ per_session: 3, per_machine: 6 });
  });

  test("target with no limit and 10 running: it starts", () => {
    const filed = spawnedCaps(spawner, { device: "laptop", spawnDevice: "m2" });
    expect(drainQueue([...laptopBusy, row("new", "queued", 100, "m2-session", "laptop", filed)], { laptop: 0, m2: 6 })).toEqual(["new"]);
  });

  test("target reporting a limit of 2: it waits, held by the target's limit", () => {
    const filed = spawnedCaps(spawner, { device: "laptop", spawnDevice: "m2" });
    expect(drainQueue([...laptopBusy, row("new", "queued", 100, "m2-session", "laptop", filed)], { laptop: 2, m2: 6 })).toEqual([]);
    expect(admit({ parent: "m2-session", device: "laptop", caps: filed }, laptopBusy, { laptop: 2 })).toEqual({ start: false, full: "machine", limit: 2, running: 10 });
  });

  test("a row queued under a foreign limit is judged by its machine's own report", () => {
    const stuck = row("old", "queued", 100, "m2-session", "laptop", caps(0, 6));
    expect(drainQueue([...laptopBusy, stuck])).toEqual([]);
    expect(drainQueue([...laptopBusy, stuck], { laptop: 0 })).toEqual(["old"]);
  });

  test("a machine that has not reported is judged by the limit its own spawns carry", () => {
    expect(machineLimitOf({ device: "m2", caps: caps(0, 6) }, {})).toBe(6);
    expect(machineLimitOf({ device: "m2", caps: caps(0, 6) }, { m2: 4 })).toBe(4);
  });
});

describe("drainQueue", () => {
  test("starts queued rows first in, first out, up to the free slots", () => {
    const rows = [
      row("a", "running", 1, "p"),
      row("q2", "queued", 30, "p"),
      row("q1", "queued", 20, "p"),
    ];
    expect(drainQueue(rows)).toEqual(["q1"]);
  });
  test("a full session does not hold up another session's queued worker", () => {
    const rows = [
      row("a", "running", 1, "p"),
      row("b", "running", 2, "p"),
      row("p3", "queued", 10, "p"),
      row("q1", "queued", 20, "q"),
    ];
    expect(drainQueue(rows)).toEqual(["q1"]);
  });
  test("each start counts against the next one", () => {
    const rows = [row("q1", "queued", 1, "p"), row("q2", "queued", 2, "p"), row("q3", "queued", 3, "p")];
    expect(drainQueue(rows)).toEqual(["q1", "q2"]);
  });
  test("ties in time break by id, so the order never depends on read order", () => {
    const rows = [row("z", "queued", 5, "p", "mac", caps(1, 8)), row("m", "queued", 5, "p", "mac", caps(1, 8))];
    expect(drainQueue(rows)).toEqual(["m"]);
    expect(drainQueue([...rows].reverse())).toEqual(["m"]);
  });
});

describe("queueAhead", () => {
  test("counts earlier queued rows that share the session or the machine", () => {
    const rows = [
      row("a", "running", 1, "p"),
      row("q1", "queued", 10, "p"),
      row("q2", "queued", 20, "x", "mac"),
      row("q3", "queued", 30, "y", "linux"),
      row("me", "queued", 40, "p", "mac"),
    ];
    expect(queueAhead("me", rows)).toBe(2);
    expect(queueAhead("q1", rows)).toBe(0);
    expect(queueAhead("a", rows)).toBe(0);
    expect(queuedLabel(2)).toBe("waiting, 2 ahead");
    expect(queuedLabel(0)).toBe("waiting, next");
  });
});

describe("merge back copy", () => {
  test("labels and the parent's note name the files", () => {
    expect(mergeBackLabel({ state: "merged", files: ["a.ts"] })).toBe("merged 1 file");
    expect(mergeBackLabel({ state: "conflict", files: ["a.ts", "b.ts"] })).toBe("conflict, 2 files");
    const note = mergeBackNote({ short_id: "jx7abcd", worktree_path: "/r/.codecast/worktrees/w" }, { state: "conflict", files: ["a.ts"] }, "done")!;
    expect(note).toContain("- a.ts");
    expect(note).toContain("/r/.codecast/worktrees/w");
    expect(mergeBackNote({ short_id: "jx7abcd" }, { state: "kept" }, "blocked")).toContain("ended blocked");
    expect(mergeBackNote({ short_id: "jx7abcd" }, { state: "pending" }, "done")).toBeNull();
  });
});
