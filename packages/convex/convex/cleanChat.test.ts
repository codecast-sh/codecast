import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { enqueuePendingMessage } from "./pendingMessages";
import { computeOrgWhere } from "./orgWhere";

setDefaultTimeout(60_000);

// Clean chat on an ordinary session (lib/cleanChat): the switch changes the
// row at once, tells the agent with its next turn, and starts no turn itself.

async function world(over: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const { owner, other, id } = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { emailVerificationTime: 1, name: "Riley" } as any);
    const other = await ctx.db.insert("users", { emailVerificationTime: 1, name: "Sam" } as any);
    const now = Date.now();
    const id = await ctx.db.insert("conversations", { user_id: owner, agent_type: "claude_code", session_id: "a1b2c3d4-0000-0000-0000-000000000000", status: "active", started_at: now, updated_at: now, message_count: 4, title: "Fix the badge", ...over } as any);
    return { owner, other, id };
  });
  const set = (who: any, on: boolean) => t.withIdentity({ subject: `${who}|test` }).mutation(api.dispatch.dispatch, { action: "setSessionCleanChat", args: [id, on], patches: {} });
  const row = () => t.run(async (ctx) => (await ctx.db.get(id)) as any);
  const notes = () => t.run(async (ctx) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.client_id?.startsWith("clean-chat:")) as any[]);
  // The test runner hands undefined back as null.
  const talk = () => t.run(async (ctx) => (await computeOrgWhere(ctx as any, owner, undefined, await ctx.db.get(id) as any))?.talk_context ?? null);
  return { t, owner, other, id, set, row, notes, talk };
}

describe("setSessionCleanChat", () => {
  test("turning it on marks the session and holds one note that wakes nobody", async () => {
    const w = await world();
    expect(await w.talk()).toBeNull();
    await w.set(w.owner, true);
    const row = await w.row();
    expect(row.clean_chat).toBe(true);
    expect(row.has_pending_messages ?? false).toBe(false);
    const notes = await w.notes();
    expect(notes.map((n) => n.status)).toEqual(["held"]);
    expect(notes[0].content).toContain("cast say");
    expect(await w.talk()).toContain("<clean-chat>");
  });

  test("the person's next message takes the note with it", async () => {
    const w = await world();
    await w.set(w.owner, true);
    await w.t.run(async (ctx) => { await enqueuePendingMessage(ctx as any, await ctx.db.get(w.id) as any, w.owner, { content: "how is it going?", client_id: "m1", human: true } as any); });
    expect((await w.notes()).map((n) => n.status)).toEqual(["pending"]);
  });

  test("a note still unread gives way to the newest switch, for an agent may have learned the mode as it started or compacted", async () => {
    const w = await world();
    await w.set(w.owner, true);
    // The compaction reads the mode on its own, so the agent talks with cast say while the note is still held.
    expect(await w.talk()).toContain("cast say");
    await w.set(w.owner, false);
    expect((await w.row()).clean_chat).toBe(false);
    expect((await w.row()).has_pending_messages ?? false).toBe(false);
    expect(await w.talk()).toBeNull();
    expect((await w.notes()).map((n) => n.status)).toEqual(["cancelled", "held"]);

    await w.t.run(async (ctx) => { await enqueuePendingMessage(ctx as any, await ctx.db.get(w.id) as any, w.owner, { content: "how is it going?", client_id: "m1", human: true } as any); });
    const told = (await w.notes()).filter((n) => n.status === "pending");
    expect(told).toHaveLength(1);
    expect(told[0].content).toContain("whole transcript");
  });

  test("switching again after the note was read tells the agent again", async () => {
    const w = await world();
    await w.set(w.owner, true);
    await w.t.run(async (ctx) => { for (const m of await ctx.db.query("pending_messages").collect()) if (m.status === "held") await ctx.db.patch(m._id, { status: "delivered" }); });
    await w.set(w.owner, false);
    const held = (await w.notes()).filter((n) => n.status === "held");
    expect(held).toHaveLength(1);
    expect(held[0].content).toContain("whole transcript");
  });

  test("setting what is already set does nothing", async () => {
    const w = await world();
    await w.set(w.owner, false);
    expect(await w.notes()).toHaveLength(0);
  });

  test("only the owner may, and only where the agent can run cast say", async () => {
    const w = await world();
    await expect(w.set(w.other, true)).rejects.toThrow();
    expect((await w.row()).clean_chat).toBeUndefined();

    const hosted = await world({ agent_type: "codecast" });
    await expect(hosted.set(hosted.owner, true)).rejects.toThrow("cast say");
    expect(await hosted.notes()).toHaveLength(0);
  });
});
