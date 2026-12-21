import { describe, expect, test } from "bun:test";
import { decisionRowsForViewer, listForUserCore } from "./sessionDecisions";
import { snoozeCore } from "./decisionSnooze";
import { pendingQueueDecisions } from "./lib/decisionInbox";
import { cardRangFor, queueRowWaits } from "./lib/decisionRing";
import { loadPendingDecisionConvIds } from "./conversations";
import { HOST, NOW, seed, askApproach } from "./testDecisions";

const DAY = 86_400_000;

function snoozable() {
  const world = seed();
  const woken: Array<{ at: number; args: any }> = [];
  world.ctx.scheduler.runAt = async (at: number, _fn: unknown, args: any) => { woken.push({ at, args }); };
  return { ...world, woken };
}

// A person sets an open decision aside (snoozeCore): it leaves their queue, its
// session's lift, the bell and the digest, and comes back by itself when the
// scheduled wake clears it. The snooze is theirs alone.
describe("snoozing a decision", () => {
  test("takes it out of the person's queue, sends it marked with its wake time, and schedules the wake", async () => {
    const { ctx, tables, woken } = snoozable();
    await askApproach(ctx);
    const id = tables.session_decisions[0]._id;
    const until = Date.now() + DAY;
    expect(await snoozeCore(ctx, HOST, "sd-1", until)).toEqual({ snoozed_until: until, parked_on: null, park_note: null });
    expect(tables.decision_inbox[0].snoozed_until).toBe(until);
    expect(woken).toEqual([{ at: until, args: { inbox_id: tables.decision_inbox[0]._id, until } }]);

    // Every reader of "what waits on this person" leaves it out.
    expect(await pendingQueueDecisions(ctx, HOST)).toEqual([]);
    expect([...(await loadPendingDecisionConvIds(ctx, HOST))]).toEqual([]);
    expect(queueRowWaits(tables.decision_inbox[0], HOST)).toBe(false);
    expect(await cardRangFor(ctx, tables.session_decisions[0].conversation_id, { _id: HOST, notification_preferences: { decision: true } })).toBe(false);

    // The queue feed still sends it, out of the queue, so its page and the Snoozed list can say when it wakes.
    const rows = await decisionRowsForViewer(ctx, HOST, await listForUserCore(ctx, HOST, NOW, true), () => true);
    expect(rows.map((r: any) => [r._id, r.in_queue, r.snoozed_until])).toEqual([[id, false, until]]);
  });

  test("a wake (null) or a time already past puts it back at once", async () => {
    const { ctx, tables } = snoozable();
    await askApproach(ctx);
    await snoozeCore(ctx, HOST, "sd-1", Date.now() + DAY);
    expect(await snoozeCore(ctx, HOST, "sd-1", null)).toEqual({ snoozed_until: null, parked_on: null, park_note: null });
    expect(tables.decision_inbox[0].snoozed_until).toBeUndefined();
    expect((await pendingQueueDecisions(ctx, HOST)).length).toBe(1);
    const rows = await decisionRowsForViewer(ctx, HOST, await listForUserCore(ctx, HOST, NOW, true), () => true);
    expect(rows.map((r: any) => [r.in_queue, r.snoozed_until])).toEqual([[true, null]]);
  });

  test("a snooze whose time has passed no longer hides it, even before its wake runs", async () => {
    const { ctx, tables } = snoozable();
    await askApproach(ctx);
    await snoozeCore(ctx, HOST, "sd-1", Date.now() + DAY);
    tables.decision_inbox[0].snoozed_until = Date.now() - 1;
    expect((await pendingQueueDecisions(ctx, HOST)).length).toBe(1);
    expect(queueRowWaits(tables.decision_inbox[0], HOST)).toBe(true);
  });

  test("only someone it waits on can snooze it, and only while it is open", async () => {
    const { ctx, tables } = snoozable();
    await askApproach(ctx);
    const refused = { error: "Only an open decision in your queue can be parked" };
    expect(await snoozeCore(ctx, "users_nobody" as any, "sd-1", Date.now() + DAY)).toEqual(refused);
    tables.session_decisions[0].status = "answered";
    expect(await snoozeCore(ctx, HOST, "sd-1", Date.now() + DAY)).toEqual(refused);
    expect(await snoozeCore(ctx, HOST, "sd-404", Date.now() + DAY)).toEqual({ error: "Decision not found" });
  });
});
