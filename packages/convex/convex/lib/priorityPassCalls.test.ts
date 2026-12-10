// The call action items a priority takes up (lib/priorityPass): the ids the prompt shows, and the plan's items from a reply's.
import { describe, expect, test } from "bun:test";
import type { PriorityPassOutput, PriorityProposal } from "@codecast/shared/contracts/priorities";
import { PRIORITY_PASS_SCHEMA, buildPriorityPassPrompt, mergePriorities, type PassPriority, type PriorityPassInput } from "./priorityPass";
import { parsePriorityPassOutput } from "./priorityPassParse";

const NOW = Date.UTC(2026, 10, 24, 15);
const H = 3_600_000;
const priority = (short_id: string): PassPriority => ({ short_id, title: `Priority ${short_id}`, summary: "moving", status: "active", person_pos: null, ai_rank: null, serves: null, steps: [], last_active_at: NOW - 48 * H, sessions: [] });
const input = (over: Partial<PriorityPassInput> = {}): PriorityPassInput => ({
  person: "Jason", workspace: "Union", now: NOW, window_start: NOW - 3 * H, priorities: [], initiatives: [], step_tasks: [], sessions: [], calls: [], ...over,
});
const proposal = (over: Partial<PriorityProposal> = {}): PriorityProposal => ({ title: "Trusted evals", summary: "grader at 14%", status: "active", serves: null, rank: 1, steps: [], sessions: [], ...over });
const out = (priorities: PriorityProposal[]): PriorityPassOutput => ({ priorities, unassigned: [] });

describe("call items a priority takes up", () => {
  const call = (id: string, items: string[]) => ({ id, title: id, at: NOW - H, summary: "talked", action_items: items });
  const calls = [call("cl-7", ["Jason: ship the calls board", "Cam: pass the exam"]), call("cl-8", ["Ashot: cut deploy time"])];

  test("each item carries an id the reply cites, and the system prompt asks for them", () => {
    const { system, prompt } = buildPriorityPassPrompt(input({ calls }));
    expect(prompt).toContain("- [cl-7.1] Jason: ship the calls board");
    expect(prompt).toContain("- [cl-8.1] Ashot: cut deploy time");
    expect(system).toContain("list in calls the ids of the action items");
    expect(PRIORITY_PASS_SCHEMA.properties.priorities.items.properties.calls).toEqual({ type: "array", items: { type: "string" } });
  });

  test("cited ids resolve to the call and the item's words, on a new priority and an existing one; an id the prompt never showed is left out", () => {
    const inp = input({ calls, priorities: [priority("pri-1")] });
    const { output } = parsePriorityPassOutput({
      priorities: [
        { ...proposal({ short_id: "pri-1", title: "Calls board" }), calls: ["cl-7.1", "cl-7.1", "cl-9.1"] },
        { ...proposal({ title: "Deploy time", rank: 2 }), calls: ["cl-8.1"] },
        proposal({ title: "Nothing from a call", rank: 3 }),
      ],
      unassigned: [],
    }, inp);
    const plan = mergePriorities(inp, output!);
    expect(plan.call_items).toEqual([
      { priority: "pri-1", items: [{ call: "cl-7", item: "Jason: ship the calls board" }] },
      { priority: "new-1", items: [{ call: "cl-8", item: "Ashot: cut deploy time" }] },
    ]);
    expect(plan.notes).toContain("pri-1: left out call item cl-9.1, which the input never showed");
  });

  test("a plan with no cited items carries none", () => {
    expect(mergePriorities(input({ calls }), out([proposal()])).call_items).toBeUndefined();
  });
});
