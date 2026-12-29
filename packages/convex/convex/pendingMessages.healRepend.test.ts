import { describe, expect, test } from "bun:test";
import { MID_WORK_REVIVE_MESSAGE, MOVE_INTERRUPT_MESSAGE } from "@codecast/shared/contracts";
import { EXPIRE_CONTINUES_AFTER_COUNT_MS, EXPIRE_CONTINUES_PER_PASS, OLD_CONTINUES_COUNTED, performSessionSend, collectDeliverableForOwner, healAndNotifyStuckMessages } from "./pendingMessages";
import { world } from "./sendWorld.testkit";

describe("stuck-message healer on an already-pending row", () => {
  // Prod rewrote ~240 such rows a minute (2026-12-09): each write changed nothing the daemon
  // reads, and its sync row raced syncOutbox:drain.
  test("a stale pending row already in repended state is not rewritten, and its flag is restored if lost", async () => {
    const now = Date.now();
    const { ctx, db, tables } = world({ now });
    await performSessionSend(ctx as any, "uBob" as any, { to: "jxbob01", body: "still waiting" });
    const msg = tables.pending_messages[0];
    await db.patch(msg._id, { created_at: now - 60 * 60_000 });
    await db.patch("msBob", { agent_status: "idle" });
    const patched: string[] = [];
    const patch = ctx.db.patch.bind(ctx.db);
    ctx.db.patch = (async (id: any, value: any) => { patched.push(String(id)); return patch(id, value); }) as any;

    expect((await db.get("convBob"))?.has_pending_messages).toBe(true);
    expect(await healAndNotifyStuckMessages(ctx as any, now)).toMatchObject({ revived: 0, acted: [] });
    expect(patched).toEqual([]);

    await db.patch("convBob", { has_pending_messages: false });
    patched.length = 0;
    expect(await healAndNotifyStuckMessages(ctx as any, now)).toMatchObject({ revived: 0, acted: [msg._id] });
    expect(patched).toEqual(["convBob"]);
    expect((await db.get("convBob"))?.has_pending_messages).toBe(true);
    expect(await collectDeliverableForOwner(ctx as any, "uBob" as any, "devBob")).toEqual([expect.objectContaining({ _id: msg._id })]);
  });

  // The healer dropped the daemon's hold each minute and the daemon wrote it back on its next try,
  // for weeks behind one open dialog: ~2,100 heals an hour on prod (2026-12-26).
  test("a row its daemon holds keeps the hold, is not rewritten, and stays deliverable", async () => {
    const now = Date.now();
    const { ctx, db, tables } = world({ now });
    await performSessionSend(ctx as any, "uBob" as any, { to: "jxbob01", body: "behind a dialog" });
    const msg = tables.pending_messages[0];
    const hold = { delivery_disposition_reason: "waiting for a human answer in the terminal", delivery_hold_screen: "❯ 1. Yes\n  2. No" };
    await db.patch(msg._id, { created_at: now - 60 * 60_000, ...hold });
    await db.patch("msBob", { agent_status: "idle" });

    expect(await healAndNotifyStuckMessages(ctx as any, now)).toMatchObject({ revived: 0, acted: [] });
    expect(await db.get(msg._id)).toMatchObject({ status: "pending", ...hold });
    expect(await collectDeliverableForOwner(ctx as any, "uBob" as any, "devBob")).toEqual([expect.objectContaining({ _id: msg._id })]);

    // A spent retry count or a leftover claim is still cleared, once, under the same hold.
    await db.patch(msg._id, { retry_count: 2, claimed_at: now - 30 * 60_000 });
    expect(await healAndNotifyStuckMessages(ctx as any, now)).toMatchObject({ revived: 1, acted: [msg._id] });
    const healed = await db.get(msg._id);
    expect(healed).toMatchObject({ status: "pending", retry_count: 0, ...hold });
    expect(healed?.claimed_at).toBeUndefined();
    expect(await healAndNotifyStuckMessages(ctx as any, now)).toMatchObject({ revived: 0, acted: [] });
  });

  test("a row that left pending is re-pended without the old hold", async () => {
    const now = Date.now();
    const { ctx, db, tables } = world({ now });
    await performSessionSend(ctx as any, "uBob" as any, { to: "jxbob01", body: "tried since" });
    const msg = tables.pending_messages[0];
    await db.patch(msg._id, { created_at: now - 60 * 60_000, status: "injected", delivery_disposition_reason: "waiting for terminal input confirmation" });
    await db.patch("msBob", { agent_status: "idle" });

    expect(await healAndNotifyStuckMessages(ctx as any, now)).toMatchObject({ revived: 1 });
    const healed = await db.get(msg._id);
    expect(healed?.status).toBe("pending");
    expect(healed?.delivery_disposition_reason).toBeUndefined();
  });
});

// Two finished sessions read as waiting for 10 and 7 days over a "continue" account recovery had queued (2026-12-27).
describe("an automatic continue nobody took", () => {
  const counted = (db: any, at: number) => db.insert("drain_markers", { key: OLD_CONTINUES_COUNTED, scheduled: false, scheduled_at: at });
  const queued = async (client_id: string | undefined, ageMs: number, countedAgoMs: number | null = EXPIRE_CONTINUES_AFTER_COUNT_MS, over: Record<string, unknown> = {}) => {
    const now = Date.now();
    const { ctx, db, tables } = world({ now });
    await performSessionSend(ctx as any, "uBob" as any, { to: "jxbob01", body: "continue" });
    const msg = tables.pending_messages[0];
    await db.patch(msg._id, { created_at: now - ageMs, status: "injected", client_id, content: "continue", human: undefined, ...over });
    if (countedAgoMs !== null) await counted(db, now - countedAgoMs);
    await healAndNotifyStuckMessages(ctx as any, now);
    const row = await db.get(msg._id);
    return { status: row?.status, from: row?.expired_from, waiting: !!(await db.get("convBob"))?.has_pending_messages };
  };
  const HOUR = 60 * 60_000;

  test("is withdrawn after a day, and the session stops waiting", async () => {
    expect(await queued("auto-switch-continue-convBob-1", 25 * HOUR)).toEqual({ status: "cancelled", from: "injected", waiting: false });
  });
  test("stays while the old ones are uncounted, and for an hour after the count", async () => {
    expect(await queued("auto-switch-continue-convBob-1", 25 * HOUR, null)).toMatchObject({ waiting: true });
    expect(await queued("auto-switch-continue-convBob-1", 25 * HOUR, HOUR / 2)).toMatchObject({ waiting: true });
  });
  test("stays queued before that", async () => {
    expect(await queued("auto-switch-continue-convBob-1", 23 * HOUR)).toMatchObject({ waiting: true });
  });
  test("one pass withdraws a limited number, and the next takes the rest", async () => {
    const now = Date.now();
    const { ctx, db, tables } = world({ now });
    await performSessionSend(ctx as any, "uBob" as any, { to: "jxbob01", body: "continue" });
    const { _id, ...row } = tables.pending_messages[0];
    await db.patch(_id, { created_at: now - 25 * HOUR, client_id: "auto-switch-continue-convBob-0", content: "continue", human: undefined });
    for (let i = 1; i <= EXPIRE_CONTINUES_PER_PASS; i++) {
      await db.insert("pending_messages", { ...row, content: "continue", human: undefined, created_at: now - 25 * HOUR, client_id: `auto-switch-continue-convBob-${i}` });
    }
    await counted(db, now - EXPIRE_CONTINUES_AFTER_COUNT_MS);
    const open = () => tables.pending_messages.filter((m: any) => m.status !== "cancelled").length;
    await healAndNotifyStuckMessages(ctx as any, now);
    expect(open()).toBe(1);
    await healAndNotifyStuckMessages(ctx as any, now + 60_000);
    expect(open()).toBe(0);
  });
  test("a message with any other sender is never withdrawn for its age", async () => {
    expect((await queued(undefined, 240 * HOUR)).status).not.toBe("cancelled");
    expect((await queued("acct-revive-1", 240 * HOUR)).status).not.toBe("cancelled");
  });
  test("a recovery-shaped id proves nothing: the caller picks it", async () => {
    const kept = async (id: string, over: Record<string, unknown>) => expect((await queued(id, 25 * HOUR, undefined, over)).status).not.toBe("cancelled");
    const own = "auto-switch-continue-convBob-1";
    await kept("revive-report", { human: true, status: "pending", content: "Please review the report" });
    await kept("revive-report", {});
    await kept(own, { human: true });
    await kept(own, { channel: "composer" });
    await kept(own, { from_conversation_id: "convAnn" });
    await kept(own, { content: "continue with the second half" });
    await kept("auto-switch-continue-convAnn-1", {});
  });
  test("each text recovery sends is known as its own", async () => {
    for (const content of ["continue", MID_WORK_REVIVE_MESSAGE, MOVE_INTERRUPT_MESSAGE]) {
      expect((await queued("revive-convBob-29781734", 25 * HOUR, undefined, { content })).status).toBe("cancelled");
    }
  });
});
