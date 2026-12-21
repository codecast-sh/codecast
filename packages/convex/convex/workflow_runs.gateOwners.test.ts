// A gate answered from outside its card's owner set: the run goes back to its presenter, and the answer records
// nothing a later run would read as a person's approval (sessionDecisions.ts settleGateRun, lib/decisionAccess.ts
// approvalOutsideOwners, lib/ciApproval.ts).
import { describe, expect, test } from "bun:test";
import { respondToGate, pollGateResponse } from "./workflow_runs";
import { GATE_PRESENT_AGAIN } from "./sessionDecisions";
import { HOST, MATE, TOKEN, RUN, seed, asUser, pause } from "./workflow_runs.gate.testkit";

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
