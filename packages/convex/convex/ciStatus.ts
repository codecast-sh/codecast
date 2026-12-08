// Our own CI runner's verdict as a GitHub commit status (`codecast/<runner name>`), posted through codecast's GitHub
// App each time `cast ci record` stores a run, a main run or a landing candidate's. A workflow that must know the
// verdict (Union's deploy.yml) reads the commit's status with its own GITHUB_TOKEN, whoever dispatched it, and a
// branch ruleset can require the context. The status is a copy for GitHub's readers: codecast's own decisions read
// commit_ci (deployTargetsCi.ts deployCiRows).

import { v } from "convex/values";
import { internalAction, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { GITHUB, rest } from "./lib/githubRest";
import { siteUrl } from "./lib/siteUrl";
import { statusesRefusal } from "./changeApprovals";
import { teamKey } from "./deployTargetsCi";

export type CommitStatus = { state: "pending" | "success" | "failure" | "error"; description: string; context: string };

/** GitHub caps a status description at 140 characters. */
const fit = (s: string) => (s.length <= 140 ? s : `${s.slice(0, 139)}…`);

/**
 * The status a runner row reads as: pending while it runs, success or failure once it judged the commit, and error
 * when the runner broke (infra), which is no verdict on the commit.
 */
export function commitStatusOf(row: Pick<Doc<"commit_ci">, "name" | "status" | "conclusion" | "host" | "jobs" | "run_kind">): CommitStatus {
  const context = `codecast/${row.name}`;
  const kind = row.run_kind === "landing" ? "landing run" : "run";
  if (row.status !== "completed") return { state: "pending", description: fit(`${row.name} ${kind} in progress${row.host ? ` on ${row.host}` : ""}`), context };
  if (row.conclusion === "success") return { state: "success", description: fit(`${row.name} passed`), context };
  if (row.conclusion === "infra") return { state: "error", description: fit(`${row.name} could not judge this commit: the runner broke`), context };
  const failed = (row.jobs ?? []).filter((j) => j.conclusion && j.conclusion !== "success" && j.conclusion !== "skipped").map((j) => j.name);
  return { state: "failure", description: fit(`${row.name} failed${failed.length ? `: ${failed.join(", ")}` : ""}`), context };
}

export const storedRunnerRow = internalQuery({
  args: { team_id: v.id("teams"), repository: v.string(), sha: v.string(), name: v.string() },
  handler: async (ctx, args): Promise<Doc<"commit_ci"> | null> => {
    const rows: Doc<"commit_ci">[] = await ctx.db.query("commit_ci").withIndex("by_repository_sha", (q: any) => q.eq("repository", args.repository).eq("sha", args.sha)).take(50);
    return rows.find((r) => r.kind === "runner" && r.name === args.name && r.workspace === teamKey(args.team_id)) ?? null;
  },
});

/**
 * Post the stored runner row's status on its commit, as it stands when this runs (a later record supersedes an earlier
 * post). Says what it did; a repository the App cannot write statuses on is skipped with the reason.
 */
export const post = internalAction({
  args: { team_id: v.id("teams"), user_id: v.id("users"), repository: v.string(), sha: v.string(), name: v.string() },
  handler: async (ctx, args): Promise<{ posted: boolean; reason?: string; state?: string }> => {
    const row: Doc<"commit_ci"> | null = await ctx.runQuery(internal.ciStatus.storedRunnerRow, { team_id: args.team_id, repository: args.repository, sha: args.sha, name: args.name });
    if (!row) return { posted: false, reason: "no runner row at that commit" };
    const installation: Doc<"github_app_installations"> | null = await ctx.runQuery(internal.githubApp.getInstallationForRepo, { repository: args.repository, user_id: args.user_id as Id<"users">, team_id: args.team_id });
    if (!installation) return { posted: false, reason: `codecast's GitHub App does not cover ${args.repository}` };
    const minted: { token: string; permissions?: Record<string, string> } = await ctx.runAction(internal.githubApp.getInstallationToken, { installation_id: installation.installation_id });
    const refusal = statusesRefusal(minted.permissions);
    if (refusal) return { posted: false, reason: refusal };
    const status = commitStatusOf(row);
    const target_url = `${siteUrl()}/ci/${args.repository}/${args.sha}`;
    const r = await rest(`${GITHUB}/repos/${args.repository}/statuses/${args.sha}`, minted.token, { method: "POST", body: { ...status, target_url } });
    if (r.status >= 300) return { posted: false, reason: `GitHub answered ${r.status}: ${r.text ?? JSON.stringify(r.json ?? "").slice(0, 200)}` };
    return { posted: true, state: status.state };
  },
});
