// A machine-pinned target with a `fallback_workflow` (DP13): when its machine is offline as the send is asked for, or
// has not picked it up in four minutes, the server cuts it on GitHub instead. codecast's CLI release waited 2h+ twice
// on Dec 18-19 (dp-7233, dp-7302) for a Mac that was off. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { runDeployStep, returnDeploy } from "../../cli/src/lineDeploy";
import { JobLog, LocalExecutor } from "../../cli/src/ciRun/executor";
import { targetState } from "./deployTargetsState";
import { lastTriedDeploy } from "./deploySendHold";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { parseDeployTargets } from "@codecast/shared/contracts/deployTargets";
import { presentToken } from "@platform/auth/convex";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { FALLBACK_MS, ONLINE_MS } from "./deploySenders";
import { cancelForPause, PUBLISH_WAIT_MS } from "./deployDispatch";
import { closeDeployOfStoppedRun } from "./lib/deployRows";
import { recordDeployMarker } from "./deploys";

setDefaultTimeout(120_000);

const TOKEN = "deploy-fallback-token";
const REPO = "acme/app";
const MAC = "aaaa1111c0ffee01";
const sha = (n: number) => `${n.toString(16).padStart(2, "0")}ab`.repeat(10);
const CLI = { name: "cli", command: "scripts/cut.sh $sha", runs: "here" as const, live: { kind: "json" as const, url: "https://dl.example.dev/latest.json", sha_field: "sourceCommit", version_field: "version" }, policy: "press" as const, paths: ["cli/**"], machine: "aaaa1111", fallback_workflow: "cut-cli-release.yml" };

async function world(opts: { skipRequest?: boolean; repository?: string; macSeen?: number; target?: Record<string, unknown>; sha?: string | null } = {}) {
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
const BOT = "codecast-sh[bot]";
const dispatchedRun = (id: number, file: string, name: string, title: string, status: string, conclusion: string | null, actor = BOT) => {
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
const cutRun = (status: string, conclusion: string | null, deploy: string | null, actor: string) =>
  dispatchedRun(51000, "cut-cli-release.yml", "Cut signed CLI release", `Cut signed CLI release${deploy ? ` ${deploy}` : ""}`, status, conclusion, actor);
const finalizeRun = (status: string, conclusion: string | null, deploy: string) =>
  dispatchedRun(52000, "finalize-cli-release.yml", "Finalize pre-uploaded CLI release", `Finalize CLI release 1.2.0 ${deploy}`, status, conclusion);

describe("publish carries the target's fallback_workflow", () => {
  test("the row holds it; a publish without the key (an older cast) keeps it, and an empty one clears it", async () => {
    const w = await world();
    const row = () => w.t.run(async (ctx) => (await ctx.db.query("deploy_targets").collect())[0]);
    const pub = (target: Record<string, unknown>) => w.t.mutation(api.deployTargets.publish, { api_token: TOKEN, team_id: w.team, repository: REPO, targets: [target as any], device_id: MAC, root: "/src/codecast" });
    expect((await row()).fallback_workflow).toBe("cut-cli-release.yml");
    const { fallback_workflow: _f, ...plain } = CLI;
    await pub(plain);
    expect((await row()).fallback_workflow).toBe("cut-cli-release.yml");
    await pub({ ...CLI, fallback_workflow: "" });
    expect((await row()).fallback_workflow).toBeUndefined();
  });
});

describe("a send its machine cannot take goes to the target's fallback workflow", () => {
  test("its machine offline when it is asked for: the next sweep closes the command and queues the GitHub cut", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    expect(await w.sweep()).toEqual({ moved: ["dp-1 to GitHub"] });
    expect(await w.command()).toMatchObject({ executed_at: expect.any(Number), error: "dp-1 sent through GitHub" });
    expect(await w.dp()).toMatchObject({ status: "requested", sha: sha(2), note: "Mac - main-mac is offline: cutting on GitHub", dispatch: { state: "queued", workflow: "cut-cli-release.yml", inputs: { source_commit: "", deploy: "dp-1" } } });
    // Dispatched with the fallback workflow and only the inputs it accepts: main's head, which holds the deploy's commit.
    expect(await w.next()).toEqual({ sending: "dp-1" });
    expect(await w.t.query(internal.deployDispatch.sendJob, { deploy: (await w.dp())._id })).toEqual({ repository: REPO, team_id: w.team, workflow: "cut-cli-release.yml", inputs: { source_commit: "", deploy: "dp-1" } });
    // Swept again, it is not sent twice.
    expect(await w.sweep()).toEqual({ moved: [] });
  });

  test("online but unclaimed four minutes: it falls back; younger, it waits for its machine", async () => {
    const w = await world();
    expect(await w.sweep()).toEqual({ moved: [] });
    await w.patchDeploy({ created_at: Date.now() - FALLBACK_MS + 30_000 });
    expect(await w.sweep()).toEqual({ moved: [] });
    await w.patchDeploy({ created_at: Date.now() - FALLBACK_MS - 1 });
    expect(await w.sweep()).toEqual({ moved: ["dp-1 to GitHub"] });
    expect((await w.dp()).note).toBe("Mac - main-mac did not pick the send up in 4 minutes: cutting on GitHub");
  });

  test("a send its machine claimed, or ran without a claim, stays on the machine", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.patchDeploy({ created_at: Date.now() - FALLBACK_MS - 1 });
    await w.patchCommand({ claimed_at: Date.now(), claimed_by: "boot-1" });
    expect(await w.sweep()).toEqual({ moved: [] });
    await w.patchCommand({ claimed_at: undefined, claimed_by: undefined, executed_at: Date.now() });
    expect(await w.sweep()).toEqual({ moved: [] });
    expect((await w.dp()).dispatch).toBeUndefined();
  });

  // dp-7510, Dec 20: the Main Mac claimed the send at 06:49, stopped heartbeating minutes later with nothing of the run
  // reported, and the release waited four hours until someone cut it by hand.
  test("a send its machine took and then went offline before its run reported anything falls back", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.patchDeploy({ created_at: Date.now() - 2 * ONLINE_MS });
    await w.patchCommand({ claimed_at: Date.now() - ONLINE_MS - 1, claimed_by: "boot-1" });
    expect(await w.sweep()).toEqual({ moved: ["dp-1 to GitHub"] });
    expect(await w.dp()).toMatchObject({ note: "Mac - main-mac went offline after it took the send, before its run began: cutting on GitHub", dispatch: { state: "queued", workflow: "cut-cli-release.yml" } });
    // A daemon whose claim failed open ran it with no claim: the same once its machine has been gone that long.
    const open = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await open.patchCommand({ executed_at: Date.now() - ONLINE_MS - 1 });
    expect(await open.sweep()).toEqual({ moved: ["dp-1 to GitHub"] });
  });

  test("the machine a send fell back from, coming back, runs none of it and its reports change nothing", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.patchCommand({ claimed_at: Date.now() - ONLINE_MS - 1, claimed_by: "boot-1" });
    await w.sweep();
    const before = await w.dp();
    const report = (body: Record<string, unknown>) => w.t.mutation(api.deploys.report, { api_token: TOKEN, deploy: "dp-1", device_id: MAC, ...body } as any);
    await expect(report({ status: "running", sha: sha(2), run_id: undefined })).rejects.toThrow("dp-1 was sent through GitHub");
    await expect(report({ status: "running", entering: "send" })).rejects.toThrow("dp-1 was sent through GitHub");
    // Its runner's exit report, once the refused step ended it, says nothing about the deploy either.
    expect(await report({ exited: 1, output: "dp-1 was sent through GitHub" })).toMatchObject({ short_id: "dp-1", status: "requested" });
    expect(await w.dp()).toMatchObject({ status: before.status, dispatch: before.dispatch });
    expect((await w.dp()).entered).toBeUndefined();
  });

  // dp-7593, dp-7597 and dp-7600, Dec 20: each send reached the Main Mac, found both its materialize places held by
  // change runs and stopped; failed, the next send went to the same Mac, and the commits waited 74 minutes.
  test("a send its machine stopped for want of room is cut on GitHub at once, not failed", async () => {
    const w = await world();
    await w.patchCommand({ claimed_at: Date.now(), claimed_by: "boot-1" });
    await w.patchDeploy({ status: "running", entered: "send" });
    const busy = "Stopped at Send: device busy: could not make worktree deploy-cli in time (all 2 materialize slots on this machine stayed taken). This checkout (at 6ffce19) is behind 104e7c7.";
    const fail = (note: string) => w.t.mutation(api.deploys.report, { api_token: TOKEN, deploy: "dp-1", device_id: MAC, status: "failed", note } as any);
    expect(await fail(busy)).toEqual({ short_id: "dp-1", status: "requested", moved_to: "GitHub" });
    expect(await w.dp()).toMatchObject({
      status: "requested",
      note: "Mac - main-mac stopped the send (device busy: could not make worktree deploy-cli in time (all 2 materialize slots on this machine stayed taken). This checkout (at 6ffce19) is behind 104e7c7.): cutting on GitHub",
      dispatch: { state: "queued", workflow: "cut-cli-release.yml", inputs: { source_commit: "", deploy: "dp-1" } },
    });
    expect((await w.dp()).entered).toBeUndefined();
    expect(await w.next()).toEqual({ sending: "dp-1" });
    // The Mac's runner, ending, changes nothing.
    await expect(fail(busy)).rejects.toThrow("dp-1 was sent through GitHub");
  });

  test("a stopped send that already ran its command, a rollback, or a target with no fallback fails as before", async () => {
    const busy = "Stopped at Send: device busy: could not make worktree deploy-cli in time (all 2 materialize slots on this machine stayed taken).";
    const { fallback_workflow: _f, ...plain } = CLI;
    for (const [opts, fields] of [[{}, { sent_at: Date.now() }], [{}, { action: "rollback" }], [{ target: plain }, {}]] as const) {
      const w = await world(opts);
      await w.patchDeploy({ status: "running", ...fields });
      const r = await w.t.mutation(api.deploys.report, { api_token: TOKEN, deploy: "dp-1", device_id: MAC, status: "failed", note: busy } as any);
      expect(r).toEqual({ short_id: "dp-1", status: "failed" });
      expect((await w.dp()).dispatch).toBeUndefined();
    }
  });

  test("a send its machine has begun (a claim that failed open) never falls back", async () => {
    for (const begun of [{ sent_at: Date.now() }, { entered: "send" }]) {
      const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
      await w.patchDeploy(begun);
      expect(await w.sweep()).toEqual({ moved: [] });
      expect((await w.dp()).dispatch).toBeUndefined();
    }
  });

  test("a press with no commit takes main's head when it falls back, and goes live with its release", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1, sha: null });
    expect((await w.dp()).sha).toBeUndefined();
    await w.fallenBackAndSent();
    expect((await w.dp()).sha).toBe(sha(3));
    await w.cut("in_progress");
    await w.cut("completed", "success");
    expect(await w.readLive(3, "1.2.0")).toBe("dp-1");
    expect((await w.dp()).status).toBe("live");
  });

  test("a target without a fallback_workflow waits for its machine as before; a rollback never falls back", async () => {
    const { fallback_workflow: _f, ...plain } = CLI;
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1, target: plain });
    await w.patchDeploy({ created_at: Date.now() - 60 * 60_000 });
    expect(await w.sweep()).toEqual({ moved: [] });
    expect((await w.dp()).dispatch).toBeUndefined();
    expect((await w.command()).executed_at).toBeUndefined();

    const r = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await r.patchDeploy({ action: "rollback" });
    expect(await r.sweep()).toEqual({ moved: [] });
  });
});

describe("the fallback cut's run", () => {
  test("links to its deploy by its send, and its success does not make the deploy live: latest.json does", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.fallenBackAndSent();
    expect(await w.cut("in_progress")).toEqual(["dp-1"]);
    expect(await w.dp()).toMatchObject({ status: "running", workflow_run: "51000", url: `https://github.com/${REPO}/actions/runs/51000` });
    expect(await w.cut("completed", "success")).toEqual(["dp-1"]);
    expect(await w.dp()).toMatchObject({ status: "running", dispatch: { passed_at: expect.any(Number) } });
    expect(await w.deploys()).toHaveLength(1);
    // Once it passed, the backstop no longer reads its run from GitHub.
    await w.patchDeploy({ updated_at: Date.now() - 10 * 60_000 });
    expect((await w.t.mutation(internal.deployDispatch.sweep, {})).read).toEqual([]);
    // latest.json names the release, cut from main's head: a commit after the deploy's own.
    expect(await w.readLive(3, "1.2.0")).toBe("dp-1");
    expect(await w.dp()).toMatchObject({ status: "live", sha: sha(3), version: "1.2.0" });
  });

  test("a release of codecast's own CLI cut by the fallback forces its team's machines, the Mac still offline", async () => {
    const OWN = "codecast-sh/codecast";
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1, repository: OWN, target: { ...CLI, live: { ...CLI.live, url: "https://dl.codecast.sh/latest.json" } } });
    const other = await w.t.run(async (ctx) => {
      await ctx.db.insert("github_app_installations", { team_id: w.team, installation_id: 7, account_login: "codecast-sh", account_type: "Organization", account_id: 1, repository_selection: "all", installed_at: 1, updated_at: 1 } as any);
      return await ctx.db.insert("teams", { name: "Other", invite_code: "OTHR1234", created_at: 1, min_cli_version: "1.1.0" } as any);
    });
    const floor = (team: any) => w.t.run(async (ctx) => ((await ctx.db.get(team)) as any).min_cli_version ?? null);
    await w.fallenBackAndSent();
    // Asked for, not yet published: nothing is forced.
    expect(await floor(w.team)).toBeNull();
    expect(await w.readLive(3, "1.2.0")).toBe("dp-1");
    expect(await w.dp()).toMatchObject({ status: "live", version: "1.2.0" });
    expect(await floor(w.team)).toBe("1.2.0");
    expect(await floor(other)).toBe("1.1.0");
    // A release of the same commit, so with the daemon unchanged, is forced too.
    await w.readLive(3, "1.2.1");
    expect(await floor(w.team)).toBe("1.2.1");
  });

  test("a release older than the deploy's commit does not finish it", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.fallenBackAndSent();
    expect(await w.readLive(1, "1.1.0")).not.toBe("dp-1");
    // It is never reported live at the older commit (a newer-asked live deploy closes it as superseded, as for any target).
    expect(await w.dp()).toMatchObject({ sha: sha(2), status: expect.not.stringMatching(/^live$/) });
  });

  test("its failure fails the deploy", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.fallenBackAndSent();
    expect(await w.cut("completed", "failure")).toEqual(["dp-1"]);
    expect(await w.dp()).toMatchObject({ status: "failed", note: "Cut signed CLI release run ended failure." });
  });

  test("a cut nobody dispatched from codecast records nothing", async () => {
    const w = await world();
    expect(await w.cut("in_progress")).toEqual([]);
    expect(await w.cut("in_progress", null, null)).toEqual([]);
    expect(await w.deploys()).toHaveLength(1);
    expect((await w.dp()).status).toBe("requested");
  });

  test("a cut that names another deploy never lands by time; one that names none yet does, and its name then holds", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.fallenBackAndSent();
    expect(await w.cut("in_progress", null, "dp-9")).toEqual([]);
    expect((await w.dp()).workflow_run).toBeUndefined();
    // A cut dispatched by hand names no deploy either, and never lands by time.
    expect(await w.cut("in_progress", null, null, "ashot")).toEqual([]);
    // GitHub's first delivery of codecast's own dispatch can come before it fills in the run-name.
    expect(await w.cut("queued", null, null)).toEqual(["dp-1"]);
    expect(await w.cut("in_progress")).toEqual(["dp-1"]);
    expect(await w.dp()).toMatchObject({ status: "running", workflow_run: "51000" });
  });

  test("a successful finalize requests one immediate manifest check and waits for proof", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.fallenBackAndSent();
    const reads = () => w.scheduled("pollLiveReaders");
    const before = (await reads()).length;
    await w.cut("completed", "success");
    await w.finalize("in_progress");
    expect(await reads()).toHaveLength(before);
    await w.finalize("completed", "success");
    await w.finalize("completed", "success");
    const scheduled = await reads();
    expect(scheduled).toHaveLength(before + 1);
    expect(scheduled.at(-1)?.args).toEqual([{ workspace: w.workspace }]);
    expect((await w.dp()).status).toBe("running");
    expect(await w.readLive(2, "1.2.0")).toBe("dp-1");
    expect((await w.dp()).status).toBe("live");
  });

  test("the cut hands off to its finalize: finalize failing fails the deploy, and the target sends again", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.fallenBackAndSent();
    await w.cut("in_progress");
    await w.cut("completed", "success");
    expect(await w.finalize("in_progress")).toEqual(["dp-1"]);
    expect(await w.dp()).toMatchObject({ status: "running", workflow_run: "52000", dispatch: { then: "finalize-cli-release.yml" } });
    expect((await w.dp()).dispatch!.passed_at).toBeUndefined();
    // A late report of the cut says nothing once finalize has it.
    expect(await w.cut("completed", "success")).toEqual([]);
    expect(await w.finalize("completed", "failure")).toEqual(["dp-1"]);
    expect(await w.dp()).toMatchObject({ status: "failed", note: "Finalize pre-uploaded CLI release run ended failure." });
    // Nothing of cli is open any more: the next send is asked.
    await w.t.mutation(api.deployTargets.request, { api_token: TOKEN, team_id: w.team, target: "cli", sha: sha(3) } as any);
    expect((await w.dp("dp-2")).status).toBe("requested");
  });

  test("a run that passed and nothing published in three hours fails the deploy", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.fallenBackAndSent();
    await w.cut("completed", "success");
    expect((await w.t.mutation(internal.deployDispatch.sweep, {})).read).toEqual([]);
    expect((await w.dp()).status).toBe("running");
    const d = await w.dp();
    await w.patchDeploy({ dispatch: { ...d.dispatch, passed_at: Date.now() - PUBLISH_WAIT_MS - 1 } });
    await w.t.mutation(internal.deployDispatch.sweep, {});
    expect((await w.dp()).status).toBe("failed");
    expect((await w.dp()).note).toStartWith("The release was never published");
  });

  test("a pause cancels the cut while it builds, never a finalize that publishes", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.fallenBackAndSent();
    await w.t.run(async (ctx) => {
      await ctx.db.insert("deploy_pauses", { workspace: w.workspace, team_id: w.team, repository: REPO, by: { kind: "person", name: "Ana", user_id: w.user }, reason: "drill", created_at: Date.now() } as any);
    });
    // The cut's run starting under the pause is cancelled on GitHub.
    await w.cut("in_progress");
    expect(await w.scheduled("cancelRun")).toHaveLength(1);
    expect(await w.t.run(async (ctx) => await cancelForPause(ctx, w.workspace, REPO, "Ana", "drill"))).toEqual(["dp-1"]);
    // Once finalize has it, the pause leaves it to finish.
    await w.finalize("in_progress");
    expect(await w.t.run(async (ctx) => await cancelForPause(ctx, w.workspace, REPO, "Ana", "drill"))).toEqual([]);
    expect((await w.dp()).status).toBe("running");
  });

  test("only the live reader finishes it by a later commit", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.fallenBackAndSent();
    const other = await w.t.run(async (ctx) => await recordDeployMarker(ctx, { workspace: w.workspace, team_id: w.team, target: "cli", sha: sha(3), repository: REPO, source: "cast ship mark", at: Date.now() } as any));
    expect(other).not.toBe("dp-1");
    expect((await w.dp()).status).not.toBe("live");
  });

  test("of two fallback deploys, the one whose cut ran takes the release", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.fallenBackAndSent();
    await w.cut("in_progress");
    // A second fallback deploy, never sent, asked for after the first.
    await w.t.run(async (ctx) => {
      const first = (await ctx.db.query("deploys").collect()).find((d) => d.short_id === "dp-1")!;
      const { _id, _creationTime, workflow_run: _w, url: _u, ...rest } = first as any;
      await ctx.db.insert("deploys", { ...rest, short_id: "dp-3", status: "requested", dispatch: { state: "queued", at: Date.now(), workflow: "cut-cli-release.yml" }, created_at: Date.now() });
    });
    expect(await w.readLive(3, "1.2.0")).toBe("dp-1");
    expect((await w.dp()).status).toBe("live");
  });

  test("one cut at a time: a second fallback waits in the queue while the first is going out", async () => {
    const w = await world({ macSeen: Date.now() - ONLINE_MS - 1 });
    await w.fallenBackAndSent();
    // A second requested send of the target, its command unclaimed (asked past the open-deploy check), falls back too.
    await w.t.run(async (ctx) => {
      const first = (await ctx.db.query("deploys").collect())[0];
      const { _id, _creationTime, dispatch: _d, note: _n, ...rest } = first as any;
      const cmd = await ctx.db.insert("daemon_commands", { user_id: w.user, command: "line_deploy", args: JSON.stringify({ deploy: "dp-2" }), target_device_id: MAC, created_at: Date.now() } as any);
      await ctx.db.insert("deploys", { ...rest, short_id: "dp-2", status: "requested", send_command: cmd, created_at: Date.now() - FALLBACK_MS - 1 });
    });
    expect(await w.sweep()).toEqual({ moved: ["dp-2 to GitHub"] });
    expect(await w.next()).toEqual({ waiting: "dp-1 is going out" });
    expect((await w.dp("dp-2")).dispatch).toMatchObject({ state: "queued" });
  });
});

describe("the Mac hands a signed cut to Linux once", () => {
  for (const via of ["sweep", "next cut"]) {
    test(`a dead finalize stops blocking later cuts at its published deadline through the ${via}`, async () => {
      const repository = "codecast-sh/codecast";
      const { t, user, team, dp, sweep, patchDeploy } = await world({ repository });
      const file = Bun.TOML.parse(readFileSync(new URL("../../../.codecast/deploy.toml", import.meta.url), "utf8")) as any;
      const [linux] = parseDeployTargets({ target: file.target.filter((row: any) => row.name === "cli-finalize") }, []);
      const machine = "bbbb2222c0ffee02";
      await t.run(async ctx => { await ctx.db.insert("devices", { user_id: user, device_id: machine, label: machine, platform: "linux", last_seen: 1 } as any); });
      await t.mutation(api.deployTargets.publish, { api_token: TOKEN, team_id: team, repository, device_id: machine, root: "/repo",
        targets: [CLI, { ...linux, machine }] });
      const queue = async (deploy: string, n: number) => {
        await t.mutation(api.deploys.report, { api_token: TOKEN, deploy, device_id: MAC, status: "running", entering: "send" });
        const identity = { workflow_ref: sha(3), version: `1.2.${n}`, source_commit: sha(n) };
        return t.mutation(api.deployTargetRequest.queueFinalize, { api_token: TOKEN, device_id: MAC, deploy,
          inputs: { ...identity, artifact_manifest: JSON.stringify(identity), uploaded_after: new Date().toISOString(), ci_verdict: "{}", dry_run: false } });
      };
      const old = await queue("dp-1", 2);
      await patchDeploy({ status: "running", entered: "send", send_phase: "publishing" }, old);
      await patchDeploy({ status: "failed" });
      const next = await t.mutation(api.deployTargets.request, { api_token: TOKEN, team_id: team, target: "cli", sha: sha(3) });
      await sweep();
      await expect(queue(next.short_id, 3)).rejects.toThrow("already going out");
      await patchDeploy({ created_at: Date.now() - 2 * 60 * 60_000 - 1 }, old);
      if (via === "sweep") {
        await sweep();
        expect((await dp(old)).status).toBe("cancelled");
      }
      const fresh = await queue(next.short_id, 3);
      expect((await dp(fresh)).status).toBe("requested");
      expect((await dp(old)).status).toBe("cancelled");
      expect(linux.deadline).toBe(2 * 60 * 60_000);
      await expect(t.mutation(api.deploys.report, { api_token: TOKEN, deploy: old, device_id: machine, status: "running", send_phase: "publishing" })).rejects.toThrow();
    });
  }

  for (const end of ["late after move", "cut failed", "cut cancelled", "runner exited", "run stopped", "closed elsewhere",
    "claimed then live", "claimed then failed", "claimed then lost", "too late to queue"]) {
    test(`one Send clock for Mac and Linux: ${end}`, async () => {
      const repository = "codecast-sh/codecast";
      const { t, user, team, dp, patchDeploy, sweep, readLive } = await world({ repository });
      const first = "bbbb2222c0ffee02", second = "cccc3333c0ffee03";
      const linux = { name: "cli-finalize", command: "bun scripts/cli-release-finalize.ts $sha", machine: first,
        paths: [], policy: "press" as const, runs: "here" as const, live: { kind: "marker" as const }, deadline: 7_200_000 };
      for (const device_id of [first, second]) {
        await t.run(async ctx => { await ctx.db.insert("devices", { user_id: user, device_id, label: device_id, platform: "linux", last_seen: Date.now() } as any); });
        await t.mutation(api.deployTargets.publish, { api_token: TOKEN, team_id: team, repository, device_id, root: "/repo",
          targets: [CLI, linux, { ...linux, name: "mobile", standby: [second] }] });
      }
      const report = (deploy: string, device_id: string, extra: Record<string, unknown>) =>
        t.mutation(api.deploys.report, { api_token: TOKEN, deploy, device_id, ...extra });
      const send = { status: "running", entering: "send" };
      const minute = 60_000;
      const start = Date.now() - (end === "too late to queue" ? 86 : 60) * minute;
      const run = await t.run(ctx => ctx.db.insert("workflow_runs", {
        user_id: user, status: "running", current_node_id: "send", runner_device: MAC, started_at: start, updated_at: start,
        goal_override: "dp-1", node_statuses: [{ node_id: "send", status: "running", started_at: start }],
      } as any));
      await patchDeploy({ run_id: run });
      await report("dp-1", MAC, send);
      const deadline = start + 90 * minute;
      expect((await dp()).send_deadline).toBe(deadline);
      await report("dp-1", MAC, send);
      const identity = { workflow_ref: sha(3), version: "1.2.3", source_commit: sha(2) };
      const queued = t.mutation(api.deployTargetRequest.queueFinalize, { api_token: TOKEN, device_id: MAC, deploy: "dp-1",
        inputs: { ...identity, artifact_manifest: JSON.stringify(identity), uploaded_after: "today", ci_verdict: "{}", dry_run: false } });
      if (end === "too late to queue") {
        await expect(queued).rejects.toThrow("Too little time");
        return;
      }
      const job = await queued;
      expect(await dp(job)).toMatchObject({ finalize_parent: (await dp())._id, finalize_deadline: deadline - 5 * minute });
      await report(job, first, send);
      await report(job, first, { status: "running", send_phase: "preparing" });
      const claim = (machine: string) => report(job, machine, { status: "running", send_phase: "publishing" });
      if (end === "late after move") {
        await report(job, first, { status: "failed", note: "Stopped at Send: device busy: no space" });
        expect(await dp(job)).toMatchObject({ device_id: second, finalize_deadline: deadline - 5 * minute });
        await report(job, second, send);
        await report(job, second, { status: "running", send_phase: "preparing" });
        // 35 minutes later, before the next sweep.
        await patchDeploy({ send_deadline: deadline - 35 * minute });
        await patchDeploy({ finalize_deadline: deadline - 40 * minute }, job);
        await expect(claim(second)).rejects.toThrow("out of time");
        await sweep();
        expect((await dp()).status).toBe("failed");
      } else if (end.startsWith("claimed")) {
        await claim(first);
        expect(await t.query(api.deploys.get, { api_token: TOKEN, ref: job })).toMatchObject({
          publishing: true, finalize_deadline: deadline - 5 * minute,
        });
        await patchDeploy({ send_deadline: Date.now() - minute });
        await patchDeploy({ finalize_deadline: Date.now() - 6 * minute }, job);
        expect(await report("dp-1", MAC, { status: "failed" })).toMatchObject({ status: "running", waiting_for: job });
        await sweep();
        expect((await dp()).status).toBe("running");
        if (end === "claimed then live") {
          await report(job, first, { status: "live" });
          await readLive(2, "1.2.3");
          expect((await dp()).status).toBe("live");
          return;
        }
        if (end === "claimed then failed") await report(job, first, { status: "failed" });
        else await patchDeploy({ finalize_deadline: Date.now() - 16 * minute }, job);
        await sweep();
        expect((await dp()).status).toBe("failed");
        expect((await dp(job)).status).toBe(end === "claimed then lost" ? "cancelled" : "failed");
        return;
      } else if (end === "run stopped") {
        await t.run(ctx => closeDeployOfStoppedRun(ctx, { _id: run, goal_override: "dp-1" }, "stopped", Date.now()));
        expect((await dp()).status).toBe("cancelled");
      } else if (end === "closed elsewhere") {
        await patchDeploy({ status: "failed" });
        await expect(claim(first)).rejects.toThrow("closed");
        await sweep();
      } else {
        await report("dp-1", MAC, end === "runner exited" ? { exited: 1 } : { status: end === "cut cancelled" ? "cancelled" : "failed" });
      }
      expect((await dp(job)).status).toBe("cancelled");
      await expect(claim(first)).rejects.toThrow();
    });
  }

  async function sendWorld(lost: string, mobile = false) {
    const repository = "codecast-sh/codecast";
    const { t, user, team, dp, sweep, patchDeploy, deploys } = await world({ repository });
    const first = "bbbb2222c0ffee02", second = "cccc3333c0ffee03";
    const linux = { name: "cli-finalize", command: "bun scripts/cli-release-finalize.ts $sha", machine: first, paths: [], policy: "press" as const, runs: "here" as const, live: { kind: "marker" as const } };
    for (const device_id of [first, second]) {
      await t.run(async ctx => { await ctx.db.insert("devices", { user_id: user, device_id, label: device_id, platform: "linux", last_seen: Date.now() } as any); });
      if ((lost === "unpublished" && device_id === second) || (lost === "no primary" && device_id === first)) continue;
      await t.mutation(api.deployTargets.publish, { api_token: TOKEN, team_id: team, repository, device_id, root: "/repo",
        targets: [CLI, linux, { ...linux, name: "mobile", standby: lost === "alone" ? [] : [second] }] });
    }
    const running = (deploy: string, device_id: string, extra: Record<string, unknown>) =>
      t.mutation(api.deploys.report, { api_token: TOKEN, deploy, device_id, status: "running", ...extra });
    await running("dp-1", MAC, { entering: "send" });
    const identity = { workflow_ref: sha(3), version: "1.2.3", source_commit: sha(2) };
    const inputs = { ...identity, artifact_manifest: JSON.stringify(identity), uploaded_after: new Date().toISOString(), ci_verdict: "{}", dry_run: false };
    if (mobile) {
      await t.mutation(api.deployTargets.request, { api_token: TOKEN, team_id: team, target: "mobile", sha: sha(3) });
      return { t, dp, sweep, patchDeploy, first, second, running, inputs, job: "dp-2" };
    }
    const ask = (device_id: string) => t.mutation(api.deployTargetRequest.queueFinalize, { api_token: TOKEN, device_id, deploy: "dp-1", inputs });
    await expect(ask(second)).rejects.toThrow("Only the machine");
    const job = await ask(MAC);
    expect(await ask(MAC)).toBe(job);
    expect(await dp(job)).toMatchObject({ sha: sha(3), finalize_inputs: { workflow_ref: sha(3), source_commit: sha(2) } });
    expect(await deploys()).toHaveLength(2);
    return { t, dp, sweep, patchDeploy, first, second, running, inputs, job };
  }

  for (const lost of ["offline", "full", "disk", "fetch", "during checkout", "during build", "publishing", "unpublished", "no primary"]) {
    test(lost, async () => {
      const { t, dp, sweep, patchDeploy, first, second, running, inputs, job } = await sendWorld(lost);
      const prepare = async (machine: string) => {
        await running(job, machine, { entering: "send" });
        expect(await running(job, machine, { send_phase: "preparing" })).toMatchObject({ inputs });
      };
      if (lost === "full" || lost === "disk" || lost === "fetch") {
        await t.mutation(api.deploys.report, { api_token: TOKEN, deploy: job, device_id: first, status: "failed", note: lost === "fetch" ? "Stopped at Send: device cannot fetch commit: origin did not provide it within 90s; nothing was sent" : lost === "disk" ? "Stopped at Send: device short of disk: /tmp on disk 99% full" : "Stopped at Send: device busy: all slots taken" });
      } else {
        if (lost === "during checkout") await running(job, first, { entering: "send" });
        if (lost === "during build" || lost === "publishing") await prepare(first);
        if (lost === "publishing") await running(job, first, { send_phase: "publishing" });
        await patchDeploy({ updated_at: 1 }, job);
        await t.run(async ctx => {
          const devices = await ctx.db.query("devices").collect();
          await ctx.db.patch(devices.find(d => d.device_id === first)!._id, { last_seen: 1 });
        });
        await sweep();
      }
      const stays = lost === "publishing" || lost === "unpublished";
      expect((await dp(job)).device_id).toBe(stays ? first : second);
      if (!stays) {
        await prepare(second);
        await expect(running(job, first, { send_phase: "publishing" })).rejects.toThrow();
        await running(job, second, { send_phase: "publishing" });
        await expect(running(job, second, { send_phase: "publishing" })).rejects.toThrow();
      }
      expect(await sweep()).toEqual({ moved: [] });
      expect((await dp()).device_id).toBe(MAC);
    });
  }

  async function failedFinalize(inputs: { workflow_ref: string }, job: string, failure: string, error: string, onData: (chunk: string) => void) {
    const root = mkdtempSync(join(tmpdir(), "failed-finalize-"));
    const log = new JobLog(join(root, "step.log"), line => line);
    const step = await new LocalExecutor({} as any, root).runStep({
      key: "build", shell: "bash", cwd: root, env: { PATH: "/usr/bin:/bin", FAILURE: error },
      script: failure === "kill" ? `bash -c 'kill -KILL $$'; echo unreachable`
        : failure === "full" ? "printf x >/dev/full" : 'echo "$FAILURE" >&2; exit 1',
      deadline: Date.now() + 10_000, onLine: line => log.line(line),
    });
    log.line(`##[error]Process completed with exit code ${step.code}.`);
    await log.close();
    writeFileSync(join(root, "bun"), '#!/bin/bash\necho "$INPUTS"\n', { mode: 0o755 });
    writeFileSync(join(root, "cast"), `#!/bin/bash
while [[ $# -gt 1 ]]; do
  if [[ "$1" == --out ]]; then
    mkdir -p "$2/jobs"
    cp step.log "$2/jobs/finalize.log"
    break
  fi
  shift
done
echo 'finalize failed'
exit 1
`, { mode: 0o755 });
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../../scripts/cli-release-finalize.ts"), inputs.workflow_ref], {
      cwd: root, env: { PATH: root + ":/usr/bin:/bin", HOME: root, INPUTS: JSON.stringify(inputs), CAST_DEPLOY_ID: job },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err] = await Promise.all([child.stdout, child.stderr].map(stream => new Response(stream).text()));
    onData(out + err);
    return child.exited;
  }

  for (const target of ["mobile", "cli-finalize"]) {
    const mobile = target === "mobile";
    const extra = mobile ? ["checkout", "legacy"] : ["expired", "before preparing: full", "before preparing: kill", "before preparing: lockfile"];
    for (const scenario of ["full", "publishing", "lockfile", "alone", "heap", "kill", ...extra]) {
      test(`${target} runner reports a failed Send: ${scenario}`, async () => {
        const failure = scenario.replace(/^before preparing: /, "");
        const early = scenario !== failure;
        const { t, dp, sweep, patchDeploy, first, second, running, inputs, job } = await sendWorld(failure, mobile);
        const before = await dp(job);
        const posted: unknown[] = [];
        const attempt = async (device_id: string) => {
          const post = async (path: string, body: any) => {
            if (path === "/cli/signal/add") return posted.push(body);
            expect(path).toBe("/cli/line/deploy/report");
            return t.mutation(api.deploys.report, { api_token: TOKEN, device_id, ...body });
          };
          const command = mobile ? (failure === "legacy" ? "bash ota.sh" : "bash scripts/deploy-phase.sh mobile $sha") : "bun scripts/cli-release-finalize.ts $sha";
          const step = await runDeployStep({
            deploy: job, root: "/repo", profile: { command, target }, step: "send", read: dp, post, log: () => {},
            checkout: async () => ({ cwd: "/repo", release: async () => {} }),
            exec: async (_, _env, _cwd, onData) => {
              if (!early && !["checkout", "legacy"].includes(failure)) await running(job, device_id, { send_phase: "preparing" });
              if (failure === "publishing") await running(job, device_id, { send_phase: "publishing" });
              if (failure === "expired") await patchDeploy({ finalize_deadline: 1 }, job);
              const error = failure === "kill" ? "" : failure === "lockfile" ? "error: lockfile had changes, but lockfile is frozen"
                : failure === "heap" ? "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"
                : "ENOSPC: no space left on device, write";
              // Only failures after preparing can come from the workflow log.
              if (!early && !mobile && process.platform === "linux") return failedFinalize(inputs, job, failure, error, onData);
              onData(early ? error : error + "\n" + "warning: more output\n".repeat(100) + "error: build failed\n");
              return failure === "kill" ? 137 : 1;
            },
          });
          if (!mobile && failure === "lockfile") expect(step.note).toContain("lockfile had changes");
          expect((await dp(job)).sent_at).toBeTruthy();
          if (early) expect((await dp(job)).send_phase).toBeUndefined();
          return () => returnDeploy({ deploy: job, read: dp, post, runId: "run", note: step.note!.split("\n")[0],
            readRun: async () => ({ node_statuses: [{ node_id: "send", status: "failed" }] }) });
        };
        const finish = await attempt(first);
        const result = await finish();
        const d = await dp(job);
        if (["full", "heap", "kill", "checkout"].includes(failure)) {
          expect(result.movedTo).toBeTruthy();
          expect(d.note).toContain(failure === "kill" ? "SIGKILL" : failure === "heap" ? "heap out of memory" : "ENOSPC");
          expect(d).toMatchObject({ device_id: second, status: "requested" });
          expect(d.sent_at).toBeUndefined();
          expect(d.send_phase).toBeUndefined();
          expect(d.finalize_deadline).toBe(before.finalize_deadline);
          if (early) {
            const retry = await attempt(second);
            expect((await retry()).movedTo).toBeFalsy();
            expect((await dp(job)).status).toBe("failed");
            expect((await dp()).status).toBe("failed");
            const signals = await t.run(async ctx => (await ctx.db.system.query("_scheduled_functions").collect())
              .filter(f => f.name.includes("ingestAs")).map(f => f.args[0]));
            expect(posted).toHaveLength(0);
            expect(signals).toMatchObject([{ subject: "deploy:cli:send", issue: true }]);
          } else {
            await running(job, second, { entering: "send" });
            await running(job, second, { send_phase: "preparing" });
            await expect(finish()).rejects.toThrow("moved");
            await expect(running(job, first, { sent: true })).rejects.toThrow("moved");
            await running(job, second, { send_phase: "publishing" });
          }
        } else {
          expect(d).toMatchObject({ status: "failed", device_id: first });
          expect((await t.run(ctx => lastTriedDeploy(ctx, [d]))).last?.short_id).toBe(job);
        }
        expect(await sweep()).toEqual({ moved: [] });
      });
    }
  }

  for (const entry of ["target", "project"]) {
    test(`local CLI cut through ${entry} binds only its signing machine and queues Linux`, async () => {
      const repository = "codecast-sh/codecast";
      const { t, user, team, workspace, dp, deploys, sweep } = await world({ repository, skipRequest: true });
      const linux = "bbbb2222c0ffee02";
      const project_id = await t.run(async ctx => {
        await ctx.db.insert("devices", { user_id: user, device_id: linux, platform: "linux", last_seen: Date.now() } as any);
        const project = await ctx.db.insert("projects", { user_id: user, title: "Cast", team_id: team, workspace,
          line_profile: { root: "/src/codecast", finders: [], changed_at: 1, deploy: { target: "cli", command: CLI.command, trigger: "person" } } } as any);
        await ctx.db.insert("tasks", { user_id: user, workspace, team_id: team, title: "fix", status: "done", project_id: project,
          landed: { sha: sha(2), branch: "main", at: Date.now() - 1000 } } as any);
        return project;
      });
      await t.mutation(api.deployTargets.publish, { api_token: TOKEN, team_id: team, repository, device_id: linux, root: "/repo",
        targets: [CLI, { ...CLI, name: "cli-finalize", machine: linux, fallback_workflow: undefined }] });
      const ask = (api_token: string) => entry === "target"
        ? t.mutation(api.deployTargets.request, { api_token, team_id: team, repository, target: "cli", here: true })
        : t.mutation(api.deploys.request, { api_token, team_id: team, repository, project_id, here: true });
      await expect(ask(presentToken(TOKEN, linux))).rejects.toThrow("signing machine");
      await expect(ask(TOKEN)).rejects.toThrow("signing machine");
      expect(await deploys()).toHaveLength(0);
      const api_token = presentToken(TOKEN, MAC);
      const { short_id: deploy } = await ask(api_token);
      expect((await dp()).device_id).toBe(MAC);
      expect((await dp()).send_command).toBeUndefined();
      expect(await sweep()).toEqual({ moved: [] });
      await t.mutation(api.deploys.report, { api_token, deploy, status: "running", entering: "send", sha: sha(2) });
      // The previous job used a newer workflow. It says nothing about which source we can redeploy.
      await t.run(async ctx => {
        await ctx.db.insert("deploys", { short_id: "dp-99", workspace, team_id: team, target: "cli-finalize", repository,
          sha: sha(3), status: "live", created_at: 1, updated_at: 1, live_at: 1, source: "codecast", carries: [], event_ids: [] } as any);
      });
      const identity = { workflow_ref: sha(2), version: "1.2.3", source_commit: sha(2) };
      const job = await t.mutation(api.deployTargetRequest.queueFinalize, { api_token, deploy, device_id: MAC,
        inputs: { ...identity, artifact_manifest: JSON.stringify(identity), uploaded_after: "today", ci_verdict: "{}", dry_run: false } });
      expect(await dp(job)).toMatchObject({ device_id: linux, finalize_parent: (await dp())._id });
      expect((await dp(job)).send_command).toBeTruthy();
    });
  }

  for (const end of ["both report", "Mac gone", "cancelled", "both gone", "live"]) {
    test(`one CLI issue with the Linux cause: ${end}`, async () => {
      const { t, job, dp, first, running, sweep, patchDeploy } = await sendWorld("online");
      const posted: unknown[] = [];
      const fail = (deploy: string, device_id: string, note: string) => returnDeploy({ deploy, read: dp, runId: "run", note,
        readRun: async () => ({ node_statuses: [{ node_id: "send", status: "failed" }] }),
        post: async (path, body: any) => {
          if (path === "/cli/signal/add") return posted.push(body);
          return t.mutation(api.deploys.report, { api_token: TOKEN, device_id, ...body });
        } });
      await running(job, first, { entering: "send" });
      await running(job, first, { send_phase: "preparing" });
      if (end === "cancelled" || end === "live") {
        await t.mutation(api.deploys.report, { api_token: TOKEN, device_id: MAC, deploy: "dp-1", status: end });
        expect((await dp(job)).status).toBe("cancelled");
      }
      if (end === "both gone") await patchDeploy({ finalize_deadline: 1 }, job);
      else await fail(job, first, "exited 1: Linux build failed at bundling");
      if (end === "Mac gone") {
        const cut = await dp();
        expect(cut.status).toBe("failed");
        expect(cut.sent_at).toBeTruthy();
        expect(cut.note).toContain("Linux build failed at bundling");
      }
      if (end === "both report") await fail("dp-1", MAC, "Linux finalize failed. See its deploy above.");
      await sweep();
      await sweep();
      expect(posted).toHaveLength(0);
      const signals = await t.run(async ctx => (await ctx.db.system.query("_scheduled_functions").collect())
        .filter(f => f.name.includes("ingestAs")).map(f => f.args[0]));
      if (end === "cancelled" || end === "live") {
        expect(signals).toHaveLength(0);
        expect((await dp()).status).toBe(end);
      } else {
        expect((await dp()).status).toBe("failed");
        expect(signals).toHaveLength(1);
        expect(signals[0]).toMatchObject({ fingerprint: "deploy:workspace:cli:send", subject: "deploy:cli:send", issue: true });
        expect(signals[0].detail_md).toContain(end === "both gone" ? "timed out" : "Linux build failed at bundling");
      }
    });
  }

  for (const claimed of [false, true]) {
    test(`a pause between Mac stations respects Linux publication (claimed=${claimed})`, async () => {
      const { t, dp, first, job, patchDeploy, running } = await sendWorld("online");
      await running(job, first, { entering: "send" });
      await running(job, first, { send_phase: "preparing" });
      if (claimed) await running(job, first, { send_phase: "publishing" });
      // A cut between stations can be paused. Linux might still be publishing.
      await patchDeploy({ entered: undefined });
      const cut = await dp();
      await t.run(ctx => cancelForPause(ctx, cut.workspace, cut.repository!, "Ana", "pause"));
      expect((await dp()).status).toBe(claimed ? "running" : "cancelled");
      expect((await dp(job)).status).toBe(claimed ? "running" : "cancelled");
      if (!claimed) await expect(running(job, first, { send_phase: "publishing" })).rejects.toThrow();
    });
  }

  test("a pause cancels a queued Linux job and its cut even when only the standby published", async () => {
    const { t, dp, job, sweep } = await sendWorld("no primary");
    const cut = await dp();
    await t.run(async ctx => {
      const targets = await ctx.db.query("deploy_targets").collect();
      const state = (name: string) => targetState(ctx, targets.find(row => row.name === name)!);
      expect((await state("mobile")).can_deploy).toBe(true);
      expect(await state("cli-finalize")).toMatchObject({ can_deploy: false, can_redeploy_sha: false });
      await cancelForPause(ctx, cut.workspace, cut.repository!, "Ana", "pause");
    });
    await sweep();
    expect((await dp(job)).status).toBe("cancelled");
    expect((await dp()).status).toBe("cancelled");
  });
});
