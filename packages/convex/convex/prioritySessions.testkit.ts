// The world the priority-session suites share (prioritySessions*.test.ts): two
// teammates, a priority Ada owns, her session and an always-on host.
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import type { Id } from "./_generated/dataModel";

export const pri = (api as any).priorities;
export const ADA = "cc_test_prisess_ada";
export const BEA = "cc_test_prisess_bea";
export const NOW = Date.now();
export const DAY = 86_400_000;

/**
 * Ada (priority_sessions on) and Bea share team Acme (priorities on). Ada owns
 * pri-1 (active, with a team-listed session on it, so Bea can read it) and an
 * always-on Linux host; she typed in her session jx7ada1. Bea has her own session.
 */
export async function world(opts: { flag?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const ada = await ctx.db.insert("users", { name: "Ada", ...(opts.flag === false ? {} : { experiments: ["priority_sessions"] }) });
    const bea = await ctx.db.insert("users", { name: "Bea" });
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, features: { priorities: true } });
    for (const u of [ada, bea]) await ctx.db.insert("team_memberships", { user_id: u, team_id: acme, role: "member", joined_at: 1 });
    for (const [u, token] of [[ada, ADA], [bea, BEA]] as const) {
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(token), name: "cli", created_at: NOW, last_used_at: NOW });
    }
    await ctx.db.insert("devices", { user_id: ada, device_id: "dev-host", label: "host", platform: "linux", is_remote: true, last_seen: NOW, created_at: NOW } as any);
    const ws = `team:${acme}`;
    const p1 = await ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id: "pri-1", title: "Ship the beta", summary: "", status: "active", refs: [], ai_rank: 1,
      first_seen_at: NOW - 10 * DAY, last_active_at: NOW - DAY, written_at: NOW, created_at: NOW, updated_at: NOW,
    });
    const conv = (user_id: Id<"users">, short_id: string, fields: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id, team_id: acme, agent_type: "claude_code", session_id: `uuid-${short_id}`, short_id, title: `Session ${short_id}`,
      started_at: NOW, updated_at: NOW, message_count: 3, is_private: false, team_visibility: "full", status: "active", ...fields,
    });
    const adaConv = await conv(ada, "jx7ada1", { priority_id: p1 });
    const beaConv = await conv(bea, "jx7bea1");
    const message_id = await ctx.db.insert("messages", { conversation_id: adaConv, role: "user", content: "x", timestamp: NOW - 60_000, nav_prompt: true });
    await ctx.db.insert("user_sends", { user_id: ada, team_id: acme, conversation_id: adaConv, message_id, timestamp: NOW - 60_000, words: 6, text: "beta is done when ten people use it", clipped: false });
    return { ada, bea, acme, ws, p1, adaConv, beaConv };
  });
  const row = (): Promise<any> => t.run((ctx: any) => ctx.db.get(ids.p1));
  const notes = (): Promise<any[]> => t.run((ctx: any) => ctx.db.query("priority_notes").collect());
  const pendingTo = (c: Id<"conversations">): Promise<any[]> => t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), c)).collect());
  const tell = (token: string, args: Record<string, unknown>): Promise<any> => t.mutation(pri.cliTell, { api_token: token, short_id: "pri-1", text: "ten people is the bar", conversation_id: "uuid-jx7ada1", ...args });
  /** A running session of pri-1, as if one were spawned before. */
  const seatSession = async (fields: Record<string, unknown> = {}) => t.run(async (ctx: any) => {
    const c = await ctx.db.insert("conversations", {
      user_id: ids.ada, team_id: ids.acme, agent_type: "claude_code", session_id: "uuid-jx7pri1", short_id: "jx7pri1", title: "pri-1",
      started_at: NOW, updated_at: NOW, message_count: 3, is_private: true, team_visibility: "private", status: "active", persistent: true,
      priority_id: ids.p1, priority_set_by: "person", owner_device_id: "dev-host", ...fields,
    });
    await ctx.db.patch(ids.p1, { session_id: c });
    return c as Id<"conversations">;
  });
  return { t, ...ids, row, notes, pendingTo, tell, seatSession };
}
