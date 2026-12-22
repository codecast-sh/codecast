import { describe, expect, test } from "bun:test";
import { recordRunLandingCore } from "./orgLineMerge";
import { answerCore, askCore } from "./sessionDecisions";
import { HOST, NOW, TEAM, seed } from "./testDecisions";

// ct-116167: a landing that fast-forwards main counts only a Ship the person gave themself, so one a session relays
// (--for-human) is refused when it is given. sd-7495 took one, and the person was asked again as sd-7497.

const SHA = "a1".repeat(20);
const landOptions = [
  { label: "Ship", description: "lands now", route: "ship" },
  { label: "Revise", description: "your note goes to the builder", route: "revise" },
  { label: "No", description: "stays off main", route: "drop" },
];
// The two shapes a landing has in production: script stations with a gate, and one session that drives it all
// (its only command node is the exit step the parser generates for the segment).
const FLOWS = {
  stations: {
    nodes: [{ id: "land__push", type: "command" }, { id: "land__card__present", type: "agent", backend: "session" }, { id: "land__card__decide", type: "human" }],
    at: { node_id: "land__push", status: "running" },
  },
  driver: {
    nodes: [{ id: "drive__drive", type: "agent", backend: "session" }, { id: "drive__merged", type: "command", segment_exit: "done" }],
    at: { node_id: "drive__drive", status: "running", session_id: "jx7driv" },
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
    ["a driver posted, which no gate takes up", "driver", {}],
    ["another session posted on the task a driver is landing", "driver", { session: "sess-ask" }],
  ] as const;
  for (const [name, flow, o] of shapes) {
    test(`a relayed Ship is refused and the card stays open for the person: a card ${name}`, async () => {
      const w = world(flow);
      await w.land();
      const row = await w.card(o);
      const r = await w.relay(0);
      expect(r.error).toContain("Your human answers this one on the card");
      expect(r.error).toContain("sd-1");
      expect(row.status).toBe("pending");
      expect(row.answered_by).toBeUndefined();
      // The person's own Ship then settles the same card.
      const own = await answerCore(w.ctx, { userId: HOST }, { decision_id: "sd-1", answer_index: 0 });
      expect(own.answered_by).toEqual({ kind: "user", id: HOST });
      expect(w.tables.session_decisions).toHaveLength(1);
    });
  }

  test("a relayed Revise still stands: it lands nothing", async () => {
    const w = world("driver");
    await w.land();
    const row = await w.card();
    expect((await w.relay(1)).error).toBeUndefined();
    expect(row).toMatchObject(relayed(1));
  });

  test("every other card takes a relayed answer: a run with no landing commit, a merged run's task, a card that offers no Ship", async () => {
    const direct = world("stations"); // codecast's own path to main records no landing commit
    const gated = await direct.card({ gate: "decide" });
    expect((await direct.relay(0)).error).toBeUndefined();
    expect(gated).toMatchObject(relayed(0));

    const merged = world("driver");
    await merged.land();
    merged.run.status = "completed";
    const later = await merged.card({ session: "sess-ask" });
    expect((await merged.relay(0)).error).toBeUndefined();
    expect(later).toMatchObject(relayed(0));

    const plain = world("driver");
    await plain.land();
    const question = await plain.card({ options: [{ label: "Sonnet", description: "faster" }, { label: "Opus", description: "slower" }] as any });
    expect((await plain.relay(0)).error).toBeUndefined();
    expect(question).toMatchObject(relayed(0));
  });
});

describe("cast flow record-landing from a session", () => {
  test("a driver reports its push; a session beside script stations, a stranger and an idle run do not", async () => {
    const driver = world("driver");
    expect(await driver.land()).toEqual({ first_sha: SHA });
    expect(driver.run.landing).toMatchObject({ repository: "acme/app", sha: SHA });
    await expect(recordRunLandingCore(driver.ctx, "users_boss" as any, { run_id: "workflow_runs_1", repository: "acme/app", sha: SHA })).rejects.toThrow("Only the run's own runner");
    driver.run.status = "paused";
    await expect(driver.land()).rejects.toThrow("is not a running script station");

    const stations = world("stations");
    Object.assign(stations.run, { current_node_id: "land__card__present", node_statuses: [{ node_id: "land__card__present", status: "running", session_id: "jx7pres" }] });
    await expect(stations.land()).rejects.toThrow("is not a running script station");
  });
});
