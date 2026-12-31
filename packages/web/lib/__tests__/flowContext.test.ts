import { describe, expect, test } from "bun:test";
import { flowContext, flowOrigin, flowPlace, nextStations, runStanding, sessionCarriesRun, stationItems, stationName, stepTarget } from "../flowContext";

const t = (s: number, e: number) => ({ started_at: s * 1000, completed_at: e * 1000 });
// The Change run behind sd-4198, as the server holds it: paused at decide__decide.
const run = {
  _id: "r1", status: "paused", current_node_id: "decide__decide", gate_node_id: "decide__decide",
  gate_decision_id: "k97", gate_decision_short_id: "sd-4198",
  node_statuses: [
    { node_id: "start", status: "completed", ...t(0, 0) },
    { node_id: "check", status: "completed", ...t(0, 0) },
    { node_id: "check__verify", status: "completed", visits: 2, ...t(0, 120) },
    { node_id: "check__passed", status: "completed", ...t(120, 120) },
    { node_id: "review", status: "completed", ...t(120, 120) },
    { node_id: "review__review", status: "completed", session_id: "jx7enwn", session: { _id: "convReview" }, ...t(120, 360) },
    { node_id: "review__approved", status: "completed", ...t(360, 360) },
    { node_id: "intent", status: "completed", session_id: "jx7b7zg", ...t(360, 420) },
    { node_id: "ship__rebase", status: "failed", ...t(420, 423) },
    { node_id: "fix_conflict", status: "completed", ...t(423, 423) },
    { node_id: "ask", status: "completed", ...t(423, 424) },
    { node_id: "decide", status: "completed", ...t(424, 424) },
    { node_id: "decide__decide", status: "running", started_at: 424000 },
  ],
};

describe("flowContext", () => {
  test("a run that answered its gate and moved on stands where it is now, not at the gate (sd-5094)", () => {
    const graph = { nodes: [
      { id: "ci", label: "CI", type: "command" }, { id: "ci_card", label: "Why a person", type: "agent" }, { id: "decide__decide", label: "Decide", type: "human" },
      { id: "merge", label: "Merge", type: "command" }, { id: "fix_conflict", label: "Resolve conflict", type: "agent" }, { id: "checks", label: "Checks", type: "command" },
    ] };
    const moved = {
      _id: "r9", status: "running", current_node_id: "checks", gate_node_id: "decide__decide", gate_decision_status: "answered", gate_decision_short_id: "sd-5094",
      node_statuses: [
        { node_id: "ci", status: "completed", ...t(0, 120) },
        { node_id: "ci_card", status: "completed", session_id: "s1", ...t(120, 200) },
        { node_id: "decide__decide", status: "completed", ...t(200, 300) },
        { node_id: "merge", status: "failed", ...t(300, 310) },
        { node_id: "fix_conflict", status: "completed", session_id: "s2", ...t(310, 400) },
        { node_id: "checks", status: "running", started_at: 400000 },
      ],
    };
    const ctx = flowContext(moved, graph, { decisionId: "sd-5094" });
    expect(ctx.lineChanged).toBe(false);
    expect(ctx.stations[ctx.at]).toMatchObject({ id: "checks", state: "live", current: true });
    expect(ctx.stations.find((s) => s.id === "decide__decide")).toMatchObject({ state: "done", current: false, href: "/decisions/sd-5094" });
    expect(ctx.stations.map((s) => s.label)).toEqual(["CI", "Why a person", "Decide", "Merge", "Resolve conflict", "Checks"]);
    // Paused on its open question, it stands at the gate.
    const asking = flowContext({ ...moved, status: "paused", current_node_id: "decide__decide", gate_decision_status: "pending" }, graph);
    expect(asking.stations[asking.at]).toMatchObject({ id: "decide__decide", state: "waiting" });
  });

  // ct-111694: Merge in line for the lease, asked again in place twice; the phone's station chip says so.
  test("a station asked again in place carries its asks", () => {
    const graph = { nodes: [{ id: "land__read", label: "Read", type: "command" }, { id: "land__merge", label: "Merge", type: "command" }] };
    const waiting = { _id: "r2", status: "running", current_node_id: "land__merge", node_statuses: [
      { node_id: "land__read", status: "completed", ...t(0, 1) },
      { node_id: "land__merge", status: "running", started_at: 2000, visits: 1, asks: 3 },
    ] };
    const ctx = flowContext(waiting, graph);
    expect(ctx.stations.find((s) => s.id === "land__merge")).toMatchObject({ state: "live", started_at: 2000, asks: 3 });
    expect(ctx.stations.find((s) => s.id === "land__merge")?.visits).toBeUndefined();
    expect(ctx.stations.find((s) => s.id === "land__read")?.asks).toBeUndefined();
  });

  test("the station a run waits at in the lease line carries the run's place", () => {
    const graph = { nodes: [{ id: "land__read", label: "Read", type: "command" }, { id: "land__merge", label: "Merge", type: "command" }] };
    const waiting = { _id: "r3", status: "running", current_node_id: "land__merge", lease_place: { holds: true, since: 3000 }, node_statuses: [
      { node_id: "land__read", status: "completed", ...t(0, 1) },
      { node_id: "land__merge", status: "running", started_at: 2000 },
    ] };
    const ctx = flowContext(waiting, graph);
    expect(ctx.stations.find((s) => s.id === "land__merge")?.lease).toEqual({ holds: true, since: 3000 });
    expect(ctx.stations.find((s) => s.id === "land__read")?.lease).toBeUndefined();
  });

  test("a run whose line dropped its station reads its own history, with the gate where it stands", () => {
    const newGraph = { nodes: [{ id: "land", label: "Land", type: "agent" }, { id: "deploy", label: "Deploy", type: "command" }] };
    const ctx = flowContext(run, newGraph, { decisionId: "sd-4198" });
    expect(ctx.lineChanged).toBe(true);
    expect(ctx.stations.map((s) => s.label)).toEqual(["Verify", "Review", "Intent", "Rebase", "Ask", "Decide"]);
    const decide = ctx.stations[ctx.focus];
    expect(decide).toMatchObject({ id: "decide__decide", state: "waiting", current: true, href: "/decisions/sd-4198", segment: "Decide" });
    expect(ctx.stations.find((s) => s.id === "review__review")?.href).toBe("/conversation/convReview");
    expect(ctx.stations.find((s) => s.id === "intent")?.href).toBe("/conversation/jx7b7zg");
    expect(ctx.stations.find((s) => s.id === "check__verify")?.visits).toBe(2);
  });

  test("an ended run of an older flow still reads its own history, not the new flow's stations", () => {
    const newGraph = { nodes: [{ id: "decide", label: "Decide", type: "human" }, { id: "ship", label: "Ship", type: "agent" }, { id: "dropped", type: "command" }] };
    const ended = { ...run, status: "failed", node_statuses: run.node_statuses.map((n) => n.node_id === "decide__decide" ? { ...n, status: "failed", completed_at: 500000 } : n) };
    const ctx = flowContext(ended, newGraph);
    expect(ctx.lineChanged).toBe(true);
    expect(ctx.stations.map((s) => s.label)).toEqual(["Verify", "Review", "Intent", "Rebase", "Ask", "Decide"]);
    expect(ctx.ahead).toEqual([]);
    expect(runStanding(ended, ctx).words).toBe("stopped after Decide");
  });

  test("focus follows the viewer's session, and the arrows reach every station back to the first", () => {
    const ctx = flowContext(run, null, { conversationId: "convReview" });
    expect(ctx.stations[ctx.focus].id).toBe("review__review");
    expect(ctx.stations[stepTarget(ctx, ctx.focus, 1)].id).toBe("intent");
    expect(ctx.stations[stepTarget(ctx, ctx.focus, -1)].id).toBe("check__verify");
    expect(stepTarget(ctx, 0, -1)).toBe(-1);
  });

  test("a station with no session carries what it printed, so it reads in place", () => {
    const failed = { ...run, node_statuses: run.node_statuses.map((n) => n.node_id === "ship__rebase" ? { ...n, result_preview: "CONFLICT (content): evalCatalog.json", outcome: "conflict" } : n) };
    const rebase = flowContext(failed, null).stations.find((s) => s.id === "ship__rebase")!;
    expect(rebase).toMatchObject({ state: "failed", output: "CONFLICT (content): evalCatalog.json", outcome: "conflict" });
    expect(rebase.href).toBeUndefined();
  });

  test("the origin leads: the session the task was filed from, then the task", () => {
    expect(flowOrigin({ task_short_id: "ct-98224", task_title: "Counterpart fee", task_origin_conversation_id: "c1" }, "Eval requests dashboard")).toEqual([
      { key: "session", label: "Eval requests dashboard", href: "/conversation/c1" },
      { key: "task", label: "Counterpart fee", ref: "ct-98224", href: "/tasks/ct-98224" },
    ]);
    expect(flowOrigin({})).toEqual([]);
  });

  test("with a current graph, stations not reached yet show in graph order", () => {
    const live = { _id: "r2", status: "running", current_node_id: "build", node_statuses: [{ node_id: "plan", status: "completed", session_id: "s1", ...t(0, 60) }, { node_id: "build", status: "running", session_id: "s2", started_at: 60000 }] };
    const graph = { nodes: [{ id: "start", type: "start" }, { id: "plan", label: "Plan", type: "agent" }, { id: "route", type: "conditional" }, { id: "skipped", label: "Skipped branch", type: "agent" }, { id: "build", label: "Build", type: "agent" }, { id: "review", label: "Review", type: "agent" }, { id: "exit", type: "exit" }] };
    const ctx = flowContext({ ...live, gate_node_id: "" }, graph);
    expect(ctx.lineChanged).toBe(false);
    expect(ctx.stations.map((s) => `${s.label}:${s.state}`)).toEqual(["Plan:done", "Build:live"]);
    expect(ctx.ahead.map((s) => s.label)).toEqual(["Review"]);
    expect(ctx.at).toBe(1);
    expect(ctx.focus).toBe(1);
  });

  test("a run standing at a fan-out says so", () => {
    const run3 = { _id: "r3", status: "running", gate_node_id: "", current_node_id: "land__checks", node_statuses: [{ node_id: "land__pr", status: "completed", session_id: "s1", ...t(0, 30) }, { node_id: "land__checks", status: "running", started_at: 30000 }] };
    const ctx = flowContext(run3, { nodes: [{ id: "land__pr", type: "agent" }, { id: "land__checks", label: "Checks", type: "parallel_fanout" }, { id: "land__merge", type: "command" }] });
    expect(ctx.stations[ctx.at]).toMatchObject({ id: "land__checks", label: "Checks", state: "live" });
  });

  test("names read from ids", () => {
    expect(stationName("ship__rebase")).toBe("Rebase");
    expect(stationName("fix_conflict")).toBe("Fix conflict");
    expect(stationName("x", "Resolve conflict")).toBe("Resolve conflict");
  });

  test("a fan-out folds into one chip, members named by their part, and a finished run says only that", () => {
    const fan = {
      _id: "r5", status: "completed", current_node_id: "synthesize",
      node_statuses: [
        ...[1, 2, 3].map((n) => ({ node_id: `extract:chunk-${n}`, status: "completed", session: { _id: `c${n}` }, ...t(0, 60) })),
        { node_id: "synthesize", status: "completed", session: { _id: "c9" }, ...t(60, 120) },
      ],
    };
    const graph = { nodes: [1, 2, 3].map((n) => ({ id: `extract:chunk-${n}`, label: `extract:chunk-${n}`, type: "agent" })).concat({ id: "synthesize", label: "synthesize", type: "agent" }) };
    const ctx = flowContext(fan, graph);
    expect(ctx.stations.map((s) => s.label)).toEqual(["Extract · Chunk 1", "Extract · Chunk 2", "Extract · Chunk 3", "Synthesize"]);
    expect(ctx.stations[0]).toMatchObject({ group: "Extract", member: "Chunk 1" });
    expect(stationItems(ctx.stations)).toEqual([
      { kind: "group", name: "Extract", from: 0, to: 2, state: "done", done: 3 },
      { kind: "one", index: 3 },
    ]);
    expect(runStanding(fan, ctx).words).toBe("finished");
  });
});

describe("sessionCarriesRun", () => {
  // A Workflow tool run a person's session started mid-conversation: its stations ran in their own sessions.
  const tool = (status: string) => ({ status, node_statuses: [{ node_id: "extract:new-1", status: "completed", session: { _id: "station-1" } }] });

  test("the session that started a run carries it while it runs and drops it once it ends", () => {
    expect(sessionCarriesRun(tool("running"), "host")).toBe(true);
    expect(sessionCarriesRun(tool("paused"), "host")).toBe(true);
    expect(sessionCarriesRun(tool("completed"), "host")).toBe(false);
    expect(sessionCarriesRun(tool("failed"), "host")).toBe(false);
  });

  test("a station's session and the run's own log keep an ended run", () => {
    expect(sessionCarriesRun(tool("completed"), "station-1")).toBe(true);
    expect(sessionCarriesRun(tool("completed"), "log", true)).toBe(true);
  });
});

describe("flowPlace", () => {
  // The Change flow's gate: Ship leads to Merge, Revise back to Build, Dropped ends it. `route` is structural.
  const graph = {
    nodes: [
      { id: "build", label: "Build", type: "agent" }, { id: "decide", label: "Decide", type: "human" }, { id: "route", label: "Route", type: "conditional" },
      { id: "merge", label: "Merge", type: "command" }, { id: "fix", label: "Fix", type: "agent" }, { id: "dropped", label: "Dropped", type: "exit" },
    ],
    edges: [
      { from: "build", to: "decide" }, { from: "decide", to: "route" }, { from: "route", to: "merge" }, { from: "decide", to: "build" },
      { from: "decide", to: "dropped" }, { from: "merge", to: "fix" }, { from: "fix", to: "merge" },
    ],
  };
  const built = { node_id: "build", status: "completed", ...t(0, 100) };
  const answered = { node_id: "decide", status: "completed", ...t(100, 200) };
  const gate = { _id: "r1", gate_node_id: "decide", gate_decision_id: "d1", gate_decision_status: "answered" };
  const place = (run: any, open: boolean) => flowPlace(flowContext({ ...gate, ...run }, graph, { decisionId: "d1", nodeId: "decide" }), graph, open);

  test("branches pass through structural nodes and an exit reads as an end", () => {
    expect(nextStations(graph, "decide").map((n) => n.name)).toEqual(["Merge", "Build", "ends: Dropped"]);
  });

  test("a waiting card offers every branch its answer can take", () => {
    const run = { status: "paused", current_node_id: "decide", gate_decision_status: "pending", node_statuses: [built, { node_id: "decide", status: "running", started_at: 100000 }] };
    expect(place(run, true)).toMatchObject({ step: 2, label: "Decide", state: "waiting", next: ["Merge", "Build", "ends: Dropped"] });
    // Answered here, before the run has moved: where it goes is not known yet.
    expect(place(run, false)?.next).toEqual([]);
  });

  // sd-7425: answered Ship with the run at Merge, the card still read "next: Ship, Revise or Dropped".
  test("an answered card names only the station the run went on to", () => {
    const shipped = { status: "running", current_node_id: "merge", node_statuses: [built, answered, { node_id: "merge", status: "running", started_at: 200000 }] };
    expect(place(shipped, false)).toMatchObject({ step: 2, reached: 3, state: "done", next: ["Merge"] });
    const revised = { status: "running", current_node_id: "build", node_statuses: [{ node_id: "build", status: "running", visits: 2, started_at: 201000 }, answered] };
    expect(place(revised, false)?.next).toEqual(["Build"]);
    // Merge ran again after a fix, so its latest start is the later one; it is still where the answer led.
    const looped = { status: "running", current_node_id: "merge", node_statuses: [built, answered, { node_id: "fix", status: "completed", ...t(210, 300) }, { node_id: "merge", status: "running", visits: 2, started_at: 300000 }] };
    expect(place(looped, false)?.next).toEqual(["Merge"]);
  });

  test("a finished run names where the card's answer went, and nothing when it ended there", () => {
    const merged = { status: "completed", node_statuses: [built, answered, { node_id: "merge", status: "completed", ...t(200, 260) }] };
    expect(place(merged, false)?.next).toEqual(["Merge"]);
    expect(place({ status: "completed", node_statuses: [built, answered] }, false)?.next).toEqual([]);
  });
});
