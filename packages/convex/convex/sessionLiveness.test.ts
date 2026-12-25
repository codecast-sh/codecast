import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { computeSessionsLiveness, INBOX_LIVENESS_FIELDS } from "./conversations";
import { collectSessionLiveness } from "./sessionLiveness";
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

  const own = await collectSessionLiveness({ db: db(tables) }, ME as any, "conversations_worker");
  expect(own.conversations_worker).toMatchObject({ agent_status: "permission_blocked", claude_backend: "sdk", is_connected: true, last_heartbeat: EPOCH - 5_000 });
});

test("for a session the overlay covers, both say the same and neither read carries a placement", async () => {
  const tables = { conversations: [conv("a", { updated_at: EPOCH - MIN })], managed_sessions: [managed("a")] };
  const { liveness } = await computeSessionsLiveness({ db: db(tables) }, ME as any);
  const own = (await collectSessionLiveness({ db: db(tables) }, ME as any, "conversations_a")).conversations_a as Record<string, unknown>;
  // What the children decide is the overlay's own to say, so this read leaves it out.
  expect("producing_until" in own).toBe(false);
  for (const field of INBOX_LIVENESS_FIELDS.filter((f) => !f.startsWith("child_") && f !== "producing_until")) expect([field, own[field]]).toEqual([field, (liveness.conversations_a as Record<string, unknown>)[field]]);
  expect("bucket" in own).toBe(false);
});

test("someone else's session answers nothing, unless the caller owns it", async () => {
  const conversations = [conv("theirs", { user_id: "users_other", updated_at: EPOCH - MIN })];
  const managed_sessions = [managed("theirs", { user_id: "users_other" })];
  expect(await collectSessionLiveness({ db: db({ conversations, managed_sessions }) }, ME as any, "conversations_theirs")).toEqual({});
  const session_owners = [{ _id: "session_owners_1", conversation_id: "conversations_theirs", user_id: ME }];
  const owned = await collectSessionLiveness({ db: db({ conversations, managed_sessions, session_owners }) }, ME as any, "conversations_theirs");
  expect(owned.conversations_theirs).toMatchObject({ agent_status: "permission_blocked", claude_backend: "sdk" });
  expect(await collectSessionLiveness({ db: db({ conversations }) }, ME as any, "conversations_gone")).toEqual({});
});

test("a lead with many workers costs the same handful of reads, none of them its workers'", async () => {
  const names = Array.from({ length: 40 }, (_, i) => `kid${i}`);
  const cost = async (kids: string[]) => {
    const { ctx, ops } = countingCtx(db({
      conversations: [conv("lead", { updated_at: EPOCH - MIN }), ...kids.map((k) => conv(k, { is_subagent: true, parent_conversation_id: "conversations_lead", updated_at: EPOCH - MIN }))],
      managed_sessions: [managed("lead"), ...kids.map((k) => managed(k))],
    }));
    await collectSessionLiveness(ctx, ME as any, "conversations_lead");
    return ops;
  };
  const alone = await cost([]);
  expect(await cost(names)).toEqual(alone);
  expect(alone.filter((op) => op.startsWith("conversations."))).toEqual([]);
  expect(alone.length).toBeLessThanOrEqual(5);
});
