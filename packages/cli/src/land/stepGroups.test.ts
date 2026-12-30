import { expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { stepGroups, stopThenRelease } from "./stepGroups";
import type { ProcRow } from "../processTable";

function fixture(o: { firstEmpty?: boolean; alwaysEmpty?: boolean; closeOnRetry?: boolean } = {}) {
  const pid = 2147483001;
  const child = Object.assign(new EventEmitter(), { pid, exitCode: null as number | null, signalCode: null });
  let live = true;
  const signals: string[] = [];
  const born = "Mon Jan 01 00:00:00 2024";
  let rows: ProcRow[] = [pid, pid + 1].map(p => ({ pid: p, ppid: pid, pgid: pid, uid: 1000,
    command: "step", startedAt: born, capturedAtMs: Date.parse(born) + 2000 }));
  let reads = 0;
  const close = () => { child.exitCode = 0; child.emit("close", 0); };
  const original = process.kill.bind(process);
  const kill = spyOn(process, "kill").mockImplementation(((p: number, sig: any) => {
    if (p !== -pid) return original(p, sig);
    if (!live) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    if (sig !== 0) {
      signals.push(sig);
      if (!o.firstEmpty || sig === "SIGKILL") close();
      if (sig === "SIGKILL") live = false;
    }
    return true;
  }) as any);
  const groups = stepGroups({ readTable: async () => {
    reads++;
    if (reads === 2 && o.closeOnRetry) close();
    return o.alwaysEmpty || (o.firstEmpty && reads === 1) ? [] : rows;
  } });
  groups.trackStep(child as any);
  return { groups, signals, child, close, reads: () => reads, setLive: (v: boolean) => { live = v; },
    reuse: () => { rows = rows.map(r => ({ ...r, startedAt: "Tue Jan 02 00:00:00 2024" })); },
    done: () => { live = false; kill.mockRestore(); } };
}

test("TERM shell close keeps its group for KILL, including a zero grace", async () => {
  const s = fixture();
  try {
    expect(await s.groups.stopSteps(0)).toBe(false);
    expect(await s.groups.stopSteps(30, "SIGKILL")).toBe(true);
    expect(s.signals).toEqual(["SIGTERM", "SIGKILL"]);
  } finally { s.done(); }
});

test("a surviving group never releases the lease inside the short signal grace", async () => {
  const s = fixture();
  let released = false;
  try {
    await stopThenRelease(() => s.groups.stopSteps(0), async () => { released = true; });
    expect(released).toBe(false);
  } finally { s.done(); }
});

test("a normally closed empty group is forgotten before its pid is reused", async () => {
  const s = fixture();
  try {
    s.setLive(false); s.child.exitCode = 0; s.child.emit("close", 0);
    s.setLive(true); s.reuse();
    expect(await s.groups.stopSteps(0, "SIGKILL")).toBe(true);
    expect(s.signals).toEqual([]);
  } finally { s.done(); }
});

test("a recycled group between the TERM and KILL passes is never signalled", async () => {
  const s = fixture();
  try {
    await s.groups.stopSteps(0);
    s.reuse();
    await s.groups.stopSteps(0, "SIGKILL");
    expect(s.signals).toEqual(["SIGTERM"]);
  } finally { s.done(); }
});

test("an empty TERM snapshot is retried while the shell owns the group, then KILL reaches its survivor", async () => {
  const s = fixture({ firstEmpty: true });
  try {
    expect(await s.groups.stopSteps(60)).toBe(false);
    expect(s.reads()).toBe(2);
    s.close();
    expect(await s.groups.stopSteps(30, "SIGKILL")).toBe(true);
    expect(s.signals).toEqual(["SIGTERM", "SIGKILL"]);
  } finally { s.done(); }
});

for (const scenario of ["empty", "closed during retry"] as const) {
  test(`${scenario} snapshots keep the lease when no survivor identity can be proved`, async () => {
    const s = fixture({ firstEmpty: true, alwaysEmpty: scenario === "empty", closeOnRetry: scenario === "closed during retry" });
    let released = false;
    try {
      await stopThenRelease(async () => {
        await s.groups.stopSteps(60);
        expect(s.reads()).toBe(2);
        s.close();
        return s.groups.stopSteps(30, "SIGKILL");
      }, async () => { released = true; });
      expect(released).toBe(false);
      expect(s.signals).toEqual(["SIGTERM"]);
    } finally { s.done(); }
  });
}
