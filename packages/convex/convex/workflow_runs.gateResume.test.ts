// A run resumed at its decision gate (cast workflow resume --at <gate>): which answered card still stands, and how a
// presenter's own options route to the gate's edges by answer index.
import { describe, expect, test } from "bun:test";
import { pauseAtGateCore, resumeRunAt, updateProgress } from "./workflow_runs";
import { answerCore, askCore } from "./sessionDecisions";
import { HOST, MATE, TEAM, TOKEN, RUN, seed } from "./workflow_runs.gate.testkit";
import { approvalOutsideOwners } from "./lib/decisionAccess";

const station = { _id: "conversations_card", session_id: "sess-card", user_id: HOST, team_id: TEAM, message_count: 40 };
const GATE = "land__card__decide";
const landChoices = [
  { key: "S", label: "[S] Ship", target: "land__card__ship" },
  { key: "R", label: "[R] Revise", target: "land__card__revise" },
  { key: "D", label: "[D] Drop", target: "land__card__dropped" },
];
// sd-7221's own options, as ct-113062's presenter wrote them.
const options = [
  { label: "Agents may answer them, as built (Ship)" },
  { label: "Agents answer only posts scoring 0.4 or more (Revise)" },
  { label: "Agents answer, but a person approves each below-bar answer (Revise)" },
  { label: "Agents draft only Union's own listings (Revise)" },
  { label: "Leave things as they are (Drop)" },
];
const pause = (ctx: any) => pauseAtGateCore(ctx, { userId: HOST }, { run_id: RUN as any, node_id: GATE, prompt: "Ship this change?", choices: landChoices, asker: "present", asker_session_id: "sess-card" });
const report = (ctx: any, extra: Record<string, any>) => (updateProgress as any)._handler(ctx, { api_token: TOKEN, run_id: RUN, current_node_id: extra.node_id, ...extra });

// The run answered at index 0 and went back to Present; then it is resumed at Decide while Present is running.
// `how` the gate went on from the answer: by its edge key, by a question back, or as a question back from before
// gate_routed_at existed (nothing stamped the card).
async function answeredThenResumed(how: "edge" | "question" | "before stamp") {
  const routed = how === "edge";
  const { ctx, tables } = await seed();
  tables.conversations.push(station);
  tables.workflow_runs[0].node_statuses = [{ node_id: "present", status: "completed", session_id: "sess-card", started_at: 0 }];
  const card = await askCore(ctx, { userId: HOST }, { session_id: "sess-card", question: "Should market agents answer weak-fit posts?", options, blocking: true });
  await pause(ctx);
  expect(tables.workflow_runs[0].gate_choices.map((c: any) => c.target)).toEqual(["land__card__ship", "land__card__revise", "land__card__revise", "land__card__revise", "land__card__dropped"]);
  await answerCore(ctx, { userId: HOST }, { decision_id: String(card.id), answer_index: 0 });
  expect(tables.workflow_runs[0]).toMatchObject({ status: "running", gate_response: "S" });
  // Before this fix the runner read the label as a question back (outcome success); a routed answer reports its key.
  await report(ctx, { node_id: GATE, node_status: "completed", outcome: routed ? "s" : "success" });
  // A later pass of the gate sent the run back to Present, so only the stamp on the card remembers a routed answer.
  await report(ctx, { node_id: GATE, node_status: "completed", outcome: "success" });
  if (how === "before stamp") delete tables.session_decisions[0].gate_routed_at;
  await report(ctx, { node_id: "present", node_status: "running", session_id: "sess-card" });
  const later = Date.now() + 120_000;
  await resumeRunAt(ctx, HOST, tables.workflow_runs[0], GATE, later);
  expect(tables.workflow_runs[0].node_statuses.find((n: any) => n.node_id === "present")).toMatchObject({ status: "pending", started_at: undefined });
  return { ctx, tables, card, r: await pause(ctx) };
}

describe("a run resumed at its gate", () => {
  // ct-113062: Ashot's Ship on sd-7221 went back to Present as a question, and a resume at Decide never read it again.
  test("takes an answer it never took an edge on, routed by index: index 0 is Ship", async () => {
    const { tables, card, r } = await answeredThenResumed("before stamp");
    expect((r as any)?.error).toBeUndefined();
    const run = tables.workflow_runs[0];
    expect(run).toMatchObject({ status: "running", gate_response: "S", gate_decision_id: card.id });
    // What union-mobile's Person approved (landApprover) reads: the chosen index's choice is the edge to card__ship.
    expect(run.gate_choices[tables.session_decisions[0].answer_index].target).toBe("land__card__ship");
  });

  // A Ship the run already acted on must not land a change revised since without a new card.
  for (const how of ["edge", "question"] as const) test(`never takes again an answer it went on from (${how})`, async () => {
    const { tables, r } = await answeredThenResumed(how);
    expect(tables.session_decisions[0].gate_routed_at).toBeNumber();
    expect(r).toMatchObject({ present_again: true });
    expect(tables.workflow_runs[0].gate_response).toBeUndefined();
  });

  test("an answer routed before the stamp existed is spent when the gate's last outcome was its key", async () => {
    const { ctx, tables } = await seed();
    tables.conversations.push(station);
    const card = await askCore(ctx, { userId: HOST }, { session_id: "sess-card", question: "Ship?", options, blocking: true });
    await pause(ctx);
    await answerCore(ctx, { userId: HOST }, { decision_id: String(card.id), answer_index: 0 });
    tables.workflow_runs[0].node_statuses = [{ node_id: GATE, status: "completed", outcome: "s" }, { node_id: "present", status: "pending", session_id: "sess-card" }];
    Object.assign(tables.workflow_runs[0], { gate_node_id: undefined, gate_choices: undefined, gate_response: undefined, gate_decision_id: undefined });
    expect(await pause(ctx)).toMatchObject({ present_again: true });
  });

  // A tagged Ship routes to Ship, so one from outside the card's owners is bounced like a bare Ship.
  test("a tagged Ship from outside the card's owners is no approval", () => {
    const row = { user_id: HOST, asked_user_ids: [HOST], options } as any;
    expect(approvalOutsideOwners(row, { status: "answered", answer_index: 0 }, { kind: "user", user_id: MATE })).toBe(true);
    expect(approvalOutsideOwners(row, { status: "answered", answer_index: 1 }, { kind: "user", user_id: MATE })).toBe(false);
  });
});

// ct-114957: the gate routed Ashot's Ship on sd-7492 to Person approved, whose approval check failed on a host with no
// model key. A resume at Person approved must still read whose answer the run went on from.
describe("a run resumed past its gate", () => {
  async function shippedThenFailedAtApproved() {
    const { ctx, tables } = await seed();
    tables.conversations.push(station);
    tables.workflow_runs[0].node_statuses = [{ node_id: "present", status: "completed", session_id: "sess-card", started_at: 0 }];
    const card = await askCore(ctx, { userId: HOST }, { session_id: "sess-card", question: "Ship?", options, blocking: true });
    await pause(ctx);
    await answerCore(ctx, { userId: HOST }, { decision_id: String(card.id), answer_index: 0 });
    await report(ctx, { node_id: GATE, node_status: "completed", outcome: "s" });
    await report(ctx, { node_id: "land__approved", node_status: "failed", outcome: "failure", run_status: "failed", fail_reason: "card-approves: ANTHROPIC_API_KEY: Required" });
    expect(tables.session_decisions[0].gate_routed_at).toBeNumber();
    return { ctx, tables, card };
  }

  test("at the station after the gate keeps the answered card bound", async () => {
    const { ctx, tables, card } = await shippedThenFailedAtApproved();
    await resumeRunAt(ctx, HOST, tables.workflow_runs[0], "land__approved", Date.now() + 60_000);
    const run = tables.workflow_runs[0];
    expect(run).toMatchObject({ status: "running", current_node_id: "land__approved", gate_node_id: GATE, gate_decision_id: card.id });
    // What landApprover reads: the chosen index's choice is the edge to card__ship.
    expect(run.gate_choices[tables.session_decisions[0].answer_index].target).toBe("land__card__ship");
  });

  // ct-113763's run: an earlier resume at Person approved cleared the card from the row; the gate and its choices stayed.
  test("binds back the run's routed card when an earlier resume cleared it", async () => {
    const { ctx, tables, card } = await shippedThenFailedAtApproved();
    const mirror = [{ key: "S", label: "[S] Ship", target: "land__card__ship" }, { key: "R", label: "[R] Revise", target: "land__card__revise" }, { key: "D", label: "[D] Drop", target: "land__card__dropped" }];
    Object.assign(tables.workflow_runs[0], { gate_decision_id: undefined, gate_response: undefined, gate_choices: mirror });
    await resumeRunAt(ctx, HOST, tables.workflow_runs[0], "land__approved", Date.now() + 60_000);
    const run = tables.workflow_runs[0];
    expect(run).toMatchObject({ gate_node_id: GATE, gate_decision_id: card.id, gate_response: "S" });
    expect(run.gate_choices[tables.session_decisions[0].answer_index].target).toBe("land__card__ship");
  });

  test("keeps and binds back no Ship from someone outside the card's owners", async () => {
    for (const cleared of [false, true]) {
      const { ctx, tables } = await shippedThenFailedAtApproved();
      tables.session_decisions[0].answered_by = { kind: "user", id: MATE };
      if (cleared) Object.assign(tables.workflow_runs[0], { gate_decision_id: undefined, gate_response: undefined });
      await resumeRunAt(ctx, HOST, tables.workflow_runs[0], "land__approved", Date.now() + 60_000);
      expect(tables.workflow_runs[0].gate_decision_id).toBeUndefined();
      expect(tables.workflow_runs[0].gate_response).toBeUndefined();
    }
  });

  test("binds nothing back when the gate has a newer card still open, or the card was never routed", async () => {
    const { ctx, tables, card } = await shippedThenFailedAtApproved();
    const clear = () => Object.assign(tables.workflow_runs[0], { status: "failed", gate_decision_id: undefined, gate_response: undefined });
    clear();
    const newer = { ...tables.session_decisions[0], _id: "session_decisions_newer", short_id: "sd-newer", status: "pending", answer_index: undefined, gate_routed_at: undefined, created_at: tables.session_decisions[0].created_at + 1 };
    tables.session_decisions.push(newer);
    await resumeRunAt(ctx, HOST, tables.workflow_runs[0], "land__approved", Date.now() + 60_000);
    expect(tables.workflow_runs[0].gate_decision_id).toBeUndefined();
    tables.session_decisions.pop();
    clear();
    delete tables.session_decisions[0].gate_routed_at;
    await resumeRunAt(ctx, HOST, tables.workflow_runs[0], "land__approved", Date.now() + 60_000);
    expect(tables.workflow_runs[0].gate_decision_id).toBeUndefined();
    expect(card.id).toBeDefined();
  });

  test("at the gate itself drops the binding, and the spent card is not taken again", async () => {
    const { ctx, tables } = await shippedThenFailedAtApproved();
    await resumeRunAt(ctx, HOST, tables.workflow_runs[0], GATE, Date.now() + 60_000);
    expect(tables.workflow_runs[0].gate_decision_id).toBeUndefined();
  });
});
