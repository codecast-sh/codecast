// What `cast ci failures` classifies (ct-113778): our own CI runner's verdicts on a repository since a time, a page at a
// time, each with its jobs and failing tests and, for a landing run, the branch it landed (so a retry of the same change
// is found). The classifier runs in the CLI (packages/cli/src/ciFailures.ts), where git says which files a change touched.

import { v } from "convex/values";
import { query } from "./functions";
import type { Doc } from "./_generated/dataModel";
import { teamFor } from "./ciVerdicts";
import { teamKey } from "./deployTargetsCi";

/** A failure's excerpt as the classifier keys a test-less failure by: its first error line sits at the head. */
const EXCERPT_CHARS = 300;
const PAGE = 100;

export const runs = query({
  args: {
    api_token: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    since: v.number(),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const { team, repository } = await teamFor(ctx, args);
    // A run's row is touched when it starts and when it finishes, so every run started since `since` is updated since.
    const page = await ctx.db.query("commit_ci")
      .withIndex("by_repository_updated", (q: any) => q.eq("repository", repository).gte("updated_at", args.since))
      .paginate({ numItems: PAGE, cursor: args.cursor ?? null });
    const mine = (page.page as Doc<"commit_ci">[]).filter((r) => r.workspace === teamKey(team) && r.kind === "runner" && r.started_at >= args.since);
    const out = [];
    for (const r of mine) {
      const run_kind = r.run_kind ?? "main";
      const landing = run_kind === "landing"
        ? ((await ctx.db.query("ci_leases").withIndex("by_repository_sha_lane", (q: any) => q.eq("repository", repository).eq("sha", r.sha)).take(4))
          .find((l: Doc<"ci_leases">) => l.workspace === r.workspace && l.event === "pull_request")?.landing ?? null)
        : null;
      out.push({
        sha: r.sha, name: r.name, run_kind, status: r.status, conclusion: r.conclusion ?? null, started_at: r.started_at,
        host: r.host ?? null, run_id: r.run_id ?? null, landing,
        jobs: (r.jobs ?? []).map((j) => ({
          name: j.name, conclusion: j.conclusion, counts: j.counts,
          failing: j.failing.map((f) => ({ job: f.job, test: f.test, file: f.file, assertion: f.assertion, excerpt: f.excerpt.slice(0, EXCERPT_CHARS) })),
        })),
      });
    }
    return { repository, runs: out, cursor: page.continueCursor, done: page.isDone };
  },
});
