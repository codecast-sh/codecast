import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { recordDeployMarker } from "./deploys";
import { insertTask } from "./lib/triggerInsert";
import { REPO, setup, SHA, withTarget } from "./deployRecord.testkit";

// Which deploy_live triggers a team's deploy wakes, by the folder the trigger runs in, and that one which misses a
// published target's deploys says so when it is armed, edited, resumed or read (ct-121093). Synthetic data only.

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
  const edit = (id: any, args: Record<string, any>) => t.mutation(api.agentTasks.updateTask, { api_token: s.tokens.ana, task_id: id, ...args } as any);
  /** What `cast trigger show` reads, and what the add, update and resume routes answer with. */
  const note = async (id: any, api_token = s.tokens.ana) => {
    const [row] = await t.query(api.agentTasks.listTasks, { api_token, refs: [String(id)] }) as any[];
    expect((await t.query(internal.agentTasks.unheardDeploysOf, { api_token, task_id: id })).unheard_deploys).toBe(row?.unheard_deploys);
    return row?.unheard_deploys as string | undefined;
  };
  const goLive = async () => {
    await t.run((ctx) => recordDeployMarker(ctx, { workspace: ws, team_id: ids.team, target: "backend", sha: SHA, repository: REPO, source: "github", status: "live", at: Date.now() }));
    await s.settle();
  };
  const woken = async (id: any) => ((await t.run((ctx) => ctx.db.get(id))) as any).pending_events?.length === 1;
  return { ...s, share, arm, edit, note, goLive, woken };
}

describe("a deploy_live trigger naming the team's repository", () => {
  test("wakes only from a folder shared with the team the deploy belongs to", async () => {
    const w = await world();
    const shared = await w.arm(SHARED);
    const unshared = await w.arm(UNSHARED);
    await w.goLive();
    expect({ shared: await w.woken(shared), unshared: await w.woken(unshared) }).toEqual({ shared: true, unshared: false });
    expect(await w.note(unshared)).toBeUndefined(); // no published target, so nothing says what it misses
  });

  test("says which targets it misses from a folder outside that team, until the folder is shared", async () => {
    const w = await world(withTarget as any);
    const id = await w.arm(UNSHARED, { repository: "Acme/App" });
    expect(await w.note(id)).toMatch(/^deploy_live for acme\/app \(backend\) goes to Acme and will not wake this trigger: \/home\/ana\/work\/app is not in it\. .*cast teams mappings/);
    expect(await w.note(await w.arm(undefined, { event_type: "deploy_failed" }))).toMatch(/^deploy_failed for acme\/app \(backend\) goes to Acme .*a trigger with no folder is not in it/);
    await w.share(UNSHARED);
    expect(await w.note(id)).toBeUndefined();
    await w.goLive();
    expect(await w.woken(id)).toBe(true);
  });

  test("still arms and fires in a second team that published no target, and names the first team's", async () => {
    const w = await world(withTarget as any);
    const beta = await w.t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "Beta", invite_code: "BETA1234", created_at: 1 } as any);
      await ctx.db.insert("team_memberships", { user_id: w.ids.ana, team_id: team, role: "member", joined_at: 1 } as any);
      await ctx.db.insert("directory_team_mappings", { user_id: w.ids.ana, path_prefix: "/beta", team_id: team, auto_share: true, created_at: 1 } as any);
      return team;
    });
    const id = await w.arm("/beta");
    expect(await w.note(id)).toMatch(/\(backend\) goes to Acme and will not wake/);
    await w.mark("ana", { surface: "web", team_id: beta });
    expect(await w.woken(id)).toBe(true);
  });

  test("a working trigger whose folder leaves the team says so when read, edited and resumed", async () => {
    const w = await world(withTarget as any);
    const id = await w.arm(SHARED);
    expect(await w.note(id)).toBeUndefined();
    await w.t.run(async (ctx) => { for (const m of await ctx.db.query("directory_team_mappings").collect()) await ctx.db.delete(m._id); });
    expect(await w.note(id)).toMatch(/will not wake this trigger/);
    expect(await w.edit(id, { prompt: "y" })).toMatchObject({ ok: true });
    const token = { api_token: w.tokens.ana, task_id: id };
    await w.t.mutation(api.agentTasks.pauseTask, token);
    const post = (path: string, body: any) => w.t.fetch(path, { method: "POST", body: JSON.stringify(body) }).then((r: Response) => r.json());
    expect(await post("/cli/tasks/resume", token)).toMatchObject({ success: true, unheard_deploys: expect.stringMatching(/goes to Acme/) });
    expect(await post("/cli/tasks/update", { ...token, prompt: "z" })).toMatchObject({ success: true, unheard_deploys: expect.stringMatching(/goes to Acme/) });
    expect(await post("/cli/tasks/create", { api_token: w.tokens.ana, title: "t", prompt: "x", schedule_type: "event", project_path: UNSHARED, event_filter: { event_type: "deploy_live", repository: REPO } })).toMatchObject({ short_id: expect.any(String), unheard_deploys: expect.stringMatching(/goes to Acme/) });
  });

  test("a trigger for another event, repository, or target, or with no repository, has nothing to say", async () => {
    const w = await world(withTarget as any);
    // main_red and main_green go to the workspace mainRed.ts picks, whatever the targets' is.
    for (const filter of [{ event_type: "pull_request" }, { event_type: "main_red" }, { event_type: "main_green" }, { repository: "acme/other" }, { repository: undefined }]) expect(await w.note(await w.arm(UNSHARED, filter))).toBeUndefined();
    const web = await w.arm(UNSHARED);
    await w.t.run((ctx) => ctx.db.patch(web, { event_filter: { event_type: "deploy_live", repository: REPO, source: "web" } } as any));
    expect(await w.note(web)).toBeUndefined();
  });

  test("retired targets are not named and never crowd out a live one", async () => {
    const w = await world(withTarget as any);
    await w.t.run(async (ctx) => {
      const { _id, _creationTime, ...live } = (await ctx.db.query("deploy_targets").first()) as any;
      for (let i = 0; i < 60; i++) await ctx.db.insert("deploy_targets", { ...live, name: `a-old-${String(i).padStart(2, "0")}`, retired_at: 1 });
    });
    expect(await w.note(await w.arm(UNSHARED))).toMatch(/^deploy_live for acme\/app \(backend\) goes to Acme/);
  });

  test("someone outside the team is not told which team deploys the repository", async () => {
    const w = await world(withTarget as any);
    const eve = await w.t.run(async (ctx) => {
      const user = await ctx.db.insert("users", { name: "Eve" });
      await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken("deploy-record-eve"), name: "Test", created_at: 1, last_used_at: 1 });
      return user;
    });
    const id = await w.arm("/home/eve/app", {}, eve);
    expect(await w.note(id, "deploy-record-eve")).toBeUndefined();
  });
});
