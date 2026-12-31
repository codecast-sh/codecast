import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { orchestratorStart } from "./lib/startBrief";
import { mergeSessions } from "./prioritySessions";
import { settleWorlds, SECRET, world, type Who, type World } from "./docLimits.testkit";

setDefaultTimeout(60_000);
afterEach(settleWorlds);

const says = (value: unknown) => JSON.stringify(value ?? null).includes(SECRET);
const row = (w: World, table: string, fields: Record<string, unknown>) => w.t.run(async (ctx) => (await (ctx.db as any).insert(table, { created_at: 1, updated_at: 1, ...fields })) as any);

describe("what a limited doc would hand on by the way", () => {
  test("its new title and goal are not copied onto a plan the team reads, and are once it is open", async () => {
    const w = await world();
    const plan = await row(w, "plans", { user_id: w.ids.owner, team_id: w.ids.team, workspace: `team:${w.ids.team}`, short_id: "pl-3", title: "Pier", status: "active", source: "human", doc_id: w.ids.note });
    await w.patch(w.ids.note, { plan_id: plan, content: "# Pier\n\nThe planks." });
    const rename = (from: string, to: string) => w.post("owner", "/cli/docs/patch", { id: w.ids.note, old_string: from, new_string: to });
    await w.limit("owner", w.ids.note);
    expect((await rename("# Pier", `# The ${SECRET} pier`)).status).toBe(200);
    expect(says(await w.get(plan))).toBe(false);
    await w.limit("owner", w.ids.note, { off: true });
    expect((await rename("planks", "boards")).status).toBe(200);
    expect(says(await w.get(plan))).toBe(true);
  });

  test("saving it again from its file makes no plan others can read", async () => {
    for (const limited of [false, true]) {
      const w = await world({ linked: true });
      await w.patch(w.ids.note, { source: "plan_mode", doc_type: "plan", source_file: "/pier.md", ...(limited ? {} : { workspace: `user:${w.ids.owner}`, team_id: undefined }) });
      if (limited) await w.limit("owner", w.ids.note);
      const saved = await w.post("owner", "/cli/docs/create", { title: "Pier", content: `# The ${SECRET} pier\n\nPlanks.`, source: "plan_mode", source_file: "/pier.md", workspace: "personal" });
      expect(saved.body).toMatchObject({ updated: true, id: w.ids.note });
      expect(await w.t.run(async (ctx) => (await ctx.db.query("plans").collect()).length)).toBe(limited ? 0 : 1);
    }
  });

  test("a person named in it who can't open it gets no notice with its title", async () => {
    for (const limited of [false, true]) {
      const w = await world();
      await w.patch(w.ids.note, { title: `The ${SECRET} list` });
      if (limited) await w.limit("owner", w.ids.note);
      const content = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "mention", attrs: { type: "person", id: w.ids.member, label: "Max" } }] }] });
      await w.as("owner").mutation(api.docSync.submitSnapshot, { id: w.ids.note, version: 1, content });
      const subs = await w.t.run(async (ctx) => (await ctx.db.query("entity_subscriptions").collect()).filter((s) => String(s.user_id) === String(w.ids.member)));
      expect(subs).toHaveLength(limited ? 0 : 1);
    }
  });

  test("another person's priority session is not started with its text", async () => {
    for (const limited of [false, true]) {
      const w = await world();
      const plan = await row(w, "plans", { user_id: w.ids.owner, team_id: w.ids.team, workspace: `team:${w.ids.team}`, short_id: "pl-4", title: "Pier", status: "active", source: "human", doc_id: w.ids.note });
      await w.t.run(async (ctx) => { await ctx.db.patch(w.ids.team, { features: { org: true, priorities: true } } as any); await ctx.db.patch(w.ids.member, { experiments: ["priority_sessions"] } as any); });
      if (limited) await w.limit("owner", w.ids.note);
      const priority = { user_id: w.ids.member, team_id: w.ids.team, workspace: `team:${w.ids.team}`, status: "active", first_seen_at: 1, rank: 1 };
      const [a, b] = [await row(w, "priorities", { ...priority, short_id: "pr-1", title: "Pier", plan_id: plan }), await row(w, "priorities", { ...priority, short_id: "pr-2", title: "Boat" })];
      const brief = await w.t.run(async (ctx) => orchestratorStart(ctx, (await ctx.db.get(a))! as any, "Go on, please"));
      expect([brief.startsWith("Go on, please"), brief.includes(SECRET)]).toEqual([true, !limited]);
      await w.t.run(async (ctx) => { await mergeSessions(ctx, (await ctx.db.get(a))! as any, (await ctx.db.get(b))! as any); });
      const everything = await w.t.run(async (ctx) => JSON.stringify([await ctx.db.query("priority_notes").collect(), await ctx.db.query("pending_messages").collect()]));
      expect(everything.includes(SECRET)).toBe(!limited);
    }
  });

  test("the pins an agent lists on a call carry no title of a board it can't open", async () => {
    for (const limited of [false, true]) {
      const w = await world();
      const room_key = `team:${w.ids.team}`;
      const board = await row(w, "docs", { user_id: w.ids.owner, team_id: w.ids.team, workspace: room_key, title: `The ${SECRET} board`, content: "", doc_type: "board", source: "human" });
      const call = await row(w, "transcripts", { room_key, team_id: w.ids.team, workspace: room_key, started_by: w.ids.owner, user_id: w.ids.owner, status: "live", started_at: Date.now(), short_id: "cl-3", board_doc_id: board });
      const conv = await row(w, "conversations", { user_id: w.ids.member, team_id: w.ids.team, session_id: "sess-max", short_id: "jxmaxxx", agent_type: "claude_code", status: "active", message_count: 1, started_at: 1 });
      await row(w, "call_agent_feeds", { conversation_id: conv, transcript_id: call, user_id: w.ids.member, room_key });
      await row(w, "call_stage_pins", { room_key, ref: `doc:${board}`, kind: "doc", doc_id: board, pinned_by: w.ids.owner, at: 1 });
      if (limited) await w.limit("owner", board);
      const got: any = await w.t.mutation(api.callStage.cliPins, { api_token: w.token("member"), session: "jxmaxxx" });
      expect(got.pins).toHaveLength(1);
      expect(says(got)).toBe(!limited);
    }
  });
});
