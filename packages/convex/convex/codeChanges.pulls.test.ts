// A code change and its pull request: which ones get a change however GitHub told of them, what its end and its return
// write, and what a stranger with a change on the same branch learns of it (docs/architecture/changes.md CH6, CH7, CH14).
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { REPO, makeWorld, type World } from "./codeChanges.testkit";
import { mapPull } from "./githubApi";
import { changeForPull } from "./lib/codeChangePull";
import { ingestPull } from "./lib/pullIngest";
import { patchPullRequest } from "./prShepherd";

const resolve = (w: World, args: { source: "session" | "branch" | "pr" | "named" } & Record<string, unknown>, who: string = w.ann) =>
  w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(who), repository: REPO, ...args } as any);
const refused = (p: Promise<unknown>) => p.then(() => "went through", (e) => (e.data?.message ?? String(e)) as string);
const changes = (w: World): Promise<any[]> => w.run((db) => db.query("code_changes").collect());
const follow = (w: World, pr: any, author: any) => w.t.run(async (ctx) => (await changeForPull(ctx as any, (await ctx.db.get(pr)) as any, author))?.short_id ?? null);
const set = (w: World, pr: any, patch: Record<string, unknown>) => w.t.run((ctx) => patchPullRequest(ctx as any, pr, patch));
const get = (w: World, who: string, change: string) => w.t.query(api.codeChanges.getFromCli, { api_token: w.tokenOf(who), change });

/** A pull request as GitHub's API gives it. */
const said = (number: number, more: Record<string, any> = {}) => ({
  id: 9000 + number, number, title: `Pull ${number}`, body: "", state: "open", user: { login: "ann-gh", id: 1 },
  head: { ref: `feature-${number}`, sha: "a".repeat(40), repo: { full_name: "Acme/App" } }, base: { ref: "main", sha: "b".repeat(40), repo: { default_branch: "main" } },
  created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z", ...more,
});
/** The App backfill's and the on-demand fetch's way in. */
const ingest = (w: World, pull: any) => ingestPull({ runMutation: (fn: any, args: any) => w.t.mutation(fn, args), runAction: async () => ({}), scheduler: { runAfter: async () => null } },
  { teamId: w.team, repository: REPO, pull: mapPull(pull), token: "t", withFiles: false });
const known = (w: World) => w.run((db) => db.patch(w.ann, { github_username: "ann-gh", github_id: "1" }));

describe("reviews", () => {
  test("each reviewer's newest verdict comes with the change, the ones that ask for changes first, and no draft or plain comment", async () => {
    const w = await makeWorld();
    await known(w);
    await ingest(w, said(60));
    const [change] = await changes(w);
    const pull = (await w.run((db) => db.query("pull_requests").collect()) as any[])[0]._id;
    const review = (by: string | undefined, state: string, submitted_at: number, body?: string) => w.run((db) => db.insert("reviews", { pull_request_id: pull, author_github_username: by, state, submitted_at, body, html_url: `https://github.com/r/${submitted_at}` }));
    await review("bo", "changes_requested", 1, "Old");
    await review("bo", "approved", 5);
    await review("cy", "changes_requested", 2, "Name the unit");
    await review("cy", "commented", 9, "Also this");
    await review("di", "dismissed", 3, "Withdrawn");
    await review("ed", "pending", 4, "Not sent yet");
    await review(undefined, "changes_requested", 6);
    const { reviews } = ((await get(w, w.ann, change.short_id)) as any).pr;
    expect(reviews.map((r: any) => [r.by, r.state, r.text, r.at])).toEqual([["cy", "changes_requested", "Name the unit", 2], ["bo", "approved", undefined, 5]]);
  });
});

describe("pull requests GitHub lists", () => {
  test("an open one gets a change, once, and an ended one none", async () => {
    const w = await makeWorld();
    await known(w);
    await ingest(w, said(40));
    await ingest(w, said(40, { updated_at: "2026-12-02T00:00:00Z" }));
    await ingest(w, said(41, { state: "closed", closed_at: "2026-12-01T00:00:00Z" }));
    expect((await changes(w)).map((c) => [c.user_id, c.pr_number, c.branch, c.workspace])).toEqual([[w.ann, 40, "feature-40", w.teamKey]]);
  });

  test("one on the head branch of an open change joins it, and so does naming it later", async () => {
    const w = await makeWorld();
    await known(w);
    const s = await w.session(w.ann);
    const mine = await resolve(w, { source: "branch", branch: "feature-42", conversation_id: s });
    await ingest(w, said(42));
    expect(await w.row(mine.change_id)).toMatchObject({ pr_number: 42 });
    expect(await resolve(w, { source: "pr", pr_number: 42, conversation_id: s })).toMatchObject({ change_id: mine.change_id, made: false });
    // A fork's is another branch, and another change.
    const own = await resolve(w, { source: "branch", branch: "feature-43", conversation_id: s });
    await ingest(w, said(43, { head: { ref: "feature-43", sha: "c".repeat(40), repo: { full_name: "someone/app" } } }));
    expect((await w.row(own.change_id)).pr_number).toBeUndefined();
    expect((await changes(w)).filter((c) => c.pr_number === 43).map((c) => c.branch)).toEqual(["someone:feature-43"]);
  });

  test("one stored before anyone recorded changes gets its change and its head's repository on the next read", async () => {
    const w = await makeWorld();
    await known(w);
    const pr = await w.pull(44, { head_repository: undefined, author_github_username: "ann-gh", updated_at: Date.parse("2026-12-20T00:00:00Z") });
    await ingest(w, said(44));
    expect((await w.row(pr)).head_repository).toBe(REPO);
    expect((await changes(w)).map((c) => [c.pr_number, c.branch])).toEqual([[44, "feature-44"]]);
  });

  test("one whose head is the default branch gets none", async () => {
    const w = await makeWorld();
    await known(w);
    await ingest(w, said(45, { head: { ref: "develop", sha: "a".repeat(40), repo: { full_name: REPO } }, base: { ref: "release", sha: "b".repeat(40), repo: { default_branch: "develop" } } }));
    expect(await changes(w)).toEqual([]);
  });

  test("a reopened one that has none gets one", async () => {
    const w = await makeWorld();
    await known(w);
    await w.pull(46, { state: "closed", closed_at: 5, author_github_username: "ann-gh" });
    const event_id = await w.run((db) => db.insert("github_webhook_events", {
      event_type: "pull_request", action: "reopened", delivery_id: "d1", processed: false, created_at: 1,
      payload: JSON.stringify({ action: "reopened", pull_request: said(46), repository: { full_name: REPO, default_branch: "main" }, sender: { login: "ann-gh" } }),
    }));
    await w.t.mutation(internal.githubWebhooks.processPRMetaEvent, { event_id });
    expect((await changes(w)).map((c) => [c.pr_number, c.branch, c.user_id])).toEqual([[46, "feature-46", w.ann]]);
  });
});

describe("the change made for one", () => {
  test("is its author's and the team's, once, and there is none without an author on the team", async () => {
    const w = await makeWorld();
    const pr = await w.pull(20);
    expect([await follow(w, pr, null), await follow(w, pr, w.eve), await follow(w, pr, w.ann), await follow(w, pr, w.ann)]).toEqual([null, null, "chg-1", "chg-1"]);
    expect((await w.as(w.bob).query(api.codeChanges.list, { workspace: w.teamKey })).map((c) => [c.short_id, c.branch, c.pr_number])).toEqual([["chg-1", "feature-20", 20]]);
    expect(await follow(w, await w.pull(21, { state: "merged" }), w.ann)).toBeNull();
  });

  test("names no private session, and the pull request of a run that ships without a change stays a plain row", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann, { is_private: true, team_visibility: undefined });
    await follow(w, await w.pull(22, { shepherd_conversation_id: s }), w.ann);
    const [change] = await changes(w);
    expect([change.workspace, change.writer_conversation_id]).toEqual([w.teamKey, undefined]);
    await w.flowRun(w.ann, { repository: REPO, branch: "feature-26", status: "completed" });
    expect(await follow(w, await w.pull(26), w.ann)).toBeNull();
  });

  test("while changes are not recorded one that has none reads no run and no membership, and one that has one keeps it", async () => {
    const w = await makeWorld({ minting: false });
    await w.flowRun(w.ann, { repository: REPO, branch: "feature-27", status: "completed" });
    const read = async (pr: any) => {
      const tables: string[] = [];
      const short_id = await w.t.run(async (ctx) => {
        const pull = (await ctx.db.get(pr)) as any;
        const db = new Proxy(ctx.db, { get: (at: any, key) => (key === "query" ? (table: string) => { tables.push(table); return at.query(table); } : typeof at[key] === "function" ? at[key].bind(at) : at[key]) });
        return (await changeForPull({ ...ctx, db } as any, pull, w.ann))?.short_id ?? null;
      });
      return { short_id, heavy: tables.filter((table) => table === "workflow_runs" || table === "team_memberships") };
    };
    expect(await read(await w.pull(27))).toEqual({ short_id: null, heavy: [] });
    await w.run((db) => db.insert("code_changes", { short_id: "chg-1", user_id: w.ann, workspace: w.teamKey, team_id: w.team, title: "Mine", title_source: "person", source: "branch", repository: REPO, branch: "feature-28", started_at: 1, created_at: 1, updated_at: 1 }));
    expect((await read(await w.pull(28))).short_id).toBe("chg-1");
  });

  test("waits until somebody says whose branch the head is", async () => {
    const w = await makeWorld();
    const pr = await w.pull(23, { head_repository: undefined });
    expect(await follow(w, pr, w.ann)).toBeNull();
    await w.run((db) => db.patch(pr, { head_repository: REPO }));
    expect(await follow(w, pr, w.ann)).toBe("chg-1");
  });
});

describe("a pull request that ends", () => {
  test("ends no change and frees no branch: shipping it again, and its return, go on with the same change", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann), pr = await w.pull(7);
    const first = await resolve(w, { source: "pr", pr_number: 7, conversation_id: s });
    const again = async () => (await resolve(w, { source: "branch", branch: "feature-7", conversation_id: s })).change_id;
    await set(w, pr, { state: "closed", closed_at: 70 });
    const row = await w.row(first.change_id);
    expect([row.closed_at, row.landed_at, row.pr_number]).toEqual([undefined, undefined, 7]);
    expect(await again()).toBe(first.change_id);
    await set(w, pr, { state: "open", closed_at: undefined });
    expect(await follow(w, pr, w.ann)).toBe("chg-1");
    expect(await again()).toBe(first.change_id);
    expect(await changes(w)).toHaveLength(1);
  });

  test("gives way to the next one from its branch, and not before it has ended", async () => {
    const w = await makeWorld();
    const pr = await w.pull(7);
    await follow(w, pr, w.ann);
    const next = await w.pull(17, { head_ref: "feature-7" });
    expect(await follow(w, next, w.ann)).toBe("chg-1");
    expect((await changes(w)).map((c) => c.pr_number)).toEqual([7]);
    await set(w, pr, { state: "closed", closed_at: 70 });
    await follow(w, next, w.ann);
    expect((await changes(w)).map((c) => c.pr_number)).toEqual([17]);
    // The first comes back: the number stays with the one that is open.
    await set(w, pr, { state: "open", closed_at: undefined });
    await follow(w, pr, w.ann);
    expect((await changes(w)).map((c) => c.pr_number)).toEqual([17]);
  });

  test("one of a dropped change gives it nothing and makes no other", async () => {
    const w = await makeWorld();
    const pr = await w.pull(7);
    await follow(w, pr, w.ann);
    await w.t.mutation(api.codeChanges.dropFromCli, { api_token: w.tokenOf(w.ann), change: "chg-1" });
    await set(w, pr, { state: "closed", closed_at: 70 });
    await set(w, pr, { state: "open", closed_at: undefined });
    expect(await follow(w, pr, w.ann)).toBe("chg-1");
    // Nor does another from the same branch.
    expect(await follow(w, await w.pull(17, { head_ref: "feature-7" }), w.ann)).toBe("chg-1");
    expect((await changes(w)).map((c) => [c.pr_number, !!c.closed_at])).toEqual([[7, true]]);
  });

  test("the daily repair finds a merge nobody told of, once", async () => {
    const w = await makeWorld();
    const pr = await w.pull(30);
    await follow(w, pr, w.ann);
    await w.run((db) => db.patch(pr, { state: "merged", merge_commit_sha: "a".repeat(40), merged_at: 55 }));
    expect(await w.t.mutation(internal.codeChangesSweep.repair, {})).toEqual({ landings: 1, done: true });
    expect((await changes(w))[0]).toMatchObject({ landed_at: 55, landed_sha: "a".repeat(40) });
    expect(await w.t.mutation(internal.codeChangesSweep.repair, {})).toEqual({ landings: 0, done: true });
  });
});

describe("a stranger who names someone's repository", () => {
  test("learns neither that the pull request is there nor when it ends", async () => {
    const w = await makeWorld();
    const s = await w.session(w.eve, { team_id: w.other });
    const { change_id } = await resolve(w, { source: "branch", branch: "feature-5", conversation_id: s }, w.eve);
    await w.flowRun(w.eve, { workspace: `team:${w.other}`, team_id: w.other, change_id, status: "failed" });
    const before = await get(w, w.eve, "chg-1");
    const pr = await w.pull(5);
    // It is on her branch, and it is still none of hers.
    expect(await follow(w, pr, w.ann)).toBe("chg-1");
    expect(await refused(resolve(w, { source: "pr", pr_number: 5, conversation_id: s }, w.eve))).toBe(`Pull request #5 of ${REPO} is not one codecast knows, or not one you may read`);
    await set(w, pr, { state: "merged", merged_at: 1234, merge_commit_sha: "a".repeat(40) });
    await w.t.mutation(internal.codeChangesSweep.repair, {});
    expect(await changes(w)).toHaveLength(1);
    expect((await w.row(change_id)).pr_number).toBeUndefined();
    expect(await get(w, w.eve, "chg-1")).toEqual(before);
  });

  test("reads the same of its deploys whether another workspace has targets or none, where its owner reads that they are hidden", async () => {
    const w = await makeWorld();
    await resolve(w, { source: "named", title: "Mine", conversation_id: await w.session(w.eve, { team_id: w.other }) }, w.eve);
    const none = await get(w, w.eve, "chg-1");
    await w.run((db) => db.insert("deploy_targets", { workspace: w.teamKey, repository: REPO, name: "web", paths: ["src/**"], order: 0, created_at: 1, updated_at: 1 }));
    expect(await get(w, w.eve, "chg-1")).toEqual(none);
    expect([none.reach_read, none.deploys]).toEqual(["read", false]);
    // Ann is on both teams: her change in Eve's says its deploys are out of Eve's reach.
    await w.run(async (db) => { await db.insert("team_memberships", { user_id: w.ann, team_id: w.other, role: "member", joined_at: 1 }); });
    await resolve(w, { source: "named", title: "Shared", conversation_id: await w.session(w.ann, { team_id: w.other }) });
    const shared = await get(w, w.eve, "chg-2");
    expect([shared.reach_read, shared.deploys]).toEqual(["unreadable", true]);
  });
});
