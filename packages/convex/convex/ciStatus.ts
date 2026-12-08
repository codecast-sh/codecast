// Our own CI runner's verdict as a GitHub commit status (`codecast/<runner name>`), posted through codecast's GitHub
// App each time `cast ci record` stores a run, a main run or a landing candidate's, and through the run's lease before
// that (ciLeases.ts): pending the moment a commit is queued, again when a host claims it, and what a lease that ends
// without a verdict means (superseded, not triggered, abandoned). A workflow that must know the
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
import { installationRoutingRepoTo } from "./githubApp";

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
    return await sendStatus(ctx, installation.installation_id, args.repository, args.sha, commitStatusOf(row));
  },
});

/** Mint the installation's token and post `status` on the commit, linking the commit's CI page. */
async function sendStatus(ctx: any, installationId: number, repository: string, sha: string, status: CommitStatus): Promise<{ posted: boolean; reason?: string; state?: string }> {
  const minted: { token: string; permissions?: Record<string, string> } = await ctx.runAction(internal.githubApp.getInstallationToken, { installation_id: installationId });
  const refusal = statusesRefusal(minted.permissions);
  if (refusal) return { posted: false, reason: refusal };
  const target_url = `${siteUrl()}/ci/${repository}/${sha}`;
  const r = await rest(`${GITHUB}/repos/${repository}/statuses/${sha}`, minted.token, { method: "POST", body: { ...status, target_url } });
  if (r.status >= 300) return { posted: false, reason: `GitHub answered ${r.status}: ${r.text ?? JSON.stringify(r.json ?? "").slice(0, 200)}` };
  return { posted: true, state: status.state };
}

/**
 * The status a lease reads as, under the pool's runner name, or null when the lease posts nothing itself: a lease that
 * ended success or failure leaves the status to `cast ci record`, whose row names the failed jobs. Superseded and
 * abandoned leases are errors (no verdict, and none coming). A not_triggered lease ends the pending it was given with
 * a success whose description begins "not triggered", as GitHub reads a required check that was skipped; a reader that
 * wants the parent commit's verdict reads that prefix.
 */
export function leaseStatusOf(lease: Pick<Doc<"ci_leases">, "status" | "host" | "conclusion" | "event">, name: string): CommitStatus | null {
  const context = `codecast/${name}`;
  const kind = lease.event === "pull_request" ? "landing run" : "run";
  if (lease.status === "queued") return { state: "pending", description: `${name} ${kind} queued`, context };
  if (lease.status === "running") return { state: "pending", description: fit(`${name} ${kind} running${lease.host ? ` on ${lease.host}` : ""}`), context };
  const c = lease.conclusion ?? "";
  if (c === "success" || c === "failure") return null;
  if (c === "infra") return { state: "error", description: `${name} could not judge this commit: the runner broke`, context };
  if (c === "not_triggered") return { state: "success", description: "not triggered: no CI job runs for this change", context };
  if (c.startsWith("superseded")) return { state: "error", description: fit(c), context };
  return { state: "error", description: fit(`${name} ended ${c || "without a verdict"}`), context };
}

/** A lease with what posting its status needs: the pool's runner name and the App installation for its team. */
export const leaseForPost = internalQuery({
  args: { lease_id: v.id("ci_leases") },
  handler: async (ctx, args): Promise<{ lease: Doc<"ci_leases">; name: string | null; installation_id: number | null } | null> => {
    const lease = await ctx.db.get(args.lease_id);
    if (!lease || !lease.team_id) return null;
    const pools: Doc<"ci_pools">[] = await ctx.db.query("ci_pools").withIndex("by_repository", (q: any) => q.eq("repository", lease.repository)).take(10);
    const pool = pools.find((p) => p.workspace === lease.workspace) ?? null;
    const installation = await installationRoutingRepoTo(ctx as any, lease.repository, lease.team_id);
    return { lease, name: pool?.name ?? null, installation_id: installation?.installation_id ?? null };
  },
});

/** Post a lease's state on its commit as it stands when this runs; a pool that names no runner posts nothing. */
export const postLease = internalAction({
  args: { lease_id: v.id("ci_leases") },
  handler: async (ctx, args): Promise<{ posted: boolean; reason?: string; state?: string }> => {
    const read: { lease: Doc<"ci_leases">; name: string | null; installation_id: number | null } | null = await ctx.runQuery(internal.ciStatus.leaseForPost, { lease_id: args.lease_id });
    if (!read) return { posted: false, reason: "no such lease" };
    if (!read.name) return { posted: false, reason: "the pool names no runner (registerPool name)" };
    const status = leaseStatusOf(read.lease, read.name);
    if (!status) return { posted: false, reason: "cast ci record posts this verdict" };
    if (read.installation_id === null) return { posted: false, reason: `codecast's GitHub App does not route ${read.lease.repository} to this team` };
    return await sendStatus(ctx, read.installation_id, read.lease.repository, read.lease.sha, status);
  },
});
