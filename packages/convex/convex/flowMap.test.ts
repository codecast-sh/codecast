import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import schema from "./schema";
import { makeFakeDb, schemaIndexes } from "./testDb";
import * as flowMap from "./flowMap";
import { foldRollup, recountFrom } from "./flowMap";
import { FUNNEL_DAYS } from "@codecast/shared/contracts/lineFunnel";
import { DAY_MS, STALLED_MS, flowMapCount, flowMapRuns, normalDay, problemOutcome, sourceState, utcDayKey, windowDays, type FlowMapRunFilter } from "@codecast/shared/contracts/flowMap";

// The flow map (flowMap.ts): the hourly rollup of a workspace's sources and
// problems, and the view the Flows page reads from it and from the live rows.

const h = (fn: any) => fn._handler;
const VIEWER = "users_viewer";
const MATE = "users_mate";
const TEAM = "teams_union";
const WS = `team:${TEAM}`;
// Mid-day UTC, so "today" and "yesterday" are both real days.
const NOW = Date.parse("2026-10-24T12:00:00Z");
const H = 3_600_000;

const node = (id: string, type = "agent") => ({ id, label: id[0].toUpperCase() + id.slice(1), shape: "box", type });
const spineNodes = [node("start", "start"), node("investigate"), node("rebase", "command"), node("build"), node("decide", "human"), node("exit", "exit")];

function fixtures(extra: Record<string, any[]> = {}) {
  const tables: Record<string, any[]> = {
    users: [{ _id: VIEWER, name: "Viewer" }, { _id: MATE, name: "Mate" }],
    teams: [{ _id: TEAM, name: "Union" }],
    team_memberships: [
      { _id: "team_memberships_1", user_id: VIEWER, team_id: TEAM, role: "admin", joined_at: 1 },
      { _id: "team_memberships_2", user_id: MATE, team_id: TEAM, role: "member", joined_at: 1 },
    ],
    live_flows: [{ _id: "live_flows_1", workspace: WS, team_id: TEAM, workflow_id: "workflows_spine", on: true, caps: { hands_per_day: 100 }, counters: { day: utcDayKey(NOW), hands: 7 }, changed_by: VIEWER, changed_at: 1, created_at: 1 }],
    workflows: [
      { _id: "workflows_spine", user_id: VIEWER, workspace: WS, slug: "agentwatch", name: "agentwatch", label: "Union fix flow", serves: ["judge:agent-review", "person"], nodes: spineNodes, edges: [], created_at: 1, updated_at: 1 },
      { _id: "workflows_system", user_id: VIEWER, workspace: WS, slug: "agentwatch-system", name: "agentwatch-system", label: "Union fix flow · system", source: 'digraph x { graph [extends="agentwatch"] }', serves: ["sdk:union-errors"], nodes: spineNodes, edges: [], created_at: 1, updated_at: 2 },
      { _id: "workflows_line", user_id: MATE, workspace: `user:${MATE}`, slug: "line", name: "line", nodes: [], edges: [], created_at: 1, updated_at: 1 },
    ],
    signals: [],
    tasks: [],
    workflow_runs: [],
    flow_map_rollups: [],
    event_sources: [
      { _id: "event_sources_errors", workspace: WS, team_id: TEAM, owner_user_id: VIEWER, short_id: "src-1", provider: "sdk", name: "union-errors", promote: ["new", "regressed"], status: "active", created_at: 1, updated_at: 1 },
      { _id: "event_sources_ci", workspace: WS, team_id: TEAM, owner_user_id: VIEWER, short_id: "src-2", provider: "github", name: "github-ci", promote: [], status: "active", created_at: 1, updated_at: 1 },
      { _id: "event_sources_posthog", workspace: WS, team_id: TEAM, owner_user_id: VIEWER, short_id: "src-3", provider: "posthog", name: "union-posthog", promote: ["new"], status: "error", created_at: 1, updated_at: 1 },
    ],
    external_events: [],
    event_groups: [],
    metric_watches: [
      { _id: "metric_watches_1", workspace: WS, source_id: "event_sources_posthog", short_id: "mw-1", name: "Exceptions (24h)", status: "active", state: "alert" },
      { _id: "metric_watches_2", workspace: WS, source_id: "event_sources_posthog", short_id: "mw-2", name: "Visitors (24h)", status: "active", state: "ok" },
    ],
    judges: [{ _id: "judges_ar", source_id: "event_sources_errors", name: "agent-review", workspace: WS }],
    projects: [{ _id: "projects_1", workspace: WS, team_id: TEAM, title: "Union", line_profile: { finders: [{ id: "union.desk", source: "union.desk", kind: "any", fingerprint: "f", label: "Desk corrections", what: "An expert edits an agent step", group: "people" }] } }],
    session_decisions: [],
    ...extra,
  };
  const db = makeFakeDb(tables, { indexes: schemaIndexes(schema as any) });
  return { db: db as any, tables };
}

/** An action ctx whose runQuery/runMutation call the module's own handlers on the fake db. */
function actionCtx(db: any) {
  const call = (ref: any, args: any) => {
    const name = getFunctionName(ref).split(":")[1];
    return h((flowMap as any)[name])({ db }, args);
  };
  return { runQuery: call, runMutation: call };
}

const signal = (id: string, source: string, at: number, over: Record<string, any> = {}) => ({
  _id: `signals_${id}`, user_id: VIEWER, workspace: WS, short_id: `sg-${id}`, source, kind: "bug", fingerprint: id, title: id, observed_at: at, created_at: at, attach: "new", ...over,
});
const problem = (id: string, over: Record<string, any> = {}) => ({
  _id: `tasks_${id}`, short_id: `ct-${id}`, title: id, status: "open", source: "signal", readiness: "ready", workspace: WS, team_id: TEAM, user_id: VIEWER, created_at: NOW - DAY_MS, updated_at: NOW - DAY_MS, cause: { signal_count: 1 }, ...over,
});

describe("a problem's outcome", () => {
  const run = (status: string, nodes: string[] = []) => ({ status, node_statuses: nodes.map((node_id) => ({ node_id, status: "completed" })) });
  test("reads the task and its newest run", () => {
    expect(problemOutcome(problem("a", { goal_ref: "in-1" }), null)).toBe("queued");
    expect(problemOutcome(problem("a", { readiness: "needs_context" }), null)).toBe("notReady");
    // Ready with no goal named, or one that serves none: the line never starts it, so it is not queued.
    expect(problemOutcome(problem("a"), null)).toBe("notReady");
    expect(problemOutcome(problem("a", { goal_ref: "none" }), null)).toBe("notReady");
    expect(problemOutcome(problem("a", { workflow_run_id: "r" }), run("running"))).toBe("running");
    expect(problemOutcome(problem("a", { status: "in_review", workflow_run_id: "r" }), run("paused"))).toBe("waiting");
    expect(problemOutcome(problem("a", { status: "in_review", workflow_run_id: "r" }), run("completed", ["build", "ship", "watch", "exit"]))).toBe("shipped");
    expect(problemOutcome(problem("a", { status: "done", workflow_run_id: "r" }), run("completed", ["dissolved_at_investigate", "exit"]))).toBe("closed");
    expect(problemOutcome(problem("a", { status: "in_review", workflow_run_id: "r" }), run("completed", ["failed_at_refine", "exit"]))).toBe("failed");
    expect(problemOutcome(problem("a", { workflow_run_id: "r" }), run("completed", ["park", "exit"]))).toBe("parked");
  });
  test("a merged problem counts on the one it merged into", () => {
    expect(problemOutcome(problem("a", { status: "dropped", cause: { merged_into: "tasks_b" } }), null)).toBeNull();
  });
});

describe("a source's normal day and state", () => {
  test("normal is the median of the days that had any", () => {
    expect(normalDay([0, 0, 4, 0, 10, 6])).toBe(6);
    expect(normalDay([0, 0])).toBe(0);
  });
  test("quiet when nothing came for twice its usual gap; stopped when nothing came in the window or the source is broken", () => {
    const daily = Array(14).fill(3);
    expect(sourceState({ lastAt: NOW - 3 * H, days: daily, now: NOW })).toBe("flowing");
    expect(sourceState({ lastAt: NOW - 3 * DAY_MS, days: daily, now: NOW })).toBe("quiet");
    // A batch every four days is not quiet two days after its last batch.
    const batches = [5, 0, 0, 0, 5, 0, 0, 0, 5, 0, 0, 0, 5, 0];
    expect(sourceState({ lastAt: NOW - 2 * DAY_MS, days: batches, now: NOW })).toBe("flowing");
    expect(sourceState({ lastAt: NOW - 9 * DAY_MS, days: batches, now: NOW })).toBe("quiet");
    expect(sourceState({ lastAt: NOW - 20 * DAY_MS, days: Array(14).fill(0), now: NOW })).toBe("stopped");
    expect(sourceState({ lastAt: NOW - H, days: daily, now: NOW, broken: true })).toBe("stopped");
  });
});

describe("the rollup's fold", () => {
  const days = windowDays(NOW);
  const kept = windowDays(NOW, FUNNEL_DAYS);
  test("a new row counts the whole window; a fresh one recounts yesterday and today; one from before the funnel recounts it all", () => {
    expect(utcDayKey(recountFrom(null, NOW))).toBe(kept[0]);
    expect(utcDayKey(recountFrom({ rolled_at: NOW - H, funnel: {} }, NOW))).toBe(days[12]);
    expect(utcDayKey(recountFrom({ rolled_at: NOW - 5 * DAY_MS, funnel: {} }, NOW))).toBe(kept[0]);
    expect(utcDayKey(recountFrom({ rolled_at: NOW - H }, NOW))).toBe(kept[0]);
  });
  test("keeps the last row's older days, replaces the recounted ones, drops days outside the window", () => {
    const prev = {
      sources: [{ key: "person", days: [{ day: "2026-09-01", n: 9 }, { day: days[5], n: 4 }, { day: days[12], n: 99 }], last_at: NOW - 2 * DAY_MS, outcomes: {} as any, escapes: 5 }],
      reopened: [{ task_id: "tasks_old", at: NOW - 30 * DAY_MS }, { task_id: "tasks_kept", at: NOW - 3 * DAY_MS }],
    };
    const out = foldRollup({
      workspace: WS, now: NOW, from: recountFrom({ rolled_at: NOW - H, funnel: {} }, NOW), prev,
      counts: [{ source: "person", day: days[12], n: 2, last_at: NOW - 20 * H }, { source: "person", day: days[13], n: 1, last_at: NOW - H }],
      reopened: [{ task_id: "tasks_new", at: NOW - H }],
      outcomes: [{ source: "person", outcome: "queued" }, { source: "person", outcome: "failed" }],
      escapes: {},
    });
    expect(out.sources).toEqual([{ key: "person", days: [{ day: days[5], n: 4 }, { day: days[12], n: 2 }, { day: days[13], n: 1 }], last_at: NOW - H, outcomes: { queued: 1, notReady: 0, running: 0, waiting: 0, shipped: 0, closed: 0, failed: 1, parked: 0, total: 2 }, escapes: 0 }]);
    expect(out.reopened.map((r) => r.task_id).sort()).toEqual(["tasks_kept", "tasks_new"]);
  });
});

describe("rollup then forTeam", () => {
  function union() {
    const runs = [
      // On the spine, at Build: one healthy, one unchanged past STALLED_MS; one paused at the card, never stalled.
      { _id: "workflow_runs_1", workspace: WS, user_id: VIEWER, workflow_id: "workflows_spine", task_id: "tasks_ar1", status: "running", current_node_id: "build", created_at: NOW - H, updated_at: NOW - H },
      { _id: "workflow_runs_2", workspace: WS, user_id: VIEWER, workflow_id: "workflows_spine", task_id: "tasks_ar2", status: "running", current_node_id: "build", created_at: NOW - DAY_MS, updated_at: NOW - STALLED_MS - H },
      { _id: "workflow_runs_3", workspace: WS, user_id: VIEWER, workflow_id: "workflows_spine", task_id: "tasks_p1", status: "paused", current_node_id: "decide", created_at: NOW - DAY_MS, updated_at: NOW - 2 * DAY_MS },
      // A person's plain line on a teammate report, stalled at Rebase: off the flow, and an escape.
      { _id: "workflow_runs_4", workspace: WS, user_id: MATE, workflow_id: "workflows_line", task_id: "tasks_p2", status: "running", current_node_id: "rebase", graph_nodes: [{ id: "rebase", label: "Rebase" }], created_at: NOW - DAY_MS, updated_at: NOW - 20 * H },
      // Sitting at Rebase for 20h, but its runner's blocking decision names it: waiting on a person, not stalled.
      { _id: "workflow_runs_7", workspace: WS, user_id: MATE, workflow_id: "workflows_line", task_id: "tasks_p3", status: "running", current_node_id: "rebase", graph_nodes: [{ id: "rebase", label: "Rebase" }], created_at: NOW - DAY_MS, updated_at: NOW - 20 * H },
      // On the spine at Build, unchanged a day, its task holding a wait: waiting too.
      { _id: "workflow_runs_8", workspace: WS, user_id: VIEWER, workflow_id: "workflows_spine", task_id: "tasks_ar5", status: "running", current_node_id: "build", created_at: NOW - DAY_MS, updated_at: NOW - DAY_MS },
      { _id: "workflow_runs_other", workspace: "team:other", user_id: MATE, status: "paused", current_node_id: "decide", created_at: NOW - H, updated_at: NOW - H },
      // Finished today on the system variant.
      { _id: "workflow_runs_5", workspace: WS, user_id: VIEWER, workflow_id: "workflows_system", task_id: "tasks_e1", status: "completed", current_node_id: "exit", node_statuses: [{ node_id: "watch", status: "completed" }], created_at: NOW - 5 * H, updated_at: NOW - 2 * H },
    ];
    const tasks = [
      problem("ar1", { status: "in_progress", workflow_run_id: "workflow_runs_1", cause: { signal_count: 3, scored: { score: 80 } } }),
      problem("ar2", { status: "in_progress", workflow_run_id: "workflow_runs_2" }),
      problem("ar3", { cause: { signal_count: 1, scored: { score: 40 } } }),
      problem("ar4", { status: "dropped", cause: { merged_into: "tasks_ar3" } }),
      problem("p1", { status: "in_review", workflow_run_id: "workflow_runs_3" }),
      problem("p2", { status: "in_progress", workflow_run_id: "workflow_runs_4" }),
      // Shipped, then a finding came back during its watch: the reopen cleared the watch (signals endWatch).
      problem("e1", { status: "in_review", workflow_run_id: "workflow_runs_5" }),
      // A fix under watch, quiet so far.
      problem("w1", { status: "done", closed_at: NOW - DAY_MS, watch_until: NOW + 6 * DAY_MS, cause: null }),
      problem("jr", {}),
      problem("p3", { status: "in_progress", workflow_run_id: "workflow_runs_7", created_at: NOW - 40 * DAY_MS }),
      problem("ar5", { status: "in_progress", workflow_run_id: "workflow_runs_8", waiting_since: NOW - DAY_MS, created_at: NOW - 40 * DAY_MS }),
      problem("old", { created_at: NOW - 40 * DAY_MS, goal_ref: "in-1" }),
    ];
    const signals = [
      signal("1", "judge:agent-review", NOW - 3 * DAY_MS, { task_id: "tasks_ar1" }),
      signal("2", "judge:agent-review", NOW - 2 * DAY_MS, { task_id: "tasks_ar2" }),
      signal("3", "judge:agent-review", NOW - 2 * H, { task_id: "tasks_ar3" }),
      signal("4", "judge:agent-review", NOW - 2 * H, { task_id: "tasks_ar4" }),
      signal("5", "person", NOW - 5 * DAY_MS, { task_id: "tasks_p1" }),
      signal("6", "person", NOW - 4 * DAY_MS, { task_id: "tasks_p2" }),
      signal("7", "sdk:union-errors", NOW - 6 * H, { task_id: "tasks_e1" }),
      signal("8", "sdk:union-errors", NOW - 3 * H, { task_id: "tasks_e1", reopened: true }),
      signal("9", "judge-review", NOW - 4 * H, { task_id: "tasks_jr" }),
      signal("10", "person", NOW - 40 * DAY_MS, { task_id: "tasks_old" }),
    ];
    const ev = (id: string, source_id: string, kind: string, at: number) => ({ _id: `external_events_${id}`, team_id: TEAM, source: "ingest", source_id, kind, title: id, created_at: at });
    const external_events = [
      ev("1", "event_sources_errors", "error_new", NOW - 6 * H),
      ev("2", "event_sources_errors", "job_failed", NOW - 5 * H),
      ev("3", "event_sources_errors", "job_failed", NOW - 2 * DAY_MS),
      ev("4", "event_sources_errors", "deploy", NOW - H),
      ev("5", "event_sources_ci", "check_failed", NOW - 4 * H),
    ];
    const group = (id: string, source_id: string, kind: string, over: Record<string, any> = {}) => ({ _id: `event_groups_${id}`, workspace: WS, source_id, short_id: `eg-${id}`, kind, fingerprint: id, title: id, status: "open", first_seen: 1, last_seen: NOW - H, count: 1, buckets: [], updated_at: 1, ...over });
    const event_groups = [
      group("1", "event_sources_errors", "error", { signal_task_id: "tasks_e1" }),
      group("2", "event_sources_errors", "error"),
      group("3", "event_sources_errors", "job"),
      group("4", "event_sources_errors", "job"),
      group("5", "event_sources_ci", "check"),
      group("6", "event_sources_ci", "check", { status: "resolved" }),
    ];
    const decision = (id: string, user_id: string, over: Record<string, any> = {}) => ({ _id: `session_decisions_${id}`, user_id, conversation_id: "c", session_id: "s", question: "q", options: [], blocking: true, status: "pending", workflow_run_id: "workflow_runs_3", created_at: 1, ...over });
    // A decision names no workspace: its run's decides.
    const session_decisions = [decision("1", VIEWER), decision("2", MATE), decision("3", MATE, { workflow_run_id: "workflow_runs_other" }), decision("4", VIEWER, { blocking: false }), decision("5", MATE, { workflow_run_id: "workflow_runs_7" })];
    return fixtures({ tasks, signals, workflow_runs: runs, external_events, event_groups, session_decisions });
  }

  async function rolledMap(viewer = VIEWER, prep?: (db: any) => Promise<void>) {
    const { db } = union();
    if (prep) await prep(db);
    const realNow = Date.now;
    Date.now = () => NOW;
    try {
      await h(flowMap.rollup)(actionCtx(db), { workspace: WS });
      return await h(flowMap.forTeam)({ db, auth: { getUserIdentity: async () => ({ subject: `${viewer}|sess` }) } }, { workspace: WS });
    } finally {
      Date.now = realNow;
    }
  }

  test("an outsider reads nothing", async () => {
    expect(await rolledMap("users_outsider")).toBeNull();
  });

  test("a run off the live flow counts when it carries a change and no task", async () => {
    const off = async (change_id?: string) => {
      const { db } = fixtures({ workflow_runs: [{ _id: "workflow_runs_c", workspace: WS, user_id: MATE, workflow_id: "workflows_line", change_id, status: "running", current_node_id: "rebase", created_at: NOW - H, updated_at: NOW - H }] });
      return (await flowMap.flowMapView({ db } as any, WS, MATE, NOW)).off.running;
    };
    expect([await off("code_changes_1"), await off()]).toEqual([1, 0]);
  });

  test("the live flow, its lanes, and runs at the step they stand at", async () => {
    const map = (await rolledMap())!;
    expect(map.rolledAt).toBe(NOW);
    expect(map.liveFlow).toMatchObject({ id: "live_flows_1", label: "Union fix flow", on: true, cap: 100, handsToday: 7, running: 2, stalled: 1, finishedToday: 1 });
    expect(map.lanes.map((l) => [l.key, l.kind, l.sources])).toEqual([["agentwatch", "spine", ["judge:agent-review", "person"]], ["agentwatch-system", "variant", ["sdk:union-errors"]]]);
    const spine = map.lanes[0];
    // The work stations, in graph order; a command station shows only while a run stands at it.
    expect(spine.steps).toEqual([
      { id: "investigate", label: "Investigate", running: 0, stalled: 0, waiting: 0, runs: [] },
      { id: "build", label: "Build", running: 2, stalled: 1, waiting: 1, runs: [{ id: "workflow_runs_8", stand: "waiting" }, { id: "workflow_runs_2", stand: "stalled" }, { id: "workflow_runs_1", stand: "moving" }] },
      { id: "decide", label: "Decide", running: 0, stalled: 0, waiting: 1, runs: [{ id: "workflow_runs_3", stand: "waiting" }] },
    ]);
    expect(map.off).toEqual({ running: 1, stalled: 1, steps: [{ id: "rebase", label: "Rebase", running: 1, stalled: 1, waiting: 1, runs: [{ id: "workflow_runs_4", stand: "stalled" }, { id: "workflow_runs_7", stand: "waiting" }] }] });
  });

  test("every count of runs names the runs its list opens", async () => {
    const map = (await rolledMap())!;
    const ids = (f: FlowMapRunFilter) => flowMapRuns(map, f)!.map((r) => r.id).sort();
    // The header's stalled: the family's and the runs outside it, the run list's Stalled.
    expect(ids({ stand: "stalled" })).toEqual(["workflow_runs_2", "workflow_runs_4"]);
    expect(ids({ stand: "stalled" }).length).toBe(map.liveFlow!.stalled + map.off.stalled);
    expect(ids({ stand: "running" }).length).toBe(map.liveFlow!.running + map.off.running);
    expect(ids({ lane: "off", stand: "waiting" })).toEqual(["workflow_runs_7"]);
    expect(ids({ lane: "agentwatch", at: "build" })).toEqual(["workflow_runs_1", "workflow_runs_2", "workflow_runs_8"]);
    for (const lane of [null, "live", "off", "agentwatch", "agentwatch-system"]) {
      for (const stand of [null, "running", "stalled", "waiting", "moving", "live"] as const) {
        for (const at of [null, "build", "decide", "rebase"]) expect(flowMapRuns(map, { lane, stand, at })!.length).toBe(flowMapCount(map, { lane, stand, at }));
      }
    }
  });

  test("a run of an older version of a live flow stands in that flow's lane", async () => {
    const map = (await rolledMap(VIEWER, async (db) => {
      // The spine's previous version: same slug, its own row. Its run waits at Decide: still the spine's work.
      const v1 = await db.insert("workflows", { user_id: VIEWER, workspace: WS, slug: "agentwatch", name: "agentwatch", label: "Union fix flow", nodes: spineNodes, edges: [], created_at: 0, updated_at: 0 });
      await db.insert("workflow_runs", { workspace: WS, user_id: VIEWER, workflow_id: v1, task_id: "tasks_p1", status: "paused", current_node_id: "decide", created_at: NOW - DAY_MS, updated_at: NOW - DAY_MS });
    }))!;
    expect(map.lanes[0].steps.find((s) => s.id === "decide")).toMatchObject({ waiting: 2 });
    expect(map.off.steps.find((s) => s.id === "decide")).toBeUndefined();
  });

  test("each source: its counts, its lane, its escapes and where its problems stand", async () => {
    const map = (await rolledMap())!;
    const by = Object.fromEntries(map.sources.map((s) => [s.key, s]));
    const ar = by["judge:agent-review"];
    expect(ar).toMatchObject({ label: "Agent-review judge", group: "conversations", route: "agentwatch", lastAt: NOW - 2 * H, opens: { judgeIds: ["judges_ar"] } });
    expect(ar.days.slice(-4)).toEqual([1, 1, 0, 2]);
    // ar4 merged into ar3: counted there, not here. ar3 names no goal yet, so it is not queued.
    expect(ar.outcomes).toMatchObject({ running: 2, notReady: 1, total: 3 });

    const person = by.person;
    expect(person).toMatchObject({ label: "Teammate reports", group: "people", route: "agentwatch", escapes: 1 });
    // p2's run is on a person's plain line: it still counts as running.
    expect(person.outcomes).toMatchObject({ waiting: 1, running: 1, total: 2 });

    // No family member serves judge-review: its problems wait outside the flow.
    expect(by["judge-review"]).toMatchObject({ label: "Judge mistakes", route: "off", outcomes: { notReady: 1, total: 1 } });

    const errors = by["sdk:union-errors"];
    expect(errors).toMatchObject({ route: "agentwatch-system", state: "flowing", today: 2, unfiled: 1, opens: { eventSourceId: "event_sources_errors" }, outcomes: { shipped: 1, total: 1 } });
    expect(by["sdk:union-errors:job_failed"]).toMatchObject({ label: "union-errors failed jobs", route: "unfiled", unfiled: 2, today: 1, lastAt: NOW - 5 * H });
    expect(by["github:github-ci:check_failed"]).toMatchObject({ route: "unfiled", unfiled: 1, today: 1 });
    // Metric watches on a source that files no metric alerts: a row of their own, the alerts counted as unfiled.
    expect(by["posthog:union-posthog:metric_alert"]).toMatchObject({ route: "unfiled", unfiled: 1, state: "stopped", opens: { eventSourceId: "event_sources_posthog", metricWatchIds: ["metric_watches_1", "metric_watches_2"] } });
    // An event source that promotes but has filed nothing yet still has its row; an erroring one is stopped.
    expect(by["posthog:union-posthog"]).toMatchObject({ state: "stopped", outcomes: { total: 0 } });
    // A deploy is not a problem kind.
    expect(by["sdk:union-errors:deploy"]).toBeUndefined();
  });

  test("header numbers", async () => {
    const map = (await rolledMap())!;
    // Open: ar1, ar2, ar3, ar5, p1, p2, p3, e1, jr, old (ar4 merged); scored: ar1, ar3.
    expect(map.header).toEqual({ problemsOpen: 10, problemsScored: 2, decisionsForYou: 1, decisionsForTeam: 2, watching: 1, regressed: 1 });
    // The header counts the shipped list: the one that came back, with the finding that reopened it, and the one under watch.
    expect(map.shipped.map((r) => [r.ref, r.state])).toEqual([["ct-e1", "regressed"], ["ct-w1", "watching"]]);
    expect(map.shipped[0].reopenedBy).toMatchObject({ source: "sdk:union-errors" });
    // Ready with no run: old names a goal, so it is queued; ar3 and jr name none yet, so the live queue skips them.
    expect(map.liveFlow!.queued).toBe(1);
  });

  test("the Volume chart: each problem opened in the window as far as its run got, and why it went no further", async () => {
    const map = (await rolledMap())!;
    const f = map.funnel!;
    expect(f.at).toBe(NOW);
    const [w7, w30] = f.windows;
    expect([w7.days, w30.days]).toEqual([7, 30]);
    // Findings in the last 7 UTC days; the one 40 days old falls outside both.
    expect(w7.signals).toBe(9);
    expect(w30.signals).toBe(9);
    expect(w7.steps.map((s) => s.label)).toEqual(["Problems opened", "Runs started", "Investigate", "Rebase", "Build", "Decide", "Merged", "Live in production", "Closed clean"]);
    // Opened in the window: ar1, ar2, ar3, p1, p2, e1, w1, jr (ar4 merged into ar3; p3, ar5, old are 40 days old).
    // ar3 and jr are ready with no goal named yet: the live queue skips them.
    expect(w7.steps[0]).toMatchObject({ n: 8, drops: { held: 2, closed: 1 } });
    // Runs: ar1, ar2 at Build; p1 waiting at Decide; p2 on a person's line at Rebase; e1 shipped and reopened.
    expect(w7.steps[1].n).toBe(5);
    const at = (key: string) => w7.steps.find((s) => s.key === key)!;
    // e1 shipped, so it counts at every station before; this graph has no deploy station, so shipped is live.
    expect(at("build")).toMatchObject({ n: 4, drops: { here: 2 } });
    expect(at("decide")).toMatchObject({ n: 2, drops: { waiting: 1 } });
    expect(at("merged")).toMatchObject({ n: 1, drops: {} });
    expect(at("live")).toMatchObject({ n: 1, drops: { regressed: 1 } });
    expect(at("clean").n).toBe(0);
    const e1 = f.items.find((x) => x.ref === "ct-e1")!;
    expect(e1).toMatchObject({ run: "workflow_runs_5", why: "regressed", node: "Watch", status: "completed" });
    expect(f.items.find((x) => x.ref === "ct-p1")).toMatchObject({ why: "waiting", node: "Decide", status: "paused" });
  });

  test("the Volume chart: a ready problem with no run, by what keeps it from the live queue", async () => {
    const map = (await rolledMap(VIEWER, async (db) => {
      const lead = await db.insert("org_roles", { team_id: TEAM, status: "active", title: "Lead", created_at: 1 });
      await db.patch("projects_1", { owner_role_id: lead });
      // Owned by the project's lead: eligible. No project: nobody owns it.
      await db.patch("tasks_ar3", { goal_ref: "in-1", project_id: "projects_1" });
      await db.patch("tasks_jr", { goal_ref: "in-1" });
    }))!;
    expect(map.funnel!.windows[0].steps[0].drops).toEqual({ closed: 1, unowned: 1, unstarted: 1 });
    expect(map.funnel!.items.find((x) => x.ref === "ct-jr")!.why).toBe("unowned");
  });

  test("the Volume page: every open problem whatever its age, by where it stands; the days; sources read against arrived", async () => {
    const map = (await rolledMap(VIEWER, async (db) => {
      const m = (id: string, status: string, over: Record<string, any> = {}) => db.insert("moments", { workspace: WS, source_id: "event_sources_errors", short_id: `mo-${id}`, kind: "conversation", subject: id, status, events: 1, first_event_at: NOW - H, event_at: NOW - H, due_at: NOW, attempts: 0, created_at: NOW - H, updated_at: NOW - H, ...over });
      const judged = await m("1", "ready", { judged_at: NOW - H });
      const failedJudge = await m("2", "ready", { judged_at: NOW - H });
      await m("3", "ready");
      await m("4", "failed");
      await db.insert("judge_runs", { workspace: WS, source_id: "event_sources_errors", judge_id: "judges_ar", judge: "agent-review", judge_version: "1", moment_id: judged, moment_short_id: "mo-1", mode: "live", status: "ok", expectations: [], findings: 0, model: "m", cost_usd: 0, at: NOW - H });
      await db.insert("judge_runs", { workspace: WS, source_id: "event_sources_errors", judge_id: "judges_ar", judge: "agent-review", judge_version: "1", moment_id: failedJudge, moment_short_id: "mo-2", mode: "live", status: "failed", expectations: [], findings: 0, model: "m", cost_usd: 0, at: NOW - H });
      const rp = (id: string, over: Record<string, any> = {}) => db.insert("replays", { workspace: WS, source_id: "event_sources_posthog", short_id: `rp-${id}`, provider: "posthog", external_id: id, started_at: NOW - 2 * H, counts: { clicks: 0, errors: 0, failed_requests: 0 }, group_ids: [], chunk_keys: [], created_at: NOW - H, updated_at: NOW - H, ...over });
      await rp("1", { imported_at: NOW - H });
      await rp("2");
      await rp("3");
    }))!;
    const b = map.backlog!;
    // Every open problem, the 40-day-old ones included: ar1 ar2 ar3 p1 p2 e1 jr p3 ar5 old (ar4 merged, w1 done).
    expect(b.total).toBe(10);
    expect(b.total).toBe(map.header.problemsOpen);
    const n = Object.fromEntries(b.stands.map((s) => [s.stand, s.n]));
    // ar1 runs at Build; ar2 stalled there; p1 paused at Decide, p3 named by a blocking decision and ar5 holding a wait:
    // on a person; p2 sat at Rebase 20h: stalled; ar3, jr and old are in no project, so nobody owns them; e1 shipped and came back.
    expect(n).toEqual({ running: 1, stalled: 2, waiting: 3, noproject: 3, other: 1 });
    expect(b.stations.filter((s) => s.node === "Build").map((s) => `${s.stand}:${s.n}`).sort()).toEqual(["running:1", "stalled:1", "waiting:1"]);
    expect(b.items.find((x) => x.ref === "ct-old")).toMatchObject({ stand: "noproject", run: null });
    // The days: today, the runs started 1h and 5h ago; problems opened a day ago land yesterday.
    expect(b.days).toHaveLength(30);
    expect(b.days.at(-1)!.ran).toBe(2);
    expect(b.days.at(-2)!.opened).toBeGreaterThan(0);
    const cov = Object.fromEntries(map.coverage!.map((c) => [`${c.label}:${c.kind}`, c.days.reduce((t, d) => ({ arrived: t.arrived + d.arrived, read: t.read + d.read, judged: t.judged + d.judged, failed: t.failed + d.failed, waiting: t.waiting + d.waiting }), { arrived: 0, read: 0, judged: 0, failed: 0, waiting: 0 })]));
    expect(cov["union-errors:conversation"]).toEqual({ arrived: 4, read: 3, judged: 1, failed: 2, waiting: 1 });
    expect(cov["union-posthog:recording"]).toEqual({ arrived: 3, read: 1, judged: 0, failed: 0, waiting: 0 });
  });

  test("a retired source is no source; a flow named under the spine's slug is the spine's own batch, never an escape", async () => {
    const map = (await rolledMap(VIEWER, async (db) => {
      // judge:comms, folded into agent-review: its judge removed, its last finding 20 days back. evals: nothing declares it, quiet 20 days.
      await db.insert("judges", { source_id: "event_sources_errors", name: "comms", workspace: WS, removed_at: NOW - 20 * DAY_MS });
      await db.insert("signals", signal("c1", "judge:comms", NOW - 20 * DAY_MS));
      await db.insert("signals", signal("ev1", "evals", NOW - 20 * DAY_MS));
      // An agentwatch-triage batch run on p1, a person's problem: inside the family, so the person source keeps its one escape (p2's own line).
      await db.insert("workflows", { user_id: VIEWER, workspace: WS, slug: "agentwatch-triage", name: "agentwatch-triage", nodes: [], edges: [], created_at: 1, updated_at: 1 });
      const triage = (await db.query("workflows").collect()).find((w: any) => w.slug === "agentwatch-triage")._id;
      await db.insert("workflow_runs", { workspace: WS, user_id: VIEWER, workflow_id: triage, task_id: "tasks_p1", status: "completed", current_node_id: "exit", created_at: NOW - H, updated_at: NOW - H });
    }))!;
    const keys = map.sources.map((s) => s.key);
    expect(keys).not.toContain("judge:comms");
    expect(keys).not.toContain("evals");
    expect(keys).toContain("judge:agent-review");
    expect(map.sources.find((s) => s.key === "person")!.escapes).toBe(1);
  });

  test("a finder's declaration names its row", async () => {
    const { db } = fixtures({ signals: [signal("d", "union.desk", NOW - H)] });
    const realNow = Date.now;
    Date.now = () => NOW;
    try {
      await h(flowMap.rollup)(actionCtx(db), {});
      const map = await h(flowMap.forTeam)({ db, auth: { getUserIdentity: async () => ({ subject: `${VIEWER}|sess` }) } }, { workspace: WS });
      expect(map.sources.find((s: any) => s.key === "union.desk")).toMatchObject({ label: "Desk corrections", what: "An expert edits an agent step", group: "people", opens: { finderId: "union.desk" }, route: "agentwatch" });
    } finally {
      Date.now = realNow;
    }
  });
});
