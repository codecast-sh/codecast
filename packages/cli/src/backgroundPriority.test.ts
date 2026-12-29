import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { getPriority, setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test } from "bun:test";
import { applyBackground, DELIVERY_HOLD_MS, holdForDelivery, isDeliveryHeld, resetBackgroundForTest, setBackgroundSessions, setGovernorBackground } from "./backgroundPriority";
import type { ResourceProcess } from "@codecast/shared/contracts";

const proc = (pid: number, sessionId?: string, startedAt = 100): ResourceProcess => ({ pid, ppid: 1, name: "ffmpeg", kind: "tool", cpu: 300, rss: 1, startedAt, ...(sessionId ? { sessionId } : {}) });

beforeEach(() => resetBackgroundForTest());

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

test("a missed process capture cannot strand a session at background priority", async () => {
  const calls: boolean[] = [];
  const run = async (_pid: number, bg: boolean) => { calls.push(bg); return true; };
  const processes = [proc(10, "s")];
  await setGovernorBackground(["s"], run);
  await applyBackground(processes, run);
  await applyBackground([], run);
  await setGovernorBackground([], run);
  await applyBackground(processes, run);
  expect(calls).toEqual([true, false]);
});

test("a failed release stays visible and the next capture retries it", async () => {
  const processes = [proc(10, "s")];
  const ok = async () => true;
  await setGovernorBackground(["s"], ok);
  await applyBackground(processes, ok);
  await setGovernorBackground([], async () => false);
  expect((await applyBackground(processes, async () => false))[0].background).toBe(true);
  const calls: boolean[] = [];
  await applyBackground(processes, async (_pid, bg) => { calls.push(bg); return true; });
  expect(calls).toEqual([false]);
});

test("a release crossing an in-flight downgrade still restores the process", async () => {
  const calls: boolean[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const run = async (_pid: number, bg: boolean) => {
    calls.push(bg);
    if (bg) { entered(); await blocked; }
    return true;
  };
  await applyBackground([proc(10, "s")], run);
  const lowering = setGovernorBackground(["s"], run);
  await started;
  const lifting = setGovernorBackground([], run);
  release();
  await Promise.all([lowering, lifting]);
  expect(calls).toEqual([true, false]);
});

test("a restarted daemon releases only the processes it lowered that still match", () => withJournal(async file => {
  await setGovernorBackground(["s"]);
  await applyBackground([proc(10, "s"), proc(11, "s")], async () => true);
  resetBackgroundForTest(file);
  const calls: Array<[number, boolean]> = [];
  const run = async (pid: number, bg: boolean) => { calls.push([pid, bg]); return true; };
  await applyBackground([], run);
  await applyBackground([proc(10, "s"), proc(11, "other", 60000)], run);
  expect(calls).toEqual([[10, false]]);
  resetBackgroundForTest(file);
  await applyBackground([proc(10, "s"), proc(11, "s")], run);
  expect(calls).toEqual([[10, false]]);
}));

test("permanent denial is reported once per process and does not block a reused PID", async () => {
  const calls: boolean[] = [];
  const run = async (_pid: number, bg: boolean) => { calls.push(bg); return bg ? true : "denied" as const; };
  await setGovernorBackground(["s"]);
  const ps = [proc(10, "s")];
  await applyBackground(ps, run);
  await setGovernorBackground([], run);
  expect((await applyBackground(ps, run))[0].background).toBe(true);
  await applyBackground([proc(10, "s", 90000)], run);
  await setGovernorBackground(["s"], run);
  expect(calls).toEqual([true, false, true]);
});

async function withJournal(check: (file: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "priority-"));
  const file = join(dir, "background.json");
  try {
    resetBackgroundForTest(file);
    await check(file);
  } finally {
    resetBackgroundForTest();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("wait for a recoverable start time before lowering", () => withJournal(async file => {
  const calls: boolean[] = [];
  const run = async (_pid: number, bg: boolean) => { calls.push(bg); return true; };
  await setGovernorBackground(["s"]);
  const p = proc(10, "s");
  await applyBackground([{ ...p, startedAt: undefined }], run);
  expect(calls).toEqual([]);
  await applyBackground([p], run);
  resetBackgroundForTest(file);
  await applyBackground([{ ...p, startedAt: undefined }], run);
  await applyBackground([p], run);
  expect(calls).toEqual([true, false]);
}));

test("journal errors leave delivery and reports working and retry on the next capture", () => withJournal(async file => {
  const calls: boolean[] = [];
  const run = async (_pid: number, bg: boolean) => { calls.push(bg); return true; };
  const ps = [proc(10, "s")];
  mkdirSync(file);
  await setGovernorBackground(["s"]);
  expect(await applyBackground(ps, run)).toEqual(ps);
  await holdForDelivery("other", run);
  expect(calls).toEqual([]);
  rmSync(file, { recursive: true });
  await applyBackground(ps, run);
  rmSync(file);
  mkdirSync(file);
  await applyBackground([...ps, proc(11, "s")], run);
  expect(calls).toEqual([true]);
  await holdForDelivery("s", run);
  expect(calls).toEqual([true, false]);
  rmSync(file, { recursive: true });
  await applyBackground(ps, run);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);
}));

test.skipIf(process.platform !== "linux")("a real Linux child retains its original nice value after daemon recovery", () => withJournal(async file => {
  const child = Bun.spawn(["sleep", "60"]);
  try {
    const before = getPriority(child.pid);
    const ps = [proc(child.pid, "s", Date.now())];
    await setGovernorBackground(["s"]);
    const [first] = await applyBackground(ps);
    expect(getPriority(child.pid)).toBe(first.background ? 10 : before);
    resetBackgroundForTest(file);
    expect((await applyBackground(ps))[0].background).toBeUndefined();
    expect(getPriority(child.pid)).toBe(before);
  } finally {
    child.kill();
    await child.exited;
  }
}));

function linuxPriority(nice: Map<number, number>) {
  const calls: [number, boolean][] = [];
  const run = Object.assign(async (pid: number, bg: boolean) => {
    calls.push([pid, bg]);
    if (bg && nice.get(pid) !== 0) return false;
    nice.set(pid, bg ? 10 : 0);
    return true;
  }, { nice: (pid: number) => nice.get(pid) });
  return { calls, run };
}

for (const restart of [false, true]) {
  test(`Linux restores inherited nice on ${restart ? "restart" : "release"} without claiming older children`, () => withJournal(async file => {
    const nice = new Map([[10, 0], [11, 10]]);
    const { run, calls } = linuxPriority(nice);
    const parent = proc(10, "s");
    const existing = { ...proc(11, "s"), ppid: 10 };
    await setGovernorBackground(["s"], run);
    await applyBackground([parent, existing], run);
    nice.set(12, 10);
    nice.set(13, 10);
    const child = { ...proc(12, "s", 200), ppid: 10 };
    const grandchild = { ...proc(13, "s", 300), ppid: 12 };
    const ps = [grandchild, child, existing, parent];
    if (restart) resetBackgroundForTest(file);
    else {
      const tick = await applyBackground(ps, run);
      expect(tick.filter(p => p.background).map(p => p.pid)).toEqual([13, 12, 10]);
      expect(JSON.parse(readFileSync(file, "utf8")).map(([pid]: number[]) => pid).sort()).toEqual([10, 12, 13]);
      await setGovernorBackground([], run);
    }
    await applyBackground(ps, run);
    expect([...nice.values()]).toEqual([0, 10, 0, 0]);
    expect(calls.filter(([, bg]) => bg)).toEqual([[10, true]]);
    expect(calls.some(([pid]) => pid === 11)).toBe(false);
  }));
}

test("a crash before the first Linux downgrade leaves independent nice levels alone", () => withJournal(async file => {
  const nice = new Map([[20, 0], [21, 10]]);
  const ps = [proc(20, "s"), proc(21, "s")];
  await setGovernorBackground(["s"]);
  let interrupted = "";
  const run = Object.assign(async () => {
    interrupted ||= readFileSync(file, "utf8");
    return false;
  }, { nice: (pid: number) => nice.get(pid) });
  await applyBackground(ps, run);
  expect(JSON.parse(interrupted).map(([pid]: number[]) => pid)).toEqual([20]);
  writeFileSync(file, interrupted);
  resetBackgroundForTest(file);
  const recovery = linuxPriority(nice);
  await applyBackground(ps, recovery.run);
  expect(recovery.calls).toEqual([]);
  expect(nice.get(21)).toBe(10);
}));

for (const earlyRelease of [true, false]) test.skipIf(process.platform !== "linux")(
  `real Linux fork, release ${earlyRelease ? "before" : "after"} first child capture`, () => withJournal(async file => {
  const parent = Bun.spawn(["sh", "-c", "read go; sleep 60 & echo $!; wait"], { stdin: "pipe", stdout: "pipe" });
  let child: number | undefined;
  try {
    const root = proc(parent.pid, "s", Date.now());
    // Exercise Linux inheritance even on workers that cannot undo nice 10.
    // Only the disposable shell is lowered. Record the release requests.
    const restore: number[] = [];
    const run = Object.assign(async (pid: number, bg: boolean) => {
      if (bg) setPriority(pid, 10);
      else restore.push(pid);
      return true;
    }, { nice: getPriority });
    await setGovernorBackground(["s"], run);
    await applyBackground([root], run);
    expect(getPriority(parent.pid)).toBe(10);
    parent.stdin.write("go\n");
    await parent.stdin.end();
    const { value } = await parent.stdout.getReader().read();
    child = Number(new TextDecoder().decode(value).trim());
    expect(child).toBeGreaterThan(1);
    expect(getPriority(child)).toBe(10);
    const ps = [root, { ...proc(child, "s", Date.now()), ppid: parent.pid }];
    if (earlyRelease) {
      await holdForDelivery("s", run);
      expect(restore).toEqual([parent.pid]);
    } else {
      expect((await applyBackground(ps, run)).every(p => p.background)).toBe(true);
    }
    resetBackgroundForTest(file);
    await applyBackground(ps, run);
    expect(restore).toEqual([parent.pid, child]);
  } finally {
    if (child && child > 1 && Number.isSafeInteger(child)) process.kill(child, "SIGTERM");
    parent.kill();
    await parent.exited;
  }
}));

test("a second restart between parent and child restores keeps the child recoverable", () => withJournal(async file => {
  const nice = new Map([[10, 0]]);
  const root = proc(10, "s");
  await setGovernorBackground(["s"]);
  await applyBackground([root], linuxPriority(nice).run);
  nice.set(11, 10);
  const ps = [root, { ...proc(11, "s", 200), ppid: 10 }];
  resetBackgroundForTest(file);
  let interrupted = "";
  const release = Object.assign(async (pid: number) => {
    if (pid !== 10) return false;
    nice.set(pid, 0);
    interrupted = readFileSync(file, "utf8");
    return true;
  }, { nice: (pid: number) => nice.get(pid) });
  await applyBackground(ps, release);
  writeFileSync(file, interrupted);
  resetBackgroundForTest(file);
  const recovery = linuxPriority(nice);
  await applyBackground(ps, recovery.run);
  expect(recovery.calls).toEqual([[11, false]]);
  expect(nice.get(11)).toBe(0);
}));

for (const release of ["delivery", "governor"]) {
  test(`Linux recovers unseen forks after ${release} between captures`, () => withJournal(async file => {
    const nice = new Map([[10, 0], [11, 10]]);
    const { run, calls } = linuxPriority(nice);
    const root = proc(10, "s");
    const old = { ...proc(11, "s"), ppid: 10 };
    await setGovernorBackground(["s"], run);
    await applyBackground([root, old], run);
    nice.set(12, 10);
    const child = { ...proc(12, "s", Date.now()), ppid: 10 };
    if (release === "delivery") await holdForDelivery("s", run);
    else await setGovernorBackground([], run);
    expect(nice.get(10)).toBe(0);
    await holdForDelivery("unrelated", run);
    await applyBackground([], run);
    if (release === "delivery") resetBackgroundForTest(file);
    nice.set(13, 10);
    const later = { ...proc(13, "s", Date.now() + 60000), ppid: 10 };
    const ps = [child, old, root, later];
    await applyBackground(ps, run);
    expect([...nice.values()]).toEqual([0, 10, 0, 10]);
    expect(calls).toEqual([[10, true], [10, false], [12, false]]);
    await applyBackground(ps, run);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);
  }));
}
