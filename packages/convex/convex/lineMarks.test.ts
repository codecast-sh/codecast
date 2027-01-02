import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { hashToken } from "@platform/auth/convex";
import { internal } from "./_generated/api";
import { makeLineMarksDb, MARK_EVERY_ROWS, MARK_SETTLED_MS, markBefore } from "./lib/lineMarks";
import { READ_STEP_BYTES, readConversationRange } from "./lib/conversationRead";
import schema from "./schema";

// `cast read <id> 6800:6825` counted from the first message every time: 410
// such reads an hour took over half of the query's database time (ct-124010).
// A saved mark lets a read start near its lines. Every test here holds a read
// that starts at a mark to the answer of one that counts from the start.

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./conversations.ts": () => import("./conversations"),
  "./lineMarks.ts": () => import("./lineMarks"),
};
const NOW = 1_800_000_000_000;
const OLD = NOW - 24 * 60 * 60_000;
const ROWS = 2600;
const token = "line-marks-token";

beforeEach(() => setSystemTime(NOW));
afterEach(() => setSystemTime());

/** A day-old session of `rows` messages a second apart, every tenth one empty. */
async function seed(rows = ROWS, extra: (i: number) => object = () => ({})) {
  const t = convexTest(schema, modules);
  const conv = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Reader" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: NOW } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: user, agent_type: "claude_code", status: "active", started_at: 1, updated_at: 1, message_count: rows, is_private: true, session_id: "s1", title: "Long one",
    } as any);
    for (let i = 0; i < rows; i++) {
      await ctx.db.insert("messages", { conversation_id: conv, role: i % 2 ? "assistant" : "user", content: i % 10 === 9 ? "" : `row ${i}`, timestamp: OLD + i * 1000, ...extra(i) } as any);
    }
    return conv;
  });
  const passedOver: number[] = [];
  const asked: string[] = [];
  const read = (args: object, marked = true) => readConversationRange({
    scan: async (a: any) => {
      const r: any = await t.query(internal.conversations.scanConversationLines, marked ? a : { ...a, from_line: undefined });
      if (marked && a.after === undefined) passedOver.push(r.line_offset ?? 0);
      return r;
    },
    fetch: (a: any) => t.query(internal.conversations.readConversationLines, a),
    mark: async (id) => void asked.push(id),
  }, { api_token: token, conversation_id: String(conv), ...args });
  const marks = () => t.run(async (ctx) => (await ctx.db.query("line_marks").collect())[0]?.marks ?? []);
  const lay = async () => {
    for (let i = 0; i < 50; i++) if (!(await t.mutation(internal.lineMarks.extend, { conversation_id: conv })).more) return;
    throw new Error("the marks never caught up");
  };
  /** A write as a wrapped mutation makes it. */
  const write = (fn: (db: any) => Promise<unknown>) => t.run(async (ctx) => void (await fn(makeLineMarksDb(ctx.db, ctx.db))));
  const rowAt = async (db: any, i: number) => (await db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv).eq("timestamp", OLD + i * 1000)).first())!;
  const at = (i: number): Promise<any> => t.run((ctx) => rowAt(ctx.db, i));
  /** The same answer with and without marks, and how many lines the marked read passed over. */
  const same = async (args: object) => {
    const marked = await read(args);
    expect(marked.error).toBeUndefined();
    expect(marked).toEqual(await read(args, false));
    return { offset: passedOver.at(-1)!, result: marked };
  };
  return { t, conv, read, marks, lay, write, at, rowAt, same, asked };
}

describe("a read that starts at a saved mark", () => {
  test("gives every kind of read the answer a full count gives", async () => {
    const s = await seed();
    await s.lay();
    expect((await s.marks()).map((m) => m.line)).toEqual([450, 900, 1350, 1800, 2250]);

    const range = await s.same({ start_line: 2000, end_line: 2010 });
    expect(range.offset).toBe(1800);
    expect(range.result.messages.map((m: any) => m.line)).toEqual(Array.from({ length: 11 }, (_, i) => 2000 + i));
    expect((await s.same({ start_line: 451, end_line: 452 })).offset).toBe(450);
    expect((await s.same({ start_line: 450, end_line: 452 })).offset).toBe(0);
    expect((await s.same({ start_line: 2300 })).offset).toBe(2250);
    expect((await s.same({ start_line: 9000, end_line: 9010 })).offset).toBe(2250);
    expect((await s.same({})).offset).toBe(0);
    expect((await s.same({ end_line: 30 })).offset).toBe(0);

    const anchor = String((await s.at(2001))._id);
    const around = await s.same({ around_message_id: anchor, context: 5 });
    expect(around.offset).toBe(1350);
    expect(around.result.target_line).toBe(1802);
    expect((await s.same({ around_message_id: String((await s.at(2599))._id) })).offset).toBe(1800);
    // The anchor sits before the range, so the scan still has to meet it.
    expect((await s.same({ around_message_id: String((await s.at(600))._id), start_line: 2000, end_line: 2005 })).offset).toBe(450);

    const grep = await s.same({ grep: "row 21", start_line: 1900 });
    expect(grep.offset).toBe(1800);
    expect(grep.result.messages.length).toBeGreaterThan(0);
  }, 60_000);

  test("marks are laid once for a long read, over steps that end on bytes", async () => {
    const image = { images: [{ media_type: "image/png", data: "x".repeat(Math.ceil(READ_STEP_BYTES / 8)) }] };
    const s = await seed(60, () => image);
    await s.read({ start_line: 50, end_line: 51 });
    expect(s.asked).toEqual([String(s.conv)]);
    await s.lay();
    const marks = await s.marks();
    expect(marks.length).toBeGreaterThan(4);
    await s.same({ start_line: 50, end_line: 51 });
    expect(s.asked.length).toBe(2); // the full count of `same`, and not the marked read
    await s.lay();
    expect(await s.marks()).toEqual(marks);
  }, 60_000);

  test("messages of the last minutes are never marked", async () => {
    const s = await seed(1200, (i) => (i >= 700 ? { timestamp: NOW - MARK_SETTLED_MS + i } : {}));
    await s.lay();
    expect((await s.marks()).length).toBe(1);
  }, 60_000);
});

describe("a write before a mark", () => {
  test("drops the marks it reaches, and the reads stay right", async () => {
    const s = await seed();
    await s.lay();
    const lines = async () => (await s.marks()).map((m) => m.line);
    const check = () => s.same({ start_line: 2000, end_line: 2010 });

    // Arrives late, between the third and the fourth mark.
    await s.write((db) => db.insert("messages", { conversation_id: s.conv, role: "user", content: "late", timestamp: OLD + 1_700_500 }));
    expect(await lines()).toEqual([450, 900, 1350]);
    await check();
    await s.lay();
    expect((await lines()).length).toBe(5);

    await s.write(async (db) => db.delete((await s.rowAt(db, 1200))._id));
    expect(await lines()).toEqual([450, 900]);
    await check();

    await s.write(async (db) => db.patch((await s.rowAt(db, 700))._id, { content: "  " }));
    expect(await lines()).toEqual([450]);
    await check();
    await s.lay();

    // An empty row that gains words takes a line.
    await s.write(async (db) => db.patch((await s.rowAt(db, 1009))._id, { content: "filled" }));
    expect(await lines()).toEqual([450, 899]);
    await check();

    await s.write(async (db) => db.patch((await s.rowAt(db, 10))._id, { timestamp: OLD + 2_000_500 }));
    expect(await s.t.run((ctx) => ctx.db.query("line_marks").collect())).toEqual([]);
    await check();
  }, 60_000);

  test("one that leaves every line where it was keeps them", async () => {
    const s = await seed();
    await s.lay();
    const before = await s.marks();
    await s.write(async (db) => {
      await db.patch((await s.rowAt(db, 20))._id, { content: "reworded" });
      await db.patch((await s.rowAt(db, 20))._id, { model: "m" });
      await db.insert("messages", { conversation_id: s.conv, role: "assistant", content: "", timestamp: OLD + 500 });
      await db.insert("messages", { conversation_id: s.conv, role: "assistant", content: "new", timestamp: NOW });
      await db.delete((await s.rowAt(db, 29))._id);
    });
    expect(await s.marks()).toEqual(before);
    await s.same({ start_line: 2000, end_line: 2010 });
  }, 60_000);

  test("every wrapped mutation passes its writes through the layer", async () => {
    const s = await seed(1100);
    await s.lay();
    const { internalMutation } = await import("./functions");
    const probe: any = internalMutation({ args: {}, handler: async (ctx) => void (await ctx.db.delete((await s.rowAt(ctx.db, 5))._id)) });
    await s.t.run((ctx) => probe._handler(ctx, {}));
    expect(await s.marks()).toEqual([]);
  }, 60_000);
});

test("markBefore takes the newest mark that leaves the line ahead", () => {
  const marks = [1, 2, 3].map((n) => ({ timestamp: n * 10, creation_time: n, line: n * MARK_EVERY_ROWS }));
  expect(markBefore(marks, 1499)).toEqual(marks[1]);
  expect(markBefore(marks, 1500)).toEqual(marks[2]);
  expect(markBefore(marks, 1500, 30)).toEqual(marks[1]);
  expect(markBefore(marks, 499)).toBeUndefined();
});
