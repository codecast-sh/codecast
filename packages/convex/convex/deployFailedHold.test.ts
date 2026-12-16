import { describe, expect, test } from "bun:test";
import { autoDeployTargetsCore, publish } from "./deployTargets";
import { recordDeployMarker, report } from "./deploys";
import { NOW, REPO, TEAM, TOKEN, WS, ctxFor, pushMain, seed, sha } from "./deployTargets.testkit";

// A failed deploy holds its commit back from the automatic deploys only when it ran (deployTargets.ts deployRan). On
// Dec 16 Union's dp-6075 failed in Send before its deploy.sh dispatched anything (the machine's daemon restarted to
// update itself), and production sent nothing for 75 minutes because the failure held its green commit. Synthetic data only.

const AUTO = { name: "production", command: "./deploy.sh --sha $sha", runs: "here", live: { kind: "marker" }, policy: "auto", paths: ["api/**"], ci_workflow: "runner:union-ci" };
const passed = (t: Record<string, any[]>, n: number) =>
  t.commit_ci.push({ _id: `rn_${t.commit_ci.length}`, workspace: WS, team_id: TEAM, repository: REPO, sha: sha(n), name: "union-ci", kind: "runner", run_kind: "main", status: "completed", conclusion: "success", started_at: NOW + t.commit_ci.length, updated_at: NOW });

/** Production live at 01, 02 waiting and green, and an automatic deploy of 02 failed with its run stopped at `failedAt`. */
async function failedAt(failedStep: "send" | "live", mark: (d: any) => void = () => {}) {
  const t = await seed();
  const ctx = ctxFor(t);
  await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [AUTO], device_id: "ana-mac", root: "/repo" });
  await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }], NOW - 90_000);
  await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(1), repository: REPO, source: "m", at: NOW - 80_000 });
  await pushMain(t, ctx, [{ n: 2, files: ["api/b.ts"] }], NOW - 60_000);
  passed(t, 2);
  const first = (await autoDeployTargetsCore(ctx))[0].deploy!;
  const d = t.deploys.find((x) => x.short_id === first);
  const steps = ["ci", "send", "gate", "rollout", "live"];
  const at = steps.indexOf(failedStep);
  const run = { _id: `run_${first}`, status: "failed", node_statuses: steps.map((node_id, i) => ({ node_id, status: i < at ? "completed" : i === at ? "failed" : "pending" })) };
  t.workflow_runs.push(run);
  Object.assign(d, { status: "failed", sha: sha(2), run_id: run._id, finished_at: Date.now() });
  mark(d);
  return { t, ctx, first };
}

describe("a failed deploy holds its commit only when it ran", () => {
  test("a deploy that failed in Send before it dispatched anything (runner died, device busy) holds nothing: the next pass sends the commit again", async () => {
    const { t, ctx, first } = await failedAt("send", (d) => { d.note = "Send did not run: the runner died during Send"; });
    const out = await autoDeployTargetsCore(ctx);
    expect(out).toEqual([{ target: "production", deploy: expect.any(String) }]);
    expect(out[0].deploy).not.toBe(first);
    expect(t.deploys.find((d) => d.short_id === out[0].deploy).sha).toBe(sha(2));
  });

  test("a runner that exited before its first step holds nothing", async () => {
    const { t, ctx, first } = await failedAt("send");
    const d = t.deploys.find((x) => x.short_id === first);
    delete d.run_id;
    const out = await autoDeployTargetsCore(ctx);
    expect(out).toEqual([{ target: "production", deploy: expect.any(String) }]);
  });

  test("a Send that named its deploy workflow's run holds the commit: the workflow ran and failed", async () => {
    const { ctx, first } = await failedAt("send", (d) => { d.url = "https://github.com/acme/app/actions/runs/123"; d.workflow_run = "123"; });
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: `${first} failed on ${sha(2).slice(0, 7)}` }]);
  });

  test("a Send whose command ran to a failing exit holds the commit, as the send step reports it", async () => {
    const { ctx, first } = await failedAt("send");
    await (report as any)._handler(ctx, { api_token: TOKEN, deploy: first, status: "running", sent: true });
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: `${first} failed on ${sha(2).slice(0, 7)}` }]);
  });

  test("a retry that never dispatched does not hide the failure before it that ran", async () => {
    const { t, ctx, first } = await failedAt("live");
    const retry = { ...t.deploys.find((x) => x.short_id === first), _id: "dp_retry", short_id: "dp-99", run_id: undefined, created_at: Date.now() + 1_000 };
    t.deploys.push(retry);
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: `${first} failed on ${sha(2).slice(0, 7)}` }]);
  });

  test("a deploy that failed at Live, after Send passed, holds the commit", async () => {
    const { ctx, first } = await failedAt("live");
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: `${first} failed on ${sha(2).slice(0, 7)}` }]);
  });
});
