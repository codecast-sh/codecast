import { expect, test } from "bun:test";
import { applyBackground, resetBackgroundForTest } from "./backgroundPriority";
import { finishGovernorTick } from "./daemon";
import { LoadGovernor, type CageCandidate } from "./loadGovernor";

test("a busy daemon switches background sessions even when the level and count stay the same", async () => {
  resetBackgroundForTest();
  try {
    const governor = new LoadGovernor(16);
    const processes = ["a", "b"].map((sessionId, i) => ({
      sessionId, pid: i + 10, ppid: 1, startedAt: 100, name: "worker", kind: "tool" as const, cpu: 0, rss: 1,
    }));
    const calls: [number, boolean][] = [];
    const run = async (pid: number, bg: boolean) => { calls.push([pid, bg]); return true; };
    const snapshot = () => applyBackground(processes, run);
    const tick = async (at: number, candidates: CageCandidate[]) => {
      const before = governor.level;
      const count = governor.confined.length;
      const after = governor.observe({ at, busy: 0.95, loadPerCore: 10 }, candidates);
      await finishGovernorTick(count, { before, after }, governor.confined, run, async () => { await snapshot(); });
      return (await snapshot()).filter(p => p.background).map(p => p.sessionId);
    };
    expect(await tick(0, [{ id: "a", cpu: 80 }, { id: "b", cpu: 1 }])).toEqual(["a"]);
    expect(await tick(5000, [{ id: "b", cpu: 80 }])).toEqual(["b"]);
    expect(calls).toEqual([[10, true], [10, false], [11, true]]);
  } finally {
    resetBackgroundForTest();
  }
});
