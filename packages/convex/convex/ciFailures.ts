// What `cast ci failures` classifies (ct-113778): our own CI runner's verdicts on a repository since a time, a page at a
// time, each with its jobs and failing tests and, for a landing run, the branch it landed (so a retry of the same change
// is found); and, with the first page, what the pool was asked to run since then (ci_leases), so a run that ended
// without a verdict counts too. The classifier runs in the CLI (packages/cli/src/ciFailures.ts), where git says which
// files a change touched.

import { v } from "convex/values";
import { query } from "./functions";
import type { Doc } from "./_generated/dataModel";
import { teamFor } from "./ciVerdicts";
import { teamKey } from "./deployTargetsCi";

/** Rows hold whole job lists with their excerpts: a page stays well inside one query's read limit. */
const PAGE = 50;
const LEASES = 4000;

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
    const ws = teamKey(team);
    // A run's row is touched when it starts and when it finishes, so every run started since `since` is updated since.
    const page = await ctx.db.query("commit_ci")
      .withIndex("by_repository_updated", (q: any) => q.eq("repository", repository).gte("updated_at", args.since))
      .paginate({ numItems: PAGE, cursor: args.cursor ?? null });
    const mine = (page.page as Doc<"commit_ci">[]).filter((r) => r.workspace === ws && r.kind === "runner" && r.started_at >= args.since);
    const out = [];
    for (const r of mine) {
      const run_kind = r.run_kind ?? "main";
      const landing = run_kind === "landing"
        ? ((await ctx.db.query("ci_leases").withIndex("by_repository_sha_lane", (q: any) => q.eq("repository", repository).eq("sha", r.sha)).take(4))
          .find((l: Doc<"ci_leases">) => l.workspace === ws && l.event === "pull_request")?.landing ?? null)
        : null;
      out.push({
        sha: r.sha, name: r.name, run_kind, status: r.status, conclusion: r.conclusion ?? null, started_at: r.started_at,
        host: r.host ?? null, run_id: r.run_id ?? null, landing, main_verdict_at: r.main_verdict_at ?? null,
        jobs: (r.jobs ?? []).map((j) => ({
          // The excerpt whole (the runner caps it): a failure with no test parsed is keyed by its first error line, at its head.
          name: j.name, conclusion: j.conclusion, counts: j.counts, note: j.note ?? null,
          failing: j.failing.map((f) => ({ job: f.job, test: f.test, file: f.file, assertion: f.assertion, excerpt: f.excerpt })),
        })),
      });
    }
    // The pool's finished leases, once: a run whose lease ended infra or refused, with no verdict recorded, is a red.
    const leases = [];
    if (!args.cursor) {
      for (const lane of ["linux", "darwin"] as const) {
        const rows: Doc<"ci_leases">[] = await ctx.db.query("ci_leases")
          .withIndex("by_repository_lane_status", (q: any) => q.eq("repository", repository).eq("lane", lane).eq("status", "done").gte("queued_at", args.since))
          .take(LEASES);
        for (const l of rows) {
          if (l.workspace !== ws) continue;
          leases.push({
            sha: l.sha, lane: l.lane, event: l.event, status: l.status, conclusion: l.conclusion ?? null, host: l.host ?? null,
            run_id: l.run_id ?? null, landing: l.landing ?? null, queued_at: l.queued_at, claimed_at: l.claimed_at ?? null,
          });
        }
      }
    }
    return { repository, runs: out, leases, cursor: page.continueCursor, done: page.isDone };
  },
});
