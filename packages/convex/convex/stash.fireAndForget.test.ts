import { describe, expect, test } from "bun:test";
import { isDimmed, ranSinceStashWords } from "@codecast/shared/contracts";
import { makeFakeDb } from "./testDb";
import { createSessionFromCli } from "./spawn";
import { cliSetSessionVisibility } from "./conversations";
import { enqueuePendingMessage } from "./pendingMessages";

// Stash means "keep working out of my sight": every stash, from any door,
// survives trigger wakes and session messages, and only an ask or a person's
// own send brings it back. `cast spawn --stash` launches a session already
// stashed (fire and forget). Dim is the lighter gesture: the row stays where
// it is, quieted until its next turn opens or its agent pins.

const OWNER = "users_owner";
const auth = { getUserIdentity: async () => ({ subject: `${OWNER}|session` }) };

function world() {
  const db = makeFakeDb({
    users: [{ _id: OWNER }],
    conversations: [{ _id: "conversations_own", short_id: "jx7own1", user_id: OWNER, session_id: "own-uuid", status: "active", updated_at: 1, message_count: 4 }],
    managed_sessions: [],
    pending_messages: [],
    session_owners: [],
    session_team_owners: [],
    inbox_hides: [],
    messages: [],
  });
  return { db, ctx: { db, auth } };
}

describe("fire and forget: cast spawn --stash", () => {
  test("the session is born stashed and a trigger wake leaves it out of sight", async () => {
    const { db, ctx } = world();
    const result = await (createSessionFromCli as any)._handler(ctx, { agent_type: "codex", stashed: true, prompt: "run the nightly audit" });
    const row = await db.get(result.conversation_id);
    expect(row.inbox_stashed_at).toBeGreaterThan(0);
    expect(row.inbox_stash_hidden).toBe(true);
    await enqueuePendingMessage(ctx as any, row, OWNER as any, { content: "tick", origin: "scheduler" });
    expect((await db.get(result.conversation_id)).inbox_stashed_at).toBe(row.inbox_stashed_at);
  });

  test("a person's own send brings it back", async () => {
    const { db, ctx } = world();
    const result = await (createSessionFromCli as any)._handler(ctx, { agent_type: "codex", stashed: true, prompt: "go" });
    const row = await db.get(result.conversation_id);
    await enqueuePendingMessage(ctx as any, row, OWNER as any, { content: "how is it going?", human: true });
    expect((await db.get(result.conversation_id)).inbox_stashed_at).toBeUndefined();
  });

  test("a spawn without --stash lands in the inbox as before", async () => {
    const { db, ctx } = world();
    const result = await (createSessionFromCli as any)._handler(ctx, { agent_type: "codex", prompt: "go" });
    expect((await db.get(result.conversation_id)).inbox_stashed_at).toBeUndefined();
  });
});

describe("cast stash survives trigger wakes without --hide", () => {
  test("a plain cast stash writes the hidden flag, and a scheduler wake keeps it", async () => {
    const { db, ctx } = world();
    await (cliSetSessionVisibility as any)._handler(ctx, { session: "conversations_own", action: "dismiss" });
    const row = await db.get("conversations_own");
    expect(row.inbox_stash_hidden).toBe(true);
    const stamp = row.inbox_stashed_at;
    await enqueuePendingMessage(ctx as any, row, OWNER as any, { content: "tick", origin: "scheduler" });
    expect((await db.get("conversations_own")).inbox_stashed_at).toBe(stamp);
  });
});

describe("dim", () => {
  test("cast dim stamps the row and cast restore clears it", async () => {
    const { db, ctx } = world();
    await (cliSetSessionVisibility as any)._handler(ctx, { session: "conversations_own", action: "dim" });
    const row = await db.get("conversations_own");
    expect(row.inbox_dimmed_at).toBeGreaterThan(0);
    expect(row.inbox_stashed_at).toBeUndefined();
    expect(isDimmed(row)).toBe(true);
    await (cliSetSessionVisibility as any)._handler(ctx, { session: "conversations_own", action: "undismiss" });
    expect((await db.get("conversations_own")).inbox_dimmed_at).toBeUndefined();
  });

  test("a newer turn or a newer pin ends the dim; older activity does not", () => {
    expect(isDimmed({ inbox_dimmed_at: 100, last_turn_at: 90, thread_state_at: 80 })).toBe(true);
    expect(isDimmed({ inbox_dimmed_at: 100, last_turn_at: 120 })).toBe(false);
    expect(isDimmed({ inbox_dimmed_at: 100, thread_state_at: 130 })).toBe(false);
    expect(isDimmed({ inbox_dimmed_at: null, last_turn_at: 1 })).toBe(false);
  });
});

describe("ran since the stash", () => {
  const MIN = 60_000;
  test("names the last run after the stash, and nothing before it", () => {
    const now = 10_000 * MIN;
    expect(ranSinceStashWords({ inbox_stashed_at: now - 60 * MIN, last_turn_at: now - 5 * MIN }, now)).toBe("Ran 5m ago");
    expect(ranSinceStashWords({ inbox_stashed_at: now - 600 * MIN, last_turn_at: now - 180 * MIN }, now)).toBe("Ran 3h ago");
    expect(ranSinceStashWords({ inbox_stashed_at: now - 60 * MIN, last_turn_at: now - 90 * MIN }, now)).toBeNull();
    expect(ranSinceStashWords({ inbox_stashed_at: null, last_turn_at: now }, now)).toBeNull();
  });
});
