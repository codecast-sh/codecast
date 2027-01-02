import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { hashToken } from "@platform/auth/convex";
import { api } from "./_generated/api";
import schema from "./schema";
import { streamMessageRows } from "./lib/conversationRead";

// streamMessageRows scans messages.by_conversation_timestamp and resumes on a
// (timestamp, _creationTime) cursor. A row synced late (inserted after rows
// with a later timestamp) is read in its transcript place, and a cursor from
// an older release, which carries only a _creationTime, still resumes.

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./conversations.ts": () => import("./conversations"),
};
const token = "s".repeat(64);

/** A conversation whose rows are inserted in this order, each with its timestamp. */
async function seed(timestamps: number[]) {
  const t = convexTest(schema, modules);
  const { conv, ids } = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Reader" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(token), name: "cli", created_at: Date.now(), last_used_at: Date.now() } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: user, agent_type: "claude_code", status: "active", started_at: 1, updated_at: 1, message_count: timestamps.length, is_private: true, session_id: "s1",
    } as any);
    const ids = [];
    for (const [i, timestamp] of timestamps.entries()) {
      ids.push(await ctx.db.insert("messages", { conversation_id: conv, role: "user", content: `row ${i}`, timestamp } as any));
    }
    return { conv, ids };
  });
  return { t, conv, ids };
}

async function exportAll(t: any, conv: string, limit: number, cursor?: string) {
  const pages: string[][] = [];
  const cursors: any[] = [];
  for (let n = 0; n < 50; n++) {
    const page = await t.query(api.conversations.exportConversationMessagesPage, { api_token: token, conversation_id: conv, limit, ...(cursor ? { cursor } : {}) });
    expect(page.error).toBeUndefined();
    pages.push(page.messages.map((m: any) => m.content));
    if (page.done) break;
    cursor = page.next_cursor;
    cursors.push(JSON.parse(cursor!));
  }
  return { rows: pages.flat(), pages, cursors };
}

describe("streamMessageRows resumes in timestamp order", () => {
  test("a late-synced row is read in its transcript place, once, across pages", async () => {
    // Inserted 0..5; row 3 arrived late with an early timestamp.
    const { t, conv } = await seed([1000, 2000, 3000, 1500, 4000, 5000]);
    for (const limit of [1, 2, 4]) {
      const { rows } = await exportAll(t, String(conv), limit);
      expect(rows).toEqual(["row 0", "row 3", "row 1", "row 2", "row 4", "row 5"]);
    }
  });

  test("new cursors carry the timestamp, the creation time and the skip count", async () => {
    const { t, conv } = await seed([1000, 2000, 3000]);
    const { cursors } = await exportAll(t, String(conv), 1);
    expect(cursors[0]).toMatchObject({ timestamp: 1000, skip: 1 });
    expect(typeof cursors[0].creation_time).toBe("number");
  });

  test("rows sharing one timestamp are neither repeated nor skipped at a page edge", async () => {
    const { t, conv } = await seed([1000, 1000, 1000, 1000, 1000, 2000, 1000]);
    for (const limit of [1, 2, 3]) {
      const { rows } = await exportAll(t, String(conv), limit);
      expect(rows).toEqual(["row 0", "row 1", "row 2", "row 3", "row 4", "row 6", "row 5"]);
    }
  });

  test("newest first resumes the same way", async () => {
    const { t, conv } = await seed([1000, 2000, 3000, 1500, 4000, 1500]);
    const seen: string[] = [];
    let after: any;
    for (let n = 0; n < 20; n++) {
      after = await t.run((ctx: any) => streamMessageRows(ctx, conv, after, "desc", (m) => { seen.push(m.content); return true; }));
      if (!after) break;
    }
    expect(seen).toEqual(["row 4", "row 2", "row 1", "row 5", "row 3", "row 0"]);
  });
});

describe("a cursor from an older release (creation time and skip only)", () => {
  test("resumes after the row it names", async () => {
    const { t, conv, ids } = await seed([1000, 2000, 3000, 4000]);
    const named = await t.run(async (ctx: any) => (await ctx.db.get(ids[1]))._creationTime);
    const { rows } = await exportAll(t, String(conv), 10, JSON.stringify({ creation_time: named, skip: 1 }));
    expect(rows).toEqual(["row 2", "row 3"]);
  });

  test("resumes after the named row's place in timestamp order when the two orders differ", async () => {
    // The old scan read rows 0 and 1 in creation order. Row 2 sorts before row
    // 1 by timestamp, so it is not re-read; rows after row 1 by timestamp are.
    const { t, conv, ids } = await seed([1000, 3000, 2000, 4000]);
    const named = await t.run(async (ctx: any) => (await ctx.db.get(ids[1]))._creationTime);
    const { rows } = await exportAll(t, String(conv), 10, JSON.stringify({ creation_time: named, skip: 1 }));
    expect(rows).toEqual(["row 3"]);
  });

  test("whose row was deleted resumes at a timestamp equal to its creation time", async () => {
    const { t, conv, ids } = await seed([1000, 2000, 3000]);
    const gone = await t.run(async (ctx: any) => {
      const row = await ctx.db.get(ids[1]);
      await ctx.db.delete(ids[1]);
      return row._creationTime;
    });
    // The fixture's timestamps sit far below any creation time, so every
    // remaining row sorts before the cursor and the read ends.
    const { rows } = await exportAll(t, String(conv), 10, JSON.stringify({ creation_time: gone, skip: 1 }));
    expect(rows).toEqual([]);
  });

  test("a malformed cursor is refused", async () => {
    const { t, conv } = await seed([1000]);
    for (const cursor of ["not json", JSON.stringify({ skip: 1 }), JSON.stringify({ timestamp: "x", creation_time: 1, skip: 0 })]) {
      const page = await t.query(api.conversations.exportConversationMessagesPage, { api_token: token, conversation_id: String(conv), cursor });
      expect(page.error).toBe("Invalid cursor");
    }
  });
});
