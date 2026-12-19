// A machine-pinned target with a `fallback_workflow` (DP13): when its machine is offline as the send is asked for, or
// has not picked it up in four minutes, the server cuts it on GitHub instead. codecast's CLI release waited 2h+ twice
// on Dec 18-19 (dp-7233, dp-7302) for a Mac that was off. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { FALLBACK_MS, ONLINE_MS } from "./deploySenders";
import { cancelForPause, PUBLISH_WAIT_MS } from "./deployDispatch";
import { recordDeployMarker } from "./deploys";

setDefaultTimeout(120_000);

const TOKEN = "deploy-fallback-token";
const REPO = "acme/app";
const MAC = "aaaa1111c0ffee01";
const sha = (n: number) => `${n.toString(16).padStart(2, "0")}ab`.repeat(10);
const CLI = { name: "cli", command: "scripts/cut.sh $sha", runs: "here" as const, live: { kind: "json" as const, url: "https://dl.example.dev/latest.json", sha_field: "sourceCommit", version_field: "version" }, policy: "press" as const, paths: ["cli/**"], machine: "aaaa1111", fallback_workflow: "cut-cli-release.yml" };

async function world(opts: { macSeen?: number; target?: Record<string, unknown>; noSha?: boolean } = {}) {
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
        repository: REPO, team_id: team, branch: "main", main_at: now - 60_000 + n, files: [{ filename: `cli/${n}.ts`, status: "modified", additions: 1, deletions: 0, changes: 1 }],
      } as any);
    }
    return { user, team, workspace: `team:${team}` };
  });
  await t.mutation(api.deployTargets.publish, { api_token: TOKEN, team_id: ids.team, repository: REPO, targets: [(opts.target ?? CLI) as any], device_id: MAC, root: "/src/codecast" });
  await t.mutation(api.deployTargets.request, { api_token: TOKEN, team_id: ids.team, target: "cli", ...(opts.noSha ? {} : { sha: sha(2) }) } as any);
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
  const cut = (status: string, conclusion: string | null = null, name: string | null = "dp-1") => t.mutation(internal.deployDispatch.recordRun, { payload: cutRun(status, conclusion, name) });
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
const dispatchedRun = (id: number, file: string, name: string, title: string, status: string, conclusion: string | null) => {
  const at = new Date().toISOString();
  return {
    workflow_run: {
      id, head_sha: sha(3), head_branch: "main", path: `.github/workflows/${file}`, event: "workflow_dispatch", run_attempt: 1,
      html_url: `https://github.com/${REPO}/actions/runs/${id}`, display_title: title, name,
      run_started_at: at, created_at: at, updated_at: at, status, conclusion, triggering_actor: { login: "codecast-sh[bot]" },
    },
    repository: { full_name: REPO, default_branch: "main" },
    workflow: { name },
  };
};
const cutRun = (status: string, conclusion: string | null, deploy: string | null) =>
  dispatchedRun(51000, "cut-cli-release.yml", "Cut signed CLI release", `Cut signed CLI release${deploy ? ` ${deploy}` : ""}`, status, conclusion);
const finalizeRun = (status: string, conclusion: string | null, deploy: string) =>
  dispatchedRun(52000, "finalize-cli-release.yml", "Finalize pre-uploaded CLI release", `Finalize CLI release 1.2.0 ${deploy}`, status, conclusion);


describe("scratch", () => {
  test("a Deploy press with no sha (the Deploys page) falls back, publishes, and goes live", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1, noSha: true });
    console.log("sha at request:", (await w.dp()).sha);
    await w.fallenBackAndSent();
    await w.cut("in_progress");
    await w.cut("completed", "success");
    await w.finalize("in_progress");
    await w.finalize("completed", "success");
    const r = await w.readLive(3, "1.2.0");
    console.log("reader landed on", r, "deploys:", (await w.deploys()).map((d) => [d.short_id, d.status, d.sha?.slice(0,6)]));
    expect((await w.dp()).status).toBe("live");
  });
  test("a hand cut started after the send attaches and its failure fails the deploy", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.fallenBackAndSent();
    // hand-dispatched cut: run-name names no deploy, different run id
    const hand = (status: string, conclusion: string | null) => {
      const at = new Date().toISOString();
      return { workflow_run: { id: 59999, head_sha: sha(3), head_branch: "main", path: ".github/workflows/cut-cli-release.yml", event: "workflow_dispatch", run_attempt: 1, html_url: "https://github.com/acme/app/actions/runs/59999", display_title: "Cut signed CLI release ", name: "Cut signed CLI release", run_started_at: at, created_at: at, updated_at: at, status, conclusion }, repository: { full_name: REPO, default_branch: "main" }, workflow: { name: "Cut signed CLI release" } };
    };
    console.log(await w.t.mutation(internal.deployDispatch.recordRun, { payload: hand("completed", "failure") }));
    console.log((await w.dp()).status);
  });
});
