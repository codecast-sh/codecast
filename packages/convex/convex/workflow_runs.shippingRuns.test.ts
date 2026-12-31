// The Deploys page's Shipping column reads a team's Ship runs still on their way to main (workflow_runs.shippingRuns):
// runs of a flow that takes a change, not merged, not superseded, the newest of each task. Run under convex-test.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { checkVerdictOf, shipTrackOf } from "./lib/shipTrack";

const api = anyApi as any;
const NOW = Date.now();
const DAY = 86_400_000;

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    const ben = await ctx.db.insert("users", { name: "Ben" } as any);
    const eve = await ctx.db.insert("users", { name: "Eve" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW } as any);
    const other = await ctx.db.insert("teams", { name: "Other", created_at: NOW } as any);
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "admin", joined_at: NOW } as any);
    await ctx.db.insert("team_memberships", { user_id: ben, team_id: team, role: "member", joined_at: NOW } as any);
    await ctx.db.insert("team_memberships", { user_id: eve, team_id: other, role: "admin", joined_at: NOW } as any);
    const ws = `team:${team}`;
    const change = await ctx.db.insert("workflows", { user_id: ana, workspace: ws, name: "change", slug: "change", label: "Change", source: 'digraph change { graph [kind="line", takes="branch"] }', nodes: ["pr", "review", "land"].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1), shape: "box", type: "agent" })), edges: [], created_at: NOW, updated_at: NOW } as any);
    const build = await ctx.db.insert("workflows", { user_id: ana, workspace: ws, name: "build", slug: "build", source: "digraph build { }", nodes: [], edges: [], created_at: NOW, updated_at: NOW } as any);
    const session = (user_id: any, title: string, is_private: boolean) => ctx.db.insert("conversations", {
      user_id, team_id: team, is_private, title, git_root: "/repo", agent_type: "claude_code", session_id: `s-${title}`,
      started_at: NOW, updated_at: NOW, message_count: 1, status: "active",
    } as any);
    const open = await session(ben, "Ben's open session", false);
    const secret = await session(ben, "Ben's private session", true);
    return { ana, ben, eve, team, other, ws, change, build, open, secret };
  });
  const run = (o: { task?: any; status?: string; flow?: any; workspace?: string; at?: number; updated?: number; spawner?: any; extra?: Record<string, unknown> } = {}) =>
    t.run((ctx) => ctx.db.insert("workflow_runs", {
      user_id: ids.ana, workspace: o.workspace ?? ids.ws, team_id: ids.team, workflow_id: o.flow ?? ids.change, ...(o.task ? { task_id: o.task } : {}),
      status: o.status ?? "running", current_node_id: "review", node_statuses: [{ node_id: "pr", status: "completed" }, { node_id: "review", status: "running", label: "Review" }],
      ...(o.spawner ? { spawner_conversation_id: o.spawner } : {}),
      created_at: o.at ?? NOW - 1000, updated_at: o.updated ?? o.at ?? NOW - 1000, ...(o.extra ?? {}),
    } as any));
  const task = (n: number, status = "in_progress") => t.run((ctx) => ctx.db.insert("tasks", { short_id: `ct-${n}`, title: `Task ${n}`, status, workspace: ids.ws, team_id: ids.team, user_id: ids.ana, created_at: NOW, updated_at: NOW } as any));
  const readAll = (who: any, team = ids.team) => t.withIdentity({ subject: `${who}|session` }).query(api.workflow_runs.shippingRuns, { team_id: team });
  const read = async (who: any, team = ids.team) => (await readAll(who, team)).runs;
  return { t, ids, run, task, read, readAll };
}

describe("workflow_runs.shippingRuns", () => {
  test("keeps unmerged Ship runs and drops merged, completed, non-change and stale ones", async () => {
    const { ids, run, read } = await setup();
    const t1 = await run({ status: "running" });
    const t2 = await run({ status: "paused", extra: { gate_prompt: "Ship it?" } });
    const t3 = await run({ status: "failed", extra: { fail_reason: "CI red" } });
    await run({ status: "completed" });
    await run({ extra: { merge: { sha: "a".repeat(40), branch: "b", into: "main", at: NOW } } });
    await run({ extra: { node_statuses: [{ node_id: "land__landed", status: "completed" }] } });
    await run({ flow: ids.build });
    await run({ updated: NOW - 31 * DAY });
    const rows = await read(ids.ana);
    expect(rows.map((r: any) => r._id).sort()).toEqual([t1, t2, t3].sort());
    expect(rows.find((r: any) => r._id === t2).gate_prompt).toBe("Ship it?");
    expect(rows.find((r: any) => r._id === t3).fail_reason).toBe("CI red");
  });

  test("a stopped run leaves once its change reached main another way, and stays for a landing from before it began", async () => {
    const { t, ids, run, task, read } = await setup();
    const landed = (id: any, at: number) => t.run((ctx) => ctx.db.patch(id, { landed: { sha: "a".repeat(40), at, url: "https://example.com/c", repository: "o/r", branch: "main", own_at: at } } as any));
    const [a, b, c] = [await task(11, "in_review"), await task(12), await task(13)];
    await run({ task: a, status: "failed", at: NOW - 5000 });
    await landed(a, NOW - 1000);
    const older = await run({ task: b, status: "failed", at: NOW - 5000 });
    await landed(b, NOW - 9000);
    const live = await run({ task: c, status: "running", at: NOW - 5000 });
    await landed(c, NOW - 1000);
    expect((await read(ids.ana)).map((r: any) => r._id).sort()).toEqual([older, live].sort());
  });

  test("one row per task, its newest run; a later merged round or a closed task leaves none", async () => {
    const { run, task, read, ids } = await setup();
    const a = await task(1);
    await run({ task: a, status: "failed", at: NOW - 5000 });
    const newest = await run({ task: a, status: "running", at: NOW - 1000 });
    const b = await task(2);
    await run({ task: b, status: "failed", at: NOW - 5000 });
    await run({ task: b, status: "completed", at: NOW - 1000, extra: { merge: { sha: "b".repeat(40), branch: "x", into: "main", at: NOW } } });
    const c = await task(3, "done");
    await run({ task: c, status: "failed" });
    const loose1 = await run();
    const loose2 = await run();
    const rows = await read(ids.ana);
    expect(rows.map((r: any) => r._id).sort()).toEqual([newest, loose1, loose2].sort());
    expect(rows.find((r: any) => r._id === newest)).toMatchObject({ task_short_id: "ct-1", task_title: "Task 1", workflow_slug: "change", workflow_label: "Change", current_node_label: "Review" });
  });

  test("a stopped run says who has it while it is looked after, and nothing once that is settled", async () => {
    const { run, read, ids } = await setup();
    const owed = { since: NOW - 9000, stopped_at: NOW - 9000, step: "session" as const, why: "Its session was told to ship it again", restarts: 0, asked_at: NOW - 8000, asked: ids.open };
    const told = await run({ status: "failed", extra: { owed, owed_look_at: NOW + 1000 } });
    const settled = await run({ status: "failed", extra: { owed } });
    const rows = await read(ids.ana);
    expect(rows.find((r: any) => r._id === told).owed).toEqual({ why: owed.why, since: owed.since, by: "session" });
    expect(rows.find((r: any) => r._id === settled).owed).toBeNull();
  });

  test("another flow's later run on the task (a build, an eval) keeps the Ship card", async () => {
    const { run, task, read, ids } = await setup();
    const a = await task(5);
    const ship = await run({ task: a, status: "running", at: NOW - 5000 });
    await run({ task: a, flow: ids.build, status: "running", at: NOW - 1000 });
    const b = await task(6);
    const failed = await run({ task: b, status: "failed", at: NOW - 5000 });
    await run({ task: b, flow: ids.build, status: "completed", at: NOW - 1000 });
    expect((await read(ids.ana)).map((r: any) => r._id).sort()).toEqual([ship, failed].sort());
  });

  test("a superseded live run is dropped: here it stands at a station its flow no longer has", async () => {
    const { run, read, ids } = await setup();
    const current = await run();
    await run({ extra: { current_node_id: "triage" } });
    expect((await read(ids.ana)).map((r: any) => r._id)).toEqual([current]);
  });

  test("slim rows: station ids and statuses only, and no conversation's title (the page's pills read their own)", async () => {
    const { run, read, ids } = await setup();
    await run({ spawner: ids.secret, at: NOW - 2000 });
    await run({ spawner: ids.open, at: NOW - 1000 });
    const [open, secret] = await read(ids.ana);
    expect(open.node_statuses).toEqual([{ node_id: "pr", status: "completed" }, { node_id: "review", status: "running", label: "Review" }]);
    expect(secret.spawner_conversation_id).toBe(ids.secret);
    expect(Object.keys(open).sort()).toEqual([
      "_id", "ask", "check_verdict", "ci_verdict", "created_at", "current_node_id", "current_node_label", "fail_reason", "gate_decision_short_id", "gate_decision_status", "gate_node_id", "gate_prompt", "holds", "lease_place",
      "merge", "node_statuses", "origin_conversation_id", "owed", "pr", "primary_conversation_id", "project_path", "review", "review_verdict", "spawner_conversation_id", "stand_in", "status", "task_id",
      "task_short_id", "task_title", "track", "updated_at", "user_id", "waiting_on_session", "workflow_label", "workflow_slug",
    ]);
  });

  // ct-102514: the card read "Fixing review findings" while the session it waited on asked a person.
  test("a run waiting on its session carries the wait, with the station's start that dates the session's ask", async () => {
    const { run, read, ids } = await setup();
    await run({ spawner: ids.open, at: NOW - 1000, extra: {
      current_node_id: "land",
      node_statuses: [{ node_id: "pr", status: "completed" }, { node_id: "land", status: "running", started_at: NOW - 500 }],
      waiting_on_session: { node_id: "land", conversation_id: ids.open, since: NOW - 400, note: "merging waits on your call", blocked: true },
    } });
    const [row] = await read(ids.ana);
    expect(row.waiting_on_session).toEqual({ node_id: "land", conversation_id: ids.open, since: NOW - 400, blocked: true, note: "merging waits on your call" });
    expect(row.node_statuses.at(-1)).toEqual({ node_id: "land", status: "running", started_at: NOW - 500 });
  });

  test("another team's runs never show, and a stranger or a signed-out reader gets nothing", async () => {
    const { t, run, read, ids } = await setup();
    await run();
    await run({ workspace: `team:${ids.other}` });
    expect(await read(ids.ana)).toHaveLength(1);
    expect(await read(ids.eve)).toEqual([]);
    expect(await read(ids.eve, ids.other)).toHaveLength(1);
    expect(await t.query(api.workflow_runs.shippingRuns, { team_id: ids.team })).toEqual({ runs: [], shippers: [] });
  });

  test("a run carries its stations' verdicts and its merge", async () => {
    const { run, read, ids } = await setup();
    await run({ extra: { ci_verdict: { node_id: "ci", green: true, head_sha: "h1", at: 5, attempt: 1 }, review_verdict: { node_id: "review", verdict: "approve", head_sha: "h1", at: 6, attempt: 1 } } });
    const [row] = await read(ids.ana);
    expect(row).toMatchObject({ ci_verdict: { green: true, head_sha: "h1", at: 5 }, review_verdict: { verdict: "approve", at: 6, head_sha: "h1" }, merge: null, gate_node_id: null });
    await run({ status: "paused", extra: { gate_node_id: "land" }, at: NOW });
    expect((await read(ids.ana))[0].gate_node_id).toBe("land");
    await run({ extra: { spawner_stand_in: true }, at: NOW + 1 });
    expect((await read(ids.ana))[0].stand_in).toBe(true);
    // The rail reads a verdict on the PR's head only (shared deployTargets verdictOnHead): the heads Merge only rebased ride along.
    await run({ extra: { review_verdict: { node_id: "review", verdict: "ship", head_sha: "h1", at: 7, attempt: 1 }, station_rebases: [{ from: "h1", to: "h2", at: 8, attempt: 1 }] }, at: NOW + 2 });
    expect((await read(ids.ana))[0].station_rebases).toEqual([{ from: "h1", to: "h2" }]);
  });
});

describe("workflow_runs.shippingRuns track", () => {
  const node = (id: string) => ({ id, label: id, shape: "box", type: "agent" });
  test("a pr station or Union's land segment is the pr track; a personal or sit flow lands direct", async () => {
    const { t, ids, run, read } = await setup();
    const flow = (name: string, source: string, nodes: string[]) => t.run((ctx) => ctx.db.insert("workflows", { user_id: ids.ana, workspace: ids.ws, name, slug: name, source, nodes: nodes.map(node), edges: [], created_at: NOW, updated_at: NOW } as any));
    const union = await flow("union-change", 'digraph union { graph [kind="line", takes="branch"]\n  start [shape=Mdiamond]\n  land [flow="land"]\n  start -> land\n}', ["start", "land"]);
    const personal = await flow("personal", 'digraph personal { graph [kind="line", takes="task,branch"]\n  land [label="Land", script="@personal/land.sh"]\n  landed [label="Landed"]\n  deploy [label="Deploy"]\n  exit [shape=Msquare, label="Live"]\n}', ["round", "check", "review", "land", "landed", "deploy", "exit"]);
    const sitBuild = await flow("ship-now", 'digraph build { graph [kind="line", takes="task,branch"]\n  check  [flow="check"]\n  review [flow="review"]\n  ship   [flow="ship"]\n  deploy [flow="deploy"]\n}', ["start", "check", "review", "ship", "deploy", "exit"]);
    const change = await run({ status: "running" });
    // A Union run still before its land segment's pr station: the graph already says pr.
    const atLand = await run({ flow: union, status: "running", extra: { current_node_id: "land", node_statuses: [{ node_id: "start", status: "completed" }, { node_id: "land", status: "running" }] } });
    const direct = await run({ flow: personal, status: "running" });
    const shipNow = await run({ flow: sitBuild, status: "running" });
    // The library change flow run in direct mode (ship_mode=direct): its graph holds a pr station it never visits.
    const library = await flow("change-library", 'digraph change { graph [kind="line", takes="branch"]\n  pr [label="PR"]\n  direct_check [label="Check"]\n  direct_review [label="Review"]\n}', ["pr", "review", "land", "direct_check", "direct_review", "direct_deploy"]);
    const directMode = await run({ flow: library, status: "running", extra: { current_node_id: "direct_review", node_statuses: [{ node_id: "direct_check", status: "completed" }, { node_id: "direct_review", status: "running" }] } });
    const rows = await read(ids.ana);
    const trackOf = (id: any) => rows.find((r: any) => r._id === id).track;
    expect([trackOf(change), trackOf(atLand), trackOf(direct), trackOf(shipNow), trackOf(directMode)]).toEqual(["pr", "pr", "direct", "direct", "direct"]);
  });

  test("a nested pr station counts; a flow named like land does not", () => {
    expect(shipTrackOf({ nodes: [{ id: "land__pr" }] })).toBe("pr");
    expect(shipTrackOf({ source: 'digraph x { landing [flow="landing"] }' })).toBe("direct");
    expect(shipTrackOf({ source: "digraph x { prep [label=\"Prep\"] }" })).toBe("direct");
    expect(shipTrackOf(null)).toBe("direct");
  });
});

describe("workflow_runs.shippingRuns check_verdict", () => {
  // The personal flow's Check pins check.json ({outcome: pass|fail|skipped, note, results}, cli workflow/personalCheck.ts).
  const check = (preview: string | undefined, status = "completed") => ({ node_statuses: [{ node_id: "check", status, completed_at: 42, ...(preview ? { result_preview: preview } : {}) }] }) as any;

  test("pass and skipped are green, fail is not; nothing reported or no Check is null", () => {
    expect(checkVerdictOf(check('{"outcome":"pass","note":".codecast/check.sh passed (.codecast/line.toml:10)","results":[]}'))).toEqual({ green: true, at: 42 });
    expect(checkVerdictOf(check('{"outcome":"skipped","note":"no documented check","results":[]}'))).toEqual({ green: true, at: 42 });
    expect(checkVerdictOf(check('{"outcome":"fail","note":"pytest exited 1","results":[]}'))).toEqual({ green: false, at: 42 });
    // A long check.json is cut in the pinned result: its outcome still reads.
    expect(checkVerdictOf(check('{"outcome":"fail","note":"pytest exited 1","results":[{"run":"pytest","exit_code":1,"output":"… 3225 characters cut …'))).toEqual({ green: false, at: 42 });
    expect(checkVerdictOf(check(undefined))).toBeNull();
    expect(checkVerdictOf(check('{"outcome":"pass"}', "running"))).toBeNull();
    // A change flow's Check is a segment's empty parent.
    expect(checkVerdictOf({ node_statuses: [{ node_id: "check", status: "completed" }, { node_id: "check__verify", status: "completed", result_preview: "ok" }] } as any)).toBeNull();
    expect(checkVerdictOf({ node_statuses: [] } as any)).toBeNull();
  });

  test("each Shipping row carries it", async () => {
    const { ids, run, read } = await setup();
    const red = await run({ status: "running", extra: { node_statuses: [{ node_id: "check", status: "completed", completed_at: NOW - 10, result_preview: '{"outcome":"fail","note":"x","results":[]}' }] } });
    const none = await run({ status: "running" });
    const rows = await read(ids.ana);
    expect(rows.find((r: any) => r._id === red).check_verdict).toEqual({ green: false, at: NOW - 10 });
    expect(rows.find((r: any) => r._id === none).check_verdict).toBeNull();
  });
});

describe("workflow_runs.shippingRuns read caps", () => {
  test("a burst of other flows' failed runs, newer than a change run and past the per-status cap, never hides it", async () => {
    const { t, ids, run, read } = await setup();
    const change = await run({ status: "failed", at: NOW - 100_000 });
    await t.run(async (ctx) => {
      for (let i = 0; i < 200; i++) {
        await ctx.db.insert("workflow_runs", { user_id: ids.ana, workspace: ids.ws, team_id: ids.team, workflow_id: ids.build, status: "failed", node_statuses: [], created_at: NOW - 50_000 + i, updated_at: NOW - 50_000 + i } as any);
      }
    });
    expect((await read(ids.ana)).map((r: any) => r._id)).toEqual([change]);
  });

  test("a run merged within the window is a shipper however many runs were updated after it", async () => {
    const { t, ids, run, readAll } = await setup();
    const merged = await run({ status: "completed", spawner: ids.open, at: NOW - 200_000, extra: { merge: { sha: "e".repeat(40), branch: "x", into: "main", at: NOW - 200_000 } } });
    await t.run(async (ctx) => {
      for (let i = 0; i < 450; i++) {
        await ctx.db.insert("workflow_runs", { user_id: ids.ana, workspace: ids.ws, team_id: ids.team, workflow_id: ids.build, status: "completed", node_statuses: [], created_at: NOW - 100_000 + i, updated_at: NOW - 100_000 + i } as any);
      }
    });
    expect((await readAll(ids.ana)).shippers.map((s: any) => s.run_id)).toEqual([merged]);
  });
});

describe("workflow_runs.shippingRuns shippers", () => {
  test("the change runs of the window, unmerged and merged (completed included), with who pressed Ship", async () => {
    const { run, task, readAll, ids } = await setup();
    const a = await task(1);
    const merged = await run({ task: a, status: "completed", spawner: ids.open, extra: {
      merge: { sha: "e".repeat(40), branch: "x", into: "main", at: NOW },
      node_statuses: [{ node_id: "direct_review", status: "completed", started_at: NOW - 900 }, { node_id: "land__rebase", status: "completed", started_at: NOW - 500 }, { node_id: "land__ship", status: "completed", started_at: NOW - 300 }],
    } });
    const live = await run({ spawner: ids.secret, extra: { spawner_stand_in: true } });
    await run({ flow: ids.build, status: "completed" });
    await run({ status: "completed", updated: NOW - 31 * DAY });
    const { shippers } = await readAll(ids.ana);
    expect(shippers.map((s: any) => s.run_id).sort()).toEqual([merged, live].sort());
    expect(shippers.find((s: any) => s.run_id === merged)).toEqual({
      run_id: merged, task_short_id: "ct-1", merged_sha: "e".repeat(40), spawner_conversation_id: ids.open,
      user_id: ids.ben, stand_in: false, created_at: NOW - 1000, merged_at: NOW, landing_at: NOW - 500,
    });
    // The owner is the pressing session's, not the account the run ran as (Ana's machine ran Ben's Ship).
    // A stand-in is its runner's.
    expect(shippers.find((s: any) => s.run_id === live)).toMatchObject({ task_short_id: null, merged_sha: null, stand_in: true, spawner_conversation_id: ids.secret, user_id: ids.ana });
  });

  test("a private pressing session names its owner only to that owner", async () => {
    const { run, readAll, ids } = await setup();
    const id = await run({ spawner: ids.secret });
    expect((await readAll(ids.ana)).shippers.find((s: any) => s.run_id === id)!.user_id).toBeNull();
    expect((await readAll(ids.ben)).shippers.find((s: any) => s.run_id === id)!.user_id).toBe(ids.ben);
  });

  test("another team's runs never show, and a stranger gets none", async () => {
    const { run, readAll, ids } = await setup();
    await run({ status: "completed", extra: { merge: { sha: "a".repeat(40), branch: "x", into: "main", at: NOW } } });
    await run({ status: "running", workspace: `team:${ids.other}` });
    await run({ status: "completed", workspace: `team:${ids.other}`, extra: { merge: { sha: "b".repeat(40), branch: "y", into: "main", at: NOW } } });
    expect((await readAll(ids.ana)).shippers).toHaveLength(1);
    expect(await readAll(ids.eve)).toEqual({ runs: [], shippers: [] });
  });
});

// deploys.md DP21: why a run waits, and the signs of life it is judged by.
describe("why a run waits", () => {
  test("its row carries its place in line, its task's open blockers and who holds its decision", async () => {
    const { t, ids, run, task, read } = await setup();
    const held = await task(1);
    await t.run(async (ctx) => {
      const blocker = (n: number, workspace: string, status = "open") => ctx.db.insert("tasks", { short_id: `ct-${n}`, title: `Blocker ${n}`, status, workspace, user_id: ids.ana, created_at: NOW, updated_at: NOW } as any);
      await blocker(11, ids.ws); await blocker(12, `team:${ids.other}`); await blocker(13, ids.ws, "done");
      await ctx.db.patch(held, { blocked_by: ["ct-11", "ct-12", "ct-13"], waits: [{ kind: "time", at: NOW + DAY, created_at: NOW, note: "After the freeze" }] } as any);
    });
    const decision = await t.run((ctx) => ctx.db.insert("session_decisions", { conversation_id: ids.open, session_id: "s", user_id: ids.ben, short_id: "sd-1", question: "Ship?", options: [], status: "pending", created_at: NOW - 5000 } as any));
    const place = { holds: false, since: NOW - 9000, position: 2 };
    await run({ task: held, extra: { lease_place: place, gate_decision_id: decision } });
    const [row] = await read(ids.ana);
    expect(row.lease_place).toEqual(place);
    expect(row.ask).toEqual({ short_id: "sd-1", asked_at: NOW - 5000, people: ["Ben"] });
    // A blocker of another workspace is named by its id alone; a finished one holds nothing.
    expect(row.holds.filter((h: any) => h.kind === "task")).toEqual([{ kind: "task", ref: "ct-11", title: "Blocker 11" }, { kind: "task", ref: "ct-12", title: null }]);
    expect(row.holds.find((h: any) => h.kind === "time")).toMatchObject({ at: NOW + DAY, note: "After the freeze" });
    await t.run((ctx) => ctx.db.patch(decision, { status: "answered" } as any));
    expect((await read(ids.ana))[0].ask).toBeNull();
  });

  test("a task that went to its owner's own workspace tells the team's readers nothing, its blockers and its verdict included", async () => {
    const { t, ids, run, task, readAll } = await setup();
    const held = await task(1);
    await t.run(async (ctx) => {
      await ctx.db.insert("tasks", { short_id: "ct-11", title: "Fire Ben", status: "open", workspace: `user:${ids.ana}`, user_id: ids.ana, created_at: NOW, updated_at: NOW } as any);
      await ctx.db.patch(held, { workspace: `user:${ids.ana}`, team_id: undefined, blocked_by: ["ct-11"], waits: [{ kind: "time", at: NOW + DAY, created_at: NOW, note: "After Ben is told" }], review_verdict: { verdict: "approve", at: NOW } } as any);
    });
    await run({ task: held, spawner: ids.open });
    const all = await readAll(ids.ben);
    expect(all.runs[0]).toMatchObject({ task_short_id: null, task_title: null, holds: [], review: null });
    expect(all.shippers[0].task_short_id).toBeNull();
    for (const hidden of ["Fire Ben", "After Ben", "ct-11", "ct-1", "Task 1"]) expect(JSON.stringify(all)).not.toContain(hidden);
  });

  test("a decision its task is held for shows who can answer it, and only its id to a viewer who may not read it", async () => {
    const { t, ids, run, task, read } = await setup();
    const held = await task(1);
    await t.run(async (ctx) => {
      const card = (short_id: string, conversation_id: any) => ctx.db.insert("session_decisions", { conversation_id, session_id: "s", user_id: ids.ben, short_id, question: "Ship?", options: [], status: "pending", created_at: NOW - 5000 } as any);
      await card("sd-1", ids.open); await card("sd-2", ids.secret);
      await ctx.db.patch(held, { waits: ["sd-1", "sd-2"].map((decision) => ({ kind: "decision", decision, state: "waiting", created_at: NOW })) } as any);
    });
    await run({ task: held });
    const cards = async (who: any) => (await read(who))[0].holds.map((h: any) => [h.decision, h.card?.people ?? null]);
    expect(await cards(ids.ana)).toEqual([["sd-1", ["Ben"]], ["sd-2", null]]);
    expect(await cards(ids.ben)).toEqual([["sd-1", ["Ben"]], ["sd-2", ["Ben"]]]);
  });
  test("a viewer who may not read a run's decision is told nothing of it: not its id, not who was asked", async () => {
    const { t, ids, run, read } = await setup();
    const card = await t.run((ctx) => ctx.db.insert("session_decisions", { conversation_id: ids.secret, session_id: "s", user_id: ids.ben, short_id: "sd-9", question: "Ship?", options: [], status: "pending", created_at: NOW } as any));
    await run({ extra: { gate_decision_id: card } });
    expect((await read(ids.ana))[0].ask).toBeNull();
    expect((await read(ids.ben))[0].ask).toEqual({ short_id: "sd-9", asked_at: NOW, people: ["Ben"] });
  });
});

describe("shipStatus.shipPulse", () => {
  const ask = (t: any, who: any, team: any) => (who ? t.withIdentity({ subject: `${who}|session` }) : t).query(api.shipStatus.shipPulse, { team_id: team });
  test("a stranger and a signed-out reader get nothing; a private session gives its last activity, never its id", async () => {
    const { t, ids, run } = await setup();
    const at = (session: string) => ({ node_statuses: [{ node_id: "review", status: "running", session_id: session }] });
    const open = await run({ extra: at("s-Ben's open session") });
    const secret = await run({ extra: at("s-Ben's private session") });
    await run({ workspace: `team:${ids.other}` });
    expect(await ask(t, ids.eve, ids.team)).toBeNull();
    expect(await ask(t, null, ids.team)).toBeNull();
    const seen = async (who: any, id: any) => (await ask(t, who, ids.team)).runs.find((r: any) => r.run_id === id).session;
    expect((await ask(t, ids.ana, ids.team)).runs.map((r: any) => r.run_id).sort()).toEqual([open, secret].sort());
    expect(await seen(ids.ana, open)).toMatchObject({ conversation_id: ids.open, last_active_at: NOW, running: false });
    expect(await seen(ids.ana, secret)).toEqual({ conversation_id: null, last_active_at: NOW, running: false });
    expect((await seen(ids.ben, secret)).conversation_id).toBe(ids.secret);
  });
  test("the line counts everyone and names only this workspace's runs; a dropped place reads gone", async () => {
    const { t, ids, run } = await setup();
    const holder = await run(), waiter = await run(), lost = await run({ extra: { lease_place: { holds: false, since: NOW, position: 4 } } });
    const foreign = await run({ workspace: `team:${ids.other}` });
    await t.run(async (ctx) => {
      const base = { workspace: ids.ws, repository: "o/r", holder: "x", holder_user_id: ids.ana };
      await ctx.db.insert("repo_leases", { ...base, token: "k", acquired_at: NOW, expires_at: Date.now() + DAY, holder_run_id: holder, progress_at: NOW,
        waiters: [{ token: "f", holder: "other", since: NOW, seen_at: NOW, run_id: foreign }, { token: "w", holder: "x", since: NOW, seen_at: NOW - 7, run_id: waiter }] } as any);
    });
    const p = await ask(t, ids.ana, ids.team);
    const line = Object.fromEntries(p.runs.map((r: any) => [r.run_id, r.line]));
    expect(line).toEqual({ [holder]: { state: "holds", progress_at: NOW }, [waiter]: { state: "waits", of: 3, asked_at: NOW - 7, parked_until: null }, [lost]: { state: "gone" } });
    expect(JSON.stringify(p)).not.toContain(foreign);
  });
  test("a session at rest says what wakes it and what stopped it; a private one only that something will", async () => {
    const { t, ids, run, task, read } = await setup();
    const at = (session: string) => ({ node_statuses: [{ node_id: "review", status: "running", session_id: session }] });
    const open = await run({ extra: at("s-Ben's open session") });
    const secret = await run({ extra: at("s-Ben's private session") });
    await task(21);
    const waits = { thread_state: "Waiting on the builder\nDone: x", thread_state_at: NOW, waiting_on: { kind: "task", ref: "ct-21", at: NOW } };
    await t.run(async (ctx) => {
      await ctx.db.patch(ids.open, { ...waits, pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: NOW, limit_resets: [NOW - 5, NOW + DAY] } as any);
      await ctx.db.patch(ids.secret, waits as any);
      await ctx.db.insert("managed_sessions", { session_id: "m", conversation_id: ids.open, user_id: ids.ben, pid: 1, started_at: NOW, last_heartbeat: Date.now() } as any);
    });
    const runs = (await ask(t, ids.ana, ids.team)).runs;
    const session = (id: any) => runs.find((r: any) => r.run_id === id).session;
    expect(session(open)).toMatchObject({ running: true, stopped: { kind: "limit", since: NOW, resets_at: NOW + DAY }, wake: { kind: "task", ref: "ct-21" }, note: { text: "Waiting on the builder" } });
    expect(session(secret).wake).toEqual({ kind: "other", what: "event" });
    expect(session(secret).note).toBeUndefined();
  });
  test("a fix is judged by the session it was sent to; a review counts only when given since the run began", async () => {
    const { t, ids, run, task, read } = await setup();
    const fixed = await task(31), old = await task(32);
    await t.run(async (ctx) => {
      await ctx.db.patch(fixed, { review_verdict: { verdict: "approve", at: NOW } } as any);
      await ctx.db.patch(old, { review_verdict: { verdict: "approve", at: NOW - DAY } } as any);
    });
    const a = await run({ task: fixed, extra: { waiting_on_session: { node_id: "review", conversation_id: ids.open, since: NOW, note: "x" }, node_statuses: [{ node_id: "review", status: "running", session_id: "s-Ben's private session" }] } });
    const b = await run({ task: old });
    expect((await ask(t, ids.ana, ids.team)).runs.find((r: any) => r.run_id === a).session.conversation_id).toBe(ids.open);
    const rows = await read(ids.ana);
    expect(rows.find((r: any) => r._id === a)).toMatchObject({ review: { verdict: "approve", at: NOW } });
    expect(rows.find((r: any) => r._id === b).review).toBeNull();
  });
  test("a decision still with its readers names nobody", async () => {
    const { t, ids, run, read } = await setup();
    const card = await t.run((ctx) => ctx.db.insert("session_decisions", { conversation_id: ids.open, session_id: "s", user_id: ids.ben, short_id: "sd-2", question: "Ship?", options: [], status: "checking", created_at: NOW } as any));
    await run({ extra: { gate_decision_id: card } });
    expect((await read(ids.ana))[0].ask).toEqual({ short_id: "sd-2", asked_at: NOW, people: [], checking: true });
  });
  test("a session waiting on a person shows the decision only to a viewer who may read it", async () => {
    const { t, ids, run } = await setup();
    const id = await run({ extra: { node_statuses: [{ node_id: "review", status: "running", session_id: "s-Ben's open session" }] } });
    await t.run(async (ctx) => {
      const decision_id = await ctx.db.insert("session_decisions", { conversation_id: ids.secret, session_id: "s", user_id: ids.ben, short_id: "sd-9", question: "Ship?", options: [], status: "pending", created_at: NOW } as any);
      await ctx.db.patch(ids.open, { waiting_on: { kind: "person", ref: "Ben", at: NOW, decision_id } } as any);
    });
    const wake = async (who: any) => (await ask(t, who, ids.team)).runs.find((r: any) => r.run_id === id).session.wake;
    // The name is the session's own pin (waiting_on), which every reader of the session is sent; the decision is not.
    expect(await wake(ids.ana)).toEqual({ kind: "person", who: "Ben", since: NOW, card: null });
    expect(await wake(ids.ben)).toEqual({ kind: "person", who: "Ben", since: NOW, card: { short_id: "sd-9", asked_at: NOW, people: ["Ben"] } });
  });
});
