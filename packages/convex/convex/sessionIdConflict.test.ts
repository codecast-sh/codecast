// An agent session id, or a short id, that sits on two of the caller's conversations names neither: a Vault read, a
// request, a decision asked, a recommendation and an answer given under it are refused, so one session never acts on
// another's approvals.
import { expect, setDefaultTimeout, test } from "bun:test";
import { askPerson } from "./lib/personWait";
import { ANA_TOKEN, answer, api, read, seed, STRIPE, useVaultTestEnv } from "./secrets.testkit";

setDefaultTimeout(60_000);
useVaultTestEnv();

const REFUSED = /is on 2 of your conversations/;
const SHARED = /jx7ana1 names 2 of your sessions/;

async function withTwin(owner: "ana" | "ben" = "ana") {
  const s = await seed();
  const now = Date.now();
  const twin = async (ids: { session_id?: string; short_id?: string } = {}) => s.t.run(async (ctx: any) => ctx.db.insert("conversations", {
    user_id: s[owner], team_id: s.acme, agent_type: "claude_code", session_id: "sess-ana-1", short_id: "jx7two2", title: "Another piece of work",
    started_at: now, updated_at: now, message_count: 1, is_private: false, status: "active", project_path: "/repo", ...ids,
  } as any));
  const saved = await s.as(s.ana).action(api.secrets.create, { name: "stripe-test", kind: "key", payload: { value: STRIPE }, team_id: s.acme });
  expect(saved.error).toBeUndefined();
  return { ...s, twin };
}

test("a Vault read by an id two of the caller's conversations hold is refused and leaves no trace", async () => {
  const { t, twin } = await withTwin();
  expect((await read(t, ["stripe-test"], { conversation: "sess-ana-1" })).secrets).toHaveLength(1);
  const events = async () => t.run(async (ctx: any) => (await ctx.db.query("secret_events").collect()).length);
  await twin();
  const before = await events();
  const r = await read(t, ["stripe-test"], { conversation: "sess-ana-1" });
  expect(r.error).toMatch(REFUSED);
  expect(JSON.stringify(r)).not.toContain(STRIPE);
  expect(await events()).toBe(before);
  // Each conversation is still named by its own short id.
  expect((await read(t, ["stripe-test"], { conversation: "jx7ana1" })).secrets).toHaveLength(1);
});

test("an approval one session was given does not open the value to a second under the same id", async () => {
  const { t, as, ana, twin } = await withTwin();
  await as(ana).mutation(api.secrets.setAskFirst, { ref: "stripe-test", ask_first: true });
  const held = await read(t, ["stripe-test"], { conversation: "sess-ana-1", why: "refund" });
  await answer(t, as, ana, held.needs_approval.decision, 0);
  expect((await read(t, ["stripe-test"], { conversation: "sess-ana-1" })).secrets).toHaveLength(1);
  await twin();
  expect((await read(t, ["stripe-test"], { conversation: "sess-ana-1" })).error).toMatch(REFUSED);
});

test("a request for a secret is refused and files nothing", async () => {
  const { t, twin } = await withTwin();
  await twin();
  const r = await t.mutation(api.secrets.request, { api_token: ANA_TOKEN, name: "later", kind: "key", conversation: "sess-ana-1" });
  expect(r.error).toMatch(REFUSED);
  expect(await t.run(async (ctx: any) => (await ctx.db.query("secrets").collect()).filter((x: any) => x.name === "later"))).toEqual([]);
});

test("a decision is neither asked, recommended on nor answered under such an id", async () => {
  const { t, twin } = await withTwin();
  const ask = (session_id: string) => t.mutation(api.sessionDecisions.ask, {
    api_token: ANA_TOKEN, session_id, question: "Which first?", options: [{ label: "Search", description: "x" }, { label: "Social", description: "y" }],
  });
  const asked = await ask("sess-ana-1");
  expect(asked.error).toBeUndefined();
  await twin();
  expect((await ask("sess-ana-1")).error).toMatch(REFUSED);
  for (const [name, args] of [["recommend", { recommendation: 0 }], ["answer", { answer_index: 0, for_human: true }]] as const) {
    const r = await t.mutation(api.sessionDecisions[name], { api_token: ANA_TOKEN, decision_id: asked.id, session_id: "sess-ana-1", ...args });
    expect(r.error).toMatch(REFUSED);
  }
  const row = await t.run(async (ctx: any) => (await ctx.db.query("session_decisions").collect())[0]);
  expect(row.status).toBe("pending");
});

test("a teammate's conversation under the same id takes nothing from the caller", async () => {
  const { t, twin } = await withTwin("ben");
  await twin();
  expect((await read(t, ["stripe-test"], { conversation: "sess-ana-1" })).secrets).toHaveLength(1);
});

// The same for a short id two of the caller's sessions share, each with a session id of its own.
const SHARES_SHORT_ID = { session_id: "sess-ana-2", short_id: "jx7ana1" };

test("an approval one session was given does not open the value to a read by the short id it shares", async () => {
  const { t, as, ana, twin } = await withTwin();
  await as(ana).mutation(api.secrets.setAskFirst, { ref: "stripe-test", ask_first: true });
  await twin(SHARES_SHORT_ID);
  const held = await read(t, ["stripe-test"], { conversation: "sess-ana-2", why: "refund" });
  await answer(t, as, ana, held.needs_approval.decision, 0);
  const r = await read(t, ["stripe-test"], { conversation: "jx7ana1" });
  expect(r.error).toMatch(SHARED);
  expect(JSON.stringify(r)).not.toContain(STRIPE);
  // The approved session still reads by its own id.
  expect((await read(t, ["stripe-test"], { conversation: "sess-ana-2" })).secrets).toHaveLength(1);
});

for (const [name, args] of [["recommend", { recommendation: 0 }], ["answer", { answer_index: 0, for_human: true }]] as const) {
  test(`${name} on a decision is refused under a short id the asking session shares`, async () => {
    const { t, twin } = await withTwin();
    const asked = await t.mutation(api.sessionDecisions.ask, {
      api_token: ANA_TOKEN, session_id: "sess-ana-1", question: "Which first?", options: [{ label: "Search", description: "x" }, { label: "Social", description: "y" }],
    });
    expect(asked.error).toBeUndefined();
    await twin(SHARES_SHORT_ID);
    const r = await t.mutation(api.sessionDecisions[name], { api_token: ANA_TOKEN, decision_id: asked.id, session_id: "jx7ana1", ...args });
    expect(r.error).toMatch(SHARED);
    const row = await t.run(async (ctx: any) => (await ctx.db.query("session_decisions").collect())[0]);
    expect(row.status).toBe("pending");
  });
}

test("a full conversation id still names one conversation when others share its session id", async () => {
  const { t, twin } = await withTwin();
  const id = await twin();
  expect((await read(t, ["stripe-test"], { conversation: String(id) })).secrets).toHaveLength(1);
});

// Where the server already knows the conversation, its session id is not asked again: the card lands under the one named.
test("an Ask first read by either conversation's short id or full id files its card there", async () => {
  const { t, as, ana, twin } = await withTwin();
  await as(ana).mutation(api.secrets.setAskFirst, { ref: "stripe-test", ask_first: true });
  const newer = String(await twin());
  const older = String((await t.run(async (ctx: any) => (await ctx.db.query("conversations").collect()).find((c: any) => c.short_id === "jx7ana1")))._id);
  for (const [refs, conversation] of [[["jx7ana1", older], older], [["jx7two2", newer], newer]] as const) {
    for (const ref of refs) {
      const r = await read(t, ["stripe-test"], { conversation: ref, why: "refund" });
      expect(r.error).toBeUndefined();
      const card = await t.run(async (ctx: any) => (await ctx.db.query("session_decisions").collect()).find((d: any) => d.short_id === r.needs_approval.decision));
      expect([String(card.conversation_id), card.session_id]).toEqual([conversation, "sess-ana-1"]);
    }
  }
});

test("a session that waits on a person still asks them when another conversation holds its session id", async () => {
  const { t, twin } = await withTwin();
  await twin();
  const [asked, conversation] = await t.run(async (ctx: any) => {
    const conv = (await ctx.db.query("conversations").collect()).find((c: any) => c.short_id === "jx7ana1");
    const id = await askPerson(ctx, conv, "Ben", { question: "Which plan?", options: [] } as any);
    return [await ctx.db.get(id), conv._id];
  });
  expect(String((asked as any).conversation_id)).toBe(String(conversation));
});
