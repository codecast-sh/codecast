import { test, expect } from "bun:test";
import { DeadWait } from "./asleepHand.ts";
test("W a living driver whose daemon goes silent 4 times, wakes still queued, is not killed", async () => {
  let t = 0; performance.now = () => t; let kills = 0;
  const w = new DeadWait({ wake: async () => ({ ok: 1 }), sends: async () => ({ sends: [{ created_at: Date.now(), status: "pending" }] }), kill: async () => { kills++; } });
  for (let i = 0; i < 4; i++) {
    for (let m = 0; m < 6; m++) { await w.gone({ is_live: false, agent_status: "stopped" }); t += 60_000; }  // 6 min silent
    for (let m = 0; m < 5; m++) { w.back(); t += 60_000; }                                                  // 5 min back
  }
  expect(kills).toBe(0);
});
