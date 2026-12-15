import { describe, expect, test } from "bun:test";
import { appPool } from "../flowPool";
import { CHANGE_FLOW_SLUG, defaultFlowOf, unretired } from "@codecast/shared/contracts/flowPool";
import quickRun from "./quickChangeRun.fixture.json";

const row = (over: Record<string, unknown>) => ({
  _id: String(over.slug), slug: "x", name: "x",
  nodes: [{ id: "start", label: "Start", type: "start", shape: "Mdiamond" }, { id: "review", label: "Review", type: "agent", shape: "box" }],
  edges: [{ from: "start", to: "review" }],
  ...over,
});

describe("appPool over pushed rows (flows.md FL2)", () => {
  test("a published flow joins, marked as the team's; a draft and a graph with no kind do not", () => {
    const pool = appPool([
      row({ slug: "review-pass", source: 'digraph a { graph [kind="segment", label="Review pass"] }', workspace: "team:t1" }),
      row({ slug: "mine", name: "mine", source: 'digraph b { graph [kind="line"] }', workspace: "user:u1" }),
      row({ slug: "half-done", source: 'digraph c { graph [kind="segment", draft="jx7abcd"] }', workspace: "user:u1" }),
      row({ slug: "probe", source: 'digraph d { graph [label="Probe"] }', workspace: "user:u1" }),
    ]).filter((f) => f.where !== "shipped");
    expect(pool.map((f) => [f.slug, f.where, f.label])).toEqual([["review-pass", "team", "Review pass"], ["mine", "pushed", "Mine"]]);
  });

  test("a slug listed twice keeps its first row, the viewer's own", () => {
    const pool = appPool([
      row({ _id: "own", slug: "review-pass", source: 'digraph a { graph [kind="segment"] }', workspace: "user:u1" }),
      row({ _id: "theirs", slug: "review-pass", source: 'digraph a { graph [kind="segment"] }', workspace: "team:t1" }),
    ]).filter((f) => f.where !== "shipped");
    expect(pool.map((f) => f.workflowId)).toEqual(["own"]);
  });
});

describe("defaultFlowOf (flows.md FL4)", () => {
  const pool = appPool([
    row({ slug: "fast-ship", source: 'digraph a { graph [kind="line", takes="branch"] }', workspace: "team:t1" }),
    row({ slug: "triage", source: 'digraph b { graph [kind="line", takes="task"] }', workspace: "team:t1" }),
  ]);
  test("the team's slug when it is in the pool and takes a session's change", () => {
    expect(defaultFlowOf(pool, "fast-ship")?.slug).toBe("fast-ship");
  });
  test("Change when the team set none, set one gone from the pool, or set one that cannot take a session's change", () => {
    expect(defaultFlowOf(pool, null)?.slug).toBe(CHANGE_FLOW_SLUG);
    expect(defaultFlowOf(pool, "deleted")?.slug).toBe(CHANGE_FLOW_SLUG);
    expect(defaultFlowOf(pool, "triage")?.slug).toBe(CHANGE_FLOW_SLUG);
  });
  test("Change for a team that set Quick, which the library retired", () => {
    expect(defaultFlowOf(pool, "quick-change")?.slug).toBe(CHANGE_FLOW_SLUG);
  });
  test("a stored Quick row, left by a run of it before it retired, never joins the pool or stands in as the default", () => {
    const stored = appPool([{ ...quickRun, workspace: "user:u1" }]);
    expect(stored.some((f) => f.slug === "quick-change")).toBe(false);
    expect(defaultFlowOf(stored, "quick-change")?.slug).toBe(CHANGE_FLOW_SLUG);
  });
});

test("the Flows page's pool leaves out what the team retired, a built-in and a team flow alike, but not a repository's own (ct-112198)", () => {
  const row = (slug: string) => ({ _id: `k57${slug}`, slug, name: slug, workspace: "team:t", source: `digraph ${slug} {\n  graph [kind="line", label="${slug}"]\n  start [shape=Mdiamond]\n  exit [shape=Msquare]\n  start -> exit\n}`, nodes: [{ id: "start", label: "start", type: "start" }, { id: "exit", label: "exit", type: "exit" }], edges: [{ from: "start", to: "exit" }] });
  const pool = appPool([row("agentwatch"), row("judge-fixes")]);
  expect(pool.map((f) => f.slug)).toEqual(expect.arrayContaining(["agentwatch", "judge-fixes", "prototype", "check"]));
  const left = unretired(pool, ["agentwatch", "prototype", "check"]).map((f) => f.slug);
  for (const gone of ["agentwatch", "prototype", "check"]) expect(left).not.toContain(gone);
  expect(left).toEqual(expect.arrayContaining(["judge-fixes", "change", "review"]));
  expect(unretired([{ slug: "check", where: "repo" }], ["check"])).toEqual([{ slug: "check", where: "repo" }]);
});
