// Sessions the model outage left behind, for the recovery's test files.
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

/** When every session here last did anything. */
export const T0 = Date.now() - 3_600_000;

/** A role that looks after `n` sessions waiting on it, and Riley's own sessions, all judged as the silent checks leave them. */
export async function waits(n: number, ownersModel: boolean, modules = allModules) {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Riley" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1, features: { org: true, ...(ownersModel ? { session_owners: true } : {}) } } as any);
    await ctx.db.insert("team_memberships", { team_id: team, user_id: user, role: "admin", joined_at: 1 } as any);
    const conv = (sid: string, extra: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id: user, team_id: team, agent_type: "claude_code", session_id: sid, short_id: sid, title: `Title ${sid}`, subtitle: "s", idle_summary: `Answer ${sid}`,
      started_at: 1, updated_at: T0, message_count: 6, status: "active", last_message_role: "assistant", settle_verdict: "needs_input", settle_verdict_at: T0 + 1, ...extra,
    } as any);
    const idle = (id: any, agent_status: string) => ctx.db.insert("managed_sessions", { user_id: user, conversation_id: id, session_id: String(id), pid: 1, started_at: 1, last_heartbeat: Date.now(), agent_status, agent_status_updated_at: T0 } as any);
    const role = await ctx.db.insert("org_roles", { handle: "calling", name: "Calling lead", status: "active", team_id: team, workspace: `team:${team}`, reports_to: { kind: "user", user_id: user }, created_at: 1, updated_at: 1 } as any);
    const lead = await conv("lead", { standing_role_id: role, settle_verdict: "done" });
    const anchor = await ctx.db.insert("anchors", { conversation_id: lead, status: "active", user_id: user, created_at: 1 } as any);
    await ctx.db.patch(role, { anchor_id: anchor } as any);
    const hands: any[] = [];
    for (let i = 0; i < n; i++) { const id = await conv(`hand${i}`, { org_role_id: role }); await idle(id, "idle"); hands.push(id); }
    const refuted = await conv("refuted"); await idle(refuted, "done");
    const moved = await conv("moved", { org_role_id: role, updated_at: T0 + 60_000 }); await idle(moved, "idle");
    const finished = await conv("finished", { org_role_id: role, settle_verdict: "done" }); await idle(finished, "idle");
    return { user, lead, hands, refuted };
  });
  const sent = () => t.run(async (ctx) => (await ctx.db.query("pending_messages").collect()) as any[]);
  const checks = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => /checkNeedsInput/.test(j.name)).map((j: any) => j.args[0].conversation_id));
  return { t, ...ids, sent, checks };
}
