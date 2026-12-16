import { describe, expect, test } from "bun:test";
import { runNodeCounts, runNodeGroups, runNodeRows } from "../workflowRun";
import { runPath } from "../line/runReport";

// Run: bun test lib/__tests__/workflowRun.test.ts

const workflow = {
  nodes: [
    { id: "start", label: "start", type: "start" },
    { id: "a", label: "A", type: "agent" },
    { id: "b", label: "B", type: "command" },
    { id: "c", label: "C", type: "agent" },
    { id: "exit", label: "exit", type: "exit" },
  ],
};

describe("runNodeRows", () => {
  test("graph order, start and exit hidden, the current node reads as running", () => {
    const run = { status: "running", current_node_id: "b", node_statuses: [{ node_id: "a", status: "completed" }] };
    const rows = runNodeRows(run, workflow);
    expect(rows.map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(rows[0].status).toBe("completed");
    expect(rows[1]).toMatchObject({ status: "running", current: true, type: "command" });
    expect(rows[2].status).toBe("pending");
  });

  // ct-111694: a station asked again in place (Merge in line for the lease) carries its ask count to the run view.
  test("a station asked again in place carries its asks to its row", () => {
    const run = { status: "running", current_node_id: "b", node_statuses: [{ node_id: "a", status: "completed" }, { node_id: "b", status: "running", started_at: 5, visits: 1, asks: 3 }] };
    expect(runNodeRows(run, workflow)[1]).toMatchObject({ started_at: 5, visits: 1, asks: 3 });
    expect(runNodeRows(run, workflow)[0].asks).toBeUndefined();
    // The run report the phone draws (app/run/[id].tsx) carries it too.
    const steps = runPath(run as any, workflow as any)[0].steps;
    expect(steps.find((s) => s.id === "b")).toMatchObject({ asks: 3 });
    expect(steps.find((s) => s.id === "a")?.asks).toBeUndefined();
  });

  // Patch 63: a Merge waiting in its repository's lease line shows its place, read from the run row (lease_place).
  test("the station running now carries the run's place in the lease line, and no other station or run does", () => {
    const place = { holds: false, position: 6, since: 1000 };
    const run = { status: "running", current_node_id: "b", lease_place: place, node_statuses: [{ node_id: "a", status: "completed" }, { node_id: "b", status: "running", started_at: 5 }] };
    expect(runNodeRows(run, workflow)[1].lease).toEqual(place);
    expect(runNodeRows(run, workflow)[0].lease).toBeUndefined();
    expect(runPath(run as any, workflow as any)[0].steps.find((s) => s.id === "b")?.lease).toEqual(place);
    // Paused or ended, the row's place is not shown, whatever it still holds.
    expect(runNodeRows({ ...run, status: "paused" }, workflow).some((r) => r.lease)).toBe(false);
    expect(runNodeRows({ ...run, status: "failed" }, workflow).some((r) => r.lease)).toBe(false);
  });

  test("a finished run has no current node, whatever current_node_id still says", () => {
    const run = { status: "completed", current_node_id: "c", node_statuses: [{ node_id: "a", status: "completed" }, { node_id: "c", status: "completed" }] };
    expect(runNodeRows(run, workflow).every((r) => !r.current)).toBe(true);
  });

  test("without a stored graph the statuses are the list, in write order, with their own labels", () => {
    const run = { status: "failed", node_statuses: [{ node_id: "x", status: "completed", label: "first" }, { node_id: "y", status: "failed" }] };
    const rows = runNodeRows(run, null);
    expect(rows.map((r) => [r.id, r.label])).toEqual([["x", "first"], ["y", "Y"]]);
  });

  // ct-102256 listed its end as "deploy__failed": the graph names it, and a status no graph names reads in words.
  test("the end a run reached reads by the graph's name, its start not at all, and no row by its id", () => {
    const g = { nodes: [{ id: "start", label: "start", type: "start" }, { id: "deploy", label: "Deploy", type: "conditional" }, { id: "deploy__failed", label: "Deploy failed", type: "exit" }, { id: "exit", label: "Live", type: "exit" }] };
    const run = { status: "failed", node_statuses: [{ node_id: "start", status: "completed" }, { node_id: "deploy", status: "completed" }, { node_id: "deploy__failed", status: "failed" }] };
    expect(runNodeRows(run, g).map((r) => [r.id, r.label, r.type])).toEqual([["deploy", "Deploy", "conditional"], ["deploy__failed", "Deploy failed", "exit"]]);
    expect(runNodeRows({ status: "failed", node_statuses: [{ node_id: "land__not_landed", status: "failed" }] }, null)[0].label).toBe("Land not landed");
    // The report (web RunPathView, the phone's run screen) keeps that end as a step too.
    expect(runPath(run as any, g)[0].steps.map((s) => s.label)).toContain("Deploy failed");
  });

  // ct-102366 listed Live twice: the change flow's deploy__live step and its plain exit, also named Live.
  test("the plain exit a finished run reaches is not a second step", () => {
    const g = { nodes: [{ id: "deploy__live", label: "Live", type: "command" }, { id: "exit", label: "Live", type: "exit" }] };
    const run = { status: "completed", node_statuses: [{ node_id: "deploy__live", status: "completed" }, { node_id: "exit", status: "completed" }] };
    expect(runNodeRows(run, g).map((r) => r.id)).toEqual(["deploy__live"]);
  });

  test("a status the graph does not know is kept, never dropped, in the order it ran", () => {
    const run = { status: "running", node_statuses: [{ node_id: "retry-2", status: "running", label: "A (retry)" }] };
    expect(runNodeRows(run, workflow).map((r) => r.id)).toEqual(["retry-2", "a", "b", "c"]);
  });

  test("the stations in the order they ran, then the ones never reached in graph order (a change run's side routes)", () => {
    // The change flow lists Merge's side routes (Branch moved, Retest) and Why a person after Merge; this run took the
    // card route before Merge and never moved its branch.
    const g = { nodes: ["pr", "verdicts", "merge", "moved", "retest", "why", "decide", "landed"].map((id) => ({ id, label: id, type: "command" })) };
    const at = (node_id: string, t: number) => ({ node_id, status: "completed", started_at: t });
    const run = { status: "completed", node_statuses: [at("pr", 1), at("verdicts", 2), at("why", 3), at("decide", 4), at("merge", 5), at("landed", 6)] };
    expect(runNodeRows(run, g).map((r) => r.id)).toEqual(["pr", "verdicts", "why", "decide", "merge", "landed", "moved", "retest"]);
  });

  // ct-102514: a pull-request run's Not run list held the straight-to-main track's stations and each fix three times.
  test("the stations not reached are the run's own track's, each name once", () => {
    const nodes: Array<[string, string]> = [["start", "Start"], ["local_ci", "Local CI"], ["pr", "PR"], ["verdicts", "Verdicts"], ["brief", "Fix findings"], ["ci_conflict", "Resolve conflict"], ["merge", "Merge"], ["fix_conflict", "Resolve conflict"], ["landed", "Merged"], ["deploy", "Deploy"], ["direct_check", "Check"], ["direct_check__verify", "Verify"], ["direct_fix", "Fix findings"], ["land", "Land"], ["land__rebase", "Rebase"], ["direct_deploy", "Deploy"]];
    const edges = [["start", "local_ci"], ["start", "direct_check"], ["local_ci", "pr"], ["pr", "verdicts"], ["verdicts", "brief"], ["verdicts", "ci_conflict"], ["verdicts", "merge"], ["brief", "local_ci"], ["ci_conflict", "local_ci"], ["merge", "landed"], ["merge", "fix_conflict"], ["fix_conflict", "local_ci"], ["landed", "deploy"], ["direct_check", "direct_check__verify"], ["direct_check__verify", "direct_fix"], ["direct_check__verify", "land"], ["direct_fix", "direct_check"], ["land", "land__rebase"], ["land__rebase", "direct_deploy"]].map(([from, to]) => ({ from, to }));
    const g = { nodes: nodes.map(([id, label]) => ({ id, label, type: id === "start" ? "start" : "command" })), edges };
    const at = (node_id: string, t: number, status = "completed") => ({ node_id, status, started_at: t });
    const run = { status: "running", current_node_id: "brief", node_statuses: [at("start", 0), at("local_ci", 1), at("pr", 2), at("verdicts", 3), at("ci_conflict", 4), at("brief", 5, "running")] };
    const ahead = runNodeRows(run, g).filter((r) => r.status === "pending" && !r.current).map((r) => r.label);
    expect(ahead).toEqual(["Merge", "Merged", "Deploy"]);
    // A run that has entered nothing yet has every track ahead of it.
    expect(runNodeRows({ status: "pending", node_statuses: [] }, g).map((r) => r.label)).toContain("Check");
  });
});

describe("a decision card's answer is the way the run went (pl-1077 polish 3)", () => {
  // ct-102479's run: answered Revise, the session fixed it, a second card answered Approve, and it went Live.
  const graph = {
    nodes: [
      { id: "start", label: "start", type: "start" },
      { id: "ci_card", label: "Why a person", type: "command" },
      { id: "decide", label: "Decide", type: "conditional", segment: "decide", segment_entry: true },
      { id: "decide__decide", label: "Decide", type: "human", segment: "decide" },
      { id: "decide__ship", label: "Approved", type: "command", segment: "decide", segment_exit: "done" },
      { id: "decide__revise", label: "Revise", type: "command", segment: "decide", segment_exit: "stop" },
      { id: "brief", label: "Fix findings", type: "agent" },
      { id: "merge", label: "Merge", type: "command" },
      { id: "exit", label: "Live", type: "exit" },
    ],
  };
  const statuses = [
    { node_id: "ci_card", status: "completed", started_at: 1, completed_at: 2 },
    { node_id: "decide", status: "completed", started_at: 20, completed_at: 20 },
    { node_id: "decide__decide", status: "completed", started_at: 21, completed_at: 25, outcome: "s" },
    { node_id: "decide__revise", status: "failed", started_at: 5, completed_at: 5, outcome: "failure", result_preview: '{"exit": "revise"}' },
    { node_id: "brief", status: "completed", started_at: 6, completed_at: 10 },
    { node_id: "decide__ship", status: "completed", started_at: 26, completed_at: 26, result_preview: '{"exit": "ship"}' },
    { node_id: "merge", status: "completed", started_at: 27, completed_at: 30 },
    { node_id: "exit", status: "completed", started_at: 31, completed_at: 31 },
  ];
  const run = { status: "completed", current_node_id: "exit", node_statuses: statuses };

  test("Revise reads as the route taken, never a failed step; the segment's own Decide is not listed twice", () => {
    const rows = runNodeRows(run, graph);
    const revise = rows.find((r) => r.id === "decide__revise")!;
    expect(revise).toMatchObject({ status: "completed", route: true });
    expect(rows.filter((r) => r.label === "Decide").map((r) => r.id)).toEqual(["decide__decide"]);
    expect(runNodeCounts(rows).failed).toBe(0);
    // Without a stored graph, its output naming the exit says the same.
    expect(runNodeRows(run).find((r) => r.id === "decide__revise")).toMatchObject({ status: "completed", route: true });
    // The phone's path reads it as noted, in words.
    const step = runPath(run as any, graph as any)[0].steps.find((x) => x.id === "decide__revise");
    expect(step).toMatchObject({ state: "noted", result: "Route taken" });
  });

  test("a stop the run ended on stays a failure", () => {
    const ended = { status: "failed", current_node_id: "decide__revise", node_statuses: statuses.filter((n) => ["ci_card", "decide", "decide__decide", "decide__revise"].includes(n.node_id)).map((n) => (n.node_id === "decide__revise" ? { ...n, started_at: 30, completed_at: 30 } : n)) };
    expect(runNodeRows(ended, graph).find((r) => r.id === "decide__revise")).toMatchObject({ status: "failed" });
    expect(runNodeRows(ended, graph).find((r) => r.id === "decide__revise")?.route).toBeUndefined();
  });

  test("a stop that routes straight to the run's end is where it stopped, still a failure (Union's Land rejected)", () => {
    // ct-102575: land__rejected leads to the `stopped` exit, whose status is written after it.
    const land = {
      nodes: [
        { id: "start", label: "start", type: "start" },
        { id: "land", label: "Land", type: "conditional", segment: "land", segment_entry: true },
        { id: "land__review", label: "Review", type: "agent", segment: "land" },
        { id: "land__rejected", label: "Rejected", type: "command", segment: "land", segment_exit: "stop" },
        { id: "stopped", label: "Not merged", type: "exit" },
      ],
    };
    const r = { status: "failed", current_node_id: "stopped", fail_reason: "Stopped: The reviewer rejected the change", node_statuses: [
      { node_id: "land", status: "completed", started_at: 1, completed_at: 1 },
      { node_id: "land__review", status: "completed", started_at: 2, completed_at: 5 },
      { node_id: "land__rejected", status: "failed", started_at: 6, completed_at: 6, result_preview: '{"exit": "rejected"}' },
      { node_id: "stopped", status: "failed", started_at: 7, completed_at: 7 },
    ] };
    expect(runNodeRows(r, land).find((x) => x.id === "land__rejected")).toMatchObject({ status: "failed" });
    expect(runNodeRows(r, land).find((x) => x.id === "land__rejected")?.route).toBeUndefined();
  });
});

describe("runNodeGroups", () => {
  test("declared phases group in declared order; agents outside them trail", () => {
    const run = {
      status: "running",
      phases: [{ title: "Review" }, { title: "Verify" }, { title: "Empty" }],
      node_statuses: [
        { node_id: "v1", status: "pending", phase: "Verify" },
        { node_id: "r1", status: "completed", phase: "Review" },
        { node_id: "loose", status: "completed" },
      ],
    };
    const groups = runNodeGroups(run);
    expect(groups.map((g) => [g.title, g.rows.map((r) => r.id)])).toEqual([
      ["Review", ["r1"]],
      ["Verify", ["v1"]],
      [undefined, ["loose"]],
    ]);
  });

  test("a routine run is one unnamed group", () => {
    const groups = runNodeGroups({ status: "running", node_statuses: [{ node_id: "a", status: "completed" }] }, workflow);
    expect(groups).toHaveLength(1);
    expect(groups[0].title).toBeUndefined();
  });
});

describe("runNodeCounts", () => {
  test("counts done, failed, running and rows that carry a session", () => {
    const run = {
      status: "running",
      current_node_id: "c",
      node_statuses: [
        { node_id: "a", status: "completed", session: { _id: "1" } },
        { node_id: "b", status: "failed", session_id: "sess-b" },
      ],
    };
    expect(runNodeCounts(runNodeRows(run, workflow))).toEqual({ total: 3, done: 1, failed: 1, running: 1, sessions: 2 });
  });
});
