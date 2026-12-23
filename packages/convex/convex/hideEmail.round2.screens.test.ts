import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { computeScopeFeed } from "./org";
import { readProposal } from "./orgProposals";
import { reportsToFor, reportsToOf } from "./lib/reportsTo";
import { teammateName } from "./lib/callRecordingRuns";
import { namerFor } from "./lib/personNaming";
import { calledByTeammate, hideWorld, MIA } from "./hideEmail.testkit";
import { sweepWorld } from "./hideEmail.sweep.testkit";

setDefaultTimeout(60_000);

// Screens that named people for nobody: a teammate who shows no name reads as their address while they show it, and as
// the neutral word once they hide it. Each place goes through the reader's namer.
for (const hide of [true, false]) describe(`a nameless teammate who ${hide ? "hides" : "shows"} their address`, () => {
  const expected = calledByTeammate(hide);

  test("is named to a teammate in the org feed", async () => {
    const w = await hideWorld(hide);
    const now = Date.now();
    const rows = await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.team, { features: { calls: true, org: true } });
      await ctx.db.insert("transcripts", { room_key: "team:x", team_id: w.team, started_by: w.mia, status: "ended", started_at: now, routes: [], last_seq: 0, title: "about in-77", participants: [{ id: String(w.max), name: "Max" }] });
      const scope = { userId: w.max, teamId: w.team, scope: { project_ids: [], plan_ids: [] }, tasks: [], plans: [], sessions: [], docs: [], projects: [], initiatives: [{ short_id: "in-77", title: "Goal seventy" }] };
      return (await computeScopeFeed(ctx, scope as any, { now: Date.now(), kinds: ["call"] as any })).rows.map((r: any) => r.actor?.name);
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows).toContain(expected);
  });

  test("is named to a team admin who reads the server's call log", async () => {
    const w = await hideWorld(hide);
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.team, { features: { mcp: true, org: true } });
      const server = await ctx.db.insert("mcp_servers", { workspace: `team:${w.team}`, team_id: w.team, name: "srv", url: "https://x.example.dev", auth: "none", created_by: w.ada, created_at: 1, updated_at: 1, enabled: true, status: "ok" });
      await ctx.db.insert("mcp_calls", { workspace: `team:${w.team}`, team_id: w.team, server_id: server, server_name: "srv", tool: "t", user_id: w.mia, via: "person", status: "ok", ms: 1, bytes: 1, arg_bytes: 1, created_at: 1 });
    });
    const r: any = await w.as(w.ada).query(api.mcpGateway.calls, { name: "srv", team_id: w.team } as any);
    expect(r?.calls?.map((c: any) => c.person)).toEqual([expected]);
  });

  test("is named to the teammate who reads who a session reports to, and to nobody in the line it is told", async () => {
    const w = await hideWorld(hide);
    const now = Date.now();
    const seen = await w.t.run(async (ctx: any) => {
      const conv = await ctx.db.insert("conversations", { user_id: w.mia, team_id: w.team, owner_user_id: w.mia, session_id: "s1", short_id: "jxabcde", started_at: now, updated_at: now, message_count: 1, status: "active", agent_type: "claude_code", is_private: false, team_visibility: "full", title: "T", workspace: `team:${w.team}` });
      const told = await reportsToOf(ctx, conv, undefined);
      return { told: (told as any)?.name, screen: ((await reportsToFor(ctx, told, namerFor(ctx, w.max))) as any)?.name };
    });
    expect(seen.screen).toBe(expected);
    expect(seen.told).toBe("a teammate"); // a name stored for nobody in particular: a chosen name or a login, else the neutral word, never any part of an address
  });

  test("is named to a teammate who reads who pressed Record or shared a picture", async () => {
    const w = await hideWorld(hide);
    const names = await w.t.run(async (ctx: any) => ({ forReader: await teammateName(ctx, w.mia, w.max), forNobody: await teammateName(ctx, w.mia) }));
    expect(names.forReader).toBe(expected);
    expect(names.forNobody).toBe(hide ? "Teammate" : MIA);
  });

  test("is named to a teammate who reads a proposal's author", async () => {
    const sw = await sweepWorld({ hide });
    const proposal: any = await sw.w.t.run(async (ctx: any) => {
      await ctx.db.patch(sw.ids.org_proposals, { author: { kind: "user", id: String(sw.w.mia) } });
      return readProposal(ctx, sw.w.max, (await ctx.db.get(sw.ids.org_proposals)).short_id);
    });
    // A null answer would pass for nothing: the filled proposal must be readable by a teammate.
    expect(proposal).not.toBeNull();
    expect(proposal.author.name).toBe(expected);
  });
});
