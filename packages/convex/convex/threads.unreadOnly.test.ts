import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sendMessage } from "./chat";
import { addComment as addConversationComment } from "./comments";
import { webAddComment } from "./tasks";
import { markRead } from "./threads";
import { ALICE, BOB, CHANNEL, CONVERSATION, TASK, TEAM, as, call, context, inbox } from "./testThreads";

// The Threads page lists only what is unread, at any age (listMine
// unread_only): read threads never take a page's place, so an unread thread
// older than any number of read ones still comes back.

const realNow = Date.now;
let tick = 1_000_000;
beforeAll(() => { Date.now = () => ++tick; });
afterAll(() => { Date.now = realNow; });

describe("listMine unread_only", () => {
  test("pages only unread threads: an old unread one behind newer read ones still comes back", async () => {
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

    // The plain feed's first page of two is read threads only.
    const plain = await inbox(ctx, { team_id: TEAM, limit: 2 });
    expect(plain.entries.map((e: any) => e.kind)).toEqual(["chat", "task"]);
    expect(plain.entries.every((e: any) => e.unread === 0)).toBe(true);

    const unread = await inbox(ctx, { team_id: TEAM, limit: 2, unread_only: true });
    expect(unread.entries.map((e: any) => e.kind)).toEqual(["comment"]);
    expect(unread.entries[0].unread).toBe(1);
    expect(unread.has_more).toBe(false);
    // The floor is the oldest row the page read: an older page starts below it.
    expect(unread.floor).toBe(unread.entries[0].last_activity_at);
    expect(plain.floor).toBe(plain.entries[1].last_activity_at);
  });
});
