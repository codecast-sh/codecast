import { beforeEach, describe, expect, it } from "bun:test";
import { buildDecisionQueue } from "../../hooks/useDecisionQueue";
import { pendingDecisionConvIds } from "../../lib/decisionQueue";
import { useInboxStore, type SessionDecisionItem } from "../inboxStore";

// ct-102409: "later" on a decision card puts a `cast decide` row off. The row
// stays pending (answerable from its page) but leaves the queue and the rail
// until the time passes, then comes back on its own.
const ME = "u_me";
const HOUR = 3_600_000;
const row = (extra: Partial<SessionDecisionItem> = {}): SessionDecisionItem => ({
  _id: "d1",
  conversation_id: "c1",
  session_id: "s1",
  question: "Send the draft to the broker?",
  options: [{ label: "Send" }, { label: "Hold" }],
  blocking: true,
  status: "pending",
  created_at: 1000,
  ...extra,
});

describe("putting a decision off", () => {
  beforeEach(() => {
    useInboxStore.setState({ sessionDecisions: {} } as any);
  });

  it("deferDecision stamps the time on a pending row and leaves it pending", () => {
    useInboxStore.setState({ sessionDecisions: { d1: row() } } as any);
    const until = Date.now() + 24 * HOUR;
    useInboxStore.getState().deferDecision("d1", until);
    const d = useInboxStore.getState().sessionDecisions.d1;
    expect(d.status).toBe("pending");
    expect(d.deferred_until).toBe(until);
  });

  it("does nothing to a decision already closed", () => {
    useInboxStore.setState({ sessionDecisions: { d1: row({ status: "dismissed" }) } } as any);
    useInboxStore.getState().deferDecision("d1", Date.now() + HOUR);
    expect(useInboxStore.getState().sessionDecisions.d1.deferred_until).toBeUndefined();
  });

  it("leaves the queue and the rail while put off, and comes back once the time passes", () => {
    const now = 10 * HOUR;
    const deferred = { d1: row({ deferred_until: now + HOUR }) };
    expect(buildDecisionQueue(deferred, {}, {}, ME, now)).toHaveLength(0);
    expect(pendingDecisionConvIds(deferred, ME, now).size).toBe(0);
    expect(buildDecisionQueue(deferred, {}, {}, ME, now + HOUR + 1).map((i) => i.decisionId)).toEqual(["d1"]);
    expect([...pendingDecisionConvIds(deferred, ME, now + HOUR + 1)]).toEqual(["c1"]);
  });
});
