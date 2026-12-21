// A presenter's card whose options carry the gate edge each takes (cast decide --option-route): the route is kept on the
// decision and the gate routes the answer by it (sd-7330, whose "Yes, ship it all as built" named no verdict).
import { expect, test } from "bun:test";
import { pauseAtGateCore } from "./workflow_runs";
import { answerCore, askCore, edit } from "./sessionDecisions";
import { HOST, MATE, TEAM, TOKEN, RUN, seed } from "./workflow_runs.gate.testkit";
import { approvalOutsideOwners } from "./lib/decisionAccess";

test("an answer routes by the route its option was posted with", async () => {
  const { ctx, tables } = await seed();
  tables.conversations.push({ _id: "conversations_card", session_id: "sess-card", user_id: HOST, team_id: TEAM, message_count: 40 });
  const card = await askCore(ctx, { userId: HOST }, {
    session_id: "sess-card",
    question: "Should teammates see each other's requests?",
    options: [
      { label: "Ship the teammate list, hold request sharing", route: "revise" },
      { label: "Yes, ship it all as built", route: "ship" },
      { label: "No, keep things as they are", route: "drop" },
    ],
    blocking: true,
  });
  expect(tables.session_decisions[0].options.map((o: any) => o.route)).toEqual(["revise", "ship", "drop"]);
  const choices = [
    { key: "S", label: "[S] Ship", target: "land__card__ship" },
    { key: "R", label: "[R] Revise", target: "land__card__revise" },
    { key: "D", label: "[D] Drop", target: "land__card__dropped" },
  ];
  await pauseAtGateCore(ctx, { userId: HOST }, { run_id: RUN as any, node_id: "land__card__decide", prompt: "Ship this change?", choices, asker_session_id: "sess-card" });
  expect(tables.workflow_runs[0].gate_choices.map((c: any) => c.target)).toEqual(["land__card__revise", "land__card__ship", "land__card__dropped"]);
  await answerCore(ctx, { userId: HOST }, { decision_id: String(card.id), answer_index: 1 });
  expect(tables.workflow_runs[0]).toMatchObject({ status: "running", gate_response: "S" });
});

test("a routed Ship from outside the card's owners is bounced, whatever its words", () => {
  const row = { user_id: HOST, asked_user_ids: [HOST], options: [{ label: "Yes, all of it as built", route: "ship" }, { label: "Ship part, hold the rest", route: "revise" }] } as any;
  expect(approvalOutsideOwners(row, { status: "answered", answer_index: 0 }, { kind: "user", user_id: MATE })).toBe(true);
  // A label that reads as Ship is held to the owner set too, whatever its route: the stricter reading.
  expect(approvalOutsideOwners(row, { status: "answered", answer_index: 1 }, { kind: "user", user_id: MATE })).toBe(true);
});

const landChoices = [
  { key: "S", label: "[S] Ship", target: "land__card__ship" },
  { key: "R", label: "[R] Revise", target: "land__card__revise" },
  { key: "D", label: "[D] Drop", target: "land__card__dropped" },
];
const labels = ["Ship the teammate list, hold request sharing", "Yes, ship it all as built", "No, keep things as they are"];
async function routedCard(routes: string[]) {
  const { ctx, tables } = await seed();
  tables.conversations.push({ _id: "conversations_card", session_id: "sess-card", user_id: HOST, team_id: TEAM, message_count: 40 });
  const card = await askCore(ctx, { userId: HOST }, { session_id: "sess-card", question: "Should teammates see each other's requests?", options: labels.map((label, i) => ({ label, route: routes[i] })), blocking: true });
  await pauseAtGateCore(ctx, { userId: HOST }, { run_id: RUN as any, node_id: "land__card__decide", prompt: "Ship this change?", choices: landChoices, asker_session_id: "sess-card" });
  return { ctx, tables, card };
}

// The review's case: the same words re-posted with new routes left the mirror on the old ones, so the run revised
// on an answer the record read as a Ship.
test("an edit that changes only routes moves the run's mirror with them", async () => {
  const { ctx, tables, card } = await routedCard(["ship", "revise", "drop"]);
  const r = await (edit as any)._handler(ctx, { api_token: TOKEN, decision_id: String(card.id), options: labels.map((label, i) => ({ label, route: ["revise", "ship", "drop"][i] })) });
  expect(r.error).toBeUndefined();
  expect(tables.workflow_runs[0].gate_choices.map((c: any) => c.key)).toEqual(["R", "S", "D"]);
  await answerCore(ctx, { userId: HOST }, { decision_id: String(card.id), answer_index: 1 });
  expect(tables.workflow_runs[0]).toMatchObject({ status: "running", gate_response: "S" });
});

test("an edit that gives the options again in the same words keeps their routes", async () => {
  const { ctx, tables, card } = await routedCard(["revise", "ship", "drop"]);
  await (edit as any)._handler(ctx, { api_token: TOKEN, decision_id: String(card.id), options: labels.map((label) => ({ label })) });
  expect(tables.session_decisions[0].options.map((o: any) => o.route)).toEqual(["revise", "ship", "drop"]);
  expect(tables.workflow_runs[0].gate_choices.map((c: any) => c.key)).toEqual(["R", "S", "D"]);
});
