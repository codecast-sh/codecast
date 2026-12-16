import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sendMessage } from "./chat";
import { addComment as addConversationComment } from "./comments";
import { webAddComment } from "./tasks";
import { markRead } from "./threads";
import { ALICE, BOB, CHANNEL, CONVERSATION, TASK, TEAM, as, call, context, inbox } from "./testThreads";

// Threads' "Show older unread" (listMine older_than): below the first
// answer's scan, it pages only unread threads, so read ones never take a
// page's place and an unread thread older than any number of read ones
// still comes back.

const realNow = Date.now;
let tick = 1_000_000;
beforeAll(() => { Date.now = () => ++tick; });
afterAll(() => { Date.now = realNow; });

describe("listMine older_than", () => {
  test("pages only unread threads below the boundary", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    // Oldest: an unread comment thread.
    await call(addConversationComment, bob, { conversation_id: CONVERSATION, content: "still waiting" });
    // Newer: a task thread and a chat thread, both read.
    await call(webAddComment, bob, { short_id: "ct-1", text: "task" });
    const root = await call(sendMessage, ctx, { channel_id: CHANNEL, content: "root" });
    await call(sendMessage, bob, { channel_id: CHANNEL, content: "reply", thread_root_id: root.message_id });
    await call(markRead, ctx, { kind: "task", root_key: String(TASK) });
    await call(markRead, ctx, { kind: "chat", root_key: String(root.message_id) });

    const plain = await inbox(ctx, { team_id: TEAM });
    expect(plain.entries.map((e: any) => e.kind)).toEqual(["chat", "task", "comment"]);
    const newest = plain.entries[0].last_activity_at;

    // Below the newest thread: the read task thread is skipped, the old
    // unread comment comes back, and no older_unread rides a later page.
    const older = await inbox(ctx, { team_id: TEAM, limit: 1, older_than: newest });
    expect(older.entries.map((e: any) => e.kind)).toEqual(["comment"]);
    expect(older.entries[0].unread).toBe(1);
    expect(older.older_unread).toBeUndefined();
    // Below the comment itself: nothing older.
    const none = await inbox(ctx, { team_id: TEAM, older_than: older.entries[0].last_activity_at });
    expect(none.entries).toEqual([]);
    expect(none.has_more).toBe(false);
  });
});
