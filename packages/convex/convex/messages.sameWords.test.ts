import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";

const AT = 1_754_000_000_000;
const WORDS = "status?";
const IMAGE = [{ media_type: "image/png", data: "aGk=" }];

async function setup() {
  const t = convexTest(schema, allModules);
  const { owner, conv } = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Owner" } as any);
    const conv = await ctx.db.insert("conversations", { user_id: owner, title: "qa", status: "active", agent_type: "claude_code", message_count: 0, started_at: AT, updated_at: AT, skip_title_generation: true } as any);
    return { owner, conv };
  });
  const as = t.withIdentity({ subject: `${owner}|s` });
  let sends = 0;
  return {
    send: (extra: Record<string, unknown> = {}) => t.run((ctx) => ctx.db.insert("pending_messages", {
      conversation_id: conv, from_user_id: owner, owner_user_id: owner, content: WORDS, status: "injected", created_at: AT + sends++, retry_count: 0, ...extra,
    } as any)),
    // The three ways a turn is written: stamped with its deliveries, by a daemon from before delivery ids, and one message at a time.
    stamped: (uuid: string, after: number, ids: string[] = [], extra: Record<string, unknown> = {}) => as.mutation(api.messages.addMessages, {
      conversation_id: conv, echo_ids: true, messages: [{ role: "user", message_uuid: uuid, content: WORDS, timestamp: AT + after, ...(ids.length ? { delivery_ids: ids } : {}), ...extra }],
    } as any),
    older: (uuid: string, after: number, extra: Record<string, unknown> = {}) => as.mutation(api.messages.addMessages, {
      conversation_id: conv, messages: [{ role: "user", message_uuid: uuid, content: WORDS, timestamp: AT + after, ...extra }],
    } as any),
    single: (uuid: string, after: number, extra: Record<string, unknown> = {}) => as.mutation(api.messages.addMessage, {
      conversation_id: conv, role: "user", message_uuid: uuid, content: WORDS, timestamp: AT + after, ...extra,
    } as any),
    batch: (turns: Record<string, unknown>[], echo_ids?: true) => as.mutation(api.messages.addMessages, {
      conversation_id: conv, ...(echo_ids ? { echo_ids } : {}), messages: turns.map((turn) => ({ role: "user", content: WORDS, ...turn })),
    } as any),
    rows: () => t.run(async (ctx) => (await ctx.db.query("messages").collect()).sort((a, b) => a.timestamp - b.timestamp)),
    uuids: () => t.run(async (ctx) => (await ctx.db.query("messages").collect()).sort((a, b) => a.timestamp - b.timestamp).map((m) => m.message_uuid)),
    delivery: (id: any) => t.run((ctx) => ctx.db.get(id)) as Promise<any>,
  };
}

describe("the same words sent again within five minutes", () => {
  test("three sends without a client id are three rows, each settled on its own", async () => {
    const t = await setup();
    const ids = [await t.send(), await t.send(), await t.send()];
    for (const [i, id] of ids.entries()) await t.stamped(`u${i}`, i * 30_000, [id]);
    const rows = await t.rows();
    expect(rows.map((m) => m.message_uuid)).toEqual(["u0", "u1", "u2"]);
    for (const [i, id] of ids.entries()) expect(await t.delivery(id)).toMatchObject({ status: "delivered", echo_message_id: rows[i]!._id });
  });

  test("three sends are three rows on the older and the single-message path too", async () => {
    for (const path of ["older", "single"] as const) {
      const t = await setup();
      for (let i = 0; i < 3; i++) await t.send();
      for (let i = 0; i < 3; i++) await t[path](`u${i}`, i * 30_000);
      expect([path, await t.uuids()]).toEqual([path, ["u0", "u1", "u2"]]);
    }
  });

  test("two sends in one batch are two rows, and a second record of the first folds", async () => {
    for (const named of [true, false]) {
      const t = await setup();
      const ids = [await t.send(), await t.send()];
      const by = (i: number) => (named ? { delivery_ids: [ids[i]!] } : {});
      await t.batch([
        { message_uuid: "u0", timestamp: AT, ...by(0) },
        { message_uuid: "u1", timestamp: AT + 60_000, ...by(1) },
        { message_uuid: "u0 again", timestamp: AT + 1_000 },
      ], named || undefined);
      expect([named, await t.uuids()]).toEqual([named, ["u0", "u1"]]);
    }
  });

  test("sends with client ids stay apart, on every path", async () => {
    for (const path of ["older", "single"] as const) {
      const t = await setup();
      await t.send({ client_id: "a" });
      await t.send({ client_id: "b" });
      await t[path]("u0", 0);
      await t[path]("u1", 30_000);
      expect([path, (await t.rows()).map((m) => m.client_id)]).toEqual([path, ["a", "b"]]);
    }
  });
});

describe("one message uploaded twice stays one row", () => {
  test("first without its image, then with it: the image lands on the stored row", async () => {
    for (const path of ["older", "single"] as const) {
      const t = await setup();
      await t.send();
      await t[path]("u0", 0);
      await t[path]("u1", 1_000, { images: IMAGE });
      const rows = await t.rows();
      expect([path, rows.map((m) => m.message_uuid)]).toEqual([path, ["u0"]]);
      expect(rows[0]!.images).toHaveLength(1);
    }
  });

  test("recorded under two uuids: with its delivery on both, on the first, or only on the second", async () => {
    for (const [first, second] of [[true, true], [true, false], [false, true]]) {
      const t = await setup();
      const id = await t.send();
      await t.stamped("u0", 0, first ? [id] : []);
      await t.stamped("u1", 1_000, second ? [id] : []);
      const rows = await t.rows();
      expect([first, second, rows.map((m) => m.message_uuid)]).toEqual([first, second, ["u0"]]);
      expect(await t.delivery(id)).toMatchObject({ status: "delivered", echo_message_id: rows[0]!._id });
      expect(rows[0]!.from_user_id).toBeDefined();
    }
  });

  test("a second upload folds into its own send's row, not into a neighbour with the same words", async () => {
    const t = await setup();
    const ids = [await t.send(), await t.send(), await t.send()];
    for (const [i, id] of ids.entries()) await t.stamped(`u${i}`, i * 30_000, [id]);
    // Named by its delivery, whatever its time says; unnamed, by the nearest time.
    await t.stamped("again", 59_000, [ids[1]!], { images: IMAGE });
    await t.stamped("first again", 1_000, [], { images: IMAGE });
    const rows = await t.rows();
    expect(rows.map((m) => [m.message_uuid, m.images?.length ?? 0])).toEqual([["u0", 1], ["u1", 1], ["u2", 0]]);
  });

  test("the same uuid again changes nothing", async () => {
    const t = await setup();
    const ids = [await t.send(), await t.send()];
    for (let round = 0; round < 2; round++) for (const [i, id] of ids.entries()) await t.stamped(`u${i}`, i * 30_000, [id]);
    expect(await t.uuids()).toEqual(["u0", "u1"]);
  });
});

test("a line typed at the terminal and the same words sent within five minutes still show once", async () => {
  const t = await setup();
  await t.stamped("typed", 0);
  const id = await t.send();
  await t.stamped("sent", 60_000, [id]);
  const rows = await t.rows();
  expect(rows.map((m) => m.message_uuid)).toEqual(["typed"]);
  expect(await t.delivery(id)).toMatchObject({ status: "delivered", echo_message_id: rows[0]!._id });
});
