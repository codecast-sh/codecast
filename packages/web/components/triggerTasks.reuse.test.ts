import { describe, expect, it } from "bun:test";
import { foreignTriggerConvIds, partitionTriggerInbox, triggerDockView, type TaskRow } from "./triggerTasks";
import type { InboxSession } from "../store/inboxStore";

// Switching sessions reads the same triggers and sessions again: the projections keep their work until a new snapshot.

const session = (id: string, extra: Partial<InboxSession> = {}): InboxSession => ({
  _id: id,
  session_id: `session-${id}`,
  // A settled row as the server ships it (ct-47609): a minute of quiet, the
  // status change past the idle grace, the last turn the agent's.
  updated_at: Date.now() - 60_000,
  agent_status_updated_at: Date.now() - 60_000,
  last_role_is_user: false,
  agent_type: "claude_code",
  message_count: 3,
  is_idle: true,
  has_pending: false,
  last_user_message: "hi",
  title: `Session ${id}`,
  ...extra,
});

const task = (id: string, extra: Partial<TaskRow> = {}): TaskRow => ({
  _id: id,
  title: `Task ${id}`,
  prompt: "do the thing",
  status: "scheduled",
  schedule_type: "recurring",
  interval_ms: 3_600_000,
  run_at: Date.now() + 3_600_000,
  run_count: 1,
  created_at: Date.now() - 86_400_000,
  ...extra,
});

describe("trigger projections across focus changes", () => {
  const armedHome = (id: string, kind: "standing" | "once") =>
    session(id, { armed_trigger_kind: kind } as Partial<InboxSession>);

  it("reuses roster order on focus changes while refreshing unread and absorption", () => {
    let reads = 0;
    const later = task("later", { originating_conversation_id: "home", last_run_at: 4, run_at: 9 });
    Object.defineProperty(later, "created_at", { get() { reads++; return 1; } });
    const tasks = [later, task("past", { status: "completed" }), task("first", { created_at: 2, run_at: 9 })];
    const sessions = { home: session("home", { last_user_message: undefined }) };
    const first = partitionTriggerInbox(tasks, sessions, { seenAt: 1 });
    expect(first.absorbedIds.has("home")).toBe(true);
    expect(triggerDockView(first.rows, true).unreadCount).toBe(1);
    const initial = reads;
    expect(initial).toBeGreaterThan(0);
    const next = partitionTriggerInbox(tasks, sessions, { focusedId: "home", seenAt: 5 });
    expect(next.absorbedIds.has("home")).toBe(false);
    expect(triggerDockView(next.rows, true).unreadCount).toBe(0);
    expect(next.rows.map(r => r.task._id)).toEqual(["first", "later"]);
    expect(reads).toBe(initial);
    const changed = partitionTriggerInbox([later, task("first", { created_at: 0, run_at: 9 })], sessions);
    expect(changed.rows.map(r => r.task._id)).toEqual(["later", "first"]);
  });

  it("shares the armed session scan across readers and refreshes it on a new snapshot", () => {
    let scans = 0;
    const sessions = new Proxy({ bot: armedHome("bot", "once"), mine: armedHome("mine", "standing") }, {
      ownKeys(target) { scans++; return Reflect.ownKeys(target); },
    });
    const own = [task("t1", { originating_conversation_id: "mine" })];
    expect(foreignTriggerConvIds(sessions, own)).toEqual(["bot"]);
    expect(foreignTriggerConvIds(sessions, [], 1)).toEqual(["bot"]);
    expect(foreignTriggerConvIds(sessions, [])).toEqual(["bot", "mine"]);
    expect(scans).toBe(1);
    expect(foreignTriggerConvIds({ ...sessions, bot: session("bot") }, own)).toEqual([]);
  });
});
