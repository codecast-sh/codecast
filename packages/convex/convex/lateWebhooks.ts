// GitHub deliveries whose scheduled job has not come are worked off here (ct-120859). Storing a delivery schedules the
// job that reads it, so when the queue of scheduled jobs stood still on Dec 28 2026, a push to main was unknown for
// over half an hour and no release went out. This cron runs the same processors from its own run, which needs no slot
// in that queue.
//
// Each delivery counts once: a processor takes it in the transaction that marks it processed, so whichever of the job
// and this sweep comes second finds it done. Comments are not taken here, their own sweep reads them
// (githubWebhooks.processCommentWebhooks), nor issues, which issue sync reads again itself. Triggers a delivery sets
// off are scheduled jobs of their own and still wait for the queue.
//
// What came after a delivery may have been worked off before it: its own job failed, or the sweep's try did. The
// processors keep the newer news then (lib/githubNews.ts).
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { countFailedTry, githubProcessorOf, READ_CHARS, READ_ROWS } from "./lib/githubProcessors";
import { releaseWaiting } from "./lib/waitsForPull";
import { keepsOrder } from "./lib/githubNews";
import { jobQueueChecksOn } from "./lib/systemConfigRead";

/** How long a delivery's own job may take to start before the sweep takes it. */
export const LATE_MS = 2 * 60_000;
/** Older ones are left alone: a day-old event is no news, and rows no processor ever finished must not hold the head. */
const TOO_OLD_MS = 24 * 3600_000;
/** Deliveries one pass works off. */
export const LATE_MAX = 20;
/** Batches of CI deliveries one pass folds, 50 each, shared out over the repositories that have some. */
const CI_BATCHES = 10;
/** Comments one pass takes, and how many one mutation does. */
const COMMENTS_MAX = 200;
const COMMENTS_BATCH = 50;
/** Repositories looked at in one query. */
export const CI_REPOSITORIES = 100;

const COMMENTS = new Set(["issue_comment", "pull_request_review_comment"]);

type Late = { id: Id<"github_webhook_events">; event_type: string; action?: string; branch: string };

/** What a delivery is in order with: its repository's branch, or the repository when it names none. */
function branchOf(event: Doc<"github_webhook_events">): string {
  try {
    const p = JSON.parse(event.payload);
    const ref: string = p.pull_request?.head?.ref ?? String(p.ref ?? "").replace("refs/heads/", "");
    return `${p.repository?.full_name ?? ""} ${ref}`;
  } catch {
    return String(event._id);
  }
}

/** Up to `max` late deliveries stored after `after`, oldest first, and where the next look goes on. None while the checks are off. */
export const late = internalQuery({
  // Optional: a sweep begun before this deploy sends neither.
  args: { after: v.optional(v.number()), max: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ events: Late[]; next: number | null }> => {
    if (!(await jobQueueChecksOn(ctx))) return { events: [], next: null };
    const max = args.max ?? LATE_MAX;
    const now = Date.now();
    const events: Late[] = [];
    let rows = 0;
    let chars = 0;
    const queue = ctx.db.query("github_webhook_events").withIndex("by_ci_pending", (q) =>
      q.eq("ci_repository", undefined).eq("processed", false).gt("_creationTime", Math.max(args.after ?? 0, now - TOO_OLD_MS)).lt("_creationTime", now - LATE_MS));
    for await (const e of queue) {
      // Stored before the order was kept: what followed it is not known. An `opened` asks GitHub how things stand.
      const unordered = keepsOrder(e.event_type) && !e.about && e.action !== "opened";
      if (!unordered && !COMMENTS.has(e.event_type) && githubProcessorOf(e.event_type, e.action)) events.push({ id: e._id, event_type: e.event_type, action: e.action, branch: branchOf(e) });
      if (events.length === max || ++rows >= READ_ROWS || (chars += e.payload.length) >= READ_CHARS) return { events, next: e._creationTime };
    }
    return { events, next: null };
  },
});

type LateCi = { repository: string; since: number };

/** The repositories after `after` whose CI deliveries wait, each with its oldest, and where the next look goes on. */
export const lateCi = internalQuery({
  args: { after: v.string() },
  handler: async (ctx, args): Promise<{ ci: LateCi[]; next: string | null }> => {
    if (!(await jobQueueChecksOn(ctx))) return { ci: [], next: null };
    const before = Date.now() - LATE_MS;
    const ci: LateCi[] = [];
    let after = args.after;
    for (let n = 0; n < CI_REPOSITORIES; n++) {
      // One row per repository: the index puts a repository's unprocessed deliveries first, oldest first.
      const first: Doc<"github_webhook_events"> | null = await ctx.db.query("github_webhook_events").withIndex("by_ci_pending", (q) => q.gt("ci_repository", after)).first();
      if (!first?.ci_repository) return { ci, next: null };
      after = first.ci_repository;
      if (!first.processed && first._creationTime < before) ci.push({ repository: after, since: first._creationTime });
    }
    return { ci, next: after };
  },
});

/** The next page of what waited for a pull request (lib/waitsForPull.ts). */
export const release = internalMutation({
  args: { repository: v.string(), number: v.number() },
  handler: async (ctx, args): Promise<null> => {
    await releaseWaiting(ctx, args.repository, args.number);
    return null;
  },
});

/** The comments' sweep: its look goes on past deliveries that are not its own, which can stay in the queue for days. */
export const comments = internalAction({
  args: {},
  handler: async (ctx): Promise<{ handled: number }> => {
    let handled = 0;
    for (let after: number | null = 0; after !== null && handled < COMMENTS_MAX; ) {
      const page: { handled: number; next: number | null } = await ctx.runMutation(internal.githubWebhooks.processCommentWebhooks, { limit: COMMENTS_BATCH, after });
      handled += page.handled;
      after = page.next;
    }
    return { handled };
  },
});

export const failed = internalMutation({
  args: { event_id: v.id("github_webhook_events"), error: v.string() },
  handler: async (ctx, args): Promise<null> => {
    const event = await ctx.db.get(args.event_id);
    if (event && !event.processed) await countFailedTry(ctx, event, args.error);
    return null;
  },
});

export const sweep = internalAction({
  args: {},
  handler: async (ctx): Promise<{ events: number; ci: number }> => {
    // Deliveries left alone here stay in the queue, so the look goes on past them, however many they are.
    const events: Late[] = [];
    for (let after: number | null = 0; after !== null && events.length < LATE_MAX; ) {
      const page: { events: Late[]; next: number | null } = await ctx.runQuery(internal.lateWebhooks.late, { after, max: LATE_MAX - events.length });
      events.push(...page.events);
      after = page.next;
    }
    // One after the other, oldest first. When one fails, what came after it on its branch waits for the next pass.
    const held = new Set<string>();
    let done = 0;
    for (const e of events) {
      if (held.has(e.branch)) continue;
      const p = githubProcessorOf(e.event_type, e.action)!;
      try {
        if (p.run === "action") await ctx.runAction(p.fn, { event_id: e.id });
        // A large push says there is more of it: its pages are run here, one after the other.
        else if (e.event_type === "push") while ((await ctx.runMutation(p.fn, { event_id: e.id, inline: true }))?.more);
        else await ctx.runMutation(p.fn, { event_id: e.id });
        done++;
      } catch (err) {
        held.add(e.branch);
        await ctx.runMutation(internal.lateWebhooks.failed, { event_id: e.id, error: (err instanceof Error ? err.message : String(err)).slice(0, 300) });
      }
    }
    // Every repository is looked at, and the one that has waited longest goes first, so none is passed over for good.
    const waiting: LateCi[] = [];
    for (let after: string | null = ""; after !== null; ) {
      const page: { ci: LateCi[]; next: string | null } = await ctx.runQuery(internal.lateWebhooks.lateCi, { after });
      waiting.push(...page.ci);
      after = page.next;
    }
    let folded = 0;
    let open = waiting.sort((a, b) => a.since - b.since).map((w) => w.repository);
    for (let left = CI_BATCHES; left > 0 && open.length; ) {
      const more: string[] = [];
      for (const repository of open) {
        if (left <= 0) break;
        try {
          const r: { events: number } = await ctx.runMutation(internal.githubWebhooks.drainCiEvents, { repository, once: true });
          left--;
          folded += r.events;
          if (r.events) more.push(repository);
        } catch (err) {
          console.error(`late webhooks: CI of ${repository}: ${err instanceof Error ? err.message : err}`);
        }
      }
      open = more;
    }
    return { events: done, ci: folded };
  },
});
