// Which change a commit on the default branch is, and what its landing and its revert write (changes.md CH8, CH9).
import { describe, expect, test } from "bun:test";
import { internal } from "./_generated/api";
import { REPO, makeWorld, type World } from "./codeChanges.testkit";
import { changesOfLanding, recordBranchHead, recordChangeLanded, recordChangeReverted, recordPushLanded, type Landing } from "./lib/codeChangeLanded";

const SHA = (c: string) => c.repeat(40);
let n = 0;
const change = (w: World, more: Record<string, unknown> = {}) => w.run((db) => db.insert("code_changes", {
  short_id: `chg-${++n}`, user_id: w.ann, workspace: w.teamKey, title: `Change ${n}`, title_source: "branch", source: "branch", repository: REPO, started_at: 1, created_at: 1, updated_at: 1, ...more,
})) as Promise<any>;
const landed = (w: World, landing: Partial<Landing>) => w.t.run(async (ctx) => (await recordChangeLanded(ctx as any, { repository: REPO, sha: SHA("a"), at: 100, ...landing })).map((c) => c._id as string));
const push = (w: World, commits: Array<{ sha: string; message: string; branch?: string }>, more: Record<string, unknown> = {}) =>
  w.t.run(async (ctx) => (await recordPushLanded(ctx as any, { repository: REPO, team_id: w.team, into: "main", at: 100, commits, ...more })).map((c) => c._id as string));

describe("whose landing it is", () => {
  test("the run's own report wins, then its trailer, the pull request, the branch, a Change: line", async () => {
    const w = await makeWorld();
    const [byRun, byTrailer, byPull, byBranch, byName] = [await change(w), await change(w), await change(w, { pr_number: 7 }), await change(w, { branch: "one" }), await change(w)];
    const run = await w.flowRun(w.ann, { change_id: byRun }), other = await w.flowRun(w.ann, { change_id: byTrailer });
    await w.pull(7, { state: "merged", merge_commit_sha: SHA("a") });
    const whole = { message: `Fix it (#7)\n\nCodecast-Run: ${other}\nChange: ${await w.ref(byName)}`, branch: "one" };
    const who = (l: Partial<Landing>) => w.t.run(async (ctx) => (await changesOfLanding(ctx as any, { repository: REPO, sha: SHA("a"), at: 1, ...l })).map((c) => c._id as string));
    expect(await who({ ...whole, run_id: run })).toEqual([byRun]);
    expect(await who(whole)).toEqual([byTrailer]);
    expect(await who({ ...whole, message: "Fix it (#7)" })).toEqual([byPull]);
    expect(await who({ branch: "one", message: "Fix it" })).toEqual([byBranch]);
    expect(await who({ message: `Fix\n\nChange: ${await w.ref(byName)}` })).toEqual([byName]);
    // A number a message says, whose pull request merged as another commit, is only a mention.
    expect(await who({ sha: SHA("b"), message: "Like (#7)" })).toEqual([]);
  });

  test("a dropped change landed only when its own head did, and another team's GitHub moves no change it may not follow", async () => {
    const w = await makeWorld();
    const gone = await change(w, { branch: "one", closed_at: 5 });
    expect(await landed(w, { branch: "one", message: "Fix it" })).toEqual([]);
    await w.run((db) => db.patch(gone, { head_sha: SHA("a") }));
    expect(await landed(w, { branch: "one", message: "Fix it" })).toEqual([gone]);
    const mine = await change(w, { branch: "two" });
    expect(await landed(w, { branch: "two", team_id: w.other })).toEqual([]);
    expect(await landed(w, { branch: "two", team_id: w.team })).toEqual([mine]);
  });

  test("a run answers for its own repository alone", async () => {
    const w = await makeWorld();
    const run = await w.flowRun(w.ann, { change_id: await change(w), repository: REPO });
    expect(await landed(w, { run_id: run, repository: "acme/other" })).toEqual([]);
  });
});

describe("a branch cut from another", () => {
  // Branch one holds commits 1 and 2; two was cut from 1 and adds 3.
  const stacked = async (more: Record<string, unknown> = {}) => {
    const w = await makeWorld();
    const task = await w.task(w.ann, { status: "in_review", review_verdict: { verdict: "approve", at: 1, waits: true } });
    const a = await change(w, { branch: "one", task_id: task, ...more }), b = await change(w, { branch: "two" });
    return { w, task, a, b };
  };
  const two = [{ sha: SHA("1"), message: "a", branch: "one" }, { sha: SHA("3"), message: "c", branch: "two" }];
  const head = (w: World, branch: string, sha: string) => w.run((db) => db.insert("github_app_installations", { team_id: w.team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all" }))
    .then(() => w.t.run((ctx) => recordBranchHead(ctx as any, { ref: `refs/heads/${branch}`, after: sha, commits: 1, repository: REPO })));

  test("lands alone while the lower one's pull request is open, and the lower one's task stays", async () => {
    const { w, task, a, b } = await stacked({ pr_number: 1 });
    await w.pull(1, { head_ref: "one", head_sha: SHA("2") });
    expect(await push(w, two)).toEqual([b]);
    expect((await w.row(a)).landed_at).toBeUndefined();
    expect((await w.row(task)).status).toBe("in_review");
    // Its head on main is its landing, and every commit of it in that push is part of it.
    expect(await push(w, [{ sha: SHA("1"), message: "a", branch: "one" }, { sha: SHA("2"), message: "b", branch: "one" }])).toEqual([a]);
    expect(await w.row(a)).toMatchObject({ landed_shas: [SHA("1"), SHA("2")] });
  });

  test("with no pull request, the lower one is judged by the head its last push left", async () => {
    const { w, a, b } = await stacked({ started_at: undefined });
    await head(w, "one", SHA("2"));
    expect(await w.row(a)).toMatchObject({ head_sha: SHA("2"), started_at: expect.any(Number) });
    expect(await push(w, two)).toEqual([b]);
    expect(await push(w, [{ sha: SHA("2"), message: "b", branch: "one" }])).toEqual([a]);
  });
});

describe("the stamp", () => {
  test("is written once however often it is told, and its task's landing with it", async () => {
    const w = await makeWorld();
    const task = await w.task(w.ann), id = await change(w, { branch: "one", task_id: task });
    expect(await landed(w, { branch: "one", into: "main" })).toEqual([id]);
    expect(await landed(w, { branch: "one", into: "main", at: 900 })).toEqual([]);
    expect(await w.row(id)).toMatchObject({ landed_at: 100, landed_sha: SHA("a"), landed_shas: [SHA("a")] });
    expect((await w.row(task)).landed).toMatchObject({ sha: SHA("a"), branch: "main" });
  });

  test("a push reads the live landings once however many commits it has, and no commit's when no change is on record", async () => {
    const w = await makeWorld();
    const read = (commits: number) => w.t.run(async (ctx) => {
      const seen: string[] = [];
      const db = new Proxy(ctx.db, { get: (t: any, k) => (k !== "query" ? t[k]?.bind?.(t) ?? t[k] : (table: string) => { const q = t.query(table); return new Proxy(q, { get: (p: any, m) => (m !== "withIndex" ? p[m]?.bind?.(p) ?? p[m] : (index: string, range: any) => { seen.push(index); return p.withIndex(index, range); }) }); }) });
      await recordPushLanded({ ...ctx, db } as any, { repository: REPO, team_id: w.team, into: "main", at: 100, commits: Array.from({ length: commits }, (_, i) => ({ sha: SHA(String(i)), message: "m" })) });
      return [seen.filter((i) => i === "by_landing").length, seen.filter((i) => i === "by_merge_sha").length];
    });
    await w.flowRun(w.ann, { landing: { repository: REPO, sha: SHA("0"), branch: "x", at: 1 } });
    const once = (await read(1))[0];
    expect(await read(5)).toEqual([once, 0]);
    await change(w, { branch: "one" });
    expect(await read(5)).toEqual([once, 5]);
  });

  test("a push of several commits is one landing with its base, and a commit of another's between them hides it", async () => {
    const w = await makeWorld();
    const id = await change(w, { branch: "one" });
    await push(w, [{ sha: SHA("1"), message: "a", branch: "one" }, { sha: SHA("2"), message: "b", branch: "one" }], { before: SHA("0") .replace(/0/g, "9") });
    expect(await w.row(id)).toMatchObject({ landed_sha: SHA("2"), landed_shas: [SHA("1"), SHA("2")], landed_base_sha: SHA("9") });
    const two = await change(w, { branch: "two" });
    await push(w, [{ sha: SHA("3"), message: "a", branch: "two" }, { sha: SHA("4"), message: "someone else's" }, { sha: SHA("5"), message: "b", branch: "two" }], { before: SHA("2") });
    const row = await w.row(two);
    expect(row.landed_shas).toEqual([SHA("3"), SHA("5")]);
    expect(row.landed_base_sha).toBeUndefined();
  });

  test("a landing nobody told of is found by the daily repair", async () => {
    const w = await makeWorld();
    const id = await change(w, { pr_number: 7 });
    await w.pull(7, { state: "merged", merge_commit_sha: SHA("a"), merged_at: 50 });
    expect(await w.t.mutation(internal.codeChangesSweep.repair, { since: 0 })).toMatchObject({ landings: 1 });
    expect(await w.row(id)).toMatchObject({ landed_at: 50, landed_sha: SHA("a") });
    expect(await w.t.mutation(internal.codeChangesSweep.repair, { since: 0 })).toMatchObject({ landings: 0 });
  });
});

describe("a revert", () => {
  const revert = (w: World, sha: string, of: string, team: string = w.team as string) => w.t.run(async (ctx) => (await recordChangeReverted(ctx as any, { repository: REPO, sha, message: `Revert "x"\n\nThis reverts commit ${of}.`, at: 200, team_id: team as any })).length);

  test("marks the change once, and only where the change may follow that team", async () => {
    const w = await makeWorld();
    const id = await change(w, { branch: "one" });
    await landed(w, { branch: "one" });
    expect(await revert(w, SHA("b"), SHA("a"), w.other as string)).toBe(0);
    expect(await revert(w, SHA("b"), SHA("a"))).toBe(1);
    expect(await w.row(id)).toMatchObject({ reverted_at: 200, reverted_sha: SHA("b"), landed_at: 100 });
    expect(await revert(w, SHA("b"), SHA("a"))).toBe(0);
  });

  test("a revert of the revert gives it back", async () => {
    const w = await makeWorld();
    const id = await change(w, { branch: "one" });
    await landed(w, { branch: "one" });
    await revert(w, SHA("b"), SHA("a"));
    await w.run((db) => db.insert("commits", { sha: SHA("b"), message: `Revert "x"\n\nThis reverts commit ${SHA("a")}.`, author_name: "Ann", author_email: "a@x", timestamp: 1, files_changed: 1, insertions: 0, deletions: 0, repository: REPO, team_id: w.team }));
    expect(await revert(w, SHA("c"), SHA("b"))).toBe(1);
    expect((await w.row(id)).reverted_at).toBeUndefined();
  });
});

describe("everything that hears of a landing says it here", () => {
  const event = (w: World, event_type: string, payload: unknown) => w.run((db) => db.insert("github_webhook_events", { delivery_id: `d-${++n}`, event_type, payload: JSON.stringify(payload), processed: false, created_at: Date.now() })) as Promise<any>;
  const world = async () => {
    const w = await makeWorld();
    await w.run((db) => db.insert("github_app_installations", { team_id: w.team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all" }));
    return w;
  };
  const repository = { full_name: REPO, default_branch: "main" };

  test("a push to the default branch, and not one to another branch", async () => {
    const w = await world();
    const id = await change(w);
    const run = await w.flowRun(w.ann, { change_id: id });
    const push = async (branch: string) => w.t.mutation(internal.githubWebhooks.processPushEvent, { event_id: await event(w, "push", {
      ref: `refs/heads/${branch}`, before: SHA("9"), after: SHA("a"), pusher: { name: "ann" }, repository,
      commits: [{ id: SHA("a"), message: `Fix it\n\nCodecast-Run: ${run}`, timestamp: new Date().toISOString(), author: { name: "Ann", email: "a@acme.dev", username: "ann" }, modified: ["x.ts"], distinct: true }],
    }) });
    const on = await change(w, { branch: "one" });
    await push("one");
    expect((await w.row(on)).head_sha).toBe(SHA("a"));
    expect((await w.row(id)).landed_at).toBeUndefined();
    await push("main");
    expect(await w.row(id)).toMatchObject({ landed_sha: SHA("a"), landed_base_sha: SHA("9") });
  });

  test("a merged pull request, and not one closed or merged into another branch", async () => {
    const w = await world();
    const close = async (number: number, base: string, merged: boolean) => {
      const id = await change(w, { pr_number: number });
      await w.pull(number, { base_ref: base });
      await w.t.mutation(internal.githubWebhooks.processPRClosedEvent, { event_id: await event(w, "pull_request", { action: "closed", repository, pull_request: { id: 9000 + number, merged, merge_commit_sha: SHA("a"), merged_at: merged ? new Date().toISOString() : null, closed_at: new Date().toISOString(), base: { ref: base } } }) });
      return w.row(id);
    };
    expect(await close(1, "main", true)).toMatchObject({ landed_sha: SHA("a") });
    expect((await close(2, "release", true)).landed_at).toBeUndefined();
    const closed = await close(3, "main", false);
    expect([closed.landed_at, closed.closed_at, closed.pr_number]).toEqual([undefined, undefined, 3]);
  });

  test("a run's own report of its merge", async () => {
    const w = await world();
    const id = await change(w, { branch: "one" });
    const run = await w.flowRun(w.ann, { change_id: id, branch: "one", repository: REPO });
    const { recordMergeCore } = await import("./orgLineMerge");
    const say = (into: string) => w.t.run((ctx) => recordMergeCore(ctx, w.ann as any, { run_id: run as any, sha: SHA("a"), branch: "one", into, observed: true }));
    await say("main");
    expect(await w.row(id)).toMatchObject({ landed_sha: SHA("a") });
  });
});
