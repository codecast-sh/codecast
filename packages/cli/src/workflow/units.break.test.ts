import { test, expect } from "bun:test";
import { resumePoint } from "./runResume.js";
import { parseWorkflowSource } from "./parser.js";
import { teardownConversationBackends } from "../daemon.js";
import { stopAndProve } from "./handStop.js";
const g = parseWorkflowSource(`digraph d { start [shape=Mdiamond]
 drive [backend=session, agent=claude, prompt="x"]
 done [shape=Msquare]
 start -> drive
 drive -> done }`);
test("R no checkpoint: the row's running session is waited on", () => {
  const p = resumePoint(g, { status: "running", current_node_id: "drive", node_statuses: [{ node_id: "drive", status: "running", session_id: "jx7hand" }] }, null);
  expect(Object.keys(p!.hands)).toEqual(["drive"]);
});
test("S codex: a failed interrupt is not reported as killed", async () => {
  const r = await teardownConversationBackends("c1", { appServerConversations: new Map([["c1", "t1"]]), appServerThreads: new Map(), startedTmux: { get: () => undefined }, killTmuxTree: async () => {}, deleteStarted() {}, stopHeartbeat() {}, forgetPersisted() {}, interruptActiveTurn: async () => { throw new Error("timeout"); } });
  expect(r.killedAppServer).toBe(false);
});
test("T revived between kill and proof is not gone", async () => {
  expect(await stopAndProve(async () => ({ is_live: true, agent_status: "working" }), async () => ({ ok: true }), { graceMs: 40, pollIntervalMs: 5 })).toBe("unproven");
});
test("U old gone_at on a row that is live again is not gone", async () => {
  expect(await stopAndProve(async () => ({ is_live: true, stopped: { at: 1, run_id: "r", gone_at: 2 } }), async () => ({ ok: true }), { graceMs: 40, pollIntervalMs: 5 })).toBe("unproven");
});
test("V kill refused every time is not gone", async () => {
  expect(await stopAndProve(async () => ({ is_live: false, agent_status: "stopped" }), async () => null, { graceMs: 40, pollIntervalMs: 5 })).toBe("unproven");
});
