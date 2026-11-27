// ct-102687: an answer on a card raised by a session that another session
// spawned (an orchestrator relaying its worker's ask) must reach that parent
// too. Otherwise the parent keeps telling the person it is waiting on them.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const api = anyApi as any;
const TOKEN = "p".repeat(64);
const backends: any[] = [];
afterEach(async () => {
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

async function seed(link: "spawned_by_conversation_id" | null) {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const { parent, child } = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const base = { user_id: ana, agent_type: "claude_code", started_at: now, updated_at: now, message_count: 3, is_private: true, status: "active", project_path: "/repo" };
    const parent = await ctx.db.insert("conversations", { ...base, session_id: "sess-orch", short_id: "jx7orch", title: "Orchestrator" } as any);
    const child = await ctx.db.insert("conversations", {
      ...base, session_id: "sess-worker", short_id: "jx7work", title: "Evals worker",
      ...(link ? { [link]: parent } : {}),
    } as any);
    return { parent, child };
  });
  const asked = await t.mutation(api.sessionDecisions.ask, {
    api_token: TOKEN, session_id: "sess-worker", question: "Switch the eval judges onto tree slices?",
    options: [{ label: "Switch", description: "x" }, { label: "Keep", description: "y" }],
  });
  expect(asked.error).toBeUndefined();
  const pendingIn = (conv: any): Promise<any[]> =>
    t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), conv)).collect());
  return { t, parent, child, id: asked.id as string, pendingIn };
}

test("an answer on a worker's card also reaches the session that spawned the worker", async () => {
  const { t, parent, child, id, pendingIn } = await seed("spawned_by_conversation_id");
  const res = await t.mutation(api.sessionDecisions.answer, { api_token: TOKEN, decision_id: id, answer_index: 0 });
  expect(res.error).toBeUndefined();

  // The asking session gets its answer, as today.
  const own = await pendingIn(child);
  expect(own.some((m) => String(m.content).includes("Switch"))).toBe(true);

  // The parent that relayed the ask hears the answer too, naming the card's question and answer.
  const relayed = await pendingIn(parent);
  expect(relayed.length).toBeGreaterThan(0);
  const text = relayed.map((m) => String(m.content)).join("\n");
  expect(text).toContain("Switch the eval judges onto tree slices?");
  expect(text).toContain("Switch");
});

test("a session with no parent: the answer goes to the asker alone", async () => {
  const { t, parent, id, pendingIn } = await seed(null);
  await t.mutation(api.sessionDecisions.answer, { api_token: TOKEN, decision_id: id, answer_index: 0 });
  expect(await pendingIn(parent)).toHaveLength(0);
});
