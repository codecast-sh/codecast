import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { makeQueueWaitDb } from "./lib/queueWait";

setDefaultTimeout(30_000);

// conversations.pending_since and person_waiting_since follow the queue across
// the writes that move it (lib/queueWait.ts). Writes go through the wrapper the
// way every wrapped mutation's do (functions.ts).

const NOW = 1_800_000_000_000;
const MIN = 60_000;

async function setup(conv: Record<string, any> = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const user = await ctx.db.insert("users", { name: "Me" } as any);
    const id = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0, ...conv } as any);
    return { user, conv: id };
  });
  const write = <T,>(fn: (db: any) => Promise<T>): Promise<T> => t.run(async (ctx: any) => fn(makeQueueWaitDb(ctx.db, ctx.db)));
  const row = (at: number, human: boolean, status = "pending") => ({ conversation_id: ids.conv, from_user_id: ids.user, content: "go", status, created_at: at, retry_count: 0, ...(human ? { human: true } : {}) });
  /** A send as the enqueue path writes it: the message, then the flag. */
  const send = (at: number, human = false) => write(async (db) => {
    const id = await db.insert("pending_messages", row(at, human));
    await db.patch(ids.conv, { has_pending_messages: true });
    return id;
  });
  const settle = (id: any, status = "delivered") => write((db) => db.patch(id, { status }));
  const flag = (up: boolean) => write((db) => db.patch(ids.conv, { has_pending_messages: up }));
  const waits = () => t.run(async (ctx: any) => {
    const c = await ctx.db.get(ids.conv);
    return [c.pending_since ?? null, c.person_waiting_since ?? null];
  });
  return { t, ...ids, row, write, send, settle, flag, waits };
}

describe("when a session's queue started waiting", () => {
  test("the first machine message stamps it, and later ones do not move it", async () => {
    const s = await setup();
    await s.send(NOW);
    await s.send(NOW + MIN);
    expect(await s.waits()).toEqual([NOW, null]);
  });

  test("a person's message joining a queue of machine messages is stamped on its own", async () => {
    const s = await setup();
    await s.send(NOW);
    await s.send(NOW + MIN, true);
    await s.send(NOW + 2 * MIN, true);
    expect(await s.waits()).toEqual([NOW, NOW + MIN]);
  });

  test("a delivery moves each on to the next message still waiting", async () => {
    const s = await setup();
    const first = await s.send(NOW);
    const person = await s.send(NOW + MIN, true);
    await s.send(NOW + 2 * MIN);
    await s.settle(first);
    expect(await s.waits()).toEqual([NOW + MIN, NOW + MIN]);
    await s.settle(person);
    expect(await s.waits()).toEqual([NOW + 2 * MIN, null]);
  });

  test("a message handed to the machine and not confirmed still waits", async () => {
    const s = await setup();
    const id = await s.send(NOW);
    await s.settle(id, "injected");
    expect(await s.waits()).toEqual([NOW, null]);
  });

  test("a person who cancels their message no longer waits", async () => {
    const s = await setup();
    await s.send(NOW);
    const person = await s.send(NOW + MIN, true);
    await s.settle(person, "cancelled");
    expect(await s.waits()).toEqual([NOW, null]);
  });

  test("the flag coming down clears both", async () => {
    const s = await setup();
    await s.send(NOW, true);
    await s.flag(false);
    expect(await s.waits()).toEqual([null, null]);
  });

  test("a queue from before the fields is stamped by its next send", async () => {
    const s = await setup({ has_pending_messages: true });
    await s.t.run(async (ctx: any) => {
      await ctx.db.insert("pending_messages", s.row(NOW, false));
      await ctx.db.insert("pending_messages", s.row(NOW + MIN, true));
    });
    await s.send(NOW + 2 * MIN);
    expect(await s.waits()).toEqual([NOW, NOW + MIN]);
  });

  test("a write that says nothing of the queue leaves both alone", async () => {
    const s = await setup();
    await s.send(NOW, true);
    await s.write((db) => db.patch(s.conv, { title: "Renamed" }));
    expect(await s.waits()).toEqual([NOW, NOW]);
  });
});
