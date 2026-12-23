// The proof that a run's session is gone (handStop.ts), and what may not pass for it (ct-117025).
import { afterEach, expect, spyOn, test } from "bun:test";
import { DeadWait } from "./asleepHand.js";
import { stopAndProve } from "./handStop.js";
let restore = () => {};
afterEach(() => { restore(); restore = () => {}; });

const brief = { graceMs: 40, pollIntervalMs: 5 };

test("a session read live, a refused kill and an old answer are no proof it is gone", async () => {
  const ok = async () => ({ ok: true });
  expect((await stopAndProve(async () => ({ is_live: true, agent_status: "working" }), ok, brief)).proof).toBe("unproven");
  expect((await stopAndProve(async () => ({ is_live: true, stopped: { at: 1, run_id: "r", gone_at: 2 } }), ok, brief)).proof).toBe("unproven");
  expect((await stopAndProve(async () => ({ is_live: false, agent_status: "stopped" }), async () => null, brief)).proof).toBe("unproven");
  expect((await stopAndProve(async () => null, ok, brief)).proof).toBe("unproven");
  expect((await stopAndProve(async () => undefined, ok, brief)).proof).toBe("unproven");
});

test("a daemon that falls silent again and again, its wakes still queued, does not get its living driver given up", async () => {
  let t = 0; const now = spyOn(performance, "now").mockImplementation(() => t); restore = () => now.mockRestore(); let given = 0;
  const w = new DeadWait({ wake: async () => ({ ok: 1 }), sends: async () => ({ sends: [{ created_at: Date.now(), status: "pending" }] }) });
  for (let i = 0; i < 4; i++) {
    for (let m = 0; m < 6; m++) { if (await w.gone({ is_live: false, agent_status: "stopped" })) given++; t += 60_000; }  // 6 min silent
    for (let m = 0; m < 5; m++) { w.back(); t += 60_000; }                                                  // 5 min back
  }
  expect(given).toBe(0);
});
