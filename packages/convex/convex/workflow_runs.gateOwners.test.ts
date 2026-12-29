// A gate answered from outside its card's owner set: the run goes back to its presenter, and the answer records
// nothing a later run would read as a person's approval (sessionDecisions.ts settleGateRun, lib/decisionAccess.ts
// approvalOutsideOwners, lib/ciApproval.ts).
import { describe, expect, test } from "bun:test";
import { respondToGate, pollGateResponse } from "./workflow_runs";
import { answerCore, askCore, GATE_PRESENT_AGAIN } from "./sessionDecisions";
import { HOST, MATE, TEAM, TOKEN, RUN, seed, asUser, pause } from "./workflow_runs.gate.testkit";

describe("an answer from outside a gate card's owners", () => {
  test("a Ship from outside the card's owner set answers nothing: the run goes back to its presenter", async () => {
    const { ctx, tables } = await seed();
    await pause(ctx, { choices: [{ key: "S", label: "[S] Ship", target: "exit" }, { key: "R", label: "[R] Revise", target: "implement" }] });
    expect(tables.session_decisions[0].asked_user_ids ?? [tables.session_decisions[0].user_id]).not.toContain(MATE);
    await (respondToGate as any)._handler(asUser(ctx, MATE), { id: RUN, response: "S" });
    expect(tables.workflow_runs[0]).toMatchObject({ status: "failed", fail_reason: GATE_PRESENT_AGAIN });
    expect(tables.workflow_runs[0].gate_response).toBeUndefined();
    const polled = await (pollGateResponse as any)._handler(ctx, { api_token: TOKEN, run_id: RUN });
    expect(polled).toMatchObject({ gate_response: null, present_again: true });
  });

  test("an outside Ship on a CI-edit card records no CI approval; the owner's Ship does", async () => {
    const ciPaused = async () => {
      const seeded = await seed();
      const run = seeded.tables.workflow_runs[0];
      run.ci_verdict = { ci_changed: true, attempt: run.visits_reset_at ?? run.created_at, head_sha: "c".repeat(40), ci_files: [".github/workflows/ci.yml"] };
      await pause(seeded.ctx, { choices: [{ key: "S", label: "[S] Ship", target: "exit" }, { key: "R", label: "[R] Revise", target: "implement" }] });
      return seeded;
    };
    const outside = await ciPaused();
    await (respondToGate as any)._handler(asUser(outside.ctx, MATE), { id: RUN, response: "S" });
    expect(outside.tables.workflow_runs[0].fail_reason).toBe(GATE_PRESENT_AGAIN);
    expect(outside.tables.session_decisions[0].ci_edit).toBeUndefined();
    const owner = await ciPaused();
    await (respondToGate as any)._handler(asUser(owner.ctx, HOST), { id: RUN, response: "S" });
    expect(owner.tables.session_decisions[0].ci_edit).toMatchObject({ head_sha: "c".repeat(40), files: [".github/workflows/ci.yml"] });
  });
});

// The run goes by the edge an answer takes, so that edge says whether the answer ships: typed words may name it, and so
// may an option in words the merge checks do not read as Ship.
describe("a Ship by the edge the answer takes", () => {
  const EDGES = [{ key: "S", label: "[S] Ship", target: "exit" }, { key: "R", label: "[R] Revise", target: "implement" }];
  type Answer = { answer_text?: string; answer_index?: number };
  // The card its station posted, answered at the open gate or before the run reached it.
  async function answered(by: any, answer: Answer, options: Array<{ label: string }>, when: "at the gate" | "before it", graph = false) {
    const { ctx, tables } = await seed();
    const run = tables.workflow_runs[0];
    tables.conversations.push({ _id: "conversations_card", session_id: "sess-card", user_id: HOST, team_id: TEAM, message_count: 40, is_private: false, team_visibility: "full" });
    const card: any = await askCore(ctx, { userId: HOST }, { session_id: "sess-card", question: "Ship it?", options, context_md: "x", blocking: true });
    run.node_statuses = [{ node_id: "write", status: "completed", session_id: "sess-card", started_at: 1 }];
    if (graph) {
      run.graph_version_id = "workflow_versions_v1";
      tables.workflow_versions = [{ _id: "workflow_versions_v1", workflow_id: "workflows_line", graph: { nodes: [], edges: EDGES.map((e) => ({ from: "review", to: e.target, label: e.label })) } }];
    }
    const reach = () => pause(ctx, { choices: EDGES, asker: "write", asker_session_id: "sess-card" });
    const say = () => answerCore(ctx, { userId: by }, { decision_id: String(card.id), ...answer });
    if (when === "at the gate") await reach();
    expect((await say()).error).toBeUndefined();
    const paused: any = when === "before it" ? await reach() : null;
    const back = run.fail_reason === GATE_PRESENT_AGAIN || !!paused?.present_again;
    if (back) expect(run.gate_response).toBeUndefined();
    if (back) expect(tables.session_decisions[0].gate_routed_at).toBeGreaterThan(0);
    return back ? "asked again" : run.gate_response;
  }
  const PLAIN = [{ label: "Ship" }, { label: "Revise" }];
  const KEYED = [{ label: "[S] Ship" }, { label: "[R] Revise" }];
  const NO_EDGE = [{ label: "Land it" }, { label: "Revise" }]; // the first names no edge, so the run's mirror leaves S out
  const ships: Array<[Answer, Array<{ label: string }>, boolean?]> = [
    ...["S", "s", "S: fine", "[S] go"].map((answer_text): [Answer, typeof PLAIN] => [{ answer_text }, PLAIN]),
    [{ answer_index: 0 }, KEYED],
    [{ answer_index: 0 }, [{ label: "[S] go" }, { label: "Revise" }]],
    [{ answer_index: 0, answer_text: "S" }, NO_EDGE, true],
    [{ answer_text: "S: fine" }, NO_EDGE, true],
  ];

  for (const when of ["at the gate", "before it"] as const) {
    test(`given ${when}, it counts from a person the card asked and from nobody else`, async () => {
      for (const [answer, options, graph] of ships) {
        expect([answer, await answered(MATE, answer, options, when, graph)]).toEqual([answer, "asked again"]);
        expect([answer, String(await answered(HOST, answer, options, when, graph))[0].toUpperCase().replace("[", "S")]).toEqual([answer, "S"]);
      }
    });

    test(`given ${when}, anything else a reader says reaches the run as before`, async () => {
      expect(await answered(MATE, { answer_text: "R: too long" }, PLAIN, when)).toBe("R: too long");
      expect(await answered(MATE, { answer_index: 1, answer_text: "S: is wrong" }, PLAIN, when)).toBe("R: S: is wrong");
      expect(await answered(MATE, { answer_text: "Ship it when the tests pass" }, PLAIN, when)).toBe("(in their own words) Ship it when the tests pass");
    });
  }
});
