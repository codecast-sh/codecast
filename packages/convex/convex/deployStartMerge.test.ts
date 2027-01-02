import { beforeEach, describe, expect, test } from "bun:test";
import { autoDeployTargetsCore, publish } from "./deployTargets";
import { onDeployStatus, report } from "./deploys";
import { recordDeployMarker } from "./deploys";
import { recordCommitCi } from "./deployTargetsCi";
import { NOW, REPO, TEAM, TOKEN, WS, ctxFor, pushMain, seed, sha, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

// A target that starts at merge (deploy.toml `start = "merge"`, ct-112573): codecast's cli release is cut the moment
// its commit lands, while CI runs, one send at a time. Synthetic data only.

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

  test("sends a commit no CI has started on yet, without waiting for the pool; without start it waits", async () => {
    for (const start of ["merge", undefined] as const) {
      const { t, ctx } = await world(start);
      await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
      const out = await cliOf(ctx);
      if (start) expect(deployOf(t, out!.deploy!).sha).toBe(sha(2));
      else expect(out?.deploy).toBeUndefined();
    }
  });

  test("a commit carried under a push whose head no CI has started on goes at that head", async () => {
    const { t, ctx } = await world("merge");
    await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }, { n: 3, files: ["docs/x.md"] }], NOW - 60_000);
    expect(deployOf(t, (await cliOf(ctx))!.deploy!).sha).toBe(sha(3));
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

  test("a failed cut is promised a second send while CI runs, never one whose CI failed", async () => {
    for (const [state, said] of [["running", "sends it once more within the hour, unless CI fails its commit first"], ["failed", "cli gets nothing new until a newer commit passes CI"], ["infra", "cli gets nothing new until a newer commit passes CI"]] as const) {
      const { t, ctx } = await world("merge");
      await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
      ci(t, 2, "running");
      const d = deployOf(t, (await cliOf(ctx))!.deploy!);
      if (state !== "running") Object.assign(t.commit_ci.at(-1), { status: "completed", conclusion: state === "failed" ? "failure" : "infra" });
      Object.assign(d, { status: "failed", sent_at: Date.now(), finished_at: Date.now(), note: "Stopped at Send: the build failed" });
      await onDeployStatus(ctx, d._id);
      const told = t.notifications.filter((n: any) => n.type === "auto_deploy_failed");
      expect(told.map((n: any) => n.message)).toEqual([expect.stringContaining(said)]);
      expect(told[0].message).not.toContain("passed CI,");
      d.finished_at = Date.now() - 11 * 60_000;
      const again = (await cliOf(ctx))?.deploy;
      if (state === "running") expect(deployOf(t, again!).sha).toBe(sha(2));
      else expect(again).toBeUndefined();
    }
  });

  test("one send at a time: a newer commit waits while one is open", async () => {
    const { t, ctx } = await world("merge");
    await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
    ci(t, 2, "running");
    const first = (await cliOf(ctx))!.deploy!;
    await pushMain(t, ctx, [{ n: 3, files: ["cli/c.ts"] }], NOW - 30_000);
    ci(t, 3, "passed");
    const asked = t.deploys.length;
    expect((await cliOf(ctx))?.deploy).toBeUndefined();
    expect(t.deploys.length).toBe(asked);
    deployOf(t, first).status = "failed";
    deployOf(t, first).sent_at = Date.now();
    expect(deployOf(t, (await cliOf(ctx))!.deploy!).sha).toBe(sha(3));
  });

  test("the next release is cut while Linux publishes the one before, for a later commit only, and goes out after it", async () => {
    const { t, ctx } = await world("merge");
    const open = () => t.deploys.filter((d) => d.target === "cli" && ["requested", "running"].includes(d.status)).map((d) => d.short_id);
    await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
    const first = (await cliOf(ctx))!.deploy!;
    Object.assign(deployOf(t, first), { status: "running", finalize_deploy: "dp-90", sent_at: Date.now() });
    // Nothing later waits: the commit going out is not sent twice.
    expect((await cliOf(ctx))?.deploy).toBeUndefined();
    await pushMain(t, ctx, [{ n: 3, files: ["cli/c.ts"] }], NOW - 30_000);
    const second = (await cliOf(ctx))!.deploy!;
    expect(deployOf(t, second).sha).toBe(sha(3));
    // The second has not handed over yet, so it holds the target for a third.
    await pushMain(t, ctx, [{ n: 4, files: ["cli/d.ts"] }], NOW - 10_000);
    expect((await cliOf(ctx))?.deploy).toBeUndefined();
    // The first goes live and the second stays on its way.
    await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "cli", sha: sha(2), repository: REPO, source: "m", deploy: first, at: Date.now() });
    expect(deployOf(t, first).status).toBe("live");
    expect(open()).toEqual([second]);
    expect((await cliOf(ctx))?.deploy).toBeUndefined();
    await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "cli", sha: sha(3), repository: REPO, source: "m", deploy: second, at: Date.now() });
    expect(deployOf(t, (await cliOf(ctx))!.deploy!).sha).toBe(sha(4));
  });

  test("a release cut elsewhere that goes live while a send runs closes it, and neither its runner nor its mark reopens it", async () => {
    const { t, ctx } = await world("merge");
    await pushMain(t, ctx, [{ n: 2, files: ["cli/b.ts"] }], NOW - 60_000);
    ci(t, 2, "running");
    const sent = (await cliOf(ctx))!.deploy!;
    pickUp(t, sent);
    deployOf(t, sent).created_at -= 1_000;
    await pushMain(t, ctx, [{ n: 3, files: ["cli/c.ts"] }], NOW - 30_000);
    // GitHub's fallback cut goes live at 03.
    const gh = await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "cli", sha: sha(3), version: "1.1.3", repository: REPO, source: "github: Cut", workflow_run: "acme/app/run/9", at: Date.now() });
    expect(gh).not.toBe(sent);
    expect(deployOf(t, sent)).toMatchObject({ status: "cancelled", superseded_by: gh });
    // The send's runner reports its step failing (its Live waited for a release that never named it).
    await (report as any)._handler(ctx, { api_token: TOKEN, deploy: sent, status: "failed", note: "Live never came" });
    expect(deployOf(t, sent)).toMatchObject({ status: "cancelled", superseded_by: gh, note: "Live never came" });
    // Its release script marks it at the release that carried it (cut-cli-release.sh already_live).
    expect(await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "cli", sha: sha(3), version: "1.1.3", deploy: sent, repository: REPO, source: "cast ship mark", at: Date.now() })).toBe(gh);
    expect(deployOf(t, sent)).toMatchObject({ status: "cancelled", superseded_by: gh });
    expect(t.deploys.filter((d) => d.status === "live" && d.sha === sha(3)).map((d) => d.short_id)).toEqual([gh]);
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
