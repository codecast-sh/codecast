// The work queue's test world (workQueue.test.ts, workQueueMoves.test.ts): a
// user on a team with the work_queue feature, their machines with a resource
// report each, and helpers to queue, drain and read the starts.
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { enqueueStartSession } from "./lib/startQueue";
import { drainStartQueue } from "./lib/startQueue";
import type { Id } from "./_generated/dataModel";

export const GB = 1024 ** 3;
export const TOKEN = "work-queue-token";

export type MachineSpec = { id: string; roots?: string[]; total?: number; free?: number; pressure?: "normal" | "elevated" | "critical"; estimate?: boolean; online?: boolean; reported?: boolean; reserved?: string };

export const snapshot = (device: string, at: number, m: MachineSpec) => ({
  version: 1 as const, deviceId: device, platform: "darwin", collectionDurationMs: 4, limitations: [], processes: [], groups: [], omittedProcessCount: 0,
  sample: { at, memoryTotal: m.total ?? 64 * GB, memoryAvailable: m.free ?? 32 * GB, memoryAvailableIsEstimate: m.estimate ?? false, load1: 1, logicalCpus: 8, pressure: m.pressure ?? "normal" },
});

export async function world(opts: { flag?: boolean; machines?: MachineSpec[] } = {}) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const machines = opts.machines ?? [{ id: "mac" }];
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ada" } as any);
    const team = await ctx.db.insert("teams", { name: "Union", created_at: now, features: { work_queue: opts.flag !== false, priorities: true } } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: 1 } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "test", created_at: now, last_used_at: now } as any);
    for (const m of machines) {
      await ctx.db.insert("devices", { user_id: user, device_id: m.id, label: m.id, platform: "darwin", last_seen: m.online === false ? now - 3_600_000 : now, local_project_roots: m.roots ?? ["/repo"], ...(m.reserved ? { reserved_for: m.reserved } : {}) } as any);
      if (m.reported !== false) await ctx.db.insert("machine_resources", { user_id: user, device_id: m.id, received_at: now, snapshot: snapshot(m.id, now - 5_000, m), history: [] } as any);
    }
    return { user, team };
  });
  const user = ids.user as Id<"users">;
  const conv = (title: string, extra: Record<string, unknown> = {}) => t.run((ctx) => ctx.db.insert("conversations", {
    user_id: user, agent_type: "claude_code", session_id: `s-${title}`, short_id: title.slice(0, 7), title, project_path: "/repo", git_root: "/repo",
    started_at: now, updated_at: now, message_count: 0, status: "active", ...extra,
  } as any)) as Promise<Id<"conversations">>;
  const start = (id: Id<"conversations">, extra: Record<string, unknown> = {}) =>
    t.run((ctx) => enqueueStartSession(ctx, user, { conversationId: id, agentType: "claude", projectPath: "/repo", gitRoot: "/repo", queueable: true, ...extra } as any));
  const starts = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
    .filter((c: any) => c.command === "start_session")
    .map((c: any) => ({ conversation: JSON.parse(c.args).conversation_id as string, device: c.target_device_id as string | undefined })));
  const row = (id: Id<"conversations">) => t.run((ctx) => ctx.db.get(id)) as Promise<any>;
  const setMachine = (device: string, m: Partial<MachineSpec> & { at?: number }) => t.run(async (ctx) => {
    const r = await ctx.db.query("machine_resources").withIndex("by_user_device", (q) => q.eq("user_id", user).eq("device_id", device)).unique();
    await ctx.db.patch(r!._id, { snapshot: snapshot(device, m.at ?? Date.now() - 5_000, { id: device, ...m }) as any });
  });
  const drain = (at = Date.now()) => t.run(async (ctx) => { await drainStartQueue(ctx, user, at); });
  const priority = (short_id: string, ai_rank: number, workspace = `team:${ids.team}`) => t.run((ctx) => ctx.db.insert("priorities", {
    user_id: user, workspace, short_id, title: short_id, summary: "", status: "active", ai_rank,
    steps: [], first_seen_at: now, last_active_at: now, pass_at: now,
  } as any));
  const asUser = t.withIdentity({ subject: `${user}|session` });
  const startArgs = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
    .filter((c: any) => c.command === "start_session").map((c: any) => JSON.parse(c.args)));
  return { t, user, team: ids.team, now, conv, start, starts, startArgs, row, setMachine, drain, priority, asUser };
}
