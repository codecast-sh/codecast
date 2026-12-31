// Delete now hides a session only if nothing arrived that its press did not see, and the check and the hiding are ONE transaction:
// the compare (the press against the rows as they are) and expireTemporary run in the same mutation, so nothing can land between them.
// Two kinds of test hold that.
//   1. The shape of the code: the handler holds the compare and the delete in one body, in that order, with no query, mutation, action
//      or scheduled function between them, and the dispatch side effect hands the press to that one mutation and reads nothing first.
//      Moving the compare into a query, into an earlier mutation or behind the scheduler fails here.
//   2. Cases of unseen work, against the real mutation: each takes a press, lets something arrive, and sends the delete. To add a case,
//      add a row to UNSEEN below (what arrived) and, when it is a new kind of refusal, its expected status.
// Run: cd packages/convex && bun test convex/temporarySessions.sameMutation.test.ts
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { api } from "./_generated/api";
import { HOUR, convOf, pressNow, rowOf, setup, temporary, type World } from "./temporarySessions.testkit";

const here = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");
/** The text of one top-level `export const <name> = ...` up to the next top-level export (or the end). */
function body(src: string, name: string): string {
  const start = src.indexOf(`export const ${name} = `);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = src.slice(start + 1);
  const next = rest.search(/\n(?:export |\/\*\*)/);
  return next < 0 ? rest : rest.slice(0, next);
}

describe("the compare and the delete are one mutation", () => {
  const handler = body(here("./sessionDelete.ts"), "deleteTemporaryNow");

  test("the handler reads the messages, compares the press and deletes, in that order, in one body", () => {
    const at = (needle: string) => { const i = handler.indexOf(needle); expect(i).toBeGreaterThan(0); return i; };
    expect(at("pressTail(")).toBeLessThan(at("messagesSame("));
    expect(at("messagesSame(")).toBeLessThan(at("pressSaw("));
    expect(at("pressSaw(")).toBeLessThan(at("expireTemporary("));
    expect(handler).toContain("args: { conversation_id: v.id(\"conversations\"), press: pressArg }");
  });

  test("nothing in the handler leaves the transaction: no query, mutation, action or scheduled function", () => {
    for (const forbidden of ["ctx.runQuery", "ctx.runMutation", "ctx.runAction", "ctx.scheduler", "runAfter", "runAt", "fetch("]) expect(handler).not.toContain(forbidden);
  });

  test("it is a mutation, and no query of the module answers whether a press still holds", () => {
    expect(here("./sessionDelete.ts")).toMatch(/export const deleteTemporaryNow = mutation\(/);
    const src = here("./sessionDelete.ts");
    for (const m of src.matchAll(/export const (\w+) = query\(/g)) {
      const q = body(src, m[1]);
      expect(q).not.toContain("messagesSame(");
      expect(q).not.toContain("pressSaw(");
    }
  });

  test("the dispatch side effect hands the press to that one mutation and reads nothing before it", () => {
    const src = here("./dispatchSettings.ts");
    const start = src.indexOf("deleteTemporaryNow: async");
    const side = src.slice(start, src.indexOf("dismissTemporaryNotice: async", start));
    expect(side.match(/ctx\.runMutation!/g)).toHaveLength(1);
    expect(side).toContain("api.sessionDelete.deleteTemporaryNow");
    for (const forbidden of ["ctx.runQuery", "ctx.db.query", "messagesSame", "pressSaw", "Date.now"]) expect(side).not.toContain(forbidden);
  });
});

const say = (w: World, conv: any, uuid: string, content: string, timestamp = Date.now()) =>
  w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: [{ message_uuid: uuid, role: "assistant", content, timestamp }] } as any);
const send = (w: World, conv: unknown, press: unknown) =>
  w.as(w.me).mutation(api.dispatch.dispatch, { action: "deleteTemporaryNow", args: [String(conv)], result: { press } } as any) as Promise<any>;
const hidden = async (w: World, conv: any) => (await convOf(w.t, conv))?.temporary_expired_at !== undefined;

const edit = (w: World, conv: any, patch: Record<string, unknown>) =>
  w.t.run(async (ctx: any) => { const m = await ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv)).first(); await ctx.db.patch(m._id, patch); });

/** What can arrive between a press and its delete that the press did not see. Each is applied after the press is taken, so the only
 *  way the delete can refuse is by comparing against the rows as they are when it runs. */
const UNSEEN: { name: string; arrives: (w: World, conv: any) => Promise<unknown>; status: "revived" | "changed" }[] = [
  { name: "a new message from the agent", arrives: (w, conv) => say(w, conv, "u-new", "while you were deciding"), status: "revived" },
  { name: "two messages in a row", arrives: async (w, conv) => { await say(w, conv, "u-a", "one"); await say(w, conv, "u-b", "two", Date.now() + 5); }, status: "revived" },
  { name: "an edit in place that keeps its length", arrives: (w, conv) => edit(w, conv, { content: "jello" }), status: "revived" },
  { name: "an image added to a row", arrives: (w, conv) => edit(w, conv, { images: [{ media_type: "image/png", storage_id: "s1" }] }), status: "revived" },
  { name: "a row removed by its uuid", arrives: (w, conv) => w.as(w.me).mutation(api.messages.deleteMessagesByUuid, { conversation_id: conv, message_uuids: ["u0"] } as any), status: "revived" },
  { name: "a change to the session that moves its count and no message", arrives: (w, conv) => w.t.run(async (ctx: any) => ctx.db.patch(conv, { message_count: ((await ctx.db.get(conv))?.message_count ?? 0) + 7 })), status: "revived" },
];

describe("work the press did not see is never hidden by it", () => {
  for (const c of UNSEEN) {
    test(`${c.name}, arriving after the press and before the delete`, async () => {
      const w = await setup();
      const conv = await temporary(w, 10 * 60_000);
      await say(w, conv, "u0", "hello");
      const press = await pressNow(w, conv);
      await c.arrives(w, conv);
      const answer = await send(w, conv, press);
      expect(answer.status).not.toBe("expired");
      expect(answer.status).toBe(c.status);
      expect(await hidden(w, conv)).toBe(false);
      expect((await rowOf(w.t, conv))?.phase).toBe("active");
      // The same press sent again meets the same rows and gets the same answer: it was ignored and told, never remembered.
      expect((await send(w, conv, press)).status).toBe(answer.status);
      expect(await hidden(w, conv)).toBe(false);
    });
  }

  test("control: nothing arrived, so the same press deletes", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await say(w, conv, "u0", "hello");
    expect(await send(w, conv, await pressNow(w, conv))).toMatchObject({ status: "expired" });
    expect(await hidden(w, conv)).toBe(true);
  });
});
