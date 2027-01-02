import { beforeEach, describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { internal } from "./_generated/api";
import { autoDeployTargetsCore, publish } from "./deployTargets";
import { ciOf, deployCiRows, recordCommitCi } from "./deployTargetsCi";
import { onDeployStatus, recordDeployMarker } from "./deploys";
import { NOW, REPO, TEAM, TOKEN, WS, ctxFor, pushMain, seed, sha, viewOf, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

// Each deploy target reads its own deciding CI (`ci_workflow`, deployTargetsCi.ts deployCiRows): our runner by name,
// one workflow, or every GitHub run; auto-deploy sends the newest commit it passed. Synthetic data only.

describe("a target's deciding CI (ci_workflow)", () => {
  const AUTO = (ci_workflow?: string) => ({ name: "production", command: "./deploy.sh --sha $sha", runs: "here", live: { kind: "marker" }, policy: "auto", paths: ["api/**"], ...(ci_workflow ? { ci_workflow } : {}) });
  const github = (t: Record<string, any[]>, n: number, conclusion: string) =>
    t.commit_ci.push({ _id: `gh_${t.commit_ci.length}`, workspace: WS, team_id: TEAM, repository: REPO, sha: sha(n), name: "CI", kind: "workflow", path: ".github/workflows/ci.yml", status: "completed", conclusion, started_at: NOW + t.commit_ci.length, updated_at: NOW });
  const runner = (t: Record<string, any[]>, n: number, conclusion: string, extra: Record<string, unknown> = {}) =>
    t.commit_ci.push({ _id: `rn_${t.commit_ci.length}`, workspace: WS, team_id: TEAM, repository: REPO, sha: sha(n), name: "union-ci", kind: "runner", run_kind: "main", status: "completed", conclusion, started_at: NOW + t.commit_ci.length, updated_at: NOW, ...extra });

  async function waiting(ci_workflow?: string) {
    const t = await seed();
    const ctx = ctxFor(t);
    await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [AUTO(ci_workflow)], device_id: "ana-mac", root: "/repo" });
    await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }], NOW - 90_000);
    await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(1), repository: REPO, source: "m", at: NOW - 80_000 });
    await pushMain(t, ctx, [{ n: 2, files: ["api/b.ts"] }, { n: 3, files: ["api/c.ts"] }], NOW - 60_000);
    return { t, ctx };
  }
  const queueCi = async (ctx: any) => (await viewOf(ctx, "production"))[0].queue.groups.flatMap((g: any) => g.commits).map((c: any) => [c.sha.slice(0, 2), c.ci]).sort();

  test("a runner target reads its runner's main runs in its own workspace, and nothing of GitHub's", async () => {
    const { t, ctx } = await waiting("runner:union-ci");
    github(t, 3, "success");
    runner(t, 2, "success", { run_kind: "landing" });
    runner(t, 2, "success", { workspace: "team:other" });
    runner(t, 3, "failure");
    expect(await queueCi(ctx)).toEqual([["02", "none"], ["03", "failed"]]);
  });

  test("a commit the runner has not judged 10 minutes after its push is decided by GitHub's CI; a runner verdict always stands", async () => {
    const { t, ctx } = await waiting("runner:union-ci");
    github(t, 2, "success");
    github(t, 3, "failure");
    runner(t, 3, "success");
    const rows = async (n: number, now: number) => (await deployCiRows(ctx, WS, REPO, sha(n), "runner:union-ci", now)).map((r: any) => [r.kind, r.conclusion]);
    const pushed = Math.min(...t.commit_ci.filter((r) => r.kind === "workflow").map((r) => r.started_at));
    // Within 10 minutes of the push the runner is waited on; past it, GitHub's green run decides 02.
    expect(await rows(2, pushed + 9 * 60_000)).toEqual([]);
    expect(await rows(2, pushed + 11 * 60_000)).toEqual([["workflow", "success"]]);
    // 03 has the runner's verdict: it stands over GitHub's red run however late.
    expect(await rows(3, pushed + 60 * 60_000)).toEqual([["runner", "success"]]);
    // The queue reads the live clock: once GitHub's runs are 20 minutes old, 02 passes on GitHub's run.
    expect(await queueCi(ctx)).toEqual([["02", "none"], ["03", "passed"]]);
    for (const r of t.commit_ci) if (r.kind === "workflow") r.started_at -= 20 * 60_000;
    expect(await queueCi(ctx)).toEqual([["02", "passed"], ["03", "passed"]]);
  });

  test("GitHub's ci.yml finishing schedules a runner target's check for the moment the fallback can decide", async () => {
    const { ctx } = await waiting("runner:union-ci");
    const asked: Array<{ wait: number; repository: string }> = [];
    ctx.scheduler = { runAfter: async (wait: number, _ref: unknown, args: any) => { asked.push({ wait, repository: args.repository }); return null; } };
    const run = { repository: REPO, sha: sha(2), name: "CI", kind: "workflow" as const, path: ".github/workflows/ci.yml", status: "completed", conclusion: "success" };
    await recordCommitCi(ctx, { ...run, started_at: Date.now() - 4 * 60_000 }, TEAM);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.wait).toBeGreaterThan(5 * 60_000);
    expect(asked[0]!.wait).toBeLessThanOrEqual(6 * 60_000);
    // Another workflow's run (a release, a deploy) is no fallback verdict: it schedules nothing.
    await recordCommitCi(ctx, { ...run, sha: sha(3), name: "Cut", path: ".github/workflows/cut-cli-release.yml", started_at: Date.now() }, TEAM);
    expect(asked).toHaveLength(1);
  });

  test("a runner target reads a passed landing run main took as its own, and no other landing run", async () => {
    const { t, ctx } = await waiting("runner:union-ci");
    runner(t, 2, "success", { run_kind: "landing", main_verdict_at: NOW });
    runner(t, 3, "failure", { run_kind: "landing", main_verdict_at: NOW });
    expect(await queueCi(ctx)).toEqual([["02", "passed"], ["03", "none"]]);
  });

  test("a target that names no CI reads GitHub's runs and never the runner's", async () => {
    const { t, ctx } = await waiting();
    runner(t, 3, "success");
    github(t, 2, "success");
    expect(await queueCi(ctx)).toEqual([["02", "passed"], ["03", "none"]]);
  });

  test("auto-deploy asks for the newest waiting commit whose deciding CI passed, at that sha", async () => {
    const { t, ctx } = await waiting("runner:union-ci");
    runner(t, 2, "success");
    runner(t, 3, "failure");
    const out = await autoDeployTargetsCore(ctx);
    expect(out).toEqual([{ target: "production", deploy: expect.any(String) }]);
    expect(t.deploys.find((d) => d.short_id === out[0].deploy).sha).toBe(sha(2));
  });

  test("an automatic deploy is recorded as one, and its failure tells the person it ran as what happens to its commit", async () => {
    const { t, ctx } = await waiting("runner:union-ci");
    runner(t, 2, "success");
    const asked = (await autoDeployTargetsCore(ctx))[0].deploy!;
    const dp = t.deploys.find((d) => d.short_id === asked);
    expect(dp.trigger).toBe("schedule");
    expect(dp.started_by.user_id).toBeDefined();
    Object.assign(dp, { status: "failed", sent_at: Date.now(), note: "Stopped at Send: gh is not authenticated: gh auth login\nexited 1" });
    await onDeployStatus(ctx, dp._id);
    const told = (t.notifications ?? []).filter((n: any) => n.type === "auto_deploy_failed");
    expect(told).toHaveLength(1);
    expect(String(told[0].recipient_user_id)).toBe(String(dp.started_by.user_id));
    expect(told[0].message).toContain(`${asked}, the automatic deploy of production at ${sha(2).slice(0, 7)}, failed: Stopped at Send: gh is not authenticated: gh auth login. Its machine may be at fault, so an automatic pass sends it once more within the hour, unless CI fails its commit first.`);
    expect(told[0].link).toBe(`/deploys?deploy=${asked}`);
  });

  test("infra is no pass and no failure: the cron waits on it, then sends once a newer commit passes", async () => {
    const { t, ctx } = await waiting("runner:union-ci");
    runner(t, 2, "infra");
    runner(t, 3, "infra");
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: expect.stringContaining("no waiting commit's CI passed") }]);
    expect(t.deploys.filter((d) => d.status === "failed")).toEqual([]);
    runner(t, 3, "success");
    const out = await autoDeployTargetsCore(ctx);
    expect(t.deploys.find((d) => d.short_id === out[0].deploy).sha).toBe(sha(3));
  });

  test("an older green commit's failed deploy never holds back a newer commit that passes after it", async () => {
    const { t, ctx } = await waiting("runner:union-ci");
    runner(t, 2, "success");
    const first = (await autoDeployTargetsCore(ctx))[0].deploy!;
    const dp = t.deploys.find((d) => d.short_id === first);
    expect(dp.sha).toBe(sha(2));
    Object.assign(dp, { status: "failed", sent_at: Date.now() });
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: expect.stringContaining(`${first} failed on ${sha(2).slice(0, 7)}`) }]);
    runner(t, 3, "success");
    const out = await autoDeployTargetsCore(ctx);
    expect(t.deploys.find((d) => d.short_id === out[0].deploy).sha).toBe(sha(3));
  });

  test("when no waiting commit passed, a newer main commit the runner passed goes, though it touches none of its paths: the runner tested the whole tree", async () => {
    const { t, ctx } = await waiting("runner:union-ci");
    runner(t, 3, "failure");
    await pushMain(t, ctx, [{ n: 4, files: ["docs/fix.md"] }, { n: 5, files: ["docs/bump.md"] }], NOW - 30_000);
    runner(t, 4, "success");
    const out = await autoDeployTargetsCore(ctx);
    expect(out).toEqual([{ target: "production", deploy: expect.any(String) }]);
    expect(t.deploys.find((d) => d.short_id === out[0].deploy).sha).toBe(sha(4));
  });

  test("a runner target sends the newest green main commit after its oldest waiting one, though a newer waiting commit is red and it touches none of its paths", async () => {
    const { t, ctx } = await waiting("runner:union-ci");
    runner(t, 2, "success");
    runner(t, 3, "failure");
    await pushMain(t, ctx, [{ n: 4, files: ["docs/fix.md"] }], NOW - 40_000);
    await pushMain(t, ctx, [{ n: 5, files: ["api/e.ts"] }], NOW - 30_000);
    runner(t, 4, "success");
    runner(t, 5, "failure");
    const out = await autoDeployTargetsCore(ctx);
    expect(out).toEqual([{ target: "production", deploy: expect.any(String) }]);
    expect(t.deploys.find((d) => d.short_id === out[0].deploy).sha).toBe(sha(4));
  });

  test("a failed deploy holds a runner target only until a newer main commit passes, whether or not that commit touches its paths", async () => {
    const { t, ctx } = await waiting("runner:union-ci");
    runner(t, 2, "success");
    runner(t, 3, "failure");
    const first = (await autoDeployTargetsCore(ctx))[0].deploy!;
    Object.assign(t.deploys.find((d) => d.short_id === first), { status: "failed", sent_at: Date.now() });
    await pushMain(t, ctx, [{ n: 4, files: ["docs/fix.md"] }, { n: 5, files: ["api/e.ts"] }], NOW - 30_000);
    runner(t, 5, "failure");
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: expect.stringContaining(`${first} failed on ${sha(2).slice(0, 7)}`) }]);
    runner(t, 4, "success");
    const out = await autoDeployTargetsCore(ctx);
    expect(out).toEqual([{ target: "production", deploy: expect.any(String) }]);
    expect(t.deploys.find((d) => d.short_id === out[0].deploy).sha).toBe(sha(4));
  });

  test("GitHub CI runs only what a push touched, so a later green docs-only commit never stands in for a red waiting one", async () => {
    for (const ci_workflow of [undefined, "ci.yml"]) {
      const { t, ctx } = await waiting(ci_workflow);
      github(t, 3, "failure");
      await pushMain(t, ctx, [{ n: 4, files: ["docs/fix.md"] }], NOW - 30_000);
      github(t, 4, "success");
      expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: expect.stringContaining("no waiting commit's CI passed") }]);
      expect(t.deploys.filter((d) => d.status === "requested")).toEqual([]);
    }
  });

  test("CI runs once per push, on its head: a commit carried under a later head takes that push's run and goes at the head", async () => {
    const { t, ctx } = await waiting();
    await pushMain(t, ctx, [{ n: 4, files: ["api/d.ts"] }, { n: 5, files: ["docs/pin.md"] }], NOW - 30_000);
    github(t, 5, "success");
    const out = await autoDeployTargetsCore(ctx);
    expect(out).toEqual([{ target: "production", deploy: expect.any(String) }]);
    expect(t.deploys.find((d) => d.short_id === out[0].deploy).sha).toBe(sha(5));
  });

  test("a target that sends its tree goes once the push carrying its newest waiting commit passed on its head", async () => {
    const { t, ctx } = await seed().then(async (t) => ({ t, ctx: ctxFor(t) }));
    await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [{ ...AUTO(), command: "./deploy.sh" }], device_id: "ana-mac", root: "/repo" });
    await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }], NOW - 90_000);
    await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(1), repository: REPO, source: "m", at: NOW - 80_000 });
    await pushMain(t, ctx, [{ n: 2, files: ["api/b.ts"] }, { n: 3, files: ["docs/pin.md"] }], NOW - 60_000);
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: expect.stringContaining("is none") }]);
    github(t, 3, "success");
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", deploy: expect.any(String) }]);
  });

  test("a later push's green head never speaks for a commit an earlier push carried", async () => {
    const { t, ctx } = await waiting();
    await pushMain(t, ctx, [{ n: 4, files: ["docs/later.md"] }], NOW - 30_000);
    github(t, 4, "success");
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: expect.stringContaining("no waiting commit's CI passed") }]);
  });

  test("a green main commit older than the newest waiting commit never stands in for it", async () => {
    const t = await seed();
    const ctx = ctxFor(t);
    await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [AUTO("runner:union-ci")], device_id: "ana-mac", root: "/repo" });
    await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }], NOW - 90_000);
    await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(1), repository: REPO, source: "m", at: NOW - 80_000 });
    await pushMain(t, ctx, [{ n: 2, files: ["docs/x.md"] }, { n: 3, files: ["api/c.ts"] }], NOW - 60_000);
    runner(t, 2, "success");
    runner(t, 3, "failure");
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: expect.stringContaining("no waiting commit's CI passed") }]);
  });

  test("a target whose command sends its tree, not a sha, goes only once main's newest waiting commit passed", async () => {
    const t = await seed();
    const ctx = ctxFor(t);
    await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [{ ...AUTO("runner:union-ci"), command: "./release.sh" }], device_id: "ana-mac", root: "/repo" });
    await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }], NOW - 90_000);
    await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(1), repository: REPO, source: "m", at: NOW - 80_000 });
    await pushMain(t, ctx, [{ n: 2, files: ["api/b.ts"] }, { n: 3, files: ["api/c.ts"] }], NOW - 60_000);
    runner(t, 2, "success");
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: `CI on ${sha(3).slice(0, 7)}, main's newest waiting commit, is none` }]);
    runner(t, 3, "success");
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", deploy: expect.any(String) }]);
  });

  test("a tree-sending target's failed deploy holds it, whether it recorded a head that touches none of its paths or no commit at all", async () => {
    for (const recorded of ["head", "none"] as const) {
      const t = await seed();
      const ctx = ctxFor(t);
      await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [{ ...AUTO("runner:union-ci"), command: "./release.sh" }], device_id: "ana-mac", root: "/repo" });
      await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }], NOW - 90_000);
      await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(1), repository: REPO, source: "m", at: NOW - 80_000 });
      await pushMain(t, ctx, [{ n: 2, files: ["api/b.ts"] }, { n: 3, files: ["docs/readme.md"] }], NOW - 60_000);
      runner(t, 2, "success");
      const asked = (await autoDeployTargetsCore(ctx))[0].deploy!;
      const dp = t.deploys.find((d) => d.short_id === asked);
      Object.assign(dp, { status: "failed", sent_at: Date.now() });
      if (recorded === "head") dp.sha = sha(3);
      else delete dp.sha;
      const again = await autoDeployTargetsCore(ctx);
      expect(again).toEqual([{ target: "production", why: expect.stringContaining(`${asked} failed`) }]);
    }
  });

  test("a commit's CI link names the run that failed, never a run where the runner broke", async () => {
    const { t, ctx } = await waiting("runner:union-ci");
    runner(t, 2, "infra", { url: "https://ci/broke" });
    expect(await ciOf(ctx, WS, REPO, sha(2), "runner:union-ci")).toMatchObject({ state: "none" });
    runner(t, 2, "failure", { name: "union-ci", url: "https://ci/red", started_at: NOW + 100 });
    t.commit_ci.push({ _id: "gh_x", workspace: WS, team_id: TEAM, repository: REPO, sha: sha(2), name: "Lint", kind: "workflow", path: ".github/workflows/lint.yml", status: "completed", conclusion: "infra", url: "https://ci/infra", started_at: NOW, updated_at: NOW });
    t.commit_ci.push({ _id: "gh_y", workspace: WS, team_id: TEAM, repository: REPO, sha: sha(2), name: "CI", kind: "workflow", path: ".github/workflows/ci.yml", status: "completed", conclusion: "failure", url: "https://ci/gh-red", started_at: NOW + 1, updated_at: NOW });
    expect(await ciOf(ctx, WS, REPO, sha(2))).toMatchObject({ state: "failed", url: "https://ci/gh-red" });
  });

  describe("an auto target is checked the moment what decides it moves, not at the cron (kickAutoDeploy)", () => {
    async function watched() {
      const w = await waiting("runner:union-ci");
      const kicks: any[] = [];
      w.ctx.scheduler = { runAfter: async (ms: number, ref: any, args: any) => { kicks.push({ name: getFunctionName(ref), args, ms }); return null; } };
      // Checks asked for now; GitHub's ci.yml finishing asks for one later, at the fallback's moment (tested above).
      const checks = () => kicks.filter((k) => k.ms === 0 && k.name === getFunctionName(internal.deployTargets.autoDeployTargets)).map((k) => k.args);
      return { ...w, checks };
    }
    const verdict = (n: number, over: Record<string, unknown> = {}) => ({ repository: REPO, sha: sha(n), name: "union-ci", kind: "runner" as const, run_kind: "main" as const, host: "h", run_id: `r${n}`, status: "completed", conclusion: "success", started_at: NOW, ...over });

    test("a finished main verdict of the deciding runner checks its repository; a run still going, a landing run, a run it does not read and a backfill do not", async () => {
      const { ctx, checks } = await watched();
      await recordCommitCi(ctx, verdict(3, { status: "in_progress", conclusion: undefined }), TEAM);
      await recordCommitCi(ctx, verdict(3, { run_kind: "landing", run_id: "l3" }), TEAM);
      await recordCommitCi(ctx, { repository: REPO, sha: sha(3), name: "CI", kind: "workflow", path: ".github/workflows/ci.yml", status: "completed", conclusion: "success", started_at: NOW }, TEAM);
      await recordCommitCi(ctx, verdict(2), TEAM, { backfill: true });
      expect(checks()).toEqual([]);
      await recordCommitCi(ctx, verdict(3, { started_at: NOW + 1 }), TEAM);
      expect(checks()).toEqual([{ repository: REPO }]);
    });

    test("main moving checks its repository", async () => {
      const { t, ctx, checks } = await watched();
      await pushMain(t, ctx, [{ n: 4, files: ["api/d.ts"] }], NOW);
      expect(checks()).toEqual([{ repository: REPO }]);
    });

    test("a deploy in the repository that goes live, recorded by a marker or a live reader, checks it; one still running does not", async () => {
      const { ctx, checks } = await watched();
      await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(2), repository: REPO, source: "m", status: "running", at: NOW });
      expect(checks()).toEqual([]);
      await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(2), repository: REPO, source: "m", at: NOW + 1 });
      expect(checks()).toEqual([{ repository: REPO }]);
    });

    test("a burst of checks asks for one deploy: every check after the first finds it open", async () => {
      const { t, ctx } = await watched();
      runner(t, 3, "success");
      const outs = [await autoDeployTargetsCore(ctx, REPO), await autoDeployTargetsCore(ctx, REPO), await autoDeployTargetsCore(ctx)];
      expect(outs).toEqual([[{ target: "production", deploy: expect.any(String) }], [], []]);
      expect(t.deploys.filter((d) => d.trigger === "schedule")).toHaveLength(1);
    });

    test("a check of one repository leaves another repository's targets alone", async () => {
      const { t, ctx } = await watched();
      runner(t, 3, "success");
      expect(await autoDeployTargetsCore(ctx, "acme/other")).toEqual([]);
      expect(t.deploys.filter((d) => d.trigger === "schedule")).toHaveLength(0);
    });
  });
});
