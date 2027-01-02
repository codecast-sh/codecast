import { beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { publisherOf } from "./deployTargetsState";
import { autoDeployTargetsCore, publish, request } from "./deployTargets";
import { recordDeployMarker } from "./deploys";
import { BO, BO_TOKEN, ME, NOW, REPO, TEAM, TOKEN, WS, ctxFor, pushMain, seed, sha, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

// A change run on another person's machine cannot send a target, and its stop names whose machine can
// (awaitDeploy.ts). Synthetic data only.
describe("who publishes a target (publisherOf)", () => {
  test("the publisher's name and their machine's display name; nulls for what is not recorded", async () => {
    const t = convexTest(schema, allModules);
    await t.run(async (ctx) => {
      const ana = await ctx.db.insert("users", { name: "Ana" });
      await ctx.db.insert("devices", { user_id: ana, device_id: "d1", label: "macOS - ana-mbp", platform: "darwin", display_name: "Ana's laptop", last_seen: 1 } as any);
      expect(await publisherOf(ctx, { publisher_user_id: ana, device_id: "d1" })).toEqual({ name: "Ana", machine: "Ana's laptop" });
      expect(await publisherOf(ctx, { publisher_user_id: ana, device_id: "gone" })).toEqual({ name: "Ana", machine: null });
      expect(await publisherOf(ctx, { publisher_user_id: ana })).toEqual({ name: "Ana", machine: null });
    });
  });
});

// A send runs on the target's machine as its publisher, and only a machine's owner can send it commands, so the publisher
// moves only with the machine (codecast's cli target sat "requested" for 40 to 50 minutes a send, 2026-12-16).
describe("a target pinned to one person's machine keeps that person as its publisher", () => {
  const AUTO = { name: "production", command: "./deploy.sh --sha $sha", runs: "here", live: { kind: "marker" }, policy: "auto", paths: ["api/**"], ci_workflow: "runner:union-ci", machine: "ana-mac" };
  const WEB = { name: "web", command: "./web.sh", runs: "here", live: { kind: "marker" }, policy: "auto", paths: ["web/**"] };
  const pub = (ctx: any, token: string, device: string, root: string) =>
    (publish as any)._handler(ctx, { api_token: token, team_id: TEAM, repository: REPO, targets: [AUTO, WEB], device_id: device, root });
  const row = (t: Record<string, any[]>, name: string) => t.deploy_targets.find((r) => r.name === name);
  // Commit 2 waits on main after the live commit 1, and the runner passed it: an automatic send is due.
  async function due() {
    const t = await seed();
    const ctx = ctxFor(t);
    await pub(ctx, TOKEN, "ana-mac", "/ana/repo");
    await pushMain(t, ctx, [{ n: 1, files: ["api/a.ts"] }], NOW - 90_000);
    await recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target: "production", sha: sha(1), repository: REPO, source: "m", at: NOW - 80_000 });
    await pushMain(t, ctx, [{ n: 2, files: ["api/b.ts"] }], NOW - 60_000);
    t.commit_ci.push({ _id: "rn_2", workspace: WS, team_id: TEAM, repository: REPO, sha: sha(2), name: "union-ci", kind: "runner", run_kind: "main", status: "completed", conclusion: "success", started_at: NOW, updated_at: NOW });
    return { t, ctx };
  }

  test("a publish from another person's machine keeps the pinned target's machine and publisher, and moves the rest", async () => {
    const t = await seed();
    const ctx = ctxFor(t);
    await pub(ctx, TOKEN, "ana-mac", "/ana/repo");
    await pub(ctx, BO_TOKEN, "bo-box", "/bo/repo");
    expect([row(t, "production").device_id, row(t, "production").root, String(row(t, "production").publisher_user_id)]).toEqual(["ana-mac", "/ana/repo", ME]);
    expect([row(t, "web").device_id, String(row(t, "web").publisher_user_id)]).toEqual(["bo-box", BO]);
    // The pinned machine's own publish places it as before.
    await pub(ctx, TOKEN, "ana-mac", "/ana/repo");
    expect([row(t, "production").device_id, String(row(t, "production").publisher_user_id)]).toEqual(["ana-mac", ME]);
  });

  test("after that publish, the automatic send still reaches the pinned machine, as its owner", async () => {
    const { t, ctx } = await due();
    await pub(ctx, BO_TOKEN, "bo-box", "/bo/repo");
    const out = await autoDeployTargetsCore(ctx);
    const asked = out.find((o) => o.target === "production");
    expect(asked).toEqual({ target: "production", deploy: expect.any(String) });
    const dp = t.deploys.find((d) => d.short_id === asked!.deploy);
    expect([dp.status, dp.device_id, String(dp.started_by.user_id)]).toEqual(["requested", "ana-mac", ME]);
    const cmd = t.daemon_commands.find((c) => c.command === "line_deploy" && JSON.parse(c.args).deploy === dp.short_id);
    expect([String(cmd?.user_id), cmd?.target_device_id]).toEqual([ME, "ana-mac"]);
  });

  test("a send the machine refuses writes no deploy, so it blocks no later send", async () => {
    const { t, ctx } = await due();
    // As an older server's publish left it: Bo named the publisher of a target that runs on Ana's machine.
    row(t, "production").publisher_user_id = BO;
    const refused = (await autoDeployTargetsCore(ctx)).find((o) => o.target === "production");
    expect(refused?.why).toContain("production runs on the machine that published it");
    await expect((request as any)._handler(ctx, { api_token: BO_TOKEN, team_id: TEAM, target: "production" })).rejects.toThrow(/runs on the machine that published it/);
    expect(t.deploys.filter((d) => d.target === "production" && d.status === "requested")).toEqual([]);
    expect(t.daemon_commands.filter((c) => c.command === "line_deploy")).toEqual([]);
    // Once Ana publishes the target is hers again, and nothing left behind holds the send.
    await pub(ctx, TOKEN, "ana-mac", "/ana/repo");
    expect((await autoDeployTargetsCore(ctx)).find((o) => o.target === "production")).toEqual({ target: "production", deploy: expect.any(String) });
  });
});
