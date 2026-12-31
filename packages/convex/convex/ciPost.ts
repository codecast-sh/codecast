// `cast ci post <sha>` (ct-120859): post on GitHub now what codecast holds about a commit's CI. Every other post waits
// its turn in the queue of scheduled jobs (ciLeases.postLeaseStatus) or for the check behind it (ciStatus.repostDue);
// this one runs inside the caller's own request, so a stuck queue never holds it. The caller names a commit and
// nothing else: the state and its words are always the ones the stored lease or runner row reads as.

import { v } from "convex/values";
import { internalAction, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUserOrToken } from "./lib/auth";
import { teamKey } from "./deployTargetsCi";
import { routedTeamFor } from "./ciVerdicts";
import { leaseRunKind, type RunKind } from "./ciStatus";

const args = { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")), repository: v.string(), sha: v.string() };

/** One status to post: a lease's, or a runner row's when no lease asked for that run (`cast ci run` by hand). */
type Mark = { run_kind: RunKind; lease_id?: Id<"ci_leases">; name?: string };
type Held = { team_id: Id<"teams">; user_id: Id<"users">; repository: string; sha: string; marks: Mark[] };

/** What is stored on the commit, one entry per status, for a member of the team GitHub routes the repository to. */
export const held = internalQuery({
  args,
  handler: async (ctx, a): Promise<Held> => {
    const userId = await requireUserOrToken(ctx, a.api_token);
    const { team, repository } = await routedTeamFor(ctx, userId, a.repository, a.team_id);
    const sha = a.sha.toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`"${a.sha}" is not a full 40-character commit sha.`);
    const marks: Mark[] = [];
    const leases: Doc<"ci_leases">[] = await ctx.db.query("ci_leases").withIndex("by_repository_sha_lane", (q: any) => q.eq("repository", repository).eq("sha", sha)).take(10);
    for (const l of leases) {
      const run_kind = leaseRunKind(l);
      if (l.workspace === teamKey(team) && !marks.some((m) => m.run_kind === run_kind)) marks.push({ run_kind, lease_id: l._id });
    }
    const leased = new Set(marks.map((m) => m.run_kind));
    const rows: Doc<"commit_ci">[] = await ctx.db.query("commit_ci").withIndex("by_repository_sha", (q: any) => q.eq("repository", repository).eq("sha", sha)).take(50);
    for (const r of rows) {
      const run_kind = r.run_kind ?? "main";
      if (r.kind === "runner" && r.workspace === teamKey(team) && !leased.has(run_kind)) marks.push({ run_kind, name: r.name });
    }
    return { team_id: team, user_id: userId, repository, sha, marks };
  },
});

export const now = internalAction({
  args,
  handler: async (ctx, a): Promise<{ repository: string; sha: string; posts: Array<{ run_kind: RunKind; posted: boolean; state?: string; reason?: string }> }> => {
    const h: Held = await ctx.runQuery(internal.ciPost.held, a);
    const posts = await Promise.all(h.marks.map(async ({ run_kind, lease_id, name }) => {
      try {
        const sent: { posted: boolean; state?: string; reason?: string } = lease_id
          ? await ctx.runAction(internal.ciStatus.postLease, { lease_id })
          : await ctx.runAction(internal.ciStatus.post, { team_id: h.team_id, user_id: h.user_id, repository: h.repository, sha: h.sha, name: name!, run_kind });
        return { run_kind, ...sent };
      } catch (err) {
        return { run_kind, posted: false, reason: err instanceof Error ? err.message : String(err) };
      }
    }));
    return { repository: h.repository, sha: h.sha, posts };
  },
});
