import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { READ_STEP_BYTES } from "./lib/conversationRead";

// Agents cite a message as `jx72x09:3091`, the line `cast read` prints. The
// web resolves that line to the message through messageLines.resolve, which
// must number lines exactly as `cast read` does (non-empty messages from 1)
// and keep counting across scan steps.

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./conversations.ts": () => import("./conversations"),
  "./messageLines.ts": () => import("./messageLines"),
};

async function seed(rows: Array<{ content: string; image?: number }>, owner = true) {
  const t = convexTest(schema, modules);
  const out = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Reader" } as any);
    const stranger = await ctx.db.insert("users", { name: "Stranger" } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: user, agent_type: "claude_code", status: "active", started_at: 1, updated_at: 1, message_count: rows.length, is_private: true, session_id: "s1",
    } as any);
    const ids: string[] = [];
    for (const [i, row] of rows.entries()) {
      ids.push(await ctx.db.insert("messages", {
        conversation_id: conv,
        role: i % 2 ? "assistant" : "user",
        content: row.content,
        timestamp: 1000 + i,
        ...(row.image ? { images: [{ media_type: "image/png", data: "x".repeat(row.image) }] } : {}),
      } as any));
    }
    return { user, stranger, conv: String(conv), ids };
  });
  const viewer = t.withIdentity({ subject: `${owner ? out.user : out.stranger}|session` });
  return { t, viewer, ...out };
}

describe("messageLines.resolve", () => {
  test("lines skip empty rows, as cast read numbers them", async () => {
    const { viewer, conv, ids } = await seed([{ content: "one" }, { content: "" }, { content: "two" }, { content: "three" }]);
    const res = await viewer.action(api.messageLines.resolve, { session: conv, lines: [1, 2, 3, 9] });
    expect(res.conversation_id).toBe(conv);
    expect(res.ids).toEqual({ "1": ids[0], "2": ids[2], "3": ids[3] });
  });

  test("the count carries across scan steps", async () => {
    // Each row holds half the step budget, so every step reads two rows.
    const rows = Array.from({ length: 9 }, (_, i) => ({ content: `line ${i + 1}`, image: Math.ceil(READ_STEP_BYTES / 2) }));
    const { viewer, conv, ids } = await seed(rows);
    const res = await viewer.action(api.messageLines.resolve, { session: conv, lines: [8, 2, 5] });
    expect(res.ids).toEqual({ "2": ids[1], "5": ids[4], "8": ids[7] });
  });

  test("a viewer who cannot read the session learns nothing", async () => {
    const { viewer, conv } = await seed([{ content: "private" }], false);
    expect(await viewer.action(api.messageLines.resolve, { session: conv, lines: [1] })).toEqual({ conversation_id: null, ids: {} });
  });
});
