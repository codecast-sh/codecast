// After the model provider refused every call for a while (Anthropic out of
// credit, Dec 20 2026), sessions created in that window carry no generated
// title and the ones that settled carry no summary verdict. An active session
// heals itself on its next message batch (titleSchedule's no-subtitle
// self-heal); a quiet one never does. An older session that settled in the
// window misses its verdict too, and that verdict is the only thing that
// catches a "done" whose last words ask the person something, so nobody was
// told. Two sweeps ask again, by hand once a provider answers, each over every
// session created since `since` and then every older one active since:
//
//   packages/convex/run.sh modelOutageBackfill:titles '{"since": 1797796260000}'                  # dry run: counts the whole window
//   packages/convex/run.sh modelOutageBackfill:titles '{"since": 1797796260000, "dry_run": false}' # asks, and alerts nobody
//   packages/convex/run.sh modelOutageBackfill:checks '{"since": 1797796260000}'                  # dry run: one step
//   packages/convex/run.sh modelOutageBackfill:checks '{"since": 1797796260000, "dry_run": false}' # schedules, pages itself
//
// `titles` writes titles and nothing else: the priority classifier, which a
// first title usually starts, is left out, so nobody's allowance for the day's
// own sessions is spent on old ones. It adds up what its calls cost and stops
// short of `cap_usd` ($5 unless named). It returns its totals; a run too long
// for one action goes on in the next, and each logs the total so far under
// "modelOutageBackfill titles", a dry run's included. A page that cannot be read
// ends it as "failed" with that total: run it again with the total as `so_far`,
// so the cap still covers both.
//
// `checks` can ring people and wake the agents that own a session. Its dry run
// counts one step of the walk: a page of the new sessions first, then a page of
// one person's older ones at a time. Zero counts with a `next` mean nothing in
// that step, not nothing to do: the following step is `since` plus the latest
// `next`'s fields alone, until it comes back null.
//
// Idempotent: a session with a title pass behind it (a subtitle) is skipped,
// and the settle classifier spends nothing when its verdict is current.
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery, type QueryCtx } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { CHEAP_MODEL } from "./lib/anthropic";
import { worstCaseCost } from "./lib/teamBudget";
import { vendorRefusalFor } from "./lib/vendorGuard";
import type { TitlePass } from "./titleGeneration";

const PAGE = 200;
/** Model calls a second this sweep schedules, kept well under the account's rate limit. */
const PER_SECOND = 4;
/** Users one pass looks through for the next one with activity in the window. */
const USERS = 100;
/** Titles asked for at once. */
const TITLES_AT_ONCE = 8;
/** An action hands over to the next after this long, checked between groups, well inside Convex's ten minutes. */
const TITLES_RUN_MS = 4 * 60_000;
export const TITLES_CAP_USD = 5;
/** The most one title can cost: a prompt far above titleRequest's own limits, and every output token. */
export const TITLE_WORST_USD = worstCaseCost(CHEAP_MODEL, 40_000, 400);
/** This many groups in a row with no answer mean the provider is refusing again. */
const REFUSED_GROUPS = 3;

export function needsTitle(conv: Pick<Doc<"conversations">, "subtitle" | "title_is_custom" | "skip_title_generation" | "message_count">): boolean {
  return conv.subtitle === undefined && !conv.title_is_custom && !conv.skip_title_generation && (conv.message_count ?? 0) >= 2;
}

export function needsSettle(conv: Pick<Doc<"conversations">, "settle_verdict_at" | "updated_at" | "message_count" | "is_subagent" | "is_workflow_sub" | "inbox_adopted_at">): boolean {
  // classifySettle refuses a nested row; leaving it out here keeps it from taking a slot in the stagger.
  if ((conv.is_subagent || conv.is_workflow_sub) && !conv.inbox_adopted_at) return false;
  return (conv.message_count ?? 0) > 0 && !(conv.settle_verdict_at && conv.settle_verdict_at >= conv.updated_at);
}

/** The next user, by creation time after `after`, with a session active since `since`; `next` is where to look on when this batch holds none. */
async function nextActiveUser(ctx: QueryCtx, since: number, after: number): Promise<{ user_id: Id<"users"> | null; next: number | null }> {
  const users = await ctx.db.query("users").withIndex("by_creation_time", (q) => q.gt("_creationTime", after)).take(USERS);
  for (const user of users) {
    const active = await ctx.db
      .query("conversations")
      .withIndex("by_user_updated", (q) => q.eq("user_id", user._id).gte("updated_at", since))
      .first();
    if (active) return { user_id: user._id, next: user._creationTime };
  }
  return { user_id: null, next: users.length === USERS ? users[users.length - 1]._creationTime : null };
}

/** The arguments that take the walk on from where a pass ended. */
type Step = { active?: boolean; after_user?: number; user_id?: Id<"users">; cursor?: string | null };

const stepArgs = {
  cursor: v.optional(v.union(v.string(), v.null())),
  /** The second walk: sessions created before `since` and active after it, one user at a time. */
  active: v.optional(v.boolean()),
  /** In that walk, the creation time of the last user reached: `user_id` when it is set. */
  after_user: v.optional(v.number()),
  /** The user `cursor` pages through, held so one becoming active mid-walk cannot take the cursor. */
  user_id: v.optional(v.id("users")),
};

/** One step of the walk both sweeps take: its sessions, how many rows it read, and where to go next (null at the end). */
async function walkStep(ctx: QueryCtx, since: number, step: Step): Promise<{ rows: Doc<"conversations">[]; scanned: number; next: Step | null }> {
  const after = step.after_user ?? 0;
  const at = !step.active ? null : step.user_id ? { user_id: step.user_id, next: after } : await nextActiveUser(ctx, since, after);
  const userId = at?.user_id;
  const query = ctx.db.query("conversations");
  const page = at && !userId
    ? { page: [], isDone: true, continueCursor: null }
    : await (userId
        ? query.withIndex("by_user_updated", (q) => q.eq("user_id", userId).gte("updated_at", since))
        : query.withIndex("by_creation_time", (q) => q.gte("_creationTime", since))
      ).paginate({ cursor: step.cursor ?? null, numItems: PAGE });
  // This list's next page, then the older sessions' first user, then each
  // user after that.
  const next: Step | null = !page.isDone
    ? at && userId
      ? { active: true, after_user: at.next ?? after, user_id: userId, cursor: page.continueCursor }
      : { cursor: page.continueCursor }
    : !at
      ? { active: true }
      : at.next !== null
        ? { active: true, after_user: at.next }
        : null;
  // A session created in the window is the first walk's.
  const rows = step.active ? page.page.filter((c) => c._creationTime < since) : page.page;
  return { rows, scanned: page.page.length, next };
}

export const checks = internalMutation({
  args: {
    since: v.number(),
    dry_run: v.optional(v.boolean()),
    /** Checks already scheduled by earlier pages, so the stagger continues across pages. */
    offset: v.optional(v.number()),
    ...stepArgs,
  },
  handler: async (ctx, { since, dry_run, offset: start, ...step }): Promise<{ scanned: number; settles: number; next: Step | null }> => {
    const dryRun = dry_run !== false;
    const { rows, scanned, next } = await walkStep(ctx, since, step);
    const due = rows.filter(needsSettle);
    // A dry run reads one step and reports; the real run walks the window.
    if (!dryRun) {
      let offset = start ?? 0;
      for (const conv of due) await ctx.scheduler.runAfter((offset++ / PER_SECOND) * 1000, internal.idleSummary.classifySettle, { conversation_id: conv._id });
      if (next) await ctx.scheduler.runAfter(0, internal.modelOutageBackfill.checks, { since, dry_run: false, offset, ...next });
    }
    return { scanned, settles: due.length, next };
  },
});

/** One step's sessions that need a title. A read: a page holds rows people are working in, and a write to them could conflict and end the sweep. */
export const titlesDue = internalQuery({
  args: { since: v.number(), ...stepArgs },
  handler: async (ctx, { since, ...step }): Promise<{ ids: Id<"conversations">[]; scanned: number; next: Step | null }> => {
    const { rows, scanned, next } = await walkStep(ctx, since, step);
    return { ids: rows.filter(needsTitle).map((c) => c._id), scanned, next };
  },
});

const totals = v.object({ scanned: v.number(), due: v.number(), answered: v.number(), unanswered: v.number(), cost_usd: v.number() });
type Totals = typeof totals.type;
type TitlesResult = Totals & { ended: "done" | "cap" | "refused" | "failed" | "continues" };

export const titles = internalAction({
  args: { since: v.number(), dry_run: v.optional(v.boolean()), cap_usd: v.optional(v.number()), so_far: v.optional(totals), pending: v.optional(v.array(v.id("conversations"))), last: v.optional(v.boolean()), ...stepArgs },
  handler: async (ctx, { since, dry_run, cap_usd, so_far, pending, last, ...first }): Promise<TitlesResult> => {
    const dryRun = dry_run !== false;
    const cap = cap_usd ?? TITLES_CAP_USD;
    const started = Date.now();
    const t: Totals = so_far ?? { scanned: 0, due: 0, answered: 0, unanswered: 0, cost_usd: 0 };
    const end = (ended: TitlesResult["ended"]): TitlesResult => {
      console.log(`modelOutageBackfill titles${dryRun ? " (dry run)" : ""} ${ended}: ${JSON.stringify(t)}`);
      return { ...t, ended };
    };
    // `queue` holds the sessions a page found and nobody has asked about yet; `step` is where the walk goes once it is empty.
    let queue: Id<"conversations">[] = pending ?? [];
    let step: Step | null = last ? null : first;
    let refused = 0;
    while (queue.length || step) {
      if (Date.now() - started > TITLES_RUN_MS) {
        await ctx.scheduler.runAfter(0, internal.modelOutageBackfill.titles, { since, dry_run: dryRun, cap_usd: cap, so_far: t, pending: queue, ...(step ?? { last: true }) });
        return end("continues");
      }
      if (!queue.length) {
        let page: { ids: Id<"conversations">[]; scanned: number; next: Step | null };
        try {
          page = await ctx.runQuery(internal.modelOutageBackfill.titlesDue, { since, ...step });
        } catch (error) {
          console.error("modelOutageBackfill titles: a page failed:", error);
          return end("failed");
        }
        t.scanned += page.scanned;
        t.due += page.ids.length;
        step = page.next;
        if (!dryRun) queue = page.ids;
        continue;
      }
      const ids = queue.slice(0, TITLES_AT_ONCE);
      if (t.cost_usd + ids.length * TITLE_WORST_USD > cap) return end("cap");
      queue = queue.slice(TITLES_AT_ONCE);
      // A pass that throws costs its own title and no other. What it spent is
      // unknown, so it counts at the worst.
      const passes = await Promise.all(ids.map(async (conversation_id): Promise<TitlePass & { threw?: true }> => {
        try {
          const pass: TitlePass = await ctx.runAction(internal.titleGeneration.generateTitle, { conversation_id, skip_classifier: true });
          // Our own refusal to send a regulated team's content is not the provider's: nothing was asked.
          if (pass.answered === false && (await vendorRefusalFor(ctx, { conversationId: conversation_id }, "anthropic"))) pass.answered = null;
          return pass;
        } catch (error) {
          console.error(`modelOutageBackfill titles: ${conversation_id} failed:`, error);
          return { cost_usd: TITLE_WORST_USD, answered: false, threw: true };
        }
      }));
      for (const pass of passes) {
        t.cost_usd += pass.cost_usd;
        if (pass.answered) t.answered++;
        else if (pass.answered === false) t.unanswered++;
      }
      if (passes.some((pass) => pass.answered)) refused = 0;
      else if (passes.some((pass) => pass.answered === false && !pass.threw)) refused++;
      if (refused >= REFUSED_GROUPS) return end("refused");
    }
    return end("done");
  },
});
