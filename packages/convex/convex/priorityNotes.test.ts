// Notes to a priority's session (lib/priorityNotes.ts): owned by the
// priority's owner, their source line stamped by the server, listed oldest
// first after a time.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { insertPriorityNote, listPriorityNotes } from "./lib/priorityNotes";

const NOW = Date.now();

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const ada = await ctx.db.insert("users", { name: "Ada" });
    const bea = await ctx.db.insert("users", { name: "Bea" });
    const p = await ctx.db.insert("priorities", {
      user_id: ada, workspace: `user:${ada}`, short_id: "pri-1", title: "Ship it", summary: "", status: "active",
      first_seen_at: NOW, last_active_at: NOW, written_at: NOW, created_at: NOW, updated_at: NOW,
    });
    const conv = await ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: "s-1", short_id: "jx7note", title: "Work",
      started_at: NOW, updated_at: NOW, message_count: 3, status: "active",
    });
    const send = async (user_id: any, text: string, timestamp: number, extra: Record<string, unknown> = {}) => {
      const message_id = await ctx.db.insert("messages", { conversation_id: conv, role: "user", content: text, timestamp });
      await ctx.db.insert("user_sends", { user_id, conversation_id: conv, message_id, timestamp, words: 1, text, clipped: false, ...extra });
    };
    await send(ada, "older line", NOW - 3000);
    await send(ada, "ship the beta by friday", NOW - 2000);
    await send(bea, "a collaborator's line", NOW - 1000);
    // An option the owner clicked on a decision card is not a line they typed.
    await send(ada, "Option B", NOW - 500, { decision: { question: "Which?", picked: true } });
    return { ada, p, conv };
  });
  return { t, ...ids };
}

describe("priority notes", () => {
  test("a session note is the owner's, stamped with that session's latest line from the owner", async () => {
    const { t, ada, p, conv } = await world();
    const notes = await t.run(async (ctx: any) => {
      await insertPriorityNote(ctx, { priority_id: p, text: "he said done means beta out", wake: true, source: { kind: "session", conversation_id: conv }, now: NOW });
      return listPriorityNotes(ctx, p);
    });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ owner: ada, wake: true, source_kind: "session", source_conversation_id: conv, source_line: "ship the beta by friday" });
  });

  test("a listener note carries its call line, a settle note none; a list after a time is oldest first", async () => {
    const { t, p } = await world();
    const notes = await t.run(async (ctx: any) => {
      await insertPriorityNote(ctx, { priority_id: p, text: "first", wake: false, source: { kind: "settle" }, now: NOW - 10 });
      await insertPriorityNote(ctx, { priority_id: p, text: "second", wake: false, source: { kind: "listener", call_line: "cl-280:14" }, now: NOW });
      await insertPriorityNote(ctx, { priority_id: p, text: "third", wake: true, source: { kind: "settle" }, now: NOW + 10 });
      return { all: await listPriorityNotes(ctx, p), since: await listPriorityNotes(ctx, p, { since: NOW - 10 }) };
    });
    expect(notes.all.map((n: any) => n.text)).toEqual(["first", "second", "third"]);
    expect(notes.all[0].source_line).toBeUndefined();
    expect(notes.all[1]).toMatchObject({ source_kind: "listener", source_line: "cl-280:14" });
    expect(notes.since.map((n: any) => n.text)).toEqual(["second", "third"]);
  });

  test("past the limit, the oldest unread come first, so marking what was shown read never skips one", async () => {
    const { t, p } = await world();
    const shown = await t.run(async (ctx: any) => {
      for (let i = 0; i < 5; i++) await insertPriorityNote(ctx, { priority_id: p, text: `note ${i}`, wake: false, source: { kind: "settle" }, now: NOW + i });
      return listPriorityNotes(ctx, p, { since: NOW - 1, limit: 3 });
    });
    expect(shown.map((n: any) => n.text)).toEqual(["note 0", "note 1", "note 2"]);
  });
});
