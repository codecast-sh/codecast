// A line's history names the priority each session behind it served
// (sessionPriorityBriefs, read by blame.resolveBlame for `cast blame`, `cast
// decisions --touching` and the git-history hook): any status, done ones
// included, and only what the viewer may read.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { sessionPriorityBriefs } from "./lib/sessionPriority";

setDefaultTimeout(120_000);
const NOW = Date.now();

test("names each session's priority the viewer may read, whatever its status", async () => {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const ada = await ctx.db.insert("users", { name: "Ada" });
    const bea = await ctx.db.insert("users", { name: "Bea" });
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, features: { priorities: true } });
    for (const u of [ada, bea]) await ctx.db.insert("team_memberships", { user_id: u, team_id: acme, role: "member", joined_at: 1 });
    const priority = (short_id: string, workspace: string, status: string) => ctx.db.insert("priorities", {
      user_id: ada, workspace, short_id, title: `title ${short_id}`, summary: "", status, ai_rank: 1, steps: [],
      first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW,
    });
    const conv = (priority_id?: unknown) => ctx.db.insert("conversations", {
      user_id: ada, team_id: acme, agent_type: "claude_code", session_id: `s${Math.random()}`, title: "s",
      started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, team_visibility: "full", status: "active",
      ...(priority_id ? { priority_id } : {}),
    });
    const team = await priority("pri-1", `team:${acme}`, "active");
    const done = await priority("pri-2", `team:${acme}`, "done");
    const personal = await priority("pri-3", `user:${ada}`, "active");
    return { ada, bea, team: await conv(team), done: await conv(done), personal: await conv(personal), none: await conv() };
  });
  const read = (viewer: string) => t.run(async (ctx: any) => {
    const briefOf = sessionPriorityBriefs(ctx, viewer as any);
    const out: Record<string, unknown> = {};
    for (const k of ["team", "done", "personal", "none"] as const) out[k] = await briefOf(await ctx.db.get((ids as any)[k]));
    return out;
  });
  expect(await read(ids.bea)).toEqual({
    team: { id: "pri-1", title: "title pri-1", status: "active" },
    done: { id: "pri-2", title: "title pri-2", status: "done" },
    personal: null,
    none: null,
  });
  expect((await read(ids.ada)).personal).toEqual({ id: "pri-3", title: "title pri-3", status: "active" });
});
