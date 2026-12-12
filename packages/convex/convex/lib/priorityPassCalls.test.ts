// The call action items a priority takes up (lib/priorityPass): the ids the prompt shows, and the plan's items from a reply's.
import { describe, expect, test } from "bun:test";
import type { PriorityPassOutput, PriorityProposal } from "@codecast/shared/contracts/priorities";
import { PRIORITY_PASS_CAPS, PRIORITY_PASS_SCHEMA, buildPriorityPassPrompt, mergePriorities, type PassPriority, type PriorityPassInput } from "./priorityPass";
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

  test("what the person said on a call shows as their longest turns within the cap, in order, with the tasks made from it for them, which a step may cite", () => {
    const c = PRIORITY_PASS_CAPS;
    const long = (tag: string) => `${tag} ${"x".repeat(c.call_said_turn_chars)}`;
    const said = [
      { at: NOW - 2 * H, text: "Deploys and change flows are blocking my other projects" },
      ...Array.from({ length: 20 }, (_, i) => ({ at: NOW - 2 * H + (i + 1) * 60_000, text: long(`turn${i}`) })),
      { at: NOW - H, text: "short but kept? no" },
    ];
    const tasks = [{ short_id: "ct-9", title: "Untangle deploys", status: "open" }];
    const inp = input({ calls: [{ ...call("cl-7", []), said, tasks }] });
    const { prompt } = buildPriorityPassPrompt(inp);
    expect(prompt).toContain("What they said on it:");
    expect(prompt).toContain('Tasks made from it for them: ct-9 "Untangle deploys" (open)');
    // The longest turns fill the cap; the short ones that no longer fit are left out.
    const kept = Math.floor(c.call_said_chars / c.call_said_turn_chars);
    expect(prompt).toContain("turn0 ");
    expect(prompt).toContain(`turn${kept - 1} `);
    expect(prompt).not.toContain(`turn${kept} `);
    expect(prompt).not.toContain("Deploys and change flows are blocking");
    expect(prompt.indexOf("turn0 ")).toBeLessThan(prompt.indexOf("turn1 "));
    const { output } = parsePriorityPassOutput({ priorities: [{ title: "One ship system", summary: "s", status: "active", serves: null, rank: 1, steps: [{ title: "Pair on it", tier: "critical", refs: [{ kind: "task", id: "ct-9" }] }], sessions: [] }], unassigned: [] }, inp);
    expect(output!.priorities[0].steps[0].refs).toEqual([{ kind: "task", id: "ct-9" }]);
    expect(buildPriorityPassPrompt(input({ calls: [call("cl-7", [])] })).prompt).not.toContain("What they said");
  });

  test("a short call's turns all show", () => {
    const said = [{ at: NOW - H, text: "This is blocking me, it's my top priority now" }];
    expect(buildPriorityPassPrompt(input({ calls: [{ ...call("cl-7", []), said }] })).prompt).toContain("This is blocking me, it's my top priority now");
  });

  test("a plan with no cited items carries none", () => {
    expect(mergePriorities(input({ calls }), out([proposal()])).call_items).toBeUndefined();
  });
});
