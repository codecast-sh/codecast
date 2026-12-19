import { describe, expect, test } from "bun:test";
import { MERGE_SENDS, autoDeployTargetsCore, publish } from "./deployTargets";
import { recordDeployMarker } from "./deploys";
import { recordCommitCi } from "./deployTargetsCi";
import { NOW, REPO, TEAM, TOKEN, WS, ctxFor, pushMain, seed, sha } from "./deployTargets.testkit";

// A target that starts at merge (deploy.toml `start = "merge"`, ct-112573): codecast's cli release is cut the moment
// its commit lands, while CI runs, and two of its sends overlap, each at a newer commit. Synthetic data only.

const TARGET = (start?: "merge") => ({ name: "cli", command: "./release.sh --deploy-sha $sha", runs: "here", live: { kind: "marker" }, policy: "auto", paths: ["cli/**"], ci_workflow: "runner:union-ci", ...(start ? { start } : {}) });
const ci = (t: Record<string, any[]>, n: number, state: "running" | "passed" | "failed" | "infra") =>
  t.commit_ci.push({
    _id: `rn_${t.commit_ci.length}`, workspace: WS, team_id: TEAM, repository: REPO, sha: sha(n), name: "union-ci", kind: "runner", run_kind: "main",
    status: state === "running" ? "in_progress" : "completed", ...(state === "running" ? {} : { conclusion: state === "passed" ? "success" : state === "failed" ? "failure" : "infra" }),
    started_at: NOW + t.commit_ci.length, updated_at: NOW,
  });

async function world(start?: "merge") {
  const t = await seed();
  const ctx = ctxFor(t);
  await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [TARGET(start)], device_id: "ana-mac", root: "/repo" });
  await pushMain(t, ctx, [{ n: 1, files: ["cli/a.ts"] }], NOW - 3_600_000);
  await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "cli", sha: sha(1), repository: REPO, source: "m", at: NOW - 3_500_000 });
  return { t, ctx };
}
const cliOf = async (ctx: any) => (await autoDeployTargetsCore(ctx)).find((o) => o.target === "cli");
const deployOf = (t: Record<string, any[]>, short: string) => t.deploys.find((d) => d.short_id === short);
/** The machine picked the send up: its daemon claimed the command. */
const pickUp = (t: Record<string, any[]>, short: string) => {
  const d = deployOf(t, short);
  t.daemon_commands.find((c) => c._id === d.send_command).claimed_at = Date.now();
};

describe("a target that starts at merge", () => {
  test("publish keeps start on the target row", async () => {
    const { t } = await world("merge");
    expect(t.deploy_targets.find((r) => r.name === "cli").start).toBe("merge");
  });

  test("sends a commit whose CI is still running, at that commit; without start it waits for the verdict", async () => {
    for (const start of ["merge", undefined] as const) {
      const { t, ctx } = await world(start);
      await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
      ci(t, 2, "running");
      const out = await cliOf(ctx);
      if (start) {
        expect(out).toEqual({ target: "cli", deploy: expect.any(String) });
        expect(deployOf(t, out!.deploy!).sha).toBe(sha(2));
      } else expect(out?.deploy).toBeUndefined();
    }
  });

  test("never sends a commit whose CI failed or broke, and goes past it to an older running one", async () => {
    for (const bad of ["failed", "infra"] as const) {
      const { t, ctx } = await world("merge");
      await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
      ci(t, 2, bad);
      expect((await cliOf(ctx))?.deploy).toBeUndefined();
      await pushMain(t, ctx, [{ n: 3, files: ["cli/c.ts"] }], NOW - 30_000);
      ci(t, 3, bad);
      expect((await cliOf(ctx))?.deploy).toBeUndefined();
    }
    const { t, ctx } = await world("merge");
    await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
    ci(t, 2, "running");
    await pushMain(t, ctx, [{ n: 3, files: ["cli/c.ts"] }], NOW - 30_000);
    ci(t, 3, "failed");
    const out = await cliOf(ctx);
    expect(deployOf(t, out!.deploy!).sha).toBe(sha(2));
  });

  test(`up to ${MERGE_SENDS} sends at once, each at a newer commit than the one going out`, async () => {
    expect(MERGE_SENDS).toBe(2);
    const { t, ctx } = await world("merge");
    await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
    ci(t, 2, "running");
    const first = (await cliOf(ctx))!.deploy!;
    pickUp(t, first);
    // Nothing newer landed: the open send already carries main's newest commit.
    expect((await cliOf(ctx))?.why).toContain(`${first} is going out at ${sha(2).slice(0, 7)}`);
    await pushMain(t, ctx, [{ n: 3, files: ["cli/c.ts"] }], NOW - 30_000);
    ci(t, 3, "passed");
    const second = (await cliOf(ctx))!.deploy!;
    expect(second).not.toBe(first);
    expect(deployOf(t, second).sha).toBe(sha(3));
    expect(deployOf(t, first).status).toBe("requested");
    // Two open: a third commit waits for one of them to end.
    await pushMain(t, ctx, [{ n: 4, files: ["cli/d.ts"] }], NOW - 10_000);
    ci(t, 4, "running");
    const asked = t.deploys.length;
    expect((await cliOf(ctx))?.why).toBe(`${second} and ${first} are still going out`);
    expect(t.deploys.length).toBe(asked);
    pickUp(t, second);
    // The older one ends: the third goes beside the second.
    deployOf(t, first).status = "failed";
    expect(deployOf(t, (await cliOf(ctx))!.deploy!).sha).toBe(sha(4));
  });

  test("a target without start stays one send at a time", async () => {
    const { t, ctx } = await world();
    await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
    ci(t, 2, "passed");
    expect((await cliOf(ctx))?.deploy).toEqual(expect.any(String));
    await pushMain(t, ctx, [{ n: 3, files: ["cli/c.ts"] }], NOW - 30_000);
    ci(t, 3, "passed");
    const asked = t.deploys.length;
    expect((await cliOf(ctx))?.deploy).toBeUndefined();
    expect(t.deploys.length).toBe(asked);
  });

  test("a newer release that finished first carries the older send: the older one's marker does not reopen it", async () => {
    const { t, ctx } = await world("merge");
    await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
    ci(t, 2, "running");
    const older = (await cliOf(ctx))!.deploy!;
    pickUp(t, older);
    deployOf(t, older).created_at -= 1_000;
    await pushMain(t, ctx, [{ n: 3, files: ["cli/c.ts"] }], NOW - 30_000);
    ci(t, 3, "running");
    const newer = (await cliOf(ctx))!.deploy!;
    await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "cli", sha: sha(3), version: "1.1.3", deploy: newer, repository: REPO, source: "cast ship mark", at: Date.now() });
    expect(deployOf(t, older)).toMatchObject({ status: "cancelled", superseded_by: newer });
    // The older send's driver marks it at the release that carried it: it stays closed, and one deploy is live.
    expect(await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "cli", sha: sha(3), version: "1.1.3", deploy: older, repository: REPO, source: "cast ship mark", at: Date.now() })).toBe(newer);
    expect(deployOf(t, older)).toMatchObject({ status: "cancelled", superseded_by: newer });
    expect(t.deploys.filter((d) => d.status === "live" && d.sha === sha(3)).map((d) => d.short_id)).toEqual([newer]);
  });

  test("a second send goes on from the open send's commit, so no commit is counted twice", async () => {
    const { t, ctx } = await world("merge");
    await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
    ci(t, 2, "running");
    const first = (await cliOf(ctx))!.deploy!;
    pickUp(t, first);
    await pushMain(t, ctx, [{ n: 3, files: ["cli/c.ts"] }], NOW - 30_000);
    ci(t, 3, "running");
    const second = deployOf(t, (await cliOf(ctx))!.deploy!);
    expect(deployOf(t, first)).toMatchObject({ previous_sha: sha(1) });
    expect(second.previous_sha).toBe(sha(2));
    expect(second.commits.map((c: any) => c.sha)).toEqual([sha(3)]);
  });

  test("an older send no machine picked up is cancelled as superseded when a newer one is asked for", async () => {
    const { t, ctx } = await world("merge");
    await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
    ci(t, 2, "running");
    const first = (await cliOf(ctx))!.deploy!;
    await pushMain(t, ctx, [{ n: 3, files: ["cli/c.ts"] }], NOW - 30_000);
    ci(t, 3, "running");
    const second = (await cliOf(ctx))!.deploy!;
    expect(deployOf(t, first)).toMatchObject({ status: "cancelled", superseded_by: second });
    expect(deployOf(t, second).status).toBe("requested");
  });

  test("a redeploy or rollback going out holds the target", async () => {
    const { t, ctx } = await world("merge");
    t.deploys.push({ _id: "dep_rb", short_id: "dp-900", workspace: WS, team_id: TEAM, target: "cli", repository: REPO, status: "running", action: "rollback", sha: sha(1), event_ids: [], carries: [], created_at: Date.now(), updated_at: Date.now() });
    await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
    ci(t, 2, "running");
    expect(await cliOf(ctx)).toEqual({ target: "cli", why: "dp-900 (a rollback) is going out" });
  });

  test("a CI rerun's first report wakes the check, as a new run's does", async () => {
    const { t, ctx } = await world("merge");
    await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
    const kicks: string[] = [];
    ctx.scheduler = { runAfter: async (_ms: number, _ref: unknown, args: any) => { kicks.push(args.repository); return null; } };
    const run = (run_id: string, over: Record<string, unknown> = {}) => recordCommitCi(ctx, { repository: REPO, sha: sha(2), name: "union-ci", kind: "runner", run_kind: "main", host: "h", run_id, status: "in_progress", started_at: Date.now(), ...over } as any, TEAM);
    await run("r1");
    expect(kicks).toHaveLength(1);
    await run("r1");
    expect(kicks).toHaveLength(1);
    await run("r1", { status: "completed", conclusion: "failure" });
    expect(kicks).toHaveLength(2);
    await run("r2");
    expect(kicks).toHaveLength(3);
  });
});
