import { describe, expect, test } from "bun:test";
import { performNeedsInputCheck, performReleaseDeadParentChildren } from "./notifications";
import { releaseDeadParentChildrenLater } from "./lib/deadParentRelease";
import { applyHideTransition, deleteConversationBySessionIdCore } from "./cleanup";
import { type Rec } from "./notifications.needsInput.testkit";
import { makeFakeDb } from "./testDb";
import { blocked, now, member, teams, parentWorld } from "./notifications.owners.testkit";

// What a killed or deleted lead leaves behind (lib/deadParentRelease.ts): who hears its workers' waits.
describe("a dead lead's workers", () => {
  test("a parent's death releases its running and waiting children and re-checks the waits, once its cascade has run, only under the flag", async () => {
    const child = (id: string, extra: Rec) => ({ _id: id, user_id: "u1", team_id: "team1", is_private: false, status: "active", is_subagent: true, parent_conversation_id: "parent", message_count: 5, updated_at: now, ...extra });
    const world = (flag: boolean) => makeFakeDb({
      teams: [...teams(flag), { _id: "team2", features: {} }, { _id: "team3", features: { session_owners: true } }],
      users: [{ _id: "u1" }], team_memberships: [member("u1")],
      conversations: [
        { _id: "parent", user_id: "u1", team_id: "team1", status: "completed", inbox_killed_at: now - 5, message_count: 30, updated_at: now },
        // A wait it told its parent, still standing (no message since).
        child("told", { hand_wake_notified_key: "5:Which band?" }),
        // A wait it told before its last message: over.
        child("told_before", { hand_wake_notified_key: "4:Which band?" }),
        // Its agent process is running.
        child("running", {}),
        // Cut off by its model provider: nobody wants its result now, unless it had asked a person something.
        child("cut_off", { hand_wake_notified_key: "5:stopped", pending_api_error: true, pending_api_error_kind: "auth" }),
        child("cut_off_running", { pending_api_error: true, pending_api_error_kind: "limit" }),
        child("asked_then_cut_off", { hand_wake_notified_key: "5:x", pending_api_error: true, pending_api_error_kind: "auth", settle_ask: { need: "decision", text: "Pick a band" } }),
        // A nested worker is never classified: its question is only in its pin.
        child("blocked_then_cut_off", { hand_wake_notified_key: "5:You: Which price band for Texas?", pending_api_error: true, pending_api_error_kind: "auth", thread_state_status: "blocked", thread_state: "You: Which price band for Texas?", thread_state_at: now }),
        // History: idle with no process, and finished.
        child("idle", {}),
        child("finished", { status: "completed" }),
        child("killed", { hand_wake_notified_key: "5:x", inbox_killed_at: now }),
        child("released_before", { parent_released_at: now - 100, hand_wake_notified_key: "5:x" }),
        // A running child in another team: its own team's flag decides.
        child("other_team_off", { team_id: "team2" }),
        child("other_team_on", { team_id: "team3" }),
        // A session it only spawned, waiting: its peer, never released.
        { ...child("spawned_told", { hand_wake_notified_key: "5:x" }), is_subagent: false, parent_conversation_id: undefined, spawned_by_conversation_id: "parent" },
      ],
      managed_sessions: ["running", "cut_off_running", "other_team_off", "other_team_on"].map((c) => ({ _id: `ms_${c}`, conversation_id: c, user_id: "u1", session_id: `s_${c}`, last_heartbeat: now - 1000 })),
    });
    for (const flag of [true, false]) {
      const db = world(flag);
      const runs: Array<{ ms: number; args: any }> = [];
      const ctx = { db, scheduler: { runAfter: async (ms: number, _fn: unknown, args: any) => { runs.push({ ms, args }); } } };
      await releaseDeadParentChildrenLater(ctx as any, await db.get("parent"));
      if (!flag) { expect(runs).toEqual([]); continue; }
      expect(runs).toEqual([{ ms: 60_000, args: { parent_id: "parent", released_at: now - 5 } }]);
      // One pass, over the nested children only: a spawned peer is not its child.
      runs.length = 0;
      expect(await performReleaseDeadParentChildren(ctx as any, { parent_id: "parent", released_at: now - 5 })).toEqual({ released: 5, rechecked: 4 });
      expect(runs.map((r) => r.args)).toEqual([{ conversation_id: "told" }, { conversation_id: "asked_then_cut_off" }, { conversation_id: "blocked_then_cut_off" }, { conversation_id: "released_before" }]);
      const releasedAt = async (id: string) => (await db.get(id)).parent_released_at;
      expect(await Promise.all(["told", "running", "other_team_on"].map(releasedAt))).toEqual([now - 5, now - 5, now - 5]);
      expect(await Promise.all(["told_before", "cut_off", "cut_off_running", "idle", "finished", "killed", "other_team_off"].map(releasedAt))).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
      expect(await releasedAt("released_before")).toBe(now - 100);
      expect(await releasedAt("spawned_told")).toBeUndefined();
    }
  });

  test("a dead lead's worker its provider cut off reaches its person only with a question of its own", async () => {
    for (const [pin, raised] of [[{ ...blocked }, true], [{ thread_state_status: undefined, thread_state: undefined }, false]] as const) {
      const { ctx, tables } = parentWorld(true, { inbox_killed_at: now - 5 });
      Object.assign(tables.conversations[0], pin, { is_subagent: true, pending_api_error: true, pending_api_error_kind: "auth" });
      await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
      expect([raised, tables.conversations[0].wait_up_at !== undefined]).toEqual([raised, raised]);
    }
  });

  test("the root kill schedules the release job; a child the cascade takes down only when it has children of its own", async () => {
    const db = makeFakeDb({
      teams: teams(true), users: [{ _id: "u1" }], team_memberships: [member("u1")],
      conversations: [
        { _id: "parent", user_id: "u1", team_id: "team1", status: "active", message_count: 30, updated_at: now },
        { _id: "leaf", user_id: "u1", team_id: "team1", status: "active", is_subagent: true, parent_conversation_id: "parent", message_count: 3, updated_at: now },
        { _id: "branch", user_id: "u1", team_id: "team1", status: "active", is_subagent: true, parent_conversation_id: "parent", message_count: 3, updated_at: now },
        { _id: "grandchild", user_id: "u1", team_id: "team1", status: "active", is_subagent: true, parent_conversation_id: "branch", message_count: 3, updated_at: now },
      ],
    });
    const runs: any[] = [];
    const ctx = { db, scheduler: { runAfter: async (_ms: number, _fn: unknown, args: any) => { runs.push(args); } } };
    const kill = async (id: string, victim: boolean) => {
      const doc = await db.get(id);
      await db.patch(id, { inbox_dismissed_at: now });
      await applyHideTransition(ctx as any, doc, { inbox_dismissed_at: now }, { forceKill: true, cascade: false, ...(victim ? { cascadeVictim: true } : {}) });
    };
    const scheduledFor = (id: string) => runs.some((a) => a.parent_id === id && typeof a.released_at === "number");
    await kill("parent", false);
    await kill("leaf", true);
    await kill("branch", true);
    expect([scheduledFor("parent"), scheduledFor("leaf"), scheduledFor("branch")]).toEqual([true, false, true]);
  });

  test("deleting a session schedules the release job for its children", async () => {
    const db = makeFakeDb({
      teams: teams(true), users: [{ _id: "u1" }], team_memberships: [member("u1")],
      conversations: [{ _id: "parent", user_id: "u1", team_id: "team1", session_id: "sess-parent", status: "active", message_count: 0, updated_at: now }],
      messages: [],
    });
    const runs: any[] = [];
    await deleteConversationBySessionIdCore({ db, scheduler: { runAfter: async (_ms: number, _fn: unknown, args: any) => { runs.push(args); } } } as any, { session_id: "sess-parent" });
    expect(await db.get("parent")).toBeNull();
    expect(runs).toContainEqual({ parent_id: "parent", released_at: expect.any(Number) });
  });
});
