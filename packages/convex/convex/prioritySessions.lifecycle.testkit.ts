// The lifecycle tests' world: Ada and Bea in team
// Acme, Ada's always-on host and two priorities. Synthetic data only.
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import type { Id } from "./_generated/dataModel";

export const pri = (api as any).priorities;
export const ps = (internal as any).prioritySessions;
export const ADA = "cc_test_prilife_ada";
export const NOW = Date.now();
export const DAY = 86_400_000;

/**
 * Ada and Bea share team Acme (priorities on).
 * Ada has an always-on host and pri-1 (#1) and pri-2 (#2), both active with
 * no session; pri-1 has her session jx7ada1 filed under it, pri-2 a task.
 */
export async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const ada = await ctx.db.insert("users", { name: "Ada" });
    const bea = await ctx.db.insert("users", { name: "Bea" });
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, features: { priorities: true } });
    for (const u of [ada, bea]) await ctx.db.insert("team_memberships", { user_id: u, team_id: acme, role: "member", joined_at: 1 });
    await ctx.db.insert("api_tokens", { user_id: ada, token_hash: await hashToken(ADA), name: "cli", created_at: NOW, last_used_at: NOW });
    await ctx.db.insert("devices", { user_id: ada, device_id: "dev-host", label: "host", platform: "linux", is_remote: true, last_seen: NOW, created_at: NOW } as any);
    const ws = `team:${acme}`;
    const priority = (short_id: string, ai_rank: number, fields: Record<string, unknown> = {}) => ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id, title: `Goal ${short_id}`, summary: "", status: "active", refs: [], ai_rank,
      first_seen_at: NOW - 21 * DAY, last_active_at: NOW - DAY, written_at: NOW, created_at: NOW, updated_at: NOW, ...fields,
    });
    const p1 = await priority("pri-1", 1);
    const p2 = await priority("pri-2", 2, { refs: [{ kind: "task", id: "ct-5", by: "pass" }] });
    const adaConv = await ctx.db.insert("conversations", {
      user_id: ada, team_id: acme, agent_type: "claude_code", session_id: "uuid-jx7ada1", short_id: "jx7ada1", title: "Ada's work",
      started_at: NOW, updated_at: NOW, message_count: 3, is_private: false, team_visibility: "full", status: "active", priority_id: p1,
    });
    return { ada, bea, acme, ws, p1, p2, adaConv };
  });
  const get = (id: any): Promise<any> => t.run((ctx: any) => ctx.db.get(id));
  const sessionOf = async (p: Id<"priorities">): Promise<any> => ((s) => (s ? get(s) : null))((await get(p)).session_id);
  const scheduled = (name: string): Promise<any[]> => t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => j.name.includes(name)));
  /** A conversation of Ada's, as a priority session or anything else. */
  const conv = (short_id: string, fields: Record<string, unknown> = {}) => t.run((ctx: any) => ctx.db.insert("conversations", {
    user_id: ids.ada, team_id: ids.acme, agent_type: "claude_code", session_id: `uuid-${short_id}`, short_id, title: short_id,
    started_at: NOW, updated_at: NOW, message_count: 4, is_private: true, team_visibility: "private", status: "active", ...fields,
  })) as Promise<Id<"conversations">>;
  /** Seat a running session on a priority, as if started before. */
  const seat = async (p: Id<"priorities">, short_id: string, fields: Record<string, unknown> = {}) => {
    const c = await conv(short_id, { persistent: true, priority_id: p, priority_set_by: "person", owner_device_id: "dev-host", ...fields });
    await t.run((ctx: any) => ctx.db.patch(p, { session_id: c }));
    return c;
  };
  /** Every conversation and start command there is: what a path that must start nothing leaves as it was. */
  const started = async () => ({
    conversations: ((await t.run((ctx: any) => ctx.db.query("conversations").collect())) as any[]).length,
    commands: ((await t.run((ctx: any) => ctx.db.query("daemon_commands").collect())) as any[]).filter((c) => c.command === "start_session").length,
  });
  const notes = (p: Id<"priorities">): Promise<any[]> => t.run((ctx: any) => ctx.db.query("priority_notes").withIndex("by_priority_created", (q: any) => q.eq("priority_id", p)).collect());
  return { t, ...ids, get, sessionOf, scheduled, conv, seat, started, notes };
}
