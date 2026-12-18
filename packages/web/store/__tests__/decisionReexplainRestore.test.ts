import { afterAll, beforeAll, expect, it } from "bun:test";
import { reexplainText } from "@codecast/shared/contracts/decisionReexplain";
import { useInboxStore } from "../inboxStore";

// Original puts away the rewrite the page shows, at once. A card can be held as a list row whose feed is no longer
// mounted and as the opened detail whose feed is: the page draws the newer copy (freshestReexplain), so Original
// marks that copy's request, never the list row's older one, or the rewrite stays up until the server's echo.
const s = () => useInboxStore.getState() as any;
const D = "f".repeat(32);
const owner = {};
beforeAll(() => s()._setDispatch(async () => null, { owner }));
afterAll(() => s()._clearDispatch(owner));

it("Original marks the request the page shows, though a stale list row holds an older one", () => {
  const card = { _id: D, conversation_id: "c1", status: "pending", question: "Ship it?", options: [{ label: "Ship" }], created_at: 1 };
  const older = { client_id: "r1", style: "again", status: "done", at: 1, text: "Older words." };
  const shown = { client_id: "r2", style: "simpler", status: "done", at: 2, text: "Plain words." };
  useInboxStore.setState({ currentUser: { _id: "u1" }, sessionDecisions: { [D]: { ...card, reexplain: older } }, pending: {} } as any);
  s().syncTable("decisionDetails", [{ _id: D, decision: { ...card, reexplain: shown }, ladder: [], asked_users: [] }]);
  void s().restoreDecisionContext(D);
  expect(s().sessionDecisions[D].reexplain_off).toBe("r2");
  expect(reexplainText({ reexplain: shown, reexplain_off: s().sessionDecisions[D].reexplain_off })).toBeNull();
});
