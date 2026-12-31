import { describe, test, expect } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { parseWorkflowSource } from "./parser.js";
import { graphToPushPayload } from "./runner.js";

// ── Node fidelity (the-line.md L8) ───────────────────────────────────────────

describe("workflow/graphToPushPayload", () => {
  test("the push payload carries definition, reviewer, timeout, temperature, doc and category", () => {
    const g = parseWorkflowSource(`digraph g {
      start  [shape=Mdiamond]
      impl   [label="Implement", prompt="do it", definition="coder", timeout=30, temperature=0.2, max_visits=2]
      review [label="Review", prompt="check it", reviewer=true]
      second [label="Second review", prompt="check it", reviewer=true, one_brief=true]
      gate   [shape=hexagon, asker=review, prompt="Ship?", category="review"]
      exit   [shape=Msquare]
      start -> impl -> second -> review -> gate
      gate -> exit [label="[A] Approve :: ships"]
    }`);
    const { nodes, edges } = graphToPushPayload(g);
    const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));
    expect(byId.impl).toMatchObject({ definition: "coder", timeout: 30, temperature: 0.2, max_visits: 2, prompt: "do it" });
    expect(byId.review).toMatchObject({ reviewer: true });
    expect(byId.second).toMatchObject({ reviewer: true, one_brief: true });
    expect(byId.review.one_brief).toBeUndefined();
    expect(byId.gate).toMatchObject({ asker: "review", category: "review" });
    expect(byId.start.definition).toBeUndefined();
    expect(edges.find((e) => e.from === "gate")).toEqual({ from: "gate", to: "exit", label: "[A] Approve :: ships" });
  });

  test("a station that parks says so in the push payload, and no other station does", () => {
    const g = parseWorkflowSource(`digraph g {
      start  [shape=Mdiamond]
      wallet [label="Wallet", shape=parallelogram, script="true", parks=true]
      exit   [shape=Msquare]
      start -> wallet -> exit
    }`);
    const byId = Object.fromEntries(graphToPushPayload(g).nodes.map((n) => [n.id, n]));
    expect(byId.wallet).toMatchObject({ parks: true });
    expect("parks" in byId.start).toBe(false);
  });

  test("a parking station's room reaches the push payload, the graph convex stores and reads", () => {
    const g = parseWorkflowSource(`digraph g {
      start [shape=Mdiamond]
      queue [label="Queue", shape=parallelogram, script="true", parks=true, room=8]
      odd   [label="Odd", shape=parallelogram, script="true", parks=true, room=0]
      exit  [shape=Msquare]
      start -> queue -> odd -> exit
    }`);
    const byId = Object.fromEntries(graphToPushPayload(g).nodes.map((n) => [n.id, n]));
    expect(byId.queue).toMatchObject({ parks: true, room: 8 });
    expect("room" in byId.odd).toBe(false);
    expect("room" in byId.start).toBe(false);
  });

  test("the push payload carries the graph stack, and omits it when the graph has none", () => {
    const withStack = parseWorkflowSource(`digraph g {
      graph [stack="Release gates"]
      start [shape=Mdiamond]
      exit  [shape=Msquare]
      start -> exit
    }`);
    expect(graphToPushPayload(withStack).stack).toBe("Release gates");
    const without = parseWorkflowSource(`digraph g { start [shape=Mdiamond]; exit [shape=Msquare]; start -> exit }`);
    expect("stack" in graphToPushPayload(without)).toBe(false);
  });

  test("every workflow push in the CLI goes through graphToPushPayload", () => {
    // A push serializes its graph itself, or through filePushBody, which does.
    const count = (src: string, s: string) => src.split(s).length - 1;
    expect(count(fs.readFileSync(path.resolve(__dirname, "filePush.ts"), "utf-8"), "graphToPushPayload(graph)")).toBe(1);
    let total = 0;
    for (const file of ["../index.ts", "../flowVersionsCommand.ts"]) {
      const src = fs.readFileSync(path.resolve(__dirname, file), "utf-8");
      const pushes = count(src, "/cli/workflows/upsert");
      total += pushes;
      expect(count(src, "graphToPushPayload(graph)") + count(src, "filePushBody(")).toBe(pushes);
      expect(src).not.toContain("...(n.goal_gate !== undefined ? { goal_gate: n.goal_gate } : {})");
    }
    expect(total).toBeGreaterThanOrEqual(3);
  });
});
