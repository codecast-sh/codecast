// The call action items a priority takes up (lib/priorityPass): the ids the prompt shows, and the plan's items from a reply's.
import { describe, expect, test } from "bun:test";
import type { PriorityPassOutput, PriorityProposal } from "@codecast/shared/contracts/priorities";
import { PRIORITY_PASS_CAPS, PRIORITY_PASS_SCHEMA, PRIORITY_PASS_SCHEMA_WHY, buildPriorityPassPrompt, mergePriorities, type PassPriority, type PriorityPassInput } from "./priorityPass";
import { fitLines } from "./priorityPassText";
import { parsePriorityPassOutput } from "./priorityPassParse";

const NOW = Date.UTC(2026, 10, 24, 15);
const H = 3_600_000;
const priority = (short_id: string): PassPriority => ({ short_id, title: `Priority ${short_id}`, summary: "moving", status: "active", person_pos: null, ai_rank: null, serves: null, tasks: [], plans: [], last_active_at: NOW - 48 * H, sessions: [] });
const input = (over: Partial<PriorityPassInput> = {}): PriorityPassInput => ({
  person: "Jason", workspace: "Union", now: NOW, window_start: NOW - 3 * H, priorities: [], initiatives: [], sessions: [], calls: [], ...over,
});
const proposal = (over: Partial<PriorityProposal> = {}): PriorityProposal => ({ title: "Trusted evals", summary: "grader at 14%", status: "active", serves: null, rank: 1, sessions: [], tasks: [], plans: [], new_tasks: [], ...over });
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

  test("what the person said on a call shows every turn in order, each sentence whole until the call is over its cap, with the tasks made from it for them, which a priority may link", () => {
    const said = [
      { at: NOW - 2 * H, lines: ["We talked about it. Deploys and change flows are blocking my other projects."] },
      { at: NOW - 2 * H + 60_000, lines: ["Next thing.", "I'll pair with Ashot after."] },
    ];
    const tasks = [{ short_id: "ct-9", title: "Untangle deploys", status: "open" }];
    const inp = input({ calls: [{ ...call("cl-7", []), said, tasks }] });
    const { prompt } = buildPriorityPassPrompt(inp);
    expect(prompt).toContain("What they said on it:\n- ");
    expect(prompt).toContain("· We talked about it. Deploys and change flows are blocking my other projects.\n- ");
    expect(prompt).toContain("· Next thing. I'll pair with Ashot after.");
    expect(prompt).toContain('Tasks made from it for them: ct-9 "Untangle deploys" (open)');
    const { output } = parsePriorityPassOutput({ priorities: [{ title: "One ship system", summary: "s", status: "active", serves: null, rank: 1, sessions: [], tasks: [{ id: "ct-9", critical: true }], plans: [], new_tasks: [] }], unassigned: [] }, inp);
    expect(output!.priorities[0].tasks).toEqual([{ id: "ct-9", critical: true }]);
    expect(buildPriorityPassPrompt(input({ calls: [call("cl-7", [])] })).prompt).not.toContain("What they said");
  });

  test("over the cap, only the longest sentences are clipped: a short one between long ones, said late in a long call, still shows whole", () => {
    const c = PRIORITY_PASS_CAPS;
    const ramble = (i: number) => `ramble${i} ${"x".repeat(2_000)}.`;
    const said = Array.from({ length: 20 }, (_, i) => ({ at: NOW - 2 * H + i * 60_000, lines: [ramble(i)] }));
    said.splice(15, 0, { at: NOW - H, lines: ["Main and maybe only focus this week is the change request desk."] });
    const { prompt } = buildPriorityPassPrompt(input({ calls: [{ ...call("cl-7", []), said }] }));
    expect(prompt).toContain("Main and maybe only focus this week is the change request desk.");
    for (let i = 0; i < 20; i++) expect(prompt).toContain(`ramble${i} `);
    const shown = prompt.slice(prompt.indexOf("What they said on it:"));
    expect(shown.length).toBeLessThan(c.call_said_chars + 21 * 40);
    expect(prompt).not.toContain("x".repeat(1_500));
    expect(fitLines(["a".repeat(10), "b".repeat(100)], 60)).toEqual(["a".repeat(10), `${"b".repeat(49)}…`]);
  });

  test("a plan with no cited items carries none", () => {
    expect(mergePriorities(input({ calls }), out([proposal()])).call_items).toBeUndefined();
  });
});

describe("a call the listener has already read", () => {
  const heard = { id: "cl-7", title: "cl-7", at: NOW - H, summary: "talked", action_items: ["Jason: relaunch pricing", "Jason: fix the grader"], tasks: [{ short_id: "ct-9", title: "Pricing copy", status: "open" }], heard: true as const };
  const session = { id: "s1", kind: "session" as const, title: "pricing", first_prompt: "", pin: null, idle_summary: null, last_active: NOW - H, tasks: [], prs: [], pin_events: [], typed: [] };
  const made = (inp: PriorityPassInput, p: Partial<PriorityProposal>) => mergePriorities(inp, out([proposal({ title: "Pricing relaunch", ...p })])).creates.length;

  test("the prompt says so, and a priority the reply starts from its items is not made, a session on it or not", () => {
    const inp = input({ calls: [heard] });
    expect(buildPriorityPassPrompt(inp).prompt).toContain("already read for new priorities");
    expect(made(inp, { calls: ["cl-7.1"] })).toBe(0);
    expect(made(inp, { calls: ["cl-7.1"], tasks: [{ id: "ct-9", critical: true }] })).toBe(0);
    const plan = mergePriorities(input({ calls: [heard], sessions: [session] }), out([proposal({ calls: ["cl-7.1"], sessions: ["s1"] })]));
    expect([plan.creates, plan.sessions]).toEqual([[], []]);
  });

  test("one that cites no item of it, or an item of a call the listener lacks too, still starts; its items still go to an existing priority", () => {
    expect(made(input({ calls: [heard] }), {})).toBe(1);
    expect(made(input({ calls: [heard], sessions: [session] }), { sessions: ["s1"] })).toBe(1);
    expect(made(input({ calls: [heard, { ...heard, id: "cl-8", heard: undefined }] }), { calls: ["cl-7.1", "cl-8.1"] })).toBe(1);
    expect(made(input({ calls: [{ ...heard, heard: undefined }] }), { calls: ["cl-7.1"] })).toBe(1);
    const plan = mergePriorities(input({ calls: [heard], priorities: [priority("pri-1")] }), out([proposal({ short_id: "pri-1", calls: ["cl-7.2"] })]));
    expect(plan.call_items).toEqual([{ priority: "pri-1", items: [{ call: "cl-7", item: "Jason: fix the grader" }] }]);
  });
});

test("the reply must give every priority's short_id, null on a new one: left out, an existing one came back as a second copy", () => {
  expect(PRIORITY_PASS_SCHEMA.properties.priorities.items.required).toContain("short_id");
  expect(PRIORITY_PASS_SCHEMA_WHY.properties.priorities.items.required).toContain("short_id");
  const inp = input({ priorities: [priority("pri-1")] });
  const { output } = parsePriorityPassOutput({ priorities: [proposal({ short_id: "pri-1" }), { ...proposal({ title: "New" }), short_id: null }], unassigned: [] }, inp);
  expect(output!.priorities.map((p) => p.short_id)).toEqual(["pri-1", undefined]);
});

describe("a priority its orchestrator runs", () => {
  const run = (over: Partial<PassPriority> = {}): PassPriority => ({ ...priority("pri-1"), session_run: true, serves: "in-1", last_active_at: NOW - 30 * 24 * H, tasks: [{ short_id: "ct-1", title: "T", status: "open", by: "pass" }], sessions: [{ id: "s1", title: "s1", last_active: NOW - 30 * 24 * H }], ...over });

  test("keeps its words, status, goal, links and sessions, never goes quiet, and merges with nothing; its rank still moves", () => {
    const inp = input({ priorities: [run(), priority("pri-2"), priority("pri-3")] });
    const plan = mergePriorities(inp, out([
      proposal({ short_id: "pri-1", title: "Renamed", summary: "new words", status: "quiet", serves: null, merges: ["pri-3"], new_tasks: [{ title: "More", critical: true }] }),
      proposal({ short_id: "pri-2", rank: 2, merges: ["pri-1"], sessions: ["s1"], tasks: [{ id: "ct-1", critical: true }] }),
    ]));
    expect(plan.merges).toEqual([]);
    expect(plan.sessions).toEqual([]);
    expect(plan.links ?? []).toEqual([]);
    expect(plan.unlinks).toBeUndefined();
    const patch = plan.updates.find((u) => u.short_id === "pri-1")?.patch ?? {};
    for (const k of ["title", "summary", "status", "serves"]) expect(patch).not.toHaveProperty(k);
    expect(buildPriorityPassPrompt(inp).prompt).toContain("run by its own session");
  });

  test("one that must be rewritten is, and one with no orchestrator still goes quiet by the clock", () => {
    const rewritten = mergePriorities(input({ priorities: [run({ needs_rewrite: true })] }), out([proposal({ short_id: "pri-1", title: "Said again" })]));
    expect(rewritten.updates[0].patch).toMatchObject({ title: "Said again" });
    expect(rewritten.rewritten).toEqual(["pri-1"]);
    expect(mergePriorities(input({ priorities: [run({ session_run: undefined })] }), out([])).updates[0].patch.status).toBe("quiet");
  });
});
