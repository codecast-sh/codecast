import { expect, test } from "bun:test";
import { bulkFinishLedger } from "./bulkFinish";

const st = { sessions: {}, agentTasks: { t: { _id: "t", title: "Daily digest", prompt: "", status: "scheduled", schedule_type: "recurring", originating_conversation_id: "c1" } } };
const live = { session_id: "s1", conversation_id: "c1", conversation_title: "Fix the sync" };
const stale = { session_id: "s2" };
const loss = (id: string, extra = {}) => ({ _id: id, title: id, reason: null, queued: false, ...extra });

test("Finish all names triggers, unsent messages and workers, and keeps the prune count", () => {
  const l = bulkFinishLedger(st, [live, stale], { c1: [loss("c1", { queued: true }), loss("worker", { reason: "live" })] });
  expect(Object.fromEntries(l.rows.map((r) => [r.k, r.v]))).toMatchObject({ Working: "1 session", Triggers: "1 trigger canceled", Unsent: "Dropped in 1 session", Pruned: "1 stale row" });
  expect(l.rows.find((r) => r.k === "Working")?.list).toEqual(["worker"]);
});

test("with nothing to lose it still asks, and stale rows alone are a prune", () => {
  expect(bulkFinishLedger({ sessions: {} }, [live], { c1: [loss("c1")] }).name).toBe("Finish session?");
  expect(bulkFinishLedger({ sessions: {} }, [stale, stale], {}).confirm).toBe("Prune 2");
});
