// Evidence marks milestones done, and known links are set at creation
// (lib/priorityLinks.ts): each evidence kind recomputes the milestone with
// done_at = the evidence's own time, and each known link maps a session with
// no pass run.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { patchTask } from "./lib/taskWrite";
import { patchPullRequest } from "./prShepherd";
import { setTaskStatus } from "./orgInit";
import { linkSession, recomputeStepDone } from "./lib/priorityLinks";
import type { Id } from "./_generated/dataModel";
import { typedIn } from "./priorityPassRun.testkit";

setDefaultTimeout(60_000);

const TOKEN = "cc_test_priority_links_ada";
const BEA_TOKEN = "cc_test_priority_links_bea";
const H = 3_600_000;
const NOW = Date.now();
const REPO = "acme/app";

const step = (key: string, refs: Array<{ kind: "task" | "pr" | "session"; id: string }> = []) =>
  ({ key, title: `Milestone ${key}`, tier: "critical" as const, tier_set_by: "pass" as const, refs, done: false });

/**
 * Ada's personal workspace holds pri-1: s1 names task ct-1, s2 names PR
 * acme/app#5, s3 and s4 name nothing (their sessions decide), s5 names ct-3
 * and ct-4. Bea owns pri-9. Sessions: cTask links ct-1, cPr links the PR,
 * cPin is mapped to s3, cDec to s4, cFree to nothing.
 */
async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    const bea = await ctx.db.insert("users", { name: "Bea" } as any);
    for (const [u, token] of [[ada, TOKEN], [bea, BEA_TOKEN]] as const) {
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(token), name: "cli", created_at: NOW, last_used_at: NOW } as any);
    }
    // Priorities is on for both, so it is on in their personal workspaces too.
    const home = await ctx.db.insert("teams", { name: "Home", created_at: NOW, features: { priorities: true } } as any);
    for (const u of [ada, bea]) await ctx.db.insert("team_memberships", { user_id: u, team_id: home, role: "member", joined_at: 1 } as any);
    const ws = `user:${ada}`;
    const p1 = await ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id: "pri-1", title: "Ship it", summary: "", status: "active", ai_rank: 1,
      steps: [
        step("s1", [{ kind: "task", id: "ct-1" }]), step("s2", [{ kind: "pr", id: `${REPO}#5` }]), step("s3"), step("s4"),
        step("s5", [{ kind: "task", id: "ct-3" }, { kind: "task", id: "ct-4" }]), step("s6", [{ kind: "task", id: "ct-5" }]), step("s7", [{ kind: "pr", id: `${REPO}#6` }]),
      ],
      first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 2,
    } as any);
    const p9 = await ctx.db.insert("priorities", {
      user_id: bea, workspace: `user:${bea}`, short_id: "pri-9", title: "Bea's", summary: "", status: "active", ai_rank: 1,
      steps: [step("s1")], first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
    } as any);
    // Each one Ada typed in: priorities read only those (lib/priorityPassSchedule personTyped).
    const conv = async (short_id: string, fields: Record<string, unknown> = {}) => {
      const id = await ctx.db.insert("conversations", {
        user_id: ada, agent_type: "claude_code", session_id: `sess-${short_id}`, short_id, title: short_id,
        started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active", ...fields,
      } as any);
      await typedIn(ctx, id);
      return id;
    };
    const cTask = await conv("jx7task");
    const cPr = await conv("jx7pr01");
    const cPin = await conv("jx7pin1", { priority_id: p1, priority_step_key: "s3" });
    const cDec = await conv("jx7dec1", { priority_id: p1, priority_step_key: "s4" });
    const cFree = await conv("jx7free");
    const plan = await ctx.db.insert("plans", { user_id: ada, workspace: ws, short_id: "pl-1", title: "Plan", status: "active", source: "human", created_at: NOW, updated_at: NOW } as any);
    const task = (short_id: string, fields: Record<string, unknown> = {}) => ctx.db.insert("tasks", {
      user_id: ada, workspace: ws, short_id, title: short_id, status: "open", task_type: "task", priority: "medium", source: "human",
      created_at: NOW, updated_at: NOW, ...fields,
    } as any);
    const ct1 = await task("ct-1", { conversation_ids: [cTask] });
    const ct3 = await task("ct-3", { plan_id: plan });
    const ct4 = await task("ct-4");
    // No session links ct-5: its owner's priorities are where it is found.
    const ct5 = await task("ct-5");
    const pullRequest = (number: number, fields: Record<string, unknown> = {}) => ctx.db.insert("pull_requests", {
      repository: REPO, number, github_pr_id: 1000 + number, title: `PR ${number}`, body: "", state: "open", author_github_username: "ada",
      linked_session_ids: [cPr], created_at: NOW, updated_at: NOW, ...fields,
    } as any);
    const pr = await pullRequest(5);
    // A pull request of another team's repository counts toward none of Ada's personal priorities.
    const elsewhere = await ctx.db.insert("teams", { name: "Elsewhere", created_at: NOW } as any);
    const foreignPr = await pullRequest(6, { team_id: elsewhere });
    return { ada, bea, p1, p9, cTask, cPr, cPin, cDec, cFree, ct1, ct3, ct4, ct5, pr, foreignPr };
  });
  return { t, ...ids };
}

const stepOf = async (t: any, p: Id<"priorities">, key: string) => (await t.run((ctx: any) => ctx.db.get(p))).steps.find((s: any) => s.key === key);
const convOf = (t: any, id: Id<"conversations">) => t.run((ctx: any) => ctx.db.get(id));

describe("a pass never undoes what tasks and pull requests say", () => {
  const applyPlan = (t: any, ada: Id<"users">, started_at: number, updates: unknown[]) => t.mutation((internal as any).priorityPassRun.applyPlan, {
    user_id: ada, workspace: `user:${ada}`, started_at, from_cursor: 1, cursor_at: 2, model: "m",
    plan: { creates: [], updates, merges: [], sessions: [], unmap: [], notes: [], rewritten: [] },
  });

  test("a task closing while the model reads: the stale plan renames another milestone, and s1 stays done at the close", async () => {
    const { t, ada, p1, ct1 } = await world();
    // The pass read pri-1 with s1 open; its task closes during the call.
    const read = (await t.run((ctx: any) => ctx.db.get(p1))).steps;
    const closedAt = NOW - H;
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct1), { status: "done", closed_at: closedAt }));
    expect(await stepOf(t, p1, "s1")).toMatchObject({ done: true, done_at: closedAt });
    await applyPlan(t, ada, NOW, [{ short_id: "pri-1", patch: { steps: read.map((s: any) => (s.key === "s3" ? { ...s, title: "Renamed" } : s)) } }]);
    expect(await stepOf(t, p1, "s1")).toMatchObject({ done: true, done_at: closedAt });
    expect((await stepOf(t, p1, "s3")).title).toBe("Renamed");
  });

  test("the pass cannot flip a milestone its merged pull request closed back to not done; only evidence reopens it", async () => {
    const { t, ada, p1, pr } = await world();
    const mergedAt = NOW - 2 * H;
    await t.run((ctx: any) => patchPullRequest(ctx, pr, { state: "merged", merged_at: mergedAt }));
    expect(await stepOf(t, p1, "s2")).toMatchObject({ done: true, done_at: mergedAt });
    const steps = (await t.run((ctx: any) => ctx.db.get(p1))).steps;
    await applyPlan(t, ada, NOW, [{ short_id: "pri-1", patch: { steps: steps.map((s: any) => (s.key === "s2" ? { key: s.key, title: s.title, tier: s.tier, tier_set_by: "pass", refs: s.refs, done: false } : s)) } }]);
    expect(await stepOf(t, p1, "s2")).toMatchObject({ done: true, done_at: mergedAt });
  });

  test("the pass cannot reopen a milestone a pin or the person closed by attaching a task to it", async () => {
    const { t, ada, p1 } = await world();
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done", serves: "pri-1/s3" });
    await t.withIdentity({ subject: `${ada}|session` }).mutation((api as any).priorities.setStepDone, { short_id: "pri-1", step_key: "s4", done: true });
    const before = (await t.run((ctx: any) => ctx.db.get(p1))).steps;
    // ct-4 is open: attached, it would hand both milestones back to their tasks.
    const steps = before.map((s: any) => (s.key === "s3" || s.key === "s4" ? { ...s, refs: [{ kind: "task", id: "ct-4" }], done: false } : s));
    await applyPlan(t, ada, NOW, [{ short_id: "pri-1", patch: { steps } }]);
    for (const key of ["s3", "s4"]) {
      const was = before.find((s: any) => s.key === key);
      expect(await stepOf(t, p1, key)).toMatchObject({ done: true, done_at: was.done_at, done_set_by: was.done_set_by, refs: [] });
    }
  });

  test("a done pin naming its milestone lands while the model reads: the stale plan keeps it done; the person can reopen it", async () => {
    const { t, ada, p1, cPin } = await world();
    const read = (await t.run((ctx: any) => ctx.db.get(p1))).steps;
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done", serves: "pri-1/s3" });
    const pinnedAt = (await convOf(t, cPin)).thread_state_at;
    expect(await stepOf(t, p1, "s3")).toMatchObject({ done: true, done_at: pinnedAt, done_set_by: "evidence" });
    // The stale plan shows s3 open and renames s4; a later one leaves s3 out altogether.
    await applyPlan(t, ada, NOW, [{ short_id: "pri-1", patch: { steps: read.map((s: any) => (s.key === "s4" ? { ...s, title: "Renamed" } : s)) } }]);
    expect(await stepOf(t, p1, "s3")).toMatchObject({ done: true, done_at: pinnedAt, done_set_by: "evidence" });
    expect((await stepOf(t, p1, "s4")).title).toBe("Renamed");
    await applyPlan(t, ada, NOW, [{ short_id: "pri-1", patch: { steps: read.filter((s: any) => s.key !== "s3") } }]);
    expect(await stepOf(t, p1, "s3")).toMatchObject({ done: true, done_at: pinnedAt, done_set_by: "evidence" });
    await t.withIdentity({ subject: `${ada}|session` }).mutation((api as any).priorities.setStepDone, { short_id: "pri-1", step_key: "s3", done: false });
    expect(await stepOf(t, p1, "s3")).toMatchObject({ done: false, done_set_by: "person" });
  });

  test("a catch-up that builds a priority from tasks closed last week dates each milestone by its tasks' closes, not the pass", async () => {
    const { t, ada, ct1, ct3, ct4 } = await world();
    const D = 24 * H;
    await t.run(async (ctx: any) => {
      await ctx.db.patch(ct1, { status: "done", closed_at: NOW - 7 * D });
      await ctx.db.patch(ct3, { status: "done", closed_at: NOW - 6 * D });
      await ctx.db.patch(ct4, { status: "done", closed_at: NOW - 5 * D });
    });
    const done = (key: string, refs: Array<{ kind: "task"; id: string }>) => ({ ...step(key, refs), done: true, done_at: NOW });
    await t.mutation((internal as any).priorityPassRun.applyPlan, {
      user_id: ada, workspace: `user:${ada}`, started_at: NOW, from_cursor: 1, cursor_at: 2, model: "m",
      plan: {
        creates: [{ ref: "new-1", title: "Last week", summary: "", status: "active", ai_rank: 2, serves: null, steps: [done("s1", [{ kind: "task", id: "ct-1" }]), done("s2", [{ kind: "task", id: "ct-3" }, { kind: "task", id: "ct-4" }]), { ...step("s3"), done: true, done_at: NOW }], last_active_at: NOW, first_seen_at: NOW, pass_at: NOW }],
        updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [],
      },
    });
    const created = await t.run(async (ctx: any) => (await ctx.db.query("priorities").collect()).find((p: any) => p.title === "Last week"));
    expect(created.steps.map((s: any) => [s.key, s.done, s.done_at])).toEqual([["s1", true, NOW - 7 * D], ["s2", true, NOW - 5 * D], ["s3", true, NOW]]);
  });

  test("nor its closed task's; a task reopening does reopen it", async () => {
    const { t, ada, p1, ct1 } = await world();
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct1), { status: "done", closed_at: NOW - H }));
    const steps = (await t.run((ctx: any) => ctx.db.get(p1))).steps;
    await applyPlan(t, ada, NOW, [{ short_id: "pri-1", patch: { steps: steps.map((s: any) => (s.key === "s1" ? { key: s.key, title: s.title, tier: s.tier, tier_set_by: "pass", refs: s.refs, done: false } : s)) } }]);
    expect(await stepOf(t, p1, "s1")).toMatchObject({ done: true, done_at: NOW - H });
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct1), { status: "in_progress", closed_at: undefined }));
    expect((await stepOf(t, p1, "s1")).done).toBe(false);
  });
});

describe("evidence marks a milestone done at the evidence's own time", () => {
  test("a linked task closing: done_at is the task's close, not when it was written", async () => {
    const { t, p1, ct1 } = await world();
    const closedAt = NOW - 3 * H;
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct1), { status: "done", closed_at: closedAt, updated_at: NOW }));
    expect(await stepOf(t, p1, "s1")).toMatchObject({ done: true, done_at: closedAt });
    // Reopened, the milestone reopens with it.
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct1), { status: "in_progress", closed_at: undefined }));
    const reopened = await stepOf(t, p1, "s1");
    expect(reopened.done).toBe(false);
    expect(reopened.done_at).toBeUndefined();
  });

  test("`cast task update --status done` lands the same way", async () => {
    const { t, p1, ct1 } = await world();
    await t.mutation(api.tasks.update, { api_token: TOKEN, short_id: "ct-1", status: "done" });
    const task = await t.run((ctx: any) => ctx.db.get(ct1));
    expect(await stepOf(t, p1, "s1")).toMatchObject({ done: true, done_at: task.closed_at });
  });

  test("done_at is when the done condition became true: the last open task dropped after another finished", async () => {
    const { t, p1, ct3, ct4 } = await world();
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct3), { status: "done", closed_at: NOW - 3 * H }));
    expect((await stepOf(t, p1, "s5")).done).toBe(false);
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct4), { status: "dropped", closed_at: NOW - H }));
    expect(await stepOf(t, p1, "s5")).toMatchObject({ done: true, done_at: NOW - H });
  });

  test("a task no session links is found through its owner", async () => {
    const { t, p1, ct5 } = await world();
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct5), { status: "done", closed_at: NOW - H }));
    expect(await stepOf(t, p1, "s6")).toMatchObject({ done: true, done_at: NOW - H });
  });

  test("an org proposal's close (orgInit setTaskStatus) lands the same way", async () => {
    const { t, p1, ct1 } = await world();
    const at = NOW - 2 * H;
    await t.run(async (ctx: any) => setTaskStatus(ctx, {}, await ctx.db.get(ct1), "done", at));
    expect(await stepOf(t, p1, "s1")).toMatchObject({ done: true, done_at: at });
    await t.run(async (ctx: any) => setTaskStatus(ctx, {}, await ctx.db.get(ct1), "open", NOW));
    expect((await stepOf(t, p1, "s1")).done).toBe(false);
  });

  test("with priorities off in the task's workspace, a close reads nothing past the flag and recomputes nothing", async () => {
    const { t, p1, ct1 } = await world();
    const tables: string[] = [];
    await t.run(async (ctx: any) => {
      for (const team of await ctx.db.query("teams").collect()) await ctx.db.patch(team._id, { features: {} });
      const db = new Proxy(ctx.db, {
        get(target: any, prop: string) {
          if (prop === "query") return (table: string) => (tables.push(table), target.query(table));
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await patchTask({ ...ctx, db }, await ctx.db.get(ct1), { status: "done", closed_at: NOW - H });
    });
    expect(tables.filter((x) => x !== "team_memberships")).toEqual([]);
    expect((await stepOf(t, p1, "s1")).done).toBe(false);
  });

  test("a cascade closing many tasks reads the owner's priorities once", async () => {
    const { t, p1, ct1, ct3, ct4, ct5 } = await world();
    const reads = await t.run(async (ctx: any) => {
      let n = 0;
      const db = new Proxy(ctx.db, {
        get(target: any, prop: string) {
          if (prop === "query") return (table: string) => { if (table === "priorities") n++; return target.query(table); };
          const v = target[prop];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const counted = { ...ctx, db };
      for (const id of [ct1, ct3, ct4, ct5]) await patchTask(counted, await ctx.db.get(id), { status: "done", closed_at: NOW - H });
      return n;
    });
    expect(reads).toBe(1);
    for (const key of ["s1", "s5", "s6"]) expect((await stepOf(t, p1, key)).done).toBe(true);
  });

  test("a linked PR merging: done_at is the merge", async () => {
    const { t, p1, pr } = await world();
    const mergedAt = NOW - 2 * H;
    await t.run((ctx: any) => patchPullRequest(ctx, pr, { state: "merged", merged_at: mergedAt }));
    expect(await stepOf(t, p1, "s2")).toMatchObject({ done: true, done_at: mergedAt });
  });

  test("a team PR linked only from a private session reaches its team milestone; closing the last open one unmerged finishes it, and reopening it reopens the milestone", async () => {
    const { t, ada } = await world();
    const { p, open } = await t.run(async (ctx: any) => {
      const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, features: { priorities: true } });
      await ctx.db.insert("team_memberships", { user_id: ada, team_id: acme, role: "member", joined_at: 1 });
      const p = await ctx.db.insert("priorities", {
        user_id: ada, workspace: `team:${acme}`, short_id: "pri-3", title: "Team PRs", summary: "", status: "active", ai_rank: 1,
        steps: [step("s1", [{ kind: "pr", id: `${REPO}#7` }, { kind: "pr", id: `${REPO}#8` }])], first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW,
      });
      const priv = await ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: "sess-privpr", short_id: "jx7ppr1", title: "private",
        started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, team_visibility: "private", status: "active",
      });
      const pr = (number: number, fields: Record<string, unknown>) => ctx.db.insert("pull_requests", {
        team_id: acme, repository: REPO, number, github_pr_id: 2000 + number, title: `PR ${number}`, body: "", author_github_username: "ada",
        linked_session_ids: [priv], created_at: NOW, updated_at: NOW, ...fields,
      });
      await pr(7, { state: "merged", merged_at: NOW - 3 * H });
      return { p, open: await pr(8, { state: "open" }) };
    });
    await t.run((ctx: any) => patchPullRequest(ctx, open, { state: "closed", closed_at: NOW - H }));
    expect(await stepOf(t, p, "s1")).toMatchObject({ done: true, done_at: NOW - H });
    await t.run((ctx: any) => patchPullRequest(ctx, open, { state: "open", closed_at: undefined }));
    const reopened = await stepOf(t, p, "s1");
    expect([reopened.done, reopened.done_at]).toEqual([false, undefined]);
  });

  test("a milestone whose PR is still open stays open when the pass judges it done", async () => {
    const { t, ada, p1 } = await world();
    const steps = (await t.run((ctx: any) => ctx.db.get(p1))).steps.map((s: any) => (s.key === "s2" ? { ...s, done: true, done_at: NOW } : s));
    await t.mutation((internal as any).priorityPassRun.applyPlan, {
      user_id: ada, workspace: `user:${ada}`, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [{ short_id: "pri-1", patch: { steps } }], merges: [], sessions: [], unmap: [], notes: [], rewritten: [] },
    });
    expect((await stepOf(t, p1, "s2")).done).toBe(false);
  });

  test("a milestone's PRs all closed unmerged: not done, even where the pass judged it done", async () => {
    const { t, p1, pr } = await world();
    await t.run(async (ctx: any) => {
      const p = await ctx.db.get(p1);
      await ctx.db.patch(p1, { steps: p.steps.map((s: any) => (s.key === "s2" ? { ...s, done: true, done_at: NOW - 5 * H } : s)) });
    });
    await t.run((ctx: any) => patchPullRequest(ctx, pr, { state: "closed", closed_at: NOW - H }));
    expect((await stepOf(t, p1, "s2")).done).toBe(false);
  });

  test("a milestone naming a PR not found here is still the PRs' to close: a pin naming it closes nothing and says so", async () => {
    const { t, ada, p1 } = await world();
    // s7 names a PR of another team's repository, which resolves to nothing in this workspace.
    await t.run((ctx: any) => ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: "sess-jx7s7", short_id: "jx7s7", title: "s7", started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active",
      priority_id: p1, priority_step_key: "s7",
    }));
    const res = await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7s7", text: "Shipped", status: "done", serves: "pri-1/s7" });
    expect(res.serves_decided_by).toBe("pull_requests");
    expect((await stepOf(t, p1, "s7")).done).toBe(false);
    // Evidence itself never lets a pin close it either.
    expect(await t.run((ctx: any) => recomputeStepDone(ctx, p1, "s7", NOW))).toBe(false);
  });

  test("a PR that first arrives already merged marks its author's team milestone done at the merge", async () => {
    const { t, ada } = await world();
    const { p, acme } = await t.run(async (ctx: any) => {
      await ctx.db.patch(ada, { github_username: "ada" });
      const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, features: { priorities: true } });
      await ctx.db.insert("team_memberships", { user_id: ada, team_id: acme, role: "member", joined_at: 1 });
      const p = await ctx.db.insert("priorities", {
        user_id: ada, workspace: `team:${acme}`, short_id: "pri-4", title: "Team PR", summary: "", status: "active", ai_rank: 1,
        steps: [step("s1", [{ kind: "pr", id: `${REPO}#42` }])], first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW,
      });
      return { p, acme };
    });
    const mergedAt = NOW - 4 * H;
    await t.mutation((internal as any).pull_requests.syncPRFromGitHub, {
      team_id: acme, github_pr_id: 4242, repository: REPO, number: 42, title: "PR 42", body: "", state: "merged", author_github_username: "ada",
      created_at: NOW - 5 * H, updated_at: mergedAt, merged_at: mergedAt,
    });
    expect(await stepOf(t, p, "s1")).toMatchObject({ done: true, done_at: mergedAt });
  });

  test("a PR of another team's workspace counts toward no personal milestone", async () => {
    const { t, p1, foreignPr } = await world();
    await t.run((ctx: any) => patchPullRequest(ctx, foreignPr, { state: "merged", merged_at: NOW - H }));
    expect((await stepOf(t, p1, "s7")).done).toBe(false);
  });

  test("a decision answered on a mapped session closes nothing: a card is a question asked mid-work", async () => {
    const { t, ada, p1, cDec } = await world();
    const decision = await t.run((ctx: any) => ctx.db.insert("session_decisions", {
      conversation_id: cDec, session_id: "sess-jx7dec1", user_id: ada, question: "Flip the flag?", options: [{ label: "Yes" }, { label: "No" }],
      blocking: true, status: "pending", created_at: NOW,
    }));
    await t.withIdentity({ subject: `${ada}|session` }).mutation(api.sessionDecisions.resolve, { decision_id: decision, status: "answered", answer_index: 0 });
    expect((await t.run((ctx: any) => ctx.db.get(decision))).resolved_at).toBeNumber();
    expect((await stepOf(t, p1, "s4")).done).toBe(false);
  });

  test("a co-owner's done pin closes nothing and is told of no milestone; the runner's does", async () => {
    const { t, bea, p1, cPin } = await world();
    await t.run((ctx: any) => ctx.db.patch(cPin, { owner_user_id: bea }));
    const theirs = await t.mutation(api.conversations.setThreadState, { api_token: BEA_TOKEN, session: "jx7pin1", text: "Shipped", status: "done", serves: "pri-1/s3" });
    expect((await stepOf(t, p1, "s3")).done).toBe(false);
    const bare = await t.mutation(api.conversations.setThreadState, { api_token: BEA_TOKEN, session: "jx7pin1", text: "Shipped", status: "done" });
    for (const res of [theirs, bare]) {
      for (const field of ["milestone", "serves_mismatch", "serves_unlinked", "serves_refused", "serves_decided_by"]) expect(res[field]).toBeUndefined();
    }
    expect((await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done" })).milestone).toEqual({ serves: "pri-1/s3", title: "Milestone s3" });
  });

  test("with priorities off where the priority is, a --serves done pin closes nothing and the reply says nothing of milestones", async () => {
    const { t, p1 } = await world();
    await t.run(async (ctx: any) => { for (const team of await ctx.db.query("teams").collect()) await ctx.db.patch(team._id, { features: {} }); });
    const named = await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done", serves: "pri-1/s3" });
    expect((await stepOf(t, p1, "s3")).done).toBe(false);
    const bare = await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done" });
    const unlinked = await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7free", text: "Shipped", status: "done", serves: "pri-1/s3" });
    for (const res of [named, bare, unlinked]) {
      for (const field of ["milestone", "serves_mismatch", "serves_unlinked", "serves_refused", "serves_decided_by"]) expect(res[field]).toBeUndefined();
    }
  });

  test("a bare done pin closes nothing (it means the turn was delivered); the reply names the milestone and how to close it", async () => {
    const { t, p1 } = await world();
    const res = await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done" });
    expect((await stepOf(t, p1, "s3")).done).toBe(false);
    expect(res.milestone).toEqual({ serves: "pri-1/s3", title: "Milestone s3" });
    // A working pin, or a done one that names its milestone, gets no hint.
    expect((await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "More", status: "working" })).milestone).toBeUndefined();
  });

  test("a done pin serving its milestone closes it at the pin time, and a later one keeps that time", async () => {
    const { t, p1, cPin } = await world();
    const res = await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done", serves: "pri-1/s3" });
    expect(res.milestone).toBeUndefined();
    const pinnedAt = (await convOf(t, cPin)).thread_state_at;
    expect(await stepOf(t, p1, "s3")).toMatchObject({ done: true, done_at: pinnedAt });
    await new Promise((r) => setTimeout(r, 5));
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped again", status: "done", serves: "pri-1/s3" });
    expect((await stepOf(t, p1, "s3")).done_at).toBe(pinnedAt);
  });

  test("a plan handoff's pin closes its milestone; a pin that closes nothing says why: a worker's, one already done, one its tasks decide", async () => {
    const { t, ada, p1, cPin } = await world();
    const make = (short_id: string, step: string, fields: Record<string, unknown>) => t.run((ctx: any) => ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: `sess-${short_id}`, short_id, title: short_id, started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active",
      priority_id: p1, priority_step_key: step, ...fields,
    }));
    const handoff = await make("jx7hand", "s4", { parent_conversation_id: cPin, parent_message_uuid: "m-1" });
    await make("jx7wrkr", "s3", { parent_conversation_id: cPin });
    await make("jx7task", "s1", {});
    const done = (session: string, serves: string) => t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session, text: "Shipped", status: "done", serves });
    const handed = await done("jx7hand", "pri-1/s4");
    expect(handed.serves_refused).toBeUndefined();
    expect(await stepOf(t, p1, "s4")).toMatchObject({ done: true, done_at: (await convOf(t, handoff)).thread_state_at, done_set_by: "evidence" });
    expect((await done("jx7hand", "pri-1/s4")).serves_refused).toEqual({ serves: "pri-1/s4", reason: "done" });
    expect((await done("jx7wrkr", "pri-1/s3")).serves_refused).toEqual({ serves: "pri-1/s3", reason: "worker" });
    expect((await stepOf(t, p1, "s3")).done).toBe(false);
    expect((await done("jx7task", "pri-1/s1")).serves_decided_by).toBe("tasks");
  });

  test("a link replays a done pin only while it is the session's pin now: cleared or rewritten in place, it replays nothing", async () => {
    const { t, ada, p1, cFree } = await world();
    const map = (session: string, step: string) => t.mutation((internal as any).priorityPassRun.applyPlan, {
      user_id: ada, workspace: `user:${ada}`, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [], merges: [], sessions: [{ session, priority: "pri-1", step_key: step }], unmap: [], notes: [], rewritten: [] },
    });
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7free", text: "Shipped", status: "done", serves: "pri-1/s3" });
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7free", text: "" });
    await map("jx7free", "s3");
    expect((await stepOf(t, p1, "s3")).done).toBe(false);
    // Rewritten without a new pin event (the web's own edit): not that pin any more.
    const other = await t.run((ctx: any) => ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: "sess-jx7edit", short_id: "jx7edit", title: "edit", started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active",
    }));
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7edit", text: "Shipped", status: "done", serves: "pri-1/s4" });
    await t.run((ctx: any) => ctx.db.patch(other, { thread_state: "Reopened: one more fix", thread_state_status: "working" }));
    await map("jx7edit", "s4");
    expect((await stepOf(t, p1, "s4")).done).toBe(false);
    void cFree;
  });

  test("a link replays a done pin only while it is the session's newest: a later working pin takes it back", async () => {
    const { t, ada, p1, cFree } = await world();
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7free", text: "Shipped", status: "done", serves: "pri-1/s3" });
    await new Promise((r) => setTimeout(r, 5));
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7free", text: "Found a bug, back on it", status: "working" });
    await t.mutation((internal as any).priorityPassRun.applyPlan, {
      user_id: ada, workspace: `user:${ada}`, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [], merges: [], sessions: [{ session: "jx7free", priority: "pri-1", step_key: "s3" }], unmap: [], notes: [], rewritten: [] },
    });
    expect((await convOf(t, cFree)).priority_step_key).toBe("s3");
    expect((await stepOf(t, p1, "s3")).done).toBe(false);
  });

  test("a milestone the pass judged done earlier takes a later --serves pin's own time, with the evidence mark", async () => {
    const { t, p1, cPin } = await world();
    await t.run(async (ctx: any) => {
      const p = await ctx.db.get(p1);
      await ctx.db.patch(p1, { steps: p.steps.map((s: any) => (s.key === "s3" ? { ...s, done: true, done_at: NOW - 5 * H } : s)) });
    });
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done", serves: "pri-1/s3" });
    expect(await stepOf(t, p1, "s3")).toMatchObject({ done: true, done_at: (await convOf(t, cPin)).thread_state_at, done_set_by: "evidence" });
  });

  test("one pass maps an unlinked session onto the milestone its done pin named and judges it done: the pin's time and mark win", async () => {
    const { t, ada, p1, cFree } = await world();
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7free", text: "Shipped", status: "done", serves: "pri-1/s3" });
    const t0 = (await convOf(t, cFree)).thread_state_at;
    await new Promise((r) => setTimeout(r, 5));
    const steps = (await t.run((ctx: any) => ctx.db.get(p1))).steps.map((s: any) => (s.key === "s3" ? { ...s, done: true, done_at: Date.now() } : s));
    await t.mutation((internal as any).priorityPassRun.applyPlan, {
      user_id: ada, workspace: `user:${ada}`, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [{ short_id: "pri-1", patch: { steps } }], merges: [], sessions: [{ session: "jx7free", priority: "pri-1", step_key: "s3" }], unmap: [], notes: [], rewritten: [] },
    });
    expect(await stepOf(t, p1, "s3")).toMatchObject({ done: true, done_at: t0, done_set_by: "evidence" });
  });

  test("a done pin naming a milestone from a session on none is kept, and counts at its own time once the pass or a link puts the session there", async () => {
    const { t, ada, p1, cFree } = await world();
    const res = await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7free", text: "Shipped", status: "done", serves: "pri-1/s3" });
    expect(res.serves_unlinked).toEqual({ serves: "pri-1/s3" });
    const pinnedAt = (await convOf(t, cFree)).thread_state_at;
    expect((await stepOf(t, p1, "s3")).done).toBe(false);
    await new Promise((r) => setTimeout(r, 5));
    // The pass maps it to pri-1/s3: the pin counts, at the pin's time.
    await t.mutation((internal as any).priorityPassRun.applyPlan, {
      user_id: ada, workspace: `user:${ada}`, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [], merges: [], sessions: [{ session: "jx7free", priority: "pri-1", step_key: "s3" }], unmap: [], notes: [], rewritten: [] },
    });
    expect(await stepOf(t, p1, "s3")).toMatchObject({ done: true, done_at: pinnedAt, done_set_by: "evidence" });

    // A link the same way: a second session's pin on s4, then a link onto s4.
    const other = await t.run((ctx: any) => ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: "sess-jx7late", short_id: "jx7late", title: "late", started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active",
    }));
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7late", text: "Done", status: "done", serves: "pri-1/s4" });
    const at = (await convOf(t, other)).thread_state_at;
    expect(await t.run(async (ctx: any) => linkSession(ctx, await ctx.db.get(other), p1, "s4"))).toBe(true);
    expect(await stepOf(t, p1, "s4")).toMatchObject({ done: true, done_at: at });
  });

  test("dropped milestones: the person's drop takes it off its sessions, a pin naming it says so, and the pass maps no session onto it", async () => {
    const { t, ada, p1, cPin, cFree } = await world();
    await t.withIdentity({ subject: `${ada}|session` }).mutation((api as any).priorities.dropStep, { short_id: "pri-1", step_key: "s3" });
    const pinned = await convOf(t, cPin);
    expect(pinned.priority_id).toBe(p1);
    expect(pinned.priority_step_key).toBeUndefined();
    // Mapped to a dropped milestone (an older link): the pin naming it closes nothing and says the session is on no milestone.
    await t.run((ctx: any) => ctx.db.patch(cPin, { priority_step_key: "s3" }));
    const res = await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done", serves: "pri-1/s3" });
    expect(res.serves_unlinked).toEqual({ serves: "pri-1/s3" });
    expect((await stepOf(t, p1, "s3")).done).toBe(false);
    // A plan that writes no steps still maps no session onto the dropped one.
    await t.mutation((internal as any).priorityPassRun.applyPlan, {
      user_id: ada, workspace: `user:${ada}`, started_at: Date.now(), from_cursor: 1, cursor_at: 2, model: "m",
      plan: { creates: [], updates: [], merges: [], sessions: [{ session: "jx7free", priority: "pri-1", step_key: "s3" }], unmap: [], notes: [], rewritten: [] },
    });
    const free = await convOf(t, cFree);
    expect(free.priority_id).toBe(p1);
    expect(free.priority_step_key).toBeUndefined();
  });

  test("a done pin naming another milestone, or from a worker, closes nothing", async () => {
    const { t, ada, p1, cPin } = await world();
    await t.run((ctx: any) => ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: "sess-jx7wrk1", short_id: "jx7wrk1", title: "w", started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active",
      priority_id: p1, priority_step_key: "s4", parent_conversation_id: cPin,
    }));
    const other = await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done", serves: "pri-1/s4" });
    // The reply says so: the CLI prints "--serves pri-1/s4 doesn't match this session's milestone pri-1/s3; nothing closed".
    expect(other.serves_mismatch).toEqual({ serves: "pri-1/s4", milestone: "pri-1/s3" });
    const worker = await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7wrk1", text: "Shipped", status: "done", serves: "pri-1/s4" });
    expect(worker.serves_mismatch).toBeUndefined();
    expect([(await stepOf(t, p1, "s3")).done, (await stepOf(t, p1, "s4")).done]).toEqual([false, false]);
    // A matching one carries no mismatch.
    expect((await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done", serves: "pri-1/s3" })).serves_mismatch).toBeUndefined();
  });

  test("a team task linked only from a private session lands on its team milestone", async () => {
    const { t, ada } = await world();
    const { p, task } = await t.run(async (ctx: any) => {
      const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, features: { priorities: true } });
      await ctx.db.insert("team_memberships", { user_id: ada, team_id: acme, role: "member", joined_at: 1 });
      const ws = `team:${acme}`;
      const p = await ctx.db.insert("priorities", {
        user_id: ada, workspace: ws, short_id: "pri-2", title: "Team", summary: "", status: "active", ai_rank: 1,
        steps: [step("s1", [{ kind: "task", id: "ct-20" }])], first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW,
      });
      const c = await ctx.db.insert("conversations", {
        user_id: ada, team_id: acme, agent_type: "claude_code", session_id: "sess-team", short_id: "jx7team", title: "private",
        started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, team_visibility: "private", status: "active",
      });
      const task = await ctx.db.insert("tasks", {
        user_id: ada, team_id: acme, workspace: ws, short_id: "ct-20", title: "t", status: "open", task_type: "task", priority: "medium", source: "human",
        created_at: NOW, updated_at: NOW, conversation_ids: [c],
      });
      return { p, task };
    });
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(task), { status: "done", closed_at: NOW - H }));
    expect(await stepOf(t, p, "s1")).toMatchObject({ done: true, done_at: NOW - H });
  });

  test("session evidence never closes a milestone its open task still holds", async () => {
    const { t, p1, cPin } = await world();
    await t.run((ctx: any) => ctx.db.patch(cPin, { priority_step_key: "s1" }));
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Done for now", status: "done" });
    expect((await stepOf(t, p1, "s1")).done).toBe(false);
  });
});

describe("a finished critical path finishes its priority at once, without waiting for a pass", () => {
  // pri-1 with s1 (task ct-1) as its only critical milestone: every other one is polish.
  const onlyS1Critical = (t: any, p1: Id<"priorities">, fields: Record<string, unknown> = {}) => t.run(async (ctx: any) => {
    const p = await ctx.db.get(p1);
    await ctx.db.patch(p1, { steps: p.steps.map((s: any) => (s.key === "s1" ? s : { ...s, tier: "polish" })), ...fields });
  });
  const rowOf = (t: any, p: Id<"priorities">) => t.run((ctx: any) => ctx.db.get(p));

  test("its last critical task closing marks it done at the close; reopening puts it back in its place", async () => {
    const { t, p1, ct1 } = await world();
    await onlyS1Critical(t, p1, { ai_rank: 3 });
    const closedAt = NOW - 3 * H;
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct1), { status: "done", closed_at: closedAt, updated_at: NOW }));
    expect(await rowOf(t, p1)).toMatchObject({ status: "done", done_at: closedAt, ai_rank: 3 });
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct1), { status: "in_progress", closed_at: undefined }));
    const reopened = await rowOf(t, p1);
    expect(reopened).toMatchObject({ status: "active", ai_rank: 3 });
    expect(reopened.done_at).toBeUndefined();
  });

  test("reopening one whose place the pass has since ended puts it after every active one", async () => {
    const { t, ada, p1, ct1 } = await world();
    await onlyS1Critical(t, p1);
    await t.run(async (ctx: any) => ctx.db.insert("priorities", {
      user_id: ada, workspace: `user:${ada}`, short_id: "pri-2", title: "Other", summary: "", status: "active", ai_rank: 5,
      steps: [], first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
    } as any));
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct1), { status: "done", closed_at: NOW - H }));
    await t.run((ctx: any) => ctx.db.patch(p1, { ai_rank: undefined }));
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct1), { status: "in_progress", closed_at: undefined }));
    expect(await rowOf(t, p1)).toMatchObject({ status: "active", ai_rank: 6 });
  });

  test("merging a priority with open critical milestones into a finished one reopens the survivor", async () => {
    const { t, ada, p1, ct1 } = await world();
    await onlyS1Critical(t, p1);
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct1), { status: "done", closed_at: NOW - H }));
    expect((await rowOf(t, p1)).status).toBe("done");
    await t.run(async (ctx: any) => ctx.db.insert("priorities", {
      user_id: ada, workspace: `user:${ada}`, short_id: "pri-2", title: "Other", summary: "", status: "active", ai_rank: 2,
      steps: [step("s1")], first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, session_count: 0,
    } as any));
    await t.mutation((api as any).priorities.cliMerge, { api_token: TOKEN, short_id: "pri-2", into: "pri-1" });
    expect((await rowOf(t, p1)).status).toBe("active");
  });

  test("an open polish milestone does not hold it; an open critical one does", async () => {
    const { t, p1, ct1 } = await world();
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct1), { status: "done", closed_at: NOW - H }));
    expect((await rowOf(t, p1)).status).toBe("active");
  });

  test("the person's own milestone press finishes it, and its echo says so; their undo reopens it", async () => {
    const { t, p1 } = await world();
    await onlyS1Critical(t, p1);
    const echo = await t.mutation((api as any).priorities.cliMilestone, { api_token: TOKEN, short_id: "pri-1", step_key: "s1", done: true });
    expect(echo).toMatchObject({ status: "done" });
    expect((await rowOf(t, p1)).status).toBe("done");
    await t.mutation((api as any).priorities.cliMilestone, { api_token: TOKEN, short_id: "pri-1", step_key: "s1", done: false });
    expect((await rowOf(t, p1)).status).toBe("active");
  });

  test("re-tiering the last open critical milestone to polish finishes it", async () => {
    const { t, p1, ct1 } = await world();
    await onlyS1Critical(t, p1);
    await t.run(async (ctx: any) => {
      const p = await ctx.db.get(p1);
      await ctx.db.patch(p1, { steps: p.steps.map((s: any) => (s.key === "s3" ? { ...s, tier: "critical" } : s)) });
    });
    await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct1), { status: "done", closed_at: NOW - H }));
    expect((await rowOf(t, p1)).status).toBe("active");
    await t.mutation((api as any).priorities.cliSetStepTier, { api_token: TOKEN, short_id: "pri-1", step_key: "s3", tier: "polish" });
    expect((await rowOf(t, p1)).status).toBe("done");
  });

  test("a status the person holds, or a set-aside, never moves", async () => {
    for (const fields of [{ status: "active", status_set_by: "person" }, { status: "set_aside" }]) {
      const { t, p1, ct1 } = await world();
      await onlyS1Critical(t, p1, fields);
      await t.run(async (ctx: any) => patchTask(ctx, await ctx.db.get(ct1), { status: "done", closed_at: NOW - H }));
      expect((await rowOf(t, p1)).status).toBe(fields.status);
    }
  });

  test("a done pin serving its session's last critical milestone finishes the priority", async () => {
    const { t, p1 } = await world();
    await t.run(async (ctx: any) => {
      const p = await ctx.db.get(p1);
      await ctx.db.patch(p1, { steps: p.steps.map((s: any) => ({ ...s, tier: s.key === "s3" ? "critical" : "polish" })) });
    });
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done" });
    expect((await rowOf(t, p1)).status).toBe("active");
    await t.mutation(api.conversations.setThreadState, { api_token: TOKEN, session: "jx7pin1", text: "Shipped", status: "done", serves: "pri-1/s3" } as any);
    expect((await rowOf(t, p1)).status).toBe("done");
  });
});
