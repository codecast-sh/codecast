import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { diskFullFailReason, diskFullHold, diskRoomShort, isDiskFullError, requeueAfterDiskFull } from "./diskFull";

const GB = 1024 ** 3;
// A Acme line host's 290 GB disk with `free` GB left.
const host = (free: number) => ({ free: free * GB, size: 290 * GB });

// The Start failure on Acme's full line hosts (2026-10-24).
const START_ERROR = "git worktree add -b codecast/agentwatch-ct-61002: error: unable to write file packages/app/src/index.ts";

let saved: string | undefined;
let dir: string;
beforeEach(() => {
  saved = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "diskfull-home-"));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "diskfull-repo-"));
});
afterEach(() => {
  fs.rmSync(process.env.CODECAST_DIR!, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
  if (saved === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = saved;
});

describe("disk full", () => {
  test("a write failure counts only on a disk that is in fact full; ENOSPC words on a nearly full one", () => {
    expect(isDiskFullError(START_ERROR, host(0))).toBe(true);
    expect(isDiskFullError(START_ERROR, host(100))).toBe(false);
    expect(isDiskFullError("ENOSPC: no space left on device, write", host(20))).toBe(true);
    expect(isDiskFullError("ENOSPC: no space left on device, write", host(100))).toBe(false);
    expect(isDiskFullError("fatal: a branch named x already exists", host(0))).toBe(false);
    // 5% of a 3.6 TB laptop is 180 GB: a big disk is full by bytes, not by share.
    expect(isDiskFullError(START_ERROR, { free: 100 * GB, size: 3600 * GB })).toBe(false);
    expect(isDiskFullError(START_ERROR, null)).toBe(false);
  });

  test("a disk below the floor holds; a latched disk holds until it has the resume share free", () => {
    expect(diskFullHold(dir, host(1))).toBe("disk 100% full, 1.0 GB free");
    expect(diskFullHold(dir, host(100))).toBeNull();
    fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "disk-full.json"), JSON.stringify({ at: 1, dir, error: START_ERROR }));
    expect(diskFullHold(dir, host(20))).toContain("disk 93% full, 20.0 GB free (a run failed on it: git worktree add");
    expect(diskFullHold(dir, host(40))).toBeNull();
    expect(fs.existsSync(path.join(process.env.CODECAST_DIR!, "disk-full.json"))).toBe(false);
    expect(diskFullHold(dir, host(20))).toBeNull();
  });

  test("new work waits below the floor, or on a latch until the resume share, and says what it waits for", () => {
    // offload-2 on Dec 22: 41 MB free of 290 GB.
    expect(diskRoomShort(dir, { free: 41 * 1024 ** 2, size: 290 * GB })).toBe("disk 100% full, 41 MB free; new work waits for 14.5 GB free");
    // The floor is 5% of 290 GB, 14.5 GB: just above it there is room.
    expect(diskRoomShort(dir, { free: 14.5 * GB + 1, size: 290 * GB })).toBeNull();
    expect(diskRoomShort(dir, { free: 14.5 * GB - 1, size: 290 * GB })).toContain("new work waits for 14.5 GB free");
    // A failed statfs says nothing about the disk, so nothing holds on it alone.
    expect(diskRoomShort(dir, null)).toBeNull();
    fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "disk-full.json"), JSON.stringify({ at: 1, dir, error: START_ERROR }));
    // A run that met the disk filling holds new work until the resume share (29 GB of 290) is free.
    expect(diskRoomShort(dir, host(20))).toBe(`disk 93% full, 20.0 GB free (a run failed on it: ${START_ERROR}); new work waits for 29.0 GB free`);
    expect(diskRoomShort(dir, null)).toContain("a run failed on it");
  });

  test("a failure that is not the disk is left alone", () => {
    expect(diskFullFailReason(dir, "fatal: a branch named x already exists", "ct-1")).toBeNull();
    expect(fs.existsSync(path.join(process.env.CODECAST_DIR!, "disk-full.json"))).toBe(false);
  });

  test("the problem goes back to the line's queue through cast line requeue", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    expect(await requeueAfterDiskFull(async (route, body) => { calls.push([route, body]); return { task: "ct-1", queued: "ct-1 is back in the line's queue" }; }, "ct-1")).toEqual({ queued: true, text: "ct-1 is back in the line's queue" });
    expect(calls).toEqual([["/cli/line/requeue", { task: "ct-1" }]]);
    expect(await requeueAfterDiskFull(async () => null, "ct-1")).toEqual({ queued: false, text: "could not put ct-1 back in the queue" });
  });
});
