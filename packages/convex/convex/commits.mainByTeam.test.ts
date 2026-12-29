// Main's commits stand once per team. A deploy target reads its own team's, a
// checkout's report of them is not GitHub's word, and the row a page shows is
// the one its diff is written on.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { commitBySha, mainAtOf, mainCommitsAfter } from "./deployTargetsState";

const SHA = "a".repeat(40);
const REPO = "acme/app";
const FILES = [{ filename: "src/pay.ts", status: "modified", additions: 1, deletions: 0, changes: 1, patch: "+the change" }];
const ROW = { sha: SHA, message: "Round totals once", author_name: "Vic", author_email: "vic@acme.test", timestamp: 5, files_changed: 1, insertions: 1, deletions: 0 };
const AT = Date.now() - 60_000;

async function world(opts: { installed?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const insert = (table: string, row: Record<string, any>) => t.run((ctx) => (ctx.db as any).insert(table, row)) as Promise<any>;
  const person = async (name: string) => {
    const user = await insert("users", { name, email: `${name}@home.test` });
    const team = await insert("teams", { name: `${name} team`, created_at: 1, invite_code: name });
    await insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1 });
    await insert("directory_team_mappings", { user_id: user, path_prefix: `/src/${name}`, team_id: team, auto_share: true, created_at: 1 });
    return { user, team };
  };
  const vic = await person("vic");
  const other = await person("other");
  if (opts.installed) await insert("github_app_installations", { team_id: vic.team, installation_id: 1, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all", installed_by_user_id: vic.user, created_at: 1, updated_at: 1 });
  type Who = { user: any; team: any };
  const as = (w: Who) => t.withIdentity({ subject: `${w.user}|session` } as any);
  const rows = () => t.run((ctx) => ctx.db.query("commits").collect());
  const commit = (over: Record<string, any>) => insert("commits", { ...ROW, repository: REPO, ...over });
  const report = (who: Who, message = ROW.message) => as(who).mutation(api.deployTargets.reportMainCommits, {
    team_id: who.team, repository: REPO, branch: "main",
    commits: [{ sha: SHA, message, author_name: "Vic", author_email: "vic@acme.test", at: AT, files: ["src/pay.ts"] }],
  });
  const target = (who: Who) => as(who).mutation(api.deployTargets.publish, {
    team_id: who.team, repository: REPO,
    targets: [{ name: "web", command: "x", runs: "here", live: { kind: "github-status", context: "ci" }, paths: ["**"], policy: "press" }],
  } as any);
  const view = async (who: Who): Promise<any> => (await as(who).query(api.deployTargets.view, { team_id: who.team })).targets[0];
  const source = (who: Who, name: string) => insert("repo_sources", { user_id: who.user, team_id: who.team, repository: REPO, root: `/src/${name}`, enabled: true, created_at: 1, updated_at: 1 });
  const answer = async (who: Who) => {
    const request_id = await insert("repo_read_requests", { team_id: who.team, repository: REPO, kind: "commit", ref: SHA, path: "", requested_by: who.user, status: "pending", created_at: 1, updated_at: 1 });
    const said = await as(who).mutation(api.repos.answerLocalRead, { request_id, commit: { files: FILES, additions: 1, deletions: 0 } } as any);
    return { said, request: (await t.run((ctx) => ctx.db.get(request_id))) as any };
  };
  return { t, vic, other, insert, as, rows, commit, report, target, view, source, answer };
}
const hasDiff = (row: any) => !!row?.files?.some((f: any) => f.patch);

describe("a checkout's report of main", () => {
  test("leaves the commit open to the diff a checkout answers with", async () => {
    const w = await world();
    await w.source(w.vic, "vic");
    await w.report(w.vic);
    expect((await w.rows())[0].from_github).toBeUndefined();
    expect((await w.answer(w.vic)).said).toEqual({ ok: true });
    expect(hasDiff((await w.rows())[0])).toBe(true);
  });

  test("keeps a diff already on the commit", async () => {
    const w = await world();
    const id = await w.commit({ team_id: w.vic.team, files: FILES });
    await w.report(w.vic, "said again");
    const [row] = await w.rows();
    expect([row._id, row.message, hasDiff(row), row.from_github]).toEqual([id, ROW.message, true, undefined]);
    expect(row.main_at).toBe(AT);
  });

  test("gives way to GitHub's, which a backfill writes", async () => {
    const w = await world();
    await w.report(w.vic, "said by a checkout");
    await w.t.mutation(internal.deployTargets.backfillMainCommits, { repository: REPO, team_id: w.vic.team, branch: "main", commits: [{ sha: SHA, message: "said by GitHub", author_name: "Vic", author_email: "vic@acme.test", at: AT, files: ["src/pay.ts"] }] });
    const [row] = await w.rows();
    expect([row.message, row.from_github]).toEqual(["said by GitHub", true]);
  });
});

test("a checkout's diff that is not taken is not answered as taken, and the read ends with the reason", async () => {
  const w = await world();
  await w.source(w.vic, "vic");
  await w.commit({ team_id: w.vic.team, from_github: true });
  const { said, request } = await w.answer(w.vic);
  expect(said).toEqual({ ok: false, reason: "github" });
  expect(request).toMatchObject({ status: "failed", error: expect.stringContaining("GitHub") });
  expect(hasDiff((await w.rows())[0])).toBe(false);
});

describe("a deploy target reads its own team's main", () => {
  test("a target another team declares on the repository's name lists none of these commits", async () => {
    const w = await world({ installed: true });
    const task = await w.insert("tasks", { user_id: w.vic.user, team_id: w.vic.team, workspace: `team:${w.vic.team}`, short_id: "ct-7", title: "Totals are off", status: "open", priority: "medium", task_type: "task", source: "human", created_at: 1, updated_at: 1 });
    await w.commit({ team_id: w.vic.team, main_at: AT, task_ids: [task] });
    await w.target(w.vic);
    await w.target(w.other);
    expect((await w.view(w.vic)).queue.commits).toBe(1);
    const theirs = await w.view(w.other);
    expect(theirs.queue.commits).toBe(0);
    expect(JSON.stringify(theirs)).not.toMatch(/Round totals|Totals are off/);
  });

  test("two teams that report one repository each count a commit once", async () => {
    const w = await world();
    await w.report(w.vic);
    await w.report(w.other);
    await w.target(w.vic);
    expect(await w.rows()).toHaveLength(2);
    expect((await w.view(w.vic)).queue.commits).toBe(1);
  });

  test("other teams' rows of a commit never stand in for the team's or crowd it out", async () => {
    const w = await world();
    for (let i = 0; i < 25; i++) await w.commit({ team_id: w.other.team, main_at: AT - 1000 - i });
    const id = await w.commit({ team_id: w.vic.team, main_at: AT });
    const [mine, theirs] = [`team:${w.vic.team}`, `team:${w.other.team}`];
    await w.t.run(async (ctx) => {
      expect((await commitBySha(ctx, mine, REPO, SHA))?._id).toBe(id);
      expect((await commitBySha(ctx, mine, REPO, SHA.slice(0, 9)))?._id).toBe(id);
      expect(await mainAtOf(ctx, mine, null, SHA)).toBe(AT);
      expect((await mainCommitsAfter(ctx, mine, REPO, null)).commits.map((c) => c._id)).toEqual([id]);
      expect((await mainCommitsAfter(ctx, theirs, REPO, null)).commits).toHaveLength(25);
      // A personal workspace reads the main of the teams the person is in; an unknown one reads nothing.
      expect(await mainAtOf(ctx, `user:${w.vic.user}`, REPO, SHA)).toBe(AT);
      expect(await commitBySha(ctx, "nobody", REPO, SHA)).toBeNull();
    });
  });

  test("a waiting commit names a task only to a viewer who may read the task", async () => {
    const w = await world();
    const mate = await w.insert("users", { name: "Mate", email: "mate@home.test" });
    await w.insert("team_memberships", { user_id: mate, team_id: w.vic.team, role: "member", joined_at: 1 });
    const task = await w.insert("tasks", { user_id: w.vic.user, team_id: w.vic.team, workspace: `user:${w.vic.user}`, short_id: "ct-8", title: "Kept to its owner", status: "open", priority: "medium", task_type: "task", source: "human", created_at: 1, updated_at: 1 });
    await w.commit({ team_id: w.vic.team, main_at: AT, task_ids: [task] });
    await w.target(w.vic);
    const titles = async (user: any) => (await w.view({ user, team: w.vic.team })).queue.groups.flatMap((g: any) => g.commits.flatMap((c: any) => c.tasks.map((x: any) => [x.short_id, x.title])));
    expect(await titles(w.vic.user)).toEqual([["ct-8", "Kept to its owner"]]);
    expect(await titles(mate)).toEqual([[null, null]]);
  });
});

describe("the commits a signed-in person adds and reads", () => {
  test("a commit is added on a session, once per session's team", async () => {
    const w = await world();
    const add = (conversation_id?: any) => w.as(w.vic).mutation(api.commits.addCommit, { ...ROW, repository: REPO, ...(conversation_id ? { conversation_id } : {}) });
    await expect(add()).rejects.toThrow(/session/);
    expect(await w.rows()).toHaveLength(0);
    // A row the person reads in another of their teams is that team's.
    await w.insert("team_memberships", { user_id: w.vic.user, team_id: w.other.team, role: "member", joined_at: 1 });
    const theirs = await w.commit({ team_id: w.other.team });
    const session = await w.insert("conversations", { user_id: w.vic.user, team_id: w.vic.team, agent_type: "claude_code", session_id: "s", started_at: 1, updated_at: 1, message_count: 0, is_private: true, status: "active" });
    const added = await add(session);
    expect(added).not.toBe(theirs);
    expect(await add(session)).toBe(added);
    expect(await w.rows()).toHaveLength(2);
  });

  test("a member of two teams is shown the row that has the diff", async () => {
    const w = await world();
    await w.insert("team_memberships", { user_id: w.vic.user, team_id: w.other.team, role: "member", joined_at: 1 });
    const bare = await w.commit({ team_id: w.other.team });
    const shown = async (sha = SHA) => (await w.as(w.vic).query(api.commits.webGet, { sha, repository: REPO }))?._id;
    expect(await shown()).toBe(bare);
    const filled = await w.commit({ team_id: w.vic.team, files: FILES });
    expect(await shown()).toBe(filled);
    expect(await shown(SHA.slice(0, 8))).toBe(filled);
    expect((await w.as(w.vic).query(api.commits.getCommitBySha, { sha: SHA }))?._id).toBe(filled);
    // Someone in the other team alone still reads that team's row.
    expect((await w.as(w.other).query(api.commits.webGet, { sha: SHA, repository: REPO }))?._id).toBe(bare);
  });

  test("a commit's neighbours are given only to a reader of the commit", async () => {
    const w = await world();
    await w.commit({ team_id: w.vic.team });
    await w.commit({ sha: "b".repeat(40), timestamp: 9, team_id: w.vic.team });
    await w.commit({ sha: "c".repeat(40), timestamp: 10, team_id: w.other.team });
    const of = (who: any) => w.as(who).query(api.commits.neighbours, { repository: REPO, sha: SHA });
    expect((await of(w.vic))?.newer?.sha).toBe("b".repeat(40));
    expect(await of(w.other)).toBeNull();
  });
});
