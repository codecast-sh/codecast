import { beforeEach, describe, expect, test } from "bun:test";
import { autoDeployTargetsCore, publish } from "./deployTargets";
import { recordDeployMarker, report } from "./deploys";
import { SEND_HOLD_MAX_MS } from "./deploySendHold";
import { NOW, REPO, TEAM, TOKEN, WS, ctxFor, pushMain, seed, sha, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

// One send at a time per target (deploySendHold.ts). The case it comes from: a production auto-deploy was in Send on
// one Mac when a GitHub Deploy run of production went live, which closed it as superseded while its Send ran on; the
// next cron pass found nothing open and sent again onto the same starved Mac. Another target's send on that machine
// holds nothing: line-flows' publish held Union's production auto-deploy five minutes past its CI verdict (dp-6328,
// Dec 16). Synthetic data only.

const AUTO = (name: string, paths: string[]) => ({ name, command: "./deploy.sh --sha $sha", runs: "here", live: { kind: "marker" }, policy: "auto", paths, ci_workflow: "runner:union-ci" });
const passed = (t: Record<string, any[]>, n: number) =>
  t.commit_ci.push({ _id: `rn_${t.commit_ci.length}`, workspace: WS, team_id: TEAM, repository: REPO, sha: sha(n), name: "union-ci", kind: "runner", run_kind: "main", status: "completed", conclusion: "success", started_at: NOW + t.commit_ci.length, updated_at: NOW });

async function world() {
  const t = await seed();
  const ctx = ctxFor(t);
  await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [AUTO("production", ["api/**"]), AUTO("flows", ["flows/**"])], device_id: "ana-mac", root: "/repo" });
  // Live an hour ago, so a deploy can be dated as stuck for a while after it.
  await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts", "flows/a.ts"] }], NOW - 3_600_000 - 90_000);
  for (const target of ["production", "flows"]) await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target, sha: sha(1), repository: REPO, source: "m", at: NOW - 3_600_000 - 80_000 });
  await pushMain(t, ctx, [{ n: 2, files: ["api/b.ts"] }], NOW - 60_000);
  passed(t, 2);
  return { t, ctx };
}

/** The machine picked the deploy up: its line-deploy run is in Send. */
function inSend(t: Record<string, any[]>, short: string, startedAt = Date.now()) {
  const d = t.deploys.find((x) => x.short_id === short);
  const run = { _id: `run_${short}`, status: "running", node_statuses: [{ node_id: "ci", status: "completed" }, { node_id: "send", status: "running", started_at: startedAt }] };
  t.workflow_runs.push(run);
  Object.assign(d, { status: "running", run_id: run._id });
  return run;
}

describe("one send at a time per target", () => {
  test("a deploy closed as superseded while its Send still runs holds the next send until the Send ends", async () => {
    const { t, ctx } = await world();
    const first = (await autoDeployTargetsCore(ctx)).find((o) => o.target === "production")!.deploy!;
    const run = inSend(t, first);
    // A GitHub Deploy run of production goes live at another commit: the open auto deploy is closed as superseded.
    await pushMain(t, ctx, [{ n: 3, files: ["api/c.ts"] }], NOW - 30_000);
    const gh = await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(3), repository: REPO, source: "github: Deploy", workflow_run: "acme/app/run/77", at: Date.now() + 1_000 });
    expect(gh).not.toBe(first);
    expect(t.deploys.find((d) => d.short_id === first)).toMatchObject({ status: "cancelled", superseded_by: gh });
    await pushMain(t, ctx, [{ n: 4, files: ["api/d.ts"] }], NOW - 10_000);
    passed(t, 4);
    const asked = t.deploys.length;
    expect((await autoDeployTargetsCore(ctx)).find((o) => o.target === "production")).toEqual({ target: "production", why: `${first} is still sending on production's machine` });
    expect(t.deploys.length).toBe(asked);
    // The Send ends: the next pass sends.
    run.node_statuses[1].status = "failed";
    run.status = "failed";
    expect((await autoDeployTargetsCore(ctx)).find((o) => o.target === "production")).toEqual({ target: "production", deploy: expect.any(String) });
  });

  test("another target on the same machine goes while the send runs, and a send whose runner died frees its target in time", async () => {
    const { t, ctx } = await world();
    const first = (await autoDeployTargetsCore(ctx)).find((o) => o.target === "production")!.deploy!;
    const run = inSend(t, first);
    await pushMain(t, ctx, [{ n: 5, files: ["flows/b.ts"] }], NOW - 20_000);
    passed(t, 5);
    expect((await autoDeployTargetsCore(ctx)).find((o) => o.target === "flows")).toEqual({ target: "flows", deploy: expect.any(String) });
    // Closed while its Send runs on (superseded), it still holds production, until the Send has run past the cap.
    t.deploys.find((d) => d.short_id === first).status = "cancelled";
    await pushMain(t, ctx, [{ n: 8, files: ["api/f.ts"] }], NOW - 10_000);
    passed(t, 8);
    expect((await autoDeployTargetsCore(ctx)).find((o) => o.target === "production")).toEqual({ target: "production", why: `${first} is still sending on production's machine` });
    run.node_statuses[1].started_at = Date.now() - SEND_HOLD_MAX_MS - 1;
    t.deploys.find((d) => d.short_id === first).created_at = Date.now() - SEND_HOLD_MAX_MS - 1;
    expect((await autoDeployTargetsCore(ctx)).find((o) => o.target === "production")).toEqual({ target: "production", deploy: expect.any(String) });
  });

  test("one pass asks for every waiting target on one machine", async () => {
    const { t, ctx } = await world();
    await pushMain(t, ctx, [{ n: 6, files: ["flows/c.ts"] }], NOW - 20_000);
    passed(t, 6);
    const out = await autoDeployTargetsCore(ctx);
    expect(out.filter((o) => o.deploy).map((o) => o.target).sort()).toEqual(["flows", "production"]);
  });

  // dp-5774: its run sat in Send on a machine that could not make a worktree, and closing the deploy by hand did not
  // free production, because the run went on "sending" (Dec 15).
  test("a deploy closed as failed by hand while its Send runs ends the run, and the next pass sends", async () => {
    const { t, ctx } = await world();
    const first = (await autoDeployTargetsCore(ctx)).find((o) => o.target === "production")!.deploy!;
    // The deploy records the machine it was asked of, so a send holds only that machine until its run names its own.
    expect(t.deploys.find((d) => d.short_id === first).device_id).toBe("ana-mac");
    // Stuck in Send for half an hour before a person closes it: its send ran into nothing, so it goes again at once.
    t.deploys.find((d) => d.short_id === first).created_at = Date.now() - 30 * 60_000;
    const run = inSend(t, first);
    await pushMain(t, ctx, [{ n: 7, files: ["api/e.ts"] }], NOW - 10_000);
    passed(t, 7);
    await (report as any)._handler(ctx, { api_token: TOKEN, deploy: first, status: "failed", note: "ended so the next auto-send can go" });
    expect(run).toMatchObject({ status: "failed", fail_reason: `${first} was closed as failed: ended so the next auto-send can go` });
    expect((await autoDeployTargetsCore(ctx)).find((o) => o.target === "production")).toEqual({ target: "production", deploy: expect.any(String) });
  });
});
