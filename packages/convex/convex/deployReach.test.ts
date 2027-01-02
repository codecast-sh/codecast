import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { hashToken } from "./apiTokens";
import { publish } from "./deployTargets";
import { stampMainOrder } from "./deployTargetsCi";
import { correctDeploySha } from "./deployTargets";
import { recordDeployMarker } from "./deploys";
import { get, many } from "./deployReach";

// How far a merged pull request or a commit on main has gone toward
// production (deploys.md DP16), read end to end from the tables. Synthetic data only.

const TEAM = "team_1" as any;
const WS = `team:${TEAM}`;
const ME = "user_me";
const STRANGER = "user_stranger";
const TOKEN = "cast_reach_token";
const REPO = "acme/app";
const NOW = Date.now();

const sha = (n: number) => `${n.toString(16).padStart(2, "0")}cd`.repeat(10);
const file = (filename: string) => ({ filename, status: "modified", additions: 1, deletions: 0, changes: 1 });

async function world(role: "member" | "admin" = "member") {
  const t = {
    users: [{ _id: ME, name: "Ana" }, { _id: STRANGER, name: "Sam" }],
    api_tokens: [{ _id: "tok_1", user_id: ME, token_hash: await hashToken(TOKEN) }],
    team_memberships: [{ _id: "m1", user_id: ME, team_id: TEAM, role }],
    teams: [{ _id: TEAM, name: "Acme" }],
    devices: [],
    github_app_installations: [],
    repo_sources: [{ _id: "rs1", repository: REPO, team_id: TEAM }],
    conversations: [],
    tasks: [],
    commits: [] as any[],
    commit_ci: [],
    deploy_targets: [] as any[],
    deploys: [] as any[],
    ship_passes: [],
    external_events: [],
    event_groups: [],
    signals: [],
    counters: [],
    daemon_commands: [],
    agent_tasks: [],
    projects: [],
    pull_requests: [] as any[],
  } as Record<string, any[]>;
  const db = makeFakeDb(t);
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null } } as any;
  await (publish as any)._handler(ctx, {
    api_token: TOKEN, team_id: TEAM, repository: REPO,
    targets: [
      { name: "web", runs: "push", live: { kind: "marker" }, policy: "press", paths: ["web/**"] },
      { name: "api", runs: "push", live: { kind: "marker" }, policy: "press", paths: ["api/**"] },
    ],
  });
  // Main: sha(1) web, sha(2) web (the PR's merge), sha(3) api, sha(4) web.
  const files: Record<number, string> = { 1: "web/a.tsx", 2: "web/b.tsx", 3: "api/c.ts", 4: "web/d.tsx" };
  for (const n of [1, 2, 3, 4]) {
    t.commits.push({ _id: `commit_${n}`, sha: sha(n), message: `change ${n}`, author_name: "Ana", author_email: "a@x", timestamp: NOW, files_changed: 1, insertions: 0, deletions: 0, repository: REPO, team_id: TEAM, branch: "main", files: [file(files[n]!)] });
    await stampMainOrder(ctx, [`commit_${n}` as any], NOW - 10_000 + n);
  }
  // A commit on a branch: main never ordered it.
  t.commits.push({ _id: "commit_branch", sha: sha(7), message: "wip", author_name: "Ana", author_email: "a@x", timestamp: NOW, files_changed: 1, insertions: 0, deletions: 0, repository: REPO, team_id: TEAM, branch: "feature", files: [file("web/x.tsx")] });
  t.pull_requests.push({
    _id: "pr_12", team_id: TEAM, github_pr_id: 99, repository: REPO, number: 12, title: "Checkout", body: "", state: "merged", author_github_username: "ana",
    linked_session_ids: [], files: [file("web/b.tsx")], created_at: NOW - 20_000, updated_at: NOW - 9_000, merged_at: NOW - 9_998, merge_commit_sha: sha(2),
  });
  t.pull_requests.push({ _id: "pr_13", team_id: TEAM, github_pr_id: 100, repository: REPO, number: 13, title: "Open", body: "", state: "open", author_github_username: "ana", linked_session_ids: [], created_at: NOW, updated_at: NOW });
  const as = (user: string) => ({ ...ctx, auth: { getUserIdentity: async () => ({ subject: `${user}|sess` }) } });
  const reach = (ref: string, user = ME) => (get as any)._handler(as(user), { ref });
  const reachMany = (refs: string[], user = ME) => (many as any)._handler(as(user), { refs });
  const mark = (target: string, n: number, status: "live" | "running" | "failed" = "live", at = NOW) =>
    recordDeployMarker(ctx, { workspace: WS, team_id: TEAM, target, sha: sha(n), repository: REPO, source: "m", status, at });
  return { t, ctx, reach, reachMany, mark };
}

describe("a merged pull request's reach", () => {
  test("only the target its files touch, and its state follows the deploys: waiting, going out, live", async () => {
    const w = await world();
    await w.mark("web", 1, "live", NOW - 9_000);
    await w.mark("api", 1, "live", NOW - 9_000);
    const waiting = await w.reach("acme/app#12");
    expect(waiting).toMatchObject({ _id: "acme/app#12", ref: "acme/app#12", state: "waiting", sha: sha(2) });
    expect(waiting.targets.map((x: any) => [x.target, x.state, x.now?.short_id])).toEqual([["web", "waiting", "dp-1"]]);

    // A deploy of a later commit on main is running: it holds the merge by its place on main.
    await w.mark("web", 4, "running", NOW - 5_000);
    const going = await w.reach("Acme/App#12");
    expect(going.state).toBe("going_out");
    expect(going.targets[0]).toMatchObject({ target: "web", state: "going_out", deploy: { short_id: "dp-3", status: "running" }, now: { short_id: "dp-1" } });

    await w.mark("web", 4, "live", NOW - 4_000);
    expect(w.t.deploys.find((d) => d.short_id === "dp-3")).toMatchObject({ status: "live", cut_at: w.t.commits.find((c) => c.sha === sha(4)).main_at });
    const live = await w.reach("acme/app#12");
    expect(live.state).toBe("live");
    expect(live.targets[0]).toMatchObject({ state: "live", deploy: { short_id: "dp-3", status: "live" }, now: null });
  });

  test("a failed deploy after the live one, and a rollback, are what it reports", async () => {
    const w = await world();
    await w.mark("web", 1, "live", NOW - 9_000);
    await w.mark("web", 4, "failed", NOW - 8_000);
    expect((await w.reach("acme/app#12")).targets[0]).toMatchObject({ state: "failed", deploy: { short_id: "dp-2" } });
    await w.mark("web", 2, "live", NOW - 7_000);
    expect((await w.reach("acme/app#12")).state).toBe("live");
    // A rollback to sha(1) is a deploy row of its own (as deployTargets.request writes one), stamped at sha(1)'s place.
    const first = w.t.deploys.find((d) => d.short_id === "dp-1");
    w.t.deploys.push({ ...first, _id: "dp_back", short_id: "dp-9", action: "rollback", rollback_of: "dp-1", created_at: NOW - 6_000, live_at: NOW - 6_000 });
    expect((await w.reach("acme/app#12")).targets[0]).toMatchObject({ state: "rolled_back", deploy: { short_id: "dp-3" }, now: { short_id: "dp-9" } });
  });

  test("a target that names no paths says nothing beside targets that do (Union's line-profile apps beside production)", async () => {
    const w = await world();
    w.t.deploy_targets.push({ ...w.t.deploy_targets[0], _id: "tgt_ops", name: "ops", paths: [] });
    await w.mark("web", 4, "live", NOW - 4_000);
    const r = await w.reach("acme/app#12");
    expect([r.state, r.targets.map((x: any) => x.target)]).toEqual(["live", ["web"]]);
    // In a repository whose targets name no paths, every target ships every change.
    for (const t of w.t.deploy_targets) t.paths = [];
    expect((await w.reach("acme/app#12")).targets.map((x: any) => x.target).sort()).toEqual(["api", "ops", "web"]);
  });

  test("with no files on the row, the merge commit's files decide the targets", async () => {
    const w = await world();
    w.t.pull_requests[0].files = undefined;
    w.t.pull_requests[0].merge_commit_sha = sha(3);
    const r = await w.reach("acme/app#12");
    expect(r.targets.map((x: any) => x.target)).toEqual(["api"]);
  });

  test("an open pull request, a viewer outside the team, or an unknown ref is null", async () => {
    const w = await world();
    await w.mark("web", 4, "live");
    expect(await w.reach("acme/app#13")).toBeNull();
    expect(await w.reach("acme/app#12", STRANGER)).toBeNull();
    expect(await w.reach("acme/app#404")).toBeNull();
    expect(await w.reach("not a ref")).toBeNull();
  });
});

describe("a commit's reach", () => {
  test("a commit on main reads like its pull request; a commit only on a branch is null", async () => {
    const w = await world();
    await w.mark("web", 1, "live", NOW - 9_000);
    await w.mark("api", 3, "live", NOW - 8_000);
    const r = await w.reach(`acme/app@${sha(3).slice(0, 10)}`);
    expect(r).toMatchObject({ _id: `acme/app@${sha(3).slice(0, 10)}`, ref: `acme/app@${sha(3).slice(0, 10)}`, state: "live", sha: sha(3) });
    expect(r.targets.map((x: any) => [x.target, x.state])).toEqual([["api", "live"]]);
    expect((await w.reach(`acme/app@${sha(4)}`)).targets.map((x: any) => [x.target, x.state])).toEqual([["web", "waiting"]]);
    expect(await w.reach(`acme/app@${sha(7)}`)).toBeNull();
    expect(await w.reach(`acme/app@${sha(3)}`, STRANGER)).toBeNull();
  });

  test("other teams' rows of a commit never crowd out the viewer's, on the commit or its pull request", async () => {
    const w = await world();
    const row = w.t.commits.find((c: any) => c.sha === sha(3));
    w.t.commits.unshift(...Array.from({ length: 201 }, (_, i) => ({ ...row, _id: `theirs_${i}`, team_id: `team_x${i}`, main_at: undefined })));
    expect((await w.reach(`acme/app@${sha(3).slice(0, 10)}`)).targets.map((x: any) => x.target)).toEqual(["api"]);
    expect((await w.reachMany([sha(3)])).map((r: any) => r.targets[0].target)).toEqual(["api"]);
    w.t.pull_requests[0].files = undefined;
    w.t.pull_requests[0].merge_commit_sha = sha(3);
    expect((await w.reach("acme/app#12")).targets.map((x: any) => x.target)).toEqual(["api"]);
  });

  // What a target exempts (its `unless`, published with it) ships nothing there: the CLI's duties and this reach agree.
  test("a commit's files that a target exempts reach no deploy of it", async () => {
    const w = await world("admin");
    await (publish as any)._handler(w.ctx, {
      api_token: TOKEN, team_id: TEAM, repository: REPO,
      targets: [
        { name: "web", runs: "push", live: { kind: "marker" }, policy: "press", paths: ["web/**"], unless: ["**/*.test.tsx"] },
        { name: "api", runs: "push", live: { kind: "marker" }, policy: "press", paths: ["api/**"] },
      ],
    });
    expect(w.t.deploy_targets.find((t) => t.name === "web").unless).toEqual(["**/*.test.tsx"]);
    w.t.commits.push({ _id: "commit_5", sha: sha(5), message: "change 5", author_name: "Ana", author_email: "a@x", timestamp: NOW, files_changed: 2, insertions: 0, deletions: 0, repository: REPO, team_id: TEAM, branch: "main", files: [file("web/e.test.tsx"), file("api/e.ts")] });
    await stampMainOrder(w.ctx, ["commit_5" as any], NOW - 1_000);
    expect((await w.reach(`acme/app@${sha(5)}`)).targets.map((x: any) => x.target)).toEqual(["api"]);
    // A publish from a CLI that does not read the key clears it: the target counts its tests again.
    await (publish as any)._handler(w.ctx, {
      api_token: TOKEN, team_id: TEAM, repository: REPO,
      targets: [
        { name: "web", runs: "push", live: { kind: "marker" }, policy: "press", paths: ["web/**"] },
        { name: "api", runs: "push", live: { kind: "marker" }, policy: "press", paths: ["api/**"] },
      ],
    });
    expect(w.t.deploy_targets.find((t) => t.name === "web").unless).toBeUndefined();
    expect((await w.reach(`acme/app@${sha(5)}`)).targets.map((x: any) => x.target).sort()).toEqual(["api", "web"]);
  });

  test("a repository with no targets the viewer can read is null", async () => {
    const w = await world();
    for (const t of w.t.deploy_targets) t.workspace = `user:${STRANGER}`;
    expect(await w.reach("acme/app#12")).toBeNull();
  });
});

describe("a landed run's commit, by its full sha alone", () => {
  test("reads from the repository main ordered it in, alone or a few at once; a branch commit, a short sha or a stranger gets nothing", async () => {
    const w = await world();
    await w.mark("web", 1, "live", NOW - 9_000);
    const one = await w.reach(sha(4));
    expect(one).toMatchObject({ _id: sha(4), ref: sha(4), state: "waiting", sha: sha(4) });
    expect(one.targets.map((x: any) => [x.target, x.state, x.now?.short_id ? "now" : null])).toEqual([["web", "waiting", "now"]]);
    expect(await w.reach(sha(7))).toBeNull();
    expect(await w.reach(sha(4).slice(0, 12))).toBeNull();
    expect(await w.reach(sha(4), STRANGER)).toBeNull();
    const rows = await w.reachMany([sha(4), sha(3), sha(7), "not-a-sha"]);
    expect(rows.map((r: any) => [r._id, r.state])).toEqual([[sha(4), "waiting"], [sha(3), "waiting"]]);
  });
});

test("the last commit of a run's landing answers for all its commits, and not for the change stacked before it", async () => {
  const { t, ctx, reach, reachMany, mark } = await world();
  // One push: a change on api, then one whose fix is on web and whose last commit is only a test.
  const push: Array<[number, string, string]> = [[20, "api/z.ts", "other\n\nCodecast-Run: th70"], [21, "web/fix.tsx", "the fix"], [22, "web/more.tsx", "more"], [23, "tests/fix.test.ts", "the test\n\nCodecast-Session: x\nCodecast-Run: th71"]];
  for (const [n, name, message] of push) t.commits.push({ ...t.commits[0], _id: `commit_${n}`, sha: sha(n), message, files: [file(name)], main_at: undefined, main_push: undefined });
  await stampMainOrder(ctx, push.map(([n]) => `commit_${n}` as any), NOW - 5_000);
  await mark("api", 23);
  expect((await reach(sha(23))).targets).toMatchObject([{ target: "web", state: "waiting" }]);
  expect((await reachMany([sha(23)]))[0].state).not.toBe("live");
  expect((await reach(sha(20))).targets.map((x: any) => x.target)).toEqual(["api"]);
  // A commit in the middle ends no landing and answers for itself.
  expect((await reach(sha(21))).targets.map((x: any) => x.target)).toEqual(["web"]);
  await mark("web", 23);
  expect((await reach(sha(23))).state).toBe("live");
  // Files nobody recorded: it may touch any target.
  delete t.commits.find((c: any) => c.sha === sha(22)).files;
  expect((await reach(sha(23))).targets.map((x: any) => x.target).sort()).toEqual(["api", "web"]);
});

test("a full sha on main in two repositories reads from the one with targets", async () => {
  const w = await world();
  // The same commit mirrored into a fork with no targets, listed first.
  w.t.commits.unshift({ ...w.t.commits.find((c: any) => c.sha === sha(4)), _id: "commit_fork", repository: "fork/app", team_id: TEAM });
  const r = await w.reach(sha(4));
  expect(r?.targets.map((x: any) => x.target)).toEqual(["web"]);
});

test("a deploy's corrected sha moves its place on main: commits after it are no longer live", async () => {
  const w = await world();
  await w.mark("web", 4, "live", NOW - 4_000);
  expect((await w.reach(`acme/app@${sha(4)}`)).state).toBe("live");
  await (correctDeploySha as any)._handler(w.ctx, { deploy: "dp-1", sha: sha(2) });
  expect(w.t.deploys[0].cut_at).toBe(w.t.commits.find((c: any) => c.sha === sha(2)).main_at);
  expect((await w.reach("acme/app#12")).state).toBe("live");
  expect((await w.reach(`acme/app@${sha(4)}`)).state).toBe("waiting");
});

test("a change that went out more than a window of deploys ago names the deploy that first carried it", async () => {
  const w = await world();
  await w.mark("web", 2, "live", NOW - 9_000);
  const first = w.t.deploys.find((d: any) => d.short_id === "dp-1");
  // 22 later web deploys of sha(4), unstamped as prod's are: every one holds the merge, and the newest 20 all do.
  for (let i = 0; i < 22; i++) {
    w.t.deploys.push({ ...first, _id: `dp_later_${i}`, short_id: `dp-${100 + i}`, sha: sha(4), cut_at: undefined, created_at: NOW - 8_000 + i * 10, live_at: NOW - 8_000 + i * 10 + 5 });
  }
  const r = await w.reach("acme/app#12");
  expect(r.targets[0]).toMatchObject({ target: "web", state: "live", deploy: { short_id: "dp-1" } });
});

// The same commit stands once per team, each with its own place on main: another team's place says nothing of a target.
for (const first of ["theirs", "mine"]) test(`a commit another of the viewer's teams placed earlier is not live by that place (${first} first)`, async () => {
  const w = await world();
  await w.mark("web", 1, "live", NOW - 9_000);
  const mine = w.t.commits.find((c: any) => c.sha === sha(2));
  const theirs = { ...mine, _id: "commit_theirs", team_id: "team_2", main_at: NOW - 50_000, files: [file("api/c.ts")] };
  const member = { _id: "m2", user_id: ME, team_id: "team_2", role: "member" };
  if (first === "theirs") { w.t.commits.unshift(theirs); w.t.team_memberships.unshift(member); }
  else { w.t.commits.push(theirs); w.t.team_memberships.push(member); }
  const states = (r: any) => r.targets.map((x: any) => [x.target, x.state]);
  for (const ref of [sha(2), `acme/app@${sha(2)}`, "acme/app#12"]) expect([ref, states(await w.reach(ref))]).toEqual([ref, [["web", "waiting"]]]);
  w.t.pull_requests[0].files = undefined;
  expect(states(await w.reach("acme/app#12"))).toEqual([["web", "waiting"]]);
  // A commit only the other team has on main says nothing of this team's targets, and a merge goes by its own time.
  mine.main_at = undefined;
  expect(await w.reach(sha(2))).toBeNull();
  w.t.pull_requests[0].files = [file("web/b.tsx")];
  expect(states(await w.reach("acme/app#12"))).toEqual([["web", "waiting"]]);
});
