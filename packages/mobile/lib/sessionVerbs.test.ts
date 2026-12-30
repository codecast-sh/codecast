import { describe, expect, test } from "bun:test";
import type { TaskRow } from "@codecast/web/components/triggerTasks";
import { killLosses, killReview, offersDone, reviewedKill } from "./sessionVerbs";

// The real clock: a Kill review reads the session at the moment it is pressed.
const NOW = Date.now();
const ID = "c".repeat(32);
const settled = { _id: ID, title: "Fix the sync", message_count: 12, agent_status: "idle", updated_at: NOW - 60 * 60_000, last_heartbeat: NOW - 1000, is_idle: true };
const trigger = (title: string, status = "scheduled"): TaskRow =>
  ({ _id: title, title, prompt: "", status, schedule_type: "recurring", originating_conversation_id: ID }) as TaskRow;

describe("what Kill asks first", () => {
  test("nothing to cancel: no review, the kill goes behind the undo bar", () => {
    expect(killReview(settled, [trigger("Done", "completed")])).toBe(null);
  });

  test("names the triggers it cancels", () => {
    const r = killReview(settled, [trigger("Daily digest"), trigger("CI check")])!;
    expect(r.title).toBe("Finish session: Fix the sync?");
    expect(r.message).toContain("Triggers: 2 triggers canceled (Daily digest, CI check)");
    expect(r.confirm).toBe("Done");
    expect(r.keep).toBe("Keep it");
  });

  test("names the unsent messages it drops", () => {
    const message = killReview({ ...settled, has_pending: true }, [])!.message;
    expect(message).toContain("Unsent: Messages dropped");
    expect(message).not.toContain("Triggers");
  });

  test("names the turn it cuts off", () => {
    const r = killReview({ ...settled, is_idle: false }, [])!;
    expect(r.message).toContain("Lost: Unfinished turns");
    expect(r.keep).toBe("Keep running");
  });

  test("names what else it cuts off: a question waiting on you, background work", () => {
    expect(killReview({ ...settled, awaiting_input: true }, [])!.message).toContain("Lost: Questions waiting on you");
    const bg = { ...settled, open_tasks_at: NOW - 1000, open_tasks: [{ id: "b1" }], last_heartbeat: NOW - 1000 };
    expect(killReview(bg as any, [])!.message).toContain("Lost: Background work");
  });
});

describe("what the row alone cannot say", () => {
  test("a message just sent asks first, before the row says it is queued", () => {
    const pending = { [ID]: [{ content: "one more thing", timestamp: Date.now() }] };
    expect(killReview(settled, [], {}, { pending })!.message).toContain("Unsent: Messages dropped");
  });

  test("the server's word on a thin row and its workers, and a session it could not check", () => {
    const worker = { _id: "w", title: "Worker", reason: "live" as const, queued: false };
    const own = { _id: ID, title: "Fix the sync", reason: null, queued: false };
    expect(killReview(settled, [], {}, { losses: { [ID]: [own] } })).toBe(null);
    expect(killReview(settled, [], {}, { losses: { [ID]: [own, worker] } })!.message).toContain("(Worker)");
    expect(killReview(settled, [], {}, { losses: { [ID]: null } })!.message).toContain("Not checked");
  });
});

describe("what ending several at once would lose", () => {
  test("names the canceled triggers and the cut-off turns, and nothing when there is nothing", () => {
    const other = { ...settled, _id: "d".repeat(32), title: "Still going", is_idle: false };
    const rows = [settled, other] as any[];
    const lines = killLosses(rows, [trigger("Daily digest")], Object.fromEntries(rows.map((r) => [r._id, r])));
    expect(lines.join("\n")).toContain("Daily digest");
    expect(lines.join("\n")).toContain("Lost: Unfinished turns");
    expect(killLosses([settled] as any[], [], { [ID]: settled as any })).toEqual([]);
  });
});

describe("one reviewed Kill for every phone surface (the menu, a Stashed row)", () => {
  const run = (row: typeof settled & Record<string, unknown>, tasks: TaskRow[]) => {
    const calls: string[] = [];
    let confirm: (() => void) | null = null;
    reviewedKill(row, tasks, { hold: (id) => calls.push(`hold ${id}`), ask: (r, c) => { calls.push(`ask ${r.title}`); confirm = c; } });
    return { calls, confirm: () => (confirm as (() => void) | null)?.() };
  };

  test("a set-aside session mid-turn asks first, and kills only on confirm", () => {
    const k = run({ ...settled, is_idle: false }, []);
    expect(k.calls).toEqual(["ask Finish session: Fix the sync?"]);
    k.confirm();
    expect(k.calls).toEqual(["ask Finish session: Fix the sync?", `hold ${ID}`]);
  });

  test("a role's own session is not stopped: the server refuses it", () => {
    expect(offersDone({ standing_role_id: "r1" })).toBe(false);
    expect(run({ ...settled, standing_role_id: "r1" }, []).calls).toEqual([]);
  });

  test("a session with nothing to lose goes straight behind the undo bar", () => {
    expect(run(settled, []).calls).toEqual([`hold ${ID}`]);
  });
});
