import { afterAll, beforeAll, beforeEach, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";

// Escalating a card from another workspace paints what escalateCore will do,
// from what the server named for that card (decisionHandoff.handoffParty):
// its owner's role manager when one can hear it, else the people above. The
// open workspace's org tree, which says otherwise, is not the card's team's.
const s = () => useInboxStore.getState() as any;
const D = "f".repeat(32);
const owner = {};
beforeAll(() => s()._setDispatch(async () => null, { owner }));
afterAll(() => s()._clearDispatch(owner));

beforeEach(() => {
  useInboxStore.setState({
    currentUser: { _id: "u1" },
    clientState: { ...s().clientState, ui: { ...(s().clientState?.ui ?? {}), active_team_id: "t1" } },
    orgTree: { workspace: { kind: "team", id: "t1", name: "Acme" }, people: [{ user_id: "u1", managers: [{ kind: "user", user_id: "u-acme-boss" }] }], roles: [], anchors: [] },
    sessionDecisions: { [D]: { _id: D, status: "pending", team_id: "t2", holder: { kind: "user", id: "u1" }, holder_key: "user:u1", question: "Ship it?", options: [], created_at: 1 } },
    decisionDetails: {},
    decisionHandoffParties: {},
    pending: {},
  } as any);
});

it("goes to the people the server named, not the open workspace's managers", () => {
  s().syncTable("decisionHandoffParties", [{ _id: D, team_id: "t2", people: [], escalate_to: ["u-union-boss"], escalate_role: null }]);
  s().escalateDecision(D, "Costs money");
  const row = s().sessionDecisions[D];
  expect(row.escalated.to).toEqual(["u-union-boss"]);
  expect(row.holder_key).toBe("user:u-union-boss");
});

it("goes to the owner's role manager when the server says it can hear it", () => {
  s().syncTable("decisionHandoffParties", [{ _id: D, team_id: "t2", people: [], escalate_to: ["u-union-boss"], escalate_role: { _id: "r-union", name: "Union Eng", handle: "union-eng" } }]);
  s().escalateDecision(D, "Costs money");
  const row = s().sessionDecisions[D];
  expect(row.holder_key).toBe("role:r-union");
  expect(row.passed_to).toMatchObject({ kind: "role", id: "r-union", note: "Costs money" });
});
