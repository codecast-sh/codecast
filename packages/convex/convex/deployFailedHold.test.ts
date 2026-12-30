import { describe, expect, test } from "bun:test";
import { autoDeployTargetsCore, publish } from "./deployTargets";
import { onDeployStatus, recordDeployMarker, report } from "./deploys";
import { UNTRIED_COOLOFF_MS } from "./deploySendHold";
import { ME, NOW, REPO, TEAM, TOKEN, WS, ctxFor, pushMain, seed, sha } from "./deployTargets.testkit";

// A failed deploy holds its commit back from the automatic deploys only when it ran (deployTargets.ts deployRan). On
// Dec 16 Union's dp-6075 failed in Send before its deploy.sh dispatched anything (the machine's daemon restarted to
// update itself), and production sent nothing for 75 minutes because the failure held its green commit. Synthetic data only.

const HOUR = 3_600_000;
const AUTO = { name: "production", command: "./deploy.sh --sha $sha", runs: "here", live: { kind: "marker" }, policy: "auto", paths: ["api/**"], ci_workflow: "runner:union-ci" };
const passed = (t: Record<string, any[]>, n: number) =>
  t.commit_ci.push({ _id: `rn_${t.commit_ci.length}`, workspace: WS, team_id: TEAM, repository: REPO, sha: sha(n), name: "union-ci", kind: "runner", run_kind: "main", status: "completed", conclusion: "success", started_at: NOW + t.commit_ci.length, updated_at: NOW });

/** Production live at 01, 02 waiting and green, and an automatic deploy of 02 failed with its run stopped at `failedAt`. */
async function failedAt(failedStep: "send" | "live", mark: (d: any) => void = () => {}) {
  const t = await seed();
  const ctx = ctxFor(t);
  await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: [AUTO], device_id: "ana-mac", root: "/repo" });
  // Production went live hours ago, so a failed deploy can be dated anywhere in the last hour.
  await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }], NOW - 3 * HOUR - 90_000);
  await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(1), repository: REPO, source: "m", at: NOW - 3 * HOUR - 80_000 });
  await pushMain(t, ctx, [{ n: 2, files: ["api/b.ts"] }], NOW - 3 * HOUR - 60_000);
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
    const { t, ctx, first } = await failedAt("send", (d) => { d.note = "Send did not run: the runner died during Send"; d.created_at = Date.now() - UNTRIED_COOLOFF_MS - 1_000; });
    const out = await autoDeployTargetsCore(ctx);
    expect(out).toEqual([{ target: "production", deploy: expect.any(String) }]);
    expect(out[0].deploy).not.toBe(first);
    expect(t.deploys.find((d) => d.short_id === out[0].deploy).sha).toBe(sha(2));
  });

  test("a runner that exited before its first step holds nothing", async () => {
    const { t, ctx, first } = await failedAt("send");
    const d = t.deploys.find((x) => x.short_id === first);
    delete d.run_id;
    d.created_at = Date.now() - UNTRIED_COOLOFF_MS - 1_000;
    const out = await autoDeployTargetsCore(ctx);
    expect(out).toEqual([{ target: "production", deploy: expect.any(String) }]);
  });

  // A machine short of memory fails each Send in seconds (dp-6161, dp-6172, dp-6175 on Dec 16): the failure's own
  // kick must not ask again at once, and each further failure in a row waits twice as long.
  test("a failure that sent nothing is sent again only after a cool-off, which doubles for each one in a row", async () => {
    const { t, ctx, first } = await failedAt("send");
    const asked = t.deploys.length;
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: expect.stringContaining(`${first} failed before it sent anything (1 in a row)`) }]);
    expect(t.deploys.length).toBe(asked);
    // A second untried failure, after the first's cool-off: 10 minutes later is still inside the doubled wait.
    t.deploys.find((x) => x.short_id === first).created_at = Date.now() - 2 * UNTRIED_COOLOFF_MS;
    const again = { ...t.deploys.find((x) => x.short_id === first), _id: "dp_again", short_id: "dp-98", created_at: Date.now() - UNTRIED_COOLOFF_MS - 1_000 };
    t.deploys.push(again);
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: expect.stringContaining("dp-98 failed before it sent anything (2 in a row)") }]);
    again.created_at = Date.now() - 2 * UNTRIED_COOLOFF_MS - 1_000;
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", deploy: expect.any(String) }]);
  });

  test("the publisher is told a failure that sent nothing goes again, and one that ran waits for a newer commit", async () => {
    const { t, ctx, first } = await failedAt("send", (d) => { d.trigger = "schedule"; d.started_by = { kind: "person", name: "Ana", user_id: ME }; });
    await onDeployStatus(ctx, t.deploys.find((x) => x.short_id === first)._id);
    const ran = await failedAt("live", (d) => { d.trigger = "schedule"; d.started_by = { kind: "person", name: "Ana", user_id: ME }; });
    await onDeployStatus(ran.ctx, ran.t.deploys.find((x) => x.short_id === ran.first)._id);
    const said = (w: Record<string, any[]>) => (w.notifications ?? []).filter((n) => n.type === "auto_deploy_failed").map((n) => n.message);
    expect(said(t)).toEqual([expect.stringContaining("It sent nothing, so an automatic pass sends it again within the hour.")]);
    expect(said(ran.t)).toEqual([expect.stringContaining("production gets nothing new until a newer commit passes CI")]);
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

  // dp-7978 and dp-7965, Dec 22: GitHub had no macOS runner for the CLI cut, so its one job was cancelled after 16
  // minutes with nothing run, and the failure held its commit as if the cut had failed on it.
  test("a run no machine picked up holds nothing: the commit is sent again after the cool-off, and the publisher is told why", async () => {
    const { t, ctx, first } = await failedAt("send", (d) => {
      Object.assign(d, { url: "https://github.com/acme/app/actions/runs/123", workflow_run: "123", dispatch: { state: "sent", at: Date.now(), workflow: "cut.yml" }, no_runner: true, trigger: "schedule", started_by: { kind: "person", name: "Ana", user_id: ME } });
    });
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: expect.stringContaining(`${first} found no GitHub runner free (1 in a row)`) }]);
    const d = t.deploys.find((x) => x.short_id === first);
    await onDeployStatus(ctx, d._id);
    expect(t.notifications.map((n) => n.message)).toEqual([expect.stringContaining("Nothing ran, so an automatic pass sends it again within the hour.")]);
    d.created_at = Date.now() - UNTRIED_COOLOFF_MS - 1_000;
    const out = await autoDeployTargetsCore(ctx);
    expect(out).toEqual([{ target: "production", deploy: expect.any(String) }]);
    expect(t.deploys.find((x) => x.short_id === out[0].deploy).sha).toBe(sha(2));
  });

  test("a retry that never dispatched does not hide the failure before it that ran", async () => {
    const { t, ctx, first } = await failedAt("live");
    const retry = { ...t.deploys.find((x) => x.short_id === first), _id: "dp_retry", short_id: "dp-99", run_id: undefined, created_at: Date.now() + 1_000 };
    t.deploys.push(retry);
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: `${first} failed on ${sha(2).slice(0, 7)}` }]);
  });

  test("a deploy its own path cancelled is not sent again by itself, and a newer green commit goes at once", async () => {
    const { t, ctx, first } = await failedAt("live", (d) => { d.status = "running"; d.sent_at = Date.now(); });
    await (report as any)._handler(ctx, { api_token: TOKEN, deploy: first, status: "cancelled", note: "Stopped at Gate: cancelled" });
    expect(t.deploys.find((x) => x.short_id === first)).toMatchObject({ status: "cancelled", path_cancelled: true });
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: `${first} was cancelled on ${sha(2).slice(0, 7)}` }]);
    await pushMain(t, ctx, [{ n: 3, files: ["api/c.ts"] }], NOW);
    passed(t, 3);
    const out = await autoDeployTargetsCore(ctx);
    expect(t.deploys.find((x) => x.short_id === out[0].deploy)?.sha).toBe(sha(3));
  });

  test("a deploy that failed at Live, after Send passed, holds the commit", async () => {
    const { ctx, first } = await failedAt("live");
    expect(await autoDeployTargetsCore(ctx)).toEqual([{ target: "production", why: `${first} failed on ${sha(2).slice(0, 7)}` }]);
  });
});
