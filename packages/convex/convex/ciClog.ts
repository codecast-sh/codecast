// A repository whose changes wait too long for a test machine asks a person to scale up: one card, held by the team's
// infrastructure role and asked of the person that role works for. Every minute (metrics.pollDue) each CI pool is read:
//  - a repository that lands through a queue of its own goes by what its runner reports of it (`/cli/ci/queue`): the
//    oldest approved change still off the branch is late after QUEUE_LATE_MS. Its requests (ci_leases) say nothing of
//    waiting: such a runner leaves most of them unserved on purpose, union-mobile's 256 of them for days.
//  - any other: the oldest landing no machine has taken is late after MACHINE_LATE_MS; a free machine takes one within 30 seconds.
// It is a shortage only while the machines are full, by the runner's own count where it reports one. Late with machines
// to spare is a fault, and more machines would not cure it, so no card is posted; with no run in progress at all
// ciUnclaimed.ts tells the roles.
//
// One card per shortage. It is withdrawn once the pool was seen clear for CLEAR_MS on end; a runner that stopped
// reporting is not seen clear. The next card waits QUIET_MS after a person's answer and RETURN_MS after a withdrawal.
import { v } from "convex/values";
import { internalMutation, mutation } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { claimableSince, waitingOn } from "./lib/ciWaiting";
import { liveRoleByHandle } from "./lib/orgAccess";
import { reachableRole } from "./pendingMessages";
import { askCore, withdrawCore } from "./sessionDecisions";
import { runnerOf } from "./ciLeases";
import { poolOf } from "./lib/ciRunner";

const MIN = 60_000;
/** A batch waits for the one before it, which takes 6 to 9 minutes on enough machines and about 20 on one. */
export const MACHINE_LATE_MS = 15 * MIN;
/** An approved change lands within about 15 minutes when nothing ahead of it fails; one more batch is the slack. */
export const QUEUE_LATE_MS = 25 * MIN;
export const CLEAR_MS = 10 * MIN;
export const QUIET_MS = 6 * 60 * MIN;
export const RETURN_MS = 60 * MIN;
/** A report older than this says nothing: its runner reports every minute. */
export const REPORT_STALE_MS = 5 * MIN;
const LANE = "linux" as const;

const minutes = (ms: number) => `${Math.round(ms / MIN)} minutes`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What the repository's runner says of its queue: how many approved changes wait, since when the oldest does, and how many of its machines run tests. */
export const reportQueue = mutation({
  args: { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")), repository: v.string(), waiting: v.number(), oldest_at: v.optional(v.number()), machines: v.number(), busy: v.number() },
  handler: async (ctx, args) => {
    const { team, repository } = await runnerOf(ctx, args);
    const pool = await poolOf(ctx, team, repository);
    if (!pool) throw new Error(`${repository} has no CI pool in this team.`);
    const { waiting, oldest_at, machines, busy } = args;
    await ctx.db.patch(pool._id, { queue: { waiting, ...(oldest_at !== undefined ? { oldest_at } : {}), machines, busy, at: Date.now() } });
    return { reported: true };
  },
});

/** What is late: approved changes of a queue the runner keeps, or test runs no machine took. */
type Shortage = { late_ms: number; count: number; running: number; machines?: number };
/** `clear`: seen with nothing late. `unknown`: late for another reason than machines, or the runner went silent. */
type Reading = Shortage | "clear" | "unknown";

async function read(ctx: any, pool: Doc<"ci_pools">, now: number): Promise<Reading> {
  const { landings, live } = await waitingOn(ctx, { workspace: pool.workspace, repository: pool.repository, lane: LANE }, now);
  const queue = pool.queue;
  if (queue && now - queue.at >= REPORT_STALE_MS) return "unknown";
  const since = queue ? (queue.waiting ? queue.oldest_at : undefined) : landings.length ? Math.min(...landings.map(claimableSince)) : undefined;
  const late_ms = since === undefined ? 0 : now - since;
  if (late_ms < (queue ? QUEUE_LATE_MS : MACHINE_LATE_MS)) return "clear";
  if (!live.length || (queue && queue.busy < queue.machines)) return "unknown";
  return { late_ms, count: queue ? queue.waiting : landings.length, running: live.length, ...(queue ? { machines: queue.machines } : {}) };
}

export function cardWords(repository: string, s: Shortage): { question: string; context_md: string; options: Array<{ label: string; description: string }> } {
  const name = repository.split("/")[1] ?? repository;
  const waits = s.machines
    ? `${plural(s.count, "approved change")} not live yet, the oldest approved ${minutes(s.late_ms)} ago`
    : `${plural(s.count, "test run")} waiting for a free machine, the longest for ${minutes(s.late_ms)}`;
  return {
    question: `Changes to ${name} are backed up: add test machines?`,
    context_md: [
      `**What happened:** ${waits}.`,
      `**Why:** every change is tested before it goes live, and ${s.machines ? `all ${plural(s.machines, "test machine")} are busy` : "no free machine has taken the waiting one"} (${plural(s.running, "test run")} in progress).`,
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
  const seen = await read(ctx, pool, now);
  const card: Doc<"session_decisions"> | null = clog ? await ctx.db.get(clog.card_id) : null;
  if (card?.status === "pending") {
    const { clear_since, ...rest } = clog!;
    if (seen !== "clear") {
      if (clear_since !== undefined) await ctx.db.patch(pool._id, { clog: rest });
      return null;
    }
    if (clear_since === undefined) await ctx.db.patch(pool._id, { clog: { ...rest, clear_since: now } });
    if (now - (clear_since ?? now) < CLEAR_MS) return null;
    await withdrawCore(ctx, card as any, now, undefined, "The queue has been clear for 10 minutes.");
    return "cleared";
  }
  if (typeof seen === "string") return null;
  if (card && now - (card.resolved_at ?? clog!.asked_at) < (card.status === "withdrawn" ? RETURN_MS : QUIET_MS)) return null;
  const infra = await liveRoleByHandle(ctx, { team_id: pool.team_id }, "infra");
  const standing = infra ? (await reachableRole(ctx, infra._id))?.standing : null;
  if (!standing) {
    console.error(`ci clog: changes to ${pool.repository} are late for want of machines, and the team has no @infra session to ask from`);
    return null;
  }
  const asked = await askCore(ctx, { userId: standing.user_id }, { session_id: String(standing._id), ...cardWords(pool.repository, seen), to: [String(infra.host_user_id)], category: "limit", blocking: true, distinct: true });
  if (asked?.error) {
    console.error(`ci clog: no card for ${pool.repository}: ${asked.error}`);
    return null;
  }
  await ctx.db.patch(pool._id, { clog: { card_id: asked.id as Id<"session_decisions">, asked_at: now } });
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
