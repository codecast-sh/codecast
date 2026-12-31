// The remaining doors (docs/architecture/changes.md CH9 to CH11): deploys that fail, roll back or skip a target, a stopped run, late pull request news, older casts.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { REPO } from "./codeChanges.testkit";
import { SHA } from "./changeAuthority.testkit";
import { changeForPull } from "./lib/codeChangePull";
import { askLandingCore, checkMergeCore } from "./orgLineMerge";
import { BRANCH, refused, setUp, type W } from "./changeRules.testkit";

const X = SHA("1");
const ask = (w: W, run: any, head = X, who: any = w.ann) => w.on((ctx) => askLandingCore(ctx, who, { run_id: String(run), head_sha: head, going: true })).then((r) => r.refused ?? "allowed", (e) => `threw ${e.message}`);
const check = (w: W, run: any) => w.on((ctx) => checkMergeCore(ctx, w.ann, String(run))).then(() => "allowed", (e) => String(e.message));
const merge = (w: W, number: number, head = X) => w.t.mutation(internal.changeMerges.askMerge, { repository: REPO, pr_number: number, head_sha: head });

describe("doors", () => {
  test("a run without a change on a change's branch lands nothing: open, dropped, landed since", async () => {
    for (const end of ["open", "dropped", "landed"]) {
      const w = await setUp();
      const loose = await w.runOn(1, { branch: BRANCH });
      const { run_id: run, change } = await w.cast().catch(async () => { await w.run((db) => db.patch(loose, { status: "failed" })); const r = await w.cast(); await w.run((db) => db.patch(loose, { status: "running" })); return r; });
      await w.report(run);
      if (end === "dropped") { await w.drop(change.short_id); await w.run((db) => db.patch(loose, { status: "running" })); }
      if (end === "landed") await w.landed(run, SHA("a"));
      expect([end, (await ask(w, loose)) !== "allowed", (await check(w, loose)).includes("nothing authorizes")]).toEqual([end, true, true]);
    }
  });
  test("a run that reports another branch, or another pull request, than its change's", async () => {
    const w = await setUp(); const { run_id: run } = await w.cast(); await w.report(run);
    await w.run((db) => db.patch(run, { branch: "elsewhere" }));
    expect(await ask(w, run)).toContain("is on");
  });
  test("a merge of the dropped change's pull request, and one waiting at its card", async () => {
    const w = await setUp(); const { run_id: run, change } = await w.cast(); await w.report(run);
    await w.pull(7, { head_ref: BRANCH, head_sha: X });
    await w.t.mutation(api.orgLineMerge.recordRunPr, { api_token: w.tokenOf(w.ann), run_id: run, repository: REPO, number: 7, head_sha: X } as any);
    await w.t.mutation(api.workflow_runs.pauseAtGate, { api_token: w.tokenOf(w.ann), run_id: run, node_id: "build", prompt: "Ship it?", head_sha: X, choices: ["Ship", "Drop"].map((l) => ({ key: l[0]!, label: `[${l[0]}] ${l}`, target: "merge" })) } as any);
    expect((await merge(w, 7)).refused).toContain("waits on a person");
    expect(await ask(w, run)).toContain("waiting on a person");
    await w.drop(change.short_id);
    expect((await merge(w, 7)).refused).toContain("dropped");
    expect(await w.resume(run)).toContain("dropped");
  });
  test("the approval status falls back to pending after a person's Revise", async () => {
    const w = await setUp(); await w.gate(); const { run_id: run } = await w.cast(); await w.report(run);
    await w.pull(7, { head_ref: BRANCH, head_sha: SHA("c") });
    await w.t.mutation(api.orgLineMerge.recordRunPr, { api_token: w.tokenOf(w.ann), run_id: run, repository: REPO, number: 7, head_sha: SHA("c") } as any);
    const said = await w.status({ pr_number: 7 }); expect(said.state).not.toBe("success");
  });
});

describe("a machine that died", () => {
  test("the run holds its change until it is cancelled, resumes with its mark gone, and nothing resumes once another took over", async () => {
    const w = await setUp(); const { run_id: run, change } = await w.cast(); await w.report(run);
    expect(await ask(w, run)).toBe("allowed");
    expect(await refused(w.cast())).toContain("already has a live run");
    await w.stop(run);
    expect((await w.get(run)).landing_asked_at).toBeUndefined();
    expect(await w.resume(run)).toBeNull();
    await w.stop(run);
    const two = await w.cast(); expect(two.change.short_id).toBe(change.short_id);
    expect(await w.resume(run)).toContain("Another run");
    expect((await w.report(run)).ended).toBeTruthy();
  });
});

describe("deploys", () => {
  const world = async (deploys: Array<Record<string, unknown>>) => {
    const w = await setUp(); const sha = SHA("a");
    await w.change(1, { short_id: "chg-50", landed_at: 50, landed_sha: sha, landed_shas: [sha] });
    await w.run(async (db) => {
      await db.insert("commits", { author_name: "a", author_email: "a@x", timestamp: 1, files_changed: 1, insertions: 1, deletions: 0, repository: REPO, files: [{ filename: "web/a.ts", status: "modified", additions: 1, deletions: 0, changes: 1 }], sha, message: "x", team_id: w.team, main_at: 50 });
      for (const [name, paths] of [["web", ["web/**"]], ["api", ["api/**"]]] as const) await db.insert("deploy_targets", { workspace: w.teamKey, repository: REPO, name, runs: "push", live: { kind: "marker" }, policy: "press", paths, publisher_user_id: w.ann, published_at: 1, updated_at: 1 });
      let i = 0; for (const d of deploys) await db.insert("deploys", { short_id: `dp-${++i}`, workspace: w.teamKey, target: "web", repository: REPO, status: "live", trigger: "person", source: "test", sha, cut_at: 50, event_ids: [], carries: [], created_at: 60 + i, live_at: 60 + i, updated_at: 60 + i, ...d });
    });
    const page: any = await w.as(w.bob).query(api.codeChanges.get, { ref: "chg-50" });
    return page.reach?.targets.map((t: any) => [t.target, t.state]);
  };
  test("failed, then live, rolled back, and a target it skips", async () => {
    expect(await world([])).toEqual([["web", "waiting"]]);
    expect(await world([{ status: "failed", live_at: undefined, finished_at: 61 }])).toEqual([["web", "failed"]]);
    expect(await world([{ status: "failed", live_at: undefined, finished_at: 61 }, {}])).toEqual([["web", "live"]]);
    expect(await world([{}, { sha: SHA("0"), cut_at: 10 }])).toEqual([["web", "rolled_back"]]);
    expect(await world([{}, { status: "failed", live_at: undefined, finished_at: 63, sha: SHA("b"), cut_at: 90 }])).toEqual([["web", "live"]]);
    expect(await world([{ target: "api" }])).toEqual([["web", "waiting"]]);
  });
});

describe("pull request news", () => {
  const event = (w: W, payload: any) => w.run((db) => db.insert("github_webhook_events", { delivery_id: `d-${Math.random()}`, event_type: "pull_request", processed: false, created_at: Date.now(), payload: JSON.stringify({ repository: { full_name: REPO, default_branch: "main" }, ...payload }) }));
  const closed = async (w: W, number: number, merged: boolean, sha = SHA("a")) => w.t.mutation(internal.githubWebhooks.processPRClosedEvent, { event_id: await event(w, { action: "closed", pull_request: { id: 9000 + number, number, merged, merge_commit_sha: sha, merged_at: merged ? new Date().toISOString() : null, closed_at: new Date().toISOString(), head: { sha: X, ref: BRANCH }, base: { ref: "main" } } }) });
  test("a merge told twice, and a merge of a dropped change's pull request made on GitHub", async () => {
    const w = await setUp(); await w.run((db) => db.insert("github_app_installations", { team_id: w.team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all", created_at: 1, updated_at: 1 }));
    const pull = await w.pull(7, { head_ref: BRANCH, head_sha: X });
    await w.on(async (ctx) => changeForPull(ctx, await ctx.db.get(pull), w.ann));
    const c = (await w.changes())[0]; await w.drop(c.short_id);
    await closed(w, 7, true); const a = await w.get(c._id); await closed(w, 7, true); const b = await w.get(c._id);
    expect([!!a.landed_at, b.landed_at, b.landed_shas]).toEqual([true, a.landed_at, a.landed_shas]);
  });
});

describe("old casts", () => {
  test("a run whose cast sends no change has none, and is stopped on a change's branch", async () => {
    const w = await setUp(); const old = await w.oldCast({ branch: undefined }); expect((await w.get(old.run_id)).change_id).toBeUndefined();
    await w.change(5, { branch: "taken" });
    const said = await w.report(old.run_id, { branch: "taken" });
    expect(said.ended).toBeTruthy();
  });
  test("dropping a fork's change leaves a run on our own branch of that bare name alone", async () => {
    const w = await setUp(); await w.change(1, { short_id: "chg-50", branch: "someone:feature" });
    const ours = await w.runOn(2, { branch: "feature" });
    expect(await ask(w, ours)).toBe("allowed");
    await w.drop("chg-50"); await w.drain();
    expect((await w.get(ours)).status).toBe("running");
  });
});
