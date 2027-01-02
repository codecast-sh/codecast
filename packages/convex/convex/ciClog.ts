// A repository whose changes wait too long for a test machine asks a person to scale up: one card, held by the team's
// infrastructure role and asked of the person that role works for. Every minute (metrics.pollDue) each CI pool is read:
//  - the oldest landing no machine has taken (ci_leases), late after MACHINE_LATE_MS;
//  - the oldest approved change still off the branch, which the runner reports for a repository that lands through a
//    queue of its own (`/cli/ci/queue`), late after QUEUE_LATE_MS: a batch's wait alone hides the changes behind it.
// Late with every machine at work is a shortage, and a person's to settle. Late with no run in progress is a fault, which
// ciUnclaimed.ts tells the roles; more machines would not cure it, so no card is posted.
//
// One card per shortage: it is withdrawn once nothing has been late for CLEAR_MS, and after an answer or a withdrawal the
// next waits QUIET_MS.
import { v } from "convex/values";
import { internalMutation, mutation } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { claimableSince, waitingOn } from "./lib/ciWaiting";
import { liveRoleByHandle } from "./lib/orgAccess";
import { reachableRole } from "./pendingMessages";
import { askCore, withdrawCore } from "./sessionDecisions";
import { runnerOf } from "./ciLeases";

const MIN = 60_000;
/** A batch waits for the one before it, which takes 6 to 9 minutes on enough machines and about 20 on one. */
export const MACHINE_LATE_MS = 15 * MIN;
/** An approved change lands within about 15 minutes when nothing ahead of it fails; one more batch is the slack. */
export const QUEUE_LATE_MS = 25 * MIN;
export const CLEAR_MS = 10 * MIN;
export const QUIET_MS = 6 * 60 * MIN;
/** A report older than this says nothing: its runner reports every minute. */
export const REPORT_STALE_MS = 5 * MIN;
const LANE = "linux" as const;

const minutes = (ms: number) => `${Math.round(ms / MIN)} minutes`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What the repository's runner says of its queue: how many approved changes wait, since when the oldest does, and its machines. */
export const reportQueue = mutation({
  args: { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")), repository: v.string(), waiting: v.number(), oldest_at: v.optional(v.number()), machines: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const { team, repository } = await runnerOf(ctx, args);
    const pools = await ctx.db.query("ci_pools").withIndex("by_repository", (q) => q.eq("repository", repository)).take(20);
    const pool = pools.find((p) => p.team_id === team);
    if (!pool) throw new Error(`${repository} has no CI pool in this team.`);
    const { waiting, oldest_at, machines } = args;
    await ctx.db.patch(pool._id, { queue: { waiting, ...(oldest_at !== undefined ? { oldest_at } : {}), ...(machines !== undefined ? { machines } : {}), at: Date.now() } });
    return { reported: true };
  },
});

type Shortage = { machine_ms: number; queue_ms: number; batches: number; changes: number; running: number; machines?: number };

/** How late the pool runs for want of machines, or null when nothing is late or no machine is at work. */
async function shortageOf(ctx: any, pool: Doc<"ci_pools">, now: number): Promise<Shortage | null> {
  const { landings, live } = await waitingOn(ctx, { workspace: pool.workspace, repository: pool.repository, lane: LANE }, now);
  if (!live.length) return null;
  const queue = pool.queue && now - pool.queue.at < REPORT_STALE_MS ? pool.queue : undefined;
  const machine_ms = landings.length ? now - Math.min(...landings.map(claimableSince)) : 0;
  const queue_ms = queue?.waiting && queue.oldest_at !== undefined ? now - queue.oldest_at : 0;
  if (machine_ms < MACHINE_LATE_MS && queue_ms < QUEUE_LATE_MS) return null;
  return { machine_ms, queue_ms, batches: landings.length, changes: queue?.waiting ?? 0, running: live.length, ...(queue?.machines ? { machines: queue.machines } : {}) };
}

export function cardWords(repository: string, s: Shortage): { question: string; context_md: string; options: Array<{ label: string; description: string }> } {
  const name = repository.split("/")[1] ?? repository;
  const waits = [
    s.queue_ms >= QUEUE_LATE_MS ? `${plural(s.changes, "approved change")} not live yet, the oldest approved ${minutes(s.queue_ms)} ago` : null,
    s.batches ? `${plural(s.batches, "test run")} waiting for a free machine, the longest for ${minutes(s.machine_ms)}` : null,
  ].filter(Boolean);
  return {
    question: `Changes to ${name} are backed up: add test machines?`,
    context_md: [
      `**What happened:** ${waits.join("; ")}.`,
      `**Why:** every change is tested before it goes live, and ${s.machines ? `all ${s.machines} test machines are` : "the test machines are"} busy (${plural(s.running, "test run")} in progress).`,
      "**If you add machines:** more changes are tested at once. The session that runs the machines adds them and tells you the monthly cost first if it passes what you already approved.",
      "**If you do nothing:** the changes still go live, later. This card closes by itself once the queue has been clear for 10 minutes.",
    ].join("\n\n"),
    options: [
      { label: "Add machines", description: "The infrastructure session adds test machines now, within what you approved for spending" },
      { label: "Not now", description: "Nothing is added; you are asked again in 6 hours if changes are still backed up" },
    ],
  };
}

async function checkPool(ctx: any, pool: Doc<"ci_pools">, now: number): Promise<"asked" | "cleared" | null> {
  const clog = pool.clog;
  const shortage = await shortageOf(ctx, pool, now);
  const card: Doc<"session_decisions"> | null = clog ? await ctx.db.get(clog.card_id) : null;
  if (!shortage) {
    if (card?.status !== "pending" || now - clog!.late_at < CLEAR_MS) return null;
    await withdrawCore(ctx, card as any, now, undefined, "The queue has been clear for 10 minutes.");
    return "cleared";
  }
  if (card?.status === "pending") {
    await ctx.db.patch(pool._id, { clog: { ...clog!, late_at: now } });
    return null;
  }
  if (card && now - (card.resolved_at ?? clog!.asked_at) < QUIET_MS) return null;
  const infra = await liveRoleByHandle(ctx, { team_id: pool.team_id }, "infra");
  const standing = infra ? (await reachableRole(ctx, infra._id))?.standing : null;
  if (!standing) {
    console.error(`ci clog: changes to ${pool.repository} are late for want of machines, and the team has no @infra session to ask from`);
    return null;
  }
  const asked = await askCore(ctx, { userId: standing.user_id }, { session_id: String(standing._id), ...cardWords(pool.repository, shortage), to: [String(infra.host_user_id)], category: "limit", blocking: true, distinct: true });
  if (asked?.error) {
    console.error(`ci clog: no card for ${pool.repository}: ${asked.error}`);
    return null;
  }
  await ctx.db.patch(pool._id, { clog: { card_id: asked.id as Id<"session_decisions">, asked_at: now, late_at: now } });
  return "asked";
}

export const check = internalMutation({
  args: {},
  handler: async (ctx): Promise<Array<"asked" | "cleared" | null>> => {
    const now = Date.now();
    const out: Array<"asked" | "cleared" | null> = [];
    for (const pool of await ctx.db.query("ci_pools").take(200)) out.push(pool.team_id ? await checkPool(ctx, pool, now) : null);
    return out;
  },
});
