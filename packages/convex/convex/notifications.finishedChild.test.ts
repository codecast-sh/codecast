import { describe, expect, test } from "bun:test";
import { computeInboxSessions } from "./conversations";
import { performNeedsInputCheck, performReleaseDeadParentChildren } from "./notifications";
import { scheduleNeedsInputCheck } from "./managedSessions";
import { settledIdleWorld, type Rec } from "./notifications.needsInput.testkit";
import { makeFakeDb } from "./testDb";

// A helper that finished before its parent ended is history; one still at work, or waiting, goes to
// the person who started it (shared finishedChild, notifications declaredOver).
describe("a finished helper whose parent has ended", () => {
  const now = Date.now();
  const teams = [{ _id: "team1", features: { org: true, session_owners: true } }];
  const team_memberships = [{ _id: "tm_u1", user_id: "u1", team_id: "team1", role: "member", joined_at: 1, visibility: "full" }];
  const done: Rec = { thread_state_status: "done", thread_state_at: now - 10 * 60_000, last_turn_at: now - 12 * 60_000, last_turn_origin: "machine" };
  // Given more work by a machine after its pin, and a harness notice that landed just after it.
  const later = { ...done, last_turn_at: now - 2 * 60_000 };
  const noticed = { ...done, last_turn_at: now - 10 * 60_000 + 84 };
  const listed = async (tables: Record<string, Rec[]>) =>
    (await computeInboxSessions({ db: makeFakeDb(JSON.parse(JSON.stringify(tables))) } as any, "u1" as any, { includeLiveness: false })).sessions.map((r: any) => String(r._id));

  // One helper with a live process in the given status, after the release job of its dead parent.
  const released = async (pin: Rec, agent_status: string | undefined) => {
    const tables: Record<string, Rec[]> = {
      teams, team_memberships, users: [{ _id: "u1", name: "U" }],
      conversations: [
        { _id: "parent", user_id: "u1", team_id: "team1", status: "completed", inbox_killed_at: now - 5, message_count: 30, updated_at: now },
        { _id: "helper", user_id: "u1", team_id: "team1", is_private: false, status: "active", is_subagent: true, parent_conversation_id: "parent", message_count: 5, started_at: now - 3_600_000, updated_at: now, ...pin },
      ],
      managed_sessions: [{ _id: "ms", conversation_id: "helper", user_id: "u1", session_id: "s", last_heartbeat: now - 1000, agent_status }],
      session_owners: [], messages: [], session_decisions: [], decision_inbox: [],
    };
    const db = makeFakeDb(tables);
    await performReleaseDeadParentChildren({ db, scheduler: { runAfter: async () => {} } } as any, { parent_id: "parent", released_at: now - 5 });
    return { tables, released: (await db.get("helper")).parent_released_at !== undefined };
  };
  const afterRelease = async (pin: Rec, agent_status: string | undefined) => {
    const { tables, released: was } = await released(pin, agent_status);
    return { released: was, listed: (await listed(tables)).includes("helper") };
  };

  test("it stays out of the inbox while its process beats on, a notice after its pin or not", async () => {
    for (const pin of [done, noticed, later]) {
      for (const status of ["idle", "done", "stopped"]) expect([status, await afterRelease(pin, status)]).toEqual([status, { released: false, listed: false }]);
    }
  });

  test("put back to work after its pin, it is listed in every status that says it is at work or parked", async () => {
    for (const status of ["working", "thinking", "compacting", "permission_blocked", "waiting", "dormant", "connected", "starting", "resuming"]) {
      // However soon after the pin that turn opened.
      for (const pin of [later, noticed]) expect([status, await afterRelease(pin, status)]).toEqual([status, { released: true, listed: true }]);
      // Still ending the turn it pinned done in, it is finished.
      expect([status, (await afterRelease(done, status)).listed]).toEqual([status, false]);
    }
  });

  // Its parent sent it more just before ending, and the message has not landed yet.
  test("with a message still queued it is released and listed", async () => {
    for (const pin of [done, noticed, later]) {
      expect(await afterRelease({ ...pin, has_pending_messages: true }, "idle")).toEqual({ released: true, listed: true });
    }
  });

  // Its process has just registered, so nothing says the turn that opened after the pin has ended.
  test("prompted after its pin and with no status reported yet, it is listed", async () => {
    expect(await afterRelease(later, undefined)).toEqual({ released: true, listed: true });
    expect(await afterRelease(done, undefined)).toEqual({ released: false, listed: false });
  });

  // A `cast decide` card in front of its person, beside its done pin.
  const withCard = (card: Rec, conv: Rec = {}) => {
    const w = settledIdleWorld({
      conv: { short_id: "jx7card", team_id: "team1", is_private: false, ...done, is_subagent: true, parent_conversation_id: "parent", ...conv },
      extra: { teams, team_memberships, pending_messages: [], session_owners: [], session_decisions: [{ _id: "d1", conversation_id: "conv1", user_id: "u1", status: "pending", asked_user_ids: ["u1"], ...card }] },
    });
    w.tables.conversations.push({ _id: "parent", user_id: "u1", title: "Lead session", status: "active", team_id: "team1", message_count: 30, updated_at: now - 60_000, inbox_killed_at: now });
    return w;
  };

  test("done with a question card still open, it is listed; an advisory card or one no person is asked does not list it", async () => {
    for (const [card, lists] of [[{ blocking: true }, true], [{ blocking: false }, false], [{ blocking: true, asked_user_ids: [] }, false]] as const) {
      const { ctx, tables } = withCard(card);
      expect(await performReleaseDeadParentChildren(ctx as any, { parent_id: "parent", released_at: now })).toEqual(lists ? { released: 1, rechecked: 1 } : { released: 0, rechecked: 0 });
      if (lists) await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
      expect((await listed(tables)).includes("conv1")).toBe(lists);
    }
  });

  test("cut off by its provider, it is listed only for a question card it left open", async () => {
    for (const [status, lists] of [["pending", true], ["answered", false]] as const) {
      const { ctx, tables } = withCard({ blocking: true, status }, { thread_state_status: undefined, thread_state_at: undefined, pending_api_error: true, pending_api_error_kind: "limit" });
      expect(await performReleaseDeadParentChildren(ctx as any, { parent_id: "parent", released_at: now })).toEqual(lists ? { released: 1, rechecked: 1 } : { released: 0, rechecked: 0 });
      await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
      expect((await listed(tables)).includes("conv1")).toBe(lists);
    }
  });

  test("released at work, then done with its card open, it is checked at that settle and listed", async () => {
    const { ctx, tables } = withCard({ blocking: true }, { parent_released_at: now - 30 * 60_000 });
    expect(await listed(tables)).not.toContain("conv1");
    // One not released schedules no such check when it settles done.
    const settles = async (parent_released_at: number | undefined) => {
      let scheduled = 0;
      tables.conversations[0]!.parent_released_at = parent_released_at;
      await scheduleNeedsInputCheck({ ...ctx, scheduler: { runAfter: async () => { scheduled++; } } } as any, "conv1" as any, "done", now);
      return scheduled;
    };
    const unreleased = await settles(undefined);
    expect(await settles(now - 30 * 60_000)).toBe(unreleased + 1);
    expect(await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" })).toEqual({ notified: false, reason: "decision_card" });
    expect(await listed(tables)).toContain("conv1");
  });

  // Its done pin says it finished, its settle verdict that it asks: the ask wins, and its person lists it.
  test("waiting on its person, it is listed", async () => {
    const { ctx, tables } = settledIdleWorld({
      conv: {
        short_id: "jx7wait", team_id: "team1", is_private: false, thread_state: "Which price band for Texas?", ...done, is_subagent: true, parent_conversation_id: "parent",
        hand_wake_notified_key: "5:Which price band for Texas?", settle_verdict: "needs_input", settle_verdict_at: now,
      },
      extra: { teams, team_memberships, pending_messages: [], session_owners: [] },
    });
    tables.conversations.push({ _id: "parent", user_id: "u1", title: "Lead session", status: "active", team_id: "team1", message_count: 30, updated_at: now - 60_000, inbox_killed_at: now });
    await performReleaseDeadParentChildren(ctx as any, { parent_id: "parent", released_at: now });
    await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
    expect(tables.conversations[0]).toMatchObject({ parent_released_at: now, wait_up_person: "u1", wait_up_count: 5 });
    expect(await listed(tables)).toContain("conv1");
  });
});
