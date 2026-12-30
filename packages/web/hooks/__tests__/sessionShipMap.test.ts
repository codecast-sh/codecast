import { expect, test } from "bun:test";
import { sessionShipMap } from "../useSessionShipState";

test("decision updates do not revisit superseded runs", () => {
  let reads = 0;
  const old = { _id: "old", takes_change: true, status: "completed", created_at: 1, get spawner_conversation_id() { reads++; return "c"; } };
  const latest = { _id: "latest", takes_change: true, spawner_conversation_id: "c", status: "running", created_at: 2, waiting_on_session: { node_id: "brief", conversation_id: "c", since: 100, blocked: true } };
  const d = { _id: "d", conversation_id: "c", question: "Proceed?", status: "pending", user_id: "me", created_at: 100 };
  const state = { workflowRuns: { old, latest }, clientState: { ui: {} }, currentUser: { _id: "me" }, sessionDecisions: { d } };
  expect(sessionShipMap(state).get("c")?.words).toBe("Waiting on you");
  reads = 0;
  for (let i = 0; i < 20; i++) sessionShipMap({ ...state, sessionDecisions: { d } });
  expect(reads).toBe(0);
  expect(sessionShipMap({ ...state, sessionDecisions: { d: { ...d, status: "answered", resolved_at: 120 } } }).get("c")?.words).toBe("Fixing");
  expect(sessionShipMap({ ...state, workflowRuns: { old } }).get("c")?.run).toBe("old");
});
