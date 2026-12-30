// The look `cast publish set - --team` takes before it closes a list (lib/pagesShown).
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalQuery, internalMutation } from "./functions";
import { decisionPageSlugs, PAGE_REFERENCE_INDEX, PAGE_REFERENCE_BATCH, PAGE_REFERENCE_DELAY, syncDecisionPageReferences } from "./lib/decisionPageReferences";
import { readShown, SHOWN_BATCH, SHOWN_PAGES, type ShownAt } from "./lib/pagesShown";

/** One stretch of the look for this account's pages that another decision shows (lib/pagesShown). */
export const stretch = internalQuery({
  args: { user_id: v.id("users"), slugs: v.array(v.string()), limit: v.number(), at: v.object({ team: v.union(v.id("teams"), v.null()), status: v.number(), cursor: v.union(v.string(), v.null()), page: v.optional(v.number()) }) },
  handler: (ctx, args): Promise<{ shown: string[]; not_known: boolean; read: number; next: ShownAt | null }> => readShown(ctx, args.user_id, new Set(args.slugs), args.at, args.limit),
});

/**
 * Which of `slugs`, pages of the caller's own, a decision shows that the page was not asked with (lib/pagesShown). One
 * call reads up to SHOWN_BATCH decisions and hands back where to go on; `next` null means all were read. The account is
 * the token's. Direct shares are included; an unreadable team decision makes the list inconclusive.
 */
export const look = action({
  args: { api_token: v.string(), slugs: v.array(v.string()), next: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ shown: string[]; not_known: boolean; next: string | null }> => {
    const who = await ctx.runQuery(internal.artifacts.verify, { api_token: args.api_token });
    if (!who) throw new Error("Unauthorized");
    if (args.slugs.length > SHOWN_PAGES) throw new Error(`At most ${SHOWN_PAGES} pages a call`);
    if (!(await ctx.runMutation(internal.pagesShown.ensureIndex, {}))) return { shown: [], not_known: true, next: null };
    const shown = new Set<string>();
    let not_known = false;
    let at: ShownAt | null = args.next ? JSON.parse(args.next) : { team: null, status: 0, cursor: null };
    for (let left = SHOWN_BATCH; at && left > 0; ) {
      const step: { shown: string[]; not_known: boolean; read: number; next: ShownAt | null } = await ctx.runQuery(internal.pagesShown.stretch, { user_id: who.user_id, slugs: args.slugs, limit: left, at });
      not_known ||= step.not_known;
      for (const slug of step.shown) shown.add(slug);
      left -= step.read;
      at = step.next;
    }
    return { shown: [...shown], not_known, next: at && JSON.stringify(at) };
  },
});

/** Start or recover one slow legacy fill; an ordinary signed-in lookup needs no production admin key. */
export const ensureIndex = internalMutation({
  args: {},
  handler: async (ctx): Promise<boolean> => {
    let state = await ctx.db.query("decision_page_reference_index").withIndex("by_key", (q) => q.eq("key", PAGE_REFERENCE_INDEX)).first();
    if (state?.complete) return true;
    if (!state) {
      const id = await ctx.db.insert("decision_page_reference_index", { key: PAGE_REFERENCE_INDEX, cursor: null, complete: false });
      state = (await ctx.db.get(id))!;
    }
    const job = state.job_id ? await ctx.db.system.get(state.job_id) : null;
    if (!job || ["failed", "canceled", "success"].includes(job.state.kind)) {
      const job_id = await ctx.scheduler.runAfter(PAGE_REFERENCE_DELAY, internal.pagesShown.fillIndex, { dry_run: false });
      await ctx.db.patch(state._id, { job_id });
    }
    return false;
  },
});

/** Automatic, spaced legacy fill. Dry runs read counts only; the last contiguous live page alone marks completion. */
export const fillIndex = internalMutation({
  args: { dry_run: v.optional(v.boolean()), cursor: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ read: number; references: number; next: string | null; complete: boolean }> => {
    const dry = args.dry_run !== false;
    const state = await ctx.db.query("decision_page_reference_index").withIndex("by_key", (q) => q.eq("key", PAGE_REFERENCE_INDEX)).first();
    if (!dry && !state) throw new Error("Start the index fill first");
    if (!dry && state!.complete) return { read: 0, references: 0, next: null, complete: true };
    if (!dry && args.cursor !== undefined && args.cursor !== state!.cursor) throw new Error("Resume from the saved index cursor");
    const page = await ctx.db.query("session_decisions").paginate({ cursor: dry ? args.cursor ?? null : state!.cursor, numItems: PAGE_REFERENCE_BATCH });
    let references = 0;
    for (const card of page.page) references += dry ? new Set(decisionPageSlugs(card)).size : await syncDecisionPageReferences(ctx.db, card._id);
    const next = page.isDone ? null : page.continueCursor;
    if (!dry) {
      const job_id = page.isDone ? undefined : await ctx.scheduler.runAfter(PAGE_REFERENCE_DELAY, internal.pagesShown.fillIndex, { dry_run: false });
      await ctx.db.patch(state!._id, { cursor: next, complete: page.isDone, job_id });
    }
    return { read: page.page.length, references, next, complete: page.isDone };
  },
});
