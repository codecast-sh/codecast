// Listing a repository's open pull requests without holding their rows, and
// the sweep a push to a base branch sets off with it: every open pull request
// aimed at that branch is asked for its merge state again, since the push left
// it further behind and GitHub says nothing about that. Batching and the
// shared window live with the refresh itself (prShepherd.refreshMergeStates).
import { v } from "convex/values";
import { internalAction, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { basePushedSince, scheduleMergeStateRefreshes } from "./prShepherd";
import { baseSweepAt, sweepBaseValidator, type SweepBase } from "./lib/baseSweep";
import { tokenForPR } from "./lib/prAppAccess";

/**
 * Open pull requests per page when they are listed. A row carries its files
 * with their patches, its commits and its checks (about 400 KB each on
 * union-mobile, 1 MB at most), so a page stays under 16 MB.
 */
const OPEN_PR_PAGE_SIZE = 10;

type OpenPR = { _id: Id<"pull_requests">; number: number };

/** A repository's open pull requests, or only those aimed at `branch`. */
const openPRs = (ctx: { db: any }, repository: string, branch?: string) => ctx.db
  .query("pull_requests")
  .withIndex(branch === undefined ? "by_repository_state" : "by_repository_state_base", (q: any) => {
    const open = q.eq("repository", repository).eq("state", "open");
    return branch === undefined ? open : open.eq("base_ref", branch);
  });

/** One page of open pull requests as ids and numbers: the rows stay in this transaction. */
export const openPRsPage = internalQuery({
  args: { repository: v.string(), branch: v.optional(v.string()), cursor: v.union(v.string(), v.null()), numItems: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ prs: OpenPR[]; cursor: string | null }> => {
    const page = await openPRs(ctx, args.repository, args.branch).paginate({ numItems: args.numItems ?? OPEN_PR_PAGE_SIZE, cursor: args.cursor });
    return { prs: page.page.map((pr: Doc<"pull_requests">) => ({ _id: pr._id, number: pr.number })), cursor: page.isDone ? null : page.continueCursor };
  },
});

/**
 * Every open pull request of a repository (or aimed at `branch`), from an
 * action, a page per query. One query that read them all held every row at
 * once: 133 open PRs on union-mobile are about 53 MB, past Convex's 16 MB read
 * limit and its 64 MB function memory (ct-109614).
 */
export async function listOpenPRs(ctx: { runQuery: any }, repository: string, branch?: string): Promise<OpenPR[]> {
  const out: OpenPR[] = [];
  let cursor: string | null = null;
  do {
    const page: { prs: OpenPR[]; cursor: string | null } = await ctx.runQuery(internal.prBaseSweep.openPRsPage, { repository, branch, cursor });
    out.push(...page.prs);
    cursor = page.cursor;
  } while (cursor);
  return out;
}

/**
 * A push to a base branch leaves every open PR aimed at it further behind:
 * sweep them at the window's end. The push carries only the branch and its
 * head, and the sweep lists the PRs when it runs. A branch no open PR targets
 * schedules nothing.
 */
export async function scheduleBaseSweep(
  ctx: { db: any; scheduler: any },
  repository: string,
  base: SweepBase,
  minDelayMs: number,
): Promise<boolean> {
  if (!(await openPRs(ctx, repository, base.branch).first())) return false;
  await ctx.scheduler.runAt(baseSweepAt(Date.now(), minDelayMs), internal.prBaseSweep.sweepBase, { repository, base });
  return true;
}

/**
 * The sweep scheduleBaseSweep set for a push. Every push inside a window
 * schedules one for the window's end, so a busy main has many there; all but
 * the one for the branch's head stand down before listing anything, since
 * that one covers the same PRs. Its refresh batches carry no base: the check
 * is done.
 */
export const sweepBase = internalAction({
  args: { repository: v.string(), base: sweepBaseValidator },
  handler: async (ctx, args): Promise<number> => {
    const first: { prs: OpenPR[] } = await ctx.runQuery(internal.prBaseSweep.openPRsPage, {
      repository: args.repository, branch: args.base.branch, cursor: null, numItems: 1,
    });
    if (!first.prs.length) return 0;
    // One read of the branch head, for the whole repository, with the installation only: no one author's token
    // speaks for the repository, and with none the sweep goes straight on. The refresh batches it schedules resolve a
    // token for each PR themselves.
    const token: string | null = await tokenForPR(ctx, first.prs[0]._id);
    if (token && (await basePushedSince(args.repository, args.base, token))) return 0;
    const ids = (await listOpenPRs(ctx, args.repository, args.base.branch)).map((pr) => pr._id);
    await scheduleMergeStateRefreshes(ctx, ids, 0);
    return ids.length;
  },
});
