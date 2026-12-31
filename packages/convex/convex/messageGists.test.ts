// The one-line summaries of machine messages (messageGists.ts). The model is a
// stubbed Messages API, never a real call.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { gistRequest, parseGists } from "./lib/messageGist";
import { formatScheduledTask, triggerLifecycleInstructions } from "@codecast/shared/contracts";

setDefaultTimeout(30_000);
const realFetch = globalThis.fetch;
const realKey = process.env.ANTHROPIC_API_KEY;
let calls = 0;
let status = 200;
beforeEach(() => {
  calls = 0;
  status = 200;
  process.env.ANTHROPIC_API_KEY = "test-key";
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    calls++;
    const count = (JSON.parse(init.body).messages[0].content.match(/<message number=/g) ?? []).length;
    const lines = Array.from({ length: count }, (_, i) => ({ message: i + 1, text: `Line ${i + 1}.` }));
    return new Response(JSON.stringify({ type: "message", role: "assistant", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: JSON.stringify({ lines }) }] }), { status });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = realKey;
});

const wire = (body: string) => `<session-message from="jx7c6zk">\n${body}\n</session-message>`;

async function seed() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Owner" } as any);
    const stranger = await ctx.db.insert("users", { name: "Stranger" } as any);
    const conv = await ctx.db.insert("conversations", { user_id: owner, agent_type: "claude_code", session_id: "s", started_at: 1, updated_at: 1, message_count: 3, status: "active", is_private: true } as any);
    const add = (content: string, role = "user") => ctx.db.insert("messages", { conversation_id: conv, role, content, timestamp: 1 } as any);
    return { owner, stranger, conv, a: await add(wire("The proof is ready. ".repeat(20))), b: await add(wire("The queue still lands twice. ".repeat(20))), short: await add(wire("Merged.")) };
  });
  const ask = (u: Id<"users">, message_ids: Id<"messages">[]) => t.withIdentity({ subject: `${u}|session` }).action((api as any).messageGists.forMessages, { conversation_id: ids.conv, message_ids });
  return { t, ...ids, ask };
}

test("long messages are summarized in one call and kept; a short one is left alone", async () => {
  const s = await seed();
  const first = await s.ask(s.owner, [s.a, s.b, s.short]);
  expect(first).toEqual([{ message_id: s.a, gist: "Line 1." }, { message_id: s.b, gist: "Line 2." }]);
  expect(calls).toBe(1);
  expect(await s.ask(s.owner, [s.b])).toEqual([{ message_id: s.b, gist: "Line 2." }]);
  expect(calls).toBe(1);
});

test("a summary kept under an older version is written afresh in its own row", async () => {
  const s = await seed();
  await s.t.run((ctx) => ctx.db.insert("message_gists", { conversation_id: s.conv, message_id: s.a, gist: "A long line from before.", created_at: 1 }));
  expect(await s.ask(s.owner, [s.a])).toEqual([{ message_id: s.a, gist: "Line 1." }]);
  const rows = await s.t.run((ctx) => ctx.db.query("message_gists").collect());
  expect(rows.map((r) => r.gist)).toEqual(["Line 1."]);
  expect(await s.ask(s.owner, [s.a])).toEqual([{ message_id: s.a, gist: "Line 1." }]);
  expect(calls).toBe(1);
});

test("someone who may not read the conversation gets nothing, written or not", async () => {
  const s = await seed();
  expect(await s.ask(s.stranger, [s.a])).toEqual([]);
  await s.ask(s.owner, [s.a]);
  expect(calls).toBe(1);
  expect(await s.ask(s.stranger, [s.a])).toEqual([]);
});

test("a failed model call writes nothing, so a later open asks again", async () => {
  const s = await seed();
  status = 400;
  expect(await s.ask(s.owner, [s.a])).toEqual([]);
  expect(await s.t.run((ctx) => ctx.db.query("message_gists").collect())).toHaveLength(0);
  status = 200;
  expect(await s.ask(s.owner, [s.a])).toEqual([{ message_id: s.a, gist: "Line 1." }]);
});

test("a line for a message the model was not shown is dropped", () => {
  expect([...parseGists('{"lines":[{"message":2,"text":"b"},{"message":9,"text":"x"},{"message":1,"text":" "}]}', 2)]).toEqual([[1, "b"]]);
  expect(parseGists("not json", 2).size).toBe(0);
});

test("a long trigger is summarized from its own words, to the end, without the text codecast adds", () => {
  const body = `${"Look at the queue and write what moved. ".repeat(90)}Never send anything to a customer.\n\n${triggerLifecycleInstructions({ _id: "t1" })}`;
  const { prompt } = gistRequest([formatScheduledTask({ title: "Queue watch", task_id: "t1", body } as any)]);
  expect(prompt).toContain("Never send anything to a customer.");
  expect(prompt).not.toContain("Trigger lifecycle defaults");
  expect(prompt).not.toContain("<scheduled-task");
});

test("a message still queued for the session is summarized for its sender and the owner alone", async () => {
  const s = await seed();
  const queued = await s.t.run((ctx) => ctx.db.insert("pending_messages", { conversation_id: s.conv, from_user_id: s.owner, content: wire("The queue still lands twice. ".repeat(20)), status: "pending", created_at: 1, retry_count: 0 } as any));
  expect(await s.ask(s.owner, [queued as any])).toEqual([{ message_id: queued, gist: "Line 1." }] as any);
  expect(await s.ask(s.stranger, [queued as any])).toEqual([]);
});
