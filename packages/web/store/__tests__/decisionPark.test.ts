// Parking a decision paints on the press: out of the viewer's queue, with the thing it waits on and the note, and
// rides dispatch to the snoozeDecision side effect with both. The server's echo replaces the painted thing whole, and
// when the thing finishes the queue feed sends the row back in the queue with its note kept. Parked rows sit in the
// Parked tab, never Mine.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { askedOfViewer } from "../../lib/decisionQueue";
import { QUEUE_SYNC } from "../../hooks/useSyncSessionDecisions";
import { inTab } from "../../lib/decisions/decisionRows";
import { decisionWaitLabel } from "../../lib/decisionLinks";

const s = () => useInboxStore.getState() as any;
const ME = "u".repeat(32);
const D1 = "d".repeat(32);
const TASK = { kind: "task" as const, id: "k".repeat(32), ref: "ct-12", title: "Pricing experiment" };

let calls: Array<[string, unknown[]]> = [];
const owner = {};
beforeAll(() => s()._setDispatch(async (action: string, args: unknown[]) => { calls.push([action, args]); return null; }, { owner }));
afterAll(() => s()._clearDispatch(owner));
beforeEach(() => {
  calls = [];
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Ada" },
    sessionDecisions: { [D1]: { _id: D1, status: "pending", blocking: true, asked_user_ids: [ME], holder: { kind: "user", id: ME }, in_queue: true, snoozed_until: null, created_at: 1 } },
    pending: {},
  } as any);
});

describe("parking a decision", () => {
  it("with a note until a task is done: out of Mine into Parked, painted at once, sent with the thing and the note", () => {
    s().snoozeDecision(D1, null, { note: " waiting for the pricing experiment ", on: TASK });
    const row = s().sessionDecisions[D1];
    expect(row).toMatchObject({ in_queue: false, snoozed_until: null, parked_on: TASK, park_note: "waiting for the pricing experiment" });
    expect(askedOfViewer(row, ME)).toBe(false);
    expect([inTab(row, "mine", ME), inTab(row, "snoozed", ME)]).toEqual([false, true]);
    expect(decisionWaitLabel(row, ME)).toBe("Parked");
    expect(calls).toEqual([["snoozeDecision", [D1, null, { note: " waiting for the pricing experiment ", on: TASK }]]]);
  });

  it("comes back when the task closes: the queue feed sends it unparked, note kept, and Mine holds it again", () => {
    s().snoozeDecision(D1, null, { note: "after the experiment", on: TASK });
    s().syncTable("sessionDecisions", [{ ...s().sessionDecisions[D1], in_queue: false, parked_on: { ...TASK } }], QUEUE_SYNC);
    expect(s().sessionDecisions[D1].parked_on.ref).toBe("ct-12");
    s().syncTable("sessionDecisions", [{ ...s().sessionDecisions[D1], in_queue: true, parked_on: null, snoozed_until: null, park_note: "after the experiment" }], QUEUE_SYNC);
    const row = s().sessionDecisions[D1];
    expect(row).toMatchObject({ in_queue: true, parked_on: null, park_note: "after the experiment" });
    expect([inTab(row, "mine", ME), inTab(row, "snoozed", ME)]).toEqual([true, false]);
  });

  it("Unpark brings it back and keeps the note", () => {
    s().snoozeDecision(D1, Date.now() + 86_400_000, { note: "after the board call" });
    s().snoozeDecision(D1, null);
    expect(s().sessionDecisions[D1]).toMatchObject({ in_queue: true, snoozed_until: null, parked_on: null, park_note: "after the board call" });
  });
});

describe("undoing a park", () => {
  const { WORK_UNDO_POLICY } = require("../undo/policies/work") as typeof import("../undo/policies/work");
  const inverse = (WORK_UNDO_POLICY.snoozeDecision as any).spec.inverse;
  // Park with the store action, then replay the inverse the undo stack would send, against the state before the press.
  const parkThenUndo = (until: number | null, park: object) => {
    const before = { sessionDecisions: { [D1]: { ...s().sessionDecisions[D1] } } };
    s().snoozeDecision(D1, until, park);
    const ctx = { action: "snoozeDecision", args: [D1, until, park], result: undefined, before, after: {}, changes: [{ store: "sessionDecisions", id: D1, field: "snoozed_until", kind: "protected" }] };
    for (const step of inverse(ctx)) s()[step.action](...step.args);
    return s().sessionDecisions[D1];
  };

  it("undoing a re-park restores the earlier time and note", () => {
    const first = Date.now() + 86_400_000;
    s().snoozeDecision(D1, first, { note: "after the board call" });
    expect(parkThenUndo(null, { note: "after the experiment", on: TASK })).toMatchObject({ in_queue: false, snoozed_until: first, parked_on: null, park_note: "after the board call" });
  });

  it("undoing a first park brings it back with no note left behind", () => {
    expect(parkThenUndo(null, { note: "after the experiment", on: TASK })).toMatchObject({ in_queue: true, snoozed_until: null, parked_on: null, park_note: null });
  });
});
