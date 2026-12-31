import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { enqueuePendingMessage } from "./pendingMessages";
import { settleClientResolution } from "./sessionDecisions";
import { computeInboxSessions, computeSessionsLiveness } from "./conversations";
import { inboxEpoch } from "@codecast/shared/contracts";
import { makeFakeDb } from "./testDb";
import { makeQueueWaitDb } from "./lib/queueWait";
import { actingPersonOf } from "./lib/userSend";

// Talking to a session from a decision (own-words answer) puts that session in
// the answerer's inbox:
// 1. A standing role session (like CEO, is_anchor: true) is out of hidden from
//    the moment a person's send waits in its queue (person_waiting_since). The
//    turn's own stamp (last_turn_origin/by) stays with the transcript, since it
//    names who the turn already running acts for.
// 2. Under the owners model, an own-words answer on a non-standing, non-team
//    session adds the answerer as an owner so it lands in their inbox even if
//    it was not loaded on the client yet; standing role seats, team sessions,
//    and structured option picks are left alone.
const ME = "users_me";
const OTHER = "users_other";
const TEAM = "teams_t";
const ROLE = "org_roles_ceo";
const NOW = 1_800_000_000_000 + 25_000;
const EPOCH = inboxEpoch(NOW);
const MIN = 60_000;

let nowSpy: ReturnType<typeof spyOn>;
beforeEach(() => { nowSpy = spyOn(Date, "now").mockReturnValue(NOW); });
afterEach(() => { nowSpy.mockRestore(); });

function world(extra: Record<string, any[]> = {}) {
  const base = {
    status: "active", team_id: TEAM, workspace: `team:${TEAM}`, is_private: false, message_count: 5,
    last_message_role: "assistant", updated_at: EPOCH - 5 * MIN, started_at: EPOCH - 30 * MIN,
  };
  return makeFakeDb({
    teams: [{ _id: TEAM, name: "Union", features: { session_owners: true } }],
    team_memberships: [
      { _id: "tm_me", team_id: TEAM, user_id: ME, role: "admin" },
      { _id: "tm_other", team_id: TEAM, user_id: OTHER, role: "member" },
    ],
    users: [
      { _id: ME, name: "Ashot", email: "ashot@example.com" },
      { _id: OTHER, name: "Sam", email: "sam@example.com" },
    ],
    org_roles: [{ _id: ROLE, team_id: TEAM, handle: "ceo", name: "CEO" }],
    session_owners: [],
    session_team_owners: [],
    managed_sessions: [],
    messages: [],
    pending_messages: [],
    session_decisions: [],
    decision_inbox: [],
    conversations: [
      { _id: "conversations_ceo", user_id: ME, title: "CEO", anchor_id: "anchors_ceo", standing_role_id: ROLE, last_turn_origin: "machine", ...base },
      { _id: "conversations_hand", user_id: OTHER, title: "Role hand", org_role_id: ROLE, role_started: true, ...base },
      { _id: "conversations_team", user_id: OTHER, title: "Team thread", team_owner_team_id: TEAM, ...base },
    ],
    ...extra,
  });
}

describe("talking to a session from a decision puts it in the person's inbox", () => {
  // Every wrapped mutation's db keeps the queue stamps (functions.ts).
  const sendTo = async (db: any, fields: any) =>
    enqueuePendingMessage({ db: makeQueueWaitDb(db, db) } as any, await db.get("conversations_ceo"), ME as any, fields);
  const ceoBucket = async (db: any) => {
    const { liveness } = await computeSessionsLiveness({ db } as any, ME as any);
    return liveness.conversations_ceo?.bucket;
  };

  test("a person's send into a standing role session shows it before the turn starts", async () => {
    const db = world();
    expect(await ceoBucket(db)).toBe("hidden");
    await sendTo(db, { content: "Decision: Hold only cold outreach\n<decision-answer id=\"d1\" question=\"Hold?\" />", human: true });
    expect(await ceoBucket(db)).toBe("working");
  });

  test("a machine wake leaves a standing role session hidden", async () => {
    const db = world();
    await sendTo(db, { content: "<session-message from=\"jx79d5w\">routine update</session-message>" });
    expect(await ceoBucket(db)).toBe("hidden");
  });

  test("a waiting send does not change who the running turn acts for", async () => {
    const db = world();
    await db.patch("conversations_ceo", { last_turn_origin: "person", last_turn_by: OTHER });
    await sendTo(db, { content: "Hold only cold outreach", human: true });
    expect(actingPersonOf(await db.get("conversations_ceo"), ME as any)).toBe(OTHER as any);

    const machine = world();
    await sendTo(machine, { content: "Hold only cold outreach", human: true });
    expect((await machine.get("conversations_ceo")).last_turn_origin).toBe("machine");
  });

  test("an own-words decision answer adds the answerer as owner on a role hand so it lands in their inbox", async () => {
    const db = world({
      session_decisions: [{
        _id: "session_decisions_1", conversation_id: "conversations_hand", session_id: "s1",
        user_id: OTHER, asked_user_ids: [ME], question: "Hold them?",
        options: [{ label: "Yes, hold them" }, { label: "Send now" }],
        blocking: true, status: "pending", created_at: NOW - MIN,
      }],
    });
    const beforeInbox = (await computeInboxSessions({ db } as any, ME as any, { includeLiveness: false })).sessions.map((s: any) => s._id);
    expect(beforeInbox).not.toContain("conversations_hand");

    const row = await db.get("session_decisions_1");
    await settleClientResolution(
      { db } as any,
      row,
      { status: "answered", answer_text: "Hold only cold outreach" },
      ME as any,
      NOW,
    );
    const owners = (await db.query("session_owners").collect()).filter((r: any) => r.conversation_id === "conversations_hand");
    expect(owners.map((r: any) => r.user_id)).toEqual([ME]);
    const afterInbox = (await computeInboxSessions({ db } as any, ME as any, { includeLiveness: false })).sessions.map((s: any) => s._id);
    expect(afterInbox).toContain("conversations_hand");
  });

  test("a structured option pick does not add the answerer as an owner", async () => {
    const db = world({
      session_decisions: [{
        _id: "session_decisions_2", conversation_id: "conversations_hand", session_id: "s1",
        user_id: OTHER, asked_user_ids: [ME], question: "Hold them?",
        options: [{ label: "Yes, hold them" }, { label: "Send now" }],
        blocking: true, status: "pending", created_at: NOW - MIN,
      }],
    });
    const row = await db.get("session_decisions_2");
    await settleClientResolution(
      { db } as any,
      row,
      { status: "answered", answer_index: 0 },
      ME as any,
      NOW,
    );
    const owners = (await db.query("session_owners").collect()).filter((r: any) => r.conversation_id === "conversations_hand");
    expect(owners).toEqual([]);
  });

  test("an own-words answer on a standing role seat or team session does not mutate its owners", async () => {
    const db = world({
      session_team_owners: [{ _id: "sto_1", conversation_id: "conversations_team", team_id: TEAM, added_by: OTHER, added_at: 1 }],
      session_decisions: [
        {
          _id: "session_decisions_ceo", conversation_id: "conversations_ceo", session_id: "s_ceo",
          user_id: ME, asked_user_ids: [ME], question: "Hold them?",
          options: [{ label: "Yes" }, { label: "No" }], blocking: true, status: "pending", created_at: NOW - MIN,
        },
        {
          _id: "session_decisions_team", conversation_id: "conversations_team", session_id: "s_team",
          user_id: OTHER, asked_user_ids: [ME], question: "Hold them?",
          options: [{ label: "Yes" }, { label: "No" }], blocking: true, status: "pending", created_at: NOW - MIN,
        },
      ],
    });
    await settleClientResolution({ db } as any, await db.get("session_decisions_ceo"), { status: "answered", answer_text: "Hold them" }, ME as any, NOW);
    await settleClientResolution({ db } as any, await db.get("session_decisions_team"), { status: "answered", answer_text: "Hold them" }, ME as any, NOW);
    expect(await db.query("session_owners").collect()).toEqual([]);
    expect((await db.query("session_team_owners").collect()).length).toBe(1);
  });

  const askedOfMe = {
    _id: "session_decisions_3", conversation_id: "conversations_hand", session_id: "s1",
    user_id: OTHER, asked_user_ids: [ME], question: "Hold them?",
    options: [{ label: "Yes" }, { label: "No" }], blocking: true, status: "pending", created_at: NOW - MIN,
  };

  test("a failed owner write fails the answer instead of passing in silence", async () => {
    const db = world({ session_decisions: [askedOfMe] });
    const faulty = { ...db, insert: async (table: string, doc: any) => { if (table === "session_owners") throw new Error("write failed"); return db.insert(table, doc); } };
    const row = await db.get("session_decisions_3");
    await expect(settleClientResolution({ db: faulty } as any, row, { status: "answered", answer_text: "Hold" }, ME as any, NOW)).rejects.toThrow("write failed");
  });

  test("an agent account's typed answer lands and adds no owner", async () => {
    const db = world({ session_decisions: [askedOfMe] });
    await db.patch(ME, { is_bot: true });
    await settleClientResolution({ db } as any, await db.get("session_decisions_3"), { status: "answered", answer_text: "Hold" }, ME as any, NOW);
    expect(await db.query("session_owners").collect()).toEqual([]);
    expect((await db.get("session_decisions_3")).resolved_by).toBe(ME);
  });
});
