import { describe, expect, test } from "bun:test";
import { recordRunLandingCore } from "./orgLineMerge";
import { answerCore, askCore } from "./sessionDecisions";
import { HOST, NOW, TEAM, seed } from "./testDecisions";
import { answerGateCore } from "./workflow_runs";

// ct-116167: a landing that fast-forwards main counts only a Ship the person gave themself, so one a session relays
// (--for-human) is refused when it is given. sd-7495 took one, and the person was asked again as sd-7497.

const SHA = "a1".repeat(20);
const landOptions = [
  { label: "Ship", description: "lands now", route: "ship" },
  { label: "Revise", description: "your note goes to the builder", route: "revise" },
  { label: "No", description: "stays off main", route: "drop" },
];
// The shapes a landing has in production: script stations with a gate, whose push records the landing commit; one
// session that drives it all and records none (its only command node is the exit step generated for the segment); and
// script stations around a build session whose presenter posts the card before anything is pushed.
const FLOWS = {
  stations: {
    nodes: [{ id: "land__push", type: "command" }, { id: "land__card__present", type: "agent", backend: "session" }, { id: "land__card__decide", type: "human" }],
    at: { node_id: "land__push", status: "running" },
  },
  driver: {
    nodes: [{ id: "drive__drive", type: "agent", backend: "session" }, { id: "drive__presenter", type: "agent", subagent_of: "drive__drive" }, { id: "drive__merged", type: "command", segment_exit: "done" }],
    at: { node_id: "drive__drive", status: "running", session_id: "jx7driv" },
  },
  decideFirst: {
    nodes: [{ id: "claim", type: "command" }, { id: "build", type: "agent", backend: "session" }, { id: "presenter", type: "agent", subagent_of: "build" }, { id: "decide", type: "human" }, { id: "land__push", type: "command" }],
    at: { node_id: "decide", status: "running" },
  },
};

function world(flow: keyof typeof FLOWS) {
  const { nodes, at } = FLOWS[flow];
  const w = seed({
    workflows: [{ _id: "workflows_1", user_id: HOST, name: "change", nodes, edges: [] }],
    workflow_runs: [{ _id: "workflow_runs_1", user_id: HOST, team_id: TEAM, workflow_id: "workflows_1", task_id: "tasks_t1", status: "running", primary_conversation_id: "conversations_runlog", current_node_id: at.node_id, node_statuses: [at], created_at: NOW }],
  });
  w.tables.tasks[0].workflow_run_id = "workflow_runs_1";
  w.tables.conversations.push(
    { _id: "conversations_runlog", session_id: "sess-runlog", user_id: HOST, team_id: TEAM, message_count: 1, is_workflow_primary: true, workflow_run_id: "workflow_runs_1" },
    { _id: "conversations_station", session_id: "sess-station", user_id: HOST, team_id: TEAM, message_count: 1, parent_conversation_id: "conversations_runlog" },
  );
  const run = w.tables.workflow_runs[0];
  return {
    ...w, run,
    land: () => recordRunLandingCore(w.ctx, HOST, { run_id: "workflow_runs_1", repository: "acme/app", sha: SHA }, NOW),
    card: async (o: { session?: string; gate?: string; options?: typeof landOptions } = {}) => {
      const asked = await askCore(w.ctx, { userId: HOST }, { session_id: o.session ?? "sess-station", question: "Ship the rebuilt landing?", options: o.options ?? landOptions, context_md: "What changes.", category: "review", task: "ct-7" });
      expect(asked.error).toBeUndefined();
      const row = w.tables.session_decisions[0];
      row.status = "pending"; // its readers passed it
      if (o.gate) Object.assign(row, { workflow_run_id: "workflow_runs_1", gate_node_id: o.gate });
      return row;
    },
    relay: (answer_index: number) => answerCore(w.ctx, { userId: HOST }, { decision_id: "sd-1", session_id: "sess-plain", for_human: true, answer_index }),
  };
}
const relayed = (answer_index: number) => ({ status: "answered", answer_index, answered_by: { kind: "user", id: HOST, via: "conversations_plain" } });

describe("--for-human on a landing card", () => {
  const shapes = [
    ["at its gate", "stations", { gate: "land__card__decide" }],
    ["at a gate asked before anything is pushed", "decideFirst", { gate: "decide" }],
    ["a driver posted, which no gate takes up", "driver", {}],
    ["another session posted on the task a driver is landing", "driver", { session: "sess-ask" }],
  ] as const;
  for (const [name, flow, o] of shapes) {
    test(`a relayed Ship is refused and the card stays open for the person: a card ${name}`, async () => {
      const w = world(flow);
      if (flow === "stations") await w.land();
      expect(!!w.run.landing).toBe(flow === "stations");
      const row = await w.card(o);
      const r = await w.relay(0);
      expect(r.error).toContain("Your human answers this one on the card");
      expect(r.error).toContain("sd-1");
      expect(row.status).toBe("pending");
      expect(row.answered_by).toBeUndefined();
      // Nor does a token that names no session, by the option or by its key: every agent on the person's machine holds one.
      for (const answer of [{ answer_index: 0 }, { answer_text: "S" }]) {
        const token = await answerCore(w.ctx, { userId: HOST }, { decision_id: "sd-1", ...answer });
        expect(token.error).toContain("press it on the web or the phone");
      }
      expect(row.status).toBe("pending");
      // The person's own Ship then settles the same card.
      const own = await answerCore(w.ctx, { userId: HOST, signed_in: true }, { decision_id: "sd-1", answer_index: 0 });
      expect(own.answered_by).toEqual({ kind: "user", id: HOST });
      expect(w.tables.session_decisions).toHaveLength(1);
    });
  }

  test("a run's gate answered through its own route is held to the same rule", async () => {
    const w = world("stations");
    await w.land();
    const row = await w.card({ gate: "land__card__decide" });
    Object.assign(w.run, { status: "paused", gate_decision_id: row._id, gate_node_id: "land__card__decide", gate_choices: [{ key: "S", label: "Ship", target: "land" }, { key: "R", label: "Revise", target: "build" }] });
    const by = { kind: "user" as const, id: HOST, user_id: HOST as any };
    expect(await answerGateCore(w.ctx, w.run, "S", by)).toEqual({ error: expect.stringContaining("press it on the web or the phone") });
    expect(row.status).toBe("pending");
    expect(await answerGateCore(w.ctx, w.run, "S", { ...by, signed_in: true })).toEqual({ ok: true });
    expect(row).toMatchObject({ status: "answered", answered_by: { kind: "user", id: HOST } });
  });

  test("a text from the person's own number Ships; a token's Revise stands and says how it came", async () => {
    const texted = world("driver");
    const row = await texted.card();
    expect((await answerCore(texted.ctx, { userId: HOST, texted: true }, { decision_id: "sd-1", answer_index: 0 })).error).toBeUndefined();
    expect(row.answered_by).toEqual({ kind: "user", id: HOST });
    const w = world("driver");
    const revised = await w.card();
    expect((await answerCore(w.ctx, { userId: HOST }, { decision_id: "sd-1", answer_index: 1 })).error).toBeUndefined();
    expect(revised.answered_by).toEqual({ kind: "user", id: HOST, by_token: true });
  });

  test("a relayed Revise still stands: it lands nothing", async () => {
    const w = world("driver");
    const row = await w.card();
    expect((await w.relay(1)).error).toBeUndefined();
    expect(row).toMatchObject(relayed(1));
  });

  test("every other card takes a relayed answer: a run with no landing commit, a session flow that lands nothing, a session whose helper writes no card, a merged run's task, a card that offers no Ship", async () => {
    const direct = world("stations"); // codecast's own path to main records no landing commit
    const gated = await direct.card({ gate: "decide" });
    expect((await direct.relay(0)).error).toBeUndefined();
    expect(gated).toMatchObject(relayed(0));

    const review = world("driver"); // the library's review flow: one session, no script, nobody to post a card
    review.tables.workflows[0].nodes = [{ id: "review", type: "agent", backend: "session" }];
    const reviewed = await review.card();
    expect((await review.relay(0)).error).toBeUndefined();
    expect(reviewed).toMatchObject(relayed(0));

    const helped = world("decideFirst"); // a helper that reads logs says nothing about the landing
    helped.tables.workflows[0].nodes = [{ id: "build", type: "agent", backend: "session" }, { id: "log_reader", type: "agent", subagent_of: "build" }];
    const read = await helped.card();
    expect((await helped.relay(0)).error).toBeUndefined();
    expect(read).toMatchObject(relayed(0));

    const merged = world("driver");
    merged.run.status = "completed";
    const later = await merged.card({ session: "sess-ask" });
    expect((await merged.relay(0)).error).toBeUndefined();
    expect(later).toMatchObject(relayed(0));

    const plain = world("driver");
    const question = await plain.card({ options: [{ label: "Sonnet", description: "faster" }, { label: "Opus", description: "slower" }] as any });
    expect((await plain.relay(0)).error).toBeUndefined();
    expect(question).toMatchObject(relayed(0));
  });
});

test("an answered card that names only a task has it looked at again only when the task has a change", async () => {
  const looked = async (changes: any[]) => {
    const w = world("driver");
    w.tables.code_changes = changes;
    await w.card({ session: "sess-ask" });
    expect((await answerCore(w.ctx, { userId: HOST, signed_in: true }, { decision_id: "sd-1", answer_index: 0 })).error).toBeUndefined();
    // What codeChangesSweep.settle is scheduled with, and nothing else is.
    return w.scheduled.map((j) => j.args).filter((a) => !!a && Object.keys(a).join() === "task_id");
  };
  const change = { _id: "code_changes_1", short_id: "chg-1", task_id: "tasks_t1" };
  expect(await looked([])).toEqual([]);
  expect(await looked([{ ...change, task_id: "tasks_other" }])).toEqual([]);
  expect(await looked([change])).toEqual([{ task_id: "tasks_t1" }]);
});
