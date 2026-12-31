// The four scheduled deletes that keep their old rows while RECORDS_KEPT is on
// (lib/recordsKept.ts), and what each deletes once it is off.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { deleteOldCapabilityEvents } from "./capabilityBindings";
import { pruneOldEvents } from "./conversationEvents";
import { pruneOldCalls } from "./mcpGateway";
import { pruneOldViews } from "./sessionViews";

const DAY = 24 * 60 * 60 * 1000;
/** A full batch and one more, so a job that deletes also asks for its next batch. */
const OLD = 501;

type Job = {
  name: string;
  table: string;
  days: number;
  scheduled: any;
  run: (ctx: any, kept: boolean) => Promise<unknown>;
  row: (ids: { user: any; conv: any; server: any }, at: number) => Record<string, unknown>;
  /** What a run answers when it deletes nothing, and when it deletes what it can. */
  none: unknown;
  first: unknown;
  /** Old rows left for the next batch. */
  left: number;
};

const JOBS: Job[] = [
  {
    name: "capabilityBindings:sweepCapabilityEvents", table: "capability_events", days: 90, scheduled: internal.capabilities.sweepCapabilityEvents,
    run: deleteOldCapabilityEvents, row: ({ user }, at) => ({ user_id: user, kind: "bind", actor_user_id: user, created_at: at }),
    none: { deleted: 0 }, first: { deleted: OLD }, left: 0,
  },
  {
    name: "conversationEvents:prune", table: "conversation_events", days: 60, scheduled: internal.conversationEvents.prune,
    run: pruneOldEvents, row: ({ conv }, at) => ({ conversation_id: String(conv), kind: "lifecycle", ts: at }),
    none: 0, first: 500, left: 1,
  },
  {
    name: "mcpGateway:prune", table: "mcp_calls", days: 30, scheduled: internal.mcpGateway.prune,
    run: pruneOldCalls, row: ({ user, server }, at) => ({ workspace: `user:${user}`, server_id: server, server_name: "s", tool: "t", user_id: user, via: "token", status: "ok", ms: 1, bytes: 1, arg_bytes: 0, created_at: at }),
    none: 0, first: 500, left: 1,
  },
  {
    name: "sessionViews:prune", table: "session_views", days: 120, scheduled: internal.sessionViews.prune,
    run: pruneOldViews, row: ({ user, conv }, at) => ({ user_id: user, surface: "web", client_id: "c", conversation_id: conv, since: at, seen_at: at, until: at + 1 }),
    none: 0, first: 500, left: 1,
  },
];

async function seed(job: Job) {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx: any) => {
    const user = await ctx.db.insert("users", { name: "Me" });
    const conv = await ctx.db.insert("conversations", { user_id: user, session_id: "s", agent_type: "claude_code", started_at: 1, updated_at: 1, message_count: 0, status: "active" });
    const server = await ctx.db.insert("mcp_servers", { workspace: `user:${user}`, short_id: "ms-1", name: "s", url: "https://example.com", created_by: user, created_at: 1, updated_by: user, updated_at: 1 });
    const edge = Date.now() - job.days * DAY;
    for (let i = 0; i < OLD; i++) await ctx.db.insert(job.table, job.row({ user, conv, server }, edge - DAY - i));
    await ctx.db.insert(job.table, job.row({ user, conv, server }, edge + DAY));
  });
  const rows = () => t.run(async (ctx: any) => (await ctx.db.query(job.table).collect()).length);
  const followUps = () => t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.name.endsWith(job.name)).length);
  return { t, rows, followUps };
}

for (const job of JOBS) {
  test(`${job.name} as scheduled keeps every old row and asks for no further run`, async () => {
    const { t, rows, followUps } = await seed(job);
    expect(await t.mutation(job.scheduled, {})).toEqual(job.none as any);
    expect(await rows()).toBe(OLD + 1);
    expect(await followUps()).toBe(0);
  });

  test(`${job.name} with the constant off deletes the old rows and keeps the newer one`, async () => {
    const { t, rows, followUps } = await seed(job);
    expect(await t.run((ctx: any) => job.run(ctx, false))).toEqual(job.first as any);
    expect(await rows()).toBe(job.left + 1);
    expect(await followUps()).toBe(job.left ? 1 : 0);
  });
}
