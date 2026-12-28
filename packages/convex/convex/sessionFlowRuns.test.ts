import { linkReaderFor } from "./lib/access";
import { expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { forConversation, forTeam } from "./sessionFlowRuns";
import { enrichRun } from "./workflow_runs";

// A session's change runs (flows.md FL4): the flows of the pool that take a branch, and a flow the session wrote for
// its own change, which names no kind but lands the branch through the ship segment. Synthetic data only.

const TEAM = "team_1";
const WS = `team:${TEAM}`;
const ME = "user_me";
const CONV = "conv_1";

const own = `digraph land_built_change {\n  graph [label="Built change", takes="task,branch", draft="jx7dhj9"]\n  check [flow="check"]\n  land [label="Land", flow="ship"]\n  start -> check -> land -> exit\n}`;
const pool = `digraph change {\n  graph [kind="line", takes="task,branch"]\n}`;
// A repository's own Change that only extends the library's (codecast's .codecast/flows/change.cast): its takes and kind are the library's.
const variant = `digraph change {\n  graph [extends="change"]\n  local_ci [before="pr", label="Local CI", shape=parallelogram, script="bun run ci"]\n}`;
const segment = `digraph check {\n  graph [kind="segment", takes="branch"]\n  verify [flow="checker"]\n}`;

function world() {
  const run = (id: string, workflow: string, created: number, status = "completed") => ({
    _id: id, workflow_id: workflow, user_id: ME, workspace: WS, team_id: TEAM, spawner_conversation_id: CONV,
    status, created_at: created, updated_at: created, node_statuses: [], merge: { sha: "a".repeat(40), at: created },
  });
  const t: Record<string, any[]> = {
    users: [{ _id: ME, name: "Ana" }],
    team_memberships: [{ _id: "m1", user_id: ME, team_id: TEAM, role: "member" }],
    teams: [{ _id: TEAM, name: "Acme" }],
    conversations: [{ _id: CONV, user_id: ME, team_id: TEAM, title: "s" }],
    tasks: [],
    workflows: [{ _id: "wf_own", source: own, slug: "land-built-change" }, { _id: "wf_pool", source: pool, slug: "change" }, { _id: "wf_seg", source: segment, slug: "check" }, { _id: "wf_variant", source: variant, slug: "change" }],
    workflow_runs: [run("run_own", "wf_own", 3), run("run_pool", "wf_pool", 2), run("run_seg", "wf_seg", 1), run("run_variant", "wf_variant", 0, "running")],
  };
  const ctx = { db: makeFakeDb(t), auth: { getUserIdentity: async () => ({ subject: `${ME}|sess` }) } } as any;
  return ctx;
}

test("a session's own landing flow counts as its change run beside the pool's; a segment run alone does not", async () => {
  const ctx = world();
  const runs = await (forConversation as any)._handler(ctx, { conversation_id: CONV });
  expect(runs.map((r: any) => [r._id, r.takes_change])).toEqual([["run_own", true], ["run_pool", true], ["run_variant", true]]);
  // The inbox card reads each session's newest change run: the one its own flow made.
  const team = await (forTeam as any)._handler(ctx, { team_id: TEAM });
  expect(team.map((r: any) => r._id)).toEqual(["run_own"]);
});

test("a run of a project's change flow that only extends the library's counts, live or ended: it takes the change the library flow takes", async () => {
  const ctx = world();
  const t = (ctx.db as any);
  await t.insert("workflows", { _id: "wf_ext", source: `digraph change {\n  graph [extends="change"]\n}`, slug: "change" });
  const base = { workflow_id: "wf_ext", workflow_name: "change", user_id: ME, workspace: WS, team_id: TEAM, spawner_conversation_id: CONV, node_statuses: [] };
  await t.insert("workflow_runs", { ...base, _id: "run_ext_live", status: "running", current_node_id: "deploy__wait", created_at: 5, updated_at: 5 });
  await t.insert("workflow_runs", { ...base, _id: "run_ext_done", status: "failed", created_at: 4, updated_at: 4 });
  const ids = (await (forConversation as any)._handler(ctx, { conversation_id: CONV })).map((r: any) => r._id);
  expect(ids).toContain("run_ext_live");
  // It reads the library flow's takes through `extends` (shared flowRunAttr), so its ended run is a change run too.
  expect(ids).toContain("run_ext_done");
  // The team feed (the phone's) carries it too: it is the session's newest change run.
  const team = (await (forTeam as any)._handler(ctx, { team_id: TEAM })).map((r: any) => r._id);
  expect(team).toEqual(["run_ext_live"]);
});

test("every run row says whether it carries a change, whichever feed brought it", async () => {
  const ctx = world();
  // The team's run lists feed the same collection as the session's: a segment run there reads as no change.
  expect((await enrichRun(ctx, await ctx.db.get("run_seg"), linkReaderFor(ctx, ME as any))).takes_change).toBe(false);
  expect((await enrichRun(ctx, await ctx.db.get("run_own"), linkReaderFor(ctx, ME as any))).takes_change).toBe(true);
  expect((await enrichRun(ctx, await ctx.db.get("run_variant"), linkReaderFor(ctx, ME as any))).takes_change).toBe(true);
});

test("the team feed reads no station's session or its task's comments: each message a station wrote would re-run it for the whole team", async () => {
  const ctx = world();
  const STATION = "conv_station";
  const db = ctx.db;
  await db.insert("conversations", { _id: STATION, user_id: ME, team_id: TEAM, session_id: "sess-station", title: "station" });
  const task = await db.insert("tasks", { title: "t", user_id: ME });
  await db.insert("task_comments", { task_id: task, conversation_id: STATION, comment_type: "review", text: "Handoff: done\n\nok", created_at: 5 });
  await db.patch("run_own", { task_id: task, node_statuses: [{ node_id: "check", status: "running", session_id: "sess-station" }] });
  const tables = new Set<string>();
  const ids = new Set<string>();
  const watched = { ...db, query: (t: string) => (tables.add(t), db.query(t)), get: (id: string) => (ids.add(String(id)), db.get(id)) };
  const rows = await (forTeam as any)._handler({ ...ctx, db: watched }, { team_id: TEAM });
  expect(rows.map((r: any) => r._id)).toContain("run_own");
  expect(rows.find((r: any) => r._id === "run_own").node_statuses[0].session).toBeUndefined();
  expect(tables.has("task_comments")).toBe(false);
  expect(ids.has(STATION)).toBe(false);
  expect([...tables].filter((t) => t === "conversations")).toEqual([]);
});

test("the team feed reads each flow's row once, for picking its runs and for shaping them: a row holds the whole graph", async () => {
  const ctx = world();
  const db = ctx.db;
  await db.insert("conversations", { _id: "conv_2", user_id: ME, team_id: TEAM, title: "s2" });
  await db.insert("workflow_runs", { ...(await db.get("run_own")), _id: "run_own_2", spawner_conversation_id: "conv_2", created_at: 5, updated_at: 5 });
  const gets = new Map<string, number>();
  const watched = { ...db, get: (id: string) => (gets.set(String(id), (gets.get(String(id)) ?? 0) + 1), db.get(id)) };
  const rows = await (forTeam as any)._handler({ ...ctx, db: watched }, { team_id: TEAM });
  expect(rows.map((r: any) => r._id).sort()).toEqual(["run_own", "run_own_2"]);
  expect(gets.get("wf_own")).toBe(1);
});
