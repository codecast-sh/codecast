// A shepherd row is deleted with its task, its team and its session, and with its person's account
// (accountDelete.test.ts); the plans that decide this are walked, not run, so a missing line fails here by name.
import { describe, expect, test } from "bun:test";
import { conversationRowPlan, teamDeletionSteps } from "./lib/deletionPlans";
import type { PurgeNode } from "./lib/deletionPlans";

const paths = (roots: ReadonlyArray<PurgeNode>, table: string): string[][] => {
  const found: string[][] = [];
  const walk = (n: PurgeNode, trail: string[]) => {
    if (n.table === table) found.push([...trail, n.index]);
    n.children?.forEach((c) => walk(c, [...trail, n.table]));
  };
  roots.forEach((r) => walk(r, []));
  return found;
};

describe("what deletes a shepherd row", () => {
  test("a session's plan reaches it by its session", () => {
    expect(paths(conversationRowPlan(), "task_shepherds")).toEqual([["by_conversation"]]);
  });

  test("a team's plan reaches it through the team's tasks, whichever way they are keyed", () => {
    const found = paths(teamDeletionSteps(), "task_shepherds");
    expect(found.filter((p) => p.join("/") === "tasks/by_task").length).toBe(2);
  });

  test("a shepherd row's deletion stands its session's trigger down, from a task's plan and a session's", async () => {
    const hook = (nodes: ReadonlyArray<PurgeNode>) => {
      const found: PurgeNode[] = [];
      const walk = (n: PurgeNode) => { if (n.table === "task_shepherds") found.push(n); n.children?.forEach(walk); };
      nodes.forEach(walk);
      return found;
    };
    for (const node of hook(teamDeletionSteps())) expect(node.before).toBeDefined();
    for (const node of hook(conversationRowPlan())) expect(node.before).toBeDefined();
  });
});
