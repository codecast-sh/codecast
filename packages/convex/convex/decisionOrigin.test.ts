// A decision's origin (lib/decisionOrigin): the words a person typed that set
// its work going, found by walking from the asking session up through whatever
// spawned it, and the hops from there to the card.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";
import { recRoomKey } from "@codecast/shared/contracts";

setDefaultTimeout(60_000);

const api = anyApi as any;
const TOKEN = "d".repeat(64);
const backends: any[] = [];
afterEach(async () => {
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

const conv = (user: any, sid: string, title: string, at: number, extra: Record<string, unknown> = {}) => ({
  user_id: user, agent_type: "claude_code", session_id: sid, title, started_at: at, updated_at: at, message_count: 2,
  is_private: true, status: "active", project_path: "/repo", ...extra,
});

async function seed() {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    // Ana drives the root session; it spawns a worker that asks.
    const root = await ctx.db.insert("conversations", conv(ana, "sess-root", "Pricing work", now - 60_000) as any);
    await ctx.db.insert("messages", { conversation_id: root, role: "user", content: "Make the pricing page say the annual plan is 20% off, and ask me before it ships.", timestamp: now - 50_000, nav_prompt: true } as any);
    await ctx.db.insert("messages", { conversation_id: root, role: "assistant", content: "On it.", timestamp: now - 49_000 } as any);
    // A machine-delivered line after the spawn is never the person's words.
    await ctx.db.insert("messages", { conversation_id: root, role: "user", content: '<session-message from="jx1">done</session-message>', timestamp: now - 10_000, nav_prompt: true } as any);
    const worker = await ctx.db.insert("conversations", conv(ana, "sess-worker", "Annual discount copy", now - 40_000, { spawned_by_conversation_id: root, parent_conversation_id: root }) as any);
    await ctx.db.insert("messages", { conversation_id: worker, role: "user", content: "Brief: change the pricing copy.", timestamp: now - 39_000, nav_prompt: true } as any);
    return { ana, root, worker };
  });
  const asked = await t.mutation(api.sessionDecisions.ask, {
    api_token: TOKEN, session_id: "sess-worker", question: "Ship the 20% copy?",
    options: [{ label: "Ship", description: "x" }, { label: "No", description: "y" }],
  });
  expect(asked.error).toBeUndefined();
  const detail = () => t.withIdentity({ subject: `${String(ids.ana)}|test` }).query(api.sessionDecisions.getWithDoc, { decision_id: asked.id });
  return { t, ...ids, id: asked.id as string, detail };
}

test("a spawned worker's card names the person's words in the session that spawned it, whole", async () => {
  const { detail, root, worker } = await seed();
  const d: any = await detail();
  expect(d.origin.raw).toMatchObject({
    kind: "message",
    text: "Make the pricing page say the annual plan is 20% off, and ask me before it ships.",
    by_name: "Ana",
    conversation_id: String(root),
    conversation_title: "Pricing work",
  });
  expect(d.origin.hops.map((h: any) => [h.kind, h.conversation_id, h.launched])).toEqual([
    ["session", String(root), false],
    ["session", String(worker), true],
  ]);
});

/** Bob may read the card (it was asked of him too) but opens none of Ana's private sessions. */
async function withBob(t: any, id: string) {
  const bob = await t.run((ctx: any) => ctx.db.insert("users", { name: "Bob" } as any));
  const ana = await t.run(async (ctx: any) => {
    const row = (await ctx.db.query("session_decisions").collect()).find((r: any) => String(r._id) === id)!;
    await ctx.db.patch(row._id, { asked_user_ids: [row.user_id, bob] });
    return row.user_id;
  });
  const as = (u: any) => t.withIdentity({ subject: `${String(u)}|test` }).query(api.sessionDecisions.getWithDoc, { decision_id: id });
  return { bob, ana, as };
}

test("a reader of the card who cannot open the sessions gets no words from them, only that they stand there", async () => {
  const { t, id } = await seed();
  const { bob, as } = await withBob(t, id);
  const d: any = await as(bob);
  expect(d).not.toBeNull();
  expect(d.origin.raw).toBeNull();
  expect(d.origin.hops.every((h: any) => h.kind !== "session" || (!h.readable && h.title === undefined))).toBe(true);
});

test("a task filed from a call: its creator reads the call's words, a reader who may not read the call gets neither title nor summary", async () => {
  const { t, id, ana } = await seed();
  await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Ana's team" } as any);
    const call = await ctx.db.insert("transcripts", { room_key: recRoomKey("a1b2c3d4e5f6"), team_id: team, started_by: ana, status: "ended", started_at: Date.now() - 1000, title: "Private pricing call", summary: "We agreed to 20% off annual." } as any);
    const task = await ctx.db.insert("tasks", { user_id: ana, title: "Annual discount", short_id: "ct-10", status: "open", source: "meeting", from_call: call, description: "Secret body", created_at: Date.now(), updated_at: Date.now() } as any);
    const row = (await ctx.db.query("session_decisions").collect()).find((r: any) => String(r._id) === id)!;
    await ctx.db.patch(row._id, { task_id: task });
  });
  const { bob, as } = await withBob(t, id);
  const mine: any = await as(ana);
  expect(mine.origin.raw).toMatchObject({ kind: "call", summary: "We agreed to 20% off annual." });
  const his: any = await as(bob);
  expect(his.origin.raw).toBeNull();
  expect(his.origin.hops[0]).toMatchObject({ kind: "call" });
  expect(his.origin.hops[0].title).toBeUndefined();
});

test("with no person's words, the task's body is the source only for a viewer the task admits", async () => {
  const { t, id, ana, root, worker } = await seed();
  await t.run(async (ctx: any) => {
    // Nothing typed anywhere: the root's only prompt is gone.
    for (const m of await ctx.db.query("messages").collect()) await ctx.db.delete(m._id);
    const task = await ctx.db.insert("tasks", { user_id: ana, title: "Annual discount", short_id: "ct-11", status: "open", source: "human", description: "The body as filed", created_at: Date.now(), updated_at: Date.now(), workspace: `user:${String(ana)}` } as any);
    const row = (await ctx.db.query("session_decisions").collect()).find((r: any) => String(r._id) === id)!;
    await ctx.db.patch(row._id, { task_id: task });
  });
  expect([root, worker].length).toBe(2);
  const { bob, as } = await withBob(t, id);
  expect(((await as(ana)) as any).origin.raw).toMatchObject({ kind: "task", text: "The body as filed" });
  expect(((await as(bob)) as any).origin.raw).toBeNull();
});

test("cards from several workers under one lead read the lead's prompts once in a batch", async () => {
  const { t, ana, root } = await seed();
  const memoScans = await t.run(async (ctx: any) => {
    const { decisionOrigin, newOriginMemo } = await import("./lib/decisionOrigin");
    const memo = newOriginMemo();
    const rows = [];
    for (let i = 0; i < 4; i++) {
      const w = await ctx.db.insert("conversations", conv(ana, `sess-w${i}`, `Worker ${i}`, Date.now() - 30_000 + i * 1000, { spawned_by_conversation_id: root, parent_conversation_id: root }) as any);
      rows.push({ conversation_id: w, created_at: Date.now() });
    }
    const origins = [];
    for (const r of rows) origins.push(await decisionOrigin(ctx, r as any, ana, memo));
    return { scans: memo.scans, texts: origins.map((o) => (o.raw as any)?.text) };
  });
  expect(memoScans.scans).toBe(1);
  expect(new Set(memoScans.texts)).toEqual(new Set(["Make the pricing page say the annual plan is 20% off, and ask me before it ships."]));
});

test("a task filed from a session: the person's words before the task, then the task, then the asking session", async () => {
  const { t, ana, root, worker, id, detail } = await seed();
  const task = await t.run(async (ctx) => {
    const created = await ctx.db.insert("tasks", { user_id: ana, title: "Annual discount", short_id: "ct-9", status: "open", source: "agent", created_from_conversation: root, description: "Filed text", created_at: Date.now(), updated_at: Date.now() } as any);
    const row = (await ctx.db.query("session_decisions").collect()).find((r: any) => String(r._id) === id)!;
    await ctx.db.patch(row._id, { task_id: created });
    return created;
  });
  const d: any = await detail();
  expect(d.origin.raw.kind).toBe("message");
  expect(d.origin.raw.text).toContain("20% off");
  expect(d.origin.hops.map((h: any) => h.kind === "task" ? `task:${h.short_id}` : `session:${h.conversation_id}`)).toEqual([
    `session:${String(root)}`, "task:ct-9", `session:${String(worker)}`,
  ]);
  expect(task).toBeTruthy();
});

test("a search that stops at its scan limit says so, rather than claiming no person started it", async () => {
  const { t, id, root, detail } = await seed();
  await t.run(async (ctx: any) => {
    for (const m of await ctx.db.query("messages").collect()) await ctx.db.delete(m._id);
    // More machine-delivered prompts than the scan reads, newest last; the person's ask sits behind them.
    await ctx.db.insert("messages", { conversation_id: root, role: "user", content: "The person's ask, long ago.", timestamp: 1_000, nav_prompt: true } as any);
    for (let i = 0; i < 40; i++) await ctx.db.insert("messages", { conversation_id: root, role: "user", content: `<session-message from="jx${i}">report ${i}</session-message>`, timestamp: 2_000 + i, nav_prompt: true } as any);
  });
  expect(id).toBeTruthy();
  const d: any = await detail();
  expect(d.origin.raw).toBeNull();
  expect(d.origin.exhausted).toBe(true);
});

/** The origins of cards asked in one fresh session of Ana's, read in one batch. */
async function originsOf(messages: Array<[number, string]>, cards: number[], opts: { extra?: (ctx: any, ana: any) => Promise<Record<string, unknown>> } = {}) {
  const { t, ana } = await seed();
  return t.run(async (ctx: any) => {
    const { decisionOrigin, newOriginMemo } = await import("./lib/decisionOrigin");
    const c = await ctx.db.insert("conversations", conv(ana, "sess-one", "One session", 1, (await opts.extra?.(ctx, ana)) ?? {}) as any);
    for (const [timestamp, content] of messages) await ctx.db.insert("messages", { conversation_id: c, role: "user", content, timestamp, nav_prompt: true } as any);
    const memo = newOriginMemo();
    const out: any[] = [];
    for (const created_at of cards) out.push(await decisionOrigin(ctx, { conversation_id: c, created_at }, ana, memo));
    return out;
  });
}
const machine = (from: number, n: number): Array<[number, string]> => Array.from({ length: n }, (_, i) => [from + i, `<session-message from="jx${i}">report ${i}</session-message>`]);

test("words typed after the card never become its source", async () => {
  const [o] = await originsOf([[9_000, "why are you asking me this?"]], [5_000]);
  expect(o.raw).toBeNull();
  expect(o.exhausted).toBeUndefined();
});

test("a look back that hit its limit stays unknown when the person types something later", async () => {
  const [o] = await originsOf([[1_000, "The real ask."], ...machine(2_000, 40), [9_000, "thanks"]], [5_000]);
  expect(o.raw).toBeNull();
  expect(o.exhausted).toBe(true);
});

test("two cards of one session, read in one batch, each name the words before them", async () => {
  const origins = await originsOf([[1_000, "ASK A"], [3_000, "ASK B"]], [2_000, 4_000]);
  expect(origins.map((o) => o.raw?.text)).toEqual(["ASK A", "ASK B"]);
});

test("a session carried on by an agent switch names what the person typed since, and is not a program's", async () => {
  const switched = async (ctx: any, ana: any) => {
    const original = await ctx.db.insert("conversations", conv(ana, "sess-before", "Before the switch", 1) as any);
    await ctx.db.insert("messages", { conversation_id: original, role: "user", content: "Typed before the switch.", timestamp: 1_000, nav_prompt: true } as any);
    return { parent_conversation_id: original, parent_message_uuid: "agent-switch" };
  };
  const [o] = await originsOf([[3_000, "Typed since the switch."]], [5_000], { extra: switched });
  expect(o.raw?.text).toBe("Typed since the switch.");
  expect(o.hops.map((h: any) => h.launched)).toEqual([false]);
  // Nothing typed since: the words are in the session it carries on.
  const [none] = await originsOf([], [Date.now()], { extra: switched });
  expect(none.raw?.text).toBe("Typed before the switch.");
  expect(none.hops.map((h: any) => h.launched)).toEqual([false, false]);
});

test("a worker carried on by an agent switch is still a program's: its brief is not the person's words", async () => {
  const [o] = await originsOf([[2_000, "Brief: change the copy."]], [5_000], { extra: async (ctx, ana) => {
    const lead = await ctx.db.insert("conversations", conv(ana, "sess-lead", "Lead", 1) as any);
    await ctx.db.insert("messages", { conversation_id: lead, role: "user", content: "The person's ask.", timestamp: 1_000, nav_prompt: true } as any);
    const worker = await ctx.db.insert("conversations", conv(ana, "sess-w", "Worker", 1, { spawned_by_conversation_id: lead }) as any);
    return { parent_conversation_id: worker, parent_message_uuid: "agent-switch" };
  } });
  expect(o.raw?.text).toBe("The person's ask.");
  expect(o.hops.map((h: any) => h.launched)).toEqual([false, true, true]);
});
