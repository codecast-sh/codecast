import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { computeSessionsLiveness, INBOX_LIVENESS_FIELDS } from "./conversations";
import { collectOpenSession } from "./sessionLiveness";
import { EPOCH, H, ME, MIN, NOW, conv, countingCtx, db } from "./conversations.projection.testkit";

// The open conversation's own liveness: what its page reads when the inbox
// overlay does not cover it.

let nowSpy: ReturnType<typeof spyOn>;
beforeEach(() => { nowSpy = spyOn(Date, "now").mockReturnValue(NOW); });
afterEach(() => { nowSpy.mockRestore(); });

const managed = (name: string, extra: Record<string, unknown> = {}) => ({
  _id: `managed_sessions_${name}`, user_id: ME, conversation_id: `conversations_${name}`, last_heartbeat: EPOCH - 5_000,
  agent_status: "permission_blocked", agent_status_updated_at: EPOCH - MIN, backend: "sdk", ...extra,
});

test("a worker whose lead is outside the inbox window says its status and where it runs", async () => {
  const tables = {
    conversations: [
      conv("lead", { inbox_killed_at: EPOCH - H, updated_at: EPOCH - H }),
      conv("worker", { is_subagent: true, parent_conversation_id: "conversations_lead", updated_at: EPOCH - MIN }),
    ],
    managed_sessions: [managed("worker")],
  };
  // The gap this closes: the overlay has nothing for it.
  const { liveness } = await computeSessionsLiveness({ db: db(tables) }, ME as any);
  expect(liveness.conversations_worker).toBeUndefined();

  const { liveness: own } = await collectOpenSession({ db: db(tables) }, ME as any, "conversations_worker");
  expect(own.conversations_worker).toMatchObject({ agent_status: "permission_blocked", claude_backend: "sdk", is_connected: true, last_heartbeat: EPOCH - 5_000 });
});

test("for a session the overlay covers, both say the same and neither read carries a placement", async () => {
  const tables = { conversations: [conv("a", { updated_at: EPOCH - MIN })], managed_sessions: [managed("a")] };
  const { liveness } = await computeSessionsLiveness({ db: db(tables) }, ME as any);
  const own = (await collectOpenSession({ db: db(tables) }, ME as any, "conversations_a")).liveness.conversations_a as Record<string, unknown>;
  // What the children decide is the overlay's own to say, so this read leaves it out.
  expect("producing_until" in own).toBe(false);
  for (const field of INBOX_LIVENESS_FIELDS.filter((f) => !f.startsWith("child_") && f !== "producing_until")) expect([field, own[field]]).toEqual([field, (liveness.conversations_a as Record<string, unknown>)[field]]);
  expect("bucket" in own).toBe(false);
});

test("someone else's private session answers nothing, unless the caller owns it", async () => {
  const conversations = [conv("theirs", { user_id: "users_other", updated_at: EPOCH - MIN })];
  const managed_sessions = [managed("theirs", { user_id: "users_other" })];
  expect(await collectOpenSession({ db: db({ conversations, managed_sessions }) }, ME as any, "conversations_theirs")).toEqual({ liveness: {} });
  const session_owners = [{ _id: "session_owners_1", conversation_id: "conversations_theirs", user_id: ME }];
  const { liveness: owned, row } = await collectOpenSession({ db: db({ conversations, managed_sessions, session_owners }) }, ME as any, "conversations_theirs");
  expect(owned.conversations_theirs).toMatchObject({ agent_status: "permission_blocked", claude_backend: "sdk" });
  // The sync log keeps an owner's row; this read carries only the facts.
  expect(row).toBeUndefined();
  expect(await collectOpenSession({ db: db({ conversations }) }, ME as any, "conversations_gone")).toEqual({ liveness: {} });
});

// A teammate's session said "Sleeping, nothing scheduled" long after its agent
// had asked for its person: nothing refreshed the row a search had opened.
const teammates = (extra: Record<string, unknown> = {}) => ({
  users: [{ _id: ME, name: "Me" }, { _id: "users_other", name: "Other" }],
  teams: [{ _id: "teams_1", name: "T" }],
  team_memberships: [{ _id: "tm_1", team_id: "teams_1", user_id: ME }, { _id: "tm_2", team_id: "teams_1", user_id: "users_other" }],
  conversations: [conv("theirs", { user_id: "users_other", team_id: "teams_1", is_private: false, team_visibility: "full", updated_at: EPOCH - MIN, inbox_pinned_at: 5, thread_state: "Which one?", thread_state_status: "blocked", thread_state_at: EPOCH - MIN, ...extra })],
  managed_sessions: [managed("theirs", { user_id: "users_other" })],
});

test("a teammate's shared session comes with its row as it stands, the owner's pin left out", async () => {
  const read = await collectOpenSession({ db: db(teammates()) }, ME as any, "conversations_theirs");
  expect(read.liveness.conversations_theirs).toMatchObject({ agent_status: "permission_blocked" });
  expect(read.row).toMatchObject({ _id: "conversations_theirs", thread_state: "Which one?", thread_state_status: "blocked", is_pinned: false, inbox_pinned_at: null });
});

test("one shared as a summary, or no longer shared, answers nothing", async () => {
  for (const extra of [{ team_visibility: "summary" }, { is_private: true, team_visibility: "private" }]) {
    expect(await collectOpenSession({ db: db(teammates(extra)) }, ME as any, "conversations_theirs")).toEqual({ liveness: {} });
  }
});

test("a teammate's lead costs the same reads however many workers it has", async () => {
  const cost = async (n: number) => {
    const tables = teammates({ message_count: 3 });
    tables.conversations.push(...Array.from({ length: n }, (_, i) => conv(`kid${i}`, { user_id: "users_other", is_subagent: true, parent_conversation_id: "conversations_theirs", updated_at: EPOCH - MIN })));
    const { ctx, ops } = countingCtx(db(tables));
    await collectOpenSession(ctx, ME as any, "conversations_theirs");
    return ops;
  };
  expect(await cost(40)).toEqual(await cost(0));
});

test("a lead with many workers costs the same handful of reads, none of them its workers'", async () => {
  const names = Array.from({ length: 40 }, (_, i) => `kid${i}`);
  const cost = async (kids: string[]) => {
    const { ctx, ops } = countingCtx(db({
      conversations: [conv("lead", { updated_at: EPOCH - MIN }), ...kids.map((k) => conv(k, { is_subagent: true, parent_conversation_id: "conversations_lead", updated_at: EPOCH - MIN }))],
      managed_sessions: [managed("lead"), ...kids.map((k) => managed(k))],
    }));
    await collectOpenSession(ctx, ME as any, "conversations_lead");
    return ops;
  };
  const alone = await cost([]);
  expect(await cost(names)).toEqual(alone);
  expect(alone.filter((op) => op.startsWith("conversations."))).toEqual([]);
  expect(alone.length).toBeLessThanOrEqual(5);
});
