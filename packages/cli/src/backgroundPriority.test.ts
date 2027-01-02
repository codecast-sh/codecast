import { beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import os from "node:os";
import { applyBackground, DELIVERY_HOLD_MS, holdForDelivery, isDeliveryHeld, logBackgroundTo, resetBackgroundForTest, setBackgroundSessions, setGovernorBackground, setPriority } from "./backgroundPriority";
import type { ResourceProcess } from "@codecast/shared/contracts";

const proc = (pid: number, sessionId?: string, startedAt = 100): ResourceProcess => ({ pid, ppid: 1, name: "ffmpeg", kind: "tool", cpu: 300, rss: 1, startedAt, ...(sessionId ? { sessionId } : {}) });

beforeEach(async () => { await resetBackgroundForTest(); });

test("a session put in the background has every process lowered, including ones it starts later, and comes back when released", async () => {
  const calls: Array<[number, boolean]> = [];
  const run = async (pid: number, bg: boolean) => { calls.push([pid, bg]); return true; };
  await applyBackground([proc(1, "s1"), proc(2, "s2"), proc(3)], run);
  await setBackgroundSessions(["s1"], run);
  expect(calls).toEqual([[1, true]]);

  const tick = await applyBackground([proc(1, "s1"), proc(4, "s1"), proc(2, "s2")], run);
  expect(calls).toEqual([[1, true], [4, true]]);
  expect(tick.filter((p) => p.background).map((p) => p.pid)).toEqual([1, 4]);

  await setBackgroundSessions([], run);
  expect(calls.slice(2)).toEqual([[1, false], [4, false]]);
  expect((await applyBackground([proc(1, "s1"), proc(4, "s1")], run)).some((p) => p.background)).toBe(false);
});

test("a reused pid is a new process, and a process that failed to change is not reported as lowered", async () => {
  const calls: number[] = [];
  await setBackgroundSessions(["s1"]);
  const fail = async (pid: number) => { calls.push(pid); return false; };
  expect((await applyBackground([proc(7, "s1")], fail))[0].background).toBeUndefined();
  const ok = async (pid: number) => { calls.push(pid); return true; };
  await applyBackground([proc(7, "s1")], ok);
  await applyBackground([proc(7, "s1", 100 + 60_000)], ok);
  expect(calls).toEqual([7, 7, 7]);
});

// ps reports a start time as now minus elapsed, so it moves by up to a second
// between samples. The same process must not be lowered again every tick, and
// releasing must still reach it.
test("start-time jitter between samples is the same process", async () => {
  const calls: Array<[number, boolean]> = [];
  const run = async (pid: number, bg: boolean) => { calls.push([pid, bg]); return true; };
  await applyBackground([proc(1, "s1", 100_000)], run);
  await setBackgroundSessions(["s1"], run);
  const tick = await applyBackground([proc(1, "s1", 99_543)], run);
  expect(tick[0].background).toBe(true);
  await applyBackground([proc(1, "s1", 100_420)], run);
  await setBackgroundSessions([], run);
  expect(calls).toEqual([[1, true], [1, false]]);
});

test("the governor's set and a person's set are one acme: releasing one keeps what the other holds", async () => {
  const calls: Array<[number, boolean]> = [];
  const run = async (pid: number, bg: boolean) => { calls.push([pid, bg]); return true; };
  await applyBackground([proc(1, "s1"), proc(2, "s2")], run);
  await setBackgroundSessions(["s1"], run);
  await setGovernorBackground(["s1", "s2"], run);
  expect(calls).toEqual([[1, true], [2, true]]);

  await setGovernorBackground([], run);
  expect(calls.slice(2)).toEqual([[2, false]]);
  await setBackgroundSessions([], run);
  expect(calls.slice(3)).toEqual([[1, false]]);
});

// jx70102, 2026-11-11: a `cast send` was typed three times into a session the
// governor held at background priority; it never redrew the paste and the
// message failed while its text sat in the composer.
test("a session a message is going into leaves background priority at once, whoever put it there, until the hold lapses", async () => {
  const calls: Array<[number, boolean]> = [];
  const run = async (pid: number, bg: boolean) => { calls.push([pid, bg]); return true; };
  await applyBackground([proc(1, "s1"), proc(2, "s2")], run);
  await setGovernorBackground(["s1"], run);
  await setBackgroundSessions(["s2"], run);
  expect(calls).toEqual([[1, true], [2, true]]);

  const now = Date.now();
  await holdForDelivery("s1", run, now);
  await holdForDelivery("s2", run, now);
  expect(calls.slice(2)).toEqual([[1, false], [2, false]]);
  expect((await applyBackground([proc(1, "s1"), proc(2, "s2")], run)).some((p) => p.background)).toBe(false);

  // A retry renews the hold without touching the process again.
  await holdForDelivery("s1", run, now + 1000);
  expect(calls).toHaveLength(4);

  expect(isDeliveryHeld("s1", now + 1000 + DELIVERY_HOLD_MS)).toBe(false);
});

/** Processes that keep their priority between calls, as the OS does, and take it or refuse. */
function machine() {
  const lowered = new Set<number>();
  const calls: Array<[number, boolean]> = [];
  const m = {
    lowered, calls, refuse: false,
    run: async (pid: number, bg: boolean) => {
      calls.push([pid, bg]);
      if (m.refuse) return false;
      if (bg) lowered.add(pid); else lowered.delete(pid);
      return true;
    },
  };
  return m;
}

test("a daemon that restarts raises what the last one lowered, by pid and start time", async () => {
  const m = machine();
  await setGovernorBackground(["s1", "s2"], m.run);
  await applyBackground([proc(1, "s1"), proc(2, "s1"), proc(3, "s2")], m.run);
  await resetBackgroundForTest({ restart: true });
  m.calls.length = 0;

  // pid 2 is a new process now; pid 3 outlived its session, so nothing names it any more.
  await applyBackground([proc(1, "s1", 600), proc(2, "s1", 100 + 60_000), proc(3)], m.run);
  expect(m.calls).toEqual([[1, false], [3, false]]);
  await resetBackgroundForTest({ restart: true });
  await applyBackground([proc(1, "s1"), proc(3)], m.run);
  expect(m.calls).toHaveLength(2);
});

test("a raise that fails is kept, logged once and tried again until it works", async () => {
  const lines: string[] = [];
  logBackgroundTo((line) => lines.push(line));
  const m = machine();
  const rows = [proc(1, "s1")];
  await setGovernorBackground(["s1"], m.run);
  await applyBackground(rows, m.run);
  m.refuse = true;
  await setGovernorBackground([], m.run);
  expect((await applyBackground(rows, m.run))[0].background).toBe(true);
  expect(lines.filter((l) => /could not raise .*\b1\b/.test(l))).toHaveLength(1);

  // The failure outlives a restart too.
  await resetBackgroundForTest({ restart: true });
  m.refuse = false;
  expect((await applyBackground(rows, m.run))[0].background).toBeUndefined();
  expect(m.lowered.size).toBe(0);
});

test("a process list that could not be read forgets nothing", async () => {
  const m = machine();
  await setGovernorBackground(["s1"], m.run);
  await applyBackground([proc(1, "s1")], m.run);
  await applyBackground([], m.run);
  await setGovernorBackground([], m.run);
  expect(m.lowered.size).toBe(0);
});

test("a delivery or a changed set before a new daemon's first process list forgets nothing", async () => {
  const m = machine();
  await setGovernorBackground(["s1"], m.run);
  await applyBackground([proc(1, "s1")], m.run);
  await resetBackgroundForTest({ restart: true });
  await holdForDelivery("s2", m.run);
  await setBackgroundSessions(["s3"], m.run);
  await setGovernorBackground(["s4"], m.run);
  // Its session has gone, so only the record can name it.
  await applyBackground([proc(1)], m.run);
  expect(m.calls).toEqual([[1, true], [1, false]]);
});

// A child inherits background priority on macOS and keeps it when only its
// parent is raised; a session lowered before the daemon kept a record looks the same.
test("a session's process found lowered that no record names is raised once; others are left alone", async () => {
  const m = machine();
  const rows = [proc(1, "s1"), proc(2, "s2"), proc(3)];
  await setGovernorBackground(["s2"], m.run);
  const found = new Set([1, 3]);
  await applyBackground(rows, m.run, found);
  expect(m.calls).toEqual([[1, false], [2, true]]);
  // One that put itself there (`taskpolicy -b cmd`) still reads lowered after a raise that exited 0.
  await applyBackground(rows, m.run, found);
  expect(m.calls).toHaveLength(2);
});

test.if(process.platform === "linux")("on Linux a real process is never lowered, because an ordinary user cannot raise it again", async () => {
  const child = spawn("sleep", ["30"]);
  try {
    expect(await setPriority(child.pid!, true)).toBe(false);
    expect(os.getPriority(child.pid!)).toBe(os.getPriority());
  } finally {
    child.kill("SIGKILL");
  }
});

test.if(process.platform === "darwin")("on macOS a real process is lowered and raised again, and raising one that has gone is no failure", async () => {
  const child = spawn("sleep", ["30"]);
  const exited = new Promise((r) => child.once("exit", r));
  try {
    expect(await setPriority(child.pid!, true)).toBe(true);
    expect(await setPriority(child.pid!, false)).toBe(true);
  } finally {
    child.kill("SIGKILL");
  }
  await exited;
  expect(await setPriority(child.pid!, false)).toBe(true);
});
