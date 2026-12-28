import { describe, expect, test } from "bun:test";
import { applyTaskUpdate } from "./agentTasks";
import { recordDeployMarker } from "./deploys";
import { insertTask } from "./lib/triggerInsert";
import { REPO, setup, SHA, withTarget } from "./deployRecord.testkit";

// Which deploy_live triggers a team's deploy wakes, by the folder the trigger runs in, and that one no deploy could
// ever wake is refused when it is armed (ct-121093). Synthetic data only.

const SHARED = "/Users/ana/src/app";
const UNSHARED = "/home/ana/work/app";

async function world(base: typeof setup = setup) {
  const s = await base();
  const { t, ids, ws } = s;
  const share = (path_prefix: string) =>
    t.run((ctx) => ctx.db.insert("directory_team_mappings", { user_id: ids.ana, path_prefix, team_id: ids.team, auto_share: true, created_at: 1 } as any));
  await share(SHARED);
  const arm = (project_path: string | undefined, filter: Record<string, any> = {}, user: any = ids.ana) => t.run(async (ctx) =>
    (await insertTask(ctx as any, user, { title: "After a deploy", prompt: "x", schedule_type: "event", project_path, event_filter: { event_type: "deploy_live", repository: REPO, ...filter } })).id);
  const edit = (id: any, args: Record<string, any>) => t.run(async (ctx) =>
    applyTaskUpdate(ctx as any, (await ctx.db.get(id)) as any, args as any, { userId: ids.ana, source: "cli" }));
  const goLive = async () => {
    await t.run((ctx) => recordDeployMarker(ctx, { workspace: ws, team_id: ids.team, target: "backend", sha: SHA, repository: REPO, source: "github", status: "live", at: Date.now() }));
    await s.settle();
  };
  const woken = async (id: any) => ((await t.run((ctx) => ctx.db.get(id))) as any).pending_events?.length === 1;
  return { ...s, share, arm, edit, goLive, woken };
}

describe("a deploy_live trigger naming the team's repository", () => {
  // The repository has no published target here, so arming cannot tell and lets both through.
  test("wakes only from a folder shared with the team the deploy belongs to", async () => {
    const w = await world();
    const shared = await w.arm(SHARED);
    const unshared = await w.arm(UNSHARED);
    await w.goLive();
    expect({ shared: await w.woken(shared), unshared: await w.woken(unshared) }).toEqual({ shared: true, unshared: false });
  });

  test("is refused from a folder outside that team, naming the team and the folder, and arms once the folder is shared", async () => {
    const w = await world(withTarget as any);
    await expect(w.arm(UNSHARED)).rejects.toThrow(/would never fire: deploy_live for acme\/app goes to Acme, and \/home\/ana\/work\/app is not in it.*cast teams mappings/);
    await expect(w.arm(undefined, { event_type: "main_red" })).rejects.toThrow(/a trigger with no folder is not in it/);
    await w.share(UNSHARED);
    const id = await w.arm(UNSHARED, { repository: "Acme/App" });
    await w.goLive();
    expect(await w.woken(id)).toBe(true);
  });

  test("cannot be moved to such a folder, and an edit that touches neither folder nor filter still saves", async () => {
    const w = await world(withTarget as any);
    const id = await w.arm(SHARED);
    await expect(w.edit(id, { project_path: UNSHARED })).rejects.toThrow(/would never fire/);
    await w.t.run((ctx) => ctx.db.patch(id, { project_path: UNSHARED }));
    expect(await w.edit(id, { prompt: "y" })).toMatchObject({ ok: true });
  });

  test("other events, another repository and a filter with none are not judged", async () => {
    const w = await world(withTarget as any);
    await w.arm(UNSHARED, { event_type: "pull_request" });
    await w.arm(UNSHARED, { repository: "acme/other" });
    await w.arm(UNSHARED, { repository: undefined });
  });

  test("someone outside the team is not told which team deploys the repository", async () => {
    const w = await world(withTarget as any);
    const eve = await w.t.run((ctx) => ctx.db.insert("users", { name: "Eve" }));
    await w.arm("/home/eve/app", {}, eve);
  });
});
