import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { deployLines, recentForTeam, recentStamp } from "./deployRefs";
import { patchConversationVisibility } from "./lib/conversationVisibility";

// A team's deploy list names the sessions and tasks each deploy carried. A
// commit's session can be private to its owner (team_id is routing), so each
// title is shown only to a viewer who may read that session or task.

const TEAM = "teams_acme";
const WS = `team:${TEAM}`;
const ANA = "users_ana";
const BEN = "users_ben";
const EVE = "users_eve"; // no team

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

function ctxAs(userId: string, o: { priorities?: boolean } = {}) {
  const db = makeFakeDb({
    users: [{ _id: ANA }, { _id: BEN }, { _id: EVE }],
    teams: [{ _id: TEAM, name: "Acme", features: { priorities: o.priorities ?? false } }],
    team_memberships: [
      { _id: "m1", user_id: ANA, team_id: TEAM, role: "member", visibility: "full" },
      { _id: "m2", user_id: BEN, team_id: TEAM, role: "member", visibility: "full" },
    ],
    conversations: [
      { _id: "conv_open", title: "Shared fix", user_id: BEN, team_id: TEAM, is_private: false },
      { _id: "conv_private", title: "Secret work", user_id: BEN, team_id: TEAM, is_private: true, priority_id: "pri_ben", git_branch: "ben/secret" },
    ],
    priorities: [{ _id: "pri_ben", short_id: "pri-4", title: "Ship the board", user_id: BEN, workspace: `user:${BEN}`, status: "active", steps: [] }],
    // Main's rows: a checkout's numstat counts its lines, a push webhook names files with none (its insertions count
    // files), and a squash merge's lines are its pull request's.
    commits: [
      { _id: "c_a", sha: SHA_A, repository: "o/r", team_id: TEAM, message:"one", files: [{ filename: "x.ts", status: "modified", additions: 7, deletions: 2, changes: 9 }, { filename: "y.ts", status: "added", additions: 3, deletions: 0, changes: 3 }], insertions: 10, deletions: 2, pr_number: 41 },
      { _id: "c_b", sha: SHA_B, repository: "o/r", team_id: TEAM, message:"two (#42)", files: [{ filename: "z.ts", status: "modified", additions: 0, deletions: 0, changes: 0 }], insertions: 1, deletions: 0 },
      { _id: "c_c", sha: SHA_C, repository: "o/r", team_id: TEAM, message:"three", files: [{ filename: "w.ts", status: "modified", additions: 0, deletions: 0, changes: 0 }], insertions: 1, deletions: 0 },
    ],
    pull_requests: [{ _id: "pr_42", repository: "o/r", number: 42, head_ref: "ana/two", additions: 120, deletions: 30, merge_commit_sha: SHA_B }],
    tasks: [
      { _id: "task_team", short_id: "ct-1", title: "Team task", user_id: BEN, team_id: TEAM, workspace: WS },
      { _id: "task_private", short_id: "ct-2", title: "Private task", user_id: BEN, team_id: TEAM, workspace: `user:${BEN}` },
    ],
    session_owners: [],
    deploys: [{
      _id: "dep_1", workspace: WS, team_id: TEAM, target: "backend", repository: "o/r", short_id: "dp-1", status: "live", trigger: "manual", source: "marker",
      created_at: 1, carries: [],
      commits: [
        { sha: SHA_A, subject: "one", conversation_id: "conv_open", task_ids: ["task_team"] },
        { sha: SHA_B, subject: "two (#42)", conversation_id: "conv_private", task_ids: ["task_private"] },
        { sha: SHA_C, subject: "three", conversation_id: "conv_private" },
        // Recorded on the deploy but never seen on main: nothing to read its branch from.
        { sha: "d".repeat(40), subject: "four", conversation_id: "conv_open", task_ids: ["task_team"] },
      ],
    }],
  });
  return { db, auth: { getUserIdentity: async () => ({ subject: `${userId}|sess`, tokenIdentifier: "x" }) } } as any;
}

const run = (userId: string, o: { priorities?: boolean } = {}) => (recentForTeam as any)._handler(ctxAs(userId, o), { team_id: TEAM });

describe("deployRefs.recentForTeam", () => {
  // One after another, the list waited on the database once per deploy, session and task: 1.05 s p50 in prod (2027-01-01).
  test("loads its deploys together, newest first, and reads each session and task once", async () => {
    const ctx = ctxAs(ANA);
    const first = (await ctx.db.query("deploys").collect())[0];
    for (let i = 2; i <= 6; i++) await ctx.db.insert("deploys", { ...first, _id: undefined, short_id: `dp-${i}`, created_at: i, commits: [{ sha: SHA_A, subject: "one", conversation_id: `conv_${i}`, task_ids: ["task_team"] }, first.commits[0]] });
    const base = ctx.db;
    const gets: string[] = [];
    let open = 0, most = 0;
    ctx.db = new Proxy(base, {
      get(target: any, prop) {
        if (prop !== "get") return typeof target[prop] === "function" ? target[prop].bind(target) : target[prop];
        return async (id: any) => {
          gets.push(String(id));
          most = Math.max(most, ++open);
          await new Promise((r) => setTimeout(r, 1));
          open--;
          return target.get(id);
        };
      },
    });
    const out = await (recentForTeam as any)._handler(ctx, { team_id: TEAM });
    expect(out.map((d: any) => d.short_id)).toEqual(["dp-6", "dp-5", "dp-4", "dp-3", "dp-2", "dp-1"]);
    expect(out[0].sessions.map((c: any) => c.conversation_id)).toEqual(["conv_open"]);
    expect(out[0].tasks.map((t: any) => t.short_id)).toEqual(["ct-1"]);
    for (const id of ["conv_open", "task_team"]) expect(gets.filter((g) => g === id)).toHaveLength(1);
    expect(most).toBeGreaterThanOrEqual(6);
  });

  test("a teammate sees the team visible session and task, never the private ones", async () => {
    const [d] = await run(ANA);
    expect(d.sessions.map((s: any) => s.title)).toEqual(["Shared fix"]);
    expect(d.tasks.map((t: any) => t.short_id)).toEqual(["ct-1"]);
    expect(d.commit_rows[1].tasks).toEqual([]);
  });

  test("the owner still sees their own private session and task", async () => {
    const [d] = await run(BEN);
    expect(d.sessions.map((s: any) => s.title).sort()).toEqual(["Secret work", "Shared fix"]);
    expect(d.tasks.map((t: any) => t.short_id).sort()).toEqual(["ct-1", "ct-2"]);
  });

  test("someone outside the team gets nothing", async () => {
    expect(await run(EVE)).toEqual([]);
  });

  test("each session names its owner; a session the viewer may not read names nobody", async () => {
    const [mate] = await run(ANA);
    expect(mate.sessions).toEqual([{ conversation_id: "conv_open", short_id: "conv_op", title: "Shared fix", user_id: BEN, priority: null, task_short_ids: ["ct-1"] }]);
    const [own] = await run(BEN);
    expect(own.sessions.map((s: any) => s.user_id)).toEqual([BEN, BEN]);
  });

  test("a session's priority shows only while the team has priorities on, to a viewer who may read it, with its owner and rank", async () => {
    const [off] = await run(BEN);
    // Said as null, never left out: the web store merges rows, and a missing key would keep a removed priority.
    expect(off.sessions.find((s: any) => s.conversation_id === "conv_private").priority).toBeNull();
    const [on] = await run(BEN, { priorities: true });
    expect(on.sessions.find((s: any) => s.conversation_id === "conv_private").priority).toEqual({ id: "pri-4", title: "Ship the board", rank: 1, user_id: BEN });
    expect(on.sessions.find((s: any) => s.conversation_id === "conv_open").priority).toBeNull();
  });

  test("each session names the tasks its commits carry, only those the viewer may read", async () => {
    const [own] = await run(BEN);
    expect(own.sessions.find((x: any) => x.conversation_id === "conv_private").task_short_ids).toEqual(["ct-2"]);
    expect(own.sessions.find((x: any) => x.conversation_id === "conv_open").task_short_ids).toEqual(["ct-1"]);
  });

  test("the list reads no commit rows or pull requests: lines and branches are deployLines' to read", async () => {
    const [d] = await run(BEN);
    for (const r of d.commit_rows) for (const k of ["insertions", "deletions", "pr_number", "branch"]) expect(k in r).toBe(false);
  });

  test("a session's tasks span every commit of the deploy, past the rows it lists", async () => {
    const many = Array.from({ length: 45 }, (_, i) => ({ sha: i.toString(16).padStart(40, "0"), subject: `c${i}`, conversation_id: "conv_open", ...(i === 44 ? { task_ids: ["task_team"] } : {}) }));
    const ctx = ctxAs(BEN);
    const dep = ctx.db._tables.deploys[0];
    dep.commits = many;
    const [d] = await (recentForTeam as any)._handler(ctx, { team_id: TEAM });
    expect(d.commit_rows).toHaveLength(40);
    expect(d.commit_rows.some((r: any) => r.subject === "c44")).toBe(false);
    expect(d.sessions.find((x: any) => x.conversation_id === "conv_open").task_short_ids).toEqual(["ct-1"]);
  });

});

const lines = (userId: string, deploy_id = "dep_1") => (deployLines as any)._handler(ctxAs(userId), { deploy_id });

describe("deployRefs.deployLines", () => {
  test("each listed commit with its lines, pull request and branch, from its row on main", async () => {
    const { rows } = await lines(BEN);
    expect(rows).toEqual([
      // The checkout's numstat: the files' own counts; no pull request, no session branch.
      { sha: SHA_A, insertions: 10, deletions: 2, pr_number: 41, branch: null },
      // A push webhook row with no line counts, squash-merged as #42: the pull request's lines and head.
      { sha: SHA_B, insertions: 120, deletions: 30, pr_number: 42, branch: "ana/two" },
      // Nothing recorded its lines: none are claimed (never the row's file count); the branch is its session's.
      { sha: SHA_C, pr_number: null, branch: "ben/secret" },
      // Codecast never saw it on main: no lines, the branch still said.
      { sha: "d".repeat(40), pr_number: null, branch: null },
    ]);
  });

  test("a session's branch is never read for a viewer who may not read that session", async () => {
    const { rows } = await lines(ANA);
    expect(rows[2]).toEqual({ sha: SHA_C, pr_number: null, branch: null });
  });

  test("someone outside the team, or a deploy that does not exist, gets no rows", async () => {
    expect(await lines(EVE)).toEqual({ rows: [] });
    expect(await lines(BEN, "dep_missing")).toEqual({ rows: [] });
  });

  test("only the rows the list shows", async () => {
    const ctx = ctxAs(BEN);
    ctx.db._tables.deploys[0].commits = Array.from({ length: 45 }, (_, i) => ({ sha: i.toString(16).padStart(40, "0"), subject: `c${i}` }));
    const { rows } = await (deployLines as any)._handler(ctx, { deploy_id: "dep_1" });
    expect(rows).toHaveLength(40);
  });
});

describe("deployRefs.recentStamp", () => {
  const stamp = (ctx: any) => (recentStamp as any)._handler(ctx, { team_id: TEAM }) as Promise<string>;
  const titles = async (ctx: any) => (await (recentForTeam as any)._handler(ctx, { team_id: TEAM }))[0].sessions.map((s: any) => s.title);

  test("holds still while its sessions talk, and reads none of their conversations", async () => {
    const ctx = ctxAs(ANA);
    const before = await stamp(ctx);
    expect(before).toHaveLength(16);
    const gets: string[] = [];
    const base = ctx.db;
    ctx.db = new Proxy(base, { get: (t: any, k) => (k === "get" ? (id: any) => { gets.push(String(id)); return t.get(id); } : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
    await base.patch("conv_open", { updated_at: 99, message_count: 12 });
    await base.patch("task_team", { updated_at: 99 });
    expect(await stamp(ctx)).toBe(before);
    expect(gets).toContain("task_team");
    expect(gets.filter((id) => id.startsWith("conv_"))).toEqual([]);
  });

  test("moves when a deploy starts, goes live or learns what it carried", async () => {
    const ctx = ctxAs(ANA);
    const seen = [await stamp(ctx)];
    const first = (await ctx.db.query("deploys").collect())[0];
    await ctx.db.patch(first._id, { status: "failed", finished_at: 7 });
    seen.push(await stamp(ctx));
    await ctx.db.patch(first._id, { commits: [{ ...first.commits[0], task_ids: ["task_team", "task_private"] }, ...first.commits.slice(1)] });
    seen.push(await stamp(ctx));
    await ctx.db.insert("deploys", { ...first, _id: undefined, short_id: "dp-2", created_at: 2 });
    seen.push(await stamp(ctx));
    expect(new Set(seen).size).toBe(4);
  });

  test("moves when a session it names is made private, and again when it is shared", async () => {
    const ctx = ctxAs(ANA);
    const conv = () => ctx.db.get("conv_open");
    const seen = [await stamp(ctx)];
    expect(await titles(ctx)).toEqual(["Shared fix"]);
    await patchConversationVisibility(ctx, await conv(), { is_private: true, team_visibility: "private" }, BEN as any);
    seen.push(await stamp(ctx));
    expect(await titles(ctx)).toEqual([]);
    await patchConversationVisibility(ctx, await conv(), { is_private: false, team_visibility: "full" }, BEN as any);
    seen.push(await stamp(ctx));
    expect(await titles(ctx)).toEqual(["Shared fix"]);
    expect(new Set(seen).size).toBe(3);
  });

  test("moves when a task it names leaves the team, and when a member shares less", async () => {
    const ctx = ctxAs(ANA);
    const seen = [await stamp(ctx)];
    await ctx.db.patch("task_team", { workspace: `user:${BEN}` });
    seen.push(await stamp(ctx));
    await ctx.db.patch("m2", { visibility: "hidden" });
    seen.push(await stamp(ctx));
    expect(new Set(seen).size).toBe(3);
  });

  test("someone outside the team gets an empty stamp", async () => {
    expect(await stamp(ctxAs(EVE))).toBe("");
  });
});
