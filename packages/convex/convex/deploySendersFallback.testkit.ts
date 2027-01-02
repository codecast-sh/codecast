// The world of a machine-pinned target with a `fallback_workflow` (DP13), for the tests of what goes to GitHub in its
// machine's place. Synthetic data only.
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

export const TOKEN = "deploy-fallback-token";
export const REPO = "acme/app";
export const MAC = "aaaa1111c0ffee01";
export const sha = (n: number) => `${n.toString(16).padStart(2, "0")}ab`.repeat(10);
export const CLI = { name: "cli", command: "scripts/cut.sh $sha", runs: "here" as const, live: { kind: "json" as const, url: "https://dl.example.dev/latest.json", sha_field: "sourceCommit", version_field: "version" }, policy: "press" as const, paths: ["cli/**"], machine: "aaaa1111", fallback_workflow: "cut-cli-release.yml" };

export async function world(opts: { skipRequest?: boolean; repository?: string; macSeen?: number; target?: Record<string, unknown>; sha?: string | null } = {}) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("devices", { user_id: user, device_id: MAC, label: "Mac - main-mac", platform: "darwin", last_seen: opts.macSeen ?? now } as any);
    // Main holds sha(1) to sha(3), in that order.
    for (const n of [1, 2, 3]) {
      await ctx.db.insert("commits", {
        sha: sha(n), message: `change ${n}`, author_name: "Ana", author_email: "a@x", timestamp: now - 60_000, files_changed: 1, insertions: 1, deletions: 0,
        repository: opts.repository ?? REPO, team_id: team, branch: "main", main_at: now - 60_000 + n, files: [{ filename: `cli/${n}.ts`, status: "modified", additions: 1, deletions: 0, changes: 1 }],
      } as any);
    }
    return { user, team, workspace: `team:${team}` };
  });
  await t.mutation(api.deployTargets.publish, { api_token: TOKEN, team_id: ids.team, repository: opts.repository ?? REPO, targets: [(opts.target ?? CLI) as any], device_id: MAC, root: "/src/codecast" });
  if (!opts.skipRequest) await t.mutation(api.deployTargets.request, { api_token: TOKEN, team_id: ids.team, target: "cli", ...(opts.sha === null ? {} : { sha: opts.sha ?? sha(2) }) } as any);
  const deploys = () => t.run(async (ctx) => await ctx.db.query("deploys").collect());
  const dp = async (short = "dp-1") => (await deploys()).find((d) => d.short_id === short)!;
  const command = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())[0]);
  const patchDeploy = (fields: Record<string, unknown>, short = "dp-1") => t.run(async (ctx) => {
    const d = (await ctx.db.query("deploys").collect()).find((x) => x.short_id === short)!;
    await ctx.db.patch(d._id, fields as any);
  });
  const patchCommand = (fields: Record<string, unknown>) => t.run(async (ctx) => {
    const c = (await ctx.db.query("daemon_commands").collect())[0];
    await ctx.db.patch(c._id, fields as any);
  });
  const sweep = () => t.mutation(internal.deploySenders.sweepUnclaimedSends, {});
  const next = () => t.mutation(internal.deployDispatch.next, { workspace: ids.workspace, target: "cli" });
  const cut = (status: string, conclusion: string | null = null, name: string | null = "dp-1", actor = BOT) => t.mutation(internal.deployDispatch.recordRun, { payload: cutRun(status, conclusion, name, actor) });
  const finalize = (status: string, conclusion: string | null = null, name = "dp-1") => t.mutation(internal.deployDispatch.recordRun, { payload: finalizeRun(status, conclusion, name) });
  const scheduled = (fn: string) => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.name.includes(fn)));
  const readLive = async (n: number, version: string) => {
    const target = await t.run(async (ctx) => (await ctx.db.query("deploy_targets").collect()).find((r) => r.name === "cli")!);
    return await t.mutation(internal.deployTargets.recordLiveRead, { target_id: target._id, sha: sha(n), version });
  };
  /** Fall back, claim the send and let GitHub take it, as deployDispatch.send would. */
  const fallenBackAndSent = async () => {
    await sweep();
    await next();
    await t.mutation(internal.deployDispatch.settle, { deploy: (await dp())._id, outcome: "sent" });
  };
  return { t, ...ids, deploys, dp, command, patchDeploy, patchCommand, sweep, next, cut, finalize, scheduled, readLive, fallenBackAndSent };
}

/** A dispatched workflow_run on main as GitHub reports it, its run-name naming a deploy (or, before GitHub fills it in, none). */
export const BOT = "codecast-sh[bot]";
export const dispatchedRun = (id: number, file: string, name: string, title: string, status: string, conclusion: string | null, actor = BOT) => {
  const at = new Date().toISOString();
  return {
    workflow_run: {
      id, head_sha: sha(3), head_branch: "main", path: `.github/workflows/${file}`, event: "workflow_dispatch", run_attempt: 1,
      html_url: `https://github.com/${REPO}/actions/runs/${id}`, display_title: title, name,
      run_started_at: at, created_at: at, updated_at: at, status, conclusion, actor: { login: actor }, triggering_actor: { login: actor },
    },
    repository: { full_name: REPO, default_branch: "main" },
    workflow: { name },
  };
};
export const cutRun = (status: string, conclusion: string | null, deploy: string | null, actor: string) =>
  dispatchedRun(51000, "cut-cli-release.yml", "Cut signed CLI release", `Cut signed CLI release${deploy ? ` ${deploy}` : ""}`, status, conclusion, actor);
export const finalizeRun = (status: string, conclusion: string | null, deploy: string) =>
  dispatchedRun(52000, "finalize-cli-release.yml", "Finalize pre-uploaded CLI release", `Finalize CLI release 1.2.0 ${deploy}`, status, conclusion);
