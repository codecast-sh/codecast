// The look `cast publish set - --team` takes before it closes a list (lib/pagesShown).
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalQuery } from "./functions";
import { readShown, SHOWN_BATCH, SHOWN_PAGES, type ShownAt } from "./lib/pagesShown";

/** One stretch of the look for this account's pages that another decision shows (lib/pagesShown). */
export const stretch = internalQuery({
  args: { user_id: v.id("users"), slugs: v.array(v.string()), limit: v.number(), at: v.object({ team: v.union(v.id("teams"), v.null()), status: v.number(), cursor: v.union(v.string(), v.null()), direct: v.optional(v.boolean()) }) },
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
