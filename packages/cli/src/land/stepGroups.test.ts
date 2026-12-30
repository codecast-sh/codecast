import { expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { stepGroups, stopThenRelease } from "./stepGroups";
import type { ProcRow } from "../processTable";

function fixture() {
  const pid = 2147483001;
  const child = Object.assign(new EventEmitter(), { pid, exitCode: null as number | null, signalCode: null });
  let live = true;
  const signals: string[] = [];
  const born = "Mon Jan 01 00:00:00 2024";
  let rows: ProcRow[] = [pid, pid + 1].map(p => ({ pid: p, ppid: pid, pgid: pid, uid: 1000,
    command: "step", startedAt: born, capturedAtMs: Date.parse(born) + 2000 }));
  const original = process.kill.bind(process);
  const kill = spyOn(process, "kill").mockImplementation(((p: number, sig: any) => {
    if (p !== -pid) return original(p, sig);
    if (!live) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    if (sig !== 0) {
      signals.push(sig);
      child.exitCode = 0; child.emit("close", 0);
      if (sig === "SIGKILL") live = false;
    }
    return true;
  }) as any);
  const groups = stepGroups({ readTable: async () => rows } as any);
  groups.trackStep(child as any);
  return { groups, signals, child, setLive: (v: boolean) => { live = v; },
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
