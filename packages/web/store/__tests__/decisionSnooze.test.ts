// A decision's snooze paints on the press (out of the viewer's queue, with its
// wake time) and rides dispatch to the snoozeDecision side effect; a wake puts
// it back. The queue surfaces read in_queue, so they drop it at once.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { askedOfViewer } from "../../lib/decisionQueue";
import { QUEUE_SYNC } from "../../hooks/useSyncSessionDecisions";

const s = () => useInboxStore.getState() as any;
const ME = "u".repeat(32);
const TEAMMATE = "t".repeat(32);
const D1 = "d".repeat(32);
const D2 = "e".repeat(32);

let calls: Array<[string, unknown[]]> = [];
const owner = {};
beforeAll(() => s()._setDispatch(async (action: string, args: unknown[]) => { calls.push([action, args]); return null; }, { owner }));
afterAll(() => s()._clearDispatch(owner));
beforeEach(() => {
  calls = [];
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Jason" },
    sessionDecisions: {
      [D1]: { _id: D1, status: "pending", asked_user_ids: [ME], in_queue: true, snoozed_until: null },
      [D2]: { _id: D2, status: "answered", asked_user_ids: [ME], in_queue: true },
    },
    pending: {},
  } as any);
});

describe("snoozeDecision", () => {
  it("takes an open decision out of the queue until its wake time, and a wake brings it back", () => {
    const until = Date.now() + 86_400_000;
    s().snoozeDecision(D1, until);
    expect(s().sessionDecisions[D1]).toMatchObject({ in_queue: false, snoozed_until: until });
    expect(askedOfViewer(s().sessionDecisions[D1], ME)).toBe(false);
    s().snoozeDecision(D1, null);
    expect(s().sessionDecisions[D1]).toMatchObject({ in_queue: true, snoozed_until: null });
    expect(calls).toEqual([["snoozeDecision", [D1, until]], ["snoozeDecision", [D1, null]]]);
  });

  it("leaves a settled decision alone", () => {
    s().snoozeDecision(D2, Date.now() + 86_400_000);
    expect(s().sessionDecisions[D2].snoozed_until).toBeUndefined();
  });

  it("the queue feed answers for a snoozed row: once it stops sending one (passed on), the row goes", () => {
    s().syncTable("sessionDecisions", [{ ...s().sessionDecisions[D1], in_queue: false, snoozed_until: Date.now() + 86_400_000 }], QUEUE_SYNC);
    expect(s().sessionDecisions[D1].snoozed_until).toBeGreaterThan(Date.now());
    s().syncTable("sessionDecisions", [], QUEUE_SYNC);
    expect(s().sessionDecisions[D1]).toBeUndefined();
  });

  it("passing a snoozed decision on ends the snooze with the queue row", () => {
    s().snoozeDecision(D1, Date.now() + 86_400_000);
    s().passDecision(D1, { kind: "user", id: TEAMMATE });
    expect(s().sessionDecisions[D1]).toMatchObject({ in_queue: false, snoozed_until: null });
  });

  it("sharing out a snoozed decision ends the snooze too", () => {
    s().snoozeDecision(D1, Date.now() + 86_400_000);
    s().shareOutDecisions("team", [{ decision_id: D1, to: TEAMMATE }]);
    expect(s().sessionDecisions[D1]).toMatchObject({ in_queue: false, snoozed_until: null });
  });
});
