// "Later" on a decision card (ct-102409): a person puts an open question off.
// It stays pending (its agent keeps waiting, its page still takes an answer),
// leaves the queues until the time passes, and the asking session is told,
// which a dismiss never does.
import { describe, expect, test } from "bun:test";
import { isDeferredAsk, isStackedAsk } from "@codecast/shared/contracts";
import { makeFakeDb } from "./testDb";
import { deferCore } from "./sessionDecisions";
import { loadPendingDecisionConvIds } from "./conversations";

const USER = "u_user";
const HOUR = 3_600_000;

function makeCtx(row: Record<string, any> = {}) {
  const tables: Record<string, any[]> = {
    users: [{ _id: USER, name: "Ada" }, { _id: "u_other", name: "Bob" }],
    conversations: [{ _id: "conv_1", user_id: USER, session_id: "s1", title: "Broker draft" }],
    session_decisions: [{ _id: "dec_1", short_id: "sd-1", conversation_id: "conv_1", session_id: "s1", user_id: USER, question: "Send the draft to the broker?", options: [{ label: "Send" }, { label: "Hold" }], blocking: true, status: "pending", ...row }],
    decision_inbox: [],
    pending_messages: [],
  };
  const ctx: any = { db: makeFakeDb(tables), scheduler: { runAfter: async () => null } };
  return { ctx, tables };
}

describe("deferDecision", () => {
  test("puts the decision off: still pending, out of the pending set until then, and its session is told", async () => {
    const { ctx, tables } = makeCtx();
    const until = Date.now() + 24 * HOUR;
    expect(await loadPendingDecisionConvIds(ctx, USER as any)).toEqual(new Set(["conv_1"]));

    expect(await deferCore(ctx, USER as any, "dec_1", until)).toEqual({ deferred: true, deferred_until: until });

    const row = tables.session_decisions[0];
    expect(row.status).toBe("pending");
    expect(row.deferred_until).toBe(until);
    expect(isStackedAsk(row)).toBe(true);
    expect(isDeferredAsk(row, Date.now())).toBe(true);
    expect(isDeferredAsk(row, until + 1)).toBe(false);
    expect(await loadPendingDecisionConvIds(ctx, USER as any)).toEqual(new Set());

    expect(tables.pending_messages).toHaveLength(1);
    const msg = tables.pending_messages[0];
    expect(msg.conversation_id).toBe("conv_1");
    expect(msg.content).toContain('from="Ada"');
    expect(msg.content).toContain("put off your decision sd-1");
    expect(msg.content).toContain("about 24 hours");
  });

  test("refuses, by return, someone else's decision, a closed one, and a time already past", async () => {
    const { ctx, tables } = makeCtx();
    expect((await deferCore(ctx, "u_other" as any, "dec_1", Date.now() + HOUR)).deferred).toBe(false);
    expect((await deferCore(ctx, USER as any, "dec_1", Date.now() - 1)).deferred).toBe(false);
    tables.session_decisions[0].status = "dismissed";
    expect((await deferCore(ctx, USER as any, "dec_1", Date.now() + HOUR)).deferred).toBe(false);
    expect(tables.pending_messages).toHaveLength(0);
    expect(tables.session_decisions[0].deferred_until).toBeUndefined();
  });

  test("a deferral that has passed lifts the session again", async () => {
    const { ctx } = makeCtx({ deferred_until: Date.now() - 1 });
    expect(await loadPendingDecisionConvIds(ctx, USER as any)).toEqual(new Set(["conv_1"]));
  });
});
